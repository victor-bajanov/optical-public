import { materialiseSweep, runRecurrenceSweep } from "../recurrence/sweep";
import type { NewTaskInsert } from "../recurrence/materialise";
import { getCalendarSync, saveSyncToken, PRIMARY_CALENDAR_ID } from "../db/calendar-sync";
import { buildSolverProblem, realDurationsByChunkId } from "./build-problem";
import { computePlacementFloor, isOnQuarter, isWeekFullyPast, localWeekWindow } from "./datetime";
import { debugLog } from "../log";
import type { SolverWeights } from "./build-problem";
import { getCommittedPlanForWeek } from "./proposed-plans";
import { computeChurnBaseline } from "./churn-baseline";
import { loadBusinessHours } from "../db/business-hours";
import { getHomeTz } from "../db/users";
import { chunkIdsOfTask } from "./chunk-ids";
import type { Task } from "../types/task";
import type { BusinessHours, ContextConfig, Problem } from "./solver-contract";
import type { ScheduleEntry } from "../diff/compute-diff";
import { OPTICAL_FIND_KEY, SCHEDULER_CHUNK_ID_KEY } from "../providers/types";
import { externaliseUnprovenChunks } from "./scheduler-chunks";
import { deriveBusyBlocks } from "./busy-blocks";
import type { CalendarEvent } from "../providers/types";
import { readMeetingConfig } from "../meetings/config";
import type { MeetingConfig } from "../meetings/config";
import { computeOwnedMeetingRows, loadOwnedMeetingRows, syncOwnedMeetings } from "../meetings/sync";
import type { OwnedMeetingPlan } from "../meetings/sync";
import { computeAvailabilityWindows } from "../meetings/availability";
import { attendeeCountForChurn, constrainingAttendeeEmails, isOwnedMovableMeeting, MEETING_SOURCE_KIND } from "../meetings/identify";
import type { AttendeeEnforcement } from "../meetings/identify";
import { stampMovableVerdicts } from "../meetings/movable-verdict";
import type { MovableVerdict, MovableVerdictReason } from "../meetings/movable-verdict";
import { loadMeetingPolicy } from "../db/meeting-policy";
import type { MeetingSolverInput } from "./build-problem";
import type { FreeBusyResult } from "../providers/calendar-provider";
import { delegationEnabled } from "../auth/credential-route";
import { readGroupMoveConfig } from "../group-moves/config";
import { candidateNotBefore, displacedFoundMeetings, organiserHardBusy } from "../group-moves/candidates";
import { opticalSubjects } from "../meeting-placement/participants";
import { normaliseAddress } from "../util/address";
import { chunkCompletionVerdict, loadContexts, loadPendingTasks, loadWeights, reconcileChunkCompletions } from "./resolve-loaders";
import type { PendingTaskRow } from "./resolve-loaders";
import type { ExternalEvent, ResolveArgs, ResolveBody } from "./resolve-internal";
import type { Env } from "../env";

/* The solver-problem build of a resolve, lifted out of runResolve
 * (resolve-internal.ts) so the meeting find (internal design notes
 * meeting-find.md, "Search" step 2) can prepare each Optical participant's
 * problem without solving it. runResolve calls prepareResolveProblem with
 * readOnly:false and behaves exactly as before; everything from the
 * fully-past-week guard to the assembled problem lives here unchanged. (The
 * R2 problem capture is not here: runResolve captures each problem at its
 * solve step, so a problem that is built and never solved is not captured.)
 *
 * readOnly:true (card M3b) is the find's build of ANOTHER user's week, and
 * writes nothing to their rows or calendar. Three writes feed the problem, so
 * each has a compute-only twin whose result is overlaid on what the build
 * reads, in place of the write: the recurrence sweep (materialiseSweep), the
 * owned-meeting sync (computeOwnedMeetingRows, which also skips the event
 * tag) and the completion reconcile (chunkCompletionVerdict). The other
 * writes are skipped: the sync-token upsert (the calendar_sync row is never
 * read either, so a person without one is fine) and the movable-verdict
 * stamp. Every log line it emits carries trigger:"find", and the
 * resolve's dbg_resolve_* lines become dbg_prepare_*. */

export interface PrepareOptions {
  /** false: today's resolve, with every write the build makes (recurrence
   *  sweep, sync-token upsert, owned-meeting sync, completion reconcile,
   *  movable-verdict stamp). true: the meeting find's
   *  compute-only build, which writes nothing (see the header). */
  readOnly: boolean;
  /** The find's "limited" participant: skip the free/busy query on the
   *  guests of the person's own movable meetings, so every owned meeting is
   *  frozen at its slot (attendee_availability_unknown, the same path as an
   *  unreadable free/busy) and priced as busy time. */
  skipGuestFreeBusy?: boolean;
}

/** prepareResolveProblem reads no trigger: the resolve's caller owns it, and
 *  a read-only build always logs trigger:"find". */
export type PrepareArgs = Omit<ResolveArgs, "trigger">;

/** Everything runResolve reads after the build, so it can solve, parse and
 *  shape its response without recomputing any of it. */
export interface PreparedProblem {
  kind: "prepared";
  /** Exactly what the solver is handed. */
  problem: Problem;
  /** The id runResolve solves this problem under: the solver_calls row id
   *  and the R2 capture key (problems/<callId>.json), both written at the
   *  solve step. */
  callId: string;
  /** The subject's effective tz: the problem's wall clock and week bucket. */
  homeTz: string;
  meetingConfig: MeetingConfig;
  /** The subject's effective weights, before any per-resolve override
   *  (problem.weights carries the merged set). */
  weights: SolverWeights;
  /** Window tasks after the completion reconcile, frozen meeting rows
   *  included (the must-include warning reads their priorities). */
  solverTasks: Task[];
  /** The tasks in the problem: solverTasks minus non-promoted meeting rows. */
  solverTasksForProblem: Task[];
  /** Task ids of the owned meetings promoted to movable this resolve. */
  promotedMeetingTaskIds: Set<string>;
  /** parseSolution's chunk-duration map (realDurationsByChunkId(solverTasks,
   *  meetingInputs): a promoted meeting's is its live event's length). */
  realDurationByChunkId: Map<string, number>;
  /** Diff baseline: scheduler chunks on the calendar plus promoted meetings. */
  priorEvents: ScheduleEntry[];
  /** Non-scheduler events in the window, promoted meetings' own events removed. */
  externalEvents: ExternalEvent[];
  /** body.warnings so far (runResolve may add the must-include warning). */
  meetingWarnings: string[];
  /** Decision 37: the subset of meetingWarnings naming a private event or task. */
  privateWarnings: string[];
  /** Calendar-provider calls the build made on the subject's credential: the
   *  window read, plus the guests' free/busy when it ran. The meeting find
   *  counts them per attendee (meeting_find_attendee_read). */
  providerCalls: number;
  /** The meeting find (card M8): external_pinned's input before the merge,
   *  one hard-busy block per calendar event under the same rules
   *  (deriveBusyBlocks: promoted meetings, scheduler chunks, cancelled and
   *  non-busy tentative events excluded; quarter-rounded; UTC ISO), in read
   *  order, with the event's occurrence key (occurrenceKey: iCalUID + raw
   *  start) when it has an iCalUID. The find removes a meeting by that key
   *  and re-merges (meeting-placement/what-if.ts). */
  busyEvents: { id: string; start: string; end: string; iCalUID?: string }[];
  /** The meeting find (card M8): the occurrence key of every owned meeting
   *  row in solverTasks whose event in the window read carries an iCalUID,
   *  by task id. */
  meetingICalUIDs: Map<string, string>;
  /** Group-cost moves only (group-moves/orchestrate.ts plan()): the meetings
   *  this in-flight week holds to one slot, by task id, as that slot's
   *  quarter start (ISO): a reused memo's, an earlier winner's, a hold at the
   *  live slot. The placement core freezes a shared meeting here rather than
   *  at its live slot (meeting-placement/what-if.ts meetingTaskSlot). Never
   *  set by a prepare, so the find and a flag-off resolve never see one. */
  heldSlots?: ReadonlyMap<string, string>;
  /** What assemble needs to build this problem again on the same calendar
   *  read: assemble(base, meetingInputs, meetingBaseline) reproduces every
   *  field it returns, byte for byte, and with changed meeting inputs (a
   *  meeting's mask narrowed to one window, say) it builds that variant
   *  without any provider read or D1 write. */
  assembly: {
    base: AssembleBase;
    /** One per meeting promoted this resolve, in promotion order. */
    meetingInputs: MeetingSolverInput[];
    /** Each promoted meeting's live slot, keyed `${taskId}#0` like a chunk. */
    meetingBaseline: ScheduleEntry[];
  };
  /** Group-cost moves (internal design notes,
   *  G7): what the meeting block learnt about who is in each meeting. Present
   *  only on a resolve's own prepare (readOnly:false) with
   *  readGroupMoveConfig(env).enabled; absent with the flag off and on every
   *  read-only prepare (G-D24), so those are today's. */
  group?: GroupMoveContext;
}

