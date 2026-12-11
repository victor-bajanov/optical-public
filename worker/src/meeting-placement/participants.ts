import type { Env } from "../env";
import type { BusyInterval, CalendarProvider, FreeBusyResult } from "../providers/calendar-provider";
import { CalendarAccessDeniedError } from "../providers/calendar-provider";
import { resolveCredentialRoute, type CredentialRoute } from "../auth/credential-route";
import { getAccessToken, IdentityCredentialMissingError, readStoredGrant } from "../auth/identity-store";
import { RefreshGrantRejectedError } from "../auth/identity-provider";
import { allowListConfigured, isMember } from "../auth/membership";
import { calendarProviderForRoute, defaultIdentityProvider, ProviderDisabledError } from "../index-providers";
import { countAuditSince, type AuditSource } from "../db/audit";
import { ownerNotificationEmail } from "../db/owner-email";
import { normaliseAddress } from "../util/address";

// Meeting find participants (plan internal design notes,
// D2, D11, Q2, "Privacy and abuse"). Who may the find price with Optical data?
//  1. The requester's call budget (rolling hour, keyed on the actor, so a
//     delegate's finds count on the delegate) -> refuse rate_limited, before
//     any provider call.
//  2. D2: ONE free/busy read through the requester's standard credential
//     route (resolveCredentialRoute, the same route every other read takes,
//     so act-as and #170 need nothing here). Any attendee whose result is an
//     error, or missing, refuses the whole find (422); a transient failure
//     of the read itself (retryable) refuses availability_read_failed
//     instead. Optical holding someone's grant never stands in for the
//     requester's visibility.
//  3. Classification (opticalSubjects, one D1 query): an attendee is Optical
//     only when the address is the CURRENT sign-in address of exactly one
//     account here (login_email, else the subject when none is recorded),
//     that account is active, not deactivated and a member under the
//     allow-list. A never-signed-in
//     delegation principal holds no grant, so is calendar-only (Q2).
//     Everything else is calendar-only, all under one reason, so the response
//     never tells a requester which addresses are delisted or unknown.
//  4. Credential degrade: an Optical attendee whose credential can't serve
//     the find is calendar-only, reason credential_unavailable; any other
//     error fails the find.
//  5. The attendee budget: an Optical participant whose credential already
//     served the hourly limit is `limited` (their meetings priced frozen).
//     It counts every read on their credential, find and group move alike;
//     the requester budget counts the find's own reads only (G-D20).
// Group-cost moves (internal design notes, G2)
// reuse this gate with the resolve's own calendar and the free/busy its
// prepare already read (ParticipantDeps.calendar / .freeBusy: no route
// resolved for the organiser, no second read), no requester budget, and
// their own audit action and log tag (ParticipantDeps.logTag: the gate's two
// log lines carry the caller's name). The meeting block's Optical test is the
// exported, batched opticalSubjects.
// The core reads no env for its limits: the handler parses them
// (meeting-find/config.ts) and passes them in. Logs carry counts and reasons,
// never addresses.

/** The audit action written once per provider call made on an attendee's
 *  credential (subject = attendee, actor = requester or the delegate). */
export const MEETING_FIND_ATTENDEE_READ = "meeting_find_attendee_read";
/** The same, for a group-cost meeting move's reads (plan
 *  internal design notes, G-D20). */
export const GROUP_MOVE_ATTENDEE_READ = "group_move_attendee_read";
/** What the per-attendee call limit counts: every read on their credential,
 *  whoever caused it (G-D20). */
export const ATTENDEE_LIMIT_ACTIONS: readonly string[] = [MEETING_FIND_ATTENDEE_READ, GROUP_MOVE_ATTENDEE_READ];
/** What the find's requester limit counts: the find's own reads only, so a
 *  webhook-heavy hour of group moves never refuses an interactive find. */
export const FIND_REQUESTER_LIMIT_ACTIONS: readonly string[] = [MEETING_FIND_ATTENDEE_READ];

const HOUR_MS = 3_600_000;

export type CalendarOnlyReason = "not_member" | "credential_unavailable";

export interface OpticalParticipant {
  email: string;
  kind: "optical";
  role: "requester" | "attendee";
  subject: string;
  /** Over the attendee hourly call limit: price their meetings frozen. */
  limited: boolean;
  /** SR-51, the requester only, under act-as: the actor whose own pair reads
   *  the requester's weeks (place.ts preparePersonWeeks). Absent otherwise:
   *  every attendee's weeks are read on their own route. */
  actor?: string;
  /** The requester's D2 read of this attendee; null for the requester, whose
   *  own pass supplies their busy time. */
  busy: BusyInterval[] | null;
}

