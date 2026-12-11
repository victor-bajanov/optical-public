// The two-solve orchestration of a resolve with group-cost moves on (card G8;
// internal design notes, "Architecture", "The
// memo", "Failure and degrade"). runResolve hands over here only when the
// prepare carries a group context, so flag off never reaches this file.
//
//   P0       the prepare's problem (today's).
//   P1       P0 with every fresh slot memo applied as a one-window mask
//            (G-D16; not re-priced, written back unchanged). A fresh
//            unresolved-clash memo makes the meeting fall back again, unpriced.
//   solve 1  on P1. No candidates (displaced found meetings, or
//            group-eligible meetings solve 1 moved): that is the answer, with
//            no D1 write, provider call or audit row.
//   place    each candidate, in cap order (G-D22), via placeGroupMove,
//            priced against P2 as known so far (earlier winners in place,
//            other group-eligible meetings held) so no two win one slot.
//   P2       winners on one window; other group-eligible meetings held,
//            except a displaced ordinary one on fallback (full mask, G-D7).
//   solve 2  on P2, unless solve 1 already satisfies it.
//
// Memo writes are handed back to runResolve, which makes them after the plan
// is stored, each gated on that plan still existing (G-D17), so a memo always
// describes the served plan; a stored decision the plan contradicts is
// cleared, since commit refuses a move its memo disagrees with.
//
// Failure never fails the resolve (`group_move_resolve_fallback {stage}`):
//  - "memo": P1 can't be honoured, so its memos are cleared and we restart
//    from P0;
//  - "solve2" / "placement": solve the HOLD problem (every group-eligible
//    meeting held, displaced ones on fallback or frozen); no winner moves;
//  - "hold": serve solve 1's answer, remembering only clashes.
// At most four solves; with no memo applied, solve 1 is exactly today's call.
//
// SR-51 (G-D14): nothing here resolves a route or builds a provider; `actor`
// is only an audit and limit identity. Logs carry counts and reasons only.
import type { Env } from "../env";
import type { CalendarProvider } from "../providers/calendar-provider";
import type { CalendarEvent } from "../providers/types";
import {
  assemble,
  type AssembleBase,
  type Assembled,
  type GroupMeeting,
  type GroupMoveContext,
  type PreparedProblem,
} from "../planning/prepare-problem";
import type { MeetingSolverInput } from "../planning/build-problem";
import type { ParsedSolution } from "../planning/parse-solution";
import type { SolveOutcome } from "../planning/resolve-internal";
import type { Context as TaskContext, LocalNaive, Problem } from "../planning/solver-contract";
import type { ScheduleEntry } from "../diff/compute-diff";
import type { Task } from "../types/task";
import { ceilToQuarter, floorToQuarter, toLocalNaive } from "../planning/datetime";
import { mergeIntervals } from "../planning/intervals";
import { MEETING_SOURCE_KIND } from "../meetings/identify";
import { normaliseAddress } from "../util/address";
import { log } from "../util/json-log";
import { keyedSubjectMac } from "../util/log-redact";
import { UNRESOLVED_CLASH_CODE } from "./codes";
import {
  candidateNotBefore,
  displacedFoundMeetings,
  fingerprint,
  movedMeetings,
  orderForCap,
  organiserHardBusy,
  overlaps,
  type GroupMoveCandidate,
  type HardBusyBlock,
} from "./candidates";
import { MS_PER_MINUTE, SLOT_MINUTES, readGroupMoveConfig, type GroupMoveConfig } from "./config";
import {
  GROUP_PLACEMENT_KEY,
  clearGroupPlacementStmt,
  memoDecidedOtherwise,
  memoIsUnresolvedClash,
  parseGroupPlacementMemo,
  participantTag,
  sameInstant,
  stampGroupPlacementStmt,
  type GroupPlacementMemo,
  type RecheckEntry,
} from "./memo";
import {
  logGroupMove,
  placeGroupMove,
  startGroupMoveRun,
  type GroupMoveDeps,
  type GroupMoveOutcome,
  type GroupMoveStats,
  type GroupMoveTrigger,
} from "./place";

/** The log line written when the resolve answers without (part of) the
 *  group-cost path: `{stage, reason, trigger}`. */
export const GROUP_MOVE_RESOLVE_FALLBACK_TAG = "group_move_resolve_fallback";
export { UNRESOLVED_CLASH_CODE };
/** Today's code for a meeting whose attendees can't be read, used for a
 *  displaced found meeting that stays frozen for that reason. */
const AVAILABILITY_UNKNOWN_CODE = "attendee_availability_unknown";
/** Solution starts are handed to movedMeetings as wall clock in this zone,
 *  so the instants round-trip exactly whatever the subject's tz does at a
 *  DST change. */
const UTC = "UTC";

/** What one solve needs of an assembled problem. */
export interface SolveView {
  problem: Problem;
  /** The solver_calls row id and the R2 capture key. */
  callId: string;
  realDurationByChunkId: Map<string, number>;
}

export interface GroupResolveInput {
  env: Env;
  /** The resolve's own prepare, with `group` set. */
  prepared: PreparedProblem;
  /** subject = whose week it is; actor = the delegate under act-as. */
  organiser: { subject: string; actor?: string };
  trigger: GroupMoveTrigger;
  /** The resolve's own injected provider (G-D14). */
  calendar: CalendarProvider;
  /** runResolve's solve step, bound to this resolve: it captures the problem
   *  (when capture is on) and solves it. One solver_calls row per call that
   *  got an answer. */
  solve: (view: SolveView) => Promise<SolveOutcome>;
  /** Test seams, passed through to placeGroupMove. */
  deps?: GroupMoveDeps;
}

/** A plan warning and whether it names a private event (decision 37). */
export interface GroupWarning {
  text: string;
  private: boolean;
}

