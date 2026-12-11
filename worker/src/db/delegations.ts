import { requireOwner } from "./d1";
import { ownerAddressSql } from "./owner-email";
import type { ProviderName } from "../providers/provider-name";
import { ANCHORING_PROVIDERS_SQL } from "../providers/provider-traits";

// Delegated access (migration 0048, plan internal design notes
// §4.1): a mirror of the provider's calendar sharing, one row per (principal,
// delegate) pair. owner_subject is the principal, delegate_subject the
// assistant who can write the principal's calendar. Rows are written by
// discovery and re-verification only; Optical has no create, approve or revoke
// of its own. All timestamps are Date#toISOString() strings, so text
// comparison orders them correctly.

export type DelegationStatus = "active" | "access_lost";

/** Last verified calendar access. Google calendarList accessRole values
 *  (writer / owner / writerWithoutPrivateAccess, the delegate's own reading),
 *  or Microsoft write / write_private: the delegate's canEdit, with the
 *  private half settled from the principal's own sharing, read with the
 *  principal's own grant (write_private only when they signed in and it
 *  grants this delegate private-event access; delegations/access-role.ts). */
export type DelegationAccessRole = "writer" | "owner" | "writerWithoutPrivateAccess" | "write" | "write_private";

/** How mail about the principal goes out through this delegate's credential:
 *  'principal' = as the principal (verified send-as alias, or a Graph
 *  send-as that worked), 'delegate' = from the delegate's own mailbox.
 *  NULL in the row = not yet probed. */
export type DelegationMailRoute = "principal" | "delegate";

export interface DelegationRow {
  owner_subject: string;
  delegate_subject: string;
  provider: ProviderName;
  calendar_target: string;
  status: DelegationStatus;
  access_role: DelegationAccessRole | null;
  mail_route: DelegationMailRoute | null;
  principal_anchor: string | null;
  verified_at: string | null;
  created_at: string;
  lost_at: string | null;
}

const COLUMNS =
  "owner_subject, delegate_subject, provider, calendar_target, status, access_role, mail_route, principal_anchor, verified_at, created_at, lost_at";

/** What a successful write-access verification found. */
export interface DiscoveredDelegation {
  owner: string;
  delegate: string;
  provider: ProviderName;
  calendarTarget: string;
  accessRole: DelegationAccessRole;
  /** Microsoft 'tid:oid' of the principal. Omitted or null keeps any stored
   *  anchor. A stored anchor is never overwritten: a reading of ANOTHER
   *  anchor writes nothing (outcome 'stale' / refreshExisting null), since
   *  the address now names a different directory object (T12 review fix 3). */
  principalAnchor?: string | null;
}

/** created: a new pair (the caller sends the discovery notice);
 *  reactivated: an access_lost row is active again; refreshed: an active row
 *  was re-verified; stale: the row went access_lost at or after the moment
 *  this verification observed access (an operational 403 raced it), so it was
 *  left lost and nothing was written. */
export type UpsertDiscoveredOutcome = "created" | "reactivated" | "refreshed" | "stale";

function requirePair(owner: string, delegate: string): void {
  requireOwner(owner);
  requireOwner(delegate);
  if (owner === delegate) throw new Error("delegation_self");
}

/** The three statements of upsertDiscovered, for a caller that must run them
 *  in one D1 batch with its own writes (discovery's bootstrap). Pass this
 *  slice of the batch results to upsertDiscoveredOutcome. In order: insert a
 *  new pair as active; reactivate an access_lost row; refresh an active row
 *  (role, target, anchor, verified_at). The batch is one transaction, so the
 *  first statement that changes a row says which case it was. created_at and
 *  mail_route are never rewritten.
 *
 *  `observedAt` is when the listing or verify saw the access (default: now).
 *  Reactivation requires the row's loss to predate it (lost_at < observedAt),
 *  so a slow listing that saw access before an operational 403 flipped the row
 *  can't undo that flip; the outcome is then 'stale'. Pass the time the
 *  provider call started, not when it returned. */
