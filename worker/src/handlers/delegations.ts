// worker/src/handlers/delegations.ts
// Delegated access (plan internal design notes §4.5,
// decision 24 naming): GET /v1/act-as, listActAs. The only delegation op:
// there is no create, approve or revoke in Optical (decision 1), the
// provider's calendar sharing is the delegation and this lists Optical's
// mirror of it, whose existing rows are refreshed from the caller's own
// calendar list first. The listing never creates a pair (decision 31): the
// first act-as request naming an owner does.
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { mountOwnerGateWith } from "../middleware/owner-gate";
import { delegationEnabled, resolveCredentialRoute } from "../auth/credential-route";
import { IdentityCredentialMissingError, readStoredGrant } from "../auth/identity-store";
import { grantHasDelegationScopes } from "../auth/scope-check";
import { listForDelegateWithAddresses, listForPrincipalWithAddresses, type DelegationRow } from "../db/delegations";
import { refreshListing } from "../delegations/discover";
import { probeMailRoute } from "../delegations/mail-route-probe";
import { providerTraits } from "../providers/provider-traits";
import { isProviderName } from "../providers/provider-name";

// Card T7: listActAs is how a delegate forces the mail-route probe sooner than
// the daily maintenance pass (plan §4.7 step 3). Test seam.
type MailProbe = typeof probeMailRoute;
let mailProbe: MailProbe = probeMailRoute;
export function __setListingMailProbeForTests(fn: MailProbe | null): void {
  mailProbe = fn ?? probeMailRoute;
}

/** Re-probe the mail route of the caller's ACTIVE rows, best effort, the
 *  rows independently (in parallel). Not a provider whose probe sends a real
 *  mail (providerTraits mailRouteProbeSendsMail; Microsoft's lands in the
 *  principal's mailbox): the daily pass does that once a day and a listing
 *  must not multiply it. Nor a stored provider name Optical doesn't know
 *  (delegations.provider has no CHECK): nothing says what its probe costs.
 *  A route the probe stored is written onto `rows` too, so the answer shows
 *  it without a re-read. */
