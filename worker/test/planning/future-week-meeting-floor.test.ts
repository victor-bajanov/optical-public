import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import type { Env } from "../../src/env";

// A promoted meeting's wire earliest_start is its notice floor. It used to be
// placementFloor + MEETING_MIN_NOTICE_MINUTES, and for a week that hasn't
// started placementFloor is the week's start: with the default 24 h notice a
// Monday meeting couldn't stay on Monday even when now + notice was days
// earlier. The floor is max(placementFloor, ceilToQuarter(now) + notice),
// as the meeting's availability mask (and candidateNotBefore) already have it.

const OWNER = "primary";
const EXT = "a@x.com";
const WINDOW = { windowStart: "2026-05-18T00:00:00Z", windowEnd: "2026-05-25T00:00:00Z" }; // Mon-Mon

function meeting(start: string, end: string): CalendarEvent {
  return {
    id: "mon-meeting",
    summary: "Monday meeting",
    start,
    end,
    iCalUID: "uid-mon-meeting",
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: EXT, responseStatus: "accepted" },
    ],
    extendedProperties: {},
  } as CalendarEvent;
}

async function seedD1(): Promise<void> {
  for (const t of ["users", "calendar_sync", "tasks", "task_templates", "proposed_plans", "config_weights", "config_contexts", "config_business_hours", "config_meeting_policy"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
}

async function wireEarliestStart(now: string, ev: CalendarEvent, groupMoves: string): Promise<string | undefined> {
  vi.setSystemTime(new Date(now));
  const r = await prepareResolveProblem(
    {
      env: {
        ...env,
        OWNED_MEETINGS_ENABLED: "true",
        GROUP_COST_MOVES_ENABLED: groupMoves,
        MEETING_MIN_NOTICE_MINUTES: "1440",
        MEMBERSHIP_ALLOWLIST: "",
        SCHEDULER_TZ: "UTC",
      } as Env,
      calendar: new MockCalendarProvider({ events: [ev], freeBusy: { [EXT]: { busy: [] } } }),
      ...WINDOW,
      accountEmail: OWNER,
    },
    { readOnly: false },
  );
  if (r.kind !== "prepared") throw new Error(`expected a prepared problem, got ${r.kind}`);
  expect(r.assembly.meetingInputs.map((m) => m.eventId)).toEqual(["mon-meeting"]);
  return r.problem.tasks.find((t) => t.context === "meeting")?.earliest_start;
}

describe("a promoted meeting's notice floor in a week that hasn't started", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await seedD1();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const groupMoves of ["false", "true"]) {
    describe(`GROUP_COST_MOVES_ENABLED=${groupMoves}`, () => {
      it("now + notice before the week: the floor is the week start, so a Monday 09:00 meeting may stay", async () => {
        const at = await wireEarliestStart("2026-05-14T09:07:00Z", meeting("2026-05-18T09:00:00Z", "2026-05-18T09:30:00Z"), groupMoves);
        expect(at).toBe("2026-05-18T00:00:00");
      });

      it("now + notice inside the week: the floor is ceilToQuarter(now) + notice, not the week start + notice", async () => {
        const at = await wireEarliestStart("2026-05-17T10:07:00Z", meeting("2026-05-18T11:00:00Z", "2026-05-18T11:30:00Z"), groupMoves);
        expect(at).toBe("2026-05-18T10:15:00");
      });
    });
  }
});
