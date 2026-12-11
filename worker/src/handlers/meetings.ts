// G17 (internal design notes, "Remedy for an
// unresolved clash"; G-D23, G-D25): cancelMeeting, the cancel half of "cancel
// and rebook". Deletes the calendar event of a meeting the caller organises
// (the provider sends the attendees its cancellation), then marks the meeting
// row cancelled. Modelled on cancelBooking (handlers/booking-page.ts): the same
// gate order, delete-before-mark, idempotence and agent-confirm replay.
//
// Rides OWNED_MEETINGS_ENABLED alone (G-D23): a meeting row exists only where
// the owned-meetings sync imports them.
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { defaultCalendarProvider } from "../index-providers";
import { requireOwner } from "../middleware/owner-gate";
import { readMeetingConfig } from "../meetings/config";
import { MEETING_SOURCE_KIND } from "../meetings/identify";
import { getTaskRow } from "../db/d1";
import { writeAudit } from "../db/audit";
import { getHomeTz } from "../db/users";
import { formatDateTime } from "../polls/emails";
import type { CalendarProvider } from "../providers/calendar-provider";
import { OPTICAL_BOOKING_KEY, OPTICAL_POLL_ID_KEY, type CalendarEvent } from "../providers/types";
import { handleDelegatedDenial } from "../delegations/access-denied";
import { hidesPrivate, isPrivateTaskBody } from "../delegations/private-access";
import { REDACTED_TITLE } from "../diff/redact-snapshot";
import { log } from "../util/json-log";
import { confirmationRequired } from "../confirm/gate";
import { deferForConfirmation, confirmationResponses } from "../confirm/defer";
import { registerConfirmableOp } from "../confirm/registry";
import { D } from "../schema/descriptions";

const CANCEL_OP = "cancelMeeting";

const ErrorResponse = z.object({
  error: z.string().describe("Machine-readable error code."),
  detail: z.string().optional().describe("Human-readable detail; not machine-readable."),
});

const CancelMeetingResponse = z.object({
  task_id: z.string().describe(D.meetings.cancel.taskId),
  status: z.literal("cancelled").describe(D.meetings.cancel.status),
  event_deleted: z.boolean().describe(D.meetings.cancel.eventDeleted),
}).describe("The cancelled meeting.");

type MeetingBody = { title?: string; source?: { kind?: unknown; external_id?: unknown } | null };
type Row = { id: string; status: string; body: MeetingBody; eventId: string };

type CancelError = { kind: "error"; status: 404 | 409 | 502; error: string; detail: string };
type CancelDone = { kind: "done"; taskId: string; eventDeleted: boolean };
type CancelOutcome<R> = CancelDone | CancelError | { kind: "stopped"; value: R };

const cancelError = (status: CancelError["status"], error: string, detail: string): CancelError =>
  ({ kind: "error", status, error, detail });

const NOT_FOUND = cancelError(404, "meeting_not_found", "No meeting of yours has that task id.");
const ACCESS_LOST = cancelError(409, "delegation_access_lost", "Access to this calendar has been withdrawn.");

/** The caller's own meeting-kind row, or null (no row, another owner's, or
 *  an ordinary task: from this op's point of view those do not exist). */
async function loadMeetingRow(env: Env, owner: string, taskId: string): Promise<Row | null> {
  const row = await getTaskRow<MeetingBody>(env.DB, owner, taskId);
  const source = row?.body?.source;
  if (!row || source?.kind !== MEETING_SOURCE_KIND || typeof source.external_id !== "string") return null;
  return { id: row.id, status: row.status, body: row.body, eventId: source.external_id };
}

/** Cancel one of `owner`'s meetings: read the live event, delete it with the
 *  attendees notified, then mark the row cancelled. Shared by the handler and
 *  the agent-confirm replay.
 *
 *  Refusals, before anything is written: no meeting row of the caller's → 404;
 *  a live event the caller doesn't organise → 404 (only the organiser's
 *  delete cancels a meeting for everyone); a poll's booking → 409
 *  poll_booking (that meeting belongs to the poll); a booking-page booking →
 *  409 use_cancel_booking (cancelBooking also releases its bookings row).
 *
 *  Idempotent: an event already gone (or provider-cancelled) answers done
 *  with `eventDeleted: false` and marks the row. `checkpoint` runs on a live,
 *  cancellable event before any write: the handler defers there for an
 *  agent-confirm client, the replay checks the event is still the one the user
 *  approved.
 *
 *  Delete BEFORE the mark, as cancelBooking does: a crash in between leaves a
 *  live row whose event is gone, which the next meeting sync cancels; the
 *  reverse order could leave a live event for a cancelled row. The mark is a
 *  CAS on the status, so of concurrent cancels one records the cancel (audit,
 *  `eventDeleted: true`); the provider treats a repeat delete of a gone event
 *  as success, so both reach it. */
