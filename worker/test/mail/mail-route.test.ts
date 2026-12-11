// Delegated access, mail routing (plan internal design notes
// §4.7, decision 28, card T7 tests 1 and 2): product mail about a principal is
// from the principal's mailbox whenever a credential can do it.
//  - P holds a grant: P's own mailbox, as today (no footer, cap on P).
//  - P has no grant, transport delegate D: D's credential sending AS P.
//    Google: From = P only when the probed mail_route is 'principal' (a
//    verified send-as alias); 'delegate' or not yet probed -> From = D.
//    Microsoft: /me/sendMail with message.from = P unless the route is
//    'delegate'; 403 ErrorSendAsDenied / 404 ErrorItemNotFound stamps
//    'delegate' and re-sends from D's own mailbox. Either way one footer
//    "Sent by Optical for P via D", and the cap is D's, with P's addresses and
//    D's exempt.
// Flag off, the factories are today's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { defaultNotificationProvider, defaultProviders } from "../../src/index-providers";
import { storeIdentityTokens, dropCachedAccessToken, IdentityCredentialMissingError } from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, setMailRoute, getDelegation, type DelegationMailRoute } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { OutboundMailCapExceeded, hasOutboundMailBudget, utcDay } from "../../src/mail/outbound-cap";
import { sendDelegationNotice } from "../../src/delegations/notices";
import type { ProviderName } from "../../src/providers/provider-name";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org.test";
const D = "asst@org.test";
const D_LOGIN = "asst.now@org.test";
const BOB = "bob@else.test";
const G_TARGET = P;
const MS_TARGET = "exec@contoso.test";
const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");
const MS_SCOPES = ["Calendars.ReadWrite Mail.Send", ...DELEGATION_SCOPES.microsoft].join(" ");
const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const OFF = { ...env, DELEGATION_ENABLED: "false" } as Env;
const MS_ON = { ...ON, MS_PROVIDER_ENABLED: "true" } as Env;
const MAIL = { subject: "Hello", text: "body", html: "<p>body</p>" };
const FOOTER = `Sent by Optical for ${P} via ${D_LOGIN}`;

const refreshed: string[] = [];
const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => {
    refreshed.push(refresh);
    return { accessToken: `at(${refresh})`, expiresIn: 3600 };
  },
  revokeGrant: async () => {},
};

interface Sent { url: string; token: string; body: string }
let sent: Sent[] = [];
let graphReplies: Array<() => Response> = [];

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    sent.push({ url, token: auth.replace(/^Bearer /, ""), body: String(init?.body ?? "") });
    if (url.startsWith("https://graph.microsoft.com/")) return (graphReplies.shift() ?? (() => new Response(null, { status: 202 })))();
    return new Response(JSON.stringify({ id: "m" }), { status: 200 });
  }));
}

/** The decoded RFC 822 of the n-th Gmail send. */
function gmailRaw(n = 0): string {
  const s = sent.filter((x) => x.url.includes("gmail/v1/users/me/messages/send"))[n]!;
  const b = (JSON.parse(s.body) as { raw: string }).raw.replace(/-/g, "+").replace(/_/g, "/");
  return new TextDecoder().decode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
}
const header = (raw: string, name: string) => raw.split("\r\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
const graphBodies = () => sent.filter((x) => x.url.startsWith("https://graph.microsoft.com/")).map((x) => JSON.parse(x.body));

async function seedGrant(e: Env, subject: string, opts: { provider?: ProviderName; scope?: string; login?: string } = {}) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(e, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: opts.scope ?? G_SCOPES },
    opts.provider ?? "google", `sub-${subject}`, opts.login);
  await dropCachedAccessToken(e, subject);
}

