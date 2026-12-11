import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { assemble, prepareResolveProblem } from "../../src/planning/prepare-problem";
import type { PreparedProblem, PrepareOptions } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { OPTICAL_FIND_KEY } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { Env } from "../../src/env";

// Group-cost moves, card G7 (internal design notes,
// G-D9, G-D10, G-D11, G-D12, G-D23, G-D24): with GROUP_COST_MOVES_ENABLED
// (and owned meetings) on, a resolve's meeting block looks up which of its
// meetings' non-declined attendees are Optical users here (one D1 query), and
// every Optical attendee the organiser can read constrains the meeting (their
// hard busy), whatever attendee_enforcement says; every other attendee
// constrains exactly as today (the policy). An Optical attendee the organiser
// can't read is an ordinary one. With the flag off, or in a read-only
// prepare (the find pricing someone), nothing changes.

const OWNER = "primary";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const NOW = "2026-05-18T00:00:00.000Z";

const FRED = "fred@org.test"; // Optical
const JANE = "jane@org.test"; // Optical
const EXT = "ext@else.test"; // not Optical
const EXT2 = "ext2@else.test"; // not Optical

const FRED_BUSY = { start: "2026-05-20T05:00:00.000Z", end: "2026-05-20T06:00:00.000Z" };
const JANE_BUSY = { start: "2026-05-21T01:00:00.000Z", end: "2026-05-21T02:00:00.000Z" };
const EXT_BUSY = { start: "2026-05-19T01:00:00.000Z", end: "2026-05-19T02:00:00.000Z" };
const EXT2_BUSY = { start: "2026-05-19T04:00:00.000Z", end: "2026-05-19T05:00:00.000Z" };

const FREE_BUSY: Record<string, FreeBusyResult> = {
  [FRED]: { busy: [FRED_BUSY] },
  [JANE]: { busy: [JANE_BUSY] },
  [EXT]: { busy: [EXT_BUSY] },
  [EXT2]: { busy: [EXT2_BUSY] },
};

type Att = { email: string; responseStatus?: string; resource?: boolean };

function meeting(id: string, start: string, end: string, attendees: Att[], extra: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id,
    summary: `Meeting ${id}`,
    start,
    end,
    iCalUID: `uid-${id}`,
    organizer: { email: OWNER, self: true },
    attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }, ...attendees],
    extendedProperties: {},
    ...extra,
  } as CalendarEvent;
}

const M_START = "2026-05-20T03:00:00.000Z";
const M_END = "2026-05-20T03:30:00.000Z";

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

async function seedOptical(subject: string, loginEmail = subject): Promise<void> {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env,
    subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
    "google",
    `ps-${subject}`,
    loginEmail,
  );
}

async function seedD1(policy?: string): Promise<void> {
  for (const t of [
    "users",
    "identity_tokens",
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
  await env.DB.prepare("INSERT INTO config_business_hours (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" }))
    .run();
  if (policy !== undefined) {
    await env.DB.prepare("INSERT INTO config_meeting_policy (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ attendee_enforcement: policy }))
      .run();
  }
  await seedOptical(FRED);
  await seedOptical(JANE);
}

const MEETINGS_ON = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEMBERSHIP_ALLOWLIST: "",
  GROUP_COST_MOVES_ENABLED: "false",
};
const GROUP_ON = { ...MEETINGS_ON, GROUP_COST_MOVES_ENABLED: "true" };

interface Run {
  envExtra?: Record<string, string>;
  opts?: PrepareOptions;
  freeBusy?: Record<string, FreeBusyResult>;
  db?: D1Database;
}

