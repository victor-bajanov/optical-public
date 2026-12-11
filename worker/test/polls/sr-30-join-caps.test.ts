// SR-30 regression (guest join): the per-IP join-attempt cap was
// countRecentJoinAttempts then recordJoinAttempt (two statements), and the
// per-poll guest cap was listInvitees, count, then insertInvitee (two
// statements again). Joins in flight together all passed both counts, and each
// join emails an invite from the organiser's own mailbox. Both caps are now
// counted inside the INSERT that consumes them.
//
// The route-level probes hold every request at the statement the race hinges
// on (a D1 proxy gate, released once N are waiting, with a 3 s fallback so a
// serialised route fails an assertion instead of hanging), the same technique
// as the booking-claim PoC's BarrierCalendar.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import {
  mountPollRoutes,
  __setMaybeBookOnAllInForTests,
  MAX_GUESTS_PER_POLL,
  MAX_POLL_JOINS_PER_IP_24H,
} from "../../src/polls/route";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import {
  createPoll,
  dropInvitee,
  insertGuestInvitee,
  insertInvitee,
  newInviteeId,
  recordJoinAttempt,
} from "../../src/db/polls";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";

type App = Hono<{ Bindings: Env; Variables: AppVariables }>;
const OWNER = "sr30-join-owner@org";
const TEST_ENV = env as unknown as Env;
const ON: Env = { ...TEST_ENV, MEETING_POLL_ENABLED: "true", TURNSTILE_SECRET: "s" };

/** env.DB, except that statements whose SQL matches `match` wait until `n`
 *  of them are pending, then all run. Gates the first `n` only. */
