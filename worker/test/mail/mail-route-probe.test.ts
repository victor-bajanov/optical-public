// Delegated access, the mail-route probe (plan internal design notes
// §4.7 step 3, decision 28, card T7 test 1b): how mail for principal P goes
// through delegate D's credential is probed, never guessed.
//  - Google: users.settings.sendAs.list with D's token; P's address
//    `accepted` -> 'principal'; missing or pending -> 'delegate'; 403 (the
//    grant lacks gmail.settings.basic) -> 'delegate' + delegation_scope_missing.
//  - Microsoft: POST /me/sendMail with message.from = P to P's own address,
//    exempt from the cap; 2xx -> 'principal', 403 ErrorSendAsDenied or 404
//    ErrorItemNotFound -> 'delegate'.
// The daily maintenance cron re-runs it, so a route stamped 'delegate' clears
// once the grant appears.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { probeMailRoute } from "../../src/delegations/mail-route-probe";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, setMailRoute, getDelegation, setStatus, type DelegationMailRoute } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const D = "asst@org.test";
const MS_TARGET = "exec@contoso.test";
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const MS_SCOPES = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;

const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
  revokeGrant: async () => {},
};

let calls: Array<{ url: string; method: string; token: string; body: string }> = [];
let reply: () => Response = () => new Response(null, { status: 202 });

async function seed(provider: ProviderName, route: DelegationMailRoute | null = null) {
  await upsertUser(env.DB, P);
  await upsertUser(env.DB, D);
  await storeIdentityTokens(ON, D, {
    refreshToken: `r-${D}`, accessToken: "a", expiresIn: 3600, scope: provider === "microsoft" ? MS_SCOPES : G_SCOPES,
  }, provider, `sub-${D}`);
  await dropCachedAccessToken(ON, D);
  await upsertDiscovered(env.DB, {
    owner: P, delegate: D, provider, calendarTarget: provider === "microsoft" ? MS_TARGET : P,
    accessRole: provider === "microsoft" ? "write" : "writer",
  });
  if (route) await setMailRoute(env.DB, P, D, route);
}

const stored = async () => (await getDelegation(env.DB, P, D))?.mail_route ?? null;
const sendAs = (entries: unknown[]) => () => new Response(JSON.stringify({ sendAs: entries }), { status: 200 });
const graphError = (status: number, code: string) => () => new Response(JSON.stringify({ error: { code } }), { status });

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "outbound_mail_counts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  calls = [];
  reply = () => new Response(null, { status: 202 });
  __setIdentityProviderForTests(idp);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: typeof input === "string" ? input : input.toString(),
      method: init?.method ?? "GET",
      token: (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, ""),
      body: String(init?.body ?? ""),
    });
    return reply();
  }));
});

afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Google: settings.sendAs.list", () => {
  it("P's address accepted -> 'principal', read with D's token", async () => {
    await seed("google");
    reply = sendAs([{ sendAsEmail: D, verificationStatus: "accepted" }, { sendAsEmail: "EXEC@org.test", verificationStatus: "accepted" }]);
    expect(await probeMailRoute(ON, P, D)).toBe("principal");
    expect(await stored()).toBe("principal");
    expect(calls).toEqual([expect.objectContaining({
      url: "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs", method: "GET", token: `at(r-${D})`,
    })]);
  });

  for (const [label, entries] of [
    ["pending", [{ sendAsEmail: P, verificationStatus: "pending" }]],
    ["missing", [{ sendAsEmail: D, verificationStatus: "accepted" }]],
  ] as const) {
    it(`${label} -> 'delegate' (a stored 'principal' is replaced)`, async () => {
      await seed("google", "principal");
      reply = sendAs([...entries]);
      expect(await probeMailRoute(ON, P, D)).toBe("delegate");
      expect(await stored()).toBe("delegate");
    });
  }

  it("403 (gmail.settings.basic not granted) -> 'delegate' and delegation_scope_missing, no address logged", async () => {
    await seed("google");
    reply = () => new Response("{}", { status: 403 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await probeMailRoute(ON, P, D)).toBe("delegate");
    expect(await stored()).toBe("delegate");
    const lines = warn.mock.calls.map((c) => JSON.stringify(c));
    expect(lines.some((l) => l.includes("delegation_scope_missing") && l.includes("gmail.settings.basic"))).toBe(true);
    expect(lines.some((l) => l.includes(P) || l.includes(D))).toBe(false);
  });

  it("any other failure -> 'failed', the stored route untouched", async () => {
    await seed("google", "principal");
    reply = () => new Response("", { status: 500 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await probeMailRoute(ON, P, D)).toBe("failed");
    expect(await stored()).toBe("principal");
  });
});

