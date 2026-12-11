import { describe, it, expect } from "vitest";
import {
  organiserHardBusy,
  displacedFoundMeetings,
  movedMeetings,
  fingerprint,
  orderForCap,
  candidateNotBefore,
  type HardBusyBlock,
  type GroupMoveCandidate,
} from "../../src/group-moves/candidates";
import { OPTICAL_FIND_KEY, SCHEDULER_CHUNK_ID_KEY, type CalendarEvent } from "../../src/providers/types";
import type { Solution } from "../../src/planning/solver-contract";

const TZ = "Australia/Sydney"; // UTC+11 in November (DST)
const FLOOR = "2026-11-23T00:00:00.000Z";

function ev(id: string, start: string, end: string, extra: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id,
    summary: `Secret title ${id}`,
    start,
    end,
    extendedProperties: {},
    ...extra,
  } as CalendarEvent;
}

function meetingEvent(id: string, start: string, end: string, found = false): CalendarEvent {
  return ev(id, start, end, {
    organizer: { email: "organiser@example.com", self: true },
    attendees: [
      { email: "organiser@example.com", self: true, responseStatus: "accepted" },
      { email: "alice@example.com", responseStatus: "accepted" },
    ],
    iCalUID: `uid-${id}`,
    extendedProperties: found ? { private: { [OPTICAL_FIND_KEY]: "find-1" } } : {},
  });
}

const meetingTask = (id: string, eventId: string) => ({ id, source: { kind: "meeting", external_id: eventId } });

function hardBusy(
  events: CalendarEvent[],
  opts: { movable?: string[]; tasks?: Parameters<typeof organiserHardBusy>[0]["tasks"]; completed?: string[] } = {},
) {
  const opts_completed = new Set(opts.completed ?? []);
  return organiserHardBusy({
    events,
    tz: TZ,
    tentativeIsBusy: false,
    movableEventIds: new Set(opts.movable ?? []),
    tasks: opts.tasks ?? [],
    placementFloor: FLOOR,
    completedChunkIds: opts_completed,
  });
}

