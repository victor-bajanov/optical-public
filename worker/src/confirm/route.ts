// O9.1 confirm routes, mounted on the root app and kept out of the OpenAPI
// spec (like the accept page), so the codemode proxy can't reach them:
//
//   GET  /confirm/{id}?t=…  review page with a Confirm form. Read-only: mail
//                           link scanners prefetch emailed GET links.
//   POST /confirm/{id}      the human's confirmation. Refuses any request
//                           carrying Authorization, consumes the row with a
//                           CAS, then replays the op through the registry.
//
// Delegated access (plan §4.7, invariant 10): an act-as action's token is
// {subject: actor, principal: owner}. Both parties must be active members,
// the row must be the owner's with actor_subject = the token's subject, and
// the delegation must still be active (with DELEGATION_ENABLED) when the link
// is opened and when it is confirmed; the replay runs on the owner with the
// actor named, and is audited acted_for.
import type { Hono, Context } from "hono";
import type { Env } from "../env";
import type { AppVariables } from "../index-providers";
import { verifyCapabilityWithEnv } from "../auth/capability";
import { blankExpiredPendingAction, consumePendingAction, getPendingAction, type PendingActionRow } from "../db/pending-actions";
import { isForeignFetchSite } from "./gate";
import { activeParty } from "../auth/membership";
import { writeAudit } from "../db/audit";
import { getDelegation } from "../db/delegations";
import { ownerNotificationEmail } from "../db/owner-email";
import { delegationEnabled } from "../auth/credential-route";
import { getConfirmableOp, type ConfirmableOp } from "./registry";
import { renderConfirmActionPage, renderConfirmNoticePage } from "./page";
// Side-effect import: registers every confirmable op before a request lands.
import "./ops";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  "X-Frame-Options": "DENY",
  // The token rides in the GET URL; never leak it through a Referer.
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(html: string, status: number): Response {
  return new Response(html, { status, headers: HEADERS });
}

const COPY = {
  invalid: ["This link isn't valid", "This link is invalid or has expired. Ask your AI agent again if you still want this done."],
  consumed: ["Already confirmed", "This action was already confirmed, so it won't run again."],
  expired: ["This link has expired", "Nothing was done. Confirmation links expire after 24 hours; ask your AI agent again if you still want this."],
  unavailable: ["This can no longer be confirmed", "Nothing was done. Ask your AI agent again if you still want this."],
  browserOnly: ["Confirm this in your browser", "This confirmation has to come from you, by opening the emailed link in your browser. Nothing was done."],
  failed: ["We couldn't complete this", "Something went wrong while carrying out this action. Check your calendar before asking your AI agent again."],
  delegationEnded: ["You can no longer act for this account", "Nothing was done. You can no longer act for the person this was for in Optical (their calendar is no longer shared with you with permission to make changes)."],
} as const;

const notice = (k: keyof typeof COPY, status: number) => page(renderConfirmNoticePage(COPY[k][0], COPY[k][1]), status);

type Loaded =
  | {
      kind: "ok"; row: PendingActionRow; def: ConfirmableOp<any, any>; tz: string;
      /** Act-as: the delegate confirming, and the owner's current address. */
      actor?: string; forOwner?: string;
    }
  | { kind: "error"; res: Response };

/** Token → active member → active account → owner-scoped row → registered
 *  op. One invalid page for a bad token, a token for another action, another
 *  owner's action, a delisted owner (decision C: nothing runs on a delisted
 *  user's grant) and a deactivated or missing account alike. The account
 *  check matters even with an allow-list: isActiveMember then never reads
 *  users.is_active, and a deferral racing a self-delete (offboard deletes
 *  pending_actions, but a row inserted just after it survives) must not
 *  replay and recreate rows for a deleted account. */
