// Card M7, estimate (plan "Search" step 4): a cheap per-person cost of each
// candidate slot, in objective units, so a slot that falls back to it sits in
// the same range as an exact what-if Δ. Ranked by Σ_p e_p; ties spread across
// days; the top K kept.
import { describe, expect, it } from "vitest";
import type { ContextConfig, Weights } from "../../src/planning/solver-contract";
import {
  estimateCandidates,
  estimatePerson,
  shortlist,
  type EstimatePersonInput,
} from "../../src/meeting-placement/estimate";

const WEIGHTS: Pick<Weights, "time_of_day_fit_per_15min" | "churn_per_15min_moved"> = {
  time_of_day_fit_per_15min: 5,
  churn_per_15min_moved: 50,
};

/** The Q1 fixture's meeting curve (test/engine/pinned-meeting-fit.test.ts). */
const Q1_MEETING: ContextConfig = {
  context: "meeting",
  fit_curve: { peak_start: "10:00:00", peak_end: "16:00:00", falloff_end: "17:00:00" },
  max_minutes_per_day: null,
  max_contiguous_minutes: null,
  over_daily_cap_penalty_per_15min: 25,
  over_streak_cap_penalty_per_15min: 25,
};

/** Flat over the whole day: fit is 0 everywhere. */
const FLAT: ContextConfig = {
  ...Q1_MEETING,
  fit_curve: { peak_start: "00:00", peak_end: "23:59", falloff_end: "23:59" },
};

function person(over: Partial<Extract<EstimatePersonInput, { kind: "optical" }>> = {}): EstimatePersonInput {
  return { key: "a@x", kind: "optical", tz: "UTC", meeting: FLAT, weights: WEIGHTS, movable: [], meetings: [], ...over };
}

describe("estimatePerson", () => {
  it("prices the meeting's own fit in objective units (Q1: 150 raw → 750 at weight 5)", () => {
    // Wed 2026-05-20 16:15 Sydney (AEST, UTC+10) = 06:15Z; 30 minutes on the
    // 16:00→17:00 falloff: 25 + 50 + end 75 = 150 raw.
    const e = estimatePerson(person({ tz: "Australia/Sydney", meeting: Q1_MEETING }), "2026-05-20T06:15:00Z", 30);
    expect(e.fit).toBe(750);
    expect(e.total).toBe(750);
    // In the plateau: 0.
    expect(estimatePerson(person({ tz: "Australia/Sydney", meeting: Q1_MEETING }), "2026-05-20T03:00:00Z", 30).fit).toBe(0);
  });

  it("charges overlapped movable slots × churn × the chunk's multiplier", () => {
    const p = person({
      movable: [
        { start: "2026-11-09T10:00:00Z", end: "2026-11-09T11:00:00Z", churnMultiplier: 3 },
        { start: "2026-11-09T13:00:00Z", end: "2026-11-09T14:00:00Z", churnMultiplier: 1 },
      ],
    });
    // 10:30–11:00 overlaps two quarters of the first chunk: 2 × 50 × 3.
    expect(estimatePerson(p, "2026-11-09T10:30:00Z", 30).displacement).toBe(300);
    // 10:45–11:15: one quarter.
    expect(estimatePerson(p, "2026-11-09T10:45:00Z", 30).displacement).toBe(150);
    // 10:50–11:20 (off-grid): a partial quarter still counts as a slot.
    expect(estimatePerson(p, "2026-11-09T10:50:00Z", 30).displacement).toBe(150);
    // 10:30–13:30 spans both chunks: 2 × 50 × 3 + 2 × 50 × 1.
    expect(estimatePerson(p, "2026-11-09T10:30:00Z", 180).displacement).toBe(400);
    // Adjacent, not overlapping.
    expect(estimatePerson(p, "2026-11-09T11:00:00Z", 30).displacement).toBe(0);
  });

  it("charges the meeting-day load over max_minutes_per_day × over_daily_cap_penalty_per_15min", () => {
    const capped: ContextConfig = { ...FLAT, max_minutes_per_day: 60, over_daily_cap_penalty_per_15min: 25 };
    const p = person({
      meeting: capped,
      meetings: [{ start: "2026-11-09T09:00:00Z", end: "2026-11-09T10:00:00Z" }],
    });
    // Monday: 60 existing + 30 − 60 = 30 min over → 2 × 25.
    expect(estimatePerson(p, "2026-11-09T14:00:00Z", 30).load).toBe(50);
    // Tuesday: 30 ≤ 60.
    expect(estimatePerson(p, "2026-11-10T14:00:00Z", 30).load).toBe(0);
    // No cap: no load term.
    expect(estimatePerson(person({ meetings: p.kind === "optical" ? p.meetings : [] }), "2026-11-09T14:00:00Z", 30).load).toBe(0);
  });

  it("buckets the meeting day in the person's own tz", () => {
    const capped: ContextConfig = { ...FLAT, max_minutes_per_day: 60, over_daily_cap_penalty_per_15min: 25 };
    // Tue 09:00–10:00 Sydney (AEDT +11) = Mon 22:00–23:00Z.
    const p = person({
      tz: "Australia/Sydney",
      meeting: capped,
      meetings: [{ start: "2026-11-09T22:00:00Z", end: "2026-11-09T23:00:00Z" }],
    });
    // Tue 14:00 Sydney = Tue 03:00Z: same local day → over.
    expect(estimatePerson(p, "2026-11-10T03:00:00Z", 30).load).toBe(50);
    // Mon 14:00 Sydney = Mon 03:00Z: a different local day.
    expect(estimatePerson(p, "2026-11-09T03:00:00Z", 30).load).toBe(0);
  });

  it("a calendar-only participant contributes 0", () => {
    const e = estimatePerson({ key: "c@ext", kind: "calendar_only" }, "2026-11-09T18:00:00Z", 30);
    expect(e).toEqual({ fit: 0, displacement: 0, load: 0, churn: 0, total: 0 });
  });

  it("charges the existing subject's organiser its move: |Δ| quarters × churn × multiplier, as the exact what-if does", () => {
    const p = person({ subjectMove: { start: "2026-11-09T10:00:00Z", churnMultiplier: 2 } });
    // Four quarters later: 4 × 50 × 2.
    const later = estimatePerson(p, "2026-11-09T11:00:00Z", 30);
    expect(later.churn).toBe(400);
    expect(later.total).toBe(400);
    // Earlier counts the same, and staying costs nothing.
    expect(estimatePerson(p, "2026-11-09T09:00:00Z", 30).churn).toBe(400);
    expect(estimatePerson(p, "2026-11-09T10:00:00Z", 30).churn).toBe(0);
    // Nobody else is charged it.
    expect(estimatePerson(person(), "2026-11-09T11:00:00Z", 30).churn).toBe(0);
  });
});

