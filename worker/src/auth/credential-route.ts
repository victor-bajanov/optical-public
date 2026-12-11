import type { Env } from "../env";
import type { ProviderName } from "../providers/provider-name";
import { coerceProvider, IdentityCredentialMissingError, readStoredGrant, type StoredGrant } from "./identity-store";
import { grantHasDelegationScopes } from "./scope-check";
import { allowListConfigured, isActiveMember, isMember } from "./membership";
import { getDelegation, type DelegationRow } from "../db/delegations";
import { requireOwner } from "../db/d1";
import { PRIMARY_CALENDAR_ID } from "../db/calendar-sync";
import { getUser } from "../db/users";
import { providerEnabled } from "../index-providers";
import { delegationEnabled } from "./delegation-flag";

// Delegated access, transport (plan internal design notes
// §4.3): whose IdP credential reaches a principal's calendar. The principal
// is today's `subject` (every per-user table stays keyed on it); the
// credential subject is whose identity_tokens grant getAccessToken refreshes
// and whose key the access-token cache uses. Nothing here copies a token or
// caches one under another subject (§4.12 invariant 1).

/** The feature flag (with its allow-list requirement) lives in
 *  delegation-flag.ts; re-exported here for existing importers. */
export { delegationEnabled };

export type CredentialRoute =
  /** The principal's own grant: Google calendarId "primary", Graph /me. */
  | { kind: "own"; credentialSubject: string; provider: ProviderName }
  /** A delegate's grant pointed at the principal's calendar: Google calendarId
   *  = calendarTarget, Graph /users/{calendarTarget}. `provider` is the
   *  delegation's (= the delegate's credential's) provider. */
  | {
    kind: "delegated"; credentialSubject: string; provider: ProviderName; calendarTarget: string;
    /** Microsoft: the principal's "tid:oid" (delegations.principal_anchor).
     *  When present the Graph path is /users/{oid}: the immutable object,
     *  never re-resolved by an address that may move (T12 review fix 6). */
    principalAnchor?: string;
  };

export type DelegatedRoute = Extract<CredentialRoute, { kind: "delegated" }>;

/** The delegated route for a delegations row. */
export function delegatedRoute(d: Pick<DelegationRow, "delegate_subject" | "provider" | "calendar_target" | "principal_anchor">): DelegatedRoute {
  return {
    kind: "delegated", credentialSubject: d.delegate_subject, provider: d.provider, calendarTarget: d.calendar_target,
    ...(d.principal_anchor ? { principalAnchor: d.principal_anchor } : {}),
  };
}

/** The principal's own stored grant, or null when there is none (no row, or a
 *  credential an admin rebind wiped). Same notion of "has a credential" as
 *  getAccessToken. */
async function ownRoute(env: Env, principal: string): Promise<CredentialRoute | null> {
  const grant = await readStoredGrant(env, principal);
  if (!grant?.hasCredential) return null;
  return { kind: "own", credentialSubject: principal, provider: grant.provider };
}

/** Why a stored grant can't carry delegated access, or null when it can, in
 *  the order the API refuses: no credential (no row, or one an admin rebind
 *  wiped), a provider this deployment has killed (MS_PROVIDER_ENABLED), the
 *  delegation scopes missing (a grant from before the flag went on needs a
 *  re-consent, §4.10). Pure: the caller read the grant. */
export function delegateGrantRefusal(
  env: Env, grant: Pick<StoredGrant, "provider" | "scopes" | "hasCredential"> | null,
): "identity_credential_missing" | "provider_unsupported" | "reconsent_required" | null {
  if (!grant || !grant.hasCredential) return "identity_credential_missing";
  if (!providerEnabled(env, grant.provider)) return "provider_unsupported";
  if (!grantHasDelegationScopes(grant.provider, grant.scopes)) return "reconsent_required";
  return null;
}

