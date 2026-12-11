import { describe, it, expect } from "vitest";
import { buildSolverProblem, realDurationsByChunkId, type MeetingSolverInput } from "../../src/planning/build-problem";
import type { Task } from "../../src/types/task";

const WEIGHTS = { time_of_day_fit_per_15min: 0, churn_per_15min_moved: 1, priority_unit: 1, base_drop_penalty: 200 };

function meetingTask(): Task {
  return {
    id: "task-m1",
    title: "Standup",
    context: "meeting",
    priority: 100,
    duration_minutes: 30,
    must_include: true,
    source: { kind: "meeting", external_id: "evt1" },
    status: "pending",
    created_at: "2026-05-18T00:00:00Z",
    updated_at: "2026-05-18T00:00:00Z",
  } as Task;
}

describe("build-problem meeting promotion", () => {
  it("excludes the movable meeting event from external_pinned and sets mask/multiplier/anchor", () => {
    const problem = buildSolverProblem({
      tasks: [meetingTask()],
      externalEvents: [
        {
          id: "evt1",
          summary: "Standup",
          start: "2026-05-19T09:00:00Z",
          end: "2026-05-19T09:30:00Z",
          extendedProperties: {},
        },
      ],
      previousSchedule: [],
      window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      weights: WEIGHTS,
      contexts: [],
      tz: "UTC",
      meetingInputs: [
        {
          taskId: "task-m1",
          eventId: "evt1",
          currentStartISO: "2026-05-19T09:00:00Z",
          durationMinutes: 30,
          availabilityWindowsISO: [
            { start: "2026-05-19T09:00:00Z", end: "2026-05-19T12:00:00Z" },
          ],
          churnMultiplier: 6,
        },
      ],
    });

    // evt1 must NOT appear as external_pinned (it's now movable).
    expect(problem.external_pinned.find((p) => p.id === "evt1")).toBeUndefined();

    const wire = problem.tasks.find((t) => t.id === "task-m1")!;
    expect(wire.churn_multiplier).toBe(6);
    expect(wire.availability_windows?.[0]?.start).toBe("2026-05-19T09:00:00");
    // churn anchor = live calendar position, regardless of previousSchedule
    expect(wire.previous_placement).toEqual([{ chunk_id: "task-m1#0", start: "2026-05-19T09:00:00" }]);
  });

  it("floors a promoted meeting's earliest_start to the placement floor (so it can move EARLIER than its current slot)", () => {
    // sync.ts stamps the meeting row's earliest_start with the live event time as
    // a marker. That must NOT survive into the wire as a hard lower bound: the
    // availability mask is the authoritative placement constraint, and a meeting
    // must be free to move to an earlier in-mask slot when its current slot is
    // taken. Regression: a meeting at 16:00 whose only free in-mask slots are
    // earlier (09:00–12:00) dropped as unplaceable because earliest_start=16:00
    // forbade them.
    const task = { ...meetingTask(), earliest_start: "2026-05-19T16:00:00Z" } as Task;
    const problem = buildSolverProblem({
      tasks: [task],
      externalEvents: [
        { id: "evt1", summary: "Standup", start: "2026-05-19T16:00:00Z", end: "2026-05-19T16:30:00Z", extendedProperties: {} },
      ],
      previousSchedule: [],
      window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      weights: WEIGHTS,
      contexts: [],
      tz: "UTC",
      meetingInputs: [
        {
          taskId: "task-m1",
          eventId: "evt1",
          currentStartISO: "2026-05-19T16:00:00Z",
          durationMinutes: 30,
          availabilityWindowsISO: [
            { start: "2026-05-19T09:00:00Z", end: "2026-05-19T12:00:00Z" },
            { start: "2026-05-19T13:00:00Z", end: "2026-05-19T16:30:00Z" },
          ],
          churnMultiplier: 1,
        },
      ],
    });
    const wire = problem.tasks.find((t) => t.id === "task-m1")!;
    // Floored to the placement floor (defaults to window.start), NOT 16:00.
    expect(wire.earliest_start).toBe("2026-05-18T00:00:00");
  });

  it("floors a promoted meeting's earliest_start at placementFloor + min-notice", () => {
    const task = { ...meetingTask(), earliest_start: "2026-05-19T16:00:00Z" } as Task;
    const problem = buildSolverProblem({
      tasks: [task],
      externalEvents: [
        { id: "evt1", summary: "Standup", start: "2026-05-19T16:00:00Z", end: "2026-05-19T16:30:00Z", extendedProperties: {} },
      ],
      previousSchedule: [],
      window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      placementFloor: "2026-05-19T10:00:00Z",
      meetingMinNoticeMinutes: 120, // 2h → now + 2h
      weights: WEIGHTS,
      contexts: [],
      tz: "UTC",
      meetingInputs: [
        {
          taskId: "task-m1",
          eventId: "evt1",
          currentStartISO: "2026-05-19T16:00:00Z",
          durationMinutes: 30,
          availabilityWindowsISO: [{ start: "2026-05-19T12:00:00Z", end: "2026-05-19T16:30:00Z" }],
          churnMultiplier: 1,
        },
      ],
    });
    const wire = problem.tasks.find((t) => t.id === "task-m1")!;
    // 10:00 placement floor + 2h min-notice = 12:00.
    expect(wire.earliest_start).toBe("2026-05-19T12:00:00");
  });

  // The notice runs from now, not from the placement floor: for a week that
  // hasn't started the floor is the week's start, and a Monday meeting must
  // not be pushed to week start + notice when now + notice is long past.
  describe("the notice floor is max(placementFloor, ceilToQuarter(now) + notice)", () => {
    const build = (now: string, placementFloor: string) =>
      buildSolverProblem({
        tasks: [{ ...meetingTask(), earliest_start: "2026-05-18T09:00:00Z" } as Task],
        externalEvents: [],
        previousSchedule: [],
        window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
        placementFloor,
        now,
        meetingMinNoticeMinutes: 1440,
        weights: WEIGHTS,
        contexts: [],
        tz: "UTC",
        meetingInputs: [
          {
            taskId: "task-m1",
            eventId: "evt1",
            currentStartISO: "2026-05-18T09:00:00Z",
            durationMinutes: 30,
            availabilityWindowsISO: [{ start: "2026-05-18T09:00:00Z", end: "2026-05-18T09:30:00Z" }],
            churnMultiplier: 1,
          },
        ],
      }).tasks[0]!.earliest_start;

    it("future week, now + notice before it: the week start", () => {
      expect(build("2026-05-14T09:07:00Z", "2026-05-18T00:00:00Z")).toBe("2026-05-18T00:00:00");
    });
    it("future week, now + notice inside it: ceilToQuarter(now) + notice", () => {
      expect(build("2026-05-17T08:07:00Z", "2026-05-18T00:00:00Z")).toBe("2026-05-18T08:15:00");
    });
    it("current week: ceilToQuarter(now) + notice, as before", () => {
      expect(build("2026-05-19T09:52:00Z", "2026-05-19T10:00:00Z")).toBe("2026-05-20T10:00:00");
    });
  });
  // SR-04: the D1 row is what the API shows, but the solver and the plan take a
  // promoted meeting's length from the live event, so a stale or hand-edited row
  // can never make the plan (and commit) disagree with the calendar.
  describe("a promoted meeting's length comes from the live event (SR-04)", () => {
    const input = (durationMinutes: number): MeetingSolverInput => ({
      taskId: "task-m1",
      eventId: "evt1",
      currentStartISO: "2026-05-19T09:00:00Z",
      durationMinutes,
      availabilityWindowsISO: [{ start: "2026-05-19T09:00:00Z", end: "2026-05-19T12:00:00Z" }],
      churnMultiplier: 1,
    });
    const build = (task: Task, m: MeetingSolverInput) =>
      buildSolverProblem({
        tasks: [task],
        externalEvents: [],
        previousSchedule: [],
        window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
        weights: WEIGHTS,
        contexts: [],
        tz: "UTC",
        meetingInputs: [m],
      }).tasks[0]!;

    it("a row that says 180 minutes is projected at the live 30", () => {
      const task = { ...meetingTask(), duration_minutes: 180 } as Task;
      expect(build(task, input(30)).chunks).toEqual([{ chunk_id: "task-m1#0", duration_minutes: 30 }]);
      expect(realDurationsByChunkId([task], [input(30)]).get("task-m1#0")).toBe(30);
    });

    it("a legacy chunked meeting row is one chunk of the live length", () => {
      const { duration_minutes: _d, ...rest } = meetingTask();
      const task = { ...rest, chunks: [{ duration_minutes: 60 }, { duration_minutes: 60 }], group_policy: { same_day: false, ordered: false } } as Task;
      expect(build(task, input(30)).chunks).toEqual([{ chunk_id: "task-m1#0", duration_minutes: 30 }]);
      const real = realDurationsByChunkId([task], [input(30)]);
      expect([...real]).toEqual([["task-m1#0", 30]]);
    });

    it("an off-grid live length is reserved rounded up and planned at its real length", () => {
      expect(build(meetingTask(), input(20)).chunks).toEqual([{ chunk_id: "task-m1#0", duration_minutes: 30 }]);
      expect(realDurationsByChunkId([meetingTask()], [input(20)]).get("task-m1#0")).toBe(20);
    });

    it("a meeting row with no meeting input (not promoted) keeps the row's length", () => {
      expect(realDurationsByChunkId([meetingTask()], []).get("task-m1#0")).toBe(30);
      expect(realDurationsByChunkId([meetingTask()]).get("task-m1#0")).toBe(30);
    });
  });
});

