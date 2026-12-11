// G17 (plan internal design notes, "Remedy for an
// unresolved clash"): POST /v1/meetings/{task_id}/cancel, the cancel half of
// "cancel and rebook". The gate order (401, 403 insufficient_scope, 403
// feature_disabled on OWNED_MEETINGS_ENABLED alone), owner-only rows, the live
// event's refusals (poll booking, booking-page booking, not organised by the
// caller), delete-then-mark, idempotence, agent-confirm and act-as (the delete
// is carried by the actor's own credential, SR-51).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { v1 } from "../../src/v1";
import type { AppVariables } from "../../src/index-providers";
import type { Env } from "../../src/env";
import type { CalendarEvent } from "../../src/providers/types";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { mountConfirmRoutes } from "../../src/confirm/route";
import { AwaitingConfirmationResponse } from "../../src/confirm/defer";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { upsertUser } from "../../src/db/users";
import { syncOwnedMeetings } from "../../src/meetings/sync";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const OWNER = "mtg-cancel-owner@org";
const OTHER = "mtg-cancel-other@org";
const OWNER_TOKEN = "mtg-cancel-tok";
const OTHER_TOKEN = "mtg-cancel-other-tok";
const READ_TOKEN = "mtg-cancel-read-tok";
const CLIENT = "mtg-cancel-client";
const ISSUER = "https://scheduler.example.com";
const ON = { OWNED_MEETINGS_ENABLED: "true", AGENT_CONFIRM_CLIENT_IDS: undefined, SCHEDULER_TZ: "UTC" };
const GATED = { ...ON, AGENT_CONFIRM_CLIENT_IDS: CLIENT, OAUTH_ISSUER: ISSUER };

let cal: MockCalendarProvider;
let notify: MockNotificationProvider;

function makeApp(provider: MockCalendarProvider | null = cal, n: MockNotificationProvider | null = notify) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    if (provider) c.set("calendarProvider", provider);
    if (n) c.set("notificationProvider", n);
    await next();
  });
  mountConfirmRoutes(app);
  app.route("/v1", v1);
  return app;
}

function cancel(taskId: string, token: string | null = OWNER_TOKEN, e: Record<string, unknown> = ON) {
  return makeApp().request(
    `/v1/meetings/${encodeURIComponent(taskId)}/cancel`,
    { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} },
    { ...env, ...e },
  );
}

