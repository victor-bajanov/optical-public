// Safety refusals of the local launcher (worker/local/safety.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_ENVS, assertEnvBlock, assertLoopbackBind, assertLoopbackIssuer, assertStateDir, assertNoRemoteBindings,
  assertPort,
} from "../safety.mjs";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("only smoke env blocks run locally, never the top level", () => {
  assert.ok(ALLOWED_ENVS.includes("dev"));
  const toml = readFileSync(path.join(WORKER_DIR, "wrangler.toml"), "utf8");
  for (const e of ALLOWED_ENVS) {
    assertEnvBlock(e);
    assert.ok(toml.includes(`[env.${e}]`), `wrangler.toml has [env.${e}]`);
  }
  for (const e of ["", "prod", "production", "top", "dev2", undefined]) {
    assert.throws(() => assertEnvBlock(e), /env block/, String(e));
  }
});

test("the launcher binds loopback only", () => {
  for (const h of ["127.0.0.1", "localhost", "::1"]) assertLoopbackBind(h);
  for (const h of ["0.0.0.0", "::", "192.168.1.2", "example.test", "127.0.0.2.example.test", ""]) {
    assert.throws(() => assertLoopbackBind(h), /loopback/, h);
  }
});

test("OAUTH_ISSUER must be a plain-http loopback origin", () => {
  for (const o of ["http://127.0.0.1:18901", "http://localhost:18901", "http://[::1]:18901"]) assertLoopbackIssuer(o);
  for (const o of [
    "https://scheduler-dev.example.com", "http://10.0.0.1:18901", "http://127.0.0.1.example.test",
    "http://127.0.0.1:18901/path", "not a url", "", undefined,
  ]) assert.throws(() => assertLoopbackIssuer(o), /OAUTH_ISSUER/, String(o));
});

test("ports are explicit, unprivileged and never wrangler dev's defaults", () => {
  assertPort(18901, "worker");
  for (const p of [8787, 8788, 80, 0, -1, 70000, 1.5, NaN]) assert.throws(() => assertPort(p, "worker"), /port/, String(p));
});

test("the state dir must live under worker/.local-e2e/", () => {
  const root = path.join(WORKER_DIR, ".local-e2e");
  assertStateDir(path.join(root, "123"), WORKER_DIR);
  assertStateDir(path.join(root, "a", "b"), WORKER_DIR);
  for (const d of [
    root, WORKER_DIR, path.join(WORKER_DIR, "src"), path.join(root, "..", "src"), os.tmpdir(), "/", "relative/dir",
  ]) assert.throws(() => assertStateDir(d, WORKER_DIR), /state dir/, d);
});

test("a symlink under worker/.local-e2e/ that points outside is refused", (t) => {
  const root = path.join(WORKER_DIR, ".local-e2e");
  mkdirSync(root, { recursive: true });
  const outside = mkdtempSync(path.join(os.tmpdir(), "w1-outside-"));
  const link = path.join(root, `escape-${process.pid}`);
  symlinkSync(outside, link);
  t.after(() => { rmSync(link, { force: true }); rmSync(outside, { recursive: true, force: true }); });
  assert.throws(() => assertStateDir(path.join(link, "x"), WORKER_DIR), /state dir/);
});

test("a binding marked remote is refused, anywhere in the resolved config", () => {
  assertNoRemoteBindings({ d1_databases: [{ binding: "DB", database_id: "x" }], vars: { remote: "true" } });
  assert.throws(() => assertNoRemoteBindings({ d1_databases: [{ binding: "DB", remote: true }] }), /remote/);
  assert.throws(() => assertNoRemoteBindings({ ai: { binding: "AI", experimental_remote: true } }), /remote/);
  assert.throws(() => assertNoRemoteBindings({ x: [{ y: { remoteProxyConnectionString: "ws://x" } }] }), /remote/);
});
