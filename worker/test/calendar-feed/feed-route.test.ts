import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { mountCalendarFeedRoute } from "../../src/calendar-feed/feed-route";
import { createFeed, regenerateFeed } from "../../src/db/calendar-feed-tokens";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import type { CalendarEvent } from "../../src/providers/types";
import type { AppVariables } from "../../src/index-providers";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const OWNER = "feed-owner@org";

// Dates RELATIVE to now: the feed route derives its window from real `new Date()`
// and MockCalendarProvider.fetchEventsInWindow filters events to that window, so
// hardcoded calendar dates would fall outside the window and silently vanish.
const START = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
const END = new Date(Date.now() + 25 * 3600 * 1000).toISOString();

function ev(id: string, chunkTask?: string): CalendarEvent {
  return {
    id,
    summary: "private title",
    start: START,
    end: END,
    extendedProperties: { private: chunkTask ? { [SCHEDULER_CHUNK_ID_KEY]: `${chunkTask}#0` } : {} },
  } as CalendarEvent;
}

async function seedTask(id: string, pinned: boolean) {
  const body = JSON.stringify({ title: "t", pinned_at: pinned ? "2026-06-10T09:00:00Z" : null });
  await env.DB.prepare(
    "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
  ).bind(id, OWNER, body, "committed", "2026-06-01T00:00:00Z", "2026-06-01T00:00:00Z").run();
}

function appWith(provider: MockCalendarProvider) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => { c.set("calendarProvider", provider); await next(); });
  mountCalendarFeedRoute(app as any);
  return app;
}

describe("GET /cal/:token/busy.ics", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  it("includes meetings + pinned tasks, excludes movable tasks", async () => {
    await seedTask("task-pinned", true);
    await seedTask("task-movable", false);
    const { secret } = await createFeed(env.DB, env, OWNER, "default", []);
    const provider = new MockCalendarProvider({
      events: [ev("ext-meeting"), ev("g-pinned", "task-pinned"), ev("g-movable", "task-movable")],
    });
    const res = await appWith(provider).request(`/cal/${secret}/busy.ics`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/calendar");
    const body = await res.text();
    expect((body.match(/BEGIN:VEVENT/g) ?? []).length).toBe(2); // meeting + pinned only
    expect(body).toContain("SUMMARY:Busy");
    expect(body).not.toContain("private title");
  });

  it("404s on an unknown token", async () => {
    const res = await appWith(new MockCalendarProvider()).request("/cal/bogus/busy.ics", {}, env);
    expect(res.status).toBe(404);
  });

  it("404s on a revoked token", async () => {
    const { secret } = await createFeed(env.DB, env, OWNER, "default", []);
    await env.DB.prepare("UPDATE calendar_feed_tokens SET revoked_at = ? WHERE owner_subject = ?")
      .bind("2026-06-09T00:00:00Z", OWNER).run();
    const res = await appWith(new MockCalendarProvider()).request(`/cal/${secret}/busy.ics`, {}, env);
    expect(res.status).toBe(404);
  });

  it("404s when the feature flag is off", async () => {
    const res = await appWith(new MockCalendarProvider()).request("/cal/anything/busy.ics", {}, {
      CALENDAR_FEED_ENABLED: "false",
    } as any);
    expect(res.status).toBe(404);
  });

  it("does not leak another owner's events (token is owner-scoped)", async () => {
    await seedTask("task-pinned", true);
    const { secret } = await createFeed(env.DB, env, OWNER, "default", []);
    // Provider for a DIFFERENT owner would never be reached; the token resolves
    // to OWNER and only OWNER's pinned set is loaded. Assert the pinned task is
    // present and nothing else slips in.
    const provider = new MockCalendarProvider({ events: [ev("g-pinned", "task-pinned")] });
    const res = await appWith(provider).request(`/cal/${secret}/busy.ics`, {}, env);
    const body = await res.text();
    expect((body.match(/BEGIN:VEVENT/g) ?? []).length).toBe(1);
  });

  it("reveals matching titles only on the endpoint that carries the regex", async () => {
    // Two endpoints for the same owner: one carries a reveal regex, one
    // doesn't. A real (non-optical) meeting whose title matches the regex
    // must be revealed on the first endpoint's feed and stay opaque on the
    // second's.
    const withRegex = await createFeed(env.DB, env, OWNER, "reveal", ["Northwinds hold .*"]);
    const plain = await createFeed(env.DB, env, OWNER, "other", []);
    const provider = new MockCalendarProvider({
      events: [{ ...ev("hold-event"), summary: "Northwinds hold - x" }],
    });
    const icsA = await (await appWith(provider).request(`/cal/${withRegex.secret}/busy.ics`, {}, env)).text();
    const icsB = await (await appWith(provider).request(`/cal/${plain.secret}/busy.ics`, {}, env)).text();
    expect(icsA).toContain("SUMMARY:Northwinds hold - x");
    expect(icsB).not.toContain("Northwinds");
    expect(icsB).toContain("SUMMARY:Busy");
  });
});

