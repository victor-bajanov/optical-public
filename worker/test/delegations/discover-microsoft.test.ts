// Delegated access, Microsoft (plan internal design notes
// §4.5, §4.9, card T12; decisions 19, 27, 28, 32): discovery through a
// Microsoft delegate's own credential. A Microsoft principal is identified by
// the immutable directory anchor "<tid>:<oid>" (GET /users/{p}), never by
// mail alone (nOAuth: `mail` is admin-settable), and the mail address and the
// UPN of one anchor are one identity (a principal whose sign-in address is
// the UPN while their calendar lives at the mailbox address is not a rename).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  discoverPair,
  refreshListing,
  type DiscoveryDeps,
  type PrincipalIdentity,
} from "../../src/delegations/discover";
import {
  DelegationScopeMissingError,
  ProviderUnsupportedError,
  type DelegationVerifier,
  type ListedCalendar,
  type VerifyOutcome,
} from "../../src/delegations/verify-access";
import type { DelegationNotice } from "../../src/delegations/notices";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser, getUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { getDelegation, upsertDiscovered, setStatus } from "../../src/db/delegations";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const TID = "tid-1";
const D = "asst@org.test";
const D2 = "asst2@org.test";
const M = "bob@org.test"; // Bob's mailbox (Graph mail, calendar owner.address)
const U = "bob.smith@org.test"; // Bob's UPN, a different address
const A = `${TID}:oid-bob`; // Bob's anchor
const T0 = new Date("2026-11-02T00:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
const ACT_AS_WINDOW = 61_000; // past ACT_AS_VERIFY_THROTTLE_MS

const MS_BASE = "Calendars.ReadWrite Mail.Send";
const MS_DELEGATION = [MS_BASE, ...DELEGATION_SCOPES.microsoft].join(" ");
const G_DELEGATION = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;

async function seedGrant(subject: string, opts: {
  provider?: ProviderName; scope?: string; loginEmail?: string; providerSubject?: string;
} = {}) {
  await upsertUser(env.DB, subject);
  const provider = opts.provider ?? "microsoft";
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? (provider === "microsoft" ? MS_DELEGATION : G_DELEGATION) },
    provider, opts.providerSubject ?? `${TID}:oid-${subject}`, opts.loginEmail,
  );
}

/** Bob's directory object as a Microsoft verify reports it. */
function bob(opts: { anchor?: string; mail?: string | null; upn?: string; mailbox?: string; role?: "write" | "write_private" } = {}): VerifyOutcome {
  const mail = opts.mail === undefined ? M : opts.mail;
  const upn = opts.upn ?? U;
  const mailbox = opts.mailbox ?? mail ?? upn;
  return {
    kind: "writable", accessRole: opts.role ?? "write", calendarTarget: mailbox, timeZone: null,
    principal: {
      anchor: opts.anchor ?? A, mail,
      addresses: [...new Set([mail, upn, mailbox].filter((a): a is string => !!a))],
      predictedSubject: mail ?? upn,
    },
  };
}

function fakeVerifier(opts: {
  verify?: (address: string, o: { insert: boolean; expectAnchor?: string | null }) => VerifyOutcome | Error;
  list?: ListedCalendar[];
} = {}) {
  const calls = { list: 0, verify: [] as Array<{ address: string; insert: boolean; expectAnchor?: string | null }> };
  const verifier: DelegationVerifier = {
    async list() { calls.list++; return opts.list ?? []; },
    async verify(address, o) {
      calls.verify.push({ address, ...o });
      const r = opts.verify?.(address, o) ?? { kind: "not_found" as const };
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { verifier, calls };
}

/** Bob's own token, read with his own credential: his mailbox. */
const bobsOwnRead = async (): Promise<PrincipalIdentity | null> => ({ email: M, providerSubject: null });

/** The principal's own sharing (decision 37), read with their own grant:
 *  "denied" unless a test says otherwise. Never the network. */
function harness(
  v: DelegationVerifier, identity: DiscoveryDeps["principalIdentity"] = bobsOwnRead,
  privateAccess: "granted" | "denied" = "denied",
) {
  const notices: DelegationNotice[] = [];
  const hook = vi.fn(async (_e: Env, _p: string, _d: string) => {});
  const principalIdentity = vi.fn(identity!);
  const principalPrivateAccess = vi.fn(async (_e: Env, _p: string, _pr: ProviderName, _a: readonly string[]) => privateAccess);
  const deps: DiscoveryDeps = {
    verifierFor: () => v,
    notify: async (_e, n) => { notices.push(n); },
    onPrincipalBootstrapped: hook,
    onCalendarTargetMoved: async () => {},
    principalIdentity,
    principalPrivateAccess,
  };
  return { deps, notices, hook, principalIdentity, principalPrivateAccess };
}

async function row(owner: string, delegate = D) {
  return env.DB.prepare("SELECT * FROM delegations WHERE owner_subject = ? AND delegate_subject = ?").bind(owner, delegate).first();
}

async function count(table: string) {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
}

function logged(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => String(c[0]));
}

async function seedMsRow(owner: string, opts: { delegate?: string; target?: string; anchor?: string | null } = {}) {
  await upsertDiscovered(env.DB, {
    owner, delegate: opts.delegate ?? D, provider: "microsoft", calendarTarget: opts.target ?? M, accessRole: "write",
    principalAnchor: opts.anchor === undefined ? A : opts.anchor,
  }, T0);
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  await seedGrant(D);
});
afterEach(() => vi.restoreAllMocks());

