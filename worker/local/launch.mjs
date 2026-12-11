// The local e2e launcher: the REAL worker, under Miniflare 4 driven directly,
// on loopback, with every outbound fetch routed into the fake upstream.
//
//   npm run local:launch -- [--env <block>] [--port N] [--fake-port M]
//                           [--state <worker/.local-e2e/...>] [--seed S] [--host 127.0.0.1]
//                           [--clock pinned|real|<zoned ISO instant>]
//                           [--flag NAME=VALUE ...]  (feature vars on top of the env block)
//                           [--fixture <bin/fixtures/local/NAME.toml>]
//                           [--tail-delay-ms N]  (hold each log-sink batch back N ms,
//                                                 as live `wrangler tail` lags; default 0)
//
// Runs under tsx (calendar-mocks ships TypeScript source, which bare Node
// won't strip inside node_modules). Plan: internal design notes
// (L1, L2, L5, L6, L11, "Launcher", "S0 findings"). What it does:
//
//  1. Refuses unless: wrangler and its nested miniflare are the verified pair
//     (versions.mjs), the env block is in ALLOWED_ENVS, it binds loopback, both
//     ports are explicit and distinct, the state dir is under
//     worker/.local-e2e/, no binding is remote, and OAUTH_ISSUER is loopback.
//  2. Bundles exactly what a deploy ships (`wrangler deploy --dry-run
//     --outdir <state>/bundle --env <env>`) and applies every D1 migration to
//     the state dir (`wrangler d1 migrations apply DB --local --persist-to
//     <state>`), the CLI always under CLOUDFLARE_CF_FETCH_ENABLED=false.
//  3. Starts `new Miniflare({ cf: false, ... })` with the env block's bindings
//     (`unstable_getMiniflareWorkerOptions`), the override list
//     (overrides.mjs), SOLVER bound to a refusing fetcher and EVERY worker's
//     `outboundService` set to the fail-closed router (upstream.mjs).
//  4. Writes one `wrangler tail --format json` record per invocation to
//     <state>/worker-log.jsonl, and one line per outbound call (routed or
//     refused) to <state>/outbound.jsonl.
//  5. Serves /__local/vars (settings-API shape) and /__local/health on the
//     worker origin, and the fake (upstream hosts under /<host>/..., control
//     plane under /__fake/*) on the fake port.
//  6. Runs the worker on a virtual clock (card K1, decision L10; clock.mjs,
//     entry.ts): it bundles worker/local/entry.ts, which wraps src/index.ts
//     with an offset Date. --clock picks the start (default: Tuesday
//     2026-11-10 10:00 in SCHEDULER_TZ); time still ticks. GET /__local/clock
//     reports the offset every clock is on (the harness runs under
//     time-machine with it: bin/_local_clock.py); POST /__local/clock, or
//     POST /__fake/clock on the fake port, jumps the fake, then the worker.
//  7. POST /__fake/local-vars {"set": {NAME: value | null}} on the fake port
//     restarts the worker on the launch flags with those changes
//     (runtime-vars.mjs; the --flag rules), same seed, state, fake and clock:
//     a local-only scenario delists a user or turns a sweep on mid-run.
//  8. Restores fixture snapshots (card N1, snapshot.mjs). With --fixture
//     <bin/fixtures/local/NAME.toml> it computes the fixture's cache key: a
//     snapshot in the cache (worker/.local-e2e/snapshots/) is restored at boot
//     (its seed, its state, its fake store, its virtual instant, all in place
//     before the worker starts; no migrations), otherwise the stack starts
//     fresh and the ready line says so. The key includes the resolved vars
//     (--flag too) and the env block's binding ids (fixtureInputs). The
//     fake port then serves three launcher routes (loopback, JSON):
//     POST /__fake/local-e2e/snapshot {cast_env} takes the fixture's snapshot
//     of this stack and restores it in place; POST /__fake/local-e2e/restore
//     restores it again; POST /__fake/local-e2e/settle waits until the stack
//     is idle (no delivery pending, logs quiet, no DO alarm armed or
//     running), which bin/local-smoke.py calls before each cleanup-diff read.
//     They live on the fake port because a take or a restore stops the
//     worker, whose origin then goes away mid-request.
//
// Crons: Miniflare's GET /cdn-cgi/handler/scheduled?cron=<expr> on the worker
// origin. D1 from a harness: `wrangler d1 execute DB --local --persist-to
// <state> --env <env>` on the same sqlite file.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkVersions } from "./versions.mjs";
import { resolveBindings, SECRET_NAMES } from "./overrides.mjs";
import {
  assertEnvBlock, assertLoopbackBind, assertLoopbackIssuer, assertNoRemoteBindings, assertPort, assertStateDir,
} from "./safety.mjs";
import { settingsApiBody } from "./vars.mjs";
import { createVarsControl, varsAwareServeTarget } from "./runtime-vars.mjs";
import { createJsonlSink } from "./sink.mjs";
import { buildWorkers, devVarsFiles, BUNDLE_ENTRY } from "./workers.mjs";
import { clockAwareServeTarget, createClockControl, fakeClockAdapter, jumpRequestRefusal, parseClockOption } from "./clock.mjs";
import {
  cacheKey, isComplete, materializeState, readManifest, restoreSnapshot, snapshotControlTarget, snapshotDir,
  settleStack, snapshotInputs, SNAPSHOTS_DIR, takeAndRestore, bootRestoreFake,
} from "./snapshot.mjs";
import {
  defaultUpstream, miniflareOutboundService, OUTBOUND_REFUSED_ERROR, OUTBOUND_REFUSED_STATUS, serve, upstreamRouter,
  UPSTREAM_HOSTS,
} from "./upstream.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKER_DIR = path.resolve(HERE, "..");
const TOML = path.join(WORKER_DIR, "wrangler.toml");
const WRANGLER_BIN = path.join(WORKER_DIR, "node_modules/.bin/wrangler");

