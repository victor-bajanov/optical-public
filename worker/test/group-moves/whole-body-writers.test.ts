// G19: the group-placement memo (tasks.body.group_placement) is written by
// the resolve and commit on `$.group_placement` alone, leaving `updated_at`
// untouched, so no updated_at CAS can see it. The two writers that rewrite the
// whole body after reading it (the PATCH /v1/tasks/{id} row UPDATE and the
// meeting sync's refresh UPDATE) therefore take the memo from the row at write
// time, in SQL: a memo stamped, cleared or marked committed between their read
// and their write survives, and their stale copy is never written back.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../../src/env";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import { tasksApp } from "../../src/handlers/tasks";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { patchTaskRowStmt } from "../../src/db/d1";
import { syncOwnedMeetings } from "../../src/meetings/sync";
import {
  clearGroupPlacementStmt,
  markGroupPlacementCommittedStmt,
  stampGroupPlacementStmt,
  type GroupPlacementMemo,
} from "../../src/group-moves/memo";

const OWNER = "g19@org";
const M = "19191919-1919-4919-8919-191919191919";
const WINDOW = { startMs: Date.parse("2099-05-18T00:00:00Z"), endMs: Date.parse("2099-05-25T00:00:00Z") };

const MEMO_A: GroupPlacementMemo = {
  at: "2099-05-10T01:00:00.000Z", kind: "fit", from: "2099-05-19T09:00:00.000Z", to: "2099-05-19T13:00:00.000Z",
  fingerprint: "fp-a", certified: true, attendees: 2, optical: 1,
  recheck: [{ p: "0123456789abcdef0123456789abcdef", busy: [["2099-05-19T13:00:00.000Z", "2099-05-19T13:30:00.000Z"]] }],
};
// No facts: a stamp never writes one (G13 review fix 5); commit's
// committed_at is the `committed` write below.
const MEMO_B: GroupPlacementMemo = {
  at: "2099-05-10T02:00:00.000Z", kind: "displaced", from: "2099-05-19T09:00:00.000Z", to: "2099-05-20T10:00:00.000Z",
  fingerprint: "fp-b", certified: false, attendees: 3, optical: 2,
};

function meetingBody(placement?: unknown, title = "Planning") {
  const now = "2099-05-10T00:00:00.000Z";
  return {
    id: M, title, context: "meeting", priority: 100, duration_minutes: 30, must_include: true,
    earliest_start: "2099-05-19T09:00:00.000Z", source: { kind: "meeting", external_id: "ev1" },
    meeting_attendees: ["a@x.com"], status: "pending", created_at: now, updated_at: now,
    ...(placement !== undefined ? { group_placement: placement } : {}),
  };
}

async function seed(placement?: unknown) {
  const b = meetingBody(placement);
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(M, OWNER, JSON.stringify(b), "pending", b.created_at, b.updated_at).run();
}

const stored = async () =>
  JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M).first<{ body: string }>())!.body) as Record<string, unknown>;

/** A write that lands between a writer's read and its write. */
const concurrent = {
  stampB: () => stampGroupPlacementStmt(env.DB, OWNER, M, MEMO_B).run(),
  clearA: () => clearGroupPlacementStmt(env.DB, OWNER, M, MEMO_A).run(),
  committed: () => markGroupPlacementCommittedStmt(env.DB, OWNER, M, "2099-05-12T00:00:00.000Z").run(),
};

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM tasks").run();
});

describe("patchTaskRowStmt keeps the memo stored at write time (G19)", () => {
  const write = (body: unknown) =>
    patchTaskRowStmt(env.DB, OWNER, M, { body, updatedAt: "2099-05-11T00:00:00.000Z" }).run();

  it("a restamp after the read survives the stale copy", async () => {
    await seed(MEMO_A);
    await concurrent.stampB();
    await write({ ...meetingBody(MEMO_A), priority: 40 });
    const b = await stored();
    expect(b.priority).toBe(40);
    expect(b.group_placement).toEqual(MEMO_B);
  });

  it("a clear after the read is not resurrected", async () => {
    await seed(MEMO_A);
    await concurrent.clearA();
    await write({ ...meetingBody(MEMO_A), priority: 40 });
    const b = await stored();
    expect(b.priority).toBe(40);
    expect("group_placement" in b).toBe(false);
  });

  it("a committed_at stamped after the read is kept", async () => {
    await seed(MEMO_A);
    await concurrent.committed();
    await write({ ...meetingBody(MEMO_A), priority: 40 });
    expect((await stored()).group_placement).toEqual({ ...MEMO_A, committed_at: "2099-05-12T00:00:00.000Z" });
  });

  it("a first stamp after a read of a memo-less row is not dropped", async () => {
    await seed();
    await concurrent.stampB();
    await write({ ...meetingBody(), priority: 40 });
    expect((await stored()).group_placement).toEqual(MEMO_B);
  });

  it("no race: a memo row keeps its memo; a memo-less row gets none even if the body names one", async () => {
    await seed(MEMO_A);
    await write({ ...meetingBody(MEMO_A), priority: 40 });
    expect((await stored()).group_placement).toEqual(MEMO_A);

    await env.DB.prepare("DELETE FROM tasks").run();
    await seed();
    await write({ ...meetingBody(MEMO_A), priority: 41 });
    const b = await stored();
    expect(b.priority).toBe(41);
    expect("group_placement" in b).toBe(false);
  });

  it("an odd stored value is kept verbatim (a string stays a string, null members stay)", async () => {
    for (const odd of ["just-text", { ...MEMO_A, extra: { a: null } }, null]) {
      await env.DB.prepare("DELETE FROM tasks").run();
      await seed(odd);
      await write({ ...meetingBody(MEMO_A), priority: 40 });
      const b = await stored();
      expect("group_placement" in b).toBe(true);
      expect(b.group_placement).toEqual(odd);
    }
  });

  it("stays owner-scoped", async () => {
    await seed(MEMO_A);
    const res = await patchTaskRowStmt(env.DB, "other@org", M, { body: { id: M, title: "x" }, updatedAt: "2099-05-11T00:00:00.000Z" }).run();
    expect(res.meta.changes).toBe(0);
    expect((await stored()).title).toBe("Planning");
  });
});