describe("bootstrap of a never-signed-in Microsoft principal (decision 19)", () => {
  it("named by the mailbox: users row keyed on mail, principal_anchor stored, done category seeded, no home_tz, notice and hook", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier);
    const out = await discoverPair(ON, D, M, T0, h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "created" });
    expect(calls.verify).toEqual([{ address: M, insert: true, expectAnchor: null }]);
    expect(await row(M)).toMatchObject({
      owner_subject: M, provider: "microsoft", calendar_target: M, status: "active", access_role: "write", principal_anchor: A,
    });
    const user = await getUser(env.DB, M);
    expect(user).toMatchObject({ is_active: 1, home_tz: null, done_color_id: "Optical Done" });
    expect(h.notices).toEqual([{ kind: "discovered", to: "principal", principal: M, delegate: D }]);
    expect(h.hook).toHaveBeenCalledWith(expect.anything(), M, D);
    // Never signed in: no identity read.
    expect(h.principalIdentity).not.toHaveBeenCalled();
  });

  it("named by the UPN: the subject is still the mail, the calendar_target the mailbox; the prediction is logged by field, never by address", async () => {
    const log = vi.spyOn(console, "log");
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const out = await discoverPair(ON, D, U, T0, harness(verifier).deps);
    expect(out).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: M, calendar_target: M } });
    expect(await getUser(env.DB, U)).toBeNull();
    const lines = logged(log);
    expect(lines.some((l) => l.includes("subject_predicted_from") && l.includes('"field":"mail"'))).toBe(true);
    expect(lines.filter((l) => l.includes("subject_predicted_from")).every((l) => !l.includes("@"))).toBe(true);
  });

  it("no mail: the subject is the UPN", async () => {
    const log = vi.spyOn(console, "log");
    const { verifier } = fakeVerifier({ verify: () => bob({ mail: null, mailbox: U }) });
    expect(await discoverPair(ON, D, U, T0, harness(verifier).deps))
      .toMatchObject({ ok: true, row: { owner_subject: U, calendar_target: U, principal_anchor: A } });
    expect(logged(log).some((l) => l.includes("subject_predicted_from") && l.includes('"field":"userPrincipalName"'))).toBe(true);
  });

  // Decision 38 (card T13 LOW fix): mail on another domain than the UPN never
  // keys the subject, so the log must name the field actually used.
  it("mail on a foreign domain: the subject is the UPN, and the log says userPrincipalName", async () => {
    const log = vi.spyOn(console, "log");
    const X = "x@other.test";
    const out = bob({ mail: X, mailbox: X });
    if (out.kind !== "writable" || !out.principal) throw new Error("fixture");
    out.principal.predictedSubject = U;
    const { verifier } = fakeVerifier({ verify: () => out });
    expect(await discoverPair(ON, D, U, T0, harness(verifier).deps)).toMatchObject({ ok: true, row: { owner_subject: U } });
    const lines = logged(log).filter((l) => l.includes("subject_predicted_from"));
    expect(lines.some((l) => l.includes('"field":"userPrincipalName"'))).toBe(true);
    expect(lines.some((l) => l.includes('"field":"mail"'))).toBe(false);
  });

  it("an address that is none of the object's addresses: target_mismatch, nothing written", async () => {
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, "alias@org.test", T0, harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
    expect(await getUser(env.DB, M)).toBeNull();
  });

  // Decision 37, phase 2: only the principal's own sharing, read with their
  // own grant, gives a Microsoft pair write_private.
  it("a never-signed-in principal stores write even when the verify reads write_private, with no private-access read", async () => {
    const { verifier } = fakeVerifier({ verify: () => bob({ role: "write_private" }) });
    const h = harness(verifier, bobsOwnRead, "granted");
    await discoverPair(ON, D, M, T0, h.deps);
    expect(await row(M)).toMatchObject({ access_role: "write" });
    expect(h.principalPrivateAccess).not.toHaveBeenCalled();
  });

  it("a principal with their own grant whose sharing grants private access: write_private, asked about the delegate's address", async () => {
    await seedGrant(M, { providerSubject: A });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier, bobsOwnRead, "granted");
    expect(await discoverPair(ON, D, M, T0, h.deps)).toMatchObject({ ok: true, outcome: "created" });
    expect(await row(M)).toMatchObject({ access_role: "write_private" });
    expect(h.principalPrivateAccess).toHaveBeenCalledWith(expect.anything(), M, "microsoft", [D]);
  });

  it("a principal with their own grant whose sharing does not: write", async () => {
    await seedGrant(M, { providerSubject: A });
    const { verifier } = fakeVerifier({ verify: () => bob({ role: "write_private" }) });
    await discoverPair(ON, D, M, T0, harness(verifier, bobsOwnRead, "denied").deps);
    expect(await row(M)).toMatchObject({ access_role: "write" });
  });
});

