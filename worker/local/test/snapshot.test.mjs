// Card N1 (internal design notes, "Snapshots and instant
// reset"): the pure and filesystem parts of worker/local/snapshot.mjs. Fast:
// nothing here starts workerd. The take/restore round trip against a real
// stack is local/conformance/snapshot-conformance.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  cacheKey, castEnvFile, CAST_TOOLS, cowCopy, fixturePathFor, FIXTURES_DIR, isComplete, LAYOUT_VERSION, materializeState,
  readManifest, SNAPSHOTS_DIR, snapshotDir, snapshotInputs, writeSnapshotFiles,
} from "../snapshot.mjs";
import { WORKER_DIR } from "../launch.mjs";

const ROOT = path.join(WORKER_DIR, ".local-e2e", `snapshot-unit-${process.pid}`);
const ORIGIN = "http://127.0.0.1:20000";
const reset = () => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
};

/** A throwaway "repo": the files snapshotInputs hashes, so each can be changed. */
function fakeRepo() {
  const repo = path.join(ROOT, "repo");
  const w = path.join(repo, "worker");
  const files = {
    "bin/fixtures/local/baseline.toml": 'provider = "google"\n[[seed]]\nrun = "reset-smoke-env.py"\n',
    "bin/reset-smoke-env.py": "load(Path(__file__).parent / '_smoke_lib.py')\n",
    "bin/mint-token.py": "print('mint')\n",
    "bin/mu-smoke-login.py": "load('_smoke_identity.py')\n",
    "bin/_smoke_lib.py": "load('_d1_cmd.py')\n",
    "bin/_smoke_identity.py": "print('identity')\n",
    "bin/_d1_cmd.py": "print('d1')\n",
    "bin/_unrelated.py": "print('never loaded')\n",
    "bin/_local_clock.py": "print('time-machine hook')\n",
    "worker/migrations/0001_initial.sql": "CREATE TABLE a (x);\n",
    "worker/migrations/0002_more.sql": "CREATE TABLE b (y);\n",
    "worker/local/overrides.mjs": "export const X = 1;\n",
    "worker/local/fake-config.mjs": "export const Y = 1;\n",
    "worker/local/cast.json": '{"domain":"example.test"}\n',
    "worker/local/cli-clients.json": '{"clients":["smoke-cli"],"scopes":"scheduler:read"}\n',
    "worker/node_modules/calendar-mocks/package.json": '{"name":"calendar-mocks","version":"0.0.0"}\n',
    "worker/node_modules/calendar-mocks/src/index.ts": "export {};\n",
    "worker/package-lock.json": JSON.stringify({
      packages: { "node_modules/calendar-mocks": { version: "0.0.0", resolved: "git+ssh://x#abc", integrity: "sha512-x" } },
    }),
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), body);
  }
  return { repo, workerDir: w, fixturePath: path.join(repo, "bin/fixtures/local/baseline.toml") };
}

test("the snapshot root is the git-ignored worker/.local-e2e/snapshots, the fixtures are bin/fixtures/local", () => {
  assert.equal(SNAPSHOTS_DIR, path.join(WORKER_DIR, ".local-e2e", "snapshots"));
  assert.equal(FIXTURES_DIR, path.join(WORKER_DIR, "..", "bin", "fixtures", "local"));
  const ignore = readFileSync(path.join(WORKER_DIR, ".gitignore"), "utf8");
  assert.match(ignore, /^\.local-e2e\/?$/m, "worker/.local-e2e/ (snapshots included) is never committed");
  assert.equal(fixturePathFor("baseline"), path.join(FIXTURES_DIR, "baseline.toml"));
  for (const bad of ["../x", "a/b", "", "Baseline", "x.toml"]) assert.throws(() => fixturePathFor(bad), /fixture name/);
});

const VARS = { SCHEDULER_TZ: "Australia/Sydney", MEETING_FIND_ENABLED: "false" };
const BINDINGS = { d1_databases: [{ binding: "DB", database_id: "d1-id" }], kv_namespaces: [{ binding: "KV", id: "kv-id" }] };

