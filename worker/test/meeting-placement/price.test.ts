// pricePerson, the per-person what-if leaf (card M8; plan "Search" steps 5–6,
// "Per-person leaves and fan-out"). Hand-built weeks, the real engine, a fake
// clock. The leaf prices one person over every candidate in one call.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { solveProblem } from "../../src/engine/engine";
import { MUST_INCLUDE_UNPLACEABLE } from "../../src/engine/mus";
import type { EngineBudgets, EngineResult, Problem } from "../../src/engine/types";
import type { ObjectiveComponents } from "../../src/planning/solver-contract";
import { pricePerson, type PriceDeps } from "../../src/meeting-placement/price";
import type { LeafCandidate, PersonLeafRequest } from "../../src/meeting-placement/leaf-runner";
import { SYNTHETIC_TASK_ID } from "../../src/meeting-placement/what-if";
import { at, external, preparedOf, problem, task, TZ, WEEK1, WEEK2 } from "./placement-fixtures";

const BUDGET = { wallMs: Infinity, nodesPerPass: 2000, perPassWallMs: Infinity };
const ENGINE: EngineBudgets = {
  pass1: { wallMs: Infinity, nodeCap: 2000 },
  pass2: { wallMs: Infinity, nodeCap: 2000 },
  mus: { wallMs: Infinity, nodeCap: 2000 },
};
const ZERO: ObjectiveComponents = { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0 };

function cand(local: string, estimate: number, over: Partial<LeafCandidate> = {}): LeafCandidate {
  return { start: at(local), estimate, estimateDelta: { ...ZERO, fit: estimate }, pins: [], ...over };
}

function leaf(over: Partial<PersonLeafRequest> = {}): PersonLeafRequest {
  return {
    person: { subject: "fred@x.com", index: 0, limited: false },
    subject: { kind: "new" },
    window: WEEK1,
    durationMinutes: 30,
    candidates: [],
    sharedOwned: [],
    sharedAttended: [],
    frozenOwned: [],
    budget: BUDGET,
    prepared: [preparedOf(problem())],
    ...over,
  };
}

function meetingStartOf(p: Problem): string | undefined {
  return p.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)?.pinned_at;
}

function diff(a: ObjectiveComponents, b: ObjectiveComponents): ObjectiveComponents {
  const out = { ...ZERO };
  for (const k of Object.keys(ZERO) as (keyof ObjectiveComponents)[]) out[k] = a[k] - b[k];
  return out;
}

/** A solve spy over the real engine: every problem, budget and result. */
function spySolve(wrap?: (p: Problem, b: EngineBudgets) => EngineResult | undefined) {
  const calls: { problem: Problem; budgets: EngineBudgets; result: EngineResult }[] = [];
  const solve = (p: Problem, b: EngineBudgets): EngineResult => {
    const result = wrap?.(p, b) ?? solveProblem(p, b);
    calls.push({ problem: p, budgets: b, result });
    return result;
  };
  return { solve, calls };
}

