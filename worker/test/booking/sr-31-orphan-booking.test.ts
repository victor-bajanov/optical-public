// SR-31 regression (security review 2026-11-10, plan
// internal design notes §3): a bookings row, not the
// calendar, is what keeps a booked slot off the public page. Before the fix,
// deleting a junk booking's event released nothing (the webhook dropped
// deletes, the detector skipped cancelled events, the sweep only read rows
// already stamped) and the API had no way to cancel a booking. Now a deleted
// event starts the decline sweep's grace clock and the sweep closes the row
// quietly; and the owner can cancel a booking outright with
// POST /v1/bookings/{id}/cancel.
// Ported from security-review/poc/SR-31-orphan-booking-blocks-slot.poc.test.ts
// with the assertions inverted.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { mountBookingRoutes } from "../../src/booking/route";
import { v1 } from "../../src/v1";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { saveBookingPage } from "../../src/db/booking-page";
import { claimSlot, confirmBooking } from "../../src/db/bookings";
import { detectBookingDeclines } from "../../src/booking/decline-cancel";
import { runBookingDeclineSweep } from "../../src/cron/booking-decline-sweep";
import { runWebhookReplan } from "../../src/webhooks/google-calendar";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";
import type { BusinessHours } from "../../src/planning/solver-contract";

type App = Hono<{ Bindings: Env; Variables: AppVariables }>;
const TEST_ENV = env as unknown as Env;
const ON: Env = { ...TEST_ENV, BOOKING_PAGE_ENABLED: "true", TURNSTILE_SECRET: "s", AGENT_CONFIRM_CLIENT_IDS: undefined };

let u: SeededUser;
let cal: MockCalendarProvider;
let notify: MockNotificationProvider;
let app: App;

beforeEach(async () => {
  [u] = (await seedUsers(1)) as [SeededUser];
  for (const t of ["bookings", "config_booking_page", "calendar_sync", "audit_log"]) {
    const col = t === "audit_log" ? "subject" : "owner_subject";
    await env.DB.prepare(`DELETE FROM ${t} WHERE ${col} = ?`).bind(u.subject).run();
  }
  await saveBookingPage(env.DB, u.subject, {
    slug: "sr31", enabled: true,
    hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "10:00", end: "16:00" } as BusinessHours,
    horizon_days: 14, min_notice_minutes: 0, buffer_minutes: { before: 0, after: 0 },
  });
  cal = new MockCalendarProvider({ events: [] });
  notify = new MockNotificationProvider();
  app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", cal);
    c.set("notificationProvider", notify);
    await next();
  });
  mountBookingRoutes(app);
  app.route("/v1", v1);
});
afterEach(() => vi.restoreAllMocks());

const slots = async () =>
  ((await (await app.request("/book/sr31/slots?duration=30", {}, ON)).json()) as { slots: string[] }).slots;

/** A slot well clear of the sweep's "already started" guard. */
async function laterSlot(skip = 0): Promise<string> {
  const later = (await slots()).filter((s) => Date.parse(s) > Date.now() + 2 * 3_600_000);
  const s = later[skip];
  if (!s) throw new Error("no slot two hours out");
  return s;
}

async function claimVia(target: string): Promise<string> {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ success: true, hostname: "localhost" }), { status: 200 }),
  );
  const claim = await app.request("/book/sr31", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.9" },
    body: JSON.stringify({
      start: target, duration_minutes: 30, name: "Junk", email: "junk@example.com", note: null,
      location_kind: "meet", location_detail: null, turnstile_token: "tok",
    }),
  }, ON);
  fetchSpy.mockRestore();
  expect(claim.status).toBe(201);
  return ((await claim.json()) as { booking_id: string }).booking_id;
}

async function rowOf(id: string) {
  return env.DB.prepare("SELECT status, cancel_pending_at FROM bookings WHERE id = ?")
    .bind(id).first<{ status: string; cancel_pending_at: string | null }>();
}

const mails = () => notify.sentPollEmails.length + notify.sent.length;

