// Meeting-find Q4 spike, question 1 (internal design notes,
// "Cost model"): the find prices a candidate slot for an Optical attendee by
// adding the meeting to their Problem as a synthetic task (context "meeting",
// pinned_at = the slot, must_include) and reading the engine's
// objective.components. That only works if the engine charges a PINNED
// chunk's fit on the user's meeting curve — this suite pins that it does.
//
// Expected values are hand-computed from the curve (not via rawChunkFit), so
// a substrate change that stopped pricing pinned chunks fails here.

import { describe, expect, it } from "vitest";
import { solveProblem } from "../../src/engine/engine";
import type { EngineBudgets, Problem, Solution } from "../../src/engine/types";

const BUDGETS: EngineBudgets = {
  pass1: { wallMs: 20_000, nodeCap: 200_000 },
  pass2: { wallMs: 20_000, nodeCap: 200_000 },
  mus: { wallMs: 20_000, nodeCap: 100_000 },
};

const FIT_WEIGHT = 5;

type Task = Problem["tasks"][number];

function task(over: Partial<Task> & Pick<Task, "id" | "context">): Task {
  return {
    title: over.id,
    priority: 50,
    chunks: [{ chunk_id: `${over.id}#0`, duration_minutes: 30 }],
    group_policy: { same_day: false, ordered: false },
    deadline: null,
    earliest_start: "2026-05-18T00:00:00",
    preferred_windows: [],
    dependencies: [],
    pinned_at: null,
    previous_placement: [],
    must_include: false,
    availability_windows: [],
    churn_multiplier: 1,
    ...over,
  } as Task;
}

/** A Mon–Mon week with business hours, a deep-work task that peaks in the
 * morning (09:00–12:00) and a meeting curve peaking 10:00–16:00, falloff to
 * 17:00 — the bench realistic base. The deep task sits far from either
 * candidate slot, so its own fit is the same in every variant. */
function problem(extra: Task[] = []): Problem {
  return {
    window: { start: "2026-05-18T00:00:00", end: "2026-05-25T00:00:00", tz: "Australia/Sydney" },
    weights: {
      time_of_day_fit_per_15min: FIT_WEIGHT,
      churn_per_15min_moved: 50,
      priority_unit: 1,
      base_drop_penalty: 200,
      preferred_day_miss: 40,
      preferred_time_miss_per_15min: 5,
    },
    contexts: [
      {
        context: "deep",
        fit_curve: { peak_start: "09:00:00", peak_end: "12:00:00", falloff_end: "15:00:00" },
        max_minutes_per_day: null,
        max_contiguous_minutes: null,
        over_daily_cap_penalty_per_15min: 25,
        over_streak_cap_penalty_per_15min: 25,
      },
      {
        context: "meeting",
        fit_curve: { peak_start: "10:00:00", peak_end: "16:00:00", falloff_end: "17:00:00" },
        max_minutes_per_day: null,
        max_contiguous_minutes: null,
        over_daily_cap_penalty_per_15min: 25,
        over_streak_cap_penalty_per_15min: 25,
      },
    ],
    tasks: [task({ id: "deep-0", context: "deep", priority: 60 }), ...extra],
    external_pinned: [],
    business_hours: {
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00:00",
      end: "17:00:00",
    },
  } as unknown as Problem;
}

/** The synthetic what-if task the find adds for a candidate slot. */
function meetingAt(start: string): Task {
  return task({
    id: "meeting-find",
    context: "meeting",
    pinned_at: start as Task["pinned_at"],
    must_include: true,
  });
}

function solve(p: Problem): Solution {
  const result = solveProblem(p, BUDGETS);
  if (result.kind !== "solution") throw new Error(`unexpected unsat: ${JSON.stringify(result)}`);
  return result.solution;
}

function meetingStart(sol: Solution): string | undefined {
  return sol.schedule.find((c) => c.task_id === "meeting-find")?.start;
}

