// The launcher side of the virtual clock (card K1, decision L10,
// worker/local/clock.mjs): the pinned default instant, the --clock option, the
// jump bodies, the fake's clock adapter over its control plane and the one
// controller that keeps the fake and the worker on the launcher's offset.
// Fast: nothing here starts workerd.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFake } from "calendar-mocks";
import {
  PINNED_LOCAL_DATE, PINNED_LOCAL_TIME, wallTimeToEpochMs, pinnedInstantMs, parseClockOption, nextOffset, fakeSyncBody,
  fakeClockAdapter, createClockControl, clockAwareServeTarget, jumpRequestRefusal,
} from "../clock.mjs";

const REAL = Date.parse("2026-11-18T03:00:00Z"); // a Wednesday
const realNow = () => REAL;

test("the pinned default is a Tuesday, 10:00 wall time in the scheduler tz", () => {
  assert.equal(PINNED_LOCAL_TIME, "10:00");
  assert.equal(new Date(`${PINNED_LOCAL_DATE}T12:00:00Z`).getUTCDay(), 2, "a Tuesday");
  assert.equal(new Date(pinnedInstantMs("Australia/Sydney")).toISOString(), "2026-11-09T23:00:00.000Z"); // AEDT +11
  assert.equal(new Date(pinnedInstantMs("UTC")).toISOString(), "2026-11-10T10:00:00.000Z");
  assert.equal(new Date(pinnedInstantMs("America/New_York")).toISOString(), "2026-11-10T15:00:00.000Z"); // EST -5
});

test("wall time to an instant handles DST either side and refuses a bad zone", () => {
  // Sydney: AEST (+10) in June, AEDT (+11) in January.
  assert.equal(new Date(wallTimeToEpochMs("2026-06-09", "10:00", "Australia/Sydney")).toISOString(), "2026-06-09T00:00:00.000Z");
  assert.equal(new Date(wallTimeToEpochMs("2027-01-12", "10:00", "Australia/Sydney")).toISOString(), "2027-01-11T23:00:00.000Z");
  assert.equal(new Date(wallTimeToEpochMs("2026-11-10", "10:00", "Asia/Kathmandu")).toISOString(), "2026-11-10T04:15:00.000Z");
  assert.throws(() => wallTimeToEpochMs("2026-11-10", "10:00", "Not/AZone"), /time ?zone/i);
});

test("--clock: absent or 'pinned' is the pinned Tuesday, 'real' is offset 0, an instant needs a zone", () => {
  const pinned = pinnedInstantMs("Australia/Sydney");
  assert.deepEqual(parseClockOption(undefined, { tz: "Australia/Sydney", realNow }), { mode: "pinned", offsetMs: pinned - REAL });
  assert.deepEqual(parseClockOption("pinned", { tz: "Australia/Sydney", realNow }), { mode: "pinned", offsetMs: pinned - REAL });
  assert.deepEqual(parseClockOption("real", { tz: "Australia/Sydney", realNow }), { mode: "real", offsetMs: 0 });
  assert.deepEqual(parseClockOption("2027-03-02T10:00:00+11:00", { tz: "Australia/Sydney", realNow }),
    { mode: "instant", offsetMs: Date.parse("2027-03-01T23:00:00Z") - REAL });
  assert.deepEqual(parseClockOption("2027-03-01T23:00:00Z", { tz: "UTC", realNow }),
    { mode: "instant", offsetMs: Date.parse("2027-03-01T23:00:00Z") - REAL });
  // Zone-less: whose 10:00? Refused rather than read in the launcher's own zone.
  assert.throws(() => parseClockOption("2027-03-02T10:00:00", { tz: "UTC", realNow }), /zone/);
  assert.throws(() => parseClockOption("next tuesday", { tz: "UTC", realNow }), /--clock/);
  // Pinned needs the env block's zone; never the launcher machine's own.
  assert.throws(() => parseClockOption(undefined, { tz: undefined, realNow }), /SCHEDULER_TZ/);
  assert.throws(() => parseClockOption("pinned", { tz: "", realNow }), /SCHEDULER_TZ/);
});

