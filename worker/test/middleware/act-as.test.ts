// Delegated access, the act-as request layer (plan
// internal design notes §4.4, card T4 tests 1-6, decisions
// 21, 25, 29, 32): requireSubject resolves the OWNER every /v1 handler works
// on from the bearer's actor and the optional Optical-On-Behalf-Of header.
//  - absent or naming the actor (subject or current sign-in address) -> own;
//  - absent while the actor has any delegation row (flag on) -> 400
//    owner_required listing who they may name (decision 25);
//  - naming another, flag off -> 403 feature_disabled before any delegations
//    lookup;
//  - an active row -> owner = principal, actor = delegate, Optical-Acting-For
//    response header, principal's last_seen bumped, a write audited acted_for;
//  - no row -> discoverPair (live verify, throttled); access_lost ->
//    act_as_unavailable; either party inactive or delisted -> member_inactive;
//  - a renamed principal's OLD address -> refused even with an active row.
// whoami, listActAs, deleteAccount and getCalendarAccessToken describe or act
// on the caller only (exempt from owner_required; a header naming anyone else
// is refused).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens, hasRefreshCredential } from "../../src/auth/identity-store";
import { RefreshGrantRejectedError } from "../../src/auth/identity-provider";
import { VERIFIED_MAX_AGE_MS } from "../../src/delegations/verified-recently";
import { upsertUser, setHomeTz } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, setStatus, getDelegation } from "../../src/db/delegations";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { DelegationVerifier, VerifyOutcome } from "../../src/delegations/verify-access";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const G_BASE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send";
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
const H = "Optical-On-Behalf-Of";

const P = "exec@org.test";
const X = "exec.new@org.test";
let d: SeededUser;
let D: string;
let verifyCalls: string[] = [];
let outcome: (address: string) => VerifyOutcome | Promise<VerifyOutcome> = () => ({ kind: "not_found" });

const verifier: DelegationVerifier = {
  async list() { return []; },
  async verify(address) {
    verifyCalls.push(address);
    return outcome(address);
  },
};

async function seedGrant(subject: string, opts: { provider?: ProviderName; scope?: string; loginEmail?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? G_DELEGATION },
    opts.provider ?? "google", `sub-${subject}`, opts.loginEmail,
  );
}

// Verified now: the fast path serves a row only while verified_at is recent
// (SR-50, VERIFIED_MAX_AGE_MS).
async function seedRow(owner: string, target = owner, verifiedAt = new Date()) {
  await upsertDiscovered(env.DB, { owner, delegate: D, provider: "google", calendarTarget: target, accessRole: "writer" },
    verifiedAt);
}

function call(path: string, opts: { e?: Env; method?: string; headers?: Record<string, string>; body?: unknown; user?: SeededUser } = {}) {
  const u = opts.user ?? d;
  return app.request(path, {
    method: opts.method ?? "GET",
    headers: { ...u.headers, ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }, opts.e ?? ON);
}

async function audit(action = "acted_for") {
  const rs = await env.DB.prepare("SELECT subject, actor, action, table_name, source FROM audit_log WHERE action = ? ORDER BY created_at")
    .bind(action).all();
  return rs.results;
}

async function lastSeen(subject: string) {
  return (await env.DB.prepare("SELECT last_seen FROM users WHERE subject = ?").bind(subject).first<{ last_seen: string | null }>())?.last_seen ?? null;
}

beforeEach(async () => {
  [d] = await seedUsers(1) as [SeededUser];
  D = d.subject;
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  verifyCalls = [];
  outcome = () => ({ kind: "not_found" });
  __setDiscoveryDepsForTests({
    verifierFor: () => verifier,
    notify: async () => {},
    onPrincipalBootstrapped: async () => {},
    principalIdentity: async (_e, subject) => {
      const r = await env.DB.prepare("SELECT login_email, provider_subject FROM identity_tokens WHERE account_email = ?")
        .bind(subject).first<{ login_email: string | null; provider_subject: string | null }>();
      return r ? { email: r.login_email ?? subject, providerSubject: r.provider_subject ?? "" } : null;
    },
  });
  await seedGrant(D);
  await setHomeTz(env.DB, D, "Europe/London");
  await upsertUser(env.DB, P);
  await setHomeTz(env.DB, P, "Asia/Tokyo");
});
afterEach(() => __setDiscoveryDepsForTests(null));

describe("test 1: own calendar", () => {
  it("no header, no delegation row: owner = actor, no audit", async () => {
    const res = await call("/timezone");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "Europe/London" });
    expect(res.headers.get("Optical-Acting-For")).toBeNull();
  });

  it("a header naming the actor (any case, padded, or their current sign-in address) is own, flag on or off, never audited", async () => {
    await seedGrant(D, { loginEmail: "asst.new@org" });
    for (const e of [ON, OFF]) {
      for (const h of [` ${D.toUpperCase()} `, "Asst.New@org"]) {
        const res = await call("/timezone", { e, method: "PATCH", headers: { [H]: h }, body: { tz: "Europe/Paris" } });
        expect(res.status, `${e.DELEGATION_ENABLED} ${h}`).toBe(200);
        expect(await res.json()).toMatchObject({ tz: "Europe/Paris" });
      }
    }
    expect(await audit()).toEqual([]);
  });
});

