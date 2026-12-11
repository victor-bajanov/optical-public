// placeGroupMove: one group-cost placement of a meeting the user organises
// (the group-cost displacement plan in internal design notes: "New module" place.ts
// steps 1-6, G-D4, G-D5, G-D7, G-D9, G-D11, G-D14, G-D19e, G-D20, G-D22,
// "Audit, limits, credential routing", "Failure and degrade"). The one caller
// of the placement core outside the meeting find.
//
// The resolve (card G8) calls it once per candidate (group-moves/candidates.ts)
// after its first solve, with one GroupMoveRun shared by every candidate of
// that resolve. In order:
//  1. The fit cool-down (G-D19e): a fit candidate that a committed plan
//     fit-moved inside GROUP_MOVE_FIT_COOLDOWN_HOURS is held. No D1, no read.
//     The memo's committed_at is the time of the last committed FIT move
//     (commit keeps it across restamps), so the stamp alone decides.
//  2. The resolve's wall budget (one deadline for all its placements) and the
//     organiser's hourly limit (`group_move` rows on the organiser's subject):
//     either spent -> fallback, before any row or read.
//  3. Who takes part. The attendees' free/busy is the prepare's own read
//     (input.freeBusy), which the resolve always passes (G26, CR3): commit's
//     re-check snapshot is built from that same map, so the placement never
//     reads again (a found meeting whose prepare read failed never gets here).
//     G-D9/G-D10: an attendee the organiser can't read is treated as a
//     non-Optical one, so they are ignored unless the organiser's policy names
//     them (input.required), and then the placement falls back. The readable
//     ones go through the find's participant gate (Optical test, credential
//     probe, the summed attendee call limit; the find's requester budget is
//     never checked, G-D20). A non-Optical attendee outside the policy is
//     dropped (ignored, as today); one inside it is calendar-only (hard busy,
//     no cost, G-D11); an Optical attendee whose credential can't serve is
//     calendar-only too. A meeting with attendees of which none is left to
//     constrain or price it falls back: it must not move on the organiser's
//     cost alone.
//  4. The wall budget again (classification can spend it), then one
//     `group_move` audit row, before any read on an attendee's credential.
//  5. The core: subject `existing` (stay-put offered for a fit candidate
//     only), the organiser's in-flight week as given plus any attendee weeks
//     this resolve already read, in-process leaves only (the core's fan-out
//     runner ships no prepared weeks), reads audited `group_move_attendee_read`.
//  6. The winner: the best-ranked option the organiser was priced exactly for.
//     A fit candidate moves only when that option ranks strictly ahead of
//     staying (G-D4).
//
// SR-51 (G-D14): nothing here resolves a route or builds a provider for the
// organiser. Their free/busy visibility is input.calendar (the resolve's own
// provider: under act-as the actor's pair) and their week is input.organiserWeek.
// Attendees' weeks are read on each attendee's own route, by the core.
//
// It never throws: any failure is a `fallback` with reason "error", so a bug
// or an outage here can't fail a resolve. One `group_move` log line per call
// (logGroupMove), counts and reasons only: no title, address, id or instant.
// Every number is a deployment var read in group-moves/config.ts.
import type { Env } from "../env";
import { writeAudit, type AuditSource } from "../db/audit";
import type { CalendarProvider, FreeBusyResult } from "../providers/calendar-provider";
import type { PreparedProblem } from "../planning/prepare-problem";
import type { EngineBudgets, EngineResult, Problem } from "../engine/types";
import { readMeetingConfig } from "../meetings/config";
import { placeMeeting, type PlacementDeps, type PlacementRequest, type PlacementResult, type PricedSlot } from "../meeting-placement/place";
import { inProcessLeafRunner } from "../meeting-placement/leaf-runner";
import {
  atLimit,
  classifyParticipants,
  defaultParticipantDeps,
  normaliseFreeBusyKeys,
  recordAttendeeRead,
  GROUP_MOVE_ATTENDEE_READ,
  type Participant,
  type ParticipantDeps,
} from "../meeting-placement/participants";
import { compareSlotScores, policyFor } from "../meeting-placement/policy";
import { normaliseAddress } from "../util/address";
import { log } from "../util/json-log";
import type { GroupMoveCandidate } from "./candidates";
import { MS_PER_MINUTE, readGroupMoveConfig, type GroupMoveConfig } from "./config";

