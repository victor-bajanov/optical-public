// The group-placement memo's JSON path and the SQL a whole-body writer uses
// to keep it (G19). No imports, so the low-level repositories (db/d1.ts,
// meetings/sync.ts) can take it without memo.ts's dependencies. The memo
// itself: group-moves/memo.ts.

export const GROUP_PLACEMENT_PATH = "$.group_placement";
const PATH = GROUP_PLACEMENT_PATH;

/** The SET expression for a writer that rewrites the whole body from a read
 *  (PATCH's row UPDATE, the meeting sync's refresh): the new body with the
 *  memo as stored in the row AT WRITE TIME, not as read. Memo writes leave
 *  `updated_at` alone, so no updated_at CAS can see one landing between the
 *  read and the write; this keeps a stamp, clear or committed_at made there.
 *  No stored key: the new body's copy is removed. A stored value is copied
 *  verbatim (`->` yields its JSON text, so a string stays a string). Bind
 *  `bodyKeepingStoredPlacementBinds(json)` where the expression appears. */
export const BODY_KEEPING_STORED_PLACEMENT_SQL =
  `CASE WHEN json_type(body, '${PATH}') IS NULL THEN json_remove(?, '${PATH}') ` +
  `ELSE json_set(?, '${PATH}', body -> '${PATH}') END`;

/** The binds for BODY_KEEPING_STORED_PLACEMENT_SQL: the new body, once per
 *  CASE arm. */
export function bodyKeepingStoredPlacementBinds(bodyJson: string): [string, string] {
  return [bodyJson, bodyJson];
}
