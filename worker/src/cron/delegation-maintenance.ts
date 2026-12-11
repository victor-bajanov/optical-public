import { probeMailRoute } from "../delegations/mail-route-probe";
import type { Env } from "../env";
import { delegateGrantRefusal, delegateUsable, delegationEnabled } from "../auth/credential-route";
import { IdentityCredentialMissingError, readStoredGrant } from "../auth/identity-store";
import { RefreshGrantRejectedError } from "../auth/identity-provider";
import { UNVERIFIED_GRACE_MS, verifiedWithin } from "../delegations/verified-recently";
import { isActiveParty } from "../auth/membership";
import { getDelegation, refreshExisting, type DelegationRow } from "../db/delegations";
import { discoveryDeps, markLost, onOldAddress, recordReactivated, type DiscoveryDeps } from "../delegations/discover";
import {
  DelegationScopeMissingError,
  DelegationVerifyError,
  ProviderUnsupportedError,
  type DelegationVerifier,
} from "../delegations/verify-access";
import { releaseChannelsArmedBy, type ReleaseViaCredential } from "../delegations/channel-release";
import { reverifyVerdict } from "../delegations/reverify-verdict";
import { settleAccessRole } from "../delegations/access-role";
import { providerTraits } from "../providers/provider-traits";
import { log } from "../util/json-log";

// Delegated access, daily maintenance (plan internal design notes
// §4.5 "Daily re-verify", §4.8, decisions 12 and 32, scenario E). Runs inside
// the 04:00 fan-out (cron/scheduled-entry.ts), DELEGATION_ENABLED only.
//  - Every delegation is re-verified with the delegate's OWN token, never
//    inserting the calendar back into their list (the delegate may have
//    removed it, scenario F). The quiet case the operational 403 never sees
//    (an un-share nobody has acted on since) flips active -> access_lost
//    through discovery's markLost (audit + both notices, once); access that
//    came back flips access_lost -> active (audited, no notice). The role
//    written is settled first (delegations/access-role.ts, decision 37): a
//    Microsoft row's write_private is re-read from the principal's own
//    sharing, with their own grant, every day.
//  - A row on a renamed principal's OLD address (decision 32; discovery's
//    anchor-aware onOldAddress: their stored login_email is set and is not
//    the row's calendar_target, and a Microsoft row is not anchored on their
//    own sign-in) is never verified: active goes access_lost
//    (renamed_account) with no provider call, access_lost stays lost.
//  - A delegate whose access is gone no longer carries the principal's
//    transport: a channel their credential armed is stopped with it and
//    forgotten (delegations/channel-release.ts), whichever path flipped the
//    row, so the next renewal or poll tick arms afresh.
//  - Each live row's mail route is re-probed through `reprobeMailRoute`
//    (default: card T7's probeMailRoute, delegations/mail-route-probe.ts;
//    a Microsoft row already on 'principal' is skipped, since its probe is a
//    real sendMail).
//  - SR-50: a delegate who can't prove access (no usable credential, no
//    delegation scopes, or a grant the provider just rejected and
//    identity-store wiped) is "credential-unverifiable". Its active row is
//    skipped until its last verification is older than UNVERIFIED_GRACE_MS
//    (48 h), then flipped access_lost (credential_unverifiable) with the
//    audit row but no notices: nobody stopped sharing. A plain verify failure
//    (5xx, network) is not this and leaves the row alone.
//  - Nothing is ever deleted and nobody is offboarded (decision 12).
// Log lines carry counts and reasons, never an address.

export interface DelegationMaintenanceDeps {
  /** The verifier and notices (discovery's, with its test seam). */
  discovery?: DiscoveryDeps;
  /** Re-probe how mail for the principal goes through this delegate's
   *  credential (plan §4.7 step 3), for a row that is active after its
   *  re-verify. Default: probeMailRoute (card T7). */
  reprobeMailRoute?: (env: Env, row: DelegationRow) => Promise<void>;
  /** Stops a channel through the credential that armed it. */
  viaCredential?: ReleaseViaCredential;
}

