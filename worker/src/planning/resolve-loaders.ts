import type { Env } from "../env";
import { debugLog } from "../log";
import { taskBelongsInWindow, taskWindowVerdict } from "./task-window";
import type { SolverWeights, ContextConfig } from "./build-problem";
import { loadEffectiveContexts, loadEffectiveWeights } from "../db/context-config";
import { getDoneColorId } from "../db/users";
import { loadTasksByIds } from "../db/tasks";
import {
  recordChunkCompletionStmt,
  deleteChunkCompletionStmt,
  loadCompletionsByTask,
  loadCompletedChunkIdsByTask,
} from "../db/chunk-completions";
import type { ChunkCompletionRow } from "../db/chunk-completions";
import { chunkIdsOfTask } from "./chunk-ids";
import type { Task } from "../types/task";
import { SCHEDULER_CHUNK_ID_KEY } from "../providers/types";
import type { CalendarEvent } from "../providers/types";

/* The D1 loaders and the chunk-completion reconcile a resolve's problem build
 * reads (planning/prepare-problem.ts). They lived in resolve-internal.ts until
 * the meeting find (card M3b) gave the build a read-only path; here they no
 * longer form an import cycle with prepare-problem.ts. resolve-internal.ts
 * re-exports them for existing callers. */

export async function loadWeights(db: D1Database, ownerSubject: string): Promise<SolverWeights> {
  // Own row wins; else the instance default ('__default__'). Config is not
  // isolation-sensitive (brief A), so a missing user row falls back, never fails.
  return (await loadEffectiveWeights(db, ownerSubject)).weights;
}

export async function loadContexts(db: D1Database, ownerSubject: string): Promise<ContextConfig[]> {
  // Per-context effective set: for each known context the owner's row if
  // present, else the '__default__' row (db/context-config.ts).
  return (await loadEffectiveContexts(db, ownerSubject)).map((e) => e.config);
}

