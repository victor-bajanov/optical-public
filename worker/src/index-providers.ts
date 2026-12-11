import { GoogleCalendarProvider } from "./providers/google-calendar-provider";
import { GmailNotificationProvider } from "./providers/gmail-notification-provider";
import { MicrosoftCalendarProvider } from "./providers/microsoft-calendar-provider";
import { deploymentIdFromEnv } from "./providers/deployment-scope";
import { MicrosoftGraphNotificationProvider } from "./providers/microsoft-graph-notification-provider";
import type { CalendarProvider } from "./providers/calendar-provider";
import type { NotificationProvider } from "./providers/notification-provider";
import type { DelegationProvider } from "./providers/delegation-provider";
import { GoogleDelegationProvider } from "./providers/google-delegation-provider";
import { MicrosoftDelegationProvider } from "./providers/microsoft-delegation-provider";
import type { RenderOpts } from "./diff/diff-email-renderer";
import type { ReplanEmailModel } from "./diff/email-model";
import { redactPrivate } from "./diff/redact-snapshot";
import { hasPrivateAccess } from "./delegations/private-access";
import type { IdentityProvider } from "./auth/identity-provider";
import { injectedIdentityProvider } from "./auth/identity-provider";
import { GoogleIdentityProvider } from "./auth/google-identity-provider";
import { MicrosoftIdentityProvider } from "./auth/microsoft-identity-provider";
import { googleScopeOptions, microsoftScopeOptions } from "./auth/scope-check";
import { getAccessToken, getSubjectProvider, IdentityCredentialMissingError, readStoredGrant } from "./auth/identity-store";
import {
  actingFor, delegatedRoute, delegationEnabled, resolveActorMailRoute, resolveCredentialRoute,
  type CredentialRoute, type DelegatedRoute,
} from "./auth/credential-route";
import { getDelegation, setMailRoute, type DelegationMailRoute } from "./db/delegations";
import type { ProviderName } from "./providers/provider-name";
import type { Env } from "./env";
import { delegatedCapIdentity, withOutboundMailCap } from "./mail/outbound-cap";
import { ownerNotificationEmail } from "./db/owner-email";
import { delegationSentViaFooter } from "./mail/lifecycle-templates";

export interface AppVariables {
  calendarProvider: CalendarProvider;
  notificationProvider: NotificationProvider;
  subject?: string; // set by requireBearer (a later task)
  ownerSubject?: string; // set by requireSubject on owned routes: the owner worked on
  actorSubject?: string; // set by requireSubject: the bearer's subject (≠ ownerSubject under act-as)
  delegateSubject?: string | null; // set by requireSubject: the actor under act-as, else null
  hidePrivate?: boolean; // set by requireSubject: the decision-37 privacy lens (delegations/private-access.ts hidesPrivate)
}

export function microsoftEnabled(env: Env): boolean {
  return env.MS_PROVIDER_ENABLED === "true";
}

/** Is `provider` usable in this deployment right now? The kill switch as one
 *  factory fact (MS_PROVIDER_ENABLED disables Microsoft for provisioned
 *  subjects too, as defaultIdentityProvider does); Google is always on. Core
 *  asks this instead of naming the provider. */
export function providerEnabled(env: Env, provider: ProviderName): boolean {
  return provider !== "microsoft" || microsoftEnabled(env);
}

/** Providers a user may SIGN IN with, in chooser order. Microsoft is offered
 *  only when the kill switch is on AND the Entra client id is real — the
 *  wrangler.toml placeholder (`<set after …>`) or an empty value would send
 *  the user to an AADSTS error page. This gates /oauth/authorize only; the
 *  kill switch for already-provisioned subjects is microsoftEnabled() alone. */
export function enabledProviders(env: Env): ProviderName[] {
  const clientId = (env.MICROSOFT_OAUTH_CLIENT_ID ?? "").trim();
  const entraConfigured = clientId.length > 0 && !clientId.startsWith("<");
  return microsoftEnabled(env) && entraConfigured ? ["google", "microsoft"] : ["google"];
}

/** Thrown by defaultIdentityProvider when Microsoft sign-in is requested but
 *  MS_PROVIDER_ENABLED !== "true" (the kill switch). Callers that treat
 *  provider-construction failure as best-effort (e.g. lifecycle/offboard.ts's
 *  calendar cleanup) must check `instanceof ProviderDisabledError`
 *  specifically and rethrow anything else — a transient error (D1 outage,
 *  KV failure) is not the same as "this subject's provider is intentionally
 *  disabled" and must not be silently swallowed. Message is kept exactly
 *  "ms_provider_disabled" for log readability. */
