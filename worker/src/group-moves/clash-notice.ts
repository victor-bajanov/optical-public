// The unresolved-clash notice, once per clash (plan
// internal design notes G-D18, card G13).
//
// A resolve that finds no common slot for a displaced meeting warns
// "<title>: unresolved_clash" and reports the clash's fingerprint
// (ResolveResult.unresolvedClashes). The replan mailers (the webhook replan,
// replanNow, the Monday cron) mail that warning even when the plan has
// nothing else to accept, but only for a clash whose fingerprint differs from
// the meeting row's memo fact `warned_fingerprint`. Before mailing they claim
// each new clash (compare-and-set on the value read, memo.ts
// claimClashWarningStmt), and release the claim when the mail did not go out,
// so two concurrent replans can't both mail one clash and a failed send is
// retried by the next resolve. A plan with other changes is mailed as before
// whatever its clashes; its send claims them too, so the same clash isn't
// mailed again on its own.
import type { UnresolvedClash } from "./orchestrate";
import { claimClashWarningStmt, releaseClashWarningStmt } from "./memo";

export interface ClaimedClash extends UnresolvedClash {
  /** The warned_fingerprint the claim replaced (null: none), for a release. */
  previous: string | null;
}

interface StoredWarning {
  id: string;
  warned: string | null;
}

async function storedWarnings(db: D1Database, owner: string, clashes: readonly UnresolvedClash[]): Promise<Map<string, string | null>> {
  if (clashes.length === 0) return new Map();
  const ids = [...new Set(clashes.map((c) => c.taskId))];
  const r = await db
    .prepare(
      `SELECT id, json_extract(body, '$.group_placement.warned_fingerprint') AS warned FROM tasks ` +
        `WHERE owner_subject = ? AND id IN (${ids.map(() => "?").join(", ")})`,
    )
    .bind(owner, ...ids)
    .all<StoredWarning>();
  return new Map((r.results ?? []).map((row) => [row.id, typeof row.warned === "string" ? row.warned : null]));
}

/** Claim every clash not yet mailed (its row exists and its stored
 *  warned_fingerprint differs); returns the ones this caller won. A row
 *  holds at most one clash per resolve (one per displaced meeting). */
export async function claimClashNotices(db: D1Database, owner: string, clashes: readonly UnresolvedClash[]): Promise<ClaimedClash[]> {
  const stored = await storedWarnings(db, owner, clashes);
  const claimed: ClaimedClash[] = [];
  for (const c of clashes) {
    if (!stored.has(c.taskId)) continue;
    const previous = stored.get(c.taskId) ?? null;
    if (previous === c.fingerprint) continue;
    const r = await claimClashWarningStmt(db, owner, c.taskId, c.fingerprint, previous).run();
    if ((r.meta.changes ?? 0) > 0) claimed.push({ ...c, previous });
  }
  return claimed;
}

/** Undo claims whose notice did not go out (each only while still stored). */
export async function releaseClashNotices(db: D1Database, owner: string, claimed: readonly ClaimedClash[]): Promise<void> {
  if (claimed.length === 0) return;
  await db.batch(claimed.map((c) => releaseClashWarningStmt(db, owner, c.taskId, c.fingerprint, c.previous)));
}

/** Run `send` holding `claimed`: keep the claims only when `delivered` says
 *  the mail went out (default: whenever `send` returns); a throw releases
 *  them and rethrows. */
export async function sendHoldingClaims<T>(
  db: D1Database,
  owner: string,
  claimed: readonly ClaimedClash[],
  send: () => Promise<T>,
  delivered: (result: T) => boolean = () => true,
): Promise<T> {
  let result: T;
  try {
    result = await send();
  } catch (e) {
    await releaseClashNotices(db, owner, claimed);
    throw e;
  }
  if (!delivered(result)) await releaseClashNotices(db, owner, claimed);
  return result;
}
