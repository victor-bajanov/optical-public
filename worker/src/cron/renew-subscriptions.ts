import type { Env } from "../env";
import {
  listCalendarSyncChannelOwnersWithProvider, listDelegatedPrincipalsWithoutChannel, listGrantHoldersWithoutChannel,
} from "../db/calendar-sync";
import type { ProviderName } from "../providers/provider-name";
import { ProviderDisabledError } from "../index-providers";
import { delegationEnabled } from "../auth/credential-route";
import { IdentityCredentialMissingError, logCredentialMissingSkip } from "../auth/identity-store";
import { isActiveMember } from "../auth/membership";
import { logErrorText, logPseudonym } from "../util/log-redact";
import {
  ensurePrincipalSubscription,
  type PrincipalCalendarFactory,
  type ViaCredentialFactory,
} from "../webhooks/principal-subscription";
export interface RenewSubscriptionsResult {
  checked: number;
  renewed: number;
  created: number;
  // Create-pass failures, kept apart from `failed` (renew failures only), which
  // alone drives /admin/renew-subscriptions' ok/500: a grant holder with a dead
  // refresh token fails every create attempt, and must not fail the sweep.
  create_failed: number;
  failed: number;
}

// Daily sweep keeping Google push channels alive. Google watch channels expire
// after ~7 days and expiry is silent — no error, pushes just stop — so webhook
// replans go dark unless something re-subscribes before channel_expires_at.
// ensureSubscription only re-subscribes inside its renewal threshold, so running
// this daily is cheap: most days it's a read per owner and no Google calls.
//
// Two passes. RENEW: owners with a channel (above). CREATE (trial finding 1):
// active users holding a stored grant but no channel get their first one, so
// a user whose sign-in subscribe failed (webhooks/sign-in-subscribe.ts), or
// whose channel was nulled by a provider switch, self-heals within a day.
//
// Delegated access (plan §4.6, decision 27): every channel is kept alive
// through ensurePrincipalSubscription, which resolves the owner's credential
// route (own grant, else an active usable delegate's) instead of assuming the
// owner's own grant; a route's delegate who is delisted is never used
// (credential-route logs delisted_skip {path: "delegated_transport"}) and the
// owner is then skipped, not failed. With DELEGATION_ENABLED the CREATE pass
// also covers active principals with an active delegation and no channel
// (Google and Microsoft alike: push first), and a subscription the provider
// refuses is poll mode (cron/delegated-poll-pass.ts), not a failure.
export async function runRenewSubscriptions(
  env: Env,
  now: Date,
  makeCalendar?: PrincipalCalendarFactory,
  viaCredential?: ViaCredentialFactory,
): Promise<RenewSubscriptionsResult> {
  const owners = await listCalendarSyncChannelOwnersWithProvider(env.DB);
  let renewed = 0;
  let failed = 0;
  // Sequential per-owner fan-out, one failure never aborts the others — same
  // posture as the Monday-resolve cron.
  for (const { owner_subject: owner, provider } of owners) {
    try {
      // Card C: renewing is a call with the owner's grant, so a delisted-but-
      // not-offboarded owner's channel is left to lapse while an allow-list
      // is set (counted in `checked` only). Self-healing: the row keeps its
      // channel_id, so once re-listed the next run sees it expired and
      // re-subscribes.
      if (!(await isActiveMember(env, owner, "subscription_renewal"))) continue;
      const result = await ensurePrincipalSubscription(env, owner, { provider, now, makeCalendar, viaCredential });
      if (result.subscribed) renewed += 1;
    } catch (e) {
      // No credential reaches the calendar: a principal reached only through
      // a delegate while DELEGATION_ENABLED is off (the kill switch), or one
      // whose delegate is gone. Idle until a route comes back, not a failure
      // (failed alone drives /admin/renew-subscriptions' 500). The channel
      // dies at expiry.
      if (e instanceof IdentityCredentialMissingError) {
        logCredentialMissingSkip("subscription_renewal");
        continue;
      }
      failed += 1;
      // Daily, so never the address itself: a keyed pseudonym an operator can
      // recompute for a known subject (runbook), also substituted for the
      // address inside the error text, which is collapsed and capped.
      const pseudonym = await logPseudonym(env, owner);
      console.error("subscription-renewal failed", { subject: pseudonym, error: logErrorText(e, { subject: owner, pseudonym }) });
    }
  }

  // Read after the renew pass, so the sets stay disjoint (a grant holder has
  // an own grant, a delegated principal has none). Same per-owner isolation
  // and delisted skip. A deliberately disabled provider (the Microsoft kill
  // switch) is a skip, not a failure: it would otherwise fail every day for
  // every Microsoft user while the switch is off.
  // The listings carry a grant holder's stored provider, so with the flag off
  // no provider is read per owner (a delegated principal's comes off its route).
  const channelless: { owner: string; provider?: ProviderName }[] = [
    ...(await listGrantHoldersWithoutChannel(env.DB)).map((r) => ({ owner: r.owner_subject, provider: r.provider })),
    ...(delegationEnabled(env) ? (await listDelegatedPrincipalsWithoutChannel(env.DB)).map((owner) => ({ owner })) : []),
  ];
  let created = 0;
  let createFailed = 0;
  for (const { owner, provider } of channelless) {
    try {
      if (!(await isActiveMember(env, owner, "subscription_renewal"))) continue;
      const result = await ensurePrincipalSubscription(env, owner, { provider, now, makeCalendar, viaCredential });
      if (result.subscribed) created += 1;
    } catch (e) {
      if (e instanceof ProviderDisabledError) continue;
      createFailed += 1;
      const pseudonym = await logPseudonym(env, owner);
      console.error("subscription-create failed", { subject: pseudonym, error: logErrorText(e, { subject: owner, pseudonym }) });
    }
  }

  const summary = { checked: owners.length + channelless.length, renewed, created, create_failed: createFailed, failed };
  console.info("subscription_renewal", summary);
  return summary;
}
