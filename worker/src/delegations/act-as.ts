// worker/src/delegations/act-as.ts
// Delegated access, authorising one act-as request (plan
// internal design notes §4.4 step 4, invariant 5): may
// `actor` work on the owner whose calendar address the Optical-On-Behalf-Of
// header named? Checked live on every request, nothing cached in the bearer.
//
// The common case is ONE D1 read: the actor's users row and grant, joined to
// the actor's ACTIVE row whose calendar_target is the named address, the
// owner's users row and sign-in address, and the counts that make the address
// ambiguous. That read answers alone only when it is unambiguous: one active
// row, the address is the owner's CURRENT address (their sign-in address,
// else their subject: an old address is never served, decision 32), no other
// account signs in under or is the address, the actor holds a credential with
// the delegation scopes. A Microsoft row anchored on the owner's own provider
// subject (principal_anchor = provider_subject: card T12, carry-forward 3) is
// also reached through the owner's sign-in address, and its calendar_target
// (the mailbox) is current even when that sign-in address is the UPN: mail and
// UPN of one anchor are one identity. So is the anchored mailbox of a Microsoft
// owner who never signed in (no grant, keyed on the UPN). The fast path serves
// a row only while the actor's grant is on the row's provider and, for a
// Microsoft row, MS_PROVIDER_ENABLED is on, and only while the row was
// verified within VERIFIED_MAX_AGE_MS (SR-50: a delegate whose grant died must
// not keep acting on bytes alone). Anything else goes to discoverPair, the authoritative
// path (resolution, renamed principals, the throttled live verify, refusals),
// so the fast path can only ever say yes where discoverPair would.
import type { Env } from "../env";
import { allowListConfigured, isMember } from "../auth/membership";
import { delegateGrantRefusal } from "../auth/credential-route";
import { coerceProvider, IdentityCredentialMissingError } from "../auth/identity-store";
import { isProviderName } from "../providers/provider-name";
import { ANCHORING_PROVIDERS_SQL, providerTraits } from "../providers/provider-traits";
import { normaliseAddress as normalise } from "../util/address";
import { ownerNotificationEmail } from "../db/owner-email";
import { bumpLastSeenBestEffort, isActivityBumpDue } from "../db/users";
import { discoverPair, type DiscoveryRefusal } from "./discover";
import { DelegationVerifyError } from "./verify-access";
import { VERIFIED_MAX_AGE_MS, verifiedWithin } from "./verified-recently";
import { RefreshGrantRejectedError } from "../auth/identity-provider";

/** Does the row's stored provider bind its principals by a directory anchor
 *  (providerTraits anchorsPrincipals; Microsoft)? An unknown provider does
 *  not. */
function anchorsPrincipals(provider: string | null): boolean {
  return !!provider && isProviderName(provider) && providerTraits(provider).anchorsPrincipals;
}

export type ActAsResolution =
  /** accessRole: the pair's stored role, read with the owner (the privacy
   *  lens, delegations/private-access.ts hasPrivateAccess). */
  | { ok: true; owner: string; accessRole: string | null }
  | { ok: false; status: 403 | 409 | 503; body: { error: string; status?: string } };

const memberInactive: ActAsResolution = {
  ok: false, status: 403, body: { error: "act_as_unavailable", status: "member_inactive" },
};

interface FastRow {
  actor_active: number | null;
  actor_provider: string | null;
  actor_scopes: string | null;
  actor_cred: number | null;
  owner: string | null;
  owner_active: number | null;
  owner_last_seen: string | null;
  owner_warned: string | null;
  owner_login: string | null;
  owner_provider_subject: string | null;
  owner_provider: string | null;
  owner_grant: string | null;
  owner_cred: number | null;
  row_provider: string | null;
  row_anchor: string | null;
  row_access_role: string | null;
  row_target: string | null;
  row_verified_at: string | null;
  other_claims: number;
  other_subject: number;
  conflicting: number;
}

