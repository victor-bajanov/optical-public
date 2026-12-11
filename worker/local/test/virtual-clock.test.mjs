// The in-isolate half of the virtual clock (card K1, worker/local/virtual-clock.ts,
// used by worker/local/entry.ts inside workerd): the offset Date, the Durable
// Object alarm translation, the alarm registry a jump re-arms, the scheduled
// time normalisation and the access-token cache purge. Runtime-neutral, so it
// is tested here in Node with stand-ins; the conformance test proves it in
// workerd (worker/local/conformance/clock-conformance.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createVirtualClock, installAlarmTranslation, virtualScheduledTime, purgeKvPrefix, ACCESS_TOKEN_CACHE, applyOffset,
} from "../virtual-clock.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RealDate = Date;

test("the virtual Date shifts only 'now': new Date(), Date(), Date.now()", () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 86_400_000 });
  const D = clock.Date;
  const real = RealDate.now();
  assert.ok(Math.abs(D.now() - (real + 86_400_000)) < 50);
  assert.ok(Math.abs(new D().getTime() - (real + 86_400_000)) < 50);
  assert.ok(Math.abs(RealDate.parse(D()) - (real + 86_400_000)) < 2000, D());
  assert.equal(typeof D(), "string");
  // Everything with an argument, and the statics, are the real ones.
  assert.equal(new D(0).getTime(), 0);
  assert.equal(new D("2026-11-10T00:00:00Z").toISOString(), "2026-11-10T00:00:00.000Z");
  assert.equal(new D(2026, 10, 10).getFullYear(), 2026);
  assert.equal(D.UTC(2026, 10, 10), RealDate.UTC(2026, 10, 10));
  assert.equal(D.parse("2026-11-10T00:00:00Z"), RealDate.parse("2026-11-10T00:00:00Z"));
  assert.ok(new D() instanceof RealDate);
  assert.ok(new RealDate() instanceof D);
  assert.equal(D.prototype, RealDate.prototype);
  class Sub extends D {}
  assert.ok(new Sub() instanceof Sub);
  assert.ok(Math.abs(new Sub().getTime() - (real + 86_400_000)) < 50);
});

test("the offset changes in place (no reload) and reports the previous one", () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  assert.equal(clock.offsetMs(), 0);
  assert.equal(clock.setOffsetMs(5000), 0);
  assert.equal(clock.offsetMs(), 5000);
  assert.ok(Math.abs(clock.Date.now() - RealDate.now() - 5000) < 50);
  assert.equal(clock.setOffsetMs(-1.9), 5000);
  assert.equal(clock.offsetMs(), -1);
  assert.throws(() => clock.setOffsetMs(NaN), /offset/);
  assert.throws(() => clock.setOffsetMs("5"), /offset/);
});

test("a bad boot offset is refused loudly, an absent one is 0", () => {
  assert.equal(createVirtualClock({ RealDate, initialOffsetMs: undefined }).offsetMs(), 0);
  assert.equal(createVirtualClock({ RealDate, initialOffsetMs: "-120000" }).offsetMs(), -120000);
  assert.throws(() => createVirtualClock({ RealDate, initialOffsetMs: "soon" }), /offset/);
});

/** A stand-in for workerd's DurableObjectStorage: alarms are REAL instants. */
function storageClass() {
  class Storage {
    constructor() { this.raw = null; }
    async setAlarm(t) { this.raw = Number(t); }
    async getAlarm() { return this.raw; }
    async deleteAlarm() { this.raw = null; }
  }
  return Storage;
}

test("DO alarms: set takes a virtual instant and stores the real one; get answers virtual", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: -7 * 86_400_000 });
  const s = new Storage();
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  alarms.track(s, "do-1");
  const virtualDue = clock.Date.now() + 10_000;
  await s.setAlarm(virtualDue);
  assert.equal(s.raw, virtualDue + 7 * 86_400_000, "workerd schedules on the real clock");
  assert.equal(await s.getAlarm(), virtualDue);
  await s.setAlarm(new clock.Date(virtualDue + 1));
  assert.equal(await s.getAlarm(), virtualDue + 1);
  assert.deepEqual(alarms.pending(), ["do-1"]);
  await s.deleteAlarm();
  assert.equal(await s.getAlarm(), null);
  assert.deepEqual(alarms.pending(), []);
});

