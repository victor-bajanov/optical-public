import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { engineBudgets, runResolve, type ResolveResult } from "../../src/planning/resolve-internal";
import { solveProblem } from "../../src/engine/engine";
import type { Solution } from "../../src/engine/types";
import type { Problem } from "../../src/planning/solver-contract";
import { commitPlan } from "../../src/planning/commit";
import { participantTagger } from "../../src/group-moves/memo";
import { readGroupMoveConfig } from "../../src/group-moves/config";
import type { GroupMoveDeps } from "../../src/group-moves/place";
import { placeMeeting, type PlacementResult, type PricedOpticalAttendee, type PricedSlot } from "../../src/meeting-placement/place";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult, UpdateEventOptions } from "../../src/providers/calendar-provider";
import { OPTICAL_FIND_KEY, type CalendarEvent } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { at, NO_PROVIDER_WRITES, providerWrites, snapshotAllTables } from "../meeting-placement/placement-fixtures";
import type { Env } from "../../src/env";

// Group-cost meeting moves end to end (card G12; internal design notes
// cost-displacement.md: Goal, G-D19, the test plan's integration bullet and
// the adjudicator's final focus). Everything is real: the meetings sync and
// prepare, the in-process engine for the organiser's solves
// (SOLVER_ENGINE=worker) and for every person's what-ifs, placeGroupMove, the
// placement core, the attendees' read-only prepares, the memo, commit and its
// re-check, D1. Only the providers are fakes (and the attendees' credential
// probe, which would try to refresh their fake grants): one calendar per
// person in a small shared world, where an organiser's move reaches the
// attendees' copies (what the provider's own attendee notification does) and
// free/busy is read off each person's calendar.

const MIN = 60_000;
const plus = (iso: string, minutes: number): string => new Date(Date.parse(iso) + minutes * MIN).toISOString();

/** Mon 2026-05-18 00:00 to Mon 2026-05-25 00:00 Sydney (AEST, no DST in May). */
const WEEK = { windowStart: "2026-05-17T14:00:00.000Z", windowEnd: "2026-05-24T14:00:00.000Z" };
/** Mon 10:00 Sydney. */
const NOW = "2026-05-18T00:00:00.000Z";

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

// ---------------------------------------------------------------------------
// The world: one fake calendar per person.
// ---------------------------------------------------------------------------

type Events = { events: CalendarEvent[] };
const eventsOf = (cal: MockCalendarProvider): CalendarEvent[] => (cal as unknown as Events).events;

/** A person's calendar. Free/busy of anyone in the world is read off that
 *  person's own calendar (accepted, opaque, not cancelled); someone outside
 *  the world reads free. An organiser's notified update moves every
 *  attendee's copy (same iCalUID), as the provider's own notification does;
 *  that is the provider's write, not Optical's, so it is not recorded on the
 *  attendee's calendar. */
class WorldCalendar extends MockCalendarProvider {
  freeBusyReads = 0;
  constructor(
    private readonly world: World,
    readonly owner: string,
    events: CalendarEvent[],
  ) {
    super({ events });
  }

  override async queryFreeBusy(ids: string[], _window: { start: string; end: string }): Promise<Map<string, FreeBusyResult>> {
    this.freeBusyReads++;
    return new Map(ids.map((id) => [id, { busy: this.world.busyOf(id) }]));
  }

  /** Every update with its options, in call order. */
  readonly writes: { eventId: string; changes: Partial<CalendarEvent>; opts?: UpdateEventOptions }[] = [];

  override async updateEvent(eventId: string, changes: Partial<CalendarEvent>, opts?: UpdateEventOptions): Promise<void> {
    const before = eventsOf(this).find((e) => e.id === eventId);
    this.writes.push({ eventId, changes, ...(opts !== undefined ? { opts } : {}) });
    await super.updateEvent(eventId, changes, opts);
    // Both real providers merge private extended properties on a patch
    // (Google's PATCH merges the map, Graph writes each property by id); the
    // base mock replaces the whole object.
    const patched = changes.extendedProperties;
    if (before !== undefined && patched !== undefined) {
      const box = this as unknown as Events;
      box.events = box.events.map((e) =>
        e.id === eventId
          ? {
              ...e,
              extendedProperties: {
                ...before.extendedProperties,
                ...patched,
                private: { ...before.extendedProperties?.private, ...patched.private },
              },
            }
          : e,
      );
    }
    const ev = eventsOf(this).find((e) => e.id === eventId);
    if (opts?.notifyAttendees === true && ev?.iCalUID !== undefined && ev.organizer?.self === true) {
      this.world.propagate(this.owner, ev.iCalUID, changes);
    }
  }
}

