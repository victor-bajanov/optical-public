// SR-01 regression: `scheduler:read` alone must never write. Every non-GET
// BearerAuth /v1 operation needs `scheduler:write`, checked once in
// requireOwner after the bearer and before act-as resolution; findMeetingTime
// is the one POST that is a read (READ_MUTATIONS). Ported from the review's
// PoC (security-review/poc/SR-01-read-scope-writes.poc.test.ts) with the
// assertions inverted, plus a walk of the whole OpenAPI registry so a new
// write route can't slip past the gate.
import { SELF, env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import type { Env } from "../../src/env";
import { v1 } from "../../src/v1";
import { READ_MUTATIONS } from "../../src/middleware/owner-gate";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { atomicTask } from "../fixtures/tasks";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const ALL_FLAGS_ON = {
  ...(env as unknown as Env),
  SELF_SERVE_DELETE_ENABLED: "true",
  CALENDAR_RAW_TOKEN_ENABLED: "true",
  MEETING_FIND_ENABLED: "true",
  MEETING_POLL_ENABLED: "true",
  BOOKING_PAGE_ENABLED: "true",
  CALENDAR_FEED_ENABLED: "true",
  OWNED_MEETINGS_ENABLED: "true",
  DELEGATION_ENABLED: "true",
  MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
} as Env;

// BearerAuth-declared routes that don't run requireOwner, each with a reason.
// Empty: every one does. A route added here must say why.
const NO_OWNER_GATE: ReadonlySet<string> = new Set<string>([]);

// Operations that call requireOwner inside the handler, i.e. after the zod
// body validator (planning/resolve.ts, planning/commit.ts), so "{}" is a 400
// before the gate runs. The walk sends each a valid body instead and still
// demands the scope refusal. Moving their gate ahead of validation is a
// change to those files, outside SR-01's scope.
const IN_HANDLER_GATE: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["resolve", { window_start: "2026-11-16T00:00:00Z", window_end: "2026-11-21T00:00:00Z" }],
  ["commit", { plan_hash: "x" }],
]);

interface RouteDef {
  type: string;
  route?: { method: string; path: string; operationId?: string; security?: Array<Record<string, unknown>> };
}

// Non-GET /v1 operations that don't declare BearerAuth, each with its own
// authentication. The walk below covers DUAL_AUTH ones' bearer branch too;
// any other entry must be a route a bearer can't reach at all.
const NON_BEARER_WRITES: ReadonlyMap<string, string> = new Map([
  // Bearer, or the emailed capability link (form field t). The bearer branch
  // runs requireWriteScope itself (planning/accept.ts).
  ["acceptPlan", "dual-auth: bearer or capability link"],
  ["googleCalendarWebhook", "Google push: channel id + token, no bearer"],
  // (The Microsoft webhook is a plain Hono route, not in the registry.)
]);
const DUAL_AUTH: ReadonlySet<string> = new Set(["acceptPlan"]);

function allRoutes(): Array<{ method: string; path: string; operationId: string; bearer: boolean }> {
  const out: Array<{ method: string; path: string; operationId: string; bearer: boolean }> = [];
  for (const d of v1.openAPIRegistry.definitions as unknown as RouteDef[]) {
    if (d.type !== "route" || !d.route) continue;
    out.push({
      method: d.route.method.toLowerCase(),
      path: d.route.path.replace(/\{[^}]+\}/g, "x"),
      operationId: d.route.operationId ?? `${d.route.method} ${d.route.path}`,
      bearer: (d.route.security ?? []).some((s) => "BearerAuth" in s),
    });
  }
  return out;
}

function bearerRoutes(): Array<{ method: string; path: string; operationId: string }> {
  const out: Array<{ method: string; path: string; operationId: string }> = [];
  for (const d of v1.openAPIRegistry.definitions as unknown as RouteDef[]) {
    if (d.type !== "route" || !d.route) continue;
    const sec = d.route.security ?? [];
    if (!sec.some((s) => "BearerAuth" in s) && !DUAL_AUTH.has(d.route.operationId ?? "")) continue;
    out.push({
      method: d.route.method.toLowerCase(),
      path: d.route.path.replace(/\{[^}]+\}/g, "x"),
      operationId: d.route.operationId ?? `${d.route.method} ${d.route.path}`,
    });
  }
  return out;
}

const WRITE_METHODS = new Set(["post", "put", "patch", "delete"]);

let u: SeededUser;
async function readOnly() {
  await env.DB.prepare("UPDATE oauth_tokens SET scopes = 'scheduler:read'").run();
}

beforeEach(async () => {
  [u] = (await seedUsers(1)) as [SeededUser];
  await readOnly();
  await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
});

