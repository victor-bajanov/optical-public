// Delegated access, SR-50 (security review 2026-11-10): how recent a pair's
// last successful verification (delegations.verified_at) must be.
//  - VERIFIED_MAX_AGE_MS: the act-as fast path (act-as.ts) and discoverPair's
//    "existing" shortcut serve a row with no provider call only while it was
//    verified within this window; an older row goes to the live verify. The
//    daily 04:00 pass re-stamps every row, so a healthy pair never leaves the
//    fast path while the cron runs; one missed pass costs each active pair one
//    live verify per window.
//  - UNVERIFIED_GRACE_MS: the daily pass flips an active row whose delegate
//    can't prove access (no usable credential, a rejected grant) to
//    access_lost once its last verification is older than this: two daily
//    passes after the first failure, so one bad day never flips a pair.
// Code constants, not vars: nothing to deploy, no operator reason to tune.

export const VERIFIED_MAX_AGE_MS = 26 * 3_600_000;
export const UNVERIFIED_GRACE_MS = 48 * 3_600_000;

/** True when `verifiedAt` (ISO) lies within `maxAgeMs` before `now`. NULL or
 *  unparseable means never verified: false. */
export function verifiedWithin(verifiedAt: string | null, now: Date, maxAgeMs: number): boolean {
  if (!verifiedAt) return false;
  const at = Date.parse(verifiedAt);
  return Number.isFinite(at) && now.getTime() - at < maxAgeMs;
}
