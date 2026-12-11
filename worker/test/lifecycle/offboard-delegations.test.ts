// Delegated access, card T8 (plan internal design notes
// §4.9, scenarios F and G, invariant 6): offboard of either party.
//  - A delegate D: every push channel D's credential armed on a principal's
//    calendar (calendar_sync.credential_subject = D) is stopped with D's own
//    credential BEFORE D's grant is deleted, its channel columns, sync token
//    and credential_subject are nulled (the next renewal arms afresh through
//    whatever route is left), D's delegation rows go and each principal D
//    could act for is told. No principal's users row is touched.
//  - A principal P with no grant of their own: the chunk sweep reads P's
//    calendar through the route (D's credential), the channel is stopped
//    with the credential that armed it, and the upstream revoke only ever
//    looks at P's own row, never D's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { offboardUser } from "../../src/lifecycle/offboard";
import { upsertUser } from "../../src/db/users";
import { storeIdentityTokens, dropCachedAccessToken } from "../../src/auth/identity-store";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { deploymentIdFromEnv } from "../../src/providers/deployment-scope";
import type { DelegationNotice } from "../../src/delegations/notices";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const P2 = "exec2@org.test";
const D = "asst@org.test";
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");

interface Call { method: string; url: string; auth: string | null; body: string | null }
let calls: Call[] = [];
let listItems: unknown[] = [];

async function grant(e: Env, subject: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(e, subject, { refreshToken: `r-${subject}`, accessToken: `at-${subject}`, expiresIn: 3600, scope: G_SCOPES }, "google");
}

async function pair(owner: string, delegate = D) {
  await upsertDiscovered(env.DB, { owner, delegate, provider: "google", calendarTarget: owner, accessRole: "writer" });
}

async function channel(owner: string, id: string, credential: string | null) {
  await env.DB.prepare(
    `INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
     VALUES (?, 'primary', 'sync-tok', ?, 'tok', '2099-01-01T00:00:00Z', ?, 'https://cb', ?)`,
  ).bind(owner, id, `res-${id}`, credential).run();
}

async function syncRow(owner: string) {
  return env.DB.prepare(
    "SELECT channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, next_sync_token, credential_subject FROM calendar_sync WHERE owner_subject = ?",
  ).bind(owner).first<Record<string, unknown>>();
}

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql).bind(...args).first<{ n: number }>())?.n ?? 0;

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log", "tasks", "pending_actions"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  for (const s of [P, P2, D]) await dropCachedAccessToken(env, s);
  calls = [];
  listItems = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    // D's grant must still exist whenever its token is used (the pre-step runs
    // before step 3 deletes it).
    calls.push({ method: req.method, url: req.url, auth: req.headers.get("authorization"), body: req.method === "GET" ? null : await req.text() });
    if (req.url.includes("/events?")) return Response.json({ items: listItems });
    return new Response(null, { status: 204 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("offboarding a delegate (scenario F)", () => {
  it("stops each channel D armed with D's credential before D's grant is deleted, nulls the row, deletes D's rows, tells each principal", async () => {
    await grant(ON, D);
    await upsertUser(env.DB, P); // never signed in: D armed P's channel
    await grant(ON, P2); // holds a grant: their own channel, not D's
    await pair(P);
    await pair(P2);
    await channel(P, "chan-p", D);
    await channel(P2, "chan-p2", null);
    const notices: DelegationNotice[] = [];
    let grantPresentAtStop: number | null = null;
    let rowPresentAtStop: number | null = null;
    const fetchSpy = vi.mocked(globalThis.fetch);
    const inner = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input).includes("/channels/stop")) {
        grantPresentAtStop = await count("SELECT COUNT(*) AS n FROM identity_tokens WHERE account_email = ?", D);
        rowPresentAtStop = await count("SELECT COUNT(*) AS n FROM delegations WHERE delegate_subject = ?", D);
      }
      return inner(input, init);
    });

    await offboardUser(ON, D, "admin@org", { notify: async (_e, n) => { notices.push(n); } });

    const stops = calls.filter((c) => c.url.endsWith("/channels/stop"));
    expect(stops).toEqual([
      { method: "POST", url: "https://www.googleapis.com/calendar/v3/channels/stop", auth: `Bearer at-${D}`, body: JSON.stringify({ id: "chan-p", resourceId: "res-chan-p" }) },
    ]);
    expect(grantPresentAtStop).toBe(1);
    expect(rowPresentAtStop).toBe(2);
    expect(await syncRow(P)).toEqual({
      channel_id: null, channel_token: null, channel_expires_at: null, channel_resource_id: null,
      channel_callback_url: null, next_sync_token: null, credential_subject: null,
    });
    // P2's own channel is P2's, untouched.
    expect((await syncRow(P2))?.channel_id).toBe("chan-p2");
    expect(await count("SELECT COUNT(*) AS n FROM delegations WHERE delegate_subject = ? OR owner_subject = ?", D, D)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM identity_tokens WHERE account_email = ?", D)).toBe(0);
    expect(notices).toHaveLength(2);
    expect(notices).toEqual(expect.arrayContaining([
      { kind: "delegate_offboarded", to: "principal", principal: P, delegate: D },
      { kind: "delegate_offboarded", to: "principal", principal: P2, delegate: D },
    ]));
    // No principal is offboarded with them.
    for (const s of [P, P2]) {
      expect(await count("SELECT COUNT(*) AS n FROM users WHERE subject = ? AND is_active = 1", s)).toBe(1);
    }
  });

  it("an access_lost pair gets no notice; a failing stop still clears the row and completes the offboard", async () => {
    await grant(ON, D);
    await upsertUser(env.DB, P);
    await pair(P);
    await setStatus(env.DB, P, D, "active", "access_lost");
    await channel(P, "chan-p", D);
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("boom", { status: 500 }));
    const notices: DelegationNotice[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await offboardUser(ON, D, "admin@org", { notify: async (_e, n) => { notices.push(n); } });

    expect(notices).toEqual([]);
    expect((await syncRow(P))?.channel_id).toBeNull();
    expect((await syncRow(P))?.credential_subject).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM delegations")).toBe(0);
    // The failure line names no address.
    expect(JSON.stringify(warn.mock.calls)).not.toContain(P);
  });

  it("a transient provider-construction failure aborts the offboard with nothing changed, the pre-step included", async () => {
    await grant(ON, D);
    await upsertUser(env.DB, P);
    await pair(P);
    await channel(P, "chan-p", D);
    await expect(offboardUser(ON, D, "admin@org", {
      calendarFor: () => { throw new Error("d1 transient failure"); },
      notify: async () => {},
    })).rejects.toThrow("d1 transient failure");
    expect(calls).toEqual([]);
    expect((await syncRow(P))?.channel_id).toBe("chan-p");
    expect((await syncRow(P))?.credential_subject).toBe(D);
  });

  it("with DELEGATION_ENABLED off the channel is still stopped (cleanup), but nobody is mailed", async () => {
    const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
    await grant(OFF, D);
    await upsertUser(env.DB, P);
    await pair(P);
    await channel(P, "chan-p", D);
    const notices: DelegationNotice[] = [];

    await offboardUser(OFF, D, "admin@org", { notify: async (_e, n) => { notices.push(n); } });

    expect(calls.filter((c) => c.url.endsWith("/channels/stop")).map((c) => c.auth)).toEqual([`Bearer at-${D}`]);
    expect(notices).toEqual([]);
    expect((await syncRow(P))?.channel_id).toBeNull();
  });
});

