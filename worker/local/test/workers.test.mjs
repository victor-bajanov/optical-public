// The Miniflare worker list the launcher builds (worker/local/workers.mjs):
// bindings come from the env block + override list + derived secrets only,
// and every worker carries the fail-closed router.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWorkers, workerBindings, devVarsFiles, TAIL_WORKER, CONTROL_WORKER, BUNDLE_ENTRY, BUNDLE_MAIN } from "../workers.mjs";

const router = async () => new Response("routed");
const solver = async () => new Response("solver");
const sinkService = async () => new Response("ok");
const launcherService = async () => new Response("ctl");
const workerOptions = {
  compatibilityDate: "2025-03-28",
  compatibilityFlags: ["nodejs_compat"],
  // What wrangler 4.92 hands back: the toml vars PLUS anything a developer's
  // .dev.vars / .env file adds or overrides.
  bindings: { KEEP: "toml", OAUTH_ISSUER: "https://dev.example.com", FROM_DEV_VARS: "sneaky", SOLVER_ENGINE: "container" },
  kvNamespaces: { GOOGLE_TOKEN_CACHE: { id: "kv" } },
  r2Buckets: {},
  d1Databases: { DB: { id: "d1" } },
  durableObjects: { RESOLVE_COORDINATOR: { className: "ResolveCoordinator" } },
  ratelimits: {},
  serviceBindings: { SOLVER: { name: "weekly-scheduling-solver" }, ENGINE_RPC: { name: "w-dev", entrypoint: "EngineRpc" } },
};
// The env block's own vars, and what the launcher resolved from them.
const tomlVars = { KEEP: "toml", OAUTH_ISSUER: "https://dev.example.com", SOLVER_ENGINE: "fallback" };
const vars = { KEEP: "toml", OAUTH_ISSUER: "http://127.0.0.1:18901", SOLVER_ENGINE: "worker" };
const secrets = { TOKEN_HASH_PEPPER: "p" };

const clockBindings = { LOCAL_E2E_CLOCK_OFFSET_MS: "-3600000", LOCAL_E2E_CLOCK_KEY: "k" };

const upstreamRewrite = { origin: "http://127.0.0.1:18902", hosts: ["accounts.google.com", "login.microsoftonline.com"] };
const rewriteBinding = { LOCAL_E2E_UPSTREAM_REWRITE: JSON.stringify(upstreamRewrite) };

function build(extraWorkers = [], over = {}) {
  return buildWorkers({
    scriptName: "w-dev", bundleDir: "/b", workerOptions, tomlVars, vars, secrets, outboundService: router, solver,
    sinkService, launcherService, extraWorkers, clockBindings, upstreamRewrite, ...over,
  });
}

test("the main worker alone gets the provider-redirect rewrite binding (fake origin + upstream hosts)", () => {
  // entry.ts moves any Location naming a real provider host onto the fake,
  // so a browser at a local worker never reaches the real IdP (2026-11-18).
  const { workers } = build();
  const main = workers.find((w) => w.name === "w-dev");
  assert.equal(main.bindings.LOCAL_E2E_UPSTREAM_REWRITE, rewriteBinding.LOCAL_E2E_UPSTREAM_REWRITE);
  for (const w of workers.filter((x) => x.name !== "w-dev")) assert.equal(w.bindings?.LOCAL_E2E_UPSTREAM_REWRITE, undefined, w.name);
});

test("the launcher can't build a worker without the rewrite, or with one off loopback", () => {
  assert.throws(() => build([], { upstreamRewrite: undefined }), /LOCAL_E2E_UPSTREAM_REWRITE/);
  assert.throws(() => build([], { upstreamRewrite: { ...upstreamRewrite, origin: "https://fake.example" } }), /LOCAL_E2E_UPSTREAM_REWRITE/);
  assert.throws(() => build([], { upstreamRewrite: { ...upstreamRewrite, hosts: [] } }), /LOCAL_E2E_UPSTREAM_REWRITE/);
});

