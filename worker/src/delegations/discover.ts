import type { Env } from "../env";
import type { ProviderName } from "../providers/provider-name";
import { delegateGrantRefusal, delegationEnabled } from "../auth/credential-route";
import { allowListConfigured, isMember } from "../auth/membership";
import { hashToken } from "../auth/tokens";
import { hashingKey } from "../auth/crypto-keys";
import { canonicalIanaZone, getUser } from "../db/users";
import { writeAudit } from "../db/audit";
import { ownerNotificationEmail } from "../db/owner-email";
import {
  getDelegation,
  listForDelegate,
  refreshExisting,
  setStatus,
  upsertDiscoveredOutcome,
  upsertDiscoveredStatements,
  type DelegationAccessRole,
  type DelegationRow,
  type UpsertDiscoveredOutcome,
} from "../db/delegations";
import {
  delegationVerifierFor,
  DelegationScopeMissingError,
  DelegationVerifyError,
  isRefusedCalendarId,
  isWritableRole,
  ProviderUnsupportedError,
  type DelegationVerifier,
  type DirectoryPrincipal,
} from "./verify-access";
import { ANCHORING_PROVIDERS_SQL, providerTraits } from "../providers/provider-traits";
import { sendDelegationNotice, type DelegationNotice } from "./notices";
import {
  hasRefreshCredential, IdentityCredentialMissingError, readStoredGrant, type StoredGrant,
} from "../auth/identity-store";
import { delegationProviderFor } from "../index-providers";
import type { PrincipalIdentity, PrivateAccessVerdict } from "../providers/delegation-provider";
import { settleAccessRole } from "./access-role";
import { armBootstrappedPrincipal, rotateMovedTarget } from "../webhooks/principal-subscription";
import { reverifyVerdict } from "./reverify-verdict";
import { VERIFIED_MAX_AGE_MS, verifiedWithin } from "./verified-recently";
import { normaliseAddress } from "../util/address";
import { log } from "../util/json-log";

// Delegated access, discovery (plan internal design notes
// §4.5): the provider's calendar sharing IS the delegation (decision 1).
// Optical writes a delegations row only from a reading taken with the
// delegate's own token (invariant 8):
//  - discoverPair: one (principal, delegate) pair, for the act-as header's
//    miss path (card T4 calls it on no row or an access_lost row). The ONLY
//    path that creates a pair (decision 31). Throttled per pair so a flapping
//    agent can't turn the header into a provider-request amplifier. A header
//    naming a renamed principal's current sign-in address acts for that
//    account (decision 30); one naming its OLD address is refused, even
//    with an active row (decision 32); a deactivated principal is never
//    re-enrolled (decision 29).
//  - refreshListing: the delegate's calendar list (listActAs, and once per
//    delegate sign-in) updates the delegate's EXISTING rows only (status,
//    access_role, verified_at). A row whose calendar is no longer listed is
//    re-verified on its own before it flips to access_lost.
// Every role written (bootstrap, targeted verify, listing, re-verify) is
// settled first (delegations/access-role.ts settleAccessRole, decision 37).
// The first discovery of a pair bootstraps it in ONE D1 batch: the
// principal's users row (decision 8: no identity_tokens row), the delegation
// row, and the act_as_discovered audit (invariant 11). Then the principal is
// told (invariant 9) and, for a principal with no grant of their own, the
// post-bootstrap hook runs (card T5: webhooks/principal-subscription.ts arms
// the push channel there with the route's credential). A row whose
// calendar_target the explicit flow moves runs onCalendarTargetMoved (card
// T5 rotates a channel that delegate armed on the old address).
// Microsoft (card T12): a principal is identified by the immutable directory
// anchor "<tid>:<oid>" the delegate's verify reads (decision 19), never by
// `mail` alone, which a tenant admin can set (nOAuth). The pair's owner is
// the account that anchor already names (a signed-in principal's
// provider_subject, or another delegate's row), else the subject predicted
// from mail, else the UPN; a predicted subject anchored elsewhere is refused.
// The mail address and the UPN of one anchor are one identity, so a principal
// signing in under their UPN while their calendar lives at the mailbox is not
// a rename (decision 32 applies to addresses that left the anchor).
// Log lines carry outcomes and reasons, never an address.

/** At most one live verification per named address and delegate per window. */
export const ACT_AS_VERIFY_THROTTLE_MS = 60_000;
const THROTTLE_PREFIX = "act_as_verify:";

export type DiscoveryRefusalCode =
  | "feature_disabled"
  | "not_authorised_for_owner"
  | "act_as_unavailable"
  | "owner_not_member"
  | "provider_mismatch"
  | "reconsent_required"
  | "provider_unsupported"
  | "identity_credential_missing";

export interface DiscoveryRefusal {
  ok: false;
  status: 403 | 409;
  error: DiscoveryRefusalCode;
  detail?: { status: "access_lost" | "member_inactive" };
}

export type DiscoverPairResult =
  | { ok: true; row: DelegationRow; outcome: "existing" | Exclude<UpsertDiscoveredOutcome, "stale"> }
  | DiscoveryRefusal;

export interface DiscoveryDeps {
  /** The verifier for the delegate's own credential. */
  verifierFor?: (env: Env, delegate: string, provider: ProviderName) => DelegationVerifier;
  /** Sends one notice; best-effort, must not throw. */
  notify?: (env: Env, notice: DelegationNotice) => Promise<unknown>;
  /** Runs once after a pair is first bootstrapped for a principal holding no
   *  grant of their own. Card T5 arms the principal's push channel here with
   *  the delegate's credential (calendar_sync.credential_subject, invariant
   *  6). */
  onPrincipalBootstrapped?: (env: Env, principal: string, delegate: string) => Promise<void>;
  /** Runs when the explicit flow moved an existing row's calendar_target
   *  (decision 30). Card T5 rotates a channel and sync token this delegate
   *  armed on the old address. Best-effort. */
  onCalendarTargetMoved?: (env: Env, principal: string, delegate: string) => Promise<unknown>;
  /** The principal's OWN identity as their provider reports it now, read
   *  with their own stored credential (the same read sign-in uses). Null when
   *  they hold no usable credential. Before a pair for a grant-holding
   *  principal is written, it must name the calendar address and match the
   *  stored provider subject (review fix 1). */
  principalIdentity?: (env: Env, subject: string, provider: ProviderName) => Promise<PrincipalIdentity | null>;
  /** The PRINCIPAL's own sharing, read with their own stored credential: does
   *  it give one of `delegateAddresses` (normalised) private-event access
   *  (decision 37)? Only asked for a provider whose traits say
   *  principal_permissions, and only while the principal holds their own
   *  grant of it (delegations/access-role.ts settleAccessRole). */
  principalPrivateAccess?: (
    env: Env, principal: string, provider: ProviderName, delegateAddresses: readonly string[],
  ) => Promise<PrivateAccessVerdict>;
}

