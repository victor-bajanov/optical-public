// SR-32 regression: the two public forms (booking claim, poll guest join)
// used a loose regex that admitted C0/C1 controls and zero-width characters,
// which `.trim()` does not strip. A poisoned address was stored and became the
// attendee of the booking event, or a poll invitee mailed from the organiser's
// own account. Both forms now share parsePublicAddress; the organiser's
// invitee path (zod's email()) was already strict.
//
// Ported from security-review/poc/SR-32-control-char-email.poc.test.ts with
// the assertions inverted.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { OpenAPIHono } from "@hono/zod-openapi";
import { mountPollRoutes, __setMaybeBookOnAllInForTests } from "../../src/polls/route";
import { mountBookingRoutes } from "../../src/booking/route";
import { mountMeetingPollRoutes } from "../../src/handlers/polls";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { saveBookingPage } from "../../src/db/booking-page";
import { createPoll } from "../../src/db/polls";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";
import type { BusinessHours } from "../../src/planning/solver-contract";

type App = Hono<{ Bindings: Env; Variables: AppVariables }>;
const OWNER = "sr32-owner@org";
const TEST_ENV = env as unknown as Env;
const POLLS_ON: Env = { ...TEST_ENV, MEETING_POLL_ENABLED: "true", TURNSTILE_SECRET: "s" };
const BOOK_ON: Env = { ...TEST_ENV, BOOKING_PAGE_ENABLED: "true", TURNSTILE_SECRET: "s" };
const POISONED = ["x@evil.com\u0001", "y@evil.com​"];
const ORDINARY = "sam+tag@example.com";

beforeEach(async () => {
  for (const t of ["poll_invitees", "poll_responses", "poll_join_attempts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("DELETE FROM polls WHERE subject = ?").bind(OWNER).run();
  for (const t of ["bookings", "config_booking_page"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE owner_subject = ?`).bind(OWNER).run();
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ success: true, hostname: "localhost" }), { status: 200 }),
  );
  __setMaybeBookOnAllInForTests(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  __setMaybeBookOnAllInForTests(null);
});

async function seedGuestPoll(): Promise<string> {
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

function pollApp(notification: MockNotificationProvider): App {
  const app: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", new MockCalendarProvider({ events: [] }));
    c.set("notificationProvider", notification);
    await next();
  });
  mountPollRoutes(app);
  return app;
}

function join(app: App, pollId: string, email: string) {
  return app.request(`/poll/${pollId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
    body: JSON.stringify({ name: "x", email, turnstileToken: "t", guestToken: "g" }),
  }, POLLS_ON);
}

async function bookingApp(cal: MockCalendarProvider): Promise<{ app: App; slots: string[] }> {
  await saveBookingPage(env.DB, OWNER, {
    slug: "sr32", enabled: true,
    hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "10:00", end: "16:00" } as BusinessHours,
    horizon_days: 14, min_notice_minutes: 0, buffer_minutes: { before: 0, after: 0 },
  });
  const app: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", cal);
    c.set("notificationProvider", new MockNotificationProvider());
    await next();
  });
  mountBookingRoutes(app);
  const { slots } = (await (await app.request("/book/sr32/slots?duration=30", {}, BOOK_ON)).json()) as { slots: string[] };
  return { app, slots };
}

function claim(app: App, start: string, email: string) {
  return app.request("/book/sr32", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.9" },
    body: JSON.stringify({
      start, duration_minutes: 30, name: "Sam", email, note: null,
      location_kind: "meet", location_detail: null, turnstile_token: "tok",
    }),
  }, BOOK_ON);
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;
}

describe("SR-32 public address validation", () => {
  it("SR-32: a guest join refuses control and zero-width characters", async () => {
    const pollId = await seedGuestPoll();
    const notification = new MockNotificationProvider();
    const app = pollApp(notification);

    for (const email of POISONED) {
      const res = await join(app, pollId, email);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_body" });
    }
    expect(await count("SELECT COUNT(*) AS n FROM poll_invitees WHERE poll_id = ?", pollId)).toBe(0);
    expect(notification.sentPollEmails).toHaveLength(0);
    // Validation precedes the attempt record: a refused body spends nothing.
    expect(await count("SELECT COUNT(*) AS n FROM poll_join_attempts WHERE poll_id = ?", pollId)).toBe(0);
  });

  it("SR-32: a booking claim refuses control and zero-width characters", async () => {
    const cal = new MockCalendarProvider({ events: [] });
    const { app, slots } = await bookingApp(cal);

    for (const email of POISONED) {
      const res = await claim(app, slots[0]!, email);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_body" });
    }
    expect(cal.getCreated()).toHaveLength(0);
    expect(await count("SELECT COUNT(*) AS n FROM bookings WHERE owner_subject = ?", OWNER)).toBe(0);
  });

  it("the organiser path was already strict; ordinary addresses still pass everywhere", async () => {
    // Organiser path: zod's email() on POST /v1/polls.
    const hashed = await hashToken("sr32-bearer", env.TOKEN_HASH_PEPPER);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject) VALUES (?, 'test-client', 'scheduler:read scheduler:write', NULL, NULL, NULL, ?)",
    ).bind(hashed, OWNER).run();
    const v1 = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>({
      defaultHook: (result, c) => {
        if (!result.success) return c.json({ error: "validation_failed", issues: result.error.issues }, 400);
      },
    });
    mountMeetingPollRoutes(v1);
    const orgNotification = new MockNotificationProvider();
    const orgApp: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    orgApp.use("*", async (c, next) => {
      c.set("notificationProvider", orgNotification);
      c.set("calendarProvider", new MockCalendarProvider());
      await next();
    });
    orgApp.route("/v1", v1);
    const create = (email: string) => orgApp.request("/v1/polls", {
      method: "POST",
      headers: { Authorization: "Bearer sr32-bearer", "content-type": "application/json" },
      body: JSON.stringify({
        title: "Roadmap sync", invitees: [{ email, name: "Sam" }], durationMin: 30,
        rangeStart: "2027-01-04", rangeEnd: "2027-01-15", deadlineUtc: "2027-01-14T00:00:00Z",
        location: { kind: "meet" }, guestLink: false,
      }),
    }, { ...TEST_ENV, MEETING_POLL_ENABLED: "true" });

    const refused = await create(POISONED[0]!);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("validation_failed");
    expect((await create(ORDINARY)).status).toBe(201);

    // Guest join: accepted, stored lower-cased as before.
    const pollId = await seedGuestPoll();
    const notification = new MockNotificationProvider();
    const joined = await join(pollApp(notification), pollId, "Sam+Tag@Example.com");
    expect(joined.status).toBe(202);
    const row = await env.DB.prepare("SELECT email FROM poll_invitees WHERE poll_id = ?")
      .bind(pollId).first<{ email: string }>();
    expect(row?.email).toBe(ORDINARY);
    expect(notification.sentPollEmails.map((e) => e.to)).toEqual([ORDINARY]);

    // Booking claim: accepted, the trimmed address is the event's attendee.
    const cal = new MockCalendarProvider({ events: [] });
    const { app, slots } = await bookingApp(cal);
    const booked = await claim(app, slots[0]!, `  ${ORDINARY} `);
    expect(booked.status).toBe(201);
    expect(cal.getCreated()[0]!.attendees).toEqual([{ email: ORDINARY }]);
  });
});
