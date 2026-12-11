import { accessLostResponse } from "../middleware/calendar-access-denied";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { CalendarProvider } from "../providers/calendar-provider";
import type { NotificationProvider } from "../providers/notification-provider";
import { requireOwner } from "../middleware/owner-gate";
import { defaultCalendarProvider } from "../index-providers";
import { ResolveResponse } from "../schema/resolve-response";
import { D } from "../schema/descriptions";
import { IsoDateTime } from "../schema/common";
import type { SolverWeights } from "./build-problem";
import { runResolve } from "./resolve-internal";
import { confirmationRequired } from "../confirm/gate";
import { attachAgentReviewSnapshot } from "./commit-confirm";
import { hidePrivateTaskTitles, hidesPrivate } from "../delegations/private-access";
import { loadPrivateTaskIds } from "../diff/load-titles";
import { redactPrivateWarnings } from "../diff/redact-snapshot";
import { IdentityCredentialMissingError, logCredentialMissingSkip } from "../auth/identity-store";

// Maximum solvable window span. The solver builds its CP-SAT model with one pass
// per 15-minute slot across the whole window, OUTSIDE the 30s solve time-limit,
// so the span — not the task count — bounds model-construction compute/memory.
// 366 days (leap-safe) is generous headroom for multi-week planning while
// keeping the horizon bounded (~35k slots).
const MAX_WINDOW_SPAN_MS = 366 * 24 * 60 * 60 * 1000;

