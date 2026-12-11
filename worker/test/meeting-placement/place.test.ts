// placeMeeting, the placement core (card M8; plan "Shared placement core",
// D12, "Per-person leaves and fan-out", "Search" steps 3–6). Prepared weeks
// are injected (hand-built), the engine is real, the clock is fake.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { solveProblem } from "../../src/engine/engine";
import type { EngineBudgets, EngineResult, Problem } from "../../src/engine/types";
import { normalisedSum } from "../../src/meeting-placement/policy";
import { inProcessLeafRunner, type LeafRunner, type PersonLeafRequest, type PersonPricing } from "../../src/meeting-placement/leaf-runner";
import { placeMeeting, type PlacementRequest, type PricedSlot } from "../../src/meeting-placement/place";
import { SYNTHETIC_TASK_ID } from "../../src/meeting-placement/what-if";
import type { Participant } from "../../src/meeting-placement/participants";
import { IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { occurrenceKey, type PreparedProblem } from "../../src/planning/prepare-problem";
import { at, external, NOW_MS, preparedOf, problem, task, TZ, WEEK1 } from "./placement-fixtures";

const FRED = "fred@x.com";
const VERA = "vera@x.com";
const AMY = "amy@x.com";
const CAL = "cal@y.com";

const opt = (subject: string, role: "requester" | "attendee" = "attendee", limited = false): Participant => ({
  email: subject,
  kind: "optical",
  role,
  subject,
  limited,
  busy: role === "requester" ? null : [],
});

/** Wed 2026-05-20, 13:00–15:00 Sydney: K small, every slot in the meeting plateau. */
const WED = { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T15:00:00") };

function request(over: Partial<PlacementRequest> = {}): PlacementRequest {
  return {
    subject: { kind: "new" },
    durationMinutes: 30,
    window: WED,
    participants: [opt(FRED, "requester"), opt(VERA)],
    prepared: new Map([
      [FRED, [preparedOf(problem())]],
      [VERA, [preparedOf(problem())]],
    ]),
    budget: { wallMs: Infinity, nodesPerPass: 2000, perPassWallMs: Infinity },
    shortlist: 4,
    minNoticeMinutes: 0,
    policy: normalisedSum,
    leafRunner: inProcessLeafRunner(env),
    ...over,
  };
}

const deps = { now: () => NOW_MS };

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

describe("placeMeeting: the leaf runner (3a)", () => {
  it("calls only request.leafRunner, once per wave, with one leaf per Optical person carrying all K candidates", async () => {
    const inner = inProcessLeafRunner(env);
    const runner = vi.fn<LeafRunner>((leaves) => inner(leaves));
    const r = await placeMeeting(env, request({ leafRunner: runner }), { ...deps, prepareWeeks: vi.fn(), calendarFor: vi.fn() });
    expect(runner).toHaveBeenCalledTimes(1);
    const leaves = runner.mock.calls[0]![0];
    expect(leaves.map((l) => l.person.subject)).toEqual([FRED, VERA]);
    for (const l of leaves) expect(l.candidates).toHaveLength(4);
    expect(r.options.length).toBeGreaterThan(0);
  });

  it("combines results in sorted-subject order whatever order the runner returns them in", async () => {
    const inner = inProcessLeafRunner(env);
    const reversed: LeafRunner = async (leaves) => (await inner(leaves)).reverse();
    // the operator's meeting curve peaks 14:00–16:00: the early slots cost him fit.
    const vera = problem();
    vera.contexts = vera.contexts.map((c) =>
      c.context === "meeting" ? { ...c, fit_curve: { peak_start: "14:00:00", peak_end: "16:00:00", falloff_end: "17:00:00" } } : c,
    );
    const prepared = new Map([
      [FRED, [preparedOf(problem())]],
      [VERA, [preparedOf(vera)]],
    ]);
    const a = await placeMeeting(env, request({ prepared }), deps);
    const b = await placeMeeting(env, request({ prepared, leafRunner: reversed }), deps);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    // The participants' own order is kept in each option, and each person
    // carries their own policy terms: Fred's plateau is flat, the operator's isn't.
    expect(a.options[0]!.attendees.map((x) => x.email)).toEqual([FRED, VERA]);
    const norm = (email: string) => a.options.map((o) => {
      const x = o.attendees.find((y) => y.email === email)!;
      return x.kind === "optical" ? x.normalised : NaN;
    });
    expect(norm(FRED).every((n) => n === 0)).toBe(true);
    expect(norm(VERA).some((n) => n > 0)).toBe(true);
  });

  it("the in-process runner runs leaves one after another", async () => {
    const order: string[] = [];
    const solve = (p: Problem, b: EngineBudgets): EngineResult => {
      order.push(p.tasks.some((t) => t.id === "v-mark") ? "vera" : "fred");
      return solveProblem(p, b);
    };
    const prepared = new Map([
      [FRED, [preparedOf(problem())]],
      [VERA, [preparedOf(problem({ tasks: [task({ id: "v-mark", context: "deep" })] }))]],
    ]);
    await placeMeeting(env, request({ prepared, leafRunner: inProcessLeafRunner(env, { solve }) }), deps);
    expect(order).toEqual([...Array(5).fill("fred"), ...Array(5).fill("vera")]);
  });
});

describe("placeMeeting: budgets (step 6)", () => {
  it("each leaf gets wallMs / nOptical: with a budget that fits two leaves, all three people get exact slots", async () => {
    let t = NOW_MS;
    const solve = (p: Problem, b: EngineBudgets): EngineResult => {
      if (p.tasks.some((x) => x.id === SYNTHETIC_TASK_ID)) t += 100;
      return solveProblem(p, b);
    };
    const runner = inProcessLeafRunner(env, { solve, now: () => t });
    const spy = vi.fn<LeafRunner>((leaves) => runner(leaves));
    const r = await placeMeeting(
      env,
      request({
        participants: [opt(AMY, "requester"), opt(FRED), opt(VERA)],
        prepared: new Map([AMY, FRED, VERA].map((s) => [s, [preparedOf(problem())]])),
        budget: { wallMs: 600, nodesPerPass: 2000, perPassWallMs: Infinity },
        leafRunner: spy,
      }),
      { now: () => t },
    );
    expect(spy.mock.calls[0]![0].map((l) => l.budget)).toEqual(Array(3).fill({ wallMs: 200, nodesPerPass: 2000, perPassWallMs: Infinity }));
    for (const o of r.options) {
      for (const a of o.attendees) if (a.kind === "optical") expect(a.certified).toBe(false);
    }
    // Two exact slots per person, the same two (best estimates) for everyone.
    const exact = (email: string) => r.options.filter((o) => o.attendees.some((a) => a.email === email && a.kind === "optical" && a.source === "exact")).length;
    expect([exact(AMY), exact(FRED), exact(VERA)]).toEqual([2, 2, 2]);
    expect(r.certified).toBe(false);
  });

  it("the wall includes the prepares: each leaf gets what remains / nOptical, or 0 once the reads spent it all", async () => {
    for (const [spent, perLeaf] of [[300, 300], [1200, 0]] as const) {
      let t = NOW_MS;
      const prepareWeeks = vi.fn(async () => {
        t += spent / 2; // two people prepared
        return { homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem())]]) };
      });
      const inner = inProcessLeafRunner(env, { now: () => t });
      const runner = vi.fn<LeafRunner>((leaves) => inner(leaves));
      await placeMeeting(
        env,
        request({ prepared: undefined, budget: { wallMs: 900, nodesPerPass: 2000, perPassWallMs: Infinity }, leafRunner: runner }),
        { now: () => t, prepareWeeks: prepareWeeks as never, calendarFor: async () => ({}) as never },
      );
      expect(prepareWeeks).toHaveBeenCalledTimes(2);
      expect(runner.mock.calls[0]![0].map((l) => l.budget.wallMs), `spent ${spent}`).toEqual([perLeaf, perLeaf]);
    }
  });

  it("certified is per person, and the result's flag is the AND", async () => {
    const crowdedTasks = [];
    for (let i = 0; i < 25; i++) {
      crowdedTasks.push(
        task({ id: `t${i}`, context: i % 2 ? "deep" : "admin", priority: 30 + i, chunks: [{ chunk_id: `t${i}#0`, duration_minutes: 60 }, { chunk_id: `t${i}#1`, duration_minutes: 45 }] }),
      );
    }
    const r = await placeMeeting(
      env,
      request({
        prepared: new Map([
          [FRED, [preparedOf(problem())]],
          [VERA, [preparedOf(problem({ tasks: crowdedTasks }))]],
        ]),
        budget: { wallMs: Infinity, nodesPerPass: 50, perPassWallMs: Infinity },
      }),
      deps,
    );
    const person = (email: string) => r.options[0]!.attendees.find((a) => a.email === email)!;
    expect(person(FRED)).toMatchObject({ kind: "optical", certified: true });
    expect(person(VERA)).toMatchObject({ kind: "optical", certified: false });
    expect(r.certified).toBe(false);
  });
});

