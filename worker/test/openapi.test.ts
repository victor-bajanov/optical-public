import { describe, it, expect } from "vitest";
import { v1 } from "../src/v1";
import { API_OVERVIEW } from "../src/schema/descriptions";
import { buildOpenApiDocument } from "../src/schema/openapi-document";
import published from "../../schema/openapi.json";

// Property names that legitimately carry no description: error envelopes and
// discriminated-union discriminators (rendered as const enums).
const ALLOWLIST = new Set([
  "error", // error-envelope code (e.g. "not_found", "solver_failed")
  "issues", // zod validation issue list on a 400 error envelope
  "type", // discriminated-union discriminator, rendered as a const enum
  "ok", // ack-envelope flag on accept/webhook 200 responses (always true)
]);

/** Recursively assert every object property in a JSON-Schema fragment has a
 *  non-empty description. Returns the list of dotted paths that are missing.
 *  Assumes all schemas are inlined: it does NOT follow `$ref`, so a named
 *  component would be silently skipped. The "inlines all schemas" test below
 *  guards that assumption — if components.schemas ever becomes non-empty, that
 *  test fails loudly and this walker must be taught to resolve `$ref`. */
function findUndescribed(schema: any, path: string, missing: string[]): void {
  if (!schema || typeof schema !== "object") return;
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) schema[key].forEach((s: any, i: number) => findUndescribed(s, `${path}/${key}[${i}]`, missing));
  }
  if (schema.type === "array" && schema.items) findUndescribed(schema.items, `${path}[]`, missing);
  if (schema.properties) {
    for (const [prop, sub] of Object.entries<any>(schema.properties)) {
      if (!ALLOWLIST.has(prop) && (!sub.description || sub.description.trim() === "")) {
        missing.push(`${path}.${prop}`);
      }
      findUndescribed(sub, `${path}.${prop}`, missing);
    }
  }
}

const doc: any = v1.getOpenAPIDocument({
  openapi: "3.1.0",
  info: { title: "Weekly Scheduling Assistant", version: "0.1.0", description: API_OVERVIEW },
});