/** `providerSubject` null: this read cannot report it (Microsoft); the stored
 *  provider subject is then checked against the directory anchor. */
export type { PrincipalIdentity } from "../providers/delegation-provider";

/** Default principalIdentity: the principal's own provider-side identity,
 *  through their own stored credential (DelegationProvider.readOwnIdentity:
 *  Google userinfo; Microsoft GET /me/calendar's owner.address, the mailbox
 *  the principal's own token reaches, so the stored provider subject is
 *  checked against the anchor the delegate's directory read gave). No usable
 *  credential is null, as is a Microsoft 403/404 ("cannot confirm"). */
async function readPrincipalIdentity(env: Env, subject: string, provider: ProviderName): Promise<PrincipalIdentity | null> {
  const p = delegationProviderFor(env, subject, provider);
  try {
    return await p.readOwnIdentity();
  } catch (e) {
    if (e instanceof IdentityCredentialMissingError) return null;
    throw e;
  }
}

const DEFAULT_DEPS: Required<DiscoveryDeps> = {
  verifierFor: delegationVerifierFor,
  principalPrivateAccess: (env, principal, provider, addresses) =>
    delegationProviderFor(env, principal, provider).readDelegatePrivateAccess(addresses),
  notify: (env, n) => sendDelegationNotice(env, n),
  onPrincipalBootstrapped: armBootstrappedPrincipal,
  onCalendarTargetMoved: rotateMovedTarget,
  principalIdentity: readPrincipalIdentity,
};

// Test seam (same idiom as sign-in-subscribe's): handler and sign-in tests
// swap the provider-facing pieces without a network.
let injected: DiscoveryDeps | null = null;
export function __setDiscoveryDepsForTests(deps: DiscoveryDeps | null): void {
  injected = deps;
}

/** Discovery's deps: the defaults, then the test seam, then `deps`. Also for
 *  callers outside discovery that re-verify a pair after a provider access
 *  failure (delegations/access-denied.ts handleDelegatedDenial; card T8's
 *  daily maintenance), with
 *  markLost. */
export function discoveryDeps(deps?: DiscoveryDeps): Required<DiscoveryDeps> {
  return { ...DEFAULT_DEPS, ...(injected ?? {}), ...(deps ?? {}) };
}

function refuse(status: 403 | 409, error: DiscoveryRefusalCode, detail?: DiscoveryRefusal["detail"]): DiscoveryRefusal {
  return detail ? { ok: false, status, error, detail } : { ok: false, status, error };
}

/** Can `delegate` run discovery at all? Their own credential, of a provider
 *  this deployment runs (MS_PROVIDER_ENABLED is the Microsoft kill switch:
 *  409 provider_unsupported, as for the credential route), carrying the
 *  delegation scopes (§4.10: a grant from before the flag went on needs a
 *  re-consent). */
async function delegateReadiness(env: Env, delegate: string): Promise<StoredGrant | DiscoveryRefusal> {
  const grant = await readStoredGrant(env, delegate);
  const refusal = delegateGrantRefusal(env, grant);
  if (refusal) return refuse(refusal === "reconsent_required" ? 403 : 409, refusal);
  return grant!;
}

/** True when `address` is the actor themself: their subject or their
 *  current sign-in address (ownerNotificationEmail), compared normalised.
 *  Nobody can be their own principal, under either address. */
export async function isActorAddress(db: D1Database, actor: string, address: string): Promise<boolean> {
  const a = normaliseAddress(address);
  if (a === normaliseAddress(actor)) return true;
  return a === normaliseAddress(await ownerNotificationEmail(db, actor));
}

type PrincipalRefusal = "owner_not_member" | "provider_mismatch";

/** May Optical act for this principal (the resolved subject, never the
 *  address the header named) through a delegate?
 *  - allow-list set and the principal unlisted, or their users row
 *    deactivated (offboarded) -> owner_not_member: discovery never
 *    revives an account (decisions 17, 29);
 *  - a grant on the other provider, or any delegation row (of any delegate)
 *    reaching them through the other provider -> provider_mismatch (one
 *    account, one provider; review fix 2, both directions). */
async function principalRefusal(env: Env, principal: string, provider: ProviderName): Promise<PrincipalRefusal | null> {
  if (allowListConfigured(env) && !(await isMember(principal, env))) return "owner_not_member";
  const user = await getUser(env.DB, principal);
  if (user && user.is_active !== 1) return "owner_not_member";
  const theirs = await readStoredGrant(env, principal);
  if (theirs && theirs.provider !== provider) return "provider_mismatch";
  const otherRow = await env.DB
    .prepare("SELECT 1 FROM delegations WHERE owner_subject = ? AND provider <> ? LIMIT 1")
    .bind(principal, provider)
    .first();
  if (otherRow) return "provider_mismatch";
  return null;
}

/** The refusal discoverPair answers for a principalRefusal: owner_not_member
 *  is 403 act_as_unavailable {member_inactive} when the actor already has a
 *  row for that principal, else 403 owner_not_member; provider_mismatch is
 *  409. Null: no refusal. */
export function refusalFor(r: PrincipalRefusal | null, row: DelegationRow | null): DiscoveryRefusal | null {
  if (r === "owner_not_member") {
    return row ? refuse(403, "act_as_unavailable", { status: "member_inactive" }) : refuse(403, "owner_not_member");
  }
  if (r === "provider_mismatch") return refuse(409, "provider_mismatch");
  return null;
}

/** Does `actor` hold a row for an owner other than `owner` that the
 *  (normalised) `address` names, as its owner subject or calendar target?
 *  Then the address is ambiguous for this actor: refused, never guessed. */
export async function hasConflictingRow(env: Env, actor: string, address: string, owner: string): Promise<boolean> {
  return !!(await env.DB
    .prepare(
      `SELECT 1 FROM delegations
        WHERE delegate_subject = ? AND (owner_subject = ? OR lower(trim(calendar_target)) = ?) AND owner_subject <> ? LIMIT 1`,
    )
    .bind(actor, address, address, owner)
    .first());
}

