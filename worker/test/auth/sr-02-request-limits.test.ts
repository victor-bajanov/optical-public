// SR-02 regression, request limits at the /v1 gate (security review
// 2026-11-10, plan internal design notes §2 (a), §3): one
// member could store megabytes per row and write without any rate limit.
// Ported from security-review/poc/SR-02-unbounded-storage.poc.test.ts with the
// assertions inverted, plus the counted-bytes edge cases, the webhook
// exemption, the per-subject write budget (V1_WRITE_LIMITER, injected here as
// a fake through v1.request's env: the vitest pool deliberately has no such
// binding, test/public-read/wiring.test.ts) and a walk of every write
// operation in the OpenAPI registry.
import { SELF, env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Env } from "../../src/env";
import { v1 } from "../../src/v1";
import { V1_MAX_BODY_BYTES, BODY_LIMIT_EXEMPT } from "../../src/middleware/body-limit";
import { __resetWriteLimiterWarningsForTests } from "../../src/middleware/write-limit";
import type { RateLimitBinding } from "../../src/public-read/rate-limit";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { atomicTask } from "../fixtures/tasks";
import { pilatesTemplate } from "../fixtures/templates";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { AppVariables } from "../../src/index-providers";
import { mountAcceptRoute } from "../../src/planning/accept";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { signCapability } from "../../src/auth/capability";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";

/** A Workers Rate Limiting binding that allows `allow` calls, then refuses,
 *  and records every key it was asked about. */
function fakeLimiter(allow: number): RateLimitBinding & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      return { success: keys.length <= allow };
    },
  };
}

const base = env as unknown as Env;
const withLimiter = (l: RateLimitBinding | undefined, extra: Partial<Env> = {}) =>
  ({ ...base, V1_WRITE_LIMITER: l, ...extra }) as Env;

