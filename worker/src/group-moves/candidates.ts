// Group-cost meeting moves: which meetings a resolve should hand to the
// placement core, and the memo fingerprint (the group-cost displacement plan
// in internal design notes: "New module", "The memo", G-D2, G-D5, G-D6, G-D22).
//
// Pure: no D1, no provider, no env. Inputs are minimal structural types so the
// module does not depend on how prepare-problem.ts lays out PreparedProblem;
// the resolve maps its own fields onto them. Nothing returned here carries an
// event title or an address (ids, instants and kinds only), so any of it may
// go into a log line. Every number in group-moves/ is a deployment var
// (group-moves/config.ts); this module has none.

import { OPTICAL_FIND_KEY, type CalendarEvent } from "../providers/types";
import { deriveBusyBlocks } from "../planning/busy-blocks";
import { MEETING_SOURCE_KIND, isOwnedMovableMeeting } from "../meetings/identify";
import { ceilToQuarter, floorToQuarter, fromLocalNaiveCompatible } from "../planning/datetime";
import { MS_PER_MINUTE } from "./config";
import { computePlanHash } from "../planning/plan-hash";
import { chunkIdsOfTask } from "../planning/chunk-ids";
import type { LocalNaive, Solution } from "../planning/solver-contract";

/** One block of the organiser's hard busy, UTC ISO, quarter-rounded outward.
 *  `id` is the calendar event id (`source: "event"`) or the task id
 *  (`source: "pin"`). */
export interface HardBusyBlock {
  source: "event" | "pin";
  id: string;
  start: string;
  end: string;
}

/** A task as far as a live pin goes. The solver pins the first chunk it is
 *  handed, and build-problem.ts drops completed chunks before that, so the pin
 *  covers the first chunk that isn't completed. */
export interface PinnedTaskLike {
  id: string;
  pinned_at?: string | null;
  duration_minutes?: number;
  chunks?: { duration_minutes: number }[];
}

export interface OrganiserHardBusyInput {
  /** The organiser's window read. */
  events: CalendarEvent[];
  tz: string;
  tentativeIsBusy: boolean;
  /** The promoted (movable) meetings' event ids: the solve may move them, so
   *  they are not hard busy. A frozen meeting is not in this set and stays. */
  movableEventIds: Set<string>;
  /** The solve's tasks; a pin at or after the placement floor is live (the
   *  rule build-problem.ts applies before it emits `pinned_at`). */
  tasks: PinnedTaskLike[];
  placementFloor: string;
  /** Chunk ids already done (`${taskId}#${index}`, chunkIdsOfTask): skipped
   *  when finding the chunk a pin holds. */
  completedChunkIds: Set<string>;
}

/** The organiser's hard busy: one block per event under deriveBusyBlocks
 *  (scheduler chunks, cancelled and non-busy tentative events excluded, the
 *  movable meetings excluded, so frozen meetings remain), plus each live pin's
 *  first chunk that isn't completed. Blocks are kept per source (not merged) so a caller can drop
 *  a meeting's own block by id. */
export function organiserHardBusy(input: OrganiserHardBusyInput): HardBusyBlock[] {
  const opts = { tz: input.tz, tentativeIsBusy: input.tentativeIsBusy, excludeEventIds: input.movableEventIds };
  const events: HardBusyBlock[] = input.events.flatMap((e) =>
    deriveBusyBlocks([e], opts).map((b) => ({ source: "event" as const, id: b.id, start: b.startUtc, end: b.endUtc })),
  );
  const floorMs = Date.parse(input.placementFloor);
  const pins: HardBusyBlock[] = [];
  for (const t of input.tasks) {
    if (!t.pinned_at) continue;
    const startMs = Date.parse(t.pinned_at);
    if (!(startMs >= floorMs)) continue;
    const ids = chunkIdsOfTask(t);
    const lengths = t.chunks && t.chunks.length > 0 ? t.chunks.map((c) => c.duration_minutes) : [t.duration_minutes];
    const index = ids.findIndex((id) => !input.completedChunkIds.has(id));
    const minutes = index < 0 ? undefined : lengths[index];
    if (minutes === undefined) continue;
    pins.push({
      source: "pin",
      id: t.id,
      start: floorToQuarter(new Date(startMs).toISOString()),
      end: ceilToQuarter(new Date(startMs + minutes * MS_PER_MINUTE).toISOString()),
    });
  }
  return [...events, ...pins];
}

