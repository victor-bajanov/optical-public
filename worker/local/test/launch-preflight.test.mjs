// The launcher refuses before it builds, migrates or binds anything
// (worker/local/launch.mjs). Fast: none of these start workerd.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalStack, parseArgs, DEFAULT_WORKER_PORT, DEFAULT_FAKE_PORT, defaultStateDir, WORKER_DIR, NO_EGRESS_ENV } from "../launch.mjs";
import { WRANGLER_VERSION, MINIFLARE_VERSION, checkVersions } from "../versions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.join(WORKER_DIR, "node_modules/.bin/tsx");
const LAUNCH = path.join(HERE, "..", "launch.mjs");
const ok = { env: "dev", host: "127.0.0.1", port: 18990, fakePort: 18991, stateDir: path.join(WORKER_DIR, ".local-e2e", `preflight-${process.pid}`), seed: "s" };

test("checkVersions accepts the verified pair and names the upgrade check otherwise", () => {
  checkVersions({ wrangler: WRANGLER_VERSION, miniflare: MINIFLARE_VERSION });
  assert.throws(() => checkVersions({ wrangler: "4.93.0", miniflare: MINIFLARE_VERSION }), /wrangler 4\.93\.0.*test:local-conformance/);
  assert.throws(() => checkVersions({ wrangler: WRANGLER_VERSION, miniflare: "4.20260601.0" }), /miniflare 4\.20260601\.0/);
});

test("defaults: ports are not wrangler dev's, state is worker/.local-e2e/<pid>/", () => {
  assert.notEqual(DEFAULT_WORKER_PORT, 8787);
  assert.notEqual(DEFAULT_FAKE_PORT, 8788);
  assert.notEqual(DEFAULT_WORKER_PORT, DEFAULT_FAKE_PORT);
  assert.equal(defaultStateDir(4242), path.join(WORKER_DIR, ".local-e2e", "4242"));
  const a = parseArgs([]);
  assert.equal(a.env, "dev");
  assert.equal(a.port, DEFAULT_WORKER_PORT);
  assert.equal(a.fakePort, DEFAULT_FAKE_PORT);
  // Decision L10: a run starts on the pinned Tuesday unless told otherwise.
  assert.equal(a.clock, "pinned");
  const b = parseArgs(["--env", "blk", "--port", "18950", "--fake-port", "18951", "--state", "/x", "--seed", "abc", "--host", "::1",
    "--clock", "2027-03-02T10:00:00+11:00"]);
  assert.deepEqual({ env: b.env, port: b.port, fakePort: b.fakePort, stateDir: b.stateDir, seed: b.seed, host: b.host, clock: b.clock },
    { env: "blk", port: 18950, fakePort: 18951, stateDir: "/x", seed: "abc", host: "::1", clock: "2027-03-02T10:00:00+11:00" });
  assert.equal(parseArgs(["--clock", "real"]).clock, "real");
  // Card N1: a fixture definition, resolved to an absolute path.
  assert.equal(a.fixture, undefined);
  assert.equal(parseArgs(["--fixture", "../bin/fixtures/local/baseline.toml"]).fixture,
    path.resolve("../bin/fixtures/local/baseline.toml"));
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  // Feature flags on top of the env block (resolveBindings validates the names).
  assert.deepEqual(a.flags, {});
  assert.deepEqual(parseArgs(["--flag", "MEETING_FIND_FANOUT=true", "--flag", "X_Y=a=b"]).flags,
    { MEETING_FIND_FANOUT: "true", X_Y: "a=b" });
  assert.throws(() => parseArgs(["--flag", "NOVALUE"]), /--flag needs NAME=VALUE/);
  // The log sink's delivery delay (live `wrangler tail` lags): off by default.
  assert.equal(a.tailDelayMs, 0);
  assert.equal(parseArgs(["--tail-delay-ms", "8000"]).tailDelayMs, 8000);
  for (const bad of ["-1", "1.5", "x", ""]) {
    assert.throws(() => parseArgs(["--tail-delay-ms", bad]), /--tail-delay-ms needs a whole number of ms/);
  }
});

