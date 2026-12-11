/// <reference types="vite/client" />
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  getCalendarSync,
  upsertCalendarSync,
  getCalendarSyncByChannelId,
  listCalendarSyncChannelOwnersWithProvider,
  casCalendarSyncChannel,
  alignSyncCredential,
  listDelegatedPrincipalsWithoutChannel,
  listPollModePrincipals,
  resetSyncTokenFor,
  saveSyncToken,
  PRIMARY_CALENDAR_ID,
} from "../../src/db/calendar-sync";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";

describe("calendar_sync helpers (owner-scoped)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
  });

  it("returns null when no row exists for the owner", async () => {
    const r = await getCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID);
    expect(r).toBeNull();
  });

  it("upsert then get round-trips fields for an owner", async () => {
    await upsertCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID, {
      next_sync_token: "tok-1",
      channel_id: "ch-1",
      channel_token: "secret",
      channel_expires_at: "2026-05-25T00:00:00Z",
    });
    const r = await getCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID);
    expect(r?.owner_subject).toBe("a@org");
    expect(r?.next_sync_token).toBe("tok-1");
    expect(r?.channel_id).toBe("ch-1");
  });

  it("upsert partially updates only provided fields", async () => {
    await upsertCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID, {
      next_sync_token: "tok-1",
      channel_id: "ch-1",
      channel_token: "t",
      channel_expires_at: null,
    });
    await upsertCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID, { next_sync_token: "tok-2" });
    const r = await getCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBe("tok-2");
    expect(r?.channel_id).toBe("ch-1");
  });

  it("isolates owners: A's upsert does not touch B's row", async () => {
    await upsertCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID, { next_sync_token: "tok-a", channel_id: "ch-a" });
    await upsertCalendarSync(env.DB, "b@org", PRIMARY_CALENDAR_ID, { next_sync_token: "tok-b", channel_id: "ch-b" });
    await upsertCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID, { next_sync_token: "tok-a2" });
    expect((await getCalendarSync(env.DB, "a@org", PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-a2");
    expect((await getCalendarSync(env.DB, "b@org", PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-b");
  });

  it("fails closed on an empty owner for get", async () => {
    await expect(getCalendarSync(env.DB, "", PRIMARY_CALENDAR_ID)).rejects.toThrow("owner_scope_missing");
  });

  it("fails closed on an empty owner for upsert", async () => {
    await expect(
      upsertCalendarSync(env.DB, "", PRIMARY_CALENDAR_ID, { next_sync_token: "x" }),
    ).rejects.toThrow("owner_scope_missing");
  });

  it("getCalendarSyncByChannelId resolves the owner from a channel id", async () => {
    await upsertCalendarSync(env.DB, "b@org", PRIMARY_CALENDAR_ID, {
      channel_id: "ch-b",
      channel_token: "secret-b",
    });
    const row = await getCalendarSyncByChannelId(env.DB, "ch-b");
    expect(row?.owner_subject).toBe("b@org");
    expect(row?.channel_token).toBe("secret-b");
  });

  it("getCalendarSyncByChannelId returns null for an unknown channel id", async () => {
    const row = await getCalendarSyncByChannelId(env.DB, "ch-nope");
    expect(row).toBeNull();
  });
});

// The RENEW pass's listing carries each owner's stored provider (coalesced to
// "google", as getSubjectProvider reads it), so the sweep reads no provider per
// owner (simplify W2 item 1). The provider is only used under the owner's OWN
// route: a principal holding no grant reads "google" here, and its delegated
// route (cron/renew-subscriptions.ts via ensurePrincipalSubscription) carries
// the delegation's provider instead.
describe("listCalendarSyncChannelOwnersWithProvider", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await env.DB.prepare("DELETE FROM identity_tokens").run();
  });

  it("lists owners with a channel, whatever grant they hold, and excludes sync-token-only rows", async () => {
    await upsertCalendarSync(env.DB, "no-identity@org", PRIMARY_CALENDAR_ID, { channel_id: "ch-1" });
    await upsertCalendarSync(env.DB, "feedonly@org", PRIMARY_CALENDAR_ID, { next_sync_token: "tok" });
    expect(await listCalendarSyncChannelOwnersWithProvider(env.DB)).toEqual([{ owner_subject: "no-identity@org", provider: "google" }]);
  });

  it("carries the owner's stored provider", async () => {
    await upsertCalendarSync(env.DB, "ms@org", PRIMARY_CALENDAR_ID, { channel_id: "ch-ms" });
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider) VALUES ('ms@org', X'01', 's', '2026-01-01T00:00:00Z', 'microsoft')",
    ).run();
    expect(await listCalendarSyncChannelOwnersWithProvider(env.DB)).toEqual([{ owner_subject: "ms@org", provider: "microsoft" }]);
  });
});

