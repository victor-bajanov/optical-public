// G9 (group-cost moves): a meeting row's body.group_placement memo is
// server-written (resolve stamps it, commit clears it or stamps committed_at).
// No client write path accepts it, and a PATCH of a row that carries one keeps
// it whole (the strict re-parse of the stored body would otherwise refuse
// every PATCH of that row).
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { hashToken } from "../../src/auth/tokens";
import { atomicTask } from "../fixtures/tasks";
import { v1 } from "../../src/v1";
import type { Env } from "../../src/env";

const OWNER = "seed@org";
const M = "77777777-7777-4777-8777-777777777777";
const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
const MEMO = {
  at: "2099-05-10T01:00:00.000Z", kind: "fit", from: "2099-05-19T09:00:00.000Z", to: "2099-05-19T13:00:00.000Z",
  fingerprint: "fp", certified: true, attendees: 2, optical: 1,
  recheck: [{ p: "0123456789abcdef0123456789abcdef", busy: [["2099-05-19T13:00:00.000Z", "2099-05-19T13:30:00.000Z"]] }],
};
const FACTS_ONLY = { committed_at: "2099-05-11T00:00:00.000Z" };

async function seedMeeting(placement: unknown) {
  const now = "2099-05-10T00:00:00.000Z";
  const body = {
    id: M, title: "Planning", context: "meeting", priority: 100, duration_minutes: 30, must_include: true,
    earliest_start: "2099-05-19T09:00:00.000Z", source: { kind: "meeting", external_id: "ev1" },
    status: "pending", created_at: now, updated_at: now, group_placement: placement,
  };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(M, OWNER, JSON.stringify(body), "pending", now, now).run();
}

beforeEach(async () => {
  for (const t of ["oauth_tokens", "oauth_clients", "tasks", "task_templates"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)")
    .bind("c1", "test", "pkce", null, "2026-01-01T00:00:00Z").run();
  await env.DB.prepare(
    "INSERT INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject) VALUES (?,?,?,?,?,?,?)",
  ).bind(await hashToken("tok", env.TOKEN_HASH_PEPPER), "c1", "scheduler:read scheduler:write", "2099-01-01T00:00:00Z", null, null, OWNER).run();
});

const row = async (id = M) =>
  JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(id).first<{ body: string }>())!.body) as Record<string, unknown>;
// G22: the memo is a group-cost moves surface. The suite env has
// GROUP_COST_MOVES_ENABLED "false" (wrangler.toml top level), so the flag-on
// cases call the v1 app with the flag set.
const GON = { ...env, GROUP_COST_MOVES_ENABLED: "true" } as Env;
const GOFF = { ...env, GROUP_COST_MOVES_ENABLED: "false" } as Env;
const api = (path: string, init: RequestInit = {}, e: Env = GON) => v1.request(path, { headers: H, ...init }, e);
const patch = (body: unknown, id = M, e: Env = GON) => api(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(body) }, e);
const refusesKey = (json: unknown) => {
  const s = JSON.stringify(json);
  return s.includes("unrecognized_keys") && s.includes("group_placement");
};

describe("a row carrying group_placement stays PATCHable (G9)", () => {
  for (const [label, placement] of [["a memo", MEMO], ["a facts-only memo (after a clear)", FACTS_ONLY]] as const) {
    it(`priority on ${label}: 200, memo intact`, async () => {
      await seedMeeting(placement);
      const r = await patch({ priority: 40 });
      expect(r.status).toBe(200);
      const b = await row();
      expect(b.priority).toBe(40);
      expect(b.group_placement).toEqual(placement);
    });

    it(`status done on ${label}: 200, memo intact`, async () => {
      await seedMeeting(placement);
      const r = await patch({ status: "done" });
      expect(r.status).toBe(200);
      const b = await row();
      expect(b.status).toBe("done");
      expect(b.group_placement).toEqual(placement);
    });
  }

  it("an equal echo (any key order) is accepted and changes nothing", async () => {
    await seedMeeting(MEMO);
    const reordered = Object.fromEntries(Object.entries(MEMO).reverse());
    const r = await patch({ group_placement: reordered, priority: 40 });
    expect(r.status).toBe(200);
    const b = await row();
    expect(b.priority).toBe(40);
    expect(b.group_placement).toEqual(MEMO);
  });
});

