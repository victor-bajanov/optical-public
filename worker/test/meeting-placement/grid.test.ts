// Card M7, grid (plan "Search" step 3, "Shared placement core", D12): the
// candidate starts are each participant's free time in their OWN tz and hours,
// intersected, then projected to 15-minute starts on the requester's grid.
import { describe, expect, it } from "vitest";
import type { BusinessHours } from "../../src/planning/solver-contract";
import {
  candidateGrid,
  findSharedMeetings,
  type GridParticipant,
  type GridRequest,
} from "../../src/meeting-placement/grid";
import { MATRIX_ZONES, addDays, local, transitions, wall, weekContaining } from "../tz-matrix/zones";

const WEEKDAYS: BusinessHours = { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" };
const EVERY_DAY: BusinessHours = {
  days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
  start: "09:00",
  end: "17:00",
};

// Mon 2026-11-09, UTC. London is GMT, New York EST (UTC−5).
const MONDAY = { start: "2026-11-09T00:00:00.000Z", end: "2026-11-10T00:00:00.000Z" };
const LONG_AGO = Date.parse("2026-11-01T00:00:00Z");

function req(over: Partial<GridRequest>): GridRequest {
  return {
    subject: { kind: "new" },
    window: MONDAY,
    durationMinutes: 30,
    nowMs: LONG_AGO,
    minNoticeMinutes: 0,
    requester: { tz: "UTC", hours: null },
    participants: [],
    ...over,
  };
}

function optical(key: string, tz: string, hours: BusinessHours | null, over: Partial<GridParticipant> = {}): GridParticipant {
  return { key, kind: "optical", tz, hours, busy: [], ownedMovable: [], ...over } as GridParticipant;
}

/** ISO starts every 15 min in [from, to] inclusive (UTC instants). */
function quarters(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 15 * 60_000) out.push(new Date(t).toISOString());
  return out;
}

