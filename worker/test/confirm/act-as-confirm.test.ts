// Delegated access, agent-confirm under act-as (plan
// internal design notes §4.7 "Agent-confirm under act-as",
// invariant 10, decision 20, card T7 tests 3 and 4). A gated client acting for
// principal P through delegate D's bearer:
//  - the pending_actions row is P's (the replay runs on P's state) with
//    actor_subject = D;
//  - the confirmation mail goes To D, from D's own mailbox, naming P;
//  - the capability carries {subject: D, principal: P};
//  - /confirm refuses when the delegation is no longer active (or the flag is
//    off) at click time, or the row's actor isn't the token's subject;
//  - the replay runs with (P, D) and writes an acted_for audit row;
//  - the 20-live and 3-system-mails/24 h caps key on the ACTOR (D's own rows
//    plus every row D asked for, across principals). Dedupe stays per
//    (owner, op, payload).
// Self flows are unchanged: actor_subject NULL, no principal claim.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { AppVariables } from "../../src/index-providers";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import type { NotificationProvider } from "../../src/providers/notification-provider";
import { requireOwner } from "../../src/middleware/owner-gate";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { signCapabilityWithEnv, verifyCapabilityWithEnv } from "../../src/auth/capability";
import { SMTP2GO_SEND_URL } from "../../src/mail/system-mailer";
import { registerConfirmableOp, type ReplayDeps } from "../../src/confirm/registry";
import { confirmationRequired } from "../../src/confirm/gate";
import { deferForConfirmation, confirmationResponses } from "../../src/confirm/defer";
import { mountConfirmRoutes } from "../../src/confirm/route";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import { PENDING_ACTION_LIVE_CAP, SYSTEM_FALLBACK_DAILY_LIMIT } from "../../src/db/pending-actions";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const P2 = "exec2@org.test";
const D = "asst@org.test";
const D_LOGIN = "asst.now@org.test";
const E = "other.asst@org.test";
const AGENT = "agent-client";
const ISSUER = "https://scheduler.example.com";
const H = "Optical-On-Behalf-Of";
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
const BASE = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, AGENT_CONFIRM_CLIENT_IDS: AGENT, OAUTH_ISSUER: ISSUER } as Env;
const MAIL_ON = { SYSTEM_MAIL_ENABLED: "true", SYSTEM_MAIL_FROM: "Optical <o@example.test>", SYSTEM_MAIL_API_KEY: "k" };

const replays: Array<{ owner: string; actor: string | undefined; n: number }> = [];
registerConfirmableOp("test.actas", {
  label: "Run the act-as test",
  payloadSchema: z.object({ n: z.number() }),
  summarySchema: z.object({ title: z.string() }),
  render: (s) => ({ heading: s.title }),
  replay: async (_env, owner, payload, deps: ReplayDeps) => {
    replays.push({ owner, actor: deps.actorSubject, n: payload.n });
    return { ok: true, message: `Done ${payload.n}.` };
  },
});

function makeApp(notify?: NotificationProvider) {
  const v1 = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>();
  const route = createRoute({
    method: "post",
    path: "/test-op",
    operationId: "testActAsOp",
    request: { body: { content: { "application/json": { schema: z.object({ n: z.number() }) } } } },
    responses: {
      200: { content: { "application/json": { schema: z.object({ direct: z.boolean() }) } }, description: "Ran directly" },
      ...confirmationResponses,
    },
  });
  v1.openapi(route, async (c) => {
    const owner = await requireOwner(c);
    if (owner instanceof Response) return owner as any;
    const body = c.req.valid("json");
    if (confirmationRequired(c)) {
      return deferForConfirmation(c, { op: "test.actas", payload: { n: body.n }, summary: { title: "T" } }) as any;
    }
    return c.json({ direct: true }, 200);
  });
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  if (notify) {
    app.use("*", async (c, next) => {
      c.set("notificationProvider", notify);
      await next();
    });
  }
  mountConfirmRoutes(app);
  app.route("/v1", v1);
  return app;
}

async function seedBearer(token: string, subject: string) {
  const h = await hashToken(token, hashingKey(env));
  await env.DB.prepare(
    "INSERT OR REPLACE INTO oauth_tokens (hashed_token,client_id,scopes,expires_at,refresh_of,revoked_at,subject) VALUES (?,?,?,?,?,?,?)",
  ).bind(h, AGENT, "scheduler:read scheduler:write", "2099-01-01T00:00:00Z", null, null, subject).run();
  return { Authorization: `Bearer ${token}` };
}