export class ProviderDisabledError extends Error {
  constructor() {
    super("ms_provider_disabled");
    this.name = "ProviderDisabledError";
  }
}

export function defaultIdentityProvider(env: Env, provider: ProviderName = "google"): IdentityProvider {
  const injected = injectedIdentityProvider();
  if (injected) return injected;
  if (provider === "microsoft") {
    if (!microsoftEnabled(env)) throw new ProviderDisabledError();
    return new MicrosoftIdentityProvider({
      clientId: env.MICROSOFT_OAUTH_CLIENT_ID ?? "",
      clientSecret: env.MICROSOFT_OAUTH_CLIENT_SECRET ?? "",
      tenant: env.MICROSOFT_TENANT,
      ...microsoftScopeOptions(env),
    });
  }
  return new GoogleIdentityProvider({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    ...googleScopeOptions(env),
  });
}

type TokenGetter = (opts?: { forceRefresh?: boolean }) => Promise<string>;

/**
 * The credential route the calendar factories build on (delegated access,
 * plan internal design notes §4.3). Flag off this is
 * exactly today's: the principal's own credential, provider = the caller's
 * name or the stored one, with no delegation or channel row read. Flag on it
 * is resolveCredentialRoute; when that finds no route at all the factories
 * still build today's own provider, so the IdentityCredentialMissingError
 * surfaces at the token fetch as it always has (every caller's skip/409 path
 * is unchanged). Under an own route a caller-passed provider name is kept, as
 * today; under a delegated route the delegation's provider wins (the
 * caller's name is getSubjectProvider(principal), which reads "google" for a
 * principal holding no grant).
 */
async function calendarRoute(env: Env, principal: string, providerArg?: ProviderName): Promise<CredentialRoute> {
  return (await principalRoute(env, principal, providerArg))
    ?? { kind: "own", credentialSubject: principal, provider: providerArg ?? await getSubjectProvider(env, principal) };
}

/** resolveCredentialRoute under DELEGATION_ENABLED, with a caller-passed
 *  provider name kept on an own route; null when the flag is off (nothing
 *  read) or there is no route at all. */
async function principalRoute(env: Env, principal: string, providerArg?: ProviderName): Promise<CredentialRoute | null> {
  if (!delegationEnabled(env)) return null;
  try {
    const route = await resolveCredentialRoute(env, principal);
    return route.kind === "own" ? { ...route, provider: providerArg ?? route.provider } : route;
  } catch (e) {
    if (e instanceof IdentityCredentialMissingError) return null;
    throw e;
  }
}

/** Act-as options for the request-time factories (SR-51): `actor` is the
 *  bearer's subject (c.var.actorSubject live, ReplayDeps.actorSubject in a
 *  confirm replay). Absent or equal to the principal: no act-as, today's
 *  route exactly. */
export interface ActAsOpts { actor?: string }

/** A credential route plus the token getter that carries it. `refusedFor`:
 *  the act-as actor whose request no route can carry (actAsTransport). */
interface Transport { route: CredentialRoute; getToken: TokenGetter; refusedFor?: string }

/** The token getter that carries `route` (its credential subject's grant). */
function routeToken(env: Env, route: CredentialRoute): TokenGetter {
  return tokenGetter(env, defaultIdentityProvider(env, route.provider), route.credentialSubject);
}

/**
 * The transport of a request made under act-as (SR-51), from `resolve`
 * (resolveCredentialRoute { actor } for calendar work, resolveActorMailRoute
 * for mail). When the actor's pair can't carry it, the factories still build,
 * lazily failing like a principal with no route at all: an own-shaped route
 * whose token getter throws IdentityCredentialMissingError, so no credential
 * is ever fetched, neither the principal's nor another delegate's, and every
 * caller's skip/409 path is unchanged; the mail factories build refusedMail
 * for it (`refusedFor`), so no one's cap is charged for a send that can't go. Under an own mail route a
 * caller-passed provider name is kept, as calendarRoute does.
 */
