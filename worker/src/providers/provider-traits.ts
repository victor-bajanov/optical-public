// Provider traits (plan internal design notes
// "Provider traits", decisions D1-D7): static, per-provider policy facts.
// Core reads them instead of branching on a provider's name, so a policy
// that differs by provider is stated once, here, and every caller follows
// it. Imports only ./provider-name and the done category from
// ./graph-event-mapping (type-only otherwise, db/delegations included), so no
// import cycle forms.
import type { ProviderName } from "./provider-name";
import type { DelegationAccessRole } from "../db/delegations";
import { OPTICAL_DONE_CATEGORY } from "./graph-event-mapping";

export interface ProviderTraits {
  /** Delegated principals are bound by an immutable directory anchor read by
   *  the delegate's verify (VerifyOutcome.principal); such rows carry
   *  principal_anchor (decision 19). Microsoft: true. */
  readonly anchorsPrincipals: boolean;
  /** done_color_id seeded for a users row a sign-in or a bootstrap creates;
   *  null keeps env DONE_COLOR_ID authoritative. Microsoft has no numeric
   *  colorId (Outlook uses categories): OPTICAL_DONE_CATEGORY. */
  readonly seedDoneColorId: string | null;
  /** The mail-route probe sends a real message: a listing never re-probes it,
   *  and the daily pass doesn't re-probe a 'principal' route. Microsoft: true. */
  readonly mailRouteProbeSendsMail: boolean;
  /** How the private-event half of a writable role is decided (decision 37).
   *  delegate_reading: the delegate's own reading already says it (Google
   *  writer/owner vs writerWithoutPrivateAccess). principal_permissions: only
   *  the principal's own sharing says it (Microsoft): `granted` when
   *  DelegationProvider.readDelegatePrivateAccess, through the principal's
   *  own grant, answers "granted", else `denied` (delegations/access-role.ts). */
  readonly privateAccess:
    | { readonly kind: "delegate_reading" }
    | { readonly kind: "principal_permissions"; readonly granted: DelegationAccessRole; readonly denied: DelegationAccessRole };
}

const TRAITS: Readonly<Record<ProviderName, ProviderTraits>> = Object.freeze({
  google: Object.freeze({
    anchorsPrincipals: false,
    seedDoneColorId: null,
    mailRouteProbeSendsMail: false,
    privateAccess: Object.freeze({ kind: "delegate_reading" as const }),
  }),
  microsoft: Object.freeze({
    anchorsPrincipals: true,
    seedDoneColorId: OPTICAL_DONE_CATEGORY,
    mailRouteProbeSendsMail: true,
    privateAccess: Object.freeze({ kind: "principal_permissions" as const, granted: "write_private" as const, denied: "write" as const }),
  }),
});

/** The provider's traits. A stored name outside the table (delegations
 *  .provider has no CHECK constraint) gets Google's, so it never reads
 *  undefined. That matches the replaced name branches that tested
 *  `=== "microsoft"` (no anchor, no done seed, the daily probe's
 *  'principal' skip), but not a caller that only trusted "google": such a
 *  caller must also check isProviderName (listActAs's re-probe skips an
 *  unknown name). Own keys only, so "toString" or "__proto__" can't reach
 *  Object.prototype. */
export function providerTraits(provider: ProviderName): ProviderTraits {
  return Object.hasOwn(TRAITS, provider) ? TRAITS[provider] : TRAITS.google;
}

/** SQL list of the anchoring providers, for
 *  `provider IN (${ANCHORING_PROVIDERS_SQL})`: "'microsoft'". Built from the
 *  table, so a provider's name is never spelled in core SQL. */
export const ANCHORING_PROVIDERS_SQL: string = (Object.keys(TRAITS) as ProviderName[])
  .filter((p) => TRAITS[p].anchorsPrincipals)
  .map((p) => `'${p}'`)
  .join(", ");
