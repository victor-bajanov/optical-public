// worker/src/handlers/calendar-access-token.ts
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { requireOwner } from "../middleware/owner-gate";
import { getAccessToken, IdentityCredentialMissingError } from "../auth/identity-store";
import { defaultIdentityProvider } from "../index-providers";
import { resolveCredentialRoute } from "../auth/credential-route";

/** Card C5: the raw-credential route exists only where this is exactly "true". */
export function calendarRawTokenEnabled(env: Pick<Env, "CALENDAR_RAW_TOKEN_ENABLED">): boolean {
  return env.CALENDAR_RAW_TOKEN_ENABLED === "true";
}

export function mountCalendarAccessTokenRoute(
  v1: OpenAPIHono<{ Bindings: Env; Variables: AppVariables }>,
) {
  // Flag off -> 404 before auth: a deployment that deliberately lacks this
  // route doesn't reveal it, to an anonymous caller or a raw-token bearer.
  // Registered before the route so it runs ahead of the handler's owner gate.
  v1.use("/calendar-access-token", async (c, next) => {
    if (!calendarRawTokenEnabled(c.env)) return c.json({ error: "not_found" }, 404);
    await next();
    return;
  });

  const route = createRoute({
    method: "get",
    path: "/calendar-access-token",
    operationId: "getCalendarAccessToken",
    summary: "Hand the caller's raw identity-provider (Google or Microsoft) access token to the client.",
    description:
      "Return the caller's own short-lived OAuth access token, issued by their identity provider: a Google token for a Google account, " +
      "a Microsoft Graph token for a Microsoft account. This is the user's raw provider credential handed to the client, not an Optical token. " +
      "Until it expires, whoever holds it can act as the user directly against the provider, outside Optical and bypassing every Optical check: " +
      "read, create, change and delete their calendar events, and send mail from their mailbox " +
      "(Google: calendar.events, calendar.freebusy, gmail.send; Microsoft: Calendars.ReadWrite, Mail.Send; plus any extra scope that deployment requests). " +
      "PRIVILEGED: requires the calendar:raw-token scope. That scope is checked against the OAuth client's allowlist only, not the user's role, " +
      "so grant it only to operator/automation clients. " +
      "Deployment-gated: the route exists only where CALENDAR_RAW_TOKEN_ENABLED is \"true\" (the smoke deployments); elsewhere it answers 404 not_found before any auth check. " +
      "Only ever the caller's OWN credential: the route refuses to act for another account (an Optical-On-Behalf-Of header naming anyone but the caller is 403 act_as_not_allowed), " +
      "and an account whose calendar Optical reaches only through an assistant's delegated access, or that holds no credential at all, gets 409 identity_credential_missing. " +
      "Distinct from the per-endpoint busy-feed secrets managed at /v1/calendar-feeds.",
    security: [{ BearerAuth: [] }],
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ access_token: z.string().describe("The caller's raw, short-lived provider access token: Google OAuth for a Google account, Microsoft Graph for a Microsoft account.") }) } },
        description: "Raw provider access token",
      },
      401: {
        content: { "application/json": { schema: z.object({ error: z.string() }) } },
        description: "Missing/invalid bearer",
      },
      403: {
        content: {
          "application/json": {
            schema: z.object({ error: z.string(), required: z.string().optional().describe("The scope that was required but missing (present on insufficient_scope errors).") }),
          },
        },
        description:
          "Token carries no subject; lacks the calendar:raw-token scope (insufficient_scope); or act_as_not_allowed: " +
          "the request carried an Optical-On-Behalf-Of header naming another account. A raw provider token is never handed out for anyone but its own holder.",
      },
      409: {
        content: {
          "application/json": {
            schema: z.object({ error: z.literal("identity_credential_missing") }).describe(
              "identity_credential_missing: the caller holds no provider credential of their own. Either an operator's admin rebind wiped it " +
              "(the account is idle until its owner signs in again), or Optical reaches this account's calendar only through an assistant's " +
              "delegated access, whose credential is never handed out. Sign in again as this account, then retry.",
            ),
          },
        },
        description: "identity_credential_missing: no credential of the caller's own to hand out",
      },
      404: {
        content: { "application/json": { schema: z.object({ error: z.literal("not_found") }) } },
        description: "not_found: the raw-token route is not enabled on this deployment (CALENDAR_RAW_TOKEN_ENABLED is not \"true\"). Returned before auth.",
      },
    },
  });

  v1.openapi(route, async (c) => {
    // Delegated access §4.12 invariant 2: a raw token never crosses accounts.
    // A header naming anyone but the caller (subject or current sign-in
    // address) is 403 act_as_not_allowed, flag on or off; exempt from
    // owner_required.
    const owner = await requireOwner(c, { selfOnly: "act_as_not_allowed" });
    if (owner instanceof Response) return owner as any;
    const scopes = (c.get("scopes" as never) as string[] | undefined) ?? [];
    if (!scopes.includes("calendar:raw-token")) {
      return c.json({ error: "insufficient_scope", required: "calendar:raw-token" }, 403);
    }
    try {
      // Only an own route is served: a delegated route's credential is the
      // delegate's, never the principal's to take away.
      const route = await resolveCredentialRoute(c.env, owner);
      if (route.kind !== "own") throw new IdentityCredentialMissingError();
      const access_token = await getAccessToken(c.env, defaultIdentityProvider(c.env, route.provider), route.credentialSubject);
      return c.json({ access_token }, 200);
    } catch (e) {
      if (e instanceof IdentityCredentialMissingError) return c.json({ error: "identity_credential_missing" as const }, 409);
      throw e;
    }
  });
}