async function actAsTransport(
  env: Env, principal: string, actor: string, providerArg: ProviderName | undefined, resolve: () => Promise<CredentialRoute>,
): Promise<Transport> {
  try {
    const route = await resolve();
    const kept = route.kind === "own" ? { ...route, provider: providerArg ?? route.provider } : route;
    return { route: kept, getToken: routeToken(env, kept) };
  } catch (e) {
    if (!(e instanceof IdentityCredentialMissingError)) throw e;
    const provider = providerArg ?? await getSubjectProvider(env, principal);
    return { route: { kind: "own", credentialSubject: principal, provider }, getToken: refusedToken, refusedFor: actor };
  }
}

const refusedToken: TokenGetter = async () => { throw new IdentityCredentialMissingError(); };

/** Mail for a request no route can carry (Transport.refusedFor): every send
 *  throws IdentityCredentialMissingError before charging any cap (nothing
 *  reaches a mailbox). It is registered as capped on the ACTOR, so a
 *  reservation taken ahead of a send (reserveOutboundMail) is the actor's own
 *  request, never charged to the principal or a background-route delegate. */
function refusedMail(env: Env, actor: string): NotificationProvider {
  const refuse = async (): Promise<never> => { throw new IdentityCredentialMissingError(); };
  const provider = withOutboundMailCap(env, actor, {
    getAccessToken: refusedToken, sendReplanNotification: refuse, sendPollEmail: refuse,
  } as NotificationProvider & { getAccessToken: TokenGetter });
  // Replace the cap wrappers withOutboundMailCap installed: a refused send
  // throws before reserving anything.
  provider.sendReplanNotification = refuse;
  provider.sendPollEmail = refuse;
  return provider;
}

/** The notification provider for a mail transport (refusedMail when no
 *  route can carry it). */
function mailFor(env: Env, principal: string, t: Transport): NotificationProvider {
  return t.refusedFor !== undefined ? refusedMail(env, t.refusedFor) : notificationForRoute(env, principal, t.route, t.getToken);
}

/** The transport of `principal`'s calendar for this request: under act-as
 *  the actor's own pair only; else calendarRoute (today's). */
async function calendarTransport(env: Env, principal: string, providerArg?: ProviderName, opts?: ActAsOpts): Promise<Transport> {
  const actor = actingFor(principal, opts?.actor);
  if (actor !== undefined) {
    return actAsTransport(env, principal, actor, providerArg, () => resolveCredentialRoute(env, principal, { actor }));
  }
  const route = await calendarRoute(env, principal, providerArg);
  return { route, getToken: routeToken(env, route) };
}

/** The transport of product mail about `principal` for this request (SR-51's
 *  edge case): under act-as the principal's own grant when they hold one,
 *  else the actor's own pair (resolveActorMailRoute); else calendarRoute
 *  (today's). */
async function mailTransport(env: Env, principal: string, providerArg?: ProviderName, opts?: ActAsOpts): Promise<Transport> {
  const actor = actingFor(principal, opts?.actor);
  if (actor !== undefined) {
    return actAsTransport(env, principal, actor, providerArg, () => resolveActorMailRoute(env, principal, actor));
  }
  return calendarTransport(env, principal, providerArg);
}

/** The Graph user a Microsoft delegated route addresses: the principal's
 *  object id from the anchor ("tid:oid") when the row has one, else the
 *  calendar address. */
function graphUserId(route: DelegatedRoute): string {
  const oid = route.principalAnchor?.split(":")[1];
  return oid || route.calendarTarget;
}

/** `principal`'s calendar provider for `route`: the token is always the
 *  CREDENTIAL subject's (getAccessToken caches it under
 *  accessCacheKey(credentialSubject), §4.12 invariant 1); the calendar is the
 *  principal's own ("primary" / /me) or, delegated, the principal's calendar
 *  addressed explicitly (Google calendarId = target, Graph /users/{oid} from
 *  the anchor, else /users/{target}) with `delegated` set to the pair, so an
 *  access failure throws a CalendarAccessDeniedError stamped with
 *  { principal, delegate } (delegations/access-denied.ts
 *  handleDelegatedDenial re-verifies exactly that pair). An own route's
 *  provider never throws one. */
