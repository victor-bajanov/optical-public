// SR-02 (plan 2026-11-10-secfix-wave-3 §2c, §3): per-owner row quotas on the
// tables a /v1 create grows and nothing prunes. The count is evaluated inside
// the INSERT, so a burst at the boundary admits exactly one row; a refusal is
// 409 {error:"quota_exceeded", resource, limit} and writes nothing.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { OpenAPIHono } from "@hono/zod-openapi";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { v1 } from "../../src/v1";
import { mountMeetingPollRoutes } from "../../src/handlers/polls";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { MAX_ACTIVE_FEEDS } from "../../src/db/calendar-feed-tokens";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";

const OWNER = "sr02-quota@org";
const OTHER = "sr02-quota-other@org";
const TOKENS: Record<string, string> = { [OWNER]: "sr02-quota-tok", [OTHER]: "sr02-quota-other-tok" };
const POLLS_ON: Env = { ...(env as unknown as Env), MEETING_POLL_ENABLED: "true" };

async function seedBearer(subject: string) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)",
  ).bind("sr02-q-client", "sr02", "pkce", null, "2026-01-01T00:00:00Z").run();
  const hashed = await hashToken(TOKENS[subject]!, hashingKey(env));
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject)
     VALUES (?,?,?,?,?,?,?)`,
  ).bind(hashed, "sr02-q-client", "scheduler:read scheduler:write", "2099-01-01T00:00:00Z", null, null, subject).run();
}

const headers = (subject: string) => ({ Authorization: `Bearer ${TOKENS[subject]}`, "Content-Type": "application/json" });

function pollsApp() {
  const api = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: "validation_failed", issues: result.error.issues }, 400);
    },
  });
  mountMeetingPollRoutes(api);
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  const notification = new MockNotificationProvider();
  app.use("*", async (c, next) => {
    c.set("notificationProvider", notification);
    await next();
  });
  app.route("/v1", api);
  return app;
}

const POLL_BODY = (i: number) => ({
  title: `Quota ${i}`,
  invitees: [{ email: `invitee${i}@example.com`, name: null }],
  durationMin: 30,
  rangeStart: "2027-01-04",
  rangeEnd: "2027-01-15",
  deadlineUtc: "2027-01-14T00:00:00Z",
  location: { kind: "meet" },
  guestLink: false,
});

interface Resource {
  resource: string;
  limit: number;
  table: string;
  ownerColumn: string;
  okStatus: number;
  /** True when only rows created in the last 365 days count (feeds, polls,
   *  projects: rows that can't be freed). Templates are deletable: plain count. */
  windowed: boolean;
  /** Seed `n` rows for `owner` in one statement (recursive CTE), created at
   *  `createdAt` (default: yesterday, inside the window). */
  seed(owner: string, n: number, createdAt?: string): Promise<void>;
  create(owner: string, i: number): Response | Promise<Response>;
}

const DAY = 86_400_000;
const RECENT = () => new Date(Date.now() - DAY).toISOString();
const OLD = () => new Date(Date.now() - 400 * DAY).toISOString();

const cte = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";

const RESOURCES: Resource[] = [
  {
    resource: "templates", limit: 500, table: "task_templates", ownerColumn: "owner_subject", okStatus: 201, windowed: false,
    seed: async (owner, n) => {
      await env.DB.prepare(
        `INSERT INTO task_templates (id, owner_subject, body, active_from, active_until)
         ${cte} SELECT 'seed-tpl-' || ? || '-' || i, ?, '{}', '2099-01-01', NULL FROM n`,
      ).bind(n, owner, owner).run();
    },
    create: (owner, i) => v1.request("/templates", {
      method: "POST", headers: headers(owner),
      body: JSON.stringify({ title: `T${i}`, context: "deep", rrule: "FREQ=WEEKLY;BYDAY=MO", duration_minutes: 30, active_from: "2099-01-01" }),
    }, env),
  },
  {
    resource: "projects", limit: 500, table: "projects", ownerColumn: "owner_subject", okStatus: 201, windowed: true,
    // projects has no created_at column: the handler stores it in the body.
    seed: async (owner, n, createdAt = RECENT()) => {
      await env.DB.prepare(
        `INSERT INTO projects (id, owner_subject, body)
         ${cte} SELECT 'seed-prj-' || ? || '-' || i, ?, json_object('title', 'p', 'created_at', ?) FROM n`,
      ).bind(n, owner, owner, createdAt).run();
    },
    create: (owner, i) => v1.request("/projects", {
      method: "POST", headers: headers(owner), body: JSON.stringify({ title: `P${i}` }),
    }, env),
  },
  {
    resource: "polls", limit: 2_000, table: "polls", ownerColumn: "subject", okStatus: 201, windowed: true,
    // Every status counts: seed booked and cancelled rows too.
    seed: async (owner, n, createdAt = RECENT()) => {
      await env.DB.prepare(
        `INSERT INTO polls (id, subject, title, duration_min, range_start, range_end, deadline_utc, location, status, created_at)
         ${cte} SELECT 'p_seed-' || ? || '-' || i, ?, 't', 30, '2026-01-05', '2026-01-09', '2026-01-08T00:00:00Z',
                       '{"kind":"meet"}', CASE i % 3 WHEN 0 THEN 'open' WHEN 1 THEN 'booked' ELSE 'cancelled' END,
                       ? FROM n`,
      ).bind(n, owner, owner, createdAt).run();
    },
    create: (owner, i) => pollsApp().request("/v1/polls", {
      method: "POST", headers: headers(owner), body: JSON.stringify(POLL_BODY(i)),
    }, POLLS_ON),
  },
  {
    resource: "feeds", limit: 1_000, table: "calendar_feed_tokens", ownerColumn: "owner_subject", okStatus: 200, windowed: true,
    // Revoked rows count (they are kept for good); the active cap is separate.
    seed: async (owner, n, createdAt = RECENT()) => {
      await env.DB.prepare(
        `INSERT INTO calendar_feed_tokens (id, owner_subject, token_hash, label, reveal_rules, created_at, revoked_at)
         ${cte} SELECT 'seed-feed-' || ? || '-' || i, ?, 'h-' || ? || '-' || i, 'old' || i, '[]',
                       ?, ? FROM n`,
      ).bind(n, owner, owner, owner, createdAt, createdAt).run();
    },
    create: (owner, i) => v1.request("/calendar-feeds", {
      method: "POST", headers: headers(owner), body: JSON.stringify({ label: `q${i}` }),
    }, env),
  },
];

async function count(r: Resource, owner: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${r.table} WHERE ${r.ownerColumn} = ?`).bind(owner).first<{ n: number }>();
  return row?.n ?? 0;
}

