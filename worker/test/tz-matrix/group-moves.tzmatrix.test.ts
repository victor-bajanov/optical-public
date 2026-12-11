// tz-matrix case for group-cost meeting moves (card G11; plan
// internal design notes, "Timezones"). Driven
// through the real resolve path with GROUP_COST_MOVES_ENABLED on: the real
// prepare, the real candidate detection, placeGroupMove's gates and the real
// placement core (candidate grid, in-process engine leaves pricing the
// organiser's and the Optical attendee's own weeks). Only the organiser's two
// solves are a scripted container stub (the suite pins SOLVER_ENGINE to
// "container"); it honours each task's availability mask, so solve 2 lands a
// constrained meeting exactly on its one window. The attendee's calendar is a
// mock handed to the core through its `calendarFor` seam.
//
// Every case runs three ways: a fit move (solve 1 moves a meeting whose live
// slot suits neither person; staying is offered and loses), a displaced
// ordinary meeting and a displaced found meeting (hard busy lands on the live
// slot). Each person's meeting fit curve peaks over the hours they can meet,
// in their own zone. Expectations come from the brute-force Intl oracle in
// zones.ts.
//
// 1. Organiser in zone Z, the attendee 10+ hours away: the winner lies in both
//    people's business hours (every quarter, by its local wall clock), inside
//    the organiser's local week.
// 2. A window crossing the organiser's DST start (the midnight-gap zones
//    included): the attendee is free only in the hour from the DST instant,
//    and the one-window input solve 2 gets is the oracle's local wall clock of
//    the winner; the planned meeting keeps its 30 minutes.
// 3. Off-grid zones: the attendee can meet only in the half hour from the
//    organiser's local 10:00 (on no UTC half-hour in a :45 zone), and the
//    winner is exactly that local 10:00, on the organiser's local quarter grid.
// 4. A week that has not started, resolved three days before it (CRA): the
//    meeting's live slot is on the organiser's local Monday, the window's
//    first day. The notice runs from now, so it has run out by then and the
//    meeting is a candidate, priced and placed like any other.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import type { Fetcher } from "@cloudflare/workers-types";
import { runResolve } from "../../src/planning/resolve-internal";
import type { ResolveResult } from "../../src/planning/resolve-internal";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { OPTICAL_FIND_KEY } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { defaultContextBody, seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { BusinessHours, Weekday } from "../../src/planning/solver-contract";
import type { Env } from "../../src/env";
import {
  MATRIX_ZONES,
  MIDNIGHT_GAP_ZONES,
  OFF_GRID_ZONES,
  addDays,
  local,
  localMonday,
  offsetMinutes,
  transitions,
  wall,
  weekContaining,
} from "./zones";

/** The 30 zones: the matrix plus the midnight-gap zones. */
const ALL_ZONES = [...new Set([...MATRIX_ZONES, ...MIDNIGHT_GAP_ZONES])];

const OWNER = "primary";
const FRED = "fred@org.test"; // the Optical attendee
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const DURATION = 30;
const iso = (ms: number): string => new Date(ms).toISOString();
const plus = (s: string, minutes: number): string => iso(Date.parse(s) + minutes * MIN);
const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const minutesOf = (time: string): number => +time.slice(0, 2) * 60 + +time.slice(3, 5);

const WD: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ALL_DAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];

type Kind = "fit" | "displaced ordinary" | "displaced found";
const KINDS: Kind[] = ["fit", "displaced ordinary", "displaced found"];

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

const GROUP_ON = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEMBERSHIP_ALLOWLIST: "",
  DELEGATION_ENABLED: "false",
  GROUP_COST_MOVES_ENABLED: "true",
};

interface Person {
  tz: string;
  hours: BusinessHours;
  /** The person's own meeting fit curve (default: the instance's). */
  meetingCurve?: { peak_start: string; peak_end: string; falloff_end: string };
}