test("installing twice doesn't translate twice", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 1000 });
  const first = installAlarmTranslation(Storage.prototype, clock);
  const second = installAlarmTranslation(Storage.prototype, clock);
  assert.equal(first, second);
  const s = new Storage();
  await s.setAlarm(5000);
  assert.equal(s.raw, 4000);
});

test("a jump re-arms a pending alarm so it keeps its VIRTUAL due time: forward past it fires it now", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  const s = new Storage();
  alarms.track(s, "do-1");
  const due = clock.Date.now() + 10_000;
  await s.setAlarm(due);
  const previous = clock.setOffsetMs(86_400_000);
  assert.equal(await alarms.shift(s, clock.offsetMs() - previous), true);
  assert.equal(await s.getAlarm(), due, "still due at the same virtual instant");
  assert.ok(s.raw < RealDate.now(), "now in the real past, so workerd fires it at once");
  // Backward: the real alarm moves later by the same amount.
  clock.setOffsetMs(0);
  await alarms.shift(s, -86_400_000);
  assert.equal(s.raw, due);
  // No alarm: nothing to do.
  const idle = new Storage();
  assert.equal(await alarms.shift(idle, 1000), false);
  assert.equal(idle.raw, null);
});

test("the alarm handler running clears the registry entry; re-arming inside it re-adds it", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  const s = new Storage();
  alarms.track(s, "do-1");
  await s.setAlarm(clock.Date.now() + 1);
  alarms.fired("do-1");
  assert.deepEqual(alarms.pending(), []);
  await s.setAlarm(clock.Date.now() + 1);
  assert.deepEqual(alarms.pending(), ["do-1"]);
});

test("scheduledTime is made virtual whichever host ran the cron (real under Miniflare, virtual under wrangler's /__scheduled)", () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: -3 * 86_400_000 });
  const real = RealDate.now();
  assert.ok(Math.abs(virtualScheduledTime(real, clock) - (real - 3 * 86_400_000)) < 50);
  const virtual = clock.Date.now();
  assert.equal(virtualScheduledTime(virtual, clock), virtual);
  const none = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  assert.equal(virtualScheduledTime(real, none), real);
});

test("purgeKvPrefix deletes every key under the prefix, across list pages, and nothing else", async () => {
  const keys = new Set(["idp_at:a", "idp_at:b", "idp_at:c", "login:x", "idp_access_token:legacy"]);
  const kv = {
    async list({ prefix, cursor }) {
      // Like KV's, the cursor is stable under deletes: it resumes after a key.
      const all = [...keys].filter((k) => k.startsWith(prefix) && (cursor === undefined || k > cursor)).sort();
      const page = all.slice(0, 2);
      const done = all.length <= 2;
      return { keys: page.map((name) => ({ name })), list_complete: done, cursor: done ? undefined : page[page.length - 1] };
    },
    async delete(k) { keys.delete(k); },
  };
  assert.equal(await purgeKvPrefix(kv, "idp_at:"), 3);
  assert.deepEqual([...keys].sort(), ["idp_access_token:legacy", "login:x"]);
});

test("the purged prefix is the worker's IdP access-token cache key prefix", () => {
  assert.equal(ACCESS_TOKEN_CACHE.binding, "GOOGLE_TOKEN_CACHE");
  const src = readFileSync(path.join(HERE, "../../src/auth/identity-store.ts"), "utf8");
  assert.ok(src.includes(`const ACCESS_KEY_PREFIX = ${JSON.stringify(ACCESS_TOKEN_CACHE.prefix)};`),
    "worker/src/auth/identity-store.ts renamed the cache prefix: update ACCESS_TOKEN_CACHE");
  assert.ok(src.includes(`env.${ACCESS_TOKEN_CACHE.binding}.put(await accessCacheKey(`));
});

