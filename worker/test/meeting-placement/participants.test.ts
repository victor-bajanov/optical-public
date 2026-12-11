// Meeting find participants (plan internal design notes,
// D2, D11, Q2, "Privacy and abuse"): the requester's free/busy visibility
// gate, Optical vs calendar-only classification, the attendee credential
// degrade, the two rolling-hour call limits and act-as. Mock providers only.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyParticipants,
  defaultParticipantDeps,
  degradeOnCredentialError,
  isCredentialUnavailable,
  recordAttendeeRead,
  atLimit,
  opticalSubjects,
  MEETING_FIND_ATTENDEE_READ,
  GROUP_MOVE_ATTENDEE_READ,
  ATTENDEE_LIMIT_ACTIONS,
  FIND_REQUESTER_LIMIT_ACTIONS,
  type ClassifyRequest,
  type OpticalParticipant,
  type ParticipantDeps,
} from "../../src/meeting-placement/participants";
import { resolveCredentialRoute, type CredentialRoute } from "../../src/auth/credential-route";
import {
  dropCachedAccessToken, IdentityCredentialMissingError, storeIdentityTokens,
} from "../../src/auth/identity-store";
import {
  __setIdentityProviderForTests, RefreshGrantRejectedError, type IdentityProvider,
} from "../../src/auth/identity-provider";
import { calendarProviderForRoute, ProviderDisabledError } from "../../src/index-providers";
import { CalendarAccessDeniedError, type CalendarProvider, type FreeBusyResult } from "../../src/providers/calendar-provider";
import { countAuditSince, writeAudit } from "../../src/db/audit";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";

const REQ = "req@org";
const FRED = "fred@org";
const JANE = "jane@org";
const WINDOW = { start: "2026-11-09T00:00:00.000Z", end: "2026-11-14T00:00:00.000Z" };
const NOW = new Date("2026-11-07T10:00:00.000Z");
const HOUR = 3_600_000;
const BUSY = [{ start: "2026-11-09T01:00:00.000Z", end: "2026-11-09T02:00:00.000Z" }];

const G_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.send",
  ...DELEGATION_SCOPES.google,
].join(" ");

const BASE = { ...env, MEMBERSHIP_ALLOWLIST: "", DELEGATION_ENABLED: "false", MS_PROVIDER_ENABLED: "true" } as Env;
const LISTED = { ...BASE, MEMBERSHIP_ALLOWLIST: "*@org" } as Env;

async function seedGrant(subject: string, opts: { provider?: ProviderName; loginEmail?: string } = {}) {
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: G_SCOPES },
    opts.provider ?? "google", `ps-${subject}`, opts.loginEmail ?? subject,
  );
}

async function wipeCredential(subject: string) {
  await env.DB.prepare("UPDATE identity_tokens SET refresh_token_encrypted = X'' WHERE account_email = ?").bind(subject).run();
}

/** A provider whose queryFreeBusy answers from `answers` (absent key =
 *  missing from the response), recording what it was asked. */
function fakeCalendar(answers: Record<string, FreeBusyResult>) {
  const calls: { ids: string[]; window: { start: string; end: string } }[] = [];
  const cal = {
    queryFreeBusy: vi.fn(async (ids: string[], window: { start: string; end: string }) => {
      calls.push({ ids, window });
      const out = new Map<string, FreeBusyResult>();
      for (const id of ids) if (answers[id]) out.set(id, answers[id]!);
      return out;
    }),
  } as unknown as CalendarProvider;
  return { cal, calls };
}

function deps(answers: Record<string, FreeBusyResult>, over: Partial<ParticipantDeps> = {}) {
  const { cal, calls } = fakeCalendar(answers);
  const d: ParticipantDeps = {
    resolveRoute: vi.fn(async (_e: Env, principal: string) => ({ kind: "own", credentialSubject: principal, provider: "google" }) as CredentialRoute),
    calendarForRoute: vi.fn(() => cal),
    probeCredential: vi.fn(async () => {}),
    ...over,
  };
  return { d, calls, cal };
}

function req(attendees: string[], over: Partial<ClassifyRequest> = {}): ClassifyRequest {
  return {
    requester: { subject: REQ, actor: REQ },
    attendees,
    window: WINDOW,
    limits: { attendeeHourlyCalls: 120, requesterHourlyCalls: 500 },
    now: NOW,
    ...over,
  };
}

async function auditRows(
  n: number, subject: string | null, actor: string | null, ageMs = 60_000, action: string = MEETING_FIND_ATTENDEE_READ,
) {
  for (let i = 0; i < n; i++) {
    await writeAudit(env.DB, { subject, actor, action, source: "api" },
      new Date(NOW.getTime() - ageMs).toISOString());
  }
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await seedGrant(REQ);
});

afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.restoreAllMocks();
});