/** A displaced meeting with no common slot, priced this resolve or
 *  remembered from a recent one (then re-emitted with the stored
 *  fingerprint), with the clash's memo fingerprint: card G13's hook for the
 *  once-per-clash notice (it compares the stored `warned_fingerprint` and
 *  stamps it; nothing here does). */
export interface UnresolvedClash {
  taskId: string;
  fingerprint: string;
}

export type GroupResolveResult =
  | {
      kind: "solution";
      solution: ParsedSolution;
      /** The assembled problem the served solution answers: runResolve reads
       *  its weights, tasks, promoted set and diff baseline. */
      view: Assembled;
      warnings: GroupWarning[];
      unresolvedClashes: UnresolvedClash[];
      /** The memo writes this answer owes, for the caller to batch once the
       *  plan `planHash` is stored and its rivals superseded: each is gated
       *  on that plan still being there. Empty in the common case. */
      memoWrites: (planHash: string) => D1PreparedStatement[];
    }
  | Exclude<SolveOutcome, { kind: "solution" }>;

type Answer = Extract<GroupResolveResult, { kind: "solution" }>;

/** Which meetings are constrained to one window, and to which start (ISO).
 *  An ordinary meeting not named keeps the prepare's input; a found meeting
 *  not named stays frozen. */
type Constraints = ReadonlyMap<string, string>;

interface Plan {
  view: Assembled;
  inputs: readonly MeetingSolverInput[];
  constraints: Constraints;
}

interface Reuse {
  meeting: GroupMeeting;
  memo: GroupPlacementMemo;
  /** An unresolved-clash memo: no slot to constrain to, only the fallback
   *  and its warning to repeat. */
  clash: boolean;
}

interface Decision {
  candidate: GroupMoveCandidate;
  meeting: GroupMeeting;
  outcome:
    | { outcome: "move"; to: string; stats: GroupMoveStats }
    | { outcome: "hold"; stats: GroupMoveStats }
    /** `stats` when the placement itself fell back (not a refusal here). */
    | { outcome: "fallback"; reason: string; stats?: GroupMoveStats };
}

type Stage = "memo" | "placement" | "solve2" | "hold";

type Owed = Pick<Answer, "warnings" | "unresolvedClashes">;

/** One solve's answer and the assembled problem it answers. */
interface Served {
  solution: ParsedSolution;
  view: Assembled;
}

/** What the resolve serves, and how much of what was decided it honours:
 *  "decisions" (every move and hold), "hold" (the hold problem: holds, no
 *  move), "none" (solve 1 after the fallbacks failed). */
interface Outcome {
  served: Served;
  honours: "decisions" | "hold" | "none";
  decisions: ReadonlyMap<string, Decision>;
  owed: Owed;
}

const NOTHING_OWED: Owed = { warnings: [], unresolvedClashes: [] };
const NO_MEMO_WRITES: Answer["memoWrites"] = () => [];

interface Context {
  input: GroupResolveInput;
  env: Env;
  cfg: GroupMoveConfig;
  group: GroupMoveContext;
  base: AssembleBase;
  /** When the orchestration started (before solve 1): the memo-reuse clock. */
  nowMs: number;
  floorMs: number;
  eventById: Map<string, CalendarEvent>;
  taskById: Map<string, Task>;
  /** The group-eligible meetings this card manages (G-D1), in promotion
   *  order: no live pin (a pin is the user's own instruction, and stays the
   *  solve's hard constraint). */
  eligible: GroupMeeting[];
  /** The found meetings a displacement may move: not inside the
   *  commit-stability hold, not pinned. */
  found: GroupMeeting[];
  /** The organiser's hard busy with the prepare's promoted meetings movable:
   *  the fingerprint's and the reuse check's, the same on every resolve
   *  whatever a memo promotes. */
  hardBusy0: HardBusyBlock[];
}

const iso = (ms: number): string => new Date(ms).toISOString();
const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);
const firstChunk = (taskId: string): string => `${taskId}#0`;
/** The start the solution gives each meeting's (single) chunk, by task id. */
function firstChunkStart(solution: ParsedSolution): (taskId: string) => string | undefined {
  const startOf = new Map(solution.schedule.map((e) => [e.chunk_id, e.start]));
  return (taskId) => startOf.get(firstChunk(taskId));
}

function logResolveFallback(ctx: Context, stage: Stage, reason: string): void {
  log(GROUP_MOVE_RESOLVE_FALLBACK_TAG, { stage, reason, trigger: ctx.input.trigger });
}

function hardBusyOf(ctx: Context, movableEventIds: Set<string>, tasks: Task[]): HardBusyBlock[] {
  const { base } = ctx;
  return organiserHardBusy({
    events: base.calEvents,
    tz: base.homeTz,
    tentativeIsBusy: base.tentativeIsBusy,
    movableEventIds,
    tasks,
    placementFloor: base.placementFloor,
    completedChunkIds: base.completedChunkIds,
  });
}

function contextOf(input: GroupResolveInput): Context {
  const { env, prepared } = input;
  const group = prepared.group;
  if (group === undefined) throw new Error("group moves: the prepare carries no group context");
  const base = prepared.assembly.base;
  const floorMs = Date.parse(base.placementFloor);
  const taskById = new Map(base.solverTasks.map((t) => [t.id, t]));
  const pinned = (taskId: string): boolean => {
    const pin = taskById.get(taskId)?.pinned_at;
    return typeof pin === "string" && Date.parse(pin) >= floorMs;
  };
  const meetings = [...group.meetings.values()];
  const ctx: Context = {
    input,
    env,
    cfg: readGroupMoveConfig(env),
    group,
    base,
    nowMs: Date.now(),
    floorMs,
    eventById: new Map(base.calEvents.map((e) => [e.id, e])),
    taskById,
    eligible: meetings.filter((m) => m.kind === "ordinary" && group.groupEligibleTaskIds.has(m.taskId) && !pinned(m.taskId)),
    found: meetings.filter((m) => m.kind === "found" && !m.stabilityHeld && !pinned(m.taskId)),
    hardBusy0: [],
  };
  ctx.hardBusy0 = hardBusyOf(ctx, new Set(prepared.assembly.meetingInputs.map((m) => m.eventId)), prepared.solverTasksForProblem);
  return ctx;
}

