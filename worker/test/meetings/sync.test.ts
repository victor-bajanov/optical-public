import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { computeOwnedMeetingRows, loadOwnedMeetingRows, syncOwnedMeetings } from "../../src/meetings/sync";
import { OPTICAL_MEETING_TASK_ID_KEY } from "../../src/providers/types";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";

const WINDOW = { startMs: Date.parse("2026-05-18T00:00:00Z"), endMs: Date.parse("2026-05-25T00:00:00Z") };
const CFG = { churnMultiplierCap: 20 };

describe("syncOwnedMeetings", () => {
  let db: D1Database;
  beforeEach(async () => {
    db = env.DB;
    await db.prepare("DELETE FROM tasks").run();
  });

  it("imports a new owned meeting as a tasks row and tags the event", async () => {
    const cal = new MockCalendarProvider({});
    const events = [
      {
        id: "evt1",
        summary: "Standup",
        start: "2026-05-19T09:00:00Z",
        end: "2026-05-19T09:30:00Z",
        extendedProperties: {},
        organizer: { self: true, email: "me@x.com" },
        attendees: [
          { email: "a@x.com", responseStatus: "accepted" },
          { email: "me@x.com", self: true, responseStatus: "accepted" },
        ],
      },
    ];
    await syncOwnedMeetings(db, cal, "me@x.com", events as any, WINDOW.startMs, WINDOW.endMs, CFG);

    const { results } = await db
      .prepare("SELECT id, body, status FROM tasks WHERE owner_subject = ?")
      .bind("me@x.com")
      .all<{ id: string; body: string; status: string }>();
    expect(results).toHaveLength(1);
    const row0 = results[0]!;
    const body = JSON.parse(row0.body);
    expect(body.context).toBe("meeting");
    expect(body.source).toEqual({ kind: "meeting", external_id: "evt1" });
    expect(body.must_include).toBe(true);
    expect(body.duration_minutes).toBe(30);
    // event tagged with the new row id
    expect(cal.lastUpdate?.changes.extendedProperties?.private?.[OPTICAL_MEETING_TASK_ID_KEY]).toBe(row0.id);
  });

  it("is idempotent: a second sync of the same event creates no second row", async () => {
    const cal = new MockCalendarProvider({});
    const tagged = [
      {
        id: "evt1",
        summary: "Standup",
        start: "2026-05-19T09:00:00Z",
        end: "2026-05-19T09:30:00Z",
        organizer: { self: true },
        attendees: [{ email: "a@x.com", responseStatus: "accepted" }],
        extendedProperties: { private: { [OPTICAL_MEETING_TASK_ID_KEY]: "task-existing" } },
      },
    ];
    // Seed the existing row:
    await db
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        "task-existing",
        "me@x.com",
        JSON.stringify({
          id: "task-existing",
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

    await syncOwnedMeetings(db, cal, "me@x.com", tagged as any, WINDOW.startMs, WINDOW.endMs, CFG);
    const { results } = await db.prepare("SELECT id FROM tasks WHERE owner_subject = ?").bind("me@x.com").all();
    expect(results).toHaveLength(1);
  });

  it("cancels a row whose in-window meeting event has vanished", async () => {
    const cal = new MockCalendarProvider({});
    await db
      .prepare(
        "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        "task-gone",
        "me@x.com",
        JSON.stringify({
          id: "task-gone",
          title: "Old",
          context: "meeting",
          priority: 100,
          duration_minutes: 30,
          earliest_start: "2026-05-19T09:00:00Z",
          must_include: true,
          source: { kind: "meeting", external_id: "evt-gone" },
          status: "pending",
        }),
        "pending",
        "2026-05-18T00:00:00Z",
        "2026-05-18T00:00:00Z",
      )
      .run();

    // No events this window → the in-window meeting row is cancelled.
    await syncOwnedMeetings(db, cal, "me@x.com", [], WINDOW.startMs, WINDOW.endMs, CFG);
    const row = await db.prepare("SELECT status FROM tasks WHERE id = ?").bind("task-gone").first<{ status: string }>();
    expect(row?.status).toBe("cancelled");
  });

  // Delegated access, decision 37 (card T13): a meeting imported from a
  // PRIVATE event carries source.private, so a delegate without private-event
  // access reads its title as "Busy". Kept in step with the live event.
  describe("private meetings (decision 37)", () => {
    const ev = (over: Record<string, unknown> = {}) => ({
      id: "evtP", summary: "Oncologist", start: "2026-05-19T09:00:00Z", end: "2026-05-19T09:30:00Z",
      extendedProperties: {}, organizer: { self: true, email: "me@x.com" },
      attendees: [{ email: "a@x.com", responseStatus: "accepted" }, { email: "me@x.com", self: true, responseStatus: "accepted" }],
      ...over,
    });
    const source = async () => {
      const r = await db.prepare("SELECT body FROM tasks WHERE owner_subject = ?").bind("me@x.com").first<{ body: string }>();
      return JSON.parse(r!.body).source;
    };

    const MARK = { ...CFG, markPrivate: true };

    it("imports a private event with source.private true", async () => {
      await syncOwnedMeetings(db, new MockCalendarProvider({}), "me@x.com", [ev({ private: true })] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: true });
    });

    it("DELEGATION_ENABLED off (markPrivate unset): rows are today's, never marked", async () => {
      await syncOwnedMeetings(db, new MockCalendarProvider({}), "me@x.com", [ev({ private: true })] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP" });
    });

    it("a refresh marks a row private when its event became private, and false when it stops being private", async () => {
      const cal = new MockCalendarProvider({});
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: false });
      await syncOwnedMeetings(db, cal, "me@x.com", [ev({ private: true })] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: true });
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: false });
    });

    // Fix list 1a: with the flag on the mark is always an explicit boolean
    // (an unmarked meeting row reads as private, fail closed: 1b), and a
    // flag-off sync strips it so rows return to today's shape.
    it("flag on: a public event writes private: false", async () => {
      await syncOwnedMeetings(db, new MockCalendarProvider({}), "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: false });
    });

    it("flag on: an unmarked (pre-flag) row of a public event becomes private: false", async () => {
      const cal = new MockCalendarProvider({});
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP" });
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP", private: false });
    });

    it("flag off: a sync strips a mark left from when the flag was on", async () => {
      const cal = new MockCalendarProvider({});
      await syncOwnedMeetings(db, cal, "me@x.com", [ev({ private: true })] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      await syncOwnedMeetings(db, cal, "me@x.com", [ev({ private: true })] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP" });
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, MARK);
      await syncOwnedMeetings(db, cal, "me@x.com", [ev()] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      expect(await source()).toEqual({ kind: "meeting", external_id: "evtP" });
    });
  });
});

