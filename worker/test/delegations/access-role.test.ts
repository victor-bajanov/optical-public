/// <reference types="vite/client" />
// Delegated access, decision 37, phase 2 of
// internal design notes ("One path for every
// role write"): a pair's stored role is settled in one place. Google keeps
// the delegate's own reading. Microsoft stores write_private only when the
// principal holds their own grant AND their own sharing, read with that
// grant, gives the delegate private-event access; every other case stores
// write (fail closed). At a principal's sign-in their active rows are
// re-settled (refreshPrincipalAccessRoles).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { settleAccessRole, refreshPrincipalAccessRoles } from "../../src/delegations/access-role";
import { discoveryDeps, type DiscoveryDeps } from "../../src/delegations/discover";
import { DelegationVerifyError } from "../../src/delegations/verify-access";
import { IdentityCredentialMissingError, storeIdentityTokens } from "../../src/auth/identity-store";
import { ProviderDisabledError } from "../../src/index-providers";
import { __setIdentityProviderForTests } from "../../src/auth/identity-provider";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertUser } from "../../src/db/users";
import { getDelegation, setStatus, upsertDiscovered, type DelegationAccessRole } from "../../src/db/delegations";
import type { PrivateAccessVerdict } from "../../src/providers/delegation-provider";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const D = "asst@org.test";
const D2 = "asst2@org.test";
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;
const MS_SCOPES = ["Calendars.ReadWrite", "Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const T0 = new Date("2026-11-04T00:00:00.000Z");

async function grant(subject: string, opts: { provider?: ProviderName; loginEmail?: string; credential?: boolean } = {}) {
  const provider = opts.provider ?? "microsoft";
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject, {
    refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: provider === "microsoft" ? MS_SCOPES : G_SCOPES,
  }, provider, `tid:oid-${subject}`, opts.loginEmail);
  if (opts.credential === false) {
    await env.DB.prepare("UPDATE identity_tokens SET refresh_token_encrypted = X'' WHERE account_email = ?").bind(subject).run();
  }
}

async function pair(owner: string, delegate: string, provider: ProviderName, role: DelegationAccessRole) {
  await upsertUser(env.DB, owner);
  await upsertDiscovered(env.DB, {
    owner, delegate, provider, calendarTarget: owner, accessRole: role,
    principalAnchor: provider === "microsoft" ? `tid:oid-${owner}` : null,
  }, T0);
}

/** A recording principalPrivateAccess seam. */
function reader(answer: PrivateAccessVerdict | Error | ((principal: string) => PrivateAccessVerdict | Error)) {
  const calls: Array<{ principal: string; provider: ProviderName; addresses: readonly string[] }> = [];
  const principalPrivateAccess: Required<DiscoveryDeps>["principalPrivateAccess"] = async (_e, principal, provider, addresses) => {
    calls.push({ principal, provider, addresses });
    const a = typeof answer === "function" ? answer(principal) : answer;
    if (a instanceof Error) throw a;
    return a;
  };
  return { calls, deps: discoveryDeps({ principalPrivateAccess }) };
}

const MS_PAIR = { owner: P, delegate: D, provider: "microsoft" as const };

let logSpy: ReturnType<typeof vi.spyOn>;
const lines = () => logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("delegation_private_access"));

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  await grant(D);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setIdentityProviderForTests(null);
});

describe("settleAccessRole: Google (delegate_reading)", () => {
  for (const role of ["writer", "owner", "writerWithoutPrivateAccess"] as const) {
    it(`${role} is stored as read by the delegate, with no principal read`, async () => {
      await grant(P, { provider: "google" });
      const r = reader("denied");
      expect(await settleAccessRole(ON, { owner: P, delegate: D, provider: "google" }, role, r.deps)).toBe(role);
      expect(r.calls).toEqual([]);
      expect(lines()).toEqual([]);
    });
  }
});

