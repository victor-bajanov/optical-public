const CONTROL = /[\r\n\x00-\x1F\x7F\u2028\u2029]/g;

/** Outside text (an address, an op label) placed in a mail line: each
 *  control character, CR/LF and the Unicode line and paragraph separators
 *  becomes one space, so the text can't break the line. One space per
 *  character (runs are not collapsed) and no trim: callers trim where they
 *  need to. (gmail-notification-provider's headerValue collapses runs for
 *  MIME headers; it is a different rule on purpose.) */
export function flattenControl(s: string): string {
  return s.replace(CONTROL, " ");
}