type Resolved =
  | { ok: true; principal: string; viaLogin: boolean }
  | { ok: false; reason: "ambiguous_account" | "unconfirmed_account" };

/** Which account does the calendar address `address` (normalised) name for
 *  `actor` (decision 30)? Identity stays anchored on the subject; the address
 *  is only how the calendar is reached.
 *  - exactly one OTHER account signs in under it now (identity_tokens
 *    .login_email; a renamed principal) and the address is not itself a
 *    subject -> that account (viaLogin);
 *  - nobody else signs in under it -> the address is the subject, as before;
 *  - ambiguous_account when two accounts sign in under it (every claimant
 *    counts, live credential or not), when it is a subject AND another
 *    account's sign-in address, or when this actor already has a row naming
 *    it (as owner_subject or calendar_target) under a different subject.
 *    Refused, never guessed;
 *  - unconfirmed_account when the one claimant has no provider subject or no
 *    live credential (an admin rebind wipes both): its login_email is stale
 *    and nothing can confirm it still holds the address;
 *  - Microsoft: an address nobody is or signs in under that is the
 *    calendar_target of exactly one of this actor's anchored Microsoft rows
 *    -> that row's owner (a principal keyed on their UPN, named by their
 *    mailbox). */
async function resolvePrincipal(env: Env, actor: string, address: string): Promise<Resolved> {
  const claims = await env.DB
    .prepare("SELECT account_email FROM identity_tokens WHERE lower(trim(login_email)) = ? AND account_email <> ? LIMIT 2")
    .bind(address, address)
    .all<{ account_email: string }>();
  const ambiguous = { ok: false, reason: "ambiguous_account" } as const;
  if (claims.results.length > 1) return ambiguous;
  const renamed = claims.results[0]?.account_email ?? null;
  if (renamed && (await subjectExists(env, address))) return ambiguous;
  let principal = renamed ?? address;
  // Microsoft (carry-forward 3): an address no account is or signs in under,
  // that is the calendar_target of exactly one of this actor's ANCHORED
  // Microsoft rows, names that row's owner (their mailbox beside the UPN they
  // are keyed on). The live verify still binds by the anchor before anything
  // is written.
  if (!renamed && !(await subjectExists(env, address))) {
    const anchored = await env.DB
      .prepare(
        `SELECT owner_subject FROM delegations
          WHERE delegate_subject = ? AND provider IN (${ANCHORING_PROVIDERS_SQL}) AND principal_anchor IS NOT NULL
            AND lower(trim(calendar_target)) = ? LIMIT 2`,
      )
      .bind(actor, address)
      .all<{ owner_subject: string }>();
    if (anchored.results.length === 1) principal = anchored.results[0]!.owner_subject;
  }
  if (await hasConflictingRow(env, actor, address, principal)) return ambiguous;
  if (renamed) {
    const grant = await readStoredGrant(env, renamed);
    if (!grant?.providerSubject || !grant.hasCredential) return { ok: false, reason: "unconfirmed_account" };
  }
  return { ok: true, principal, viaLogin: !!renamed };
}

/** Microsoft (carry-forward 3): is `address` the calendar_target of a
 *  Microsoft row for `owner` anchored on the owner's OWN stored provider
 *  subject? Then it is that person's mailbox as of the row's last verify,
 *  whatever their sign-in address (often the UPN) says. */
async function isAnchoredMailbox(env: Env, owner: string, grant: StoredGrant | null, address: string): Promise<boolean> {
  if (!grant || !providerTraits(grant.provider).anchorsPrincipals || !grant.providerSubject) return false;
  return !!(await env.DB
    .prepare(
      `SELECT 1 FROM delegations
        WHERE owner_subject = ? AND provider = ? AND principal_anchor = ? AND lower(trim(calendar_target)) = ? LIMIT 1`,
    )
    .bind(owner, grant.provider, grant.providerSubject, address)
    .first());
}

/** A row whose anchor is its owner's own stored provider subject: its
 *  calendar_target is that person's mailbox, not an old address. */
function rowAnchoredOnOwner(row: DelegationRow, grant: StoredGrant | null): boolean {
  return providerTraits(row.provider).anchorsPrincipals && !!row.principal_anchor && grant?.provider === row.provider
    && row.principal_anchor === grant.providerSubject;
}

/** May a row be served from D1 for this principal's grant (review fix 4)?
 *  No grant: yes. Otherwise the row's provider must be the grant's, and a
 *  Microsoft row must be anchored on the grant's provider subject: a row
 *  anchored on another object (a mailbox since reassigned) is decided by
 *  the live verify. Mirrors the act-as fast path. */
function rowAgreesWithGrant(row: DelegationRow, grant: StoredGrant | null): boolean {
  if (!grant) return true;
  if (grant.provider !== row.provider) return false;
  return !providerTraits(row.provider).anchorsPrincipals
    || (!!row.principal_anchor && row.principal_anchor === grant.providerSubject);
}

/** A subject that now signs in under a different address (its stored
 *  login_email is set and, normalised, differs from it): the header named
 *  their OLD address, and the calendar lives under the new one. Refused
 *  everywhere (decision 32): no pair is created from it, no row is pulled
 *  back through it and no active row is served by it (it may name someone
 *  else by now). login_email NULL or equal to the subject is not a rename,
 *  nor is a Microsoft subject that is its own anchored mailbox (mail and UPN
 *  of one anchor, carry-forward 3). */
async function isRenamedSubject(env: Env, subject: string): Promise<boolean> {
  const grant = await readStoredGrant(env, subject);
  const login = normaliseAddress(grant?.loginEmail ?? "");
  if (!login || login === subject) return false;
  return !(await isAnchoredMailbox(env, subject, grant, subject));
}

/** True when the row's calendar_target is not the address its principal now
 *  signs in under (their stored login_email is set and, normalised, differs):
 *  the row points at an OLD address (decision 32). A principal with no
 *  login_email (never signed in, or a pre-0046 grant) is not renamed, nor is
 *  a Microsoft row anchored on its owner (their mailbox; carry-forward 3).
 *  Exported for card T8's daily maintenance, which must apply the same rule
 *  before re-verifying a row. */
export async function onOldAddress(env: Env, row: DelegationRow): Promise<boolean> {
  const grant = await readStoredGrant(env, row.owner_subject);
  const login = normaliseAddress(grant?.loginEmail ?? "");
  if (!login || login === normaliseAddress(row.calendar_target)) return false;
  return !rowAnchoredOnOwner(row, grant);
}

