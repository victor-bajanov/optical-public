// The empty-diff unresolved-clash notice (plan
// internal design notes G-D18): one sender for the
// webhook replan, replanNow and the Monday cron (card G28). The claims it
// holds are clash-notice.ts's.
import type { Env } from "../env";
import type { NotificationProvider } from "../providers/notification-provider";
import type { ResolveResult } from "../planning/resolve-internal";
import type { PlanDiff } from "../diff/compute-diff";
import { buildReplanEmailModel, type Trigger } from "../diff/email-model";
import { replanModelInputs } from "../diff/load-titles";
import { sendPlanAcceptEmailOnce, type PlanMailOutcome } from "../confirm/plan-mail";
import { ownerNotificationEmail } from "../db/owner-email";
import { ACCEPT_TTL_SECONDS } from "../planning/accept-ttl";
import { unresolvedClashRemedy } from "../diff/render-diff-calendar";
import { formatLocalDate, formatLocalTime } from "../diff/format-local";
import { claimClashNotices, sendHoldingClaims } from "./clash-notice";
import { MS_PER_SECOND } from "./config";

/** How an empty-diff week's unresolved-clash notice went (G-D18): absent when
 *  there was no new clash to mail (or on a dry run). */
export interface ClashNoticeOutcome {
  sent: boolean;
  /** dedupeMail only: why the notice didn't go out. */
  mailSkipped?: "duplicate" | "too_many_pending_actions" | "undeliverable";
}

/** A plan-mail outcome that counts as the clash having been mailed: sent, or
 *  this very plan (whose warnings hold it) mailed before. */
export const mailDelivered = (m: PlanMailOutcome): boolean => m.kind === "sent" || m.kind === "duplicate";

export const mailSkippedOf = (m: PlanMailOutcome): ClashNoticeOutcome["mailSkipped"] =>
  m.kind === "capped" ? "too_many_pending_actions" : m.kind === "sent" ? undefined : m.kind;

export interface ClashNoticeArgs {
  env: Env;
  notify: NotificationProvider;
  accountEmail: string;
  /** replanNow only: send through the plan-mail path (cap, system fallback).
   *  Webhook pushes and the Monday cron leave it off. */
  dedupeMail: boolean;
  mailActor?: string;
  tz: string;
  trigger: Trigger;
  result: Extract<ResolveResult, { kind: "ok" }>;
  diff: PlanDiff;
}

/** G-D18: the unresolved-clash notice for a week whose plan has nothing else
 *  to accept. Mailed only when a clash is new (its fingerprint differs from
 *  the row's warned_fingerprint, claimed before the send and released if it
 *  doesn't go); no accept link, since there is no plan to accept (its row is
 *  already deleted). Mail to the user: the outbound cap doesn't count it.
 *  replanNow (dedupeMail) sends it through the plan-mail path, so it counts
 *  toward the cap and system-fallback limit like any replanNow mail (its
 *  marker is its own, consumed once sent); the fallback carries static copy
 *  and the meetings' local start times, never a title. The webhook push and
 *  the Monday cron (no dedupeMail) send it through the provider only, with no
 *  system fallback. Null when nothing was new, or when the notice failed:
 *  the claims are released, the failure is logged by error name only
 *  (clash_notice_failed), and the caller carries on as for a quiet no-op
 *  week; the next resolve retries it. */
export async function mailClashNotice(args: ClashNoticeArgs): Promise<ClashNoticeOutcome | null> {
  try {
    return await sendClashNotice(args);
  } catch (e) {
    console.warn("clash_notice_failed", { error: e instanceof Error ? e.name : typeof e });
    return null;
  }
}

async function sendClashNotice(args: ClashNoticeArgs): Promise<ClashNoticeOutcome | null> {
  const { env, notify, accountEmail, dedupeMail, mailActor, tz, trigger, result, diff } = args;
  const claimed = await claimClashNotices(env.DB, accountEmail, result.unresolvedClashes ?? []);
  if (claimed.length === 0) return null;
  const opts = { planHash: result.planHash };
  const meetingFind = env.MEETING_FIND_ENABLED === "true";
  const model = async () => buildReplanEmailModel({
    diff,
    titles: {},
    priorEvents: result.priorEvents,
    proposedSchedule: result.body.schedule,
    externalEvents: result.externalEvents,
    window: result.body.window,
    tz,
    trigger,
    warnings: result.body.warnings ?? [],
    meetingTaskIds: result.meetingTaskIds,
    meetingFindEnabled: meetingFind,
    ...(await replanModelInputs(env, accountEmail, result)),
  });
  if (!dedupeMail) {
    await sendHoldingClaims(env.DB, accountEmail, claimed, async () => {
      const to = await ownerNotificationEmail(env.DB, accountEmail);
      await notify.sendReplanNotification(to, await model(), opts);
    });
    return { sent: true };
  }
  const mailed = await sendHoldingClaims(env.DB, accountEmail, claimed, async () => {
    const m = await model();
    const starts = await clashStarts(env.DB, accountEmail, result, claimed);
    return sendPlanAcceptEmailOnce(env, {
      owner: accountEmail,
      ...(mailActor ? { actor: mailActor } : {}),
      planHash: result.planHash,
      expiresAt: new Date(Date.now() + ACCEPT_TTL_SECONDS * MS_PER_SECOND).toISOString(),
      logOp: "replanNow",
      viaProvider: (to) => notify.sendReplanNotification(to, m, opts),
      viaSystem: clashNoticeSystemMail(meetingFind, starts.map((iso) => `${formatLocalDate(iso, tz)} at ${formatLocalTime(iso, tz)}`)),
      clashNotice: true,
    });
  }, mailDelivered);
  const mailSkipped = mailSkippedOf(mailed);
  return mailSkipped === undefined ? { sent: true } : { sent: false, mailSkipped };
}

/** The system-mailer fallback of the clash notice: static copy and the
 *  remedy, no titles (none go through the third-party mailer). */
const clashNoticeSystemMail = (meetingFind: boolean, when: string[]): { subject: string; text: string } => ({
  subject: "A meeting on your calendar has an unresolved clash",
  text:
    "Optical couldn't find a time this week that works for everyone for " +
    (when.length === 0 ? "one of your meetings" : `your meeting${when.length > 1 ? "s" : ""} on ${when.join(" and ")}`) +
    ", so it has an unresolved clash.\n\n" +
    `${unresolvedClashRemedy(meetingFind)}\n`,
});

/** The claimed clashes' meetings' current starts (ISO), for the fallback
 *  mail: the plan's own entry for the meeting row, else (a frozen found
 *  meeting is external busy time) its event among the resolve's external
 *  events, matched by the row's source.external_id. Unknown ones are left
 *  out. Sorted. */
async function clashStarts(
  db: D1Database,
  owner: string,
  result: Extract<ResolveResult, { kind: "ok" }>,
  claimed: readonly { taskId: string }[],
): Promise<string[]> {
  const starts: string[] = [];
  for (const { taskId } of claimed) {
    const entry = result.body.schedule.find((e) => e.task_id === taskId) ?? result.priorEvents.find((e) => e.task_id === taskId);
    if (entry) { starts.push(entry.start); continue; }
    const row = await db
      .prepare("SELECT json_extract(body, '$.source.external_id') AS ext FROM tasks WHERE id = ? AND owner_subject = ?")
      .bind(taskId, owner)
      .first<{ ext: string | null }>();
    const event = row?.ext ? result.externalEvents.find((e) => e.id === row.ext) : undefined;
    if (event) starts.push(event.start);
  }
  return starts.sort((a, b) => Date.parse(a) - Date.parse(b));
}
