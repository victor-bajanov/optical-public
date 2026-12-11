/// <reference types="vite/client" />
// Delegated access, the factory split (plan internal design notes
// §4.3, invariants §4.12 1, 3 and 12): the provider factories take the
// PRINCIPAL and resolve the credential route inside. Under a delegated route
// the token is the delegate's (refreshed from the delegate's grant, cached
// under the delegate's key) and the calendar addressed is the principal's;
// under own, today's "primary" / "/me". Flag off, the factories are today's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  defaultCalendarProvider,
  defaultNotificationProvider,
  defaultProviders,
  calendarProviderViaCredential,
  notificationProviderViaDelegate,
  ownMailboxNotificationProvider,
  delegationProviderFor,
  providerEnabled,
  ProviderDisabledError,
} from "../src/index-providers";
import {
  storeIdentityTokens,
  dropCachedAccessToken,
  accessCacheKey,
  IdentityCredentialMissingError,
} from "../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../src/auth/identity-provider";
import { upsertUser } from "../src/db/users";
import { upsertDiscovered, setStatus } from "../src/db/delegations";
import { DELEGATION_SCOPES } from "../src/auth/delegation-scopes";
import { GoogleCalendarProvider } from "../src/providers/google-calendar-provider";
import { MicrosoftCalendarProvider } from "../src/providers/microsoft-calendar-provider";
import { CalendarAccessDeniedError, type CalendarProvider } from "../src/providers/calendar-provider";
import type { ProviderName } from "../src/providers/provider-name";
import type { Env } from "../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "./fixtures/delegation-env";
import { DelegationVerifyError } from "../src/providers/delegation-provider";
import { GoogleDelegationProvider } from "../src/providers/google-delegation-provider";
import { MicrosoftDelegationProvider } from "../src/providers/microsoft-delegation-provider";

const sources = import.meta.glob("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const P = "exec@org";
const D = "asst@org";
const G_TARGET = "exec@org";
const MS_TARGET = "exec+ea@contoso.com";

const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const MS_SCOPES = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;

// Which refresh token the IdP was asked to refresh names whose credential
// was used: every seeded grant's refresh token is `r-<subject>`.
const refreshed: string[] = [];
const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => {
    refreshed.push(refresh);
    return { accessToken: `at(${refresh})`, expiresIn: 3600 };
  },
  revokeGrant: async () => {},
};

type Introspect = {
  calendarId?: string;
  userPath?: string;
  delegated: boolean;
  getAccessToken: () => Promise<string>;
};
const look = (x: unknown) => x as Introspect;

async function seedGrant(e: Env, subject: string, provider: ProviderName = "google", scope = G_SCOPES) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(e, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope }, provider);
  await dropCachedAccessToken(e, subject); // force the refresh, so the credential used is observable
}

async function seedDelegation(provider: ProviderName = "google", target = G_TARGET) {
  await upsertDiscovered(env.DB, {
    owner: P, delegate: D, provider, calendarTarget: target, accessRole: provider === "google" ? "writer" : "write",
  });
}

async function cached(subject: string): Promise<boolean> {
  return (await env.GOOGLE_TOKEN_CACHE.get(await accessCacheKey(env, subject))) !== null;
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await dropCachedAccessToken(env, P);
  await dropCachedAccessToken(env, D);
  refreshed.length = 0;
  __setIdentityProviderForTests(idp);
});

afterEach(() => __setIdentityProviderForTests(null));

