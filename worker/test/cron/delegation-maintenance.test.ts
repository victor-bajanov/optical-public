// Delegated access, card T8 test 4 (plan §4.5 "Daily re-verify", §4.8,
// decisions 12 and 32, scenario E): the daily maintenance pass inside the
// 04:00 fan-out re-verifies every delegation with the delegate's own token
// (never inserting the calendar back into their list), flips active ->
// access_lost on a reading that says the access is gone and access_lost ->
// active when it is back, re-probes the mail route of every live row, stops a
// channel a delegate whose access is gone had armed, and never deletes a row
// or offboards anyone (no automatic offboarding, decision 12).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runDelegationMaintenance } from "../../src/cron/delegation-maintenance";
import {
  DelegationVerifyError,
  type DelegationVerifier,
  type VerifyOutcome,
} from "../../src/delegations/verify-access";
import { upsertDiscovered, getDelegation, setStatus, type DelegationRow } from "../../src/db/delegations";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens, IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { RefreshGrantRejectedError } from "../../src/auth/identity-provider";
import { UNVERIFIED_GRACE_MS } from "../../src/delegations/verified-recently";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { DelegationNotice } from "../../src/delegations/notices";
import type { ReleaseViaCredential } from "../../src/delegations/channel-release";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const P = "exec@org.test";
const P2 = "boss@org.test";
const D = "asst@org.test";
const D2 = "asst2@org.test";
const T0 = new Date("2026-11-03T04:00:00.000Z");
const T1 = new Date("2026-11-04T04:00:00.000Z");
const HOUR = 3_600_000;
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const WRITABLE = (target: string): VerifyOutcome => ({ kind: "writable", calendarTarget: target, accessRole: "writer", timeZone: null });

type Outcome = VerifyOutcome | Error;
/** `privateAccess`: the principal's own sharing (decision 37), never the
 *  network; "denied" unless a test says otherwise. */
function harness(byTarget: Record<string, Outcome>, privateAccess: "granted" | "denied" = "denied") {
  const privateReads: Array<{ principal: string; addresses: readonly string[] }> = [];
  const calls: Array<{ delegate: string; address: string; insert: boolean }> = [];
  const anchors: Array<string | null | undefined> = [];
  const notices: DelegationNotice[] = [];
  const probed: Array<Pick<DelegationRow, "owner_subject" | "delegate_subject">> = [];
  const stops: Array<{ owner: string; credential: string }> = [];
  const viaCredential: ReleaseViaCredential = async (_e, owner, credential) => ({
    stopChannel: async () => { stops.push({ owner, credential }); },
  });
  const deps = {
    discovery: {
      verifierFor: (_e: Env, delegate: string): DelegationVerifier => ({
        async verify(address: string, { insert, expectAnchor }: { insert: boolean; expectAnchor?: string | null }) {
          calls.push({ delegate, address, insert });
          anchors.push(expectAnchor);
          const o = byTarget[address];
          if (!o) throw new Error(`unexpected verify ${address}`);
          if (o instanceof Error) throw o;
          return o;
        },
        async list() { throw new Error("the maintenance pass never lists"); },
      }),
      notify: async (_e: Env, n: DelegationNotice) => { notices.push(n); },
      principalPrivateAccess: async (_e: Env, principal: string, _p: string, addresses: readonly string[]) => {
        privateReads.push({ principal, addresses });
        return privateAccess;
      },
    },
    reprobeMailRoute: async (_e: Env, row: DelegationRow) => {
      probed.push({ owner_subject: row.owner_subject, delegate_subject: row.delegate_subject });
    },
    viaCredential,
  };
  return { deps, calls, notices, probed, stops, anchors, privateReads };
}

async function grant(subject: string, scope = G_SCOPES) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope }, "google", `sub-${subject}`);
}

/** Verified an hour before the first pass (T0), so SR-50's 48 h grace for a
 *  credential-unverifiable delegate runs from there. */
async function pair(owner: string, delegate = D, target = owner, verifiedAt = new Date(T0.getTime() - HOUR)) {
  await upsertUser(env.DB, owner);
  await upsertDiscovered(env.DB, { owner, delegate, provider: "google", calendarTarget: target, accessRole: "writer" }, verifiedAt);
}

