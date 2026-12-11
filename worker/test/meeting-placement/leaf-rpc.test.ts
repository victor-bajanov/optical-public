// The per-person fan-out (card M14; plan internal design notes
// meeting-find.md, "Per-person leaves and fan-out", D12, step 6's
// determinism caveat). The RPC runner sends one call per person carrying all
// K candidates, runs a wave's leaves concurrently and collects them all,
// re-runs a failed leaf in-process within what remains of the wave's budget,
// and logs `meeting_find_fanout {leaves, rpc_failed, wall_ms}` once per find.
//
// Most tests drive a fake binding that structured-clones the request, runs
// the real `pricePerson` on it (the leaf preparing its own weeks through an
// injected prepare), and structured-clones the answer back, in a shuffled
// arrival order. The real ENGINE_RPC binding (vitest.workspace.ts binds it to
// this worker's own EngineRpc entrypoint) is used where a real wire matters.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { inProcessLeafRunner, type LeafRunner, type PersonLeafRequest, type PersonPricing } from "../../src/meeting-placement/leaf-runner";
import {
  clampLeafBudget,
  LEAF_RPC_GRACE_MS,
  rpcLeaf,
  rpcLeafRunner,
  servePersonLeaf,
  type LeafLimits,
  type MeetingLeafBinding,
} from "../../src/meeting-placement/leaf-rpc";
import { placeMeeting, type PlacementRequest, type PlacementResult } from "../../src/meeting-placement/place";
import { pricePerson } from "../../src/meeting-placement/price";
import { normalisedSum } from "../../src/meeting-placement/policy";
import type { Participant } from "../../src/meeting-placement/participants";
import type { PreparedProblem } from "../../src/planning/prepare-problem";
import type { Problem } from "../../src/planning/solver-contract";
import { solveProblem } from "../../src/engine/engine";
import type { EngineBudgets } from "../../src/engine/types";
import { deactivateUser, upsertUser } from "../../src/db/users";
import { at, external, NOW_MS, preparedOf, problem, task, TZ, WEEK1 } from "./placement-fixtures";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests } from "../../src/auth/identity-provider";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const FRED = "fred@x.com";
const VERA = "vera@x.com";
const AMY = "amy@x.com";

const opt = (subject: string, role: "requester" | "attendee" = "attendee"): Participant => ({
  email: subject,
  kind: "optical",
  role,
  subject,
  limited: false,
  busy: role === "requester" ? null : [],
});

