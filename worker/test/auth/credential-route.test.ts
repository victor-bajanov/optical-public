// Delegated access, transport (plan internal design notes
// §4.3, §4.2 scenario I, invariants §4.12 1 and 12): whose IdP credential
// reaches a principal's calendar. Order: the principal's own grant; then,
// only under DELEGATION_ENABLED === "true", an active delegation whose
// delegate is usable (a credential of the delegation's provider carrying the
// delegation scopes, an active users row, a member under the allow-list),
// preferring the delegate already on calendar_sync.credential_subject, else
// the oldest delegation; else IdentityCredentialMissingError (today's skip).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  delegateGrantRefusal,
  delegateUsable,
  resolveActorMailRoute,
  resolveActorRoute,
  resolveCredentialRoute,
  type CredentialRoute,
} from "../../src/auth/credential-route";
import {
  coerceProvider, hasRefreshCredential, readStoredGrant, storeIdentityTokens, IdentityCredentialMissingError,
} from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org";
const D1 = "asst1@org";
const D2 = "asst2@org";
const P_TARGET = "exec@org";

const G_BASE = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");
// Derived from the one list (auth/delegation-scopes.ts), so a scope added to
// the set needs no edit here.
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");
const MS_DELEGATION = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;

async function seedGrant(subject: string, opts: { provider?: ProviderName; scope?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? G_DELEGATION },
    opts.provider ?? "google",
  );
}

async function wipeCredential(subject: string) {
  await env.DB.prepare("UPDATE identity_tokens SET refresh_token_encrypted = X'' WHERE account_email = ?").bind(subject).run();
}

async function seedDelegation(
  owner: string, delegate: string, createdAt: string,
  opts: { provider?: ProviderName; target?: string } = {},
) {
  await upsertDiscovered(env.DB, {
    owner, delegate,
    provider: opts.provider ?? "google",
    calendarTarget: opts.target ?? P_TARGET,
    accessRole: opts.provider === "microsoft" ? "write" : "writer",
  }, new Date(createdAt));
}

async function setCredentialSubject(owner: string, credential: string | null) {
  await env.DB.prepare(
    `INSERT INTO calendar_sync (owner_subject, calendar_id, credential_subject) VALUES (?, 'primary', ?)
     ON CONFLICT(owner_subject, calendar_id) DO UPDATE SET credential_subject = excluded.credential_subject`,
  ).bind(owner, credential).run();
}

/** An env whose D1 records every SQL string it prepares. */
function recordingEnv(base: Env): { env: Env; sql: string[] } {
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

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
});