test("a jump takes exactly one of instant or advanceMs (the fake's own body), forward or to any instant", () => {
  const at = { offsetMs: -5000, realNow };
  assert.equal(nextOffset({ advanceMs: 86_400_000 }, at), -5000 + 86_400_000);
  assert.equal(nextOffset({ advanceMs: 0 }, at), -5000);
  assert.equal(nextOffset({ instant: "2026-11-18T04:00:00Z" }, at), 3_600_000);
  assert.equal(nextOffset({ instant: REAL - 60_000 }, at), -60_000);
  for (const bad of [null, [], {}, { advanceMs: -1 }, { advanceMs: "1" }, { advanceMs: Infinity }, { instant: "2026-11-18T04:00:00" },
    { instant: "nope" }, { instant: true }, { instant: "2026-11-18T04:00:00Z", advanceMs: 1 }, { offset_ms: 5 }]) {
    assert.throws(() => nextOffset(bad, at), /invalid_clock/, JSON.stringify(bad));
  }
});

test("the fake is moved by advanceMs when the target is ahead (exact), by instant otherwise, not at all when equal", () => {
  assert.deepEqual(fakeSyncBody(-100, 900, REAL), { advanceMs: 1000 });
  assert.deepEqual(fakeSyncBody(900, -100, REAL), { instant: REAL - 100 });
  assert.equal(fakeSyncBody(5, 5, REAL), null);
});

test("fakeClockAdapter reads and moves a calendar-mocks fake through its control plane", async () => {
  const fake = createFake({ seed: "k1", modules: [] });
  const adapter = fakeClockAdapter(fake);
  assert.equal(await adapter.read(), 0);
  assert.equal(await adapter.write({ advanceMs: 7000 }), 7000);
  assert.equal(fake.clock.offsetMs, 7000);
  const back = await adapter.write({ instant: Date.now() - 3_600_000 });
  assert.ok(Math.abs(back + 3_600_000) < 50, String(back));
  // Not journaled: control calls are never data-plane traffic.
  assert.equal(fake.journal.query().length, 0);
});

test("fakeClockAdapter: an upstream with no clock (not a calendar-mocks fake) reads as null and is never sent a control call", async () => {
  let calls = 0;
  const stub = { async handle() { calls += 1; return new Response(JSON.stringify({ error: "stub_fake_unhandled" }), { status: 501 }); } };
  const adapter = fakeClockAdapter(stub);
  assert.equal(await adapter.read(), null);
  assert.equal(calls, 0, "a stub would journal the probe as an unknown call");
});

test("fakeClockAdapter: a fake WITH a clock whose control plane fails is an error, never a silent skip", async () => {
  const broken = { clock: {}, async handle() { return new Response("nope", { status: 501 }); } };
  await assert.rejects(fakeClockAdapter(broken).read(), /fake's clock.*501/);
  const throwing = { clock: {}, async handle() { throw new Error("socket closed"); } };
  await assert.rejects(fakeClockAdapter(throwing).read(), /socket closed/);
  const garbled = { clock: {}, async handle() { return new Response(JSON.stringify({ now: "x" }), { status: 200 }); } };
  await assert.rejects(fakeClockAdapter(garbled).read(), /offsetMs/);
});

function fakes({ fakeOffset = 0, failWorker = false } = {}) {
  const calls = [];
  let fo = fakeOffset;
  const fake = {
    async read() { calls.push(["fake.read"]); return fo; },
    async write(body) {
      calls.push(["fake.write", body]);
      fo = "advanceMs" in body ? fo + body.advanceMs : body.instant - REAL;
      return fo;
    },
  };
  const worker = {
    async set(offsetMs) {
      calls.push(["worker.set", offsetMs]);
      if (failWorker) throw new Error("worker down");
      return { offset_ms: offsetMs, kv_purged: 1, alarms_shifted: 0 };
    },
    async read() { return { offset_ms: 0 }; },
  };
  return { calls, fake, worker, fakeOffset: () => fo };
}

test("sync pushes the launcher's offset to the fake first, then the worker", async () => {
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: -1000, realNow, fake: f.fake, worker: f.worker });
  assert.equal(ctl.offsetMs(), -1000);
  await ctl.sync();
  assert.deepEqual(f.calls, [["fake.read"], ["fake.write", { instant: REAL - 1000 }], ["worker.set", -1000]]);
  assert.equal(ctl.nowMs(), REAL - 1000);
});

