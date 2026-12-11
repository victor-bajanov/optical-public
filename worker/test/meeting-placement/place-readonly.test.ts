// placeMeeting end to end on real read-only prepares (card M8 tests 7 and 8):
// two Optical users in D1 with mock calendars, a meeting Fred organises that
// Victor attends (D12 through real iCalUIDs), the in-process runner and the
// real engine. A find writes nothing, and no title leaves the core.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inProcessLeafRunner, type LeafRunner, type PersonLeafRequest, type PersonPricing } from "../../src/meeting-placement/leaf-runner";
import { placeMeeting, type PlacementRequest } from "../../src/meeting-placement/place";
import { normalisedSum } from "../../src/meeting-placement/policy";
import { occurrenceKey, prepareReadOnlyWeeks } from "../../src/planning/prepare-problem";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { at, NO_PROVIDER_WRITES, providerWrites, snapshotAllTables } from "./placement-fixtures";

const FRED = "fred@x.com";
const VERA = "vera@x.com";
const NOW = "2026-05-17T00:00:00.000Z";
const TITLES = ["Secret merger review", "Confidential hiring", "Private dentist", "Board prep with lawyers", "Quarterly layoffs sync"] as const;

async function insertTask(owner: string, id: string, body: Record<string, unknown>): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', '2026-05-16T00:00:00Z', '2026-05-16T00:00:00Z')",
  )
    .bind(id, owner, JSON.stringify({ id, ...body }))
    .run();
}

