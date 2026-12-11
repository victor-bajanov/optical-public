import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import type { Fetcher } from "@cloudflare/workers-types";
import { runResolve } from "../../src/planning/resolve-internal";
import type { ResolveResult } from "../../src/planning/resolve-internal";
import { toLocalNaive } from "../../src/planning/datetime";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { OPTICAL_FIND_KEY } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { GroupMoveDeps } from "../../src/group-moves/place";
import { participantTag } from "../../src/group-moves/memo";
import { fingerprint } from "../../src/group-moves/candidates";
import { occurrenceKey } from "../../src/planning/prepare-problem";
import { claimClashNotices } from "../../src/group-moves/clash-notice";
import { placeMeeting, type PlacementRequest, type PlacementResult, type PricedSlot } from "../../src/meeting-placement/place";
import { ZERO_COMPONENTS } from "../../src/meeting-placement/price";
import { external, preparedOf, problem, TZ as FIXTURE_TZ, WEEK1 } from "../meeting-placement/placement-fixtures";
import type { Env } from "../../src/env";

// Group-cost moves, card G8 (internal design notes,
// Architecture, G-D2, G-D4 to G-D8, G-D13 to G-D16, G-D18, G-D22, "The memo",
// "Failure and degrade"): the two-solve orchestration in runResolve. The
// solver is a scripted container stub (the suite pins SOLVER_ENGINE to
// "container"), the placement core is a stub behind placeGroupMove's `place`
// seam, and everything else is real: the prepare, placeGroupMove's gates and
// audit rows, D1.

const OWNER = "primary";
const ASST = "asst@org.test";
const FRED = "fred@org.test"; // Optical
const EXT = "ext@else.test"; // not Optical
const NOW = "2026-05-18T00:00:00.000Z";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };

const MIN = 60_000;
const plus = (iso: string, minutes: number): string => new Date(Date.parse(iso) + minutes * MIN).toISOString();

/** The meeting's live slot: Wed 13:00 to 13:30 Sydney. */
const LIVE = "2026-05-20T03:00:00.000Z";
/** Where the organiser's own solve wants it: Thu 11:00 Sydney. */
const X = "2026-05-21T01:00:00.000Z";
/** Where the group wants it: Thu 13:00 Sydney. */
const Y = "2026-05-21T03:00:00.000Z";
const B_LIVE = "2026-05-20T05:00:00.000Z";

type Att = { email: string; responseStatus?: string };

function meeting(id: string, start: string, attendees: Att[] = [{ email: FRED, responseStatus: "accepted" }], extra: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id,
    summary: `Meeting ${id}`,
    start,
    end: plus(start, 30),
    iCalUID: `uid-${id}`,
    organizer: { email: OWNER, self: true },
    attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }, ...attendees],
    extendedProperties: {},
    ...extra,
  } as CalendarEvent;
}

const found = (id: string, start: string, extra: Partial<CalendarEvent> = {}): CalendarEvent =>
  meeting(id, start, undefined, { extendedProperties: { private: { [OPTICAL_FIND_KEY]: `find-${id}` } }, ...extra });

/** Someone else's invite the organiser accepted: hard busy. */
function blocker(id: string, start: string, minutes = 60): CalendarEvent {
  return {
    id,
    summary: `Blocker ${id}`,
    start,
    end: plus(start, minutes),
    organizer: { email: "boss@else.test" },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: "boss@else.test", responseStatus: "accepted" },
    ],
    extendedProperties: {},
  } as CalendarEvent;
}

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

async function seedOptical(subject: string): Promise<void> {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env,
    subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
    "google",
    `ps-${subject}`,
    subject,
  );
}

async function seedD1(): Promise<void> {
  for (const t of [
    "users",
    "identity_tokens",
    "delegations",
    "calendar_sync",
    "tasks",
    "task_templates",
    "chunk_completions",
    "proposed_plans",
    "config_weights",
    "config_contexts",
    "config_business_hours",
    "config_meeting_policy",
    "solver_calls",
    "audit_log",
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
  await env.DB.prepare("INSERT INTO config_business_hours (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" }))
    .run();
  await seedOptical(OWNER);
  await seedOptical(FRED);
  await seedOptical(ASST);
}

const MEETINGS_ON = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEMBERSHIP_ALLOWLIST: "",
  DELEGATION_ENABLED: "false",
  GROUP_COST_MOVES_ENABLED: "false",
};
const GROUP_ON = { ...MEETINGS_ON, GROUP_COST_MOVES_ENABLED: "true" };

// ---------------------------------------------------------------------------
// The scripted solver.
// ---------------------------------------------------------------------------

interface WireTask {
  id: string;
  title: string;
  context: string;
  earliest_start: string;
  chunks: { chunk_id: string; duration_minutes: number }[];
  previous_placement: { chunk_id: string; start: string }[];
  availability_windows?: { start: string; end: string }[];
}
interface WireProblem {
  window: { start: string; end: string; tz: string };
  tasks: WireTask[];
  external_pinned: { id: string; start: string; end: string }[];
}

const addLocal = (local: string, minutes: number): string =>
  new Date(Date.parse(`${local}Z`) + minutes * MIN).toISOString().slice(0, 19);

/** A fixed value, or one per call (1-based). */
type PerCall<T> = T | ((call: number) => T | undefined);
const forCall = <T extends object>(v: PerCall<T> | undefined, call: number): T | undefined =>
  typeof v === "function" ? v(call) : v;

interface SolverScript {
  /** Where the solve wants a task, by title (ISO-Z). Honoured only inside
   *  the task's availability mask, as a real solve would. "drop" leaves the
   *  task unscheduled. */
  moves?: PerCall<Record<string, string>>;
  /** Places a task there whatever its mask says (a misbehaving solve). */
  force?: PerCall<Record<string, string>>;
  /** A whole response for the nth call (1-based), instead of solving. */
  respond?: (call: number, problem: WireProblem) => Response | undefined;
}

function solver(script: SolverScript = {}) {
  const problems: WireProblem[] = [];
  const fetcher = {
    fetch: async (_url: string, init: RequestInit) => {
      const problem = JSON.parse(init.body as string) as WireProblem;
      problems.push(problem);
      const custom = script.respond?.(problems.length, problem);
      if (custom) return custom;
      const tz = problem.window.tz;
      const moves = forCall(script.moves, problems.length);
      const force = forCall(script.force, problems.length);
      const schedule = problem.tasks.flatMap((t) => {
        const c = t.chunks[0];
        if (!c) return [];
        const windows = t.availability_windows ?? [];
        const fits = (s: string): boolean =>
          windows.length === 0 || windows.some((w) => w.start <= s && addLocal(s, c.duration_minutes) <= w.end);
        const forced = force?.[t.title];
        const move = moves?.[t.title];
        if (move === "drop") return [];
        const want = move === undefined ? undefined : toLocalNaive(move, tz);
        const prev = t.previous_placement[0]?.start;
        const start = forced !== undefined
          ? toLocalNaive(forced, tz)
          : want !== undefined && fits(want)
            ? want
            : prev !== undefined && fits(prev)
              ? prev
              : windows[0]?.start;
        if (start === undefined) return [];
        return [{ task_id: t.id, chunk_id: c.chunk_id, start, duration_minutes: c.duration_minutes, context: t.context }];
      });
      return new Response(
        JSON.stringify({
          schedule,
          dropped: [],
          objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } },
          diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  } as unknown as Fetcher;
  return { problems, fetcher };
}

const unsat = (): Response =>
  new Response(JSON.stringify({ unsat_core: [{ type: "window", task_id: null, value: null, ref: null }] }), {
    status: 422,
    headers: { "content-type": "application/json" },
  });

/** The wire task titled `title` in `problem`. */
const wire = (problem: WireProblem | undefined, title: string): WireTask | undefined => problem?.tasks.find((t) => t.title === title);

/** The one-window mask a constrained meeting carries, for a 30-minute meeting. */
const oneWindow = (problem: WireProblem, start: string) => [
  { start: toLocalNaive(start, problem.window.tz), end: toLocalNaive(plus(start, 30), problem.window.tz) },
];

// ---------------------------------------------------------------------------
// The placement core's stand-in.
// ---------------------------------------------------------------------------

/** One priced option the organiser was priced exactly for. Smaller `total` wins. */
function slot(start: string, total = 0): PricedSlot {
  return {
    start,
    end: plus(start, 30),
    drops: 0,
    total,
    attendees: [{
      email: OWNER, kind: "optical", role: "requester", certified: true, limited: false, source: "exact",
      fit: 0, churn: 0, drop: 0, delta: { ...ZERO_COMPONENTS }, moved: 0, dropped: 0, normalised: 0, drops: 0,
    }],
  } as PricedSlot;
}

function core(options: (req: PlacementRequest) => PricedSlot[] = () => []) {
  const reqs: PlacementRequest[] = [];
  const calendarFor = vi.fn(async (): Promise<never> => {
    throw new Error("no attendee route in this test");
  });
  const prepareWeeks = vi.fn(async (): Promise<never> => {
    throw new Error("no attendee week in this test");
  });
  const place = vi.fn(async (_e: Env, req: PlacementRequest): Promise<PlacementResult> => {
    reqs.push(req);
    return { options: options(req), certified: true, limited: [], degraded: [], waves: 1, shared: 0, prepared: new Map() };
  });
  const deps: GroupMoveDeps = {
    probeCredential: async () => {},
    calendarFor: calendarFor as never,
    prepareWeeks: prepareWeeks as never,
    place,
  };
  return { reqs, deps, place, calendarFor, prepareWeeks };
}

/** The subject of the nth placement, as the core saw it. */
const uidOf = (req: PlacementRequest): string => (req.subject.kind === "existing" ? req.subject.iCalUID : "");

// ---------------------------------------------------------------------------
// Running a resolve, and reading what it left behind.
// ---------------------------------------------------------------------------

interface Run {
  envExtra?: Record<string, unknown>;
  solver?: ReturnType<typeof solver>;
  core?: ReturnType<typeof core>;
  freeBusy?: Record<string, FreeBusyResult>;
  actor?: string;
  trigger?: "api" | "webhook" | "cron";
}

async function resolve(events: CalendarEvent[], run: Run = {}) {
  const s = run.solver ?? solver();
  const k = run.core ?? core();
  const cal = new MockCalendarProvider({ events, freeBusy: run.freeBusy ?? { [FRED]: { busy: [] }, [EXT]: { busy: [] } } });
  const freeBusyReads = vi.spyOn(cal, "queryFreeBusy");
  const result = await runResolve({
    env: { ...env, ...GROUP_ON, ...(run.envExtra ?? {}), SOLVER: s.fetcher } as Env,
    calendar: cal,
    ...WINDOW,
    accountEmail: OWNER,
    trigger: run.trigger ?? "webhook",
    ...(run.actor !== undefined ? { actor: run.actor } : {}),
    groupMoveDeps: k.deps,
  });
  return { result, solver: s, core: k, cal, freeBusyReads };
}

type Ok = Extract<ResolveResult, { kind: "ok" }>;
function ok(result: ResolveResult): Ok {
  if (result.kind !== "ok") throw new Error(`expected an ok resolve, got ${result.kind}`);
  return result;
}

async function taskIdOf(eventId: string): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT id FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?",
  )
    .bind(OWNER, eventId)
    .first<{ id: string }>();
  if (!row) throw new Error(`no task for ${eventId}`);
  return row.id;
}

