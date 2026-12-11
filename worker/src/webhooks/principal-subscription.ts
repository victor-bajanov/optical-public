import type { Env } from "../env";
import { CalendarAccessDeniedError, type CalendarProvider } from "../providers/calendar-provider";
import type { ProviderName } from "../providers/provider-name";
import { delegationEnabled, resolveCredentialRoute, type CredentialRoute } from "../auth/credential-route";
import { getSubjectProvider, IdentityCredentialMissingError, logCredentialMissingSkip } from "../auth/identity-store";
import { calendarProviderForRoute, calendarProviderViaCredential } from "../index-providers";
import { getCalendarSync, resetSyncTokenFor, PRIMARY_CALENDAR_ID } from "../db/calendar-sync";
import { ensureSubscription } from "./subscription-manager";
import { webhookCallbackUrl } from "./callback-url";

// Delegated access, push channels (plan internal design notes
// §4.6, decision 27, invariant 6): the one place that turns a principal into
// "a channel armed by the credential its route resolves to". Every caller that
// keeps a channel alive goes through here: sign-in subscribe, the renewal
// sweep's two passes, the Microsoft lifecycle re-ensure, the bootstrap of a
// never-signed-in principal and a moved calendar_target.
//  - The route is resolved ONCE and the calendar built for exactly that
//    credential (an own route: calendarProviderForRoute, nothing re-read; a
//    delegated one: calendarProviderViaCredential for the route's delegate,
//    which re-checks the delegate's grant provider against the row before
//    any token is fetched), so the credential recorded on the row is the one
//    that armed the channel. A caller that already knows the owner's
//    provider (sign-in, the renewal sweep's listings) passes it, so with
//    DELEGATION_ENABLED off nothing about the provider is read here.
//  - The callback URL follows the ROUTE's provider (a Microsoft delegate
//    reaching a principal with no grant: the Microsoft webhook), not
//    getSubjectProvider(principal), which reads "google" for a principal
//    holding no grant.
//  - A prior channel armed by another credential is stopped through that
//    credential (ensureSubscription's calendarForCredential).
//  - Under a delegated route, a CalendarAccessDeniedError goes to the one
//    handler (delegations/access-denied.ts handleDelegatedDenial): re-verified
//    before anything flips and, when the access is gone, the channel that
//    delegate armed on the principal is stopped through its credential and
//    forgotten. A subscription the provider refuses (create 400/403) is poll
//    mode: logged, not a failure; the */5 poll-mode pass
//    (cron/delegated-poll-pass.ts) then covers the principal until a later
//    pass's push succeeds.

/** Seam shape kept from the renewal / sign-in tests: the calendar for
 *  `owner` through `route` (`provider` is route.provider). */
export type PrincipalCalendarFactory = (
  owner: string, provider: ProviderName, route: CredentialRoute,
) => CalendarProvider | Promise<CalendarProvider>;
/** The owner's calendar through one named credential (stopping a channel it
 *  armed): calendarProviderViaCredential in production. */
export type ViaCredentialFactory = (owner: string, credentialSubject: string) => Promise<CalendarProvider>;

export interface PrincipalSubscriptionOptions {
  /** The owner's provider when the caller already knows it (sign-in, the
   *  renewal sweep's listings). Used
   *  only under an own route, exactly as defaultCalendarProvider's argument. */
  provider?: ProviderName;
  now?: Date;
  force?: boolean;
  rotate?: boolean;
  makeCalendar?: PrincipalCalendarFactory;
  viaCredential?: ViaCredentialFactory;
}

export interface PrincipalSubscriptionResult {
  subscribed: boolean;
  route: CredentialRoute | null;
  /** no_route: DELEGATION_ENABLED and neither an own grant nor a usable
   *  delegate (a delisted delegate included). poll_fallback: the provider
   *  refused the subscription for a delegated route. access_lost /
   *  access_denied: a delegated subscribe was denied; re-verified as gone, or
   *  not (the row stays active). */
  skipped?: "no_route" | "poll_fallback" | "access_lost" | "access_denied";
}

/** The principal's credential route as the calendar factories resolve it
 *  (index-providers calendarRoute): flag off, today's own route with no
 *  delegation row read; flag on, resolveCredentialRoute, with null for "no
 *  route" so the caller can skip instead of failing at the token fetch. */
export async function principalRoute(env: Env, owner: string, providerArg?: ProviderName): Promise<CredentialRoute | null> {
  if (!delegationEnabled(env)) {
    return { kind: "own", credentialSubject: owner, provider: providerArg ?? await getSubjectProvider(env, owner) };
  }
  try {
    const route = await resolveCredentialRoute(env, owner);
    return route.kind === "own" ? { ...route, provider: providerArg ?? route.provider } : route;
  } catch (e) {
    if (e instanceof IdentityCredentialMissingError) return null;
    throw e;
  }
}