describe("OpenAPI spec descriptions", () => {
  it("has a non-empty info.description", () => {
    expect(doc.info.description?.length ?? 0).toBeGreaterThan(0);
  });

  it("gives every operation a summary and a description", () => {
    const bare: string[] = [];
    for (const [p, ops] of Object.entries<any>(doc.paths)) {
      for (const [m, op] of Object.entries<any>(ops)) {
        if (!["get", "post", "patch", "delete", "put"].includes(m)) continue;
        if (!op.summary?.trim()) bare.push(`${m.toUpperCase()} ${p} (summary)`);
        if (!op.description?.trim()) bare.push(`${m.toUpperCase()} ${p} (description)`);
      }
    }
    expect(bare).toEqual([]);
  });

  it("describes every property in request and JSON response bodies", () => {
    const missing: string[] = [];
    for (const [p, ops] of Object.entries<any>(doc.paths)) {
      for (const [m, op] of Object.entries<any>(ops)) {
        if (!["get", "post", "patch", "delete", "put"].includes(m)) continue;
        const reqSchema = op.requestBody?.content?.["application/json"]?.schema;
        if (reqSchema) findUndescribed(reqSchema, `${m.toUpperCase()} ${p} req`, missing);
        for (const [code, resp] of Object.entries<any>(op.responses ?? {})) {
          const rs = resp?.content?.["application/json"]?.schema;
          if (rs) findUndescribed(rs, `${m.toUpperCase()} ${p} res.${code}`, missing);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("inlines all schemas (guard assumes no $ref)", () => {
    expect(Object.keys(doc.components?.schemas ?? {})).toEqual([]);
  });

  it("states the movable-verdict requirement in the bookable_over_movable_meetings contract", () => {
    // This description is published (schema/openapi.json) and read by a
    // downstream MCP connector, so it IS the contract. Listing only "owned,
    // unpinned, outside the notice window, not a booking" understates the gate:
    // a meeting's time is offered ONLY on a fresh positive movable_verdict from
    // a recent resolve. See src/booking/bookable-over.ts.
    const found: string[] = [];
    const walk = (schema: any): void => {
      if (!schema || typeof schema !== "object") return;
      for (const key of ["allOf", "anyOf", "oneOf"]) {
        if (Array.isArray(schema[key])) schema[key].forEach(walk);
      }
      if (schema.type === "array" && schema.items) walk(schema.items);
      if (schema.properties) {
        for (const [prop, sub] of Object.entries<any>(schema.properties)) {
          if (prop === "bookable_over_movable_meetings" && sub.description) found.push(sub.description);
          walk(sub);
        }
      }
    };
    for (const ops of Object.values<any>(doc.paths)) {
      for (const op of Object.values<any>(ops)) {
        walk(op?.requestBody?.content?.["application/json"]?.schema);
        for (const resp of Object.values<any>(op?.responses ?? {})) {
          walk(resp?.content?.["application/json"]?.schema);
        }
      }
    }
    expect(found.length).toBeGreaterThan(0);
    for (const desc of found) {
      expect(desc).toMatch(/verdict/i);
      expect(desc).toMatch(/resolve/i);
    }
  });

  it("meeting find's 503 availability_read_failed covers a network error on both ops (code-review 8)", () => {
    const find = doc.paths["/meeting-find"].post.responses["503"].description;
    const book = doc.paths["/meeting-find/book"].post.responses["503"].description;
    for (const d of [find, book]) {
      expect(d).toContain("availability_read_failed (Retry-After: 60)");
      expect(d).toMatch(/failed temporarily \(throttled, a provider error, or a network error\)/);
    }
  });

  it("documents source.kind 'meeting' as server-owned on the task ops (O9.5)", () => {
    // A client-written meeting source made arbitrary events movable. The
    // contract an MCP agent reads must say the kind is server-owned and name
    // the 400 it now gets, and the response enum must admit the 'meeting' rows
    // GET/LIST/PATCH really return.
    const ops: Record<string, any> = {};
    for (const methods of Object.values<any>(doc.paths)) {
      for (const op of Object.values<any>(methods)) if (op?.operationId) ops[op.operationId] = op;
    }
    for (const id of ["createTask", "updateTask"]) {
      const kind = ops[id].requestBody.content["application/json"].schema.properties.source.properties.kind;
      expect(kind.enum, id).toContain("meeting");
      expect(kind.description, id).toMatch(/server-owned/);
      expect(kind.description, id).toMatch(/invalid_source/);
      expect(ops[id].responses["400"].description, id).toMatch(/invalid_source/);
    }
    for (const id of ["createTask", "getTask", "updateTask"]) {
      const resp = Object.values<any>(ops[id].responses).find((r) => r?.content?.["application/json"]?.schema?.properties?.source);
      expect(resp.content["application/json"].schema.properties.source.properties.kind.enum, id).toContain("meeting");
    }
  });

  it("has no drift between the live routes and the PUBLISHED schema/openapi.json", () => {
    // Every other test here builds the document in memory from the live Zod
    // routes, so all of them pass against a stale published file. But
    // schema/openapi.json is the artefact a downstream MCP connector reads —
    // editing src/schema/descriptions.ts without re-running `npm run
    // openapi:build` silently ships a contract that disagrees with the worker.
    // That has now happened twice on this branch, so assert it here.
    //
    // Reports differing dotted paths rather than deep-equalling two ~280 KB
    // objects, whose diff would be unreadable. Fix a failure by running
    // `cd worker && npm run openapi:build`, never by editing the JSON by hand.
    const drift: string[] = [];
    const walk = (a: unknown, b: unknown, path: string): void => {
      if (drift.length >= 20) return; // cap: the first few name the stale field
      if (a === b) return;
      const objA = a !== null && typeof a === "object";
      const objB = b !== null && typeof b === "object";
      if (!objA || !objB) {
        if (JSON.stringify(a) !== JSON.stringify(b)) drift.push(path);
        return;
      }
      const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
      for (const k of keys) {
        walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      }
    };
    // Round-trip the generated doc: JSON.stringify drops undefined-valued keys,
    // so this compares what would actually be WRITTEN, not the in-memory object.
    walk(JSON.parse(JSON.stringify(buildOpenApiDocument())), published, "$");
    expect(drift).toEqual([]);
  });

  it("describes every operation parameter", () => {
    const bare: string[] = [];
    for (const [p, ops] of Object.entries<any>(doc.paths)) {
      for (const [m, op] of Object.entries<any>(ops)) {
        if (!["get", "post", "patch", "delete", "put"].includes(m)) continue;
        for (const param of (op.parameters ?? []) as any[]) {
          const desc = param.description ?? param.schema?.description;
          if (!desc || !desc.trim()) bare.push(`${m.toUpperCase()} ${p} param ${param.name}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });
});

// Delegated access (plan internal design notes §4.4,
// card T4 test 7): the Optical-On-Behalf-Of header is an ordinary, inlined
// `in: header` parameter on every /v1 operation a bearer may act through,
// except the ones that work on the caller only; 400 owner_required is
// documented on each of them, and API_OVERVIEW carries the long explanation.
describe("OpenAPI: the act-as header (delegated access)", () => {
  const built: any = buildOpenApiDocument();
  const SELF_ONLY = new Set(["whoami", "listActAs", "deleteAccount", "getCalendarAccessToken"]);
  const ops: Array<{ id: string; op: any; bearer: boolean }> = [];
  for (const ms of Object.values<any>(built.paths)) {
    for (const [m, op] of Object.entries<any>(ms)) {
      if (!["get", "post", "patch", "delete", "put"].includes(m)) continue;
      const bearer = (op.security ?? []).some((s: any) => "BearerAuth" in s) || op.operationId === "acceptPlan";
      ops.push({ id: op.operationId, op, bearer });
    }
  }
  const header = (op: any) => (op.parameters ?? []).find((p: any) => p.name === "Optical-On-Behalf-Of");

  it("every bearer op except the self-only ones carries the inlined, optional header parameter", () => {
    const missing = ops.filter((o) => o.bearer && !SELF_ONLY.has(o.id) && !header(o.op)).map((o) => o.id);
    expect(missing).toEqual([]);
    for (const o of ops.filter((x) => x.bearer && !SELF_ONLY.has(x.id))) {
      const p = header(o.op);
      expect(p.$ref, o.id).toBeUndefined();
      expect(p).toMatchObject({ in: "header", required: false, schema: { type: "string" } });
      expect(p.description.length, o.id).toBeLessThanOrEqual(100);
    }
    expect(ops.filter((o) => o.id === "acceptPlan").map((o) => !!header(o.op))).toEqual([true]);
  });

  it("the self-only ops and the webhooks do not", () => {
    const carrying = ops.filter((o) => (SELF_ONLY.has(o.id) || !o.bearer) && header(o.op)).map((o) => o.id);
    expect(carrying).toEqual([]);
    expect(ops.filter((o) => SELF_ONLY.has(o.id))).toHaveLength(4);
  });

  it("documents 400 owner_required on every header-carrying op, with can_act_for where it owns the 400 schema", () => {
    for (const o of ops.filter((x) => header(x.op))) {
      const r400 = o.op.responses["400"];
      expect(r400?.description, o.id).toMatch(/owner_required/);
    }
    const timezone = ops.find((o) => o.id === "getTimezone")!.op.responses["400"];
    expect(timezone.content["application/json"].schema.properties.can_act_for).toMatchObject({ type: "array" });
  });

  it("the self-only ops document their header refusal", () => {
    const byId = Object.fromEntries(ops.map((o) => [o.id, o.op]));
    expect(byId.deleteAccount.responses["403"].description).toMatch(/act_as_not_allowed/);
    expect(byId.getCalendarAccessToken.responses["403"].description).toMatch(/act_as_not_allowed/);
    expect(byId.whoami.responses["400"].description).toMatch(/invalid_header/);
    expect(byId.listActAs.responses["400"].description).toMatch(/invalid_header/);
  });

  // Decision 24: the API says owner/actor. principal/delegate stay internal
  // (D1, logs), so no error code or enum value in the spec may carry them.
  it("names no principal/delegate error code or enum value (API naming is owner/actor)", () => {
    const text = JSON.stringify(built) + JSON.stringify(published);
    expect(text).not.toContain("principal_not_member");
    expect(text).toContain("owner_not_member");
    const bad: string[] = [];
    const walk = (n: any, path: string) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n.enum) && n.enum.some((v: unknown) => v === "principal" || v === "delegate")) bad.push(path);
      for (const [k, v] of Object.entries<any>(n)) walk(v, `${path}/${k}`);
    };
    walk(built, "built");
    walk(published, "published");
    expect(bad).toEqual([]);
  });

  it("API_OVERVIEW explains acting for an owner", () => {
    for (const s of ["Optical-On-Behalf-Of", "Optical-Acting-For", "owner_required", "not_authorised_for_owner",
      "act_as_unavailable", "delegation_access_lost", "act_as_not_allowed", "feature_disabled", "whoami"]) {
      expect(API_OVERVIEW, s).toContain(s);
    }
  });

  // SR-51 (plan internal design notes §4): act-as work runs
  // on the caller's own access, never another assistant's.
  it("API_OVERVIEW says act-as work runs on the caller's own access", () => {
    expect(API_OVERVIEW).toContain("runs on your own calendar access");
  });
});

// SR-01 (plan internal design notes §2, §6): scopes are
// enforced, and API_OVERVIEW says which operations need which.
describe("OpenAPI: scope enforcement in API_OVERVIEW", () => {
  it("explains scheduler:read vs scheduler:write and the 403 shape", () => {
    for (const s of ["scheduler:read", "scheduler:write", "403 insufficient_scope", "findMeetingTime"]) {
      expect(API_OVERVIEW, s).toContain(s);
    }
  });
});
