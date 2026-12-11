import { describe, it, expect } from "vitest";
import { flattenControl } from "../../src/util/control-chars";

// Text from outside (an address, an op label) interpolated into a mail line:
// every control character, and the Unicode line/paragraph separators, becomes
// one space PER character (never collapsed), and nothing is trimmed.
describe("flattenControl", () => {
  it("replaces each CR, LF, C0 control, DEL, U+2028 and U+2029 with one space", () => {
    expect(flattenControl("a\r\nb\x00c\x1Fd\x7Fe\u2028f\u2029g")).toBe("a  b c d e f g");
  });
  it("does not collapse runs or trim", () => {
    expect(flattenControl("\n\nx\t")).toBe("  x ");
  });
  it("leaves ordinary text untouched", () => {
    expect(flattenControl("exec@org.test — Plan")).toBe("exec@org.test — Plan");
  });
});