describe("test 1b: the header is compulsory for a delegate (decision 25)", () => {
  for (const status of ["active", "access_lost"] as const) {
    it(`no header, the actor has a ${status} row: 400 owner_required listing the actor and every ACTIVE owner`, async () => {
      await seedRow(P);
      await upsertUser(env.DB, "boss@org.test");
      await seedGrant("boss@org.test", { loginEmail: "boss.now@org.test" });
      await seedRow("boss@org.test", "boss.now@org.test");
      if (status === "access_lost") await setStatus(env.DB, P, D, "active", "access_lost");
      const res = await call("/timezone");
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string; can_act_for: string[] };
      expect(body.error).toBe("owner_required");
      expect(body.can_act_for).toEqual(status === "active" ? [D, "boss.now@org.test", P] : [D, "boss.now@org.test"]);
    });
  }

  it("whoami, listActAs, deleteAccount and getCalendarAccessToken are exempt", async () => {
    await seedRow(P);
    expect((await call("/whoami")).status).toBe(200);
    expect((await call("/act-as")).status).toBe(200);
    const del = await call("/account", {
      e: { ...ON, SELF_SERVE_DELETE_ENABLED: "true" } as Env, method: "DELETE", body: { confirm: "not-me@org" },
    });
    expect(await del.json()).toMatchObject({ error: "confirmation_mismatch" });
    const raw = await call("/calendar-access-token", { e: { ...ON, CALENDAR_RAW_TOKEN_ENABLED: "true" } as Env });
    expect(await raw.json()).toMatchObject({ error: "insufficient_scope" });
  });

  it("flag off: never compulsory, owner = actor", async () => {
    await seedRow(P);
    const res = await call("/timezone", { e: OFF });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "Europe/London" });
  });
});

describe("test 2: flag off", () => {
  it("a header naming another: 403 feature_disabled before any delegations lookup", async () => {
    await seedRow(P);
    const seen: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (prop === "prepare") return (sql: string) => { seen.push(sql); return target.prepare(sql); };
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    for (const flag of [undefined, "false", "TRUE"]) {
      const res = await call("/timezone", { e: { ...env, DELEGATION_ENABLED: flag, DB: db } as Env, headers: { [H]: P } });
      expect(res.status, String(flag)).toBe(403);
      expect(await res.json()).toEqual({ error: "feature_disabled" });
    }
    expect(seen.filter((s) => /delegations/i.test(s))).toEqual([]);
    expect(verifyCalls).toEqual([]);
  });
});

