// worker/src/handlers/meeting-find.ts
// Internal meeting find (plan internal design notes,
// "API", "Privacy and abuse", "Flag", D1, D6, D8, D11; card M9):
//
//   POST /v1/meeting-find       findMeetingTime  scheduler:read
//   POST /v1/meeting-find/book  bookMeetingTime  scheduler:write, agent-confirm gated
//
// Gate, in order and before the body is looked at: requireOwner (401/403, and
// act-as: the owner is the requester, the bearer's subject the actor; a
// non-GET act-as call is audited acted_for by the middleware), then the flag
// (403 feature_disabled), then the op's scope (403 insufficient_scope).
//
// find: validation -> the hourly find limit (rows of `meeting_find` in
// audit_log for the actor over a rolling hour) -> one `meeting_find` row,
// written before any provider call so a burst can't run past the limit
// uncounted -> the participants gate (M6: D2 free/busy, classification,
// degrade, the call limits) -> the placement core (M8) -> the D8 response and
// an unstored token (M5). The core reads no env: every limit and budget comes
// from meeting-find/config.ts.
//
// book: the token (signature, 15-minute expiry, requester, identity anchor),
// the option index, then a live free/busy re-read of the slot for every
// attendee through the requester's own calendar access. Any busy over the
// slot outside what the find saw refuses (409 slot_unavailable): the token
// records, per option and attendee, the busy intervals the find saw there
// (an Optical attendee's movable work, priced as churn), merged, and the
// re-read must lie inside them. So a new meeting that reaches past that busy
// is caught, but one lying entirely inside it (a 30-minute meeting inside a
// 60-minute chunk, or on a moved chunk's exact span) is covered and books:
// free/busy can't tell them apart. A re-read that fails transiently, or
// throws for any reason but a credential, is 503 availability_read_failed
// (logged with the error's name, never its message). Then ONE
// event on the requester's calendar stamped optical_find (D1, D7). No
// bookings row, no claimSlot, no re-scoring.
//
// Logs and audit rows carry counts and ids, never addresses or titles.
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { defaultCalendarProvider } from "../index-providers";
import type { CalendarProvider, BusyInterval } from "../providers/calendar-provider";
import { OPTICAL_FIND_KEY, type CalendarEvent } from "../providers/types";
import { requireOwner } from "../middleware/owner-gate";
import { requireScope } from "../middleware/require-scope";
import { confirmationRequired } from "../confirm/gate";
import { deferForConfirmation, confirmationResponses, TOO_MANY_PENDING_ACTIONS_429 } from "../confirm/defer";
import { registerConfirmableOp, type ReplayOutcome } from "../confirm/registry";
import {
  signCapabilityWithEnv,
  verifyMeetingFindCapabilityWithEnv,
  meetingFindAnchorHolds,
  type MeetingFindCapabilityClaims,
} from "../auth/capability";
import { identityAnchorTag } from "../auth/identity-rebind";
import { IdentityCredentialMissingError, logCredentialMissingSkip } from "../auth/identity-store";
import { writeAudit } from "../db/audit";
import { getHomeTz } from "../db/users";
import { formatDateTime } from "../polls/emails";
import { normaliseAddress } from "../util/address";
import { mergeIntervals } from "../planning/intervals";
import { log } from "../util/json-log";
import { D } from "../schema/descriptions";
import {
  atLimit,
  classifyParticipants,
  readAttendeeFreeBusy,
  recordAttendeeRead,
  type ClassifyRequest,
  type ClassifyResult,
  type Participant,
} from "../meeting-placement/participants";
import { placeMeeting, type PlacementRequest, type PlacementResult, type PricedAttendee } from "../meeting-placement/place";
import {
  readMeetingFindConfig,
  leafRunnerFor,
  MEETING_FIND_DEFAULT_OPTIONS,
  MEETING_FIND_MAX_ATTENDEES,
  MEETING_FIND_MAX_OPTIONS,
  MEETING_FIND_MAX_WINDOW_DAYS,
} from "../meeting-find/config";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;

/** One audit row per find that passed the gate (subject = owner, actor =
 *  caller); the hourly find limit counts these. */