test("a jump moves the fake, then the worker, then the launcher's own offset, and reports all three", async () => {
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: f.fake, worker: f.worker });
  const r = await ctl.jump({ advanceMs: 86_400_000 });
  assert.deepEqual(f.calls.map((c) => c[0]), ["fake.read", "fake.write", "worker.set"]);
  assert.deepEqual(f.calls[1], ["fake.write", { advanceMs: 86_400_000 }]);
  assert.equal(ctl.offsetMs(), 86_400_000);
  assert.equal(r.offset_ms, 86_400_000);
  assert.equal(r.previous_offset_ms, 0);
  assert.equal(r.now, new Date(REAL + 86_400_000).toISOString());
  assert.equal(r.fake_offset_ms, 86_400_000);
  assert.deepEqual(r.worker, { offset_ms: 86_400_000, kv_purged: 1, alarms_shifted: 0 });
});

test("a backward move by instant that lands short (the fake reads real time later) is topped up to the exact offset", async () => {
  let fo = 900;
  const writes = [];
  const fake = {
    async read() { return fo; },
    async write(body) {
      writes.push(body);
      // The fake's own real clock is 3 ms on by the time it sets the instant.
      fo = "advanceMs" in body ? fo + body.advanceMs : body.instant - (REAL + 3);
      return fo;
    },
  };
  const ctl = createClockControl({ initialOffsetMs: 900, realNow, fake, worker: { async set(o) { return { offset_ms: o }; } } });
  const r = await ctl.jump({ instant: REAL - 100 });
  assert.deepEqual(writes, [{ instant: REAL - 100 }, { advanceMs: 3 }]);
  assert.equal(r.fake_offset_ms, -100);
  assert.equal(fo, -100);
});

test("a worker that applied the jump and then failed is set back to the previous offset, as is the fake", async () => {
  let workerOffset = 0;
  const sets = [];
  const worker = {
    async set(o) {
      sets.push(o);
      workerOffset = o; // applied...
      if (sets.length === 1) throw new Error("purge failed"); // ...then failed
      return { offset_ms: o };
    },
  };
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: f.fake, worker });
  await assert.rejects(ctl.jump({ advanceMs: 5000 }), /purge failed/);
  assert.deepEqual(sets, [5000, 0]);
  assert.equal(workerOffset, 0);
  assert.equal(f.fakeOffset(), 0);
  assert.equal(ctl.offsetMs(), 0);
});

test("the fake's undo lands exactly: an instant that lands short is topped up, as on the way out", async () => {
  let fo = 0;
  const fake = {
    async read() { return fo; },
    async write(body) {
      fo = "advanceMs" in body ? fo + body.advanceMs : body.instant - (REAL + 3);
      return fo;
    },
  };
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake, worker: { async set() { throw new Error("down"); } } });
  await assert.rejects(ctl.jump({ advanceMs: 60_000 }), /down/);
  assert.equal(fo, 0, "the fake is back on the launcher's offset exactly, so agree holds");
});

