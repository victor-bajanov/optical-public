// Delegated access, discovery (plan internal design notes
// §4.5, §4.2 scenarios A/C/E/F, invariants §4.12 8, 9 and 11): the provider's
// calendar sharing is the delegation. A delegation row is written only from a
// reading taken with the delegate's own token. A pair is created only by a
// targeted verify of one pair (the act-as header's miss path, card T4); the
// listing refresh (listActAs, each delegate sign-in) only updates existing
// rows (decision 31). Bootstrap of a pair is one D1 batch (principal's users
// row, the delegation row, the act_as_discovered audit), then the notice, then
// the post-bootstrap hook (card T5 arms the channel there).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  discoverPair,
  refreshListing,
  isActorAddress,
  ACT_AS_VERIFY_THROTTLE_MS,
  discoveryDeps,
  hasConflictingRow,
  refusalFor,
  __setDiscoveryDepsForTests,
  type DiscoveryDeps,
} from "../../src/delegations/discover";
import { armBootstrappedPrincipal, rotateMovedTarget } from "../../src/webhooks/principal-subscription";
import {
  DelegationScopeMissingError,
  DelegationVerifyError,
  type DelegationVerifier,
  type ListedCalendar,
  type VerifyOutcome,
} from "../../src/delegations/verify-access";
import { sendDelegationNotice, type DelegationNotice } from "../../src/delegations/notices";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { hashToken } from "../../src/auth/tokens";
import { hashingKey } from "../../src/auth/crypto-keys";
import { VERIFIED_MAX_AGE_MS } from "../../src/delegations/verified-recently";
import { upsertUser, getUser, setHomeTz } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { getDelegation, upsertDiscovered, setStatus } from "../../src/db/delegations";
import type { NotificationProvider, PollEmail } from "../../src/providers/notification-provider";
import type { SystemMail } from "../../src/mail/system-mailer";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const D = "asst@org.test";
const P = "exec@org.test";
const P2 = "boss@org.test";
const T0 = new Date("2026-11-02T00:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

const G_BASE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send";
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");

const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

async function seedGrant(subject: string, opts: { provider?: ProviderName; scope?: string; loginEmail?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? G_DELEGATION },
    opts.provider ?? "google", `sub-${subject}`, opts.loginEmail,
  );
}

/** The principal-identity read the harness defaults to: echoes what is
 *  stored (the principal's live token agrees with their stored grant). */
async function storedIdentity(_e: Env, subject: string): Promise<{ email: string; providerSubject: string } | null> {
  const r = await env.DB
    .prepare("SELECT login_email, provider_subject, (length(refresh_token_encrypted) > 0) AS c FROM identity_tokens WHERE account_email = ?")
    .bind(subject).first<{ login_email: string | null; provider_subject: string | null; c: number }>();
  if (!r || r.c !== 1) return null;
  return { email: r.login_email ?? subject, providerSubject: r.provider_subject ?? "" };
}

