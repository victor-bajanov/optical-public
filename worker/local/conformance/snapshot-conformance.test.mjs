// Snapshot conformance test (card N1; plan
// internal design notes, decision L15, "Snapshots and
// instant reset"): the REAL worker on [env.dev] under the launcher, with the
// real seeded calendar-mocks fake. A snapshot of a running stack, then a
// dirtied stack restored from it, must be round-trip identical: every D1 row,
// the fake's whole store, the clock back at the snapshot's instant, the
// worker serving again, on the snapshot's seed. A second launcher started on
// the same fixture finds the snapshot in its cache and restores it at boot.
//
// Run with `npm run test:local-conformance` (run.mjs: cold, inside the
// no-egress sandbox). Ports 20090-20091. Not part of test:ci.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startLocalStack, wranglerCli, WORKER_DIR } from "../launch.mjs";
import { deriveSecrets } from "../overrides.mjs";
import { castEnvFile, fixturePathFor, readManifest, restoreSnapshot, takeSnapshot } from "../snapshot.mjs";
import { conformancePorts } from "./ports.mjs";

// Overridable so a concurrent run (another worktree) can keep off these:
// LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT, or LOCAL_E2E_CONFORMANCE_PORT_BASE for all three tests (ports.mjs).
const { port: PORT, fakePort: FAKE_PORT } = conformancePorts().snapshot;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const FAKE_ORIGIN = `http://127.0.0.1:${FAKE_PORT}`;
const ROOT = path.join(WORKER_DIR, ".local-e2e", `snapshot-conformance-${process.pid}`);
const SNAPSHOTS = path.join(ROOT, "snapshots");
const FIXTURE = fixturePathFor("empty");
/** How far the restored clock may be from the snapshot's instant: the restore itself. */
const TOLERANCE_MS = 5000;

/** Every row of every table of the stack's D1, by table, as sorted JSON lines. */
function d1Rows(stateDir) {
  const dir = path.join(stateDir, "v3", "d1", "miniflare-D1DatabaseObject");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  assert.equal(files.length, 1, `one D1 database in ${dir}: ${files}`);
  const db = new DatabaseSync(path.join(dir, files[0]), { readOnly: true });
  try {
    const out = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()) {
      out[name] = db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : typeof v === "bigint" ? String(v) : v))).sort();
    }
    return out;
  } finally {
    db.close();
  }
}

const sql = (stateDir, command) =>
  wranglerCli(["d1", "execute", "DB", "--local", "--persist-to", stateDir, "--env", "dev", "--command", command]);

async function fakeStore(stack) {
  const res = await fetch(`${FAKE_ORIGIN}/__fake/snapshot`);
  assert.equal(res.status, 200);
  return (await res.json()).store;
}