describe("D2: the requester's free/busy visibility", () => {
  it("every attendee readable -> ok, each attendee carrying the requester-read busy time", async () => {
    await seedGrant(FRED);
    const { d, calls } = deps({ [FRED]: { busy: BUSY }, [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED, JANE]), d);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(calls).toEqual([{ ids: [FRED, JANE], window: WINDOW }]);
    const fred = r.participants.find((p) => p.email === FRED)!;
    const jane = r.participants.find((p) => p.email === JANE)!;
    expect(fred.busy).toEqual(BUSY);
    expect(jane.busy).toEqual([]);
  });

  it("a per-calendar error or a missing entry refuses the whole find, naming every unreadable address", async () => {
    await seedGrant(FRED);
    const { d } = deps({ [FRED]: { error: "notFound" }, [JANE]: { busy: [] } }); // bob@org missing
    const r = await classifyParticipants(BASE, req([FRED, JANE, "bob@org"]), d);
    expect(r).toEqual({ kind: "refuse", reason: "attendee_availability_unknown", unreadable: [FRED, "bob@org"] });
    // Nobody's Optical data is touched before the gate passes.
    expect(d.probeCredential).not.toHaveBeenCalled();
  });

  it("a transient (retryable) read failure is availability_read_failed, not the 422, even beside a notFound", async () => {
    await seedGrant(FRED);
    const info = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d } = deps({ [FRED]: { error: "freebusy_http_503", retryable: true }, [JANE]: { error: "notFound" } });
    const r = await classifyParticipants(BASE, req([FRED, JANE]), d);
    expect(r).toEqual({ kind: "refuse", reason: "availability_read_failed" });
    expect(d.probeCredential).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("meeting_find_freebusy_unavailable", { attendees: 1 });
    expect(JSON.stringify(info.mock.calls)).not.toContain(FRED);
  });

  it("a whole-request 403 that isn't retryable is still the 422, naming everyone", async () => {
    const { d } = deps({ [FRED]: { error: "freebusy_http_403" }, [JANE]: { error: "freebusy_http_403" } });
    const r = await classifyParticipants(BASE, req([FRED, JANE]), d);
    expect(r).toEqual({ kind: "refuse", reason: "attendee_availability_unknown", unreadable: [FRED, JANE] });
  });

  it("an unreadable Optical member is refused like anyone else: holding Fred's grant doesn't count", async () => {
    await seedGrant(FRED);
    const { d } = deps({ [FRED]: { error: "forbidden" } });
    const r = await classifyParticipants(BASE, req([FRED]), d);
    expect(r).toEqual({ kind: "refuse", reason: "attendee_availability_unknown", unreadable: [FRED] });
  });

  it("addresses are normalised (trim, lower case) and de-duplicated before the read", async () => {
    const { d, calls } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([" Jane@ORG ", JANE]), d);
    expect(calls[0]!.ids).toEqual([JANE]);
    expect(r.kind === "ok" && r.participants.filter((p) => p.email === JANE)).toHaveLength(1);
  });

  it("the requester naming their own address isn't queried or listed twice", async () => {
    const { d, calls } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([REQ.toUpperCase(), JANE]), d);
    expect(calls[0]!.ids).toEqual([JANE]);
    expect(r.kind === "ok" && r.participants.map((p) => p.email)).toEqual([REQ, JANE]);
  });

  it("a renamed requester naming their old subject address gets it queried, and listed calendar_only", async () => {
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await seedGrant(REQ, { loginEmail: "req.new@org" });
    const { d, calls } = deps({ [REQ]: { busy: BUSY } });
    const r = await classifyParticipants(BASE, req([REQ, "req.new@org"]), d);
    expect(calls[0]!.ids).toEqual([REQ]);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.participants[0]).toMatchObject({ email: "req.new@org", role: "requester", subject: REQ });
    expect(r.participants[1]).toEqual({ email: REQ, kind: "calendar_only", reason: "not_member", busy: BUSY });
  });

  it("a never-signed-in Microsoft owner (mailbox, not their UPN subject) naming the UPN is still excluded", async () => {
    const OWNER = "exec@contoso.com"; // UPN subject, no identity_tokens row
    await upsertUser(env.DB, OWNER);
    await seedGrant("asst@contoso.com", { provider: "microsoft" });
    await upsertDiscovered(env.DB, {
      owner: OWNER, delegate: "asst@contoso.com", provider: "microsoft", calendarTarget: "mailbox@contoso.com",
      accessRole: "write", principalAnchor: "tid-1:oid-1",
    }, new Date("2026-11-01T00:00:00.000Z"));
    const { d, calls } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([OWNER, "mailbox@contoso.com", JANE], {
      requester: { subject: OWNER, actor: "asst@contoso.com" },
    }), d);
    expect(calls[0]!.ids).toEqual([JANE]);
    expect(r.kind === "ok" && r.participants.map((p) => p.email)).toEqual(["mailbox@contoso.com", JANE]);
  });

  it("the requester's own credential failing is not degraded: it rethrows (the handler's 409)", async () => {
    const { d } = deps({}, { resolveRoute: vi.fn(async () => { throw new IdentityCredentialMissingError(); }) });
    await expect(classifyParticipants(BASE, req([JANE]), d)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});

describe("classification", () => {
  it("the requester is the first participant: optical, their own subject, never refused for visibility", async () => {
    const { d } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([JANE]), d);
    expect(r.kind === "ok" && r.participants[0]).toEqual({
      email: REQ, kind: "optical", role: "requester", subject: REQ, limited: false, busy: null,
    });
  });

  it("an active member with an identity_tokens row -> optical, keyed on their subject", async () => {
    await seedGrant(FRED);
    const { d } = deps({ [FRED]: { busy: BUSY } });
    const r = await classifyParticipants(LISTED, req([FRED]), d);
    expect(r.kind === "ok" && r.participants[1]).toEqual({
      email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: false, busy: BUSY,
    });
    expect(d.probeCredential).toHaveBeenCalledWith(LISTED, FRED);
  });

  it("a renamed account matches on its current sign-in address, never its stale subject address", async () => {
    await seedGrant("old@org", { loginEmail: "New@Org" });
    const { d } = deps({ "new@org": { busy: [] }, "old@org": { busy: [] } });
    const r = await classifyParticipants(BASE, req(["new@org", "old@org"]), d);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.participants[1]).toMatchObject({ email: "new@org", kind: "optical", subject: "old@org" });
    expect(r.participants[2]).toEqual({ email: "old@org", kind: "calendar_only", reason: "not_member", busy: [] });
  });

  it("an address two accounts sign in under is ambiguous -> calendar_only, never guessed", async () => {
    await seedGrant("a1@org", { loginEmail: "shared@org" });
    await seedGrant("a2@org", { loginEmail: "shared@org" });
    const { d } = deps({ "shared@org": { busy: [] } });
    const r = await classifyParticipants(BASE, req(["shared@org"]), d);
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "not_member" });
  });

  it("an address that is one account's subject and another's sign-in address is ambiguous -> calendar_only", async () => {
    await seedGrant("x@org", { loginEmail: "y@org" }); // x renamed to y...
    await seedGrant("z@org", { loginEmail: "x@org" }); // ...and z now signs in as x
    const { d } = deps({ "x@org": { busy: [] } });
    const r = await classifyParticipants(BASE, req(["x@org"]), d);
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "not_member" });
  });

  it("Q2: a never-signed-in delegation principal is calendar_only, even when the requester is their delegate", async () => {
    const ON = { ...LISTED, DELEGATION_ENABLED: "true" } as Env;
    await upsertUser(env.DB, "exec@org");
    await upsertDiscovered(env.DB, {
      owner: "exec@org", delegate: REQ, provider: "google", calendarTarget: "exec@org", accessRole: "writer",
    }, new Date("2026-11-01T00:00:00.000Z"));
    const { d } = deps({ "exec@org": { busy: BUSY } });
    const r = await classifyParticipants(ON, req(["exec@org"]), d);
    expect(r.kind === "ok" && r.participants[1]).toEqual({ email: "exec@org", kind: "calendar_only", reason: "not_member", busy: BUSY });
    expect(d.probeCredential).not.toHaveBeenCalled();
  });

  it("a delisted subject (allow-list set, not on it) -> calendar_only, whatever D1 rows remain", async () => {
    await seedGrant("gone@else.test");
    const { d } = deps({ "gone@else.test": { busy: [] } });
    const r = await classifyParticipants(LISTED, req(["gone@else.test"]), d);
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "not_member" });
    expect(d.probeCredential).not.toHaveBeenCalled();
  });

  it("a deactivated (offboarded) subject -> calendar_only, with or without an allow-list", async () => {
    await seedGrant(FRED);
    await env.DB.prepare("UPDATE users SET is_active = 0, deactivated_at = ? WHERE subject = ?").bind(NOW.toISOString(), FRED).run();
    for (const e of [BASE, LISTED]) {
      const { d } = deps({ [FRED]: { busy: [] } });
      const r = await classifyParticipants(e, req([FRED]), d);
      expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "not_member" });
    }
  });

  it("a deactivated_at stamp alone is enough to exclude", async () => {
    await seedGrant(FRED);
    await env.DB.prepare("UPDATE users SET deactivated_at = ? WHERE subject = ?").bind(NOW.toISOString(), FRED).run();
    const { d } = deps({ [FRED]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED]), d);
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only" });
  });

  it("an address with no subject here -> calendar_only", async () => {
    const { d } = deps({ "stranger@elsewhere.com": { busy: BUSY } });
    const r = await classifyParticipants(BASE, req(["stranger@elsewhere.com"]), d);
    expect(r.kind === "ok" && r.participants[1]).toEqual({
      email: "stranger@elsewhere.com", kind: "calendar_only", reason: "not_member", busy: BUSY,
    });
  });
});

