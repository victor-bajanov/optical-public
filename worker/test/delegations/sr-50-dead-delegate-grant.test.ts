// SR-50 regression (security review 2026-11-10, PoC
// security-review/poc/SR-50-dead-delegate-grant-keeps-acting.poc.test.ts,
// assertions inverted). A delegate whose own upstream grant died (Google
// invalid_grant: revoked, password change, suspended) used to keep acting for
// the principal for ever: the act-as fast path never called the provider, the
// daily re-verify counted the token failure `failed` and left the row active,
// and transport kept choosing the dead older pair. Now:
//  (a) the rejected grant is wiped at once (identity-store getAccessToken);
//  (b) the fast path needs verified_at within 26 h, else a live verify;
//  (c) that live verify flips an active row whose access is gone;
//  (d) the daily pass loses a credential-unverifiable pair after 48 h.
// Harness: the REAL verifier (GoogleDelegationProvider via delegationProviderFor),
// an injected identity provider that throws the typed RefreshGrantRejectedError
// both real providers throw on invalid_grant, a stubbed fetch.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import {
  storeIdentityTokens, dropCachedAccessToken, hasRefreshCredential, accessCacheKey,
} from "../../src/auth/identity-store";
import {
  __setIdentityProviderForTests, RefreshGrantRejectedError, type IdentityProvider,
} from "../../src/auth/identity-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { __setListingMailProbeForTests } from "../../src/handlers/delegations";
import { upsertUser, setHomeTz } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { runDelegationMaintenance } from "../../src/cron/delegation-maintenance";
import { resolveCredentialRoute } from "../../src/auth/credential-route";
import { defaultNotificationProvider } from "../../src/index-providers";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import type { DelegationNotice } from "../../src/delegations/notices";
import type { Env } from "../../src/env";
import { VERIFIED_MAX_AGE_MS, UNVERIFIED_GRACE_MS, verifiedWithin } from "../../src/delegations/verified-recently";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const G_BASE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send";
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const H = "Optical-On-Behalf-Of";
const P = "exec@org.test";
const D2 = "asst2@org.test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date("2026-11-03T04:00:00.000Z");
const INVALID_GRANT = 'google refresh failed: {\n  "error": "invalid_grant",\n  "error_description": "Token has been expired or revoked."\n}';

let d: SeededUser;
let D: string;
let dead = new Set<string>();
let transient = new Set<string>();
let fetched: string[] = [];
let bearers: Array<{ url: string; auth: string | null }> = [];
let calendarListStatus = 200;
let lines: string[] = [];
const notices: DelegationNotice[] = [];

const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  // The principal's own identity (userinfo) through their own token.
  fetchIdentity: async (at: string) => {
    const m = /^at\(r-(.+)\)$/.exec(at);
    if (!m) throw new Error("unexpected token");
    return { email: m[1]!, providerSubject: `sub-${m[1]}` };
  },
  // What GoogleIdentityProvider.refreshAccessToken throws on invalid_grant.
  refreshAccessToken: async (refresh: string) => {
    if (dead.has(refresh)) throw new RefreshGrantRejectedError("invalid_grant", INVALID_GRANT);
    if (transient.has(refresh)) throw new Error("google refresh failed: 503");
    return { accessToken: `at(${refresh})`, expiresIn: 3600 };
  },
  revokeGrant: async () => {},
};

async function seedGrant(subject: string, loginEmail?: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_DELEGATION },
    "google", `sub-${subject}`, loginEmail);
  await dropCachedAccessToken(env, subject);
}

const setVerifiedAt = (owner: string, delegate: string, at: Date) =>
  env.DB.prepare("UPDATE delegations SET verified_at = ? WHERE owner_subject = ? AND delegate_subject = ?")
    .bind(at.toISOString(), owner, delegate).run();

