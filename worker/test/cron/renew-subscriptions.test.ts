import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runRenewSubscriptions } from "../../src/cron/renew-subscriptions";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { getCalendarSync } from "../../src/db/calendar-sync";
import { storeIdentityTokens, IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { ProviderDisabledError } from "../../src/index-providers";
import { logPseudonym } from "../../src/util/log-redact";
import type { Env } from "../../src/env";
import type { CredentialRoute } from "../../src/auth/credential-route";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const TEST_ENV = { ...env, OAUTH_ISSUER: "https://scheduler.test" };

// Seeds the stored grant too: a channel write needs one (casCalendarSyncChannel).
async function seedChannelRow(owner: string, expiresAt: string, channelId = `ch-${owner}`) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
  ).bind(owner, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", `sub-${owner}`).run();
  await env.DB.prepare(
    "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url) VALUES (?, 'primary', 'tok', ?, 'secret', ?, ?, 'https://scheduler.test/v1/webhook/google-calendar')",
  )
    .bind(owner, channelId, expiresAt, `res-${owner}`)
    .run();
}

describe("runRenewSubscriptions", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  it("renews expired and near-expiry channels and leaves fresh ones alone", async () => {
    const expired = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const fresh = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();
    await seedChannelRow("dead@org", expired, "ch-dead");
    await seedChannelRow("alive@org", fresh, "ch-alive");

    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());

    expect(result).toEqual({ checked: 2, renewed: 1, created: 0, create_failed: 0, failed: 0 });
    const deadRow = await getCalendarSync(env.DB, "dead@org", "primary");
    expect(deadRow?.channel_id).not.toBe("ch-dead");
    expect(deadRow?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/google-calendar");
    const aliveRow = await getCalendarSync(env.DB, "alive@org", "primary");
    expect(aliveRow?.channel_id).toBe("ch-alive");
  });

  it("one owner's failure does not abort the others", async () => {
    const expired = new Date(Date.now() - 3600 * 1000).toISOString();
    await seedChannelRow("boom@org", expired, "ch-boom");
    await seedChannelRow("ok@org", expired, "ch-ok");

    const result = await runRenewSubscriptions(TEST_ENV, new Date(), (subject) => {
      if (subject === "boom@org") {
        const cal = new MockCalendarProvider();
        cal.subscribeToChanges = async () => {
          throw new Error("google 500");
        };
        return cal;
      }
      return new MockCalendarProvider();
    });

    expect(result).toEqual({ checked: 2, renewed: 1, created: 0, create_failed: 0, failed: 1 });
    const okRow = await getCalendarSync(env.DB, "ok@org", "primary");
    expect(okRow?.channel_id).not.toBe("ch-ok");
  });

  it("skips rows that never had a push channel when the owner holds no stored grant", async () => {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token) VALUES ('feedonly@org', 'primary', 'tok')",
    ).run();

    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());

    expect(result).toEqual({ checked: 0, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    const row = await getCalendarSync(env.DB, "feedonly@org", "primary");
    expect(row?.channel_id).toBeNull();
  });

  it("is a no-op when calendar_sync is empty", async () => {
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());
    expect(result).toEqual({ checked: 0, renewed: 0, created: 0, create_failed: 0, failed: 0 });
  });

  it("resolves a microsoft subject to the microsoft provider and webhook callback", async () => {
    const msEnv = { ...TEST_ENV, MS_PROVIDER_ENABLED: "true", MICROSOFT_OAUTH_CLIENT_ID: "x", MICROSOFT_OAUTH_CLIENT_SECRET: "y" };
    await storeIdentityTokens(
      msEnv,
      "ms-owner@org",
      { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" },
      "microsoft",
    );
    const expired = new Date(Date.now() - 3600 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url) VALUES ('ms-owner@org', 'primary', 'tok', 'ch-ms', 'secret', ?, 'res-ms', 'https://scheduler.test/v1/webhook/google-calendar')",
    )
      .bind(expired)
      .run();

    const seenProviders: string[] = [];
    const result = await runRenewSubscriptions(msEnv, new Date(), (_subject, provider) => {
      seenProviders.push(provider);
      return new MockCalendarProvider();
    });

    expect(result).toEqual({ checked: 1, renewed: 1, created: 0, create_failed: 0, failed: 0 });
    expect(seenProviders).toEqual(["microsoft"]);
    const row = await getCalendarSync(env.DB, "ms-owner@org", "primary");
    expect(row?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/microsoft-calendar");
  });
});