describe("credential degrade", () => {
  const unavailable: [string, () => Error][] = [
    ["IdentityCredentialMissingError", () => new IdentityCredentialMissingError()],
    ["Google refresh invalid_grant", () => new RefreshGrantRejectedError("invalid_grant", 'google refresh failed: {\n  "error": "invalid_grant",\n  "error_description": "Token has been expired or revoked."\n}')],
    ["Microsoft refresh invalid_grant", () => new RefreshGrantRejectedError("invalid_grant", 'microsoft refresh failed: {"error":"invalid_grant","error_description":"AADSTS70008: expired"}')],
    ["Microsoft refresh interaction_required (MFA / Conditional Access)", () => new RefreshGrantRejectedError("interaction_required", 'microsoft refresh failed: {"error":"interaction_required","error_description":"AADSTS50076: MFA required"}')],
    ["CalendarAccessDeniedError", () => new CalendarAccessDeniedError(403, "forbidden")],
    ["ProviderDisabledError", () => new ProviderDisabledError()],
  ];

  for (const [name, make] of unavailable) {
    it(`${name} -> calendar_only, reason credential_unavailable, logged without the address`, async () => {
      await seedGrant(FRED);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { d } = deps({ [FRED]: { busy: BUSY } }, { probeCredential: vi.fn(async () => { throw make(); }) });
      const r = await classifyParticipants(BASE, req([FRED]), d);
      if (r.kind !== "ok") throw new Error("expected ok");
      expect(r.participants[1]).toEqual({ email: FRED, kind: "calendar_only", reason: "credential_unavailable", busy: BUSY });
      expect(r.degraded).toEqual([{ email: FRED, reason: "credential_unavailable" }]);
      expect(warn).toHaveBeenCalledWith("meeting_find_attendee_degraded", expect.objectContaining({ reason: "credential_unavailable" }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(FRED);
    });
  }

  it("any other error from the attendee's credential is a bug and fails the find", async () => {
    await seedGrant(FRED);
    const boom = new Error("google refresh failed: 503 backend error");
    const { d } = deps({ [FRED]: { busy: [] } }, { probeCredential: vi.fn(async () => { throw boom; }) });
    await expect(classifyParticipants(BASE, req([FRED]), d)).rejects.toBe(boom);
  });

  it("a plain Error that merely reads like a rejected refresh is not trusted: the find fails", async () => {
    await seedGrant(FRED);
    const lookalike = new Error('microsoft refresh failed: {"error":"invalid_grant"}');
    const { d } = deps({ [FRED]: { busy: [] } }, { probeCredential: vi.fn(async () => { throw lookalike; }) });
    await expect(classifyParticipants(BASE, req([FRED]), d)).rejects.toBe(lookalike);
  });

  describe("the default probe, on the real credential path", () => {
    const real = (answers: Record<string, FreeBusyResult>) =>
      deps(answers, { probeCredential: defaultParticipantDeps.probeCredential });

    it("a credential an admin rebind wiped -> credential_unavailable", async () => {
      await seedGrant(FRED);
      await wipeCredential(FRED);
      await dropCachedAccessToken(env, FRED);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const r = await classifyParticipants(BASE, req([FRED]), real({ [FRED]: { busy: [] } }).d);
      expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "credential_unavailable" });
    });

    it("a Microsoft attendee under the MS kill switch -> credential_unavailable", async () => {
      await seedGrant(FRED, { provider: "microsoft" });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const off = { ...BASE, MS_PROVIDER_ENABLED: "false" } as Env;
      const r = await classifyParticipants(off, req([FRED]), real({ [FRED]: { busy: [] } }).d);
      expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "credential_unavailable" });
    });

    function refusingIdp(err: Error): IdentityProvider {
      return { refreshAccessToken: vi.fn(async () => { throw err; }) } as unknown as IdentityProvider;
    }

    it("a refresh answering invalid_grant -> credential_unavailable", async () => {
      await seedGrant(FRED);
      await dropCachedAccessToken(env, FRED);
      __setIdentityProviderForTests(refusingIdp(new RefreshGrantRejectedError("invalid_grant", 'google refresh failed: {"error":"invalid_grant"}')));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const r = await classifyParticipants(BASE, req([FRED]), real({ [FRED]: { busy: [] } }).d);
      expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "calendar_only", reason: "credential_unavailable" });
    });

    it("a refresh failing any other way rethrows", async () => {
      await seedGrant(FRED);
      await dropCachedAccessToken(env, FRED);
      __setIdentityProviderForTests(refusingIdp(new Error("google refresh failed: upstream 500")));
      await expect(classifyParticipants(BASE, req([FRED]), real({ [FRED]: { busy: [] } }).d)).rejects.toThrow("upstream 500");
    });

    it("a usable credential (cached token) -> optical", async () => {
      await seedGrant(FRED);
      const r = await classifyParticipants(BASE, req([FRED]), real({ [FRED]: { busy: [] } }).d);
      expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "optical", subject: FRED });
    });
  });

  describe("isCredentialUnavailable / degradeOnCredentialError (the pricing pass's own failures)", () => {
    it("recognises exactly the credential-unavailable shapes", () => {
      for (const [, make] of unavailable) expect(isCredentialUnavailable(make())).toBe(true);
      expect(isCredentialUnavailable(new Error('google refresh failed: {"error":"invalid_request"}'))).toBe(false);
      expect(isCredentialUnavailable(new Error("invalid_grant"))).toBe(false); // not a refresh failure
      expect(isCredentialUnavailable(new Error("identity_changed_during_refresh"))).toBe(false);
      expect(isCredentialUnavailable("invalid_grant")).toBe(false);
      // The type is the contract, not the text: a lookalike message is not trusted.
      expect(isCredentialUnavailable(new Error('google refresh failed: {"error":"invalid_grant"}'))).toBe(false);
      expect(isCredentialUnavailable(new Error('microsoft refresh failed: {"error":"interaction_required"}'))).toBe(false);
    });

    const fred: OpticalParticipant = { email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: true, busy: BUSY };

    it("degrades an attendee to calendar_only, keeping the requester-read busy time", () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(degradeOnCredentialError(fred, new CalendarAccessDeniedError(404, "notFound"))).toEqual({
        email: FRED, kind: "calendar_only", reason: "credential_unavailable", busy: BUSY,
      });
    });

    it("rethrows any other error", () => {
      const e = new TypeError("bug");
      expect(() => degradeOnCredentialError(fred, e)).toThrow(e);
    });

    it("never degrades the requester: their credential failing is the handler's error", () => {
      const me: OpticalParticipant = { email: REQ, kind: "optical", role: "requester", subject: REQ, limited: false, busy: null };
      const e = new IdentityCredentialMissingError();
      expect(() => degradeOnCredentialError(me, e)).toThrow(e);
    });
  });
});