async function clear(r: Resource) {
  if (r.table === "polls") {
    await env.DB.prepare("DELETE FROM poll_invitees WHERE poll_id IN (SELECT id FROM polls WHERE subject IN (?, ?))").bind(OWNER, OTHER).run();
  }
  await env.DB.prepare(`DELETE FROM ${r.table} WHERE ${r.ownerColumn} IN (?, ?)`).bind(OWNER, OTHER).run();
}

describe.each(RESOURCES)("SR-02 row quota: $resource ($limit per owner)", (r) => {
  beforeEach(async () => {
    await clear(r);
    await seedBearer(OWNER);
    await seedBearer(OTHER);
  });

  it("admits the last row, then refuses with 409 quota_exceeded and writes nothing", async () => {
    await r.seed(OWNER, r.limit - 1);
    const last = await r.create(OWNER, 1);
    expect(last.status, await last.clone().text()).toBe(r.okStatus);
    expect(await count(r, OWNER)).toBe(r.limit);

    const over = await r.create(OWNER, 2);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "quota_exceeded", resource: r.resource, limit: r.limit });
    expect(await count(r, OWNER)).toBe(r.limit);
  });

  it("a parallel burst at quota − 1 admits exactly one row", async () => {
    await r.seed(OWNER, r.limit - 1);
    const res = await Promise.all(Array.from({ length: 10 }, async (_, i) => r.create(OWNER, 100 + i)));
    const statuses = res.map((x) => x.status).sort();
    expect(statuses.filter((s) => s === r.okStatus)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    expect(await count(r, OWNER)).toBe(r.limit);
  });

  it.runIf(r.windowed)("only rows created in the last 365 days count: a full quota of older rows refuses nothing", async () => {
    await r.seed(OWNER, r.limit, OLD());
    expect((await r.create(OWNER, 1)).status).toBe(r.okStatus);
    expect((await r.create(OWNER, 2)).status).toBe(r.okStatus);
    expect(await count(r, OWNER)).toBe(r.limit + 2);
  });

  it.runIf(r.windowed)("old rows plus limit − 1 recent rows: one more is admitted, then refused", async () => {
    await r.seed(OWNER, 50, OLD());
    const hash = r.table === "calendar_feed_tokens" ? ", token_hash = 'old-' || token_hash" : "";
    await env.DB.prepare(`UPDATE ${r.table} SET id = 'old-' || id${hash} WHERE ${r.ownerColumn} = ?`).bind(OWNER).run();
    await r.seed(OWNER, r.limit - 1);
    expect((await r.create(OWNER, 1)).status).toBe(r.okStatus);
    const over = await r.create(OWNER, 2);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "quota_exceeded", resource: r.resource, limit: r.limit });
  });

  it.runIf(!r.windowed)("templates count every row whatever its age", async () => {
    await r.seed(OWNER, r.limit, OLD());
    expect((await r.create(OWNER, 1)).status).toBe(409);
  });

  it("another owner is unaffected", async () => {
    await r.seed(OWNER, r.limit);
    const res = await r.create(OTHER, 1);
    expect(res.status).toBe(r.okStatus);
    expect(await count(r, OTHER)).toBe(1);
  });
});

