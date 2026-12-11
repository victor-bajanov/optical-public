// pricePerson: the per-person what-if leaf (plan internal design notes
// internal-meeting-find.md, "Search" steps 5–6, "Per-person leaves and
// fan-out"). One person, every shortlisted candidate, one call:
//  1. their read-only weeks (handed in, or prepared here: one problem per
//     local week the window touches);
//  2. one baseline solve per week that holds a candidate;
//  3. one engine solve per candidate, the week plus the synthetic meeting
//     task, in estimate order (best first), until the leaf's wall runs out.
// The engine's pure entry point (solveProblem) is used whatever SOLVER_ENGINE
// says: it records nothing (solveForResolve would write solver_calls).
//
// Outcomes per candidate (step 5, DG-D, DG-E):
//   OPTIMAL                          exact
//   FEASIBLE                         exact, person certified:false
//   PASS1_FALLBACK                   estimate (the witness objective is noise),
//                                    certified:false
//   synthetic task not scheduled     infeasible (MUS demoted the pin; its drop
//                                    penalty is never a cost)
//   unsat, baseline SAT              infeasible (a joint core)
//   solveProblem throws              estimate, certified:false,
//                                    meeting_find_whatif_error (the log
//                                    names take PriceDeps.logTag's prefix)
//   baseline unsat, throws or        every slot of that week estimate,
//   PASS1_FALLBACK                   certified:false, meeting_find_person_unsat
//                                    {cause: unsat | error | pass1_fallback}
//   not reached before the wall      estimate, certified:false
// Infeasible slots leave the candidate set for everyone (place.ts).
//
// Reads no env of its own (the default prepare and calendar route do, for
// the person's own data). Log lines carry the person's index, never a title
// or an address.
import type { Env } from "../env";
import { solveProblem } from "../engine/engine";
import type { EngineBudgets, EngineResult, Problem, Solution } from "../engine/types";
import { resolveCredentialRoute } from "../auth/credential-route";
import { calendarProviderForRoute } from "../index-providers";
import type { CalendarProvider } from "../providers/calendar-provider";
import { prepareReadOnlyWeeks, type PreparedProblem } from "../planning/prepare-problem";
import { fromLocalNaiveCompatible } from "../planning/datetime";
import type { LocalNaive, ObjectiveComponents } from "../planning/solver-contract";
import { log } from "../util/json-log";
import type { CandidatePricing, PersonLeafRequest, PersonPricing, SharedPin } from "./leaf-runner";
import { DEFAULT_LOG_TAG } from "./participants";
import { editWeek, ownedMeetingSlot, SYNTHETIC_TASK_ID, syntheticMeetingTask, type EditedWeek } from "./what-if";

const MINUTE_MS = 60_000;

export const ZERO_COMPONENTS: ObjectiveComponents = Object.freeze({
  lateness: 0,
  fit: 0,
  churn: 0,
  daily_cap: 0,
  streak_cap: 0,
  drop: 0,
  preferred_window: 0,
});

const COMPONENT_KEYS = Object.keys(ZERO_COMPONENTS) as (keyof ObjectiveComponents)[];

export interface PriceDeps {
  /** The engine entry point (tests spy on it). */
  solve?: (problem: Problem, budgets: EngineBudgets) => EngineResult;
  /** The clock for the leaf's wall and every engine pass. */
  now?: () => number;
  /** The person's read-only weeks, when the leaf isn't handed them. */
  prepareWeeks?: typeof prepareReadOnlyWeeks;
  /** The person's calendar, through their standard credential route
   *  (`opts.actor`: the requester's act-as actor, SR-51). */
  calendarFor?: (env: Env, subject: string, opts?: { actor?: string }) => Promise<CalendarProvider>;
  /** The prefix of the leaf's log lines (`<tag>_person_unsat`,
   *  `<tag>_whatif_error`). Default the find's (participants.ts
   *  DEFAULT_LOG_TAG); a group move's in-process runner passes its own. A
   *  dep, never a wire field: a leaf served over RPC logs as the find's. */
  logTag?: string;
}

/** The person's own calendar, through the route their own resolve takes;
 *  under act-as (`opts.actor`, the requester only) the actor's own pair, as
 *  resolveCredentialRoute { actor } decides (SR-51). */
export async function defaultCalendarFor(env: Env, subject: string, opts?: { actor?: string }): Promise<CalendarProvider> {
  const route = await resolveCredentialRoute(env, subject, { quiet: true, actor: opts?.actor });
  return calendarProviderForRoute(env, subject, route);
}

/** Read `person`'s weeks over `window` on their own credential (frozen
 *  guests when `limited`): their home tz, the prepared weeks, and the
 *  provider calls the reads made. */