describe("limits", () => {
  it("an attendee at the hourly call limit (audit rows on their subject, any actor) is limited", async () => {
    await seedGrant(FRED);
    await seedGrant(JANE);
    await auditRows(2, FRED, "someone@org");
    await auditRows(1, FRED, REQ);
    await auditRows(2, JANE, REQ);
    await auditRows(5, JANE, REQ, HOUR + 1); // outside the rolling hour
    const { d } = deps({ [FRED]: { busy: [] }, [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED, JANE], { limits: { attendeeHourlyCalls: 3, requesterHourlyCalls: 500 } }), d);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.participants.find((p) => p.email === FRED)).toMatchObject({ kind: "optical", limited: true });
    expect(r.participants.find((p) => p.email === JANE)).toMatchObject({ kind: "optical", limited: false });
    expect(r.limited).toEqual([FRED]);
  });

  it("attendeeHourlyCalls 0 -> every Optical participant limited (requester too); calendar-only ones aren't listed", async () => {
    await seedGrant(FRED);
    const { d } = deps({ [FRED]: { busy: [] }, "stranger@elsewhere.com": { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED, "stranger@elsewhere.com"], { limits: { attendeeHourlyCalls: 0, requesterHourlyCalls: 500 } }), d);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.limited).toEqual([REQ, FRED]);
    expect(r.participants.filter((p) => p.kind === "optical").every((p) => p.kind === "optical" && p.limited)).toBe(true);
  });

  it("a requester at the hourly limit (audit rows they caused, as actor) is refused before any provider call", async () => {
    await auditRows(3, FRED, REQ);
    await auditRows(4, REQ, "other@org"); // REQ as an attendee doesn't count toward their requester limit
    await auditRows(9, FRED, REQ, HOUR + 1); // outside the hour
    const { d, calls } = deps({ [JANE]: { busy: [] } });
    const limits = { attendeeHourlyCalls: 120, requesterHourlyCalls: 3 };
    expect(await classifyParticipants(BASE, req([JANE], { limits }), d)).toEqual({ kind: "refuse", reason: "rate_limited" });
    expect(d.resolveRoute).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    const under = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([JANE], { limits: { ...limits, requesterHourlyCalls: 4 } }), under.d);
    expect(r.kind).toBe("ok");
  });

  it("requesterHourlyCalls 0 is a kill switch: refused with no rows at all", async () => {
    const { d } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([JANE], { limits: { attendeeHourlyCalls: 120, requesterHourlyCalls: 0 } }), d);
    expect(r).toEqual({ kind: "refuse", reason: "rate_limited" });
  });

  it("recordAttendeeRead writes one row per provider call, which both limits count", async () => {
    await recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: 3 }, NOW.toISOString());
    await recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: 0 }, NOW.toISOString());
    const since = NOW.getTime() - HOUR;
    expect(await countAuditSince(env.DB, { subject: FRED, action: MEETING_FIND_ATTENDEE_READ, sinceMs: since })).toBe(3);
    expect(await countAuditSince(env.DB, { actor: REQ, action: MEETING_FIND_ATTENDEE_READ, sinceMs: since })).toBe(3);
    const row = await env.DB.prepare("SELECT source, table_name FROM audit_log LIMIT 1").first();
    expect(row).toEqual({ source: "api", table_name: null });
  });

  it("recordAttendeeRead refuses a non-integer or negative call count", async () => {
    await expect(recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: -1 })).rejects.toThrow();
    await expect(recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: 1.5 })).rejects.toThrow();
  });
});