function calendarForRoute(env: Env, principal: string, route: CredentialRoute, getToken: TokenGetter): CalendarProvider {
  const deploymentId = deploymentIdFromEnv(env);
  if (route.kind === "delegated") {
    const delegated = { principal, delegate: route.credentialSubject };
    if (route.provider === "microsoft") {
      return new MicrosoftCalendarProvider({
        getAccessToken: getToken, deploymentId,
        userPath: `/users/${encodeURIComponent(graphUserId(route))}`, delegated,
      });
    }
    return new GoogleCalendarProvider({ calendarId: route.calendarTarget, getAccessToken: getToken, deploymentId, delegated });
  }
  if (route.provider === "microsoft") {
    return new MicrosoftCalendarProvider({ getAccessToken: getToken, deploymentId });
  }
  return new GoogleCalendarProvider({ calendarId: "primary", getAccessToken: getToken, deploymentId });
}

function tokenGetter(env: Env, idp: IdentityProvider, credentialSubject: string): TokenGetter {
  return async (opts) => getAccessToken(env, idp, credentialSubject, opts);
}

/** The principal's calendar, through its credential route (own grant, else,
 *  under DELEGATION_ENABLED, an active usable delegate's). Takes the
 *  PRINCIPAL; never pass a delegate here to reach someone else's calendar.
 *  `opts.actor` (SR-51): a request made under act-as is carried by the
 *  actor's own pair only (calendarTransport), never the principal's grant or
 *  another delegate's. */
export async function defaultCalendarProvider(
  env: Env, subject: string, providerArg?: ProviderName, opts?: ActAsOpts,
): Promise<CalendarProvider> {
  const { route, getToken } = await calendarTransport(env, subject, providerArg, opts);
  return calendarForRoute(env, subject, route, getToken);
}

/** `principal`'s calendar for a route the caller already resolved for them
 *  (the push-channel path resolves it once and arms through exactly that
 *  credential): nothing is read. Same build as defaultCalendarProvider after
 *  its route lookup. */
export function calendarProviderForRoute(env: Env, principal: string, route: CredentialRoute): CalendarProvider {
  const idp = defaultIdentityProvider(env, route.provider);
  return calendarForRoute(env, principal, route, tokenGetter(env, idp, route.credentialSubject));
}

/**
 * The principal's calendar through ONE named credential, whatever the current
 * route says (§4.3). Only for places that must use one specific credential
 * (invariant 6). Call sites today: webhooks/principal-subscription.ts, which
 * arms a channel through the exact credential its route just resolved (so
 * the row records the credential that armed it) and stops a prior channel
 * through the credential that armed it; and admin/stop-channel-route.ts,
 * which stops a channel with its row's credential_subject; and
 * delegations/channel-release.ts, which stops a channel a delegate armed when
 * that delegate stops being a route (access_lost, offboard). Every other
 * caller uses defaultCalendarProvider; test/index-providers.test.ts
 * enumerates this function's call sites. `credentialSubject === principal` is the own
 * provider; otherwise the pair's delegation row supplies the provider and
 * target, in any status (an access_lost row still names the calendar the
 * channel was armed on) and whatever DELEGATION_ENABLED says (cleanup must
 * still reach it). No delegation row, no usable credential, or a credential
 * of another provider than the row -> IdentityCredentialMissingError, thrown
 * before any token is fetched.
 */
export async function calendarProviderViaCredential(
  env: Env, principal: string, credentialSubject: string,
): Promise<CalendarProvider> {
  const route: CredentialRoute = credentialSubject === principal
    ? { kind: "own", credentialSubject: principal, provider: await storedGrantProvider(env, principal) }
    : await pinnedDelegatedRoute(env, principal, credentialSubject);
  return calendarProviderForRoute(env, principal, route);
}

/** The provider of `subject`'s stored grant, read before anything is built:
 *  missing (no row, or wiped by an admin rebind) throws
 *  IdentityCredentialMissingError. */
async function storedGrantProvider(env: Env, subject: string): Promise<ProviderName> {
  const grant = await readStoredGrant(env, subject);
  if (!grant?.hasCredential) throw new IdentityCredentialMissingError();
  return grant.provider;
}

/** The delegated route through `credential`'s grant to `principal`'s
 *  calendar, from the pair's delegation row in any status and whatever
 *  DELEGATION_ENABLED says. The delegate's grant must be held and of the
 *  row's provider (a delegate who switched IdP since discovery), so a token or
 *  refresh token never reaches the wrong IdP (credential-route
 *  delegateUsable applies the same provider check); else
 *  IdentityCredentialMissingError, before any token is fetched. */