/** The audit action written once per placement that passed the limits
 *  (subject = organiser, actor = the act-as actor or the organiser, source =
 *  the resolve's trigger). The organiser's hourly limit counts these. */
export const GROUP_MOVE_ACTION = "group_move";
/** The prefix of every log line a group move writes. */
export const GROUP_MOVE_LOG_TAG = "group_move";

/** What started the resolve; also the audit rows' `source`. */
export type GroupMoveTrigger = Exclude<AuditSource, "admin">;

/** An attendee's prepared weeks as one placement read them. `limited`: read
 *  with guests frozen (the person was over the attendee call limit). */
export interface CachedWeeks {
  weeks: PreparedProblem[];
  limited: boolean;
}

/** What every placement of ONE resolve shares: the settings, the wall
 *  deadline and the attendee weeks already read. Make one per resolve
 *  (startGroupMoveRun) and pass it to each placeGroupMove; never keep it
 *  across resolves (the weeks hold titles and go stale). */
export interface GroupMoveRun {
  config: GroupMoveConfig;
  /** Epoch ms: GROUP_MOVE_WALL_BUDGET_S after the run started. A placement
   *  starting at or after it falls back; one starting before it gets what is
   *  left. "0" puts the deadline at the start, so every candidate falls back. */
  deadlineMs: number;
  /** Attendee weeks by subject and window (never the organiser's). */
  weeks: Map<string, CachedWeeks>;
}

export function startGroupMoveRun(env: Env, nowMs: number = Date.now()): GroupMoveRun {
  const config = readGroupMoveConfig(env);
  return { config, deadlineMs: nowMs + config.budget.wallMs, weeks: new Map() };
}

export interface GroupMoveInput {
  /** subject = whose meeting and week it is; actor = who is acting for them
   *  (the delegate under act-as), absent for their own resolve. */
  organiser: { subject: string; actor?: string };
  trigger: GroupMoveTrigger;
  /** The resolve's own injected provider (G-D14). Used only when `freeBusy`
   *  is absent, for one free/busy read of the attendees. */
  calendar: CalendarProvider;
  /** The organiser's in-flight problem (P1), used as given: never re-read,
   *  never mutated, never cached. */
  organiserWeek: PreparedProblem;
  /** The resolve's window (ISO instants): the search never leaves it (G-D13). */
  window: { start: string; end: string };
  /** From group-moves/candidates.ts. `kind` decides stay-put (fit: offered;
   *  displaced: never), `found` the notice (G-D12) and the log's subject_kind,
   *  currentStart/currentEnd the live slot (the length is theirs). */
  candidate: GroupMoveCandidate;
  /** The live event's raw iCalUID (the core keys the occurrence itself). */
  iCalUID: string;
  /** The meeting's churn multiplier before the cap (attendee count). Capped
   *  here by MEETING_CHURN_MULTIPLIER_CAP; a non-finite or negative value is
   *  dropped, and the core then uses the promoted task's own, else 1. */
  churnMultiplier: number;
  /** Every non-declined, non-self, non-resource attendee address, in any
   *  casing. Which of them are Optical is decided here. */
  attendees: string[];
  /** The addresses the organiser's attendee_enforcement policy names
   *  (constrainingAttendeeEmails): each must be readable or the placement
   *  falls back, and a non-Optical one constrains as hard busy. Optical
   *  attendees are priced whether listed or not. */
  required: string[];
  /** The organiser-side free/busy of the attendees over `window` that the
   *  prepare already read. A missing or error entry is "unreadable". Absent:
   *  one read of `attendees` through `calendar`, judged the same way. Never
   *  mutated. */
  freeBusy?: ReadonlyMap<string, FreeBusyResult>;
  /** The meeting's stored memo (tasks.body.group_placement), as stored: only
   *  `committed_at` (the last committed fit move) is read, for the cool-down. */
  memo?: { committed_at?: unknown } | null;
  run: GroupMoveRun;
}