class World {
  readonly cals = new Map<string, WorldCalendar>();
  add(owner: string, events: CalendarEvent[]): WorldCalendar {
    const cal = new WorldCalendar(this, owner, events);
    this.cals.set(owner, cal);
    return cal;
  }
  cal(owner: string): WorldCalendar {
    const c = this.cals.get(owner);
    if (!c) throw new Error(`no calendar for ${owner}`);
    return c;
  }
  busyOf(address: string): { start: string; end: string }[] {
    const cal = this.cals.get(address);
    if (!cal) return [];
    return eventsOf(cal)
      .filter((e) => e.status !== "cancelled")
      .filter((e) => e.attendees?.find((a) => a.self)?.responseStatus !== "declined")
      .map((e) => ({ start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString() }));
  }
  propagate(from: string, iCalUID: string, changes: Partial<CalendarEvent>): void {
    for (const [owner, cal] of this.cals) {
      if (owner === from) continue;
      const box = cal as unknown as Events;
      box.events = box.events.map((e) => (e.iCalUID === iCalUID ? { ...e, ...changes } : e));
    }
  }
}

// ---------------------------------------------------------------------------
// D1.
// ---------------------------------------------------------------------------

async function seedOptical(subject: string): Promise<void> {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env,
    subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
    "google",
    `ps-${subject}`,
    subject,
  );
}

async function resetD1(): Promise<void> {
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
  await env.DB.prepare("INSERT INTO config_business_hours (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" }))
    .run();
}

/** The person's own meeting fit curve (the default peaks 09:00 to 12:00). */
async function meetingCurve(subject: string, peakStart: string, peakEnd: string, falloffEnd: string): Promise<void> {
  await env.DB.prepare("INSERT INTO config_contexts (owner_subject, context, body) VALUES (?, 'meeting', ?)")
    .bind(
      subject,
      JSON.stringify({
        context: "meeting",
        fit_curve: { peak_start: peakStart, peak_end: peakEnd, falloff_end: falloffEnd },
        max_minutes_per_day: null,
        max_contiguous_minutes: null,
        over_daily_cap_penalty_per_15min: 0,
        over_streak_cap_penalty_per_15min: 0,
      }),
    )
    .run();
}

async function insertTask(owner: string, id: string, body: Record<string, unknown>, status = "committed"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-05-16T00:00:00Z', '2026-05-16T00:00:00Z')",
  )
    .bind(id, owner, JSON.stringify({ id, ...body }), status)
    .run();
}

async function meetingTaskId(owner: string, eventId: string): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT id FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?",
  )
    .bind(owner, eventId)
    .first<{ id: string }>();
  if (!row) throw new Error(`no task for ${eventId}`);
  return row.id;
}

async function memoOf(owner: string, eventId: string): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare(
    "SELECT json_extract(body, '$.group_placement') AS v FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?",
  )
    .bind(owner, eventId)
    .first<{ v: string | null }>();
  return row?.v ? (JSON.parse(row.v) as Record<string, unknown>) : null;
}

interface AuditRow { subject: string | null; actor: string | null; action: string; source: string }
const audit = async (): Promise<AuditRow[]> =>
  (await env.DB.prepare("SELECT subject, actor, action, source FROM audit_log ORDER BY rowid").all<AuditRow>()).results;

const solverCallCount = async (): Promise<number> =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM solver_calls").first<{ n: number }>())!.n;

// ---------------------------------------------------------------------------
// Events.
// ---------------------------------------------------------------------------

/** A meeting `organiser` organises, as each attendee's calendar holds it. */
function meetingCopy(
  holder: string,
  m: { id: string; uid: string; title: string; organiser: string; attendees: string[]; start: string; minutes: number; extra?: Partial<CalendarEvent> },
): CalendarEvent {
  const people = [m.organiser, ...m.attendees];
  return {
    id: holder === m.organiser ? m.id : `${m.id}@${holder}`,
    iCalUID: m.uid,
    summary: m.title,
    start: m.start,
    end: plus(m.start, m.minutes),
    organizer: holder === m.organiser ? { email: m.organiser, self: true } : { email: m.organiser },
    attendees: people.map((email) => ({ email, responseStatus: "accepted", ...(email === holder ? { self: true } : {}) })),
    extendedProperties: {},
    ...(m.extra ?? {}),
  } as CalendarEvent;
}

/** Someone else's event the holder accepted: hard busy for them. */
function commitment(holder: string, id: string, start: string, end: string): CalendarEvent {
  return {
    id,
    summary: "Standing commitment",
    start,
    end,
    organizer: { email: "ops@else.test" },
    attendees: [
      { email: holder, self: true, responseStatus: "accepted" },
      { email: "ops@else.test", responseStatus: "accepted" },
    ],
    extendedProperties: {},
  } as CalendarEvent;
}

/** Hard busy over 09:00 to 17:00 of each listed local day, except the holes
 *  (local "HH:MM" pairs). */
function busyDays(holder: string, days: Record<string, [string, string][]>): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  for (const [day, holes] of Object.entries(days)) {
    let from = "09:00";
    const sorted = [...holes].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [s, e] of [...sorted, ["17:00", "17:00"] as [string, string]]) {
      if (s > from) out.push(commitment(holder, `busy-${holder}-${day}-${from}`, at(`${day}T${from}:00`), at(`${day}T${s}:00`)));
      if (e > from) from = e;
    }
  }
  return out;
}