describe("Microsoft: a self-addressed send as P (decision 28)", () => {
  it("2xx -> 'principal': /me/sendMail, from = to = P's mailbox, not saved to Sent Items, uncapped", async () => {
    await seed("microsoft");
    const e = { ...ON, OUTBOUND_MAIL_DAILY_CAP: "0" } as Env;
    expect(await probeMailRoute(e, P, D)).toBe("principal");
    expect(await stored()).toBe("principal");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://graph.microsoft.com/v1.0/me/sendMail", method: "POST", token: `at(r-${D})` });
    const body = JSON.parse(calls[0]!.body);
    expect(body.message.from).toEqual({ emailAddress: { address: MS_TARGET } });
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: MS_TARGET } }]);
    expect(body.saveToSentItems).toBe(false);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbound_mail_counts").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  for (const [status, code] of [[403, "ErrorSendAsDenied"], [404, "ErrorItemNotFound"]] as const) {
    it(`${status} ${code} -> 'delegate' (no mail route), and no re-send`, async () => {
      await seed("microsoft");
      reply = graphError(status, code);
      vi.spyOn(console, "log").mockImplementation(() => {});
      expect(await probeMailRoute(ON, P, D)).toBe("delegate");
      expect(await stored()).toBe("delegate");
      expect(calls).toHaveLength(1);
    });
  }

  it("the daily re-probe clears a 'delegate' stamp once the grant works", async () => {
    await seed("microsoft", "delegate");
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await probeMailRoute(ON, P, D)).toBe("principal");
    expect(await stored()).toBe("principal");
  });

  it("another failure -> 'failed', the stored route untouched", async () => {
    await seed("microsoft", "delegate");
    reply = graphError(503, "ServiceUnavailable");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await probeMailRoute(ON, P, D)).toBe("failed");
    expect(await stored()).toBe("delegate");
  });
});

describe("skipped, with no provider call", () => {
  it("flag off", async () => {
    await seed("google");
    expect(await probeMailRoute({ ...ON, DELEGATION_ENABLED: "false" } as Env, P, D)).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("no row, or an access_lost row", async () => {
    expect(await probeMailRoute(ON, P, D)).toBe("skipped");
    await seed("google");
    await setStatus(env.DB, P, D, "active", "access_lost");
    expect(await probeMailRoute(ON, P, D)).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("the delegate's grant is gone, or of another provider than the row", async () => {
    await seed("google");
    await env.DB.prepare("UPDATE identity_tokens SET provider = 'microsoft' WHERE account_email = ?").bind(D).run();
    expect(await probeMailRoute(ON, P, D)).toBe("skipped");
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(D).run();
    expect(await probeMailRoute(ON, P, D)).toBe("skipped");
    expect(calls).toEqual([]);
  });

  // Fix list 4: nothing is probed for a pair where either party is inactive
  // or delisted, or for a principal who holds their own grant (their mail
  // goes from their own mailbox, never through the delegate).
  for (const [label, prep, e] of [
    ["the principal deactivated", async () => {
      await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(P).run();
    }, ON],
    ["the delegate deactivated", async () => {
      await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(D).run();
    }, ON],
    ["the delegate off the allow-list", async () => {}, { ...ON, MEMBERSHIP_ALLOWLIST: P } as Env],
    ["the principal off the allow-list", async () => {}, { ...ON, MEMBERSHIP_ALLOWLIST: D } as Env],
    ["the principal holds their own grant", async () => {
      await storeIdentityTokens(ON, P, { refreshToken: `r-${P}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", `sub-${P}`);
    }, ON],
  ] as const) {
    it(label, async () => {
      await seed("google");
      reply = sendAs([{ sendAsEmail: P, verificationStatus: "accepted" }]);
      await prep();
      expect(await probeMailRoute(e, P, D)).toBe("skipped");
      expect(calls).toEqual([]);
      expect(await stored()).toBeNull();
    });
  }

  it("Microsoft while MS_PROVIDER_ENABLED is off (the kill switch)", async () => {
    await seed("microsoft");
    __setIdentityProviderForTests(null);
    expect(await probeMailRoute({ ...ON, MS_PROVIDER_ENABLED: "false" } as Env, P, D)).toBe("skipped");
    expect(calls).toEqual([]);
  });
});