const WED = { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T15:00:00") };
const NODE_BUDGET = { wallMs: Infinity, nodesPerPass: 2000, perPassWallMs: Infinity };
/** The serving side's own limits for the guard tests: caps no tighter than
 *  the corpus budgets, and the find's 14-day maximum window. */
const LIMITS: LeafLimits = { budget: NODE_BUDGET, maxWindowMs: 14 * 86_400_000 };

// ── The fixture corpus: each case is a function so every run (fan-out on or
//    off, master or leaf) gets fresh objects. Every title is distinctive, so
//    the no-titles scan can look for each one. ────────────────────────────

type Weeks = Map<string, () => PreparedProblem[]>;
interface Case {
  name: string;
  participants: Participant[];
  weeks: Weeks;
  window?: { start: string; end: string };
  shortlist?: number;
  nodesPerPass?: number;
}

function titled(p: Problem, prefix: string): Problem {
  p.tasks = p.tasks.map((t, i) => ({ ...t, title: `${prefix} task title ${i}` }));
  p.external_pinned = p.external_pinned.map((e, i) => ({ ...e, title: `${prefix} event title ${i}` }));
  return p;
}

function lateCurve(p: Problem): Problem {
  p.contexts = p.contexts.map((c) =>
    c.context === "meeting" ? { ...c, fit_curve: { peak_start: "14:00:00", peak_end: "16:00:00", falloff_end: "17:00:00" } } : c,
  );
  return p;
}

const crowded = () =>
  Array.from({ length: 25 }, (_, i) =>
    task({
      id: `t${i}`,
      context: i % 2 ? "deep" : "admin",
      priority: 30 + i,
      chunks: [{ chunk_id: `t${i}#0`, duration_minutes: 60 }, { chunk_id: `t${i}#1`, duration_minutes: 45 }],
    }),
  );

// D12: Fred organises M (Wed 13:00, mask 13:00–14:00); Victor attends it and
// has a movable admin task where M lands when the meeting takes 13:00.
const M = () =>
  task({
    id: "m-fred",
    context: "meeting",
    must_include: true,
    previous_placement: [{ chunk_id: "m-fred#0", start: "2026-05-20T13:00:00" as never }],
    availability_windows: [{ start: "2026-05-20T13:00:00" as never, end: "2026-05-20T14:00:00" as never }],
  });
const d12Fred = () => [preparedOf(titled(problem({ tasks: [...problem().tasks, M()] }), "Fred d12"), { meetingUids: { "m-fred": "uid-m" } })];
const d12Victor = () => {
  const admin = task({ id: "v-admin", context: "admin", previous_placement: [{ chunk_id: "v-admin#0", start: "2026-05-20T13:30:00" as never }] });
  return [
    preparedOf(titled(problem({ tasks: [...problem().tasks, admin], external: [external("ev-m-copy", "2026-05-20T13:00:00", 30)] }), "Victor d12"), {
      uids: { "ev-m-copy": "uid-m" },
    }),
  ];
};

const CORPUS: Case[] = [
  {
    name: "two people, different curves",
    participants: [opt(FRED, "requester"), opt(VERA)],
    weeks: new Map([
      [FRED, () => [preparedOf(titled(problem(), "Fred plain"))]],
      [VERA, () => [preparedOf(titled(lateCurve(problem({ external: [external("v-busy", "2026-05-20T13:30:00", 15)] })), "Victor late"))]],
    ]),
  },
  {
    name: "three people, one node-capped (uncertified)",
    participants: [opt(AMY, "requester"), opt(FRED), opt(VERA)],
    weeks: new Map([
      [AMY, () => [preparedOf(titled(problem(), "Amy plain"))]],
      [FRED, () => [preparedOf(titled(problem({ tasks: crowded() }), "Fred crowded"))]],
      [VERA, () => [preparedOf(titled(lateCurve(problem()), "Victor late"))]],
    ]),
    nodesPerPass: 50,
  },
  {
    name: "D12: a shared meeting, two waves",
    participants: [opt(FRED, "requester"), opt(VERA)],
    weeks: new Map([
      [FRED, d12Fred],
      [VERA, d12Victor],
    ]),
    shortlist: 8,
  },
];

function titlesOf(c: Case): string[] {
  const out: string[] = [];
  for (const make of c.weeks.values()) {
    for (const w of make()) {
      for (const t of w.problem.tasks) out.push(t.title);
      for (const e of w.problem.external_pinned) out.push(e.title);
    }
  }
  return out;
}

/** The leaf's own read-only prepare, from the case's weeks. */
function leafPrepare(c: Case) {
  return {
    calendarFor: async () => ({}) as never,
    prepareWeeks: (async (ctx: { accountEmail: string }) => ({
      homeTz: TZ,
      weeks: new Map(c.weeks.get(ctx.accountEmail)!().map((w) => [WEEK1.start, w])),
    })) as never,
  };
}

function request(c: Case, leafRunner: LeafRunner): PlacementRequest {
  return {
    subject: { kind: "new" },
    durationMinutes: 30,
    window: c.window ?? WED,
    participants: c.participants,
    prepared: new Map([...c.weeks].map(([s, make]) => [s, make()])),
    budget: { ...NODE_BUDGET, nodesPerPass: c.nodesPerPass ?? 2000 },
    shortlist: c.shortlist ?? 4,
    minNoticeMinutes: 0,
    policy: normalisedSum,
    leafRunner,
  };
}

interface Wire {
  requests: string[];
  responses: string[];
  events: string[];
}

/** A fake ENGINE_RPC: structured-clones the request (as the RPC transport
 *  does), prices it with the real pricePerson preparing its own weeks, and
 *  answers after a delay that reverses arrival order (the later a person is
 *  in sorted-subject order, the sooner their leaf returns). */
function fakeBinding(c: Case, wire: Wire = { requests: [], responses: [], events: [] }): MeetingLeafBinding & { calls: PersonLeafRequest[] } {
  const calls: PersonLeafRequest[] = [];
  return {
    calls,
    async pricePerson(leaf) {
      const req = structuredClone(leaf);
      calls.push(req);
      wire.requests.push(JSON.stringify(req));
      wire.events.push(`call:${req.person.subject}`);
      const r = await pricePerson(env as Env, req, leafPrepare(c));
      await new Promise((ok) => setTimeout(ok, 10 * (3 - req.person.index)));
      const back = structuredClone(r);
      wire.responses.push(JSON.stringify(back));
      wire.events.push(`done:${req.person.subject}`);
      return back;
    },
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
const fanoutLines = (lines: string[]) =>
  lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "meeting_find_fanout");

async function inProcess(c: Case): Promise<PlacementResult> {
  return placeMeeting(env as Env, request(c, inProcessLeafRunner(env as Env)), deps);
}

afterEach(() => vi.restoreAllMocks());

describe("rpcLeafRunner: one call per person (test 2)", () => {
  it("sends one call per person carrying all K candidates, and collects every result before returning", async () => {
    const c = CORPUS[1]!;
    const binding = fakeBinding(c);
    const runner = rpcLeafRunner(env as Env, binding);
    const spy = vi.fn<LeafRunner>((leaves) => runner(leaves));
    const r = await placeMeeting(env as Env, request(c, spy), deps);
    expect(spy).toHaveBeenCalledTimes(1);
    const leaves = spy.mock.calls[0]![0];
    expect(binding.calls.map((l) => l.person.subject).sort()).toEqual([AMY, FRED, VERA]);
    for (const call of binding.calls) {
      const leaf = leaves.find((l) => l.person.subject === call.person.subject)!;
      expect(call.candidates).toHaveLength(4);
      expect(call.candidates).toEqual(leaf.candidates);
    }
    // Collected: every person's pricing came back from the wire.
    const returned = await spy.mock.results[0]!.value;
    expect((returned as PersonPricing[]).map((p) => p.person.subject)).toEqual([AMY, FRED, VERA]);
    expect(r.options.length).toBeGreaterThan(0);
  });

  it("ships no prepared problems: the leaf prepares its own weeks", async () => {
    const leaf: PersonLeafRequest = {
      person: { subject: FRED, index: 0, limited: true },
      subject: { kind: "new" },
      window: WED,
      durationMinutes: 30,
      candidates: [],
      sharedOwned: [],
      sharedAttended: [],
      frozenOwned: [],
      budget: { wallMs: 1000, nodesPerPass: 2000, perPassWallMs: 300 },
      prepared: [preparedOf(problem())],
    };
    const wire = rpcLeaf(leaf);
    expect("prepared" in wire).toBe(false);
    const { prepared: _prepared, ...rest } = leaf;
    expect(wire).toEqual(rest);
    // Structured-clone safe: survives a clone unchanged (no functions, no
    // class instances).
    expect(structuredClone(wire)).toEqual(wire);
  });
});

describe("rpcLeafRunner: determinism (test 3)", () => {
  for (const c of CORPUS) {
    it(`fan-out on and off give byte-identical results: ${c.name}`, async () => {
      const off = await inProcess(c);
      const on = await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, fakeBinding(c))), deps);
      expect(JSON.stringify(on)).toBe(JSON.stringify(off));
      expect(on.options.length).toBeGreaterThan(0);
    });
  }

  it("D12: wave 2 runs only after every wave-1 leaf returned, and carries the wave-1 landings", async () => {
    const c = CORPUS[2]!;
    const wire: Wire = { requests: [], responses: [], events: [] };
    const binding = fakeBinding(c, wire);
    await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, binding)), deps);
    expect(wire.events).toEqual([`call:${FRED}`, `done:${FRED}`, `call:${VERA}`, `done:${VERA}`]);
    const fred = JSON.parse(wire.responses[0]!) as PersonPricing;
    const victor = binding.calls[1]!;
    expect(victor.sharedAttended).toEqual(["uid-m"]);
    for (const cand of victor.candidates) {
      expect(cand.pins).toEqual(fred.perCandidate.find((x) => x.start === cand.start)!.landed);
    }
    // At 13:00 the meeting moves to 13:30: a real landing crossed the wire.
    expect(victor.candidates.find((x) => x.start === at("2026-05-20T13:00:00"))!.pins).toEqual([
      { iCalUID: "uid-m", start: at("2026-05-20T13:30:00"), end: at("2026-05-20T14:00:00") },
    ]);
  });

  it("a wave's leaves run concurrently; results combine in request order whatever the arrival order", async () => {
    const c = CORPUS[1]!;
    const wire: Wire = { requests: [], responses: [], events: [] };
    const out = await rpcLeafRunner(env as Env, fakeBinding(c, wire))(
      (await captureLeaves(c))[0]!,
    );
    // All three calls went out before the first came back.
    expect(wire.events.slice(0, 3)).toEqual([`call:${AMY}`, `call:${FRED}`, `call:${VERA}`]);
    expect(out.map((p) => p.person.subject)).toEqual([AMY, FRED, VERA]);
  });
});

