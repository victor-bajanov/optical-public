import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { CalendarProvider } from "../providers/calendar-provider";
import type { NotificationProvider } from "../providers/notification-provider";
import { getCalendarSync, saveSyncToken, getCalendarSyncByChannelId, PRIMARY_CALENDAR_ID } from "../db/calendar-sync";
import { timingSafeEqual } from "../auth/timing-safe";
import { runResolve, type ResolveArgs, type ResolveResult } from "../planning/resolve-internal";
import { computePlanDiff, type PlanBody } from "../diff/compute-diff";
import { buildReplanEmailModel, type ReplanEmailModel } from "../diff/email-model";
import { loadTitleMap, replanModelInputs } from "../diff/load-titles";
import { attachRenderSnapshot, deleteProposedPlan, getCommittedDroppedForWeek, getCommittedPlansForSubject, getLivePlanWindows, updateCommittedPlanBodyStmt } from "../planning/proposed-plans";
import { computeMovedPlanPatch, reconcileMovedTask, type PatchablePlanBody } from "../planning/manual-move-writeback";
import { signCapabilityWithEnv } from "../auth/capability";
import { identityAnchorTag } from "../auth/identity-rebind";
import { ACCEPT_TTL_SECONDS } from "../planning/accept-ttl";
import { localWeekWindow } from "../planning/datetime";
import { eventBucketInstant } from "../planning/busy-blocks";
import { getDoneColorId, getHomeTz } from "../db/users";
import { getDoneTaskIds } from "../db/tasks";
import { loadCompletionsByTask } from "../db/chunk-completions";
import { applyManualMoveStmt, getTaskRow } from "../db/d1";
import { debugLog } from "../log";
import { detectBookingDeclines } from "../booking/decline-cancel";
import { externaliseUnprovenChunks } from "../planning/scheduler-chunks";
import { SCHEDULER_CHUNK_ID_KEY } from "../providers/types";
import type { Change, CalendarEvent } from "../providers/types";
import { D } from "../schema/descriptions";
import { sendPlanAcceptEmailOnce } from "../confirm/plan-mail";
import { ownerNotificationEmail } from "../db/owner-email";
import { claimClashNotices, sendHoldingClaims } from "../group-moves/clash-notice";
import { mailClashNotice, mailDelivered, mailSkippedOf, type ClashNoticeOutcome } from "../group-moves/clash-mail";

type AppVars = { calendarProvider: CalendarProvider; notificationProvider: NotificationProvider };

export interface MountOptions {
  // Retained for compatibility; the webhook handler no longer uses this for
  // routing — owner is derived from x-goog-channel-id → calendar_sync lookup.
  accountEmail?: string;
  windowMinutes?: number;
}

// Floor of the horizon for the fallback FULL fetch (no prior sync token, or
// the provider invalidated it). The full fetch reaches further when the
// subject has a live plan further out: to the latest live plan's window end
// (fullFetchScope), capped at MAX_DETECT_DAYS. It bounds change *detection*
// only — the resolve window is derived per-event from localWeekWindow, so the
// normal incremental path (which returns changes regardless of date) is
// unaffected by either value.
const DEFAULT_DETECT_DAYS = 7;
const MAX_DETECT_DAYS = 56;
const DAY_MS = 24 * 3600 * 1000;

/** What a full fetch reads and may replan. A full resync that stopped at
 *  now + 7d never saw a change in a later planned week, so that week's plan
 *  went stale (delegation-smoke P37, dev 2026-11-03).
 *  - `detectEnd`: the later of now + windowDays (the floor) and the latest
 *    window end among the subject's live (pending or committed) plans that
 *    haven't ended, the latter capped at now + MAX_DETECT_DAYS.
 *  - `floorMs` / `liveWindows`: a full fetch reports every event in its range
 *    as changed, so past the floor only weeks a live plan covers may be
 *    replanned (keepWeek). A gap week between two planned weeks has nothing
 *    of Optical's to go stale, and resolving it would mail a proposal nobody
 *    asked for. */
interface FullFetchScope {
  detectEnd: string;
  floorMs: number;
  liveWindows: { start: string; end: string }[];
}