// Delegated access, card T5 (plan §4.6, §4.12 invariant 6): every channel row
// names the credential that armed it (calendar_sync.credential_subject, NULL
// ≡ the owner); the CAS refuses a credential with no grant, or a credential
// other than the owner without an active delegation; a credential change
// nulls next_sync_token (a sync token / deltaLink belongs to whoever read it).
describe("casCalendarSyncChannel with a credential subject", () => {
  const P = "exec@org";
  const D = "asst@org";
  const FIELDS = {
    channel_id: "ch-new", channel_token: "tok-new", channel_expires_at: "2026-12-01T00:00:00Z",
    channel_resource_id: "res-new", channel_callback_url: "https://x/v1/webhook/google-calendar",
  };

  async function grant(subject: string) {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(subject, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", `sub-${subject}`).run();
  }
  async function delegation(status: "active" | "access_lost" = "active") {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    if (status === "access_lost") await setStatus(env.DB, P, D, "active", "access_lost");
  }
  async function seedRow(credential: string | null, channelId: string | null = "ch-old", token = "sync-old") {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, credential_subject) VALUES (?, 'primary', ?, ?, ?)",
    ).bind(P, token, channelId, credential).run();
  }

  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  it("refuses a delegate credential that holds no grant, even with an active delegation", async () => {
    await delegation();
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, null, FIELDS, { credentialSubject: D })).toBe(false);
    expect(await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID)).toBeNull();
  });

  it("refuses a credential other than the owner without an active delegation (none, or access_lost)", async () => {
    await grant(D);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, null, FIELDS, { credentialSubject: D })).toBe(false);
    await delegation("access_lost");
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, null, FIELDS, { credentialSubject: D })).toBe(false);
    expect(await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID)).toBeNull();
  });

  it("accepts a delegate credential with an active delegation for a principal holding no grant, recording it", async () => {
    await grant(D);
    await delegation();
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, null, FIELDS, { credentialSubject: D })).toBe(true);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.channel_id).toBe("ch-new");
    expect(row?.credential_subject).toBe(D);
  });

  it("a credential change nulls next_sync_token: delegate -> owner stores NULL (≡ owner)", async () => {
    await grant(P);
    await seedRow(D);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS, { credentialSubject: P })).toBe(true);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.credential_subject).toBeNull();
    expect(row?.next_sync_token).toBeNull();
  });

  it("a credential change nulls next_sync_token: owner (NULL) -> delegate", async () => {
    await grant(D);
    await delegation();
    await seedRow(null);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS, { credentialSubject: D })).toBe(true);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.credential_subject).toBe(D);
    expect(row?.next_sync_token).toBeNull();
  });

  it("the same credential keeps next_sync_token (owner default, and the same delegate)", async () => {
    await grant(P);
    await seedRow(null);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS)).toBe(true);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("sync-old");

    await env.DB.prepare("DELETE FROM calendar_sync").run();
    await grant(D);
    await delegation();
    await seedRow(D);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS, { credentialSubject: D })).toBe(true);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.next_sync_token).toBe("sync-old");
    expect(row?.credential_subject).toBe(D);
  });

  it("resetSyncToken nulls next_sync_token with an unchanged credential (a moved calendar_target)", async () => {
    await grant(D);
    await delegation();
    await seedRow(D);
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS, { credentialSubject: D, resetSyncToken: true })).toBe(true);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBeNull();
  });

  it("a lost CAS (channel moved on) leaves the stored credential and token alone", async () => {
    await grant(P);
    await seedRow(D, "ch-other");
    expect(await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-old", FIELDS, { credentialSubject: P })).toBe(false);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.credential_subject).toBe(D);
    expect(row?.next_sync_token).toBe("sync-old");
  });
});

