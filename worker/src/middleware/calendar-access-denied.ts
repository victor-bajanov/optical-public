// worker/src/middleware/calendar-access-denied.ts
// Delegated access, the operational signal on API paths (plan
// internal design notes §4.3, §4.5): a provider call made
// under a principal's DELEGATED route throws CalendarAccessDeniedError, stamped
// with the pair the provider was built for, when the provider refuses the
// principal's calendar (403/404). Mapped here once for every /v1 route rather
// than per handler: Hono's compose turns a handler's throw into the error
// response and records it on `c.error`, which this middleware (registered on
// v1 ahead of every route) inspects after next(). A handler that catches
// errors itself (resolve) asks accessLostResponse directly, so the two share
// one mapping. Either way the error goes to delegations/access-denied.ts
// handleDelegatedDenial, the one handler every path uses: the stamped pair is
// re-verified once, live (the error alone never flips a row). Access really
// gone -> the row is access_lost, the channel that delegate armed on the
// principal is released, and the answer is 409 delegation_access_lost.
// Still writable, unverified, an unstamped error (an own route) or the flag
// off -> the response is left exactly as it was.
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { handleDelegatedDenial } from "../delegations/access-denied";

/** The 409 delegation_access_lost answer for `err` when it is a delegated
 *  access denial whose live re-verify says the access is gone; otherwise
 *  null and the caller answers as it would have. Never throws. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any route's context
export async function accessLostResponse<E extends { Bindings: Env }>(c: Context<E, any, any>, err: unknown): Promise<Response | null> {
  if ((await handleDelegatedDenial(c.env, err)) !== "lost") return null;
  return c.json({ error: "delegation_access_lost" as const }, 409);
}

export const mapCalendarAccessDenied: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  if (!c.error) return;
  const lost = await accessLostResponse(c, c.error);
  if (!lost) return;
  c.res = undefined;
  c.res = lost;
};