export type GroupMoveHoldReason =
  /** G-D19e: fit-moved by a committed plan inside the cool-down. Not priced. */
  | "cooldown"
  /** G-D4: priced, and no move ranks strictly ahead of staying. */
  | "stay_wins";

/** Why a candidate was not priced to a decision. The resolve applies G-D7 by
 *  kind: a fit candidate is held, a displaced ordinary meeting takes today's
 *  organiser-only move, a displaced found meeting stays frozen. */
export type GroupMoveFallbackReason =
  | "rate_limited"
  | "wall_budget"
  /** A participant the policy names can't be read by the organiser. */
  | "attendee_unreadable"
  /** The same, transiently (a throttled or failed free/busy read). */
  | "availability_read_failed"
  /** The meeting has attendees, but none is left to constrain or price it
   *  (the policy names nobody and every attendee is non-Optical or
   *  unreadable): pricing it would be the organiser's cost alone. */
  | "no_constraining_attendees"
  /** Every grid start was priced and none suits everyone: the clash. */
  | "no_common_slot"
  /** No slot elsewhere among the shortlisted starts, but grid starts outside
   *  the shortlist were never priced (G27): not shown to be a clash, so no
   *  warning, memo or notice. */
  | "shortlist_infeasible"
  /** Options exist but none the organiser was priced exactly for (or, for a
   *  fit candidate, staying itself wasn't, so a move can't be shown to beat it). */
  | "organiser_unpriced"
  | "error";

/** The `group_move` log line's fields, in order. Counts and reasons only. */
export interface GroupMoveStats {
  kind: GroupMoveCandidate["kind"];
  subject_kind: "found" | "ordinary";
  outcome: "move" | "hold" | "fallback";
  reason: string | null;
  /** Participants other than the organiser that took part (0 before step 3). */
  attendees: number;
  /** Of those, the Optical attendees priced on their own week. */
  optical: number;
  waves: number;
  /** Every Optical person's pricing was certified. */
  certified: boolean;
  /** A stored memo was applied instead of a placement. Always false here;
   *  the resolve logs its reuses through logGroupMove with true. */
  reused: boolean;
  wall_ms: number;
  trigger: GroupMoveTrigger;
}

export type GroupMoveOutcome =
  /** Move the meeting to [to, end) (ISO instants, inside the window). */
  | { outcome: "move"; to: string; end: string; stats: GroupMoveStats }
  /** Keep the meeting at its current slot for this resolve. */
  | { outcome: "hold"; reason: GroupMoveHoldReason; stats: GroupMoveStats }
  | { outcome: "fallback"; reason: GroupMoveFallbackReason; stats: GroupMoveStats };

/** Test seams. Production passes none. */
export interface GroupMoveDeps {
  now?: () => number;
  probeCredential?: ParticipantDeps["probeCredential"];
  prepareWeeks?: PlacementDeps["prepareWeeks"];
  calendarFor?: PlacementDeps["calendarFor"];
  solve?: (problem: Problem, budgets: EngineBudgets) => EngineResult;
  place?: (env: Env, req: PlacementRequest, deps: PlacementDeps) => Promise<PlacementResult>;
}

/** The one log line per candidate. placeGroupMove writes it for every call;
 *  the resolve calls this for the candidates it decides without a placement
 *  (a reused memo, the per-resolve cap). */
export function logGroupMove(s: GroupMoveStats): void {
  log(GROUP_MOVE_LOG_TAG, {
    kind: s.kind,
    subject_kind: s.subject_kind,
    outcome: s.outcome,
    reason: s.reason,
    attendees: s.attendees,
    optical: s.optical,
    waves: s.waves,
    certified: s.certified,
    reused: s.reused,
    wall_ms: s.wall_ms,
    trigger: s.trigger,
  });
}