function fakeVerifier(opts: {
  list?: ListedCalendar[] | Error;
  verify?: (address: string, insert: boolean) => VerifyOutcome | Error;
} = {}) {
  const calls = { list: 0, verify: [] as Array<{ address: string; insert: boolean }> };
  const verifier: DelegationVerifier = {
    async list() {
      calls.list++;
      if (opts.list instanceof Error) throw opts.list;
      return opts.list ?? [];
    },
    async verify(address, { insert }) {
      calls.verify.push({ address, insert });
      const r = opts.verify?.(address, insert) ?? { kind: "not_found" as const };
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { verifier, calls };
}

const writable = (address: string, role: "writer" | "owner" | "writerWithoutPrivateAccess" = "writer", timeZone: string | null = "Australia/Sydney"): VerifyOutcome =>
  ({ kind: "writable", accessRole: role, calendarTarget: address, timeZone });
const entry = (id: string, accessRole: string, extra: Partial<ListedCalendar> = {}): ListedCalendar =>
  ({ calendarTarget: id, accessRole, primary: false, ...extra });

function harness(v: DelegationVerifier) {
  const notices: DelegationNotice[] = [];
  const hook = vi.fn(async (_e: Env, _p: string, _d: string) => {});
  const targetMoved = vi.fn(async (_e: Env, _p: string, _d: string) => {});
  const verifierFor = vi.fn((_e: Env, _d: string, _p: ProviderName) => v);
  const principalIdentity = vi.fn(storedIdentity);
  const deps: DiscoveryDeps = {
    verifierFor,
    notify: async (_e, n) => { notices.push(n); },
    onPrincipalBootstrapped: hook,
    onCalendarTargetMoved: targetMoved,
    principalIdentity,
  };
  return { deps, notices, hook, targetMoved, verifierFor, principalIdentity };
}

async function auditRows(action: string) {
  const rs = await env.DB.prepare("SELECT subject, actor, action, source FROM audit_log WHERE action = ? ORDER BY created_at")
    .bind(action).all<{ subject: string; actor: string; action: string; source: string }>();
  return rs.results;
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log", "outbound_mail_counts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  const keys = await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" });
  for (const k of keys.keys) await env.GOOGLE_TOKEN_CACHE.delete(k.name);
  await seedGrant(D);
});

const X = "exec.new@org.test";

async function seedRow(owner: string, opts: { target?: string; role?: "writer" | "owner" | "writerWithoutPrivateAccess"; at?: Date } = {}) {
  await upsertDiscovered(env.DB, {
    owner, delegate: D, provider: "google", calendarTarget: opts.target ?? owner, accessRole: opts.role ?? "writer",
  }, opts.at ?? T0);
}

async function delegationCount() {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM delegations").first<{ n: number }>())!.n;
}

describe("refreshListing updates existing rows only (card test 1, decision 31)", () => {
  it("own calendar, reader entries, resource and group ids are skipped; listed writer, owner and writerWithoutPrivateAccess entries refresh their existing rows' roles", async () => {
    for (const p of [P, P2, "private@org.test"]) await seedRow(p);
    const { verifier, calls } = fakeVerifier({
      list: [
        entry(D, "owner", { primary: true }),
        entry("Asst@Org.Test", "owner"),
        entry("reader@org.test", "reader"),
        entry("room1@resource.calendar.google.com", "writer"),
        entry("team@group.calendar.google.com", "owner"),
        entry("en.australian#holiday@group.v.calendar.google.com", "reader"),
        entry(P, "writer"),
        entry(P2, "owner"),
        entry("private@org.test", "writerWithoutPrivateAccess"),
      ],
    });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(1000), h.deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 3, reactivated: 0, lost: 0 });
    const rows = await env.DB.prepare("SELECT owner_subject, access_role, status, calendar_target, provider, verified_at FROM delegations ORDER BY owner_subject").all();
    const v = later(1000).toISOString();
    expect(rows.results).toEqual([
      { owner_subject: P2, access_role: "owner", status: "active", calendar_target: P2, provider: "google", verified_at: v },
      { owner_subject: P, access_role: "writer", status: "active", calendar_target: P, provider: "google", verified_at: v },
      { owner_subject: "private@org.test", access_role: "writerWithoutPrivateAccess", status: "active", calendar_target: "private@org.test", provider: "google", verified_at: v },
    ]);
    // The listing reads; it never inserts a calendar or verifies one by one.
    expect(calls.list).toBe(1);
    expect(calls.verify).toEqual([]);
    expect(h.verifierFor).toHaveBeenCalledWith(expect.anything(), D, "google");
    expect(h.notices).toEqual([]);
  });

  // Decision 37 (card T13): Google documents no rank for
  // writerWithoutPrivateAccess against minAccessRole=writer, so the listing
  // may leave such a calendar out. The row's own re-verify then stores the
  // narrower role, so a writer -> writerWithoutPrivateAccess change of
  // sharing takes effect (private events redacted) instead of the row keeping
  // a stale "writer" or going access_lost.
  it("a calendar the listing omits whose sharing narrowed to writerWithoutPrivateAccess: re-verified, role stored, still active", async () => {
    await seedRow(P, { role: "writer" });
    const { verifier, calls } = fakeVerifier({ list: [], verify: (a) => writable(a, "writerWithoutPrivateAccess") });
    const out = await refreshListing(ON, D, later(1000), harness(verifier).deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 1, lost: 0 });
    expect(calls.verify).toEqual([{ address: P, insert: false }]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", access_role: "writerWithoutPrivateAccess" });
  });

  it("a listed writable calendar with no row creates nothing: no delegation, no users row, no notice, no audit, no bootstrap hook", async () => {
    await seedRow(P2);
    const { verifier } = fakeVerifier({ list: [entry(P2, "writer"), entry(P, "owner")] });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(1000), h.deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 1 });
    expect(out).not.toHaveProperty("created");
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getUser(env.DB, P)).toBeNull();
    expect(await delegationCount()).toBe(1);
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
    expect(await auditRows("act_as_discovered")).toEqual([]);
  });

  it("a delegate with no rows at all: no provider call, nothing written", async () => {
    const { verifier, calls } = fakeVerifier({ list: [entry(P, "writer")] });
    const h = harness(verifier);
    expect(await refreshListing(ON, D, T0, h.deps)).toMatchObject({ status: "skipped", reason: "no_delegations" });
    expect(calls.list).toBe(0);
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, P)).toBeNull();
  });

  it("a renamed principal's row (owner S, calendar_target X) is matched by its calendar address, not its subject", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    const { verifier, calls } = fakeVerifier({ list: [entry(X, "owner")] });
    const h = harness(verifier);
    expect(await refreshListing(ON, D, later(1000), h.deps)).toMatchObject({ refreshed: 1, lost: 0 });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", access_role: "owner", calendar_target: X });
    expect(await getDelegation(env.DB, X, D)).toBeNull();
    expect(await getUser(env.DB, X)).toBeNull();
  });

  it("a row whose calendar vanished from the list is re-verified once (no insert) and stays active when that succeeds", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ list: [], verify: (a) => writable(a, "owner") });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(1000), h.deps);
    expect(calls.verify).toEqual([{ address: P, insert: false }]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", access_role: "owner" });
    expect(out).toMatchObject({ lost: 0, refreshed: 1 });
    expect(h.notices).toEqual([]);
  });

  it("a vanished row flips access_lost only when its re-verify fails, with audit and both notices", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ list: [], verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(1000), h.deps);
    expect(calls.verify).toEqual([{ address: P, insert: false }]);
    const row = await getDelegation(env.DB, P, D);
    expect(row).toMatchObject({ status: "access_lost" });
    expect(row!.lost_at).toBeTruthy();
    expect(out).toMatchObject({ lost: 1 });
    expect(await auditRows("act_as_access_lost")).toEqual([{ subject: P, actor: D, action: "act_as_access_lost", source: "api" }]);
    expect(h.notices).toEqual([
      { kind: "access_lost", to: "principal", principal: P, delegate: D },
      { kind: "access_lost", to: "delegate", principal: P, delegate: D },
    ]);
  });

  it("a vanished row whose re-verify is writable for ANOTHER calendar goes access_lost (target_mismatch), with no notices (code-review #1)", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ list: [], verify: () => writable("other@org.test", "owner") });
    const h = harness(verifier);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const out = await refreshListing(ON, D, later(1000), h.deps);
    const lines = log.mock.calls.map((c) => { try { return JSON.parse(String(c[0])); } catch { return {}; } });
    log.mockRestore();
    expect(calls.verify).toEqual([{ address: P, insert: false }]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost", access_role: "writer", calendar_target: P });
    expect(out).toMatchObject({ lost: 1, refreshed: 0 });
    expect(lines).toContainEqual({ msg: "delegation_status", from: "active", to: "access_lost", reason: "target_mismatch" });
    expect(h.notices).toEqual([]);
  });

  it("a transient failure on the re-verify leaves the row alone", async () => {
    await seedRow(P);
    const { verifier } = fakeVerifier({ list: [], verify: () => new DelegationVerifyError(503) });
    const h = harness(verifier);
    await refreshListing(ON, D, later(1000), h.deps);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active" });
    expect(h.notices).toEqual([]);
  });

  it("an access_lost row listed again is reactivated (audited, no discovery notice)", async () => {
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const { verifier } = fakeVerifier({ list: [entry(P, "writer")] });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(5000), h.deps);
    expect(out).toMatchObject({ reactivated: 1 });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active" });
    expect(await auditRows("act_as_reactivated")).toEqual([{ subject: P, actor: D, action: "act_as_reactivated", source: "api" }]);
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("listed principals with no row, off the allow-list or on the other provider, get no row", async () => {
    await seedRow("someone@org.test");
    await seedGrant(P2, { provider: "microsoft", scope: "Calendars.ReadWrite Mail.Send" });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: `${D},${P2}` } as Env;
    const { verifier } = fakeVerifier({ list: [entry("someone@org.test", "writer"), entry(P, "writer"), entry(P2, "writer")] });
    const h = harness(verifier);
    const out = await refreshListing(e, D, later(1000), h.deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 1 });
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getDelegation(env.DB, P2, D)).toBeNull();
    expect(h.notices).toEqual([]);
  });

  it("flag off: no provider call, no rows", async () => {
    await seedRow(P2);
    const { verifier, calls } = fakeVerifier({ list: [entry(P, "writer")] });
    const h = harness(verifier);
    expect(await refreshListing({ ...env, DELEGATION_ENABLED: "false" } as Env, D, T0, h.deps))
      .toMatchObject({ status: "skipped", reason: "feature_disabled" });
    expect(calls.list).toBe(0);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("a delegate whose grant lacks the delegation scopes is skipped before any provider call", async () => {
    await seedGrant(D, { scope: G_BASE });
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ list: [entry(P, "writer")] });
    expect(await refreshListing(ON, D, T0, harness(verifier).deps)).toMatchObject({ status: "skipped", reason: "reconsent_required" });
    expect(calls.list).toBe(0);
  });

  it("a scope 403 from the provider reads as reconsent_required; a 5xx as verify_failed", async () => {
    await seedRow(P);
    const scope = fakeVerifier({ list: new DelegationScopeMissingError() });
    expect(await refreshListing(ON, D, T0, harness(scope.verifier).deps)).toMatchObject({ status: "skipped", reason: "reconsent_required" });
    const down = fakeVerifier({ list: new DelegationVerifyError(500) });
    expect(await refreshListing(ON, D, T0, harness(down.verifier).deps)).toMatchObject({ status: "skipped", reason: "verify_failed" });
  });
});

