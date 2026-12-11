import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  upsertDiscovered,
  upsertDiscoveredStatements,
  upsertDiscoveredOutcome,
  refreshExisting,
  getDelegation,
  listForDelegate,
  listForPrincipal,
  setStatus,
  setMailRoute,
  setAccessRole,
  deleteAllForSubject,
  deleteAllForSubjectStmt,
  findOwnerByPrincipalAnchor,
  listNoRoutePrincipals,
  type DiscoveredDelegation,
} from "../../src/db/delegations";
import { upsertUser, deactivateUser } from "../../src/db/users";

const P = "exec@org";
const P2 = "exec2@org";
const D = "assistant@org";
const D2 = "assistant2@org";

const T0 = new Date("2026-11-01T00:00:00.000Z");
const T1 = new Date("2026-11-02T00:00:00.000Z");
const T2 = new Date("2026-11-03T00:00:00.000Z");
const T3 = new Date("2026-11-04T00:00:00.000Z");

function found(over: Partial<DiscoveredDelegation> = {}): DiscoveredDelegation {
  return { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer", ...over };
}

async function seedGrant(subject: string, credential = "enc"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
  ).bind(subject, credential, "s", T0.toISOString(), "google", `sub-${subject}`).run();
}

beforeEach(async () => {
  for (const t of ["delegations", "users", "identity_tokens", "calendar_sync"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
});

describe("upsertDiscovered", () => {
  it("creates an active row stamped created_at/verified_at, with no mail route probed yet", async () => {
    expect(await upsertDiscovered(env.DB, found({ principalAnchor: null }), T0)).toBe("created");
    expect(await getDelegation(env.DB, P, D)).toEqual({
      owner_subject: P,
      delegate_subject: D,
      provider: "google",
      calendar_target: P,
      status: "active",
      access_role: "writer",
      mail_route: null,
      principal_anchor: null,
      verified_at: T0.toISOString(),
      created_at: T0.toISOString(),
      lost_at: null,
    });
  });

  it("fix 3: a stored anchor is never overwritten; a reading of another anchor is stale and writes nothing", async () => {
    await upsertDiscovered(env.DB, found({ provider: "microsoft", accessRole: "write", principalAnchor: "t:a" }), T0);
    expect(await upsertDiscovered(env.DB, found({ provider: "microsoft", accessRole: "write_private", principalAnchor: "t:b" }), T1))
      .toBe("stale");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ principal_anchor: "t:a", access_role: "write", verified_at: T0.toISOString() });
    expect(await refreshExisting(env.DB, found({ provider: "microsoft", accessRole: "write_private", principalAnchor: "t:b" }), T1))
      .toBeNull();
    // The same anchor, or none given, still refreshes; a NULL stored anchor is filled.
    expect(await upsertDiscovered(env.DB, found({ provider: "microsoft", accessRole: "write_private", principalAnchor: "t:a" }), T1))
      .toBe("refreshed");
    expect(await upsertDiscovered(env.DB, found({ provider: "microsoft", accessRole: "write" }), T2)).toBe("refreshed");
    await env.DB.prepare("UPDATE delegations SET principal_anchor = NULL").run();
    await upsertDiscovered(env.DB, found({ provider: "microsoft", accessRole: "write", principalAnchor: "t:c" }), T3);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ principal_anchor: "t:c" });
  });

  it("refreshes an active row: new role and verified_at, created_at and mail_route kept", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setMailRoute(env.DB, P, D, "principal");
    expect(await upsertDiscovered(env.DB, found({ accessRole: "owner" }), T1)).toBe("refreshed");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "active", access_role: "owner", verified_at: T1.toISOString(),
      created_at: T0.toISOString(), mail_route: "principal", lost_at: null,
    });
  });

  it("reactivates an access_lost row and clears lost_at", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    expect(await setStatus(env.DB, P, D, "active", "access_lost", T1)).toBe(true);
    expect(await upsertDiscovered(env.DB, found(), T2)).toBe("reactivated");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "active", verified_at: T2.toISOString(), lost_at: null, created_at: T0.toISOString(),
    });
  });

  it("does not reactivate a row lost after the observation (observedAt <= lost_at): a stale listing can't undo a later 403", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    // The listing that observed access ran at T0..T1; an operational 403 flips the row at T2;
    // the stale listing's upsert lands after that, at T3, still carrying observedAt T1.
    expect(await setStatus(env.DB, P, D, "active", "access_lost", T2)).toBe(true);
    expect(await upsertDiscovered(env.DB, found(), T3, T1)).toBe("stale");
    expect(await upsertDiscovered(env.DB, found(), T3, T2.toISOString())).toBe("stale"); // equal: still not newer
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "access_lost", lost_at: T2.toISOString(), verified_at: T0.toISOString(),
    });
    // An observation made after the loss does reactivate.
    expect(await upsertDiscovered(env.DB, found(), T3, T3.toISOString())).toBe("reactivated");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "active", lost_at: null, verified_at: T3.toISOString(),
    });
  });

  it("observedAt defaults to now, and the batched statement form honours it too", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T2);
    expect(upsertDiscoveredOutcome(await env.DB.batch(upsertDiscoveredStatements(env.DB, found(), T3, T1)))).toBe("stale");
    expect(await upsertDiscovered(env.DB, found(), T3)).toBe("reactivated"); // observedAt = now = T3 > T2
  });

  it("refuses an unparseable observedAt rather than comparing garbage", async () => {
    await expect(upsertDiscovered(env.DB, found(), T0, "not-a-date")).rejects.toThrow();
  });

  it("records the Microsoft principal anchor and keeps it when a later verify carries none", async () => {
    const ms = found({ provider: "microsoft", calendarTarget: "exec@contoso.com", accessRole: "write", principalAnchor: "tid-1:oid-1" });
    await upsertDiscovered(env.DB, ms, T0);
    await upsertDiscovered(env.DB, { ...ms, principalAnchor: undefined }, T1);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      provider: "microsoft", calendar_target: "exec@contoso.com", access_role: "write", principal_anchor: "tid-1:oid-1",
    });
  });

  it("refuses an empty subject and a self-delegation", async () => {
    await expect(upsertDiscovered(env.DB, found({ owner: "" }), T0)).rejects.toThrow("owner_scope_missing");
    await expect(upsertDiscovered(env.DB, found({ delegate: "" }), T0)).rejects.toThrow("owner_scope_missing");
    await expect(upsertDiscovered(env.DB, found({ delegate: P }), T0)).rejects.toThrow("delegation_self");
  });

  it("exposes its statements so a bootstrap can run them in one batch with other writes", async () => {
    const stmts = upsertDiscoveredStatements(env.DB, found(), T0);
    const results = await env.DB.batch([
      ...stmts,
      env.DB.prepare("INSERT INTO users (subject, role, is_active, created_at) VALUES (?, 'member', 1, ?)").bind(P, T0.toISOString()),
    ]);
    expect(upsertDiscoveredOutcome(results.slice(0, stmts.length))).toBe("created");
    const again = await env.DB.batch(upsertDiscoveredStatements(env.DB, found(), T1));
    expect(upsertDiscoveredOutcome(again)).toBe("refreshed");
  });
});

