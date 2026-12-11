import type { Env } from "../env";
import type { ProviderName } from "../providers/provider-name";
import { ensurePrincipalSubscription, type PrincipalCalendarFactory, type ViaCredentialFactory } from "./principal-subscription";
import { logErrorText, logPseudonym } from "../util/log-redact";

/**
 * Make sure a freshly signed-in subject has a push channel, so calendar edits
 * trigger webhook replans without anyone calling subscribeWebhook by hand.
 * Runs after the OAuth callback has stored the grant (the membership gate has
 * already passed by then). Idempotent through ensureSubscription: a fresh
 * channel costs one D1 read and no provider call, so a repeat sign-in never
 * rotates it.
 *
 * Best-effort: never throws. A failure (provider disabled, a grant missing
 * the calendar scope, a provider 5xx) is logged and left for the daily
 * renewal sweep, which creates missing channels too. Neither log line carries
 * the subject: in the failure line's error text it is replaced by its log
 * pseudonym, and the text is whitespace-collapsed and capped.
 *
 * Delegated access (plan §4.2 scenario B, §4.6): the subject's own route now
 * wins, so a channel a delegate armed for them before their first sign-in
 * is handed over here with no special case: the stored credential differs,
 * so ensureSubscription stops the delegate's channel with the DELEGATE's
 * credential, arms one with the subject's own, and nulls the sync token.
 */
export async function ensureSubscriptionOnSignIn(
  env: Env,
  subject: string,
  provider: ProviderName,
  makeCalendar?: PrincipalCalendarFactory,
  viaCredential?: ViaCredentialFactory,
): Promise<void> {
  try {
    const result = await ensurePrincipalSubscription(env, subject, { provider, makeCalendar, viaCredential });
    console.info("sign_in_subscribe", { provider, subscribed: result.subscribed });
  } catch (e) {
    const pseudonym = await logPseudonym(env, subject);
    console.warn("sign_in_subscribe_failed", { provider, error: logErrorText(e, { subject, pseudonym }) });
  }
}

type SignInSubscriber = (env: Env, subject: string, provider: ProviderName) => Promise<void>;

// Test seam, same idiom as identity-provider.ts __setIdentityProviderForTests:
// the real subscriber builds a live provider, so test/setup.ts installs a
// no-op and the callback tests install recording or mock-backed ones.
let injectedSubscriber: SignInSubscriber | null = null;
export function __setSignInSubscriberForTests(fn: SignInSubscriber | null): void {
  injectedSubscriber = fn;
}
export function signInSubscriber(): SignInSubscriber {
  return injectedSubscriber ?? ((env, subject, provider) => ensureSubscriptionOnSignIn(env, subject, provider));
}