/** One owned meeting as the group-cost moves see it (G-D9, G-D10). Addresses
 *  are as written on the event; they never go into a log line. */
export interface GroupMeeting {
  /** "ordinary": promoted (movable) this resolve, with a MeetingSolverInput of
   *  the same taskId in assembly.meetingInputs. "found": booked by the meeting
   *  find (optical_find), frozen group_placed, a busy block in the problem;
   *  recorded so a displacement can place it (G-D6). Ordinary meetings frozen
   *  for any other reason are not recorded. */
  kind: "ordinary" | "found";
  taskId: string;
  eventId: string;
  /** The event's raw iCalUID, when it carries one (placeMeeting's
   *  `existing.iCalUID`: the core builds the occurrence key itself). */
  iCalUID?: string;
  /** occurrenceKey(iCalUID, live start), when the event carries an iCalUID. */
  occurrenceKey?: string;
  /** The live slot, UTC ISO. */
  currentStartISO: string;
  currentEndISO: string;
  /** Every non-declined, non-self, non-resource attendee with a response
   *  status (constrainingAttendeeEmails(event, "not_declined")): exactly the
   *  addresses the guests' free/busy query covered for this meeting, when
   *  attendeesRead. */
  attendees: string[];
  /** Whether the guests' free/busy query covered these attendees. Always
   *  true for an ordinary meeting. A found meeting's are read only when it
   *  could be displaced this resolve: its live slot overlaps the organiser's
   *  hard busy (organiserHardBusy with every meeting counted as busy, a
   *  superset of what the orchestration sees once promotion is known), it
   *  starts past placementFloor + FOUND_MEETING_MIN_NOTICE_MINUTES, and it is
   *  not stabilityHeld. Unread: optical is empty and nothing is priced. */
  attendeesRead: boolean;
  /** MEETING_COMMIT_STABILITY_MINUTES (G-D19d): Optical committed a move of
   *  it within that window, so it is held where it is. Always false for an
   *  ordinary meeting (a held one is frozen, not promoted, so not recorded). */
  stabilityHeld: boolean;
  /** G-D9, who is priced: the attendees above that are Optical users here
   *  (opticalSubjects: the current sign-in address of exactly one active,
   *  member account), are not the organiser's own account, and whose free/busy
   *  the organiser's read answered. In event order. */
  optical: { email: string; subject: string }[];
  /** G-D10, whose hard busy constrains the slot: the attendees
   *  attendee_enforcement names (the row's, else the user's policy), then every
   *  priced attendee not already named. For an ordinary meeting, its mask was
   *  built from exactly these. */
  constraining: string[];
  /** attendeeCountForChurn, as on the meeting's solver input. */
  churnMultiplier: number;
  /** The notice floor for this kind (G-D12): MEETING_MIN_NOTICE_MINUTES for an
   *  ordinary meeting, FOUND_MEETING_MIN_NOTICE_MINUTES for a found one. A
   *  re-assembled input for it carries this as MeetingSolverInput.minNoticeMinutes. */
  minNoticeMinutes: number;
}

export interface GroupMoveContext {
  /** By task id: the promoted ordinary meetings in promotion order, then the
   *  found meetings in read order. */
  meetings: Map<string, GroupMeeting>;
  /** G-D1: the promoted ordinary meetings with at least one priced attendee
   *  (optical non-empty). Found meetings are never here: they move only by
   *  displacement (G-D6). */
  groupEligibleTaskIds: Set<string>;
  /** The guests' free/busy read, by attendee address as on the event (the
   *  same map the masks were built from, not a copy). Empty when the read
   *  threw. A placement judges its participants from this, with no second read. */
  freeBusy: ReadonlyMap<string, FreeBusyResult>;
}

/** Everything assemble reads besides the meeting inputs: the build's state
 *  after the calendar read, the task reloads, the completion reconcile and the
 *  churn baseline. assemble never mutates it, so one base serves any number
 *  of assemblies. */
export interface AssembleBase {
  windowStart: string;
  windowEnd: string;
  /** The subject's effective tz. */
  homeTz: string;
  /** The window read, unproven legacy chunks externalised. */
  calEvents: CalendarEvent[];
  /** Window tasks after the completion reconcile, every meeting row included. */
  solverTasks: Task[];
  completedChunkIds: Set<string>;
  /** The scheduler chunks on the calendar: the diff baseline before any
   *  meeting's live slot joins it. */
  priorEvents: ScheduleEntry[];
  /** Every non-scheduler event in the window, promoted meetings' included. */
  externalEvents: ExternalEvent[];
  previousSchedule: ScheduleEntry[];
  placementFloor: string;
  /** The instant placementFloor was computed at: a promoted meeting's notice
   *  runs from here (buildSolverProblem's `now`). */
  now: string;
  weights: SolverWeights;
  contexts: ContextConfig[];
  weightsOverride: Partial<SolverWeights> | undefined;
  businessHours: BusinessHours | null;
  tentativeIsBusy: boolean;
  /** MEETING_MIN_NOTICE_MINUTES: the notice floor of every meeting input that
   *  names none of its own (MeetingSolverInput.minNoticeMinutes). */
  meetingMinNoticeMinutes: number;
}