const FAST_SQL = `
  SELECT a.is_active AS actor_active,
         ait.provider AS actor_provider, ait.scopes AS actor_scopes,
         (length(ait.refresh_token_encrypted) > 0) AS actor_cred,
         d.owner_subject AS owner,
         pu.is_active AS owner_active, pu.last_seen AS owner_last_seen, pu.retention_warned_at AS owner_warned,
         pit.login_email AS owner_login, pit.provider_subject AS owner_provider_subject, pit.provider AS owner_provider,
         pit.account_email AS owner_grant,
         (length(pit.refresh_token_encrypted) > 0) AS owner_cred,
         d.provider AS row_provider, d.principal_anchor AS row_anchor, d.calendar_target AS row_target,
         d.access_role AS row_access_role, d.verified_at AS row_verified_at,
         (SELECT COUNT(*) FROM identity_tokens c
           WHERE lower(trim(c.login_email)) = ?2 AND c.account_email <> d.owner_subject) AS other_claims,
         (SELECT COUNT(*) FROM users u2 WHERE u2.subject = ?2 AND u2.subject <> d.owner_subject)
           + (SELECT COUNT(*) FROM identity_tokens i2 WHERE i2.account_email = ?2 AND i2.account_email <> d.owner_subject)
           AS other_subject,
         (SELECT COUNT(*) FROM delegations x
           WHERE x.delegate_subject = ?1 AND (x.owner_subject = ?2 OR lower(trim(x.calendar_target)) = ?2)
             AND x.owner_subject <> d.owner_subject) AS conflicting
    FROM (SELECT ?1 AS s) base
    LEFT JOIN users a ON a.subject = base.s
    LEFT JOIN identity_tokens ait ON ait.account_email = base.s
    LEFT JOIN delegations d
      ON d.delegate_subject = base.s AND d.status = 'active'
     AND (lower(trim(d.calendar_target)) = ?2
          OR (d.provider IN (${ANCHORING_PROVIDERS_SQL}) AND d.principal_anchor IS NOT NULL AND EXISTS (
                SELECT 1 FROM identity_tokens z
                 WHERE z.account_email = d.owner_subject AND z.provider = d.provider
                   AND z.provider_subject = d.principal_anchor AND lower(trim(z.login_email)) = ?2)))
    LEFT JOIN users pu ON pu.subject = d.owner_subject
    LEFT JOIN identity_tokens pit ON pit.account_email = d.owner_subject`;

/** May this party be acted for or act right now? An active users row, and on
 *  the allow-list where one is set (decision 17; invariant 5). The fast
 *  path's own isActiveParty: the users row is already in FAST_SQL's one read,
 *  and the act-as path logs no delisted_skip line. */
function partyActive(env: Env, subject: string, isActive: number | null): Promise<boolean> | boolean {
  if (isActive !== 1) return false;
  return allowListConfigured(env) ? isMember(subject, env) : true;
}

function fromRefusal(r: DiscoveryRefusal): ActAsResolution {
  return { ok: false, status: r.status, body: r.detail ? { error: r.error, status: r.detail.status } : { error: r.error } };
}

/**
 * Resolve the owner for an act-as request naming `address` (not the actor's
 * own address: the caller checked that). Order:
 *  - the actor inactive, or off the allow-list -> act_as_unavailable
 *    {member_inactive}, before any provider call;
 *  - the unambiguous active row (see the header) whose owner is active and a
 *    member -> ok; owner inactive or delisted -> member_inactive;
 *  - otherwise discoverPair: its refusals pass through (403/409, with
 *    {status} for act_as_unavailable); a transient provider failure is
 *    503 act_as_verify_failed (retry; the throttle was released).
 * On ok the owner's last_seen is bumped (decision 11), throttled like the
 * actor's own bump.
 */
