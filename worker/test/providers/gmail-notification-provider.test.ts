import { describe, it, expect, vi } from "vitest";
import { GmailNotificationProvider, gmailSendAsStatus } from "../../src/providers/gmail-notification-provider";
import type { ReplanEmailModel } from "../../src/diff/email-model";

function decodeRfc2047(s: string): string {
  const words = s.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? [];
  let out = "";
  for (const w of words) {
    const b64 = w.replace(/^=\?UTF-8\?B\?/, "").replace(/\?=$/, "");
    const bin = atob(b64);
    out += new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  return out;
}

const model: ReplanEmailModel = {
  tz: "Australia/Sydney",
  window: { start: "2026-06-14T14:00:00Z", end: "2026-06-21T14:00:00Z" },
  trigger: { kind: "webhook", inviteTitle: "Client call" },
  isEmpty: false,
  days: [{ date: "2026-06-15",
    before: [{ title: "BAS prep", start: "2026-06-15T01:30:00.000Z", end: "2026-06-15T03:30:00.000Z", role: "moved-from" }],
    after: [{ title: "BAS prep", start: "2026-06-15T04:45:00.000Z", end: "2026-06-15T06:45:00.000Z", role: "moved-to", movedFrom: "2026-06-15T01:30:00.000Z" }] }],
  dropped: [],
  warnings: [],
};

describe("GmailNotificationProvider", () => {
  it("renders the model and POSTs a multipart RFC822 to gmail.send", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toContain("gmail/v1/users/me/messages/send");
      const body = JSON.parse((init?.body as string) ?? "{}");
      const decoded = atob(body.raw.replace(/-/g, "+").replace(/_/g, "/"));
      expect(decoded).toContain("To: user@example.com");
      expect(decoded).toContain('Subject: Scheduler: replan for invite "Client call"');
      expect(decoded).toContain("Content-Type: multipart/alternative");
      expect(decoded).toContain("text/plain");
      expect(decoded).toContain("text/html");
      expect(decoded).toContain("BAS prep");
      expect(decoded).toContain("2:45 PM");
      return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
    });
    const p = new GmailNotificationProvider({
      from: "scheduler@example.com",
      getAccessToken: async () => "t",
      fetch: fetchFn as unknown as typeof fetch,
    });
    await p.sendReplanNotification("user@example.com", model, { acceptUrl: "https://s/x", planHash: "abc1234def" });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("RFC 2047-encodes a Subject containing non-ASCII so it round-trips", async () => {
    const unicodeModel: ReplanEmailModel = {
      ...model,
      trigger: { kind: "webhook", inviteTitle: "Q3 Goals Agent — read the Planner-version design" },
    };
    let decodedRfc822 = "";
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? "{}");
      decodedRfc822 = atob(body.raw.replace(/-/g, "+").replace(/_/g, "/"));
      return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
    });
    const p = new GmailNotificationProvider({
      from: "scheduler@example.com",
      getAccessToken: async () => "t",
      fetch: fetchFn as unknown as typeof fetch,
    });
    await p.sendReplanNotification("user@example.com", unicodeModel, { acceptUrl: "https://s/x", planHash: "abc1234def" });

    // The raw em-dash bytes must NOT appear unencoded in the Subject header.
    const subjectLine = decodedRfc822.split("\r\n").find((l) => l.startsWith("Subject:")) ?? "";
    expect(subjectLine).toContain("=?UTF-8?B?");
    // The encoded-words decode back to the original title.
    expect(decodeRfc2047(decodedRfc822)).toContain("Q3 Goals Agent — read the Planner-version design");
  });

  it("wraps the alternative body in multipart/mixed and attaches a file when sendPollEmail carries attachments", async () => {
    const icsBody = "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n";
    const icsBase64 = btoa(icsBody);
    let decodedRfc822 = "";
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? "{}");
      decodedRfc822 = atob(body.raw.replace(/-/g, "+").replace(/_/g, "/"));
      return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
    });
    const p = new GmailNotificationProvider({
      from: "scheduler@example.com",
      getAccessToken: async () => "t",
      fetch: fetchFn as unknown as typeof fetch,
    });

    await p.sendPollEmail({
      to: "invitee@example.com",
      subject: "Booked: Q3 planning sync",
      text: "Booked.",
      html: "<p>Booked.</p>",
      attachments: [{ filename: "invite.ics", mimeType: "text/calendar; method=PUBLISH", contentBase64: icsBase64 }],
    });

    expect(decodedRfc822).toContain("Content-Type: multipart/mixed");
    // The text/html alternative still rides inside the mixed envelope.
    expect(decodedRfc822).toContain("Content-Type: multipart/alternative");
    expect(decodedRfc822).toContain("Booked.");
    expect(decodedRfc822).toContain('Content-Disposition: attachment; filename="invite.ics"');
    expect(decodedRfc822).toContain("Content-Type: text/calendar; method=PUBLISH");
    expect(decodedRfc822).toContain("Content-Transfer-Encoding: base64");

    // The attachment's base64 body decodes back to the original ICS bytes.
    const afterHeader = decodedRfc822.split("Content-Transfer-Encoding: base64\r\n\r\n")[1]!;
    const attachmentB64 = afterHeader.split(/\r\n--/)[0]!.replace(/\r\n/g, "");
    expect(atob(attachmentB64)).toBe(icsBody);
  });

  it("still sends a plain multipart/alternative (no multipart/mixed) when no attachments are given", async () => {
    let decodedRfc822 = "";
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? "{}");
      decodedRfc822 = atob(body.raw.replace(/-/g, "+").replace(/_/g, "/"));
      return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
    });
    const p = new GmailNotificationProvider({
      from: "scheduler@example.com",
      getAccessToken: async () => "t",
      fetch: fetchFn as unknown as typeof fetch,
    });

    await p.sendPollEmail({ to: "invitee@example.com", subject: "Reminder", text: "plain", html: "<p>html</p>" });

    expect(decodedRfc822).not.toContain("multipart/mixed");
    expect(decodedRfc822).toContain("Content-Type: multipart/alternative");
  });
});

