// Provider contract tests, identity (cards PG and PM): the REAL
// GoogleIdentityProvider and MicrosoftIdentityProvider against the fake's
// OAuth and Entra modules. Sign-in (authorizeUrl → the fake's redirect →
// exchangeCode), the identity a sign-in anchors on (Google userinfo `id`;
// Entra `tid:oid`, with `email` only when `xms_edov` attests it, else the
// UPN), refresh (Google keeps its refresh token, Entra rotates), and the
// refused refresh that must surface as RefreshGrantRejectedError, the type
// core code checks (identity-provider.ts).
//
// The identity providers take no `fetch` option: they call the global. So
// the global is the fake for each test here (vi.stubGlobal), which changes
// nothing under worker/src (decision L2).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { vi } from "vitest";
import { GoogleIdentityProvider } from "../../src/auth/google-identity-provider";
import { MicrosoftIdentityProvider } from "../../src/auth/microsoft-identity-provider";
import { RefreshGrantRejectedError, type IdentityProvider } from "../../src/auth/identity-provider";
import type { ProviderName } from "../../src/providers/provider-name";
import {
  CAST, ENTRA_APP, GOOGLE_CLIENT, PROVIDERS, REDIRECT_URI, TENANT,
  accountSubject, createWorld, seedMore, type World,
} from "./fake-world";

const CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

const build: Record<ProviderName, () => IdentityProvider> = {
  google: () => new GoogleIdentityProvider({
    clientId: GOOGLE_CLIENT.id, clientSecret: GOOGLE_CLIENT.secret, delegationScopesEnabled: true,
  }),
  microsoft: () => new MicrosoftIdentityProvider({
    clientId: ENTRA_APP.id, clientSecret: ENTRA_APP.secret, tenant: "common", delegationScopesEnabled: true,
  }),
};

/** Revokes every grant `address` holds, through the fake's control plane. */
const revokeAll: Record<ProviderName, (world: World, address: string) => Promise<void>> = {
  google: async (world, address) => {
    const r = await world.control("POST", "/__fake/google/oauth/revoke-grants", { address });
    expect(r.status).toBe(200);
  },
  microsoft: async (world, address) => {
    const r = await world.control("POST", "/__fake/entra/revoke", { address });
    expect(r.status).toBe(200);
  },
};

let world: World;

