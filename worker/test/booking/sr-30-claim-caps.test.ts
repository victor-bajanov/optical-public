// SR-30 regression: the booking claim caps (5 per IP, 20 per page, per 24 h)
// were check-then-insert. countRecentByIp and countTodayByOwner are two plain
// SELECTs; the route then does a live calendar read; only after that did
// claimSlot INSERT, guarding slot overlap only. Claims sent in parallel all
// read the counters before any had inserted, so every one passed. The caps
// are now also counted inside the claim's INSERT (claimSlot `caps`), and a
// claim refused there answers 429 without recomputing availability.
//
// Ported from security-review/poc/SR-30-claim-cap-race.poc.test.ts with the
// assertions inverted. The test holds every claim at the calendar read (the
// step between the counters and the INSERT) until N of them are waiting, then
// lets them all go: a deterministic stand-in for network latency.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { Hono } from "hono";
import { mountBookingRoutes } from "../../src/booking/route";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { saveBookingPage } from "../../src/db/booking-page";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { MAX_CLAIMS_PER_IP_24H, MAX_CLAIMS_PER_PAGE_24H } from "../../src/booking/turnstile";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";
import type { BusinessHours } from "../../src/planning/solver-contract";

type App = Hono<{ Bindings: Env; Variables: AppVariables }>;
const OWNER = "sr30-owner@org";
const TEST_ENV = env as unknown as Env;
const ON: Env = { ...TEST_ENV, BOOKING_PAGE_ENABLED: "true", TURNSTILE_SECRET: "s" };

/** Mock calendar whose reads, once armed, wait until `n` are pending. A 3 s
 *  fallback releases them anyway, so a serialised route shows up as a failed
 *  assertion rather than a hung test. */
class BarrierCalendar extends MockCalendarProvider {
  private waiting: Array<() => void> = [];
  private target = 0;
  reads = 0;
  arm(n: number) {
    this.target = n;
    setTimeout(() => this.release(), 3000);
  }
  private release() {
    const w = this.waiting;
    this.waiting = [];
    this.target = 0;
    for (const r of w) r();
  }
  override async fetchEventsInWindow(start: string, end: string, opts?: { syncToken?: boolean }) {
    this.reads++;
    if (this.target > 0) {
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
        if (this.waiting.length >= this.target) this.release();
      });
    }
    return super.fetchEventsInWindow(start, end, opts);
  }
}

function appWith(provider: MockCalendarProvider): App {
  const app: App = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  const notifier = new MockNotificationProvider();
  app.use("*", async (c, next) => {
    c.set("calendarProvider", provider);
    c.set("notificationProvider", notifier);
    await next();
  });
  mountBookingRoutes(app);
  return app;
}

function claimBody(start: string, ip: string) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      start, duration_minutes: 30, name: "Sam", email: "victim@example.com", note: null,
      location_kind: "meet", location_detail: null, turnstile_token: "tok",
    }),
  };
}

async function slotsOf(app: App): Promise<string[]> {
  const r = await app.request("/book/sr30/slots?duration=30", {}, ON);
  return ((await r.json()) as { slots: string[] }).slots;
}

async function rowsForIp(ip: string): Promise<number> {
  const h = await hashToken(ip, hashingKey(TEST_ENV));
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE ip_hash = ? AND status != 'failed'")
    .bind(h).first<{ n: number }>();
  return r!.n;
}

async function rowsForOwner(): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE owner_subject = ? AND status != 'failed'")
    .bind(OWNER).first<{ n: number }>();
  return r!.n;
}

function statusCounts(res: Response[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const r of res) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}

beforeEach(async () => {
  for (const t of ["bookings", "config_booking_page", "tasks"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE owner_subject = ?`).bind(OWNER).run();
  }
  await saveBookingPage(env.DB, OWNER, {
    slug: "sr30", enabled: true,
    hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "10:00", end: "16:00" } as BusinessHours,
    horizon_days: 14, min_notice_minutes: 0, buffer_minutes: { before: 0, after: 0 },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ success: true, hostname: "localhost" }), { status: 200 }),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("SR-30 claim caps hold under concurrency", () => {
  it("control: sequential claims stop at the per-IP cap", async () => {
    const cal = new BarrierCalendar({ events: [] });
    const app = appWith(cal);
    const slots = await slotsOf(app);
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      statuses.push((await app.request("/book/sr30", claimBody(slots[i]!, "9.9.9.9"), ON)).status);
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429, 429, 429]);
    expect(await rowsForIp("9.9.9.9")).toBe(MAX_CLAIMS_PER_IP_24H);
  });

  it("SR-30: parallel claims from one IP stop at the cap inside the INSERT", async () => {
    const cal = new BarrierCalendar({ events: [] });
    const app = appWith(cal);
    const slots = await slotsOf(app);
    const readsBefore = cal.reads;
    cal.arm(8);
    const res = await Promise.all(
      slots.slice(0, 8).map((s) => app.request("/book/sr30", claimBody(s, "9.9.9.9"), ON)),
    );
    expect(statusCounts(res)).toEqual({ 201: MAX_CLAIMS_PER_IP_24H, 429: 8 - MAX_CLAIMS_PER_IP_24H });
    for (const r of res.filter((x) => x.status === 429)) {
      expect(await r.json()).toEqual({ error: "rate_limited" });
    }
    expect(await rowsForIp("9.9.9.9")).toBe(MAX_CLAIMS_PER_IP_24H);
    // Only five invitations went out from the owner's account.
    expect(cal.getCreated().filter((e) => e.attendees?.[0]?.email === "victim@example.com"))
      .toHaveLength(MAX_CLAIMS_PER_IP_24H);
    // One read per claim; the three refused at the INSERT never recompute
    // availability (no courtesy slot list on a 429).
    expect(cal.reads - readsBefore).toBe(8);
  });

  it("SR-30: parallel claims from many IPs stop at the page cap inside the INSERT", async () => {
    const cal = new BarrierCalendar({ events: [] });
    const app = appWith(cal);
    const slots = await slotsOf(app);
    expect(slots.length).toBeGreaterThanOrEqual(25);
    cal.arm(25);
    const res = await Promise.all(
      slots.slice(0, 25).map((s, i) => app.request("/book/sr30", claimBody(s, `10.0.0.${i + 1}`), ON)),
    );
    expect(statusCounts(res)).toEqual({ 201: MAX_CLAIMS_PER_PAGE_24H, 429: 25 - MAX_CLAIMS_PER_PAGE_24H });
    expect(await rowsForOwner()).toBe(MAX_CLAIMS_PER_PAGE_24H);
  });

  it("a capped claim answers 429, never a misleading 409", async () => {
    const cal = new BarrierCalendar({ events: [] });
    const app = appWith(cal);
    const slots = await slotsOf(app);
    for (let i = 0; i < MAX_CLAIMS_PER_IP_24H - 1; i++) {
      expect((await app.request("/book/sr30", claimBody(slots[i]!, "9.9.9.9"), ON)).status).toBe(201);
    }
    const readsBefore = cal.reads;
    cal.arm(2);
    const res = await Promise.all(
      [slots[10]!, slots[11]!].map((s) => app.request("/book/sr30", claimBody(s, "9.9.9.9"), ON)),
    );
    expect(statusCounts(res)).toEqual({ 201: 1, 429: 1 });
    const refused = res.find((r) => r.status === 429)!;
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(await rowsForIp("9.9.9.9")).toBe(MAX_CLAIMS_PER_IP_24H);
    expect(cal.reads - readsBefore).toBe(2);
  });
});