/** One of the person's own scheduled task chunks (movable for them). */
function chunk(taskId: string, start: string, minutes: number): CalendarEvent {
  return {
    id: `chunk-${taskId}`,
    summary: "Deep work",
    start,
    end: plus(start, minutes),
    extendedProperties: { private: { scheduler_chunk_id: `${taskId}#0` } },
  } as CalendarEvent;
}

// ---------------------------------------------------------------------------
// Running.
// ---------------------------------------------------------------------------

const MEETINGS_ON = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEETING_COMMIT_STABILITY_MINUTES: "60",
  MEMBERSHIP_ALLOWLIST: "",
  DELEGATION_ENABLED: "false",
  SOLVER_ENGINE: "worker",
  GROUP_COST_MOVES_ENABLED: "false",
};
const GROUP_ON = { ...MEETINGS_ON, GROUP_COST_MOVES_ENABLED: "true" };

type Ok = Extract<ResolveResult, { kind: "ok" }>;
function ok(result: ResolveResult): Ok {
  if (result.kind !== "ok") throw new Error(`expected an ok resolve, got ${result.kind}: ${JSON.stringify(result)}`);
  return result;
}

/** The real placement core, its results kept. */
function realCore(world: World) {
  const results: PlacementResult[] = [];
  const deps: GroupMoveDeps = {
    // The attendees' stored grants are fakes: a probe would refresh them.
    probeCredential: async () => {},
    calendarFor: async (_env, subject) => world.cal(subject),
    place: async (e, req, d) => {
      const r = await placeMeeting(e, req, d);
      results.push(r);
      return r;
    },
  };
  return { deps, results };
}

async function resolveFor(world: World, organiser: string, flags: Record<string, string>, deps?: GroupMoveDeps) {
  return ok(
    await runResolve({
      env: { ...env, ...flags } as Env,
      calendar: world.cal(organiser),
      ...WEEK,
      accountEmail: organiser,
      trigger: "webhook",
      ...(deps !== undefined ? { groupMoveDeps: deps } : {}),
    }),
  );
}

async function plannedStart(result: Ok, owner: string, eventId: string): Promise<string | undefined> {
  const id = await meetingTaskId(owner, eventId);
  return result.body.schedule.find((e) => e.task_id === id)?.start;
}

/** Commit as the routes do under `flags` (GROUP_COST_MOVES_ENABLED read the
 *  way the resolve reads it, G23). */
async function commit(world: World, organiser: string, planHash: string, flags: Record<string, string> = GROUP_ON) {
  return commitPlan(env.DB, world.cal(organiser), planHash, organiser, {
    participantTag: participantTagger(env),
    groupMovesEnabled: readGroupMoveConfig({ ...env, ...flags } as Env).enabled,
  });
}

const organiserEntry = (slot: PricedSlot, email: string): PricedOpticalAttendee =>
  slot.attendees.find((a): a is PricedOpticalAttendee => a.kind === "optical" && a.email === email)!;

// ---------------------------------------------------------------------------
// the operator's example.
// ---------------------------------------------------------------------------

const A = "a@org.test";
const BS = ["b1@org.test", "b2@org.test", "b3@org.test", "b4@org.test", "b5@org.test"];
const EXT = "guest@else.test";

/** The hand-booked meeting: Wed 13:00 to 13:30 Sydney. */
const LIVE = at("2026-05-20T13:00:00");
/** Where the organiser's own solve sends it once displaced: the one slot
 *  every attendee's free/busy leaves, Wed 14:00, in the organiser's peak. */
const X = at("2026-05-20T14:00:00");
/** Where the group sends it: Wed 11:30, inside every attendee's peak and
 *  over each attendee's own movable chunk, so outside today's mask. */
const Y = at("2026-05-20T11:30:00");


const TEAM = { id: "team", uid: "uid-team@org.test", title: "Team sync", organiser: A, attendees: [...BS, EXT], start: LIVE, minutes: 30 };
const PEOPLE = [A, ...BS, EXT];

/** Each attendee's own free half-hour on Wednesday morning, a different one
 *  each: free for them, busy for the others, so in no common mask. Their
 *  chunk at Y can move there. */
const OWN_HOLES: [string, string][] = [["09:00", "09:30"], ["09:30", "10:00"], ["10:00", "10:30"], ["10:30", "11:00"], ["11:00", "11:30"]];

/** the operator's world. A organises the meeting at LIVE with five Optical
 *  colleagues and one external guest. `blocked`: an invite A can't decline
 *  has landed on it. `found`: the meeting find booked it (optical_find). */
async function victorsWorld(opts: { blocked: boolean; found?: boolean }): Promise<World> {
  await resetD1();
  for (const s of [A, ...BS]) await seedOptical(s);
  // The organiser likes meetings straight after lunch; the attendees keep the
  // default curve (09:00 to 12:00).
  await meetingCurve(A, "13:00", "15:00", "17:00");
  const world = new World();
  world.add(A, [
    meetingCopy(A, { ...TEAM, ...(opts.found ? { extra: { extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } } } } : {}) }),
    ...(opts.blocked ? [commitment(A, "board", LIVE, plus(LIVE, 60))] : []),
  ]);
  for (const [i, b] of BS.entries()) {
    const taskId = `deep-${i + 1}`;
    await insertTask(b, taskId, { title: "Deep work", context: "deep", priority: 50, duration_minutes: 30, earliest_start: "2026-05-18T00:00:00" });
    world.add(b, [
      meetingCopy(b, TEAM),
      chunk(taskId, Y, 30),
      ...busyDays(b, {
        "2026-05-18": [],
        "2026-05-19": [],
        "2026-05-20": [OWN_HOLES[i]!, ["11:30", "12:00"], ["13:00", "13:30"], ["14:00", "14:30"]],
        "2026-05-21": [],
        "2026-05-22": [],
      }),
    ]);
  }
  return world;
}