async function fullFetchScope(env: Env, accountEmail: string, nowMs: number, windowDays: number): Promise<FullFetchScope> {
  const floorMs = nowMs + windowDays * DAY_MS;
  const liveWindows = await getLivePlanWindows(env.DB, accountEmail, new Date(nowMs));
  const latestMs = liveWindows.reduce((m, w) => Math.max(m, Date.parse(w.end)), Number.NEGATIVE_INFINITY);
  const planMs = Number.isFinite(latestMs) ? Math.min(latestMs, nowMs + MAX_DETECT_DAYS * DAY_MS) : floorMs;
  return { detectEnd: new Date(Math.max(floorMs, planMs)).toISOString(), floorMs, liveWindows };
}

/** Full fetch only: a bucketed week is replanned when it starts before the
 *  floor (today's behaviour) or a live plan's window starts in it. */
function keepWeek(scope: FullFetchScope, liveWeekStarts: Set<number>, week: { start: string }): boolean {
  const startMs = Date.parse(week.start);
  return startMs < scope.floorMs || liveWeekStarts.has(startMs);
}

export const isSchedulerOwned = (e: CalendarEvent): boolean =>
  Boolean(e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY]);

export interface ReplanArgs {
  env: Env;
  calendar: CalendarProvider;
  notify: NotificationProvider;
  accountEmail: string;
  oauthIssuer: string;
  dryRun?: boolean;
  // When true, skip the incremental-fetch short-circuit and always resolve.
  // Used by /admin/replan-now to exercise the flow without an external event.
  forceResolve?: boolean;
  windowDays?: number;
  // Optional override for the invite title used in the email subject.
  triggerInviteTitle?: string;
  // Decision L: replanNow only. Send each plan's accept email at most once
  // while its link is live, counted toward the owner's decision-K live cap
  // and system-fallback limit (confirm/plan-mail.ts). Webhook pushes and the
  // Monday cron leave it off: they mail on every real calendar change.
  dedupeMail?: boolean;
  // replanNow only, delegated access: the delegate who called replanNow for
  // the owner (`calendar` is then the delegate's own pair). The accept email
  // still goes to the owner; its marker records the actor and counts against
  // the actor's limits (confirm/plan-mail.ts). Each week's resolve is told
  // too (ResolveArgs.actor: the audit actor of a group-cost placement).
  // Webhook pushes and the crons never set it.
  mailActor?: string;
  // Test seam: the per-week resolve (default runResolve).
  resolve?: (args: ResolveArgs) => Promise<ResolveResult>;
}

export type { ClashNoticeOutcome } from "../group-moves/clash-mail";

export type ReplanResult =
  | { kind: "no_changes"; nextSyncToken: string | null }
  | { kind: "no_diff"; notice?: ClashNoticeOutcome }
  | { kind: "unsat"; unsatCore: unknown }
  | { kind: "solver_error"; status: number; detail: string }
  | {
      kind: "replanned";
      planHash: string;
      sent: boolean;
      model: ReplanEmailModel;
      /** dedupeMail only: why no email went out (absent when sent or dry run). */
      mailSkipped?: "duplicate" | "too_many_pending_actions" | "undeliverable";
    };

/** A calendar week to re-resolve, plus a representative human invite title for
 *  the diff email subject. Keyed elsewhere by window.start. */
interface AffectedWeek {
  window: { start: string; end: string };
  inviteTitle: string;
  /** inviteTitle is the user's own text (O9.6 API redaction keeps it). */
  inviteOrganizedBySelf: boolean;
  /** The triggering event is private (decision 37); a caller title never is. */
  invitePrivate?: boolean;
  triggerEventIds: string[];
}

/** Significance order for picking the result to report when a debounced burst
 *  touches several weeks. Higher wins; errors surface over a quiet replan so
 *  the DO log and /admin/replan-now don't hide a failure. */
const RESULT_RANK: Record<ReplanResult["kind"], number> = {
  solver_error: 4,
  unsat: 3,
  replanned: 2,
  no_diff: 1,
  no_changes: 0,
};

/** RESULT_RANK, with a no_diff that carried an unresolved-clash notice
 *  (G-D18) above a bare one, so the mail it sent is what gets reported. */
const resultRank = (r: ReplanResult): number =>
  r.kind === "no_diff" && r.notice !== undefined ? RESULT_RANK.no_diff + 0.5 : RESULT_RANK[r.kind];

/**
 * Runs the webhook replan flow without HTTP framing. Shared by the real
 * Google-driven webhook route and the /admin/replan-now developer trigger.
 *
 * The resolve window is derived per-changed-event from the LOCAL week that
 * event falls in (see localWeekWindow), not a fixed forward window. A schedule
 * lives weeks ahead, so a fixed [now,+7d) window was empty and silently
 * produced no diff/email (bug 2026-05-26). A debounced burst spanning several
 * weeks re-resolves each distinct week.
 */
