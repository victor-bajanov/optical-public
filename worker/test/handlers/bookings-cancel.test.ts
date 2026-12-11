// SR-31 (plan internal design notes §3b): POST
// /v1/bookings/{id}/cancel, the owner's own release of a booking. The gate
// order (401, 403 insufficient_scope, 403 feature_disabled), the row states it
// refuses, the delete-before-CAS order, and act-as (the delete is carried by
// the actor's own credential, SR-51; the audit row names the delegate).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { v1 } from "../../src/v1";
import type { AppVariables } from "../../src/index-providers";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { claimSlot, confirmBooking } from "../../src/db/bookings";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { seedBearer, OWNER, OWNER_TOKEN } from "../booking/helpers";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { mountConfirmRoutes } from "../../src/confirm/route";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import type { Env } from "../../src/env";

const OTHER = "book-cancel-other@org";
const READ_TOKEN = "book-cancel-read-tok";
const ON = { BOOKING_PAGE_ENABLED: "true", AGENT_CONFIRM_CLIENT_IDS: undefined };

let cal: MockCalendarProvider;

function makeApp(provider: MockCalendarProvider | null = cal, notify?: MockNotificationProvider) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    if (provider) c.set("calendarProvider", provider);
    if (notify) c.set("notificationProvider", notify);
    await next();
  });
  mountConfirmRoutes(app);
  app.route("/v1", v1);
  return app;
}

