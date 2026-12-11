import type { CalendarEvent, IncrementalResult, Subscription } from "./types";

export interface BusyInterval {
  start: string; // ISO-Z
  end: string; // ISO-Z
}

/** Per-calendar free/busy result: busy intervals, or an error string when that
 *  calendar is unreadable (unshared / private / not found). Never throws per
 *  calendar — the absence of visibility is data, surfaced as a warning upstream.
 *  `retryable`: the whole request failed transiently (throttled or a provider
 *  5xx), which says nothing about whether the calendar is visible; a caller
 *  that refuses on unreadable calendars (meeting find, D2) asks for a retry
 *  instead. */
export type FreeBusyResult = { busy: BusyInterval[] } | { error: string; retryable?: true };

export interface UpdateEventOptions {
  /** Notify attendees of the change (Google sendUpdates=all). Provider may
   *  no-op this knob (e.g. Microsoft auto-notifies). */
  notifyAttendees?: boolean;
}

export interface CreateEventOptions {
  /** Notify attendees of the invitation (Google sendUpdates=all). Provider
   *  may no-op this knob (e.g. Microsoft auto-notifies attendees on any
   *  meeting-relevant create — no sendUpdates equivalent). */
  notifyAttendees?: boolean;
  /** Attach a video-conference link. Google: a Meet conference, via
   *  conferenceDataVersion=1 + conferenceData.createRequest (keyed by
   *  conferenceRequestId below). Microsoft: a Teams meeting, via
   *  isOnlineMeeting:true + onlineMeetingProvider:"teamsForBusiness" —
   *  conferenceRequestId is ignored (Graph has no equivalent per-request
   *  idempotency knob). */
  addMeet?: boolean;
  /** Idempotency key Google requires for a conference request. Ignored by
   *  providers with no equivalent knob (e.g. Microsoft). */
  conferenceRequestId?: string;
}

export interface DeleteEventOptions {
  /** Send Google's cancellation email to attendees (sendUpdates=all). */
  notifyAttendees?: boolean;
}

export interface CalendarProvider {
  subscribeToChanges(callbackUrl: string, channelToken: string): Promise<Subscription>;
  /** `opts.syncToken` defaults to true (today's behaviour: the provider may
   *  use whatever incremental-sync mechanism it has and returns a usable
   *  nextSyncToken). `{ syncToken: false }` tells the provider the caller
   *  will discard nextSyncToken, so it may take a cheaper plain bounded read
   *  instead — Microsoft avoids opening a wide-horizon delta subscription for
   *  a throwaway read; Google ignores the option and behaves as before. */
  fetchEventsInWindow(
    start: string,
    end: string,
    opts?: { syncToken?: boolean },
  ): Promise<{ events: CalendarEvent[]; nextSyncToken: string }>;
  fetchIncrementalChanges(syncToken: string): Promise<IncrementalResult>;
  createEvent(
    event: CalendarEvent,
    schedulerMetadata: Record<string, string>,
    opts?: CreateEventOptions,
  ): Promise<{ eventId: string }>;
  updateEvent(
    eventId: string,
    changes: Partial<CalendarEvent>,
    opts?: UpdateEventOptions,
  ): Promise<void>;
  /** Busy intervals only (free is implied) for each calendar id over `window`.
   *  Per-calendar errors are reported in the result map, never thrown. */
  queryFreeBusy(
    calendarIds: string[],
    window: { start: string; end: string },
  ): Promise<Map<string, FreeBusyResult>>;
  deleteEvent(eventId: string, opts?: DeleteEventOptions): Promise<void>;
  /** Single-event fetch. Returns null when the event is gone (404/410) — a
   *  Google-side "cancelled" event may instead come back with
   *  `status: "cancelled"`; callers that care must check `status` themselves.
   *  A cancelled event (e.g. a cancelled instance of a recurring series) may
   *  carry empty-string `start`/`end` and no `attendees` — callers must check
   *  `status`/null FIRST, before touching dates or attendees. */
  getEvent(eventId: string): Promise<CalendarEvent | null>;
  verifyWebhook(headers: Headers, body: string): boolean;
  /** Stop a Google push channel so it stops delivering (channels.stop). */
  stopChannel(channelId: string, resourceId: string): Promise<void>;
  /** Renew an existing subscription in place (Graph PATCH). Providers whose
   *  upstream forbids duplicate subscriptions (Microsoft: 409) implement this;
   *  Google omits it and keeps the rotate path. */
  renewSubscription?(channelId: string): Promise<{ expiresAt: string }>;
  /** Value to write as colorId when un-marking done. Providers whose done
   *  marker is set-membership (Microsoft categories) need an explicit clear
   *  sentinel; when omitted the caller falls back to its create color. */
  readonly undoneColorId?: string;
  /** Provider-shaped floor for the "done" marker color, under
   *  `users.done_color_id` but above `env.DONE_COLOR_ID`: precedence is
   *  `users.done_color_id` > `defaultDoneColorId` > `env.DONE_COLOR_ID`.
   *  A numeric Google colorId (the env default) is meaningless for a
   *  Microsoft user (Outlook has categories, not colorIds) — omitted by
   *  Google (the env default stays authoritative there), set by Microsoft to
   *  its "Optical Done" category. See getDoneColorId (db/users.ts) and its
   *  three callers. */
  readonly defaultDoneColorId?: string;
  /** This deployment's identity (deploymentIdFromEnv, the OAUTH_ISSUER
   *  origin). When set, createEvent stamps it on every event and every read
   *  strips the ownership tags off an event another deployment stamped
   *  (providers/deployment-scope.ts). Undefined: no stamp, no scoping. */
  readonly deploymentId?: string;
}

