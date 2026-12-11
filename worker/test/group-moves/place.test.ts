// placeGroupMove (card G6; the group-cost displacement plan in internal design notes:
// "New module" place.ts steps 1-6, G-D4, G-D5, G-D7, G-D9, G-D11, G-D14,
// G-D19e, G-D20, G-D22, "Audit, limits, credential routing", "Failure and
// degrade"). The organiser's week and the attendees' weeks are hand-built
// (the placement core's fixtures), the engine and the participant gate are
// real, D1 is real, the clock is fake.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_MOVE_ACTION,
  logGroupMove,
  placeGroupMove,
  startGroupMoveRun,
  type GroupMoveDeps,
  type GroupMoveInput,
  type GroupMoveStats,
} from "../../src/group-moves/place";
import type { GroupMoveCandidate } from "../../src/group-moves/candidates";
import { MEETING_FIND_NODES_PER_PASS } from "../../src/meeting-find/config";
import { placeMeeting, type PlacementRequest, type PlacementResult, type PricedSlot } from "../../src/meeting-placement/place";
import { GROUP_MOVE_ATTENDEE_READ, MEETING_FIND_ATTENDEE_READ } from "../../src/meeting-placement/participants";
import { ZERO_COMPONENTS } from "../../src/meeting-placement/price";
import { SYNTHETIC_TASK_ID } from "../../src/meeting-placement/what-if";
import { solveProblem } from "../../src/engine/engine";
import type { EngineBudgets, EngineResult, Problem } from "../../src/engine/types";
import { IdentityCredentialMissingError, storeIdentityTokens } from "../../src/auth/identity-store";
import type { CalendarProvider, FreeBusyResult } from "../../src/providers/calendar-provider";
import { occurrenceKey, type PreparedProblem } from "../../src/planning/prepare-problem";
import { writeAudit } from "../../src/db/audit";
import type { Env } from "../../src/env";
import { at, external, NOW_MS, preparedOf, problem, task, TZ, WEEK1 } from "../meeting-placement/placement-fixtures";

const ORG = "fred@org";
const VIC = "victor@org";
const AMY = "amy@org";
const ASST = "asst@org";
const GUEST = "guest@elsewhere.com";

const BASE = {
  ...env,
  MEMBERSHIP_ALLOWLIST: "",
  DELEGATION_ENABLED: "false",
  GROUP_COST_MOVES_ENABLED: "true",
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "60",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEETING_FIND_FANOUT: "false",
} as Env;
const withVars = (vars: Partial<Record<keyof Env, unknown>>): Env => ({ ...BASE, ...vars }) as Env;

/** The meeting: Wed 2026-05-20 13:00-13:30 Sydney, organised by ORG. */
const CURRENT = { currentStart: at("2026-05-20T13:00:00"), currentEnd: at("2026-05-20T13:30:00") };
const KEY = occurrenceKey("uid-m", CURRENT.currentStart)!;
/** Wed 13:00-15:00: seven candidate starts, every one in the meeting plateau. */
const WED = { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T15:00:00") };
const T1330 = at("2026-05-20T13:30:00");
const T1400 = at("2026-05-20T14:00:00");
const T1415 = at("2026-05-20T14:15:00");
const T1430 = at("2026-05-20T14:30:00");
const COPY_BUSY = { start: CURRENT.currentStart, end: CURRENT.currentEnd };

const TITLES = ["Secret deep work", "Board prep", "Boss 1:1", "Private ev-copy", "Private ev-own"];

type External = Problem["external_pinned"][number];
const BOSS = (): External => external("boss", "2026-05-20T13:00:00", 60, "Boss 1:1");

const meetingTask = (start = "2026-05-20T13:00:00") =>
  task({
    id: "m-fred",
    title: "Board prep",
    context: "meeting",
    must_include: true,
    churn_multiplier: 2,
    previous_placement: [{ chunk_id: "m-fred#0", start: start as never }],
    availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
  });

/** The organiser's in-flight week (P1) with the meeting promoted (ordinary). */
const promoted = (ext: External[] = [], key = KEY, start = "2026-05-20T13:00:00"): PreparedProblem =>
  preparedOf(problem({ tasks: [...problem().tasks, meetingTask(start)], external: ext }), { meetingUids: { "m-fred": key } });

/** The organiser's week with a found meeting: a row exists, the event is
 *  frozen, so it is a busy block and no task carries it. */
const frozen = (ext: External[] = []): PreparedProblem =>
  preparedOf(problem({ external: [external("ev-own", "2026-05-20T13:00:00", 30), ...ext] }), {
    uids: { "ev-own": KEY },
    meetingUids: { "m-fred": KEY },
  });

/** An attendee's week: their copy of the meeting, plus `tasks`. Reading it
 *  cost two provider calls. */
const copyOf = (tasks: ReturnType<typeof task>[] = [], key = KEY, start = "2026-05-20T13:00:00"): PreparedProblem =>
  preparedOf(problem({ tasks: [...problem().tasks, ...tasks], external: [external("ev-copy", start, 30)] }), {
    uids: { "ev-copy": key },
    providerCalls: 2,
  });

/** A 30-minute task that fits only in [start, end). */
const onlyAt = (id: string, start: string, end: string) =>
  task({ id, context: "deep", priority: 60, availability_windows: [{ start: start as never, end: end as never }] });

const cand = (over: Partial<GroupMoveCandidate> = {}): GroupMoveCandidate => ({
  taskId: "m-fred",
  kind: "fit",
  found: false,
  ...CURRENT,
  ...over,
});

const fb = (busy: Record<string, { start: string; end: string }[]>): Map<string, FreeBusyResult> =>
  new Map(Object.entries(busy).map(([k, v]) => [k, { busy: v }]));

/** The resolve's own provider: a group move with the prepare's free/busy in
 *  hand must never call it. */
const untouchableCalendar = (): CalendarProvider =>
  new Proxy({}, {
    get(_t, k) {
      throw new Error(`calendar.${String(k)} must not be called`);
    },
  }) as CalendarProvider;

function harness(weeks: Record<string, PreparedProblem> = { [VIC]: copyOf() }) {
  const reads: { subject: string; opts: unknown }[] = [];
  const prepareWeeks = vi.fn(async (args: { accountEmail: string }, _window: unknown, opts: unknown) => {
    reads.push({ subject: args.accountEmail, opts });
    const w = weeks[args.accountEmail];
    if (!w) throw new Error("no fixture week");
    return { homeTz: TZ, weeks: new Map([[WEEK1.start, w]]) };
  });
  const calendarFor = vi.fn(async (_e: Env, _subject: string) => ({}) as CalendarProvider);
  const probeCredential = vi.fn(async (_e: Env, _subject: string) => {});
  const placed: { req: PlacementRequest; result: PlacementResult }[] = [];
  const place: NonNullable<GroupMoveDeps["place"]> = async (e, req, d) => {
    const result = await placeMeeting(e, req, d);
    placed.push({ req, result });
    return result;
  };
  const deps: GroupMoveDeps = { now: () => NOW_MS, prepareWeeks: prepareWeeks as never, calendarFor, probeCredential, place };
  return { reads, prepareWeeks, calendarFor, probeCredential, placed, deps };
}

function input(over: Partial<GroupMoveInput> = {}): GroupMoveInput {
  return {
    organiser: { subject: ORG },
    trigger: "webhook",
    calendar: untouchableCalendar(),
    organiserWeek: promoted(),
    window: WED,
    candidate: cand(),
    iCalUID: "uid-m",
    churnMultiplier: 2,
    attendees: [VIC],
    required: [VIC],
    freeBusy: fb({ [VIC]: [COPY_BUSY] }),
    run: startGroupMoveRun(BASE, NOW_MS),
    ...over,
  };
}

const G_SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy";

async function seedGrant(subject: string) {
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
    "google", `ps-${subject}`, subject,
  );
}

interface AuditRow { subject: string | null; actor: string | null; action: string; table_name: string | null; source: string }
async function audit(): Promise<AuditRow[]> {
  return (await env.DB.prepare("SELECT subject, actor, action, table_name, source FROM audit_log ORDER BY rowid").all<AuditRow>()).results;
}