describe("refreshExisting (update only, decision 31)", () => {
  it("never creates a row: a pair with no row stays absent and the answer is null", async () => {
    expect(await refreshExisting(env.DB, found(), T0)).toBeNull();
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("refreshes an active row's role and verified_at, keeping created_at and mail_route", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setMailRoute(env.DB, P, D, "delegate");
    expect(await refreshExisting(env.DB, found({ accessRole: "owner" }), T1)).toBe("refreshed");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "active", access_role: "owner", verified_at: T1.toISOString(), created_at: T0.toISOString(), mail_route: "delegate",
    });
  });

  it("writes only while the row still names the calendar it read: a row moved to another address meanwhile is left alone", async () => {
    await upsertDiscovered(env.DB, found({ calendarTarget: "a@org" }), T0);
    // A concurrent act-as moves the row onto X between the listing's read and its write.
    await upsertDiscovered(env.DB, found({ calendarTarget: "x@org" }), T1);
    expect(await refreshExisting(env.DB, found({ calendarTarget: "a@org", accessRole: "owner" }), T2)).toBeNull();
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ calendar_target: "x@org", access_role: "writer", verified_at: T1.toISOString() });
    await setStatus(env.DB, P, D, "active", "access_lost", T2);
    expect(await refreshExisting(env.DB, found({ calendarTarget: "a@org" }), T3)).toBeNull();
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost", calendar_target: "x@org" });
  });

  it("reactivates an access_lost row lost before the observation, and not one lost at or after it", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T2);
    expect(await refreshExisting(env.DB, found(), T3, T1)).toBeNull();
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "access_lost", lost_at: T2.toISOString() });
    expect(await refreshExisting(env.DB, found(), T3)).toBe("reactivated");
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", lost_at: null, verified_at: T3.toISOString() });
  });
});

