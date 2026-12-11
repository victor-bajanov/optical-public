// The placement core's public surface (card M8): what M9 (the find handler)
// and M14 (the RPC leaf runner) build on, from one module.
import { describe, expect, it } from "vitest";
import * as core from "../../src/meeting-placement";

describe("meeting-placement/index.ts", () => {
  it("re-exports the public surface", () => {
    for (const name of [
      "placeMeeting",
      "pricePerson",
      "inProcessLeafRunner",
      "classifyParticipants",
      "degradeOnCredentialError",
      "recordAttendeeRead",
      "opticalSubjects",
      "atLimit",
      "policyFor",
      "compareSlotScores",
      "rankSlots",
    ] as const) {
      expect(typeof core[name], name).toBe("function");
    }
    expect(core.normalisedSum.name).toBe("normalised_sum");
    expect(core.DEFAULT_POLICY_NAME).toBe("normalised_sum");
    expect(core.MEETING_FIND_ATTENDEE_READ).toBe("meeting_find_attendee_read");
    expect(core.GROUP_MOVE_ATTENDEE_READ).toBe("group_move_attendee_read");
    expect([...core.ATTENDEE_LIMIT_ACTIONS].sort()).toEqual(["group_move_attendee_read", "meeting_find_attendee_read"]);
    expect([...core.FIND_REQUESTER_LIMIT_ACTIONS]).toEqual(["meeting_find_attendee_read"]);
    expect(core.SYNTHETIC_TASK_ID).toBe("meeting-find");
    // A group move builds its deps on the defaults (G2: calendar, freeBusy).
    expect(typeof core.defaultParticipantDeps.probeCredential).toBe("function");
  });
});