const overlaps = (busy: { start: string; end: string }[], start: string, end: string): boolean =>
  busy.some((b) => Date.parse(b.start) < Date.parse(end) && Date.parse(start) < Date.parse(b.end));

/** The time moves of `eventId` written to the calendar (not tag writes). */
const timeMoves = (cal: WorldCalendar, eventId: string) => cal.writes.filter((w) => w.eventId === eventId && w.changes.start !== undefined);

const startOn = (cal: WorldCalendar, eventId: string): string => new Date(eventsOf(cal).find((e) => e.id === eventId)!.start).toISOString();

const cost = (slot: PricedSlot, email: string): number => {
  const p = organiserEntry(slot, email);
  return p.fit + p.churn;
};

/** Every console line from here until the test restores its mocks. */
function captureLogs(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    });
  }
  return lines;
}

/** The JSON log lines whose msg is `msg`. */
function logged(lines: string[], msg: string): Record<string, unknown>[] {
  return lines.flatMap((l) => {
    try {
      const o = JSON.parse(l) as Record<string, unknown>;
      return o.msg === msg ? [o] : [];
    } catch {
      return [];
    }
  });
}

/** Rows added or removed between two snapshotAllTables() calls. */
function changedRows(before: Record<string, string[]>, after: Record<string, string[]>): { table: string; row: Record<string, unknown> }[] {
  const out: { table: string; row: Record<string, unknown> }[] = [];
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[table] ?? []);
    const a = new Set(after[table] ?? []);
    for (const r of a) if (!b.has(r)) out.push({ table, row: JSON.parse(r) as Record<string, unknown> });
    for (const r of b) if (!a.has(r)) out.push({ table, row: JSON.parse(r) as Record<string, unknown> });
  }
  return out;
}

/** Every column naming whose row it is, across the schema. */
const OWNER_COLUMNS = ["owner_subject", "subject", "owner", "account_email", "actor_subject", "credential_subject"];

// ---------------------------------------------------------------------------
// Two organisers (G-D19).
// ---------------------------------------------------------------------------

const ANN = "ann@org.test";
const BEN = "ben@org.test";
/** Ann's meeting with Ben, at Wed 10:00: Ben's peak, off Ann's. */
const MA = { id: "ma", uid: "uid-ma@org.test", title: "Ann's sync", organiser: ANN, attendees: [BEN], start: at("2026-05-20T10:00:00"), minutes: 30 };
/** Ben's meeting with Ann, at Thu 14:00: Ann's peak, off Ben's. */
const MB = { id: "mb", uid: "uid-mb@org.test", title: "Ben's sync", organiser: BEN, attendees: [ANN], start: at("2026-05-21T14:00:00"), minutes: 30 };
const MEETING_OF: Record<string, string> = { [ANN]: "ma", [BEN]: "mb" };

/** Each organiser prefers the slot the other's meeting is in: Ann likes
 *  meetings after lunch, Ben (the default curve) in the morning. */
async function twoOrganisers(): Promise<World> {
  await resetD1();
  for (const s of [ANN, BEN]) await seedOptical(s);
  await meetingCurve(ANN, "13:00", "15:00", "17:00");
  const world = new World();
  world.add(ANN, [meetingCopy(ANN, MA), meetingCopy(ANN, MB)]);
  world.add(BEN, [meetingCopy(BEN, MA), meetingCopy(BEN, MB)]);
  return world;
}

interface Round {
  organiser: string;
  live: string;
  planned: string | undefined;
  committed: boolean;
  /** This round's `group_move` line, if the resolve had a candidate. */
  groupMove: Record<string, unknown> | undefined;
}

const ROUND_GAP_MIN = 120; // past the 60-minute stability hold and memo reuse

/** `n` resolves 2 h apart, organisers alternating (Ann first), each a webhook
 *  resolve of the organiser's own week; with `accept`, a plan that moves the
 *  organiser's meeting is committed (the organiser accepts it). */
async function rounds(world: World, flags: Record<string, string>, n: number, accept: boolean): Promise<Round[]> {
  const lines = captureLogs();
  const out: Round[] = [];
  for (let i = 0; i < n; i++) {
    vi.setSystemTime(new Date(Date.parse(NOW) + i * ROUND_GAP_MIN * MIN));
    const organiser = i % 2 === 0 ? ANN : BEN;
    const ev = MEETING_OF[organiser]!;
    const live = startOn(world.cal(organiser), ev);
    lines.length = 0;
    const r = await resolveFor(world, organiser, flags, realCore(world).deps);
    const planned = await plannedStart(r, organiser, ev);
    const moves = planned !== undefined && planned !== live;
    if (accept && moves) expect((await commit(world, organiser, r.planHash, flags)).status).toBe(200);
    out.push({ organiser, live, planned, committed: accept && moves, groupMove: logged(lines, "group_move")[0] });
  }
  return out;
}