// Delegated access, decision 37 (card T13, fix list 2): a feed records who
// issued its current secret (actor_subject, migration 0051; NULL = the owner).
// A feed a delegate created or regenerated under act-as never reveals a
// PRIVATE event's title unless that delegate's pairing is active and has
// private-event access; the owner's own feeds are today's, with no extra read.
describe("GET /cal/:token/busy.ics — private events (decision 37)", () => {
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST };
  const D = "asst@org";
  beforeEach(async () => {
    for (const t of ["calendar_feed_tokens", "tasks", "delegations"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  const seedRow = (accessRole: string, status = "active") => env.DB.prepare(
    "INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, access_role, created_at) VALUES (?,?,?,?,?,?,?)",
  ).bind(OWNER, D, "google", OWNER, status, accessRole, "2026-11-01T00:00:00Z").run();
  const provider = () => new MockCalendarProvider({ events: [
    { ...ev("priv"), summary: "Northwinds hold - secret", private: true },
    { ...ev("pub"), summary: "Northwinds hold - public" },
  ] });
  const fetchIcs = async (secret: string, e: typeof env = ON) =>
    (await appWith(provider()).request(`/cal/${secret}/busy.ics`, {}, e)).text();
  const newFeed = (actor?: string) => createFeed(env.DB, env, OWNER, `reveal-${Math.random()}`, ["Northwinds hold .*"], actor);

  it("the owner's own feed reveals even while a delegate lacks private-event access", async () => {
    await seedRow("writerWithoutPrivateAccess");
    expect(await fetchIcs((await newFeed()).secret)).toContain("SUMMARY:Northwinds hold - secret");
  });

  it("a feed a delegate without private-event access issued keeps the private event Busy, the public one revealed", async () => {
    await seedRow("writerWithoutPrivateAccess");
    const ics = await fetchIcs((await newFeed(D)).secret);
    expect(ics).not.toContain("secret");
    expect(ics).toContain("SUMMARY:Northwinds hold - public");
  });

  it("a feed an active delegate WITH private-event access issued reveals", async () => {
    await seedRow("writer");
    expect(await fetchIcs((await newFeed(D)).secret)).toContain("SUMMARY:Northwinds hold - secret");
  });

  it("fail closed for a delegate-issued feed: flag off, the pairing deleted, or access_lost -> hidden", async () => {
    await seedRow("writer", "access_lost");
    expect(await fetchIcs((await newFeed(D)).secret)).not.toContain("secret");
    await env.DB.prepare("UPDATE delegations SET status = 'active'").run();
    expect(await fetchIcs((await newFeed(D)).secret, { ...env, DELEGATION_ENABLED: "false" })).not.toContain("secret");
    await env.DB.prepare("DELETE FROM delegations").run();
    expect(await fetchIcs((await newFeed(D)).secret)).not.toContain("secret");
  });

  it("the owner regenerating a delegate-issued feed makes it theirs again (reveals); a delegate regenerating the owner's makes it theirs", async () => {
    await seedRow("writerWithoutPrivateAccess");
    const { id } = await newFeed(D);
    const own = await regenerateFeed(env.DB, env, OWNER, id);
    expect(await fetchIcs(own!.secret)).toContain("SUMMARY:Northwinds hold - secret");
    const theirs = await regenerateFeed(env.DB, env, OWNER, id, D);
    expect(await fetchIcs(theirs!.secret)).not.toContain("secret");
  });
});

// Card C (decision C, O14b #3): a busy feed is a per-user public URL whose
// every fetch reads the owner's calendar with their grant, so a delisted-
// but-not-offboarded owner's feed serves nothing (the same opaque 404 as an
// unknown token) while an allow-list is set. The token is not revoked, so
// re-listing restores the subscribed URL unchanged.
describe("GET /cal/:token/busy.ics — delisted owner (card C)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  it("404s like an unknown token, with no calendar read", async () => {
    const { secret } = await createFeed(env.DB, env, OWNER, "default", []);
    const provider = new MockCalendarProvider({ events: [ev("ext-meeting")] });
    let reads = 0;
    const real = provider.fetchEventsInWindow.bind(provider);
    provider.fetchEventsInWindow = async (...args: Parameters<typeof real>) => { reads += 1; return real(...args); };
    const delisted = { ...env, MEMBERSHIP_ALLOWLIST: "someone-else@org", OPERATOR_EMAIL: "" };

    const res = await appWith(provider).request(`/cal/${secret}/busy.ics`, {}, delisted);
    const unknown = await appWith(provider).request("/cal/bogus/busy.ics", {}, delisted);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(await unknown.text());
    expect(reads).toBe(0);
  });

  it("still serves a listed owner's feed", async () => {
    const { secret } = await createFeed(env.DB, env, OWNER, "default", []);
    const provider = new MockCalendarProvider({ events: [ev("ext-meeting")] });
    const res = await appWith(provider).request(
      `/cal/${secret}/busy.ics`,
      {},
      { ...env, MEMBERSHIP_ALLOWLIST: OWNER, OPERATOR_EMAIL: "" },
    );
    expect(res.status).toBe(200);
  });
});
