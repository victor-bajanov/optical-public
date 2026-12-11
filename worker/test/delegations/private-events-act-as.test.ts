// Delegated access, decision 37 (card T13): under act-as, the principal's
// private events (and tasks imported from them) are shown to the delegate
// only when the principal's sharing grants the delegate private-event access
// (Google writer/owner, Microsoft write_private). Otherwise every API read
// that returns their titles says "Busy". The principal's own calls, and every
// call with the flag off, are exactly today's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, type DelegationAccessRole } from "../../src/db/delegations";
import { buildReplanEmailModel } from "../../src/diff/email-model";
import { insertProposedPlan, attachRenderSnapshot } from "../../src/planning/proposed-plans";
import type { PlanDiff } from "../../src/diff/compute-diff";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import { Hono } from "hono";
import { mountCalendarFeedRoute } from "../../src/calendar-feed/feed-route";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import type { CalendarEvent } from "../../src/providers/types";
import type { AppVariables } from "../../src/index-providers";
import { consumeReveal } from "../../src/db/calendar-feed-reveals";

const G_BASE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send";
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");
// Microsoft rows are served only while the Microsoft kill switch is on
// (code-review #2), so the Microsoft cases need it.
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
const H = "Optical-On-Behalf-Of";
const WINDOW = { start: "2099-05-17T14:00:00.000Z", end: "2099-05-24T14:00:00.000Z" };

let d: SeededUser; // the delegate
let p: SeededUser; // the principal, who also holds a bearer of their own
let D: string;
let P: string;

const SECRETS = ["Oncologist", "Divorce lawyer", "Therapy", "Board offsite"];

const M_DELEGATION = ["openid", ...DELEGATION_SCOPES.microsoft].join(" ");

async function seedGrant(subject: string, provider: "google" | "microsoft" = "google") {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: provider === "google" ? G_DELEGATION : M_DELEGATION },
    provider, `sub-${subject}`,
  );
}

/** A Microsoft pair: the delegate signs in with Microsoft and the principal
 *  holds no grant of their own (a Google grant would be provider_mismatch). */
async function seedRow(role: DelegationAccessRole, provider: "google" | "microsoft" = "google") {
  if (provider === "microsoft") {
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await seedGrant(D, "microsoft");
  }
  // Verified now: the act-as fast path needs a recent verification (SR-50).
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider, calendarTarget: P, accessRole: role }, new Date());
}

async function putTask(id: string, title: string, source?: Record<string, unknown>) {
  const now = "2099-05-10T00:00:00.000Z";
  const body = {
    id, title, context: source ? "meeting" : "deep", priority: 50, duration_minutes: 30,
    ...(source ? { source, must_include: true } : {}), status: "pending", created_at: now, updated_at: now,
  };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(id, P, JSON.stringify(body), "pending", now, now).run();
}

const M1 = "11111111-1111-4111-8111-111111111111";
const M2 = "22222222-2222-4222-8222-222222222222";
const T1 = "33333333-3333-4333-8333-333333333333";
const M3 = "44444444-4444-4444-8444-444444444444"; // a meeting row with no mark (pre-flag): private, fail closed
const M4 = "55555555-5555-4555-8555-555555555555"; // a meeting row marked public

