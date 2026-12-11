// Delegated access, Microsoft end to end (card T12; decisions 19, 27): a
// never-signed-in Microsoft principal named by a Microsoft delegate is
// verified through the real Graph verifier (GET /users/{p}, GET
// /users/{id}/calendar), bootstrapped with its directory anchor, and gets a
// push subscription on /users/{p}/events armed with the DELEGATE's
// credential (card T5's hook, default deps). Poll mode only when Graph
// refuses the subscription. A grant-holding Microsoft principal is confirmed
// by their own token (GET /me/calendar) before the pair is written, and the
// pair's role is settled from that principal's own sharing, read with their
// own token (GET /me/calendar/calendarPermissions, decision 37). Every
// Graph call is stubbed at fetch; the token fetched is always the right
// subject's (invariant 1).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { discoverPair, __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser, getUser } from "../../src/db/users";
import { getDelegation } from "../../src/db/delegations";
import { getCalendarSync } from "../../src/db/calendar-sync";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const TID = "tid-1";
const D = "asst@org.test";
const M = "bob@org.test";
const U = "bob.smith@org.test";
const MS_DELEGATION = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");
const ON = {
  ...env, OAUTH_ISSUER: "https://scheduler.test", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
  MS_PROVIDER_ENABLED: "true", MICROSOFT_OAUTH_CLIENT_ID: "client-x", MICROSOFT_OAUTH_CLIENT_SECRET: "secret-y",
} as Env;
const GRAPH = "https://graph.microsoft.com/v1.0";

interface Call { method: string; url: string; auth: string | null; body: unknown }

function graphStub(opts: {
  subscribe?: () => Response; meCalendar?: (auth: string | null) => Response;
  permissions?: (auth: string | null) => Response;
  user?: { id: string; mail: string | null; userPrincipalName: string };
} = {}) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET", url, auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const path = new URL(url).pathname;
    if (path === "/v1.0/users/bob%40org.test") return json(200, opts.user ?? { id: "oid-bob", mail: "Bob@Org.test", userPrincipalName: U });
    if (path === `/v1.0/users/${opts.user?.id ?? "oid-bob"}/calendar`) {
      return json(200, { canEdit: true, owner: { name: "Bob", address: "Bob@Org.test" } });
    }
    if (path === "/v1.0/me/calendar/calendarPermissions" && opts.permissions) return opts.permissions(call.auth);
    if (path === "/v1.0/me/calendar") return opts.meCalendar?.(call.auth) ?? json(404, {});
    if (path === "/v1.0/subscriptions" && call.method === "POST") {
      return opts.subscribe?.() ?? json(201, { id: "sub-1", expirationDateTime: new Date(Date.now() + 3 * 86400_000).toISOString() });
    }
    return json(500, { error: { code: "unexpected", message: url } });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

