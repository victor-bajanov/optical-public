// G18: a meeting row's attendee addresses (body.meeting_attendees) are written
// only by the meeting sync. The task response returns them; no client write
// path (createTask, updateTask, a template's task_body) accepts the key, and a
// PATCH of a meeting row keeps the stored list whole.
// G22: the field is a group-cost moves surface. The suite env has
// GROUP_COST_MOVES_ENABLED "false" (wrangler.toml top level), so the flag-on
// cases call the v1 app with the flag set; flag off, responses never carry the
// field and updateTask refuses the key as main does (an unrecognized key).
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { hashToken } from "../../src/auth/tokens";
import { atomicTask } from "../fixtures/tasks";
import { v1 } from "../../src/v1";
import type { Env } from "../../src/env";

const OWNER = "seed@org";
const M = "66666666-6666-4666-8666-666666666666";
const ATTENDEES = ["a@x.com", "b@x.com"];
const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

beforeEach(async () => {
  for (const t of ["oauth_tokens", "oauth_clients", "tasks", "task_templates"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, type, redirect_uris, created_at) VALUES (?,?,?,?,?)")
    .bind("c1", "test", "pkce", null, "2026-01-01T00:00:00Z").run();
  await env.DB.prepare(
    "INSERT INTO oauth_tokens (hashed_token, client_id, scopes, expires_at, refresh_of, revoked_at, subject) VALUES (?,?,?,?,?,?,?)",
  ).bind(await hashToken("tok", env.TOKEN_HASH_PEPPER), "c1", "scheduler:read scheduler:write", "2099-01-01T00:00:00Z", null, null, OWNER).run();
  const now = "2099-05-10T00:00:00.000Z";
  const body = {
    id: M, title: "Planning", context: "meeting", priority: 100, duration_minutes: 30, must_include: true,
    earliest_start: "2099-05-19T09:00:00.000Z", source: { kind: "meeting", external_id: "ev1" },
    meeting_attendees: ATTENDEES, status: "pending", created_at: now, updated_at: now,
  };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(M, OWNER, JSON.stringify(body), "pending", now, now).run();
});

const stored = async () =>
  JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M).first<{ body: string }>())!.body).meeting_attendees;
/** The request validator's answer to a key no client schema declares. */
const refusesKey = (json: unknown) => {
  const s = JSON.stringify(json);
  return s.includes("unrecognized_keys") && s.includes("meeting_attendees");
};
const GON = { ...env, GROUP_COST_MOVES_ENABLED: "true" } as Env;
const GOFF = { ...env, GROUP_COST_MOVES_ENABLED: "false" } as Env;
/** A /v1 call through the app with the flag set (default on). */
const api = (path: string, init: RequestInit = {}, e: Env = GON) => v1.request(path, { headers: H, ...init }, e);
const patch = (body: unknown, e: Env = GON) => api(`/tasks/${M}`, { method: "PATCH", body: JSON.stringify(body) }, e);

describe("meeting_attendees on task responses (G18)", () => {
  it("getTask and listTasks return a meeting row's attendee addresses", async () => {
    const one = (await (await api(`/tasks/${M}`)).json()) as { meeting_attendees?: string[] };
    expect(one.meeting_attendees).toEqual(ATTENDEES);
    const list = (await (await api("/tasks")).json()) as { tasks: Array<{ id: string; meeting_attendees?: string[] }> };
    expect(list.tasks.find((t) => t.id === M)!.meeting_attendees).toEqual(ATTENDEES);
  });

  it("a PATCH of a meeting row keeps the stored attendees and returns them", async () => {
    const r = await patch({ priority: 40 });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { meeting_attendees?: string[] }).meeting_attendees).toEqual(ATTENDEES);
    expect(await stored()).toEqual(ATTENDEES);
  });
});

describe("meeting_attendees is server-written (G18)", () => {
  it("createTask refuses it (400, unrecognized key), nothing written", async () => {
    const r = await SELF.fetch("https://x/v1/tasks", {
      method: "POST", headers: H, body: JSON.stringify({ ...atomicTask, meeting_attendees: ["evil@x.com"] }),
    });
    expect(r.status).toBe(400);
    expect(refusesKey(await r.json())).toBe(true);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("updateTask: a changed list on a meeting row is 400 invalid_meeting_patch and writes nothing", async () => {
    const r = await patch({ meeting_attendees: ["evil@x.com"], priority: 10 });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["meeting_attendees"] });
    expect(await stored()).toEqual(ATTENDEES);
    const row = JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M).first<{ body: string }>())!.body);
    expect(row.priority).toBe(100);
    // A dropped address is a change too.
    const r2 = await patch({ meeting_attendees: ["a@x.com"] });
    expect(r2.status).toBe(400);
  });

  it("updateTask: an echo of the stored list (as a set: any order, any case) is accepted and changes nothing", async () => {
    const r = await patch({ meeting_attendees: ["B@x.com", "a@x.com"], priority: 40 });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { meeting_attendees?: string[]; priority: number })).toMatchObject({ meeting_attendees: ATTENDEES, priority: 40 });
    expect(await stored()).toEqual(ATTENDEES);
  });

  it("updateTask: any value on a non-meeting row is 400 invalid_meeting_patch and is not stored", async () => {
    const created = (await (await SELF.fetch("https://x/v1/tasks", { method: "POST", headers: H, body: JSON.stringify(atomicTask) })).json()) as { id: string };
    for (const value of [["evil@x.com"], []]) {
      const r = await api(`/tasks/${created.id}`, { method: "PATCH", body: JSON.stringify({ meeting_attendees: value }) });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "invalid_meeting_patch", fields: ["meeting_attendees"] });
    }
    const row = JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(created.id).first<{ body: string }>())!.body);
    expect("meeting_attendees" in row).toBe(false);
  });

  it("a template's task_body refuses it; the same template without it is created", async () => {
    const template = { title: "Weekly", context: "deep", rrule: "FREQ=WEEKLY;BYDAY=MO", duration_minutes: 30, active_from: "2099-05-18" };
    const r = await SELF.fetch("https://x/v1/templates", {
      method: "POST", headers: H, body: JSON.stringify({ ...template, task_body: { priority: 50, meeting_attendees: ["evil@x.com"] } }),
    });
    expect(r.status).toBe(400);
    expect(refusesKey(await r.json())).toBe(true);
    const ok = await SELF.fetch("https://x/v1/templates", {
      method: "POST", headers: H, body: JSON.stringify({ ...template, task_body: { priority: 50 } }),
    });
    expect(ok.status).toBe(201);
  });
});

