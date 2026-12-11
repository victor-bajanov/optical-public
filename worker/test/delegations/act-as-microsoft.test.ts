// Delegated access, the act-as fast path for Microsoft rows (card T12,
// carry-forward 3): a Microsoft principal often signs in under their UPN while
// their calendar lives at the mailbox address. A row anchored on the
// principal's own provider subject (principal_anchor = provider_subject) is
// served by its calendar_target (the mailbox) and by the principal's sign-in
// address alike, from the one D1 read, never treated as a rename. And a
// Microsoft delegate whose grant lacks the delegation scopes is refused
// reconsent_required.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { resolveActAs } from "../../src/delegations/act-as";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { DelegationVerifier } from "../../src/delegations/verify-access";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const TID = "tid-1";
const D = "asst@org.test";
const M = "bob@org.test";
const U = "bob.smith@org.test";
const A = `${TID}:oid-bob`;
const MS_BASE = "Calendars.ReadWrite Mail.Send";
const MS_DELEGATION = [MS_BASE, ...DELEGATION_SCOPES.microsoft].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;
const T0 = new Date("2026-11-02T00:00:00.000Z");

async function seedGrant(subject: string, providerSubject: string, opts: { loginEmail?: string; scope?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? MS_DELEGATION },
    "microsoft", providerSubject, opts.loginEmail);
}

let verifyCalls: string[] = [];
const verifier: DelegationVerifier = {
  async list() { return []; },
  async verify(address) { verifyCalls.push(address); return { kind: "not_found" }; },
};

/** Records every SQL statement prepared, to tell the fast path (one read)
 *  from discoverPair (its account resolution reads identity_tokens by
 *  login_email with LIMIT 2). */
function spyDb() {
  const seen: string[] = [];
  const db = new Proxy(env.DB, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop === "prepare") return (sql: string) => { seen.push(sql); return target.prepare(sql); };
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const reachedDiscovery = () => seen.some((s) => /login_email\)\) = \? AND account_email <> \? LIMIT 2/.test(s));
  return { db, reachedDiscovery };
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  verifyCalls = [];
  __setDiscoveryDepsForTests({ verifierFor: () => verifier });
  await seedGrant(D, `${TID}:oid-asst`);
  // Bob was bootstrapped as M by D, then signed in; the anchor bound the
  // sign-in to M and his sign-in address is the UPN.
  await seedGrant(M, A, { loginEmail: U });
  await upsertDiscovered(env.DB, { owner: M, delegate: D, provider: "microsoft", calendarTarget: M, accessRole: "write", principalAnchor: A }, T0);
});
afterEach(() => __setDiscoveryDepsForTests(null));

describe("site C: the act-as fast path serves an anchored Microsoft row (carry-forward 3)", () => {
  it("a header naming the mailbox (the row's calendar_target) is served from the one read, not as an old address", async () => {
    const { db, reachedDiscovery } = spyDb();
    expect(await resolveActAs({ ...ON, DB: db } as Env, D, M, T0)).toEqual({ ok: true, owner: M, accessRole: "write" });
    expect(reachedDiscovery()).toBe(false);
    expect(verifyCalls).toEqual([]);
  });

  it("a header naming the UPN (the principal's sign-in address) is served from the one read too", async () => {
    const { db, reachedDiscovery } = spyDb();
    expect(await resolveActAs({ ...ON, DB: db } as Env, D, U.toUpperCase(), T0)).toEqual({ ok: true, owner: M, accessRole: "write" });
    expect(reachedDiscovery()).toBe(false);
    expect(verifyCalls).toEqual([]);
  });

  it("control: a row anchored on another object is not served by the fast path, and the live verify decides", async () => {
    await env.DB.prepare("UPDATE delegations SET principal_anchor = ?").bind(`${TID}:oid-other`).run();
    const { db, reachedDiscovery } = spyDb();
    const out = await resolveActAs({ ...ON, DB: db } as Env, D, M, T0);
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect(reachedDiscovery()).toBe(true);
  });

  it("control: a UPN alias needs the anchor too (a row with no anchor is not reached through the sign-in address)", async () => {
    await env.DB.prepare("UPDATE delegations SET principal_anchor = NULL").run();
    const { db, reachedDiscovery } = spyDb();
    await resolveActAs({ ...ON, DB: db } as Env, D, U, T0);
    expect(reachedDiscovery()).toBe(true);
  });
});

describe("act-as under a Microsoft grant without the delegation scopes", () => {
  it("403 reconsent_required, with no provider call (re-signing in grants Calendars.ReadWrite.Shared and User.ReadBasic.All)", async () => {
    await seedGrant(D, `${TID}:oid-asst`, { scope: MS_BASE });
    expect(await resolveActAs(ON, D, M, T0)).toEqual({ ok: false, status: 403, body: { error: "reconsent_required" } });
    expect(await resolveActAs(ON, D, "carol@org.test", T0)).toEqual({ ok: false, status: 403, body: { error: "reconsent_required" } });
    expect(verifyCalls).toEqual([]);
  });
});

