// Commit's re-check of a group-cost meeting move (plan
// internal design notes, G-D17, G-D19e, card G9).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { commitPlan } from "../../src/planning/commit";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { insertProposedPlan } from "../../src/planning/proposed-plans";
import { GROUP_PLACEMENT_KEY, participantTag, participantTagger, type GroupPlacementMemo } from "../../src/group-moves/memo";
import { OPTICAL_FIND_KEY, type CalendarEvent } from "../../src/providers/types";
import type { FreeBusyResult } from "../../src/providers/calendar-provider";

const OWNER = "me@x.com";
const TITLE = "Secret board sync";
const LIVE_START = "2026-05-19T09:00:00.000Z";
const LIVE_END = "2026-05-19T10:00:00.000Z";
const NEW_START = "2026-05-19T13:00:00.000Z";
const NEW_END = "2026-05-19T14:00:00.000Z";

/** The decision without its snapshot (an old or forged memo). */
const BARE: GroupPlacementMemo = {
  at: "2026-05-18T01:00:00.000Z",
  kind: "fit",
  from: LIVE_START,
  to: NEW_START,
  fingerprint: "fp-1",
  certified: true,
  attendees: 3,
  optical: 2,
};

function meetingEvent(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: "evt-g",
    summary: TITLE,
    start: LIVE_START,
    end: LIVE_END,
    organizer: { email: OWNER, self: true },
    attendees: [
      { email: OWNER, self: true, responseStatus: "accepted" },
      { email: "alice@x.com", responseStatus: "accepted" },
      { email: "bob@x.com", responseStatus: "tentative" },
      { email: "carol@x.com", responseStatus: "declined" },
      { email: "room-1@x.com", resource: true, responseStatus: "accepted" },
    ],
    extendedProperties: {},
    ...over,
  } as CalendarEvent;
}

async function seedTask(id: string, body: Record<string, unknown>) {
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
  ).bind(id, OWNER, JSON.stringify(body), "pending", "2026-05-18T00:00:00Z", "2026-05-18T00:00:00Z").run();
}

