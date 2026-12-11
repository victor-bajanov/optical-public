import { describe, it, expect } from "vitest";
import { parsePublicAddress, MAX_PUBLIC_ADDRESS_LENGTH } from "../../src/util/public-address";

// SR-32: the one address rule shared by the two public forms (booking claim,
// guest join). Printable ASCII only, one '@', a dot-atom local part, a
// hostname domain with an alphabetic TLD.
describe("parsePublicAddress", () => {
  const local64 = "a".repeat(64);
  // 254 total: 64 local + '@' + 189 domain chars made of labels and dots.
  const domain189 = `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
  const max254 = `${local64}@${domain189}`;

  it("has a 254-character ceiling (RFC 5321)", () => {
    expect(MAX_PUBLIC_ADDRESS_LENGTH).toBe(254);
    expect(max254).toHaveLength(254);
  });

  it.each([
    ["a@b.co", "a@b.co"],
    ["first.last+tag@sub.example.com", "first.last+tag@sub.example.com"],
    ["sam+tag@example.com", "sam+tag@example.com"],
    [`${local64}@x.com`, `${local64}@x.com`],
    [max254, max254],
    ["Mixed.Case@Example.COM", "Mixed.Case@Example.COM"],
    ["  padded@example.com \n", "padded@example.com"],
    ["o'k@example.com".replace("'", "!"), "o!k@example.com"],
    ["x-y_z@a-b.example.org", "x-y_z@a-b.example.org"],
  ])("accepts %j", (raw, want) => {
    expect(parsePublicAddress(raw)).toBe(want);
  });

  it.each([
    ["C0 NUL", "x@evil.com\u0000"],
    ["C0 SOH", "x@evil.com\u0001"],
    ["C0 SOH in local part", "x\u0001y@evil.com"],
    ["DEL", "x@evil.com\u007F"],
    ["NBSP", "x y@evil.com"],
    ["C1 control", "x@evil.com\u0085"],
    ["zero-width space", "y@evil.com​"],
    ["zero-width joiner in domain", "y@ev‍il.com"],
    ["bidi override", "y@‮evil.com"],
    ["non-ASCII letter", "josé@example.com"],
    ["IDN domain", "a@bücher.de"],
    ["two @", "a@b@example.com"],
    ["no @", "example.com"],
    ["doubled dot in local", "a..b@x.com"],
    ["leading dot in local", ".a@x.com"],
    ["trailing dot in local", "a.@x.com"],
    ["empty local", "@example.com"],
    ["single-label domain", "a@x"],
    ["single-label domain (long)", "abcdef@localhost"],
    ["label starting with hyphen", "a@-x.com"],
    ["label ending with hyphen", "a@x-.com"],
    ["numeric-bearing TLD", "a@x.c0m"],
    ["numeric TLD", "a@host.123"],
    ["one-letter TLD", "abc@x.c"],
    ["IP literal", "a@[1.2.3.4]"],
    ["bare IP domain", "a@1.2.3.4"],
    ["trailing dot on domain", "a@x.com."],
    ["empty label", "a@x..com"],
    ["64-char label", `a@${"b".repeat(64)}.com`],
    ["255 characters", `${local64}@${domain189}m`],
    ["65-char local", `${"a".repeat(65)}@x.com`],
    ["too short", "a@b.c"],
    ["angle bracket", "a<b@x.com"],
    ["closing angle bracket", "a@x.com>"],
    ["double quote", "\"a\"@x.com"],
    ["single quote", "o'k@x.com"],
    ["comma", "a,b@x.com"],
    ["semicolon", "a;b@x.com"],
    ["inner space", "a b@x.com"],
    ["tab inside", "a\tb@x.com"],
    ["empty", ""],
    ["whitespace only", "   "],
  ])("refuses %s", (_label, raw) => {
    expect(parsePublicAddress(raw)).toBeNull();
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["number", 42],
    ["object", { email: "a@b.co" }],
    ["array", ["a@b.co"]],
  ])("refuses a non-string (%s)", (_label, raw) => {
    expect(parsePublicAddress(raw)).toBeNull();
  });
});