describe("reads", () => {
  it("getDelegation is null for an unknown pair", async () => {
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("listForDelegate returns the delegate's rows by owner, optionally one status", async () => {
    await upsertDiscovered(env.DB, found({ owner: P2, calendarTarget: P2 }), T0);
    await upsertDiscovered(env.DB, found(), T0);
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T0);
    await setStatus(env.DB, P2, D, "active", "access_lost", T1);
    expect((await listForDelegate(env.DB, D)).map((r) => r.owner_subject)).toEqual([P2, P]); // byte order: "exec2@" < "exec@"
    expect((await listForDelegate(env.DB, D, "active")).map((r) => r.owner_subject)).toEqual([P]);
    expect((await listForDelegate(env.DB, D, "access_lost")).map((r) => r.owner_subject)).toEqual([P2]);
  });

  it("listForPrincipal returns the principal's rows oldest delegation first, optionally one status", async () => {
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T0);
    await upsertDiscovered(env.DB, found({ delegate: D }), T1);
    await upsertDiscovered(env.DB, found({ owner: P2, calendarTarget: P2 }), T2);
    expect((await listForPrincipal(env.DB, P)).map((r) => r.delegate_subject)).toEqual([D2, D]);
    await setStatus(env.DB, P, D2, "active", "access_lost", T2);
    expect((await listForPrincipal(env.DB, P, "active")).map((r) => r.delegate_subject)).toEqual([D]);
  });

  it("listForPrincipal order is stable across refreshes (re-verifying never swaps the delegates: no flapping)", async () => {
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T0);
    await upsertDiscovered(env.DB, found({ delegate: D }), T1);
    const order = async () => (await listForPrincipal(env.DB, P, "active")).map((r) => r.delegate_subject);
    expect(await order()).toEqual([D2, D]);
    await upsertDiscovered(env.DB, found({ delegate: D }), T2); // D now the most recently verified
    expect(await order()).toEqual([D2, D]);
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T3);
    expect(await order()).toEqual([D2, D]);
  });

  it("listForPrincipal breaks a created_at tie by delegate subject", async () => {
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T0);
    await upsertDiscovered(env.DB, found({ delegate: D }), T0);
    await upsertDiscovered(env.DB, found({ delegate: D }), T1); // refreshed: newer verified_at, same created_at
    expect((await listForPrincipal(env.DB, P)).map((r) => r.delegate_subject)).toEqual([D2, D]); // byte order: "assistant2@" < "assistant@"
  });

  it("reads fail closed on an empty subject", async () => {
    await expect(getDelegation(env.DB, "", D)).rejects.toThrow("owner_scope_missing");
    await expect(listForDelegate(env.DB, "")).rejects.toThrow("owner_scope_missing");
    await expect(listForPrincipal(env.DB, "")).rejects.toThrow("owner_scope_missing");
  });
});

// Phase 2 of the decoupling plan: the principal's sign-in re-settles a
// Microsoft row's role (delegations/access-role.ts refreshPrincipalAccessRoles)
// with a CAS, so a concurrent listing or re-verify that wrote first wins.
describe("setAccessRole (CAS on the active row's current role)", () => {
  const ms = () => found({ provider: "microsoft", accessRole: "write", principalAnchor: "t:p" });

  it("active and still `from`: writes `to` and nothing else", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    const before = await getDelegation(env.DB, P, D);
    expect(await setAccessRole(env.DB, P, D, "write", "write_private")).toBe(true);
    expect(await getDelegation(env.DB, P, D)).toEqual({ ...before, access_role: "write_private" });
    expect(await setAccessRole(env.DB, P, D, "write_private", "write")).toBe(true);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });

  it("a stored role other than `from`: false, nothing written", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    expect(await setAccessRole(env.DB, P, D, "write_private", "write")).toBe(false);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });

  it("an access_lost row: false, nothing written", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T1);
    expect(await setAccessRole(env.DB, P, D, "write", "write_private")).toBe(false);
    expect((await getDelegation(env.DB, P, D))?.access_role).toBe("write");
  });

  it("no row: false; an empty subject fails closed", async () => {
    expect(await setAccessRole(env.DB, P, D, "write", "write_private")).toBe(false);
    await expect(setAccessRole(env.DB, "", D, "write", "write_private")).rejects.toThrow();
  });
});

