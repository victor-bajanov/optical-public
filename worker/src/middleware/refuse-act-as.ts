// worker/src/middleware/refuse-act-as.ts
// Delegated access, the act-as request header (plan
// internal design notes §4.4, decisions 21 and 24).
import type { Context } from "hono";
import { isActorAddress } from "../delegations/discover";

/** The request header that names whose calendar a /v1 call works on. */
export const ACT_AS_HEADER = "Optical-On-Behalf-Of";
/** The response header every act-as response carries: the owner acted for. */
export const ACTING_FOR_HEADER = "Optical-Acting-For";

/** How an op that only ever works on the caller refuses a header naming
 *  anyone else: whoami and listActAs describe the caller (400 invalid_header);
 *  deleteAccount and getCalendarAccessToken act on the caller's own account
 *  or credential and refuse act-as outright (403 act_as_not_allowed). */
export type SelfOnlyRefusal = "invalid_header" | "act_as_not_allowed";

type HeaderCtx = { req: { header(name: string): string | undefined } };

/** The raw Optical-On-Behalf-Of value, or undefined when absent. */
export function actAsHeaderValue(c: HeaderCtx): string | undefined {
  return c.req.header(ACT_AS_HEADER);
}

/** null when the request names nobody but `actor` (no header, or the actor's
 *  subject or current sign-in address in any case, padded: isActorAddress);
 *  otherwise the refusal response. Same answer with the flag on or off: these
 *  ops never act for anyone. */
export async function refuseActAs(
  c: Context<any>, actor: string, refusal: SelfOnlyRefusal,
): Promise<Response | null> {
  const raw = actAsHeaderValue(c);
  if (raw === undefined || (await isActorAddress(c.env.DB, actor, raw))) return null;
  if (refusal === "act_as_not_allowed") return c.json({ error: "act_as_not_allowed" }, 403);
  return c.json({
    error: "invalid_header",
    detail: "This operation describes the caller only; omit Optical-On-Behalf-Of or send your own address.",
  }, 400);
}