export const ResolveBodySchema = z.object({
  window_start: IsoDateTime.describe(D.resolve.window_start),
  window_end: IsoDateTime.describe(D.resolve.window_end),
  weights_override: z.record(z.number()).optional().describe(D.resolve.weights_override),
  account_email: z.string().optional().describe(D.resolve.account_email),
}).refine(
  (b) => {
    const start = Date.parse(b.window_start);
    const end = Date.parse(b.window_end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    if (end <= start) return false;
    return end - start <= MAX_WINDOW_SPAN_MS;
  },
  {
    message: "window must be ordered (window_end after window_start) and span at most 366 days",
    path: ["window_end"],
  },
);

type AppVars = {
  calendarProvider: CalendarProvider;
  notificationProvider: NotificationProvider;
  subject?: string;
  ownerSubject?: string;
  actorSubject?: string;
  /** The actor when acting for someone else (requireOwner), else null. */
  delegateSubject?: string | null;
};

const UnsatResponse = z.record(z.unknown());
const SolverErrorResponse = z.object({
  error: z.literal("solver_failed"),
  status: z.number().describe(D.error.solver_status),
  detail: z.string().describe(D.error.solver_detail),
});
export const CredentialMissingResponse = z.object({
  error: z.literal("identity_credential_missing"),
}).describe(D.error.credential_missing);
const InternalErrorResponse = z.object({
  error: z.literal("internal_error"),
  detail: z.string().describe(D.error.internal_detail),
});

export function mountResolveRoute(
  v1: OpenAPIHono<{ Bindings: Env; Variables: AppVars }>,
) {
  const resolveRoute = createRoute({
    method: "post",
    path: "/resolve",
    operationId: "resolve",
    summary: "Solve the optimal weekly schedule for a window and return a proposed plan hash.",
    description: "Run the solver over a date window and return a proposed plan: a plan_hash plus the schedule and any dropped tasks. It never moves, creates or deletes calendar events and never notifies attendees or emails anyone; applying the plan is a separate accept or commit. It does write state: it stores the proposed plan (and supersedes the caller's other pending plans for the same week), syncs task state from the calendar (chunks painted done, recurring occurrences materialised as tasks), and, when owned movable meetings are enabled, imports newly seen owned meetings as tasks and tags each such calendar event with a private extended property (optical_meeting_task_id). That tag is a silent metadata write on the event, not a time change.",
    security: [{ BearerAuth: [] }],
    // Note: middleware field omitted — v0.19.10 causes TypeScript union-type
    // mismatch when requireBearer's Variables: Vars conflicts with AppVars.
    // Using inline requireBearer call in the handler instead.
    request: {
      body: { content: { "application/json": { schema: ResolveBodySchema } }, required: true },
    },
    responses: {
      200: {
        content: { "application/json": { schema: ResolveResponse } },
        description: "Resolved schedule plan",
      },
      400: {
        content: {
          "application/json": {
            schema: z.object({ error: z.string(), issues: z.array(z.unknown()) }),
          },
        },
        description: "Validation error",
      },
      403: {
        content: {
          "application/json": {
            schema: z.object({ error: z.string() }),
          },
        },
        description: "Caller has no resolvable subject (no_subject)",
      },
      409: {
        content: { "application/json": { schema: CredentialMissingResponse } },
        description: D.error.credential_missing,
      },
      422: {
        content: { "application/json": { schema: UnsatResponse } },
        description: "Unsatisfiable constraints",
      },
      502: {
        content: { "application/json": { schema: SolverErrorResponse } },
        description: "Solver service error",
      },
      500: {
        content: { "application/json": { schema: InternalErrorResponse } },
        description: "Unhandled internal error",
      },
    },
  });

  v1.openapi(resolveRoute, async (c) => {
    const owner = await requireOwner(c);
    if (owner instanceof Response) return owner;
    const parsed = c.req.valid("json");
    // Scope the provider to the authenticated owner. The ?? yields to a provider
    // injected by tests; in production c.var is unset (no pre-auth middleware).
    const cal = c.var.calendarProvider ?? await defaultCalendarProvider(c.env, owner, undefined, { actor: c.var.actorSubject });
    try {
      const result = await runResolve({
        env: c.env,
        calendar: cal,
        windowStart: parsed.window_start,
        windowEnd: parsed.window_end,
        // Owner is the authenticated token subject — NEVER the request body.
        // parsed.account_email is accepted for backward compatibility but
        // deliberately ignored for ownership (it was spoofable).
        accountEmail: owner,
        trigger: "api",
        weightsOverride: parsed.weights_override as Partial<SolverWeights> | undefined,
        // Delegated access: under act-as `cal` is the actor's own pair, and
        // the resolve records the actor on what it does for the owner
        // (group-cost moves' audit rows and limits). Never a credential.
        ...(c.var.delegateSubject ? { actor: c.var.delegateSubject } : {}),
      });
      if (result.kind === "unsat") return c.json(result.unsatCore as Record<string, unknown>, 422) as any;
      if (result.kind === "solver_error") {
        return c.json({ error: "solver_failed" as const, status: result.status, detail: result.detail }, 502) as any;
      }
      if (confirmationRequired(c)) {
        // O9.2: an agent-confirm client can only get this plan applied by the
        // user accepting its emailed diff, which needs the review snapshot.
        // Best effort: without it, a gated commit answers 409
        // plan_not_reviewable rather than failing this resolve.
        try {
          await attachAgentReviewSnapshot(c.env, owner, result);
        } catch (e) {
          console.error("resolve_review_snapshot_failed", { error: e instanceof Error ? e.name : "unknown" });
        }
      }
      // Decision 37: under act-as, a delegate without the owner's
      // private-event access reads a private task's dropped title and a
      // warning naming a private meeting as "Busy".
      let dropped = result.body.dropped;
      let warnings = result.body.warnings;
      if (hidesPrivate(c.var)) {
        dropped = hidePrivateTaskTitles(dropped, await loadPrivateTaskIds(c.env.DB, owner));
        if (warnings) warnings = redactPrivateWarnings(warnings, result.privateWarnings);
      }
      return c.json(
        {
          plan_hash: result.planHash,
          schedule: result.body.schedule,
          dropped,
          window: result.body.window,
          ...(warnings && warnings.length > 0
            ? { warnings }
            : {}),
        } as z.infer<typeof ResolveResponse>,
        200,
      );
    } catch (e) {
      // Delegated access: a denial under a delegated route whose live
      // re-verify says the access is gone answers 409
      // delegation_access_lost (the v1 middleware's mapping, shared);
      // otherwise it is an ordinary failure below.
      const lost = await accessLostResponse(c, e);
      if (lost) return lost as any;
      if (e instanceof IdentityCredentialMissingError) {
        logCredentialMissingSkip("resolve");
        return c.json({ error: "identity_credential_missing" as const }, 409) as any;
      }
      // Non-dotted message key so Cloudflare log-forwarding does not mangle it,
      // matching the resolve_window_shed / resolve_coordinator_* convention.
      console.error("resolve_failed", {
        error: String(e),
        stack: e instanceof Error ? e.stack : undefined,
      });
      return c.json({ error: "internal_error" as const, detail: String(e) }, 500) as any;
    }
  });
}
