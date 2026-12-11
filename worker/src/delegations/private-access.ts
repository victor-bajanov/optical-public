// worker/src/delegations/private-access.ts
// Delegated access, decision 37 (card T13): the principal's private events
// are shown to a delegate only when the principal's own sharing grants that
// delegate private-event access, whichever credential read the calendar (the
// principal's own grant included). Otherwise every render the delegate can
// read shows them as "Busy" (diff/redact-snapshot.ts redactPrivate).
//
// The stored role is the last settled reading (delegations.access_role,
// written only through delegations/access-role.ts settleAccessRole: listing
// refresh, targeted verify, daily re-verify, and the principal's own
// sign-in), so a change of sharing takes effect within a day, or at once on
// listActAs or the principal's next sign-in.
import type { Env } from "../env";
import { delegationEnabled } from "../auth/credential-route";
import { getDelegation } from "../db/delegations";
import { hasRefreshCredential } from "../auth/identity-store";

/** Roles that see private events' details: Google writer / owner ("Make
 *  changes and see event details", the delegate's own reading), Microsoft
 *  write_private (stored only when the principal has signed in and their own
 *  calendar sharing, read with their own grant, gives this delegate
 *  private-event access; a principal who never signed in reads write).
 *  writerWithoutPrivateAccess, write, read roles, null and anything unknown:
 *  no (fail closed). */
const PRIVATE_ROLES: ReadonlySet<string> = new Set(["writer", "owner", "write_private"]);
/** PRIVATE_ROLES as an SQL list: 'writer', 'owner', 'write_private'. */
const PRIVATE_ROLES_SQL = [...PRIVATE_ROLES].map((r) => `'${r}'`).join(", ");

export function hasPrivateAccess(role: string | null | undefined): boolean {
  return typeof role === "string" && PRIVATE_ROLES.has(role);
}

/** May `actor`, working on `owner`'s calendar, see the owner's private
 *  events? The owner always may; a delegate per their pair's stored role
 *  (no row: no). */
export async function actorSeesPrivate(db: D1Database, owner: string, actor: string): Promise<boolean> {
  if (owner === actor) return true;
  return hasPrivateAccess((await getDelegation(db, owner, actor))?.access_role);
}

/** May the delegate who issued a feed's secret (calendar_feed_tokens.
 *  actor_subject, 0051) see the owner's private events? Only with the flag
 *  on, their pairing active and its role with private-event access. Fail
 *  closed otherwise (flag off, row gone, access_lost). */
export async function issuerSeesPrivate(env: Env, owner: string, issuer: string): Promise<boolean> {
  if (!delegationEnabled(env)) return false;
  const row = await getDelegation(env.DB, owner, issuer);
  return row?.status === "active" && hasPrivateAccess(row.access_role);
}

/** Does every delegate of `owner` (any status: an access_lost delegate may
 *  still hold what it was given) see private events? Flag off: true, with no
 *  read. Used where a render can't know its reader (viewerSeesPrivate). */
export async function everyDelegateSeesPrivate(env: Env, owner: string): Promise<boolean> {
  if (!delegationEnabled(env)) return true;
  const row = await env.DB.prepare(
    `SELECT 1 FROM delegations WHERE owner_subject = ?
        AND (access_role IS NULL OR access_role NOT IN (${PRIVATE_ROLES_SQL})) LIMIT 1`,
  ).bind(owner).first();
  return !row;
}

/** May the reader of a render about `owner` see the owner's private events?
 *  `viewer` set: that account (the actor a mail or link was addressed to).
 *  `viewer` undefined: mail addressed to the owner. While the owner holds a
 *  grant it went from their own mailbox (true); without one it went through
 *  a delegate's mailbox (§4.7 step 2), whose Sent Items keep a copy, so every
 *  delegate must see private events. Flag off: true, as today. */
export async function viewerSeesPrivate(env: Env, owner: string, viewer: string | undefined): Promise<boolean> {
  if (viewer !== undefined) return actorSeesPrivate(env.DB, owner, viewer);
  if (!delegationEnabled(env)) return true;
  if (await hasRefreshCredential(env, owner)) return true;
  return everyDelegateSeesPrivate(env, owner);
}

/** The privacy lens: does an API reply (or mail to the actor) hide the
 *  owner's private titles? requireSubjectOrPrincipal sets `hidePrivate` once
 *  per request: never for the owner themselves (no act-as, flag off:
 *  unchanged); under act-as, when the delegate lacks private-event access
 *  (the role resolveActAs read with the owner). Fail closed when a handler
 *  runs without that gate: hidden whenever an actor other than the owner is
 *  set. Every /v1 op whose reply carries titles reads this
 *  (test/middleware/privacy-lens.test.ts walks them). */
export function hidesPrivate(vars: { hidePrivate?: boolean; ownerSubject?: string; actorSubject?: string }): boolean {
  if (vars.hidePrivate !== undefined) return vars.hidePrivate;
  return !!vars.actorSubject && vars.actorSubject !== vars.ownerSubject;
}

/** "Busy" for the title of every item whose task is private (decision 37):
 *  plan bodies' dropped lists. Never mutates its input. */
export function hidePrivateTaskTitles<T extends { task_id: string; title?: string }>(items: T[], privateIds: ReadonlySet<string>): T[] {
  return items.map((i) => (privateIds.has(i.task_id) ? { ...i, title: "Busy" } : i));
}

/** A task body (or response) whose title may be a private event's
 *  (decision 37). Fail closed: marked private, or an owned-meeting row not
 *  explicitly marked private: false (a row the sync hasn't marked yet).
 *  loadPrivateTaskIds (diff/load-titles.ts) is the same rule in SQL. */
export function isPrivateTaskBody(body: unknown): boolean {
  const source = (body as { source?: { kind?: unknown; private?: unknown } } | null)?.source;
  if (!source) return false;
  return source.private === true || (source.kind === "meeting" && source.private !== false);
}