describe("estimateCandidates", () => {
  it("sums e_p over participants and keeps the per-person estimates", () => {
    const a = person({ key: "a@x", tz: "Australia/Sydney", meeting: Q1_MEETING });
    const b = person({
      key: "b@x",
      movable: [{ start: "2026-05-20T06:00:00Z", end: "2026-05-20T07:00:00Z", churnMultiplier: 1 }],
    });
    const [c] = estimateCandidates(["2026-05-20T06:15:00Z"], [a, b, { key: "c@ext", kind: "calendar_only" }], 30);
    expect(c).toEqual({
      start: "2026-05-20T06:15:00Z",
      total: 750 + 100,
      perPerson: { "a@x": 750, "b@x": 100, "c@ext": 0 },
    });
  });
});

describe("shortlist", () => {
  /** Mon 2026-11-09 … Fri, 09:00–16:30Z quarters. */
  function weekStarts(): string[] {
    const out: string[] = [];
    for (let d = 0; d < 5; d++) {
      const day = Date.parse("2026-11-09T09:00:00Z") + d * 86_400_000;
      for (let q = 0; q < 31; q++) out.push(new Date(day + q * 15 * 60_000).toISOString());
    }
    return out;
  }

  it("keeps the top K by Σ e_p, lowest first", () => {
    const p = person({ meeting: { ...Q1_MEETING, fit_curve: { peak_start: "10:00", peak_end: "10:30", falloff_end: "17:00" } } });
    const est = estimateCandidates(weekStarts(), [p], 30);
    const top = shortlist(est, 3, "UTC");
    expect(top).toHaveLength(3);
    for (let i = 1; i < top.length; i++) expect(top[i]!.total).toBeGreaterThanOrEqual(top[i - 1]!.total);
    const worstKept = top[top.length - 1]!.total;
    const keptStarts = new Set(top.map((t) => t.start));
    for (const e of est) if (!keptStarts.has(e.start)) expect(e.total).toBeGreaterThanOrEqual(worstKept);
  });

  it("spreads ties round-robin across days, not the earliest eight on Monday", () => {
    const est = estimateCandidates(weekStarts(), [person()], 30);
    const top = shortlist(est, 8, "UTC");
    expect(top.map((t) => t.start)).toEqual([
      "2026-11-09T09:00:00.000Z",
      "2026-11-10T09:00:00.000Z",
      "2026-11-11T09:00:00.000Z",
      "2026-11-12T09:00:00.000Z",
      "2026-11-13T09:00:00.000Z",
      "2026-11-09T09:15:00.000Z",
      "2026-11-10T09:15:00.000Z",
      "2026-11-11T09:15:00.000Z",
    ]);
  });

  it("buckets days in the given tz", () => {
    // 23:00Z Mon and 01:00Z Tue are both Tuesday in Sydney.
    const est = estimateCandidates(
      ["2026-11-09T23:00:00.000Z", "2026-11-10T01:00:00.000Z", "2026-11-10T22:00:00.000Z"],
      [person()],
      30,
    );
    expect(shortlist(est, 2, "Australia/Sydney").map((t) => t.start)).toEqual([
      "2026-11-09T23:00:00.000Z",
      "2026-11-10T22:00:00.000Z",
    ]);
    expect(shortlist(est, 2, "UTC").map((t) => t.start)).toEqual([
      "2026-11-09T23:00:00.000Z",
      "2026-11-10T01:00:00.000Z",
    ]);
  });

  it("a day already at the cap ranks behind an equal-fit slot on an empty day", () => {
    const capped: ContextConfig = { ...FLAT, max_minutes_per_day: 60, over_daily_cap_penalty_per_15min: 25 };
    const p = person({
      meeting: capped,
      meetings: [{ start: "2026-11-09T09:00:00Z", end: "2026-11-09T10:00:00Z" }],
    });
    const est = estimateCandidates(["2026-11-09T14:00:00.000Z", "2026-11-10T14:00:00.000Z"], [p], 30);
    expect(shortlist(est, 1, "UTC").map((t) => t.start)).toEqual(["2026-11-10T14:00:00.000Z"]);
  });

  it("is deterministic regardless of input order", () => {
    const est = estimateCandidates(weekStarts(), [person()], 30);
    const shuffled = [...est].reverse();
    expect(shortlist(shuffled, 8, "UTC")).toEqual(shortlist(est, 8, "UTC"));
  });
});