describe("settleAccessRole: Microsoft (principal_permissions)", () => {
  it("a principal who never signed in: write, whatever the delegate read, with no read (verdict no_grant)", async () => {
    const r = reader("granted");
    expect(await settleAccessRole(ON, MS_PAIR, "write_private", r.deps)).toBe("write");
    expect(await settleAccessRole(ON, MS_PAIR, "write", r.deps)).toBe("write");
    expect(r.calls).toEqual([]);
    expect(lines().map((l) => JSON.parse(l))).toEqual([
      { msg: "delegation_private_access", provider: "microsoft", verdict: "no_grant" },
      { msg: "delegation_private_access", provider: "microsoft", verdict: "no_grant" },
    ]);
  });

  it("the principal's own grant and a granted reading: write_private (verdict granted)", async () => {
    await grant(P);
    const r = reader("granted");
    expect(await settleAccessRole(ON, MS_PAIR, "write", r.deps)).toBe("write_private");
    expect(r.calls).toEqual([{ principal: P, provider: "microsoft", addresses: [D] }]);
    expect(lines().map((l) => JSON.parse(l))).toEqual([{ msg: "delegation_private_access", provider: "microsoft", verdict: "granted" }]);
  });

  it("the principal's own grant and a denied reading: write (verdict denied)", async () => {
    await grant(P);
    const r = reader("denied");
    expect(await settleAccessRole(ON, MS_PAIR, "write_private", r.deps)).toBe("write");
    expect(lines().map((l) => JSON.parse(l))).toEqual([{ msg: "delegation_private_access", provider: "microsoft", verdict: "denied" }]);
  });

  it("an 'unknown' reading from a principal_permissions provider is not a grant: write", async () => {
    await grant(P);
    expect(await settleAccessRole(ON, MS_PAIR, "write", reader("unknown").deps)).toBe("write");
  });

  for (const [label, err] of [
    ["ProviderDisabledError", new ProviderDisabledError()],
    ["IdentityCredentialMissingError", new IdentityCredentialMissingError()],
    ["DelegationVerifyError(403)", new DelegationVerifyError(403)],
    ["DelegationVerifyError(network)", new DelegationVerifyError("network")],
    ["an unexpected Error", new TypeError("boom")],
  ] as const) {
    it(`a reading that throws ${label}: write (verdict unread, the error's name), never a throw`, async () => {
      await grant(P);
      const r = reader(err);
      expect(await settleAccessRole(ON, MS_PAIR, "write_private", r.deps)).toBe("write");
      expect(r.calls).toHaveLength(1);
      expect(lines().map((l) => JSON.parse(l))).toEqual([
        { msg: "delegation_private_access", provider: "microsoft", verdict: "unread", error: err.name },
      ]);
    });
  }

  it("a principal whose grant is of the other provider: write, with no read (no_grant)", async () => {
    await grant(P, { provider: "google" });
    const r = reader("granted");
    expect(await settleAccessRole(ON, MS_PAIR, "write", r.deps)).toBe("write");
    expect(r.calls).toEqual([]);
    expect(JSON.parse(lines()[0]!)).toMatchObject({ verdict: "no_grant" });
  });

  it("a principal whose grant has no live credential (an admin rebind wiped it): write, with no read (no_grant)", async () => {
    await grant(P, { credential: false });
    const r = reader("granted");
    expect(await settleAccessRole(ON, MS_PAIR, "write", r.deps)).toBe("write");
    expect(r.calls).toEqual([]);
  });

  it("a non-writable role is returned as it is, with no read", async () => {
    await grant(P);
    const r = reader("granted");
    expect(await settleAccessRole(ON, MS_PAIR, "read" as DelegationAccessRole, r.deps)).toBe("read");
    expect(r.calls).toEqual([]);
  });

  it("the delegate addresses asked about are their subject and their sign-in address, normalised and deduplicated", async () => {
    await grant(P);
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(D).run();
    await grant(D, { loginEmail: " Asst.Login@ORG.test " });
    const r = reader("denied");
    await settleAccessRole(ON, MS_PAIR, "write", r.deps);
    expect(r.calls[0]!.addresses).toEqual([D, "asst.login@org.test"]);
    await grant(D2, { loginEmail: "ASST2@org.test" });
    await settleAccessRole(ON, { ...MS_PAIR, delegate: D2 }, "write", r.deps);
    expect(r.calls[1]!.addresses).toEqual([D2]);
  });

  it("log lines carry no address", async () => {
    await grant(P);
    await settleAccessRole(ON, MS_PAIR, "write", reader(new DelegationVerifyError(500)).deps);
    await settleAccessRole(ON, MS_PAIR, "write", reader("granted").deps);
    expect(lines()).toHaveLength(2);
    expect(lines().every((l) => !l.includes("@"))).toBe(true);
  });
});