type Decision =
  | { outcome: "move"; to: string; end: string }
  | { outcome: "hold"; reason: GroupMoveHoldReason }
  | { outcome: "fallback"; reason: GroupMoveFallbackReason };

interface Counts {
  attendees: number;
  optical: number;
  waves: number;
  certified: boolean;
}

const fallback = (reason: GroupMoveFallbackReason): Decision => ({ outcome: "fallback", reason });
const iso = (ms: number): string => new Date(ms).toISOString();

/** Returned weeks are valid only for the window they were read for. */
function weeksKey(subject: string, window: { start: string; end: string }): string {
  return JSON.stringify([subject, window.start, window.end]);
}

/** The organiser-side free/busy, keyed by normalised address: the prepare's
 *  map, else one read through the resolve's calendar. Null when that read
 *  throws (logged with a count and the error's name only). */
async function freeBusyOf(input: GroupMoveInput, attendees: string[]): Promise<Map<string, FreeBusyResult> | null> {
  if (input.freeBusy) return normaliseFreeBusyKeys(input.freeBusy);
  if (attendees.length === 0) return new Map();
  try {
    return normaliseFreeBusyKeys(await input.calendar.queryFreeBusy(attendees, input.window));
  } catch (err) {
    console.warn(`${GROUP_MOVE_LOG_TAG}_freebusy_unavailable`, { attendees: attendees.length, error: err instanceof Error ? err.name : typeof err });
    return null;
  }
}

function organiserPricedExactly(o: PricedSlot): boolean {
  return o.attendees.some((a) => a.kind === "optical" && a.role === "requester" && a.source === "exact");
}

/** Step 6. `options` are the core's, best first. A displaced meeting takes
 *  the first option (never its current start) the organiser was priced
 *  exactly for. A fit candidate is held as soon as staying is reached, or
 *  when the first such option only ties it; when staying is an option but
 *  was itself only estimated for the organiser, a move ahead of it can't be
 *  shown to beat it. Nothing elsewhere is a clash only when the core priced
 *  every grid start (`untried` 0). */
function choose(kind: GroupMoveCandidate["kind"], options: PricedSlot[], currentMs: number, untried: number): Decision {
  const isCurrent = (o: PricedSlot): boolean => Date.parse(o.start) === currentMs;
  const stay = kind === "fit" ? options.find(isCurrent) : undefined;
  let elsewhere = 0;
  for (const o of options) {
    if (isCurrent(o)) {
      if (kind === "fit") return { outcome: "hold", reason: "stay_wins" };
      continue;
    }
    elsewhere++;
    if (!organiserPricedExactly(o)) continue;
    if (stay !== undefined) {
      if (!organiserPricedExactly(stay)) return fallback("organiser_unpriced");
      if (compareSlotScores(stay, o) <= 0) return { outcome: "hold", reason: "stay_wins" };
    }
    return { outcome: "move", to: o.start, end: o.end };
  }
  if (elsewhere > 0) return fallback("organiser_unpriced");
  return fallback(untried > 0 ? "shortlist_infeasible" : "no_common_slot");
}