// G10: `recheck` (participant HMACs and their busy) is commit's internal
// snapshot. Every task response leaves it out; the stored row keeps it.
const { recheck: _recheck, ...MEMO_VIEW } = MEMO;
const get = (id = M, e: Env = GON) => api(`/tasks/${id}`, {}, e);

describe("task responses carry the memo without recheck (G10)", () => {
  it("getTask", async () => {
    await seedMeeting(MEMO);
    const r = await get();
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).group_placement).toEqual(MEMO_VIEW);
    expect((await row()).group_placement).toEqual(MEMO);
  });

  it("listTasks", async () => {
    await seedMeeting(MEMO);
    const r = await api("/tasks");
    expect(r.status).toBe(200);
    const t = ((await r.json()) as any).tasks.find((x: any) => x.id === M);
    expect(t.group_placement).toEqual(MEMO_VIEW);
    expect((await row()).group_placement).toEqual(MEMO);
  });

  it("updateTask", async () => {
    await seedMeeting(MEMO);
    const r = await patch({ priority: 40 });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).group_placement).toEqual(MEMO_VIEW);
    expect((await row()).group_placement).toEqual(MEMO);
  });

  it("a facts-only memo is returned as stored", async () => {
    await seedMeeting(FACTS_ONLY);
    expect(((await (await get()).json()) as any).group_placement).toEqual(FACTS_ONLY);
  });

  it("a GET-modify-PATCH round trip echoes the returned memo: 200, stored memo (recheck included) intact", async () => {
    await seedMeeting(MEMO);
    const read = (await (await get()).json()) as Record<string, unknown>;
    const { id: _i, status: _s, created_at: _c, updated_at: _u, ...editable } = read;
    const r = await patch({ ...editable, priority: 40 });
    expect(r.status).toBe(200);
    const b = await row();
    expect(b.priority).toBe(40);
    expect(b.group_placement).toEqual(MEMO);
  });
});

describe("group_placement is server-written (G9)", () => {
  it.each([
    ["a changed to", { ...MEMO, to: "2099-05-19T15:00:00.000Z" }],
    ["a forged committed_at", { ...MEMO, committed_at: "2099-05-12T00:00:00.000Z" }],
    ["null", null],
    ["a string", "x"],
  ])("updateTask on a meeting row: %s is 400 invalid_meeting_patch, nothing written", async (_label, value) => {
    await seedMeeting(MEMO);
    const r = await patch({ group_placement: value, priority: 10 });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["group_placement"] });
    const b = await row();
    expect(b.priority).toBe(100);
    expect(b.group_placement).toEqual(MEMO);
  });

  it("updateTask on a meeting row without one: any value is refused", async () => {
    await seedMeeting(undefined);
    const r = await patch({ group_placement: MEMO });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["group_placement"] });
    expect("group_placement" in (await row())).toBe(false);
  });

  it("updateTask on a non-meeting row: any value is 400 invalid_meeting_patch, not stored", async () => {
    const created = (await (await SELF.fetch("https://x/v1/tasks", { method: "POST", headers: H, body: JSON.stringify(atomicTask) })).json()) as { id: string };
    const r = await patch({ group_placement: MEMO }, created.id);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["group_placement"] });
    expect("group_placement" in (await row(created.id))).toBe(false);
  });

  it("createTask refuses it (400, unrecognized key), nothing written", async () => {
    const r = await SELF.fetch("https://x/v1/tasks", { method: "POST", headers: H, body: JSON.stringify({ ...atomicTask, group_placement: MEMO }) });
    expect(r.status).toBe(400);
    expect(refusesKey(await r.json())).toBe(true);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("a template's task_body refuses it", async () => {
    const template = { title: "Weekly", context: "deep", rrule: "FREQ=WEEKLY;BYDAY=MO", duration_minutes: 30, active_from: "2099-05-18" };
    const r = await SELF.fetch("https://x/v1/templates", {
      method: "POST", headers: H, body: JSON.stringify({ ...template, task_body: { priority: 50, group_placement: MEMO } }),
    });
    expect(r.status).toBe(400);
    expect(refusesKey(await r.json())).toBe(true);
  });
});

