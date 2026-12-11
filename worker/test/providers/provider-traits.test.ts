// Provider traits (plan internal design notes
// "Provider traits", decisions D1-D7): the static per-provider policy facts
// core reads instead of branching on a provider's name. The table is pinned
// here; a new provider must state every trait.
import { describe, it, expect } from "vitest";
import { providerTraits, ANCHORING_PROVIDERS_SQL } from "../../src/providers/provider-traits";
import { OPTICAL_DONE_CATEGORY } from "../../src/providers/graph-event-mapping";
import type { ProviderName } from "../../src/providers/provider-name";

describe("providerTraits", () => {
  it("google: no anchor, no done seed, a probe that sends no mail, private access from the delegate's own reading", () => {
    expect(providerTraits("google")).toEqual({
      anchorsPrincipals: false,
      seedDoneColorId: null,
      mailRouteProbeSendsMail: false,
      privateAccess: { kind: "delegate_reading" },
    });
  });

  it("microsoft: anchored principals, the Optical Done category, a probe that sends a real mail, private access from the principal's own permissions", () => {
    expect(providerTraits("microsoft")).toEqual({
      anchorsPrincipals: true,
      seedDoneColorId: "Optical Done",
      mailRouteProbeSendsMail: true,
      privateAccess: { kind: "principal_permissions", granted: "write_private", denied: "write" },
    });
    expect(providerTraits("microsoft").seedDoneColorId).toBe(OPTICAL_DONE_CATEGORY);
  });

  it("a stored name outside the table (no CHECK on delegations.provider) gets google's non-anchoring traits, never undefined", () => {
    for (const name of ["", "outlook", "Microsoft", "toString", "__proto__"]) {
      expect(providerTraits(name as ProviderName), name).toEqual(providerTraits("google"));
    }
  });

  it("the table is frozen: core can't flip a trait at runtime", () => {
    expect(Object.isFrozen(providerTraits("google"))).toBe(true);
    expect(Object.isFrozen(providerTraits("microsoft"))).toBe(true);
    expect(Object.isFrozen(providerTraits("google").privateAccess)).toBe(true);
    expect(Object.isFrozen(providerTraits("microsoft").privateAccess)).toBe(true);
  });
});

describe("ANCHORING_PROVIDERS_SQL", () => {
  it("is the quoted SQL list of the anchoring providers", () => {
    expect(ANCHORING_PROVIDERS_SQL).toBe("'microsoft'");
  });
});