// Card C (decision C, O14b #3): channel renewal is a cron acting for the
// owner (a watch/subscription call with their grant), so a delisted-but-not-
// offboarded owner's channel is NOT renewed while an allow-list is set. It
// lapses (Google ~7 d, Graph ~3 d), which also stops pushes for them. Safe
// to skip: the D1 row keeps channel_id, so once re-listed the very next
// daily run sees an expired channel and re-subscribes (rotate path).
describe("runRenewSubscriptions — delisted owner (card C)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  it("does not renew a delisted owner's channel (no provider built); a listed owner's still renews", async () => {
    const expired = new Date(Date.now() - 3600 * 1000).toISOString();
    await seedChannelRow("delisted@org", expired, "ch-delisted");
    await seedChannelRow("listed@org", expired, "ch-listed");
    const built: string[] = [];

    const result = await runRenewSubscriptions(
      { ...TEST_ENV, MEMBERSHIP_ALLOWLIST: "listed@org", OPERATOR_EMAIL: "" },
      new Date(),
      (subject) => {
        built.push(subject);
        return new MockCalendarProvider();
      },
    );

    expect(built).toEqual(["listed@org"]);
    expect(result).toEqual({ checked: 2, renewed: 1, created: 0, create_failed: 0, failed: 0 });
    expect((await getCalendarSync(env.DB, "delisted@org", "primary"))?.channel_id).toBe("ch-delisted");
    expect((await getCalendarSync(env.DB, "listed@org", "primary"))?.channel_id).not.toBe("ch-listed");
  });

  it("self-heals once re-listed: the lapsed channel is re-subscribed on the next run", async () => {
    const expired = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    await seedChannelRow("relisted@org", expired, "ch-lapsed");
    const result = await runRenewSubscriptions(
      { ...TEST_ENV, MEMBERSHIP_ALLOWLIST: "relisted@org", OPERATOR_EMAIL: "" },
      new Date(),
      () => new MockCalendarProvider(),
    );
    expect(result).toEqual({ checked: 1, renewed: 1, created: 0, create_failed: 0, failed: 0 });
    expect((await getCalendarSync(env.DB, "relisted@org", "primary"))?.channel_id).not.toBe("ch-lapsed");
  });
});