test("applyOffset: a jump purges the token cache, then re-arms every pending alarm by the delta, and reports both", async () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const log = [];
  const r = await applyOffset(clock, 5000, {
    purge: async () => { log.push(["purge"]); return 2; },
    pending: () => ["a", "b"],
    shift: async (key, delta) => { log.push(["shift", key, delta]); return true; },
  });
  assert.deepEqual(log, [["purge"], ["shift", "a", 5000], ["shift", "b", 5000]]);
  assert.deepEqual(r, { previous_offset_ms: 0, kv_purged: 2, alarms_shifted: 2 });
  assert.equal(clock.offsetMs(), 5000);
});

test("applyOffset: the same offset again does nothing", async () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 7 });
  const r = await applyOffset(clock, 7, { purge: async () => assert.fail("purged"), pending: () => ["a"], shift: async () => assert.fail("shifted") });
  assert.deepEqual(r, { previous_offset_ms: 7, kv_purged: 0, alarms_shifted: 0 });
});

test("applyOffset: a failed purge puts the offset back and touches no alarm", async () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const shifted = [];
  await assert.rejects(applyOffset(clock, 5000, {
    purge: async () => { throw new Error("kv down"); }, pending: () => ["a"], shift: async (k, d) => { shifted.push([k, d]); return true; },
  }), /kv down/);
  assert.equal(clock.offsetMs(), 0);
  assert.deepEqual(shifted, []);
});

test("applyOffset: a failed re-arm shifts back the alarms already moved and puts the offset back", async () => {
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 100 });
  const shifts = [];
  await assert.rejects(applyOffset(clock, 600, {
    purge: async () => 0,
    pending: () => ["a", "b", "c"],
    shift: async (key, delta) => {
      shifts.push([key, delta]);
      if (key === "b" && delta > 0) throw new Error("do unreachable");
      return true;
    },
  }), /do unreachable/);
  assert.deepEqual(shifts, [["a", 500], ["b", 500], ["a", -500]]);
  assert.equal(clock.offsetMs(), 100);
});

test("a running alarm handler counts as pending until it returns, so settle() can't pass mid-replan", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  const s = new Storage();
  alarms.track(s, "do-slow");
  await s.setAlarm(clock.Date.now() + 1);
  let release;
  const gate = new Promise((r) => (release = r));
  // A slow alarm (the forced engine can solve silently for seconds).
  const run = alarms.run("do-slow", async () => {
    await gate;
    return "ran";
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(alarms.pending(), ["do-slow"], "the handler is still running");
  release();
  assert.equal(await run, "ran");
  assert.deepEqual(alarms.pending(), [], "done, and it didn't re-arm");
});

test("an alarm that re-arms itself stays pending after it returns; one that throws is no longer running", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  const s = new Storage();
  alarms.track(s, "do-rearm");
  await s.setAlarm(clock.Date.now() + 1);
  await alarms.run("do-rearm", async () => {
    // The coordinator's finally: a change landed during the resolve.
    await s.setAlarm(clock.Date.now() + 10_000);
  });
  assert.deepEqual(alarms.pending(), ["do-rearm"], "the re-arm survives the handler's end");
  await s.deleteAlarm();
  await assert.rejects(alarms.run("do-rearm", async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(alarms.pending(), []);
});

test("armed() and running() tell an alarm waiting for its time from a handler still running", async () => {
  const Storage = storageClass();
  const clock = createVirtualClock({ RealDate, initialOffsetMs: 0 });
  const alarms = installAlarmTranslation(Storage.prototype, clock);
  const s = new Storage();
  alarms.track(s, "do-split");
  await s.setAlarm(clock.Date.now() + 10_000);
  assert.deepEqual([alarms.armed(), alarms.running()], [["do-split"], []]);
  let release;
  const gate = new Promise((r) => (release = r));
  const run = alarms.run("do-split", () => gate);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([alarms.armed(), alarms.running()], [[], ["do-split"]], "a clock jump can't hurry a running handler");
  release();
  await run;
  assert.deepEqual([alarms.armed(), alarms.running()], [[], []]);
});
