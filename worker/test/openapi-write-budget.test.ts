// SR-02 (wave 3): every non-GET bearer op spends the caller's V1_WRITE_LIMITER
// budget (middleware/write-limit.ts), so ANY client can get 429 rate_limited.
// A route that documents a 429 must therefore name rate_limited, and a 429
// error code pinned to an enum must allow it (the agent-confirm ops' shared
// 429 used to pin ["too_many_pending_actions"], "agent-confirm clients only").
// Routes with no documented 429 are covered by the API_OVERVIEW sentence.
import { describe, it, expect } from "vitest";
import { buildOpenApiDocument } from "../src/schema/openapi-document";
import { API_OVERVIEW } from "../src/schema/descriptions";

const doc = buildOpenApiDocument() as any;
const SAFE = new Set(["get", "head", "options", "parameters"]);

function bearerWrites(): { opId: string; op: any }[] {
  const out: { opId: string; op: any }[] = [];
  for (const ops of Object.values<any>(doc.paths)) {
    for (const [method, op] of Object.entries<any>(ops)) {
      if (SAFE.has(method)) continue;
      // acceptPlan declares no security (it also takes an emailed token) but
      // its bearer branch spends the budget too.
      const bearer = (op.security ?? []).some((s: any) => "BearerAuth" in s) || op.operationId === "acceptPlan";
      if (bearer) out.push({ opId: op.operationId, op });
    }
  }
  return out;
}

describe("SR-02: the write budget's 429 is in the spec", () => {
  it("every bearer write op that documents a 429 names rate_limited and allows it", () => {
    const wrong: string[] = [];
    for (const { opId, op } of bearerWrites()) {
      const r = op.responses?.["429"];
      if (!r) continue;
      const desc: string = r.description ?? "";
      // findMeetingTime has its own hourly rate_limited; it must name the
      // write budget too, not only its own caps.
      if (!/\brate_limited\b/.test(desc) || !desc.includes("write budget")) wrong.push(`${opId}: description`);
      const err = r.content?.["application/json"]?.schema?.properties?.error;
      if (err?.enum && !err.enum.includes("rate_limited")) wrong.push(`${opId}: enum ${JSON.stringify(err.enum)}`);
    }
    expect(wrong).toEqual([]);
  });

  it("the agent-confirm ops' 429 is no longer described as agent-confirm only", () => {
    for (const opId of ["commit", "acceptPlan", "updateBookingPage", "cancelBooking", "cancelMeeting", "deleteAccount", "cancelMeetingPoll", "resolveMeetingPoll", "bookMeetingTime"]) {
      const entry = bearerWrites().find((w) => w.opId === opId);
      expect(entry, opId).toBeDefined();
      const desc: string = entry!.op.responses["429"].description;
      expect(desc.startsWith("too_many_pending_actions (agent-confirm clients only)"), opId).toBe(false);
    }
  });

  it("the overview states the body cap, the write budget and the quotas", () => {
    expect(API_OVERVIEW).toContain("413");
    expect(API_OVERVIEW).toContain("body_too_large");
    expect(API_OVERVIEW).toContain("rate_limited");
    expect(API_OVERVIEW).toContain("quota_exceeded");
  });
});