describe("SR-31 junk bookings are released", () => {
  it("SR-31: a deleted event releases its booking after the grace, with no mail", async () => {
    const target = await laterSlot();
    const bookingId = await claimVia(target);
    const event = cal.getCreated()[0]!;
    expect(await slots()).not.toContain(target);

    // The owner deletes the junk event; the webhook delivers it cancelled.
    await cal.deleteEvent(event.id);
    const now = new Date();
    await detectBookingDeclines(env.DB, u.subject, [{ ...event, status: "cancelled" }], now);
    expect((await rowOf(bookingId))!.cancel_pending_at).not.toBeNull();

    const mailsBefore = mails();
    const sweep = await runBookingDeclineSweep(TEST_ENV, new Date(now.getTime() + 11 * 60_000), {
      makeCalendar: () => cal, makeNotification: () => notify,
    });
    expect(sweep).toMatchObject({ checked: 1, closedQuietly: 1, cancelled: 0, failed: 0 });
    expect((await rowOf(bookingId))!.status).toBe("cancelled");
    expect(await slots()).toContain(target);
    expect(mails()).toBe(mailsBefore);
  });

  it("SR-31: the owner can cancel a booking, which deletes the event and re-opens the slot", async () => {
    const target = await laterSlot(1);
    const bookingId = await claimVia(target);
    const event = cal.getCreated()[0]!;
    expect(await slots()).not.toContain(target);

    const res = await app.request(`/v1/bookings/${bookingId}/cancel`, { method: "POST", headers: u.headers }, ON);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: bookingId, status: "cancelled", event_deleted: true });
    expect(cal.deleteOptions).toEqual([{ eventId: event.id, opts: { notifyAttendees: true } }]);
    expect(await slots()).toContain(target);

    const now = Date.now();
    const list = await app.request(
      `/v1/bookings?from=${encodeURIComponent(new Date(now - 86_400_000).toISOString())}` +
        `&to=${encodeURIComponent(new Date(now + 30 * 86_400_000).toISOString())}`,
      { headers: u.headers },
      ON,
    );
    expect(list.status).toBe(200);
    expect(((await list.json()) as { bookings: unknown[] }).bookings)
      .toEqual([expect.objectContaining({ id: bookingId, status: "cancelled" })]);
    const audit = (await env.DB.prepare("SELECT action FROM audit_log WHERE subject = ? AND action = 'booking_cancelled'")
      .bind(u.subject).all()).results;
    expect(audit).toHaveLength(1);

    // A retried cancel succeeds without a second delete.
    const again = await app.request(`/v1/bookings/${bookingId}/cancel`, { method: "POST", headers: u.headers }, ON);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id: bookingId, status: "cancelled", event_deleted: false });
    expect(cal.getDeleted()).toEqual([event.id]);
  });

  it("a delete-only webhook delivery stamps the booking before the no-changes return", async () => {
    const bookingId = await claimVia(await laterSlot());
    const event = cal.getCreated()[0]!;
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token) VALUES (?, 'primary', 'tok-sr31')",
    ).bind(u.subject).run();
    cal.fetchIncrementalChanges = async () => ({
      changes: [{ kind: "delete", eventId: event.id }],
      nextSyncToken: "tok-sr31-2",
      syncTokenInvalidated: false,
    });
    const result = await runWebhookReplan({
      env: { ...TEST_ENV, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal, notify, accountEmail: u.subject,
      oauthIssuer: "https://scheduler.example.com", dryRun: true,
    });
    expect(result.kind).toBe("no_changes");
    expect((await rowOf(bookingId))!.cancel_pending_at).not.toBeNull();
  });

  it("an undone deletion clears the clock", async () => {
    const target = await laterSlot();
    const bookingId = await claimVia(target);
    const event = cal.getCreated()[0]!;
    const now = new Date();
    // Deleted, then restored by the owner's undo (same id) before the sweep.
    await detectBookingDeclines(env.DB, u.subject, [], now, [event.id]);
    expect((await rowOf(bookingId))!.cancel_pending_at).not.toBeNull();
    const sweep = await runBookingDeclineSweep(TEST_ENV, new Date(now.getTime() + 11 * 60_000), {
      makeCalendar: () => cal, makeNotification: () => notify,
    });
    expect(sweep).toMatchObject({ checked: 1, cleared: 1, closedQuietly: 0, cancelled: 0 });
    expect(await rowOf(bookingId)).toEqual({ status: "confirmed", cancel_pending_at: null });
    expect(cal.getDeleted()).toEqual([]);
    expect(await slots()).not.toContain(target);
  });

  it("poll bookings are neither released by a deletion nor cancellable here", async () => {
    const c = await claimSlot(env.DB, {
      ownerSubject: u.subject, slug: "sr31", startUtc: "2027-06-07T10:00:00Z", endUtc: "2027-06-07T10:30:00Z",
      durationMinutes: 30, bookerName: "Poll", bookerEmail: "p@x.com", bookerNote: null, ipHash: "ip",
      guardStartUtc: "2027-06-07T10:00:00Z", guardEndUtc: "2027-06-07T10:30:00Z", now: new Date(),
      locationKind: "meet", locationDetail: null, pollId: "poll-sr31",
    });
    await confirmBooking(env.DB, c!.id, "ev-poll-sr31", new Date());
    await detectBookingDeclines(
      env.DB, u.subject, [{ id: "ev-poll-sr31", summary: "", start: "", end: "", status: "cancelled", extendedProperties: {} }], new Date(), ["ev-poll-sr31"],
    );
    expect(await rowOf(c!.id)).toEqual({ status: "confirmed", cancel_pending_at: null });

    const res = await app.request(`/v1/bookings/${c!.id}/cancel`, { method: "POST", headers: u.headers }, ON);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("poll_booking");
    expect(cal.getDeleted()).toEqual([]);
  });
});
