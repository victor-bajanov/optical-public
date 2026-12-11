import type { NotificationProvider, PollEmail } from "./notification-provider";
import type { DiffEmailRenderer, RenderOpts } from "../diff/diff-email-renderer";
import { GmailDiffRenderer } from "../diff/gmail-diff-renderer";
import type { ReplanEmailModel } from "../diff/email-model";
import { escText } from "../util/html-escape";

type TokenFetcher = (opts?: { forceRefresh?: boolean }) => Promise<string>;
type FromResolver = () => Promise<string>;
/** The one footer line on mail sent through a delegate's credential
 *  (delegated access, plan §4.7); null/undefined = no footer. */
export type FooterResolver = () => Promise<string | null | undefined>;

/** Appends `footer` as the last paragraph of a message: a blank line then the
 *  line in the text part, and an escaped small-print paragraph in the HTML
 *  part (before </body> when the HTML is a whole document). Shared with the
 *  Graph provider. */
export function withFooter(text: string, html: string, footer: string | null | undefined): { text: string; html: string } {
  if (!footer) return { text, html };
  const para = `<p style="font-size:12px;color:#5f6368">${escText(footer)}</p>`;
  const close = html.toLowerCase().lastIndexOf("</body>");
  return {
    text: `${text}\n\n${footer}`,
    html: close >= 0 ? `${html.slice(0, close)}${para}${html.slice(close)}` : `${html}${para}`,
  };
}

// Neutralize RFC822 header-injection: collapse CR/LF and other control chars
// that can terminate or fold a header from any value spliced into a header line.
// Covers \r, \n (and lone variants), NUL + the rest of C0, DEL, and the Unicode
// line separators U+2028/U+2029 that some MIME parsers fold as breaks.
export function headerValue(v: string): string {
  return v.replace(/[\r\n\x00-\x1F\x7F\u2028\u2029]+/g, " ").trim();
}

// RFC 2047 encoded-word encoding for non-ASCII header values. Header fields are
// ASCII-only; a raw-UTF-8 Subject is reinterpreted downstream as Latin-1 and
// re-encoded, producing mojibake (em-dash → "Ã¢Â€Â"). ASCII values pass through
// unchanged. Non-ASCII is chunked into <=45-byte UTF-8 groups (so each base64
// encoded-word stays within the 75-char limit), split on code-point boundaries,
// and folded with CRLF+space. Apply ONLY to phrase/text headers (Subject), never
// to an addr-spec — encoded-words are forbidden inside an address.
export function encodeHeaderWord(value: string): string {
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  const enc = new TextEncoder();
  const word = (bytes: number[]): string => {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return `=?UTF-8?B?${btoa(bin)}?=`;
  };
  const words: string[] = [];
  let buf: number[] = [];
  for (const ch of value) {
    const b = Array.from(enc.encode(ch));
    if (buf.length + b.length > 45) {
      words.push(word(buf));
      buf = [];
    }
    buf.push(...b);
  }
  if (buf.length) words.push(word(buf));
  return words.join("\r\n ");
}

// RFC 2045 §6.8: base64 body content is wrapped at 76 characters per line.
function foldBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