describe("resolveCredentialRoute: the principal's own grant", () => {
  it("own grant wins, even with an active usable delegation (flag on)", async () => {
    await seedGrant(P);
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    expect(await resolveCredentialRoute(ON, P)).toEqual<CredentialRoute>({ kind: "own", credentialSubject: P, provider: "google" });
  });

  it("own carries the principal's stored provider", async () => {
    await seedGrant(P, { provider: "microsoft", scope: "Calendars.ReadWrite Mail.Send" });
    expect(await resolveCredentialRoute(ON, P)).toEqual({ kind: "own", credentialSubject: P, provider: "microsoft" });
  });

  it("a credential an admin rebind wiped is not an own grant", async () => {
    await seedGrant(P);
    await wipeCredential(P);
    await expect(resolveCredentialRoute(ON, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});

describe("resolveCredentialRoute: flag off is own or throw", () => {
  it("own grant -> own", async () => {
    await seedGrant(P);
    expect(await resolveCredentialRoute(OFF, P)).toEqual({ kind: "own", credentialSubject: P, provider: "google" });
  });

  for (const flag of [undefined, "false", "TRUE", "1"]) {
    it(`flag ${JSON.stringify(flag)}: a usable delegation is ignored -> IdentityCredentialMissingError`, async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      const e = { ...env, DELEGATION_ENABLED: flag } as Env;
      await expect(resolveCredentialRoute(e, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    });
  }

  it("never reads delegations or calendar_sync", async () => {
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    const rec = recordingEnv(OFF);
    await expect(resolveCredentialRoute(rec.env, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(rec.sql.filter((q) => /delegations|calendar_sync/.test(q))).toEqual([]);
  });
});

describe("resolveCredentialRoute: delegated (flag on)", () => {
  it("an active delegation with a credentialed member delegate -> delegated via that delegate", async () => {
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z", { target: "exec.primary@org" });
    expect(await resolveCredentialRoute(ON, P)).toEqual<CredentialRoute>({
      kind: "delegated", credentialSubject: D1, provider: "google", calendarTarget: "exec.primary@org",
    });
  });

  it("a principal whose own credential was wiped routes through the delegate", async () => {
    await seedGrant(P);
    await wipeCredential(P);
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
  });

  it("two usable delegates, no channel: the oldest delegation, every time (no flapping)", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    for (let i = 0; i < 3; i++) expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
    // A refresh re-stamping verified_at on D2 does not move the route.
    await seedDelegation(P, D2, "2026-03-01T00:00:00.000Z");
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
  });

  it("the calendar_sync.credential_subject holder is preferred while usable", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    await setCredentialSubject(P, D2);
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D2);
  });

  it("an unusable credential_subject holder falls back to the oldest usable delegation", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    await setCredentialSubject(P, D2);
    await setStatus(env.DB, P, D2, "active", "access_lost");
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
  });

  it("a credential_subject naming the principal itself (or NULL) is no preference", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    await setCredentialSubject(P, P);
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
    await setCredentialSubject(P, null);
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
  });

  it("a credential_subject with no delegation row for this principal is ignored", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await setCredentialSubject(P, D2);
    expect((await resolveCredentialRoute(ON, P)).credentialSubject).toBe(D1);
  });

  it("a Microsoft delegation through a Microsoft delegate holding the delegation scopes", async () => {
    const e = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
    await seedGrant(D1, { provider: "microsoft", scope: MS_DELEGATION });
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z", { provider: "microsoft", target: "exec@contoso.com" });
    expect(await resolveCredentialRoute(e, P)).toEqual({
      kind: "delegated", credentialSubject: D1, provider: "microsoft", calendarTarget: "exec@contoso.com",
    });
  });
});

// Simplify W2 item 3: the candidates, each delegate's grant and users row and
// the channel's credential holder come from ONE joined read, however many
// delegations the principal has; membership is still decided in JS.
describe("resolveCredentialRoute: one candidate read", () => {
  it("three delegations, the first two unusable: the own-grant read plus one joined read", async () => {
    await seedGrant(D1);
    await wipeCredential(D1);
    await seedGrant(D2, { scope: G_BASE });
    const D3 = "asst3@org";
    await seedGrant(D3);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    await seedDelegation(P, D3, "2026-03-01T00:00:00.000Z");
    const rec = recordingEnv(ON);
    expect((await resolveCredentialRoute(rec.env, P)).credentialSubject).toBe(D3);
    expect(rec.sql).toHaveLength(2);
  });
});

describe("resolveCredentialRoute: unusable delegates are ignored", () => {
  const cases: Array<[string, () => Promise<Env | void>]> = [
    ["the delegation is access_lost", async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      await setStatus(env.DB, P, D1, "active", "access_lost");
    }],
    ["the delegate holds no grant", async () => {
      await upsertUser(env.DB, D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the delegate's credential was wiped (admin rebind)", async () => {
      await seedGrant(D1);
      await wipeCredential(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the delegate's users row is inactive", async () => {
      await seedGrant(D1);
      await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(D1).run();
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the delegate has no users row", async () => {
      await seedGrant(D1);
      await env.DB.prepare("DELETE FROM users WHERE subject = ?").bind(D1).run();
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the delegate is not on the allow-list", async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      return { ...ON, MEMBERSHIP_ALLOWLIST: "exec@org,someone@org", OPERATOR_EMAIL: "" } as Env;
    }],
    ["the delegate's grant lacks the delegation scopes (not yet re-consented)", async () => {
      await seedGrant(D1, { scope: G_BASE });
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the delegate's credential is another provider's (switched since discovery)", async () => {
      await seedGrant(D1, { provider: "microsoft", scope: MS_DELEGATION });
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z", { provider: "google" });
      return { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
    }],
    ["a Microsoft delegation while MS_PROVIDER_ENABLED is off (kill switch)", async () => {
      await seedGrant(D1, { provider: "microsoft", scope: MS_DELEGATION });
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z", { provider: "microsoft" });
      return { ...ON, MS_PROVIDER_ENABLED: "false" } as Env;
    }],
    ["a Microsoft delegate without the Microsoft delegation scopes", async () => {
      await seedGrant(D1, { provider: "microsoft", scope: "Calendars.ReadWrite Mail.Send" });
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z", { provider: "microsoft" });
      return { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
    }],
  ];

  for (const [name, seed] of cases) {
    it(`${name} -> IdentityCredentialMissingError`, async () => {
      const e = (await seed()) ?? ON;
      await expect(resolveCredentialRoute(e, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    });

    it(`${name}, with a second usable delegate -> the second delegate`, async () => {
      const e = (await seed()) ?? ON;
      await seedGrant(D2);
      await seedDelegation(P, D2, "2026-06-01T00:00:00.000Z");
      const ok = e.MEMBERSHIP_ALLOWLIST ? ({ ...e, MEMBERSHIP_ALLOWLIST: `${e.MEMBERSHIP_ALLOWLIST},${D2}` } as Env) : e;
      expect((await resolveCredentialRoute(ok, P)).credentialSubject).toBe(D2);
    });
  }

  it("no own grant and no delegation -> IdentityCredentialMissingError", async () => {
    await expect(resolveCredentialRoute(ON, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });

  it("a delegation the principal granted the other way round (P acts for D) is not P's transport", async () => {
    await seedGrant(D1);
    await seedDelegation(D1, P, "2026-01-01T00:00:00.000Z");
    await expect(resolveCredentialRoute(ON, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});

describe("resolveCredentialRoute: a delisted delegate", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs delisted_skip with path delegated_transport and no subject", async () => {
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    const info = vi.spyOn(console, "info");
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: "someone@org", OPERATOR_EMAIL: "" } as Env;
    await expect(resolveCredentialRoute(e, P)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(info).toHaveBeenCalledWith("delisted_skip", { path: "delegated_transport" });
  });
});

// The one stored-grant reader (identity_tokens) every delegation path uses.
describe("readStoredGrant / coerceProvider", () => {
  it("no row -> null", async () => {
    expect(await readStoredGrant(env, "nobody@org")).toBeNull();
  });

  it("a grant -> provider, scopes, credential, login_email and provider_subject", async () => {
    await seedGrant(D1, { provider: "microsoft", scope: MS_DELEGATION });
    await env.DB.prepare("UPDATE identity_tokens SET login_email = 'asst1.new@org', provider_subject = 't:o' WHERE account_email = ?")
      .bind(D1).run();
    expect(await readStoredGrant(env, D1)).toEqual({
      provider: "microsoft", scopes: MS_DELEGATION, hasCredential: true, loginEmail: "asst1.new@org", providerSubject: "t:o",
    });
  });

  it("a wiped credential reads hasCredential false; a NULL or unknown provider reads google", async () => {
    await seedGrant(D1);
    await wipeCredential(D1);
    expect(await readStoredGrant(env, D1)).toMatchObject({ provider: "google", hasCredential: false });
    expect(coerceProvider(null)).toBe("google");
    expect(coerceProvider(undefined)).toBe("google");
    expect(coerceProvider("yahoo")).toBe("google");
    expect(coerceProvider("microsoft")).toBe("microsoft");
  });

  it("hasRefreshCredential takes any { DB }", async () => {
    await seedGrant(D1);
    expect(await hasRefreshCredential({ DB: env.DB }, D1)).toBe(true);
    await wipeCredential(D1);
    expect(await hasRefreshCredential({ DB: env.DB }, D1)).toBe(false);
  });
});

// Whether a stored grant can carry delegated access at all, in the order the
// API refuses: no credential, then a killed provider, then missing scopes.
describe("delegateGrantRefusal", () => {
  const grant = (over: Partial<{ provider: ProviderName; scopes: string | null; hasCredential: boolean }> = {}) => ({
    provider: "google" as ProviderName, scopes: G_DELEGATION, hasCredential: true, loginEmail: null, providerSubject: null, ...over,
  });
  const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
  const MS_OFF = { ...ON, MS_PROVIDER_ENABLED: "false" } as Env;

  it("a credentialed grant with the delegation scopes -> null", () => {
    expect(delegateGrantRefusal(MS_OFF, grant())).toBeNull();
    expect(delegateGrantRefusal(MS_ON, grant({ provider: "microsoft", scopes: MS_DELEGATION }))).toBeNull();
  });

  it("no grant, or a wiped one -> identity_credential_missing (before anything else)", () => {
    expect(delegateGrantRefusal(MS_OFF, null)).toBe("identity_credential_missing");
    expect(delegateGrantRefusal(MS_OFF, grant({ provider: "microsoft", scopes: null, hasCredential: false })))
      .toBe("identity_credential_missing");
  });

  it("Microsoft with MS_PROVIDER_ENABLED not exactly \"true\" -> provider_unsupported (before scopes)", () => {
    expect(delegateGrantRefusal(MS_OFF, grant({ provider: "microsoft", scopes: null }))).toBe("provider_unsupported");
  });

  it("missing delegation scopes -> reconsent_required", () => {
    expect(delegateGrantRefusal(MS_OFF, grant({ scopes: G_BASE }))).toBe("reconsent_required");
    expect(delegateGrantRefusal(MS_ON, grant({ provider: "microsoft", scopes: "Calendars.ReadWrite" }))).toBe("reconsent_required");
  });
});

// May this delegate carry a row's transport right now (the credential route's
// test, shared with the daily maintenance)?
describe("delegateUsable", () => {
  const row = (provider: ProviderName = "google") => ({ delegate_subject: D1, provider });
  const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;

  it("a member delegate with an active users row and a usable grant of the row's provider -> true", async () => {
    await seedGrant(D1);
    expect(await delegateUsable(ON, row())).toBe(true);
  });

  it("a grant of another provider than the row's -> false", async () => {
    await seedGrant(D1);
    expect(await delegateUsable(MS_ON, row("microsoft"))).toBe(false);
  });

  it("a Microsoft row with the kill switch off -> false, with no read", async () => {
    await seedGrant(D1, { provider: "microsoft", scope: MS_DELEGATION });
    const rec = recordingEnv({ ...ON, MS_PROVIDER_ENABLED: "false" } as Env);
    expect(await delegateUsable(rec.env, row("microsoft"))).toBe(false);
    expect(rec.sql).toEqual([]);
    expect(await delegateUsable(MS_ON, row("microsoft"))).toBe(true);
  });

  it("no grant, a wiped one, missing scopes or a deactivated users row -> false", async () => {
    expect(await delegateUsable(ON, row())).toBe(false);
    await seedGrant(D1, { scope: G_BASE });
    expect(await delegateUsable(ON, row())).toBe(false);
    await seedGrant(D1);
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(D1).run();
    expect(await delegateUsable(ON, row())).toBe(false);
  });

  it("delisted: false; logs delisted_skip unless quiet", async () => {
    await seedGrant(D1);
    const listed = { ...ON, MEMBERSHIP_ALLOWLIST: "someone@org", OPERATOR_EMAIL: "" } as Env;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await delegateUsable(listed, row(), true)).toBe(false);
    expect(info).not.toHaveBeenCalled();
    expect(await delegateUsable(listed, row())).toBe(false);
    expect(info).toHaveBeenCalledWith("delisted_skip", { path: "delegated_transport" });
    info.mockRestore();
  });
});

// SR-51 (plan internal design notes §4): under act-as the
// request is carried by the ACTOR's own pair, never the principal's grant (for
// calendar work) and never another delegate's credential. One read, by pair.
describe("resolveActorRoute / resolveCredentialRoute { actor }", () => {
  it("the actor's own usable pair, even when an older delegate holds the channel", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D2, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D1, "2026-02-01T00:00:00.000Z", { target: "exec.primary@org" });
    await setCredentialSubject(P, D2);
    const want: CredentialRoute = { kind: "delegated", credentialSubject: D1, provider: "google", calendarTarget: "exec.primary@org" };
    expect(await resolveActorRoute(ON, P, D1)).toEqual(want);
    expect(await resolveCredentialRoute(ON, P, { actor: D1 })).toEqual(want);
  });

  it("the principal's own grant is not consulted for the actor's calendar work", async () => {
    await seedGrant(P);
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    expect((await resolveCredentialRoute(ON, P, { actor: D1 })).credentialSubject).toBe(D1);
  });

  it("actor === principal (or absent) is today's route", async () => {
    await seedGrant(P);
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    expect(await resolveCredentialRoute(ON, P, { actor: P })).toEqual({ kind: "own", credentialSubject: P, provider: "google" });
    expect(await resolveCredentialRoute(ON, P, {})).toEqual({ kind: "own", credentialSubject: P, provider: "google" });
  });

  it("reads only the actor's pair: no other delegate's row, no channel row", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D2, "2026-02-01T00:00:00.000Z");
    const rec = recordingEnv(ON);
    await resolveActorRoute(rec.env, P, D1);
    expect(rec.sql.filter((q) => /calendar_sync/.test(q))).toEqual([]);
    expect(rec.sql.filter((q) => /ORDER BY d.created_at/.test(q))).toEqual([]);
  });

  const failing: Array<[string, () => Promise<Env | void>]> = [
    ["the actor's pair is access_lost", async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      await setStatus(env.DB, P, D1, "active", "access_lost");
    }],
    ["the actor has no pair with the principal", async () => {
      await seedGrant(D1);
    }],
    ["the actor's credential was wiped", async () => {
      await seedGrant(D1);
      await wipeCredential(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the actor's grant lacks the delegation scopes", async () => {
      await seedGrant(D1, { scope: G_BASE });
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    }],
    ["the actor is not on the allow-list", async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      return { ...ON, MEMBERSHIP_ALLOWLIST: `${P},${D2}`, OPERATOR_EMAIL: "" } as Env;
    }],
    ["the flag is off", async () => {
      await seedGrant(D1);
      await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
      return OFF;
    }],
  ];
  for (const [name, seed] of failing) {
    it(`${name}, with P signed in and another usable delegate -> IdentityCredentialMissingError (fail closed)`, async () => {
      const e = (await seed()) ?? ON;
      await seedGrant(P);
      await seedGrant(D2);
      await seedDelegation(P, D2, "2026-06-01T00:00:00.000Z");
      await expect(resolveActorRoute(e, P, D1)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
      await expect(resolveCredentialRoute(e, P, { actor: D1 })).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    });
  }
});

// SR-51, the mail edge case: the principal's own mailbox when they hold a
// grant; else the actor's pair; never another delegate's.
describe("resolveActorMailRoute", () => {
  it("the principal's own grant first", async () => {
    await seedGrant(P);
    await seedGrant(D1);
    await seedDelegation(P, D1, "2026-01-01T00:00:00.000Z");
    expect(await resolveActorMailRoute(ON, P, D1)).toEqual({ kind: "own", credentialSubject: P, provider: "google" });
  });

  it("no principal grant: the actor's pair, not the older delegate's", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D2, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D1, "2026-02-01T00:00:00.000Z");
    expect((await resolveActorMailRoute(ON, P, D1)).credentialSubject).toBe(D1);
  });

  it("no principal grant and an unusable actor pair -> IdentityCredentialMissingError", async () => {
    await seedGrant(D1);
    await seedGrant(D2);
    await seedDelegation(P, D2, "2026-01-01T00:00:00.000Z");
    await seedDelegation(P, D1, "2026-02-01T00:00:00.000Z");
    await setStatus(env.DB, P, D1, "active", "access_lost");
    await expect(resolveActorMailRoute(ON, P, D1)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});