// Carry-forward 3: a principal with no channel (Microsoft poll mode, or a
// delegated principal whose subscribe failed) still keeps a sync token, read
// through whoever was its route then. The row records that credential, and a
// change of credential nulls the token, exactly as the channel CAS does.
describe("alignSyncCredential", () => {
  const P = "exec@org";
  const D = "asst@org";
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
  });
  async function row(credential: string | null, channelId: string | null = null) {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, credential_subject) VALUES (?, 'primary', 'sync-old', ?, ?)",
    ).bind(P, channelId, credential).run();
  }

  it("creates the row stamped with the delegate when none exists", async () => {
    await alignSyncCredential(env.DB, P, D);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.credential_subject).toBe(D);
    expect(r?.next_sync_token).toBeNull();
    expect(r?.channel_id).toBeNull();
  });

  it("never creates a row for a delegate without an active delegation", async () => {
    await setStatus(env.DB, P, D, "active", "access_lost");
    await alignSyncCredential(env.DB, P, D);
    expect(await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID)).toBeNull();
  });

  it("never creates a row for the owner's own credential", async () => {
    await alignSyncCredential(env.DB, P, P);
    expect(await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID)).toBeNull();
  });

  it("owner -> delegate: nulls the token and stamps the delegate", async () => {
    await row(null);
    await alignSyncCredential(env.DB, P, D);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.credential_subject).toBe(D);
    expect(r?.next_sync_token).toBeNull();
  });

  it("delegate -> owner: nulls the token and stores NULL", async () => {
    await row(D);
    await alignSyncCredential(env.DB, P, P);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.credential_subject).toBeNull();
    expect(r?.next_sync_token).toBeNull();
  });

  it("the same credential changes nothing", async () => {
    await row(D);
    await alignSyncCredential(env.DB, P, D);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("sync-old");
  });

  // Code-review #3: a channel D armed, while the route is now P's own
  // credential (or another delegate's). D's sync token is not readable by
  // the route, so it goes; the channel and credential_subject stay (the
  // channel's stop needs the credential that armed it, and the channel CAS
  // owns the hand-over).
  it("a row with a channel armed by another credential: token nulled, channel and credential_subject kept", async () => {
    await row(D, "ch-1");
    await alignSyncCredential(env.DB, P, P);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBeNull();
    expect(r?.credential_subject).toBe(D);
    expect(r?.channel_id).toBe("ch-1");
  });

  it("a row with a channel the owner armed, route now a delegate: token nulled, channel and NULL credential kept", async () => {
    await row(null, "ch-1");
    await alignSyncCredential(env.DB, P, D);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBeNull();
    expect(r?.credential_subject).toBeNull();
    expect(r?.channel_id).toBe("ch-1");
  });

  it("control: a row with a channel armed by the route's own credential keeps its token", async () => {
    await row(D, "ch-1");
    await alignSyncCredential(env.DB, P, D);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBe("sync-old");
    expect(r?.credential_subject).toBe(D);
    expect(r?.channel_id).toBe("ch-1");
  });

  it("control: a row with a channel the owner armed, route the owner: token kept", async () => {
    await row(null, "ch-1");
    await alignSyncCredential(env.DB, P, P);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("sync-old");
  });
});