/** Is `subject` an account Optical knows (a users row or a credential row)? */
async function subjectExists(env: Env, subject: string): Promise<boolean> {
  return !!(await env.DB
    .prepare("SELECT 1 FROM users WHERE subject = ?1 UNION ALL SELECT 1 FROM identity_tokens WHERE account_email = ?1 LIMIT 1")
    .bind(subject)
    .first());
}

type AnchoredBinding =
  | { ok: true; owner: string; predictedFrom?: "mail" | "userPrincipalName" }
  | { ok: false; reason: "ambiguous_account" | "identity_mismatch" | "provider_mismatch" };

/** Which account a verified Microsoft directory object is (decision 19,
 *  carry-forward 2: bind by the immutable anchor, never by mail alone):
 *  - the one account the anchor already names: a sign-in whose
 *    provider_subject is the anchor, or the owner of any delegation row
 *    anchored on it. Two -> ambiguous_account. When it is not the account the
 *    header's address resolved to (`principal`), that address must name
 *    nobody else Optical knows (else ambiguous_account), and a renamed
 *    account's sign-in address (viaLogin) must lead to its own anchor (else
 *    identity_mismatch);
 *  - nobody yet: the subject predicted from mail, else the UPN. A header
 *    naming another known account than the prediction is ambiguous_account.
 * The chosen account must not have a row anchored on another object
 * (identity_mismatch). Its own grant must then agree: a Google grant is
 * provider_mismatch; a Microsoft grant anchored elsewhere, or a live one with
 * no provider subject to compare, is identity_mismatch (an admin-set `mail`
 * pointing at someone else's subject). A grant an admin rebind wiped (no
 * credential, no provider subject) is a never-signed-in account again.
 * `provider` is the anchoring provider the verify ran on (the actor's;
 * providerTraits anchorsPrincipals): sign-ins and grants are compared on it. */
async function bindAnchoredOwner(
  env: Env, principal: string, viaLogin: boolean, id: DirectoryPrincipal, provider: ProviderName,
): Promise<AnchoredBinding> {
  const rs = await env.DB
    .prepare(
      `SELECT account_email AS s FROM identity_tokens WHERE provider = ?2 AND provider_subject = ?1
       UNION SELECT owner_subject AS s FROM delegations WHERE principal_anchor = ?1`,
    )
    .bind(id.anchor, provider)
    .all<{ s: string }>();
  const holders = rs.results.map((r) => r.s);
  if (holders.length > 1) return { ok: false, reason: "ambiguous_account" };
  let owner: string;
  let predictedFrom: "mail" | "userPrincipalName" | undefined;
  if (holders.length === 1) {
    owner = holders[0]!;
    if (owner !== principal) {
      if (viaLogin) return { ok: false, reason: "identity_mismatch" };
      if (await subjectExists(env, principal)) return { ok: false, reason: "ambiguous_account" };
    }
  } else {
    if (viaLogin) return { ok: false, reason: "identity_mismatch" };
    owner = id.predictedSubject;
    if (owner !== principal && (await subjectExists(env, principal))) return { ok: false, reason: "ambiguous_account" };
    predictedFrom = id.predictedSubject === id.mail ? "mail" : "userPrincipalName";
  }
  // Any row already anchored on another object says this subject is someone
  // else (review fix 2): never merged by a matching address.
  const elsewhere = await env.DB
    .prepare("SELECT 1 FROM delegations WHERE owner_subject = ? AND principal_anchor IS NOT NULL AND principal_anchor <> ? LIMIT 1")
    .bind(owner, id.anchor)
    .first();
  if (elsewhere) return { ok: false, reason: "identity_mismatch" };
  const grant = await readStoredGrant(env, owner);
  if (grant) {
    if (grant.provider !== provider) return { ok: false, reason: "provider_mismatch" };
    if (grant.providerSubject ? grant.providerSubject !== id.anchor : grant.hasCredential) {
      return { ok: false, reason: "identity_mismatch" };
    }
  }
  return predictedFrom ? { ok: true, owner, predictedFrom } : { ok: true, owner };
}

function safeZone(tz: string | null): string | null {
  if (!tz) return null;
  try {
    return canonicalIanaZone(tz);
  } catch {
    return null;
  }
}

interface Found {
  owner: string;
  delegate: string;
  provider: ProviderName;
  calendarTarget: string;
  accessRole: DelegationAccessRole;
  timeZone: string | null;
  /** Microsoft: the principal's directory anchor (decision 19). */
  principalAnchor?: string | null;
}

/** The audit and log line of an access_lost row coming back: `source` names
 *  the path on the log line, `auditSource` the audit row's source ("api" on
 *  a request, "cron" from the daily maintenance). */
export async function recordReactivated(
  env: Env, owner: string, delegate: string, at: string, source: string, auditSource: "api" | "cron" = "api",
): Promise<void> {
  log("delegation_status", { from: "access_lost", to: "active", source });
  await writeAudit(env.DB, {
    subject: owner, actor: delegate, action: "act_as_reactivated", table_name: "delegations", source: auditSource,
  }, at);
}

/** Record a writable reading from the explicit flow (discoverPair; the
 *  listing never creates, decision 31). A new pair is bootstrapped in one
 *  batch: the principal's users row (created member + active with home_tz
 *  seeded from the calendar and, for a Microsoft principal, done_color_id
 *  seeded to the "Optical Done" category as a Microsoft sign-in seeds it;
 *  an existing row is left exactly as it is, so
 *  neither a deactivated account nor an existing user's effective zone
 *  changes), the delegation row (db/delegations upsertDiscoveredStatements),
 *  and the act_as_discovered audit, written only when this batch created the
 *  row (its created_at is this batch's stamp). Then the notice and the hook.
 *  `f.owner` is the resolved subject, `f.calendarTarget` the verified
 *  calendar address (decision 30: they differ for a renamed principal). The
 *  role stored is `f.accessRole` settled for that owner (settleAccessRole,
 *  decision 37). */