async function seedPlan(committed = false) {
  const from = { task_id: M1, chunk_id: `${M1}#0`, start: "2099-05-18T01:30:00.000Z", end: "2099-05-18T02:30:00.000Z", context: "" };
  const to = { ...from, start: "2099-05-18T04:45:00.000Z", end: "2099-05-18T05:45:00.000Z" };
  const diff: PlanDiff = {
    moved: [{ task_id: M1, chunk_id: from.chunk_id, from, to }], added: [], removed: [],
    dropped: [{ task_id: M2, title: "Therapy", drop_cost: 1, reason: "no_fit", contributing_constraints: [] }],
    isEmpty: false,
  };
  const model = buildReplanEmailModel({
    diff, titles: { [M1]: "Divorce lawyer", [M2]: "Therapy" },
    priorEvents: [from], proposedSchedule: [to],
    externalEvents: [
      { id: "own-priv", title: "Oncologist", start: "2099-05-18T00:00:00.000Z", end: "2099-05-18T00:30:00.000Z", organizedBySelf: true, private: true },
      { id: "own-pub", title: "Dentist", start: "2099-05-18T03:00:00.000Z", end: "2099-05-18T03:30:00.000Z", organizedBySelf: true },
      { id: "theirs-priv", title: "Board offsite", start: "2099-05-18T01:00:00.000Z", end: "2099-05-18T01:30:00.000Z", organizedBySelf: false, private: true },
    ],
    window: WINDOW, tz: env.SCHEDULER_TZ, trigger: { kind: "webhook", inviteTitle: "Oncologist", inviteOrganizedBySelf: true, invitePrivate: true },
    triggerEventIds: [], meetingTaskIds: [M1, M2], privateTaskIds: [M1, M2],
  });
  const body = {
    schedule: [{ ...to }],
    dropped: [
      { task_id: M2, title: "Therapy", drop_cost: 1, reason: "no_fit", contributing_constraints: [] },
      { task_id: T1, title: "BAS prep", drop_cost: 1, reason: "no_fit", contributing_constraints: [] },
    ],
    window: WINDOW,
  };
  await insertProposedPlan(env.DB, "hP", body, "2099-05-10T00:00:00.000Z", "2099-06-01T00:00:00.000Z", P);
  await attachRenderSnapshot(env.DB, "hP", model);
  if (committed) await env.DB.prepare("UPDATE proposed_plans SET committed_at = '2099-05-11T00:00:00.000Z' WHERE plan_hash = 'hP'").run();
}

function call(path: string, opts: { e?: Env; user?: SeededUser; actAs?: boolean } = {}) {
  const u = opts.user ?? d;
  return app.request(path, {
    headers: { ...u.headers, ...(opts.actAs === false ? {} : { [H]: P }) },
  }, opts.e ?? ON);
}

beforeEach(async () => {
  [d, p] = await seedUsers(2) as [SeededUser, SeededUser];
  D = d.subject;
  P = p.subject;
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log", "proposed_plans"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await seedGrant(D);
  await seedGrant(P);
  await putTask(M1, "Divorce lawyer", { kind: "meeting", external_id: "e1", private: true });
  await putTask(M2, "Therapy", { kind: "meeting", external_id: "e2", private: true });
  await putTask(T1, "BAS prep");
  await putTask(M3, "Unmarked", { kind: "meeting", external_id: "e3" });
  await putTask(M4, "Standup", { kind: "meeting", external_id: "e4", private: false });
});

const leaks = (json: unknown) => SECRETS.filter((s) => JSON.stringify(json).includes(s));

describe("GET /v1/plans/latest under act-as", () => {
  it.each([
    ["writerWithoutPrivateAccess", "google"],
    ["write", "microsoft"],
  ] as const)("a delegate whose role is %s (%s) reads every private title as Busy", async (role, provider) => {
    await seedRow(role, provider);
    await seedPlan();
    const res = await call("/plans/latest");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(leaks(json)).toEqual([]);
    const before = json.plan.render_snapshot.days[0].before.map((e: any) => e.title);
    expect(before).toEqual(["Busy", "Busy", "Busy", "Dentist"]);
    expect(json.plan.render_snapshot.trigger.inviteTitle).toBe("Busy");
    expect(json.plan.render_snapshot.dropped[0].title).toBe("Busy");
    expect(JSON.stringify(json)).not.toContain("privacyTagged");
  });

  it.each([
    ["writer", "google"],
    ["owner", "google"],
    ["write_private", "microsoft"],
  ] as const)("a delegate whose role is %s (%s) sees the private titles (others' events still Busy, O9.6)", async (role, provider) => {
    await seedRow(role, provider);
    await seedPlan();
    const json = (await (await call("/plans/latest")).json()) as any;
    const before = json.plan.render_snapshot.days[0].before.map((e: any) => e.title);
    expect(before).toEqual(["Oncologist", "Busy", "Divorce lawyer", "Dentist"]);
    expect(json.plan.render_snapshot.trigger.inviteTitle).toBe("Oncologist");
  });

  it("the principal's own call is unchanged: own private titles shown, no privacy markers", async () => {
    await seedRow("writerWithoutPrivateAccess");
    await seedPlan();
    for (const e of [ON, OFF]) {
      const json = (await (await call("/plans/latest", { user: p, actAs: false, e })).json()) as any;
      const before = json.plan.render_snapshot.days[0].before;
      expect(before.map((x: any) => x.title)).toEqual(["Oncologist", "Busy", "Divorce lawyer", "Dentist"]);
      expect(JSON.stringify(json)).not.toMatch(/"private"|privacyTagged|privateWarnings|invitePrivate/);
    }
  });
});