async function pinnedDelegatedRoute(env: Env, principal: string, credential: string): Promise<DelegatedRoute> {
  const grantProvider = await storedGrantProvider(env, credential);
  const row = await getDelegation(env.DB, principal, credential);
  if (!row || row.provider !== grantProvider) throw new IdentityCredentialMissingError();
  return delegatedRoute(row);
}

/** The Gmail provider sends From the owner's current address
 *  (ownerNotificationEmail: login_email, else the subject), never a possibly
 *  reassigned subject. Resolved per send, so building a provider never
 *  touches D1. Graph sends as /me and has no From to set. */
function gmailNotificationProvider(
  env: Env, subject: string, getToken: (opts?: { forceRefresh?: boolean }) => Promise<string>,
): GmailNotificationProvider {
  return new GmailNotificationProvider({ getFrom: () => ownerNotificationEmail(env.DB, subject), getAccessToken: getToken });
}

/**
 * Mail for `principal` sent through a delegate's credential (delegated access,
 * plan internal design notes §4.7 step 2, decision 28):
 *  - the principal's mailbox when the delegate can send as it: Google only
 *    when the probed mail_route is 'principal' (a verified send-as alias of
 *    the delegate's Gmail; Gmail would rewrite any other From), Microsoft
 *    unless it is 'delegate' (POST /me/sendMail with message.from = the
 *    principal; a 403 ErrorSendAsDenied / 404 ErrorItemNotFound stamps
 *    'delegate' and the message is re-sent from the delegate's own mailbox;
 *    a success stamps 'principal');
 *  - otherwise the delegate's own mailbox, From their current address;
 *  - always one footer line "Sent by Optical for <principal> via <delegate>"
 *    (both current addresses), right whichever address the provider shows;
 *  - capped on the DELEGATE, with the principal's addresses and the
 *    delegate's exempt (mail/outbound-cap.ts).
 * Per provider instance (one request or cron pass), at its first send: the
 * pair's row is read once (mail_route and access_role together) and each
 * party's current address once; a failed read is retried at the next send.
 * So a change to access_role or mail_route made meanwhile is seen at the next
 * request or cron pass, never later: staleness bounded to one instance's life,
 * well inside decision 37's "within a day" re-verify.
 * Log line `delegation_mail_route {route, reason, status}`: no address.
 */
function delegatedMail(env: Env, principal: string, route: DelegatedRoute, getToken: TokenGetter): NotificationProvider {
  const { credentialSubject: delegate, calendarTarget: target } = route;
  const pair = once(() => getDelegation(env.DB, principal, delegate));
  const addresses = new Map<string, () => Promise<string>>();
  const address = (s: string) => {
    if (!addresses.has(s)) addresses.set(s, once(() => ownerNotificationEmail(env.DB, s)));
    return addresses.get(s)!();
  };
  let mailRouteRead: DelegationMailRoute | null | undefined;
  const mailRoute = async () => {
    if (mailRouteRead === undefined) mailRouteRead = (await pair())?.mail_route ?? null;
    return mailRouteRead;
  };
  const stamp = async (next: DelegationMailRoute, reason: string, status?: number) => {
    if (mailRouteRead === next) return;
    mailRouteRead = next;
    await setMailRoute(env.DB, principal, delegate, next);
    console.log("delegation_mail_route", { route: next, reason, ...(status !== undefined ? { status } : {}) });
  };
  const footer = async () => {
    const [p, d] = await Promise.all([address(principal), address(delegate)]);
    return delegationSentViaFooter({ principal: p, delegate: d });
  };
  const seesPrivate = async () => hasPrivateAccess((await pair())?.access_role);
  const identity = delegatedCapIdentity(env, principal, delegate, target, address);
  if (route.provider === "microsoft") {
    return withOutboundMailCap(env, identity, withDelegatePrivacy(seesPrivate, new MicrosoftGraphNotificationProvider({
      getAccessToken: getToken,
      footer,
      from: async () => ((await mailRoute()) === "delegate" ? null : target),
      onSendAsDenied: (e) => stamp("delegate", "send_as_denied", e.status),
      onSendAsAccepted: () => stamp("principal", "send_as_ok"),
    })));
  }
  return withOutboundMailCap(env, identity, withDelegatePrivacy(seesPrivate, new GmailNotificationProvider({
    getAccessToken: getToken,
    footer,
    getFrom: async () => ((await mailRoute()) === "principal" ? target : address(delegate)),
  })));
}

