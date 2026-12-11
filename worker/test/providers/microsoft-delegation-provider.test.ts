// The Microsoft delegation provider (plan
// internal design notes P1-T1; the verify
// and list cases moved verbatim from test/delegations/verify-access.test.ts).
// Card T12: GET /users/{p} for the principal's directory anchor (decision
// 19), then GET /users/{id}/calendar -> canEdit (write); the listing is
// GET /me/calendars. Plus the account's own identity (GET /me/calendar
// owner.address), the send-as probe (a real self-addressed sendMail as the
// target, not saved to Sent Items) and, phase 2 of the decoupling plan, the
// principal-side private-access read (GET /me/calendar/calendarPermissions
// with the PRINCIPAL's own token).
import { describe, it, expect } from "vitest";
import { MicrosoftDelegationProvider } from "../../src/providers/microsoft-delegation-provider";
import { DelegationScopeMissingError, DelegationVerifyError } from "../../src/providers/delegation-provider";
import { IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { fakeFetch, json, tokens, type Call } from "./delegation-fakes";

const GRAPH = "https://graph.microsoft.com/v1.0";
const TID = "tid-1";
const D_ANCHOR = `${TID}:oid-delegate`;
const B_USER = { id: "oid-b", mail: "Bob@Org.test", userPrincipalName: "bob.smith@org.test" };
const B_CAL = (extra: Record<string, unknown> = {}) =>
  ({ canEdit: true, canViewPrivateItems: false, owner: { name: "Bob", address: "Bob@Org.test" }, ...extra });

/** Graph fake: answers GET /users/{x} (directory), GET /users?$filter
 *  (fallback), GET /users/{id}/calendar and GET /me/calendars. */
function graph(opts: {
  user?: Response | ((c: Call) => Response);
  filter?: Response;
  calendar?: Response;
  calendars?: (c: Call) => Response;
} = {}) {
  return fakeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/calendar")) return opts.calendar ?? json(200, B_CAL());
    if (u.pathname === "/v1.0/me/calendars") return opts.calendars?.(c) ?? json(200, { value: [] });
    if (u.pathname === "/v1.0/users") return opts.filter ?? json(200, { value: [] });
    const user = opts.user ?? json(200, B_USER);
    return typeof user === "function" ? user(c) : user;
  });
}

function msVerifier(f: { fn: typeof fetch }, extra: { delegateAnchor?: string | null; t?: ReturnType<typeof tokens> } = {}) {
  return new MicrosoftDelegationProvider({
    getAccessToken: (extra.t ?? tokens()).getAccessToken,
    delegateAnchor: async () => (extra.delegateAnchor === undefined ? D_ANCHOR : extra.delegateAnchor),
    fetch: f.fn,
  });
}

