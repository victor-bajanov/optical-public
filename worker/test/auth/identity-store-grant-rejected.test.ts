// SR-50 (a): a refresh token the IdP has refused for good (Google
// invalid_grant; Entra invalid_grant / interaction_required, all thrown as
// RefreshGrantRejectedError) is wiped at once, so every consumer sees the
// known "wiped credential" state instead of refreshing a dead grant for ever.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  storeIdentityTokens, getAccessToken, dropCachedAccessToken, readCachedAccessToken, cacheAccessToken,
  hasRefreshCredential,
} from "../../src/auth/identity-store";
import { RefreshGrantRejectedError, type IdentityProvider } from "../../src/auth/identity-provider";

const S = "dead-grant@org.test";
const tokens = { refreshToken: "r-dead", accessToken: "a", expiresIn: 3600, scope: "s" };

function idpRefreshing(refresh: IdentityProvider["refreshAccessToken"]): IdentityProvider {
  return {
    scopes: [],
    authorizeUrl: () => { throw new Error("unused"); },
    exchangeCode: () => { throw new Error("unused"); },
    fetchIdentity: () => { throw new Error("unused"); },
    revokeGrant: async () => {},
    refreshAccessToken: refresh,
  };
}

const rejected = (code = "invalid_grant") =>
  new RefreshGrantRejectedError(code, `google refresh failed: {"error":"${code}"}`);

const row = () => env.DB.prepare(
  "SELECT length(refresh_token_encrypted) > 0 AS has_credential, provider_subject, hex(refresh_token_encrypted) AS enc FROM identity_tokens WHERE account_email = ?",
).bind(S).first<{ has_credential: number; provider_subject: string | null; enc: string }>();

let logs: unknown[][];

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM identity_tokens").run();
  await env.DB.prepare("DELETE FROM users").run();
  logs = [];
  for (const m of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a); });
  }
});

afterEach(() => { vi.restoreAllMocks(); });

describe("getAccessToken wipes a rejected grant exactly once, never a replaced one", () => {
  it("a RefreshGrantRejectedError wipes the credential, keeps provider_subject, drops the cache, logs, and rethrows the same error", async () => {
    await storeIdentityTokens(env, S, tokens, "google", "sub-dead");
    await dropCachedAccessToken(env, S);
    const err = rejected();
    let calls = 0;
    const idp = idpRefreshing(async () => {
      calls++;
      // A stale cache entry written mid-flight must not survive the wipe.
      await cacheAccessToken(env, S, "stale-at", 3600);
      throw err;
    });
    await expect(getAccessToken(env, idp, S)).rejects.toBe(err);
    expect(calls).toBe(1);
    const r = await row();
    expect(r?.has_credential).toBe(0);
    expect(r?.provider_subject).toBe("sub-dead");
    expect(await hasRefreshCredential(env, S)).toBe(false);
    expect(await readCachedAccessToken(env, S)).toBeNull();
    const line = logs.find((a) => a[0] === "identity_grant_rejected");
    expect(line).toEqual(["identity_grant_rejected", { provider: "google", code: "invalid_grant", wiped: true }]);
    expect(JSON.stringify(logs)).not.toContain(S);
  });

  it("Entra interaction_required is a rejection too (provider microsoft)", async () => {
    await storeIdentityTokens(env, S, tokens, "microsoft", "tid:oid");
    await dropCachedAccessToken(env, S);
    await expect(getAccessToken(env, idpRefreshing(async () => { throw rejected("interaction_required"); }), S))
      .rejects.toBeInstanceOf(RefreshGrantRejectedError);
    expect((await row())?.has_credential).toBe(0);
    expect(logs.find((a) => a[0] === "identity_grant_rejected"))
      .toEqual(["identity_grant_rejected", { provider: "microsoft", code: "interaction_required", wiped: true }]);
  });

  it("a token replaced between the read and the rejection (a sign-in) is not wiped", async () => {
    await storeIdentityTokens(env, S, tokens, "google", "sub-dead");
    await dropCachedAccessToken(env, S);
    const idp = idpRefreshing(async () => {
      await storeIdentityTokens(env, S, { ...tokens, refreshToken: "r-fresh" }, "google", "sub-dead");
      throw rejected();
    });
    const before = (await row())?.enc;
    await expect(getAccessToken(env, idp, S)).rejects.toBeInstanceOf(RefreshGrantRejectedError);
    const r = await row();
    expect(r?.has_credential).toBe(1);
    expect(r?.enc).not.toBe(before);
    expect(logs.find((a) => a[0] === "identity_grant_rejected"))
      .toEqual(["identity_grant_rejected", { provider: "google", code: "invalid_grant", wiped: false }]);
    // The new credential is live: the next refresh uses it.
    const seen: string[] = [];
    await dropCachedAccessToken(env, S);
    await getAccessToken(env, idpRefreshing(async (rt) => { seen.push(rt); return { accessToken: "ok", expiresIn: 3600 }; }), S);
    expect(seen).toEqual(["r-fresh"]);
  });

  it("a plain refresh failure (5xx) wipes nothing", async () => {
    await storeIdentityTokens(env, S, tokens, "google", "sub-dead");
    await dropCachedAccessToken(env, S);
    await expect(getAccessToken(env, idpRefreshing(async () => { throw new Error("google refresh failed: 503"); }), S))
      .rejects.toThrow(/503/);
    expect((await row())?.has_credential).toBe(1);
    expect(logs.find((a) => a[0] === "identity_grant_rejected")).toBeUndefined();
  });
});
