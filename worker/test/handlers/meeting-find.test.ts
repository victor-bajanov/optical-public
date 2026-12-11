/// <reference types="vite/client" />
// Card M9: the find and book surface (plan internal design notes
// meeting-find.md, "API", "Privacy and abuse", "Flag", D1, D6, D8, D11).
// POST /v1/meeting-find (findMeetingTime, scheduler:read) and
// POST /v1/meeting-find/book (bookMeetingTime, scheduler:write,
// agent-confirm gated). The participants gate (M6) and the placement core
// (M8) have their own suites; here they are injected (except in the
// end-to-end title scan, which runs the real core on fixture weeks) so this
// file pins the HTTP contract: flag, scopes, validation, the hourly find
// limit over audit_log, the error table, the D8 response shape, the token,
// the book re-verify and event, agent-confirm, act-as and the audit rows.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../../src/env";
import type { AppVariables } from "../../src/index-providers";
import { mountMeetingFindRoutes, __setMeetingFindDepsForTests } from "../../src/handlers/meeting-find";
import { mountConfirmRoutes } from "../../src/confirm/route";
import { getConfirmableOp } from "../../src/confirm/registry";
import { registerOperationIds } from "../../src/middleware/operation-ids";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { OPTICAL_FIND_KEY } from "../../src/providers/types";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import {
  signCapabilityWithEnv, verifyMeetingFindCapabilityWithEnv, meetingFindAnchorHolds,
  type MeetingFindCapabilityClaims,
} from "../../src/auth/capability";
import { identityAnchorTag } from "../../src/auth/identity-rebind";
import { storeIdentityTokens, dropCachedAccessToken, IdentityCredentialMissingError, IDENTITY_CHANGED_DURING_REFRESH } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered } from "../../src/db/delegations";
import { upsertUser } from "../../src/db/users";
import type { ClassifyRequest, ClassifyResult, Participant } from "../../src/meeting-placement/participants";
import { placeMeeting, type PlacementRequest, type PlacementResult, type PricedSlot } from "../../src/meeting-placement/place";
import { normalisedSum } from "../../src/meeting-placement/policy";
import { ZERO_COMPONENTS } from "../../src/meeting-placement/price";
import { MEETING_FIND_ATTENDEE_READ } from "../../src/meeting-placement/participants";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import { at, external, NOW_MS, preparedOf, problem, task } from "../meeting-placement/placement-fixtures";

const OWNER = "mf-owner@example.test";
const FRED = "fred@x.com";
const JIM = "jim@x.com";
const ISSUER = "https://scheduler.example.com";
const AGENT = "agent-client";
const HOUR = 3_600_000;

const BASE: Env = { ...(env as unknown as Env), MEETING_FIND_ENABLED: "true", OAUTH_ISSUER: ISSUER };
const OFF: Env = { ...BASE, MEETING_FIND_ENABLED: "false" };
const GATED: Env = { ...BASE, AGENT_CONFIRM_CLIENT_IDS: AGENT };

type App = Hono<{ Bindings: Env; Variables: AppVariables }>;

function makeApp(calendar = new MockCalendarProvider(), notify = new MockNotificationProvider()): App {
  const v1 = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: "validation_failed", issues: result.error.issues }, 400);
    },
  });
  mountMeetingFindRoutes(v1);
  registerOperationIds(v1.openAPIRegistry.definitions as never);
  const app: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", calendar);
    c.set("notificationProvider", notify);
    await next();
  });
  mountConfirmRoutes(app);
  app.route("/v1", v1);
  return app;
}

async function seedBearer(token: string, subject: string, scopes = "scheduler:read scheduler:write", clientId = "cli") {
  const h = await hashToken(token, hashingKey(env));
  await env.DB.prepare(
    "INSERT OR REPLACE INTO oauth_tokens (hashed_token,client_id,scopes,expires_at,refresh_of,revoked_at,subject) VALUES (?,?,?,?,?,?,?)",
  ).bind(h, clientId, scopes, "2099-01-01T00:00:00Z", null, null, subject).run();
  return { Authorization: `Bearer ${token}` };
}

const iso = (ms: number) => new Date(ms).toISOString();
const plus = (s: string, minutes: number) => iso(Date.parse(s) + minutes * 60_000);

/** A window two to five days out, on the 15-minute grid. */
function futureWindow(now = Date.now()) {
  const day = 86_400_000;
  const start = Math.ceil((now + 2 * day) / (15 * 60_000)) * 15 * 60_000;
  return { start: iso(start), end: iso(start + 3 * day) };
}

