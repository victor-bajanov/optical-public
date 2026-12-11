// `npm run test:local-conformance`: the runtime conformance test, from cold
// and with no way off the machine (S0 findings, "W1 requirements").
//
//  1. Deletes Miniflare's cf.json caches, so nothing is served warm.
//  2. Runs conformance.test.mjs (W1), clock-conformance.test.mjs (K1) and
//     snapshot-conformance.test.mjs (N1)
//     under the no-egress sandbox. macOS:
//     `sandbox-exec -f offline.sb` (no root; denies every non-loopback
//     connect and the DNS socket; children inherit it). The test proves the
//     sandbox before it counts (an OS-refused connect to 192.0.2.1).
//     Elsewhere there is no sandbox yet; the run refuses unless
//     LOCAL_E2E_EGRESS_SANDBOX=none says to go without one, which the Linux
//     CI job (local-e2e) sets. The choice is sandbox.mjs's.
//  3. Fails if a cf.json cache appeared: something fetched it.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chooseEgressSandbox } from "./sandbox.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(HERE, "../..");
const CF_CACHES = [
  path.join(WORKER_DIR, "node_modules/.mf/cf.json"),
  path.join(WORKER_DIR, ".wrangler/cache/cf.json"),
];

for (const f of CF_CACHES) rmSync(f, { force: true });

const tsx = path.join(WORKER_DIR, "node_modules/.bin/tsx");
const testArgs = ["--test", "--test-concurrency=1", path.join(HERE, "conformance.test.mjs"), path.join(HERE, "clock-conformance.test.mjs"),
  path.join(HERE, "snapshot-conformance.test.mjs")];
const env = { ...process.env, CLOUDFLARE_CF_FETCH_ENABLED: "false", WRANGLER_SEND_METRICS: "false" };
let cmd;
let args;
const sandbox = chooseEgressSandbox({ platform: process.platform, env: process.env });
if (sandbox.kind === "sandbox-exec") {
  cmd = "/usr/bin/sandbox-exec";
  args = ["-f", path.join(HERE, "offline.sb"), tsx, ...testArgs];
} else if (sandbox.kind === "none") {
  process.stderr.write("WARNING: running the conformance test WITHOUT the no-egress sandbox (LOCAL_E2E_EGRESS_SANDBOX=none).\n");
  cmd = tsx;
  args = testArgs;
} else {
  process.stderr.write(`${sandbox.reason}\n`);
  process.exit(2);
}

const r = spawnSync(cmd, args, { cwd: WORKER_DIR, env, stdio: "inherit" });
const appeared = CF_CACHES.filter((f) => existsSync(f));
if (appeared.length > 0) {
  process.stderr.write(`FAIL: a cf.json cache appeared during the run (${appeared.join(", ")}): something fetched it.\n`);
  process.exit(1);
}
process.exit(r.status ?? 1);