// Delegated access (plan §4.7, card T7): mail sent through a delegate's
// credential carries one footer line, and the send-as alias list is the
// Google mail-route probe (settings.sendAs.list).
describe("GmailNotificationProvider footer (delegated route)", () => {
  function capture() {
    let raw = "";
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? "{}");
      const bin = atob(body.raw.replace(/-/g, "+").replace(/_/g, "/"));
      raw = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
      return new Response("{}", { status: 200 });
    });
    return { fetchFn, raw: () => raw };
  }

  it("appends the footer to the text part and, escaped, to the HTML part", async () => {
    const cap = capture();
    const p = new GmailNotificationProvider({
      from: "exec@org", getAccessToken: async () => "t", fetch: cap.fetchFn as unknown as typeof fetch,
      footer: async () => "Sent by Optical for exec@org via <asst>@org",
    });
    await p.sendPollEmail({ to: "x@y", subject: "S", text: "body text", html: "<html><body><p>hi</p></body></html>" });
    const raw = cap.raw();
    expect(raw).toContain("body text\n\nSent by Optical for exec@org via <asst>@org");
    expect(raw).toContain("Sent by Optical for exec@org via &lt;asst&gt;@org</p></body></html>");
  });

  it("no footer option (or a null footer) leaves the message unchanged", async () => {
    const cap = capture();
    const p = new GmailNotificationProvider({
      from: "a@b", getAccessToken: async () => "t", fetch: cap.fetchFn as unknown as typeof fetch, footer: async () => null,
    });
    await p.sendPollEmail({ to: "x@y", subject: "S", text: "body text", html: "<p>hi</p>" });
    expect(cap.raw()).not.toContain("Sent by Optical");
  });
});

describe("gmailSendAsStatus (settings.sendAs.list)", () => {
  const list = (entries: unknown[], status = 200) =>
    vi.fn(async () => new Response(JSON.stringify({ sendAs: entries }), { status }));

  it("an accepted alias for the address -> accepted (case-insensitive)", async () => {
    const f = list([{ sendAsEmail: "asst@org", verificationStatus: "accepted", isPrimary: true },
      { sendAsEmail: "Exec@Org", verificationStatus: "accepted" }]);
    expect(await gmailSendAsStatus({ getAccessToken: async () => "t", fetch: f as unknown as typeof fetch }, "exec@org"))
      .toBe("accepted");
    expect((f.mock.calls[0] as unknown[])[0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs");
  });

  it("missing or pending -> not_accepted", async () => {
    const pending = list([{ sendAsEmail: "exec@org", verificationStatus: "pending" }]);
    expect(await gmailSendAsStatus({ getAccessToken: async () => "t", fetch: pending as unknown as typeof fetch }, "exec@org"))
      .toBe("not_accepted");
    const missing = list([{ sendAsEmail: "asst@org", verificationStatus: "accepted" }]);
    expect(await gmailSendAsStatus({ getAccessToken: async () => "t", fetch: missing as unknown as typeof fetch }, "exec@org"))
      .toBe("not_accepted");
  });

  it("403 (gmail.settings.basic not granted) -> scope_missing", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 403 }));
    expect(await gmailSendAsStatus({ getAccessToken: async () => "t", fetch: f as unknown as typeof fetch }, "exec@org"))
      .toBe("scope_missing");
  });

  it("401 refreshes once; any other failure throws", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(new Response("", { status: 500 }));
    const tokens: Array<boolean | undefined> = [];
    await expect(gmailSendAsStatus({
      getAccessToken: async (o) => { tokens.push(o?.forceRefresh); return "t"; }, fetch: f as unknown as typeof fetch,
    }, "exec@org")).rejects.toThrow("gmail_send_as_list_failed: 500");
    expect(tokens).toEqual([undefined, true]);
  });
});

describe("replan email for an owner other than the recipient (delegated access)", () => {
  it("forOwner names the owner in the text and HTML; absent, the copy is unchanged", async () => {
    const { GmailDiffRenderer } = await import("../../src/diff/gmail-diff-renderer");
    const r = new GmailDiffRenderer();
    const m = { ...model, trigger: "api" as const };
    const withOwner = r.render(m, { acceptUrl: "https://s/x", planHash: "abc1234def", forOwner: "exec@org" });
    expect(withOwner.plaintext).toContain("exec@org");
    expect(withOwner.html).toContain("exec@org");
    const plain = r.render(m, { acceptUrl: "https://s/x", planHash: "abc1234def" });
    expect(plain.plaintext).not.toContain("exec@org");
    expect(plain.plaintext).toContain("An AI agent connected to your Optical account asked to apply this plan to your calendar.");
  });
});