async function prepare(events: CalendarEvent[], run: Run = {}): Promise<{ p: PreparedProblem; cal: MockCalendarProvider }> {
  const cal = new MockCalendarProvider({ events, freeBusy: run.freeBusy ?? FREE_BUSY });
  const r = await prepareResolveProblem(
    {
      env: { ...env, ...(run.envExtra ?? GROUP_ON), ...(run.db ? { DB: run.db } : {}) } as Env,
      calendar: cal,
      ...WINDOW,
      accountEmail: OWNER,
    },
    run.opts ?? { readOnly: false },
  );
  if (r.kind !== "prepared") throw new Error(`expected a prepared problem, got ${r.kind}`);
  return { p: r, cal };
}

/** The promoted meeting input for the event `eventId`, if promoted. */
function inputOf(p: PreparedProblem, eventId: string) {
  return p.assembly.meetingInputs.find((m) => m.eventId === eventId);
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

async function verdictOf(eventId: string): Promise<{ ok: boolean; reason: string | null } | null> {
  const row = await env.DB.prepare(
    "SELECT json_extract(body, '$.movable_verdict') AS v FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?",
  )
    .bind(OWNER, eventId)
    .first<{ v: string | null }>();
  return row?.v ? (JSON.parse(row.v) as { ok: boolean; reason: string | null }) : null;
}

function overlaps(a: { start: string; end: string }, b: { start: string; end: string }): boolean {
  return Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);
}