describe("setStatus (CAS on the expected status)", () => {
  it("active -> access_lost stamps lost_at and keeps verified_at", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    expect(await setStatus(env.DB, P, D, "active", "access_lost", T1)).toBe(true);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "access_lost", lost_at: T1.toISOString(), verified_at: T0.toISOString(),
    });
  });

  it("access_lost -> active stamps verified_at and clears lost_at", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T1);
    expect(await setStatus(env.DB, P, D, "access_lost", "active", T2)).toBe(true);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({
      status: "active", lost_at: null, verified_at: T2.toISOString(),
    });
  });

  it("refuses when the stored status is not the expected one, writing nothing", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    expect(await setStatus(env.DB, P, D, "access_lost", "active", T1)).toBe(false);
    expect(await getDelegation(env.DB, P, D)).toMatchObject({ status: "active", verified_at: T0.toISOString() });
  });

  it("access_lost -> access_lost keeps the first lost_at", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T1);
    expect(await setStatus(env.DB, P, D, "access_lost", "access_lost", T2)).toBe(true);
    expect((await getDelegation(env.DB, P, D))?.lost_at).toBe(T1.toISOString());
  });

  it("active -> active re-stamps verified_at", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    expect(await setStatus(env.DB, P, D, "active", "active", T1)).toBe(true);
    expect((await getDelegation(env.DB, P, D))?.verified_at).toBe(T1.toISOString());
  });

  it("is false for a missing row", async () => {
    expect(await setStatus(env.DB, P, D, "active", "access_lost", T1)).toBe(false);
  });
});

describe("setMailRoute", () => {
  it("sets and clears the route of one pair only", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await upsertDiscovered(env.DB, found({ delegate: D2 }), T0);
    expect(await setMailRoute(env.DB, P, D, "delegate")).toBe(true);
    expect((await getDelegation(env.DB, P, D))?.mail_route).toBe("delegate");
    expect((await getDelegation(env.DB, P, D2))?.mail_route).toBeNull();
    expect(await setMailRoute(env.DB, P, D, null)).toBe(true);
    expect((await getDelegation(env.DB, P, D))?.mail_route).toBeNull();
  });

  it("is false for a missing row", async () => {
    expect(await setMailRoute(env.DB, P, D, "principal")).toBe(false);
  });
});

describe("deleteAllForSubject", () => {
  it("deletes rows where the subject is the principal or the delegate, and nobody else's", async () => {
    await upsertDiscovered(env.DB, found({ owner: P, delegate: D }), T0);
    await upsertDiscovered(env.DB, found({ owner: D, delegate: D2, calendarTarget: D }), T0);
    await upsertDiscovered(env.DB, found({ owner: P2, delegate: D2, calendarTarget: P2 }), T0);
    expect(await deleteAllForSubject(env.DB, D)).toBe(2);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
    expect(await getDelegation(env.DB, D, D2)).toBeNull();
    expect(await getDelegation(env.DB, P2, D2)).not.toBeNull();
  });

  it("has a statement form for a caller's CAS batch", async () => {
    await upsertDiscovered(env.DB, found(), T0);
    await env.DB.batch([deleteAllForSubjectStmt(env.DB, P)]);
    expect(await getDelegation(env.DB, P, D)).toBeNull();
  });

  it("fails closed on an empty subject", async () => {
    await expect(deleteAllForSubject(env.DB, "")).rejects.toThrow("owner_scope_missing");
  });
});