async function cancelMeetingCore<R>(
  env: Env,
  owner: string,
  taskId: string,
  io: {
    actor?: string;
    calendar?: CalendarProvider;
    now?: Date;
    checkpoint?: (row: Row, event: CalendarEvent) => Promise<R | null>;
  },
): Promise<CancelOutcome<R>> {
  const row = await loadMeetingRow(env, owner, taskId);
  if (!row) return NOT_FOUND;

  const cal = io.calendar ?? await defaultCalendarProvider(env, owner, undefined, { actor: io.actor });
  let event: CalendarEvent | null;
  try {
    event = await cal.getEvent(row.eventId);
  } catch (err) {
    if ((await handleDelegatedDenial(env, err)) === "lost") {
      return ACCESS_LOST;
    }
    console.error("meeting_cancel_read_failed", { taskId: row.id, error: err instanceof Error ? err.name : "unknown" });
    return cancelError(502, "calendar_read_failed", "The meeting's calendar event could not be read; nothing was changed. Try again.");
  }

  let deleted = false;
  if (event && event.status !== "cancelled") {
    const priv = event.extendedProperties?.private ?? {};
    if (priv[OPTICAL_POLL_ID_KEY] !== undefined) {
      return cancelError(409, "poll_booking", "This meeting was booked by a meeting poll; cancel the poll's meeting in your calendar instead.");
    }
    if (priv[OPTICAL_BOOKING_KEY] !== undefined) {
      return cancelError(409, "use_cancel_booking", "This meeting is a booking-page booking; cancel it with cancelBooking so the booking is released too.");
    }
    if (event.organizer?.self !== true) return NOT_FOUND;

    const stop = io.checkpoint ? await io.checkpoint(row, event) : null;
    if (stop !== null) return { kind: "stopped", value: stop };

    try {
      await cal.deleteEvent(row.eventId, { notifyAttendees: true });
      deleted = true;
    } catch (err) {
      if ((await handleDelegatedDenial(env, err)) === "lost") {
        return ACCESS_LOST;
      }
      console.error("meeting_cancel_delete_failed", { taskId: row.id, error: err instanceof Error ? err.name : "unknown" });
      return cancelError(502, "calendar_write_failed", "The calendar event could not be deleted; nothing was changed. Try again.");
    }
  }

  const now = (io.now ?? new Date()).toISOString();
  const r = await env.DB
    .prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND owner_subject = ? AND status != 'cancelled'")
    .bind(now, row.id, owner)
    .run();
  const won = r.meta.changes === 1;
  // This call records the cancel when it flipped the row, or when the row was
  // already cancelled (by hand) and this call deleted the live event. A lost
  // CAS on a row read live means a concurrent cancel (or the sync) closed it
  // first: that winner owns the record.
  const recorded = won || (row.status === "cancelled" && deleted);
  if (!recorded) return { kind: "done", taskId: row.id, eventDeleted: false };
  await writeAudit(env.DB, {
    subject: owner, actor: io.actor ?? owner, action: "meeting_cancelled", table_name: "tasks", source: "api",
  });
  log("meeting_cancelled", { taskId: row.id, eventDeleted: deleted, actedFor: io.actor !== undefined && io.actor !== owner });
  return { kind: "done", taskId: row.id, eventDeleted: deleted };
}

const CancelSummary = z.object({
  title: z.string(),
  when: z.string(),
  attendees: z.number().int(),
});
type CancelSummary = z.infer<typeof CancelSummary>;

/** What the confirm page shows. The title is "Busy" when the reader (under
 *  act-as, the delegate the email goes to) lacks the owner's private-event
 *  access and the meeting is private (decision 37). */
async function cancelSummary(env: Env, owner: string, row: Row, event: CalendarEvent, hide: boolean): Promise<CancelSummary> {
  const tz = await getHomeTz(env.DB, owner, env.SCHEDULER_TZ);
  const isPrivate = isPrivateTaskBody(row.body) || event.private === true;
  return {
    title: hide && isPrivate ? REDACTED_TITLE : event.summary,
    when: `${formatDateTime(event.start, tz)} (${tz})`,
    attendees: (event.attendees ?? []).filter((a) => !a.resource && !a.self).length,
  };
}

const refused = (reason: string, message: string) => ({ ok: false as const, reason, message });

