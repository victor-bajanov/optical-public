// The Miniflare worker list for the local e2e stack, as a pure function so
// its two guarantees are unit-tested (test/workers.test.mjs):
//
// 1. The main worker's vars and secrets are exactly the env block's vars,
//    the override list and the derived secrets (overrides.mjs). wrangler
//    4.92's unstable_getMiniflareWorkerOptions also folds in a developer's
//    .dev.vars[.<env>] or .env[.local|.<env>[.local]] (and, with
//    CLOUDFLARE_INCLUDE_PROCESS_ENV, the process env), which would silently
//    change the posture and disagree with /__local/vars; those keys are
//    dropped and named. The files are ignored, not refused: a developer keeps
//    one for their own `wrangler dev`.
// 2. The main worker carries LOCAL_E2E_UPSTREAM_REWRITE (the fake's origin
//    and the upstream hosts), which entry.ts uses to move any redirect to a
//    real provider onto the fake: a browser at a local worker never reaches
//    a real IdP (idp-redirect.ts). Required, and refused off loopback.
// 3. Every worker in the config, the tail sink, the /__local control worker
//    and any extra worker included, gets the fail-closed router as
//    `outboundService`. A worker without one has the open internet.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseUpstreamRewrite, UPSTREAM_REWRITE_BINDING } from "./idp-redirect.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TAIL_WORKER = "local-e2e-tail";
export const CONTROL_WORKER = "local-e2e-control";
/** The bundle's entry: the virtual-clock wrapper around worker/src/index.ts
 *  (card K1), and the module wrangler writes for it. */
export const BUNDLE_ENTRY = path.join(HERE, "entry.ts");
export const BUNDLE_MAIN = "entry.js";
const CLOCK_BINDING = /^LOCAL_E2E_CLOCK_[A-Z0-9_]+$/;

/** The files under `workerDir` wrangler would load extra bindings from for
 *  `env`, sorted. */
export function devVarsFiles(workerDir, env) {
  const candidates = [".dev.vars", `.dev.vars.${env}`, ".env", ".env.local", `.env.${env}`, `.env.${env}.local`];
  return candidates.filter((f) => existsSync(path.join(workerDir, f))).sort();
}

/** The main worker's bindings (`vars` + `secrets`, nothing of wrangler's),
 *  and the keys wrangler had that the env block doesn't (added or changed by
 *  a dev-vars file), sorted. */
export function workerBindings({ fromWrangler, tomlVars, vars, secrets }) {
  const bindings = { ...vars, ...secrets };
  const ignored = Object.keys(fromWrangler ?? {})
    .filter((k) => !(k in tomlVars) || JSON.stringify(fromWrangler[k]) !== JSON.stringify(tomlVars[k]))
    .sort();
  return { bindings, ignored };
}

export function buildWorkers({
  scriptName, bundleDir, workerOptions, tomlVars, vars, secrets, outboundService, solver, sinkService, launcherService,
  extraWorkers = [], clockBindings = {}, upstreamRewrite,
}) {
  const rewrite = JSON.stringify(parseUpstreamRewrite(upstreamRewrite === undefined ? undefined : JSON.stringify(upstreamRewrite)));
  for (const [name, value] of Object.entries(clockBindings)) {
    if (!CLOCK_BINDING.test(name)) throw new Error(`clock binding ${JSON.stringify(name)} must be named LOCAL_E2E_CLOCK_*`);
    if (typeof value !== "string") throw new Error(`clock binding ${name} must be a string`);
  }
  const { kvNamespaces, r2Buckets, d1Databases, durableObjects, ratelimits, serviceBindings, compatibilityDate, compatibilityFlags } =
    workerOptions;
  const { bindings, ignored } = workerBindings({ fromWrangler: workerOptions.bindings, tomlVars, vars, secrets });
  const workers = [
    {
      // ENGINE_RPC is a self-binding by name, so the worker carries the env's
      // script name.
      name: scriptName,
      modules: true,
      scriptPath: path.join(bundleDir, BUNDLE_MAIN),
      modulesRoot: bundleDir,
      compatibilityDate,
      compatibilityFlags,
      // The clock bindings (boot offset, the jump key) are the wrapper's, not
      // vars: /__local/vars never lists them.
      bindings: { ...bindings, ...clockBindings, [UPSTREAM_REWRITE_BINDING]: rewrite },
      kvNamespaces,
      r2Buckets,
      d1Databases,
      durableObjects,
      ratelimits,
      // SOLVER names a worker that doesn't exist locally (decision L6: engine
      // only); a dangling service binding stops workerd from starting.
      serviceBindings: { ...serviceBindings, SOLVER: solver },
      tails: [TAIL_WORKER],
    },
    {
      name: TAIL_WORKER,
      modules: true,
      scriptPath: path.join(HERE, "tail-worker.mjs"),
      compatibilityDate,
      serviceBindings: { SINK: sinkService },
    },
    {
      name: CONTROL_WORKER,
      modules: true,
      scriptPath: path.join(HERE, "control-worker.mjs"),
      compatibilityDate,
      routes: ["*/__local/*"],
      serviceBindings: { LAUNCHER: launcherService },
    },
    ...extraWorkers.map((w) => ({ ...w })),
  ];
  for (const w of workers) w.outboundService = outboundService;
  return { workers, ignoredBindings: ignored };
}