describe("placeMeeting: outcomes across people", () => {
  it("a slot infeasible for one person (demoted pin) is removed for everyone", async () => {
    // the operator's busy block is invisible to the grid (his prepared busyEvents
    // omit it), so the 13:00 pin lands on it and the engine demotes it.
    const v = preparedOf(problem({ external: [external("hidden", "2026-05-20T13:00:00", 30)] }));
    v.busyEvents = [];
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]], [VERA, [v]]]) }), deps);
    expect(r.options.map((o) => o.start)).not.toContain(at("2026-05-20T13:00:00"));
    expect(r.options.length).toBeGreaterThan(0);
  });

  it("an unsat baseline: the find still answers, that person certified false", async () => {
    const lines = logLines();
    const bad = problem({ external: [external("a", "2026-05-19T10:00:00", 60), external("b", "2026-05-19T10:30:00", 60)] });
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]], [VERA, [preparedOf(bad)]]]) }), deps);
    expect(r.options.length).toBeGreaterThan(0);
    const v = r.options[0]!.attendees.find((a) => a.email === VERA)!;
    expect(v).toMatchObject({ kind: "optical", certified: false, source: "estimate" });
    expect(lines.some((l) => l.includes("meeting_find_person_unsat"))).toBe(true);
  });

  it("calendar-only participants constrain the grid and carry kind + reason, no cost", async () => {
    const r = await placeMeeting(
      env,
      request({
        participants: [opt(FRED, "requester"), { email: CAL, kind: "calendar_only", reason: "not_member", busy: [{ start: at("2026-05-20T13:00:00"), end: at("2026-05-20T14:00:00") }] }],
        prepared: new Map([[FRED, [preparedOf(problem())]]]),
      }),
      deps,
    );
    expect(r.options.map((o) => o.start).sort()).toEqual([at("2026-05-20T14:00:00"), at("2026-05-20T14:15:00"), at("2026-05-20T14:30:00")]);
    expect(r.options[0]!.attendees[1]).toEqual({ email: CAL, kind: "calendar_only", reason: "not_member" });
  });

  it("ranks by the policy's keys: drops first", async () => {
    // the operator's admin task can only go 13:00–13:30: a meeting over it drops
    // it. Every slot that drops it ranks behind every slot that doesn't.
    const v = problem({
      tasks: [task({ id: "adm", context: "admin", priority: 10, availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T13:30:00" as never }] })],
    });
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]], [VERA, [preparedOf(v)]]]) }), deps);
    const firstDrop = r.options.findIndex((o) => o.drops > 0);
    expect(firstDrop).toBeGreaterThan(0);
    expect(r.options.slice(firstDrop).every((o) => o.drops > 0)).toBe(true);
    const at13 = r.options.find((o) => o.start === at("2026-05-20T13:00:00"))!;
    expect(at13.drops).toBeGreaterThan(0);
    const vera = at13.attendees.find((a) => a.email === VERA)!;
    expect(vera).toMatchObject({ dropped: 1 });
    expect(vera.kind === "optical" && vera.drop).toBeGreaterThan(0);
  });
});

describe("placeMeeting: estimates on the drops key (code-review 3)", () => {
  // Fred alone, 5 shortlisted slots. The runner prices the first three
  // exactly with the given drops and leaves the last two on their estimate
  // (drop 0, since an estimate carries no drop information). Fits are
  // distinct so the second key orders everything.
  async function run(exactDrops: number[]) {
    const fits = [30, 10, 50, 20, 40];
    const inner = inProcessLeafRunner(env);
    let order: string[] = [];
    const runner: LeafRunner = async (leaves) => {
      order = leaves[0]!.candidates.map((c) => c.start);
      return (await inner(leaves)).map((p) => ({
        ...p,
        perCandidate: p.perCandidate.map((c, i) => ({
          ...c,
          source: i < exactDrops.length ? ("exact" as const) : ("estimate" as const),
          delta: { lateness: 0, fit: fits[i]!, churn: 0, daily_cap: 0, streak_cap: 0, drop: exactDrops[i] ?? 0, preferred_window: 0 },
          moved: 0,
          dropped: 0,
          landed: [],
        })),
      }));
    };
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester")], prepared: new Map([[FRED, [preparedOf(problem())]]]), shortlist: 5, leafRunner: runner }),
      deps,
    );
    const fitOf = (start: string) => fits[order.indexOf(start)]!;
    return { r, fitOf, order };
  }

  it("every exact slot drops a task: estimates tie the best exact drop, never beat it, and the options rank by total", async () => {
    const { r, fitOf, order } = await run([200, 200, 200]);
    expect(r.options).toHaveLength(5);
    expect(r.options.map((o) => o.drops)).toEqual([0, 0, 0, 0, 0]);
    expect(r.options.map((o) => fitOf(o.start))).toEqual([10, 20, 30, 40, 50]);
    // D8 output unchanged: the estimate still reports its own (zero) drop.
    const estimate = r.options.find((o) => o.start === order[3])!.attendees[0]!;
    expect(estimate).toMatchObject({ kind: "optical", source: "estimate", drop: 0, drops: 0 });
    const exact = r.options.find((o) => o.start === order[0])!.attendees[0]!;
    expect(exact).toMatchObject({ kind: "optical", source: "exact", drop: 200, drops: 0 });
  });

  it("an exact slot with no drop still sets the floor: exact drops {0, 200} rank as before", async () => {
    const { r, fitOf } = await run([0, 200, 0]);
    expect(r.options.map((o) => [fitOf(o.start), o.drops])).toEqual([
      [20, 0],
      [30, 0],
      [40, 0],
      [50, 0],
      [10, 1],
    ]);
  });
});