async function seedBearer(subject: string, token: string, scopes = "scheduler:read scheduler:write"): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)",
  ).bind(CLIENT, "mtg-cancel", "pkce", null, "2026-01-01T00:00:00Z").run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject)
     VALUES (?,?,?,?,?,?,?)`,
  ).bind(await hashToken(token, hashingKey(env)), CLIENT, scopes, "2099-01-01T00:00:00Z", null, null, subject).run();
}

let seq = 0;
function meetingEvent(over: Partial<CalendarEvent> = {}): CalendarEvent {
  const n = seq++;
  const start = new Date(Date.UTC(2027, 2, 2, 10) + n * 3_600_000).toISOString();
  const end = new Date(Date.parse(start) + 30 * 60_000).toISOString();
  return {
    id: `mtg-ev-${n}`,
    summary: "Quarterly review",
    start,
    end,
    status: "confirmed",
    organizer: { self: true },
    attendees: [{ email: "guest@ext.test", responseStatus: "accepted" }],
    extendedProperties: { private: {} },
    ...over,
  };
}

/** A meeting-kind task row for `owner`, mirroring `ev` as the sync writes it. */
async function meetingRow(owner: string, ev: CalendarEvent, status = "pending", sourceExtra: Record<string, unknown> = {}): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const body = {
    id, title: ev.summary, context: "meeting", priority: 100, duration_minutes: 30, must_include: true,
    earliest_start: ev.start, source: { kind: "meeting", external_id: ev.id, ...sourceExtra }, status: "pending",
    created_at: now, updated_at: now,
  };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(id, owner, JSON.stringify(body), status, now, now).run();
  return id;
}

async function statusOf(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(id).first<{ status: string }>())?.status;
}

async function auditRows(owner: string) {
  return (await env.DB.prepare(
    "SELECT subject, actor, action, table_name, source FROM audit_log WHERE subject = ? AND action = 'meeting_cancelled'",
  ).bind(owner).all()).results;
}

function linkFrom(text: string): { id: string; t: string } {
  const m = /\/confirm\/([0-9a-f-]+)\?t=([^\s"<]+)/.exec(text);
  if (!m) throw new Error("no confirm link in mail");
  return { id: m[1]!, t: decodeURIComponent(m[2]!) };
}

describe("cancelMeeting: gates and refusals", () => {
  beforeEach(async () => {
    for (const s of [OWNER, OTHER]) {
      await env.DB.prepare("DELETE FROM tasks WHERE owner_subject = ?").bind(s).run();
      await env.DB.prepare("DELETE FROM audit_log WHERE subject = ?").bind(s).run();
      await env.DB.prepare("DELETE FROM pending_actions WHERE owner_subject = ?").bind(s).run();
    }
    await seedBearer(OWNER, OWNER_TOKEN);
    await seedBearer(OTHER, OTHER_TOKEN);
    await seedBearer(OWNER, READ_TOKEN, "scheduler:read");
    cal = new MockCalendarProvider();
    notify = new MockNotificationProvider();
  });

  it("401 without a bearer", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    expect((await cancel(id, null)).status).toBe(401);
    expect(await statusOf(id)).toBe("pending");
  });

  it("403 feature_disabled with OWNED_MEETINGS_ENABLED off (after auth)", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id, OWNER_TOKEN, { ...ON, OWNED_MEETINGS_ENABLED: "false" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "feature_disabled" });
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("an unauthenticated call with the flag off is still 401, not 403", async () => {
    expect((await cancel("x", null, { ...ON, OWNED_MEETINGS_ENABLED: "false" })).status).toBe(401);
  });

  it("403 insufficient_scope for a scheduler:read bearer", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id, READ_TOKEN);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });
    expect(cal.getDeleted()).toEqual([]);
  });

  it("404 meeting_not_found for an unknown id, another owner's meeting row and an ordinary task", async () => {
    const theirsEv = meetingEvent();
    cal = new MockCalendarProvider({ events: [theirsEv] });
    const theirs = await meetingRow(OTHER, theirsEv);
    const plain = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .bind(plain, OWNER, JSON.stringify({ id: plain, title: "Write", duration_minutes: 30, context: "deep" }), "pending", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z").run();
    for (const id of ["no-such-task", theirs, plain]) {
      const res = await cancel(id);
      expect(res.status, id).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe("meeting_not_found");
    }
    expect(await statusOf(theirs)).toBe("pending");
    expect(await statusOf(plain)).toBe("pending");
    expect(cal.getDeleted()).toEqual([]);
  });

  it("404 meeting_not_found when the live event is not organised by the caller", async () => {
    const ev = meetingEvent({ organizer: { self: false, email: "boss@ext.test" } });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("meeting_not_found");
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("409 poll_booking for a poll-booked event; nothing deleted", async () => {
    const ev = meetingEvent({ extendedProperties: { private: { optical_poll_id: "poll-1" } } });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("poll_booking");
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("409 use_cancel_booking for a booking-page booking; nothing deleted", async () => {
    const ev = meetingEvent({ extendedProperties: { private: { optical_booking: "bk-1" } } });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("use_cancel_booking");
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("the refusals win over agent-confirm: a gated client gets them at once, no email", async () => {
    const ev = meetingEvent({ extendedProperties: { private: { optical_poll_id: "poll-2" } } });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id, OWNER_TOKEN, GATED);
    expect(res.status).toBe(409);
    expect(notify.sentPollEmails).toHaveLength(0);
  });

  it("200 cancels: deletes the event with attendee notice, marks the row cancelled, audits", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task_id: id, status: "cancelled", event_deleted: true });
    expect(cal.deleteOptions).toEqual([{ eventId: ev.id, opts: { notifyAttendees: true } }]);
    expect(await statusOf(id)).toBe("cancelled");
    expect(await auditRows(OWNER)).toEqual([
      { subject: OWNER, actor: OWNER, action: "meeting_cancelled", table_name: "tasks", source: "api" },
    ]);
  });

  it("idempotent: an event already gone answers 200 event_deleted:false and marks the row; a retry changes nothing", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider(); // the event is gone from the calendar
    const id = await meetingRow(OWNER, ev);
    for (let i = 0; i < 2; i++) {
      const res = await cancel(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ task_id: id, status: "cancelled", event_deleted: false });
    }
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("cancelled");
    expect(await auditRows(OWNER)).toHaveLength(1);
  });

  it("a provider-cancelled event (status cancelled) counts as gone", async () => {
    const ev = meetingEvent({ status: "cancelled" });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task_id: id, status: "cancelled", event_deleted: false });
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("a row already marked cancelled whose event still lives: the event is deleted", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev, "cancelled");
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task_id: id, status: "cancelled", event_deleted: true });
    expect(cal.getDeleted()).toEqual([ev.id]);
    expect(await auditRows(OWNER)).toHaveLength(1);
  });

  it("two concurrent cancels report one delete and write one audit row", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const [a, b] = await Promise.all([cancel(id), cancel(id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const deleted = [await a.json(), await b.json()].map((x) => (x as { event_deleted: boolean }).event_deleted);
    expect(deleted.filter(Boolean)).toHaveLength(1);
    expect(await auditRows(OWNER)).toHaveLength(1);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("502 calendar_write_failed when the delete throws; the row stays as it was", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    cal.deleteEvent = async () => { throw new Error("Google delete failed: 500"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("calendar_write_failed");
    expect(await statusOf(id)).toBe("pending");
    expect(await auditRows(OWNER)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("502 calendar_read_failed when the live event can't be read; nothing changes", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    cal.getEvent = async () => { throw new Error("Google get failed: 500"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await meetingRow(OWNER, ev);
    const res = await cancel(id);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("calendar_read_failed");
    expect(await statusOf(id)).toBe("pending");
    expect(cal.getDeleted()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("the next meeting sync does not bring the cancelled meeting back", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    expect((await cancel(id)).status).toBe(200);
    const winStart = Date.parse(ev.start) - 86_400_000;
    const winEnd = Date.parse(ev.start) + 86_400_000;
    const { events } = await cal.fetchEventsInWindow(new Date(winStart).toISOString(), new Date(winEnd).toISOString());
    await syncOwnedMeetings(env.DB, cal, OWNER, events, winStart, winEnd, { churnMultiplierCap: 20 });
    const rows = (await env.DB.prepare(
      "SELECT id, status FROM tasks WHERE owner_subject = ? AND json_extract(body, '$.source.kind') = 'meeting'",
    ).bind(OWNER).all<{ id: string; status: string }>()).results;
    expect(rows).toEqual([{ id, status: "cancelled" }]);
  });
});

describe("cancelMeeting through agent-confirm", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks WHERE owner_subject = ?").bind(OWNER).run();
    await env.DB.prepare("DELETE FROM audit_log WHERE subject = ?").bind(OWNER).run();
    await env.DB.prepare("DELETE FROM pending_actions WHERE owner_subject = ?").bind(OWNER).run();
    await seedBearer(OWNER, OWNER_TOKEN);
    await upsertUser(env.DB, OWNER); // the confirm route requires an active account
    notify = new MockNotificationProvider();
  });

  function confirmPage(link: { id: string; t: string }) {
    return makeApp().request(`/confirm/${link.id}?t=${encodeURIComponent(link.t)}`, { method: "GET" }, { ...env, ...GATED });
  }
  function confirmPost(link: { id: string; t: string }, e: Record<string, unknown> = GATED) {
    return makeApp().request(
      `/confirm/${link.id}`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(link.t)}` },
      { ...env, ...e },
    );
  }
  async function deferred(res: Response) {
    expect(res.status).toBe(202);
    const body = AwaitingConfirmationResponse.parse(await res.json());
    const row = await env.DB.prepare("SELECT op FROM pending_actions WHERE id = ?").bind(body.action_id).first<{ op: string }>();
    expect(row?.op).toBe("cancelMeeting");
    expect(notify.sentPollEmails).toHaveLength(1);
    return linkFrom(notify.sentPollEmails[0]!.text);
  }

  it("a gated client gets 202 and nothing is deleted", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    await deferred(await cancel(id, OWNER_TOKEN, GATED));
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("the confirm page names the meeting (escaped), its time and the attendee notice", async () => {
    const ev = meetingEvent({ summary: `<script>alert("x")</script>`, start: "2027-04-05T10:00:00.000Z", end: "2027-04-05T10:30:00.000Z" });
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    const html = await (await confirmPage(link)).text();
    expect(html).toContain("Cancel this meeting");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert");
    expect(html).toContain("Mon 5 April, 10:00 AM (UTC)");
    expect(html).toMatch(/attendees are sent a cancellation by your calendar/i);
  });

  it("confirming runs the cancel", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    const res = await confirmPost(link);
    expect(res.status).toBe(200);
    expect(cal.deleteOptions).toEqual([{ eventId: ev.id, opts: { notifyAttendees: true } }]);
    expect(await statusOf(id)).toBe("cancelled");
    expect(await auditRows(OWNER)).toHaveLength(1);
  });

  it("confirming after the meeting moved refuses (stale) and deletes nothing", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    await cal.updateEvent(ev.id, { start: "2027-05-01T09:00:00.000Z", end: "2027-05-01T09:30:00.000Z" });
    const res = await confirmPost(link);
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("confirming after it became a booking-page booking refuses and deletes nothing", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    await cal.updateEvent(ev.id, { extendedProperties: { private: { optical_booking: "bk-9" } } });
    const res = await confirmPost(link);
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
  });

  it("confirming once the event is already gone answers done and marks the row", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    await cal.deleteEvent(ev.id);
    const res = await confirmPost(link);
    expect(res.status).toBe(200);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("confirming with the feature turned off refuses", async () => {
    const ev = meetingEvent();
    cal = new MockCalendarProvider({ events: [ev] });
    const id = await meetingRow(OWNER, ev);
    const link = await deferred(await cancel(id, OWNER_TOKEN, GATED));
    const res = await confirmPost(link, { ...GATED, OWNED_MEETINGS_ENABLED: "false" });
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });
});

