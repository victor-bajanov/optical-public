// Delegated access, card T8 carry-forward 4 (plan §4.3, §4.8, invariant 4):
// the booking-decline sweep reads a principal's calendar through a
// delegate's credential when the principal holds no grant. After the share
// is gone, Google answers 404 for every event of that calendar, which the
// provider maps to "event gone" (getEvent -> null), and the sweep used to
// close the booking out as deleted by the owner. Under a delegated route a
// missing event, or a CalendarAccessDeniedError, now re-verifies the pair
// first: only a reading that the delegate can still write the calendar
// lets the row close; otherwise the row is left exactly as found (deferred)
// and, when the access is gone, the pair goes access_lost.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runBookingDeclineSweep } from "../../src/cron/booking-decline-sweep";
import { claimSlot, confirmBooking, markCancelPending } from "../../src/db/bookings";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { DelegationVerifyError, type VerifyOutcome } from "../../src/delegations/verify-access";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "t8-booking-exec@org.test";
const D = "t8-booking-asst@org.test";
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, OAUTH_ISSUER: "https://scheduler.test" } as Env;
const NOW = new Date("2026-08-19T00:11:00Z");
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");

async function seedDue(eventId: string): Promise<string> {
  const claim = await claimSlot(env.DB, {
    ownerSubject: P, slug: "exec", startUtc: "2026-08-19T02:00:00Z", endUtc: "2026-08-19T02:30:00Z",
    durationMinutes: 30, bookerName: "Sam", bookerEmail: "sam@x.com", bookerNote: null, ipHash: "h",
    guardStartUtc: "2026-08-19T02:00:00Z", guardEndUtc: "2026-08-19T02:40:00Z", now: new Date("2026-08-18T00:00:00Z"),
    locationKind: "meet", locationDetail: null,
  });
  await confirmBooking(env.DB, claim!.id, eventId, new Date("2026-08-18T00:01:00Z"));
  await markCancelPending(env.DB, claim!.id, P, eventId, "2026-08-19T00:00:00Z");
  return claim!.id;
}

const booking = (id: string) =>
  env.DB.prepare("SELECT status, cancel_pending_at FROM bookings WHERE id = ?").bind(id).first<{ status: string; cancel_pending_at: string | null }>();

