import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { CalendarProvider } from "../providers/calendar-provider";
import type { AppVariables } from "../index-providers";
import { SCHEDULER_CHUNK_ID_KEY, type CalendarEvent } from "../providers/types";
import { legacyStampPatch } from "../providers/deployment-scope";
import { SCHEDULER_HORIZON_MS, deletableChunks } from "./scheduler-chunks";
import { requireOwner } from "../middleware/owner-gate";
import { defaultCalendarProvider } from "../index-providers";
import {
  claimPlanCommit,
  getProposedPlan,
  markProposedPlanCommittedStmt,
  planProducedInTz,
  releasePlanCommitClaim,
  type ProposedPlanRow,
} from "./proposed-plans";
import { syncBookingTime } from "../db/bookings";
import { D } from "../schema/descriptions";
import { getHomeTz } from "../db/users";
import { confirmationRequired } from "../confirm/gate";
import { deferPlanCommit, planConfirmResponses, planNotReviewableResponse } from "./commit-confirm";
import {
  GROUP_PLACEMENT_KEY,
  clearGroupPlacementStmt,
  markGroupPlacementCommittedStmt,
  memoDecidedOtherwise,
  memoNamesMove,
  parseGroupPlacementMemo,
  participantTagger,
  type GroupPlacementMemo,
} from "../group-moves/memo";
import { matchRecheck, recheckGroupMove, type RecheckVerdict } from "../group-moves/commit-recheck";
import { readGroupMoveConfig } from "../group-moves/config";

const CommitBodySchema = z.object({ plan_hash: z.string().describe(D.response.plan_hash) });

const CommitResponseSchema = z.union([
  z.object({
    plan_hash: z.string().describe(D.response.plan_hash),
    committed: z.number().describe(D.response.committed),
  }),
  z.object({
    plan_hash: z.string().describe(D.response.plan_hash),
    already_committed: z.literal(true).describe(D.response.already_committed),
  }),
]);

const CommitInProgressSchema = z.object({
  error: z.literal("commit_in_progress").describe(
    "Another commit of this plan (a double-click on the accept page, or a commit racing the user's emailed accept link) is applying it right now, and normally this request wrote nothing. The exception: a commit that outlived its own 120-second claim, or whose plan was replaced mid-commit, may already have written calendar events and task updates before answering this; a retry reconciles them. Retry after a short wait: it then answers 200 already_committed, or commits if the other attempt failed.",
  ),
});

/** The commit_in_progress sentence of commit's and acceptPlan's 409. */
export const COMMIT_IN_PROGRESS_409 =
  "commit_in_progress: another commit of this plan holds its 120-second commit claim and is writing the calendar now. Normally this request wrote nothing; a commit that outlived its own claim, or whose plan was replaced mid-commit, may already have written calendar events and task updates, which a retry reconciles. Retry shortly (200 already_committed once it lands).";

const COMMIT_CLAIM_SENTENCE =
  "Two concurrent commits of one plan (a double-click on the accept page, or this call racing the user's emailed accept link) never both apply it: the first claims the plan for up to 120 seconds before reading the calendar, and the other answers 409 commit_in_progress, normally having written nothing (a commit that outlived its own claim, or whose plan was replaced mid-commit, may already have written calendar events and task updates; a retry reconciles them); once the first finishes, a retry answers 200 already_committed (or commits, if the first failed).";

interface ScheduleEntry {
  task_id: string;
  chunk_id: string;
  start: string;
  end: string;
  context: string;
}

function chunkKey(entry: ScheduleEntry): string {
  return entry.chunk_id;
}

interface ScheduleTaskInfo {
  status: string;
  title: string;
  source?: { kind?: string; external_id?: string | null };
  /** The group-cost memo (G-D17), when the row carries a well-formed one. */
  groupPlacement: GroupPlacementMemo | null;
}

