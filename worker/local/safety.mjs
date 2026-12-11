// Safety refusals of the local e2e launcher (plan
// internal design notes, "Launcher"). Each throws; the
// launcher checks them all before it builds, migrates or binds anything.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** The env blocks a local stack may mirror. Never the top level (prod). */
export const ALLOWED_ENVS = Object.freeze([
  "dev",
]);

/** wrangler dev's default ports, which a developer's own `wrangler dev` uses. */
export const RESERVED_PORTS = Object.freeze([8787, 8788]);

const LOOPBACK_BIND = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_HOSTNAME = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function assertEnvBlock(env) {
  if (!ALLOWED_ENVS.includes(env)) {
    throw new Error(`refusing env block ${JSON.stringify(env)}: the local stack runs only ${ALLOWED_ENVS.join(", ")}`);
  }
}

export function assertLoopbackBind(host) {
  if (!LOOPBACK_BIND.has(host)) {
    throw new Error(`refusing to bind ${JSON.stringify(host)}: the local stack listens on loopback only`);
  }
}

export function assertPort(port, what) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED_PORTS.includes(port)) {
    throw new Error(
      `refusing ${what} port ${port}: use an unprivileged port that isn't wrangler dev's ${RESERVED_PORTS.join("/")}`,
    );
  }
}

/** OAUTH_ISSUER must be a bare http loopback origin: it is the deployment
 *  identity stamped on events and the base of every link the worker mails. */
export function assertLoopbackIssuer(issuer) {
  let u = null;
  try {
    u = new URL(issuer);
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "http:" || !LOOPBACK_HOSTNAME.has(u.hostname) || u.origin !== issuer) {
    throw new Error(`refusing OAUTH_ISSUER ${JSON.stringify(issuer)}: it must be the worker's http loopback origin`);
  }
}

/** The deepest existing ancestor of `p`, resolved through symlinks, plus the
 *  rest of the path. */
function realish(p) {
  let head = p;
  const tail = [];
  while (!existsSync(head)) {
    tail.unshift(path.basename(head));
    const up = path.dirname(head);
    if (up === head) break;
    head = up;
  }
  return path.join(realpathSync(head), ...tail);
}

/** State lives strictly under `<worker>/.local-e2e/` (gitignored), never
 *  outside the worktree: it is wiped and rewritten freely. */
export function assertStateDir(stateDir, workerDir) {
  if (typeof stateDir !== "string" || !path.isAbsolute(stateDir)) {
    throw new Error(`refusing state dir ${JSON.stringify(stateDir)}: it must be an absolute path`);
  }
  const root = realish(path.join(workerDir, ".local-e2e"));
  const dir = realish(path.resolve(stateDir));
  const rel = path.relative(root, dir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`refusing state dir ${stateDir}: it must be inside ${root}${path.sep}`);
  }
}

/** Refuses a resolved wrangler config (or Miniflare options) that names any
 *  remote binding: a local run never touches a deployed resource. */
export function assertNoRemoteBindings(config) {
  const seen = new Set();
  const walk = (node, where) => {
    if (node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    for (const [k, v] of Object.entries(node)) {
      if (((k === "remote" || k === "experimental_remote") && v === true) || (k === "remoteProxyConnectionString" && v)) {
        throw new Error(`refusing a remote binding at ${where}.${k}: the local stack is local only`);
      }
      walk(v, `${where}.${k}`);
    }
  };
  walk(config, "config");
}