/** The memo fingerprint of `meeting` as a `kind` candidate (G-D16), or
 *  undefined when its event carries no iCalUID. Keyed (SL1): it is stored in
 *  the task body and returned over the API, and its inputs include who
 *  attends and which of them are Optical users, so an unkeyed hash would let
 *  anyone holding one test guessed addresses against it. Throws
 *  (crypto_key_missing) when the deployment has no hashing key. */
async function fingerprintOf(ctx: Context, meeting: GroupMeeting, kind: GroupMoveCandidate["kind"]): Promise<string | undefined> {
  if (meeting.occurrenceKey === undefined) return undefined;
  const plain = await fingerprint({
    occurrenceKey: meeting.occurrenceKey,
    currentStart: meeting.currentStartISO,
    currentEnd: meeting.currentEndISO,
    participants: [...meeting.constraining.map(normaliseAddress), ...meeting.optical.map((o) => `optical:${o.subject}`)],
    kind,
    hardBusy: ctx.hardBusy0,
  });
  return keyedSubjectMac(ctx.env, "group-move-fingerprint:", plain);
}

function rawMemo(ctx: Context, taskId: string): unknown {
  return (ctx.taskById.get(taskId) as Record<string, unknown> | undefined)?.[GROUP_PLACEMENT_KEY];
}

/** G-D16's checks on a remembered slot: on the grid (a move), inside the
 *  window and not before the placement floor, past the meeting's notice
 *  (measured from now, as the placement measured it), and clear of the
 *  organiser's hard busy (its own event's block aside, which a found meeting
 *  has). */
function slotUsable(ctx: Context, meeting: GroupMeeting, to: string, hold: boolean): boolean {
  const startMs = Date.parse(to);
  if (!hold && Date.parse(floorToQuarter(to)) !== startMs) return false;
  const endMs = startMs + (Date.parse(meeting.currentEndISO) - Date.parse(meeting.currentStartISO));
  if (!(startMs >= Date.parse(ctx.base.windowStart) && endMs <= Date.parse(ctx.base.windowEnd))) return false;
  if (!(startMs >= ctx.floorMs && startMs >= ctx.nowMs + meeting.minNoticeMinutes * MS_PER_MINUTE)) return false;
  const slot = { start: floorToQuarter(to), end: ceilToQuarter(iso(endMs)) };
  return !ctx.hardBusy0.some((b) => !(b.source === "event" && b.id === meeting.eventId) && overlaps(slot, b));
}

/** The stored decisions this resolve applies instead of pricing (G-D16):
 *  fresh, about this occurrence at this start, the fingerprint unchanged,
 *  and, for one that names a slot, the slot still usable. A found meeting
 *  only ever has a displaced move or a clash. An unresolved-clash memo names
 *  no slot, so there is none to check: an unchanged fingerprint says the
 *  same blocks still cover the meeting. */
async function freshMemos(ctx: Context): Promise<Reuse[]> {
  const { cfg } = ctx;
  if (!(cfg.reuseMs > 0)) return [];
  const out: Reuse[] = [];
  for (const meeting of [...ctx.eligible, ...ctx.found]) {
    const memo = parseGroupPlacementMemo(rawMemo(ctx, meeting.taskId));
    if (memo === null) continue;
    const age = ctx.nowMs - Date.parse(memo.at);
    if (!(age >= 0 && age < cfg.reuseMs)) continue;
    if (!sameInstant(memo.from, meeting.currentStartISO)) continue;
    const clash = memoIsUnresolvedClash(memo);
    // Not a clash and to == from: a fit hold. A found meeting never fits (G-D6).
    const hold = !clash && sameInstant(memo.to, memo.from);
    if (!clash && meeting.kind === "found" && (hold || memo.kind !== "displaced")) continue;
    if ((await fingerprintOf(ctx, meeting, memo.kind)) !== memo.fingerprint) continue;
    if (!clash && !slotUsable(ctx, meeting, memo.to, hold)) continue;
    out.push({ meeting, memo, clash });
  }
  return out;
}

/** The reuses that constrain a meeting to a slot (every one but a clash). */
const slotted = (reused: Reuse[]): Reuse[] => reused.filter((r) => !r.clash);

function logReuse(ctx: Context, { meeting, memo, clash }: Reuse): void {
  logGroupMove({
    kind: memo.kind,
    subject_kind: meeting.kind,
    outcome: clash ? "fallback" : sameInstant(memo.to, memo.from) ? "hold" : "move",
    reason: clash ? "no_common_slot" : null,
    attendees: memo.attendees,
    optical: memo.optical,
    waves: 0,
    certified: memo.certified,
    reused: true,
    wall_ms: 0,
    trigger: ctx.input.trigger,
  });
}

/** The warning a remembered clash still owes (G-D18): the same text and the
 *  stored fingerprint, so the once-per-clash notice sees the same clash. */
function reusedClashes(ctx: Context, reused: Reuse[]): Owed {
  const owed: Owed = { warnings: [], unresolvedClashes: [] };
  for (const { meeting, memo, clash } of reused) {
    if (!clash) continue;
    const event = ctx.eventById.get(meeting.eventId);
    if (event === undefined) continue;
    owed.warnings.push({ text: `${event.summary}: ${UNRESOLVED_CLASH_CODE}`, private: event.private === true });
    owed.unresolvedClashes.push({ taskId: meeting.taskId, fingerprint: memo.fingerprint });
  }
  return owed;
}

