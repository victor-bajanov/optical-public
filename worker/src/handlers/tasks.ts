import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Env } from "../env";
import { isPrivateTaskBody, hidesPrivate } from "../delegations/private-access";
import { delegationEnabled } from "../auth/credential-route";
import { REDACTED_TITLE } from "../diff/redact-snapshot";
import type { CalendarProvider } from "../providers/calendar-provider";
import { TaskCreate, TaskPatch, TaskPatchFlagOff, TaskStatus } from "../schema/task";
import { TaskResponse } from "../schema/task-response";
import { D } from "../schema/descriptions";
import { insertTaskRowWithinQuota, getTaskRow, listTasks, deleteRow, patchTaskRowStmt, TASKS_ROW_QUOTA } from "../db/d1";
import { getDoneColorId, getHomeTz } from "../db/users";
import { defaultCalendarProvider } from "../index-providers";
import { recolorTaskChunks } from "../planning/recolor-done";
import { deleteTaskChunks, SCHEDULER_HORIZON_MS } from "../planning/scheduler-chunks";
import { localWeekWindow } from "../planning/datetime";
import { recordChunkCompletionStmt, deleteTaskCompletions, deleteTaskCompletionsStmt } from "../db/chunk-completions";
import { chunkIdsOfTask } from "../planning/chunk-ids";
import { MEETING_SOURCE_KIND } from "../meetings/identify";
import { canonicalJson } from "../confirm/defer";
import { quotaExceeded, quotaExceededResponse } from "../db/quotas";
import { sameJsonValue } from "../group-moves/memo";
import { readGroupMoveConfig } from "../group-moves/config";

type Vars = { ownerSubject: string; actorSubject?: string; calendarProvider?: CalendarProvider };

interface PrivacyView {
  /** The reader is a delegate without the owner's private-event access. */
  hide: boolean;
  view<T>(t: T): T;
}

/** The group-placement memo as a task response carries it (G10): commit's
 *  `recheck` snapshot (participant HMACs and their busy) is internal, so it
 *  is left out. Storage keeps it; only responses are shaped here. */
function placementView(memo: unknown): unknown {
  if (!memo || typeof memo !== "object" || Array.isArray(memo) || !("recheck" in memo)) return memo;
  const { recheck: _r, ...rest } = memo as Record<string, unknown>;
  return rest;
}

/** Every task response (getTask, listTasks, updateTask) passes through view.
 *  Decision 37 (delegated access): under act-as, a delegate without the
 *  owner's private-event access reads a task whose title may be a private
 *  event's (isPrivateTaskBody) with the title "Busy" and no meeting_attendees
 *  (G18). With DELEGATION_ENABLED
 *  off, source.private is stripped so responses are today's shape. G10: the
 *  group-placement memo goes out without its `recheck`. */
