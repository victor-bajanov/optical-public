// Delegated access, listing (plan internal design notes
// §4.5 listActAs, §4.11 flag, decision 24 naming): GET /v1/act-as refreshes
// the caller's EXISTING rows from their own calendar list (it never creates
// one, decision 31), then answers both
// directions: who the caller can act for (can_act_for, with transport,
// mail_route and reconsent_required) and who can act for the caller
// (acting_for_me). Self only: an Optical-On-Behalf-Of naming anyone else is
// 400 invalid_header. Flag off: 403 feature_disabled (the route stays in the
// spec, like polls).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedTwoUsers, type SeededUser } from "../fixtures/owners";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { upsertDiscovered, setStatus, setMailRoute, getDelegation } from "../../src/db/delegations";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { __setListingMailProbeForTests } from "../../src/handlers/delegations";
import { DelegationVerifyError, type DelegationVerifier, type ListedCalendar } from "../../src/delegations/verify-access";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const G_BASE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send";
const G_DELEGATION = [G_BASE, ...DELEGATION_SCOPES.google].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

let a: SeededUser, b: SeededUser;
let listCalls = 0;
let listing: ListedCalendar[] | Error = [];

async function seedGrant(subject: string, opts: { provider?: ProviderName; scope?: string; loginEmail?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(
    env, subject,
    { refreshToken: `r-${subject}`, accessToken: `a-${subject}`, expiresIn: 3600, scope: opts.scope ?? G_DELEGATION },
    opts.provider ?? "google", undefined, opts.loginEmail,
  );
}

async function seedRow(owner: string, delegate: string, at = "2026-10-01T00:00:00.000Z") {
  await upsertDiscovered(env.DB, { owner, delegate, provider: "google", calendarTarget: owner, accessRole: "writer" }, new Date(at));
}

const verifier: DelegationVerifier = {
  async list() {
    listCalls++;
    if (listing instanceof Error) throw listing;
    return listing;
  },
  async verify(address) {
    return { kind: "writable", accessRole: "writer", calendarTarget: address, timeZone: null };
  },
};

function get(u: SeededUser, e: Env = ON, headers: Record<string, string> = {}) {
  return app.request("/act-as", { headers: { Authorization: `Bearer ${u.token}`, ...headers } }, e);
}

interface ListResponse {
  can_act_for: Array<{
    owner: string; status: string; provider: string; access_role: string | null; mail_route: string | null;
    verified_at: string | null; transport: "own" | "delegated" | "none"; reconsent_required: boolean;
  }>;
  acting_for_me: Array<{ actor: string; status: string; since: string }>;
}

beforeEach(async () => {
  ({ a, b } = await seedTwoUsers());
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  listCalls = 0;
  listing = [];
  __setDiscoveryDepsForTests({ verifierFor: () => verifier, notify: async () => {}, onPrincipalBootstrapped: async () => {} });
  probed = [];
  __setListingMailProbeForTests(async (_e, owner, delegate) => { probed.push(`${owner}|${delegate}`); return "skipped"; });
  await seedGrant(a.subject);
});
afterEach(() => {
  __setDiscoveryDepsForTests(null);
  __setListingMailProbeForTests(null);
});
let probed: string[] = [];

describe("GET /v1/act-as (listActAs)", () => {
  it("401 without a bearer", async () => {
    const res = await app.request("/act-as", {}, ON);
    expect(res.status).toBe(401);
  });

  it("flag off: 403 feature_disabled, no provider call", async () => {
    for (const flag of [undefined, "false", "TRUE"]) {
      const res = await get(a, { ...env, DELEGATION_ENABLED: flag } as Env);
      expect(res.status, String(flag)).toBe(403);
      expect(await res.json()).toEqual({ error: "feature_disabled" });
    }
    expect(listCalls).toBe(0);
  });

  it("an Optical-On-Behalf-Of naming another account is 400 invalid_header; the caller's own address is fine", async () => {
    const res = await get(a, ON, { "Optical-On-Behalf-Of": b.subject });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_header" });
    expect(listCalls).toBe(0);
    const self = await get(a, ON, { "Optical-On-Behalf-Of": ` ${a.subject.toUpperCase()} ` });
    expect(self.status).toBe(200);
  });

  it("a header naming the caller's current login address (after a rename) is the caller too: 200", async () => {
    await seedGrant(a.subject, { loginEmail: "renamed.a@org" });
    const res = await get(a, ON, { "Optical-On-Behalf-Of": "Renamed.A@org" });
    expect(res.status).toBe(200);
  });

  it("a caller with no delegations: both directions empty, and no provider call", async () => {
    listing = [{ calendarTarget: "exec@org.test", accessRole: "writer", primary: false }];
    const res = await get(a);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ can_act_for: [], acting_for_me: [] });
    expect(listCalls).toBe(0);
  });

  it("never creates a pair: a newly shared calendar is not listed until a request names its owner in the header (decision 31)", async () => {
    await seedRow("p2@org", a.subject);
    listing = ["p2@org", "exec@org.test"].map((id) => ({ calendarTarget: id, accessRole: "writer", primary: false }));
    const body = await (await get(a)).json() as ListResponse;
    expect(listCalls).toBe(1);
    expect(body.can_act_for.map((r) => r.owner)).toEqual(["p2@org"]);
    expect(await getDelegation(env.DB, "exec@org.test", a.subject)).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE subject = ?").bind("exec@org.test").first()).toBeNull();
  });

  it("refreshes the caller's existing rows from their calendar list first: an access_lost row listed again shows active", async () => {
    await seedRow("boss@org.test", a.subject);
    await setStatus(env.DB, "boss@org.test", a.subject, "active", "access_lost", new Date("2026-10-02T00:00:00.000Z"));
    listing = [{ calendarTarget: "Boss@Org.Test", accessRole: "owner", primary: false }];
    const body = await (await get(a)).json() as ListResponse;
    expect(body.can_act_for).toEqual([expect.objectContaining({ owner: "boss@org.test", status: "active", access_role: "owner" })]);
  });

  it("answers both directions with transport, mail_route and reconsent_required", async () => {
    // P1: holds a grant (renamed: owner is their current address) -> own. The
    // row is on the current address: one on the old address would be marked
    // access_lost by the refresh (decision 32, card T4 test 5d).
    await seedGrant("p1@org", { loginEmail: "p1.new@org" });
    await upsertDiscovered(env.DB, { owner: "p1@org", delegate: a.subject, provider: "google", calendarTarget: "p1.new@org", accessRole: "writer" },
      new Date("2026-10-01T00:00:00.000Z"));
    await setMailRoute(env.DB, "p1@org", a.subject, "principal");
    // P2: never signed in, reached through the caller -> delegated. Its
    // stored route 'delegate' answers as 'actor' (API naming, decision 24).
    await seedRow("p2@org", a.subject);
    await setMailRoute(env.DB, "p2@org", a.subject, "delegate");
    // P3: never signed in, access lost -> none.
    await seedRow("p3@org", a.subject);
    await setStatus(env.DB, "p3@org", a.subject, "active", "access_lost", new Date("2026-10-02T00:00:00.000Z"));
    // Someone acting for the caller.
    await seedGrant(b.subject, { loginEmail: "b.now@org" });
    await seedRow(a.subject, b.subject, "2026-09-01T00:00:00.000Z");
    // The refresh re-verifies the active rows the listing doesn't show; keep
    // them as they are by listing them.
    listing = ["p1.new@org", "p2@org"].map((id) => ({ calendarTarget: id, accessRole: "writer", primary: false }));

    const res = await get(a);
    expect(res.status).toBe(200);
    const body = await res.json() as ListResponse;
    expect(body.can_act_for.map((r) => [r.owner, r.status, r.transport, r.mail_route, r.reconsent_required])).toEqual([
      ["p1.new@org", "active", "own", "owner", false],
      ["p2@org", "active", "delegated", "actor", false],
      ["p3@org", "access_lost", "none", null, false],
    ]);
    for (const r of body.can_act_for) {
      expect(r.provider).toBe("google");
      expect(r.access_role).toBe("writer");
      expect(typeof r.verified_at).toBe("string");
    }
    expect(body.acting_for_me).toEqual([{ actor: "b.now@org", status: "active", since: "2026-09-01T00:00:00.000Z" }]);
  });

  // Simplify W2 item 6: after the refresh the caller's rows are read once,
  // with every owner's address resolved in the same read, and that read
  // drives the mail-route re-probes too.
  it("reads the caller's rows once after the refresh, addresses included", async () => {
    await seedGrant("p1@org", { loginEmail: "p1.new@org" });
    await upsertDiscovered(env.DB, { owner: "p1@org", delegate: a.subject, provider: "google", calendarTarget: "p1.new@org", accessRole: "writer" });
    await seedRow("p2@org", a.subject);
    await seedRow("p3@org", a.subject);
    await seedGrant(b.subject, { loginEmail: "b.now@org" });
    await seedRow(a.subject, b.subject, "2026-09-01T00:00:00.000Z");
    listing = ["p1.new@org", "p2@org", "p3@org"].map((id) => ({ calendarTarget: id, accessRole: "writer", primary: false }));
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const body = await (await get(a, { ...ON, DB: db } as Env)).json() as ListResponse;
    expect(body.can_act_for.map((r) => r.owner)).toEqual(["p1.new@org", "p2@org", "p3@org"]);
    expect(body.acting_for_me.map((r) => r.actor)).toEqual(["b.now@org"]);
    expect(probed.sort()).toEqual([`p1@org|${a.subject}`, `p2@org|${a.subject}`, `p3@org|${a.subject}`]);
    // The refresh's own read of the caller's rows and of the caller's
    // address, then one read per direction.
    const forDelegate = sql.filter((q) => /FROM delegations[\s\S]*WHERE (d\.)?delegate_subject = \?/.test(q) && /ORDER BY (d\.)?owner_subject/.test(q));
    expect(forDelegate).toHaveLength(2);
    expect(sql.filter((q) => q === "SELECT login_email FROM identity_tokens WHERE account_email = ?")).toHaveLength(1);
  });

  it("a caller whose grant lacks the delegation scopes sees reconsent_required, and the refresh is skipped", async () => {
    await seedGrant(a.subject, { scope: G_BASE });
    await seedRow("p2@org", a.subject);
    const body = await (await get(a)).json() as ListResponse;
    expect(listCalls).toBe(0);
    expect(body.can_act_for).toEqual([expect.objectContaining({ owner: "p2@org", reconsent_required: true, transport: "none" })]);
  });

  it("a provider failure during the refresh still answers from the stored rows", async () => {
    await seedRow("p2@org", a.subject);
    listing = new DelegationVerifyError(503);
    const res = await get(a);
    expect(res.status).toBe(200);
    const body = await res.json() as ListResponse;
    expect(body.can_act_for.map((r) => r.owner)).toEqual(["p2@org"]);
  });

  it("is published as listActAs at GET /act-as, documenting 400, 403 and the response fields", () => {
    const doc: any = app.getOpenAPIDocument({ openapi: "3.1.0", info: { title: "t", version: "0" } });
    const op = doc.paths["/act-as"].get;
    expect(op.operationId).toBe("listActAs");
    expect(Object.keys(op.responses).sort()).toEqual(["200", "400", "401", "403"]);
    expect(op.responses["403"].description).toMatch(/feature_disabled/);
    expect(op.responses["400"].description).toMatch(/invalid_header/);
    const item = op.responses["200"].content["application/json"].schema.properties.can_act_for.items.properties;
    expect(Object.keys(item).sort()).toEqual(
      ["access_role", "mail_route", "owner", "provider", "reconsent_required", "status", "transport", "verified_at"],
    );
    expect(item.transport.enum).toEqual(["own", "delegated", "none"]);
    // API naming is owner/actor (decision 24); D1 keeps principal/delegate.
    expect(item.mail_route.enum).toEqual(["owner", "actor"]);
    expect(item.mail_route.description).toMatch(/'owner' = as the owner/);
    expect(item.mail_route.description).toMatch(/'actor' = from the caller's own mailbox/);
    expect(item.mail_route.description).not.toMatch(/'principal'|'delegate'/);
    const mine = op.responses["200"].content["application/json"].schema.properties.acting_for_me.items.properties;
    expect(Object.keys(mine).sort()).toEqual(["actor", "since", "status"]);
    // Points agents at the provider for any "stop acting for X" request.
    expect(op.description).toMatch(/Google Calendar or Outlook/);
    // The listing never finds new sharing (decision 31): it says how a pair starts.
    expect(op.description).not.toMatch(/shows up at once|newly found owner/);
    expect(op.description).toMatch(/first request that names/);
  });
});

