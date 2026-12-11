/** One console.log line holding a JSON object, `msg` first and then the
 *  fields in order (the delegation modules' log shape). Callers pass no
 *  address or subject. */
export function log(msg: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ msg, ...fields }));
}