describe("nOAuth: a Microsoft principal binds by the immutable anchor, never by mail alone (carry-forward 2)", () => {
  it("the predicted subject is a Microsoft account anchored elsewhere: refused, nothing written, nobody told", async () => {
    await seedGrant(M, { providerSubject: `${TID}:oid-impostor` });
    const log = vi.spyOn(console, "log");
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, U, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
    expect(h.notices).toEqual([]);
    expect(logged(log).some((l) => l.includes("verify_access_failed") && l.includes("identity_mismatch"))).toBe(true);
  });

  it("the same when the header names the mailbox itself", async () => {
    await seedGrant(M, { providerSubject: `${TID}:oid-impostor` });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("a Microsoft account with no provider subject cannot be confirmed: refused", async () => {
    await seedGrant(M);
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = NULL WHERE account_email = ?").bind(M).run();
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("the predicted subject holds a Google grant: 409 provider_mismatch", async () => {
    await seedGrant(M, { provider: "google" });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, U, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(await count("delegations")).toBe(0);
  });

  it("a principal who signed in under their UPN (subject U, anchor A), named by the mailbox: the pair is (owner U, calendar_target M), no users row for M", async () => {
    await seedGrant(U, { providerSubject: A, loginEmail: U });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier);
    const out = await discoverPair(ON, D, M, T0, h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: U, calendar_target: M, principal_anchor: A } });
    expect(await getUser(env.DB, M)).toBeNull();
    // A grant holder: their own token was read, and no bootstrap hook (they arm their own channel).
    expect(h.principalIdentity).toHaveBeenCalledWith(expect.anything(), U, "microsoft");
    expect(h.hook).not.toHaveBeenCalled();
    expect(h.notices).toEqual([{ kind: "discovered", to: "principal", principal: U, delegate: D }]);
  });

  it("another delegate already bootstrapped the principal: a second delegate naming the UPN joins the same subject", async () => {
    await seedGrant(D2);
    await upsertUser(env.DB, M);
    await seedMsRow(M, { delegate: D2 });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, U, T0, harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "created", row: { owner_subject: M, calendar_target: M, principal_anchor: A } });
    expect(await getUser(env.DB, U)).toBeNull();
  });

  it("two subjects hold the anchor: ambiguous, refused, nothing written", async () => {
    await seedGrant(U, { providerSubject: A });
    await seedGrant(D2);
    await upsertUser(env.DB, M);
    await seedMsRow(M, { delegate: D2 });
    const log = vi.spyOn(console, "log");
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, M, D)).toBeNull();
    expect(await getDelegation(env.DB, U, D)).toBeNull();
    expect(logged(log).some((l) => l.includes("ambiguous_account"))).toBe(true);
  });

  it("the named address is an existing subject while the anchor belongs to another account: ambiguous, refused", async () => {
    await seedGrant(U, { providerSubject: A });
    await upsertUser(env.DB, M); // M is someone Optical already knows, under no anchor
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("the anchor's account is the actor: refused as self", async () => {
    // The verifier never answers with the delegate's own object; the D1 side
    // refuses it too.
    const { verifier } = fakeVerifier({ verify: () => bob({ anchor: `${TID}:oid-${D}` }) });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("the anchor's account is off the allow-list: owner_not_member", async () => {
    await seedGrant(U, { providerSubject: A });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: `${D},${M}` } as Env;
    expect(await discoverPair(e, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(await count("delegations")).toBe(0);
  });
});

describe("Microsoft identity check: the principal's own token and the stored anchor (T6b carry-forward)", () => {
  it("a grant holder whose own token reads another mailbox: refused, nothing written", async () => {
    await seedGrant(M, { providerSubject: A, loginEmail: U });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier, async () => ({ email: "someone.else@org.test", providerSubject: null }));
    expect(await discoverPair(ON, D, M, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("a grant holder whose own token reads their UPN (one of the object's addresses): accepted", async () => {
    await seedGrant(M, { providerSubject: A, loginEmail: U });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier, async () => ({ email: U, providerSubject: null }));
    expect(await discoverPair(ON, D, M, T0, h.deps)).toMatchObject({ ok: true, outcome: "created" });
  });

  it("an identity read that reports a provider subject other than the stored one: refused", async () => {
    await seedGrant(M, { providerSubject: A });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    const h = harness(verifier, async () => ({ email: M, providerSubject: `${TID}:oid-other` }));
    expect(await discoverPair(ON, D, M, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
  });

  it("no usable credential to read with: unconfirmed_account, refused", async () => {
    await seedGrant(M, { providerSubject: A });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier, async () => null).deps))
      .toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
  });
});

describe("mailbox vs UPN is not a rename (carry-forward 3)", () => {
  // Bob was bootstrapped as M (mail) by D; he then signed in, and the
  // anchor bound the sign-in to M, whose login_email is his UPN.
  beforeEach(async () => {
    await seedGrant(M, { providerSubject: A, loginEmail: U });
    await seedMsRow(M);
  });

  it("site A (discoverPair): a header naming the mailbox, the row's calendar_target, answers from the row with no provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toMatchObject({ ok: true, outcome: "existing" });
    expect(calls.verify).toEqual([]);
  });

  it("site A: a header naming the UPN (his sign-in address) answers from the anchored row too", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, U, T0, harness(verifier).deps)).toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: M } });
    expect(calls.verify).toEqual([]);
  });

  it("site A: a second delegate with no row naming the mailbox is verified live and bound by the anchor", async () => {
    await seedGrant(D2);
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D2, M, T0, harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "created", row: { owner_subject: M, calendar_target: M, principal_anchor: A } });
    expect(calls.verify).toHaveLength(1);
  });

  it("site A with no anchored row at all: verified live; the same anchor acts, another anchor is refused", async () => {
    await env.DB.prepare("DELETE FROM delegations").run();
    const same = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(same.verifier).deps)).toMatchObject({ ok: true, row: { owner_subject: M } });
    await env.DB.prepare("DELETE FROM delegations").run();
    // M now names another directory object (the mailbox was reassigned).
    const other = fakeVerifier({ verify: () => bob({ anchor: `${TID}:oid-new-holder` }) });
    expect(await discoverPair(ON, D, M, later(ACT_AS_WINDOW), harness(other.verifier).deps))
      .toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await count("delegations")).toBe(0);
  });

  it("site B (refreshListing): an active row on the mailbox is not marked access_lost as an old address; listed, it is refreshed", async () => {
    const { verifier } = fakeVerifier({
      list: [{ calendarTarget: M, accessRole: "write", primary: false }],
    });
    const h = harness(verifier, bobsOwnRead, "granted");
    const out = await refreshListing(ON, D, later(1000), h.deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 1, lost: 0 });
    // Decision 37: Bob signed in, and his own sharing grants D private access.
    expect(await row(M)).toMatchObject({ status: "active", access_role: "write_private" });
    expect(h.principalPrivateAccess).toHaveBeenCalledWith(expect.anything(), M, "microsoft", [D]);
  });

  it("site B: a listing entry reading write_private is settled too: Bob's sharing says no, so write", async () => {
    await env.DB.prepare("UPDATE delegations SET access_role = 'write_private'").run();
    const { verifier } = fakeVerifier({ list: [{ calendarTarget: M, accessRole: "write_private", primary: false }] });
    await refreshListing(ON, D, later(1000), harness(verifier, bobsOwnRead, "denied").deps);
    expect(await row(M)).toMatchObject({ status: "active", access_role: "write" });
  });

  it("site B: an unlisted active Microsoft row is re-verified with its anchor (expectAnchor), never by address alone", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    await refreshListing(ON, D, later(1000), harness(verifier, bobsOwnRead, "granted").deps);
    expect(calls.verify).toEqual([{ address: M, insert: false, expectAnchor: A }]);
    // The per-row re-verify settles the role through the same path.
    expect(await row(M)).toMatchObject({ status: "active", access_role: "write_private" });
  });

  it("site B: an access_lost row on the mailbox, listed again, is re-verified with its anchor and reactivated", async () => {
    await setStatus(env.DB, M, D, "active", "access_lost", T0);
    const { verifier, calls } = fakeVerifier({
      list: [{ calendarTarget: M, accessRole: "write", primary: false }],
      verify: () => bob(),
    });
    const out = await refreshListing(ON, D, later(1000), harness(verifier, bobsOwnRead, "granted").deps);
    expect(out).toMatchObject({ reactivated: 1 });
    expect(calls.verify).toEqual([{ address: M, insert: false, expectAnchor: A }]);
    // The access_lost re-verify settles the role too.
    expect(await row(M)).toMatchObject({ status: "active", access_role: "write_private" });
  });

  it("site B: a listed access_lost row whose address now names another object stays lost", async () => {
    await setStatus(env.DB, M, D, "active", "access_lost", T0);
    const { verifier } = fakeVerifier({
      list: [{ calendarTarget: M, accessRole: "write", primary: false }],
      verify: (_a, o) => (o.expectAnchor === A ? { kind: "not_found" } : bob()),
    });
    expect(await refreshListing(ON, D, later(1000), harness(verifier).deps)).toMatchObject({ reactivated: 0 });
    expect(await row(M)).toMatchObject({ status: "access_lost" });
  });

  it("control: a Microsoft row whose anchor is not the principal's own is still an old address (decision 32)", async () => {
    await env.DB.prepare("UPDATE delegations SET principal_anchor = ? WHERE owner_subject = ?").bind(`${TID}:oid-other`, M).run();
    const { verifier } = fakeVerifier({ list: [{ calendarTarget: M, accessRole: "write", primary: false }] });
    const out = await refreshListing(ON, D, later(1000), harness(verifier).deps);
    expect(out).toMatchObject({ lost: 1 });
    expect(await row(M)).toMatchObject({ status: "access_lost" });
  });
});