describe("PATCH /v1/tasks/{id}: a memo write landing mid-request survives (G19)", () => {
  // The done-recolor's calendar read runs between the handler's row read and
  // its batch: the concurrent write lands there.
  class RacingCalendar extends MockCalendarProvider {
    constructor(private readonly race: () => Promise<unknown>) { super({}); }
    override async fetchEventsInWindow(start: string, end: string, opts?: { syncToken?: boolean }) {
      await this.race();
      return super.fetchEventsInWindow(start, end, opts);
    }
  }
  function mount(cal: CalendarProvider) {
    const app = new OpenAPIHono<{ Bindings: Env; Variables: { ownerSubject: string; calendarProvider?: CalendarProvider } }>();
    app.use("*", async (c, next) => {
      c.set("ownerSubject", OWNER);
      c.set("calendarProvider", cal);
      await next();
    });
    app.route("/", tasksApp);
    return app;
  }
  const patchDone = (race: () => Promise<unknown>) =>
    mount(new RacingCalendar(race)).request(`/${M}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    }, env);

  for (const [label, seedWith, race, expected] of [
    ["a restamp", MEMO_A, concurrent.stampB, MEMO_B],
    ["a clear", MEMO_A, concurrent.clearA, undefined],
    ["a first stamp", undefined, concurrent.stampB, MEMO_B],
  ] as const) {
    it(`${label} between the read and the write is what the row keeps`, async () => {
      await seed(seedWith);
      const r = await patchDone(race);
      expect(r.status).toBe(200);
      const b = await stored();
      expect(b.status).toBe("done");
      expect(b.group_placement).toEqual(expected);
      if (expected === undefined) expect("group_placement" in b).toBe(false);
    });
  }
});

describe("the meeting sync refresh keeps the memo stored at write time (G19)", () => {
  /** env.DB, with `race` run right after the sync's row read returns. */
  function racingDb(race: () => Promise<unknown>): D1Database {
    const real = env.DB;
    return new Proxy(real, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!/^SELECT id, body, status FROM tasks/.test(sql)) return stmt;
            return {
              bind: (...args: unknown[]) => {
                const bound = stmt.bind(...args);
                return {
                  all: async <T>() => {
                    const res = await bound.all<T>();
                    await race();
                    return res;
                  },
                };
              },
            };
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as D1Database;
  }
  const renamed = [{
    id: "ev1", summary: "Planning (renamed)", start: "2099-05-19T09:00:00.000Z", end: "2099-05-19T09:30:00.000Z",
    organizer: { self: true }, attendees: [{ email: "a@x.com", responseStatus: "accepted" }], extendedProperties: {},
  }];
  const sync = (db: D1Database) =>
    syncOwnedMeetings(db, new MockCalendarProvider({}), OWNER, renamed as any, WINDOW.startMs, WINDOW.endMs, { churnMultiplierCap: 20 });

  it("a restamp after the read survives the refresh", async () => {
    await seed(MEMO_A);
    await sync(racingDb(concurrent.stampB));
    const b = await stored();
    expect(b.title).toBe("Planning (renamed)");
    expect(b.group_placement).toEqual(MEMO_B);
  });

  it("a clear after the read is not resurrected", async () => {
    await seed(MEMO_A);
    await sync(racingDb(concurrent.clearA));
    const b = await stored();
    expect(b.title).toBe("Planning (renamed)");
    expect("group_placement" in b).toBe(false);
  });

  it("a committed_at stamped after the read is kept", async () => {
    await seed(MEMO_A);
    await sync(racingDb(concurrent.committed));
    expect((await stored()).group_placement).toEqual({ ...MEMO_A, committed_at: "2099-05-12T00:00:00.000Z" });
  });

  it("a first stamp after a read of a memo-less row is not dropped", async () => {
    await seed();
    await sync(racingDb(concurrent.stampB));
    expect((await stored()).group_placement).toEqual(MEMO_B);
  });

  it("no race: a refresh keeps a stored memo, and a memo-less row gets none", async () => {
    await seed(MEMO_A);
    await sync(env.DB);
    let b = await stored();
    expect(b.title).toBe("Planning (renamed)");
    expect(b.group_placement).toEqual(MEMO_A);

    await env.DB.prepare("DELETE FROM tasks").run();
    await seed();
    await sync(env.DB);
    b = await stored();
    expect(b.title).toBe("Planning (renamed)");
    expect("group_placement" in b).toBe(false);
  });
});
