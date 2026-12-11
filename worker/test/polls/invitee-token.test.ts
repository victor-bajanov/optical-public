import { describe, it, expect } from "vitest";
import { inviteeTokenExpiry, INVITEE_LINK_GRACE_SECONDS } from "../../src/polls/invitee-token";

const DEADLINE = "2027-01-14T00:00:00Z";
const DEADLINE_S = Date.parse(DEADLINE) / 1000;

describe("inviteeTokenExpiry", () => {
  it("is exactly the deadline plus the grace, whatever the sub-second part of now", () => {
    for (const now of ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.200Z", "2026-12-01T00:00:00.700Z", "2027-01-13T23:59:59.999Z"]) {
      expect(inviteeTokenExpiry(DEADLINE, new Date(now))).toBe(DEADLINE_S + INVITEE_LINK_GRACE_SECONDS);
    }
  });

  it("is a week of grace from now once the deadline has passed (an escalated poll's re-issued link still lives)", () => {
    const now = new Date("2027-01-20T10:00:00.400Z");
    expect(inviteeTokenExpiry(DEADLINE, now)).toBe(Math.floor(now.getTime() / 1000) + 1 + INVITEE_LINK_GRACE_SECONDS);
  });

  it("the grace is 7 days", () => {
    expect(INVITEE_LINK_GRACE_SECONDS).toBe(7 * 86_400);
  });
});
