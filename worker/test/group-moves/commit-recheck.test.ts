import { describe, it, expect, vi } from "vitest";
import { recheckGroupMove, matchRecheck, type RecheckParticipant } from "../../src/group-moves/commit-recheck";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";

const SLOT = { start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T01:00:00.000Z" };
const OWN = { start: "2026-11-24T23:00:00.000Z", end: "2026-11-25T00:00:00.000Z" };

function fakeCal(results: Record<string, FreeBusyResult>) {
  const queryFreeBusy = vi.fn(async (ids: string[], _w: { start: string; end: string }) => {
    const out = new Map<string, FreeBusyResult>();
    for (const id of ids) if (results[id]) out.set(id, results[id]!);
    return out;
  });
  return { queryFreeBusy };
}

const who = (...addresses: string[]): RecheckParticipant[] => addresses.map((address) => ({ address, seen: [] }));
// A tagger that is visibly not the address (tests only).
const tag = async (a: string) => `T(${a.trim().toLowerCase()})`;

describe("matchRecheck", () => {
  const event = {
    id: "e1",
    summary: "x",
    start: OWN.start,
    end: OWN.end,
    attendees: [
      { email: "me@x.com", self: true, responseStatus: "accepted" },
      { email: "A@x.com", responseStatus: "accepted" },
      { email: "b@x.com", responseStatus: "tentative" },
      { email: "d@x.com", responseStatus: "declined" },
      { email: "room@x.com", resource: true, responseStatus: "accepted" },
      { email: "new@x.com", responseStatus: "needsAction" },
    ],
  } as CalendarEvent;

  it("maps each snapshot entry to its live attendee by tag, carrying what the decision saw", async () => {
    const seen: [string, string][] = [["2026-11-25T00:00:00.000Z", "2026-11-25T00:30:00.000Z"]];
    const r = await matchRecheck(event, [{ p: "T(a@x.com)", busy: seen }, { p: "T(b@x.com)", busy: [] }], tag);
    expect(r).toEqual({
      ok: true,
      participants: [
        { address: "A@x.com", seen: [{ start: seen[0]![0], end: seen[0]![1] }] },
        { address: "b@x.com", seen: [] },
      ],
    });
  });

  it("a live attendee with no entry (added since the decision) is not read", async () => {
    const r = await matchRecheck(event, [{ p: "T(b@x.com)", busy: [] }], tag);
    expect(r.ok && r.participants.map((p) => p.address)).toEqual(["b@x.com"]);
  });

  it("an entry matching an attendee who has since declined is skipped", async () => {
    const r = await matchRecheck(event, [{ p: "T(d@x.com)", busy: [] }, { p: "T(b@x.com)", busy: [] }], tag);
    expect(r.ok && r.participants.map((p) => p.address)).toEqual(["b@x.com"]);
  });

  it("an entry matching nobody (removed, or the organiser's own, or a resource) is no_snapshot", async () => {
    expect(await matchRecheck(event, [{ p: "T(gone@x.com)", busy: [] }], tag)).toEqual({ ok: false, entries: 1 });
    expect((await matchRecheck(event, [{ p: "T(me@x.com)", busy: [] }], tag)).ok).toBe(false);
    expect((await matchRecheck(event, [{ p: "T(room@x.com)", busy: [] }], tag)).ok).toBe(false);
  });

  it("an empty snapshot reads nobody", async () => {
    expect(await matchRecheck(event, [], tag)).toEqual({ ok: true, participants: [] });
  });
});

describe("recheckGroupMove", () => {
  it("everyone free at the new slot: ok, one read over the new slot", async () => {
    const cal = fakeCal({ "a@x.com": { busy: [] }, "b@x.com": { busy: [{ start: "2026-11-25T02:00:00Z", end: "2026-11-25T03:00:00Z" }] } });
    const v = await recheckGroupMove(cal, { participants: who("a@x.com", "b@x.com"), slot: SLOT, own: OWN });
    expect(v).toEqual({ ok: true, participants: 2 });
    expect(cal.queryFreeBusy).toHaveBeenCalledTimes(1);
    expect(cal.queryFreeBusy).toHaveBeenCalledWith(["a@x.com", "b@x.com"], SLOT);
  });

  it("no participants: ok with no read at all", async () => {
    const cal = fakeCal({});
    expect(await recheckGroupMove(cal, { participants: [], slot: SLOT, own: OWN })).toEqual({ ok: true, participants: 0 });
    expect(cal.queryFreeBusy).not.toHaveBeenCalled();
  });

  it("busy new since the decision: stale, busy", async () => {
    const cal = fakeCal({
      "a@x.com": { busy: [] },
      "b@x.com": { busy: [{ start: "2026-11-25T00:30:00Z", end: "2026-11-25T00:45:00Z" }] },
    });
    expect(await recheckGroupMove(cal, { participants: who("a@x.com", "b@x.com"), slot: SLOT, own: OWN })).toEqual({
      ok: false, reason: "busy", participants: 2, busy: 1, unreadable: 0,
    });
  });

  it("busy the decision already saw (an attendee's movable chunk) is not a clash", async () => {
    const chunk = { start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T00:30:00.000Z" };
    const cal = fakeCal({ "a@x.com": { busy: [chunk] } });
    expect(await recheckGroupMove(cal, { participants: [{ address: "a@x.com", seen: [chunk] }], slot: SLOT, own: OWN }))
      .toEqual({ ok: true, participants: 1 });
  });

  it("busy reaching past what the decision saw clashes", async () => {
    const cal = fakeCal({ "a@x.com": { busy: [{ start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T00:45:00.000Z" }] } });
    const seen = [{ start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T00:30:00.000Z" }];
    expect(await recheckGroupMove(cal, { participants: [{ address: "a@x.com", seen }], slot: SLOT, own: OWN }))
      .toMatchObject({ ok: false, reason: "busy", busy: 1 });
  });

  it("busy covered only by the seen blocks and the own slot together is covered", async () => {
    // Slot 10:30-11:30; own 10:00-11:00; seen 11:00-11:30; busy 10:30-11:30.
    const slot = { start: "2026-11-25T00:30:00.000Z", end: "2026-11-25T01:30:00.000Z" };
    const own = { start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T01:00:00.000Z" };
    const seen = [{ start: "2026-11-25T01:00:00.000Z", end: "2026-11-25T01:30:00.000Z" }];
    const cal = fakeCal({ "a@x.com": { busy: [{ start: slot.start, end: slot.end }] } });
    expect((await recheckGroupMove(cal, { participants: [{ address: "a@x.com", seen }], slot, own })).ok).toBe(true);
  });

  it("another participant's seen blocks don't cover this one's busy", async () => {
    const block = { start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T00:30:00.000Z" };
    const cal = fakeCal({ "a@x.com": { busy: [] }, "b@x.com": { busy: [block] } });
    expect((await recheckGroupMove(cal, {
      participants: [{ address: "a@x.com", seen: [block] }, { address: "b@x.com", seen: [] }],
      slot: SLOT,
      own: OWN,
    })).ok).toBe(false);
  });

  it("busy that only touches the slot's edges is not a clash", async () => {
    const cal = fakeCal({ "a@x.com": { busy: [{ start: "2026-11-25T01:00:00Z", end: "2026-11-25T02:00:00Z" }] } });
    expect((await recheckGroupMove(cal, { participants: who("a@x.com"), slot: SLOT, own: OWN })).ok).toBe(true);
  });

  it("an errored or missing participant: stale, unreadable", async () => {
    const cal = fakeCal({ "a@x.com": { error: "notFound" } });
    expect(await recheckGroupMove(cal, { participants: who("a@x.com", "b@x.com"), slot: SLOT, own: OWN })).toEqual({
      ok: false, reason: "unreadable", participants: 2, busy: 0, unreadable: 2,
    });
  });

  it("a transient (retryable) result: stale, read_failed", async () => {
    const cal = fakeCal({ "a@x.com": { error: "freebusy_http_503", retryable: true } });
    expect(await recheckGroupMove(cal, { participants: who("a@x.com"), slot: SLOT, own: OWN })).toMatchObject({
      ok: false, reason: "read_failed",
    });
  });

  it("a thrown read: stale, read_failed (never throws)", async () => {
    const cal = { queryFreeBusy: vi.fn(async () => { throw new Error("boom"); }) };
    expect(await recheckGroupMove(cal, { participants: who("a@x.com"), slot: SLOT, own: OWN })).toEqual({
      ok: false, reason: "read_failed", participants: 1, busy: 0, unreadable: 0,
    });
  });

  it("an unparseable busy block fails closed (busy)", async () => {
    const cal = fakeCal({ "a@x.com": { busy: [{ start: "garbage", end: "2026-11-25T00:30:00Z" }] } });
    expect(await recheckGroupMove(cal, { participants: who("a@x.com"), slot: SLOT, own: OWN })).toMatchObject({ ok: false, reason: "busy" });
  });

  describe("the meeting's own current interval (free/busy has no event ids)", () => {
    // New slot 10:30-11:30 overlaps the meeting's own current slot 10:00-11:00.
    const slot = { start: "2026-11-25T00:30:00.000Z", end: "2026-11-25T01:30:00.000Z" };
    const own = { start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T01:00:00.000Z" };

    it("an attendee whose only busy is the meeting itself is free", async () => {
      const cal = fakeCal({ "a@x.com": { busy: [{ start: own.start, end: own.end }] } });
      expect(await recheckGroupMove(cal, { participants: who("a@x.com"), slot, own })).toEqual({ ok: true, participants: 1 });
    });

    it("a block merged with the meeting that reaches past it into the new slot still clashes", async () => {
      const cal = fakeCal({ "a@x.com": { busy: [{ start: own.start, end: "2026-11-25T01:15:00.000Z" }] } });
      expect(await recheckGroupMove(cal, { participants: who("a@x.com"), slot, own })).toMatchObject({ ok: false, reason: "busy", busy: 1 });
    });

    it("a block inside the old slot is excluded too (the documented blind spot: a double booking there)", async () => {
      const cal = fakeCal({ "a@x.com": { busy: [{ start: "2026-11-25T00:40:00.000Z", end: "2026-11-25T00:50:00.000Z" }] } });
      expect((await recheckGroupMove(cal, { participants: who("a@x.com"), slot, own })).ok).toBe(true);
    });

    it("a slot that doesn't overlap the old one excludes nothing", async () => {
      const cal = fakeCal({ "a@x.com": { busy: [{ start: SLOT.start, end: SLOT.end }] } });
      expect((await recheckGroupMove(cal, {
        participants: who("a@x.com"),
        slot: SLOT,
        own: { start: "2026-11-24T20:00:00.000Z", end: "2026-11-24T21:00:00.000Z" },
      })).ok).toBe(false);
    });
  });
});