// Trial finding 1: nothing ever created a first channel (only an explicit
// subscribeWebhook did), so trial invitees never got webhook replans. The
// sweep now also creates a channel for every active user holding a stored
// grant who has none: no calendar_sync row, or a row with a NULL channel_id
// (sync-token only, or nulled by a provider switch).
describe("runRenewSubscriptions — creates missing channels (trial finding 1)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  async function seedGrant(subject: string, provider: "google" | "microsoft" = "google") {
    await storeIdentityTokens(
      TEST_ENV,
      subject,
      { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" },
      provider,
      `sub-${subject}`,
    );
  }

  it("creates a channel for a grant holder with no calendar_sync row", async () => {
    await seedGrant("new@org");
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());
    expect(result).toEqual({ checked: 1, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    const row = await getCalendarSync(env.DB, "new@org", "primary");
    expect(row?.channel_id).toMatch(/^mock-channel-/);
    expect(row?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/google-calendar");
  });

  it("creates a channel on a sync-token-only row and keeps its sync token", async () => {
    await seedGrant("synced@org");
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token) VALUES ('synced@org', 'primary', 'tok-1')",
    ).run();
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());
    expect(result).toEqual({ checked: 1, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    const row = await getCalendarSync(env.DB, "synced@org", "primary");
    expect(row?.channel_id).toMatch(/^mock-channel-/);
    expect(row?.next_sync_token).toBe("tok-1");
  });

  it("creates on the subject's own provider: a Microsoft grant gets the Microsoft webhook URL", async () => {
    await seedGrant("ms@org", "microsoft");
    const seen: string[] = [];
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), (_s, provider) => {
      seen.push(provider);
      return new MockCalendarProvider();
    });
    expect(result).toEqual({ checked: 1, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    expect(seen).toEqual(["microsoft"]);
    expect((await getCalendarSync(env.DB, "ms@org", "primary"))?.channel_callback_url)
      .toBe("https://scheduler.test/v1/webhook/microsoft-calendar");
  });

  it("renews and creates in one run, and never creates twice for an owner who already has a channel", async () => {
    await seedGrant("has@org");
    await seedChannelRow("has@org", new Date(Date.now() - 3600 * 1000).toISOString(), "ch-has");
    await seedGrant("none@org");
    const built: string[] = [];
    // One shared mock: each MockCalendarProvider numbers its channels from 1,
    // and calendar_sync.channel_id is UNIQUE.
    const cal = new MockCalendarProvider();
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), (subject) => {
      built.push(subject);
      return cal;
    });
    expect(result).toEqual({ checked: 2, renewed: 1, created: 1, create_failed: 0, failed: 0 });
    expect(built.sort()).toEqual(["has@org", "none@org"]);
  });

  it("leaves a fresh channel alone and does not count it as created", async () => {
    await seedGrant("fresh@org");
    await seedChannelRow("fresh@org", new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString(), "ch-fresh");
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());
    expect(result).toEqual({ checked: 1, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect((await getCalendarSync(env.DB, "fresh@org", "primary"))?.channel_id).toBe("ch-fresh");
  });

  it("skips a deactivated user even if a grant row survived", async () => {
    await seedGrant("gone@org");
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = 'gone@org'").run();
    const built: string[] = [];
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), (s) => {
      built.push(s);
      return new MockCalendarProvider();
    });
    expect(built).toEqual([]);
    expect(result).toEqual({ checked: 0, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect(await getCalendarSync(env.DB, "gone@org", "primary")).toBeNull();
  });

  it("skips a delisted grant holder while an allow-list is set (no provider built, counted in checked only)", async () => {
    await seedGrant("delisted@org");
    await seedGrant("listed@org");
    const built: string[] = [];
    const result = await runRenewSubscriptions(
      { ...TEST_ENV, MEMBERSHIP_ALLOWLIST: "listed@org", OPERATOR_EMAIL: "" },
      new Date(),
      (s) => {
        built.push(s);
        return new MockCalendarProvider();
      },
    );
    expect(built).toEqual(["listed@org"]);
    expect(result).toEqual({ checked: 2, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    expect(await getCalendarSync(env.DB, "delisted@org", "primary")).toBeNull();
  });

  it("one owner's create failure does not abort the others and is counted as create_failed, not failed", async () => {
    await seedGrant("boom@org");
    await seedGrant("ok@org");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), (subject) => {
      const cal = new MockCalendarProvider();
      if (subject === "boom@org") {
        cal.subscribeToChanges = async () => {
          throw new Error("google 403");
        };
      }
      return cal;
    });
    expect(result).toEqual({ checked: 2, renewed: 0, created: 1, create_failed: 1, failed: 0 });
    expect(err).toHaveBeenCalledWith("subscription-create failed", {
      subject: await logPseudonym(TEST_ENV as Env, "boom@org"),
      error: "Error: google 403",
    });
    expect(JSON.stringify(err.mock.calls)).not.toContain("boom@org");
    expect((await getCalendarSync(env.DB, "ok@org", "primary"))?.channel_id).toMatch(/^mock-channel-/);
    err.mockRestore();
  });

  // Security F3: both per-owner failure lines carry a keyed pseudonym, never
  // the subject (an email), and only the first line of the error, capped.
  for (const pass of ["renewal", "create"] as const) {
    it(`the subscription-${pass} failed line carries a pseudonym and a capped one-line error, never the email`, async () => {
      if (pass === "renewal") await seedChannelRow("leak@org", new Date(Date.now() - 3600 * 1000).toISOString());
      else await seedGrant("leak@org");
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await runRenewSubscriptions(TEST_ENV, new Date(), () => {
        const cal = new MockCalendarProvider();
        cal.subscribeToChanges = async () => {
          throw new Error(`google 400 ${"y".repeat(300)}\nrequest body: {"id":"leak@org"}`);
        };
        return cal;
      });
      const calls = err.mock.calls.filter(([msg]) => msg === `subscription-${pass} failed`);
      expect(calls).toHaveLength(1);
      const fields = calls[0]![1] as { subject: string; error: string };
      expect(fields.subject).toMatch(/^subj:[0-9a-f]{64}$/);
      expect(fields.subject).toBe(await logPseudonym(TEST_ENV as Env, "leak@org"));
      expect(fields.error.length).toBe(200);
      expect(fields.error.startsWith("Error: google 400 yyy")).toBe(true);
      expect(JSON.stringify(err.mock.calls)).not.toContain("leak@org");
      err.mockRestore();
    });
  }

  // Review: errors such as identity-store's "no identity tokens for <subject>"
  // carry the address in their text, so the error is redacted too.
  for (const pass of ["renewal", "create"] as const) {
    it(`the subscription-${pass} failed error has the subject replaced by its pseudonym`, async () => {
      if (pass === "renewal") await seedChannelRow("named@org", new Date(Date.now() - 3600 * 1000).toISOString());
      else await seedGrant("named@org");
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await runRenewSubscriptions(TEST_ENV, new Date(), () => {
        throw new Error("no identity tokens for Named@Org");
      });
      const fields = err.mock.calls.find(([m]) => m === `subscription-${pass} failed`)![1] as { error: string };
      const p = await logPseudonym(TEST_ENV as Env, "named@org");
      expect(fields.error).toBe(`Error: no identity tokens for ${p}`);
      expect(JSON.stringify(err.mock.calls).toLowerCase()).not.toContain("named@org");
      err.mockRestore();
    });
  }

  it("a disabled provider (Microsoft kill switch) is skipped, not failed: the switch is deliberate", async () => {
    await seedGrant("ms-off@org", "microsoft");
    const result = await runRenewSubscriptions(TEST_ENV, new Date(), () => {
      throw new ProviderDisabledError();
    });
    expect(result).toEqual({ checked: 1, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect(await getCalendarSync(env.DB, "ms-off@org", "primary")).toBeNull();
  });

  it("logs the summary with the created count", async () => {
    await seedGrant("new@org");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await runRenewSubscriptions(TEST_ENV, new Date(), () => new MockCalendarProvider());
    expect(info).toHaveBeenCalledWith("subscription_renewal", { checked: 1, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    info.mockRestore();
  });
});

// Delegated access, card T5 test 4 (plan §4.6, §4.8, decision 27): the RENEW
// pass resolves each row's credential route instead of joining identity_tokens
// on the owner (which read "google" for a credential-less principal); the
// CREATE pass also picks up active principals with an active delegation and
// no channel, Microsoft included (push first). A delisted delegate is never
// used (delisted_skip {path: "delegated_transport"}) and the principal is
// skipped, not failed. A subscription the provider refuses puts the principal
// in poll mode (delegation_poll_fallback, not a failure); an access denial is
// re-verified before anything flips.
describe("runRenewSubscriptions — delegated transport (card T5)", () => {
  const P = "exec@org";
  const D = "asst@org";
  const G_DELEGATION = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
  const MS_DELEGATION = ["Calendars.ReadWrite", ...DELEGATION_SCOPES.microsoft].join(" ");
  const ON = { ...TEST_ENV, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
  const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true", MICROSOFT_OAUTH_CLIENT_ID: "x", MICROSOFT_OAUTH_CLIENT_SECRET: "y" } as Env;

  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  afterEach(() => {
    __setDiscoveryDepsForTests(null);
    vi.restoreAllMocks();
  });

  async function seedPair(provider: "google" | "microsoft" = "google") {
    const e = provider === "microsoft" ? MS_ON : ON;
    await upsertUser(env.DB, P);
    await upsertUser(env.DB, D);
    await storeIdentityTokens(e, D, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: provider === "microsoft" ? MS_DELEGATION : G_DELEGATION }, provider, `sub-${D}`);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider, calendarTarget: P, accessRole: provider === "microsoft" ? "write" : "writer" });
    // D's OWN calendar already has a fresh channel: D is in the RENEW pass
    // (checked, left alone), so the counts below are about P.
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url) VALUES (?, 'primary', 'ch-own-d', 's', ?, 'r', ?)",
    ).bind(D, new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString(),
      `https://scheduler.test/v1/webhook/${provider === "microsoft" ? "microsoft" : "google"}-calendar`).run();
  }
  async function seedDelegatedChannel(expiresAt: string, callback = "https://scheduler.test/v1/webhook/google-calendar") {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject) VALUES (?, 'primary', 'tok', 'ch-d', 'secret', ?, 'res-d', ?, ?)",
    ).bind(P, expiresAt, callback, D).run();
  }

  it("RENEW: a credential-less principal's delegate-armed channel renews through the delegate's route", async () => {
    await seedPair();
    await seedDelegatedChannel(new Date(Date.now() - 3600 * 1000).toISOString());
    const routes: CredentialRoute[] = [];
    const result = await runRenewSubscriptions(ON, new Date(), (_s, _p, route) => {
      routes.push(route!);
      return new MockCalendarProvider();
    });
    expect(result).toEqual({ checked: 2, renewed: 1, created: 0, create_failed: 0, failed: 0 });
    expect(routes).toContainEqual({ kind: "delegated", credentialSubject: D, provider: "google", calendarTarget: P });
    const row = await getCalendarSync(env.DB, P, "primary");
    expect(row?.channel_id).not.toBe("ch-d");
    expect(row?.credential_subject).toBe(D);
  });

  it("CREATE: an active principal with an active Google delegation and no channel gets one armed by the delegate", async () => {
    await seedPair();
    const result = await runRenewSubscriptions(ON, new Date(), () => new MockCalendarProvider());
    expect(result).toEqual({ checked: 2, renewed: 0, created: 1, create_failed: 0, failed: 0 });
    const row = await getCalendarSync(env.DB, P, "primary");
    expect(row?.credential_subject).toBe(D);
    expect(row?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/google-calendar");
  });

  it("CREATE: a Microsoft delegated principal subscribes too (decision 27), on the Microsoft webhook", async () => {
    await seedPair("microsoft");
    const providers: string[] = [];
    const result = await runRenewSubscriptions(MS_ON, new Date(), (_s, provider) => {
      providers.push(provider);
      return new MockCalendarProvider();
    });
    expect(result.created).toBe(1);
    expect(providers).toEqual(["microsoft", "microsoft"]); // D's own (fresh) + P's through D
    expect((await getCalendarSync(env.DB, P, "primary"))?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/microsoft-calendar");
  });

  it("flag off: a delegated principal is neither renewed through the delegate nor created", async () => {
    await seedPair();
    const built = vi.fn((s: string) => { expect(s).toBe(D); return new MockCalendarProvider(); });
    const result = await runRenewSubscriptions({ ...TEST_ENV, DELEGATION_ENABLED: "false" } as Env, new Date(), built);
    expect(result).toEqual({ checked: 1, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect(await getCalendarSync(env.DB, P, "primary")).toBeNull();
  });

  it("kill switch: with the flag off, a delegate-armed channel of a principal holding no grant is a credential-missing skip, not a failure", async () => {
    await seedPair();
    await seedDelegatedChannel(new Date(Date.now() - 3600 * 1000).toISOString());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRenewSubscriptions({ ...TEST_ENV, DELEGATION_ENABLED: "false" } as Env, new Date(), (s) => {
      const cal = new MockCalendarProvider();
      if (s === P) cal.subscribeToChanges = async () => { throw new IdentityCredentialMissingError(); };
      return cal;
    });
    expect(result.failed).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("credential_missing_skip", { path: "subscription_renewal", reason: "identity_credential_missing" });
  });

  it.each(["RENEW", "CREATE"] as const)("%s: a delisted delegate is skipped with delisted_skip {path: delegated_transport}, not failed", async (pass) => {
    await seedPair();
    if (pass === "RENEW") await seedDelegatedChannel(new Date(Date.now() - 3600 * 1000).toISOString());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const built = vi.fn(() => new MockCalendarProvider());
    const result = await runRenewSubscriptions({ ...ON, MEMBERSHIP_ALLOWLIST: P } as Env, new Date(), built);
    expect(built).not.toHaveBeenCalled(); // D's own is skipped as delisted too
    expect(result.failed).toBe(0);
    expect(result.create_failed).toBe(0);
    expect(info.mock.calls).toContainEqual(["delisted_skip", { path: "delegated_transport" }]);
    if (pass === "RENEW") expect((await getCalendarSync(env.DB, P, "primary"))?.channel_id).toBe("ch-d");
  });

  it("a refused Microsoft subscription is poll mode: logged without the address, not a failure", async () => {
    await seedPair("microsoft");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRenewSubscriptions(MS_ON, new Date(), () => {
      const cal = new MockCalendarProvider();
      cal.subscribeToChanges = async () => { throw new Error(`Graph subscribe failed: 403 {"error":{"code":"ExtensionError","message":"${P}"}}`); };
      return cal;
    });
    expect(result).toEqual({ checked: 2, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect(info.mock.calls).toContainEqual(["delegation_poll_fallback", { provider: "microsoft", reason: "http_403" }]);
    expect(JSON.stringify(info.mock.calls)).not.toContain(P);
    expect(error).not.toHaveBeenCalled();
  });

  it("an access denial on the delegated subscribe is re-verified first; a lost share flips the row access_lost", async () => {
    await seedPair();
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "not_found" }), list: async () => [] }),
      notify: async () => {},
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const result = await runRenewSubscriptions(ON, new Date(), () => {
      const cal = new MockCalendarProvider();
      cal.subscribeToChanges = async () => { throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D }); };
      return cal;
    });
    expect(result.create_failed).toBe(0);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
  });

  it("an access denial whose re-verify still finds write access leaves the delegation active", async () => {
    await seedPair();
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null }), list: async () => [] }),
      notify: async () => {},
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await runRenewSubscriptions(ON, new Date(), () => {
      const cal = new MockCalendarProvider();
      cal.subscribeToChanges = async () => { throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D }); };
      return cal;
    });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });
});

// Simplify W2 item 1: with DELEGATION_ENABLED off, the renew pass reads each
// owner's provider off the listing (as before delegated access) and builds the
// calendar for the route it already has, so a fresh channel costs no
// identity_tokens read per owner. The real factories run (no seam): a fresh
// channel makes no provider call.
describe("runRenewSubscriptions: no per-owner provider read with the flag off", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  it("renews two fresh channels with identity_tokens read only by the two listings", async () => {
    const fresh = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();
    await seedChannelRow("a@org", fresh);
    await seedChannelRow("b@org", fresh);
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const result = await runRenewSubscriptions({ ...TEST_ENV, DB: db } as Env, new Date());
    expect(result).toEqual({ checked: 2, renewed: 0, created: 0, create_failed: 0, failed: 0 });
    expect(sql.filter((q) => q.includes("identity_tokens"))).toHaveLength(2);
  });
});
