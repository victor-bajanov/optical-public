// Decision K/L: a plan's accept email (the replan email with a capability
// accept link) is sent at most once per plan_hash while its link is live, and
// counts toward the owner's live-action cap and system-mailer fallback limit.
// Shared by the gated commit/acceptPlan deferral (planning/commit-confirm.ts)
// and replanNow (webhooks/google-calendar.ts with dedupeMail). Both key the
// same plan.commit-mail marker, so a plan replanNow already mailed isn't
// mailed again by a gated commit of it, and vice versa. The marker frees its
// slot once the plan is committed, expired or superseded
// (releaseSettledPlanMarkers).
//
// Delegated access (plan §4.7): under act-as `actor` is the delegate who
// asked. The marker records it (pending_actions.actor_subject), so it counts
// against the delegate's live cap and system-fallback limit, never the
// owner's. `mailTo: "actor"` (the gated commit: the human who asked
// confirms, invariant 10) mails the actor's address; otherwise (replanNow:
// product mail about the owner's week) the owner's.
import type { Env } from "../env";
import { PLAN_COMMIT_MAIL_OP, consumePendingAction } from "../db/pending-actions";
import { canonicalJson, deliverConfirmation, reserveConfirmation } from "./defer";
import { ownerNotificationEmail } from "../db/owner-email";

export type PlanMailOutcome =
  | { kind: "sent" }
  | { kind: "duplicate"; expiresAt: string }
  | { kind: "capped" }
  | { kind: "undeliverable" };

export async function sendPlanAcceptEmailOnce(
  env: Env,
  args: {
    owner: string;
    /** Act-as: the delegate who asked (absent for the owner's own). */
    actor?: string;
    /** Whose address `viaProvider` / the system fallback mail. Default owner. */
    mailTo?: "owner" | "actor";
    planHash: string;
    /** When the marker stops deduping: the accept link's expiry. */
    expiresAt: string;
    /** Op name for log lines only (no PII). */
    logOp: string;
    /** Sends to `to`, the owner's notification address (deliverConfirmation). */
    viaProvider: (to: string) => Promise<void>;
    viaSystem: { subject: string; text: string };
    /** G-D18: this is the empty-diff unresolved-clash notice, not the plan's
     *  accept mail. Its marker gets its own payload key, so it never dedupes
     *  a later accept mail for a plan with the same hash, and is consumed
     *  once sent (it holds no live slot; the clash memo already makes it
     *  once per clash). It still counts toward the cap and the system
     *  fallback limit when sent. */
    clashNotice?: true;
  },
): Promise<PlanMailOutcome> {
  // Before the reserve: a failed read must leave no marker, or every retry is
  // deduped onto an email that never went out (deliverConfirmation).
  const actor = args.actor && args.actor !== args.owner ? args.actor : null;
  const recipient = args.mailTo === "actor" && actor ? actor : args.owner;
  const to = await ownerNotificationEmail(env.DB, recipient);
  const now = new Date();
  const rowId = crypto.randomUUID();
  const reserved = await reserveConfirmation(env.DB, {
    id: rowId,
    owner_subject: args.owner,
    op: PLAN_COMMIT_MAIL_OP,
    // One email per plan per recipient: the owner's copy dedupes on the hash
    // alone (whoever triggered it), a copy mailed to a delegate also on them.
    payload: canonicalJson({
      plan_hash: args.planHash,
      ...(recipient !== args.owner ? { to: recipient } : {}),
      ...(args.clashNotice ? { notice: "unresolved_clash" } : {}),
    }),
    summary: "{}",
    created_at: now.toISOString(),
    expires_at: args.expiresAt,
    actor_subject: actor,
  }, now);
  if (reserved.kind === "existing") {
    console.log("plan_mail_deduped", { op: args.logOp, plan_hash: args.planHash });
    return { kind: "duplicate", expiresAt: reserved.row.expires_at };
  }
  if (reserved.kind === "capped") {
    console.warn("confirm_action_capped", { op: args.logOp });
    return { kind: "capped" };
  }
  const delivered = await deliverConfirmation(env, {
    owner: args.owner,
    capKey: actor ?? args.owner,
    to,
    rowId,
    logOp: args.logOp,
    viaProvider: args.viaProvider,
    viaSystem: args.viaSystem,
  });
  if (delivered && args.clashNotice) await consumePendingAction(env.DB, rowId, args.owner, new Date());
  return delivered ? { kind: "sent" } : { kind: "undeliverable" };
}