async function seedDelegated(
  provider: ProviderName, route: DelegationMailRoute | null,
  accessRole: "writer" | "writerWithoutPrivateAccess" | "write" | "write_private" = provider === "microsoft" ? "write" : "writer",
) {
  const e = provider === "microsoft" ? MS_ON : ON;
  await upsertUser(env.DB, P);
  await seedGrant(e, D, provider === "microsoft" ? { provider, scope: MS_SCOPES, login: D_LOGIN } : { login: D_LOGIN });
  await upsertDiscovered(env.DB, {
    owner: P, delegate: D, provider, calendarTarget: provider === "microsoft" ? MS_TARGET : G_TARGET,
    accessRole,
  });
  if (route) await setMailRoute(env.DB, P, D, route);
  return e;
}

async function capCount(subject: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT count FROM outbound_mail_counts WHERE subject = ? AND utc_day = ?")
    .bind(subject, utcDay(new Date())).first<{ count: number }>();
  return r?.count ?? null;
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "outbound_mail_counts"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await dropCachedAccessToken(env, P);
  await dropCachedAccessToken(env, D);
  refreshed.length = 0;
  sent = [];
  graphReplies = [];
  __setIdentityProviderForTests(idp);
  stubFetch();
});

afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("P holds a grant: today's own mailbox", () => {
  it("From = P, To = P only, no footer, no Cc; third-party mail charged to P", async () => {
    await seedGrant(ON, P);
    await seedDelegated("google", "principal"); // a delegation exists but P's own grant wins
    const notify = await defaultNotificationProvider(ON, P);
    await notify.sendPollEmail({ to: P, ...MAIL });
    const raw = gmailRaw();
    expect(sent[0]!.token).toBe(`at(r-${P})`);
    expect(header(raw, "From")).toBe(P);
    expect(header(raw, "To")).toBe(P);
    expect(header(raw, "Cc")).toBeUndefined();
    expect(raw).not.toContain("Sent by Optical for");
    await notify.sendPollEmail({ to: BOB, ...MAIL });
    expect(await capCount(P)).toBe(1);
    expect(await capCount(D)).toBeNull();
  });
});

describe("P without a grant, Google transport D", () => {
  it("mail_route 'principal': Gmail send through D's token with From: P and the footer", async () => {
    const e = await seedDelegated("google", "principal");
    const notify = await defaultNotificationProvider(e, P);
    await notify.sendPollEmail({ to: P, ...MAIL });
    const raw = gmailRaw();
    expect(sent[0]!.token).toBe(`at(r-${D})`);
    expect(header(raw, "From")).toBe(G_TARGET);
    expect(header(raw, "To")).toBe(P);
    expect(header(raw, "Cc")).toBeUndefined();
    expect(raw.split(FOOTER)).toHaveLength(3); // once in text, once in html
    expect(refreshed).toEqual([`r-${D}`]);
  });

  for (const route of ["delegate", null] as const) {
    it(`mail_route ${String(route)}: From D's current address (never a blind From: P), same footer`, async () => {
      const e = await seedDelegated("google", route);
      const notify = await defaultNotificationProvider(e, P);
      await notify.sendReplanNotification(P, {
        tz: "UTC", window: { start: "2026-06-14T00:00:00Z", end: "2026-06-21T00:00:00Z" }, trigger: "api",
        isEmpty: false, days: [], dropped: [], warnings: [],
      } as never, { acceptUrl: "https://x/a", planHash: "h" });
      const raw = gmailRaw();
      expect(sent[0]!.token).toBe(`at(r-${D})`);
      expect(header(raw, "From")).toBe(D_LOGIN);
      expect(raw).toContain(FOOTER);
    });
  }

  it("third-party mail is charged to D, never to P", async () => {
    const e = await seedDelegated("google", "delegate");
    const notify = await defaultNotificationProvider(e, P);
    await notify.sendPollEmail({ to: BOB, ...MAIL });
    expect(await capCount(D)).toBe(1);
    expect(await capCount(P)).toBeNull();
  });

  it("defaultProviders builds the same route-aware notification provider", async () => {
    const e = await seedDelegated("google", "principal");
    const { notification } = await defaultProviders(e, P);
    await notification.sendPollEmail({ to: P, ...MAIL });
    expect(sent[0]!.token).toBe(`at(r-${D})`);
    expect(header(gmailRaw(), "From")).toBe(G_TARGET);
    expect(gmailRaw()).toContain(FOOTER);
  });

  it("flag off: today's lazy IdentityCredentialMissingError, nothing sent, D's credential untouched", async () => {
    await seedDelegated("google", "principal");
    const notify = await defaultNotificationProvider(OFF, P);
    await expect(notify.sendPollEmail({ to: P, ...MAIL })).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(sent).toEqual([]);
    expect(refreshed).toEqual([]);
  });
});

