import type { SystemMail } from "./system-mailer";
import { escText } from "../util/html-escape";
import { flattenControl } from "../util/control-chars";

/**
 * Lifecycle mail bodies (hosted-trial card O10b), sent through the first-party
 * SystemMailer (O11) — never the user's own mailbox, which may be the very
 * account whose token has died.
 *
 * Plain text only: no HTML, no links, no tracking. Deployment-neutral: no
 * operator name or host is baked in; an optional DEPLOYMENT_LABEL names the
 * deployment when set.
 */

export type LifecycleMail = Pick<SystemMail, "subject" | "text">;

/** The deletion date as a UTC calendar date ("23 October 2026"). The retention
 *  sweep compares warning stamps at UTC-day granularity, so the UTC date is the
 *  day the deleting sweep runs. */
export function formatDeletionDate(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

function product(deploymentLabel: string | undefined): string {
  const label = (deploymentLabel ?? "").trim();
  return label ? `Optical (${label})` : "Optical";
}

/** What deletion keeps, and for how long (decision F). The kept users row
 *  holds the subject (email address), role and timestamps (created_at,
 *  last_seen, retention_warned_at, deactivated_at); the audit log keeps the
 *  address too. With DELETED_ACCOUNT_RETENTION_DAYS set (purgeAfterDays > 0)
 *  the sweep deletes the row and pseudonymises the audit rows after that many
 *  days; otherwise neither has an end date. */
function keptParagraph(purgeAfterDays: number | null | undefined): string {
  const n = purgeAfterDays && purgeAfterDays > 0 ? purgeAfterDays : null;
  const howLong = n === null
    ? "Both are kept with no set end date."
    : `Both are kept for ${n} ${n === 1 ? "day" : "days"} after the deletion. Then the record is deleted and your email address in the audit log entries is replaced by an anonymous identifier.`;
  return `Two things are kept: a deactivated record of the account, which holds your email address, your role and account dates (such as when it was created, last used and deleted), and audit log entries, including one recording the deletion. Neither holds any of your tasks or calendar data. ${howLong}`;
}

export function retentionWarningEmail(args: {
  deletionDate: Date;
  retentionDays: number;
  deploymentLabel?: string;
}): LifecycleMail {
  const date = formatDeletionDate(args.deletionDate);
  const name = product(args.deploymentLabel);
  return {
    subject: `Your Optical data will be deleted on ${date}`,
    text: [
      "Hello,",
      "",
      `You haven't used your ${name} account for a while. Accounts that go unused for ${args.retentionDays} days are deleted, so your Optical data will be deleted on ${date}; sign in or use it to keep it.`,
      "",
      "Any sign-in, or any use through a connected app or assistant, cancels the deletion. If you no longer need the account, you don't need to do anything.",
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

export function retentionDeletedEmail(args: {
  retentionDays: number;
  /** DELETED_ACCOUNT_RETENTION_DAYS, parsed; null/0/omitted = no end date. */
  purgeAfterDays?: number | null;
  deploymentLabel?: string;
}): LifecycleMail {
  const name = product(args.deploymentLabel);
  return {
    subject: "Your Optical data has been deleted",
    text: [
      "Hello,",
      "",
      `Your ${name} account went unused for more than ${args.retentionDays} days, including the period after the deletion warning we sent, so its data has now been deleted.`,
      "",
      "You don't need to do anything. Your tasks, plans and settings were removed, so any later sign-in starts from an empty account.",
      "",
      keptParagraph(args.purgeAfterDays),
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** Confirmation after a self-serve deletion (hosted-trial O2, DELETE
 *  /v1/account). Discloses what is kept: the deactivated users row and the
 *  audit log still carry the address (plan O2 open question, resolved as
 *  keep-and-disclose), and for how long (decision F). No link: the upstream
 *  grant is removed from the provider's own account settings, which Optical
 *  can't link to neutrally. */
export function accountDeletedEmail(args: {
  /** DELETED_ACCOUNT_RETENTION_DAYS, parsed; null/0/omitted = no end date. */
  purgeAfterDays?: number | null;
  deploymentLabel?: string;
}): LifecycleMail {
  const name = product(args.deploymentLabel);
  return {
    subject: "Your Optical account has been deleted",
    text: [
      "Hello,",
      "",
      `Your ${name} account has been deleted, as you asked. Your tasks, plans and settings, connected calendar access and sign-in sessions have been removed. Upcoming work blocks Optical had placed on your calendar were removed where your calendar was still reachable; past ones, and meetings booked or moved through Optical, stay on your calendar.`,
      "",
      keptParagraph(args.purgeAfterDays),
      "",
      "Signing in again starts a new, empty account. To be sure Optical can no longer reach your calendar, you can also remove it from the connected apps in your Google or Microsoft account settings.",
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

// Delegated access (plan internal design notes §4.7).
// The provider's calendar sharing IS the delegation (decision 1): there is
// nothing to approve or revoke in Optical, so each notice says who can act,
// what that covers, and that ending it happens where the calendar was shared.
// The addresses come from the provider (a calendar id) or a stored login
// address; control characters are flattened so one can't break a line.

function addr(a: string): string {
  return flattenControl(a).trim();
}

/** To the principal, when discovery first finds a delegate who can write
 *  their calendar (scenarios A and C). Sent once per pair. */
export function delegationDiscoveredEmail(args: { delegate: string; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  const who = addr(args.delegate);
  return {
    subject: "An assistant can now act for you in Optical",
    text: [
      "Hello,",
      "",
      `${who} can now run your week in Optical through the calendar you shared; remove them from the calendar's sharing to stop it.`,
      "",
      `Because you let ${who} make changes to your calendar, they can use ${name} for you: plan your tasks, place and move work blocks on your calendar, and have Optical send its usual mail about your week (plans to accept, meeting polls, booking notices) from your mailbox, without asking you first.`,
      "",
      "Nothing else changed: your sharing settings are exactly as you left them. To stop it, remove them from your calendar's sharing in Google Calendar or Outlook; Optical notices and stops acting for you.",
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** To the principal, when a delegate's access to their calendar is gone. */
export function delegationAccessLostToPrincipalEmail(args: { delegate: string; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  const who = addr(args.delegate);
  return {
    subject: "An assistant can no longer act for you in Optical",
    text: [
      "Hello,",
      "",
      `${who} can no longer act for you in Optical: they no longer have edit access to your calendar (you stopped sharing it with them, or they removed it from their calendar list).`,
      "",
      `Nothing you set up in ${name} was deleted. If this wasn't intended, share your calendar with them again in Google Calendar or Outlook, with permission to make changes.`,
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** To the delegate, when their access to a principal's calendar is gone. */
export function delegationAccessLostToDelegateEmail(args: { principal: string; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  const whom = addr(args.principal);
  return {
    subject: "You can no longer act for someone in Optical",
    text: [
      "Hello,",
      "",
      `You can no longer act for ${whom} in Optical: you no longer have edit access to their calendar (they stopped sharing it, or you removed it from your calendar list).`,
      "",
      `Their tasks and settings in ${name} are unchanged. To act for them again, ask them to share the calendar with you again with permission to make changes, or add it back to your calendar list.`,
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** To the principal, when a delegate who could act for them is offboarded
 *  from Optical (plan §4.9). Their sharing is untouched: it is Optical that
 *  no longer has the assistant. */
export function delegationDelegateOffboardedEmail(args: { delegate: string; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  const who = addr(args.delegate);
  return {
    subject: "An assistant no longer uses Optical",
    text: [
      "Hello,",
      "",
      `${who} no longer uses ${name}, so they can no longer act for you in it.`,
      "",
      `Nothing you set up in ${name} was deleted, and your calendar's sharing settings are exactly as you left them. If you no longer want ${who} to edit your calendar at all, remove them from its sharing in Google Calendar or Outlook.`,
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** To the delegate, when the principal now signs in with the other provider
 *  (plan §4.2 scenario H): a Google assistant can't reach an Outlook mailbox
 *  or the reverse, so the pairing is gone. */
export function delegationProviderMismatchEmail(args: { principal: string; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  const whom = addr(args.principal);
  return {
    subject: "You can no longer act for someone in Optical",
    text: [
      "Hello,",
      "",
      `You can no longer act for ${whom} in Optical: they now sign in to ${name} with a different calendar provider than the one you use, and an assistant can only act through a calendar of their own provider.`,
      "",
      `Their tasks and settings in ${name} are unchanged. To act for them again, sign in to ${name} with an account of the same provider as theirs that can edit their calendar.`,
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** To the principal, from their own mailbox, on every sign-in while at least
 *  one assistant can act for them (invariant 9, decision 1): sharing alone is
 *  the permission, so each sign-in restates who holds it. `delegates` are
 *  current addresses, oldest pair first. */
export function delegationSignInNoticeEmail(args: { delegates: readonly string[]; deploymentLabel?: string }): LifecycleMail {
  const name = product(args.deploymentLabel);
  return {
    subject: "Who can act for you in Optical",
    text: [
      "Hello,",
      "",
      `You just signed in to ${name}. These people can act for you in Optical, because you let them make changes to your calendar:`,
      "",
      ...args.delegates.map((d) => `- ${addr(d)}`),
      "",
      "Each of them can plan your tasks, place and move work blocks on your calendar, and have Optical send its usual mail about your week from your mailbox, without asking you first.",
      "",
      "To stop someone, remove them from your calendar's sharing in Google Calendar or Outlook; Optical notices and stops acting for you. If this list is what you expect, there is nothing to do.",
      "",
      "Optical sends this reminder each time you sign in while someone can act for you.",
      "",
      "This is an automated message about your account.",
    ].join("\n"),
  };
}

/** The one footer line on mail sent through a delegate's credential (§4.7),
 *  correct whichever address the provider ends up showing as From. */
export function delegationSentViaFooter(args: { principal: string; delegate: string }): string {
  return `Sent by Optical for ${addr(args.principal)} via ${addr(args.delegate)}`;
}

/** A lifecycle mail's text as HTML paragraphs, for the mailbox providers
 *  (which send text + HTML). Escaped; no links are added. */
export function lifecycleMailHtml(mail: LifecycleMail): string {
  return mail.text
    .split(/\n{2,}/)
    .map((p) => `<p>${escText(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}
