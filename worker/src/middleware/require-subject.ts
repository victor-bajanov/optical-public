import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { writeAudit } from "../db/audit";
import { delegationEnabled } from "../auth/credential-route";
import { isActorAddress } from "../delegations/discover";
import { actorHasDelegations, canActForAddresses, resolveActAs } from "../delegations/act-as";
import { ACTING_FOR_HEADER, actAsHeaderValue, refuseActAs, type SelfOnlyRefusal } from "./refuse-act-as";
import { operationIdOf } from "./operation-ids";
import { normaliseAddress } from "../util/address";
import { hasPrivateAccess } from "../delegations/private-access";

type Vars = {
  subject?: string; ownerSubject: string; actorSubject?: string; actorIsDelegate?: boolean;
  hidePrivate?: boolean; delegateSubject?: string | null;
};
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

export interface SubjectGateOptions {
  /** The op works on the caller only (whoami, listActAs, deleteAccount,
   *  getCalendarAccessToken): exempt from owner_required, and a header naming
   *  anyone else is refused this way instead of acted on. */
  selfOnly?: SelfOnlyRefusal;
}

const UNAUDITED_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

async function own(c: Ctx, actor: string, next: () => Promise<void>): Promise<void> {
  c.set("ownerSubject", actor);
  c.set("actorSubject", actor);
  c.set("hidePrivate", false);
  c.set("delegateSubject", null);
  await next();
}

/** Decision 25's lookup. requireBearer folds it into its per-request read
 *  when the flag is on (`actorIsDelegate`); a gate used without it reads. */
async function isDelegate(c: Ctx, actor: string): Promise<boolean> {
  const folded = c.get("actorIsDelegate");
  return typeof folded === "boolean" ? folded : actorHasDelegations(c.env.DB, actor);
}

/**
 * Fail-closed owner gate for user-owned routes, and the act-as resolver
 * (delegated access, plan internal design notes §4.4).
 * requireBearer must run first and set `subject` (the actor) from the token.
 * A token that carries no identity never reads or writes owned rows: 403
 * no_subject, audited denied_no_subject (Plan 4 brief G). Then the OWNER every
 * handler works on (`c.var.ownerSubject`) comes from the optional
 * Optical-On-Behalf-Of header; `c.var.actorSubject` is always the actor:
 *  - selfOnly ops: owner = actor; a header naming anyone else is refused;
 *  - no header: owner = actor, except that with DELEGATION_ENABLED an actor
 *    holding any delegations row as delegate gets 400 owner_required with the
 *    addresses they may name (decision 25: no silent default for anyone with
 *    two calendars to choose from);
 *  - the actor's own address (subject or current sign-in address, any case):
 *    owner = actor, flag on or off;
 *  - anyone else with the flag off: 403 feature_disabled, before any
 *    delegations lookup (the kill switch);
 *  - else resolveActAs (live membership of both parties, the row, discovery):
 *    a refusal is answered as is; on ok owner = principal, the response
 *    carries Optical-Acting-For, and a non-GET request is audited
 *    `acted_for` (subject = owner, actor = actor, table_name = operationId).
 * It also sets, once per request, what handlers read instead of comparing
 * actor and owner themselves: `delegateSubject` (the actor when acting for
 * someone else, else null) and `hidePrivate`, the privacy lens of decision
 * 37 (true only under act-as without private-event access, from the role
 * resolveActAs read with the owner; delegations/private-access.ts
 * hidesPrivate).
 */
export function requireSubjectOrPrincipal(
  opts: SubjectGateOptions = {},
): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> {
  return async (c, next) => {
    const actor = c.get("subject");
    if (!actor) {
      await writeAudit(c.env.DB, { action: "denied_no_subject", source: "api" });
      return c.json({ error: "no_subject" }, 403);
    }
    // Already resolved in this request (a path gated twice: Hono's /polls/*
    // also matches /polls, so both gates run): don't resolve or audit again.
    if (!opts.selfOnly && c.get("actorSubject")) {
      await next();
      return;
    }
    if (opts.selfOnly) {
      const refused = await refuseActAs(c, actor, opts.selfOnly);
      if (refused) return refused;
      return own(c, actor, next);
    }
    const header = actAsHeaderValue(c);
    if (header === undefined) {
      if (delegationEnabled(c.env) && (await isDelegate(c, actor))) {
        return c.json({
          error: "owner_required",
          detail: "You can act for others, so name whose calendar this call is for in Optical-On-Behalf-Of (your own address for your own).",
          can_act_for: await canActForAddresses(c.env.DB, actor),
        }, 400);
      }
      return own(c, actor, next);
    }
    if (await isActorAddress(c.env.DB, actor, header)) return own(c, actor, next);
    if (!delegationEnabled(c.env)) return c.json({ error: "feature_disabled" }, 403);

    const resolved = await resolveActAs(c.env, actor, header);
    if (!resolved.ok) return c.json(resolved.body, resolved.status);
    c.set("ownerSubject", resolved.owner);
    c.set("actorSubject", actor);
    c.set("delegateSubject", resolved.owner !== actor ? actor : null);
    c.set("hidePrivate", resolved.owner !== actor && !hasPrivateAccess(resolved.accessRole));
    c.header(ACTING_FOR_HEADER, normaliseAddress(header));
    if (!UNAUDITED_METHODS.has(c.req.method.toUpperCase())) {
      await writeAudit(c.env.DB, {
        subject: resolved.owner, actor, action: "acted_for",
        table_name: operationIdOf(c) ?? `${c.req.method.toUpperCase()} ${c.req.path}`, source: "api",
      });
    }
    await next();
    return;
  };
}

/** The plain gate (no op-specific exemption): every /v1 owned route. */
export const requireSubject = requireSubjectOrPrincipal();