test("the cache key covers migrations, fixture, calendar-mocks, the override list, the profile and the origin", () => {
  reset();
  const { repo, workerDir, fixturePath } = fakeRepo();
  const base = { fixturePath, env: "dev", origin: ORIGIN, workerDir, repoDir: repo, vars: VARS, bindings: BINDINGS };
  const inputs = snapshotInputs(base);
  assert.equal(inputs.fixture.name, "baseline");
  assert.equal(inputs.layout, LAYOUT_VERSION);
  const key = cacheKey(inputs);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(cacheKey(snapshotInputs(base)), key, "the same inputs give the same key");
  // Key order is irrelevant: the key is over canonical JSON.
  assert.equal(cacheKey(Object.fromEntries(Object.entries(inputs).reverse())), key);

  const changes = {
    "a migration's content": () => writeFileSync(path.join(workerDir, "migrations/0002_more.sql"), "CREATE TABLE b (z);\n"),
    "a new migration": () => writeFileSync(path.join(workerDir, "migrations/0003_new.sql"), "SELECT 1;\n"),
    "the fixture definition": () => writeFileSync(fixturePath, 'provider = "google"\n# changed\n[[seed]]\nrun = "reset-smoke-env.py"\n'),
    "a seed script the fixture names": () => writeFileSync(path.join(repo, "bin/reset-smoke-env.py"), "print('seed2')\n"),
    "a cast tool": () => writeFileSync(path.join(repo, "bin/mint-token.py"), "print('mint2')\n"),
    "the override list": () => writeFileSync(path.join(workerDir, "local/overrides.mjs"), "export const X = 2;\n"),
    "the fake's seed config": () => writeFileSync(path.join(workerDir, "local/fake-config.mjs"), "export const Y = 2;\n"),
    "the cast": () => writeFileSync(path.join(workerDir, "local/cast.json"), '{"domain":"example.test","x":1}\n'),
    "the CLI clients the build registers": () =>
      writeFileSync(path.join(workerDir, "local/cli-clients.json"), '{"clients":["smoke-cli"],"scopes":"scheduler:read admin"}\n'),
    "a helper a keyed script loads": () => writeFileSync(path.join(repo, "bin/_smoke_lib.py"), "load('_d1_cmd.py')\nX = 2\n"),
    "a helper a cast tool loads": () => writeFileSync(path.join(repo, "bin/_smoke_identity.py"), "print('identity2')\n"),
    "a helper a helper loads": () => writeFileSync(path.join(repo, "bin/_d1_cmd.py"), "print('d1 v2')\n"),
    "the clock hook every seed step and mint runs under": () =>
      writeFileSync(path.join(repo, "bin/_local_clock.py"), "print('time-machine hook v2')\n"),
    "the installed calendar-mocks": () => writeFileSync(path.join(workerDir, "node_modules/calendar-mocks/src/index.ts"), "export const z = 1;\n"),
    "the calendar-mocks pin": () => writeFileSync(path.join(workerDir, "package-lock.json"), JSON.stringify({
      packages: { "node_modules/calendar-mocks": { version: "0.0.0", resolved: "git+ssh://x#def", integrity: "sha512-y" } },
    })),
  };
  const seen = new Set([key]);
  for (const [what, change] of Object.entries(changes)) {
    reset();
    // fakeRepo() rebuilds at the same paths the closures above write to.
    const r = fakeRepo();
    change();
    const k = cacheKey(snapshotInputs({ ...base, fixturePath: r.fixturePath, workerDir: r.workerDir, repoDir: r.repo }));
    assert.ok(!seen.has(k), `${what} must change the key`);
    seen.add(k);
  }
  reset();
  const r = fakeRepo();
  const again = { fixturePath: r.fixturePath, workerDir: r.workerDir, repoDir: r.repo };
  assert.equal(cacheKey(snapshotInputs({ ...base, ...again })), key, "a rebuilt identical repo gives the same key");
  assert.notEqual(cacheKey(snapshotInputs({ ...base, ...again, env: "ms" })), key, "the worker profile is in the key");
  assert.notEqual(cacheKey(snapshotInputs({ ...base, ...again, origin: "http://127.0.0.1:20002" })), key,
    "the origin is in the key: OAUTH_ISSUER is stamped into D1 and the fake (callback URLs, redirect URIs)");
  assert.ok(CAST_TOOLS.includes("mint-token.py") && CAST_TOOLS.includes("mu-smoke-login.py"));
  // Only the scripts the fixture RUNS are inputs: one named in a comment isn't.
  writeFileSync(r.fixturePath, '# see bin/other-smoke.py\nprovider = "google"\n[[seed]]\nrun = "reset-smoke-env.py"\n');
  writeFileSync(path.join(r.repo, "bin/other-smoke.py"), "x\n");
  assert.deepEqual(Object.keys(snapshotInputs({ ...base, ...again }).scripts).sort(),
    ["_d1_cmd.py", "_local_clock.py", "_smoke_identity.py", "_smoke_lib.py", "mint-token.py", "mu-smoke-login.py", "reset-smoke-env.py"]);
  // A helper nothing keyed loads is not an input.
  const before = cacheKey(snapshotInputs({ ...base, ...again }));
  writeFileSync(path.join(r.repo, "bin/_unrelated.py"), "print('changed')\n");
  assert.equal(cacheKey(snapshotInputs({ ...base, ...again })), before);
});