async function seed(): Promise<void> {
  for (const t of ["users", "calendar_sync", "tasks", "task_templates", "chunk_completions", "proposed_plans", "config_weights", "config_contexts", "config_business_hours", "config_meeting_policy", "solver_calls", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
  await insertTask(FRED, "f-1", { title: TITLES[0], context: "deep", priority: 60, duration_minutes: 60 });
  await insertTask(VERA, "v-1", { title: TITLES[1], context: "admin", priority: 40, duration_minutes: 45 });
}

// Wed 2026-05-20 13:00 Sydney = 03:00Z: Fred's meeting with Victor.
const SHARED_UID = "uid-shared@x.com";
// THU_START: a second occurrence of the same series (Google: one iCalUID for
// every occurrence), Thu 13:00 Sydney.
const THU_START = "2026-05-21T03:00:00.000Z";
const occurrences = (withThu: boolean) => ["2026-05-20T03:00:00.000Z", ...(withThu ? [THU_START] : [])];
const plus30 = (iso: string) => new Date(Date.parse(iso) + 30 * 60_000).toISOString();
function fredCalendar(withThu = false): MockCalendarProvider {
  const events: CalendarEvent[] = [
    ...occurrences(withThu).map((start, i): CalendarEvent => ({
      id: `fred-ev-shared-${i}`,
      iCalUID: SHARED_UID,
      summary: TITLES[3],
      start,
      end: plus30(start),
      organizer: { email: FRED, self: true },
      attendees: [
        { email: FRED, self: true, responseStatus: "accepted" },
        { email: VERA, responseStatus: "accepted" },
      ],
      extendedProperties: {},
    })),
    { id: "fred-ev-dentist", summary: TITLES[2], start: "2026-05-20T04:00:00.000Z", end: "2026-05-20T04:30:00.000Z", extendedProperties: {} },
  ];
  return new MockCalendarProvider({ events, freeBusy: { [VERA]: { busy: [] } } });
}
function victorCalendar(withThu = false): MockCalendarProvider {
  const events: CalendarEvent[] = [
    ...occurrences(withThu).map((start, i): CalendarEvent => ({
      id: `victor-ev-shared-${i}`,
      iCalUID: SHARED_UID,
      summary: TITLES[3],
      start,
      end: plus30(start),
      organizer: { email: FRED },
      attendees: [
        { email: FRED, responseStatus: "accepted" },
        { email: VERA, self: true, responseStatus: "accepted" },
      ],
      extendedProperties: {},
    })),
    { id: "victor-ev-x", summary: TITLES[4], start: "2026-05-20T04:30:00.000Z", end: "2026-05-20T05:00:00.000Z", extendedProperties: {} },
  ];
  return new MockCalendarProvider({ events });
}

const ENV = { ...env, OWNED_MEETINGS_ENABLED: "true", MEETING_MIN_NOTICE_MINUTES: "0", MEETING_CHURN_MULTIPLIER_CAP: "20" } as typeof env;

describe("placeMeeting on real read-only prepares", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    await seed();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("tests 7 and 8: nothing written, no title in the result or any leaf's return, audit callback per attendee", async () => {
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
      });
    }
    const cals = new Map([[FRED, fredCalendar()], [VERA, victorCalendar()]]);
    const prepared: string[] = [];
    const leafReturns: PersonPricing[] = [];
    const inner = inProcessLeafRunner(ENV);
    const runner: LeafRunner = async (leaves) => {
      const r = await inner(leaves);
      leafReturns.push(...r);
      return r;
    };
    const recordAttendeeRead = vi.fn(async () => {});
    const before = await snapshotAllTables();
    const req: PlacementRequest = {
      subject: { kind: "new" },
      durationMinutes: 30,
      window: { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T16:00:00") },
      participants: [
        { email: FRED, kind: "optical", role: "requester", subject: FRED, limited: false, busy: null },
        { email: VERA, kind: "optical", role: "attendee", subject: VERA, limited: false, busy: [] },
      ],
      budget: { wallMs: Infinity, nodesPerPass: 2000, perPassWallMs: Infinity },
      shortlist: 8,
      minNoticeMinutes: 60,
      policy: normalisedSum,
      leafRunner: runner,
      recordAttendeeRead,
    };
    const result = await placeMeeting(ENV, req, {
      calendarFor: async (_env, subject) => cals.get(subject)!,
      prepareWeeks: (args, window, opts) => {
        prepared.push(args.accountEmail);
        return prepareReadOnlyWeeks(args, window, opts);
      },
    });

    // The fixture exercises what it claims: two people, two waves (D12), a
    // slot over the shared meeting offered.
    expect(prepared).toEqual([FRED, VERA]);
    expect(leafReturns.map((p) => p.person.subject)).toEqual([FRED, VERA]);
    expect(result.options.length).toBeGreaterThan(0);
    expect(result.options.map((o) => o.start)).toContain(at("2026-05-20T13:00:00"));
    // The dentist (Fred) and the operator's other event stay hard busy.
    expect(result.options.map((o) => o.start)).not.toContain(at("2026-05-20T14:00:00"));
    expect(result.options.map((o) => o.start)).not.toContain(at("2026-05-20T14:30:00"));

    // DG-C: the operator's prepare made one window read; Fred is the requester.
    expect(recordAttendeeRead.mock.calls).toEqual([[VERA, 1]]);

    // Test 7: no D1 change (solver_calls included), no provider write.
    const after = await snapshotAllTables();
    expect(after).toEqual(before);
    expect(after.solver_calls).toEqual([]);
    for (const cal of cals.values()) expect(providerWrites(cal)).toEqual(NO_PROVIDER_WRITES);

    // Test 8: no title in the result, any leaf return, or any log line.
    const text = [JSON.stringify(result), JSON.stringify(leafReturns), ...lines].join("\n");
    for (const t of TITLES) expect(text).not.toContain(t);
  });
  it("a recurring shared meeting: each occurrence is its own key; the operator's wave-2 leaf pins the Thu copy for every candidate", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const cals = new Map([[FRED, fredCalendar(true)], [VERA, victorCalendar(true)]]);
    const waves: PersonLeafRequest[][] = [];
    const inner = inProcessLeafRunner(ENV);
    await placeMeeting(
      ENV,
      {
        subject: { kind: "new" },
        durationMinutes: 30,
        window: { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T16:00:00") },
        participants: [
          { email: FRED, kind: "optical", role: "requester", subject: FRED, limited: false, busy: null },
          { email: VERA, kind: "optical", role: "attendee", subject: VERA, limited: false, busy: [] },
        ],
        budget: { wallMs: Infinity, nodesPerPass: 2000, perPassWallMs: Infinity },
        shortlist: 8,
        minNoticeMinutes: 60,
        policy: normalisedSum,
        leafRunner: async (leaves) => {
          waves.push(leaves);
          return inner(leaves);
        },
      },
      { calendarFor: async (_env, subject) => cals.get(subject)! },
    );
    const wed = occurrenceKey(SHARED_UID, "2026-05-20T03:00:00.000Z")!;
    const thu = occurrenceKey(SHARED_UID, THU_START)!;
    expect(waves.map((w) => w.map((l) => l.person.subject))).toEqual([[FRED], [VERA]]);
    expect([...waves[0]![0]!.sharedOwned].sort()).toEqual([wed, thu].sort());
    const victor = waves[1]![0]!;
    expect([...victor.sharedAttended].sort()).toEqual([wed, thu].sort());
    expect(victor.candidates.length).toBeGreaterThan(0);
    // Fred's solve may move either occurrence (13:00 is off the default
    // meeting curve's peak); whatever it does, the Thu copy is pinned on its
    // own key, on Thursday, never merged with the Wed one.
    for (const c of victor.candidates) {
      const pin = c.pins.find((p) => p.iCalUID === thu);
      expect(pin).toBeDefined();
      expect(pin!.start.slice(0, 10)).toBe("2026-05-21");
    }
  });
});
