// whoami under delegated access (plan internal design notes
// §4.4, card T4): it describes the caller, so it gains `act_as` (short form,
// same rows as listActAs, no provider refresh) where DELEGATION_ENABLED is on,
// and refuses a header naming anyone else (400 invalid_header). Flag off: the
// response is exactly today's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { buildOpenApiDocument } from "../../src/schema/openapi-document";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
let a: SeededUser;
let providerCalls = 0;

beforeEach(async () => {
  [a] = await seedUsers(1) as [SeededUser];
  for (const t of ["users", "identity_tokens", "delegations"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await upsertUser(env.DB, a.subject);
  providerCalls = 0;
  __setDiscoveryDepsForTests({
    verifierFor: () => ({
      provider: "google",
      async list() { providerCalls++; return []; },
      async verify() { providerCalls++; return { kind: "not_found" }; },
    }),
  });
});
afterEach(() => __setDiscoveryDepsForTests(null));

function whoami(e: Env, headers: Record<string, string> = {}) {
  return app.request("/whoami", { headers: { ...a.headers, ...headers } }, e);
}

describe("GET /v1/whoami act_as", () => {
  it("flag off: exactly today's body, no act_as", async () => {
    await upsertDiscovered(env.DB, { owner: "exec@org", delegate: a.subject, provider: "google", calendarTarget: "exec@org", accessRole: "writer" });
    const res = await whoami(env as Env);
    expect(res.status).toBe(200);
    expect(Object.keys(await res.json() as object).sort()).toEqual(["email", "home_tz", "provider"]);
  });

  it("flag on: both directions in short form, owners at their current address, and no provider call", async () => {
    await storeIdentityTokens(env, "exec@org", { refreshToken: "r", accessToken: "t", expiresIn: 3600, scope: "x" }, "google", "sub-e", "exec.now@org");
    await upsertDiscovered(env.DB, { owner: "exec@org", delegate: a.subject, provider: "google", calendarTarget: "exec.now@org", accessRole: "writer" });
    await upsertDiscovered(env.DB, { owner: "boss@org", delegate: a.subject, provider: "google", calendarTarget: "boss@org", accessRole: "writer" });
    await setStatus(env.DB, "boss@org", a.subject, "active", "access_lost");
    await upsertDiscovered(env.DB, { owner: a.subject, delegate: "pa@org", provider: "google", calendarTarget: a.subject, accessRole: "writer" });
    const res = await whoami(ON);
    expect(res.status).toBe(200);
    const body = await res.json() as { email: string; act_as: unknown };
    expect(body.email).toBe(a.subject);
    expect(body.act_as).toEqual({
      can_act_for: [{ owner: "boss@org", status: "access_lost" }, { owner: "exec.now@org", status: "active" }],
      acting_for_me: [{ actor: "pa@org", status: "active" }],
    });
    expect(providerCalls).toBe(0);
  });

  // Simplify W2 item 6: each direction is one joined read with the address
  // resolved in SQL (ownerNotificationEmail's rule, the anchored Microsoft
  // mailbox fallback for a never-signed-in owner included), not one read per
  // row.
  it("act_as is two reads however many rows, with ownerNotificationEmail's addresses", async () => {
    await storeIdentityTokens(env, "exec@org", { refreshToken: "r", accessToken: "t", expiresIn: 3600, scope: "x" }, "google", "sub-e", "exec.now@org");
    await upsertDiscovered(env.DB, { owner: "exec@org", delegate: a.subject, provider: "google", calendarTarget: "exec.now@org", accessRole: "writer" });
    await upsertDiscovered(env.DB, { owner: "boss@org", delegate: a.subject, provider: "google", calendarTarget: "boss@org", accessRole: "writer" });
    // A Microsoft owner who never signed in: addressed at the mailbox their
    // anchored row names, as ownerNotificationEmail does.
    await upsertDiscovered(env.DB, {
      owner: "ms-upn@org", delegate: a.subject, provider: "microsoft", calendarTarget: "ms.mailbox@org", accessRole: "write", principalAnchor: "t:o",
    });
    await upsertDiscovered(env.DB, { owner: a.subject, delegate: "pa@org", provider: "google", calendarTarget: a.subject, accessRole: "writer" });
    await storeIdentityTokens(env, "pa@org", { refreshToken: "r", accessToken: "t", expiresIn: 3600, scope: "x" }, "google", "sub-pa", "pa.now@org");
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const res = await whoami({ ...ON, DB: db } as Env);
    const body = await res.json() as { act_as: unknown };
    expect(body.act_as).toEqual({
      can_act_for: [
        { owner: "boss@org", status: "active" }, { owner: "exec.now@org", status: "active" }, { owner: "ms.mailbox@org", status: "active" },
      ],
      acting_for_me: [{ actor: "pa.now@org", status: "active" }],
    });
    // No per-row address read (ownerNotificationEmail's two statements).
    expect(sql.filter((q) => q === "SELECT login_email FROM identity_tokens WHERE account_email = ?")).toEqual([]);
    expect(sql.filter((q) => q.includes("SELECT calendar_target FROM delegations"))).toEqual([]);
    expect(sql.filter((q) => /FROM delegations d LEFT JOIN identity_tokens/.test(q))).toHaveLength(2);
  });

  it("a header naming another account: 400 invalid_header; the caller's own: 200", async () => {
    expect((await whoami(ON, { "Optical-On-Behalf-Of": "exec@org" })).status).toBe(400);
    expect((await whoami(env as Env, { "Optical-On-Behalf-Of": "exec@org" })).status).toBe(400);
    expect((await whoami(ON, { "Optical-On-Behalf-Of": a.subject.toUpperCase() })).status).toBe(200);
  });

  it("the spec documents act_as and the 400", () => {
    const op = (buildOpenApiDocument() as any).paths["/v1/whoami"].get;
    const schema = op.responses["200"].content["application/json"].schema;
    expect(schema.properties.act_as).toBeDefined();
    expect(schema.required).not.toContain("act_as");
    expect(op.responses["400"].description).toMatch(/invalid_header/);
  });
});