export async function runWebhookReplan(args: ReplanArgs): Promise<ReplanResult> {
  const {
    env,
    calendar,
    notify,
    accountEmail,
    oauthIssuer,
    dryRun = false,
    forceResolve = false,
    windowDays = DEFAULT_DETECT_DAYS,
    triggerInviteTitle,
    dedupeMail = false,
    mailActor,
    resolve = runResolve,
  } = args;

  const sync = await getCalendarSync(env.DB, accountEmail, PRIMARY_CALENDAR_ID);

  let newSyncToken: string | null = sync?.next_sync_token ?? null;
  // Human (non-scheduler-owned) events that changed. Deletes carry no time and
  // cannot be bucketed into a week, so — as before — they do not trigger a replan.
  let changedEvents: CalendarEvent[] = [];
  const nowMs = Date.now();
  const detectStart = new Date(nowMs).toISOString();
  // Set on the full-fetch paths only; the incremental path never consults it.
  let fullScope: FullFetchScope | undefined;

  // Raw events from whichever fetch branch ran, BEFORE the scheduler-owned
  // filter — debugLog reports both so a color-change push is visible as
  // raw=1/sched_owned=true → changed=0 (filtered → no_changes), the exact
  // shape that explains "done-by-color does not self-trigger a resolve".
  let fetchPath: string;
  let rawEvents: CalendarEvent[] = [];
  // Ids the provider reported deleted (incremental `delete` changes carry no
  // event body). Not a replan signal (see changedEvents), but booking-page
  // release needs them (SR-31).
  let deletedEventIds: string[] = [];
  if (sync?.next_sync_token) {
    const incremental = await calendar.fetchIncrementalChanges(sync.next_sync_token);
    if (incremental.syncTokenInvalidated) {
      fetchPath = "full_resync";
      fullScope = await fullFetchScope(env, accountEmail, nowMs, windowDays);
      const full = await calendar.fetchEventsInWindow(detectStart, fullScope.detectEnd);
      newSyncToken = full.nextSyncToken;
      rawEvents = full.events;
    } else {
      fetchPath = "incremental";
      newSyncToken = incremental.nextSyncToken;
      rawEvents = incremental.changes
        .filter((ch: Change): ch is Extract<Change, { kind: "upsert" }> => ch.kind === "upsert")
        .map((ch) => ch.event);
      deletedEventIds = incremental.changes
        .filter((ch: Change): ch is Extract<Change, { kind: "delete" }> => ch.kind === "delete")
        .map((ch) => ch.eventId);
    }
  } else {
    fetchPath = "full_notoken";
    fullScope = await fullFetchScope(env, accountEmail, nowMs, windowDays);
    const full = await calendar.fetchEventsInWindow(detectStart, fullScope.detectEnd);
    newSyncToken = full.nextSyncToken;
    rawEvents = full.events;
  }
  // Unproven legacy chunks (unstamped, task not a tasks row here) are ordinary
  // busy time to resolve (runResolve applies the same externaliseUnprovenChunks
  // to its window read), so a change to one is an ordinary external change
  // here too: it replans its week instead of being filtered as our own echo.
  rawEvents = await externaliseUnprovenChunks(env.DB, accountEmail, rawEvents);
  // Scheduler-owned events are normally filtered out (feedback-loop guard), BUT
  // a chunk painted the user's DONE color is a real signal — it is how the user
  // marks a task finished. Let those through so the recolour triggers its week's
  // resolve, where the done-scan (resolve-internal) flips the task to 'done'.
  // Without this, a pure done-recolour is changed=0 → no_changes → the scan
  // never runs, so done-by-color only worked as a side effect of some OTHER
  // change resolving that week (prod bug 2026-06-04).
  // The discriminator is the task's D1 done-state, applied symmetrically: a
  // done-colored chunk passes only when the task is NOT yet done (a fresh user
  // done-paint), and a non-done-colored chunk passes only when the task IS done
  // (the symmetric "un-done" tomato→banana repaint). A done-colored chunk whose
  // task is already done is OUR OWN recolor echo (the PATCH-done handler) and is
  // dropped — that is the case the unified rule below resolves.
  // Provider-shaped floor under users.done_color_id, above env.DONE_COLOR_ID
  // (Card H) — a NULL row on a Microsoft-provider subject must resolve to
  // "Optical Done", not Google's numeric env default, or the pinhole below
  // never recognises a real category repaint as a signal.
  const doneColorId = await getDoneColorId(env.DB, accountEmail, calendar.defaultDoneColorId ?? env.DONE_COLOR_ID ?? "");
  // Extract a chunk's task_id from its scheduler chunk id (everything before the
  // last '#', or the whole id when there is none), mirroring the done-scan.
  const taskIdOf = (e: CalendarEvent): string => {
    const chunkId = e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY] ?? "";
    const hash = chunkId.lastIndexOf("#");
    return hash === -1 ? chunkId : chunkId.slice(0, hash);
  };
  // One batched D1 read over ALL scheduler-owned candidates gives their done
  // state; a pure external change set queries D1 zero times (empty-set path).
  const schedulerCandidates = rawEvents.filter(isSchedulerOwned);
  const doneInDb =
    schedulerCandidates.length === 0
      ? new Set<string>()
      : await getDoneTaskIds(env.DB, accountEmail, schedulerCandidates.map(taskIdOf));

  // Chunk ids with a CONFIRMED completion record (color_confirmed_at set). A
  // non-done-colored chunk that carries one is a per-chunk UN-PAINT — the user
  // reverting a recorded chunk, including on a still-pending partially-completed
  // task. The task-level doneInDb set misses these (the task is not status=done),
  // so the evidence-gated revive in runResolve would never be triggered.
  const confirmedChunkIds = new Set<string>();
  if (schedulerCandidates.length > 0) {
    const byTask = await loadCompletionsByTask(env.DB, accountEmail, schedulerCandidates.map(taskIdOf));
    for (const rows of byTask.values()) {
      for (const row of rows) if (row.color_confirmed_at) confirmedChunkIds.add(row.chunk_id);
    }
  }

  // Unified pinhole. A scheduler-owned event is a real signal only when:
  //  - it is painted the done color AND its task is NOT yet done  → a fresh
  //    user done-paint that the done-scan must act on; OR
  //  - it is NOT done-colored AND its task IS currently done      → a tomato→
  //    banana repaint, i.e. the un-done revive signal (pinhole b); OR
  //  - it is NOT done-colored AND THIS chunk has a CONFIRMED completion record
  //    → a per-chunk un-paint, the user reverting a single recorded chunk. This
  //    fires even on a still-pending partially-completed task (only some chunks
  //    recorded), which the task-level doneInDb set misses; without it the
  //    evidence-gated per-chunk revive in runResolve would never be triggered
  //    from the live webhook (bug 2026-06-15). Echo-safe: the DC1-undo (PATCH
  //    done→pending) DELETES the completion records BEFORE repainting chunks to
  //    the create color, and a freshly committed chunk has no record, so neither
  //    create-color repaint is in confirmedChunkIds → both stay non-signals.
  // A done-colored chunk whose task is already done is OUR OWN recolor echo
  // (the PATCH-done handler) and is dropped. Everything else scheduler-owned is
  // filtered by the feedback-loop guard.
  const isSignal = (e: CalendarEvent): boolean => {
    if (!isSchedulerOwned(e)) return true;
    const tid = taskIdOf(e);
    const doneColored = doneColorId !== "" && e.colorId === doneColorId;
    if (doneColored) return !doneInDb.has(tid); // fresh done-paint (unless our echo)
    // NOT done-colored → un-paint signal when the task is fully done (revert of a
    // done task) OR this specific chunk has a confirmed completion record (a
    // per-chunk un-paint, incl. a partially-completed pending task).
    const chunkId = e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY] ?? "";
    return doneInDb.has(tid) || confirmedChunkIds.has(chunkId);
  };
  changedEvents = rawEvents.filter(isSignal);
  const undoneCount = changedEvents.filter(
    (e) => isSchedulerOwned(e) && !(doneColorId !== "" && e.colorId === doneColorId),
  ).length;

  // Booking-page decline detection (internal design notes,
  // Card C) and deleted-event release (SR-31). Purely additive: it only ever
  // writes `bookings.cancel_pending_at` — for optical_booking-tagged events
  // among the SAME changed-event list the replan below uses, and for
  // booking rows whose event the provider reports gone (a `delete` change,
  // or an item in the cancelled shape; the second list is empty on Google's
  // full fetch, which asks for showDeleted=false). It never touches isSignal
  // or the scheduler-owned filter above.
  //
  // Placement: BEFORE the zero-changes early return below. A delete-only
  // delivery (the owner removing a booking's event) has an empty changed
  // list, so detection placed after that return would never see it. A
  // decline is an upsert, so its delivery was never empty: moving detection
  // here changes nothing for declines.
  //
  // Isolated in its own try/catch in the OTHER direction only: a detection
  // failure must never break the replan, but a replan failure below is
  // allowed to propagate as usual — this catch does not, and must not,
  // shield anything past this point.
  try {
    // A cancelled-shape item is in changedEvents (a booking's event is never
    // scheduler-owned, so isSignal keeps it) and detectBookingDeclines treats
    // it as gone itself; only the bodiless deletes are passed separately.
    await detectBookingDeclines(env.DB, accountEmail, changedEvents, new Date(), deletedEventIds);
  } catch (err) {
    debugLog(env, "dbg_webhook_decline_detect_error", {
      owner: accountEmail,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  debugLog(env, "dbg_webhook_fetch", {
    owner: accountEmail,
    path: fetchPath,
    ...(fullScope ? { detectEnd: fullScope.detectEnd } : {}),
    raw: rawEvents.length,
    changed: changedEvents.length,
    undone: undoneCount,
    forceResolve,
    events: rawEvents.map((e) => ({
      id: e.id,
      summary: e.summary,
      start: e.start,
      sched_owned: isSchedulerOwned(e),
      colorId: e.colorId,
    })),
  });

  // Manual-move write-back. A hand-dragged scheduler-owned event must (1) update
  // the churn baseline (the committed plan that CONTAINS the chunk — not just the
  // latest, X5) so the next replan isn't biased to revert, and (2) drag the task's
  // own surfaces along: re-stamp scheduled_for and reconcile constraints, since a
  // drag is authoritative intent — earliest_start lowers to the drop (X6), pinned_at
  // moves to it (L6). All writes land in ONE atomic db.batch() (X4): a failure rolls
  // every surface back, so re-delivery sees changed=true and heals. D1 write only —
  // never triggers a replan. See
  // internal design notes.
  if (schedulerCandidates.length > 0) {
    const nowMs = Date.parse(new Date().toISOString());
    // Bounded scan, then drop fully-elapsed weeks (their churn baseline is never
    // resolved against again — runResolve short-circuits on isWeekFullyPast). A plan
    // with no parseable window can't be proven past, so it is kept.
    const plans = (await getCommittedPlansForSubject(env.DB, accountEmail)).filter((p) => {
      const w = p.body.window as { end?: string } | undefined;
      const endMs = w?.end ? Date.parse(w.end) : NaN;
      return !Number.isFinite(endMs) || endMs >= nowMs;
    });

    const planPatches: { plan_hash: string; body: PatchablePlanBody }[] = [];
    const movedTarget = new Map<string, string>(); // task_id → earliest moved start across plans
    for (const plan of plans) {
      const patch = computeMovedPlanPatch(plan.body as unknown as PatchablePlanBody, schedulerCandidates);
      if (!patch.changed) continue;
      planPatches.push({ plan_hash: plan.plan_hash, body: patch.body });
      const movedSet = new Set(patch.movedTaskIds);
      for (const entry of patch.body.schedule) {
        if (!movedSet.has(entry.task_id)) continue;
        const cur = movedTarget.get(entry.task_id);
        if (cur === undefined || Date.parse(entry.start) < Date.parse(cur)) {
          movedTarget.set(entry.task_id, entry.start);
        }
      }
    }

    if (movedTarget.size > 0) {
      const movedNow = new Date().toISOString();
      const stmts: D1PreparedStatement[] = planPatches.map((p) =>
        updateCommittedPlanBodyStmt(env.DB, p.plan_hash, accountEmail, p.body),
      );
      // Read-modify-write on each moved task's body. This is the X7 non-atomicity
      // class (no version predicate); a concurrent PATCH/commit between this read and
      // the batch can be clobbered. Deliberately left to X7's fix — see the X7 entry
      // in docs/fable-review.md. N is tiny (chunks moved in one delivery), so the
      // sequential reads are fine.
      for (const [taskId, newStart] of movedTarget) {
        const row = await getTaskRow<Record<string, unknown>>(env.DB, accountEmail, taskId);
        if (!row || row.status === "done" || row.status === "cancelled") continue;
        const { scheduledFor, bodyPatch } = reconcileMovedTask(row.body, newStart);
        const nextBody = bodyPatch ? { ...row.body, ...bodyPatch } : row.body;
        stmts.push(applyManualMoveStmt(env.DB, accountEmail, taskId, scheduledFor, nextBody, movedNow));
      }
      await env.DB.batch(stmts);
      debugLog(env, "dbg_webhook_move_writeback", {
        owner: accountEmail,
        plans: planPatches.length,
        movedTasks: movedTarget.size,
      });
    }
  }

  if (changedEvents.length === 0 && !forceResolve) {
    debugLog(env, "dbg_webhook_no_changes", { owner: accountEmail, path: fetchPath });
    if (newSyncToken) {
      await storeWebhookSyncToken(env, accountEmail, newSyncToken);
    }
    return { kind: "no_changes", nextSyncToken: newSyncToken };
  }

  // Bucket the changed events into the distinct local weeks they touch. The
  // first event seen in a week supplies that week's email subject title.
  // Weeks are the subject's own local Mon–Mon (effective tz: home_tz, else
  // SCHEDULER_TZ) — the same tz resolve, supersede, the baselines and accept
  // bucket in, so every consumer agrees on which week a window belongs to.
  const tz = await getHomeTz(env.DB, accountEmail, env.SCHEDULER_TZ);
  // Full fetch only: the local weeks (same tz) the live plans' windows start in.
  const liveWeekStarts = new Set<number>();
  for (const w of fullScope?.liveWindows ?? []) {
    liveWeekStarts.add(Date.parse(localWeekWindow(w.start, tz).start));
  }
  const weeks = new Map<string, AffectedWeek>();
  const skippedWeeks = new Set<string>();
  for (const e of changedEvents) {
    // An all-day event buckets by its floating date, not its UTC-midnight
    // instant (which is the previous local day west of UTC).
    const window = localWeekWindow(eventBucketInstant(e, tz), tz);
    if (fullScope && !keepWeek(fullScope, liveWeekStarts, window)) {
      skippedWeeks.add(window.start);
      continue;
    }
    const existing = weeks.get(window.start);
    if (existing) {
      existing.triggerEventIds.push(e.id);
    } else {
      weeks.set(window.start, {
        window,
        inviteTitle: triggerInviteTitle ?? e.summary,
        // A caller-supplied title is the caller's own text; else the event's.
        inviteOrganizedBySelf: triggerInviteTitle !== undefined || e.organizer?.self === true,
        ...(triggerInviteTitle === undefined && e.private === true ? { invitePrivate: true } : {}),
        triggerEventIds: [e.id],
      });
    }
  }
  if (skippedWeeks.size > 0) {
    debugLog(env, "dbg_webhook_unplanned_weeks_skipped", { owner: accountEmail, path: fetchPath, weeks: [...skippedWeeks] });
  }
  if (weeks.size === 0 && !forceResolve) {
    // Full fetch whose only changes fall in unplanned weeks past the floor.
    if (newSyncToken) {
      await storeWebhookSyncToken(env, accountEmail, newSyncToken);
    }
    return { kind: "no_changes", nextSyncToken: newSyncToken };
  }
  if (weeks.size === 0) {
    // forceResolve with no detected human change → resolve the current week.
    const window = localWeekWindow(detectStart, tz);
    weeks.set(window.start, { window, inviteTitle: triggerInviteTitle ?? "manual replan", inviteOrganizedBySelf: true, triggerEventIds: [] });
  }

  debugLog(env, "dbg_webhook_weeks", {
    owner: accountEmail,
    count: weeks.size,
    weeks: [...weeks.values()].map((w) => ({
      start: w.window.start,
      end: w.window.end,
      triggers: w.triggerEventIds,
    })),
  });

  const results: ReplanResult[] = [];
  for (const week of weeks.values()) {
    results.push(
      await resolveWeek({ env, calendar, notify, accountEmail, oauthIssuer, dryRun, week, tz, dedupeMail, mailActor, resolve }),
    );
  }

  // Persist the webhook-derived sync token AFTER the resolves, since runResolve
  // also writes calendar_sync.next_sync_token from its own fetchEventsInWindow call.
  if (newSyncToken) {
    await storeWebhookSyncToken(env, accountEmail, newSyncToken);
  }

  // Report the most significant outcome across the weeks (errors over replans
  // over no-ops). Per-week emails have already been sent as a side effect.
  return results.reduce((a, b) => (resultRank(b) > resultRank(a) ? b : a));
}

/** The replan's sync-token save, guarded against the offboard race
 *  (saveSyncToken): a replan still running when the subject's offboard lands
 *  writes nothing, logs one line and returns as usual. */
async function storeWebhookSyncToken(env: Env, accountEmail: string, token: string): Promise<void> {
  if (!(await saveSyncToken(env.DB, accountEmail, PRIMARY_CALENDAR_ID, token))) {
    console.info("sync_token_save_skipped", { owner: accountEmail, path: "webhook" });
  }
}

/** Resolve one week and, if the plan differs from the calendar, email a diff
 *  with an accept link; if it doesn't but the resolve found an unresolved
 *  clash not yet mailed, email that alone (G-D18). The per-week unit of
 *  runWebhookReplan. */
async function resolveWeek(args: {
  env: Env;
  calendar: CalendarProvider;
  notify: NotificationProvider;
  accountEmail: string;
  oauthIssuer: string;
  dryRun: boolean;
  week: AffectedWeek;
  /** The subject's effective tz — the tz that produced `week.window`. */
  tz: string;
  dedupeMail: boolean;
  mailActor?: string;
  resolve: (args: ResolveArgs) => Promise<ResolveResult>;
}): Promise<ReplanResult> {
  const { env, calendar, notify, accountEmail, oauthIssuer, dryRun, week, tz, dedupeMail, mailActor, resolve } = args;

  const result = await resolve({
    env,
    calendar,
    windowStart: week.window.start,
    windowEnd: week.window.end,
    accountEmail,
    trigger: "webhook",
    ...(mailActor ? { actor: mailActor } : {}),
  });

  if (result.kind === "unsat") {
    return { kind: "unsat", unsatCore: result.unsatCore };
  }
  if (result.kind === "solver_error") {
    return { kind: "solver_error", status: result.status, detail: result.detail };
  }

  // Drop baseline = the last accepted plan's dropped set for this calendar
  // week (however its window was anchored), so a task already dropped there
  // and still dropped is not re-emailed (2026-07-07). `tz` is the subject tz
  // that produced this window (above), and the churn baseline buckets it the
  // same way — the two baselines must agree on which plan they are reading.
  const committedDropped = await getCommittedDroppedForWeek(env.DB, accountEmail, result.body.window.start, tz, env.SCHEDULER_TZ);
  const baseline: PlanBody = {
    schedule: result.priorEvents,
    dropped: committedDropped,
    window: result.body.window,
  };
  const diff = computePlanDiff(result.body as unknown as PlanBody, baseline);
  const clashes = result.unresolvedClashes ?? [];
  const trigger = {
    kind: "webhook" as const, inviteTitle: week.inviteTitle, inviteOrganizedBySelf: week.inviteOrganizedBySelf,
    ...(week.invitePrivate ? { invitePrivate: true as const } : {}),
  };

  if (diff.isEmpty) {
    // No-op replan: drop the row runResolve just inserted. Leaving it pending
    // would never be emailed yet would later surface as the "latest pending"
    // plan on the accept page (bare Accept button, no body). See the internal backlog.
    await deleteProposedPlan(env.DB, result.planHash, accountEmail);
    if (dryRun || clashes.length === 0) return { kind: "no_diff" };
    const notice = await mailClashNotice({ env, notify, accountEmail, dedupeMail, mailActor, tz, trigger, result, diff });
    return notice ? { kind: "no_diff", notice } : { kind: "no_diff" };
  }

  const ids = Array.from(new Set([
    ...result.body.schedule.map((e) => e.task_id),
    ...baseline.schedule.map((e) => e.task_id),
    ...result.body.dropped.map((d) => d.task_id),
  ]));
  const titles = await loadTitleMap(env.DB, accountEmail, ids);
  const privacy = await replanModelInputs(env, accountEmail, result);

  const cap = await signCapabilityWithEnv(
    {
      planHash: result.planHash, subject: accountEmail, purpose: "accept", ttlSeconds: ACCEPT_TTL_SECONDS, window: result.body.window,
      anchor: await identityAnchorTag(env, accountEmail),
    },
    env,
  );
  const acceptUrl = `${oauthIssuer}/v1/plans/${result.planHash}/accept?t=${encodeURIComponent(cap)}`;

  const model = buildReplanEmailModel({
    diff,
    titles,
    priorEvents: result.priorEvents,
    proposedSchedule: result.body.schedule,
    externalEvents: result.externalEvents,
    window: result.body.window,
    tz,
    trigger,
    triggerEventIds: week.triggerEventIds,
    warnings: result.body.warnings ?? [],
    meetingTaskIds: result.meetingTaskIds,
    meetingFindEnabled: env.MEETING_FIND_ENABLED === "true",
    ...privacy,
  });
  await attachRenderSnapshot(env.DB, result.planHash, model);

  if (dryRun) return { kind: "replanned", planHash: result.planHash, sent: false, model };
  // The plan is mailed whatever its clashes (as before G-D18); the send claims
  // the ones not yet mailed, so they aren't mailed again on their own. Every
  // read that can fail runs before the claim or inside the held send.
  if (!dedupeMail) {
    // Owner mail goes to the latest verified sign-in address, never the bare
    // subject (db/owner-email.ts); the deduped path resolves it the same way.
    const to = await ownerNotificationEmail(env.DB, accountEmail);
    const claimed = await claimClashNotices(env.DB, accountEmail, clashes);
    await sendHoldingClaims(env.DB, accountEmail, claimed,
      () => notify.sendReplanNotification(to, model, { acceptUrl, planHash: result.planHash }));
    return { kind: "replanned", planHash: result.planHash, sent: true, model };
  }
  const claimed = await claimClashNotices(env.DB, accountEmail, clashes);
  const mailed = await sendHoldingClaims(env.DB, accountEmail, claimed, () => sendPlanAcceptEmailOnce(env, {
    owner: accountEmail,
    ...(mailActor ? { actor: mailActor } : {}),
    planHash: result.planHash,
    expiresAt: new Date(Date.now() + ACCEPT_TTL_SECONDS * 1000).toISOString(),
    logOp: "replanNow",
    viaProvider: (to) => notify.sendReplanNotification(to, model, { acceptUrl, planHash: result.planHash }),
    // Static copy and the link only: no titles through the third-party
    // system mailer; the page behind the link shows them.
    viaSystem: {
      subject: "Review a proposed plan for your calendar",
      text:
        "Optical has a proposed plan for your calendar.\n\n" +
        "Nothing has changed yet. Review the plan and accept it here:\n" +
        `${acceptUrl}\n\n` +
        "If you don't want it, ignore this email and nothing will change.\n",
    },
  }), mailDelivered);
  if (mailed.kind === "sent") return { kind: "replanned", planHash: result.planHash, sent: true, model };
  return { kind: "replanned", planHash: result.planHash, sent: false, model, mailSkipped: mailSkippedOf(mailed)! };
}

export function mountGoogleCalendarWebhookRoute(
  v1: OpenAPIHono<{ Bindings: Env; Variables: AppVars }>,
  opts: MountOptions,
) {
  const webhookRoute = createRoute({
    method: "post",
    path: "/webhook/google-calendar",
    tags: ["webhook"],
    operationId: "googleCalendarWebhook",
    summary: "Receive Google Calendar push notifications.",
    description:
      "Called by Google Calendar push notifications. Auth is validated via X-Goog-Channel-Token, not Bearer. Not for end-user clients.",
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.literal(true),
              queued: z.boolean().optional().describe(D.webhook.queued),
              state: z.string().optional().describe(D.webhook.state),
            }),
          },
        },
        description: "Webhook processed",
      },
      401: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Channel token mismatch",
      },
      404: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Unknown push channel",
      },
    },
  });

  v1.openapi(webhookRoute, async (c) => {
    const channelId = c.req.header("x-goog-channel-id");
    const channelToken = c.req.header("x-goog-channel-token");
    const resourceState = c.req.header("x-goog-resource-state") ?? "";

    if (!channelId) {
      return c.json({ error: "unknown_channel" }, 404);
    }

    // Discover the OWNER from the push's channel id. channel_id is UNIQUE
    // (migration 0014), so this maps to at most one owner. This — not the
    // first connected identity — is who the push belongs to, which is the
    // whole point of per-user routing.
    const row = await getCalendarSyncByChannelId(c.env.DB, channelId);
    if (!row) {
      return c.json({ error: "unknown_channel" }, 404);
    }
    if (!row.channel_token || !channelToken || !timingSafeEqual(row.channel_token, channelToken)) {
      return c.json({ error: "channel_token_mismatch" }, 401);
    }

    const accountEmail = row.owner_subject;

    if (resourceState === "sync") {
      return c.json({ ok: true as const, state: "sync" }, 200);
    }

    // Hand off to THIS owner's coordinator. It debounces a burst into one
    // resolve (~10s) and runs runWebhookReplan from its alarm, off the request
    // path. Return immediately so Google sees a fast 200 and does not cancel.
    const id = c.env.RESOLVE_COORDINATOR.idFromName(accountEmail);
    const stub = c.env.RESOLVE_COORDINATOR.get(id);
    await stub.notifyChange(accountEmail);
    return c.json({ ok: true as const, queued: true }, 200);
  });
}