for (const [what, over, re] of [
  ["another wrangler", { installedVersions: { wrangler: "4.93.0", miniflare: MINIFLARE_VERSION } }, /refuses to start on wrangler 4\.93\.0/],
  ["another miniflare", { installedVersions: { wrangler: WRANGLER_VERSION, miniflare: "4.1.0" } }, /miniflare 4\.1\.0/],
  ["the top-level (prod) block", { env: "prod" }, /env block/],
  ["a non-loopback bind", { host: "0.0.0.0" }, /loopback/],
  ["wrangler dev's port", { port: 8787 }, /port/],
  ["one port for both", { fakePort: 18990 }, /distinct/],
  ["a state dir outside the worktree", { stateDir: path.join(os.tmpdir(), "w1-state") }, /state dir/],
  ["an empty seed", { seed: "" }, /seed/],
  ["a zone-less --clock instant", { clock: "2027-03-02T10:00:00" }, /no zone/],
  ["an unparseable --clock", { clock: "next tuesday" }, /--clock/],
  ["a fixture outside bin/fixtures/local", { fixture: path.join(WORKER_DIR, "wrangler.toml") }, /bin\/fixtures\/local/],
  ["a snapshot root outside worker/.local-e2e", { fixture: path.join(WORKER_DIR, "../bin/fixtures/local/empty.toml"), snapshotsRoot: os.tmpdir() }, /state dir/],
]) {
  test(`startLocalStack refuses ${what}, creating nothing`, async () => {
    await assert.rejects(startLocalStack({ ...ok, ...over }), re);
    assert.equal(existsSync(ok.stateDir), false);
  });
}

test("the CLI refuses with a non-zero exit and the reason on stderr", () => {
  const r = spawnSync(TSX, [LAUNCH, "--env", "prod", "--port", "18992", "--fake-port", "18993"], { encoding: "utf8", cwd: WORKER_DIR });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /env block "prod"/);
});

test("every wrangler CLI call and the launcher itself run with no telemetry, no banner/update check, no cf.json fetch and no account", () => {
  assert.deepEqual(NO_EGRESS_ENV, {
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_SEND_ERROR_REPORTS: "false",
    WRANGLER_HIDE_BANNER: "true",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
    CLOUDFLARE_API_TOKEN: "",
    CLOUDFLARE_ACCOUNT_ID: "",
    NO_COLOR: "1",
  });
});

// --- Card N1 review: what a fixture snapshot is keyed by ---------------------
import { bindingInputs, fixtureInputs } from "../launch.mjs";
import { cacheKey, fixturePathFor } from "../snapshot.mjs";

const CONFIG = {
  name: "weekly-scheduling-assistant-dev",
  main: "/some/worktree/worker/src/index.ts",
  configPath: "wrangler.toml",
  compatibility_date: "2025-03-28",
  compatibility_flags: ["nodejs_compat"],
  vars: { SCHEDULER_TZ: "Australia/Sydney", MEETING_FIND_ENABLED: "false" },
  d1_databases: [{ binding: "DB", database_name: "scheduler-dev", database_id: "d1-a", migrations_dir: "migrations" }],
  kv_namespaces: [{ binding: "GOOGLE_TOKEN_CACHE", id: "kv-a" }],
  durable_objects: { bindings: [{ name: "RESOLVE_COORDINATOR", class_name: "ResolveCoordinator" }] },
  migrations: [{ tag: "v1", new_classes: ["ResolveCoordinator"] }],
  r2_buckets: [{ binding: "SOLVER_CAPTURE", bucket_name: "b" }],
  services: [{ binding: "ENGINE_RPC", service: "weekly-scheduling-assistant-dev", entrypoint: "EngineRpc" }],
  ratelimits: [{ name: "V1_WRITE_LIMITER", namespace_id: "2003", simple: { limit: 600, period: 60 } }],
  routes: [{ pattern: "example.test", custom_domain: true }],
};

