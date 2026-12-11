import type { PlanDiff, ScheduleEntry } from "./compute-diff";
import type { ExternalEvent } from "../planning/resolve-internal";
import { localDayKey } from "./format-local";
import { UNRESOLVED_CLASH_CODE } from "../group-moves/codes";

// inviteOrganizedBySelf: whether inviteTitle is the user's own text (their own
// event, "manual replan", or a caller-supplied trigger) rather than someone
// else's invite title. Absent on snapshots persisted before O9.6 — the API
// redaction (diff/redact-snapshot.ts) treats absent as NOT own (fail closed).
// "api": an agent-confirm client (O9.2) asked to commit/accept this plan, and
// the user is emailed it to accept themselves.
// invitePrivate (decision 37): the triggering event is private; set only when true.
export type Trigger = "monday-cron" | "api" | { kind: "webhook"; inviteTitle: string; inviteOrganizedBySelf?: boolean; invitePrivate?: boolean };

// Where an entry's title came from, so the API can redact text the user did
// not write (O9.6): "task" = a scheduler chunk (the user's own task title);
// "own_event" = a non-scheduler calendar event the user organises;
// "others_event" = one someone else organises (or of unknown organiser).
export type EntryOrigin = "task" | "own_event" | "others_event";

export type EntryRole =
  | "moved-from" | "moved-to" | "added" | "removed" | "existing" | "new-clash";

export interface TimelineEntry {
  title: string;
  start: string;        // ISO-Z
  end: string;          // ISO-Z
  role: EntryRole;
  movedFrom?: string;   // ISO-Z, only on "moved-to"
  isMeeting?: boolean;  // true when the backing task is an owned meeting row (source.kind === "meeting")
  origin?: EntryOrigin; // always set by buildReplanEmailModel; absent only on pre-O9.6 snapshots
  private?: true;       // decision 37: a private calendar event, or a task imported from one (set only when true)
}

export interface DayView {
  date: string;               // local YYYY-MM-DD
  before: TimelineEntry[];
  after: TimelineEntry[];
}

export interface DroppedView { title: string; reason: string; constraints: string[]; private?: true }

export interface ReplanEmailModel {
  tz: string;
  window: { start: string; end: string };
  trigger: Trigger;
  isEmpty: boolean;
  days: DayView[];
  dropped: DroppedView[];
  warnings: string[];   // resolve warnings (e.g. meeting attendee-availability) surfaced before accept
  // Delegated access, decision 37: set on every model built since private
  // events were tracked (a snapshot without it is redacted fail-closed for a
  // delegate without private-event access), and the warnings that name a
  // private meeting. Internal: the API copy strips both (redact-snapshot.ts).
  privacyTagged?: true;
  privateWarnings?: string[];
  // Group-cost moves (G-D18): set only when a warning is an unresolved clash
  // and MEETING_FIND_ENABLED was on when the model was built, so the remedy
  // offers "or ask your assistant to" (an assistant rebooks it with the
  // meeting find). Absent: the remedy without it. Internal: the API copy
  // strips it (redact-snapshot.ts).
  meetingFindRemedy?: true;
}

export interface BuildReplanEmailModelInput {
  diff: PlanDiff;
  titles: Record<string, string>;
  priorEvents: ScheduleEntry[];
  proposedSchedule: ScheduleEntry[];
  externalEvents: ExternalEvent[];
  window: { start: string; end: string };
  tz: string;
  trigger: Trigger;
  triggerEventIds?: string[];
  warnings?: string[];
  // Task ids of REAL owned-meeting rows (source.kind === "meeting") present in
  // this plan. Meeting-ness must key on these, never on entry.context: "meeting"
  // is also a user-selectable batching category on ordinary tasks.
  meetingTaskIds?: readonly string[];
  // Decision 37: task ids whose titles may be a private event's
  // (loadPrivateTaskIds), and the warnings that name one. Pass privateTaskIds
  // only under DELEGATION_ENABLED: without it the model carries no privacy
  // markers at all (flag off: today's snapshot, byte for byte).
  privateTaskIds?: readonly string[];
  privateWarnings?: readonly string[];
  // MEETING_FIND_ENABLED === "true": an unresolved clash's remedy may name the
  // assistant (meetingFindRemedy). Without a clash warning it has no effect.
  meetingFindEnabled?: boolean;
}

const titleOf = (titles: Record<string, string>, id: string) => titles[id] ?? id;
const byStart = (a: TimelineEntry, b: TimelineEntry) => Date.parse(a.start) - Date.parse(b.start);