/** A meeting the placement core should price. */
export interface GroupMoveCandidate {
  taskId: string;
  /** `displaced`: the live slot overlaps the organiser's hard busy (G-D5,
   *  forced). `fit`: the organiser's solve wants it elsewhere (G-D4). */
  kind: "displaced" | "fit";
  /** A meeting the meeting find booked (frozen `group_placed`, G-D6). */
  found: boolean;
  /** The live slot, UTC ISO. */
  currentStart: string;
  currentEnd: string;
  /** Found meetings: the calendar event id. */
  eventId?: string;
  /** Moved meetings: where the organiser's solve put it, UTC ISO. */
  proposedStart?: string;
}

interface Slot {
  start: string;
  end: string;
}

/** Half-open [start, end) overlap; touching end-to-start does not overlap. */
export function overlaps(a: Slot, b: Slot): boolean {
  return Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);
}

/** The earliest live start a candidate may have (CRA): not before the
 *  placement floor, and past the meeting's notice measured from now (on the
 *  quarter), as the placement core and a remembered slot's check measure it.
 *  In a current week the floor is ceilToQuarter(now), so this is the floor
 *  plus the notice; in a week that has not started it is the window's start
 *  once the notice has run out by then, so the window's first day is not
 *  lost to a notice that was already served. UTC ISO. */
export function candidateNotBefore(floorMs: number, nowMs: number, noticeMs: number): string {
  const fromNow = Date.parse(ceilToQuarter(new Date(nowMs).toISOString())) + noticeMs;
  return new Date(Math.max(floorMs, fromNow)).toISOString();
}

/** NaN-safe: an unparseable start is never at or after anything. */
function startsAtOrAfter(start: string, notBefore: string): boolean {
  return Date.parse(start) >= Date.parse(notBefore);
}

/** The meeting's own slot as the solver sees it: quarter-rounded outward,
 *  as its busy block would be. */
function gridSlot(start: string, end: string): Slot {
  return { start: floorToQuarter(start), end: ceilToQuarter(end) };
}

export interface MeetingTaskLike {
  id: string;
  source?: { kind?: string; external_id?: string } | null;
}

export interface DisplacedFoundInput {
  /** The solve's meeting task rows (any others are ignored). */
  meetingTasks: MeetingTaskLike[];
  /** The organiser's window read. */
  events: CalendarEvent[];
  /** organiserHardBusy over the same read. */
  hardBusy: HardBusyBlock[];
  /** The earliest live start a candidate may have: candidateNotBefore with
   *  the found-meeting notice (G-D12). A meeting starting earlier (past, or
   *  inside the notice) can't be moved and is skipped. */
  notBefore: string;
}

/** Found meetings (an owned meeting row whose live event carries
 *  `optical_find`) whose slot overlaps the organiser's hard busy, other than
 *  their own block. The organiser's solve never sees a found meeting as
 *  movable, so this is the only way one becomes a candidate (G-D2, G-D6). */
export function displacedFoundMeetings(input: DisplacedFoundInput): GroupMoveCandidate[] {
  const eventById = new Map(input.events.map((e) => [e.id, e]));
  const out: GroupMoveCandidate[] = [];
  for (const task of input.meetingTasks) {
    if (task.source?.kind !== MEETING_SOURCE_KIND || !task.source.external_id) continue;
    const event = eventById.get(task.source.external_id);
    if (event === undefined) continue;
    if (event.extendedProperties?.private?.[OPTICAL_FIND_KEY] === undefined) continue;
    if (!isOwnedMovableMeeting(event)) continue;
    if (!startsAtOrAfter(event.start, input.notBefore)) continue;
    const slot = gridSlot(event.start, event.end);
    const clash = input.hardBusy.some((b) => !(b.source === "event" && b.id === event.id) && overlaps(slot, b));
    if (!clash) continue;
    out.push({
      taskId: task.id,
      eventId: event.id,
      kind: "displaced",
      found: true,
      currentStart: new Date(event.start).toISOString(),
      currentEnd: new Date(event.end).toISOString(),
    });
  }
  return out;
}

/** What movedMeetings reads off the prepared problem. */
export interface MovedMeetingsPrepared {
  /** The solve's wall clock (solution starts are local-naive in it). */
  homeTz: string;
  /** Promoted meetings with an Optical attendee (G-D1). */
  groupEligibleTaskIds: Set<string>;
  /** The diff baseline: a promoted meeting's live slot is its `${id}#0` entry. */
  priorEvents: { task_id: string; chunk_id: string; start: string; end: string }[];
  /** The organiser's hard busy. A promoted meeting's own event is never in it
   *  (organiserHardBusy excludes the movable set). */
  hardBusy: HardBusyBlock[];
  /** The earliest live start a candidate may have: candidateNotBefore with
   *  the ordinary-meeting notice (MEETING_MIN_NOTICE_MINUTES). */
  notBefore: string;
}