describe("delegated principal enumerations (renewal CREATE pass, poll-mode pass)", () => {
  const NOW = "2026-11-02T00:00:00.000Z";
  const PAST = "2026-11-01T00:00:00.000Z";
  const FUTURE = "2026-11-05T00:00:00.000Z";
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  async function principal(p: string, opts: { active?: boolean; own?: boolean; status?: "active" | "access_lost"; channel?: string | null; expires?: string | null; delegates?: string[] } = {}) {
    await env.DB.prepare("INSERT INTO users (subject, role, is_active, created_at) VALUES (?, 'member', ?, ?)").bind(p, opts.active === false ? 0 : 1, NOW).run();
    if (opts.own) {
      await env.DB.prepare(
        "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
      ).bind(p, new Uint8Array([1]).buffer, "s", NOW, "google", `sub-${p}`).run();
    }
    for (const d of opts.delegates ?? ["asst@org"]) {
      await upsertDiscovered(env.DB, { owner: p, delegate: d, provider: "microsoft", calendarTarget: p, accessRole: "write" });
      if (opts.status === "access_lost") await setStatus(env.DB, p, d, "active", "access_lost");
    }
    if (opts.channel !== undefined || opts.expires !== undefined) {
      await env.DB.prepare(
        "INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_expires_at) VALUES (?, 'primary', ?, ?)",
      ).bind(p, opts.channel ?? null, opts.expires ?? null).run();
    }
  }

  it("CREATE pass: active delegated principals with no own grant and no channel, once each", async () => {
    await principal("a@org", { delegates: ["d1@org", "d2@org"] });
    await principal("b@org", { channel: null }); // sync-token-only row
    await principal("own@org", { own: true });
    await principal("lost@org", { status: "access_lost" });
    await principal("gone@org", { active: false });
    await principal("chan@org", { channel: "ch-1", expires: FUTURE });
    await principal("expired@org", { channel: "ch-2", expires: PAST }); // RENEW pass's
    expect(await listDelegatedPrincipalsWithoutChannel(env.DB)).toEqual(["a@org", "b@org"]);
  });

  it("poll mode: the same set plus principals whose channel is no longer live", async () => {
    await principal("a@org", { delegates: ["d1@org", "d2@org"] });
    await principal("own@org", { own: true });
    await principal("lost@org", { status: "access_lost" });
    await principal("gone@org", { active: false });
    await principal("chan@org", { channel: "ch-1", expires: FUTURE });
    await principal("expired@org", { channel: "ch-2", expires: PAST });
    await principal("noexp@org", { channel: "ch-3", expires: null });
    expect(await listPollModePrincipals(env.DB, new Date(NOW))).toEqual(["a@org", "expired@org", "noexp@org"]);
  });
});

