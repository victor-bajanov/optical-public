import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  prepareResolveProblem,
  prepareReadOnlyWeeks,
  weeksTouched,
} from "../../src/planning/prepare-problem";
import { runRecurrenceSweep } from "../../src/recurrence/sweep";
import type { PreparedProblem, PrepareArgs } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { addDays, localMonday, dayStartIso, transitions, MIDNIGHT_GAP_ZONES } from "../tz-matrix/zones";

// Meeting find, card M3b: prepareResolveProblem(args, {readOnly:true}) is the
// meeting find's compute-only build of a participant's week. It must hand back
// the problem a real resolve would build (test 1) while writing nothing to the
// person's rows or calendar (test 2), and say in its logs that it was a find
// (test 4). Plan: internal design notes, "Search" 2.

const OWNER = "owner@x.com";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const NOW = "2026-05-18T00:00:00.000Z";
const DONE = "11";

const TABLES_RESET = [
  "users",
  "identity_tokens",
  "calendar_sync",
  "tasks",
  "task_templates",
  "template_exclusions",
  "chunk_completions",
  "proposed_plans",
  "config_weights",
  "config_contexts",
  "config_business_hours",
  "config_meeting_policy",
  "solver_calls",
];

async function insertTask(
  id: string,
  body: Record<string, unknown>,
  cols: { status?: string; scheduled_for?: string } = {},
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, scheduled_for, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
  )
    .bind(id, OWNER, JSON.stringify({ id, ...body }), cols.status ?? "pending", cols.scheduled_for ?? null)
    .run();
}

function meetingRowBody(id: string, eventId: string, earliestStart: string): Record<string, unknown> {
  return {
    title: `Meeting ${eventId}`,
    context: "meeting",
    priority: 100,
    duration_minutes: 30,
    must_include: true,
    earliest_start: earliestStart,
    source: { kind: "meeting", external_id: eventId },
    status: "pending",
    id,
  };
}

/** The fixture week: it needs a template swept in, a newly organised owned
 *  meeting (plus a refreshed, a cancelled and a moved-into-window meeting row),
 *  a chunk completed by colour (and a task fully done by colour) and a revived
 *  task. */
async function seed(): Promise<void> {
  for (const t of TABLES_RESET) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();

  await insertTask("t-prior", { title: "Prior work", context: "deep", priority: 60, duration_minutes: 60 });
  await insertTask("t-sched", { title: "Scheduled", context: "admin", priority: 30, duration_minutes: 30 }, {
    status: "scheduled",
    scheduled_for: "2026-05-20T01:00:00Z",
  });
  await insertTask("t-new", { title: "Fresh work", context: "admin", priority: 40, duration_minutes: 30 });
  await insertTask("t-two", {
    title: "Two parts",
    context: "deep",
    priority: 50,
    chunks: [{ duration_minutes: 30 }, { duration_minutes: 45 }],
    group_policy: { same_day: false, ordered: false },
  });
  await insertTask("t-done", { title: "Done by colour", context: "admin", priority: 20, duration_minutes: 30 });
  // Revived: done in D1 with a colour-confirmed record, but its confirming
  // event is now off the done colour.
  await insertTask("t-rev", { title: "Reopened", context: "admin", priority: 45, duration_minutes: 30 }, { status: "done" });
  await env.DB.prepare(
    "INSERT INTO chunk_completions (owner_subject, task_id, chunk_id, done_at, color_confirmed_at, source, event_id) VALUES (?, 't-rev', 't-rev#0', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z', 'color', 'ev-rev-0')",
  )
    .bind(OWNER)
    .run();

  // Owned meeting rows: one whose event moved (refreshed in place), one whose
  // event is gone (cancelled), one parked next week whose event moved into this
  // one (shed by the first load, picked up by the reload after the refresh).
  await insertTask("m-moved", meetingRowBody("m-moved", "ev-m-moved", "2026-05-20T03:00:00Z"));
  await insertTask("m-gone", meetingRowBody("m-gone", "ev-m-gone", "2026-05-21T03:00:00Z"));
  await insertTask("m-later", meetingRowBody("m-later", "ev-m-later", "2026-05-27T03:00:00Z"));

  // A weekly template the sweep materialises into this week.
  await env.DB.prepare("INSERT INTO task_templates (id, owner_subject, body, active_from, active_until) VALUES (?, ?, ?, ?, NULL)")
    .bind(
      "tpl-gym",
      OWNER,
      JSON.stringify({
        title: "Gym",
        context: "physical",
        rrule: "FREQ=WEEKLY;BYDAY=WE",
        pinned_time: "18:00",
        duration_minutes: 60,
        active_from: "2026-01-01",
      }),
      "2026-01-01",
    )
    .run();
}