async function seedGrant(subject: string, login?: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env as Env, subject,
    { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", `sub-${subject}`, login);
  await dropCachedAccessToken(env as Env, subject);
}

async function seedPair(owner: string, delegate: string) {
  await upsertUser(env.DB, owner);
  await upsertDiscovered(env.DB, { owner, delegate, provider: "google", calendarTarget: owner, accessRole: "writer" });
}

function callOp(app: Hono<any>, headers: Record<string, string>, opts: { owner?: string; n?: number; e?: Record<string, unknown> } = {}) {
  return app.request("/v1/test-op", {
    method: "POST",
    headers: { ...headers, ...(opts.owner ? { [H]: opts.owner } : {}), "content-type": "application/json" },
    body: JSON.stringify({ n: opts.n ?? 7 }),
  }, { ...BASE, ...(opts.e ?? {}) });
}

function linkFrom(text: string): { id: string; t: string } {
  const m = /https:\/\/scheduler\.example\.com\/confirm\/([0-9a-f-]+)\?t=([^\s"<]+)/.exec(text);
  if (!m) throw new Error("no confirm link in mail");
  return { id: m[1]!, t: decodeURIComponent(m[2]!) };
}

const getPage = (app: Hono<any>, id: string, t: string, e: Record<string, unknown> = {}) =>
  app.request(`/confirm/${id}?t=${encodeURIComponent(t)}`, { method: "GET" }, { ...BASE, ...e });
const postConfirm = (app: Hono<any>, id: string, t: string, e: Record<string, unknown> = {}) =>
  app.request(`/confirm/${id}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(t)}`,
  }, { ...BASE, ...e });

async function row(id: string) {
  return env.DB.prepare("SELECT owner_subject, actor_subject, consumed_at, mail_channel FROM pending_actions WHERE id = ?")
    .bind(id).first<{ owner_subject: string; actor_subject: string | null; consumed_at: string | null; mail_channel: string | null }>();
}

async function seedLive(owner: string, actor: string | null, n: number, channel: string | null = null) {
  for (let i = 0; i < n; i++) {
    await env.DB.prepare(
      `INSERT INTO pending_actions (id, owner_subject, actor_subject, op, payload, summary, created_at, expires_at, consumed_at, mail_channel)
       VALUES (?,?,?,?,?,?,?,?,NULL,?)`,
    ).bind(crypto.randomUUID(), owner, actor, "test.actas", JSON.stringify({ n: 1000 + i }), "{}",
      new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString(), channel).run();
  }
}

/** Defers one act-as action (D for P) through the mail seam. */
async function deferActAs(notify = new MockNotificationProvider()) {
  const app = makeApp(notify);
  const res = await callOp(app, await seedBearer("tok-d", D), { owner: P });
  expect(res.status).toBe(202);
  const mail = notify.sentPollEmails.at(-1)!;
  return { app, mail, notify, body: await res.json() as { action_id: string }, ...linkFrom(mail.text) };
}

const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
  revokeGrant: async () => {},
};

beforeEach(async () => {
  for (const t of ["oauth_tokens", "pending_actions", "audit_log", "users", "identity_tokens", "delegations"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  replays.length = 0;
  await seedGrant(D, D_LOGIN);
  await seedPair(P, D);
  __setIdentityProviderForTests(idp);
});
afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("deferral under act-as (test 3)", () => {
  it("row owner = P, actor = D; mail To D's address naming P; capability {subject: D, principal: P}", async () => {
    const { mail, body, id, t } = await deferActAs();
    expect(body.action_id).toBe(id);
    expect(await row(id)).toMatchObject({ owner_subject: P, actor_subject: D });
    expect(mail.to).toBe(D_LOGIN);
    expect(mail.text).toContain(P);
    const claims = await verifyCapabilityWithEnv(t, BASE);
    expect(claims).toMatchObject({ purpose: "confirm-action", actionId: id, subject: D, principal: P });
  });

  it("without a mail seam: the confirmation goes out of D's own Gmail (D's token, From D), nothing through P", async () => {
    const sends: Array<{ token: string; raw: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.includes("gmail/v1/users/me/messages/send")) throw new Error(`unexpected fetch ${url}`);
      const b = (JSON.parse(String(init!.body)) as { raw: string }).raw.replace(/-/g, "+").replace(/_/g, "/");
      sends.push({
        token: (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, ""),
        raw: new TextDecoder().decode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0))),
      });
      return new Response("{}", { status: 200 });
    }));
    const app = makeApp();
    const res = await callOp(app, await seedBearer("tok-d", D), { owner: P });
    expect(res.status).toBe(202);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.token).toBe(`at(r-${D})`);
    expect(sends[0]!.raw).toContain(`From: ${D_LOGIN}\r\n`);
    expect(sends[0]!.raw).toContain(`To: ${D_LOGIN}\r\n`);
    expect(sends[0]!.raw).not.toContain("Sent by Optical for");
  });

  it("the confirm page names the owner the action is for", async () => {
    const { app, id, t } = await deferActAs();
    const page = await getPage(app, id, t);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(P);
  });
});

