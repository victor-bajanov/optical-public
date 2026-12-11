import type {
  BusyInterval, CalendarProvider, CreateEventOptions, FreeBusyResult, UpdateEventOptions,
} from "./calendar-provider";
import {
  CalendarAccessDeniedError,
  CalendarWriteRejectedError,
  SyncTokenInvalidatedError,
  type DelegatedPair,
} from "./calendar-provider";
import type { CalendarEvent, Change, IncrementalResult, Subscription } from "./types";
import {
  OPTICAL_BOOKING_KEY, OPTICAL_DEPLOYMENT_KEY, OPTICAL_FIND_KEY, OPTICAL_MEETING_TASK_ID_KEY, OPTICAL_POLL_ID_KEY,
  SCHEDULER_CHUNK_ID_KEY,
} from "./types";
import { scopeEventToDeployment, withDeploymentStamp } from "./deployment-scope";
import {
  type GraphEvent, toCalendarEventFromGraph, isBusyGraphEvent,
  toGraphPatch, OPTICAL_DONE_CATEGORY, GRAPH_EVENT_SELECT, graphPropId, isoZ,
} from "./graph-event-mapping";

type TokenFetcher = (opts?: { forceRefresh?: boolean }) => Promise<string>;

export interface MicrosoftCalendarProviderOptions {
  getAccessToken: TokenFetcher;
  fetch?: typeof fetch;
  /** Clock for the delta horizon (tests). */
  now?: () => Date;
  /** See CalendarProvider.deploymentId. */
  deploymentId?: string;
  /** Mailbox every calendar request addresses: "/me" (default, the
   *  credential's own) or "/users/{id-or-address}" (a principal's calendar
   *  under delegated access, plan §4.3). The segment must arrive encoded. */
  userPath?: string;
  /** The credential belongs to a delegate, not the mailbox owner: an access
   *  failure on the mailbox throws CalendarAccessDeniedError instead of an
   *  untyped Error. The route-aware factory passes the pair it built for,
   *  which the error then carries (CalendarAccessDeniedError.delegation);
   *  `true` throws it unstamped. */
  delegated?: boolean | DelegatedPair;
}

const GRAPH = "https://graph.microsoft.com/v1.0";
// ImmutableId: default Graph ids change when an event moves folders. UTC:
// responses come back normalisable to ISO-Z. maxpagesize keeps paging bounded.
const PREFER = 'IdType="ImmutableId", outlook.timezone="UTC", odata.maxpagesize=250';

// Graph's calendarView/delta is WINDOW-BOUND: the deltaLink it hands back only
// ever reports changes inside the startDateTime/endDateTime it was created
// with — unlike a Google sync token, which spans the whole calendar. Callers
// (resolve, webhook replan) store that link as next_sync_token and ask for a
// single week at a time, so binding the delta to the caller's window meant
// webhook change detection only ever saw the LAST RESOLVED WEEK (live L8,
// 2026-08-20: a chunk dragged in week A went unreported once week B had been
// resolved). The delta is therefore always opened over a wide horizon anchored
// on now — 28 days back (the done-scan's reach) and a year ahead — unioned
// with the requested window; the requested window is applied as a filter to
// the returned events. Each resolve re-opens a fresh horizon, so the window
// rolls forward weekly under the Monday cron.
const DELTA_PAST_DAYS = 28;
const DELTA_FUTURE_DAYS = 365;
const DAY_MS = 24 * 3600 * 1000;

// Delegated sync never uses delta (live probe, 2026-11-03): Graph lets a
// delegate START /users/{oid}/calendarView/delta on a principal's calendar
// (200) but refuses to RESUME the @odata.deltaLink it handed back (403
// ErrorAccessDenied, with or without Prefer), while the same delegate's own
// /me delta resumes fine. A stored deltaLink therefore failed every webhook
// replan and every poll pass for a delegated principal. A delegated
// provider's sync token is instead this marker plus the ISO instant its read
// started; the incremental read is a plain calendarView over the delta's
// wide horizon, keeping the events whose lastModifiedDateTime is at or after
// the marker less MODIFIED_SINCE_SKEW_MS (worker vs Exchange clock, and
// calendarView's read-after-write lag). Without delta there are no
// tombstones, so a deleted event is never reported (the webhook ignores
// deletes anyway: they carry no time to bucket); a cancelled one still is.
const MODIFIED_SINCE_PREFIX = "modified-since:";
const MODIFIED_SINCE_SKEW_MS = 2 * 60_000;
// GRAPH_EVENT_SELECT stays the mapper's exact field list (its test pins it);
// only the modified-since read needs the timestamp on top.
const MODIFIED_SINCE_SELECT = `${GRAPH_EVENT_SELECT},lastModifiedDateTime`;

