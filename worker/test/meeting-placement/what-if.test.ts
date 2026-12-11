// The what-if problem edits behind pricePerson (card M8, plan "Search" step 5,
// "What `existing` changes", D12): the synthetic meeting task, removal by
// iCalUID, the frozen shared meeting, per-candidate pins, and the prepared
// fields (busyEvents, meetingICalUIDs) the edits rebuild external_pinned from.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { occurrenceKey, prepareResolveProblem } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import { editWeek, externalPinnedFrom, meetingTaskSlot, ownedMeetingSlot, syntheticMeetingTask, SYNTHETIC_TASK_ID } from "../../src/meeting-placement/what-if";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { at, external, preparedOf, problem, task, TZ } from "./placement-fixtures";

describe("syntheticMeetingTask", () => {
  it("test 1: matches the Q1 spike's meetingAt: context meeting, pinned_at at the slot, must_include", () => {
    const p = problem();
    const t = syntheticMeetingTask({ problem: p, startIso: at("2026-05-20T13:00:00"), durationMinutes: 30 });
    // test/engine/pinned-meeting-fit.test.ts meetingAt("2026-05-20T13:00:00").
    expect(t).toEqual(
      task({
        id: "meeting-find",
        title: "meeting-find",
        context: "meeting",
        pinned_at: "2026-05-20T13:00:00" as never,
        must_include: true,
      }),
    );
    expect(SYNTHETIC_TASK_ID).toBe("meeting-find");
  });

  it("rounds an off-quarter duration up and carries the existing meeting's previous slot and churn multiplier", () => {
    const t = syntheticMeetingTask({
      problem: problem(),
      startIso: at("2026-05-22T10:00:00"),
      durationMinutes: 25,
      previous: { startIso: at("2026-05-20T10:00:00"), churnMultiplier: 3 },
    });
    expect(t.chunks).toEqual([{ chunk_id: "meeting-find#0", duration_minutes: 30 }]);
    expect(t.previous_placement).toEqual([{ chunk_id: "meeting-find#0", start: "2026-05-20T10:00:00" }]);
    expect(t.churn_multiplier).toBe(3);
  });
});

describe("externalPinnedFrom", () => {
  it("merges overlapping blocks like deriveBusyBlocks, keeping the first block's id", () => {
    const blocks = [
      { id: "b", start: at("2026-05-19T11:00:00"), end: at("2026-05-19T12:00:00") },
      { id: "a", start: at("2026-05-19T10:00:00"), end: at("2026-05-19T11:30:00") },
      { id: "c", start: at("2026-05-20T10:00:00"), end: at("2026-05-20T10:30:00") },
    ];
    expect(externalPinnedFrom(blocks, TZ).map(({ id, start, duration_minutes }) => ({ id, start, duration_minutes }))).toEqual([
      { id: "a", start: "2026-05-19T10:00:00", duration_minutes: 120 },
      { id: "c", start: "2026-05-20T10:00:00", duration_minutes: 30 },
    ]);
  });
});

