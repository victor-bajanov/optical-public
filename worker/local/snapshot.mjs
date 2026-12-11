// Fixture snapshots for the local e2e stack (card N1; plan
// internal design notes, decision L15 and "Snapshots and
// instant reset").
//
// A snapshot is a directory under the git-ignored worker/.local-e2e/snapshots/:
//
//   d1/            the D1 sqlite (Miniflare's v3/d1)
//   state/         Durable Object, KV, R2 state (the rest of v3/, minus the
//                  public read cache, which a restored stack starts cold)
//   fake.json      the fake's whole store (calendar-mocks GET /__fake/snapshot)
//   cast.env       the cast's tokens as `export` lines (fixtures minted at
//                  build time); mode 0600
//   manifest.json  fixture, profile, origin, the virtual instant it was taken
//                  at, the per-snapshot seed, the cache key and its inputs;
//                  mode 0600 (the seed derives every secret)
//
// The seed (and so every secret the worker and the fake share) is per
// snapshot: a restore restarts the worker on the snapshot's seed, so the
// bearer hashes and ciphertexts in d1/ stay valid. The raw seed is only ever
// in manifest.json; the fake sees fakeIdSeed(seed) (fake-config.mjs). The
// tokens and keys are worthless off the machine: valid only against a
// loopback worker started from this snapshot.
//
// The cache key (cacheKey(snapshotInputs())) covers the migration set, the
// fixture definition (its TOML parsed) and every bin/ script its seed steps
// run, the cast tools, every bin/ helper those load (_smoke_lib.py, ...), the
// installed calendar-mocks and its pin, the override list (overrides.mjs,
// fake-config.mjs, cast.json, cli-clients.json), the runtime pins, the worker
// profile (env block), its RESOLVED vars (--flag included), its binding ids
// and the worker's origin. The origin is in it because OAUTH_ISSUER is
// written into both D1 (calendar_sync.channel_callback_url) and the fake
// (redirect URIs, webhook addresses): a snapshot serves one port. worker/src
// is not (see snapshotInputs).
//
// Take (takeSnapshot): settle (deliveries drained, the logs quiet, and no DO
// alarm pending: a 30 s clock jump fires one, again until none is left), stop
// the worker, export the fake, copy the state, write the files, start the
// worker again. Restore (restoreSnapshot, on a running stack): stop the
// worker, swap v3/ for a copy-on-write copy of the snapshot, PUT the fake
// snapshot, move to the snapshot's seed and instant, then start the worker
// (always, even when a step failed), so it boots on the snapshot's clock. The
// launcher restores at boot the same way (launch.mjs, --fixture). The routes
// never answer the seed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MINIFLARE_VERSION, WRANGLER_VERSION } from "./versions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(HERE, "..");
const REPO_DIR = path.resolve(WORKER_DIR, "..");

/** The snapshot cache: inside worker/.local-e2e/, which is git-ignored. */
export const SNAPSHOTS_DIR = path.join(WORKER_DIR, ".local-e2e", "snapshots");
/** The committed fixture definitions. */
export const FIXTURES_DIR = path.join(REPO_DIR, "bin", "fixtures", "local");
/** Bumped when this file's on-disk layout changes; part of the key. */
export const LAYOUT_VERSION = 1;
/** The scripts that mint a cast at build time: always in the key. */
export const CAST_TOOLS = Object.freeze(["mint-token.py", "mu-smoke-login.py"]);
/** The time-machine site hook every mint and seed step runs under (the
 *  orchestrator puts it on PYTHONPATH; no keyed script names it): always in
 *  the key. */
export const CLOCK_HOOK = Object.freeze(["_local_clock.py"]);
/** The worker/local files whose content a build writes into the snapshot
 *  (the override list, the fake's seed, the cast, the CLI clients the build
 *  registers): hashed into the key. */
export const KEYED_LOCAL_FILES = Object.freeze(["overrides.mjs", "fake-config.mjs", "cast.json", "cli-clients.json"]);
/** v3/ subdirectories a snapshot leaves out (Miniflare's Cache API store). */
const SKIPPED_STATE = new Set(["cache"]);