// Meeting find, card M3b: the read-only prepare needs the rows the sync WOULD
// write, with no INSERT/UPDATE and no cal.updateEvent tag. syncOwnedMeetings is
// now loadOwnedMeetingRows + computeOwnedMeetingRows (pure) + the writer.
describe("computeOwnedMeetingRows", () => {
  const db = env.DB;
  beforeEach(async () => {
    await db.prepare("DELETE FROM tasks").run();
  });
  const OWNER = "me@x.com";
  const NOW = "2026-05-18T00:00:00.000Z";
  const meetingEvent = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    summary: `M ${id}`,
    start: "2026-05-19T09:00:00Z",
    end: "2026-05-19T09:30:00Z",
    extendedProperties: {},
    organizer: { self: true, email: OWNER },
    attendees: [
      { email: "a@x.com", responseStatus: "accepted" },
      { email: OWNER, self: true, responseStatus: "accepted" },
    ],
    ...over,
  });
  const row = (id: string, eventId: string, over: Record<string, unknown> = {}, status = "pending") => ({
    id,
    status,
    body: JSON.stringify({
      id,
      title: `M ${eventId}`,
      context: "meeting",
      priority: 100,
      duration_minutes: 30,
      must_include: true,
      earliest_start: "2026-05-19T09:00:00Z",
      source: { kind: "meeting", external_id: eventId },
      meeting_attendees: ["a@x.com"], // G18: a current row (a pre-G18 one is backfilled)
      status: "pending",
      ...over,
    }),
  });

  const plan = () => {
    let n = 0;
    return computeOwnedMeetingRows(
      [
        row("t-same", "ev-same"),
        row("t-moved", "ev-moved"),
        row("t-gone", "ev-gone"),
        row("t-gone-later", "ev-gone-later", { earliest_start: "2026-05-27T09:00:00Z" }),
        row("t-gone-cancelled", "ev-gone-cancelled", {}, "cancelled"),
      ],
      [
        meetingEvent("ev-new"),
        meetingEvent("ev-same"),
        meetingEvent("ev-moved", { start: "2026-05-20T09:00:00Z", end: "2026-05-20T10:00:00Z" }),
        // Not an owned movable meeting: someone else organises it.
        meetingEvent("ev-foreign", { organizer: { email: "b@x.com" } }),
      ] as any,
      WINDOW.startMs,
      WINDOW.endMs,
      CFG,
      NOW,
      () => `new-${++n}`,
    );
  };

  it("plans the insert, refresh, tag and in-window cancel the sync would write", () => {
    const p = plan();
    expect(p.upserts.map((u) => [u.kind, u.id, u.eventId])).toEqual([
      ["insert", "new-1", "ev-new"],
      ["update", "t-moved", "ev-moved"],
    ]);
    const inserted = JSON.parse(p.upserts[0]!.body);
    expect(inserted).toMatchObject({
      id: "new-1",
      context: "meeting",
      duration_minutes: 30,
      must_include: true,
      source: { kind: "meeting", external_id: "ev-new" },
      created_at: NOW,
      updated_at: NOW,
    });
    const refreshed = JSON.parse(p.upserts[1]!.body);
    expect(refreshed).toMatchObject({ duration_minutes: 60, earliest_start: "2026-05-20T09:00:00Z", updated_at: NOW });
    expect(p.tags).toEqual([{ eventId: "ev-new", taskId: "new-1" }]);
    // Out-of-window and already-cancelled rows are left alone.
    expect(p.cancels).toEqual(["t-gone"]);
    expect(p.now).toBe(NOW);
  });

  it("syncOwnedMeetings writes exactly the computed plan", async () => {
    const seed = [
      row("t-same", "ev-same"),
      row("t-moved", "ev-moved"),
      row("t-gone", "ev-gone"),
      row("t-gone-later", "ev-gone-later", { earliest_start: "2026-05-27T09:00:00Z" }),
      row("t-gone-cancelled", "ev-gone-cancelled", {}, "cancelled"),
    ];
    for (const r of seed) {
      await db
        .prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
        .bind(r.id, OWNER, r.body, r.status, "2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z")
        .run();
    }
    expect((await loadOwnedMeetingRows(db, OWNER)).map((r) => r.id).sort()).toEqual(seed.map((r) => r.id).sort());

    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    let n = 0;
    const spy = vi.spyOn(crypto, "randomUUID").mockImplementation(() => `new-${++n}` as `${string}-${string}-${string}-${string}-${string}`);
    const cal = new MockCalendarProvider({});
    try {
      const p = plan();
      n = 0;
      await syncOwnedMeetings(
        db,
        cal,
        OWNER,
        [
          meetingEvent("ev-new"),
          meetingEvent("ev-same"),
          meetingEvent("ev-moved", { start: "2026-05-20T09:00:00Z", end: "2026-05-20T10:00:00Z" }),
          meetingEvent("ev-foreign", { organizer: { email: "b@x.com" } }),
        ] as any,
        WINDOW.startMs,
        WINDOW.endMs,
        CFG,
      );
      const { results } = await db
        .prepare("SELECT id, body, status, created_at, updated_at FROM tasks WHERE owner_subject = ?")
        .bind(OWNER)
        .all<{ id: string; body: string; status: string; created_at: string; updated_at: string }>();
      const byId = new Map(results.map((r) => [r.id, r]));
      expect(byId.get("new-1")).toEqual({ id: "new-1", body: p.upserts[0]!.body, status: "pending", created_at: NOW, updated_at: NOW });
      expect(byId.get("t-moved")!.body).toBe(p.upserts[1]!.body);
      expect(byId.get("t-moved")!.updated_at).toBe(NOW);
      expect(byId.get("t-gone")!.status).toBe("cancelled");
      expect(byId.get("t-gone-later")!.status).toBe("pending");
      expect(byId.get("t-same")!.updated_at).toBe("2026-05-01T00:00:00Z");
      expect(cal.updated).toEqual([
        { eventId: "ev-new", changes: { extendedProperties: { private: { [OPTICAL_MEETING_TASK_ID_KEY]: "new-1" } } } },
      ]);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

// G18: the meeting sync stores the event's attendee addresses on the row, so
// an assistant can rebook "the same people" in another week. Every
// non-resource, non-self attendee is kept, declined ones included (they were
// invited; the rebook invites them again). Server-written, refreshed with the
// title. G22: only with GROUP_COST_MOVES_ENABLED (SyncOpts.storeAttendees,
// set by the prepare from readGroupMoveConfig); flag off is main's sync.
describe("meeting_attendees (G18)", () => {
  const ON = { ...CFG, storeAttendees: true };
  const OWNER = "me@x.com";
  const NOW = "2026-05-18T00:00:00.000Z";
  const ATTENDEES = [
    { email: "a@x.com", responseStatus: "accepted" },
    { email: "b@x.com", responseStatus: "declined" },
    { email: "c@x.com", responseStatus: "needsAction", optional: true },
    { email: "room-1@resource.calendar.google.com", resource: true, responseStatus: "accepted" },
    { email: OWNER, self: true, responseStatus: "accepted" },
  ];
  const ev = (over: Record<string, unknown> = {}) => ({
    id: "ev1",
    summary: "Planning",
    start: "2026-05-19T09:00:00Z",
    end: "2026-05-19T09:30:00Z",
    extendedProperties: {},
    organizer: { self: true, email: OWNER },
    attendees: ATTENDEES,
    ...over,
  });
  const storedRow = (over: Record<string, unknown> = {}) => ({
    id: "t1",
    status: "pending",
    body: JSON.stringify({
      id: "t1",
      title: "Planning",
      context: "meeting",
      priority: 100,
      duration_minutes: 30,
      must_include: true,
      earliest_start: "2026-05-19T09:00:00Z",
      source: { kind: "meeting", external_id: "ev1" },
      status: "pending",
      ...over,
    }),
  });
  const compute = (rows: ReturnType<typeof storedRow>[], events: unknown[]) =>
    computeOwnedMeetingRows(rows, events as any, WINDOW.startMs, WINDOW.endMs, ON, NOW, () => "new-1");

  it("a new meeting row stores every non-resource, non-self attendee address, declined included", () => {
    const p = compute([], [ev()]);
    expect(JSON.parse(p.upserts[0]!.body).meeting_attendees).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
  });

  it("an address listed twice (any case) is stored once", () => {
    const p = compute([], [ev({ attendees: [...ATTENDEES, { email: "A@X.com", responseStatus: "accepted" }] })]);
    expect(JSON.parse(p.upserts[0]!.body).meeting_attendees).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
  });

  it("a changed attendee list refreshes the row on its own; an unchanged one writes nothing", () => {
    const current = storedRow({ meeting_attendees: ["a@x.com", "b@x.com", "c@x.com"] });
    expect(compute([current], [ev()]).upserts).toEqual([]);
    const p = compute([current], [ev({ attendees: [...ATTENDEES, { email: "d@x.com", responseStatus: "needsAction" }] })]);
    expect(p.upserts).toHaveLength(1);
    expect(JSON.parse(p.upserts[0]!.body)).toMatchObject({
      title: "Planning",
      meeting_attendees: ["a@x.com", "b@x.com", "c@x.com", "d@x.com"],
      updated_at: NOW,
    });
  });

  it("a row imported before G18 (no meeting_attendees) is backfilled on the next sync", () => {
    const p = compute([storedRow()], [ev()]);
    expect(p.upserts).toHaveLength(1);
    expect(JSON.parse(p.upserts[0]!.body).meeting_attendees).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
  });

  it("a title refresh carries the current attendees, and keeps user-set fields", () => {
    const p = compute(
      [storedRow({ meeting_attendees: ["gone@x.com"], priority: 40, attendee_enforcement: "not_declined" })],
      [ev({ summary: "Planning v2" })],
    );
    expect(JSON.parse(p.upserts[0]!.body)).toMatchObject({
      title: "Planning v2",
      meeting_attendees: ["a@x.com", "b@x.com", "c@x.com"],
      priority: 40,
      attendee_enforcement: "not_declined",
    });
  });

  it("syncOwnedMeetings writes the attendees to D1", async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
    const cal = new MockCalendarProvider({});
    await syncOwnedMeetings(env.DB, cal, OWNER, [ev()] as any, WINDOW.startMs, WINDOW.endMs, ON);
    const r = await env.DB.prepare("SELECT json_extract(body, '$.meeting_attendees') AS a FROM tasks WHERE owner_subject = ?")
      .bind(OWNER)
      .first<{ a: string }>();
    expect(JSON.parse(r!.a)).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
  });

  // G22: GROUP_COST_MOVES_ENABLED off (storeAttendees unset): the sync is
  // main's. It stores no attendee list, and a row it wouldn't have refreshed
  // on main is not rewritten (no backfill, no updated_at bump).
  describe("with GROUP_COST_MOVES_ENABLED off (G22)", () => {
    const off = (rows: ReturnType<typeof storedRow>[], events: unknown[]) =>
      computeOwnedMeetingRows(rows, events as any, WINDOW.startMs, WINDOW.endMs, CFG, NOW, () => "new-1");

    it("a new meeting row carries no meeting_attendees", () => {
      const p = off([], [ev()]);
      expect(p.upserts).toHaveLength(1);
      expect("meeting_attendees" in JSON.parse(p.upserts[0]!.body)).toBe(false);
    });

    it("an unchanged meeting row without the field is not backfilled", () => {
      expect(off([storedRow()], [ev()]).upserts).toEqual([]);
    });

    it("an attendee change alone writes nothing", () => {
      const p = off([storedRow()], [ev({ attendees: [...ATTENDEES, { email: "d@x.com", responseStatus: "needsAction" }] })]);
      expect(p.upserts).toEqual([]);
    });

    it("a list stored while the flag was on is left alone: no rewrite for it, and a title refresh keeps it (main keeps unknown body keys)", () => {
      expect(off([storedRow({ meeting_attendees: ["gone@x.com"] })], [ev()]).upserts).toEqual([]);
      const p = off([storedRow({ meeting_attendees: ["gone@x.com"] })], [ev({ summary: "Planning v2" })]);
      expect(JSON.parse(p.upserts[0]!.body)).toMatchObject({ title: "Planning v2", meeting_attendees: ["gone@x.com"] });
    });

    it("a sync of unchanged meetings writes no row and changes no updated_at", async () => {
      await env.DB.prepare("DELETE FROM tasks").run();
      const stamp = "2026-05-01T00:00:00.000Z";
      const row = storedRow({ created_at: stamp, updated_at: stamp });
      await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
        .bind(row.id, OWNER, row.body, "pending", stamp, stamp).run();
      await syncOwnedMeetings(env.DB, new MockCalendarProvider({}), OWNER, [ev()] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      const after = await env.DB.prepare("SELECT body, updated_at FROM tasks WHERE id = ?").bind(row.id).first<{ body: string; updated_at: string }>();
      expect(after!.updated_at).toBe(stamp);
      expect(after!.body).toBe(row.body);
    });

    it("syncOwnedMeetings stores no attendees on a new row", async () => {
      await env.DB.prepare("DELETE FROM tasks").run();
      await syncOwnedMeetings(env.DB, new MockCalendarProvider({}), OWNER, [ev()] as any, WINDOW.startMs, WINDOW.endMs, CFG);
      const r = await env.DB.prepare("SELECT json_type(body, '$.meeting_attendees') AS t FROM tasks WHERE owner_subject = ?")
        .bind(OWNER)
        .first<{ t: string | null }>();
      expect(r!.t).toBeNull();
    });
  });
});