async function seedAudit(n: number, row: { subject: string; actor: string; action: string }, ageMs = 60_000) {
  for (let i = 0; i < n; i++) {
    await writeAudit(env.DB, { ...row, source: "webhook" }, new Date(NOW_MS - ageMs).toISOString());
  }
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

/** The `group_move` summary lines among `lines`. */
function summaries(lines: string[]): Record<string, unknown>[] {
  return lines.flatMap((l) => {
    try {
      const o = JSON.parse(l) as Record<string, unknown>;
      return o.msg === "group_move" ? [o] : [];
    } catch {
      return [];
    }
  });
}

/** env with a DB that counts prepare() calls (one per D1 query). */
function countingEnv(base: Env) {
  let prepares = 0;
  const real = env.DB;
  const DB = new Proxy(real, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => { prepares++; return t.prepare(sql); };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { e: { ...base, DB } as Env, count: () => prepares };
}

/** env whose audit count (the limits' read) fails, as a D1 outage would. */
function failingCountEnv(base: Env): Env {
  const real = env.DB;
  const DB = new Proxy(real, {
    get(t, k) {
      if (k === "prepare") {
        return (sql: string) => {
          if (/COUNT\(\*\) AS n FROM audit_log/.test(sql)) throw new Error(`D1_ERROR for ${ORG}`);
          return t.prepare(sql);
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...base, DB } as Env;
}

const organiserOf = (o: PricedSlot) => o.attendees.find((a) => a.kind === "optical" && a.role === "requester")!;
const churnOf = (o: PricedSlot, email: string): number => {
  const a = o.attendees.find((x) => x.email === email)!;
  return a.kind === "optical" ? a.churn : NaN;
};

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  for (const s of [ORG, VIC, AMY]) await seedGrant(s);
});

afterEach(() => vi.restoreAllMocks());

describe("placeGroupMove: a fit candidate must beat staying (G-D4)", () => {
  it("stay wins -> hold: the current slot is a candidate at zero churn and the policy ranks it first", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, input(), h.deps);
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
    expect(r.stats).toEqual({
      kind: "fit", subject_kind: "ordinary", outcome: "hold", reason: "stay_wins",
      attendees: 1, optical: 1, waves: 1, certified: true, reused: false, wall_ms: 0, trigger: "webhook",
    });
    const { req, result } = h.placed[0]!;
    expect(req.subject).toEqual({ kind: "existing", iCalUID: "uid-m", ...CURRENT, churnMultiplier: 2, stayPut: true });
    expect(result.options[0]!.start).toBe(CURRENT.currentStart);
    expect(churnOf(result.options[0]!, ORG)).toBe(0);
  });

  it("the group prefers another slot -> move there, though the organiser alone would stay", async () => {
    // Victor has a task that fits only where the meeting sits: staying makes
    // him drop it, and so does 13:15. 13:30 is the nearest slot that doesn't.
    const h = harness({ [VIC]: copyOf([onlyAt("v-only", "2026-05-20T13:00:00", "2026-05-20T13:30:00")]) });
    const r = await placeGroupMove(BASE, input(), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1330, end: T1400 });
    expect(r.stats).toMatchObject({ kind: "fit", outcome: "move", reason: null, attendees: 1, optical: 1, certified: true });
    const options = h.placed[0]!.result.options;
    const stay = options.find((o) => o.start === CURRENT.currentStart)!;
    const won = options.find((o) => o.start === T1330)!;
    // Worse for the organiser alone, better for the group.
    expect(churnOf(stay, ORG)).toBe(0);
    expect(churnOf(won, ORG)).toBeGreaterThan(0);
    expect(won.drops).toBeLessThan(stay.drops);
  });

  it("a move that only ties staying is not a move: hold", async () => {
    // A free move (multiplier 0) across a flat plateau: every slot scores the
    // same. The meeting sits at the window's last start and the shortlist is
    // 2, so the stay-put slot is priced last and a stable ranking alone would
    // put two other slots ahead of it.
    const cur = { currentStart: T1430, currentEnd: at("2026-05-20T15:00:00") };
    const key = occurrenceKey("uid-m", cur.currentStart)!;
    const E = withVars({ GROUP_MOVE_SHORTLIST: "2" });
    const h = harness({ [VIC]: copyOf([], key, "2026-05-20T14:30:00") });
    const r = await placeGroupMove(E, input({
      candidate: cand(cur),
      churnMultiplier: 0,
      organiserWeek: promoted([], key, "2026-05-20T14:30:00"),
      freeBusy: fb({ [VIC]: [{ start: cur.currentStart, end: cur.currentEnd }] }),
      run: startGroupMoveRun(E, NOW_MS),
    }), h.deps);
    const options = h.placed[0]!.result.options;
    expect(options).toHaveLength(3);
    expect(options[0]!.start).not.toBe(cur.currentStart);
    expect(options.map((o) => [o.drops, o.total])).toEqual([[0, 0], [0, 0], [0, 0]]);
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });
});

describe("placeGroupMove: a displaced meeting moves (G-D5)", () => {
  it("ordinary: the current slot is no candidate, and the nearest free slot wins when nobody minds", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]) }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400, end: T1430 });
    expect(r.stats).toMatchObject({ kind: "displaced", subject_kind: "ordinary", outcome: "move", reason: null });
    const { req, result } = h.placed[0]!;
    expect(req.subject).toMatchObject({ kind: "existing", stayPut: false });
    expect(result.options.map((o) => o.start).sort()).toEqual([T1400, T1415, T1430]);
  });

  it("ordinary: the group's cheapest slot, not the organiser's", async () => {
    // 14:00 is the organiser's cheapest move; it (and 14:15) would make Victor
    // drop a task, so the group takes 14:30.
    const h = harness({ [VIC]: copyOf([onlyAt("v-only", "2026-05-20T14:00:00", "2026-05-20T14:30:00")]) });
    const r = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]) }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1430 });
    const options = h.placed[0]!.result.options;
    const cheapestForOrganiser = [...options].sort((a, b) => churnOf(a, ORG) - churnOf(b, ORG))[0]!;
    expect(cheapestForOrganiser.start).toBe(T1400);
  });

  it("never stays put, even where staying would be free and feasible", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced" }) }), h.deps);
    expect(r.outcome).toBe("move");
    expect(r.outcome === "move" && r.to).not.toBe(CURRENT.currentStart);
    expect(h.placed[0]!.result.options.map((o) => o.start)).not.toContain(CURRENT.currentStart);
  });

  it("found: the frozen copy moves, charged the candidate's churn multiplier capped by MEETING_CHURN_MULTIPLIER_CAP", async () => {
    const E = withVars({ MEETING_CHURN_MULTIPLIER_CAP: "3" });
    const h = harness();
    const r = await placeGroupMove(E, input({
      candidate: cand({ kind: "displaced", found: true, eventId: "ev-own" }),
      organiserWeek: frozen([BOSS()]),
      churnMultiplier: 7,
      run: startGroupMoveRun(E, NOW_MS),
    }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    expect(r.stats).toMatchObject({ kind: "displaced", subject_kind: "found" });
    const { req, result } = h.placed[0]!;
    expect(req.subject).toEqual({ kind: "existing", iCalUID: "uid-m", ...CURRENT, churnMultiplier: 3, stayPut: false });
    // 13:00 -> 14:00 is four quarters at 50 each, times the capped multiplier.
    expect(churnOf(result.options.find((o) => o.start === T1400)!, ORG)).toBe(4 * 50 * 3);
  });

  it("a multiplier under the cap is passed as given; a non-finite or negative one is not passed", async () => {
    const h = harness();
    await placeGroupMove(BASE, input({ churnMultiplier: 5 }), h.deps);
    await placeGroupMove(BASE, input({ churnMultiplier: Number.NaN }), h.deps);
    await placeGroupMove(BASE, input({ churnMultiplier: -2 }), h.deps);
    expect(h.placed.map((p) => (p.req.subject as { churnMultiplier?: number }).churnMultiplier)).toEqual([5, undefined, undefined]);
  });
});

describe("placeGroupMove: another meeting the participants share stays put (G21, G-D19c)", () => {
  // ORG organises the candidate (Wed 14:30) with VIC; VIC organises another
  // meeting (Wed 13:00) with ORG, which is hard busy in ORG's week. VIC's week
  // would make 13:00 the group's cheapest slot if that meeting could move.
  const cur = { currentStart: T1430, currentEnd: at("2026-05-20T15:00:00") };
  const keyB = occurrenceKey("uid-m", cur.currentStart)!;
  const keyA = occurrenceKey("uid-other", CURRENT.currentStart)!;
  const organiserWeek = (): PreparedProblem =>
    preparedOf(
      problem({ tasks: [...problem().tasks, meetingTask("2026-05-20T14:30:00")], external: [external("ev-other-copy", "2026-05-20T13:00:00", 30)] }),
      { uids: { "ev-other-copy": keyA }, meetingUids: { "m-fred": keyB } },
    );
  const attendeeWeek = (): PreparedProblem =>
    preparedOf(
      problem({
        tasks: [
          ...problem().tasks,
          task({
            id: "other-victor", context: "meeting", must_include: true,
            previous_placement: [{ chunk_id: "other-victor#0", start: "2026-05-20T13:00:00" as never }],
            availability_windows: [{ start: "2026-05-20T09:00:00" as never, end: "2026-05-20T17:00:00" as never }],
          }),
          onlyAt("v-1", "2026-05-20T14:00:00", "2026-05-20T14:30:00"),
          onlyAt("v-2", "2026-05-20T14:30:00", "2026-05-20T15:00:00"),
        ],
        external: [external("v-busy", "2026-05-20T13:30:00", 30), external("ev-copy", "2026-05-20T14:30:00", 30)],
      }),
      { uids: { "ev-copy": keyB }, meetingUids: { "other-victor": keyA }, providerCalls: 2 },
    );
  const freeBusy = () => fb({ [VIC]: [COPY_BUSY, { start: T1330, end: T1400 }, { start: cur.currentStart, end: cur.currentEnd }] });

  it("displaced: the winner is never the other meeting's slot (the organiser's hard busy)", async () => {
    const h = harness({ [VIC]: attendeeWeek() });
    const r = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced", ...cur }), organiserWeek: organiserWeek(), freeBusy: freeBusy() }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    expect(r.stats).toMatchObject({ waves: 1, optical: 1 });
    expect(h.placed[0]!.result.options.map((o) => o.start).sort()).toEqual([T1400, T1415]);
  });

  it("fit: a move onto the other meeting's slot is not on offer, so staying is weighed against real slots only", async () => {
    const h = harness({ [VIC]: attendeeWeek() });
    const r = await placeGroupMove(BASE, input({ candidate: cand(cur), organiserWeek: organiserWeek(), freeBusy: freeBusy() }), h.deps);
    expect(h.placed[0]!.result.options.map((o) => o.start)).not.toContain(CURRENT.currentStart);
    expect(r.stats).toMatchObject({ waves: 1 });
    // Staying costs Victor one task (v-2), 14:00 costs him one (v-1) plus the
    // organiser's churn, 14:15 costs him both: nothing beats staying.
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });
});

