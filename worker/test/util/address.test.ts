import { describe, it, expect } from "vitest";
import { normaliseAddress } from "../../src/util/address";

// Delegated access compares addresses (subjects, sign-in addresses, calendar
// targets, header values) trimmed and lower-cased, everywhere one helper.
describe("normaliseAddress", () => {
  it("trims and lower-cases", () => {
    expect(normaliseAddress("  Exec@Org.Test \n")).toBe("exec@org.test");
  });
  it("leaves an already-normal address alone, and an empty one empty", () => {
    expect(normaliseAddress("a@b.c")).toBe("a@b.c");
    expect(normaliseAddress("   ")).toBe("");
  });
});
