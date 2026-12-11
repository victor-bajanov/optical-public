import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { Hono } from "hono";
import { OpenAPIHono } from "@hono/zod-openapi";
import { mountAcceptRoute } from "../../src/planning/accept";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import type { AppVariables } from "../../src/index-providers";
import { signCapability } from "../../src/auth/capability";
import { attachRenderSnapshot } from "../../src/planning/proposed-plans";
import { hashToken } from "../../src/auth/tokens";

async function seedBearer(token: string, subject: string, scopes = "scheduler:read scheduler:write") {
  const hashed = await hashToken(token, env.TOKEN_HASH_PEPPER);
  await env.DB
    .prepare(
      "INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject) VALUES (?, 'test-client', ?, NULL, NULL, NULL, ?)",
    )
    .bind(hashed, scopes, subject)
    .run();
}

const planBody = {
  schedule: [
    {
      task_id: "t1",
      chunk_id: "t1#0",
      start: "2026-05-19T09:00:00Z",
      end: "2026-05-19T10:30:00Z",
      context: "deep",
    },
  ],
  dropped: [],
  window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
};

function makeApp(cal: MockCalendarProvider) {
  const v1 = new OpenAPIHono<{ Bindings: typeof env; Variables: AppVariables }>();
  v1.use("*", async (c, next) => {
    c.set("calendarProvider", cal);
    c.set("notificationProvider", new MockNotificationProvider());
    await next();
  });
  mountAcceptRoute(v1);
  const app = new Hono<{ Bindings: typeof env; Variables: AppVariables }>();
  app.route("/v1", v1);
  return app;
}

const W1 = { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" };
const W2 = { start: "2026-05-25T00:00:00Z", end: "2026-06-01T00:00:00Z" };
// A mid-week replan of W1's calendar week: window narrowed to Wed so the solver
// can't place into the past. Same local week (Mon 18 May, Australia/Sydney) as W1.
const WMID = { start: "2026-05-20T00:00:00+10:00", end: "2026-05-25T00:00:00+10:00" };

function seedPlan(hash: string, w: { start: string; end: string }, createdAt: string, windowTz: string | null = null) {
  return env.DB
    .prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end, window_tz) VALUES (?, ?, ?, '2099-01-01T00:00:00Z', NULL, 'operator@example.com', ?, ?, ?)",
    )
    .bind(hash, JSON.stringify({ ...planBody, window: w }), createdAt, w.start, w.end, windowTz)
    .run();
}

function seedCommitted(
  hash: string,
  w: { start: string; end: string },
  createdAt: string,
  committedAt: string,
) {
  return env.DB
    .prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES (?, ?, ?, '2099-01-01T00:00:00Z', ?, 'operator@example.com', ?, ?)",
    )
    .bind(hash, JSON.stringify({ ...planBody, window: w }), createdAt, committedAt, w.start, w.end)
    .run();
}

function snapshotFor(w: { start: string; end: string }, title: string) {
  return {
    tz: "Australia/Sydney", window: w, trigger: "monday-cron", isEmpty: false,
    days: [{ date: "2026-05-19", before: [],
      after: [{ title, start: "2026-05-19T04:45:00.000Z", end: "2026-05-19T06:45:00.000Z", role: "added" }] }],
    dropped: [],
  };
}