/** The leaves placeMeeting hands its runner, per wave. */
async function captureLeaves(c: Case): Promise<PersonLeafRequest[][]> {
  const waves: PersonLeafRequest[][] = [];
  const inner = inProcessLeafRunner(env as Env);
  await placeMeeting(
    env as Env,
    request(c, async (leaves) => {
      waves.push(leaves);
      return inner(leaves);
    }),
    deps,
  );
  return waves;
}

describe("rpcLeafRunner: degrade (test 4)", () => {
  it("a leaf RPC that throws or rejects re-runs in-process; the answer is unchanged and the fan-out line is logged once", async () => {
    const lines = logLines();
    const c = CORPUS[1]!;
    const good = fakeBinding(c);
    const binding: MeetingLeafBinding = {
      pricePerson(leaf) {
        if (leaf.person.subject === FRED) throw new Error("binding exploded");
        if (leaf.person.subject === VERA) return Promise.reject(new Error("rpc failed"));
        return good.pricePerson(leaf);
      },
    };
    const off = await inProcess(c);
    const on = await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, binding, { now: () => NOW_MS })), deps);
    expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    expect(fanoutLines(lines)).toEqual([{ msg: "meeting_find_fanout", leaves: 3, rpc_failed: 2, wall_ms: 0 }]);
  });

  it("an answer for the wrong person, or with the wrong candidates, counts as a failed leaf", async () => {
    const lines = logLines();
    const c = CORPUS[0]!;
    const good = fakeBinding(c);
    const binding: MeetingLeafBinding = {
      async pricePerson(leaf) {
        const r = await good.pricePerson(leaf);
        if (leaf.person.subject === FRED) return { ...r, person: { ...r.person, subject: VERA } };
        return { ...r, perCandidate: r.perCandidate.slice(1) };
      },
    };
    const off = await inProcess(c);
    const on = await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, binding)), deps);
    expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    expect(fanoutLines(lines)[0]).toMatchObject({ leaves: 2, rpc_failed: 2 });
  });

  it("a leaf that times out (its wall budget plus the grace) re-runs in-process; the find still answers", async () => {
    const lines = logLines();
    const c = CORPUS[0]!;
    const good = fakeBinding(c);
    const binding: MeetingLeafBinding = {
      pricePerson: (leaf) => (leaf.person.subject === VERA ? new Promise<never>(() => {}) : good.pricePerson(leaf)),
    };
    const started = Date.now();
    const r = await placeMeeting(
      env as Env,
      { ...request(c, rpcLeafRunner(env as Env, binding, { graceMs: 20 })), budget: { wallMs: 400, nodesPerPass: 2000, perPassWallMs: 300 } },
      deps,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(200); // waited for the timeout
    expect(r.options.length).toBeGreaterThan(0);
    const victor = r.options[0]!.attendees.find((a) => a.email === VERA)!;
    expect(victor.kind).toBe("optical");
    expect(fanoutLines(lines)).toHaveLength(1);
    expect(fanoutLines(lines)[0]).toMatchObject({ leaves: 2, rpc_failed: 1 });
    expect(typeof fanoutLines(lines)[0]!.wall_ms).toBe("number");
  });

  it("the re-run gets what remains of the wave's budget (the sum of its leaves'), each capped at its own, recomputed from the clock", async () => {
    let t = 0;
    const budget = { wallMs: 200, nodesPerPass: 2000, perPassWallMs: 300 };
    const leaves = (await captureLeaves(CORPUS[1]!))[0]!.map((l) => ({ ...l, budget }));
    const binding: MeetingLeafBinding = {
      async pricePerson(leaf) {
        t += 250; // each failure spends 250 ms of the wave's 600
        throw new Error(`down ${leaf.person.index}`);
      },
    };
    const seen: number[] = [];
    const inProcessLeaf = async (leaf: PersonLeafRequest): Promise<PersonPricing> => {
      seen.push(leaf.budget.wallMs);
      t += 40; // the re-run spends 40 ms
      return pricePerson(env as Env, leaf, { now: () => t });
    };
    const out = await rpcLeafRunner(env as Env, binding, { now: () => t, inProcessLeaf })(leaves);
    // 750 ms spent by the three RPCs leaves nothing: every re-run gets 0.
    expect(seen).toEqual([0, 0, 0]);
    expect(out.map((p) => p.certified)).toEqual([false, false, false]);

    t = 0;
    seen.length = 0;
    const once: MeetingLeafBinding = {
      async pricePerson() {
        t += 100;
        throw new Error("down");
      },
    };
    // 600 - 300 = 300 left after the three failures: 300, 260 and 220 remain
    // before each re-run, each capped at the leaf's own 200.
    await rpcLeafRunner(env as Env, once, { now: () => t, inProcessLeaf })(leaves);
    expect(seen).toEqual([200, 200, 200]);

    t = 0;
    seen.length = 0;
    const slow: MeetingLeafBinding = {
      async pricePerson() {
        t += 150;
        throw new Error("down");
      },
    };
    // 600 - 450 = 150, then 110, then 70.
    await rpcLeafRunner(env as Env, slow, { now: () => t, inProcessLeaf })(leaves);
    expect(seen).toEqual([150, 110, 70]);
  });

  it("a leaf with no budget left runs in-process (estimates only) and makes no RPC", async () => {
    const leaves = (await captureLeaves(CORPUS[0]!))[0]!.map((l) => ({ ...l, budget: { ...l.budget, wallMs: 0 } }));
    const binding = { pricePerson: vi.fn<MeetingLeafBinding["pricePerson"]>() };
    const lines = logLines();
    const runner = rpcLeafRunner(env as Env, binding);
    const out = await runner(leaves);
    runner.finish?.();
    expect(binding.pricePerson).not.toHaveBeenCalled();
    expect(out.map((p) => [p.person.subject, p.certified])).toEqual([[FRED, false], [VERA, false]]);
    expect(fanoutLines(lines)).toEqual([{ msg: "meeting_find_fanout", leaves: 0, rpc_failed: 0, wall_ms: expect.any(Number) }]);
  });

  it("a leaf with no candidates (a wave-2 attendee every slot of whose organiser went unsolved) makes no RPC and reads no calendar", async () => {
    const leaves = (await captureLeaves(CORPUS[0]!))[0]!.map((l) => ({ ...l, candidates: [] }));
    const binding = { pricePerson: vi.fn<MeetingLeafBinding["pricePerson"]>() };
    const lines = logLines();
    const runner = rpcLeafRunner(env as Env, binding);
    const out = await runner(leaves);
    runner.finish?.();
    expect(binding.pricePerson).not.toHaveBeenCalled();
    // In-process on the master's weeks: no provider call, so nothing for
    // placeMeeting to audit as an attendee read.
    expect(out.map((p) => [p.person.subject, p.providerCalls, p.perCandidate])).toEqual([[FRED, 0, []], [VERA, 0, []]]);
    expect(fanoutLines(lines)[0]).toMatchObject({ leaves: 0, rpc_failed: 0 });
  });

  it("an unbounded leaf budget arms no timer: a slow leaf is waited for, not timed out", async () => {
    const c = CORPUS[0]!;
    const good = fakeBinding(c);
    const binding: MeetingLeafBinding = {
      async pricePerson(leaf) {
        await new Promise((ok) => setTimeout(ok, 30));
        return good.pricePerson(leaf);
      },
    };
    const inProcessLeaf = vi.fn();
    const out = await rpcLeafRunner(env as Env, binding, { inProcessLeaf, graceMs: 0 })((await captureLeaves(c))[0]!);
    expect(inProcessLeaf).not.toHaveBeenCalled();
    expect(out).toHaveLength(2);
  });

  it("the real ENGINE_RPC: EngineRpc.pricePerson fails closed with the suite's flags off; the runner degrades and the answer is unchanged", async () => {
    const lines = logLines();
    const real = (env as Env).ENGINE_RPC;
    expect(real).toBeDefined();
    const c = CORPUS[0]!;
    const leaf = (await captureLeaves(c))[0]![0]!;
    // The guard error, not a clone error: the payload crossed the wire.
    await expect(real!.pricePerson(rpcLeaf(leaf))).rejects.toThrow(/meeting_find_fanout_disabled/);
    const off = await inProcess(c);
    const on = await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, real!)), deps);
    expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    expect(fanoutLines(lines)[0]).toMatchObject({ leaves: 2, rpc_failed: 2 });
  });

  it("logs once per find across waves, counts only (no address, no title)", async () => {
    const lines = logLines();
    const c = CORPUS[2]!;
    await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, fakeBinding(c))), deps);
    const fan = fanoutLines(lines);
    expect(fan).toHaveLength(1);
    expect(fan[0]).toMatchObject({ leaves: 2, rpc_failed: 0 });
    expect(Object.keys(fan[0]!)).toEqual(["msg", "leaves", "rpc_failed", "wall_ms"]);
    const all = lines.join("\n");
    for (const s of [FRED, VERA, ...titlesOf(c)]) expect(all).not.toContain(s);
  });
});

