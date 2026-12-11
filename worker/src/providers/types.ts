import { z } from "zod";

export const CalendarEventSchema = z.object({
  id: z.string(),
  summary: z.string(),
  start: z.string(),
  end: z.string(),
  // location/description are WRITE-ONLY: createEvent/updateEvent send them,
  // but no provider populates them on read (both fetch only the fields their
  // mappers consume: GOOGLE_EVENT_ITEM_FIELDS / GRAPH_EVENT_SELECT).
  location: z.string().optional(),
  description: z.string().optional(),
  colorId: z.string().optional(),
  // The RFC 5545 UID (Google iCalUID, Graph iCalUId): the only identity an
  // organiser's event shares with its attendees' copies (event ids differ per
  // calendar; Graph doesn't propagate extended properties). Google gives
  // every occurrence of a recurring series the same iCalUID (Graph: one per
  // occurrence), so meeting find matches shared meetings on iCalUID + start
  // (planning/prepare-problem.ts occurrenceKey). Set only when the provider
  // sent one.
  iCalUID: z.string().optional(),
  // Free/busy metadata threaded from the provider so build-problem.ts can apply
  // free/busy rules (cancelled/tentative/all-day-OOO) at the single busy-
  // computation site. All optional + additive: events that omit them parse and
  // are treated as confirmed, timed, opaque busy events (the historical default).
  status: z.string().optional(),
  eventType: z.string().optional(),
  isAllDay: z.boolean().optional(),
  // Ownership + attendees, surfaced for owned-movable-meeting detection. All
  // optional + additive: events that omit them parse exactly as before.
  organizer: z
    .object({ email: z.string().optional(), self: z.boolean().optional() })
    .optional(),
  guestsCanModify: z.boolean().optional(),
  // Delegated access, decision 37: the provider marks the event private
  // (Google visibility private|confidential, Graph sensitivity
  // private|confidential). Set only when true; absent = not private.
  private: z.boolean().optional(),
  attendees: z
    .array(
      z.object({
        email: z.string(),
        responseStatus: z
          .enum(["needsAction", "declined", "tentative", "accepted"])
          .optional(),
        optional: z.boolean().optional(),
        resource: z.boolean().optional(), // room/equipment — excluded from people count
        self: z.boolean().optional(),
      }),
    )
    .optional(),
  extendedProperties: z
    .object({
      private: z.record(z.string()).optional(),
      shared: z.record(z.string()).optional(),
    })
    .default({}),
});
export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const ChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("upsert"), event: CalendarEventSchema }),
  z.object({ kind: z.literal("delete"), eventId: z.string() }),
]);
export type Change = z.infer<typeof ChangeSchema>;

export const IncrementalResultSchema = z.object({
  changes: z.array(ChangeSchema),
  nextSyncToken: z.string(),
  syncTokenInvalidated: z.boolean(),
});
export type IncrementalResult = z.infer<typeof IncrementalResultSchema>;

export interface Subscription {
  channelId: string;
  channelToken: string;
  resourceId: string;
  expiresAt: string;
}

export const SCHEDULER_CHUNK_ID_KEY = "scheduler_chunk_id";

// Private extended-property key stamped on an imported owned-meeting event so a
// re-sync recognises it as already imported and recovers the owning task row id.
// Mirrors SCHEDULER_CHUNK_ID_KEY (used for scheduler-created chunk events).
export const OPTICAL_MEETING_TASK_ID_KEY = "optical_meeting_task_id";

// Private extended-property key carrying the origin of the Optical deployment
// that created the event (deploymentIdFromEnv, providers/deployment-scope.ts).
// Several deployments can be connected to one calendar; an event stamped by
// another deployment is foreign and its ownership tags are stripped on read.
export const OPTICAL_DEPLOYMENT_KEY = "optical_deployment";

// Private extended-property keys stamped on a booking-page booking's event
// (booking/route.ts) and a meeting poll's booked event (polls/booking.ts).
export const OPTICAL_BOOKING_KEY = "optical_booking";
export const OPTICAL_POLL_ID_KEY = "optical_poll_id";

// Private extended-property key carrying the meeting-find id, stamped by the
// find book handler on the meeting it books; an owned meeting carrying it is
// frozen (never relocated). Like optical_poll_id it is NOT deployment-scoped
// (deployment-scope.ts): freezing another deployment's found meeting is the
// safe direction.
export const OPTICAL_FIND_KEY = "optical_find";
