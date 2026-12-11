import type { Env } from "../env";
import type { NotificationProvider } from "../providers/notification-provider";
import { defaultNotificationProvider, notificationProviderViaDelegate } from "../index-providers";
import { ownerNotificationEmail } from "../db/owner-email";
import { hasRefreshCredential } from "../auth/identity-store";
import { systemMailer, type SystemMailer } from "../mail/system-mailer";
import {
  delegationAccessLostToDelegateEmail,
  delegationAccessLostToPrincipalEmail,
  delegationDelegateOffboardedEmail,
  delegationDiscoveredEmail,
  delegationProviderMismatchEmail,
  lifecycleMailHtml,
  type LifecycleMail,
} from "../mail/lifecycle-templates";

// Delegated access, notices (plan internal design notes
// §4.7, invariant 9): the principal is told when a delegate is discovered and
// both sides when access is lost. Who sends:
//  1. the recipient holds a grant -> their own mailbox, To their own current
//     address (self-addressed, so the outbound cap never counts it);
//  2. otherwise (a principal who never signed in) -> the system mailer;
//  3. failing that (principal notices only), the delegate's credential To the
//     principal through the delegated-route sender (index-providers
//     notificationProviderViaDelegate, plan §4.7): From the principal when
//     the probed mail route allows it, else the delegate's own mailbox, with
//     the "Sent by Optical for P via D" footer either way. The principal's
//     addresses are self under that route, so it never counts against the
//     delegate's cap.
// Best-effort throughout: a notice never fails the discovery that caused it.
// Log lines carry the kind and channel, never an address.

/** discovered / access_lost (card T6); delegate_offboarded: to the
 *  principal, their delegate was offboarded (§4.9); provider_mismatch: to
 *  the delegate, the principal now signs in with the other provider
 *  (scenario H). */
export type DelegationNoticeKind = "discovered" | "access_lost" | "delegate_offboarded" | "provider_mismatch";

export interface DelegationNotice {
  kind: DelegationNoticeKind;
  to: "principal" | "delegate";
  principal: string;
  delegate: string;
}

export type NoticeChannel = "own_mailbox" | "system" | "delegate_mailbox";

export interface NoticeChannels {
  /** The subject's OWN mailbox (their own credential, capped per subject). */
  mailbox?: (env: Env, subject: string) => Promise<NotificationProvider>;
  system?: (env: Env) => SystemMailer;
  /** Mail for the principal through the named delegate's credential. */
  viaDelegate?: (env: Env, principal: string, delegate: string) => Promise<NotificationProvider>;
}

async function render(env: Env, n: DelegationNotice): Promise<LifecycleMail> {
  const label = env.DEPLOYMENT_LABEL;
  if (n.kind === "discovered") {
    return delegationDiscoveredEmail({ delegate: await ownerNotificationEmail(env.DB, n.delegate), deploymentLabel: label });
  }
  if (n.kind === "delegate_offboarded") {
    return delegationDelegateOffboardedEmail({ delegate: await ownerNotificationEmail(env.DB, n.delegate), deploymentLabel: label });
  }
  if (n.kind === "provider_mismatch") {
    return delegationProviderMismatchEmail({ principal: await ownerNotificationEmail(env.DB, n.principal), deploymentLabel: label });
  }
  return n.to === "principal"
    ? delegationAccessLostToPrincipalEmail({ delegate: await ownerNotificationEmail(env.DB, n.delegate), deploymentLabel: label })
    : delegationAccessLostToDelegateEmail({ principal: await ownerNotificationEmail(env.DB, n.principal), deploymentLabel: label });
}

async function viaMailbox(build: () => Promise<NotificationProvider>, to: string, mail: LifecycleMail): Promise<void> {
  const provider = await build();
  await provider.sendPollEmail({ to, subject: mail.subject, text: mail.text, html: lifecycleMailHtml(mail) });
}

/**
 * The send ladder a notice to someone's own address takes: their own mailbox
 * when the caller offers one (`mailbox`, built inside the attempt), then
 * system mail (To, subject, text only). Returns the channel that took it, or
 * null when neither did. A rung that throws is passed to `onFailure` with its
 * channel (a system send that answers not-ok is not a failure); the caller
 * owns the log line, and an `onFailure` that rethrows propagates. Shared by
 * the delegation notices (below) and the sign-in notice (sign-in-refresh.ts).
 */
export async function sendViaMailboxThenSystem(opts: {
  to: string;
  mail: LifecycleMail;
  mailbox: (() => Promise<NotificationProvider>) | null;
  system: () => SystemMailer;
  onFailure: (channel: "own_mailbox" | "system", e: unknown) => void;
}): Promise<"own_mailbox" | "system" | null> {
  const { to, mail } = opts;
  if (opts.mailbox) {
    try {
      await viaMailbox(opts.mailbox, to, mail);
      return "own_mailbox";
    } catch (e) {
      opts.onFailure("own_mailbox", e);
    }
  }
  try {
    if ((await opts.system().send({ to, subject: mail.subject, text: mail.text })).ok) return "system";
  } catch (e) {
    opts.onFailure("system", e);
  }
  return null;
}

export async function sendDelegationNotice(
  env: Env, n: DelegationNotice, channels: NoticeChannels = {},
): Promise<NoticeChannel | "undelivered"> {
  const mailbox = channels.mailbox ?? ((e, s) => defaultNotificationProvider(e, s));
  const system = channels.system ?? ((e) => systemMailer(e));
  const viaDelegate = channels.viaDelegate ?? notificationProviderViaDelegate;
  const recipient = n.to === "principal" ? n.principal : n.delegate;
  const done = (channel: NoticeChannel | "undelivered") => {
    console.log(JSON.stringify({ msg: "delegation_notice", kind: n.kind, to: n.to, channel }));
    return channel;
  };
  const failed = (e: unknown) =>
    console.error("delegation_notice_failed", { kind: n.kind, to: n.to, error: e instanceof Error ? e.name : "unknown" });
  const mail = await render(env, n);
  const to = await ownerNotificationEmail(env.DB, recipient);

  const sent = await sendViaMailboxThenSystem({
    to, mail,
    mailbox: (await hasRefreshCredential(env, recipient)) ? () => mailbox(env, recipient) : null,
    system: () => system(env),
    // A system mailer never throws; if one did, the notice fails as before.
    onFailure: (channel, e) => {
      if (channel === "system") throw e;
      failed(e);
    },
  });
  if (sent) return done(sent);
  if (n.to === "principal" && (await hasRefreshCredential(env, n.delegate))) {
    try {
      await viaMailbox(() => viaDelegate(env, n.principal, n.delegate), to, mail);
      return done("delegate_mailbox");
    } catch (e) {
      failed(e);
    }
  }
  return done("undelivered");
}