async function recordWritable(env: Env, f: Found, now: Date, deps: Required<DiscoveryDeps>): Promise<UpsertDiscoveredOutcome> {
  const db = env.DB;
  const accessRole = await settleAccessRole(env, { owner: f.owner, delegate: f.delegate, provider: f.provider }, f.accessRole, deps);
  const at = now.toISOString();
  const pairExists = "SELECT 1 FROM delegations WHERE owner_subject = ? AND delegate_subject = ?";
  const results = await db.batch([
    db.prepare(
      `INSERT INTO users (subject, role, is_active, created_at, home_tz, done_color_id)
       SELECT ?, 'member', 1, ?, ?, ? WHERE NOT EXISTS (${pairExists})
       ON CONFLICT(subject) DO NOTHING`,
    ).bind(
      f.owner, at, safeZone(f.timeZone), providerTraits(f.provider).seedDoneColorId, f.owner, f.delegate,
    ),
    ...upsertDiscoveredStatements(db, {
      owner: f.owner, delegate: f.delegate, provider: f.provider, calendarTarget: f.calendarTarget, accessRole,
      principalAnchor: f.principalAnchor ?? null,
    }, now, now),
    db.prepare(
      `INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at)
       SELECT ?, ?, ?, 'act_as_discovered', 'delegations', 'api', ?
        WHERE EXISTS (SELECT 1 FROM delegations WHERE owner_subject = ? AND delegate_subject = ? AND created_at = ?)`,
    ).bind(crypto.randomUUID(), f.owner, f.delegate, at, f.owner, f.delegate, at),
  ]);
  const outcome = upsertDiscoveredOutcome(results.slice(1, 4));
  log("delegation_discovered", { outcome, source: "act_as", provider: f.provider });
  if (outcome === "created") {
    await deps.notify(env, { kind: "discovered", to: "principal", principal: f.owner, delegate: f.delegate });
    if (!(await hasRefreshCredential(env, f.owner))) {
      try {
        await deps.onPrincipalBootstrapped(env, f.owner, f.delegate);
      } catch (e) {
        log("delegation_bootstrap_hook_failed", { error: e instanceof Error ? e.name : "unknown" });
      }
    }
  } else if (outcome === "reactivated") {
    await recordReactivated(env, f.owner, f.delegate, at, "act_as");
  }
  return outcome;
}

/** Flip an active row to access_lost after a failed individual re-verify:
 *  audit and tell both sides, once (the CAS makes a repeat a no-op). Also
 *  for callers outside discovery (access-denied.ts handleDelegatedDenial,
 *  the daily maintenance),
 *  with deps from discoveryDeps. */
export async function markLost(
  env: Env, row: DelegationRow, now: Date, deps: Required<DiscoveryDeps>, reason: string, opts: { notify?: boolean } = {},
): Promise<boolean> {
  if (!(await setStatus(env.DB, row.owner_subject, row.delegate_subject, "active", "access_lost", now))) return false;
  log("delegation_status", { from: "active", to: "access_lost", reason });
  await writeAudit(env.DB, {
    subject: row.owner_subject, actor: row.delegate_subject, action: "act_as_access_lost", table_name: "delegations", source: "api",
  }, now.toISOString());
  if (opts.notify === false) return true;
  for (const to of ["principal", "delegate"] as const) {
    await deps.notify(env, { kind: "access_lost", to, principal: row.owner_subject, delegate: row.delegate_subject });
  }
  return true;
}

async function throttleKey(env: Env, owner: string, delegate: string): Promise<string> {
  return THROTTLE_PREFIX + await hashToken(`act-as-verify:${owner}\n${delegate}`, hashingKey(env));
}

/** A throttle stamp that marks a verify which completed with a refusal
 *  (SR-50 review fix): the window still holds back provider calls, but a
 *  stale row is never served from it. */
const REFUSED_STAMP = "refused:";

/** Whether the pair was verified within the window, and whether that verify
 *  ended in a refusal; null when not. The stamp is the verify's start time
 *  (so a test clock works); KV's own TTL just cleans up. */
async function recentlyVerified(env: Env, key: string, now: Date): Promise<{ refused: boolean } | null> {
  const v = await env.GOOGLE_TOKEN_CACHE.get(key);
  if (!v) return null;
  const refused = v.startsWith(REFUSED_STAMP);
  const stamp = refused ? v.slice(REFUSED_STAMP.length) : v;
  return verifiedWithin(stamp, now, ACT_AS_VERIFY_THROTTLE_MS) ? { refused } : null;
}

/**
 * Targeted discovery of one pair: may `actor` act for the owner whose
 * calendar lives at `ownerAddress`? The ONLY path that creates a pair
 * (decision 31): card T4's act-as middleware calls it on a header that names
 * an owner with no row, or with an access_lost row. Order:
 *  - flag off -> 403 feature_disabled;
 *  - the actor's own address, a non-address, or a resource/group calendar id
 *    -> 403 not_authorised_for_owner, with no provider call (invariant 8);
 *  - the actor holds no credential -> 409 identity_credential_missing; a
 *    Microsoft actor where MS_PROVIDER_ENABLED is off -> 409
 *    provider_unsupported; lacks the delegation scopes -> 403
 *    reconsent_required;
 *  - which account the address names (resolvePrincipal, decision 30): the
 *    address itself, or the one account that now signs in under it (a
 *    renamed principal S; the row is then (owner S, calendar_target address)
 *    and no users row is created for the address). Ambiguous ->
 *    not_authorised_for_owner ("ambiguous_account"); S's login_email stale
 *    (no provider subject or live credential) -> "unconfirmed_account"; S is
 *    the actor -> not_authorised_for_owner ("self");
 *  - the OLD address of a subject that now signs in under another, with an
 *    active row -> "renamed_account": not_authorised_for_owner (decision 32;
 *    no provider call, nothing written). A Microsoft principal's own anchored
 *    mailbox is not an old address; for a Microsoft principal with a stored
 *    anchor any other such address goes to the live verify, which acts only
 *    while the address still names that anchor;
 *  - an active row whose calendar_target is the address (or named by its
 *    subject), or a Microsoft row anchored on the principal named by their
 *    sign-in address -> ok "existing" (no provider call), while the row was
 *    verified within VERIFIED_MAX_AGE_MS (SR-50); an older one goes to the
 *    live verify below;
 *  - the principal off the allow-list or deactivated -> 403
 *    owner_not_member (no row) or act_as_unavailable {member_inactive}
 *    (row); holding a grant on the other provider -> 409 provider_mismatch;
 *    the OLD address of a subject that now signs in under another ->
 *    "renamed_account": not_authorised_for_owner, or act_as_unavailable
 *    for an access_lost row (never pulled back through the old address);
 *  - verified within ACT_AS_VERIFY_THROTTLE_MS -> answered from the row:
 *    a stale active row named by its address is served ("existing",
 *    staleness bounded to the window), access_lost -> act_as_unavailable,
 *    else not_authorised_for_owner;
 *  - otherwise one live verify of the address with the actor's token
 *    (inserting the calendar into their list: they asked for it, scenario F).
 *    Writable for that address -> bootstrap, reactivate, or (S's active row
 *    on an old address) move calendar_target to it ("refreshed"), and ok.
 *    Not writable, or writable for another calendar ("target_mismatch";
 *    Microsoft: an address that is none of the directory object's mail, UPN
 *    or mailbox) -> act_as_unavailable {access_lost} for an access_lost row
 *    and for a stale active row named by its address (SR-50: flipped through
 *    markLost, notices as reverifyVerdict), else not_authorised_for_owner,
 *    with any row left as it was;
 *  - Microsoft: the pair's owner is the account the verified anchor names
 *    (bindAnchoredOwner), with the principal checks re-run when that is not
 *    the account the address resolved to; a new principal is keyed on mail,
 *    else the UPN, and refused when that subject is anchored elsewhere
 *    (nOAuth). The row records principal_anchor and the mailbox;
 *  - a principal holding a live credential must be confirmed by their own
 *    provider (deps.principalIdentity): email = the address and provider
 *    subject = the stored one (Microsoft: their own token's mailbox is one of
 *    the object's addresses and the stored provider subject is the anchor),
 *    else not_authorised_for_owner ("unconfirmed_account" /
 *    "identity_mismatch") with nothing written.
 * A transient provider failure throws DelegationVerifyError and releases the
 * throttle, as do a re-consent and an unsupported provider. Nothing here checks the actor's own membership: T4 does that live
 * for every request.
 */
