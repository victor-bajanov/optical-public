// Delegated access, the operational signal on API paths (plan
// internal design notes §4.3, §4.5): a provider call under
// a principal's DELEGATED route that throws CalendarAccessDeniedError answers
// 409 delegation_access_lost, but only after one live re-verify of the pair
// fails (the row then flips access_lost). The error alone never flips a row:
// a re-verify that still finds write access leaves the row and today's error
// response as they were. Mapped once for every /v1 route (a v1-wide
// middleware), never per handler; with the flag off nothing changes.
//
// Simplify W3: the pair re-verified is the one the route-aware factory
// stamped onto the error (the credential the failed call used), so a route
// that moved between the failure and the mapping still re-verifies the
// right delegate; an unstamped error (an own route) is never re-verified. A
// lost pair also releases the channel that delegate armed on the
// principal's calendar, as every other caller of handleDelegatedDenial does.
// The middleware and resolve (which catches its own errors) share one 409
// mapping, accessLostResponse.
/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { OpenAPIHono } from "@hono/zod-openapi";
import { v1 as app } from "../../src/v1";
import type { AppVariables } from "../../src/index-providers";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import { requireOwner } from "../../src/middleware/owner-gate";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { VerifyOutcome } from "../../src/delegations/verify-access";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const G_DELEGATION = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const P = "exec@org.test";

let thrown: unknown = new Error("unset");
// v1's routes (its v1-wide middleware included) copied into a test app, so
// nothing is added to the shared v1 router: a probe route standing in for any
// handler whose provider call fails, and real routes whose injected calendar
// provider is denied.
const denyingCalendar = new Proxy({} as CalendarProvider, {
  get(_t, prop) {
    if (prop === "then") return undefined;
    return async () => { throw thrown; };
  },
});
const outer = new OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>();
outer.use("*", async (c, next) => { c.set("calendarProvider", denyingCalendar); await next(); });
outer.route("/", app);
outer.get("/__probe/access-denied", async (c) => {
  const owner = await requireOwner(c as any);
  if (owner instanceof Response) return owner;
  throw thrown;
});

let d: SeededUser;
let verifyCalls = 0;
let outcome: VerifyOutcome = { kind: "not_found" };

