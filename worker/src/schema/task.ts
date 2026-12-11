import { z } from "zod";
import { ContextEnum, IanaZone, IsoDateTime, TimeOfDay, Uuid } from "./common";
import { D } from "./descriptions";

/** SR-02: caps on every free-size task field (plan 2026-11-10-secfix-wave-3 §3).
 *  Generous on purpose: each sits well above any real shape (a 40 h task in 1 h
 *  chunks is 40 chunks; 7 days × 3 windows is 21 windows; Graph event ids are
 *  ≈ 170 chars), so only a body built to fill storage reaches one. A template's
 *  task_body inherits them through TaskBase. */
export const TASK_LIMITS = {
  location: 500,
  chunks: 100,
  preferred_windows: 50,
  preferred_window_days: 7,
  dependencies: 50,
  /** before_event.ref and source.external_id: provider event ids. Google's
   *  documented maximum for an event id is 1024 (a client-set id; generated
   *  ones are ≈ 26), Graph's ≈ 170. The meeting sync writes the event id into
   *  source.external_id and every PATCH re-parses the stored body, so a lower
   *  cap could freeze a legitimately imported meeting. */
  external_ref: 1024,
  movable_verdict_reason: 200,
  /** G18: only an echo of the stored list is ever accepted on PATCH. */
  meeting_attendees: 1000,
} as const;

const Chunk = z
  .object({ duration_minutes: z.number().int().positive().describe(D.task.chunks.duration_minutes) })
  .strict();

const GroupPolicy = z
  .object({
    same_day: z.boolean().describe(D.task.group_policy.same_day),
    ordered: z.boolean().describe(D.task.group_policy.ordered),
  })
  .strict();

const Deadline = z
  .object({
    at: IsoDateTime.describe(D.task.deadline.at),
    hard: z.boolean().describe(D.task.deadline.hard),
    penalty_per_15min: z.number().nonnegative().describe(D.task.deadline.penalty_per_15min).optional(),
  })
  .strict();

export const PreferredWindow = z
  .object({
    days: z.array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])).min(1).max(TASK_LIMITS.preferred_window_days).describe(D.task.preferred_windows.days),
    start: TimeOfDay.describe(D.task.preferred_windows.start),
    end: TimeOfDay.describe(D.task.preferred_windows.end),
    hard: z.boolean().describe(D.task.preferred_windows.hard),
    tz: IanaZone.describe(D.task.preferred_windows.tz).optional(),
  })
  .strict();

const Dependency = z.discriminatedUnion("type", [
  z.object({ type: z.literal("after_task"), ref: Uuid.describe(D.task.dependencies.ref), hard: z.boolean().describe(D.task.dependencies.hard) }).strict(),
  z.object({ type: z.literal("before_event"), ref: z.string().min(1).max(TASK_LIMITS.external_ref).describe(D.task.dependencies.ref), hard: z.boolean().describe(D.task.dependencies.hard) }).strict(),
]);

const Source = z
  .object({
    kind: z.enum(["mcp", "rest", "shortcut", "cron", "webhook", "meeting"]).describe(D.task.source.kind),
    external_id: z.string().max(TASK_LIMITS.external_ref).describe(D.task.source.external_id).nullable(),
    private: z.boolean().describe(D.task.source.private).optional(),
  })
  .strict();

// System-maintained (see src/meetings/movable-verdict.ts). Declared here because
// PATCH re-parses the STORED body against this strict schema, so an undeclared
// field the planner writes would 400 every patch of a meeting task. `reason` is
// a plain string, not an enum: a resolve that learns a new freeze reason must
// never turn into a 400 on an unrelated PATCH.
const MovableVerdict = z
  .object({
    at: IsoDateTime.describe(D.task.movable_verdict.at),
    ok: z.boolean().describe(D.task.movable_verdict.ok),
    reason: z.string().max(TASK_LIMITS.movable_verdict_reason).describe(D.task.movable_verdict.reason).nullable(),
  })
  .strict();

const StatusEnum = z.enum(["pending", "scheduled", "committed", "done", "cancelled"]);