describe("discoverPair: targeted verify (card test 2)", () => {
  it("allow-list set and principal unlisted: 403 owner_not_member, no row, no provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: D } as Env;
    expect(await discoverPair(e, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getUser(env.DB, P)).toBeNull();
  });

  it("a wildcard allow-list entry admits the principal", async () => {
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: "*@org.test" } as Env;
    expect(await discoverPair(e, D, P, T0, harness(verifier).deps)).toMatchObject({ ok: true, outcome: "created" });
  });

  it("principal holding a grant on the other provider: 409 provider_mismatch, no provider call", async () => {
    await seedGrant(P, { provider: "microsoft", scope: "Calendars.ReadWrite Mail.Send" });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("calendarList.get 404: 403 not_authorised_for_owner, no row, a verify_access_failed line with no address", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([{ address: P, insert: true }]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getUser(env.DB, P)).toBeNull();
    const lines = log.mock.calls.map((c) => JSON.stringify(c));
    expect(lines.some((l) => l.includes("verify_access_failed") && l.includes("not_found"))).toBe(true);
    expect(lines.some((l) => l.includes(P) || l.includes(D))).toBe(false);
    log.mockRestore();
  });

  it("a reader role is not writable: not_authorised_for_owner, no row", async () => {
    const { verifier } = fakeVerifier({ verify: () => ({ kind: "not_writable", accessRole: "reader" }) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toMatchObject({ ok: false, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  // Security fix 1: with no allow-list an active users row is membership, so a
  // bootstrap would mint one for any address the delegate can write. With no
  // allow-list the feature is off: refused before any provider call, nothing
  // created, nobody told.
  it("no allow-list (flag on): 403 feature_disabled, no provider call, no users row, no pair", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    const e = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: "" } as Env;
    expect(await discoverPair(e, D, P, T0, h.deps)).toEqual({ ok: false, status: 403, error: "feature_disabled" });
    expect(calls.verify).toEqual([]);
    expect(await getUser(env.DB, P)).toBeNull();
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("writable on a never-signed-in principal: users row with the calendar's tz, active row, audit, notice, then the bootstrap hook", async () => {
    const order: string[] = [];
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a, "writer", "America/New_York") });
    const h = harness(verifier);
    h.deps.notify = async (_e, n) => { order.push(`notice:${n.kind}`); h.notices.push(n); };
    h.deps.onPrincipalBootstrapped = vi.fn(async (_e, p, d) => {
      order.push("hook");
      // The batch is committed before the hook runs.
      expect(await getDelegation(env.DB, p, d)).toMatchObject({ status: "active" });
    });
    const out = await discoverPair(ON, D, " Exec@Org.Test ", T0, h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: P, delegate_subject: D, status: "active", access_role: "writer", calendar_target: P } });
    expect(calls.verify).toEqual([{ address: P, insert: true }]);
    expect(await getUser(env.DB, P)).toMatchObject({ is_active: 1, role: "member", home_tz: "America/New_York", last_seen: null });
    // No credential row for a never-signed-in principal (decision 8).
    expect(await env.DB.prepare("SELECT 1 FROM identity_tokens WHERE account_email = ?").bind(P).first()).toBeNull();
    expect(await auditRows("act_as_discovered")).toEqual([{ subject: P, actor: D, action: "act_as_discovered", source: "api" }]);
    expect(h.notices).toEqual([{ kind: "discovered", to: "principal", principal: P, delegate: D }]);
    expect(h.deps.onPrincipalBootstrapped).toHaveBeenCalledTimes(1);
    expect(h.deps.onPrincipalBootstrapped).toHaveBeenCalledWith(expect.anything(), P, D);
    expect(order).toEqual(["notice:discovered", "hook"]);
  });

  it("an unknown calendar tz seeds nothing", async () => {
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "writer", "Not/AZone") });
    await discoverPair(ON, D, P, T0, harness(verifier).deps);
    expect(await getUser(env.DB, P)).toMatchObject({ home_tz: null });
  });

  it("writable on a grant-holding principal: row active, notice, no bootstrap hook, home_tz untouched", async () => {
    await seedGrant(P);
    await setHomeTz(env.DB, P, "Europe/Paris");
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "owner", "America/New_York") });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, T0, h.deps)).toMatchObject({ ok: true, outcome: "created" });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", access_role: "owner" });
    expect(h.notices).toEqual([{ kind: "discovered", to: "principal", principal: P, delegate: D }]);
    expect(h.hook).not.toHaveBeenCalled();
    expect(await getUser(env.DB, P)).toMatchObject({ home_tz: "Europe/Paris" });
  });

  it("a grant-holding principal with no home_tz keeps the instance default (no silent tz change)", async () => {
    await seedGrant(P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "writer", "America/New_York") });
    await discoverPair(ON, D, P, T0, harness(verifier).deps);
    expect(await getUser(env.DB, P)).toMatchObject({ home_tz: null });
  });

  it("repeat: an active pair answers from the row, with no provider call and no second notice", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    await discoverPair(ON, D, P, T0, h.deps);
    const again = await discoverPair(ON, D, P, later(10 * ACT_AS_VERIFY_THROTTLE_MS), h.deps);
    expect(again).toMatchObject({ ok: true, outcome: "existing", row: { status: "active" } });
    expect(calls.verify).toHaveLength(1);
    expect(h.notices).toHaveLength(1);
    expect(h.hook).toHaveBeenCalledTimes(1);
    expect(await auditRows("act_as_discovered")).toHaveLength(1);
  });

  it("a listing that re-finds an existing pair sends no second notice", async () => {
    const t = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(t.verifier);
    await discoverPair(ON, D, P, T0, h.deps);
    const l = fakeVerifier({ list: [entry(P, "owner")] });
    const h2 = harness(l.verifier);
    expect(await refreshListing(ON, D, later(1000), h2.deps)).toMatchObject({ refreshed: 1 });
    expect(h2.notices).toEqual([]);
    expect(h2.hook).not.toHaveBeenCalled();
    expect(await auditRows("act_as_discovered")).toHaveLength(1);
  });

  it("resource and group ids, and the actor's own address, are refused before any provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    for (const id of ["room@resource.calendar.google.com", "g@group.calendar.google.com", "nope", D, "ASST@org.test"]) {
      expect(await discoverPair(ON, D, id, T0, harness(verifier).deps), id).toMatchObject({ ok: false, status: 403, error: "not_authorised_for_owner" });
    }
    expect(calls.verify).toEqual([]);
  });

  it("flag off: 403 feature_disabled, no lookup or provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair({ ...env, DELEGATION_ENABLED: "false" } as Env, D, P, T0, harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "feature_disabled" });
    expect(calls.verify).toEqual([]);
  });

  it("an actor whose grant lacks the delegation scopes: 403 reconsent_required, no provider call", async () => {
    await seedGrant(D, { scope: G_BASE });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "reconsent_required" });
    expect(calls.verify).toEqual([]);
  });

  it("a scope 403 from the provider is reconsent_required too", async () => {
    const { verifier } = fakeVerifier({ verify: () => new DelegationScopeMissingError() });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "reconsent_required" });
  });

  it("an actor holding no credential: 409 identity_credential_missing", async () => {
    await env.DB.prepare("DELETE FROM identity_tokens WHERE account_email = ?").bind(D).run();
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "identity_credential_missing" });
  });

  it("a transient provider failure throws and does not hold the throttle", async () => {
    let fail = true;
    const { verifier, calls } = fakeVerifier({ verify: (a) => (fail ? new DelegationVerifyError(503) : writable(a)) });
    const h = harness(verifier);
    await expect(discoverPair(ON, D, P, T0, h.deps)).rejects.toBeInstanceOf(DelegationVerifyError);
    fail = false;
    expect(await discoverPair(ON, D, P, later(1000), h.deps)).toMatchObject({ ok: true, outcome: "created" });
    expect(calls.verify).toHaveLength(2);
  });
});

describe("discoverPair: throttle (card test 3)", () => {
  it("a second verify of the same pair inside the window is served without a provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, T0, h.deps)).toMatchObject({ error: "not_authorised_for_owner" });
    expect(await discoverPair(ON, D, P, later(ACT_AS_VERIFY_THROTTLE_MS - 1000), h.deps)).toMatchObject({ error: "not_authorised_for_owner" });
    expect(calls.verify).toHaveLength(1);
    // After the window the provider is asked again.
    await discoverPair(ON, D, P, later(ACT_AS_VERIFY_THROTTLE_MS + 1000), h.deps);
    expect(calls.verify).toHaveLength(2);
  });

  it("the throttle is per pair", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    await discoverPair(ON, D, P, T0, h.deps);
    await discoverPair(ON, D, P2, T0, h.deps);
    expect(calls.verify.map((c) => c.address)).toEqual([P, P2]);
  });
});

