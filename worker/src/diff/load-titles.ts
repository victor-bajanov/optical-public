import { delegationEnabled } from "../auth/credential-route";
export async function loadTitleMap(
  db: D1Database,
  ownerSubject: string,
  ids: string[],
): Promise<Record<string, string>> {
  if (!ownerSubject) throw new Error("owner_scope_missing");
  const out: Record<string, string> = {};
  if (ids.length === 0) return out;
  const placeholders = ids.map(() => "?").join(",");
  const r = await db
    .prepare(`SELECT id, body FROM tasks WHERE id IN (${placeholders}) AND owner_subject = ?`)
    .bind(...ids, ownerSubject)
    .all<{ id: string; body: string }>();
  for (const row of r.results ?? []) {
    const parsed = JSON.parse(row.body) as { title?: string };
    if (parsed.title) out[row.id] = parsed.title;
  }
  return out;
}

/** Delegated access, decision 37: the ids of `ownerSubject`'s tasks whose
 *  title may be a PRIVATE calendar event's: source.private true, or (fail
 *  closed) an owned-meeting row not marked private: false by meetings/sync.ts.
 *  Same rule as isPrivateTaskBody (delegations/private-access.ts). A delegate
 *  without private-event access reads their titles as "Busy". */
export async function loadPrivateTaskIds(db: D1Database, ownerSubject: string): Promise<Set<string>> {
  if (!ownerSubject) throw new Error("owner_scope_missing");
  const r = await db
    .prepare(
      `SELECT id FROM tasks WHERE owner_subject = ?
          AND (json_extract(body, '$.source.private') = 1
               OR (json_extract(body, '$.source.kind') = 'meeting'
                   AND COALESCE(json_extract(body, '$.source.private'), 1) <> 0))`,
    )
    .bind(ownerSubject)
    .all<{ id: string }>();
  return new Set((r.results ?? []).map((row) => row.id));
}

/** Decision 37's privacy-marker inputs to buildReplanEmailModel, behind the
 *  one flag check: under DELEGATION_ENABLED the owner's private task ids
 *  (loadPrivateTaskIds) and the resolve's warnings that name a private
 *  meeting; flag off nothing is read and the model carries no markers
 *  (today's snapshot, byte for byte). Spread into the model input. */
export async function replanModelInputs(
  env: { DB: D1Database; DELEGATION_ENABLED?: string; MEMBERSHIP_ALLOWLIST?: string },
  ownerSubject: string,
  result: { privateWarnings: readonly string[] },
): Promise<{ privateTaskIds?: string[]; privateWarnings?: readonly string[] }> {
  if (!delegationEnabled(env)) return {};
  return { privateTaskIds: [...(await loadPrivateTaskIds(env.DB, ownerSubject))], privateWarnings: result.privateWarnings };
}