describe("POST /v1/plans/:hash/accept", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES ('t1', 'operator@example.com', ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
      )
      .bind(JSON.stringify({ id: "t1", title: "Deep work" }))
      .run();
    await env.DB
      .prepare(
        "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES ('h1', ?, '2026-05-18T00:00:00Z', '2099-01-01T00:00:00Z', NULL, 'operator@example.com', '2026-05-18T00:00:00Z', '2026-05-25T00:00:00Z')",
      )
      .bind(JSON.stringify(planBody))
      .run();
  });

  it("accepts with a valid capability token", async () => {
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const cal = new MockCalendarProvider();
    const res = await makeApp(cal).request(
      "/v1/plans/h1/accept",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(cal.getCreated()).toHaveLength(1);
    const row = await env.DB
      .prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h1'")
      .first<{ committed_at: string | null }>();
    expect(row?.committed_at).not.toBeNull();
  });

  it("POST on an already-committed hash is an idempotent 200", async () => {
    await env.DB.prepare("UPDATE proposed_plans SET committed_at = '2026-05-18T01:00:00Z' WHERE plan_hash = 'h1'").run();
    const app = makeApp(new MockCalendarProvider());
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await app.request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("POST commits exactly the plan hash in the path, not a newer plan", async () => {
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z"); // newer, same window
    const cal = new MockCalendarProvider();
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(cal).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    const h1 = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h1'").first<{ committed_at: string | null }>();
    const h2 = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h2'").first<{ committed_at: string | null }>();
    expect(h1?.committed_at).not.toBeNull();
    expect(h2?.committed_at).toBeNull();
  });

  it("POST for a superseded (deleted) hash returns 409 plan_superseded with the window's latest hash (JSON)", async () => {
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ t, ws: W1.start, we: W1.end }).toString(),
      },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "plan_superseded", latest_plan_hash: "h2" });
  });

  it("POST 409 with no ws/we resolves the window from the token's claim, not newest-overall (JSON)", async () => {
    // h1 (W1) gone. Two pending weeks remain; h3 (W2) is newer, so a pending[0]
    // fallback would return the WRONG week. The token carries the W1 claim → h2.
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    await seedPlan("h3", W2, "2026-05-20T00:00:00Z"); // newer overall
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "plan_superseded", latest_plan_hash: "h2" });
  });

  it("POST 409 omits latest_plan_hash when no window is identifiable (JSON)", async () => {
    // h1 (W1) gone, h2 (W1) pending, but the token carries NO window claim and
    // the form has no ws/we — the week is unidentifiable, so don't guess a hash.
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "plan_superseded" });
  });

  it("POST via optical bearer commits the exact hash and returns JSON 200", async () => {
    await seedBearer("fake", "operator@example.com");
    const cal = new MockCalendarProvider();
    const res = await makeApp(cal).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { Authorization: "Bearer fake" } },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(cal.getCreated()).toHaveLength(1);
    const row = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h1'").first<{ committed_at: string | null }>();
    expect(row?.committed_at).not.toBeNull();
  });

  it("SR-01: POST via a scheduler:read bearer is 403 insufficient_scope and commits nothing", async () => {
    await seedBearer("ro", "operator@example.com", "scheduler:read");
    const cal = new MockCalendarProvider();
    const res = await makeApp(cal).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { Authorization: "Bearer ro" } },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });
    expect(cal.getCreated()).toHaveLength(0);
    const row = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h1'").first<{ committed_at: string | null }>();
    expect(row?.committed_at).toBeNull();
  });

  it("POST race (HTML): superseded while the page was open re-renders the new plan with a banner and commits nothing", async () => {
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(W1, "Rescheduled work"));
    const cal = new MockCalendarProvider();
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(cal).request(
      "/v1/plans/h1/accept",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t, ws: W1.start, we: W1.end }).toString(),
      },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("while you had this page open");
    expect(html).toContain("Rescheduled work");
    expect(html).toContain("/v1/plans/h2/accept");   // form now targets the new plan
    expect(cal.getCreated()).toHaveLength(0);        // nothing was applied
    const h2 = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h2'").first<{ committed_at: string | null }>();
    expect(h2?.committed_at).toBeNull();
  });

  it("POST expired plan returns 410 with end-user copy (HTML)", async () => {
    await env.DB.prepare("UPDATE proposed_plans SET expires_at = '2020-01-01T00:00:00Z' WHERE plan_hash = 'h1'").run();
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(410);
    expect(await res.text()).toContain("expired and can no longer be accepted");
  });

  // T3: a POST landing while another commit of the same plan holds its claim
  // (a double-click, or an agent's commit racing this link) writes nothing.
  describe("a plan another commit is applying (live commit claim)", () => {
    beforeEach(async () => {
      await env.DB.prepare("UPDATE proposed_plans SET commit_claim = 'other', commit_claimed_at = ? WHERE plan_hash = 'h1'")
        .bind(new Date().toISOString()).run();
    });

    it("capability POST (HTML) renders a 'being applied' notice with status 409 and writes nothing", async () => {
      const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
      const cal = new MockCalendarProvider();
      const res = await makeApp(cal).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("being applied");
      expect(html).not.toContain("<form");
      expect(cal.getCreated()).toHaveLength(0);
    });

    it("capability POST asking for JSON answers 409 commit_in_progress", async () => {
      const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "commit_in_progress" });
    });

    it("bearer POST answers JSON 409 commit_in_progress", async () => {
      await seedBearer("tok-claim", "operator@example.com");
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { Authorization: "Bearer tok-claim" } },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "commit_in_progress" });
    });
  });

  // T3/F3: see the same block in commit.test.ts. The capability POST hands
  // its commit to waitUntil, so a disconnect can't strand the commit claim.
  it("capability POST registers the in-flight commit with waitUntil before it writes the calendar", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    class Gated extends MockCalendarProvider {
      override async fetchEventsInWindow(start: string, end: string, opts?: { syncToken?: boolean }) {
        await gate;
        return super.fetchEventsInWindow(start, end, opts);
      }
    }
    const cal = new Gated();
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
    const resP = Promise.resolve(makeApp(cal).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      ctx,
    ));
    try {
      await vi.waitFor(() => expect(tasks.length).toBeGreaterThan(0));
      expect(cal.getCreated()).toHaveLength(0);
    } finally {
      open();
      await resP.catch(() => undefined); // drain, so a red run doesn't outlive the test
    }
    await Promise.all(tasks);
    expect((await resP).status).toBe(200);
    expect(cal.getCreated()).toHaveLength(1);
  });

  it("accepted page offers the other pending week", async () => {
    await seedPlan("h2", W2, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(W2, "Week two work"));
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Plan accepted");
    expect(html).toContain("You also have proposed changes");
    expect(html).toContain("/v1/plans/h2/accept");
  });

  it("GET preview points the form at the latest plan hash", async () => {
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", {
      tz: "Australia/Sydney", window: planBody.window, trigger: "monday-cron", isEmpty: false,
      days: [{ date: "2026-05-19", before: [],
        after: [{ title: "Deep work", start: "2026-05-19T04:45:00.000Z", end: "2026-05-19T06:45:00.000Z", role: "added" }] }],
      dropped: [],
    });
    const app = makeApp(new MockCalendarProvider());
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await app.request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("/v1/plans/h2/accept");
  });

  it("GET confirm page renders the latest plan's snapshot with local times and a staleness banner", async () => {
    // newer plan h2 (latest); capability is for the OLD h1 → stale
    await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", {
      tz: "Australia/Sydney", window: planBody.window, trigger: "monday-cron", isEmpty: false,
      days: [{ date: "2026-05-19",
        before: [{ title: "Deep work", start: "2026-05-19T01:30:00.000Z", end: "2026-05-19T03:30:00.000Z", role: "moved-from" }],
        after: [{ title: "Deep work", start: "2026-05-19T04:45:00.000Z", end: "2026-05-19T06:45:00.000Z", role: "moved-to", movedFrom: "2026-05-19T01:30:00.000Z" }] }],
      dropped: [],
    });
    const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
    const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Review &amp; accept");
    expect(html).toContain("changed after that email was sent");  // staleness banner
    expect(html).toContain("Deep work");
    expect(html).toContain("2:45 PM");
    expect(html).toContain("/v1/plans/h2/accept");               // form posts to latest
  });

  it("GET confirm page shows 'Nothing to accept' (no form) when the latest pending plan has no render snapshot", async () => {
    // beforeEach seeds h1 with a NULL render_snapshot — i.e. a phantom / no-op
    // replan leftover. The page must degrade gracefully, not show a bare button.
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("all caught up");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Your plan is ready to accept");
  });

  it("GET confirm page shows 'Nothing to accept' when the latest plan's snapshot is an empty diff", async () => {
    await attachRenderSnapshot(env.DB, "h1", {
      tz: "Australia/Sydney", window: planBody.window, trigger: "monday-cron", isEmpty: true, days: [], dropped: [],
    });
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("all caught up");
    expect(html).not.toContain("<form");
  });

  it("GET renders a week selector when plans for two windows are pending, preselecting the token's window", async () => {
    await seedPlan("h2", W2, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(W2, "Week two work"));
    // Token carries the W1 window claim even though h2 is newer.
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Week one work");                 // W1 preselected despite h2 being newer
    expect(html).not.toContain("Week two work");
    expect(html).toContain("You have proposed changes for 2 weeks");
    expect(html).toContain("/v1/plans/h2/accept");           // other week's tab link
    expect(html).toContain("/v1/plans/h1/accept");           // form target
  });

  it("GET groups a mid-week window with its calendar week — one tab, newest plan shown", async () => {
    // h1 (Mon-anchored, from beforeEach) and h2 (newer, Wed-anchored) are the
    // SAME calendar week: one week on the page, showing the newest plan.
    await seedPlan("h2", WMID, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(WMID, "Midweek work"));
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("proposed changes for 2 weeks");   // not two "weeks"
    expect(html).toContain("Midweek work");                       // the week's newest plan
    expect(html).not.toContain("Week one work");
    expect(html).toContain("/v1/plans/h2/accept");                // form targets it
    expect(html).toContain("changed after that email was sent");  // stale-email banner
  });

  it("week tab labels anchor to the week's Monday even for a mid-week window", async () => {
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", WMID, "2026-05-19T00:00:00Z");
    await seedPlan("h3", W2, "2026-05-20T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(WMID, "Midweek work"));
    await attachRenderSnapshot(env.DB, "h3", snapshotFor(W2, "Week two work"));
    const t = await signCapability(
      { planHash: "h2", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: WMID },
      env.TOKEN_HASH_PEPPER,
    );
    const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h2/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
    expect(html).toContain("Week of Mon 18 May");
    expect(html).not.toContain("Wed 20 May");
    expect(html).toContain("Week of Mon 25 May");
  });

  it("accepted page does not offer another window of the same calendar week", async () => {
    await seedPlan("h2", WMID, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(WMID, "Midweek work"));
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Plan accepted");
    expect(html).not.toContain("also have proposed changes");
    expect(html).not.toContain("/v1/plans/h2/accept");
  });

  it("POST 409 resolves the replacement across differently-anchored windows of the same week (JSON)", async () => {
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", WMID, "2026-05-19T00:00:00Z");
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
      env.TOKEN_HASH_PEPPER,
    );
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ t, ws: W1.start, we: W1.end }).toString(),
      },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "plan_superseded", latest_plan_hash: "h2" });
  });

  it("GET ?ws/&we params override the token's window claim", async () => {
    await seedPlan("h2", W2, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(W2, "Week two work"));
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const url = `/v1/plans/h1/accept?t=${encodeURIComponent(t)}&ws=${encodeURIComponent(W2.start)}&we=${encodeURIComponent(W2.end)}`;
    const html = await (await makeApp(new MockCalendarProvider()).request(url, { method: "GET" }, { ...env })).text();
    expect(html).toContain("Week two work");
    expect(html).not.toContain("Week one work");
  });

  it("GET shows a 'no longer needed' notice (not another week's plan) when the token's window has nothing pending", async () => {
    // Only W2 is pending; the token was emailed for W1 whose plan is gone (superseded then no-diff'd away).
    await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
    await seedPlan("h2", W2, "2026-05-19T00:00:00Z");
    await attachRenderSnapshot(env.DB, "h2", snapshotFor(W2, "Week two work"));
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
    expect(html).toContain("no longer needed");
    expect(html).not.toContain("Week two work");   // don't silently show another week
    expect(html).not.toContain("<form");
  });

  it("GET shows an 'already accepted' notice when the emailed plan was committed", async () => {
    await env.DB.prepare("UPDATE proposed_plans SET committed_at = '2026-05-18T01:00:00Z' WHERE plan_hash = 'h1'").run();
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
      env.TOKEN_HASH_PEPPER,
    );
    const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
    expect(html).toContain("already accepted");
    expect(html).not.toContain("<form");
  });

  // A pending plan proposed BEFORE the same week's latest accept is stale: its
  // diff was computed against pre-accept task/calendar state (e.g. a resolve
  // racing the accept on another surface). Never show or offer it — the user
  // already accepted a newer plan for that week.
  describe("pending plans superseded by a newer same-week accept are never shown", () => {
    it("GET shows 'already accepted' (no form) when the week's accept postdates the pending plan", async () => {
      // h1 pending, created 2026-05-18T00:00 (beforeEach). A newer W1 plan was
      // accepted afterwards.
      await seedCommitted("hc", W1, "2026-05-18T02:00:00Z", "2026-05-18T03:00:00Z");
      await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
      const t = await signCapability(
        { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
        env.TOKEN_HASH_PEPPER,
      );
      const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
      expect(html).toContain("already accepted");
      expect(html).not.toContain("Week one work");
      expect(html).not.toContain("<form");
    });

    it("GET viewing a fresh week shows no tab for a sibling week whose pending is stale", async () => {
      // W1's pending (h1) predates W1's accept → stale. Viewing W2's fresh
      // pending must not offer W1 as a second week.
      await seedCommitted("hc", W1, "2026-05-18T02:00:00Z", "2026-05-18T03:00:00Z");
      await seedPlan("h3", W2, "2026-05-19T00:00:00Z");
      await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
      await attachRenderSnapshot(env.DB, "h3", snapshotFor(W2, "Week two work"));
      const t = await signCapability(
        { planHash: "h3", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W2 },
        env.TOKEN_HASH_PEPPER,
      );
      const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h3/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
      expect(html).toContain("Week two work");                    // fresh week renders
      expect(html).not.toContain("proposed changes for 2 weeks"); // stale week is not a tab
      expect(html).not.toContain("/v1/plans/h1/accept");
      expect(html).not.toContain("Week one work");
    });

    it("GET still shows a pending plan created AFTER the week's last accept (fresh re-resolve)", async () => {
      // Accept predates the pending: the pending was resolved against
      // post-accept state and is current — must still be reviewable.
      await seedCommitted("hc", W1, "2026-05-17T20:00:00Z", "2026-05-17T23:00:00Z");
      await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Week one work"));
      const t = await signCapability(
        { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 },
        env.TOKEN_HASH_PEPPER,
      );
      const html = await (await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env })).text();
      expect(html).toContain("Week one work");
      expect(html).toContain("<form");
    });

    it("POST 409 for a superseded hash omits latest_plan_hash when the week's only pending is stale (JSON)", async () => {
      await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
      await seedPlan("h2", W1, "2026-05-19T00:00:00Z");
      await seedCommitted("hc", W1, "2026-05-19T01:00:00Z", "2026-05-19T02:00:00Z");
      const t = await signCapability(
        { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
        env.TOKEN_HASH_PEPPER,
      );
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({ t, ws: W1.start, we: W1.end }).toString(),
        },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "plan_superseded" });
    });

    it("accepted page does not offer another week whose pending predates that week's accept", async () => {
      await seedPlan("h2", W2, "2026-05-19T00:00:00Z");
      await attachRenderSnapshot(env.DB, "h2", snapshotFor(W2, "Week two work"));
      await seedCommitted("hc", W2, "2026-05-19T01:00:00Z", "2026-05-19T02:00:00Z");
      const t = await signCapability(
        { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
        env.TOKEN_HASH_PEPPER,
      );
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Plan accepted");
      expect(html).not.toContain("also have proposed changes");
      expect(html).not.toContain("/v1/plans/h2/accept");
    });
  });

  describe("week grouping uses the subject's effective tz (home_tz)", () => {
    // A Los Angeles user's week of Mon 18 May PDT, and a Sunday-narrowed
    // re-resolve of the SAME LA week (Sun 24 May 10:00 PDT = Mon 25 May 03:00
    // AEST). In SCHEDULER_TZ (Sydney) these are two different weeks.
    const LA_W = { start: "2026-05-18T07:00:00.000Z", end: "2026-05-25T07:00:00.000Z" };
    const LA_SUN = { start: "2026-05-24T17:00:00.000Z", end: "2026-05-25T07:00:00.000Z" };

    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM proposed_plans").run();
      await env.DB.prepare("INSERT OR REPLACE INTO users (subject, home_tz, created_at) VALUES ('operator@example.com', 'America/Los_Angeles', '2026-05-01T00:00:00Z')").run();
      await seedPlan("hA", LA_W, "2026-05-19T00:00:00Z", "America/Los_Angeles");
      await seedPlan("hB", LA_SUN, "2026-05-20T00:00:00Z", "America/Los_Angeles");
      await attachRenderSnapshot(env.DB, "hA", snapshotFor(LA_W, "Monday work"));
      await attachRenderSnapshot(env.DB, "hB", snapshotFor(LA_SUN, "Sunday work"));
    });
    afterEach(async () => {
      await env.DB.prepare("DELETE FROM users WHERE subject = 'operator@example.com'").run();
    });

    it("GET groups a Sunday-narrowed plan with the user's own local week", async () => {
      const t = await signCapability(
        { planHash: "hA", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: LA_W },
        env.TOKEN_HASH_PEPPER,
      );
      const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/hA/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("proposed changes for 2 weeks");
      expect(html).toContain("Sunday work");               // the week's newest plan
      expect(html).not.toContain("Monday work");
      expect(html).toContain("/v1/plans/hB/accept");      // form targets it
      expect(html).toContain("changed after that email was sent");
    });

    it("accepted page does not offer the same local week back as another week", async () => {
      const t = await signCapability(
        { planHash: "hA", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 },
        env.TOKEN_HASH_PEPPER,
      );
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/hA/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Plan accepted");
      expect(html).not.toContain("also have proposed changes");
      expect(html).not.toContain("/v1/plans/hB/accept");
    });
  });

  describe("a plan produced in a tz other than the subject's current one is refused like a vanished hash", () => {
    // Race: runResolve read the old tz, a PATCH /v1/timezone landed (deleting
    // pending plans), then the resolve inserted its old-tz plan with a live
    // accept link. h1 (beforeEach) is a legacy NULL-window_tz row = produced
    // under SCHEDULER_TZ (Sydney); the subject is now in Los Angeles.
    beforeEach(async () => {
      await env.DB.prepare("INSERT OR REPLACE INTO users (subject, home_tz, created_at) VALUES ('operator@example.com', 'America/Los_Angeles', '2026-05-01T00:00:00Z')").run();
      await attachRenderSnapshot(env.DB, "h1", snapshotFor(W1, "Old tz work"));
    });
    afterEach(async () => {
      await env.DB.prepare("DELETE FROM users WHERE subject = 'operator@example.com'").run();
    });
    const committedAt = async (hash: string) =>
      (await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = ?").bind(hash).first<{ committed_at: string | null }>())?.committed_at;

    it("POST (JSON) answers 409 plan_superseded and commits nothing", async () => {
      const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 }, env.TOKEN_HASH_PEPPER);
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "plan_superseded" });
      expect(await committedAt("h1")).toBeNull();
    });

    it("POST (bearer) answers 409 plan_superseded and commits nothing", async () => {
      await seedBearer("tz-bearer", "operator@example.com");
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { Authorization: "Bearer tz-bearer" } },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(409);
      expect(await committedAt("h1")).toBeNull();
    });

    it("POST (HTML) shows the caught-up notice and commits nothing", async () => {
      const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300, window: W1 }, env.TOKEN_HASH_PEPPER);
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("all caught up");
      expect(html).not.toContain("Plan accepted");
      expect(await committedAt("h1")).toBeNull();
    });

    it("GET does not offer the old-tz plan", async () => {
      const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
      const res = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env });
      const html = await res.text();
      expect(html).not.toContain("Old tz work");
      expect(html).not.toContain("/v1/plans/h1/accept\"");
    });

    it("a plan produced in the subject's current tz still commits", async () => {
      await seedPlan("hLA", { start: "2026-05-18T07:00:00.000Z", end: "2026-05-25T07:00:00.000Z" }, "2026-05-19T00:00:00Z", "America/Los_Angeles");
      const t = await signCapability({ planHash: "hLA", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/hLA/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
        { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      );
      expect(res.status).toBe(200);
      expect(await committedAt("hLA")).not.toBeNull();
    });
  });

  it("POST returns a styled HTML page for a browser form submit", async () => {
    const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Plan accepted");
  });

  it("POST returns JSON when the caller asks for application/json", async () => {
    const t = await signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
    const res = await makeApp(new MockCalendarProvider()).request(
      "/v1/plans/h1/accept",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
  // O10a: a verified capability accept is real use, so it bumps last_seen
  // (UPDATE-only, active-only, throttled; never fails the accept). The GET
  // confirm page does NOT bump: mail link scanners (Safe Links, Gmail) prefetch
  // emailed GET links, which would keep an abandoned account alive forever.
  describe("last_seen bump on the capability path (O10a)", () => {
    const SUBJ = "operator@example.com";
    const OLD = "2026-01-01T00:00:00.000Z";
    const seedUser = (isActive = 1) =>
      env.DB.prepare("INSERT INTO users (subject, role, is_active, last_seen, created_at) VALUES (?, 'member', ?, ?, '2026-01-01T00:00:00Z')")
        .bind(SUBJ, isActive, OLD).run();
    const lastSeen = async () =>
      (await env.DB.prepare("SELECT is_active, last_seen FROM users WHERE subject = ?").bind(SUBJ)
        .first<{ is_active: number; last_seen: string | null }>()) ?? null;
    const capToken = () =>
      signCapability({ planHash: "h1", subject: SUBJ, purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
    const postCap = async (t: string, e: typeof env = env) =>
      makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
        e,
      );

    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM users").run();
    });
    afterEach(() => vi.restoreAllMocks());

    it("a capability accept moves a stale last_seen to now", async () => {
      await seedUser();
      const res = await postCap(await capToken());
      expect(res.status).toBe(200);
      const row = await lastSeen();
      expect(row!.last_seen).not.toBe(OLD);
      expect(Date.parse(row!.last_seen!)).toBeGreaterThan(Date.now() - 60_000);
    });

    it("a capability accept of a superseded hash (409) still counts as use", async () => {
      await seedUser();
      await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = 'h1'").run();
      const res = await postCap(await capToken());
      expect(res.status).toBe(409);
      expect((await lastSeen())!.last_seen).not.toBe(OLD);
    });

    it("an invalid capability token does not bump", async () => {
      await seedUser();
      const res = await postCap("not-a-token");
      expect(res.status).toBe(401);
      expect((await lastSeen())!.last_seen).toBe(OLD);
    });

    it("never reactivates an offboarded subject", async () => {
      await seedUser(0);
      await postCap(await capToken());
      expect(await lastSeen()).toEqual({ is_active: 0, last_seen: OLD });
    });

    it("never creates a users row for an unknown subject", async () => {
      await postCap(await capToken());
      expect(await lastSeen()).toBeNull();
    });

    it("a bump failure still commits and logs last_seen_bump_failed", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await seedUser();
      const db = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              if (/UPDATE\s+users\s+SET\s+last_seen/i.test(q)) throw new Error("D1_ERROR: simulated");
              return target.prepare(q);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const res = await postCap(await capToken(), { ...env, DB: db });
      expect(res.status).toBe(200);
      expect(await committedAtOf("h1")).not.toBeNull();
      expect(err).toHaveBeenCalledWith("last_seen_bump_failed", expect.objectContaining({ subject: SUBJ }));
    });

    it("the GET confirm page (prefetchable by mail scanners) does not bump", async () => {
      await seedUser();
      const res = await makeApp(new MockCalendarProvider()).request(
        `/v1/plans/h1/accept?t=${encodeURIComponent(await capToken())}`, { method: "GET" }, env,
      );
      expect(res.status).toBe(200);
      expect((await lastSeen())!.last_seen).toBe(OLD);
    });
  });

  // O9.1 self-confirm guard: the capability (email-link) branch is the human
  // confirmation channel, and a browser form POST never carries Authorization.
  // The codemode proxy always attaches one, so a capability POST that also
  // carries Authorization is an agent trying to click the human's link: 403,
  // nothing committed, whichever of form field or query string carries `t`.
  describe("capability branch refuses requests carrying Authorization (O9.1)", () => {
    const capToken = () =>
      signCapability({ planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);

    it("form-field token + Authorization: 403 authorization_not_allowed, nothing committed", async () => {
      await seedBearer("guard-bearer", "operator@example.com");
      const cal = new MockCalendarProvider();
      const res = await makeApp(cal).request(
        "/v1/plans/h1/accept",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", Authorization: "Bearer guard-bearer" },
          body: `t=${encodeURIComponent(await capToken())}`,
        },
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "authorization_not_allowed" });
      expect(cal.getCreated()).toHaveLength(0);
      expect(await committedAtOf("h1")).toBeNull();
    });

    it("query-string token + Authorization: 403, nothing committed", async () => {
      const cal = new MockCalendarProvider();
      const res = await makeApp(cal).request(
        `/v1/plans/h1/accept?t=${encodeURIComponent(await capToken())}`,
        { method: "POST", headers: { Authorization: "Bearer anything" } },
        env,
      );
      expect(res.status).toBe(403);
      expect(await committedAtOf("h1")).toBeNull();
    });

    it("an invalid token + Authorization is still 403 (the guard runs before verification)", async () => {
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", Authorization: "Bearer x" }, body: "t=garbage" },
        env,
      );
      expect(res.status).toBe(403);
    });

    for (const site of ["cross-site", "same-site", "none"]) {
      it(`capability POST with Sec-Fetch-Site: ${site} is refused 403 cross_site_not_allowed, nothing committed`, async () => {
        const cal = new MockCalendarProvider();
        const res = await makeApp(cal).request(
          "/v1/plans/h1/accept",
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": site },
            body: `t=${encodeURIComponent(await capToken())}`,
          },
          env,
        );
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "cross_site_not_allowed" });
        expect(cal.getCreated()).toHaveLength(0);
        expect(await committedAtOf("h1")).toBeNull();
      });
    }

    it("capability POST with Sec-Fetch-Site: same-origin (the accept page's own form) commits", async () => {
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", accept: "application/json" },
          body: `t=${encodeURIComponent(await capToken())}`,
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(await committedAtOf("h1")).not.toBeNull();
    });

    it("a confirm-action token is not an accept token: 401, nothing committed", async () => {
      const t = await signCapability({ purpose: "confirm-action", actionId: "h1", subject: "operator@example.com", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER);
      const post = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(t)}` },
        env,
      );
      expect(post.status).toBe(401);
      const get = await makeApp(new MockCalendarProvider()).request(`/v1/plans/h1/accept?t=${encodeURIComponent(t)}`, { method: "GET" }, env);
      expect(get.status).toBe(400);
      expect(await committedAtOf("h1")).toBeNull();
    });

    // Decision C: a delisted user's emailed link commits nothing on their
    // grant. With an allow-list set and the subject off it, the capability
    // branch answers like an invalid token, before the commit and the
    // last_seen bump.
    describe("delisted subject (MEMBERSHIP_ALLOWLIST set, subject not on it)", () => {
      const DELISTED = { MEMBERSHIP_ALLOWLIST: "someone-else@example.com", OPERATOR_EMAIL: "" };
      const OLD = "2026-01-01T00:00:00.000Z";
      beforeEach(async () => {
        await env.DB.prepare("DELETE FROM users").run();
        await env.DB.prepare("INSERT INTO users (subject, role, is_active, last_seen, created_at) VALUES ('operator@example.com', 'member', 1, ?, '2026-01-01T00:00:00Z')")
          .bind(OLD).run();
      });

      it("capability POST: 401 invalid_token, nothing committed, last_seen untouched", async () => {
        const cal = new MockCalendarProvider();
        const res = await makeApp(cal).request(
          "/v1/plans/h1/accept",
          { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(await capToken())}` },
          { ...env, ...DELISTED },
        );
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "invalid_token" });
        expect(cal.getCreated()).toHaveLength(0);
        expect(await committedAtOf("h1")).toBeNull();
        const u = await env.DB.prepare("SELECT last_seen FROM users WHERE subject = 'operator@example.com'").first<{ last_seen: string }>();
        expect(u?.last_seen).toBe(OLD);
      });

      it("GET confirm page: the invalid-link page, no plan shown", async () => {
        const res = await makeApp(new MockCalendarProvider()).request(
          `/v1/plans/h1/accept?t=${encodeURIComponent(await capToken())}`, { method: "GET" }, { ...env, ...DELISTED },
        );
        expect(res.status).toBe(400);
        expect(await res.text()).not.toContain("<form");
      });

      it("a listed subject is unaffected", async () => {
        const res = await makeApp(new MockCalendarProvider()).request(
          "/v1/plans/h1/accept",
          { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: `t=${encodeURIComponent(await capToken())}` },
          { ...env, MEMBERSHIP_ALLOWLIST: "operator@example.com", OPERATOR_EMAIL: "" },
        );
        expect(res.status).toBe(200);
      });
    });

    it("the bearer branch (no token) is unaffected", async () => {
      await seedBearer("guard-bearer-2", "operator@example.com");
      const res = await makeApp(new MockCalendarProvider()).request(
        "/v1/plans/h1/accept",
        { method: "POST", headers: { Authorization: "Bearer guard-bearer-2" } },
        env,
      );
      expect(res.status).toBe(200);
    });
  });
});

