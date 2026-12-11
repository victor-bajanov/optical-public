// worker/src/handlers/whoami.ts
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { requireOwner } from "../middleware/owner-gate";
import { getHomeTz } from "../db/users";
import { getSubjectProvider } from "../auth/identity-store";
import { delegationEnabled } from "../auth/credential-route";
import { listForDelegateWithAddresses, listForPrincipalWithAddresses } from "../db/delegations";
import { untrusted } from "../schema/untrusted";

const DelegationStatus = z.enum(["active", "access_lost"]).describe(
  "'active': the calendar is shared with permission to make changes, so acting works; 'access_lost': that sharing is gone (see listActAs).",
);

const ActAs = z.object({
  can_act_for: z.array(z.object({
    owner: untrusted(z.string().describe("The owner's current address: name it in Optical-On-Behalf-Of to act for them.")),
    status: DelegationStatus,
  })).describe("Owners whose calendars the caller can act for (or could, before access was lost), by owner. Once non-empty, every call must name its owner in Optical-On-Behalf-Of (the caller's own address for their own calendar)."),
  acting_for_me: z.array(z.object({
    actor: untrusted(z.string().describe("An assistant's address.")),
    status: DelegationStatus,
  })).describe("Assistants who can act for the caller, oldest first."),
}).describe(
  "Delegated access, short form (present only where DELEGATION_ENABLED is on): the same entries listActAs returns, without its refresh from the provider. Call listActAs for details.",
);

/** whoami's act_as: listActAs's rows, read as stored (no provider call), one
 *  read per direction with the addresses resolved in it. */
async function actAsSummary(db: D1Database, caller: string): Promise<z.infer<typeof ActAs>> {
  const [mine, theirs] = await Promise.all([listForDelegateWithAddresses(db, caller), listForPrincipalWithAddresses(db, caller)]);
  return {
    can_act_for: mine.map((r) => ({ owner: r.address, status: r.status })),
    acting_for_me: theirs.map((r) => ({ actor: r.address, status: r.status })),
  };
}

export function mountWhoamiRoute(v1: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>) {
  const route = createRoute({
    method: "get", path: "/whoami", operationId: "whoami",
    summary: "The caller's own identity and effective timezone.",
    description: "Return the bearer subject's email, effective home timezone (their configured home_tz, else the instance default SCHEDULER_TZ), and connected calendar provider; where delegated access is on, also act_as: whose calendars the caller can act for and who can act for theirs. Describes the caller only: an Optical-On-Behalf-Of header naming anyone else is 400 invalid_header.",
    security: [{ BearerAuth: [] }],
    responses: {
      200: { content: { "application/json": { schema: z.object({ email: z.string().describe("The caller's email — the bearer token's subject."), home_tz: z.string().describe("The caller's effective home timezone (their configured home_tz, else the instance default SCHEDULER_TZ)."), provider: z.enum(["google", "microsoft"]).describe("The caller's connected calendar/identity provider (same lookup calendar-access-token.ts uses; defaults to google for a subject with no identity_tokens row)."), act_as: ActAs.optional() }) } }, description: "Caller identity" },
      400: { content: { "application/json": { schema: z.object({ error: z.string(), detail: z.string().optional().describe("Human-readable detail; not machine-readable.") }) } }, description: "invalid_header: an Optical-On-Behalf-Of header named someone other than the caller. whoami describes the caller only; omit the header or send your own address." },
      401: { content: { "application/json": { schema: z.object({ error: z.string() }) } }, description: "Missing/invalid bearer" },
      403: { content: { "application/json": { schema: z.object({ error: z.string() }) } }, description: "Token carries no subject" },
    },
  });
  v1.openapi(route, async (c) => {
    // Describes the caller only: a header naming anyone else is 400
    // invalid_header, and the op is exempt from owner_required.
    const owner = await requireOwner(c, { selfOnly: "invalid_header" });
    if (owner instanceof Response) return owner as any;
    const [home_tz, provider] = await Promise.all([
      getHomeTz(c.env.DB, owner, c.env.SCHEDULER_TZ),
      getSubjectProvider(c.env, owner),
    ]);
    if (!delegationEnabled(c.env)) return c.json({ email: owner, home_tz, provider }, 200);
    return c.json({ email: owner, home_tz, provider, act_as: await actAsSummary(c.env.DB, owner) }, 200);
  });
}