beforeEach(async () => {
  world = await createWorld();
  vi.stubGlobal("fetch", world.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The whole browser leg, headless: optical's own authorize URL, answered by
 *  the fake as `address` (next sign-in), then optical's code exchange. */
async function signInVia(idp: IdentityProvider, provider: ProviderName, address: string) {
  const set = await world.control("PUT", "/__fake/next-sign-in", { address, provider });
  expect(set.status).toBe(200);
  const res = await world.fetch(idp.authorizeUrl({ state: "st-1", redirectUri: REDIRECT_URI }), { redirect: "manual" });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get("location")!);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT_URI);
  expect(back.searchParams.get("state")).toBe("st-1");
  const code = back.searchParams.get("code");
  expect(code).toBeTruthy();
  return idp.exchangeCode(code!, REDIRECT_URI);
}

describe.each(PROVIDERS)("IdentityProvider sign-in and refresh against the fake (%s)", (provider) => {
  it("authorize redirects back with a code, and the exchange yields an access and a refresh token granting every requested scope", async () => {
    const idp = build[provider]();
    const t = await signInVia(idp, provider, CAST[provider].a);
    expect(t.accessToken).toBeTruthy();
    expect(t.refreshToken).toBeTruthy();
    expect(t.expiresIn).toBeGreaterThan(0);
    // The callback's scope check (auth/scope-check.ts) refuses a partial grant;
    // the fake must grant what optical asks for, as the live IdPs do on a full consent.
    // Entra answers Graph permissions short-form and leaves out the OIDC ones.
    const granted = new Set(t.scope.split(" ").map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//, "")));
    const wanted = idp.scopes
      .filter((s) => !["openid", "profile", "email", "offline_access"].includes(s))
      .map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//, ""));
    for (const s of wanted) expect(granted, s).toContain(s);
  });

  it("fetchIdentity names the signed-in address and anchors on the provider's immutable subject", async () => {
    const idp = build[provider]();
    const a = await signInVia(idp, provider, CAST[provider].a);
    const who = await idp.fetchIdentity(a.accessToken, { idToken: a.idToken });
    expect(who.email).toBe(CAST[provider].a);
    const subject = await accountSubject(world, provider, CAST[provider].a);
    expect(who.providerSubject).toBe(provider === "microsoft" ? `${TENANT.id}:${subject}` : subject);

    const b = await signInVia(idp, provider, CAST[provider].b);
    const whoB = await idp.fetchIdentity(b.accessToken, { idToken: b.idToken });
    expect(whoB.email).toBe(CAST[provider].b);
    expect(whoB.providerSubject).not.toBe(who.providerSubject);
  });

  it("refreshAccessToken mints a working access token", async () => {
    const idp = build[provider]();
    const t = await signInVia(idp, provider, CAST[provider].a);
    const r = await idp.refreshAccessToken(t.refreshToken!);
    expect(r.accessToken).toBeTruthy();
    expect(r.accessToken).not.toBe(t.accessToken);
    expect(r.expiresIn).toBeGreaterThan(0);
  });

  it("a refresh against a revoked grant is RefreshGrantRejectedError(invalid_grant), the type core code wipes the grant on", async () => {
    const idp = build[provider]();
    const t = await signInVia(idp, provider, CAST[provider].a);
    await revokeAll[provider](world, CAST[provider].a);
    const err = await idp.refreshAccessToken(t.refreshToken!).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RefreshGrantRejectedError);
    expect((err as RefreshGrantRejectedError).oauthError).toBe("invalid_grant");
  });

  it("a refresh refused for any other reason (a wrong client secret) stays a plain Error", async () => {
    const idp = build[provider]();
    const t = await signInVia(idp, provider, CAST[provider].a);
    const wrong = provider === "google"
      ? new GoogleIdentityProvider({ clientId: GOOGLE_CLIENT.id, clientSecret: "not-the-secret" })
      : new MicrosoftIdentityProvider({ clientId: ENTRA_APP.id, clientSecret: "not-the-secret", tenant: "common" });
    const err = await wrong.refreshAccessToken(t.refreshToken!).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RefreshGrantRejectedError);
  });
});

describe("GoogleIdentityProvider specifics against the fake", () => {
  it("a refresh keeps the refresh token (Google never rotates)", async () => {
    const idp = build.google();
    const t = await signInVia(idp, "google", CAST.google.a);
    const r = (await idp.refreshAccessToken(t.refreshToken!)) as { refreshToken?: string };
    expect(r.refreshToken).toBeUndefined();
    // The same refresh token keeps working.
    await expect(idp.refreshAccessToken(t.refreshToken!)).resolves.toMatchObject({ accessToken: expect.any(String) });
  });

  it("the refreshed access token reads the same identity", async () => {
    const idp = build.google();
    const t = await signInVia(idp, "google", CAST.google.a);
    const r = await idp.refreshAccessToken(t.refreshToken!);
    const who = await idp.fetchIdentity(r.accessToken);
    expect(who.email).toBe(CAST.google.a);
  });

  it("an unverified email is refused (fail closed)", async () => {
    await seedMore(world, { googleOAuth: { accounts: [{ email: "unverified@example.test", verifiedEmail: false }] } });
    const idp = build.google();
    const t = await signInVia(idp, "google", "unverified@example.test");
    await expect(idp.fetchIdentity(t.accessToken)).rejects.toThrow("unverified_email");
  });

  it("revokeGrant revokes the whole grant upstream, and revoking it again is still success", async () => {
    const idp = build.google();
    const t = await signInVia(idp, "google", CAST.google.a);
    await expect(idp.revokeGrant(t.refreshToken!)).resolves.toBeUndefined();
    const err = await idp.refreshAccessToken(t.refreshToken!).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RefreshGrantRejectedError);
    await expect(idp.revokeGrant(t.refreshToken!)).resolves.toBeUndefined();
  });
});