const FIXTURE_NAME = /^[a-z][a-z0-9-]*$/;
/** A seed step's script: a bin/ file name, no path. */
const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]*\.py$/;
/** A bin/ helper module a keyed script loads (`_smoke_lib.py`): any mention
 *  of one in a keyed script makes it an input too, transitively. A mention in
 *  a comment over-includes, which only costs a rebuild. */
const HELPER_MENTION = /\b(_[a-z][a-z0-9_]*\.py)\b/g;

/** Parses a TOML file (wrangler's own parser; the launcher pins wrangler). */
function readToml(file) {
  const require = createRequire(path.join(WORKER_DIR, "package.json"));
  return require("wrangler").experimental_readRawConfig({ config: file }).rawConfig;
}

function assertFixtureName(name) {
  if (typeof name !== "string" || !FIXTURE_NAME.test(name)) {
    throw new Error(`refusing fixture name ${JSON.stringify(name)}: lower-case letters, digits and dashes`);
  }
}

/** bin/fixtures/local/<name>.toml. */
export function fixturePathFor(name, fixturesDir = FIXTURES_DIR) {
  assertFixtureName(name);
  return path.join(fixturesDir, `${name}.toml`);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** sha256 over a directory's files: sorted relative paths and contents. */
function treeHash(dir, filter = () => true) {
  const h = createHash("sha256");
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      const full = path.join(dir, r);
      if (statSync(full).isDirectory()) walk(r);
      else if (filter(r)) {
        h.update(`${r}\0`);
        h.update(readFileSync(full));
        h.update("\0");
      }
    }
  };
  walk("");
  return h.digest("hex");
}

/** JSON with sorted keys at every level. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The seed steps' scripts, from the fixture's parsed TOML. */
function seedScripts(name, file) {
  let raw;
  try {
    raw = readToml(file);
  } catch (err) {
    throw new Error(`fixture ${name} is not valid TOML: ${err.message}`);
  }
  const steps = raw?.seed ?? [];
  if (!Array.isArray(steps)) throw new Error(`fixture ${name}: seed must be an array of tables`);
  return steps.map((step) => {
    const run = step?.run;
    if (typeof run !== "string" || !SCRIPT_NAME.test(run)) {
      throw new Error(`fixture ${name}: seed run ${JSON.stringify(run)} is not a bin/ script name`);
    }
    return run;
  });
}