test("bindingInputs keeps the env block's binding ids and compatibility, never a worktree path", () => {
  const b = bindingInputs(CONFIG);
  assert.equal(b.d1_databases[0].database_id, "d1-a");
  assert.equal(b.kv_namespaces[0].id, "kv-a");
  assert.equal(b.compatibility_date, "2025-03-28");
  assert.equal(b.name, "weekly-scheduling-assistant-dev");
  assert.ok(!JSON.stringify(b).includes("/some/worktree"), "the key is the same in every worktree");
  assert.equal(b.vars, undefined, "vars are keyed resolved, not raw");
});

test("a fixture's key follows the resolved vars (--flag included) and the binding ids, never the seed", () => {
  const base = { fixturePath: fixturePathFor("empty"), env: "dev", origin: "http://127.0.0.1:20000", config: CONFIG };
  const key = cacheKey(fixtureInputs(base));
  assert.equal(cacheKey(fixtureInputs({ ...base, flags: {} })), key);
  assert.notEqual(cacheKey(fixtureInputs({ ...base, flags: { MEETING_FIND_ENABLED: "true" } })), key, "--flag");
  assert.notEqual(cacheKey(fixtureInputs({ ...base, config: { ...CONFIG, vars: { ...CONFIG.vars, X: "1" } } })), key, "a toml var");
  assert.notEqual(cacheKey(fixtureInputs({ ...base, config: { ...CONFIG, kv_namespaces: [{ binding: "GOOGLE_TOKEN_CACHE", id: "kv-b" }] } })), key,
    "a binding id");
  assert.equal(cacheKey(fixtureInputs({ ...base, config: { ...CONFIG, main: "/elsewhere/src/index.ts" } })), key, "another worktree");
  assert.ok(!JSON.stringify(fixtureInputs(base)).includes("TOKEN_HASH_PEPPER"), "no secret name or value is an input");
});

// --- Final review S3: wranglerCli only ever runs local shapes ----------------
import { wranglerCli } from "../launch.mjs";

test("wranglerCli spawns only a --dry-run deploy or a --local d1 call, through the injected spawn", () => {
  const calls = [];
  const stub = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return { status: 0, stdout: "ok", stderr: "" };
  };
  // Probe first: if the spawn isn't injectable, the real spawnSync refuses
  // this NUL-carrying argument itself (ERR_INVALID_ARG_VALUE), so no wrangler
  // process can start even before the guard exists, and the test stops here.
  assert.equal(wranglerCli(["d1", "execute", "DB", "--local", "--command", "probe\0"], { spawn: stub }), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.cwd, WORKER_DIR);
  for (const [k, v] of Object.entries(NO_EGRESS_ENV)) assert.equal(calls[0].opts.env[k], v, k);
  calls.length = 0;

  for (const refused of [
    ["deploy", "src/index.ts", "--env", "dev"],
    ["deploy", "--dry-run=false", "--env", "dev"],
    ["d1", "migrations", "apply", "DB", "--env", "dev"],
    ["d1", "migrations", "apply", "DB", "--remote", "--env", "dev"],
    ["d1", "execute", "DB", "--local", "--remote", "--command", "select 1"],
    ["secret", "put", "X", "--env", "dev"],
    ["deploy\0"],
    [],
  ]) {
    assert.throws(() => wranglerCli(refused, { spawn: stub }), /refus/, JSON.stringify(refused));
  }
  assert.equal(calls.length, 0, "a refused call never reaches spawn");

  // The two shapes the launcher itself runs.
  wranglerCli(["deploy", "entry.ts", "--config", "wrangler.toml", "--dry-run", "--outdir", "/x/bundle", "--env", "dev"], { spawn: stub });
  wranglerCli(["d1", "migrations", "apply", "DB", "--local", "--persist-to", "/x", "--env", "dev"], { spawn: stub });
  assert.deepEqual(calls.map((c) => c.args[0]), ["deploy", "d1"]);

  // A non-zero exit still throws with the output.
  assert.throws(() => wranglerCli(["d1", "execute", "DB", "--local"], { spawn: () => ({ status: 1, stdout: "o", stderr: "e" }) }),
    /failed \(1\)/);
});
