import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { syncOwnedMeetings } from "../../src/meetings/sync";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { stampGroupPlacementStmt, type GroupPlacementMemo } from "../../src/group-moves/memo";

// Group-cost moves (internal design notes, "The
// memo"): the resolve's decision lives at tasks.body.group_placement, and the
// meeting sync runs at the start of every resolve, before the memo is read.
// A sync refresh (the event's title, length, start or attendee list changed)
// rewrites the row from the stored body, so the memo must come through it:
// otherwise every edit of the event would silently drop the decision and the
// fit cool-down's committed_at with it.

const OWNER = "me@x.com";
const WINDOW = { startMs: Date.parse("2026-05-18T00:00:00Z"), endMs: Date.parse("2026-05-25T00:00:00Z") };
// A memo exists only under GROUP_COST_MOVES_ENABLED, whose sync stores the
// attendee list (G22), so an attendee change alone refreshes the row.
const CFG = { churnMultiplierCap: 20, storeAttendees: true };

const event = (over: Record<string, unknown> = {}) => ({
  id: "evt1",
  summary: "Standup",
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

const MEMO: GroupPlacementMemo = {
  at: "2026-05-18T00:00:00.000Z",
  kind: "fit",
  from: "2026-05-19T09:00:00.000Z",
  to: "2026-05-20T09:00:00.000Z",
  fingerprint: "abc123",
  certified: true,
  attendees: 1,
  optical: 1,
  recheck: [{ p: "tag", busy: [] }],
};

async function row(): Promise<{ id: string; body: Record<string, unknown> }> {
  const r = await env.DB.prepare("SELECT id, body FROM tasks WHERE owner_subject = ?").bind(OWNER).first<{ id: string; body: string }>();
  if (!r) throw new Error("no meeting row");
  return { id: r.id, body: JSON.parse(r.body) as Record<string, unknown> };
}

describe("syncOwnedMeetings keeps a stored group_placement", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  for (const [what, over] of [
    ["the title", { summary: "Standup (renamed)" }],
    ["the length", { end: "2026-05-19T10:00:00Z" }],
    ["the start", { start: "2026-05-19T10:00:00Z", end: "2026-05-19T10:30:00Z" }],
    ["the attendee list", { attendees: [
      { email: "a@x.com", responseStatus: "accepted" },
      { email: "b@x.com", responseStatus: "needsAction" },
      { email: OWNER, self: true, responseStatus: "accepted" },
    ] }],
  ] as const) {
    it(`across a refresh that changes ${what}`, async () => {
      const cal = new MockCalendarProvider({});
      await syncOwnedMeetings(env.DB, cal, OWNER, [event()] as never, WINDOW.startMs, WINDOW.endMs, CFG);
      const { id } = await row();
      await stampGroupPlacementStmt(env.DB, OWNER, id, MEMO).run();
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.group_placement.committed_at', ?) WHERE id = ?")
        .bind("2026-05-17T00:00:00.000Z", id)
        .run();
      const before = (await row()).body;

      await syncOwnedMeetings(env.DB, cal, OWNER, [event(over)] as never, WINDOW.startMs, WINDOW.endMs, CFG);

      const after = (await row()).body;
      // The refresh did rewrite the row…
      expect(after).not.toEqual(before);
      // …and the memo, decision and facts, came through untouched.
      expect(after.group_placement).toEqual({ ...MEMO, committed_at: "2026-05-17T00:00:00.000Z" });
    });
  }
});