async function loadScheduleTasks(
  db: D1Database,
  ownerSubject: string,
  taskIds: string[],
): Promise<Map<string, ScheduleTaskInfo>> {
  const out = new Map<string, ScheduleTaskInfo>();
  if (taskIds.length === 0) return out;
  const placeholders = taskIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(`SELECT id, body, status FROM tasks WHERE owner_subject = ? AND id IN (${placeholders})`)
    .bind(ownerSubject, ...taskIds)
    .all<{ id: string; body: string; status: string }>();
  for (const r of results) {
    const body = JSON.parse(r.body) as {
      title?: string;
      source?: { kind?: string; external_id?: string | null };
      [GROUP_PLACEMENT_KEY]?: unknown;
    };
    out.set(r.id, {
      status: r.status,
      title: body.title ?? r.id,
      source: body.source,
      groupPlacement: parseGroupPlacementMemo(body[GROUP_PLACEMENT_KEY]),
    });
  }
  return out;
}

const LIVE_STATUSES = new Set(["pending", "scheduled", "committed"]);

/** How far the stray-chunk sweep looks beyond the plan window before minting a
 *  new event for a chunk (duplicate-mint guard). Backward covers a revived done
 *  task whose old event lingers some weeks in the past (incident 2026-07-06:
 *  ~5 weeks); forward mirrors the offboard/scheduler horizon, the furthest a
 *  prior commit could have placed the chunk. */
const STRAY_SCAN_BACK_MS = 92 * 24 * 60 * 60 * 1000;

export interface CommitOptions {
  /** Color painted onto a stray event relocated into the plan window (a fresh
   *  placement must not keep a stale done-paint). Callers thread
   *  env.CREATE_COLOR_ID; the fallback mirrors the PATCH handler's default. */
  createColorId?: string;
  /** The subject's CURRENT effective tz (plus SCHEDULER_TZ, the reading of a
   *  legacy NULL window_tz). A pending plan produced in any other tz is
   *  answered exactly like a vanished hash (404): its week and business hours
   *  are the old tz's, e.g. a resolve that read the old tz and inserted after a
   *  PATCH /v1/timezone had already deleted the pending plans. */
  currentTz?: { tz: string; schedulerTz: string };
  /** Tags an attendee address the way the group-move memo's `recheck`
   *  snapshot keys it (group-moves/memo.ts participantTagger(env)). Absent
   *  with groupMovesEnabled: every group move is skipped as `no_snapshot`
   *  (fails closed). */
  participantTag?: (address: string) => Promise<string>;
  /** GROUP_COST_MOVES_ENABLED as the resolve reads it (group-moves/config.ts;
   *  commitOptionsFor). Absent or false: commit is main's, a stored memo is
   *  never consulted, re-read or written (G23: a feature flag is a feature
   *  flag, so the kill switch leaves no guard behind). */
  groupMovesEnabled?: boolean;
}

/** The CommitOptions both commit routes (commit, acceptPlan) build from env. */
export function commitOptionsFor(env: Env, currentTz: CommitOptions["currentTz"]): CommitOptions {
  return {
    createColorId: env.CREATE_COLOR_ID,
    currentTz,
    participantTag: participantTagger(env),
    groupMovesEnabled: readGroupMoveConfig(env).enabled,
  };
}

export type CommitResult = { status: number; body: unknown };

/** Every refusal commitPlan makes BEFORE touching the calendar or D1, in the
 *  same order and with the same answers: unknown or foreign hash 404, already
 *  committed 200 (idempotent), stale-tz 404, expired 410. `ok` hands back the
 *  committable (owned, pending, current-tz, unexpired) plan. Shared with the
 *  agent-confirm deferral (O9.2), which must refuse exactly what a direct
 *  commit would and mail only for a plan that could be committed now. */
export async function checkPlanCommittable(
  db: D1Database,
  planHash: string,
  ownerSubject: string,
  opts: Pick<CommitOptions, "currentTz"> = {},
): Promise<{ ok: true; plan: ProposedPlanRow } | { ok: false; result: CommitResult }> {
  const plan = await getProposedPlan(db, planHash);
  if (!plan) return { ok: false, result: { status: 404, body: { error: "not_found" } } };
  // OS1: owner-scope BEFORE any calendar/DB side effect. A foreign or legacy
  // NULL-subject plan_hash must mutate nothing and is indistinguishable from
  // "not found" (no existence leak). markProposedPlanCommittedStmt's owner +
  // claim predicate in commitPlan stays as defense-in-depth.
  if (plan.subject !== ownerSubject) return { ok: false, result: { status: 404, body: { error: "not_found" } } };
  if (plan.committed_at) {
    return { ok: false, result: { status: 200, body: { plan_hash: planHash, already_committed: true } } };
  }
  if (opts.currentTz && !planProducedInTz(plan, opts.currentTz.tz, opts.currentTz.schedulerTz)) {
    return { ok: false, result: { status: 404, body: { error: "not_found" } } };
  }
  if (Date.parse(plan.expires_at) < Date.now()) {
    return { ok: false, result: { status: 410, body: { error: "plan_expired" } } };
  }
  return { ok: true, plan };
}

