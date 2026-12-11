import type { CalendarProvider } from "../providers/calendar-provider";
import type { CalendarEvent } from "../providers/types";
import { OPTICAL_MEETING_TASK_ID_KEY } from "../providers/types";
import { isOwnedMovableMeeting, MEETING_SOURCE_KIND } from "./identify";
import { BODY_KEEPING_STORED_PLACEMENT_SQL, bodyKeepingStoredPlacementBinds } from "../group-moves/memo-sql";

export interface SyncOpts {
  churnMultiplierCap: number; // reserved for future per-row stamping; not stored today
  /** Decision 37: write source.private (an explicit boolean) on every meeting
   *  row. Set only under DELEGATION_ENABLED; with the flag off the field is
   *  stripped, so rows are today's. */
  markPrivate?: boolean;
  /** G18/G22: store and refresh `meeting_attendees` on every meeting row.
   *  Set only under GROUP_COST_MOVES_ENABLED (readGroupMoveConfig.enabled);
   *  with the flag off the sync is main's: it writes no list, refreshes no row
   *  for one, and keeps a list stored while the flag was on as any other
   *  body key. */
  storeAttendees?: boolean;
}

function durationMinutes(e: CalendarEvent): number {
  return Math.max(15, Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60_000));
}

/** The source.private a meeting row should carry (decision 37): with the
 *  flag on always a boolean, so an unmarked meeting row can be read as
 *  private (fail closed, delegations/private-access.ts); flag off, none. */
function privateMark(e: CalendarEvent, markPrivate: boolean): boolean | undefined {
  return markPrivate ? e.private === true : undefined;
}

/** A meeting row's source: decision 37 marks whether it was imported from a
 *  PRIVATE event, so a delegate without private-event access reads its title
 *  as "Busy". */
function meetingSource(e: CalendarEvent, markPrivate: boolean): { kind: typeof MEETING_SOURCE_KIND; external_id: string; private?: boolean } {
  const mark = privateMark(e, markPrivate);
  return { kind: MEETING_SOURCE_KIND, external_id: e.id, ...(mark !== undefined ? { private: mark } : {}) };
}

/** G18: the addresses a meeting row stores as `meeting_attendees`, so an
 *  assistant can rebook "the same people" in another week. Every
 *  non-resource, non-self attendee, declined and optional ones included (they
 *  were invited; a rebook invites them again). Event order, each address once
 *  (case-insensitive, first spelling kept). Server-written: no client schema
 *  accepts the key (handlers/tasks.ts keeps it whole across a PATCH). */
export function meetingAttendeeAddresses(e: CalendarEvent): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of e.attendees ?? []) {
    if (a.resource || a.self) continue;
    const key = a.email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a.email);
  }
  return out;
}

function sameAddresses(stored: unknown, live: string[]): boolean {
  return Array.isArray(stored) && stored.length === live.length && stored.every((a, i) => a === live[i]);
}

export interface MeetingRow {
  id: string;
  body: string;
  status: string;
}

/** One row write the sync would make, in the order it makes them (the order of
 *  the owned events). `body` is the exact JSON the writer stores. */
export type MeetingUpsert =
  | { kind: "insert"; id: string; eventId: string; body: string }
  | { kind: "update"; id: string; eventId: string; body: string };

/** Everything syncOwnedMeetings writes for one window, computed without
 *  writing. The read-only prepare (planning/prepare-problem.ts) overlays it on
 *  its task load instead of applying it. */
export interface OwnedMeetingPlan {
  /** The created_at/updated_at stamped on every inserted, refreshed and
   *  cancelled row. */
  now: string;
  upserts: MeetingUpsert[];
  /** Row ids whose in-window event vanished: set to status 'cancelled'. */
  cancels: string[];
  /** The events the writer tags with optical_meeting_task_id (one per insert,
   *  right after its INSERT). */
  tags: { eventId: string; taskId: string }[];
}

/** Every meeting-kind row of the owner, any status. Owner-scoped read. */
export async function loadOwnedMeetingRows(db: D1Database, ownerSubject: string): Promise<MeetingRow[]> {
  const { results } = await db
    .prepare(
      "SELECT id, body, status FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.kind') = ?",
    )
    .bind(ownerSubject, MEETING_SOURCE_KIND)
    .all<MeetingRow>();
  return results;
}

/** The pure half of the sync: given the owner's meeting rows and the window's
 *  events, the rows it would insert, refresh and cancel and the events it would
 *  tag. No D1, no calendar. `idFn` mints a new row's id. */
