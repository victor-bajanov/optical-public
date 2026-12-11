// Provider contract tests, mail (cards PG and PM): the REAL
// GmailNotificationProvider and MicrosoftGraphNotificationProvider, handed
// the fake as their `fetch`, send through Gmail `messages/send` and Graph
// `sendMail`. What arrives is read off the fake's shared mailboxes (the
// sender's Sent copy, outbox `mail`), so one scenario holds both providers to
// the same NotificationProvider contract: the right sender and recipient, the
// subject, the HTML body, attachments intact, and the delegated footer.
import { describe, it, expect, beforeAll } from "vitest";
import { GmailNotificationProvider } from "../../src/providers/gmail-notification-provider";
import {
  MicrosoftGraphNotificationProvider, SendAsDeniedError,
} from "../../src/providers/microsoft-graph-notification-provider";
import type { NotificationProvider, PollEmail } from "../../src/providers/notification-provider";
import type { ReplanEmailModel } from "../../src/diff/email-model";
import type { ProviderName } from "../../src/providers/provider-name";
import { CAST, PROVIDERS, createWorld, signIn, staticToken, type World } from "./fake-world";

interface SentMail {
  from: { address: string };
  to: Array<{ address: string }>;
  subject: string;
  text: string | null;
  html: string | null;
  attachments: Array<{ filename: string; contentType: string; contentBase64: string }>;
}

async function sentMail(world: World): Promise<SentMail[]> {
  const r = await world.control("GET", "/__fake/outbox?source=mail");
  expect(r.status).toBe(200);
  return (r.json as { outboxes: { mail: SentMail[] } }).outboxes.mail;
}

const build: Record<ProviderName, (world: World, token: string, opts: { footer?: string }) => NotificationProvider> = {
  google: (world, token, { footer }) => new GmailNotificationProvider({
    from: CAST.google.a, getAccessToken: staticToken(token), fetch: world.fetch, footer: async () => footer ?? null,
  }),
  microsoft: (world, token, { footer }) => new MicrosoftGraphNotificationProvider({
    getAccessToken: staticToken(token), fetch: world.fetch, footer: async () => footer ?? null,
  }),
};

const ICS = Buffer.from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n").toString("base64");

describe.each(PROVIDERS)("NotificationProvider sends through the fake (%s)", (provider) => {
  let world: World;
  let token: string;
  const me = CAST[provider].a;
  const them = CAST[provider].b;

  beforeAll(async () => {
    world = await createWorld();
    token = (await signIn(world, provider, me)).accessToken;
  });

  it("sendPollEmail delivers from the signed-in mailbox to the recipient with the subject and the HTML body", async () => {
    const mail: PollEmail = { to: them, subject: "Pick a time: planning", text: "Plain body", html: "<p>Rich <b>body</b></p>" };
    await build[provider](world, token, {}).sendPollEmail(mail);
    const sent = (await sentMail(world)).filter((m) => m.subject === mail.subject);
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.from.address).toBe(me);
    expect(m.to.map((t) => t.address)).toEqual([them]);
    expect(m.html).toContain("<b>body</b>");
    expect(m.attachments).toEqual([]);
  });

  it("an attachment arrives with its name, type and bytes intact", async () => {
    const mail: PollEmail = {
      to: them, subject: "Booked: planning", text: "See the invite", html: "<p>See the invite</p>",
      attachments: [{ filename: "invite.ics", mimeType: "text/calendar", contentBase64: ICS }],
    };
    await build[provider](world, token, {}).sendPollEmail(mail);
    const m = (await sentMail(world)).find((x) => x.subject === mail.subject)!;
    expect(m.attachments).toHaveLength(1);
    const a = m.attachments[0]!;
    expect(a.filename).toBe("invite.ics");
    expect(a.contentType.split(";")[0]).toBe("text/calendar");
    expect(Buffer.from(a.contentBase64, "base64").toString()).toBe(Buffer.from(ICS, "base64").toString());
  });

  it("a delegated route's footer is appended to the body", async () => {
    const mail: PollEmail = { to: them, subject: "Footer check", text: "Body", html: "<p>Body</p>" };
    await build[provider](world, token, { footer: "Sent by Optical for P via D" }).sendPollEmail(mail);
    const m = (await sentMail(world)).find((x) => x.subject === mail.subject)!;
    expect(m.html).toContain("Sent by Optical for P via D");
  });

  it("sendReplanNotification renders the plan email and sends it to the owner", async () => {
    const model: ReplanEmailModel = {
      tz: "UTC", window: { start: "2026-12-07T00:00:00Z", end: "2026-12-14T00:00:00Z" },
      // A plan with something to accept: an empty one carries no Accept
      // button (G-D18's unresolved-clash notice).
      trigger: "api", isEmpty: false, days: [], dropped: [], warnings: [],
    };
    await build[provider](world, token, {}).sendReplanNotification(me, model, {
      acceptUrl: "https://scheduler.test/accept/tok-1", planHash: "plan-hash-1",
    });
    const mine = (await sentMail(world)).filter((m) => m.to.some((t) => t.address === me));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBeTruthy();
    expect(mine[0]!.html).toContain("https://scheduler.test/accept/tok-1");
  });

  it("the fake answered every request: no 501 fake_unimplemented and no fault in the journal", async () => {
    const faults = await world.control("GET", "/__fake/journal?fault=true");
    expect((faults.json as { entries: unknown[] }).entries).toEqual([]);
  });
});

describe("Graph sendMail as a principal the delegate holds no Send As for", () => {
  it("is SendAsDeniedError, and with onSendAsDenied the mail goes out from the delegate's own mailbox", async () => {
    const world = await createWorld();
    const token = (await signIn(world, "microsoft", CAST.microsoft.a)).accessToken;
    const denied: SendAsDeniedError[] = [];
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: staticToken(token), fetch: world.fetch,
      from: async () => CAST.microsoft.b,
      onSendAsDenied: async (e) => { denied.push(e); },
    });
    await p.sendPollEmail({ to: CAST.microsoft.b, subject: "Send-as fallback", text: "x", html: "<p>x</p>" });
    expect(denied).toHaveLength(1);
    expect(denied[0]).toBeInstanceOf(SendAsDeniedError);
    const m = (await sentMail(world)).find((x) => x.subject === "Send-as fallback")!;
    expect(m.from.address).toBe(CAST.microsoft.a);

    const strict = new MicrosoftGraphNotificationProvider({
      getAccessToken: staticToken(token), fetch: world.fetch, from: async () => CAST.microsoft.b,
    });
    await expect(strict.sendPollEmail({ to: CAST.microsoft.b, subject: "No fallback", text: "x", html: "<p>x</p>" }))
      .rejects.toBeInstanceOf(SendAsDeniedError);
  });
});

describe("Gmail From that is not a verified send-as alias", () => {
  it("is rewritten to the sending account, as Gmail does", async () => {
    const world = await createWorld();
    const token = (await signIn(world, "google", CAST.google.a)).accessToken;
    const p = new GmailNotificationProvider({ from: CAST.google.b, getAccessToken: staticToken(token), fetch: world.fetch });
    await p.sendPollEmail({ to: CAST.google.b, subject: "Rewritten from", text: "x", html: "<p>x</p>" });
    const m = (await sentMail(world)).find((x) => x.subject === "Rewritten from")!;
    expect(m.from.address).toBe(CAST.google.a);
  });
});