describe("task reads under act-as", () => {
  it("a delegate without private access reads a private meeting task's title as Busy (list and get)", async () => {
    await seedRow("writerWithoutPrivateAccess");
    const list = (await (await call("/tasks")).json()) as { tasks: Array<{ id: string; title: string }> };
    const titles = Object.fromEntries(list.tasks.map((t) => [t.id, t.title]));
    expect(titles).toEqual({ [M1]: "Busy", [M2]: "Busy", [T1]: "BAS prep", [M3]: "Busy", [M4]: "Standup" });
    const one = (await (await call(`/tasks/${M1}`)).json()) as { title: string };
    expect(one.title).toBe("Busy");
  });

  it("a delegate with private access, and the principal, read the real titles", async () => {
    await seedRow("writer");
    const viaD = (await (await call(`/tasks/${M1}`)).json()) as { title: string };
    expect(viaD.title).toBe("Divorce lawyer");
    const self = (await (await call(`/tasks/${M1}`, { user: p, actAs: false })).json()) as { title: string; source: unknown };
    expect(self.title).toBe("Divorce lawyer");
    // Flag on: the mark is shown (fix list 1d strips it only with the flag off).
    expect(self.source).toEqual({ kind: "meeting", external_id: "e1", private: true });
  });
});

// G18: a meeting row's attendee addresses are hidden exactly like its title:
// a delegate without private-event access reads a private (or unmarked)
// meeting row without meeting_attendees.
describe("meeting_attendees under act-as (G18, decision 37)", () => {
  const ADDRS = ["oncologist@clinic.example"];
  // G22: the field is a group-cost moves surface.
  const GON = { ...ON, GROUP_COST_MOVES_ENABLED: "true" } as Env;
  beforeEach(async () => {
    for (const id of [M1, M3, M4]) {
      await env.DB.prepare("UPDATE tasks SET body = json_set(body, '$.meeting_attendees', json(?)) WHERE id = ?")
        .bind(JSON.stringify(ADDRS), id).run();
    }
  });
  const attendeesOf = async (path: string, opts: Parameters<typeof call>[1] = {}) => {
    const json = (await (await call(path, { e: GON, ...opts })).json()) as { tasks?: Array<{ id: string; meeting_attendees?: string[] }> };
    return Object.fromEntries((json.tasks ?? []).map((t) => [t.id, t.meeting_attendees]));
  };

  it("a delegate without private access gets none on a private or unmarked meeting row (list, get, PATCH); a public row keeps them", async () => {
    await seedRow("writerWithoutPrivateAccess");
    const list = await attendeesOf("/tasks");
    expect(list[M1]).toBeUndefined();
    expect(list[M3]).toBeUndefined();
    expect(list[M4]).toEqual(ADDRS);
    const one = (await (await call(`/tasks/${M1}`, { e: GON })).json()) as Record<string, unknown>;
    expect("meeting_attendees" in one).toBe(false);
    const r = await app.request(`/tasks/${M1}`, {
      method: "PATCH", headers: { ...d.headers, [H]: P }, body: JSON.stringify({ priority: 70 }),
    }, GON);
    expect(r.status).toBe(200);
    expect("meeting_attendees" in ((await r.json()) as Record<string, unknown>)).toBe(false);
    // Hidden from the reader, not deleted from the row.
    const body = JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M1).first<{ body: string }>())!.body);
    expect(body.meeting_attendees).toEqual(ADDRS);
  });

  it("a delegate with private access, and the principal, read them", async () => {
    await seedRow("writer");
    expect((await attendeesOf("/tasks"))[M1]).toEqual(ADDRS);
    expect((await attendeesOf("/tasks", { user: p, actAs: false }))[M1]).toEqual(ADDRS);
  });

  it("GROUP_COST_MOVES_ENABLED off (G22): nobody reads a stored list, the principal included", async () => {
    await seedRow("writer");
    expect(await attendeesOf("/tasks", { e: ON })).toEqual({});
    const list = await attendeesOf("/tasks", { e: ON, user: p, actAs: false });
    expect(Object.values(list).every((a) => a === undefined)).toBe(true);
  });
});

