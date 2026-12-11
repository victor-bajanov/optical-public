import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import type { Fetcher } from "@cloudflare/workers-types";
import { runResolve, loadWeights } from "../../src/planning/resolve-internal";
import type { ResolveArgs } from "../../src/planning/resolve-internal";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import { computePlanHash } from "../../src/planning/plan-hash";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import golden from "./fixtures/prepare-problem-golden.json";

// Meeting find, card M3a: prepareResolveProblem is the problem build that
// runResolve used to do inline. With readOnly:false it must hand back exactly
// the problem runResolve then gives the solver, so these tests capture that
// problem off the solver hop (a capturing SOLVER fetcher; the suite pins
// SOLVER_ENGINE to "container") and compare it whole.
//
// D1 is reseeded between the two calls (runResolve's own writes — the meeting
// sync's INSERT, the reconcile — must not be what the second call reads), the
// id sequence is rewound, and both problems are pinned to a golden fixture
// (./fixtures/prepare-problem-golden.json), so the comparison is not just
// self-consistency. Card M3b; readOnly:true is prepare-problem-readonly.test.ts.

const OWNER = "primary";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const MEETING_ID = "owned-meeting-1";

function ownedMeetingEvent(): CalendarEvent {
  return {
    id: MEETING_ID,
    summary: "1:1 with Alex",
    start: "2026-05-20T03:00:00.000Z",
    end: "2026-05-20T03:30:00.000Z",
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: "a@x.com", responseStatus: "accepted" },
    ],
    extendedProperties: {},
  };
}

/** A committed chunk of `t-prior` already on the calendar: the churn baseline
 *  falls back to it, so the problem carries a non-empty previous_placement. */
function priorChunkEvent(): CalendarEvent {
  return {
    id: "ev-prior-0",
    summary: "Prior work",
    start: "2026-05-19T00:00:00.000Z",
    end: "2026-05-19T01:00:00.000Z",
    extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t-prior#0" } },
  };
}

function externalBusyEvent(): CalendarEvent {
  return {
    id: "ev-external",
    summary: "Dentist",
    start: "2026-05-21T02:00:00.000Z",
    end: "2026-05-21T03:00:00.000Z",
    extendedProperties: {},
  };
}

const OK_SOLVER_BODY = {
  schedule: [],
  dropped: [],
  objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } },
  diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
};

function capturingSolver(captured: { problem: unknown }): Fetcher {
  return {
    fetch: async (_url: string, init: RequestInit) => {
      captured.problem = JSON.parse(init.body as string);
      return new Response(JSON.stringify(OK_SOLVER_BODY), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  } as unknown as Fetcher;
}

async function insertTask(id: string, body: Record<string, unknown>): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
  )
    .bind(id, OWNER, JSON.stringify({ id, ...body }))
    .run();
}

let uuidCounter = 0;