describe("SR-01 write scope enforcement", () => {
  it("control: the seeded token carries scheduler:read only", async () => {
    const row = await env.DB.prepare("SELECT scopes FROM oauth_tokens").first<{ scopes: string }>();
    expect(row?.scopes).toBe("scheduler:read");
  });

  it("SR-01: a read-only token cannot create, edit or delete a task", async () => {
    const created = await SELF.fetch("https://x/v1/tasks", {
      method: "POST", headers: u.headers, body: JSON.stringify(atomicTask),
    });
    expect(created.status).toBe(403);
    expect(await created.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>();
    expect(n?.n).toBe(0);

    // Seed a task as a read+write caller, then go back to read-only.
    await env.DB.prepare("UPDATE oauth_tokens SET scopes = 'scheduler:read scheduler:write'").run();
    const seeded = await SELF.fetch("https://x/v1/tasks", {
      method: "POST", headers: u.headers, body: JSON.stringify(atomicTask),
    });
    expect(seeded.status).toBe(201);
    const { id } = (await seeded.json()) as { id: string };
    const before = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
    await readOnly();

    const patched = await SELF.fetch(`https://x/v1/tasks/${id}`, {
      method: "PATCH", headers: u.headers, body: JSON.stringify({ priority: 99 }),
    });
    expect(patched.status).toBe(403);
    expect(await patched.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });

    const deleted = await SELF.fetch(`https://x/v1/tasks/${id}`, { method: "DELETE", headers: u.headers });
    expect(deleted.status).toBe(403);
    expect(await deleted.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });

    const after = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
    expect(after).toEqual(before);
  });

  it("SR-01: a read-only token cannot mint a calendar feed", async () => {
    const res = await v1.request("/calendar-feeds", {
      method: "POST", headers: u.headers,
      body: JSON.stringify({ label: "read-only-client", reveal_regexes: [".*"] }),
    }, ALL_FLAGS_ON);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });
    const feeds = await env.DB.prepare("SELECT COUNT(*) AS n FROM calendar_feed_tokens").first<{ n: number }>();
    expect(feeds?.n).toBe(0);
  });

  it("READ_MUTATIONS is exactly findMeetingTime", () => {
    expect([...READ_MUTATIONS].sort()).toEqual(["findMeetingTime"]);
  });

  it("every non-GET BearerAuth operation refuses a scheduler:read token before validation", async () => {
    const writes = bearerRoutes().filter((r) => WRITE_METHODS.has(r.method) && !NO_OWNER_GATE.has(r.operationId));
    expect(writes.length).toBeGreaterThan(10);
    const wrong: string[] = [];
    for (const r of writes) {
      const body0 = IN_HANDLER_GATE.has(r.operationId) ? JSON.stringify(IN_HANDLER_GATE.get(r.operationId)) : "{}";
      const res = await v1.request(r.path, { method: r.method.toUpperCase(), headers: u.headers, body: body0 }, ALL_FLAGS_ON);
      const body = (await res.json().catch(() => ({}))) as { error?: string; required?: string };
      if (READ_MUTATIONS.has(r.operationId)) {
        if (body.error === "insufficient_scope") wrong.push(`${r.operationId}: read mutation refused`);
      } else if (res.status !== 403 || body.error !== "insufficient_scope" || body.required !== "scheduler:write") {
        wrong.push(`${r.operationId} ${r.method.toUpperCase()} ${r.path}: ${res.status} ${JSON.stringify(body).slice(0, 120)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("every non-GET operation without BearerAuth is an explicit, reasoned exception", () => {
    const found = allRoutes().filter((r) => WRITE_METHODS.has(r.method) && !r.bearer).map((r) => r.operationId).sort();
    expect(found).toEqual([...NON_BEARER_WRITES.keys()].sort());
  });

  it("the walk covers acceptPlan's bearer branch", () => {
    expect(bearerRoutes().map((r) => r.operationId)).toContain("acceptPlan");
  });

  it("GET operations never demand scheduler:write", async () => {
    const reads = bearerRoutes().filter((r) => r.method === "get");
    expect(reads.length).toBeGreaterThan(5);
    const wrong: string[] = [];
    for (const r of reads) {
      const res = await v1.request(r.path, { method: "GET", headers: u.headers }, ALL_FLAGS_ON);
      const body = (await res.json().catch(() => ({}))) as { error?: string; required?: string };
      // getCalendarAccessToken answers insufficient_scope for its own
      // calendar:raw-token scope; what must never happen is a GET demanding
      // scheduler:write.
      if (body.error === "insufficient_scope" && body.required === "scheduler:write") wrong.push(`${r.operationId} GET ${r.path}`);
    }
    expect(wrong).toEqual([]);
  });

  it("a read+write token is unaffected", async () => {
    await env.DB.prepare("UPDATE oauth_tokens SET scopes = 'scheduler:read scheduler:write'").run();
    const res = await v1.request("/tasks", {
      method: "POST", headers: u.headers, body: JSON.stringify(atomicTask),
    }, ALL_FLAGS_ON);
    expect(res.status).toBe(201);
  });
});