/** Group-eligible meetings whose live start is at or after `notBefore` and
 *  that the organiser's solve either scheduled at another start (G-D2;
 *  `displaced` when the live slot overlaps hard busy, else `fit`) or left
 *  unscheduled while their live slot overlaps hard busy (`displaced`, no
 *  `proposedStart`). A dropped meeting with no clash is not a candidate. */
export function movedMeetings(solution: Pick<Solution, "schedule">, prepared: MovedMeetingsPrepared): GroupMoveCandidate[] {
  const live = new Map<string, Slot>();
  for (const e of prepared.priorEvents) {
    if (prepared.groupEligibleTaskIds.has(e.task_id) && e.chunk_id === `${e.task_id}#0`) live.set(e.task_id, e);
  }
  const scheduled = new Map<string, string>();
  for (const chunk of solution.schedule) {
    if (chunk.chunk_id === `${chunk.task_id}#0`) scheduled.set(chunk.task_id, chunk.start);
  }
  const out: GroupMoveCandidate[] = [];
  for (const [taskId, slot] of live) {
    if (!startsAtOrAfter(slot.start, prepared.notBefore)) continue;
    const currentStart = new Date(slot.start).toISOString();
    const clash = prepared.hardBusy.some((b) => overlaps(gridSlot(slot.start, slot.end), b));
    const local = scheduled.get(taskId);
    const proposedStart = local === undefined ? undefined : fromLocalNaiveCompatible(local as LocalNaive, prepared.homeTz);
    if (proposedStart === undefined ? !clash : Date.parse(proposedStart) === Date.parse(currentStart)) continue;
    out.push({
      taskId,
      kind: clash ? "displaced" : "fit",
      found: false,
      currentStart,
      currentEnd: new Date(slot.end).toISOString(),
      ...(proposedStart !== undefined ? { proposedStart } : {}),
    });
  }
  return out;
}

export interface FingerprintInput {
  /** occurrenceKey(iCalUID, start) of the meeting's live event. */
  occurrenceKey: string;
  currentStart: string;
  currentEnd: string;
  /** Opaque participant identities (addresses or subjects): order and
   *  duplicates don't matter. Never appear in the output. */
  participants: string[];
  kind: GroupMoveCandidate["kind"];
  /** The organiser's hard busy; only blocks overlapping the current slot count. */
  hardBusy: HardBusyBlock[];
}

/** The memo fingerprint (G-D16): computePlanHash hex (canonical JSON, SHA)
 *  over the occurrence key, current start and end, participant set, kind and
 *  the hard-busy blocks overlapping the current slot. A memo is reused only while this still matches. */
export async function fingerprint(input: FingerprintInput): Promise<string> {
  const slot = gridSlot(input.currentStart, input.currentEnd);
  const clashes = input.hardBusy
    .filter((b) => overlaps(slot, b))
    .map((b) => [b.source, b.id, new Date(b.start).toISOString(), new Date(b.end).toISOString()].join("|"))
    .sort();
  return computePlanHash({
    occurrenceKey: input.occurrenceKey,
    currentStart: new Date(input.currentStart).toISOString(),
    currentEnd: new Date(input.currentEnd).toISOString(),
    participants: [...new Set(input.participants)].sort(),
    kind: input.kind,
    hardBusy: [...new Set(clashes)],
  });
}

const rankFoundDisplaced = 0;
const rankDisplaced = rankFoundDisplaced + 1;
const rankFit = rankDisplaced + 1;

function rank(c: GroupMoveCandidate): number {
  if (c.kind === "fit") return rankFit;
  return c.found ? rankFoundDisplaced : rankDisplaced;
}

/** The per-resolve cap's order (G-D22): displaced found meetings first, then
 *  displaced ordinary ones, then fit candidates, each by current start (task
 *  id breaks a tie). Returns a new array; the caller takes the first N. */
export function orderForCap(candidates: readonly GroupMoveCandidate[]): GroupMoveCandidate[] {
  return [...candidates].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Date.parse(a.currentStart) - Date.parse(b.currentStart) ||
      (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0),
  );
}