describe("placeMeeting: shared meetings (D12)", () => {
  // Fred organises M (Wed 13:00, movable Wed 09–17); Victor attends it.
  const M = task({
    id: "m-fred",
    context: "meeting",
    must_include: true,
    previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T13:00:00" as never }],
    availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
  });
  // Victor organises N (Thu 13:00); Fred attends it (the cycle).
  const N = task({
    id: "n-vera",
    context: "meeting",
    must_include: true,
    previous_placement: [{ chunk_id: "n-vera#0", start: "2026-05-21T13:00:00" as never }],
    availability_windows: [{ start: "2026-05-21T09:00:00" as never, end: "2026-05-21T17:00:00" as never }],
  });

  function fredWeek(withN = false): PreparedProblem {
    return preparedOf(
      problem({ tasks: [...problem().tasks, M], external: withN ? [external("ev-n-copy", "2026-05-21T13:00:00", 30)] : [] }),
      { meetingUids: { "m-fred": "uid-m" }, uids: { "ev-n-copy": "uid-n" } },
    );
  }
  function victorWeek(withN = false): PreparedProblem {
    return preparedOf(
      problem({
        tasks: withN ? [...problem().tasks, N] : problem().tasks,
        external: [external("ev-m-copy", "2026-05-20T13:00:00", 30)],
      }),
      { uids: { "ev-m-copy": "uid-m" }, meetingUids: withN ? { "n-vera": "uid-n" } : {} },
    );
  }

  it("wave 2 prices Victor with Fred's landings; a slot over the meeting is offered and priced on both", async () => {
    const inner = inProcessLeafRunner(env);
    const waves: PersonLeafRequest[][] = [];
    const results: PersonPricing[][] = [];
    const runner: LeafRunner = async (leaves) => {
      waves.push(leaves);
      const r = await inner(leaves);
      results.push(r);
      return r;
    };
    // M's mask is narrowed to 13:00–14:00, so a meeting at 13:00 forces it
    // to 13:30, onto the operator's movable admin task.
    const narrowM = task({ ...M, availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T14:00:00" as never }] });
    const fred = preparedOf(problem({ tasks: [...problem().tasks, narrowM] }), { meetingUids: { "m-fred": "uid-m" } });
    const victorAdmin = task({ id: "v-admin", context: "admin", previous_placement: [{ chunk_id: "v-admin#0", start: "2026-05-20T13:30:00" as never }] });
    const victorW = preparedOf(problem({ tasks: [...problem().tasks, victorAdmin], external: [external("ev-m-copy", "2026-05-20T13:00:00", 30)] }), {
      uids: { "ev-m-copy": "uid-m" },
    });
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [fred]], [VERA, [victorW]]]), shortlist: 8, leafRunner: runner }), deps);
    expect(waves.map((w) => w.map((l) => l.person.subject))).toEqual([[FRED], [VERA]]);
    // The result reports the split (the meeting_find log line carries it).
    expect(r).toMatchObject({ waves: 2, shared: 1 });
    expect(waves[0]![0]!.sharedOwned).toEqual(["uid-m"]);
    expect(waves[1]![0]!.sharedAttended).toEqual(["uid-m"]);
    const over = at("2026-05-20T13:00:00");
    // the operator's pins for each candidate are Fred's landings.
    for (const c of waves[1]![0]!.candidates) {
      const fred = results[0]![0]!.perCandidate.find((x) => x.start === c.start)!;
      expect(c.pins).toEqual(fred.landed);
    }
    const opt13 = r.options.find((o) => o.start === over)!;
    expect(opt13).toBeDefined();
    const fredAt13 = opt13.attendees.find((a) => a.email === FRED)!;
    expect(fredAt13).toMatchObject({ kind: "optical", source: "exact" });
    expect(fredAt13.kind === "optical" && fredAt13.churn).toBeGreaterThan(0); // Fred moves M
    const landing = results[0]![0]!.perCandidate.find((x) => x.start === over)!.landed;
    expect(landing).toEqual([{ iCalUID: "uid-m", start: at("2026-05-20T13:30:00"), end: at("2026-05-20T14:00:00") }]);
    // M's landing displaces the operator's admin task: Victor pays churn for it.
    const victorAt13 = opt13.attendees.find((a) => a.email === VERA)!;
    expect(victorAt13).toMatchObject({ kind: "optical", source: "exact" });
    expect(victorAt13.kind === "optical" && victorAt13.churn).toBeGreaterThan(0);
    expect(victorAt13.kind === "optical" && victorAt13.moved).toBeGreaterThanOrEqual(1);
  });

  it("a cycle freezes the back-edge meeting by subject order, whatever the participant order, and logs it", async () => {
    for (const participants of [[opt(FRED, "requester"), opt(VERA)], [opt(VERA, "requester"), opt(FRED)]]) {
      vi.restoreAllMocks();
      const lines = logLines();
      const waves: PersonLeafRequest[][] = [];
      const inner = inProcessLeafRunner(env);
      await placeMeeting(
        env,
        request({
          participants,
          prepared: new Map([[FRED, [fredWeek(true)]], [VERA, [victorWeek(true)]]]),
          window: { start: at("2026-05-20T13:00:00"), end: at("2026-05-21T15:00:00") },
          leafRunner: async (leaves) => {
            waves.push(leaves);
            return inner(leaves);
          },
        }),
        deps,
      );
      // fred < vera: Fred→Victor (M) is kept, Victor→Fred (N) is the back edge.
      expect(waves.map((w) => w.map((l) => [l.person.subject, l.sharedOwned, l.sharedAttended, l.frozenOwned]))).toEqual([
        [[FRED, ["uid-m"], [], []]],
        [[VERA, [], ["uid-m"], ["uid-n"]]],
      ]);
      // N stays busy for Fred: no candidate at Thu 13:00.
      expect(waves[0]![0]!.candidates.map((c) => c.start)).not.toContain(at("2026-05-21T13:00:00"));
      expect(lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : l))).toContainEqual({ msg: "meeting_find_shared_cycle", count: 1 });
    }
  });

  it("G6: logTag names the shared-cycle line (a group move's)", async () => {
    const lines = logLines();
    await placeMeeting(
      env,
      request({
        prepared: new Map([[FRED, [fredWeek(true)]], [VERA, [victorWeek(true)]]]),
        window: { start: at("2026-05-20T13:00:00"), end: at("2026-05-21T15:00:00") },
        logTag: "group_move",
      }),
      deps,
    );
    const parsed = lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : l));
    expect(parsed).toContainEqual({ msg: "group_move_shared_cycle", count: 1 });
    expect(lines.some((l) => l.includes("meeting_find_"))).toBe(false);
  });

  it("a dropped shared meeting leaves the operator's problem entirely; a slot Fred didn't solve stays on the operator's estimate", async () => {
    const waves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    const runner: LeafRunner = async (leaves) => {
      waves.push(leaves);
      const r = await inner(leaves);
      if (leaves[0]!.person.subject !== FRED) return r;
      // Fred's leaf: 13:00 solved with M dropped; 14:00 and 13:15 unsolved.
      return r.map((p) => ({
        ...p,
        perCandidate: p.perCandidate.map((c) =>
          c.start === at("2026-05-20T13:00:00")
            ? { ...c, source: "exact" as const, landed: [] }
            : c.start === at("2026-05-20T14:00:00") || c.start === at("2026-05-20T13:15:00")
              ? { ...c, source: "estimate" as const, landed: [] }
              : c,
        ),
      }));
    };
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [fredWeek()]], [VERA, [victorWeek()]]]), shortlist: 8, leafRunner: runner }), deps);
    const victorStarts = waves[1]![0]!.candidates.map((c) => c.start);
    expect(waves[1]![0]!.candidates.find((c) => c.start === at("2026-05-20T13:00:00"))!.pins).toEqual([]);
    // Where M lands for an unsolved organiser slot is unknown: Victor is not
    // priced on a guess.
    expect(victorStarts).not.toContain(at("2026-05-20T14:00:00"));
    expect(victorStarts).not.toContain(at("2026-05-20T13:15:00"));
    const victorAt = (local: string) => r.options.find((o) => o.start === at(local))!.attendees.find((a) => a.email === VERA)!;
    expect(victorAt("2026-05-20T14:00:00")).toMatchObject({ kind: "optical", source: "estimate", certified: false });
    expect(victorAt("2026-05-20T13:00:00")).toMatchObject({ kind: "optical", source: "exact" });
  });
});