function logLines(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    });
  }
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe("pricePerson: preparation, baselines and solve order", () => {
  it("test 2: prepares the person's weeks, one baseline per week, then one solve per slot in estimate order", async () => {
    const prepareWeeks = vi.fn(async () => ({ homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem(), { providerCalls: 2 })]]) }));
    const calendarFor = vi.fn(async () => ({}) as never);
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        prepared: undefined,
        person: { subject: "fred@x.com", index: 0, limited: true },
        candidates: [
          cand("2026-05-19T13:00:00", 30),
          cand("2026-05-20T13:00:00", 10),
          cand("2026-05-21T13:00:00", 20),
        ],
      }),
      { solve, prepareWeeks, calendarFor },
    );
    expect(calendarFor).toHaveBeenCalledTimes(1);
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
    expect((prepareWeeks.mock.calls[0] as unknown[])[1]).toEqual(WEEK1);
    expect((prepareWeeks.mock.calls[0] as unknown[])[2]).toEqual({ skipGuestFreeBusy: true }); // limited: meetings priced frozen
    expect(r.providerCalls).toBe(2);
    expect(calls.map((c) => meetingStartOf(c.problem))).toEqual([
      undefined, // the baseline, once
      "2026-05-20T13:00:00",
      "2026-05-21T13:00:00",
      "2026-05-19T13:00:00",
    ]);
    // perCandidate keeps the request's candidate order.
    expect(r.perCandidate.map((c) => c.start)).toEqual([at("2026-05-19T13:00:00"), at("2026-05-20T13:00:00"), at("2026-05-21T13:00:00")]);
    expect(r.limited).toBe(true);
  });

  it("test 2: a clock that expires after two what-ifs leaves the two best-estimated slots exact", async () => {
    let t = 0;
    const { solve, calls } = spySolve((p, b) => {
      if (meetingStartOf(p) !== undefined) t += 100;
      return solveProblem(p, b);
    });
    const r = await pricePerson(
      env,
      leaf({
        budget: { ...BUDGET, wallMs: 200 },
        candidates: [
          cand("2026-05-19T13:00:00", 30),
          cand("2026-05-20T13:00:00", 10),
          cand("2026-05-21T13:00:00", 20),
          cand("2026-05-22T13:00:00", 40),
        ],
      }),
      { solve, now: () => t },
    );
    expect(calls).toHaveLength(3);
    expect(r.perCandidate.map((c) => c.source)).toEqual(["estimate", "exact", "exact", "estimate"]);
    // An unfinished slot keeps its estimate.
    expect(r.perCandidate[0]!.delta).toEqual({ ...ZERO, fit: 30 });
    expect(r.certified).toBe(false);
  });

  it("test 2: Δ comes from objective.components against the baseline; moved and dropped from a schedule diff", async () => {
    // deep-0 sits on Wed 10:00 (its fit plateau); a hard-window admin task
    // can only go Wed 13:00–13:30. A meeting on Wed 10:00 moves deep-0, and
    // one on Wed 13:00 drops the admin task.
    const p = problem({
      tasks: [
        task({ id: "deep-0", context: "deep", priority: 60, previous_placement: [{ chunk_id: "deep-0#0", start: "2026-05-20T10:00:00" as never }] }),
        task({
          id: "adm",
          context: "admin",
          priority: 10,
          availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T13:30:00" as never }],
        }),
      ],
    });
    const r = await pricePerson(env, leaf({ prepared: [preparedOf(p)], candidates: [cand("2026-05-20T10:00:00", 0), cand("2026-05-20T13:00:00", 0)] }));
    const base = solveProblem(p, ENGINE);
    if (base.kind !== "solution") throw new Error("base unsat");
    for (const [i, local] of ["2026-05-20T10:00:00", "2026-05-20T13:00:00"].entries()) {
      const w = solveProblem({ ...p, tasks: [...p.tasks, (await import("../../src/meeting-placement/what-if")).syntheticMeetingTask({ problem: p, startIso: at(local), durationMinutes: 30 })] }, ENGINE);
      if (w.kind !== "solution") throw new Error("what-if unsat");
      expect(r.perCandidate[i]!.delta).toEqual(diff(w.solution.objective.components, base.solution.objective.components));
    }
    expect(r.perCandidate[0]).toMatchObject({ source: "exact", moved: 1, dropped: 0 });
    expect(r.perCandidate[1]).toMatchObject({ source: "exact", moved: 0, dropped: 1 });
    expect(r.perCandidate[0]!.delta.churn).toBeGreaterThan(0);
    expect(r.perCandidate[1]!.delta.drop).toBeGreaterThan(0);
    expect(r.certified).toBe(true);
  });

  it("test 6: a slot in week 2 prices against week 2's prepared problem", async () => {
    const w1 = preparedOf(problem());
    const w2 = preparedOf(problem({ start: "2026-05-25T00:00:00", end: "2026-06-01T00:00:00", tasks: [task({ id: "w2-task", context: "deep", earliest_start: "2026-05-25T00:00:00" as never })] }));
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({ window: { start: WEEK1.start, end: WEEK2.end }, prepared: [w1, w2], candidates: [cand("2026-05-27T13:00:00", 0), cand("2026-05-20T13:00:00", 1)] }),
      { solve },
    );
    const whatIfs = calls.filter((c) => meetingStartOf(c.problem) !== undefined);
    expect(whatIfs.map((c) => [meetingStartOf(c.problem), c.problem.window.start])).toEqual([
      ["2026-05-27T13:00:00", "2026-05-25T00:00:00"],
      ["2026-05-20T13:00:00", "2026-05-18T00:00:00"],
    ]);
    expect(whatIfs[0]!.problem.tasks.map((t) => t.id)).toEqual(["w2-task", SYNTHETIC_TASK_ID]);
    // One baseline per week, solved once.
    expect(calls.filter((c) => meetingStartOf(c.problem) === undefined).map((c) => c.problem.window.start)).toEqual([
      "2026-05-18T00:00:00",
      "2026-05-25T00:00:00",
    ]);
    expect(r.perCandidate.map((c) => c.source)).toEqual(["exact", "exact"]);
  });
});