beforeEach(async () => {
  [d] = await seedUsers(1) as [SeededUser];
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await upsertUser(env.DB, d.subject);
  await storeIdentityTokens(env, d.subject, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: G_DELEGATION }, "google", "sub-d");
  await upsertUser(env.DB, P);
  await upsertDiscovered(env.DB, { owner: P, delegate: d.subject, provider: "google", calendarTarget: P, accessRole: "writer" });
  thrown = new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: d.subject });
  verifyCalls = 0;
  outcome = { kind: "not_found" };
  __setDiscoveryDepsForTests({
    verifierFor: () => ({ provider: "google", async list() { return []; }, async verify() { verifyCalls++; return outcome; } }),
    notify: async () => {},
  });
});
afterEach(() => {
  __setDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

function probe(e: Env = ON) {
  return outer.request("/__probe/access-denied", { headers: { ...d.headers, "Optical-On-Behalf-Of": P } }, e);
}

describe("CalendarAccessDeniedError on an API request", () => {
  it("the delegate's re-verify fails: 409 delegation_access_lost and the row is access_lost", async () => {
    const res = await probe();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "delegation_access_lost" });
    expect(verifyCalls).toBe(1);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "access_lost" });
  });

  it("the re-verify still finds write access: nothing flips, today's error response", async () => {
    outcome = { kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null };
    const res = await probe();
    expect(res.status).toBe(500);
    expect(verifyCalls).toBe(1);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "active" });
  });

  it("any other error is untouched, with no re-verify", async () => {
    thrown = new Error("boom");
    const res = await probe();
    expect(res.status).toBe(500);
    expect(verifyCalls).toBe(0);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "active" });
  });

  it("an unstamped denial (not raised under a delegated route): no re-verify, untouched", async () => {
    thrown = new CalendarAccessDeniedError(403, "forbidden");
    const res = await probe();
    expect(res.status).toBe(500);
    expect(verifyCalls).toBe(0);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "active" });
  });

  it("the route moved after the failure (P now holds a grant): the stamped delegate is still the one re-verified", async () => {
    await storeIdentityTokens(env, P, { refreshToken: "rp", accessToken: "ap", expiresIn: 3600, scope: G_DELEGATION }, "google", "sub-p");
    const res = await probe();
    expect(res.status).toBe(409);
    expect(verifyCalls).toBe(1);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "access_lost" });
  });

  it("lost: the channel the delegate armed on P is stopped with its credential and forgotten", async () => {
    await env.DB.prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       VALUES (?, 'primary', 'chan', 'tok', '2099-01-01T00:00:00Z', 'res', 'https://cb', ?)`,
    ).bind(P, d.subject).run();
    const stops: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      stops.push(String(input instanceof Request ? input.url : input));
      return new Response(null, { status: 204 });
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await probe();
    expect(res.status).toBe(409);
    expect(stops.filter((u) => u.endsWith("/channels/stop"))).toHaveLength(1);
    expect(await env.DB.prepare("SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(P).first())
      .toEqual({ channel_id: null, credential_subject: null });
  });

  it("flag off: a stamped denial is today's response, nothing verified", async () => {
    const res = await outer.request("/__probe/access-denied", { headers: d.headers }, { ...env, DELEGATION_ENABLED: "false" } as Env);
    expect(res.status).toBe(500);
    expect(verifyCalls).toBe(0);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "active" });
  });

  it("a real route that would swallow the error (resolve) lets the mapping answer: 409 delegation_access_lost", async () => {
    const res = await outer.request("/resolve", {
      method: "POST",
      headers: { ...d.headers, "Optical-On-Behalf-Of": P },
      body: JSON.stringify({ window_start: "2026-11-09T00:00:00Z", window_end: "2026-11-14T00:00:00Z" }),
    }, ON);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "delegation_access_lost" });
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "access_lost" });
  });

  it("resolve whose re-verify still finds write access: today's JSON 500 internal_error, row stays active", async () => {
    outcome = { kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null };
    const res = await outer.request("/resolve", {
      method: "POST",
      headers: { ...d.headers, "Optical-On-Behalf-Of": P },
      body: JSON.stringify({ window_start: "2026-11-09T00:00:00Z", window_end: "2026-11-14T00:00:00Z" }),
    }, ON);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "internal_error" });
    expect(verifyCalls).toBe(1);
    expect(await getDelegation(env.DB, P, d.subject)).toMatchObject({ status: "active" });
  });
});

// One 409 mapping: the v1-wide middleware and resolve (which catches its own
// errors) both answer through accessLostResponse, so the body and status
// can't drift and no handler maps the error itself.
describe("the 409 delegation_access_lost mapping is shared", () => {
  const sources = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("only middleware/calendar-access-denied.ts builds the response; resolve uses its helper", () => {
    const builders = Object.entries(sources)
      .filter(([, src]) => /error:\s*"delegation_access_lost"/.test(src))
      .map(([path]) => path.replace("../../src/", ""));
    expect(builders).toEqual(["middleware/calendar-access-denied.ts"]);
    expect(sources["../../src/planning/resolve.ts"]).toMatch(/accessLostResponse\(/);
  });

  it("no caller re-resolves a route to handle a denial: the entry points are gone", () => {
    for (const [path, src] of Object.entries(sources)) {
      for (const gone of ["accessLostAfterDenial", "reverifyAfterAccessDenied", "reverifyDelegatedDenial", "reverifyRouteAfterDenial"]) {
        expect(src.includes(gone), `${path} names ${gone}`).toBe(false);
      }
    }
  });
});
