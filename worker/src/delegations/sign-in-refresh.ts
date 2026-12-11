import type { Env } from "../env";
import { refreshListing } from "./discover";
import { refreshPrincipalAccessRoles } from "./access-role";
import { listForPrincipal } from "../db/delegations";
import { ownerNotificationEmail } from "../db/owner-email";
import { ownMailboxNotificationProvider } from "../index-providers";
import type { NotificationProvider } from "../providers/notification-provider";
import { systemMailer, type SystemMailer } from "../mail/system-mailer";
import { delegationSignInNoticeEmail } from "../mail/lifecycle-templates";
import { sendViaMailboxThenSystem } from "./notices";

// Delegated access (plan internal design notes §4.5,
// "Discovery sources", and §4.7 / invariant 9): at each sign-in,
//  1. one listing refresh, which brings the assistant's EXISTING delegation
//     rows up to date (access lost or regained, the current role) before
//     their first act-as. It never creates a pair (decision 31), and an
//     account with no rows costs no provider call;
//  2. as a principal, their active rows' roles are re-settled from their own
//     sharing, read with the grant they just signed in with
//     (refreshPrincipalAccessRoles, decision 37): a Microsoft pair moves to
//     write_private at once when that sharing gives the delegate private-event
//     access, and back to write when it no longer does. No such rows: no read;
//  3. the sign-in notice: a principal with at least one active pair gets one
//     self-addressed mail listing who can act for them (noticePrincipalOnSignIn).
// handleAuthCallback runs this only under DELEGATION_ENABLED, only after the
// sign-in has fully succeeded, and off the redirect's critical path
// (waitUntil). Best-effort: never throws, and each step's failure leaves the
// next to run. Failure lines (`sign_in_delegation_refresh_failed {error}`,
// `sign_in_private_access_refresh_failed {error}`) carry an error name or
// channel only, never an address or the subject.

export async function refreshListingOnSignIn(env: Env, subject: string): Promise<void> {
  try {
    await refreshListing(env, subject);
  } catch (e) {
    console.warn("sign_in_delegation_refresh_failed", { error: e instanceof Error ? e.name : "unknown" });
  }
  try {
    await refreshPrincipalAccessRoles(env, subject);
  } catch (e) {
    console.warn("sign_in_private_access_refresh_failed", { error: e instanceof Error ? e.name : "unknown" });
  }
  await noticePrincipalOnSignIn(env, subject);
}

export interface SignInNoticeChannels {
  /** The principal's OWN mailbox, off their own grant only. */
  mailbox?: (env: Env, subject: string) => Promise<NotificationProvider>;
  system?: (env: Env) => SystemMailer;
}

export type SignInNoticeOutcome = "none" | "own_mailbox" | "system" | "undelivered";

/**
 * Invariant 9 / decision 1: calendar sharing alone lets an assistant act, so
 * every sign-in of a principal with at least one ACTIVE pair sends them one
 * plain, link-free mail To their own current address listing the active
 * delegates (current addresses, oldest pair first). Sent from their own
 * mailbox (self-addressed, so the outbound cap never counts it); if that
 * fails, by system mail; never through a delegate's credential (the
 * principal is the one who just signed in, so their own grant exists).
 * No active pair (none, access_lost only, or a delegate-only account) ->
 * nothing. Never throws.
 * Log lines: `delegation_signin_notice {channel, delegates}` (channel
 * own_mailbox | system | undelivered) and `delegation_signin_notice_failed
 * {channel, error}` per failed attempt (channel own_mailbox | system |
 * lookup); no address.
 */
export async function noticePrincipalOnSignIn(
  env: Env, subject: string, channels: SignInNoticeChannels = {},
): Promise<SignInNoticeOutcome> {
  const mailbox = channels.mailbox ?? ownMailboxNotificationProvider;
  const system = channels.system ?? systemMailer;
  const failed = (channel: "own_mailbox" | "system" | "lookup", e: unknown) =>
    console.error("delegation_signin_notice_failed", { channel, error: e instanceof Error ? e.name : "unknown" });
  let delegates = 0;
  const done = (channel: Exclude<SignInNoticeOutcome, "none">) => {
    console.log("delegation_signin_notice", { channel, delegates });
    return channel;
  };
  let to: string;
  let mail: ReturnType<typeof delegationSignInNoticeEmail>;
  try {
    const active = await listForPrincipal(env.DB, subject, "active");
    if (active.length === 0) return "none";
    delegates = active.length;
    mail = delegationSignInNoticeEmail({
      delegates: await Promise.all(active.map((r) => ownerNotificationEmail(env.DB, r.delegate_subject))),
      deploymentLabel: env.DEPLOYMENT_LABEL,
    });
    to = await ownerNotificationEmail(env.DB, subject);
  } catch (e) {
    failed("lookup", e);
    return done("undelivered");
  }
  const sent = await sendViaMailboxThenSystem({
    to, mail, mailbox: () => mailbox(env, subject), system: () => system(env), onFailure: failed,
  });
  return done(sent ?? "undelivered");
}

type SignInDiscovery = (env: Env, subject: string) => Promise<void>;

// Test seam, same idiom as webhooks/sign-in-subscribe.ts: the real refresh
// calls the provider, so test/setup.ts installs a no-op and the sign-in tests
// install recording ones.
let injected: SignInDiscovery | null = null;
export function __setSignInDiscoveryForTests(fn: SignInDiscovery | null): void {
  injected = fn;
}
export function signInDiscovery(): SignInDiscovery {
  return injected ?? refreshListingOnSignIn;
}