const totalMoves = (world: World): Record<string, number> => ({
  ma: timeMoves(world.cal(ANN), "ma").length,
  mb: timeMoves(world.cal(BEN), "mb").length,
});

describe("group-cost moves, integration (G12)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("the operator's example: a hand-booked meeting, five Optical attendees and a guest, displaced by an invite", () => {
    it("the premise: X is the one slot inside today's mask, and Y is outside it (every attendee's free/busy is busy there)", async () => {
      const world = await victorsWorld({ blocked: true });
      for (const b of [...BS, EXT]) expect(overlaps(world.busyOf(b), X, plus(X, 30))).toBe(false);
      for (const b of BS) expect(overlaps(world.busyOf(b), Y, plus(Y, 30))).toBe(true);
      // The organiser's own calendar is free at both; the invite covers LIVE.
      expect(overlaps(world.busyOf(A), X, plus(X, 30))).toBe(false);
      expect(overlaps(world.busyOf(A), Y, plus(Y, 30))).toBe(false);
      expect(overlaps(world.busyOf(A), LIVE, plus(LIVE, 30))).toBe(true);
    });

    it("flag off (today): the organiser's own solve sends it to X, and nothing is priced", async () => {
      const world = await victorsWorld({ blocked: true });
      const core = realCore(world);
      const r = await resolveFor(world, A, MEETINGS_ON, core.deps);
      expect(await plannedStart(r, A, "team")).toBe(X);
      expect(core.results).toEqual([]);
      expect(await audit()).toEqual([]);
      expect(await solverCallCount()).toBe(1);
      expect(await memoOf(A, "team")).toBeNull();
    });

    it("flag on: the group's slot Y, worse for the organiser alone and better for the group; the plan carries it and commit moves the event", async () => {
      const world = await victorsWorld({ blocked: true });
      const core = realCore(world);
      const r = await resolveFor(world, A, GROUP_ON, core.deps);
      expect(await plannedStart(r, A, "team")).toBe(Y);
      expect(r.body.dropped).toEqual([]);
      expect(r.body.warnings ?? []).toEqual([]);

      // One placement, every Optical person priced exactly on their own week,
      // the guest calendar-only.
      expect(core.results).toHaveLength(1);
      const placed = core.results[0]!;
      expect(placed.certified).toBe(true);
      expect(placed.degraded).toEqual([]);
      expect(placed.options.map((o) => o.start)).toEqual([Y, X]);
      const [atY, atX] = placed.options as [PricedSlot, PricedSlot];
      for (const o of placed.options) {
        expect(o.attendees.map((p) => p.email)).toEqual(PEOPLE);
        expect(o.attendees.find((p) => p.email === EXT)).toMatchObject({ kind: "calendar_only" });
        for (const p of [A, ...BS]) expect(organiserEntry(o, p).source).toBe("exact");
      }
      // Worse for the organiser alone: the solve 1 answer X is the organiser's
      // cheapest, Y costs them more fit and more churn.
      expect(cost(atY, A)).toBeGreaterThan(cost(atX, A));
      expect(organiserEntry(atY, A).normalised).toBeGreaterThan(organiserEntry(atX, A).normalised);
      // Better for the group, and for each attendee: at Y they move a chunk
      // into their own free half-hour; at X they meet off their peak.
      expect(atY.total).toBeLessThan(atX.total);
      for (const b of BS) expect(cost(atY, b)).toBeLessThan(cost(atX, b));

      // Two solves (two solver_calls rows), one group_move audit row and one
      // read row per Optical attendee.
      expect(await solverCallCount()).toBe(2);
      expect(await audit()).toEqual([
        { subject: A, actor: A, action: "group_move", source: "webhook" },
        ...BS.map((b) => ({ subject: b, actor: A, action: "group_move_attendee_read", source: "webhook" })),
      ]);
      const memo = await memoOf(A, "team");
      expect(memo).toMatchObject({ kind: "displaced", from: LIVE, to: Y, certified: true, attendees: 6, optical: 5 });
      expect(memo).not.toHaveProperty("committed_at");

      // Commit: the re-check passes (the attendees' busy at Y is what the
      // decision saw), the event moves, attendees are notified.
      const cal = world.cal(A);
      const attendeesBefore = (await cal.getEvent("team"))!.attendees;
      const c = await commit(world, A, r.planHash);
      expect(c.status).toBe(200);
      expect(timeMoves(cal, "team")).toEqual([{ eventId: "team", changes: { start: Y, end: plus(Y, 30) }, opts: { notifyAttendees: true } }]);
      const after = (await cal.getEvent("team"))!;
      expect(after.attendees).toEqual(attendeesBefore);
      expect(after.organizer).toEqual({ email: A, self: true });
      // The provider told the attendees: their copies are at Y.
      for (const b of BS) expect(startOn(world.cal(b), `team@${b}`)).toBe(Y);
      // committed_at is the fit cool-down's clock: a displacement never sets it.
      const settled = await memoOf(A, "team");
      expect(settled).toMatchObject({ kind: "displaced", to: Y });
      expect(settled).not.toHaveProperty("committed_at");
    });

    it("a found meeting (optical_find) displaced the same way: the group's slot, stamp, attendees and verdict kept", async () => {
      const world = await victorsWorld({ blocked: true, found: true });
      const core = realCore(world);
      const r = await resolveFor(world, A, GROUP_ON, core.deps);
      expect(await plannedStart(r, A, "team")).toBe(Y);
      expect(core.results).toHaveLength(1);
      expect(core.results[0]!.options[0]!.start).toBe(Y);
      const verdict = await env.DB.prepare(
        "SELECT json_extract(body, '$.movable_verdict.reason') AS reason, json_extract(body, '$.movable_verdict.ok') AS ok FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = 'team'",
      )
        .bind(A)
        .first<{ reason: string; ok: number }>();
      expect(verdict).toEqual({ reason: "group_placed", ok: 0 });

      const cal = world.cal(A);
      const attendeesBefore = (await cal.getEvent("team"))!.attendees;
      expect((await commit(world, A, r.planHash)).status).toBe(200);
      expect(timeMoves(cal, "team")).toEqual([{ eventId: "team", changes: { start: Y, end: plus(Y, 30) }, opts: { notifyAttendees: true } }]);
      const after = (await cal.getEvent("team"))!;
      expect(after.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
      expect(after.attendees).toEqual(attendeesBefore);
      for (const b of BS) expect(startOn(world.cal(b), `team@${b}`)).toBe(Y);
      expect(await memoOf(A, "team")).not.toHaveProperty("committed_at");
    });

    it("nothing is written to any attendee: no D1 row, event, tag, sync token, verdict, plan, solver_calls row or mail; only the audit rows of the reads on their credentials", async () => {
      const world = await victorsWorld({ blocked: true });
      const before = await snapshotAllTables();
      const core = realCore(world);
      const fetches = BS.map((b) => vi.spyOn(world.cal(b), "fetchEventsInWindow"));
      const r = await resolveFor(world, A, GROUP_ON, core.deps);
      expect(await plannedStart(r, A, "team")).toBe(Y);
      expect((await commit(world, A, r.planHash)).status).toBe(200);
      const after = await snapshotAllTables();

      // The fixture exercises what it claims: every attendee's week was read
      // (once, without a sync token) and priced.
      for (const f of fetches) {
        expect(f).toHaveBeenCalledTimes(1);
        expect(f.mock.calls[0]![2]).toEqual({ syncToken: false });
      }
      expect(core.results[0]!.waves).toBeGreaterThan(0);

      // D1: every row the resolve and commit changed is the organiser's, but
      // the audit rows recording the reads on each attendee's credential
      // (plan, "Audit, limits, credential routing").
      const changes = changedRows(before, after);
      expect(changes.length).toBeGreaterThan(0);
      const attendeeRows = changes.filter(({ row }) => OWNER_COLUMNS.some((c) => typeof row[c] === "string" && BS.includes(row[c] as string)));
      expect(attendeeRows.map(({ table, row }) => ({ table, subject: row.subject, actor: row.actor, action: row.action })).sort((x, y) => String(x.subject).localeCompare(String(y.subject)))).toEqual(
        BS.map((b) => ({ table: "audit_log", subject: b, actor: A, action: "group_move_attendee_read" })),
      );
      // Nor does any other changed row name an attendee in an owner column
      // or anywhere else (a plan, a solver_calls row, a sync token, a mail
      // counter or a pending action would).
      for (const { table, row } of changes) {
        if (table === "audit_log") continue;
        for (const c of OWNER_COLUMNS) if (typeof row[c] === "string") expect(row[c]).toBe(A);
      }
      for (const table of ["calendar_sync", "proposed_plans", "solver_calls", "pending_actions"]) {
        for (const { row } of changes.filter((x) => x.table === table)) expect(JSON.stringify(row)).not.toMatch(/b[1-5]@org\.test/);
      }
      // The attendees' own task rows (and their verdict stamps) are untouched.
      for (const b of BS) {
        expect(after.tasks!.filter((t) => t.includes(`"owner_subject":"${b}"`))).toEqual(before.tasks!.filter((t) => t.includes(`"owner_subject":"${b}"`)));
      }

      // Calendars: nothing written to any attendee's (the move reached their
      // copies through the provider's own notification, not a write of ours).
      for (const b of BS) {
        expect(providerWrites(world.cal(b))).toEqual(NO_PROVIDER_WRITES);
        expect(world.cal(b).writes).toEqual([]);
      }
    });

    it("no line the group path logs names the meeting or anyone in it", async () => {
      const world = await victorsWorld({ blocked: true });
      const lines = captureLogs();
      const r = await resolveFor(world, A, GROUP_ON, realCore(world).deps);
      expect(await plannedStart(r, A, "team")).toBe(Y);
      await commit(world, A, r.planHash);
      const group = lines.filter((l) => l.includes("group_move"));
      expect(logged(lines, "group_move")).toEqual([expect.objectContaining({ kind: "displaced", outcome: "move", attendees: 6, optical: 5 })]);
      for (const l of group) {
        expect(l).not.toContain(TEAM.title);
        for (const p of PEOPLE) expect(l).not.toContain(p);
      }
    });
  });

  describe("a resolve with no candidate", () => {
    it("does one solve and writes no audit row: no placement, no attendee read, no memo", async () => {
      const world = await victorsWorld({ blocked: false });
      const core = realCore(world);
      const fetches = BS.map((b) => vi.spyOn(world.cal(b), "fetchEventsInWindow"));
      const lines = captureLogs();
      const r = await resolveFor(world, A, GROUP_ON, core.deps);
      expect(await plannedStart(r, A, "team")).toBe(LIVE);
      expect(await solverCallCount()).toBe(1);
      expect(await audit()).toEqual([]);
      expect(core.results).toEqual([]);
      for (const f of fetches) expect(f).not.toHaveBeenCalled();
      expect(world.cal(A).freeBusyReads).toBe(1); // the prepare's, as today
      expect(await memoOf(A, "team")).toBeNull();
      expect(logged(lines, "group_move")).toEqual([]);
    });
  });

  describe("two organisers whose meetings each prefer the other's slot (G-D19)", () => {
    const ROUNDS = 8; // 14 hours, four resolves each

    it("the premise: alone, each organiser moves their meeting toward the other's slot, at the other's expense", async () => {
      const world = await twoOrganisers();
      const log = await rounds(world, MEETINGS_ON, 2, true);
      expect(log.map((r) => r.committed)).toEqual([true, true]);
      // Ann's moves later in the day, toward her afternoon peak; Ben's earlier,
      // toward his morning one.
      expect(Date.parse(log[0]!.planned!)).toBeGreaterThan(Date.parse(MA.start));
      expect(Date.parse(log[1]!.planned!)).toBeLessThan(Date.parse(MB.start));
    });

    it("flag on: one group move each, then every repeated proposal is held by the fit cool-down, unpriced; each move needed an accept", async () => {
      const world = await twoOrganisers();
      const log = await rounds(world, GROUP_ON, ROUNDS, true);
      // Rounds 0 and 1: each organiser's solve proposes a fit move, the group
      // prices it, and the organiser accepts the plan that carries it.
      expect(log[0]).toMatchObject({ organiser: ANN, committed: true, groupMove: { kind: "fit", outcome: "move" } });
      expect(log[1]).toMatchObject({ organiser: BEN, committed: true, groupMove: { kind: "fit", outcome: "move" } });
      // After that nothing moves. Each organiser's solve keeps proposing (their
      // peak is still elsewhere): the cool-down holds it before any pricing.
      for (const r of log.slice(2)) {
        expect(r.committed).toBe(false);
        expect(r.planned).toBe(r.live);
        expect(r.groupMove).toMatchObject({ kind: "fit", outcome: "hold", reason: "cooldown", attendees: 0 });
      }
      // Bounded: one calendar move per meeting, each from a committed plan.
      expect(totalMoves(world)).toEqual({ ma: 1, mb: 1 });
      expect(log.filter((r) => r.committed)).toHaveLength(2);
      // Only the two placements were priced: a cool-down hold writes no row.
      expect((await audit()).filter((a) => a.action === "group_move")).toHaveLength(2);
      // The fit cool-down's clock: committed_at on both memos.
      expect(await memoOf(ANN, "ma")).toHaveProperty("committed_at");
      expect(await memoOf(BEN, "mb")).toHaveProperty("committed_at");
    });

    it("with no cool-down the stay-put price holds them instead: priced again, staying wins, still one move each", async () => {
      const world = await twoOrganisers();
      const log = await rounds(world, { ...GROUP_ON, GROUP_MOVE_FIT_COOLDOWN_HOURS: "0" }, ROUNDS, true);
      expect(log.slice(0, 2).map((r) => r.groupMove?.outcome)).toEqual(["move", "move"]);
      const later = log.slice(2);
      for (const r of later) {
        expect(r.committed).toBe(false);
        expect(r.planned).toBe(r.live); // held in the plan, not dropped
        expect(r.groupMove).toMatchObject({ kind: "fit", outcome: "hold", reason: "stay_wins", optical: 1 });
      }
      expect(totalMoves(world)).toEqual({ ma: 1, mb: 1 });
      // Each hold was a priced placement, and none of them restarted a move.
      expect((await audit()).filter((a) => a.action === "group_move")).toHaveLength(2 + later.length);
    });

    it("a fit move needs an accept: resolves alone keep proposing it but never move the calendar or start the cool-down", async () => {
      const world = await twoOrganisers();
      const log = await rounds(world, GROUP_ON, ROUNDS, false);
      // Every round proposes the organiser's group move...
      for (const r of log) {
        expect(r.planned).not.toBe(r.live);
        expect(r.groupMove).toMatchObject({ kind: "fit", outcome: "move" });
      }
      // ...and nothing reaches either calendar.
      expect(totalMoves(world)).toEqual({ ma: 0, mb: 0 });
      expect(startOn(world.cal(ANN), "ma")).toBe(MA.start);
      expect(startOn(world.cal(BEN), "mb")).toBe(MB.start);
      expect(await memoOf(ANN, "ma")).not.toHaveProperty("committed_at");
      expect(await memoOf(BEN, "mb")).not.toHaveProperty("committed_at");
    });
  });

  // A shared meeting (another Optical participant's, which the organiser
  // attends) is the organiser's hard busy in a group move (G-D19c; G21 froze
  // every shared meeting for an `existing` subject). Before that fix the core
  // freed it as if its organiser's what-if could move it, picked its slot,
  // solve 2 couldn't honour it, and the resolve served solve 1's unpriced
  // fit move. And when solve 2 fails for any reason, the plan holds the fit
  // candidate (G8's hold problem) instead of serving solve 1's move.
  describe("a group move and the organiser's hard busy; a solve 2 that fails", () => {
    it("a group move never lands on the organiser's own hard busy, and the plan never serves a fit move the group did not choose", async () => {
      // Ann's meeting with Ben sits at Wed 11:45 (Ben's morning peak): for
      // Ben, the organiser below, it is someone else's meeting he accepted,
      // hard busy in his week and in his solves. Ben's own meeting with Ann
      // is at Wed 14:00, off his peak, so his solve proposes a fit move.
      await resetD1();
      for (const p of [ANN, BEN]) await seedOptical(p);
      await meetingCurve(ANN, "13:00", "15:00", "17:00");
      const ma = { ...MA, start: at("2026-05-20T11:45:00") };
      const mb = { ...MB, start: at("2026-05-20T14:00:00") };
      const world = new World();
      world.add(ANN, [meetingCopy(ANN, ma), meetingCopy(ANN, mb)]);
      world.add(BEN, [meetingCopy(BEN, ma), meetingCopy(BEN, mb)]);
      const core = realCore(world);
      const lines = captureLogs();
      const r = await resolveFor(world, BEN, GROUP_ON, core.deps);
      const planned = await plannedStart(r, BEN, "mb");
      const priced = core.results.flatMap((x) => x.options.map((o) => o.start));
      // The fixture exercises what it claims: Ben's solve proposed a fit
      // move and the group priced it.
      expect(logged(lines, "group_move")).toEqual([expect.objectContaining({ kind: "fit" })]);
      expect(priced.length).toBeGreaterThan(0);
      const onAnns = priced.filter((s) => overlaps([{ start: ma.start, end: plus(ma.start, 30) }], s, plus(s, 30)));
      expect({ onAnns, fallback: logged(lines, "group_move_resolve_fallback"), planned, priced: planned === mb.start || priced.includes(planned!) }).toEqual({
        onAnns: [],
        fallback: [],
        planned: expect.any(String),
        priced: true,
      });
    });

    it("solve 2 fails: the served plan holds the fit candidate at its slot, never solve 1's unpriced move", async () => {
      const world = await twoOrganisers();
      // The container path, answered by the real engine, except solve 2,
      // which comes back unsat.
      const solves: Problem[] = [];
      const answers: (Solution | null)[] = [];
      const solver = {
        fetch: async (_url: string, init: RequestInit) => {
          const problem = JSON.parse(init.body as string) as Problem;
          solves.push(problem);
          const out = solves.length === 2 ? { kind: "unsat" as const } : solveProblem(problem, engineBudgets(env as Env));
          answers.push(out.kind === "solution" ? out.solution : null);
          if (out.kind !== "solution") {
            return new Response(JSON.stringify({ unsat_core: [{ type: "window", task_id: null, value: null, ref: null }] }), {
              status: 422,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify(out.solution), { status: 200, headers: { "content-type": "application/json" } });
        },
      } as unknown as Fetcher;
      const lines = captureLogs();
      const r = await resolveFor(world, ANN, { ...GROUP_ON, SOLVER_ENGINE: "container", SOLVER: solver } as unknown as Record<string, string>, realCore(world).deps);
      // Solve 1 wanted Ann's meeting elsewhere, and the group priced a move.
      const id = await meetingTaskId(ANN, "ma");
      const solve1 = answers[0]!.schedule.find((e) => e.task_id === id)!;
      expect(at(solve1.start)).not.toBe(MA.start);
      expect(logged(lines, "group_move")).toEqual([expect.objectContaining({ kind: "fit", outcome: "move" })]);
      expect(logged(lines, "group_move_resolve_fallback")).toEqual([expect.objectContaining({ stage: "solve2" })]);
      // Served: the hold problem's answer, the meeting where it is.
      expect(solves.length).toBe(3);
      expect(await plannedStart(r, ANN, "ma")).toBe(MA.start);
      // Nothing remembers the move the plan doesn't make.
      expect((await memoOf(ANN, "ma"))?.to ?? MA.start).toBe(MA.start);
      // And committing it moves nothing.
      expect((await commit(world, ANN, r.planHash)).status).toBe(200);
      expect(totalMoves(world)).toEqual({ ma: 0, mb: 0 });
    });
  });
});