async function decide(env: Env, input: GroupMoveInput, deps: GroupMoveDeps, now: () => number, startedMs: number, counts: Counts): Promise<Decision> {
  const { candidate, run, organiser, trigger } = input;
  const cfg = run.config;
  const actor = organiser.actor ?? organiser.subject;
  const currentMs = Date.parse(candidate.currentStart);
  const durationMinutes = Math.round((Date.parse(candidate.currentEnd) - currentMs) / MS_PER_MINUTE);
  if (!(durationMinutes > 0)) throw new Error("group move: the candidate's slot has no length");

  // 1. The fit cool-down. committed_at is the last committed fit move,
  //    whatever the memo records now. A displaced meeting is never cooled down.
  if (candidate.kind === "fit" && cfg.fitCooldownMs > 0 && typeof input.memo?.committed_at === "string") {
    if (startedMs - Date.parse(input.memo.committed_at) < cfg.fitCooldownMs) return { outcome: "hold", reason: "cooldown" };
  }

  // 2. The resolve's wall budget, then the organiser's hourly limit. A failed
  //    count throws (an outage never reads as zero) and is the caller's "error".
  if (!(run.deadlineMs - startedMs > 0)) return fallback("wall_budget");
  if (await atLimit(env.DB, { subject: organiser.subject }, cfg.hourlyLimit, new Date(startedMs), GROUP_MOVE_ACTION)) {
    return fallback("rate_limited");
  }

  // 3. Who takes part. An attendee the organiser can't read is ignored unless
  //    the policy names them (G-D9, G-D10).
  const required = new Set(input.required.map(normaliseAddress));
  const listed = [...new Set([...input.attendees, ...input.required].map(normaliseAddress))].filter((a) => a !== "");
  const freeBusy = await freeBusyOf(input, listed);
  if (freeBusy === null) return fallback("availability_read_failed");
  const readable: string[] = [];
  let unreadable = false;
  let transient = false;
  for (const address of listed) {
    const r = freeBusy.get(address);
    if (r !== undefined && "busy" in r) {
      readable.push(address);
    } else if (required.has(address)) {
      unreadable = true;
      if (r !== undefined && r.retryable === true) transient = true;
    }
  }
  if (unreadable) return fallback(transient ? "availability_read_failed" : "attendee_unreadable");

  const gate = await classifyParticipants(
    env,
    {
      requester: { subject: organiser.subject, actor },
      attendees: readable,
      window: input.window,
      // G-D20: the find's requester budget is not a group move's to spend.
      limits: { attendeeHourlyCalls: cfg.attendeeHourlyCalls, requesterHourlyCalls: null },
      now: new Date(startedMs),
    },
    {
      ...defaultParticipantDeps,
      ...(deps.probeCredential ? { probeCredential: deps.probeCredential } : {}),
      calendar: input.calendar,
      freeBusy,
      logTag: GROUP_MOVE_LOG_TAG,
    },
  );
  if (gate.kind === "refuse") {
    return fallback(gate.reason === "attendee_availability_unknown" ? "attendee_unreadable" : gate.reason);
  }
  // A non-Optical attendee constrains only when the policy names them.
  const participants: Participant[] = gate.participants.filter(
    (p) => p.kind === "optical" || p.reason === "credential_unavailable" || required.has(normaliseAddress(p.email)),
  );
  const opticalAttendees = participants.filter((p) => p.kind === "optical" && p.role === "attendee").length;
  counts.attendees = participants.length - 1;
  counts.optical = opticalAttendees;
  // Attendees, but nobody left beside the organiser: a move now would be
  // decided on the organiser's cost alone, which is what this card removes.
  if (counts.attendees === 0 && listed.length > 0) return fallback("no_constraining_attendees");

  // 4. The wall budget again: classification (credential probes) may have
  //    spent it. Then one row per placement, before any read on an attendee's
  //    credential.
  if (!(run.deadlineMs - now() > 0)) return fallback("wall_budget");
  await writeAudit(env.DB, { subject: organiser.subject, actor, action: GROUP_MOVE_ACTION, source: trigger }, iso(startedMs));

  // 5. The core. The organiser's week is the caller's; an attendee's comes
  //    from the run when this resolve already read it for this window. Weeks
  //    read with guests frozen serve only a person who is still limited.
  const prepared = new Map<string, PreparedProblem[]>([[organiser.subject, [input.organiserWeek]]]);
  const cached = new Set<string>();
  for (const p of participants) {
    if (p.kind !== "optical" || p.role !== "attendee") continue;
    const hit = run.weeks.get(weeksKey(p.subject, input.window));
    if (hit !== undefined && (!hit.limited || p.limited)) {
      prepared.set(p.subject, hit.weeks);
      cached.add(p.subject);
    }
  }
  const meetings = readMeetingConfig(env);
  const multiplier = Number.isFinite(input.churnMultiplier) && input.churnMultiplier >= 0
    ? Math.min(input.churnMultiplier, meetings.churnMultiplierCap)
    : undefined;
  const placed = await (deps.place ?? placeMeeting)(
    env,
    {
      subject: {
        kind: "existing",
        iCalUID: input.iCalUID,
        currentStart: candidate.currentStart,
        currentEnd: candidate.currentEnd,
        ...(multiplier !== undefined ? { churnMultiplier: multiplier } : {}),
        // G-D4 / G-D5: staying is a candidate for a fit move only.
        stayPut: candidate.kind === "fit",
      },
      durationMinutes,
      window: input.window,
      participants,
      prepared,
      // What is left of the resolve's one wall budget.
      budget: { ...cfg.budget, wallMs: Math.max(0, run.deadlineMs - now()) },
      shortlist: cfg.shortlist,
      // G-D12: a found meeting has its own notice.
      minNoticeMinutes: candidate.found ? cfg.foundMeetingMinNoticeMinutes : meetings.minNoticeMinutes,
      policy: policyFor(env.MEETING_FIND_COST_POLICY),
      // G-D22: in-process leaves only, whatever the find's fan-out flag says.
      leafRunner: inProcessLeafRunner(env, { now, logTag: GROUP_MOVE_LOG_TAG, ...(deps.solve ? { solve: deps.solve } : {}) }),
      recordAttendeeRead: (attendee, calls) =>
        recordAttendeeRead(env.DB, { attendee, actor, calls, action: GROUP_MOVE_ATTENDEE_READ, source: trigger }, iso(now())),
      logTag: GROUP_MOVE_LOG_TAG,
    },
    {
      now,
      ...(deps.prepareWeeks ? { prepareWeeks: deps.prepareWeeks } : {}),
      ...(deps.calendarFor ? { calendarFor: deps.calendarFor } : {}),
    },
  );
  // The weeks the core read go to the run, for this resolve's next placement.
  // A degraded attendee has none and is tried again.
  for (const p of participants) {
    if (p.kind !== "optical" || p.role !== "attendee" || cached.has(p.subject)) continue;
    const weeks = placed.prepared.get(p.subject);
    if (weeks !== undefined) run.weeks.set(weeksKey(p.subject, input.window), { weeks, limited: p.limited });
  }
  counts.optical = opticalAttendees - placed.degraded.length;
  counts.waves = placed.waves;
  counts.certified = placed.certified;

  // 6. The winner.
  return choose(candidate.kind, placed.options, currentMs, placed.untried ?? 0);
}