/** `roots` plus every bin/ helper they load, transitively: name -> sha256. */
function scriptClosure(name, binDir, roots) {
  const out = {};
  const todo = [...roots];
  while (todo.length > 0) {
    const s = todo.pop();
    if (s in out) continue;
    const p = path.join(binDir, s);
    if (!existsSync(p)) throw new Error(`fixture ${name} names ${s}, which is not in bin/`);
    const body = readFileSync(p);
    out[s] = sha256(body);
    for (const m of body.toString("utf8").matchAll(HELPER_MENTION)) {
      if (!(m[1] in out) && existsSync(path.join(binDir, m[1]))) todo.push(m[1]);
    }
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
}

/**
 * Everything a snapshot is built from. `fixturePath` must be a toml under
 * `<repoDir>/bin/fixtures/local/`; every seed step's `run` (the parsed TOML)
 * must exist in `<repoDir>/bin/` and is hashed (the seed steps are part of the
 * fixture), as are the cast tools and every bin/ helper they load
 * (`_smoke_lib.py`, `_smoke_identity.py`, ... transitively). `vars` are the
 * RESOLVED vars the worker runs on (the env block, the override list and any
 * --flag: scope and feature flags change what sign-in and the seed steps
 * store); `bindings` the env block's binding ids and compatibility settings
 * (bindingInputs in launch.mjs). Never a secret: those derive from the seed.
 *
 * worker/src is deliberately NOT an input. The snapshot is data: the D1
 * schema (the migration set, which is keyed) and rows the seed steps wrote
 * through the real API. Keying the worker's code would rebuild every snapshot
 * on every source change, which is the cost the cache exists to avoid, and a
 * code change that needs different stored data comes with a migration.
 */
export function snapshotInputs({ fixturePath, env, origin, vars, bindings, workerDir = WORKER_DIR, repoDir = REPO_DIR }) {
  if (vars === null || typeof vars !== "object") throw new Error("snapshotInputs needs the resolved vars");
  if (bindings === null || typeof bindings !== "object") throw new Error("snapshotInputs needs the env block's bindings");
  const fixturesDir = path.join(repoDir, "bin", "fixtures", "local");
  const rel = path.relative(fixturesDir, fixturePath);
  if (rel.startsWith("..") || path.isAbsolute(rel) || path.dirname(rel) !== "." || !rel.endsWith(".toml")) {
    throw new Error(`refusing fixture ${fixturePath}: fixtures are bin/fixtures/local/<name>.toml`);
  }
  const name = rel.slice(0, -".toml".length);
  assertFixtureName(name);
  const text = readFileSync(fixturePath, "utf8");
  const scripts = scriptClosure(name, path.join(repoDir, "bin"), [...CAST_TOOLS, ...CLOCK_HOOK, ...seedScripts(name, fixturePath)]);
  const lock = JSON.parse(readFileSync(path.join(workerDir, "package-lock.json"), "utf8"));
  const pin = lock.packages?.["node_modules/calendar-mocks"] ?? {};
  const cm = path.join(workerDir, "node_modules", "calendar-mocks");
  return {
    layout: LAYOUT_VERSION,
    fixture: { name, sha256: sha256(text) },
    scripts,
    env,
    origin,
    vars: sha256(canonical(vars)),
    bindings: sha256(canonical(bindings)),
    migrations: treeHash(path.join(workerDir, "migrations"), (r) => r.endsWith(".sql")),
    calendar_mocks: {
      resolved: pin.resolved ?? null,
      integrity: pin.integrity ?? null,
      installed: treeHash(cm, (r) => r === "package.json" || r.startsWith(`src${path.sep}`)),
    },
    overrides: Object.fromEntries(KEYED_LOCAL_FILES.map((f) => [f, sha256(readFileSync(path.join(workerDir, "local", f)))])),
    runtime: { wrangler: WRANGLER_VERSION, miniflare: MINIFLARE_VERSION },
  };
}

/** The cache key: sha256 of the inputs as canonical JSON. */
export function cacheKey(inputs) {
  return sha256(canonical(inputs));
}

/** `<root>/<fixture>-<env>-<port>-<key[:16]>`. */
export function snapshotDir({ root = SNAPSHOTS_DIR, fixture, env, origin, key }) {
  assertFixtureName(fixture);
  const port = new URL(origin).port;
  return path.join(root, `${fixture}-${env}-${port}-${key.slice(0, 16)}`);
}

export const castEnvFile = (dir) => path.join(dir, "cast.env");
const manifestFile = (dir) => path.join(dir, "manifest.json");

/** The manifest of a whole snapshot; throws for anything else. */
export function readManifest(dir) {
  let m;
  try {
    m = JSON.parse(readFileSync(manifestFile(dir), "utf8"));
  } catch (err) {
    throw new Error(`no readable manifest in snapshot ${dir}: ${err.message}`);
  }
  for (const k of ["fixture", "env", "origin", "seed", "key", "instant", "instant_ms"]) {
    if (m?.[k] === undefined || m[k] === null || m[k] === "") throw new Error(`snapshot manifest ${dir} has no ${k}`);
  }
  if (m.complete !== true || m.layout !== LAYOUT_VERSION) throw new Error(`snapshot ${dir} is incomplete or of another layout`);
  return m;
}

/** True when `dir` holds a whole snapshot made for `key`. */
export function isComplete(dir, { key }) {
  try {
    const m = readManifest(dir);
    return m.key === key && existsSync(path.join(dir, "d1")) && existsSync(path.join(dir, "fake.json"));
  } catch {
    return false;
  }
}

/** Copies a tree, copy-on-write where the filesystem allows (APFS clone,
 *  Linux reflink), else a plain copy. Refuses an existing destination. */
export function cowCopy(src, dst) {
  if (existsSync(dst)) throw new Error(`refusing to copy over ${dst}: it exists`);
  mkdirSync(path.dirname(dst), { recursive: true });
  const args =
    process.platform === "darwin" ? ["-Rc", src, dst] : process.platform === "linux" ? ["-R", "--reflink=auto", src, dst] : null;
  if (args && spawnSync("cp", args, { stdio: "ignore" }).status === 0) return;
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true });
}