const chunkEvent = (id: string, chunkId: string, start: string, minutes: number, colorId?: string): CalendarEvent => ({
  id,
  summary: chunkId,
  start,
  end: new Date(Date.parse(start) + minutes * 60_000).toISOString(),
  ...(colorId ? { colorId } : {}),
  extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: chunkId } },
});

const ownedMeeting = (id: string, start: string, over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id,
  summary: `Meeting ${id}`,
  start,
  end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
  organizer: { email: OWNER, self: true },
  attendees: [
    { email: OWNER, self: true, responseStatus: "accepted" },
    { email: "a@x.com", responseStatus: "accepted" },
  ],
  extendedProperties: {},
  ...over,
});

function fixtureEvents(): CalendarEvent[] {
  return [
    chunkEvent("ev-prior-0", "t-prior#0", "2026-05-19T00:00:00.000Z", 60),
    chunkEvent("ev-two-0", "t-two#0", "2026-05-19T02:00:00.000Z", 30, DONE),
    chunkEvent("ev-done-0", "t-done#0", "2026-05-19T04:00:00.000Z", 30, DONE),
    chunkEvent("ev-rev-0", "t-rev#0", "2026-05-19T05:00:00.000Z", 30, "3"),
    {
      id: "ev-external",
      summary: "Dentist",
      start: "2026-05-21T02:00:00.000Z",
      end: "2026-05-21T03:00:00.000Z",
      extendedProperties: {},
    },
    ownedMeeting("ev-new-meeting", "2026-05-20T05:00:00.000Z"),
    ownedMeeting("ev-m-moved", "2026-05-21T04:00:00.000Z"),
    ownedMeeting("ev-m-later", "2026-05-22T03:00:00.000Z"),
  ];
}

const FIXTURE_ENV = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "0",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  DONE_COLOR_ID: DONE,
};

function fixtureArgs(cal: MockCalendarProvider, envExtra: Record<string, unknown> = {}): PrepareArgs {
  return {
    env: { ...env, ...FIXTURE_ENV, ...envExtra } as typeof env,
    calendar: cal,
    ...WINDOW,
    accountEmail: OWNER,
  };
}

const freshCalendar = (): MockCalendarProvider =>
  new MockCalendarProvider({ events: fixtureEvents(), freeBusy: { "a@x.com": { busy: [] } } });

/** Every user table, rows sorted, so "writes nothing" covers tables this card
 *  never names too (proposed_plans, solver_calls, audit, …). */