describe("placeGroupMove: the request it hands the core", () => {
  it("notice per kind (G-D12), shortlist, pass limit, policy, window, length, log tag", async () => {
    const E = withVars({
      FOUND_MEETING_MIN_NOTICE_MINUTES: "4321",
      MEETING_MIN_NOTICE_MINUTES: "77",
      GROUP_MOVE_SHORTLIST: "3",
      GROUP_MOVE_PASS_TIME_LIMIT_MS: "123",
      GROUP_MOVE_WALL_BUDGET_S: "9",
      MEETING_FIND_COST_POLICY: "normalised_sum",
    });
    const h = harness();
    await placeGroupMove(E, input({ run: startGroupMoveRun(E, NOW_MS) }), h.deps);
    await placeGroupMove(E, input({
      candidate: cand({ kind: "displaced", found: true }), organiserWeek: frozen([BOSS()]), run: startGroupMoveRun(E, NOW_MS),
    }), h.deps);
    const [ordinary, found] = h.placed.map((p) => p.req);
    expect(ordinary!.minNoticeMinutes).toBe(77);
    expect(found!.minNoticeMinutes).toBe(4321);
    for (const req of [ordinary!, found!]) {
      expect(req.shortlist).toBe(3);
      expect(req.budget).toEqual({ wallMs: 9000, nodesPerPass: MEETING_FIND_NODES_PER_PASS, perPassWallMs: 123 });
      expect(req.policy.name).toBe("normalised_sum");
      expect(req.window).toEqual(WED);
      expect(req.durationMinutes).toBe(30);
      expect(req.logTag).toBe("group_move");
    }
  });

  it("the wall budget is one deadline shared by every placement of the resolve", async () => {
    const E = withVars({ GROUP_MOVE_WALL_BUDGET_S: "10" });
    const run = startGroupMoveRun(E, NOW_MS);
    let t = NOW_MS + 4000;
    const h = harness();
    const deps = { ...h.deps, now: () => t };
    await placeGroupMove(E, input({ run }), deps);
    t = NOW_MS + 9000;
    await placeGroupMove(E, input({ run }), deps);
    expect(h.placed.map((p) => p.req.budget.wallMs)).toEqual([6000, 1000]);
    t = NOW_MS + 10_000;
    expect(await placeGroupMove(E, input({ run }), deps)).toMatchObject({ outcome: "fallback", reason: "wall_budget" });
    expect(h.placed).toHaveLength(2);
  });

  it("the organiser's week is the caller's in-flight problem, used as given and never read", async () => {
    const h = harness();
    const p1 = promoted();
    await placeGroupMove(BASE, input({ organiserWeek: p1 }), h.deps);
    const prepared = h.placed[0]!.req.prepared!;
    expect(prepared.get(ORG)).toEqual([p1]);
    expect(prepared.get(ORG)![0]).toBe(p1);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC]);
    expect(h.calendarFor.mock.calls.map((c) => c[1])).toEqual([VIC]);
  });
});

describe("placeGroupMove: mixed lists and who is priced (G-D9, G-D10, G-D11)", () => {
  const displaced = (over: Partial<GroupMoveInput>) =>
    input({ candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]), ...over });

  it("an external guest the policy names is calendar-only: their busy time is hard, they carry no cost", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, displaced({
      attendees: [VIC, GUEST],
      required: [VIC, GUEST],
      freeBusy: fb({ [VIC]: [COPY_BUSY], [GUEST]: [COPY_BUSY, { start: T1400, end: T1430 }] }),
    }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1430 });
    expect(r.stats).toMatchObject({ attendees: 2, optical: 1 });
    const won = h.placed[0]!.result.options[0]!;
    expect(won.attendees.find((a) => a.email === GUEST)).toEqual({ email: GUEST, kind: "calendar_only", reason: "not_member" });
    expect(h.probeCredential.mock.calls.map((c) => c[1])).toEqual([VIC]);
  });

  it("an external guest outside the policy is ignored, as today: no constraint, not counted", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, displaced({
      attendees: [VIC, GUEST],
      required: [VIC],
      freeBusy: fb({ [VIC]: [COPY_BUSY], [GUEST]: [COPY_BUSY, { start: T1400, end: at("2026-05-20T15:00:00") }] }),
    }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    expect(r.stats).toMatchObject({ attendees: 1, optical: 1 });
    expect(h.placed[0]!.req.participants.map((p) => p.email)).toEqual([ORG, VIC]);
  });

  it("an Optical attendee is priced whatever the policy says (not in `required`)", async () => {
    const h = harness({ [VIC]: copyOf([onlyAt("v-only", "2026-05-20T14:00:00", "2026-05-20T14:30:00")]) });
    const r = await placeGroupMove(BASE, displaced({ attendees: [VIC], required: [] }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1430 });
    expect(r.stats).toMatchObject({ attendees: 1, optical: 1 });
  });

  it("G-D9: an Optical attendee the organiser can't read is treated as a non-Optical one: outside the policy, ignored", async () => {
    const h = harness();
    const run = startGroupMoveRun(BASE, NOW_MS);
    for (const amy of [undefined, { error: "notFound" }, { error: "freebusy_http_503", retryable: true as const }]) {
      const freeBusy: Map<string, FreeBusyResult> = fb({ [VIC]: [COPY_BUSY] });
      if (amy) freeBusy.set(AMY, amy);
      const r = await placeGroupMove(BASE, displaced({ run, attendees: [VIC, AMY], required: [VIC], freeBusy }), h.deps);
      expect(r).toMatchObject({ outcome: "move", to: T1400 });
      expect(r.stats).toMatchObject({ attendees: 1, optical: 1 });
    }
    // Amy's credential was never probed and her calendar never read.
    expect(h.probeCredential.mock.calls.map((c) => c[1])).toEqual([VIC, VIC, VIC]);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC]);
    expect((await audit()).some((row) => row.subject === AMY)).toBe(false);
  });

  it("addresses are matched normalised: the event's casing, the map's casing and the policy list's may differ", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, displaced({
      attendees: ["Victor@Org", " GUEST@elsewhere.com "],
      required: ["Guest@Elsewhere.com"],
      freeBusy: new Map<string, FreeBusyResult>([["VICTOR@org", { busy: [COPY_BUSY] }], ["guest@ELSEWHERE.com", { busy: [{ start: T1400, end: T1430 }] }]]),
    }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1430 });
    expect(r.stats).toMatchObject({ attendees: 2, optical: 1 });
  });

  it("the organiser's own address among the attendees is not a participant twice", async () => {
    const h = harness();
    const r = await placeGroupMove(BASE, displaced({
      attendees: [ORG, VIC],
      required: [ORG, VIC],
      freeBusy: fb({ [VIC]: [COPY_BUSY], [ORG]: [{ start: T1400, end: at("2026-05-20T15:00:00") }] }),
    }), h.deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    expect(h.placed[0]!.req.participants.map((p) => p.email)).toEqual([ORG, VIC]);
  });
});