export async function preparePersonWeeks(
  env: Env,
  person: { subject: string; limited: boolean; actor?: string },
  window: PersonLeafRequest["window"],
  deps: Pick<PriceDeps, "prepareWeeks" | "calendarFor"> = {},
): Promise<{ homeTz: string; weeks: PreparedProblem[]; calls: number }> {
  const calendar = await (deps.calendarFor ?? defaultCalendarFor)(
    env, person.subject, person.actor !== undefined ? { actor: person.actor } : undefined,
  );
  const r = await (deps.prepareWeeks ?? prepareReadOnlyWeeks)(
    { env, calendar, accountEmail: person.subject },
    window,
    { skipGuestFreeBusy: person.limited },
  );
  const weeks = [...r.weeks.values()].filter((w): w is PreparedProblem => w.kind === "prepared");
  return { homeTz: r.homeTz, weeks, calls: weeks.reduce((n, w) => n + w.providerCalls, 0) };
}

/** [start, end) of a prepared week, ms. */
export function weekRangeMs(week: PreparedProblem): { startMs: number; endMs: number } {
  const { start, end, tz } = week.problem.window;
  return {
    startMs: Date.parse(fromLocalNaiveCompatible(start, tz)),
    endMs: Date.parse(fromLocalNaiveCompatible(end, tz)),
  };
}

export function weekContaining(weeks: readonly PreparedProblem[], startIso: string): PreparedProblem | undefined {
  const s = Date.parse(startIso);
  return weeks.find((w) => {
    const r = weekRangeMs(w);
    return s >= r.startMs && s < r.endMs;
  });
}

function minus(a: ObjectiveComponents, b: ObjectiveComponents): ObjectiveComponents {
  const out = { ...ZERO_COMPONENTS };
  for (const k of COMPONENT_KEYS) out[k] = a[k] - b[k];
  return out;
}

/** Chunks of the person's own tasks the what-if moved, and tasks it dropped
 *  that the baseline kept. Counts only (D8: never titles or times). */
function scheduleDiff(base: Solution, whatIf: Solution): { moved: number; dropped: number } {
  const baseStart = new Map(base.schedule.map((c) => [c.chunk_id, c.start]));
  let moved = 0;
  for (const c of whatIf.schedule) {
    if (c.task_id === SYNTHETIC_TASK_ID) continue;
    const was = baseStart.get(c.chunk_id);
    if (was !== undefined && was !== c.start) moved++;
  }
  const baseDropped = new Set(base.dropped.map((d) => d.task_id));
  const dropped = whatIf.dropped.filter((d) => d.task_id !== SYNTHETIC_TASK_ID && !baseDropped.has(d.task_id)).length;
  return { moved, dropped };
}

/** Where each of `uids` (meetings this person organises) sits after the
 *  what-if on `week`: its scheduled slot, nothing when dropped, its current
 *  slot when it lives in another of the person's weeks, and its busy block
 *  when it is no task at all (frozen in this leaf's prepare). */
function landings(
  uids: readonly string[],
  week: PreparedProblem,
  edited: Problem,
  solution: Solution,
  weeks: readonly PreparedProblem[],
): SharedPin[] {
  const out: SharedPin[] = [];
  const tz = edited.window.tz;
  for (const uid of uids) {
    const t = edited.tasks.find((x) => week.meetingICalUIDs.get(x.id) === uid);
    if (t) {
      const chunk = solution.schedule.find((c) => c.task_id === t.id);
      if (!chunk) continue; // dropped: the attendee's copy leaves their week
      const start = fromLocalNaiveCompatible(chunk.start as LocalNaive, tz);
      // The wire span (quarter-rounded), never the real duration: a pin is
      // an external block, and the engine refuses one that isn't a multiple
      // of 15 minutes.
      out.push({ iCalUID: uid, start, end: new Date(Date.parse(start) + chunk.duration_minutes * MINUTE_MS).toISOString() });
      continue;
    }
    let found = false;
    for (const other of weeks) {
      if (other === week) continue;
      const slot = ownedMeetingSlot(other, uid);
      if (slot) {
        out.push({ iCalUID: uid, ...slot });
        found = true;
        break;
      }
    }
    if (found) continue;
    // Not a task in any week: this leaf's own prepare found it frozen (an RPC
    // leaf re-prepares after the master; a failed guest free/busy read or the
    // clock can freeze it). Frozen means it stays: report its busy block, so
    // the attendee whose copy left their week is still pinned there.
    for (const w of weeks) {
      const b = w.busyEvents.find((e) => e.iCalUID === uid);
      if (b) {
        out.push({ iCalUID: uid, start: b.start, end: b.end });
        break;
      }
    }
  }
  return out;
}

interface Baseline {
  edited: EditedWeek;
  solution: Solution;
}

/** The existing subject's churnMultiplier when it is usable: a finite number
 *  >= 0 (0 is a real value: moving is free). Anything else is ignored, never
 *  priced: the subject can arrive over RPC, and a negative multiplier would
 *  turn the organiser's churn into a reward for moving. */
