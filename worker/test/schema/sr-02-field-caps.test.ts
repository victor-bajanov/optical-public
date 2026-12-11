// SR-02 (plan 2026-11-10-secfix-wave-3 §2b, §3): every free-size field a /v1
// write stores has a cap, in the Zod schema so the route and the OpenAPI
// document carry it. Each cap sits at its limit (accepted) and one past it
// (refused); the values are generous on purpose (§3 records the headroom).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { v1 } from "../../src/v1";
import { TaskCreate, TaskPatch, TASK_LIMITS } from "../../src/schema/task";
import { TemplateCreate, TEMPLATE_LIMITS } from "../../src/schema/template";
import { BookingPagePutBody } from "../../src/handlers/booking-page";

const SUBJECT = "sr02-caps@org";
const TOKEN = "sr02-caps-tok";
const H = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const ON = { ...env, BOOKING_PAGE_ENABLED: "true" };

async function seedBearer() {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)",
  ).bind("sr02-client", "sr02", "pkce", null, "2026-01-01T00:00:00Z").run();
  const hashed = await hashToken(TOKEN, hashingKey(env));
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject)
     VALUES (?,?,?,?,?,?,?)`,
  ).bind(hashed, "sr02-client", "scheduler:read scheduler:write", "2099-01-01T00:00:00Z", null, null, SUBJECT).run();
}

const post = (path: string, body: unknown, e: object = env) =>
  v1.request(path, { method: "POST", headers: H, body: JSON.stringify(body) }, e);

const task = (over: Record<string, unknown> = {}) => ({
  title: "T", context: "deep", priority: 50, duration_minutes: 60, ...over,
});
const win = { days: ["mon"], start: "09:00", end: "10:00", hard: false };
const after = (i: number) => ({ type: "after_task", ref: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, hard: false });
const ALL_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** [field, at-the-cap task, one-past-the-cap task]. */
const TASK_CASES: [string, Record<string, unknown>, Record<string, unknown>][] = [
  ["location", task({ location: "x".repeat(500) }), task({ location: "x".repeat(501) })],
  [
    "chunks",
    task({ duration_minutes: undefined, chunks: Array.from({ length: 100 }, () => ({ duration_minutes: 30 })), group_policy: { same_day: false, ordered: false } }),
    task({ duration_minutes: undefined, chunks: Array.from({ length: 101 }, () => ({ duration_minutes: 30 })), group_policy: { same_day: false, ordered: false } }),
  ],
  ["preferred_windows", task({ preferred_windows: Array.from({ length: 50 }, () => win) }), task({ preferred_windows: Array.from({ length: 51 }, () => win) })],
  ["preferred_windows.days", task({ preferred_windows: [{ ...win, days: ALL_DAYS }] }), task({ preferred_windows: [{ ...win, days: [...ALL_DAYS, "mon"] }] })],
  ["dependencies", task({ dependencies: Array.from({ length: 50 }, (_, i) => after(i)) }), task({ dependencies: Array.from({ length: 51 }, (_, i) => after(i)) })],
  [
    "before_event.ref",
    task({ dependencies: [{ type: "before_event", ref: "e".repeat(1024), hard: true }] }),
    task({ dependencies: [{ type: "before_event", ref: "e".repeat(1025), hard: true }] }),
  ],
  [
    "source.external_id",
    task({ source: { kind: "rest", external_id: "s".repeat(1024) } }),
    task({ source: { kind: "rest", external_id: "s".repeat(1025) } }),
  ],
  [
    "movable_verdict.reason",
    task({ movable_verdict: { at: "2026-11-01T00:00:00Z", ok: false, reason: "r".repeat(200) } }),
    task({ movable_verdict: { at: "2026-11-01T00:00:00Z", ok: false, reason: "r".repeat(201) } }),
  ],
];

describe("SR-02: task field caps", () => {
  it("names every cap in one exported constant", () => {
    expect(TASK_LIMITS).toEqual({
      location: 500, chunks: 100, preferred_windows: 50, preferred_window_days: 7,
      dependencies: 50, external_ref: 1024, movable_verdict_reason: 200, meeting_attendees: 1000,
    });
  });

  it("G18: a PATCH's meeting_attendees echo is capped (list length and address length)", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `p${i}@x.com`);
    expect(TaskPatch.safeParse({ meeting_attendees: list(1000) }).success).toBe(true);
    expect(TaskPatch.safeParse({ meeting_attendees: list(1001) }).success).toBe(false);
    expect(TaskPatch.safeParse({ meeting_attendees: [`${"a".repeat(315)}@x.com`] }).success).toBe(false);
  });

  it.each(TASK_CASES)("%s: accepted at the cap, refused one past it", (_field, ok, over) => {
    const a = TaskCreate.safeParse(ok);
    expect(a.success, JSON.stringify(a.success ? null : a.error.issues)).toBe(true);
    expect(TaskCreate.safeParse(over).success).toBe(false);
  });
});

const tpl = (over: Record<string, unknown> = {}) => ({
  title: "Standup", context: "meeting", rrule: "FREQ=WEEKLY;BYDAY=MO", duration_minutes: 15,
  active_from: "2026-01-01", ...over,
});

describe("SR-02: template caps and the strict task_body", () => {
  beforeEach(seedBearer);

  it("rrule: 512 accepted, 513 refused", () => {
    expect(TEMPLATE_LIMITS.rrule).toBe(512);
    const base = "FREQ=WEEKLY;X=";
    expect(TemplateCreate.safeParse(tpl({ rrule: base + "a".repeat(512 - base.length) })).success).toBe(true);
    expect(TemplateCreate.safeParse(tpl({ rrule: base + "a".repeat(513 - base.length) })).success).toBe(false);
  });

  it("task_body fields inherit the task caps", () => {
    expect(TemplateCreate.safeParse(tpl({ task_body: { location: "x".repeat(500) } })).success).toBe(true);
    expect(TemplateCreate.safeParse(tpl({ task_body: { location: "x".repeat(501) } })).success).toBe(false);
    expect(TemplateCreate.safeParse(tpl({ task_body: { dependencies: Array.from({ length: 51 }, (_, i) => after(i)) } })).success).toBe(false);
  });

  it("a task_body carrying junk under an unknown key is 400 at POST /templates and stores nothing", async () => {
    const res = await post("/templates", tpl({ task_body: { junk: "y".repeat(10_000) } }));
    expect(res.status).toBe(400);
    // templatesApp has no defaultHook, so the 400 body is zod's own; the issue names the key.
    expect(JSON.stringify(await res.json())).toContain("unrecognized_keys");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM task_templates WHERE owner_subject = ?").bind(SUBJECT).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("a task_body of real task fields is still 201", async () => {
    const res = await post("/templates", tpl({ task_body: { priority: 70, preferred_windows: [win] } }));
    expect(res.status).toBe(201);
  });

  it("the regression-smoke literal (source:{kind:'template'}) is 201 and the reserved keys are not stored", async () => {
    const res = await post("/templates", tpl({
      task_body: {
        context: "meeting", priority: 50, preferred_windows: [], dependencies: [],
        source: { kind: "template", external_id: "regsmoke-tpl" },
        template_id: "not-a-uuid", earliest_start: 17, pinned_at: { any: "json" },
      },
    }));
    expect(res.status).toBe(201);
    const { id, task_body } = (await res.json()) as { id: string; task_body: Record<string, unknown> };
    expect(task_body).toEqual({ context: "meeting", priority: 50, preferred_windows: [], dependencies: [] });
    const row = await env.DB.prepare("SELECT body FROM task_templates WHERE id = ?").bind(id).first<{ body: string }>();
    const stored = JSON.parse(row!.body) as { task_body: Record<string, unknown> };
    for (const k of ["source", "template_id", "earliest_start", "pinned_at"]) expect(stored.task_body).not.toHaveProperty(k);
  });
});

describe("SR-02: booking page config caps", () => {
  beforeEach(seedBearer);
  const mode = (kind: string) => ({ kind });

  it("days ≤ 7, durations_minutes ≤ 12, location.modes ≤ 4", () => {
    const hours = (days: string[]) => ({ hours: { days, start: "09:00", end: "17:00" } });
    expect(BookingPagePutBody.safeParse(hours(ALL_DAYS)).success).toBe(true);
    expect(BookingPagePutBody.safeParse(hours([...ALL_DAYS, "mon"])).success).toBe(false);
    const durs = (n: number) => ({ durations_minutes: Array.from({ length: n }, (_, i) => 15 * (i + 1)) });
    expect(BookingPagePutBody.safeParse(durs(12)).success).toBe(true);
    expect(BookingPagePutBody.safeParse(durs(13)).success).toBe(false);
    const modes = ["meet", "phone", "in_person", "custom"].map(mode);
    expect(BookingPagePutBody.safeParse({ location: { modes } }).success).toBe(true);
    expect(BookingPagePutBody.safeParse({ location: { modes: [...modes, mode("meet")] } }).success).toBe(false);
  });

  it("PUT /booking-page with 8 days, 13 durations or 5 modes is 400", async () => {
    const put = (body: unknown) => v1.request("/booking-page", { method: "PUT", headers: H, body: JSON.stringify(body) }, ON);
    for (const body of [
      { hours: { days: [...ALL_DAYS, "mon"], start: "09:00", end: "17:00" } },
      { durations_minutes: Array.from({ length: 13 }, (_, i) => 15 * (i + 1)) },
      { location: { modes: ["meet", "phone", "in_person", "custom", "meet"].map(mode) } },
    ]) {
      const res = await put(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("validation_failed");
    }
  });
});

describe("SR-02: one route call per task cap", () => {
  beforeEach(seedBearer);

  it("POST /tasks refuses a 501-char location with 400 and stores nothing", async () => {
    const res = await post("/tasks", task({ location: "x".repeat(501) }));
    expect(res.status).toBe(400);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = ?").bind(SUBJECT).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});
