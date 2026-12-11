// Delegated access (plan internal design notes §4.5
// "Discovery sources"): every successful sign-in refreshes the signed-in
// user's EXISTING delegation rows once, from their own calendar list, off the
// redirect's critical path (never creating one, decision 31). Only under DELEGATION_ENABLED; a refused
// sign-in never refreshes. test/setup.ts installs a no-op; these opt in.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { oauthProviderApp, handleAuthCallback } from "../../src/auth/oauth-provider";
import {
  __setSignInDiscoveryForTests, refreshListingOnSignIn, noticePrincipalOnSignIn, type SignInNoticeChannels,
} from "../../src/delegations/sign-in-refresh";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import type { NotificationProvider, PollEmail } from "../../src/providers/notification-provider";
import { FULL_UPSTREAM_GRANT } from "../fixtures/upstream-grant";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const GRANT = [FULL_UPSTREAM_GRANT, ...DELEGATION_SCOPES.google].join(" ");

function idp(email: string): IdentityProvider {
  return {
    scopes: ["s"],
    authorizeUrl: ({ state }) => `https://idp.test/auth?state=${state}`,
    exchangeCode: async () => ({ accessToken: "a", refreshToken: "r", expiresIn: 3600, scope: GRANT }),
    fetchIdentity: async () => ({ email, providerSubject: `sub-${email}` }),
    revokeGrant: async () => {},
    refreshAccessToken: async () => ({ accessToken: "a", expiresIn: 3600 }),
  };
}

async function signIn(e: Env, email: string): Promise<Response> {
  __setIdentityProviderForTests(idp(email));
  const app = new Hono<{ Bindings: Env }>();
  app.route("/oauth", oauthProviderApp);
  app.get("/auth/callback", handleAuthCallback);
  const u = new URL("https://x/oauth/authorize");
  Object.entries({
    response_type: "code", client_id: "codemode", redirect_uri: "https://app.code-mode.example/cb",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256",
    scope: "scheduler:read", state: "client-state", provider: "google",
  }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r1 = await app.request(u.toString(), { redirect: "manual" }, e);
  const state = new URL(r1.headers.get("location")!).searchParams.get("state")!;
  const cookie = r1.headers.get("set-cookie");
  return app.request(`https://x/auth/callback?code=g&state=${state}`,
    { redirect: "manual", headers: cookie ? { cookie: cookie.split(";")[0]! } : {} }, e);
}

beforeEach(async () => {
  for (const t of ["oauth_clients", "oauth_codes", "identity_tokens", "users", "delegations"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)")
    .bind("codemode", "Code Mode", "pkce", JSON.stringify(["https://app.code-mode.example/cb"]), "2026-01-01T00:00:00Z").run();
});
afterEach(() => {
  __setIdentityProviderForTests(null);
  __setDiscoveryDepsForTests(null);
});

describe("sign-in refreshes the delegation listing", () => {
  function recording() {
    const calls: string[] = [];
    __setSignInDiscoveryForTests(async (_e, subject) => { calls.push(subject); });
    return calls;
  }

  it("flag on: one refresh for the signed-in subject", async () => {
    const calls = recording();
    const res = await signIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, "operator@example.com");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("code")).toBeTruthy();
    expect(calls).toEqual(["operator@example.com"]);
  });

  it("flag off: no refresh", async () => {
    const calls = recording();
    const res = await signIn({ ...env, DELEGATION_ENABLED: "false" } as Env, "operator@example.com");
    expect(res.status).toBe(302);
    expect(calls).toEqual([]);
  });

  it("a refused sign-in never refreshes", async () => {
    const calls = recording();
    const res = await signIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, "intruder@evil.test");
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("a refresh that rejects never fails the sign-in", async () => {
    __setSignInDiscoveryForTests(async () => { throw new Error("boom"); });
    const res = await signIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, "operator@example.com");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });
});