/** Price one candidate for the group and say what the resolve should do with
 *  it: move it, hold it, or take its G-D7 fallback. Never throws. Writes the
 *  `group_move` log line itself. */
export async function placeGroupMove(env: Env, input: GroupMoveInput, deps: GroupMoveDeps = {}): Promise<GroupMoveOutcome> {
  const now = deps.now ?? Date.now;
  const startedMs = now();
  const counts: Counts = { attendees: 0, optical: 0, waves: 0, certified: false };
  let decision: Decision;
  try {
    decision = await decide(env, input, deps, now, startedMs, counts);
  } catch (err) {
    // The name only: a message may carry an address.
    console.warn(`${GROUP_MOVE_LOG_TAG}_error`, { error: err instanceof Error ? err.name : typeof err });
    decision = fallback("error");
  }
  const stats: GroupMoveStats = {
    kind: input.candidate.kind,
    subject_kind: input.candidate.found ? "found" : "ordinary",
    outcome: decision.outcome,
    reason: decision.outcome === "move" ? null : decision.reason,
    attendees: counts.attendees,
    optical: counts.optical,
    waves: counts.waves,
    certified: counts.certified,
    reused: false,
    wall_ms: now() - startedMs,
    trigger: input.trigger,
  };
  logGroupMove(stats);
  return { ...decision, stats };
}