/** What assemble builds: the problem and everything else that depends on
 *  which meetings are promoted. */
export type Assembled = Pick<
  PreparedProblem,
  | "problem"
  | "solverTasksForProblem"
  | "promotedMeetingTaskIds"
  | "realDurationByChunkId"
  | "priorEvents"
  | "externalEvents"
  | "busyEvents"
  | "meetingICalUIDs"
  | "heldSlots"
>;

/** The identity of ONE occurrence of a calendar event across calendars:
 *  `${iCalUID}|${start as a UTC ISO instant}`. Google gives every occurrence
 *  of a recurring event the series iCalUID (singleEvents=true), Graph a
 *  per-occurrence iCalUId, so the start is part of the key on both. The raw
 *  event start (never a quarter-rounded block), normalised so an offset form
 *  and a Z form of one instant agree. Undefined when the start doesn't parse. */
export function occurrenceKey(iCalUID: string, startIso: string): string | undefined {
  const ms = Date.parse(startIso);
  return Number.isNaN(ms) ? undefined : `${iCalUID}|${new Date(ms).toISOString()}`;
}

/** A fully-past week: nothing to solve. With readOnly:false the completion
 *  reconcile has already run (the past path's only write); runResolve then
 *  returns its empty, unpersisted plan. With readOnly:true it is returned
 *  before any provider read or D1 write. */
export type PrepareResult = { kind: "past" } | PreparedProblem;

