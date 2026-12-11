// SR-32 (deadline walk): a provider that refuses the event's content (an
// attendee address it will never accept) refuses it at every slot, so the
// ranked walk used to claim + read + fail-write every candidate (80 in the
// PoC) before escalating. A typed provider rejection
// (CalendarWriteRejectedError) now stops the walk at the first candidate, and
// any walk stops after MAX_WRITE_FAILURES_PER_WALK failed writes.
//
// Ported from security-review/poc/SR-32-control-char-email.poc.test.ts
// ("one poisoned non-responder makes the deadline booking fail every
// candidate and escalate"), assertion inverted.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { CalendarWriteRejectedError, type CreateEventOptions } from "../../src/providers/calendar-provider";
import { saveBookingPage } from "../../src/db/booking-page";
import { createPoll, insertInvitee, newInviteeId, replaceResponses, markResponded, getPoll } from "../../src/db/polls";
import { bookAtDeadline, bookBestNow, __setForTests, MAX_WRITE_FAILURES_PER_WALK } from "../../src/polls/booking";
import type { CalendarEvent } from "../../src/providers/types";

const OWNER = "sr32-walk-owner@org";
const NOW = new Date("2026-08-01T00:00:00Z");
const AT_DEADLINE = new Date("2026-08-09T00:00:00Z");
const POISON = "x@evil.com\u0001";

/** Counts reads and creates; `failCreate(n)` decides whether the n-th
 *  (1-based) create throws, and what. */
class CountingProvider extends MockCalendarProvider {
  creates = 0;
  fetches = 0;
  constructor(private readonly failCreate: (n: number, ev: CalendarEvent) => Error | null) {
    super();
  }
  override async fetchEventsInWindow(s: string, e: string, o?: { syncToken?: boolean }) {
    this.fetches++;
    return super.fetchEventsInWindow(s, e, o);
  }
  override async createEvent(ev: CalendarEvent, meta: Record<string, string>, opts?: CreateEventOptions) {
    this.creates++;
    const err = this.failCreate(this.creates, ev);
    if (err) throw err;
    return super.createEvent(ev, meta, opts);
  }
}

/** The PoC's provider, now classifying the refusal the way the real
 *  providers do (400 on create → CalendarWriteRejectedError). */
const rejecting = () =>
  new CountingProvider((_n, ev) =>
    (ev.attendees ?? []).some((a) => /[\x00-\x1f]/.test(a.email)) ? new CalendarWriteRejectedError(400, "invalid") : null,
  );
/** A transient outage: every create throws a plain Error. */
const failing = () => new CountingProvider(() => new Error("Google create failed: 503 backend error"));

async function failedRows(): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE owner_subject = ? AND status = 'failed'")
    .bind(OWNER)
    .first<{ n: number }>();
  return r!.n;
}

/** Mon-Fri 09:00-17:00 in 30-minute steps over 2026-08-10..14 = 80 ranked
 *  candidates; Alice painted everything free and responded; a second invitee
 *  (`other`, seeded by SQL so it bypasses any join validator) never responds. */
