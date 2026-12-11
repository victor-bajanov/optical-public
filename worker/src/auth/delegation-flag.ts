import type { Env } from "../env";
import { allowListConfigured } from "./membership";

/** DELEGATION_ENABLED is the feature flag and kill switch: exactly "true"
 *  enables, anything else is off. The feature also needs a non-empty
 *  MEMBERSHIP_ALLOWLIST and fails closed without one: bootstrap writes an
 *  active users row for the principal, and with no allow-list an active users
 *  row is membership (isMember), so delegation would mint members (security
 *  fix 1). tsc cannot force MEMBERSHIP_ALLOWLIST here: Env declares both
 *  keys optional, so Pick leaves them optional. Every caller passes the full
 *  Env today; a narrowed env type must include MEMBERSHIP_ALLOWLIST, or
 *  delegation silently reads as off. Lives apart from credential-route.ts (which re-exports it) so
 *  identity-store.ts and scope-check.ts can read it without an import cycle. */
export function delegationEnabled(
  env: Pick<Env, "DELEGATION_ENABLED" | "MEMBERSHIP_ALLOWLIST">,
): boolean {
  return env.DELEGATION_ENABLED === "true" && allowListConfigured(env);
}