export async function commitPlan(
  db: D1Database,
  cal: CalendarProvider,
  planHash: string,
  ownerSubject: string,
  opts: CommitOptions = {},
): Promise<CommitResult> {
  const check = await checkPlanCommittable(db, planHash, ownerSubject, opts);
  if (!check.ok) return check.result;
  // T3: claim the plan before the first calendar read. Of two concurrent
  // commits (a double-click, an agent racing the user's emailed link) only the
  // claimer writes the calendar; the other is answered without touching it.
  const claim = await claimPlanCommit(db, planHash, ownerSubject);
  if (!claim) return claimRefusal(db, planHash, ownerSubject);
  let marked = false;
  try {
    const result = await applyClaimedPlan(db, cal, check.plan, ownerSubject, opts, claim);
    if (!result) return await claimRefusal(db, planHash, ownerSubject);
    marked = true;
    return result;
  } finally {
    // A failed or unmarked commit drops its claim so a retry needn't wait out
    // the lease (X3 convergence). Never masks the commit's own error.
    if (!marked) {
      await releasePlanCommitClaim(db, planHash, claim).catch((err) =>
        console.warn("commit_claim_release_failed", { error: String(err) }),
      );
    }
  }
}

/** Hand an in-flight commit to waitUntil, so a client disconnect (which can
 *  cancel the request) doesn't stop it mid-calendar-write with its claim held:
 *  it runs on for up to 30 s after the disconnect. Past that it is cancelled
 *  like a killed worker and the claim lapses after its 120 s lease. The
 *  registered copy swallows the error; the caller still awaits (and sees) it. */
export function keepCommitAlive(c: { executionCtx: ExecutionContext }, commit: Promise<CommitResult>): Promise<CommitResult> {
  try {
    c.executionCtx.waitUntil(commit.catch(() => undefined));
  } catch {
    // No ExecutionContext (`app.request()` without one in tests), as booking/route.ts.
  }
  return commit;
}

/** Why a commit that couldn't claim (or couldn't mark) the plan stops:
 *  re-read it. Gone or foreign 404 (as before the claim existed), committed
 *  meanwhile 200 already_committed, else another commit holds it: 409. */
async function claimRefusal(db: D1Database, planHash: string, ownerSubject: string): Promise<CommitResult> {
  const now = await getProposedPlan(db, planHash);
  if (!now || now.subject !== ownerSubject) return { status: 404, body: { error: "not_found" } };
  if (now.committed_at) return { status: 200, body: { plan_hash: planHash, already_committed: true } };
  return { status: 409, body: { error: "commit_in_progress" } };
}

/** Commit's re-check of one group move (G-D17): match the memo's snapshot to
 *  the live event, then one free/busy read. A memo with no snapshot, no
 *  tagger, or a snapshot entry no live attendee matches is `no_snapshot`,
 *  with no read. */
async function recheckNamedMove(
  cal: CalendarProvider,
  memo: GroupPlacementMemo,
  current: { start: string; end: string; event: CalendarEvent },
  slot: { start: string; end: string },
  tag: CommitOptions["participantTag"],
): Promise<RecheckVerdict> {
  const entries = memo.recheck?.length ?? 0;
  const noSnapshot: RecheckVerdict = { ok: false, reason: "no_snapshot", participants: entries, busy: 0, unreadable: 0 };
  if (!memo.recheck || !tag) return noSnapshot;
  let matched: Awaited<ReturnType<typeof matchRecheck>>;
  try {
    matched = await matchRecheck(current.event, memo.recheck, tag);
  } catch {
    // The tagger throws only without a hashing key: unverifiable.
    return noSnapshot;
  }
  if (!matched.ok) return noSnapshot;
  return recheckGroupMove(cal, {
    participants: matched.participants,
    slot,
    own: { start: current.start, end: current.end },
  });
}