async function seedPoll(other: string) {
  await saveBookingPage(env.DB, OWNER, {
    slug: "sr32-walk",
    enabled: true,
    hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
    horizon_days: 5,
    min_notice_minutes: 0,
    buffer_minutes: { before: 0, after: 0 },
  });
  const poll = await createPoll(env.DB, {
    subject: OWNER,
    title: "Team sync",
    durationMin: 30,
    rangeStart: "2026-08-10",
    rangeEnd: "2026-08-14",
    deadlineUtc: "2026-08-09T00:00:00Z",
    location: { kind: "meet" },
    guestTokenHash: null,
    now: NOW.toISOString(),
  });
  const add = (email: string, kind: "invited" | "guest") =>
    insertInvitee(env.DB, {
      id: newInviteeId(),
      pollId: poll.id,
      email,
      name: email,
      kind,
      tokenHash: `hash-${email}`,
      pseudonym: `pseudo-${email}`,
      now: NOW.toISOString(),
    });
  const alice = await add("a@x.com", "invited");
  await add(other, "guest");
  const cells: { cellStartUtc: string; state: "free" }[] = [];
  for (let t = Date.parse("2026-08-08T00:00:00Z"); t < Date.parse("2026-08-16T00:00:00Z"); t += 30 * 60_000) {
    cells.push({ cellStartUtc: new Date(t).toISOString(), state: "free" });
  }
  await replaceResponses(env.DB, alice.id, cells);
  await markResponded(env.DB, alice.id, NOW.toISOString());
  return poll;
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  for (const t of ["poll_invitees", "poll_responses", "poll_join_attempts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("DELETE FROM polls WHERE subject = ?").bind(OWNER).run();
  for (const t of ["bookings", "config_booking_page"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE owner_subject = ?`).bind(OWNER).run();
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  __setForTests(null);
});

describe("SR-32 deadline walk", () => {
  it("SR-32: a provider rejection stops the deadline walk at the first candidate", async () => {
    const poll = await seedPoll(POISON);
    const cal = rejecting();
    const notification = new MockNotificationProvider();
    __setForTests({ calendar: cal, notification, now: () => AT_DEADLINE });

    await bookAtDeadline(env, poll.id);

    expect((await getPoll(env.DB, poll.id))!.status).toBe("needs_attention");
    expect(cal.getCreated()).toHaveLength(0);
    expect(cal.creates).toBe(1);
    expect(cal.fetches).toBeLessThanOrEqual(2);
    expect(await failedRows()).toBe(1);
    expect(notification.sentPollEmails).toHaveLength(1);
    // The cause is logged with the provider's code, never the address.
    const logged = warn.mock.calls.find((c) => c[0] === "poll_booking_write_rejected");
    expect(logged?.[1]).toEqual({ pollId: poll.id, status: 400, reason: "invalid" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("evil.com");
  });

  it("transient write failures are capped at MAX_WRITE_FAILURES_PER_WALK", async () => {
    expect(MAX_WRITE_FAILURES_PER_WALK).toBe(3);
    const poll = await seedPoll("b@x.com");
    const cal = failing();
    const notification = new MockNotificationProvider();
    __setForTests({ calendar: cal, notification, now: () => AT_DEADLINE });

    await bookAtDeadline(env, poll.id);

    expect((await getPoll(env.DB, poll.id))!.status).toBe("needs_attention");
    expect(cal.creates).toBe(3);
    expect(await failedRows()).toBe(3);
    expect(notification.sentPollEmails).toHaveLength(1);
    const logged = warn.mock.calls.find((c) => c[0] === "poll_booking_walk_capped");
    expect(logged?.[1]).toEqual({ pollId: poll.id, failures: 3 });
  });

  it("two flukes still book the third candidate (FIX 1 kept)", async () => {
    const poll = await seedPoll("b@x.com");
    const cal = new CountingProvider((n) => (n <= 2 ? new Error("transient") : null));
    const notification = new MockNotificationProvider();
    __setForTests({ calendar: cal, notification, now: () => AT_DEADLINE });

    await bookAtDeadline(env, poll.id);

    expect((await getPoll(env.DB, poll.id))!.status).toBe("booked");
    expect(cal.creates).toBe(3);
    expect(cal.getCreated()).toHaveLength(1);
    expect(await failedRows()).toBe(2);
  });

  it("bookBest reports a rejection as a write failure, once", async () => {
    const poll = await seedPoll(POISON);
    const cal = rejecting();
    const notification = new MockNotificationProvider();
    __setForTests({ calendar: cal, notification, now: () => NOW });

    const outcome = await bookBestNow(env, poll.id);

    expect(outcome).toEqual({ ok: false, reason: "calendar_unavailable" });
    expect(cal.creates).toBe(1);
    // bookBest never escalates: status untouched, no mail.
    expect((await getPoll(env.DB, poll.id))!.status).toBe("open");
    expect(notification.sentPollEmails).toHaveLength(0);
  });
});