export interface DelegationMaintenanceResult {
  /** Rows whose state this pass read for a delegate able to verify. */
  checked: number;
  refreshed: number;
  reactivated: number;
  lost: number;
  /** Rows not decided this pass: the delegate or principal can't be used
   *  (no credential, no delegation scopes, delisted or inactive), or the
   *  verify could not run (throttled, 5xx, provider without a verify). */
  skipped: number;
  /** Rows whose processing threw unexpectedly. */
  failed: number;
  /** Channels a no-longer-routing delegate had armed, stopped and cleared. */
  released: number;
}

const ALL_ROWS =
  `SELECT owner_subject, delegate_subject, provider, calendar_target, status, access_role, mail_route, principal_anchor,
          verified_at, created_at, lost_at
     FROM delegations ORDER BY delegate_subject, owner_subject`;

type RowOutcome = "refreshed" | "reactivated" | "lost" | "unchanged" | "skipped";

/** SR-50: may this delegate's grant not prove access at all? No usable
 *  credential (none, or wiped after a rejection) or no delegation scopes. Not
 *  the Microsoft kill switch (a deployment state, not the delegate's), nor
 *  membership or an inactive users row (those stay skipped). */
async function credentialUnverifiable(env: Env, delegate: string): Promise<boolean> {
  const refusal = delegateGrantRefusal(env, await readStoredGrant(env, delegate));
  return refusal === "identity_credential_missing" || refusal === "reconsent_required";
}

/** SR-50: a row whose delegate can't prove access. Lost once its last
 *  verification is older than the grace (no notices), else skipped. */
async function unverifiable(
  env: Env, row: DelegationRow, now: Date, discovery: Required<DiscoveryDeps>,
): Promise<"lost" | "unchanged" | "skipped"> {
  if (row.status === "active" && !verifiedWithin(row.verified_at, now, UNVERIFIED_GRACE_MS)) {
    return (await markLost(env, row, now, discovery, "credential_unverifiable", { notify: false })) ? "lost" : "unchanged";
  }
  log("delegation_maintenance_skip", { reason: "credential_unverifiable" });
  return "skipped";
}

async function maintainRow(
  env: Env, row: DelegationRow, verifier: DelegationVerifier, now: Date, deps: { discovery: Required<DiscoveryDeps> },
): Promise<RowOutcome> {
  if (await onOldAddress(env, row)) {
    log("delegation_maintenance_skip", { reason: "renamed_account" });
    if (row.status !== "active") return "skipped";
    // Not a lost share: the principal moved address. No access-lost notices.
    return (await markLost(env, row, now, deps.discovery, "renamed_account", { notify: false })) ? "lost" : "unchanged";
  }
  // The provider call's start: a flip an operational 403 makes while it is
  // in flight is not undone by this reading (refreshExisting's observedAt).
  const observedAt = new Date(now.getTime());
  let result;
  try {
    // expectAnchor: a Microsoft row's mailbox must still be the directory
    // object discovery anchored it on (card T12), not a reassigned address.
    result = await verifier.verify(row.calendar_target, { insert: false, expectAnchor: row.principal_anchor });
  } catch (e) {
    if (e instanceof DelegationVerifyError || e instanceof DelegationScopeMissingError || e instanceof ProviderUnsupportedError) {
      log("delegation_maintenance_skip", { reason: e.name });
      return "skipped";
    }
    // The delegate's token was rejected (and wiped) by this verify, or wiped
    // for an earlier row of theirs in this pass.
    if (e instanceof RefreshGrantRejectedError || e instanceof IdentityCredentialMissingError) {
      return unverifiable(env, row, now, deps.discovery);
    }
    throw e;
  }
  const verdict = reverifyVerdict(row, result);
  if (verdict.kind === "writable") {
    // Decision 37: a Microsoft row's private half is the principal's own
    // sharing, re-read daily with their own grant (fail closed to write).
    const accessRole = await settleAccessRole(
      env, { owner: row.owner_subject, delegate: row.delegate_subject, provider: row.provider }, verdict.accessRole, deps.discovery,
    );
    const outcome = await refreshExisting(env.DB, {
      owner: row.owner_subject, delegate: row.delegate_subject, provider: row.provider,
      calendarTarget: row.calendar_target, accessRole,
    }, now, observedAt);
    if (outcome === "reactivated") {
      await recordReactivated(env, row.owner_subject, row.delegate_subject, now.toISOString(), "maintenance", "cron");
    }
    return outcome ?? "unchanged";
  }
  if (row.status !== "active") return "unchanged";
  // A writable reading for another calendar is not a lost share either: no
  // notices for target_mismatch (reverify-verdict.ts).
  return (await markLost(env, row, now, deps.discovery, verdict.reason, { notify: verdict.notify }))
    ? "lost" : "unchanged";
}

