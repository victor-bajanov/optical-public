// Recurring external meetings through optical's REAL calendar providers
// (calendar-mocks models daily and weekly series on Google and Graph). A
// weekly Mon/Wed/Fri series the user made in their own calendar
// client, two weeks long, is read through the CalendarProvider interface
// exactly as resolve and the webhook path read it: the window read must
// return one busy event per occurrence (never the series master), free/busy
// must report each occurrence, and incremental sync must report a change to
// ONE occurrence as that occurrence alone. Written once for both providers;
// the adapter holds only the external client's raw API calls (optical never
// creates a series, so there is no provider method to drive them through).
import { describe, it, expect, beforeAll } from "vitest";
import { GoogleCalendarProvider } from "../../src/providers/google-calendar-provider";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import type { ProviderName } from "../../src/providers/provider-name";
import { CAST, PROVIDERS, createWorld, signIn, staticToken, type World } from "./fake-world";

const DEPLOYMENT = "https://scheduler.test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);
/** `YYYY-MM-DDTHH:MM:SS` in UTC, the wall-clock form both APIs take with a zone. */
const wall = (t: number) => iso(t).slice(0, 19);

/** The first Monday 00:00 UTC at least two days out: always in the future
 *  (the Microsoft delta horizon is anchored on real now). */
const monday = (() => {
  const from = Math.ceil((Date.now() + 2 * DAY) / DAY) * DAY;
  const dow = new Date(from).getUTCDay(); // 0 = Sunday
  return from + ((8 - dow) % 7) * DAY;
})();
const WEEK = { start: iso(monday), end: iso(monday + 7 * DAY) };
/** The series: Mon/Wed/Fri 10:00-11:00 UTC, six occurrences over two weeks. */
const at = (day: number) => monday + day * DAY + 10 * HOUR;
const MON = at(0);
const WED = at(2);
const FRI = at(4);

interface Adapter {
  build(world: World, token: string): CalendarProvider;
  /** Creates the series in the user's calendar as another client would; returns the master's id. */
  createSeries(world: World, token: string, summary: string): Promise<string>;
  deleteOccurrence(world: World, token: string, id: string): Promise<void>;
  moveOccurrence(world: World, token: string, id: string, start: number): Promise<void>;
  renameSeries(world: World, token: string, masterId: string, summary: string): Promise<void>;
}