function post(app: App, path: string, body: unknown, headers: Record<string, string>, e: Env = BASE) {
  return app.request(`/v1${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  }, e);
}

// ── Injected participants and placement ─────────────────────────────────

const requester = (email = OWNER): Participant =>
  ({ email, kind: "optical", role: "requester", subject: email, limited: false, busy: null });

function participants(slotStart: string): Participant[] {
  return [
    requester(),
    // Fred's free/busy shows his movable chunk over the first option.
    { email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: true, busy: [{ start: slotStart, end: plus(slotStart, 30) }] },
    { email: JIM, kind: "calendar_only", reason: "not_member", busy: [] },
  ];
}

function okClassify(ps: Participant[]): ClassifyResult {
  return { kind: "ok", participants: ps, degraded: [], limited: ps.filter((p) => p.kind === "optical" && p.limited).map((p) => p.email) };
}

function pricedSlot(start: string, total: number): PricedSlot {
  return {
    start,
    end: plus(start, 30),
    drops: 0,
    total,
    attendees: [
      {
        email: OWNER, kind: "optical", role: "requester", certified: true, limited: false, source: "exact",
        fit: 10, churn: 0, drop: 0, delta: { ...ZERO_COMPONENTS, fit: 10 }, moved: 0, dropped: 0, normalised: 0.1, drops: 0,
      },
      {
        email: FRED, kind: "optical", role: "attendee", certified: false, limited: true, source: "estimate",
        fit: 5, churn: 50, drop: 0, delta: { ...ZERO_COMPONENTS, fit: 5, churn: 50, daily_cap: 3 }, moved: 1, dropped: 0, normalised: 0.4, drops: 0,
      },
      { email: JIM, kind: "calendar_only", reason: "not_member" },
    ],
  };
}

function placement(starts: string[], over: Partial<PlacementResult> = {}): PlacementResult {
  return {
    options: starts.map((s, i) => pricedSlot(s, 0.5 + i / 10)),
    certified: false,
    limited: [FRED],
    degraded: [],
    waves: 1,
    shared: 0,
    prepared: new Map(),
    ...over,
  };
}

interface Calls {
  classify: ClassifyRequest[];
  place: PlacementRequest[];
}

function stub(opts: { classify?: ClassifyResult; place?: PlacementResult; now?: () => number } = {}): Calls {
  const calls: Calls = { classify: [], place: [] };
  const w = futureWindow();
  const s1 = plus(w.start, 60);
  __setMeetingFindDepsForTests({
    ...(opts.now ? { now: opts.now } : {}),
    classify: async (_env, req) => {
      calls.classify.push(req);
      return opts.classify ?? okClassify(participants(s1));
    },
    place: async (_env, req) => {
      calls.place.push(req);
      return opts.place ?? placement([s1, plus(s1, 60), plus(s1, 120), plus(s1, 180)]);
    },
  });
  return calls;
}

function findBody(over: Record<string, unknown> = {}) {
  return { attendees: [FRED, JIM], durationMinutes: 30, window: futureWindow(), ...over };
}

async function auditRows(action: string) {
  return (await env.DB.prepare("SELECT subject, actor, action, table_name, source, created_at FROM audit_log WHERE action = ? ORDER BY created_at")
    .bind(action).all<{ subject: string | null; actor: string | null; action: string; table_name: string | null; source: string; created_at: string }>()).results;
}

async function seedFindRows(actor: string, n: number, agoMs: number, subject = actor) {
  for (let i = 0; i < n; i++) {
    await env.DB.prepare(
      "INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at) VALUES (?, ?, ?, 'meeting_find', NULL, 'api', ?)",
    ).bind(crypto.randomUUID(), subject, actor, iso(Date.now() - agoMs)).run();
  }
}

/** Mints a book token as a find would. */
async function mint(over: Partial<MeetingFindCapabilityClaims> = {}, subject = OWNER) {
  const w = futureWindow();
  const s1 = plus(w.start, 60);
  return signCapabilityWithEnv({
    purpose: "meeting-find",
    subject,
    attendees: [FRED, JIM],
    window: w,
    durationMinutes: 30,
    options: [{ start: s1, end: plus(s1, 30) }, { start: plus(s1, 60), end: plus(s1, 90) }],
    findId: "find-1",
    anchor: await identityAnchorTag(BASE, subject),
    ...over,
  } as never, BASE);
}

/** busyAtFind as a find would record it when Fred's free/busy covered all of
 *  mint()'s option 0 and nothing else. */
function fredBusyAtOption0(): Array<Record<string, [string, string][]>> {
  const s1 = plus(futureWindow().start, 60);
  return [{ [FRED]: [[s1, plus(s1, 30)]] }, {}];
}

function logLines(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    });
  }
  return lines;
}

let RW: Record<string, string>;

beforeEach(async () => {
  for (const t of ["oauth_tokens", "audit_log", "pending_actions", "bookings", "users", "identity_tokens", "delegations"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  RW = await seedBearer("mf-rw", OWNER);
  await upsertUser(env.DB, OWNER); // the confirm route needs an active account
});

afterEach(() => {
  __setMeetingFindDepsForTests(null);
  __setIdentityProviderForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── 1. Flag and scopes ──────────────────────────────────────────────────

describe("flag and scopes (test 1)", () => {
  it("flag off: 403 feature_disabled for both ops, before validation, and nothing runs", async () => {
    const calls = stub();
    const app = makeApp();
    for (const [path, body] of [["/meeting-find", findBody()], ["/meeting-find/book", { token: "x", optionIndex: 0, title: "T" }], ["/meeting-find", { junk: true }]] as const) {
      const res = await post(app, path, body, RW, OFF);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "feature_disabled" });
    }
    expect(calls.classify).toEqual([]);
    expect(await auditRows("meeting_find")).toEqual([]);
  });

  it("unset flag is off too", async () => {
    stub();
    const { MEETING_FIND_ENABLED: _drop, ...rest } = BASE;
    const res = await post(makeApp(), "/meeting-find", findBody(), RW, rest as Env);
    expect(res.status).toBe(403);
  });

  it("auth runs first: no bearer is 401 even with the flag off", async () => {
    stub();
    const res = await post(makeApp(), "/meeting-find", findBody(), {}, OFF);
    expect(res.status).toBe(401);
  });

  it("find needs scheduler:read; book needs scheduler:write", async () => {
    stub();
    const app = makeApp();
    const writeOnly = await seedBearer("mf-w", OWNER, "scheduler:write");
    const readOnly = await seedBearer("mf-r", OWNER, "scheduler:read");
    const f = await post(app, "/meeting-find", findBody(), writeOnly);
    expect(f.status).toBe(403);
    expect(await f.json()).toMatchObject({ error: "insufficient_scope", required: "scheduler:read" });
    const b = await post(app, "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, readOnly);
    expect(b.status).toBe(403);
    expect(await b.json()).toMatchObject({ error: "insufficient_scope", required: "scheduler:write" });
    expect((await post(app, "/meeting-find", findBody(), readOnly)).status).toBe(200);
  });
});

// ── 2. Validation ───────────────────────────────────────────────────────

describe("validation (test 2)", () => {
  const now = Date.now();
  const cases: Array<[string, { start: string; end: string }]> = [
    ["end before start", { start: iso(now + 3 * 86_400_000), end: iso(now + 2 * 86_400_000) }],
    ["end equal to start", { start: iso(now + 3 * 86_400_000), end: iso(now + 3 * 86_400_000) }],
    ["longer than 14 days", { start: iso(now + 86_400_000), end: iso(now + 86_400_000 + 14 * 86_400_000 + 60_000) }],
    ["wholly in the past", { start: iso(now - 3 * 86_400_000), end: iso(now - 86_400_000) }],
  ];
  for (const [name, window] of cases) {
    it(`400 invalid_window: ${name}; no row, no classify`, async () => {
      const calls = stub();
      const res = await post(makeApp(), "/meeting-find", findBody({ window }), RW);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_window" });
      expect(calls.classify).toEqual([]);
      expect(await auditRows("meeting_find")).toEqual([]);
    });
  }

  it("exactly 14 days is allowed; a window already started is searched from now", async () => {
    const calls = stub();
    const start = Date.now() - HOUR;
    const res = await post(makeApp(), "/meeting-find", findBody({ window: { start: iso(start), end: iso(start + 14 * 86_400_000) } }), RW);
    expect(res.status).toBe(200);
    const w = calls.place[0]!.window;
    expect(Date.parse(w.start)).toBeGreaterThan(start);
    expect(Date.parse(w.start)).toBeLessThanOrEqual(Date.now());
    expect(w.end).toBe(iso(start + 14 * 86_400_000));
  });

  it("400 too_many_attendees over 8; 8 is allowed", async () => {
    const calls = stub();
    const nine = Array.from({ length: 9 }, (_, i) => `p${i}@x.com`);
    const res = await post(makeApp(), "/meeting-find", findBody({ attendees: nine }), RW);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "too_many_attendees" });
    expect(calls.classify).toEqual([]);
    expect((await post(makeApp(), "/meeting-find", findBody({ attendees: nine.slice(0, 8) }), RW)).status).toBe(200);
  });

  it("other malformed bodies are 400 validation_failed", async () => {
    const calls = stub();
    const app = makeApp();
    for (const body of [
      findBody({ attendees: [] }),
      findBody({ attendees: ["not-an-address"] }),
      findBody({ durationMinutes: 20 }),
      findBody({ durationMinutes: 0 }),
      findBody({ maxOptions: 6 }),
      findBody({ maxOptions: 0 }),
      findBody({ window: { start: "tomorrow", end: "later" } }),
    ]) {
      const res = await post(app, "/meeting-find", body, RW);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("validation_failed");
    }
    expect(calls.classify).toEqual([]);
  });
});

// ── 3. Refusals and the hourly find limit ────────────────────────────────

describe("refusals (test 3)", () => {
  it("422 attendee_availability_unknown names the unreadable addresses", async () => {
    stub({ classify: { kind: "refuse", reason: "attendee_availability_unknown", unreadable: [JIM] } });
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "attendee_availability_unknown", unreadable: [JIM] });
  });

  it("422 no_common_slot when the core offers nothing", async () => {
    const calls = stub({ place: placement([]) });
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "no_common_slot" });
    expect(calls.place).toHaveLength(1);
  });

  it("429 rate_limited when the requester's attendee-call cap refuses (M6)", async () => {
    const calls = stub({ classify: { kind: "refuse", reason: "rate_limited" } });
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(calls.place).toEqual([]);
  });

  it("503 availability_read_failed with Retry-After on a transient free/busy failure", async () => {
    stub({ classify: { kind: "refuse", reason: "availability_read_failed" } });
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "availability_read_failed" });
  });

  it("a requester with no usable credential is 409 identity_credential_missing, not 500", async () => {
    __setMeetingFindDepsForTests({ classify: async () => { throw new IdentityCredentialMissingError(); } });
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "identity_credential_missing" });
  });

  it("each refusal past the gate still counted the find (one meeting_find row)", async () => {
    stub({ classify: { kind: "refuse", reason: "attendee_availability_unknown", unreadable: [JIM] } });
    await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(await auditRows("meeting_find")).toHaveLength(1);
  });
});

describe("MEETING_FIND_HOURLY_LIMIT over audit_log (test 3)", () => {
  it("unset -> 20: the 20th find in a rolling hour runs, the 21st is 429 and writes no row", async () => {
    const calls = stub();
    await seedFindRows(OWNER, 19, 10 * 60_000);
    await seedFindRows(OWNER, 30, 61 * 60_000); // older than an hour: not counted
    const app = makeApp();
    expect((await post(app, "/meeting-find", findBody(), RW)).status).toBe(200);
    const res = await post(app, "/meeting-find", findBody(), RW);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(calls.classify).toHaveLength(1);
    expect((await auditRows("meeting_find")).length).toBe(19 + 30 + 1);
  });

  it('"abc" -> 20', async () => {
    stub();
    await seedFindRows(OWNER, 20, 60_000);
    const res = await post(makeApp(), "/meeting-find", findBody(), RW, { ...BASE, MEETING_FIND_HOURLY_LIMIT: "abc" });
    expect(res.status).toBe(429);
  });

  it('"0" refuses every find (a kill switch, not unlimited)', async () => {
    const calls = stub();
    const res = await post(makeApp(), "/meeting-find", findBody(), RW, { ...BASE, MEETING_FIND_HOURLY_LIMIT: "0" });
    expect(res.status).toBe(429);
    expect(calls.classify).toEqual([]);
    expect(await auditRows("meeting_find")).toEqual([]);
  });

  it("finds a delegate ran for this owner don't count against the owner's own (the key is the actor)", async () => {
    stub();
    await seedFindRows("asst@example.test", 20, 60_000, OWNER);
    expect((await post(makeApp(), "/meeting-find", findBody(), RW)).status).toBe(200);
  });

  it("a positive value is the limit, counted per actor", async () => {
    stub();
    await seedFindRows(OWNER, 2, 60_000);
    await seedFindRows("someone-else@example.test", 5, 60_000);
    const e = { ...BASE, MEETING_FIND_HOURLY_LIMIT: "3" };
    expect((await post(makeApp(), "/meeting-find", findBody(), RW, e)).status).toBe(200);
    expect((await post(makeApp(), "/meeting-find", findBody(), RW, e)).status).toBe(429);
  });
});

// ── 4. The response (D8) and the token ───────────────────────────────────

describe("the D8 response and the token (test 4)", () => {
  it("options carry per-attendee kind, certified, limited, reason and the numbers; no titles, no deltas", async () => {
    stub();
    const res = await post(makeApp(), "/meeting-find", findBody(), RW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Object.keys(body).sort()).toEqual(["certified", "degraded", "limited", "options", "policy", "token"]);
    expect(body.policy).toBe("normalised_sum");
    expect(body.certified).toBe(false);
    expect(body.limited).toEqual([FRED]);
    expect(body.degraded).toEqual([]);
    expect(body.options).toHaveLength(3); // maxOptions default 3
    const [first] = body.options;
    expect(Object.keys(first).sort()).toEqual(["attendees", "drops", "end", "start", "total"]);
    expect(first.attendees).toEqual([
      { email: OWNER, kind: "optical", role: "requester", certified: true, limited: false, source: "exact", fit: 10, churn: 0, drop: 0, moved: 0, dropped: 0, normalised: 0.1, drops: 0 },
      { email: FRED, kind: "optical", role: "attendee", certified: false, limited: true, source: "estimate", fit: 5, churn: 50, drop: 0, moved: 1, dropped: 0, normalised: 0.4, drops: 0 },
      { email: JIM, kind: "calendar_only", reason: "not_member" },
    ]);
  });

  it("maxOptions caps the options; the token offers exactly those slots", async () => {
    stub();
    const res = await post(makeApp(), "/meeting-find", findBody({ maxOptions: 2 }), RW);
    const body = (await res.json()) as any;
    expect(body.options).toHaveLength(2);
    const claims = await verifyMeetingFindCapabilityWithEnv(body.token, BASE);
    expect(claims?.options).toEqual(body.options.map((o: any) => ({ start: o.start, end: o.end })));
  });

  it("the token: requester, normalised attendees (never the requester), window, duration, find id, anchor, busy-at-find", async () => {
    const w = futureWindow();
    const s1 = plus(w.start, 60);
    stub({
      classify: okClassify([
        requester(),
        {
          email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: false,
          busy: [{ start: plus(s1, -30), end: plus(s1, 15) }, { start: plus(s1, 20), end: plus(s1, 70) }],
        },
        { email: JIM, kind: "calendar_only", reason: "not_member", busy: [{ start: plus(s1, 30), end: plus(s1, 60) }] },
      ]),
      place: placement([s1, plus(s1, 60)]),
    });
    const res = await post(makeApp(), "/meeting-find", findBody({ attendees: ["Jim@X.com ", FRED, OWNER, "fred@x.com"], window: w }), RW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const claims = (await verifyMeetingFindCapabilityWithEnv(body.token, BASE))!;
    expect(claims).toMatchObject({
      purpose: "meeting-find",
      subject: OWNER,
      attendees: [FRED, JIM],
      window: w,
      durationMinutes: 30,
      options: [{ start: s1, end: plus(s1, 30) }, { start: plus(s1, 60), end: plus(s1, 90) }],
      // Per option and attendee, the busy the find saw, clipped to the option
      // (Jim's busy only touches option 0's end and option 1's start: absent).
      busyAtFind: [
        { [FRED]: [[s1, plus(s1, 15)], [plus(s1, 20), plus(s1, 30)]] },
        { [FRED]: [[plus(s1, 60), plus(s1, 70)]] },
      ],
    });
    expect(claims.findId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await meetingFindAnchorHolds(BASE, claims)).toBe(true);
    expect(Date.now() / 1000 + 900 - claims.exp).toBeLessThan(5);
  });

  // Review of code-review 1: Graph returns free/busy in unmerged pieces, so
  // the token stores each attendee's find-time busy merged (book merges
  // anyway), and a worst-case find (5 options, 8 attendees) still mints.
  it("busyAtFind stores each attendee's busy merged; a large find mints a token that round-trips", async () => {
    const w = futureWindow();
    const s1 = plus(w.start, 60);
    const starts = [0, 1, 2, 3, 4].map((i) => plus(s1, i * 60));
    const people = Array.from({ length: 8 }, (_, i) => `p${i}@x.com`);
    // 40 pieces each: adjacent 15-minute blocks, each overlapped by a 5-minute sliver.
    const pieces = (offset: number) => Array.from({ length: 40 }, (_, k) => [
      { start: plus(s1, offset + k * 15), end: plus(s1, offset + (k + 1) * 15) },
      { start: plus(s1, offset + k * 15 + 5), end: plus(s1, offset + k * 15 + 10) },
    ]).flat();
    stub({
      classify: okClassify([
        requester(),
        ...people.map((email, i): Participant => (
          i % 2 === 0
            ? { email, kind: "optical", role: "attendee", subject: email, limited: false, busy: pieces(-30) }
            : { email, kind: "calendar_only", reason: "not_member", busy: pieces(-30) })),
      ]),
      place: placement(starts),
    });
    const res = await post(makeApp(), "/meeting-find", findBody({ attendees: people, window: w, maxOptions: 5 }), RW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const claims = (await verifyMeetingFindCapabilityWithEnv(body.token, BASE))!;
    expect(claims.busyAtFind).toHaveLength(5);
    claims.busyAtFind!.forEach((perOption, i) => {
      for (const p of people) expect(perOption[p]).toEqual([[starts[i], plus(starts[i]!, 30)]]);
    });
  });

  it("degraded merges the gate's and the core's credential_unavailable attendees", async () => {
    const w = futureWindow();
    const s1 = plus(w.start, 60);
    stub({
      classify: { ...(okClassify(participants(s1)) as Extract<ClassifyResult, { kind: "ok" }>), degraded: [{ email: "amy@x.com", reason: "credential_unavailable" }] },
      place: placement([s1], { degraded: [{ email: FRED, reason: "credential_unavailable" }] }),
    });
    const body = (await (await post(makeApp(), "/meeting-find", findBody(), RW)).json()) as any;
    expect(body.degraded).toEqual([
      { email: "amy@x.com", reason: "credential_unavailable" },
      { email: FRED, reason: "credential_unavailable" },
    ]);
  });

  it("wires config into the gate and the core", async () => {
    const calls = stub();
    const e = {
      ...BASE, MEETING_FIND_SHORTLIST: "6", MEETING_FIND_MIN_NOTICE_MINUTES: "30", MEETING_FIND_WALL_BUDGET_S: "5",
      MEETING_FIND_PASS_TIME_LIMIT_MS: "250", MEETING_FIND_ATTENDEE_HOURLY_CALLS: "7", MEETING_FIND_REQUESTER_HOURLY_CALLS: "9",
    };
    const body = findBody({ durationMinutes: 45 });
    expect((await post(makeApp(), "/meeting-find", body, RW, e)).status).toBe(200);
    expect(calls.classify[0]).toMatchObject({
      requester: { subject: OWNER, actor: OWNER },
      attendees: [FRED, JIM],
      limits: { attendeeHourlyCalls: 7, requesterHourlyCalls: 9 },
    });
    const req = calls.place[0]!;
    expect(req).toMatchObject({
      subject: { kind: "new" },
      durationMinutes: 45,
      shortlist: 6,
      minNoticeMinutes: 30,
      budget: { wallMs: 5000, nodesPerPass: 2000, perPassWallMs: 250 },
    });
    expect(req.policy).toBe(normalisedSum);
    expect(typeof req.leafRunner).toBe("function");
    expect(req.participants.map((x) => [x.email, x.kind])).toEqual([[OWNER, "optical"], [FRED, "optical"], [JIM, "calendar_only"]]);
  });

  it("records each Optical attendee's provider calls as meeting_find_attendee_read rows (actor = caller)", async () => {
    const calls = stub();
    __setMeetingFindDepsForTests({
      classify: async () => okClassify(participants(plus(futureWindow().start, 60))),
      place: async (_e, req) => {
        calls.place.push(req);
        await req.recordAttendeeRead?.(FRED, 3);
        return placement([plus(futureWindow().start, 60)]);
      },
    });
    expect((await post(makeApp(), "/meeting-find", findBody(), RW)).status).toBe(200);
    const rows = await auditRows(MEETING_FIND_ATTENDEE_READ);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.subject === FRED && r.actor === OWNER && r.source === "api")).toBe(true);
  });

  it("one meeting_find row, written before the core runs; the log line carries counts only", async () => {
    let rowsWhenPlacing = -1;
    __setMeetingFindDepsForTests({
      classify: async () => okClassify(participants(plus(futureWindow().start, 60))),
      place: async () => {
        rowsWhenPlacing = (await auditRows("meeting_find")).length;
        return placement([plus(futureWindow().start, 60)], { waves: 2, shared: 1 });
      },
    });
    const lines = logLines();
    expect((await post(makeApp(), "/meeting-find", findBody(), RW)).status).toBe(200);
    expect(rowsWhenPlacing).toBe(1);
    expect(await auditRows("meeting_find")).toEqual([
      expect.objectContaining({ subject: OWNER, actor: OWNER, action: "meeting_find", table_name: null, source: "api" }),
    ]);
    const line = lines.find((l) => l.includes("\"msg\":\"meeting_find\""));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ msg: "meeting_find", attendees: 2, optical: 2, options: 1, certified: false, waves: 2, shared: 1 });
    expect(lines.join("\n")).not.toContain(FRED);
    expect(lines.join("\n")).not.toContain(JIM);
  });
});

// D8: no task or event title ever leaves the find. The real core on fixture
// weeks whose tasks and calendar events all carry titles.
describe("the response carries no titles (D8, end to end)", () => {
  it("string-scans the JSON for every fixture title", async () => {
    const TITLES = ["Secret deep work", "Private dentist", "Board offsite prep", "Fred's private standup"];
    const weekFred = problem({
      tasks: [task({ id: "deep-task-secret", context: "deep", priority: 60, title: TITLES[0] })],
      external: [external("event-one-secret", "2026-05-20T13:00:00", 30, TITLES[1])],
    });
    const weekVictor = problem({
      tasks: [
        task({
          id: "prep-task-secret", context: "deep", priority: 70, title: TITLES[2],
          chunks: [{ chunk_id: "prep-task-secret#0", duration_minutes: 30 }],
          previous_placement: [{ chunk_id: "prep-task-secret#0", start: "2026-05-20T14:00:00" }],
        } as never),
      ],
      external: [external("event-two-secret", "2026-05-20T15:30:00", 30, TITLES[3])],
    });
    const VERA = "vera@x.com";
    __setMeetingFindDepsForTests({
      now: () => NOW_MS,
      classify: async () => okClassify([
        requester(FRED),
        { email: VERA, kind: "optical", role: "attendee", subject: VERA, limited: false, busy: [] },
        { email: JIM, kind: "calendar_only", reason: "not_member", busy: [] },
      ]),
      place: (e, req) => placeMeeting(e, {
        ...req,
        prepared: new Map([[FRED, [preparedOf(weekFred)]], [VERA, [preparedOf(weekVictor)]]]),
      }, { now: () => NOW_MS }),
    });
    const fredBearer = await seedBearer("mf-fred", FRED);
    const window = { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T17:00:00") };
    const res = await post(makeApp(), "/meeting-find", { attendees: [VERA, JIM], durationMinutes: 30, window, maxOptions: 5 }, fredBearer);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.options.length).toBeGreaterThan(0);
    for (const t of [...TITLES, "deep-task-secret", "prep-task-secret", "event-one-secret", "event-two-secret"]) expect(text).not.toContain(t);
  });
});

// ── 5. Book ─────────────────────────────────────────────────────────────

describe("book (test 5)", () => {
  function slotOf(claims: MeetingFindCapabilityClaims, i: number) {
    return claims.options[i]!;
  }

  it("re-reads free/busy for the slot, creates the event stamped optical_find, returns {eventId}, writes no bookings row", async () => {
    const token = await mint({ busyAtFind: fredBusyAtOption0() });
    const claims = (await verifyMeetingFindCapabilityWithEnv(token, BASE))!;
    const s = slotOf(claims, 0);
    // Fred's movable chunk is still there (the find saw it): not a conflict.
    const cal = new MockCalendarProvider({ freeBusy: { [FRED]: { busy: [s] }, [JIM]: { busy: [{ start: s.end, end: plus(s.end, 30) }] } } });
    const queried = vi.spyOn(cal, "queryFreeBusy");
    const lines = logLines();
    const res = await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "Quarterly sync", location: "Room 4", addMeet: true }, RW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { eventId: string };
    expect(body).toEqual({ eventId: expect.any(String) });
    expect(queried).toHaveBeenCalledWith([FRED, JIM], s);
    const created = cal.getCreated();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      summary: "Quarterly sync",
      location: "Room 4",
      start: s.start,
      end: s.end,
      attendees: [{ email: FRED }, { email: JIM }],
    });
    expect(created[0]!.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
    expect(cal.createOptions[0]).toMatchObject({ notifyAttendees: true, addMeet: true });
    expect(cal.createOptions[0]!.conferenceRequestId).toEqual(expect.any(String));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings").first<{ n: number }>())!.n).toBe(0);
    expect(await auditRows("meeting_find_book")).toEqual([
      expect.objectContaining({ subject: OWNER, actor: OWNER, table_name: null, source: "api" }),
    ]);
    const line = lines.find((l) => l.includes("\"msg\":\"meeting_find_booked\""));
    expect(JSON.parse(line!)).toEqual({ msg: "meeting_find_booked", findId: "find-1", eventId: body.eventId, attendees: 2 });
    expect(lines.join("\n")).not.toContain("Quarterly sync");
    expect(lines.join("\n")).not.toContain(FRED);
  });

  it("addMeet defaults to false; location is optional", async () => {
    const cal = new MockCalendarProvider();
    const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint(), optionIndex: 1, title: "Sync" }, RW);
    expect(res.status).toBe(200);
    expect(cal.createOptions[0]).toMatchObject({ notifyAttendees: true, addMeet: false });
    expect(cal.getCreated()[0]!.location).toBeUndefined();
  });

  it("409 slot_unavailable on a new conflict (busy now that was not busy at find time); nothing is created", async () => {
    const token = await mint({ busyAtFind: fredBusyAtOption0() });
    const s = slotOf((await verifyMeetingFindCapabilityWithEnv(token, BASE))!, 0);
    const cases: Array<Record<string, FreeBusyResult>> = [
      { [JIM]: { busy: [{ start: plus(s.start, 15), end: plus(s.end, 15) }] } },
      { [FRED]: { busy: [] }, [JIM]: { busy: [{ start: plus(s.start, -15), end: plus(s.start, 1) }] } },
    ];
    for (const fb of cases) {
      const cal = new MockCalendarProvider({ freeBusy: fb });
      const res = await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "slot_unavailable" });
      expect(cal.getCreated()).toEqual([]);
    }
    expect(await auditRows("meeting_find_book")).toEqual([]);
  });

  it("busy on option 1 is new for Fred even though he was busy at option 0", async () => {
    const token = await mint({ busyAtFind: fredBusyAtOption0() });
    const s = slotOf((await verifyMeetingFindCapabilityWithEnv(token, BASE))!, 1);
    const cal = new MockCalendarProvider({ freeBusy: { [FRED]: { busy: [s] } } });
    expect((await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 1, title: "T" }, RW)).status).toBe(409);
  });

  it("an attendee unreadable at book time is 409 slot_unavailable naming them", async () => {
    const cal = new MockCalendarProvider({ freeBusy: { [JIM]: { error: "notFound" } } });
    const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, RW);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "slot_unavailable", unreadable: [JIM] });
    expect(cal.getCreated()).toEqual([]);
  });

  it("a slot that has started is 409 slot_unavailable", async () => {
    const start = iso(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
    const token = await mint({ options: [{ start, end: plus(start, 30) }] });
    const cal = new MockCalendarProvider();
    expect((await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW)).status).toBe(409);
    expect(cal.getCreated()).toEqual([]);
  });

  it("token refusals: garbage, another requester's, a rebound identity -> invalid_token; a bad index -> 400 invalid_option", async () => {
    const cal = new MockCalendarProvider();
    const app = makeApp(cal);
    const bad = await post(app, "/meeting-find/book", { token: "not.a-token", optionIndex: 0, title: "T" }, RW);
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: "invalid_token" });
    const theirs = await post(app, "/meeting-find/book", { token: await mint({}, "someone@example.test"), optionIndex: 0, title: "T" }, RW);
    expect(theirs.status).toBe(403);
    expect(await theirs.json()).toEqual({ error: "invalid_token" });
    const rebound = await post(app, "/meeting-find/book", { token: await mint({ anchor: "stale-anchor" }), optionIndex: 0, title: "T" }, RW);
    expect(rebound.status).toBe(401);
    const idx = await post(app, "/meeting-find/book", { token: await mint(), optionIndex: 2, title: "T" }, RW);
    expect(idx.status).toBe(400);
    expect(await idx.json()).toEqual({ error: "invalid_option" });
    expect(cal.getCreated()).toEqual([]);
  });

  it("an expired token (15 minutes) is 401 invalid_token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const token = await mint();
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    const res = await post(makeApp(), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW);
    expect(res.status).toBe(401);
  });

  it("malformed bodies are 400 validation_failed", async () => {
    const app = makeApp();
    for (const body of [{ optionIndex: 0, title: "T" }, { token: "x", optionIndex: -1, title: "T" }, { token: "x", optionIndex: 0, title: "" }, { token: "x", optionIndex: 0 }]) {
      const res = await post(app, "/meeting-find/book", body, RW);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  // Fix list 1: a retry within the token's 15 minutes must not create a
  // second event (and re-invite everyone).
  it("is idempotent: booking the same option again returns the first event, creating nothing", async () => {
    const token = await mint();
    const cal = new MockCalendarProvider();
    const app = makeApp(cal);
    const first = await post(app, "/meeting-find/book", { token, optionIndex: 0, title: "Sync" }, RW);
    expect(first.status).toBe(200);
    const { eventId } = (await first.json()) as { eventId: string };
    const fetched = vi.spyOn(cal, "fetchEventsInWindow");
    const again = await post(app, "/meeting-find/book", { token, optionIndex: 0, title: "Sync" }, RW);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ eventId });
    expect(cal.getCreated()).toHaveLength(1);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0]![2]).toEqual({ syncToken: false });
    expect(await auditRows("meeting_find_book")).toHaveLength(1);
  });

  it("is idempotent across options: once one option is booked, another is 409 already_booked", async () => {
    const token = await mint();
    const cal = new MockCalendarProvider();
    const app = makeApp(cal);
    expect((await post(app, "/meeting-find/book", { token, optionIndex: 0, title: "Sync" }, RW)).status).toBe(200);
    const other = await post(app, "/meeting-find/book", { token, optionIndex: 1, title: "Sync" }, RW);
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "already_booked" });
    expect(cal.getCreated()).toHaveLength(1);
  });

  it("an event from a different find doesn't count as this find's booking", async () => {
    const cal = new MockCalendarProvider();
    const app = makeApp(cal);
    expect((await post(app, "/meeting-find/book", { token: await mint({ findId: "find-other" }), optionIndex: 0, title: "A" }, RW)).status).toBe(200);
    expect((await post(app, "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "B" }, RW)).status).toBe(200);
    expect(cal.getCreated()).toHaveLength(2);
  });

  // Fix list 3: error mapping.
  it("a transient free/busy failure at book time is 503 availability_read_failed with Retry-After", async () => {
    const cal = new MockCalendarProvider({ freeBusy: { [JIM]: { error: "rateLimitExceeded", retryable: true } } });
    const lines = logLines();
    const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, RW);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "availability_read_failed" });
    expect(cal.getCreated()).toEqual([]);
    // As find logs it: the count of throttled or failing attendees, no addresses.
    expect(lines.filter((l) => l.startsWith("meeting_find_freebusy_unavailable"))).toEqual([
      'meeting_find_freebusy_unavailable {"attendees":1}',
    ]);
    expect(lines.join("\n")).not.toContain(JIM);
  });

  it("a requester with no usable credential is 409 identity_credential_missing, not 500", async () => {
    const cal = new MockCalendarProvider();
    vi.spyOn(cal, "queryFreeBusy").mockRejectedValue(new IdentityCredentialMissingError());
    const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, RW);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "identity_credential_missing" });
    expect(cal.getCreated()).toEqual([]);
  });

  // Code-review 1: book re-checks busy per interval, not per attendee. A hard
  // meeting that lands over an attendee's movable chunk after the find is a
  // conflict, even though that attendee was already (partly) busy there.
  it("409 slot_unavailable when an attendee busy for part of the slot at find time is now busy for more of it", async () => {
    const w = futureWindow();
    const s = { start: plus(w.start, 60), end: plus(w.start, 120) };
    const token = await mint({
      options: [s],
      busyAtFind: [{ [FRED]: [[s.start, plus(s.start, 30)]] }],
    } as never);
    const cal = new MockCalendarProvider({ freeBusy: { [FRED]: { busy: [s] }, [JIM]: { busy: [] } } });
    const res = await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "slot_unavailable" });
    expect(cal.getCreated()).toEqual([]);
    expect(await auditRows("meeting_find_book")).toEqual([]);
  });

  it("unchanged busy is not a conflict: the same interval, or the find's adjacent blocks now merged into one", async () => {
    const w = futureWindow();
    const s = { start: plus(w.start, 60), end: plus(w.start, 120) };
    const token = await mint({
      options: [s],
      busyAtFind: [{ [FRED]: [[s.start, plus(s.start, 30)], [plus(s.start, 30), plus(s.start, 45)]], [JIM]: [[plus(s.start, 45), s.end]] }],
    } as never);
    const cases: Array<Record<string, FreeBusyResult>> = [
      // As the find saw it.
      { [FRED]: { busy: [{ start: s.start, end: plus(s.start, 30) }, { start: plus(s.start, 30), end: plus(s.start, 45) }] }, [JIM]: { busy: [{ start: plus(s.start, 45), end: s.end }] } },
      // Free/busy merged Fred's adjacent blocks, and both reads extend past the slot.
      { [FRED]: { busy: [{ start: plus(s.start, -30), end: plus(s.start, 45) }] }, [JIM]: { busy: [{ start: plus(s.start, 45), end: plus(s.end, 60) }] } },
      // Some of it has cleared since.
      { [FRED]: { busy: [{ start: plus(s.start, 15), end: plus(s.start, 30) }] }, [JIM]: { busy: [] } },
    ];
    for (const fb of cases) {
      const cal = new MockCalendarProvider({ freeBusy: fb });
      const res = await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW);
      expect(res.status, JSON.stringify(fb)).toBe(200);
      expect(cal.getCreated()).toHaveLength(1);
    }
  });

  it("a gap between the find's intervals that is busy now is a conflict (coverage, not overlap)", async () => {
    const w = futureWindow();
    const s = { start: plus(w.start, 60), end: plus(w.start, 120) };
    const token = await mint({
      options: [s],
      busyAtFind: [{ [FRED]: [[s.start, plus(s.start, 15)], [plus(s.start, 30), plus(s.start, 45)]] }],
    } as never);
    const cal = new MockCalendarProvider({ freeBusy: { [FRED]: { busy: [{ start: s.start, end: plus(s.start, 45) }] } } });
    expect((await post(makeApp(cal), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW)).status).toBe(409);
    expect(cal.getCreated()).toEqual([]);
  });

  it("a malformed or old-shape busyAtFind entry knows nothing: any busy fails closed, free still books", async () => {
    const w = futureWindow();
    const s = { start: plus(w.start, 60), end: plus(w.start, 90) };
    const shapes: unknown[] = [
      [[FRED]], // the old per-attendee shape
      [{ [FRED]: "nope" }],
      [{ [FRED]: [[s.start]] }],
      [{ [FRED]: [[s.start, "not-a-date"]] }],
      [{ [FRED]: [[s.end, s.start]] }],
      [null],
      "junk",
    ];
    for (const busyAtFind of shapes) {
      const token = await mint({ options: [s], busyAtFind } as never);
      const busy = new MockCalendarProvider({ freeBusy: { [FRED]: { busy: [s] } } });
      const res = await post(makeApp(busy), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW);
      expect(res.status, JSON.stringify(busyAtFind)).toBe(409);
      expect(busy.getCreated()).toEqual([]);
      const free = new MockCalendarProvider();
      expect((await post(makeApp(free), "/meeting-find/book", { token, optionIndex: 0, title: "T" }, RW)).status, JSON.stringify(busyAtFind)).toBe(200);
    }
  });

  // Code-review 8: a thrown free/busy re-read is the documented 503.
  it("a free/busy re-read that throws (network) is 503 availability_read_failed with Retry-After; nothing created, no audit row", async () => {
    const lines = logLines();
    for (const err of [new TypeError("fetch failed"), new Error(IDENTITY_CHANGED_DURING_REFRESH)]) {
      const cal = new MockCalendarProvider();
      vi.spyOn(cal, "queryFreeBusy").mockRejectedValue(err);
      const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, RW);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(await res.json()).toEqual({ error: "availability_read_failed" });
      expect(cal.getCreated()).toEqual([]);
    }
    expect(await auditRows("meeting_find_book")).toEqual([]);
    // Counts only, never addresses.
    // Counts and the error's name, never addresses or the message.
    expect(lines.filter((l) => l.startsWith("meeting_find_freebusy_unavailable"))).toEqual([
      'meeting_find_freebusy_unavailable {"attendees":2,"error":"TypeError"}',
      'meeting_find_freebusy_unavailable {"attendees":2,"error":"Error"}',
    ]);
    expect(lines.join("\n")).not.toContain(FRED);
    expect(lines.join("\n")).not.toContain("fetch failed");
    expect(lines.join("\n")).not.toContain(IDENTITY_CHANGED_DURING_REFRESH);
  });

  it("find then book, end to end through the handler", async () => {
    stub();
    const cal = new MockCalendarProvider();
    const app = makeApp(cal);
    const found = (await (await post(app, "/meeting-find", findBody(), RW)).json()) as any;
    const res = await post(app, "/meeting-find/book", { token: found.token, optionIndex: 1, title: "Sync" }, RW);
    expect(res.status).toBe(200);
    expect(cal.getCreated()[0]).toMatchObject({ start: found.options[1].start, end: found.options[1].end });
  });
});

// ── 6. Agent-confirm ─────────────────────────────────────────────────────

describe("agent-confirm (test 6)", () => {
  function linkFrom(notify: MockNotificationProvider) {
    const mail = notify.sentPollEmails.at(-1);
    if (!mail) throw new Error("no confirm mail");
    const m = /https:\/\/scheduler\.example\.com\/confirm\/([0-9a-f-]+)\?t=([^\s"<]+)/.exec(mail.text);
    if (!m) throw new Error("no confirm link in mail");
    return { id: m[1]!, t: decodeURIComponent(m[2]!), to: mail.to };
  }
  const confirm = (app: App, l: { id: string; t: string }) => app.request(`/confirm/${l.id}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(l.t)}`,
  }, GATED);

  it("bookMeetingTime is a registered confirmable op, wired in through confirm/ops.ts", () => {
    expect(getConfirmableOp("bookMeetingTime")).toBeDefined();
    // The confirm route sees only the ops confirm/ops.ts imports.
    const ops = Object.values(import.meta.glob("../../src/confirm/ops.ts", { query: "?raw", import: "default", eager: true }))[0] as string;
    expect(ops).toMatch(/^import "\.\.\/handlers\/meeting-find";$/m);
  });

  it("a gated client's book is 202 awaiting_confirmation; nothing is read or created until the confirm replays it", async () => {
    const agent = await seedBearer("mf-agent", OWNER, "scheduler:read scheduler:write", AGENT);
    const cal = new MockCalendarProvider();
    const queried = vi.spyOn(cal, "queryFreeBusy");
    const notify = new MockNotificationProvider();
    const app = makeApp(cal, notify);
    const res = await post(app, "/meeting-find/book", { token: await mint(), optionIndex: 0, title: '<script>alert("x")</script>' }, agent, GATED);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: "awaiting_confirmation" });
    expect(cal.getCreated()).toEqual([]);
    expect(queried).not.toHaveBeenCalled();
    const l = linkFrom(notify);
    expect(l.to).toBe(OWNER);
    const page = await app.request(`/confirm/${l.id}?t=${encodeURIComponent(l.t)}`, { method: "GET" }, GATED);
    const html = await page.text();
    expect(html).toContain(FRED);
    expect(html).toContain(JIM);
    expect(html).not.toContain('<script>alert("x")');

    const done = await confirm(app, l);
    expect(done.status).toBe(200);
    expect(cal.getCreated()).toHaveLength(1);
    expect(cal.getCreated()[0]!.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
    expect(queried).toHaveBeenCalledTimes(1);
    expect(await auditRows("meeting_find_book")).toHaveLength(1);
  });

  it("an invalid token is refused before deferring (no pending action, no mail)", async () => {
    const agent = await seedBearer("mf-agent", OWNER, "scheduler:read scheduler:write", AGENT);
    const notify = new MockNotificationProvider();
    const res = await post(makeApp(new MockCalendarProvider(), notify), "/meeting-find/book", { token: "junk", optionIndex: 0, title: "T" }, agent, GATED);
    expect(res.status).toBe(401);
    expect(notify.sentPollEmails).toEqual([]);
  });

  it("find is not gated: an agent client's find answers 200", async () => {
    stub();
    const agent = await seedBearer("mf-agent", OWNER, "scheduler:read scheduler:write", AGENT);
    expect((await post(makeApp(), "/meeting-find", findBody(), agent, GATED)).status).toBe(200);
  });

  it("a confirm clicked after the token's 15 minutes fails closed: nothing booked, a clear message", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const agent = await seedBearer("mf-agent", OWNER, "scheduler:read scheduler:write", AGENT);
    const cal = new MockCalendarProvider();
    const notify = new MockNotificationProvider();
    const app = makeApp(cal, notify);
    expect((await post(app, "/meeting-find/book", { token: await mint(), optionIndex: 0, title: "T" }, agent, GATED)).status).toBe(202);
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    const res = await confirm(app, linkFrom(notify));
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/expired|find a time again/i);
    expect(cal.getCreated()).toEqual([]);
  });

  it("the replay re-verifies the slot: a new conflict is refused", async () => {
    const agent = await seedBearer("mf-agent", OWNER, "scheduler:read scheduler:write", AGENT);
    const token = await mint();
    const s = (await verifyMeetingFindCapabilityWithEnv(token, BASE))!.options[0]!;
    const cal = new MockCalendarProvider({ freeBusy: { [JIM]: { busy: [s] } } });
    const notify = new MockNotificationProvider();
    const app = makeApp(cal, notify);
    expect((await post(app, "/meeting-find/book", { token, optionIndex: 0, title: "T" }, agent, GATED)).status).toBe(202);
    const res = await confirm(app, linkFrom(notify));
    expect(res.status).toBe(409);
    expect(cal.getCreated()).toEqual([]);
  });

  it("the replay maps a missing credential and a transient free/busy failure to clear refusals", async () => {
    const def = getConfirmableOp("bookMeetingTime")!;
    const missing = new MockCalendarProvider();
    vi.spyOn(missing, "queryFreeBusy").mockRejectedValue(new IdentityCredentialMissingError());
    expect(await def.replay(GATED, OWNER, { token: await mint(), optionIndex: 0, title: "T" }, { actionId: "a", calendarProvider: missing }))
      .toMatchObject({ ok: false, reason: "identity_credential_missing" });
    const flaky = new MockCalendarProvider({ freeBusy: { [FRED]: { error: "backendError", retryable: true } } });
    expect(await def.replay(GATED, OWNER, { token: await mint(), optionIndex: 0, title: "T" }, { actionId: "a", calendarProvider: flaky }))
      .toMatchObject({ ok: false, reason: "availability_read_failed" });
    const offline = new MockCalendarProvider();
    vi.spyOn(offline, "queryFreeBusy").mockRejectedValue(new TypeError("fetch failed"));
    expect(await def.replay(GATED, OWNER, { token: await mint(), optionIndex: 0, title: "T" }, { actionId: "a", calendarProvider: offline }))
      .toMatchObject({ ok: false, reason: "availability_read_failed", message: expect.stringMatching(/try again/) });
    expect(offline.getCreated()).toEqual([]);
  });

  it("the replay re-checks the flag", async () => {
    const def = getConfirmableOp("bookMeetingTime")!;
    const out = await def.replay({ ...GATED, MEETING_FIND_ENABLED: "false" }, OWNER, { token: await mint(), optionIndex: 0, title: "T" }, { actionId: "a" });
    expect(out).toMatchObject({ ok: false, reason: "feature_disabled" });
  });
});

// ── 7. Act-as ───────────────────────────────────────────────────────────

describe("act-as (test 7)", () => {
  const P = "exec@org.test";
  const D = "asst@org.test";
  const H = "Optical-On-Behalf-Of";
  const ACT: Env = { ...BASE, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST };
  const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
  const idp: IdentityProvider = {
    scopes: [],
    authorizeUrl: () => "",
    exchangeCode: async () => { throw new Error("unused"); },
    fetchIdentity: async () => { throw new Error("unused"); },
    refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
    revokeGrant: async () => {},
  };

  async function seedActAs() {
    await upsertUser(env.DB, D);
    await storeIdentityTokens(env as Env, D, { refreshToken: `r-${D}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", `sub-${D}`);
    await dropCachedAccessToken(env as Env, D);
    await upsertUser(env.DB, P);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    __setIdentityProviderForTests(idp);
    return { ...(await seedBearer("mf-d", D)), [H]: P };
  }

  it("find: the owner is the requester, the delegate the actor of every row; acted_for is audited once", async () => {
    const headers = await seedActAs();
    const w = futureWindow();
    const calls: ClassifyRequest[] = [];
    __setMeetingFindDepsForTests({
      classify: async (_e, req) => {
        calls.push(req);
        return okClassify([requester(P), { email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: false, busy: [] }]);
      },
      place: async (_e, req) => {
        await req.recordAttendeeRead?.(FRED, 2);
        return placement([plus(w.start, 60)]);
      },
    });
    const res = await post(makeApp(), "/meeting-find", findBody({ attendees: [FRED], window: w }), headers, ACT);
    expect(res.status).toBe(200);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(calls[0]!.requester).toEqual({ subject: P, actor: D });
    expect(await auditRows("meeting_find")).toEqual([expect.objectContaining({ subject: P, actor: D })]);
    const reads = await auditRows(MEETING_FIND_ATTENDEE_READ);
    expect(reads).toHaveLength(2);
    expect(reads.every((r) => r.subject === FRED && r.actor === D)).toBe(true);
    expect(await auditRows("acted_for")).toEqual([expect.objectContaining({ subject: P, actor: D, table_name: "findMeetingTime" })]);
    const claims = await verifyMeetingFindCapabilityWithEnv(((await res.json()) as any).token, ACT);
    expect(claims?.subject).toBe(P);
  });

  it("the find limit counts on the actor (the delegate)", async () => {
    const headers = await seedActAs();
    stub();
    await seedFindRows(D, 20, 60_000, P);
    expect((await post(makeApp(), "/meeting-find", findBody(), headers, ACT)).status).toBe(429);
  });

  it("book: on the owner's calendar, audited meeting_find_book with the delegate as actor", async () => {
    const headers = await seedActAs();
    const cal = new MockCalendarProvider();
    const res = await post(makeApp(cal), "/meeting-find/book", { token: await mint({}, P), optionIndex: 0, title: "T" }, headers, ACT);
    expect(res.status).toBe(200);
    expect(cal.getCreated()).toHaveLength(1);
    expect(await auditRows("meeting_find_book")).toEqual([expect.objectContaining({ subject: P, actor: D })]);
    expect(await auditRows("acted_for")).toEqual([expect.objectContaining({ subject: P, actor: D, table_name: "bookMeetingTime" })]);
  });

  it("book: the delegate can't redeem a token minted for themselves while acting for the owner", async () => {
    const headers = await seedActAs();
    const res = await post(makeApp(), "/meeting-find/book", { token: await mint({}, D), optionIndex: 0, title: "T" }, headers, ACT);
    expect(res.status).toBe(403);
  });
});
