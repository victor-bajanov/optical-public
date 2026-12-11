// Card M4 test 4: width_p is what ONE meeting can cost a person in fit and
// displacement, from their effective `meeting` context config and weights,
// with no solve. Drops are not in it (they are the policy's first key).
import { describe, expect, it } from "vitest";
import type { ContextConfig, Weights } from "../../src/planning/solver-contract";
import { meetingFitAt, meetingWidth } from "../../src/meeting-placement/bounds";

const MEETING: ContextConfig = {
  context: "meeting",
  fit_curve: { peak_start: "10:00", peak_end: "11:00", falloff_end: "17:00" },
  max_minutes_per_day: null,
  max_contiguous_minutes: null,
  over_daily_cap_penalty_per_15min: 0,
  over_streak_cap_penalty_per_15min: 0,
};

const WEIGHTS: Weights = {
  time_of_day_fit_per_15min: 5,
  churn_per_15min_moved: 50,
  priority_unit: 1,
  base_drop_penalty: 200,
};

describe("meetingFitAt", () => {
  it("prices the meeting's own fit in objective units, as the engine does", () => {
    // 10:00 UTC, 30 min, tz UTC: inside the peak, raw 0.
    expect(meetingFitAt(MEETING, WEIGHTS, "2026-11-09T10:00:00Z", 30, "UTC")).toBe(0);
    // 18:00 local, past falloff_end: both quarters and the end point score 100
    // → raw 300 × 5.
    expect(meetingFitAt(MEETING, WEIGHTS, "2026-11-09T18:00:00Z", 30, "UTC")).toBe(1500);
    // 00:00: the pre-peak ramp from midnight, 100 + 98 + 95 = 293 raw.
    expect(meetingFitAt(MEETING, WEIGHTS, "2026-11-09T00:00:00Z", 30, "UTC")).toBe(1465);
  });

  it("reads time of day in the person's own tz", () => {
    // 23:00Z is 10:00 in Sydney (UTC+11 in November): the peak.
    expect(meetingFitAt(MEETING, WEIGHTS, "2026-11-08T23:00:00Z", 30, "Australia/Sydney")).toBe(0);
  });
});

describe("meetingWidth", () => {
  const window = { start: "2026-11-09T00:00:00Z", end: "2026-11-10T00:00:00Z" };

  it("is (worst − best meeting fit over the window) + churn of durationMinutes", () => {
    // best 0 (10:00), worst raw 300 × 5 = 1500; churn 30/15 × 50 = 100.
    expect(meetingWidth({ meeting: MEETING, weights: WEIGHTS, window, durationMinutes: 30, tz: "UTC", businessHours: null }))
      .toBe(1600);
  });

  it("does not include drops", () => {
    const heavy = { ...WEIGHTS, base_drop_penalty: 100_000, priority_unit: 500 };
    expect(meetingWidth({ meeting: MEETING, weights: heavy, window, durationMinutes: 30, tz: "UTC", businessHours: null }))
      .toBe(1600);
  });

  it("only considers starts whose meeting fits inside the window", () => {
    // 10:00–11:00 window, 30 min: starts 10:00, 10:15, 10:30, all in the peak
    // (raw 0, the end point at ≤ 11:00 too) → fit range 0, width = churn only.
    const narrow = { start: "2026-11-09T10:00:00Z", end: "2026-11-09T11:00:00Z" };
    expect(meetingWidth({ meeting: MEETING, weights: WEIGHTS, window: narrow, durationMinutes: 30, tz: "UTC", businessHours: null }))
      .toBe(100);
  });

  it("is 0 when both weights are 0", () => {
    const zero = { ...WEIGHTS, time_of_day_fit_per_15min: 0, churn_per_15min_moved: 0 };
    expect(meetingWidth({ meeting: MEETING, weights: zero, window, durationMinutes: 30, tz: "UTC", businessHours: null }))
      .toBe(0);
  });

  it("has no fit term when the window holds no start", () => {
    const tiny = { start: "2026-11-09T10:00:00Z", end: "2026-11-09T10:15:00Z" };
    expect(meetingWidth({ meeting: MEETING, weights: WEIGHTS, window: tiny, durationMinutes: 30, tz: "UTC", businessHours: null }))
      .toBe(100);
  });

  describe("over the person's business hours only", () => {
    const week = { start: "2026-11-09T00:00:00Z", end: "2026-11-16T00:00:00Z" }; // Mon–Mon
    const hours = { days: ["mon", "tue", "wed", "thu", "fri"] as const, start: "09:00", end: "17:00" };
    const flat: ContextConfig = {
      ...MEETING,
      fit_curve: { peak_start: "09:00", peak_end: "17:00", falloff_end: "17:00" },
    };

    it("a curve flat over the hours gives width = the churn term only", () => {
      expect(meetingWidth({
        meeting: flat, weights: WEIGHTS, window: week, durationMinutes: 30, tz: "UTC",
        businessHours: { ...hours, days: [...hours.days] },
      })).toBe(100);
    });

    it("an out-of-hours peak does not change it", () => {
      const early: ContextConfig = {
        ...MEETING,
        fit_curve: { peak_start: "06:00", peak_end: "07:00", falloff_end: "08:00" },
      };
      // Every in-hours start scores raw 300 (past falloff_end): range 0.
      expect(meetingWidth({
        meeting: early, weights: WEIGHTS, window: week, durationMinutes: 30, tz: "UTC",
        businessHours: { ...hours, days: [...hours.days] },
      })).toBe(100);
    });

    it("excludes starts whose meeting would run past the hours' end", () => {
      // Peak to 16:00 then falloff to 17:00. A 60-min meeting at 16:00 ends at
      // 17:00 (in hours, raw 0+25+50+75 + end 100 = 250); 16:15 would overrun.
      const ramp: ContextConfig = {
        ...MEETING,
        fit_curve: { peak_start: "09:00", peak_end: "16:00", falloff_end: "17:00" },
      };
      expect(meetingWidth({
        meeting: ramp, weights: WEIGHTS, window: week, durationMinutes: 60, tz: "UTC",
        businessHours: { ...hours, days: [...hours.days] },
      })).toBe(250 * 5 + 4 * 50);
    });

    it("reads the hours' days in the person's tz", () => {
      // Sat 09:00 Sydney is Fri 22:00 UTC. With Saturday-only hours in Sydney,
      // a flat Sydney 09:00–17:00 curve still yields churn only.
      expect(meetingWidth({
        meeting: flat, weights: WEIGHTS, window: week, durationMinutes: 30, tz: "Australia/Sydney",
        businessHours: { days: ["sat"], start: "09:00", end: "17:00" },
      })).toBe(100);
    });

    it("null hours fall back to the whole window", () => {
      expect(meetingWidth({
        meeting: MEETING, weights: WEIGHTS, window: { start: "2026-11-09T00:00:00Z", end: "2026-11-10T00:00:00Z" },
        durationMinutes: 30, tz: "UTC", businessHours: null,
      })).toBe(1600);
    });
  });
});
