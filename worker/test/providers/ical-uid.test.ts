import { describe, it, expect, vi } from "vitest";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import {
  CalendarEventSchema,
  OPTICAL_DEPLOYMENT_KEY,
  OPTICAL_FIND_KEY,
  SCHEDULER_CHUNK_ID_KEY,
} from "../../src/providers/types";
import type { CalendarEvent } from "../../src/providers/types";
import { scopeEventToDeployment } from "../../src/providers/deployment-scope";
import { GoogleCalendarProvider, GOOGLE_EVENT_ITEM_FIELDS } from "../../src/providers/google-calendar-provider";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { GRAPH_EVENT_SELECT, graphPropId, toCalendarEventFromGraph } from "../../src/providers/graph-event-mapping";

// Meeting find (plan 2026-11-06, D12): iCalUID is the only identity an
// organiser's event shares with its attendees' copies (event ids differ per
// calendar; Graph doesn't propagate extended properties). And optical_find,
// the find id the book handler stamps, freezes a found meeting (M15), so
// every provider must read it back and no deployment may strip it.

const ME = "https://optical-a.example.com";
const OTHER = "https://optical-b.example.com";
const WEEK = ["2026-07-06T00:00:00Z", "2026-07-13T00:00:00Z"] as const;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const googleItem = (id: string, extra: Record<string, unknown> = {}, priv?: Record<string, string>) => ({
  id,
  summary: id,
  status: "confirmed",
  start: { dateTime: "2026-07-06T09:00:00Z" },
  end: { dateTime: "2026-07-06T10:00:00Z" },
  ...(priv ? { extendedProperties: { private: priv } } : {}),
  ...extra,
});

const graphItem = (id: string, extra: Record<string, unknown> = {}, priv: Record<string, string> = {}) => ({
  id,
  subject: id,
  showAs: "busy",
  isCancelled: false,
  isAllDay: false,
  start: { dateTime: "2026-07-06T09:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-07-06T10:00:00.0000000", timeZone: "UTC" },
  singleValueExtendedProperties: Object.entries(priv).map(([k, v]) => ({ id: graphPropId(k), value: v })),
  ...extra,
});

const google = (fetchFn: unknown) =>
  new GoogleCalendarProvider({
    calendarId: "primary",
    getAccessToken: async () => "t",
    fetch: fetchFn as typeof fetch,
    deploymentId: ME,
  });

const microsoft = (fetchFn: unknown, delegated = false) =>
  new MicrosoftCalendarProvider({
    getAccessToken: async () => "t",
    fetch: fetchFn as typeof fetch,
    now: () => new Date("2026-07-06T00:00:00Z"),
    deploymentId: ME,
    ...(delegated ? { userPath: "/users/oid-1", delegated: true } : {}),
  });

describe("CalendarEventSchema iCalUID", () => {
  it("parses an optional iCalUID and stays additive", () => {
    const base = { id: "e", summary: "s", start: "a", end: "b" };
    expect(CalendarEventSchema.parse({ ...base, iCalUID: "uid-1" }).iCalUID).toBe("uid-1");
    const without = CalendarEventSchema.parse(base);
    expect(without.iCalUID).toBeUndefined();
    expect(Object.keys(without)).not.toContain("iCalUID");
  });
});

