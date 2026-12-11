/** How long an invitee's poll link outlives the poll's deadline: covers the
 *  escalation/resolve window after it. */
export const INVITEE_LINK_GRACE_SECONDS = 7 * 86_400;

/** Absolute expiry (epoch seconds) for an invitee's poll-response token.
 *
 *  Before the deadline it is exactly `deadline + grace`, independent of when
 *  the token is minted. Every mint site (create, nudge, the cron nudges,
 *  restore, guest join) uses it, so re-issuing a link for an unchanged
 *  deadline signs identical claims and yields the SAME token: an invitee's
 *  older email keeps working after a nudge. A deadline change changes the
 *  expiry, so it re-issues a new link and the old one stops resolving
 *  (resolveInvitee compares the stored hash).
 *
 *  Once the deadline has passed (an escalated poll re-issuing a link), it is
 *  `now + 1s + grace`, so a re-issued link always has a week to live. */
export function inviteeTokenExpiry(deadlineUtc: string, now: Date): number {
  const deadlineS = Math.floor(Date.parse(deadlineUtc) / 1000);
  const nowS = Math.floor(now.getTime() / 1000);
  return Math.max(deadlineS, nowS + 1) + INVITEE_LINK_GRACE_SECONDS;
}