/** The calendar reconcile and the D1 batch of a plan this attempt holds the
 *  claim on. null when the final mark updated nothing (the plan vanished, or
 *  the claim was taken over after its lease expired). */
async function applyClaimedPlan(
  db: D1Database,
  cal: CalendarProvider,
  plan: ProposedPlanRow,
  ownerSubject: string,
  opts: CommitOptions,
  claim: string,
): Promise<CommitResult | null> {
  const planHash = plan.plan_hash;
  const schedule = plan.body.schedule as ScheduleEntry[];

  const windowStart = (plan.body.window as { start: string; end: string }).start;
  const windowEnd = (plan.body.window as { start: string; end: string }).end;
  const existing = await cal.fetchEventsInWindow(windowStart, windowEnd, { syncToken: false });
  // Another deployment's chunks never get here: the provider strips their
  // chunk tag on read (providers/deployment-scope.ts), so they are ordinary
  // external events — never moved, deleted or counted as strays below.
  const existingByChunk = new Map<
    string,
    { eventId: string; start: string; end: string; summary: string; event: CalendarEvent }
  >();
  for (const e of existing.events) {
    const chunkId = e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY];
    if (chunkId) {
      existingByChunk.set(chunkId, {
        eventId: e.id,
        start: e.start,
        end: e.end,
        summary: e.summary,
        event: e,
      });
    }
  }

  // Index live calendar events by id for the meeting-move "did it move?" check.
  const existingById = new Map<string, { eventId: string; start: string; end: string; event: CalendarEvent }>();
  for (const e of existing.events) {
    existingById.set(e.id, { eventId: e.id, start: e.start, end: e.end, event: e });
  }

  const scheduleTaskIds = [...new Set(schedule.map((e) => e.task_id))];
  const taskInfo = await loadScheduleTasks(db, ownerSubject, scheduleTaskIds);

  const MEETING_KIND = "meeting";
  const proposedByChunk = new Map<string, { start: string; end: string; title: string }>();
  const meetingMoves: Array<{
    taskId: string;
    eventId: string;
    start: string;
    end: string;
    title: string;
    memo: GroupPlacementMemo | null;
  }> = [];
  for (const entry of schedule) {
    const info = taskInfo.get(entry.task_id);
    // Non-live (missing / done / cancelled) tasks are excluded: not created here,
    // and any existing event is removed by the delete-loop below (releasing the
    // slot — a task done early frees its time). See the X1+X2 ghost-event spec.
    if (!info || !LIVE_STATUSES.has(info.status)) continue;
    if (info.source?.kind === MEETING_KIND && info.source.external_id) {
      meetingMoves.push({
        taskId: entry.task_id,
        eventId: info.source.external_id,
        start: entry.start,
        end: entry.end,
        title: info.title,
        // Flag off: no memo, so every move below is main's (G23).
        memo: opts.groupMovesEnabled ? info.groupPlacement : null,
      });
      continue; // meetings are NEVER created/deleted as chunk events
    }
    proposedByChunk.set(chunkKey(entry), { start: entry.start, end: entry.end, title: info.title });
  }

  // Duplicate-mint guard: a chunk with no event INSIDE the plan window may
  // still have a live event in another week (a revived task's old placement —
  // the 2026-07-06 incident). Creating a second event would leave two calendar
  // events sharing one scheduler_chunk_id, which then confuses the color-based
  // done/revive scans. Sweep a wide window around the plan and index any such
  // strays so the reconcile below MOVES them instead of minting duplicates.
  // One extra fetch, and only when at least one chunk would otherwise be created.
  const strayByChunk = new Map<string, { eventId: string; event: CalendarEvent }[]>();
  const missingChunkIds = [...proposedByChunk.keys()].filter((id) => !existingByChunk.has(id));
  if (missingChunkIds.length > 0) {
    const missing = new Set(missingChunkIds);
    const wideStart = new Date(Date.parse(windowStart) - STRAY_SCAN_BACK_MS).toISOString();
    const wideEnd = new Date(Date.parse(windowStart) + SCHEDULER_HORIZON_MS).toISOString();
    const wide = await cal.fetchEventsInWindow(wideStart, wideEnd, { syncToken: false });
    for (const e of wide.events) {
      const chunkId = e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY];
      if (!chunkId || !missing.has(chunkId)) continue;
      if (existingByChunk.get(chunkId)?.eventId === e.id) continue; // in-window copy, already indexed
      const list = strayByChunk.get(chunkId) ?? [];
      list.push({ eventId: e.id, event: e });
      strayByChunk.set(chunkId, list);
    }
  }

  // Reconcile keyed by chunk_id. Order: PATCH/create first, delete last, so a
  // crash leaves stale (recoverable) events rather than lost ones. Reconcile is
  // idempotent — re-running converges to the proposed state.
  for (const [chunkId, proposed] of proposedByChunk) {
    const current = existingByChunk.get(chunkId);
    if (current) {
      const differs =
        Date.parse(current.start) !== Date.parse(proposed.start) ||
        Date.parse(current.end) !== Date.parse(proposed.end) ||
        current.summary !== proposed.title;
      // A legacy (pre-stamp) chunk of a task in OUR plan is provably ours:
      // stamp it, once, so another deployment on the same calendar stops
      // treating it as its own. Otherwise extendedProperties is omitted so the
      // stored chunk_id and per-event state survive.
      const stamp = legacyStampPatch(current.event, cal.deploymentId);
      if (differs) {
        await cal.updateEvent(current.eventId, {
          start: proposed.start,
          end: proposed.end,
          summary: proposed.title,
          ...stamp,
        });
      } else if (stamp) {
        await cal.updateEvent(current.eventId, stamp);
      }
      continue;
    }
    const strays = strayByChunk.get(chunkId) ?? [];
    if (strays.length > 0) {
      // Relocate the chunk's existing event into the planned slot instead of
      // minting a duplicate, and repaint it the create color — a re-placed chunk
      // is open work, and a lingering done-paint would immediately re-record it
      // complete. Extras (an already-duplicated chunk) are deleted: one chunk,
      // one event.
      const [keep, ...extras] = strays;
      await cal.updateEvent(keep!.eventId, {
        start: proposed.start,
        end: proposed.end,
        summary: proposed.title,
        // ?? not ||: a provider's undoneColorId can legitimately be "" (the
        // Microsoft category-clear sentinel — see handlers/tasks.ts). Using
        // opts.createColorId here would keep painting the done category on
        // Microsoft, so the next scan would immediately flip the relocated
        // (open) task back to done.
        colorId: cal.undoneColorId ?? opts.createColorId ?? "5",
        ...legacyStampPatch(keep!.event, cal.deploymentId),
      });
      for (const extra of extras) await cal.deleteEvent(extra.eventId);
      console.info("commit_stray_chunk_relocated", { chunk: chunkId, kept: keep!.eventId, deleted: extras.length });
      continue;
    }
    await cal.createEvent(
      {
        id: "",
        summary: proposed.title,
        start: proposed.start,
        end: proposed.end,
        // Explicit: the provider no longer paints every created event the chunk
        // colour (a booking is a real meeting and must not wear it).
        colorId: opts.createColorId ?? "5",
        extendedProperties: {},
      },
      { [SCHEDULER_CHUNK_ID_KEY]: chunkId },
    );
  }
  // An unstamped (legacy) chunk is deleted only when its task is ours in D1:
  // it may be another deployment's pre-stamp block (deletableChunks).
  const unplanned = [...existingByChunk].filter(([chunkId]) => !proposedByChunk.has(chunkId)).map(([, c]) => c.event);
  for (const e of await deletableChunks(db, ownerSubject, unplanned)) {
    await cal.deleteEvent(e.id);
  }

  // Meeting moves: patch the REAL event's start and notify attendees, only when
  // the start actually changed (avoids a needless attendee email + calendar
  // bump). The length is always the live event's (SR-04): the plan's end is
  // whatever length the resolve saw, and the organiser may have changed it
  // since, so a moved meeting keeps its live length and an unmoved one is never
  // touched, whatever the plan's end says. The next resolve re-syncs the row
  // and plans at the real length.
  const movedMeetingTaskIds: string[] = [];
  // Group-cost memos to settle in the commit batch: committed_at on a fit
  // move that landed (the fit cool-down's clock, G-D19e), the decision dropped
  // on one the re-check found stale (the next resolve decides again; a CAS on
  // the decision read here, so a concurrent resolve's restamp wins). Facts
  // (committed_at, warned_fingerprint) survive both (group-moves/memo.ts).
  const committedFitTaskIds: string[] = [];
  const staleMemos: Array<{ taskId: string; memo: GroupPlacementMemo }> = [];
  for (const mv of meetingMoves) {
    const current = existingById.get(mv.eventId);
    if (!current) continue; // event vanished between resolve and commit — skip
    if (Date.parse(current.start) === Date.parse(mv.start)) continue;
    const liveMs = Date.parse(current.end) - Date.parse(current.start);
    // A live length that can't be read: don't move the meeting at all (fail
    // closed, like a vanished event), never fall back to the plan's length.
    if (!Number.isFinite(liveMs) || liveMs < 0) {
      console.warn("commit_meeting_length_unreadable", { taskId: mv.taskId });
      continue;
    }
    const plannedMs = Date.parse(mv.end) - Date.parse(mv.start);
    // start + the live length; the plan's own end string when it already has
    // that length (no reformatting of an unchanged value).
    const keepLive = plannedMs !== liveMs;
    const end = keepLive ? new Date(Date.parse(mv.start) + liveMs).toISOString() : mv.end;
    if (keepLive) {
      console.info("commit_meeting_length_kept", {
        taskId: mv.taskId,
        planned_minutes: Math.round(plannedMs / 60_000),
        live_minutes: Math.round(liveMs / 60_000),
      });
    }
    // G-D17: a move the memo names is a group decision, made against the
    // participants' free/busy as it was then (the plan may be 72 h old). Re-read
    // the decision's participants (its `recheck` snapshot, matched to the live
    // attendees by tag) over the slot the move will occupy, on this commit's
    // own credential (under act-as, the actor's), and skip the move for busy
    // the decision didn't see, anyone unreadable, a failed read, or a snapshot
    // that is missing or no longer matches (`no_snapshot`, fail closed).
    // Only with GROUP_COST_MOVES_ENABLED on (G23; off, mv.memo is null and
    // commit is main's). A move of a meeting with no memo, or whose memo says
    // nothing about this move (see below), commits exactly as before, with no
    // read.
    const groupMove = mv.memo && memoNamesMove(mv.memo, mv.start) ? mv.memo : null;
    // The stored memo is about this meeting where it is now and decided
    // something else (another slot, or to hold it): the plan and the memo
    // come from different resolves (two raced; this plan survived, the
    // other's memo is stored), so nobody priced this move. Skipped like a
    // move whose snapshot is missing, with no read; the memo is cleared and
    // the next resolve decides again. A memo about an earlier slot, or an
    // unresolved-clash memo (no slot decided), leaves the move to commit as
    // before.
    if (mv.memo && !groupMove && memoDecidedOtherwise(mv.memo, current.start, mv.start)) {
      console.warn("commit_group_move_stale", { taskId: mv.taskId, reason: "no_snapshot", participants: 0, busy: 0, unreadable: 0 });
      staleMemos.push({ taskId: mv.taskId, memo: mv.memo });
      continue;
    }
    if (groupMove) {
      const verdict = await recheckNamedMove(cal, groupMove, current, { start: mv.start, end }, opts.participantTag);
      if (!verdict.ok) {
        console.warn("commit_group_move_stale", {
          taskId: mv.taskId,
          reason: verdict.reason,
          participants: verdict.participants,
          busy: verdict.busy,
          unreadable: verdict.unreadable,
        });
        staleMemos.push({ taskId: mv.taskId, memo: groupMove });
        continue;
      }
    }
    // The patch names the time only: Google's PATCH and Graph's PATCH keep
    // every field it omits, so the attendee list and the extended properties
    // (optical_find, optical_deployment) survive the move.
    await cal.updateEvent(mv.eventId, { start: mv.start, end }, { notifyAttendees: true });
    // The moved event may also be a claimed public-booking slot (its
    // google_event_id). A no-match update is a silent no-op — most moved
    // meetings are not bookings.
    await syncBookingTime(db, ownerSubject, mv.eventId, mv.start, end, new Date());
    movedMeetingTaskIds.push(mv.taskId);
    if (groupMove?.kind === "fit") committedFitTaskIds.push(mv.taskId);
  }

  // A task may span multiple chunks; scheduled_for is the earliest committed
  // chunk start for that task. Update every task in the plan regardless of
  // whether its calendar event moved. Numeric comparison guards against plans
  // or test seeds that omit milliseconds.
  const earliestStartByTask = new Map<string, string>();
  for (const entry of schedule) {
    const current = earliestStartByTask.get(entry.task_id);
    if (current === undefined || Date.parse(entry.start) < Date.parse(current)) {
      earliestStartByTask.set(entry.task_id, entry.start);
    }
  }
  const now = new Date().toISOString();
  const writes: D1PreparedStatement[] = [];
  for (const [taskId, earliestStart] of earliestStartByTask) {
    writes.push(
      db
        .prepare(
          "UPDATE tasks SET status = 'committed', scheduled_for = ?, updated_at = ? WHERE id = ? AND owner_subject = ? AND status IN ('pending', 'scheduled', 'committed')",
        )
        .bind(earliestStart, now, taskId, ownerSubject),
    );
  }

  // Cascade-stability stamp: record when a meeting's calendar time actually moved
  // (movedMeetingTaskIds is only populated on a real PATCH above, never on a no-op).
  // resolve-internal reads this to freeze a freshly-moved meeting for
  // MEETING_COMMIT_STABILITY_MINUTES. System column: owner-scoped, never PATCHable.
  for (const taskId of movedMeetingTaskIds) {
    writes.push(
      db
        .prepare("UPDATE tasks SET last_committed_move_at = ? WHERE id = ? AND owner_subject = ?")
        .bind(now, taskId, ownerSubject),
    );
  }
  for (const taskId of committedFitTaskIds) {
    writes.push(markGroupPlacementCommittedStmt(db, ownerSubject, taskId, now));
  }
  for (const { taskId, memo } of staleMemos) {
    writes.push(clearGroupPlacementStmt(db, ownerSubject, taskId, memo));
  }

  // A committed plan that drops a task supersedes that task's previous placement:
  // reset it to the live backlog (status 'pending', stamp cleared). The status guard
  // keeps a task the user marked done/cancelled between resolve and commit from being
  // resurrected. See internal design notes.
  const droppedEntries = (plan.body.dropped ?? []) as Array<{ task_id: string }>;
  for (const d of droppedEntries) {
    writes.push(
      db
        .prepare(
          "UPDATE tasks SET status = 'pending', scheduled_for = NULL, updated_at = ? WHERE id = ? AND owner_subject = ? AND status IN ('pending', 'scheduled', 'committed')",
        )
        .bind(now, d.task_id, ownerSubject),
    );
  }

  // The commit-mark joins the SAME batch (LAST) so committed_at lands atomically with
  // the task updates: a mid-sequence failure leaves no half-committed rows and the
  // plan uncommitted, so a re-click converges (X3). Owner-scoped and claim-gated:
  // a gone plan, or one whose claim was taken over, updates 0 rows (commitPlan
  // re-reads it to answer).
  writes.push(markProposedPlanCommittedStmt(db, planHash, now, ownerSubject, claim));
  const results = await db.batch(writes);
  const markChanges = results[results.length - 1]!.meta.changes;
  if (markChanges === 0) return null;

  const committedTaskCount = scheduleTaskIds.filter((tid) => {
    const info = taskInfo.get(tid);
    return info != null && LIVE_STATUSES.has(info.status);
  }).length;
  return { status: 200, body: { plan_hash: planHash, committed: committedTaskCount } };
}