export const MEETING_FIND_ACTION = "meeting_find";
/** One audit row per booked event. */
export const MEETING_FIND_BOOK_ACTION = "meeting_find_book";

const DAY_MS = 86_400_000;
const RETRY_AFTER_SECONDS = 60;
const MAX_DURATION_MINUTES = 480;
const MAX_TITLE_LENGTH = 200;
const MAX_LOCATION_LENGTH = 200;

// ── Test seam ────────────────────────────────────────────────────────────

export interface MeetingFindDeps {
  now: () => number;
  classify: (env: Env, req: ClassifyRequest) => Promise<ClassifyResult>;
  place: (env: Env, req: PlacementRequest) => Promise<PlacementResult>;
}

const DEFAULT_DEPS: MeetingFindDeps = {
  now: () => Date.now(),
  classify: (env, req) => classifyParticipants(env, req),
  place: (env, req) => placeMeeting(env, req),
};
let deps: MeetingFindDeps = DEFAULT_DEPS;

/** Tests inject the participants gate, the core and the clock; null restores. */
export function __setMeetingFindDepsForTests(over: Partial<MeetingFindDeps> | null): void {
  deps = over ? { ...DEFAULT_DEPS, ...over } : DEFAULT_DEPS;
}

// ── Schemas ──────────────────────────────────────────────────────────────

const M = D.meetingFind;

const FindBody = z.object({
  attendees: z
    .array(z.string().trim().email().describe("An attendee's email address."))
    .min(1)
    .max(MEETING_FIND_MAX_ATTENDEES)
    .describe(M.attendees),
  durationMinutes: z.number().int().min(15).max(MAX_DURATION_MINUTES).multipleOf(15).describe(M.durationMinutes),
  window: z
    .object({
      start: z.string().datetime({ offset: true }).describe("Search from this instant (ISO 8601 with an offset)."),
      end: z.string().datetime({ offset: true }).describe("Search up to this instant (ISO 8601 with an offset)."),
    })
    .describe(M.window),
  maxOptions: z.number().int().min(1).max(MEETING_FIND_MAX_OPTIONS).optional().describe(M.maxOptions),
});
type FindInput = z.infer<typeof FindBody>;

const OpticalAttendee = z.object({
  email: z.string().describe(M.attendee.email),
  kind: z.literal("optical").describe(M.attendee.kind),
  role: z.enum(["requester", "attendee"]).describe(M.attendee.role),
  certified: z.boolean().describe(M.attendee.certified),
  limited: z.boolean().describe(M.attendee.limited),
  source: z.enum(["exact", "estimate"]).describe(M.attendee.source),
  fit: z.number().describe(M.attendee.fit),
  churn: z.number().describe(M.attendee.churn),
  drop: z.number().describe(M.attendee.drop),
  moved: z.number().describe(M.attendee.moved),
  dropped: z.number().describe(M.attendee.dropped),
  normalised: z.number().describe(M.attendee.normalised),
  drops: z.number().describe(M.attendee.drops),
});
const CalendarOnlyAttendee = z.object({
  email: z.string().describe(M.attendee.email),
  kind: z.literal("calendar_only").describe(M.attendee.kind),
  reason: z.enum(["not_member", "credential_unavailable"]).describe(M.attendee.reason),
});
const FindOption = z
  .object({
    start: z.string().describe(M.option.start),
    end: z.string().describe(M.option.end),
    drops: z.number().describe(M.option.drops),
    total: z.number().describe(M.option.total),
    attendees: z.array(z.union([OpticalAttendee, CalendarOnlyAttendee])).describe(M.option.attendees),
  })
  .describe(M.option.$);
const FindResponse = z.object({
  token: z.string().describe(M.token),
  certified: z.boolean().describe(M.certified),
  policy: z.string().describe(M.policy),
  options: z.array(FindOption).describe("The options, best first: fewest drops, then the smallest total."),
  limited: z.array(z.string().describe("An attendee's address.")).describe(M.limited),
  degraded: z
    .array(
      z.object({
        email: z.string().describe("The attendee's address."),
        reason: z.literal("credential_unavailable").describe("Their own calendar access couldn't be used."),
      }),
    )
    .describe(M.degraded),
});