describe("offboarding a principal reached only through a delegate (scenario G)", () => {
  it("sweeps chunks through D's credential and stops D's channel with it; the upstream revoke never touches D", async () => {
    await grant(ON, D);
    await upsertUser(env.DB, P);
    await pair(P);
    await channel(P, "chan-p", D);
    listItems = [{
      id: "chunk-1", status: "confirmed", summary: "Deep work",
      start: { dateTime: new Date(Date.now() + 86_400_000).toISOString() },
      end: { dateTime: new Date(Date.now() + 90_000_000).toISOString() },
      extendedProperties: { private: { scheduler_chunk_id: "c1", optical_deployment: deploymentIdFromEnv(env) } },
    }];
    const revokeFor: string[] = [];
    const REVOKE = { ...ON, UPSTREAM_REVOKE_ENABLED: "true" } as Env;

    await offboardUser(REVOKE, P, "admin@org", {
      identityFor: async (_e, s) => { revokeFor.push(s); return { revokeGrant: async () => {} }; },
    });

    const target = encodeURIComponent(P);
    expect(calls.map((c) => [c.method, c.url.split("?")[0], c.auth])).toEqual([
      ["POST", "https://www.googleapis.com/calendar/v3/channels/stop", `Bearer at-${D}`],
      ["GET", `https://www.googleapis.com/calendar/v3/calendars/${target}/events`, `Bearer at-${D}`],
      ["DELETE", `https://www.googleapis.com/calendar/v3/calendars/${target}/events/chunk-1`, `Bearer at-${D}`],
    ]);
    // P holds no grant, so there is nothing of P's to revoke, and D's grant is
    // never even looked at.
    expect(revokeFor).not.toContain(D);
    expect(await count("SELECT COUNT(*) AS n FROM identity_tokens WHERE account_email = ?", D)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE subject = ? AND is_active = 1", D)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM delegations")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM calendar_sync WHERE owner_subject = ?", P)).toBe(0);
  });

  it("a principal with their own grant whose channel D armed: stopped with D's credential, revoke reads only P's row", async () => {
    await grant(ON, D);
    await grant(ON, P);
    await pair(P);
    await channel(P, "chan-p", D);
    const revoked: string[] = [];
    const REVOKE = { ...ON, UPSTREAM_REVOKE_ENABLED: "true" } as Env;

    await offboardUser(REVOKE, P, "admin@org", {
      identityFor: async () => ({ revokeGrant: async (t: string) => { revoked.push(t); } }),
    });

    expect(calls.filter((c) => c.url.endsWith("/channels/stop")).map((c) => c.auth)).toEqual([`Bearer at-${D}`]);
    expect(revoked).toEqual([`r-${P}`]);
  });
});