describe("defaultCalendarProvider under a delegated route", () => {
  it("Google: fetches the delegate's token and addresses the principal's calendar", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P);
    expect(cal).toBeInstanceOf(GoogleCalendarProvider);
    expect(look(cal).calendarId).toBe(G_TARGET);
    expect(look(cal).delegated).toBe(true);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
  });

  it("the access token is cached under accessCacheKey(D), never under P's key", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P);
    await look(cal).getAccessToken();
    expect(await cached(D)).toBe(true);
    expect(await cached(P)).toBe(false);
    // The second fetch is served from D's cache entry: no second refresh.
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
  });

  it("Microsoft: Graph userPath is /users/<encoded target>, with the delegate's token", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await seedDelegation("microsoft", MS_TARGET);
    const cal = await defaultCalendarProvider(MS_ON, P);
    expect(cal).toBeInstanceOf(MicrosoftCalendarProvider);
    expect(look(cal).userPath).toBe(`/users/${encodeURIComponent(MS_TARGET)}`);
    expect(look(cal).userPath).toBe("/users/exec%2Bea%40contoso.com");
    expect(look(cal).delegated).toBe(true);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
    expect(await cached(D)).toBe(true);
    expect(await cached(P)).toBe(false);
  });

  it("fix 6: Microsoft with a principal_anchor: Graph userPath is /users/<oid> (the immutable object, never re-resolved by address)", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await upsertDiscovered(env.DB, {
      owner: P, delegate: D, provider: "microsoft", calendarTarget: MS_TARGET, accessRole: "write", principalAnchor: "tid-1:oid-exec",
    });
    expect(look(await defaultCalendarProvider(MS_ON, P)).userPath).toBe("/users/oid-exec");
    expect(look(await calendarProviderViaCredential(MS_ON, P, D)).userPath).toBe("/users/oid-exec");
  });

  it("the route's provider wins over a caller-passed provider name", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await seedDelegation("microsoft", MS_TARGET);
    // Callers pass getSubjectProvider(P), which reads "google" for a
    // principal with no identity_tokens row.
    const cal = await defaultCalendarProvider(MS_ON, P, "google");
    expect(cal).toBeInstanceOf(MicrosoftCalendarProvider);
  });
});