describe("editWeek", () => {
  const M = task({
    id: "m-1",
    context: "meeting",
    must_include: true,
    churn_multiplier: 4,
    previous_placement: [{ chunk_id: "m-1#0", start: "2026-05-19T10:00:00" as never }],
    availability_windows: [{ start: "2026-05-19T09:00:00" as never, end: "2026-05-19T17:00:00" as never }],
  });
  const base = () =>
    preparedOf(
      problem({
        tasks: [task({ id: "deep-0", context: "deep" }), M],
        external: [external("ev-x", "2026-05-20T10:00:00", 60), external("ev-y", "2026-05-21T10:00:00", 30)],
      }),
      { uids: { "ev-x": "uid-x", "ev-y": "uid-y" }, meetingUids: { "m-1": "uid-m" } },
    );

  it("with nothing to do, returns the prepared problem's own external_pinned and tasks", () => {
    const w = base();
    const r = editWeek(w, { remove: new Set(), freeze: new Set(), pins: [] });
    expect(r.problem.external_pinned).toBe(w.problem.external_pinned);
    expect(r.problem.tasks).toBe(w.problem.tasks);
    expect(r.removedMeeting).toBeNull();
  });

  it("removes by iCalUID from external_pinned and from the meeting tasks", () => {
    const r = editWeek(base(), { remove: new Set(["uid-x", "uid-m"]), freeze: new Set(), pins: [] });
    expect(r.problem.external_pinned.map((e) => e.id)).toEqual(["ev-y"]);
    expect(r.problem.tasks.map((t) => t.id)).toEqual(["deep-0"]);
    expect(r.removedMeeting?.id).toBe("m-1");
    expect(r.removedMeeting?.churn_multiplier).toBe(4);
  });

  it("freezes an owned meeting: out of the tasks, busy at its current slot", () => {
    const r = editWeek(base(), { remove: new Set(), freeze: new Set(["uid-m"]), pins: [] });
    expect(r.problem.tasks.map((t) => t.id)).toEqual(["deep-0"]);
    expect(r.problem.external_pinned.map(({ start, duration_minutes }) => ({ start, duration_minutes }))).toEqual([
      { start: "2026-05-19T10:00:00", duration_minutes: 30 },
      { start: "2026-05-20T10:00:00", duration_minutes: 60 },
      { start: "2026-05-21T10:00:00", duration_minutes: 30 },
    ]);
  });

  // S10 (local smoke): a group move's organiser week holds a meeting at a
  // slot (a reused memo, an earlier winner, a hold) that may not be its live
  // slot, and says so in `heldSlots`. Frozen at the live slot, the subject
  // could land on the held slot, and the resolve's second solve, which has
  // both there, is unsat. Only `heldSlots` says so: a mask's shape never
  // does (flag-off parity: the find's weeks carry none).
  const T1300 = { start: "2026-05-21T13:00:00", end: "2026-05-21T13:30:00" };
  const maskedWeek = (window: { start: string; end: string }, heldSlots?: Map<string, string>) => ({
    ...preparedOf(
      problem({ tasks: [task({ ...M, availability_windows: [{ start: window.start as never, end: window.end as never }] })] }),
      { meetingUids: { "m-1": "uid-m" } },
    ),
    ...(heldSlots ? { heldSlots } : {}),
  });
  const frozenAt = (week: ReturnType<typeof maskedWeek>) =>
    editWeek(week, { remove: new Set(), freeze: new Set(["uid-m"]), pins: [] }).problem.external_pinned.map(
      ({ start, duration_minutes }) => ({ start, duration_minutes }),
    );

  it("freezes a meeting the week holds (heldSlots) at the held slot, not at its live slot", () => {
    const week = maskedWeek(T1300, new Map([["m-1", at(T1300.start)]]));
    expect(editWeek(week, { remove: new Set(), freeze: new Set(["uid-m"]), pins: [] }).problem.tasks).toEqual([]);
    expect(frozenAt(week)).toEqual([{ start: "2026-05-21T13:00:00", duration_minutes: 30 }]);
  });

  it("flag-off parity: a single-start mask away from the live slot, with no hold, still freezes at the live slot", () => {
    // A foreign-tz hard preferred window intersected with the meeting's mask
    // (build-problem) can leave exactly this; main freezes at the live slot.
    expect(frozenAt(maskedWeek(T1300))).toEqual([{ start: "2026-05-19T10:00:00", duration_minutes: 30 }]);
  });

  it("ownedMeetingSlot and meetingTaskSlot report the held slot when given one, else the live slot", () => {
    const held = maskedWeek(T1300, new Map([["m-1", at(T1300.start)]]));
    const slot = { start: at(T1300.start), end: at(T1300.end) };
    expect(meetingTaskSlot(held.problem.tasks[0]!, TZ, at(T1300.start))).toEqual(slot);
    expect(ownedMeetingSlot(held, "uid-m")).toEqual(slot);
    const live = { start: at("2026-05-19T10:00:00"), end: at("2026-05-19T10:30:00") };
    expect(meetingTaskSlot(held.problem.tasks[0]!, TZ)).toEqual(live);
    expect(ownedMeetingSlot(maskedWeek(T1300), "uid-m")).toEqual(live);
  });

  it("adds pins merged with the existing busy blocks (never two overlapping externals)", () => {
    const r = editWeek(base(), {
      remove: new Set(["uid-y"]),
      freeze: new Set(),
      pins: [{ iCalUID: "uid-y", start: at("2026-05-20T10:30:00"), end: at("2026-05-20T11:30:00") }],
    });
    expect(r.problem.external_pinned.map(({ id, start, duration_minutes }) => ({ id, start, duration_minutes }))).toEqual([
      { id: "ev-x", start: "2026-05-20T10:00:00", duration_minutes: 90 },
    ]);
  });

  it("never carries a title onto a rebuilt block", () => {
    const r = editWeek(base(), { remove: new Set(["uid-y"]), freeze: new Set(), pins: [] });
    expect(JSON.stringify(r.problem.external_pinned)).not.toContain("Private");
  });
});