async function reprobeCallerMailRoutes(env: Env, caller: string, rows: DelegationRow[]): Promise<void> {
  await Promise.all(rows.map(async (r) => {
    if (r.status !== "active" || !isProviderName(r.provider) || providerTraits(r.provider).mailRouteProbeSendsMail) return;
    try {
      const probed = await mailProbe(env, r.owner_subject, caller);
      if (probed === "principal" || probed === "delegate") r.mail_route = probed;
    } catch (e) {
      console.error("act_as_listing_mail_probe_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
  }));
}
import { untrusted } from "../schema/untrusted";

const ErrorResponse = z.object({
  error: z.string().describe("Machine-readable error code."),
  detail: z.string().optional().describe("Human-readable detail; not machine-readable."),
});

const Status = z.enum(["active", "access_lost"]).describe(
  "'active': the provider says the assistant can make changes to the owner's calendar, so they can act for the owner. " +
  "'access_lost': that access is gone (the owner stopped sharing the calendar, or the assistant removed it from their calendar list); " +
  "nobody can act through this pair until the calendar is shared again, which Optical notices at the next listing or act-as request.",
);

const CanActFor = z.object({
  owner: untrusted(z.string().describe("The owner's address (their latest sign-in address, else the address the calendar is shared under). Name it in Optical-On-Behalf-Of to act for them; an address the owner no longer signs in under is refused, even for an active entry.")),
  status: Status,
  provider: z.enum(["google", "microsoft"]).describe("The calendar provider the sharing lives on (the caller's own provider)."),
  access_role: z.string().nullable().describe(
    "Last verified calendar access: Google 'writer', 'owner' or 'writerWithoutPrivateAccess' (the owner's private events read as busy blocks with no title); " +
    "Microsoft 'write' (the owner's private events read as busy blocks with no title) or 'write_private', which is stored only when the owner has signed in to Optical " +
    "and their own calendar sharing, read with their own sign-in, gives the caller private-event access; an owner who never signed in reads 'write'.",
  ),
  mail_route: z.enum(["owner", "actor"]).nullable().describe(
    "How Optical's mail about the owner goes out through the caller's credential when the owner has no sign-in of their own: " +
    "'owner' = as the owner (a verified send-as alias, or Exchange send-on-behalf), 'actor' = from the caller's own mailbox, null = not yet probed. " +
    "Either way the mail carries a line saying it was sent for the owner via the caller. Google routes are re-checked daily and at each listing. " +
    "Microsoft routes are checked at their first send, then daily only while unset or 'actor' (each check sends the owner a short test message); an 'owner' route is not re-checked.",
  ),
  verified_at: z.string().nullable().describe("When the provider last confirmed the access (ISO 8601)."),
  transport: z.enum(["own", "delegated", "none"]).describe(
    "Whose credential Optical uses to reach the owner's calendar for background work (push channel, replans, mail when the owner holds no sign-in) right now: " +
    "'own' = the owner's own sign-in; 'delegated' = an assistant's (this caller or another) access to the shared calendar; " +
    "'none' = nothing can reach it (the owner never signed in and no assistant currently can). " +
    "The caller's own act-as calls always use the caller's own credential, whatever this says; their mail goes from the owner's mailbox when the owner holds a sign-in.",
  ),
  reconsent_required: z.boolean().describe(
    "True when the caller's own sign-in predates the permissions acting for others needs (Google: reading the calendar list and mail settings; Microsoft: shared calendars and basic directory profiles): " +
    "sign in to Optical again and approve them; until then the caller can't act for anyone and the list is not refreshed.",
  ),
});

const ActingForMe = z.object({
  actor: untrusted(z.string().describe("The assistant's address. They can act for the caller because the caller's calendar is shared with them with permission to make changes.")),
  status: Status,
  since: z.string().describe("When Optical first found this sharing (ISO 8601)."),
});

const ListActAsResponse = z.object({
  can_act_for: z.array(CanActFor).describe("Owners the caller can act for (or could, before access was lost), by owner."),
  acting_for_me: z.array(ActingForMe).describe("Assistants who can act for the caller, oldest first."),
});

type CanActForRow = z.infer<typeof CanActFor>;

/** D1 and the logs keep the internal principal/delegate naming; the API says
 *  owner/actor (decision 24). Mapped here, at the response boundary only. */
const API_MAIL_ROUTE: Record<NonNullable<DelegationRow["mail_route"]>, NonNullable<CanActForRow["mail_route"]>> = {
  principal: "owner",
  delegate: "actor",
};

/** The background route (no actor: SR-51's request-time act-as route is
 *  always the caller's own pair, so it isn't what this reports). */
async function transportFor(env: Env, owner: string): Promise<CanActForRow["transport"]> {
  try {
    return (await resolveCredentialRoute(env, owner)).kind;
  } catch (e) {
    if (e instanceof IdentityCredentialMissingError) return "none";
    throw e;
  }
}

export function mountDelegationRoutes(v1: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>) {
  mountOwnerGateWith(v1, { selfOnly: "invalid_header" }, "/act-as");

  const route = createRoute({
    method: "get",
    path: "/act-as",
    operationId: "listActAs",
    summary: "List whose calendars the caller can act for, and who can act for the caller.",
    description:
      "Delegated access. An assistant can act in Optical for an owner whose calendar the owner shared with them, with permission to make changes " +
      "(Google Calendar \"Make changes and see event details\", or Outlook delegate access). There is nothing to set up, approve or revoke in Optical: " +
      "the calendar's sharing IS the permission. To stop an assistant acting for someone, the owner removes them from the calendar's sharing " +
      "(or the assistant removes the calendar from their list) in Google Calendar or Outlook, and Optical notices. " +
      "An owner appears here after the first request that names them in Optical-On-Behalf-Of: Optical then checks the sharing with the provider, " +
      "adds the owner, and tells them by email. Sharing alone adds nobody. " +
      "This call first re-checks the caller's existing entries against their own calendar list (access lost or regained, the current permission); " +
      "it never adds an owner and never changes any sharing. " +
      "It also re-checks how Optical can send mail as each Google owner the caller can act for (mail_route); Microsoft routes are re-checked by the daily pass. " +
      "Describes the caller only: an Optical-On-Behalf-Of header naming another account is refused (400 invalid_header). " +
      "Deployment-gated by DELEGATION_ENABLED: elsewhere 403 feature_disabled.",
    security: [{ BearerAuth: [] }],
    responses: {
      200: { content: { "application/json": { schema: ListActAsResponse } }, description: "Both directions of the caller's delegations" },
      400: {
        content: { "application/json": { schema: ErrorResponse } },
        description: "invalid_header: an Optical-On-Behalf-Of header named someone other than the caller. This op describes the caller only; omit the header or send the caller's own address.",
      },
      401: { content: { "application/json": { schema: ErrorResponse } }, description: "Missing/invalid bearer" },
      403: {
        content: { "application/json": { schema: ErrorResponse } },
        description: "no_subject: the token carries no subject; feature_disabled: delegated access is turned off on this deployment.",
      },
    },
  });

  v1.openapi(route, async (c) => {
    const caller = c.var.ownerSubject!;
    if (!delegationEnabled(c.env)) return c.json({ error: "feature_disabled" }, 403);
    // A header naming anyone but the caller was refused by the gate above
    // (400 invalid_header): this op describes the caller only.
    // Best-effort, existing rows only: a failed refresh still answers from
    // the stored rows.
    try {
      await refreshListing(c.env, caller);
    } catch (e) {
      console.error("act_as_listing_refresh_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
    const [mine, theirs, scopes] = await Promise.all([
      listForDelegateWithAddresses(c.env.DB, caller),
      listForPrincipalWithAddresses(c.env.DB, caller),
      readStoredGrant(c.env, caller).then((g) => g?.scopes ?? null),
    ]);
    await reprobeCallerMailRoutes(c.env, caller, mine);
    const can_act_for = await Promise.all(mine.map(async (r): Promise<CanActForRow> => ({
      owner: r.address,
      status: r.status,
      provider: r.provider,
      access_role: r.access_role,
      mail_route: r.mail_route === null ? null : API_MAIL_ROUTE[r.mail_route],
      verified_at: r.verified_at,
      transport: await transportFor(c.env, r.owner_subject),
      reconsent_required: !grantHasDelegationScopes(r.provider, scopes),
    })));
    const acting_for_me = theirs.map((r) => ({ actor: r.address, status: r.status, since: r.created_at }));
    return c.json({ can_act_for, acting_for_me }, 200);
  });
}
