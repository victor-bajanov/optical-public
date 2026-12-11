// The Google delegation provider (plan
// internal design notes P1-T1; moved from
// test/delegations/verify-access.test.ts with the code). Delegated access,
// verification (plan internal design notes §4.5,
// decisions 16 and 26): reading, with the DELEGATE's own token, whether they
// can write a principal's calendar. calendarList.insert (only for a targeted
// verify that asked for it) then calendarList.get -> accessRole; the listing
// is calendarList.list and never inserts. A calendar the targeted verify
// inserted is removed again when it turns out not writable (code-review #10).
// Plus the account's own identity (userinfo) and the send-as probe
// (settings.sendAs.list, never a sent message).
import { describe, it, expect } from "vitest";
import {
  GoogleDelegationProvider,
  type GoogleDelegationProviderOptions,
} from "../../src/providers/google-delegation-provider";
import { DelegationScopeMissingError, DelegationVerifyError } from "../../src/providers/delegation-provider";
import { fakeFetch, json, tokens, type Call } from "./delegation-fakes";

const BASE = "https://www.googleapis.com/calendar/v3/users/me/calendarList";

const unusedIdentity: GoogleDelegationProviderOptions["fetchIdentity"] = async () => {
  throw new Error("fetchIdentity unused");
};

function gp(opts: Omit<GoogleDelegationProviderOptions, "fetchIdentity"> & Partial<Pick<GoogleDelegationProviderOptions, "fetchIdentity">>) {
  return new GoogleDelegationProvider({ fetchIdentity: unusedIdentity, ...opts });
}

const ENTRY = (accessRole: string, extra: Record<string, unknown> = {}) =>
  ({ id: "exec@org.test", accessRole, timeZone: "Australia/Sydney", ...extra });

/** First GET answers 404 (not yet in the delegate's list), then `after`. */
function notListedThen(after: (c: Call) => Response) {
  return fakeFetch((c, n) => (n === 1 && c.method === "GET" ? json(404, { error: { code: 404 } }) : after(c)));
}