export async function prepareResolveProblem(args: PrepareArgs, opts: PrepareOptions): Promise<PrepareResult> {
  const { env, calendar, windowStart, windowEnd, weightsOverride } = args;
  const ownerSubject = args.accountEmail;
  const db = env.DB;
  const readOnly = opts.readOnly;
  // Fields every read-only log line carries (none on a resolve, whose lines
  // stay byte-identical).
  const findLog: Record<string, unknown> = readOnly ? { trigger: "find" } : {};
  let providerCalls = 0;

  // Fully-past-week guard (spec item 4). The week-iterating callers (webhook
  // replan, Monday cron) can hand us a week whose window has already elapsed —
  // e.g. a human edit to an event in a prior local week. Resolving it would set
  // placementFloor (= ceilToQuarter(now)) past windowEnd and the solver would
  // mass-drop every task. Wiring the guard HERE (not in each caller) means every
  // caller is covered uniformly: skip the week entirely BEFORE the recurrence
  // sweep, task load, calendar fetch and solver call. runResolve returns an empty
  // diff-clean plan (no schedule, no prior events, NOT persisted) so callers'
  // existing "ok" path computes an empty diff and naturally no-ops. Current/
  // future weeks (windowEnd > now) fall through unchanged.
  if (isWeekFullyPast(windowEnd, new Date().toISOString())) {
    // A find has nothing to price in an elapsed week, and the past path's
    // only work is the completion reconcile's D1 write: return before any
    // provider read or write.
    if (readOnly) {
      debugLog(env, "dbg_prepare_fully_past", { owner: ownerSubject, windowEnd, ...findLog });
      return { kind: "past" };
    }
    debugLog(env, "dbg_resolve_fully_past", { owner: ownerSubject, windowEnd });
    // A fully-past week can still carry a repaint the user made after the week
    // elapsed (a done-color paint, or an un-paint). Honor it: fetch the window
    // and run the SAME reconcile as the live path before short-circuiting. We
    // ignore the return — the past path needs only the D1 status flips, never a
    // solve. The returned body shape (built by runResolve) is unchanged.
    const pastRead = await calendar.fetchEventsInWindow(windowStart, windowEnd);
    await reconcileChunkCompletions(
      db,
      env,
      ownerSubject,
      await externaliseUnprovenChunks(db, ownerSubject, pastRead.events),
      Date.parse(windowStart),
      Date.parse(windowEnd),
      calendar.defaultDoneColorId ?? env.DONE_COLOR_ID ?? "",
    );
    return { kind: "past" };
  }

  // Per-user timezone (brief B): the owner's home_tz if set, else env.SCHEDULER_TZ.
  const homeTz = await getHomeTz(db, ownerSubject, env.SCHEDULER_TZ);

  // pre-solve sweep materialises this owner's template instances before we read tasks.
  // Read-only: the instances it would insert are appended to every task read
  // below instead (where D1's rowid order would put them: the read uses the
  // tasks_owner index, so new rows come last).
  let sweepRows: PendingTaskRow[] = [];
  if (readOnly) {
    sweepRows = (await materialiseSweep(db, ownerSubject, windowStart, windowEnd, homeTz)).map(sweptRow);
  } else {
    await runRecurrenceSweep(db, ownerSubject, windowStart, windowEnd, homeTz);
  }
  // An occurrence the read already holds (the person's own resolve swept this
  // week since materialiseSweep read) is dropped, as INSERT OR IGNORE on
  // (owner_subject, template_id, occurrence_date) would drop it.
  const withSweep = (rows: PendingTaskRow[]): PendingTaskRow[] => {
    const have = new Set(rows.filter((r) => r.template_id != null && r.occurrence_date != null).map(sweptOccurrenceKey));
    return [...rows, ...sweepRows.filter((r) => !have.has(sweptOccurrenceKey(r)))];
  };

  const windowStartMs = Date.parse(windowStart);
  const windowEndMs = Date.parse(windowEnd);
  // Window membership "now": the real clock, except that the Monday cron's
  // upcoming week counts as started even when it begins after fire time
  // (ResolveArgs.upcomingWeek). Placement is still floored separately.
  const membershipNowMs = args.upcomingWeek ? Math.max(Date.now(), windowStartMs) : Date.now();
  // Pure env read, hoisted so the initial task load knows whether a meeting
  // reload follows (and owns the resolve_window_shed line).
  const meetingConfig = readMeetingConfig(env);
  const [weights, contexts, firstLoad, businessHours] = await Promise.all([
    loadWeights(db, ownerSubject),
    loadContexts(db, ownerSubject),
    loadPendingTasks(db, ownerSubject, windowStartMs, windowEndMs, membershipNowMs, {
      logShed: !meetingConfig.enabled,
      ...(readOnly ? { overlay: withSweep, logFields: findLog } : {}),
    }),
    loadBusinessHours(db, ownerSubject),
  ]);

  // Read-only: a plain window read. The sync token is neither read nor
  // stored, so a person with no calendar_sync row needs none and gets none.
  const sync = readOnly ? null : await getCalendarSync(db, ownerSubject, PRIMARY_CALENDAR_ID);
  // {syncToken:false} (calendar-provider.ts): the token is discarded, so the
  // provider may take its plain bounded read (Microsoft: calendarView, not a
  // year-long delta) on another user's calendar.
  const calRead = readOnly
    ? await calendar.fetchEventsInWindow(windowStart, windowEnd, { syncToken: false })
    : await calendar.fetchEventsInWindow(windowStart, windowEnd);
  providerCalls += 1;
  if (!readOnly && calRead.nextSyncToken && calRead.nextSyncToken !== sync?.next_sync_token) {
    // Guarded (saveSyncToken): a resolve still running when the subject's
    // offboard lands must not re-create the row the offboard deleted.
    if (!(await saveSyncToken(db, ownerSubject, PRIMARY_CALENDAR_ID, calRead.nextSyncToken))) {
      console.info("sync_token_save_skipped", { owner: ownerSubject, path: "resolve" });
    }
  }
  // A legacy (unstamped) chunk whose task isn't in this D1 — a task deleted
  // mid-week, or another deployment's pre-stamp block — is ordinary busy
  // time from here on, like a foreign-stamped chunk (externaliseUnprovenChunks).
  const calEvents = await externaliseUnprovenChunks(db, ownerSubject, calRead.events);

  // --- Owned movable meetings (feature-gated) -------------------------------
  // syncOwnedMeetings mirrors owned movable meetings in the fetched window into
  // tasks rows (like runRecurrenceSweep materialises templates). loadPendingTasks
  // already ran BEFORE the calendar fetch, so the first load's meeting rows are
  // stale: the sync may have inserted, refreshed (title, length, start marker)
  // or cancelled them. Every meeting row of `tasks` therefore comes from the
  // reload below (SR-04). Solver inputs + diff-baseline are computed after
  // solverTasks is known. (meetingConfig is read above, before the initial
  // task load.)
  let tasks: Task[] = firstLoad;
  const meetingInputs: MeetingSolverInput[] = [];
  const meetingWarnings: string[] = [];
  // Decision 37: the warnings that name a private event or task.
  const privateWarnings: string[] = [];
  const meetingWarning = (subject: { private?: boolean }, w: string): void => {
    meetingWarnings.push(w);
    if (subject.private === true) privateWarnings.push(w);
  };
  // Meeting diff-baseline entries (current calendar position), keyed like a chunk
  // `${taskId}#0`, pushed into priorEvents so an unmoved meeting shows no change.
  const meetingBaseline: ScheduleEntry[] = [];
  // Group-cost moves (G7): only a resolve's own prepare; a read-only one
  // (the find pricing someone) is today's (G-D24).
  const groupConfig = readGroupMoveConfig(env);
  const groupOn = !readOnly && groupConfig.enabled;
  const tentativeIsBusy = env.TENTATIVE_IS_BUSY === "true";
  let group: GroupMoveContext | undefined;

  if (meetingConfig.enabled) {
    // G22: meeting_attendees rides GROUP_COST_MOVES_ENABLED; flag off (and a
    // read-only prepare, G-D24) the sync is main's.
    const syncOpts = {
      churnMultiplierCap: meetingConfig.churnMultiplierCap,
      markPrivate: delegationEnabled(env),
      storeAttendees: groupOn,
    };
    // Read-only: compute the rows the sync would write (no INSERT/UPDATE, no
    // cal.updateEvent tag) and overlay them on the reload below.
    let meetingPlan: OwnedMeetingPlan | null = null;
    if (readOnly) {
      meetingPlan = computeOwnedMeetingRows(
        await loadOwnedMeetingRows(db, ownerSubject),
        calEvents,
        windowStartMs,
        windowEndMs,
        syncOpts,
        new Date().toISOString(),
      );
    } else {
      await syncOwnedMeetings(db, calendar, ownerSubject, calEvents, windowStartMs, windowEndMs, syncOpts);
    }
    // Re-load pending tasks as the sync left them (read-only: as it would leave
    // them). This later, more complete load owns the resolve_window_shed line.
    const plan = meetingPlan;
    const reloaded = await loadPendingTasks(db, ownerSubject, windowStartMs, windowEndMs, membershipNowMs, {
      logShed: true,
      ...(plan ? { overlay: (rows: PendingTaskRow[]) => withMeetingPlan(withSweep(rows), plan), logFields: findLog } : {}),
    });
    // Every meeting row from the reload, in the first load's order: a refreshed
    // row carries its new body, a row the sync cancelled (or that left the
    // window) drops out, a newly imported or moved-in row joins at the end. The
    // first load's stale meeting bodies are never planned (SR-04).
    const isMeetingRow = (t: Task): boolean => t.source?.kind === MEETING_SOURCE_KIND;
    const reloadedMeetings = new Map(reloaded.filter(isMeetingRow).map((t) => [t.id, t]));
    const firstIds = new Set(firstLoad.map((t) => t.id));
    tasks = [
      ...firstLoad.flatMap((t) => {
        if (!isMeetingRow(t)) return [t];
        const fresh = reloadedMeetings.get(t.id);
        return fresh ? [fresh] : [];
      }),
      ...[...reloadedMeetings.values()].filter((t) => !firstIds.has(t.id)),
    ];
  }

  // The scheduler-owned events already on the calendar in this window are the
  // committed truth. They — not a global stored plan — are the diff baseline.
  const priorEvents: ScheduleEntry[] = calEvents
    .filter((e) => e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY])
    .map((e) => {
      const chunkId = e.extendedProperties!.private![SCHEDULER_CHUNK_ID_KEY]!;
      const hashIdx = chunkId.lastIndexOf("#");
      return {
        chunk_id: chunkId,
        task_id: hashIdx >= 0 ? chunkId.slice(0, hashIdx) : chunkId,
        // Normalize to canonical ISO-Z for display consistency: the diff email
        // renders these baseline times verbatim next to the proposed schedule
        // (also .toISOString()), so an un-normalized offset-form value from
        // Google (e.g. +10:00) would render inconsistently. The diff comparison
        // itself is instant-based (computePlanDiff), so correctness no longer
        // depends on this normalization.
        start: new Date(e.start).toISOString(),
        end: new Date(e.end).toISOString(),
        context: "", // diff keys on chunk_id and compares start/end only; context unused
      };
    });

  const externalEvents: ExternalEvent[] = calEvents
    .filter((e) => !e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY])
    .map((e) => ({
      id: e.id,
      title: e.summary,
      start: new Date(e.start).toISOString(),
      end: new Date(e.end).toISOString(),
      organizedBySelf: e.organizer?.self === true,
      ...(e.private === true ? { private: true } : {}),
    }));

  // Per-chunk completion reconcile (the SINGLE home for record + revive +
  // status-flip). A scheduler chunk painted the done color earns a durable
  // chunk_completions record; a color-confirmed record whose event is present
  // and now off the done color is revived (deleted). A task flips to 'done' only
  // when EVERY chunk it owns is recorded; a revived task flips back to 'pending'.
  // Read-only: the same verdict, with no chunk_completions or tasks write.
  const { completedByTask, revivedTasks } = readOnly
    ? await chunkCompletionVerdict(
        db,
        env,
        ownerSubject,
        calEvents,
        windowStartMs,
        windowEndMs,
        calendar.defaultDoneColorId ?? env.DONE_COLOR_ID ?? "",
        membershipNowMs,
        findLog,
      )
    : await reconcileChunkCompletions(
        db,
        env,
        ownerSubject,
        calEvents,
        windowStartMs,
        windowEndMs,
        calendar.defaultDoneColorId ?? env.DONE_COLOR_ID ?? "",
        membershipNowMs,
      );

  // Build the solver input: start from the window's pending tasks, add back any
  // revived task not already present, then drop tasks that are now fully-done
  // (every chunk recorded). The completed chunk ids of the SURVIVING tasks are
  // handed to the solver so it places only the remaining work.
  const present = new Set(tasks.map((t) => t.id));
  const candidateTasks = [...tasks, ...revivedTasks.filter((t) => !present.has(t.id))];
  const isFullyDone = (t: Task): boolean => {
    const completed = completedByTask.get(t.id);
    if (!completed) return false;
    return chunkIdsOfTask(t).every((cid) => completed.has(cid));
  };
  const solverTasks = candidateTasks.filter((t) => !isFullyDone(t));
  const completedChunkIds = new Set<string>();
  for (const t of solverTasks) {
    const completed = completedByTask.get(t.id);
    if (completed) for (const cid of completed) completedChunkIds.add(cid);
  }

  // Churn baseline must be THIS owner's committed plan, never another
  // tenant's — runResolve is already scoped to ownerSubject above — and it must
  // be the plan for the week being resolved, not whichever plan was committed
  // most recently (an internal issue). computeChurnBaseline window-filters it and, when
  // nothing survives, falls back to the scheduler-owned events already on the
  // calendar. Reading priorEvents BEFORE the meeting-baseline push below keeps
  // meeting entries out of the fallback; build-problem overwrites a promoted
  // meeting's anchor with its live slot regardless, so that ordering is
  // defense in depth rather than a live hazard.
  // homeTz: week identity must use the tz that produced the window, and every
  // producer (webhook, Monday cron) and consumer (supersede, both baselines,
  // accept) uses the subject's effective tz — so a home_tz user's mid-week
  // resolve lands in the same local week as their Mon-anchored plan (see
  // getCommittedPlanForWeek).
  const weekPlan = await getCommittedPlanForWeek(db, ownerSubject, windowStart, homeTz, env.SCHEDULER_TZ);
  const previousSchedule = computeChurnBaseline({
    weekPlanSchedule: weekPlan?.body.schedule as ResolveBody["schedule"] | undefined,
    priorEvents,
    windowStartMs,
    windowEndMs,
  });

  // SELECTION and FETCH above use the full week window. PLACEMENT is floored at
  // `now`: nothing is scheduled onto an already-elapsed day or slot. For a
  // current week the floor is ceilToQuarter(now); for a future week (now <
  // windowStart) it collapses to windowStart, leaving behavior unchanged.
  const prepareNow = new Date().toISOString();
  const placementFloor = computePlacementFloor(windowStart, prepareNow);

  // --- Build meeting solver inputs + diff baseline (feature-gated) -----------
  // Partition the solver's meeting tasks, fetch accepted-attendee free/busy in a
  // single call, compute a per-meeting availability mask, and stage a diff
  // baseline. Imminent meetings (start < now + minNotice) are NOT promoted: with
  // no MeetingSolverInput their event stays in external_pinned as a busy block.
  if (meetingConfig.enabled) {
    const meetingTasks = solverTasks.filter((t) => t.source?.kind === MEETING_SOURCE_KIND);
    const eventById = new Map(calEvents.map((e) => [e.id, e]));
    const nowMs = Date.now();
    const userMeetingPolicy = await loadMeetingPolicy(db, ownerSubject);

    // Cascade stability: a meeting Optical committed-moved within the window is
    // held at its slot — exclude it from the movable set so it falls through to
    // the frozen (external_pinned) path. Stamp lives in a column
    // (last_committed_move_at), not the Task body, so re-query it here.
    const stabilityMs = meetingConfig.commitStabilityMinutes * 60_000;
    const moveStampById = new Map<string, number>();
    const meetingTaskIds = meetingTasks.map((t) => t.id);
    if (meetingTaskIds.length > 0) {
      const ph = meetingTaskIds.map(() => "?").join(", ");
      const { results } = await db
        .prepare(`SELECT id, last_committed_move_at FROM tasks WHERE owner_subject = ? AND id IN (${ph})`)
        .bind(ownerSubject, ...meetingTaskIds)
        .all<{ id: string; last_committed_move_at: string | null }>();
      for (const r of results) {
        if (r.last_committed_move_at) moveStampById.set(r.id, Date.parse(r.last_committed_move_at));
      }
    }
    const heldByStability = (taskId: string): boolean => {
      const stamp = moveStampById.get(taskId);
      return !(stamp === undefined || nowMs - stamp >= stabilityMs);
    };

    // Every freeze below is otherwise invisible outside this resolve: it just
    // drops the meeting from the promoted set, leaving the row in D1 looking
    // exactly like a movable one. Record the verdict per task and persist it at
    // the end of the block, so the booking page can tell "Optical will move
    // this" from "Optical has frozen this" (bookable-over.ts).
    const verdictAt = new Date(nowMs).toISOString();
    const verdicts = new Map<string, MovableVerdict>();
    const freeze = (taskId: string, reason: MovableVerdictReason) =>
      verdicts.set(taskId, { at: verdictAt, ok: false, reason });

    const movable: { task: Task; event: CalendarEvent }[] = [];
    // Group-cost moves: the found meetings, frozen below but recorded for a
    // displacement (G-D6). Always empty with the flag off.
    const found: { task: Task; event: CalendarEvent; stabilityHeld: boolean }[] = [];
    for (const task of meetingTasks) {
      const event = task.source?.external_id ? eventById.get(task.source.external_id) : undefined;
      if (event == null) {
        freeze(task.id, "event_missing");
        continue;
      }
      // Defence in depth (O9.5): a meeting-kind row is promoted only when its
      // live event is one the meetings sync would itself import. The /v1 task
      // routes refuse a client-written meeting source, but a row that reached D1
      // another way (written before that guard, or whose event has since
      // changed) must never make a poll-booked event, someone else's meeting or
      // an attendee-less event movable. Logged permanently, without PII: the row
      // id is enough to find it, and the freeze is otherwise silent.
      if (!isOwnedMovableMeeting(event)) {
        freeze(task.id, "not_owned_movable");
        console.warn(`meeting_promotion_refused ${JSON.stringify({ task_id: task.id, reason: "not_owned_movable", ...findLog })}`);
        continue;
      }
      // A meeting the meeting find booked (decision D7) is frozen: the group
      // chose its slot, and an organiser-only resolve must not undo that for
      // fit alone. Checked before the free/busy query, so it costs no provider
      // call, and in both readOnly modes (the find prices other people's found
      // meetings as frozen too).
      if (event.extendedProperties?.private?.[OPTICAL_FIND_KEY] !== undefined) {
        freeze(task.id, "group_placed");
        if (groupOn) found.push({ task, event, stabilityHeld: heldByStability(task.id) });
        continue;
      }
      // Both tests are the exact negation of the keep-predicates they replace,
      // written that way round so an unparseable timestamp (NaN, every
      // comparison false) still freezes rather than sliding into the movable set.
      if (!(Date.parse(event.start) >= nowMs + meetingConfig.minNoticeMinutes * 60_000)) {
        freeze(task.id, "imminent_notice");
        continue;
      }
      if (heldByStability(task.id)) {
        freeze(task.id, "commit_stability");
        continue;
      }
      movable.push({ task, event });
    }

    // Union of attendee emails across all movable meetings under the WIDEST
    // policy (not_declined) → one queryFreeBusy call, so the data is available
    // for whatever per-meeting policy applies below. A failure (scope not
    // consented / transport) leaves the map empty so every attendee reads as
    // unknown. With group-cost moves on, the attendees of a found meeting that
    // could be displaced this resolve join the same query, so a displacement
    // can judge them with no second read; an undisplaced found meeting costs
    // no read. Every meeting counts as hard busy here (promotion isn't known
    // until after this read), so the set is a superset of the orchestration's
    // displaced found meetings.
    const readFoundIds = new Set<string>();
    if (groupOn && found.length > 0) {
      const hardBusy = organiserHardBusy({
        events: calEvents,
        tz: homeTz,
        tentativeIsBusy,
        movableEventIds: new Set(),
        tasks: solverTasks,
        placementFloor,
        completedChunkIds,
      });
      const displaced = displacedFoundMeetings({
        meetingTasks: found
          .filter((f) => !f.stabilityHeld)
          .map((f) => ({ id: f.task.id, source: { kind: MEETING_SOURCE_KIND, external_id: f.event.id } })),
        events: calEvents,
        hardBusy,
        notBefore: candidateNotBefore(Date.parse(placementFloor), nowMs, groupConfig.foundMeetingMinNoticeMs),
      });
      for (const c of displaced) readFoundIds.add(c.taskId);
    }
    const readFound = found.filter((f) => readFoundIds.has(f.task.id));
    const guestMeetings = groupOn ? [...movable, ...readFound] : movable;
    const allEmails = [...new Set(guestMeetings.flatMap((x) => constrainingAttendeeEmails(x.event, "not_declined")))];
    // skipGuestFreeBusy (the find's limited participant) leaves the map empty,
    // so every attendee reads as unknown and every meeting freezes below.
    let freeBusy = new Map<string, FreeBusyResult>();
    if (allEmails.length > 0 && opts.skipGuestFreeBusy !== true) {
      providerCalls += 1;
      try {
        freeBusy = await calendar.queryFreeBusy(allEmails, { start: windowStart, end: windowEnd });
      } catch (e) {
        debugLog(env, "dbg_freebusy_failed", { owner: ownerSubject, error: String(e), ...findLog });
      }
    }

    // Group-cost moves (G-D9): which of those attendees are Optical users
    // here, in one D1 query for every meeting. A failed lookup leaves nobody
    // Optical: today's constraining sets, and no meeting group-eligible.
    let opticalByAddress = new Map<string, string>();
    if (groupOn) {
      try {
        opticalByAddress = await opticalSubjects(env, allEmails);
      } catch (e) {
        console.warn(
          `group_optical_lookup_failed ${JSON.stringify({ meetings: guestMeetings.length, error: e instanceof Error ? e.name : typeof e })}`,
        );
      }
    }
    // G-D9: priced = Optical, not the organiser's own account, and readable
    // by the organiser. An Optical attendee the organiser can't read is an
    // ordinary attendee: the policy decides about them, as today.
    const pricedAttendees = (event: CalendarEvent): GroupMeeting["optical"] =>
      constrainingAttendeeEmails(event, "not_declined").flatMap((email) => {
        const subject = opticalByAddress.get(normaliseAddress(email));
        const r = freeBusy.get(email);
        return subject !== undefined && subject !== ownerSubject && r !== undefined && !("error" in r)
          ? [{ email, subject }]
          : [];
      });
    // G-D10: the policy's attendees, then every priced one not already named.
    // Flag off: the policy's alone, exactly today's.
    const constrainingOf = (event: CalendarEvent, policy: AttendeeEnforcement, priced: GroupMeeting["optical"]): string[] => {
      const named = constrainingAttendeeEmails(event, policy);
      return groupOn ? [...new Set([...named, ...priced.map((p) => p.email)])] : named;
    };
    const groupMeetings = new Map<string, GroupMeeting>();
    const recordGroupMeeting = (
      kind: GroupMeeting["kind"],
      task: Task,
      event: CalendarEvent,
      priced: GroupMeeting["optical"],
      constraining: string[],
      minNoticeMinutes: number,
      flags: { attendeesRead: boolean; stabilityHeld: boolean },
    ): void => {
      const key = event.iCalUID === undefined ? undefined : occurrenceKey(event.iCalUID, event.start);
      groupMeetings.set(task.id, {
        kind,
        taskId: task.id,
        eventId: event.id,
        ...(event.iCalUID !== undefined ? { iCalUID: event.iCalUID } : {}),
        ...(key !== undefined ? { occurrenceKey: key } : {}),
        currentStartISO: new Date(event.start).toISOString(),
        currentEndISO: new Date(event.end).toISOString(),
        attendees: constrainingAttendeeEmails(event, "not_declined"),
        optical: priced,
        constraining,
        churnMultiplier: attendeeCountForChurn(event, meetingConfig.churnMultiplierCap),
        minNoticeMinutes,
        ...flags,
      });
    };
    const policyOf = (task: Task): AttendeeEnforcement =>
      (task.attendee_enforcement as AttendeeEnforcement | null | undefined) ?? userMeetingPolicy;

    for (const { task, event } of movable) {
      const priced = groupOn ? pricedAttendees(event) : [];
      const emails = constrainingOf(event, policyOf(task), priced);
      // An EMPTY constraining set means "nobody's availability is known", never
      // "nobody's availability matters": the free/busy loop below simply does
      // not run, so hasUnknown stays false and the mask degenerates to plain
      // business hours — the solver would then relocate the meeting anywhere.
      // It happens whenever no attendee's responseStatus is in the effective
      // policy: an 'accepted'/'accepted_or_tentative' policy where nobody has
      // accepted yet (a freshly confirmed public booking is exactly this — one
      // external attendee on needsAction), or an attendee whose responseStatus
      // Google omitted, which is outside every policy. Freeze it on the same
      // path as unreadable free/busy: we know no more here than there.
      if (emails.length === 0) {
        meetingWarning(event, `${event.summary}: attendee_availability_unknown`);
        freeze(task.id, "no_constraining_attendees");
        continue;
      }
      const busy: { start: string; end: string }[] = [];
      let hasUnknown = false;
      for (const email of emails) {
        const r = freeBusy.get(email);
        if (!r || "error" in r) hasUnknown = true;
        else busy.push(...r.busy);
      }
      // Degrade-to-immovable: if ANY constraining attendee's free/busy is
      // unreadable (calendar.freebusy not consented / 403, a private calendar /
      // notFound, a transient upstream error / 5xx, or a thrown query leaving the
      // map empty), we cannot confirm a new slot is free for the whole party — so
      // we must NOT relocate the meeting. Surface the warning and leave it frozen
      // at its real slot by dropping it from the promoted set: with no
      // MeetingSolverInput it is excluded from the solver tasks, and its real
      // event stays in external_pinned as a busy block (never re-placed, never
      // re-notified) — exactly the imminent/stability freeze path. A later
      // resolve where free/busy reads cleanly will promote it again.
      if (hasUnknown) {
        meetingWarning(event, `${event.summary}: attendee_availability_unknown`);
        freeze(task.id, "attendee_availability_unknown");
        continue;
      }
      const durationMinutes = Math.max(15, Math.round((Date.parse(event.end) - Date.parse(event.start)) / 60_000));
      const { windows, warnings } = computeAvailabilityWindows({
        tz: homeTz,
        businessHours,
        windowStartMs,
        windowEndMs,
        nowMs,
        minNoticeMs: meetingConfig.minNoticeMinutes * 60_000,
        currentStartMs: Date.parse(event.start),
        currentEndMs: Date.parse(event.end),
        durationMinutes,
        acceptedBusy: busy,
        hasUnknownAttendees: hasUnknown,
      });
      for (const w of warnings) meetingWarning(event, `${event.summary}: ${w}`);
      // Defense in depth: a promoted meeting MUST carry a non-empty availability
      // mask. The solver reads an empty mask as UNCONSTRAINED and would relocate
      // the meeting to any business-hours slot regardless of attendee free/busy.
      // computeAvailabilityWindows unions the current slot so this cannot happen,
      // but if it ever did (e.g. a future rounding regression), freeze the meeting
      // — the same safe path as unknown free/busy — rather than emit an
      // unconstrained move.
      if (windows.length === 0) {
        meetingWarning(event, `${event.summary}: attendee_availability_unknown`);
        freeze(task.id, "no_availability_windows");
        continue;
      }
      // G20: the solver places on the quarter grid, so it can't express "stay
      // at 10:05", and a stay at the floored 10:00 would commit as a 5-minute
      // move that notifies every attendee. An off-grid start is held where it
      // is, a busy block as before owned meetings. G25: checked last, just
      // before promotion, because promotion is the only path main crashed on
      // (toLocalNaive in the build): every freeze above keeps main's reason
      // and warning, and the meeting's attendees stay in the free/busy query
      // above as on main (the unknown-attendee verdict depends on that read).
      if (!isOnQuarter(event.start)) {
        freeze(task.id, "off_grid_start");
        continue;
      }
      verdicts.set(task.id, { at: verdictAt, ok: true, reason: null });
      meetingInputs.push({
        taskId: task.id,
        eventId: event.id,
        currentStartISO: new Date(event.start).toISOString(),
        durationMinutes,
        availabilityWindowsISO: windows,
        churnMultiplier: attendeeCountForChurn(event, meetingConfig.churnMultiplierCap),
      });
      if (groupOn) {
        recordGroupMeeting("ordinary", task, event, priced, emails, meetingConfig.minNoticeMinutes, {
          attendeesRead: true,
          stabilityHeld: false,
        });
      }
      meetingBaseline.push({
        chunk_id: `${task.id}#0`,
        task_id: task.id,
        start: new Date(event.start).toISOString(),
        end: new Date(event.end).toISOString(),
        context: "",
      });
    }

    if (groupOn) {
      for (const { task, event, stabilityHeld } of found) {
        const attendeesRead = readFoundIds.has(task.id);
        const priced = attendeesRead ? pricedAttendees(event) : [];
        const constraining = constrainingOf(event, policyOf(task), priced);
        recordGroupMeeting("found", task, event, priced, constraining, groupConfig.foundMeetingMinNoticeMinutes, {
          attendeesRead,
          stabilityHeld,
        });
      }
      group = {
        meetings: groupMeetings,
        groupEligibleTaskIds: new Set(
          [...groupMeetings.values()].filter((m) => m.kind === "ordinary" && m.optical.length > 0).map((m) => m.taskId),
        ),
        freeBusy,
      };
    }

    // Persist the verdicts in one batch. Best-effort: this is a read-side hint
    // for the booking page, never a precondition of the plan, so a write failure
    // must not fail the resolve — a missed stamp ages out of the freshness
    // window and the booking page falls back to offering nothing.
    // Read-only: no stamp. A find's verdict is about one hypothetical, and the
    // booking page must only trust the person's own resolves.
    if (!readOnly) {
      try {
        await stampMovableVerdicts(db, ownerSubject, verdicts);
      } catch (e) {
        debugLog(env, "dbg_movable_verdict_stamp_failed", { owner: ownerSubject, error: String(e) });
      }
    }
  }

  // Everything from here to the problem is assemble's (below): a pure function
  // of the state built so far and the meeting inputs, carried on the result so
  // the problem can be rebuilt on this same calendar read with changed meeting
  // inputs (group-cost moves, internal design notes).
  const assembly: PreparedProblem["assembly"] = {
    base: {
      windowStart,
      windowEnd,
      homeTz,
      calEvents,
      solverTasks,
      completedChunkIds,
      priorEvents,
      externalEvents,
      previousSchedule,
      placementFloor,
      now: prepareNow,
      weights,
      contexts,
      weightsOverride,
      businessHours,
      tentativeIsBusy,
      meetingMinNoticeMinutes: meetingConfig.minNoticeMinutes,
    },
    meetingInputs,
    meetingBaseline,
  };
  const assembled = assemble(assembly.base, meetingInputs, meetingBaseline);
  const { problem, promotedMeetingTaskIds } = assembled;

  // Card 3.0: the id doubles as the R2 capture key (problems/<callId>.json)
  // and the solver_calls row id, so a captured problem always joins to its
  // recorded outcome (see recordSolverCall's doc comment for the orphan
  // cases). runResolve's solve step writes both.
  const callId = crypto.randomUUID();

  if (readOnly) {
    debugLog(env, "dbg_prepare_read_only", {
      owner: ownerSubject,
      windowStart,
      windowEnd,
      tasks: problem.tasks.length,
      external: problem.external_pinned.length,
      promotedMeetings: promotedMeetingTaskIds.size,
      providerCalls,
      ...findLog,
    });
  }

  return {
    kind: "prepared",
    problem,
    callId,
    homeTz,
    meetingConfig,
    weights,
    solverTasks,
    solverTasksForProblem: assembled.solverTasksForProblem,
    promotedMeetingTaskIds,
    realDurationByChunkId: assembled.realDurationByChunkId,
    priorEvents: assembled.priorEvents,
    externalEvents: assembled.externalEvents,
    meetingWarnings,
    privateWarnings,
    providerCalls,
    busyEvents: assembled.busyEvents,
    meetingICalUIDs: assembled.meetingICalUIDs,
    assembly,
    ...(group !== undefined ? { group } : {}),
  };
}

