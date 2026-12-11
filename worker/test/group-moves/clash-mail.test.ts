// Card G28: the empty-diff unresolved-clash notice (G-D18) has one sender,
// shared by the webhook replan / replanNow and the Monday cron.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { mailClashNotice } from "../../src/group-moves/clash-mail";
import { runResolve, type ResolveResult } from "../../src/planning/resolve-internal";
import { computePlanDiff, type PlanBody } from "../../src/diff/compute-diff";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";

const NOW = new Date("2026-05-17T15:00:00Z");
const UPDATED = "2026-05-17T00:00:00Z";
const OBJECTIVE = { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } };
const DIAG = { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" };
const EMPTY = {
  fetch: async () =>
    new Response(JSON.stringify({ schedule: [], dropped: [], objective: OBJECTIVE, diagnostics: DIAG }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
} as unknown as Fetcher;
const testEnv = { ...env, SOLVER: EMPTY, OAUTH_ISSUER: "https://scheduler.example.com" } as typeof env;

async function resolved(fp: string): Promise<Extract<ResolveResult, { kind: "ok" }>> {
  const r = await runResolve({
    env: testEnv, calendar: new MockCalendarProvider(),
    windowStart: "2026-05-18T00:00:00+10:00", windowEnd: "2026-05-25T00:00:00+10:00",
    accountEmail: "primary", trigger: "cron",
  });
  if (r.kind !== "ok") throw new Error(`resolve ${r.kind}`);
  return {
    ...r,
    body: { ...r.body, warnings: [...(r.body.warnings ?? []), "Quarterly review: unresolved_clash"] },
    unresolvedClashes: [{ taskId: "m1", fingerprint: fp }],
  };
}

async function send(notify: MockNotificationProvider, fp: string) {
  const result = await resolved(fp);
  const diff = computePlanDiff(result.body as unknown as PlanBody, { schedule: result.priorEvents, dropped: [], window: result.body.window });
  return mailClashNotice({
    env: testEnv, notify, accountEmail: "primary", dedupeMail: false, tz: "Australia/Sydney",
    trigger: "monday-cron", result, diff,
  });
}

describe("mailClashNotice (G28)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    for (const t of ["users", "tasks", "task_templates", "proposed_plans", "config_weights", "config_contexts"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 })).run();
    await seedMissingDefaultContexts();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'cancelled', ?, ?)")
      .bind("m1", "primary", JSON.stringify({ id: "m1", title: "Quarterly review", source: { kind: "meeting", external_id: "evt-m1" } }), UPDATED, UPDATED).run();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mails a new clash once with the given string trigger and no accept link; the same clash again sends nothing", async () => {
    const notify = new MockNotificationProvider();
    expect(await send(notify, "fp1")).toEqual({ sent: true });
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]!.model.trigger).toBe("monday-cron");
    expect(notify.sent[0]!.opts.acceptUrl).toBeUndefined();
    expect(await send(notify, "fp1")).toBeNull();
    expect(notify.sent).toHaveLength(1);
  });

  it("a failed send returns null, logs the error name only and releases the claim", async () => {
    const failing = new MockNotificationProvider();
    failing.sendReplanNotification = async () => { throw new TypeError("gmail 500 for Quarterly review"); };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await send(failing, "fp1")).toBeNull();
    expect(warn).toHaveBeenCalledWith("clash_notice_failed", { error: "TypeError" });
    const notify = new MockNotificationProvider();
    expect(await send(notify, "fp1")).toEqual({ sent: true });
  });
});