describe("pricePerson: the what-if outcomes (step 5 table, DG-D, DG-E)", () => {
  /** Two weekdays of 25 two-chunk tasks: a week the engine can't certify. */
  function crowded(): Problem {
    const tasks = [];
    for (let i = 0; i < 25; i++) {
      tasks.push(
        task({
          id: `t${i}`,
          context: i % 2 ? "deep" : "meeting",
          priority: 30 + i,
          chunks: [
            { chunk_id: `t${i}#0`, duration_minutes: 60 },
            { chunk_id: `t${i}#1`, duration_minutes: 45 },
          ],
        }),
      );
    }
    return problem({ tasks });
  }

  it("OPTIMAL → exact, certified", async () => {
    const r = await pricePerson(env, leaf({ candidates: [cand("2026-05-20T16:15:00", 0)] }));
    expect(r.perCandidate[0]!.source).toBe("exact");
    expect(r.perCandidate[0]!.delta.fit).toBe(750); // the Q1 spike's off-peak pin
    expect(r.certified).toBe(true);
  });

  it("FEASIBLE (node cap 1 on a crowded week) → exact, certified false", async () => {
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({ prepared: [preparedOf(crowded())], budget: { ...BUDGET, nodesPerPass: 1 }, candidates: [cand("2026-05-20T13:00:00", 7)] }),
      { solve },
    );
    const whatIf = calls.at(-1)!.result;
    expect(whatIf.kind === "solution" && whatIf.solution.diagnostics.status).toBe("FEASIBLE");
    expect(r.perCandidate[0]!.source).toBe("exact");
    expect(r.certified).toBe(false);
  });

  it("a FEASIBLE what-if on an OPTIMAL baseline alone makes the person uncertified", async () => {
    const { solve, calls } = spySolve((p, b) => {
      if (meetingStartOf(p) === undefined) return undefined;
      const r = solveProblem(p, b);
      if (r.kind !== "solution") return r;
      return { kind: "solution", solution: { ...r.solution, diagnostics: { ...r.solution.diagnostics, status: "FEASIBLE" } } };
    });
    const r = await pricePerson(env, leaf({ candidates: [cand("2026-05-20T13:00:00", 0)] }), { solve });
    expect(calls[0]!.result.kind === "solution" && calls[0]!.result.solution.diagnostics.status).toBe("OPTIMAL");
    expect(r.perCandidate[0]!.source).toBe("exact");
    expect(r.certified).toBe(false);
  });

  it("PASS1_FALLBACK → the estimate, never the witness objective", async () => {
    const { solve, calls } = spySolve((p, b) =>
      meetingStartOf(p) !== undefined ? solveProblem(p, { ...b, pass2: { wallMs: 0, nodeCap: 0 } }) : undefined,
    );
    const r = await pricePerson(env, leaf({ prepared: [preparedOf(crowded())], candidates: [cand("2026-05-20T13:00:00", 7)] }), { solve });
    const whatIf = calls.at(-1)!.result;
    expect(whatIf.kind === "solution" && whatIf.solution.diagnostics.status).toBe("PASS1_FALLBACK");
    expect(r.perCandidate[0]).toMatchObject({ source: "estimate", delta: { ...ZERO, fit: 7 } });
    expect(r.certified).toBe(false);
  });

  it("the synthetic task demoted (pin over a block the filter can't see) → infeasible", async () => {
    const p = problem({ external: [external("ev", "2026-05-20T13:00:00", 60)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(env, leaf({ prepared: [preparedOf(p)], candidates: [cand("2026-05-20T13:00:00", 0), cand("2026-05-21T13:00:00", 0)] }), { solve });
    const demoted = calls.find((c) => meetingStartOf(c.problem) === "2026-05-20T13:00:00")!.result;
    if (demoted.kind !== "solution") throw new Error("expected a solution");
    expect(demoted.solution.dropped).toEqual([expect.objectContaining({ task_id: SYNTHETIC_TASK_ID, reason: MUST_INCLUDE_UNPLACEABLE })]);
    // Its drop penalty is never priced as a cost.
    expect(r.perCandidate[0]).toEqual({ start: at("2026-05-20T13:00:00"), source: "infeasible", delta: ZERO, moved: 0, dropped: 0, landed: [] });
    expect(r.perCandidate[1]!.source).toBe("exact");
    expect(r.certified).toBe(true);
  });

  it("DG-D: what-if unsat on a SAT baseline (a joint core) → infeasible", async () => {
    const hard = task({
      id: "hard",
      context: "admin",
      must_include: true,
      availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T13:30:00" as never }],
    });
    const p = problem({ tasks: [...problem().tasks, hard] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(env, leaf({ prepared: [preparedOf(p)], candidates: [cand("2026-05-20T13:00:00", 0)] }), { solve });
    expect(calls.at(-1)!.result.kind).toBe("unsat");
    expect(r.perCandidate[0]!.source).toBe("infeasible");
  });

  it("DG-D: an unsat baseline (two overlapping externals) → every slot estimate, certified false, logged", async () => {
    const lines = logLines();
    const p = problem({ external: [external("a", "2026-05-19T10:00:00", 60), external("b", "2026-05-19T10:30:00", 60)] });
    const r = await pricePerson(
      env,
      leaf({ person: { subject: "fred@x.com", index: 3, limited: false }, prepared: [preparedOf(p)], candidates: [cand("2026-05-20T13:00:00", 5), cand("2026-05-21T13:00:00", 6)] }),
    );
    expect(r.perCandidate.map((c) => [c.source, c.delta.fit])).toEqual([["estimate", 5], ["estimate", 6]]);
    expect(r.certified).toBe(false);
    const line = lines.find((l) => l.includes("meeting_find_person_unsat"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toEqual({ msg: "meeting_find_person_unsat", person: 3, cause: "unsat" });
  });

  it("a PASS1_FALLBACK baseline is treated like an unsat one: one solve, every slot on its estimate, logged", async () => {
    const lines = logLines();
    const { solve, calls } = spySolve((p, b) =>
      meetingStartOf(p) === undefined ? solveProblem(p, { ...b, pass2: { wallMs: 0, nodeCap: 0 } }) : undefined,
    );
    const r = await pricePerson(
      env,
      leaf({ person: { subject: "fred@x.com", index: 2, limited: false }, prepared: [preparedOf(crowded())], candidates: [cand("2026-05-20T13:00:00", 7), cand("2026-05-21T13:00:00", 8)] }),
      { solve },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.result.kind === "solution" && calls[0]!.result.solution.diagnostics.status).toBe("PASS1_FALLBACK");
    expect(r.perCandidate.map((c) => [c.source, c.delta.fit])).toEqual([["estimate", 7], ["estimate", 8]]);
    expect(r.certified).toBe(false);
    expect(JSON.parse(lines.find((l) => l.includes("meeting_find_person_unsat"))!)).toEqual({ msg: "meeting_find_person_unsat", person: 2, cause: "pass1_fallback" });
  });

  it("DG-E: a what-if that throws keeps its estimate, certified false, logged without titles or addresses", async () => {
    const lines = logLines();
    const { solve } = spySolve((p) => {
      if (meetingStartOf(p) === "2026-05-20T13:00:00") throw new Error("engine: Secret deep work exploded for fred@x.com");
      return undefined;
    });
    const r = await pricePerson(env, leaf({ person: { subject: "fred@x.com", index: 1, limited: false }, candidates: [cand("2026-05-20T13:00:00", 5), cand("2026-05-21T13:00:00", 6)] }), { solve });
    expect(r.perCandidate.map((c) => c.source)).toEqual(["estimate", "exact"]);
    expect(r.certified).toBe(false);
    const line = lines.find((l) => l.includes("meeting_find_whatif_error"))!;
    expect(JSON.parse(line)).toEqual({ msg: "meeting_find_whatif_error", person: 1 });
    expect(lines.join("\n")).not.toMatch(/Secret|fred@x\.com/);
  });

  it("G6: PriceDeps.logTag names both pricing lines (a group move's); without one they are the find's", async () => {
    const lines = logLines();
    const { solve } = spySolve((p) => {
      if (meetingStartOf(p) === "2026-05-20T13:00:00") throw new Error("engine");
      return undefined;
    });
    const unsat = problem({ external: [external("a", "2026-05-19T10:00:00", 60), external("b", "2026-05-19T10:30:00", 60)] });
    await pricePerson(env, leaf({ candidates: [cand("2026-05-20T13:00:00", 5)] }), { solve, logTag: "group_move" });
    await pricePerson(env, leaf({ prepared: [preparedOf(unsat)], candidates: [cand("2026-05-20T13:00:00", 5)] }), { logTag: "group_move" });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { msg: "group_move_whatif_error", person: 0 },
      { msg: "group_move_person_unsat", person: 0, cause: "unsat" },
    ]);
  });

  it("DG-E: a baseline that throws is treated like an unsat baseline", async () => {
    const lines = logLines();
    const { solve } = spySolve((p) => {
      if (meetingStartOf(p) === undefined) throw new Error("boom");
      return undefined;
    });
    const r = await pricePerson(env, leaf({ candidates: [cand("2026-05-20T13:00:00", 5)] }), { solve });
    expect(r.perCandidate[0]!.source).toBe("estimate");
    expect(r.certified).toBe(false);
    expect(JSON.parse(lines.find((l) => l.includes("meeting_find_person_unsat"))!)).toEqual({ msg: "meeting_find_person_unsat", person: 0, cause: "error" });
  });
});

describe("pricePerson: budgets (step 6)", () => {
  it("test 3: the node cap and the per-pass wall guard go on pass1, pass2 AND mus", async () => {
    const { solve, calls } = spySolve();
    const clock = () => 0;
    await pricePerson(env, leaf({ budget: { wallMs: 10_000, nodesPerPass: 1234, perPassWallMs: 300 }, candidates: [cand("2026-05-20T13:00:00", 0)] }), { solve, now: clock });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      for (const pass of ["pass1", "pass2", "mus"] as const) {
        expect(c.budgets[pass], pass).toEqual({ wallMs: 300, nodeCap: 1234, now: clock });
      }
    }
  });

  it("a leaf whose wall is already spent prices every slot from its estimate", async () => {
    const { solve, calls } = spySolve();
    const r = await pricePerson(env, leaf({ budget: { ...BUDGET, wallMs: 0 }, candidates: [cand("2026-05-20T13:00:00", 4)] }), { solve, now: () => 0 });
    expect(calls).toHaveLength(0);
    expect(r.perCandidate[0]).toMatchObject({ source: "estimate", delta: { ...ZERO, fit: 4 } });
    expect(r.certified).toBe(false);
  });
});

describe("pricePerson: the existing subject (D7 v2's caller)", () => {
  it("test 4: removed by iCalUID before the baseline; the organiser's synthetic task keeps previous_placement and the churn multiplier", async () => {
    const M = task({
      id: "m-1",
      context: "meeting",
      must_include: true,
      churn_multiplier: 3,
      previous_placement: [{ chunk_id: "m-1#0", start: "2026-05-20T13:00:00" as never }],
    });
    const p = problem({ tasks: [...problem().tasks, M] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: { kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") },
        prepared: [preparedOf(p, { meetingUids: { "m-1": "uid-m" } })],
        candidates: [cand("2026-05-20T13:00:00", 0), cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    // The baseline is the week without the meeting.
    expect(calls[0]!.problem.tasks.map((t) => t.id)).toEqual(["deep-0"]);
    const synthetic = calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!;
    expect(synthetic.previous_placement).toEqual([{ chunk_id: "meeting-find#0", start: "2026-05-20T13:00:00" }]);
    expect(synthetic.churn_multiplier).toBe(3);
    // The current slot costs 0 churn; two days away costs 2 days of quarters
    // × churn_per_15min_moved × the multiplier.
    expect(r.perCandidate[0]!.delta.churn).toBe(0);
    expect(r.perCandidate[1]!.delta.churn).toBe(192 * 50 * 3);
  });

  it("test 4: an organiser whose meeting was frozen (busy, not a task) is still charged churn, multiplier 1", async () => {
    const p = problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: { kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") },
        // The meeting row is the organiser's (meetingICalUIDs) but frozen: its
        // event is a busy block and no task carries it.
        prepared: [preparedOf(p, { uids: { "ev-own": "uid-m" }, meetingUids: { "m-1": "uid-m" } })],
        candidates: [cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    expect(calls[0]!.problem.external_pinned).toEqual([]);
    const synthetic = calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!;
    expect(synthetic.previous_placement).toEqual([{ chunk_id: "meeting-find#0", start: "2026-05-20T13:00:00" }]);
    expect(synthetic.churn_multiplier).toBe(1);
    expect(r.perCandidate[0]!.delta.churn).toBe(192 * 50);
  });

  it("G1: a frozen organiser copy (a found meeting) takes the subject's churnMultiplier", async () => {
    const p = problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: {
          kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00"),
          churnMultiplier: 4,
        },
        prepared: [preparedOf(p, { uids: { "ev-own": "uid-m" }, meetingUids: { "m-1": "uid-m" } })],
        candidates: [cand("2026-05-20T13:00:00", 0), cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    const synthetic = calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!;
    expect(synthetic.previous_placement).toEqual([{ chunk_id: "meeting-find#0", start: "2026-05-20T13:00:00" }]);
    expect(synthetic.churn_multiplier).toBe(4);
    // Staying is free whatever the multiplier; two days away is × 4.
    expect(r.perCandidate.map((c) => [c.source, c.delta.churn])).toEqual([["exact", 0], ["exact", 192 * 50 * 4]]);
  });

  it("G1: the subject's churnMultiplier wins over the removed (promoted) task's", async () => {
    const M = task({
      id: "m-1",
      context: "meeting",
      must_include: true,
      churn_multiplier: 3,
      previous_placement: [{ chunk_id: "m-1#0", start: "2026-05-20T13:00:00" as never }],
    });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: {
          kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00"),
          churnMultiplier: 5,
        },
        prepared: [preparedOf(problem({ tasks: [...problem().tasks, M] }), { meetingUids: { "m-1": "uid-m" } })],
        candidates: [cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    expect(calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!.churn_multiplier).toBe(5);
    expect(r.perCandidate[0]!.delta.churn).toBe(192 * 50 * 5);
  });

  it("G1: a churnMultiplier of 0 is taken as given (moving is free), not treated as absent", async () => {
    const p = problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: {
          kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00"),
          churnMultiplier: 0,
        },
        prepared: [preparedOf(p, { uids: { "ev-own": "uid-m" }, meetingUids: { "m-1": "uid-m" } })],
        candidates: [cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    expect(calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!.churn_multiplier).toBe(0);
    expect(r.perCandidate[0]!.delta.churn).toBe(0);
  });

  it.each([
    ["NaN", NaN],
    ["negative", -2],
    ["infinite", Infinity],
    ["not a number (off the wire)", "4" as unknown as number],
    ["null (off the wire)", null as unknown as number],
  ])("G1: a churnMultiplier that is %s is ignored: the removed task's, else 1", async (_name, churnMultiplier) => {
    const subject = {
      kind: "existing" as const, iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00"),
      churnMultiplier,
    };
    const multiplierIn = async (prepared: PersonLeafRequest["prepared"]) => {
      const { solve, calls } = spySolve();
      const r = await pricePerson(env, leaf({ subject, prepared, candidates: [cand("2026-05-22T13:00:00", 0)] }), { solve });
      return [calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!.churn_multiplier, r.perCandidate[0]!.delta.churn];
    };
    const frozen = preparedOf(problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30)] }), { uids: { "ev-own": "uid-m" }, meetingUids: { "m-1": "uid-m" } });
    expect(await multiplierIn([frozen])).toEqual([1, 192 * 50]);
    const M = task({
      id: "m-1",
      context: "meeting",
      must_include: true,
      churn_multiplier: 3,
      previous_placement: [{ chunk_id: "m-1#0", start: "2026-05-20T13:00:00" as never }],
    });
    const promoted = preparedOf(problem({ tasks: [...problem().tasks, M] }), { meetingUids: { "m-1": "uid-m" } });
    expect(await multiplierIn([promoted])).toEqual([3, 192 * 50 * 3]);
  });

  it("G1: an attendee is not charged churn whatever the subject's churnMultiplier", async () => {
    const p = problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: {
          kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00"),
          churnMultiplier: 4,
        },
        prepared: [preparedOf(p, { uids: { "ev-copy": "uid-m" } })],
        candidates: [cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    const synthetic = calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!;
    expect(synthetic.previous_placement).toEqual([]);
    expect(synthetic.churn_multiplier).toBe(1);
    expect(r.perCandidate[0]!.delta.churn).toBe(0);
  });

  it("test 4: an attendee's copy leaves their external_pinned and is not charged churn", async () => {
    const p = problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({
        subject: { kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") },
        prepared: [preparedOf(p, { uids: { "ev-copy": "uid-m" } })],
        candidates: [cand("2026-05-20T13:00:00", 0), cand("2026-05-22T13:00:00", 0)],
      }),
      { solve },
    );
    expect(calls[0]!.problem.external_pinned).toEqual([]);
    expect(calls[1]!.problem.tasks.find((t) => t.id === SYNTHETIC_TASK_ID)!.previous_placement).toEqual([]);
    expect(r.perCandidate.map((c) => [c.source, c.delta.churn])).toEqual([["exact", 0], ["exact", 0]]);
  });
});

describe("pricePerson: shared meetings (D12)", () => {
  const OWNED = task({
    id: "m-shared",
    context: "meeting",
    must_include: true,
    previous_placement: [{ chunk_id: "m-shared#0", start: "2026-05-20T13:00:00" as never }],
    availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
  });

  it("the organiser reports where each sharedOwned meeting landed, per candidate", async () => {
    const p = problem({ tasks: [...problem().tasks, OWNED] });
    const r = await pricePerson(
      env,
      leaf({ sharedOwned: ["uid-s"], prepared: [preparedOf(p, { meetingUids: { "m-shared": "uid-s" } })], candidates: [cand("2026-05-21T13:00:00", 0), cand("2026-05-20T13:00:00", 0)] }),
    );
    // Away from it: it stays put. Over it: it moves within its mask.
    expect(r.perCandidate[0]!.landed).toEqual([{ iCalUID: "uid-s", start: at("2026-05-20T13:00:00"), end: at("2026-05-20T13:30:00") }]);
    const moved = r.perCandidate[1]!.landed;
    expect(moved).toHaveLength(1);
    expect(moved[0]!.start).not.toBe(at("2026-05-20T13:00:00"));
    expect(r.perCandidate[1]!.delta.churn).toBeGreaterThan(0);
  });

  it("a sharedOwned meeting the leaf's own prepare found frozen (only a busy block) is reported where it stays, never omitted", async () => {
    // The RPC leaf re-prepares after the master: a failed guest free/busy
    // read (or the clock) can freeze the meeting into an external. Omitting
    // it would leave the attendee's copy removed with no pin in its place.
    const p = problem({ external: [external("ev-s", "2026-05-20T13:00:00", 30)] });
    const r = await pricePerson(
      env,
      leaf({ sharedOwned: ["uid-s"], prepared: [preparedOf(p, { uids: { "ev-s": "uid-s" } })], candidates: [cand("2026-05-21T13:00:00", 0)] }),
    );
    expect(r.perCandidate[0]!.source).toBe("exact");
    expect(r.perCandidate[0]!.landed).toEqual([{ iCalUID: "uid-s", start: at("2026-05-20T13:00:00"), end: at("2026-05-20T13:30:00") }]);
  });

  it("a 50-minute shared meeting lands on its quarter-rounded wire span, so the attendee's pin solves exact", async () => {
    const SHORT = task({
      ...OWNED,
      chunks: [{ chunk_id: "m-shared#0", duration_minutes: 60 }],
    });
    const org = preparedOf(problem({ tasks: [...problem().tasks, SHORT] }), { meetingUids: { "m-shared": "uid-s" } });
    org.realDurationByChunkId = new Map([["m-shared#0", 50]]);
    const r = await pricePerson(env, leaf({ sharedOwned: ["uid-s"], prepared: [org], candidates: [cand("2026-05-21T13:00:00", 0)] }));
    const landed = r.perCandidate[0]!.landed;
    expect(landed).toEqual([{ iCalUID: "uid-s", start: at("2026-05-20T13:00:00"), end: at("2026-05-20T14:00:00") }]);
    const attendee = await pricePerson(
      env,
      leaf({
        sharedAttended: ["uid-s"],
        prepared: [preparedOf(problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 60)] }), { uids: { "ev-copy": "uid-s" } })],
        candidates: [cand("2026-05-21T13:00:00", 0, { pins: landed })],
      }),
    );
    expect(attendee.perCandidate[0]!.source).toBe("exact");
  });

  it("a frozen (cycle back-edge) owned meeting stays busy at its slot: the candidate over it is infeasible", async () => {
    const p = problem({ tasks: [...problem().tasks, OWNED] });
    const { solve, calls } = spySolve();
    const r = await pricePerson(
      env,
      leaf({ frozenOwned: ["uid-s"], prepared: [preparedOf(p, { meetingUids: { "m-shared": "uid-s" } })], candidates: [cand("2026-05-20T13:00:00", 0)] }),
      { solve },
    );
    expect(calls[0]!.problem.tasks.map((t) => t.id)).toEqual(["deep-0"]);
    expect(calls[0]!.problem.external_pinned.map((e) => e.start)).toEqual(["2026-05-20T13:00:00"]);
    expect(r.perCandidate[0]!.source).toBe("infeasible");
  });

  it("an attendee's copy is replaced per candidate by the organiser's landing; a dropped one leaves entirely", async () => {
    const p = problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 30)] });
    const { solve, calls } = spySolve();
    await pricePerson(
      env,
      leaf({
        sharedAttended: ["uid-s"],
        prepared: [preparedOf(p, { uids: { "ev-copy": "uid-s" } })],
        candidates: [
          cand("2026-05-20T13:00:00", 0, { pins: [{ iCalUID: "uid-s", start: at("2026-05-20T15:00:00"), end: at("2026-05-20T15:30:00") }] }),
          cand("2026-05-21T13:00:00", 1, { pins: [] }),
        ],
      }),
      { solve },
    );
    // The baseline keeps the attendee's copy where it is.
    expect(calls[0]!.problem.external_pinned.map((e) => e.start)).toEqual(["2026-05-20T13:00:00"]);
    expect(calls[1]!.problem.external_pinned.map((e) => e.start)).toEqual(["2026-05-20T15:00:00"]);
    expect(calls[2]!.problem.external_pinned).toEqual([]);
  });
});

describe("pricePerson: no titles leave the leaf", () => {
  it("test 8: the serialised PersonPricing carries no task or event title", async () => {
    const p = problem({
      tasks: [
        task({ id: "deep-0", context: "deep", priority: 60, title: "Secret deep work" }),
        task({ id: "adm", context: "admin", title: "Confidential board prep", availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T13:30:00" as never }] }),
      ],
      external: [external("ev", "2026-05-19T10:00:00", 60, "Private dentist")],
    });
    const r = await pricePerson(env, leaf({ prepared: [preparedOf(p)], candidates: [cand("2026-05-20T13:00:00", 0), cand("2026-05-19T10:00:00", 0)] }));
    const text = JSON.stringify(r);
    for (const title of ["Secret deep work", "Confidential board prep", "Private dentist", "deep-0", "adm"]) expect(text).not.toContain(title);
  });
});