async function count(table: string): Promise<number> {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

/** The JSON text of `atomicTask` with `title` padded so the whole body is
 *  exactly `bytes` long (ASCII, so chars = bytes). */
function taskBodyOfSize(bytes: number): string {
  const empty = JSON.stringify({ ...atomicTask, title: "" });
  const body = JSON.stringify({ ...atomicTask, title: "x".repeat(bytes - empty.length) });
  expect(new TextEncoder().encode(body).byteLength).toBe(bytes);
  return body;
}

function streamOf(text: string, chunk = 8_192): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

let u: SeededUser;
beforeEach(async () => {
  [u] = (await seedUsers(1)) as [SeededUser];
  await env.DB.prepare("DELETE FROM audit_log").run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("SR-02 body cap", () => {
  it("SR-02: a 1.9 MB task body is refused before it is read into D1", async () => {
    const big = "x".repeat(1_900_000);
    for (let i = 0; i < 5; i++) {
      const r = await SELF.fetch("https://x/v1/tasks", {
        method: "POST", headers: u.headers, body: JSON.stringify({ ...atomicTask, location: big }),
      });
      expect(r.status).toBe(413);
      expect(await r.json()).toEqual({ error: "body_too_large", max_bytes: 65_536 });
    }
    expect(await count("tasks")).toBe(0);
  });

  it("SR-02: a 1.5 MB template body is refused", async () => {
    const r = await SELF.fetch("https://x/v1/templates", {
      method: "POST", headers: u.headers,
      body: JSON.stringify({ ...pilatesTemplate, task_body: { junk: "y".repeat(1_500_000) } }),
    });
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: "body_too_large", max_bytes: 65_536 });
    expect(await count("task_templates")).toBe(0);
  });

  it("the cap counts bytes, applies at 65,537 and spares the webhooks", async () => {
    expect(V1_MAX_BODY_BYTES).toBe(65_536);
    // Exactly at the cap: read and validated (the padded title is over its
    // own 500-char limit, so the task validator answers, not the cap).
    const at = await v1.request("/tasks", { method: "POST", headers: u.headers, body: taskBodyOfSize(65_536) }, base);
    expect(at.status).toBe(400);
    expect(JSON.stringify(await at.json())).toContain('"path":["title"]');
    // One byte over: refused.
    const over = await v1.request("/tasks", { method: "POST", headers: u.headers, body: taskBodyOfSize(65_537) }, base);
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "body_too_large", max_bytes: 65_536 });

    // A streamed body declares no content-length: counted, not declared.
    const streamedOver = await v1.request("/tasks", {
      method: "POST", headers: u.headers, body: streamOf(taskBodyOfSize(200_000)), duplex: "half",
    } as RequestInit, base);
    expect(streamedOver.status).toBe(413);
    // ...and a streamed body under the cap reaches the validators intact.
    const streamedOk = await v1.request("/tasks", {
      method: "POST", headers: u.headers, body: streamOf(JSON.stringify(atomicTask), 3), duplex: "half",
    } as RequestInit, base);
    expect(streamedOk.status).toBe(201);
    expect(await count("tasks")).toBe(1);

    // The Graph webhook takes batched notifications and is exempt: 202 as
    // today, not 413.
    expect([...BODY_LIMIT_EXEMPT].sort()).toEqual(["/webhook/google-calendar", "/webhook/microsoft-calendar"]);
    const hook = await SELF.fetch("https://x/v1/webhook/microsoft-calendar", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: [], pad: "z".repeat(100_000) }),
    });
    expect(hook.status).toBe(202);
  });

  it("the exemption is the two webhook paths exactly: subscribeWebhook and path tricks are capped", async () => {
    const big = JSON.stringify({ ...atomicTask, location: "x".repeat(100_000) });
    // POST /webhook/subscribe is a bearer op (subscribeWebhook), not a webhook.
    const sub = await SELF.fetch("https://x/v1/webhook/subscribe", { method: "POST", headers: u.headers, body: big });
    expect(sub.status).toBe(413);
    expect(await sub.json()).toEqual({ error: "body_too_large", max_bytes: 65_536 });
    const seen: Record<string, number> = {};
    for (const path of [
      "/v1/webhook/../tasks", "/v1/webhook/%2E%2E/tasks", "/v1/webhook%2F..%2Ftasks",
      "/v1/webhook/microsoft-calendar/../../tasks", "/v1/webhook/google-calendar/x",
    ]) {
      seen[path] = (await SELF.fetch(`https://x${path}`, { method: "POST", headers: u.headers, body: big })).status;
    }
    expect(seen).toEqual({
      "/v1/webhook/../tasks": 413,
      "/v1/webhook/%2E%2E/tasks": 413,
      "/v1/webhook%2F..%2Ftasks": 413,
      "/v1/webhook/microsoft-calendar/../../tasks": 413,
      "/v1/webhook/google-calendar/x": 413,
    });
    expect(await count("tasks")).toBe(0);
  });

  it("GET and HEAD are served with the cap and an exhausted budget in place", async () => {
    const fake = fakeLimiter(0);
    const e = withLimiter(fake);
    const get = await v1.request("/tasks", { method: "GET", headers: u.headers }, e);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ tasks: [] });
    const head = await v1.request("/tasks", { method: "HEAD", headers: u.headers }, e);
    expect(head.status).toBe(200);
    expect(fake.keys).toEqual([]);
  });

  it("a capability-link accept never touches the budget, even exhausted", async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES ('t1', 'operator@example.com', ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
    ).bind(JSON.stringify({ id: "t1", title: "Deep work" })).run();
    const plan = {
      schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00Z", end: "2026-05-19T10:30:00Z", context: "deep" }],
      dropped: [], window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
    };
    await env.DB.prepare(
      "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES ('h1', ?, '2026-05-18T00:00:00Z', '2099-01-01T00:00:00Z', NULL, 'operator@example.com', '2026-05-18T00:00:00Z', '2026-05-25T00:00:00Z')",
    ).bind(JSON.stringify(plan)).run();
    const t = await signCapability(
      { planHash: "h1", subject: "operator@example.com", purpose: "accept", ttlSeconds: 300 }, env.TOKEN_HASH_PEPPER,
    );
    const cal = new MockCalendarProvider();
    const app = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>();
    app.use("*", async (c, next) => { c.set("calendarProvider", cal); await next(); });
    mountAcceptRoute(app);
    const fake = fakeLimiter(0);
    const res = await app.request("/plans/h1/accept", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ t }),
    }, withLimiter(fake));
    expect(res.status).toBe(200);
    expect(cal.getCreated()).toHaveLength(1);
    const row = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'h1'").first<{ committed_at: string | null }>();
    expect(row?.committed_at).not.toBeNull();
    expect(fake.keys).toEqual([]);
  });

  it("a header that understates the body does not let it through", async () => {
    const res = await v1.request("/tasks", {
      method: "POST",
      headers: { ...u.headers, "content-length": "10" },
      body: streamOf(taskBodyOfSize(100_000)),
      duplex: "half",
    } as RequestInit, base);
    expect(res.status).toBe(413);
    expect(await count("tasks")).toBe(0);
  });

  it("runs before auth: an unauthenticated 1 MB body is a 413, not a 401", async () => {
    const res = await SELF.fetch("https://x/v1/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(1_000_000),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
  });
});