describe("prepared fields for the find: busyEvents and meetingICalUIDs", () => {
  const OWNER = "owner@x.com";
  const ev = (id: string, start: string, minutes: number, over: Partial<CalendarEvent> = {}): CalendarEvent => ({
    id,
    summary: `Title ${id}`,
    start,
    end: new Date(Date.parse(start) + minutes * 60_000).toISOString(),
    extendedProperties: {},
    ...over,
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T00:00:00.000Z"));
    for (const t of ["users", "tasks", "task_templates", "config_weights", "config_contexts", "config_business_hours", "proposed_plans"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
      .run();
    await seedMissingDefaultContexts();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("busyEvents re-merged reproduce external_pinned; both fields key each OCCURRENCE (iCalUID + raw start)", async () => {
    // Google gives every occurrence of a recurring event the series iCalUID:
    // the key must tell the occurrences apart.
    const owned = (id: string, start: string): CalendarEvent =>
      ev(id, start, 30, {
        iCalUID: "uid-own",
        organizer: { email: OWNER, self: true },
        attendees: [
          { email: OWNER, self: true, responseStatus: "accepted" },
          { email: "a@x.com", responseStatus: "accepted" },
        ],
      });
    const cal = new MockCalendarProvider({
      events: [
        ev("ev-1", "2026-05-19T00:00:00.000Z", 60, { iCalUID: "uid-series" }),
        ev("ev-2", "2026-05-19T00:40:00+00:00", 60, { iCalUID: "uid-series" }), // off-quarter, overlaps ev-1: merged
        ev("ev-3", "2026-05-21T02:10:00.000Z", 20), // off-quarter, no iCalUID
        ev("ev-chunk", "2026-05-22T00:00:00.000Z", 30, { extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t#0" } } }),
        owned("ev-own-wed", "2026-05-20T03:00:00.000Z"),
        owned("ev-own-thu", "2026-05-21T03:00:00.000Z"),
      ],
      freeBusy: { "a@x.com": { busy: [] } },
    });
    const r = await prepareResolveProblem(
      {
        env: { ...env, OWNED_MEETINGS_ENABLED: "true", MEETING_MIN_NOTICE_MINUTES: "0" } as typeof env,
        calendar: cal,
        windowStart: "2026-05-17T14:00:00.000Z",
        windowEnd: "2026-05-24T14:00:00.000Z",
        accountEmail: OWNER,
      },
      { readOnly: true },
    );
    if (r.kind !== "prepared") throw new Error("expected prepared");
    const strip = (xs: { id: string; start: string; duration_minutes: number; context: string }[]) =>
      xs.map(({ id, start, duration_minutes, context }) => ({ id, start, duration_minutes, context }));
    expect(strip(externalPinnedFrom(r.busyEvents, r.homeTz))).toEqual(strip(r.problem.external_pinned));
    expect(r.busyEvents.map((b) => [b.id, b.iCalUID])).toEqual([
      ["ev-1", "uid-series|2026-05-19T00:00:00.000Z"],
      ["ev-2", "uid-series|2026-05-19T00:40:00.000Z"], // the raw start, not the quarter-rounded block
      ["ev-3", undefined],
      ["ev-chunk", undefined], // a chunk whose task isn't in this D1 is ordinary busy time
    ]); // the promoted meetings' own events are not busy
    const taskOf = (eventId: string) => r.solverTasks.find((t) => t.source?.external_id === eventId)!.id;
    expect(r.promotedMeetingTaskIds.has(taskOf("ev-own-wed"))).toBe(true);
    expect(new Map(r.meetingICalUIDs)).toEqual(
      new Map([
        [taskOf("ev-own-wed"), "uid-own|2026-05-20T03:00:00.000Z"],
        [taskOf("ev-own-thu"), "uid-own|2026-05-21T03:00:00.000Z"],
      ]),
    );
  });

  it("occurrenceKey: iCalUID plus the start as a UTC ISO instant; undefined for an unparseable start", () => {
    expect(occurrenceKey("u", "2026-05-20T13:00:00+10:00")).toBe("u|2026-05-20T03:00:00.000Z");
    expect(occurrenceKey("u", "2026-05-20T03:00:00Z")).toBe("u|2026-05-20T03:00:00.000Z");
    expect(occurrenceKey("u", "not a date")).toBeUndefined();
  });
});