async function committedAtOf(hash: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = ?").bind(hash).first<{ committed_at: string | null }>();
  return r?.committed_at ?? null;
}

describe("POST /v1/plans/:hash/accept: a group move (G-D17)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  it("lands a move onto busy the decision's snapshot covers (an attendee's movable chunk)", async () => {
    const { participantTag } = await import("../../src/group-moves/memo");
    const to = "2026-05-19T13:00:00.000Z";
    const chunk: [string, string] = [to, "2026-05-19T13:30:00.000Z"];
    const memo = {
      at: "2026-05-18T01:00:00.000Z", kind: "fit", from: "2026-05-19T09:00:00.000Z", to,
      fingerprint: "fp", certified: true, attendees: 1, optical: 1,
      recheck: [{ p: await participantTag(env, "alice@x.com"), busy: [chunk] }],
    };
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES ('task-g', 'operator@example.com', ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
    ).bind(JSON.stringify({ id: "task-g", title: "Sync", context: "meeting", source: { kind: "meeting", external_id: "evt-g" }, group_placement: memo })).run();
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES ('hg', ?, '2026-05-18T00:00:00Z', '2099-01-01T00:00:00Z', NULL, 'operator@example.com', ?, ?)",
    ).bind(JSON.stringify({
      schedule: [{ task_id: "task-g", chunk_id: "task-g#0", start: to, end: "2026-05-19T14:00:00.000Z", context: "meeting" }],
      dropped: [],
      window: W1,
    }), W1.start, W1.end).run();
    await seedBearer("fake", "operator@example.com");
    const cal = new MockCalendarProvider({
      events: [{
        id: "evt-g", summary: "Sync", start: "2026-05-19T09:00:00.000Z", end: "2026-05-19T10:00:00.000Z",
        organizer: { email: "operator@example.com", self: true },
        attendees: [{ email: "operator@example.com", self: true, responseStatus: "accepted" }, { email: "alice@x.com", responseStatus: "accepted" }],
        extendedProperties: {},
      }],
      freeBusy: { "alice@x.com": { busy: [{ start: chunk[0], end: chunk[1] }] } },
    });
    const res = await makeApp(cal).request(
      "/v1/plans/hg/accept",
      { method: "POST", headers: { Authorization: "Bearer fake" } },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com", GROUP_COST_MOVES_ENABLED: "true" },
    );
    expect(res.status).toBe(200);
    expect(cal.getUpdated()).toEqual([{ eventId: "evt-g", changes: { start: to, end: "2026-05-19T14:00:00.000Z" } }]);
  });

  // G23: accept runs commit with GROUP_COST_MOVES_ENABLED read the same way.
  async function seedHold(): Promise<{ cal: MockCalendarProvider; memo: Record<string, unknown> }> {
    const from = "2026-05-19T09:00:00.000Z";
    const memo = { at: "2026-05-18T01:00:00.000Z", kind: "fit", from, to: from, fingerprint: "fp", certified: true, attendees: 1, optical: 1 };
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES ('task-g', 'operator@example.com', ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
    ).bind(JSON.stringify({ id: "task-g", title: "Sync", context: "meeting", source: { kind: "meeting", external_id: "evt-g" }, group_placement: memo })).run();
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES ('hh', ?, '2026-05-18T00:00:00Z', '2099-01-01T00:00:00Z', NULL, 'operator@example.com', ?, ?)",
    ).bind(JSON.stringify({
      schedule: [{ task_id: "task-g", chunk_id: "task-g#0", start: "2026-05-19T13:00:00.000Z", end: "2026-05-19T14:00:00.000Z", context: "meeting" }],
      dropped: [],
      window: W1,
    }), W1.start, W1.end).run();
    await seedBearer("fake", "operator@example.com");
    const cal = new MockCalendarProvider({
      events: [{
        id: "evt-g", summary: "Sync", start: from, end: "2026-05-19T10:00:00.000Z",
        organizer: { email: "operator@example.com", self: true },
        attendees: [{ email: "operator@example.com", self: true, responseStatus: "accepted" }, { email: "alice@x.com", responseStatus: "accepted" }],
        extendedProperties: {},
      }],
    });
    return { cal, memo };
  }
  const acceptHold = (cal: MockCalendarProvider, flag: string) =>
    makeApp(cal).request(
      "/v1/plans/hh/accept",
      { method: "POST", headers: { Authorization: "Bearer fake" } },
      { ...env, OAUTH_ISSUER: "https://scheduler.example.com", GROUP_COST_MOVES_ENABLED: flag },
    );
  const bodyMemo = async () =>
    JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = 'task-g'").first<{ body: string }>())!.body).group_placement;

  it("flag on: a hold memo skips the organiser-only move and is cleared", async () => {
    const { cal } = await seedHold();
    const res = await acceptHold(cal, "true");
    expect(res.status).toBe(200);
    expect(cal.getUpdated()).toEqual([]);
    expect(await bodyMemo()).toBeUndefined();
  });

  it("flag off: the move commits as on main, the memo untouched", async () => {
    const { cal, memo } = await seedHold();
    const warn = vi.spyOn(console, "warn");
    const res = await acceptHold(cal, "false");
    expect(res.status).toBe(200);
    expect(cal.getUpdated()).toEqual([{ eventId: "evt-g", changes: { start: "2026-05-19T13:00:00.000Z", end: "2026-05-19T14:00:00.000Z" } }]);
    expect(warn.mock.calls.find((c) => c[0] === "commit_group_move_stale")).toBeUndefined();
    warn.mockRestore();
    expect(await bodyMemo()).toEqual(memo);
  });
});