describe("SR-02 write budget", () => {
  it("SR-02: writes draw on the subject's budget; reads and refused writes do not", async () => {
    const warn = vi.spyOn(console, "warn");
    const fake = fakeLimiter(3);
    const e = withLimiter(fake);
    for (let i = 0; i < 3; i++) {
      const r = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, e);
      expect(r.status).toBe(201);
    }
    const fourth = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, e);
    expect(fourth.status).toBe(429);
    expect(fourth.headers.get("retry-after")).toBe("60");
    expect(await fourth.json()).toEqual({ error: "rate_limited" });
    expect(await count("tasks")).toBe(3);

    const list = await v1.request("/tasks", { method: "GET", headers: u.headers }, e);
    expect(list.status).toBe(200);
    expect(fake.keys).toEqual(Array(4).fill("subject:user0@org"));

    // The refusal logs the operation, never the subject.
    const logged = warn.mock.calls.filter((c) => c[0] === "v1_write_rate_limited");
    expect(logged).toEqual([["v1_write_rate_limited", { op: "createTask" }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("user0@org");

    // A read-only bearer's write is refused on scope before it costs budget.
    await env.DB.prepare("UPDATE oauth_tokens SET scopes = 'scheduler:read'").run();
    const fresh = fakeLimiter(100);
    const denied = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, withLimiter(fresh));
    expect(denied.status).toBe(403);
    expect(fresh.keys).toEqual([]);

    // So is an unauthenticated one.
    const anon = await v1.request("/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(atomicTask),
    }, withLimiter(fresh));
    expect(anon.status).toBe(401);
    expect(fresh.keys).toEqual([]);
  });

  it("a route gated on both /x and /x/* spends one unit per request", async () => {
    // /polls is gated by v1.use("/polls") and v1.use("/polls/*"), both of
    // which match POST /polls; the budget must not be charged twice.
    const fake = fakeLimiter(100);
    const res = await v1.request("/polls", { method: "POST", headers: u.headers, body: "{}" },
      withLimiter(fake, { MEETING_POLL_ENABLED: "true" }));
    expect(res.status).toBe(400);
    expect(fake.keys).toEqual(["subject:user0@org"]);
  });

  it("a subject-less bearer is refused by the subject gate, not the budget", async () => {
    await env.DB.prepare("UPDATE oauth_tokens SET subject = NULL").run();
    const fake = fakeLimiter(0);
    const res = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, withLimiter(fake));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("no_subject");
    expect(fake.keys).toEqual([]);
  });

  it("an unbound limiter fails open, once", async () => {
    // The pool binds no write limiter at all (wiring.test.ts pins the mirror).
    expect(base.V1_WRITE_LIMITER).toBeUndefined();
    __resetWriteLimiterWarningsForTests();
    const warn = vi.spyOn(console, "warn");
    for (let i = 0; i < 2; i++) {
      const r = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, withLimiter(undefined));
      expect(r.status).toBe(201);
    }
    expect(warn.mock.calls.filter((c) => c[0] === "v1_write_limiter_unbound")).toHaveLength(1);
  });

  it("a throwing limiter fails open, warned once", async () => {
    __resetWriteLimiterWarningsForTests();
    const warn = vi.spyOn(console, "warn");
    const broken: RateLimitBinding = { limit: async () => { throw new Error("limiter down"); } };
    for (let i = 0; i < 2; i++) {
      const r = await v1.request("/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) }, withLimiter(broken));
      expect(r.status).toBe(201);
    }
    const errs = warn.mock.calls.filter((c) => c[0] === "v1_write_limiter_error");
    expect(errs).toHaveLength(1);
    expect(JSON.stringify(errs)).not.toContain("user0@org");
  });
});

describe("SR-02 write budget under act-as", () => {
  const P = "exec@org.test";
  const H = "Optical-On-Behalf-Of";
  const G_SCOPES = [
    "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send",
    ...DELEGATION_SCOPES.google,
  ].join(" ");
  const ON = { DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Partial<Env>;

  beforeEach(async () => {
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ async list() { return []; }, async verify() { return { kind: "not_found" } as never; } }),
      notify: async () => {},
      onPrincipalBootstrapped: async () => {},
      principalIdentity: async () => null,
    });
    await upsertUser(env.DB, u.subject);
    await storeIdentityTokens(env as unknown as Env, u.subject,
      { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", "sub-d");
    await upsertUser(env.DB, P);
    await upsertDiscovered(env.DB, { owner: P, delegate: u.subject, provider: "google", calendarTarget: P, accessRole: "writer" },
      new Date());
  });
  afterEach(() => __setDiscoveryDepsForTests(null));

  it("the budget is the actor's", async () => {
    const fake = fakeLimiter(1);
    const e = withLimiter(fake, ON);
    const ok = await v1.request("/tasks", {
      method: "POST", headers: { ...u.headers, [H]: P }, body: JSON.stringify(atomicTask),
    }, e);
    expect(ok.status).toBe(201);
    expect(ok.headers.get("Optical-Acting-For")).toBe(P);
    expect(fake.keys).toEqual(["subject:user0@org"]);

    // Refused on budget: the principal is never resolved, nothing is written
    // and no acted_for row is audited.
    await env.DB.prepare("DELETE FROM audit_log").run();
    const refused = await v1.request("/tasks", {
      method: "POST", headers: { ...u.headers, [H]: P }, body: JSON.stringify(atomicTask),
    }, e);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Optical-Acting-For")).toBeNull();
    expect(fake.keys).toEqual(["subject:user0@org", "subject:user0@org"]);
    expect(await count("tasks")).toBe(1);
    expect(await count("audit_log")).toBe(0);
  });
});

