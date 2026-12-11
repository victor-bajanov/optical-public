// Card M4: the group cost policy (plan D4/D5, "Cost model"). Drops first, in
// each person's own base-drop units; then the min–max normalised sum of every
// other component, anchored at the person's best OBSERVED slot and scaled by
// the config-derived width_p.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextConfig, ObjectiveComponents, Weights } from "../../src/planning/solver-contract";
import {
  DEFAULT_POLICY_NAME,
  compareSlotScores,
  normalisedSum,
  policyFor,
  rankSlots,
  type PersonTerms,
} from "../../src/meeting-placement/policy";
import { meetingFitAt, meetingWidth } from "../../src/meeting-placement/bounds";

function d(partial: Partial<ObjectiveComponents>): ObjectiveComponents {
  return {
    lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0,
    ...partial,
  };
}

function person(
  deltas: Partial<ObjectiveComponents>[],
  width = 600,
  baseDropPenalty = 200,
  priorityUnit = 1,
): PersonTerms {
  return { deltas: deltas.map(d), baseDropPenalty, priorityUnit, width };
}

afterEach(() => vi.restoreAllMocks());

describe("normalised_sum: drops first", () => {
  it("a slot dropping one task ranks behind every no-drop slot, even a one-day move", () => {
    const terms = [
      person([
        { drop: 250, fit: -2000 }, // 0: drops (base 200), best everything else
        { churn: 4800 },           // 1: a one-day move, no drop
        { fit: 100 },              // 2: no drop
      ], 6000),
    ];
    const scores = normalisedSum.score(terms);
    expect(scores[0]!.drops).toBeCloseTo(1.25, 12);
    expect(scores[1]!.drops).toBe(0);
    expect(scores[2]!.drops).toBe(0);
    // Second key alone would put slot 0 first (it is the observed min).
    expect(scores[0]!.total).toBe(0);
    expect(scores[1]!.total).toBe(1);
    expect(rankSlots(scores)).toEqual([2, 1, 0]);
  });

  it("d_p is in each person's own base-drop units", () => {
    const terms = [
      person([{ drop: 200 }, {}], 600, 200),
      person([{ drop: 1000 }, {}], 600, 1000),
    ];
    const scores = normalisedSum.score(terms);
    expect(scores[0]!.perPersonDrops).toEqual([1, 1]);
    expect(scores[0]!.drops).toBe(2);
    expect(scores[1]!.drops).toBe(0);
  });

  it("anchors drops at the person's own minimum", () => {
    // Every slot drops the same task (an over-full week): no slot is worse.
    const scores = normalisedSum.score([person([{ drop: 400 }, { drop: 400, fit: 50 }])]);
    expect(scores.map((s) => s.drops)).toEqual([0, 0]);
    expect(rankSlots(scores)).toEqual([0, 1]);
  });

  it("the Q4 spike's −424 case ranks behind a no-drop slot with r_p +300", () => {
    const scores = normalisedSum.score([
      person([
        { drop: 61, fit: -485 }, // Δtotal −424
        { fit: 300 },
      ]),
    ]);
    expect(rankSlots(scores)).toEqual([1, 0]);
  });

  it("with base_drop_penalty 0, counts drops in the person's priority_unit", () => {
    // A: base 0, priority_unit 1000, slot 0 drops a priority-3 task (3000).
    // B: base 200, slot 1 drops four base tasks (800).
    const scores = normalisedSum.score([
      person([{ drop: 3000 }, {}], 600, 0, 1000),
      person([{}, { drop: 800 }], 600, 200, 1),
    ]);
    expect(scores[0]!.drops).toBe(3);
    expect(scores[1]!.drops).toBe(4);
    expect(rankSlots(scores)).toEqual([0, 1]);
  });

  it("with base and priority_unit both 0, counts drops in objective units, never NaN", () => {
    const scores = normalisedSum.score([person([{ drop: 3 }, {}], 600, 0, 0)]);
    expect(scores[0]!.drops).toBe(3);
    expect(rankSlots(scores)).toEqual([1, 0]);
  });
});

