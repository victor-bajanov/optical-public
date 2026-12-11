import { materialiseTemplate, type TemplateRow, type NewTaskInsert } from "./materialise";
import { RECURRENCE_ROW_CEILING } from "../db/d1";

export interface SweepResult {
  created: number;
  /** Occurrences not inserted because the owner is at the row ceiling. */
  capped: number;
}

/**
 * Pre-solve sweep. For every active template OWNED BY `ownerSubject`, materialise
 * concrete tasks for occurrences inside [windowStart, windowEnd) that don't
 * already have an instance (matched by template_id + the immutable occurrence_date
 * column) and aren't on the EXDATE skip list (template_exclusions). The INSERT uses
 * INSERT OR IGNORE against the tasks(owner_subject, template_id, occurrence_date)
 * UNIQUE index so concurrent sweeps can't double-create. Reads and the INSERT are
 * owner-scoped so a sweep for one user can never see or create another user's
 * rows; fails closed on an empty owner.
 *
 * SR-02: the owner's task rows (any source, any status) stop at `ceiling`
 * (RECURRENCE_ROW_CEILING). A pre-count truncates the inserts, in materialise
 * order, to the room left (log `recurrence_sweep_capped`), and every INSERT
 * re-counts inside itself, so concurrent resolves can't overshoot.
 */
export async function runRecurrenceSweep(
  db: D1Database,
  ownerSubject: string,
  windowStart: string,
  windowEnd: string,
  homeTz: string,
  opts?: { ceiling?: number },
): Promise<SweepResult> {
  const ceiling = opts?.ceiling ?? RECURRENCE_ROW_CEILING;
  const wanted = await materialiseSweep(db, ownerSubject, windowStart, windowEnd, homeTz);
  if (wanted.length === 0) return { created: 0, capped: 0 };

  const held = (await db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = ?")
    .bind(ownerSubject)
    .first<{ n: number }>())?.n ?? 0;
  const room = Math.max(ceiling - held, 0);
  const inserts = wanted.slice(0, room);
  const capped = wanted.length - inserts.length;
  if (capped > 0) console.warn("recurrence_sweep_capped", { wanted: wanted.length, room, ceiling });
  if (inserts.length === 0) return { created: 0, capped };

  const stmt = db.prepare(
    `INSERT OR IGNORE INTO tasks (id, owner_subject, body, template_id, project_id, status, created_at, updated_at, occurrence_date)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM tasks WHERE owner_subject = ?) < ?`,
  );
  const batch = inserts.map((r) =>
    stmt.bind(
      r.id, ownerSubject, JSON.stringify(r.body), r.template_id, r.project_id, r.status, r.created_at, r.updated_at, r.occurrence_date,
      ownerSubject, ceiling,
    ),
  );
  const results = await db.batch(batch);
  // INSERT OR IGNORE: a row absorbed by the UNIQUE constraint reports changes=0.
  const created = results.reduce((n, res) => n + (res.meta.changes ?? 0), 0);
  return { created, capped };
}

/**
 * The sweep's read and compute half: the template instances runRecurrenceSweep
 * would insert for this owner and window, in insert order, without writing
 * anything. The meeting find's read-only prepare (planning/prepare-problem.ts)
 * merges these into the task set it builds the problem from, so a find never
 * writes an occurrence into another user's tasks table. Owner-scoped reads;
 * fails closed on an empty owner.
 */
export async function materialiseSweep(
  db: D1Database,
  ownerSubject: string,
  windowStart: string,
  windowEnd: string,
  homeTz: string,
): Promise<NewTaskInsert[]> {
  if (!ownerSubject) throw new Error("owner_scope_missing");

  // active_from/active_until live in body and are read by materialiseTemplate from
  // the parsed body, so the row only needs id + body here.
  const tplRows = await db
    .prepare("SELECT id, body FROM task_templates WHERE owner_subject = ?")
    .bind(ownerSubject)
    .all<{ id: string; body: string }>();

  // Existing occurrences: read the immutable occurrence_date column directly — no
  // body parsing, no instant-date reconstruction (that was RC1).
  const existing = await db
    .prepare("SELECT template_id, occurrence_date FROM tasks WHERE template_id IS NOT NULL AND occurrence_date IS NOT NULL AND owner_subject = ?")
    .bind(ownerSubject)
    .all<{ template_id: string; occurrence_date: string }>();

  // EXDATE skip list: occurrences the user deleted must not be re-materialised.
  const excluded = await db
    .prepare("SELECT template_id, occurrence_date FROM template_exclusions WHERE owner_subject = ?")
    .bind(ownerSubject)
    .all<{ template_id: string; occurrence_date: string }>();

  const occurrencesByTemplate = new Map<string, Set<string>>();
  for (const row of existing.results ?? []) {
    let set = occurrencesByTemplate.get(row.template_id);
    if (!set) { set = new Set(); occurrencesByTemplate.set(row.template_id, set); }
    set.add(row.occurrence_date);
  }

  const exclusionsByTemplate = new Map<string, Set<string>>();
  for (const row of excluded.results ?? []) {
    let set = exclusionsByTemplate.get(row.template_id);
    if (!set) { set = new Set(); exclusionsByTemplate.set(row.template_id, set); }
    set.add(row.occurrence_date);
  }

  const inserts: NewTaskInsert[] = [];
  for (const row of tplRows.results ?? []) {
    const tpl: TemplateRow = { id: row.id, body: JSON.parse(row.body) };
    const existingDates = occurrencesByTemplate.get(row.id) ?? new Set<string>();
    const excludedDates = exclusionsByTemplate.get(row.id) ?? new Set<string>();
    const newRows = materialiseTemplate(tpl, windowStart, windowEnd, existingDates, homeTz, excludedDates);
    inserts.push(...newRows);
  }
  return inserts;
}