function call(path: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return app.request(path, {
    method: opts.method ?? "GET",
    headers: { ...d.headers, ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }, ON);
}

const notify = async (_e: Env, n: DelegationNotice) => { notices.push(n); };
const maintenanceDeps = { discovery: { notify }, reprobeMailRoute: async () => {} };

const homeTz = async (s: string) =>
  (await env.DB.prepare("SELECT home_tz FROM users WHERE subject = ?").bind(s).first<{ home_tz: string }>())?.home_tz;
const auditActions = async () =>
  (await env.DB.prepare("SELECT action, subject, actor, table_name FROM audit_log ORDER BY created_at").all()).results;
const throttleKey = async (address: string, actor: string) =>
  "act_as_verify:" + await hashToken(`act-as-verify:${address}\n${actor}`, hashingKey(env));

beforeEach(async () => {
  [d] = await seedUsers(1) as [SeededUser];
  D = d.subject;
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log", "outbound_mail_counts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  dead = new Set();
  transient = new Set();
  fetched = [];
  bearers = [];
  calendarListStatus = 200;
  notices.length = 0;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The real verifier (delegationProviderFor); only the notices are captured.
  __setDiscoveryDepsForTests({ notify });
  __setIdentityProviderForTests(idp);
  __setListingMailProbeForTests(async () => null as never);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    fetched.push(url);
    bearers.push({ url, auth: new Headers(init?.headers).get("authorization") });
    if (url.includes("/calendar/v3/users/me/calendarList")) {
      return calendarListStatus === 200
        ? new Response(JSON.stringify({ id: P, accessRole: "writer", timeZone: "Asia/Tokyo" }), { status: 200 })
        : new Response(JSON.stringify({ error: { code: 404, message: "Not Found" } }), { status: calendarListStatus });
    }
    return new Response(JSON.stringify({ id: "m" }), { status: 200 });
  }));

  await seedGrant(D);
  await setHomeTz(env.DB, D, "Europe/London");
  // P has signed in: their own grant is the transport, so D's token is never
  // used to reach P's calendar or mailbox.
  await seedGrant(P, P);
  await setHomeTz(env.DB, P, "Asia/Tokyo");
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
  // Last verified an hour before the first pass, so the 48 h grace is visible.
  await setVerifiedAt(P, D, new Date(T0.getTime() - HOUR));
});