describe("Google mapping carries iCalUID", () => {
  it("maps iCalUID on getEvent, window and incremental reads", async () => {
    const item = googleItem("g1", { iCalUID: "shared-1@google.com" });
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("/events/g1") ? json(item) : json({ items: [item], nextSyncToken: "s" }),
    );
    const p = google(fetchFn);
    expect((await p.getEvent("g1"))?.iCalUID).toBe("shared-1@google.com");
    expect((await p.fetchEventsInWindow(...WEEK)).events[0]?.iCalUID).toBe("shared-1@google.com");
    const inc = await p.fetchIncrementalChanges("tok");
    expect(inc.changes[0]?.kind === "upsert" && inc.changes[0].event.iCalUID).toBe("shared-1@google.com");
  });

  it("absent iCalUID: no key at all, otherwise identical to the same event with one", async () => {
    const withUid = await google(vi.fn(async () => json(googleItem("g1", { iCalUID: "u" })))).getEvent("g1");
    const without = await google(vi.fn(async () => json(googleItem("g1")))).getEvent("g1");
    expect(without?.iCalUID).toBeUndefined();
    expect(Object.keys(without!)).not.toContain("iCalUID");
    const { iCalUID: _dropped, ...rest } = withUid!;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(without));
  });

  it("the fields request parameter asks Google for iCalUID on every read", async () => {
    expect(GOOGLE_EVENT_ITEM_FIELDS.split(",")).toContain("iCalUID");
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("/events/g1") ? json(googleItem("g1")) : json({ items: [], nextSyncToken: "s" }),
    );
    const p = google(fetchFn);
    await p.fetchEventsInWindow(...WEEK);
    await p.fetchIncrementalChanges("tok");
    await p.getEvent("g1");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    for (const call of fetchFn.mock.calls) {
      const fields = new URL(call[0] as string).searchParams.get("fields") ?? "";
      expect(fields).toMatch(/(^|[,(])iCalUID([,)]|$)/);
    }
  });
});