// Security fix 1 (the bootstrap-mints-membership POC): with no allow-list an
// active users row is membership, so a bootstrap for an address the delegate
// can write would mint a member. Flag on without a non-empty
// MEMBERSHIP_ALLOWLIST is the flag off: refused before any delegations lookup
// or provider call, and no users row appears for the named address.
describe("flag on without an allow-list", () => {
  it("a header naming a writable non-member: 403 feature_disabled, no verify, no users row", async () => {
    outcome = (a) => ({ kind: "writable", accessRole: "writer", calendarTarget: a, timeZone: null });
    const V = "second-account@attacker.example";
    for (const list of [undefined, ""]) {
      const res = await call("/tasks", { e: { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: list } as Env, headers: { [H]: V } });
      expect(res.status, String(list)).toBe(403);
      expect(await res.json()).toEqual({ error: "feature_disabled" });
      expect(res.headers.get("Optical-Acting-For")).toBeNull();
    }
    expect(verifyCalls).toEqual([]);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE subject = ?").bind(V).first()).toBeNull();
    expect(await getDelegation(env.DB, V, D)).toBeNull();
  });
});

describe("test 3: refusals", () => {
  it("unknown pair, not writable: 403 not_authorised_for_owner", async () => {
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("an access_lost row whose re-verify fails: 403 act_as_unavailable {status: access_lost}", async () => {
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost");
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "access_lost" });
  });

  it("an active row whose principal is deactivated: member_inactive, no provider call", async () => {
    await seedRow(P);
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(P).run();
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "member_inactive" });
    expect(verifyCalls).toEqual([]);
  });

  it("an active row whose principal is off the allow-list: member_inactive", async () => {
    await seedRow(P);
    const res = await call("/timezone", { e: { ...ON, MEMBERSHIP_ALLOWLIST: D } as Env, headers: { [H]: P } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "member_inactive" });
  });

  it("a delisted or deactivated actor: member_inactive, no provider call, even for an unknown pair", async () => {
    await seedRow(P);
    const delisted = await call("/timezone", { e: { ...ON, MEMBERSHIP_ALLOWLIST: P } as Env, headers: { [H]: P } });
    expect(delisted.status).toBe(403);
    expect(await delisted.json()).toEqual({ error: "act_as_unavailable", status: "member_inactive" });
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(D).run();
    for (const owner of [P, "nobody@org.test"]) {
      const res = await call("/timezone", { headers: { [H]: owner } });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "act_as_unavailable", status: "member_inactive" });
    }
    expect(verifyCalls).toEqual([]);
  });
});

