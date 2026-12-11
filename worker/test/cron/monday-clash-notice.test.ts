// Card G13 (plan G-D18): the Monday cron mails an unresolved clash even when
// the week's plan has nothing else to accept, once per clash (the meeting
// row's group_placement.warned_fingerprint), and an ordinary empty diff still
// mails nothing. The clash comes from the resolve (G8); a seam splices one
// onto a real resolve's answer.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runMondayResolve } from "../../src/cron/monday-resolve";
import { runResolve, type ResolveArgs } from "../../src/planning/resolve-internal";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { GmailDiffRenderer } from "../../src/diff/gmail-diff-renderer";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";

const CLASH = "Quarterly review: unresolved_clash";
const NOW = new Date("2026-05-17T15:00:00Z");
const UPDATED = "2026-05-17T00:00:00Z";
const OBJECTIVE = { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } };
const DIAG = { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" };
const solver = (schedule: unknown[]) => ({
  fetch: async () =>
    new Response(JSON.stringify({ schedule, dropped: [], objective: OBJECTIVE, diagnostics: DIAG }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
}) as unknown as Fetcher;
const EMPTY = solver([]);
const PLACES_T1 = solver([{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }]);

const withClash = (fp: string | null) => async (args: ResolveArgs) => {
  const r = await runResolve(args);
  if (r.kind !== "ok" || fp === null) return r;
  return { ...r, body: { ...r.body, warnings: [...(r.body.warnings ?? []), CLASH] }, unresolvedClashes: [{ taskId: "m1", fingerprint: fp }] };
};

function run(notify: MockNotificationProvider, fp: string | null, opts: { solver?: Fetcher; env?: Record<string, unknown> } = {}) {
  return runMondayResolve({
    env: { ...env, SOLVER: opts.solver ?? EMPTY, OAUTH_ISSUER: "https://scheduler.example.com", ...(opts.env ?? {}) } as typeof env,
    calendar: new MockCalendarProvider(),
    notification: notify,
    accountEmail: "primary",
    now: NOW,
    resolve: withClash(fp),
  });
}

async function warned(): Promise<string | null> {
  return (await env.DB.prepare("SELECT json_extract(body, '$.group_placement.warned_fingerprint') AS w FROM tasks WHERE id = 'm1'")
    .first<{ w: string | null }>())!.w;
}

describe("runMondayResolve: the unresolved-clash notice (G-D18)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    for (const t of ["users", "tasks", "task_templates", "proposed_plans", "config_weights", "config_contexts"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 })).run();
    await seedMissingDefaultContexts();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("t1", "primary", JSON.stringify({ id: "t1", title: "Deep work", context: "deep", priority: 80, duration_minutes: 90 }), UPDATED, UPDATED).run();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'cancelled', ?, ?)")
      .bind("m1", "primary", JSON.stringify({ id: "m1", title: "Quarterly review", source: { kind: "meeting", external_id: "evt-m1" } }), UPDATED, UPDATED).run();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a new clash on an empty diff is mailed with no Accept button, and no pending plan is left", async () => {
    const notify = new MockNotificationProvider();
    expect((await run(notify, "fp1")).kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    const { model, opts } = notify.sent[0]!;
    expect(model.isEmpty).toBe(true);
    expect(model.trigger).toBe("monday-cron");
    expect(opts.acceptUrl).toBeUndefined();
    const out = new GmailDiffRenderer().render(model, opts);
    expect(out.subject).toBe('Scheduler: unresolved clash for "Quarterly review"');
    expect(out.html).not.toContain("Accept this plan");
    expect(await warned()).toBe("fp1");
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM proposed_plans WHERE committed_at IS NULL").first<{ n: number }>();
    expect(pending!.n).toBe(0);
  });

  it("the same clash is not mailed again; a changed one is", async () => {
    const notify = new MockNotificationProvider();
    await run(notify, "fp1");
    await run(notify, "fp1");
    expect(notify.sent).toHaveLength(1);
    await run(notify, "fp2");
    expect(notify.sent).toHaveLength(2);
    expect(await warned()).toBe("fp2");
  });

  it("an ordinary empty diff still sends nothing", async () => {
    const notify = new MockNotificationProvider();
    await run(notify, null);
    expect(notify.sent).toHaveLength(0);
  });

  it("a plan with other changes carries the clash with its remedy and stamps it", async () => {
    const notify = new MockNotificationProvider();
    await run(notify, "fp1", { solver: PLACES_T1, env: { MEETING_FIND_ENABLED: "true" } });
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]!.opts.acceptUrl).toContain("/v1/plans/");
    expect(notify.sent[0]!.model.meetingFindRemedy).toBe(true);
    expect(await warned()).toBe("fp1");
    await run(notify, "fp1");
    expect(notify.sent).toHaveLength(1);
  });

  it("a notice that fails leaves the clash unstamped, logs the error name only, and the cron answers as before", async () => {
    const failing = new MockNotificationProvider();
    failing.sendReplanNotification = async () => { throw new TypeError("gmail 500 for Quarterly review"); };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await run(failing, "fp1")).kind).toBe("ok");
    expect(warn).toHaveBeenCalledWith("clash_notice_failed", { error: "TypeError" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Quarterly review");
    expect(await warned()).toBeNull();
    warn.mockRestore();
  });
});