const BookBody = z.object({
  token: z.string().min(1).describe(M.book.token),
  optionIndex: z.number().int().min(0).max(MEETING_FIND_MAX_OPTIONS - 1).describe(M.book.optionIndex),
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH).describe(M.book.title),
  location: z.string().trim().max(MAX_LOCATION_LENGTH).optional().describe(M.book.location),
  addMeet: z.boolean().optional().describe(M.book.addMeet),
});
type BookInput = z.infer<typeof BookBody>;

const BookResponse = z.object({ eventId: z.string().describe(M.book.eventId) });

const ErrorBody = z.object({ error: z.string().describe("Machine-readable error code (see the response description).") });
const UnreadableBody = z.object({
  error: z.string().describe("Machine-readable error code (see the response description)."),
  unreadable: z
    .array(z.string().describe("An attendee's address."))
    .optional()
    .describe("The attendees whose free/busy the requester's calendar access couldn't read."),
});

/** What the confirm page shows for a deferred book (a registry ConfirmView). */
const BookConfirmView = z.object({
  heading: z.string(),
  recipients: z.array(z.string()).optional(),
  text: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  slot: z.string().optional(),
  notes: z.array(z.string()).optional(),
});
type BookConfirmView = z.infer<typeof BookConfirmView>;

const json = (schema: z.ZodTypeAny, description: string) => ({ content: { "application/json": { schema } }, description });

// ── Helpers ──────────────────────────────────────────────────────────────

const iso = (ms: number) => new Date(ms).toISOString();

/** An interval in epoch ms, start < end. */
type Span = [number, number];

/** `busy` clipped to `slot`; pieces that don't overlap it are dropped. */
function clipToSlot(busy: BusyInterval[], slot: { start: string; end: string }): Span[] {
  const s = Date.parse(slot.start);
  const e = Date.parse(slot.end);
  const out: Span[] = [];
  for (const b of busy) {
    const a = Math.max(Date.parse(b.start), s);
    const z = Math.min(Date.parse(b.end), e);
    if (a < z) out.push([a, z]);
  }
  return out;
}

/** The busy intervals the find saw for `attendee` on option `i`. The claim
 *  comes back from a client: anything but the documented shape (an old
 *  per-attendee list, a non-array, a bad or reversed interval) is "nothing
 *  known", so any busy there now is a conflict (fails closed). */
function busySeenAtFind(claims: MeetingFindCapabilityClaims, i: number, attendee: string): Span[] {
  const all: unknown = claims.busyAtFind;
  if (!Array.isArray(all)) return [];
  const entry: unknown = all[i];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
  if (!Object.prototype.hasOwnProperty.call(entry, attendee)) return [];
  const list: unknown = (entry as Record<string, unknown>)[attendee];
  if (!Array.isArray(list)) return [];
  const out: Span[] = [];
  for (const iv of list) {
    if (!Array.isArray(iv) || iv.length !== 2 || typeof iv[0] !== "string" || typeof iv[1] !== "string") return [];
    const a = Date.parse(iv[0]);
    const z = Date.parse(iv[1]);
    if (!(a < z)) return [];
    out.push([a, z]);
  }
  return out;
}

/** `spans` sorted, with overlapping and adjacent ones joined. */
function mergeSpans(spans: Span[]): Span[] {
  return mergeIntervals(spans.map(([s, e]) => ({ s, e }))).map(({ s, e }): Span => [s, e]);
}

/** Does the union of `known` cover every part of `busy`? Coverage, not
 *  equality: free/busy merges adjacent blocks, and busy may have cleared. */
function coveredBy(busy: Span[], known: Span[]): boolean {
  const merged = mergeSpans(known);
  return busy.every(([a, z]) => merged.some(([ka, kz]) => ka <= a && z <= kz));
}

/** D8: the numbers and kinds only; the core's full component delta stays in. */
function publicAttendee(a: PricedAttendee) {
  if (a.kind === "calendar_only") return { email: a.email, kind: a.kind, reason: a.reason };
  return {
    email: a.email,
    kind: a.kind,
    role: a.role,
    certified: a.certified,
    limited: a.limited,
    source: a.source,
    fit: a.fit,
    churn: a.churn,
    drop: a.drop,
    moved: a.moved,
    dropped: a.dropped,
    normalised: a.normalised,
    drops: a.drops,
  };
}