describe("Microsoft refusals and the throttle (carry-forward 4)", () => {
  it("a Microsoft delegate whose grant lacks the delegation scopes: 403 reconsent_required, no provider call", async () => {
    await seedGrant(D, { scope: MS_BASE });
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "reconsent_required" });
    expect(calls.verify).toEqual([]);
  });

  it("a grant carrying exactly the two decided scopes (no Mail.Send.Shared) is eligible", async () => {
    await seedGrant(D, { scope: `${MS_BASE} Calendars.ReadWrite.Shared User.ReadBasic.All` });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toMatchObject({ ok: true });
  });

  it("MS_PROVIDER_ENABLED off (the Microsoft kill switch): 409 provider_unsupported, no provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair({ ...ON, MS_PROVIDER_ENABLED: "false" } as Env, D, M, T0, harness(verifier).deps))
      .toEqual({ ok: false, status: 409, error: "provider_unsupported" });
    expect(calls.verify).toEqual([]);
  });

  for (const [name, err, expected] of [
    ["a scope 403 (reconsent_required)", new DelegationScopeMissingError(), { ok: false, status: 403, error: "reconsent_required" }],
    ["a provider with no verify branch (provider_unsupported)", new ProviderUnsupportedError("microsoft"), { ok: false, status: 409, error: "provider_unsupported" }],
  ] as const) {
    it(`code-review #10: ${name} from the verify releases the throttle`, async () => {
      let fail = true;
      const { verifier, calls } = fakeVerifier({ verify: () => (fail ? err : bob()) });
      const h = harness(verifier);
      expect(await discoverPair(ON, D, M, T0, h.deps)).toEqual(expected);
      fail = false;
      expect(await discoverPair(ON, D, M, later(1000), h.deps)).toMatchObject({ ok: true, outcome: "created" });
      expect(calls.verify).toHaveLength(2);
    });
  }
});