describe("organiserHardBusy", () => {
  it("is one block per event under deriveBusyBlocks, quarter-rounded, never carrying a title", () => {
    const blocks = hardBusy([ev("e1", "2026-11-24T00:05:00Z", "2026-11-24T00:50:00Z")]);
    expect(blocks).toEqual([{ source: "event", id: "e1", start: "2026-11-24T00:00:00.000Z", end: "2026-11-24T01:00:00.000Z" }]);
    expect(JSON.stringify(blocks)).not.toContain("Secret");
  });

  it("excludes movable (promoted) meetings' events, scheduler chunks, cancelled and (by default) tentative events", () => {
    const blocks = hardBusy(
      [
        ev("movable", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z"),
        ev("chunk", "2026-11-24T02:00:00Z", "2026-11-24T03:00:00Z", { extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t#0" } } }),
        ev("cancelled", "2026-11-24T04:00:00Z", "2026-11-24T05:00:00Z", { status: "cancelled" }),
        ev("tentative", "2026-11-24T06:00:00Z", "2026-11-24T07:00:00Z", { status: "tentative" }),
      ],
      { movable: ["movable"] },
    );
    expect(blocks).toEqual([]);
  });

  it("keeps a frozen (non-promoted) meeting's event as hard busy", () => {
    const blocks = hardBusy([meetingEvent("frozen", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z")]);
    expect(blocks.map((b) => b.id)).toEqual(["frozen"]);
  });

  it("an all-day busy event blocks its whole local day", () => {
    const blocks = hardBusy([ev("ad", "2026-11-25T00:00:00Z", "2026-11-26T00:00:00Z", { isAllDay: true })]);
    // Local Nov 25 in Sydney (UTC+11) is 2026-11-24T13:00Z to 2026-11-25T13:00Z.
    expect(blocks).toEqual([{ source: "event", id: "ad", start: "2026-11-24T13:00:00.000Z", end: "2026-11-25T13:00:00.000Z" }]);
  });

  it("a live pin covers its first chunk that isn't completed (the solver pins the first remaining chunk)", () => {
    const blocks = hardBusy([], {
      tasks: [
        { id: "p3", pinned_at: "2026-11-24T05:00:00Z", chunks: [{ duration_minutes: 30 }, { duration_minutes: 90 }] },
        { id: "alldone", pinned_at: "2026-11-24T08:00:00Z", chunks: [{ duration_minutes: 30 }] },
        { id: "single", pinned_at: "2026-11-24T09:00:00Z", duration_minutes: 45 },
      ],
      completed: ["p3#0", "alldone#0", "single#0"],
    });
    expect(blocks).toEqual([{ source: "pin", id: "p3", start: "2026-11-24T05:00:00.000Z", end: "2026-11-24T06:30:00.000Z" }]);
  });

  it("adds a live pin's first chunk (pinned_at at or after the placement floor), rounded to the quarter grid", () => {
    const blocks = hardBusy([], {
      tasks: [
        { id: "p1", pinned_at: "2026-11-24T03:00:00Z", duration_minutes: 50 },
        { id: "p2", pinned_at: "2026-11-24T05:00:00Z", chunks: [{ duration_minutes: 30 }, { duration_minutes: 90 }] },
        { id: "past", pinned_at: "2026-11-22T05:00:00Z", duration_minutes: 60 },
        { id: "nopin", pinned_at: null, duration_minutes: 60 },
      ],
    });
    expect(blocks).toEqual([
      { source: "pin", id: "p1", start: "2026-11-24T03:00:00.000Z", end: "2026-11-24T04:00:00.000Z" },
      { source: "pin", id: "p2", start: "2026-11-24T05:00:00.000Z", end: "2026-11-24T05:30:00.000Z" },
    ]);
  });
});

describe("displacedFoundMeetings", () => {
  const found = meetingEvent("f1", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z", true);
  const tasks = [meetingTask("t-f1", "f1")];

  it("a found meeting overlapping another event's busy block is displaced", () => {
    const other = ev("o1", "2026-11-24T00:30:00Z", "2026-11-24T01:30:00Z");
    const events = [found, other];
    const out = displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: hardBusy(events) });
    expect(out).toEqual([
      {
        taskId: "t-f1",
        eventId: "f1",
        kind: "displaced",
        found: true,
        currentStart: "2026-11-24T00:00:00.000Z",
        currentEnd: "2026-11-24T01:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/Secret|@/);
  });

  it("does not count the found meeting's own busy block", () => {
    const events = [found];
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: hardBusy(events) })).toEqual([]);
  });

  it("touching end-to-start is not an overlap", () => {
    const events = [found, ev("o1", "2026-11-24T01:00:00Z", "2026-11-24T02:00:00Z")];
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: hardBusy(events) })).toEqual([]);
  });

  it("a frozen meeting overlapping it displaces it; a movable (promoted) meeting does not", () => {
    const frozen = meetingEvent("m-frozen", "2026-11-24T00:30:00Z", "2026-11-24T01:30:00Z");
    const events = [found, frozen];
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: hardBusy(events) }).map((c) => c.taskId)).toEqual(["t-f1"]);
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: hardBusy(events, { movable: ["m-frozen"] }) })).toEqual([]);
  });

  it("a live pinned task overlapping it displaces it; a past pin does not", () => {
    const events = [found];
    const live = hardBusy(events, { tasks: [{ id: "p", pinned_at: "2026-11-24T00:45:00Z", duration_minutes: 30 }] });
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: live }).map((c) => c.taskId)).toEqual(["t-f1"]);
    const pastFloor = organiserHardBusy({
      events,
      tz: TZ,
      tentativeIsBusy: false,
      movableEventIds: new Set(),
      tasks: [{ id: "p", pinned_at: "2026-11-24T00:45:00Z", duration_minutes: 30 }],
      placementFloor: "2026-11-24T02:00:00.000Z",
      completedChunkIds: new Set(),
    });
    expect(displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: tasks, events, hardBusy: pastFloor })).toEqual([]);
  });

  it("only found (optical_find-stamped) owned meetings with a task row are candidates", () => {
    const plain = meetingEvent("plain", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z");
    const notOwned = ev("nown", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z", {
      extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-2" } },
      attendees: [{ email: "x@example.com" }],
      organizer: { self: false },
    });
    const orphanFound = meetingEvent("orphan", "2026-11-24T00:00:00Z", "2026-11-24T01:00:00Z", true);
    const blocker = ev("o1", "2026-11-23T23:00:00Z", "2026-11-24T02:00:00Z");
    const events = [plain, notOwned, orphanFound, blocker];
    const out = displacedFoundMeetings({ notBefore: FLOOR,
      meetingTasks: [meetingTask("t-plain", "plain"), meetingTask("t-nown", "nown"), { id: "t-task", source: { kind: "manual", external_id: "orphan" } }],
      events,
      hardBusy: hardBusy(events),
    });
    expect(out).toEqual([]);
  });

  it("a found meeting starting before notBefore (past or inside the notice) is not a candidate", () => {
    const early = meetingEvent("early", "2026-11-23T22:00:00Z", "2026-11-23T23:00:00Z", true);
    const frozen = meetingEvent("m-frozen", "2026-11-23T22:30:00Z", "2026-11-23T23:30:00Z");
    const events = [early, frozen];
    const args = { meetingTasks: [meetingTask("t-early", "early")], events, hardBusy: hardBusy(events) };
    expect(displacedFoundMeetings({ ...args, notBefore: "2026-11-23T22:00:00.000Z" }).map((c) => c.taskId)).toEqual(["t-early"]);
    expect(displacedFoundMeetings({ ...args, notBefore: "2026-11-23T22:15:00.000Z" })).toEqual([]);
  });

  it("two overlapping found meetings displace each other", () => {
    const f2 = meetingEvent("f2", "2026-11-24T00:30:00Z", "2026-11-24T01:30:00Z", true);
    const events = [found, f2];
    const out = displacedFoundMeetings({ notBefore: FLOOR, meetingTasks: [...tasks, meetingTask("t-f2", "f2")], events, hardBusy: hardBusy(events) });
    expect(out.map((c) => c.taskId).sort()).toEqual(["t-f1", "t-f2"]);
  });
});