// G20 (a prod bug, independent of GROUP_COST_MOVES_ENABLED): an owned
// meeting's row carries its LIVE start in earliest_start as a marker
// (meetings/sync.ts). A live start off the quarter grid (10:05) used to reach
// toLocalNaive, which throws on any off-grid instant, so the whole week failed
// to resolve. The planner never moves an off-grid meeting (prepare-problem
// freezes it, `off_grid_start`); this pins the build's own contract: the
// marker is never parsed for a promoted meeting, and every bound it does emit
// is on the grid.
describe("build-problem: owned meetings off the quarter grid (G20)", () => {
  const OFF_START = "2026-05-19T10:05:00Z";
  const build = (task: Task, m: Partial<MeetingSolverInput>, extra: { meetingMinNoticeMinutes?: number } = {}) =>
    buildSolverProblem({
      tasks: [task],
      externalEvents: [{ id: "evt1", summary: "Standup", start: OFF_START, end: "2026-05-19T10:35:00Z", extendedProperties: {} }],
      previousSchedule: [],
      window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      placementFloor: "2026-05-18T00:00:00Z",
      weights: WEIGHTS,
      contexts: [],
      tz: "Australia/Sydney",
      meetingInputs: [
        {
          taskId: "task-m1",
          eventId: "evt1",
          currentStartISO: OFF_START,
          durationMinutes: 30,
          // computeAvailabilityWindows' stay-put window: floored start + the reserved length.
          availabilityWindowsISO: [{ start: "2026-05-19T10:00:00Z", end: "2026-05-19T10:30:00Z" }],
          churnMultiplier: 2,
          ...m,
        },
      ],
      ...extra,
    });

  it("a promoted meeting whose row marker is off the grid builds: the marker is never parsed", () => {
    const task = { ...meetingTask(), earliest_start: OFF_START } as Task;
    const wire = build(task, {}).tasks[0]!;
    // Placement floor (Sydney local) + the 0-minute default notice.
    expect(wire.earliest_start).toBe("2026-05-18T10:00:00");
    // The churn anchor floors onto the grid, as the stay-put window does.
    expect(wire.previous_placement).toEqual([{ chunk_id: "task-m1#0", start: "2026-05-19T20:00:00" }]);
  });

  it("a stale off-grid marker does not break a meeting whose live start is on the grid", () => {
    const task = { ...meetingTask(), earliest_start: OFF_START } as Task;
    const wire = build(task, {
      currentStartISO: "2026-05-19T10:00:00Z",
    }).tasks[0]!;
    expect(wire.previous_placement).toEqual([{ chunk_id: "task-m1#0", start: "2026-05-19T20:00:00" }]);
  });

  it("a min notice that is not a quarter multiple rounds the meeting's floor UP to the next quarter (it is a notice bound)", () => {
    const task = { ...meetingTask(), earliest_start: "2026-05-19T10:00:00Z" } as Task;
    expect(build(task, { currentStartISO: "2026-05-19T10:00:00Z" }, { meetingMinNoticeMinutes: 10 }).tasks[0]!.earliest_start)
      .toBe("2026-05-18T10:15:00");
    // The meeting's own notice (a found meeting's) takes the same rounding.
    expect(build(task, { currentStartISO: "2026-05-19T10:00:00Z", minNoticeMinutes: 50 }).tasks[0]!.earliest_start)
      .toBe("2026-05-18T11:00:00");
    // On the grid already: unchanged.
    expect(build(task, { currentStartISO: "2026-05-19T10:00:00Z" }, { meetingMinNoticeMinutes: 45 }).tasks[0]!.earliest_start)
      .toBe("2026-05-18T10:45:00");
  });
});