export function computeOwnedMeetingRows(
  rows: MeetingRow[],
  events: CalendarEvent[],
  windowStartMs: number,
  windowEndMs: number,
  opts: SyncOpts,
  now: string,
  idFn: () => string = () => crypto.randomUUID(),
): OwnedMeetingPlan {
  const markPrivate = opts.markPrivate === true;
  const storeAttendees = opts.storeAttendees === true;
  const owned = events.filter(isOwnedMovableMeeting);

  // Existing meeting rows for this owner, indexed by external event id.
  const rowByEventId = new Map<string, MeetingRow & { eventId: string }>();
  for (const r of rows) {
    const body = JSON.parse(r.body) as { source?: { external_id?: string } };
    const eventId = body.source?.external_id;
    if (eventId) rowByEventId.set(eventId, { ...r, eventId });
  }

  const seenEventIds = new Set<string>();
  const plan: OwnedMeetingPlan = { now, upserts: [], cancels: [], tags: [] };

  for (const e of owned) {
    seenEventIds.add(e.id);
    const existing = rowByEventId.get(e.id);

    if (existing) {
      // Refresh title/duration/start/attendees from the live event; preserve user-set
      // priority/pin/must_include/status.
      const body = JSON.parse(existing.body) as Record<string, unknown>;
      const storedPrivate = (body.source as { private?: unknown } | undefined)?.private;
      const attendees = storeAttendees ? meetingAttendeeAddresses(e) : null;
      const changed =
        body.title !== e.summary ||
        body.duration_minutes !== durationMinutes(e) ||
        body.earliest_start !== e.start ||
        storedPrivate !== privateMark(e, markPrivate) ||
        (attendees !== null && !sameAddresses(body.meeting_attendees, attendees));
      if (changed) {
        body.title = e.summary;
        if (attendees !== null) body.meeting_attendees = attendees;
        body.source = meetingSource(e, markPrivate);
        body.duration_minutes = durationMinutes(e);
        body.earliest_start = e.start; // live meeting-time MARKER only; build-problem floors the wire earliest_start at now+min-notice so the meeting can still move earlier
        body.updated_at = now;
        plan.upserts.push({ kind: "update", id: existing.id, eventId: e.id, body: JSON.stringify(body) });
      }
      continue;
    }

    // New owned meeting → create a row, then tag the event so a future sync
    // recognises it. (If the event already carries a tag but we have no row —
    // e.g. a row was deleted — we still create a fresh row and re-tag.)
    const taskId = idFn();
    const body = {
      id: taskId,
      title: e.summary,
      context: "meeting" as const,
      priority: 100,
      duration_minutes: durationMinutes(e),
      must_include: true,
      earliest_start: e.start,
      source: meetingSource(e, markPrivate),
      ...(storeAttendees ? { meeting_attendees: meetingAttendeeAddresses(e) } : {}),
      status: "pending" as const,
      created_at: now,
      updated_at: now,
    };
    plan.upserts.push({ kind: "insert", id: taskId, eventId: e.id, body: JSON.stringify(body) });
    plan.tags.push({ eventId: e.id, taskId });
  }

  // Cancellation: a meeting row whose meeting time is inside THIS window but
  // whose event is absent from the fetched owned set was deleted/cancelled.
  // Window-scoped so meetings in other weeks are never touched.
  for (const [eventId, row] of rowByEventId) {
    if (seenEventIds.has(eventId)) continue;
    if (row.status === "cancelled") continue;
    const body = JSON.parse(row.body) as { earliest_start?: string };
    const startMs = body.earliest_start ? Date.parse(body.earliest_start) : NaN;
    if (Number.isFinite(startMs) && startMs >= windowStartMs && startMs < windowEndMs) {
      plan.cancels.push(row.id);
    }
  }
  return plan;
}

/** Reconcile owned movable meetings in `events` against the tasks table.
 *  Runs BEFORE loadPendingTasks (like runRecurrenceSweep) so freshly-imported
 *  meetings are placed the same resolve. Idempotent. Feature-flag gating is the
 *  caller's responsibility (only call when meetingConfig.enabled). */
export async function syncOwnedMeetings(
  db: D1Database,
  cal: CalendarProvider,
  ownerSubject: string,
  events: CalendarEvent[],
  windowStartMs: number,
  windowEndMs: number,
  opts: SyncOpts,
): Promise<void> {
  const rows = await loadOwnedMeetingRows(db, ownerSubject);
  const plan = computeOwnedMeetingRows(rows, events, windowStartMs, windowEndMs, opts, new Date().toISOString());
  await applyOwnedMeetingRows(db, cal, ownerSubject, plan);
}

/** The writer: applies a computed plan in its order — each refresh or insert
 *  (an insert followed by its event tag), then the cancellations. */
async function applyOwnedMeetingRows(
  db: D1Database,
  cal: CalendarProvider,
  ownerSubject: string,
  plan: OwnedMeetingPlan,
): Promise<void> {
  const { now } = plan;
  for (const u of plan.upserts) {
    if (u.kind === "update") {
      await db
        // G19: the group-placement memo is the row's at write time, not the
        // copy computeOwnedMeetingRows read (group-moves/memo.ts).
        .prepare(`UPDATE tasks SET body = ${BODY_KEEPING_STORED_PLACEMENT_SQL}, updated_at = ? WHERE id = ? AND owner_subject = ?`)
        .bind(...bodyKeepingStoredPlacementBinds(u.body), now, u.id, ownerSubject)
        .run();
      continue;
    }
    await db
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(u.id, ownerSubject, u.body, "pending", now, now)
      .run();
    // Tag the event (merge into private extended properties). Best-effort: a
    // failure here just means the next sync re-imports — guard against dupes by
    // the source.external_id row lookup above, so re-import is a no-op.
    try {
      await cal.updateEvent(u.eventId, {
        extendedProperties: { private: { [OPTICAL_MEETING_TASK_ID_KEY]: u.id } },
      });
    } catch {
      // swallow — idempotent on next run
    }
  }

  for (const id of plan.cancels) {
    await db
      .prepare(
        "UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND owner_subject = ?",
      )
      .bind(now, id, ownerSubject)
      .run();
  }
}
