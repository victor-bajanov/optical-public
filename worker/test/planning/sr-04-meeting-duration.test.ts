// SR-04 (security review, November 2026): a meeting's length belongs to the
// calendar. A client (or an agent holding the user's bearer) must not be able
// to change the length of a real meeting the user organises and have commit
// stretch the live event and notify every attendee; and an organiser who
// changes the length in their calendar must not have it shrunk back.
//
// Ported from security-review/poc/SR-04-meeting-duration-edit.poc.test.ts with
// the assertions inverted. The solver is a stub that places each meeting chunk
// at its previous_placement (the live meeting start) shifted by `shiftMinutes`,
// with the chunk length the problem asked for.
import { SELF, env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { runResolve } from "../../src/planning/resolve-internal";
import { commitPlan } from "../../src/planning/commit";
import { buildSolverProblem, realDurationsByChunkId } from "../../src/planning/build-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import type { Task } from "../../src/types/task";

const MEETING_ID = "owned-meeting-1";
const START = "2026-05-20T03:00:00.000Z"; // 13:00 Australia/Sydney (suite SCHEDULER_TZ)
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };

let u: SeededUser;

function meetingEvent(end: string): CalendarEvent {
  return {
    id: MEETING_ID, summary: "1:1 with Alex", start: START, end,
    organizer: { email: u.subject, self: true },
    attendees: [
      { email: u.subject, self: true, responseStatus: "accepted" },
      { email: "a@x.com", responseStatus: "accepted" },
    ],
    extendedProperties: {},
  };
}

/** Wall-clock naive local time + tz → ISO-Z (the stub works in the problem's tz). */
function naiveShift(naive: string, minutes: number): string {
  const d = new Date(`${naive}Z`);
  return new Date(d.getTime() + minutes * 60_000).toISOString().slice(0, 19);
}