describe("placeGroupMove: free/busy the prepare did not read", () => {
  function readingCalendar(answers: Record<string, FreeBusyResult>) {
    const queryFreeBusy = vi.fn(async (ids: string[], _window: { start: string; end: string }) => {
      const out = new Map<string, FreeBusyResult>();
      for (const id of ids) if (answers[id]) out.set(id, answers[id]!);
      return out;
    });
    return { queryFreeBusy, cal: { queryFreeBusy } as unknown as CalendarProvider };
  }
  const displaced = (over: Partial<GroupMoveInput>) =>
    input({ candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]), freeBusy: undefined, ...over });

  it("no map: one read of the attendees over the window, through the resolve's own calendar", async () => {
    const h = harness();
    const { queryFreeBusy, cal } = readingCalendar({ [VIC]: { busy: [COPY_BUSY] }, [GUEST]: { busy: [{ start: T1400, end: T1430 }] } });
    const r = await placeGroupMove(BASE, displaced({ calendar: cal, attendees: ["Victor@org", GUEST, VIC], required: [GUEST] }), h.deps);
    expect(queryFreeBusy.mock.calls).toEqual([[[VIC, GUEST], WED]]);
    expect(r).toMatchObject({ outcome: "move", to: T1430 });
    // The organiser-side read is not a read on anyone's credential: unaudited.
    expect((await audit()).map((row) => row.action)).toEqual([GROUP_MOVE_ACTION, GROUP_MOVE_ATTENDEE_READ, GROUP_MOVE_ATTENDEE_READ]);
  });

  it("a read that throws is a fallback, logged under the group move's name without addresses", async () => {
    const lines = logLines();
    const h = harness();
    const cal = { queryFreeBusy: vi.fn(async () => { throw new TypeError(`fetch failed for ${VIC}`); }) } as unknown as CalendarProvider;
    const r = await placeGroupMove(BASE, displaced({ calendar: cal }), h.deps);
    expect(r).toMatchObject({ outcome: "fallback", reason: "availability_read_failed" });
    expect(lines.some((l) => l.startsWith("group_move_freebusy_unavailable"))).toBe(true);
    expect(lines.some((l) => l.includes("meeting_find_"))).toBe(false);
    expect(lines.join("\n")).not.toContain(VIC);
    expect(await audit()).toEqual([]);
  });

  it("an organiser at the hourly limit makes no read at all", async () => {
    const E = withVars({ GROUP_MOVE_HOURLY_LIMIT: "0" });
    const { queryFreeBusy, cal } = readingCalendar({});
    const r = await placeGroupMove(E, displaced({ calendar: cal, run: startGroupMoveRun(E, NOW_MS) }), harness().deps);
    expect(r).toMatchObject({ outcome: "fallback", reason: "rate_limited" });
    expect(queryFreeBusy).not.toHaveBeenCalled();
  });
});

