export type AuditSource = "cron" | "webhook" | "api" | "admin";

export interface AuditEntry {
  subject?: string | null;
  actor?: string | null;
  action: string;
  table_name?: string | null;
  source: AuditSource;
}

// Append-only audit write. Best-effort: a failed audit insert must NEVER break
// the caller's operation, so all errors are swallowed (and logged for ops).
export async function writeAudit(
  db: D1Database,
  entry: AuditEntry,
  now: string = new Date().toISOString(),
): Promise<void> {
  try {
    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        entry.subject ?? null,
        entry.actor ?? null,
        entry.action,
        entry.table_name ?? null,
        entry.source,
        now,
      )
      .run();
  } catch (e) {
    console.error("writeAudit failed", { action: entry.action, source: entry.source, error: String(e) });
  }
}

/** countAuditSince's filter: exactly one of `subject` or `actor`. */
export type AuditCountFilter =
  | { subject: string; actor?: never; action: string; sinceMs: number }
  | { actor: string; subject?: never; action: string; sinceMs: number };

/** Rows of `action` for one subject or one actor whose created_at is at or
 *  after `sinceMs` (epoch ms; created_at is ISO-Z, so the string compare is a
 *  time compare). Row counts are what limits count (meeting find writes one
 *  row per provider call). Unlike writeAudit this never swallows a failure:
 *  a limit must not read an outage as zero. */
export async function countAuditSince(db: D1Database, f: AuditCountFilter): Promise<number> {
  const bySubject = typeof f.subject === "string";
  if (bySubject === (typeof f.actor === "string")) throw new Error("countAuditSince: exactly one of subject or actor");
  const column = bySubject ? "subject" : "actor";
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE ${column} = ? AND action = ? AND created_at >= ?`)
    .bind(bySubject ? f.subject : f.actor, f.action, new Date(f.sinceMs).toISOString())
    .first<{ n: number }>();
  return row?.n ?? 0;
}