let verified: string[];
function verifyAs(outcome: VerifyOutcome | Error) {
  __setDiscoveryDepsForTests({
    verifierFor: () => ({
      provider: "google",
      async verify(address: string) {
        verified.push(address);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      async list() { return []; },
    }),
    notify: async () => {},
  });
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare("DELETE FROM bookings WHERE owner_subject = ?").bind(P).run();
  await upsertUser(env.DB, P);
  await upsertUser(env.DB, D);
  await storeIdentityTokens(env, D, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", "sub-d");
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
  verified = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  __setDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

const deps = (cal: MockCalendarProvider) => ({ makeCalendar: () => cal, makeNotification: () => new MockNotificationProvider() });

describe("booking-decline sweep under a delegated route", () => {
  it("a missing event after the share is gone: the pair goes access_lost and the booking is left as found", async () => {
    verifyAs({ kind: "not_found" });
    const id = await seedDue("gcal-gone");
    const result = await runBookingDeclineSweep(ON, NOW, deps(new MockCalendarProvider({ events: [] })));
    expect(verified).toEqual([P]);
    expect(await booking(id)).toEqual({ status: "confirmed", cancel_pending_at: "2026-08-19T00:00:00Z" });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(result).toMatchObject({ closedQuietly: 0, deferred: 1 });
  });

  it("a missing event while the delegate can still write the calendar: really deleted, closed quietly", async () => {
    verifyAs({ kind: "writable", calendarTarget: P, accessRole: "writer", timeZone: null });
    const id = await seedDue("gcal-deleted");
    const result = await runBookingDeclineSweep(ON, NOW, deps(new MockCalendarProvider({ events: [] })));
    expect(verified).toEqual([P]);
    expect((await booking(id))?.status).toBe("cancelled");
    expect(result).toMatchObject({ closedQuietly: 1, deferred: 0 });
  });

  it("a verify that can't run: the booking is left as found and the pair stays active", async () => {
    verifyAs(new DelegationVerifyError(503));
    const id = await seedDue("gcal-unknown");
    const result = await runBookingDeclineSweep(ON, NOW, deps(new MockCalendarProvider({ events: [] })));
    expect((await booking(id))?.status).toBe("confirmed");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(result).toMatchObject({ deferred: 1, failed: 0 });
  });

  it("a CalendarAccessDeniedError re-verifies the pair; the row is left as found", async () => {
    verifyAs({ kind: "not_found" });
    const id = await seedDue("gcal-denied");
    const cal = new MockCalendarProvider({ events: [] });
    cal.getEvent = async () => { throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D }); };
    const result = await runBookingDeclineSweep(ON, NOW, deps(cal));
    expect(verified).toEqual([P]);
    expect((await booking(id))?.status).toBe("confirmed");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(result).toMatchObject({ deferred: 1, failed: 0 });
  });

  it("a denial on one row while the delegate can still write: that row fails, the owner's other rows still run", async () => {
    verifyAs({ kind: "writable", calendarTarget: P, accessRole: "writer", timeZone: null });
    const stuck = await seedDue("gcal-private");
    const claim = await claimSlot(env.DB, {
      ownerSubject: P, slug: "exec", startUtc: "2026-08-19T04:00:00Z", endUtc: "2026-08-19T04:30:00Z",
      durationMinutes: 30, bookerName: "Ann", bookerEmail: "ann@x.com", bookerNote: null, ipHash: "h",
      guardStartUtc: "2026-08-19T04:00:00Z", guardEndUtc: "2026-08-19T04:40:00Z", now: new Date("2026-08-18T00:00:00Z"),
      locationKind: "meet", locationDetail: null,
    });
    await confirmBooking(env.DB, claim!.id, "gcal-ok", new Date("2026-08-18T00:01:00Z"));
    await markCancelPending(env.DB, claim!.id, P, "gcal-ok", "2026-08-19T00:00:00Z");
    const cal = new MockCalendarProvider({
      events: [{
        id: "gcal-ok", summary: "Meeting with Ann", start: "2026-08-19T04:00:00Z", end: "2026-08-19T04:30:00Z", status: "confirmed",
        attendees: [{ email: "ann@x.com", responseStatus: "declined" }],
        extendedProperties: { private: { optical_booking: claim!.id } },
      }],
    });
    const realGet = cal.getEvent.bind(cal);
    cal.getEvent = async (id: string) => {
      if (id === "gcal-private") throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D });
      return realGet(id);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runBookingDeclineSweep(ON, NOW, deps(cal));
    expect((await booking(stuck))?.status).toBe("confirmed");
    expect((await booking(claim!.id))?.status).toBe("cancelled");
    expect(result).toMatchObject({ failed: 1, cancelled: 1, deferred: 0 });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it("an own route (the principal holds a grant) closes a missing event quietly with no re-verify, as today", async () => {
    verifyAs({ kind: "not_found" });
    await storeIdentityTokens(env, P, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", "sub-p");
    const id = await seedDue("gcal-own");
    await runBookingDeclineSweep(ON, NOW, deps(new MockCalendarProvider({ events: [] })));
    expect(verified).toEqual([]);
    expect((await booking(id))?.status).toBe("cancelled");
  });

  // Simplify W2 item 2: the sweep resolves the owner's route once and builds
  // the calendar, the mail and the re-verify off it (the real factories run:
  // Google answers 404 for the event, the pair re-verifies as writable).
  it("resolves the credential route once per owner", async () => {
    verifyAs({ kind: "writable", calendarTarget: P, accessRole: "writer", timeZone: null });
    const { cacheAccessToken } = await import("../../src/auth/identity-store");
    await cacheAccessToken(env, D, "tok-D", 3600);
    const id = await seedDue("gcal-real-404");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 }));
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const result = await runBookingDeclineSweep({ ...ON, DB: db } as Env, NOW);
    expect(result).toMatchObject({ closedQuietly: 1, failed: 0, skippedOwners: 0 });
    expect((await booking(id))?.status).toBe("cancelled");
    const routeReads = sql.filter((q) => /^\s*SELECT[\s\S]*FROM delegations[\s\S]*ORDER BY (d\.)?created_at, (d\.)?delegate_subject/.test(q));
    expect(routeReads).toHaveLength(1);
  });
});