async function snapshotAllTables(): Promise<Record<string, string[]>> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
  ).all<{ name: string }>();
  const out: Record<string, string[]> = {};
  for (const { name } of results) {
    const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
    out[name] = rows.results.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

function providerWrites(cal: MockCalendarProvider) {
  return {
    updated: cal.updated,
    lastUpdate: cal.lastUpdate,
    created: cal.getCreated(),
    createOptions: cal.createOptions,
    deleted: cal.getDeleted(),
    deleteOptions: cal.deleteOptions,
    subscribes: cal.getSubscribeCallCount(),
    stoppedChannels: cal.getStoppedChannels(),
    renewedChannelIds: cal.renewedChannelIds,
  };
}

const NO_PROVIDER_WRITES = {
  updated: [],
  lastUpdate: undefined,
  created: [],
  createOptions: [],
  deleted: [],
  deleteOptions: [],
  subscribes: 0,
  stoppedChannels: [],
  renewedChannelIds: [],
};

let uuidCounter = 0;

describe("prepareResolveProblem readOnly:true", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    uuidCounter = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`,
    );
    await seed();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("test 1: builds exactly the problem readOnly:false builds, on the same D1 state", async () => {
    const shed: Record<string, unknown>[] = [];
    vi.spyOn(console, "info").mockImplementation((...a: unknown[]) => {
      if (a[0] === "resolve_window_shed") shed.push(a[1] as Record<string, unknown>);
    });
    const roCal = freshCalendar();
    const ro = await prepareResolveProblem(fixtureArgs(roCal), { readOnly: true });

    // Reseed and rewind the id sequence, so the write path starts from the
    // state the read-only path saw.
    await seed();
    uuidCounter = 0;
    const rw = await prepareResolveProblem(fixtureArgs(freshCalendar()), { readOnly: false });

    // The overlays reproduce the reload the write path does after its writes
    // (sweep rows in, the cancelled row out, the moved-in row admitted): the
    // shed line counts the same tasks, and only the find's carries a trigger.
    expect(shed).toHaveLength(2);
    expect(shed[0]).toEqual({ ...shed[1], trigger: "find" });
    expect(shed[1]).not.toHaveProperty("trigger");

    if (ro.kind !== "prepared" || rw.kind !== "prepared") throw new Error("expected prepared");

    // The fixture exercises what it claims to.
    const wire = rw.problem.tasks;
    const ids = wire.map((t) => t.id);
    expect(rw.solverTasks.some((t) => t.template_id === "tpl-gym")).toBe(true); // swept in
    expect(ids).toContain("t-rev"); // revived
    expect(ids).not.toContain("t-done"); // fully done by colour
    const two = wire.find((t) => t.id === "t-two")!;
    expect(two.chunks.map((c) => c.chunk_id)).toEqual(["t-two#1"]); // one chunk done by colour
    const newMeeting = rw.solverTasks.find((t) => t.source?.kind === "meeting" && t.source.external_id === "ev-new-meeting");
    expect(newMeeting).toBeDefined(); // newly organised
    expect(rw.promotedMeetingTaskIds.has(newMeeting!.id)).toBe(true);
    expect(rw.promotedMeetingTaskIds.has("m-later")).toBe(true); // moved into this week
    expect(rw.promotedMeetingTaskIds.has("m-moved")).toBe(true);
    // SR-04: every meeting row comes from the post-sync reload, so the row the
    // sync cancelled is gone from both modes.
    expect(rw.solverTasks.find((t) => t.id === "m-gone")).toBeUndefined();

    // Strict: the whole wire problem, key order included.
    expect(JSON.stringify(ro.problem)).toBe(JSON.stringify(rw.problem));
    // And every other prepared field (sets and maps by content).
    expect(ro).toEqual(rw);
    expect(ro.providerCalls).toBe(2); // the window read and the guests' free/busy
  });

  it("test 1b (SR-04): a stale meeting row is planned at the live length in both modes", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    // The row says 90 minutes (hand-edited, or a pre-fix PATCH); the live event is 30.
    const stale = () =>
      env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.duration_minutes', 90) WHERE id = 'm-moved'").run();
    await stale();
    const ro = await prepareResolveProblem(fixtureArgs(freshCalendar()), { readOnly: true });
    expect(
      JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = 'm-moved'").first<{ body: string }>())!.body)
        .duration_minutes,
    ).toBe(90); // read-only: the row is untouched
    await seed();
    await stale();
    uuidCounter = 0;
    const rw = await prepareResolveProblem(fixtureArgs(freshCalendar()), { readOnly: false });
    if (ro.kind !== "prepared" || rw.kind !== "prepared") throw new Error("expected prepared");

    for (const p of [ro, rw]) {
      expect(p.problem.tasks.find((t) => t.id === "m-moved")!.chunks).toEqual([{ chunk_id: "m-moved#0", duration_minutes: 30 }]);
      expect(p.solverTasks.find((t) => t.id === "m-moved")!.duration_minutes).toBe(30); // the refreshed row
      expect(p.solverTasks.find((t) => t.id === "m-moved")!.earliest_start).toBe("2026-05-21T04:00:00.000Z");
      expect(p.realDurationByChunkId.get("m-moved#0")).toBe(30);
    }
    expect(JSON.stringify(ro.problem)).toBe(JSON.stringify(rw.problem));
    expect(ro).toEqual(rw);
  });

  it("test 2: writes no D1 row and no calendar event, and skips the R2 capture", async () => {
    const before = await snapshotAllTables();
    const put = vi.fn();
    const cal = freshCalendar();
    const r = await prepareResolveProblem(
      fixtureArgs(cal, { SOLVER_CAPTURE_PROBLEMS: "true", SOLVER_CAPTURE: { put } }),
      { readOnly: true },
    );
    expect(r.kind).toBe("prepared");
    const after = await snapshotAllTables();
    for (const t of ["tasks", "chunk_completions", "calendar_sync", "task_templates"]) {
      expect(after[t], t).toEqual(before[t]);
    }
    expect(after).toEqual(before);
    expect(after.calendar_sync).toEqual([]); // no calendar_sync row needed, none created
    expect(providerWrites(cal)).toEqual(NO_PROVIDER_WRITES);
    expect(put).not.toHaveBeenCalled();

    // Control: the same fixture through readOnly:false does write all of these,
    // so the assertions above are not vacuous. The owner holds a stored grant:
    // without one (and with no row) the guarded sync-token save writes nothing
    // (saveSyncToken, the offboard race).
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(OWNER, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", "sub-owner").run();
    const rwCal = freshCalendar();
    await prepareResolveProblem(
      fixtureArgs(rwCal, { SOLVER_CAPTURE_PROBLEMS: "true", SOLVER_CAPTURE: { put } }),
      { readOnly: false },
    );
    const written = await snapshotAllTables();
    for (const t of ["tasks", "chunk_completions", "calendar_sync"]) expect(written[t], t).not.toEqual(before[t]);
    expect(rwCal.updated.length).toBe(1); // the new meeting's tag
    // The capture is the resolve's solve step (runResolve captures each
    // problem it solves), never the prepare's, in either mode.
    expect(put).not.toHaveBeenCalled();
  });

  it("test 4: every log line carries trigger 'find' and none is a dbg_resolve_* line", async () => {
    const lines: unknown[][] = [];
    for (const m of ["info", "log", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        lines.push(a);
      });
    }
    // A forged meeting row (meeting_promotion_refused) and a free/busy failure
    // (dbg_freebusy_failed), so the find-only log paths fire too.
    // No earliest_start marker: a forged row with an in-window marker is
    // cancelled by the (overlaid) sync and, since every meeting row comes from
    // the post-sync reload (SR-04), never reaches the promotion check.
    const { earliest_start: _marker, ...forged } = meetingRowBody("m-forged", "ev-external", "2026-05-21T02:00:00Z");
    await insertTask("m-forged", forged);
    const cal = freshCalendar();
    cal.queryFreeBusy = async () => {
      throw new Error("freebusy down");
    };
    const r = await prepareResolveProblem(fixtureArgs(cal, { DEBUG_LOG: "true" }), { readOnly: true });
    expect(r.kind).toBe("prepared");

    const text = lines.map((a) => a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    expect(text.length).toBeGreaterThan(0);
    for (const l of text) {
      expect(l).toContain('"trigger":"find"');
      expect(l).not.toMatch(/dbg_resolve/);
    }
    for (const name of [
      "resolve_window_shed",
      "dbg_prepare_chunk_reconcile",
      "dbg_freebusy_failed",
      "meeting_promotion_refused",
      "dbg_prepare_read_only",
    ]) {
      expect(text.some((l) => l.startsWith(name)), name).toBe(true);
    }
  });

  it("reads the window plainly ({syncToken:false}); readOnly:false's read is unchanged", async () => {
    const roCal = freshCalendar();
    const roFetch = vi.spyOn(roCal, "fetchEventsInWindow");
    await prepareResolveProblem(fixtureArgs(roCal), { readOnly: true });
    expect(roFetch.mock.calls).toEqual([[WINDOW.windowStart, WINDOW.windowEnd, { syncToken: false }]]);

    await seed();
    const rwCal = freshCalendar();
    const rwFetch = vi.spyOn(rwCal, "fetchEventsInWindow");
    await prepareResolveProblem(fixtureArgs(rwCal), { readOnly: false });
    expect(rwFetch.mock.calls).toEqual([[WINDOW.windowStart, WINDOW.windowEnd]]);
  });

  it("a swept occurrence already in the task read (a concurrent sweep) is not added twice", async () => {
    // The person's own resolve sweeps this week between materialiseSweep's
    // reads and the task read: the read then holds the occurrence, so the
    // overlay must drop its copy, as INSERT OR IGNORE would.
    let swept = false;
    const real = env.DB;
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith("SELECT id, body, template_id, scheduled_for")) return stmt;
          return {
            bind: (...a: unknown[]) => {
              const bound = stmt.bind(...a);
              return {
                all: async () => {
                  if (!swept) {
                    swept = true;
                    await runRecurrenceSweep(real, OWNER, WINDOW.windowStart, WINDOW.windowEnd, env.SCHEDULER_TZ);
                  }
                  return bound.all();
                },
              };
            },
          };
        };
      },
    });
    const r = await prepareResolveProblem(
      { ...fixtureArgs(freshCalendar()), env: { ...env, ...FIXTURE_ENV, DB: db } as typeof env },
      { readOnly: true },
    );
    expect(swept).toBe(true);
    if (r.kind !== "prepared") throw new Error("expected prepared");
    const gym = r.solverTasks.filter((t) => t.template_id === "tpl-gym");
    expect(gym).toHaveLength(1);
    // The row D1 holds wins, as with INSERT OR IGNORE.
    const row = await real.prepare("SELECT id FROM tasks WHERE template_id = 'tpl-gym'").first<{ id: string }>();
    expect(gym[0]!.id).toBe(row!.id);
  });

  it("a fully-past week returns {kind:'past'} before any provider read or D1 write", async () => {
    const before = await snapshotAllTables();
    const cal = new MockCalendarProvider({
      events: [chunkEvent("ev-past", "t-prior#0", "2026-05-08T00:00:00.000Z", 60, DONE)],
    });
    const fetch = vi.spyOn(cal, "fetchEventsInWindow");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const r = await prepareResolveProblem(
      { ...fixtureArgs(cal, { DEBUG_LOG: "true" }), windowStart: "2026-05-04T00:00:00Z", windowEnd: "2026-05-11T00:00:00Z" },
      { readOnly: true },
    );
    expect(r).toEqual({ kind: "past" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await snapshotAllTables()).toEqual(before);
    expect(info.mock.calls.map((c) => String(c[0]))).toEqual([
      `dbg_prepare_fully_past ${JSON.stringify({ owner: OWNER, windowEnd: "2026-05-11T00:00:00Z", trigger: "find" })}`,
    ]);
  });

  it("skipGuestFreeBusy freezes every owned meeting as attendee_availability_unknown, with no free/busy call", async () => {
    const cal = freshCalendar();
    const fb = vi.spyOn(cal, "queryFreeBusy");
    const r = (await prepareResolveProblem(fixtureArgs(cal), { readOnly: true, skipGuestFreeBusy: true })) as PreparedProblem;
    expect(r.kind).toBe("prepared");
    expect(fb).not.toHaveBeenCalled();
    expect(r.providerCalls).toBe(1);
    expect(r.promotedMeetingTaskIds.size).toBe(0);
    expect(r.problem.tasks.some((t) => t.context === "meeting")).toBe(false);
    for (const id of ["ev-new-meeting", "ev-m-moved", "ev-m-later"]) {
      expect(r.problem.external_pinned.some((p) => p.id === id), id).toBe(true);
      expect(r.meetingWarnings).toContain(`Meeting ${id}: attendee_availability_unknown`);
    }
  });

  it("without skipGuestFreeBusy the guests' free/busy is read once, on the person's credential", async () => {
    const cal = freshCalendar();
    const fb = vi.spyOn(cal, "queryFreeBusy");
    const r = (await prepareResolveProblem(fixtureArgs(cal), { readOnly: true })) as PreparedProblem;
    expect(fb).toHaveBeenCalledTimes(1);
    expect(r.providerCalls).toBe(2);
    expect(r.promotedMeetingTaskIds.size).toBe(3);
  });
});

describe("weeksTouched (test 3)", () => {
  // Oracle (tz-matrix/zones.ts): walk the window hourly (plus its last
  // instant) and collect the local Monday of each instant; each Monday's week
  // is [first instant of Monday, first instant of the next Monday).
  function oracleWeeks(startMs: number, endMs: number, tz: string): { start: string; end: string }[] {
    const mondays: string[] = [];
    const add = (ms: number) => {
      const m = localMonday(ms, tz);
      if (!mondays.includes(m)) mondays.push(m);
    };
    for (let t = startMs; t < endMs; t += 3_600_000) add(t);
    if (endMs > startMs) add(endMs - 1);
    return mondays.map((m) => ({ start: dayStartIso(m, tz), end: dayStartIso(addDays(m, 7), tz) }));
  }

  const ZONES = [MIDNIGHT_GAP_ZONES[0], "Europe/London"] as const;

  for (const tz of ZONES) {
    const trs = transitions(tz, 2026);
    it(`${tz}: a 14-day window over each DST change touches the oracle's weeks`, () => {
      expect(trs.length).toBeGreaterThan(0);
      for (const tr of trs) {
        const start = tr.atMs - 7 * 86_400_000 + 5 * 3_600_000;
        const end = start + 14 * 86_400_000;
        const got = weeksTouched({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }, tz);
        expect(got, `${tz} @ ${tr.localAfter}`).toEqual(oracleWeeks(start, end, tz));
        expect(got.length).toBe(3);
      }
    });

    it(`${tz}: end is exclusive, and an empty window touches no week`, () => {
      const tr = trs[0]!;
      const wk = oracleWeeks(tr.atMs, tr.atMs + 1, tz)[0]!;
      // Exactly the DST week: one week, not two.
      expect(weeksTouched(wk, tz)).toEqual([wk]);
      // One minute into the next week touches it.
      const plus = new Date(Date.parse(wk.end) + 60_000).toISOString();
      expect(weeksTouched({ start: wk.start, end: plus }, tz)).toEqual(oracleWeeks(Date.parse(wk.start), Date.parse(plus), tz));
      expect(weeksTouched({ start: wk.start, end: wk.start }, tz)).toEqual([]);
    });
  }
});

describe("prepareReadOnlyWeeks", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    await seed();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("prepares one read-only problem per local week the window touches, keyed by week start", async () => {
    const before = await snapshotAllTables();
    const cal = freshCalendar();
    const fetch = vi.spyOn(cal, "fetchEventsInWindow");
    const window = { start: "2026-05-20T00:00:00.000Z", end: "2026-05-27T00:00:00.000Z" };
    const r = await prepareReadOnlyWeeks(
      { env: { ...env, ...FIXTURE_ENV } as typeof env, calendar: cal, accountEmail: OWNER },
      window,
      {},
    );
    const weeks = weeksTouched(window, r.homeTz);
    expect(weeks.length).toBe(2);
    expect([...r.weeks.keys()]).toEqual(weeks.map((w) => w.start));
    for (const w of weeks) expect(r.weeks.get(w.start)!.kind).toBe("prepared");
    // Each week is built over that whole local week, not the find's window.
    expect(fetch.mock.calls.map((c) => [c[0], c[1]])).toEqual(weeks.map((w) => [w.start, w.end]));
    expect(await snapshotAllTables()).toEqual(before);
    expect(providerWrites(cal)).toEqual(NO_PROVIDER_WRITES);
  });
});