/** May `d`'s delegate carry the principal's transport right now? Its grant
 *  must exist, be of the delegation's provider (a delegate who switched
 *  provider since discovery holds a credential that can't reach that
 *  calendar) and pass delegateGrantRefusal (credential, provider not killed,
 *  delegation scopes); the delegate must have an active users row and be a
 *  member under the allow-list. A Microsoft row with the kill switch off
 *  reads nothing. Re-read on every call: nothing about a delegate's
 *  eligibility is cached. `quiet`: membership without isActiveMember's
 *  per-call delisted_skip line, for a caller that runs every few minutes and
 *  logs one summary instead (the five-minute poll-mode pass). */
export async function delegateUsable(
  env: Env, d: Pick<DelegationRow, "delegate_subject" | "provider">, quiet = false,
): Promise<boolean> {
  if (!providerEnabled(env, d.provider)) return false;
  const grant = await readStoredGrant(env, d.delegate_subject);
  if (!grantCarries(env, d, grant)) return false;
  if ((await getUser(env.DB, d.delegate_subject))?.is_active !== 1) return false;
  return memberForTransport(env, d.delegate_subject, quiet);
}

/** delegateUsable's grant checks, on a grant already read. */
function grantCarries(
  env: Env, d: Pick<DelegationRow, "provider">, grant: Pick<StoredGrant, "provider" | "scopes" | "hasCredential"> | null,
): boolean {
  if (!providerEnabled(env, d.provider)) return false;
  return !!grant && grant.provider === d.provider && delegateGrantRefusal(env, grant) === null;
}

/** delegateUsable's last check: a member under the allow-list (logging
 *  delisted_skip {path: "delegated_transport"} unless quiet). */
async function memberForTransport(env: Env, delegate: string, quiet: boolean): Promise<boolean> {
  if (quiet) return !allowListConfigured(env) || isMember(delegate, env);
  return isActiveMember(env, delegate, "delegated_transport");
}

/** One candidate for resolveCredentialRoute: an active delegation of the
 *  principal joined to its delegate's stored grant and users row, and
 *  whether that delegate armed the principal's push channel
 *  (calendar_sync.credential_subject, migration 0049). */
interface CandidateRow {
  delegate_subject: string;
  provider: ProviderName;
  calendar_target: string;
  principal_anchor: string | null;
  grant_held: number;
  grant_provider: string | null;
  grant_scopes: string | null;
  grant_cred: number | null;
  delegate_active: number | null;
  on_channel: number;
}

// listForPrincipal's order (created_at is never rewritten, then delegate
// subject), so the route never flaps.
const CANDIDATES_SQL = `
  SELECT d.delegate_subject, d.provider, d.calendar_target, d.principal_anchor,
         (it.account_email IS NOT NULL) AS grant_held, it.provider AS grant_provider, it.scopes AS grant_scopes,
         (length(it.refresh_token_encrypted) > 0) AS grant_cred,
         u.is_active AS delegate_active,
         (cs.owner_subject IS NOT NULL) AS on_channel
    FROM delegations d
    LEFT JOIN identity_tokens it ON it.account_email = d.delegate_subject
    LEFT JOIN users u ON u.subject = d.delegate_subject
    LEFT JOIN calendar_sync cs
      ON cs.owner_subject = d.owner_subject AND cs.calendar_id = ?2
     AND cs.credential_subject = d.delegate_subject AND cs.credential_subject <> d.owner_subject
   WHERE d.owner_subject = ?1 AND d.status = 'active'
   ORDER BY d.created_at, d.delegate_subject`;

function candidateGrant(r: CandidateRow): Pick<StoredGrant, "provider" | "scopes" | "hasCredential"> | null {
  return r.grant_held === 1
    ? { provider: coerceProvider(r.grant_provider), scopes: r.grant_scopes, hasCredential: r.grant_cred === 1 }
    : null;
}