/**
 * Writes a snapshot of a STOPPED worker's `stateDir` into `dir`, atomically
 * (a temp dir renamed into place). `fake` is the fake's export; its takenAt
 * is the snapshot's virtual instant. `meta`: fixture, env, origin, seed, key,
 * inputs. Returns the manifest.
 */
export function writeSnapshotFiles({ dir, stateDir, fake, castEnv = "", meta }) {
  if (existsSync(dir)) throw new Error(`refusing to write snapshot ${dir}: it exists (a snapshot is immutable)`);
  const instantMs = Date.parse(fake?.takenAt);
  if (!Number.isFinite(instantMs)) throw new Error("the fake's snapshot has no takenAt instant");
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    const v3 = path.join(stateDir, "v3");
    cowCopy(path.join(v3, "d1"), path.join(tmp, "d1"));
    mkdirSync(path.join(tmp, "state"));
    for (const sub of readdirSync(v3).sort()) {
      if (sub === "d1" || SKIPPED_STATE.has(sub)) continue;
      cowCopy(path.join(v3, sub), path.join(tmp, "state", sub));
    }
    writeFileSync(path.join(tmp, "fake.json"), JSON.stringify(fake));
    writeFileSync(castEnvFile(tmp), castEnv, { mode: 0o600 });
    chmodSync(castEnvFile(tmp), 0o600);
    const manifest = {
      layout: LAYOUT_VERSION,
      complete: true,
      fixture: meta.fixture,
      env: meta.env,
      origin: meta.origin,
      key: meta.key,
      instant: new Date(instantMs).toISOString(),
      instant_ms: instantMs,
      seed: meta.seed,
      created_at: new Date().toISOString(),
      inputs: meta.inputs,
    };
    writeFileSync(manifestFile(tmp), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    chmodSync(manifestFile(tmp), 0o600);
    renameSync(tmp, dir);
    return manifest;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** Replaces `<stateDir>/v3` with a copy of the snapshot's d1/ and state/
 *  (the worker must be stopped). Nothing else in the state dir changes. */
export function materializeState(snapDir, stateDir) {
  const v3 = path.join(stateDir, "v3");
  rmSync(v3, { recursive: true, force: true });
  mkdirSync(v3, { recursive: true });
  cowCopy(path.join(snapDir, "d1"), path.join(v3, "d1"));
  const state = path.join(snapDir, "state");
  if (existsSync(state)) for (const sub of readdirSync(state).sort()) cowCopy(path.join(state, sub), path.join(v3, sub));
}

/** Older snapshots of the same fixture, profile and port (another key). */
export function staleSiblings(dir) {
  const parent = path.dirname(dir);
  const prefix = path.basename(dir).replace(/-[0-9a-f]{16}$/, "-");
  if (!existsSync(parent)) return [];
  return readdirSync(parent)
    .filter((n) => n !== path.basename(dir) && n.startsWith(prefix) && /^[0-9a-f]{16}(\.tmp-.*)?$/.test(n.slice(prefix.length)))
    .map((n) => path.join(parent, n));
}

// --- The fake's side --------------------------------------------------------

const CONTROL = { caller: "local-e2e-launcher", allowControl: true };
const FAKE_SNAPSHOT_URL = "http://127.0.0.1/__fake/snapshot";

/** The fake's whole store (calendar-mocks GET /__fake/snapshot), in process. */
export async function exportFake(upstream) {
  const res = await upstream.handle(new Request(FAKE_SNAPSHOT_URL), CONTROL);
  const body = await res.json().catch(() => null);
  if (res.status !== 200 || body?.format !== "calendar-mocks/snapshot") {
    throw new Error(`the fake refused its snapshot export (${res.status}): ${JSON.stringify(body)?.slice(0, 300)}`);
  }
  return body;
}

/** PUT the snapshot's fake.json into the fake. `clock`: the fake's import
 *  mode ("keep" leaves the fake on the launcher's offset). */
export async function importFake(upstream, dir, { clock = "keep" } = {}) {
  const res = await upstream.handle(
    new Request(`${FAKE_SNAPSHOT_URL}?clock=${clock}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: readFileSync(path.join(dir, "fake.json"), "utf8"),
    }),
    CONTROL,
  );
  if (res.status !== 200) throw new Error(`the fake refused snapshot ${dir} (${res.status}): ${(await res.text()).slice(0, 300)}`);
}

/** A boot restore's fake side (launch.mjs, --fixture on a cache hit), run
 *  before the worker exists: the snapshot's store into the fake, then the fake
 *  onto the launcher's clock, which already stands at the snapshot's instant. */
export async function bootRestoreFake({ upstream, clock, dir }) {
  const m = readManifest(dir);
  await importFake(upstream, dir, { clock: "keep" });
  await clock.jumpStopped({ instant: m.instant_ms });
}

// --- Take and restore on a running stack (a startLocalStack handle) ---------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Waits until the stack is idle enough to snapshot: the fake has no webhook
 * delivery pending, the worker's log and the outbound log stop growing for
 * `quietMs`, and no Durable Object alarm is pending, armed or with its
 * handler still running (stack.alarms(), the worker's alarm translation
 * registry: a replan can solve silently for seconds, longer than the quiet
 * window). While one is armed, a clock jump of `jumpMs` (past the
 * ResolveCoordinator's 10 s debounce) fires it; while only handlers are
 * running, the loop waits in real time (a jump can't hurry them). Either
 * way the loop goes round again: the coordinator re-arms itself when a change lands
 * during its own resolve (src/durable-objects/resolve-coordinator.ts, the
 * alarm's `finally`). A snapshot must hold no pending alarm: workerd keeps
 * it at a REAL instant, so a restore (later, in real time) would fire that
 * replan at once, and the restored worker's in-memory registry wouldn't know
 * to re-shift it on a jump. Refuses after `timeoutMs`.
 */
export async function settle(stack, { jumpMs = 30_000, quietMs = 1000, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const pending = async () => (await exportFake(stack.upstream)).store?.slots?.["webhooks.state"]?.pending?.length ?? 0;
  const files = ["worker-log.jsonl", "outbound.jsonl"].map((f) => path.join(stack.stateDir, f));
  const quiet = async () => {
    let last = files.map(sizeOf).join();
    let since = Date.now();
    while (Date.now() - since < quietMs) {
      if (Date.now() > deadline) throw new Error(`the stack did not go quiet within ${timeoutMs} ms`);
      await sleep(100);
      const now = files.map(sizeOf).join();
      if (now !== last) {
        last = now;
        since = Date.now();
      }
    }
  };
  const drained = async () => {
    while ((await pending()) > 0) {
      if (Date.now() > deadline) throw new Error(`the fake still had webhook deliveries pending after ${timeoutMs} ms`);
      await sleep(100);
    }
  };
  const names = (keys) => (keys.length > 0 ? keys.join(", ") : "none");
  for (;;) {
    await drained();
    await quiet();
    const alarms = await stack.alarms();
    if (!Array.isArray(alarms?.armed) || !Array.isArray(alarms?.running)) {
      throw new Error(`the worker's pending alarms are unreadable: ${JSON.stringify(alarms)}`);
    }
    const { armed, running } = alarms;
    if (armed.length === 0 && running.length === 0) return;
    // Another round needs at least quietMs: past that, say why it can't settle.
    if (Date.now() + quietMs > deadline || (armed.length > 0 && jumpMs <= 0)) {
      throw new Error(`a Durable Object alarm is still pending after ${timeoutMs} ms (armed: ${names(armed)}; running: ${names(running)}): refusing to snapshot it`);
    }
    // An armed alarm waits for its (virtual) time: a jump fires it. A
    // running handler only needs real time; jumping would move the clock for
    // nothing (and the harness's offset with it).
    if (armed.length > 0) await stack.clock.jump({ advanceMs: jumpMs });
  }
}

function conflict(message, code = "snapshot_exists") {
  return Object.assign(new Error(message), { status: 409, code });
}

/** The flags whose value in force differs from the launch value, by name. */
function changedFlags(stack) {
  const launch = stack.launchFlags();
  const now = stack.flags();
  return [...new Set([...Object.keys(launch), ...Object.keys(now)])].filter((k) => launch[k] !== now[k]).sort();
}

/**
 * Takes the stack's fixture snapshot (stack.fixture: name, key, inputs,
 * dir): refuses (409 flags_changed) while runtime vars differ from the
 * launch flags, settles, stops the worker, exports the fake, writes the snapshot,
 * prunes older snapshots of the same fixture/profile/port, and starts the
 * worker again. Refuses (409) when the snapshot exists. Returns {dir,
 * manifest, took_ms}.
 */
export async function takeSnapshot(stack, { castEnv = "", settle: doSettle = true } = {}) {
  const fx = stack.fixture;
  if (!fx) throw new Error("this stack was started without a fixture: nothing to snapshot");
  if (existsSync(fx.dir)) throw conflict(`snapshot ${fx.dir} exists: a snapshot is immutable`);
  if (typeof castEnv !== "string") throw new Error("cast_env must be a string");
  // The cache key covers the LAUNCH flags (fixtureInputs): a snapshot built
  // after POST /__fake/local-vars would be cached, and later restored, as if
  // it had been built on them.
  const changed = changedFlags(stack);
  if (changed.length > 0) {
    throw conflict(`refusing to snapshot: runtime vars ${changed.join(", ")} differ from the launch flags the cache key covers`, "flags_changed");
  }
  const started = Date.now();
  if (doSettle) await settle(stack);
  await stack.stopWorker();
  let manifest;
  try {
    const fake = await exportFake(stack.upstream);
    manifest = writeSnapshotFiles({
      dir: fx.dir, stateDir: stack.stateDir, fake, castEnv,
      meta: { fixture: fx.name, env: stack.env, origin: stack.origin, seed: stack.seed, key: fx.key, inputs: fx.inputs },
    });
    for (const old of staleSiblings(fx.dir)) rmSync(old, { recursive: true, force: true });
  } finally {
    await stack.startWorker();
  }
  return { dir: fx.dir, manifest, took_ms: Date.now() - started };
}

/**
 * Restores snapshot `dir` (default: the stack's fixture) into a RUNNING
 * stack: stop the worker, put the launch flags back in force (a runtime vars
 * change is undone), swap v3/ for a copy of the snapshot, import the
 * fake's store, take the snapshot's seed, move the clock (fake and launcher)
 * to the snapshot's instant, then start the worker, which boots on that
 * instant; it starts again even when a step failed. Refuses a snapshot made
 * for another env block or origin. Returns {dir, restore_ms}.
 */
export async function restoreSnapshot(stack, dir = stack.fixture?.dir) {
  if (!dir) throw new Error("no snapshot to restore: this stack was started without a fixture");
  const m = readManifest(dir);
  if (m.env !== stack.env || m.origin !== stack.origin) {
    throw new Error(`refusing snapshot ${dir}: made for ${m.env} at ${m.origin}, this stack is ${stack.env} at ${stack.origin}`);
  }
  const started = Date.now();
  await stack.stopWorker();
  try {
    // The snapshot was taken on the launch flags: a runtime vars change made
    // since (POST /__fake/local-vars) goes, and the worker starts on them.
    await stack.resetFlags();
    materializeState(dir, stack.stateDir);
    await importFake(stack.upstream, dir, { clock: "keep" });
    if (m.seed !== stack.seed) stack.setSeed(m.seed);
    // The clock moves while the worker is down, so the worker boots on the
    // snapshot's instant (its boot binding) and never runs a moment on the
    // old one with the snapshot's state.
    await stack.clock.jumpStopped({ instant: m.instant_ms });
  } finally {
    // Never leave the worker stopped, even when the restore failed: the
    // error still reaches the caller.
    await stack.startWorker();
  }
  return { dir, restore_ms: Date.now() - started };
}

/** The take route: the fixture's snapshot of this stack, then a restore of it
 *  in place, so what runs next starts exactly from the snapshot. The answer
 *  never carries the manifest: its seed lives in manifest.json (0600) only. */
export async function takeAndRestore(stack, body) {
  const took = await takeSnapshot(stack, { castEnv: body?.cast_env ?? "" });
  const restored = await restoreSnapshot(stack);
  return {
    dir: took.dir, key: took.manifest.key, instant: took.manifest.instant, took_ms: took.took_ms,
    restore_ms: restored.restore_ms,
  };
}

/** `value` without any `seed` field, at any depth: what a route may answer. */
function withoutSeed(value) {
  if (Array.isArray(value)) return value.map(withoutSeed);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "seed").map(([k, v]) => [k, withoutSeed(v)]));
  }
  return value;
}