describe("resetSyncTokenFor (a moved calendar_target)", () => {
  beforeEach(async () => { await env.DB.prepare("DELETE FROM calendar_sync").run(); });
  it("nulls the token only when the row's recorded credential is that subject", async () => {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, credential_subject) VALUES ('p@org', 'primary', 'tok', 'd@org')",
    ).run();
    await resetSyncTokenFor(env.DB, "p@org", "other@org");
    expect((await getCalendarSync(env.DB, "p@org", PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok");
    await resetSyncTokenFor(env.DB, "p@org", "d@org");
    const r = await getCalendarSync(env.DB, "p@org", PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBeNull();
    expect(r?.credential_subject).toBe("d@org");
  });
});

// Fix list item 3: the sync-token write after a replan must not clobber a
// channel a concurrent rotation stored meanwhile. upsertCalendarSync does no
// read-then-write: it SETs only the columns it was given.
describe("upsertCalendarSync never rewrites columns it wasn't given", () => {
  const P = "exec@org";
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(P, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "google", "sub-p").run();
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject) VALUES (?, 'primary', 'tok-0', 'ch-a', 's-a', '2026-12-01T00:00:00Z', 'res-a', 'https://x/cb', NULL)",
    ).bind(P).run();
  });

  it("a channel CAS landing while the token write is in flight survives it", async () => {
    let raced = false;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (!raced && sql.includes("INSERT INTO calendar_sync") && !sql.includes("SELECT ?1")) {
              raced = true;
              // The rotation's CAS commits between the token writer's read
              // and its write (simulated at prepare time).
              return {
                bind: (...args: unknown[]) => ({
                  run: async () => {
                    await casCalendarSyncChannel(env.DB, P, PRIMARY_CALENDAR_ID, "ch-a", {
                      channel_id: "ch-b", channel_token: "s-b", channel_expires_at: "2026-12-08T00:00:00Z",
                      channel_resource_id: "res-b", channel_callback_url: "https://x/cb",
                    });
                    return target.prepare(sql).bind(...args).run();
                  },
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await upsertCalendarSync(db, P, PRIMARY_CALENDAR_ID, { next_sync_token: "tok-1" });
    expect(raced).toBe(true);
    const row = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(row?.channel_id).toBe("ch-b");
    expect(row?.channel_token).toBe("s-b");
    expect(row?.channel_resource_id).toBe("res-b");
    expect(row?.credential_subject).toBeNull();
    expect(row?.next_sync_token).toBe("tok-1");
  });

  it("does not read the row first", async () => {
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await upsertCalendarSync(db, P, PRIMARY_CALENDAR_ID, { next_sync_token: "tok-2" });
    expect(sql.filter((q) => /^\s*SELECT/i.test(q))).toEqual([]);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-2");
  });
});

// Offboard race (internal design notes): a
// sync-token save from a replan or resolve still running when the offboard
// batch lands must not re-create the row the batch deleted. The save writes
// only while the row exists, the subject holds a stored grant, or the subject
// is the owner of an ACTIVE delegation: all three go in offboard's one batch.
describe("saveSyncToken (guarded sync-token save)", () => {
  const P = "exec@org";
  const D = "asst@org";
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  async function grant(subject: string, blob: ArrayBuffer = new Uint8Array([1]).buffer) {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(subject, blob, "s", "2026-01-01T00:00:00Z", "google", `sub-${subject}`).run();
  }
  async function count(): Promise<number> {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM calendar_sync WHERE owner_subject = ?").bind(P).first<{ n: number }>();
    return r?.n ?? 0;
  }

  it("no row, no grant, no delegation: writes nothing and returns false", async () => {
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(false);
    expect(await count()).toBe(0);
  });

  it("no row, a stored grant: inserts the token only (no credential, no channel)", async () => {
    await grant(P);
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(true);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r?.next_sync_token).toBe("tok-1");
    expect(r?.credential_subject).toBeNull();
    expect(r?.channel_id).toBeNull();
    expect(r?.channel_token).toBeNull();
    expect(r?.channel_expires_at).toBeNull();
    expect(r?.channel_resource_id).toBeNull();
    expect(r?.channel_callback_url).toBeNull();
  });

  it("no row, a rebind-wiped (empty) grant: writes nothing", async () => {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?, X'', ?, ?, ?, ?)",
    ).bind(P, "s", "2026-01-01T00:00:00Z", "google", "sub-p").run();
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(false);
    expect(await count()).toBe(0);
  });

  async function user(subject: string, active: 0 | 1) {
    await env.DB.prepare("INSERT INTO users (subject, is_active, created_at) VALUES (?, ?, ?)").bind(subject, active, "2026-01-01T00:00:00Z").run();
  }

  it("no row, the owner of an active delegation with no grant of their own: inserts", async () => {
    await user(P, 1);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(true);
    expect((await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-1");
  });

  it("no row, an active delegation, but the owner's users row is inactive: writes nothing", async () => {
    await user(P, 0);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(false);
    expect(await count()).toBe(0);
  });

  it("no row, only an access_lost delegation: writes nothing", async () => {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await setStatus(env.DB, P, D, "active", "access_lost");
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(false);
    expect(await count()).toBe(0);
  });

  it("no row, a delegation where the subject is only the DELEGATE: writes nothing", async () => {
    await upsertDiscovered(env.DB, { owner: D, delegate: P, provider: "google", calendarTarget: D, accessRole: "writer" });
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(false);
    expect(await count()).toBe(0);
  });

  it("an existing row with no grant: updates only next_sync_token", async () => {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject) VALUES (?, 'primary', 'tok-0', 'ch-a', 's-a', '2026-12-01T00:00:00Z', 'res-a', 'https://x/cb', ?)",
    ).bind(P, D).run();
    expect(await saveSyncToken(env.DB, P, PRIMARY_CALENDAR_ID, "tok-1")).toBe(true);
    const r = await getCalendarSync(env.DB, P, PRIMARY_CALENDAR_ID);
    expect(r).toEqual({
      owner_subject: P, calendar_id: "primary", next_sync_token: "tok-1",
      channel_id: "ch-a", channel_token: "s-a", channel_expires_at: "2026-12-01T00:00:00Z",
      channel_resource_id: "res-a", channel_callback_url: "https://x/cb", credential_subject: D,
    });
  });

  it("is one statement with no prior read (a concurrent channel CAS can't be clobbered)", async () => {
    await grant(P);
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await saveSyncToken(db, P, PRIMARY_CALENDAR_ID, "tok-1");
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/^\s*INSERT INTO calendar_sync/);
  });
});

// Decision 3: upsertCalendarSync inserts unguarded, so it is a fixture
// helper only. Production sync-token writes go through saveSyncToken, and
// channel writes through the channel CAS.
const srcFiles = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("upsertCalendarSync has no production callers", () => {
  it("no src file but db/calendar-sync.ts references it", () => {
    expect(Object.keys(srcFiles).length).toBeGreaterThan(50);
    const offenders = Object.entries(srcFiles)
      .filter(([path, text]) => !path.endsWith("/src/db/calendar-sync.ts") && /\bupsertCalendarSync\b/.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