test("the cache key covers the resolved vars and the env block's bindings, and never a secret", () => {
  reset();
  const { repo, workerDir, fixturePath } = fakeRepo();
  const base = { fixturePath, env: "dev", origin: ORIGIN, workerDir, repoDir: repo, vars: VARS, bindings: BINDINGS };
  const key = cacheKey(snapshotInputs(base));
  assert.notEqual(cacheKey(snapshotInputs({ ...base, vars: { ...VARS, MEETING_FIND_ENABLED: "true" } })), key,
    "a flag (--flag, or a suite run's flags) changes what sign-in and the seed steps store");
  assert.notEqual(cacheKey(snapshotInputs({ ...base, vars: { ...VARS, NEW_VAR: "x" } })), key);
  assert.notEqual(cacheKey(snapshotInputs({ ...base, bindings: { ...BINDINGS, d1_databases: [{ binding: "DB", database_id: "other" }] } })), key,
    "a binding id names where Miniflare keeps the state");
  assert.equal(cacheKey(snapshotInputs({ ...base, vars: Object.fromEntries(Object.entries(VARS).reverse()) })), key);
  for (const missing of ["vars", "bindings"]) {
    assert.throws(() => snapshotInputs({ ...base, [missing]: undefined }), new RegExp(missing));
  }
});

test("seed steps are read from the fixture's TOML, however it spells them", () => {
  reset();
  const { repo, workerDir, fixturePath } = fakeRepo();
  const base = { fixturePath, env: "dev", origin: ORIGIN, workerDir, repoDir: repo, vars: VARS, bindings: BINDINGS };
  writeFileSync(path.join(repo, "bin/other-smoke.py"), "x\n");
  const scripts = () => Object.keys(snapshotInputs(base).scripts).filter((s) => !s.startsWith("_")).sort();
  for (const text of [
    "[[seed]]\nrun = 'other-smoke.py'\n",
    'seed = [{ run = "other-smoke.py", args = [] }]\n',
    "[[seed]]\n  run   =   \"other-smoke.py\"  # trailing comment\n",
    '[[seed]]\nrun = """other-smoke.py"""\n',
  ]) {
    writeFileSync(fixturePath, text);
    assert.deepEqual(scripts(), ["mint-token.py", "mu-smoke-login.py", "other-smoke.py"], text);
  }
  writeFileSync(fixturePath, "[[seed]]\nrun = 'reset-smoke-env.py'\n[[seed]]\nrun = 'missing-smoke.py'\n");
  assert.throws(() => snapshotInputs(base), /missing-smoke\.py/);
  writeFileSync(fixturePath, "[[seed]]\nrun = '../evil.py'\n");
  assert.throws(() => snapshotInputs(base), /evil/);
  writeFileSync(fixturePath, "[[seed\nrun = \n");
  assert.throws(() => snapshotInputs(base), /baseline/);
});

test("snapshotInputs refuses a fixture outside bin/fixtures/local or a script it names that doesn't exist", () => {
  reset();
  const { repo, workerDir, fixturePath } = fakeRepo();
  const outside = path.join(repo, "evil.toml");
  writeFileSync(outside, "x = 1\n");
  assert.throws(() => snapshotInputs({ fixturePath: outside, env: "dev", origin: ORIGIN, workerDir, repoDir: repo, vars: VARS, bindings: BINDINGS }), /bin\/fixtures\/local/);
  writeFileSync(fixturePath, '[[seed]]\nrun = "missing-smoke.py"\n');
  assert.throws(() => snapshotInputs({ fixturePath, env: "dev", origin: ORIGIN, workerDir, repoDir: repo, vars: VARS, bindings: BINDINGS }), /missing-smoke\.py/);
});

test("snapshotDir names the fixture, profile, port and key, under the snapshot root", () => {
  const key = "a".repeat(64);
  assert.equal(
    snapshotDir({ root: "/r", fixture: "baseline", env: "dev", origin: ORIGIN, key }),
    path.join("/r", `baseline-dev-20000-${"a".repeat(16)}`),
  );
  assert.throws(() => snapshotDir({ root: "/r", fixture: "../x", env: "dev", origin: ORIGIN, key }), /fixture name/);
});