describe("P without a grant, Microsoft transport D (decision 28)", () => {
  it("not yet probed: /me/sendMail with message.from = P and D's token; success stamps 'principal'", async () => {
    const e = await seedDelegated("microsoft", null);
    const notify = await defaultNotificationProvider(e, P);
    await notify.sendPollEmail({ to: MS_TARGET, ...MAIL });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(sent[0]!.token).toBe(`at(r-${D})`);
    const b = graphBodies()[0];
    expect(b.message.from).toEqual({ emailAddress: { address: MS_TARGET } });
    expect(b.message.body.content).toContain(`Sent by Optical for ${P} via ${D_LOGIN}`);
    expect((await getDelegation(env.DB, P, D))!.mail_route).toBe("principal");
  });

  for (const [status, code] of [[403, "ErrorSendAsDenied"], [404, "ErrorItemNotFound"]] as const) {
    it(`${status} ${code}: stamps 'delegate', re-sends from D's own mailbox with the footer; the next send goes straight there`, async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const e = await seedDelegated("microsoft", null);
      graphReplies = [() => new Response(JSON.stringify({ error: { code, message: "x" } }), { status })];
      await (await defaultNotificationProvider(e, P)).sendPollEmail({ to: MS_TARGET, ...MAIL });
      const [first, second] = graphBodies();
      expect(first.message.from).toEqual({ emailAddress: { address: MS_TARGET } });
      expect(second.message.from).toBeUndefined();
      expect(second.message.body.content).toContain(FOOTER);
      expect((await getDelegation(env.DB, P, D))!.mail_route).toBe("delegate");
      const lines = log.mock.calls.map((c) => JSON.stringify(c));
      expect(lines.some((l) => l.includes("delegation_mail_route") && l.includes("send_as_denied"))).toBe(true);
      expect(lines.filter((l) => l.includes("delegation_mail_route")).some((l) => l.includes("@"))).toBe(false);

      sent = [];
      await (await defaultNotificationProvider(e, P)).sendPollEmail({ to: MS_TARGET, ...MAIL });
      expect(sent).toHaveLength(1);
      expect(graphBodies()[0].message.from).toBeUndefined();
    });
  }
});

describe("self-exempt set under a delegated route (test 2)", () => {
  it("cap 0: mail to P's addresses and D's is delivered uncounted; third-party mail is refused", async () => {
    const e = { ...(await seedDelegated("google", "delegate")), OUTBOUND_MAIL_DAILY_CAP: "0" } as Env;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = await defaultNotificationProvider(e, P);
    for (const to of [P, P.toUpperCase(), G_TARGET, D, D_LOGIN]) await notify.sendPollEmail({ to, ...MAIL });
    expect(sent).toHaveLength(5);
    await expect(notify.sendPollEmail({ to: BOB, ...MAIL })).rejects.toBeInstanceOf(OutboundMailCapExceeded);
    expect(await capCount(D)).toBeNull();
  });

  it("hasOutboundMailBudget for P reads D's count", async () => {
    const e = { ...(await seedDelegated("google", "delegate")), OUTBOUND_MAIL_DAILY_CAP: "2" } as Env;
    await env.DB.prepare("INSERT INTO outbound_mail_counts (subject, utc_day, count) VALUES (?, ?, 2)")
      .bind(D, utcDay(new Date())).run();
    expect(await hasOutboundMailBudget(e, P, [BOB])).toBe(false);
    expect(await hasOutboundMailBudget(e, P, [P, D_LOGIN])).toBe(true);
    expect(await hasOutboundMailBudget(e, D, [BOB])).toBe(false);
  });
});

