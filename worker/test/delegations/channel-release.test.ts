// Delegated access, card T8 (plan §4.2 scenario E, §4.9, invariant 6): a
// channel a delegate's credential armed on a principal's calendar is stopped
// with that same credential and then forgotten (channel columns, sync token
// and credential_subject nulled), so the next renewal or poll tick arms the
// principal afresh through whatever route is left. Used where a delegation
// flips access_lost and by the offboard pre-step.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { releaseChannelsArmedBy, type ReleaseViaCredential } from "../../src/delegations/channel-release";
import type { Env } from "../../src/env";
import { dropCachedAccessToken, IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const P2 = "exec2@org.test";
const D = "asst@org.test";
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

async function channel(owner: string, id: string | null, credential: string | null) {
  await env.DB.prepare(
    `INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
     VALUES (?, 'primary', 'sync-tok', ?, 'tok', '2099-01-01T00:00:00Z', ?, 'https://cb', ?)`,
  ).bind(owner, id, id === null ? null : `res-${id}`, credential).run();
}

const row = (owner: string) =>
  env.DB.prepare("SELECT channel_id, next_sync_token, credential_subject FROM calendar_sync WHERE owner_subject = ?")
    .bind(owner).first<{ channel_id: string | null; next_sync_token: string | null; credential_subject: string | null }>();

function recordingVia() {
  const stops: Array<{ owner: string; credential: string; channelId: string; resourceId: string }> = [];
  const via: ReleaseViaCredential = async (_e, owner, credential) => ({
    stopChannel: async (channelId, resourceId) => { stops.push({ owner, credential, channelId, resourceId }); },
  });
  return { stops, via };
}

beforeEach(async () => {
  for (const t of ["delegations", "calendar_sync", "audit_log", "users", "identity_tokens"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("releaseChannelsArmedBy", () => {
  it("only the named principal's row when an owner is given; the delegate's own row is never touched", async () => {
    await channel(P, "chan-p", D);
    await channel(P2, "chan-p2", D);
    await channel(D, "chan-d", null);
    const { stops, via } = recordingVia();
    expect(await releaseChannelsArmedBy(ON, D, { owner: P, viaCredential: via })).toEqual({ released: 1, stopFailed: 0 });
    expect(stops).toEqual([{ owner: P, credential: D, channelId: "chan-p", resourceId: "res-chan-p" }]);
    expect(await row(P)).toEqual({ channel_id: null, next_sync_token: null, credential_subject: null });
    expect((await row(P2))?.channel_id).toBe("chan-p2");
    expect((await row(D))?.channel_id).toBe("chan-d");
  });

  it("a channel-less row D's credential read (poll mode) has its sync token and credential forgotten, with no stop", async () => {
    await channel(P, null, D);
    const { stops, via } = recordingVia();
    expect(await releaseChannelsArmedBy(ON, D, { viaCredential: via })).toEqual({ released: 1, stopFailed: 0 });
    expect(stops).toEqual([]);
    expect(await row(P)).toEqual({ channel_id: null, next_sync_token: null, credential_subject: null });
  });

  it("a channel a concurrent rotation armed while the stop was in flight is left alone", async () => {
    await channel(P, "chan-p", D);
    const via: ReleaseViaCredential = async () => ({
      stopChannel: async () => {
        await env.DB.prepare("UPDATE calendar_sync SET channel_id = 'chan-new' WHERE owner_subject = ?").bind(P).run();
      },
    });
    expect(await releaseChannelsArmedBy(ON, D, { viaCredential: via })).toEqual({ released: 0, stopFailed: 0 });
    expect((await row(P))?.channel_id).toBe("chan-new");
  });

  // SR-50: a delegate whose grant was rejected and wiped can't stop its own
  // channel; the stop is counted failed and the row is still forgotten.
  it("a wiped credential (IdentityCredentialMissingError, real default route) still clears the row", async () => {
    await upsertUser(env.DB, D);
    await env.DB.prepare(
      `INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject)
       VALUES (?, X'', 's', '2026-01-01T00:00:00Z', 'google', 'sub-d')`,
    ).bind(D).run();
    await dropCachedAccessToken(env, D);
    await channel(P, "chan-p", D);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in this test"); }));
    try {
      expect(await releaseChannelsArmedBy(ON, D, { owner: P })).toEqual({ released: 1, stopFailed: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(warn).toHaveBeenCalledWith("delegation_channel_stop_failed", { error: "IdentityCredentialMissingError" });
    expect(await row(P)).toEqual({ channel_id: null, next_sync_token: null, credential_subject: null });
  });

  it("an IdentityCredentialMissingError from the credential lookup itself is tolerated the same way", async () => {
    await channel(P, "chan-p", D);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const via: ReleaseViaCredential = async () => { throw new IdentityCredentialMissingError(); };
    expect(await releaseChannelsArmedBy(ON, D, { viaCredential: via })).toEqual({ released: 1, stopFailed: 1 });
    expect((await row(P))?.channel_id).toBeNull();
  });
});
