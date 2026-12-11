import type { NotificationProvider, PollEmail } from "./notification-provider";
import type { DiffEmailRenderer, RenderOpts } from "../diff/diff-email-renderer";
import { GmailDiffRenderer } from "../diff/gmail-diff-renderer";
import type { ReplanEmailModel } from "../diff/email-model";
import { withFooter, type FooterResolver } from "./gmail-notification-provider";

type TokenFetcher = (opts?: { forceRefresh?: boolean }) => Promise<string>;

/** Graph refused to send with message.from = someone else (delegated access,
 *  decision 28): 403 ErrorSendAsDenied (no Send As / Send on Behalf grant
 *  yet), or 404 ErrorItemNotFound (seen in spike S3 for a mailbox the token
 *  can't send for). Either way the delegate has no mail route as the
 *  principal. Carries no address. */
export class SendAsDeniedError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`send_as_denied: ${status} ${code}`);
    this.name = "SendAsDeniedError";
  }
}

const SEND_AS_DENIED: ReadonlyArray<readonly [number, string]> = [[403, "ErrorSendAsDenied"], [404, "ErrorItemNotFound"]];

export interface MicrosoftGraphNotificationProviderOptions {
  getAccessToken: TokenFetcher;
  fetch?: typeof fetch;
  renderer?: DiffEmailRenderer;
  /** Delegated route: the address to send AS (message.from), resolved per
   *  send; null/undefined sends from the token holder's own mailbox. */
  from?: () => Promise<string | null | undefined>;
  /** A send with `from` set was refused as SendAsDeniedError. When given, it
   *  is awaited and the message is re-sent once with no from (the delegate's
   *  own mailbox); without it the error is thrown. */
  onSendAsDenied?: (e: SendAsDeniedError) => Promise<void>;
  /** A send with `from` set was accepted. */
  onSendAsAccepted?: () => Promise<void>;
  /** Footer line resolved per send (delegated route only). */
  footer?: FooterResolver;
  /** Default true. The route probe passes false. */
  saveToSentItems?: boolean;
}

export class MicrosoftGraphNotificationProvider implements NotificationProvider {
  private readonly getAccessToken: TokenFetcher;
  private readonly fetchFn: typeof fetch;
  private readonly renderer: DiffEmailRenderer;
  private readonly opts: MicrosoftGraphNotificationProviderOptions;

  constructor(opts: MicrosoftGraphNotificationProviderOptions) {
    this.opts = opts;
    this.getAccessToken = opts.getAccessToken;
    this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
    // The renderer is transport-agnostic despite the Gmail name — same
    // subject/plaintext/html triple either way.
    this.renderer = opts.renderer ?? new GmailDiffRenderer();
  }

  async sendReplanNotification(to: string, model: ReplanEmailModel, opts: RenderOpts): Promise<void> {
    const { subject, plaintext, html } = this.renderer.render(model, opts);
    await this.sendMail(to, subject, plaintext, html);
  }

  async sendPollEmail(email: PollEmail): Promise<void> {
    // Graph takes attachments inline on the message (fileAttachment, base64
    // contentBytes) — no MIME assembly needed, unlike the Gmail provider.
    const attachments = email.attachments?.length
      ? email.attachments.map((a) => ({
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: a.filename,
          contentType: a.mimeType,
          contentBytes: a.contentBase64,
        }))
      : undefined;
    await this.sendMail(email.to, email.subject, email.text, email.html, attachments);
  }

  private async sendMail(
    to: string, subject: string, plaintext: string, html: string,
    attachments?: Array<Record<string, string>>,
  ): Promise<void> {
    ({ text: plaintext, html } = withFooter(plaintext, html, await this.opts.footer?.()));
    // The JSON `message` body's contentType is single-valued (Text XOR
    // HTML) — POST /me/sendMail also accepts a base64-encoded raw MIME
    // message (which CAN carry multipart/alternative, like Gmail's raw
    // send), but that's a deliberate follow-up, not this path. Every caller
    // today supplies both plaintext and html (RenderedEmail / PollEmail make
    // both required), so this just prefers the richer HTML rendering and
    // drops plaintext, matching the Gmail provider's visual result. The
    // empty-html branch exists so a future or defensive text-only caller is
    // never sent with contentType: "HTML" — most clients render bare
    // newlines in an HTML body as nothing, collapsing multi-line plaintext
    // onto one line.
    const body = html
      ? { contentType: "HTML", content: html }
      : { contentType: "Text", content: plaintext };
    const payload = (from: string | null | undefined) => JSON.stringify({
      message: {
        subject,
        body,
        toRecipients: [{ emailAddress: { address: to } }],
        // Decision 28: the delegate's own /me/sendMail with from = the
        // principal (Send As shows the principal, Send on Behalf shows
        // "<delegate> on behalf of <principal>"). /users/{principal}/sendMail
        // is 404 even with Send on Behalf granted (spike S3).
        ...(from ? { from: { emailAddress: { address: from } } } : {}),
        ...(attachments ? { attachments } : {}),
      },
      saveToSentItems: this.opts.saveToSentItems ?? true,
    });
    const url = "https://graph.microsoft.com/v1.0/me/sendMail";
    const post = async (from: string | null | undefined) => {
      const send = (token: string) => this.fetchFn(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: payload(from),
      });
      let res = await send(await this.getAccessToken());
      if (res.status === 401) res = await send(await this.getAccessToken({ forceRefresh: true }));
      return res;
    };
    const from = await this.opts.from?.();
    let res = await post(from);
    if (from && !res.ok) {
      const text = await res.text();
      const denied = sendAsDenial(res.status, text);
      if (!denied) throw new Error(`Graph sendMail failed: ${res.status} ${text}`);
      if (!this.opts.onSendAsDenied) throw denied;
      await this.opts.onSendAsDenied(denied);
      res = await post(null);
    } else if (from) {
      await this.opts.onSendAsAccepted?.();
    }
    if (!res.ok) throw new Error(`Graph sendMail failed: ${res.status} ${await res.text()}`);
  }
}

function sendAsDenial(status: number, text: string): SendAsDeniedError | null {
  let code = "";
  try {
    code = String((JSON.parse(text) as { error?: { code?: unknown } }).error?.code ?? "");
  } catch { /* not JSON: not a send-as denial */ }
  return SEND_AS_DENIED.some(([s, c]) => s === status && c === code) ? new SendAsDeniedError(status, code) : null;
}
