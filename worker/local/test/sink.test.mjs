// The JSONL log sink in `wrangler tail --format json` shape
// (contract: bin/_smoke_lib.py, "The local stack's log sink").
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJsonlSink } from "../sink.mjs";

const item = (extra = {}) => ({
  scriptName: null, outcome: "ok", eventTimestamp: 1000, exceptions: [],
  logs: [{ message: ["hello", { a: 1 }], level: "log", timestamp: 1001 }],
  event: { request: { url: "http://127.0.0.1:18901/", method: "GET" } }, ...extra,
});

test("one newline-terminated JSON line per trace item, scriptName filled", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "w1-sink-")), "worker-log.jsonl");
  const sink = createJsonlSink(file, { scriptName: "weekly-scheduling-assistant-dev" });
  sink([item(), item({ event: { cron: "0 4 * * *", scheduledTime: 5 } })]);
  const text = readFileSync(file, "utf8");
  assert.ok(text.endsWith("\n"));
  const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].scriptName, "weekly-scheduling-assistant-dev");
  assert.deepEqual(lines[0].logs[0].message, ["hello", { a: 1 }]);
  assert.equal(lines[1].event.cron, "0 4 * * *");
  assert.equal(lines[0].eventTimestamp, 1000);
});

test("a scriptName the runtime gave is kept", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "w1-sink-")), "worker-log.jsonl");
  createJsonlSink(file, { scriptName: "x" })([item({ scriptName: "given" })]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).scriptName, "given");
});

test("the clock hook shifts eventTimestamp and log timestamps (K1 sets it; default 0)", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "w1-sink-")), "worker-log.jsonl");
  createJsonlSink(file, { scriptName: "x", clockOffsetMs: () => 500 })([item()]);
  const rec = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(rec.eventTimestamp, 1500);
  assert.equal(rec.logs[0].timestamp, 1501);
});

test("the clock hook is asked for the offset in effect at each runtime timestamp (a jump between them)", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "w1-sink-")), "worker-log.jsonl");
  // Offset 500 before real time 1001, 9000 from it on.
  createJsonlSink(file, { scriptName: "x", clockOffsetMs: (t) => (t >= 1001 ? 9000 : 500) })([item()]);
  const rec = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(rec.eventTimestamp, 1500);
  assert.equal(rec.logs[0].timestamp, 10001);
});

test("delayMs holds each batch back, as live tail delivery lags the invocation; order is kept", async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "w1-sink-")), "worker-log.jsonl");
  const sink = createJsonlSink(file, { scriptName: "x", delayMs: 60 });
  sink([item({ eventTimestamp: 1 })]);
  sink([item({ eventTimestamp: 2 })]);
  assert.equal(existsSync(file) ? readFileSync(file, "utf8") : "", "");
  await new Promise((r) => setTimeout(r, 150));
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.eventTimestamp), [1, 2]);
});