describe("placeGroupMove: the fit cool-down (G-D19e)", () => {
  const HOUR = 3_600_000;
  const committed = (agoMs: number, kind = "fit") => ({ kind, committed_at: new Date(NOW_MS - agoMs).toISOString() });

  it("a fit candidate fit-moved by a committed plan within the cool-down is held, with no D1 access and no read", async () => {
    const { e, count } = countingEnv(BASE);
    const h = harness();
    const r = await placeGroupMove(e, input({ memo: committed(HOUR) }), h.deps);
    expect(r).toMatchObject({ outcome: "hold", reason: "cooldown" });
    expect(r.stats).toMatchObject({ kind: "fit", outcome: "hold", reason: "cooldown", attendees: 0, optical: 0, waves: 0 });
    expect(count()).toBe(0);
    expect(h.probeCredential).not.toHaveBeenCalled();
    expect(h.placed).toEqual([]);
    expect(await audit()).toEqual([]);
  });

  it("holds up to GROUP_MOVE_FIT_COOLDOWN_HOURS and not after", async () => {
    const h = harness();
    expect(await placeGroupMove(BASE, input({ memo: committed(24 * HOUR - 1) }), h.deps)).toMatchObject({ outcome: "hold", reason: "cooldown" });
    expect(await placeGroupMove(BASE, input({ memo: committed(24 * HOUR) }), h.deps)).toMatchObject({ outcome: "hold", reason: "stay_wins" });
    const E = withVars({ GROUP_MOVE_FIT_COOLDOWN_HOURS: "2" });
    expect(await placeGroupMove(E, input({ memo: committed(2 * HOUR - 1), run: startGroupMoveRun(E, NOW_MS) }), h.deps))
      .toMatchObject({ outcome: "hold", reason: "cooldown" });
    expect(await placeGroupMove(E, input({ memo: committed(2 * HOUR), run: startGroupMoveRun(E, NOW_MS) }), h.deps))
      .toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("\"0\" turns the cool-down off", async () => {
    const E = withVars({ GROUP_MOVE_FIT_COOLDOWN_HOURS: "0" });
    const r = await placeGroupMove(E, input({ memo: committed(1), run: startGroupMoveRun(E, NOW_MS) }), harness().deps);
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("a displaced meeting is never cooled down: it can still be displaced", async () => {
    const r = await placeGroupMove(BASE, input({
      candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]), memo: committed(HOUR),
    }), harness().deps);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
  });

  it("only a committed_at stamp starts it: no memo, no committed_at, an unparseable or non-string stamp", async () => {
    const h = harness();
    for (const memo of [undefined, null, {}, { kind: "fit" }, { kind: "fit", committed_at: "soon" }, { kind: "fit", committed_at: NOW_MS - HOUR }]) {
      expect(await placeGroupMove(BASE, input({ memo }), h.deps), JSON.stringify(memo)).toMatchObject({ outcome: "hold", reason: "stay_wins" });
    }
  });

  it("committed_at is the last committed FIT move and outlives restamps: the memo's present kind doesn't matter", async () => {
    // Commit keeps committed_at when a later decision (a hold, a displacement)
    // restamps the memo, so the stamp alone starts the cool-down.
    const h = harness();
    for (const memo of [committed(HOUR, "displaced"), { committed_at: new Date(NOW_MS - HOUR).toISOString() }, committed(HOUR, "hold")]) {
      expect(await placeGroupMove(BASE, input({ memo }), h.deps), JSON.stringify(memo)).toMatchObject({ outcome: "hold", reason: "cooldown" });
    }
    expect(h.placed).toEqual([]);
  });
});

// "Failure and degrade": every row place.ts decides, for each of the three
// columns. place.ts answers `fallback` + a reason (or holds); the resolve
// maps a fallback to held (fit), today's organiser-only move (displaced
// ordinary) or frozen (displaced found). The "flag off", "notice or
// stability hold", "per-resolve cap" and "solve 2" rows are the prepare's
// and the resolve's.
const COLUMNS: { name: string; candidate: GroupMoveCandidate; week: () => PreparedProblem }[] = [
  { name: "fit", candidate: cand(), week: () => promoted() },
  { name: "displaced ordinary", candidate: cand({ kind: "displaced" }), week: () => promoted([BOSS()]) },
  { name: "displaced found", candidate: cand({ kind: "displaced", found: true, eventId: "ev-own" }), week: () => frozen([BOSS()]) },
];

for (const col of COLUMNS) {
  const isFit = col.candidate.kind === "fit";
  const colInput = (over: Partial<GroupMoveInput> = {}) => input({ candidate: col.candidate, organiserWeek: col.week(), ...over });
  const fabricated = (options: PricedSlot[]): GroupMoveDeps["place"] => async () =>
    ({ options, certified: false, limited: [], degraded: [], waves: 1, shared: 0, prepared: new Map() });

  describe(`placeGroupMove: the degrade table, ${col.name}`, () => {
    it("a participant who must be readable isn't -> fallback attendee_unreadable, before any audit row, probe or read", async () => {
      const h = harness();
      for (const amy of [undefined, { error: "notFound" }]) {
        const freeBusy: Map<string, FreeBusyResult> = fb({ [VIC]: [COPY_BUSY] });
        if (amy) freeBusy.set(AMY, amy);
        const r = await placeGroupMove(BASE, colInput({ attendees: [VIC, AMY], required: [VIC, AMY], freeBusy }), h.deps);
        expect(r).toMatchObject({ outcome: "fallback", reason: "attendee_unreadable" });
        expect(r.stats).toMatchObject({ outcome: "fallback", reason: "attendee_unreadable" });
      }
      expect(await audit()).toEqual([]);
      expect(h.probeCredential).not.toHaveBeenCalled();
      expect(h.placed).toEqual([]);
    });

    it("a must-read participant whose read failed transiently -> fallback availability_read_failed", async () => {
      const freeBusy: Map<string, FreeBusyResult> = fb({ [VIC]: [COPY_BUSY] });
      freeBusy.set(GUEST, { error: "freebusy_http_503", retryable: true });
      const r = await placeGroupMove(BASE, colInput({ attendees: [VIC, GUEST], required: [GUEST], freeBusy }), harness().deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "availability_read_failed" });
      expect(await audit()).toEqual([]);
    });

    it("nobody but the organiser is left to constrain or price it -> fallback no_constraining_attendees, no row, no read", async () => {
      // The policy names nobody (everyone still on needsAction under
      // `accepted`) and every attendee is non-Optical, or unreadable (the
      // prepare's free/busy read threw: an empty map). Moving it then would be
      // a move on the organiser's cost alone.
      const h = harness();
      const cases: Partial<GroupMoveInput>[] = [
        { attendees: [GUEST], required: [], freeBusy: fb({ [GUEST]: [] }) },
        { attendees: [VIC, AMY, GUEST], required: [], freeBusy: new Map() },
        { attendees: [VIC, GUEST], required: [], freeBusy: new Map<string, FreeBusyResult>([[VIC, { error: "notFound" }], [GUEST, { busy: [] }]]) },
      ];
      for (const c of cases) {
        const r = await placeGroupMove(BASE, colInput(c), h.deps);
        expect(r, JSON.stringify(c.attendees)).toMatchObject({ outcome: "fallback", reason: "no_constraining_attendees" });
        expect(r.stats).toMatchObject({ outcome: "fallback", reason: "no_constraining_attendees", attendees: 0, optical: 0 });
      }
      expect(await audit()).toEqual([]);
      expect(h.reads).toEqual([]);
      expect(h.placed).toEqual([]);
    });

    it("a meeting with no attendee at all is not that case: the organiser alone is placed", async () => {
      const r = await placeGroupMove(BASE, colInput({ attendees: [], required: [], freeBusy: new Map() }), harness().deps);
      expect(r.outcome).toBe(isFit ? "hold" : "move");
      expect(r.stats).toMatchObject({ attendees: 0, optical: 0 });
    });

    it("the wall budget runs out while the participants are classified -> fallback wall_budget, no row, no attendee read", async () => {
      const E = withVars({ GROUP_MOVE_WALL_BUDGET_S: "10" });
      let t = NOW_MS;
      const h = harness();
      // The credential probe (a token refresh, say) takes the rest of the budget.
      h.probeCredential.mockImplementation(async () => { t = NOW_MS + 10_000; });
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), { ...h.deps, now: () => t });
      expect(r).toMatchObject({ outcome: "fallback", reason: "wall_budget" });
      expect(r.stats).toMatchObject({ attendees: 1, optical: 1, wall_ms: 10_000 });
      expect(h.probeCredential).toHaveBeenCalledTimes(1);
      expect(await audit()).toEqual([]);
      expect(h.calendarFor).not.toHaveBeenCalled();
      expect(h.reads).toEqual([]);
      expect(h.placed).toEqual([]);
    });

    it("a millisecond of budget left after classification still places", async () => {
      const E = withVars({ GROUP_MOVE_WALL_BUDGET_S: "10" });
      let t = NOW_MS;
      const h = harness();
      h.probeCredential.mockImplementation(async () => { t = NOW_MS + 9_999; });
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), { ...h.deps, now: () => t });
      expect(r.outcome).not.toBe("fallback");
      expect(h.placed[0]!.req.budget.wallMs).toBe(1);
    });

    it("the organiser's hourly limit -> fallback rate_limited: no row, no probe, no read", async () => {
      const E = withVars({ GROUP_MOVE_HOURLY_LIMIT: "2" });
      await seedAudit(2, { subject: ORG, actor: ORG, action: GROUP_MOVE_ACTION });
      const h = harness();
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), h.deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "rate_limited" });
      expect(await audit()).toHaveLength(2);
      expect(h.probeCredential).not.toHaveBeenCalled();
      expect(h.placed).toEqual([]);
    });

    it("GROUP_MOVE_HOURLY_LIMIT \"0\" -> every candidate falls back", async () => {
      const E = withVars({ GROUP_MOVE_HOURLY_LIMIT: "0" });
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), harness().deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "rate_limited" });
      expect(await audit()).toEqual([]);
    });

    it("the wall budget is spent -> fallback wall_budget, with no D1 access", async () => {
      const { e, count } = countingEnv(BASE);
      const run = startGroupMoveRun(BASE, NOW_MS - 15_000);
      const h = harness();
      const r = await placeGroupMove(e, colInput({ run }), h.deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "wall_budget" });
      expect(count()).toBe(0);
      expect(h.placed).toEqual([]);
    });

    it("GROUP_MOVE_WALL_BUDGET_S \"0\" -> always falls back", async () => {
      const E = withVars({ GROUP_MOVE_WALL_BUDGET_S: "0" });
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), harness().deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "wall_budget" });
      expect(await audit()).toEqual([]);
    });

    it(`no common slot in the window -> ${isFit ? "held (staying is a slot)" : "fallback no_common_slot"}`, async () => {
      const h = harness();
      const r = await placeGroupMove(BASE, colInput({ window: { start: CURRENT.currentStart, end: CURRENT.currentEnd } }), h.deps);
      if (isFit) expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
      else expect(r).toMatchObject({ outcome: "fallback", reason: "no_common_slot" });
      // The placement ran: it is audited and counts toward the hourly limit.
      expect((await audit()).map((row) => row.action)).toContain(GROUP_MOVE_ACTION);
    });

    it("an Optical attendee's credential can't serve (the probe) -> priced calendar-only; continues", async () => {
      const lines = logLines();
      const h = harness();
      h.probeCredential.mockImplementation(async () => { throw new IdentityCredentialMissingError(); });
      const r = await placeGroupMove(BASE, colInput(), h.deps);
      if (isFit) expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
      else expect(r).toMatchObject({ outcome: "move", to: T1400 });
      expect(r.stats).toMatchObject({ attendees: 1, optical: 0 });
      expect(h.reads).toEqual([]);
      expect(h.placed[0]!.req.participants[1]).toMatchObject({ email: VIC, kind: "calendar_only", reason: "credential_unavailable" });
      expect(lines.filter((l) => l.includes("_attendee_degraded")).map((l) => l.split(" ")[0])).toEqual(["group_move_attendee_degraded"]);
      expect(lines.join("\n")).not.toContain(VIC);
    });

    it("an Optical attendee's credential can't serve (reading their week) -> priced calendar-only; continues", async () => {
      const lines = logLines();
      const h = harness();
      h.calendarFor.mockImplementation(async () => { throw new IdentityCredentialMissingError(); });
      const r = await placeGroupMove(BASE, colInput(), h.deps);
      if (isFit) expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
      else expect(r).toMatchObject({ outcome: "move", to: T1400 });
      expect(r.stats).toMatchObject({ attendees: 1, optical: 0 });
      expect(lines.filter((l) => l.includes("_attendee_degraded")).map((l) => l.split(" ")[0])).toEqual(["group_move_attendee_degraded"]);
      // Nothing was read on their credential, so nothing is audited for them.
      expect((await audit()).map((row) => row.action)).toEqual([GROUP_MOVE_ACTION]);
    });

    it("the winner has no exact organiser pricing -> the next option that has", async () => {
      const A = slot(T1400, "estimate");
      const B = slot(T1415, "exact", { drops: 0, total: 1 });
      const C = slot(T1430, "exact", { drops: 0, total: 2 });
      const r = await placeGroupMove(BASE, colInput(), { ...harness().deps, place: fabricated([A, B, C]) });
      expect(r).toMatchObject({ outcome: "move", to: T1415, end: B.end });
    });

    it("no option has exact organiser pricing -> fallback organiser_unpriced", async () => {
      const r = await placeGroupMove(BASE, colInput(), { ...harness().deps, place: fabricated([slot(T1400, "estimate"), slot(T1415, "estimate")]) });
      expect(r).toMatchObject({ outcome: "fallback", reason: "organiser_unpriced" });
    });

    it("the core returns no option -> fallback no_common_slot", async () => {
      const r = await placeGroupMove(BASE, colInput(), { ...harness().deps, place: fabricated([]) });
      expect(r).toMatchObject({ outcome: "fallback", reason: "no_common_slot" });
    });

    it("G27: no option, but grid starts the shortlist never priced -> fallback shortlist_infeasible (not a clash), logged so", async () => {
      const lines = logLines();
      const place: GroupMoveDeps["place"] = async () =>
        ({ options: [], certified: true, limited: [], degraded: [], waves: 1, shared: 0, untried: 3, prepared: new Map() });
      const r = await placeGroupMove(BASE, colInput(), { ...harness().deps, place });
      expect(r).toMatchObject({ outcome: "fallback", reason: "shortlist_infeasible" });
      expect(summaries(lines)).toEqual([expect.objectContaining({ outcome: "fallback", reason: "shortlist_infeasible" })]);
    });

    it("G27: no option and every grid start tried (untried 0) -> still no_common_slot", async () => {
      const place: GroupMoveDeps["place"] = async () =>
        ({ options: [], certified: true, limited: [], degraded: [], waves: 1, shared: 0, untried: 0, prepared: new Map() });
      const r = await placeGroupMove(BASE, colInput(), { ...harness().deps, place });
      expect(r).toMatchObject({ outcome: "fallback", reason: "no_common_slot" });
    });

    it("G27, real core: K below the grid and every shortlisted start infeasible -> shortlist_infeasible", async () => {
      // The real core with K = 2 over WED's grid; its leaves find every
      // candidate they are given infeasible (pinned by the runner).
      const E = withVars({ GROUP_MOVE_SHORTLIST: "2" });
      const h = harness();
      const realPlace = h.deps.place!;
      const r = await placeGroupMove(E, colInput({ run: startGroupMoveRun(E, NOW_MS) }), {
        ...h.deps,
        place: (e, req, d) =>
          realPlace(e, {
            ...req,
            leafRunner: async (leaves) =>
              (await req.leafRunner(leaves)).map((p) => ({ ...p, perCandidate: p.perCandidate.map((c) => ({ ...c, source: "infeasible" as const })) })),
          }, d),
      });
      const placed = h.placed[0]!.result;
      expect(placed.options).toEqual([]);
      expect(placed.untried).toBeGreaterThan(0);
      expect(r).toMatchObject({ outcome: "fallback", reason: "shortlist_infeasible" });
    });

    it("the organiser's what-if failing at the best slot (real engine): that slot is skipped", async () => {
      // The engine throws for the organiser's what-if at 14:00 (their week is
      // the one holding the marker task), so 14:00 is priced on an estimate.
      const week = col.week();
      week.problem.tasks = [...week.problem.tasks, task({ id: "org-mark", context: "deep" })];
      const local1400 = "2026-05-20T14:00:00";
      const solve = (p: Problem, b: EngineBudgets): EngineResult => {
        const synthetic = p.tasks.find((x) => x.id === SYNTHETIC_TASK_ID);
        if (synthetic?.pinned_at === local1400 && p.tasks.some((x) => x.id === "org-mark")) throw new Error("engine");
        return solveProblem(p, b);
      };
      const lines = logLines();
      const h = harness();
      const r = await placeGroupMove(BASE, colInput({ organiserWeek: week, window: { start: T1400, end: at("2026-05-20T15:00:00") } }), { ...h.deps, solve });
      const options = h.placed[0]!.result.options;
      expect(organiserOf(options.find((o) => o.start === T1400)!)).toMatchObject({ source: "estimate" });
      expect(r).toMatchObject({ outcome: "move", to: T1415 });
      expect(r.stats.certified).toBe(false);
      // The pricing pass logs under the group move's name, never the find's.
      expect(lines.filter((l) => l.includes("whatif_error")).map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual(["group_move_whatif_error"]);
      expect(lines.some((l) => l.includes("meeting_find_"))).toBe(false);
    });

    for (const [what, breakIt] of [
      ["reading an attendee's week throws", (h: ReturnType<typeof harness>) => { h.prepareWeeks.mockImplementation(async () => { throw new TypeError(`bug for ${VIC}`); }); }],
      ["the credential probe throws something that is no credential failure", (h: ReturnType<typeof harness>) => { h.probeCredential.mockImplementation(async () => { throw new Error(`bug for ${VIC}`); }); }],
      ["the core throws", (h: ReturnType<typeof harness>) => { h.deps.place = async () => { throw new Error(`bug for ${VIC}`); }; }],
    ] as const) {
      it(`anything throws (${what}) -> fallback error, never a rejection, no address logged`, async () => {
        const lines = logLines();
        const h = harness();
        breakIt(h);
        const r = await placeGroupMove(BASE, colInput(), h.deps);
        expect(r).toMatchObject({ outcome: "fallback", reason: "error" });
        expect(r.stats).toMatchObject({ outcome: "fallback", reason: "error" });
        expect(lines.join("\n")).not.toContain(VIC);
        expect(lines.join("\n")).not.toContain("bug for");
      });
    }

    it("a D1 failure counting the limit -> fallback error (an outage never reads as zero), nothing probed or placed", async () => {
      const lines = logLines();
      const h = harness();
      const r = await placeGroupMove(failingCountEnv(BASE), colInput(), h.deps);
      expect(r).toMatchObject({ outcome: "fallback", reason: "error" });
      expect(h.probeCredential).not.toHaveBeenCalled();
      expect(h.placed).toEqual([]);
      expect(await audit()).toEqual([]);
      expect(lines.join("\n")).not.toContain(ORG);
    });

    it("a candidate that makes no sense (unparseable slot, no length) -> fallback error", async () => {
      logLines();
      const h = harness();
      for (const bad of [{ currentStart: "soon" }, { currentEnd: CURRENT.currentStart }, { currentEnd: "later" }]) {
        const r = await placeGroupMove(BASE, colInput({ candidate: { ...col.candidate, ...bad } }), h.deps);
        expect(r, JSON.stringify(bad)).toMatchObject({ outcome: "fallback", reason: "error" });
      }
      expect(h.placed).toEqual([]);
      expect(await audit()).toEqual([]);
    });
  });
}