export class SyncTokenInvalidatedError extends Error {
  constructor() {
    super("Google sync token is no longer valid; perform a full window fetch");
    this.name = "SyncTokenInvalidatedError";
  }
}

/** The provider refused the event itself (400/422 on create: an attendee
 *  address, or a meeting option it doesn't support such as Graph's addMeet
 *  on a Teams-less mailbox or a Google conferenceData request): the same event
 *  will be refused at every slot, so a caller walking candidate slots stops
 *  at once (SR-32). Thrown by createEvent only; every other failure keeps its
 *  own type (401/429/5xx plain Error, transient; a delegated 403/404
 *  CalendarAccessDeniedError). `reason` is the provider's error code (Google
 *  reason, Graph `error.code`) or `http_<status>`, never the response body:
 *  the body can echo attendee addresses. */
export class CalendarWriteRejectedError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(`calendar write rejected: ${status} ${reason}`);
    this.name = "CalendarWriteRejectedError";
  }
}

/** The delegation a delegated-route provider was built for: the principal
 *  whose calendar it addresses and the delegate whose credential it uses. */
export interface DelegatedPair {
  readonly principal: string;
  readonly delegate: string;
}

/** The credential reached the provider but may no longer touch the
 *  principal's calendar: the owner removed the share, or the calendar is gone
 *  (delegated access, plan §4.3). Thrown only by a provider constructed with
 *  `delegated`; under the caller's own credential the same responses stay
 *  untyped Errors. Every caller hands it to delegations/access-denied.ts
 *  handleDelegatedDenial (API → 409 delegation_access_lost, cron/webhook →
 *  re-verify, mark the delegation access_lost and release its channel). The
 *  message names the status and provider reason only, never the calendar
 *  target.
 *
 *  `delegation`: the pair the route-aware factory (index-providers.ts) built
 *  the provider for, so the handler re-verifies the credential the failed
 *  call really used, never a route re-resolved afterwards. Absent on an error
 *  raised by anything else. Non-enumerable: the subjects are addresses, and a
 *  logged or serialised error must not carry them. */
export class CalendarAccessDeniedError extends Error {
  declare readonly delegation?: DelegatedPair;

  constructor(readonly status: number, readonly reason: string, delegation?: DelegatedPair) {
    super(`calendar access denied: ${status} ${reason}`);
    this.name = "CalendarAccessDeniedError";
    if (delegation) {
      Object.defineProperty(this, "delegation", {
        value: Object.freeze({ principal: delegation.principal, delegate: delegation.delegate }),
        enumerable: false,
      });
    }
  }
}