describe("delegation notices through the route-aware sender (carry-forward 2)", () => {
  const discovered = { kind: "discovered" as const, to: "principal" as const, principal: P, delegate: D };
  const noSystem = { system: () => ({ send: async () => ({ ok: false }) }) };

  it("a never-signed-in principal with no system mail: via D's credential as P (alias), footer once, uncapped", async () => {
    const e = { ...(await seedDelegated("google", "principal")), OUTBOUND_MAIL_DAILY_CAP: "0" } as Env;
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await sendDelegationNotice(e, discovered, noSystem)).toBe("delegate_mailbox");
    const raw = gmailRaw();
    expect(sent[0]!.token).toBe(`at(r-${D})`);
    expect(header(raw, "From")).toBe(G_TARGET);
    expect(header(raw, "To")).toBe(P);
    expect(raw.split(FOOTER)).toHaveLength(3); // text + html, not doubled
    expect(await capCount(D)).toBeNull();
  });

  it("no alias: from D's own mailbox, still the footer", async () => {
    const e = await seedDelegated("google", null);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await sendDelegationNotice(e, discovered, noSystem)).toBe("delegate_mailbox");
    expect(header(gmailRaw(), "From")).toBe(D_LOGIN);
    expect(gmailRaw().split(FOOTER)).toHaveLength(3);
  });

  it("an access-lost notice to P uses the pair's credential even though the row is no longer active", async () => {
    const e = await seedDelegated("google", "principal");
    await env.DB.prepare("UPDATE delegations SET status = 'access_lost' WHERE owner_subject = ?").bind(P).run();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await sendDelegationNotice(e, { kind: "access_lost", to: "principal", principal: P, delegate: D }, noSystem))
      .toBe("delegate_mailbox");
    expect(sent[0]!.token).toBe(`at(r-${D})`);
    expect(header(gmailRaw(), "From")).toBe(G_TARGET);
  });
});

// Decision 37 (card T13): replan mail sent through a delegate's mailbox (its
// Sent Items keep a copy) shows the principal's private events only when the
// principal's sharing gives that delegate private-event access.
describe("replan mail through a delegate's mailbox (decision 37)", () => {
  const MODEL = {
    tz: "UTC", window: { start: "2026-06-14T00:00:00Z", end: "2026-06-21T00:00:00Z" }, trigger: "api",
    isEmpty: false, dropped: [], warnings: [], privacyTagged: true,
    days: [{ date: "2026-06-15", before: [], after: [
      { title: "Oncologist", start: "2026-06-15T01:00:00.000Z", end: "2026-06-15T02:00:00.000Z", role: "existing", origin: "own_event", private: true },
      { title: "Deep work", start: "2026-06-15T03:00:00.000Z", end: "2026-06-15T04:00:00.000Z", role: "added", origin: "task" },
    ] }],
  };
  for (const [provider, role, shows] of [
    ["google", "writerWithoutPrivateAccess", false],
    ["google", "writer", true],
    ["microsoft", "write", false],
    ["microsoft", "write_private", true],
  ] as const) {
    it(`${provider} ${role}: private titles ${shows ? "kept" : "Busy"}`, async () => {
      const e = await seedDelegated(provider, "delegate", role);
      const notify = await defaultNotificationProvider(e, P);
      await notify.sendReplanNotification(P, MODEL as never, { acceptUrl: "https://x/a", planHash: "h" });
      const body = provider === "google" ? gmailRaw() : JSON.stringify(graphBodies());
      expect(body.includes("Oncologist")).toBe(shows);
      expect(body).toContain("Deep work");
    });
  }

  it("P's own mailbox (P holds a grant) is unchanged: the private title stays", async () => {
    await seedGrant(ON, P);
    await seedDelegated("google", "delegate", "writerWithoutPrivateAccess");
    const notify = await defaultNotificationProvider(ON, P);
    await notify.sendReplanNotification(P, MODEL as never, { acceptUrl: "https://x/a", planHash: "h" });
    expect(gmailRaw()).toContain("Oncologist");
  });
});