/** A fabricated option whose only attendee entry is the organiser's. */
function slot(start: string, source: "exact" | "estimate", score: { drops: number; total: number } = { drops: 0, total: 0 }): PricedSlot {
  return {
    start,
    end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
    ...score,
    attendees: [{
      email: ORG, kind: "optical", role: "requester", certified: source === "exact", limited: false, source,
      fit: 0, churn: 0, drop: 0, delta: { ...ZERO_COMPONENTS }, moved: 0, dropped: 0, normalised: 0, drops: 0,
    }],
  };
}

describe("placeGroupMove: choosing among the core's options", () => {
  const STAY = CURRENT.currentStart;
  const choose = (candidate: GroupMoveCandidate, options: PricedSlot[]) =>
    placeGroupMove(BASE, input({ candidate }), {
      ...harness().deps,
      place: async () => ({ options, certified: true, limited: [], degraded: [], waves: 1, shared: 0, prepared: new Map() }),
    });

  it("fit: staying ranked first -> hold", async () => {
    expect(await choose(cand(), [slot(STAY, "exact"), slot(T1400, "exact", { drops: 0, total: 1 })])).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("fit: a move ranked strictly ahead of staying -> move", async () => {
    const r = await choose(cand(), [slot(T1400, "exact", { drops: 0, total: 1 }), slot(STAY, "exact", { drops: 0, total: 2 })]);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    const byDrops = await choose(cand(), [slot(T1400, "exact", { drops: 0, total: 9 }), slot(STAY, "exact", { drops: 1, total: 0 })]);
    expect(byDrops).toMatchObject({ outcome: "move", to: T1400 });
  });

  it("fit: a move that ties staying on both keys -> hold", async () => {
    const r = await choose(cand(), [slot(T1400, "exact", { drops: 1, total: 2 }), slot(STAY, "exact", { drops: 1, total: 2 })]);
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("fit: staying ranked ahead of every exactly priced move -> hold, whatever came before it", async () => {
    const r = await choose(cand(), [slot(T1400, "estimate"), slot(STAY, "exact", { drops: 0, total: 1 }), slot(T1415, "exact", { drops: 0, total: 2 })]);
    expect(r).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("fit: staying ranked first on an estimate still holds (staying changes nothing)", async () => {
    expect(await choose(cand(), [slot(STAY, "estimate"), slot(T1400, "exact", { drops: 0, total: 1 })])).toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("fit: a move ahead of a stay that was only estimated can't be shown to beat staying -> fallback organiser_unpriced", async () => {
    const r = await choose(cand(), [slot(T1400, "exact", { drops: 0, total: 1 }), slot(STAY, "estimate", { drops: 0, total: 2 })]);
    expect(r).toMatchObject({ outcome: "fallback", reason: "organiser_unpriced" });
  });

  it("fit: staying isn't an option (infeasible for someone) -> the best exactly priced move", async () => {
    expect(await choose(cand(), [slot(T1400, "estimate"), slot(T1415, "exact")])).toMatchObject({ outcome: "move", to: T1415 });
  });

  it("the current start is matched by instant, not by string", async () => {
    const offsetForm = "2026-05-20T13:00:00+10:00";
    expect(Date.parse(offsetForm)).toBe(Date.parse(STAY));
    expect(await choose(cand({ currentStart: offsetForm }), [slot(STAY, "exact"), slot(T1400, "exact", { drops: 0, total: 1 })]))
      .toMatchObject({ outcome: "hold", reason: "stay_wins" });
  });

  it("displaced: an option on the current start is never taken, whatever the core returns", async () => {
    const r = await choose(cand({ kind: "displaced" }), [slot(STAY, "exact"), slot(T1400, "exact", { drops: 0, total: 1 })]);
    expect(r).toMatchObject({ outcome: "move", to: T1400 });
    expect(await choose(cand({ kind: "displaced" }), [slot(STAY, "exact")])).toMatchObject({ outcome: "fallback", reason: "no_common_slot" });
  });

  it("stats carry the core's certified flag and wave count", async () => {
    const r = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced" }) }), {
      ...harness().deps,
      place: async () => ({ options: [slot(T1400, "exact")], certified: false, limited: [], degraded: [], waves: 2, shared: 1, prepared: new Map() }),
    });
    expect(r.stats).toMatchObject({ outcome: "move", certified: false, waves: 2 });
  });
});

describe("placeGroupMove: audit rows (G-D20)", () => {
  it("one group_move row (subject organiser, actor organiser, source the trigger), then one row per call on the attendee's credential", async () => {
    await placeGroupMove(BASE, input({ trigger: "cron" }), harness().deps);
    expect(await audit()).toEqual([
      { subject: ORG, actor: ORG, action: "group_move", table_name: null, source: "cron" },
      { subject: VIC, actor: ORG, action: "group_move_attendee_read", table_name: null, source: "cron" },
      { subject: VIC, actor: ORG, action: "group_move_attendee_read", table_name: null, source: "cron" },
    ]);
  });

  it("the group_move row is written before any attendee read", async () => {
    const h = harness();
    const seen: string[][] = [];
    h.calendarFor.mockImplementation(async () => {
      seen.push((await audit()).map((row) => row.action));
      return {} as CalendarProvider;
    });
    await placeGroupMove(BASE, input({ attendees: [VIC, AMY], required: [], freeBusy: fb({ [VIC]: [COPY_BUSY], [AMY]: [] }) }), {
      ...h.deps,
      prepareWeeks: (async (args: { accountEmail: string }) => ({
        homeTz: TZ,
        weeks: new Map([[WEEK1.start, args.accountEmail === VIC ? copyOf() : preparedOf(problem(), { providerCalls: 1 })]]),
      })) as never,
    });
    expect(seen).toEqual([["group_move"], ["group_move"]]);
    expect((await audit()).map((row) => [row.subject, row.action])).toEqual([
      [ORG, "group_move"], [VIC, "group_move_attendee_read"], [VIC, "group_move_attendee_read"], [AMY, "group_move_attendee_read"],
    ]);
  });

  it("under act-as the actor is the delegate on every row, and the organiser's weeks are never read on anyone's route", async () => {
    const h = harness();
    await placeGroupMove(BASE, input({ organiser: { subject: ORG, actor: ASST }, trigger: "api" }), h.deps);
    expect(await audit()).toEqual([
      { subject: ORG, actor: ASST, action: "group_move", table_name: null, source: "api" },
      { subject: VIC, actor: ASST, action: "group_move_attendee_read", table_name: null, source: "api" },
      { subject: VIC, actor: ASST, action: "group_move_attendee_read", table_name: null, source: "api" },
    ]);
    // SR-51: the requester participant carries the actor; no route, calendar
    // or week is resolved for the organiser.
    expect(h.placed[0]!.req.participants[0]).toMatchObject({ role: "requester", subject: ORG, actor: ASST });
    expect(h.calendarFor.mock.calls.map((c) => c[1])).toEqual([VIC]);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC]);
  });

  it("the hourly limit counts the organiser's placements, whoever acted, over a rolling hour", async () => {
    const E = withVars({ GROUP_MOVE_HOURLY_LIMIT: "2" });
    const run = () => startGroupMoveRun(E, NOW_MS);
    // Old rows, other organisers' rows and other actions don't count.
    await seedAudit(5, { subject: ORG, actor: ORG, action: GROUP_MOVE_ACTION }, 3_600_001);
    await seedAudit(5, { subject: AMY, actor: ORG, action: GROUP_MOVE_ACTION });
    await seedAudit(5, { subject: ORG, actor: ORG, action: GROUP_MOVE_ATTENDEE_READ });
    await seedAudit(1, { subject: ORG, actor: ASST, action: GROUP_MOVE_ACTION });
    const h = harness();
    expect((await placeGroupMove(E, input({ run: run() }), h.deps)).outcome).toBe("hold");
    // Its own row was the second: the next one is refused.
    expect(await placeGroupMove(E, input({ run: run() }), h.deps)).toMatchObject({ outcome: "fallback", reason: "rate_limited" });
  });

  it("a cool-down hold, an unreadable participant and a spent budget write nothing", async () => {
    const h = harness();
    await placeGroupMove(BASE, input({ memo: { committed_at: new Date(NOW_MS - 1000).toISOString() } }), h.deps);
    await placeGroupMove(BASE, input({ attendees: [VIC, GUEST], required: [GUEST] }), h.deps);
    await placeGroupMove(BASE, input({ run: startGroupMoveRun(BASE, NOW_MS - 60_000) }), h.deps);
    expect(await audit()).toEqual([]);
  });

  it("G-D20: the find's requester budget is neither checked nor spent", async () => {
    // The organiser has used up the find's requester budget: a group move
    // still runs, and adds nothing to it.
    const E = withVars({ MEETING_FIND_REQUESTER_HOURLY_CALLS: "1" });
    await seedAudit(3, { subject: AMY, actor: ORG, action: MEETING_FIND_ATTENDEE_READ });
    const r = await placeGroupMove(E, input({ run: startGroupMoveRun(E, NOW_MS) }), harness().deps);
    expect(r.outcome).toBe("hold");
    const rows = await audit();
    expect(rows.filter((row) => row.action === MEETING_FIND_ATTENDEE_READ)).toHaveLength(3);
    expect(rows.filter((row) => row.action === GROUP_MOVE_ATTENDEE_READ && row.actor === ORG)).toHaveLength(2);
  });

  it("the attendee call limit sums find and group-move reads: over it the person is read with guests frozen", async () => {
    const E = withVars({ GROUP_MOVE_ATTENDEE_HOURLY_CALLS: "2" });
    await seedAudit(1, { subject: VIC, actor: "someone@org", action: MEETING_FIND_ATTENDEE_READ });
    await seedAudit(1, { subject: VIC, actor: "other@org", action: GROUP_MOVE_ATTENDEE_READ });
    const h = harness();
    await placeGroupMove(E, input({ run: startGroupMoveRun(E, NOW_MS) }), h.deps);
    expect(h.reads).toEqual([{ subject: VIC, opts: { skipGuestFreeBusy: true } }]);
    expect(h.placed[0]!.req.participants[1]).toMatchObject({ email: VIC, limited: true });
  });
});

describe("placeGroupMove: the weeks cache (one read per attendee per resolve)", () => {
  const both = () => ({
    attendees: [VIC, AMY],
    required: [],
    freeBusy: fb({ [VIC]: [COPY_BUSY], [AMY]: [COPY_BUSY] }),
  });

  it("a second placement of the same resolve reads no attendee already read, and audits no read again", async () => {
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness();
    const first = await placeGroupMove(BASE, input({ run }), h.deps);
    const second = await placeGroupMove(BASE, input({ run }), h.deps);
    expect(second).toEqual(first);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC]);
    expect(h.calendarFor).toHaveBeenCalledTimes(1);
    expect((await audit()).map((row) => row.action)).toEqual(["group_move", "group_move_attendee_read", "group_move_attendee_read", "group_move"]);
    // The second placement was handed the very weeks the first read.
    expect(h.placed[1]!.req.prepared!.get(VIC)).toBe(h.placed[0]!.result.prepared.get(VIC));
  });

  it("only an attendee new to the resolve is read", async () => {
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness({ [VIC]: copyOf(), [AMY]: copyOf() });
    await placeGroupMove(BASE, input({ run }), h.deps);
    await placeGroupMove(BASE, input({ run, ...both() }), h.deps);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC, AMY]);
  });

  it("another resolve (another run) reads again", async () => {
    const h = harness();
    await placeGroupMove(BASE, input(), h.deps);
    await placeGroupMove(BASE, input(), h.deps);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC, VIC]);
  });

  it("weeks are valid only for the window they were read for", async () => {
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness();
    await placeGroupMove(BASE, input({ run }), h.deps);
    await placeGroupMove(BASE, input({ run, window: { start: WED.start, end: at("2026-05-20T16:00:00") } }), h.deps);
    await placeGroupMove(BASE, input({ run }), h.deps);
    expect(h.reads.map((x) => x.subject)).toEqual([VIC, VIC]);
  });

  it("the organiser's week always comes from the caller, never from the cache", async () => {
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness();
    const a = promoted();
    const b = promoted();
    await placeGroupMove(BASE, input({ run, organiserWeek: a }), h.deps);
    await placeGroupMove(BASE, input({ run, organiserWeek: b }), h.deps);
    expect(h.placed[1]!.req.prepared!.get(ORG)![0]).toBe(b);
    expect([...run.weeks.keys()].some((k) => k.includes(ORG))).toBe(false);
  });

  it("weeks read with guests frozen (a limited person) are not reused once the person is no longer limited", async () => {
    const E = withVars({ GROUP_MOVE_ATTENDEE_HOURLY_CALLS: "2" });
    const run = startGroupMoveRun(E, NOW_MS);
    await seedAudit(2, { subject: VIC, actor: "other@org", action: GROUP_MOVE_ATTENDEE_READ });
    const h = harness();
    await placeGroupMove(E, input({ run }), h.deps);
    // Their rows age out of the hour (here: are removed) between placements.
    await env.DB.prepare("DELETE FROM audit_log WHERE subject = ?").bind(VIC).run();
    await placeGroupMove(E, input({ run }), h.deps);
    expect(h.reads).toEqual([
      { subject: VIC, opts: { skipGuestFreeBusy: true } },
      { subject: VIC, opts: { skipGuestFreeBusy: false } },
    ]);
  });

  it("unfrozen weeks serve a person who has since become limited: no read on a credential over its limit", async () => {
    const E = withVars({ GROUP_MOVE_ATTENDEE_HOURLY_CALLS: "2" });
    const run = startGroupMoveRun(E, NOW_MS);
    const h = harness();
    // The first placement's own two reads take Victor to the limit.
    await placeGroupMove(E, input({ run }), h.deps);
    await placeGroupMove(E, input({ run }), h.deps);
    expect(h.reads).toEqual([{ subject: VIC, opts: { skipGuestFreeBusy: false } }]);
    expect(h.placed[1]!.req.participants[1]).toMatchObject({ email: VIC, limited: true });
  });

  it("a degraded attendee has no cached weeks and is tried again next time", async () => {
    logLines();
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness();
    h.calendarFor.mockImplementationOnce(async () => { throw new IdentityCredentialMissingError(); });
    const first = await placeGroupMove(BASE, input({ run }), h.deps);
    expect(first.stats).toMatchObject({ optical: 0 });
    const second = await placeGroupMove(BASE, input({ run }), h.deps);
    expect(second.stats).toMatchObject({ optical: 1 });
    expect(h.reads.map((x) => x.subject)).toEqual([VIC]);
  });

  it("a placement that fails keeps the cache as it was", async () => {
    logLines();
    const run = startGroupMoveRun(BASE, NOW_MS);
    const h = harness();
    await placeGroupMove(BASE, input({ run }), h.deps);
    const before = [...run.weeks.entries()];
    await placeGroupMove(BASE, input({ run }), { ...h.deps, place: async () => { throw new Error("bug"); } });
    expect([...run.weeks.entries()]).toEqual(before);
  });
});

