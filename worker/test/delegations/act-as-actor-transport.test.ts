// SR-51 (plan internal design notes §4): act-as calendar work
// is carried by the ACTOR's own credential through the actor's pair (Google
// calendarId = <principal address>, Graph /users/{oid}), even when the
// principal holds a grant of their own; product mail goes from the principal's
// own mailbox when they hold a grant, else through the actor's pair. Never
// another delegate's credential, never the principal's grant for calendar
// work under act-as.
// Simulated: the identity provider's refresh ("at(<refresh token>)", so each
// provider call's bearer names whose grant was used) and fetch (records every
// call; nothing leaves the process).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { insertProposedPlan } from "../../src/planning/proposed-plans";
import { signCapabilityWithEnv } from "../../src/auth/capability";
import { identityAnchorTag } from "../../src/auth/identity-rebind";
import { getConfirmableOp } from "../../src/confirm/registry";
import * as googleCalendarWebhook from "../../src/webhooks/google-calendar";
import * as resolveInternal from "../../src/planning/resolve-internal";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import type { NotificationProvider } from "../../src/providers/notification-provider";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import { Hono } from "hono";
import { mountPollRoutes } from "../../src/polls/route";
import { listInvitees, replaceResponses, markResponded, insertInvitee, newInviteeId } from "../../src/db/polls";
import type { AppVariables } from "../../src/index-providers";

const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
const MS_SCOPES = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");
const ISSUER = "https://scheduler.example.com";
const ON = {
  ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
  MEETING_POLL_ENABLED: "true", MEETING_FIND_ENABLED: "true", OAUTH_ISSUER: ISSUER, AGENT_CONFIRM_CLIENT_IDS: undefined,
} as Env;
const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
/** Fresh pair seeds (SR-50: the act-as fast path needs verified_at within
 *  26 h), still ordered by created_at: the older delegate first. */
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

const H = "Optical-On-Behalf-Of";
const P = "exec@org.test";
const OID = "oid-exec";
const VICTIM = "victim@else.test";

// The public page routes (mounted on the worker's top-level app, not v1).
const publicApp = new Hono<{ Bindings: Env; Variables: AppVariables }>();
mountPollRoutes(publicApp);

let d: SeededUser;
let D: string;

const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
  revokeGrant: async () => {},
};

interface Sent { method: string; url: string; token: string; body: string }
let sent: Sent[] = [];

const googleCalendarCalls = () => sent.filter((s) => s.url.startsWith("https://www.googleapis.com/calendar/"));
// Calendar reads and writes only (a /users/{address} lookup is the act-as
// gate verifying the pair through the delegate's own credential).
const graphCalendarCalls = () => sent.filter((s) => s.url.startsWith("https://graph.microsoft.com/") && /\/(calendar|events|calendarView)/.test(s.url));
const gmailSends = () => sent.filter((s) => s.url.includes("gmail/v1/users/me/messages/send"));

function reply(method: string, url: string, body = ""): Response {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  if (url.includes("gmail/v1")) return json({ id: "m" });
  if (url.includes("/freeBusy")) {
    const items = (JSON.parse(body || "{}") as { items?: { id: string }[] }).items ?? [];
    return json({ calendars: Object.fromEntries(items.map((i) => [i.id, { busy: [] }])) });
  }
  if (url.startsWith("https://graph.microsoft.com/")) {
    return method === "GET" ? json({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/delta?x=1" }) : json({ id: "ev-new" });
  }
  if (method === "GET") return json({ items: [], nextSyncToken: "sync-1" });
  return json({ id: "ev-new", status: "confirmed" });
}

async function seedGrant(e: Env, subject: string, provider: "google" | "microsoft" = "google", providerSubject = `sub-${subject}`) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(e, subject, {
    refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: provider === "google" ? G_SCOPES : MS_SCOPES,
  }, provider, providerSubject);
  await dropCachedAccessToken(e, subject);
}

/** Every calendar call went through D's credential to P's calendar
 *  addressed explicitly, never P's grant and never "primary" / "/me". */
function expectGoogleViaActor() {
  const calls = googleCalendarCalls();
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) {
    expect(c.token, c.url).toBe(`at(r-${D})`);
    if (c.url.endsWith("/freeBusy")) continue; // the calendars it asks about are in the body
    expect(c.url).toContain(`/calendars/${encodeURIComponent(P)}/`);
    expect(c.url).not.toContain("/calendars/primary");
  }
}