test("writeSnapshotFiles writes the parts atomically; readManifest/isComplete accept only a whole snapshot", () => {
  reset();
  const state = path.join(ROOT, "state");
  mkdirSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject"), { recursive: true });
  writeFileSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite"), "D1");
  mkdirSync(path.join(state, "v3/do/x-ResolveCoordinator"), { recursive: true });
  writeFileSync(path.join(state, "v3/do/x-ResolveCoordinator/metadata.sqlite"), "DO");
  mkdirSync(path.join(state, "v3/kv/ns"), { recursive: true });
  writeFileSync(path.join(state, "v3/kv/ns/blob"), "KV");
  mkdirSync(path.join(state, "v3/cache/miniflare-CacheObject"), { recursive: true });
  writeFileSync(path.join(state, "v3/cache/miniflare-CacheObject/c"), "CACHE");
  const dir = path.join(ROOT, "snapshots", "baseline-dev-20000-aaaa");
  const fake = { format: "calendar-mocks/snapshot", version: 1, takenAt: "2026-11-09T23:00:16.104Z", clock: { nowMs: 1794265216104, offsetMs: -5 }, store: {} };
  const manifest = writeSnapshotFiles({
    dir, stateDir: state, fake, castEnv: "export SCHEDULER_BEARER=tok\n",
    meta: { fixture: "baseline", env: "dev", origin: ORIGIN, seed: "the-seed", key: "k".repeat(64), inputs: { a: 1 } },
  });
  assert.equal(manifest.instant, "2026-11-09T23:00:16.104Z");
  assert.equal(manifest.instant_ms, 1794265216104);
  assert.equal(readFileSync(path.join(dir, "d1/miniflare-D1DatabaseObject/db.sqlite"), "utf8"), "D1");
  assert.equal(readFileSync(path.join(dir, "state/do/x-ResolveCoordinator/metadata.sqlite"), "utf8"), "DO");
  assert.equal(readFileSync(path.join(dir, "state/kv/ns/blob"), "utf8"), "KV");
  assert.equal(existsSync(path.join(dir, "state/cache")), false, "the public read cache is never snapshotted");
  assert.equal(existsSync(path.join(dir, "state/d1")), false, "D1 lives in d1/ only");
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "fake.json"), "utf8")), fake);
  assert.equal(readFileSync(castEnvFile(dir), "utf8"), "export SCHEDULER_BEARER=tok\n");
  assert.equal(statSync(castEnvFile(dir)).mode & 0o777, 0o600, "cast.env is the user's only");
  assert.equal(statSync(path.join(dir, "manifest.json")).mode & 0o777, 0o600, "the manifest holds the seed");
  const m = readManifest(dir);
  assert.equal(m.seed, "the-seed");
  assert.equal(m.complete, true);
  assert.ok(isComplete(dir, { key: "k".repeat(64) }));
  assert.equal(isComplete(dir, { key: "z".repeat(64) }), false, "a manifest for another key isn't this snapshot");
  // The raw seed is in the manifest only: never in fake.json or cast.env.
  for (const f of ["fake.json", "cast.env"]) assert.ok(!readFileSync(path.join(dir, f), "utf8").includes("the-seed"), f);
  // A second write for the same dir refuses: a snapshot is immutable.
  assert.throws(() => writeSnapshotFiles({ dir, stateDir: state, fake, castEnv: "", meta: m }), /exists/);
  // No temp dir is left behind.
  assert.deepEqual(readdirNames(path.dirname(dir)), [path.basename(dir)]);
  // A half-written snapshot (no manifest) is not complete.
  const half = path.join(ROOT, "snapshots", "half");
  mkdirSync(path.join(half, "d1"), { recursive: true });
  assert.equal(isComplete(half, { key: "k".repeat(64) }), false);
  assert.throws(() => readManifest(half), /manifest/);
});