describe("Graph mapping carries iCalUId as iCalUID", () => {
  it("maps iCalUId", () => {
    expect(toCalendarEventFromGraph(graphItem("m1", { iCalUId: "shared-1" })).iCalUID).toBe("shared-1");
  });

  it("absent iCalUId: no key at all, otherwise identical to the same event with one", () => {
    const withUid = toCalendarEventFromGraph(graphItem("m1", { iCalUId: "u" }));
    const without = toCalendarEventFromGraph(graphItem("m1"));
    expect(without.iCalUID).toBeUndefined();
    expect(Object.keys(without)).not.toContain("iCalUID");
    const { iCalUID: _dropped, ...rest } = withUid;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(without));
  });

  it("$select lists iCalUId on the plain calendarView, delegated modified-since and getEvent reads", async () => {
    expect(GRAPH_EVENT_SELECT.split(",")).toContain("iCalUId");
    const fetchFn = vi.fn(async () => json({ ...graphItem("m1", { iCalUId: "u" }), value: [] }));
    await microsoft(fetchFn).fetchEventsInWindow(...WEEK, { syncToken: false });
    await microsoft(fetchFn).getEvent("m1");
    await microsoft(fetchFn, true).fetchEventsInWindow(...WEEK);
    await microsoft(fetchFn, true).fetchIncrementalChanges("modified-since:2026-07-05T00:00:00.000Z");
    expect(fetchFn).toHaveBeenCalledTimes(4);
    for (const call of fetchFn.mock.calls as unknown as Array<[string]>) {
      const select = new URL(call[0]).searchParams.get("$select") ?? "";
      expect(select.split(",")).toContain("iCalUId");
    }
  });

  it("a delta read (no $select: Graph returns the full set) maps iCalUId", async () => {
    const fetchFn = vi.fn(async () =>
      json({ value: [graphItem("m1", { iCalUId: "shared-1" })], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/d" }),
    );
    const r = await microsoft(fetchFn).fetchEventsInWindow(...WEEK);
    expect(r.events[0]?.iCalUID).toBe("shared-1");
  });
});

describe("MockCalendarProvider carries iCalUID", () => {
  it("returns a fixture's iCalUID and keeps it on injectExternalEvent", async () => {
    const base = { summary: "s", start: "2026-07-06T09:00:00Z", end: "2026-07-06T10:00:00Z" };
    const mock = new MockCalendarProvider({
      events: [{ id: "a", ...base, iCalUID: "shared-a", extendedProperties: {} }],
    });
    mock.injectExternalEvent({ id: "b", ...base, iCalUID: "shared-b" });
    mock.injectExternalEvent({ id: "c", ...base });
    const r = await mock.fetchEventsInWindow(...WEEK);
    expect(Object.fromEntries(r.events.map((e) => [e.id, e.iCalUID]))).toEqual({
      a: "shared-a",
      b: "shared-b",
      c: undefined,
    });
    expect(Object.keys(r.events.find((e) => e.id === "c")!)).not.toContain("iCalUID");
    expect((await mock.getEvent("a"))?.iCalUID).toBe("shared-a");
  });
});

// ---- DG-B: optical_find ----

const FOREIGN_FIND = { [OPTICAL_FIND_KEY]: "find-1", [SCHEDULER_CHUNK_ID_KEY]: "c#0", [OPTICAL_DEPLOYMENT_KEY]: OTHER };

function expandedNames(url: string): string[] {
  const expand = new URL(url).searchParams.get("$expand") ?? "";
  return [...expand.matchAll(/id eq '([^']+)'/g)].map((m) => m[1]!.replace(graphPropId(""), ""));
}

describe("optical_find", () => {
  it("is the private key optical_find", () => {
    expect(OPTICAL_FIND_KEY).toBe("optical_find");
  });

  it("scopeEventToDeployment keeps another deployment's optical_find (freezing is the safe direction)", () => {
    const e: CalendarEvent = {
      id: "x", summary: "x", start: "a", end: "b", extendedProperties: { private: { ...FOREIGN_FIND } },
    };
    const priv = scopeEventToDeployment(e, ME).extendedProperties.private;
    expect(priv?.[OPTICAL_FIND_KEY]).toBe("find-1");
    expect(priv?.[SCHEDULER_CHUNK_ID_KEY]).toBeUndefined();
  });

  it.each([
    ["delta window", (p: CalendarProvider) => p.fetchEventsInWindow(...WEEK)],
    ["plain window", (p: CalendarProvider) => p.fetchEventsInWindow(...WEEK, { syncToken: false })],
    ["getEvent", (p: CalendarProvider) => p.getEvent("e1")],
  ])("Graph %s expands optical_find", async (_name, call) => {
    const fetchFn = vi.fn(async () =>
      json({ ...graphItem("e1"), value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/d" }),
    );
    await call(microsoft(fetchFn));
    expect(expandedNames(String((fetchFn.mock.calls as unknown as Array<[string]>)[0]![0]))).toContain(OPTICAL_FIND_KEY);
  });

  it("the Graph mapping surfaces optical_find", () => {
    const ev = toCalendarEventFromGraph(graphItem("m1", {}, { [OPTICAL_FIND_KEY]: "find-1" }));
    expect(ev.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
  });

  it("the Google mapping surfaces optical_find", async () => {
    const ev = await google(vi.fn(async () => json(googleItem("g1", {}, { [OPTICAL_FIND_KEY]: "find-1" })))).getEvent("g1");
    expect(ev?.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
  });

  const readPaths: Array<[string, (p: CalendarProvider) => Promise<CalendarEvent[]>]> = [
    ["window", async (p) => (await p.fetchEventsInWindow(...WEEK)).events],
    ["plain window", async (p) => (await p.fetchEventsInWindow(...WEEK, { syncToken: false })).events],
    [
      "incremental",
      async (p) =>
        (await p.fetchIncrementalChanges("https://graph.microsoft.com/v1.0/delta-prev")).changes.flatMap((c) =>
          c.kind === "upsert" ? [c.event] : [],
        ),
    ],
    ["getEvent", async (p) => [(await p.getEvent("f1"))!]],
  ];

  describe.each([
    {
      name: "Google",
      build: () =>
        google(vi.fn(async (url: string) => {
          const item = googleItem("f1", {}, FOREIGN_FIND);
          return url.includes("/events/f1") ? json(item) : json({ items: [item], nextSyncToken: "s" });
        })),
    },
    {
      name: "Microsoft",
      build: () =>
        microsoft(vi.fn(async () => {
          const item = graphItem("f1", {}, FOREIGN_FIND);
          return json({ ...item, value: [item], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/d2" });
        })),
    },
  ])("$name keeps a foreign deployment's optical_find on every read path", ({ build }) => {
    it.each(readPaths)("%s", async (_name, read) => {
      const events = await read(build());
      expect(events).toHaveLength(1);
      expect(events[0]!.extendedProperties.private?.[OPTICAL_FIND_KEY]).toBe("find-1");
      // The ownership tag is still stripped: the event is foreign.
      expect(events[0]!.extendedProperties.private?.[SCHEDULER_CHUNK_ID_KEY]).toBeUndefined();
    });
  });
});
