// worker/src/middleware/write-limit.ts
// SR-02: the per-subject /v1 write budget. Every non-safe method a bearer
// sends spends one unit of its subject's budget on the V1_WRITE_LIMITER
// Workers Rate Limiting binding (600 / 60 s per subject, per Cloudflare
// location; wrangler.toml declares it in every env block, tuned there).
// GET/HEAD/OPTIONS never spend. findMeetingTime, a POST read (READ_MUTATIONS),
// spends like any other POST: the budget bounds request volume, not writes to
// D1 alone.
//
// Call sites: requireOwner (owner-gate.ts) after the bearer and the SR-01
// write-scope check, before act-as resolution (401 → 403 scope → 429 budget →
// act-as, so a refused write never resolves a principal or writes an
// acted_for row), and acceptPlan's bearer branch after its own
// requireWriteScope. The key is the bearer's subject (c.var.subject, set by
// requireBearer): under act-as that is the ACTOR, the same rule meeting-find's
// limits use, so a delegate can't spend a principal's budget nor escape their
// own by naming one. A subject-less bearer spends nothing: requireSubject
// refuses it next (403 no_subject).
//
// Fail-open: an unbound or throwing binding allows the write, warning once
// per isolate (v1_write_limiter_unbound / v1_write_limiter_error), as the
// public-read limiter does: a limiter outage must not take every write down.
// The vitest pool deliberately declares no such binding (the suite writes
// far faster than any real client as the same fixture subjects); the
// limiter's own tests inject a fake (test/auth/sr-02-request-limits.test.ts).
import type { Context } from "hono";
import type { Env } from "../env";
import { operationIdOf } from "./operation-ids";

/** The budget counts over a 60 s period, so a refused caller can retry after
 *  at most this long. */
export const V1_WRITE_RETRY_AFTER_SECONDS = 60;

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
/** Context key marking that this request already spent its unit: a route
 *  gated on both "/x" and "/x/*" (polls, bookings) runs requireOwner twice. */
const SPENT = "v1WriteBudgetSpent" as never;

let warnedUnbound = false;
let warnedError = false;

export function __resetWriteLimiterWarningsForTests(): void {
  warnedUnbound = false;
  warnedError = false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any route's context
type Ctx = Context<{ Bindings: Env; Variables: any }>;

/** Spends one unit of the bearer subject's write budget. Returns the 429 to
 *  send, or null to go on. requireBearer must have run. */
export async function requireWriteBudget(c: Ctx): Promise<Response | null> {
  if (SAFE_METHODS.has(c.req.method.toUpperCase())) return null;
  const subject = c.get("subject" as never) as unknown;
  if (typeof subject !== "string" || subject.length === 0) return null;
  if (c.get(SPENT)) return null;
  c.set(SPENT, true as never);

  const binding = c.env.V1_WRITE_LIMITER;
  if (!binding) {
    if (!warnedUnbound) {
      warnedUnbound = true;
      console.warn("v1_write_limiter_unbound", { binding: "V1_WRITE_LIMITER" });
    }
    return null;
  }
  let allowed: boolean;
  try {
    allowed = (await binding.limit({ key: `subject:${subject}` })).success;
  } catch (err) {
    if (!warnedError) {
      warnedError = true;
      console.warn("v1_write_limiter_error", { binding: "V1_WRITE_LIMITER", error: String(err) });
    }
    return null;
  }
  if (allowed) return null;
  console.warn("v1_write_rate_limited", { op: operationIdOf(c) ?? "unknown" });
  return c.json({ error: "rate_limited" }, 429, { "retry-after": String(V1_WRITE_RETRY_AFTER_SECONDS) });
}