async function privacyView(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<PrivacyView> {
  const hide = hidesPrivate(c.var);
  const flagOn = delegationEnabled(c.env);
  const groupOn = readGroupMoveConfig(c.env).enabled;
  return {
    hide,
    view<T>(t: T): T {
      let out = t;
      // G22: meeting_attendees and group_placement ride
      // GROUP_COST_MOVES_ENABLED. Flag off, a value stored while it was on
      // stays in the row but no response shows it.
      if (!groupOn && out && typeof out === "object" && ("meeting_attendees" in out || "group_placement" in out)) {
        const { meeting_attendees: _a, group_placement: _g, ...rest } = out as Record<string, unknown>;
        out = rest as T;
      }
      if (out && typeof out === "object" && "group_placement" in out) {
        out = { ...out, group_placement: placementView((out as Record<string, unknown>).group_placement) };
      }
      if (hide && isPrivateTaskBody(out)) {
        // G18: the attendee addresses are hidden with the title.
        const { meeting_attendees: _a, ...rest } = out as Record<string, unknown>;
        out = { ...rest, title: REDACTED_TITLE } as T;
      }
      const source = (out as { source?: Record<string, unknown> | null }).source;
      if (!flagOn && source && "private" in source) {
        const { private: _p, ...rest } = source;
        out = { ...out, source: rest };
      }
      return out;
    },
  };
}

// source.kind "meeting" is server-owned (O9.5). A meeting-kind row is what the
// resolve promotes to a MOVABLE meeting, which a commit then moves with
// sendUpdates=all. Only meetings/sync.ts writes one, and only for an event
// isOwnedMovableMeeting accepts. A client that could set the kind, or re-point a
// meeting row's external_id, could make any event it can name movable: a
// poll-booked event (getMeetingPoll.gcalEventId), a booking, someone else's
// meeting. So a client may never write a meeting source and may never change the
// source of a meeting row. Echoing a meeting row's stored source back unchanged
// is a no-op and is accepted, so a GET-modify-PATCH round trip still works.
// source.private (decision 37, delegated access) is server-owned the same
// way: only the sync marks a meeting imported from a private event, no client
// sets it, and a PATCH keeps a meeting row's stored source whole.
type SourceLike = { kind?: unknown; external_id?: unknown; private?: unknown } | null | undefined;

const INVALID_SOURCE_MESSAGE =
  "source.kind 'meeting' and source.private are server-owned: they cannot be set by a client, and a meeting task's source cannot be changed";

function invalidSourceBody() {
  return { error: "invalid_source", issues: [{ path: ["source"], message: INVALID_SOURCE_MESSAGE }] };
}

function isMeetingSource(s: SourceLike): boolean {
  return s?.kind === MEETING_SOURCE_KIND;
}

/** True when a PATCH's `source` would forge or alter a meeting source. */
function patchForgesMeetingSource(patched: SourceLike, stored: SourceLike): boolean {
  if (!isMeetingSource(patched) && !isMeetingSource(stored)) return false;
  return !(patched?.kind === stored?.kind && patched?.external_id === stored?.external_id);
}

// SR-04: on a meeting row these are the live event's (meetings/sync.ts writes
// title, duration_minutes and the earliest_start marker from it at every
// change) or would make the row something commit can't apply to one real event
// (chunks, group_policy) or stop it being a meeting (context). A client that
// could set the length would have the next commit stretch the real event and
// notify every attendee. Any other value than the stored one is refused, so a
// GET-modify-PATCH echo still works; source keeps its own invalid_source answer.
export const MEETING_LOCKED_FIELDS = ["title", "context", "duration_minutes", "chunks", "group_policy", "earliest_start"] as const;

/** G18: two attendee lists name the same people. Compared as sets of
 *  lower-cased addresses, so order, case and repeats don't matter (the sync
 *  dedupes case-insensitively and keeps the event's order). */
function sameAddressSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const norm = (l: unknown[]) => [...new Set(l.map((x) => String(x).toLowerCase()))].sort().join("\n");
  return norm(a) === norm(b);
}

/** The locked fields a PATCH of a meeting row would change, in MEETING_LOCKED_FIELDS order. */
function changedMeetingFields(patch: Record<string, unknown>, stored: Record<string, unknown>): string[] {
  return MEETING_LOCKED_FIELDS.filter((k) => k in patch && canonicalJson(patch[k]) !== canonicalJson(stored[k]));
}

export const tasksApp = new OpenAPIHono<{ Bindings: Env; Variables: Vars }>();

// ── POST /tasks ────────────────────────────────────────────────────────────

const postTaskRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "createTask",
  summary: "Create a new task in optical's planner.",
  description: "Create a task for the planner. The request body is the full constraint surface: timing (deadline, earliest_start, preferred_windows, pinned_at), shape (duration_minutes XOR chunks + group_policy), and relationships (dependencies, project_id). Returns the created task with its server-assigned id. source.kind 'meeting' is server-owned (only the owned-meetings sync writes it) and is refused with 400 invalid_source. An owner may hold at most 20,000 task rows (every status counted); past that a create is 409 quota_exceeded {resource:'tasks', limit} and writes nothing (recurring-template instances are still created, up to 40,000 rows in total).",
  security: [{ BearerAuth: [] }],
  request: {
    body: { content: { "application/json": { schema: TaskCreate } }, required: true },
  },
  responses: {
    201: {
      content: { "application/json": { schema: TaskResponse } },
      description: "Created task",
    },
    400: {
      content: {
        "application/json": {
          schema: z.object({ error: z.string(), issues: z.array(z.unknown()).optional() }),
        },
      },
      description: "Validation error ('validation_failed' with a zod issue list), or 'invalid_source' when the body sets source.kind 'meeting' (server-owned).",
    },
    ...quotaExceededResponse("tasks", TASKS_ROW_QUOTA, "task rows held at once, every status counted", "Nothing prunes done rows: delete old tasks to make room; waiting does not help."),
  },
});

