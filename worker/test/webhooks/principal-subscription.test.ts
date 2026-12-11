// Delegated access, card T5 (plan §4.6, decision 27, invariant 6): every
// channel is armed through the principal's credential route, resolved once,
// and the row records that credential. Covers the two discovery hooks
// (bootstrap arms, a moved calendar_target rotates), the no-route skip and
// poll-mode fallback when a delegated subscription is refused.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  armBootstrappedPrincipal,
  ensurePrincipalSubscription,
  rotateMovedTarget,
} from "../../src/webhooks/principal-subscription";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { getCalendarSync } from "../../src/db/calendar-sync";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { CredentialRoute } from "../../src/auth/credential-route";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org";
const D = "asst@org";
const ON = { ...env, OAUTH_ISSUER: "https://scheduler.test", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true", MICROSOFT_OAUTH_CLIENT_ID: "x", MICROSOFT_OAUTH_CLIENT_SECRET: "y" } as Env;
const G_DELEGATION = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const MS_DELEGATION = ["Calendars.ReadWrite", ...DELEGATION_SCOPES.microsoft].join(" ");

async function seedPair(provider: "google" | "microsoft" = "google") {
  await upsertUser(env.DB, P);
  await upsertUser(env.DB, D);
  await storeIdentityTokens(provider === "microsoft" ? MS_ON : ON, D,
    { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: provider === "microsoft" ? MS_DELEGATION : G_DELEGATION }, provider, `sub-${D}`);
  await upsertDiscovered(env.DB, { owner: P, delegate: D, provider, calendarTarget: P, accessRole: provider === "microsoft" ? "write" : "writer" });
}

beforeEach(async () => {
  for (const t of ["calendar_sync", "identity_tokens", "delegations", "users", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
});
afterEach(() => {
  __setDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

describe("armBootstrappedPrincipal (discovery's post-bootstrap hook)", () => {
  it("arms a never-signed-in principal's channel through the delegate's route and records the delegate", async () => {
    await seedPair();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const routes: CredentialRoute[] = [];
    await armBootstrappedPrincipal(ON, P, D, { makeCalendar: (_o, _p, r) => { routes.push(r); return new MockCalendarProvider(); } });
    expect(routes).toEqual([{ kind: "delegated", credentialSubject: D, provider: "google", calendarTarget: P }]);
    const row = await getCalendarSync(env.DB, P, "primary");
    expect(row?.credential_subject).toBe(D);
    expect(row?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/google-calendar");
  });

  it("a Microsoft delegate subscribes on the Microsoft webhook (push first, decision 27)", async () => {
    await seedPair("microsoft");
    vi.spyOn(console, "info").mockImplementation(() => {});
    await armBootstrappedPrincipal(MS_ON, P, D, { makeCalendar: () => new MockCalendarProvider() });
    expect((await getCalendarSync(env.DB, P, "primary"))?.channel_callback_url).toBe("https://scheduler.test/v1/webhook/microsoft-calendar");
  });
});

describe("rotateMovedTarget (discovery's onCalendarTargetMoved hook)", () => {
  async function seedRow(credential: string | null) {
    const fresh = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject) VALUES (?, 'primary', 'tok-old', 'ch-old', 's', ?, 'res-old', 'https://scheduler.test/v1/webhook/google-calendar', ?)",
    ).bind(P, fresh, credential).run();
  }

  it("rotates a fresh channel this delegate armed and nulls its sync token", async () => {
    await seedPair();
    await seedRow(D);
    const cal = new MockCalendarProvider();
    const r = await rotateMovedTarget(ON, P, D, { makeCalendar: () => cal });
    expect(r?.subscribed).toBe(true);
    expect(cal.getStoppedChannels()).toEqual([{ channelId: "ch-old", resourceId: "res-old" }]);
    const row = await getCalendarSync(env.DB, P, "primary");
    expect(row?.channel_id).toMatch(/^mock-channel-/);
    expect(row?.next_sync_token).toBeNull();
    expect(row?.credential_subject).toBe(D);
  });

  it("a channel-less (poll-mode) row of this delegate: the token is nulled even when the subscribe is refused", async () => {
    await seedPair("microsoft");
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, credential_subject) VALUES (?, 'primary', 'delta-old', ?)",
    ).bind(P, D).run();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const cal = new MockCalendarProvider();
    cal.subscribeToChanges = async () => { throw new Error("Graph subscribe failed: 400 {}"); };
    const r = await rotateMovedTarget(MS_ON, P, D, { makeCalendar: () => cal });
    expect(r?.skipped).toBe("poll_fallback");
    expect((await getCalendarSync(env.DB, P, "primary"))?.next_sync_token).toBeNull();
  });

  it("leaves a channel another credential armed alone", async () => {
    await seedPair();
    await seedRow(null);
    const cal = new MockCalendarProvider();
    expect(await rotateMovedTarget(ON, P, D, { makeCalendar: () => cal })).toBeNull();
    expect(cal.getSubscribeCallCount()).toBe(0);
    expect((await getCalendarSync(env.DB, P, "primary"))?.next_sync_token).toBe("tok-old");
  });
});

describe("ensurePrincipalSubscription", () => {
  it("flag on and no route at all: skipped, no provider built, logged as a credential-missing skip", async () => {
    await upsertUser(env.DB, P);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const built = vi.fn(() => new MockCalendarProvider());
    const r = await ensurePrincipalSubscription(ON, P, { makeCalendar: built });
    expect(r).toEqual({ subscribed: false, route: null, skipped: "no_route" });
    expect(built).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("credential_missing_skip", { path: "subscription", reason: "identity_credential_missing" });
  });

  it("a Microsoft access denial on subscribe whose re-verify still finds write access is poll mode", async () => {
    await seedPair("microsoft");
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "microsoft", verify: async () => ({ kind: "writable", accessRole: "write", calendarTarget: P, timeZone: null }), list: async () => [] }),
      notify: async () => {},
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const cal = new MockCalendarProvider();
    cal.subscribeToChanges = async () => { throw new CalendarAccessDeniedError(403, "ErrorAccessDenied", { principal: P, delegate: D }); };
    const r = await ensurePrincipalSubscription(MS_ON, P, { makeCalendar: () => cal });
    expect(r.skipped).toBe("poll_fallback");
    expect(info).toHaveBeenCalledWith("delegation_poll_fallback", { provider: "microsoft", reason: "http_403" });
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  // Simplify W3: the webhook path now also stops the channel the delegate
  // armed on P when the share is re-verified as gone (it only flipped the row
  // before).
  it("a delegated access denial re-verified as gone: access_lost, and D's prior channel on P is stopped and forgotten", async () => {
    await seedPair();
    await env.DB.prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       VALUES (?, 'primary', 'chan-old', 'tok', '2000-01-01T00:00:00Z', 'res', 'https://cb', ?)`,
    ).bind(P, D).run();
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "not_found" }), list: async () => [] }),
      notify: async () => {},
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const cal = new MockCalendarProvider();
    cal.subscribeToChanges = async () => { throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D }); };
    const stopped: string[] = [];
    const r = await ensurePrincipalSubscription(ON, P, {
      makeCalendar: () => cal,
      viaCredential: async (_o, c) => {
        const via = new MockCalendarProvider();
        via.stopChannel = async (id: string) => { stopped.push(`${c}:${id}`); };
        return via;
      },
    });
    expect(r.skipped).toBe("access_lost");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(stopped).toEqual([`${D}:chan-old`]);
    expect(await getCalendarSync(env.DB, P, "primary")).toMatchObject({ channel_id: null, credential_subject: null });
  });

  it("DELEGATION_ENABLED turned off mid-call: a delegated access denial is access_denied (skipped), not rethrown as a failure", async () => {
    await seedPair();
    const flipped = { ...ON } as Env;
    const cal = new MockCalendarProvider();
    cal.subscribeToChanges = async () => {
      flipped.DELEGATION_ENABLED = "false";
      throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D });
    };
    const r = await ensurePrincipalSubscription(flipped, P, { makeCalendar: () => cal });
    expect(r.skipped).toBe("access_denied");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it("under an own route a refused subscribe is still today's error (no poll mode for the owner's own grant)", async () => {
    await upsertUser(env.DB, P);
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(P, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "microsoft", "sub-p").run();
    const cal = new MockCalendarProvider();
    cal.subscribeToChanges = async () => { throw new Error("Graph subscribe failed: 403 {}"); };
    await expect(ensurePrincipalSubscription(MS_ON, P, { makeCalendar: () => cal })).rejects.toThrow(/Graph subscribe failed: 403/);
  });
});

// Simplify W2 item 1: the route is resolved once and the calendar built for
// exactly that route (calendarProviderForRoute), so keeping a channel alive
// never re-reads the provider. A fresh channel makes no provider call, so the
// real factories run here with no seam.
describe("ensurePrincipalSubscription resolves the provider once", () => {
  const PROVIDER_READ = "SELECT provider FROM identity_tokens WHERE account_email = ?";
  const OFF = { ...env, OAUTH_ISSUER: "https://scheduler.test" } as Env;

  function recording(base: Env): { env: Env; sql: string[] } {
    const sql: string[] = [];
    const db = new Proxy(base.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { env: { ...base, DB: db } as Env, sql };
  }

  async function seedFreshOwnChannel() {
    await upsertUser(env.DB, P);
    await storeIdentityTokens(OFF, P, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" }, "google", `sub-${P}`);
    const fresh = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url) VALUES (?, 'primary', 'tok', 'ch', 's', ?, 'res', 'https://scheduler.test/v1/webhook/google-calendar')",
    ).bind(P, fresh).run();
  }

  it("flag off, provider passed (sign-in, the renewal sweep): no provider read at all", async () => {
    await seedFreshOwnChannel();
    const rec = recording(OFF);
    const r = await ensurePrincipalSubscription(rec.env, P, { provider: "google" });
    expect(r).toEqual({ subscribed: false, route: { kind: "own", credentialSubject: P, provider: "google" } });
    expect(rec.sql.filter((q) => q.includes("identity_tokens"))).toEqual([]);
  });

  it("flag off, no provider passed (the Microsoft lifecycle re-ensure): one provider read", async () => {
    await seedFreshOwnChannel();
    const rec = recording(OFF);
    await ensurePrincipalSubscription(rec.env, P);
    expect(rec.sql.filter((q) => q === PROVIDER_READ)).toHaveLength(1);
    expect(rec.sql.filter((q) => q.includes("identity_tokens"))).toHaveLength(1);
  });

  it("flag on, own route: the grant is read once", async () => {
    await seedFreshOwnChannel();
    const rec = recording(ON);
    await ensurePrincipalSubscription(rec.env, P);
    expect(rec.sql.filter((q) => q.includes("FROM identity_tokens WHERE account_email = ?"))).toHaveLength(1);
  });
});