// ── find ─────────────────────────────────────────────────────────────────

type FindOutcome =
  | { kind: "ok"; body: z.infer<typeof FindResponse> }
  | { kind: "err"; status: 400 | 422 | 429 | 503; body: { error: string; unreadable?: string[] } };

async function findCore(env: Env, owner: string, actor: string, body: FindInput): Promise<FindOutcome> {
  const cfg = readMeetingFindConfig(env);
  const nowMs = deps.now();
  const startMs = Date.parse(body.window.start);
  const endMs = Date.parse(body.window.end);
  if (!(endMs > startMs) || endMs - startMs > MEETING_FIND_MAX_WINDOW_DAYS * DAY_MS || endMs <= nowMs) {
    return { kind: "err", status: 400, body: { error: "invalid_window" } };
  }
  // A window already under way is searched from now: past weeks aren't read.
  const window = { start: iso(Math.max(startMs, nowMs)), end: iso(endMs) };

  // The hourly find limit, on the actor (D11: caps key on the actor). "0"
  // refuses every find. Counted before the row is written, so a burst of
  // concurrent finds can overshoot by its own size (a known property).
  if (await atLimit(env.DB, { actor }, cfg.hourlyLimit, new Date(nowMs), MEETING_FIND_ACTION)) {
    return { kind: "err", status: 429, body: { error: "rate_limited" } };
  }
  await writeAudit(env.DB, { subject: owner, actor, action: MEETING_FIND_ACTION, source: "api" }, iso(nowMs));

  const attendees = [...new Set(body.attendees.map(normaliseAddress))];
  const gate = await deps.classify(env, {
    requester: { subject: owner, actor },
    attendees,
    window,
    limits: { attendeeHourlyCalls: cfg.attendeeHourlyCalls, requesterHourlyCalls: cfg.requesterHourlyCalls },
    now: new Date(nowMs),
  });
  if (gate.kind === "refuse") {
    switch (gate.reason) {
      case "rate_limited":
        return { kind: "err", status: 429, body: { error: "rate_limited" } };
      case "availability_read_failed":
        return { kind: "err", status: 503, body: { error: "availability_read_failed" } };
      case "attendee_availability_unknown":
        return { kind: "err", status: 422, body: { error: "attendee_availability_unknown", unreadable: gate.unreadable } };
    }
  }

  const nOptical = gate.participants.filter((p) => p.kind === "optical").length;
  const placed = await deps.place(env, {
    subject: { kind: "new" },
    durationMinutes: body.durationMinutes,
    window,
    participants: gate.participants,
    budget: cfg.budget,
    shortlist: cfg.shortlist,
    minNoticeMinutes: cfg.minNoticeMinutes,
    policy: cfg.policy,
    leafRunner: leafRunnerFor(env, nOptical),
    recordAttendeeRead: (attendee, calls) => recordAttendeeRead(env.DB, { attendee, actor, calls }),
  });

  const findId = crypto.randomUUID();
  const options = placed.options.slice(0, body.maxOptions ?? MEETING_FIND_DEFAULT_OPTIONS);
  const others: Participant[] = gate.participants.filter((p) => !(p.kind === "optical" && p.role === "requester"));
  log("meeting_find", { findId, attendees: others.length, optical: nOptical, options: options.length, certified: placed.certified, waves: placed.waves, shared: placed.shared });
  if (options.length === 0) return { kind: "err", status: 422, body: { error: "no_common_slot" } };

  // The token's attendees: the invitees, normalised and sorted (the signer
  // sorts too). Per option and invitee, the busy intervals the find's
  // free/busy read saw, clipped to the option and merged (no key = free):
  // book refuses any busy there that these don't cover. Merging loses
  // nothing (book merges anyway) and keeps a find of unmerged pieces (Graph
  // scheduleItems) small.
  const busyOf = new Map(others.map((p) => [normaliseAddress(p.email), p.busy ?? []]));
  const invitees = [...busyOf.keys()].sort();
  const busyAtFind = options.map((o) => {
    const seen: Record<string, [string, string][]> = {};
    for (const a of invitees) {
      const clipped = mergeSpans(clipToSlot(busyOf.get(a)!, o));
      if (clipped.length > 0) seen[a] = clipped.map(([x, z]) => [iso(x), iso(z)]);
    }
    return seen;
  });
  const token = await signCapabilityWithEnv(
    {
      purpose: "meeting-find",
      subject: owner,
      attendees: invitees,
      window,
      durationMinutes: body.durationMinutes,
      options: options.map((o) => ({ start: o.start, end: o.end })),
      findId,
      anchor: await identityAnchorTag(env, owner),
      busyAtFind,
    },
    env,
  );
  return {
    kind: "ok",
    body: {
      token,
      certified: placed.certified,
      policy: cfg.policy.name,
      options: options.map((o) => ({
        start: o.start,
        end: o.end,
        drops: o.drops,
        total: o.total,
        attendees: o.attendees.map(publicAttendee),
      })),
      limited: placed.limited,
      degraded: [...gate.degraded, ...placed.degraded],
    },
  };
}