async function channel(owner: string, credential: string) {
  await env.DB.prepare(
    `INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
     VALUES (?, 'primary', 'sync', ?, 'tok', '2099-01-01T00:00:00Z', 'res', 'https://cb', ?)`,
  ).bind(owner, `chan-${owner}`, credential).run();
}

const status = async (owner: string, delegate = D) => (await getDelegation(env.DB, owner, delegate))?.status;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;
const actions = async () =>
  (await env.DB.prepare("SELECT action FROM audit_log ORDER BY created_at, action").all<{ action: string }>()).results.map((r) => r.action);

let logSpy: ReturnType<typeof vi.spyOn>;
let infoSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  for (const t of ["delegations", "users", "identity_tokens", "audit_log", "calendar_sync"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await grant(D);
});
afterEach(() => vi.restoreAllMocks());

describe("runDelegationMaintenance", () => {
  it("a lost reading flips active -> access_lost (audit, both notices); a later writable reading flips it back", async () => {
    await pair(P);
    const lost = harness({ [P]: { kind: "not_found" } });
    const r1 = await runDelegationMaintenance(ON, T0, lost.deps);
    expect(lost.calls).toEqual([{ delegate: D, address: P, insert: false }]);
    expect(await status(P)).toBe("access_lost");
    expect(lost.notices.map((n) => `${n.kind}:${n.to}`).sort()).toEqual(["access_lost:delegate", "access_lost:principal"]);
    expect(r1).toMatchObject({ checked: 1, lost: 1, reactivated: 0, refreshed: 0 });

    const back = harness({ [P]: WRITABLE(P) });
    const r2 = await runDelegationMaintenance(ON, T1, back.deps);
    expect(back.calls).toEqual([{ delegate: D, address: P, insert: false }]);
    expect(await status(P)).toBe("active");
    expect(r2).toMatchObject({ checked: 1, lost: 0, reactivated: 1 });
    expect(await actions()).toEqual(["act_as_access_lost", "act_as_reactivated"]);
    // Coming back is not a new discovery: no notice.
    expect(back.notices).toEqual([]);
  });

  it("an active writable row is refreshed (verified_at stamped) and its mail route re-probed; a lost row is not probed", async () => {
    await pair(P);
    await pair(P2);
    const h = harness({ [P]: WRITABLE(P), [P2]: { kind: "not_writable", accessRole: "reader" } });
    const r = await runDelegationMaintenance(ON, T0, h.deps);
    expect(r).toMatchObject({ checked: 2, refreshed: 1, lost: 1 });
    expect((await getDelegation(env.DB, P, D))?.verified_at).toBe(T0.toISOString());
    expect(h.probed).toEqual([{ owner_subject: P, delegate_subject: D }]);
  });

  it("never deletes a row or offboards anyone, even when every reading says the access is gone", async () => {
    await pair(P);
    await pair(P2);
    await setStatus(env.DB, P2, D, "active", "access_lost");
    const h = harness({ [P]: { kind: "not_found" }, [P2]: { kind: "not_found" } });
    await runDelegationMaintenance(ON, T0, h.deps);
    expect(await count("delegations")).toBe(2);
    const users = await env.DB.prepare("SELECT subject, is_active FROM users ORDER BY subject").all();
    expect(users.results).toEqual([
      { subject: P, is_active: 1 }, { subject: D, is_active: 1 }, { subject: P2, is_active: 1 },
    ].sort((a, b) => a.subject.localeCompare(b.subject)));
    expect(await actions()).not.toContain("offboard");
  });

  it("scenario E: a delegate whose access is gone has the channel they armed stopped with their credential and cleared", async () => {
    await pair(P);
    await pair(P2, D2);
    await grant(D2);
    await channel(P, D);
    await channel(P2, D2);
    const h = harness({ [P]: { kind: "not_found" }, [P2]: WRITABLE(P2) });
    const r = await runDelegationMaintenance(ON, T0, h.deps);
    expect(h.stops).toEqual([{ owner: P, credential: D }]);
    const row = await env.DB.prepare("SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(P).first();
    expect(row).toEqual({ channel_id: null, credential_subject: null });
    expect((await env.DB.prepare("SELECT channel_id FROM calendar_sync WHERE owner_subject = ?").bind(P2).first())?.channel_id).toBe(`chan-${P2}`);
    expect(r).toMatchObject({ released: 1 });
  });

  it("a channel still armed by a pair that went access_lost elsewhere (an operational 403) is released too", async () => {
    await pair(P);
    await setStatus(env.DB, P, D, "active", "access_lost");
    await channel(P, D);
    const h = harness({ [P]: { kind: "not_found" } });
    await runDelegationMaintenance(ON, T0, h.deps);
    expect(h.stops).toEqual([{ owner: P, credential: D }]);
  });

  it("writable for a different calendar than the row's target: lost (target_mismatch)", async () => {
    await pair(P);
    const h = harness({ [P]: WRITABLE("someone-else@org.test") });
    await runDelegationMaintenance(ON, T0, h.deps);
    expect(await status(P)).toBe("access_lost");
    // Fix 1: not a lost share, so nobody is told it was.
    expect(h.notices).toEqual([]);
  });

  it("decision 32: an active row on a renamed principal's OLD address goes access_lost with no provider call; an access_lost one is never pulled back", async () => {
    // P now signs in as exec.new@; the rows still name the old address.
    await grant(P);
    await env.DB.prepare("UPDATE identity_tokens SET login_email = 'exec.new@org.test' WHERE account_email = ?").bind(P).run();
    await pair(P);
    await pair(P, D2);
    await grant(D2);
    await setStatus(env.DB, P, D2, "active", "access_lost");
    const h = harness({});
    const r = await runDelegationMaintenance(ON, T0, h.deps);
    expect(h.calls).toEqual([]);
    expect(await status(P, D)).toBe("access_lost");
    expect(await status(P, D2)).toBe("access_lost");
    expect(r).toMatchObject({ lost: 1, reactivated: 0 });
    expect(JSON.stringify(logSpy.mock.calls)).toContain("renamed_account");
    // Fix 1: a rename is not a lost share: no access-lost notices.
    expect(h.notices).toEqual([]);
  });

  it("a renamed principal's row on their CURRENT address is verified as usual", async () => {
    await grant(P);
    await env.DB.prepare("UPDATE identity_tokens SET login_email = 'exec.new@org.test' WHERE account_email = ?").bind(P).run();
    await pair(P, D, "exec.new@org.test");
    const h = harness({ "exec.new@org.test": WRITABLE("exec.new@org.test") });
    const r = await runDelegationMaintenance(ON, T0, h.deps);
    expect(h.calls).toEqual([{ delegate: D, address: "exec.new@org.test", insert: false }]);
    expect(r).toMatchObject({ refreshed: 1 });
  });

  // Phase B fix 2 (T12): the old-address rule is T12's anchor-aware
  // onOldAddress, and the verify carries the row's principal_anchor.
  it("a Microsoft principal bound by anchor at mailbox X, signing in as E, is not flipped; the verify expects the anchor", async () => {
    const MS = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
    const X = "exec@contoso.com";
    const E = "exec.signin@contoso.com";
    const A = "tid-1:oid-1";
    const MD = "ms-asst@contoso.com";
    await upsertUser(env.DB, MD);
    await storeIdentityTokens(env, MD, {
      refreshToken: "r", accessToken: "a", expiresIn: 3600,
      scope: ["Calendars.ReadWrite", ...DELEGATION_SCOPES.microsoft].join(" "),
    }, "microsoft", "tid-1:oid-asst");
    await upsertUser(env.DB, X);
    await storeIdentityTokens(env, X, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" }, "microsoft", A, E);
    await upsertDiscovered(env.DB, {
      owner: X, delegate: MD, provider: "microsoft", calendarTarget: X, accessRole: "write", principalAnchor: A,
    }, new Date("2026-11-01T00:00:00.000Z"));
    const h = harness({ [X]: { kind: "writable", calendarTarget: X, accessRole: "write", timeZone: null } });
    const r = await runDelegationMaintenance(MS, T0, h.deps);
    expect(h.calls).toEqual([{ delegate: MD, address: X, insert: false }]);
    expect(h.anchors).toEqual([A]);
    expect(await status(X, MD)).toBe("active");
    expect(r).toMatchObject({ refreshed: 1, lost: 0 });
  });

  // Decision 37, phase 2: the daily re-verify settles a Microsoft row's role
  // from the principal's own sharing, read with their own grant.
  describe("a Microsoft row's role, settled daily", () => {
    const MS = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
    const X = "exec@contoso.com";
    const MD = "ms-asst@contoso.com";
    const MS_SCOPES = ["Calendars.ReadWrite", ...DELEGATION_SCOPES.microsoft].join(" ");
    async function seed(principalSignedIn: boolean, role: "write" | "write_private") {
      await upsertUser(env.DB, MD);
      await storeIdentityTokens(env, MD, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: MS_SCOPES }, "microsoft", "tid-1:oid-asst");
      await upsertUser(env.DB, X);
      if (principalSignedIn) {
        await storeIdentityTokens(env, X, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: MS_SCOPES }, "microsoft", "tid-1:oid-x");
      }
      await upsertDiscovered(env.DB, {
        owner: X, delegate: MD, provider: "microsoft", calendarTarget: X, accessRole: role, principalAnchor: "tid-1:oid-x",
      }, new Date("2026-11-01T00:00:00.000Z"));
    }
    const writable: VerifyOutcome = { kind: "writable", calendarTarget: X, accessRole: "write", timeZone: null };

    it("the principal's own sharing grants private access: write -> write_private", async () => {
      await seed(true, "write");
      const h = harness({ [X]: writable }, "granted");
      expect(await runDelegationMaintenance(MS, T0, h.deps)).toMatchObject({ refreshed: 1 });
      expect(h.privateReads).toEqual([{ principal: X, addresses: [MD] }]);
      expect((await getDelegation(env.DB, X, MD))?.access_role).toBe("write_private");
    });

    it("a principal who never signed in: a stored write_private drops to write, with no private-access read", async () => {
      await seed(false, "write_private");
      // Even a delegate-side reading of write_private is not the principal's word.
      const h = harness({ [X]: { ...writable, accessRole: "write_private" } }, "granted");
      expect(await runDelegationMaintenance(MS, T0, h.deps)).toMatchObject({ refreshed: 1 });
      expect(h.privateReads).toEqual([]);
      expect((await getDelegation(env.DB, X, MD))?.access_role).toBe("write");
    });

    it("a Google row is stored as the delegate read it, with no private-access read", async () => {
      await pair(P);
      await grant(P);
      const h = harness({ [P]: { kind: "writable", calendarTarget: P, accessRole: "writerWithoutPrivateAccess", timeZone: null } }, "granted");
      await runDelegationMaintenance(ON, T0, h.deps);
      expect(h.privateReads).toEqual([]);
      expect((await getDelegation(env.DB, P, D))?.access_role).toBe("writerWithoutPrivateAccess");
    });
  });

  it("a verify that can't run leaves the row exactly as it was", async () => {
    await pair(P);
    const h = harness({ [P]: new DelegationVerifyError(503) });
    const r = await runDelegationMaintenance(ON, T0, h.deps);
    expect(await status(P)).toBe("active");
    expect(r).toMatchObject({ skipped: 1, lost: 0 });
  });

  // SR-50: a delegate who can't prove access (no credential, no delegation
  // scopes) is skipped inside the 48 h grace and lost past it, with the audit
  // row and no notices; a delisted delegate stays skipped (membership).
  describe("a delegate who can't run a verify (no credential, no delegation scopes, delisted)", () => {
    const N = "noscope@org.test";
    const L = "delisted@org.test";
    const E = { ...ON, MEMBERSHIP_ALLOWLIST: `${D},${D2},${N},${P},${P2},third@org.test` } as Env;
    beforeEach(async () => {
      await pair(P, D2); // D2 holds no grant
      await grant(N, "https://www.googleapis.com/auth/calendar.events");
      await pair(P2, N);
      await grant(L);
      await pair("third@org.test", L);
    });

    it("inside the grace: skipped with no provider call", async () => {
      const h = harness({});
      const r = await runDelegationMaintenance(E, T0, h.deps);
      expect(h.calls).toEqual([]);
      expect(r).toMatchObject({ checked: 0, skipped: 3, lost: 0 });
      expect(await count("delegations")).toBe(3);
      expect([await status(P, D2), await status(P2, N), await status("third@org.test", L)]).toEqual(["active", "active", "active"]);
    });

    it("past the grace: no credential and no scopes go access_lost (audited, no notices, channel released); delisted stays skipped", async () => {
      await channel(P, D2);
      const h = harness({});
      const at = new Date(T0.getTime() - HOUR + UNVERIFIED_GRACE_MS + 1000);
      const r = await runDelegationMaintenance(E, at, h.deps);
      expect(h.calls).toEqual([]);
      expect(r).toMatchObject({ checked: 0, lost: 2, skipped: 1, failed: 0, released: 1 });
      expect([await status(P, D2), await status(P2, N), await status("third@org.test", L)]).toEqual(["access_lost", "access_lost", "active"]);
      expect(await actions()).toEqual(["act_as_access_lost", "act_as_access_lost"]);
      expect(h.notices).toEqual([]);
      expect(h.stops).toEqual([{ owner: P, credential: D2 }]);
      expect((await env.DB.prepare("SELECT credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(P).first())?.credential_subject).toBeNull();
      expect(await count("delegations")).toBe(3);
    });
  });

  it("SR-50: a verify that finds the delegate's grant rejected (wiped) skips inside the grace, loses the row past it; IdentityCredentialMissingError the same", async () => {
    await pair(P);
    await pair(P2);
    const dead = harness({
      [P]: new RefreshGrantRejectedError("invalid_grant", "google refresh failed: invalid_grant"),
      [P2]: new IdentityCredentialMissingError(),
    });
    expect(await runDelegationMaintenance(ON, T0, dead.deps)).toMatchObject({ checked: 2, skipped: 2, lost: 0, failed: 0 });
    expect([await status(P), await status(P2)]).toEqual(["active", "active"]);
    const past = new Date(T0.getTime() - HOUR + UNVERIFIED_GRACE_MS + 1000);
    expect(await runDelegationMaintenance(ON, past, dead.deps)).toMatchObject({ checked: 2, lost: 2, failed: 0 });
    expect([await status(P), await status(P2)]).toEqual(["access_lost", "access_lost"]);
    expect(dead.notices).toEqual([]);
  });

  it("SR-50: a plain (transient) error from the verify stays failed, the row untouched, even past the grace", async () => {
    await pair(P);
    const h = harness({ [P]: new Error("google refresh failed: 503") });
    const past = new Date(T0.getTime() + 3 * UNVERIFIED_GRACE_MS);
    expect(await runDelegationMaintenance(ON, past, h.deps)).toMatchObject({ checked: 1, failed: 1, lost: 0 });
    expect(await status(P)).toBe("active");
  });

  it("with DELEGATION_ENABLED off nothing is read or verified", async () => {
    await pair(P);
    const h = harness({ [P]: { kind: "not_found" } });
    const r = await runDelegationMaintenance(env as Env, T0, h.deps);
    expect(h.calls).toEqual([]);
    expect(r).toMatchObject({ checked: 0 });
    expect(await status(P)).toBe("active");
  });

  it("logs one summary line with counts and no address", async () => {
    await pair(P);
    const h = harness({ [P]: WRITABLE(P) });
    await runDelegationMaintenance(ON, T0, h.deps);
    const lines = JSON.stringify(infoSpy.mock.calls);
    expect(lines).toContain("delegation_maintenance");
    expect(lines).not.toContain("@org.test");
  });
});

// Card T7 phase B: the default re-probe is the real mail-route probe
// (delegations/mail-route-probe.ts): a refreshed Google row's send-as aliases
// are read with the delegate's token and the stored route updated.
describe("runDelegationMaintenance: the default mail-route re-probe", () => {
  it("with no reprobe seam, a refreshed row is probed for real (sendAs.list) and its mail_route stamped", async () => {
    const { __setIdentityProviderForTests } = await import("../../src/auth/identity-provider");
    __setIdentityProviderForTests({
      scopes: [], authorizeUrl: () => "",
      exchangeCode: async () => { throw new Error("unused"); },
      fetchIdentity: async () => { throw new Error("unused"); },
      refreshAccessToken: async (r: string) => ({ accessToken: `at(${r})`, expiresIn: 3600 }),
      revokeGrant: async () => {},
    });
    const fetches: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      fetches.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
      return new Response(JSON.stringify({ sendAs: [{ sendAsEmail: P, verificationStatus: "accepted" }] }), { status: 200 });
    }));
    try {
      const { dropCachedAccessToken } = await import("../../src/auth/identity-store");
      await dropCachedAccessToken(ON, D);
      await pair(P);
      const { deps } = harness({ [P]: WRITABLE(P) });
      const { reprobeMailRoute: _seam, ...withoutSeam } = deps;
      await runDelegationMaintenance(ON, T0, withoutSeam);
      expect(fetches).toEqual([`https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs Bearer at(r-${D})`]);
      expect((await getDelegation(env.DB, P, D))?.mail_route).toBe("principal");
    } finally {
      __setIdentityProviderForTests(null);
      vi.unstubAllGlobals();
    }
  });
});