function base64UrlEncode(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  let s = "";
  for (const b of utf8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface GmailNotificationProviderOptions {
  // Static "From" address, or an async resolver invoked per send.
  from?: string;
  getFrom?: FromResolver;
  getAccessToken: TokenFetcher;
  fetch?: typeof fetch;
  renderer?: DiffEmailRenderer;
  /** Footer line resolved per send (delegated route only). */
  footer?: FooterResolver;
}

export type GmailSendAsStatus = "accepted" | "not_accepted" | "scope_missing";

/**
 * The Google mail-route probe (delegated access, plan §4.7 step 3): is
 * `address` a VERIFIED send-as alias of the token holder's Gmail account?
 * users.settings.sendAs.list under gmail.settings.basic. "accepted" only for
 * verificationStatus "accepted" (spike S2: Gmail keeps such a From; anything
 * else it rewrites to the account). 403 = the grant lacks the scope. A 401
 * refreshes once; any other failure throws (the caller leaves the stored
 * route alone).
 */
export async function gmailSendAsStatus(
  opts: { getAccessToken: TokenFetcher; fetch?: typeof fetch }, address: string,
): Promise<GmailSendAsStatus> {
  const fetchFn = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs";
  const get = async (forceRefresh?: boolean) =>
    fetchFn(url, { headers: { Authorization: `Bearer ${await opts.getAccessToken(forceRefresh ? { forceRefresh } : undefined)}` } });
  let res = await get();
  if (res.status === 401) res = await get(true);
  if (res.status === 403) return "scope_missing";
  if (!res.ok) throw new Error(`gmail_send_as_list_failed: ${res.status}`);
  const body = await res.json() as { sendAs?: Array<{ sendAsEmail?: string; verificationStatus?: string }> };
  const want = address.trim().toLowerCase();
  const hit = (body.sendAs ?? []).some((a) =>
    (a.sendAsEmail ?? "").trim().toLowerCase() === want && a.verificationStatus === "accepted");
  return hit ? "accepted" : "not_accepted";
}

export class GmailNotificationProvider implements NotificationProvider {
  private readonly getFrom: FromResolver;
  private readonly getAccessToken: TokenFetcher;
  private readonly fetchFn: typeof fetch;
  private readonly renderer: DiffEmailRenderer;
  private readonly footer?: FooterResolver;

  constructor(opts: GmailNotificationProviderOptions) {
    if (opts.getFrom) {
      this.getFrom = opts.getFrom;
    } else if (opts.from !== undefined) {
      const f = opts.from;
      this.getFrom = async () => f;
    } else {
      throw new Error("GmailNotificationProvider requires either `from` or `getFrom`");
    }
    this.getAccessToken = opts.getAccessToken;
    this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
    this.renderer = opts.renderer ?? new GmailDiffRenderer();
    this.footer = opts.footer;
  }

  async sendReplanNotification(to: string, model: ReplanEmailModel, opts: RenderOpts): Promise<void> {
    const { subject, plaintext, html } = this.renderer.render(model, opts);
    await this.sendMime(to, subject, plaintext, html);
  }

  async sendPollEmail(email: PollEmail): Promise<void> {
    await this.sendMime(email.to, email.subject, email.text, email.html, email.attachments);
  }

  private async sendMime(
    to: string,
    subject: string,
    plaintext: string,
    html: string,
    attachments?: PollEmail["attachments"],
  ): Promise<void> {
    const from = await this.getFrom();
    ({ text: plaintext, html } = withFooter(plaintext, html, await this.footer?.()));
    const altBoundary = `boundary_${crypto.randomUUID().replace(/-/g, "")}`;
    const alternativeLines = [
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      "",
      `--${altBoundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "",
      plaintext,
      `--${altBoundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "",
      html,
      `--${altBoundary}--`,
    ];

    // Only the booking-notice path (hidden invitees, T15) sends attachments
    // today, but this stays generic to PollEmail.attachments rather than
    // ICS-specific. multipart/mixed wraps the whole multipart/alternative as
    // its first part, then one part per attachment — the standard nested
    // shape for "text body + files".
    let bodyLines: string[];
    if (attachments?.length) {
      const mixedBoundary = `boundary_${crypto.randomUUID().replace(/-/g, "")}`;
      const attachmentParts = attachments.flatMap((a) => [
        `--${mixedBoundary}`,
        `Content-Type: ${a.mimeType}; name="${headerValue(a.filename)}"`,
        `Content-Disposition: attachment; filename="${headerValue(a.filename)}"`,
        "Content-Transfer-Encoding: base64",
        "",
        foldBase64(a.contentBase64),
      ]);
      bodyLines = [
        `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
        "",
        `--${mixedBoundary}`,
        ...alternativeLines,
        ...attachmentParts,
        `--${mixedBoundary}--`,
      ];
    } else {
      bodyLines = alternativeLines;
    }

    const rfc822 = [
      `From: ${headerValue(from)}`,
      `To: ${headerValue(to)}`,
      `Subject: ${encodeHeaderWord(headerValue(subject))}`,
      "MIME-Version: 1.0",
      ...bodyLines,
    ].join("\r\n");
    let token = await this.getAccessToken();
    const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
    let res = await this.fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ raw: base64UrlEncode(rfc822) }),
    });
    if (res.status === 401) {
      token = await this.getAccessToken({ forceRefresh: true });
      res = await this.fetchFn(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ raw: base64UrlEncode(rfc822) }),
      });
    }
    if (!res.ok) throw new Error(`Gmail send failed: ${res.status} ${await res.text()}`);
  }
}