/** The tail of the problem build: from the meeting inputs (and each promoted
 *  meeting's live slot) to the solver problem. Pure and synchronous: no
 *  provider read, no D1 or R2 write, no clock read. prepareResolveProblem
 *  calls it once; the group-cost moves call it again on the carried base with
 *  changed meeting inputs. A meeting row with no input is frozen: dropped from
 *  the problem's tasks, its event left in external_pinned as busy time. */
export function assemble(
  base: AssembleBase,
  meetingInputs: readonly MeetingSolverInput[],
  meetingBaseline: readonly ScheduleEntry[],
): Assembled {
  const { calEvents, solverTasks, homeTz, tentativeIsBusy } = base;
  const inputs = [...meetingInputs];

  // Meeting rows are not scheduler-chunk events, so they are absent from
  // base.priorEvents; seed their current calendar slot as the diff baseline so
  // a meeting that stays put renders as "no change".
  const priorEvents: ScheduleEntry[] = [...base.priorEvents, ...meetingBaseline];

  // Exclude meeting task rows (source.kind === MEETING_SOURCE_KIND) from the
  // solver problem UNLESS they are being actively promoted to movable this
  // resolve (their id is a meetingInputs[].taskId). This runs UNCONDITIONALLY:
  // - flag OFF (or feature gate skipped) ⇒ meetingInputs is empty ⇒ the
  //   promoted set is empty ⇒ EVERY meeting row is dropped from the solver set.
  // - a frozen/imminent meeting (filtered out of `movable`) has no
  //   MeetingSolverInput ⇒ it is dropped too.
  // A dropped meeting's real calendar event still appears as a busy block in
  // external_pinned (build-problem only removes promoted meetings' events), so
  // it is frozen at its real slot — never re-placed, never re-notified.
  // Promoted meetings remain so build-problem can stamp mask/churn/anchor and
  // place them.
  const promotedMeetingTaskIds = new Set(inputs.map((m) => m.taskId));
  const solverTasksForProblem = solverTasks.filter(
    (t) => t.source?.kind !== MEETING_SOURCE_KIND || promotedMeetingTaskIds.has(t.id),
  );

  // A promoted meeting is rendered in the diff as its own "[Meeting]" scheduler
  // card (moved-from/moved-to via meetingBaseline). Drop its raw calendar event
  // from externalEvents so the email + accept-UI don't ALSO show it as a plain
  // external entry — otherwise the meeting renders twice. Mirrors build-problem
  // stripping the same event from external_pinned. Frozen (non-promoted) meetings
  // are NOT in meetingInputs, so their event correctly stays as their sole card.
  const promotedMeetingEventIds = new Set(inputs.map((m) => m.eventId));
  const externalEvents = base.externalEvents.filter((e) => !promotedMeetingEventIds.has(e.id));

  const keyOf = (e: CalendarEvent): string | undefined =>
    e.iCalUID === undefined ? undefined : occurrenceKey(e.iCalUID, e.start);
  const busyEvents: PreparedProblem["busyEvents"] = calEvents.flatMap((e) => {
    const key = keyOf(e);
    return deriveBusyBlocks([e], { tz: homeTz, tentativeIsBusy, excludeEventIds: promotedMeetingEventIds }).map((b) => ({
      id: b.id,
      start: b.startUtc,
      end: b.endUtc,
      ...(key !== undefined ? { iCalUID: key } : {}),
    }));
  });
  const meetingICalUIDs = new Map<string, string>();
  const eventsById = new Map(calEvents.map((e) => [e.id, e]));
  for (const t of solverTasks) {
    if (t.source?.kind !== MEETING_SOURCE_KIND || !t.source.external_id) continue;
    const event = eventsById.get(t.source.external_id);
    const key = event ? keyOf(event) : undefined;
    if (key !== undefined) meetingICalUIDs.set(t.id, key);
  }

  const problem = buildSolverProblem({
    tasks: solverTasksForProblem,
    completedChunkIds: base.completedChunkIds,
    externalEvents: calEvents,
    previousSchedule: base.previousSchedule,
    window: { start: base.windowStart, end: base.windowEnd },
    placementFloor: base.placementFloor,
    now: base.now,
    weights: base.weights,
    contexts: base.contexts,
    tz: homeTz,
    weightsOverride: base.weightsOverride,
    businessHours: base.businessHours,
    tentativeIsBusy,
    meetingInputs: inputs,
    meetingMinNoticeMinutes: base.meetingMinNoticeMinutes,
  });

  return {
    problem,
    solverTasksForProblem,
    promotedMeetingTaskIds,
    realDurationByChunkId: realDurationsByChunkId(solverTasks, inputs),
    priorEvents,
    externalEvents,
    busyEvents,
    meetingICalUIDs,
  };
}

