// Delegated access, code-review gate fix #1: every path that re-verifies an
// existing delegation row (listing, daily maintenance, access-denied) reads
// the provider's answer through one pure verdict. Writable counts only for
// the row's own calendar_target (normalised); a writable reading for another
// calendar is target_mismatch, which never notifies either side (it is not a
// lost share, decision 35); not_writable and not_found notify.
import { describe, it, expect } from "vitest";
import { reverifyVerdict } from "../../src/delegations/reverify-verdict";

const ROW = { calendar_target: "Exec@Org.Test " };

describe("reverifyVerdict", () => {
  it("writable for the row's target (any case, padding) is writable", () => {
    expect(reverifyVerdict(ROW, { kind: "writable", accessRole: "writer", calendarTarget: "exec@org.test", timeZone: null }))
      .toEqual({ kind: "writable", accessRole: "writer" });
  });

  it("writable for another calendar is lost (target_mismatch) without notices", () => {
    expect(reverifyVerdict(ROW, { kind: "writable", accessRole: "owner", calendarTarget: "other@org.test", timeZone: null }))
      .toEqual({ kind: "lost", reason: "target_mismatch", notify: false });
  });

  it("not_writable is lost and notifies", () => {
    expect(reverifyVerdict(ROW, { kind: "not_writable", accessRole: "reader" }))
      .toEqual({ kind: "lost", reason: "not_writable", notify: true });
  });

  it("not_found is lost and notifies", () => {
    expect(reverifyVerdict(ROW, { kind: "not_found" })).toEqual({ kind: "lost", reason: "not_found", notify: true });
  });
});