describe("normalised_sum: observed-min anchoring", () => {
  it("maps r_p of −100..500 to 0..600/width, best slot at 0", () => {
    const scores = normalisedSum.score([
      person([{ fit: -100 }, { fit: 200 }, { churn: 500 }], 1200),
    ]);
    expect(scores.map((s) => s.perPerson[0])).toEqual([0, 300 / 1200, 600 / 1200]);
  });

  it("sums every non-drop component into r_p", () => {
    const scores = normalisedSum.score([
      person([
        {},
        { lateness: 1, fit: 2, churn: 3, daily_cap: 4, streak_cap: 5, preferred_window: 6 },
      ], 42),
    ]);
    expect(scores[1]!.perPerson[0]).toBe(21 / 42);
  });

  it("a constant offset on one person's slots leaves the ranking byte-identical", () => {
    const base = [
      person([{ fit: 40 }, { churn: 300 }, { fit: -20 }, { daily_cap: 90 }], 500),
      person([{ churn: 100 }, { fit: 10 }, { churn: 250 }, {}], 400),
    ];
    const shifted = [
      person([{ fit: 40 + 777 }, { churn: 300, fit: 777 }, { fit: -20 + 777 }, { daily_cap: 90, fit: 777 }], 500),
      base[1]!,
    ];
    const a = normalisedSum.score(base);
    const b = normalisedSum.score(shifted);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(rankSlots(b)).toEqual(rankSlots(a));
  });

  it("clamps a value above width_p to 1", () => {
    const scores = normalisedSum.score([person([{}, { churn: 5000 }], 600)]);
    expect(scores[1]!.perPerson[0]).toBe(1);
  });

  it("width_p = 0 contributes 0 on every slot", () => {
    const scores = normalisedSum.score([person([{}, { churn: 5000 }], 0)]);
    expect(scores.map((s) => s.perPerson[0])).toEqual([0, 0]);
  });

  it("total is the equal-weight sum of everyone's normalised terms", () => {
    const scores = normalisedSum.score([
      person([{}, { fit: 300 }], 600),
      person([{ churn: 100 }, {}], 400),
    ]);
    expect(scores[0]!.total).toBe(0.25);
    expect(scores[1]!.total).toBe(0.5);
    expect(rankSlots(scores)).toEqual([0, 1]);
  });

  it("refuses persons with different candidate counts", () => {
    expect(() => normalisedSum.score([person([{}]), person([{}, {}])])).toThrow(/candidate/);
  });

  it("scores no persons as zero for every slot of zero slots", () => {
    expect(normalisedSum.score([])).toEqual([]);
  });
});

describe("compareSlotScores / rankSlots", () => {
  it("orders by drops, then total, then input order", () => {
    const s = (drops: number, total: number) => ({ drops, total, perPerson: [], perPersonDrops: [] });
    const scores = [s(0, 0.5), s(1, 0), s(0, 0.5), s(0, 0.1)];
    expect(rankSlots(scores)).toEqual([3, 0, 2, 1]);
    expect(compareSlotScores(scores[3]!, scores[0]!)).toBeLessThan(0);
    expect(compareSlotScores(scores[0]!, scores[2]!)).toBe(0);
  });

  it("treats float noise in summed drops as a tie", () => {
    const a = { drops: 0.1 + 0.2, total: 1, perPerson: [], perPersonDrops: [] };
    const b = { drops: 0.3, total: 0, perPerson: [], perPersonDrops: [] };
    expect(compareSlotScores(b, a)).toBeLessThan(0);
  });
});

describe("policyFor", () => {
  it("returns normalised_sum by default without logging", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(DEFAULT_POLICY_NAME).toBe("normalised_sum");
    expect(policyFor(undefined)).toBe(normalisedSum);
    expect(policyFor("")).toBe(normalisedSum);
    expect(policyFor("normalised_sum")).toBe(normalisedSum);
    expect(spy).not.toHaveBeenCalled();
  });

  it("an unregistered name falls back to normalised_sum and logs meeting_find_policy_unknown", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(policyFor("minimax")).toBe(normalisedSum);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0]![0] as string)).toEqual({
      msg: "meeting_find_policy_unknown",
      name: "minimax",
      fallback: "normalised_sum",
    });
  });
});