/** Not wrangler dev's 8787/8788, so a developer's own `wrangler dev` keeps them. */
export const DEFAULT_WORKER_PORT = 18787;
export const DEFAULT_FAKE_PORT = 18788;
export const LOG_SINK_NAME = "worker-log.jsonl";
export const OUTBOUND_LOG_NAME = "outbound.jsonl";

export function defaultStateDir(pid = process.pid) {
  return path.join(WORKER_DIR, ".local-e2e", String(pid));
}

// Set in the launcher's own process and on every wrangler CLI call.
export const NO_EGRESS_ENV = Object.freeze({
  // Miniflare (also inside the wrangler CLI) otherwise fetches
  // https://workers.cloudflare.com/cf.json from Node, outside any router,
  // whenever its cache is missing or stale (S0 findings).
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  // wrangler's telemetry and crash reports.
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_SEND_ERROR_REPORTS: "false",
  // The banner runs wrangler's npm update check.
  WRANGLER_HIDE_BANNER: "true",
  // No bindings from .env files or the process env (workers.mjs drops any
  // that get through, from .dev.vars too).
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
  // No account and no token: a CLI call that tried to reach Cloudflare fails.
  CLOUDFLARE_API_TOKEN: "",
  CLOUDFLARE_ACCOUNT_ID: "",
  NO_COLOR: "1",
});

function wranglerModules() {
  const requireFromWorker = createRequire(path.join(WORKER_DIR, "package.json"));
  const requireFromWrangler = createRequire(requireFromWorker.resolve("wrangler/package.json"));
  return {
    wrangler: requireFromWorker("wrangler"),
    // The Miniflare wrangler itself uses, so the runtime and the D1 CLI share
    // one sqlite layout.
    miniflare: requireFromWrangler("miniflare"),
    versions: {
      wrangler: requireFromWorker("wrangler/package.json").version,
      miniflare: requireFromWrangler("miniflare/package.json").version,
    },
  };
}

/** Whether a wrangler CLI call is one the local stack may run: a deploy
 *  that only bundles (`--dry-run`) or a d1 call on the local sqlite
 *  (`--local`), never `--remote`. */
function localWranglerShape(args) {
  if (!Array.isArray(args) || args.includes("--remote")) return false;
  if (args[0] === "deploy") return args.includes("--dry-run");
  if (args[0] === "d1") return args.includes("--local");
  return false;
}

/** Runs the wrangler CLI from worker/, with no route to Cloudflare. Refuses,
 *  before spawning, anything but a `--dry-run` deploy or a `--local` d1 call:
 *  the no-egress env is a second fence, not the only one. `spawn` is for
 *  tests (default spawnSync). */
