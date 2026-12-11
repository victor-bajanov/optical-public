import { describe, it, expect } from "vitest";
import { UNRESOLVED_CLASH_CODE } from "../../src/group-moves/codes";
import { UNRESOLVED_CLASH_CODE as FROM_ORCHESTRATE } from "../../src/group-moves/orchestrate";
import { isUnresolvedClashWarning, unresolvedClashTitle } from "../../src/diff/email-model";

// The unresolved-clash code lives in one place: the orchestration writes
// "<title>: <code>" and the mail model reads the same code back.
describe("UNRESOLVED_CLASH_CODE", () => {
  it("is the one code the orchestration writes and the mail model reads", () => {
    expect(UNRESOLVED_CLASH_CODE).toBe("unresolved_clash");
    expect(FROM_ORCHESTRATE).toBe(UNRESOLVED_CLASH_CODE);
    expect(unresolvedClashTitle(`Sync: weekly: ${UNRESOLVED_CLASH_CODE}`)).toBe("Sync: weekly");
    expect(isUnresolvedClashWarning(`: ${UNRESOLVED_CLASH_CODE}`)).toBe(false);
    expect(isUnresolvedClashWarning(`Standup: attendee_availability_unknown`)).toBe(false);
  });
});
