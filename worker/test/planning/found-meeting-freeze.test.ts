import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runResolve } from "../../src/planning/resolve-internal";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import type { PreparedProblem } from "../../src/planning/prepare-problem";
import { resolveBookableOverIds } from "../../src/booking/bookable-over";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { OPTICAL_FIND_KEY } from "../../src/providers/types";
import type { Fetcher } from "@cloudflare/workers-types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { D } from "../../src/schema/descriptions";

// Meeting find, card M15 (plan internal design notes,
// decision D7): a meeting the find booked carries `optical_find` in its private
// extended properties. It is imported as an owned meeting like any other, but
// the promotion filter never makes it movable (verdict `group_placed`), so the
// organiser's own resolves can't undo the group's choice for fit alone.

const OWNER = "primary";
const FOUND_ID = "found-meeting-1";
const NOW = "2026-05-18T00:00:00.000Z";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };

function ownedMeeting(stamped: boolean): CalendarEvent {
  return {
    id: FOUND_ID,
    summary: "Group sync",
    start: "2026-05-20T03:00:00.000Z",
    end: "2026-05-20T03:30:00.000Z",
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: "a@x.com", responseStatus: "accepted" },
    ],
    extendedProperties: stamped ? { private: { [OPTICAL_FIND_KEY]: "find-123" } } : {},
  };
}

/** An invite someone else organises, accepted later, overlapping the found
 *  meeting's second half and running past it. */
const overlappingInvite: CalendarEvent = {
  id: "invite-later",
  summary: "Vendor call",
  start: "2026-05-20T03:15:00.000Z",
  end: "2026-05-20T04:00:00.000Z",
  organizer: { email: "vendor@y.com" },
  attendees: [
    { email: OWNER, self: true, responseStatus: "accepted" },
    { email: "vendor@y.com", responseStatus: "accepted" },
  ],
  extendedProperties: {},
};