describe("placeMeeting: the existing subject", () => {
  it("test 4: the current slot is offered and costs the organiser 0 churn; the attendee's copy leaves their week", async () => {
    const M = task({
      id: "m-fred",
      context: "meeting",
      must_include: true,
      churn_multiplier: 2,
      previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T13:00:00" as never }],
      availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
    });
    // Prepared weeks key each occurrence (iCalUID + start); the request names
    // the meeting by its iCalUID and current start, and the core keys it.
    const KEY = occurrenceKey("uid-m", at("2026-05-20T13:00:00"))!;
    const fred = preparedOf(problem({ tasks: [...problem().tasks, M] }), { meetingUids: { "m-fred": KEY } });
    const vera = preparedOf(problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 30)] }), { uids: { "ev-copy": KEY } });
    const waves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    const r = await placeMeeting(
      env,
      request({
        subject: { kind: "existing", iCalUID: "uid-m", currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") },
        prepared: new Map([[FRED, [fred]], [VERA, [vera]]]),
        shortlist: 8,
        leafRunner: async (leaves) => {
          waves.push(leaves);
          return inner(leaves);
        },
      }),
      deps,
    );
    // The subject is not a shared meeting: one wave.
    expect(waves).toHaveLength(1);
    expect(r).toMatchObject({ waves: 1, shared: 0 });
    const stay = r.options.find((o) => o.start === at("2026-05-20T13:00:00"))!;
    const moved = r.options.find((o) => o.start === at("2026-05-20T14:30:00"))!;
    const churn = (o: typeof stay, email: string) => {
      const a = o.attendees.find((x) => x.email === email)!;
      return a.kind === "optical" ? a.churn : NaN;
    };
    expect(churn(stay, FRED)).toBe(0);
    expect(churn(moved, FRED)).toBe(6 * 50 * 2);
    expect(churn(moved, VERA)).toBe(0);
  });
});

describe("placeMeeting: the existing subject's churnMultiplier and stayPut (G1)", () => {
  const CURRENT = { currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") };
  const KEY = occurrenceKey("uid-m", CURRENT.currentStart)!;
  const promoted = () => {
    const M = task({
      id: "m-fred",
      context: "meeting",
      must_include: true,
      churn_multiplier: 2,
      previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T13:00:00" as never }],
      availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
    });
    return preparedOf(problem({ tasks: [...problem().tasks, M] }), { meetingUids: { "m-fred": KEY } });
  };
  /** A found meeting: the organiser's row exists (meetingICalUIDs) but the
   *  event is frozen, so it is a busy block and no task carries it. */
  const frozen = () =>
    preparedOf(problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30)] }), { uids: { "ev-own": KEY }, meetingUids: { "m-fred": KEY } });
  const victorCopy = () => preparedOf(problem({ external: [external("ev-copy", "2026-05-20T13:00:00", 30)] }), { uids: { "ev-copy": KEY } });
  const churnOf = (o: PricedSlot, email: string): number => {
    const a = o.attendees.find((x) => x.email === email)!;
    return a.kind === "optical" ? a.churn : NaN;
  };

  it("a frozen organiser copy is charged churn × the subject's churnMultiplier; without one, × 1 as before", async () => {
    const run = (churnMultiplier?: number) =>
      placeMeeting(
        env,
        request({
          subject: { kind: "existing", iCalUID: "uid-m", ...CURRENT, ...(churnMultiplier !== undefined ? { churnMultiplier } : {}) },
          prepared: new Map([[FRED, [frozen()]], [VERA, [victorCopy()]]]),
          shortlist: 8,
        }),
        deps,
      );
    const moved = (r: Awaited<ReturnType<typeof run>>) => r.options.find((o) => o.start === at("2026-05-20T14:30:00"))!;
    const stay = (r: Awaited<ReturnType<typeof run>>) => r.options.find((o) => o.start === CURRENT.currentStart)!;
    const given = await run(7);
    expect(churnOf(moved(given), FRED)).toBe(6 * 50 * 7);
    expect(churnOf(stay(given), FRED)).toBe(0);
    expect(churnOf(moved(given), VERA)).toBe(0);
    expect(churnOf(moved(await run()), FRED)).toBe(6 * 50);
  });

  it("stayPut:false (a displaced meeting): no leaf is asked about the current start and no option sits on it", async () => {
    const waves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    const run = (stayPut?: boolean) =>
      placeMeeting(
        env,
        request({
          subject: { kind: "existing", iCalUID: "uid-m", ...CURRENT, ...(stayPut !== undefined ? { stayPut } : {}) },
          prepared: new Map([[FRED, [promoted()]], [VERA, [victorCopy()]]]),
          shortlist: 8,
          leafRunner: async (leaves) => {
            waves.push(leaves);
            return inner(leaves);
          },
        }),
        deps,
      );
    const displaced = await run(false);
    expect(displaced.options.length).toBeGreaterThan(0);
    expect(displaced.options.map((o) => o.start)).not.toContain(CURRENT.currentStart);
    expect(waves.flat().flatMap((l) => l.candidates.map((c) => c.start))).not.toContain(CURRENT.currentStart);
    // Every remaining option is a move: the organiser pays churn on each.
    for (const o of displaced.options) expect(churnOf(o, FRED)).toBeGreaterThan(0);
    // The default (and stayPut:true) keeps the current start, as before.
    expect((await run()).options.map((o) => o.start)).toContain(CURRENT.currentStart);
    expect((await run(true)).options.map((o) => o.start)).toContain(CURRENT.currentStart);
  });

  it("stayPut:false with the current start the only common slot: no options, the runner never called", async () => {
    const leafRunner = vi.fn(async () => [] as PersonPricing[]);
    const r = await placeMeeting(
      env,
      request({
        subject: { kind: "existing", iCalUID: "uid-m", ...CURRENT, stayPut: false },
        window: { start: CURRENT.currentStart, end: CURRENT.currentEnd },
        prepared: new Map([[FRED, [promoted()]], [VERA, [victorCopy()]]]),
        leafRunner,
      }),
      deps,
    );
    expect(r.options).toEqual([]);
    expect(leafRunner).not.toHaveBeenCalled();
  });
});

