import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import type { PreparedProblem } from "../../src/planning/prepare-problem";
import { runResolve } from "../../src/planning/resolve-internal";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { Fetcher } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import { D } from "../../src/schema/descriptions";
import spec from "../../../schema/openapi.json";

// G20, a prod bug (OWNED_MEETINGS_ENABLED="true"), independent of
// GROUP_COST_MOVES_ENABLED: an owned meeting whose live start is off the
// quarter grid (10:05, e.g. Outlook's "start meetings late") reached the
// solver's quarter-grid projection and threw, so the whole week failed to
// resolve. The planner can't express "stay at 10:05" (it places on the grid),
// and promoting the meeting would let a stay at the floored 10:00 commit as a
// 5-minute move that notifies every attendee. So an off-grid meeting is frozen
// where it is (`off_grid_start`): a busy block, exactly as it was before
// owned meetings.
//
// G25: only where promotion would have crashed. Every earlier freeze main
// already made (no constraining attendees, an unreadable attendee) keeps its
// reason and its warning, and the meeting's attendees stay in the one
// free/busy query, as on main: the unknown-attendee verdict depends on it.

const OWNER = "primary";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const NOW = "2026-05-18T00:00:00.000Z";
const EXT = "a@x.com";
const FRED = "fred@org.test"; // an Optical user

const OFF_ID = "off-grid-meeting";
const ON_ID = "on-grid-meeting";

function meeting(id: string, start: string, end: string, attendee: string): CalendarEvent {
  return {
    id,
    summary: `Meeting ${id}`,
    start,
    end,
    iCalUID: `uid-${id}`,
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: attendee, responseStatus: "accepted" },
    ],
    extendedProperties: {},
  } as CalendarEvent;
}
// Wed 2026-05-20 10:05-10:35 UTC: on the grid in no zone.
const offGrid = (attendee = EXT) => meeting(OFF_ID, "2026-05-20T10:05:00.000Z", "2026-05-20T10:35:00.000Z", attendee);
const onGrid = () => meeting(ON_ID, "2026-05-21T03:00:00.000Z", "2026-05-21T03:30:00.000Z", EXT);

const FREE: Record<string, FreeBusyResult> = { [EXT]: { busy: [] }, [FRED]: { busy: [] } };

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

async function seedD1(): Promise<void> {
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
  await upsertUser(env.DB, FRED);
  await storeIdentityTokens(
    env,
    FRED,
    { refreshToken: "r-fred", accessToken: "a-fred", expiresIn: 3600, scope: G_SCOPES },
    "google",
    "ps-fred",
    FRED,
  );
}

const MEETINGS_ON = {
  OWNED_MEETINGS_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "60",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEMBERSHIP_ALLOWLIST: "",
  GROUP_COST_MOVES_ENABLED: "false",
  SCHEDULER_TZ: "UTC",
};
const GROUP_ON = { ...MEETINGS_ON, GROUP_COST_MOVES_ENABLED: "true" };

async function prepare(
  events: CalendarEvent[],
  envExtra: Record<string, string> = MEETINGS_ON,
  opts: { readOnly: boolean; skipGuestFreeBusy?: boolean } = { readOnly: false },
  freeBusy: Record<string, FreeBusyResult> = FREE,
): Promise<{ p: PreparedProblem; fbCalls: string[][] }> {
  const cal = new MockCalendarProvider({ events, freeBusy });
  const fbCalls: string[][] = [];
  const real = cal.queryFreeBusy.bind(cal);
  cal.queryFreeBusy = async (ids, w) => {
    fbCalls.push([...ids]);
    return real(ids, w);
  };
  const r = await prepareResolveProblem(
    { env: { ...env, ...envExtra } as Env, calendar: cal, ...WINDOW, accountEmail: OWNER },
    opts,
  );
  if (r.kind !== "prepared") throw new Error(`expected a prepared problem, got ${r.kind}`);
  return { p: r, fbCalls };
}

async function verdictOf(eventId: string): Promise<{ ok: boolean; reason: string | null } | null> {
  const row = await env.DB.prepare(
    "SELECT json_extract(body, '$.movable_verdict') AS v FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.external_id') = ?",
  )
    .bind(OWNER, eventId)
    .first<{ v: string | null }>();
  return row?.v ? (JSON.parse(row.v) as { ok: boolean; reason: string | null }) : null;
}