function cancel(id: string, token: string | null = OWNER_TOKEN, e: Record<string, unknown> = ON, headers: Record<string, string> = {}) {
  return makeApp().request(
    `/v1/bookings/${encodeURIComponent(id)}/cancel`,
    { method: "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } },
    { ...env, ...e },
  );
}

let slot = 0;
async function booking(owner: string, status: "reserving" | "confirmed" | "failed" | "cancelled", over: Partial<Parameters<typeof claimSlot>[1]> = {}) {
  const start = new Date(Date.UTC(2027, 2, 1) + slot++ * 3_600_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const c = await claimSlot(env.DB, {
    ownerSubject: owner, slug: "cancel", startUtc: start.toISOString(), endUtc: end.toISOString(),
    durationMinutes: 30, bookerName: "Sam", bookerEmail: "sam@x.com", bookerNote: null, ipHash: "ip",
    guardStartUtc: start.toISOString(), guardEndUtc: end.toISOString(), now: new Date(),
    locationKind: "meet", locationDetail: null, ...over,
  });
  if (!c) throw new Error("fixture slot collided");
  const eventId = `ev-${c.id}`;
  if (status !== "reserving") await confirmBooking(env.DB, c.id, eventId, new Date());
  if (status === "failed" || status === "cancelled") {
    await env.DB.prepare("UPDATE bookings SET status = ? WHERE id = ?").bind(status, c.id).run();
  }
  return { id: c.id, eventId };
}

async function statusOf(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM bookings WHERE id = ?").bind(id).first<{ status: string }>())?.status;
}

async function seedReadBearer(): Promise<void> {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject)
     VALUES (?,?,?,?,?,?,?)`,
  ).bind(await hashToken(READ_TOKEN, hashingKey(env)), "book-client", "scheduler:read", "2099-01-01T00:00:00Z", null, null, OWNER).run();
}

describe("cancelBooking: gates and row states", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM bookings WHERE owner_subject IN (?, ?)").bind(OWNER, OTHER).run();
    await env.DB.prepare("DELETE FROM audit_log WHERE subject = ?").bind(OWNER).run();
    await seedBearer(OWNER, OWNER_TOKEN);
    await seedReadBearer();
    cal = new MockCalendarProvider();
  });

  it("401 without a bearer", async () => {
    const { id } = await booking(OWNER, "confirmed");
    expect((await cancel(id, null)).status).toBe(401);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("403 feature_disabled with the flag off (after auth)", async () => {
    const { id } = await booking(OWNER, "confirmed");
    const res = await cancel(id, OWNER_TOKEN, { BOOKING_PAGE_ENABLED: "false" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "feature_disabled" });
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("403 insufficient_scope for a scheduler:read bearer", async () => {
    const { id } = await booking(OWNER, "confirmed");
    const res = await cancel(id, READ_TOKEN);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope", required: "scheduler:write" });
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("404 booking_not_found for an unknown id, another owner's row and a failed row, rows untouched", async () => {
    const theirs = await booking(OTHER, "confirmed");
    const failed = await booking(OWNER, "failed");
    for (const id of ["no-such-booking", theirs.id, failed.id]) {
      const res = await cancel(id);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe("booking_not_found");
    }
    expect(await statusOf(theirs.id)).toBe("confirmed");
    expect(await statusOf(failed.id)).toBe("failed");
    expect(cal.getDeleted()).toEqual([]);
  });

  it("409 booking_in_progress for a reserving row", async () => {
    const { id } = await booking(OWNER, "reserving");
    const res = await cancel(id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("booking_in_progress");
    expect(await statusOf(id)).toBe("reserving");
    expect(cal.getDeleted()).toEqual([]);
  });

  it("409 poll_booking for a poll's booking", async () => {
    const { id } = await booking(OWNER, "confirmed", { pollId: "poll-cancel-1" });
    const res = await cancel(id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("poll_booking");
    expect(await statusOf(id)).toBe("confirmed");
    expect(cal.getDeleted()).toEqual([]);
  });

  it("200 cancels: deletes the event with attendee notice, marks the row, audits", async () => {
    const { id, eventId } = await booking(OWNER, "confirmed");
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, status: "cancelled", event_deleted: true });
    expect(cal.deleteOptions).toEqual([{ eventId, opts: { notifyAttendees: true } }]);
    expect(await statusOf(id)).toBe("cancelled");
    const audit = (await env.DB.prepare(
      "SELECT subject, actor, action, table_name, source FROM audit_log WHERE subject = ? AND action = 'booking_cancelled'",
    ).bind(OWNER).all()).results;
    expect(audit).toEqual([{ subject: OWNER, actor: OWNER, action: "booking_cancelled", table_name: "bookings", source: "api" }]);
  });

  it("an already cancelled row answers 200 event_deleted:false and deletes nothing", async () => {
    const { id } = await booking(OWNER, "cancelled");
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, status: "cancelled", event_deleted: false });
    expect(cal.getDeleted()).toEqual([]);
  });

  it("a cancel that loses the status CAS to a concurrent close writes no audit row and reports no delete", async () => {
    const { id } = await booking(OWNER, "confirmed");
    // Another cancel (or the sweep) closes the row while this one deletes.
    cal.deleteEvent = async () => {
      await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
    };
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, status: "cancelled", event_deleted: false });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject = ? AND action = 'booking_cancelled'")
      .bind(OWNER).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("two concurrent cancels write one audit row and report one delete", async () => {
    const { id } = await booking(OWNER, "confirmed");
    const [a, b] = await Promise.all([cancel(id), cancel(id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const deleted = [await a.json(), await b.json()].map((x) => (x as { event_deleted: boolean }).event_deleted);
    expect(deleted.filter(Boolean)).toHaveLength(1);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject = ? AND action = 'booking_cancelled'")
      .bind(OWNER).first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("502 calendar_write_failed when the delete throws; the row stays confirmed", async () => {
    const { id } = await booking(OWNER, "confirmed");
    cal.deleteEvent = async () => { throw new Error("Google delete failed: 500"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await cancel(id);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("calendar_write_failed");
    expect(await statusOf(id)).toBe("confirmed");
    vi.restoreAllMocks();
  });
});

// Act-as, seeded as test/delegations/sr-51-actor-credential.test.ts does: the
// real Google provider over a stubbed fetch, so the DELETE's bearer names the
// grant that carried it.
describe("cancelBooking under act-as", () => {
  const P = "book-cancel-exec@org.test";
  const D2 = "book-cancel-asst2@org.test";
  const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
  const ACT_ON = {
    BOOKING_PAGE_ENABLED: "true", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
    AGENT_CONFIRM_CLIENT_IDS: undefined,
  };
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

  async function seedGrant(subject: string) {
    await upsertUser(env.DB, subject);
    await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES },
      "google", `sub-${subject}`);
    await dropCachedAccessToken(env, subject);
  }

  beforeEach(async () => {
    [d1] = await seedUsers(1) as [SeededUser];
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("DELETE FROM bookings WHERE owner_subject = ?").bind(P).run();
    __setDiscoveryDepsForTests(null);
    __setIdentityProviderForTests(idp);
    sent = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sent.push({ url, method: init?.method ?? "GET", token: auth.replace(/^Bearer /, "") });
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

  it("the delete carries the actor's own bearer and the audit row's actor is the delegate", async () => {
    const { id, eventId } = await booking(P, "confirmed");
    const res = await makeApp(null).request(
      `/v1/bookings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...ACT_ON },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(await res.json()).toEqual({ id, status: "cancelled", event_deleted: true });
    const deletes = sent.filter((s) => s.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toContain(`/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
    expect(deletes[0]!.token).toBe(`at(r-${d1.subject})`);
    expect(sent.some((s) => s.token === `at(r-${D2})`)).toBe(false);
    expect(await statusOf(id)).toBe("cancelled");
    const audit = (await env.DB.prepare(
      "SELECT subject, actor FROM audit_log WHERE action = 'booking_cancelled'",
    ).all()).results;
    expect(audit).toEqual([{ subject: P, actor: d1.subject }]);
  });

  /** The delegate's re-verify answers `not_found`: the access is gone. */
  function accessGone() {
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", async list() { return []; }, async verify() { return { kind: "not_found" }; } }),
      notify: async () => {},
    });
  }
  function denyingCalendar(): MockCalendarProvider {
    const denying = new MockCalendarProvider();
    denying.deleteEvent = async () => {
      throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: d1.subject });
    };
    return denying;
  }
  function linkFrom(text: string): { id: string; t: string } {
    const m = /\/confirm\/([0-9a-f-]+)\?t=([^\s"<]+)/.exec(text);
    if (!m) throw new Error("no confirm link in mail");
    return { id: m[1]!, t: decodeURIComponent(m[2]!) };
  }
  const GATED_ACT = { ...ACT_ON, AGENT_CONFIRM_CLIENT_IDS: "c1", OAUTH_ISSUER: "https://scheduler.example.com" };

  /** Ask for the cancel as a gated act-as client and return the mailed link. */
  async function deferredAsDelegate(id: string, notify: MockNotificationProvider) {
    const res = await makeApp(null, notify).request(
      `/v1/bookings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...GATED_ACT },
    );
    expect(res.status).toBe(202);
    expect(sent.filter((s) => s.method === "DELETE")).toEqual([]);
    return linkFrom(notify.sentPollEmails.at(-1)!.text);
  }
  function confirmPost(link: { id: string; t: string }, provider: MockCalendarProvider | null) {
    return makeApp(provider, new MockNotificationProvider()).request(
      `/confirm/${link.id}`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(link.t)}` },
      { ...env, ...GATED_ACT },
    );
  }

  it("a delete refused because the delegate's access is gone answers 409 delegation_access_lost; the row is untouched", async () => {
    accessGone();
    const { id } = await booking(P, "confirmed");
    const res = await makeApp(denyingCalendar()).request(
      `/v1/bookings/${id}/cancel`,
      { method: "POST", headers: { ...d1.headers, "Optical-On-Behalf-Of": P } },
      { ...env, ...ACT_ON },
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("delegation_access_lost");
    expect(await statusOf(id)).toBe("confirmed");
    expect(await getDelegation(env.DB, P, d1.subject)).toMatchObject({ status: "access_lost" });
  });

  it("a confirmed replay whose delete finds the access gone refuses and leaves the row confirmed", async () => {
    accessGone();
    const { id } = await booking(P, "confirmed");
    const link = await deferredAsDelegate(id, new MockNotificationProvider());
    const res = await confirmPost(link, denyingCalendar());
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/access to this calendar has been withdrawn/i);
    expect(await statusOf(id)).toBe("confirmed");
    expect(await getDelegation(env.DB, P, d1.subject)).toMatchObject({ status: "access_lost" });
  });

  it("a confirmed replay under act-as deletes with the actor's own credential", async () => {
    const { id, eventId } = await booking(P, "confirmed");
    const link = await deferredAsDelegate(id, new MockNotificationProvider());
    const res = await confirmPost(link, null);
    expect(res.status).toBe(200);
    const deletes = sent.filter((s) => s.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toContain(`/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
    expect(deletes[0]!.token).toBe(`at(r-${d1.subject})`);
    expect(sent.some((s) => s.token === `at(r-${D2})` || s.token === `at(r-${P})`)).toBe(false);
    expect(await statusOf(id)).toBe("cancelled");
    const audit = (await env.DB.prepare("SELECT subject, actor FROM audit_log WHERE action = 'booking_cancelled'").all()).results;
    expect(audit).toEqual([{ subject: P, actor: d1.subject }]);
  });
});