describe("placeMeeting: the stay-put start is always priced (G6, G-D4)", () => {
  // A whole day of candidates and a shortlist of 2: the meeting sits at 16:30,
  // where the organiser's meeting curve has fallen away, so its estimate
  // loses to the plateau and the shortlist alone would cut it. A fit move
  // must beat staying, so staying has to be among the priced slots.
  const CURRENT = { currentStart: at("2026-05-20T16:30:00"), currentEnd: at("2026-05-20T17:00:00") };
  const KEY = occurrenceKey("uid-m", CURRENT.currentStart)!;
  const DAY = { start: at("2026-05-20T09:00:00"), end: at("2026-05-20T17:00:00") };
  const fred = () => {
    const M = task({
      id: "m-fred",
      context: "meeting",
      must_include: true,
      churn_multiplier: 2,
      previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T16:30:00" as never }],
      availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
    });
    return preparedOf(problem({ tasks: [...problem().tasks, M] }), { meetingUids: { "m-fred": KEY } });
  };
  const vera = () => preparedOf(problem({ external: [external("ev-copy", "2026-05-20T16:30:00", 30)] }), { uids: { "ev-copy": KEY } });
  const run = (subject: PlacementRequest["subject"], leaves: PersonLeafRequest[][] = []) => {
    const inner = inProcessLeafRunner(env);
    return placeMeeting(
      env,
      request({
        subject,
        window: DAY,
        prepared: new Map([[FRED, [fred()]], [VERA, [vera()]]]),
        shortlist: 2,
        leafRunner: async (l) => {
          leaves.push(l);
          return inner(l);
        },
      }),
      deps,
    );
  };

  it("an existing subject's current start is priced exactly beside the K shortlisted slots", async () => {
    const leaves: PersonLeafRequest[][] = [];
    const r = await run({ kind: "existing", iCalUID: "uid-m", ...CURRENT }, leaves);
    for (const l of leaves.flat()) {
      expect(l.candidates).toHaveLength(3);
      expect(l.candidates.map((c) => c.start)).toContain(CURRENT.currentStart);
    }
    const stay = r.options.find((o) => o.start === CURRENT.currentStart)!;
    expect(stay.attendees.map((a) => a.kind === "optical" && a.source)).toEqual(["exact", "exact"]);
    expect(stay.attendees[0]).toMatchObject({ email: FRED, churn: 0 });
    expect(r.options).toHaveLength(3);
  });

  it("stayPut:false and a new meeting keep exactly K slots", async () => {
    const displaced: PersonLeafRequest[][] = [];
    await run({ kind: "existing", iCalUID: "uid-m", ...CURRENT, stayPut: false }, displaced);
    for (const l of displaced.flat()) {
      expect(l.candidates).toHaveLength(2);
      expect(l.candidates.map((c) => c.start)).not.toContain(CURRENT.currentStart);
    }
    const fresh: PersonLeafRequest[][] = [];
    await run({ kind: "new" }, fresh);
    for (const l of fresh.flat()) expect(l.candidates).toHaveLength(2);
  });

  it("a current start the shortlist already holds is not added twice", async () => {
    const leaves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    await placeMeeting(
      env,
      request({
        subject: { kind: "existing", iCalUID: "uid-m", ...CURRENT },
        window: { start: CURRENT.currentStart, end: CURRENT.currentEnd },
        prepared: new Map([[FRED, [fred()]], [VERA, [vera()]]]),
        shortlist: 2,
        leafRunner: async (l) => {
          leaves.push(l);
          return inner(l);
        },
      }),
      deps,
    );
    for (const l of leaves.flat()) expect(l.candidates.map((c) => c.start)).toEqual([CURRENT.currentStart]);
  });
});

describe("placeMeeting: the shortlist estimate charges the organiser's move of an existing subject", () => {
  // Fred's meeting sits at Wed 16:15 and is displaced. Wed 16:00 is a quarter
  // away, a little down the meeting curve's falloff; Thursday's plateau is
  // free of fit but a day's churn away. The exact what-if charges the
  // organiser that churn (|Δ| quarters × churn × multiplier), so the estimate
  // that picks the K slots must too: without it every plateau slot outranks
  // Wed 16:00, the near slot is never priced, and the meeting moves a day.
  const CURRENT = { currentStart: at("2026-05-20T16:15:00"), currentEnd: at("2026-05-20T16:45:00") };
  const KEY = occurrenceKey("uid-m", CURRENT.currentStart)!;
  const NEAR = at("2026-05-20T16:00:00");
  const fred = () => {
    const M = task({
      id: "m-fred",
      context: "meeting",
      must_include: true,
      churn_multiplier: 2,
      previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T16:15:00" as never }],
      availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-21T17:00:00" as never }],
    });
    return preparedOf(problem({ tasks: [M] }), { meetingUids: { "m-fred": KEY } });
  };
  const vera = () => preparedOf(problem({ tasks: [], external: [external("ev-copy", "2026-05-20T16:15:00", 30)] }), { uids: { "ev-copy": KEY } });

  it("a displaced meeting's near slot is shortlisted ahead of a day-away plateau, and wins", async () => {
    const leaves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    const r = await placeMeeting(
      env,
      request({
        subject: { kind: "existing", iCalUID: "uid-m", ...CURRENT, stayPut: false },
        window: { start: at("2026-05-20T16:00:00"), end: at("2026-05-21T17:00:00") },
        prepared: new Map([[FRED, [fred()]], [VERA, [vera()]]]),
        shortlist: 2,
        leafRunner: async (l) => {
          leaves.push(l);
          return inner(l);
        },
      }),
      deps,
    );
    for (const l of leaves.flat()) expect(l.candidates.map((c) => c.start)).toContain(NEAR);
    expect(r.options[0]?.start).toBe(NEAR);
  });
});