// Code-review #5: a Microsoft probe is a real sendMail (self-addressed to the
// principal's mailbox). Once a row is on 'principal' the daily pass does not
// send it again; only an unset route (or 'delegate', which may have gained
// Send-on-Behalf since) is probed.
describe("runDelegationMaintenance: the default re-probe of a Microsoft row", () => {
  const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
  const MS_SCOPES = ["Calendars.ReadWrite", "Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");

  async function run(route: "principal" | "delegate" | null): Promise<string[]> {
    const { __setIdentityProviderForTests } = await import("../../src/auth/identity-provider");
    __setIdentityProviderForTests({
      scopes: [], authorizeUrl: () => "",
      exchangeCode: async () => { throw new Error("unused"); },
      fetchIdentity: async () => { throw new Error("unused"); },
      refreshAccessToken: async (r: string) => ({ accessToken: `at(${r})`, expiresIn: 3600 }),
      revokeGrant: async () => {},
    });
    const sends: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/me/sendMail")) sends.push(`${init?.method} ${url}`);
      return new Response(null, { status: 202 });
    }));
    try {
      await env.DB.prepare("DELETE FROM identity_tokens").run();
      await upsertUser(env.DB, D);
      await storeIdentityTokens(MS_ON, D, { refreshToken: `r-${D}`, accessToken: "a", expiresIn: 3600, scope: MS_SCOPES }, "microsoft", `tid:oid-${D}`);
      const { dropCachedAccessToken } = await import("../../src/auth/identity-store");
      await dropCachedAccessToken(MS_ON, D);
      await upsertUser(env.DB, P);
      await upsertDiscovered(env.DB, {
        owner: P, delegate: D, provider: "microsoft", calendarTarget: P, accessRole: "write", principalAnchor: "tid:oid-exec",
      }, new Date("2026-11-01T00:00:00.000Z"));
      if (route) await env.DB.prepare("UPDATE delegations SET mail_route = ?").bind(route).run();
      const { deps } = harness({ [P]: { kind: "writable", calendarTarget: P, accessRole: "write", timeZone: null } });
      const { reprobeMailRoute: _seam, ...withoutSeam } = deps;
      expect(await runDelegationMaintenance(MS_ON, T0, withoutSeam)).toMatchObject({ checked: 1, refreshed: 1 });
      return sends;
    } finally {
      __setIdentityProviderForTests(null);
      vi.unstubAllGlobals();
    }
  }

  it("mail_route 'principal': no sendMail", async () => {
    expect(await run("principal")).toEqual([]);
    expect((await getDelegation(env.DB, P, D))?.mail_route).toBe("principal");
  });

  it("mail_route NULL: exactly one sendMail, and the route stamped", async () => {
    expect(await run(null)).toHaveLength(1);
    expect((await getDelegation(env.DB, P, D))?.mail_route).toBe("principal");
  });

  it("mail_route 'delegate': probed again (a Send-on-Behalf grant may have been added)", async () => {
    expect(await run("delegate")).toHaveLength(1);
  });
});