export interface CalendarOnlyParticipant {
  email: string;
  kind: "calendar_only";
  reason: CalendarOnlyReason;
  /** The requester's D2 read: this attendee's hard busy time. */
  busy: BusyInterval[];
}

export type Participant = OpticalParticipant | CalendarOnlyParticipant;

export interface ClassifyRequest {
  /** subject = whose find it is (the owner under act-as); actor = who called
   *  (the delegate under act-as, else the subject). */
  requester: { subject: string; actor: string };
  attendees: string[];
  window: { start: string; end: string };
  limits: {
    attendeeHourlyCalls: number;
    /** The requester's own hourly budget (keyed on the actor). null skips the
     *  check: a group move, whose organiser limit its caller checks (G-D20). */
    requesterHourlyCalls: number | null;
  };
  /** Which audit actions each limit counts. Default: the attendee limit
   *  ATTENDEE_LIMIT_ACTIONS, the requester limit FIND_REQUESTER_LIMIT_ACTIONS. */
  limitActions?: { attendee: readonly string[]; requester: readonly string[] };
  now: Date;
}

export type ClassifyResult =
  | { kind: "refuse"; reason: "attendee_availability_unknown"; unreadable: string[] }
  | { kind: "refuse"; reason: "rate_limited" }
  /** The requester's free/busy read failed transiently (throttled or a
   *  provider 5xx): it says nothing about visibility, so retry later. */
  | { kind: "refuse"; reason: "availability_read_failed" }
  | {
    kind: "ok";
    /** The requester first, then the attendees in request order. */
    participants: Participant[];
    degraded: { email: string; reason: "credential_unavailable" }[];
    limited: string[];
  };

export interface ParticipantDeps {
  /** resolveCredentialRoute: `actor` is the requester's actor, so under
   *  act-as the visibility read is the actor's own pair (SR-51). */
  resolveRoute: (env: Env, principal: string, opts?: { quiet?: boolean; actor?: string }) => Promise<CredentialRoute>;
  calendarForRoute: (env: Env, principal: string, route: CredentialRoute) => CalendarProvider;
  /** Throws when `subject`'s credential can't serve the find. */
  probeCredential: (env: Env, subject: string) => Promise<void>;
  /** The requester-side calendar, already built by the caller (a resolve's
   *  own provider: under act-as the actor's pair). When set, no route is
   *  resolved for the requester (SR-51, group moves G-D14) and the D2 read,
   *  if one is made, goes through it. */
  calendar?: CalendarProvider;
  /** The requester's free/busy for the attendees over the window, already
   *  read by the caller (the prepare's guests' read). When set, no read is
   *  made and no route is resolved: it is judged exactly as a read would be
   *  (missing or an error = unreadable, a retryable entry = transient). Keys
   *  are matched normalised. Never mutated. */
  freeBusy?: ReadonlyMap<string, FreeBusyResult>;
  /** The prefix of the gate's log lines (`<tag>_attendee_degraded`,
   *  `<tag>_freebusy_unavailable`). Default DEFAULT_LOG_TAG, the find's; a
   *  group move passes its own, so its lines don't read as a find's (the
   *  core takes the same tag: PlacementRequest.logTag, PriceDeps.logTag). */
  logTag?: string;
}

/** The find's log-line prefix, and the default everywhere a tag is optional. */
export const DEFAULT_LOG_TAG = "meeting_find";

/** The attendee's standard route, its identity provider (the MS kill switch
 *  throws ProviderDisabledError) and a token (cached, else one refresh). The
 *  pricing pass then reuses the cached token. */
async function probeCredential(env: Env, subject: string): Promise<void> {
  const route = await resolveCredentialRoute(env, subject, { quiet: true });
  await getAccessToken(env, defaultIdentityProvider(env, route.provider), route.credentialSubject);
}

export const defaultParticipantDeps: ParticipantDeps = {
  resolveRoute: resolveCredentialRoute,
  calendarForRoute: calendarProviderForRoute,
  probeCredential,
};

function credentialCause(err: unknown): string | null {
  if (err instanceof IdentityCredentialMissingError) return "identity_credential_missing";
  if (err instanceof CalendarAccessDeniedError) return "calendar_access_denied";
  if (err instanceof ProviderDisabledError) return "provider_disabled";
  // The IdP refused the stored grant for good (each identity provider names
  // its own codes: invalid_grant, and Entra's interaction_required). One
  // cause for both, as before the typed error.
  if (err instanceof RefreshGrantRejectedError) return "refresh_invalid_grant";
  return null;
}

