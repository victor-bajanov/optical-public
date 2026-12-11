// The group-placement memo (plan internal design notes,
// "The memo", G-D16, G-D17, G-D19e, "Deviations recorded during the build"):
// a meeting task row's record of the last group-cost decision a resolve made
// for it, at `tasks.body.group_placement`. Server-written only. The resolve
// stamps it (G8: a move, a hold, or an unresolved clash, which names no
// slot); commit reads it to decide whether a meeting move needs the
// free/busy re-check, clears it when the re-check finds the move stale, and
// stamps `committed_at` when a fit move lands (the fit cool-down's clock).
// The replan mailers claim `warned_fingerprint` before mailing an unresolved
// clash and release it when the mail did not go (G-D18, clash-notice.ts).
//
// Two kinds of field. The DECISION (`at`, `kind`, `from`, `to`, `fingerprint`,
// `certified`, `attendees`, `optical`, `recheck`) is replaced whole by each
// stamp and dropped by a clear. The FACTS (`committed_at`, `warned_fingerprint`)
// outlive decisions: a stamp keeps the stored ones and never writes its own, a
// clear keeps them (removing the key only when there are none), so a restamp
// can't reset the fit cool-down or re-send an unresolved-clash mail.
//
// Every write touches `$.group_placement` alone and leaves the `updated_at`
// column alone (the stampMovableVerdicts pattern): a decision is not a
// user-visible edit of the task, and a concurrent write to any other part of
// the body is not clobbered. The clear is compare-and-set on the decision the
// caller read (its `at`, `to` and fingerprint), so a decision a concurrent
// resolve restamped since survives. The resolve's own writes are also gated on
// its plan still being stored (`MemoGate`): they run after the plan insert and
// the supersede, so a resolve whose plan a concurrent one deleted leaves no
// decision behind for a plan it did not produce. Since memo writes don't move
// `updated_at`, the two writers that rewrite the whole body from a read
// (PATCH's row UPDATE, the meeting sync's refresh) take the memo from the row
// at write time in SQL (memo-sql.ts, G19), so neither writes a stale copy back.
//
// `recheck` keys each participant by participantTag, a keyed HMAC of the
// address, never the address: the body is returned over the API.

import type { Env } from "../env";
import { keyedSubjectMac } from "../util/log-redact";
import { normaliseAddress } from "../util/address";
import { PARTICIPANT_TAG_HEX_CHARS } from "./config";
import { GROUP_PLACEMENT_PATH as PATH } from "./memo-sql";

export const GROUP_PLACEMENT_KEY = "group_placement";

export type GroupPlacementKind = "fit" | "displaced";

/** One participant's busy over the chosen slot, as the decision's free/busy
 *  read showed it: `p` is participantTag(address), `busy` ISO-Z pairs. */
export interface RecheckEntry {
  p: string;
  busy: [string, string][];
}

export interface GroupPlacementFacts {
  /** When the last fit move committed; drives the fit cool-down. */
  committed_at?: string;
  /** The clash whose unresolved-clash mail was sent (G-D18). */
  warned_fingerprint?: string;
}

export interface GroupPlacementMemo extends GroupPlacementFacts {
  /** When the resolve decided (ISO-Z). */
  at: string;
  kind: GroupPlacementKind;
  /** The meeting's start when decided. */
  from: string;
  /** The decided start; equal to `from` for a hold (kind "fit") and for an
   *  unresolved clash (kind "displaced": no slot was found, see
   *  memoIsUnresolvedClash). */
  to: string;
  fingerprint: string;
  certified: boolean;
  attendees: number;
  optical: number;
  /** Commit's re-check snapshot (G-D17). Absent: commit skips the move. */
  recheck?: RecheckEntry[];
}

const KINDS: ReadonlySet<string> = new Set<GroupPlacementKind>(["fit", "displaced"]);