const SOURCES = import.meta.glob("../../src/group-moves/place.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("placeGroupMove: guards", () => {
  it("in-process leaves only: with the find's fan-out on and the RPC binding bound, the binding is never touched", async () => {
    const touched: string[] = [];
    const ENGINE_RPC = new Proxy({}, {
      get(_t, k) {
        touched.push(String(k));
        return () => { throw new Error("rpc"); };
      },
    });
    const E = withVars({ MEETING_FIND_ENABLED: "true", MEETING_FIND_FANOUT: "true", SOLVER_ENGINE_FANOUT: "true", ENGINE_RPC });
    const h = harness({ [VIC]: copyOf(), [AMY]: copyOf() });
    const r = await placeGroupMove(E, input({
      run: startGroupMoveRun(E, NOW_MS),
      attendees: [VIC, AMY],
      required: [],
      freeBusy: fb({ [VIC]: [COPY_BUSY], [AMY]: [COPY_BUSY] }),
    }), h.deps);
    expect(touched).toEqual([]);
    expect(r.stats).toMatchObject({ optical: 2, certified: true });
    for (const a of h.placed[0]!.result.options[0]!.attendees) expect(a).toMatchObject({ kind: "optical", source: "exact" });
  });

  it("the module imports no RPC leaf runner and resolves no credential route (in-process only, SR-51)", () => {
    const src = Object.values(SOURCES)[0]!;
    expect(src).toContain("inProcessLeafRunner");
    for (const banned of [
      "leaf-rpc", "rpcLeaf", "leafRunnerFor", "ENGINE_RPC",
      "credential-route", "resolveCredentialRoute", "calendarProviderForRoute", "index-providers", "defaultCalendarProvider", "defaultProviders",
    ]) {
      expect(src, banned).not.toContain(banned);
    }
  });

  it("the resolve's calendar is never called when the prepare's free/busy is supplied", async () => {
    // input()'s calendar throws on any property access.
    const r = await placeGroupMove(BASE, input(), harness().deps);
    expect(r.outcome).toBe("hold");
  });

  it("the prepare's free/busy may be a read-only map", async () => {
    const freeBusy: ReadonlyMap<string, FreeBusyResult> = fb({ [VIC]: [COPY_BUSY] });
    const r = await placeGroupMove(BASE, input({ freeBusy }), harness().deps);
    expect(r.outcome).toBe("hold");
  });

  it("the caller's inputs are not mutated", async () => {
    const attendees = [VIC, GUEST];
    const required = [GUEST];
    const freeBusy = fb({ [VIC]: [COPY_BUSY], [GUEST]: [] });
    const week = promoted();
    const tasksBefore = week.problem.tasks;
    await placeGroupMove(BASE, input({ attendees, required, freeBusy, organiserWeek: week }), harness().deps);
    expect(attendees).toEqual([VIC, GUEST]);
    expect(required).toEqual([GUEST]);
    expect([...freeBusy.keys()]).toEqual([VIC, GUEST]);
    expect(week.problem.tasks).toBe(tasksBefore);
  });
});

