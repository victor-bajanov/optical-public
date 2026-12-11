// Delegated access, card T5 carry-forward 5 (plan §4.3, §4.12 invariant 4):
// a provider access failure under a delegated route never flips a delegation
// on the error alone. The pair is re-verified with the delegate's own token
// first (no insert: a re-check must not undo the delegate removing the
// calendar); only a reading that says the access is gone marks it
// access_lost (audit + notices, discovery's markLost). An event-level 403 on
// a calendar the delegate can still write (a private item, someone else's
// meeting), a verify that can't run, or a provider without a verify branch
// leaves the row active. Log lines carry reasons, never an address.
//
// Simplify W3: the one entry point every caller uses is handleDelegatedDenial.
// It acts on the pair the route-aware factory stamped onto the error (the
// credential the failed call actually used), never on a route re-resolved
// afterwards; an unstamped error (an own route) is null; on "lost" it always
// releases the channels that delegate armed on that principal.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { handleDelegatedDenial } from "../../src/delegations/access-denied";
import type { ReleaseViaCredential } from "../../src/delegations/channel-release";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import {
  DelegationVerifyError,
  ProviderUnsupportedError,
  type DelegationVerifier,
  type VerifyOutcome,
} from "../../src/delegations/verify-access";
import { getDelegation, upsertDiscovered, setStatus } from "../../src/db/delegations";
import type { DelegationNotice } from "../../src/delegations/notices";
import type { DiscoveryDeps } from "../../src/delegations/discover";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

const P = "exec@org.test";
const D = "asst@org.test";
const T0 = new Date("2026-11-02T00:00:00.000Z");
const DENIED = new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D });
const denied = (delegate: string) => new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate });

function deps(outcome: VerifyOutcome | Error) {
  const calls: Array<{ address: string; insert: boolean }> = [];
  const notices: DelegationNotice[] = [];
  const verifier: DelegationVerifier = {
    async verify(address, { insert }) {
      calls.push({ address, insert });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    async list() { return []; },
  };
  const d: DiscoveryDeps = {
    verifierFor: () => verifier,
    notify: async (_e, n) => { notices.push(n); },
  };
  return { d, calls, notices };
}

function logs(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return spy.mock.calls.map((c) => { try { return JSON.parse(String(c[0])); } catch { return {}; } });
}

beforeEach(async () => {
  for (const t of ["delegations", "audit_log", "users", "identity_tokens"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
});

describe("handleDelegatedDenial: the re-verify", () => {
  it("re-verifies without inserting; a reading of no access marks the row access_lost and tells both sides", async () => {
    const { d, calls, notices } = deps({ kind: "not_found" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("lost");
    expect(calls).toEqual([{ address: P, insert: false }]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(notices.map((n) => n.to).sort()).toEqual(["delegate", "principal"]);
    const lines = logs(log);
    expect(lines).toContainEqual({ msg: "delegation_access_lost", reason: "forbidden", verified: "not_found" });
    expect(JSON.stringify(log.mock.calls)).not.toContain(P);
    expect(JSON.stringify(log.mock.calls)).not.toContain(D);
    log.mockRestore();
  });

  it("a not_writable reading is lost access too", async () => {
    const { d } = deps({ kind: "not_writable", accessRole: "reader" });
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("lost");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
  });

  it("an event-level denial on a calendar still writable leaves the row active and notifies nobody", async () => {
    const { d, notices } = deps({ kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("still_writable");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(notices).toEqual([]);
    expect(logs(log)).toContainEqual({ msg: "delegation_access_denied", reason: "forbidden", verdict: "still_writable" });
    log.mockRestore();
  });

  it.each([
    ["a verify that can't run (rate limit, 5xx)", new DelegationVerifyError(503)],
    ["a provider with no verify branch", new ProviderUnsupportedError("microsoft")],
    ["anything else the verify throws", new Error("boom")],
  ])("%s leaves the row active", async (_n, err) => {
    const { d } = deps(err);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("unverified");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect(logs(log).some((l) => l.msg === "delegation_access_denied" && l.verdict === "unverified")).toBe(true);
    log.mockRestore();
  });

  it("no row, or a row already access_lost: nothing is verified", async () => {
    await setStatus(env.DB, P, D, "active", "access_lost", T0);
    const { d, calls } = deps({ kind: "not_found" });
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("no_row");
    expect(await handleDelegatedDenial(ON, denied("other@org.test"), { now: T0, deps: d })).toBe("no_row");
    expect(calls).toEqual([]);
  });
});

// Fix list item 4: the helper card T8 reuses. Flag off it does nothing; it
// never throws; a writable reading for ANOTHER calendar than the row's is not
// this pair's access, so the row is lost (target_mismatch).
describe("handleDelegatedDenial: kill switch, no throw, target mismatch", () => {
  it("flag off: null before any read (nothing happens, today's failure)", async () => {
    const { d, calls } = deps({ kind: "not_found" });
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const off = { ...env, DELEGATION_ENABLED: "false", DB: db } as Env;
    expect(await handleDelegatedDenial(off, DENIED, { now: T0, deps: d })).toBeNull();
    expect(sql).toEqual([]);
    expect(calls).toEqual([]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it("never throws: a failing D1 read is unverified", async () => {
    const { d } = deps({ kind: "not_found" });
    const broken = { ...ON, DB: { prepare: () => { throw new Error("d1 down"); } } } as unknown as Env;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(handleDelegatedDenial(broken, DENIED, { now: T0, deps: d })).resolves.toBe("unverified");
    log.mockRestore();
  });

  it("never throws: a failing markLost is unverified", async () => {
    const d: DiscoveryDeps = {
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "not_found" }), list: async () => [] }),
      notify: async () => { throw new Error("mail down"); },
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // notify must not throw (DiscoveryDeps contract); if it does, the caller
    // (a cron, the DO alarm) still never sees it.
    await expect(handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).resolves.toBeTypeOf("string");
    log.mockRestore();
  });

  it("writable for a different calendar than the row's target: lost (target_mismatch)", async () => {
    const { d, notices } = deps({ kind: "writable", accessRole: "writer", calendarTarget: "someone-else@org.test", timeZone: null });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("lost");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(logs(log)).toContainEqual({ msg: "delegation_access_lost", reason: "forbidden", verified: "target_mismatch" });
    // Not a lost share (code-review #1): no notice to either side.
    expect(notices).toEqual([]);
    log.mockRestore();
  });

  it("writable for the same calendar in another case is still writable", async () => {
    const { d } = deps({ kind: "writable", accessRole: "writer", calendarTarget: P.toUpperCase(), timeZone: null });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d })).toBe("still_writable");
  });
});

describe("handleDelegatedDenial: only a stamped denial is handled", () => {
  it("an unstamped CalendarAccessDeniedError (an own route) is null, with no read and no verify", async () => {
    const { d, calls } = deps({ kind: "not_found" });
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await handleDelegatedDenial({ ...ON, DB: db } as Env, new CalendarAccessDeniedError(403, "forbidden"), { now: T0, deps: d })).toBeNull();
    expect(sql).toEqual([]);
    expect(calls).toEqual([]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it.each([
    ["an ordinary Error", new Error("boom")],
    ["a non-error value", "nope"],
    ["undefined", undefined],
  ])("%s is null", async (_n, e) => {
    const { d, calls } = deps({ kind: "not_found" });
    expect(await handleDelegatedDenial(ON, e, { now: T0, deps: d })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("re-verifies the STAMPED pair, never another delegate of the same principal", async () => {
    const D2 = "asst2@org.test";
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
    const { d } = deps({ kind: "not_found" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await handleDelegatedDenial(ON, denied(D2), { now: T0, deps: d })).toBe("lost");
    expect((await getDelegation(env.DB, P, D2))?.status).toBe("access_lost");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });
});

// Scenario E on every caller path: a pair re-verified as gone always stops
// and forgets the channel that delegate armed on the principal's calendar.
describe("handleDelegatedDenial: channel release", () => {
  async function channel(owner: string, id: string, credential: string | null) {
    await env.DB.prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       VALUES (?, 'primary', 'sync-tok', ?, 'tok', '2099-01-01T00:00:00Z', ?, 'https://cb', ?)`,
    ).bind(owner, id, `res-${id}`, credential).run();
  }
  const syncRow = (owner: string) =>
    env.DB.prepare("SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(owner).first();
  function recordingVia() {
    const stops: Array<{ owner: string; credential: string }> = [];
    const via: ReleaseViaCredential = async (_e, owner, credential) => ({
      stopChannel: async () => { stops.push({ owner, credential }); },
    });
    return { stops, via };
  }

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("lost: D's channel on P is stopped with D's credential and forgotten; D's own channel is left", async () => {
    await channel(P, "chan-p", D);
    await channel(D, "chan-d", null);
    const { d } = deps({ kind: "not_found" });
    const { stops, via } = recordingVia();
    expect(await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d, viaCredential: via })).toBe("lost");
    expect(stops).toEqual([{ owner: P, credential: D }]);
    expect(await syncRow(P)).toEqual({ channel_id: null, credential_subject: null });
    expect((await syncRow(D))?.channel_id).toBe("chan-d");
  });

  it.each([
    ["still writable", { kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null } as VerifyOutcome],
    ["unverified", new DelegationVerifyError(503)],
  ])("%s: the channel stays", async (_n, outcome) => {
    await channel(P, "chan-p", D);
    const { d } = deps(outcome);
    const { stops, via } = recordingVia();
    await handleDelegatedDenial(ON, DENIED, { now: T0, deps: d, viaCredential: via });
    expect(stops).toEqual([]);
    expect((await syncRow(P))?.channel_id).toBe("chan-p");
  });

  it("a release that fails is logged without an address and the verdict still returns: never throws", async () => {
    const { d } = deps({ kind: "not_found" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = {
      ...ON,
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              if (/FROM calendar_sync/.test(q) && /^\s*SELECT/.test(q)) throw new Error("d1 down");
              return target.prepare(q);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as Env;
    await expect(handleDelegatedDenial(broken, DENIED, { now: T0, deps: d })).resolves.toBe("lost");
    expect(warn).toHaveBeenCalledWith("delegation_channel_release_failed", { error: "Error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(P);
  });
});