// Fix list 5: the "Busy" a delegate without private access was shown must
// not be written back as the title by a GET-modify-PATCH round trip.
describe("task PATCH under act-as (decision 37)", () => {
  async function storedTitle(id: string) {
    return JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(id).first<{ body: string }>())!.body).title;
  }
  function patch(id: string, body: unknown) {
    return app.request(`/tasks/${id}`, {
      method: "PATCH", headers: { ...d.headers, [H]: P }, body: JSON.stringify(body),
    }, ON);
  }

  it("a delegate without private access echoing title \"Busy\" on a private row: the title is kept, the rest applies", async () => {
    await seedRow("writerWithoutPrivateAccess");
    const r = await patch(M1, { title: "Busy", priority: 60 });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { title: string; priority: number })).toMatchObject({ title: "Busy", priority: 60 });
    expect(await storedTitle(M1)).toBe("Divorce lawyer");
  });

  it("a delegate WITH private access is not echo-filtered (a meeting's title then meets the SR-04 lock); a non-private task's \"Busy\" is applied", async () => {
    await seedRow("writer");
    // Not dropped as an echo: the title reaches the handler, and a meeting
    // row's title is the calendar's (SR-04), so it is refused, not ignored.
    const r = await patch(M1, { title: "Busy" });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["title"] });
    expect(await storedTitle(M1)).toBe("Divorce lawyer");
    await env.DB.prepare("UPDATE delegations SET access_role = 'writerWithoutPrivateAccess'").run();
    expect((await patch(T1, { title: "Busy" })).status).toBe(200);
    expect(await storedTitle(T1)).toBe("Busy");
  });
});

describe("plan body reads under act-as (dropped titles)", () => {
  it("GET /v1/plans/{hash} and GET /v1/schedule redact a private task's dropped title for a delegate without access", async () => {
    await seedRow("write", "microsoft");
    await seedPlan(true);
    const plan = (await (await call("/plans/hP")).json()) as any;
    expect(plan.body.dropped.map((x: any) => x.title)).toEqual(["Busy", "BAS prep"]);
    const sched = (await (await call("/schedule")).json()) as any;
    expect(sched.dropped.map((x: any) => x.title)).toEqual(["Busy", "BAS prep"]);
  });

  it("a private task deleted after the plan was made stays Busy for a delegate without access (X1)", async () => {
    // getPlan hid only private tasks that still had a row, so a delegate
    // could delete one through act-as and then read its title in the body.
    await seedRow("write", "microsoft");
    await seedPlan(true);
    await env.DB.prepare("DELETE FROM tasks WHERE id = ?").bind(M2).run();
    const plan = (await (await call("/plans/hP")).json()) as any;
    expect(plan.body.dropped.map((x: any) => x.title)).toEqual(["Busy", "BAS prep"]);
    const own = (await (await call("/plans/hP", { user: p, actAs: false })).json()) as any;
    expect(own.body.dropped.map((x: any) => x.title)).toEqual(["Therapy", "BAS prep"]);
  });

  it("the principal's own reads keep the dropped titles", async () => {
    await seedRow("write", "microsoft");
    await seedPlan(true);
    const plan = (await (await call("/plans/hP", { user: p, actAs: false })).json()) as any;
    expect(plan.body.dropped.map((x: any) => x.title)).toEqual(["Therapy", "BAS prep"]);
  });
});