describe("placeMeeting: an existing subject freezes every other shared meeting (G21, G-D19c)", () => {
  // Fred organises MB (the subject, Wed 14:30) with Victor. Victor organises
  // MA (Wed 13:00) with Fred. A group move moves MB only: MA stays where it
  // is, so its slot is hard busy for Fred and MB must never land on it.
  // the operator's week makes 13:00 the group's cheapest slot if MA could move
  // out of the way: 14:00 costs him one task, 14:15 two, 13:00 none.
  const MB = { currentStart: at("2026-05-20T14:30:00"), currentEnd: at("2026-05-20T15:00:00") };
  const KEY_B = occurrenceKey("uid-b", MB.currentStart)!;
  const KEY_A = occurrenceKey("uid-a", at("2026-05-20T13:00:00"))!;
  const T1300 = at("2026-05-20T13:00:00");
  const T1400 = at("2026-05-20T14:00:00");
  const T1415 = at("2026-05-20T14:15:00");
  const wedAll = [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }];
  const onlyAt = (id: string, start: string, end: string) =>
    task({ id, context: "deep", priority: 60, availability_windows: [{ start: start as never, end: end as never }] });

  const fredWeek = (withMB = true): PreparedProblem =>
    preparedOf(
      problem({
        tasks: [
          ...problem().tasks,
          ...(withMB
            ? [task({
                id: "mb-fred", context: "meeting", must_include: true, churn_multiplier: 2,
                previous_placement: [{ chunk_id: "mb-fred#0", start: "2026-05-20T14:30:00" as never }],
                availability_windows: wedAll,
              })]
            : []),
        ],
        external: [external("ev-ma-copy", "2026-05-20T13:00:00", 30)],
      }),
      { uids: { "ev-ma-copy": KEY_A }, meetingUids: withMB ? { "mb-fred": KEY_B } : {} },
    );
  const victorWeek = (withMB = true): PreparedProblem =>
    preparedOf(
      problem({
        tasks: [
          ...problem().tasks,
          task({
            id: "ma-vera", context: "meeting", must_include: true,
            previous_placement: [{ chunk_id: "ma-vera#0", start: "2026-05-20T13:00:00" as never }],
            availability_windows: wedAll,
          }),
          onlyAt("v-1", "2026-05-20T14:00:00", "2026-05-20T14:30:00"),
          onlyAt("v-2", "2026-05-20T14:30:00", "2026-05-20T15:00:00"),
        ],
        external: [
          external("v-busy", "2026-05-20T13:30:00", 30),
          ...(withMB ? [external("ev-mb-copy", "2026-05-20T14:30:00", 30)] : []),
        ],
      }),
      { uids: { "ev-mb-copy": KEY_B }, meetingUids: { "ma-vera": KEY_A } },
    );
  const run = async (subject: PlacementRequest["subject"], withMB = true) => {
    const waves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(env);
    const r = await placeMeeting(
      env,
      request({
        subject,
        prepared: new Map([[FRED, [fredWeek(withMB)]], [VERA, [victorWeek(withMB)]]]),
        shortlist: 8,
        leafRunner: async (leaves) => {
          waves.push(leaves);
          return inner(leaves);
        },
      }),
      deps,
    );
    return { r, waves };
  };
  const overlapsMA = (start: string) => Date.parse(start) < Date.parse(at("2026-05-20T13:30:00")) && Date.parse(start) + 30 * 60_000 > Date.parse(T1300);

  it("a displaced subject never lands on a meeting its attendee organises and its organiser attends", async () => {
    const lines = logLines();
    const { r, waves } = await run({ kind: "existing", iCalUID: "uid-b", ...MB, stayPut: false });
    expect(r.options.map((o) => o.start).sort()).toEqual([T1400, T1415]);
    expect(r.options.some((o) => overlapsMA(o.start))).toBe(false);
    // The best slot that leaves MA alone: Victor loses one task, not two.
    expect(r.options[0]!.start).toBe(T1400);
    // Nothing is shared-and-movable: one wave, no landings, and MA is held at
    // its slot in its own organiser's what-ifs too.
    expect(r).toMatchObject({ waves: 1, shared: 0 });
    expect(waves).toHaveLength(1);
    const leaves = waves.flat();
    for (const l of leaves) {
      expect(l.sharedOwned).toEqual([]);
      expect(l.sharedAttended).toEqual([]);
      for (const c of l.candidates) expect(c.pins).toEqual([]);
    }
    expect(leaves.find((l) => l.person.subject === VERA)!.frozenOwned).toEqual([KEY_A]);
    expect(leaves.find((l) => l.person.subject === FRED)!.frozenOwned).toEqual([]);
    // Not a cycle: nothing is logged as one.
    expect(lines.some((l) => l.includes("shared_cycle"))).toBe(false);
  });

  it("a fit subject likewise: staying is still offered (the subject's own copies are never frozen), MA's slot is not", async () => {
    const { r } = await run({ kind: "existing", iCalUID: "uid-b", ...MB });
    expect(r.options.map((o) => o.start).sort()).toEqual([T1400, T1415, MB.currentStart]);
    expect(r).toMatchObject({ waves: 1, shared: 0 });
  });

  it("the find (a new meeting) is unchanged: the same shared meeting is still freed and priced in two waves", async () => {
    const { r, waves } = await run({ kind: "new" }, false);
    expect(r).toMatchObject({ waves: 2, shared: 1 });
    expect(waves.map((w) => w.map((l) => l.person.subject))).toEqual([[VERA], [FRED]]);
    expect(r.options.map((o) => o.start)).toContain(T1300);
  });
});

describe("placeMeeting: the weeks it used are returned (G1; the group-move weeks cache)", () => {
  const reads = (victorWeeks: Map<string, unknown> = new Map([[WEEK1.start, preparedOf(problem(), { providerCalls: 2 })]])) => {
    const prepareWeeks = vi.fn(async () => ({ homeTz: TZ, weeks: victorWeeks }));
    const calendarFor = vi.fn(async (_env: unknown, _subject: string) => ({}) as never);
    return { prepareWeeks, calendarFor, deps: { ...deps, prepareWeeks: prepareWeeks as never, calendarFor } };
  };

  it("by subject: a supplied person's weeks as given, a read person's weeks as prepared", async () => {
    const fredWeeks = [preparedOf(problem())];
    const victorWeek = preparedOf(problem(), { providerCalls: 2 });
    const supplied = new Map([[FRED, fredWeeks]]);
    const r = await placeMeeting(env, request({ prepared: supplied }), reads(new Map([[WEEK1.start, victorWeek]])).deps);
    expect([...r.prepared.keys()].sort()).toEqual([FRED, VERA]);
    expect(r.prepared.get(FRED)).toBe(fredWeeks);
    expect(r.prepared.get(VERA)).toHaveLength(1);
    expect(r.prepared.get(VERA)![0]).toBe(victorWeek);
    // A new map: the caller's is left as it was.
    expect(r.prepared).not.toBe(supplied);
    expect([...supplied.keys()]).toEqual([FRED]);
  });

  it("a second placement fed the returned map reads nobody again, audits nothing more and prices the same", async () => {
    const { prepareWeeks, calendarFor, deps: d } = reads();
    const recordAttendeeRead = vi.fn(async () => {});
    const first = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]]]), recordAttendeeRead }), d);
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
    expect(recordAttendeeRead.mock.calls).toEqual([[VERA, 2]]);

    const second = await placeMeeting(env, request({ prepared: first.prepared, recordAttendeeRead }), d);
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
    expect(calendarFor).toHaveBeenCalledTimes(1);
    expect(recordAttendeeRead.mock.calls).toEqual([[VERA, 2]]);
    expect(second.options).toEqual(first.options);
    expect(second.options.length).toBeGreaterThan(0);
    expect(second.prepared.get(VERA)).toBe(first.prepared.get(VERA));
    expect(second.prepared.get(FRED)).toBe(first.prepared.get(FRED));
  });

  it("a second placement with one more person reads only the new one", async () => {
    const { prepareWeeks, deps: d } = reads();
    const first = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]]]) }), d);
    const second = await placeMeeting(env, request({ participants: [opt(FRED, "requester"), opt(VERA), opt(AMY)], prepared: first.prepared }), d);
    expect(prepareWeeks.mock.calls.map((c) => (c as unknown[])[0])).toMatchObject([{ accountEmail: VERA }, { accountEmail: AMY }]);
    expect([...second.prepared.keys()].sort()).toEqual([AMY, FRED, VERA]);
  });

  it("a person with no prepared week (every week past) is returned with an empty list, and is not read again", async () => {
    const { prepareWeeks, deps: d } = reads(new Map([[WEEK1.start, { kind: "past" }]]));
    const first = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]]]) }), d);
    expect(first.prepared.get(VERA)).toEqual([]);
    await placeMeeting(env, request({ prepared: first.prepared }), d);
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
  });

  it("a limited attendee's weeks (read with guests frozen) are returned like anyone's", async () => {
    const { prepareWeeks, deps: d } = reads();
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester"), opt(VERA, "attendee", true)], prepared: new Map([[FRED, [preparedOf(problem())]]]) }),
      d,
    );
    expect((prepareWeeks.mock.calls[0] as unknown[])[2]).toEqual({ skipGuestFreeBusy: true });
    expect(r.prepared.get(VERA)).toHaveLength(1);
  });

  it("a degraded attendee and a calendar-only participant have no weeks in the map", async () => {
    logLines();
    const calOnly: Participant = { email: CAL, kind: "calendar_only", reason: "not_member", busy: [] };
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester"), opt(VERA), calOnly], prepared: new Map([[FRED, [preparedOf(problem())]]]) }),
      {
        ...deps,
        calendarFor: async () => {
          throw new IdentityCredentialMissingError();
        },
      },
    );
    expect(r.degraded).toEqual([{ email: VERA, reason: "credential_unavailable" }]);
    expect([...r.prepared.keys()]).toEqual([FRED]);
  });

  it("no common slot still returns the weeks that were read", async () => {
    const { deps: d } = reads(new Map([[WEEK1.start, preparedOf(problem({ external: [external("ev-b", "2026-05-20T13:00:00", 120)] }), { providerCalls: 1 })]]));
    const r = await placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]]]) }), d);
    expect(r.options).toEqual([]);
    expect([...r.prepared.keys()].sort()).toEqual([FRED, VERA]);
  });
});