export function upsertDiscoveredStatements(
  db: D1Database, d: DiscoveredDelegation, now: Date = new Date(), observedAt: Date | string = now,
): D1PreparedStatement[] {
  const updates = refreshStatements(db, d, now, observedAt);
  const at = now.toISOString();
  return [
    db.prepare(
      `INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, access_role, principal_anchor, verified_at, created_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
       ON CONFLICT(owner_subject, delegate_subject) DO NOTHING`,
    ).bind(d.owner, d.delegate, d.provider, d.calendarTarget, d.accessRole, d.principalAnchor ?? null, at, at),
    ...updates,
  ];
}

/** The two UPDATEs of upsertDiscoveredStatements: reactivate an access_lost
 *  row lost before `observedAt`, else refresh an active row. Never inserts.
 *  With `expectedTarget`, both write only while the row still names that
 *  calendar_target. */
function refreshStatements(
  db: D1Database, d: DiscoveredDelegation, now: Date, observedAt: Date | string, expectedTarget?: string,
): D1PreparedStatement[] {
  requirePair(d.owner, d.delegate);
  const at = now.toISOString();
  // Normalised through Date so the text comparison with lost_at (also
  // toISOString) orders correctly; an unparseable value throws RangeError.
  const observed = (observedAt instanceof Date ? observedAt : new Date(observedAt)).toISOString();
  const anchor = d.principalAnchor ?? null;
  const targetGuard = expectedTarget === undefined ? "" : " AND calendar_target = ?";
  const targetArgs = expectedTarget === undefined ? [] : [expectedTarget];
  const update = (from: DelegationStatus, guard: string, guardArgs: string[]) =>
    db.prepare(
      `UPDATE delegations
          SET status = 'active', lost_at = NULL, provider = ?, calendar_target = ?, access_role = ?,
              principal_anchor = COALESCE(principal_anchor, ?), verified_at = ?
        WHERE owner_subject = ? AND delegate_subject = ? AND status = '${from}'${guard}${targetGuard}
          AND (principal_anchor IS NULL OR ? IS NULL OR principal_anchor = ?)`,
    ).bind(d.provider, d.calendarTarget, d.accessRole, anchor, at, d.owner, d.delegate, ...guardArgs, ...targetArgs, anchor, anchor);
  return [
    update("access_lost", " AND (lost_at IS NULL OR lost_at < ?)", [observed]),
    update("active", "", []),
  ];
}

/** Update an EXISTING pair from a writable reading, never creating one (the
 *  listing refresh, decision 31: only the explicit act-as flow creates
 *  pairs). `d.calendarTarget` must be the target the caller READ before its
 *  provider call: the write is guarded on it, so a row a concurrent act-as
 *  moved to another address meanwhile is left alone. 'reactivated' /
 *  'refreshed' as upsertDiscovered; null when nothing was written: no row,
 *  the row moved, or a row lost at or after `observedAt`. */
export async function refreshExisting(
  db: D1Database, d: DiscoveredDelegation, now: Date = new Date(), observedAt: Date | string = now,
): Promise<"reactivated" | "refreshed" | null> {
  const [reactivated, refreshed] = (await db.batch(refreshStatements(db, d, now, observedAt, d.calendarTarget))).map((r) => r.meta.changes);
  if (reactivated === 1) return "reactivated";
  if (refreshed === 1) return "refreshed";
  return null;
}

export function upsertDiscoveredOutcome(results: D1Result[]): UpsertDiscoveredOutcome {
  const [inserted, reactivated, refreshed] = results.map((r) => r.meta.changes);
  if (inserted === 1) return "created";
  if (reactivated === 1) return "reactivated";
  if (refreshed === 1) return "refreshed";
  // The insert found the pair and neither update matched: the row is
  // access_lost with lost_at >= observedAt.
  if (inserted === 0 && reactivated === 0 && refreshed === 0) return "stale";
  throw new Error("delegation_upsert_unmatched");
}

/** Record a verified (principal, delegate) pair as active. See
 *  upsertDiscoveredStatements for `observedAt`. */
export async function upsertDiscovered(
  db: D1Database, d: DiscoveredDelegation, now: Date = new Date(), observedAt: Date | string = now,
): Promise<UpsertDiscoveredOutcome> {
  return upsertDiscoveredOutcome(await db.batch(upsertDiscoveredStatements(db, d, now, observedAt)));
}

