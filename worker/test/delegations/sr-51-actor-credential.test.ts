// SR-51 regression (security review 2026-11-10, plan
// internal design notes §4): confused deputy. Delegate D1's
// act-as request is authorised against D1's OWN pair, and must also be
// CARRIED by D1's own credential: never another delegate's. Before the fix
// handlers built providers from the owner alone (resolveCredentialRoute(owner)
// picks the push-channel holder, then the OLDEST active pair), so with P never
// signed in and D2's pair older, D1's poll mail went out with D2's token, From
// D2's address, footed "via D2" and charged to D2's cap. The user's rule:
// under act-as use the actor's credential; the principal's own grant only for
// mail (their own mailbox), never another delegate's.
// Simulated: the identity provider's refresh (returns "at(<refresh token>)",
// so each Gmail call's bearer names whose grant was used) and fetch (records
// Gmail sends; nothing leaves the process).
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { v1 as app } from "../../src/v1";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { defaultNotificationProvider } from "../../src/index-providers";
import { resolveCredentialRoute } from "../../src/auth/credential-route";
import {
  storeIdentityTokens, dropCachedAccessToken, IdentityCredentialMissingError,
} from "../../src/auth/identity-store";
import { __setIdentityProviderForTests, type IdentityProvider } from "../../src/auth/identity-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import { upsertUser } from "../../src/db/users";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { reserveOutboundMail, utcDay } from "../../src/mail/outbound-cap";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";
import { listInvitees, replaceResponses, markResponded, setHideName } from "../../src/db/polls";

const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.send", ...DELEGATION_SCOPES.google].join(" ");
const ON = {
  ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST,
  MEETING_POLL_ENABLED: "true", AGENT_CONFIRM_CLIENT_IDS: undefined,
} as Env;
/** Fresh pair seeds (SR-50: the act-as fast path needs verified_at within
 *  26 h), still ordered by created_at: the older delegate first. */
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

const H = "Optical-On-Behalf-Of";
const P = "exec@org.test";
const D2 = "asst2@org.test";
const D2_LOGIN = "d2@org.test";
const VICTIM = "victim@else.test";

let d1: SeededUser;
let D1: string;

const idp: IdentityProvider = {
  scopes: [],
  authorizeUrl: () => "",
  exchangeCode: async () => { throw new Error("unused"); },
  fetchIdentity: async () => { throw new Error("unused"); },
  refreshAccessToken: async (refresh: string) => ({ accessToken: `at(${refresh})`, expiresIn: 3600 }),
  revokeGrant: async () => {},
};

interface Sent { url: string; token: string; body: string }
let sent: Sent[] = [];

function gmailSends() { return sent.filter((x) => x.url.includes("gmail/v1/users/me/messages/send")); }
function raw(s: Sent): string {
  const b = (JSON.parse(s.body) as { raw: string }).raw.replace(/-/g, "+").replace(/_/g, "/");
  return new TextDecoder().decode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
}
const header = (r: string, name: string) => r.split("\r\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
/** The decoded text of the message, whatever its MIME transfer encoding. */
function bodyText(r: string): string {
  const parts = r.split(/\r\n\r\n/);
  const decoded = parts.map((p) => {
    const compact = p.replace(/\r\n/g, "");
    if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 16) {
      try { return new TextDecoder().decode(Uint8Array.from(atob(compact), (c) => c.charCodeAt(0))); } catch { return p; }
    }
    return p.replace(/=\r\n/g, "");
  });
  return decoded.join("\n");
}

async function seedGrant(subject: string, login?: string) {
  await upsertUser(env.DB, subject);
  await storeIdentityTokens(env, subject, { refreshToken: `r-${subject}`, accessToken: "a", expiresIn: 3600, scope: G_SCOPES },
    "google", `sub-${subject}`, login);
  await dropCachedAccessToken(env, subject);
}

async function capCount(subject: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT count FROM outbound_mail_counts WHERE subject = ? AND utc_day = ?")
    .bind(subject, utcDay(new Date())).first<{ count: number }>();
  return r?.count ?? null;
}

