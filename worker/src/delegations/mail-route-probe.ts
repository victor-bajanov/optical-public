// Delegated access, the mail-route probe (plan
// internal design notes §4.7 step 3, decisions 18 and 28):
// can delegate D's credential send mail AS principal P? The answer is stored
// on the pair's delegations.mail_route and read by the delegated-route sender
// (index-providers delegatedMail). Probed, never guessed:
//  - Google: users.settings.sendAs.list with D's token (gmail.settings.basic,
//    a flag-conditional delegation scope). P's address (the row's
//    calendar_target) with verificationStatus "accepted" -> 'principal';
//    missing or pending -> 'delegate' (Gmail would rewrite a From: P to D,
//    spike S2); a 403 (the grant lacks the scope) -> 'delegate' and a
//    `delegation_scope_missing` warning.
//  - Microsoft: POST /me/sendMail with message.from = P, To P's own mailbox,
//    not saved to D's Sent Items and exempt from the outbound cap (it is
//    self-addressed and never built through the capped factory). 2xx ->
//    'principal'; 403 ErrorSendAsDenied or 404 ErrorItemNotFound ->
//    'delegate' (no mail route, decision 28).
// The provider halves live in providers/{google,microsoft}-delegation-provider.ts
// (DelegationProvider.probeSendAs), built through the factory with D's own
// credential.
// Re-run daily by the delegation maintenance cron (card T8 wires it), so an
// alias or Send-on-Behalf grant added later takes effect within a day and a
// 'delegate' stamp clears once sending as P works. A Microsoft row already
// on 'principal' is not re-probed daily (each probe is a real sendMail;
// code-review #5).
// Log lines carry the route, reason, provider and status: never an address.
import type { Env } from "../env";
import { delegationEnabled } from "../auth/credential-route";
import { hasRefreshCredential, IdentityCredentialMissingError, readStoredGrant } from "../auth/identity-store";
import { delegationProviderFor, ProviderDisabledError } from "../index-providers";
import { getDelegation, setMailRoute, type DelegationMailRoute } from "../db/delegations";
import { ownerNotificationEmail } from "../db/owner-email";
import { isActiveParty } from "../auth/membership";
import type { DelegationProvider, ProbeMail } from "../providers/delegation-provider";
import { escText } from "../util/html-escape";

/** The stored route after a probe, or why nothing was probed:
 *  skipped = flag off, no active row, either party inactive or off the
 *  allow-list, the principal holding a grant of their own (their mail never
 *  goes through the delegate), the delegate's grant missing or of another
 *  provider, or that provider killed (MS_PROVIDER_ENABLED);
 *  failed = the provider answered something that says nothing about the
 *  route (5xx, network): the stored route is left as it was. */
export type MailRouteProbeResult = DelegationMailRoute | "skipped" | "failed";

function probeMail(delegate: string): ProbeMail {
  const text =
    `Optical sent this message to check that it can send mail for you through ${delegate}'s account, ` +
    "who can act for you in Optical. Nothing to do; you can delete it.";
  return { subject: "Optical mail check", text, html: `<p>${escText(text)}</p>` };
}

export async function probeMailRoute(env: Env, owner: string, delegate: string): Promise<MailRouteProbeResult> {
  if (!delegationEnabled(env)) return "skipped";
  const row = await getDelegation(env.DB, owner, delegate);
  if (!row || row.status !== "active") return "skipped";
  for (const party of [owner, delegate]) {
    if (!(await isActiveParty(env, party, "delegated_transport"))) return "skipped";
  }
  if (await hasRefreshCredential(env, owner)) return "skipped";
  const grant = await readStoredGrant(env, delegate);
  if (!grant?.hasCredential || grant.provider !== row.provider) return "skipped";
  let provider: DelegationProvider;
  try {
    provider = delegationProviderFor(env, delegate, row.provider);
  } catch (e) {
    if (e instanceof ProviderDisabledError) return "skipped";
    throw e;
  }
  const target = row.calendar_target;

  let route: DelegationMailRoute;
  let reason: string;
  try {
    const probe = await provider.probeSendAs(target, async () => probeMail(await ownerNotificationEmail(env.DB, delegate)));
    route = probe.route;
    reason = probe.reason;
    if (probe.missingScope) {
      console.warn("delegation_scope_missing", { scope: probe.missingScope, where: "mail_route_probe" });
    }
  } catch (e) {
    if (e instanceof IdentityCredentialMissingError) return "skipped";
    console.error("mail_route_probe_failed", { provider: row.provider, error: e instanceof Error ? e.name : "unknown" });
    return "failed";
  }
  await setMailRoute(env.DB, owner, delegate, route);
  console.log("delegation_mail_route", { route, reason: `probe_${reason}`, provider: row.provider });
  return route;
}