export async function resolveActAs(env: Env, actor: string, rawAddress: string, now: Date = new Date()): Promise<ActAsResolution> {
  const address = normalise(rawAddress);
  const rs = await env.DB.prepare(FAST_SQL).bind(actor, address).all<FastRow>();
  const rows = rs.results;
  const first = rows[0];
  if (!first || !(await partyActive(env, actor, first.actor_active))) return memberInactive;

  const owner = rows.length === 1 ? first.owner : null;
  if (owner) {
    const hit = first;
    const current = normalise(hit.owner_login || owner);
    // The actor's grant must be on the row's provider, and a Microsoft row is
    // served only while the Microsoft kill switch is on (code-review #2):
    // otherwise discoverPair refuses (409 provider_unsupported).
    // (A NULL stored provider is not coerced here: that grant goes to
    // discoverPair.)
    const actorReady = !!hit.actor_provider && isProviderName(hit.actor_provider)
      && hit.actor_provider === hit.row_provider
      && delegateGrantRefusal(env, { provider: hit.actor_provider, scopes: hit.actor_scopes, hasCredential: hit.actor_cred === 1 }) === null;
    // A renamed owner (sign-in address differs from the subject) is served
    // here only while that address is still confirmable: a provider subject
    // and a live credential (an admin rebind wipes both, making login_email
    // stale). Otherwise discoverPair decides (unconfirmed_account).
    const renamed = !!hit.owner_login && normalise(hit.owner_login) !== normalise(owner);
    const loginConfirmable = !renamed || (!!hit.owner_provider_subject && hit.owner_cred === 1);
    // A row of an anchoring provider (Microsoft) anchored on the owner, whose
    // grant is on that provider: its mailbox is current too.
    const anchoring = anchorsPrincipals(hit.row_provider);
    const anchoredOnOwner = anchoring && hit.owner_provider === hit.row_provider
      && !!hit.row_anchor && hit.row_anchor === hit.owner_provider_subject;
    // A Microsoft owner who never signed in (no grant) and is keyed on the
    // UPN: the anchored row's calendar_target is their mailbox, the address
    // their mail goes to (ownerNotificationEmail; code-review #6), so naming
    // it is current too.
    const ungrantedMailbox = !hit.owner_grant && anchoring && !!hit.row_anchor
      && normalise(hit.row_target ?? "") === address;
    // The row is served only while the owner's own grant agrees with it
    // (review fix 4): no grant, or the same provider and, for Microsoft, the
    // row anchored on the grant's provider subject. Else discoverPair decides
    // (provider_mismatch, or a live verify against the anchor).
    const ownerProvider = coerceProvider(hit.owner_provider);
    const agrees = !hit.owner_grant
      || (ownerProvider === hit.row_provider && (!anchoring || anchoredOnOwner));
    const clean = agrees && (current === address || anchoredOnOwner || ungrantedMailbox)
      && hit.other_claims === 0 && hit.other_subject === 0 && hit.conflicting === 0
      && actorReady && loginConfirmable
      // SR-50: the row must have been verified recently; an older one goes
      // to discoverPair's live verify (the actor's grant is exercised).
      && verifiedWithin(hit.row_verified_at, now, VERIFIED_MAX_AGE_MS);
    if (clean) {
      if (!(await partyActive(env, owner, hit.owner_active))) return memberInactive;
      if (isActivityBumpDue(hit.owner_last_seen, hit.owner_warned, now)) {
        await bumpLastSeenBestEffort(env.DB, owner, "act_as", now);
      }
      return { ok: true, owner, accessRole: hit.row_access_role };
    }
  }

  let found;
  try {
    found = await discoverPair(env, actor, address, now);
  } catch (e) {
    if (e instanceof DelegationVerifyError) return { ok: false, status: 503, body: { error: "act_as_verify_failed" } };
    // SR-50: the live verify found the actor's grant dead (rejected and just
    // wiped, or wiped by a concurrent call): the answer the next request gets
    // from discoverPair's readiness check.
    if (e instanceof RefreshGrantRejectedError || e instanceof IdentityCredentialMissingError) {
      return { ok: false, status: 409, body: { error: "identity_credential_missing" } };
    }
    throw e;
  }
  if (!found.ok) return fromRefusal(found);
  await bumpLastSeenBestEffort(env.DB, found.row.owner_subject, "act_as", now);
  return { ok: true, owner: found.row.owner_subject, accessRole: found.row.access_role };
}

/** Does `actor` hold any delegations row as delegate (any status)? Decision
 *  25: such an actor must name the owner on every /v1 call. */
export async function actorHasDelegations(db: D1Database, actor: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM delegations WHERE delegate_subject = ? LIMIT 1").bind(actor).first());
}

/** The addresses an actor may name in Optical-On-Behalf-Of: their own, then
 *  every owner of an ACTIVE row at the owner's current address
 *  (ownerNotificationEmail: the latest sign-in address, else the subject),
 *  sorted. The body of 400 owner_required. */
export async function canActForAddresses(db: D1Database, actor: string): Promise<string[]> {
  const rs = await db.prepare(
    `SELECT COALESCE(NULLIF(it.login_email, ''), d.owner_subject) AS address
       FROM delegations d LEFT JOIN identity_tokens it ON it.account_email = d.owner_subject
      WHERE d.delegate_subject = ? AND d.status = 'active'
      ORDER BY address`,
  ).bind(actor).all<{ address: string }>();
  return [await ownerNotificationEmail(db, actor), ...rs.results.map((r) => r.address)];
}
