import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { loadTitleMap, loadPrivateTaskIds, replanModelInputs } from "../../src/diff/load-titles";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

describe("loadTitleMap", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("t1", "owner-a", JSON.stringify({ id: "t1", title: "Deep work" }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("t2", "owner-a", JSON.stringify({ id: "t2", title: "Email triage" }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();
  });

  it("returns title map for requested ids", async () => {
    const m = await loadTitleMap(env.DB, "owner-a", ["t1", "t2"]);
    expect(m).toEqual({ t1: "Deep work", t2: "Email triage" });
  });

  it("returns empty map for empty input", async () => {
    const m = await loadTitleMap(env.DB, "owner-a", []);
    expect(m).toEqual({});
  });

  it("omits missing ids silently", async () => {
    const m = await loadTitleMap(env.DB, "owner-a", ["t1", "missing"]);
    expect(m).toEqual({ t1: "Deep work" });
  });

  it("never returns another owner's titles even when the id is requested", async () => {
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("b1", "owner-b", JSON.stringify({ id: "b1", title: "B secret" }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();
    const m = await loadTitleMap(env.DB, "owner-a", ["t1", "b1"]);
    expect(m).toEqual({ t1: "Deep work" });
  });
});

// Decision 37 (card T13): tasks imported from a private calendar event.
describe("loadPrivateTaskIds", () => {
  const put = (id: string, owner: string, body: Record<string, unknown>) =>
    env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind(id, owner, JSON.stringify({ id, ...body }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  // Fix list 1b: fail closed. A meeting row is private unless explicitly
  // marked private: false (an unmarked row predates the mark).
  it("returns the owner's private tasks, and only theirs: marked true, or a meeting row not marked false", async () => {
    await put("m1", "owner-a", { title: "Oncologist", source: { kind: "meeting", external_id: "e1", private: true } });
    await put("m2", "owner-a", { title: "Standup", source: { kind: "meeting", external_id: "e2" } });
    await put("m3", "owner-a", { title: "Public", source: { kind: "meeting", external_id: "e3", private: false } });
    await put("t1", "owner-a", { title: "Deep work" });
    await put("b1", "owner-b", { title: "B private", source: { kind: "meeting", external_id: "e4", private: true } });
    await put("t2", "owner-a", { title: "Odd", source: { kind: "mcp", external_id: null, private: true } });
    expect([...(await loadPrivateTaskIds(env.DB, "owner-a"))].sort()).toEqual(["m1", "m2", "t2"]);
  });

  it("refuses an empty owner", async () => {
    await expect(loadPrivateTaskIds(env.DB, "")).rejects.toThrow("owner_scope_missing");
  });
});

// Simplify W2 item 10: the decision-37 privacy-marker inputs to
// buildReplanEmailModel come from one helper behind one flag check.
describe("replanModelInputs", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
    await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
      .bind("m1", "owner-a", JSON.stringify({ id: "m1", title: "Therapy", source: { kind: "meeting", private: true } }), "2026-05-17T00:00:00Z", "2026-05-17T00:00:00Z").run();
  });

  it("flag off: no markers, nothing read", async () => {
    const prepare = vi.spyOn(env.DB, "prepare");
    expect(await replanModelInputs({ DB: env.DB, DELEGATION_ENABLED: "false" }, "owner-a", { privateWarnings: ["w"] })).toEqual({});
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRestore();
  });

  it("flag on: the owner's private task ids and the result's private warnings", async () => {
    expect(await replanModelInputs({ DB: env.DB, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST }, "owner-a", { privateWarnings: ["w"] }))
      .toEqual({ privateTaskIds: ["m1"], privateWarnings: ["w"] });
  });
});