/** The daily pass. Never throws for one row; returns the counts it logs. */
export async function runDelegationMaintenance(
  env: Env, now: Date, deps: DelegationMaintenanceDeps = {},
): Promise<DelegationMaintenanceResult> {
  const out: DelegationMaintenanceResult = { checked: 0, refreshed: 0, reactivated: 0, lost: 0, skipped: 0, failed: 0, released: 0 };
  if (!delegationEnabled(env)) return out;
  const discovery = discoveryDeps(deps.discovery);
  // A probe that sends a real mail (providerTraits mailRouteProbeSendsMail;
  // Microsoft's is a self-addressed sendMail as the principal): a row already
  // on 'principal' is not sent one every day (code-review #5). An unset
  // route, or 'delegate' (Send-on-Behalf may have been granted since), is
  // probed.
  const reprobe = deps.reprobeMailRoute ?? (async (e: Env, row: DelegationRow) => {
    if (providerTraits(row.provider).mailRouteProbeSendsMail && row.mail_route === "principal") return;
    await probeMailRoute(e, row.owner_subject, row.delegate_subject);
  });
  const rows = (await env.DB.prepare(ALL_ROWS).all<DelegationRow>()).results;

  // Read once per delegate (and provider) and per owner in a pass.
  const verifiers = new Map<string, DelegationVerifier | null>();
  const owners = new Map<string, boolean>();
  for (const row of rows) {
    const key = `${row.delegate_subject}\n${row.provider}`;
    if (!verifiers.has(key)) {
      verifiers.set(key, (await delegateUsable(env, row))
        ? discovery.verifierFor(env, row.delegate_subject, row.provider)
        : null);
    }
    const verifier = verifiers.get(key) ?? null;
    try {
      if (verifier && !owners.has(row.owner_subject)) {
        owners.set(row.owner_subject, await isActiveParty(env, row.owner_subject, "delegated_transport"));
      }
      if (!verifier && (await credentialUnverifiable(env, row.delegate_subject))) {
        const outcome = await unverifiable(env, row, now, discovery);
        if (outcome === "lost" || outcome === "skipped") out[outcome] += 1;
      } else if (!verifier || !owners.get(row.owner_subject)) {
        out.skipped += 1;
      } else {
        out.checked += 1;
        const outcome = await maintainRow(env, row, verifier, now, { discovery });
        if (outcome === "refreshed" || outcome === "reactivated" || outcome === "lost" || outcome === "skipped") out[outcome] += 1;
        if (outcome === "refreshed" || outcome === "reactivated") {
          try {
            await reprobe(env, row);
          } catch (e) {
            log("delegation_mail_route_probe_failed", { error: e instanceof Error ? e.name : "unknown" });
          }
        }
      }
      // Scenario E, whichever path flipped it: a delegate whose access is
      // gone no longer carries the principal's channel.
      const fresh = await getDelegation(env.DB, row.owner_subject, row.delegate_subject);
      if (fresh?.status === "access_lost") {
        out.released += (await releaseChannelsArmedBy(env, row.delegate_subject, {
          owner: row.owner_subject, viaCredential: deps.viaCredential,
        })).released;
      }
    } catch (e) {
      out.failed += 1;
      log("delegation_maintenance_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
  }
  console.info("delegation_maintenance", out);
  return out;
}