/** A swept instance as loadPendingTasks would read it back after the sweep's
 *  INSERT (no scheduled_for; body as stored). */
function sweptRow(r: NewTaskInsert): PendingTaskRow {
  return {
    id: r.id,
    body: JSON.stringify(r.body),
    template_id: r.template_id,
    scheduled_for: null,
    occurrence_date: r.occurrence_date,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function sweptOccurrenceKey(r: PendingTaskRow): string {
  return JSON.stringify([r.template_id, r.occurrence_date]);
}

/** The tasks read as it would look after syncOwnedMeetings applied `plan`:
 *  cancelled rows leave the pending read, refreshed rows carry their new body
 *  and updated_at, and inserted rows (status 'pending', no template_id or
 *  scheduled_for) come last, in insert order. */
function withMeetingPlan(rows: PendingTaskRow[], plan: OwnedMeetingPlan): PendingTaskRow[] {
  const cancelled = new Set(plan.cancels);
  const refreshed = new Map<string, string>();
  const inserted: PendingTaskRow[] = [];
  for (const u of plan.upserts) {
    if (u.kind === "update") refreshed.set(u.id, u.body);
    else
      inserted.push({
        id: u.id,
        body: u.body,
        template_id: null,
        scheduled_for: null,
        occurrence_date: null,
        created_at: plan.now,
        updated_at: plan.now,
      });
  }
  return [
    ...rows
      .filter((r) => !cancelled.has(r.id))
      .map((r) => {
        const body = refreshed.get(r.id);
        return body === undefined ? r : { ...r, body, updated_at: plan.now };
      }),
    ...inserted,
  ];
}

/** The local weeks — [Monday 00:00, next Monday 00:00) in `tz`, the bucket
 *  every resolve uses (localWeekWindow) — that the window [start, end)
 *  touches, in order. Empty for an empty window. The find prepares one problem
 *  per week, each over its whole week. */
export function weeksTouched(window: { start: string; end: string }, tz: string): { start: string; end: string }[] {
  const endMs = Date.parse(window.end);
  if (!(Date.parse(window.start) < endMs)) return [];
  const out: { start: string; end: string }[] = [];
  let week = localWeekWindow(window.start, tz);
  for (;;) {
    out.push(week);
    if (Date.parse(week.end) >= endMs) return out;
    week = localWeekWindow(week.end, tz);
  }
}

/** The meeting find's per-person prepare: one read-only problem per local
 *  week (in the person's effective tz) that `window` touches, each built over
 *  that whole week, keyed by the week's start and in week order. Sequential,
 *  so one person's provider reads never run in parallel. */
export async function prepareReadOnlyWeeks(
  args: Omit<PrepareArgs, "windowStart" | "windowEnd">,
  window: { start: string; end: string },
  opts: Omit<PrepareOptions, "readOnly">,
): Promise<{ homeTz: string; weeks: Map<string, PrepareResult> }> {
  const homeTz = await getHomeTz(args.env.DB, args.accountEmail, args.env.SCHEDULER_TZ);
  const weeks = new Map<string, PrepareResult>();
  for (const w of weeksTouched(window, homeTz)) {
    weeks.set(w.start, await prepareResolveProblem({ ...args, windowStart: w.start, windowEnd: w.end }, { ...opts, readOnly: true }));
  }
  return { homeTz, weeks };
}
