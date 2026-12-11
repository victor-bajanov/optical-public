import { describe, it, expect, vi } from "vitest";
import { MicrosoftGraphNotificationProvider, SendAsDeniedError } from "../../src/providers/microsoft-graph-notification-provider";
import type { DiffEmailRenderer } from "../../src/diff/diff-email-renderer";

const renderer: DiffEmailRenderer = {
  render: () => ({ subject: "Your plan — updated", plaintext: "plain", html: "<b>html</b>" }),
};

describe("MicrosoftGraphNotificationProvider", () => {
  it("sends the rendered replan email via Graph sendMail", async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: fetchFn as unknown as typeof fetch, renderer,
    });
    await p.sendReplanNotification("to@x.com", {} as never, {} as never);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      message: {
        subject: "Your plan — updated",
        body: { contentType: "HTML", content: "<b>html</b>" },
        toRecipients: [{ emailAddress: { address: "to@x.com" } }],
      },
      saveToSentItems: true,
    });
  });

  it("retries once on 401 and throws on other failures", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(new Response("nope", { status: 400 }));
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: fetchFn as unknown as typeof fetch, renderer,
    });
    await expect(p.sendReplanNotification("to@x.com", {} as never, {} as never)).rejects.toThrow("Graph sendMail failed: 400");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("MicrosoftGraphNotificationProvider sendPollEmail", () => {
  function make(fetchFn: ReturnType<typeof vi.fn>) {
    return new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: fetchFn as unknown as typeof fetch, renderer,
    });
  }

  it("sends a pre-rendered poll email via Graph sendMail as HTML", async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    await make(fetchFn).sendPollEmail({ to: "inv@x.com", subject: "Poll: sync", text: "plain", html: "<p>hi</p>" });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    const body = JSON.parse(init.body as string);
    expect(body.message.subject).toBe("Poll: sync");
    expect(body.message.body).toEqual({ contentType: "HTML", content: "<p>hi</p>" });
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: "inv@x.com" } }]);
    expect(body.message.attachments).toBeUndefined();
  });

  it("maps attachments to Graph fileAttachment entries (ICS booking notice)", async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    await make(fetchFn).sendPollEmail({
      to: "hidden@x.com", subject: "Booked", text: "t", html: "<p>h</p>",
      attachments: [{ filename: "invite.ics", mimeType: "text/calendar", contentBase64: "QkVHSU4=" }],
    });
    const body = JSON.parse(fetchFn.mock.calls[0]![1].body as string);
    expect(body.message.attachments).toEqual([{
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: "invite.ics", contentType: "text/calendar", contentBytes: "QkVHSU4=",
    }]);
  });

  it("retries once on 401 and throws on other failures", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(new Response("nope", { status: 400 }));
    await expect(make(fetchFn).sendPollEmail({ to: "a@x.com", subject: "s", text: "t", html: "h" }))
      .rejects.toThrow("Graph sendMail failed: 400");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("falls back to a plaintext contentType when no HTML body is supplied — never mislabels plaintext as HTML", async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    await make(fetchFn).sendPollEmail({ to: "text-only@x.com", subject: "Poll: sync", text: "plain only", html: "" });
    const body = JSON.parse(fetchFn.mock.calls[0]![1].body as string);
    expect(body.message.body).toEqual({ contentType: "Text", content: "plain only" });
  });
});