/** Drop the decisions the solver couldn't honour (compare-and-set, so one a
 *  concurrent resolve restamped with a new decision survives). Best-effort,
 *  and not gated on a plan: it happens before this resolve has one.
 *
 *  Remaining exposure: a concurrent resolve may be serving the same memo
 *  (reused, its plan moving the meeting to the memo's slot). It re-asserts
 *  the memo after its own plan is stored (`reasserted`), which repairs a
 *  clear that landed before that; a re-assert writes the decision back
 *  unchanged, so this compare-and-set still matches afterwards. A clear that
 *  lands after the re-assert leaves that plan's move without a memo, and
 *  commit then makes it as an ordinary move, with no free/busy re-check,
 *  until this resolve stores its own plan and supersedes that one (never, if
 *  this resolve ends unsat or in a solver error and stores none). The move
 *  was priced for the group when it was decided; what is lost is commit's
 *  re-check of it. */
async function clearMemos(ctx: Context, reused: Reuse[]): Promise<void> {
  try {
    await ctx.env.DB.batch(
      reused.map((r) => clearGroupPlacementStmt(ctx.env.DB, ctx.input.organiser.subject, r.meeting.taskId, r.memo)),
    );
  } catch (err) {
    console.warn(`group_move_memo_clear_failed ${JSON.stringify({ memos: reused.length, error: errorName(err) })}`);
  }
}

/** `input` constrained to the one window that starts at `to`. A notice floor
 *  that would exclude that window (a meeting held inside the quarter the
 *  floor was rounded up into) is lowered to the window: the window is the
 *  constraint, and the floor must not make a hold infeasible. */
function oneWindow(ctx: Context, input: MeetingSolverInput, to: string): MeetingSolverInput {
  const start = floorToQuarter(to);
  const end = ceilToQuarter(iso(Date.parse(start) + input.durationMinutes * MS_PER_MINUTE));
  const out: MeetingSolverInput = { ...input, availabilityWindowsISO: [{ start, end }] };
  const notice = input.minNoticeMinutes ?? ctx.base.meetingMinNoticeMinutes;
  const room = Math.floor((Date.parse(start) - Date.parse(floorToQuarter(ctx.base.placementFloor))) / MS_PER_MINUTE);
  if (room < notice) out.minNoticeMinutes = Math.max(0, room);
  return out;
}

/** A found meeting as a promoted input (before its window is set): its live
 *  length and slot, its own notice floor (G-D12). */
function foundInput(meeting: GroupMeeting): MeetingSolverInput {
  const minutes = Math.round((Date.parse(meeting.currentEndISO) - Date.parse(meeting.currentStartISO)) / MS_PER_MINUTE);
  return {
    taskId: meeting.taskId,
    eventId: meeting.eventId,
    currentStartISO: meeting.currentStartISO,
    durationMinutes: Math.max(SLOT_MINUTES, minutes),
    availabilityWindowsISO: [],
    churnMultiplier: meeting.churnMultiplier,
    minNoticeMinutes: meeting.minNoticeMinutes,
  };
}

/** Assemble the problem with `constraints` applied. The prepare's inputs and
 *  baseline stay paired and in order; a promoted found meeting adds one of
 *  each. No provider read, no D1 write. */
function plan(ctx: Context, constraints: Constraints): Plan {
  const { assembly } = ctx.input.prepared;
  const inputs = assembly.meetingInputs.map((m) => {
    const to = constraints.get(m.taskId);
    return to === undefined ? m : oneWindow(ctx, m, to);
  });
  const baseline: ScheduleEntry[] = [...assembly.meetingBaseline];
  for (const meeting of ctx.found) {
    const to = constraints.get(meeting.taskId);
    if (to === undefined) continue;
    inputs.push(oneWindow(ctx, foundInput(meeting), to));
    baseline.push({
      chunk_id: firstChunk(meeting.taskId),
      task_id: meeting.taskId,
      start: meeting.currentStartISO,
      end: meeting.currentEndISO,
      context: "",
    });
  }
  // The holds are named on the view, so the placement core freezes a shared
  // meeting where this problem holds it, not at its live slot (S10: a reused
  // memo's slot left free there was taken by the meeting being priced, and
  // solve 2, holding both on it, was unsat). Never inferred from a mask.
  const heldSlots = new Map([...constraints].map(([taskId, to]) => [taskId, floorToQuarter(to)]));
  return { view: { ...assemble(ctx.base, inputs, baseline), heldSlots }, inputs, constraints };
}

/** Solve a re-assembled problem under its own id (the solve step captures it
 *  under that id, so every solver_calls row joins to the problem it solved). */
function solveFresh(ctx: Context, p: Plan): Promise<SolveOutcome> {
  const callId = crypto.randomUUID();
  return ctx.input.solve({ problem: p.view.problem, callId, realDurationByChunkId: p.view.realDurationByChunkId });
}

/** True when `solution` does not satisfy `p`'s constraints: a constrained
 *  meeting scheduled anywhere but its window (an empty mask reads as
 *  unconstrained), or one of `mustAppear` left out. */
function unmet(p: Plan, solution: ParsedSolution, mustAppear: ReadonlySet<string>): boolean {
  const startOf = firstChunkStart(solution);
  for (const [taskId, to] of p.constraints) {
    const start = startOf(taskId);
    if (start === undefined ? mustAppear.has(taskId) : !sameInstant(start, floorToQuarter(to))) return true;
  }
  return false;
}