function req(path: string, method: string, body?: unknown, e: Env = ON) {
  return app.request(path, {
    method, headers: { ...d.headers, [H]: P }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, e);
}

beforeEach(async () => {
  [d] = await seedUsers(1) as [SeededUser];
  D = d.subject;
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "outbound_mail_counts", "audit_log", "proposed_plans"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  __setDiscoveryDepsForTests(null);
  __setIdentityProviderForTests(idp);
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization") ?? "";
    sent.push({ method, url, token: auth.replace(/^Bearer /, ""), body: String(init?.body ?? "") });
    return reply(method, url, String(init?.body ?? ""));
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function seedGooglePair(opts: { principalGrant: boolean }) {
  await upsertUser(env.DB, P);
  if (opts.principalGrant) await seedGrant(ON, P);
  await seedGrant(ON, D);
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" },
    hoursAgo(1));
}

async function seedTask(id: string) {
  const now = "2099-05-10T00:00:00.000Z";
  const body = { id, title: "Deep work", context: "deep", priority: 50, duration_minutes: 30, status: "pending", created_at: now, updated_at: now };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(id, P, JSON.stringify(body), "pending", now, now).run();
}

describe("act-as calendar work uses the actor's credential; mail uses the owner's grant when there is one", () => {
  it("POST /resolve (Google): D's token on calendars/<P>, even with P signed in", async () => {
    await seedGooglePair({ principalGrant: true });
    await req("/resolve", "POST", { window_start: "2099-11-09T00:00:00Z", window_end: "2099-11-14T00:00:00Z" });
    expectGoogleViaActor();
  });

  it("POST /resolve (Microsoft): D's token on /users/<oid>, never /me, even with P signed in", async () => {
    await upsertUser(env.DB, P);
    // P signed in: their provider subject is the row's anchor.
    await seedGrant(MS_ON, P, "microsoft", `tid-1:${OID}`);
    await seedGrant(MS_ON, D, "microsoft");
    await upsertDiscovered(env.DB, {
      owner: P, delegate: D, provider: "microsoft", calendarTarget: P, accessRole: "write", principalAnchor: `tid-1:${OID}`,
    }, hoursAgo(1));
    const res = await req("/resolve", "POST", { window_start: "2099-11-09T00:00:00Z", window_end: "2099-11-14T00:00:00Z" }, MS_ON);
    expect(res.status).not.toBe(403);
    const calls = graphCalendarCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.token, c.url).toBe(`at(r-${D})`);
      expect(c.url).toContain(`/users/${OID}/`);
      expect(c.url).not.toContain("/me/");
    }
  });

  // Group-cost moves (G-D14): the resolve is told who the actor is, so a
  // placement's audit row and limits name the delegate. It is an identity
  // only: the calendar it runs on is already the actor's (above).
  describe("the resolve is told who is acting", () => {
    const WEEK = { window_start: "2099-11-09T00:00:00Z", window_end: "2099-11-14T00:00:00Z" };
    const spyResolve = () => vi.spyOn(resolveInternal, "runResolve").mockResolvedValue({ kind: "unsat", unsatCore: {} });

    it("POST /resolve under act-as: actor = D", async () => {
      await seedGooglePair({ principalGrant: true });
      const spy = spyResolve();
      await req("/resolve", "POST", WEEK);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toMatchObject({ accountEmail: P, trigger: "api", actor: D });
    });

    it("POST /resolve for one's own week: no actor", async () => {
      await seedGooglePair({ principalGrant: true });
      const spy = spyResolve();
      await app.request("/resolve", { method: "POST", headers: { ...d.headers, [H]: D }, body: JSON.stringify(WEEK) }, ON);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toMatchObject({ accountEmail: D, trigger: "api" });
      expect(spy.mock.calls[0]![0]).not.toHaveProperty("actor");
    });

    it("POST /replan-now under act-as: actor = D", async () => {
      await seedGooglePair({ principalGrant: true });
      const spy = spyResolve();
      await req("/replan-now?force=true", "POST");
      expect(spy).toHaveBeenCalled();
      for (const [args] of spy.mock.calls) expect(args).toMatchObject({ accountEmail: P, trigger: "webhook", actor: D });
    });

    it("POST /replan-now for one's own week: no actor", async () => {
      await seedGooglePair({ principalGrant: true });
      const spy = spyResolve();
      await app.request("/replan-now?force=true", { method: "POST", headers: { ...d.headers, [H]: D } }, ON);
      expect(spy).toHaveBeenCalled();
      for (const [args] of spy.mock.calls) {
        expect(args).toMatchObject({ accountEmail: D, trigger: "webhook" });
        expect(args).not.toHaveProperty("actor");
      }
    });
  });

  it("PATCH /tasks/{id} to done (recolour): D's token on calendars/<P>", async () => {
    await seedGooglePair({ principalGrant: true });
    const id = "33333333-3333-4333-8333-333333333333";
    await seedTask(id);
    const res = await req(`/tasks/${id}`, "PATCH", { status: "done" });
    expect(res.status).toBe(200);
    expectGoogleViaActor();
  });

  it("POST /commit: D's token on calendars/<P>", async () => {
    await seedGooglePair({ principalGrant: true });
    const id = "33333333-3333-4333-8333-333333333333";
    await seedTask(id);
    await insertProposedPlan(env.DB, "h-commit", {
      schedule: [{ task_id: id, chunk_id: `${id}#0`, start: "2099-05-18T01:00:00.000Z", end: "2099-05-18T01:30:00.000Z", context: "deep" }],
      dropped: [],
      window: { start: "2099-05-17T14:00:00.000Z", end: "2099-05-24T14:00:00.000Z" },
    }, "2099-05-10T00:00:00.000Z", "2099-06-01T00:00:00.000Z", P);
    await req("/commit", "POST", { plan_hash: "h-commit" });
    expectGoogleViaActor();
  });

  it("POST /plans/{hash}/accept (bearer): D's token on calendars/<P>", async () => {
    await seedGooglePair({ principalGrant: true });
    const id = "33333333-3333-4333-8333-333333333333";
    await seedTask(id);
    await insertProposedPlan(env.DB, "h-accept", {
      schedule: [{ task_id: id, chunk_id: `${id}#0`, start: "2099-05-18T01:00:00.000Z", end: "2099-05-18T01:30:00.000Z", context: "deep" }],
      dropped: [],
      window: { start: "2099-05-17T14:00:00.000Z", end: "2099-05-24T14:00:00.000Z" },
    }, "2099-05-10T00:00:00.000Z", "2099-06-01T00:00:00.000Z", P);
    await req("/plans/h-accept/accept", "POST");
    expectGoogleViaActor();
  });

  it("POST /replan-now: the calendar through D's credential, the mail through P's own grant", async () => {
    await seedGooglePair({ principalGrant: true });
    let got: { calendar: CalendarProvider; notify: NotificationProvider } | undefined;
    vi.spyOn(googleCalendarWebhook, "runWebhookReplan").mockImplementation(async (args) => {
      got = { calendar: args.calendar, notify: args.notify };
      return { kind: "no_diff" };
    });
    expect((await req("/replan-now", "POST")).status).toBe(200);
    type Introspect = { calendarId?: string; getAccessToken: () => Promise<string> };
    const cal = got!.calendar as unknown as Introspect;
    expect(cal.calendarId).toBe(P);
    expect(await cal.getAccessToken()).toBe(`at(r-${D})`);
    expect(await (got!.notify as unknown as Introspect).getAccessToken()).toBe(`at(r-${P})`);
  });

  async function findToken(): Promise<string> {
    const day = 86_400_000;
    const start = Math.ceil((Date.now() + 2 * day) / (15 * 60_000)) * 15 * 60_000;
    const s1 = new Date(start + 60 * 60_000).toISOString();
    return signCapabilityWithEnv({
      purpose: "meeting-find", subject: P, attendees: [],
      window: { start: new Date(start).toISOString(), end: new Date(start + 3 * day).toISOString() },
      durationMinutes: 30,
      options: [{ start: s1, end: new Date(Date.parse(s1) + 30 * 60_000).toISOString() }],
      findId: "find-1", anchor: await identityAnchorTag(ON, P),
    } as never, ON);
  }

  it("POST /meeting-find/book: D's token on calendars/<P>", async () => {
    await seedGooglePair({ principalGrant: true });
    const res = await req("/meeting-find/book", "POST", { token: await findToken(), optionIndex: 0, title: "Sync" });
    expect(res.status).toBe(200);
    expectGoogleViaActor();
  });

  it("bookMeetingTime replay with deps.actorSubject = D: D's token on calendars/<P>", async () => {
    await seedGooglePair({ principalGrant: true });
    const out = await getConfirmableOp("bookMeetingTime")!.replay(ON, P, { token: await findToken(), optionIndex: 0, title: "Sync" },
      { actionId: "a1", actorSubject: D });
    expect(out.ok).toBe(true);
    expectGoogleViaActor();
  });

  it("createMeetingPoll replay with deps.actorSubject = D, P without a grant: mail through D's credential", async () => {
    await seedGrant(ON, "asst2@org.test");
    await seedGooglePair({ principalGrant: false });
    // An older delegate, the background route's pick: never used for D's work.
    await upsertDiscovered(env.DB, { owner: P, delegate: "asst2@org.test", provider: "google", calendarTarget: P, accessRole: "writer" },
      hoursAgo(2));
    const op = getConfirmableOp("createMeetingPoll")!;
    const out = await op.replay(ON, P, {
      title: "Roadmap sync", invitees: [{ email: VICTIM, name: "Victim" }], durationMin: 30,
      rangeStart: "2099-01-05", rangeEnd: "2099-01-16", deadlineUtc: "2099-01-15T00:00:00Z",
      location: { kind: "meet" }, guestLink: false,
    }, { actionId: "a1", actorSubject: D });
    expect(out.ok).toBe(true);
    const sends = gmailSends();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.token).toBe(`at(r-${D})`);
    expect(sent.some((s) => s.token === "at(r-asst2@org.test)")).toBe(false);
  });
});