describe("pinned synthetic meeting task: fit is charged on the meeting curve", () => {
  // Wed 13:00 — inside the 10:00–16:00 plateau: 0 at 13:00, 13:15, 13:30.
  const PEAK = "2026-05-20T13:00:00";
  // Wed 16:15 — on the falloff 16:00 → 17:00 (60-min span):
  //   16:15 → 25; 16:30 → 50; 16:45 (end) → 75.
  //   raw = 150, weighted ×5 = 750.
  const OFF_PEAK = "2026-05-20T16:15:00";
  // Mon 09:00 — before the peak, a slot the business-hours floor allows:
  //   09:00 → 60/600·100 = 10; 09:15 → 7.5 → 8 (half-even); 09:30 (end) → 5.
  //   raw = 23, weighted ×5 = 115.
  const EARLY = "2026-05-18T09:00:00";

  it("solves both variants to OPTIMAL with the meeting at its pin", () => {
    for (const at of [PEAK, OFF_PEAK, EARLY]) {
      const sol = solve(problem([meetingAt(at)]));
      expect(sol.diagnostics.status).toBe("OPTIMAL");
      expect(meetingStart(sol)).toBe(at);
      expect(sol.dropped).toEqual([]);
    }
  });

  it("a peak pin adds zero fit over the meeting-free baseline", () => {
    const base = solve(problem());
    const peak = solve(problem([meetingAt(PEAK)]));
    expect(peak.objective.components.fit).toBe(base.objective.components.fit);
  });

  it("an off-peak pin costs exactly the curve's amount more than the peak pin", () => {
    const peak = solve(problem([meetingAt(PEAK)]));
    const offPeak = solve(problem([meetingAt(OFF_PEAK)]));
    expect(offPeak.objective.components.fit - peak.objective.components.fit).toBe(750);
    expect(offPeak.objective.total - peak.objective.total).toBe(750);
    // Only fit moved: no churn, drop or cap terms were touched.
    for (const key of ["churn", "drop", "lateness", "daily_cap", "streak_cap", "preferred_window"] as const) {
      expect(offPeak.objective.components[key], key).toBe(peak.objective.components[key]);
    }
  });

  it("the rising edge of the curve is priced too", () => {
    const peak = solve(problem([meetingAt(PEAK)]));
    const early = solve(problem([meetingAt(EARLY)]));
    expect(early.objective.components.fit - peak.objective.components.fit).toBe(115);
  });

  it("a pin on a movable chunk's best slot pushes it, and the push shows in fit", () => {
    // The deep task's best slots are 09:00–11:30 (fit 0). Pin the meeting on
    // every one of them on every weekday, so deep must leave its plateau:
    // the what-if Δ then carries the moved chunk's fit degradation on top
    // of the meeting's own (zero) fit — the D8 breakdown's "fit" term.
    const base = solve(problem());
    expect(base.objective.components.fit).toBe(0);
    const blockers: Task[] = [];
    for (const day of ["18", "19", "20", "21", "22"]) {
      blockers.push(
        task({
          id: `block-${day}`,
          context: "meeting",
          chunks: [{ chunk_id: `block-${day}#0`, duration_minutes: 180 }],
          pinned_at: `2026-05-${day}T09:00:00` as Task["pinned_at"],
          must_include: true,
        }),
      );
    }
    const blocked = solve(problem(blockers));
    expect(blocked.diagnostics.status).toBe("OPTIMAL");
    // Blocks 09:00–12:00 on the meeting curve: 09:00 10, 09:15 8 (7.5
    // half-even), 09:30 5, 09:45 2 (2.5 half-even), 10:00–12:00 0 → 25 raw
    // per block, ×5 weight, ×5 days = 625. Deep then sits at 12:00 at best:
    // 12:00 0, 12:15 8 (8.33), 12:30 (end) 17 (16.67) → 25 raw × 5 = 125.
    expect(blocked.objective.components.fit).toBe(625 + 125);
  });
});