async function seed(organiser: Person, attendee: Person): Promise<void> {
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
  for (const [subject, p] of [[OWNER, organiser], [FRED, attendee]] as const) {
    await upsertUser(env.DB, subject);
    await storeIdentityTokens(
      env,
      subject,
      { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
      "google",
      `ps-${subject}`,
      subject,
    );
    await env.DB.prepare("UPDATE users SET home_tz = ? WHERE subject = ?").bind(p.tz, subject).run();
    await env.DB.prepare("INSERT INTO config_business_hours (owner_subject, body) VALUES (?, ?)")
      .bind(subject, JSON.stringify(p.hours))
      .run();
    if (p.meetingCurve) {
      await env.DB.prepare("INSERT INTO config_contexts (owner_subject, context, body) VALUES (?, 'meeting', ?)")
        .bind(subject, JSON.stringify({ ...defaultContextBody("meeting"), fit_curve: p.meetingCurve }))
        .run();
    }
  }
}

function meetingEvent(id: string, start: string, found: boolean): CalendarEvent {
  return {
    id,
    summary: "Meeting a",
    start,
    end: plus(start, DURATION),
    iCalUID: `uid-${id}`,
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: FRED, responseStatus: "accepted" },
    ],
    extendedProperties: found ? { private: { [OPTICAL_FIND_KEY]: `find-${id}` } } : {},
  } as CalendarEvent;
}

/** Someone else's invite the organiser accepted: hard busy on the live slot. */
function blocker(start: string): CalendarEvent {
  return {
    id: "boss",
    summary: "Blocker",
    start,
    end: plus(start, 60),
    organizer: { email: "boss@else.test" },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: "boss@else.test", responseStatus: "accepted" },
    ],
    extendedProperties: {},
  } as CalendarEvent;
}

// ---------------------------------------------------------------------------
// The organiser's scripted solver (as test/planning/group-moves-resolve.test.ts).
// ---------------------------------------------------------------------------

interface WireTask {
  id: string;
  title: string;
  context: string;
  chunks: { chunk_id: string; duration_minutes: number }[];
  previous_placement: { chunk_id: string; start: string }[];
  availability_windows?: { start: string; end: string }[];
}
interface WireProblem {
  window: { start: string; end: string; tz: string };
  tasks: WireTask[];
}

const addLocal = (naive: string, minutes: number): string => iso(Date.parse(`${naive}Z`) + minutes * MIN).slice(0, 19);

/** Solve 1 moves the meeting to `move` (a local wall clock) when its mask
 *  allows; otherwise, and in solve 2, it keeps the previous placement when
 *  the mask allows, else takes the mask's first window. */
