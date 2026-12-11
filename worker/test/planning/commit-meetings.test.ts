import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { commitPlan } from "../../src/planning/commit";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { insertProposedPlan } from "../../src/planning/proposed-plans";

async function seedMeetingMovePlan(
  db: D1Database,
  opts: {
    eventId: string;
    liveStart: string;
    liveEnd: string;
    proposedStart: string;
    proposedEnd: string;
  },
): Promise<{ planHash: string; meetingTaskId: string; ownerSubject: string }> {
  const ownerSubject = "me@x.com";
  const meetingTaskId = `task-${opts.eventId}`;
  const planHash = `plan-${opts.eventId}`;

  await db
    .prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    )
    .bind(
      meetingTaskId,
      ownerSubject,
      JSON.stringify({
        id: meetingTaskId,
        title: "1:1",
        context: "meeting",
        priority: 100,
        duration_minutes: 30,
        must_include: true,
        source: { kind: "meeting", external_id: opts.eventId },
        status: "pending",
      }),
      "pending",
      "2026-05-18T00:00:00Z",
      "2026-05-18T00:00:00Z",
    )
    .run();

  await insertProposedPlan(
    db,
    planHash,
    {
      schedule: [
        {
          task_id: meetingTaskId,
          chunk_id: `${meetingTaskId}#0`,
          start: opts.proposedStart,
          end: opts.proposedEnd,
          context: "meeting",
        },
      ],
      dropped: [],
      window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
    },
    "2026-05-18T00:00:00Z",
    "2099-01-01T00:00:00Z",
    ownerSubject,
  );

  return { planHash, meetingTaskId, ownerSubject };
}