// Review fix list (SR-51 round 2): the remaining act-as paths. P never signed
// in and an OLDER delegate D2 is active, so the background route (channel
// holder, else the oldest pair) would pick D2: every call must carry D's.
describe("act-as paths with an older delegate on the background route", () => {
  const D2 = "asst2@org.test";

  beforeEach(async () => {
    await seedGrant(ON, D2);
    await seedGooglePair({ principalGrant: false });
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" },
      hoursAgo(2));
  });

  function expectNoOtherDelegate() {
    expect(sent.filter((s) => s.token === `at(r-${D2})`).map((s) => s.url)).toEqual([]);
  }

  it("accept through an emailed link minted for D (actor claim): D's token on calendars/<P>", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    await seedTask(id);
    const window = { start: "2099-05-17T14:00:00.000Z", end: "2099-05-24T14:00:00.000Z" };
    await insertProposedPlan(env.DB, "h-link", {
      schedule: [{ task_id: id, chunk_id: `${id}#0`, start: "2099-05-18T01:00:00.000Z", end: "2099-05-18T01:30:00.000Z", context: "deep" }],
      dropped: [], window,
    }, "2099-05-10T00:00:00.000Z", "2099-06-01T00:00:00.000Z", P);
    const t = await signCapabilityWithEnv({
      purpose: "accept", planHash: "h-link", subject: P, ttlSeconds: 3600, window,
      anchor: await identityAnchorTag(ON, P), actor: D,
    } as never, ON);
    const res = await app.request("/plans/h-link/accept", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ t }).toString(),
    }, ON);
    expect(res.status).toBe(200);
    expectGoogleViaActor();
    expectNoOtherDelegate();
  });

  it("POST /meeting-find: the requester's own weeks are read through D's credential", async () => {
    const day = 86_400_000;
    const start = Math.ceil((Date.now() + 2 * day) / (15 * 60_000)) * 15 * 60_000;
    const window = { start: new Date(start).toISOString(), end: new Date(start + 3 * day).toISOString() };
    await req("/meeting-find", "POST", { attendees: [VICTIM], durationMinutes: 30, window });
    expect(googleCalendarCalls().some((c) => c.url.includes("/events"))).toBe(true);
    expectGoogleViaActor();
    expectNoOtherDelegate();
  });

  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  async function createPoll(): Promise<string> {
    const res = await req("/polls", "POST", {
      title: "Roadmap sync", invitees: [{ email: VICTIM, name: "Victim" }], durationMin: 30,
      // A range starting soon keeps GET's candidate ranking (now to rangeEnd) cheap.
      rangeStart: day(2), rangeEnd: day(4), deadlineUtc: `${day(3)}T00:00:00Z`,
      location: { kind: "meet" }, guestLink: false,
    });
    expect(res.status).toBe(201);
    const { id } = await res.json() as { id: string };
    sent = [];
    return id;
  }

  /** VICTIM answers free for every cell of the poll's range (written
   *  straight to D1, so no auto-book fires); returns the best candidate, then
   *  forgets the calls the setup made. */
  async function respondAndPickSlot(id: string): Promise<string> {
    const inv = (await listInvitees(env.DB, id)).find((i) => i.email === VICTIM);
    const cells: { cellStartUtc: string; state: "free" }[] = [];
    const from = Date.parse(`${day(1)}T00:00:00Z`);
    for (let t = from; t < from + 6 * 86_400_000; t += 30 * 60_000) cells.push({ cellStartUtc: new Date(t).toISOString(), state: "free" });
    await replaceResponses(env.DB, inv!.id, cells);
    await markResponded(env.DB, inv!.id, new Date().toISOString());
    const got = await req(`/polls/${id}`, "GET");
    const { candidates } = await got.json() as { candidates: { slotStartUtc: string }[] };
    expect(candidates.length).toBeGreaterThan(0);
    sent = [];
    return candidates[0]!.slotStartUtc;
  }

  const pollCases: Array<[string, "calendar" | "mail", (id: string) => Response | Promise<Response>]> = [
    ["GET /polls/{id}", "calendar", (id) => req(`/polls/${id}`, "GET")],
    // The organiser status page's bearer branch (requireOwner, act-as allowed).
    ["GET /poll/{id}/status (bearer)", "calendar", (id) => publicApp.request(`/poll/${id}/status`, { headers: { ...d.headers, [H]: P } }, ON)],
    ["POST /polls/{id}/nudge", "mail", (id) => req(`/polls/${id}/nudge`, "POST", {})],
    ["POST /polls/{id}/cancel", "mail", (id) => req(`/polls/${id}/cancel`, "POST", {})],
    ["PATCH /polls/{id} (deadline)", "mail", (id) => req(`/polls/${id}`, "PATCH", { deadlineUtc: `${day(3)}T06:00:00Z` })],
    // Final review fix 1: resolve's booking engine (the live re-check read,
    // the event write, the booking mail) runs on D's credential too.
    ["POST /polls/{id}/resolve (book)", "calendar", async (id) => {
      const slot = await respondAndPickSlot(id);
      return req(`/polls/${id}/resolve`, "POST", { action: "book", slotStartUtc: slot });
    }],
    ["POST /polls/{id}/resolve (bookBest)", "calendar", async (id) => {
      await respondAndPickSlot(id);
      return req(`/polls/${id}/resolve`, "POST", { action: "bookBest" });
    }],
    // Dropping the one non-responder makes the poll all-in: the re-attempt
    // books it in the same request.
    ["PATCH /polls/{id} (removeInviteeIds re-attempt)", "calendar", async (id) => {
      await respondAndPickSlot(id);
      const late = newInviteeId();
      await insertInvitee(env.DB, {
        id: late, pollId: id, email: "late@else.test", name: "Late", kind: "invited",
        tokenHash: `h-${late}`, pseudonym: "Late", now: new Date().toISOString(),
      });
      return req(`/polls/${id}`, "PATCH", { removeInviteeIds: [late] });
    }],
  ];
  for (const [name, kind, call] of pollCases) {
    it(`${name}: the ${kind} call carries D's token`, async () => {
      const id = await createPoll();
      const res = await call(id);
      expect(res.status, await res.text()).toBeLessThan(300);
      if (name.includes("resolve") || name.includes("re-attempt")) {
        // The booking really happened: an event write on calendars/<P>.
        expect(googleCalendarCalls().some((c) => c.method === "POST" && c.url.includes("/events"))).toBe(true);
      }
      if (kind === "calendar") expectGoogleViaActor();
      else {
        expect(gmailSends().length).toBeGreaterThan(0);
        for (const m of gmailSends()) expect(m.token).toBe(`at(r-${D})`);
      }
      expectNoOtherDelegate();
    });
  }

  const taskCases: Array<[string, string, (id: string) => Response | Promise<Response>]> = [
    ["DELETE /tasks/{id}", "pending", (id) => req(`/tasks/${id}`, "DELETE")],
    ["PATCH /tasks/{id} done -> pending (undone recolour)", "done", (id) => req(`/tasks/${id}`, "PATCH", { status: "pending" })],
  ];
  for (const [name, status, call] of taskCases) {
    it(`${name}: D's token on calendars/<P>`, async () => {
      const id = "44444444-4444-4444-8444-444444444444";
      await seedTask(id);
      if (status === "done") {
        await env.DB.prepare("UPDATE tasks SET status = 'done', body = json_set(body, '$.status', 'done') WHERE id = ?").bind(id).run();
      }
      const res = await call(id);
      expect(res.status).toBeLessThan(300);
      expectGoogleViaActor();
      expectNoOtherDelegate();
    });
  }
});