describe("act-as (D11)", () => {
  const ON = { ...LISTED, DELEGATION_ENABLED: "true" } as Env;
  const OWNER = "exec@org";
  const DELEGATE = "asst@org";

  async function seedPair() {
    await upsertUser(env.DB, OWNER); // never signed in: no grant of their own
    await seedGrant(DELEGATE);
    await upsertDiscovered(env.DB, {
      owner: OWNER, delegate: DELEGATE, provider: "google", calendarTarget: OWNER, accessRole: "writer",
    }, new Date("2026-11-01T00:00:00.000Z"));
  }

  it("the default deps are the standard credential route and factory, never a find-specific route", () => {
    expect(defaultParticipantDeps.resolveRoute).toBe(resolveCredentialRoute);
    expect(defaultParticipantDeps.calendarForRoute).toBe(calendarProviderForRoute);
  });

  it("the visibility read goes through resolveCredentialRoute for the owner and uses whichever credential it returns", async () => {
    await seedPair();
    const spy = vi.fn(resolveCredentialRoute);
    const { d, calls } = deps({ [JANE]: { busy: [] } }, { resolveRoute: spy });
    const r = await classifyParticipants(ON, req([JANE], { requester: { subject: OWNER, actor: DELEGATE } }), d);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![1]).toBe(OWNER);
    const route = await spy.mock.results[0]!.value;
    expect(route).toMatchObject({ kind: "delegated", credentialSubject: DELEGATE });
    expect(d.calendarForRoute).toHaveBeenCalledWith(ON, OWNER, route);
    expect(calls).toHaveLength(1);
    expect(r.kind === "ok" && r.participants[0]).toMatchObject({ kind: "optical", role: "requester", subject: OWNER });
  });

  it("SR-51: under act-as the visibility read is the actor's own pair, even when the owner signed in and an older delegate exists", async () => {
    await seedPair();
    await seedGrant(OWNER);
    const OTHER = "other.asst@org.test";
    await seedGrant(OTHER);
    await upsertDiscovered(env.DB, {
      owner: OWNER, delegate: OTHER, provider: "google", calendarTarget: OWNER, accessRole: "writer",
    }, new Date("2026-01-01T00:00:00.000Z"));
    const spy = vi.fn(resolveCredentialRoute);
    const { d } = deps({ [JANE]: { busy: [] } }, { resolveRoute: spy });
    await classifyParticipants(ON, req([JANE], { requester: { subject: OWNER, actor: DELEGATE } }), d);
    expect(spy).toHaveBeenCalledWith(ON, OWNER, { actor: DELEGATE });
    expect(await spy.mock.results[0]!.value).toMatchObject({ kind: "delegated", credentialSubject: DELEGATE });
  });

  it("SR-51: the requester participant carries the actor under act-as (its weeks are read on the actor's pair), not on its own find", async () => {
    await seedPair();
    const r = await classifyParticipants(ON, req([JANE], { requester: { subject: OWNER, actor: DELEGATE } }), deps({ [JANE]: { busy: [] } }).d);
    expect(r.kind === "ok" && r.participants[0]).toMatchObject({ role: "requester", subject: OWNER, actor: DELEGATE });
    const own = await classifyParticipants(ON, req([JANE], { requester: { subject: OWNER, actor: OWNER } }), deps({ [JANE]: { busy: [] } }).d);
    expect(own.kind === "ok" && own.participants[0]).not.toHaveProperty("actor");
  });

  it("SR-51: the owner's own find passes their own subject as actor (today's route)", async () => {
    await seedGrant(OWNER);
    const spy = vi.fn(resolveCredentialRoute);
    const { d } = deps({ [JANE]: { busy: [] } }, { resolveRoute: spy });
    await classifyParticipants(ON, req([JANE], { requester: { subject: OWNER, actor: OWNER } }), d);
    expect(await spy.mock.results[0]!.value).toMatchObject({ kind: "own", credentialSubject: OWNER });
  });

  it("the requester limit keys on the actor (the delegate), not the owner", async () => {
    await seedPair();
    const limits = { attendeeHourlyCalls: 120, requesterHourlyCalls: 2 };
    const asst = { requester: { subject: OWNER, actor: DELEGATE }, limits };
    await auditRows(2, FRED, OWNER); // the owner's own finds
    expect((await classifyParticipants(ON, req([JANE], asst), deps({ [JANE]: { busy: [] } }).d)).kind).toBe("ok");
    await auditRows(2, FRED, DELEGATE);
    expect(await classifyParticipants(ON, req([JANE], asst), deps({ [JANE]: { busy: [] } }).d))
      .toEqual({ kind: "refuse", reason: "rate_limited" });
  });

  it("recordAttendeeRead under act-as stamps the delegate as actor", async () => {
    await recordAttendeeRead(env.DB, { attendee: FRED, actor: DELEGATE, calls: 1 }, NOW.toISOString());
    const row = await env.DB.prepare("SELECT subject, actor, action FROM audit_log").first();
    expect(row).toEqual({ subject: FRED, actor: DELEGATE, action: MEETING_FIND_ATTENDEE_READ });
  });
});

