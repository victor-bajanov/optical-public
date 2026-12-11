// Delegated access, card T3 (plan §4.3): the Graph provider addresses a
// configurable user path, and both providers throw a typed
// CalendarAccessDeniedError for an access failure on the principal's calendar
// ONLY when constructed with `delegated: true`. Under an own route every error
// stays today's untyped Error.
import { describe, it, expect, vi } from "vitest";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import { GoogleCalendarProvider, googleErrorReasons } from "../../src/providers/google-calendar-provider";

const GRAPH = "https://graph.microsoft.com/v1.0";
const W0 = "2026-07-06T00:00:00Z";
const W1 = "2026-07-13T00:00:00Z";
const EV = { id: "e1", summary: "x", start: "2026-07-06T09:00:00Z", end: "2026-07-06T10:00:00Z", extendedProperties: {} };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const graphError = (status: number, code: string) => json({ error: { code, message: code } }, status);
const googleError = (status: number, reason: string) =>
  json({ error: { code: status, message: reason, errors: [{ reason }] } }, status);

/** A fetch that answers every Graph call with a plausible success body. */
function okGraphFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/calendarView/delta")) return json({ value: [], "@odata.deltaLink": `${url}&delta` });
    if (url.includes("/calendarView")) return json({ value: [] });
    if (url.includes("/getSchedule")) return json({ value: [] });
    if (url.endsWith("/subscriptions")) return json({ id: "sub1", expirationDateTime: "2026-07-09T00:00:00Z" });
    if (method === "POST") return json({ id: "new1" });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "PATCH") return json({});
    return json({ id: "e1", categories: [], start: { dateTime: "2026-07-06T09:00:00" }, end: { dateTime: "2026-07-06T10:00:00" } });
  });
}

function graph(fetchFn: ReturnType<typeof vi.fn>, extra: { userPath?: string; delegated?: boolean } = {}) {
  return new MicrosoftCalendarProvider({
    getAccessToken: async () => "tok",
    fetch: fetchFn as unknown as typeof fetch,
    ...extra,
  });
}

/** Drives every Graph call site once and returns the URLs plus the
 *  subscription `resource`. */
async function exerciseGraph(p: MicrosoftCalendarProvider, fetchFn: ReturnType<typeof vi.fn>) {
  await p.fetchEventsInWindow(W0, W1);
  await p.fetchEventsInWindow(W0, W1, { syncToken: false });
  await p.createEvent(EV, {});
  await p.updateEvent("e1", { colorId: "Optical Done" }); // GET categories + PATCH
  await p.getEvent("e1");
  await p.deleteEvent("e1");
  await p.queryFreeBusy(["a@example.com"], { start: W0, end: W1 });
  await p.subscribeToChanges("https://cb.example/hook", "ct");
  const urls = fetchFn.mock.calls.map((c) => String(c[0]));
  const subCall = fetchFn.mock.calls.find((c) => String(c[0]).endsWith("/subscriptions"))!;
  const resource = (JSON.parse(String((subCall[1] as RequestInit).body)) as { resource: string }).resource;
  return { urls, resource };
}

describe("MicrosoftCalendarProvider userPath", () => {
  it("defaults every calendar URL and the subscription resource to /me", async () => {
    const fetchFn = okGraphFetch();
    const { urls, resource } = await exerciseGraph(graph(fetchFn), fetchFn);
    const userScoped = urls.filter((u) => !u.endsWith("/subscriptions"));
    expect(userScoped).toHaveLength(8); // + the subscription resource = the nine /me sites
    for (const u of userScoped) expect(u.startsWith(`${GRAPH}/me/`)).toBe(true);
    expect(resource).toBe("/me/events");
  });

  it("routes every calendar URL and the subscription resource through a configured /users path", async () => {
    const fetchFn = okGraphFetch();
    const userPath = "/users/principal%40example.com";
    const { urls, resource } = await exerciseGraph(graph(fetchFn, { userPath }), fetchFn);
    const userScoped = urls.filter((u) => !u.endsWith("/subscriptions"));
    expect(userScoped).toHaveLength(8); // + the subscription resource = the nine /me sites
    for (const u of userScoped) expect(u.startsWith(`${GRAPH}${userPath}/`)).toBe(true);
    expect(urls.some((u) => u.includes("/me/"))).toBe(false);
    expect(resource).toBe(`${userPath}/events`);
  });

  it.each(["", "/me/", "/users/", "/users/a/b", "users/a", "/users/a?x=1", "https://evil/users/a"])(
    "refuses a malformed userPath %j at construction",
    (userPath) => {
      expect(() => graph(okGraphFetch(), { userPath })).toThrow(/userPath/);
    },
  );
});