// The RPC entrypoint's leaf (EngineRpc.pricePerson → servePersonLeaf): it
// fails closed unless the find and the fan-out are both on, so a deployment
// with either flag off never prices anyone over RPC; and it never trusts
// prepared weeks off the wire.
describe("servePersonLeaf: the RPC entrypoint's guard", () => {
  const flags = (enabled: string | undefined, fanout: string | undefined) =>
    ({ ...env, MEETING_FIND_ENABLED: enabled, MEETING_FIND_FANOUT: fanout }) as unknown as Env;

  it("either flag off: the call rejects and nothing is prepared", async () => {
    const c = CORPUS[0]!;
    const leaf = (await captureLeaves(c))[0]![0]!;
    for (const [enabled, fanout] of [[undefined, "true"], ["false", "true"], ["true", undefined], ["true", "false"], ["true", "TRUE"], [undefined, undefined]] as const) {
      const prepareWeeks = vi.fn();
      const calendarFor = vi.fn();
      await expect(servePersonLeaf(flags(enabled, fanout), leaf, LIMITS, { prepareWeeks: prepareWeeks as never, calendarFor }), `${enabled}/${fanout}`).rejects.toThrow(
        "meeting_find_fanout_disabled",
      );
      expect(prepareWeeks).not.toHaveBeenCalled();
      expect(calendarFor).not.toHaveBeenCalled();
    }
  });

  it("both flags on: a leaf carrying prepared weeks still prepares its own, exactly once, and prices", async () => {
    const c = CORPUS[0]!;
    const leaf = (await captureLeaves(c))[0]![0]!;
    expect(leaf.prepared).toBeDefined();
    await upsertUser(env.DB, leaf.person.subject);
    const own = leafPrepare(c);
    const prepareWeeks = vi.fn(own.prepareWeeks as unknown as (...a: unknown[]) => unknown);
    const r = await servePersonLeaf(flags("true", "true"), leaf, LIMITS, { calendarFor: own.calendarFor, prepareWeeks: prepareWeeks as never });
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
    expect((prepareWeeks.mock.calls[0] as unknown[])[0]).toMatchObject({ accountEmail: leaf.person.subject });
    expect(r.person.subject).toBe(leaf.person.subject);
    expect(r.perCandidate.map((x) => x.start)).toEqual(leaf.candidates.map((x) => x.start));
  });
});