import { IDENTITY_CHANGED_DURING_REFRESH } from "../../src/auth/identity-store";

// Code-review 8: the requester's free/busy read throwing (a network error,
// IDENTITY_CHANGED_DURING_REFRESH) is a transient read failure, the 503, not
// an unclassified 500; a credential error still rejects (the handler's 409).
describe("a thrown free/busy read (code-review 8)", () => {
  function throwing(err: unknown) {
    const { d, cal } = deps({});
    vi.mocked(cal.queryFreeBusy).mockRejectedValue(err);
    return d;
  }

  it("a TypeError (network) refuses availability_read_failed and logs the attendee count and error name, no addresses or message", async () => {
    await seedGrant(FRED);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = throwing(new TypeError("fetch failed"));
    const r = await classifyParticipants(BASE, req([FRED, JANE]), d);
    expect(r).toEqual({ kind: "refuse", reason: "availability_read_failed" });
    expect(d.probeCredential).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("meeting_find_freebusy_unavailable", { attendees: 2, error: "TypeError" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fetch failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(FRED);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(JANE);
  });

  it("an identity-changed-during-refresh error is the same refusal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = throwing(new Error(IDENTITY_CHANGED_DURING_REFRESH));
    expect(await classifyParticipants(BASE, req([JANE]), d)).toEqual({ kind: "refuse", reason: "availability_read_failed" });
  });

  it("a credential error from the read still rejects (the handler's 409)", async () => {
    await expect(classifyParticipants(BASE, req([JANE]), throwing(new IdentityCredentialMissingError())))
      .rejects.toBeInstanceOf(IdentityCredentialMissingError);
    await expect(classifyParticipants(BASE, req([JANE]), throwing(new CalendarAccessDeniedError(403, "forbidden"))))
      .rejects.toBeInstanceOf(CalendarAccessDeniedError);
  });
});

/** env with a DB that counts prepare() calls (one per D1 query). */
function countingEnv(base: Env) {
  let prepares = 0;
  const real = env.DB;
  const DB = new Proxy(real, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => { prepares++; return t.prepare(sql); };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { e: { ...base, DB } as Env, count: () => prepares };
}

// Group-cost moves (plan internal design notes,
// G2): the batched Optical lookup the meeting block uses (G-D9).
describe("opticalSubjects (batched, G2)", () => {
  async function seedCast() {
    await seedGrant(FRED);                                   // plain member
    await seedGrant("old@org", { loginEmail: "New@Org" });   // renamed: new@org names them, old@org doesn't
    await seedGrant("a1@org", { loginEmail: "shared@org" }); // shared@org: two accounts
    await seedGrant("a2@org", { loginEmail: "shared@org" });
    await seedGrant("x@org", { loginEmail: "y@org" });       // x@org is x's subject...
    await seedGrant("z@org", { loginEmail: "x@org" });       // ...and z's sign-in address
    await seedGrant("off@org");                              // deactivated
    await env.DB.prepare("UPDATE users SET is_active = 0, deactivated_at = ? WHERE subject = 'off@org'").bind(NOW.toISOString()).run();
    await seedGrant("stamped@org");                          // deactivated_at alone
    await env.DB.prepare("UPDATE users SET deactivated_at = ? WHERE subject = 'stamped@org'").bind(NOW.toISOString()).run();
    await upsertUser(env.DB, "exec@org");                    // never signed in: no identity_tokens row
    await seedGrant("gone@else.test");                       // delisted under LISTED
  }
  const ALL = [FRED, "new@org", "old@org", "shared@org", "x@org", "y@org", "off@org", "stamped@org", "exec@org", "gone@else.test", "stranger@elsewhere.com", REQ];

  it("names exactly the addresses today's single lookup names, in one D1 query", async () => {
    await seedCast();
    const { e, count } = countingEnv(BASE);
    const m = await opticalSubjects(e, ALL);
    expect(count()).toBe(1);
    expect(Object.fromEntries(m)).toEqual({
      [FRED]: FRED, "new@org": "old@org", "y@org": "x@org", "gone@else.test": "gone@else.test", [REQ]: REQ,
    });
  });

  it("a delisted subject (allow-list set, not on it) is not Optical", async () => {
    await seedCast();
    const m = await opticalSubjects(LISTED, ALL);
    expect(m.has("gone@else.test")).toBe(false);
    expect(m.get(FRED)).toBe(FRED);
  });

  it("keys are the normalised addresses; duplicates collapse", async () => {
    await seedGrant(FRED);
    const m = await opticalSubjects(BASE, [" Fred@ORG ", FRED]);
    expect([...m]).toEqual([[FRED, FRED]]);
  });

  it("an empty list makes no query", async () => {
    const { e, count } = countingEnv(BASE);
    expect((await opticalSubjects(e, [])).size).toBe(0);
    expect((await opticalSubjects(e, ["", "  "])).size).toBe(0);
    expect(count()).toBe(0);
  });

  it("a list past D1's bound-parameter limit is still one query", async () => {
    await seedGrant(FRED);
    const many = [...Array.from({ length: 250 }, (_, i) => `p${i}@elsewhere.com`), FRED];
    const { e, count } = countingEnv(BASE);
    const m = await opticalSubjects(e, many);
    expect(count()).toBe(1);
    expect([...m]).toEqual([[FRED, FRED]]);
  });

  it("classifyParticipants looks every attendee up in one query", async () => {
    await seedGrant(FRED);
    await seedGrant(JANE);
    const { e } = countingEnv(BASE);
    const spy = vi.spyOn(e.DB, "prepare");
    const { d } = deps({ [FRED]: { busy: [] }, [JANE]: { busy: [] }, "bob@elsewhere.com": { busy: [] } });
    await classifyParticipants(e, req([FRED, JANE, "bob@elsewhere.com"]), d);
    const lookups = spy.mock.calls.filter(([sql]) => String(sql).includes("lower(trim(it.login_email))"));
    expect(lookups).toHaveLength(1);
  });
});

describe("audit action and source (G2, G-D20)", () => {
  it("recordAttendeeRead writes the action and source it is given", async () => {
    await recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: 2, action: GROUP_MOVE_ATTENDEE_READ, source: "webhook" }, NOW.toISOString());
    const rows = (await env.DB.prepare("SELECT subject, actor, action, source FROM audit_log").all()).results;
    expect(rows).toEqual([
      { subject: FRED, actor: REQ, action: "group_move_attendee_read", source: "webhook" },
      { subject: FRED, actor: REQ, action: "group_move_attendee_read", source: "webhook" },
    ]);
  });

  it("without them it writes the find's action and source", async () => {
    await recordAttendeeRead(env.DB, { attendee: FRED, actor: REQ, calls: 1 }, NOW.toISOString());
    expect(await env.DB.prepare("SELECT action, source FROM audit_log").first())
      .toEqual({ action: MEETING_FIND_ATTENDEE_READ, source: "api" });
  });

  it("the default limit action sets: attendee = both reads, requester = the find's only", () => {
    expect([...ATTENDEE_LIMIT_ACTIONS].sort()).toEqual(["group_move_attendee_read", "meeting_find_attendee_read"]);
    expect([...FIND_REQUESTER_LIMIT_ACTIONS]).toEqual(["meeting_find_attendee_read"]);
  });

  it("atLimit sums several actions; one action still works; a limit <= 0 reads nothing", async () => {
    await auditRows(2, FRED, REQ);
    await auditRows(1, FRED, REQ, 60_000, GROUP_MOVE_ATTENDEE_READ);
    await auditRows(5, FRED, REQ, 60_000, "something_else");
    expect(await atLimit(env.DB, { subject: FRED }, 3, NOW, ATTENDEE_LIMIT_ACTIONS)).toBe(true);
    expect(await atLimit(env.DB, { subject: FRED }, 4, NOW, ATTENDEE_LIMIT_ACTIONS)).toBe(false);
    expect(await atLimit(env.DB, { subject: FRED }, 3, NOW)).toBe(false);
    expect(await atLimit(env.DB, { actor: REQ }, 1, NOW, GROUP_MOVE_ATTENDEE_READ)).toBe(true);
    const { e, count } = countingEnv(BASE);
    expect(await atLimit(e.DB, { subject: FRED }, 0, NOW, ATTENDEE_LIMIT_ACTIONS)).toBe(true);
    expect(count()).toBe(0);
  });
});