describe("placeMeeting: preparation", () => {
  it("SR-51: the requester's prepare under act-as carries the actor; attendees stay on their own routes", async () => {
    const prepareWeeks = vi.fn(async () => ({ homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem())]]) }));
    const calendarFor = vi.fn(async (_env: unknown, _subject: string, _opts?: { actor?: string }) => ({}) as never);
    const requester = { ...opt(FRED, "requester"), actor: "asst@org.test" } as Participant;
    await placeMeeting(
      env,
      request({ participants: [requester, opt(VERA)], prepared: undefined }),
      { ...deps, prepareWeeks: prepareWeeks as never, calendarFor },
    );
    expect(calendarFor.mock.calls.map((c) => [c[1], c[2]])).toEqual([[FRED, { actor: "asst@org.test" }], [VERA, undefined]]);
  });

  it("test 5: a supplied prepared problem is used; prepare runs only for the other subject", async () => {
    const prepareWeeks = vi.fn(async () => ({ homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem(), { providerCalls: 2 })]]) }));
    const calendarFor = vi.fn(async (_env: unknown, _subject: string) => ({}) as never);
    const recordAttendeeRead = vi.fn(async () => {});
    await placeMeeting(
      env,
      request({ prepared: new Map([[FRED, [preparedOf(problem())]]]), recordAttendeeRead }),
      { ...deps, prepareWeeks: prepareWeeks as never, calendarFor },
    );
    expect(calendarFor.mock.calls.map((c) => c[1])).toEqual([VERA]);
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
    expect((prepareWeeks.mock.calls[0] as unknown[])[0]).toMatchObject({ accountEmail: VERA });
    expect((prepareWeeks.mock.calls[0] as unknown[])[2]).toEqual({ skipGuestFreeBusy: false });
    // DG-C: one audit callback per Optical attendee, with the prepare's calls.
    expect(recordAttendeeRead.mock.calls).toEqual([[VERA, 2]]);
  });

  it("a limited attendee is prepared with skipGuestFreeBusy and listed", async () => {
    const prepareWeeks = vi.fn(async () => ({ homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem())]]) }));
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester"), opt(VERA, "attendee", true)], prepared: new Map([[FRED, [preparedOf(problem())]]]) }),
      { ...deps, prepareWeeks: prepareWeeks as never, calendarFor: async () => ({}) as never },
    );
    expect((prepareWeeks.mock.calls[0] as unknown[])[2]).toEqual({ skipGuestFreeBusy: true });
    expect(r.limited).toEqual([VERA]);
    expect(r.options[0]!.attendees[1]).toMatchObject({ email: VERA, kind: "optical", limited: true });
  });

  it("a credential failure while preparing an attendee degrades them to calendar-only (no address logged)", async () => {
    const lines = logLines();
    const r = await placeMeeting(
      env,
      request({
        participants: [opt(FRED, "requester"), { ...opt(VERA), busy: [{ start: at("2026-05-20T13:00:00"), end: at("2026-05-20T14:00:00") }] } as Participant],
        prepared: new Map([[FRED, [preparedOf(problem())]]]),
      }),
      {
        ...deps,
        calendarFor: async () => {
          throw new IdentityCredentialMissingError();
        },
      },
    );
    expect(r.degraded).toEqual([{ email: VERA, reason: "credential_unavailable" }]);
    // Calendar-only from the requester's D2 read: 13:00–14:00 is busy.
    expect(r.options.map((o) => o.start).sort()).toEqual([at("2026-05-20T14:00:00"), at("2026-05-20T14:15:00"), at("2026-05-20T14:30:00")]);
    expect(r.options[0]!.attendees[1]).toEqual({ email: VERA, kind: "calendar_only", reason: "credential_unavailable" });
    expect(lines.join("\n")).not.toContain(VERA);
  });

  it("G6: logTag names the degrade line (a group move's); without one it is the find's", async () => {
    const run = async (logTag?: string) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await placeMeeting(
        env,
        request({ prepared: new Map([[FRED, [preparedOf(problem())]]]), ...(logTag !== undefined ? { logTag } : {}) }),
        {
          ...deps,
          calendarFor: async () => {
            throw new IdentityCredentialMissingError();
          },
        },
      );
      const names = warn.mock.calls.map((c) => c[0]);
      warn.mockRestore();
      return names;
    };
    expect(await run("group_move")).toEqual(["group_move_attendee_degraded"]);
    expect(await run()).toEqual(["meeting_find_attendee_degraded"]);
  });

  it("any other prepare error, and any requester error, fails the find", async () => {
    await expect(
      placeMeeting(env, request({ prepared: new Map([[FRED, [preparedOf(problem())]]]) }), {
        ...deps,
        calendarFor: async () => {
          throw new Error("D1 down");
        },
      }),
    ).rejects.toThrow("D1 down");
    await expect(
      placeMeeting(env, request({ prepared: new Map([[VERA, [preparedOf(problem())]]]) }), {
        ...deps,
        calendarFor: async () => {
          throw new IdentityCredentialMissingError();
        },
      }),
    ).rejects.toThrow(IdentityCredentialMissingError);
  });

  it("no common slot: no options, the runner never called", async () => {
    const runner = vi.fn<LeafRunner>(async () => []);
    const r = await placeMeeting(
      env,
      request({
        participants: [opt(FRED, "requester"), { email: CAL, kind: "calendar_only", reason: "not_member", busy: [WED] }],
        prepared: new Map([[FRED, [preparedOf(problem())]]]),
        leafRunner: runner,
      }),
      deps,
    );
    expect(r.options).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
    expect(r.untried).toBe(0);
  });
});