function capturingSolver(captured: { problem: any | null }): Fetcher {
  return {
    fetch: async (_url: string, init: RequestInit) => {
      captured.problem = JSON.parse(init.body as string);
      return new Response(
        JSON.stringify({
          schedule: [],
          dropped: [],
          objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } },
          diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  } as unknown as Fetcher;
}

describe("owned meetings off the quarter grid (G20)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    await seedD1();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  for (const [label, flags] of [
    ["group-cost moves off", MEETINGS_ON],
    ["group-cost moves on", GROUP_ON],
  ] as const) {
    describe(label, () => {
      it("prepares: the off-grid meeting is frozen off_grid_start, a busy block, with no warning; an on-grid one is still promoted", async () => {
        const { p, fbCalls } = await prepare([offGrid(FRED), onGrid()], flags);
        expect(p.assembly.meetingInputs.map((m) => m.eventId)).toEqual([ON_ID]);
        expect(await verdictOf(OFF_ID)).toMatchObject({ ok: false, reason: "off_grid_start" });
        expect(await verdictOf(ON_ID)).toMatchObject({ ok: true, reason: null });
        // Its event stays a busy block, covering its real slot.
        const busy = p.problem.external_pinned.find((b) => b.id === OFF_ID);
        expect(busy).toBeDefined();
        expect(Date.parse(`${busy!.start}Z`)).toBeLessThanOrEqual(Date.parse("2026-05-20T10:05:00Z"));
        expect(Date.parse(`${busy!.start}Z`) + busy!.duration_minutes * 60_000).toBeGreaterThanOrEqual(
          Date.parse("2026-05-20T10:35:00Z"),
        );
        // Not in the problem's tasks.
        expect(p.problem.tasks.some((t) => t.context === "meeting" && t.id !== p.assembly.meetingInputs[0]!.taskId)).toBe(false);
        // Its attendee is read, as on main (G25): the freeze comes after the
        // free/busy verdicts, just before promotion.
        expect(fbCalls.flat()).toContain(FRED);
        // A plain busy block: no warning names it.
        expect(p.meetingWarnings.filter((w) => w.includes(OFF_ID))).toEqual([]);
        // Not a group-cost meeting either (only promoted ordinary meetings are).
        expect([...(p.group?.meetings.values() ?? [])].map((m) => m.eventId)).not.toContain(OFF_ID);
      });

      it("the whole week resolves (it used to throw on the off-grid start)", async () => {
        const captured: { problem: any | null } = { problem: null };
        const r = await runResolve({
          env: { ...env, ...flags, SOLVER: capturingSolver(captured) } as typeof env,
          calendar: new MockCalendarProvider({ events: [offGrid()], freeBusy: FREE }),
          ...WINDOW,
          accountEmail: OWNER,
          trigger: "api",
        });
        expect(r.kind).toBe("ok");
        expect(captured.problem.tasks.filter((t: any) => t.context === "meeting")).toEqual([]);
        expect(captured.problem.external_pinned.map((b: any) => b.id)).toContain(OFF_ID);
      });

      // G25: the off-grid freeze applies only where promotion would have
      // crashed. Main's earlier freezes keep their reasons and warnings.
      it("an off-grid meeting with an unreadable attendee is frozen attendee_availability_unknown, with its warning (as on main)", async () => {
        const { p, fbCalls } = await prepare([offGrid()], flags, { readOnly: false }, {
          ...FREE,
          [EXT]: { error: "notFound" },
        });
        expect(p.assembly.meetingInputs).toEqual([]);
        expect(await verdictOf(OFF_ID)).toMatchObject({ ok: false, reason: "attendee_availability_unknown" });
        expect(p.meetingWarnings).toContain(`Meeting ${OFF_ID}: attendee_availability_unknown`);
        expect(fbCalls.flat()).toContain(EXT);
      });

      it("an off-grid meeting nobody constrains keeps main's no_constraining_attendees, with its warning", async () => {
        await env.DB.prepare("INSERT INTO config_meeting_policy (owner_subject, body) VALUES (?, ?)")
          .bind(OWNER, JSON.stringify({ attendee_enforcement: "accepted" }))
          .run();
        const ev = offGrid();
        ev.attendees = [
          { email: OWNER, self: true, responseStatus: "accepted" },
          { email: EXT, responseStatus: "needsAction" },
        ] as CalendarEvent["attendees"];
        const { p } = await prepare([ev], flags);
        expect(p.assembly.meetingInputs).toEqual([]);
        expect(await verdictOf(OFF_ID)).toMatchObject({ ok: false, reason: "no_constraining_attendees" });
        expect(p.meetingWarnings).toContain(`Meeting ${OFF_ID}: attendee_availability_unknown`);
      });
    });
  }

  describe("a read-only (meeting find) prepare follows the same order (G25)", () => {
    it("an off-grid meeting with an unreadable attendee is held with main's attendee_availability_unknown warning", async () => {
      const { p, fbCalls } = await prepare([offGrid()], MEETINGS_ON, { readOnly: true }, {
        ...FREE,
        [EXT]: { error: "notFound" },
      });
      expect(p.assembly.meetingInputs).toEqual([]);
      expect(p.meetingWarnings).toContain(`Meeting ${OFF_ID}: attendee_availability_unknown`);
      expect(fbCalls.flat()).toContain(EXT);
      expect(p.problem.external_pinned.map((b) => b.id)).toContain(OFF_ID);
    });

    it("the limited participant (skipGuestFreeBusy): every attendee unknown, so main's warning, no read", async () => {
      const { p, fbCalls } = await prepare([offGrid()], MEETINGS_ON, { readOnly: true, skipGuestFreeBusy: true });
      expect(p.assembly.meetingInputs).toEqual([]);
      expect(p.meetingWarnings).toContain(`Meeting ${OFF_ID}: attendee_availability_unknown`);
      expect(fbCalls).toEqual([]);
    });

    it("a readable off-grid meeting is held as a busy block with no warning (where main crashed)", async () => {
      const { p, fbCalls } = await prepare([offGrid(), onGrid()], MEETINGS_ON, { readOnly: true });
      expect(p.assembly.meetingInputs.map((m) => m.eventId)).toEqual([ON_ID]);
      expect(p.meetingWarnings).toEqual([]);
      expect(fbCalls.flat()).toContain(EXT);
      expect(p.problem.external_pinned.map((b) => b.id)).toContain(OFF_ID);
    });
  });

  it("a start off the grid by seconds alone is off the grid", async () => {
    const ev = { ...onGrid(), start: "2026-05-21T03:00:30.000Z" };
    const { p } = await prepare([ev]);
    expect(p.assembly.meetingInputs).toEqual([]);
    expect(await verdictOf(ON_ID)).toMatchObject({ ok: false, reason: "off_grid_start" });
  });

  it("an off-grid end alone (a 25-minute meeting) is still promoted", async () => {
    const ev = { ...onGrid(), end: "2026-05-21T03:25:00.000Z" };
    const { p } = await prepare([ev]);
    expect(p.assembly.meetingInputs.map((m) => m.eventId)).toEqual([ON_ID]);
  });

  it("an imminent off-grid meeting keeps its imminent_notice verdict (the earlier freeze wins)", async () => {
    const ev = meeting(OFF_ID, "2026-05-18T00:05:00.000Z", "2026-05-18T00:35:00.000Z", EXT);
    await prepare([ev]);
    expect(await verdictOf(OFF_ID)).toMatchObject({ ok: false, reason: "imminent_notice" });
  });

  it("the task contract's movable_verdict.reason description names off_grid_start, and the spec is regenerated", () => {
    expect(D.task.movable_verdict.reason).toMatch(/'off_grid_start' \([^)]*15-minute grid/);
    expect(JSON.stringify(spec)).toContain("'off_grid_start'");
  });

  it("a MEETING_MIN_NOTICE_MINUTES that is not a quarter multiple no longer breaks every promoted meeting's week", async () => {
    const captured: { problem: any | null } = { problem: null };
    const r = await runResolve({
      env: { ...env, ...MEETINGS_ON, MEETING_MIN_NOTICE_MINUTES: "10", SOLVER: capturingSolver(captured) } as typeof env,
      calendar: new MockCalendarProvider({ events: [onGrid()], freeBusy: FREE }),
      ...WINDOW,
      accountEmail: OWNER,
      trigger: "api",
    });
    expect(r.kind).toBe("ok");
    const wire = captured.problem.tasks.find((t: any) => t.context === "meeting");
    expect(wire.earliest_start).toBe("2026-05-18T00:15:00");
  });
});
