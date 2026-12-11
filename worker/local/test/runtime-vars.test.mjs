// Changing feature vars on a running stack (worker/local/runtime-vars.mjs):
// POST /__fake/local-vars on the fake's port restarts the worker on the new
// bindings, same seed and state, so a local-only scenario can delist a user
// or turn a sweep on mid-run. Fast: a stub stands in for Miniflare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVarsControl, handleVarsPost, varsAwareServeTarget, VARS_PATH } from "../runtime-vars.mjs";

const PORT = 18960;
const post = (body, { url = `http://127.0.0.1:${PORT}${VARS_PATH}`, type = "application/json" } = {}) =>
  new Request(url, { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });

function harness(initialFlags = {}) {
  const applied = [];
  const resolve = (flags) => {
    for (const name of Object.keys(flags)) if (name === "OAUTH_ISSUER") throw new Error(`flag ${name} is protected`);
    return { vars: { BASE: "1", ...flags } };
  };
  const control = createVarsControl({ initialFlags, resolve, apply: async (resolved) => applied.push(resolved.vars) });
  return { control, applied };
}

test("set merges into the launch flags, null drops one back to the env block, and restarts once", async () => {
  const { control, applied } = harness({ KEEP: "k", DROP: "d" });
  const flags = await control.set({ RETENTION_DAYS: "20", DROP: null });
  assert.deepEqual(flags, { KEEP: "k", RETENTION_DAYS: "20" });
  assert.deepEqual(control.flags(), { KEEP: "k", RETENTION_DAYS: "20" });
  assert.deepEqual(applied, [{ BASE: "1", KEEP: "k", RETENTION_DAYS: "20" }]);
});

test("a refused flag restarts nothing and keeps the old flags", async () => {
  const { control, applied } = harness({ KEEP: "k" });
  await assert.rejects(control.set({ OAUTH_ISSUER: "https://x" }), (e) => e.code === "invalid_flags" && /protected/.test(e.message));
  await assert.rejects(control.set({ X: 1 }), (e) => e.code === "invalid_flags");
  await assert.rejects(control.set(["X"]), (e) => e.code === "invalid_flags");
  assert.deepEqual(applied, []);
  assert.deepEqual(control.flags(), { KEEP: "k" });
});

test("a failed restart keeps the old flags", async () => {
  const control = createVarsControl({
    initialFlags: { KEEP: "k" }, resolve: (f) => ({ vars: f }), apply: async () => { throw new Error("workerd died"); },
  });
  await assert.rejects(control.set({ X: "1" }), /workerd died/);
  assert.deepEqual(control.flags(), { KEEP: "k" });
});

test("changes run one at a time, in order", async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const control = createVarsControl({
    resolve: (f) => ({ vars: f }),
    apply: async ({ vars }) => { order.push(`start ${JSON.stringify(vars)}`); if (vars.A === "1") await gate; order.push("end"); },
  });
  const first = control.set({ A: "1" });
  const second = control.set({ B: "2" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ['start {"A":"1"}']);
  release();
  assert.deepEqual(await second, { A: "1", B: "2" });
  await first;
  assert.deepEqual(order, ['start {"A":"1"}', "end", 'start {"A":"1","B":"2"}', "end"]);
});

test("POST /__fake/local-vars: {set} answers the flags now in force", async () => {
  const { control, applied } = harness();
  const res = await handleVarsPost(post({ set: { SELF_SERVE_DELETE_ENABLED: "true" } }), control, { port: PORT });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, flags: { SELF_SERVE_DELETE_ENABLED: "true" } });
  assert.equal(applied.length, 1);
});

test("POST /__fake/local-vars refuses off loopback, another port, a non-JSON body and a bad shape", async () => {
  const { control, applied } = harness();
  const cases = [
    [post({ set: {} }, { url: `http://10.0.0.1:${PORT}${VARS_PATH}` }), 403, "local_e2e_vars_forbidden"],
    [post({ set: {} }, { url: `http://127.0.0.1:${PORT + 1}${VARS_PATH}` }), 403, "local_e2e_vars_forbidden"],
    [post({ set: {} }, { type: "text/plain" }), 415, "unsupported_media_type"],
    [post("{nope", {}), 400, "invalid_json"],
    [post({ flags: {} }), 400, "invalid_flags"],
    [post({ set: { OAUTH_ISSUER: "x" } }), 400, "invalid_flags"],
  ];
  for (const [req, status, error] of cases) {
    const res = await handleVarsPost(req, control, { port: PORT });
    assert.equal(res.status, status, error);
    assert.equal((await res.json()).error, error);
  }
  assert.deepEqual(applied, []);
});

test("POST /__fake/local-vars: a failed restart is a 500 naming it", async () => {
  const control = createVarsControl({ resolve: (f) => ({ vars: f }), apply: async () => { throw new Error("workerd died"); } });
  const res = await handleVarsPost(post({ set: { X: "1" } }), control, { port: PORT });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error, "local_e2e_restart_failed");
  assert.match(body.message, /workerd died/);
});

test("the fake's port: POST /__fake/local-vars is the launcher's, everything else is the fake's", async () => {
  assert.equal(VARS_PATH, "/__fake/local-vars");
  const { control, applied } = harness();
  const seen = [];
  const inner = { handle: async (req, ctx) => { seen.push([req.method, new URL(req.url).pathname, ctx.allowControl]); return new Response("fake"); } };
  const target = varsAwareServeTarget(inner, control, { port: PORT });
  const ok = await target.handle(post({ set: { A: "1" } }), { allowControl: true });
  assert.equal(ok.status, 200);
  assert.deepEqual(applied, [{ BASE: "1", A: "1" }]);
  // Not control-capable (an upstream call), another method or path: the fake.
  await target.handle(post({ set: { A: "2" } }), { allowControl: false });
  await target.handle(new Request(`http://127.0.0.1:${PORT}${VARS_PATH}`), { allowControl: true });
  await target.handle(new Request(`http://127.0.0.1:${PORT}/__fake/clock`), { allowControl: true });
  assert.equal(seen.length, 3);
  assert.equal(applied.length, 1);
});

test("launchFlags names the launch flags; changed() says whether the flags in force differ from them", async () => {
  const { control } = harness({ KEEP: "k" });
  assert.deepEqual(control.launchFlags(), { KEEP: "k" });
  assert.equal(control.changed(), false);
  await control.set({ RETENTION_DAYS: "20" });
  assert.equal(control.changed(), true);
  await control.set({ RETENTION_DAYS: null });
  assert.equal(control.changed(), false, "dropping the change again is back on the launch flags");
  assert.deepEqual(control.launchFlags(), { KEEP: "k" });
});

test("reset puts the launch flags back in force (one apply), and is a no-op when nothing changed", async () => {
  const { control, applied } = harness({ KEEP: "k" });
  assert.deepEqual(await control.reset(), { KEEP: "k" });
  assert.deepEqual(applied, [], "nothing changed: nothing to restart");
  await control.set({ RETENTION_DAYS: "20", KEEP: null });
  assert.deepEqual(await control.reset(), { KEEP: "k" });
  assert.deepEqual(control.flags(), { KEEP: "k" });
  assert.equal(control.changed(), false);
  assert.deepEqual(applied.at(-1), { BASE: "1", KEEP: "k" });
});