test("materializeState replaces a state dir's v3 with the snapshot's, copy-on-write where possible", () => {
  reset();
  const snap = path.join(ROOT, "snap");
  mkdirSync(path.join(snap, "d1/miniflare-D1DatabaseObject"), { recursive: true });
  writeFileSync(path.join(snap, "d1/miniflare-D1DatabaseObject/db.sqlite"), "SNAP-D1");
  mkdirSync(path.join(snap, "state/kv"), { recursive: true });
  writeFileSync(path.join(snap, "state/kv/blob"), "SNAP-KV");
  const state = path.join(ROOT, "state");
  mkdirSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject"), { recursive: true });
  writeFileSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite"), "DIRTY");
  writeFileSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite-wal"), "DIRTY-WAL");
  mkdirSync(path.join(state, "bundle"), { recursive: true });
  writeFileSync(path.join(state, "bundle/entry.js"), "BUNDLE");
  materializeState(snap, state);
  assert.equal(readFileSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite"), "utf8"), "SNAP-D1");
  assert.equal(existsSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite-wal")), false, "no stale WAL survives");
  assert.equal(readFileSync(path.join(state, "v3/kv/blob"), "utf8"), "SNAP-KV");
  assert.equal(readFileSync(path.join(state, "bundle/entry.js"), "utf8"), "BUNDLE", "only v3/ is swapped");
  // The snapshot itself is untouched by writes to the copy.
  writeFileSync(path.join(state, "v3/kv/blob"), "CHANGED");
  assert.equal(readFileSync(path.join(snap, "state/kv/blob"), "utf8"), "SNAP-KV");
});

test("cowCopy copies a tree and refuses to overwrite", () => {
  reset();
  mkdirSync(path.join(ROOT, "a/b"), { recursive: true });
  writeFileSync(path.join(ROOT, "a/b/f"), "x");
  cowCopy(path.join(ROOT, "a"), path.join(ROOT, "c"));
  assert.equal(readFileSync(path.join(ROOT, "c/b/f"), "utf8"), "x");
  assert.throws(() => cowCopy(path.join(ROOT, "a"), path.join(ROOT, "c")), /exists/);
  rmSync(ROOT, { recursive: true, force: true });
});

function readdirNames(dir) {
  return readdirSync(dir).sort();
}

// --- The launcher's snapshot routes on the fake port ------------------------
import { snapshotControlTarget } from "../snapshot.mjs";

const CONTROL = { allowControl: true, caller: "tester" };
function control(overrides = {}) {
  const calls = [];
  const inner = { handle: async (req) => new Response(`inner ${new URL(req.url).pathname}`) };
  const target = snapshotControlTarget(inner, {
    fakePort: 20001,
    take: async (body) => (calls.push(["take", body]), { dir: "/d", restore_ms: 1 }),
    restore: async () => (calls.push(["restore"]), { restore_ms: 2 }),
    settle: async () => (calls.push(["settle"]), { settle_ms: 3 }),
    ...overrides,
  });
  return { target, calls };
}
const post = (p, body, headers = { "content-type": "application/json" }, host = "127.0.0.1:20001") =>
  new Request(`http://${host}${p}`, { method: "POST", headers, body });

test("the fake port's snapshot routes take and restore, loopback and JSON only, and pass everything else through", async () => {
  const { target, calls } = control();
  const took = await target.handle(post("/__fake/local-e2e/snapshot", JSON.stringify({ cast_env: "export X=1\n" })), CONTROL);
  assert.equal(took.status, 200);
  assert.deepEqual(await took.json(), { dir: "/d", restore_ms: 1 });
  const restored = await target.handle(post("/__fake/local-e2e/restore", "{}"), CONTROL);
  assert.equal(restored.status, 200);
  assert.deepEqual(calls, [["take", { cast_env: "export X=1\n" }], ["restore"]]);
  // Anything else is the fake's.
  assert.equal(await (await target.handle(new Request("http://127.0.0.1:20001/__fake/clock"), CONTROL)).text(), "inner /__fake/clock");
  assert.equal(await (await target.handle(post("/__fake/local-e2e/snapshot", "{}"), { allowControl: false })).text(),
    "inner /__fake/local-e2e/snapshot", "a data-plane call never reaches the launcher");
  // Refusals: not JSON, a rebinding Host, another port, not POST.
  assert.equal((await target.handle(post("/__fake/local-e2e/restore", "{}", { "content-type": "text/plain" }), CONTROL)).status, 415);
  assert.equal((await target.handle(post("/__fake/local-e2e/restore", "{}", undefined, "evil.example:20001"), CONTROL)).status, 403);
  assert.equal((await target.handle(post("/__fake/local-e2e/restore", "{}", undefined, "127.0.0.1:9999"), CONTROL)).status, 403);
  assert.equal((await target.handle(new Request("http://127.0.0.1:20001/__fake/local-e2e/restore"), CONTROL)).status, 405);
  assert.equal((await target.handle(post("/__fake/local-e2e/snapshot", "{nope"), CONTROL)).status, 400);
  assert.equal(calls.length, 2);
});

test("the snapshot routes answer a refusal's status: 409 for an immutable snapshot, 500 otherwise", async () => {
  const conflict = Object.assign(new Error("exists"), { status: 409, code: "snapshot_exists" });
  const { target } = control({ take: async () => { throw conflict; }, restore: async () => { throw new Error("boom"); } });
  const t = await target.handle(post("/__fake/local-e2e/snapshot", "{}"), CONTROL);
  assert.equal(t.status, 409);
  assert.equal((await t.json()).error, "snapshot_exists");
  const r = await target.handle(post("/__fake/local-e2e/restore", "{}"), CONTROL);
  assert.equal(r.status, 500);
  assert.match((await r.json()).message, /boom/);
});

import { staleSiblings } from "../snapshot.mjs";

test("staleSiblings names older snapshots (and crashed temp dirs) of the same fixture, profile and port only", () => {
  reset();
  const root = path.join(ROOT, "snapshots");
  const mine = path.join(root, `baseline-dev-20000-${"a".repeat(16)}`);
  const names = [
    `baseline-dev-20000-${"a".repeat(16)}`,
    `baseline-dev-20000-${"b".repeat(16)}`,
    `baseline-dev-20000-${"c".repeat(16)}.tmp-123-456`,
    `baseline-dev-20002-${"b".repeat(16)}`,
    `baseline-ms-dev-20000-${"b".repeat(16)}`,
    `empty-dev-20000-${"b".repeat(16)}`,
  ];
  for (const n of names) mkdirSync(path.join(root, n), { recursive: true });
  assert.deepEqual(staleSiblings(mine).map((p) => path.basename(p)).sort(), [
    `baseline-dev-20000-${"b".repeat(16)}`,
    `baseline-dev-20000-${"c".repeat(16)}.tmp-123-456`,
  ]);
  rmSync(ROOT, { recursive: true, force: true });
});

test("the snapshot routes run one at a time: a restore never overlaps a take", async () => {
  const events = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const { target } = control({
    take: async () => {
      events.push("take:start");
      await gate;
      events.push("take:end");
      return {};
    },
    restore: async () => {
      events.push("restore");
      return {};
    },
  });
  const t = target.handle(post("/__fake/local-e2e/snapshot", "{}"), CONTROL);
  const r = target.handle(post("/__fake/local-e2e/restore", "{}"), CONTROL);
  await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(events, ["take:start"]);
  release();
  await Promise.all([t, r]);
  assert.deepEqual(events, ["take:start", "take:end", "restore"]);
});

// --- Settle, restore order and the take's answer (review fixes) ---------------
import { restoreSnapshot, settle, settleStack, takeAndRestore } from "../snapshot.mjs";

const SNAP_INSTANT = "2026-11-10T00:00:30.000Z";

/** A stack handle as snapshot.mjs sees one, recording every call. */
function fakeStack({ pending = [[]], importStatus = 200, stateDir = path.join(ROOT, "state"), dir, flags: runtime } = {}) {
  const calls = [];
  let seed = "old-seed";
  const launch = { KEEP: "k" };
  let inForce = runtime ?? { ...launch };
  const queue = [...pending];
  const stack = {
    env: "dev",
    origin: ORIGIN,
    stateDir,
    fixture: { name: "baseline", key: "k".repeat(64), inputs: { a: 1 }, dir: dir ?? path.join(ROOT, "snapshots", "baseline-dev-20000-kkkk") },
    get seed() {
      return seed;
    },
    upstream: {
      async handle(req) {
        const u = new URL(req.url);
        calls.push(["fake", req.method, u.pathname]);
        if (req.method === "PUT") return new Response("refused", { status: importStatus });
        return Response.json({
          format: "calendar-mocks/snapshot", version: 1, takenAt: SNAP_INSTANT, clock: { nowMs: 0, offsetMs: 0 },
          store: { slots: { "webhooks.state": { pending: [] } } },
        });
      },
    },
    launchFlags: () => ({ ...launch }),
    flags: () => ({ ...inForce }),
    resetFlags: async () => {
      calls.push(["resetFlags"]);
      inForce = { ...launch };
      return { ...inForce };
    },
    stopWorker: async () => calls.push(["stopWorker"]),
    startWorker: async () => calls.push(["startWorker"]),
    setSeed: (s) => {
      calls.push(["setSeed", s]);
      seed = s;
    },
    alarms: async () => {
      calls.push(["alarms"]);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return Array.isArray(next) ? { armed: next, running: [] } : next;
    },
    clock: {
      jump: async (b) => calls.push(["clock.jump", b]),
      jumpStopped: async (b) => calls.push(["clock.jumpStopped", b]),
    },
  };
  return { stack, calls };
}

function stoppedState() {
  const state = path.join(ROOT, "state");
  mkdirSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject"), { recursive: true });
  writeFileSync(path.join(state, "v3/d1/miniflare-D1DatabaseObject/db.sqlite"), "D1");
  return state;
}

test("settle jumps the clock while a DO alarm is pending, until none is", async () => {
  const { stack, calls } = fakeStack({ pending: [["do-1"], ["do-1"], []] });
  await settle(stack, { quietMs: 20, timeoutMs: 5000 });
  assert.equal(calls.filter((c) => c[0] === "clock.jump").length, 2,
    "the coordinator re-arms itself when a change lands during its resolve: one jump is not enough");
  assert.deepEqual(calls.filter((c) => c[0] === "alarms").length, 3);
  assert.equal(calls.at(-1)[0], "alarms", "settled means: no alarm pending at the end");
});

test("settle with no alarm pending doesn't move the clock", async () => {
  const { stack, calls } = fakeStack({ pending: [[]] });
  await settle(stack, { quietMs: 20, timeoutMs: 5000 });
  assert.deepEqual(calls.filter((c) => c[0] === "clock.jump"), []);
});

test("settle refuses a stack whose alarms never clear: a snapshot must hold no pending alarm", async () => {
  const { stack } = fakeStack({ pending: [["do-1"]] });
  await assert.rejects(settle(stack, { quietMs: 10, timeoutMs: 300 }), /armed: do-1; running: none/);
});

test("settle waits in real time, never jumping the clock, while only a handler is still running", async () => {
  const { stack, calls } = fakeStack({ pending: [{ armed: [], running: ["do-slow"] }, { armed: [], running: ["do-slow"] }, { armed: [], running: [] }] });
  await settle(stack, { quietMs: 20, timeoutMs: 5000 });
  assert.deepEqual(calls.filter((c) => c[0] === "clock.jump"), [], "a jump can't hurry a running handler; it only moves the clock");
  assert.equal(calls.filter((c) => c[0] === "alarms").length, 3);
});

test("settle names armed and running alarms apart when it gives up", async () => {
  const { stack } = fakeStack({ pending: [{ armed: [], running: ["do-slow"] }] });
  await assert.rejects(settle(stack, { quietMs: 10, timeoutMs: 300 }), /armed: none; running: do-slow/);
});

test("a restore sets the snapshot's clock and seed BEFORE the worker starts, and never jumps a running worker", async () => {
  reset();
  const dir = path.join(ROOT, "snapshots", "baseline-dev-20000-kkkk");
  writeSnapshotFiles({
    dir, stateDir: stoppedState(), fake: { takenAt: SNAP_INSTANT, store: {} }, castEnv: "",
    meta: { fixture: "baseline", env: "dev", origin: ORIGIN, seed: "snap-seed", key: "k".repeat(64), inputs: {} },
  });
  const { stack, calls } = fakeStack({ dir });
  await restoreSnapshot(stack);
  const order = calls.map((c) => c[0] === "fake" ? `fake ${c[1]}` : c[0]);
  assert.deepEqual(order, ["stopWorker", "resetFlags", "fake PUT", "setSeed", "clock.jumpStopped", "startWorker"]);
  assert.deepEqual(calls.find((c) => c[0] === "clock.jumpStopped")[1], { instant: Date.parse(SNAP_INSTANT) });
  assert.equal(stack.seed, "snap-seed");
});

test("a restore whose fake import fails still starts the worker again, and says why", async () => {
  reset();
  const dir = path.join(ROOT, "snapshots", "baseline-dev-20000-kkkk");
  writeSnapshotFiles({
    dir, stateDir: stoppedState(), fake: { takenAt: SNAP_INSTANT, store: {} }, castEnv: "",
    meta: { fixture: "baseline", env: "dev", origin: ORIGIN, seed: "snap-seed", key: "k".repeat(64), inputs: {} },
  });
  const { stack, calls } = fakeStack({ dir, importStatus: 500 });
  await assert.rejects(restoreSnapshot(stack), /refused/);
  assert.equal(calls.at(-1)[0], "startWorker", "a failed restore never leaves the worker stopped");
  assert.equal(calls.filter((c) => c[0] === "startWorker").length, 1);
});

test("the take answers without the seed: the raw seed lives in manifest.json (0600) only", async () => {
  reset();
  const { stack } = fakeStack({ stateDir: stoppedState() });
  const answer = await takeAndRestore(stack, { cast_env: "" });
  assert.equal(answer.dir, stack.fixture.dir);
  assert.equal(typeof answer.restore_ms, "number");
  assert.ok(!JSON.stringify(answer).includes("old-seed"), JSON.stringify(answer));
  assert.equal(readManifest(stack.fixture.dir).seed, "old-seed");
});

test("the snapshot routes never answer a seed, whatever the work returned", async () => {
  const { target } = control({
    take: async () => ({ dir: "/d", manifest: { seed: "S3CR3T-SEED", key: "k" }, nested: [{ seed: "S3CR3T-SEED" }] }),
    restore: async () => ({ seed: "S3CR3T-SEED", restore_ms: 1 }),
  });
  for (const p of ["/__fake/local-e2e/snapshot", "/__fake/local-e2e/restore"]) {
    const res = await target.handle(post(p, "{}"), CONTROL);
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes("S3CR3T-SEED"), p);
  }
});

import { bootRestoreFake } from "../snapshot.mjs";

test("a boot restore puts the fake's store and clock in place before the worker exists", async () => {
  reset();
  const dir = path.join(ROOT, "snapshots", "baseline-dev-20000-kkkk");
  writeSnapshotFiles({
    dir, stateDir: stoppedState(), fake: { takenAt: SNAP_INSTANT, store: {} }, castEnv: "",
    meta: { fixture: "baseline", env: "dev", origin: ORIGIN, seed: "snap-seed", key: "k".repeat(64), inputs: {} },
  });
  const { stack, calls } = fakeStack({ dir });
  await bootRestoreFake({ upstream: stack.upstream, clock: stack.clock, dir });
  assert.deepEqual(calls.map((c) => (c[0] === "fake" ? `fake ${c[1]}` : c[0])), ["fake PUT", "clock.jumpStopped"]);
  assert.deepEqual(calls[1][1], { instant: Date.parse(SNAP_INSTANT) });
});

test("the settle route waits for the stack to go idle (no delivery, no alarm armed or running), loopback and JSON only", async () => {
  const { target, calls } = control();
  const res = await target.handle(post("/__fake/local-e2e/settle", "{}"), CONTROL);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { settle_ms: 3 });
  assert.deepEqual(calls, [["settle"]]);
  assert.equal((await target.handle(post("/__fake/local-e2e/settle", "{}", { "content-type": "text/plain" }), CONTROL)).status, 415);
  assert.equal((await target.handle(post("/__fake/local-e2e/settle", "{}", undefined, "evil.example:20001"), CONTROL)).status, 403);
  const failing = control({ settle: async () => { throw new Error("a Durable Object alarm is still pending"); } });
  const r = await failing.target.handle(post("/__fake/local-e2e/settle", "{}"), CONTROL);
  assert.equal(r.status, 500);
  assert.match((await r.json()).message, /alarm/);
});