describe("findOwnerByPrincipalAnchor", () => {
  const ms = (over: Partial<DiscoveredDelegation> = {}) =>
    found({ provider: "microsoft", accessRole: "write", principalAnchor: "tid-1:oid-1", ...over });

  it("finds the principal a Microsoft anchor names, whatever the row's status", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    await upsertDiscovered(env.DB, ms({ delegate: D2 }), T0);
    await setStatus(env.DB, P, D, "active", "access_lost", T1);
    await setStatus(env.DB, P, D2, "active", "access_lost", T1);
    expect(await findOwnerByPrincipalAnchor(env.DB, "tid-1:oid-1")).toBe(P);
  });

  it("is null for an unknown anchor or an empty one", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    expect(await findOwnerByPrincipalAnchor(env.DB, "tid-1:oid-2")).toBeNull();
    expect(await findOwnerByPrincipalAnchor(env.DB, "")).toBeNull();
  });

  it("ignores Google rows, even ones carrying the same anchor text", async () => {
    await upsertDiscovered(env.DB, found({ principalAnchor: "tid-1:oid-1" }), T0); // provider google
    expect(await findOwnerByPrincipalAnchor(env.DB, "tid-1:oid-1")).toBeNull();
    // A Google row doesn't count toward the two-principal ambiguity either.
    await upsertDiscovered(env.DB, ms({ owner: P2, calendarTarget: P2 }), T0);
    expect(await findOwnerByPrincipalAnchor(env.DB, "tid-1:oid-1")).toBe(P2);
  });

  it("is null (fails closed to the email rule) when two principals carry the same anchor", async () => {
    await upsertDiscovered(env.DB, ms(), T0);
    await upsertDiscovered(env.DB, ms({ owner: P2, calendarTarget: P2 }), T0);
    expect(await findOwnerByPrincipalAnchor(env.DB, "tid-1:oid-1")).toBeNull();
  });
});

describe("listNoRoutePrincipals", () => {
  // Card T8 carry-forward 6: only principals delegation created and who
  // never signed in (no identity_tokens row at all) and that no active
  // delegation reaches: every assistant lost access, or the last one was
  // offboarded (no row left, but the act_as_discovered audit remains). An
  // account an admin rebind wiped is awaiting its owner's next sign-in, not
  // an orphan, and an active user who never had a delegation is not this
  // feature's concern.
  it("lists never-signed-in delegated principals no active delegation reaches", async () => {
    await env.DB.prepare("DELETE FROM audit_log").run();
    for (const s of ["routed@org", "lost@org", "orphan@org", "signedin@org", "wiped@org", "gone@org", "plain@org", "signedin-lost@org"]) {
      await upsertUser(env.DB, s);
    }
    await upsertDiscovered(env.DB, found({ owner: "routed@org", calendarTarget: "routed@org" }), T0);
    // Every assistant lost access.
    await upsertDiscovered(env.DB, found({ owner: "lost@org", calendarTarget: "lost@org" }), T0);
    await setStatus(env.DB, "lost@org", D, "active", "access_lost", T1);
    // "orphan@org": its only delegate was offboarded, so no row is left; its
    // discovery audit is.
    await env.DB.prepare(
      "INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at) VALUES ('a1', 'orphan@org', ?, 'act_as_discovered', 'delegations', 'api', ?)",
    ).bind(D, T0.toISOString()).run();
    await seedGrant("signedin@org");
    // A rebind wiped the credential: awaiting sign-in, not an orphan.
    await seedGrant("wiped@org", "");
    await upsertDiscovered(env.DB, found({ owner: "wiped@org", calendarTarget: "wiped@org" }), T0);
    await setStatus(env.DB, "wiped@org", D, "active", "access_lost", T1);
    await upsertDiscovered(env.DB, found({ owner: "gone@org", calendarTarget: "gone@org" }), T0);
    await setStatus(env.DB, "gone@org", D, "active", "access_lost", T1);
    await deactivateUser(env.DB, "gone@org");
    // "plain@org": active, no credential, never delegated.
    await seedGrant("signedin-lost@org");
    await upsertDiscovered(env.DB, found({ owner: "signedin-lost@org", calendarTarget: "signedin-lost@org" }), T0);
    await setStatus(env.DB, "signedin-lost@org", D, "active", "access_lost", T1);

    expect(await listNoRoutePrincipals(env.DB)).toEqual(["lost@org", "orphan@org"]);
  });
});