tasksApp.openapi(postTaskRoute, async (c) => {
  const ownerSubject = c.get("ownerSubject") as string;
  const parsed = c.req.valid("json");
  if (isMeetingSource(parsed.source) || parsed.source?.private === true) return c.json(invalidSourceBody(), 400);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const status = parsed.status ?? "pending";
  const body = { ...parsed, id, status, created_at: now, updated_at: now };
  const inserted = await insertTaskRowWithinQuota(c.env.DB, ownerSubject, {
    id,
    body,
    template_id: parsed.template_id ?? null,
    project_id: parsed.project_id ?? null,
    status,
    created_at: now,
    updated_at: now,
  });
  if (!inserted) return c.json(quotaExceeded("tasks", TASKS_ROW_QUOTA), 409) as any;
  return c.json(body as z.infer<typeof TaskResponse>, 201);
});

// ── GET /tasks ─────────────────────────────────────────────────────────────

const ListQuery = z.object({
  status: TaskStatus.describe(D.taskList.status).optional(),
  project_id: z.string().uuid().describe(D.taskList.project_id).optional(),
  from: z.string().describe(D.taskList.from).optional(),
  to: z.string().describe(D.taskList.to).optional(),
});

const getTasksRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "listTasks",
  summary: "List tasks, optionally filtered by status / project / date range.",
  description: "List tasks, optionally filtered by status, project_id, or a date range. Returns an array of full task objects.",
  security: [{ BearerAuth: [] }],
  request: { query: ListQuery },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ tasks: z.array(TaskResponse).describe(D.response.tasks) }) },
      },
      description: "List of tasks",
    },
  },
});

tasksApp.openapi(getTasksRoute, async (c) => {
  const ownerSubject = c.get("ownerSubject") as string;
  const q = c.req.valid("query");
  const rows = await listTasks<Record<string, unknown>>(c.env.DB, ownerSubject, q);
  const { view } = await privacyView(c);
  return c.json({
    tasks: rows.map((r) => view({ ...r.body, id: r.id, status: r.status, created_at: r.created_at, updated_at: r.updated_at })) as z.infer<typeof TaskResponse>[],
  });
});

// ── GET /tasks/:id ─────────────────────────────────────────────────────────

const getTaskRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "getTask",
  summary: "Retrieve a single task by id.",
  description: "Retrieve a single task by id, including all constraints and current status.",
  security: [{ BearerAuth: [] }],
  responses: {
    200: {
      content: { "application/json": { schema: TaskResponse } },
      description: "Task",
    },
    404: {
      content: { "application/json": { schema: z.object({ error: z.string() }) } },
      description: "Not found",
    },
  },
});

tasksApp.openapi(getTaskRoute, async (c) => {
  const ownerSubject = c.get("ownerSubject") as string;
  const row = await getTaskRow(c.env.DB, ownerSubject, c.req.param("id"));
  if (!row) return c.json({ error: "not_found" }, 404) as any;
  const { view } = await privacyView(c);
  return c.json(view({ ...(row.body as object), id: row.id, status: row.status, created_at: row.created_at, updated_at: row.updated_at }) as z.infer<typeof TaskResponse>) as any;
});

// ── PATCH /tasks/:id ───────────────────────────────────────────────────────

const patchTaskRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "updateTask",
  summary: "Update fields on an existing task.",
  description: "Patch fields on an existing task. Only provided fields change; the duration_minutes/chunks/group_policy invariant is re-checked on the merged result. A pending→done transition also best-effort recolors the task's scheduler calendar chunks to the done color (scanning 28 days back and forward of the current week), and each chunk's completion is color-confirmed only when its event was actually reached — so the un-done-by-color revive can only ever be triggered by repainting that exact verified event. Patching any timing field (pinned_at, earliest_start, preferred_windows, deadline — including setting one to null) clears the system placement stamp left by the last committed plan, so the task re-enters the backlog for the resolve window implied by its new constraints; this is the supported way to bring a dropped or past-week task forward (no delete-and-re-create needed). source is server-owned on a meeting row: setting source.kind 'meeting' on any task, or changing a meeting row's source, is refused with 400 invalid_source; echoing the stored source back unchanged is accepted. A meeting row's length and identity are its calendar event's: a PATCH of a meeting row that changes title, context, duration_minutes, chunks, group_policy or earliest_start is refused as a whole with 400 invalid_meeting_patch, naming every such field in `fields` (echoing a stored value back unchanged is accepted); change the meeting in the calendar instead. meeting_attendees (only where the deployment enables group-cost moves, GROUP_COST_MOVES_ENABLED; otherwise the key is refused as an unrecognized key, 400 from the request validator) is server-written: echoing a meeting row's stored list (as a set) is accepted, and any other value, or any value on a task that isn't a meeting, is 400 invalid_meeting_patch naming it. priority, must_include, attendee_enforcement, pinned_at and the other fields stay writable.",
  security: [{ BearerAuth: [] }],
  request: {
    body: { content: { "application/json": { schema: TaskPatch } }, required: true },
  },
  responses: {
    200: {
      content: { "application/json": { schema: TaskResponse } },
      description: "Updated task",
    },
    400: {
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            issues: z.array(z.unknown()).optional(),
            fields: z
              .array(z.string())
              .optional()
              .describe("invalid_meeting_patch only: every locked field of the meeting row the PATCH would have changed."),
          }),
        },
      },
      description: "Validation error ('validation_failed' with a zod issue list), 'invalid_source' when the body sets source.kind 'meeting' (server-owned), or 'invalid_meeting_patch' with `fields` when it changes a meeting row's title, context, duration_minutes, chunks, group_policy or earliest_start (the calendar event owns them), or, where group-cost moves are enabled, sets meeting_attendees to anything but a meeting row's stored list (nothing is written).",
    },
    404: {
      content: { "application/json": { schema: z.object({ error: z.string() }) } },
      description: "Not found",
    },
  },
});

/** hono/validator's jsonRegex (dist/validator/validator.js), which hono
 *  doesn't export: the Content-Types under which its json validator reads
 *  the body. */
const HONO_JSON_CONTENT_TYPE = /^application\/([a-z-\.]+\+)?json(;\s*[a-zA-Z0-9\-]+\=([^;]+))*$/;

/** G22: updateTask's request hook. With GROUP_COST_MOVES_ENABLED off,
 *  meeting_attendees and group_placement aren't part of the API, so the body
 *  is validated against main's TaskPatch (TaskPatchFlagOff) instead, and a
 *  failure gets main's answer: tasksApp has no defaultHook, so that is
 *  @hono/zod-validator's default, the failed safeParse result itself, 400.
 *  Flag on (and every other target), returning nothing leaves the
 *  validator's own result in charge, as without a hook. */
// Promise<any>: the route's typed responses have no 400 of this shape; the
// handler's own refusals are cast the same way.
const patchBodyHook = async (result: { target: string }, c: Context<{ Bindings: Env; Variables: Vars }>): Promise<any> => {
  if (result.target !== "json" || readGroupMoveConfig(c.env).enabled) return undefined;
  // Hono's json validator reads the body only under a JSON Content-Type and
  // otherwise validates {} (which main's schema accepts: an empty patch).
  const contentType = c.req.header("Content-Type");
  if (!contentType || !HONO_JSON_CONTENT_TYPE.test(contentType)) return undefined;
  // The raw body (Hono cached it), not the flag-on schema's parse of it.
  const main = TaskPatchFlagOff.safeParse(await c.req.json());
  return main.success ? undefined : c.json(main, 400);
};

