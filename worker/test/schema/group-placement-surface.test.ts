// G10 (group-cost moves): the published surface for the group-placement memo
// and the behaviour the flag changes. The memo is declared on task responses
// (server-written, read-only, no third-party text, so not x-optical-untrusted;
// its `recheck` snapshot is never returned), and the op and field descriptions
// say what GROUP_COST_MOVES_ENABLED changes.
import { describe, it, expect } from "vitest";
import { buildOpenApiDocument } from "../../src/schema/openapi-document";
import { D } from "../../src/schema/descriptions";

const doc: any = buildOpenApiDocument();

function opById(id: string): any {
  for (const ops of Object.values<any>(doc.paths)) {
    for (const op of Object.values<any>(ops)) if (op?.operationId === id) return op;
  }
  throw new Error(`no op ${id}`);
}
const res = (path: string, method: string) => doc.paths[path][method].responses["200"].content["application/json"].schema;
const MEMO_FIELDS = ["at", "kind", "from", "to", "fingerprint", "certified", "attendees", "optical", "committed_at", "warned_fingerprint"];

describe("group_placement on task responses (G10)", () => {
  for (const [label, schema] of [
    ["getTask", () => res("/v1/tasks/{id}", "get")],
    ["updateTask", () => res("/v1/tasks/{id}", "patch")],
    ["listTasks", () => res("/v1/tasks", "get").properties.tasks.items],
  ] as const) {
    it(`${label} declares the memo fields, all optional, without recheck`, () => {
      const gp = schema().properties.group_placement;
      expect(gp, "group_placement missing").toBeDefined();
      expect(gp.type).toBe("object");
      expect(Object.keys(gp.properties).sort()).toEqual([...MEMO_FIELDS].sort());
      expect(gp.required ?? []).toEqual([]);
      expect(gp.properties.kind.enum).toEqual(["fit", "displaced"]);
      expect(gp.description).toMatch(/server-written/i);
      expect(gp["x-optical-untrusted"]).toBeUndefined();
      for (const f of MEMO_FIELDS) expect(gp.properties[f].description, f).toBeTruthy();
    });
  }

  it("the response text says a hold is to == from and what committed_at is", () => {
    expect(D.task.group_placement.to).toMatch(/hold/i);
    expect(D.task.group_placement.to).toMatch(/from/);
    expect(D.task.group_placement.committed_at).toMatch(/fit/);
    expect(D.task.group_placement.committed_at).toMatch(/commit/);
  });

  it("the updateTask request field documents echo-only writes", () => {
    const req = doc.paths["/v1/tasks/{id}"].patch.requestBody.content["application/json"].schema;
    const d = req.properties.group_placement.description;
    expect(d).toMatch(/echo/i);
    expect(d).toMatch(/invalid_meeting_patch/);
  });
});

describe("descriptions of what group-cost moves change (G10)", () => {
  it("movable_verdict.reason: group_placed moves only at group cost, no_constraining_attendees names the flag", () => {
    const r = D.task.movable_verdict.reason;
    expect(r).not.toMatch(/frozen until group-cost displacement/);
    expect(r).toMatch(/group_placed'[^']*displac/);
    expect(r).toMatch(/GROUP_COST_MOVES_ENABLED/);
    expect(r).toMatch(/Optical/);
  });

  it("commit says a group move is re-checked and may be skipped", () => {
    const d = opById("commit").description;
    expect(d).toMatch(/commit_group_move_stale/);
    expect(d).toMatch(/free\/busy/);
  });

  it("commit says a move the meeting's stored decision does not name is skipped too (G8)", () => {
    expect(opById("commit").description).toMatch(/decision stored for that meeting[^.]*does not name/);
  });

  it("group_placement says what an unresolved clash looks like: displaced, to equal to from (G8)", () => {
    expect(D.task.group_placement.$).toMatch(/no time[^.]*works for everyone/);
    const to = D.task.group_placement.to;
    expect(to).toMatch(/'fit'[^.]*hold/);
    expect(to).toMatch(/'displaced'[^.]*unresolved_clash/);
  });

  it("getMeetingPolicy and attendee_enforcement say Optical attendees are always priced and constrain", () => {
    for (const d of [opById("getMeetingPolicy").description, D.task.attendee_enforcement]) {
      expect(d).toMatch(/GROUP_COST_MOVES_ENABLED/);
      expect(d).toMatch(/Optical attendees/);
      expect(d).toMatch(/priced/);
    }
  });

  it("resolve's warnings name unresolved_clash", () => {
    const w = res("/v1/resolve", "post").properties.warnings;
    expect(w.description).toMatch(/unresolved_clash/);
  });
});