describe("MicrosoftDelegationProvider.verify (card T12)", () => {
  it("canEdit: the principal's directory anchor (decision 19) and calendar, read with the delegate's token", async () => {
    const f = graph();
    const out = await msVerifier(f).verify("bob@org.test", { insert: true });
    expect(out).toEqual({
      kind: "writable", accessRole: "write", calendarTarget: "bob@org.test", timeZone: null,
      principal: {
        anchor: `${TID}:oid-b`, mail: "bob@org.test",
        addresses: ["bob@org.test", "bob.smith@org.test"], predictedSubject: "bob@org.test",
      },
    });
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    const dir = new URL(f.calls[0]!.url);
    expect(dir.pathname).toBe("/v1.0/users/bob%40org.test");
    expect(dir.searchParams.get("$select")).toBe("id,mail,userPrincipalName");
    // The calendar is read on the object the anchor names, never re-resolved by address.
    expect(new URL(f.calls[1]!.url).pathname).toBe("/v1.0/users/oid-b/calendar");
    expect(f.calls.every((c) => c.auth === "Bearer tok")).toBe(true);
  });

  // Phase 2 (decision 37): canViewPrivateItems does not track the role a
  // principal gives, so the delegate's reading says only "write"; the
  // private half comes from the principal's own permissions read.
  it("canEdit with canViewPrivateItems true is still write, and the field is no longer selected", async () => {
    const f = graph({ calendar: json(200, B_CAL({ canViewPrivateItems: true })) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toMatchObject({ kind: "writable", accessRole: "write" });
    expect(new URL(f.calls[1]!.url).searchParams.get("$select")).toBe("canEdit,owner");
  });

  it("canEdit false -> not writable", async () => {
    const f = graph({ calendar: json(200, B_CAL({ canEdit: false })) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_writable", accessRole: "read" });
  });

  for (const status of [403, 404]) {
    it(`calendar ${status} -> not found`, async () => {
      const f = graph({ calendar: json(status, { error: { code: status === 403 ? "ErrorAccessDenied" : "ErrorItemNotFound" } }) });
      expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_found" });
    });
    it(`directory ${status} (and no mail match) -> not found, no calendar read`, async () => {
      const f = graph({ user: json(status, { error: { code: "Request_ResourceNotFound" } }) });
      expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_found" });
      expect(f.calls.some((c) => new URL(c.url).pathname.endsWith("/calendar"))).toBe(false);
    });
  }

  it("an address that is the mailbox but not the UPN resolves through a mail filter", async () => {
    const f = graph({ user: json(404, { error: { code: "Request_ResourceNotFound" } }), filter: json(200, { value: [B_USER] }) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toMatchObject({
      kind: "writable", principal: { anchor: `${TID}:oid-b` },
    });
    const q = new URL(f.calls[1]!.url);
    expect(q.pathname).toBe("/v1.0/users");
    expect(q.searchParams.get("$filter")).toBe("mail eq 'bob@org.test'");
  });

  it("a mail filter with two matches is not found (never guessed)", async () => {
    const f = graph({ user: json(404, {}), filter: json(200, { value: [B_USER, { ...B_USER, id: "oid-c" }] }) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_found" });
  });

  it("a quote in the address is escaped in the filter", async () => {
    const f = graph({ user: json(404, {}) });
    await msVerifier(f).verify("o'brien@org.test", { insert: false });
    expect(new URL(f.calls[1]!.url).searchParams.get("$filter")).toBe("mail eq 'o''brien@org.test'");
  });

  it("a guest (#EXT# UPN) is never a principal: not found, no calendar read", async () => {
    const f = graph({ user: json(200, { ...B_USER, userPrincipalName: "bob_org.test#EXT#@tenant.onmicrosoft.com" }) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_found" });
    expect(f.calls).toHaveLength(1);
  });

  it("the delegate's own directory object is never a principal: not found", async () => {
    const f = graph({ user: json(200, { ...B_USER, id: "oid-delegate" }) });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toEqual({ kind: "not_found" });
  });

  it("expectAnchor: an address now held by another directory object is not found (a re-verify of a row)", async () => {
    const f = graph();
    expect(await msVerifier(f).verify("bob@org.test", { insert: false, expectAnchor: `${TID}:oid-someone-else` }))
      .toEqual({ kind: "not_found" });
    expect(await msVerifier(graph()).verify("bob@org.test", { insert: false, expectAnchor: `${TID}:oid-b` }))
      .toMatchObject({ kind: "writable" });
  });

  it("no mail: the predicted subject is the UPN; the calendar owner's address joins the aliases", async () => {
    const f = graph({
      user: json(200, { id: "oid-b", mail: null, userPrincipalName: "Bob.Smith@org.test" }),
      calendar: json(200, B_CAL({ owner: { address: "bob.smith@org.test" } })),
    });
    expect(await msVerifier(f).verify("bob.smith@org.test", { insert: false })).toMatchObject({
      calendarTarget: "bob.smith@org.test",
      principal: { mail: null, predictedSubject: "bob.smith@org.test", addresses: ["bob.smith@org.test"] },
    });
  });

  it("fix 1: a mail on another domain than the UPN is never the predicted subject: the UPN is", async () => {
    const f = graph({
      user: json(200, { id: "oid-q", mail: "Bob@Org.test", userPrincipalName: "q@tenant2.onmicrosoft.com" }),
      calendar: json(200, B_CAL({ owner: { address: "bob@org.test" } })),
    });
    expect(await msVerifier(f).verify("bob@org.test", { insert: false })).toMatchObject({
      principal: { mail: "bob@org.test", predictedSubject: "q@tenant2.onmicrosoft.com" },
    });
    // Same domain, any case: mail.
    const g = graph({ user: json(200, { id: "oid-b", mail: "bob@ORG.test", userPrincipalName: "bob.smith@org.TEST" }) });
    expect(await msVerifier(g).verify("bob@org.test", { insert: false })).toMatchObject({ principal: { predictedSubject: "bob@org.test" } });
  });

  it("fix 5: a 403 Authorization_RequestDenied on the directory read is a missing scope (re-consent), with no mail-filter fallback", async () => {
    const f = graph({ user: json(403, { error: { code: "Authorization_RequestDenied" } }) });
    await expect(msVerifier(f).verify("bob@org.test", { insert: false })).rejects.toBeInstanceOf(DelegationScopeMissingError);
    expect(f.calls).toHaveLength(1);
  });

  it("fix 5: the same on the mail-filter read", async () => {
    const f = graph({ user: json(404, {}), filter: json(403, { error: { code: "Authorization_RequestDenied" } }) });
    await expect(msVerifier(f).verify("bob@org.test", { insert: false })).rejects.toBeInstanceOf(DelegationScopeMissingError);
  });

  it("a delegate with no stored anchor cannot anchor a principal: DelegationVerifyError, no provider call", async () => {
    const f = graph();
    await expect(msVerifier(f, { delegateAnchor: null }).verify("bob@org.test", { insert: false }))
      .rejects.toBeInstanceOf(DelegationVerifyError);
    expect(f.calls).toHaveLength(0);
  });

  it("429 and 5xx are transient: DelegationVerifyError", async () => {
    for (const r of [json(429, {}), json(503, {})]) {
      await expect(msVerifier(graph({ user: r })).verify("bob@org.test", { insert: false })).rejects.toBeInstanceOf(DelegationVerifyError);
    }
    await expect(msVerifier(graph({ calendar: json(500, {}) })).verify("bob@org.test", { insert: false }))
      .rejects.toBeInstanceOf(DelegationVerifyError);
  });

  it("a 401 retries once with a force-refreshed token", async () => {
    const f = graph({ user: (c) => (c.auth === "Bearer tok" ? json(401, {}) : json(200, B_USER)) });
    const t = tokens();
    expect(await msVerifier(f, { t }).verify("bob@org.test", { insert: false })).toMatchObject({ kind: "writable" });
    expect(f.calls.slice(0, 2).map((c) => c.auth)).toEqual(["Bearer tok", "Bearer fresh-token"]);
  });
});

describe("MicrosoftDelegationProvider.list (card T12)", () => {
  it("GET /me/calendars: owner.address and canEdit per entry, follows nextLink", async () => {
    const next = `${GRAPH}/me/calendars?$skiptoken=p2`;
    const f = graph({
      calendars: (c) => (c.url === next
        ? json(200, { value: [{ name: "Carol", canEdit: false, owner: { address: "carol@org.test" } }] })
        : json(200, {
          value: [
            { name: "Calendar", canEdit: true, canViewPrivateItems: true, isDefaultCalendar: true, owner: { address: "asst@org.test" } },
            { name: "Bob", canEdit: true, canViewPrivateItems: false, owner: { name: "Bob", address: "Bob@Org.test" } },
            { name: "No owner", canEdit: true },
          ],
          "@odata.nextLink": next,
        })),
    });
    expect(await msVerifier(f).list()).toEqual([
      { calendarTarget: "asst@org.test", accessRole: "write", primary: true },
      { calendarTarget: "bob@org.test", accessRole: "write", primary: false },
      { calendarTarget: "carol@org.test", accessRole: "read", primary: false },
    ]);
    const first = new URL(f.calls[0]!.url);
    expect(first.pathname).toBe("/v1.0/me/calendars");
    expect(first.searchParams.get("$select")).toBe("name,canEdit,owner,isDefaultCalendar");
    // The live check of Bob's writable shared entry runs before page 2.
    expect(f.calls.map((c) => c.url)).toContain(next);
    expect(f.calls.filter((c) => new URL(c.url).pathname.endsWith("/calendar")).map((c) => new URL(c.url).pathname))
      .toEqual(["/v1.0/users/bob%40org.test/calendar"]);
  });

  // A delegate's /me/calendars entry for a shared calendar is a saved link
  // in their own mailbox: its canEdit survives the owner removing the
  // permission (live on the Microsoft smoke env, 2026-11-05: canEdit true in
  // the list while GET /users/{owner}/calendar, reads and writes were all
  // 403 ErrorAccessDenied), so an unshare was never noticed. A writable
  // shared entry is confirmed with a live read of the owner's calendar.
  const SHARED = { value: [
    { name: "Calendar", canEdit: true, isDefaultCalendar: true, owner: { address: "asst@org.test" } },
    { name: "Bob", canEdit: true, owner: { name: "Bob", address: "Bob@Org.test" } },
  ] };

  it("a shared entry whose owner's calendar now refuses the delegate is left out (stale saved link)", async () => {
    const f = graph({ calendars: () => json(200, SHARED), calendar: json(403, { error: { code: "ErrorAccessDenied" } }) });
    expect(await msVerifier(f).list()).toEqual([{ calendarTarget: "asst@org.test", accessRole: "write", primary: true }]);
    const live = f.calls.filter((c) => new URL(c.url).pathname.endsWith("/calendar"));
    expect(live.map((c) => new URL(c.url).pathname)).toEqual(["/v1.0/users/bob%40org.test/calendar"]);
  });

  it("a shared entry whose live read says canEdit false lists as read", async () => {
    const f = graph({ calendars: () => json(200, SHARED), calendar: json(200, B_CAL({ canEdit: false })) });
    expect(await msVerifier(f).list()).toContainEqual({ calendarTarget: "bob@org.test", accessRole: "read", primary: false });
  });

  it("a live read that says nothing about access (429) fails the list", async () => {
    const f = graph({ calendars: () => json(200, SHARED), calendar: json(429, {}) });
    await expect(msVerifier(f).list()).rejects.toBeInstanceOf(DelegationVerifyError);
  });

  it("a failed list is DelegationVerifyError", async () => {
    await expect(msVerifier(graph({ calendars: () => json(500, {}) })).list()).rejects.toBeInstanceOf(DelegationVerifyError);
  });
});

describe("MicrosoftDelegationProvider.readOwnIdentity", () => {
  it("one token, then GET /me/calendar?$select=owner: owner.address -> { email, providerSubject: null }", async () => {
    const t = tokens();
    const f = fakeFetch(() => json(200, { owner: { name: "Bob", address: "Bob@Org.test" } }));
    const out = await msVerifier(f, { t }).readOwnIdentity();
    expect(out).toEqual({ email: "Bob@Org.test", providerSubject: null });
    expect(f.calls.map((c) => [c.method, c.url, c.auth])).toEqual([["GET", `${GRAPH}/me/calendar?$select=owner`, "Bearer tok"]]);
    expect(t.seen).toEqual([undefined]);
  });

  it("no owner address -> null", async () => {
    expect(await msVerifier(fakeFetch(() => json(200, { owner: { name: "Bob" } }))).readOwnIdentity()).toBeNull();
    expect(await msVerifier(fakeFetch(() => json(200, {}))).readOwnIdentity()).toBeNull();
  });

  for (const status of [403, 404]) {
    it(`${status} -> null (cannot confirm)`, async () => {
      expect(await msVerifier(fakeFetch(() => json(status, {}))).readOwnIdentity()).toBeNull();
    });
  }

  it("500 -> DelegationVerifyError(500); a 401 is not retried (DelegationVerifyError(401))", async () => {
    const e500 = await msVerifier(fakeFetch(() => json(500, {}))).readOwnIdentity().catch((e: unknown) => e);
    expect(e500).toBeInstanceOf(DelegationVerifyError);
    expect((e500 as DelegationVerifyError).status).toBe(500);
    const t = tokens();
    const f = fakeFetch(() => json(401, {}));
    const e401 = await msVerifier(f, { t }).readOwnIdentity().catch((e: unknown) => e);
    expect((e401 as DelegationVerifyError).status).toBe(401);
    expect(f.calls).toHaveLength(1);
    expect(t.seen).toEqual([undefined]);
  });

  it("a network failure -> DelegationVerifyError('network')", async () => {
    const f = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const e = await msVerifier({ fn: f }).readOwnIdentity().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DelegationVerifyError);
    expect((e as DelegationVerifyError).status).toBe("network");
  });

  it("never reads the delegate anchor", async () => {
    let read = 0;
    const p = new MicrosoftDelegationProvider({
      getAccessToken: tokens().getAccessToken,
      delegateAnchor: async () => { read++; return D_ANCHOR; },
      fetch: fakeFetch(() => json(200, { owner: { address: "bob@org.test" } })).fn,
    });
    await p.readOwnIdentity();
    expect(read).toBe(0);
  });
});

describe("MicrosoftDelegationProvider.probeSendAs (a self-addressed sendMail as the target)", () => {
  const SEND = `${GRAPH}/me/sendMail`;
  const MAIL = { subject: "Optical mail check", text: "plain", html: "<p>plain</p>" };

  it("202 -> principal / send_as_ok; from = target, To = target, saveToSentItems false", async () => {
    const f = fakeFetch(() => new Response(null, { status: 202 }));
    let mailed = 0;
    const out = await msVerifier(f).probeSendAs("bob@org.test", async () => { mailed++; return MAIL; });
    expect(out).toEqual({ route: "principal", reason: "send_as_ok" });
    expect(mailed).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.method).toBe("POST");
    expect(f.calls[0]!.url).toBe(SEND);
    expect(f.calls[0]!.auth).toBe("Bearer tok");
    expect(f.calls[0]!.body).toMatchObject({
      message: {
        subject: MAIL.subject,
        from: { emailAddress: { address: "bob@org.test" } },
        toRecipients: [{ emailAddress: { address: "bob@org.test" } }],
      },
      saveToSentItems: false,
    });
  });

  it("403 ErrorSendAsDenied -> delegate / send_as_denied, with no re-send from the delegate's own mailbox", async () => {
    const f = fakeFetch(() => json(403, { error: { code: "ErrorSendAsDenied" } }));
    expect(await msVerifier(f).probeSendAs("bob@org.test", async () => MAIL)).toEqual({ route: "delegate", reason: "send_as_denied" });
    expect(f.calls).toHaveLength(1);
  });

  it("404 ErrorItemNotFound is a denial too", async () => {
    const f = fakeFetch(() => json(404, { error: { code: "ErrorItemNotFound" } }));
    expect(await msVerifier(f).probeSendAs("bob@org.test", async () => MAIL)).toEqual({ route: "delegate", reason: "send_as_denied" });
  });

  it("500 says nothing about the route: rethrown", async () => {
    const f = fakeFetch(() => json(500, { error: { code: "InternalServerError" } }));
    await expect(msVerifier(f).probeSendAs("bob@org.test", async () => MAIL)).rejects.toThrow(/Graph sendMail failed: 500/);
  });

  it("a mail() failure is rethrown before any send", async () => {
    const f = fakeFetch(() => new Response(null, { status: 202 }));
    const boom = new Error("owner_email_failed");
    await expect(msVerifier(f).probeSendAs("bob@org.test", async () => { throw boom; })).rejects.toBe(boom);
    expect(f.calls).toHaveLength(0);
  });
});

// Phase 2 (decision 37): the principal's own sharing, read with the
// PRINCIPAL's own token, is the only source of a Microsoft write_private.
describe("MicrosoftDelegationProvider.readDelegatePrivateAccess (GET /me/calendar/calendarPermissions)", () => {
  const PERMS = `${GRAPH}/me/calendar/calendarPermissions`;
  const entry = (address: string, role: string) =>
    ({ id: `perm-${address}`, emailAddress: { name: address, address }, role, isRemovable: true, isInsideOrganization: true });
  const perms = (value: unknown[], extra: Record<string, unknown> = {}) => json(200, { value, ...extra });
  const DELEGATE = ["asst@org.test", "asst.login@org.test"];

  it("the delegate listed with delegateWithPrivateEventAccess -> granted; one read with the account's own token", async () => {
    const f = fakeFetch(() => perms([
      entry("", "freeBusyRead"),
      entry("someone@org.test", "delegateWithPrivateEventAccess"),
      entry("asst@org.test", "delegateWithPrivateEventAccess"),
    ]));
    expect(await msVerifier(f).readDelegatePrivateAccess(DELEGATE)).toBe("granted");
    expect(f.calls.map((c) => [c.method, c.url, c.auth])).toEqual([["GET", PERMS, "Bearer tok"]]);
  });

  it("matches either delegate address, case-insensitively and trimmed, on both sides", async () => {
    const f = fakeFetch(() => perms([entry("  Asst.Login@ORG.test ", "delegateWithPrivateEventAccess")]));
    expect(await msVerifier(f).readDelegatePrivateAccess(["asst@org.test", " ASST.login@org.TEST"])).toBe("granted");
  });

  for (const role of ["delegateWithoutPrivateEventAccess", "write", "read", "limitedRead", "freeBusyRead", "custom", "none"]) {
    it(`the delegate listed with ${role} -> denied`, async () => {
      const f = fakeFetch(() => perms([entry("asst@org.test", role)]));
      expect(await msVerifier(f).readDelegatePrivateAccess(DELEGATE)).toBe("denied");
    });
  }

  it("the delegate not listed, an empty collection, or no value -> denied", async () => {
    const other = fakeFetch(() => perms([entry("someone@org.test", "delegateWithPrivateEventAccess")]));
    expect(await msVerifier(other).readDelegatePrivateAccess(DELEGATE)).toBe("denied");
    expect(await msVerifier(fakeFetch(() => perms([]))).readDelegatePrivateAccess(DELEGATE)).toBe("denied");
    expect(await msVerifier(fakeFetch(() => json(200, {}))).readDelegatePrivateAccess(DELEGATE)).toBe("denied");
  });

  it("an entry without an address never matches an empty delegate address", async () => {
    const f = fakeFetch(() => perms([{ id: "x", role: "delegateWithPrivateEventAccess" }, entry("", "delegateWithPrivateEventAccess")]));
    expect(await msVerifier(f).readDelegatePrivateAccess(["", "  "])).toBe("denied");
  });

  it("follows @odata.nextLink", async () => {
    const next = `${PERMS}?$skiptoken=p2`;
    const f = fakeFetch((c) => (c.url === next
      ? perms([entry("asst@org.test", "delegateWithPrivateEventAccess")])
      : perms([entry("someone@org.test", "write")], { "@odata.nextLink": next })));
    expect(await msVerifier(f).readDelegatePrivateAccess(DELEGATE)).toBe("granted");
    expect(f.calls.map((c) => c.url)).toEqual([PERMS, next]);
  });

  it("reads at most 10 pages, then answers denied (fail closed)", async () => {
    let n = 0;
    const f = fakeFetch(() => perms([entry("someone@org.test", "write")], { "@odata.nextLink": `${PERMS}?$skiptoken=${++n}` }));
    expect(await msVerifier(f).readDelegatePrivateAccess(DELEGATE)).toBe("denied");
    expect(f.calls).toHaveLength(10);
  });

  it("a 401 retries once with a force-refreshed token", async () => {
    const t = tokens();
    const f = fakeFetch((c) => (c.auth === "Bearer tok" ? json(401, {}) : perms([entry("asst@org.test", "delegateWithPrivateEventAccess")])));
    expect(await msVerifier(f, { t }).readDelegatePrivateAccess(DELEGATE)).toBe("granted");
    expect(f.calls.map((c) => c.auth)).toEqual(["Bearer tok", "Bearer fresh-token"]);
    expect(t.seen).toEqual([undefined, { forceRefresh: true }]);
  });

  for (const status of [401, 403, 404, 429, 500]) {
    it(`a ${status} (after the refresh retry for 401) -> DelegationVerifyError(${status})`, async () => {
      const e = await msVerifier(fakeFetch(() => json(status, { error: { code: "x" } }))).readDelegatePrivateAccess(DELEGATE)
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DelegationVerifyError);
      expect((e as DelegationVerifyError).status).toBe(status);
    });
  }

  it("a network failure -> DelegationVerifyError('network')", async () => {
    const f = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const e = await msVerifier({ fn: f }).readDelegatePrivateAccess(DELEGATE).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DelegationVerifyError);
    expect((e as DelegationVerifyError).status).toBe("network");
  });

  it("a missing credential (the token getter throws) propagates unchanged, with no call", async () => {
    const f = fakeFetch(() => perms([]));
    const p = new MicrosoftDelegationProvider({
      getAccessToken: async () => { throw new IdentityCredentialMissingError(); },
      delegateAnchor: async () => D_ANCHOR,
      fetch: f.fn,
    });
    await expect(p.readDelegatePrivateAccess(DELEGATE)).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(f.calls).toHaveLength(0);
  });

  it("never reads the delegate anchor", async () => {
    let read = 0;
    const p = new MicrosoftDelegationProvider({
      getAccessToken: tokens().getAccessToken,
      delegateAnchor: async () => { read++; return D_ANCHOR; },
      fetch: fakeFetch(() => perms([])).fn,
    });
    await p.readDelegatePrivateAccess(DELEGATE);
    expect(read).toBe(0);
  });
});
