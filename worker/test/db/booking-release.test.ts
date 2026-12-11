// SR-31 (plan internal design notes §3): the owner-side and
// webhook-side release queries. stampGoneEvents starts the decline sweep's
// grace clock on every confirmed booking-page row whose event the provider
// reports gone; getBookingForOwner is the owner-scoped read cancelBooking uses.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { claimSlot, confirmBooking, markCancelPending, markCancelled } from "../../src/db/bookings";
import { stampGoneEvents, getBookingForOwner } from "../../src/db/booking-release";

const OWNER = "booking-release-owner@org";
const OTHER = "booking-release-other@org";
const NOW_ISO = "2026-09-01T00:00:00Z";

let slot = 0;
/** A claimed row on its own half-hour, so fixtures never collide. */
async function claim(owner = OWNER, over: Partial<Parameters<typeof claimSlot>[1]> = {}): Promise<string> {
  const start = new Date(Date.UTC(2026, 9, 1) + slot++ * 3_600_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const c = await claimSlot(env.DB, {
    ownerSubject: owner, slug: "rel", startUtc: start.toISOString(), endUtc: end.toISOString(),
    durationMinutes: 30, bookerName: "Sam", bookerEmail: "sam@x.com", bookerNote: null,
    ipHash: "ip", guardStartUtc: start.toISOString(), guardEndUtc: end.toISOString(),
    now: new Date("2026-08-31T00:00:00Z"), locationKind: "meet", locationDetail: null, ...over,
  });
  if (!c) throw new Error("fixture slot collided");
  return c.id;
}

async function confirmed(eventId: string, owner = OWNER, over: Partial<Parameters<typeof claimSlot>[1]> = {}): Promise<string> {
  const id = await claim(owner, over);
  await confirmBooking(env.DB, id, eventId, new Date("2026-08-31T00:01:00Z"));
  return id;
}

async function row(id: string) {
  return env.DB.prepare("SELECT status, cancel_pending_at FROM bookings WHERE id = ?")
    .bind(id).first<{ status: string; cancel_pending_at: string | null }>();
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM bookings WHERE owner_subject IN (?, ?)").bind(OWNER, OTHER).run();
});

describe("stampGoneEvents", () => {
  it("stamps only that owner's confirmed, non-poll, unstamped rows for the gone ids, and returns the count", async () => {
    const hit = await confirmed("ev-hit");
    const other = await confirmed("ev-other-owner", OTHER);
    const poll = await confirmed("ev-poll", OWNER, { pollId: "poll-1" });
    const reserving = await claim();
    const cancelled = await confirmed("ev-cancelled");
    await markCancelled(env.DB, cancelled, "2026-08-31T00:02:00Z");
    const untouched = await confirmed("ev-not-gone");

    const n = await stampGoneEvents(env.DB, OWNER, ["ev-hit", "ev-other-owner", "ev-poll", "ev-cancelled", "ev-unknown"], NOW_ISO);
    expect(n).toBe(1);
    expect(await row(hit)).toEqual({ status: "confirmed", cancel_pending_at: NOW_ISO });
    for (const id of [other, poll, reserving, cancelled, untouched]) {
      expect((await row(id))!.cancel_pending_at).toBeNull();
    }
  });

  it("never resets a stamp that is already running", async () => {
    const id = await confirmed("ev-stamped");
    await markCancelPending(env.DB, id, OWNER, "ev-stamped", "2026-08-31T23:00:00Z");
    expect(await stampGoneEvents(env.DB, OWNER, ["ev-stamped"], NOW_ISO)).toBe(0);
    expect((await row(id))!.cancel_pending_at).toBe("2026-08-31T23:00:00Z");
  });

  it("stores the canonical second-precision instant", async () => {
    const id = await confirmed("ev-ms");
    await stampGoneEvents(env.DB, OWNER, ["ev-ms"], "2026-09-01T00:00:00.000Z");
    expect((await row(id))!.cancel_pending_at).toBe(NOW_ISO);
  });

  it("handles more ids than one statement can bind (chunked)", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) ids.push(await confirmed(`ev-bulk-${i}`));
    const gone = ids.map((_, i) => `ev-bulk-${i}`);
    expect(await stampGoneEvents(env.DB, OWNER, gone, NOW_ISO)).toBe(120);
    for (const id of ids) expect((await row(id))!.cancel_pending_at).toBe(NOW_ISO);
  });

  it("an empty list writes nothing", async () => {
    expect(await stampGoneEvents(env.DB, OWNER, [], NOW_ISO)).toBe(0);
  });
});

describe("getBookingForOwner", () => {
  it("returns the owner's own row and null for another owner's or an unknown id", async () => {
    const mine = await confirmed("ev-mine");
    const theirs = await confirmed("ev-theirs", OTHER);
    expect(await getBookingForOwner(env.DB, OWNER, mine)).toMatchObject({ id: mine, owner_subject: OWNER, google_event_id: "ev-mine" });
    expect(await getBookingForOwner(env.DB, OWNER, theirs)).toBeNull();
    expect(await getBookingForOwner(env.DB, OWNER, "no-such-id")).toBeNull();
  });
});