function modifiedSinceMarker(at: Date): string {
  return `${MODIFIED_SINCE_PREFIX}${at.toISOString()}`;
}

/** The marker's instant in ms, or null for anything else (a legacy
 *  deltaLink, a malformed marker). */
function parseModifiedSince(token: string): number | null {
  if (!token.startsWith(MODIFIED_SINCE_PREFIX)) return null;
  const ms = Date.parse(token.slice(MODIFIED_SINCE_PREFIX.length));
  return Number.isNaN(ms) ? null : ms;
}

const USER_PATH = /^\/(me|users\/[^/?#\s]+)$/;

function graphErrorCode(text: string): string {
  try {
    return (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? "";
  } catch {
    return "";
  }
}

/** A Graph item is "deleted" for our purposes either as a delta tombstone
 *  (`@removed`, incremental path only) or a cancelled event (both paths).
 *  Single source of truth so fetchEventsInWindow and fetchIncrementalChanges
 *  can't drift on what counts as gone. */
function isDeletedGraphEvent(g: GraphEvent): boolean {
  return Boolean(g["@removed"]) || Boolean(g.isCancelled);
}

/** The named properties every read expands: EVERY private key Optical writes.
 *  Graph returns only the singleValueExtendedProperties named in $expand, so
 *  a key missing here is invisible on Outlook. Without the deployment stamp a
 *  foreign chunk reads as a legacy (own) one; without the poll id a
 *  poll-booked meeting is imported as movable (meetings/identify.ts); without
 *  the booking id decline auto-cancel never recognises its own bookings;
 *  without the find id a found meeting is not frozen. */
function expandOpticalProperties(): string {
  const ids = [
    SCHEDULER_CHUNK_ID_KEY,
    OPTICAL_MEETING_TASK_ID_KEY,
    OPTICAL_DEPLOYMENT_KEY,
    OPTICAL_POLL_ID_KEY,
    OPTICAL_BOOKING_KEY,
    OPTICAL_FIND_KEY,
  ].map(graphPropId);
  return `singleValueExtendedProperties($filter=${ids.map((id) => `id eq '${id}'`).join(" or ")})`;
}

export class MicrosoftCalendarProvider implements CalendarProvider {
  private readonly getAccessToken: TokenFetcher;
  private readonly fetchFn: typeof fetch;
  // Done marker is category set-membership, not a numeric color: undoing done
  // needs an explicit categories:[] clear (toGraphPatch), not a Google-style
  // CREATE_COLOR_ID that toGraphPatch would silently ignore.
  readonly undoneColorId = "";
  // Floor under users.done_color_id / env.DONE_COLOR_ID (calendar-provider.ts):
  // a numeric Google colorId is meaningless for Outlook categories, so a NULL
  // done_color_id row must resolve here, not to the Google-shaped env default.
  readonly defaultDoneColorId = OPTICAL_DONE_CATEGORY;
  private readonly now: () => Date;
  readonly deploymentId?: string;
  private readonly userPath: string;
  private readonly delegated: boolean;
  private readonly pair?: DelegatedPair;

  constructor(opts: MicrosoftCalendarProviderOptions) {
    const userPath = opts.userPath ?? "/me";
    if (!USER_PATH.test(userPath)) throw new Error("invalid Graph userPath");
    this.delegated = opts.delegated === true || typeof opts.delegated === "object";
    if (typeof opts.delegated === "object") this.pair = opts.delegated;
    // A delegated provider must address the principal, never the caller's
    // own mailbox: /me under a delegate's token is the delegate's calendar.
    if (this.delegated && userPath === "/me") throw new Error("delegated Graph provider needs a /users userPath");
    this.userPath = userPath;
    this.getAccessToken = opts.getAccessToken;
    this.deploymentId = opts.deploymentId;
    this.now = opts.now ?? (() => new Date());
    // Closure wrap: bare `this.fetchFn = fetch` breaks in Workers ("Illegal
    // invocation") — same trick as google-calendar-provider.ts:104.
    this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
  }

  private async authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    let token = await this.getAccessToken();
    const withAuth = (t: string): RequestInit => ({
      ...init,
      headers: { Prefer: PREFER, ...(init.headers ?? {}), Authorization: `Bearer ${t}` },
    });
    let res = await this.fetchFn(url, withAuth(token));
    if (res.status === 401) {
      token = await this.getAccessToken({ forceRefresh: true });
      res = await this.fetchFn(url, withAuth(token));
    }
    return res;
  }

  /** The error to throw for a failed response. Under a delegated credential
   *  a 403 ErrorAccessDenied on any mailbox request, or ANY 404 on a
   *  calendar-level one (`calendarPath`: calendarView, delta, event insert,
   *  subscribe; not a single event, whose 404 means the event is gone), is
   *  CalendarAccessDeniedError. A calendar-level 404 means the principal's
   *  mailbox is unreachable whatever the code (ErrorItemNotFound,
   *  ErrorInvalidUser, MailboxNotEnabledForRESTAPI, an empty body), the same
   *  rule as the Google provider; reason is the Graph code or "http_404". */
  private async failure(res: Response, what: string, calendarPath: boolean): Promise<Error> {
    const text = await res.text();
    if (this.delegated) {
      const code = graphErrorCode(text);
      if (res.status === 403 && code === "ErrorAccessDenied") return new CalendarAccessDeniedError(403, code, this.pair);
      if (res.status === 404 && calendarPath) return new CalendarAccessDeniedError(404, code || "http_404", this.pair);
    }
    return new Error(`${what}: ${res.status} ${text}`);
  }

  /** Every read maps through here, so another deployment's event never
   *  surfaces with its ownership tags (providers/deployment-scope.ts). */
  private toEvent(g: GraphEvent): CalendarEvent {
    return scopeEventToDeployment(toCalendarEventFromGraph(g), this.deploymentId);
  }

  /** One page-following pass over a delta URL. Shared by the window fetch
   *  (initial sync) and incremental (deltaLink continuation). */
  private async runDelta(firstUrl: string): Promise<
    { invalidated: true } | { invalidated: false; items: GraphEvent[]; deltaLink: string }
  > {
    const items: GraphEvent[] = [];
    let url: string | undefined = firstUrl;
    let deltaLink = "";
    while (url) {
      const res = await this.authedFetch(url);
      if (res.status === 410) return { invalidated: true };
      if (!res.ok) throw await this.failure(res, "Graph delta failed", true);
      const body = (await res.json()) as {
        value?: GraphEvent[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string;
      };
      items.push(...(body.value ?? []));
      url = body["@odata.nextLink"];
      if (body["@odata.deltaLink"]) deltaLink = body["@odata.deltaLink"];
    }
    return { invalidated: false, items, deltaLink };
  }

  /** Shared "does this Graph item become a busy CalendarEvent?" decision for
   *  both window-fetch paths (delta and plain): tombstoned/cancelled and
   *  transparent items are dropped; an item whose mapped start/end fails to
   *  parse is dropped with a once-per-call warning (this NaN guard used to
   *  exist only on the delta path — the plain path had no guard at all);
   *  and, when `bounds` is given, an item outside it is dropped. `warnState`
   *  is a small object the caller owns so "once" means once per call to
   *  fetchEventsInWindow/fetchEventsInWindowPlain, not once ever. */
  private mapAcceptedGraphEvent(
    g: GraphEvent,
    warnState: { warned: boolean },
    bounds?: { startMs: number; endMs: number },
  ): CalendarEvent | null {
    if (isDeletedGraphEvent(g)) return null;
    if (!isBusyGraphEvent(g)) return null;
    const ev = this.toEvent(g);
    const evStart = Date.parse(ev.start);
    const evEnd = Date.parse(ev.end);
    if (Number.isNaN(evStart) || Number.isNaN(evEnd)) {
      if (!warnState.warned) {
        console.warn("microsoft-calendar-provider: skipping event with unparseable start/end");
        warnState.warned = true;
      }
      return null;
    }
    if (bounds && (evEnd <= bounds.startMs || evStart >= bounds.endMs)) return null;
    return ev;
  }

  async fetchEventsInWindow(start: string, end: string, opts?: { syncToken?: boolean }) {
    if (opts?.syncToken === false) return this.fetchEventsInWindowPlain(start, end);
    if (this.delegated) {
      // No delta to open (see MODIFIED_SINCE_PREFIX): the marker is a time,
      // not window-bound like a deltaLink, so the caller's window is all
      // this read needs. Stamped before the read, so a change landing
      // during it is reported again rather than lost.
      const marker = modifiedSinceMarker(this.now());
      const { events } = await this.fetchEventsInWindowPlain(start, end);
      return { events, nextSyncToken: marker };
    }
    const nowMs = this.now().getTime();
    const deltaStart = new Date(Math.min(nowMs - DELTA_PAST_DAYS * DAY_MS, Date.parse(start))).toISOString();
    const deltaEnd = new Date(Math.max(nowMs + DELTA_FUTURE_DAYS * DAY_MS, Date.parse(end))).toISOString();
    const params = new URLSearchParams({ startDateTime: deltaStart, endDateTime: deltaEnd });
    // Only the initial request needs $expand: fetchIncrementalChanges reuses
    // the stored deltaLink/nextLink verbatim, and Graph derives those from
    // this request's parameters, so the expand carries forward automatically.
    params.set("$expand", expandOpticalProperties());
    // No $select here, deliberately: Microsoft Learn (event: delta, v1.0)
    // documents $select as unsupported on calendarView/delta. body and
    // location therefore still arrive on this path; the mapper drops them.
    const r = await this.runDelta(`${GRAPH}${this.userPath}/calendarView/delta?${params.toString()}`);
    if (r.invalidated) {
      // A fresh initial sync can't be stale; surface loudly rather than loop.
      throw new SyncTokenInvalidatedError();
    }
    if (!r.deltaLink) {
      // A successful (non-410) run that never handed back @odata.deltaLink
      // leaves nothing to store as nextSyncToken — silently returning ""
      // would look like a usable (if empty) sync state to callers. Fail
      // loudly instead of masking what should never happen on a fresh sync.
      throw new Error("graph_delta_no_deltalink");
    }
    // The horizon is wider than the caller asked for: hand back only events
    // overlapping [start, end) (calendarView semantics — overlap, not
    // containment), so resolve's busy mask stays week-scoped.
    const bounds = { startMs: Date.parse(start), endMs: Date.parse(end) };
    const warnState = { warned: false };
    const events: CalendarEvent[] = [];
    for (const g of r.items) {
      const ev = this.mapAcceptedGraphEvent(g, warnState, bounds);
      if (ev) events.push(ev);
    }
    return { events, nextSyncToken: r.deltaLink };
  }

  /** Contract 2's { syncToken: false } path: a plain bounded calendarView
   *  read (no delta), used by callers that discard nextSyncToken anyway and
   *  don't need — or want — the wide horizon a delta subscription requires. */
  private async fetchEventsInWindowPlain(start: string, end: string) {
    const events: CalendarEvent[] = [];
    const warnState = { warned: false };
    for (const g of await this.readCalendarView(start, end, GRAPH_EVENT_SELECT)) {
      const ev = this.mapAcceptedGraphEvent(g, warnState);
      if (ev) events.push(ev);
    }
    return { events, nextSyncToken: "" };
  }

  /** Every raw item of a plain calendarView read over [start, end),
   *  following @odata.nextLink. */
  private async readCalendarView(start: string, end: string, select: string): Promise<GraphEvent[]> {
    const params = new URLSearchParams({
      startDateTime: new Date(start).toISOString(),
      endDateTime: new Date(end).toISOString(),
    });
    params.set("$select", select);
    params.set("$expand", expandOpticalProperties());
    const items: GraphEvent[] = [];
    let url: string | undefined = `${GRAPH}${this.userPath}/calendarView?${params.toString()}`;
    while (url) {
      const res = await this.authedFetch(url);
      if (!res.ok) throw await this.failure(res, "Graph calendarView failed", true);
      const body = (await res.json()) as { value?: GraphEvent[]; "@odata.nextLink"?: string };
      items.push(...(body.value ?? []));
      url = body["@odata.nextLink"];
    }
    return items;
  }

  /** The delegated incremental read (see MODIFIED_SINCE_PREFIX): the delta's
   *  wide horizon read plainly, keeping what changed since `sinceMs` less the
   *  skew. An item with no lastModifiedDateTime is kept: reporting an
   *  unchanged event costs a no-op replan, dropping a changed one loses it. */
  private async fetchModifiedSince(sinceMs: number): Promise<IncrementalResult> {
    const readAt = this.now();
    const nowMs = readAt.getTime();
    const items = await this.readCalendarView(
      new Date(nowMs - DELTA_PAST_DAYS * DAY_MS).toISOString(),
      new Date(nowMs + DELTA_FUTURE_DAYS * DAY_MS).toISOString(),
      MODIFIED_SINCE_SELECT,
    );
    const floorMs = sinceMs - MODIFIED_SINCE_SKEW_MS;
    const changed = items.filter((g) => {
      const modifiedMs = g.lastModifiedDateTime ? Date.parse(g.lastModifiedDateTime) : NaN;
      return Number.isNaN(modifiedMs) || modifiedMs >= floorMs;
    });
    return { changes: this.toChanges(changed), nextSyncToken: modifiedSinceMarker(readAt), syncTokenInvalidated: false };
  }

  async fetchIncrementalChanges(syncToken: string): Promise<IncrementalResult> {
    const sinceMs = parseModifiedSince(syncToken);
    if (this.delegated) {
      // Only a modified-since marker continues a delegated sync. Anything
      // else (a deltaLink stored before delegated reads stopped using delta,
      // which Graph would refuse to resume; a /me link from the own route,
      // which would read the delegate's mailbox; garbage) re-baselines once
      // through the caller's full fetch.
      if (sinceMs === null) return { changes: [], nextSyncToken: "", syncTokenInvalidated: true };
      return this.fetchModifiedSince(sinceMs);
    }
    // A marker is a delegated read's token; the own route can't continue it
    // (alignSyncCredential nulls the token on a credential change, so this is
    // belt and braces). Re-baseline with a delta. Likewise a /me deltaLink
    // under a /users provider would read the credential's own mailbox.
    if (
      syncToken.startsWith(MODIFIED_SINCE_PREFIX) ||
      (this.userPath !== "/me" && syncToken.startsWith(`${GRAPH}/me/`))
    ) {
      return { changes: [], nextSyncToken: "", syncTokenInvalidated: true };
    }
    // syncToken IS the deltaLink (absolute URL) — use verbatim, like Google's
    // opaque syncToken. Window-bound: rolling the resolve window invalidates it,
    // which surfaces as 410 → full refetch, the existing recovery path.
    const r = await this.runDelta(syncToken);
    if (r.invalidated) return { changes: [], nextSyncToken: "", syncTokenInvalidated: true };
    if (!r.deltaLink) {
      // No deltaLink to continue this chain with — same recovery path as an
      // explicit 410: force the caller into a full refetch rather than
      // handing back a nextSyncToken of "" that looks like valid sync state.
      return { changes: [], nextSyncToken: "", syncTokenInvalidated: true };
    }
    return { changes: this.toChanges(r.items), nextSyncToken: r.deltaLink, syncTokenInvalidated: false };
  }

  /** Incremental items to Changes, shared by the delta and the delegated
   *  modified-since reads. */
  private toChanges(items: GraphEvent[]): Change[] {
    const changes: Change[] = [];
    let warnedUnparseable = false;
    for (const g of items) {
      if (isDeletedGraphEvent(g)) {
        changes.push({ kind: "delete", eventId: g.id });
      } else if (isBusyGraphEvent(g)) {
        const ev = this.toEvent(g);
        // Unlike fetchEventsInWindow (which has always guarded this),
        // upserting an event with an unparseable "" start/end would reach
        // build-problem.ts and abort the whole replan via localWeekWindow("").
        // Skip it — warn once per call, not once per bad item, to avoid
        // flooding logs on a chain with many affected events.
        if (Number.isNaN(Date.parse(ev.start)) || Number.isNaN(Date.parse(ev.end))) {
          if (!warnedUnparseable) {
            console.warn(
              "microsoft-calendar-provider: skipping incremental change(s) with unparseable start/end",
            );
            warnedUnparseable = true;
          }
          continue;
        }
        // Mirror of the Google path (google-calendar-provider.ts:233-239),
        // including its known gap: a busy→free transition is dropped silently.
        changes.push({ kind: "upsert", event: ev });
      }
    }
    return changes;
  }

  async createEvent(
    event: CalendarEvent,
    schedulerMetadata: Record<string, string>,
    opts?: CreateEventOptions,
  ): Promise<{ eventId: string }> {
    const props = {
      ...(event.extendedProperties?.private ?? {}),
      ...withDeploymentStamp(schedulerMetadata, this.deploymentId),
    };
    const payload: Record<string, unknown> = {
      subject: event.summary,
      body: { contentType: "text", content: event.description ?? "" },
      location: event.location ? { displayName: event.location } : undefined,
      start: { dateTime: event.start, timeZone: "UTC" },
      end: { dateTime: event.end, timeZone: "UTC" },
      // Fresh per attempt (not keyed on the chunk id): transactionId is
      // Graph's create-attempt idempotency key. Keying it on the chunk id
      // meant a deleted-then-recreated chunk replayed an id Graph had
      // already consumed for the earlier (now-deleted) event.
      transactionId: crypto.randomUUID(),
      singleValueExtendedProperties: Object.entries(props).map(([name, value]) => ({
        id: graphPropId(name), value,
      })),
      categories: event.colorId === OPTICAL_DONE_CATEGORY ? [OPTICAL_DONE_CATEGORY] : undefined,
    };
    if (event.attendees?.length) {
      payload.attendees = event.attendees.map((a) => ({
        emailAddress: { address: a.email },
        type: a.optional ? "optional" : "required",
      }));
    }
    if (opts?.addMeet) {
      payload.isOnlineMeeting = true;
      payload.onlineMeetingProvider = "teamsForBusiness";
    }
    // notifyAttendees: no-op, same as updateEvent — Graph always notifies
    // attendees of meeting-relevant creates (no sendUpdates knob).
    // TODO(Card C mapping): the POST response carries `onlineMeeting.joinUrl`
    // for a Teams meeting, but CalendarEvent/types.ts has no field to land it
    // in (Google's provider has the same gap — createEvent never surfaces
    // hangoutLink either). Once such a field exists, read it off `body` below
    // and thread it through.
    const res = await this.authedFetch(`${GRAPH}${this.userPath}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 400 || res.status === 422) {
      // The event itself was refused (an attendee address Graph won't take,
      // or addMeet on a mailbox without Teams): permanent for every slot. Code only, never the body (SR-32).
      throw new CalendarWriteRejectedError(res.status, graphErrorCode(await res.text()) || `http_${res.status}`);
    }
    if (!res.ok) throw await this.failure(res, "Graph create failed", true);
    const body = (await res.json()) as { id: string };
    return { eventId: body.id };
  }

  async updateEvent(
    eventId: string,
    changes: Partial<CalendarEvent>,
    _opts?: UpdateEventOptions,
  ): Promise<void> {
    // notifyAttendees is deliberately unused: Graph always notifies attendees
    // of meeting-relevant PATCHes (no sendUpdates knob). Interface docs allow
    // providers to no-op this.
    const patch = toGraphPatch(changes);
    if ("categories" in patch) {
      // toGraphPatch computed a whole-array categories replacement (done-marker
      // set or clear) from the change alone, with no view of the user's other
      // Outlook categories on this event — PATCHing that array verbatim would
      // wipe them. Read the current categories and merge: add/remove only the
      // done marker, keep everything else untouched.
      const getRes = await this.authedFetch(
        `${GRAPH}${this.userPath}/events/${encodeURIComponent(eventId)}?$select=categories`,
      );
      if (!getRes.ok) throw await this.failure(getRes, "Graph get categories failed", false);
      const current = (await getRes.json()) as { categories?: string[] };
      const others = (current.categories ?? []).filter((c) => c !== OPTICAL_DONE_CATEGORY);
      patch.categories = changes.colorId === OPTICAL_DONE_CATEGORY
        ? [...others, OPTICAL_DONE_CATEGORY]
        : others;
    }
    const res = await this.authedFetch(`${GRAPH}${this.userPath}/events/${encodeURIComponent(eventId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.failure(res, "Graph update failed", false);
  }

  async getEvent(eventId: string): Promise<CalendarEvent | null> {
    // Same $expand as the delta read so scheduler metadata survives a
    // single-event fetch (decline-cancel / poll re-verification read it).
    const params = new URLSearchParams();
    params.set("$select", GRAPH_EVENT_SELECT);
    params.set("$expand", expandOpticalProperties());
    const res = await this.authedFetch(`${GRAPH}${this.userPath}/events/${encodeURIComponent(eventId)}?${params.toString()}`);
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw await this.failure(res, "Graph get failed", false);
    // A cancelled Graph event maps to status "cancelled" (not null), mirroring
    // the Google provider's contract — callers check status first.
    return this.toEvent((await res.json()) as GraphEvent);
  }

  async deleteEvent(eventId: string): Promise<void> {
    const res = await this.authedFetch(`${GRAPH}${this.userPath}/events/${encodeURIComponent(eventId)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      throw await this.failure(res, "Graph delete failed", false);
    }
  }
  async queryFreeBusy(
    calendarIds: string[],
    window: { start: string; end: string },
  ): Promise<Map<string, FreeBusyResult>> {
    const out = new Map<string, FreeBusyResult>();
    const unique = [...new Set(calendarIds)];
    const BATCH = 20; // getSchedule hard limit: 20 schedules per request
    const batches: string[][] = [];
    for (let i = 0; i < unique.length; i += BATCH) batches.push(unique.slice(i, i + BATCH));
    if (batches.length > 1) {
      // Warm the token cache with one sequential call before fanning out.
      // Entra rotates the refresh token on every use — N concurrent batches
      // each independently forcing a cold refresh would race each other
      // (only one "wins"; the rest see a stale/consumed refresh token).
      await this.getAccessToken();
    }
    // Issue every batch's getSchedule call concurrently — previously these
    // were awaited one at a time in the loop, so N batches paid N sequential
    // round-trips instead of one.
    await Promise.all(batches.map((batch) => this.queryFreeBusyBatch(batch, window, out)));
    return out;
  }

  private async queryFreeBusyBatch(
    batch: string[],
    window: { start: string; end: string },
    out: Map<string, FreeBusyResult>,
  ): Promise<void> {
    const res = await this.authedFetch(`${GRAPH}${this.userPath}/calendar/getSchedule`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schedules: batch,
        startTime: { dateTime: window.start, timeZone: "UTC" },
        endTime: { dateTime: window.end, timeZone: "UTC" },
        availabilityViewInterval: 30,
      }),
    });
    if (!res.ok) {
      // Whole-batch failure → every id unreadable; caller degrades + warns
      // instead of failing the resolve (same contract as Google).
      const reason = `freebusy_http_${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      for (const id of batch) out.set(id, retryable ? { error: reason, retryable: true } : { error: reason });
      return;
    }
    const body = (await res.json()) as {
      value?: Array<{
        scheduleId: string;
        error?: { responseCode?: string; message?: string };
        scheduleItems?: Array<{
          status?: string;
          start?: { dateTime?: string }; end?: { dateTime?: string };
        }>;
        availabilityView?: string;
      }>;
    };
    const byId = new Map((body.value ?? []).map((s) => [s.scheduleId, s]));
    for (const id of batch) {
      const s = byId.get(id);
      if (!s) {
        out.set(id, { error: "missing_in_response" });
      } else if (s.error) {
        out.set(id, { error: s.error.responseCode ?? s.error.message ?? "schedule_error" });
      } else if (s.scheduleItems?.length) {
        // tentative + oof count as busy (matches Google freebusy semantics:
        // opaque events block regardless of RSVP nuance); free and
        // workingElsewhere don't — mirrors isBusyGraphEvent's calendar-event
        // treatment of the same showAs value.
        const busy = s.scheduleItems
          .filter((it) => it.status !== "free" && it.status !== "workingElsewhere" && it.start?.dateTime && it.end?.dateTime)
          .map((it) => ({ start: isoZ(it.start!.dateTime!), end: isoZ(it.end!.dateTime!) }));
        out.set(id, { busy });
      } else if (s.availabilityView) {
        // Graph omits (or empties) scheduleItems for availability-only
        // sharing, external/cross-tenant, and personal mailboxes — exactly
        // the cases the freeze-on-unknown policy needs surfaced, so fall
        // back to the coarser 30-min availabilityView (0 free, 4
        // workingElsewhere free, 1/2/3 busy) whenever it's present, even
        // when scheduleItems came back as an empty (but present) array —
        // that's the same "no per-item detail" signal as it being absent,
        // not "confirmed nothing busy".
        //
        // Graph anchors the view's slot 0 to a 30-min interval boundary, not
        // to window.start verbatim — floor window.start down to that
        // boundary before indexing, or a window.start with a :15/:45 offset
        // shifts every slot's reported time by up to 30 minutes. Clamp the
        // final slot to window.end so a short trailing slot isn't reported
        // as spanning past the requested window.
        const THIRTY_MIN_MS = 30 * 60_000;
        const winStartMs = Math.floor(Date.parse(window.start) / THIRTY_MIN_MS) * THIRTY_MIN_MS;
        const winEndMs = Date.parse(window.end);
        const busy: BusyInterval[] = [];
        for (let i = 0; i < s.availabilityView.length; i++) {
          const ch = s.availabilityView[i];
          if (ch === "0" || ch === "4") continue;
          const slotStart = winStartMs + i * THIRTY_MIN_MS;
          const slotEnd = Math.min(slotStart + THIRTY_MIN_MS, winEndMs);
          busy.push({
            start: new Date(slotStart).toISOString(),
            end: new Date(slotEnd).toISOString(),
          });
        }
        out.set(id, { busy });
      } else if (s.scheduleItems) {
        // Present but empty, and no availabilityView either — Graph read
        // this schedule and confirmed nothing, i.e. readable-free. Distinct
        // from the branch above (empty items + a real view) and from the
        // final else (neither field present at all, unreadable).
        out.set(id, { busy: [] });
      } else {
        out.set(id, { error: "no_schedule_detail" });
      }
    }
  }
  private subscriptionExpiry(): string {
    // Graph max is 4230 min; use 4200 to stay clear of clock-skew rejections.
    return new Date(Date.now() + 4200 * 60_000).toISOString();
  }

  async subscribeToChanges(callbackUrl: string, channelToken: string): Promise<Subscription> {
    const res = await this.authedFetch(`${GRAPH}/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        changeType: "created,updated,deleted",
        resource: `${this.userPath}/events`,
        notificationUrl: callbackUrl,
        lifecycleNotificationUrl: callbackUrl,
        clientState: channelToken,
        expirationDateTime: this.subscriptionExpiry(),
      }),
    });
    if (!res.ok) throw await this.failure(res, "Graph subscribe failed", true);
    const body = (await res.json()) as { id: string; expirationDateTime: string };
    return { channelId: body.id, channelToken, resourceId: "", expiresAt: body.expirationDateTime };
  }

  async renewSubscription(channelId: string): Promise<{ expiresAt: string }> {
    const res = await this.authedFetch(`${GRAPH}/subscriptions/${encodeURIComponent(channelId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expirationDateTime: this.subscriptionExpiry() }),
    });
    if (!res.ok) throw new Error(`Graph renew failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { expirationDateTime: string };
    return { expiresAt: body.expirationDateTime };
  }

  async stopChannel(channelId: string, _resourceId: string): Promise<void> {
    const res = await this.authedFetch(`${GRAPH}/subscriptions/${encodeURIComponent(channelId)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      throw new Error(`Graph unsubscribe failed: ${res.status} ${await res.text()}`);
    }
  }
  verifyWebhook(_h: Headers, _b: string): boolean {
    // Same posture as Google (google-calendar-provider.ts:357): validation
    // lives in the route (clientState compare against calendar_sync).
    throw new Error("not_implemented — route validates clientState");
  }
}