function solver(move: string | undefined) {
  const problems: WireProblem[] = [];
  const fetcher = {
    fetch: async (_url: string, init: RequestInit) => {
      const problem = JSON.parse(init.body as string) as WireProblem;
      problems.push(problem);
      const schedule = problem.tasks.flatMap((t) => {
        const c = t.chunks[0];
        if (!c) return [];
        const windows = t.availability_windows ?? [];
        const fits = (s: string): boolean =>
          windows.length === 0 || windows.some((w) => w.start <= s && addLocal(s, c.duration_minutes) <= w.end);
        const prev = t.previous_placement[0]?.start;
        const want = problems.length === 1 ? move : undefined;
        const start = want !== undefined && fits(want) ? want : prev !== undefined && fits(prev) ? prev : windows[0]?.start;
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

// ---------------------------------------------------------------------------
// One resolve.
// ---------------------------------------------------------------------------

interface Scenario {
  organiser: Person;
  attendee: Person;
  /** The organiser's local week (oracle). */
  week: { start: string; end: string };
  nowMs: number;
  /** The meeting's live slot. */
  live: string;
  /** Where solve 1 wants a fit candidate (ISO). */
  x: string;
}

interface Outcome {
  winner: string;
  planned: { start: string; end: string };
  oneWindow: { start: string; end: string }[] | undefined;
  solve2Tz: string;
}

type Ok = Extract<ResolveResult, { kind: "ok" }>;

async function run(s: Scenario, kind: Kind): Promise<Outcome> {
  await seed(s.organiser, s.attendee);
  vi.setSystemTime(new Date(s.nowMs));
  const found = kind === "displaced found";
  const events = [meetingEvent("a", s.live, found), ...(kind === "fit" ? [] : [blocker(s.live)])];
  const freeBusy: Record<string, FreeBusyResult> = { [FRED]: { busy: [] } };
  const cal = new MockCalendarProvider({ events, freeBusy });
  // The attendee's own calendar: the meeting, as an invite they accepted.
  const attendeeCal = new MockCalendarProvider({
    events: [
      {
        ...meetingEvent("a", s.live, found),
        organizer: { email: OWNER },
        attendees: [{ email: OWNER }, { email: FRED, self: true, responseStatus: "accepted" }],
      } as CalendarEvent,
    ],
    freeBusy: {},
  });
  const sv = solver(local(Date.parse(s.x), s.organiser.tz).naive);
  const result = await runResolve({
    env: { ...env, ...GROUP_ON, SOLVER: sv.fetcher } as Env,
    calendar: cal,
    windowStart: s.week.start,
    windowEnd: s.week.end,
    accountEmail: OWNER,
    trigger: "webhook",
    groupMoveDeps: {
      probeCredential: async () => {},
      calendarFor: (async (_e: Env, subject: string) => {
        if (subject !== FRED) throw new Error("only the attendee's calendar is read through calendarFor");
        return attendeeCal;
      }) as never,
    },
  });
  if (result.kind !== "ok") throw new Error(`expected an ok resolve, got ${result.kind}`);
  const ok = result as Ok;
  const row = await env.DB.prepare(
    "SELECT id, json_extract(body, '$.group_placement') AS memo FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = 'a'",
  )
    .bind(OWNER)
    .first<{ id: string; memo: string | null }>();
  if (!row) throw new Error("the meeting was not imported");
  const memo = row.memo ? (JSON.parse(row.memo) as { kind: string; from: string; to: string }) : null;
  expect(memo, `${kind}: the group decided a move`).not.toBeNull();
  expect(memo!.kind).toBe(kind === "fit" ? "fit" : "displaced");
  expect(memo!.from).toBe(s.live);
  const planned = ok.body.schedule.find((e) => e.task_id === row.id);
  expect(planned, `${kind}: the plan places the meeting`).toBeDefined();
  expect(sv.problems, `${kind}: a second solve placed the winner`).toHaveLength(2);
  const p2 = sv.problems[1]!;
  return {
    winner: memo!.to,
    planned: { start: planned!.start, end: planned!.end },
    oneWindow: p2.tasks.find((t) => t.title === "Meeting a")?.availability_windows,
    solve2Tz: p2.window.tz,
  };
}

// ---------------------------------------------------------------------------
// Oracle helpers.
// ---------------------------------------------------------------------------

/** Is every quarter of [start, start + DURATION) inside p's hours, by its
 *  local wall clock in p's zone? */
function inHours(p: Person, startMs: number): boolean {
  for (let q = startMs; q < startMs + DURATION * MIN; q += 15 * MIN) {
    const l = local(q, p.tz);
    if (!p.hours.days.includes(WD[l.weekday]!) || l.time < p.hours.start || l.time >= p.hours.end) return false;
  }
  return true;
}

function expectOneWindowIsOracleLocal(o: Outcome, tz: string, label: string): void {
  expect(o.solve2Tz, label).toBe(tz);
  const s = Date.parse(o.winner);
  expect(o.oneWindow, `${label}: the one window is the oracle's local wall clock`).toEqual([
    { start: local(s, tz).naive, end: local(s + DURATION * MIN, tz).naive },
  ]);
  expect(o.planned.start, `${label}: the plan puts the meeting on the winner`).toBe(o.winner);
  expect(Date.parse(o.planned.end) - Date.parse(o.planned.start), `${label}: length unchanged`).toBe(DURATION * MIN);
}

const springCache = new Map<string, number | null>();
/** The instant of the zone's first 2026 spring-forward, or null. */
function springForward(tz: string): number | null {
  if (!springCache.has(tz)) springCache.set(tz, transitions(tz, 2026).find((t) => t.after > t.before)?.atMs ?? null);
  return springCache.get(tz)!;
}

// ---------------------------------------------------------------------------
// The matrix.
// ---------------------------------------------------------------------------

describe("group-cost moves across time zones (G11)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 1. A mid-June week: no zone of the matrix changes offset in it.
  const JUNE = Date.parse("2026-06-17T12:00:00Z");

  /** The matrix zone 10+ hours from `tz` at `ms`, the one nearest 12 hours. */
  function farZone(tz: string, ms: number): string {
    const o = offsetMinutes(ms, tz);
    const far = MATRIX_ZONES.filter((z) => Math.abs(offsetMinutes(ms, z) - o) >= 600);
    far.sort((a, b) => Math.abs(Math.abs(offsetMinutes(ms, a) - o) - 720) - Math.abs(Math.abs(offsetMinutes(ms, b) - o) - 720));
    return far[0]!;
  }

  /** The attendee's hours, every day of the week: the two hours of their own
   *  wall clock that are the organiser's 09:00–11:00 (the meeting curve's
   *  peak), or the first later two that don't wrap the attendee's midnight. */
  function attendeeBand(orgTz: string, attTz: string, date: string): BusinessHours {
    for (const from of ["09:00", "10:00", "11:00", "12:00"]) {
      const start = minutesOf(local(wall(date, from, orgTz), attTz).time);
      if (start + 120 <= 23 * 60 + 45) return { days: ALL_DAYS, start: hhmm(start), end: hhmm(start + 120) };
    }
    throw new Error(`no band for ${orgTz} / ${attTz}`);
  }

  describe.each(ALL_ZONES)("1. organiser in %s, the attendee 10+ hours away", (orgTz) => {
    it.each(KINDS)("%s: the winner is in both people's hours, inside the organiser's local week", async (kind) => {
      const attTz = farZone(orgTz, JUNE);
      const week = weekContaining(JUNE, orgTz);
      const mon = localMonday(JUNE, orgTz);
      const wed = addDays(mon, 2);
      const organiser: Person = { tz: orgTz, hours: { days: WEEKDAYS, start: "08:00", end: "18:00" } };
      const band = attendeeBand(orgTz, attTz, wed);
      // The attendee likes meetings in their working hours, by their own clock.
      const attendee: Person = {
        tz: attTz,
        hours: band,
        meetingCurve: { peak_start: band.start, peak_end: band.end, falloff_end: hhmm(Math.min(minutesOf(band.end) + 120, 23 * 60 + 45)) },
      };
      // Late in the organiser's day: a poor fit for them, and outside the attendee's hours.
      const live = iso(wall(wed, "16:30", orgTz));
      const x = iso(wall(addDays(mon, 3), "16:30", orgTz));
      // Non-vacuous: neither the live slot nor solve 1's choice suits the attendee.
      expect(inHours(organiser, Date.parse(live)) && !inHours(attendee, Date.parse(live))).toBe(true);
      expect(inHours(organiser, Date.parse(x)) && !inHours(attendee, Date.parse(x))).toBe(true);

      const o = await run(
        { organiser, attendee, week, nowMs: Date.parse(week.start) - 3 * D, live, x },
        kind,
      );
      const w = Date.parse(o.winner);
      expect(inHours(organiser, w), `${kind}: ${o.winner} in the organiser's hours`).toBe(true);
      expect(inHours(attendee, w), `${kind}: ${o.winner} in the attendee's hours`).toBe(true);
      expect(w >= Date.parse(week.start) && w + DURATION * MIN <= Date.parse(week.end), `${kind}: inside the week`).toBe(true);
      expectOneWindowIsOracleLocal(o, orgTz, kind);
    });
  });

  /** Hours on one day of the week, [from, to) of `tz`'s wall clock, and a
   *  meeting curve that peaks over them: the only time the person can meet. */
  function only(tz: string, fromMs: number, toMs: number): Pick<Person, "hours" | "meetingCurve"> {
    const a = local(fromMs, tz);
    const b = local(toMs, tz);
    if (b.date !== a.date || b.time > "23:45") throw new Error(`the band ${a.naive}..${b.naive} wraps midnight in ${tz}`);
    return {
      hours: { days: [WD[a.weekday]!], start: a.time, end: b.time },
      meetingCurve: { peak_start: a.time, peak_end: b.time, falloff_end: hhmm(Math.min(minutesOf(b.time) + 120, 23 * 60 + 45)) },
    };
  }

  // 2. The organiser's DST start.
  const DST_ZONES = ALL_ZONES.filter((z) => springForward(z) !== null);

  describe.each(DST_ZONES)("2. organiser in %s, the window crossing its DST start", (orgTz) => {
    it.each(KINDS)("%s: the one window is the oracle's local time and the length is unchanged", async (kind) => {
      const at = springForward(orgTz)!;
      const week = weekContaining(at, orgTz);
      const ws = Date.parse(week.start);
      const we = Date.parse(week.end);
      expect(offsetMinutes(ws, orgTz), "the window crosses the DST start").not.toBe(offsetMinutes(we - 1, orgTz));
      // The organiser can meet any time and likes the hour from the DST
      // instant best; the attendee (in UTC) can meet only in that hour.
      const organiser: Person = {
        tz: orgTz,
        hours: { days: ALL_DAYS, start: "00:00", end: "23:45" },
        meetingCurve: only(orgTz, at, at + H).meetingCurve!,
      };
      const attendee: Person = { tz: "UTC", ...only("UTC", at, at + H) };
      // The live slot and solve 1's choice a day and some hours off the DST
      // instant, inside the week.
      const away = at - ws > 2 * D ? -D : D;
      const live = iso(at + away + 6 * H);
      const x = iso(at + away + 8 * H);
      expect(Date.parse(live) > ws && Date.parse(x) + DURATION * MIN < we).toBe(true);
      const o = await run({ organiser, attendee, week, nowMs: ws - 3 * D, live, x }, kind);
      const w = Date.parse(o.winner);
      expect(w >= at && w + DURATION * MIN <= at + H, `${kind}: ${o.winner} in the hour after the DST start`).toBe(true);
      // (+ 0: a zero offset may come back as -0.)
      expect(offsetMinutes(w, orgTz) + 0, "the winner is on the new offset").toBe(offsetMinutes(we - 1, orgTz) + 0);
      expectOneWindowIsOracleLocal(o, orgTz, kind);
    });
  });

  // 4. A future week's Monday.
  describe.each(ALL_ZONES)("4. organiser in %s, a meeting on the first day of a week that has not started", (orgTz) => {
    it.each(KINDS)("%s: the Monday meeting is a candidate and the group places it", async (kind) => {
      const attTz = farZone(orgTz, JUNE);
      const week = weekContaining(JUNE, orgTz);
      const mon = localMonday(JUNE, orgTz);
      const organiser: Person = { tz: orgTz, hours: { days: WEEKDAYS, start: "08:00", end: "18:00" } };
      const band = attendeeBand(orgTz, attTz, mon);
      const attendee: Person = {
        tz: attTz,
        hours: band,
        meetingCurve: { peak_start: band.start, peak_end: band.end, falloff_end: hhmm(Math.min(minutesOf(band.end) + 120, 23 * 60 + 45)) },
      };
      const live = iso(wall(mon, "16:30", orgTz));
      const x = iso(wall(addDays(mon, 3), "16:30", orgTz));
      // Non-vacuous: the live slot is on the window's first local day, a day
      // short of the window's start plus the notice.
      expect(local(Date.parse(live), orgTz).date).toBe(mon);
      expect(Date.parse(live) < Date.parse(week.start) + D).toBe(true);
      expect(inHours(organiser, Date.parse(live)) && !inHours(attendee, Date.parse(live))).toBe(true);

      const o = await run({ organiser, attendee, week, nowMs: Date.parse(week.start) - 3 * D, live, x }, kind);
      const w = Date.parse(o.winner);
      expect(inHours(organiser, w), `${kind}: ${o.winner} in the organiser's hours`).toBe(true);
      expect(inHours(attendee, w), `${kind}: ${o.winner} in the attendee's hours`).toBe(true);
      expect(w >= Date.parse(week.start) && w + DURATION * MIN <= Date.parse(week.end), `${kind}: inside the week`).toBe(true);
      expectOneWindowIsOracleLocal(o, orgTz, kind);
    });
  });

  // 3. Off-grid zones.
  describe.each(OFF_GRID_ZONES)("3. organiser in %s (off-grid)", (orgTz) => {
    it.each(KINDS)("%s: the winner is quarter-aligned on the organiser's local grid", async (kind) => {
      const week = weekContaining(JUNE, orgTz);
      const mon = localMonday(JUNE, orgTz);
      const wed = addDays(mon, 2);
      const organiser: Person = { tz: orgTz, hours: { days: WEEKDAYS, start: "09:00", end: "17:00" } };
      // The attendee (in UTC) can meet only in the half hour from the
      // organiser's Wednesday 10:00: in a :45 zone, on no UTC half-hour.
      const open = wall(wed, "10:00", orgTz);
      const attendee: Person = { tz: "UTC", ...only("UTC", open, open + DURATION * MIN) };
      const live = iso(wall(addDays(mon, 1), "16:00", orgTz));
      const x = iso(wall(addDays(mon, 3), "16:00", orgTz));
      const o = await run({ organiser, attendee, week, nowMs: Date.parse(week.start) - 3 * D, live, x }, kind);
      const w = Date.parse(o.winner);
      const l = local(w, orgTz);
      expect(l.date, kind).toBe(wed);
      expect(l.time, `${kind}: ${o.winner} on the organiser's local quarter grid`).toBe("10:00");
      expect(inHours(organiser, w) && inHours(attendee, w)).toBe(true);
      expectOneWindowIsOracleLocal(o, orgTz, kind);
    });
  });
});