describe("settleAccessRole: the default reader goes through the factory with the PRINCIPAL's own credential", () => {
  it("MS_PROVIDER_ENABLED off: the factory refuses (ProviderDisabledError) and the role is write, with no network", async () => {
    await grant(P);
    const fetchSpy = vi.fn(async () => { throw new Error("no network in this test"); });
    vi.stubGlobal("fetch", fetchSpy);
    const off = { ...ON, MS_PROVIDER_ENABLED: "false" } as Env;
    expect(await settleAccessRole(off, MS_PAIR, "write_private", discoveryDeps())).toBe("write");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(lines()[0]!)).toEqual({
      msg: "delegation_private_access", provider: "microsoft", verdict: "unread", error: "ProviderDisabledError",
    });
  });

  it("MS on: one Graph calendarPermissions read with the principal's token, matching the delegate", async () => {
    __setIdentityProviderForTests({
      scopes: [], authorizeUrl: () => "",
      exchangeCode: async () => { throw new Error("unused"); },
      fetchIdentity: async () => { throw new Error("unused"); },
      refreshAccessToken: async (r: string) => ({ accessToken: `at(${r})`, expiresIn: 3600 }),
      revokeGrant: async () => {},
    });
    await grant(P);
    const { dropCachedAccessToken } = await import("../../src/auth/identity-store");
    await dropCachedAccessToken(ON, P);
    const seen: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ value: [{ emailAddress: { address: "ASST@org.test" }, role: "delegateWithPrivateEventAccess" }] });
    }));
    expect(await settleAccessRole(ON, MS_PAIR, "write", discoveryDeps())).toBe("write_private");
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!.url).pathname).toBe("/v1.0/me/calendar/calendarPermissions");
    expect(seen[0]!.auth).toBe(`Bearer at(r-${P})`);
  });
});