registerConfirmableOp(CANCEL_OP, {
  label: "Cancel a meeting",
  payloadSchema: z.object({
    taskId: z.string(),
    expected: z.object({ event_id: z.string(), start: z.string(), end: z.string() }),
  }),
  summarySchema: CancelSummary,
  render: (s) => ({
    heading: "Cancel this meeting",
    text: [
      { label: "Meeting", value: s.title },
      { label: "When", value: s.when },
      { label: "Attendees", value: String(s.attendees) },
    ],
    notes: ["The meeting is deleted from your calendar and its attendees are sent a cancellation by your calendar."],
  }),
  replay: async (env, owner, { taskId, expected }, deps) => {
    if (!readMeetingConfig(env).enabled) {
      return refused("feature_disabled", "Owned meetings are turned off on this service, so nothing was changed.");
    }
    const stale = refused("stale", "This meeting changed after the cancellation was requested, so nothing was changed. Ask your AI agent again if you still want it cancelled.");
    const r = await cancelMeetingCore(env, owner, taskId, {
      actor: deps.actorSubject,
      calendar: deps.calendarProvider,
      checkpoint: async (row, event) =>
        row.eventId !== expected.event_id || event.start !== expected.start || event.end !== expected.end ? stale : null,
    });
    if (r.kind === "stopped") return r.value;
    if (r.kind === "error") return refused(r.error, `Nothing was changed: ${r.detail}`);
    return {
      ok: true,
      message: r.eventDeleted
        ? "The meeting was cancelled; its attendees have been sent the calendar's cancellation."
        : "The meeting was already gone from your calendar; it is marked cancelled.",
    };
  },
});

export function mountMeetingRoutes(app: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>) {
  // Auth and the flag before the validator, as the booking routes do: a
  // disabled or unauthenticated call gets 401/403, never a 400.
  app.use("/meetings/*", async (c, next) => {
    const owner = await requireOwner(c);
    if (owner instanceof Response) return owner;
    if (!readMeetingConfig(c.env).enabled) return c.json({ error: "feature_disabled" }, 403);
    await next();
    return;
  });

  const cancelRoute = createRoute({
    method: "post", path: "/meetings/{task_id}/cancel", operationId: CANCEL_OP, tags: ["meetings"],
    summary: "Cancel a meeting you organise",
    description: D.meetings.cancel.op,
    security: [{ BearerAuth: [] }],
    request: { params: z.object({ task_id: z.string().describe(D.meetings.cancel.taskIdParam) }) },
    responses: {
      200: { description: "Meeting cancelled.", content: { "application/json": { schema: CancelMeetingResponse } } },
      ...confirmationResponses,
      401: { description: "Missing/invalid bearer.", content: { "application/json": { schema: ErrorResponse } } },
      403: {
        description: "`feature_disabled` (OWNED_MEETINGS_ENABLED is not \"true\" on this deployment), `insufficient_scope` (needs scheduler:write), or the token carries no subject.",
        content: { "application/json": { schema: ErrorResponse } },
      },
      404: {
        description: "`meeting_not_found`: no meeting row of yours has that task id (ordinary tasks included), or its calendar event is not organised by you.",
        content: { "application/json": { schema: ErrorResponse } },
      },
      409: {
        description:
          "`poll_booking` (booked by a meeting poll; cancel it in your calendar), `use_cancel_booking` (a booking-page " +
          "booking; use cancelBooking, which also releases the booking), or `delegation_access_lost` (act-as: the " +
          "delegate's access to the calendar is gone).",
        content: { "application/json": { schema: ErrorResponse } },
      },
      502: {
        description: "`calendar_read_failed` or `calendar_write_failed`: the calendar event could not be read or deleted; nothing was changed. Retry.",
        content: { "application/json": { schema: ErrorResponse } },
      },
    },
  });
  app.openapi(cancelRoute, async (c) => {
    const owner = c.var.ownerSubject!; // set by the scoped requireOwner gate above
    const { task_id } = c.req.valid("param");
    const gated = confirmationRequired(c);
    const hide = hidesPrivate(c.var);
    const r = await cancelMeetingCore<Response>(c.env, owner, task_id, {
      actor: c.var.actorSubject,
      calendar: c.var.calendarProvider,
      checkpoint: gated
        ? async (row, event) => deferForConfirmation(c, {
          op: CANCEL_OP,
          payload: { taskId: row.id, expected: { event_id: row.eventId, start: event.start, end: event.end } },
          summary: await cancelSummary(c.env, owner, row, event, hide),
        })
        : undefined,
    });
    if (r.kind === "stopped") return r.value as never;
    if (r.kind === "error") return c.json({ error: r.error, detail: r.detail }, r.status);
    return c.json({ task_id: r.taskId, status: "cancelled" as const, event_deleted: r.eventDeleted }, 200);
  });
}