test("offsetAt: the new offset takes effect when the worker is told, so a line the jump itself causes is stamped with it", async () => {
  let t = REAL;
  const now = () => t;
  let seenDuringSet;
  const ctl = createClockControl({
    initialOffsetMs: 0, realNow: now, fake: { async read() { return null; } },
    worker: {
      async set(o) {
        t += 10; // an alarm the jump re-armed fires while the worker answers
        seenDuringSet = ctl.offsetAt(t);
        t += 10;
        return { offset_ms: o };
      },
    },
  });
  const before = t;
  t += 100;
  await ctl.jump({ advanceMs: 86_400_000 });
  assert.equal(seenDuringSet, 86_400_000);
  assert.equal(ctl.offsetAt(before), 0, "an earlier event keeps the offset it ran under");
  assert.equal(ctl.offsetAt(t), 86_400_000);
  assert.equal(ctl.offsetAt(), ctl.offsetMs());
});

test("offsetAt after a failed jump: the previous offset again from the failure on", async () => {
  let t = REAL;
  const ctl = createClockControl({ initialOffsetMs: 7, realNow: () => t, fake: { async read() { return null; } },
    worker: { async set(o) { t += 5; if (o !== 7) throw new Error("nope"); return { offset_ms: o }; } } });
  await assert.rejects(ctl.jump({ advanceMs: 1000 }), /nope/);
  assert.equal(ctl.offsetAt(t + 1), 7);
  assert.equal(ctl.offsetMs(), 7);
});

test("a refused jump body changes nothing anywhere", async () => {
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: f.fake, worker: f.worker });
  await assert.rejects(ctl.jump({ advanceMs: -5 }), /invalid_clock/);
  assert.deepEqual(f.calls, []);
  assert.equal(ctl.offsetMs(), 0);
});

test("when the worker can't be moved the fake is put back and the launcher's offset stays", async () => {
  const f = fakes({ failWorker: true });
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: f.fake, worker: f.worker });
  await assert.rejects(ctl.jump({ advanceMs: 1000 }), /worker down/);
  assert.equal(ctl.offsetMs(), 0);
  assert.equal(f.fakeOffset(), 0);
});

test("a fake without a clock is skipped; the worker still moves", async () => {
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: { async read() { return null; }, async write() { throw new Error("no"); } }, worker: f.worker });
  const r = await ctl.jump({ advanceMs: 10 });
  assert.equal(r.fake_offset_ms, null);
  assert.equal(ctl.offsetMs(), 10);
});

test("concurrent jumps run one at a time, in arrival order", async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const worker = {
    async set(o) { order.push(`start ${o}`); if (o === 1) await gate; order.push(`end ${o}`); return { offset_ms: o }; },
  };
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: { async read() { return null; } }, worker });
  const a = ctl.jump({ advanceMs: 1 });
  const b = ctl.jump({ advanceMs: 1 });
  await new Promise((r) => setTimeout(r, 10));
  release();
  await Promise.all([a, b]);
  assert.deepEqual(order, ["start 1", "end 1", "start 2", "end 2"]);
  assert.equal(ctl.offsetMs(), 2);
});