// Simplify W2 item 5: a delegated mail provider reads the pair's row once
// (mail_route and access_role together) and each party's current address
// once, however many messages it sends.
describe("delegated mail reads per provider instance", () => {
  function recording(base: Env): { env: Env; sql: string[] } {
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
  const MODEL = {
    tz: "UTC", window: { start: "2026-06-14T00:00:00Z", end: "2026-06-21T00:00:00Z" }, trigger: "api",
    isEmpty: false, days: [], dropped: [], warnings: [],
  };

  it("two replan mails and a poll mail through D: one delegation row read, one address read per party", async () => {
    const e = await seedDelegated("google", "delegate");
    const rec = recording(e);
    const notify = await defaultNotificationProvider(rec.env, P);
    rec.sql.length = 0;
    await notify.sendReplanNotification(P, MODEL as never, { acceptUrl: "https://x/a", planHash: "h" });
    await notify.sendReplanNotification(P, MODEL as never, { acceptUrl: "https://x/a", planHash: "h2" });
    await notify.sendPollEmail({ to: P, ...MAIL });
    expect(header(gmailRaw(2), "From")).toBe(D_LOGIN);
    expect(gmailRaw(2)).toContain(FOOTER);
    const pairReads = rec.sql.filter((q) => /FROM delegations WHERE owner_subject = \? AND delegate_subject = \?/.test(q));
    expect(pairReads).toHaveLength(1);
    const addressReads = rec.sql.filter((q) => q === "SELECT login_email FROM identity_tokens WHERE account_email = ?");
    expect(addressReads).toHaveLength(2);
  });
});

// SR-51: the pre-flight follows the act-as mail rule: P's own grant -> P's
// count; else the ACTOR's pair -> the actor's count, never the background
// route's (older) delegate.
describe("hasOutboundMailBudget under act-as (SR-51)", () => {
  const D2 = "asst2@org.test";

  async function seedOlderOther() {
    await seedGrant(ON, D2);
    await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: G_TARGET, accessRole: "writer" },
      new Date("2026-01-01T00:00:00.000Z"));
  }
  async function fill(subject: string, n: number) {
    await env.DB.prepare("INSERT INTO outbound_mail_counts (subject, utc_day, count) VALUES (?, ?, ?)")
      .bind(subject, utcDay(new Date()), n).run();
  }

  it("P without a grant: the actor's count, not the older delegate's", async () => {
    const e = { ...(await seedDelegated("google", "delegate")), OUTBOUND_MAIL_DAILY_CAP: "2" } as Env;
    await seedOlderOther();
    await fill(D2, 2);
    // Background route (no actor) charges the older delegate D2: full.
    expect(await hasOutboundMailBudget(e, P, [BOB])).toBe(false);
    expect(await hasOutboundMailBudget(e, P, [BOB], new Date(), D)).toBe(true);
    await fill(D, 2);
    expect(await hasOutboundMailBudget(e, P, [BOB], new Date(), D)).toBe(false);
    expect(await hasOutboundMailBudget(e, P, [P, D_LOGIN], new Date(), D)).toBe(true);
  });

  it("P holds a grant: P's own count under act-as", async () => {
    const e = { ...(await seedDelegated("google", "delegate")), OUTBOUND_MAIL_DAILY_CAP: "2" } as Env;
    await seedGrant(e, P);
    await fill(D, 2);
    expect(await hasOutboundMailBudget(e, P, [BOB], new Date(), D)).toBe(true);
    await fill(P, 2);
    expect(await hasOutboundMailBudget(e, P, [BOB], new Date(), D)).toBe(false);
  });

  it("an actor equal to the principal is today's", async () => {
    const e = { ...(await seedDelegated("google", "delegate")), OUTBOUND_MAIL_DAILY_CAP: "2" } as Env;
    await fill(D, 2);
    expect(await hasOutboundMailBudget(e, P, [BOB], new Date(), P)).toBe(false);
  });
});