async function seedD1(): Promise<void> {
  for (const t of [
    "users",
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
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
  await insertTask("t-prior", { title: "Prior work", context: "deep", priority: 60, duration_minutes: 60 });
  await insertTask("t-new", { title: "Fresh work", context: "admin", priority: 40, duration_minutes: 30 });
}

describe("prepareResolveProblem", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-18T00:00:00.000Z"));
    uuidCounter = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`,
    );
    await seedD1();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const meetingEnv = {
    OWNED_MEETINGS_ENABLED: "true",
    MEETING_MIN_NOTICE_MINUTES: "0",
    MEETING_CHURN_MULTIPLIER_CAP: "20",
  };

  const variants: Array<{ name: string; envExtra: Record<string, string>; promoted: boolean; frozen: boolean }> = [
    { name: "owned meetings off", envExtra: { OWNED_MEETINGS_ENABLED: "false" }, promoted: false, frozen: false },
    { name: "owned meeting promoted", envExtra: meetingEnv, promoted: true, frozen: false },
    {
      name: "owned meeting frozen (imminent)",
      envExtra: { ...meetingEnv, MEETING_MIN_NOTICE_MINUTES: "5760" },
      promoted: false,
      frozen: true,
    },
  ];

  for (const v of variants) {
    it(`readOnly:false returns the exact problem runResolve hands the solver (${v.name})`, async () => {
      const captured: { problem: unknown } = { problem: null };
      const args = (solver: Fetcher): ResolveArgs => ({
        env: { ...env, ...v.envExtra, SOLVER: solver } as typeof env,
        calendar: new MockCalendarProvider({
          events: [priorChunkEvent(), externalBusyEvent(), ownedMeetingEvent()],
          freeBusy: { "a@x.com": { busy: [] } },
        }),
        ...WINDOW,
        accountEmail: OWNER,
        trigger: "api",
      });

      const r = await runResolve(args(capturingSolver(captured)));
      expect(r.kind).toBe("ok");
      const sent = captured.problem as {
        tasks: Array<{ id: string; context: string; previous_placement: unknown[]; availability_windows?: unknown[] }>;
        external_pinned: Array<{ id: string }>;
      };
      expect(sent).toBeTruthy();

      // The fixture must actually exercise what the comparison claims to cover.
      expect(sent.tasks.find((t) => t.id === "t-prior")!.previous_placement.length).toBeGreaterThan(0);
      expect(sent.external_pinned.some((p) => p.id === "ev-external")).toBe(true);
      const wireMeeting = sent.tasks.find((t) => t.context === "meeting");
      expect(wireMeeting !== undefined).toBe(v.promoted);
      if (v.promoted) expect(wireMeeting!.availability_windows!.length).toBeGreaterThan(0);
      expect(sent.external_pinned.some((p) => p.id === MEETING_ID)).toBe(!v.promoted);

      // The golden problem: what this fixture's resolve hands the solver.
      expect(sent).toStrictEqual((golden as Record<string, unknown>)[v.name]);

      // Same D1 state and id sequence as runResolve started from.
      await seedD1();
      uuidCounter = 0;
      const prepared = await prepareResolveProblem(args(capturingSolver({ problem: null })), { readOnly: false });
      expect(prepared.kind).toBe("prepared");
      if (prepared.kind !== "prepared") throw new Error("unreachable");
      // Strict: the whole wire problem, key order included.
      expect(JSON.parse(JSON.stringify(prepared.problem))).toStrictEqual(sent);
      expect(JSON.stringify(prepared.problem)).toBe(JSON.stringify(sent));

      // The rest of the prepared state runResolve reads after the build.
      if (r.kind !== "ok") throw new Error("unreachable");
      expect(prepared.priorEvents).toEqual(r.priorEvents);
      expect(prepared.externalEvents).toEqual(r.externalEvents);
      expect([...prepared.promotedMeetingTaskIds]).toEqual(r.meetingTaskIds);
      expect(prepared.privateWarnings).toEqual(r.privateWarnings);
      expect(prepared.meetingWarnings).toEqual(r.body.warnings ?? []);
      expect(prepared.weights).toEqual(r.body.weights);
      expect(prepared.homeTz).toBe(env.SCHEDULER_TZ);
      // solverTasks still holds a frozen meeting row; the problem's task set
      // (solverTasksForProblem) holds only promoted ones.
      expect(prepared.solverTasks.length).toBe(v.promoted || v.frozen ? 3 : 2);
      expect(prepared.solverTasksForProblem.map((t) => t.id)).toEqual(sent.tasks.map((t) => t.id));
      expect(prepared.realDurationByChunkId).toBeInstanceOf(Map);
      expect(prepared.meetingConfig.enabled).toBe(v.promoted || v.frozen);
      expect(typeof prepared.callId).toBe("string");
    });
  }

  describe("a fully-past week", () => {
    const nowMs = Date.parse("2026-05-18T00:00:00.000Z");
    const past = {
      windowStart: new Date(nowMs - 14 * 24 * 3600 * 1000).toISOString(),
      windowEnd: new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString(),
    };
    // A chunk of t-prior painted done inside the past week: the past path still
    // runs the completion reconcile (a D1 write) with readOnly:false.
    const donePaint = (): CalendarEvent => ({
      id: "ev-past-done",
      summary: "Prior work",
      start: new Date(nowMs - 10 * 24 * 3600 * 1000).toISOString(),
      end: new Date(nowMs - 10 * 24 * 3600 * 1000 + 3600_000).toISOString(),
      colorId: "8",
      extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t-prior#0" } },
    });
    const pastArgs = (): ResolveArgs => ({
      env: { ...env, DONE_COLOR_ID: "8" } as typeof env,
      calendar: new MockCalendarProvider({ events: [donePaint()] }),
      ...past,
      accountEmail: OWNER,
      trigger: "api",
    });

    it("readOnly:false returns {kind:'past'} after running the completion reconcile", async () => {
      const r = await prepareResolveProblem(pastArgs(), { readOnly: false });
      expect(r).toEqual({ kind: "past" });
      const done = await env.DB.prepare("SELECT status FROM tasks WHERE id = 't-prior'").first<{ status: string }>();
      expect(done!.status).toBe("done");
      const rec = await env.DB.prepare("SELECT chunk_id FROM chunk_completions WHERE chunk_id = 't-prior#0'").first();
      expect(rec).not.toBeNull();
    });

    it("runResolve's early return is unchanged: an empty, unpersisted ok plan", async () => {
      const r = await runResolve(pastArgs());
      const body = {
        schedule: [],
        dropped: [],
        window: { start: past.windowStart, end: past.windowEnd },
        weights: await loadWeights(env.DB, OWNER),
        objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0 } },
        account_email: OWNER,
      };
      expect(r).toStrictEqual({
        kind: "ok",
        planHash: await computePlanHash(body as unknown as Record<string, unknown>),
        body,
        priorEvents: [],
        externalEvents: [],
        meetingTaskIds: [],
        privateWarnings: [],
      });
      expect(await env.DB.prepare("SELECT 1 FROM proposed_plans").first()).toBeNull();
      const done = await env.DB.prepare("SELECT status FROM tasks WHERE id = 't-prior'").first<{ status: string }>();
      expect(done!.status).toBe("done");
    });
  });
});