function isInstant(v: unknown): v is string {
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function parsePair(b: unknown): [string, string] | null {
  if (!Array.isArray(b)) return null;
  const [s, e, ...rest] = b as unknown[];
  if (rest.length > 0 || !isInstant(s) || !isInstant(e)) return null;
  return [s, e];
}

function parseRecheck(v: unknown): RecheckEntry[] | null {
  if (!Array.isArray(v)) return null;
  const out: RecheckEntry[] = [];
  for (const e of v) {
    if (!isObject(e) || typeof e.p !== "string" || !Array.isArray(e.busy)) return null;
    const busy: [string, string][] = [];
    for (const b of e.busy) {
      const pair = parsePair(b);
      if (!pair) return null;
      busy.push(pair);
    }
    out.push({ p: e.p, busy });
  }
  return out;
}

/** The facts on a stored memo (full or facts-only); malformed ones dropped. */
export function parseGroupPlacementFacts(value: unknown): GroupPlacementFacts {
  if (!isObject(value)) return {};
  const facts: GroupPlacementFacts = {};
  if (isInstant(value.committed_at)) facts.committed_at = value.committed_at;
  if (typeof value.warned_fingerprint === "string") facts.warned_fingerprint = value.warned_fingerprint;
  return facts;
}

/** The memo in a task body's `group_placement`, or null when absent, facts
 *  only, or malformed (every reader treats that as no decision). A malformed
 *  `recheck` alone is dropped, keeping the rest. Keys the type doesn't name
 *  are dropped from the returned value (they stay in D1: commit's writes
 *  never rewrite the memo from this value). */
export function parseGroupPlacementMemo(value: unknown): GroupPlacementMemo | null {
  if (!isObject(value)) return null;
  const v = value;
  if (!isInstant(v.at) || !isInstant(v.from) || !isInstant(v.to)) return null;
  if (typeof v.kind !== "string" || !KINDS.has(v.kind)) return null;
  if (typeof v.fingerprint !== "string") return null;
  if (typeof v.certified !== "boolean") return null;
  if (!isCount(v.attendees) || !isCount(v.optical)) return null;
  if (v.committed_at !== undefined && !isInstant(v.committed_at)) return null;
  if (v.warned_fingerprint !== undefined && typeof v.warned_fingerprint !== "string") return null;
  const memo: GroupPlacementMemo = {
    at: v.at,
    kind: v.kind as GroupPlacementKind,
    from: v.from,
    to: v.to,
    fingerprint: v.fingerprint,
    certified: v.certified,
    attendees: v.attendees,
    optical: v.optical,
    ...parseGroupPlacementFacts(v),
  };
  const recheck = v.recheck === undefined ? null : parseRecheck(v.recheck);
  if (recheck) memo.recheck = recheck;
  return memo;
}

/** A participant's key in `recheck`: HMAC(hashingKey, label + normalised
 *  address), hex, truncated. Throws (crypto_key_missing) without a key. */
export async function participantTag(env: Env, address: string): Promise<string> {
  const mac = await keyedSubjectMac(env, "group-move-participant:", normaliseAddress(address));
  return mac.slice(0, PARTICIPANT_TAG_HEX_CHARS);
}

/** participantTag bound to `env`, for callers that take a tagger. */
export function participantTagger(env: Env): (address: string) => Promise<string> {
  return (address) => participantTag(env, address);
}

/** Two ISO instants name the same moment (offsets may differ). */
export const sameInstant = (a: string, b: string): boolean => Date.parse(a) === Date.parse(b);

/** True when the memo records the decision to move the meeting to `to`,
 *  wherever it is now. A hold (to == from) never names a move. */
export function memoNamesMove(memo: GroupPlacementMemo, to: string): boolean {
  if (sameInstant(memo.from, memo.to)) return false;
  return sameInstant(memo.to, to);
}

/** True when the memo records an unresolved clash: a displaced meeting the
 *  resolve found no common slot for (`kind: "displaced"`, `to == from`, no
 *  snapshot). It stands for the kind's fallback, not for a slot: a found
 *  meeting stays frozen, an ordinary one takes the organiser-only move. */
export function memoIsUnresolvedClash(memo: GroupPlacementMemo): boolean {
  return memo.kind === "displaced" && sameInstant(memo.from, memo.to);
}

/** True when the memo is about the meeting where it is now (`from` is the
 *  live start) and decided something other than moving it to `to`: another
 *  slot, or a hold. A plan that moves it to `to` anyway did not come from the
 *  resolve that stamped this memo, so the move was never the group's
 *  decision. An unresolved-clash memo decides no slot and never says so. */
export function memoDecidedOtherwise(memo: GroupPlacementMemo, liveStart: string, to: string): boolean {
  if (!sameInstant(memo.from, liveStart) || memoIsUnresolvedClash(memo)) return false;
  return !memoNamesMove(memo, to);
}

/** The stored facts as a JSON object with no null keys (json_patch drops a
 *  null member), '{}' when there are none. */
const STORED_FACTS =
  `json_patch('{}', json_object('committed_at', json_extract(body, '${PATH}.committed_at'), ` +
  `'warned_fingerprint', json_extract(body, '${PATH}.warned_fingerprint')))`;

/** Makes a memo write conditional on the owner's plan `planHash` still being
 *  in proposed_plans (a superseded pending plan is hard-deleted). */
export interface MemoGate {
  planHash: string;
}

const PLAN_STORED = ` AND EXISTS (SELECT 1 FROM proposed_plans WHERE plan_hash = ? AND subject = ?)`;

/** Write `memo` as the task's decision, keeping the stored facts. The memo's
 *  own facts are dropped: only commit (committed_at) and the clash-notice
 *  claim/release (warned_fingerprint) write them. Owner-scoped. With `gate`,
 *  only while that plan is stored. */
export function stampGroupPlacementStmt(
  db: D1Database,
  ownerSubject: string,
  taskId: string,
  memo: GroupPlacementMemo,
  gate?: MemoGate,
): D1PreparedStatement {
  const { committed_at: _committed, warned_fingerprint: _warned, ...decision } = memo;
  const sql =
    `UPDATE tasks SET body = json_set(body, '${PATH}', json_patch(${STORED_FACTS}, json(?))) ` +
    `WHERE id = ? AND owner_subject = ?`;
  const binds = [JSON.stringify(decision), taskId, ownerSubject];
  return gate === undefined
    ? db.prepare(sql).bind(...binds)
    : db.prepare(sql + PLAN_STORED).bind(...binds, gate.planHash, ownerSubject);
}

/** The compare-and-set predicate: the stored decision is still the one read. */
const CAS =
  `json_extract(body, '${PATH}.at') = ? AND json_extract(body, '${PATH}.to') = ? ` +
  `AND json_extract(body, '${PATH}.fingerprint') = ?`;

/** Drop the task's decision, only while it is still `expected`; the facts
 *  stay (the key goes when there are none). With `gate`, only while that plan
 *  is stored. */
export function clearGroupPlacementStmt(
  db: D1Database,
  ownerSubject: string,
  taskId: string,
  expected: GroupPlacementMemo,
  gate?: MemoGate,
): D1PreparedStatement {
  const sql =
    `UPDATE tasks SET body = CASE WHEN ${STORED_FACTS} = '{}' THEN json_remove(body, '${PATH}') ` +
    `ELSE json_set(body, '${PATH}', json(${STORED_FACTS})) END ` +
    `WHERE id = ? AND owner_subject = ? AND ${CAS}`;
  const binds = [taskId, ownerSubject, expected.at, expected.to, expected.fingerprint];
  return gate === undefined
    ? db.prepare(sql).bind(...binds)
    : db.prepare(sql + PLAN_STORED).bind(...binds, gate.planHash, ownerSubject);
}

/** Stamp `committed_at` (a fit move landed) on whatever memo is stored, or
 *  record it alone when none is. Owner-scoped; no decision CAS: the move
 *  landed whichever decision is stored now. */
export function markGroupPlacementCommittedStmt(
  db: D1Database,
  ownerSubject: string,
  taskId: string,
  committedAt: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE tasks SET body = json_set(body, '${PATH}', json_patch(` +
        `CASE WHEN json_type(body, '${PATH}') = 'object' THEN json_extract(body, '${PATH}') ELSE '{}' END, ` +
        `json_object('committed_at', ?))) WHERE id = ? AND owner_subject = ?`,
    )
    .bind(committedAt, taskId, ownerSubject);
}

const WARNED = `${PATH}.warned_fingerprint`;

/** The stored memo object, '{}' when there is none (facts may stand alone). */
const STORED_OBJECT = `CASE WHEN json_type(body, '${PATH}') = 'object' THEN json_extract(body, '${PATH}') ELSE '{}' END`;

/** Claim an unresolved clash for its notice (G-D18): record `fingerprint` as
 *  `warned_fingerprint`, compare-and-set on `previous` (the stored value the
 *  caller read, null for none), so of two concurrent senders one wins.
 *  Changes 1 row when claimed. Owner-scoped; facts-rule safe: the decision
 *  and committed_at stay, a missing memo becomes the fact alone. */
export function claimClashWarningStmt(
  db: D1Database,
  ownerSubject: string,
  taskId: string,
  fingerprint: string,
  previous: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE tasks SET body = json_set(body, '${PATH}', json_patch(${STORED_OBJECT}, json_object('warned_fingerprint', ?1))) ` +
        `WHERE id = ?2 AND owner_subject = ?3 AND json_extract(body, '${WARNED}') IS ?4`,
    )
    .bind(fingerprint, taskId, ownerSubject, previous);
}