// Card T7 phase B: listActAs is how a delegate forces the mail-route probe
// sooner than the daily pass (plan §4.7 step 3). Best effort, Google rows only
// (a Microsoft probe sends a mail), only the caller's ACTIVE rows, after the
// refresh, so the answer shows the fresh mail_route.
describe("GET /v1/act-as re-probes the caller's mail routes (card T7)", () => {
  it("probes each of the caller's active Google rows, not Microsoft or access_lost ones, nor rows acting for the caller", async () => {
    await seedRow("p1@org", a.subject);
    await seedRow("p2@org", a.subject);
    await setStatus(env.DB, "p2@org", a.subject, "active", "access_lost", new Date("2026-10-02T00:00:00.000Z"));
    await upsertDiscovered(env.DB, { owner: "m@org", delegate: a.subject, provider: "microsoft", calendarTarget: "m@org", accessRole: "write" });
    await seedGrant(b.subject);
    await seedRow(a.subject, b.subject);
    listing = [{ calendarTarget: "p1@org", accessRole: "writer", primary: false }];
    expect((await get(a)).status).toBe(200);
    expect(probed).toEqual([`p1@org|${a.subject}`]);
  });

  it("never probes an active row whose stored provider is outside google/microsoft (no CHECK on delegations.provider)", async () => {
    await seedRow("p1@org", a.subject);
    await seedRow("x@org", a.subject);
    await env.DB.prepare("UPDATE delegations SET provider = ? WHERE owner_subject = ?").bind("outlook", "x@org").run();
    listing = [{ calendarTarget: "p1@org", accessRole: "writer", primary: false }];
    await get(a);
    expect(probed).toEqual([`p1@org|${a.subject}`]);
  });

  it("the answer shows the route the probe just stored", async () => {
    await seedRow("p1@org", a.subject);
    listing = [{ calendarTarget: "p1@org", accessRole: "writer", primary: false }];
    __setListingMailProbeForTests(async (_e, owner, delegate) => {
      await setMailRoute(env.DB, owner, delegate, "principal");
      return "principal";
    });
    const body = await (await get(a)).json() as ListResponse;
    expect(body.can_act_for).toEqual([expect.objectContaining({ owner: "p1@org", mail_route: "owner" })]);
  });

  it("a probe that throws doesn't fail the listing", async () => {
    await seedRow("p1@org", a.subject);
    listing = [{ calendarTarget: "p1@org", accessRole: "writer", primary: false }];
    __setListingMailProbeForTests(async () => { throw new Error("boom"); });
    const res = await get(a);
    expect(res.status).toBe(200);
    expect(((await res.json()) as ListResponse).can_act_for.map((r) => r.owner)).toEqual(["p1@org"]);
  });

  it("with no seam the real probe runs (sendAs.list with the caller's token)", async () => {
    __setListingMailProbeForTests(null);
    await upsertUser(env.DB, "p1@org"); // the probe needs both parties active
    await seedRow("p1@org", a.subject);
    listing = [{ calendarTarget: "p1@org", accessRole: "writer", primary: false }];
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ sendAs: [{ sendAsEmail: "p1@org", verificationStatus: "accepted" }] }), { status: 200 });
    }));
    try {
      const body = await (await get(a)).json() as ListResponse;
      expect(urls).toEqual(["https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs"]);
      expect(body.can_act_for).toEqual([expect.objectContaining({ owner: "p1@org", mail_route: "owner" })]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("listActAs spec wording (card T7)", () => {
  it("says the listing re-checks the mail route (Google, daily otherwise)", () => {
    const doc: any = app.getOpenAPIDocument({ openapi: "3.1.0", info: { title: "t", version: "0" } });
    const op = doc.paths["/act-as"].get;
    expect(op.description).toContain("re-checks how Optical can send mail as each Google owner");
    const field = op.responses["200"].content["application/json"].schema.properties.can_act_for.items.properties.mail_route;
    expect(field.description).toContain("re-checked daily and at each listing");
  });
});