/** Solve a constrained problem; a string says why its answer can't be served. */
async function trySolve(ctx: Context, p: Plan, mustAppear: ReadonlySet<string>): Promise<ParsedSolution | string> {
  let outcome: SolveOutcome;
  try {
    outcome = await solveFresh(ctx, p);
  } catch (err) {
    console.warn(`group_move_solve_error ${JSON.stringify({ error: errorName(err) })}`);
    return "error";
  }
  if (outcome.kind !== "solution") return outcome.kind;
  return unmet(p, outcome.solution, mustAppear) ? "constraint_unmet" : outcome.solution;
}

/** The candidates of this resolve (G-D2): displaced found meetings, and the
 *  group-eligible meetings solve 1 moved. A meeting a memo already decided is
 *  not one. */
function findCandidates(ctx: Context, p1: Plan, reused: Reuse[], solution: ParsedSolution): GroupMoveCandidate[] {
  const { base, cfg } = ctx;
  const decided = new Set(reused.map((r) => r.meeting.taskId));
  const hardBusy = hardBusyOf(ctx, new Set(p1.inputs.map((m) => m.eventId)), p1.view.solverTasksForProblem);
  // ctx.nowMs is read after the prepare, which set the floor (ceilToQuarter
  // of its own now, in a week under way) and promoted meetings against it.
  // A quarter boundary between the two would push the notice a quarter past
  // a meeting promoted at exactly floor + notice, and solve 1's move of it
  // would be served unpriced; capped at the floor, a week under way measures
  // from the floor exactly, and a future week (floor = window start, past
  // now) is unchanged.
  const scanNowMs = Math.min(ctx.nowMs, ctx.floorMs);
  const foundCandidates = displacedFoundMeetings({
    meetingTasks: ctx.found
      .filter((m) => !decided.has(m.taskId))
      .map((m) => ({ id: m.taskId, source: { kind: MEETING_SOURCE_KIND, external_id: m.eventId } })),
    events: base.calEvents,
    hardBusy,
    notBefore: candidateNotBefore(ctx.floorMs, scanNowMs, cfg.foundMeetingMinNoticeMs),
  });
  const moved = movedMeetings(
    {
      schedule: solution.schedule.map((e) => ({
        task_id: e.task_id,
        chunk_id: e.chunk_id,
        start: toLocalNaive(e.start, UTC) as LocalNaive,
        duration_minutes: Math.round((Date.parse(e.end) - Date.parse(e.start)) / MS_PER_MINUTE),
        context: e.context as TaskContext,
      })),
    },
    {
      homeTz: UTC,
      groupEligibleTaskIds: new Set(ctx.eligible.map((m) => m.taskId).filter((id) => !decided.has(id))),
      priorEvents: p1.view.priorEvents,
      hardBusy,
      notBefore: candidateNotBefore(ctx.floorMs, scanNowMs, base.meetingMinNoticeMinutes * MS_PER_MINUTE),
    },
  );
  return [...foundCandidates, ...moved];
}

/** P2 as far as it is known: memos, the decisions made so far, and every
 *  other group-eligible meeting held at its slot. A displaced ordinary
 *  meeting that has not won a slot, this resolve or (a remembered clash) a
 *  recent one, keeps its full mask (its fallback, G-D7). `pricing` is the
 *  candidate being priced: the core replaces it, so it keeps its solve-1
 *  input. */
function constraintsOf(
  ctx: Context,
  reused: Reuse[],
  candidates: readonly GroupMoveCandidate[],
  decisions: ReadonlyMap<string, Decision>,
  pricing?: string,
): Map<string, string> {
  const at = new Map<string, string>(slotted(reused).map((r) => [r.meeting.taskId, r.memo.to]));
  const displaced = new Set([
    ...candidates.filter((c) => c.kind === "displaced").map((c) => c.taskId),
    ...reused.filter((r) => r.clash).map((r) => r.meeting.taskId),
  ]);
  for (const meeting of [...ctx.eligible, ...ctx.found]) {
    const id = meeting.taskId;
    if (at.has(id) || id === pricing) continue;
    const d = decisions.get(id)?.outcome;
    if (d?.outcome === "move") at.set(id, d.to);
    else if (meeting.kind === "ordinary" && !displaced.has(id)) at.set(id, meeting.currentStartISO);
  }
  return at;
}

/** The hold problem, the fallback when P2 can't be built or solved: every
 *  group-eligible meeting at its live slot, whatever was decided or
 *  remembered for it, except a displaced one (a candidate, or one a memo
 *  remembers as displaced), which keeps its full mask (G-D7). A found
 *  meeting gets no input: it stays frozen. */
function holdConstraints(ctx: Context, reused: Reuse[], candidates: readonly GroupMoveCandidate[]): Map<string, string> {
  const displaced = new Set([
    ...candidates.filter((c) => c.kind === "displaced").map((c) => c.taskId),
    ...reused.filter((r) => r.memo.kind === "displaced").map((r) => r.meeting.taskId),
  ]);
  return new Map(ctx.eligible.filter((m) => !displaced.has(m.taskId)).map((m) => [m.taskId, m.currentStartISO]));
}

function fallbackStats(ctx: Context, candidate: GroupMoveCandidate, reason: string): GroupMoveStats {
  return {
    kind: candidate.kind,
    subject_kind: candidate.found ? "found" : "ordinary",
    outcome: "fallback",
    reason,
    attendees: 0,
    optical: 0,
    waves: 0,
    certified: false,
    reused: false,
    wall_ms: 0,
    trigger: ctx.input.trigger,
  };
}

/** Price the candidates, in the cap's order, into `decisions` (so those made
 *  before a throw survive it). The first GROUP_MOVE_MAX_PER_RESOLVE go to
 *  placeGroupMove (which never throws and logs its own line); the rest, and
 *  any that can't be handed to the core, take their fallback and are logged
 *  here. */