/** Graph refused to create the subscription (Microsoft's documented
 *  ".Shared scopes don't support subscriptions", should it ever enforce it),
 *  or Google refused the watch: the untyped provider error of a create. */
function refusedStatus(e: unknown): number | null {
  if (!(e instanceof Error)) return null;
  const m = /^(?:Graph subscribe failed|Google watch failed): (400|403) /.exec(e.message);
  return m ? Number(m[1]) : null;
}

function pollFallback(route: CredentialRoute, reason: string): PrincipalSubscriptionResult {
  console.info("delegation_poll_fallback", { provider: route.provider, reason });
  return { subscribed: false, route, skipped: "poll_fallback" };
}

export async function ensurePrincipalSubscription(
  env: Env, owner: string, opts: PrincipalSubscriptionOptions = {},
): Promise<PrincipalSubscriptionResult> {
  const route = await principalRoute(env, owner, opts.provider);
  if (!route) {
    logCredentialMissingSkip("subscription");
    return { subscribed: false, route: null, skipped: "no_route" };
  }
  const viaCredential: ViaCredentialFactory = opts.viaCredential ?? ((o, c) => calendarProviderViaCredential(env, o, c));
  const calendar = opts.makeCalendar
    ? await opts.makeCalendar(owner, route.provider, route)
    : route.kind === "own"
      ? calendarProviderForRoute(env, owner, route)
      : await viaCredential(owner, route.credentialSubject);
  const now = opts.now ?? new Date();
  try {
    const r = await ensureSubscription({
      db: env.DB,
      ownerSubject: owner,
      calendar,
      callbackUrl: webhookCallbackUrl(env, route.provider),
      now,
      force: opts.force,
      rotate: opts.rotate,
      credentialSubject: route.credentialSubject,
      calendarForCredential: (c) => viaCredential(owner, c),
    });
    return { subscribed: r.subscribed, route };
  } catch (e) {
    if (route.kind !== "delegated") throw e;
    // Loaded lazily: access-denied reuses discovery's markLost, and
    // discovery's default hooks are this module's, so a static import would
    // be a cycle (whose half-initialised exports vitest exposes).
    const { handleDelegatedDenial } = await import("../delegations/access-denied");
    const verdict = await handleDelegatedDenial(env, e, { now, viaCredential: (_env, o, c) => viaCredential(o, c) });
    if (verdict === "lost") return { subscribed: false, route, skipped: "access_lost" };
    // The delegate can still write the calendar, yet the subscription was
    // denied: that is the provider refusing push, so poll.
    if (verdict === "still_writable") return pollFallback(route, `http_${(e as CalendarAccessDeniedError).status}`);
    // Unverified or no row; and a stamped denial the handler did not take
    // (null only when DELEGATION_ENABLED was switched off mid-call) is still
    // a denial on a delegated route: skipped as access_denied, never a
    // renewal failure (the outcome before the one handler, simplify W3).
    if (verdict !== null || (e instanceof CalendarAccessDeniedError && e.delegation)) {
      return { subscribed: false, route, skipped: "access_denied" };
    }
    const refused = refusedStatus(e);
    if (refused !== null) return pollFallback(route, `http_${refused}`);
    throw e;
  }
}

/** Discovery's post-bootstrap hook (delegations/discover.ts DEFAULT_DEPS):
 *  a principal holding no grant was just paired, so arm their push channel
 *  through their route (the new delegate, or an older one already carrying
 *  their transport), recording that credential (invariant 6). Microsoft too:
 *  push first, poll mode only if Graph refuses (decision 27). */
export async function armBootstrappedPrincipal(
  env: Env, principal: string, _delegate: string, opts: Omit<PrincipalSubscriptionOptions, "provider"> = {},
): Promise<void> {
  const r = await ensurePrincipalSubscription(env, principal, opts);
  console.info("delegation_bootstrap_subscribe", { subscribed: r.subscribed, ...(r.skipped ? { skipped: r.skipped } : {}) });
}

/** Discovery's onCalendarTargetMoved hook: the delegation's calendar_target
 *  moved (decision 30: a renamed principal). A channel and a sync token
 *  armed by THIS delegate belong to the old address: null the token and
 *  rotate the channel (or, with none, try to arm one). Anything another
 *  credential armed is left alone. */
export async function rotateMovedTarget(
  env: Env, owner: string, delegate: string, opts: Omit<PrincipalSubscriptionOptions, "rotate" | "provider"> = {},
): Promise<PrincipalSubscriptionResult | null> {
  const row = await getCalendarSync(env.DB, owner, PRIMARY_CALENDAR_ID);
  if (!row || row.credential_subject !== delegate) return null;
  await resetSyncTokenFor(env.DB, owner, delegate);
  return ensurePrincipalSubscription(env, owner, { ...opts, rotate: true });
}
