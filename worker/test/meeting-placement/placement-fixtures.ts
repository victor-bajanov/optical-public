// Shared fixtures for the placement core's tests (card M8): hand-built wire
// problems wrapped as read-only PreparedProblems, the D1 snapshot and the
// provider write log ("a find writes nothing").
import { env } from "cloudflare:test";
import type { PreparedProblem } from "../../src/planning/prepare-problem";
import type { Problem, WireTask } from "../../src/planning/solver-contract";
import { fromLocalNaive } from "../../src/planning/datetime";
import type { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";

export const TZ = "Australia/Sydney";
/** Mon 2026-05-18 00:00 Sydney (AEST, +10, no DST in May). */
export const WEEK1 = { start: "2026-05-17T14:00:00.000Z", end: "2026-05-24T14:00:00.000Z" };
export const WEEK2 = { start: "2026-05-24T14:00:00.000Z", end: "2026-05-31T14:00:00.000Z" };
/** The fake "now": the Sunday before WEEK1, so nothing is past or imminent. */
export const NOW_MS = Date.parse("2026-05-17T00:00:00.000Z");

type Task = WireTask;

export function task(over: Partial<Task> & Pick<Task, "id" | "context">): Task {
  return {
    title: over.id,
    priority: 50,
    chunks: [{ chunk_id: `${over.id}#0`, duration_minutes: 30 }],
    group_policy: { same_day: false, ordered: false },
    earliest_start: "2026-05-18T00:00:00",
    preferred_windows: [],
    dependencies: [],
    previous_placement: [],
    must_include: false,
    availability_windows: [],
    churn_multiplier: 1,
    ...over,
  } as Task;
}

/** The Q1 spike's base week (test/engine/pinned-meeting-fit.test.ts), with a
 *  meeting curve peaking 10:00–16:00 and a deep curve 09:00–12:00. */
export function problem(over: { start?: string; end?: string; tasks?: Task[]; external?: Problem["external_pinned"] } = {}): Problem {
  return {
    window: { start: over.start ?? "2026-05-18T00:00:00", end: over.end ?? "2026-05-25T00:00:00", tz: TZ },
    weights: {
      time_of_day_fit_per_15min: 5,
      churn_per_15min_moved: 50,
      priority_unit: 1,
      base_drop_penalty: 200,
      preferred_day_miss: 40,
      preferred_time_miss_per_15min: 5,
    },
    contexts: [
      {
        context: "deep",
        fit_curve: { peak_start: "09:00:00", peak_end: "12:00:00", falloff_end: "15:00:00" },
        max_minutes_per_day: null,
        max_contiguous_minutes: null,
        over_daily_cap_penalty_per_15min: 25,
        over_streak_cap_penalty_per_15min: 25,
      },
      {
        context: "meeting",
        fit_curve: { peak_start: "10:00:00", peak_end: "16:00:00", falloff_end: "17:00:00" },
        max_minutes_per_day: null,
        max_contiguous_minutes: null,
        over_daily_cap_penalty_per_15min: 25,
        over_streak_cap_penalty_per_15min: 25,
      },
    ],
    tasks: over.tasks ?? [task({ id: "deep-0", context: "deep", priority: 60, title: "Secret deep work" })],
    external_pinned: over.external ?? [],
    business_hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
  } as unknown as Problem;
}

/** A read-only PreparedProblem around a hand-built wire problem: every
 *  external is its own busy event (iCalUIDs from `uids`, keyed by event id),
 *  and meeting tasks map to iCalUIDs through `meetingUids`. */
export function preparedOf(
  p: Problem,
  opts: { uids?: Record<string, string>; meetingUids?: Record<string, string>; providerCalls?: number } = {},
): PreparedProblem {
  const tz = p.window.tz;
  return {
    kind: "prepared",
    problem: p,
    callId: "fixture",
    homeTz: tz,
    meetingConfig: {} as PreparedProblem["meetingConfig"],
    weights: p.weights as PreparedProblem["weights"],
    solverTasks: [],
    solverTasksForProblem: [],
    promotedMeetingTaskIds: new Set(Object.keys(opts.meetingUids ?? {})),
    realDurationByChunkId: new Map(),
    priorEvents: [],
    externalEvents: [],
    meetingWarnings: [],
    privateWarnings: [],
    providerCalls: opts.providerCalls ?? 0,
    busyEvents: p.external_pinned.map((e) => {
      const start = fromLocalNaive(e.start, tz);
      const uid = opts.uids?.[e.id];
      return {
        id: e.id,
        start,
        end: new Date(Date.parse(start) + e.duration_minutes * 60_000).toISOString(),
        ...(uid !== undefined ? { iCalUID: uid } : {}),
      };
    }),
    meetingICalUIDs: new Map(Object.entries(opts.meetingUids ?? {})),
    // A hand-built wire problem has no calendar read behind it: an empty base,
    // which assemble would not turn back into `p`.
    assembly: {
      base: {
        windowStart: p.window.start,
        windowEnd: p.window.end,
        homeTz: tz,
        calEvents: [],
        solverTasks: [],
        completedChunkIds: new Set(),
        priorEvents: [],
        externalEvents: [],
        previousSchedule: [],
        placementFloor: p.window.start,
        now: p.window.start,
        weights: p.weights as PreparedProblem["weights"],
        contexts: p.contexts,
        weightsOverride: undefined,
        businessHours: p.business_hours ?? null,
        tentativeIsBusy: false,
        meetingMinNoticeMinutes: 0,
      },
      meetingInputs: [],
      meetingBaseline: [],
    },
  };
}

export function external(id: string, start: string, minutes: number, title = `Private ${id}`): Problem["external_pinned"][number] {
  return { id, title, start: start as Problem["external_pinned"][number]["start"], duration_minutes: minutes, context: "meeting" };
}

/** Every user table, rows sorted (M3b's helper). */
export async function snapshotAllTables(): Promise<Record<string, string[]>> {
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

export function providerWrites(cal: MockCalendarProvider) {
  return {
    updated: cal.updated,
    created: cal.getCreated(),
    deleted: cal.getDeleted(),
    subscribes: cal.getSubscribeCallCount(),
    stoppedChannels: cal.getStoppedChannels(),
    renewedChannelIds: cal.renewedChannelIds,
  };
}

export const NO_PROVIDER_WRITES = {
  updated: [],
  created: [],
  deleted: [],
  subscribes: 0,
  stoppedChannels: [],
  renewedChannelIds: [],
};

/** Local naive (Sydney) → ISO instant. */
export const at = (local: string): string => new Date(fromLocalNaive(local as never, TZ)).toISOString();