describe("fix 4: the fast path serves a row only while the owner's own grant agrees with it", () => {
  it("a row anchored on another object than the owner's Microsoft grant: refused, decided by discovery", async () => {
    await env.DB.prepare("UPDATE identity_tokens SET login_email = NULL WHERE account_email = ?").bind(M).run();
    await env.DB.prepare("UPDATE delegations SET principal_anchor = ?").bind("tid-2:oid-q").run();
    const { db, reachedDiscovery } = spyDb();
    expect(await resolveActAs({ ...ON, DB: db } as Env, D, M, T0)).toMatchObject({ ok: false, status: 403 });
    expect(reachedDiscovery()).toBe(true);
  });

  it("a Microsoft row whose owner now holds a Google grant: refused (409 provider_mismatch)", async () => {
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(M).run();
    await storeIdentityTokens(env, M,
      { refreshToken: "r-m", accessToken: "a-m", expiresIn: 3600, scope: "https://www.googleapis.com/auth/calendar.events" },
      "google", "g-sub-m");
    expect(await resolveActAs(ON, D, M, T0)).toEqual({ ok: false, status: 409, body: { error: "provider_mismatch" } });
  });
});

describe("code-review #2: the fast path honours the Microsoft kill switch and the actor's provider", () => {
  async function lastSeen(subject: string) {
    return (await env.DB.prepare("SELECT last_seen FROM users WHERE subject = ?").bind(subject).first<{ last_seen: string | null }>())?.last_seen ?? null;
  }

  it("MS_PROVIDER_ENABLED \"false\": an anchored Microsoft row is not served: 409 provider_unsupported, owner last_seen unchanged", async () => {
    const before = await lastSeen(M);
    const { db } = spyDb();
    expect(await resolveActAs({ ...ON, MS_PROVIDER_ENABLED: "false", DB: db } as Env, D, M, T0))
      .toEqual({ ok: false, status: 409, body: { error: "provider_unsupported" } });
    expect(await lastSeen(M)).toBe(before);
    expect(verifyCalls).toEqual([]);
  });

  it("an actor whose grant is on another provider than the row is not served from the one read", async () => {
    // A state the sign-in path never leaves (a provider switch deletes the
    // delegate's other-provider rows), forced here: the fast path must not
    // rely on that.
    await env.DB.prepare("UPDATE identity_tokens SET provider = 'google', scopes = ? WHERE account_email = ?")
      .bind(["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" "), D).run();
    const { db, reachedDiscovery } = spyDb();
    expect(await resolveActAs({ ...ON, DB: db } as Env, D, M, T0)).toMatchObject({ ok: false });
    expect(reachedDiscovery()).toBe(true);
  });
});

describe("code-review #6: a never-signed-in principal keyed on the UPN, named by the mailbox, is served from the one read", () => {
  // D bootstrapped Bob from a header naming the UPN (no mail on its domain):
  // owner U, calendar_target the mailbox M, anchored; Bob has no grant.
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM delegations").run();
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(M).run();
    await env.DB.prepare("DELETE FROM users WHERE subject = ?").bind(M).run();
    await upsertUser(env.DB, U);
    await upsertDiscovered(env.DB, { owner: U, delegate: D, provider: "microsoft", calendarTarget: M, accessRole: "write", principalAnchor: A }, T0);
  });

  it("the mailbox (the row's calendar_target) answers ok with no discovery", async () => {
    const { db, reachedDiscovery } = spyDb();
    expect(await resolveActAs({ ...ON, DB: db } as Env, D, M.toUpperCase(), T0)).toEqual({ ok: true, owner: U, accessRole: "write" });
    expect(reachedDiscovery()).toBe(false);
    expect(verifyCalls).toEqual([]);
  });

  it("control: the same row with no anchor goes to discovery", async () => {
    await env.DB.prepare("UPDATE delegations SET principal_anchor = NULL").run();
    const { db, reachedDiscovery } = spyDb();
    await resolveActAs({ ...ON, DB: db } as Env, D, M, T0);
    expect(reachedDiscovery()).toBe(true);
  });

  it("control: a Google row keyed on another subject than its calendar_target goes to discovery", async () => {
    await env.DB.prepare("UPDATE delegations SET provider = 'google', principal_anchor = NULL").run();
    await env.DB.prepare("UPDATE identity_tokens SET provider = 'google', scopes = ? WHERE account_email = ?")
      .bind(["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" "), D).run();
    const { db, reachedDiscovery } = spyDb();
    await resolveActAs({ ...ON, DB: db } as Env, D, M, T0);
    expect(reachedDiscovery()).toBe(true);
  });
});