describe("defaultCalendarProvider under an own route", () => {
  it("Google: calendarId primary, the principal's own token", async () => {
    await seedGrant(ON, P);
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P);
    expect(cal).toBeInstanceOf(GoogleCalendarProvider);
    expect(look(cal).calendarId).toBe("primary");
    expect(look(cal).delegated).toBe(false);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${P})`);
    expect(await cached(P)).toBe(true);
    expect(await cached(D)).toBe(false);
  });

  it("Microsoft: Graph /me", async () => {
    await seedGrant(MS_ON, P, "microsoft", "Calendars.ReadWrite Mail.Send");
    const cal = await defaultCalendarProvider(MS_ON, P);
    expect(cal).toBeInstanceOf(MicrosoftCalendarProvider);
    expect(look(cal).userPath).toBe("/me");
    expect(look(cal).delegated).toBe(false);
  });
});

describe("no route: today's lazy IdentityCredentialMissingError", () => {
  for (const [label, e] of [["flag on", ON], ["flag off", OFF]] as const) {
    it(`${label}: building succeeds and the token fetch throws IdentityCredentialMissingError`, async () => {
      const cal = await defaultCalendarProvider(e, P);
      expect(look(cal).calendarId).toBe("primary");
      await expect(look(cal).getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    });
  }

  it("flag off: a usable delegation is not used (kill switch) and is never read", async () => {
    await seedGrant(OFF, D);
    await seedDelegation();
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const e = { ...OFF, DB: db } as Env;
    const cal = await defaultCalendarProvider(e, P);
    expect(look(cal).calendarId).toBe("primary");
    expect(look(cal).delegated).toBe(false);
    await expect(look(cal).getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    const bundle = await defaultProviders(e, P);
    expect(look(bundle.calendar).calendarId).toBe("primary");
    expect(refreshed).toEqual([]);
    expect(sql.filter((q) => /delegations|calendar_sync/.test(q))).toEqual([]);
  });
});

// Mail follows the same route (card T7; sends, From and footer are pinned in
// test/mail/mail-route.test.ts): the notification provider's token is the
// delegate's, cached under the delegate's key, never the principal's.
describe("mail follows the credential route", () => {
  it("defaultProviders: calendar and notification both via the delegate's credential", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    const { calendar, notification } = await defaultProviders(ON, P);
    expect(look(calendar).calendarId).toBe(G_TARGET);
    expect(await look(calendar).getAccessToken()).toBe(`at(r-${D})`);
    const notify = notification as unknown as { getAccessToken: () => Promise<string> };
    expect(await notify.getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
    expect(await cached(P)).toBe(false);
  });

  it("defaultNotificationProvider: the delegate's token under a delegated route; flag off, today's (P's, missing)", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    const on = (await defaultNotificationProvider(ON, P)) as unknown as { getAccessToken: () => Promise<string> };
    expect(await on.getAccessToken()).toBe(`at(r-${D})`);
    const off = (await defaultNotificationProvider(OFF, P)) as unknown as { getAccessToken: () => Promise<string> };
    await expect(off.getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([`r-${D}`]);
  });
});

// Simplify W3: the route-aware factory stamps the pair it built for onto a
// CalendarAccessDeniedError, so the one handler (delegations/access-denied.ts
// handleDelegatedDenial) re-verifies the credential the failed call really
// used, never a route re-resolved afterwards. An own route's error carries
// none (and is not a CalendarAccessDeniedError at all).
describe("a delegated route's access denial carries the pair it was built for", () => {
  const W0 = "2026-07-06T00:00:00Z";
  const W1 = "2026-07-13T00:00:00Z";
  afterEach(() => vi.restoreAllMocks());

  function deny(status: number, body: unknown) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }
  const GOOGLE_403 = { error: { code: 403, message: "denied", errors: [{ reason: "forbidden" }] } };
  const failure = (cal: CalendarProvider) => cal.fetchEventsInWindow(W0, W1).catch((e: unknown) => e);

  it.each([
    ["defaultCalendarProvider", () => defaultCalendarProvider(ON, P)],
    ["defaultProviders", async () => (await defaultProviders(ON, P)).calendar],
    ["calendarProviderViaCredential", () => calendarProviderViaCredential(ON, P, D)],
  ] as const)("Google, %s: the error names { principal, delegate }", async (_n, build) => {
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await build();
    deny(403, GOOGLE_403);
    const err = await failure(cal);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).delegation).toEqual({ principal: P, delegate: D });
  });

  it("Microsoft: the error names { principal, delegate }", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await seedDelegation("microsoft", MS_TARGET);
    const cal = await defaultCalendarProvider(MS_ON, P);
    deny(403, { error: { code: "ErrorAccessDenied", message: "denied" } });
    const err = await failure(cal);
    expect(err).toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as CalendarAccessDeniedError).delegation).toEqual({ principal: P, delegate: D });
  });

  it("an own route's refusal is today's untyped error, with no stamp", async () => {
    await seedGrant(ON, P);
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P);
    deny(403, GOOGLE_403);
    const err = await failure(cal);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CalendarAccessDeniedError);
    expect((err as { delegation?: unknown }).delegation).toBeUndefined();
  });

  it("the stamp never reaches a serialised or logged error (the subjects are addresses)", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P);
    deny(403, GOOGLE_403);
    const err = await failure(cal) as CalendarAccessDeniedError;
    expect(err.delegation).toBeDefined();
    expect(Object.keys(err)).not.toContain("delegation");
    for (const shown of [JSON.stringify(err), String(err), err.message, JSON.stringify({ ...err })]) {
      expect(shown).not.toContain(P);
      expect(shown).not.toContain(D);
    }
  });
});

describe("calendarProviderViaCredential pins the credential", () => {
  it("a delegate's credential on the principal's calendar, whatever the current route", async () => {
    await seedGrant(ON, P); // P's own grant is the current route...
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await calendarProviderViaCredential(ON, P, D); // ...but D's is pinned
    expect(cal).toBeInstanceOf(GoogleCalendarProvider);
    expect(look(cal).calendarId).toBe(G_TARGET);
    expect(look(cal).delegated).toBe(true);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
    expect(await cached(P)).toBe(false);
  });

  it("still pins an access_lost delegation, and with the flag off (cleanup must reach it)", async () => {
    await seedGrant(OFF, D);
    await seedDelegation();
    await setStatus(env.DB, P, D, "active", "access_lost");
    const cal = await calendarProviderViaCredential(OFF, P, D);
    expect(look(cal).calendarId).toBe(G_TARGET);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
  });

  it("Microsoft: /users/<encoded target>", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await seedDelegation("microsoft", MS_TARGET);
    const cal = await calendarProviderViaCredential(MS_ON, P, D);
    expect(look(cal).userPath).toBe(`/users/${encodeURIComponent(MS_TARGET)}`);
  });

  it("the principal's own credential -> today's own provider", async () => {
    await seedGrant(ON, P);
    const cal = await calendarProviderViaCredential(ON, P, P);
    expect(look(cal).calendarId).toBe("primary");
    expect(await look(cal).getAccessToken()).toBe(`at(r-${P})`);
  });

  it("a credential with no delegation row for the principal -> IdentityCredentialMissingError", async () => {
    await seedGrant(ON, D);
    await expect(calendarProviderViaCredential(ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });

  // The pinned credential must still be the one the delegation names: a
  // delegate who switched provider since discovery holds a token (and a
  // refresh token) of the OTHER IdP, which must never reach this row's IdP.
  it("a delegate whose credential is another provider's -> IdentityCredentialMissingError, nothing refreshed", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await seedDelegation("google");
    await expect(calendarProviderViaCredential(MS_ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });

  it("the reverse switch (Google credential, Microsoft row) -> IdentityCredentialMissingError, nothing refreshed", async () => {
    await seedGrant(MS_ON, D, "google");
    await seedDelegation("microsoft", MS_TARGET);
    await expect(calendarProviderViaCredential(MS_ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });

  it("a delegate with no grant, or a wiped one -> IdentityCredentialMissingError, nothing refreshed", async () => {
    await upsertUser(env.DB, D);
    await seedDelegation();
    await expect(calendarProviderViaCredential(ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    await seedGrant(ON, D);
    await env.DB.prepare("UPDATE identity_tokens SET refresh_token_encrypted = X'' WHERE account_email = ?").bind(D).run();
    await expect(calendarProviderViaCredential(ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });

  it("the principal's own credential missing -> IdentityCredentialMissingError", async () => {
    await expect(calendarProviderViaCredential(ON, P, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });
});

// §4.3: "Nothing else may call it". Only stopping a channel a specific
// credential armed (T5) and the delegate-offboard pre-step (T8) may pin a
// credential; those cards add their files here. T5: principal-subscription
// arms and stops a channel through the exact credential recorded on its row
// (invariant 6), and the admin stop-channel one-shot stops one with it. T8:
// delegations/channel-release.ts stops a channel a delegate armed when that
// delegate stops being a route (access_lost, scenario E) and in the offboard
// pre-step and principal-offboard stop (lifecycle/offboard.ts calls it).
const ALLOWED_VIA_CREDENTIAL_CALLERS: string[] = [
  "src/admin/stop-channel-route.ts",
  "src/delegations/channel-release.ts",
  "src/webhooks/principal-subscription.ts",
];

describe("calendarProviderViaCredential call sites", () => {
  it("are exactly the allowed set", () => {
    const callers = Object.entries(sources)
      .filter(([path]) => !path.endsWith("/src/index-providers.ts"))
      .filter(([, src]) => /\bcalendarProviderViaCredential\b/.test(src))
      .map(([path]) => path.replace(/^\.\.\//, ""))
      .sort();
    expect(callers).toEqual([...ALLOWED_VIA_CREDENTIAL_CALLERS].sort());
  });

  it("the scan sees the source tree", () => {
    expect(Object.keys(sources)).toContain("../src/index-providers.ts");
    expect(sources["../src/index-providers.ts"]).toMatch(/export async function calendarProviderViaCredential\b/);
  });

  it("index-providers.ts names it only at its exported declaration (no internal caller)", () => {
    const lines = sources["../src/index-providers.ts"]!.split("\n")
      .filter((l) => /\bcalendarProviderViaCredential\b/.test(l))
      .map((l) => l.trim());
    expect(lines).toEqual(["export async function calendarProviderViaCredential("]);
  });
});

// Card T7: the mail counterpart pins one delegate's credential for a
// principal's mail, whatever the current route; only the delegation notices
// (which must name the pair the notice is about) may use it.
describe("notificationProviderViaDelegate call sites", () => {
  it("are exactly delegations/notices.ts", () => {
    const callers = Object.entries(sources)
      .filter(([path]) => !path.endsWith("/src/index-providers.ts"))
      .filter(([, src]) => /\bnotificationProviderViaDelegate\b/.test(src))
      .map(([path]) => path.replace(/^\.\.\//, ""));
    expect(callers).toEqual(["src/delegations/notices.ts"]);
  });

  it("refuses a pair with no row, or a delegate without a grant, before any token fetch", async () => {
    await seedGrant(ON, D);
    await expect(notificationProviderViaDelegate(ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    await seedDelegation("microsoft", MS_TARGET);
    await expect(notificationProviderViaDelegate(MS_ON, P, D)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });
});

// Invariant 9 (sign-in notice): mail the principal must get from their OWN
// mailbox is built off their own grant only, whatever the credential route
// says, so it can never go out through an assistant's credential.
describe("ownMailboxNotificationProvider never uses a delegate", () => {
  it("the subject's own token, even while a delegation row exists", async () => {
    await seedGrant(ON, P);
    await seedGrant(ON, D);
    await seedDelegation();
    const n = (await ownMailboxNotificationProvider(ON, P)) as unknown as { getAccessToken: () => Promise<string> };
    expect(await n.getAccessToken()).toBe(`at(r-${P})`);
    expect(refreshed).toEqual([`r-${P}`]);
  });

  it("no own grant: IdentityCredentialMissingError before any token fetch, where the default route would use the delegate", async () => {
    await seedGrant(ON, D);
    await seedDelegation();
    await expect(ownMailboxNotificationProvider(ON, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([]);
  });
});

// Delegation provider decoupling (plan internal design notes
// P1-T1): the provider-side sharing view of ONE account, through that
// account's OWN stored credential, built by the factory. The identity
// provider is built eagerly, so a killed Microsoft throws here; the
// Microsoft verify reads the account's own anchor from identity_tokens.
describe("delegationProviderFor", () => {
  afterEach(() => vi.unstubAllGlobals());

  function graphFetch(calls: Array<{ url: string; auth: string | null }>) {
    return async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const path = new URL(url).pathname;
      if (path === "/v1.0/users/oid-p/calendar") {
        return Response.json({ canEdit: true, canViewPrivateItems: false, owner: { address: MS_TARGET } });
      }
      if (path.startsWith("/v1.0/users/")) {
        return Response.json({ id: "oid-p", mail: MS_TARGET, userPrincipalName: "exec@contoso.com" });
      }
      return new Response("unexpected", { status: 500 });
    };
  }

  it("Microsoft with MS_PROVIDER_ENABLED off throws ProviderDisabledError at construction", () => {
    __setIdentityProviderForTests(null);
    expect(() => delegationProviderFor({ ...ON, MS_PROVIDER_ENABLED: "false" } as Env, D, "microsoft"))
      .toThrow(ProviderDisabledError);
  });

  it("builds the provider class for each provider", () => {
    expect(delegationProviderFor(ON, D, "google")).toBeInstanceOf(GoogleDelegationProvider);
    expect(delegationProviderFor(MS_ON, D, "microsoft")).toBeInstanceOf(MicrosoftDelegationProvider);
  });

  it("Microsoft verify: the account's anchor from identity_tokens, the account's own token", async () => {
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = ? WHERE account_email = ?").bind("tid-1:oid-d", D).run();
    await dropCachedAccessToken(MS_ON, D);
    const calls: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal("fetch", graphFetch(calls));
    const out = await delegationProviderFor(MS_ON, D, "microsoft").verify(MS_TARGET, { insert: false });
    expect(out).toMatchObject({ kind: "writable", accessRole: "write", principal: { anchor: "tid-1:oid-p" } });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/v1.0/users/${encodeURIComponent(MS_TARGET)}`,
      "/v1.0/users/oid-p/calendar",
    ]);
    expect(calls.every((c) => c.auth === `Bearer at(r-${D})`)).toBe(true);
    expect(refreshed).toEqual([`r-${D}`]);
  });

  it("Microsoft verify: an anchor stored on a non-Microsoft row is never read (DelegationVerifyError identity, no call)", async () => {
    await seedGrant(MS_ON, D, "google");
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = ? WHERE account_email = ?").bind("tid-1:oid-d", D).run();
    const calls: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal("fetch", graphFetch(calls));
    const e = await delegationProviderFor(MS_ON, D, "microsoft").verify(MS_TARGET, { insert: false }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DelegationVerifyError);
    expect((e as DelegationVerifyError).status).toBe("identity");
    expect(calls).toEqual([]);
  });

  it("Google readOwnIdentity: the identity provider's fetchIdentity with the account's own token", async () => {
    await seedGrant(ON, P);
    const seen: string[] = [];
    __setIdentityProviderForTests({
      ...idp,
      fetchIdentity: async (token: string) => {
        seen.push(token);
        return { email: P, providerSubject: "g-1" };
      },
    });
    expect(await delegationProviderFor(ON, P, "google").readOwnIdentity()).toEqual({ email: P, providerSubject: "g-1" });
    expect(seen).toEqual([`at(r-${P})`]);
  });
});