describe("placeGroupMove: the log line", () => {
  const KEYS = ["msg", "kind", "subject_kind", "outcome", "reason", "attendees", "optical", "waves", "certified", "reused", "wall_ms", "trigger"];

  it("one `group_move` line per candidate, the plan's fields in order, equal to the returned stats", async () => {
    const lines = logLines();
    const h = harness();
    const hold = await placeGroupMove(BASE, input({ trigger: "api" }), h.deps);
    const move = await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced", found: true }), organiserWeek: frozen([BOSS()]) }), h.deps);
    const fallback = await placeGroupMove(BASE, input({ run: startGroupMoveRun(BASE, NOW_MS - 60_000) }), h.deps);
    const got = summaries(lines);
    expect(got).toHaveLength(3);
    for (const line of got) expect(Object.keys(line)).toEqual(KEYS);
    expect(got).toEqual([hold, move, fallback].map((r) => ({ msg: "group_move", ...r.stats })));
    expect(got.map((l) => [l.kind, l.subject_kind, l.outcome, l.reason, l.trigger])).toEqual([
      ["fit", "ordinary", "hold", "stay_wins", "api"],
      ["displaced", "found", "move", null, "webhook"],
      ["fit", "ordinary", "fallback", "wall_budget", "webhook"],
    ]);
  });

  it("wall_ms is the placement's own wall", async () => {
    let t = NOW_MS;
    const h = harness();
    const r = await placeGroupMove(BASE, input(), {
      ...h.deps,
      now: () => t,
      place: async (e, req, d) => {
        t += 250;
        return placeMeeting(e, req, d);
      },
    });
    expect(r.stats.wall_ms).toBe(250);
  });

  it("logGroupMove writes the same line for the resolve's own cases (a reused memo)", () => {
    const lines = logLines();
    const stats: GroupMoveStats = {
      kind: "fit", subject_kind: "ordinary", outcome: "hold", reason: "stay_wins",
      attendees: 5, optical: 5, waves: 0, certified: true, reused: true, wall_ms: 0, trigger: "webhook",
    };
    logGroupMove(stats);
    expect(summaries(lines)).toEqual([{ msg: "group_move", ...stats }]);
  });

  it("no address and no title in any log line or audit row, on every path", async () => {
    const lines = logLines();
    const h = harness({ [VIC]: copyOf([onlyAt("v-only", "2026-05-20T13:00:00", "2026-05-20T13:30:00")]) });
    const mixed = { attendees: [VIC, AMY, GUEST], required: [GUEST], freeBusy: fb({ [VIC]: [COPY_BUSY], [GUEST]: [] }) };
    await placeGroupMove(BASE, input({ organiser: { subject: ORG, actor: ASST }, ...mixed }), h.deps);
    await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced" }), organiserWeek: promoted([BOSS()]), ...mixed }), h.deps);
    await placeGroupMove(BASE, input({ candidate: cand({ kind: "displaced", found: true }), organiserWeek: frozen([BOSS()]), ...mixed }), h.deps);
    h.probeCredential.mockImplementationOnce(async () => { throw new IdentityCredentialMissingError(); });
    await placeGroupMove(BASE, input(mixed), h.deps);
    await placeGroupMove(BASE, input({ attendees: [VIC, GUEST], required: [GUEST], freeBusy: fb({ [VIC]: [COPY_BUSY] }) }), h.deps);
    await placeGroupMove(failingCountEnv(BASE), input(mixed), h.deps);
    const all = lines.join("\n");
    expect(summaries(lines)).toHaveLength(6);
    for (const secret of [ORG, VIC, AMY, ASST, GUEST, "uid-m", "m-fred", ...TITLES]) expect(all, secret).not.toContain(secret);
    // Audit rows name people only in subject and actor, and only the
    // organiser, the actor and the attendees whose credentials were read.
    const rows = await audit();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.table_name).toBeNull();
      expect([ORG, VIC]).toContain(row.subject);
      expect([ORG, ASST]).toContain(row.actor);
      expect(["group_move", "group_move_attendee_read"]).toContain(row.action);
    }
  });
});