// ── Every write operation consults the budget ──────────────────────────────

const ALL_FLAGS_ON: Partial<Env> = {
  SELF_SERVE_DELETE_ENABLED: "true",
  CALENDAR_RAW_TOKEN_ENABLED: "true",
  MEETING_FIND_ENABLED: "true",
  MEETING_POLL_ENABLED: "true",
  BOOKING_PAGE_ENABLED: "true",
  CALENDAR_FEED_ENABLED: "true",
  OWNED_MEETINGS_ENABLED: "true",
  DELEGATION_ENABLED: "true",
  MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
};

// Ops that run requireOwner inside the handler, i.e. after the zod body
// validator (planning/resolve.ts, planning/commit.ts): "{}" would be a 400
// before the gate, so the walk sends each a valid body and still demands the
// budget refusal (the SR-01 walk does the same).
const IN_HANDLER_GATE: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["resolve", { window_start: "2026-11-16T00:00:00Z", window_end: "2026-11-21T00:00:00Z" }],
  ["commit", { plan_hash: "x" }],
]);
// Dual-auth: bearer or emailed capability link. The walk covers its bearer
// branch (planning/accept.ts calls requireWriteBudget after requireWriteScope).
const DUAL_AUTH: ReadonlySet<string> = new Set(["acceptPlan"]);
const WRITE_METHODS = new Set(["post", "put", "patch", "delete"]);

interface RouteDef {
  type: string;
  route?: { method: string; path: string; operationId?: string; security?: Array<Record<string, unknown>> };
}

function bearerWrites(): Array<{ method: string; path: string; operationId: string }> {
  const out: Array<{ method: string; path: string; operationId: string }> = [];
  for (const d of v1.openAPIRegistry.definitions as unknown as RouteDef[]) {
    if (d.type !== "route" || !d.route) continue;
    const bearer = (d.route.security ?? []).some((s) => "BearerAuth" in s);
    if (!bearer && !DUAL_AUTH.has(d.route.operationId ?? "")) continue;
    if (!WRITE_METHODS.has(d.route.method.toLowerCase())) continue;
    out.push({
      method: d.route.method.toUpperCase(),
      path: d.route.path.replace(/\{[^}]+\}/g, "x"),
      operationId: d.route.operationId ?? `${d.route.method} ${d.route.path}`,
    });
  }
  return out;
}

describe("SR-02 write budget, registry walk", () => {
  it("every write operation consults the budget", async () => {
    await env.DB.prepare("DELETE FROM delegations").run();
    const writes = bearerWrites();
    expect(writes.length).toBeGreaterThan(10);
    const ops = writes.map((w) => w.operationId);
    for (const op of ["cancelBooking", "acceptPlan", "createTask", "deleteAccount", "resolve", "commit", "findMeetingTime"]) {
      expect(ops).toContain(op);
    }
    const wrong: string[] = [];
    for (const r of writes) {
      const fake = fakeLimiter(0);
      const body = IN_HANDLER_GATE.has(r.operationId) ? JSON.stringify(IN_HANDLER_GATE.get(r.operationId)) : "{}";
      const res = await v1.request(r.path, { method: r.method, headers: u.headers, body }, withLimiter(fake, ALL_FLAGS_ON));
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status !== 429 || json.error !== "rate_limited" || res.headers.get("retry-after") !== "60" || fake.keys.length !== 1) {
        wrong.push(`${r.operationId} ${r.method} ${r.path}: ${res.status} ${JSON.stringify(json).slice(0, 120)} keys=${fake.keys.length}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("no GET operation consults the budget", async () => {
    const fake = fakeLimiter(0);
    const e = withLimiter(fake, ALL_FLAGS_ON);
    for (const d of v1.openAPIRegistry.definitions as unknown as RouteDef[]) {
      if (d.type !== "route" || !d.route || d.route.method.toLowerCase() !== "get") continue;
      const res = await v1.request(d.route.path.replace(/\{[^}]+\}/g, "x"), { headers: u.headers }, e);
      expect(res.status, d.route.operationId).not.toBe(429);
    }
    expect(fake.keys).toEqual([]);
  });
});