// SR-50: the "existing" shortcut serves an active row only while it was
// verified within VERIFIED_MAX_AGE_MS; an older row is re-verified live and
// the live answer decides (a failed verify loses the row now).
describe("discoverPair: a stale active row goes live (SR-50)", () => {
  const stale = later(VERIFIED_MAX_AGE_MS + 1000);
  const lost = { ok: false, status: 403, error: "act_as_unavailable", detail: { status: "access_lost" } };

  it("within 26 h: existing, no provider call; past it: one live verify, writable re-stamps the row", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, later(VERIFIED_MAX_AGE_MS - 1000), h.deps)).toMatchObject({ ok: true, outcome: "existing" });
    expect(calls.verify).toEqual([]);
    const out = await discoverPair(ON, D, P, stale, h.deps);
    expect(out).toMatchObject({ ok: true, row: { status: "active", verified_at: stale.toISOString() } });
    expect(calls.verify).toEqual([{ address: P, insert: true }]);
    expect(h.notices).toEqual([]);
  });

  for (const kind of ["not_found", "not_writable"] as const) {
    it(`a ${kind} live reading flips the row to access_lost, audited, both sides told`, async () => {
      await seedRow(P);
      const { verifier } = fakeVerifier({ verify: () => (kind === "not_found" ? { kind } : { kind, accessRole: "reader" }) });
      const h = harness(verifier);
      expect(await discoverPair(ON, D, P, stale, h.deps)).toEqual(lost);
      expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
      expect(await auditRows("act_as_access_lost")).toHaveLength(1);
      expect(h.notices.map((n) => `${n.kind}:${n.to}`).sort()).toEqual(["access_lost:delegate", "access_lost:principal"]);
    });
  }

  it("a writable reading for another calendar (target_mismatch) flips it with no notices", async () => {
    await seedRow(P);
    const { verifier } = fakeVerifier({ verify: () => writable("someone.else@org.test") });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, stale, h.deps)).toEqual(lost);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
    expect(h.notices).toEqual([]);
  });

  it("a stale active row inside the 60 s throttle is served from the row (bounded), no second verify", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    // A concurrent request's verify started 30 s ago.
    await env.GOOGLE_TOKEN_CACHE.put(
      "act_as_verify:" + await hashToken(`act-as-verify:${P}\n${D}`, hashingKey(env)), stale.toISOString(), { expirationTtl: 60 },
    );
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => { logs.push(String(m)); });
    try {
      expect(await discoverPair(ON, D, P, new Date(stale.getTime() + 30_000), h.deps))
        .toMatchObject({ ok: true, outcome: "existing", row: { status: "active" } });
    } finally {
      spy.mockRestore();
    }
    expect(calls.verify).toEqual([]);
    expect(logs).toContain(JSON.stringify({ msg: "verify_access_throttled", has_row: true, served: true }));
    // Past the window the provider is asked and its answer decides.
    expect(await discoverPair(ON, D, P, new Date(stale.getTime() + 61_000), h.deps)).toEqual(lost);
    expect(calls.verify).toHaveLength(1);
  });

  // Review fix: a verify that COMPLETED with a refusal after the access
  // reading (unconfirmed account, identity mismatch) must not leave the
  // throttle serving the stale row for the rest of the window.
  for (const [name, identity] of [
    ["unconfirmed_account", null],
    ["identity_mismatch", { email: "someone.else@org.test", providerSubject: "sub-other" }],
  ] as const) {
    it(`a stale row whose completed verify was refused (${name}) is refused again inside the window, not served`, async () => {
      await seedGrant(P);
      await seedRow(P);
      const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
      const h = harness(verifier);
      h.deps.principalIdentity = async () => identity;
      const refused = { ok: false, status: 403, error: "not_authorised_for_owner" };
      expect(await discoverPair(ON, D, P, stale, h.deps)).toEqual(refused);
      expect(await discoverPair(ON, D, P, new Date(stale.getTime() + 30_000), h.deps)).toEqual(refused);
      expect(calls.verify).toHaveLength(1);
      expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active" });
    });
  }

  it("an access_lost row inside the throttle is still refused, served: false", async () => {
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    await env.GOOGLE_TOKEN_CACHE.put(
      "act_as_verify:" + await hashToken(`act-as-verify:${P}\n${D}`, hashingKey(env)), stale.toISOString(), { expirationTtl: 60 },
    );
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, new Date(stale.getTime() + 30_000), harness(verifier).deps)).toEqual(lost);
  });
});

describe("discoverPair: access_lost row (card test 4)", () => {
  beforeEach(async () => {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
  });

  it("one live re-verify (inserting the calendar back) reactivates it, with no discovery notice", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    const out = await discoverPair(ON, D, P, later(5000), h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "reactivated", row: { status: "active" } });
    expect(calls.verify).toEqual([{ address: P, insert: true }]);
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("a failed re-verify answers act_as_unavailable {access_lost} and is throttled", async () => {
    const { verifier, calls } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    const lost = { ok: false, status: 403, error: "act_as_unavailable", detail: { status: "access_lost" } };
    expect(await discoverPair(ON, D, P, later(5000), h.deps)).toEqual(lost);
    expect(await discoverPair(ON, D, P, later(6000), h.deps)).toEqual(lost);
    expect(calls.verify).toHaveLength(1);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
  });

  it("a verify that saw access before the row was lost is stale: still act_as_unavailable", async () => {
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    // observed at T0 + 500 ms, before the loss at T0 + 1 s.
    expect(await discoverPair(ON, D, P, later(500), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "access_lost" } });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
  });

  it("an existing row whose principal is now off the allow-list: act_as_unavailable {member_inactive}, no provider call", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: D } as Env;
    expect(await discoverPair(e, D, P, later(5000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "member_inactive" } });
    expect(calls.verify).toEqual([]);
  });
});