test("POST /__fake/clock on the fake's port becomes a launcher jump, so the worker follows; the reply is the fake's clock", async () => {
  const fake = createFake({ seed: "k1", modules: [] });
  const seen = [];
  const ctl = createClockControl({
    initialOffsetMs: 0, fake: fakeClockAdapter(fake),
    worker: { async set(o) { seen.push(o); return { offset_ms: o }; } },
  });
  const target = clockAwareServeTarget(fake, ctl);
  const res = await target.handle(new Request("http://127.0.0.1:19001/__fake/clock", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ advanceMs: 60_000 }),
  }), { allowControl: true, remoteAddress: "127.0.0.1" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.offsetMs, 60_000);
  assert.deepEqual(seen, [60_000]);
  assert.equal(ctl.offsetMs(), 60_000);
  const bad = await target.handle(new Request("http://127.0.0.1:19001/__fake/clock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ advanceMs: -1 }) }),
    { allowControl: true, remoteAddress: "127.0.0.1" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_clock");
  assert.equal(ctl.offsetMs(), 60_000);
});

test("clockAwareServeTarget passes everything else, a non-loopback Host's clock POST included, to the fake untouched", async () => {
  const fake = createFake({ seed: "k1", modules: [] });
  const ctl = createClockControl({ initialOffsetMs: 0, fake: fakeClockAdapter(fake), worker: { async set(o) { return { offset_ms: o }; } } });
  const target = clockAwareServeTarget(fake, ctl);
  const rebinding = await target.handle(new Request("http://evil.example.com/__fake/clock", { method: "POST", body: JSON.stringify({ advanceMs: 5 }) }),
    { allowControl: true, remoteAddress: "127.0.0.1" });
  assert.equal(rebinding.status, 403);
  assert.equal(ctl.offsetMs(), 0);
  const get = await target.handle(new Request("http://127.0.0.1/__fake/clock"), { allowControl: true, remoteAddress: "127.0.0.1" });
  assert.equal((await get.json()).offsetMs, 0);
  const data = await target.handle(new Request("https://www.googleapis.com/calendar/v3/users/me/calendarList"), { caller: "app" });
  assert.equal(data.status, 501);
});

const jsonPost = (url, headers = { "content-type": "application/json" }) =>
  new Request(url, { method: "POST", headers, body: JSON.stringify({ advanceMs: 1 }) });

test("jumpRequestRefusal (worker origin): JSON only (415, as the fake), and only on a loopback Host with the worker's port (403)", async () => {
  for (const host of ["127.0.0.1:19000", "localhost:19000", "[::1]:19000"]) {
    assert.equal(jumpRequestRefusal(jsonPost(`http://${host}/__local/clock`), { port: 19000 }), null, host);
  }
  assert.equal(jumpRequestRefusal(jsonPost("http://127.0.0.1:19000/__local/clock", { "content-type": "application/json; charset=utf-8" }), { port: 19000 }), null);
  for (const host of ["evil.example.com:19000", "127.0.0.1.nip.io:19000", "127.0.0.1:19001", "127.0.0.1"]) {
    const r = jumpRequestRefusal(jsonPost(`http://${host}/__local/clock`), { port: 19000 });
    assert.equal(r?.status, 403, host);
    assert.equal((await r.json()).error, "local_e2e_clock_forbidden");
  }
  for (const headers of [{ "content-type": "text/plain" }, { "content-type": "application/x-www-form-urlencoded" }, {}]) {
    const r = jumpRequestRefusal(jsonPost("http://127.0.0.1:19000/__local/clock", headers), { port: 19000 });
    assert.equal(r?.status, 415, JSON.stringify(headers));
    assert.equal((await r.json()).error, "unsupported_media_type");
  }
});

test("POST /__fake/clock that isn't JSON is 415 on the fake's port too, and moves nothing", async () => {
  const fake = createFake({ seed: "k1", modules: [] });
  const ctl = createClockControl({ initialOffsetMs: 0, fake: fakeClockAdapter(fake), worker: { async set(o) { return { offset_ms: o }; } } });
  const target = clockAwareServeTarget(fake, ctl);
  const r = await target.handle(jsonPost("http://127.0.0.1:19001/__fake/clock", { "content-type": "text/plain" }), { allowControl: true, remoteAddress: "127.0.0.1" });
  assert.equal(r.status, 415);
  assert.equal(ctl.offsetMs(), 0);
  assert.equal(fake.clock.offsetMs, 0);
});

test("jumpStopped moves the fake and the launcher's offset with the worker down, never the worker", async () => {
  const f = fakes();
  const ctl = createClockControl({ initialOffsetMs: 0, realNow, fake: f.fake, worker: f.worker });
  const r = await ctl.jumpStopped({ instant: REAL - 5000 });
  assert.deepEqual(f.calls.map((c) => c[0]), ["fake.read", "fake.write"], "a stopped worker is told at its next start (boot binding + sync)");
  assert.equal(ctl.offsetMs(), -5000);
  assert.equal(r.offset_ms, -5000);
  assert.equal(f.fakeOffset(), -5000);
  // The next start's sync pushes the new offset to the worker.
  f.calls.length = 0;
  await ctl.sync();
  assert.deepEqual(f.calls.at(-1), ["worker.set", -5000]);
});