describe("movedMeetings", () => {
  function solution(entries: { task_id: string; start: string }[]): Solution {
    return {
      schedule: entries.map((e) => ({ task_id: e.task_id, chunk_id: `${e.task_id}#0`, start: e.start, duration_minutes: 60, context: "meeting" })),
      dropped: [],
      objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0 } },
      diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
    } as unknown as Solution;
  }
  const baseline = (taskId: string, start: string, end: string) => ({ task_id: taskId, chunk_id: `${taskId}#0`, start, end, context: "" });

  it("a group-eligible meeting the solve moved (local-naive start converted in the tz) is a fit candidate", () => {
    const out = movedMeetings(
      // 2026-11-24T14:00 local Sydney = 03:00Z
      solution([{ task_id: "m1", start: "2026-11-24T14:00:00" }]),
      {
        homeTz: TZ,
        notBefore: FLOOR,
        groupEligibleTaskIds: new Set(["m1"]),
        priorEvents: [baseline("m1", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z")],
        hardBusy: [],
      },
    );
    expect(out).toEqual([
      {
        taskId: "m1",
        kind: "fit",
        found: false,
        currentStart: "2026-11-24T00:00:00.000Z",
        currentEnd: "2026-11-24T01:00:00.000Z",
        proposedStart: "2026-11-24T03:00:00.000Z",
      },
    ]);
  });

  it("an unmoved meeting, a non-eligible meeting, and an unscheduled one are not candidates", () => {
    const out = movedMeetings(
      solution([
        { task_id: "same", start: "2026-11-24T11:00:00" }, // = 00:00Z
        { task_id: "other", start: "2026-11-24T15:00:00" },
      ]),
      {
        homeTz: TZ,
        notBefore: FLOOR,
        groupEligibleTaskIds: new Set(["same", "dropped"]),
        priorEvents: [
          baseline("same", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
          baseline("other", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
          baseline("dropped", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
        ],
        hardBusy: [],
      },
    );
    expect(out).toEqual([]);
  });

  it("a group-eligible meeting solve 1 dropped is a displaced candidate (no proposedStart) when its live slot clashes", () => {
    const busy: HardBusyBlock[] = [{ source: "event", id: "e", start: "2026-11-24T00:30:00.000Z", end: "2026-11-24T00:45:00.000Z" }];
    const prepared = {
      homeTz: TZ,
      notBefore: FLOOR,
      groupEligibleTaskIds: new Set(["dropped", "calm"]),
      priorEvents: [
        baseline("dropped", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
        baseline("calm", "2026-11-24T05:00:00.000Z", "2026-11-24T06:00:00.000Z"),
      ],
      hardBusy: busy,
    };
    expect(movedMeetings(solution([]), prepared)).toEqual([
      { taskId: "dropped", kind: "displaced", found: false, currentStart: "2026-11-24T00:00:00.000Z", currentEnd: "2026-11-24T01:00:00.000Z" },
    ]);
  });

  it("a meeting starting before notBefore is not a candidate, moved or dropped", () => {
    const busy: HardBusyBlock[] = [{ source: "event", id: "e", start: "2026-11-24T00:30:00.000Z", end: "2026-11-24T00:45:00.000Z" }];
    const prepared = {
      homeTz: TZ,
      notBefore: "2026-11-24T00:15:00.000Z",
      groupEligibleTaskIds: new Set(["dropped", "moved"]),
      priorEvents: [
        baseline("dropped", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
        baseline("moved", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z"),
      ],
      hardBusy: busy,
    };
    expect(movedMeetings(solution([{ task_id: "moved", start: "2026-11-24T14:00:00" }]), prepared)).toEqual([]);
  });

  it("a moved meeting whose live slot overlaps hard busy is tagged displaced", () => {
    const busy: HardBusyBlock[] = [{ source: "pin", id: "p", start: "2026-11-24T00:30:00.000Z", end: "2026-11-24T00:45:00.000Z" }];
    const out = movedMeetings(solution([{ task_id: "m1", start: "2026-11-24T14:00:00" }]), {
      homeTz: TZ,
      notBefore: FLOOR,
      groupEligibleTaskIds: new Set(["m1"]),
      priorEvents: [baseline("m1", "2026-11-24T00:00:00.000Z", "2026-11-24T01:00:00.000Z")],
      hardBusy: busy,
    });
    expect(out.map((c) => c.kind)).toEqual(["displaced"]);
  });
});

describe("fingerprint", () => {
  const base = {
    occurrenceKey: "uid-1|2026-11-24T00:00:00.000Z",
    currentStart: "2026-11-24T00:00:00.000Z",
    currentEnd: "2026-11-24T01:00:00.000Z",
    participants: ["b@example.com", "a@example.com"],
    kind: "fit" as const,
    hardBusy: [
      { source: "event", id: "e1", start: "2026-11-24T00:30:00.000Z", end: "2026-11-24T01:30:00.000Z" },
      { source: "event", id: "far", start: "2026-11-25T00:00:00.000Z", end: "2026-11-25T01:00:00.000Z" },
    ] as HardBusyBlock[],
  };

  it("is deterministic lowercase hex", async () => {
    const a = await fingerprint(base);
    expect(a).toMatch(/^[0-9a-f]+$/);
    expect(await fingerprint({ ...base })).toBe(a);
  });

  it("ignores participant order and duplicates, and hard busy away from the current slot", async () => {
    const a = await fingerprint(base);
    expect(await fingerprint({ ...base, participants: ["a@example.com", "b@example.com", "a@example.com"] })).toBe(a);
    expect(await fingerprint({ ...base, hardBusy: [base.hardBusy[0]!] })).toBe(a);
    expect(await fingerprint({ ...base, hardBusy: [...base.hardBusy].reverse() })).toBe(a);
  });

  it("changes with each of occurrence key, current start, participants, kind and overlapping hard busy", async () => {
    const a = await fingerprint(base);
    const variants = [
      { ...base, occurrenceKey: "uid-2|2026-11-24T00:00:00.000Z" },
      { ...base, currentStart: "2026-11-24T00:15:00.000Z" },
      { ...base, participants: ["a@example.com"] },
      { ...base, kind: "displaced" as const },
      { ...base, currentEnd: "2026-11-24T00:45:00.000Z" },
      { ...base, hardBusy: [{ ...base.hardBusy[0]!, end: "2026-11-24T01:45:00.000Z" }] },
      { ...base, hardBusy: [] },
    ];
    for (const v of variants) expect(await fingerprint(v)).not.toBe(a);
  });

  it("never contains a participant address", async () => {
    expect(await fingerprint(base)).not.toContain("example.com");
  });
});

describe("orderForCap", () => {
  const c = (taskId: string, kind: "fit" | "displaced", found: boolean, currentStart: string): GroupMoveCandidate => ({
    taskId,
    kind,
    found,
    currentStart,
    currentEnd: currentStart,
  });

  it("puts displaced found first, then displaced ordinary, then fit, each by start", () => {
    const ordered = orderForCap([
      c("fit-late", "fit", false, "2026-11-26T00:00:00.000Z"),
      c("disp-ord", "displaced", false, "2026-11-27T00:00:00.000Z"),
      c("fit-early", "fit", false, "2026-11-24T00:00:00.000Z"),
      c("found-late", "displaced", true, "2026-11-28T00:00:00.000Z"),
      c("found-early", "displaced", true, "2026-11-25T00:00:00.000Z"),
      c("disp-ord-early", "displaced", false, "2026-11-23T00:00:00.000Z"),
    ]);
    expect(ordered.map((x) => x.taskId)).toEqual(["found-early", "found-late", "disp-ord-early", "disp-ord", "fit-early", "fit-late"]);
  });

  it("breaks a start tie by task id and does not mutate its input", () => {
    const input = [c("b", "fit", false, "2026-11-24T00:00:00.000Z"), c("a", "fit", false, "2026-11-24T00:00:00.000Z")];
    expect(orderForCap(input).map((x) => x.taskId)).toEqual(["a", "b"]);
    expect(input.map((x) => x.taskId)).toEqual(["b", "a"]);
  });
});

describe("candidateNotBefore (CRA)", () => {
  const MIN = 60_000;
  const DAY = 1440 * MIN;

  it("a current week: the floor is ceilToQuarter(now), so it is that plus the notice, as before", () => {
    const now = Date.parse("2026-11-25T03:07:00.000Z");
    expect(candidateNotBefore(Date.parse("2026-11-25T03:15:00.000Z"), now, DAY)).toBe("2026-11-26T03:15:00.000Z");
  });

  it("a future week far enough ahead: the window's start, not the start plus the notice (Monday stays a candidate)", () => {
    // Resolved on the Thursday before: the notice has run out by Monday.
    const now = Date.parse("2026-11-19T05:00:00.000Z");
    expect(candidateNotBefore(Date.parse(FLOOR), now, DAY)).toBe(FLOOR);
  });

  it("a future week that starts inside the notice: now (on the quarter) plus the notice", () => {
    const now = Date.parse("2026-11-22T18:01:00.000Z");
    expect(candidateNotBefore(Date.parse(FLOOR), now, DAY)).toBe("2026-11-23T18:15:00.000Z");
  });

  it("a zero notice: the later of the floor and the quarter now rounds up to", () => {
    expect(candidateNotBefore(Date.parse(FLOOR), Date.parse("2026-11-19T05:00:00.000Z"), 0)).toBe(FLOOR);
    expect(candidateNotBefore(Date.parse("2026-11-23T00:00:00.000Z"), Date.parse("2026-11-23T00:00:00.000Z"), 0)).toBe(FLOOR);
  });
});