describe("refreshListingOnSignIn", () => {
  it("runs the listing refresh once for a subject who is a delegate, and never throws", async () => {
    await upsertUser(env.DB, "asst@org.test");
    await storeIdentityTokens(env, "asst@org.test", { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google");
    await upsertDiscovered(env.DB, { owner: "exec@org.test", delegate: "asst@org.test", provider: "google", calendarTarget: "exec@org.test", accessRole: "writer" });
    const list = vi.fn(async () => { throw new Error("unexpected"); });
    __setDiscoveryDepsForTests({ verifierFor: () => ({ provider: "google", list, verify: async () => ({ kind: "not_found" }) }) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(refreshListingOnSignIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, "asst@org.test")).resolves.toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((c) => JSON.stringify(c));
    expect(lines.some((l) => l.includes("sign_in_delegation_refresh_failed"))).toBe(true);
    expect(lines.some((l) => l.includes("asst@org.test"))).toBe(false);
    warn.mockRestore();
  });

  it("costs nothing for a subject with no delegation rows: no provider call, and never creates a pair from what is shared with them (decision 31)", async () => {
    await upsertUser(env.DB, "asst@org.test");
    await storeIdentityTokens(env, "asst@org.test", { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google");
    const list = vi.fn(async () => [{ calendarTarget: "exec@org.test", accessRole: "writer", timeZone: null, primary: false }]);
    const notify = vi.fn(async () => {});
    const onPrincipalBootstrapped = vi.fn(async () => {});
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", list, verify: async () => ({ kind: "not_found" }) }), notify, onPrincipalBootstrapped,
    });
    await refreshListingOnSignIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, "asst@org.test");
    expect(list).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM delegations").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE subject = ?").bind("exec@org.test").first()).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(onPrincipalBootstrapped).not.toHaveBeenCalled();
  });
});