export function wranglerCli(args, { spawn = spawnSync } = {}) {
  if (!localWranglerShape(args)) {
    throw new Error(`refusing wrangler ${JSON.stringify(args)}: the local stack runs only a --dry-run deploy or a --local d1 call`);
  }
  const r = spawn(WRANGLER_BIN, args, { cwd: WORKER_DIR, env: { ...process.env, ...NO_EGRESS_ENV }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`wrangler ${args.join(" ")} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The wrangler config fields a snapshot's state depends on: binding ids
 *  (Miniflare keys its persisted D1/KV/DO/R2 by them), the DO classes and
 *  migrations, compatibility, and the script name. Never `main` or a config
 *  path (absolute, per worktree), never `vars` (keyed resolved, below). */
const BINDING_FIELDS = Object.freeze([
  "name", "compatibility_date", "compatibility_flags", "d1_databases", "kv_namespaces", "r2_buckets", "durable_objects",
  "migrations", "services", "ratelimits", "queues",
]);

export function bindingInputs(config) {
  return Object.fromEntries(BINDING_FIELDS.map((f) => [f, config?.[f] ?? null]));
}

/** A fixture's cache-key inputs for a stack on `config` (the env block,
 *  unstable_readConfig) with `flags`: the resolved vars (the env block, the
 *  override list, the flags; secrets are derived from the seed and never
 *  vars) and the binding ids, plus snapshotInputs' files. */
export function fixtureInputs({ fixturePath, env, origin, config, flags = {} }) {
  // The vars don't depend on the seed; resolveBindings needs one to derive the
  // (unused here) secrets.
  const { vars } = resolveBindings({ tomlVars: config.vars ?? {}, origin, seed: "cache-key", flags });
  return snapshotInputs({ fixturePath, env, origin, vars, bindings: bindingInputs(config) });
}

/** The header carrying the run's clock key to the wrapper's /__local/clock
 *  (worker/local/entry.ts CLOCK_KEY_HEADER). */
const CLOCK_KEY_HEADER = "x-local-e2e-clock-key";

/**
 * Starts the stack. Resolves to a handle with `origin`, `upstreamOrigin`,
 * `stateDir`, `mf` (Miniflare), `upstream` (the fake), `clock` (the virtual
 * clock: `offsetMs()`, `nowMs()`, `jump(body)`, `probe()`), `addControlRoute`
 * and `stop()`.
 *
 * Options beyond the CLI's: `upstream` (a fake with `handle`; default
 * calendar-mocks with every provider module, seeded: fake-config.mjs),
 * `flags` (feature vars on top of the override list; never a protected
 * name), `onExchange`/`onRefuse` (hear every routed call / refusal),
 * `extraWorkers` (test-only Miniflare workers; each gets the router too)
 * and `installedVersions` (tests only). `clock` is the CLI's `--clock`:
 * "pinned" (default: Tuesday 2026-11-10 10:00 in the env block's
 * SCHEDULER_TZ), "real" or a zoned ISO instant (clock.mjs).
 *
 * `tailDelayMs` (the CLI's `--tail-delay-ms`, default 0) holds each log-sink
 * batch back that long (sink.mjs), so a harness's tail wait meets live lag.
 *
 * `fixture` (a bin/fixtures/local/<name>.toml path) and `snapshotsRoot`
 * (default worker/.local-e2e/snapshots) are card N1's: the handle then has
 * `fixture` ({name, key, inputs, dir, restored, restore_ms}) and the worker
 * can be stopped and started again (`stopWorker`, `startWorker`, `setSeed`)
 * for snapshot.mjs. A cached snapshot overrides `seed` and `clock`.
 */
export async function startLocalStack(options = {}) {
  const {
    env = "dev",
    host = "127.0.0.1",
    port = DEFAULT_WORKER_PORT,
    fakePort = DEFAULT_FAKE_PORT,
    stateDir = defaultStateDir(),
    flags = {},
    fixture: fixturePath,
    snapshotsRoot = SNAPSHOTS_DIR,
    upstream: givenUpstream,
    onExchange = () => {},
    onRefuse: heardRefusal = () => {},
    extraWorkers = [],
    tailDelayMs = 0,
    log = (line) => process.stderr.write(line + "\n"),
  } = options;

  // --- 1. Refusals, before anything is built, written or bound ------------
  const mods = wranglerModules();
  checkVersions(options.installedVersions ?? mods.versions);
  assertEnvBlock(env);
  assertLoopbackBind(host);
  assertPort(port, "worker");
  assertPort(fakePort, "fake");
  if (port === fakePort) throw new Error(`refusing: the worker and fake ports must be distinct (both ${port})`);
  assertStateDir(stateDir, WORKER_DIR);
  let seed = options.seed ?? randomBytes(32).toString("base64url");
  let clockOption = options.clock ?? "pinned";
  if (typeof seed !== "string" || seed === "") throw new Error("refusing an empty seed");
  Object.assign(process.env, NO_EGRESS_ENV);

  const urlHost = host.includes(":") ? `[${host}]` : host;
  const origin = `http://${urlHost}:${port}`;

  const config = mods.wrangler.unstable_readConfig({ config: TOML, env });
  assertNoRemoteBindings(config);
  const scriptName = config.name;

  // --- The fixture (card N1): a cached snapshot is restored at boot. ---------
  let fixture = null;
  if (fixturePath !== undefined) {
    assertStateDir(snapshotsRoot, WORKER_DIR);
    const inputs = fixtureInputs({ fixturePath, env, origin, config, flags });
    const key = cacheKey(inputs);
    const dir = snapshotDir({ root: snapshotsRoot, fixture: inputs.fixture.name, env, origin, key });
    fixture = { name: inputs.fixture.name, key, inputs, dir, restored: false, restore_ms: null };
    if (isComplete(dir, { key })) {
      const m = readManifest(dir);
      if (m.env !== env || m.origin !== origin) throw new Error(`refusing snapshot ${dir}: it was made for ${m.env} at ${m.origin}`);
      if (options.seed !== undefined && options.seed !== m.seed) throw new Error("refusing --seed with a cached snapshot: the snapshot's seed is the one its state needs");
      seed = m.seed;
      clockOption = m.instant;
      fixture.restored = true;
    }
  }

  // On the CURRENT seed (a restore may move it: setSeed).
  const resolveFor = (f) => {
    const resolved = resolveBindings({ tomlVars: config.vars ?? {}, origin, seed, flags: f });
    assertLoopbackIssuer(resolved.vars.OAUTH_ISSUER);
    return resolved;
  };
  const { vars, secrets } = resolveFor(flags);
  // What the worker runs on now: POST /__fake/local-vars and setSeed replace it.
  let current = { vars, secrets };
  const clockStart = parseClockOption(clockOption, { tz: vars.SCHEDULER_TZ });

  // --- 2. Bundle and migrate ------------------------------------------------
  // The bundle is the virtual-clock wrapper around src/index.ts (entry.ts);
  // with an entry argument wrangler needs --config to find the env block.
  mkdirSync(stateDir, { recursive: true });
  const bundleDir = path.join(stateDir, "bundle");
  wranglerCli(["deploy", BUNDLE_ENTRY, "--config", TOML, "--dry-run", "--outdir", bundleDir, "--env", env]);
  // A restored snapshot is migrated already: its cache key covers the set.
  let restoreStarted = 0;
  if (fixture?.restored) {
    restoreStarted = Date.now();
    materializeState(fixture.dir, stateDir);
  } else {
    wranglerCli(["d1", "migrations", "apply", "DB", "--local", "--persist-to", stateDir, "--env", env]);
  }

  const { workerOptions } = mods.wrangler.unstable_getMiniflareWorkerOptions(TOML, env);
  assertNoRemoteBindings(workerOptions);

  // --- 3. Router, fake, sinks ------------------------------------------------
  const upstream = givenUpstream ?? (await defaultUpstream({ seed, origin, vars, secrets }));
  const outboundFile = path.join(stateDir, OUTBOUND_LOG_NAME);
  const record = (entry) => appendFileSync(outboundFile, JSON.stringify(entry) + "\n");
  const onRefuse = (refusal) => {
    const entry = { event: OUTBOUND_REFUSED_ERROR, at: new Date().toISOString(), ...refusal };
    log(JSON.stringify(entry));
    record({ outcome: "refused", ...entry });
    heardRefusal(refusal);
  };
  const router = upstreamRouter({
    upstream,
    onRefuse,
    onExchange: (x) => {
      const u = new URL(x.request.url);
      record({ outcome: "fake", at: new Date(x.started).toISOString(), method: x.request.method, host: u.host, path: u.pathname, status: x.response.status });
      onExchange(x);
    },
  });
  const MfResponse = mods.miniflare.Response;
  const outboundService = miniflareOutboundService(router, (r) => new MfResponse(r.body, r));
  const refusingSolver = async (req) => {
    onRefuse({ host: "SOLVER", method: req.method, url: req.url, reason: "service_binding" });
    return new MfResponse(JSON.stringify({ error: OUTBOUND_REFUSED_ERROR, host: "SOLVER", reason: "service_binding" }), {
      status: OUTBOUND_REFUSED_STATUS,
      headers: { "content-type": "application/json" },
    });
  };
  // --- The virtual clock (card K1, clock.mjs). The launcher holds the offset;
  // the fake and the worker follow it. The worker's side is the wrapper's
  // /__local/clock, reached through Miniflare's handle on the main worker
  // (never the public origin, whose /__local/* is the control worker) with
  // the run's key.
  const clockKey = randomBytes(24).toString("base64url");
  const workerClock = async (method, routePath, body) => {
    if (!mf) throw new Error("the worker is stopped (a snapshot take or restore is in progress)");
    const w = await mf.getWorker(scriptName);
    const res = await w.fetch(`http://127.0.0.1${routePath}`, {
      method,
      headers: { [CLOCK_KEY_HEADER]: clockKey, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`the worker's clock answered ${res.status} on ${method} ${routePath}: ${text}`);
    return JSON.parse(text);
  };
  const fakeClock = fakeClockAdapter(upstream);
  const clock = createClockControl({
    initialOffsetMs: clockStart.offsetMs,
    fake: fakeClock,
    worker: { set: (offsetMs) => workerClock("POST", "/__local/clock", { offset_ms: offsetMs }) },
  });
  const sink = createJsonlSink(path.join(stateDir, LOG_SINK_NAME), { scriptName, clockOffsetMs: clock.offsetAt, delayMs: tailDelayMs });

  // /__local/* on the worker origin.
  const controlRoutes = new Map();
  const addControlRoute = (method, routePath, handler) => controlRoutes.set(`${method.toUpperCase()} ${routePath}`, handler);
  addControlRoute("GET", "/__local/vars", () => json(settingsApiBody({ vars: current.vars, secretNames: SECRET_NAMES })));
  const health = () => ({
    ok: true, env, script_name: scriptName, origin, upstream_origin: `http://${urlHost}:${fakePort}`, state_dir: stateDir,
    wrangler: mods.versions.wrangler, miniflare: mods.versions.miniflare,
  });
  addControlRoute("GET", "/__local/health", () => json(health()));
  // GET: every clock's offset, live, and whether they agree (the harness and
  // the fake follow `offset_ms`). POST: a jump, with the fake's body
  // ({instant} or {advanceMs}); POST /__fake/clock on the fake port is the same jump.
  const clockStatus = async () => {
    const [worker, fakeOffset] = await Promise.all([workerClock("GET", "/__local/clock"), fakeClock.read()]);
    const offset = clock.offsetMs();
    return {
      offset_ms: offset, now: new Date(clock.nowMs()).toISOString(), now_ms: clock.nowMs(), start: clockStart.mode,
      worker_offset_ms: worker.offset_ms, fake_offset_ms: fakeOffset,
      agree: worker.offset_ms === offset && (fakeOffset === null || fakeOffset === offset),
    };
  };
  addControlRoute("GET", "/__local/clock", async () => json(await clockStatus()));
  addControlRoute("POST", "/__local/clock", async (req) => {
    const refused = jumpRequestRefusal(req, { port });
    if (refused) return refused;
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    try {
      return json(await clock.jump(body));
    } catch (err) {
      if (err.code === "invalid_clock") return json({ error: "invalid_clock", message: err.message }, 400);
      return json({ error: "local_e2e_clock_failed", message: err.message }, 500);
    }
  });
  addControlRoute("GET", "/__local/clock/probe", async (req) =>
    json({ launcher_offset_ms: clock.offsetMs(), fake_offset_ms: await fakeClock.read(), worker: await workerClock("GET", `/__local/clock/probe${new URL(req.url).search}`) }));
  const launcherService = async (req) => {
    const u = new URL(req.url);
    const handler = controlRoutes.get(`${req.method.toUpperCase()} ${u.pathname}`);
    const res = handler ? await handler(req) : json({ error: "not_found", path: u.pathname }, 404);
    return new MfResponse(res.body, res);
  };

  // --- 4. Miniflare ---------------------------------------------------------
  // Rebuilt on every (re)start: a restore may change the seed (secrets), a
  // POST /__fake/local-vars the vars, and the worker boots on the launcher's
  // current offset.
  const { Miniflare, Log, LogLevel } = mods.miniflare;
  const sinkService = async (req) => {
    sink(JSON.parse(await req.text()));
    return new MfResponse("ok");
  };
  const workersFor = (bindings, offsetMs) => buildWorkers({
    scriptName, bundleDir, workerOptions, tomlVars: config.vars ?? {}, vars: bindings.vars, secrets: bindings.secrets,
    outboundService, solver: refusingSolver, sinkService, launcherService, extraWorkers,
    clockBindings: { LOCAL_E2E_CLOCK_OFFSET_MS: String(offsetMs), LOCAL_E2E_CLOCK_KEY: clockKey },
    // A redirect to a real provider leaves as one to the fake's port (entry.ts):
    // a browser at this worker never reaches a real IdP.
    upstreamRewrite: { origin: `http://${urlHost}:${fakePort}`, hosts: [...UPSTREAM_HOSTS] },
  });
  const mfOptions = {
    cf: false,
    host,
    port,
    defaultPersistRoot: path.join(stateDir, "v3"),
    unsafeTriggerHandlers: true,
    log: new Log(LogLevel.WARN),
  };
  let warnedIgnored = false;
  const newMiniflare = () => {
    const { workers, ignoredBindings } = workersFor(current, clock.offsetMs());
    if (ignoredBindings.length > 0 && !warnedIgnored) {
      warnedIgnored = true;
      log(JSON.stringify({ event: "local_e2e_dev_vars_ignored", files: devVarsFiles(WORKER_DIR, env), keys: ignoredBindings }));
    }
    return new Miniflare({ ...mfOptions, workers });
  };
  // The restart behind POST /__fake/local-vars: the same options with the new
  // bindings, booting on the clock's current offset, then the offset re-sent
  // (as after any restart). With the worker stopped (a snapshot take or
  // restore in progress) the next start picks them up.
  const varsControl = createVarsControl({
    initialFlags: flags,
    resolve: resolveFor,
    apply: async (resolved) => {
      if (mf) await mf.setOptions({ ...mfOptions, workers: workersFor(resolved, clock.offsetMs()).workers });
      current = resolved;
      if (mf) await clock.sync();
    },
  });

  // A boot restore puts the fake's store and the clock (fake and launcher) at
  // the snapshot's instant BEFORE the worker exists, so the worker boots on
  // that instant (its offset binding) against the snapshot's fake.
  if (fixture?.restored) await bootRestoreFake({ upstream, clock, dir: fixture.dir });
  let mf = newMiniflare();
  let fakeServer;
  let handle;
  try {
    await mf.ready;
    // The boot binding already shifted the worker; this puts the fake on the
    // same offset (and re-sends the worker its offset, as after any restart).
    await clock.sync();
    if (fixture?.restored) fixture.restore_ms = Date.now() - restoreStarted;
    const control = snapshotControlTarget(varsAwareServeTarget(clockAwareServeTarget(upstream, clock), varsControl, { port: fakePort }), {
      fakePort,
      take: (body) => takeAndRestore(handle, body),
      restore: () => restoreSnapshot(handle),
      settle: () => settleStack(handle),
    });
    fakeServer = await serve({ fake: control, port: fakePort, host });
  } catch (err) {
    await mf.dispose().catch(() => {});
    throw err;
  }

  handle = {
    env,
    scriptName,
    origin,
    upstreamOrigin: fakeServer.origin,
    stateDir,
    get seed() {
      return seed;
    },
    get mf() {
      return mf;
    },
    upstream,
    get vars() {
      return current.vars;
    },
    setFlags: (changes) => varsControl.set(changes),
    /** The flags in force (launch flags plus runtime vars changes). */
    flags: () => varsControl.flags(),
    /** The flags the stack launched with (what a fixture's cache key covers). */
    launchFlags: () => varsControl.launchFlags(),
    /** Puts the launch flags back in force (a restore in place). */
    resetFlags: () => varsControl.reset(),
    fixture,
    addControlRoute,
    health,
    clock: {
      offsetMs: clock.offsetMs,
      nowMs: clock.nowMs,
      jump: clock.jump,
      jumpStopped: clock.jumpStopped,
      status: clockStatus,
      probe: (search = "") => workerClock("GET", `/__local/clock/probe${search}`),
    },
    /** The Durable Objects with an alarm pending (the worker's alarm
     *  translation registry, entry.ts): settle() waits for none. */
    async pendingAlarms() {
      const body = await workerClock("GET", "/__local/clock");
      if (!Array.isArray(body.pending_alarms)) throw new Error(`the worker's clock names no pending_alarms: ${JSON.stringify(body)}`);
      return body.pending_alarms;
    },
    /** The pending alarms apart: {armed} a clock jump fires, {running}
     *  handlers only real time ends. settle() reads these. */
    async alarms() {
      const body = await workerClock("GET", "/__local/clock");
      if (!Array.isArray(body.armed_alarms) || !Array.isArray(body.running_alarms)) {
        throw new Error(`the worker's clock names no armed_alarms/running_alarms: ${JSON.stringify(body)}`);
      }
      return { armed: body.armed_alarms, running: body.running_alarms };
    },
    /** Stops the worker (Miniflare), leaving the fake and its port up. */
    async stopWorker() {
      if (!mf) return;
      const m = mf;
      mf = null;
      await m.dispose();
    },
    /** Starts the worker on the state dir, the current seed and offset. */
    async startWorker() {
      if (mf) throw new Error("the worker is already running");
      const m = newMiniflare();
      try {
        await m.ready;
      } catch (err) {
        await m.dispose().catch(() => {});
        throw err;
      }
      mf = m;
      await clock.sync();
    },
    /** A new seed for the next startWorker (a restore onto another snapshot). */
    setSeed(next) {
      if (typeof next !== "string" || next === "") throw new Error("refusing an empty seed");
      if (mf) throw new Error("stop the worker before changing its seed");
      seed = next;
      current = resolveFor(varsControl.flags());
    },
    async stop() {
      await Promise.allSettled([mf?.dispose(), fakeServer.close()]);
      mf = null;
    },
  };
  return handle;
}

export function parseArgs(argv) {
  const out = {
    env: "dev", host: "127.0.0.1", port: DEFAULT_WORKER_PORT, fakePort: DEFAULT_FAKE_PORT, stateDir: undefined, seed: undefined,
    clock: "pinned", flags: {}, fixture: undefined, tailDelayMs: 0,
  };
  const take = (i) => {
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 2) {
    const a = argv[i];
    if (a === "--env") out.env = take(i);
    else if (a === "--host") out.host = take(i);
    else if (a === "--port") out.port = Number(take(i));
    else if (a === "--fake-port") out.fakePort = Number(take(i));
    else if (a === "--state") out.stateDir = take(i);
    else if (a === "--seed") out.seed = take(i);
    else if (a === "--clock") out.clock = take(i);
    else if (a === "--flag") {
      // NAME=VALUE: a feature var on top of the env block (resolveBindings checks the name).
      const spec = take(i);
      const eq = spec.indexOf("=");
      if (eq <= 0) throw new Error(`--flag needs NAME=VALUE, got ${JSON.stringify(spec)}`);
      out.flags[spec.slice(0, eq)] = spec.slice(eq + 1);
    }
    else if (a === "--fixture") out.fixture = path.resolve(take(i));
    else if (a === "--tail-delay-ms") {
      const v = take(i);
      if (!/^\d+$/.test(v)) throw new Error(`--tail-delay-ms needs a whole number of ms, got ${JSON.stringify(v)}`);
      out.tailDelayMs = Number(v);
    }
    else throw new Error(`unknown argument ${JSON.stringify(a)}`);
  }
  return out;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`launch: ${err.message}\n`);
    return 2;
  }
  const stateDir = args.stateDir ? path.resolve(args.stateDir) : defaultStateDir();
  let stack;
  try {
    stack = await startLocalStack({ ...args, stateDir });
  } catch (err) {
    process.stderr.write(`launch: ${err.message}\n`);
    return 1;
  }
  process.stdout.write(
    JSON.stringify({
      event: "local_e2e_ready", env: stack.env, origin: stack.origin, upstream_origin: stack.upstreamOrigin,
      state_dir: stack.stateDir, pid: process.pid,
      clock: { offset_ms: stack.clock.offsetMs(), now: new Date(stack.clock.nowMs()).toISOString() },
      // Card N1: where this fixture's snapshot is, and whether it was restored.
      fixture: stack.fixture && {
        name: stack.fixture.name, key: stack.fixture.key, dir: stack.fixture.dir, restored: stack.fixture.restored,
        restore_ms: stack.fixture.restore_ms,
      },
    }) + "\n",
  );
  await new Promise((resolve) => {
    for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, resolve);
  });
  await stack.stop();
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