function stubSolver(): Fetcher {
  return {
    fetch: async () =>
      new Response(
        JSON.stringify({
          schedule: [],
          dropped: [],
          objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } },
          diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  } as unknown as Fetcher;
}

const meetingEnv = {
  ...env,
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "0",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
} as typeof env;

function args(cal: MockCalendarProvider, overrides: Record<string, unknown> = {}) {
  return {
    env: { ...meetingEnv, SOLVER: stubSolver(), ...overrides } as typeof env,
    calendar: cal,
    ...WINDOW,
    accountEmail: OWNER,
  };
}

async function verdictOf(eventId: string): Promise<{ at: string; ok: boolean; reason: string | null } | null> {
  const row = await env.DB.prepare(
    `SELECT json_extract(body, '$.movable_verdict') AS v
       FROM tasks
      WHERE owner_subject = ?
        AND json_extract(body, '$.source.external_id') = ?`,
  )
    .bind(OWNER, eventId)
    .first<{ v: string | null }>();
  return row?.v ? JSON.parse(row.v) : null;
}

async function prepared(cal: MockCalendarProvider, readOnly: boolean): Promise<PreparedProblem> {
  const r = await prepareResolveProblem(args(cal), { readOnly });
  expect(r.kind).toBe("prepared");
  return r as PreparedProblem;
}

describe("found meetings are frozen (optical_find, verdict group_placed)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    for (const t of ["calendar_sync", "tasks", "proposed_plans", "bookings", "config_weights", "config_contexts", "config_business_hours", "config_meeting_policy"]) {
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

  for (const readOnly of [false, true]) {
    it(`readOnly:${readOnly}: a stamped owned meeting stays in external_pinned, out of the movable set, with no free/busy call`, async () => {
      const cal = new MockCalendarProvider({ events: [ownedMeeting(true)], freeBusy: { "a@x.com": { busy: [] } } });
      const fb = vi.spyOn(cal, "queryFreeBusy");
      const r = await prepared(cal, readOnly);
      expect(r.promotedMeetingTaskIds.size).toBe(0);
      expect(r.problem.tasks.some((t) => t.context === "meeting")).toBe(false);
      expect(r.problem.external_pinned.map((p) => p.id)).toEqual([FOUND_ID]);
      expect(fb).not.toHaveBeenCalled();
    });
  }

  it("the same meeting without the stamp is promoted (the existing path, unchanged)", async () => {
    const cal = new MockCalendarProvider({ events: [ownedMeeting(false)], freeBusy: { "a@x.com": { busy: [] } } });
    const r = await prepared(cal, false);
    expect(r.promotedMeetingTaskIds.size).toBe(1);
    expect(r.problem.external_pinned.some((p) => p.id === FOUND_ID)).toBe(false);
    expect(await verdictOf(FOUND_ID)).toMatchObject({ ok: true, reason: null });
  });

  it("a resolve stamps the found meeting's task row {ok:false, reason:'group_placed'}", async () => {
    const cal = new MockCalendarProvider({ events: [ownedMeeting(true)], freeBusy: { "a@x.com": { busy: [] } } });
    const res = await runResolve({ ...args(cal), trigger: "api" });
    expect(res.kind).toBe("ok");
    const v = await verdictOf(FOUND_ID);
    expect(v).toMatchObject({ ok: false, reason: "group_placed" });
    expect(Date.parse(v!.at)).toBe(Date.parse(NOW));
  });

  it("a read-only build stamps no verdict", async () => {
    const cal = new MockCalendarProvider({ events: [ownedMeeting(true)], freeBusy: { "a@x.com": { busy: [] } } });
    await prepared(cal, true);
    expect(await verdictOf(FOUND_ID)).toBeNull();
  });

  it("the booking page does not offer a found meeting's time (group_placed is not movable)", async () => {
    const cal = new MockCalendarProvider({ events: [ownedMeeting(true)], freeBusy: { "a@x.com": { busy: [] } } });
    await runResolve({ ...args(cal), trigger: "api" });
    const ids = await resolveBookableOverIds(env.DB, OWNER, [ownedMeeting(true)], {
      enabled: true,
      minNoticeMinutes: 60,
      now: new Date(NOW),
    });
    expect([...ids]).toEqual([]);
  });

  it("a found meeting plus a later overlapping invite builds one merged busy block, and the engine solves it", async () => {
    // One free task, so the engine has something to place around the block.
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
    )
      .bind("t-free", OWNER, JSON.stringify({ id: "t-free", title: "Deep work", context: "deep", priority: 80, duration_minutes: 90 }))
      .run();
    const events = [ownedMeeting(true), overlappingInvite];
    const r = await prepared(new MockCalendarProvider({ events, freeBusy: { "a@x.com": { busy: [] } } }), false);
    expect(r.problem.external_pinned).toHaveLength(1);
    expect(r.problem.external_pinned[0]).toMatchObject({ id: FOUND_ID, duration_minutes: 60 });

    const res = await runResolve({
      ...args(new MockCalendarProvider({ events, freeBusy: { "a@x.com": { busy: [] } } }), { SOLVER_ENGINE: "worker" }),
      trigger: "api",
    });
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    const placed = res.body.schedule.filter((e) => e.task_id === "t-free");
    expect(placed).toHaveLength(1);
    // Placed clear of the merged block [03:00, 04:00) UTC on 2026-05-20.
    const blockStart = Date.parse("2026-05-20T03:00:00.000Z");
    const blockEnd = Date.parse("2026-05-20T04:00:00.000Z");
    const start = Date.parse(placed[0]!.start);
    const end = Date.parse(placed[0]!.end);
    expect(end <= blockStart || start >= blockEnd).toBe(true);
  });

  it("the task contract's movable_verdict.reason description names group_placed", () => {
    expect(D.task.movable_verdict.reason).toContain("'group_placed'");
  });
});