test("worker bindings are the resolved vars and secrets only; what a dev-vars file added or changed is dropped and named", () => {
  const { bindings, ignored } = workerBindings({ fromWrangler: workerOptions.bindings, tomlVars, vars, secrets });
  assert.deepEqual(bindings, { ...vars, ...secrets });
  // OAUTH_ISSUER is the toml's own value (the override list replaces it); not a dev-vars key.
  assert.deepEqual(ignored, ["FROM_DEV_VARS", "SOLVER_ENGINE"]);
});

test("nothing is named when wrangler's bindings are exactly the toml vars", () => {
  assert.deepEqual(workerBindings({ fromWrangler: { ...tomlVars }, tomlVars, vars, secrets }).ignored, []);
});

test("the main worker gets those bindings, the toml's resources, SOLVER refused and ENGINE_RPC kept", () => {
  const { workers, ignoredBindings } = build();
  const main = workers.find((w) => w.name === "w-dev");
  assert.deepEqual(main.bindings, { ...vars, ...secrets, ...clockBindings, ...rewriteBinding });
  assert.equal(main.bindings.FROM_DEV_VARS, undefined);
  assert.deepEqual(ignoredBindings, ["FROM_DEV_VARS", "SOLVER_ENGINE"]);
  assert.equal(main.serviceBindings.SOLVER, solver);
  assert.deepEqual(main.serviceBindings.ENGINE_RPC, { name: "w-dev", entrypoint: "EngineRpc" });
  assert.deepEqual(main.d1Databases, workerOptions.d1Databases);
  // The virtual-clock wrapper (card K1), bundled from worker/local/entry.ts.
  assert.equal(main.scriptPath, path.join("/b", BUNDLE_MAIN));
  assert.deepEqual(main.tails, [TAIL_WORKER]);
});

test("the bundle is the virtual-clock wrapper entry, which wraps the deployed main", () => {
  assert.equal(BUNDLE_ENTRY, path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), "entry.ts"));
  assert.equal(BUNDLE_MAIN, "entry.js");
});

test("clock bindings reach the main worker only, and only under the LOCAL_E2E_CLOCK_ prefix", () => {
  const { workers } = build();
  for (const w of workers.filter((x) => x.name !== "w-dev")) assert.equal(w.bindings?.LOCAL_E2E_CLOCK_KEY, undefined, w.name);
  assert.throws(() => build([], { clockBindings: { SOLVER_ENGINE: "container" } }), /LOCAL_E2E_CLOCK_/);
  assert.throws(() => build([], { clockBindings: { LOCAL_E2E_CLOCK_OFFSET_MS: 5 } }), /string/);
});

test("every worker, the tail sink and the control worker included, has the router as outboundService", () => {
  const extra = { name: "aux", modules: true, script: "export default {}" };
  const { workers } = build([extra]);
  assert.deepEqual(workers.map((w) => w.name), ["w-dev", TAIL_WORKER, CONTROL_WORKER, "aux"]);
  for (const w of workers) assert.equal(w.outboundService, router, w.name);
  const tail = workers.find((w) => w.name === TAIL_WORKER);
  assert.equal(tail.serviceBindings.SINK, sinkService);
  const control = workers.find((w) => w.name === CONTROL_WORKER);
  assert.deepEqual(control.routes, ["*/__local/*"]);
  assert.equal(control.serviceBindings.LAUNCHER, launcherService);
});

test("an extra worker can't opt out of the router", () => {
  const sneaky = { name: "aux", modules: true, script: "export default {}", outboundService: async () => new Response("net") };
  const { workers } = build([sneaky]);
  assert.equal(workers.find((w) => w.name === "aux").outboundService, router);
});

test("devVarsFiles names the files wrangler would load bindings from", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "w1-devvars-"));
  assert.deepEqual(devVarsFiles(dir, "dev"), []);
  for (const f of [".dev.vars", ".dev.vars.dev", ".env", ".env.local", ".env.dev", ".env.dev.local", ".dev.vars.blk", ".env.blk"]) {
    writeFileSync(path.join(dir, f), "X=1\n");
  }
  mkdirSync(path.join(dir, ".env.d"));
  assert.deepEqual(devVarsFiles(dir, "dev"), [".dev.vars", ".dev.vars.dev", ".env", ".env.dev", ".env.dev.local", ".env.local"]);
});