describe("commit meeting move", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("DELETE FROM bookings").run();
  });

  it("patches the meeting's real event with notify and never creates a chunk event", async () => {
    // Seed a meeting task row whose source.external_id = evt1.
    await env.DB
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        "task-m1",
        "me@x.com",
        JSON.stringify({
          id: "task-m1",
          title: "Standup",
          context: "meeting",
          priority: 100,
          duration_minutes: 30,
          must_include: true,
          source: { kind: "meeting", external_id: "evt1" },
          status: "pending",
        }),
        "pending",
        "2026-05-18T00:00:00Z",
        "2026-05-18T00:00:00Z",
      )
      .run();

    // Calendar already has evt1 at 09:00; the plan moves it to 10:00.
    const cal = new MockCalendarProvider({
      events: [
        {
          id: "evt1",
          summary: "Standup",
          start: "2026-05-19T09:00:00Z",
          end: "2026-05-19T09:30:00Z",
          extendedProperties: {},
        },
      ],
    });

    await insertProposedPlan(
      env.DB,
      "plan-m1",
      {
        schedule: [
          {
            task_id: "task-m1",
            chunk_id: "task-m1#0",
            start: "2026-05-19T10:00:00Z",
            end: "2026-05-19T10:30:00Z",
            context: "meeting",
          },
        ],
        dropped: [],
        window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      },
      "2026-05-18T00:00:00Z",
      "2099-01-01T00:00:00Z",
      "me@x.com",
    );

    const res = await commitPlan(env.DB, cal, "plan-m1", "me@x.com");
    expect(res.status).toBe(200);

    // The real event must be patched with the new time and notifyAttendees.
    expect(cal.lastUpdate).toMatchObject({
      eventId: "evt1",
      changes: { start: "2026-05-19T10:00:00Z", end: "2026-05-19T10:30:00Z" },
      opts: { notifyAttendees: true },
    });

    // No scheduler chunk event should have been created.
    expect(cal.getCreated()).toHaveLength(0);
  });

  it("does not patch when the meeting stays at its current time", async () => {
    // Seed the same meeting task.
    await env.DB
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        "task-m2",
        "me@x.com",
        JSON.stringify({
          id: "task-m2",
          title: "Standup",
          context: "meeting",
          priority: 100,
          duration_minutes: 30,
          must_include: true,
          source: { kind: "meeting", external_id: "evt2" },
          status: "pending",
        }),
        "pending",
        "2026-05-18T00:00:00Z",
        "2026-05-18T00:00:00Z",
      )
      .run();

    // Calendar has evt2 at 09:00; the plan also puts it at 09:00 (no move).
    const cal = new MockCalendarProvider({
      events: [
        {
          id: "evt2",
          summary: "Standup",
          start: "2026-05-19T09:00:00Z",
          end: "2026-05-19T09:30:00Z",
          extendedProperties: {},
        },
      ],
    });

    await insertProposedPlan(
      env.DB,
      "plan-m2",
      {
        schedule: [
          {
            task_id: "task-m2",
            chunk_id: "task-m2#0",
            start: "2026-05-19T09:00:00Z",
            end: "2026-05-19T09:30:00Z",
            context: "meeting",
          },
        ],
        dropped: [],
        window: { start: "2026-05-18T00:00:00Z", end: "2026-05-25T00:00:00Z" },
      },
      "2026-05-18T00:00:00Z",
      "2099-01-01T00:00:00Z",
      "me@x.com",
    );

    const res = await commitPlan(env.DB, cal, "plan-m2", "me@x.com");
    expect(res.status).toBe(200);

    // No updateEvent call since the time did not change.
    expect(cal.lastUpdate).toBeUndefined();
    expect(cal.getCreated()).toHaveLength(0);
  });

  it("does not patch when the meeting stays at its current time, even when the plan's end differs from the live end", async () => {
    // SR-04: the plan's end is the length the resolve saw; the calendar's is the
    // truth. An unmoved start means no update and no attendee notification,
    // whichever way the lengths disagree.
    for (const [eventId, proposedEnd] of [["evt-len-long", "2026-05-20T06:00:00.000Z"], ["evt-len-short", "2026-05-20T03:15:00.000Z"]] as const) {
      const { planHash, meetingTaskId, ownerSubject } = await seedMeetingMovePlan(env.DB, {
        eventId,
        liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:30:00.000Z",
        proposedStart: "2026-05-20T03:00:00.000Z", proposedEnd,
      });
      const cal = new MockCalendarProvider({
        events: [{ id: eventId, summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:30:00.000Z", extendedProperties: {} }],
      });
      const res = await commitPlan(env.DB, cal, planHash, ownerSubject);
      expect(res.status, eventId).toBe(200);
      expect(cal.lastUpdate, eventId).toBeUndefined();
      expect((await cal.getEvent(eventId))!.end, eventId).toBe("2026-05-20T03:30:00.000Z");
      const row = await env.DB.prepare("SELECT last_committed_move_at FROM tasks WHERE id = ?").bind(meetingTaskId).first<{ last_committed_move_at: string | null }>();
      expect(row?.last_committed_move_at, eventId).toBeNull();
    }
  });

  it("a moved meeting keeps its live length, whatever the plan's end says (SR-04)", async () => {
    const { planHash, meetingTaskId, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-len-move",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:45:00.000Z",
      proposedStart: "2026-05-20T05:00:00.000Z", proposedEnd: "2026-05-20T08:00:00.000Z",
    });
    const cal = new MockCalendarProvider({
      events: [{ id: "evt-len-move", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:45:00.000Z", extendedProperties: {} }],
    });
    const info = vi.spyOn(console, "info");
    try {
      const res = await commitPlan(env.DB, cal, planHash, ownerSubject);
      expect(res.status).toBe(200);
      expect(cal.lastUpdate).toEqual({
        eventId: "evt-len-move",
        changes: { start: "2026-05-20T05:00:00.000Z", end: "2026-05-20T05:45:00.000Z" },
        opts: { notifyAttendees: true },
      });
      const kept = info.mock.calls.filter((c) => c[0] === "commit_meeting_length_kept");
      expect(kept).toEqual([["commit_meeting_length_kept", { taskId: meetingTaskId, planned_minutes: 180, live_minutes: 45 }]]);
    } finally {
      info.mockRestore();
    }
  });

  it("a moved meeting whose live length can't be read is not moved (fail closed), and the commit still succeeds", async () => {
    const { planHash, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-len-unreadable",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "",
      proposedStart: "2026-05-20T05:00:00.000Z", proposedEnd: "2026-05-20T05:30:00.000Z",
    });
    const cal = new MockCalendarProvider({
      events: [{ id: "evt-len-unreadable", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:30:00.000Z", extendedProperties: {} }],
    });
    // A provider read whose end doesn't parse (the mock's own window filter would drop it).
    vi.spyOn(cal, "fetchEventsInWindow").mockResolvedValue({
      events: [{ id: "evt-len-unreadable", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "", extendedProperties: {} }],
      nextSyncToken: "",
    });
    const warn = vi.spyOn(console, "warn");
    try {
      const res = await commitPlan(env.DB, cal, planHash, ownerSubject);
      expect(res.status).toBe(200);
      expect(cal.lastUpdate).toBeUndefined();
      const skipped = warn.mock.calls.filter((c) => c[0] === "commit_meeting_length_unreadable");
      expect(skipped).toHaveLength(1);
      const row = await env.DB.prepare("SELECT last_committed_move_at FROM tasks WHERE id = 'task-evt-len-unreadable'").first<{ last_committed_move_at: string | null }>();
      expect(row?.last_committed_move_at).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("a moved zero-length meeting keeps its zero length", async () => {
    const { planHash, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-len-zero",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:00:00.000Z",
      proposedStart: "2026-05-20T05:00:00.000Z", proposedEnd: "2026-05-20T05:15:00.000Z",
    });
    const cal = new MockCalendarProvider({
      events: [{ id: "evt-len-zero", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:00:00.000Z", extendedProperties: {} }],
    });
    const res = await commitPlan(env.DB, cal, planHash, ownerSubject);
    expect(res.status).toBe(200);
    expect(cal.lastUpdate?.changes).toEqual({ start: "2026-05-20T05:00:00.000Z", end: "2026-05-20T05:00:00.000Z" });
    expect(cal.lastUpdate?.opts).toEqual({ notifyAttendees: true });
  });

  it("stamps last_committed_move_at when a meeting actually moves, not on a no-op", async () => {
    const { planHash, meetingTaskId, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-move-1",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:30:00.000Z",
      proposedStart: "2026-05-20T05:00:00.000Z", proposedEnd: "2026-05-20T05:30:00.000Z",
    });
    const cal = new MockCalendarProvider({
      events: [{ id: "evt-move-1", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:30:00.000Z", extendedProperties: {} }],
    });

    await commitPlan(env.DB, cal, planHash, ownerSubject);

    const row = await env.DB.prepare("SELECT last_committed_move_at FROM tasks WHERE id = ?").bind(meetingTaskId).first<{ last_committed_move_at: string | null }>();
    expect(row?.last_committed_move_at).toBeTruthy();
    expect(Number.isFinite(Date.parse(row!.last_committed_move_at!))).toBe(true);
  });

  it("does NOT stamp last_committed_move_at when the meeting time is unchanged", async () => {
    const { planHash, meetingTaskId, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-noop-1",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:30:00.000Z",
      proposedStart: "2026-05-20T03:00:00.000Z", proposedEnd: "2026-05-20T03:30:00.000Z",
    });
    const cal = new MockCalendarProvider({
      events: [{ id: "evt-noop-1", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:30:00.000Z", extendedProperties: {} }],
    });

    await commitPlan(env.DB, cal, planHash, ownerSubject);

    const row = await env.DB.prepare("SELECT last_committed_move_at FROM tasks WHERE id = ?").bind(meetingTaskId).first<{ last_committed_move_at: string | null }>();
    expect(row?.last_committed_move_at).toBeNull();
  });

  it("syncs a public booking's row when the moved meeting is that booking's real event", async () => {
    // The moved meeting's calendar event is also a claimed public-booking slot:
    // bookings.google_event_id points at the same event the plan relocates.
    const { planHash, ownerSubject } = await seedMeetingMovePlan(env.DB, {
      eventId: "evt-booking-1",
      liveStart: "2026-05-20T03:00:00.000Z", liveEnd: "2026-05-20T03:30:00.000Z",
      proposedStart: "2026-05-20T05:00:00.000Z", proposedEnd: "2026-05-20T05:30:00.000Z",
    });
    await env.DB
      .prepare(
        `INSERT INTO bookings (id, owner_subject, slug, start_utc, end_utc, duration_minutes,
           booker_name, booker_email, booker_note, ip_hash, status, google_event_id, created_at, updated_at)
         VALUES (?,?,?,?,?,30,'Sam','sam@example.com',NULL,'h','confirmed',?,'2026-05-18T00:00:00Z','2026-05-18T00:00:00Z')`,
      )
      .bind("booking-1", ownerSubject, "victor", "2026-05-20T03:00:00Z", "2026-05-20T03:30:00Z", "evt-booking-1")
      .run();

    const cal = new MockCalendarProvider({
      events: [{ id: "evt-booking-1", summary: "1:1", start: "2026-05-20T03:00:00.000Z", end: "2026-05-20T03:30:00.000Z", extendedProperties: {} }],
    });

    const res = await commitPlan(env.DB, cal, planHash, ownerSubject);
    expect(res.status).toBe(200);

    const row = await env.DB
      .prepare("SELECT start_utc, end_utc, updated_at FROM bookings WHERE id = ?")
      .bind("booking-1")
      .first<{ start_utc: string; end_utc: string; updated_at: string }>();
    expect(row?.start_utc).toBe("2026-05-20T05:00:00Z");
    expect(row?.end_utc).toBe("2026-05-20T05:30:00Z");
    expect(row?.updated_at).not.toBe("2026-05-18T00:00:00Z");
  });
});