function barrierDb(db: D1Database, match: RegExp, n: number): D1Database {
  let waiting: Array<() => void> = [];
  let armed = true;
  const release = () => {
    armed = false;
    const w = waiting;
    waiting = [];
    for (const r of w) r();
  };
  setTimeout(release, 3000);
  const gate = async () => {
    if (!armed) return;
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length >= n) release();
    });
  };
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(stmt, {
      get(t, p) {
        if (p === "bind") return (...a: unknown[]) => wrap(t.bind(...a), sql);
        if (p === "first" || p === "all" || p === "run" || p === "raw") {
          return async (...a: unknown[]) => {
            if (match.test(sql)) await gate();
            return (t[p] as (...x: unknown[]) => unknown).apply(t, a);
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  return new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

async function seedPoll(): Promise<string> {
  const now = new Date();
  const poll = await createPoll(env.DB, {
    subject: OWNER, title: "Weekly sync", durationMin: 30,
    rangeStart: now.toISOString().slice(0, 10),
    rangeEnd: new Date(now.getTime() + 60 * 86_400_000).toISOString().slice(0, 10),
    deadlineUtc: new Date(now.getTime() + 90 * 86_400_000).toISOString(),
    location: { kind: "meet" },
    guestTokenHash: await hashToken("g", hashingKey(TEST_ENV)),
    now: now.toISOString(),
  });
  return poll.id;
}

function appWith(notification: MockNotificationProvider): App {
  const app: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", new MockCalendarProvider({ events: [] }));
    c.set("notificationProvider", notification);
    await next();
  });
  mountPollRoutes(app);
  return app;
}

function join(app: App, pollId: string, email: string, ip: string, e: Env) {
  return app.request(`/poll/${pollId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ name: "Guest", email, turnstileToken: "t", guestToken: "g" }),
  }, e);
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;
}

function statusCounts(res: Response[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const r of res) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}

const guestRows = (pollId: string) =>
  count("SELECT COUNT(*) AS n FROM poll_invitees WHERE poll_id = ? AND kind = 'guest'", pollId);

beforeEach(async () => {
  for (const t of ["poll_invitees", "poll_responses", "poll_join_attempts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("DELETE FROM polls WHERE subject = ?").bind(OWNER).run();
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ success: true, hostname: "localhost" }), { status: 200 }),
  );
  __setMaybeBookOnAllInForTests(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  __setMaybeBookOnAllInForTests(null);
});

describe("SR-30 guest-join caps hold under concurrency", () => {
  it("SR-30: parallel joins from one IP record at most the cap", async () => {
    expect(MAX_POLL_JOINS_PER_IP_24H).toBe(5);
    const pollId = await seedPoll();
    const notification = new MockNotificationProvider();
    const app = appWith(notification);
    const e: Env = { ...ON, DB: barrierDb(env.DB, /poll_join_attempts/, 8) };

    const res = await Promise.all(
      Array.from({ length: 8 }, (_, i) => join(app, pollId, `guest${i}@example.com`, "7.7.7.7", e)),
    );

    expect(statusCounts(res)).toEqual({ 202: 5, 429: 3 });
    expect(await count("SELECT COUNT(*) AS n FROM poll_join_attempts WHERE poll_id = ?", pollId)).toBe(5);
    expect(notification.sentPollEmails).toHaveLength(5);
    expect(await guestRows(pollId)).toBe(5);
  });

  it("SR-30: parallel joins never exceed MAX_GUESTS_PER_POLL", async () => {
    expect(MAX_GUESTS_PER_POLL).toBe(20);
    const pollId = await seedPoll();
    const notification = new MockNotificationProvider();
    const app = appWith(notification);
    // Every join reads the invitee list (the cheap guest-count pre-check)
    // before any of them inserts.
    const e: Env = { ...ON, DB: barrierDb(env.DB, /FROM poll_invitees WHERE poll_id = \? ORDER BY email/, 25) };

    const res = await Promise.all(
      Array.from({ length: 25 }, (_, i) => join(app, pollId, `guest${i}@example.com`, `10.1.0.${i + 1}`, e)),
    );

    // The at-cap arm is silent by contract (no membership oracle): all 202.
    expect(statusCounts(res)).toEqual({ 202: 25 });
    expect(await guestRows(pollId)).toBe(MAX_GUESTS_PER_POLL);
    expect(notification.sentPollEmails).toHaveLength(MAX_GUESTS_PER_POLL);
  });
});

describe("SR-30 db primitives", () => {
  it("recordJoinAttempt enforces the window cap in the statement", async () => {
    const pollId = await seedPoll();
    const cap = { max: 5, sinceIso: "2026-01-01T00:00:00Z" };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => recordJoinAttempt(env.DB, pollId, "ip-x", "2026-08-14T12:00:00Z", cap)),
    );
    expect(results.filter((r) => r)).toHaveLength(5);
    expect(results.filter((r) => !r)).toHaveLength(3);
    expect(await count("SELECT COUNT(*) AS n FROM poll_join_attempts WHERE poll_id = ?", pollId)).toBe(5);
  });

  it("insertGuestInvitee refuses at the cap and ignores dropped guests", async () => {
    const pollId = await seedPoll();
    const guest = (i: number) => ({
      id: newInviteeId(), pollId, email: `g${i}@example.com`, name: `G${i}`, kind: "guest" as const,
      tokenHash: `hash-g${i}`, pseudonym: `pseudo-${i}`, now: "2026-08-14T00:00:00Z", ipHash: "ip",
      guestCap: 3,
    });
    // Organiser-invited rows never count toward the guest cap.
    await insertInvitee(env.DB, {
      id: newInviteeId(), pollId, email: "invited@example.com", name: "Inv", kind: "invited",
      tokenHash: "hash-inv", pseudonym: "pseudo-inv", now: "2026-08-14T00:00:00Z",
    });
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await insertGuestInvitee(env.DB, guest(i)));
    expect(rows.every((r) => r !== null)).toBe(true);
    expect(rows[0]).toMatchObject({ pollId, email: "g0@example.com", kind: "guest", dropped: false });

    expect(await insertGuestInvitee(env.DB, guest(3))).toBeNull();
    expect(await guestRows(pollId)).toBe(3);

    // Dropping a guest frees a place (the organiser's abuse remedy must not
    // ratchet the poll toward a permanent block).
    await dropInvitee(env.DB, rows[2]!.id);
    expect(await insertGuestInvitee(env.DB, guest(4))).not.toBeNull();
    expect(await insertGuestInvitee(env.DB, guest(5))).toBeNull();
  });

  it("insertGuestInvitee leaves a duplicate address to the UNIQUE constraint", async () => {
    const pollId = await seedPoll();
    const input = {
      id: newInviteeId(), pollId, email: "dup@example.com", name: "D", kind: "guest" as const,
      tokenHash: "hash-d", pseudonym: "pseudo-d", now: "2026-08-14T00:00:00Z", ipHash: "ip", guestCap: 20,
    };
    await insertGuestInvitee(env.DB, input);
    await expect(insertGuestInvitee(env.DB, { ...input, id: newInviteeId(), tokenHash: "hash-d2" }))
      .rejects.toThrow(/UNIQUE constraint failed/);
  });
});