async function decide(
  ctx: Context,
  reused: Reuse[],
  candidates: readonly GroupMoveCandidate[],
  decisions: Map<string, Decision>,
): Promise<void> {
  const { env, input, group, cfg, base } = ctx;
  // The wall budget covers the placements, so its clock starts here, after
  // solve 1 (which may itself take longer than the whole budget).
  const run = startGroupMoveRun(env);
  let placed = 0;
  for (const candidate of orderForCap(candidates)) {
    const meeting = group.meetings.get(candidate.taskId);
    if (meeting === undefined) continue;
    const refuse = (reason: string): void => {
      logGroupMove(fallbackStats(ctx, candidate, reason));
      decisions.set(candidate.taskId, { candidate, meeting, outcome: { outcome: "fallback", reason } });
    };
    if (!(placed < cfg.maxPerResolve)) {
      refuse("per_resolve_cap");
      continue;
    }
    if (meeting.iCalUID === undefined) {
      refuse("no_ical_uid");
      continue;
    }
    // G7 reads a found meeting's attendees whenever it could be displaced; one
    // it did not read can't be judged, so it stays frozen.
    if (meeting.kind === "found" && !meeting.attendeesRead) {
      refuse("attendee_unreadable");
      continue;
    }
    // CR3: an empty map with attendees to read is a prepare read that threw.
    // A found meeting is never priced without that read: no second read here
    // (the placement would read for itself, but commit's re-check snapshot
    // comes only from the prepare's map, and a move without one is either
    // skipped at commit or, with an empty constraining set, made with no
    // re-check at all). It stays frozen, warned as unreadable.
    if (meeting.kind === "found" && meeting.attendees.length > 0 && group.freeBusy.size === 0) {
      refuse("availability_read_failed");
      continue;
    }
    placed += 1;
    const week = plan(ctx, constraintsOf(ctx, reused, candidates, decisions, candidate.taskId)).view;
    const outcome: GroupMoveOutcome = await placeGroupMove(
      env,
      {
        organiser: input.organiser,
        trigger: input.trigger,
        calendar: input.calendar,
        organiserWeek: { ...input.prepared, ...week },
        window: { start: base.windowStart, end: base.windowEnd },
        candidate,
        iCalUID: meeting.iCalUID,
        churnMultiplier: meeting.churnMultiplier,
        attendees: meeting.attendees,
        required: meeting.constraining,
        // Always the prepare's map: commit's re-check snapshot is built from
        // it, so the placement must judge from the same read (CR3).
        freeBusy: group.freeBusy,
        memo: rawMemo(ctx, meeting.taskId) as { committed_at?: unknown } | null | undefined,
        run,
      },
      input.deps,
    );
    if (outcome.outcome === "move") {
      const to = floorToQuarter(outcome.to);
      decisions.set(candidate.taskId, { candidate, meeting, outcome: { outcome: "move", to, stats: outcome.stats } });
    } else if (outcome.outcome === "hold" && candidate.kind === "fit") {
      decisions.set(candidate.taskId, { candidate, meeting, outcome: { outcome: "hold", stats: outcome.stats } });
    } else {
      decisions.set(candidate.taskId, { candidate, meeting, outcome: { outcome: "fallback", reason: outcome.reason, stats: outcome.stats } });
    }
  }
}

/** True for the decision that a displaced meeting has no common slot. */
function isClash({ candidate, outcome }: Decision): boolean {
  return outcome.outcome === "fallback" && candidate.kind === "displaced" && outcome.reason === "no_common_slot";
}

/** The warnings the fallbacks owe the organiser (G-D18): a displaced meeting
 *  with no common slot is an unresolved clash; a displaced found meeting
 *  whose attendees can't be read says so, as an ordinary one does at the
 *  prepare. */
async function warningsOf(ctx: Context, decisions: ReadonlyMap<string, Decision>): Promise<Owed> {
  const warnings: GroupWarning[] = [];
  const unresolvedClashes: UnresolvedClash[] = [];
  for (const decision of decisions.values()) {
    const { candidate, meeting, outcome } = decision;
    if (outcome.outcome !== "fallback" || candidate.kind !== "displaced") continue;
    const event = ctx.eventById.get(meeting.eventId);
    if (event === undefined) continue;
    const warn = (code: string): void => {
      warnings.push({ text: `${event.summary}: ${code}`, private: event.private === true });
    };
    if (isClash(decision)) {
      warn(UNRESOLVED_CLASH_CODE);
      const print = await fingerprintOf(ctx, meeting, candidate.kind);
      if (print !== undefined) unresolvedClashes.push({ taskId: meeting.taskId, fingerprint: print });
    } else if (meeting.kind === "found" && (outcome.reason === "attendee_unreadable" || outcome.reason === "availability_read_failed")) {
      warn(AVAILABILITY_UNKNOWN_CODE);
    }
  }
  return { warnings, unresolvedClashes };
}

/** Commit's re-check snapshot for a move (G-D17 as built): one entry per
 *  constraining address, keyed by its tag, with the busy the prepare's
 *  free/busy read showed over the new slot (clipped, merged, ISO-Z; empty
 *  when free). Undefined when any of them wasn't readable there, or the tag
 *  can't be made: commit then skips the move and the next resolve decides. */
async function recheckOf(ctx: Context, meeting: GroupMeeting, to: string): Promise<RecheckEntry[] | undefined> {
  const startMs = Date.parse(to);
  const endMs = startMs + (Date.parse(meeting.currentEndISO) - Date.parse(meeting.currentStartISO));
  const out: RecheckEntry[] = [];
  for (const address of meeting.constraining) {
    const read = ctx.group.freeBusy.get(address);
    if (read === undefined || !("busy" in read)) return undefined;
    const busy = mergeIntervals(
      read.busy.map((b) => ({ s: Math.max(Date.parse(b.start), startMs), e: Math.min(Date.parse(b.end), endMs) })),
    );
    out.push({ p: await participantTag(ctx.env, address), busy: busy.map((i): [string, string] => [iso(i.s), iso(i.e)]) });
  }
  return out;
}


