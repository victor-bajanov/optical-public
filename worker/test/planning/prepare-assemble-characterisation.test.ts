import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { assemble, prepareResolveProblem } from "../../src/planning/prepare-problem";
import type { PreparedProblem, PrepareOptions } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { OPTICAL_FIND_KEY, SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { digest, type Digest } from "./prepare-characterisation-digest";

// Group-cost moves, card G4 (internal design notes):
// the tail of prepareResolveProblem becomes `assemble`, so the two-solve
// orchestration can rebuild the problem on the same calendar read. That
// extraction must change nothing. PINNED below was recorded from the code
// BEFORE the extraction and pins every field PreparedProblem had then (the
// built problem included, key order and all), for a week that exercises the
// whole meeting block: promoted meetings, a found (optical_find) one, an
// imminent one, one with an unreadable attendee, one nobody has accepted,
// pins, a deadline, tentative and private events, flag on and off. A red here
// is a behaviour change.
//
// G24 trimmed the checked-in recording (7k lines of JSON) to a sha256 of each
// case's capture plus a readable excerpt (prepare-characterisation-digest.ts):
// the excerpt is compared first, so a red names what moved; the hash then
// catches everything else. The hashes are G4's original recording's, byte for
// byte. To re-pin after a deliberate change, the failing assertion prints the
// new digest.
//
// Flag posture: every case pins GROUP_COST_MOVES_ENABLED="false" (prod's,
// and the suite's), so a case's posture never rides wrangler.toml.

const OWNER = "primary";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const NOW = "2026-05-18T00:00:00.000Z";

/** The fields PreparedProblem had before the extraction. */
const TODAY_KEYS = [
  "kind",
  "problem",
  "callId",
  "homeTz",
  "meetingConfig",
  "weights",
  "solverTasks",
  "solverTasksForProblem",
  "promotedMeetingTaskIds",
  "realDurationByChunkId",
  "priorEvents",
  "externalEvents",
  "meetingWarnings",
  "privateWarnings",
  "providerCalls",
  "busyEvents",
  "meetingICalUIDs",
] as const;

function meeting(
  id: string,
  start: string,
  end: string,
  attendees: Array<{ email: string; responseStatus: string }>,
  extra: Partial<CalendarEvent> = {},
): CalendarEvent {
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

function events(): CalendarEvent[] {
  return [
    // A committed chunk of t-prior: the churn baseline falls back to it.
    {
      id: "ev-prior-0",
      summary: "Prior work",
      start: "2026-05-19T00:00:00.000Z",
      end: "2026-05-19T01:00:00.000Z",
      extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t-prior#0" } },
    },
    { id: "ev-dentist", summary: "Dentist", iCalUID: "uid-dentist", start: "2026-05-21T02:00:00.000Z", end: "2026-05-21T03:00:00.000Z", extendedProperties: {} },
    { id: "ev-tentative", summary: "Maybe lunch", status: "tentative", start: "2026-05-22T01:00:00.000Z", end: "2026-05-22T02:00:00.000Z", extendedProperties: {} },
    { id: "ev-private", summary: "Doctor", private: true, start: "2026-05-22T04:00:00+10:00", end: "2026-05-22T05:00:00+10:00", extendedProperties: {} },
    // Promoted under every policy (a accepted), with b's busy in its mask.
    meeting("m1", "2026-05-20T03:00:00.000Z", "2026-05-20T03:30:00.000Z", [
      { email: "a@x.com", responseStatus: "accepted" },
      { email: "b@x.com", responseStatus: "needsAction" },
    ]),
    // Found by the meeting find: frozen (group_placed).
    meeting("m2", "2026-05-21T04:00:00.000Z", "2026-05-21T05:00:00.000Z", [{ email: "a@x.com", responseStatus: "accepted" }], {
      extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } },
    }),
    // Inside the minimum notice: frozen (imminent_notice).
    meeting("m3", "2026-05-18T05:00:00.000Z", "2026-05-18T05:30:00.000Z", [{ email: "a@x.com", responseStatus: "accepted" }]),
    // An attendee whose free/busy can't be read: frozen with a warning.
    meeting("m4", "2026-05-22T03:00:00.000Z", "2026-05-22T03:30:00.000Z", [{ email: "c@x.com", responseStatus: "accepted" }]),
    // Promoted, three attendees (churn multiplier 3), a 45-minute length.
    meeting("m5", "2026-05-19T23:00:00.000Z", "2026-05-19T23:45:00.000Z", [
      { email: "d@x.com", responseStatus: "accepted" },
      { email: "a@x.com", responseStatus: "tentative" },
      { email: "b@x.com", responseStatus: "accepted" },
    ]),
    // Nobody has accepted: promoted under not_declined, frozen under accepted.
    meeting("m6", "2026-05-22T06:00:00.000Z", "2026-05-22T06:30:00.000Z", [{ email: "e@x.com", responseStatus: "needsAction" }]),
  ];
}

