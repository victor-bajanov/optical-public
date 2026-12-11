// Card G13 (G-D18): the review snapshot an agent-confirm client's resolve
// stores (the accept page renders it) reads an unresolved clash with the same
// remedy the replan email gives, so it records whether MEETING_FIND_ENABLED
// was on.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { attachAgentReviewSnapshot } from "../../src/planning/commit-confirm";
import { getProposedPlan, insertProposedPlan } from "../../src/planning/proposed-plans";
import type { ResolveResult } from "../../src/planning/resolve-internal";
import type { ReplanEmailModel } from "../../src/diff/email-model";

const OWNER = "primary";
const WINDOW = { start: "2026-05-17T14:00:00.000Z", end: "2026-05-24T14:00:00.000Z" };
const CLASH = "Quarterly review: unresolved_clash";

function result(planHash: string): Extract<ResolveResult, { kind: "ok" }> {
  return {
    kind: "ok",
    planHash,
    body: {
      schedule: [{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T00:00:00.000Z", end: "2026-05-19T01:00:00.000Z", context: "deep" }],
      dropped: [],
      window: WINDOW,
      weights: {},
      objective: { total: 0, components: {} },
      account_email: OWNER,
      warnings: [CLASH],
    } as never,
    priorEvents: [],
    externalEvents: [],
    meetingTaskIds: [],
    privateWarnings: [],
    unresolvedClashes: [{ taskId: "m1", fingerprint: "fp1" }],
  };
}

describe("attachAgentReviewSnapshot: the unresolved-clash remedy (G-D18)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM proposed_plans").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  for (const [flag, marked] of [["true", true], ["false", false]] as const) {
    it(`MEETING_FIND_ENABLED=${flag}: the snapshot ${marked ? "offers" : "doesn't offer"} the assistant`, async () => {
      const hash = `plan-${flag}`;
      await insertProposedPlan(env.DB, hash, result(hash).body as unknown as Record<string, unknown>, "2026-05-17T00:00:00.000Z", "2099-01-01T00:00:00.000Z", OWNER, "Australia/Sydney");
      await attachAgentReviewSnapshot({ ...env, MEETING_FIND_ENABLED: flag } as typeof env, OWNER, result(hash));
      const snap = (await getProposedPlan(env.DB, hash))!.render_snapshot as ReplanEmailModel;
      expect(snap.warnings).toEqual([CLASH]);
      expect(snap.meetingFindRemedy).toBe(marked ? true : undefined);
    });
  }
});