async function raw(world: World, token: string, method: string, url: string, body?: unknown): Promise<unknown> {
  const res = await world.fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

const GCAL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const GRAPH = "https://graph.microsoft.com/v1.0/me/events";

const ADAPTERS: Record<ProviderName, Adapter> = {
  google: {
    build: (world, token) =>
      new GoogleCalendarProvider({ calendarId: "primary", getAccessToken: staticToken(token), fetch: world.fetch, deploymentId: DEPLOYMENT }),
    createSeries: async (world, token, summary) => {
      const ev = (await raw(world, token, "POST", GCAL, {
        summary,
        start: { dateTime: wall(MON), timeZone: "UTC" },
        end: { dateTime: wall(MON + HOUR), timeZone: "UTC" },
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=6"],
      })) as { id: string };
      return ev.id;
    },
    deleteOccurrence: async (world, token, id) => { await raw(world, token, "DELETE", `${GCAL}/${encodeURIComponent(id)}`); },
    moveOccurrence: async (world, token, id, start) => {
      await raw(world, token, "PATCH", `${GCAL}/${encodeURIComponent(id)}`, {
        start: { dateTime: iso(start) }, end: { dateTime: iso(start + HOUR) },
      });
    },
    renameSeries: async (world, token, masterId, summary) => {
      await raw(world, token, "PATCH", `${GCAL}/${encodeURIComponent(masterId)}`, { summary });
    },
  },
  microsoft: {
    build: (world, token) =>
      new MicrosoftCalendarProvider({ getAccessToken: staticToken(token), fetch: world.fetch, deploymentId: DEPLOYMENT }),
    createSeries: async (world, token, summary) => {
      const ev = (await raw(world, token, "POST", GRAPH, {
        subject: summary,
        start: { dateTime: wall(MON), timeZone: "UTC" },
        end: { dateTime: wall(MON + HOUR), timeZone: "UTC" },
        recurrence: {
          pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday", "friday"], firstDayOfWeek: "monday" },
          range: { type: "numbered", startDate: wall(MON).slice(0, 10), numberOfOccurrences: 6 },
        },
      })) as { id: string };
      return ev.id;
    },
    deleteOccurrence: async (world, token, id) => { await raw(world, token, "DELETE", `${GRAPH}/${encodeURIComponent(id)}`); },
    moveOccurrence: async (world, token, id, start) => {
      await raw(world, token, "PATCH", `${GRAPH}/${encodeURIComponent(id)}`, {
        start: { dateTime: wall(start), timeZone: "UTC" }, end: { dateTime: wall(start + HOUR), timeZone: "UTC" },
      });
    },
    renameSeries: async (world, token, masterId, summary) => {
      await raw(world, token, "PATCH", `${GRAPH}/${encodeURIComponent(masterId)}`, { subject: summary });
    },
  },
};

describe.each(PROVIDERS)("a recurring external meeting through the CalendarProvider (%s)", (provider) => {
  const adapter = ADAPTERS[provider];
  let world: World;
  let token: string;
  let cal: CalendarProvider;
  let masterId = "";
  let syncToken = "";
  /** Occurrence ids by start (ms), from optical's own window read. */
  const idAt = new Map<number, string>();
  /** Every occurrence id optical has read, both weeks. */
  const knownIds = new Set<string>();

  beforeAll(async () => {
    world = await createWorld();
    token = (await signIn(world, provider, CAST[provider].a)).accessToken;
    cal = adapter.build(world, token);
    masterId = await adapter.createSeries(world, token, "Team sync");
  });

  it("the window read returns one busy event per occurrence in the window, each with its own id, never the master", async () => {
    const r = await cal.fetchEventsInWindow(WEEK.start, WEEK.end);
    syncToken = r.nextSyncToken;
    expect(syncToken).not.toBe("");
    expect(r.events.map((e) => [ms(e.start), ms(e.end)])).toEqual([[MON, MON + HOUR], [WED, WED + HOUR], [FRI, FRI + HOUR]]);
    expect(r.events.every((e) => e.summary === "Team sync")).toBe(true);
    const ids = r.events.map((e) => e.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain(masterId);
    for (const e of r.events) { idAt.set(ms(e.start), e.id); knownIds.add(e.id); }
    // The next week's three occurrences are outside this window.
    const next = await cal.fetchEventsInWindow(WEEK.end, iso(monday + 14 * DAY));
    expect(next.events.map((e) => ms(e.start))).toEqual([MON, WED, FRI].map((t) => t + 7 * DAY));
    for (const e of next.events) knownIds.add(e.id);
  });

  it("an occurrence deleted in the user's client is gone from the window read and syncs as that occurrence's delete", async () => {
    await adapter.deleteOccurrence(world, token, idAt.get(WED)!);
    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.changes).toEqual([{ kind: "delete", eventId: idAt.get(WED) }]);
    syncToken = r.nextSyncToken;

    const { events } = await cal.fetchEventsInWindow(WEEK.start, WEEK.end);
    expect(events.map((e) => ms(e.start))).toEqual([MON, FRI]);
  });

  it("free/busy reports each remaining occurrence busy, and the deleted one free", async () => {
    const self = CAST[provider].a;
    const r = (await cal.queryFreeBusy([self], WEEK)).get(self);
    expect(r && "busy" in r).toBe(true);
    const busy = r && "busy" in r ? r.busy : [];
    expect(busy.map((b) => [ms(b.start), ms(b.end)])).toEqual([[MON, MON + HOUR], [FRI, FRI + HOUR]]);
  });

  it("moving one occurrence syncs as one upsert of that occurrence at its new time; the rest of the series stays put", async () => {
    const moved = FRI + 3 * HOUR;
    await adapter.moveOccurrence(world, token, idAt.get(FRI)!, moved);
    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.changes).toHaveLength(1);
    const c = r.changes[0]!;
    expect(c.kind).toBe("upsert");
    if (c.kind === "upsert") {
      expect(c.event.id).toBe(idAt.get(FRI));
      expect([ms(c.event.start), ms(c.event.end)]).toEqual([moved, moved + HOUR]);
    }
    syncToken = r.nextSyncToken;

    const { events } = await cal.fetchEventsInWindow(WEEK.start, WEEK.end);
    expect(events.map((e) => [e.id, ms(e.start)])).toEqual([[idAt.get(MON), MON], [idAt.get(FRI), moved]]);
    const self = CAST[provider].a;
    const fb = (await cal.queryFreeBusy([self], WEEK)).get(self);
    const busy = fb && "busy" in fb ? fb.busy : [];
    expect(busy.map((b) => ms(b.start))).toEqual([MON, moved]);
  });

  it("renaming the whole series syncs as at least one upsert, and the window read shows the new title on every occurrence", async () => {
    await adapter.renameSeries(world, token, masterId, "Team sync (renamed)");
    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.changes.some((c) => c.kind === "upsert")).toBe(true);
    // Google reports the series edit as the master; Graph as each occurrence.
    // Either way, nothing optical has never seen.
    const upsertIds = r.changes.flatMap((c) => (c.kind === "upsert" ? [c.event.id] : []));
    expect(upsertIds.filter((id) => id !== masterId && !knownIds.has(id))).toEqual([]);
    syncToken = r.nextSyncToken;

    const { events } = await cal.fetchEventsInWindow(WEEK.start, WEEK.end);
    // MON follows the series; the moved FRI is an exception and keeps its own fields.
    expect(events.map((e) => [ms(e.start), e.summary])).toEqual([
      [MON, "Team sync (renamed)"],
      [FRI + 3 * HOUR, "Team sync"],
    ]);
  });

  it("the fake answered every request: no 501 fake_unimplemented and no fault in the journal", async () => {
    const faults = await world.control("GET", "/__fake/journal?fault=true");
    expect(faults.status).toBe(200);
    expect((faults.json as { entries: unknown[] }).entries).toEqual([]);
  });
});