/** Is `err` one of the four "this person's credential can't serve the find"
 *  shapes (missing or wiped grant, refresh invalid_grant, access denied, the
 *  provider kill switch)? */
export function isCredentialUnavailable(err: unknown): boolean {
  return credentialCause(err) !== null;
}

function logDegraded(cause: string, logTag: string = DEFAULT_LOG_TAG): void {
  console.warn(`${logTag}_attendee_degraded`, { reason: "credential_unavailable", cause });
}

/** For the pricing pass: an attendee whose own credential failed with one of
 *  the four shapes becomes calendar-only (their requester-read busy kept);
 *  anything else, and any failure of the requester's credential, rethrows.
 *  `logTag` names the log line (default the find's). */
export function degradeOnCredentialError(p: OpticalParticipant, err: unknown, logTag?: string): CalendarOnlyParticipant {
  const cause = credentialCause(err);
  if (cause === null || p.role === "requester") throw err;
  logDegraded(cause, logTag);
  return { email: p.email, kind: "calendar_only", reason: "credential_unavailable", busy: p.busy ?? [] };
}

/** D2's one free/busy read of `attendees` through `cal`. A credential
 *  failure rethrows (the caller's own answer); a failed read, or any
 *  retryable per-attendee result, is "transient" (retry); otherwise each
 *  attendee is readable (busyOf) or unreadable. Logs carry counts and the
 *  error's name only: a message may carry addresses. */
export async function readAttendeeFreeBusy(
  cal: CalendarProvider, attendees: string[], window: { start: string; end: string }, logTag: string = DEFAULT_LOG_TAG,
): Promise<{ kind: "transient" } | { kind: "ok"; busyOf: Map<string, BusyInterval[]>; unreadable: string[] }> {
  let fb: Awaited<ReturnType<CalendarProvider["queryFreeBusy"]>>;
  try {
    fb = attendees.length > 0 ? await cal.queryFreeBusy(attendees, window) : new Map();
  } catch (err) {
    // A network error or an identity change mid-refresh says nothing about
    // anyone's time: retry.
    if (isCredentialUnavailable(err)) throw err;
    console.warn(`${logTag}_freebusy_unavailable`, { attendees: attendees.length, error: err instanceof Error ? err.name : typeof err });
    return { kind: "transient" };
  }
  return judgeFreeBusy(fb, attendees, logTag);
}

/** readAttendeeFreeBusy's verdict on an answered read (or a map the caller
 *  already read): readable, unreadable, or transient. */
function judgeFreeBusy(
  fb: ReadonlyMap<string, FreeBusyResult>, attendees: string[], logTag: string = DEFAULT_LOG_TAG,
): { kind: "transient" } | { kind: "ok"; busyOf: Map<string, BusyInterval[]>; unreadable: string[] } {
  const busyOf = new Map<string, BusyInterval[]>();
  const unreadable: string[] = [];
  let transient = 0;
  for (const a of attendees) {
    const r = fb.get(a);
    if (r && "busy" in r) busyOf.set(a, r.busy);
    else {
      unreadable.push(a);
      if (r?.retryable) transient++;
    }
  }
  // A throttled or failing read says nothing about anyone's time: retry.
  if (transient > 0) {
    console.warn(`${logTag}_freebusy_unavailable`, { attendees: transient });
    return { kind: "transient" };
  }
  return { kind: "ok", busyOf, unreadable };
}

/** One audit row per provider call made on `attendee`'s credential. Throws
 *  on a bad count; a failed insert is swallowed (writeAudit's posture).
 *  `action` defaults to the find's MEETING_FIND_ATTENDEE_READ and `source`
 *  to "api"; a group move passes GROUP_MOVE_ATTENDEE_READ and its trigger. */
