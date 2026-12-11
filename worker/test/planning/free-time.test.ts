// Direct tests of the shared free-time primitive (planning/free-time.ts) that
// computeBookableSlots, computeAvailabilityWindows and meeting find build on.
import { describe, expect, it } from "vitest";
import { freeTime, placementWindows, slotStarts } from "../../src/planning/free-time";
import type { BusinessHours } from "../../src/planning/solver-contract";

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse("2026-03-02T00:00:00Z"); // a Monday, UTC midnight
const WEEKDAYS: BusinessHours = { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" };

const base = {
  tz: "UTC",
  hours: WEEKDAYS,
  nowMs: T0,
  minNoticeMinutes: 0,
  windowStartMs: T0,
  windowEndMs: T0 + 24 * H,
  busy: [],
};

describe("freeTime", () => {
  it("is empty for an empty window", () => {
    expect(freeTime({ ...base, windowEndMs: T0 })).toEqual([]);
    expect(freeTime({ ...base, windowEndMs: T0 - H })).toEqual([]);
  });

  it("is empty when the notice floor is past the window end", () => {
    expect(freeTime({ ...base, minNoticeMinutes: 25 * 60 })).toEqual([]);
  });

  it("is empty when the hours never overlap the window", () => {
    // Saturday only, over a Monday window.
    expect(freeTime({ ...base, hours: { days: ["sat"], start: "09:00", end: "17:00" } })).toEqual([]);
  });

  it("is the hours inside the window, floored at now + notice", () => {
    expect(freeTime(base)).toEqual([{ s: T0 + 9 * H, e: T0 + 17 * H }]);
    expect(freeTime({ ...base, nowMs: T0 + 10 * H, minNoticeMinutes: 7 })).toEqual([
      { s: T0 + 10 * H + 7 * MIN, e: T0 + 17 * H },
    ]);
  });

  it("subtracts busy blocks", () => {
    const busy = [{ s: T0 + 11 * H + 10 * MIN, e: T0 + 11 * H + 50 * MIN }];
    expect(freeTime({ ...base, busy })).toEqual([
      { s: T0 + 9 * H, e: T0 + 11 * H + 10 * MIN },
      { s: T0 + 11 * H + 50 * MIN, e: T0 + 17 * H },
    ]);
  });

  it("pads each busy block by before+after on BOTH sides (the W1 rule)", () => {
    const busy = [{ s: T0 + 12 * H, e: T0 + 13 * H }];
    expect(freeTime({ ...base, busy, bufferBeforeMinutes: 10, bufferAfterMinutes: 5 })).toEqual([
      { s: T0 + 9 * H, e: T0 + 12 * H - 15 * MIN },
      { s: T0 + 13 * H + 15 * MIN, e: T0 + 17 * H },
    ]);
  });
});

describe("slotStarts", () => {
  it("offers starts on the local step grid whose whole meeting fits", () => {
    const free = [{ s: T0 + 9 * H + 5 * MIN, e: T0 + 10 * H + 30 * MIN }];
    expect(slotStarts(free, 30, 30, "UTC")).toEqual([
      "2026-03-02T09:30:00.000Z",
      "2026-03-02T10:00:00.000Z",
    ]);
  });

  it("uses the LOCAL grid, not the UTC one", () => {
    // Kathmandu is +05:45: local 09:00 is 03:15Z.
    const free = [{ s: Date.parse("2026-03-02T03:00:00Z"), e: Date.parse("2026-03-02T04:15:00Z") }];
    expect(slotStarts(free, 30, 30, "Asia/Kathmandu")).toEqual([
      "2026-03-02T03:15:00.000Z",
      "2026-03-02T03:45:00.000Z",
    ]);
  });

  it("is empty for no free time", () => {
    expect(slotStarts([], 30, 30, "UTC")).toEqual([]);
  });
});

describe("placementWindows", () => {
  it("reserves a quarter-rounded 30 minutes for a 25-minute meeting", () => {
    // 25 minutes of quarter-aligned room is not enough: the solver reserves 30.
    expect(placementWindows([{ s: T0 + 9 * H, e: T0 + 9 * H + 25 * MIN }], 25)).toEqual([]);
    // A raw 29-minute gap rounds inward to 15 minutes: dropped too.
    expect(placementWindows([{ s: T0 + 9 * H + 1 * MIN, e: T0 + 9 * H + 30 * MIN }], 25)).toEqual([]);
    // Exactly 30 quarter-aligned minutes holds it.
    expect(placementWindows([{ s: T0 + 9 * H, e: T0 + 9 * H + 30 * MIN }], 25)).toEqual([
      { s: T0 + 9 * H, e: T0 + 9 * H + 30 * MIN },
    ]);
  });

  it("rounds each window inward to the quarter grid", () => {
    expect(placementWindows([{ s: T0 + 9 * H + 7 * MIN, e: T0 + 10 * H + 50 * MIN }], 60)).toEqual([
      { s: T0 + 9 * H + 15 * MIN, e: T0 + 10 * H + 45 * MIN },
    ]);
  });

  it("is empty for no free time", () => {
    expect(placementWindows([], 30)).toEqual([]);
  });
});