const FREE_BUSY: Record<string, FreeBusyResult> = {
  "a@x.com": { busy: [{ start: "2026-05-20T05:00:00Z", end: "2026-05-20T06:00:00Z" }] },
  "b@x.com": { busy: [{ start: "2026-05-21T23:00:00Z", end: "2026-05-22T00:30:00Z" }] },
  "c@x.com": { error: "notFound" },
  "d@x.com": { busy: [] },
  "e@x.com": { busy: [{ start: "2026-05-22T07:00:00Z", end: "2026-05-22T08:00:00Z" }] },
};

async function insertTask(id: string, body: Record<string, unknown>): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', '2026-05-17T00:00:00Z', '2026-05-17T00:00:00Z')",
  )
    .bind(id, OWNER, JSON.stringify({ id, ...body }))
    .run();
}

async function seedD1(policy?: string): Promise<void> {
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
  await env.DB.prepare("INSERT INTO config_business_hours (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" }))
    .run();
  if (policy !== undefined) {
    await env.DB.prepare("INSERT INTO config_meeting_policy (owner_subject, body) VALUES ('__default__', ?)")
      .bind(JSON.stringify({ attendee_enforcement: policy }))
      .run();
  }
  await insertTask("t-prior", { title: "Prior work", context: "deep", priority: 60, duration_minutes: 60 });
  await insertTask("t-new", { title: "Fresh work", context: "admin", priority: 40, duration_minutes: 30 });
  await insertTask("t-pin", { title: "Pinned call", context: "admin", priority: 70, duration_minutes: 60, pinned_at: "2026-05-19T05:00:00Z" });
  await insertTask("t-dl", {
    title: "Report",
    context: "deep",
    priority: 50,
    duration_minutes: 90,
    deadline: { at: "2026-05-21T07:00:00Z", hard: false },
  });
}

const meetingsOn = {
  GROUP_COST_MOVES_ENABLED: "false",
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
};

interface CharCase {
  name: string;
  envExtra: Record<string, string>;
  opts: PrepareOptions;
  policy?: string;
  /** Run a meetings-on resolve first, so D1 holds meeting rows the case's
   *  own build then reads. */
  presync?: boolean;
  /** A mid-week clock (default NOW, the window start). */
  now?: string;
  /** Per-resolve weights override (args.weightsOverride). */
  weightsOverride?: Record<string, number>;
  /** A two-chunk task, t-two, whose first chunk is on the calendar painted
   *  the done colour (DONE_COLOR_ID "11"), so completedChunkIds is non-empty. */
  doneChunk?: boolean;
}

/** Every case's group-cost posture: off, as in prod (see the header). */
const GROUP_COST_OFF = { GROUP_COST_MOVES_ENABLED: "false" };