describe("refreshPrincipalAccessRoles (the principal's sign-in)", () => {
  it("re-settles each ACTIVE Microsoft row: write -> write_private on a grant, back to write when it goes", async () => {
    await grant(P);
    await grant(D2);
    await pair(P, D, "microsoft", "write");
    await pair(P, D2, "microsoft", "write");
    const granted = reader((_p) => "granted");
    expect(await refreshPrincipalAccessRoles(ON, P, granted.deps)).toBe(2);
    expect(granted.calls.map((c) => c.principal)).toEqual([P, P]);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write_private");
    expect((await getDelegation(env.DB, P, D2))?.access_role).toBe("write_private");
    // Nothing changed: nothing written.
    expect(await refreshPrincipalAccessRoles(ON, P, granted.deps)).toBe(0);
    expect(await refreshPrincipalAccessRoles(ON, P, reader("denied").deps)).toBe(2);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });

  it("a reading that fails moves a write_private row to write (fail closed) and never throws", async () => {
    await grant(P);
    await pair(P, D, "microsoft", "write_private");
    expect(await refreshPrincipalAccessRoles(ON, P, reader(new DelegationVerifyError(503)).deps)).toBe(1);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });

  it("no rows: no read", async () => {
    await grant(P);
    const r = reader("granted");
    expect(await refreshPrincipalAccessRoles(ON, P, r.deps)).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("access_lost rows and Google rows are untouched, with no read", async () => {
    await grant(P);
    await pair(P, D, "microsoft", "write");
    await setStatus(env.DB, P, D, "active", "access_lost", T0);
    await grant(D2, { provider: "google" });
    await pair(P, D2, "google", "writerWithoutPrivateAccess");
    const r = reader("granted");
    expect(await refreshPrincipalAccessRoles(ON, P, r.deps)).toBe(0);
    expect(r.calls).toEqual([]);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
    expect((await getDelegation(env.DB, P, D2))?.access_role).toBe("writerWithoutPrivateAccess");
  });

  it("rows where the subject is the DELEGATE are not theirs to settle", async () => {
    await grant(P);
    await pair(D, P, "microsoft", "write");
    const r = reader("granted");
    expect(await refreshPrincipalAccessRoles(ON, P, r.deps)).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("DELEGATION_ENABLED off: nothing is read or written", async () => {
    await grant(P);
    await pair(P, D, "microsoft", "write");
    const r = reader("granted");
    expect(await refreshPrincipalAccessRoles({ ...ON, DELEGATION_ENABLED: "false" } as Env, P, r.deps)).toBe(0);
    expect(r.calls).toEqual([]);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });
});

// "One path for every role write": every writer of delegations.access_role
// settles the role first, so a new writer has to opt in.
describe("every role write goes through settleAccessRole", () => {
  const sources = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const rel = (p: string) => p.replace(/^\.\.\/\.\.\/src\//, "");
  const files = Object.entries(sources).map(([p, s]) => [rel(p), s] as const);
  const count = (s: string, needle: string) => s.split(needle).length - 1;
  const using = (needle: string) =>
    Object.fromEntries(files.filter(([, s]) => s.includes(needle)).map(([p, s]) => [p, count(s, needle)]));

  /** The text of the function (or closure) that starts at `marker`, up to the
   *  next line that closes it at the same indent. */
  function body(src: string, marker: string): string {
    const start = src.indexOf(marker);
    expect(start, marker).toBeGreaterThanOrEqual(0);
    const indent = src.slice(src.lastIndexOf("\n", start) + 1, start).match(/^\s*/)![0];
    const end = src.indexOf(`\n${indent}}`, start);
    return src.slice(start, end);
  }

  it("refreshExisting( and upsertDiscoveredStatements( are called only from discover.ts and the daily pass; upsertDiscovered( from nowhere in src", () => {
    expect(using("refreshExisting(")).toEqual({
      "db/delegations.ts": 1, "delegations/discover.ts": 1, "cron/delegation-maintenance.ts": 1,
    });
    expect(using("upsertDiscoveredStatements(")).toEqual({ "db/delegations.ts": 2, "delegations/discover.ts": 1 });
    expect(using("setAccessRole(")).toEqual({ "db/delegations.ts": 1, "delegations/access-role.ts": 1 });
    // The exported one-shot writer skips settleAccessRole: only tests call it.
    expect(using("upsertDiscovered(")).toEqual({ "db/delegations.ts": 1 });
  });

  it("only db/delegations.ts writes the delegations table", () => {
    expect(Object.keys(using("UPDATE delegations")).concat(Object.keys(using("INSERT INTO delegations")))
      .filter((p) => p !== "db/delegations.ts")).toEqual([]);
  });

  it("each caller settles the role in the same function", () => {
    const src = Object.fromEntries(files);
    for (const [file, marker, writer] of [
      ["delegations/discover.ts", "async function recordWritable(", "upsertDiscoveredStatements("],
      ["delegations/discover.ts", "const refresh = async", "refreshExisting("],
      ["cron/delegation-maintenance.ts", "async function maintainRow(", "refreshExisting("],
      ["delegations/access-role.ts", "export async function refreshPrincipalAccessRoles(", "setAccessRole("],
    ] as const) {
      const b = body(src[file]!, marker);
      expect(b, `${file} ${marker}`).toContain(writer);
      expect(b, `${file} ${marker}`).toContain("settleAccessRole(");
    }
  });
});