export async function recordAttendeeRead(
  db: D1Database,
  r: { attendee: string; actor: string; calls: number; action?: string; source?: AuditSource },
  now: string = new Date().toISOString(),
): Promise<void> {
  if (!Number.isInteger(r.calls) || r.calls < 0) throw new Error("recordAttendeeRead: calls must be a whole number >= 0");
  if (r.calls === 0) return;
  const stmt = db.prepare(
    `INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
  );
  const action = r.action ?? MEETING_FIND_ATTENDEE_READ;
  const source = r.source ?? "api";
  try {
    await db.batch(Array.from({ length: r.calls }, () =>
      stmt.bind(crypto.randomUUID(), r.attendee, r.actor, action, source, now)));
  } catch (e) {
    console.error("recordAttendeeRead failed", { calls: r.calls, error: String(e) });
  }
}

/** A limit must count something: an empty action list would read as "never
 *  reached", so it is a programming error, thrown before any read. */
function atLeastOneAction(actions: readonly string[]): void {
  if (actions.length === 0) throw new Error("atLimit: at least one action");
}

/** Has `filter` made `limit` or more audit rows of `action` (one action, or
 *  the sum over several) in the rolling hour before `now`? A limit of 0 or
 *  less is always reached (a kill switch), with no read. A failed count
 *  throws (countAuditSince): an outage never reads as zero. An empty action
 *  list throws, whatever the limit. */
export async function atLimit(
  db: D1Database, filter: { subject: string } | { actor: string }, limit: number, now: Date,
  action: string | readonly string[] = MEETING_FIND_ATTENDEE_READ,
): Promise<boolean> {
  const actions = typeof action === "string" ? [action] : [...new Set(action)];
  atLeastOneAction(actions);
  if (limit <= 0) return true;
  const sinceMs = now.getTime() - HOUR_MS;
  const counts = await Promise.all(actions.map((a) => countAuditSince(db, { ...filter, action: a, sinceMs })));
  return counts.reduce((sum, n) => sum + n, 0) >= limit;
}

interface AddressRow {
  address: string;
  subject: string;
  is_active: number | null;
  deactivated_at: string | null;
  /** Rows naming `address` as a subject (users + identity_tokens). */
  subject_hits: number;
}

// For each address in ?1 (a JSON array, so one bound parameter whatever the
// list's length): the accounts whose CURRENT sign-in address it is
// (login_email, or the subject when no login_email is recorded), with how
// often the address is itself a subject. A renamed account's old address (its
// subject) no longer names it. Served by identity_tokens_login_email_norm and
// the primary keys.
const BY_ADDRESSES_SQL = `
  WITH addr(a) AS (SELECT DISTINCT value FROM json_each(?1))
  SELECT addr.a AS address, it.account_email AS subject,
         u.is_active AS is_active, u.deactivated_at AS deactivated_at,
         (SELECT COUNT(*) FROM users WHERE subject = addr.a)
           + (SELECT COUNT(*) FROM identity_tokens WHERE account_email = addr.a) AS subject_hits
    FROM addr
    JOIN identity_tokens it
      ON lower(trim(it.login_email)) = addr.a
      OR (it.account_email = addr.a AND (it.login_email IS NULL OR trim(it.login_email) = ''))
    LEFT JOIN users u ON u.subject = it.account_email`;

/** The Optical subject each address names on this deployment, keyed by the
 *  normalised address (normaliseAddress); an address with no entry is not
 *  Optical (calendar-only). One D1 query for the whole list. An address is
 *  Optical only when it is the CURRENT sign-in address of exactly one
 *  account, that account is active, not deactivated, and a member under the
 *  allow-list (a delisted subject is not Optical). Ambiguity is refused,
 *  never guessed: two accounts signing in under the address, or one signing
 *  in under an address that is another account's subject. A never-signed-in
 *  delegation principal holds no identity_tokens row, so is not Optical. */
export async function opticalSubjects(env: Env, emails: readonly string[]): Promise<Map<string, string>> {
  const addresses = [...new Set(emails.map(normaliseAddress))].filter((a) => a !== "");
  const out = new Map<string, string>();
  if (addresses.length === 0) return out;
  const rows = (await env.DB.prepare(BY_ADDRESSES_SQL).bind(JSON.stringify(addresses)).all<AddressRow>()).results;
  const byAddress = new Map<string, AddressRow[]>();
  for (const row of rows) byAddress.set(row.address, [...(byAddress.get(row.address) ?? []), row]);
  const listed = allowListConfigured(env);
  for (const address of addresses) {
    const matches = byAddress.get(address) ?? [];
    if (matches.length !== 1) continue;
    const row = matches[0]!;
    if (row.subject !== address && row.subject_hits > 0) continue;
    if (row.is_active !== 1 || row.deactivated_at !== null) continue;
    // With an allow-list set isMember is the list itself (no D1 read).
    if (listed && !(await isMember(row.subject, env))) continue;
    out.set(address, row.subject);
  }
  return out;
}

/** The calendar the D2 read goes through: the caller's (no route resolved),
 *  else the requester's standard route. SR-51: under act-as that route is the
 *  actor's own visibility (their pair), never the principal's grant or
 *  another delegate's. */
async function requesterCalendar(
  env: Env, requester: ClassifyRequest["requester"], deps: ParticipantDeps,
): Promise<CalendarProvider> {
  if (deps.calendar) return deps.calendar;
  const route = await deps.resolveRoute(env, requester.subject, { actor: requester.actor });
  return deps.calendarForRoute(env, requester.subject, route);
}

/** A caller's free/busy map keyed by normalised address. Event attendee
 *  addresses keep their case; on a collision a readable entry wins. */
export function normaliseFreeBusyKeys(fb: ReadonlyMap<string, FreeBusyResult>): Map<string, FreeBusyResult> {
  const out = new Map<string, FreeBusyResult>();
  for (const [k, v] of fb) {
    const key = normaliseAddress(k);
    const prior = out.get(key);
    if (prior === undefined || (!("busy" in prior) && "busy" in v)) out.set(key, v);
  }
  return out;
}

/** D2 gate, classification, credential degrade and limits for one find (or
 *  one group move: deps.calendar / deps.freeBusy, requesterHourlyCalls null
 *  and its own limitActions). */
export async function classifyParticipants(
  env: Env, req: ClassifyRequest, deps: ParticipantDeps = defaultParticipantDeps,
): Promise<ClassifyResult> {
  const { requester, limits, now } = req;
  const actions = req.limitActions ?? { attendee: ATTENDEE_LIMIT_ACTIONS, requester: FIND_REQUESTER_LIMIT_ACTIONS };
  // Checked before any read or probe: a limit over no action is never a limit.
  atLeastOneAction(actions.attendee);
  if (limits.requesterHourlyCalls !== null) atLeastOneAction(actions.requester);
  const logTag = deps.logTag ?? DEFAULT_LOG_TAG;
  if (limits.requesterHourlyCalls !== null
    && await atLimit(env.DB, { actor: requester.actor }, limits.requesterHourlyCalls, now, actions.requester)) {
    return { kind: "refuse", reason: "rate_limited" };
  }

  const requesterEmail = normaliseAddress(await ownerNotificationEmail(env.DB, requester.subject));
  // The requester's subject is also their address only while no sign-in
  // address is recorded (never signed in, or pre-0046). Once renamed, the old
  // subject address may be someone else's, so it is an ordinary attendee.
  const loginEmail = (await readStoredGrant(env, requester.subject))?.loginEmail?.trim() ?? "";
  const ownAddresses = new Set([requesterEmail, ...(loginEmail === "" ? [normaliseAddress(requester.subject)] : [])]);
  const attendees = [...new Set(req.attendees.map(normaliseAddress))]
    .filter((a) => a !== "" && !ownAddresses.has(a));

  // A credential failure keeps its own answer (the handler's 409); a
  // transient read failure is availability_read_failed, not a 500.
  const read = deps.freeBusy
    // The caller already read it: judged as a read would be, no provider call.
    ? judgeFreeBusy(normaliseFreeBusyKeys(deps.freeBusy), attendees, logTag)
    : await readAttendeeFreeBusy(await requesterCalendar(env, requester, deps), attendees, req.window, logTag);
  if (read.kind === "transient") return { kind: "refuse", reason: "availability_read_failed" };
  const { busyOf, unreadable } = read;
  if (unreadable.length > 0) return { kind: "refuse", reason: "attendee_availability_unknown", unreadable };

  const optical = await opticalSubjects(env, attendees);
  const classified = await Promise.all(attendees.map(async (email): Promise<Participant | null> => {
    const busy = busyOf.get(email)!;
    const subject = optical.get(email) ?? null;
    // An address naming the requester's own account is the requester, listed
    // once, first.
    if (subject === requester.subject) return null;
    if (subject === null) return { email, kind: "calendar_only", reason: "not_member", busy };
    try {
      await deps.probeCredential(env, subject);
    } catch (err) {
      const cause = credentialCause(err);
      if (cause === null) throw err;
      logDegraded(cause, logTag);
      return { email, kind: "calendar_only", reason: "credential_unavailable", busy };
    }
    return { email, kind: "optical", role: "attendee", subject, limited: false, busy };
  }));
  const others = classified.filter((p): p is Participant => p !== null);
  const degraded = others
    .filter((p) => p.kind === "calendar_only" && p.reason === "credential_unavailable")
    .map((p) => ({ email: p.email, reason: "credential_unavailable" as const }));

  const participants: Participant[] = [
    {
      email: requesterEmail, kind: "optical", role: "requester", subject: requester.subject, limited: false, busy: null,
      ...(requester.actor !== requester.subject ? { actor: requester.actor } : {}),
    },
    ...others,
  ];
  const limited: string[] = [];
  for (const p of participants) {
    if (p.kind !== "optical") continue;
    p.limited = await atLimit(env.DB, { subject: p.subject }, limits.attendeeHourlyCalls, now, actions.attendee);
    if (p.limited) limited.push(p.email);
  }
  return { kind: "ok", participants, degraded, limited };
}