afterEach(() => {
  __setDiscoveryDepsForTests(null);
  __setIdentityProviderForTests(null);
  __setListingMailProbeForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SR-50 a delegate with a dead upstream grant", () => {
  it("SR-50: a rejected grant is wiped at once, act-as is refused from then on, and the pair is lost after the 48 h grace", async () => {
    dead.add(`r-${D}`);
    calendarListStatus = 404;
    await env.GOOGLE_TOKEN_CACHE.put(await accessCacheKey(env, D), "stale", { expirationTtl: 3600 });

    const r0 = await runDelegationMaintenance(ON, T0, maintenanceDeps);
    expect(r0).toMatchObject({ checked: 1, failed: 0, lost: 0, skipped: 1 });
    expect(await hasRefreshCredential(env, D)).toBe(false);
    expect(await env.GOOGLE_TOKEN_CACHE.get(await accessCacheKey(env, D))).toBeNull();
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");

    // Act-as is closed from the first failed token use.
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "identity_credential_missing" });
    expect(await homeTz(P)).toBe("Asia/Tokyo");
    expect((await auditActions()).filter((a) => a.action === "acted_for")).toEqual([]);

    const r1 = await runDelegationMaintenance(ON, new Date(T0.getTime() + DAY), maintenanceDeps);
    expect(r1).toMatchObject({ checked: 0, skipped: 1, lost: 0 });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");

    const r2 = await runDelegationMaintenance(ON, new Date(T0.getTime() + 2 * DAY), maintenanceDeps);
    expect(r2).toMatchObject({ lost: 1, failed: 0 });
    const row = await getDelegation(env.DB, P, D);
    expect(row?.status).toBe("access_lost");
    expect(row?.lost_at).toBeTruthy();
    expect((await auditActions()).filter((a) => a.action === "act_as_access_lost"))
      .toEqual([{ action: "act_as_access_lost", subject: P, actor: D, table_name: "delegations" }]);
    expect(notices).toEqual([]);
    // The dead token never reached the provider.
    expect(fetched.filter((u) => u.includes("calendarList"))).toEqual([]);
    expect(lines.some((l) => l.includes('"delegation_maintenance_skip"') && l.includes('"credential_unverifiable"'))).toBe(true);
    expect(lines.some((l) => l.includes('"delegation_status"') && l.includes('"credential_unverifiable"'))).toBe(true);
  });

  it("control: a live grant with the calendar gone flips the row at the first pass", async () => {
    calendarListStatus = 404;
    const r = await runDelegationMaintenance(ON, T0, maintenanceDeps);
    expect(r).toMatchObject({ checked: 1, failed: 0, lost: 1 });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(fetched.some((u) => u.includes(`calendarList/${encodeURIComponent(P)}`))).toBe(true);

    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "access_lost" });
  });

  it("SR-50: once the dead grant is wiped, transport moves to the healthy newer delegate", async () => {
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(P).run();
    await seedGrant(D2);
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" },
      new Date(T0.getTime() + HOUR));
    dead.add(`r-${D}`);

    const r = await runDelegationMaintenance(ON, T0, maintenanceDeps);
    expect(r).toMatchObject({ checked: 2, failed: 0, lost: 0, refreshed: 1, skipped: 1 });

    expect(await resolveCredentialRoute(ON, P)).toMatchObject({ kind: "delegated", credentialSubject: D2 });
    const notifier = await defaultNotificationProvider(ON, P);
    await notifier.sendPollEmail({ to: P, subject: "s", text: "t", html: "<p>t</p>" });
    const gmail = bearers.filter((b) => b.url.includes("gmail"));
    expect(gmail.length).toBeGreaterThan(0);
    expect(gmail.every((b) => b.auth === `Bearer at(r-${D2})`)).toBe(true);
  });

  it("SR-50: a row older than 26 h is re-verified live; the live answer decides", async () => {
    // Not writable any more: 403 access_lost, the row flips, both sides told.
    await setVerifiedAt(P, D, new Date(Date.now() - 27 * HOUR));
    calendarListStatus = 404;
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "access_lost" });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(notices.map((n) => `${n.kind}:${n.to}`).sort()).toEqual(["access_lost:delegate", "access_lost:principal"]);
    expect((await auditActions()).filter((a) => a.action === "act_as_access_lost")).toHaveLength(1);
    expect(await homeTz(P)).toBe("Asia/Tokyo");
  });

  it("SR-50: a stale row whose live verify says writable is served and re-stamped", async () => {
    await setVerifiedAt(P, D, new Date(Date.now() - 27 * HOUR));
    const before = Date.now();
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(200);
    expect(fetched.some((u) => u.includes(`calendarList/${encodeURIComponent(P)}`))).toBe(true);
    const row = await getDelegation(env.DB, P, D);
    expect(row?.status).toBe("active");
    expect(Date.parse(row!.verified_at!)).toBeGreaterThanOrEqual(before - 1000);
    expect(await homeTz(P)).toBe("Europe/Paris");
  });

  // Final review fix 2: a refresh that fails for a reason that says nothing
  // about access (the IdP's 5xx) during that live verify is the documented
  // 503 act_as_verify_failed (retry), not a 500, and changes nothing.
  it("SR-50: a stale row whose live verify hits a transient refresh failure is 503 act_as_verify_failed; the row stays active", async () => {
    await setVerifiedAt(P, D, new Date(Date.now() - 27 * HOUR));
    transient.add(`r-${D}`);
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "act_as_verify_failed" });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(await hasRefreshCredential(env, D)).toBe(true);
    expect(notices).toEqual([]);
    expect(fetched.filter((u) => u.includes("calendarList"))).toEqual([]);
    expect(await homeTz(P)).toBe("Asia/Tokyo");
  });

  it("a fresh row stays on the fast path: no provider call", async () => {
    await setVerifiedAt(P, D, new Date(Date.now() - 25 * HOUR));
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(200);
    expect(fetched).toEqual([]);
  });

  it("a stale active row inside the 60 s throttle is served, bounded", async () => {
    await setVerifiedAt(P, D, new Date(Date.now() - 27 * HOUR));
    calendarListStatus = 404;
    await env.GOOGLE_TOKEN_CACHE.put(await throttleKey(P, D), new Date(Date.now() - 30_000).toISOString(), { expirationTtl: 60 });
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(200);
    expect(fetched).toEqual([]);
    expect(lines).toContainEqual(JSON.stringify({ msg: "verify_access_throttled", has_row: true, served: true }));
  });

  it("a transient refresh failure is not a rejection: nothing is wiped or lost", async () => {
    transient.add(`r-${D}`);
    for (let day = 0; day < 3; day++) {
      const r = await runDelegationMaintenance(ON, new Date(T0.getTime() + day * DAY), maintenanceDeps);
      // Skipped, not failed (final review fix 2): the verifier reports a
      // token failure that says nothing about access as DelegationVerifyError,
      // which the pass skips like a provider 5xx, instead of an untyped throw
      // it counted `failed`. Either way the row is left alone.
      expect(r, `day ${day}`).toMatchObject({ checked: 1, failed: 0, skipped: 1, lost: 0 });
    }
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(await hasRefreshCredential(env, D)).toBe(true);
  });
});

describe("verifiedWithin", () => {
  const now = new Date("2026-11-10T00:00:00.000Z");
  it("is true strictly inside the window, false at or past it, false for NULL or garbage", () => {
    expect(verifiedWithin(new Date(now.getTime() - VERIFIED_MAX_AGE_MS + 1).toISOString(), now, VERIFIED_MAX_AGE_MS)).toBe(true);
    expect(verifiedWithin(new Date(now.getTime() - VERIFIED_MAX_AGE_MS).toISOString(), now, VERIFIED_MAX_AGE_MS)).toBe(false);
    expect(verifiedWithin(null, now, UNVERIFIED_GRACE_MS)).toBe(false);
    expect(verifiedWithin("not a date", now, UNVERIFIED_GRACE_MS)).toBe(false);
    expect(VERIFIED_MAX_AGE_MS).toBe(26 * HOUR);
    expect(UNVERIFIED_GRACE_MS).toBe(48 * HOUR);
  });
});
