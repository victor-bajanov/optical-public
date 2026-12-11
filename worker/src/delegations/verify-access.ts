import { normaliseAddress } from "../util/address";

// Delegated access, verification (plan internal design notes
// §4.5): what the provider says a DELEGATE may do with a principal's calendar,
// read with the delegate's own token (their own credential, never a
// principal's: §4.12 invariant 1). Optical keeps no authority of its own; a
// delegation row is only ever written from one of these readings.
//
// The provider reads live behind the DelegationProvider interface
// (providers/delegation-provider.ts), implemented in
// providers/{google,microsoft}-delegation-provider.ts and built by the
// factory (index-providers.ts delegationProviderFor). This module keeps the
// names delegations/ and its tests import, plus the one provider-neutral
// address rule (isRefusedCalendarId).

export {
  DelegationScopeMissingError,
  DelegationVerifyError,
  ProviderUnsupportedError,
  isWritableRole,
  type DelegationVerifier,
  type DirectoryPrincipal,
  type ListedCalendar,
  type VerifyOutcome,
} from "../providers/delegation-provider";

/** The verifier for `delegate`'s OWN credential on `provider`: the token is
 *  always the delegate's, cached under the delegate's key
 *  (DiscoveryDeps.verifierFor's default). */
export { delegationProviderFor as delegationVerifierFor } from "../index-providers";

/** A calendar id that can never name a principal: not a plain address, or a
 *  Google-hosted non-person calendar (resources, groups, holidays, contacts,
 *  imports all live under *.calendar.google.com). Invariant 8: refused before
 *  any provider call. */
export function isRefusedCalendarId(id: string): boolean {
  const s = normaliseAddress(id);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return true;
  const domain = s.slice(s.indexOf("@") + 1);
  return domain === "calendar.google.com" || domain.endsWith(".calendar.google.com");
}