async function seedMs(subject: string, providerSubject: string, loginEmail?: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(ON, subject,
    { refreshToken: `r-${subject}`, accessToken: `access-${subject}`, expiresIn: 3600, scope: MS_DELEGATION },
    "microsoft", providerSubject, loginEmail);
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  // Only the notice is swapped out (mail is covered elsewhere): the
  // verifier, the identity read and the bootstrap hook are the real ones.
  __setDiscoveryDepsForTests({ notify: async () => {} });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  await seedMs(D, `${TID}:oid-asst`);
});
afterEach(() => {
  __setDiscoveryDepsForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a never-signed-in Microsoft principal, end to end", () => {
  it("is verified through the delegate's /users/{p} path, bootstrapped with its anchor, and subscribed with D's credential", async () => {
    const calls = graphStub();
    const out = await discoverPair(ON, D, M, new Date());
    expect(out).toMatchObject({ ok: true, outcome: "created" });

    expect(await getDelegation(env.DB, M, D)).toMatchObject({
      provider: "microsoft", calendar_target: M, status: "active", access_role: "write", principal_anchor: `${TID}:oid-bob`,
    });
    expect(await getUser(env.DB, M)).toMatchObject({ is_active: 1, done_color_id: "Optical Done" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM identity_tokens WHERE account_email = ?").bind(M).first())
      .toEqual({ n: 0 });

    // Every Graph call carried the DELEGATE's token; none used /me for Bob.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth === `Bearer access-${D}`)).toBe(true);
    const sub = calls.find((c) => c.url === `${GRAPH}/subscriptions`);
    expect(sub?.body).toMatchObject({
      // Fix 6: the delegated route addresses Bob's directory object by oid.
      resource: "/users/oid-bob/events",
      notificationUrl: "https://scheduler.test/v1/webhook/microsoft-calendar",
    });
    const row = await getCalendarSync(env.DB, M, "primary");
    expect(row).toMatchObject({
      channel_id: "sub-1", credential_subject: D, channel_callback_url: "https://scheduler.test/v1/webhook/microsoft-calendar",
    });
  });

  for (const status of [400, 403]) {
    it(`Graph refusing the subscription (${status}) leaves the principal in poll mode: no channel, the pair still active`, async () => {
      graphStub({
        subscribe: () => new Response(JSON.stringify({ error: { code: status === 403 ? "ErrorAccessDenied" : "ExtensionError" } }), { status }),
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      expect(await discoverPair(ON, D, M, new Date())).toMatchObject({ ok: true, outcome: "created" });
      expect(await getDelegation(env.DB, M, D)).toMatchObject({ status: "active" });
      expect((await getCalendarSync(env.DB, M, "primary"))?.channel_id ?? null).toBeNull();
      expect(info).toHaveBeenCalledWith("delegation_poll_fallback", { provider: "microsoft", reason: `http_${status}` });
    });
  }
});

describe("fix 1: an object whose mail is on another domain than its UPN", () => {
  it("never creates the subject M: the principal is keyed on the UPN", async () => {
    graphStub({ user: { id: "oid-q", mail: "Bob@Org.test", userPrincipalName: "q@tenant2.onmicrosoft.com" } });
    const out = await discoverPair(ON, D, M, new Date());
    expect(out).toMatchObject({ ok: true, row: { owner_subject: "q@tenant2.onmicrosoft.com", calendar_target: M } });
    expect(await getUser(env.DB, M)).toBeNull();
  });
});

describe("a grant-holding Microsoft principal is confirmed by their own token (default identity read)", () => {
  it("GET /me/calendar with the PRINCIPAL's token names the mailbox: the pair is written; no subscription is armed for them", async () => {
    await seedMs(M, `${TID}:oid-bob`, U);
    const calls = graphStub({
      meCalendar: (auth) => new Response(JSON.stringify({ owner: { address: auth === `Bearer access-${M}` ? "bob@org.test" : "x@org.test" } }), { status: 200 }),
    });
    expect(await discoverPair(ON, D, M, new Date())).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: M } });
    const me = calls.filter((c) => new URL(c.url).pathname === "/v1.0/me/calendar");
    expect(me.map((c) => c.auth)).toEqual([`Bearer access-${M}`]);
    expect(calls.some((c) => c.url.endsWith("/subscriptions"))).toBe(false);
  });

  it("their own sharing lists the delegate with private-event access: write_private, read with the PRINCIPAL's token", async () => {
    await seedMs(M, `${TID}:oid-bob`, U);
    const calls = graphStub({
      meCalendar: () => new Response(JSON.stringify({ owner: { address: "bob@org.test" } }), { status: 200 }),
      permissions: (auth) => new Response(JSON.stringify({
        value: [{ emailAddress: { address: "Asst@Org.test" }, role: auth === `Bearer access-${M}` ? "delegateWithPrivateEventAccess" : "read" }],
      }), { status: 200 }),
    });
    expect(await discoverPair(ON, D, M, new Date())).toMatchObject({ ok: true, outcome: "created" });
    expect(await getDelegation(env.DB, M, D)).toMatchObject({ access_role: "write_private" });
    const perms = calls.filter((c) => new URL(c.url).pathname === "/v1.0/me/calendar/calendarPermissions");
    expect(perms.map((c) => c.auth)).toEqual([`Bearer access-${M}`]);
  });

  it("their own sharing can't be read (5xx): the pair is written as write (fail closed)", async () => {
    await seedMs(M, `${TID}:oid-bob`, U);
    graphStub({
      meCalendar: () => new Response(JSON.stringify({ owner: { address: "bob@org.test" } }), { status: 200 }),
      permissions: () => new Response("{}", { status: 503 }),
    });
    expect(await discoverPair(ON, D, M, new Date())).toMatchObject({ ok: true, outcome: "created" });
    expect(await getDelegation(env.DB, M, D)).toMatchObject({ access_role: "write" });
  });

  it("their own token reaching another mailbox: refused, nothing written", async () => {
    await seedMs(M, `${TID}:oid-bob`, U);
    graphStub({ meCalendar: () => new Response(JSON.stringify({ owner: { address: "someone@org.test" } }), { status: 200 }) });
    expect(await discoverPair(ON, D, M, new Date())).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, M, D)).toBeNull();
  });

  it("their own token cannot read their calendar (403): unconfirmed, refused", async () => {
    await seedMs(M, `${TID}:oid-bob`, U);
    graphStub({ meCalendar: () => new Response("{}", { status: 403 }) });
    expect(await discoverPair(ON, D, M, new Date())).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
  });
});