function placingSolver(captured: { problems: any[] }, shiftMinutes = 0): Fetcher {
  return {
    fetch: async (_url: string, init: RequestInit) => {
      const problem = JSON.parse(init.body as string);
      captured.problems.push(problem);
      const schedule = problem.tasks
        .filter((t: any) => t.context === "meeting")
        .map((t: any) => ({
          task_id: t.id, chunk_id: t.chunks[0].chunk_id,
          start: naiveShift(t.previous_placement[0].start, shiftMinutes),
          duration_minutes: t.chunks[0].duration_minutes, context: "meeting",
        }));
      return new Response(JSON.stringify({
        schedule, dropped: [],
        objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } },
        diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  } as unknown as Fetcher;
}

const meetingEnv = () => ({
  ...env, OWNED_MEETINGS_ENABLED: "true", MEETING_MIN_NOTICE_MINUTES: "0", MEETING_CHURN_MULTIPLIER_CAP: "20",
}) as typeof env;

async function resolve(cal: MockCalendarProvider, captured: { problems: any[] }, shiftMinutes = 0) {
  const r = await runResolve({
    env: { ...meetingEnv(), SOLVER: placingSolver(captured, shiftMinutes) }, calendar: cal, ...WINDOW,
    accountEmail: u.subject, trigger: "api",
  });
  if (r.kind !== "ok") throw new Error(`resolve: ${r.kind}`);
  return r;
}

const meetingRow = async () => {
  const row = await env.DB.prepare(
    "SELECT id, body FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.kind') = 'meeting'",
  ).bind(u.subject).first<{ id: string; body: string }>();
  return { id: row!.id, body: JSON.parse(row!.body) as { duration_minutes: number } };
};

const wireOf = (captured: { problems: any[] }, i: number, id: string) =>
  captured.problems[i].tasks.find((t: any) => t.id === id);

/** Forget the calls the resolves made (the sync's event tag), so the commit's are what's left. */
function resetCalls(cal: MockCalendarProvider): void {
  cal.updated.length = 0;
  cal.lastUpdate = undefined;
}

describe("SR-04: a meeting's length is the calendar's", () => {
  beforeEach(async () => {
    // Only Date is faked: SELF.fetch must keep real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-18T00:00:00.000Z"));
    [u] = (await seedUsers(1)) as [SeededUser];
    for (const t of ["calendar_sync", "tasks", "proposed_plans", "bookings", "config_weights", "config_contexts",
      "config_business_hours", "config_meeting_policy"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
      .run();
    await env.DB.prepare("INSERT INTO config_contexts (owner_subject, context, body) VALUES ('__default__', ?, ?)")
      .bind("meeting", JSON.stringify({ context: "meeting", fit_curve: { peak_start: "09:00", peak_end: "17:00", falloff_end: "18:00" }, max_minutes_per_day: 480, max_contiguous_minutes: 480, over_daily_cap_penalty_per_15min: 25, over_streak_cap_penalty_per_15min: 25 }))
      .run();
    await seedMissingDefaultContexts();
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("SR-04: a client cannot change a meeting's length, and commit leaves the event alone", async () => {
    const cal = new MockCalendarProvider({
      events: [meetingEvent("2026-05-20T03:30:00.000Z")], freeBusy: { "a@x.com": { busy: [] } },
    });
    const captured = { problems: [] as any[] };

    await resolve(cal, captured);
    const imported = await meetingRow();
    expect(imported.body.duration_minutes).toBe(30);
    expect(wireOf(captured, 0, imported.id).chunks[0].duration_minutes).toBe(30);

    const r = await SELF.fetch(`https://x/v1/tasks/${imported.id}`, {
      method: "PATCH", headers: u.headers, body: JSON.stringify({ duration_minutes: 180 }),
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["duration_minutes"] });
    expect((await meetingRow()).body.duration_minutes).toBe(30);

    const second = await resolve(cal, captured);
    expect(wireOf(captured, 1, imported.id).chunks[0].duration_minutes).toBe(30);
    const entry = second.body.schedule.find((e) => e.task_id === imported.id)!;
    expect(entry.start).toBe(START);
    expect(entry.end).toBe("2026-05-20T03:30:00.000Z");

    resetCalls(cal);
    const committed = await commitPlan(env.DB, cal, second.planHash, u.subject);
    expect(committed.status).toBe(200);
    expect(cal.updated.filter((x) => x.eventId === MEETING_ID)).toHaveLength(0);
    expect(cal.lastUpdate?.eventId).not.toBe(MEETING_ID);
    expect((await cal.getEvent(MEETING_ID))!.end).toBe("2026-05-20T03:30:00.000Z");
  });

  it("the solver takes a meeting's length from the calendar, not the row", async () => {
    const cal = new MockCalendarProvider({
      events: [meetingEvent("2026-05-20T03:30:00.000Z")], freeBusy: { "a@x.com": { busy: [] } },
    });
    const captured = { problems: [] as any[] };
    await resolve(cal, captured);
    const imported = await meetingRow();

    // A row hand-edited behind the API's back (SQL, or a pre-fix PATCH).
    await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.duration_minutes', 180) WHERE id = ?")
      .bind(imported.id).run();

    const second = await resolve(cal, captured);
    expect(wireOf(captured, 1, imported.id).chunks[0].duration_minutes).toBe(30);
    expect((await meetingRow()).body.duration_minutes).toBe(30); // the sync refreshed it; the resolve reloaded it
    expect(second.body.schedule.find((e) => e.task_id === imported.id)!.end).toBe("2026-05-20T03:30:00.000Z");

    // Even a row that is stale at build time (no sync between) projects the live length.
    const staleRow = { ...(imported.body as unknown as Task), id: imported.id, duration_minutes: 180 } as Task;
    const meetingInput = {
      taskId: imported.id, eventId: MEETING_ID, currentStartISO: START, durationMinutes: 30,
      availabilityWindowsISO: [{ start: START, end: "2026-05-20T07:00:00.000Z" }], churnMultiplier: 1,
    };
    const problem = buildSolverProblem({
      tasks: [staleRow], externalEvents: [], previousSchedule: [],
      window: { start: WINDOW.windowStart, end: WINDOW.windowEnd },
      weights: {} as never, contexts: [], tz: "Australia/Sydney", meetingInputs: [meetingInput],
    });
    expect(problem.tasks[0]!.chunks).toEqual([{ chunk_id: `${imported.id}#0`, duration_minutes: 30 }]);
    expect(realDurationsByChunkId([staleRow], [meetingInput]).get(`${imported.id}#0`)).toBe(30);
  });

  it("SR-04: a meeting the organiser lengthened keeps its new length through resolve and commit", async () => {
    const cal = new MockCalendarProvider({
      events: [meetingEvent("2026-05-20T03:30:00.000Z")], freeBusy: { "a@x.com": { busy: [] } },
    });
    const captured = { problems: [] as any[] };
    await resolve(cal, captured);
    const imported = await meetingRow();
    expect(imported.body.duration_minutes).toBe(30);

    // The organiser drags the meeting's end out to 60 minutes in their calendar.
    await cal.updateEvent(MEETING_ID, { end: "2026-05-20T04:00:00.000Z" });

    const second = await resolve(cal, captured);
    expect((await meetingRow()).body.duration_minutes).toBe(60);
    expect(wireOf(captured, 1, imported.id).chunks[0].duration_minutes).toBe(60);
    expect(second.body.schedule.find((e) => e.task_id === imported.id)!.end).toBe("2026-05-20T04:00:00.000Z");

    resetCalls(cal);
    const committed = await commitPlan(env.DB, cal, second.planHash, u.subject);
    expect(committed.status).toBe(200);
    expect(cal.updated.filter((x) => x.eventId === MEETING_ID)).toHaveLength(0);
    expect(cal.lastUpdate).toBeUndefined();
    expect((await cal.getEvent(MEETING_ID))!.end).toBe("2026-05-20T04:00:00.000Z");
  });

  it("commit moves the start and keeps the live length", async () => {
    const cal = new MockCalendarProvider({
      events: [meetingEvent("2026-05-20T03:30:00.000Z")], freeBusy: { "a@x.com": { busy: [] } },
    });
    const captured = { problems: [] as any[] };
    // The solver moves the 30-minute meeting one hour later.
    const first = await resolve(cal, captured, 60);
    const imported = await meetingRow();
    const entry = first.body.schedule.find((e) => e.task_id === imported.id)!;
    expect(entry.start).toBe("2026-05-20T04:00:00.000Z");
    expect(entry.end).toBe("2026-05-20T04:30:00.000Z");

    await env.DB.prepare(
      `INSERT INTO bookings (id, owner_subject, slug, start_utc, end_utc, duration_minutes,
         booker_name, booker_email, booker_note, ip_hash, status, google_event_id, created_at, updated_at)
       VALUES (?,?,?,?,?,30,'Sam','sam@example.com',NULL,'h','confirmed',?,'2026-05-18T00:00:00Z','2026-05-18T00:00:00Z')`,
    ).bind("booking-1", u.subject, "victor", START, "2026-05-20T03:30:00.000Z", MEETING_ID).run();

    // Between resolve and commit the organiser lengthens it to 60 minutes.
    await cal.updateEvent(MEETING_ID, { end: "2026-05-20T04:00:00.000Z" });
    resetCalls(cal);
    const info = vi.spyOn(console, "info");

    const committed = await commitPlan(env.DB, cal, first.planHash, u.subject);
    expect(committed.status).toBe(200);
    const upd = cal.updated.filter((x) => x.eventId === MEETING_ID);
    expect(upd).toHaveLength(1);
    expect(upd[0]!.changes).toEqual({ start: "2026-05-20T04:00:00.000Z", end: "2026-05-20T05:00:00.000Z" });
    expect(cal.lastUpdate?.opts).toEqual({ notifyAttendees: true });
    const kept = info.mock.calls.filter((c) => c[0] === "commit_meeting_length_kept");
    expect(kept).toHaveLength(1);
    expect(kept[0]![1]).toEqual({ taskId: imported.id, planned_minutes: 30, live_minutes: 60 });

    const booking = await env.DB.prepare("SELECT start_utc, end_utc FROM bookings WHERE id = 'booking-1'")
      .first<{ start_utc: string; end_utc: string }>();
    expect(Date.parse(booking!.start_utc)).toBe(Date.parse("2026-05-20T04:00:00.000Z"));
    expect(Date.parse(booking!.end_utc)).toBe(Date.parse("2026-05-20T05:00:00.000Z"));
  });
});
