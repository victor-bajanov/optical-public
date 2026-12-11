import type { DelegationAccessRole } from "../db/delegations";
import type { VerifyOutcome } from "./verify-access";
import { normaliseAddress } from "../util/address";

// Delegated access (plan internal design notes §4.5,
// §4.3; code-review gate fix #1): what a re-verify of an EXISTING delegation
// row means, read the same way on every path that runs one (the listing
// refresh, the daily maintenance, the operational access-denied check).
// Writable counts only for the row's own calendar_target: a writable reading
// for another calendar (an address that now names another mailbox, a
// provider answering for a different calendar) is not this pair's access.
// That case is "target_mismatch", which marks the row lost but never mails
// either side: it is not a share someone withdrew. Pure: no I/O.

export type ReverifyVerdict =
  | { kind: "writable"; accessRole: DelegationAccessRole }
  | { kind: "lost"; reason: "target_mismatch" | "not_writable" | "not_found"; notify: boolean };

export function reverifyVerdict(row: { calendar_target: string }, result: VerifyOutcome): ReverifyVerdict {
  if (result.kind === "writable") {
    if (normaliseAddress(result.calendarTarget) === normaliseAddress(row.calendar_target)) {
      return { kind: "writable", accessRole: result.accessRole };
    }
    return { kind: "lost", reason: "target_mismatch", notify: false };
  }
  return { kind: "lost", reason: result.kind, notify: true };
}