describe("GoogleDelegationProvider.verify", () => {
  it("insert: true on a calendar not yet in the delegate's list adds it, then reads its accessRole", async () => {
    const f = notListedThen(() => json(200, ENTRY("writer")));
    const t = tokens();
    const v = gp({ getAccessToken: t.getAccessToken, fetch: f.fn });
    const out = await v.verify("exec@org.test", { insert: true });
    expect(out).toEqual({ kind: "writable", accessRole: "writer", calendarTarget: "exec@org.test", timeZone: "Australia/Sydney" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
    expect(f.calls[1]!.url).toBe(BASE);
    expect(f.calls[1]!.body).toEqual({ id: "exec@org.test" });
    expect(f.calls[2]!.url.startsWith(`${BASE}/exec%40org.test`)).toBe(true);
    expect(f.calls.every((c) => c.auth === "Bearer tok")).toBe(true);
  });

  it("insert: true on a calendar already in the delegate's list reads it without inserting", async () => {
    const f = fakeFetch(() => json(200, ENTRY("writer")));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toMatchObject({ kind: "writable", accessRole: "writer" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("code-review #10: a calendar the verify inserted that turns out not writable is removed again", async () => {
    const f = notListedThen((c) => (c.method === "DELETE" ? new Response(null, { status: 204 }) : json(200, ENTRY("reader"))));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_writable", accessRole: "reader" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "POST", "GET", "DELETE"]);
    expect(f.calls[3]!.url).toBe(`${BASE}/exec%40org.test`);
  });

  it("code-review #10: a calendar already in the list before the verify is never removed, writable or not", async () => {
    const f = fakeFetch(() => json(200, ENTRY("reader")));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_writable", accessRole: "reader" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("code-review #10: the removal is best-effort (a failed DELETE still answers not_writable)", async () => {
    const f = notListedThen((c) => (c.method === "DELETE" ? json(500, {}) : json(200, ENTRY("freeBusyReader"))));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_writable", accessRole: "freeBusyReader" });
  });

  it("a writable calendar the verify inserted stays in the list (the delegate asked for it)", async () => {
    const f = notListedThen(() => json(200, ENTRY("owner")));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    await v.verify("exec@org.test", { insert: true });
    expect(f.calls.map((c) => c.method)).not.toContain("DELETE");
  });

  it("insert: false only reads (never adds a calendar the delegate removed)", async () => {
    const f = fakeFetch(() => json(200, ENTRY("owner")));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    const out = await v.verify("exec@org.test", { insert: false });
    expect(out).toMatchObject({ kind: "writable", accessRole: "owner" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("writerWithoutPrivateAccess is writable (decision 16)", async () => {
    const f = fakeFetch(() => json(200, ENTRY("writerWithoutPrivateAccess")));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: false })).toMatchObject({
      kind: "writable", accessRole: "writerWithoutPrivateAccess",
    });
  });

  for (const role of ["reader", "freeBusyReader"]) {
    it(`${role} is not writable`, async () => {
      const f = fakeFetch(() => json(200, ENTRY(role)));
      const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
      expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_writable", accessRole: role });
    });
  }

  it("the delegate's own primary calendar is never a writable principal: not found", async () => {
    const f = fakeFetch(() => json(200, ENTRY("owner", { primary: true })));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: false })).toEqual({ kind: "not_found" });
  });

  it("calendarList.get 404 is not found", async () => {
    const f = fakeFetch((c) => (c.method === "POST" ? json(200, ENTRY("writer")) : json(404, { error: { code: 404 } })));
    // (the first GET's 404 means "not in the list yet": insert, then read again)
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_found" });
  });

  it("a 404 on the insert (no access at all) is not found, without a second get", async () => {
    const f = fakeFetch(() => json(404, { error: { code: 404 } }));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_found" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
  });

  it("a 409 on the insert (already in the list) still reads the role", async () => {
    const f = notListedThen((c) => (c.method === "POST" ? json(409, { error: { code: 409 } }) : json(200, ENTRY("writer"))));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toMatchObject({ kind: "writable" });
  });

  it("a 409 on the insert (a race: someone else added it) never removes the entry when it turns out not writable", async () => {
    const f = notListedThen((c) => (c.method === "POST" ? json(409, { error: { code: 409 } }) : json(200, ENTRY("reader"))));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: true })).toEqual({ kind: "not_writable", accessRole: "reader" });
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("a 403 without access (not a scope or rate problem) is not found", async () => {
    const f = fakeFetch(() => json(403, { error: { code: 403, errors: [{ reason: "forbidden" }] } }));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: false })).toEqual({ kind: "not_found" });
  });

  it("a 403 for a missing calendar.calendarlist scope throws DelegationScopeMissingError (re-consent)", async () => {
    const f = fakeFetch(() =>
      json(403, {
        error: {
          code: 403, status: "PERMISSION_DENIED",
          errors: [{ reason: "insufficientPermissions" }],
          details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
        },
      }));
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    await expect(v.verify("exec@org.test", { insert: true })).rejects.toBeInstanceOf(DelegationScopeMissingError);
  });

  it("a rate-limit 403 and a 5xx are transient: DelegationVerifyError, never 'not found'", async () => {
    const rate = fakeFetch(() => json(403, { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } }));
    await expect(
      gp({ getAccessToken: tokens().getAccessToken, fetch: rate.fn }).verify("exec@org.test", { insert: false }),
    ).rejects.toBeInstanceOf(DelegationVerifyError);
    const down = fakeFetch(() => json(503, {}));
    await expect(
      gp({ getAccessToken: tokens().getAccessToken, fetch: down.fn }).verify("exec@org.test", { insert: false }),
    ).rejects.toBeInstanceOf(DelegationVerifyError);
  });

  it("a 401 retries once with a force-refreshed token", async () => {
    const f = fakeFetch((c) => (c.auth === "Bearer tok" ? json(401, {}) : json(200, ENTRY("writer"))));
    const t = tokens();
    const v = gp({ getAccessToken: t.getAccessToken, fetch: f.fn });
    expect(await v.verify("exec@org.test", { insert: false })).toMatchObject({ kind: "writable" });
    expect(f.calls.map((c) => c.auth)).toEqual(["Bearer tok", "Bearer fresh-token"]);
  });
});