function givenMultiplier(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export async function pricePerson(env: Env, leaf: PersonLeafRequest, deps: PriceDeps = {}): Promise<PersonPricing> {
  const now = deps.now ?? Date.now;
  const solve = deps.solve ?? solveProblem;
  const deadline = now() + leaf.budget.wallMs;
  const expired = (): boolean => !(now() < deadline);
  const { person } = leaf;
  const logTag = deps.logTag ?? DEFAULT_LOG_TAG;

  let providerCalls = 0;
  let weeks = leaf.prepared;
  if (weeks === undefined) {
    const r = await preparePersonWeeks(env, person, leaf.window, deps);
    weeks = r.weeks;
    providerCalls = r.calls;
  }

  const pass = { wallMs: leaf.budget.perPassWallMs, nodeCap: leaf.budget.nodesPerPass, now };
  const budgets: EngineBudgets = { pass1: { ...pass }, pass2: { ...pass }, mus: { ...pass } };

  const subjectUid = leaf.subject.kind === "existing" ? leaf.subject.iCalUID : null;
  const baseRemove = new Set(subjectUid === null ? [] : [subjectUid]);
  const whatIfRemove = new Set([...baseRemove, ...leaf.sharedAttended]);
  const freeze = new Set(leaf.frozenOwned);

  let certified = true;
  const perCandidate: CandidatePricing[] = leaf.candidates.map((c) => ({
    start: c.start,
    source: "estimate",
    delta: { ...c.estimateDelta },
    moved: 0,
    dropped: 0,
    landed: [],
  }));

  // One baseline per week that holds a candidate, in week order.
  const weekOf = leaf.candidates.map((c) => weekContaining(weeks!, c.start));
  const baselines = new Map<PreparedProblem, Baseline | null>();
  for (const week of weeks) {
    if (!weekOf.includes(week)) continue;
    if (expired()) break;
    const edited = editWeek(week, { remove: baseRemove, freeze, pins: [] });
    let result: EngineResult | null = null;
    try {
      result = solve(edited.problem, budgets);
    } catch {
      result = null;
    }
    // A PASS1_FALLBACK baseline's objective is the pass-1 witness: every Δ
    // against it would be noise, so the week prices from estimates.
    const cause =
      result === null ? "error" : result.kind === "unsat" ? "unsat" : result.solution.diagnostics.status === "PASS1_FALLBACK" ? "pass1_fallback" : null;
    if (result === null || result.kind === "unsat" || cause !== null) {
      log(`${logTag}_person_unsat`, { person: person.index, cause });
      baselines.set(week, null);
      continue;
    }
    if (result.solution.diagnostics.status !== "OPTIMAL") certified = false;
    baselines.set(week, { edited, solution: result.solution });
  }

  const order = leaf.candidates
    .map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.estimate - b.c.estimate || a.i - b.i);
  for (const { c, i } of order) {
    const week = weekOf[i];
    const base = week ? baselines.get(week) : undefined;
    if (!week || !base) {
      certified = false; // no week, an unsat baseline, or the wall ran out first
      continue;
    }
    if (expired()) {
      certified = false;
      break;
    }
    let result: EngineResult;
    let edited: EditedWeek;
    try {
      edited = editWeek(week, { remove: whatIfRemove, freeze, pins: c.pins });
      // The existing subject's organiser (it is one of their meeting rows,
      // movable or frozen): the meeting left their week; its synthetic
      // stand-in keeps the current slot and the churn multiplier: the
      // subject's when the caller gave one, else the removed task's, else 1
      // (a frozen copy is a busy block, so no task carried one). Attendees
      // aren't charged.
      const organiserCopy = base.edited.removedMeeting;
      const isOrganiser = subjectUid !== null && [...week.meetingICalUIDs.values()].includes(subjectUid);
      const meeting = syntheticMeetingTask({
        problem: edited.problem,
        startIso: c.start,
        durationMinutes: leaf.durationMinutes,
        ...(leaf.subject.kind === "existing" && isOrganiser
          ? {
              previous: {
                startIso: leaf.subject.currentStart,
                churnMultiplier: givenMultiplier(leaf.subject.churnMultiplier) ?? organiserCopy?.churn_multiplier ?? 1,
              },
            }
          : {}),
      });
      result = solve({ ...edited.problem, tasks: [...edited.problem.tasks, meeting] }, budgets);
    } catch {
      log(`${logTag}_whatif_error`, { person: person.index });
      certified = false;
      continue;
    }
    const out = perCandidate[i]!;
    if (result.kind === "unsat") {
      // The baseline is SAT, so the meeting is in a joint core here.
      Object.assign(out, { source: "infeasible", delta: { ...ZERO_COMPONENTS } });
      continue;
    }
    const sol = result.solution;
    const status = sol.diagnostics.status;
    if (!sol.schedule.some((x) => x.task_id === SYNTHETIC_TASK_ID)) {
      // MUS demoted the pin: never price its drop penalty as a cost.
      Object.assign(out, { source: "infeasible", delta: { ...ZERO_COMPONENTS } });
      if (status !== "OPTIMAL") certified = false;
      continue;
    }
    if (status === "PASS1_FALLBACK") {
      certified = false; // the witness objective is noise: keep the estimate
      continue;
    }
    if (status !== "OPTIMAL") certified = false;
    const { moved, dropped } = scheduleDiff(base.solution, sol);
    Object.assign(out, {
      source: "exact",
      delta: minus(sol.objective.components, base.solution.objective.components),
      moved,
      dropped,
      landed: landings(leaf.sharedOwned, week, edited.problem, sol, weeks),
    });
  }

  return { person, certified, limited: person.limited, perCandidate, providerCalls };
}
