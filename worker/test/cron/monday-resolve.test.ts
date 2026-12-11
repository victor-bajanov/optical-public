import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runMondayResolve } from "../../src/cron/monday-resolve";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { getLatestProposedPlanForSubject } from "../../src/planning/proposed-plans";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

// The Monday-window math now lives in localWeekWindow (local-tz anchored) and is
// unit-tested in test/planning/datetime.test.ts. These tests exercise the cron
// end-to-end; `now` = 2026-05-17T15:00:00Z is 01:00 Mon 2026-05-18 AEST, so the
// resolved window is the Sydney week [2026-05-17T14:00Z, 2026-05-24T14:00Z).
describe("runMondayResolve", () => {
  // Freeze the wall clock to the same instant these tests pass as `now`
  // (2026-05-17T15:00Z). runResolve's fully-past-week guard reads the real
  // `new Date()`, not the injected `now`; without freezing, the Sydney week
  // [2026-05-17T14:00Z, 2026-05-24T14:00Z) is fully past relative to today and
  // the guard short-circuits before the solver, so the schedule/diff assertions
  // would fail.
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T15:00:00.000Z"));
    await env.DB.prepare("DELETE FROM users").run();
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("DELETE FROM task_templates").run();
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM config_weights").run();
    await env.DB.prepare("DELETE FROM config_contexts").run();
    await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)").bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 })).run();
    await env.DB.prepare("INSERT INTO config_contexts (owner_subject, context, body) VALUES ('__default__', ?, ?)").bind("deep", JSON.stringify({ context: "deep", fit_curve: { peak_start: "09:00", peak_end: "12:00", falloff_end: "16:00" }, max_minutes_per_day: 240, max_contiguous_minutes: 90, over_daily_cap_penalty_per_15min: 25, over_streak_cap_penalty_per_15min: 25 })).run();
    await seedMissingDefaultContexts();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("t1", "primary", JSON.stringify({ id: "t1", title: "Deep work", context: "deep", priority: 80, duration_minutes: 90 }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Owner mail goes to the latest verified sign-in address (login_email,
  // migration 0046), never the bare subject, which an IdP rename can hand to
  // someone else. NULL login_email falls back to the subject.
  for (const [label, loginEmail, expected] of [
    ["login_email set", "owner-now@example.com", "owner-now@example.com"],
    ["login_email NULL", null, "primary"],
  ] as const) {
    it(`addresses the replan email via ownerNotificationEmail (${label})`, async () => {
      await env.DB.prepare("DELETE FROM identity_tokens").run();
      await env.DB.prepare(
        "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject, login_email) VALUES (?,?,?,?,?,?,?)",
      ).bind("primary", new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", "sub-p", loginEmail).run();
      const cal = new MockCalendarProvider();
      const notify = new MockNotificationProvider();
      const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
      try {
        const result = await runMondayResolve({
          env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
          calendar: cal,
          notification: notify,
          accountEmail: "primary",
          now: new Date("2026-05-17T15:00:00Z"),
        });
        expect(result.kind).toBe("ok");
        expect(notify.sent).toHaveLength(1);
        expect(notify.sent[0]!.to).toBe(expected);
        // The plan is still keyed on the subject.
        const row = await getLatestProposedPlanForSubject(env.DB, "primary", new Date("2026-05-17T15:00:00Z"));
        expect(row).not.toBeNull();
      } finally {
        await env.DB.prepare("DELETE FROM identity_tokens").run();
      }
    });
  }

  it("resolves and emails the diff", async () => {
    const cal = new MockCalendarProvider();
    const notify = new MockNotificationProvider();
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;

    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });

    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]!.model.trigger).toBe("monday-cron");
    const allAfterEntries = notify.sent[0]!.model.days.flatMap((d) => d.after);
    expect(allAfterEntries.some((e) => e.title === "Deep work")).toBe(true);
    expect(notify.sent[0]!.opts.acceptUrl).toContain("/v1/plans/");

    // Assert the render_snapshot was persisted to D1 on the cron path.
    const row = await getLatestProposedPlanForSubject(env.DB, "primary", new Date("2026-05-17T15:00:00Z"));
    expect(row).not.toBeNull();
    expect(row!.render_snapshot).not.toBeNull();
    expect((row!.render_snapshot as { trigger: string }).trigger).toBe("monday-cron");
  });

  // Delegated access, decision 37 (card T13): a task imported from a private
  // event is marked private in the stored snapshot.
  it("marks a private task's entries in the model and snapshot, flag on only (decision 37, fix list 1c)", async () => {
    await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.source', json(?)) WHERE id = 't1'")
      .bind(JSON.stringify({ kind: "meeting", external_id: "m-evt", private: true })).run();
    const cal = new MockCalendarProvider();
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    for (const [flag, marked] of [["true", true], ["false", false]] as const) {
      await env.DB.prepare("DELETE FROM proposed_plans").run();
      const notify = new MockNotificationProvider();
      const result = await runMondayResolve({
        env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com", DELEGATION_ENABLED: flag, MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST },
        calendar: cal, notification: notify, accountEmail: "primary", now: new Date("2026-05-17T15:00:00Z"),
      });
      expect(result.kind).toBe("ok");
      const model = notify.sent[0]!.model;
      const after = model.days.flatMap((d) => d.after);
      expect(after.find((e) => e.title === "Deep work")?.private).toBe(marked ? true : undefined);
      expect(model.privacyTagged).toBe(marked ? true : undefined);
    }
  });

  it("logs and does NOT email on unsat", async () => {
    const cal = new MockCalendarProvider();
    const notify = new MockNotificationProvider();
    const solver = { fetch: async () => new Response(JSON.stringify({ unsat_core: [{ type: "pinned_at", task_id: "t1", value: "x" }] }), { status: 422, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;

    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });

    expect(result.kind).toBe("unsat");
    expect(notify.sent).toHaveLength(0);
  });

  it("suppresses the email when the calendar already matches the proposed plan (empty diff)", async () => {
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const cal = new MockCalendarProvider({
      events: [{ id: "sch-1", summary: "Deep work", start: "2026-05-18T23:00:00.000Z", end: "2026-05-19T00:30:00.000Z", extendedProperties: { private: { scheduler_chunk_id: "t1#0" } } }],
    });
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(0);
    // An empty-diff cron resolve must NOT leave a phantom pending plan behind
    // (never emailed, but would surface as "latest pending" on the accept page).
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM proposed_plans WHERE committed_at IS NULL",
    ).first<{ n: number }>();
    expect(pending?.n).toBe(0);
  });

  it("a London home_tz user gets London's upcoming Mon–Mon week, emailed in Europe/London", async () => {
    // The cron fires at Sun 16:00 BST. localWeekWindow(now) in London would be
    // the ENDING week (Mon 11 May); the Sydney week would be [17T14Z, 24T14Z).
    // Neither is the user's week: that is London's Mon 18 May 00:00 BST.
    await env.DB.prepare("INSERT INTO users (subject, home_tz, created_at) VALUES ('primary', 'Europe/London', '2026-05-01T00:00:00Z')").run();
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: new MockCalendarProvider(),
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    const model = notify.sent[0]!.model;
    expect(model.window).toEqual({ start: "2026-05-17T23:00:00.000Z", end: "2026-05-24T23:00:00.000Z" });
    expect(model.tz).toBe("Europe/London");
    const row = await env.DB.prepare("SELECT window_start, window_end FROM proposed_plans WHERE plan_hash = ?")
      .bind(result.kind === "ok" ? result.planHash : "").first<{ window_start: string; window_end: string }>();
    expect(row).toEqual({ window_start: "2026-05-17T23:00:00.000Z", window_end: "2026-05-24T23:00:00.000Z" });
  });

  it.each([
    ["Europe/London"],       // Sun 16:00 BST at fire time; week starts 17 May 23:00Z
    ["America/Los_Angeles"], // Sun 08:00 PDT at fire time; week starts 18 May 07:00Z
  ])("a %s user's pure-backlog task reaches the solver although their week starts after the cron fires", async (tz) => {
    // West of UTC+9 the upcoming week hasn't started at Sun 15:00Z. The cron's
    // window is still the user's live week, so their backlog (t1: no deadline,
    // no earliest_start) must populate it — not be shed as it is for an
    // explicit future-week resolve (runbook §F).
    await env.DB.prepare("INSERT INTO users (subject, home_tz, created_at) VALUES ('primary', ?, '2026-05-01T00:00:00Z')").bind(tz).run();
    let requestedTaskIds: string[] = [];
    const solver = { fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { tasks: Array<{ id: string }> };
      requestedTaskIds = body.tasks.map((t) => t.id);
      return new Response(JSON.stringify({ schedule: [], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } });
    } } as unknown as Fetcher;
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: new MockCalendarProvider(),
      notification: new MockNotificationProvider(),
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(requestedTaskIds).toContain("t1");
  });

  it("the drop baseline buckets the week in the user's home_tz, the tz that produced the window", async () => {
    // Every producer and consumer uses the subject's effective tz. The cron
    // resolves London's week [2026-05-17T23:00Z, 2026-05-24T23:00Z); the
    // committed plan below is a late-Sunday-narrowed commit of that same London
    // week (Sun 24 May 20:00 BST = Mon 25 May 05:00 AEST). Bucketed in Sydney it
    // lands in the NEXT week, misses, and the accepted drop re-emails.
    await env.DB.prepare("INSERT INTO users (subject, home_tz, created_at) VALUES ('primary', 'Europe/London', '2026-05-01T00:00:00Z')").run();
    const drop = { task_id: "t1", title: "Deep work", drop_cost: 5, reason: "drop_was_cheaper_than_alternatives", contributing_constraints: ["preferred_window"] };
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end, window_tz) VALUES (?, ?, ?, ?, ?, 'primary', ?, ?, 'Europe/London')",
    ).bind(
      "committed-drop-late-sunday",
      JSON.stringify({ schedule: [], dropped: [drop], window: { start: "2026-05-24T19:00:00.000Z", end: "2026-05-24T23:00:00.000Z" } }),
      "2026-05-11T00:00:00Z", "2099-01-01T00:00:00Z", "2026-05-11T01:00:00Z",
      "2026-05-24T19:00:00.000Z", "2026-05-24T23:00:00.000Z",
    ).run();
    const dropSolver = { fetch: async () => new Response(JSON.stringify({ schedule: [], dropped: [drop], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: dropSolver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: new MockCalendarProvider(),
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(0);
  });

  it("a null-home_tz user still resolves the SCHEDULER_TZ week, drop baseline included", async () => {
    // No users row: effective tz is SCHEDULER_TZ (Australia/Sydney), so nothing
    // changes for existing users. The committed plan is a mid-week-narrowed
    // commit of the Sydney week the cron resolves.
    const drop = { task_id: "t1", title: "Deep work", drop_cost: 5, reason: "drop_was_cheaper_than_alternatives", contributing_constraints: ["preferred_window"] };
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES (?, ?, ?, ?, ?, 'primary', ?, ?)",
    ).bind(
      "committed-drop-midweek",
      JSON.stringify({ schedule: [], dropped: [drop], window: { start: "2026-05-19T23:00:00.000Z", end: "2026-05-24T14:00:00.000Z" } }),
      "2026-05-11T00:00:00Z", "2099-01-01T00:00:00Z", "2026-05-11T01:00:00Z",
      "2026-05-19T23:00:00.000Z", "2026-05-24T14:00:00.000Z",
    ).run();
    const dropSolver = { fetch: async () => new Response(JSON.stringify({ schedule: [], dropped: [drop], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: dropSolver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: new MockCalendarProvider(),
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(0);
    const plans = await env.DB.prepare("SELECT COUNT(*) AS n FROM proposed_plans WHERE committed_at IS NULL").first<{ n: number }>();
    expect(plans?.n).toBe(0);
  });

  it("reports a single move (zero removed) when one scheduler event differs in start", async () => {
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    // Calendar holds t1#0 at a DIFFERENT start (08:00 local = 2026-05-18T22:00:00.000Z).
    const cal = new MockCalendarProvider({
      events: [{ id: "sch-1", summary: "Deep work", start: "2026-05-18T22:00:00.000Z", end: "2026-05-18T23:30:00.000Z", extendedProperties: { private: { scheduler_chunk_id: "t1#0" } } }],
    });
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    const allAfterMove = notify.sent[0]!.model.days.flatMap((d) => d.after);
    expect(allAfterMove.some((e) => e.role === "moved-to")).toBe(true);
    expect(notify.sent[0]!.model.days.flatMap((d) => d.after).some((e) => e.role === "removed")).toBe(false);
  });

  it("does not report removed entries from a committed plan for a different week (regression)", async () => {
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(
      "old-committed",
      JSON.stringify({ schedule: [{ task_id: "t-old", chunk_id: "t-old#0", start: "2026-01-05T09:00:00.000Z", end: "2026-01-05T10:00:00.000Z", context: "deep" }], dropped: [], window: { start: "2026-01-05T00:00:00Z", end: "2026-01-12T00:00:00Z" } }),
      "2026-01-05T00:00:00Z", "2026-01-06T00:00:00Z", "2026-01-05T00:00:00Z",
    ).run();
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const cal = new MockCalendarProvider(); // no scheduler events in the window
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    const allEntriesOld = notify.sent[0]!.model.days.flatMap((d) => [...d.before, ...d.after]);
    expect(allEntriesOld.some((e) => e.role === "removed")).toBe(false);
    expect(allEntriesOld.some((e) => e.title === "t-old")).toBe(false);
  });

  it("reports added for a new proposed chunk and removed for an orphaned calendar event", async () => {
    // Calendar holds t-gone#0 (in window) which the solver does NOT place.
    // Its task is a (done) row of this D1: an unstamped chunk is ours, and so
    // diffed as "removed", only when that row proves it (externaliseUnprovenChunks).
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES ('t-gone', 'primary', '{}', 'done', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z')",
    ).run();
    const cal = new MockCalendarProvider({
      events: [{ id: "sch-gone", summary: "Old task", start: "2026-05-20T23:00:00.000Z", end: "2026-05-21T00:00:00.000Z", extendedProperties: { private: { scheduler_chunk_id: "t-gone#0" } } }],
    });
    const solver = { fetch: async () => new Response(JSON.stringify({ schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }], dropped: [], objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } }, diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" } }), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Fetcher;
    const notify = new MockNotificationProvider();
    const result = await runMondayResolve({
      env: { ...env, SOLVER: solver, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notification: notify,
      accountEmail: "primary",
      now: new Date("2026-05-17T15:00:00Z"),
    });
    expect(result.kind).toBe("ok");
    expect(notify.sent).toHaveLength(1);
    const allEntriesAddRem = notify.sent[0]!.model.days.flatMap((d) => [...d.before, ...d.after]);
    expect(allEntriesAddRem.some((e) => e.role === "added")).toBe(true);
    expect(allEntriesAddRem.some((e) => e.role === "removed")).toBe(true);
  });
});