describe("candidateGrid: hard filter per participant", () => {
  it("applies each participant's own tz and hours (London ∩ New York)", () => {
    // London 09–17 = 09:00–17:00Z; New York 09–17 = 14:00–22:00Z. Overlap
    // 14:00–17:00Z, so 30-min starts 14:00 … 16:30Z. Load-bearing: the
    // engine's business-hours floor exempts pinned_at tasks (substrate useBh),
    // so nothing downstream would reject an out-of-hours pin.
    const grid = candidateGrid(req({
      requester: { tz: "Europe/London", hours: WEEKDAYS },
      participants: [
        optical("a@x", "Europe/London", WEEKDAYS),
        optical("b@x", "America/New_York", WEEKDAYS),
      ],
    }));
    expect(grid).toEqual(quarters("2026-11-09T14:00:00Z", "2026-11-09T16:30:00Z"));
  });

  it("an Optical participant's null hours leave every time open", () => {
    const grid = candidateGrid(req({
      requester: { tz: "UTC", hours: null },
      participants: [optical("a@x", "UTC", null)],
    }));
    expect(grid).toEqual(quarters("2026-11-09T00:00:00Z", "2026-11-09T23:30:00Z"));
  });

  it("calendar-only participants use the requester's hours and tz", () => {
    const grid = candidateGrid(req({
      requester: { tz: "America/New_York", hours: WEEKDAYS },
      participants: [
        optical("req@x", "America/New_York", WEEKDAYS),
        { key: "c@ext", kind: "calendar_only", busy: [] },
      ],
    }));
    expect(grid).toEqual(quarters("2026-11-09T14:00:00Z", "2026-11-09T21:30:00Z"));
    // Alone, a calendar-only participant is still bounded by the requester's hours.
    const alone = candidateGrid(req({
      requester: { tz: "America/New_York", hours: WEEKDAYS },
      participants: [{ key: "c@ext", kind: "calendar_only", busy: [] }],
    }));
    expect(alone).toEqual(quarters("2026-11-09T14:00:00Z", "2026-11-09T21:30:00Z"));
  });

  it("subtracts busy and projects off-grid edges to 15-minute starts", () => {
    const grid = candidateGrid(req({
      window: { start: "2026-11-09T09:00:00Z", end: "2026-11-09T12:00:00Z" },
      participants: [
        optical("a@x", "UTC", null, { busy: [{ start: "2026-11-09T09:00:00Z", end: "2026-11-09T10:07:00Z" }] }),
        { key: "c@ext", kind: "calendar_only", busy: [{ start: "2026-11-09T11:20:00Z", end: "2026-11-09T11:40:00Z" }] },
      ],
    }));
    // Free 10:07–11:20 and 11:40–12:00: starts 10:15 … 10:45 (ends ≤ 11:20);
    // nothing in 11:40–12:00 (the next quarter, 11:45, would end 12:15).
    expect(grid).toEqual(quarters("2026-11-09T10:15:00Z", "2026-11-09T10:45:00Z"));
  });

  it("projects to the REQUESTER's local 15-minute grid (off-grid zone)", () => {
    // Kathmandu is UTC+5:45; its local quarters are :00/:15/:30/:45 local,
    // which are also UTC quarters. Start the window off-grid.
    const grid = candidateGrid(req({
      window: { start: "2026-11-09T04:20:00Z", end: "2026-11-09T05:30:00Z" },
      requester: { tz: "Asia/Kathmandu", hours: null },
      participants: [optical("a@x", "Asia/Kathmandu", null)],
    }));
    expect(grid).toEqual(quarters("2026-11-09T04:30:00Z", "2026-11-09T05:00:00Z"));
    for (const s of grid) expect(local(Date.parse(s), "Asia/Kathmandu").time.slice(3) as string).toMatch(/^(00|15|30|45)$/);
  });

  it("holds each zone's hours across a DST transition (tz matrix)", () => {
    let checked = 0;
    for (const tz of MATRIX_ZONES) {
      const tr = transitions(tz, 2026)[0];
      if (!tr) continue;
      const week = weekContaining(tr.atMs, tz);
      const grid = candidateGrid(req({
        window: week,
        nowMs: 0,
        durationMinutes: 60,
        requester: { tz: "UTC", hours: null },
        participants: [optical("a@x", tz, EVERY_DAY)],
      }));
      // Oracle: every local date of the week, wall 09:00 … 16:00 in quarters.
      const want: string[] = [];
      const monday = local(Date.parse(week.start), tz).date;
      for (let d = 0; d < 7; d++) {
        const date = addDays(monday, d);
        for (let m = 9 * 60; m <= 16 * 60; m += 15) {
          const hhmm = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
          want.push(new Date(wall(date, hhmm, tz)).toISOString());
        }
      }
      expect(grid, tz).toEqual(want);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });
});

describe("candidateGrid: min notice", () => {
  it("offers no start before now + minNoticeMinutes", () => {
    const nowMs = Date.parse("2026-11-09T10:05:00Z");
    const grid = candidateGrid(req({
      nowMs,
      minNoticeMinutes: 60,
      participants: [optical("a@x", "UTC", null)],
    }));
    expect(grid[0]).toBe("2026-11-09T11:15:00.000Z");
    for (const s of grid) expect(Date.parse(s)).toBeGreaterThanOrEqual(nowMs + 60 * 60_000);
  });
});

describe("candidateGrid: the existing subject", () => {
  const subject = {
    kind: "existing" as const,
    iCalUID: "uid-subject",
    currentStart: "2026-11-09T10:00:00Z",
    currentEnd: "2026-11-09T10:30:00Z",
  };
  const window = { start: "2026-11-09T09:00:00Z", end: "2026-11-09T12:00:00Z" };

  it("frees the meeting's own current slot for every participant", () => {
    const grid = candidateGrid(req({
      subject,
      window,
      participants: [
        // The organiser: the meeting is an owned movable task, not busy.
        optical("org@x", "UTC", null, { ownedMovable: [{ iCalUID: "uid-subject", start: subject.currentStart, end: subject.currentEnd }] }),
        // An Optical attendee: their copy is an external_pinned block.
        optical("att@x", "UTC", null, { busy: [{ start: subject.currentStart, end: subject.currentEnd, iCalUID: "uid-subject" }] }),
        // A calendar-only attendee: free/busy carries no identity.
        { key: "c@ext", kind: "calendar_only", busy: [{ start: subject.currentStart, end: subject.currentEnd }] },
      ],
    }));
    expect(grid).toEqual(quarters("2026-11-09T09:00:00Z", "2026-11-09T11:30:00Z"));
  });

  it("keeps a calendar-only participant's OTHER conflict inside the current slot busy", () => {
    // Their free/busy shows the subject plus a separate 10:15–10:30 conflict
    // (here unmerged). Only the block exactly equal to the subject is freed.
    const grid = candidateGrid(req({
      subject,
      window,
      participants: [
        { key: "c@ext", kind: "calendar_only", busy: [
          { start: subject.currentStart, end: subject.currentEnd },
          { start: "2026-11-09T10:15:00Z", end: "2026-11-09T10:30:00Z" },
        ] },
      ],
    }));
    expect(grid).not.toContain("2026-11-09T10:15:00.000Z");
    // The stay-put start is still offered.
    expect(grid).toContain("2026-11-09T10:00:00.000Z");
    // A conflict that is the only block over part of the slot stays busy too.
    const lone = candidateGrid(req({
      subject,
      window,
      participants: [{ key: "c@ext", kind: "calendar_only", busy: [{ start: "2026-11-09T10:15:00Z", end: "2026-11-09T10:30:00Z" }] }],
    }));
    expect(lone).not.toContain("2026-11-09T10:15:00.000Z");
  });

  it("includes the stay-put slot even when the hard filter rejects it", () => {
    // Every participant is out of hours at 10:00Z, and min notice has passed:
    // the meeting may still always stay where it is.
    const grid = candidateGrid(req({
      subject,
      window,
      nowMs: Date.parse("2026-11-09T09:55:00Z"),
      minNoticeMinutes: 60,
      requester: { tz: "UTC", hours: { days: ["mon"], start: "11:00", end: "12:00" } },
      participants: [optical("org@x", "UTC", { days: ["mon"], start: "11:00", end: "12:00" })],
    }));
    expect(grid).toEqual([
      "2026-11-09T10:00:00.000Z",
      ...quarters("2026-11-09T11:00:00Z", "2026-11-09T11:30:00Z"),
    ]);
  });

  it("stayPut:false (a displaced meeting, G-D5): the current start is not a candidate, even where everyone is free", () => {
    // The same three participants as the first test: the hard filter frees the
    // meeting's own slot for all of them, so only stayPut removes 10:00.
    const participants: GridParticipant[] = [
      optical("org@x", "UTC", null, { ownedMovable: [{ iCalUID: "uid-subject", start: subject.currentStart, end: subject.currentEnd }] }),
      optical("att@x", "UTC", null, { busy: [{ start: subject.currentStart, end: subject.currentEnd, iCalUID: "uid-subject" }] }),
      { key: "c@ext", kind: "calendar_only", busy: [{ start: subject.currentStart, end: subject.currentEnd }] },
    ];
    const grid = candidateGrid(req({ subject: { ...subject, stayPut: false }, window, participants }));
    expect(grid).toEqual(quarters("2026-11-09T09:00:00Z", "2026-11-09T11:30:00Z").filter((s) => s !== "2026-11-09T10:00:00.000Z"));
    // The neighbours overlap the old slot but are real moves: still offered.
    expect(grid).toContain("2026-11-09T09:45:00.000Z");
    expect(grid).toContain("2026-11-09T10:15:00.000Z");
  });

  it("stayPut:false: the stay-put rule adds nothing when the hard filter rejects the current slot", () => {
    const grid = candidateGrid(req({
      subject: { ...subject, stayPut: false },
      window,
      nowMs: Date.parse("2026-11-09T09:55:00Z"),
      minNoticeMinutes: 60,
      requester: { tz: "UTC", hours: { days: ["mon"], start: "11:00", end: "12:00" } },
      participants: [optical("org@x", "UTC", { days: ["mon"], start: "11:00", end: "12:00" })],
    }));
    expect(grid).toEqual(quarters("2026-11-09T11:00:00Z", "2026-11-09T11:30:00Z"));
  });

  it("stayPut:false matches the current start by instant, whatever its spelling", () => {
    const grid = candidateGrid(req({
      subject: { ...subject, currentStart: "2026-11-09T21:00:00+11:00", currentEnd: "2026-11-09T21:30:00+11:00", stayPut: false },
      window,
      participants: [optical("org@x", "UTC", null)],
    }));
    expect(grid).not.toContain("2026-11-09T10:00:00.000Z");
    expect(grid).toHaveLength(quarters("2026-11-09T09:00:00Z", "2026-11-09T11:30:00Z").length - 1);
  });

  it("stayPut:false with an off-grid current start: nothing is offered at it; the grid starts around it are moves", () => {
    const grid = candidateGrid(req({
      subject: { ...subject, currentStart: "2026-11-09T10:10:00Z", currentEnd: "2026-11-09T10:40:00Z", stayPut: false },
      window,
      participants: [optical("org@x", "UTC", null)],
    }));
    expect(grid).toEqual(quarters("2026-11-09T09:00:00Z", "2026-11-09T11:30:00Z"));
  });

  it("stayPut:true is the default: the same grid as leaving it out", () => {
    const base = {
      window,
      nowMs: Date.parse("2026-11-09T09:55:00Z"),
      minNoticeMinutes: 60,
      requester: { tz: "UTC", hours: { days: ["mon" as const], start: "11:00", end: "12:00" } },
      participants: [optical("org@x", "UTC", { days: ["mon"], start: "11:00", end: "12:00" })],
    };
    const explicit = candidateGrid(req({ ...base, subject: { ...subject, stayPut: true } }));
    expect(explicit).toEqual(candidateGrid(req({ ...base, subject })));
    expect(explicit).toContain("2026-11-09T10:00:00.000Z");
  });

  it("a new subject has no stay-put slot", () => {
    const grid = candidateGrid(req({
      window,
      participants: [optical("a@x", "UTC", null, { busy: [{ start: subject.currentStart, end: subject.currentEnd, iCalUID: "uid-subject" }] })],
    }));
    expect(grid).not.toContain("2026-11-09T10:00:00.000Z");
  });
});

describe("shared meetings between participants (D12)", () => {
  const shared = { start: "2026-11-09T10:00:00Z", end: "2026-11-09T11:00:00Z" };
  const window = { start: "2026-11-09T09:00:00Z", end: "2026-11-09T12:00:00Z" };
  const organiser = optical("org@x", "UTC", null, { ownedMovable: [{ iCalUID: "uid-s", ...shared }] });
  const attendee = optical("att@x", "UTC", null, { busy: [{ ...shared, iCalUID: "uid-s" }] });

  it("a meeting organised by one Optical participant is not busy for an Optical attendee", () => {
    const grid = candidateGrid(req({ window, participants: [organiser, attendee] }));
    expect(grid).toEqual(quarters("2026-11-09T09:00:00Z", "2026-11-09T11:30:00Z"));
  });

  it("stays busy for a calendar-only participant with the same iCalUID", () => {
    const grid = candidateGrid(req({
      window,
      participants: [organiser, { key: "c@ext", kind: "calendar_only", busy: [{ ...shared, iCalUID: "uid-s" }] }],
    }));
    expect(grid).toEqual([
      ...quarters("2026-11-09T09:00:00Z", "2026-11-09T09:30:00Z"),
      ...quarters("2026-11-09T11:00:00Z", "2026-11-09T11:30:00Z"),
    ]);
  });

  it("stays busy for the attendee when the organiser is not in the find", () => {
    const grid = candidateGrid(req({ window, participants: [attendee] }));
    expect(grid).not.toContain("2026-11-09T10:00:00.000Z");
  });

  it("a frozen shared meeting (cycle back-edge, limited organiser) stays busy", () => {
    const grid = candidateGrid(req({
      window,
      participants: [organiser, attendee],
      frozenShared: new Set(["uid-s"]),
    }));
    expect(grid).not.toContain("2026-11-09T10:00:00.000Z");
  });

  it("findSharedMeetings matches by iCalUID, Optical attendees only, deterministic", () => {
    const other = optical("b@x", "UTC", null, {
      busy: [{ ...shared, iCalUID: "uid-s" }, { ...shared, iCalUID: "uid-t" }],
      ownedMovable: [{ iCalUID: "uid-u", ...shared }],
    });
    const third = optical("a@x", "UTC", null, { busy: [{ ...shared, iCalUID: "uid-u" }] });
    const result = findSharedMeetings([
      organiser,
      attendee,
      other,
      third,
      { key: "c@ext", kind: "calendar_only", busy: [{ ...shared, iCalUID: "uid-s" }] },
    ]);
    expect(result).toEqual([
      { iCalUID: "uid-s", organiser: "org@x", attendees: ["att@x", "b@x"] },
      { iCalUID: "uid-u", organiser: "b@x", attendees: ["a@x"] },
    ]);
  });
});
