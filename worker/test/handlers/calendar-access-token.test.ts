// Delegated access, invariant §4.12 2 (plan internal design notes
// §4.3): GET /v1/calendar-access-token hands out a raw provider credential, so
// it refuses act-as (an Optical-On-Behalf-Of naming anyone but the caller is
// 403 act_as_not_allowed) and serves only an `own` route: a principal whose
// transport is a delegate's grant gets 409 identity_credential_missing, as a
// principal with no credential does. A delegate's token is never handed to
// anyone but the delegate.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { v1 as app } from "../../src/v1";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org";
const D = "asst@org";
const RAW = "scheduler:read scheduler:write calendar:raw-token";
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");

const ON = { ...env, CALENDAR_RAW_TOKEN_ENABLED: "true", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST };
const FLAG_OFF = { ...env, CALENDAR_RAW_TOKEN_ENABLED: "true", DELEGATION_ENABLED: "false" };

const refreshed: string[] = [];
const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => {
    refreshed.push(refresh);
    return { accessToken: `at(${refresh})`, expiresIn: 3600 };
  },
  revokeGrant: async () => {},
};

async function seedBearer(token: string, subject: string) {
  const h = await hashToken(token, hashingKey(env));
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_clients (id,name,type,redirect_uris,allowed_scopes,created_at) VALUES ('c','t','pkce',NULL,'${RAW}','2026-01-01')`,
  ).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_tokens (hashed_token,client_id,scopes,expires_at,refresh_of,revoked_at,subject) VALUES (?,?,?,?,?,?,?)`,
  ).bind(h, "c", RAW, "2099-01-01T00:00:00Z", null, null, subject).run();
}

async function seedGrant(subject: string) {
  await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES });
  await dropCachedAccessToken(env, subject);
}

function get(e: Record<string, unknown>, token: string, headers: Record<string, string> = {}) {
  return app.request("/calendar-access-token", { headers: { Authorization: `Bearer ${token}`, ...headers } }, e);
}

beforeEach(async () => {
  for (const t of ["oauth_tokens", "oauth_clients", "users", "identity_tokens", "delegations", "calendar_sync"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await dropCachedAccessToken(env, P);
  await dropCachedAccessToken(env, D);
  await upsertUser(env.DB, P);
  await upsertUser(env.DB, D);
  refreshed.length = 0;
  __setIdentityProviderForTests(idp);
});

afterEach(() => __setIdentityProviderForTests(null));

describe("raw-token route refuses act-as", () => {
  it("Optical-On-Behalf-Of naming another subject -> 403 act_as_not_allowed, no token minted", async () => {
    await seedGrant(D);
    await seedGrant(P);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await seedBearer("tok-d", D);
    const res = await get(ON, "tok-d", { "Optical-On-Behalf-Of": P });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_not_allowed" });
    expect(refreshed).toEqual([]);
  });

  it("refused with the flag off too", async () => {
    await seedGrant(D);
    await seedBearer("tok-d", D);
    const res = await get(FLAG_OFF, "tok-d", { "Optical-On-Behalf-Of": "someone@org" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_not_allowed" });
    expect(refreshed).toEqual([]);
  });

  it("a header naming the caller (any case, padded) is a self request -> 200 with the caller's own token", async () => {
    await seedGrant(D);
    await seedBearer("tok-d", D);
    const res = await get(ON, "tok-d", { "Optical-On-Behalf-Of": "  ASST@org " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: `at(r-${D})` });
  });
});

describe("raw-token route serves only an own route", () => {
  it("a principal whose transport is delegated -> 409 identity_credential_missing; the delegate's token is never returned", async () => {
    await seedGrant(D);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await seedBearer("tok-p", P);
    const res = await get(ON, "tok-p");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "identity_credential_missing" });
    expect(refreshed).toEqual([]);
  });

  for (const [label, e] of [["flag on", ON], ["flag off", FLAG_OFF]] as const) {
    it(`${label}: no credential at all -> 409 identity_credential_missing`, async () => {
      await seedBearer("tok-p", P);
      const res = await get(e, "tok-p");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "identity_credential_missing" });
    });
  }

  it("own grant -> the principal's own token, even with an active delegate", async () => {
    await seedGrant(P);
    await seedGrant(D);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await seedBearer("tok-p", P);
    const res = await get(ON, "tok-p");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: `at(r-${P})` });
    expect(refreshed).toEqual([`r-${P}`]);
  });

  it("the delegate's own self request gets the delegate's own token", async () => {
    await seedGrant(D);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await seedBearer("tok-d", D);
    const res = await get(ON, "tok-d");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: `at(r-${D})` });
  });
});
