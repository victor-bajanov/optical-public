// Delegated access, verification (plan internal design notes
// §4.5, invariant 8, decision 16): the provider-neutral rules that stay in core.
// The provider reads (Google calendarList, Microsoft Graph) moved with their
// tests to test/providers/{google,microsoft}-delegation-provider.test.ts
// (plan internal design notes P1-T1).
import { describe, it, expect } from "vitest";
import { isRefusedCalendarId, isWritableRole } from "../../src/delegations/verify-access";

describe("calendar id and role rules", () => {
  it("refuses resource, group, holiday and other non-person calendar ids", () => {
    for (const id of [
      "c_188abc@resource.calendar.google.com",
      "abc123@group.calendar.google.com",
      "en.australian#holiday@group.v.calendar.google.com",
      "addressbook#contacts@group.v.calendar.google.com",
      "x@import.calendar.google.com",
      "not-an-address",
      "",
      "two@at@signs.test",
      "space in@org.test",
    ]) {
      expect(isRefusedCalendarId(id), id).toBe(true);
    }
    for (const id of ["exec@org.test", "Exec.Name@Example.COM"]) expect(isRefusedCalendarId(id), id).toBe(false);
  });

  it("writable roles are writer, owner and writerWithoutPrivateAccess (Google), write and write_private (Microsoft)", () => {
    for (const r of ["writer", "owner", "writerWithoutPrivateAccess", "write", "write_private"]) expect(isWritableRole(r)).toBe(true);
    for (const r of ["reader", "freeBusyReader", "read", "none", "", undefined]) expect(isWritableRole(r as string)).toBe(false);
  });
});