describe("test 4: acting for an owner", () => {
  it("an active row: the request works on the owner's state, says so in Optical-Acting-For, and bumps the owner's last_seen; a GET is not audited", async () => {
    await seedRow(P);
    expect(await lastSeen(P)).toBeNull();
    const res = await call("/timezone", { headers: { [H]: ` ${P.toUpperCase()} ` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "Asia/Tokyo" });
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(await lastSeen(P)).not.toBeNull();
    expect(await audit()).toEqual([]);
    expect(verifyCalls).toEqual([]);
  });

  it("a write is audited acted_for (subject = owner, actor = delegate, table_name = operationId)", async () => {
    await seedRow(P);
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "America/New_York" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "America/New_York" });
    expect(await audit()).toEqual([{ subject: P, actor: D, action: "acted_for", table_name: "setTimezone", source: "api" }]);
  });

  it("the row's calendar_target is matched case-insensitively", async () => {
    await seedRow(P, "Exec@Org.Test");
    const res = await call("/timezone", { headers: { [H]: "EXEC@org.test" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "Asia/Tokyo" });
  });

  it("sub-app routes (tasks) act for the owner too", async () => {
    await seedRow(P);
    const res = await call("/tasks", { headers: { [H]: P } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
  });
});

// SR-50: the fast path needs a recent verification; an older row is verified
// live with the actor's own grant, and a grant the provider rejected answers
// 409 identity_credential_missing (it was wiped).
describe("SR-50: fast-path freshness", () => {
  const HOUR = 3_600_000;

  it("a row verified within 26 h is served with no verify; an older one is verified live", async () => {
    await seedRow(P, P, new Date(Date.now() - VERIFIED_MAX_AGE_MS + HOUR));
    expect((await call("/timezone", { headers: { [H]: P } })).status).toBe(200);
    expect(verifyCalls).toEqual([]);

    await env.DB.prepare("UPDATE delegations SET verified_at = ?").bind(new Date(Date.now() - VERIFIED_MAX_AGE_MS - HOUR).toISOString()).run();
    outcome = (a) => ({ kind: "writable", accessRole: "writer", calendarTarget: a, timeZone: null });
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(verifyCalls).toEqual([P]);
    expect(Date.parse((await getDelegation(env.DB, P, D))!.verified_at!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("a NULL verified_at counts as never verified: live verify", async () => {
    await seedRow(P);
    await env.DB.prepare("UPDATE delegations SET verified_at = NULL").run();
    outcome = (a) => ({ kind: "writable", accessRole: "writer", calendarTarget: a, timeZone: null });
    expect((await call("/timezone", { headers: { [H]: P } })).status).toBe(200);
    expect(verifyCalls).toEqual([P]);
  });

  it("a stale row whose live verify finds the actor's grant rejected: 409 identity_credential_missing, the throttle released", async () => {
    await seedRow(P, P, new Date(Date.now() - 2 * VERIFIED_MAX_AGE_MS));
    outcome = async () => {
      // What getAccessToken does on invalid_grant: wipe, then rethrow.
      await env.DB.prepare("UPDATE identity_tokens SET refresh_token_encrypted = X'' WHERE account_email = ?").bind(D).run();
      throw new RefreshGrantRejectedError("invalid_grant", "google refresh failed: invalid_grant");
    };
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "Europe/Paris" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "identity_credential_missing" });
    expect(await hasRefreshCredential(env, D)).toBe(false);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(await audit()).toEqual([]);
    expect((await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" })).keys).toEqual([]);
    // The next request is refused by readiness, with no verify.
    const again = await call("/timezone", { headers: { [H]: P } });
    expect(again.status).toBe(409);
    expect(verifyCalls).toEqual([P]);
  });
});

describe("test 5: ops that refuse act-as, and ops that accept it (decision 21)", () => {
  beforeEach(async () => { await seedRow(P); });

  it("deleteAccount and getCalendarAccessToken: 403 act_as_not_allowed even with an active row, never audited", async () => {
    const del = await call("/account", {
      e: { ...ON, SELF_SERVE_DELETE_ENABLED: "true" } as Env, method: "DELETE", headers: { [H]: P }, body: { confirm: P },
    });
    expect(del.status).toBe(403);
    expect(await del.json()).toEqual({ error: "act_as_not_allowed" });
    const raw = await call("/calendar-access-token", { e: { ...ON, CALENDAR_RAW_TOKEN_ENABLED: "true" } as Env, headers: { [H]: P } });
    expect(raw.status).toBe(403);
    expect(await raw.json()).toEqual({ error: "act_as_not_allowed" });
    expect(await audit()).toEqual([]);
    expect(verifyCalls).toEqual([]);
  });

  it("listActAs and whoami with a header naming another: 400 invalid_header", async () => {
    for (const path of ["/act-as", "/whoami"]) {
      const res = await call(path, { headers: { [H]: P } });
      expect(res.status, path).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_header" });
    }
  });

  it("feeds, the booking page and poll ops accept the header", async () => {
    const e = { ...ON, CALENDAR_FEED_ENABLED: "true", BOOKING_PAGE_ENABLED: "true", MEETING_POLL_ENABLED: "true" } as Env;
    for (const path of ["/calendar-feeds", "/booking-page", "/polls/00000000-0000-4000-8000-000000000000"]) {
      const res = await call(path, { e, headers: { [H]: P } });
      expect(res.headers.get("Optical-Acting-For"), path).toBe(P);
      expect([400, 403], path).not.toContain(res.status);
    }
  });
});

describe("test 5b: an unknown pair runs discovery once", () => {
  it("writable: the pair is bootstrapped and the request proceeds as the owner", async () => {
    outcome = (a) => ({ kind: "writable", accessRole: "writer", calendarTarget: a, timeZone: null });
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tz: "Asia/Tokyo" });
    expect(verifyCalls).toEqual([P]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active" });
    // Next request: answered from the row, no provider call.
    expect((await call("/timezone", { headers: { [H]: P } })).status).toBe(200);
    expect(verifyCalls).toEqual([P]);
  });

  it("not writable: not_authorised_for_owner, and a second miss within the throttle window makes no provider call", async () => {
    expect((await call("/timezone", { headers: { [H]: P } })).status).toBe(403);
    expect((await call("/timezone", { headers: { [H]: P } })).status).toBe(403);
    expect(verifyCalls).toEqual([P]);
  });
});

describe("test 5c: a renamed principal's OLD address is refused everywhere (decision 32)", () => {
  beforeEach(async () => {
    await seedGrant(P, { loginEmail: X });
  });

  it("renamed S whose credential an admin rebind wiped (no provider subject, no refresh token), active row on X: header X -> not_authorised_for_owner, no verify, no audit", async () => {
    await seedRow(P, X);
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = NULL, refresh_token_encrypted = '' WHERE account_email = ?").bind(P).run();
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: X }, body: { tz: "America/New_York" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_authorised_for_owner" });
    expect(verifyCalls).toEqual([]);
    expect(await audit()).toEqual([]);
  });

  it("an active row on the old address: not_authorised_for_owner, no audit, no provider call", async () => {
    await seedRow(P);
    const res = await call("/timezone", { method: "PATCH", headers: { [H]: P }, body: { tz: "America/New_York" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_authorised_for_owner" });
    expect(await audit()).toEqual([]);
    expect(verifyCalls).toEqual([]);
  });

  it("an active row already moved to X, named by the old address: refused", async () => {
    await seedRow(P, X);
    const res = await call("/timezone", { headers: { [H]: P } });
    expect(res.status).toBe(403);
    expect(verifyCalls).toEqual([]);
  });

  it("the current address X still acts (a row on X serves at once; a row on the old address moves to X)", async () => {
    await seedRow(P);
    outcome = (a) => ({ kind: "writable", accessRole: "writer", calendarTarget: a, timeZone: null });
    const moved = await call("/timezone", { headers: { [H]: X } });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ tz: "Asia/Tokyo" });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ calendar_target: X, status: "active" });
    expect(verifyCalls).toEqual([X]);
    const again = await call("/timezone", { headers: { [H]: X } });
    expect(again.status).toBe(200);
    expect(again.headers.get("Optical-Acting-For")).toBe(X);
    expect(verifyCalls).toEqual([X]);
  });
});

describe("a route gated twice in one request (/polls and /polls/*)", () => {
  it("POST /v1/polls under act-as is resolved and audited exactly once", async () => {
    await seedRow(P);
    const res = await call("/polls", {
      e: { ...ON, MEETING_POLL_ENABLED: "true" } as Env, method: "POST", headers: { [H]: P }, body: {},
    });
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(await audit()).toEqual([{ subject: P, actor: D, action: "acted_for", table_name: "createMeetingPoll", source: "api" }]);
  });
});

describe("test 6: acceptPlan's bearer branch honours the header", () => {
  it("acts for the owner (audited acceptPlan), and owner_required without it", async () => {
    await seedRow(P);
    const hash = "a".repeat(64);
    const res = await call(`/plans/${hash}/accept`, { method: "POST", headers: { [H]: P } });
    expect(res.headers.get("Optical-Acting-For")).toBe(P);
    expect(await audit()).toEqual([{ subject: P, actor: D, action: "acted_for", table_name: "acceptPlan", source: "api" }]);
    const bare = await call(`/plans/${hash}/accept`, { method: "POST" });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toMatchObject({ error: "owner_required" });
  });
});

describe("decision 25's lookup rides the bearer read (no extra round trip)", () => {
  function spyDb() {
    const seen: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (prop === "prepare") return (sql: string) => { seen.push(sql); return target.prepare(sql); };
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { seen, db };
  }

  it("flag on: the only delegations read of a header-less request is folded into the bearer's query", async () => {
    const { seen, db } = spyDb();
    const res = await call("/timezone", { e: { ...ON, DB: db } as Env });
    expect(res.status).toBe(200);
    const reads = seen.filter((s) => /delegations/i.test(s));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/oauth_tokens/);
  });

  it("flag off: no query names the delegations table (safe on a D1 without 0048)", async () => {
    const { seen, db } = spyDb();
    expect((await call("/timezone", { e: { ...OFF, DB: db } as Env })).status).toBe(200);
    expect(seen.filter((s) => /delegations/i.test(s))).toEqual([]);
  });
});
