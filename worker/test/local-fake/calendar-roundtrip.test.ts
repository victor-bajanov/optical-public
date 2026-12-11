// Provider contract tests, calendar (cards PG and PM; plan
// internal design notes, "Fidelity strategy" item 1): the
// REAL GoogleCalendarProvider and MicrosoftCalendarProvider, handed the fake
// as their `fetch`, walk one provider-neutral round trip through the
// CalendarProvider interface: create, read in window, incremental sync, move,
// free/busy, watch, delete, stop. The scenario is written once and run for
// both providers, so a green run says the two fakes agree with each other
// through the interface optical's core code uses. The only per-provider code
// is the adapter below: how to build the provider and how to read a change
// notification off the wire, which is the provider's own business.
import { describe, it, expect, beforeAll } from "vitest";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { GoogleCalendarProvider } from "../../src/providers/google-calendar-provider";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import type { CalendarEvent, Subscription } from "../../src/providers/types";
import { OPTICAL_DEPLOYMENT_KEY, SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import type { ProviderName } from "../../src/providers/provider-name";
import {
  CAST, PROVIDERS, TENANT, createWorld, seedMore, signIn, staticToken, type Delivered, type World,
} from "./fake-world";

const DEPLOYMENT = "https://scheduler.test";
const OTHER_DEPLOYMENT = "https://other-scheduler.test";
const CALLBACK = "https://scheduler.test/webhook/calendar";

interface Adapter {
  build(world: World, token: string, deploymentId: string): CalendarProvider;
  /** The channel tokens carried by change notifications (not handshakes or
   *  the initial sync message) delivered to `url`. */
  changeTokens(delivered: Delivered[], url: string): string[];
  /** A sync token of the provider's own shape that the fake can't serve. */
  bogusSyncToken: string;
  /** The provider on `principal`'s calendar through a delegate's credential
   *  (delegated access: what index-providers.ts builds for act-as). */
  buildDelegated(world: World, token: string, pair: { principal: string; delegate: string }): CalendarProvider;
  /** `principal` shares their calendar with `delegate` for writing. */
  share(world: World, principal: string, delegate: string): Promise<void>;
  /** A third account in the cast's domain or tenant that shares nothing. */
  stranger: string;
  seedStranger(world: World): Promise<void>;
}

const ADAPTERS: Record<ProviderName, Adapter> = {
  google: {
    build: (world, token, deploymentId) =>
      new GoogleCalendarProvider({ calendarId: "primary", getAccessToken: staticToken(token), fetch: world.fetch, deploymentId }),
    changeTokens: (delivered, url) =>
      delivered
        .filter((d) => d.url === url && d.headers["x-goog-resource-state"] === "exists")
        .map((d) => d.headers["x-goog-channel-token"] ?? ""),
    bogusSyncToken: "not-a-real-sync-token",
    buildDelegated: (world, token, pair) => new GoogleCalendarProvider({
      calendarId: pair.principal, getAccessToken: staticToken(token), fetch: world.fetch, deploymentId: DEPLOYMENT, delegated: pair,
    }),
    share: (world, principal, delegate) => seedMore(world, {
      googleSharing: { acl: [{ calendar: principal, scope: { type: "user", value: delegate }, role: "writer" }] },
    }),
    stranger: "dave@example.test",
    seedStranger: (world) => seedMore(world, { googleOAuth: { accounts: [{ email: "dave@example.test" }] } }),
  },
  microsoft: {
    build: (world, token, deploymentId) =>
      new MicrosoftCalendarProvider({ getAccessToken: staticToken(token), fetch: world.fetch, deploymentId }),
    changeTokens: (delivered, url) =>
      delivered
        .filter((d) => d.url === url && !new URL(d.url).searchParams.has("validationToken") && d.body)
        .flatMap((d) => (JSON.parse(d.body) as { value: Array<{ clientState?: string; changeType?: string }> }).value)
        .filter((n) => n.changeType !== undefined)
        .map((n) => n.clientState ?? ""),
    bogusSyncToken: "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=not-a-real-token",
    buildDelegated: (world, token, pair) => new MicrosoftCalendarProvider({
      getAccessToken: staticToken(token), fetch: world.fetch, deploymentId: DEPLOYMENT,
      userPath: `/users/${encodeURIComponent(pair.principal)}`, delegated: pair,
    }),
    share: (world, principal, delegate) => seedMore(world, {
      graphDirectory: { permissions: [{ mailbox: principal, address: delegate, role: "write" }] },
    }),
    stranger: "dave@contoso.test",
    seedStranger: (world) => seedMore(world, {
      accounts: [{ provider: "microsoft", address: "dave@contoso.test", tenant: TENANT.id, displayName: "Dave" }],
    }),
  },
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The day after tomorrow, 00:00 UTC: always in the future, and the fake's
 *  clock runs on real time (the Microsoft provider's delta horizon is
 *  anchored on real now). */
const dayStart = Math.ceil(Date.now() / DAY) * DAY + DAY;
const iso = (ms: number) => new Date(ms).toISOString();
const window = { start: iso(dayStart), end: iso(dayStart + DAY) };
const slot1 = { start: iso(dayStart + 9 * HOUR), end: iso(dayStart + 10 * HOUR) };
const slot2 = { start: iso(dayStart + 14 * HOUR), end: iso(dayStart + 15 * HOUR) };
const nextWeek = { start: iso(dayStart + 7 * DAY + 9 * HOUR), end: iso(dayStart + 7 * DAY + 10 * HOUR) };

const ms = (s: string) => Date.parse(s);
const draft = (summary: string, at: { start: string; end: string }): CalendarEvent =>
  ({ id: "", summary, start: at.start, end: at.end, extendedProperties: {} });

describe.each(PROVIDERS)("CalendarProvider round trip against the fake (%s)", (provider) => {
  const adapter = ADAPTERS[provider];
  let world: World;
  let cal: CalendarProvider;
  let token: string;
  let eventId = "";
  let outsideId = "";
  let syncToken = "";
  let sub: Subscription;

  beforeAll(async () => {
    world = await createWorld();
    token = (await signIn(world, provider, CAST[provider].a)).accessToken;
    cal = adapter.build(world, token, DEPLOYMENT);
  });

  it("an empty window reads no events and hands back a sync token", async () => {
    const r = await cal.fetchEventsInWindow(window.start, window.end);
    expect(r.events).toEqual([]);
    expect(r.nextSyncToken).not.toBe("");
    syncToken = r.nextSyncToken;
  });

  it("createEvent returns an id the event is then read back by", async () => {
    const created = await cal.createEvent(draft("Deep work", slot1), { [SCHEDULER_CHUNK_ID_KEY]: "chunk-1" });
    expect(created.eventId).not.toBe("");
    eventId = created.eventId;
    outsideId = (await cal.createEvent(draft("Next week", nextWeek), { [SCHEDULER_CHUNK_ID_KEY]: "chunk-2" })).eventId;

    const got = await cal.getEvent(eventId);
    expect(got).not.toBeNull();
    expect(got!.id).toBe(eventId);
    expect(got!.summary).toBe("Deep work");
    expect(ms(got!.start)).toBe(ms(slot1.start));
    expect(ms(got!.end)).toBe(ms(slot1.end));
  });

  it("a window read returns the event in the window with its metadata and the deployment stamp, and nothing outside it", async () => {
    const { events } = await cal.fetchEventsInWindow(window.start, window.end);
    expect(events.map((e) => e.id)).toEqual([eventId]);
    const ev = events[0]!;
    expect(ev.summary).toBe("Deep work");
    expect(ms(ev.start)).toBe(ms(slot1.start));
    expect(ms(ev.end)).toBe(ms(slot1.end));
    expect(ev.extendedProperties.private?.[SCHEDULER_CHUNK_ID_KEY]).toBe("chunk-1");
    expect(ev.extendedProperties.private?.[OPTICAL_DEPLOYMENT_KEY]).toBe(DEPLOYMENT);
    expect(ev.organizer?.self).toBe(true);
    expect(ev.iCalUID).toBeTruthy();
  });

  it("another deployment reading the same calendar sees the event with its ownership tag stripped", async () => {
    const foreign = adapter.build(world, token, OTHER_DEPLOYMENT);
    const { events } = await foreign.fetchEventsInWindow(window.start, window.end);
    const ev = events.find((e) => e.id === eventId);
    expect(ev).toBeDefined();
    expect(ev!.extendedProperties.private?.[SCHEDULER_CHUNK_ID_KEY]).toBeUndefined();
  });

  it("an incremental sync from the empty window's token reports both creates as upserts", async () => {
    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.nextSyncToken).not.toBe("");
    const upserts = r.changes.filter((c) => c.kind === "upsert").map((c) => (c.kind === "upsert" ? c.event.id : ""));
    expect(upserts.sort()).toEqual([eventId, outsideId].sort());
    syncToken = r.nextSyncToken;
  });

  it("an incremental sync with nothing changed reports nothing", async () => {
    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.changes).toEqual([]);
    expect(r.syncTokenInvalidated).toBe(false);
    syncToken = r.nextSyncToken;
  });

  it("updateEvent moves the event, and the move reads back and syncs as an upsert at the new time", async () => {
    await cal.updateEvent(eventId, { start: slot2.start, end: slot2.end });
    const got = await cal.getEvent(eventId);
    expect(ms(got!.start)).toBe(ms(slot2.start));
    expect(ms(got!.end)).toBe(ms(slot2.end));
    // The move keeps the event's own metadata.
    expect(got!.extendedProperties.private?.[SCHEDULER_CHUNK_ID_KEY]).toBe("chunk-1");

    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.changes).toHaveLength(1);
    const c = r.changes[0]!;
    expect(c.kind).toBe("upsert");
    if (c.kind === "upsert") {
      expect(c.event.id).toBe(eventId);
      expect(ms(c.event.start)).toBe(ms(slot2.start));
    }
    syncToken = r.nextSyncToken;
  });

  it("free/busy of the user's own calendar shows the moved event as busy, and nothing at its old time", async () => {
    const self = CAST[provider].a;
    const fb = await cal.queryFreeBusy([self], window);
    const r = fb.get(self);
    expect(r).toBeDefined();
    expect(r && "busy" in r).toBe(true);
    const busy = r && "busy" in r ? r.busy : [];
    expect(busy.map((b) => [ms(b.start), ms(b.end)])).toEqual([[ms(slot2.start), ms(slot2.end)]]);
  });

  it("subscribeToChanges arms a live channel, and a change is delivered to the callback with the channel token", async () => {
    sub = await cal.subscribeToChanges(CALLBACK, "chan-token-1");
    expect(sub.channelId).not.toBe("");
    expect(sub.channelToken).toBe("chan-token-1");
    expect(ms(sub.expiresAt)).toBeGreaterThan(Date.now());

    await cal.updateEvent(eventId, { summary: "Deep work (renamed)" });
    const flushed = await world.control("POST", "/__fake/webhooks/flush", {});
    expect(flushed.status).toBe(200);
    expect(adapter.changeTokens(world.delivered, CALLBACK)).toContain("chan-token-1");
  });

  it("deleteEvent removes the event: get is gone, the window is empty, sync reports the delete, and a second delete is a no-op", async () => {
    await cal.deleteEvent(eventId);
    // The interface's two shapes of "gone" (CalendarProvider.getEvent): null,
    // or (Google keeps a deleted event readable) status "cancelled".
    const gone = await cal.getEvent(eventId);
    expect(gone === null || gone.status === "cancelled").toBe(true);
    const { events } = await cal.fetchEventsInWindow(window.start, window.end);
    expect(events).toEqual([]);

    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    const deletes = r.changes.filter((c) => c.kind === "delete").map((c) => (c.kind === "delete" ? c.eventId : ""));
    expect(deletes).toContain(eventId);
    expect(r.changes.some((c) => c.kind === "upsert" && c.event.id === eventId)).toBe(false);

    await expect(cal.deleteEvent(eventId)).resolves.toBeUndefined();
  });

  it("renewSubscription, where the provider has one, extends the live channel", async () => {
    if (!cal.renewSubscription) return; // optional: Google rotates instead
    const renewed = await cal.renewSubscription(sub.channelId);
    expect(ms(renewed.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("stopChannel stops delivery: a later change reaches the callback no more", async () => {
    await cal.stopChannel(sub.channelId, sub.resourceId);
    await world.control("POST", "/__fake/webhooks/flush", {});
    const before = adapter.changeTokens(world.delivered, CALLBACK).length;
    await cal.deleteEvent(outsideId);
    await world.control("POST", "/__fake/webhooks/flush", {});
    expect(adapter.changeTokens(world.delivered, CALLBACK).length).toBe(before);
    // Stopping twice is a no-op (404/410 are "already gone").
    await expect(cal.stopChannel(sub.channelId, sub.resourceId)).resolves.toBeUndefined();
  });

  it("a garbage sync token is reported as invalidated, never thrown", async () => {
    const r = await cal.fetchIncrementalChanges(adapter.bogusSyncToken);
    expect(r).toEqual({ changes: [], nextSyncToken: "", syncTokenInvalidated: true });
  });

  it("the fake answered every request: no 501 fake_unimplemented and no fault in the journal", async () => {
    const faults = await world.control("GET", "/__fake/journal?fault=true");
    expect(faults.status).toBe(200);
    expect((faults.json as { entries: unknown[] }).entries).toEqual([]);
  });
});

describe.each(PROVIDERS)("CalendarProvider on a principal's calendar through a delegate's credential (%s)", (provider) => {
  const adapter = ADAPTERS[provider];
  const delegate = CAST[provider].a;
  const principal = CAST[provider].b;
  let world: World;
  let token: string;
  let syncToken = "";
  let eventId = "";

  beforeAll(async () => {
    world = await createWorld();
    await adapter.share(world, principal, delegate);
    await adapter.seedStranger(world);
    token = (await signIn(world, provider, delegate)).accessToken;
  });

  it("writes land on the principal's calendar, read back in window and through sync", async () => {
    const cal = adapter.buildDelegated(world, token, { principal, delegate });
    syncToken = (await cal.fetchEventsInWindow(window.start, window.end)).nextSyncToken;
    expect(syncToken).not.toBe("");
    eventId = (await cal.createEvent(draft("For the principal", slot1), { [SCHEDULER_CHUNK_ID_KEY]: "chunk-d" })).eventId;

    const { events } = await cal.fetchEventsInWindow(window.start, window.end);
    expect(events.map((e) => e.id)).toEqual([eventId]);
    expect(events[0]!.extendedProperties.private?.[SCHEDULER_CHUNK_ID_KEY]).toBe("chunk-d");

    const r = await cal.fetchIncrementalChanges(syncToken);
    expect(r.syncTokenInvalidated).toBe(false);
    expect(r.changes.some((c) => c.kind === "upsert" && c.event.id === eventId)).toBe(true);
  });

  it("the principal's own credential sees the delegate's write on their own calendar", async () => {
    const own = adapter.build(world, (await signIn(world, provider, principal)).accessToken, DEPLOYMENT);
    const { events } = await own.fetchEventsInWindow(window.start, window.end);
    expect(events.map((e) => e.id)).toEqual([eventId]);
    // Nothing landed on the delegate's own calendar.
    const mine = adapter.build(world, token, DEPLOYMENT);
    expect((await mine.fetchEventsInWindow(window.start, window.end)).events).toEqual([]);
  });

  it("a calendar that was never shared is CalendarAccessDeniedError, stamped with the pair it was built for", async () => {
    const pair = { principal: adapter.stranger, delegate };
    const cal = adapter.buildDelegated(world, token, pair);
    const err = await cal.fetchEventsInWindow(window.start, window.end).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).delegation).toEqual(pair);
  });
});