/** A D1 whose prepare() calls are recorded. */
function recordingDb(): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const real = env.DB;
  const db = new Proxy(real, {
    get(t, k) {
      if (k === "prepare") return (s: string) => { sql.push(s); return t.prepare(s); };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db, sql };
}
const isOpticalLookup = (s: string): boolean => s.includes("lower(trim(it.login_email))");

describe("group-cost moves: who constrains a meeting (G-D9, G-D10)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("a meeting nobody has accepted that has an Optical invitee", () => {
    const events = () => [meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }])];

    it("flag off: frozen no_constraining_attendees under the accepted policy, as today", async () => {
      await seedD1("accepted");
      const { p } = await prepare(events(), { envExtra: MEETINGS_ON });
      expect(inputOf(p, "m1")).toBeUndefined();
      expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
      expect(p.group).toBeUndefined();
    });

    it("flag on: movable, constrained by the Optical invitee's hard busy", async () => {
      await seedD1("accepted");
      const { p } = await prepare(events());
      const input = inputOf(p, "m1");
      expect(input).toBeDefined();
      expect(await verdictOf("m1")).toMatchObject({ ok: true, reason: null });
      expect(input!.availabilityWindowsISO.some((w) => overlaps(w, FRED_BUSY))).toBe(false);
      const id = await taskIdOf("m1");
      const rec = p.group!.meetings.get(id)!;
      expect(rec).toMatchObject({
        kind: "ordinary",
        eventId: "m1",
        taskId: id,
        attendees: [FRED],
        optical: [{ email: FRED, subject: FRED }],
        constraining: [FRED],
        churnMultiplier: 1,
        minNoticeMinutes: 1440,
        currentStartISO: M_START,
        currentEndISO: M_END,
        occurrenceKey: `uid-m1|${M_START}`,
        iCalUID: "uid-m1",
        attendeesRead: true,
        stabilityHeld: false,
      });
      expect([...p.group!.groupEligibleTaskIds]).toEqual([id]);
    });
  });

  // FRED needsAction, JANE tentative, EXT accepted, EXT2 needsAction, a
  // declined Optical attendee and a resource. Optical readable attendees
  // always constrain; the others exactly as the policy names them.
  const MIXED: Att[] = [
    { email: FRED, responseStatus: "needsAction" },
    { email: JANE, responseStatus: "tentative" },
    { email: EXT, responseStatus: "accepted" },
    { email: EXT2, responseStatus: "needsAction" },
    { email: "declined@org.test", responseStatus: "declined" },
    { email: "room@resource.test", responseStatus: "accepted", resource: true },
  ];
  const POLICY_CASES: Array<{ policy: string; off: string[]; on: string[] }> = [
    { policy: "accepted", off: [EXT], on: [EXT, FRED, JANE] },
    { policy: "accepted_or_tentative", off: [JANE, EXT], on: [JANE, EXT, FRED] },
    { policy: "not_declined", off: [FRED, JANE, EXT, EXT2], on: [FRED, JANE, EXT, EXT2] },
  ];
  const BUSY_OF: Record<string, { start: string; end: string }> = { [FRED]: FRED_BUSY, [JANE]: JANE_BUSY, [EXT]: EXT_BUSY, [EXT2]: EXT2_BUSY };

  for (const c of POLICY_CASES) {
    it(`policy ${c.policy}: Optical attendees join the policy's set with the flag on (G-D10), only the policy's with it off`, async () => {
      await seedD1(c.policy);
      await seedOptical("declined@org.test");
      const events = [meeting("m1", M_START, M_END, MIXED)];

      const on = await prepare(events);
      const id = await taskIdOf("m1");
      const rec = on.p.group!.meetings.get(id)!;
      expect(rec.constraining).toEqual(c.on);
      expect(rec.optical).toEqual([
        { email: FRED, subject: FRED },
        { email: JANE, subject: JANE },
      ]);
      expect(rec.attendees).toEqual([FRED, JANE, EXT, EXT2]);
      // Four countable attendees (declined and resource excluded).
      expect(rec.churnMultiplier).toBe(4);
      const onMask = inputOf(on.p, "m1")!.availabilityWindowsISO;
      for (const [email, busy] of Object.entries(BUSY_OF)) {
        expect({ email, blocked: !onMask.some((w) => overlaps(w, busy)) }).toEqual({ email, blocked: c.on.includes(email) });
      }

      await seedD1(c.policy);
      await seedOptical("declined@org.test");
      const off = await prepare(events, { envExtra: MEETINGS_ON });
      const offMask = inputOf(off.p, "m1")!.availabilityWindowsISO;
      for (const [email, busy] of Object.entries(BUSY_OF)) {
        expect({ email, blocked: !offMask.some((w) => overlaps(w, busy)) }).toEqual({ email, blocked: c.off.includes(email) });
      }
    });
  }

  it("the row's own attendee_enforcement still names the non-Optical attendees", async () => {
    await seedD1("not_declined");
    const events = [meeting("m1", M_START, M_END, [
      { email: FRED, responseStatus: "needsAction" },
      { email: EXT2, responseStatus: "needsAction" },
    ])];
    await prepare(events); // imports the row
    const id = await taskIdOf("m1");
    await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.attendee_enforcement', 'accepted') WHERE id = ?").bind(id).run();
    const { p } = await prepare(events);
    expect(p.group!.meetings.get(id)!.constraining).toEqual([FRED]);
  });

  describe("an Optical attendee the organiser can't read is an ordinary attendee (G-D9)", () => {
    const UNREADABLE = { ...FREE_BUSY, [FRED]: { error: "notFound" } as FreeBusyResult };

    it("outside the policy: ignored, so a meeting nobody accepted stays frozen", async () => {
      await seedD1("accepted");
      const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }])], { freeBusy: UNREADABLE });
      expect(inputOf(p, "m1")).toBeUndefined();
      expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
      // Recorded nowhere: a frozen ordinary meeting has no group record.
      expect(p.group!.meetings.size).toBe(0);
      expect(p.group!.groupEligibleTaskIds.size).toBe(0);
    });

    it("outside the policy, beside a readable Optical attendee: not priced, does not constrain", async () => {
      await seedD1("accepted");
      const { p } = await prepare(
        [meeting("m1", M_START, M_END, [
          { email: FRED, responseStatus: "needsAction" },
          { email: JANE, responseStatus: "needsAction" },
        ])],
        { freeBusy: UNREADABLE },
      );
      const rec = p.group!.meetings.get(await taskIdOf("m1"))!;
      expect(rec.optical).toEqual([{ email: JANE, subject: JANE }]);
      expect(rec.constraining).toEqual([JANE]);
    });

    it("named by the policy: unreadable freezes the meeting, as today", async () => {
      await seedD1("not_declined");
      const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }])], { freeBusy: UNREADABLE });
      expect(inputOf(p, "m1")).toBeUndefined();
      expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "attendee_availability_unknown" });
    });

    it("a thrown free/busy query reads every attendee as unknown: today's freeze", async () => {
      await seedD1("accepted");
      const cal = new MockCalendarProvider({ events: [meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }])], freeBusy: FREE_BUSY });
      vi.spyOn(cal, "queryFreeBusy").mockRejectedValue(new Error("boom"));
      const r = await prepareResolveProblem({ env: { ...env, ...GROUP_ON } as Env, calendar: cal, ...WINDOW, accountEmail: OWNER }, { readOnly: false });
      expect(r.kind === "prepared" && inputOf(r, "m1")).toBeUndefined();
      expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
    });
  });

  it("a delisted attendee (allow-list set, not on it) is calendar-only", async () => {
    await seedD1("accepted");
    const { p } = await prepare(
      [meeting("m1", M_START, M_END, [
        { email: FRED, responseStatus: "needsAction" },
        { email: JANE, responseStatus: "needsAction" },
      ])],
      { envExtra: { ...GROUP_ON, MEMBERSHIP_ALLOWLIST: JANE } },
    );
    const rec = p.group!.meetings.get(await taskIdOf("m1"))!;
    expect(rec.optical).toEqual([{ email: JANE, subject: JANE }]);
    expect(rec.constraining).toEqual([JANE]);
  });

  it("an address naming the organiser's own account is not priced as an attendee", async () => {
    await seedD1("accepted");
    await seedOptical(OWNER, "me@org.test");
    const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: "me@org.test", responseStatus: "needsAction" }])]);
    expect(inputOf(p, "m1")).toBeUndefined();
    expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
  });

  it("an attendee address in another case is still the Optical account", async () => {
    await seedD1("accepted");
    const shouty = "Fred@ORG.test";
    const { p } = await prepare(
      [meeting("m1", M_START, M_END, [{ email: shouty, responseStatus: "needsAction" }])],
      { freeBusy: { [shouty]: { busy: [FRED_BUSY] } } },
    );
    const rec = p.group!.meetings.get(await taskIdOf("m1"))!;
    expect(rec.optical).toEqual([{ email: shouty, subject: FRED }]);
    expect(rec.constraining).toEqual([shouty]);
    expect(inputOf(p, "m1")!.availabilityWindowsISO.some((w) => overlaps(w, FRED_BUSY))).toBe(false);
  });

  it("one D1 lookup for every meeting's attendees, and one free/busy query", async () => {
    await seedD1("accepted");
    const events = [
      meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }, { email: EXT, responseStatus: "accepted" }]),
      meeting("m2", "2026-05-21T03:00:00.000Z", "2026-05-21T04:00:00.000Z", [{ email: JANE, responseStatus: "accepted" }]),
      meeting("m3", "2026-05-22T03:00:00.000Z", "2026-05-22T04:00:00.000Z", [{ email: EXT2, responseStatus: "accepted" }]),
    ];
    const { db, sql } = recordingDb();
    const cal = new MockCalendarProvider({ events, freeBusy: FREE_BUSY });
    const fb = vi.spyOn(cal, "queryFreeBusy");
    const r = await prepareResolveProblem({ env: { ...env, ...GROUP_ON, DB: db } as Env, calendar: cal, ...WINDOW, accountEmail: OWNER }, { readOnly: false });
    if (r.kind !== "prepared") throw new Error("past");
    expect(sql.filter(isOpticalLookup)).toHaveLength(1);
    expect(fb).toHaveBeenCalledTimes(1);
    expect(r.group!.meetings.size).toBe(3);
    // m3 has no Optical attendee: recorded, but not group-eligible (G-D1).
    const ids = await Promise.all(["m1", "m2", "m3"].map(taskIdOf));
    expect([...r.group!.groupEligibleTaskIds].sort()).toEqual([ids[0], ids[1]].sort());
    expect(r.group!.meetings.get(ids[2]!)!.optical).toEqual([]);
  });

  it("flag off: no Optical lookup at all", async () => {
    await seedD1("accepted");
    const { db, sql } = recordingDb();
    await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "accepted" }])], { envExtra: MEETINGS_ON, db });
    expect(sql.filter(isOpticalLookup)).toHaveLength(0);
  });

  it("group flag on with owned meetings off: today's behaviour (no meeting block, no lookup)", async () => {
    await seedD1("accepted");
    const { db, sql } = recordingDb();
    const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "accepted" }])], {
      envExtra: { ...GROUP_ON, OWNED_MEETINGS_ENABLED: "false" },
      db,
    });
    expect(sql.filter(isOpticalLookup)).toHaveLength(0);
    expect(p.group).toBeUndefined();
  });

  it("a failed Optical lookup degrades to today's constraining set", async () => {
    await seedD1("accepted");
    const real = env.DB;
    const db = new Proxy(real, {
      get(t, k) {
        if (k === "prepare") {
          return (s: string) => {
            if (isOpticalLookup(s)) throw new Error("d1 down");
            return t.prepare(s);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const warn = vi.spyOn(console, "warn");
    const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }])], { db });
    expect(inputOf(p, "m1")).toBeUndefined();
    expect(await verdictOf("m1")).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
    expect(warn.mock.calls.some((c) => String(c[0]).includes("group_optical_lookup_failed"))).toBe(true);
    expect(p.group!.groupEligibleTaskIds.size).toBe(0);
  });

  describe("found meetings (booked by the find)", () => {
    const found = () =>
      meeting("f1", "2026-05-21T04:00:00.000Z", "2026-05-21T05:00:00.000Z", [
        { email: JANE, responseStatus: "accepted" },
        { email: EXT, responseStatus: "needsAction" },
      ], { extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } } });
    /** Someone else's event over f1's second half: f1 is displaced. */
    const clash: CalendarEvent = {
      id: "ev-clash",
      summary: "Clash",
      start: "2026-05-21T04:30:00.000Z",
      end: "2026-05-21T05:30:00.000Z",
      extendedProperties: {},
    };

    async function run(events: CalendarEvent[], envExtra: Record<string, string> = GROUP_ON) {
      const cal = new MockCalendarProvider({ events, freeBusy: FREE_BUSY });
      const fb = vi.spyOn(cal, "queryFreeBusy");
      const r = await prepareResolveProblem({ env: { ...env, ...envExtra } as Env, calendar: cal, ...WINDOW, accountEmail: OWNER }, { readOnly: false });
      if (r.kind !== "prepared") throw new Error("past");
      return { r, fb };
    }

    it("displaced, flag on: still frozen (group_placed), recorded with its participants and its own notice, attendees in the one free/busy query", async () => {
      await seedD1("accepted");
      const { r, fb } = await run([found(), clash], { ...GROUP_ON, FOUND_MEETING_MIN_NOTICE_MINUTES: "120" });
      expect(r.promotedMeetingTaskIds.size).toBe(0);
      expect(await verdictOf("f1")).toMatchObject({ ok: false, reason: "group_placed" });
      expect(fb).toHaveBeenCalledTimes(1);
      expect([...fb.mock.calls[0]![0]].sort()).toEqual([EXT, JANE].sort());
      const id = await taskIdOf("f1");
      expect(r.group!.meetings.get(id)).toMatchObject({
        kind: "found",
        eventId: "f1",
        iCalUID: "uid-f1",
        attendees: [JANE, EXT],
        attendeesRead: true,
        stabilityHeld: false,
        optical: [{ email: JANE, subject: JANE }],
        constraining: [JANE],
        churnMultiplier: 2,
        minNoticeMinutes: 120,
      });
      // Found meetings move only by displacement (G-D6), which G8 detects:
      // never group-eligible for a fit move.
      expect(r.group!.groupEligibleTaskIds.has(id)).toBe(false);
      // The free/busy map is the one the query returned, referenced.
      expect(r.group!.freeBusy.get(JANE)).toEqual({ busy: [JANE_BUSY] });
    });

    it("not displaced: no free/busy call, recorded unread and unpriced", async () => {
      await seedD1("accepted");
      const { r, fb } = await run([found()]);
      expect(fb).not.toHaveBeenCalled();
      expect(r.group!.meetings.get(await taskIdOf("f1"))).toMatchObject({
        kind: "found",
        attendees: [JANE, EXT],
        attendeesRead: false,
        optical: [],
      });
    });

    it("not displaced, beside a movable meeting: the query reads only the movable meeting's attendees", async () => {
      await seedD1("accepted");
      const { r, fb } = await run([found(), meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "accepted" }])]);
      expect(fb).toHaveBeenCalledTimes(1);
      expect(fb.mock.calls[0]![0]).toEqual([FRED]);
      expect(r.group!.meetings.get(await taskIdOf("f1"))!.attendeesRead).toBe(false);
    });

    it("displaced but inside its own notice: not read", async () => {
      await seedD1("accepted");
      // f1 starts 76 h after NOW; a 100 h found-meeting notice holds it.
      const { r, fb } = await run([found(), clash], { ...GROUP_ON, FOUND_MEETING_MIN_NOTICE_MINUTES: "6000" });
      expect(fb).not.toHaveBeenCalled();
      expect(r.group!.meetings.get(await taskIdOf("f1"))!.attendeesRead).toBe(false);
    });

    for (const c of [
      { name: "held (committed-moved 10 minutes ago)", agoMin: 10, held: true },
      { name: "not held (committed-moved 2 hours ago)", agoMin: 120, held: false },
    ]) {
      it(`displaced, commit stability ${c.name}`, async () => {
        await seedD1("accepted");
        await run([found(), clash]); // imports the row
        const id = await taskIdOf("f1");
        await env.DB.prepare("UPDATE tasks SET last_committed_move_at = ? WHERE id = ?")
          .bind(new Date(Date.parse(NOW) - c.agoMin * 60_000).toISOString(), id)
          .run();
        const { r, fb } = await run([found(), clash]);
        const rec = r.group!.meetings.get(id)!;
        expect(rec.stabilityHeld).toBe(c.held);
        expect(rec.attendeesRead).toBe(!c.held);
        expect(fb).toHaveBeenCalledTimes(c.held ? 0 : 1);
      });
    }

    it("flag off: no free/busy call for a found meeting, displaced or not, as today", async () => {
      await seedD1("accepted");
      const { fb } = await run([found(), clash], MEETINGS_ON);
      expect(fb).not.toHaveBeenCalled();
    });
  });

  it("an ordinary meeting's record carries MEETING_MIN_NOTICE_MINUTES", async () => {
    await seedD1("accepted");
    const { p } = await prepare([meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "accepted" }])], {
      envExtra: { ...GROUP_ON, MEETING_MIN_NOTICE_MINUTES: "30" },
    });
    expect(p.group!.meetings.get(await taskIdOf("m1"))!.minNoticeMinutes).toBe(30);
  });

  describe("read-only prepares are today's (G-D24)", () => {
    const events = () => [
      meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }]),
      meeting("f1", "2026-05-21T04:00:00.000Z", "2026-05-21T05:00:00.000Z", [{ email: JANE, responseStatus: "accepted" }], {
        extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } },
      }),
    ];

    it("flag on, readOnly: the same problem as flag off, no lookup, no group record", async () => {
      await seedD1("accepted");
      const { db, sql } = recordingDb();
      const on = await prepare(events(), { opts: { readOnly: true }, db });
      expect(sql.filter(isOpticalLookup)).toHaveLength(0);
      expect(on.p.group).toBeUndefined();
      expect(inputOf(on.p, "m1")).toBeUndefined();
      await seedD1("accepted");
      const off = await prepare(events(), { opts: { readOnly: true }, envExtra: MEETINGS_ON });
      expect(JSON.stringify(on.p.problem)).toBe(JSON.stringify(off.p.problem));
      expect(on.p.meetingWarnings).toEqual(off.p.meetingWarnings);
      expect(on.p.providerCalls).toBe(off.p.providerCalls);
    });
  });

  it("flag off: the prepared problem equals one with the flag unset", async () => {
    await seedD1("accepted");
    const events = [
      meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }, { email: EXT, responseStatus: "accepted" }]),
      meeting("f1", "2026-05-21T04:00:00.000Z", "2026-05-21T05:00:00.000Z", [{ email: JANE, responseStatus: "accepted" }], {
        extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } },
      }),
    ];
    const off = await prepare(events, { envExtra: MEETINGS_ON });
    // Same D1 (the meeting rows the first run imported), flag unset.
    const { GROUP_COST_MOVES_ENABLED: _drop, ...unset } = MEETINGS_ON;
    const baseEnv = { ...env } as Record<string, unknown>;
    delete baseEnv.GROUP_COST_MOVES_ENABLED;
    const cal = new MockCalendarProvider({ events, freeBusy: FREE_BUSY });
    const r = await prepareResolveProblem({ env: { ...baseEnv, ...unset } as unknown as Env, calendar: cal, ...WINDOW, accountEmail: OWNER }, { readOnly: false });
    if (r.kind !== "prepared") throw new Error("past");
    expect(JSON.stringify(r.problem)).toBe(JSON.stringify(off.p.problem));
    expect(r.meetingWarnings).toEqual(off.p.meetingWarnings);
    expect(r.group).toBeUndefined();
  });

  it("logs carry no attendee address or title", async () => {
    await seedD1("accepted");
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); });
    }
    await prepare(
      [meeting("m1", M_START, M_END, [{ email: FRED, responseStatus: "needsAction" }, { email: EXT, responseStatus: "accepted" }])],
      { envExtra: { ...GROUP_ON, DEBUG_LOG: "true" } },
    );
    for (const l of lines) {
      expect(l).not.toContain(FRED);
      expect(l).not.toContain(EXT);
      expect(l).not.toContain("Meeting m1");
    }
  });
});