// ── book ─────────────────────────────────────────────────────────────────

type BookErr = { kind: "err"; status: 400 | 401 | 403 | 409 | 503; body: { error: string; unreadable?: string[] } };
type Redeemed = { kind: "ok"; claims: MeetingFindCapabilityClaims; slot: { start: string; end: string } } | BookErr;

/** The token speaks for `owner` and the index names one of its options. */
async function redeem(env: Env, owner: string, input: BookInput): Promise<Redeemed> {
  const claims = await verifyMeetingFindCapabilityWithEnv(input.token, env);
  if (!claims) return { kind: "err", status: 401, body: { error: "invalid_token" } };
  if (claims.subject !== owner) return { kind: "err", status: 403, body: { error: "invalid_token" } };
  if (!(await meetingFindAnchorHolds(env, claims))) return { kind: "err", status: 401, body: { error: "invalid_token" } };
  const slot = claims.options[input.optionIndex];
  if (!slot) return { kind: "err", status: 400, body: { error: "invalid_option" } };
  return { kind: "ok", claims, slot };
}

/** `existing`: this find was already booked on this slot (a retry); its
 *  event is returned and nothing is created. */
type BookOutcome = { kind: "ok"; eventId: string; slot: { start: string; end: string }; existing: boolean } | BookErr;

/** Re-verify the token and the slot, then create the one event. Shared by the
 *  route and the agent-confirm replay. */
async function bookCore(
  env: Env, owner: string, actor: string, input: BookInput, calendar: () => Promise<CalendarProvider>,
): Promise<BookOutcome> {
  const r = await redeem(env, owner, input);
  if (r.kind === "err") return r;
  // Built only once the token checks out.
  const cal = await calendar();
  const { claims, slot } = r;

  // Idempotency: the token isn't stored, so a retry (or a second option) is
  // caught by the find id stamped on the event the first book created. One
  // plain read of the requester's calendar over the find window, before the
  // free/busy re-read (which would see that event as an attendee's busy).
  const { events } = await cal.fetchEventsInWindow(claims.window.start, claims.window.end, { syncToken: false });
  const booked = events.find(
    (e) => e.status !== "cancelled" && e.extendedProperties?.private?.[OPTICAL_FIND_KEY] === claims.findId,
  );
  if (booked) {
    if (Date.parse(booked.start) === Date.parse(slot.start)) return { kind: "ok", eventId: booked.id, slot, existing: true };
    return { kind: "err", status: 409, body: { error: "already_booked" } };
  }

  if (Date.parse(slot.start) <= deps.now()) return { kind: "err", status: 409, body: { error: "slot_unavailable" } };

  if (claims.attendees.length > 0) {
    // A credential failure keeps its own answer (bookOrRefuse's 409, or a
    // 500 as before); a transient read failure is a retry.
    const read = await readAttendeeFreeBusy(cal, claims.attendees, slot);
    if (read.kind === "transient") return { kind: "err", status: 503, body: { error: "availability_read_failed" } };
    const { busyOf, unreadable } = read;
    if (unreadable.length > 0) return { kind: "err", status: 409, body: { error: "slot_unavailable", unreadable } };
    const conflict = claims.attendees.some((a) => {
      const busy = busyOf.get(a);
      return busy !== undefined && !coveredBy(clipToSlot(busy, slot), busySeenAtFind(claims, input.optionIndex, a));
    });
    if (conflict) return { kind: "err", status: 409, body: { error: "slot_unavailable" } };
  }

  const event: CalendarEvent = {
    id: "",
    summary: input.title,
    description: "Booked via Optical meeting find.",
    start: slot.start,
    end: slot.end,
    attendees: claims.attendees.map((email) => ({ email })),
    extendedProperties: {},
  };
  if (input.location) event.location = input.location;
  const { eventId } = await cal.createEvent(
    event,
    { [OPTICAL_FIND_KEY]: claims.findId },
    { notifyAttendees: true, addMeet: input.addMeet === true, conferenceRequestId: crypto.randomUUID() },
  );
  await writeAudit(env.DB, { subject: owner, actor, action: MEETING_FIND_BOOK_ACTION, source: "api" });
  log("meeting_find_booked", { findId: claims.findId, eventId, attendees: claims.attendees.length });
  return { kind: "ok", eventId, slot, existing: false };
}