/** A memoised read: the first call's promise is shared; a rejection is not
 *  kept, so the next call reads again. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    if (!p) {
      const attempt = read();
      p = attempt;
      attempt.catch(() => { if (p === attempt) p = undefined; });
    }
    return p;
  };
}

/** Decision 37: replan mail sent through a delegate's mailbox (its Sent
 *  Items keep a copy) shows the principal's private events only when the
 *  principal's sharing gives that delegate private-event access (the pair's
 *  stored role, hasPrivateAccess); otherwise redactPrivate turns them into
 *  "Busy". Mutates and returns `provider`, like withOutboundMailCap. Poll
 *  mail carries no calendar titles. */
function withDelegatePrivacy<T extends NotificationProvider>(seesPrivate: () => Promise<boolean>, provider: T): T {
  const send = provider.sendReplanNotification.bind(provider);
  provider.sendReplanNotification = async (to: string, model: ReplanEmailModel, opts: RenderOpts): Promise<void> => {
    const shown = (await seesPrivate()) ? model : (redactPrivate(model) as ReplanEmailModel);
    await send(to, shown, opts);
  };
  return provider;
}

/** The notification provider for `route` (O9.8: every production one is
 *  capped per subject per UTC day, mail/outbound-cap.ts; this is the only
 *  place a user-mailbox provider is constructed). Own: today's, the
 *  principal's mailbox capped on the principal. Delegated: delegatedMail. */
function notificationForRoute(env: Env, principal: string, route: CredentialRoute, getToken: TokenGetter): NotificationProvider {
  if (route.kind === "delegated") return delegatedMail(env, principal, route, getToken);
  if (route.provider === "microsoft") {
    return withOutboundMailCap(env, principal, new MicrosoftGraphNotificationProvider({ getAccessToken: getToken }));
  }
  return withOutboundMailCap(env, principal, gmailNotificationProvider(env, principal, getToken));
}

/** Product mail about the principal (plan §4.7), through the same credential
 *  route as its calendar: own grant -> own mailbox (today's); else, under
 *  DELEGATION_ENABLED, the transport delegate's credential (delegatedMail);
 *  no route -> today's own provider, failing at send with
 *  IdentityCredentialMissingError (callers with a system-mail fallback use
 *  it, §4.7 step 4). Flag off this is exactly today's. */
export async function defaultNotificationProvider(
  env: Env, subject: string, providerArg?: ProviderName, opts?: ActAsOpts,
): Promise<NotificationProvider> {
  return mailFor(env, subject, await mailTransport(env, subject, providerArg, opts));
}

/**
 * The subject's OWN mailbox, off their own stored grant only, whatever the
 * credential route says (delegated access, invariant 9: the sign-in notice
 * goes from the principal's own mailbox, never through an assistant's
 * credential). Capped on the subject like any own-route mail; self-addressed
 * mail is never counted. No own grant -> IdentityCredentialMissingError,
 * before any token is fetched.
 */
export async function ownMailboxNotificationProvider(env: Env, subject: string): Promise<NotificationProvider> {
  const provider = await storedGrantProvider(env, subject);
  const idp = defaultIdentityProvider(env, provider);
  return notificationForRoute(env, subject, { kind: "own", credentialSubject: subject, provider }, tokenGetter(env, idp, subject));
}

/**
 * Mail for `principal` through ONE named delegate's credential, whatever the
 * current route says: the delegation notices' last resort (delegations/
 * notices.ts) for a principal with no grant and no system mail, which must
 * name the pair the notice is about (an access_lost row included). Same
 * sender as the delegated route (send-as when probed, footer, delegate's cap
 * with the principal exempt). No row for the pair, or a delegate grant that
 * is missing or of another provider -> IdentityCredentialMissingError, before
 * any token is fetched.
 */
export async function notificationProviderViaDelegate(
  env: Env, principal: string, delegate: string,
): Promise<NotificationProvider> {
  const route = await pinnedDelegatedRoute(env, principal, delegate);
  const idp = defaultIdentityProvider(env, route.provider);
  return delegatedMail(env, principal, route, tokenGetter(env, idp, delegate));
}