interface MemoWrite {
  taskId: string;
  memo: GroupPlacementMemo;
}

/** The decisions to remember beside the served plan. A move (with its
 *  re-check snapshot) when the plan makes it; a fit hold when the plan holds
 *  the meeting; an unresolved clash always (it decides no slot, only that
 *  pricing found none). Other fallbacks are not decisions. `committed_at` is
 *  commit's alone; the stamp keeps a stored one. */
async function memosOf(ctx: Context, { decisions, honours }: Outcome): Promise<MemoWrite[]> {
  const at = iso(Date.now());
  const out: MemoWrite[] = [];
  for (const decision of decisions.values()) {
    const { candidate, meeting, outcome } = decision;
    const move = outcome.outcome === "move";
    const remember = move ? honours === "decisions" : outcome.outcome === "hold" ? honours !== "none" : isClash(decision);
    if (!remember) continue;
    const print = await fingerprintOf(ctx, meeting, candidate.kind);
    if (print === undefined) continue;
    let recheck: RecheckEntry[] | undefined;
    if (move) {
      try {
        recheck = await recheckOf(ctx, meeting, outcome.to);
      } catch (err) {
        console.warn(`group_move_recheck_failed ${JSON.stringify({ error: errorName(err) })}`);
      }
    }
    out.push({
      taskId: meeting.taskId,
      memo: {
        at,
        kind: candidate.kind,
        from: meeting.currentStartISO,
        to: move ? outcome.to : meeting.currentStartISO,
        fingerprint: print,
        certified: outcome.stats?.certified ?? false,
        attendees: outcome.stats?.attendees ?? 0,
        optical: outcome.stats?.optical ?? 0,
        ...(recheck !== undefined ? { recheck } : {}),
      },
    });
  }
  return out;
}

/** The stored decisions the served plan contradicts: the memo is about the
 *  meeting where it is now, the plan moves it, and not to where the memo
 *  chose (an older hold on a meeting that has since been displaced and takes
 *  the organiser-only move; a remembered move the hold problem left free).
 *  Commit refuses such a move while the memo stands, so the memo goes. A memo
 *  being restamped is not read here. */
function contradicted(ctx: Context, solution: ParsedSolution, restamped: ReadonlySet<string>): MemoWrite[] {
  const startOf = firstChunkStart(solution);
  const out: MemoWrite[] = [];
  for (const meeting of ctx.group.meetings.values()) {
    if (restamped.has(meeting.taskId)) continue;
    const start = startOf(meeting.taskId);
    if (start === undefined || sameInstant(start, floorToQuarter(meeting.currentStartISO))) continue;
    const memo = parseGroupPlacementMemo(rawMemo(ctx, meeting.taskId));
    if (memo === null || !memoDecidedOtherwise(memo, meeting.currentStartISO, start)) continue;
    out.push({ taskId: meeting.taskId, memo });
  }
  return out;
}

/** The reused decisions the served plan carries (the meeting is where the
 *  memo put it: moved to its slot, or held), to be written back unchanged
 *  beside that plan. A reuse makes no new decision, so `at` (the reuse
 *  clock) and the snapshot stay as they were; but between this resolve's
 *  read of the memo and its plan, a concurrent resolve may have cleared it
 *  (its own plan contradicted it, or it couldn't honour it) or replaced it,
 *  and this plan's move would then commit with no re-check, or against a
 *  decision made for another plan. Only the decision is written: the facts
 *  stored by then are kept, not the ones read with it. */
function reasserted(reused: Reuse[], solution: ParsedSolution): MemoWrite[] {
  const startOf = firstChunkStart(solution);
  const out: MemoWrite[] = [];
  for (const { meeting, memo } of slotted(reused)) {
    const start = startOf(meeting.taskId);
    if (start === undefined || !sameInstant(start, floorToQuarter(memo.to))) continue;
    const { committed_at: _committed, warned_fingerprint: _warned, ...decision } = memo;
    out.push({ taskId: meeting.taskId, memo: decision });
  }
  return out;
}

/** The answer to hand back: the served solution, every warning owed, and the
 *  memo writes, built for the caller to run once the plan is stored. A
 *  failure preparing them costs the memos, never the resolve: a move left
 *  without one commits as an ordinary move. */
async function finish(ctx: Context, outcome: Outcome, reused: Reuse[], remembered: Owed): Promise<Answer> {
  const { served, owed } = outcome;
  let memoWrites = NO_MEMO_WRITES;
  try {
    const stamps = [...(await memosOf(ctx, outcome)), ...reasserted(reused, served.solution)];
    const clears = contradicted(ctx, served.solution, new Set(stamps.map((w) => w.taskId)));
    if (stamps.length + clears.length > 0) {
      const db = ctx.env.DB;
      const owner = ctx.input.organiser.subject;
      memoWrites = (planHash) => [
        ...stamps.map((w) => stampGroupPlacementStmt(db, owner, w.taskId, w.memo, { planHash })),
        ...clears.map((w) => clearGroupPlacementStmt(db, owner, w.taskId, w.memo, { planHash })),
      ];
    }
  } catch (err) {
    console.warn(`group_move_memo_prepare_failed ${JSON.stringify({ error: errorName(err) })}`);
  }
  return {
    kind: "solution",
    solution: served.solution,
    view: served.view,
    warnings: [...remembered.warnings, ...owed.warnings],
    unresolvedClashes: [...remembered.unresolvedClashes, ...owed.unresolvedClashes],
    memoWrites,
  };
}

