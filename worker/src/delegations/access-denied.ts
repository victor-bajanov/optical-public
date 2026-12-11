import type { Env } from "../env";
import { CalendarAccessDeniedError, type DelegatedPair } from "../providers/calendar-provider";
import { getDelegation } from "../db/delegations";
import { delegationEnabled } from "../auth/credential-route";
import { discoveryDeps, markLost, type DiscoveryDeps } from "./discover";
import { reverifyVerdict } from "./reverify-verdict";
import { releaseChannelsArmedBy, type ReleaseViaCredential } from "./channel-release";
import { log } from "../util/json-log";

// Delegated access (plan internal design notes §4.2
// scenarios E and F, §4.3, §4.12 invariants 4 and 6): the ONE thing every
// path does with a CalendarAccessDeniedError, the API (the v1 middleware and
// resolve, middleware/calendar-access-denied.ts) and the background ones (the
// Monday cron, the resolve coordinator, the booking-decline sweep, the push
// channel path). The pair handled is the one the route-aware factory stamped
// onto the error (index-providers.ts calendarForRoute): the credential the
// failed call really used, never a route re-resolved afterwards, which may
// have moved in between. The error alone never flips a delegation: a 403/404
// can be event-level (a private item, a meeting someone else organises, an
// event the principal deleted) while the share still stands. So the pair is
// re-verified with the delegate's own token, WITHOUT inserting the calendar
// back into their list (scenario F), and only a reading that says the access
// is gone marks it access_lost (discovery's markLost: audit + both notices,
// once) and stops and forgets every channel that delegate armed on the
// principal's calendar (delegations/channel-release.ts). Log lines carry
// reasons, never an address.

export type AccessDeniedVerdict =
  /** Re-verified: no write access. The row is now access_lost and the
   *  delegate's channels on the principal are released. */
  | "lost"
  /** Re-verified: still writable. The denial was about one event. */
  | "still_writable"
  /** The verify could not run (throttled, 5xx, missing scope, no verify
   *  branch for the provider yet). Nothing changed. */
  | "unverified"
  /** No active row for the pair: nothing to re-verify. */
  | "no_row";

export interface DelegatedDenialOptions {
  now?: Date;
  deps?: DiscoveryDeps;
  /** How a released channel is stopped (channel-release's default: the
   *  credential that armed it). */
  viaCredential?: ReleaseViaCredential;
}

/**
 * Handle a provider failure that may be a delegated access denial. Null when
 * it is not one this handles: not a CalendarAccessDeniedError, one with no
 * stamped pair (not raised by a delegated route's provider: an own route
 * behaves exactly as before), or DELEGATION_ENABLED off (the kill switch:
 * nothing is read). Otherwise the stamped pair's verdict. Never throws: every
 * caller is an error path (a cron, the DO alarm, a request's catch). A
 * writable reading for a calendar other than the row's target is not this
 * pair's access: lost, reason target_mismatch, with no notices (it is not a
 * withdrawn share; reverify-verdict.ts).
 */
export async function handleDelegatedDenial(
  env: Env,
  err: unknown,
  opts: DelegatedDenialOptions = {},
): Promise<AccessDeniedVerdict | null> {
  if (!(err instanceof CalendarAccessDeniedError) || !err.delegation || !delegationEnabled(env)) return null;
  const pair = err.delegation;
  let verdict: AccessDeniedVerdict;
  try {
    verdict = await reverify(env, pair, err, opts);
  } catch (e) {
    log("delegation_access_denied", { reason: err.reason, verdict: "unverified", error: e instanceof Error ? e.name : "unknown" });
    return "unverified";
  }
  if (verdict === "lost") {
    try {
      await releaseChannelsArmedBy(env, pair.delegate, { owner: pair.principal, viaCredential: opts.viaCredential });
    } catch (e) {
      console.warn("delegation_channel_release_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
  }
  return verdict;
}

async function reverify(
  env: Env,
  { principal, delegate }: DelegatedPair,
  err: CalendarAccessDeniedError,
  opts: DelegatedDenialOptions,
): Promise<AccessDeniedVerdict> {
  const row = await getDelegation(env.DB, principal, delegate);
  if (!row || row.status !== "active") return "no_row";
  const deps = discoveryDeps(opts.deps);
  let result;
  try {
    // A Microsoft row is checked against its anchor: an address that now
    // names another directory object is not this pair's access (card T12).
    result = await deps.verifierFor(env, delegate, row.provider).verify(row.calendar_target, { insert: false, expectAnchor: row.principal_anchor });
  } catch (e) {
    log("delegation_access_denied", {
      reason: err.reason, verdict: "unverified", error: e instanceof Error ? e.name : "unknown",
    });
    return "unverified";
  }
  const verdict = reverifyVerdict(row, result);
  if (verdict.kind === "writable") {
    log("delegation_access_denied", { reason: err.reason, verdict: "still_writable" });
    return "still_writable";
  }
  // markLost's CAS makes a concurrent flip a no-op; either way it is lost now.
  await markLost(env, row, opts.now ?? new Date(), deps, verdict.reason, { notify: verdict.notify });
  log("delegation_access_lost", { reason: err.reason, verified: verdict.reason });
  return "lost";
}
