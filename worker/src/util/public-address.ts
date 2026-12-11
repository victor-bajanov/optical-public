/** The address rule for the two PUBLIC forms (booking-page claim, poll guest
 *  join), SR-32. Both used a loose regex that excluded whitespace and
 *  `<>"',;` but admitted C0/C1 controls, zero-width and bidi characters and
 *  any non-ASCII — `.trim()` strips none of the zero-width or bidi ones — so
 *  an address like `x@evil.com\u0001` was stored as typed and handed to the
 *  calendar provider as an attendee.
 *
 *  Deliberately narrower than RFC 5321/6531: printable ASCII only, so IDN and
 *  EAI addresses, quoted local parts and IP-literal domains are refused. The
 *  organiser's invitee path (`z.string().email()`) already refuses those, so
 *  all three entry points agree. `<>"',;` and space stay refused (by omission
 *  from the local-part alphabet): the address is embedded in an event
 *  description as `<${email}>`, and `,`/`;` are address-list separators. */
export const MAX_PUBLIC_ADDRESS_LENGTH = 254;

const MIN_PUBLIC_ADDRESS_LENGTH = 6; // a@b.co
const MAX_LOCAL_LENGTH = 64;
const MAX_DOMAIN_LENGTH = 253;
/** Dot-atom: atext runs separated by single dots (no leading, trailing or
 *  doubled dot). atext minus `'`, which RFC 5322 allows but the event
 *  description and downstream quoting do not want. */
const LOCAL_RE = /^[A-Za-z0-9!#$%&*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&*+/=?^_`{|}~-]+)*$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const TLD_RE = /^[A-Za-z]{2,63}$/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;

/** The address a public form may submit: trimmed, printable ASCII only, one
 *  '@', a dot-atom local part without ' or ", a hostname domain with an
 *  alphabetic TLD. Returns the trimmed address, or null. Case is kept
 *  (callers that compare lower-case, as the join route does, lower it). */
export function parsePublicAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s.length < MIN_PUBLIC_ADDRESS_LENGTH || s.length > MAX_PUBLIC_ADDRESS_LENGTH) return null;
  // Every code unit printable ASCII (0x21..0x7E): refuses every C0/C1
  // control, DEL, space, NBSP, zero-width and bidi characters and any
  // non-ASCII letter, wherever they sit.
  if (!PRINTABLE_ASCII_RE.test(s)) return null;
  const at = s.indexOf("@");
  if (at < 0 || s.indexOf("@", at + 1) >= 0) return null;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (local.length === 0 || local.length > MAX_LOCAL_LENGTH || !LOCAL_RE.test(local)) return null;
  if (domain.length === 0 || domain.length > MAX_DOMAIN_LENGTH) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => LABEL_RE.test(l))) return null;
  if (!TLD_RE.test(labels[labels.length - 1]!)) return null;
  return s;
}