// Act-as, seeded as test/handlers/bookings-cancel.test.ts does: the real
// Google provider over a stubbed fetch, so every request's bearer names the
// grant that carried it.
describe("cancelMeeting under act-as", () => {
  const P = "mtg-cancel-exec@org.test";
  const D2 = "mtg-cancel-asst2@org.test";
  const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
  const ACT_ON = {
    OWNED_MEETINGS_ENABLED: "true", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
    AGENT_CONFIRM_CLIENT_IDS: undefined, SCHEDULER_TZ: "UTC",
  };
  const GATED_ACT = { ...ACT_ON, AGENT_CONFIRM_CLIENT_IDS: "c1", OAUTH_ISSUER: ISSUER };
  const EVENT_ID = "mtg-act-ev";
  const idp: IdentityProvider = {
    scopes: [],
    authorizeUrl: () => "",
    exchangeCode: async () => { throw new Error("unused"); },
    fetchIdentity: async () => { throw new Error("unused"); },
    refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
    revokeGrant: async () => {},
  };
  let d1: SeededUser;
  let sent: Array<{ url: string; method: string; token: string }> = [];
  let eventGone = false;

  async function seedGrant(subject: string) {
    await upsertUser(env.DB, subject);
    await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES },
      "google", `sub-${subject}`);
    await dropCachedAccessToken(env, subject);
  }

  beforeEach(async () => {
    [d1] = await seedUsers(1) as [SeededUser];
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log", "pending_actions"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    __setDiscoveryDepsForTests(null);
    __setIdentityProviderForTests(idp);
    sent = [];
    eventGone = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sent.push({ url, method, token: auth.replace(/^Bearer /, "") });
      if (method === "GET" && url.includes(`/events/${EVENT_ID}`)) {
        if (eventGone) return new Response(null, { status: 404 });
        return Response.json({
          id: EVENT_ID, summary: "Sync", status: "confirmed",
          start: { dateTime: "2027-03-03T10:00:00Z" }, end: { dateTime: "2027-03-03T10:30:00Z" },
          organizer: { email: P, self: true },
          attendees: [{ email: P, self: true, responseStatus: "accepted" }, { email: "guest@ext.test", responseStatus: "accepted" }],
        });
      }
      if (method === "DELETE") eventGone = true;
      return new Response(null, { status: 204 });
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await upsertUser(env.DB, P);
    await seedGrant(D2);
    await seedGrant(d1.subject);
    // D2 found P first (the older pair); D1 is the actor.
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" }, hoursAgo(2));
    await upsertDiscovered(env.DB, { owner: P, delegate: d1.subject, provider: "google", calendarTarget: P, accessRole: "writer" }, hoursAgo(1));
  });

  afterEach(() => {
    __setIdentityProviderForTests(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function pRow(): Promise<string> {
    return meetingRow(P, {
      id: EVENT_ID, summary: "Sync", start: "2027-03-03T10:00:00.000Z", end: "2027-03-03T10:30:00.000Z",
      extendedProperties: {},
    }, "pending", { private: false });
  }
  function expectActorOnly() {
    const calls = sent.filter((s) => s.url.includes("/calendar/v3/"));
    expect(calls.length).toBeGreaterThan(0);
    for (const s of calls) expect(s.token, s.url).toBe(`at(r-${d1.subject})`);
  }

  it("the read and the delete carry the actor's own bearer; the audit row's actor is the delegate", async () => {
    const id = await pRow();
    const res = await makeApp(null, null).request(
      `/v1/meetings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...ACT_ON },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(await res.json()).toEqual({ task_id: id, status: "cancelled", event_deleted: true });
    const deletes = sent.filter((s) => s.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toContain(`/events/${EVENT_ID}?sendUpdates=all`);
    expectActorOnly();
    expect(await statusOf(id)).toBe("cancelled");
    expect((await env.DB.prepare("SELECT subject, actor FROM audit_log WHERE action = 'meeting_cancelled'").all()).results)
      .toEqual([{ subject: P, actor: d1.subject }]);
  });

  it("decision 37: the confirm page shows a private meeting as Busy to a delegate without private-event access", async () => {
    await upsertDiscovered(env.DB, {
      owner: P, delegate: d1.subject, provider: "google", calendarTarget: P, accessRole: "writerWithoutPrivateAccess",
    }, new Date(Date.now() - 3_600_000));
    const id = await meetingRow(P, {
      id: EVENT_ID, summary: "Sync", start: "2027-03-03T10:00:00.000Z", end: "2027-03-03T10:30:00.000Z",
      extendedProperties: {},
    }, "pending", { private: true });
    const n = new MockNotificationProvider();
    const res = await makeApp(null, n).request(
      `/v1/meetings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...GATED_ACT },
    );
    expect(res.status).toBe(202);
    const link = linkFrom(n.sentPollEmails.at(-1)!.text);
    const html = await (await makeApp(null, null).request(
      `/confirm/${link.id}?t=${encodeURIComponent(link.t)}`, { method: "GET" }, { ...env, ...GATED_ACT },
    )).text();
    expect(html).toContain("Busy");
    expect(html).not.toContain("Sync");
  });

  it("a confirmed replay under act-as deletes with the actor's own credential", async () => {
    const id = await pRow();
    const n = new MockNotificationProvider();
    const res = await makeApp(null, n).request(
      `/v1/meetings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...GATED_ACT },
    );
    expect(res.status).toBe(202);
    expect(sent.filter((s) => s.method === "DELETE")).toEqual([]);
    const link = linkFrom(n.sentPollEmails.at(-1)!.text);
    sent = [];
    const ok = await makeApp(null, new MockNotificationProvider()).request(
      `/confirm/${link.id}`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(link.t)}` },
      { ...env, ...GATED_ACT },
    );
    expect(ok.status).toBe(200);
    expect(sent.filter((s) => s.method === "DELETE")).toHaveLength(1);
    expectActorOnly();
    expect(await statusOf(id)).toBe("cancelled");
    expect((await env.DB.prepare("SELECT subject, actor FROM audit_log WHERE action = 'meeting_cancelled'").all()).results)
      .toEqual([{ subject: P, actor: d1.subject }]);
  });
});