const CASES: CharCase[] = [
  { name: "owned meetings off", envExtra: { ...GROUP_COST_OFF, OWNED_MEETINGS_ENABLED: "false" }, opts: { readOnly: false } },
  {
    name: "owned meetings off, rows from an earlier sync",
    envExtra: { ...GROUP_COST_OFF, OWNED_MEETINGS_ENABLED: "false" },
    opts: { readOnly: false },
    presync: true,
  },
  { name: "owned meetings on", envExtra: meetingsOn, opts: { readOnly: false } },
  // The suite's (and dev's) one-hour notice: m3 is no longer imminent, so
  // four meetings are promoted. G4 recorded this as "suite env defaults".
  { name: "owned meetings on, a one-hour notice", envExtra: { ...meetingsOn, MEETING_MIN_NOTICE_MINUTES: "60" }, opts: { readOnly: false } },
  { name: "owned meetings on, policy accepted", envExtra: meetingsOn, opts: { readOnly: false }, policy: "accepted" },
  { name: "owned meetings on, guests' free/busy skipped", envExtra: meetingsOn, opts: { readOnly: true, skipGuestFreeBusy: true } },
  { name: "owned meetings on, tentative is busy", envExtra: { ...meetingsOn, TENTATIVE_IS_BUSY: "true" }, opts: { readOnly: false } },
  {
    name: "owned meetings on, mid-week, a done chunk and a weights override",
    envExtra: { ...meetingsOn, DONE_COLOR_ID: "11" },
    opts: { readOnly: false },
    now: "2026-05-20T01:10:00.000Z",
    weightsOverride: { churn_per_15min_moved: 3, time_of_day_fit_per_15min: 7 },
    doneChunk: true,
  },
];

