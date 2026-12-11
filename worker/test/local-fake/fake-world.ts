// The provider contract tests' world (internal design notes,
// "Fidelity strategy" item 1, cards PG and PM): one in-process calendar-mocks
// fake carrying every module it ships, seeded with a Google client and an
// Entra application plus a few accounts on reserved test domains, and a raw
// sign-in that mints real fake tokens without touching any optical code (the
// identity providers get their own tests in identity.test.ts).
//
// Node-only: calendar-mocks ships TypeScript source and Node APIs, so this
// directory runs in the `local-fake` Node project (vitest.workspace.ts), never
// in the workers pool. worker/src never imports the fake (L14,
// test/providers/provider-boundary.test.ts).
import { ALL_MODULES, createFake, type Fake, type FetchLike } from "calendar-mocks";
import { googleRequestedScopes } from "../../src/auth/google-identity-provider";
import { microsoftRequestedScopes } from "../../src/auth/microsoft-identity-provider";
import type { ProviderName } from "../../src/providers/provider-name";

export const REDIRECT_URI = "https://scheduler.test/auth/callback";
export const GOOGLE_CLIENT = { id: "pg-client.apps.test", secret: "pg-client-secret" } as const;
export const ENTRA_APP = { id: "00000000-0000-4000-8000-0000000000c1", secret: "pm-app-secret" } as const;
export const TENANT = { id: "00000000-0000-4000-8000-0000000000a1", domain: "contoso.test" } as const;

/** The cast, per provider: A is the user under test, B a second account in
 *  the same domain/tenant (delegation principal, mail recipient). */
export const CAST = {
  google: { a: "alice@example.test", b: "bob@example.test" },
  microsoft: { a: "alice@contoso.test", b: "bob@contoso.test" },
} as const satisfies Record<ProviderName, { a: string; b: string }>;

export const PROVIDERS: readonly ProviderName[] = ["google", "microsoft"];