describe("GoogleDelegationProvider.list", () => {
  it("reads writer-or-better entries, follows paging, and never inserts", async () => {
    const f = fakeFetch((c) => {
      const u = new URL(c.url);
      if (!u.searchParams.get("pageToken")) {
        return json(200, { items: [{ id: "me@org.test", accessRole: "owner", primary: true }, ENTRY("writer")], nextPageToken: "p2" });
      }
      return json(200, { items: [{ id: "other@org.test", accessRole: "owner", timeZone: "Europe/London" }] });
    });
    const v = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    const out = await v.list();
    expect(out).toEqual([
      { calendarTarget: "me@org.test", accessRole: "owner", primary: true },
      { calendarTarget: "exec@org.test", accessRole: "writer", primary: false },
      { calendarTarget: "other@org.test", accessRole: "owner", primary: false },
    ]);
    expect(f.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    const first = new URL(f.calls[0]!.url);
    expect(first.origin + first.pathname).toBe(BASE);
    expect(first.searchParams.get("minAccessRole")).toBe("writer");
    expect(first.searchParams.get("showHidden")).toBe("true");
    expect(new URL(f.calls[1]!.url).searchParams.get("pageToken")).toBe("p2");
  });

  it("a scope 403 on the list throws DelegationScopeMissingError; other failures DelegationVerifyError", async () => {
    const scope = fakeFetch(() =>
      json(403, { error: { code: 403, details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }));
    await expect(gp({ getAccessToken: tokens().getAccessToken, fetch: scope.fn }).list())
      .rejects.toBeInstanceOf(DelegationScopeMissingError);
    const down = fakeFetch(() => json(500, {}));
    await expect(gp({ getAccessToken: tokens().getAccessToken, fetch: down.fn }).list())
      .rejects.toBeInstanceOf(DelegationVerifyError);
  });
});

describe("GoogleDelegationProvider.readOwnIdentity", () => {
  it("hands one token to fetchIdentity (userinfo) and returns its answer, with no provider call of its own", async () => {
    const t = tokens();
    const f = fakeFetch(() => json(500, {}));
    const handed: string[] = [];
    const p = gp({
      getAccessToken: t.getAccessToken,
      fetch: f.fn,
      fetchIdentity: async (token) => {
        handed.push(token);
        return { email: "exec@org.test", providerSubject: "g-123" };
      },
    });
    expect(await p.readOwnIdentity()).toEqual({ email: "exec@org.test", providerSubject: "g-123" });
    expect(handed).toEqual(["tok"]);
    expect(t.seen).toEqual([undefined]);
    expect(f.calls).toHaveLength(0);
  });

  it("a token error propagates unchanged", async () => {
    const boom = new Error("token_failed");
    const p = gp({ getAccessToken: async () => { throw boom; }, fetchIdentity: unusedIdentity });
    await expect(p.readOwnIdentity()).rejects.toBe(boom);
  });
});

describe("GoogleDelegationProvider.probeSendAs (settings.sendAs.list)", () => {
  const SEND_AS = "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs";
  const never = async () => { throw new Error("mail() must never be called on Google"); };

  function sendAs(entries: Array<{ sendAsEmail: string; verificationStatus: string }>, status = 200) {
    return fakeFetch(() => json(status, { sendAs: entries }));
  }

  it("an accepted alias for the target -> principal / accepted; one read with the account's token, no mail", async () => {
    const f = sendAs([{ sendAsEmail: "asst@org.test", verificationStatus: "accepted" }, { sendAsEmail: "Exec@Org.test", verificationStatus: "accepted" }]);
    let mailed = 0;
    const p = gp({ getAccessToken: tokens().getAccessToken, fetch: f.fn });
    const out = await p.probeSendAs("exec@org.test", async () => { mailed++; return never(); });
    expect(out).toEqual({ route: "principal", reason: "accepted" });
    expect(mailed).toBe(0);
    expect(f.calls.map((c) => [c.method, c.url, c.auth])).toEqual([["GET", SEND_AS, "Bearer tok"]]);
  });

  for (const [label, entries] of [
    ["pending", [{ sendAsEmail: "exec@org.test", verificationStatus: "pending" }]],
    ["missing", [{ sendAsEmail: "asst@org.test", verificationStatus: "accepted" }]],
  ] as const) {
    it(`a ${label} alias -> delegate / not_accepted, no missing scope`, async () => {
      const p = gp({ getAccessToken: tokens().getAccessToken, fetch: sendAs([...entries]).fn });
      expect(await p.probeSendAs("exec@org.test", never)).toEqual({ route: "delegate", reason: "not_accepted" });
    });
  }

  it("a 403 (the grant lacks gmail.settings.basic) -> delegate / scope_missing with missingScope", async () => {
    const p = gp({ getAccessToken: tokens().getAccessToken, fetch: sendAs([], 403).fn });
    expect(await p.probeSendAs("exec@org.test", never)).toEqual({
      route: "delegate", reason: "scope_missing", missingScope: "gmail.settings.basic",
    });
  });

  it("anything that says nothing about the route throws", async () => {
    const p = gp({ getAccessToken: tokens().getAccessToken, fetch: sendAs([], 500).fn });
    await expect(p.probeSendAs("exec@org.test", never)).rejects.toThrow(/gmail_send_as_list_failed: 500/);
  });
});

// Phase 2 (decision 37): Google's delegate-side accessRole already says
// whether private events are visible (writer/owner vs
// writerWithoutPrivateAccess), so the principal-side read is "unknown" and
// costs nothing.
describe("GoogleDelegationProvider.readDelegatePrivateAccess", () => {
  it("unknown, with no token fetch and no provider call", async () => {
    const f = fakeFetch(() => json(500, {}));
    const t = tokens();
    expect(await gp({ getAccessToken: t.getAccessToken, fetch: f.fn }).readDelegatePrivateAccess(["asst@org.test"])).toBe("unknown");
    expect(f.calls).toHaveLength(0);
    expect(t.seen).toHaveLength(0);
  });
});