describe("summed limits (G2, G-D20)", () => {
  it("the attendee call limit counts group-move reads on their credential too", async () => {
    await seedGrant(FRED);
    await auditRows(2, FRED, "someone@org");
    await auditRows(1, FRED, "organiser@org", 60_000, GROUP_MOVE_ATTENDEE_READ);
    const { d } = deps({ [FRED]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED], { limits: { attendeeHourlyCalls: 3, requesterHourlyCalls: 500 } }), d);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.limited).toEqual([FRED]);
  });

  it("group-move reads the requester caused never spend the find's requester budget", async () => {
    await auditRows(10, FRED, REQ, 60_000, GROUP_MOVE_ATTENDEE_READ);
    const { d } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([JANE], { limits: { attendeeHourlyCalls: 120, requesterHourlyCalls: 3 } }), d);
    expect(r.kind).toBe("ok");
  });

  it("the action sets are a parameter", async () => {
    await seedGrant(FRED);
    await auditRows(3, FRED, REQ); // find reads only
    const { d } = deps({ [FRED]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([FRED], {
      limits: { attendeeHourlyCalls: 3, requesterHourlyCalls: 3 },
      limitActions: { attendee: [GROUP_MOVE_ATTENDEE_READ], requester: [GROUP_MOVE_ATTENDEE_READ] },
    }), d);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.limited).toEqual([]);
  });

  it("requesterHourlyCalls null skips the requester check (a group move: the caller checks its own organiser limit)", async () => {
    await auditRows(50, FRED, REQ);
    const { d } = deps({ [JANE]: { busy: [] } });
    const r = await classifyParticipants(BASE, req([JANE], { limits: { attendeeHourlyCalls: 120, requesterHourlyCalls: null } }), d);
    expect(r.kind).toBe("ok");
  });
});