/** The route's and the replay's book: a requester with no usable calendar
 *  credential is a clean refusal (as resolve and replanNow answer), not 500. */
async function bookOrRefuse(
  env: Env, owner: string, actor: string, input: BookInput, calendar: () => Promise<CalendarProvider>,
): Promise<BookOutcome> {
  try {
    return await bookCore(env, owner, actor, input, calendar);
  } catch (e) {
    if (!(e instanceof IdentityCredentialMissingError)) throw e;
    logCredentialMissingSkip("meeting_find_book");
    return { kind: "err", status: 409, body: { error: "identity_credential_missing" } };
  }
}

const REFUSALS: Record<string, string> = {
  invalid_token:
    "Nothing was booked: this meeting-find result has expired (a find's options last 15 minutes) or no longer applies to this account. Ask your assistant to find a time again.",
  invalid_option: "Nothing was booked: that option isn't one the find offered.",
  slot_unavailable: "Nothing was booked: someone is no longer free at that time. Ask your assistant to find a time again.",
  already_booked: "Nothing new was booked: this find was already booked at another of its times. Check your calendar.",
  availability_read_failed: "Nothing was booked: the calendar couldn't be checked just now. Ask your assistant to try again in a minute.",
  identity_credential_missing: "Nothing was booked: your calendar connection is gone. Sign in to Optical again, then ask your assistant again.",
};

async function bookView(env: Env, owner: string, input: BookInput, claims: MeetingFindCapabilityClaims, slot: { start: string; end: string }): Promise<BookConfirmView> {
  const tz = await getHomeTz(env.DB, owner, env.SCHEDULER_TZ);
  return {
    heading: `Book "${input.title}"`,
    recipients: claims.attendees,
    text: [
      { label: "Calendar event", value: input.title },
      ...(input.location ? [{ label: "Location", value: input.location }] : []),
      { label: "Video call", value: input.addMeet === true ? "Yes" : "No" },
    ],
    slot: `${formatDateTime(slot.start, tz)} (${tz}), ${claims.durationMinutes} minutes`,
    notes: [
      "The event goes on your calendar and everyone listed gets a calendar invitation.",
      `The find's options expire at ${formatDateTime(iso(claims.exp * 1000), tz)} (${tz}): after that this confirmation books nothing, and you ask again.`,
    ],
  };
}

// ── Routes ───────────────────────────────────────────────────────────────