describe("/confirm under act-as (test 3)", () => {
  it("replays with (P, D) and writes an acted_for audit row", async () => {
    const { app, id, t } = await deferActAs();
    const res = await postConfirm(app, id, t);
    expect(res.status).toBe(200);
    expect(replays).toEqual([{ owner: P, actor: D, n: 7 }]);
    const audit = await env.DB.prepare("SELECT subject, actor, action, table_name, source FROM audit_log WHERE action = 'acted_for'").all();
    // One from the act-as request itself (requireSubject), one from the confirmed replay.
    expect(audit.results).toContainEqual({ subject: P, actor: D, action: "acted_for", table_name: "test.actas", source: "api" });
  });

  it("refused when the delegation is no longer active at click time: nothing consumed or replayed", async () => {
    const { app, id, t } = await deferActAs();
    await setStatus(env.DB, P, D, "active", "access_lost");
    expect((await getPage(app, id, t)).status).toBe(403);
    const res = await postConfirm(app, id, t);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("no longer act for");
    expect(replays).toEqual([]);
    expect((await row(id))!.consumed_at).toBeNull();
  });

  it("refused when the delegation row is gone, or the flag is off at click time", async () => {
    const { app, id, t } = await deferActAs();
    expect((await postConfirm(app, id, t, { DELEGATION_ENABLED: "false" })).status).toBe(403);
    await env.DB.prepare("DELETE FROM delegations").run();
    expect((await postConfirm(app, id, t)).status).toBe(403);
    expect(replays).toEqual([]);
  });

  // Fix list 5: the actor (the human confirming) must be an active member too.
  for (const [label, prep, e] of [
    ["the actor's account is deactivated", async () => {
      await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(D).run();
    }, {}],
    ["the actor is off the allow-list", async () => {}, { MEMBERSHIP_ALLOWLIST: P }],
  ] as const) {
    it(`refused when ${label}: GET and POST invalid, nothing consumed or replayed`, async () => {
      const { app, id, t } = await deferActAs();
      await prep();
      expect((await getPage(app, id, t, e)).status).toBe(400);
      expect((await postConfirm(app, id, t, e)).status).toBe(400);
      expect(replays).toEqual([]);
      expect((await row(id))!.consumed_at).toBeNull();
    });
  }

  it("refused when either party is deactivated", async () => {
    const { app, id, t } = await deferActAs();
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(P).run();
    expect((await postConfirm(app, id, t)).status).toBe(400);
    expect(replays).toEqual([]);
  });

  it("refused when row.actor_subject ≠ claims.subject (another delegate of P, or P's own self token)", async () => {
    const { app, id } = await deferActAs();
    await seedGrant(E);
    await seedPair(P, E);
    const asE = await signCapabilityWithEnv({ purpose: "confirm-action", actionId: id, subject: E, principal: P, ttlSeconds: 3600 }, BASE);
    expect((await postConfirm(app, id, asE)).status).toBe(400);
    const asP = await signCapabilityWithEnv({ purpose: "confirm-action", actionId: id, subject: P, ttlSeconds: 3600 }, BASE);
    expect((await postConfirm(app, id, asP)).status).toBe(400);
    const selfD = await signCapabilityWithEnv({ purpose: "confirm-action", actionId: id, subject: D, ttlSeconds: 3600 }, BASE);
    expect((await postConfirm(app, id, selfD)).status).toBe(400);
    expect(replays).toEqual([]);
    expect((await row(id))!.consumed_at).toBeNull();
  });
});