export async function getDelegation(db: D1Database, owner: string, delegate: string): Promise<DelegationRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM delegations WHERE owner_subject = ? AND delegate_subject = ?`)
    .bind(requireOwner(owner), requireOwner(delegate))
    .first<DelegationRow>();
  return row ?? null;
}

/** The principals a delegate can (or could) act for, by principal. */
export async function listForDelegate(
  db: D1Database, delegate: string, status?: DelegationStatus,
): Promise<DelegationRow[]> {
  const rs = await db
    .prepare(
      `SELECT ${COLUMNS} FROM delegations WHERE delegate_subject = ? AND (? IS NULL OR status = ?)
       ORDER BY owner_subject`,
    )
    .bind(requireOwner(delegate), status ?? null, status ?? null)
    .all<DelegationRow>();
  return rs.results;
}

/** A delegation row with the other party's current address
 *  (ownerNotificationEmail's rule, ownerAddressSql), read in the same query. */
export type DelegationRowWithAddress = DelegationRow & { address: string };

const D_COLUMNS = COLUMNS.split(", ").map((c) => `d.${c}`).join(", ");

/** listForDelegate with each OWNER's current address, one read. */
export async function listForDelegateWithAddresses(db: D1Database, delegate: string): Promise<DelegationRowWithAddress[]> {
  const rs = await db
    .prepare(
      `SELECT ${D_COLUMNS}, ${ownerAddressSql("d.owner_subject", "it")} AS address
         FROM delegations d LEFT JOIN identity_tokens it ON it.account_email = d.owner_subject
        WHERE d.delegate_subject = ?
        ORDER BY d.owner_subject`,
    )
    .bind(requireOwner(delegate))
    .all<DelegationRowWithAddress>();
  return rs.results;
}

/** listForPrincipal (oldest first) with each DELEGATE's current address,
 *  one read. */
export async function listForPrincipalWithAddresses(db: D1Database, owner: string): Promise<DelegationRowWithAddress[]> {
  const rs = await db
    .prepare(
      `SELECT ${D_COLUMNS}, ${ownerAddressSql("d.delegate_subject", "it")} AS address
         FROM delegations d LEFT JOIN identity_tokens it ON it.account_email = d.delegate_subject
        WHERE d.owner_subject = ?
        ORDER BY d.created_at, d.delegate_subject`,
    )
    .bind(requireOwner(owner))
    .all<DelegationRowWithAddress>();
  return rs.results;
}

/** A principal's delegates, oldest delegation first (created_at, then
 *  delegate subject). created_at is never rewritten, so the order is
 *  deterministic and a refresh re-stamping verified_at can't swap two
 *  delegates (plan §4.2 scenario I, "no flapping"); the credential route
 *  takes the first usable one. */
export async function listForPrincipal(
  db: D1Database, owner: string, status?: DelegationStatus,
): Promise<DelegationRow[]> {
  const rs = await db
    .prepare(
      `SELECT ${COLUMNS} FROM delegations WHERE owner_subject = ? AND (? IS NULL OR status = ?)
       ORDER BY created_at, delegate_subject`,
    )
    .bind(requireOwner(owner), status ?? null, status ?? null)
    .all<DelegationRow>();
  return rs.results;
}

/** Compare-and-set the status: writes only while the stored status is still
 *  `expected`, so a re-verify racing an operational 403 can't undo it.
 *  -> active stamps verified_at and clears lost_at; -> access_lost stamps
 *  lost_at on the flip and keeps the first stamp on a repeat (verified_at
 *  stays the last good verification). False when the row is gone or its
 *  status moved on. */
export async function setStatus(
  db: D1Database, owner: string, delegate: string,
  expected: DelegationStatus, next: DelegationStatus, now: Date = new Date(),
): Promise<boolean> {
  const at = now.toISOString();
  const res = await db
    .prepare(
      `UPDATE delegations
          SET status = ?,
              verified_at = CASE WHEN ? = 'active' THEN ? ELSE verified_at END,
              lost_at = CASE WHEN ? = 'active' THEN NULL WHEN status = 'access_lost' THEN lost_at ELSE ? END
        WHERE owner_subject = ? AND delegate_subject = ? AND status = ?`,
    )
    .bind(next, next, at, next, at, requireOwner(owner), requireOwner(delegate), expected)
    .run();
  return res.meta.changes === 1;
}

/** Compare-and-set the role of an ACTIVE row whose role is still `from`
 *  (the principal's sign-in re-settling it, delegations/access-role.ts): a
 *  listing or re-verify that wrote another role first wins. Nothing else on
 *  the row changes. False when there is no such row. */
export async function setAccessRole(
  db: D1Database, owner: string, delegate: string, from: DelegationAccessRole, to: DelegationAccessRole,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE delegations SET access_role = ?
        WHERE owner_subject = ? AND delegate_subject = ? AND status = 'active' AND access_role = ?`,
    )
    .bind(to, requireOwner(owner), requireOwner(delegate), from)
    .run();
  return res.meta.changes === 1;
}