export function mountCommitRoute(
  v1: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>,
) {
  const commitRoute = createRoute({
    method: "post",
    path: "/commit",
    operationId: "commit",
    summary: "Apply a proposed plan to the user's calendar, notifying attendees of any moved meeting.",
    description: "Apply a proposed plan (by plan_hash) to the user's calendar (Google or Outlook). For an OAuth client listed in AGENT_CONFIRM_CLIENT_IDS (an agent-confirm client) nothing is applied: after the same 404/410/already-committed checks below, the user is emailed the plan's accept email (the diff with an Accept button) and the call answers 202 awaiting_confirmation (action_id = plan_hash); the plan is committed only if the user accepts it on that email's page, which re-checks it then (a plan superseded or produced under an older timezone by then commits nothing). A gated commit of a plan with no reviewable changes (an empty diff, or resolved by a non-gated client) is 409 plan_not_reviewable; if the email can't be sent it is 503 confirmation_unavailable. Every other client's commit is applied at once, with no confirmation step: any pending plan_hash the caller owns is applied, including one emailed to the user for review that they have not clicked. It creates, moves and deletes the user's own task-chunk events (no attendees). When owned movable meetings are enabled, it also moves each owned meeting the plan relocates to its new time and NOTIFIES THAT MEETING'S ATTENDEES (Google sendUpdates=all; Microsoft Graph always notifies), and the move typically resets their RSVPs; a moved meeting that is a booking-page booking also has its booking time updated. Where the deployment enables group-cost moves (GROUP_COST_MOVES_ENABLED), a meeting move the resolve chose by pricing its attendees' weeks is re-checked first against those attendees' current free/busy over the new slot; busy that is new since the resolve (or an attendee whose free/busy can't be read) skips that one move (logged commit_group_move_stale): the meeting stays where it is and the rest of the plan commits, and the next resolve decides again. The same skip applies, with no free/busy read, to a meeting move that the decision stored for that meeting where it is now does not name (the plan and the stored decision came from two resolves that raced). Irreversible from the API's perspective: attendee notifications cannot be recalled. Tasks listed as dropped in the plan are reset to status 'pending' with their placement stamp cleared, so they re-enter the backlog for future resolves. Schedule entries whose task is no longer live at commit time (deleted, done, or cancelled between resolve and commit) are skipped: no event is created and any existing event for that chunk is removed, releasing its slot. The 'committed' count reflects only the live tasks committed. A pending plan produced under a timezone other than the caller's current effective timezone (a resolve that raced a timezone change) is answered 404 not_found, exactly as if it had vanished; re-resolve to get a plan for the new timezone. " + COMMIT_CLAIM_SENTENCE,
    security: [{ BearerAuth: [] }],
    request: {
      body: { content: { "application/json": { schema: CommitBodySchema } }, required: true },
    },
    responses: {
      200: {
        content: { "application/json": { schema: CommitResponseSchema } },
        description: "Commit result",
      },
      400: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Validation error",
      },
      404: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Plan not found",
      },
      410: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Plan expired",
      },
      403: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Token carries no subject (no_subject)",
      },
      409: {
        content: {
          "application/json": {
            schema: z.union([planNotReviewableResponse.content["application/json"].schema, CommitInProgressSchema]),
          },
        },
        description: `${COMMIT_IN_PROGRESS_409} Or ${planNotReviewableResponse.description}`,
      },
      ...planConfirmResponses,
    },
  });

  v1.openapi(commitRoute, async (c) => {
    const owner = await requireOwner(c);
    if (owner instanceof Response) return owner as any;
    const parsed = c.req.valid("json");
    // Same stale-tz refusal as the accept path (planning/accept.ts).
    const currentTz = { tz: await getHomeTz(c.env.DB, owner, c.env.SCHEDULER_TZ), schedulerTz: c.env.SCHEDULER_TZ };
    if (confirmationRequired(c)) {
      // O9.2: an agent-confirm client commits nothing. The same refusals a
      // direct commit would make come first (no mail for them); a committable
      // plan is emailed to the user to accept (planning/commit-confirm.ts).
      const check = await checkPlanCommittable(c.env.DB, parsed.plan_hash, owner, { currentTz });
      if (!check.ok) return c.json(check.result.body as Record<string, unknown>, check.result.status as 200 | 404 | 410);
      return deferPlanCommit(c, check.plan, owner, "commit") as any;
    }
    const cal = c.var.calendarProvider ?? await defaultCalendarProvider(c.env, owner, undefined, { actor: c.var.actorSubject });
    const result = await keepCommitAlive(c, commitPlan(c.env.DB, cal, parsed.plan_hash, owner, commitOptionsFor(c.env, currentTz)));
    return c.json(result.body as Record<string, unknown>, result.status as 200 | 400 | 404 | 409 | 410);
  });
}
