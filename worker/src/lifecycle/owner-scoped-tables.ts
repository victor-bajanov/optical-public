// Single source of truth for D1 tables scoped to one user. Drives offboardUser's
// DELETE batch (policy: "delete") and the schema-introspection guard test, which
// fails if a table exposing an owner_subject/subject/account_email/owner column is not
// listed here — forcing an explicit delete/keep decision on every new table.
//
// `column` is the per-user scoping column. `extraDeletes` carries additional
// DELETE statements (one `?` each, bound to the subject), run BEFORE the primary
// keyed delete for this table — needed both for extra rows on the SAME table
// (e.g. proposed_plans' legacy NULL-subject rows) and for CHILD tables that carry
// no owner column of their own and are scoped only transitively through this
// table's rows (e.g. poll_invitees/poll_responses via poll_id -> polls.subject;
// a child delete must run while the parent rows it joins against still exist).
// `keep` records tables that are owner-scoped but intentionally retained, with a
// reason; the guard accepts these too.
export type OwnerScopedTable =
  | { table: string; column: string; policy: "delete"; extraDeletes?: string[] }
  | { table: string; column: string; policy: "keep"; reason: string };

export const OWNER_SCOPED_TABLES: readonly OwnerScopedTable[] = [
  { table: "tasks", column: "owner_subject", policy: "delete" },
  { table: "task_templates", column: "owner_subject", policy: "delete" },
  { table: "template_exclusions", column: "owner_subject", policy: "delete" },
  { table: "chunk_completions", column: "owner_subject", policy: "delete" },
  { table: "projects", column: "owner_subject", policy: "delete" },
  { table: "calendar_sync", column: "owner_subject", policy: "delete" },
  { table: "identity_tokens", column: "account_email", policy: "delete" },
  { table: "oauth_tokens", column: "subject", policy: "delete" },
  { table: "oauth_codes", column: "subject", policy: "delete" },
  // OS2. A feed a delegate issued under act-as (0051, decision 37) names them
  // as actor_subject and its URL went to them: offboarding them deletes it.
  {
    table: "calendar_feed_tokens",
    column: "owner_subject",
    policy: "delete",
    extraDeletes: ["DELETE FROM calendar_feed_tokens WHERE actor_subject = ?"],
  },
  { table: "calendar_feed_reveals", column: "owner_subject", policy: "delete" },
  { table: "config_weights", column: "owner_subject", policy: "delete" }, // L9
  { table: "config_contexts", column: "owner_subject", policy: "delete" }, // L9
  { table: "config_business_hours", column: "owner_subject", policy: "delete" }, // L9
  { table: "config_meeting_policy", column: "owner_subject", policy: "delete" },
  { table: "config_booking_page", column: "owner_subject", policy: "delete" },
  { table: "bookings", column: "owner_subject", policy: "delete" },
  // Per-call solver telemetry (0038); `owner` is the resolving subject. Deleted
  // on offboard so a leaver's usage history goes with them (hosted-trial O3).
  { table: "solver_calls", column: "owner", policy: "delete" },
  // Per-subject outbound mail cap counters (0044, O9.8).
  { table: "outbound_mail_counts", column: "subject", policy: "delete" },
  // O9.1 agent-confirm deferrals (0042). Deleting them on offboard also kills
  // every emailed confirm link the leaver still holds: the confirm route finds
  // no row and replays nothing. Under act-as (0050) a row is owned by the
  // principal but names the delegate who asked as actor_subject, and its
  // confirm link went to that delegate: offboarding the delegate deletes those
  // rows too.
  {
    table: "pending_actions",
    column: "owner_subject",
    policy: "delete",
    extraDeletes: ["DELETE FROM pending_actions WHERE actor_subject = ?"],
  },
  // Delegated access (0048): a row names a principal (owner_subject) and a
  // delegate, and offboarding either one deletes it.
  {
    table: "delegations",
    column: "owner_subject",
    policy: "delete",
    extraDeletes: ["DELETE FROM delegations WHERE delegate_subject = ?"],
  },
  {
    table: "polls",
    column: "subject",
    policy: "delete",
    extraDeletes: [
      // Two levels transitive: poll_responses -> poll_invitees -> polls.subject.
      "DELETE FROM poll_responses WHERE invitee_id IN (SELECT pi.id FROM poll_invitees pi JOIN polls p ON p.id = pi.poll_id WHERE p.subject = ?)",
      "DELETE FROM poll_invitees WHERE poll_id IN (SELECT id FROM polls WHERE subject = ?)",
      // One level transitive: poll_join_attempts -> polls.subject (0034).
      // poll_join_attempts.poll_id REFERENCES polls(id), so without this the
      // primary `polls` delete below would fail its FK constraint outright
      // (rather than merely leaving orphans) whenever the offboarded subject
      // had a poll with any recorded join attempts.
      "DELETE FROM poll_join_attempts WHERE poll_id IN (SELECT id FROM polls WHERE subject = ?)",
    ],
  },
  {
    table: "proposed_plans",
    column: "subject",
    policy: "delete",
    extraDeletes: [
      "DELETE FROM proposed_plans WHERE subject IS NULL AND json_extract(body, '$.account_email') = ?",
    ],
  },
  { table: "audit_log", column: "subject", policy: "keep", reason: "history retained; when DELETED_ACCOUNT_RETENTION_DAYS is set, the purge (lifecycle/purge-deleted.ts) pseudonymises the subject that many days after offboard" },
  { table: "users", column: "subject", policy: "keep", reason: "deactivated via deactivateUser at offboard; when DELETED_ACCOUNT_RETENTION_DAYS is set, the purge (lifecycle/purge-deleted.ts) deletes the row that many days later" },
] as const;

/** Columns that mark a table as scoped to a single user. The guard scans the live
 *  schema for any of these; every match must appear in OWNER_SCOPED_TABLES. */
export const OWNER_SCOPING_COLUMNS = ["owner_subject", "subject", "account_email", "owner"] as const;