/** Record the mail-route probe's result (null = forget it, probe again).
 *  False when the pair has no row. */
export async function setMailRoute(
  db: D1Database, owner: string, delegate: string, route: DelegationMailRoute | null,
): Promise<boolean> {
  const res = await db
    .prepare("UPDATE delegations SET mail_route = ? WHERE owner_subject = ? AND delegate_subject = ?")
    .bind(route, requireOwner(owner), requireOwner(delegate))
    .run();
  return res.meta.changes === 1;
}

/** Every row naming `subject` as principal or delegate (admin rebind; offboard
 *  goes through the owner-scoped-table registry instead). */
export function deleteAllForSubjectStmt(db: D1Database, subject: string): D1PreparedStatement {
  const s = requireOwner(subject);
  return db.prepare("DELETE FROM delegations WHERE owner_subject = ? OR delegate_subject = ?").bind(s, s);
}

export async function deleteAllForSubject(db: D1Database, subject: string): Promise<number> {
  const res = await deleteAllForSubjectStmt(db, subject).run();
  return res.meta.changes;
}

/** The principal a Microsoft 'tid:oid' anchor names (any status), so their
 *  first sign-in binds to the subject discovery created even when the token
 *  email differs. Null for no match, and for an anchor two principals carry
 *  (the caller then falls back to the email rule rather than guessing). */
export async function findOwnerByPrincipalAnchor(db: D1Database, anchor: string): Promise<string | null> {
  if (!anchor) return null;
  const rs = await db
    .prepare(
      `SELECT DISTINCT owner_subject FROM delegations
        WHERE principal_anchor = ? AND provider IN (${ANCHORING_PROVIDERS_SQL}) LIMIT 2`,
    )
    .bind(anchor)
    .all<{ owner_subject: string }>();
  return rs.results.length === 1 ? rs.results[0]!.owner_subject : null;
}

/** Principals nothing can reach (optical-admin list-users flags them
 *  no_route, bin/optical-admin.py mirrors this SQL): active users delegation
 *  created who never signed in (no identity_tokens row at all) and whom no
 *  active delegation reaches: every assistant lost access (access_lost rows),
 *  or the last one was offboarded (no row left, but the act_as_discovered
 *  audit row is). An account an admin rebind wiped keeps its identity_tokens
 *  row and is awaiting its owner's next sign-in, so it is not listed, nor is
 *  an ordinary user with no delegation history. Nothing offboards them
 *  automatically (decision 12). */
export async function listNoRoutePrincipals(db: D1Database): Promise<string[]> {
  const rs = await db
    .prepare(
      `SELECT u.subject AS subject FROM users u
        WHERE u.is_active = 1
          AND NOT EXISTS (SELECT 1 FROM identity_tokens it WHERE it.account_email = u.subject)
          AND NOT EXISTS (SELECT 1 FROM delegations d WHERE d.owner_subject = u.subject AND d.status = 'active')
          AND (EXISTS (SELECT 1 FROM delegations d WHERE d.owner_subject = u.subject)
               OR EXISTS (SELECT 1 FROM audit_log a WHERE a.subject = u.subject AND a.action = 'act_as_discovered'))
        ORDER BY u.subject`,
    )
    .all<{ subject: string }>();
  return rs.results.map((r) => r.subject);
}