/** Everything after solve 1: candidates, placements, P2 and solve 2; on a
 *  failure, the hold problem; if that fails too, solve 1. */
async function afterSolveOne(ctx: Context, p1: Plan, reused: Reuse[], solve1: Served): Promise<Outcome> {
  const candidates = findCandidates(ctx, p1, reused, solve1.solution);
  const decisions = new Map<string, Decision>();
  if (candidates.length === 0) return { served: solve1, honours: "decisions", decisions, owed: NOTHING_OWED };

  // A constrained meeting must be where it was put: a winner always, a held
  // one whenever solve 1 had it scheduled at all.
  const scheduled = new Set(solve1.solution.schedule.map((e) => e.task_id));
  let owed = NOTHING_OWED;
  try {
    await decide(ctx, reused, candidates, decisions);
    owed = await warningsOf(ctx, decisions);
    const p2 = plan(ctx, constraintsOf(ctx, reused, candidates, decisions));
    const winners = new Set([...decisions].filter(([, d]) => d.outcome.outcome === "move").map(([taskId]) => taskId));
    // Solve 1 already puts every constrained meeting where P2 would hold it
    // (the group chose solve 1's own slot; or every candidate is a displaced
    // meeting on fallback and nothing else moved): P2 only removes options
    // solve 1 did not take, so solve 1 is P2's answer too and there is nothing
    // to solve again. A found winner is never in solve 1, so it always solves.
    if (!unmet(p2, solve1.solution, winners)) return { served: solve1, honours: "decisions", decisions, owed };
    const solved = await trySolve(ctx, p2, new Set([...winners, ...scheduled]));
    if (typeof solved !== "string") return { served: { solution: solved, view: p2.view }, honours: "decisions", decisions, owed };
    logResolveFallback(ctx, "solve2", solved);
  } catch (err) {
    logResolveFallback(ctx, "placement", errorName(err));
    // The decisions made before the throw still owe their warnings.
    owed = await warningsOf(ctx, decisions).catch(() => NOTHING_OWED);
  }

  // The decisions can't be served. Serving solve 1 would move meetings nobody
  // priced, so hold them instead.
  try {
    const hold = plan(ctx, holdConstraints(ctx, reused, candidates));
    if (!unmet(hold, solve1.solution, scheduled)) return { served: solve1, honours: "hold", decisions, owed };
    const held = await trySolve(ctx, hold, scheduled);
    if (typeof held !== "string") return { served: { solution: held, view: hold.view }, honours: "hold", decisions, owed };
    logResolveFallback(ctx, "hold", held);
  } catch (err) {
    logResolveFallback(ctx, "hold", errorName(err));
  }
  return { served: solve1, honours: "none", decisions, owed };
}

/** A resolve's solve step with group-cost moves on. Returns solve 1's
 *  failure as today when there is no answer at all; otherwise the solution to
 *  serve, the assembled problem it answers, the warnings it owes and the memo
 *  writes to make once its plan is stored. */
export async function resolveWithGroupMoves(input: GroupResolveInput): Promise<GroupResolveResult> {
  const { prepared } = input;
  const p0: Plan = { view: prepared, inputs: prepared.assembly.meetingInputs, constraints: new Map() };
  const solveP0 = (): Promise<SolveOutcome> =>
    input.solve({ problem: prepared.problem, callId: prepared.callId, realDurationByChunkId: prepared.realDurationByChunkId });

  let ctx: Context;
  let reused: Reuse[] = [];
  let p1 = p0;
  try {
    ctx = contextOf(input);
  } catch (err) {
    log(GROUP_MOVE_RESOLVE_FALLBACK_TAG, { stage: "memo", reason: errorName(err), trigger: input.trigger });
    const outcome = await solveP0();
    return outcome.kind === "solution"
      ? { ...outcome, view: prepared, ...NOTHING_OWED, memoWrites: NO_MEMO_WRITES }
      : outcome;
  }
  try {
    reused = await freshMemos(ctx);
    const applied = slotted(reused);
    if (applied.length > 0) p1 = plan(ctx, new Map(applied.map((r) => [r.meeting.taskId, r.memo.to])));
  } catch (err) {
    logResolveFallback(ctx, "memo", errorName(err));
    reused = [];
  }

  let solution: ParsedSolution | undefined;
  if (p1 !== p0) {
    const solved = await trySolve(ctx, p1, new Set(p1.constraints.keys()));
    if (typeof solved === "string") {
      logResolveFallback(ctx, "memo", solved);
      await clearMemos(ctx, slotted(reused));
      // A remembered clash constrained nothing, so it had no part in this.
      reused = reused.filter((r) => r.clash);
      p1 = p0;
    } else {
      solution = solved;
    }
  }
  if (solution === undefined) {
    // No memo constrains anything: exactly today's solve, and its failures
    // are today's.
    const outcome = await solveP0();
    if (outcome.kind !== "solution") return outcome;
    solution = outcome.solution;
  }
  for (const r of reused) logReuse(ctx, r);

  const solve1: Served = { solution, view: p1.view };
  let outcome: Outcome;
  try {
    outcome = await afterSolveOne(ctx, p1, reused, solve1);
  } catch (err) {
    logResolveFallback(ctx, "placement", errorName(err));
    outcome = { served: solve1, honours: "none", decisions: new Map(), owed: NOTHING_OWED };
  }
  let remembered = NOTHING_OWED;
  try {
    remembered = reusedClashes(ctx, reused);
  } catch (err) {
    console.warn(`group_move_warning_failed ${JSON.stringify({ error: errorName(err) })}`);
  }
  return finish(ctx, outcome, reused, remembered);
}