tasksApp.openapi(patchTaskRoute, async (c) => {
  const ownerSubject = c.get("ownerSubject") as string;
  // The hook argument widens the path type; the route always has {id}.
  const id = c.req.param("id") as string;
  const existing = await getTaskRow<Record<string, unknown>>(c.env.DB, ownerSubject, id);
  if (!existing) return c.json({ error: "not_found" }, 404) as any;
  const privacy = await privacyView(c);
  const patch = { ...c.req.valid("json") };
  // Decision 37 (fix list 5): the "Busy" a delegate without private access
  // was shown is not a rename; a GET-modify-PATCH must not write it back.
  if (privacy.hide && isPrivateTaskBody(existing.body) && patch.title === REDACTED_TITLE) delete patch.title;
  // G18: meeting_attendees is the sync's (meetings/sync.ts); G9:
  // group_placement is the resolve's and commit's (group-moves/memo.ts). Both
  // are set aside so the strict re-parse of the stored body accepts the row,
  // and put back unchanged below. (The row UPDATE then takes group_placement
  // from the row at write time, G19, so `next`'s copy only feeds the response.)
  const {
    id: _id,
    created_at: _ca,
    updated_at: _ua,
    meeting_attendees: storedAttendees,
    group_placement: storedPlacement,
    ...existingBody
  } = existing.body as Record<string, unknown>;
  const storedSource = existingBody.source as SourceLike;
  if ("source" in patch && patchForgesMeetingSource(patch.source, storedSource)) {
    return c.json(invalidSourceBody(), 400) as any;
  }
  if ("source" in patch && !isMeetingSource(storedSource) && (patch.source as SourceLike)?.private === true) {
    return c.json(invalidSourceBody(), 400) as any;
  }
  // G18: an echo of a meeting row's stored attendee list is dropped; any other
  // value, or any value on a non-meeting row, is a write of a server-owned
  // field and is refused like the SR-04 fields.
  const attendeesChanged =
    "meeting_attendees" in patch && !(isMeetingSource(storedSource) && sameAddressSet(patch.meeting_attendees, storedAttendees));
  delete patch.meeting_attendees;
  // G9: the same for the group-placement memo: only an echo deep-equal to a
  // meeting row's stored memo passes (and is dropped). G10: responses leave
  // out its `recheck`, so the memo as a read returned it is an echo too.
  const placementChanged =
    "group_placement" in patch &&
    !(
      isMeetingSource(storedSource) &&
      storedPlacement !== undefined &&
      (sameJsonValue(patch.group_placement, storedPlacement) ||
        sameJsonValue(patch.group_placement, placementView(storedPlacement)))
    );
  delete patch.group_placement;
  if (isMeetingSource(storedSource) || attendeesChanged || placementChanged) {
    const fields = [
      ...changedMeetingFields(patch, existingBody),
      ...(attendeesChanged ? ["meeting_attendees"] : []),
      ...(placementChanged ? ["group_placement"] : []),
    ];
    if (fields.length > 0) return c.json({ error: "invalid_meeting_patch", fields }, 400) as any;
  }
  // A meeting row's stored source stays whole (its private mark included):
  // the check above already refused any change to its kind or external_id.
  const merged = { ...existingBody, ...patch, ...(isMeetingSource(storedSource) ? { source: storedSource } : {}) };
  const reparsed = TaskCreate.safeParse(merged);
  if (!reparsed.success) return c.json({ error: "validation_failed", issues: reparsed.error.issues }, 400) as any;
  const now = new Date().toISOString();

  // Column is authoritative for status (D3). Only adopt a patched status; otherwise
  // keep the column's current value so PATCH never re-derives status from the
  // (possibly stale) body JSON and clobbers a concurrent commit/done flip (X7/L1).
  const statusPatched = "status" in patch;
  const status = statusPatched ? (reparsed.data.status as string) : existing.status;
  const next = {
    ...reparsed.data,
    ...(storedAttendees !== undefined ? { meeting_attendees: storedAttendees } : {}),
    ...(storedPlacement !== undefined ? { group_placement: storedPlacement } : {}),
    id, status, created_at: existing.created_at, updated_at: now,
  };

  const TIMING_KEYS = ["pinned_at", "earliest_start", "preferred_windows", "deadline"];
  const timingPatched = TIMING_KEYS.some((k) => k in patch);
  const chunksPatched = "chunks" in patch || "duration_minutes" in patch;
  const toDone = statusPatched && status === "done" && existing.status !== "done";
  const fromDone = statusPatched && existing.status === "done" && status !== "done";

  // Best-effort calendar recolor — Google I/O, cannot join a D1 batch. Runs BEFORE
  // the batch so color_confirmed_at reflects PER-CHUNK recolor coverage (DC2).
  // Records, not color, are the source of truth for done-ness. The scan reaches
  // 28 days back as well as forward: a task is often done-marked after its
  // chunk's week has elapsed (incident 2026-07-06), and a past-week event left
  // off the done color while its record claimed confirmation is exactly the
  // false-revival landmine.
  // Anchored on the owner's own local week (effective tz), like every other
  // week-identity site. Only a recolor reads the scan, so skip the users lookup
  // on every other PATCH.
  const scanTz = toDone || fromDone ? await getHomeTz(c.env.DB, ownerSubject, c.env.SCHEDULER_TZ) : c.env.SCHEDULER_TZ;
  const weekStart = localWeekWindow(now, scanTz).start;
  const scanStart = new Date(Date.parse(weekStart) - 28 * 24 * 3600 * 1000).toISOString();
  const scanEnd = new Date(Date.parse(weekStart) + 28 * 24 * 3600 * 1000).toISOString();
  // chunk_id → confirming event id, populated only for chunks whose event the
  // recolor actually SAW (repainted or already done-colored). A chunk outside
  // the scan, or with no event at all, stays unconfirmed — the revive-scan then
  // can never mistake its stale color for a user un-paint.
  let confirmedEvents = new Map<string, string>();
  if (toDone) {
    try {
      const cal = c.var.calendarProvider ?? await defaultCalendarProvider(c.env, ownerSubject, undefined, { actor: c.var.actorSubject });
      // Provider-shaped floor under users.done_color_id, above env.DONE_COLOR_ID
      // (Card H) — a NULL row on a Microsoft-provider subject must resolve to
      // "Optical Done", not Google's numeric env default.
      const doneColorId = await getDoneColorId(c.env.DB, ownerSubject, cal.defaultDoneColorId ?? c.env.DONE_COLOR_ID ?? "");
      confirmedEvents = (await recolorTaskChunks(cal, id, doneColorId, scanStart, scanEnd)).seenEvents;
    } catch (err) {
      console.warn(`done-recolor failed for task ${id}: ${String(err)}`);
    }
  } else if (fromDone) {
    try {
      const cal = c.var.calendarProvider ?? await defaultCalendarProvider(c.env, ownerSubject, undefined, { actor: c.var.actorSubject });
      // ?? (not ||): a provider's undoneColorId can legitimately be "" (Microsoft
      // category clear), which must survive the fallback to CREATE_COLOR_ID.
      const createColorId = cal.undoneColorId ?? c.env.CREATE_COLOR_ID ?? "5";
      await recolorTaskChunks(cal, id, createColorId, scanStart, scanEnd);
    } catch (err) {
      console.warn(`undo-recolor failed for task ${id}: ${String(err)}`);
    }
  }

  // One atomic batch: the touched-surfaces task UPDATE + completion-record writes.
  // body/updated_at always; status/template_id/project_id only when patched; clear
  // scheduled_for in the SAME statement on a timing edit (X7 — closes L1/L2/L10).
  const stmts: D1PreparedStatement[] = [
    patchTaskRowStmt(c.env.DB, ownerSubject, id, {
      body: next,
      updatedAt: now,
      ...(statusPatched ? { status } : {}),
      ...("template_id" in patch ? { templateId: reparsed.data.template_id ?? null } : {}),
      ...("project_id" in patch ? { projectId: reparsed.data.project_id ?? null } : {}),
      clearScheduledFor: timingPatched,
    }),
  ];
  // A chunks/duration edit re-defines chunk identity, and a done→non-done undo must
  // clear stale completion records (DC1) — both drop every record for the task.
  if (chunksPatched || fromDone) {
    stmts.push(deleteTaskCompletionsStmt(c.env.DB, ownerSubject, id));
  }
  // non-done→done: record a completion for every chunk. color_confirmed_at is
  // set PER CHUNK, only when the recolor actually saw that chunk's event, and
  // the confirming event id is stamped alongside — so neither a failed recolor
  // nor an unreachable/absent event is ever read as a user un-paint by the
  // revive-scan, and only that exact event's repaint can revive it (DC2).
  if (toDone) {
    for (const chunkId of chunkIdsOfTask(next as any)) {
      const eventId = confirmedEvents.get(chunkId) ?? null;
      stmts.push(recordChunkCompletionStmt(c.env.DB, ownerSubject, id, chunkId, now, "api", eventId ? now : null, eventId));
    }
  }
  await c.env.DB.batch(stmts);

  return c.json(privacy.view(next) as z.infer<typeof TaskResponse>);
}, patchBodyHook);

