import { z } from "zod";
import { ContextEnum, IanaZone, IsoDate, TimeOfDay } from "./common";
import { D } from "./descriptions";
import { TaskBase } from "./task";

/** SR-02: template caps beyond the task fields task_body inherits (plan
 *  2026-11-10-secfix-wave-3 §3). A real rule is ≈ 33 chars
 *  ("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR") and the parser takes 6 parts. */
export const TEMPLATE_LIMITS = { rrule: 512 } as const;

// Minimal RRULE validation: must contain FREQ=.
const RRule = z.string().max(TEMPLATE_LIMITS.rrule).regex(/(^|;)FREQ=/, "rrule must contain FREQ=");

// The four keys the materialiser owns (recurrence/materialise.ts
// RESERVED_TASK_BODY_KEYS). Accepted as any JSON, because existing clients
// send them (bin/regression-smoke.py sends source:{kind:"template"}, which is
// not a valid task source), and stripped by the template routes before the
// body is stored; the materialiser would overwrite them anyway.
const ReservedKey = z
  .unknown()
  .optional()
  .describe("Ignored and not stored: the materialiser sets it on each occurrence.");

// SR-02: a strict partial task. Every key is a task field with the task's own
// rules and caps (an unknown key is a 400, so task_body can no longer carry
// arbitrary JSON), plus the four reserved keys above. Cross-field rules
// (duration XOR chunks, group_policy) are still checked when an occurrence is
// materialised, where a failure only skips that occurrence with a warning.
export const TemplateTaskBody = TaskBase.partial()
  .extend({
    template_id: ReservedKey,
    earliest_start: ReservedKey,
    pinned_at: ReservedKey,
    source: ReservedKey,
  })
  .strict();

const TASK_BODY_DESCRIPTION =
  "Partial Task fields applied to each generated occurrence (priority, deadline, preferred_windows, etc.). Validated on write with the same rules and size caps as a task's own fields (window tz canonicalised); a key that is not a task field is refused with 400 validation_failed. template_id, earliest_start, pinned_at and source are accepted but ignored and not stored: the materialiser sets them. Cross-field rules (duration_minutes XOR chunks) are checked when an occurrence is materialised, and an occurrence that fails is skipped.";

export const TemplateCreate = z.object({
  title: z.string().min(1).max(500).describe(D.template.title),
  context: ContextEnum.describe(D.template.context),
  rrule: RRule.describe(D.template.rrule),
  pinned_time: TimeOfDay.describe(D.template.pinned_time).nullable().optional(),
  pinned_tz: IanaZone.describe(D.template.pinned_tz).nullable().optional(),
  duration_minutes: z.number().int().positive().describe(D.template.duration_minutes),
  task_body: TemplateTaskBody.describe(TASK_BODY_DESCRIPTION).optional(),
  active_from: IsoDate.describe(D.template.active_from),
  active_until: IsoDate.describe(D.template.active_until).nullable().optional(),
}).strict();

export type TemplateCreateT = z.infer<typeof TemplateCreate>;

export const TemplatePatch = TemplateCreate.partial();