/** Every webhook the fake sends out, as the subscriber received it. */
export interface Delivered {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface World {
  fake: Fake;
  /** The fetch every provider class under test is handed. */
  fetch: FetchLike;
  delivered: Delivered[];
  /** Calls the fake's control plane (`/__fake/*`), JSON in and out. */
  control(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }>;
}

/** A fresh, seeded fake. The subscriber end of every webhook is this
 *  function: it records the delivery and answers Graph's validation
 *  handshake by echoing the token, as the worker's webhook route does. */
export async function createWorld(): Promise<World> {
  const delivered: Delivered[] = [];
  const outbound: FetchLike = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    delivered.push({
      url: req.url,
      method: req.method,
      headers: Object.fromEntries(req.headers),
      body: await req.text(),
    });
    const validation = url.searchParams.get("validationToken");
    if (validation !== null) return new Response(validation, { status: 200, headers: { "content-type": "text/plain" } });
    return new Response(null, { status: 202 });
  };
  const fake = createFake({ seed: "pg-pm-contract", modules: ALL_MODULES, outbound });
  const control: World["control"] = async (method, path, body) => {
    const res = await fake.handle(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { allowControl: true, caller: "test" },
    );
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const seeded = await control("POST", "/__fake/seed", {
    tenants: [{ id: TENANT.id, provider: "microsoft", kind: "entra", domain: TENANT.domain, displayName: "Contoso" }],
    accounts: [
      { provider: "microsoft", address: CAST.microsoft.a, tenant: TENANT.id, displayName: "Alice" },
      { provider: "microsoft", address: CAST.microsoft.b, tenant: TENANT.id, displayName: "Bob" },
    ],
    googleOAuth: {
      clients: [{ clientId: GOOGLE_CLIENT.id, clientSecret: GOOGLE_CLIENT.secret, type: "web", redirectUris: [REDIRECT_URI] }],
      accounts: [{ email: CAST.google.a, name: "Alice" }, { email: CAST.google.b, name: "Bob" }],
    },
    entra: {
      applications: [{
        clientId: ENTRA_APP.id, clientSecret: ENTRA_APP.secret, redirectUris: [REDIRECT_URI],
        signInAudience: "AzureADandPersonalMicrosoftAccount",
      }],
    },
  });
  if (seeded.status !== 200) throw new Error(`seed failed: ${seeded.status} ${JSON.stringify(seeded.json)}`);
  return { fake, fetch: fake.fetcher("optical"), delivered, control };
}

export interface SignedIn {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
}

/** The scopes optical asks for, with delegation on (the superset). */
export function opticalScopes(provider: ProviderName): string[] {
  return provider === "google"
    ? googleRequestedScopes({ delegationScopesEnabled: true })
    : microsoftRequestedScopes({ delegationScopesEnabled: true });
}

/** Signs `address` in through the fake's own authorize and token endpoints
 *  (next-sign-in, the redirect's code, the code exchange), raw: no optical
 *  code runs, so a broken identity provider can't mask a calendar finding. */
export async function signIn(world: World, provider: ProviderName, address: string): Promise<SignedIn> {
  const set = await world.control("PUT", "/__fake/next-sign-in", { address, provider });
  if (set.status !== 200) throw new Error(`next-sign-in failed: ${set.status} ${JSON.stringify(set.json)}`);
  const scope = opticalScopes(provider).join(" ");
  const authorize = provider === "google"
    ? new URL("https://accounts.google.com/o/oauth2/v2/auth")
    : new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  const clientId = provider === "google" ? GOOGLE_CLIENT.id : ENTRA_APP.id;
  const secret = provider === "google" ? GOOGLE_CLIENT.secret : ENTRA_APP.secret;
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("redirect_uri", REDIRECT_URI);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", scope);
  authorize.searchParams.set("state", "s");
  if (provider === "google") {
    authorize.searchParams.set("access_type", "offline");
    authorize.searchParams.set("prompt", "consent");
  }
  const redirect = await world.fetch(authorize.toString(), { redirect: "manual" });
  const location = redirect.headers.get("location");
  if (redirect.status !== 302 || !location) throw new Error(`authorize failed: ${redirect.status} ${await redirect.text()}`);
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error(`authorize gave no code: ${location}`);
  const tokenUrl = provider === "google"
    ? "https://oauth2.googleapis.com/token"
    : "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  const res = await world.fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: clientId, client_secret: secret, redirect_uri: REDIRECT_URI, grant_type: "authorization_code",
    }),
  });
  const body = (await res.json()) as { access_token?: string; refresh_token?: string; id_token?: string };
  if (!res.ok || !body.access_token || !body.refresh_token) throw new Error(`token exchange failed: ${res.status} ${JSON.stringify(body)}`);
  return { accessToken: body.access_token, refreshToken: body.refresh_token, idToken: body.id_token };
}

/** A TokenFetcher over a fixed access token (the fake's tokens live an hour
 *  on its clock, longer than any test). */
export const staticToken = (token: string) => async () => token;

/** The fake directory's immutable subject for an account (Google user id,
 *  Entra object id), read off the control plane rather than any token. */
export async function accountSubject(world: World, provider: ProviderName, address: string): Promise<string> {
  const state = await world.control("GET", "/__fake/state");
  const accounts = (state.json as { store: { directory: { accounts: Array<{ provider: string; address: string; subject: string }> } } })
    .store.directory.accounts;
  const hit = accounts.find((a) => a.provider === provider && a.address === address.toLowerCase());
  if (!hit) throw new Error(`no ${provider} account ${address} in the fake`);
  return hit.subject;
}

/** Adds accounts (and their module sections) to a seeded world. */
export async function seedMore(world: World, body: Record<string, unknown>): Promise<void> {
  const res = await world.control("POST", "/__fake/seed", body);
  if (res.status !== 200) throw new Error(`seed failed: ${res.status} ${JSON.stringify(res.json)}`);
}