async function bodyKey<T>(eventId: string, key: string): Promise<T | null> {
  const row = await env.DB.prepare(
    `SELECT json_extract(body, '$.${key}') AS v FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?`,
  )
    .bind(OWNER, eventId)
    .first<{ v: string | null }>();
  return row?.v ? (JSON.parse(row.v) as T) : null;
}

interface Memo {
  at: string; kind: string; from: string; to: string; fingerprint: string;
  certified: boolean; attendees: number; optical: number;
  recheck?: { p: string; busy: [string, string][] }[];
  committed_at?: string;
  warned_fingerprint?: string;
}
const memoOf = (eventId: string) => bodyKey<Memo>(eventId, "group_placement");

/** Where the plan puts the meeting of `eventId`, or undefined. */
async function plannedStart(result: Ok, eventId: string): Promise<string | undefined> {
  const id = await taskIdOf(eventId);
  return result.body.schedule.find((e) => e.task_id === id)?.start;
}

interface AuditRow { subject: string | null; actor: string | null; action: string; source: string }
const audit = async (): Promise<AuditRow[]> =>
  (await env.DB.prepare("SELECT subject, actor, action, source FROM audit_log ORDER BY rowid").all<AuditRow>()).results;

const solverCalls = async (): Promise<{ id: string; trigger: string }[]> =>
  (await env.DB.prepare("SELECT id, trigger FROM solver_calls ORDER BY rowid").all<{ id: string; trigger: string }>()).results;

function logLines(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    });
  }
  return lines;
}

/** The JSON log lines whose msg is `msg`. */
function logged(lines: string[], msg: string): Record<string, unknown>[] {
  return lines.flatMap((l) => {
    try {
      const o = JSON.parse(l) as Record<string, unknown>;
      return o.msg === msg ? [o] : [];
    } catch {
      return [];
    }
  });
}