async function d1Login(): Promise<string> {
  const r = await env.DB.prepare("SELECT login_email FROM identity_tokens WHERE account_email = ?").bind(D1).first<{ login_email: string | null }>();
  return r?.login_email ?? D1;
}

beforeEach(async () => {
  [d1] = await seedUsers(1) as [SeededUser];
  D1 = d1.subject;
  for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "outbound_mail_counts", "audit_log"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  __setDiscoveryDepsForTests(null);
  __setIdentityProviderForTests(idp);
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    sent.push({ url, token: auth.replace(/^Bearer /, ""), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ id: "m" }), { status: 200 });
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});

  // P never signed in: a users row only (as bootstrap creates it).
  await upsertUser(env.DB, P);
  await seedGrant(D2, D2_LOGIN);
  await seedGrant(D1);
  // D2 found P first; D1 later.
  await upsertDiscovered(env.DB, { owner: P, delegate: D2, provider: "google", calendarTarget: P, accessRole: "writer" },
    hoursAgo(2));
  await upsertDiscovered(env.DB, { owner: P, delegate: D1, provider: "google", calendarTarget: P, accessRole: "writer" },
    hoursAgo(1));
});

afterEach(() => {
  __setIdentityProviderForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SR-51 act-as work is carried by the actor's own credential", () => {
  it("SR-51: mail for P built for actor D1 goes through D1's credential and cap", async () => {
    const notify = await defaultNotificationProvider(ON, P, undefined, { actor: D1 });
    await notify.sendPollEmail({ to: VICTIM, subject: "Hello", text: "body", html: "<p>body</p>" });
    const sends = gmailSends();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.token).toBe(`at(r-${D1})`);
    const r = raw(sends[0]!);
    const login = await d1Login();
    expect(header(r, "From")).toBe(login);
    expect(header(r, "To")).toBe(VICTIM);
    expect(bodyText(r)).toContain(`via ${login}`);
    expect(await capCount(D1)).toBe(1);
    expect(await capCount(D2)).toBeNull();
  });

  it("SR-51: a delegate's poll never leaves through another delegate's mailbox", async () => {
    const res = await app.request("/polls", {
      method: "POST",
      headers: { ...d1.headers, [H]: P },
      body: JSON.stringify({
        title: "Roadmap sync",
        invitees: [{ email: VICTIM, name: "Victim" }],
        durationMin: 30,
        rangeStart: "2027-01-04",
        rangeEnd: "2027-01-15",
        deadlineUtc: "2027-01-14T00:00:00Z",
        location: { kind: "meet" },
        guestLink: false,
      }),
    }, ON);
    expect(res.status).toBe(201);
    expect(res.headers.get("Optical-Acting-For")).toBe(P);

    const sends = gmailSends();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.token).toBe(`at(r-${D1})`);
    expect(sent.some((s) => s.token === `at(r-${D2})`)).toBe(false);
    const r = raw(sends[0]!);
    const login = await d1Login();
    expect(header(r, "From")).toBe(login);
    expect(header(r, "To")).toBe(VICTIM);
    expect(bodyText(r)).toContain(`Sent by Optical for ${P} via ${login}`);
    expect(await capCount(D1)).toBe(1);
    expect(await capCount(D2)).toBeNull();

    const audit = (await env.DB.prepare("SELECT subject, actor, table_name FROM audit_log WHERE action = 'acted_for'").all()).results;
    expect(audit).toEqual([{ subject: P, actor: D1, table_name: "createMeetingPoll" }]);
  });

  // Final review fix 1: resolveMeetingPoll's booking engine (bookBestNow /
  // bookPollSlot) built its providers from the owner alone, so with P never
  // signed in the event and the booking mail went through the OLDER delegate
  // D2's credential and charged D2's cap.
  it("SR-51: D1's bookBest never uses D2's credential or D2's mail cap", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const created = await app.request("/polls", {
      method: "POST",
      headers: { ...d1.headers, [H]: P },
      body: JSON.stringify({
        title: "Roadmap sync", invitees: [{ email: VICTIM, name: "Victim" }], durationMin: 30,
        rangeStart: day(2), rangeEnd: day(4), deadlineUtc: `${day(3)}T00:00:00Z`,
        location: { kind: "meet" }, guestLink: false,
      }),
    }, ON);
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    // VICTIM answers free everywhere and hides their name, so the booking
    // sends them a private (third-party, capped) notice.
    const [inv] = await listInvitees(env.DB, id);
    const from = Date.parse(`${day(1)}T00:00:00Z`);
    const cells: { cellStartUtc: string; state: "free" }[] = [];
    for (let t = from; t < from + 6 * 86_400_000; t += 30 * 60_000) cells.push({ cellStartUtc: new Date(t).toISOString(), state: "free" });
    await replaceResponses(env.DB, inv!.id, cells);
    await markResponded(env.DB, inv!.id, new Date().toISOString());
    await setHideName(env.DB, inv!.id, true);
    await env.DB.prepare("DELETE FROM outbound_mail_counts").run();
    sent = [];

    const res = await app.request(`/polls/${id}/resolve`, {
      method: "POST", headers: { ...d1.headers, [H]: P }, body: JSON.stringify({ action: "bookBest" }),
    }, ON);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json() as { status: string }).status).toBe("booked");

    expect(sent.some((s) => s.url.includes("/calendar/") && s.url.includes("/events"))).toBe(true);
    expect(sent.filter((s) => s.token === `at(r-${D2})`).map((s) => s.url)).toEqual([]);
    const notices = gmailSends().filter((s) => header(raw(s), "To") === VICTIM);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.token).toBe(`at(r-${D1})`);
    expect(await capCount(D1)).toBe(1);
    expect(await capCount(D2)).toBeNull();
  });

  it("control: a principal with a grant mails from their own mailbox under act-as", async () => {
    await seedGrant(P, P);
    for (const opts of [undefined, { actor: D1 }]) {
      sent = [];
      const notify = await defaultNotificationProvider(ON, P, undefined, opts);
      await notify.sendPollEmail({ to: VICTIM, subject: "Hello", text: "body", html: "<p>body</p>" });
      const sends = gmailSends();
      expect(sends).toHaveLength(1);
      expect(sends[0]!.token).toBe(`at(r-${P})`);
      expect(bodyText(raw(sends[0]!))).not.toContain("Sent by Optical for");
    }
    expect(await capCount(D1)).toBeNull();
    expect(await capCount(D2)).toBeNull();
  });

  it("never another delegate's credential: an unusable actor pair fails closed", async () => {
    expect(await setStatus(env.DB, P, D1, "active", "access_lost")).toBe(true);
    await expect(resolveCredentialRoute(ON, P, { actor: D1 })).rejects.toBeInstanceOf(IdentityCredentialMissingError);
    const notify = await defaultNotificationProvider(ON, P, undefined, { actor: D1 });
    await expect(notify.sendPollEmail({ to: VICTIM, subject: "Hello", text: "body", html: "<p>body</p>" }))
      .rejects.toBeInstanceOf(IdentityCredentialMissingError);
    expect(sent.some((s) => s.token === `at(r-${D2})`)).toBe(false);
    expect(gmailSends()).toEqual([]);
    // A refused send charges no one's cap (it never reached a mailbox).
    expect(await capCount(P)).toBeNull();
    expect(await capCount(D1)).toBeNull();
    expect(await capCount(D2)).toBeNull();
    // A pre-send reservation for the refused provider is the actor's own
    // request: charged to D1, never P or the background delegate D2.
    await reserveOutboundMail(ON, P, notify, [VICTIM]);
    expect(await capCount(D1)).toBe(1);
    expect(await capCount(P)).toBeNull();
    expect(await capCount(D2)).toBeNull();
  });

  it("never the principal's grant for calendar work: an unusable actor pair fails closed even when P signed in", async () => {
    await seedGrant(P, P);
    expect(await setStatus(env.DB, P, D1, "active", "access_lost")).toBe(true);
    await expect(resolveCredentialRoute(ON, P, { actor: D1 })).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});