describe("sendDelegationNotice: which mailbox", () => {
  function recordingMailbox() {
    const sent: Array<{ from: string; mail: PollEmail }> = [];
    const mailbox = vi.fn(async (_e: Env, subject: string): Promise<NotificationProvider> => ({
      sendReplanNotification: async () => { throw new Error("unused"); },
      sendPollEmail: async (mail: PollEmail) => { sent.push({ from: subject, mail }); },
    }));
    return { sent, mailbox };
  }
  function recordingSystem(ok: boolean) {
    const sent: SystemMail[] = [];
    return { sent, system: () => ({ send: async (m: SystemMail) => { sent.push(m); return { ok }; } }) };
  }
  const discovered: DelegationNotice = { kind: "discovered", to: "principal", principal: P, delegate: D };

  it("a grant-holding principal is told from their own mailbox, to their current address, uncapped", async () => {
    await seedGrant(P, { loginEmail: "exec.new@org.test" });
    const mb = recordingMailbox();
    const sys = recordingSystem(true);
    expect(await sendDelegationNotice(env as Env, discovered, { mailbox: mb.mailbox, system: sys.system })).toBe("own_mailbox");
    expect(mb.sent).toHaveLength(1);
    expect(mb.sent[0]!.from).toBe(P);
    expect(mb.sent[0]!.mail.to).toBe("exec.new@org.test");
    expect(mb.sent[0]!.mail.text).toContain(`${D} can now run your week`);
    expect(mb.sent[0]!.mail.html).toContain("<p>");
    expect(mb.sent[0]!.mail.text).not.toContain("Sent by Optical for");
    expect(sys.sent).toEqual([]);
  });

  it("a never-signed-in principal is told by system mail when it is on", async () => {
    const mb = recordingMailbox();
    const sys = recordingSystem(true);
    expect(await sendDelegationNotice(env as Env, discovered, { mailbox: mb.mailbox, system: sys.system })).toBe("system");
    expect(sys.sent).toEqual([expect.objectContaining({ to: P, subject: "An assistant can now act for you in Optical" })]);
    expect(mb.sent).toEqual([]);
  });

  it("without system mail, falls back to the delegate's credential for the pair, To the principal", async () => {
    // The real sender (From per the probed route, the footer, the delegate's
    // cap with the principal exempt) is pinned in test/mail/mail-route.test.ts.
    const mb = recordingMailbox();
    const pairs: string[] = [];
    const viaDelegate = async (_e: Env, principal: string, delegate: string) => {
      pairs.push(`${principal}|${delegate}`);
      return mb.mailbox(_e, delegate);
    };
    expect(await sendDelegationNotice(env as Env, discovered, { mailbox: mb.mailbox, system: recordingSystem(false).system, viaDelegate }))
      .toBe("delegate_mailbox");
    expect(pairs).toEqual([`${P}|${D}`]);
    expect(mb.sent).toHaveLength(1);
    expect(mb.sent[0]!.mail.to).toBe(P);
    // The footer is the sender's job now, not the notice's (never doubled).
    expect(mb.sent[0]!.mail.text).not.toContain("Sent by Optical for");
  });

  it("a failed own-mailbox send falls back to system mail", async () => {
    await seedGrant(P);
    const sys = recordingSystem(true);
    const failing = async (): Promise<NotificationProvider> => ({
      sendReplanNotification: async () => {},
      sendPollEmail: async () => { throw new Error("gmail down"); },
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendDelegationNotice(env as Env, discovered, { mailbox: failing, system: sys.system })).toBe("system");
    err.mockRestore();
  });

  it("an access-lost notice to the delegate goes from their own mailbox to them", async () => {
    const mb = recordingMailbox();
    expect(await sendDelegationNotice(env as Env, { kind: "access_lost", to: "delegate", principal: P, delegate: D },
      { mailbox: mb.mailbox, system: recordingSystem(true).system })).toBe("own_mailbox");
    expect(mb.sent[0]).toMatchObject({ from: D, mail: { to: D } });
    expect(mb.sent[0]!.mail.text).toContain(`You can no longer act for ${P}`);
  });

  it("log lines name the kind and channel, never an address", async () => {
    const mb = recordingMailbox();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await sendDelegationNotice(env as Env, discovered, { mailbox: mb.mailbox, system: recordingSystem(true).system });
    const lines = log.mock.calls.map((c) => JSON.stringify(c));
    expect(lines.some((l) => l.includes("delegation_notice"))).toBe(true);
    expect(lines.some((l) => l.includes("@"))).toBe(false);
    log.mockRestore();
  });
});

async function seedInactive(subject: string) {
  await env.DB.prepare(
    "INSERT INTO users (subject, role, is_active, created_at, deactivated_at) VALUES (?, 'member', 0, ?, ?)",
  ).bind(subject, "2026-01-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z").run();
}

async function usersRow(subject: string) {
  return env.DB.prepare("SELECT is_active, deactivated_at FROM users WHERE subject = ?")
    .bind(subject).first<{ is_active: number; deactivated_at: string | null }>();
}

/** An identity_tokens row with no users row, so a test can tell whether
 *  discovery created one. */
async function seedCredentialOnly(subject: string, loginEmail: string) {
  await storeIdentityTokens(
    env, subject, { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_DELEGATION },
    "google", `sub-${subject}`, loginEmail,
  );
  // storeIdentityTokens seeds a users row; drop it so the assertions can see
  // whether discovery creates one.
  await env.DB.prepare("DELETE FROM users WHERE subject = ?").bind(subject).run();
}

describe("a deactivated principal is never revived by discovery (fix 1, decision 29)", () => {
  beforeEach(async () => { await seedInactive(P); });

  it("the listing creates no row, sends no notice, and leaves the users row as it was", async () => {
    await seedRow(P2);
    const { verifier } = fakeVerifier({ list: [entry(P2, "writer"), entry(P, "writer")] });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, T0, h.deps);
    expect(out).toMatchObject({ status: "refreshed", refreshed: 1 });
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(h.notices).toEqual([]);
    expect(await usersRow(P)).toEqual({ is_active: 0, deactivated_at: "2026-06-01T00:00:00.000Z" });
  });

  it("discoverPair with no row: 403 owner_not_member, never asks the provider, creates nothing, tells nobody", async () => {
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, T0, h.deps)).toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(calls.verify).toEqual([]);
    expect(await usersRow(P)).toEqual({ is_active: 0, deactivated_at: "2026-06-01T00:00:00.000Z" });
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("discoverPair with an access_lost row: act_as_unavailable {member_inactive}", async () => {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(5000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "member_inactive" } });
    expect(calls.verify).toEqual([]);
  });
});

describe("the actor's own addresses are never a principal (fix 2)", () => {
  it("isActorAddress matches the subject and the current login address, any case", async () => {
    await seedGrant(D, { loginEmail: "asst.new@org.test" });
    for (const a of [D, " ASST@org.test", "asst.new@org.test", "Asst.New@Org.Test "]) {
      expect(await isActorAddress(env.DB, D, a), a).toBe(true);
    }
    expect(await isActorAddress(env.DB, D, P)).toBe(false);
  });

  it("discoverPair naming the actor's login email: 403 not_authorised_for_owner, no provider call, no users row", async () => {
    await seedGrant(D, { loginEmail: "asst.new@org.test" });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, "asst.new@org.test", T0, harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([]);
    expect(await getUser(env.DB, "asst.new@org.test")).toBeNull();
  });

  it("the listing never records the actor's login email as a principal", async () => {
    await seedGrant(D, { loginEmail: "asst.new@org.test" });
    await seedRow(P2);
    const { verifier } = fakeVerifier({ list: [entry(P2, "writer"), entry("asst.new@org.test", "owner")] });
    expect(await refreshListing(ON, D, T0, harness(verifier).deps)).toMatchObject({ status: "refreshed", refreshed: 1 });
    expect(await getDelegation(env.DB, "asst.new@org.test", D)).toBeNull();
  });

  it("a row naming the actor's current login address (a subject other than the actor's) is never updated or re-verified by the listing (isActorAddress)", async () => {
    // A row from before the actor's rename: its principal is the address the
    // actor now signs in under. The listing must treat it as the actor's own
    // calendar, whether listed or not.
    await seedRow("asst.new@org.test");
    await seedGrant(D, { loginEmail: "asst.new@org.test" });
    const before = await getDelegation(env.DB, "asst.new@org.test", D);
    const listed = fakeVerifier({ list: [entry("Asst.New@Org.Test", "owner")], verify: (a) => writable(a, "owner") });
    await refreshListing(ON, D, later(1000), harness(listed.verifier).deps);
    const notListed = fakeVerifier({ list: [], verify: () => ({ kind: "not_found" }) });
    await refreshListing(ON, D, later(2000), harness(notListed.verifier).deps);
    expect(listed.calls.verify).toEqual([]);
    expect(notListed.calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, "asst.new@org.test", D)).toEqual(before);
  });
});

describe("fail-closed creation guards (fix 3)", () => {
  function logged(spy: { mock: { calls: unknown[][] } }, reason: string): boolean {
    return spy.mock.calls.map((c) => JSON.stringify(c)).some((l) => l.includes("verify_access_failed") && l.includes(reason));
  }

  it("the header naming a subject's OLD address (they now sign in under another) is refused: the calendar lives under the new one", async () => {
    await seedGrant(P, { loginEmail: X });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([]);
    expect(logged(log, "renamed_account")).toBe(true);
    log.mockRestore();
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(h.notices).toEqual([]);
  });

  it("the same with a credential-only subject: refused, and no users row is created for it", async () => {
    await seedCredentialOnly(P, X);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([]);
    expect(logged(log, "renamed_account")).toBe(true);
    log.mockRestore();
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getUser(env.DB, P)).toBeNull();
  });

  it("a subject whose login email equals the subject is not a rename", async () => {
    await seedCredentialOnly(P, P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toMatchObject({ ok: true, outcome: "created" });
  });

  it("a writable answer for a different calendar than the one named is refused: target_mismatch", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier } = fakeVerifier({ verify: () => writable("someone.else@org.test") });
    expect(await discoverPair(ON, D, P, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logged(log, "target_mismatch")).toBe(true);
    log.mockRestore();
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getUser(env.DB, P)).toBeNull();
    expect(await getUser(env.DB, "someone.else@org.test")).toBeNull();
  });
});