async function load(c: Ctx, id: string, token: string | undefined): Promise<Loaded> {
  const claims = token ? await verifyCapabilityWithEnv(token, c.env) : null;
  if (!claims || claims.purpose !== "confirm-action" || claims.actionId !== id) {
    return { kind: "error", res: notice("invalid", 400) };
  }
  // Act-as: subject is the actor confirming, principal the owner of the row.
  const actor = typeof claims.principal === "string" ? claims.subject : undefined;
  const owner = claims.principal ?? claims.subject;
  const user = await activeParty(c.env, owner, "confirm_action");
  if (!user || (actor && !(await activeParty(c.env, actor, "confirm_action")))) {
    return { kind: "error", res: notice("invalid", 400) };
  }
  if (actor) {
    const d = delegationEnabled(c.env) ? await getDelegation(c.env.DB, owner, actor) : null;
    if (d?.status !== "active") {
      console.warn("confirm_action_refused", { reason: "delegation_inactive" });
      return { kind: "error", res: notice("delegationEnded", 403) };
    }
  }
  const row = await getPendingAction(c.env.DB, id, owner);
  // The row must be exactly this token's: an act-as row only for its actor,
  // a self row (actor_subject NULL) only for a self token.
  if (!row || (row.actor_subject ?? undefined) !== actor) return { kind: "error", res: notice("invalid", 400) };
  if (row.consumed_at) return { kind: "error", res: notice("consumed", 409) };
  const now = new Date();
  if (row.expires_at <= now.toISOString()) {
    await blankExpiredPendingAction(c.env.DB, id, row.owner_subject, now);
    return { kind: "error", res: notice("expired", 410) };
  }
  const def = getConfirmableOp(row.op);
  if (!def) {
    console.error("confirm_action_unknown_op", { op: row.op });
    return { kind: "error", res: notice("unavailable", 410) };
  }
  // The owner's effective tz (as getHomeTz), off the row already read.
  const tz = user.home_tz ?? c.env.SCHEDULER_TZ;
  if (!actor) return { kind: "ok", row, def, tz };
  return { kind: "ok", row, def, tz, actor, forOwner: await ownerNotificationEmail(c.env.DB, owner) };
}

function parseStored(schema: ConfirmableOp["payloadSchema"], json: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const r = schema.safeParse(JSON.parse(json));
    return r.success ? { ok: true, value: r.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export function mountConfirmRoutes(app: Hono<{ Bindings: Env; Variables: AppVariables }>) {
  app.get("/confirm/:id", async (c) => {
    const id = c.req.param("id");
    const token = c.req.query("t");
    const loaded = await load(c, id, token);
    if (loaded.kind === "error") return loaded.res;
    const { row, def, tz, forOwner } = loaded;
    const summary = parseStored(def.summarySchema, row.summary);
    if (!summary.ok) {
      console.error("confirm_action_bad_summary", { op: row.op });
      return notice("unavailable", 410);
    }
    return page(
      renderConfirmActionPage({
        label: def.label, view: def.render(summary.value), actionId: id, token: token!, expiresAt: row.expires_at, tz,
        ...(forOwner ? { forOwner } : {}),
      }),
      200,
    );
  });

  app.post("/confirm/:id", async (c) => {
    // Self-confirm guard, before anything else: a browser form POST never
    // carries Authorization, and the codemode proxy always attaches one.
    if (c.req.header("authorization") !== undefined) return notice("browserOnly", 403);
    // Cross-site guard: only our own page's form may post here.
    if (isForeignFetchSite(c.req.header("sec-fetch-site"))) return notice("browserOnly", 403);
    const id = c.req.param("id");
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const token = typeof form.t === "string" ? form.t : undefined;
    const loaded = await load(c, id, token);
    if (loaded.kind === "error") return loaded.res;
    const { row, def, actor } = loaded;
    const payload = parseStored(def.payloadSchema, row.payload);
    if (!payload.ok) {
      console.error("confirm_action_bad_payload", { op: row.op });
      return notice("unavailable", 410);
    }

    // The CAS is the authority (load()'s checks only pick the nicer page):
    // exactly one POST wins; a racer or a link expiring in between loses.
    if (!(await consumePendingAction(c.env.DB, id, row.owner_subject, new Date()))) {
      const after = await getPendingAction(c.env.DB, id, row.owner_subject);
      if (after && !after.consumed_at) {
        await blankExpiredPendingAction(c.env.DB, id, row.owner_subject, new Date());
        return notice("expired", 410);
      }
      return notice("consumed", 409);
    }

    if (actor) {
      // The delegate's confirmed write on the owner (invariant 11).
      await writeAudit(c.env.DB, { subject: row.owner_subject, actor, action: "acted_for", table_name: row.op, source: "api" });
    }
    try {
      const outcome = await def.replay(c.env, row.owner_subject, payload.value, {
        actionId: id,
        ...(actor ? { actorSubject: actor } : {}),
        calendarProvider: c.var.calendarProvider,
        notificationProvider: c.var.notificationProvider,
      });
      console.log("confirm_action_replayed", { op: row.op, action_id: id, outcome: outcome.ok ? "ok" : outcome.reason });
      return outcome.ok
        ? page(renderConfirmNoticePage("Done", outcome.message, outcome.links), 200)
        : page(renderConfirmNoticePage("This wasn't done", outcome.message), 409);
    } catch (e) {
      // Error name only: messages can carry addresses, titles or tokens.
      console.error("confirm_action_replay_failed", { op: row.op, action_id: id, error: e instanceof Error ? e.name : "unknown" });
      return notice("failed", 500);
    }
  });
}