export function buildReplanEmailModel(input: BuildReplanEmailModelInput): ReplanEmailModel {
  const { diff, titles, priorEvents, proposedSchedule, externalEvents, window, tz } = input;
  const tracked = input.privateTaskIds !== undefined;
  // Untracked: no invitePrivate on the trigger either.
  const trigger: Trigger = !tracked && typeof input.trigger === "object" && "invitePrivate" in input.trigger
    ? (({ invitePrivate: _p, ...t }) => t)(input.trigger)
    : input.trigger;
  const triggerIds = new Set(input.triggerEventIds ?? []);

  const movedChunks = new Set(diff.moved.map((m) => m.chunk_id));
  const removedChunks = new Set(diff.removed.map((r) => r.chunk_id));
  const addedChunks = new Set(diff.added.map((a) => a.chunk_id));
  const movedFromStart = new Map(diff.moved.map((m) => [m.chunk_id, m.from.start]));

  // Meeting-ness keys on the caller-supplied meetingTaskIds (real owned-meeting
  // rows, source.kind === "meeting") and applies to BOTH the before (moved-from)
  // and after (moved-to) sides so a moved meeting reads as a meeting on both
  // columns. Deliberately NOT keyed on entry.context === "meeting": that is also
  // a user-selectable batching category on ordinary tasks (ContextEnum), so a
  // plain task filed under "meeting" must not pick up the Meeting chip.
  const meetingTaskIds = new Set(input.meetingTaskIds ?? []);
  const isMeetingTask = (taskId: string): boolean => meetingTaskIds.has(taskId);
  const privateTaskIds = new Set(input.privateTaskIds ?? []);
  const privateFlag = (isPrivate: boolean): { private?: true } => (tracked && isPrivate ? { private: true } : {});

  const externalRole = (id: string): EntryRole => (triggerIds.has(id) ? "new-clash" : "existing");
  const externalEntries: TimelineEntry[] = externalEvents.map((e): TimelineEntry => ({
    title: e.title, start: e.start, end: e.end, role: externalRole(e.id),
    origin: e.organizedBySelf === true ? "own_event" : "others_event",
    ...privateFlag(e.private === true),
  }));

  const beforeScheduler: TimelineEntry[] = priorEvents.map((e): TimelineEntry => ({
    title: titleOf(titles, e.task_id), start: e.start, end: e.end,
    role: movedChunks.has(e.chunk_id) ? "moved-from" : removedChunks.has(e.chunk_id) ? "removed" : "existing",
    origin: "task",
    ...(isMeetingTask(e.task_id) ? { isMeeting: true } : {}),
    ...privateFlag(privateTaskIds.has(e.task_id)),
  }));
  const afterScheduler: TimelineEntry[] = proposedSchedule.map((e): TimelineEntry => {
    const meetingFlag = { ...(isMeetingTask(e.task_id) ? { isMeeting: true } : {}), ...privateFlag(privateTaskIds.has(e.task_id)) };
    if (movedChunks.has(e.chunk_id)) {
      return { title: titleOf(titles, e.task_id), start: e.start, end: e.end, role: "moved-to", movedFrom: movedFromStart.get(e.chunk_id), origin: "task", ...meetingFlag };
    }
    return { title: titleOf(titles, e.task_id), start: e.start, end: e.end, role: addedChunks.has(e.chunk_id) ? "added" : "existing", origin: "task", ...meetingFlag };
  });

  const before = [...beforeScheduler, ...externalEntries];
  const after = [...afterScheduler, ...externalEntries];

  // Group by local day; keep only days that contain a non-"existing" change.
  const dayKeys = new Set<string>();
  for (const e of [...before, ...after]) if (e.role !== "existing") dayKeys.add(localDayKey(e.start, tz));

  const days: DayView[] = [...dayKeys].sort().map((date) => ({
    date,
    before: before.filter((e) => localDayKey(e.start, tz) === date).sort(byStart),
    after: after.filter((e) => localDayKey(e.start, tz) === date).sort(byStart),
  }));

  const dropped: DroppedView[] = diff.dropped.map((d) => ({
    title: titles[d.task_id] ?? d.title ?? d.task_id, reason: d.reason, constraints: d.contributing_constraints,
    ...privateFlag(privateTaskIds.has(d.task_id)),
  }));

  const warnings = input.warnings ?? [];
  const remedy: { meetingFindRemedy?: true } =
    input.meetingFindEnabled === true && warnings.some(isUnresolvedClashWarning) ? { meetingFindRemedy: true } : {};
  if (!tracked) return { tz, window, trigger, isEmpty: diff.isEmpty, days, dropped, warnings, ...remedy };
  const privateWarnings = warnings.filter((w) => (input.privateWarnings ?? []).includes(w));
  return {
    tz, window, trigger, isEmpty: diff.isEmpty, days, dropped, warnings,
    privacyTagged: true,
    ...(privateWarnings.length > 0 ? { privateWarnings } : {}),
    ...remedy,
  };
}

/** The tail of body.warnings' entry for a displaced meeting with no common
 *  slot this week (G-D18): group-moves/orchestrate.ts writes
 *  "<title>: unresolved_clash". */
const CLASH_SUFFIX = `: ${UNRESOLVED_CLASH_CODE}`;

/** The meeting an unresolved-clash warning names ("Busy" once redacted), or
 *  null for any other warning. */
export function unresolvedClashTitle(w: string): string | null {
  return w.endsWith(CLASH_SUFFIX) && w.length > CLASH_SUFFIX.length ? w.slice(0, -CLASH_SUFFIX.length) : null;
}

export function isUnresolvedClashWarning(w: string): boolean {
  return unresolvedClashTitle(w) !== null;
}
