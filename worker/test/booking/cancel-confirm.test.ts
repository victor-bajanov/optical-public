// SR-31: cancelBooking goes through the O9.1 agent-confirm gate, like
// cancelMeetingPoll: it destroys a scheduled meeting and makes the provider
// email a third party. A gated client gets 202 and nothing is deleted; the
// user's confirmation runs the cancel, unless the row was cancelled or its
// event changed meanwhile (stale).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../../src/index-providers";
import { v1 } from "../../src/v1";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { mountConfirmRoutes } from "../../src/confirm/route";
import { AwaitingConfirmationResponse } from "../../src/confirm/defer";
import { claimSlot, confirmBooking } from "../../src/db/bookings";
import { seedBearer, OWNER, OWNER_TOKEN } from "./helpers";
import { upsertUser } from "../../src/db/users";

const ISSUER = "https://scheduler.example.com";
const EVIL = `<script>alert("x")</script>`;
const GATED = { BOOKING_PAGE_ENABLED: "true", AGENT_CONFIRM_CLIENT_IDS: "book-client", OAUTH_ISSUER: ISSUER, SCHEDULER_TZ: "UTC" };

let notify: MockNotificationProvider;
let cal: MockCalendarProvider;

function makeApp() {
  const app = new Hono<{ Bindings: typeof env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("notificationProvider", notify);
    c.set("calendarProvider", cal);
    await next();
  });
  mountConfirmRoutes(app);
  app.route("/v1", v1);
  return app;
}

function cancel(id: string, e: Record<string, unknown> = GATED) {
  return makeApp().request(
    `/v1/bookings/${id}/cancel`,
    { method: "POST", headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
    { ...env, ...e },
  );
}

function linkFrom(text: string): { id: string; t: string } {
  const m = /\/confirm\/([0-9a-f-]+)\?t=([^\s"<]+)/.exec(text);
  if (!m) throw new Error("no confirm link in mail");
  return { id: m[1]!, t: decodeURIComponent(m[2]!) };
}

function confirmPage(id: string, t: string) {
  return makeApp().request(`/confirm/${id}?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...env, ...GATED });
}

function confirmPost(id: string, t: string, e: Record<string, unknown> = GATED) {
  return makeApp().request(
    `/confirm/${id}`,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}` },
    { ...env, ...e },
  );
}

async function confirmedBooking(): Promise<{ id: string; eventId: string }> {
  const c = await claimSlot(env.DB, {
    ownerSubject: OWNER, slug: "cancel-confirm",
    startUtc: "2027-04-05T10:00:00Z", endUtc: "2027-04-05T10:30:00Z", durationMinutes: 30,
    bookerName: EVIL, bookerEmail: "sam@x.com", bookerNote: null, ipHash: "ip",
    guardStartUtc: "2027-04-05T10:00:00Z", guardEndUtc: "2027-04-05T10:30:00Z", now: new Date(),
    locationKind: "meet", locationDetail: null,
  });
  if (!c) throw new Error("fixture slot collided");
  await confirmBooking(env.DB, c.id, `ev-${c.id}`, new Date());
  return { id: c.id, eventId: `ev-${c.id}` };
}

async function statusOf(id: string) {
  return (await env.DB.prepare("SELECT status FROM bookings WHERE id = ?").bind(id).first<{ status: string }>())?.status;
}

async function deferred(res: Response) {
  expect(res.status).toBe(202);
  const body = AwaitingConfirmationResponse.parse(await res.json());
  const row = await env.DB.prepare("SELECT op FROM pending_actions WHERE id = ?").bind(body.action_id).first<{ op: string }>();
  expect(row?.op).toBe("cancelBooking");
  expect(notify.sentPollEmails).toHaveLength(1);
  return linkFrom(notify.sentPollEmails[0]!.text);
}

beforeEach(async () => {
  for (const t of ["bookings", "pending_actions", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE ${t === "audit_log" ? "subject" : "owner_subject"} = ?`).bind(OWNER).run();
  }
  await seedBearer(OWNER, OWNER_TOKEN);
  await upsertUser(env.DB, OWNER); // the confirm route requires an active account
  notify = new MockNotificationProvider();
  cal = new MockCalendarProvider();
});

describe("cancelBooking through agent-confirm", () => {
  it("a gated client gets 202 and nothing is deleted", async () => {
    const { id } = await confirmedBooking();
    await deferred(await cancel(id));
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("the confirm page names the booking (escaped) and says the booker is told", async () => {
    const { id } = await confirmedBooking();
    const link = await deferred(await cancel(id));
    const html = await (await confirmPage(link.id, link.t)).text();
    expect(html).toContain("Cancel this booking");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert");
    expect(html).toContain("Mon 5 April, 10:00 AM (UTC)");
    expect(html).toContain("The booker is sent a cancellation by your calendar; the slot is offered again.");
  });

  it("refusals that need no confirmation still answer directly", async () => {
    const res = await cancel("no-such-booking");
    expect(res.status).toBe(404);
    expect(notify.sentPollEmails).toHaveLength(0);
  });

  it("confirming runs the cancel", async () => {
    const { id, eventId } = await confirmedBooking();
    const link = await deferred(await cancel(id));
    const res = await confirmPost(link.id, link.t);
    expect(res.status).toBe(200);
    expect(cal.deleteOptions).toEqual([{ eventId, opts: { notifyAttendees: true } }]);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("confirming after the row was cancelled refuses (stale) and deletes nothing", async () => {
    const { id } = await confirmedBooking();
    const link = await deferred(await cancel(id));
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
    const res = await confirmPost(link.id, link.t);
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
  });

  it("confirming after the event was re-booked (event id changed) refuses (stale)", async () => {
    const { id } = await confirmedBooking();
    const link = await deferred(await cancel(id));
    await env.DB.prepare("UPDATE bookings SET google_event_id = 'ev-replaced' WHERE id = ?").bind(id).run();
    const res = await confirmPost(link.id, link.t);
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("confirming with the feature turned off refuses", async () => {
    const { id } = await confirmedBooking();
    const link = await deferred(await cancel(id));
    const res = await confirmPost(link.id, link.t, { ...GATED, BOOKING_PAGE_ENABLED: "false" });
    expect(res.status).toBe(409);
    expect(cal.getDeleted()).toEqual([]);
    expect(await statusOf(id)).toBe("confirmed");
  });
});