// Security F1: the entrypoint is reachable by anything that binds EngineRpc,
// so it trusts nothing the master would have checked. Before any read it
// refuses a person who isn't an active party and a window that is empty or
// longer than the find's maximum; it prices on the wire budget clamped,
// field by field, to this deployment's.
describe("servePersonLeaf: refuses before any read, clamps the wire budget (security F1)", () => {
  const on = (extra: Partial<Env> = {}) =>
    ({ ...env, MEETING_FIND_ENABLED: "true", MEETING_FIND_FANOUT: "true", ...extra }) as unknown as Env;
  const spies = () => ({ prepareWeeks: vi.fn(), calendarFor: vi.fn() });
  const as = (leaf: PersonLeafRequest, subject: string): PersonLeafRequest => ({ ...leaf, person: { ...leaf.person, subject } });

  it("a person with no users row, a deactivated one, or one off MEMBERSHIP_ALLOWLIST: refused, nothing prepared", async () => {
    const leaf = (await captureLeaves(CORPUS[0]!))[0]![0]!;
    await upsertUser(env.DB, "gone@x.com");
    await deactivateUser(env.DB, "gone@x.com");
    await upsertUser(env.DB, "delisted@x.com");
    const cases: [string, Env][] = [
      ["nobody@x.com", on()],
      ["gone@x.com", on()],
      ["delisted@x.com", on({ MEMBERSHIP_ALLOWLIST: "someone-else@x.com" })],
    ];
    for (const [subject, e] of cases) {
      const lines = logLines();
      const s = spies();
      await expect(servePersonLeaf(e, as(leaf, subject), LIMITS, s as never), subject).rejects.toThrow("meeting_find_leaf_refused");
      expect(s.prepareWeeks, subject).not.toHaveBeenCalled();
      expect(s.calendarFor, subject).not.toHaveBeenCalled();
      const skips = lines.filter((l) => l.startsWith("delisted_skip"));
      if (subject === "delisted@x.com") expect(skips).toEqual([`delisted_skip ${JSON.stringify({ path: "meeting_find_leaf" })}`]);
      else expect(skips, subject).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("an empty or reversed window, or one longer than 14 days: refused, nothing prepared; exactly 14 days is read", async () => {
    const leaf = (await captureLeaves(CORPUS[0]!))[0]![0]!;
    await upsertUser(env.DB, leaf.person.subject);
    const start = Date.parse(leaf.window.start);
    const iso = (ms: number) => new Date(ms).toISOString();
    for (const window of [
      { start: leaf.window.start, end: leaf.window.start },
      { start: leaf.window.end, end: leaf.window.start },
      { start: leaf.window.start, end: iso(start + LIMITS.maxWindowMs + 60_000) },
      { start: "not a date", end: leaf.window.end },
    ]) {
      const s = spies();
      await expect(servePersonLeaf(on(), { ...leaf, window }, LIMITS, s as never), JSON.stringify(window)).rejects.toThrow("meeting_find_leaf_refused");
      expect(s.prepareWeeks).not.toHaveBeenCalled();
      expect(s.calendarFor).not.toHaveBeenCalled();
    }
    const own = leafPrepare(CORPUS[0]!);
    const prepareWeeks = vi.fn(own.prepareWeeks as unknown as (...a: unknown[]) => unknown);
    const window = { start: leaf.window.start, end: iso(start + LIMITS.maxWindowMs) };
    await servePersonLeaf(on(), { ...leaf, window }, LIMITS, { calendarFor: own.calendarFor, prepareWeeks: prepareWeeks as never });
    expect(prepareWeeks).toHaveBeenCalledTimes(1);
  });

  const solveSpy = () => vi.fn((p: Problem, b: EngineBudgets) => solveProblem(p, b));
  const passes = (solve: ReturnType<typeof solveSpy>) =>
    solve.mock.calls.flatMap(([, b]) => [b.pass1, b.pass2, b.mus]).map((x) => ({ nodeCap: x.nodeCap, wallMs: x.wallMs }));

  it("an unbounded wire budget is clamped to this deployment's: every pass, pass1, pass2 and mus", async () => {
    const leaf = (await captureLeaves(CORPUS[0]!))[0]![0]!;
    await upsertUser(env.DB, leaf.person.subject);
    const limits: LeafLimits = { ...LIMITS, budget: { wallMs: 20_000, nodesPerPass: 2000, perPassWallMs: 300 } };
    const solve = solveSpy();
    const wire = { ...leaf, budget: { wallMs: Infinity, nodesPerPass: 1e9, perPassWallMs: Infinity } };
    await servePersonLeaf(on(), wire, limits, { ...leafPrepare(CORPUS[0]!), solve });
    expect(solve).toHaveBeenCalled();
    for (const p of passes(solve)) expect(p).toEqual({ nodeCap: 2000, wallMs: 300 });
  });

  it("a wire budget under the cap passes through", async () => {
    const leaf = (await captureLeaves(CORPUS[0]!))[0]![0]!;
    await upsertUser(env.DB, leaf.person.subject);
    const limits: LeafLimits = { ...LIMITS, budget: { wallMs: 20_000, nodesPerPass: 2000, perPassWallMs: 300 } };
    const solve = solveSpy();
    const wire = { ...leaf, budget: { wallMs: 10_000, nodesPerPass: 500, perPassWallMs: 100 } };
    await servePersonLeaf(on(), wire, limits, { ...leafPrepare(CORPUS[0]!), solve });
    expect(solve).toHaveBeenCalled();
    for (const p of passes(solve)) expect(p).toEqual({ nodeCap: 500, wallMs: 100 });
  });

  it("clampLeafBudget: per field, finite and >= 0 -> min(v, cap); NaN, negative, infinite or missing -> the cap", () => {
    const cap = { wallMs: 20_000, nodesPerPass: 2000, perPassWallMs: 300 };
    expect(clampLeafBudget({ wallMs: NaN, nodesPerPass: -1, perPassWallMs: Infinity }, cap)).toEqual(cap);
    expect(clampLeafBudget({ wallMs: -Infinity, nodesPerPass: NaN, perPassWallMs: -0.5 }, cap)).toEqual(cap);
    expect(clampLeafBudget({} as never, cap)).toEqual(cap);
    expect(clampLeafBudget({ wallMs: "5" as never, nodesPerPass: null as never, perPassWallMs: 1e12 }, cap)).toEqual(cap);
    expect(clampLeafBudget({ wallMs: 0, nodesPerPass: 0, perPassWallMs: 0 }, cap)).toEqual({ wallMs: 0, nodesPerPass: 0, perPassWallMs: 0 });
    expect(clampLeafBudget({ wallMs: 1000, nodesPerPass: 2001, perPassWallMs: 299 }, cap)).toEqual({ wallMs: 1000, nodesPerPass: 2000, perPassWallMs: 299 });
  });
});

describe("rpcLeafRunner: no titles cross the wire (test 5)", () => {
  for (const c of CORPUS) {
    it(`the serialised request and response carry no fixture title: ${c.name}`, async () => {
      const wire: Wire = { requests: [], responses: [], events: [] };
      await placeMeeting(env as Env, request(c, rpcLeafRunner(env as Env, fakeBinding(c, wire))), deps);
      expect(wire.requests.length).toBeGreaterThan(0);
      expect(wire.responses.length).toBe(wire.requests.length);
      const titles = titlesOf(c);
      expect(titles.length).toBeGreaterThan(0);
      for (const s of [...wire.requests, ...wire.responses]) {
        for (const t of titles) expect(s).not.toContain(t);
      }
    });
  }
});

describe("rpcLeafRunner: grace", () => {
  it("the timeout grace is 2 s by default", () => {
    expect(LEAF_RPC_GRACE_MS).toBe(2000);
  });
});

// SR-51 (round 3): under act-as the requester's weeks are read on the
// ACTOR's own pair. A leaf shipped over RPC carries no prepared weeks, so the
// remote pricePerson re-reads them: the actor must ride the leaf's person
// (and survive the wire), and the serving side must read with it.
describe("SR-51: the requester's actor rides the leaf", () => {
  it("place puts the requester's actor on its leaf person (attendees none), and it survives the wire", async () => {
    const c = CORPUS[1]!;
    const withActor: Case = {
      ...c,
      participants: c.participants.map((p) => (p.kind === "optical" && p.role === "requester" ? { ...p, actor: "asst@org.test" } : p)),
    };
    const requester = withActor.participants.find((p) => p.kind === "optical" && p.role === "requester") as { subject: string };
    const binding = fakeBinding(withActor);
    await placeMeeting(env as Env, request(withActor, rpcLeafRunner(env as Env, binding)), deps);
    expect(binding.calls.length).toBeGreaterThan(1);
    for (const call of binding.calls) {
      if (call.person.subject === requester.subject) expect(call.person.actor).toBe("asst@org.test");
      else expect(call.person).not.toHaveProperty("actor");
    }
  });

  it("servePersonLeaf: a requester leaf with an actor reads on the actor's own pair, never the older delegate's", async () => {
    const P = "exec@org.test";
    const D1 = "asst1@org.test";
    const D2 = "asst2@org.test";
    const scope = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
    const e = {
      ...env, MEETING_FIND_ENABLED: "true", MEETING_FIND_FANOUT: "true",
      DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
    } as unknown as Env;
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await upsertUser(env.DB, P); // never signed in
    for (const d of [D2, D1]) {
      await upsertUser(env.DB, d);
      await storeIdentityTokens(env, d, { refreshToken: `r-${d}`, accessToken: "a", expiresIn: 3600, scope }, "google", `sub-${d}`);
      await dropCachedAccessToken(env, d);
    }
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" }, new Date("2026-01-01T00:00:00.000Z"));
    await upsertDiscovered(env.DB, { owner: P, delegate: D1, provider: "google", calendarTarget: P, accessRole: "writer" }, new Date("2026-10-01T00:00:00.000Z"));
    __setIdentityProviderForTests({
      scopes: [], authorizeUrl: () => "",
      exchangeCode: async () => { throw new Error("unused"); }, fetchIdentity: async () => { throw new Error("unused"); },
      refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
      revokeGrant: async () => {},
    });
    try {
      const tokens: string[] = [];
      const prepareWeeks = vi.fn(async (a: { calendar: unknown }) => {
        const cal = a.calendar as { getAccessToken: () => Promise<string>; calendarId?: string };
        tokens.push(`${cal.calendarId}:${await cal.getAccessToken()}`);
        return { homeTz: TZ, weeks: new Map([[WEEK1.start, preparedOf(problem())]]) };
      });
      const leaf = structuredClone({
        person: { subject: P, index: 0, limited: false, actor: D1 },
        subject: { kind: "new" }, window: WED, durationMinutes: 30, candidates: [],
        sharedOwned: [], sharedAttended: [], frozenOwned: [],
        budget: { wallMs: 1000, nodesPerPass: 2000, perPassWallMs: 300 },
      }) as PersonLeafRequest;
      await servePersonLeaf(e, leaf, LIMITS, { prepareWeeks: prepareWeeks as never });
      expect(tokens).toEqual([`${P}:at(r-${D1})`]);
    } finally {
      __setIdentityProviderForTests(null);
    }
  });
});
