// resolveWithGroupMoves driven directly (card G8), for the one state the
// resolve's own prepare can't be made to produce: a displaced found meeting
// whose attendees the prepare did not read. G7 reads them whenever the
// meeting could be displaced (its read set is a superset of the
// orchestration's detection), so through runResolve this never happens; the
// orchestration must still not hand such a meeting to the core.
// The end-to-end cases are in test/planning/group-moves-resolve.test.ts.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveWithGroupMoves } from "../../src/group-moves/orchestrate";
import type { GroupMoveDeps } from "../../src/group-moves/place";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import type { SolveOutcome } from "../../src/planning/resolve-internal";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { OPTICAL_FIND_KEY, type CalendarEvent } from "../../src/providers/types";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { Env } from "../../src/env";

const OWNER = "primary";
const FRED = "fred@org.test";
const NOW = "2026-05-18T00:00:00.000Z";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" };
const LIVE = "2026-05-20T03:00:00.000Z";
const LIVE_END = "2026-05-20T03:30:00.000Z";

const ON = {
  ...env,
  OWNED_MEETINGS_ENABLED: "true",
  GROUP_COST_MOVES_ENABLED: "true",
  MEETING_MIN_NOTICE_MINUTES: "1440",
  MEETING_CHURN_MULTIPLIER_CAP: "20",
  MEMBERSHIP_ALLOWLIST: "",
  DELEGATION_ENABLED: "false",
} as Env;

const foundMeeting: CalendarEvent = {
  id: "f",
  summary: "Secret offsite",
  start: LIVE,
  end: LIVE_END,
  iCalUID: "uid-f",
  organizer: { email: OWNER, self: true },
  attendees: [
    { email: OWNER, self: true, responseStatus: "accepted" },
    { email: FRED, responseStatus: "accepted" },
  ],
  extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } },
} as CalendarEvent;

const blocker: CalendarEvent = {
  id: "boss",
  summary: "Boss 1:1",
  start: LIVE,
  end: "2026-05-20T04:00:00.000Z",
  organizer: { email: "boss@else.test" },
  attendees: [
    { email: OWNER, self: true, responseStatus: "accepted" },
    { email: "boss@else.test", responseStatus: "accepted" },
  ],
  extendedProperties: {},
} as CalendarEvent;

async function seed(): Promise<void> {
  for (const t of ["users", "identity_tokens", "calendar_sync", "tasks", "proposed_plans", "config_weights", "config_contexts", "config_business_hours", "config_meeting_policy", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
  for (const subject of [OWNER, FRED]) {
    await upsertUser(env.DB, subject);
    await storeIdentityTokens(
      env, subject,
      { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy" },
      "google", `ps-${subject}`, subject,
    );
  }
}

describe("resolveWithGroupMoves", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    await seed();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("a displaced found meeting whose attendees were not read stays frozen, with a warning, and is never handed to the core", async () => {
    const calendar = new MockCalendarProvider({ events: [foundMeeting, blocker], freeBusy: { [FRED]: { busy: [] } } });
    const prepared = await prepareResolveProblem({ env: ON, calendar, ...WINDOW, accountEmail: OWNER }, { readOnly: false });
    if (prepared.kind !== "prepared" || prepared.group === undefined) throw new Error("expected a prepare with a group context");
    const meeting = [...prepared.group.meetings.values()].find((m) => m.kind === "found")!;
    expect(meeting.attendeesRead).toBe(true);
    Object.assign(meeting, { attendeesRead: false, optical: [] });

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    const place = vi.fn();
    const solve = vi.fn(async (): Promise<SolveOutcome> => ({
      kind: "solution",
      solution: {
        schedule: [],
        dropped: [],
        objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0 } },
        diagnostics: { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" },
      },
    }));
    const freeBusyReads = vi.spyOn(calendar, "queryFreeBusy");

    const r = await resolveWithGroupMoves({
      env: ON,
      prepared,
      organiser: { subject: OWNER },
      trigger: "webhook",
      calendar,
      solve,
      deps: { place: place as GroupMoveDeps["place"] },
    });

    expect(r).toMatchObject({
      kind: "solution",
      warnings: [{ text: "Secret offsite: attendee_availability_unknown", private: false }],
      unresolvedClashes: [],
    });
    expect(solve).toHaveBeenCalledTimes(1);
    expect(place).not.toHaveBeenCalled();
    expect(freeBusyReads).not.toHaveBeenCalled();
    const moves = lines.filter((l) => l.includes('"msg":"group_move"')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(moves).toEqual([
      expect.objectContaining({ kind: "displaced", subject_kind: "found", outcome: "fallback", reason: "attendee_unreadable", reused: false }),
    ]);
    // Counts and reasons only.
    expect(lines.join("\n")).not.toContain("Secret offsite");
    expect(lines.join("\n")).not.toContain(FRED);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>())!.n).toBe(0);
  });
});