describe("an operational access failure on a Microsoft row re-verifies against the row's anchor", () => {
  it("handleDelegatedDenial passes expectAnchor: an address that now names another object reads as lost", async () => {
    const { handleDelegatedDenial } = await import("../../src/delegations/access-denied");
    const { CalendarAccessDeniedError } = await import("../../src/providers/calendar-provider");
    await upsertUser(env.DB, M);
    await seedMsRow(M);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (_a, o) => (o.expectAnchor === A ? { kind: "not_found" } : bob()) });
    const h = harness(verifier);
    expect(await handleDelegatedDenial(ON, new CalendarAccessDeniedError(404, "ErrorItemNotFound", { principal: M, delegate: D }), { now: later(1000), deps: h.deps }))
      .toBe("lost");
    expect(calls.verify).toEqual([{ address: M, insert: false, expectAnchor: A }]);
  });
});

describe("a principal keyed on their UPN, whose calendar is the mailbox: the mailbox resolves to the anchored row's owner", () => {
  // Bob signed in first, under his UPN (subject U, anchor A); D's row is
  // (owner U, calendar_target M) from a header that named the mailbox.
  beforeEach(async () => {
    await seedGrant(U, { providerSubject: A, loginEmail: U });
    await seedMsRow(U);
  });

  it("an active row: the mailbox answers from the row, no provider call, not ambiguous", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: U } });
    expect(calls.verify).toEqual([]);
  });

  it("an access_lost row: one live verify of the mailbox reactivates it", async () => {
    await setStatus(env.DB, U, D, "active", "access_lost", T0);
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, later(1000), harness(verifier, async () => ({ email: M, providerSubject: null })).deps))
      .toMatchObject({ ok: true, outcome: "reactivated", row: { owner_subject: U, status: "active" } });
    expect(calls.verify).toHaveLength(1);
    expect(await count("delegations")).toBe(1);
  });

  it("control: the mailbox is also an existing subject: still ambiguous", async () => {
    await upsertUser(env.DB, M);
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([]);
  });
});

