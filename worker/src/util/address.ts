/** An address (subject, sign-in address, calendar target, header value) as
 *  delegated access compares it: trimmed and lower-cased. */
export function normaliseAddress(a: string): string {
  return a.trim().toLowerCase();
}