describe("renamed principal: the header names the account's current sign-in address (decision 30)", () => {
  // S = P signed up as exec@org.test and now signs in as X. X is not a
  // subject; the delegate names X, the address the calendar lives under.
  function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls.map((c) => JSON.stringify(c));
  }
  async function usersCount() {
    return (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;
  }

  it("acts for S: the row is (owner S, calendar_target X), no users row for X, S is told and audited", async () => {
    await seedGrant(P, { loginEmail: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    const out = await discoverPair(ON, D, " Exec.New@Org.Test ", T0, h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: P, delegate_subject: D, calendar_target: X, status: "active" } });
    expect(calls.verify).toEqual([{ address: X, insert: true }]);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(await getDelegation(env.DB, X, D)).toBeNull();
    expect(await delegationCount()).toBe(1);
    expect(h.notices).toEqual([{ kind: "discovered", to: "principal", principal: P, delegate: D }]);
    expect(await auditRows("act_as_discovered")).toEqual([{ subject: P, actor: D, action: "act_as_discovered", source: "api" }]);
    // S holds a grant of its own: no bootstrap hook.
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("membership runs against S, not X: an allow-list listing X but not S refuses, one listing S admits", async () => {
    await seedGrant(P, { loginEmail: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    const users = await usersCount();
    expect(await discoverPair({ ...ON, MEMBERSHIP_ALLOWLIST: `${D},${X}` } as Env, D, X, T0, h.deps))
      .toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
    expect(await usersCount()).toBe(users);
    expect(h.notices).toEqual([]);
    expect(await discoverPair({ ...ON, MEMBERSHIP_ALLOWLIST: `${D},${P}` } as Env, D, X, T0, h.deps))
      .toMatchObject({ ok: true, row: { owner_subject: P, calendar_target: X } });
  });

  it("a deactivated S is never revived: owner_not_member, nothing created", async () => {
    await seedGrant(P, { loginEmail: X });
    await env.DB.prepare("UPDATE users SET is_active = 0, deactivated_at = ? WHERE subject = ?").bind("2026-06-01T00:00:00.000Z", P).run();
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(calls.verify).toEqual([]);
    expect(await usersRow(P)).toEqual({ is_active: 0, deactivated_at: "2026-06-01T00:00:00.000Z" });
    expect(await getUser(env.DB, X)).toBeNull();
    expect(await delegationCount()).toBe(0);
    expect(h.notices).toEqual([]);
  });

  it("S on the other provider: 409 provider_mismatch, nothing created", async () => {
    await seedGrant(P, { provider: "microsoft", scope: "Calendars.ReadWrite Mail.Send", loginEmail: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, X, T0, harness(verifier).deps)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, X)).toBeNull();
  });

  it("the self check runs against S: S's subject is the actor's own sign-in address: refused before any provider call", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedGrant(D, { loginEmail: P });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, X, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("self"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
  });

  it("target_mismatch compares against X, the calendar address: a writable answer for S's old address is refused", async () => {
    await seedGrant(P, { loginEmail: X });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier } = fakeVerifier({ verify: () => writable(P) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("target_mismatch"))).toBe(true);
    log.mockRestore();
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(h.notices).toEqual([]);
  });

  it("ambiguous (a): two accounts sign in as X: 403 not_authorised_for_owner, ambiguous_account logged with no address, nothing created", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedGrant(P2, { loginEmail: "EXEC.NEW@org.test" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    const users = await usersCount();
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    const lines = logLines(log);
    log.mockRestore();
    expect(lines.some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    expect(lines.some((l) => l.includes("@"))).toBe(false);
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
    expect(await usersCount()).toBe(users);
    expect(h.notices).toEqual([]);
  });

  it("ambiguous (b): this actor already has a row whose calendar_target is X under another subject: refused, nothing created or changed", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow("other@org.test", { target: X });
    const before = await getDelegation(env.DB, "other@org.test", D);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getDelegation(env.DB, "other@org.test", D)).toEqual(before);
    expect(await delegationCount()).toBe(1);
    expect(h.notices).toEqual([]);
  });

  it("ambiguous (b): X is itself a subject with a row for this actor while S signs in as X: refused, even though that row is active", async () => {
    await upsertUser(env.DB, X);
    await seedRow(X);
    await seedGrant(P, { loginEmail: X });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await delegationCount()).toBe(1);
    expect(h.notices).toEqual([]);
  });

  it("S's existing row already on X: answered from the row, no provider call", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, X, later(1000), harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: P, calendar_target: X } });
    expect(calls.verify).toEqual([]);
  });

  it("S's existing active row on the old address is reused: one live verify of X moves calendar_target to X, no second row, no notice", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a, "owner") });
    const h = harness(verifier);
    const out = await discoverPair(ON, D, X, later(1000), h.deps);
    expect(out).toMatchObject({ ok: true, outcome: "refreshed", row: { owner_subject: P, calendar_target: X, status: "active", access_role: "owner" } });
    expect(calls.verify).toEqual([{ address: X, insert: true }]);
    expect(await delegationCount()).toBe(1);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
    // Card T5: the channel and sync token armed on the old address rotate.
    expect(h.targetMoved).toHaveBeenCalledTimes(1);
    expect(h.targetMoved).toHaveBeenCalledWith(expect.anything(), P, D);
    expect(await auditRows("act_as_discovered")).toEqual([]);
    // The next header naming X is answered from the row.
    expect(await discoverPair(ON, D, X, later(10 * ACT_AS_VERIFY_THROTTLE_MS), h.deps)).toMatchObject({ ok: true, outcome: "existing" });
    expect(calls.verify).toHaveLength(1);
  });

  it("S's active row on the old address, X not writable: refused, and the row is left exactly as it was", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const before = await getDelegation(env.DB, P, D);
    const { verifier } = fakeVerifier({ verify: () => ({ kind: "not_found" }) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, later(1000), h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, P, D)).toEqual(before);
    expect(h.notices).toEqual([]);
  });

  it("S's access_lost row is reactivated onto X by one live verify", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, later(5000), h.deps))
      .toMatchObject({ ok: true, outcome: "reactivated", row: { owner_subject: P, calendar_target: X, status: "active" } });
    expect(calls.verify).toEqual([{ address: X, insert: true }]);
    expect(await delegationCount()).toBe(1);
    expect(h.notices).toEqual([]);
    expect(h.targetMoved).toHaveBeenCalledTimes(1);
  });

  it("a header naming the row's current target never runs onCalendarTargetMoved", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "owner") });
    const h = harness(verifier);
    await discoverPair(ON, D, X, later(1000), h.deps); // moves P -> X once
    await setStatus(env.DB, P, D, "active", "access_lost", later(2000));
    await discoverPair(ON, D, X, later(10 * ACT_AS_VERIFY_THROTTLE_MS), h.deps); // reactivated on X: no move
    expect(h.targetMoved).toHaveBeenCalledTimes(1);
  });

  it("a failing onCalendarTargetMoved never fails the request", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "owner") });
    const h = harness(verifier);
    h.targetMoved.mockRejectedValueOnce(new Error("graph 500"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await discoverPair(ON, D, X, later(1000), h.deps)).toMatchObject({ ok: true, outcome: "refreshed" });
    expect(logLines(log).some((l) => l.includes("delegation_target_moved_hook_failed"))).toBe(true);
    log.mockRestore();
  });
});

// Card T5: the production hooks arm and rotate push channels.
describe("discovery's default channel hooks (card T5)", () => {
  it("onPrincipalBootstrapped arms the principal's channel; onCalendarTargetMoved rotates it", async () => {
    __setDiscoveryDepsForTests(null);
    const d = discoveryDeps();
    expect(d.onPrincipalBootstrapped).toBe(armBootstrappedPrincipal);
    expect(d.onCalendarTargetMoved).toBe(rotateMovedTarget);
  });
});