describe("adjudicated fixes (T12 review)", () => {
  it("fix 2: the chosen owner already has a row anchored on another object: identity_mismatch, no (M, D) row", async () => {
    await seedGrant(D2);
    await upsertUser(env.DB, M);
    await seedMsRow(M, { delegate: D2, anchor: A });
    const { verifier } = fakeVerifier({ verify: () => bob({ anchor: "tid-2:oid-q" }) });
    const log = vi.spyOn(console, "log");
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, M, D)).toBeNull();
    expect(logged(log).some((l) => l.includes("identity_mismatch"))).toBe(true);
  });

  it("fix 2: a never-signed-in principal with a Google delegation: a Microsoft delegate gets 409 provider_mismatch, no provider call", async () => {
    await seedGrant(D2, { provider: "google" });
    await upsertUser(env.DB, M);
    await upsertDiscovered(env.DB, { owner: M, delegate: D2, provider: "google", calendarTarget: M, accessRole: "writer" }, T0);
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(calls.verify).toEqual([]);
  });

  it("fix 2: a never-signed-in principal with a Microsoft delegation: a Google delegate gets 409 provider_mismatch", async () => {
    await seedGrant(D2, { provider: "google" });
    await upsertUser(env.DB, M);
    await seedMsRow(M, { delegate: D });
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "writable", accessRole: "writer", calendarTarget: M, timeZone: null }) });
    expect(await discoverPair(ON, D2, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(calls.verify).toEqual([]);
  });

  it("fix 2: the re-verify of an access_lost Microsoft row is checked against the row's anchor", async () => {
    await upsertUser(env.DB, M);
    await seedMsRow(M);
    await setStatus(env.DB, M, D, "active", "access_lost", T0);
    const { verifier, calls } = fakeVerifier({ verify: () => bob() });
    await discoverPair(ON, D, M, later(1000), harness(verifier).deps);
    expect(calls.verify).toEqual([{ address: M, insert: true, expectAnchor: A }]);
  });

  it("fix 4: an active row anchored on another object than the principal's Microsoft grant is never served as existing", async () => {
    await upsertUser(env.DB, M);
    await seedMsRow(M, { anchor: "tid-2:oid-q" });
    await seedGrant(M, { providerSubject: A });
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toMatchObject({ ok: false, status: 403 });
    expect(calls.verify).toHaveLength(1);
  });

  it("fix 4: an active Microsoft row whose principal now holds a Google grant: 409 provider_mismatch, not existing", async () => {
    await upsertUser(env.DB, M);
    await seedMsRow(M);
    await seedGrant(M, { provider: "google" });
    const { verifier } = fakeVerifier({ verify: () => bob() });
    expect(await discoverPair(ON, D, M, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
  });

  it("fix 5: a directory read refused for a missing scope leaves a listed-out row active, with no notices", async () => {
    await upsertUser(env.DB, M);
    await seedMsRow(M);
    const { verifier } = fakeVerifier({ verify: () => new DelegationScopeMissingError() });
    const h = harness(verifier);
    await refreshListing(ON, D, later(1000), h.deps);
    expect(await row(M)).toMatchObject({ status: "active" });
    expect(h.notices).toEqual([]);
  });

  it("fix 8: onOldAddress is exported and anchor-aware (for the maintenance cron)", async () => {
    const { onOldAddress } = await import("../../src/delegations/discover");
    await seedGrant(M, { providerSubject: A, loginEmail: U });
    await seedMsRow(M);
    expect(await onOldAddress(env, (await getDelegation(env.DB, M, D))!)).toBe(false);
    await env.DB.prepare("UPDATE delegations SET principal_anchor = ?").bind("tid-2:oid-q").run();
    expect(await onOldAddress(env, (await getDelegation(env.DB, M, D))!)).toBe(true);
  });
});