// Fix list 2: the feed records who issued its secret.
describe("calendar feeds under act-as (decision 37)", () => {
  // An allow-list naming both seeded users: delegation needs one to be on.
  const FEEDS = { ...ON, CALENDAR_FEED_ENABLED: "true", MEMBERSHIP_ALLOWLIST: "*@org" } as Env;
  const actorOf = async (id: string) =>
    (await env.DB.prepare("SELECT actor_subject FROM calendar_feed_tokens WHERE id = ?").bind(id).first<{ actor_subject: string | null }>())!.actor_subject;
  function req(path: string, method: string, user: SeededUser, actAs: boolean, body?: unknown) {
    return app.request(path, {
      method, headers: { ...user.headers, ...(actAs ? { [H]: P } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, FEEDS);
  }

  it("create and regenerate under act-as record the delegate; the owner's own clear it", async () => {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    await seedRow("writerWithoutPrivateAccess");
    const created = await req("/calendar-feeds", "POST", d, true, { label: "by-d", reveal_regexes: [".*"] });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    expect(await actorOf(id)).toBe(D);
    expect((await req(`/calendar-feeds/${id}/regenerate`, "POST", p, false)).status).toBe(200);
    expect(await actorOf(id)).toBeNull();
    expect((await req(`/calendar-feeds/${id}/regenerate`, "POST", d, true)).status).toBe(200);
    expect(await actorOf(id)).toBe(D);
    const own = (await (await req("/calendar-feeds", "POST", p, false, { label: "own" })).json()) as { id: string };
    expect(await actorOf(own.id)).toBeNull();
  });

  // Security fix (Vuln 2): reveal rules on a feed the OWNER issued are not
  // lensed at fetch (actor_subject NULL), so a delegate without private-event
  // access may not edit them at all: 403, nothing written.
  const PRIVATE_TITLE = "Oncologist - secret";
  const PUBLIC_TITLE = "Dentist - public";
  const START = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const END = new Date(Date.now() + 25 * 3600 * 1000).toISOString();
  const ev = (id: string, summary: string, priv: boolean) =>
    ({ id, summary, start: START, end: END, extendedProperties: { private: {} }, ...(priv ? { private: true } : {}) }) as CalendarEvent;
  async function fetchIcs(secret: string): Promise<string> {
    const provider = new MockCalendarProvider({ events: [ev("priv", PRIVATE_TITLE, true), ev("pub", PUBLIC_TITLE, false)] });
    const a = new Hono<{ Variables: AppVariables }>();
    a.use("*", async (c, next) => { c.set("calendarProvider", provider); await next(); });
    mountCalendarFeedRoute(a as any);
    return (await a.request(`/cal/${secret}/busy.ics`, {}, FEEDS)).text();
  }
  async function secretOf(reveal_url: string): Promise<string> {
    const token = new URL(reveal_url).pathname.split("/").pop()!;
    const feedUrl = await consumeReveal(env.DB, FEEDS, token, new Date());
    expect(feedUrl).not.toBeNull();
    return new URL(feedUrl!).pathname.split("/")[2]!;
  }
  const rulesOf = async (id: string) =>
    (await env.DB.prepare("SELECT label, reveal_rules FROM calendar_feed_tokens WHERE id = ?").bind(id).first<{ label: string; reveal_rules: string }>())!;
  async function ownerFeed(): Promise<{ id: string; secret: string }> {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    const created = await req("/calendar-feeds", "POST", p, false, { label: "owners", reveal_regexes: [] });
    expect(created.status).toBe(200);
    const { id, reveal_url } = (await created.json()) as { id: string; reveal_url: string };
    return { id, secret: await secretOf(reveal_url) };
  }

  it.each([
    ["writerWithoutPrivateAccess", "google"],
    ["write", "microsoft"],
  ] as const)("a delegate without private access (%s, %s) may not set reveal_regexes on the owner's feed: 403, nothing written", async (role, provider) => {
    await seedRow(role, provider);
    const { id, secret } = await ownerFeed();
    const before = await rulesOf(id);
    for (const body of [{ reveal_regexes: [".*"] }, { reveal_regexes: [".*"], label: "renamed" }, { reveal_regexes: [] }]) {
      const r = await req(`/calendar-feeds/${id}`, "PATCH", d, true, body);
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "private_access_required" });
    }
    expect(await rulesOf(id)).toEqual(before);
    const ics = await fetchIcs(secret);
    expect(ics).not.toContain(PRIVATE_TITLE);
    expect(ics).not.toContain(PUBLIC_TITLE);
    // Without reveal_regexes the edit is allowed as before.
    const renamed = await req(`/calendar-feeds/${id}`, "PATCH", d, true, { label: "renamed" });
    expect(renamed.status).toBe(200);
    expect((await rulesOf(id)).label).toBe("renamed");
  });

  it("a delegate with private access, and the owner, may set reveal_regexes on the owner's feed", async () => {
    await seedRow("writer");
    const { id, secret } = await ownerFeed();
    expect((await req(`/calendar-feeds/${id}`, "PATCH", d, true, { reveal_regexes: [".*"] })).status).toBe(200);
    expect(await fetchIcs(secret)).toContain(`SUMMARY:${PRIVATE_TITLE}`);
    const own = await req(`/calendar-feeds/${id}`, "PATCH", p, false, { reveal_regexes: ["Dentist.*"] });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { reveal_regexes: string[] }).reveal_regexes).toEqual(["Dentist.*"]);
  });
});