export function mountMeetingFindRoutes(v1: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>) {
  // Auth, the flag and the scope, all before the zod body validator: a
  // disabled deployment or an unauthorised caller learns nothing from a
  // malformed body.
  const gate = (scope: string) => async (c: Ctx, next: () => Promise<void>) => {
    const owner = await requireOwner(c);
    if (owner instanceof Response) return owner;
    if (!readMeetingFindConfig(c.env).enabled) return c.json({ error: "feature_disabled" }, 403);
    const denied = await requireScope(scope)(c as any, async () => undefined as any);
    if (denied) return denied as unknown as Response;
    await next();
    return;
  };
  v1.use("/meeting-find", gate("scheduler:read"));
  v1.use("/meeting-find/book", gate("scheduler:write"));

  const findRoute = createRoute({
    method: "post",
    path: "/meeting-find",
    operationId: "findMeetingTime",
    tags: ["meeting-find"],
    summary: "Find the best times for a meeting with colleagues",
    description: M.findMeetingTime,
    security: [{ BearerAuth: [] }],
    request: { body: { content: { "application/json": { schema: FindBody } }, required: true } },
    responses: {
      200: json(FindResponse, "Ranked options and the token to book one."),
      400: json(
        ErrorBody,
        `invalid_window (end not after start, longer than ${MEETING_FIND_MAX_WINDOW_DAYS} days, or wholly in the past), too_many_attendees (more than ${MEETING_FIND_MAX_ATTENDEES}), or validation_failed (a malformed body).`,
      ),
      401: json(ErrorBody, "Missing or invalid bearer token."),
      403: json(ErrorBody, "feature_disabled (MEETING_FIND_ENABLED is not \"true\" on this deployment), insufficient_scope (needs scheduler:read), or no_subject."),
      422: json(
        UnreadableBody,
        "attendee_availability_unknown: the requester's calendar access can't read the free/busy of the addresses in `unreadable` (retry without them); or no_common_slot: no slot in the window suits everyone.",
      ),
      429: json(
        ErrorBody,
        "rate_limited (Retry-After: 60): the hourly limit of finds (MEETING_FIND_HOURLY_LIMIT, default 20 per rolling hour per caller) or of attendee calendar calls the caller's finds may cause (MEETING_FIND_REQUESTER_HOURLY_CALLS, default 500) was reached. Nothing was read. This POST also spends the caller's write budget: " +
          D.error.write_rate_limited,
      ),
      409: json(ErrorBody, D.error.credential_missing),
      503: json(ErrorBody, "availability_read_failed (Retry-After: 60): the free/busy read failed temporarily (throttled, a provider error, or a network error). Try again later."),
    },
  });

  v1.openapi(
    findRoute,
    async (c) => {
      const owner = c.var.ownerSubject!;
      const actor = c.var.actorSubject ?? owner;
      let r: FindOutcome;
      try {
        r = await findCore(c.env, owner, actor, c.req.valid("json"));
      } catch (e) {
        // The requester holds no usable calendar credential (an admin rebind
        // wiped it): the same clean 409 resolve and replanNow answer.
        if (!(e instanceof IdentityCredentialMissingError)) throw e;
        logCredentialMissingSkip("meeting_find");
        return c.json({ error: "identity_credential_missing" as const }, 409);
      }
      if (r.kind === "ok") return c.json(r.body, 200);
      if (r.status === 429 || r.status === 503) c.header("Retry-After", String(RETRY_AFTER_SECONDS));
      return c.json(r.body, r.status);
    },
    (result, c) => {
      if (result.success) return;
      // The attendee cap is its own code (the plan's error table); anything
      // else is the ordinary validation_failed.
      const tooMany = result.error.issues.some(
        (i) => i.code === "too_big" && i.path.length === 1 && i.path[0] === "attendees",
      );
      if (tooMany) return c.json({ error: "too_many_attendees" as const }, 400);
      return c.json({ error: "validation_failed", issues: result.error.issues }, 400);
    },
  );

  const bookRoute = createRoute({
    method: "post",
    path: "/meeting-find/book",
    operationId: "bookMeetingTime",
    tags: ["meeting-find"],
    summary: "Book an option a meeting find offered",
    description:
      M.bookMeetingTime +
      " For an OAuth client listed in AGENT_CONFIRM_CLIENT_IDS (an agent), this answers 202 awaiting_confirmation instead of acting: once the token and index check out, nothing is read or created and the user is emailed a single-use link to review the meeting, its attendees and the slot. The event is booked only if they confirm in their browser, after the token and the slot are checked again; the token still expires 15 minutes after the find, so a confirmation after that books nothing and the user asks again.",
    security: [{ BearerAuth: [] }],
    request: { body: { content: { "application/json": { schema: BookBody } }, required: true } },
    responses: {
      200: json(BookResponse, "Booked: the event was created and the invitations sent."),
      ...confirmationResponses,
      400: json(ErrorBody, "invalid_option (optionIndex isn't one of the token's options), or validation_failed (a malformed body)."),
      401: json(ErrorBody, "invalid_token: the token is malformed, expired (15 minutes), or its requester has since been bound to a different sign-in identity. Find again. Also a missing or invalid bearer token."),
      403: json(ErrorBody, "invalid_token: the token was made for a different requester (under Optical-On-Behalf-Of, the owner); feature_disabled; insufficient_scope (needs scheduler:write); or no_subject."),
      409: json(
        UnreadableBody,
        "slot_unavailable: the slot has started, an attendee became busy there since the find, or an attendee's free/busy can't be read now (listed in `unreadable`); find again. already_booked: this find was already booked at a different one of its options (booking the SAME option again is not an error: it returns that event's id and creates nothing). identity_credential_missing: " +
          D.error.credential_missing +
          " Nothing was created in any of these cases.",
      ),
      429: json(ErrorBody, `${D.error.write_rate_limited} Or ${TOO_MANY_PENDING_ACTIONS_429}`),
      503: json(
        ErrorBody,
        "availability_read_failed (Retry-After: 60): the free/busy re-read failed temporarily (throttled, a provider error, or a network error); nothing was created, try again. Or, for an agent-confirm client, confirmation_unavailable: " +
          confirmationResponses[503].description,
      ),
    },
  });

  v1.openapi(bookRoute, async (c) => {
    const owner = c.var.ownerSubject!;
    const actor = c.var.actorSubject ?? owner;
    const input = c.req.valid("json");
    if (confirmationRequired(c)) {
      // Refuse a bad token or index now, rather than mail a link that can
      // only fail. The slot itself is checked when the user confirms.
      const r = await redeem(c.env, owner, input);
      if (r.kind === "err") return c.json(r.body, r.status);
      return deferForConfirmation(c, {
        op: "bookMeetingTime",
        payload: input,
        summary: await bookView(c.env, owner, input, r.claims, r.slot),
      }) as any;
    }
    const injected = c.var.calendarProvider;
    const r = await bookOrRefuse(c.env, owner, actor, input, async () => injected ?? defaultCalendarProvider(c.env, owner, undefined, { actor }));
    if (r.kind === "err") {
      if (r.status === 503) c.header("Retry-After", String(RETRY_AFTER_SECONDS));
      return c.json(r.body, r.status);
    }
    return c.json({ eventId: r.eventId }, 200);
  });
}

