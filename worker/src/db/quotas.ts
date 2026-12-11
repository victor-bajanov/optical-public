// SR-02: per-owner row quotas on the tables a /v1 create grows and nothing
// prunes (plan 2026-11-10-secfix-wave-3 §2c, §3; the tasks quota lives in
// db/d1.ts). Each is generous on purpose, many times a heavy user's lifetime
// use, so only a client filling storage on purpose reaches one. The count is
// evaluated inside the INSERT (INSERT … SELECT … WHERE (SELECT COUNT(*) …) < ?),
// so a concurrent burst at the boundary admits exactly one row. A refusal is
// 409 quota_exceeded {resource, limit}: a conflict, not a 429 "wait".
//
// Templates can be deleted, so their quota is a plain count. Projects, polls
// and feeds can't be freed through the API (no delete op; deleting a feed only
// revokes it), so a plain count would be a lifetime ceiling on legitimate use:
// those count only rows created in the last QUOTA_WINDOW_DAYS. The limits are
// per rolling year, still far above a heavy user's year.
import { z } from "@hono/zod-openapi";
import { requireOwner } from "./d1";

/** Projects, polls and feeds count rows created in this many days. */
export const QUOTA_WINDOW_DAYS = 365;

/** The ISO instant a windowed quota counts from: rows with created_at after it.
 *  Every created_at these tables hold is a toISOString() value, so the string
 *  comparison is a time comparison. */
export function quotaWindowStart(now: Date = new Date()): string {
  return new Date(now.getTime() - QUOTA_WINDOW_DAYS * 86_400_000).toISOString();
}

/** A power user keeps ≈ 30. Bounds the recurrence sweep per week (≤ 7 rows
 *  per template), not in total: a resolve window can be 366 days, so the
 *  sweep's total is RECURRENCE_ROW_CEILING (`db/d1.ts`). */
export const TEMPLATES_ROW_QUOTA = 500;
/** Per rolling 365 days; a power user creates ≈ 50 a year. */
export const PROJECTS_ROW_QUOTA = 500;
/** Per rolling 365 days, every status counted (booked and cancelled polls are
 *  kept): 5 polls a week is 260 a year. */
export const POLLS_ROW_QUOTA = 2_000;
/** Per rolling 365 days, revoked rows counted (revoking keeps the row): weekly
 *  create + revoke is 52 a year. The 10-active cap (MAX_ACTIVE_FEEDS) is separate. */
export const FEEDS_ROW_QUOTA = 1_000;

export type QuotaResource = "tasks" | "templates" | "projects" | "polls" | "feeds";

export interface QuotaExceededBody<R extends QuotaResource = QuotaResource> {
  error: "quota_exceeded";
  resource: R;
  limit: number;
}

export function quotaExceeded<R extends QuotaResource>(resource: R, limit: number): QuotaExceededBody<R> {
  return { error: "quota_exceeded", resource, limit };
}

/** The 409 response of a quota-checked create, for its route's `responses`. */
export function quotaExceededResponse<R extends QuotaResource>(resource: R, limit: number, scope: string, remedy: string) {
  return {
    409: {
      content: {
        "application/json": {
          schema: z.object({
            error: z.literal("quota_exceeded"),
            resource: z.literal(resource).describe("The resource whose per-owner row quota is full."),
            limit: z.number().int().describe(`The quota: ${scope}.`),
          }),
        },
      },
      description: `quota_exceeded: the owner is at the maximum of ${limit.toLocaleString("en-US")} ${scope}. Nothing is written. ${remedy}`,
    },
  } as const;
}

/** Insert a NEW `(id, owner_subject, body)` row unless the owner already has
 *  `quota` rows in `table` created after `windowStart`. The table has no
 *  created_at column, so the body's created_at (an ISO string the create route
 *  always sets) is the age; a row without one is not counted. No upsert
 *  clause: the caller mints a fresh id (putJsonRow stays the upsert for
 *  PATCH). Returns whether the row was written. */
export async function insertJsonRowWithinQuota(
  db: D1Database, ownerSubject: string, table: "projects", id: string, body: unknown, quota: number,
  windowStart: string = quotaWindowStart(),
): Promise<boolean> {
  const owner = requireOwner(ownerSubject);
  const r = await db
    .prepare(
      `INSERT INTO ${table} (id, owner_subject, body)
       SELECT ?, ?, ?
       WHERE (SELECT COUNT(*) FROM ${table}
              WHERE owner_subject = ? AND json_extract(body, '$.created_at') > ?) < ?`,
    )
    .bind(id, owner, JSON.stringify(body), owner, windowStart, quota)
    .run();
  return r.meta.changes === 1;
}