/**
 * Resolve the transport credential for `principal` (§4.3, scenario I):
 *  1. the principal's own grant -> own;
 *  2. only when DELEGATION_ENABLED is exactly "true": an active delegation
 *     whose delegate is usable (see delegateUsable) -> delegated, preferring
 *     the delegate already on calendar_sync.credential_subject, then the
 *     oldest delegation (listForPrincipal's order: created_at, which is never
 *     rewritten, then delegate subject), so the route never flaps. The
 *     candidates, their grants and users rows and the channel holder are one
 *     read (CANDIDATES_SQL); membership is decided here, per candidate in
 *     that order;
 *  3. otherwise IdentityCredentialMissingError (today's skip / 409).
 * Flag off, step 2 is never reached and no delegation or channel row is read:
 * the kill switch. `quiet` drops the per-delegate delisted_skip line (the
 * caller logs a summary).
 *
 * `actor` (SR-51): a request made under act-as by `actor` for `principal`
 * (actor !== principal) is carried by the ACTOR's own pair only
 * (resolveActorRoute): neither the principal's grant nor any other delegate's
 * credential is consulted. This is the one place request-time routing
 * enforces "never another delegate's credential"; steps 1-3 above (no actor)
 * are the background route (crons, webhooks, public pages), the only path
 * that may pick a different delegate.
 */
export async function resolveCredentialRoute(
  env: Env, principal: string, opts: { quiet?: boolean; actor?: string } = {},
): Promise<CredentialRoute> {
  const actor = actingFor(principal, opts.actor);
  if (actor !== undefined) return resolveActorRoute(env, principal, actor, opts.quiet === true);
  const own = await ownRoute(env, principal);
  if (own) return own;
  if (!delegationEnabled(env)) throw new IdentityCredentialMissingError();
  const rs = await env.DB.prepare(CANDIDATES_SQL).bind(requireOwner(principal), PRIMARY_CALENDAR_ID).all<CandidateRow>();
  const active = rs.results;
  const ordered = [...active.filter((r) => r.on_channel === 1), ...active.filter((r) => r.on_channel !== 1)];
  for (const r of ordered) {
    if (!grantCarries(env, r, candidateGrant(r)) || r.delegate_active !== 1) continue;
    if (await memberForTransport(env, r.delegate_subject, opts.quiet === true)) return delegatedRoute(r);
  }
  throw new IdentityCredentialMissingError();
}

/** SR-51: the act-as actor of a request for `principal`, or undefined when
 *  there is none (absent, or the principal acting for themselves). */
export function actingFor(principal: string, actor: string | undefined): string | undefined {
  return actor !== undefined && actor !== principal ? actor : undefined;
}

/**
 * SR-51 (plan internal design notes §4): the route of a
 * request `actor` makes for `principal` under act-as: the actor's own pair
 * (Google calendarId = target, Graph /users/{oid}), read by pair, so no other
 * delegate's row is ever read. The pair must be active and its delegate
 * usable (delegateUsable: credential of the pair's provider with the
 * delegation scopes, active users row, member); otherwise, and always with
 * DELEGATION_ENABLED off (unreachable through the act-as gate; fail closed
 * anyway), IdentityCredentialMissingError. Never falls back to the
 * principal's grant or another delegate.
 */
export async function resolveActorRoute(
  env: Env, principal: string, actor: string, quiet = false,
): Promise<DelegatedRoute> {
  if (!delegationEnabled(env)) throw new IdentityCredentialMissingError();
  const row = await getDelegation(env.DB, principal, actor);
  if (!row || row.status !== "active" || !(await delegateUsable(env, row, quiet))) {
    throw new IdentityCredentialMissingError();
  }
  return delegatedRoute(row);
}

/**
 * SR-51, the mail edge case: product mail for `principal` sent under act-as
 * by `actor`. The principal's own grant when they hold one (their own
 * mailbox: Gmail has no act-as and Exchange's send-as is per mailbox, so the
 * actor's credential can't send as them in general); else the actor's own
 * pair (resolveActorRoute: From the principal only on a probed send-as
 * route, else from the actor with the "via" footer, capped on the actor).
 * Never another delegate's credential.
 */
export async function resolveActorMailRoute(env: Env, principal: string, actor: string): Promise<CredentialRoute> {
  return (await ownRoute(env, principal)) ?? resolveActorRoute(env, principal, actor);
}