describe("MicrosoftCalendarProvider typed access error", () => {
  const P = "/users/principal%40example.com";

  it.each([
    ["fetchEventsInWindow (sync)", (p: MicrosoftCalendarProvider) => p.fetchEventsInWindow(W0, W1)],
    ["fetchEventsInWindow (plain)", (p: MicrosoftCalendarProvider) => p.fetchEventsInWindow(W0, W1, { syncToken: false })],
    // A delegated sync token is a modified-since marker (a deltaLink is
    // invalidated without a fetch): the incremental read is calendarView.
    ["fetchIncrementalChanges", (p: MicrosoftCalendarProvider) => p.fetchIncrementalChanges("modified-since:2026-07-06T00:00:00.000Z")],
    ["createEvent", (p: MicrosoftCalendarProvider) => p.createEvent(EV, {})],
    ["updateEvent", (p: MicrosoftCalendarProvider) => p.updateEvent("e1", { summary: "y" })],
    ["getEvent", (p: MicrosoftCalendarProvider) => p.getEvent("e1")],
    ["deleteEvent", (p: MicrosoftCalendarProvider) => p.deleteEvent("e1")],
    ["subscribeToChanges", (p: MicrosoftCalendarProvider) => p.subscribeToChanges("https://cb.example/hook", "ct")],
  ])("%s: 403 ErrorAccessDenied under delegated throws CalendarAccessDeniedError", async (_n, call) => {
    const fetchFn = vi.fn().mockResolvedValue(graphError(403, "ErrorAccessDenied"));
    const err = await call(graph(fetchFn, { userPath: P, delegated: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).status).toBe(403);
    expect((err as CalendarAccessDeniedError).reason).toBe("ErrorAccessDenied");
  });

  it.each([
    ["fetchEventsInWindow (sync)", (p: MicrosoftCalendarProvider) => p.fetchEventsInWindow(W0, W1)],
    ["fetchEventsInWindow (plain)", (p: MicrosoftCalendarProvider) => p.fetchEventsInWindow(W0, W1, { syncToken: false })],
    ["createEvent", (p: MicrosoftCalendarProvider) => p.createEvent(EV, {})],
    ["subscribeToChanges", (p: MicrosoftCalendarProvider) => p.subscribeToChanges("https://cb.example/hook", "ct")],
  ])("%s: 404 ErrorItemNotFound on the calendar path under delegated throws CalendarAccessDeniedError", async (_n, call) => {
    const fetchFn = vi.fn().mockResolvedValue(graphError(404, "ErrorItemNotFound"));
    const err = await call(graph(fetchFn, { userPath: P, delegated: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).status).toBe(404);
  });

  it("403 with another error code under delegated stays untyped", async () => {
    const fetchFn = vi.fn().mockResolvedValue(graphError(403, "ErrorQuotaExceeded"));
    const err = await graph(fetchFn, { userPath: P, delegated: true }).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it.each([403, 404])("%i under an own route (delegated unset) stays today's untyped error", async (status) => {
    const code = status === 403 ? "ErrorAccessDenied" : "ErrorItemNotFound";
    const fetchFn = vi.fn().mockResolvedValue(graphError(status, code));
    const err = await graph(fetchFn).fetchEventsInWindow(W0, W1, { syncToken: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toBe(`Graph calendarView failed: ${status} ${JSON.stringify({ error: { code, message: code } })}`);
  });

  it.each([true, false])("event 404/410 stays null on getEvent and success on deleteEvent (delegated=%s)", async (delegated) => {
    for (const status of [404, 410]) {
      const fetchFn = vi.fn().mockResolvedValue(graphError(status, "ErrorItemNotFound"));
      const p = graph(fetchFn, delegated ? { userPath: P, delegated } : {});
      await expect(p.getEvent("gone")).resolves.toBeNull();
      await expect(p.deleteEvent("gone")).resolves.toBeUndefined();
    }
  });

  it("an event 404 on updateEvent stays untyped under delegated (the event, not the calendar, is missing)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(graphError(404, "ErrorItemNotFound"));
    const err = await graph(fetchFn, { userPath: P, delegated: true }).updateEvent("gone", { summary: "y" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it("queryFreeBusy still never throws under delegated (403 maps to per-id errors)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(graphError(403, "ErrorAccessDenied"));
    const r = await graph(fetchFn, { userPath: P, delegated: true }).queryFreeBusy(["a@example.com"], { start: W0, end: W1 });
    expect(r.get("a@example.com")).toEqual({ error: "freebusy_http_403" });
  });
});

function google(fetchFn: ReturnType<typeof vi.fn>, extra: { delegated?: boolean } = {}) {
  return new GoogleCalendarProvider({
    calendarId: "principal@example.com",
    getAccessToken: async () => "tok",
    fetch: fetchFn as unknown as typeof fetch,
    ...extra,
  });
}

describe("GoogleCalendarProvider typed access error", () => {
  it.each([
    ["fetchEventsInWindow", (p: GoogleCalendarProvider) => p.fetchEventsInWindow(W0, W1)],
    ["fetchIncrementalChanges", (p: GoogleCalendarProvider) => p.fetchIncrementalChanges("sync1")],
    ["subscribeToChanges", (p: GoogleCalendarProvider) => p.subscribeToChanges("https://cb.example/hook", "ct")],
    ["createEvent", (p: GoogleCalendarProvider) => p.createEvent(EV, {})],
    ["updateEvent", (p: GoogleCalendarProvider) => p.updateEvent("e1", { summary: "y" })],
    ["getEvent", (p: GoogleCalendarProvider) => p.getEvent("e1")],
    ["deleteEvent", (p: GoogleCalendarProvider) => p.deleteEvent("e1")],
  ])("%s: 403 under delegated throws CalendarAccessDeniedError", async (_n, call) => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(403, "forbidden"));
    const err = await call(google(fetchFn, { delegated: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).status).toBe(403);
    expect((err as CalendarAccessDeniedError).reason).toBe("forbidden");
  });

  it.each([
    ["fetchEventsInWindow", (p: GoogleCalendarProvider) => p.fetchEventsInWindow(W0, W1)],
    ["fetchIncrementalChanges", (p: GoogleCalendarProvider) => p.fetchIncrementalChanges("sync1")],
    ["subscribeToChanges", (p: GoogleCalendarProvider) => p.subscribeToChanges("https://cb.example/hook", "ct")],
    ["createEvent", (p: GoogleCalendarProvider) => p.createEvent(EV, {})],
  ])("%s: 404 on the calendar path under delegated throws CalendarAccessDeniedError", async (_n, call) => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(404, "notFound"));
    const err = await call(google(fetchFn, { delegated: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).status).toBe(404);
  });

  it.each(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded"])(
    "a 403 %s under delegated is a rate limit, not lost access: stays untyped",
    async (reason) => {
      const fetchFn = vi.fn().mockResolvedValue(googleError(403, reason));
      const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    },
  );

  // Card T5 carry-forward 6: only a 403 that says the CALENDAR is out of
  // reach is lost access. An event-level refusal (not the organiser, a
  // private item), a missing OAuth scope (re-consent) or an unknown reason
  // must not flip a whole delegation.
  it.each(["forbiddenForNonOrganizer", "insufficientPermissions", "forbiddenForServiceAccounts", "accessNotConfigured", "unknownReason"])(
    "a 403 %s under delegated is not lost access: stays untyped",
    async (reason) => {
      const fetchFn = vi.fn().mockResolvedValue(googleError(403, reason));
      const err = await google(fetchFn, { delegated: true }).updateEvent("e1", { summary: "y" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    },
  );

  it("a 403 whose details carry ACCESS_TOKEN_SCOPE_INSUFFICIENT is a scope problem, not lost access", async () => {
    const body = { error: { code: 403, message: "x", errors: [{ reason: "insufficientPermissions" }],
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } };
    const fetchFn = vi.fn().mockResolvedValue(json(body, 403));
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it("a 403 requiredAccessLevel under delegated is lost access", async () => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(403, "requiredAccessLevel"));
    const err = await google(fetchFn, { delegated: true }).createEvent(EV, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).reason).toBe("requiredAccessLevel");
  });

  it("every reason is scanned: an access reason after another entry is still lost access", async () => {
    const body = { error: { code: 403, message: "x", errors: [{ reason: "global" }, { reason: "forbidden" }] } };
    const fetchFn = vi.fn().mockResolvedValue(json(body, 403));
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).reason).toBe("forbidden");
  });

  it("every reason is scanned: a throttle reason anywhere in the list wins over an access reason", async () => {
    const body = { error: { code: 403, message: "x", errors: [{ reason: "forbidden" }, { reason: "rateLimitExceeded" }] } };
    const fetchFn = vi.fn().mockResolvedValue(json(body, 403));
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it("a 403 with an unparseable body under delegated stays untyped", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("nope", { status: 403 }));
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it.each([403, 404])("%i under an own route (delegated unset) stays today's untyped error", async (status) => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(status, status === 403 ? "forbidden" : "notFound"));
    const err = await google(fetchFn).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toMatch(new RegExp(`^Google Calendar list failed: ${status} `));
  });

  it.each([true, false])("event 404/410 stays null on getEvent and success on deleteEvent (delegated=%s)", async (delegated) => {
    for (const status of [404, 410]) {
      const fetchFn = vi.fn().mockResolvedValue(googleError(status, "notFound"));
      const p = google(fetchFn, { delegated });
      await expect(p.getEvent("gone")).resolves.toBeNull();
      await expect(p.deleteEvent("gone")).resolves.toBeUndefined();
    }
  });

  it("an event 404 on updateEvent stays untyped under delegated (the event, not the calendar, is missing)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(404, "notFound"));
    const err = await google(fetchFn, { delegated: true }).updateEvent("gone", { summary: "y" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });

  it("410 on fetchIncrementalChanges is still sync-token invalidation under delegated", async () => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(410, "fullSyncRequired"));
    const r = await google(fetchFn, { delegated: true }).fetchIncrementalChanges("sync1");
    expect(r.syncTokenInvalidated).toBe(true);
  });

  it("queryFreeBusy still never throws under delegated", async () => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(403, "forbidden"));
    const r = await google(fetchFn, { delegated: true }).queryFreeBusy(["a@example.com"], { start: W0, end: W1 });
    expect(r.get("a@example.com")).toEqual({ error: "freebusy_http_403" });
  });

  it("stopChannel (not a calendar path) stays untyped under delegated", async () => {
    const fetchFn = vi.fn().mockResolvedValue(googleError(403, "forbidden"));
    const err = await google(fetchFn, { delegated: true }).stopChannel("c", "r").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
  });
});

describe("googleErrorReasons (shared with delegations/verify-access.ts)", () => {
  it("collects every reason from errors[] and details[]", () => {
    const text = JSON.stringify({ error: { errors: [{ reason: "a" }, {}, { reason: "b" }], details: [{ reason: "C" }] } });
    expect(googleErrorReasons(text)).toEqual(["a", "b", "C"]);
  });
  it("is empty for a body that is not Google's error JSON", () => {
    expect(googleErrorReasons("<html>")).toEqual([]);
    expect(googleErrorReasons("{}")).toEqual([]);
  });
});

describe("delegated provider construction guards", () => {
  it.each([
    ["no userPath (defaults to /me)", { delegated: true }],
    ["explicit /me", { delegated: true, userPath: "/me" }],
  ])("Graph refuses delegated with %s", (_n, extra) => {
    let err: unknown;
    try {
      graph(okGraphFetch(), extra);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/delegated/);
    expect((err as Error).message).not.toMatch(/@/);
  });

  it("Google refuses delegated with calendarId primary", () => {
    let err: unknown;
    try {
      new GoogleCalendarProvider({
        calendarId: "primary",
        getAccessToken: async () => "tok",
        fetch: okGraphFetch() as unknown as typeof fetch,
        delegated: true,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/delegated/);
  });

  it("own-route defaults still construct (Graph /me, Google primary)", () => {
    expect(() => graph(okGraphFetch())).not.toThrow();
    expect(
      () =>
        new GoogleCalendarProvider({
          calendarId: "primary",
          getAccessToken: async () => "tok",
          fetch: okGraphFetch() as unknown as typeof fetch,
        }),
    ).not.toThrow();
  });
});

describe("MicrosoftCalendarProvider delegated deltaLink guard", () => {
  const P = "/users/principal%40example.com";
  const ME_LINK = `${GRAPH}/me/calendarView/delta?$deltatoken=x`;

  it("a delegated provider handed a /me deltaLink invalidates it without fetching", async () => {
    const fetchFn = okGraphFetch();
    const r = await graph(fetchFn, { userPath: P, delegated: true }).fetchIncrementalChanges(ME_LINK);
    expect(r).toEqual({ changes: [], nextSyncToken: "", syncTokenInvalidated: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a non-delegated /users provider handed a /me deltaLink also invalidates it without fetching", async () => {
    const fetchFn = okGraphFetch();
    const r = await graph(fetchFn, { userPath: P }).fetchIncrementalChanges(ME_LINK);
    expect(r).toEqual({ changes: [], nextSyncToken: "", syncTokenInvalidated: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a default /me provider still fetches the same link", async () => {
    const fetchFn = okGraphFetch();
    await graph(fetchFn).fetchIncrementalChanges(ME_LINK);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(ME_LINK);
  });
});

describe("MicrosoftCalendarProvider delegated calendar-level 404", () => {
  const P = "/users/principal%40example.com";
  const bodies: Array<[string, () => Response]> = [
    ["ErrorInvalidUser", () => graphError(404, "ErrorInvalidUser")],
    ["MailboxNotEnabledForRESTAPI", () => graphError(404, "MailboxNotEnabledForRESTAPI")],
    ["http_404", () => new Response("", { status: 404 })],
  ];
  const calls: Array<[string, (p: MicrosoftCalendarProvider) => Promise<unknown>]> = [
    ["calendarView", (p) => p.fetchEventsInWindow(W0, W1, { syncToken: false })],
    ["sync calendarView", (p) => p.fetchEventsInWindow(W0, W1)],
    ["createEvent", (p) => p.createEvent(EV, {})],
  ];
  const cases = bodies.flatMap(([reason, body]) => calls.map(([n, call]) => [reason, n, body, call] as const));

  it.each(cases)("404 %s on %s under delegated throws CalendarAccessDeniedError", async (reason, _n, body, call) => {
    const fetchFn = vi.fn().mockImplementation(async () => body());
    const err = await call(graph(fetchFn, { userPath: P, delegated: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).status).toBe(404);
    expect((err as CalendarAccessDeniedError).reason).toBe(reason);
  });
});

describe("CalendarAccessDeniedError from a provider never carries the address", () => {
  const P = "/users/principal%40example.com";

  it("Google 403 whose body names the principal", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      json(
        { error: { code: 403, message: "principal@example.com denied", errors: [{ reason: "forbidden", message: "principal@example.com" }] } },
        403,
      ),
    );
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toBe("calendar access denied: 403 forbidden");
    expect((err as Error).message).not.toContain("principal@example.com");
  });

  it("Graph 403 ErrorAccessDenied whose body names the principal", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      json({ error: { code: "ErrorAccessDenied", message: "Access is denied for principal@example.com" } }, 403),
    );
    const err = await graph(fetchFn, { userPath: P, delegated: true })
      .fetchEventsInWindow(W0, W1, { syncToken: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toBe("calendar access denied: 403 ErrorAccessDenied");
    expect((err as Error).message).not.toContain("principal@example.com");
  });

  // Card T5 carry-forward 6: a 403 that names no calendar-access reason is
  // not lost access (same posture as Graph below).
  it("Google 403 with an empty body stays today's untyped error", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("", { status: 403 }));
    const err = await google(fetchFn, { delegated: true }).fetchEventsInWindow(W0, W1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toBe("Google Calendar list failed: 403 ");
  });

  it("Graph 403 with an empty body stays today's untyped error", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("", { status: 403 }));
    const err = await graph(fetchFn, { userPath: P, delegated: true })
      .fetchEventsInWindow(W0, W1, { syncToken: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as Error).message).toBe("Graph calendarView failed: 403 ");
  });
});