/** One row of loadPendingTasks's tasks read, before it becomes a Task. */
export interface PendingTaskRow {
  id: string;
  body: string;
  template_id: string | null;
  scheduled_for: string | null;
  /** A recurrence occurrence's immutable key (with template_id, the sweep's
   *  INSERT OR IGNORE key); null for any other row. Not part of the Task. */
  occurrence_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface LoadPendingTasksOptions {
  /** Whether this load emits the resolve_window_shed line. runResolve loads
   *  twice when owned meetings are on and only the later load logs, so a
   *  resolve emits exactly one line. */
  logShed: boolean;
  /** The read-only prepare (meeting find): the rows the writes it skips would
   *  have left in D1, applied to the rows read before the window filter. A
   *  row added here must be one the status filter would admit. */
  overlay?: (rows: PendingTaskRow[]) => PendingTaskRow[];
  /** Extra fields on the resolve_window_shed line (the find's trigger). */
  logFields?: Record<string, unknown>;
}

export async function loadPendingTasks(
  db: D1Database,
  ownerSubject: string,
  windowStartMs: number,
  windowEndMs: number,
  // The "now" window membership is judged at (ResolveArgs.upcomingWeek).
  membershipNowMs: number,
  opts: LoadPendingTasksOptions,
): Promise<Task[]> {
  if (!ownerSubject) throw new Error("owner_scope_missing");
  // id, created_at, updated_at, template_id, scheduled_for live in columns;
  // body holds the rest. Materialised template instances store no id inside
  // body — merge from columns. template_id is read from its column (set
  // authoritatively by the recurrence sweep) and scheduled_for is the
  // system-owned commit stamp; neither is part of the user-facing Task body and
  // scheduled_for is deliberately never merged into Task (it must not reach the
  // solver problem or the resolve response).
  const r = await db
    .prepare(
      "SELECT id, body, template_id, scheduled_for, occurrence_date, created_at, updated_at FROM tasks WHERE status IN ('pending', 'scheduled', 'committed') AND owner_subject = ?",
    )
    .bind(ownerSubject)
    .all<PendingTaskRow>();
  const read = r.results ?? [];
  const rows = (opts.overlay ? opts.overlay(read) : read).map((row) => ({
    task: {
      ...(JSON.parse(row.body) as Task),
      id: row.id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    template_id: row.template_id,
    scheduled_for: row.scheduled_for,
  }));

  // Window-relative shedding: keep only tasks that belong to this window. A
  // shed task is excluded from the solver input only — its status and DB row
  // are untouched, so it still appears in GET /v1/tasks. See
  // internal design notes.
  const counts = { past: 0, future: 0, unclaimed: 0 };
  const kept = rows.filter(({ task, template_id, scheduled_for }) => {
    const verdict = taskWindowVerdict(
      {
        pinned_at: task.pinned_at,
        scheduled_for,
        earliest_start: task.earliest_start,
        template_id,
        deadline: task.deadline,
      },
      windowStartMs,
      windowEndMs,
      membershipNowMs,
    );
    if (verdict === "in") return true;
    counts[verdict] += 1;
    return false;
  });

  // One observability line per resolve (opts.logShed), counting the tasks
  // window-relative shedding excluded, by reason — NOT solver drop-exploration.
  // past + future + unclaimed + kept === rows considered. window_start tells
  // apart the per-week lines of a multi-week webhook replan. `kept` is the
  // tasks that passed the window filter in THIS (logged) load, not the exact
  // solved-task count: with owned meetings on it comes from the reload after
  // syncOwnedMeetings, whose meeting rows are exactly the ones planned
  // (prepare-problem.ts takes every meeting row from that reload, SR-04), but
  // tasks revived by chunk reconciliation aren't reflected. Non-dotted event
  // name so Cloudflare logfwd does not mangle the fingerprint.
  if (opts.logShed) {
    console.info("resolve_window_shed", {
      window_start: new Date(windowStartMs).toISOString(),
      excluded_past: counts.past,
      excluded_future: counts.future,
      excluded_unclaimed: counts.unclaimed,
      kept: kept.length,
      ...opts.logFields,
    });
  }

  return kept.map(({ task }) => task);
}

/** Reconcile chunk_completions against the in-window calendar colors: record
 *  newly done-colored chunks, revive (delete) confirmed records whose event is
 *  present and off the done color, flip task status (fully-done → 'done';
 *  revived → 'pending'), and re-load revived tasks that belong in the window.
 *  Pure D1 + already-fetched events; no solver, no email. This is the SINGLE
 *  home for record + revive + status-flip logic, called by both the live path
 *  and the fully-past-week early-return path (per-chunk-completion DC4).
 *  The returned `completedByTask` is the post-revive chunk-level set per task; it
 *  does NOT by itself convey task-level done status (a task is done only when its
 *  full chunk set — chunkIdsOfTask — is present, which this function applies to
 *  the D1 status flip but the caller must re-derive for solver dropping). */
export async function reconcileChunkCompletions(
  db: D1Database,
  env: Env,
  ownerSubject: string,
  events: CalendarEvent[],
  windowStartMs: number,
  windowEndMs: number,
  // Provider-shaped floor under users.done_color_id, above env.DONE_COLOR_ID
  // (calendar.defaultDoneColorId ?? env.DONE_COLOR_ID ?? "" — resolved by both
  // call sites, since this function receives no CalendarProvider). See
  // calendar-provider.ts's defaultDoneColorId doc comment (Card H).
  defaultDoneColorId: string,
  // The "now" window membership is judged at (ResolveArgs.upcomingWeek);
  // defaults to the real clock.
  membershipNowMs?: number,
): Promise<{ completedByTask: Map<string, Set<string>>; revivedTasks: Task[] }> {
  const nowIso = new Date().toISOString();
  // The user's done color. If misconfigured to "" we never record/keep-by-color
  // (every color comparison is gated on doneColorId !== "").
  const doneColorId = await getDoneColorId(db, ownerSubject, defaultDoneColorId);

  // Scan the window's scheduler-owned events. External events (no chunk id) are
  // ignored — their color is the user's own and unrelated to us. One chunk id
  // can map to SEVERAL events (a stray duplicate — the 2026-07-06 incident), so
  // keep them all: collapsing to one entry let whichever event happened to sort
  // last mask the others' colors.
  const scan = scanChunkEvents(events);
  const { schedulerTaskIds } = scan;

  // 1. RECORD: a scheduler chunk painted the done color gets an (idempotent)
  // completion record. INSERT OR IGNORE keeps re-records a no-op. One db.batch
  // for all N chunks instead of N sequential round-trips. `color_confirmed_at`
  // is set EQUAL to `done_at` for color-sourced records — the color IS the
  // confirmation, so there is no later confirmation step to wait on. The
  // confirming event's id is stamped on the record so the later revive can be
  // gated to THAT event.
  const recordStmts = chunksToRecord(scan, doneColorId).map((c) =>
    recordChunkCompletionStmt(db, ownerSubject, c.taskId, c.chunkId, nowIso, "color", nowIso, c.eventId),
  );
  if (recordStmts.length > 0) await db.batch(recordStmts);
  const recorded = recordStmts.length;

  // 2. REVIVE: delete a chunk's record ONLY with positive evidence of an un-paint
  // — the record is color-confirmed AND the event WHOSE COLOR CONFIRMED IT is
  // present in-window AND now OFF the done color. A failed-recolor record
  // (color_confirmed_at NULL), a deleted-event record (confirming event absent),
  // or a still-done-colored chunk is never revived; nor is a record whose chunk
  // id is carried by some OTHER event (a stray duplicate's color is not evidence
  // the user re-opened the work). A legacy record with no event_id falls back to
  // the pre-0028 any-event rule, tightened to require EVERY in-window event off
  // the done color. Runs BEFORE the fully-done classification so a just-revived
  // chunk can't count toward "done".
  const completionRows = await loadCompletionsByTask(db, ownerSubject, [...schedulerTaskIds]);
  const revivals = chunksToRevive(completionRows, scan, doneColorId);
  const revivedTaskIds = new Set(revivals.map((r) => r.taskId));
  const deleteStmts = revivals.map((r) => deleteChunkCompletionStmt(db, ownerSubject, r.chunkId));
  if (deleteStmts.length > 0) await db.batch(deleteStmts);
  if (revivedTaskIds.size > 0) {
    await db.batch(
      [...revivedTaskIds].map((taskId) =>
        db
          .prepare(
            "UPDATE tasks SET status = 'pending', scheduled_for = NULL, updated_at = ? WHERE id = ? AND owner_subject = ? AND status = 'done'",
          )
          .bind(nowIso, taskId, ownerSubject),
      ),
    );
  }

  // 3. FULLY-DONE FLIP: a task flips to 'done' only when EVERY chunk id it owns
  // has a completion record (computed AFTER the revive deletes). We need the task
  // bodies to know the full chunk set, so load them by id.
  const completedByTask = await loadCompletedChunkIdsByTask(db, ownerSubject, [...schedulerTaskIds]);
  const taskBodies = await loadTasksByIds(db, ownerSubject, [...schedulerTaskIds]);
  const fullyDoneIds = fullyDoneTaskIds(taskBodies, completedByTask);
  if (fullyDoneIds.length > 0) {
    await db.batch(
      fullyDoneIds.map((taskId) =>
        db
          .prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ? AND owner_subject = ?")
          .bind(nowIso, taskId, ownerSubject),
      ),
    );
  }

  // 4. REVIVED RE-LOAD: re-fetch the revived task bodies and keep only those that
  // belong in this window, so the live caller can re-feed them to the solver.
  const revivedTasks = revivedInWindow(
    await loadTasksByIds(db, ownerSubject, [...revivedTaskIds]),
    windowStartMs,
    windowEndMs,
    membershipNowMs ?? Date.parse(nowIso),
  );

  debugLog(env, "dbg_resolve_chunk_reconcile", {
    owner: ownerSubject,
    doneColorId,
    schedulerTaskIds: [...schedulerTaskIds],
    recorded,
    revived: [...revivedTaskIds],
    fullyDone: fullyDoneIds,
  });

  return { completedByTask, revivedTasks };
}

/* --- The reconcile's decisions, shared by the writer above and the
 * verdict-only variant below, so the two cannot drift. ------------------- */

interface ChunkEventScan {
  schedulerTaskIds: Set<string>;
  /** chunk id → every in-window event carrying it (a stray duplicate keeps its own entry). */
  inWindowChunkEvents: Map<string, CalendarEvent[]>;
  taskIdOfChunk: Map<string, string>;
}

/** Scan the window's scheduler-owned events. External events (no chunk id) are
 *  ignored — their color is the user's own and unrelated to us. One chunk id
 *  can map to SEVERAL events (a stray duplicate — the 2026-07-06 incident), so
 *  keep them all: collapsing to one entry let whichever event happened to sort
 *  last mask the others' colors. */
function scanChunkEvents(events: CalendarEvent[]): ChunkEventScan {
  const schedulerTaskIds = new Set<string>();
  const inWindowChunkEvents = new Map<string, CalendarEvent[]>();
  const taskIdOfChunk = new Map<string, string>();
  for (const e of events) {
    const chunkId = e.extendedProperties?.private?.[SCHEDULER_CHUNK_ID_KEY];
    if (!chunkId) continue;
    const hashIdx = chunkId.lastIndexOf("#");
    const taskId = hashIdx >= 0 ? chunkId.slice(0, hashIdx) : chunkId;
    schedulerTaskIds.add(taskId);
    const list = inWindowChunkEvents.get(chunkId) ?? [];
    list.push(e);
    inWindowChunkEvents.set(chunkId, list);
    taskIdOfChunk.set(chunkId, taskId);
  }
  return { schedulerTaskIds, inWindowChunkEvents, taskIdOfChunk };
}

/** RECORD: the chunks painted the done color, each with the event whose color
 *  confirms it. */
function chunksToRecord(
  scan: ChunkEventScan,
  doneColorId: string,
): { chunkId: string; taskId: string; eventId: string }[] {
  const out: { chunkId: string; taskId: string; eventId: string }[] = [];
  for (const [chunkId, chunkEvents] of scan.inWindowChunkEvents) {
    const doneEvent = doneColorId !== "" ? chunkEvents.find((e) => e.colorId === doneColorId) : undefined;
    if (doneEvent) out.push({ chunkId, taskId: scan.taskIdOfChunk.get(chunkId)!, eventId: doneEvent.id });
  }
  return out;
}

/** REVIVE: the completion records with positive evidence of an un-paint (see
 *  reconcileChunkCompletions step 2). */
function chunksToRevive(
  completionRows: Map<string, ChunkCompletionRow[]>,
  scan: ChunkEventScan,
  doneColorId: string,
): { chunkId: string; taskId: string }[] {
  const out: { chunkId: string; taskId: string }[] = [];
  for (const rows of completionRows.values()) {
    for (const row of rows) {
      if (!row.color_confirmed_at) continue; // not color-confirmed → never revive
      const chunkEvents = scan.inWindowChunkEvents.get(row.chunk_id);
      if (!chunkEvents || chunkEvents.length === 0) continue; // event absent → never revive
      if (row.event_id) {
        const confirming = chunkEvents.find((e) => e.id === row.event_id);
        if (!confirming) continue; // confirming event not in this window → no evidence
        if (doneColorId !== "" && confirming.colorId === doneColorId) continue; // still done-colored
      } else if (doneColorId !== "" && chunkEvents.some((e) => e.colorId === doneColorId)) {
        continue; // legacy record; a surviving done-colored event says the completion stands
      }
      out.push({ chunkId: row.chunk_id, taskId: row.task_id });
    }
  }
  return out;
}

/** FULLY-DONE: the tasks whose every chunk id has a completion record. */
function fullyDoneTaskIds(tasks: Task[], completedByTask: Map<string, Set<string>>): string[] {
  const out: string[] = [];
  for (const task of tasks) {
    const completed = completedByTask.get(task.id);
    if (!completed) continue;
    if (chunkIdsOfTask(task).every((cid) => completed.has(cid))) out.push(task.id);
  }
  return out;
}

/** REVIVED RE-LOAD: keep only the revived tasks that belong in this window. */
function revivedInWindow(tasks: Task[], windowStartMs: number, windowEndMs: number, nowMs: number): Task[] {
  return tasks.filter((t) =>
    taskBelongsInWindow(
      {
        pinned_at: t.pinned_at,
        // A revived task's commit stamp is intentionally cleared (the revive
        // UPDATE sets scheduled_for = NULL), so it re-enters the backlog fresh.
        scheduled_for: null,
        earliest_start: t.earliest_start,
        // Pass the task's REAL template_id: a recurring occurrence stores it in
        // the body (materialiser-written), so it survives loadTasksByIds.
        // taskBelongsInWindow gates the earliest_start anchor on template_id !=
        // null, so a recurring occurrence whose only window anchor IS its
        // earliest_start would be loosely admitted under a hardcoded null.
        template_id: t.template_id ?? null,
        deadline: t.deadline,
      },
      windowStartMs,
      windowEndMs,
      nowMs,
    ),
  );
}

/** The meeting find's verdict-only reconcile (card M3b): the same
 *  `{completedByTask, revivedTasks}` reconcileChunkCompletions returns, from
 *  the same inputs and D1 state, computed without writing chunk_completions or
 *  tasks. It simulates the writer's three batches (record, revive, fully-done
 *  flip) on what it read: a recorded chunk joins its task's completed set, a
 *  revived chunk leaves it, and a revived task carries the updated_at the
 *  writer's status UPDATEs would have stamped. Logs dbg_prepare_chunk_reconcile
 *  with `logFields` (the find's trigger), never the resolve's line. */
export async function chunkCompletionVerdict(
  db: D1Database,
  env: Env,
  ownerSubject: string,
  events: CalendarEvent[],
  windowStartMs: number,
  windowEndMs: number,
  defaultDoneColorId: string,
  membershipNowMs: number | undefined,
  logFields: Record<string, unknown>,
): Promise<{ completedByTask: Map<string, Set<string>>; revivedTasks: Task[] }> {
  const nowIso = new Date().toISOString();
  const doneColorId = await getDoneColorId(db, ownerSubject, defaultDoneColorId);
  const scan = scanChunkEvents(events);
  const { schedulerTaskIds } = scan;

  // 1. RECORD, simulated: INSERT OR IGNORE on (owner_subject, chunk_id), so a
  // chunk that already has a record keeps it; a new one appends to its task.
  const records = chunksToRecord(scan, doneColorId);
  const loaded = await loadCompletionsByTask(db, ownerSubject, [...schedulerTaskIds]);
  const rows = new Map<string, ChunkCompletionRow[]>([...loaded].map(([k, v]) => [k, [...v]]));
  const haveChunk = new Set([...loaded.values()].flat().map((r) => r.chunk_id));
  for (const c of records) {
    if (haveChunk.has(c.chunkId)) continue;
    haveChunk.add(c.chunkId);
    const list = rows.get(c.taskId) ?? [];
    list.push({
      task_id: c.taskId,
      chunk_id: c.chunkId,
      done_at: nowIso,
      color_confirmed_at: nowIso,
      source: "color",
      event_id: c.eventId,
    });
    rows.set(c.taskId, list);
  }

  // 2. REVIVE, simulated: the deleted chunks leave the completed sets.
  const revivals = chunksToRevive(rows, scan, doneColorId);
  const revivedChunkIds = new Set(revivals.map((r) => r.chunkId));
  const revivedTaskIds = new Set(revivals.map((r) => r.taskId));
  const completedByTask = new Map<string, Set<string>>();
  for (const [taskId, list] of rows) {
    const kept = list.filter((r) => !revivedChunkIds.has(r.chunk_id));
    if (kept.length > 0) completedByTask.set(taskId, new Set(kept.map((r) => r.chunk_id)));
  }

  // 3. FULLY-DONE, computed only.
  const fullyDone = fullyDoneTaskIds(await loadTasksByIds(db, ownerSubject, [...schedulerTaskIds]), completedByTask);

  // 4. REVIVED RE-LOAD: the writer stamps updated_at = now on a revived task
  // whose status it flips back from 'done', and on any task it flips to 'done'.
  const revivedIds = [...revivedTaskIds];
  const statusById = new Map<string, string>();
  if (revivedIds.length > 0) {
    const ph = revivedIds.map(() => "?").join(", ");
    const { results } = await db
      .prepare(`SELECT id, status FROM tasks WHERE owner_subject = ? AND id IN (${ph})`)
      .bind(ownerSubject, ...revivedIds)
      .all<{ id: string; status: string }>();
    for (const r of results) statusById.set(r.id, r.status);
  }
  const fullyDoneSet = new Set(fullyDone);
  const revivedTasks = revivedInWindow(
    (await loadTasksByIds(db, ownerSubject, revivedIds)).map((t) =>
      statusById.get(t.id) === "done" || fullyDoneSet.has(t.id) ? { ...t, updated_at: nowIso } : t,
    ),
    windowStartMs,
    windowEndMs,
    membershipNowMs ?? Date.parse(nowIso),
  );

  debugLog(env, "dbg_prepare_chunk_reconcile", {
    owner: ownerSubject,
    doneColorId,
    schedulerTaskIds: [...schedulerTaskIds],
    recorded: records.length,
    revived: revivedIds,
    fullyDone,
    ...logFields,
  });

  return { completedByTask, revivedTasks };
}