async function seed(opts: { memo?: unknown; proposedStart?: string; proposedEnd?: string; withChunk?: boolean } = {}) {
  await seedTask("task-g", {
    id: "task-g",
    title: TITLE,
    context: "meeting",
    priority: 100,
    duration_minutes: 60,
    must_include: true,
    source: { kind: "meeting", external_id: "evt-g" },
    status: "pending",
    ...(opts.memo !== undefined ? { [GROUP_PLACEMENT_KEY]: opts.memo } : {}),
  });
  const schedule = [
    {
      task_id: "task-g",
      chunk_id: "task-g#0",
      start: opts.proposedStart ?? NEW_START,
      end: opts.proposedEnd ?? NEW_END,
      context: "meeting",
    },
  ];
  if (opts.withChunk) {
    await seedTask("task-w", { id: "task-w", title: "Write report", context: "deep", priority: 50, duration_minutes: 60, status: "pending" });
    schedule.push({
      task_id: "task-w",
      chunk_id: "task-w#0",
      start: "2026-05-19T09:00:00.000Z",
      end: "2026-05-19T10:00:00.000Z",
      context: "deep",
    });
  }
  await insertProposedPlan(
    env.DB,
    "plan-g",
    { schedule, dropped: [], window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" } },
    "2026-05-18T00:00:00Z",
    "2099-01-01T00:00:00Z",
    OWNER,
  );
}

async function taskRow(id = "task-g") {
  const r = await env.DB.prepare("SELECT body, updated_at, last_committed_move_at, status FROM tasks WHERE id = ?")
    .bind(id)
    .first<{ body: string; updated_at: string; last_committed_move_at: string | null; status: string }>();
  return { ...r!, body: JSON.parse(r!.body) as Record<string, unknown> };
}

function calWith(freeBusy: Record<string, FreeBusyResult> = {}, event = meetingEvent()) {
  const cal = new MockCalendarProvider({ events: [event], freeBusy });
  const spy = vi.spyOn(cal, "queryFreeBusy");
  return { cal, spy };
}

const meetingUpdates = (cal: MockCalendarProvider) => cal.getUpdated().filter((u) => u.eventId === "evt-g");

/** The decision with its snapshot: per participant, the busy the resolve saw
 *  over the chosen slot, keyed by tag. */
async function memoWith(seen: Record<string, [string, string][]> = { "alice@x.com": [], "bob@x.com": [] }, over: Partial<GroupPlacementMemo> = {}): Promise<GroupPlacementMemo> {
  const recheck = [];
  for (const [address, busy] of Object.entries(seen)) recheck.push({ p: await participantTag(env, address), busy });
  return { ...BARE, recheck, ...over };
}

/** Commit as the routes do with GROUP_COST_MOVES_ENABLED on (with the
 *  env's participant tagger); `null` commits without one. */
const commit = (cal: MockCalendarProvider, tagger: ((a: string) => Promise<string>) | null = participantTagger(env)) =>
  commitPlan(env.DB, cal, "plan-g", OWNER, { ...(tagger ? { participantTag: tagger } : {}), groupMovesEnabled: true });

describe("commit re-checks a group move", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let MEMO: GroupPlacementMemo;
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("DELETE FROM bookings").run();
    warn = vi.spyOn(console, "warn");
    MEMO = await memoWith();
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const staleLine = () => warn.mock.calls.find((c) => c[0] === "commit_group_move_stale");

  it("no memo: the move commits as today with zero free/busy reads", async () => {
    await seed();
    const { cal, spy } = calWith();
    const res = await commit(cal);
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect((await taskRow()).body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
  });

  // The plan and the stored memo can come from different resolves (two racing
  // resolves: one's plan survives, the other's memo is stored). A memo that
  // is about the meeting where it is now but decided something other than
  // this move means the plan's move was never the group's decision.
  describe("a memo about the meeting's current slot that decided something else", () => {
    it("another slot: the move is skipped as no_snapshot with zero reads, the memo cleared, the rest of the plan commits", async () => {
      const other = { ...MEMO, to: "2026-05-19T15:00:00.000Z", committed_at: "2026-05-10T00:00:00.000Z" };
      await seed({ memo: other, withChunk: true });
      const { cal, spy } = calWith();
      const res = await commit(cal);
      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      expect(meetingUpdates(cal)).toHaveLength(0);
      expect(staleLine()![1]).toMatchObject({ taskId: "task-g", reason: "no_snapshot" });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(TITLE);
      // The decision is dropped (the next resolve decides again); its facts stay.
      expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual({ committed_at: "2026-05-10T00:00:00.000Z" });
      expect((await taskRow()).last_committed_move_at).toBeNull();
      expect((await taskRow("task-w")).status).toBe("committed");
    });

    it("a hold (the group refused to move it): the move is skipped and the memo cleared", async () => {
      await seed({ memo: { ...BARE, to: LIVE_START } });
      const { cal, spy } = calWith();
      expect((await commit(cal)).status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      expect(meetingUpdates(cal)).toHaveLength(0);
      expect(staleLine()![1]).toMatchObject({ reason: "no_snapshot" });
      expect((await taskRow()).body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
    });

    it("an unresolved clash (displaced, to == from): the organiser-only move it stands for commits as today, memo untouched", async () => {
      const clash = { ...BARE, kind: "displaced" as const, to: LIVE_START };
      await seed({ memo: clash });
      const { cal, spy } = calWith({ "alice@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
      expect((await commit(cal)).status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      expect(meetingUpdates(cal)).toHaveLength(1);
      expect(staleLine()).toBeUndefined();
      expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(clash);
    });
  });

  it("a memo about an earlier slot naming another slot: commits as today, zero reads, memo untouched", async () => {
    const other = { ...MEMO, from: "2026-05-19T08:00:00.000Z", to: "2026-05-19T15:00:00.000Z" };
    await seed({ memo: other });
    const { cal, spy } = calWith({ "alice@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
    expect((await commit(cal)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(other);
  });

  it("a memo names the move by `to` alone: a meeting moved since the decision is still re-checked", async () => {
    await seed({ memo: { ...MEMO, from: "2026-05-19T08:00:00.000Z" } });
    const { cal, spy } = calWith({ "bob@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
    expect((await commit(cal)).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(meetingUpdates(cal)).toHaveLength(0);
    expect(staleLine()![1]).toMatchObject({ reason: "busy" });
  });

  it("a malformed memo is no memo: commits as today, zero reads", async () => {
    await seed({ memo: { ...MEMO, kind: "bogus" } });
    const { cal, spy } = calWith();
    expect((await commit(cal)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
  });

  it("everyone free: one read of the snapshot's participants over the new slot, the fit move lands, committed_at stamped", async () => {
    await seed({ memo: MEMO });
    const { cal, spy } = calWith({ "alice@x.com": { busy: [] }, "bob@x.com": { busy: [] } });
    const res = await commit(cal);
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(["alice@x.com", "bob@x.com"], { start: NEW_START, end: NEW_END });
    // The patch carries the time only: the attendee list and every extended
    // property (optical_find among them) are left to the provider's PATCH.
    expect(meetingUpdates(cal)).toEqual([{ eventId: "evt-g", changes: { start: NEW_START, end: NEW_END } }]);
    expect(cal.lastUpdate?.opts).toEqual({ notifyAttendees: true });
    const row = await taskRow();
    const memo = row.body[GROUP_PLACEMENT_KEY] as GroupPlacementMemo;
    expect(memo).toMatchObject({ ...MEMO });
    expect(Number.isFinite(Date.parse(memo.committed_at!))).toBe(true);
    expect(memo.committed_at).toBe(row.last_committed_move_at);
    expect(staleLine()).toBeUndefined();
  });

  it("an attendee's movable chunk the decision saw at the slot doesn't stop the move", async () => {
    // G-D10a: the group move deliberately lands on alice's movable chunk;
    // free/busy shows it as busy, and the snapshot recorded it.
    const chunk: [string, string] = [NEW_START, "2026-05-19T13:30:00.000Z"];
    await seed({ memo: await memoWith({ "alice@x.com": [chunk], "bob@x.com": [] }) });
    const { cal } = calWith({ "alice@x.com": { busy: [{ start: chunk[0], end: chunk[1] }] }, "bob@x.com": { busy: [] } });
    expect((await commit(cal)).status).toBe(200);
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect(staleLine()).toBeUndefined();
  });

  it("busy the snapshot doesn't cover is new since the decision: stale", async () => {
    const chunk: [string, string] = [NEW_START, "2026-05-19T13:30:00.000Z"];
    await seed({ memo: await memoWith({ "alice@x.com": [chunk], "bob@x.com": [] }) });
    const { cal } = calWith({ "alice@x.com": { busy: [{ start: NEW_START, end: "2026-05-19T13:45:00.000Z" }] }, "bob@x.com": { busy: [] } });
    expect((await commit(cal)).status).toBe(200);
    expect(meetingUpdates(cal)).toHaveLength(0);
    expect(staleLine()![1]).toMatchObject({ reason: "busy", busy: 1 });
  });

  it("a live attendee outside the snapshot (unreadable to the decision, or added since) is not read", async () => {
    await seed({ memo: await memoWith({ "alice@x.com": [] }) });
    const live = meetingEvent({
      attendees: [...(meetingEvent().attendees ?? []), { email: "dave@x.com", responseStatus: "needsAction" }],
    });
    const { cal, spy } = calWith({ "alice@x.com": { busy: [] }, "bob@x.com": { error: "notFound" }, "dave@x.com": { error: "notFound" } }, live);
    expect((await commit(cal)).status).toBe(200);
    expect(spy).toHaveBeenCalledWith(["alice@x.com"], { start: NEW_START, end: NEW_END });
    expect(meetingUpdates(cal)).toHaveLength(1);
  });

  it("a displaced move lands without committed_at (the cool-down is for fit moves) and keeps optical_find", async () => {
    await seed({ memo: { ...MEMO, kind: "displaced" } });
    const found = meetingEvent({ extendedProperties: { private: { [OPTICAL_FIND_KEY]: "find-1" } } });
    const { cal } = calWith({}, found);
    expect((await commit(cal)).status).toBe(200);
    const [u] = meetingUpdates(cal);
    expect(Object.keys(u!.changes).sort()).toEqual(["end", "start"]);
    const after = (await cal.fetchEventsInWindow("2026-05-18T00:00:00Z", "2026-05-25T00:00:00Z")).events.find((e) => e.id === "evt-g")!;
    expect(after.extendedProperties?.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
    expect(after.attendees).toEqual(found.attendees);
    const row = await taskRow();
    expect(row.body[GROUP_PLACEMENT_KEY]).toEqual({ ...MEMO, kind: "displaced" });
    expect(row.last_committed_move_at).not.toBeNull();
  });

  it("re-reads over the live length when the plan's length is stale", async () => {
    // Plan says 30 min; the live event is 60 min (SR-04): the slot checked is
    // the one the move will actually occupy.
    await seed({ memo: MEMO, proposedEnd: "2026-05-19T13:30:00.000Z" });
    const { cal, spy } = calWith();
    await commit(cal);
    expect(spy).toHaveBeenCalledWith(expect.any(Array), { start: NEW_START, end: NEW_END });
  });

  describe("stale: the move is skipped, the memo cleared, the rest of the plan commits", () => {
    async function expectStale(
      cal: MockCalendarProvider,
      reason: string,
      counts: { participants: number; busy: number; unreadable: number },
      tagger: ((a: string) => Promise<string>) | null = participantTagger(env),
    ) {
      const res = await commit(cal, tagger);
      expect(res).toEqual({ status: 200, body: { plan_hash: "plan-g", committed: 2 } });
      expect(meetingUpdates(cal)).toHaveLength(0);
      // The chunk task's event is still created.
      expect(cal.getCreated().map((e) => e.summary)).toEqual(["Write report"]);
      const row = await taskRow();
      expect(row.body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
      expect(row.body.title).toBe(TITLE);
      expect(row.last_committed_move_at).toBeNull();
      const plan = await env.DB.prepare("SELECT committed_at FROM proposed_plans WHERE plan_hash = 'plan-g'").first<{ committed_at: string | null }>();
      expect(plan!.committed_at).not.toBeNull();
      const line = staleLine();
      expect(line).toBeDefined();
      expect(line![1]).toEqual({ taskId: "task-g", reason, ...counts });
      const logged = JSON.stringify(line);
      expect(logged).not.toContain("@");
      expect(logged).not.toContain(TITLE);
    }

    it("a participant busy at the new slot", async () => {
      await seed({ memo: MEMO, withChunk: true });
      const { cal } = calWith({ "alice@x.com": { busy: [] }, "bob@x.com": { busy: [{ start: "2026-05-19T13:30:00Z", end: "2026-05-19T14:30:00Z" }] } });
      await expectStale(cal, "busy", { participants: 2, busy: 1, unreadable: 0 });
    });

    it("a participant unreadable", async () => {
      await seed({ memo: MEMO, withChunk: true });
      const { cal } = calWith({ "alice@x.com": { busy: [] }, "bob@x.com": { error: "notFound" } });
      await expectStale(cal, "unreadable", { participants: 2, busy: 0, unreadable: 1 });
    });

    it("the read itself fails", async () => {
      await seed({ memo: MEMO, withChunk: true });
      const { cal, spy } = calWith();
      spy.mockRejectedValue(new Error("free/busy 500"));
      await expectStale(cal, "read_failed", { participants: 2, busy: 0, unreadable: 0 });
    });

    it("a memo without a snapshot (old or forged): no_snapshot, zero reads", async () => {
      await seed({ memo: BARE, withChunk: true });
      const { cal, spy } = calWith();
      await expectStale(cal, "no_snapshot", { participants: 0, busy: 0, unreadable: 0 });
      expect(spy).not.toHaveBeenCalled();
    });

    it("no participant tagger: no_snapshot, zero reads", async () => {
      await seed({ memo: MEMO, withChunk: true });
      const { cal, spy } = calWith();
      await expectStale(cal, "no_snapshot", { participants: 2, busy: 0, unreadable: 0 }, null);
      expect(spy).not.toHaveBeenCalled();
    });

    it("a snapshot entry matching nobody on the live event (removed since): no_snapshot, zero reads", async () => {
      await seed({ memo: await memoWith({ "alice@x.com": [], "gone@x.com": [] }), withChunk: true });
      const { cal, spy } = calWith();
      await expectStale(cal, "no_snapshot", { participants: 2, busy: 0, unreadable: 0 });
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("a stale clear keeps the memo's facts", async () => {
    await seed({ memo: { ...MEMO, committed_at: "2026-05-10T00:00:00.000Z", warned_fingerprint: "w0" } });
    const { cal } = calWith({ "bob@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
    expect((await commit(cal)).status).toBe(200);
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual({ committed_at: "2026-05-10T00:00:00.000Z", warned_fingerprint: "w0" });
  });

  it("a stale move leaves a memo a concurrent resolve restamped (CAS)", async () => {
    await seed({ memo: MEMO });
    const { cal, spy } = calWith({ "alice@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
    const fresh = { ...MEMO, at: "2026-05-18T02:00:00.000Z", to: "2026-05-19T15:00:00.000Z" };
    spy.mockImplementation(async (ids) => {
      // A resolve restamps the memo while commit is reading free/busy.
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.group_placement', json(?)) WHERE id = 'task-g'")
        .bind(JSON.stringify(fresh)).run();
      return new Map(ids.map((id) => [id, id === "alice@x.com" ? { busy: [{ start: NEW_START, end: NEW_END }] } : { busy: [] }]));
    });
    expect((await commit(cal)).status).toBe(200);
    expect(meetingUpdates(cal)).toHaveLength(0);
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(fresh);
  });

  it("the meeting's own block at its current slot is not a clash when the new slot overlaps it", async () => {
    // 09:00-10:00 moves to 09:30-10:30; alice's free/busy shows the meeting
    // itself at 09:00-10:00 and nothing else.
    await seed({ memo: { ...MEMO, to: "2026-05-19T09:30:00.000Z" }, proposedStart: "2026-05-19T09:30:00.000Z", proposedEnd: "2026-05-19T10:30:00.000Z" });
    const { cal } = calWith({ "alice@x.com": { busy: [{ start: LIVE_START, end: LIVE_END }] }, "bob@x.com": { busy: [{ start: LIVE_START, end: LIVE_END }] } });
    expect((await commit(cal)).status).toBe(200);
    expect(meetingUpdates(cal)).toEqual([{ eventId: "evt-g", changes: { start: "2026-05-19T09:30:00.000Z", end: "2026-05-19T10:30:00.000Z" } }]);
  });

  it("every snapshot participant has since declined: no read, the move lands", async () => {
    await seed({ memo: MEMO });
    const declined = meetingEvent({
      attendees: [
        { email: OWNER, self: true, responseStatus: "accepted" },
        { email: "alice@x.com", responseStatus: "declined" },
        { email: "bob@x.com", responseStatus: "declined" },
      ],
    });
    const { cal, spy } = calWith({}, declined);
    expect((await commit(cal)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect(((await taskRow()).body[GROUP_PLACEMENT_KEY] as GroupPlacementMemo).committed_at).toBeDefined();
  });

  it("the meeting already at its planned start: no read, no move, memo untouched", async () => {
    await seed({ memo: MEMO });
    const { cal, spy } = calWith({}, meetingEvent({ start: NEW_START, end: NEW_END }));
    expect((await commit(cal)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(0);
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
  });
});

// G23: GROUP_COST_MOVES_ENABLED off (the kill switch) is byte-for-byte main:
// a memo left from when it was on is never consulted, re-read or written.
describe("commit with group-cost moves off (G23)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let MEMO: GroupPlacementMemo;
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("DELETE FROM bookings").run();
    warn = vi.spyOn(console, "warn");
    MEMO = await memoWith();
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const staleLine = () => warn.mock.calls.find((c) => c[0] === "commit_group_move_stale");
  // The routes pass the flag; a caller that passes nothing gets main's commit.
  const OFF: Array<[string, { groupMovesEnabled?: boolean }]> = [
    ["flag false", { groupMovesEnabled: false }],
    ["flag absent", {}],
  ];
  const commitOff = (cal: MockCalendarProvider, flag: { groupMovesEnabled?: boolean }) =>
    commitPlan(env.DB, cal, "plan-g", OWNER, { participantTag: participantTagger(env), ...flag });

  it.each(OFF)("%s: a hold memo the organiser-only move disagrees with: the move commits, zero reads, no stale line, memo untouched", async (_n, flag) => {
    const hold = { ...MEMO, to: LIVE_START, committed_at: "2026-05-10T00:00:00.000Z" };
    await seed({ memo: hold, withChunk: true });
    const { cal, spy } = calWith();
    const res = await commitOff(cal, flag);
    expect(res).toEqual({ status: 200, body: { plan_hash: "plan-g", committed: 2 } });
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toEqual([{ eventId: "evt-g", changes: { start: NEW_START, end: NEW_END } }]);
    expect(staleLine()).toBeUndefined();
    const row = await taskRow();
    expect(row.body[GROUP_PLACEMENT_KEY]).toEqual(hold);
    expect(row.last_committed_move_at).not.toBeNull();
  });

  it.each(OFF)("%s: a memo that decided another slot: the move commits, memo untouched", async (_n, flag) => {
    const other = { ...MEMO, to: "2026-05-19T15:00:00.000Z" };
    await seed({ memo: other });
    const { cal, spy } = calWith();
    expect((await commitOff(cal, flag)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect(staleLine()).toBeUndefined();
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(other);
  });

  it.each(OFF)("%s: a fit memo naming this move: the participants are not re-read, the move commits, no committed_at stamped", async (_n, flag) => {
    await seed({ memo: MEMO });
    // Busy new since the decision: with the flag on this would be stale.
    const { cal, spy } = calWith({ "bob@x.com": { busy: [{ start: NEW_START, end: NEW_END }] } });
    expect((await commitOff(cal, flag)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(meetingUpdates(cal)).toHaveLength(1);
    expect(staleLine()).toBeUndefined();
    expect((await taskRow()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
  });
});