// ── DELETE /tasks/:id ──────────────────────────────────────────────────────

const deleteTaskRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "deleteTask",
  summary: "Delete a task by id.",
  description:
    "Delete a task by id. Returns 204 on success, 404 if it does not exist. " +
    "Deleting a materialised recurring instance (one created from a template) is " +
    "treated as a permanent skip of that occurrence (RFC-5545 EXDATE): the row is " +
    "removed and the occurrence is never re-created by a future sweep. There is no " +
    "API to un-skip an occurrence; recreate the task manually to restore it.",
  security: [{ BearerAuth: [] }],
  responses: {
    204: { description: "Deleted" },
    404: {
      content: { "application/json": { schema: z.object({ error: z.string() }) } },
      description: "Not found",
    },
  },
});

tasksApp.openapi(deleteTaskRoute, async (c) => {
  const ownerSubject = c.get("ownerSubject") as string;
  const id = c.req.param("id");
  const existing = await getTaskRow<Record<string, unknown>>(c.env.DB, ownerSubject, id);
  if (!existing) return c.json({ error: "not_found" }, 404);

  // X1: best-effort cleanup of the task's scheduler chunk events before the row
  // is removed. There is no later commit reconcile for a deleted task, so any
  // chunk left on the calendar orphans permanently and the next resolve places
  // other work over it. Best-effort: a Calendar error must never block the
  // delete (same contract as the offboard sweep / done-recolor). Calendar first,
  // while the task context is still present; D1 delete below.
  try {
    const now = new Date().toISOString();
    const horizonEnd = new Date(Date.now() + SCHEDULER_HORIZON_MS).toISOString();
    const cal = c.var.calendarProvider ?? await defaultCalendarProvider(c.env, ownerSubject, undefined, { actor: c.var.actorSubject });
    await deleteTaskChunks(cal, id, now, horizonEnd);
  } catch (err) {
    console.warn(`DELETE task ${id}: scheduler-chunk cleanup failed (continuing): ${String(err)}`);
  }

  // For a materialised recurring instance, deletion is an RFC-5545 EXDATE "skip":
  // hard-delete the row AND record the occurrence so the sweep never re-creates it.
  // Atomic batch so we never delete without recording (or vice versa). RC2.
  if (existing.template_id && existing.occurrence_date) {
    const now = new Date().toISOString();
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM tasks WHERE id = ? AND owner_subject = ?").bind(id, ownerSubject),
      c.env.DB
        .prepare("INSERT OR IGNORE INTO template_exclusions (owner_subject, template_id, occurrence_date, created_at) VALUES (?, ?, ?, ?)")
        .bind(ownerSubject, existing.template_id, existing.occurrence_date, now),
      c.env.DB.prepare("DELETE FROM chunk_completions WHERE owner_subject = ? AND task_id = ?").bind(ownerSubject, id),
    ]);
    return c.body(null, 204);
  }

  // Template instance with no occurrence_date should not exist post-backfill;
  // there is no key to exclude on, so hard-delete and warn.
  if (existing.template_id && !existing.occurrence_date) {
    console.warn(`DELETE task ${id}: template instance missing occurrence_date — deleting without EXDATE`);
  }

  await deleteRow(c.env.DB, ownerSubject, "tasks", id);
  await deleteTaskCompletions(c.env.DB, ownerSubject, id);
  return c.body(null, 204);
});