// G22: with GROUP_COST_MOVES_ENABLED off the field is not part of the API, as
// on main. A list stored while the flag was on stays in the row (the sync and
// a PATCH keep it), but no response shows it.
describe("meeting_attendees with GROUP_COST_MOVES_ENABLED off (G22)", () => {
  /** main's answer to the key. main's TaskPatch (TaskBase.partial()) didn't
   *  declare it, and tasksApp has no defaultHook, so @hono/zod-validator's
   *  default answered: the failed safeParse result itself, 400. */
  const MAIN_REFUSAL = {
    success: false,
    error: {
      name: "ZodError",
      issues: [{ code: "unrecognized_keys", keys: ["meeting_attendees"], path: [], message: "Unrecognized key(s) in object: 'meeting_attendees'" }],
    },
  };

  it("the envelope is the one main's task routes answer with (createTask's unknown key, unchanged since main)", async () => {
    const r = await api("/tasks", { method: "POST", body: JSON.stringify({ ...atomicTask, meeting_attendees: ["x@x.com"] }) }, GOFF);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual(MAIN_REFUSAL);
  });

  it("updateTask: a value of the wrong type is still main's unrecognized key, not the flag-on schema's invalid_type", async () => {
    const r = await patch({ meeting_attendees: "x" }, GOFF);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual(MAIN_REFUSAL);
  });

  it("updateTask: with another field's error too, main's two issues (the field's, then the unrecognized key)", async () => {
    const r = await patch({ priority: "x", meeting_attendees: ATTENDEES }, GOFF);
    expect(r.status).toBe(400);
    const json = (await r.json()) as { success: boolean; error: { name: string; issues: Array<Record<string, unknown>> } };
    expect(json.success).toBe(false);
    expect(json.error.name).toBe("ZodError");
    expect(json.error.issues).toHaveLength(2);
    expect(json.error.issues[0]).toMatchObject({ code: "invalid_type", path: ["priority"] });
    expect(json.error.issues[1]).toEqual(MAIN_REFUSAL.error.issues[0]);
  });

  it("getTask, listTasks and the suite's own env (SELF) don't return a stored list", async () => {
    const one = (await (await api(`/tasks/${M}`, {}, GOFF)).json()) as Record<string, unknown>;
    expect(one.title).toBe("Planning");
    expect("meeting_attendees" in one).toBe(false);
    const list = (await (await api("/tasks", {}, GOFF)).json()) as { tasks: Array<Record<string, unknown>> };
    expect("meeting_attendees" in list.tasks.find((t) => t.id === M)!).toBe(false);
    const self = (await (await SELF.fetch(`https://x/v1/tasks/${M}`, { headers: H })).json()) as Record<string, unknown>;
    expect("meeting_attendees" in self).toBe(false);
  });

  it("a PATCH keeps the stored list in the row and leaves it out of the response", async () => {
    const r = await patch({ priority: 40 }, GOFF);
    expect(r.status).toBe(200);
    const json = (await r.json()) as Record<string, unknown>;
    expect(json.priority).toBe(40);
    expect("meeting_attendees" in json).toBe(false);
    expect(await stored()).toEqual(ATTENDEES);
  });

  it("updateTask refuses the key as main does (400 unrecognized key), even an echo of the stored list; nothing written", async () => {
    for (const value of [ATTENDEES, ["evil@x.com"]]) {
      const r = await patch({ meeting_attendees: value, priority: 10 }, GOFF);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual(MAIN_REFUSAL);
    }
    const row = JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M).first<{ body: string }>())!.body);
    expect(row.priority).toBe(100);
    expect(row.meeting_attendees).toEqual(ATTENDEES);
  });

  // Hono's json validator reads the body only under a JSON Content-Type and
  // otherwise validates {}: on main such a PATCH is an empty patch, 200.
  describe("a body the json validator doesn't read (not a JSON Content-Type)", () => {
    const AUTH = { Authorization: "Bearer tok" };
    const rawPatch = (headers: Record<string, string>, body?: string) =>
      v1.request(`/tasks/${M}`, { method: "PATCH", headers: { ...AUTH, ...headers }, ...(body !== undefined ? { body } : {}) }, GOFF);

    it.each([
      ["no Content-Type, no body", {}, undefined],
      ["text/plain, not JSON", { "Content-Type": "text/plain" }, "hello"],
      ["text/plain carrying the key", { "Content-Type": "text/plain" }, JSON.stringify({ meeting_attendees: ["evil@x.com"], priority: 10 })],
    ] as const)("%s: main's 200, an empty patch", async (_label, headers, body) => {
      const r = await rawPatch(headers, body);
      expect(r.status).toBe(200);
      const row = JSON.parse((await env.DB.prepare("SELECT body FROM tasks WHERE id = ?").bind(M).first<{ body: string }>())!.body);
      expect(row.priority).toBe(100);
      expect(row.meeting_attendees).toEqual(ATTENDEES);
    });
  });
});