// Q3 sanity check: across weight settings inside the config schemas' bounds
// (non-negative integers) and synthetic Δ sets, nobody is pinned at 0 or 1 on
// every slot. width_p is checked against a brute-force in-hours oracle, and a
// person with realistic weights whose in-hours fit varies materially is never
// squashed below 0.05 on every slot (an overnight-inflated width would).
describe("property: nobody is pinned at 0 or 1 on every slot", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const HH = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const DAYS = ["mon", "tue", "wed", "thu", "fri"] as const;
  const window = { start: "2026-11-09T00:00:00Z", end: "2026-11-14T00:00:00Z" }; // Mon–Fri, UTC
  const at = (day: number, minute: number) =>
    new Date(Date.parse(window.start) + day * 86_400_000 + minute * 60_000).toISOString();

  // Async and yielding: ~2 s of synchronous CPU locally (~8 s on a CI
  // runner) starves the pool's connection to workerd, and the test then
  // fails with "Network connection lost" whatever the property says.
  it("holds over 200 seeded trials", async () => {
    const rand = mulberry32(0x5eed04);
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    let informative = 0;
    let realisticChecked = 0;

    for (let trial = 0; trial < 200; trial++) {
      if (trial % 10 === 0) await new Promise((ok) => setTimeout(ok, 0));
      const nPeople = int(1, 5);
      const durationMinutes = 15 * int(1, 8);
      // Shared hours (the candidate grid is the intersection anyway).
      const dayIdx = DAYS.map((_, i) => i).filter(() => rand() < 0.7);
      if (dayIdx.length === 0) dayIdx.push(int(0, 4));
      const hStart = 15 * int(28, 40); // 07:00–10:00
      const hEnd = Math.min(hStart + 15 * int(24, 44), 23 * 60 + 45);
      const businessHours = { days: dayIdx.map((i) => DAYS[i]!), start: HH(hStart), end: HH(hEnd) };
      const inHours = (minute: number) => minute >= hStart && minute + durationMinutes <= hEnd;
      // Oracle scan: in UTC every listed day has the same in-hours minutes.
      const inHoursMinutes: number[] = [];
      for (let m = 0; m + durationMinutes <= 24 * 60; m += 15) if (inHours(m)) inHoursMinutes.push(m);
      if (inHoursMinutes.length === 0) continue;

      // Person 0 has realistic weights; the rest sample the schema bounds.
      const people = Array.from({ length: nPeople }, (_, p) => {
        const peakStart = hStart + 15 * int(0, Math.max(0, (hEnd - hStart) / 15 - 4));
        const peakEnd = Math.min(peakStart + 15 * int(0, 8), hEnd);
        const falloffEnd = Math.min(peakEnd + 15 * int(1, 40), 23 * 60 + 45);
        const meeting: ContextConfig = {
          context: "meeting",
          fit_curve: { peak_start: HH(peakStart), peak_end: HH(peakEnd), falloff_end: HH(falloffEnd) },
          max_minutes_per_day: null,
          max_contiguous_minutes: null,
          over_daily_cap_penalty_per_15min: 0,
          over_streak_cap_penalty_per_15min: 0,
        };
        const realistic = p === 0;
        const weights: Weights = realistic
          ? { time_of_day_fit_per_15min: int(1, 20), churn_per_15min_moved: int(0, 200), priority_unit: int(0, 10), base_drop_penalty: int(0, 1000) }
          : { time_of_day_fit_per_15min: int(0, 1000), churn_per_15min_moved: int(0, 1000), priority_unit: int(0, 1000), base_drop_penalty: int(0, 10_000) };
        const width = meetingWidth({ meeting, weights, window, durationMinutes, tz: "UTC", businessHours });
        const fitAt = (iso: string) => meetingFitAt(meeting, weights, iso, durationMinutes, "UTC");
        const fits = inHoursMinutes.map((m) => fitAt(at(dayIdx[0]!, m)));
        const range = Math.max(...fits) - Math.min(...fits);
        // Oracle: (worst − best in-hours fit) + churn of the meeting's length.
        expect(width).toBe(range + (durationMinutes / 15) * weights.churn_per_15min_moved);
        return {
          realistic,
          weights,
          width,
          fitAt,
          bestMinute: inHoursMinutes[fits.indexOf(Math.min(...fits))]!,
          worstMinute: inHoursMinutes[fits.indexOf(Math.max(...fits))]!,
          materialFit: range / weights.time_of_day_fit_per_15min >= 100,
          baseline: int(-5000, 5000), // the noisy-baseline constant offset
        };
      });

      // Candidates: random starts across the WHOLE window, nights included,
      // kept only when in hours (the find offers nothing else), plus person
      // 0's in-hours best and worst starts.
      const slots = [at(dayIdx[0]!, people[0]!.bestMinute), at(dayIdx[0]!, people[0]!.worstMinute)];
      for (let k = 0; k < 30 && slots.length < 8; k++) {
        const day = int(0, 4);
        const minute = 15 * int(0, 95);
        if (dayIdx.includes(day) && inHours(minute)) slots.push(at(day, minute));
      }

      const terms: PersonTerms[] = people.map((pp) => ({
        deltas: slots.map((s) =>
          d({
            fit: pp.fitAt(s) + pp.baseline,
            // Realistic: fit only. Otherwise moves, occasionally a cascade.
            churn: pp.realistic ? 0 : int(0, (durationMinutes / 15) * 2) * pp.weights.churn_per_15min_moved,
          }),
        ),
        baseDropPenalty: pp.weights.base_drop_penalty,
        priorityUnit: pp.weights.priority_unit,
        width: pp.width,
      }));

      const scores = normalisedSum.score(terms);
      for (let p = 0; p < nPeople; p++) {
        const n = scores.map((s) => s.perPerson[p]!);
        for (const v of n) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
        // Never pinned at 1 on every slot: the best observed slot is 0.
        expect(Math.min(...n)).toBe(0);
        const r = terms[p]!.deltas.map((x) => x.fit + x.churn);
        if (Math.max(...r) > Math.min(...r) && terms[p]!.width > 0) {
          expect(Math.max(...n)).toBeGreaterThan(0);
          informative++;
        }
        // Realistic weights and in-hours fit varying by at least one full
        // quarter of falloff: never squashed to ≤ 0.05 on every slot.
        if (people[p]!.realistic && people[p]!.materialFit) {
          expect(Math.max(...n)).toBeGreaterThan(0.05);
          realisticChecked++;
        }
      }
    }
    expect(informative).toBeGreaterThan(150);
    expect(realisticChecked).toBeGreaterThan(50);
  });
});