describe("code-review #1: the listing's re-verify verdict (Microsoft)", () => {
  async function audits(action: string) {
    return (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").bind(action).first<{ n: number }>())!.n;
  }

  it("an access_lost row listed at M whose anchored verify reads ANOTHER mailbox (new@) stays lost: no reactivation, no audit", async () => {
    await seedGrant(M, { providerSubject: A, loginEmail: U });
    await seedMsRow(M);
    await setStatus(env.DB, M, D, "active", "access_lost", T0);
    const { verifier, calls } = fakeVerifier({
      list: [{ calendarTarget: M, accessRole: "write", primary: false }],
      verify: () => bob({ mailbox: "new@org.test" }),
    });
    const h = harness(verifier);
    expect(await refreshListing(ON, D, later(1000), h.deps)).toMatchObject({ reactivated: 0, refreshed: 0 });
    expect(calls.verify).toEqual([{ address: M, insert: false, expectAnchor: A }]);
    expect(await row(M)).toMatchObject({ status: "access_lost", calendar_target: M });
    expect(await audits("act_as_reactivated")).toBe(0);
    expect(h.notices).toEqual([]);
  });

  it("a never-signed-in principal keyed on their UPN: the access_lost row at M, listed and verified, is reactivated", async () => {
    // Bootstrapped by D from a header naming the UPN, with no mail on the
    // UPN's domain: subject U, calendar_target the mailbox M, no grant.
    await upsertUser(env.DB, U);
    await seedMsRow(U);
    await setStatus(env.DB, U, D, "active", "access_lost", T0);
    const { verifier, calls } = fakeVerifier({
      list: [{ calendarTarget: M, accessRole: "write", primary: false }],
      verify: () => bob(),
    });
    const h = harness(verifier);
    expect(await refreshListing(ON, D, later(1000), h.deps)).toMatchObject({ reactivated: 1 });
    expect(calls.verify).toEqual([{ address: M, insert: false, expectAnchor: A }]);
    expect(await row(U)).toMatchObject({ status: "active", calendar_target: M });
    expect(await audits("act_as_reactivated")).toBe(1);
  });
});