// ── Agent-confirm ────────────────────────────────────────────────────────
//
// Registered at import time; confirm/ops.ts imports this module. The replay
// re-checks the flag, then runs the same core: the token (its 15-minute
// expiry included, so a late confirm fails closed), the requester, the
// identity anchor, the index and a fresh free/busy read of the slot.
registerConfirmableOp("bookMeetingTime", {
  label: "Book a meeting and invite its attendees",
  payloadSchema: BookBody,
  summarySchema: BookConfirmView,
  render: (s) => s,
  replay: async (env, owner, payload, rdeps): Promise<ReplayOutcome> => {
    if (!readMeetingFindConfig(env).enabled) {
      return { ok: false, reason: "feature_disabled", message: "Nothing was booked: meeting find is turned off on this deployment." };
    }
    const injected = rdeps.calendarProvider;
    const r = await bookOrRefuse(env, owner, rdeps.actorSubject ?? owner, payload, async () => injected ?? defaultCalendarProvider(env, owner, undefined, { actor: rdeps.actorSubject }));
    if (r.kind === "err") return { ok: false, reason: r.body.error, message: REFUSALS[r.body.error] ?? "Nothing was booked." };
    const tz = await getHomeTz(env.DB, owner, env.SCHEDULER_TZ);
    if (r.existing) return { ok: true, message: `This was already booked for ${formatDateTime(r.slot.start, tz)} (${tz}); nothing new was created.` };
    return { ok: true, message: `Booked for ${formatDateTime(r.slot.start, tz)} (${tz}); the calendar invitations have gone out.` };
  },
});