// The provider kill switch as one factory fact (plan
// internal design notes D6): core asks
// providerEnabled instead of spelling `provider === "microsoft" &&
// !microsoftEnabled(env)`.
describe("providerEnabled", () => {
  it("google is always enabled, whatever MS_PROVIDER_ENABLED says", () => {
    for (const v of ["true", "false", undefined]) {
      expect(providerEnabled({ ...env, MS_PROVIDER_ENABLED: v } as Env, "google")).toBe(true);
    }
  });

  it("microsoft follows MS_PROVIDER_ENABLED (exactly \"true\")", () => {
    expect(providerEnabled({ ...env, MS_PROVIDER_ENABLED: "true" } as Env, "microsoft")).toBe(true);
    expect(providerEnabled({ ...env, MS_PROVIDER_ENABLED: "false" } as Env, "microsoft")).toBe(false);
    expect(providerEnabled({ ...env, MS_PROVIDER_ENABLED: undefined } as Env, "microsoft")).toBe(false);
  });
});

// SR-51 (plan internal design notes §4): the factories take
// the act-as actor. Calendar work is the actor's own pair; mail is the
// principal's own grant when there is one, else the actor's pair; never
// another delegate's, never the principal's grant for calendar work.
describe("opts.actor: act-as work is carried by the actor's credential", () => {
  const D2 = "asst2@org";
  type Tok = { getAccessToken: () => Promise<string> };

  async function seedOlderOther() {
    await seedGrant(ON, D2);
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: G_TARGET, accessRole: "writer" },
      new Date("2026-01-01T00:00:00.000Z"));
  }

  beforeEach(async () => { await dropCachedAccessToken(env, D2); });

  it("defaultCalendarProvider: the actor's pair even when P signed in and an older delegate exists", async () => {
    await seedGrant(ON, P);
    await seedOlderOther();
    await seedGrant(ON, D);
    await seedDelegation();
    const cal = await defaultCalendarProvider(ON, P, undefined, { actor: D });
    expect(look(cal).calendarId).toBe(G_TARGET);
    expect(look(cal).delegated).toBe(true);
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
  });

  it("defaultCalendarProvider: Microsoft actor -> /users/<oid>, not /me, even with P signed in", async () => {
    await seedGrant(MS_ON, P, "microsoft", "Calendars.ReadWrite Mail.Send");
    await seedGrant(MS_ON, D, "microsoft", MS_SCOPES);
    await upsertDiscovered(env.DB, {
      owner: P, delegate: D, provider: "microsoft", calendarTarget: MS_TARGET, accessRole: "write", principalAnchor: "tid-1:oid-exec",
    });
    const cal = await defaultCalendarProvider(MS_ON, P, "microsoft", { actor: D });
    expect(look(cal).userPath).toBe("/users/oid-exec");
    expect(await look(cal).getAccessToken()).toBe(`at(r-${D})`);
  });

  it("actor === principal is today's own route", async () => {
    await seedGrant(ON, P);
    const cal = await defaultCalendarProvider(ON, P, undefined, { actor: P });
    expect(look(cal).calendarId).toBe("primary");
    expect(await look(cal).getAccessToken()).toBe(`at(r-${P})`);
  });

  it("an unusable actor pair builds lazily and fails at the token fetch, without touching P's or another delegate's grant", async () => {
    await seedGrant(ON, P);
    await seedOlderOther();
    await seedGrant(ON, D);
    await seedDelegation();
    await setStatus(env.DB, P, D, "active", "access_lost");
    const cal = await defaultCalendarProvider(ON, P, undefined, { actor: D });
    await expect(look(cal).getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    const notify = (await defaultNotificationProvider(ON, P, undefined, { actor: D })) as unknown as Tok;
    // P holds a grant: mail is P's own mailbox (the edge case).
    expect(await notify.getAccessToken()).toBe(`at(r-${P})`);
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(P).run();
    await dropCachedAccessToken(env, P);
    const bundle = await defaultProviders(ON, P, undefined, { actor: D });
    await expect(look(bundle.calendar).getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    await expect((bundle.notification as unknown as Tok).getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(refreshed).toEqual([`r-${P}`]);
  });

  it("defaultNotificationProvider: P without a grant -> the actor's pair, not the older delegate's", async () => {
    await seedOlderOther();
    await seedGrant(ON, D);
    await seedDelegation();
    const notify = (await defaultNotificationProvider(ON, P, undefined, { actor: D })) as unknown as Tok;
    expect(await notify.getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
  });

  it("defaultProviders: calendar via the actor, mail via P's own grant when P holds one", async () => {
    await seedGrant(ON, P);
    await seedGrant(ON, D);
    await seedDelegation();
    const { calendar, notification } = await defaultProviders(ON, P, undefined, { actor: D });
    expect(look(calendar).calendarId).toBe(G_TARGET);
    expect(await look(calendar).getAccessToken()).toBe(`at(r-${D})`);
    expect(await (notification as unknown as Tok).getAccessToken()).toBe(`at(r-${P})`);
  });

  it("defaultProviders: P without a grant -> both via the actor", async () => {
    await seedOlderOther();
    await seedGrant(ON, D);
    await seedDelegation();
    const { calendar, notification } = await defaultProviders(ON, P, undefined, { actor: D });
    expect(await look(calendar).getAccessToken()).toBe(`at(r-${D})`);
    expect(await (notification as unknown as Tok).getAccessToken()).toBe(`at(r-${D})`);
    expect(refreshed).toEqual([`r-${D}`]);
  });
});
