import { ANCHORING_PROVIDERS_SQL } from "../providers/provider-traits";

/**
 * The address to send OWNER-addressed email to: the verified email from the
 * owner's most recent sign-in (identity_tokens.login_email, migration 0046),
 * falling back to the subject when the column is NULL or empty.
 *
 * A subject with no identity_tokens row at all (never signed in) falls back
 * to the mailbox of its anchored Microsoft delegation, when it has one
 * (delegated access, code-review #4): a Microsoft principal bootstrapped by a
 * delegate is keyed on mail, else the UPN (decision 19), and a UPN is not
 * always a mailbox. The row's calendar_target is the mailbox the delegate's
 * verify read for the directory object principal_anchor names. An active row
 * wins, then the newest verified_at. Otherwise the subject, as before. The
 * second read runs only on that no-row path.
 *
 * Don't address owner mail to the bare subject. The subject is the email the
 * account was first created under and is kept for life (0037 anchors identity
 * on provider_subject), so after an IdP-side rename it can belong to someone
 * else, who would then receive every owner notification, accept links
 * included. The subject stays the key for everything else. Invitee, booker
 * and attendee addresses are not owner addresses and don't come through here.
 */
export async function ownerNotificationEmail(db: D1Database, subject: string): Promise<string> {
  const row = await db
    .prepare("SELECT login_email FROM identity_tokens WHERE account_email = ?")
    .bind(subject)
    .first<{ login_email: string | null }>();
  if (row) return row.login_email || subject;
  const mailbox = await db
    .prepare(
      `SELECT calendar_target FROM delegations
        WHERE owner_subject = ? AND provider IN (${ANCHORING_PROVIDERS_SQL}) AND principal_anchor IS NOT NULL
        ORDER BY (status = 'active') DESC, verified_at DESC
        LIMIT 1`,
    )
    .bind(subject)
    .first<{ calendar_target: string }>();
  return mailbox?.calendar_target || subject;
}

/** ownerNotificationEmail as an SQL expression, for a listing that needs
 *  many parties' addresses in one read: `subject` is the subject column and
 *  `it` the alias of identity_tokens LEFT JOINed on it. Same rule, same
 *  order: a grant row's login_email, else (a row with none) the subject; no
 *  grant row, the anchored Microsoft mailbox (active first, newest
 *  verified_at); else the subject. */
export function ownerAddressSql(subject: string, it: string): string {
  return `CASE WHEN ${it}.account_email IS NOT NULL THEN COALESCE(NULLIF(${it}.login_email, ''), ${subject})
    ELSE COALESCE(NULLIF((SELECT m.calendar_target FROM delegations m
        WHERE m.owner_subject = ${subject} AND m.provider IN (${ANCHORING_PROVIDERS_SQL}) AND m.principal_anchor IS NOT NULL
        ORDER BY (m.status = 'active') DESC, m.verified_at DESC
        LIMIT 1), ''), ${subject}) END`;
}