// Delegated access (plan §4.7, decision 28): mail as the principal goes
// through the delegate's own mailbox, POST /me/sendMail with message.from =
// the principal. 403 ErrorSendAsDenied or 404 ErrorItemNotFound mean "no mail
// route": a typed SendAsDeniedError, or, with onSendAsDenied, a re-send from
// the delegate's own mailbox.
describe("MicrosoftGraphNotificationProvider send-as (delegated route)", () => {
  const MAIL = { to: "exec@contoso.com", subject: "S", text: "t", html: "<p>h</p>" };
  const graphError = (status: number, code: string) =>
    new Response(JSON.stringify({ error: { code, message: "m" } }), { status });
  const bodies = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string));

  it("sets message.from to the principal on /me/sendMail and reports accepted", async () => {
    const f = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    const accepted = vi.fn(async () => {});
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch,
      from: async () => "exec@contoso.com", onSendAsAccepted: accepted,
    });
    await p.sendPollEmail(MAIL);
    expect((f.mock.calls[0] as unknown[])[0]).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(bodies(f)[0].message.from).toEqual({ emailAddress: { address: "exec@contoso.com" } });
    expect(accepted).toHaveBeenCalledOnce();
  });

  for (const [status, code] of [[403, "ErrorSendAsDenied"], [404, "ErrorItemNotFound"]] as const) {
    it(`${status} ${code} without a fallback throws SendAsDeniedError`, async () => {
      const f = vi.fn().mockResolvedValueOnce(graphError(status, code));
      const p = new MicrosoftGraphNotificationProvider({
        getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch, from: async () => "exec@contoso.com",
      });
      const err = await p.sendPollEmail(MAIL).catch((e) => e);
      expect(err).toBeInstanceOf(SendAsDeniedError);
      expect(err).toMatchObject({ status, code });
    });

    it(`${status} ${code} with onSendAsDenied: callback, then one re-send with no from`, async () => {
      const f = vi.fn().mockResolvedValueOnce(graphError(status, code)).mockResolvedValueOnce(new Response(null, { status: 202 }));
      const denied = vi.fn(async () => {});
      const accepted = vi.fn(async () => {});
      const p = new MicrosoftGraphNotificationProvider({
        getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch,
        from: async () => "exec@contoso.com", onSendAsDenied: denied, onSendAsAccepted: accepted,
      });
      await p.sendPollEmail(MAIL);
      expect(denied).toHaveBeenCalledOnce();
      expect(accepted).not.toHaveBeenCalled();
      expect(f).toHaveBeenCalledTimes(2);
      expect(bodies(f)[1].message.from).toBeUndefined();
      expect(bodies(f)[1].message.toRecipients).toEqual([{ emailAddress: { address: "exec@contoso.com" } }]);
    });
  }

  it("a 403 with another code is an ordinary failure, not a send-as denial", async () => {
    const f = vi.fn().mockResolvedValueOnce(graphError(403, "ErrorAccessDenied"));
    const denied = vi.fn(async () => {});
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch, from: async () => "exec@contoso.com", onSendAsDenied: denied,
    });
    const err = await p.sendPollEmail(MAIL).catch((e) => e);
    expect(err).not.toBeInstanceOf(SendAsDeniedError);
    expect(String(err)).toContain("Graph sendMail failed: 403");
    expect(denied).not.toHaveBeenCalled();
  });

  it("a 404 ErrorItemNotFound with no from set is an ordinary failure", async () => {
    const f = vi.fn().mockResolvedValueOnce(graphError(404, "ErrorItemNotFound"));
    const p = new MicrosoftGraphNotificationProvider({ getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch });
    expect(await p.sendPollEmail(MAIL).catch((e) => e)).not.toBeInstanceOf(SendAsDeniedError);
  });

  it("a null from sends from the token holder; footer appended (escaped in HTML); saveToSentItems settable", async () => {
    const f = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }));
    const p = new MicrosoftGraphNotificationProvider({
      getAccessToken: async () => "tok", fetch: f as unknown as typeof fetch, from: async () => null,
      footer: async () => "Sent by Optical for a via <b>", saveToSentItems: false,
    });
    await p.sendPollEmail(MAIL);
    const b = bodies(f)[0];
    expect(b.message.from).toBeUndefined();
    expect(b.saveToSentItems).toBe(false);
    expect(b.message.body.content).toBe("<p>h</p><p style=\"font-size:12px;color:#5f6368\">Sent by Optical for a via &lt;b&gt;</p>");
  });
});