/** Undo a claim whose notice didn't go out, only while it is still the stored
 *  value: back to `previous`, or the fact removed (and the key with it when
 *  nothing else is left, as a clear does). */
export function releaseClashWarningStmt(
  db: D1Database,
  ownerSubject: string,
  taskId: string,
  fingerprint: string,
  previous: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE tasks SET body = CASE ` +
        `WHEN ?1 IS NOT NULL THEN json_set(body, '${WARNED}', ?1) ` +
        `WHEN json_remove(json_extract(body, '${PATH}'), '$.warned_fingerprint') = '{}' THEN json_remove(body, '${PATH}') ` +
        `ELSE json_remove(body, '${WARNED}') END ` +
        `WHERE id = ?2 AND owner_subject = ?3 AND json_extract(body, '${WARNED}') = ?4`,
    )
    .bind(previous, taskId, ownerSubject, fingerprint);
}

/** Deep equality of two JSON values, ignoring object key order (a PATCH echo
 *  of a stored memo needn't keep its keys in order). A key present only as
 *  `undefined` on one side counts as present. */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  }
  const ak = Object.keys(a as object);
  const bk = Object.keys(b as object);
  if (ak.length !== bk.length) return false;
  const bo = b as Record<string, unknown>;
  return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && sameJsonValue((a as Record<string, unknown>)[k], bo[k]));
}