/**
 * Bundle factory used by the four call sites that previously duplicated the
 * "resolve the provider name, then build both providers" preamble
 * (cron/scheduled-entry.ts, durable-objects/resolve-coordinator.ts,
 * admin/run-cron-route.ts, handlers/replan-now.ts). Resolves the provider
 * name exactly once and builds calendar + notification off the same
 * identity provider / token getter.
 *
 * Delegated access: the calendar AND the notification provider follow the
 * credential route (calendarRoute above; mail per notificationForRoute,
 * plan §4.7), off one token getter. Under an own route (and always with DELEGATION_ENABLED off) the provider
 * name is the subject's stored one, read from the same identity_tokens row
 * the route reads; under a delegated route it is the delegation's, which the
 * route never picks for Microsoft while MS_PROVIDER_ENABLED is off.
 *
 * ALWAYS resolves the subject's stored provider via getSubjectProvider,
 * even when MS_PROVIDER_ENABLED is off. MS_PROVIDER_ENABLED is a runtime
 * kill switch over ALREADY-PROVISIONED rows, not just a new-signup gate
 * (see CLAUDE.md, M365 provider section): flipping it off must block token
 * refresh and Graph access for existing Microsoft users too. A subject
 * stored as "microsoft" must still resolve to "microsoft" so it reaches
 * defaultIdentityProvider and throws ProviderDisabledError — silently
 * falling back to "google" here would instead read that subject's live
 * Graph token out of the provider-agnostic GOOGLE_TOKEN_CACHE and hand it to
 * googleapis.com, or on a cache miss, POST their Microsoft refresh token to
 * Google's token endpoint. No caller passes an explicit provider name
 * (unlike defaultCalendarProvider/defaultNotificationProvider, which keep
 * that parameter for their own callers), so there is no legitimate way to
 * bypass this lookup — none is offered.
 *
 * `resolved`: a route the caller already resolved for `subject` through
 * resolveCredentialRoute (webhooks/principal-subscription.ts principalRoute,
 * under DELEGATION_ENABLED), so one replan resolves it once (the resolve
 * coordinator, the booking-decline sweep). Never a hand-built route: the
 * stored-provider rule above holds because the route came from the stored
 * grant. A resolved route is background work and takes no actor.
 *
 * `opts.actor` (SR-51, with no `resolved`): a request under act-as; the
 * calendar is the actor's own pair and the mail the principal's own grant
 * when they hold one, else the actor's pair (they may differ, so each has its
 * own token getter).
 */
export async function defaultProviders(
  env: Env, subject: string, resolved?: CredentialRoute, opts?: ActAsOpts,
): Promise<{ calendar: CalendarProvider; notification: NotificationProvider }> {
  if (!resolved && actingFor(subject, opts?.actor) !== undefined) {
    const cal = await calendarTransport(env, subject, undefined, opts);
    const mail = await mailTransport(env, subject, undefined, opts);
    return {
      calendar: calendarForRoute(env, subject, cal.route, cal.getToken),
      notification: mailFor(env, subject, mail),
    };
  }
  const route = resolved ?? await calendarRoute(env, subject);
  const idp = defaultIdentityProvider(env, route.provider);
  const calendarToken = tokenGetter(env, idp, route.credentialSubject);
  const calendar = calendarForRoute(env, subject, route, calendarToken);
  return { calendar, notification: notificationForRoute(env, subject, route, calendarToken) };
}

/** `subject`'s provider-side sharing view through their OWN stored credential
 *  (token cached under their own key), never a credential route: the
 *  delegation verify/list, their own identity and the send-as probe
 *  (providers/delegation-provider.ts). Builds the identity provider eagerly,
 *  so a killed Microsoft (MS_PROVIDER_ENABLED) throws ProviderDisabledError
 *  here, before any read. delegations/verify-access.ts re-exports it as
 *  delegationVerifierFor (DiscoveryDeps.verifierFor's default). */
export function delegationProviderFor(env: Env, subject: string, provider: ProviderName): DelegationProvider {
  const idp = defaultIdentityProvider(env, provider);
  const getAccessToken = tokenGetter(env, idp, subject);
  if (provider === "microsoft") {
    return new MicrosoftDelegationProvider({
      getAccessToken,
      delegateAnchor: async () => {
        const row = await env.DB
          .prepare("SELECT provider_subject FROM identity_tokens WHERE account_email = ? AND provider = 'microsoft'")
          .bind(subject)
          .first<{ provider_subject: string | null }>();
        return row?.provider_subject ?? null;
      },
    });
  }
  return new GoogleDelegationProvider({ getAccessToken, fetchIdentity: (t) => idp.fetchIdentity(t) });
}