export async function discoverPair(
  env: Env, actor: string, ownerAddress: string, now: Date = new Date(), deps?: DiscoveryDeps,
): Promise<DiscoverPairResult> {
  if (!delegationEnabled(env)) return refuse(403, "feature_disabled");
  const address = normaliseAddress(ownerAddress);
  const self = await isActorAddress(env.DB, actor, address);
  if (self || isRefusedCalendarId(address)) {
    log("verify_access_failed", { reason: self ? "self" : "refused_id" });
    return refuse(403, "not_authorised_for_owner");
  }
  const ready = await delegateReadiness(env, actor);
  if ("ok" in ready) return ready;

  const resolved = await resolvePrincipal(env, actor, address);
  if (!resolved.ok) {
    log("verify_access_failed", { reason: resolved.reason });
    return refuse(403, "not_authorised_for_owner");
  }
  const { principal, viaLogin } = resolved;
  if (viaLogin && (await isActorAddress(env.DB, actor, principal))) {
    log("verify_access_failed", { reason: "self" });
    return refuse(403, "not_authorised_for_owner");
  }
  const anchoring = providerTraits(ready.provider).anchorsPrincipals;
  const row = await getDelegation(env.DB, principal, actor);
  const pGrant = await readStoredGrant(env, principal);
  const lost = () => refuse(403, "act_as_unavailable", { status: "access_lost" });
  const miss = () => (row?.status === "access_lost" ? lost() : refuse(403, "not_authorised_for_owner"));
  // The OLD address of a subject that now signs in under another is refused
  // everywhere, an active row included (decision 32): it may name someone
  // else by now. The agent names the current address listActAs shows. For a
  // Microsoft principal with a stored anchor the live verify settles it
  // instead: the address acts only while it still names that anchor.
  const renamed = !viaLogin && (await isRenamedSubject(env, principal));
  const anchorDecides = renamed && anchoring && pGrant?.provider === ready.provider && !!pGrant.providerSubject;
  const oldAddress = renamed && !anchorDecides;
  if (oldAddress && row?.status === "active") {
    log("verify_access_failed", { reason: "renamed_account" });
    return miss();
  }
  // Membership before any row is served: an active row is never an answer
  // for a principal who is off the allow-list or deactivated (T4).
  // A grant on the other provider is refused before any row is served
  // (review fix 4).
  const refusal = refusalFor(await principalRefusal(env, principal, ready.provider), row);
  if (refusal) return refusal;
  // An active row named by its current address answers at once: its subject
  // or calendar_target (never an old address), or, for a Microsoft row
  // anchored on the principal's own provider subject, their sign-in address
  // (the UPN beside the mailbox; carry-forward 3).
  const anchoredLoginAlias = viaLogin && !!row && rowAnchoredOnOwner(row, pGrant);
  // SR-50: only while it was verified recently; an older row (the daily pass
  // missed it, or the delegate can't prove access) goes to the live verify.
  const named = row?.status === "active" && rowAgreesWithGrant(row, pGrant)
    && ((!renamed && (principal === address || normaliseAddress(row.calendar_target) === address)) || anchoredLoginAlias);
  if (named && verifiedWithin(row.verified_at, now, VERIFIED_MAX_AGE_MS)) {
    return { ok: true, row, outcome: "existing" };
  }
  // No row, or an access_lost one: an OLD address never creates a pair nor
  // pulls a row back (decision 32; the active case was refused above).
  if (oldAddress) {
    log("verify_access_failed", { reason: "renamed_account" });
    return miss();
  }

  const key = await throttleKey(env, address, actor);
  const recent = await recentlyVerified(env, key, now);
  if (recent) {
    // A stale active row named by its address is served while a verify for it
    // started under a minute ago (staleness bounded to the throttle window):
    // a concurrent burst gets no spurious refusal while one verify runs. Not
    // once that verify has completed with a refusal (the refused stamp).
    const served = !!named && !recent.refused;
    log("verify_access_throttled", { has_row: !!row, served });
    return served ? { ok: true, row: row!, outcome: "existing" } : miss();
  }
  await env.GOOGLE_TOKEN_CACHE.put(key, now.toISOString(), { expirationTtl: Math.ceil(ACT_AS_VERIFY_THROTTLE_MS / 1000) });
  // A refusal or failure that says nothing about access releases the
  // throttle, so the retry after a re-consent is not held back (code-review
  // #10).
  const release = () => env.GOOGLE_TOKEN_CACHE.delete(key);
  // A refusal reached after the access reading keeps the window but marks it
  // refused, so the stale row is not served for the rest of it (SR-50).
  const refused = async (r: DiscoveryRefusal): Promise<DiscoveryRefusal> => {
    if (named) {
      await env.GOOGLE_TOKEN_CACHE.put(key, REFUSED_STAMP + now.toISOString(), {
        expirationTtl: Math.ceil(ACT_AS_VERIFY_THROTTLE_MS / 1000),
      });
    }
    return r;
  };

  const d = discoveryDeps(deps);
  let result;
  try {
    // An existing Microsoft row is re-verified against its own anchor.
    result = await d.verifierFor(env, actor, ready.provider).verify(address, { insert: true, expectAnchor: row?.principal_anchor ?? null });
  } catch (e) {
    await release();
    if (e instanceof ProviderUnsupportedError) return refuse(409, "provider_unsupported");
    if (e instanceof DelegationScopeMissingError) return refuse(403, "reconsent_required");
    throw e;
  }
  // SR-50: an active row named by its address that was served live only
  // because it was stale (`named`) is lost when that re-verify fails, with
  // reverifyVerdict's notices (not_found / not_writable tell both sides,
  // target_mismatch nobody). Anything else (no row, an access_lost one, an
  // active row on another address this verify did not read): miss() as before.
  const flip = async (verdict: { reason: string; notify: boolean }) => {
    if (!named || row?.status !== "active") return miss();
    await markLost(env, row, now, d, verdict.reason, { notify: verdict.notify });
    return lost();
  };
  if (result.kind !== "writable") {
    log("verify_access_failed", { reason: result.kind });
    return flip({ reason: result.kind, notify: true });
  }
  // The provider must have answered for the calendar that was named: a row's
  // calendar_target is only ever the address that was verified (Google), or
  // the mailbox of the directory object the address names (Microsoft: the
  // mail, the UPN and the mailbox of one anchor are one identity).
  const dir = anchoring ? result.principal ?? null : null;
  if (anchoring ? !dir?.addresses.includes(address) : normaliseAddress(result.calendarTarget) !== address) {
    log("verify_access_failed", { reason: "target_mismatch" });
    return flip({ reason: "target_mismatch", notify: false });
  }
  // Microsoft: the pair is the account the anchor names (bindAnchoredOwner);
  // when that is not the account the address resolved to, every principal
  // check runs again against it.
  let owner = principal;
  let ownerRow = row;
  if (dir) {
    const bound = await bindAnchoredOwner(env, principal, viaLogin, dir, ready.provider);
    if (!bound.ok) {
      log("verify_access_failed", { reason: bound.reason });
      return refused(bound.reason === "provider_mismatch" ? refuse(409, "provider_mismatch") : miss());
    }
    owner = bound.owner;
    if (owner !== principal) {
      if (owner === actor || (await isActorAddress(env.DB, actor, owner))) {
        log("verify_access_failed", { reason: "self" });
        return refused(refuse(403, "not_authorised_for_owner"));
      }
      ownerRow = await getDelegation(env.DB, owner, actor);
      const r = refusalFor(await principalRefusal(env, owner, ready.provider), ownerRow);
      if (r) return refused(r);
      if (await hasConflictingRow(env, actor, address, owner)) {
        log("verify_access_failed", { reason: "ambiguous_account" });
        return refused(miss());
      }
    }
    if (bound.predictedFrom) log("subject_predicted_from", { field: bound.predictedFrom });
  }
  // A principal who holds a live grant must still BE the calendar address:
  // their own provider, read with their own credential, names the address and
  // the stored provider subject (a stale login_email, a recycled mailbox).
  // Microsoft: their own token's mailbox is one of the object's addresses,
  // and the stored provider subject is the anchor.
  const oGrant = owner === principal ? pGrant : await readStoredGrant(env, owner);
  const theirs = (viaLogin && owner === principal) || oGrant?.hasCredential === true;
  if (theirs) {
    let identity: PrincipalIdentity | null;
    try {
      identity = await d.principalIdentity(env, owner, ready.provider);
    } catch (e) {
      await release();
      if (e instanceof ProviderUnsupportedError) return refuse(409, "provider_unsupported");
      throw e instanceof DelegationVerifyError ? e : new DelegationVerifyError("identity");
    }
    // Re-read the anchor AFTER the identity call, never reuse oGrant's: an
    // admin rebind landing during the verify or identity read clears it,
    // while getAccessToken may still serve the old holder's cached access
    // token, whose identity would match the stale anchor.
    const stored = (await readStoredGrant(env, owner))?.providerSubject ?? null;
    if (!identity) {
      log("verify_access_failed", { reason: "unconfirmed_account" });
      return refused(refuse(403, "not_authorised_for_owner"));
    }
    const email = normaliseAddress(identity.email);
    const confirmed = dir
      ? dir.addresses.includes(email) && stored === dir.anchor
        && (identity.providerSubject === null || identity.providerSubject === stored)
      : email === address && !!stored && identity.providerSubject === stored;
    if (!confirmed) {
      log("verify_access_failed", { reason: "identity_mismatch" });
      return refused(refuse(403, "not_authorised_for_owner"));
    }
  }
  const outcome = await recordWritable(env, {
    owner, delegate: actor, provider: ready.provider,
    calendarTarget: result.calendarTarget, accessRole: result.accessRole, timeZone: result.timeZone,
    principalAnchor: dir?.anchor ?? null,
  }, now, d);
  if (outcome === "stale") return lost();
  const fresh = await getDelegation(env.DB, owner, actor);
  if (!fresh || fresh.status !== "active") return lost();
  if (ownerRow && normaliseAddress(ownerRow.calendar_target) !== normaliseAddress(fresh.calendar_target)) {
    try {
      await d.onCalendarTargetMoved(env, owner, actor);
    } catch (e) {
      log("delegation_target_moved_hook_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
  }
  return { ok: true, row: fresh, outcome };
}

export interface ListingRefreshResult {
  status: "refreshed" | "skipped";
  reason?: "feature_disabled" | "identity_credential_missing" | "reconsent_required" | "provider_unsupported" | "verify_failed" | "no_delegations";
  reactivated: number;
  refreshed: number;
  lost: number;
}

function emptyResult(status: ListingRefreshResult["status"], reason?: ListingRefreshResult["reason"]): ListingRefreshResult {
  return { status, ...(reason ? { reason } : {}), reactivated: 0, refreshed: 0, lost: 0 };
}

/**
 * Refresh the delegate's EXISTING rows from their own calendar list
 * (listActAs, and once per sign-in). Decision 31: it only updates rows that
 * already exist (status, access_role, verified_at), and never creates a
 * delegation row, a users row or a notice, never arms a channel and never
 * runs the bootstrap hook; a pair is created only by discoverPair. A delegate
 * with no rows costs no provider call. A listed writable calendar refreshes
 * (or reactivates) the row whose calendar_target it is; an active row whose
 * calendar is not listed is re-verified on its own, WITHOUT inserting it back
 * (the delegate may have removed it), and flips to access_lost only if that
 * fails. A row naming one of the delegate's own addresses (isActorAddress)
 * is never touched. The listing itself never inserts a calendar.
 * Best-effort for the caller: a reason comes back instead of a throw when
 * the refresh can't run.
 */
export async function refreshListing(
  env: Env, delegate: string, now: Date = new Date(), deps?: DiscoveryDeps,
): Promise<ListingRefreshResult> {
  if (!delegationEnabled(env)) return emptyResult("skipped", "feature_disabled");
  const ready = await delegateReadiness(env, delegate);
  if ("ok" in ready) return emptyResult("skipped", ready.error as ListingRefreshResult["reason"]);
  // The delegate's own addresses (isActorAddress's two), read once.
  const own = new Set([normaliseAddress(delegate), normaliseAddress(await ownerNotificationEmail(env.DB, delegate))]);
  const rows: DelegationRow[] = [];
  for (const r of await listForDelegate(env.DB, delegate)) {
    if (r.provider !== ready.provider) continue;
    if (own.has(normaliseAddress(r.owner_subject)) || own.has(normaliseAddress(r.calendar_target))) continue;
    rows.push(r);
  }
  if (rows.length === 0) return emptyResult("skipped", "no_delegations");

  const d = discoveryDeps(deps);
  // Decision 32, listing side: an ACTIVE row whose calendar_target is the
  // principal's OLD address (they now sign in under another) is not
  // refreshed but marked access_lost, with no provider call and no notice
  // (the sharing itself is not known to be gone). A principal with no grant
  // of their own would otherwise have their crons and webhooks reach that old
  // address, which may belong to someone else by now. The assistant's next
  // request naming the current address moves the row there (discoverPair).
  const seen = new Set<string>();
  let renamedLost = 0;
  for (const row of rows) {
    if (row.status !== "active" || !(await onOldAddress(env, row))) continue;
    seen.add(row.owner_subject);
    if (await markLost(env, row, now, d, "renamed_account", { notify: false })) renamedLost++;
  }

  const verifier = d.verifierFor(env, delegate, ready.provider);
  let listed;
  try {
    listed = await verifier.list();
  } catch (e) {
    const reason = e instanceof ProviderUnsupportedError ? "provider_unsupported"
      : e instanceof DelegationScopeMissingError ? "reconsent_required"
      : "verify_failed";
    if (reason === "verify_failed" && !(e instanceof DelegationVerifyError)) throw e;
    log("delegation_listing_skipped", { reason });
    return { ...emptyResult("skipped", reason), lost: renamedLost };
  }

  const out = emptyResult("refreshed");
  out.lost = renamedLost;
  // Every write of a row's role, listed or re-verified, is settled first
  // (decision 37: a Microsoft row's private half is the principal's own).
  const refresh = async (row: DelegationRow, delegateRole: DelegationAccessRole) => {
    const accessRole = await settleAccessRole(
      env, { owner: row.owner_subject, delegate, provider: ready.provider }, delegateRole, d,
    );
    const outcome = await refreshExisting(env.DB, {
      owner: row.owner_subject, delegate, provider: ready.provider, calendarTarget: row.calendar_target, accessRole,
    }, now, now);
    if (outcome === "reactivated") await recordReactivated(env, row.owner_subject, delegate, now.toISOString(), "listing");
    if (outcome) out[outcome]++;
  };
  // One targeted re-verify of a row (never inserting it back: the delegate
  // may have removed it). A Microsoft row is re-verified against its anchor,
  // so an address that now names another directory object reads not found.
  const reverify = async (row: DelegationRow) => {
    try {
      return await verifier.verify(row.calendar_target, { insert: false, expectAnchor: row.principal_anchor });
    } catch (e) {
      if (!(e instanceof DelegationVerifyError || e instanceof DelegationScopeMissingError)) throw e;
      log("delegation_reverify_skipped", { reason: e instanceof DelegationScopeMissingError ? "reconsent_required" : "verify_failed" });
      return null;
    }
  };

  const byTarget = new Map(rows.map((r) => [normaliseAddress(r.calendar_target), r]));
  for (const c of listed) {
    if (c.primary || !isWritableRole(c.accessRole)) continue;
    const row = byTarget.get(normaliseAddress(c.calendarTarget));
    if (!row || seen.has(row.owner_subject)) continue;
    // An access_lost row on a renamed principal's OLD address never comes
    // back from a listing: the address may now belong to someone else
    // (discoverPair refuses the same case). Active rows on an old address
    // were already marked access_lost above (decision 32, card T4 test 5d)
    // and are in `seen`, so they never reach this point. The test is the
    // same anchor-aware onOldAddress: a principal who never signed in (no
    // login_email; a Microsoft one keyed on the UPN whose row is on the
    // mailbox) is not renamed (code-review #1).
    if (row.status === "access_lost" && (await onOldAddress(env, row))) {
      log("delegation_listing_skip", { reason: "renamed_account" });
      continue;
    }
    seen.add(row.owner_subject);
    // A Microsoft listing entry carries no directory anchor, so it never
    // reactivates a row by itself: the row's own anchored re-verify does.
    // Writable for the row's own mailbox only: a reading for another
    // mailbox keeps it lost (code-review #1).
    if (row.status === "access_lost" && providerTraits(row.provider).anchorsPrincipals) {
      const result = await reverify(row);
      const verdict = result && reverifyVerdict(row, result);
      if (verdict?.kind === "writable") await refresh(row, verdict.accessRole);
      continue;
    }
    await refresh(row, c.accessRole);
  }

  for (const row of rows) {
    if (row.status !== "active" || seen.has(row.owner_subject)) continue;
    const result = await reverify(row);
    if (!result) continue;
    // A writable reading for another calendar is not this pair's access:
    // lost (target_mismatch), with no notices (code-review #1).
    const verdict = reverifyVerdict(row, result);
    if (verdict.kind === "writable") {
      await refresh(row, verdict.accessRole);
    } else if (await markLost(env, row, now, d, verdict.reason, { notify: verdict.notify })) {
      out.lost++;
    }
  }
  log("delegation_listing", { reactivated: out.reactivated, refreshed: out.refreshed, lost: out.lost });
  return out;
}