describe("injected calendar and free/busy (G2, G-D14, SR-51)", () => {
  function suppliedCalendar(answers: Record<string, FreeBusyResult> = {}) {
    return fakeCalendar(answers);
  }

  it("a supplied calendar is read once and no route is resolved for the requester", async () => {
    await seedGrant(FRED);
    const sup = suppliedCalendar({ [FRED]: { busy: BUSY } });
    const { d, calls } = deps({});
    const r = await classifyParticipants(BASE, req([FRED]), { ...d, calendar: sup.cal });
    expect(d.resolveRoute).not.toHaveBeenCalled();
    expect(d.calendarForRoute).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(sup.calls).toEqual([{ ids: [FRED], window: WINDOW }]);
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ kind: "optical", subject: FRED, busy: BUSY });
  });

  it("a supplied free/busy map makes zero provider calls; busy comes from the map", async () => {
    await seedGrant(FRED);
    const sup = suppliedCalendar({ [FRED]: { busy: [] } });
    const { d, calls } = deps({});
    const freeBusy = new Map<string, FreeBusyResult>([[FRED, { busy: BUSY }], ["stranger@elsewhere.com", { busy: [] }]]);
    const r = await classifyParticipants(BASE, req([FRED, "stranger@elsewhere.com"]), { ...d, calendar: sup.cal, freeBusy });
    expect(sup.calls).toEqual([]);
    expect(calls).toEqual([]);
    expect(d.resolveRoute).not.toHaveBeenCalled();
    expect(d.calendarForRoute).not.toHaveBeenCalled();
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.participants.map((p) => [p.email, p.kind, p.busy])).toEqual([
      [REQ, "optical", null],
      [FRED, "optical", BUSY],
      ["stranger@elsewhere.com", "calendar_only", []],
    ]);
    // Attendees' credentials are still probed on their own routes.
    expect(d.probeCredential).toHaveBeenCalledWith(BASE, FRED);
  });

  it("a supplied map alone (no calendar) still resolves no route", async () => {
    const { d } = deps({});
    const r = await classifyParticipants(BASE, req([JANE]), { ...d, freeBusy: new Map([[JANE, { busy: [] }]]) });
    expect(r.kind).toBe("ok");
    expect(d.resolveRoute).not.toHaveBeenCalled();
    expect(d.calendarForRoute).not.toHaveBeenCalled();
  });

  it("the supplied map's keys are matched normalised (event attendee addresses keep their case)", async () => {
    await seedGrant(FRED);
    const { d } = deps({});
    const r = await classifyParticipants(BASE, req(["Fred@Org"]), { ...d, freeBusy: new Map([["FRED@org", { busy: BUSY }]]) });
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ email: FRED, kind: "optical", busy: BUSY });
  });

  it("a supplied map missing or erroring an attendee refuses as a read would; a retryable entry is transient", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d } = deps({});
    expect(await classifyParticipants(BASE, req([FRED, JANE]), { ...d, freeBusy: new Map([[JANE, { error: "notFound" }]]) }))
      .toEqual({ kind: "refuse", reason: "attendee_availability_unknown", unreadable: [FRED, JANE] });
    expect(await classifyParticipants(BASE, req([JANE]), { ...d, freeBusy: new Map([[JANE, { error: "freebusy_http_503", retryable: true }]]) }))
      .toEqual({ kind: "refuse", reason: "availability_read_failed" });
  });

  it("under act-as with an injected map the requester still carries the actor", async () => {
    const { d } = deps({});
    const r = await classifyParticipants(BASE, req([JANE], { requester: { subject: REQ, actor: "asst@org" } }), { ...d, freeBusy: new Map([[JANE, { busy: [] }]]) });
    expect(r.kind === "ok" && r.participants[0]).toMatchObject({ role: "requester", subject: REQ, actor: "asst@org" });
    expect(d.resolveRoute).not.toHaveBeenCalled();
  });
});

// Group-cost moves (G6): the participant gate's log lines are named by the
// caller, so a group move's degrade doesn't read as a meeting find's; and a
// limit over no action at all is a programming error, never "unlimited".
describe("log tag and the empty action list (G6)", () => {
  it("logTag names the degrade line in the gate and in the pricing pass; the default is the find's", async () => {
    await seedGrant(FRED);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d } = deps({}, { probeCredential: vi.fn(async () => { throw new IdentityCredentialMissingError(); }) });
    const r = await classifyParticipants(BASE, req([FRED]), { ...d, freeBusy: new Map([[FRED, { busy: BUSY }]]), logTag: "group_move" });
    expect(r.kind === "ok" && r.degraded).toEqual([{ email: FRED, reason: "credential_unavailable" }]);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["group_move_attendee_degraded"]);

    warn.mockClear();
    const fred: OpticalParticipant = { email: FRED, kind: "optical", role: "attendee", subject: FRED, limited: false, busy: BUSY };
    degradeOnCredentialError(fred, new IdentityCredentialMissingError(), "group_move");
    degradeOnCredentialError(fred, new IdentityCredentialMissingError());
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["group_move_attendee_degraded", "meeting_find_attendee_degraded"]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(FRED);
  });

  it("logTag names the free/busy line for a supplied map and for a thrown read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d, cal } = deps({});
    await classifyParticipants(BASE, req([JANE]), { ...d, freeBusy: new Map([[JANE, { error: "freebusy_http_503", retryable: true }]]), logTag: "group_move" });
    vi.mocked(cal.queryFreeBusy).mockRejectedValue(new TypeError("fetch failed"));
    await classifyParticipants(BASE, req([JANE]), { ...d, calendar: cal, logTag: "group_move" });
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["group_move_freebusy_unavailable", "group_move_freebusy_unavailable"]);
  });

  it("a supplied free/busy map may be read-only (the prepare's own map is)", async () => {
    const { d } = deps({});
    const freeBusy: ReadonlyMap<string, FreeBusyResult> = new Map([[JANE, { busy: BUSY }]]);
    const r = await classifyParticipants(BASE, req([JANE]), { ...d, freeBusy });
    expect(r.kind === "ok" && r.participants[1]).toMatchObject({ email: JANE, busy: BUSY });
  });

  it("atLimit refuses an empty action list, whatever the limit, with no read", async () => {
    const { e, count } = countingEnv(BASE);
    await expect(atLimit(e.DB, { subject: FRED }, 5, NOW, [])).rejects.toThrow("atLimit: at least one action");
    await expect(atLimit(e.DB, { subject: FRED }, 0, NOW, [])).rejects.toThrow("atLimit: at least one action");
    expect(count()).toBe(0);
  });

  it("classifyParticipants with an empty limitActions list throws rather than running unlimited", async () => {
    await seedGrant(FRED);
    const { d } = deps({ [FRED]: { busy: [] } });
    await expect(classifyParticipants(BASE, req([FRED], { limitActions: { attendee: [], requester: FIND_REQUESTER_LIMIT_ACTIONS } }), d))
      .rejects.toThrow("atLimit: at least one action");
    await expect(classifyParticipants(BASE, req([FRED], { limitActions: { attendee: ATTENDEE_LIMIT_ACTIONS, requester: [] } }), d))
      .rejects.toThrow("atLimit: at least one action");
  });
});
