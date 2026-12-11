import type { Env } from "../env";
import type { ProviderName } from "../providers/provider-name";
import { providerTraits } from "../providers/provider-traits";
import { isWritableRole } from "../providers/delegation-provider";
import { delegationEnabled } from "../auth/delegation-flag";
import { readStoredGrant } from "../auth/identity-store";
import { listForPrincipal, setAccessRole, type DelegationAccessRole } from "../db/delegations";
import { ownerNotificationEmail } from "../db/owner-email";
import { discoveryDeps, type DiscoveryDeps } from "./discover";
import { normaliseAddress } from "../util/address";
import { log } from "../util/json-log";

// Delegated access, decision 37 (phase 2 of
// internal design notes, "One path for
// every role write"): the role stored on a delegations row is settled here,
// and only here, from a writable reading the delegate's own credential took.
//  - delegate_reading providers (Google): the delegate's reading already says
//    whether private events are visible (writer/owner vs
//    writerWithoutPrivateAccess); stored as read, with no other call.
//  - principal_permissions providers (Microsoft): the delegate's reading
//    says only "can edit". The private half comes from the PRINCIPAL's own
//    sharing, read with the principal's own grant
//    (DelegationProvider.readDelegatePrivateAccess, through the factory). The
//    trait's `granted` role (write_private) is stored only when the principal
//    holds their own grant of the pair's provider AND that read names the
//    delegate, by their subject or their sign-in address, with private-event
//    access. Everything else stores the trait's `denied` role (write): a
//    principal who never signed in, a grant of another provider or with no
//    live credential, any read failure (the provider kill switch, a missing
//    credential, a 403, a 5xx, the network), the delegate not listed, listed
//    under a third address, or listed with any other role. Fail closed.
// Callers: discovery's bootstrap and targeted verify (recordWritable), the
// listing refresh and its per-row re-verify (refreshListing), the daily
// re-verify (cron/delegation-maintenance.ts maintainRow) and, at each
// principal sign-in, refreshPrincipalAccessRoles below
// (delegations/sign-in-refresh.ts). A raw-source test pins that every role
// writer settles first (test/delegations/access-role.test.ts).
// Log line `delegation_private_access {provider, verdict[, error]}`, verdict
// granted | denied | no_grant | unread (with the error's name); never an
// address.

type PrivateAccessDeps = Pick<Required<DiscoveryDeps>, "principalPrivateAccess">;

/** The role to store for a writable delegate-side reading (decision 37).
 *  delegate_reading providers: `delegateRole` unchanged, with no read.
 *  principal_permissions providers: a non-writable role is returned as is;
 *  otherwise the trait's `granted` role iff the principal holds their own
 *  grant of pair.provider AND deps.principalPrivateAccess answers "granted",
 *  else its `denied` role. Never throws. */
export async function settleAccessRole(
  env: Env, pair: { owner: string; delegate: string; provider: ProviderName },
  delegateRole: DelegationAccessRole, deps: PrivateAccessDeps,
): Promise<DelegationAccessRole> {
  const rule = providerTraits(pair.provider).privateAccess;
  if (rule.kind === "delegate_reading" || !isWritableRole(delegateRole)) return delegateRole;
  const settled = (verdict: "granted" | "denied" | "no_grant" | "unread", error?: string) => {
    log("delegation_private_access", { provider: pair.provider, verdict, ...(error ? { error } : {}) });
    return verdict === "granted" ? rule.granted : rule.denied;
  };
  try {
    const grant = await readStoredGrant(env, pair.owner);
    if (!grant?.hasCredential || grant.provider !== pair.provider) return settled("no_grant");
    // The delegate's two addresses, as isActorAddress compares them.
    const addresses = [...new Set([
      normaliseAddress(pair.delegate), normaliseAddress(await ownerNotificationEmail(env.DB, pair.delegate)),
    ])];
    const verdict = await deps.principalPrivateAccess(env, pair.owner, pair.provider, addresses);
    return settled(verdict === "granted" ? "granted" : "denied");
  } catch (e) {
    return settled("unread", e instanceof Error ? e.name : "unknown");
  }
}

/** At a principal's sign-in: re-settle their ACTIVE rows whose provider is
 *  principal_permissions and whose stored role is writable, writing only a
 *  changed role (setAccessRole's CAS: a listing or re-verify that wrote
 *  meanwhile wins). No such rows (or the flag off): no read. A provider
 *  failure never throws (settled as `denied`); a D1 failure propagates to
 *  the caller, which logs it. Returns how many rows changed. */
export async function refreshPrincipalAccessRoles(
  env: Env, principal: string, deps?: DiscoveryDeps,
): Promise<number> {
  if (!delegationEnabled(env)) return 0;
  const rows = (await listForPrincipal(env.DB, principal, "active")).filter(
    (r) => providerTraits(r.provider).privateAccess.kind === "principal_permissions" && isWritableRole(r.access_role),
  );
  if (rows.length === 0) return 0;
  const d = discoveryDeps(deps);
  let changed = 0;
  for (const r of rows) {
    const from = r.access_role!;
    const to = await settleAccessRole(env, { owner: r.owner_subject, delegate: r.delegate_subject, provider: r.provider }, from, d);
    if (to !== from && (await setAccessRole(env.DB, r.owner_subject, r.delegate_subject, from, to))) changed++;
  }
  return changed;
}