describe("MicrosoftIdentityProvider specifics against the fake", () => {
  const MAIL_TENANT_ACCOUNTS = [
    // Attested mail (xms_edov true) that differs from the UPN: the mail wins.
    { provider: "microsoft", address: "carol@contoso.test", tenant: TENANT.id, displayName: "Carol",
      attributes: { mail: "carol.mail@contoso.test", xmsEdov: true } },
    // Unattested mail (no xms_edov claim): the UPN, never the mail (nOAuth).
    { provider: "microsoft", address: "dave@contoso.test", tenant: TENANT.id, displayName: "Dave",
      attributes: { mail: "victim@example.test", xmsEdov: null } },
    // A personal account (MSA): the consumer tenant, the address as UPN.
    { provider: "microsoft", address: "erin@outlook.test", displayName: "Erin", attributes: { msa: true } },
  ];

  beforeEach(async () => {
    await seedMore(world, { accounts: MAIL_TENANT_ACCOUNTS });
  });

  it("a refresh rotates the refresh token", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", CAST.microsoft.a);
    const r = await idp.refreshAccessToken(t.refreshToken!);
    expect(r.refreshToken).toBeTruthy();
    expect(r.refreshToken).not.toBe(t.refreshToken);
    // The rotated token is itself refreshable.
    await expect(idp.refreshAccessToken(r.refreshToken!)).resolves.toMatchObject({ accessToken: expect.any(String) });
  });

  it("email comes from the id_token's email claim only when xms_edov attests it", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", "carol@contoso.test");
    const who = await idp.fetchIdentity(t.accessToken, { idToken: t.idToken });
    expect(who.email).toBe("carol.mail@contoso.test");
    expect(who.providerSubject).toBe(`${TENANT.id}:${await accountSubject(world, "microsoft", "carol@contoso.test")}`);
  });

  it("without xms_edov the identity is the UPN, never the unattested mail", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", "dave@contoso.test");
    const who = await idp.fetchIdentity(t.accessToken, { idToken: t.idToken });
    expect(who.email).toBe("dave@contoso.test");
  });

  it("a personal account anchors on the consumer tenant and its own address", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", "erin@outlook.test");
    const who = await idp.fetchIdentity(t.accessToken, { idToken: t.idToken });
    expect(who.email).toBe("erin@outlook.test");
    expect(who.providerSubject).toBe(`${CONSUMER_TENANT}:${await accountSubject(world, "microsoft", "erin@outlook.test")}`);
  });

  it("fetchIdentity refuses an id_token minted for another application", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", CAST.microsoft.a);
    const other = new MicrosoftIdentityProvider({ clientId: "00000000-0000-4000-8000-0000000000c2", clientSecret: "x" });
    await expect(other.fetchIdentity(t.accessToken, { idToken: t.idToken })).rejects.toThrow("id_token_aud_mismatch");
  });

  it("revokeGrant is a deliberate no-op: it never calls Entra", async () => {
    const idp = build.microsoft();
    const t = await signInVia(idp, "microsoft", CAST.microsoft.a);
    const before = (await world.control("GET", "/__fake/journal")).json as { lastSeq: number };
    await expect(idp.revokeGrant(t.refreshToken!)).resolves.toBeUndefined();
    const after = (await world.control("GET", "/__fake/journal")).json as { lastSeq: number };
    expect(after.lastSeq).toBe(before.lastSeq);
    // So the grant still refreshes.
    await expect(idp.refreshAccessToken(t.refreshToken!)).resolves.toMatchObject({ accessToken: expect.any(String) });
  });
});