export const TaskBase = z.object({
  title: z.string().min(1).max(500).describe(D.task.title),
  context: ContextEnum.describe(D.task.context),
  priority: z.number().int().min(0).max(100).describe(D.task.priority),
  location: z.string().max(TASK_LIMITS.location).describe(D.task.location).nullable().optional(),
  effort_estimate_confidence: z.enum(["low", "medium", "high"]).describe(D.task.effort_estimate_confidence).optional(),

  duration_minutes: z.number().int().positive().describe(D.task.duration_minutes).optional(),
  chunks: z.array(Chunk).min(2).max(TASK_LIMITS.chunks).describe(D.task.chunks.$).optional(),
  group_policy: GroupPolicy.describe(D.task.group_policy.$).optional(),

  deadline: Deadline.describe(D.task.deadline.$).nullable().optional(),
  earliest_start: IsoDateTime.describe(D.task.earliest_start).nullable().optional(),
  preferred_windows: z.array(PreferredWindow).max(TASK_LIMITS.preferred_windows).describe(D.task.preferred_windows.$).optional(),
  dependencies: z.array(Dependency).max(TASK_LIMITS.dependencies).describe(D.task.dependencies.$).optional(),

  pinned_at: IsoDateTime.describe(D.task.pinned_at).nullable().optional(),
  must_include: z.boolean().describe(D.task.must_include).default(false),
  template_id: Uuid.describe(D.task.template_id).nullable().optional(),
  project_id: Uuid.describe(D.task.project_id).nullable().optional(),

  source: Source.describe(D.task.source.$).optional(),
  status: StatusEnum.describe(D.task.status).optional(),

  attendee_enforcement: z
    .enum(["accepted", "accepted_or_tentative", "not_declined"])
    .describe(D.task.attendee_enforcement)
    .nullable()
    .optional(),

  movable_verdict: MovableVerdict.describe(D.task.movable_verdict.$).nullable().optional(),
}).strict();

// Cross-field invariants from §3.1:
//  - exactly one of {duration_minutes, chunks}
//  - group_policy iff chunks
export const TaskCreate = TaskBase.superRefine((v, ctx) => {
  const hasDur = v.duration_minutes !== undefined;
  const hasChunks = v.chunks !== undefined;
  if (hasDur === hasChunks) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "exactly one of duration_minutes or chunks required" });
  }
  if (hasChunks && v.group_policy === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "group_policy required when chunks present" });
  }
  if (!hasChunks && v.group_policy !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "group_policy not allowed without chunks" });
  }
});

export type TaskCreateT = z.infer<typeof TaskCreate>;

// PATCH: all fields optional, strict, but if chunks/duration/group_policy touched the same invariant applies post-merge.
// The merge happens in the handler; here we just enforce shape per-field.
// G18: meeting_attendees is server-written (meetings/sync.ts). It is declared
// on PATCH only so a GET-modify-PATCH echo of a meeting row passes; the
// handler drops an echo equal to the stored list and refuses any other value
// (400 invalid_meeting_patch). TaskCreate and a template's task_body (both
// built on TaskBase) don't declare it, so they refuse the key outright. G22:
// with GROUP_COST_MOVES_ENABLED off, updateTask validates against
// TaskPatchFlagOff (main's TaskPatch) instead, so both keys get main's answer.
export const TaskPatchFlagOff = TaskBase.partial();
export const TaskPatch = TaskBase.partial()
  .extend({
    meeting_attendees: z.array(z.string().max(320)).max(TASK_LIMITS.meeting_attendees).describe(D.task.meeting_attendees).optional(),
    // G9: group_placement (group-moves/memo.ts) is server-written too, and
    // declared here for the same reason: the handler drops an echo equal to
    // the stored memo and refuses any other value (400 invalid_meeting_patch).
    // Its size is bounded by the body limit (SR-02).
    group_placement: z.unknown().describe(D.task.group_placement.patch).optional(),
  })
  .strict();
export type TaskPatchT = z.infer<typeof TaskPatch>;

export const TaskStatus = StatusEnum;