describe("the principal's own live identity must agree before a pair is written (review fix 1)", () => {
  function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls.map((c) => JSON.stringify(c));
  }
  async function usersCount() {
    return (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;
  }
  async function wipeCredential(subject: string) {
    // As an admin rebind does: anchor cleared, credential a zero-length blob.
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = NULL, refresh_token_encrypted = X'' WHERE account_email = ?")
      .bind(subject).run();
  }

  it("renamed S whose live token says another address Y: refused, nothing written, nobody told", async () => {
    await seedGrant(P, { loginEmail: X });
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    h.principalIdentity.mockImplementation(async () => ({ email: "Y.Other@org.test", providerSubject: `sub-${P}` }));
    const users = await usersCount();
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(h.principalIdentity).toHaveBeenCalledWith(expect.anything(), P, "google");
    expect(await delegationCount()).toBe(0);
    expect(await usersCount()).toBe(users);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("renamed S whose live provider subject differs from the stored one: refused, nothing written", async () => {
    await seedGrant(P, { loginEmail: X });
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    h.principalIdentity.mockImplementation(async () => ({ email: X, providerSubject: "sub-someone-else" }));
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await delegationCount()).toBe(0);
    expect(h.notices).toEqual([]);
  });

  it("the one login_email claimant's credential was wiped by a rebind: unconfirmed_account, refused before the verify or the identity read", async () => {
    await seedGrant(P, { loginEmail: X });
    await wipeCredential(P);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("unconfirmed_account"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(h.principalIdentity).not.toHaveBeenCalled();
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, X)).toBeNull();
  });

  it("a claimant with a live credential but no provider subject is unconfirmed too", async () => {
    await seedGrant(P, { loginEmail: X });
    await env.DB.prepare("UPDATE identity_tokens SET provider_subject = NULL WHERE account_email = ?").bind(P).run();
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
  });

  it("a wiped claimant still counts toward ambiguity", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedGrant(P2, { loginEmail: X });
    await wipeCredential(P2);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, X, T0, harness(verifier).deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    log.mockRestore();
    expect(await delegationCount()).toBe(0);
  });

  it("S's row on an old address is not moved when the identity check fails", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const before = await getDelegation(env.DB, P, D);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a, "owner") });
    const h = harness(verifier);
    h.principalIdentity.mockImplementation(async () => ({ email: "y@org.test", providerSubject: `sub-${P}` }));
    expect(await discoverPair(ON, D, X, later(1000), h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(await getDelegation(env.DB, P, D)).toEqual(before);
    expect(await delegationCount()).toBe(1);
  });

  it("a transient failure of the identity read throws DelegationVerifyError and releases the throttle", async () => {
    await seedGrant(P, { loginEmail: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    h.principalIdentity.mockImplementationOnce(async () => { throw new Error("userinfo 503"); });
    await expect(discoverPair(ON, D, X, T0, h.deps)).rejects.toBeInstanceOf(DelegationVerifyError);
    expect(await delegationCount()).toBe(0);
    expect(await discoverPair(ON, D, X, later(1000), h.deps)).toMatchObject({ ok: true, outcome: "created", row: { owner_subject: P, calendar_target: X } });
    expect(calls.verify).toHaveLength(2);
  });

  it("an admin rebind landing during the identity read: the stale token's identity matches the OLD anchor, but the anchor is re-read after the call, so refused, nothing written (simplify W1 regression)", async () => {
    await seedGrant(P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    // The cached KV access token still answers as the old holder, while the
    // rebind (adminRebindIdentity) clears the anchor and the credential.
    h.principalIdentity.mockImplementation(async () => {
      await wipeCredential(P);
      return { email: P, providerSubject: `sub-${P}` };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await discoverPair(ON, D, P, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("identity_mismatch"))).toBe(true);
    log.mockRestore();
    expect(h.principalIdentity).toHaveBeenCalledTimes(1);
    expect(await delegationCount()).toBe(0);
    expect(h.notices).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();
  });

  it("plain path: a grant-holding principal whose live token now says Y is refused, nothing written", async () => {
    await seedGrant(P);
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    h.principalIdentity.mockImplementation(async () => ({ email: "y@org.test", providerSubject: `sub-${P}` }));
    expect(await discoverPair(ON, D, P, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(h.principalIdentity).toHaveBeenCalledWith(expect.anything(), P, "google");
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(h.notices).toEqual([]);
  });

  it("plain path: a never-signed-in principal (no credential) is not identity-checked", async () => {
    const { verifier } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, P, T0, h.deps)).toMatchObject({ ok: true, outcome: "created" });
    expect(h.principalIdentity).not.toHaveBeenCalled();
  });
});

describe("an old address never pulls a row back (review fix 2)", () => {
  it("(a) S's access_lost row is on X; the header names S's old address: act_as_unavailable, no verify, row unchanged", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const before = await getDelegation(env.DB, P, D);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(5000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "access_lost" } });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toEqual(before);
  });

  it("(b) S's access_lost row is on the old address P; the header names P: act_as_unavailable, no verify, row unchanged", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const before = await getDelegation(env.DB, P, D);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(5000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "access_lost" } });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toEqual(before);
  });

  it("(c) refreshListing: S's access_lost row is on the old address P and P is listed writable: row unchanged, no reactivation, no audit", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const before = await getDelegation(env.DB, P, D);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier } = fakeVerifier({ list: [entry(P, "writer")] });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(5000), h.deps);
    const lines = log.mock.calls.map((c) => JSON.stringify(c));
    log.mockRestore();
    expect(out).toMatchObject({ reactivated: 0, refreshed: 0 });
    expect(await getDelegation(env.DB, P, D)).toEqual(before);
    expect(await auditRows("act_as_reactivated")).toEqual([]);
    expect(h.notices).toEqual([]);
    const skip = lines.filter((l) => l.includes("delegation_listing_skip") && l.includes("renamed_account"));
    expect(skip).toHaveLength(1);
    expect(skip[0]).not.toContain(P);
  });

  it("(c control) refreshListing: S's access_lost row is on X and X is listed: reactivated", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    await setStatus(env.DB, P, D, "active", "access_lost", later(1000));
    const { verifier } = fakeVerifier({ list: [entry(X, "writer")] });
    const h = harness(verifier);
    expect(await refreshListing(ON, D, later(5000), h.deps)).toMatchObject({ reactivated: 1 });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", calendar_target: X });
    expect(await auditRows("act_as_reactivated")).toEqual([{ subject: P, actor: D, action: "act_as_reactivated", source: "api" }]);
  });

  it("(5d) refreshListing: an ACTIVE row on the old address P, listed writable, goes access_lost (decision 32), audited, no address logged, nobody mailed", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ list: [entry(P, "owner")], verify: (a) => writable(a) });
    const h = harness(verifier);
    const out = await refreshListing(ON, D, later(5000), h.deps);
    const lines = log.mock.calls.map((c) => JSON.stringify(c));
    log.mockRestore();
    expect(out).toMatchObject({ refreshed: 0, reactivated: 0, lost: 1 });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost", access_role: "writer" });
    expect(await auditRows("act_as_access_lost")).toEqual([{ subject: P, actor: D, action: "act_as_access_lost", source: "api" }]);
    expect(calls.verify).toEqual([]);
    expect(h.notices).toEqual([]);
    const flip = lines.filter((l) => l.includes("delegation_status") && l.includes("renamed_account"));
    expect(flip).toHaveLength(1);
    for (const l of lines) {
      expect(l).not.toContain(P);
      expect(l).not.toContain(X);
    }
  });

  it("(5d) refreshListing: an ACTIVE row on the old address P that is NOT listed goes access_lost without a verify", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ list: [], verify: (a) => writable(a) });
    expect(await refreshListing(ON, D, later(5000), harness(verifier).deps)).toMatchObject({ refreshed: 0, lost: 1 });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
    expect(calls.verify).toEqual([]);
  });

  it("(5d control) refreshListing: an active row on the current address X is still refreshed", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    const { verifier } = fakeVerifier({ list: [entry(X, "owner")] });
    expect(await refreshListing(ON, D, later(5000), harness(verifier).deps)).toMatchObject({ refreshed: 1, lost: 0 });
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", access_role: "owner", calendar_target: X });
    expect(await auditRows("act_as_access_lost")).toEqual([]);
  });

  it("(5d) after the listing marks the old-address row lost, the next request naming X reactivates it onto X", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P);
    const { verifier } = fakeVerifier({ list: [entry(P, "writer")], verify: (a) => writable(a) });
    const h = harness(verifier);
    await refreshListing(ON, D, later(5000), h.deps);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost" });
    expect(await discoverPair(ON, D, X, later(6000), h.deps))
      .toMatchObject({ ok: true, outcome: "reactivated", row: { owner_subject: P, calendar_target: X, status: "active" } });
    expect(await delegationCount()).toBe(1);
  });
});