describe("caps key on the actor (test 3)", () => {
  it(`the ${PENDING_ACTION_LIVE_CAP}-live cap counts D's own rows and every row D asked for, across principals`, async () => {
    await seedPair(P2, D);
    await seedLive(D, null, 10);
    await seedLive(P2, D, PENDING_ACTION_LIVE_CAP - 10);
    const notify = new MockNotificationProvider();
    const res = await callOp(makeApp(notify), await seedBearer("tok-d", D), { owner: P });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_pending_actions" });
    expect(notify.sentPollEmails).toEqual([]);
  });

  it("P's own cap is not spent by rows D asked for, and D's isn't spent by P's own rows", async () => {
    await seedLive(P, D, PENDING_ACTION_LIVE_CAP);
    await seedGrant(P);
    const notify = new MockNotificationProvider();
    expect((await callOp(makeApp(notify), await seedBearer("tok-p", P))).status).toBe(202);
    await env.DB.prepare("DELETE FROM pending_actions").run();
    await seedLive(P, null, PENDING_ACTION_LIVE_CAP);
    expect((await callOp(makeApp(notify), await seedBearer("tok-d", D), { owner: P, n: 8 })).status).toBe(202);
  });

  it(`the ${SYSTEM_FALLBACK_DAILY_LIMIT}/24 h system-mail fallback counts D's system-mailed rows across principals`, async () => {
    const sends: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== SMTP2GO_SEND_URL) throw new Error(`unexpected fetch ${url}`);
      sends.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } }), { status: 200 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: NotificationProvider = {
      sendReplanNotification: async () => {},
      sendPollEmail: async () => { throw new Error("gmail 500"); },
    };
    await seedPair(P2, D);
    await seedLive(P2, D, SYSTEM_FALLBACK_DAILY_LIMIT - 1, "system");
    const app = makeApp(failing);
    const headers = await seedBearer("tok-d", D);
    const ok = await callOp(app, headers, { owner: P, n: 1, e: MAIL_ON });
    expect(ok.status).toBe(202);
    expect(sends).toHaveLength(1);
    expect((sends[0] as { to: string[] }).to).toEqual([D_LOGIN]);
    const over = await callOp(app, headers, { owner: P, n: 2, e: MAIL_ON });
    expect(over.status).toBe(503);
    expect(sends).toHaveLength(1);
    // P's own fallback budget is untouched by D's.
    await seedGrant(P);
    expect((await callOp(app, await seedBearer("tok-p", P), { n: 3, e: MAIL_ON })).status).toBe(202);
    expect(sends).toHaveLength(2);
  });
});

describe("self flows unchanged (test 4)", () => {
  it("a delegate naming themselves, and a plain user: actor_subject NULL, no principal claim, replay without an actor", async () => {
    const notify = new MockNotificationProvider();
    const app = makeApp(notify);
    const res = await callOp(app, await seedBearer("tok-d", D), { owner: D_LOGIN });
    expect(res.status).toBe(202);
    const { id, t } = linkFrom(notify.sentPollEmails.at(-1)!.text);
    expect(await row(id)).toMatchObject({ owner_subject: D, actor_subject: null });
    expect(notify.sentPollEmails.at(-1)!.text).not.toContain("for exec");
    const claims = await verifyCapabilityWithEnv(t, BASE);
    expect(claims).toMatchObject({ subject: D });
    expect(claims && "principal" in claims).toBe(false);
    expect((await postConfirm(app, id, t)).status).toBe(200);
    expect(replays).toEqual([{ owner: D, actor: undefined, n: 7 }]);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'acted_for'").first<{ n: number }>();
    expect(audit!.n).toBe(0);
  });
});

describe("spec wording (act-as)", () => {
  it("the 202 schemas say an act-as confirmation goes to the caller, naming the owner", async () => {
    const { AwaitingConfirmationResponse } = await import("../../src/confirm/defer");
    const { planConfirmResponses } = await import("../../src/planning/commit-confirm");
    expect(AwaitingConfirmationResponse.description).toMatch(/Optical-On-Behalf-Of.*goes to you/);
    const plan = planConfirmResponses[202].content["application/json"].schema;
    expect(plan.description).toMatch(/Optical-On-Behalf-Of.*goes to you/);
  });

  it("the 429 says the dedupe is per caller (fix list 3)", async () => {
    const { TOO_MANY_PENDING_ACTIONS_429 } = await import("../../src/confirm/defer");
    expect(TOO_MANY_PENDING_ACTIONS_429).toContain("identical to one you made that is still waiting");
  });
});