test("settleStack settles a running stack and says how long it took", async () => {
  const { stack, calls } = fakeStack({ pending: [["do-1"], []] });
  const r = await settleStack(stack, { quietMs: 20, timeoutMs: 5000 });
  assert.equal(typeof r.settle_ms, "number");
  assert.equal(calls.filter((c) => c[0] === "clock.jump").length, 1);
});

import { takeSnapshot } from "../snapshot.mjs";

test("a take refuses while runtime vars differ from the launch flags: the snapshot would be cached under the launch key", async () => {
  reset();
  const { stack, calls } = fakeStack({ stateDir: stoppedState(), flags: { KEEP: "k", RETENTION_DAYS: "20" } });
  await assert.rejects(takeSnapshot(stack), (e) => e.status === 409 && e.code === "flags_changed" && /RETENTION_DAYS/.test(e.message));
  assert.deepEqual(calls, [], "refused before settling or stopping anything");
  assert.equal(existsSync(stack.fixture.dir), false);
});

test("an in-place restore puts the launch flags back in force while the worker is stopped", async () => {
  reset();
  const dir = path.join(ROOT, "snapshots", "baseline-dev-20000-kkkk");
  writeSnapshotFiles({
    dir, stateDir: stoppedState(), fake: { takenAt: SNAP_INSTANT, store: {} }, castEnv: "",
    meta: { fixture: "baseline", env: "dev", origin: ORIGIN, seed: "snap-seed", key: "k".repeat(64), inputs: {} },
  });
  const { stack, calls } = fakeStack({ dir, flags: { KEEP: "k", MEMBERSHIP_ALLOWLIST: "a@example.test" } });
  await restoreSnapshot(stack);
  assert.deepEqual(stack.flags(), stack.launchFlags());
  const names = calls.map((c) => c[0]);
  assert.ok(names.indexOf("resetFlags") > names.indexOf("stopWorker") && names.indexOf("resetFlags") < names.indexOf("startWorker"));
});