async function seedAccount(address) {
  const res = await fetch(`${FAKE_ORIGIN}/__fake/seed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accounts: [{ provider: "google", address }] }),
  });
  assert.equal(res.status, 200, await res.text());
}

describe("snapshot take and restore", { timeout: 300_000 }, () => {
  let stack;
  let state;
  let manifest;
  let snapRows;
  let snapStore;

  before(async () => {
    rmSync(ROOT, { recursive: true, force: true });
    state = path.join(ROOT, "a");
    stack = await startLocalStack({
      env: "dev", port: PORT, fakePort: FAKE_PORT, stateDir: state, fixture: FIXTURE, snapshotsRoot: SNAPSHOTS,
      log: () => {},
    });
  });
  after(async () => {
    await stack?.stop();
    rmSync(ROOT, { recursive: true, force: true });
  });

  it("a fresh fixture is not in the cache, and names where its snapshot goes", () => {
    assert.equal(stack.fixture.name, "empty");
    assert.equal(stack.fixture.restored, false);
    assert.equal(path.dirname(stack.fixture.dir), SNAPSHOTS);
    assert.match(path.basename(stack.fixture.dir), new RegExp(`^empty-dev-${PORT}-[0-9a-f]{16}$`));
    assert.equal(existsSync(stack.fixture.dir), false);
  });

  it("takes a snapshot of the running stack: D1, fake, cast.env, manifest with the seed and the instant", async () => {
    sql(state, "INSERT INTO users (subject, role, is_active, created_at) VALUES ('snap@example.test', 'member', 1, '2026-11-10T00:00:00Z')");
    await seedAccount("snap@example.test");
    // A push arms snap's coordinator (the 10 s debounce): the take must not
    // keep that alarm (workerd stores it at a REAL instant, which a later
    // restore would fire at once, behind the virtual clock's back).
    sql(state, "INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token) VALUES ('snap@example.test', 'primary', 'snap-ch', 'snap-tok')");
    const push = await fetch(`${ORIGIN}/v1/webhook/google-calendar`, {
      method: "POST", headers: { "x-goog-channel-id": "snap-ch", "x-goog-channel-token": "snap-tok", "x-goog-resource-state": "exists" },
    });
    assert.equal(push.status, 200, await push.text());
    assert.equal((await stack.pendingAlarms()).length, 1, "the push armed one coordinator alarm");
    assert.deepEqual(await stack.alarms(), { armed: await stack.pendingAlarms(), running: [] }, "armed, not running: a jump fires it");
    const took = await takeSnapshot(stack, { castEnv: "export SCHEDULER_BEARER=local-only\n" });
    assert.deepEqual(await stack.pendingAlarms(), [], "settle fired the alarm before the take");
    assert.equal(took.dir, stack.fixture.dir);
    manifest = readManifest(took.dir);
    assert.equal(manifest.fixture, "empty");
    assert.equal(manifest.env, "dev");
    assert.equal(manifest.origin, ORIGIN);
    assert.equal(manifest.seed, stack.seed, "the stack's own seed: its D1 hashes and ciphertexts need it");
    assert.equal(manifest.key, stack.fixture.key);
    assert.equal(readFileSync(castEnvFile(took.dir), "utf8"), "export SCHEDULER_BEARER=local-only\n");
    const fake = JSON.parse(readFileSync(path.join(took.dir, "fake.json"), "utf8"));
    assert.equal(fake.takenAt, manifest.instant);
    assert.ok(!JSON.stringify(fake).includes(stack.seed), "the raw seed is never in fake.json");
    // The worker is serving again after the take.
    assert.equal((await fetch(`${ORIGIN}/__local/health`)).status, 200);
    snapRows = d1Rows(stack.stateDir);
    snapStore = await fakeStore(stack);
    assert.ok(snapRows.users.some((r) => r.includes("snap@example.test")));
    assert.ok(snapStore.directory.accounts.some((a) => a.address === "snap@example.test"));
  });

  it("restores a dirtied stack in place, round-trip identical, at the snapshot's instant", async () => {
    sql(state, "INSERT INTO users (subject, role, is_active, created_at) VALUES ('dirty@example.test', 'member', 1, '2026-11-10T00:00:00Z')");
    sql(state, "DELETE FROM users WHERE subject = 'snap@example.test'");
    await seedAccount("dirty@example.test");
    await stack.clock.jump({ advanceMs: 3 * 86_400_000 });
    assert.notDeepEqual(d1Rows(stack.stateDir), snapRows);
    // A runtime vars change since the take: the snapshot was taken on the
    // launch flags, so the restore puts them back.
    await stack.setFlags({ RETENTION_DAYS: "20" });
    assert.equal(stack.vars.RETENTION_DAYS, "20");

    const r = await restoreSnapshot(stack);
    assert.deepEqual(stack.flags(), stack.launchFlags(), "the restore put the launch flags back in force");
    assert.notEqual(stack.vars.RETENTION_DAYS, "20");
    assert.ok(r.restore_ms >= 0 && r.restore_ms < 10_000, `restore took ${r.restore_ms} ms`);
    assert.deepEqual(d1Rows(stack.stateDir), snapRows, "every D1 row is back");
    assert.deepEqual(await fakeStore(stack), snapStore, "the fake's whole store is back");
    const c = await stack.clock.status();
    assert.equal(c.agree, true, JSON.stringify(c));
    assert.ok(Math.abs(c.now_ms - manifest.instant_ms) < TOLERANCE_MS, `${c.now} vs ${manifest.instant}`);
    assert.equal((await fetch(`${ORIGIN}/__local/health`)).status, 200);
    assert.equal((await fetch(`${ORIGIN}/`)).status, 200, "the real worker serves again");
    // The snapshot holds no stray alarm: snap's coordinator has none armed.
    const probe = await stack.clock.probe(`?owner=${encodeURIComponent("snap@example.test")}`);
    assert.equal(probe.do.alarm_ms, null, JSON.stringify(probe.do));
    assert.deepEqual(await stack.pendingAlarms(), []);
  });

  it("restores through the launcher's control route on the fake port (loopback, JSON only)", async () => {
    await seedAccount("dirty2@example.test");
    const refused = await fetch(`${FAKE_ORIGIN}/__fake/local-e2e/restore`, { method: "POST", body: "{}" });
    assert.equal(refused.status, 415);
    const res = await fetch(`${FAKE_ORIGIN}/__fake/local-e2e/restore`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(typeof (await res.json()).restore_ms, "number");
    assert.deepEqual(await fakeStore(stack), snapStore);
    const again = await fetch(`${FAKE_ORIGIN}/__fake/local-e2e/snapshot`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cast_env: "" }),
    });
    assert.equal(again.status, 409, "a snapshot is immutable: no second take for one key");
    // The settle route (local-smoke's cleanup-diff reads wait on it) fires a
    // pending coordinator alarm and returns only once nothing is left.
    const push = await fetch(`${ORIGIN}/v1/webhook/google-calendar`, {
      method: "POST", headers: { "x-goog-channel-id": "snap-ch", "x-goog-channel-token": "snap-tok", "x-goog-resource-state": "exists" },
    });
    assert.equal(push.status, 200, await push.text());
    assert.equal((await stack.pendingAlarms()).length, 1);
    const settled = await fetch(`${FAKE_ORIGIN}/__fake/local-e2e/settle`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(settled.status, 200, await settled.clone().text());
    assert.deepEqual(await stack.pendingAlarms(), []);
  });

  it("a new launcher on the same fixture restores the cached snapshot at boot, on its seed, skipping migrations", async () => {
    await stack.stop();
    stack = null;
    const b = path.join(ROOT, "b");
    const started = Date.now();
    stack = await startLocalStack({
      env: "dev", port: PORT, fakePort: FAKE_PORT, stateDir: b, fixture: FIXTURE, snapshotsRoot: SNAPSHOTS, log: () => {},
    });
    const bootMs = Date.now() - started;
    assert.equal(stack.fixture.restored, true);
    assert.equal(typeof stack.fixture.restore_ms, "number");
    assert.equal(stack.seed, manifest.seed, "the snapshot's seed, not a fresh one");
    assert.deepEqual(deriveSecrets(stack.seed), deriveSecrets(manifest.seed));
    assert.deepEqual(d1Rows(b), snapRows);
    assert.deepEqual(await fakeStore(stack), snapStore);
    const c = await stack.clock.status();
    assert.equal(c.agree, true);
    assert.ok(Math.abs(c.now_ms - manifest.instant_ms) < TOLERANCE_MS + bootMs, `${c.now} vs ${manifest.instant}`);
    assert.equal((await fetch(`${ORIGIN}/`)).status, 200);
  });
});