describe("per-input meeting notice floor (G-D12)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("an input's own minNoticeMinutes floors its earliest_start; the others keep the base floor", async () => {
    await seedD1("accepted");
    const { p } = await prepare(
      [
        meeting("m1", M_START, M_END, [{ email: EXT, responseStatus: "accepted" }]),
        meeting("m2", "2026-05-21T03:00:00.000Z", "2026-05-21T04:00:00.000Z", [{ email: EXT2, responseStatus: "accepted" }]),
      ],
      { envExtra: { ...MEETINGS_ON, MEETING_MIN_NOTICE_MINUTES: "60" } },
    );
    const { base, meetingInputs, meetingBaseline } = p.assembly;
    expect(meetingInputs).toHaveLength(2);
    const id1 = meetingInputs.find((m) => m.eventId === "m1")!.taskId;
    const id2 = meetingInputs.find((m) => m.eventId === "m2")!.taskId;
    const earliest = (prob: PreparedProblem["problem"], id: string) => prob.tasks.find((t) => t.id === id)!.earliest_start;
    // Base floor: placementFloor (NOW) + 60 min, in Sydney local time.
    expect(earliest(p.problem, id1)).toBe("2026-05-18T11:00:00");
    const changed = meetingInputs.map((m) => (m.taskId === id1 ? { ...m, minNoticeMinutes: 180 } : m));
    const again = assemble(base, changed, meetingBaseline);
    expect(earliest(again.problem, id1)).toBe("2026-05-18T13:00:00");
    expect(earliest(again.problem, id2)).toBe(earliest(p.problem, id2));
  });
});