/** Each case's digest of the pre-extraction recording (G4, 5fe11c42). */
const PINNED: Record<string, Digest> = {
  "owned meetings off": {
    sha256: "2414c2dbae9d1c559b3a94e5486c901552058af862aecbd7401e7f75875b5b58",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-"],
      promoted: [],
      meetingWarnings: [],
      counts: { solverTasks: 4, priorEvents: 1, externalEvents: 9, busyEvents: 8, externalPinned: 8 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings off, rows from an earlier sync": {
    sha256: "d7ebc64eec07a6e7a74bc83460add7c470d4651df55fc04ad28ea83510bdf88a",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-"],
      promoted: [],
      meetingWarnings: [],
      counts: { solverTasks: 10, priorEvents: 1, externalEvents: 9, busyEvents: 8, externalPinned: 8 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on": {
    sha256: "23291b43f33cdb7e7c0fa220df0488403b0649cc52330f13831f51e8be5cd160",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-", "m1 chunks=1 masks=6", "m5 chunks=1 masks=6", "m6 chunks=1 masks=5"],
      promoted: ["m1", "m5", "m6"],
      meetingWarnings: ["Meeting m4: attendee_availability_unknown"],
      counts: { solverTasks: 10, priorEvents: 4, externalEvents: 6, busyEvents: 5, externalPinned: 5 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on, a one-hour notice": {
    sha256: "cf8e81a05ee240d2a6d45d5247f12c51a11bcd542ecb429704a0134e89abf235",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-", "m1 chunks=1 masks=7", "m3 chunks=1 masks=7", "m5 chunks=1 masks=7", "m6 chunks=1 masks=6"],
      promoted: ["m1", "m3", "m5", "m6"],
      meetingWarnings: ["Meeting m4: attendee_availability_unknown"],
      counts: { solverTasks: 10, priorEvents: 5, externalEvents: 5, busyEvents: 4, externalPinned: 4 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on, policy accepted": {
    sha256: "c73b0c30b16f5c04fd1f3a89f6d7893237c4d0f5605d9d8e5133d2488d54c135",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-", "m1 chunks=1 masks=6", "m5 chunks=1 masks=5"],
      promoted: ["m1", "m5"],
      meetingWarnings: ["Meeting m4: attendee_availability_unknown", "Meeting m6: attendee_availability_unknown"],
      counts: { solverTasks: 10, priorEvents: 3, externalEvents: 7, busyEvents: 6, externalPinned: 6 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on, guests' free/busy skipped": {
    sha256: "7e79d7d8109739543721655a69b986e8a7625cb4e68f5e7f30e5e6b5fb2712c1",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-"],
      promoted: [],
      meetingWarnings: ["Meeting m1: attendee_availability_unknown", "Meeting m4: attendee_availability_unknown", "Meeting m5: attendee_availability_unknown", "Meeting m6: attendee_availability_unknown"],
      counts: { solverTasks: 10, priorEvents: 1, externalEvents: 9, busyEvents: 8, externalPinned: 8 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on, tentative is busy": {
    sha256: "3024f5d9d985e31b14e3afdb72c7ea5dedcb588aca0b5fff98596ac46eb010d0",
    excerpt: {
      window: { start: "2026-05-18T10:00:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-", "m1 chunks=1 masks=6", "m5 chunks=1 masks=6", "m6 chunks=1 masks=5"],
      promoted: ["m1", "m5", "m6"],
      meetingWarnings: ["Meeting m4: attendee_availability_unknown"],
      counts: { solverTasks: 10, priorEvents: 4, externalEvents: 6, busyEvents: 6, externalPinned: 6 },
      meetingAttendeesOnRows: false,
    },
  },
  "owned meetings on, mid-week, a done chunk and a weights override": {
    sha256: "1b12ef859b9f6783caff812b823f0295e1f1dc7fea8ce4af897a59eff050412a",
    excerpt: {
      window: { start: "2026-05-20T11:15:00", end: "2026-05-25T10:00:00", tz: "Australia/Sydney" },
      weights: { preferred_day_miss: 40, preferred_time_miss_per_15min: 5, time_of_day_fit_per_15min: 7, churn_per_15min_moved: 3, priority_unit: 1, base_drop_penalty: 200 },
      problemTasks: ["t-prior chunks=1 masks=-", "t-new chunks=1 masks=-", "t-pin chunks=1 masks=-", "t-dl chunks=1 masks=-", "t-two chunks=1 masks=-", "m6 chunks=1 masks=3"],
      promoted: ["m6"],
      meetingWarnings: ["Meeting m4: attendee_availability_unknown"],
      counts: { solverTasks: 11, priorEvents: 3, externalEvents: 8, busyEvents: 7, externalPinned: 7 },
      meetingAttendeesOnRows: false,
    },
  },
};

/** t-two's first chunk, painted done, before the mid-week clock. */
const DONE_CHUNK_EVENT: CalendarEvent = {
  id: "ev-two-0",
  summary: "Two parts",
  start: "2026-05-19T02:00:00.000Z",
  end: "2026-05-19T02:30:00.000Z",
  colorId: "11",
  extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t-two#0" } },
};

function caseEvents(c: CharCase): CalendarEvent[] {
  return c.doneChunk === true ? [...events(), DONE_CHUNK_EVENT] : events();
}

let uuidCounter = 0;

function setUpClock(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  uuidCounter = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(
    () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`,
  );
}

async function prepareCase(c: CharCase, calendar = new MockCalendarProvider({ events: caseEvents(c), freeBusy: FREE_BUSY })): Promise<PreparedProblem> {
  if (c.now !== undefined) vi.setSystemTime(new Date(c.now));
  await seedD1(c.policy);
  if (c.doneChunk === true) {
    await insertTask("t-two", {
      title: "Two parts",
      context: "deep",
      priority: 55,
      chunks: [{ duration_minutes: 30 }, { duration_minutes: 45 }],
      group_policy: { same_day: false, ordered: false },
    });
  }
  if (c.presync === true) {
    await prepareResolveProblem(
      {
        env: { ...env, ...meetingsOn } as typeof env,
        calendar: new MockCalendarProvider({ events: events(), freeBusy: FREE_BUSY }),
        ...WINDOW,
        accountEmail: OWNER,
      },
      { readOnly: false },
    );
  }
  const r = await prepareResolveProblem(
    {
      env: { ...env, ...c.envExtra } as typeof env,
      calendar,
      ...WINDOW,
      accountEmail: OWNER,
      ...(c.weightsOverride !== undefined ? { weightsOverride: c.weightsOverride } : {}),
    },
    c.opts,
  );
  if (r.kind !== "prepared") throw new Error(`expected a prepared problem, got ${r.kind}`);
  return r;
}

/** Every field PreparedProblem had before the extraction, as plain JSON (a
 *  Set as {set:[...]}, a Map as {map:[...entries]}, in their own order). */
function capture(p: PreparedProblem): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of TODAY_KEYS) {
    const v: unknown = p[k];
    out[k] = v instanceof Set ? { set: [...v] } : v instanceof Map ? { map: [...v.entries()] } : v;
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

describe("prepareResolveProblem characterisation (pre-assemble outputs)", () => {
  beforeEach(setUpClock);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("every case is pinned", () => {
    expect(Object.keys(PINNED)).toEqual(CASES.map((c) => c.name));
  });

  for (const c of CASES) {
    it(`${c.name}: the prepared problem is unchanged`, async () => {
      const p = await prepareCase(c);
      for (const k of TODAY_KEYS) expect(Object.keys(p)).toContain(k);
      const got = await digest(capture(p), JSON.stringify(p.problem));
      const want = PINNED[c.name]!;
      expect(got.excerpt).toStrictEqual(want.excerpt);
      expect(got.sha256, `re-pin with ${JSON.stringify(got)}`).toBe(want.sha256);
    });
  }

  it("the cases exercise the meeting block they claim to", () => {
    const pin = (name: string) => PINNED[name]!.excerpt;
    expect(pin("owned meetings off").promoted).toEqual([]);
    // Meeting rows in D1 with the flag off: loaded, then all left out.
    expect(pin("owned meetings off, rows from an earlier sync").promoted).toEqual([]);
    expect(pin("owned meetings off, rows from an earlier sync").counts.solverTasks).toBe(10);
    expect(pin("owned meetings off, rows from an earlier sync").problemTasks).toHaveLength(4);
    // m1, m5 and m6 promoted, each with a mask; m2 found, m3 imminent, m4 unreadable.
    expect(pin("owned meetings on").promoted).toEqual(["m1", "m5", "m6"]);
    expect(pin("owned meetings on").problemTasks.filter((t) => /^m\d .*masks=\d/.test(t))).toHaveLength(3);
    expect(pin("owned meetings on").meetingWarnings).not.toEqual([]);
    // m6 has nobody accepted under the accepted policy.
    // A one-hour notice promotes the imminent m3 too.
    expect(pin("owned meetings on, a one-hour notice").promoted).toEqual(["m1", "m3", "m5", "m6"]);
    expect(pin("owned meetings on, policy accepted").promoted).toEqual(["m1", "m5"]);
    expect(pin("owned meetings on, guests' free/busy skipped").promoted).toEqual([]);
    // The tentative lunch becomes busy time.
    expect(pin("owned meetings on, tentative is busy").counts.busyEvents).toBe(pin("owned meetings on").counts.busyEvents + 1);
    // The mid-week case: t-two's done chunk is left out of the problem, the
    // override reaches the weights, and placement is floored after the start.
    const mid = pin("owned meetings on, mid-week, a done chunk and a weights override");
    expect(mid.problemTasks).toContain("t-two chunks=1 masks=-");
    expect(mid.weights.churn_per_15min_moved).toBe(3);
    expect(mid.window.start).not.toBe(pin("owned meetings on").window.start);
  });
});

/** A calendar that counts every method call made on it. */
function countingCalendar(c: CharCase): { calendar: MockCalendarProvider; calls: () => number } {
  const inner = new MockCalendarProvider({ events: caseEvents(c), freeBusy: FREE_BUSY });
  let n = 0;
  const calendar = new Proxy(inner, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => {
        n += 1;
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    },
  });
  return { calendar, calls: () => n };
}

/** The fields assemble produces, as plain JSON. */
function assembledFields(p: Pick<PreparedProblem, (typeof ASSEMBLED_KEYS)[number]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ASSEMBLED_KEYS) {
    const v: unknown = p[k];
    out[k] = v instanceof Set ? { set: [...v] } : v instanceof Map ? { map: [...v.entries()] } : v;
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

const ASSEMBLED_KEYS = [
  "problem",
  "solverTasksForProblem",
  "promotedMeetingTaskIds",
  "realDurationByChunkId",
  "priorEvents",
  "externalEvents",
  "busyEvents",
  "meetingICalUIDs",
] as const;

describe("assemble: the problem build's tail, re-runnable on the same calendar read", () => {
  beforeEach(setUpClock);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  for (const c of CASES) {
    it(`${c.name}: assemble on the carried inputs reproduces the problem with no provider call`, async () => {
      const { calendar, calls } = countingCalendar(c);
      const p = await prepareCase(c, calendar);
      const before = calls();
      expect(before).toBeGreaterThan(0);
      const { base, meetingInputs, meetingBaseline } = p.assembly;
      const again = assemble(base, meetingInputs, meetingBaseline);
      expect(again).not.toBeInstanceOf(Promise);
      expect(calls()).toBe(before);
      expect(JSON.stringify(again.problem)).toBe(JSON.stringify(p.problem));
      expect(assembledFields(again)).toStrictEqual(assembledFields(p));
      // Re-runnable: a second call sees the same base (nothing accumulated).
      const third = assemble(base, meetingInputs, meetingBaseline);
      expect(assembledFields(third)).toStrictEqual(assembledFields(p));
      expect(calls()).toBe(before);
    });
  }

  it("a meeting held to one window changes that meeting's mask and nothing else", async () => {
    const p = await prepareCase(CASES.find((c) => c.name === "owned meetings on")!);
    const { base, meetingInputs, meetingBaseline } = p.assembly;
    expect(meetingInputs.length).toBeGreaterThan(1);
    const m1 = meetingInputs.find((m) => m.eventId === "m1")!;
    expect(m1.availabilityWindowsISO.length).toBeGreaterThan(1);
    const held = { start: m1.currentStartISO, end: new Date(Date.parse(m1.currentStartISO) + m1.durationMinutes * 60_000).toISOString() };
    const changed = meetingInputs.map((m) => (m.taskId === m1.taskId ? { ...m, availabilityWindowsISO: [held] } : m));

    const before = JSON.stringify(p.problem);
    const r = assemble(base, changed, meetingBaseline);
    // The carried inputs are untouched.
    expect(JSON.stringify(assemble(base, meetingInputs, meetingBaseline).problem)).toBe(before);
    expect(m1.availabilityWindowsISO.length).toBeGreaterThan(1);

    const { tasks: tasksA, ...restA } = p.problem;
    const { tasks: tasksB, ...restB } = r.problem;
    expect(restB).toStrictEqual(restA);
    expect(tasksB.map((t) => t.id)).toEqual(tasksA.map((t) => t.id));
    for (const [i, t] of tasksB.entries()) {
      const was = tasksA[i]!;
      if (t.id !== m1.taskId) {
        expect(t).toStrictEqual(was);
        continue;
      }
      const { availability_windows: wa, ...ra } = was;
      const { availability_windows: wb, ...rb } = t;
      expect(rb).toStrictEqual(ra);
      expect(wb).toHaveLength(1);
      expect(wa!.length).toBeGreaterThan(1);
    }
    const { problem: _a, ...otherA } = assembledFields(p);
    const { problem: _b, ...otherB } = assembledFields(r);
    expect(otherB).toStrictEqual(otherA);
  });
});