describe("SR-02 feed quota leaves the active-endpoint cap as it was", () => {
  const feeds = RESOURCES.find((r) => r.resource === "feeds")!;
  beforeEach(async () => {
    await clear(feeds);
    await seedBearer(OWNER);
  });

  it("999 revoked rows: the 1,000th create succeeds while active < 10; the next is quota_exceeded, not feed_limit", async () => {
    await feeds.seed(OWNER, 999);
    expect((await feeds.create(OWNER, 1)).status).toBe(200);
    const over = await feeds.create(OWNER, 2);
    expect(over.status).toBe(409);
    expect(((await over.json()) as { error: string }).error).toBe("quota_exceeded");
  });

  it("the active cap still answers feed_limit below the total quota", async () => {
    for (let i = 0; i < MAX_ACTIVE_FEEDS; i++) expect((await feeds.create(OWNER, i)).status).toBe(200);
    const over = await feeds.create(OWNER, 99);
    expect(over.status).toBe(409);
    expect(((await over.json()) as { error: string }).error).toBe("feed_limit");
  });
});

describe("SR-02 poll quota under agent-confirm", () => {
  const polls = RESOURCES.find((r) => r.resource === "polls")!;
  beforeEach(async () => {
    await clear(polls);
    await env.DB.prepare("DELETE FROM pending_actions WHERE owner_subject = ?").bind(OWNER).run();
    await seedBearer(OWNER);
  });

  it("a gated client at the quota gets 409, not a 202 and a confirm email that could only fail", async () => {
    await polls.seed(OWNER, 2_000);
    const res = await pollsApp().request("/v1/polls", {
      method: "POST", headers: headers(OWNER), body: JSON.stringify(POLL_BODY(1)),
    }, { ...POLLS_ON, AGENT_CONFIRM_CLIENT_IDS: "*" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "quota_exceeded", resource: "polls", limit: 2_000 });
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_actions WHERE owner_subject = ?").bind(OWNER).first<{ n: number }>();
    expect(pending?.n).toBe(0);
  });
});