describe("discoverPair: an ACTIVE row is never served for a principal who may not be acted for (T4 carry-forward)", () => {
  it("principal off the allow-list: act_as_unavailable {member_inactive}, no provider call", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const e = { ...ON, MEMBERSHIP_ALLOWLIST: D } as Env;
    expect(await discoverPair(e, D, P, later(1000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "member_inactive" } });
    expect(calls.verify).toEqual([]);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active" });
  });

  it("principal's users row deactivated: act_as_unavailable {member_inactive}, no provider call", async () => {
    await seedRow(P);
    await upsertUser(env.DB, P);
    await env.DB.prepare("UPDATE users SET is_active = 0 WHERE subject = ?").bind(P).run();
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(1000), harness(verifier).deps))
      .toEqual({ ok: false, status: 403, error: "act_as_unavailable", detail: { status: "member_inactive" } });
    expect(calls.verify).toEqual([]);
  });
});

describe("X is itself a subject while S signs in as X (review fix 3)", () => {
  function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls.map((c) => JSON.stringify(c));
  }

  it("X has only a users row: ambiguous_account, no verify, nothing created", async () => {
    await seedGrant(P, { loginEmail: X });
    await upsertUser(env.DB, X);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
    expect(h.notices).toEqual([]);
  });

  it("X has only an identity_tokens row: ambiguous_account, no verify, nothing created", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedCredentialOnly(X, X);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    const h = harness(verifier);
    expect(await discoverPair(ON, D, X, T0, h.deps)).toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
    expect(logLines(log).some((l) => l.includes("verify_access_failed") && l.includes("ambiguous_account"))).toBe(true);
    log.mockRestore();
    expect(calls.verify).toEqual([]);
    expect(await delegationCount()).toBe(0);
    expect(await getUser(env.DB, X)).toBeNull();
    expect(h.notices).toEqual([]);
  });
});

describe("an old address is refused everywhere, even with an active row (decision 32)", () => {
  // S = P signed up as exec@org.test and now signs in as X. The delegate
  // must name X (listActAs shows it); P is refused even while the pair is
  // active, before any provider call, with nothing written.
  function logged(spy: { mock: { calls: unknown[][] } }, reason: string): boolean {
    return spy.mock.calls.map((c) => JSON.stringify(c)).some((l) => l.includes("verify_access_failed") && l.includes(reason));
  }
  async function auditCount() {
    return (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>())!.n;
  }

  for (const target of [P, X]) {
    it(`an active row on ${target === P ? "the old address P" : "X"}, header naming the old address P: refused, no verify, row unchanged, no audit`, async () => {
      await seedGrant(P, { loginEmail: X });
      await seedRow(P, { target });
      const before = await getDelegation(env.DB, P, D);
      const audits = await auditCount();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
      const h = harness(verifier);
      expect(await discoverPair(ON, D, " Exec@Org.Test ", later(1000), h.deps))
        .toEqual({ ok: false, status: 403, error: "not_authorised_for_owner" });
      expect(logged(log, "renamed_account")).toBe(true);
      log.mockRestore();
      expect(calls.verify).toEqual([]);
      expect(h.principalIdentity).not.toHaveBeenCalled();
      expect(await getDelegation(env.DB, P, D)).toEqual(before);
      expect(await auditCount()).toBe(audits);
      expect(h.notices).toEqual([]);
      expect(h.hook).not.toHaveBeenCalled();
      // No throttle stamp was spent on the refusal.
      expect((await env.GOOGLE_TOKEN_CACHE.list({ prefix: "act_as_verify:" })).keys).toEqual([]);
    });
  }

  it("control: the active row on X, header naming X, still works from the row", async () => {
    await seedGrant(P, { loginEmail: X });
    await seedRow(P, { target: X });
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, X, later(1000), harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: P, calendar_target: X, status: "active" } });
    expect(calls.verify).toEqual([]);
  });

  it("a principal whose login_email equals their subject (any case) is not renamed: the active row serves", async () => {
    await seedGrant(P, { loginEmail: " EXEC@org.test " });
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(1000), harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: P, calendar_target: P } });
    expect(calls.verify).toEqual([]);
  });

  it("a principal whose login_email is NULL is not renamed: the active row serves", async () => {
    await seedGrant(P);
    expect((await env.DB.prepare("SELECT login_email FROM identity_tokens WHERE account_email = ?").bind(P).first<{ login_email: string | null }>())!.login_email).toBeNull();
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(1000), harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: P, calendar_target: P } });
    expect(calls.verify).toEqual([]);
  });

  it("a principal with no identity_tokens row at all (bootstrapped, never signed in) is not renamed: the active row serves", async () => {
    await seedRow(P);
    const { verifier, calls } = fakeVerifier({ verify: (a) => writable(a) });
    expect(await discoverPair(ON, D, P, later(1000), harness(verifier).deps))
      .toMatchObject({ ok: true, outcome: "existing", row: { owner_subject: P } });
    expect(calls.verify).toEqual([]);
  });
});

// Two checks discoverPair runs twice (for the address's account, then again
// for the account a Microsoft anchor binds to).
describe("hasConflictingRow / refusalFor", () => {
  it("hasConflictingRow: a row of this actor for ANOTHER owner, named by the address as owner or calendar_target", async () => {
    await upsertDiscovered(env.DB, { owner: P2, delegate: D, provider: "google", calendarTarget: " Shared@Org.test", accessRole: "writer" }, T0);
    expect(await hasConflictingRow(ON, D, "shared@org.test", P)).toBe(true);
    expect(await hasConflictingRow(ON, D, P2, P)).toBe(true);
    expect(await hasConflictingRow(ON, D, "shared@org.test", P2)).toBe(false);
    expect(await hasConflictingRow(ON, "other@org.test", P2, P)).toBe(false);
    expect(await hasConflictingRow(ON, D, "nobody@org.test", P)).toBe(false);
  });

  it("refusalFor: no refusal -> null; owner_not_member -> 403 (act_as_unavailable member_inactive with a row); provider_mismatch -> 409", async () => {
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" }, T0);
    const row = await getDelegation(env.DB, P, D);
    expect(refusalFor(null, row)).toBeNull();
    expect(refusalFor("owner_not_member", null)).toEqual({ ok: false, status: 403, error: "owner_not_member" });
    expect(refusalFor("owner_not_member", row)).toEqual({
      ok: false, status: 403, error: "act_as_unavailable", detail: { status: "member_inactive" },
    });
    expect(refusalFor("provider_mismatch", null)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
    expect(refusalFor("provider_mismatch", row)).toEqual({ ok: false, status: 409, error: "provider_mismatch" });
  });
});
