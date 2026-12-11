// Delegated access, card T8 test 5 (plan §4.9, decision 19): a Microsoft
// principal pre-created by discovery is anchored on their immutable Entra
// identity (delegations.principal_anchor = "tid:oid"), so their FIRST
// sign-in binds to that subject even when the token's email differs from
// the mailbox address the assistant named. Only the id_token's tid:oid may
// bind (never a Graph mail attribute, the nOAuth class), only for a subject
// that has never signed in, and only under DELEGATION_ENABLED. Google needs
// no step: its subject is the address.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { resolveSubject, storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const P = "exec@contoso.com"; // the subject discovery created (the mailbox address)
const LOGIN = "exec.new@contoso.com"; // the email this sign-in's token carries
const ANCHOR = "tid-1:oid-1";

async function row(owner: string, delegate: string, provider: string, anchor: string | null) {
  await env.DB.prepare(
    `INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, principal_anchor, created_at)
     VALUES (?, ?, ?, ?, 'active', ?, '2026-11-01T00:00:00.000Z')`,
  ).bind(owner, delegate, provider, owner, anchor).run();
}

beforeEach(async () => {
  for (const t of ["delegations", "identity_tokens", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await upsertUser(env.DB, P);
  await row(P, "asst@contoso.com", "microsoft", ANCHOR);
});
afterEach(() => vi.restoreAllMocks());

describe("resolveSubject: the delegation anchor", () => {
  it("a Microsoft first sign-in whose tid:oid is a principal's anchor resolves to that principal, even under another email", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await resolveSubject(ON, "microsoft", ANCHOR, LOGIN)).toBe(P);
    const lines = JSON.stringify(info.mock.calls);
    expect(lines).toContain("identity_bound_by_delegation_anchor");
    expect(lines).not.toContain(P);
    expect(lines).not.toContain(LOGIN);
    expect(lines).not.toContain("oid-1");
  });

  it("the credential row is then created under that subject with login_email = the token's email", async () => {
    const subject = await resolveSubject(ON, "microsoft", ANCHOR, LOGIN);
    await storeIdentityTokens(ON, subject, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" }, "microsoft", ANCHOR, LOGIN);
    const it = await env.DB.prepare("SELECT account_email, provider, provider_subject, login_email FROM identity_tokens").all();
    expect(it.results).toEqual([{ account_email: P, provider: "microsoft", provider_subject: ANCHOR, login_email: LOGIN }]);
    // From then on the credential row itself anchors them.
    expect(await resolveSubject(ON, "microsoft", ANCHOR, "yet.another@contoso.com")).toBe(P);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())?.n).toBe(1);
  });

  // Security fix 1: delegation is off without a non-empty allow-list, so the
  // anchor never binds there.
  it("flag on without an allow-list: the anchor does not bind", async () => {
    const noList = { ...ON, MEMBERSHIP_ALLOWLIST: "" } as Env;
    expect(await resolveSubject(noList, "microsoft", ANCHOR, LOGIN)).toBe(LOGIN);
  });

  it("no matching anchor: today's email rule", async () => {
    expect(await resolveSubject(ON, "microsoft", "tid-1:oid-2", LOGIN)).toBe(LOGIN);
  });

  it("Google is unchanged: the anchor lookup never runs", async () => {
    await row("g-exec@contoso.com", "g-asst@contoso.com", "google", ANCHOR);
    expect(await resolveSubject(ON, "google", ANCHOR, LOGIN)).toBe(LOGIN);
  });

  it("a principal who already holds a credential row is never re-bound by the anchor", async () => {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject, login_email) VALUES (?,?,?,?,?,?,?)",
    ).bind(P, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "microsoft", "tid-1:oid-someone-else", P).run();
    expect(await resolveSubject(ON, "microsoft", ANCHOR, LOGIN)).toBe(LOGIN);
  });

  it("an anchor two principals carry is ambiguous: the email rule, never a guess", async () => {
    await upsertUser(env.DB, "other@contoso.com");
    await row("other@contoso.com", "asst@contoso.com", "microsoft", ANCHOR);
    expect(await resolveSubject(ON, "microsoft", ANCHOR, LOGIN)).toBe(LOGIN);
  });

  it("with DELEGATION_ENABLED off: today's email rule", async () => {
    expect(await resolveSubject(env as Env, "microsoft", ANCHOR, LOGIN)).toBe(LOGIN);
  });
});

// Phase B fix 3: a Microsoft sign-in proves which directory object owns the
// subject. A Microsoft delegation row on this owner anchored on a DIFFERENT
// tid:oid was paired against another mailbox object (a squatted or
// reassigned address) and is deleted in the sign-in's batch, only when the
// credential write applies. No notice; one log line with a count.
describe("storeIdentityTokens: rows anchored on another object", () => {
  const tok = { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" };
  const anchors = async () =>
    (await env.DB.prepare("SELECT delegate_subject AS d FROM delegations WHERE owner_subject = ? ORDER BY d").bind(P).all<{ d: string }>())
      .results.map((r) => r.d);

  beforeEach(async () => {
    await row(P, "squatter-asst@contoso.com", "microsoft", "tid-1:oid-squatted");
    await row(P, "nullanchor-asst@contoso.com", "microsoft", null);
  });

  it("a Microsoft sign-in as A deletes the owner's rows anchored elsewhere, keeps A's and unanchored ones, logs a count", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await storeIdentityTokens(ON, P, { ...tok }, "microsoft", ANCHOR, P);
    expect(await anchors()).toEqual(["asst@contoso.com", "nullanchor-asst@contoso.com"]);
    expect(info).toHaveBeenCalledWith("delegation_anchor_mismatch", { deleted: 1 });
    expect(JSON.stringify(info.mock.calls)).not.toContain("oid-squatted");
  });

  it("a refused rebind (REFUSE_PROVIDER_REBIND, another object bound) deletes nothing", async () => {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject, login_email) VALUES (?,?,?,?,?,?,?)",
    ).bind(P, new Uint8Array([1]).buffer, "s", "2026-01-01T00:00:00Z", "microsoft", "tid-1:oid-squatted", P).run();
    const REFUSE = { ...ON, REFUSE_PROVIDER_REBIND: "true" } as Env;
    await expect(storeIdentityTokens(REFUSE, P, { ...tok }, "microsoft", ANCHOR, P)).rejects.toThrow("provider_rebind_refused");
    expect(await anchors()).toEqual(["asst@contoso.com", "nullanchor-asst@contoso.com", "squatter-asst@contoso.com"]);
  });

  it("a Google sign-in leaves Microsoft anchors to the provider-switch rule", async () => {
    await env.DB.prepare("DELETE FROM delegations WHERE provider = 'microsoft'").run();
    await row(P, "g-asst@contoso.com", "google", null);
    await storeIdentityTokens(ON, P, { ...tok }, "google", "g-sub", P);
    expect(await anchors()).toEqual(["g-asst@contoso.com"]);
  });
});