// G22: with GROUP_COST_MOVES_ENABLED off the memo is not part of the API, as
// on main. A memo stored while the flag was on stays in the row (a PATCH
// keeps it), but no response shows it, and every write path refuses the key
// as main's schemas did (an unrecognized key).
describe("group_placement with GROUP_COST_MOVES_ENABLED off (G22)", () => {
  /** main's answer: its TaskPatch declared neither key, and tasksApp has no
   *  defaultHook, so @hono/zod-validator's default sent the failed safeParse
   *  result itself (createTask still does: the last case here). Keys in the
   *  request's order, as zod's strict check lists them. */
  const mainRefusal = (keys: string[]) => ({
    success: false,
    error: {
      name: "ZodError",
      issues: [{ code: "unrecognized_keys", keys, path: [], message: `Unrecognized key(s) in object: ${keys.map((k) => `'${k}'`).join(", ")}` }],
    },
  });

  it("getTask, listTasks and updateTask don't return a stored memo; the row keeps it", async () => {
    await seedMeeting(MEMO);
    const one = (await (await get(M, GOFF)).json()) as Record<string, unknown>;
    expect(one.title).toBe("Planning");
    expect("group_placement" in one).toBe(false);
    const list = (await (await api("/tasks", {}, GOFF)).json()) as { tasks: Array<Record<string, unknown>> };
    expect("group_placement" in list.tasks.find((t) => t.id === M)!).toBe(false);
    const self = (await (await SELF.fetch(`https://x/v1/tasks/${M}`, { headers: H })).json()) as Record<string, unknown>;
    expect("group_placement" in self).toBe(false);
    const r = await patch({ priority: 40 }, M, GOFF);
    expect(r.status).toBe(200);
    expect("group_placement" in ((await r.json()) as Record<string, unknown>)).toBe(false);
    expect((await row()).group_placement).toEqual(MEMO);
  });

  it("updateTask refuses the key as main does, an echo of the stored memo too; nothing written", async () => {
    await seedMeeting(MEMO);
    for (const value of [MEMO_VIEW, MEMO, null]) {
      const r = await patch({ group_placement: value, priority: 10 }, M, GOFF);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual(mainRefusal(["group_placement"]));
    }
    const b = await row();
    expect(b.priority).toBe(100);
    expect(b.group_placement).toEqual(MEMO);
  });

  it("updateTask on a non-meeting row and with meeting_attendees alongside: main's one issue naming every such key", async () => {
    const created = (await (await SELF.fetch("https://x/v1/tasks", { method: "POST", headers: H, body: JSON.stringify(atomicTask) })).json()) as { id: string };
    const r = await patch({ group_placement: MEMO }, created.id, GOFF);
    expect(await r.json()).toEqual(mainRefusal(["group_placement"]));
    const both = await patch({ meeting_attendees: ["a@x.com"], group_placement: MEMO }, created.id, GOFF);
    expect(both.status).toBe(400);
    expect(await both.json()).toEqual(mainRefusal(["meeting_attendees", "group_placement"]));
    const reversed = await patch({ group_placement: MEMO, meeting_attendees: ["a@x.com"] }, created.id, GOFF);
    expect(await reversed.json()).toEqual(mainRefusal(["group_placement", "meeting_attendees"]));
    expect("group_placement" in (await row(created.id))).toBe(false);
  });

  it("createTask and a template's task_body refuse it as main does", async () => {
    const c = await api("/tasks", { method: "POST", body: JSON.stringify({ ...atomicTask, group_placement: MEMO }) }, GOFF);
    expect(c.status).toBe(400);
    expect(await c.json()).toEqual(mainRefusal(["group_placement"]));
    const template = { title: "Weekly", context: "deep", rrule: "FREQ=WEEKLY;BYDAY=MO", duration_minutes: 30, active_from: "2099-05-18" };
    const t = await api("/templates", {
      method: "POST", body: JSON.stringify({ ...template, task_body: { priority: 50, group_placement: MEMO } }),
    }, GOFF);
    expect(t.status).toBe(400);
    expect(refusesKey(await t.json())).toBe(true);
  });
});