/** The settle route: waits until the stack is idle (settle) without taking
 *  anything. bin/local-smoke.py calls it before the cleanup diff's reads, so
 *  a webhook delivery, a waitUntil or a debounced replan the harness started
 *  lands before the "after" read, not after it. */
export async function settleStack(stack, opts) {
  const started = Date.now();
  await settle(stack, opts);
  return { settle_ms: Date.now() - started };
}

// --- The launcher's routes on the fake port ---------------------------------

const ROUTE_TAKE = "/__fake/local-e2e/snapshot";
const ROUTE_RESTORE = "/__fake/local-e2e/restore";
const ROUTE_SETTLE = "/__fake/local-e2e/settle";
const ROUTES = new Map([[ROUTE_TAKE, "take"], [ROUTE_RESTORE, "restore"], [ROUTE_SETTLE, "settle"]]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Wraps the fake port's serve target (`inner`) with the launcher's three
 * snapshot routes (take, restore, settle). Control calls only (calendar-mocks' serve() marks every
 * /__fake/* request allowControl), POST, application/json, and a Host that is
 * loopback with this fake port (a DNS-rebinding page can't name it).
 * `take(body)`, `restore()` and `settle()` do the work, one at a time; an error's
 * `status` (409) and `code` become the answer, anything else is a 500.
 */
export function snapshotControlTarget(inner, { fakePort, take, restore, settle: settleRoute }) {
  // One at a time: a take and a restore stop and start the worker, which a
  // settle must not see mid-way.
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  return {
    async handle(request, context) {
      const url = new URL(request.url);
      const route = ROUTES.get(url.pathname) ?? null;
      if (!route || context?.allowControl !== true) return inner.handle(request, context);
      if (!LOOPBACK.has(url.hostname) || url.port !== String(fakePort)) {
        return reply({ error: "local_e2e_snapshot_forbidden", message: `snapshot routes are taken on loopback port ${fakePort} only` }, 403);
      }
      if (request.method.toUpperCase() !== "POST") return reply({ error: "method_not_allowed" }, 405);
      const type = request.headers.get("content-type");
      if (type === null || type.split(";")[0].trim().toLowerCase() !== "application/json") {
        return reply({ error: "unsupported_media_type", message: "the snapshot routes need content-type: application/json" }, 415);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return reply({ error: "invalid_json", message: "the body is not JSON" }, 400);
      }
      try {
        const work = { take: () => take(body), restore: () => restore(body), settle: () => settleRoute(body) }[route];
        return reply(withoutSeed(await serial(work)));
      } catch (err) {
        const status = err?.status === 409 ? 409 : 500;
        return reply({ error: err?.code ?? "local_e2e_snapshot_failed", message: String(err?.message ?? err) }, status);
      }
    },
  };
}