describe("runResolve: group-cost moves (G8)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    await seedD1();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("no candidate", () => {
    it("solve 1 moves no group-eligible meeting: one solve, no placement, no audit row, no extra read, no memo", async () => {
      const r = await resolve([meeting("a", LIVE)]);
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await audit()).toEqual([]);
      expect(r.freeBusyReads).toHaveBeenCalledTimes(1); // the prepare's own
      expect(await solverCalls()).toHaveLength(1);
      expect(await memoOf("a")).toBeNull();
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(result).not.toHaveProperty("unresolvedClashes");
    });

    it("flag off: a meeting the solve moves is not priced, and the answer is solve 1's", async () => {
      const r = await resolve([meeting("a", LIVE)], { envExtra: MEETINGS_ON, solver: solver({ moves: { "Meeting a": X } }) });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await audit()).toEqual([]);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await memoOf("a")).toBeNull();
    });

    it("a meeting with no Optical attendee moves as today: one solve, never priced", async () => {
      const r = await resolve([meeting("a", LIVE, [{ email: EXT, responseStatus: "accepted" }])], {
        solver: solver({ moves: { "Meeting a": X } }),
      });
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
    });
  });

  // G22: the owned-meetings sync stores meeting_attendees only with
  // GROUP_COST_MOVES_ENABLED; flag off it writes what main writes.
  describe("meeting_attendees rides the flag (G22)", () => {
    const updatedAt = async (eventId: string): Promise<string> =>
      (await env.DB.prepare("SELECT updated_at FROM tasks WHERE id = ?").bind(await taskIdOf(eventId)).first<{ updated_at: string }>())!.updated_at;

    it("flag off: a new meeting row has none, and a second resolve rewrites nothing", async () => {
      await resolve([meeting("a", LIVE)], { envExtra: MEETINGS_ON });
      expect(await bodyKey("a", "meeting_attendees")).toBeNull();
      const first = await updatedAt("a");
      vi.setSystemTime(new Date(plus(NOW, 5)));
      await resolve([meeting("a", LIVE)], { envExtra: MEETINGS_ON });
      expect(await updatedAt("a")).toBe(first);
      expect(await bodyKey("a", "meeting_attendees")).toBeNull();
    });

    it("flag on: a new meeting row stores them, and a row imported with the flag off is backfilled", async () => {
      await resolve([meeting("a", LIVE)]);
      expect(await bodyKey("a", "meeting_attendees")).toEqual([FRED]);
      await resolve([meeting("b", B_LIVE)], { envExtra: MEETINGS_ON });
      expect(await bodyKey("b", "meeting_attendees")).toBeNull();
      vi.setSystemTime(new Date(plus(NOW, 5)));
      await resolve([meeting("b", B_LIVE)]);
      expect(await bodyKey("b", "meeting_attendees")).toEqual([FRED]);
    });
  });

  describe("a fit move (G-D4)", () => {
    it("the group refuses it: the meeting is held at its slot, the plan leaves it there, and the hold is remembered", async () => {
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(LIVE), slot(X, 1)]),
      });
      const result = ok(r.result);
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(r.core.reqs[0]!.subject).toMatchObject({ kind: "existing", iCalUID: "uid-a", currentStart: LIVE, stayPut: true });
      expect(r.solver.problems).toHaveLength(2);
      expect(wire(r.solver.problems[1], "Meeting a")!.availability_windows).toEqual(oneWindow(r.solver.problems[1]!, LIVE));
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(await audit()).toEqual([{ subject: OWNER, actor: OWNER, action: "group_move", source: "webhook" }]);
      const memo = await memoOf("a");
      expect(memo).toMatchObject({ at: NOW, kind: "fit", from: LIVE, to: LIVE, certified: true, attendees: 1, optical: 1 });
      expect(memo!.fingerprint).toMatch(/^[0-9a-f]{16,}$/);
      expect(memo).not.toHaveProperty("recheck");
      expect(memo).not.toHaveProperty("committed_at");
    });

    it("the group accepts it at a slot different from solve 1's: the plan moves it there, with two solver_calls rows", async () => {
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(Y), slot(LIVE, 1), slot(X, 2)]),
        freeBusy: { [FRED]: { busy: [{ start: plus(Y, 10), end: plus(Y, 90) }, { start: plus(Y, 20), end: plus(Y, 25) }] } },
        trigger: "cron",
      });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(2);
      const p2 = r.solver.problems[1]!;
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(oneWindow(p2, Y));
      expect(await plannedStart(result, "a")).toBe(Y);
      // The diff baseline is still the live slot, so the plan shows a move.
      const id = await taskIdOf("a");
      expect(result.priorEvents.find((e) => e.task_id === id)).toMatchObject({ start: LIVE, end: plus(LIVE, 30) });
      expect(result.meetingTaskIds).toContain(id);

      const calls = await solverCalls();
      expect(calls).toHaveLength(2);
      expect(new Set(calls.map((c) => c.id)).size).toBe(2);
      expect(calls.map((c) => c.trigger)).toEqual(["cron", "cron"]);

      // The memo names the move and carries commit's re-check snapshot: the
      // constraining attendee's busy over the new slot, clipped and merged,
      // keyed by a tag and never the address.
      const memo = await memoOf("a");
      expect(memo).toMatchObject({ at: NOW, kind: "fit", from: LIVE, to: Y, certified: true, attendees: 1, optical: 1 });
      expect(memo!.recheck).toEqual([{ p: await participantTag(env, FRED), busy: [[plus(Y, 10), plus(Y, 30)]] }]);
      expect(JSON.stringify(memo)).not.toContain(FRED);
      expect(memo).not.toHaveProperty("committed_at");
    });

    it("the group agrees with solve 1's slot: solve 1 already is the answer, so there is no second solve, and the move is remembered", async () => {
      const r = await resolve([meeting("a", LIVE), meeting("b", B_LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(X), slot(LIVE, 1)]),
      });
      const result = ok(r.result);
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(r.solver.problems).toHaveLength(1);
      expect(await solverCalls()).toHaveLength(1);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
      expect(await memoOf("a")).toMatchObject({ kind: "fit", from: LIVE, to: X, recheck: [{ busy: [] }] });
    });

    it("a move's snapshot covers every constraining attendee, a free one as an empty list", async () => {
      const both = [{ email: FRED, responseStatus: "accepted" }, { email: EXT, responseStatus: "accepted" }];
      const r = await resolve([meeting("a", LIVE, both)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(Y)]),
      });
      ok(r.result);
      expect((await memoOf("a"))!.recheck).toEqual([
        { p: await participantTag(env, FRED), busy: [] },
        { p: await participantTag(env, EXT), busy: [] },
      ]);
    });

    it("a fit candidate that can't be priced is held for this resolve, with no memo (G-D7)", async () => {
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        envExtra: { GROUP_MOVE_HOURLY_LIMIT: "0" },
      });
      const result = ok(r.result);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(r.solver.problems).toHaveLength(2);
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(await memoOf("a")).toBeNull();
      expect(await audit()).toEqual([]);
      expect(result.body.warnings ?? []).toEqual([]);
    });

    it("a core that throws never fails the resolve: the meeting is held", async () => {
      const k = core();
      k.place.mockRejectedValue(new Error(`boom for ${FRED}`));
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: k });
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(await memoOf("a")).toBeNull();
    });
  });

  describe("held meetings (G-D2)", () => {
    it("a meeting solve 1 left alone can't move in solve 2, and the candidate is priced against the week with it held", async () => {
      const k = core(() => [slot(Y)]);
      const r = await resolve([meeting("a", LIVE), meeting("b", B_LIVE)], {
        // Solve 1 moves a only; the second solve is tempted to move b too.
        solver: solver({ moves: (call): Record<string, string> => (call === 1 ? { "Meeting a": X } : { "Meeting a": X, "Meeting b": X }) }),
        core: k,
      });
      const result = ok(r.result);
      expect(k.reqs.map(uidOf)).toEqual(["uid-a"]);
      // The organiser's week the core priced a against holds b at its slot.
      const week = k.reqs[0]!.prepared!.get(OWNER)![0]!;
      const bInWeek = week.problem.tasks.find((t) => t.title === "Meeting b")!;
      expect(bInWeek.availability_windows).toEqual(oneWindow(week.problem as unknown as WireProblem, B_LIVE));
      const p2 = r.solver.problems[1]!;
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(oneWindow(p2, Y));
      expect(wire(p2, "Meeting b")!.availability_windows).toEqual(oneWindow(p2, B_LIVE));
      expect(await plannedStart(result, "a")).toBe(Y);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
    });

    it("a later candidate is priced against the week with the earlier winner in place", async () => {
      const k = core((req) => [slot(uidOf(req) === "uid-a" ? Y : plus(Y, 60))]);
      const r = await resolve([meeting("a", LIVE), meeting("b", B_LIVE)], {
        solver: solver({ moves: { "Meeting a": X, "Meeting b": plus(X, 60) } }),
        core: k,
      });
      const result = ok(r.result);
      expect(k.reqs.map(uidOf)).toEqual(["uid-a", "uid-b"]);
      const weekA = k.reqs[0]!.prepared!.get(OWNER)![0]!;
      expect(weekA.problem.tasks.find((t) => t.title === "Meeting b")!.availability_windows).toEqual(
        oneWindow(weekA.problem as unknown as WireProblem, B_LIVE),
      );
      const weekB = k.reqs[1]!.prepared!.get(OWNER)![0]!;
      expect(weekB.problem.tasks.find((t) => t.title === "Meeting a")!.availability_windows).toEqual(
        oneWindow(weekB.problem as unknown as WireProblem, Y),
      );
      // The holds are named on the week, so the core freezes a shared meeting
      // where P2 holds it (S10), never by guessing from its mask: the earlier
      // winner at its slot, a held meeting at its live one, the candidate itself not at all.
      const [idA, idB] = [await taskIdOf("a"), await taskIdOf("b")];
      expect(weekA.heldSlots).toEqual(new Map([[idB, B_LIVE]]));
      expect(weekB.heldSlots).toEqual(new Map([[idA, Y]]));
      expect(await plannedStart(result, "a")).toBe(Y);
      expect(await plannedStart(result, "b")).toBe(plus(Y, 60));
    });

    it("a meeting with no Optical attendee keeps its full mask in solve 2", async () => {
      const r = await resolve([meeting("a", LIVE), meeting("c", B_LIVE, [{ email: EXT, responseStatus: "accepted" }])], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(Y)]),
      });
      const [p1, p2] = r.solver.problems;
      expect(wire(p2, "Meeting c")!.availability_windows).toEqual(wire(p1, "Meeting c")!.availability_windows);
      expect(wire(p2, "Meeting c")!.availability_windows!.length).toBeGreaterThan(0);
    });
  });

  describe("a displaced ordinary meeting (G-D5, G-D7)", () => {
    const events = () => [meeting("a", LIVE), blocker("boss", LIVE)];

    it("moves to the group's slot, and staying is never offered", async () => {
      const r = await resolve(events(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y)]) });
      const result = ok(r.result);
      expect(r.core.reqs[0]!.subject).toMatchObject({ iCalUID: "uid-a", stayPut: false });
      const p2 = r.solver.problems[1]!;
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(oneWindow(p2, Y));
      expect(await plannedStart(result, "a")).toBe(Y);
      expect(await memoOf("a")).toMatchObject({ kind: "displaced", from: LIVE, to: Y });
      expect(result.body.warnings ?? []).toEqual([]);
    });

    it("with no common slot it takes today's organiser-only move in its own mask, and the plan warns of an unresolved clash", async () => {
      const r = await resolve(events(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => []) });
      const result = ok(r.result);
      // Its mask is unchanged, so there is nothing to solve again.
      expect(r.solver.problems).toHaveLength(1);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(result.body.warnings).toEqual(["Meeting a: unresolved_clash"]);
      expect(result.privateWarnings).toEqual([]);
      expect(result.unresolvedClashes).toEqual([{ taskId: await taskIdOf("a"), fingerprint: expect.stringMatching(/^[0-9a-f]{16,}$/) }]);
      // Remembered as a decision with no slot: displaced, to == from, no snapshot.
      const memo = await memoOf("a");
      expect(memo).toMatchObject({ at: NOW, kind: "displaced", from: LIVE, to: LIVE, fingerprint: result.unresolvedClashes![0]!.fingerprint });
      expect(memo).not.toHaveProperty("recheck");
    });

    it("on any other fallback it keeps its full mask while the other group-eligible meetings are held", async () => {
      // c is a fit candidate the hourly limit leaves unpriced: it is held,
      // which solve 1 did not do, so there is a second solve.
      const C_LIVE = "2026-05-19T03:00:00.000Z";
      const r = await resolve([...events(), meeting("b", B_LIVE), meeting("c", C_LIVE)], {
        solver: solver({ moves: { "Meeting a": X, "Meeting c": Y } }),
        envExtra: { GROUP_MOVE_HOURLY_LIMIT: "0" },
      });
      const result = ok(r.result);
      const [p1, p2] = r.solver.problems;
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(wire(p1, "Meeting a")!.availability_windows);
      expect(wire(p2, "Meeting b")!.availability_windows).toEqual(oneWindow(p2!, B_LIVE));
      expect(wire(p2, "Meeting c")!.availability_windows).toEqual(oneWindow(p2!, C_LIVE));
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "c")).toBe(C_LIVE);
      expect(result.body.warnings ?? []).toEqual([]);
    });

    it("on fallback with nothing else to hold, solve 1 is the answer", async () => {
      const r = await resolve([...events(), meeting("b", B_LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        envExtra: { GROUP_MOVE_HOURLY_LIMIT: "0" },
      });
      expect(r.solver.problems).toHaveLength(1);
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(await plannedStart(ok(r.result), "b")).toBe(B_LIVE);
    });
  });

  describe("G27 (CRB): a shortlist that was all infeasible, with grid starts never priced, is no clash", () => {
    /** The core found no option but left `untried` grid starts unpriced. */
    const shortlistOnly = () => {
      const k = core();
      k.place.mockImplementation(async (_e: Env, req: PlacementRequest) => {
        k.reqs.push(req);
        return { options: [], certified: true, limited: [], degraded: [], waves: 1, shared: 0, untried: 3, prepared: new Map() };
      });
      return k;
    };

    it("a displaced ordinary meeting takes today's organiser-only move: no warning, no clash to mail, no memo", async () => {
      const lines = logLines();
      const r = await resolve([meeting("a", LIVE), blocker("boss", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: shortlistOnly() });
      const result = ok(r.result);
      expect(logged(lines, "group_move")).toEqual([expect.objectContaining({ kind: "displaced", outcome: "fallback", reason: "shortlist_infeasible" })]);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(result.body.warnings ?? []).toEqual([]);
      expect(result.unresolvedClashes ?? []).toEqual([]);
      expect(await memoOf("a")).toBeNull();
    });

    it("a displaced found meeting stays frozen: no warning, no clash to mail, no memo", async () => {
      const r = await resolve([found("f", LIVE), blocker("boss", LIVE)], { core: shortlistOnly() });
      const result = ok(r.result);
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(result.body.warnings ?? []).toEqual([]);
      expect(result.privateWarnings ?? []).toEqual([]);
      expect(result.unresolvedClashes ?? []).toEqual([]);
      expect(await memoOf("f")).toBeNull();
    });
  });

  describe("a displaced found meeting (G-D5, G-D6, G-D15)", () => {
    const events = (extra: Partial<CalendarEvent> = {}) => [found("f", LIVE, extra), blocker("boss", LIVE)];
    const NOTICES = { FOUND_MEETING_MIN_NOTICE_MINUTES: "2880" };

    it("moves to the group's slot: promoted in solve 2 as a one-window task with its own notice floor, verdict still group_placed", async () => {
      const r = await resolve(events(), { core: core(() => [slot(Y)]), envExtra: NOTICES });
      const result = ok(r.result);
      const [p1, p2] = r.solver.problems;
      // Solve 1 sees it as a busy block, as today.
      expect(wire(p1, "Meeting f")).toBeUndefined();
      expect(p1!.external_pinned.some((e) => e.id === "f")).toBe(true);
      expect(r.core.reqs[0]!.subject).toMatchObject({ kind: "existing", iCalUID: "uid-f", currentStart: LIVE, stayPut: false });
      expect(r.core.reqs[0]!.minNoticeMinutes).toBe(2880);

      const task = wire(p2, "Meeting f")!;
      expect(task.availability_windows).toEqual(oneWindow(p2!, Y));
      expect(task.earliest_start).toBe(toLocalNaive(plus(NOW, 2880), p2!.window.tz));
      expect(task.previous_placement).toEqual([{ chunk_id: `${task.id}#0`, start: toLocalNaive(LIVE, p2!.window.tz) }]);
      expect(p2!.external_pinned.some((e) => e.id === "f")).toBe(false);

      const id = await taskIdOf("f");
      expect(await plannedStart(result, "f")).toBe(Y);
      expect(result.meetingTaskIds).toContain(id);
      expect(result.priorEvents.find((e) => e.task_id === id)).toMatchObject({ start: LIVE, end: plus(LIVE, 30) });
      expect(result.externalEvents.some((e) => e.id === "f")).toBe(false);
      // G-D15: a found meeting is never ok:true, even in a plan that moves it.
      expect(await bodyKey("f", "movable_verdict")).toMatchObject({ ok: false, reason: "group_placed" });
      expect(await memoOf("f")).toMatchObject({ kind: "displaced", from: LIVE, to: Y });
      expect(await audit()).toEqual([{ subject: OWNER, actor: OWNER, action: "group_move", source: "webhook" }]);
    });

    it("with no common slot it stays frozen and the plan warns of an unresolved clash", async () => {
      const lines = logLines();
      const r = await resolve(events({ private: true }), { core: core(() => []) });
      const result = ok(r.result);
      // The warning names the meeting; no log line does, nor any attendee.
      expect(logged(lines, "group_move")).toEqual([
        expect.objectContaining({ kind: "displaced", subject_kind: "found", outcome: "fallback", reason: "no_common_slot" }),
      ]);
      expect(lines.join("\n")).not.toContain("Meeting f");
      expect(lines.join("\n")).not.toContain(FRED);
      expect(r.solver.problems).toHaveLength(1);
      expect(result.body.schedule).toEqual([]);
      expect(result.body.warnings).toEqual(["Meeting f: unresolved_clash"]);
      // Decision 37: a warning naming a private meeting is redactable.
      expect(result.privateWarnings).toEqual(["Meeting f: unresolved_clash"]);
      expect(result.unresolvedClashes).toEqual([{ taskId: await taskIdOf("f"), fingerprint: expect.any(String) }]);
      expect(await bodyKey("f", "movable_verdict")).toMatchObject({ ok: false, reason: "group_placed" });
      const memo = await memoOf("f");
      expect(memo).toMatchObject({ at: NOW, kind: "displaced", from: LIVE, to: LIVE, fingerprint: result.unresolvedClashes![0]!.fingerprint });
      expect(memo).not.toHaveProperty("recheck");
    });

    it("an undisplaced found meeting is never priced", async () => {
      const r = await resolve([found("f", LIVE)]);
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
    });

    it("one inside its own notice is not moved", async () => {
      const r = await resolve(events(), { core: core(() => [slot(Y)]), envExtra: { FOUND_MEETING_MIN_NOTICE_MINUTES: "4320" } });
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
    });
  });

  describe("an unresolved clash is remembered, not priced again on every resolve (G-D16, G-D18)", () => {
    const foundEvents = () => [found("f", LIVE), blocker("boss", LIVE)];
    const ordinaryEvents = () => [meeting("a", LIVE), blocker("boss", LIVE)];

    it("found: a second resolve within the reuse window prices nothing, writes no audit row, and still warns", async () => {
      const first = ok((await resolve(foundEvents(), { core: core(() => []) })).result);
      const stamped = await memoOf("f");
      vi.setSystemTime(new Date(Date.parse(NOW) + 5 * MIN));
      const lines = logLines();
      const r = await resolve(foundEvents(), { core: core(() => [slot(Y)]) });
      const result = ok(r.result);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(r.solver.problems).toHaveLength(1);
      expect(await audit()).toHaveLength(1); // the first resolve's
      expect(r.freeBusyReads).toHaveBeenCalledTimes(1); // the prepare's own
      expect(result.body.schedule).toEqual([]);
      expect(result.body.warnings).toEqual(["Meeting f: unresolved_clash"]);
      expect(result.unresolvedClashes).toEqual(first.unresolvedClashes);
      expect(await memoOf("f")).toEqual(stamped);
      expect(logged(lines, "group_move")).toEqual([
        expect.objectContaining({ kind: "displaced", subject_kind: "found", outcome: "fallback", reason: "no_common_slot", reused: true }),
      ]);
    });

    it("ordinary: the second resolve takes the organiser-only move again without pricing, and still warns", async () => {
      const first = ok((await resolve(ordinaryEvents(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => []) })).result);
      const r = await resolve(ordinaryEvents(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y)]) });
      const result = ok(r.result);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(r.solver.problems).toHaveLength(1);
      expect(wire(r.solver.problems[0], "Meeting a")!.availability_windows!.length).toBeGreaterThan(1);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await audit()).toHaveLength(1);
      expect(result.body.warnings).toEqual(["Meeting a: unresolved_clash"]);
      expect(result.unresolvedClashes).toEqual(first.unresolvedClashes);
    });

    it("ordinary: when another meeting causes a second solve, the remembered clash keeps its full mask there and is not priced", async () => {
      const events = () => [...ordinaryEvents(), meeting("b", B_LIVE)];
      await resolve(events(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => []) });
      const r = await resolve(events(), {
        solver: solver({ moves: { "Meeting a": X, "Meeting b": plus(X, 60) } }),
        core: core(() => [slot(plus(Y, 60)), slot(B_LIVE, 1)]),
      });
      const result = ok(r.result);
      expect(r.core.reqs.map(uidOf)).toEqual(["uid-b"]);
      const [p1, p2] = r.solver.problems;
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(wire(p1, "Meeting a")!.availability_windows);
      expect(wire(p2, "Meeting b")!.availability_windows).toEqual(oneWindow(p2!, plus(Y, 60)));
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "b")).toBe(plus(Y, 60));
      expect(result.body.warnings).toEqual(["Meeting a: unresolved_clash"]);
      expect(result.unresolvedClashes).toHaveLength(1);
    });

    it("a rate-limited organiser still gets the warning for a remembered clash", async () => {
      await resolve(foundEvents(), { core: core(() => []) });
      // One placement in the last hour is the whole allowance now.
      const r = await resolve(foundEvents(), { core: core(() => [slot(Y)]), envExtra: { GROUP_MOVE_HOURLY_LIMIT: "1" } });
      const result = ok(r.result);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(result.body.warnings).toEqual(["Meeting f: unresolved_clash"]);
      expect(result.unresolvedClashes).toHaveLength(1);
      expect(await audit()).toHaveLength(1);
    });

    it("past the reuse window the clash is priced again", async () => {
      await resolve(foundEvents(), { core: core(() => []) });
      vi.setSystemTime(new Date(Date.parse(NOW) + 61 * MIN));
      const r = await resolve(foundEvents(), { core: core(() => [slot(Y)]) });
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(await plannedStart(ok(r.result), "f")).toBe(Y);
      expect(await memoOf("f")).toMatchObject({ kind: "displaced", from: LIVE, to: Y });
    });

    // G13: the notice is once per clash. A clash already mailed (its
    // warned_fingerprint claimed) is re-emitted by reuse, and by a re-pricing
    // past the window, with the same fingerprint, so it can't be claimed (and
    // mailed) again; the claim's write doesn't stop the memo being reused.
    it("a clash already mailed is not claimable again, whether reused or priced again", async () => {
      const first = ok((await resolve(foundEvents(), { core: core(() => []) })).result);
      expect(await claimClashNotices(env.DB, OWNER, first.unresolvedClashes!)).toHaveLength(1);
      vi.setSystemTime(new Date(Date.parse(NOW) + 5 * MIN));
      const reused = await resolve(foundEvents(), { core: core(() => [slot(Y)]) });
      expect(reused.core.place).not.toHaveBeenCalled();
      expect(ok(reused.result).unresolvedClashes).toEqual(first.unresolvedClashes);
      expect(await claimClashNotices(env.DB, OWNER, ok(reused.result).unresolvedClashes!)).toEqual([]);
      vi.setSystemTime(new Date(Date.parse(NOW) + 61 * MIN));
      const repriced = await resolve(foundEvents(), { core: core(() => []) });
      expect(repriced.core.place).toHaveBeenCalledTimes(1);
      expect(ok(repriced.result).unresolvedClashes).toEqual(first.unresolvedClashes);
      expect(await claimClashNotices(env.DB, OWNER, ok(repriced.result).unresolvedClashes!)).toEqual([]);
      expect((await memoOf("f"))?.warned_fingerprint).toBe(first.unresolvedClashes![0]!.fingerprint);
    });

    it("a clash whose blocker has gone is forgotten: the fingerprint no longer matches", async () => {
      await resolve(foundEvents(), { core: core(() => []) });
      const r = await resolve([found("f", LIVE)]);
      expect(ok(r.result).body.warnings ?? []).toEqual([]);
      expect(r.result).not.toHaveProperty("unresolvedClashes");
    });
  });

  describe("memo writes belong to the plan that survives (G-D17 under concurrent resolves)", () => {
    /** A D1 on which, the moment this resolve batches writes after its plan
     *  exists, a concurrent resolve's supersede has already deleted that plan. */
    function supersededDb(): D1Database {
      const real = env.DB;
      return new Proxy(real, {
        get(t, k) {
          if (k === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              const n = await t.prepare("SELECT COUNT(*) AS n FROM proposed_plans").first<{ n: number }>();
              if ((n?.n ?? 0) > 0) await t.prepare("DELETE FROM proposed_plans").run();
              return t.batch(stmts);
            };
          }
          const v = Reflect.get(t, k);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    }

    it("a resolve whose plan was superseded before its memo writes stamps nothing", async () => {
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(Y), slot(LIVE, 1)]),
        envExtra: { DB: supersededDb() },
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      expect(await memoOf("a")).toBeNull();
    });

    it("the stamp lands while the plan is still there, and survives the caller's own no-diff delete of it", async () => {
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(LIVE), slot(X, 1)]),
      });
      await env.DB.prepare("DELETE FROM proposed_plans WHERE plan_hash = ?").bind(ok(r.result).planHash).run();
      expect(await memoOf("a")).toMatchObject({ kind: "fit", from: LIVE, to: LIVE });
    });

    /** A solver during whose solve a concurrent resolve's write lands on the
     *  meeting rows (`sql` is run before each solve answers). */
    function racing(script: SolverScript, sql: string, ...binds: unknown[]): ReturnType<typeof solver> {
      const s = solver(script);
      const fetcher = {
        fetch: async (url: string, init: RequestInit) => {
          await env.DB.prepare(sql).bind(...binds).run();
          return (s.fetcher as unknown as { fetch: (u: string, i: RequestInit) => Promise<Response> }).fetch(url, init);
        },
      } as unknown as Fetcher;
      return { problems: s.problems, fetcher };
    }
    const move = () =>
      resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y), slot(LIVE, 1)]) });

    it("a reused move a concurrent resolve cleared meanwhile is re-asserted beside the plan that serves it, snapshot and all", async () => {
      await move();
      const stamped = await memoOf("a");
      expect(stamped).toMatchObject({ to: Y, recheck: [{ busy: [] }] });
      // This resolve read the memo at its prepare; while it solves, another
      // resolve's contradicting plan clears it.
      const r = await resolve([meeting("a", LIVE)], {
        solver: racing({ moves: { "Meeting a": X } }, "UPDATE tasks SET body = json_remove(body, '$.group_placement')"),
      });
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      // Without the memo commit would make this move unchecked.
      expect(await memoOf("a")).toEqual(stamped);
    });

    it("the re-assert keeps the facts stored by then, not the ones it read", async () => {
      await move();
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.group_placement.warned_fingerprint', 'w0')").run();
      const stamped = await memoOf("a");
      const r = await resolve([meeting("a", LIVE)], {
        solver: racing(
          { moves: { "Meeting a": X } },
          "UPDATE tasks SET body = json_set(body, '$.group_placement', json(?))",
          JSON.stringify({ committed_at: "2026-05-17T00:00:00.000Z", warned_fingerprint: "w1" }),
        ),
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      expect(await memoOf("a")).toEqual({ ...stamped, committed_at: "2026-05-17T00:00:00.000Z", warned_fingerprint: "w1" });
    });

    it("the re-assert is gated on the plan too: superseded before it, nothing is written back", async () => {
      await move();
      const r = await resolve([meeting("a", LIVE)], {
        solver: racing({ moves: { "Meeting a": X } }, "UPDATE tasks SET body = json_remove(body, '$.group_placement')"),
        envExtra: { DB: supersededDb() },
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      expect(await memoOf("a")).toBeNull();
    });

    it("a reused hold is re-asserted the same way, and a reuse never moves the decision's date", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(LIVE), slot(X, 1)]) });
      const stamped = await memoOf("a");
      vi.setSystemTime(new Date(Date.parse(NOW) + 5 * MIN));
      const r = await resolve([meeting("a", LIVE)], {
        solver: racing({ moves: { "Meeting a": X } }, "UPDATE tasks SET body = json_remove(body, '$.group_placement')"),
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(await memoOf("a")).toEqual(stamped);
      expect(stamped!.at).toBe(NOW);
    });

    it("a stored decision the served plan contradicts is dropped: a held meeting that is displaced and falls back", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(LIVE), slot(X, 1)]) });
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.group_placement.committed_at', ?)").bind("2026-05-10T00:00:00.000Z").run();
      expect(await memoOf("a")).toMatchObject({ kind: "fit", to: LIVE });
      // A blocker lands on it; the organiser is out of placements, so it takes
      // today's organiser-only move. The remembered hold no longer describes
      // the plan, and commit would refuse the move while it stands.
      const r = await resolve([meeting("a", LIVE), blocker("boss", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        envExtra: { GROUP_MOVE_HOURLY_LIMIT: "1" },
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(await bodyKey("a", "group_placement")).toEqual({ committed_at: "2026-05-10T00:00:00.000Z" });
    });

    it("solve 2 and the hold both fail and the resolve answers with solve 1: an older decision the plan contradicts is dropped", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(LIVE), slot(X, 1)]) });
      vi.setSystemTime(new Date(Date.parse(NOW) + 61 * MIN));
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X }, respond: (call) => (call >= 2 ? unsat() : undefined) }),
        core: core(() => [slot(Y), slot(LIVE, 1)]),
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(await memoOf("a")).toBeNull();
    });
  });

  describe("the memo is applied before solve 1 on the next resolve (G-D16)", () => {
    const first = () =>
      resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y), slot(LIVE, 1)]) });

    it("a fresh memo constrains the meeting up front: one solve, no placement, no read, no audit row, the memo left as it was (never re-dated)", async () => {
      await first();
      const stamped = await memoOf("a");
      vi.setSystemTime(new Date(Date.parse(NOW) + 5 * MIN));
      const lines = logLines();
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }) });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(1);
      const p1 = r.solver.problems[0]!;
      expect(wire(p1, "Meeting a")!.availability_windows).toEqual(oneWindow(p1, Y));
      expect(await plannedStart(result, "a")).toBe(Y);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(r.freeBusyReads).toHaveBeenCalledTimes(1); // the prepare's own
      expect(await audit()).toHaveLength(1); // the first resolve's
      expect(await memoOf("a")).toEqual(stamped);
      expect(logged(lines, "group_move")).toEqual([
        expect.objectContaining({ kind: "fit", subject_kind: "ordinary", outcome: "move", reused: true, trigger: "webhook" }),
      ]);
    });

    it("a remembered hold holds the meeting without pricing it again", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(LIVE), slot(X, 1)]) });
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }) });
      expect(r.solver.problems).toHaveLength(1);
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await audit()).toHaveLength(1);
    });

    it("a found meeting's remembered move promotes it in solve 1", async () => {
      const events = [found("f", LIVE), blocker("boss", LIVE)];
      await resolve(events, { core: core(() => [slot(Y)]) });
      const r = await resolve(events);
      expect(r.solver.problems).toHaveLength(1);
      expect(wire(r.solver.problems[0], "Meeting f")!.availability_windows).toEqual(oneWindow(r.solver.problems[0]!, Y));
      expect(await plannedStart(ok(r.result), "f")).toBe(Y);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await bodyKey("f", "movable_verdict")).toMatchObject({ ok: false, reason: "group_placed" });
    });

    it("a memo past GROUP_MOVE_REUSE_MINUTES is ignored and the meeting is priced again", async () => {
      await first();
      vi.setSystemTime(new Date(Date.parse(NOW) + 61 * MIN));
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y), slot(LIVE, 1)]) });
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(r.solver.problems).toHaveLength(2);
      expect((await memoOf("a"))!.at).toBe(new Date(Date.parse(NOW) + 61 * MIN).toISOString());
    });

    it("a memo whose fingerprint no longer matches (new hard busy on the slot) is ignored", async () => {
      await first();
      const r = await resolve([meeting("a", LIVE), blocker("boss", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(X)]),
      });
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(r.core.reqs[0]!.subject).toMatchObject({ stayPut: false });
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
    });

    it("a memo whose slot the organiser's hard busy now covers is ignored", async () => {
      await first();
      const r = await resolve([meeting("a", LIVE), blocker("boss", Y)], { solver: solver() });
      const p1 = r.solver.problems[0]!;
      expect(wire(p1, "Meeting a")!.availability_windows).not.toEqual(oneWindow(p1, Y));
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
    });

    it("GROUP_MOVE_REUSE_MINUTES=0 never reuses", async () => {
      await first();
      const r = await resolve([meeting("a", LIVE)], { envExtra: { GROUP_MOVE_REUSE_MINUTES: "0" } });
      const p1 = r.solver.problems[0]!;
      expect(wire(p1, "Meeting a")!.availability_windows).not.toEqual(oneWindow(p1, Y));
    });

    it("a remembered decision that can't be honoured, then a new placement: three solves, three solver_calls rows", async () => {
      await first();
      await env.DB.prepare("DELETE FROM solver_calls").run();
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X }, respond: (call) => (call === 1 ? unsat() : undefined) }),
        core: core(() => [slot(plus(Y, 60)), slot(LIVE, 1)]),
      });
      // P1 (the memo applied: unsat), P0 (as if there were none), P2 (the new winner).
      expect(r.solver.problems).toHaveLength(3);
      const calls = await solverCalls();
      expect(calls).toHaveLength(3);
      expect(new Set(calls.map((c) => c.id)).size).toBe(3);
      expect(await plannedStart(ok(r.result), "a")).toBe(plus(Y, 60));
      expect(await memoOf("a")).toMatchObject({ to: plus(Y, 60) });
    });

    it("the longest path is four solves and four solver_calls rows: the memo can't be honoured, then solve 2 can't either, then the hold", async () => {
      await first();
      await env.DB.prepare("DELETE FROM solver_calls").run();
      const lines = logLines();
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X }, respond: (call) => (call === 1 || call === 3 ? unsat() : undefined) }),
        core: core(() => [slot(plus(Y, 60)), slot(LIVE, 1)]),
      });
      // P1 (the memo applied: unsat), P0, P2 (unsat), the hold.
      expect(r.solver.problems).toHaveLength(4);
      const calls = await solverCalls();
      expect(calls).toHaveLength(4);
      expect(new Set(calls.map((c) => c.id)).size).toBe(4);
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "memo", reason: "unsat" }),
        expect.objectContaining({ stage: "solve2", reason: "unsat" }),
      ]);
      expect(await memoOf("a")).toBeNull();
    });

    it("a remembered decision the solver can't honour is dropped: the resolve answers from the unconstrained problem", async () => {
      await first();
      const lines = logLines();
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ respond: (call) => (call === 1 ? unsat() : undefined) }) });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(2);
      const p = r.solver.problems[1]!;
      expect(wire(p, "Meeting a")!.availability_windows).not.toEqual(oneWindow(p, Y));
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "memo", reason: "unsat", trigger: "webhook" }),
      ]);
      expect(await memoOf("a")).toBeNull();
    });
  });

  describe("a meeting P2 holds elsewhere than its live slot is busy there when another is priced (S10)", () => {
    // The local smoke's S10: A-B meeting a remembers a fit move LIVE -> Y; A's
    // found meeting f (with B) is then displaced. The real core prices f
    // against A's in-flight week, where a is held to Y. a is a shared meeting,
    // so the core freezes it; frozen at its live slot, f could land on Y, and
    // solve 2 (a on Y, f over it) would be unsat, holding everything.
    const F_LIVE = B_LIVE; // Wed 15:00 Sydney
    const minutesBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / MIN;
    const WIN_START = new Date(WINDOW.windowStart).toISOString();
    const WIN_END = new Date(WINDOW.windowEnd).toISOString();
    /** A's hard busy all week except a's live slot, f's live slot and Thu
     *  12:45-14:00 (Y = Thu 13:00): f's only starts are 12:45 to 13:30. */
    const fill = (): CalendarEvent[] => [
      blocker("fill-1", WIN_START, minutesBetween(WIN_START, LIVE)),
      blocker("fill-2", plus(LIVE, 30), minutesBetween(plus(LIVE, 30), F_LIVE)),
      blocker("fill-3", plus(F_LIVE, 30), minutesBetween(plus(F_LIVE, 30), plus(Y, -15))),
      blocker("fill-4", plus(Y, 60), minutesBetween(plus(Y, 60), WIN_END)),
    ];
    const events = (displaced: boolean): CalendarEvent[] => [
      meeting("a", LIVE),
      found("f", F_LIVE),
      ...fill(),
      ...(displaced ? [blocker("boss", F_LIVE)] : []),
    ];
    const freeBusy = { [FRED]: { busy: [{ start: LIVE, end: plus(LIVE, 30) }, { start: F_LIVE, end: plus(F_LIVE, 30) }] } };
    /** Fred's week: his copies of a and f. */
    const fredWeek = () =>
      preparedOf(
        problem({ external: [external("fa", "2026-05-20T13:00:00", 30), external("ff", "2026-05-20T15:00:00", 30)] }),
        { uids: { fa: occurrenceKey("uid-a", LIVE)!, ff: occurrenceKey("uid-f", F_LIVE)! }, providerCalls: 1 },
      );
    /** The real placement core, with Fred's week injected. */
    const realCore = () => {
      const results: PlacementResult[] = [];
      const deps: GroupMoveDeps = {
        probeCredential: async () => {},
        calendarFor: (async () => ({})) as never,
        prepareWeeks: (async () => ({ homeTz: FIXTURE_TZ, weeks: new Map([[WEEK1.start, fredWeek()]]) })) as never,
        place: async (e, req, d) => {
          const r = await placeMeeting(e, req, d);
          results.push(r);
          return r;
        },
      };
      return { k: { reqs: [], deps, place: vi.fn(), calendarFor: vi.fn(), prepareWeeks: vi.fn() } as unknown as ReturnType<typeof core>, results };
    };
    /** A real solve can't put two meetings over each other: unsat when two
     *  one-window masks overlap. */
    const overlapIsUnsat = (_call: number, p: WireProblem): Response | undefined => {
      const single = p.tasks.flatMap((t) => (t.availability_windows?.length === 1 ? [t.availability_windows[0]!] : []));
      for (const [i, w] of single.entries()) {
        for (const v of single.slice(i + 1)) if (w.start < v.end && v.start < w.end) return unsat();
      }
      return undefined;
    };

    it("the found meeting moves clear of the remembered slot, and solve 2 serves it", async () => {
      // Resolve 1: solve 1 moves a to Y and the group agrees: a fit move to Y is remembered.
      await resolve(events(false), { solver: solver({ moves: { "Meeting a": Y } }), core: core(() => [slot(Y)]), freeBusy });
      expect(await memoOf("a")).toMatchObject({ kind: "fit", from: LIVE, to: Y });

      // Resolve 2: f is displaced; a's memo is reused (held to Y in P1 and P2).
      vi.setSystemTime(new Date(Date.parse(NOW) + 5 * MIN));
      const lines = logLines();
      const { k, results } = realCore();
      const r = await resolve(events(true), { solver: solver({ respond: overlapIsUnsat }), core: k, freeBusy });
      const result = ok(r.result);

      // Before the fix: f went to Y - 15, solve 2 was unsat and the hold
      // problem left f under the blocker (`group_move_resolve_fallback
      // {stage: "solve2", reason: "unsat"}`).
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([]);
      expect(await plannedStart(result, "f")).toBe(plus(Y, 30));
      expect(results).toHaveLength(1);
      const overlapsY = (s: string) => Date.parse(s) < Date.parse(Y) + 30 * MIN && Date.parse(s) + 30 * MIN > Date.parse(Y);
      expect(results[0]!.options.map((o) => o.start).filter(overlapsY)).toEqual([]);
      expect(results[0]!.options.map((o) => o.start)).toEqual([plus(Y, 30)]);
      expect(logged(lines, "group_move")).toEqual([
        expect.objectContaining({ kind: "fit", subject_kind: "ordinary", outcome: "move", reused: true }),
        expect.objectContaining({ kind: "displaced", subject_kind: "found", outcome: "move", reused: false }),
      ]);
      expect(await plannedStart(result, "a")).toBe(Y);
      expect(await plannedStart(result, "f")).toBe(plus(Y, 30));
      expect(await memoOf("f")).toMatchObject({ kind: "displaced", from: F_LIVE, to: plus(Y, 30) });
    });
  });

  describe("solve 2 fails: the meetings are held, not moved unpriced (plan: Failure and degrade)", () => {
    const run = (script: SolverScript) =>
      resolve([meeting("a", LIVE)], { solver: solver(script), core: core(() => [slot(Y), slot(LIVE, 1)]) });

    it("unsat: a third solve holds every group-eligible meeting at its slot; the unserved decision is not remembered", async () => {
      const lines = logLines();
      const r = await run({ moves: { "Meeting a": X }, respond: (call) => (call === 2 ? unsat() : undefined) });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(3);
      const hold = r.solver.problems[2]!;
      expect(wire(hold, "Meeting a")!.availability_windows).toEqual(oneWindow(hold, LIVE));
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "solve2", reason: "unsat", trigger: "webhook" }),
      ]);
      expect(await memoOf("a")).toBeNull();
      // Solve 1, the refused solve 2 (a 422 is recorded) and the hold.
      const calls = await solverCalls();
      expect(calls).toHaveLength(3);
      expect(new Set(calls.map((c) => c.id)).size).toBe(3);
    });

    it("a second solve that does not honour a constraint is not served: the hold is", async () => {
      const lines = logLines();
      // The second solve puts the meeting somewhere nobody chose.
      const r = await run({
        moves: { "Meeting a": X },
        force: (call) => (call === 2 ? { "Meeting a": plus(Y, 60) } : undefined),
      });
      expect(r.solver.problems).toHaveLength(3);
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "solve2", reason: "constraint_unmet" }),
      ]);
      expect(await memoOf("a")).toBeNull();
      expect(await solverCalls()).toHaveLength(3);
    });

    it("the hold fails too (unsat): only then does the resolve answer with solve 1", async () => {
      const lines = logLines();
      const r = await run({ moves: { "Meeting a": X }, respond: (call) => (call >= 2 ? unsat() : undefined) });
      expect(r.solver.problems).toHaveLength(3);
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "solve2", reason: "unsat", trigger: "webhook" }),
        expect.objectContaining({ stage: "hold", reason: "unsat", trigger: "webhook" }),
      ]);
      expect(await memoOf("a")).toBeNull();
      expect(await solverCalls()).toHaveLength(3);
    });

    it("a solver that is down for both: solve 1's answer", async () => {
      const lines = logLines();
      const r = await run({
        moves: { "Meeting a": X },
        respond: (call) => (call >= 2 ? new Response("down", { status: 503 }) : undefined),
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "solve2", reason: "solver_error" }),
        expect.objectContaining({ stage: "hold", reason: "solver_error" }),
      ]);
      expect(await memoOf("a")).toBeNull();
    });

    it("in the hold a displaced ordinary meeting keeps its full mask, a displaced found one stays frozen, and a clash is still remembered and warned", async () => {
      const F = "2026-05-21T05:00:00.000Z";
      const r = await resolve(
        [meeting("a", LIVE), blocker("boss", LIVE), meeting("b", B_LIVE), found("f", F), blocker("boss-f", F)],
        {
          solver: solver({
            moves: { "Meeting a": X, "Meeting b": plus(X, 60) },
            respond: (call) => (call === 2 ? unsat() : undefined),
          }),
          // f wins a slot, a has no common slot, b wins a slot.
          core: core((req) => (uidOf(req) === "uid-a" ? [] : [slot(uidOf(req) === "uid-f" ? Y : plus(Y, 60))])),
        },
      );
      const result = ok(r.result);
      expect(r.core.reqs.map(uidOf)).toEqual(["uid-f", "uid-a", "uid-b"]);
      expect(r.solver.problems).toHaveLength(3);
      const [p1, , hold] = r.solver.problems;
      expect(wire(hold, "Meeting a")!.availability_windows).toEqual(wire(p1, "Meeting a")!.availability_windows);
      expect(wire(hold, "Meeting b")!.availability_windows).toEqual(oneWindow(hold!, B_LIVE));
      expect(wire(hold, "Meeting f")).toBeUndefined();
      expect(hold!.external_pinned.some((e) => e.id === "f")).toBe(true);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
      expect(await plannedStart(result, "f")).toBeUndefined();
      expect(result.body.warnings).toEqual(["Meeting a: unresolved_clash"]);
      expect(result.unresolvedClashes).toEqual([{ taskId: await taskIdOf("a"), fingerprint: expect.any(String) }]);
      // Only what the served plan honours is remembered: the clash, not the moves.
      expect(await memoOf("a")).toMatchObject({ kind: "displaced", from: LIVE, to: LIVE });
      expect(await memoOf("b")).toBeNull();
      expect(await memoOf("f")).toBeNull();
    });

    it("a remembered fit move is not honoured by the hold: the meeting is held at its live slot, and the memo is left as it is", async () => {
      // a's move to Y is remembered; b is priced now and solve 2 can't place it.
      const events = () => [meeting("a", LIVE), meeting("b", B_LIVE)];
      await resolve(events(), { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y), slot(LIVE, 1)]) });
      const stamped = await memoOf("a");
      expect(stamped).toMatchObject({ kind: "fit", from: LIVE, to: Y });
      const lines = logLines();
      const r = await resolve(events(), {
        solver: solver({
          moves: { "Meeting a": X, "Meeting b": plus(X, 60) },
          respond: (call) => (call === 2 ? unsat() : undefined),
        }),
        core: core(() => [slot(plus(Y, 60)), slot(B_LIVE, 1)]),
      });
      const result = ok(r.result);
      expect(r.core.reqs.map(uidOf)).toEqual(["uid-b"]);
      expect(r.solver.problems).toHaveLength(3);
      const [p1, p2, held] = r.solver.problems;
      // Solve 1 and solve 2 apply the remembered move; the hold does not.
      expect(wire(p1, "Meeting a")!.availability_windows).toEqual(oneWindow(p1!, Y));
      expect(wire(p2, "Meeting a")!.availability_windows).toEqual(oneWindow(p2!, Y));
      expect(wire(held, "Meeting a")!.availability_windows).toEqual(oneWindow(held!, LIVE));
      expect(wire(held, "Meeting b")!.availability_windows).toEqual(oneWindow(held!, B_LIVE));
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([expect.objectContaining({ stage: "solve2", reason: "unsat" })]);
      // Not served, so not re-asserted; not contradicted (nothing moves), so not cleared.
      expect(await memoOf("a")).toEqual(stamped);
      expect(await memoOf("b")).toBeNull();
    });

    it("a remembered displaced move under the hold: an ordinary meeting gets its full mask back (and its memo goes when the plan moves it elsewhere), a found one stays frozen", async () => {
      const F = "2026-05-22T03:00:00.000Z";
      const events = () => [meeting("a", LIVE), blocker("boss", LIVE), meeting("b", B_LIVE), found("f", F), blocker("boss-f", F)];
      await resolve(events(), {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core((req) => [slot(uidOf(req) === "uid-f" ? plus(Y, 120) : Y)]),
      });
      expect(await memoOf("a")).toMatchObject({ kind: "displaced", from: LIVE, to: Y });
      const stampedF = await memoOf("f");
      expect(stampedF).toMatchObject({ kind: "displaced", from: F, to: plus(Y, 120) });

      const r = await resolve(events(), {
        solver: solver({
          moves: { "Meeting a": X, "Meeting b": plus(X, 60) },
          respond: (call) => (call === 2 ? unsat() : undefined),
        }),
        core: core(() => [slot(plus(Y, 60)), slot(B_LIVE, 1)]),
      });
      const result = ok(r.result);
      expect(r.core.reqs.map(uidOf)).toEqual(["uid-b"]);
      expect(r.solver.problems).toHaveLength(3);
      const [p1, , held] = r.solver.problems;
      expect(wire(p1, "Meeting a")!.availability_windows).toEqual(oneWindow(p1!, Y));
      expect(wire(p1, "Meeting f")!.availability_windows).toEqual(oneWindow(p1!, plus(Y, 120)));
      expect(wire(held, "Meeting a")!.availability_windows!.length).toBeGreaterThan(1);
      expect(wire(held, "Meeting b")!.availability_windows).toEqual(oneWindow(held!, B_LIVE));
      expect(wire(held, "Meeting f")).toBeUndefined();
      expect(held!.external_pinned.some((e) => e.id === "f")).toBe(true);
      // The organiser-only move, to somewhere the memo did not choose.
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
      expect(await plannedStart(result, "f")).toBeUndefined();
      expect(await memoOf("a")).toBeNull();
      expect(await memoOf("f")).toEqual(stampedF);
    });

    it("a group decision to hold is remembered when the hold is what gets served", async () => {
      // a: the group says stay. b: the group picks a slot, which solve 2 can't honour.
      const r = await resolve([meeting("a", LIVE), meeting("b", B_LIVE)], {
        solver: solver({
          moves: { "Meeting a": X, "Meeting b": plus(X, 60) },
          respond: (call) => (call === 2 ? unsat() : undefined),
        }),
        core: core((req) => (uidOf(req) === "uid-a" ? [slot(LIVE), slot(X, 1)] : [slot(plus(Y, 60)), slot(B_LIVE, 1)])),
      });
      const result = ok(r.result);
      expect(await plannedStart(result, "a")).toBe(LIVE);
      expect(await plannedStart(result, "b")).toBe(B_LIVE);
      expect(await memoOf("a")).toMatchObject({ kind: "fit", from: LIVE, to: LIVE });
      expect(await memoOf("b")).toBeNull();
    });
  });

  describe("a failure of the group path after solve 1", () => {
    it("never fails the resolve: the meetings are held and it says so", async () => {
      const lines = logLines();
      // A winner that is not an instant can't be turned into a window.
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [{ ...slot(Y), start: "not-an-instant" }]),
      });
      expect(r.solver.problems).toHaveLength(2);
      const hold = r.solver.problems[1]!;
      expect(wire(hold, "Meeting a")!.availability_windows).toEqual(oneWindow(hold, LIVE));
      expect(await plannedStart(ok(r.result), "a")).toBe(LIVE);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([
        expect.objectContaining({ stage: "placement", trigger: "webhook" }),
      ]);
      expect(await memoOf("a")).toBeNull();
    });
  });

  describe("the per-resolve cap (G-D22)", () => {
    it("places displaced found, then displaced ordinary, then fit by start; the rest take their fallback", async () => {
      const A1 = "2026-05-19T01:00:00.000Z"; // the earliest start of all: a fit candidate
      const A2 = "2026-05-19T03:00:00.000Z";
      const D = "2026-05-20T01:00:00.000Z";
      const F = "2026-05-21T05:00:00.000Z";
      const lines = logLines();
      const r = await resolve(
        [meeting("a1", A1), meeting("a2", A2), meeting("d", D), blocker("boss-d", D), found("f", F), blocker("boss-f", F)],
        {
          solver: solver({ moves: { "Meeting a1": X, "Meeting a2": plus(X, 60), "Meeting d": plus(X, 120) } }),
          core: core((req) => [slot(uidOf(req) === "uid-f" ? Y : plus(Y, 60))]),
          envExtra: { GROUP_MOVE_MAX_PER_RESOLVE: "2" },
        },
      );
      const result = ok(r.result);
      expect(r.core.reqs.map(uidOf)).toEqual(["uid-f", "uid-d"]);
      const p2 = r.solver.problems[1]!;
      expect(wire(p2, "Meeting f")!.availability_windows).toEqual(oneWindow(p2, Y));
      expect(wire(p2, "Meeting d")!.availability_windows).toEqual(oneWindow(p2, plus(Y, 60)));
      // Past the cap: a fit candidate is held.
      expect(wire(p2, "Meeting a1")!.availability_windows).toEqual(oneWindow(p2, A1));
      expect(wire(p2, "Meeting a2")!.availability_windows).toEqual(oneWindow(p2, A2));
      expect(await plannedStart(result, "a1")).toBe(A1);
      expect(await memoOf("a1")).toBeNull();
      const capped = logged(lines, "group_move").filter((l) => l.reason === "per_resolve_cap");
      expect(capped).toEqual([
        expect.objectContaining({ kind: "fit", subject_kind: "ordinary", outcome: "fallback", reused: false }),
        expect.objectContaining({ kind: "fit", subject_kind: "ordinary", outcome: "fallback", reused: false }),
      ]);
      expect(await audit()).toHaveLength(2);
    });

    it("GROUP_MOVE_MAX_PER_RESOLVE=0: a displaced ordinary meeting keeps today's move, a displaced found one stays frozen", async () => {
      const F = "2026-05-21T05:00:00.000Z";
      const r = await resolve([meeting("a", LIVE), blocker("boss", LIVE), found("f", F), blocker("boss-f", F)], {
        solver: solver({ moves: { "Meeting a": X } }),
        envExtra: { GROUP_MOVE_MAX_PER_RESOLVE: "0" },
      });
      const result = ok(r.result);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(r.solver.problems).toHaveLength(1);
      expect(await plannedStart(result, "a")).toBe(X);
      expect(await plannedStart(result, "f")).toBeUndefined();
      expect(await audit()).toEqual([]);
      expect(result.body.warnings ?? []).toEqual([]);
    });
  });

  describe("act-as (G-D14, SR-51)", () => {
    it("the audit actor is the delegate, and the organiser's side is read only through the resolve's own calendar", async () => {
      const k = core(() => [slot(Y), slot(LIVE, 1)]);
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: k,
        actor: ASST,
        trigger: "api",
      });
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      expect(await audit()).toEqual([{ subject: OWNER, actor: ASST, action: "group_move", source: "api" }]);
      // The organiser's week is the resolve's own in-flight problem, and no
      // route or provider was built for anyone: the only free/busy read is
      // the prepare's, on the injected (the delegate's) calendar.
      expect(k.reqs[0]!.prepared!.has(OWNER)).toBe(true);
      expect(k.calendarFor).not.toHaveBeenCalled();
      expect(k.prepareWeeks).not.toHaveBeenCalled();
      expect(r.freeBusyReads).toHaveBeenCalledTimes(1);
    });

    // CR3: a found meeting whose attendees the prepare could not read (the
    // read threw) can't be judged: no second read, no pricing, and no move
    // without commit's re-check snapshot. It stays frozen and says so. The
    // second case is the one that bypassed the re-check entirely: an
    // `accepted` policy with the Optical attendee still needsAction left the
    // constraining set empty, so the snapshot was [] and commit would have
    // moved it without re-reading anyone.
    it.each([
      { name: "the attendee accepted", status: "accepted", policy: undefined },
      { name: "an `accepted` policy, the attendee still needsAction", status: "needsAction", policy: "accepted" },
    ])("a found meeting whose attendees the prepare could not read stays frozen and warns ($name)", async ({ status, policy }) => {
      if (policy !== undefined) {
        await env.DB.prepare("INSERT INTO config_meeting_policy (owner_subject, body) VALUES (?, ?)")
          .bind(OWNER, JSON.stringify({ attendee_enforcement: policy }))
          .run();
      }
      const lines = logLines();
      const f = meeting("f", LIVE, [{ email: FRED, responseStatus: status }], {
        extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-f" } },
      });
      const cal = new MockCalendarProvider({ events: [f, blocker("boss", LIVE)], freeBusy: { [FRED]: { busy: [] } } });
      const reads = vi.spyOn(cal, "queryFreeBusy").mockRejectedValue(new Error("freebusy down"));
      const k = core(() => [slot(Y)]);
      const s = solver();
      const result = ok(
        await runResolve({
          env: { ...env, ...GROUP_ON, SOLVER: s.fetcher } as Env,
          calendar: cal,
          ...WINDOW,
          accountEmail: OWNER,
          trigger: "api",
          actor: ASST,
          groupMoveDeps: k.deps,
        }),
      );
      expect(reads).toHaveBeenCalledTimes(1);
      expect(k.place).not.toHaveBeenCalled();
      expect(k.calendarFor).not.toHaveBeenCalled();
      expect(s.problems).toHaveLength(1);
      expect(await plannedStart(result, "f")).toBeUndefined();
      expect(s.problems[0]!.external_pinned.some((e) => e.id === "f")).toBe(true);
      expect(result.body.warnings).toEqual(["Meeting f: attendee_availability_unknown"]);
      expect(await memoOf("f")).toBeNull();
      expect(await audit()).toEqual([]);
      expect(logged(lines, "group_move")).toEqual([
        expect.objectContaining({ kind: "displaced", subject_kind: "found", outcome: "fallback", reason: "availability_read_failed" }),
      ]);
    });
  });

  describe("the memo fingerprint (SL1)", () => {
    it("is keyed: the same meeting under two hashing keys stores two fingerprints, neither a plain hash of who attends", async () => {
      const prints: string[] = [];
      for (const key of ["group-fp-key-one-0123456789abcdef", "group-fp-key-two-0123456789abcdef"]) {
        await seedD1();
        await resolve([meeting("a", LIVE)], {
          solver: solver({ moves: { "Meeting a": X } }),
          core: core(() => [slot(LIVE), slot(X, 1)]),
          envExtra: { HASHING_KEY: key },
        });
        prints.push((await memoOf("a"))!.fingerprint);
      }
      expect(prints[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(prints[1]).toMatch(/^[0-9a-f]{64}$/);
      expect(prints[0]).not.toBe(prints[1]);
      // Not the unkeyed hash anyone could recompute from guessed addresses.
      const plain = await fingerprint({
        occurrenceKey: occurrenceKey("uid-a", LIVE)!,
        currentStart: LIVE,
        currentEnd: plus(LIVE, 30),
        participants: [FRED, `optical:${FRED}`],
        kind: "fit",
        hardBusy: [],
      });
      expect(prints).not.toContain(plain);
    });
  });

  describe("a quarter boundary between the prepare and the candidate scan (CRA follow-up)", () => {
    it("a meeting that starts exactly at the floor plus its notice is still a candidate", async () => {
      // The prepare computes the floor (NOW, on the quarter) and promotes the
      // meeting at NOW + 1440 min; the clock then crosses into the next
      // quarter before the orchestration reads it. Measured from that later
      // now, the notice would end a quarter after the live start and solve
      // 1's move would be served unpriced.
      const AT = plus(NOW, 1440);
      const cal = new MockCalendarProvider({ events: [meeting("a", AT)], freeBusy: { [FRED]: { busy: [] } } });
      const real = cal.queryFreeBusy.bind(cal);
      vi.spyOn(cal, "queryFreeBusy").mockImplementation(async (...a: Parameters<typeof real>) => {
        vi.setSystemTime(new Date(plus(NOW, 1)));
        return real(...a);
      });
      const k = core(() => [slot(Y), slot(AT, 1)]);
      const s = solver({ moves: { "Meeting a": X } });
      const result = ok(
        await runResolve({
          env: { ...env, ...GROUP_ON, SOLVER: s.fetcher } as Env,
          calendar: cal,
          ...WINDOW,
          accountEmail: OWNER,
          trigger: "webhook",
          groupMoveDeps: k.deps,
        }),
      );
      expect(k.place).toHaveBeenCalledTimes(1);
      expect(k.reqs[0]!.subject).toMatchObject({ kind: "existing", iCalUID: "uid-a", currentStart: AT });
      expect(await plannedStart(result, "a")).toBe(Y);
    });
  });

  describe("a week that has not started, resolved on the Thursday before (CRA)", () => {
    // The placement floor is the window's start; the notice runs from now,
    // so by Monday it has long run out and Monday's meetings are candidates.
    const THU = "2026-05-14T00:00:00.000Z";
    /** Monday 13:00 Sydney, the window's first day. */
    const MON = "2026-05-18T03:00:00.000Z";

    it("a displaced Monday found meeting is read and placed", async () => {
      vi.setSystemTime(new Date(THU));
      const r = await resolve([found("f", MON), blocker("boss", MON)], { core: core(() => [slot(Y)]) });
      expect(r.freeBusyReads).toHaveBeenCalledTimes(1);
      expect(r.freeBusyReads.mock.calls[0]![0]).toContain(FRED);
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(r.core.reqs[0]!.subject).toMatchObject({ kind: "existing", iCalUID: "uid-f", currentStart: MON });
      expect(await plannedStart(ok(r.result), "f")).toBe(Y);
      expect(await memoOf("f")).toMatchObject({ kind: "displaced", from: MON, to: Y });
    });

    it("a Monday meeting solve 1 moves is priced", async () => {
      vi.setSystemTime(new Date(THU));
      const r = await resolve([meeting("m", MON)], {
        solver: solver({ moves: { "Meeting m": X } }),
        core: core(() => [slot(Y), slot(MON, 1)]),
      });
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(uidOf(r.core.reqs[0]!)).toBe("uid-m");
      expect(r.core.reqs[0]!.subject).toMatchObject({ currentStart: MON });
      expect(await plannedStart(ok(r.result), "m")).toBe(Y);
    });
  });

  describe("the placement wall budget", () => {
    it("starts when the placements start, not before solve 1; the memo is dated when the decision was made", async () => {
      // Solve 1 takes longer than the whole GROUP_MOVE_WALL_BUDGET_S (15 s).
      const later = new Date(Date.parse(NOW) + 20_000);
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({
          moves: { "Meeting a": X },
          respond: (call) => {
            if (call === 1) vi.setSystemTime(later);
            return undefined;
          },
        }),
        core: core(() => [slot(Y), slot(LIVE, 1)]),
      });
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(await plannedStart(ok(r.result), "a")).toBe(Y);
      expect((await memoOf("a"))!.at).toBe(later.toISOString());
    });
  });

  describe("a week that has not started", () => {
    it("a winner on the window's first day is placeable and remembered: a one-window input's notice floor never excludes its window", async () => {
      // A week ahead: the placement floor is the window's start, and a
      // meeting's wire floor is max(that, now + notice): the window's start,
      // since now + notice is days before it (not the window's second day).
      vi.setSystemTime(new Date("2026-05-11T00:00:00.000Z"));
      const MON = "2026-05-18T03:00:00.000Z";
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(MON), slot(LIVE, 1)]),
      });
      const [p1, p2] = r.solver.problems;
      expect(wire(p1, "Meeting a")!.earliest_start).toBe(p1!.window.start);
      const task = wire(p2, "Meeting a")!;
      expect(task.availability_windows).toEqual(oneWindow(p2!, MON));
      // The notice floor never excludes the window (same-tz local-naive strings
      // compare in time order).
      expect(task.earliest_start! <= task.availability_windows![0]!.start).toBe(true);
      expect(await plannedStart(ok(r.result), "a")).toBe(MON);

      const again = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }) });
      expect(again.solver.problems).toHaveLength(1);
      expect(again.core.place).not.toHaveBeenCalled();
      expect(await plannedStart(ok(again.result), "a")).toBe(MON);
    });
  });

  describe("with the real in-process engine", () => {
    // The scripted solver above honours a one-window mask by construction;
    // this pins that the real one does, for the wire shape solve 2 sends.
    const ENGINE = { SOLVER_ENGINE: "worker" };

    it("a displaced found meeting is placed exactly on the group's slot", async () => {
      const r = await resolve([found("f", LIVE), blocker("boss", LIVE)], { core: core(() => [slot(Y)]), envExtra: ENGINE });
      const result = ok(r.result);
      expect(r.solver.problems).toHaveLength(0); // no container call
      expect(await plannedStart(result, "f")).toBe(Y);
      expect(result.body.dropped).toEqual([]);
      expect(await solverCalls()).toHaveLength(2);
      expect(await memoOf("f")).toMatchObject({ kind: "displaced", from: LIVE, to: Y });
    });

    it("a displaced ordinary meeting goes to the group's slot, not the organiser's own choice", async () => {
      // The last quarter-hour slot of Friday: nothing the organiser's own
      // solve would pick over staying near its slot.
      const FRI = "2026-05-22T06:30:00.000Z";
      const r = await resolve([meeting("a", LIVE), blocker("boss", LIVE)], { core: core(() => [slot(FRI)]), envExtra: ENGINE });
      const result = ok(r.result);
      expect(r.core.place).toHaveBeenCalledTimes(1);
      expect(await plannedStart(result, "a")).toBe(FRI);
      expect(result.body.dropped).toEqual([]);
    });
  });

  describe("solver problem capture", () => {
    it("the prepare's problem is not captured when a memo means it is never solved", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(Y), slot(LIVE, 1)]) });
      await env.DB.prepare("DELETE FROM solver_calls").run();
      const put = vi.fn(async (_key: string, _body: string) => undefined);
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        envExtra: { SOLVER_CAPTURE_PROBLEMS: "true", SOLVER_CAPTURE: { put } },
      });
      ok(r.result);
      const ids = (await solverCalls()).map((c) => c.id);
      expect(ids).toHaveLength(1);
      expect(put.mock.calls.map((c) => c[0])).toEqual([`problems/${ids[0]}.json`]);
    });


    it("every solver_calls row of a re-solving resolve has its own captured problem", async () => {
      const put = vi.fn(async (_key: string, _body: string) => undefined);
      const r = await resolve([meeting("a", LIVE)], {
        solver: solver({ moves: { "Meeting a": X } }),
        core: core(() => [slot(Y), slot(LIVE, 1)]),
        envExtra: { SOLVER_CAPTURE_PROBLEMS: "true", SOLVER_CAPTURE: { put } },
      });
      ok(r.result);
      const ids = (await solverCalls()).map((c) => c.id);
      expect(ids).toHaveLength(2);
      const keys = put.mock.calls.map((c) => c[0]);
      expect(keys.sort()).toEqual(ids.map((id) => `problems/${id}.json`).sort());
      const second = JSON.parse(put.mock.calls.find((c) => c[0] === `problems/${ids[1]}.json`)![1]) as { problem: WireProblem };
      expect(wire(second.problem, "Meeting a")!.availability_windows).toEqual(oneWindow(second.problem, Y));
    });
  });

  describe("a pinned meeting", () => {
    it("is the user's own instruction: never a candidate, never held", async () => {
      await resolve([meeting("a", LIVE)]);
      const id = await taskIdOf("a");
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.pinned_at', ?) WHERE id = ?").bind(X, id).run();
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }) });
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
    });

    it("a remembered hold on a meeting the user then pins elsewhere is dropped: the plan moves it, and commit refuses a move the stored memo disagrees with", async () => {
      await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }), core: core(() => [slot(LIVE), slot(X, 1)]) });
      expect(await memoOf("a")).toMatchObject({ kind: "fit", from: LIVE, to: LIVE });
      const id = await taskIdOf("a");
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.pinned_at', ?) WHERE id = ?").bind(X, id).run();
      const r = await resolve([meeting("a", LIVE)], { solver: solver({ moves: { "Meeting a": X } }) });
      expect(r.solver.problems).toHaveLength(1);
      expect(r.core.place).not.toHaveBeenCalled();
      expect(await plannedStart(ok(r.result), "a")).toBe(X);
      expect(await memoOf("a")).toBeNull();
    });
  });
});