// Phase 2 of internal design notes
// (decision 37): a Microsoft pair's write_private comes only from the
// principal's own sharing, read with their own grant, so the principal's
// sign-in re-settles their active rows at once (between the listing refresh
// and the notice). Costs no read without such rows.
describe("refreshListingOnSignIn re-settles the principal's Microsoft roles", () => {
  const P = "exec@org.test";
  const D = "asst@org.test";
  const MS_ON = {
    ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true",
  } as Env;
  const MS_GRANT = ["Calendars.ReadWrite", "Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");

  async function seed(role: "write" | "write_private" = "write") {
    for (const s of [P, D]) {
      await upsertUser(env.DB, s);
      await storeIdentityTokens(env, s, { refreshToken: `r-${s}`, accessToken: "a", expiresIn: 3600, scope: MS_GRANT }, "microsoft", `tid:oid-${s}`);
    }
    await upsertDiscovered(env.DB, {
      owner: P, delegate: D, provider: "microsoft", calendarTarget: P, accessRole: role, principalAnchor: `tid:oid-${P}`,
    });
  }
  const role = async () =>
    (await env.DB.prepare("SELECT access_role FROM delegations WHERE owner_subject = ? AND delegate_subject = ?").bind(P, D)
      .first<{ access_role: string }>())?.access_role;

  /** No network: the notice's own-mailbox send answers 202. */
  function quiet() {
    const sends: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      sends.push(typeof input === "string" ? input : input.toString());
      return new Response(null, { status: 202 });
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const lines = () => [...log.mock.calls, ...warn.mock.calls].map((c) => JSON.stringify(c));
    return { sends, lines };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("an active write row and the principal's sharing granting private access: write_private, then the notice", async () => {
    await seed("write");
    const q = quiet();
    const seen: Array<{ principal: string; addresses: readonly string[] }> = [];
    __setDiscoveryDepsForTests({
      principalPrivateAccess: async (_e, principal, _p, addresses) => { seen.push({ principal, addresses }); return "granted"; },
    });
    await refreshListingOnSignIn(MS_ON, P);
    expect(seen).toEqual([{ principal: P, addresses: [D] }]);
    expect(await role()).toBe("write_private");
    expect(q.lines().some((l) => l.includes("delegation_signin_notice"))).toBe(true);
  });

  it("a write_private row whose sharing no longer grants it: back to write", async () => {
    await seed("write_private");
    quiet();
    __setDiscoveryDepsForTests({ principalPrivateAccess: async () => "denied" });
    await refreshListingOnSignIn(MS_ON, P);
    expect(await role()).toBe("write");
  });

  it("a failing role refresh is logged (sign_in_private_access_refresh_failed, no address) and the notice still goes", async () => {
    await seed("write");
    const q = quiet();
    let broke = false;
    const db = new Proxy(env.DB, {
      get(t, k) {
        if (k === "prepare") {
          return (sql: string) => {
            // The role refresh's read of the principal's active rows, once.
            if (!broke && sql.includes("FROM delegations WHERE owner_subject = ?")) {
              broke = true;
              throw new Error("d1 down");
            }
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const read = vi.fn(async () => "granted" as const);
    __setDiscoveryDepsForTests({ principalPrivateAccess: read });
    await expect(refreshListingOnSignIn({ ...MS_ON, DB: db } as Env, P)).resolves.toBeUndefined();
    expect(broke).toBe(true);
    expect(read).not.toHaveBeenCalled();
    const failed = q.lines().filter((l) => l.includes("sign_in_private_access_refresh_failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('"error":"Error"');
    expect(failed[0]).not.toContain("@");
    expect(await role()).toBe("write");
    expect(q.lines().some((l) => l.includes("delegation_signin_notice\""))).toBe(true);
  });

  it("no delegation rows: no private-access read", async () => {
    for (const s of [P]) {
      await upsertUser(env.DB, s);
      await storeIdentityTokens(env, s, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: MS_GRANT }, "microsoft", "tid:oid-p");
    }
    quiet();
    const read = vi.fn(async () => "granted" as const);
    __setDiscoveryDepsForTests({ principalPrivateAccess: read });
    await refreshListingOnSignIn(MS_ON, P);
    expect(read).not.toHaveBeenCalled();
  });
});

// Invariant 9 / decision 1 (final adjudication FIX 2): the provider's sharing
// is the whole permission, so every flag-on sign-in of a principal with at
// least one ACTIVE pair sends them one self-addressed, link-free mail from
// their own mailbox (system mail if that fails, never through a delegate)
// listing who can act for them. Nothing for no pairs or a delegate-only
// account; a failed send never throws.
describe("sign-in notice to a principal", () => {
  const P = "exec@org.test";
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

  async function seedPrincipal() {
    await upsertUser(env.DB, P);
    await storeIdentityTokens(env, P, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google");
  }
  async function pair(delegate: string, created: string) {
    await upsertDiscovered(env.DB, { owner: P, delegate, provider: "google", calendarTarget: P, accessRole: "writer" }, new Date(created));
  }

  function stubs(opts: { mailboxFails?: boolean; systemOk?: boolean } = {}) {
    const sent: PollEmail[] = [];
    const built: string[] = [];
    const system: Array<{ to: string; subject: string; text: string }> = [];
    const channels: SignInNoticeChannels = {
      mailbox: async (_e, subject) => {
        built.push(subject);
        return {
          sendPollEmail: async (m: PollEmail) => {
            if (opts.mailboxFails) throw new Error("gmail down");
            sent.push(m);
          },
          sendReplanNotification: async () => { throw new Error("unused"); },
        } as NotificationProvider;
      },
      system: () => ({ send: async (m) => { system.push(m); return { ok: opts.systemOk ?? false }; } }),
    };
    return { sent, built, system, channels };
  }

  function logs() {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const lines = () => [...log.mock.calls, ...err.mock.calls].map((c) => JSON.stringify(c));
    return { lines, restore: () => { log.mockRestore(); err.mockRestore(); } };
  }

  it("one self-addressed mail from the principal's own mailbox listing every ACTIVE delegate, oldest first, with no link", async () => {
    await seedPrincipal();
    await storeIdentityTokens(env, P, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google", undefined, "exec.now@org.test");
    await pair("a1@org.test", "2026-10-01T00:00:00.000Z");
    await pair("a2@org.test", "2026-10-02T00:00:00.000Z");
    await pair("gone@org.test", "2026-10-03T00:00:00.000Z");
    await setStatus(env.DB, P, "gone@org.test", "active", "access_lost", new Date("2026-10-04T00:00:00.000Z"));
    await storeIdentityTokens(env, "a2@org.test", { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google", undefined, "a2.now@org.test");
    const s = stubs();
    const l = logs();
    try {
      expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("own_mailbox");
      expect(s.built).toEqual([P]);
      expect(s.sent).toHaveLength(1);
      const m = s.sent[0]!;
      expect(m.to).toBe("exec.now@org.test");
      expect(m.subject).toBe("Who can act for you in Optical");
      const lines = m.text.split("\n");
      expect(lines).toContain("- a1@org.test");
      expect(lines).toContain("- a2.now@org.test");
      expect(lines.indexOf("- a1@org.test")).toBeLessThan(lines.indexOf("- a2.now@org.test"));
      expect(m.text).not.toContain("gone@org.test");
      expect(m.text + m.html).not.toMatch(/https?:\/\//);
      expect(m.html).not.toMatch(/<a\b/i);
      expect(s.system).toEqual([]);
      const out = l.lines();
      expect(out.some((x) => x.includes("delegation_signin_notice") && x.includes("own_mailbox") && x.includes('"delegates":2'))).toBe(true);
      expect(out.some((x) => /@org\.test/.test(x))).toBe(false);
    } finally {
      l.restore();
    }
  });

  it("no pairs: nothing is built or sent", async () => {
    await seedPrincipal();
    const s = stubs({ systemOk: true });
    expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("none");
    expect(s.built).toEqual([]);
    expect(s.system).toEqual([]);
  });

  it("only access_lost pairs: nothing is sent", async () => {
    await seedPrincipal();
    await pair("gone@org.test", "2026-10-03T00:00:00.000Z");
    await setStatus(env.DB, P, "gone@org.test", "active", "access_lost", new Date("2026-10-04T00:00:00.000Z"));
    const s = stubs({ systemOk: true });
    expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("none");
    expect(s.built).toEqual([]);
    expect(s.system).toEqual([]);
  });

  it("a delegate-only account gets nothing", async () => {
    await seedPrincipal();
    await upsertDiscovered(env.DB, { owner: "boss@org.test", delegate: P, provider: "google", calendarTarget: "boss@org.test", accessRole: "writer" });
    const s = stubs({ systemOk: true });
    expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("none");
    expect(s.built).toEqual([]);
    expect(s.system).toEqual([]);
  });

  it("own mailbox fails: falls back to system mail To the principal's own address", async () => {
    await seedPrincipal();
    await pair("a1@org.test", "2026-10-01T00:00:00.000Z");
    const s = stubs({ mailboxFails: true, systemOk: true });
    const l = logs();
    try {
      expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("system");
      expect(s.system).toHaveLength(1);
      expect(s.system[0]!.to).toBe(P);
      expect(s.system[0]!.text).toContain("- a1@org.test");
      const out = l.lines();
      expect(out.some((x) => x.includes("delegation_signin_notice_failed") && x.includes("own_mailbox"))).toBe(true);
      expect(out.some((x) => x.includes("delegation_signin_notice") && x.includes('"channel":"system"'))).toBe(true);
    } finally {
      l.restore();
    }
  });

  it("every channel failing (or throwing) never throws: undelivered", async () => {
    await seedPrincipal();
    await pair("a1@org.test", "2026-10-01T00:00:00.000Z");
    const l = logs();
    try {
      const s = stubs({ mailboxFails: true, systemOk: false });
      expect(await noticePrincipalOnSignIn(ON, P, s.channels)).toBe("undelivered");
      const throwing: SignInNoticeChannels = {
        mailbox: async () => { throw new Error("no grant"); },
        system: () => ({ send: async () => { throw new Error("smtp"); } }),
      };
      await expect(noticePrincipalOnSignIn(ON, P, throwing)).resolves.toBe("undelivered");
      expect(l.lines().some((x) => x.includes("delegation_signin_notice") && x.includes("undelivered"))).toBe(true);
    } finally {
      l.restore();
    }
  });

  it("never through a delegate: a principal with no grant of their own and no system mail gets nothing, and the delegate's credential is never used", async () => {
    await upsertUser(env.DB, P);
    await pair("a1@org.test", "2026-10-01T00:00:00.000Z");
    await upsertUser(env.DB, "a1@org.test");
    await storeIdentityTokens(env, "a1@org.test", { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: GRANT }, "google");
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : input.toString());
      return new Response("{}", { status: 200 });
    }));
    const l = logs();
    try {
      expect(await noticePrincipalOnSignIn({ ...ON, SYSTEM_MAIL_ENABLED: "false" } as Env, P)).toBe("undelivered");
      expect(urls).toEqual([]);
    } finally {
      l.restore();
      vi.unstubAllGlobals();
    }
  });

  it("wired into the flag-on sign-in: one Gmail send from the principal's own mailbox To themselves, even with the outbound cap at 0 (self-addressed mail is never counted)", async () => {
    __setSignInDiscoveryForTests(null);
    const OP = "operator@example.com";
    await upsertDiscovered(env.DB, { owner: OP, delegate: "a1@org.test", provider: "google", calendarTarget: OP, accessRole: "writer" });
    const sends: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
        const raw = JSON.parse(String(init!.body)).raw as string;
        sends.push(atob(raw.replace(/-/g, "+").replace(/_/g, "/")));
        return new Response("{}", { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    try {
      const res = await signIn({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, OUTBOUND_MAIL_DAILY_CAP: "0" } as Env, OP);
      expect(res.status).toBe(302);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatch(new RegExp(`^From: ${OP}\\r\\nTo: ${OP}\\r\\n`));
      expect(sends[0]).toContain("Subject: Who can act for you in Optical");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("flag off: a principal's sign-in sends nothing", async () => {
    __setSignInDiscoveryForTests(null);
    const OP = "operator@example.com";
    await upsertDiscovered(env.DB, { owner: OP, delegate: "a1@org.test", provider: "google", calendarTarget: OP, accessRole: "writer" });
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : input.toString());
      return new Response("{}", { status: 200 });
    }));
    try {
      expect((await signIn({ ...env, DELEGATION_ENABLED: "false" } as Env, OP)).status).toBe(302);
      expect(urls).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