describe("placeMeeting: grid starts the shortlist never priced (G27, CRB)", () => {
  // WED, 30 minutes: 7 grid starts (13:00–14:30). A runner that finds every
  // candidate it is given infeasible: the options are empty, but only the
  // shortlisted starts were tried.
  const allInfeasible = (): { runner: LeafRunner; asked: Set<string> } => {
    const inner = inProcessLeafRunner(env);
    const asked = new Set<string>();
    const runner: LeafRunner = async (leaves) => {
      for (const l of leaves) for (const c of l.candidates) asked.add(c.start);
      return (await inner(leaves)).map((p) => ({ ...p, perCandidate: p.perCandidate.map((c) => ({ ...c, source: "infeasible" as const })) }));
    };
    return { runner, asked };
  };

  it("K < starts and every shortlisted start infeasible: no options, untried = starts − shortlisted", async () => {
    const { runner, asked } = allInfeasible();
    const r = await placeMeeting(env, request({ shortlist: 4, leafRunner: runner }), deps);
    expect(r.options).toEqual([]);
    expect(asked.size).toBe(4);
    expect(r.untried).toBe(3);
  });

  it("a shortlist covering every start: untried 0, so empty options mean no common slot", async () => {
    const { runner, asked } = allInfeasible();
    const r = await placeMeeting(env, request({ shortlist: 8, leafRunner: runner }), deps);
    expect(r.options).toEqual([]);
    expect(asked.size).toBe(7);
    expect(r.untried).toBe(0);
  });

  it("the stay-put start priced beside the shortlist counts as tried", async () => {
    const { runner, asked } = allInfeasible();
    const r = await placeMeeting(
      env,
      request({
        subject: { kind: "existing", iCalUID: "uid-x", currentStart: at("2026-05-20T14:30:00"), currentEnd: at("2026-05-20T15:00:00") },
        participants: [opt(FRED, "requester")],
        prepared: new Map([[FRED, [preparedOf(problem())]]]),
        shortlist: 2,
        leafRunner: runner,
      }),
      deps,
    );
    expect(r.options).toEqual([]);
    expect(asked.has(at("2026-05-20T14:30:00"))).toBe(true);
    expect(r.untried).toBe(7 - asked.size);
  });
});

describe("placeMeeting: concurrent prepares (code-review 5)", () => {
  const BOB = "bob@x.com";
  const ZED = "zed@x.com";

  /** Rejects after `ms`, so a serial prepare that waits on a later person
   *  fails the test instead of hanging it. */
  function deadline<T>(p: Promise<T>, ms = 1000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out: the prepares ran one after another")), ms);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  /** prepareWeeks by account: `fast` people settle at once; `slow` ones wait
   *  until every fast one has settled. A number is the prepare's provider
   *  calls; an Error is thrown. */
  function scripted(script: Record<string, { slow?: boolean; outcome: number | Error }>) {
    const nFast = Object.values(script).filter((s) => !s.slow).length;
    let fastSettled = 0;
    let release!: () => void;
    const fastDone = new Promise<void>((r) => (release = r));
    const started: string[] = [];
    const prepareWeeks = vi.fn(async (ctx: { accountEmail: string }) => {
      const s = script[ctx.accountEmail]!;
      started.push(ctx.accountEmail);
      if (s.slow) await deadline(fastDone);
      else if (++fastSettled === nFast) setTimeout(release, 0);
      if (s.outcome instanceof Error) throw s.outcome;
      return { homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem(), { providerCalls: s.outcome })]]) };
    });
    return { prepareWeeks, started };
  }

  it("every person's prepare starts before any resolves", async () => {
    let arrived = 0;
    let all!: () => void;
    const everyone = new Promise<void>((r) => (all = r));
    const prepareWeeks = vi.fn(async () => {
      if (++arrived === 3) all();
      await deadline(everyone);
      return { homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem())]]) };
    });
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester"), opt(VERA), opt(AMY)], prepared: undefined }),
      { ...deps, prepareWeeks: prepareWeeks as never, calendarFor: async () => ({}) as never },
    );
    expect(prepareWeeks).toHaveBeenCalledTimes(3);
    expect(r.options.length).toBeGreaterThan(0);
  });

  it("a later person resolving first changes nothing: participant, degraded and audit order stay the request's", async () => {
    const { prepareWeeks, started } = scripted({
      [FRED]: { outcome: 0 },
      [AMY]: { slow: true, outcome: new IdentityCredentialMissingError() },
      [VERA]: { slow: true, outcome: 2 },
      [BOB]: { outcome: new IdentityCredentialMissingError() },
      [ZED]: { outcome: 3 },
    });
    const recordAttendeeRead = vi.fn(async (_s: string, _n: number) => {});
    const r = await placeMeeting(
      env,
      request({ participants: [opt(FRED, "requester"), opt(AMY), opt(VERA), opt(BOB), opt(ZED)], prepared: undefined, recordAttendeeRead }),
      { ...deps, prepareWeeks: prepareWeeks as never, calendarFor: async () => ({}) as never },
    );
    expect(started).toEqual([FRED, AMY, VERA, BOB, ZED]);
    expect(r.degraded).toEqual([
      { email: AMY, reason: "credential_unavailable" },
      { email: BOB, reason: "credential_unavailable" },
    ]);
    expect(recordAttendeeRead.mock.calls).toEqual([
      [VERA, 2],
      [ZED, 3],
    ]);
    expect(r.options[0]!.attendees.map((a) => [a.email, a.kind])).toEqual([
      [FRED, "optical"],
      [AMY, "calendar_only"],
      [VERA, "optical"],
      [BOB, "calendar_only"],
      [ZED, "optical"],
    ]);
  });

  it("the first non-credential failure in participant order is rethrown, after every successful prepare's reads are recorded", async () => {
    const { prepareWeeks } = scripted({
      [FRED]: { outcome: 0 },
      [BOB]: { outcome: new IdentityCredentialMissingError() },
      [VERA]: { slow: true, outcome: new Error("vera failed") },
      [AMY]: { outcome: new Error("amy failed") },
      [ZED]: { outcome: 3 },
    });
    const recordAttendeeRead = vi.fn(async (_s: string, _n: number) => {});
    await expect(
      placeMeeting(
        env,
        request({ participants: [opt(FRED, "requester"), opt(BOB), opt(VERA), opt(AMY), opt(ZED)], prepared: undefined, recordAttendeeRead }),
        { ...deps, prepareWeeks: prepareWeeks as never, calendarFor: async () => ({}) as never },
      ),
    ).rejects.toThrow("vera failed");
    expect(recordAttendeeRead.mock.calls).toEqual([[ZED, 3]]);
  });
});

describe("placeMeeting: the runner's lifecycle (card M14)", () => {
  it("calls the runner's finish once after the last wave, and once when a wave throws", async () => {
    const inner = inProcessLeafRunner(env);
    const finish = vi.fn();
    const runner: LeafRunner = Object.assign((leaves: PersonLeafRequest[]) => inner(leaves), { finish });
    await placeMeeting(env, request({ leafRunner: runner }), deps);
    expect(finish).toHaveBeenCalledTimes(1);

    const boom = vi.fn();
    const failing: LeafRunner = Object.assign(async () => {
      throw new Error("wave failed");
    }, { finish: boom });
    await expect(placeMeeting(env, request({ leafRunner: failing }), deps)).rejects.toThrow("wave failed");
    expect(boom).toHaveBeenCalledTimes(1);
  });

  it("DG-C: provider calls a leaf made on an attendee's credential (its own prepare, over RPC) are audited; the requester's are not", async () => {
    const inner = inProcessLeafRunner(env);
    const runner: LeafRunner = async (leaves) =>
      (await inner(leaves)).map((p) => ({ ...p, providerCalls: p.person.subject === VERA ? 3 : 2 }));
    const recordAttendeeRead = vi.fn(async () => {});
    await placeMeeting(env, request({ leafRunner: runner, recordAttendeeRead }), deps);
    expect(recordAttendeeRead.mock.calls).toEqual([[VERA, 3]]);
  });
});
