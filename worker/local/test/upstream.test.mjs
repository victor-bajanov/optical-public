// The fail-closed outbound router and the upstream host map
// (worker/local/upstream.mjs; the API mirrors calendar-mocks' F3
// createOutboundRouter so the adapter can be swapped for it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOutboundRouter, UPSTREAM_HOSTS, NOT_FETCHED_HOSTS } from "../upstream.mjs";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function recordingRouter() {
  const seen = [];
  const refusals = [];
  const fake = { handle: async (req, ctx) => { seen.push({ url: req.url, ctx }); return new Response("faked", { status: 200 }); } };
  const router = createOutboundRouter({
    hosts: Object.fromEntries(UPSTREAM_HOSTS.map((h) => [h, fake])),
    onRefuse: (r) => refusals.push(r),
  });
  return { router, seen, refusals };
}

test("a known upstream host goes to the fake, without control-plane access", async () => {
  const { router, seen } = recordingRouter();
  const res = await router(new Request("https://www.googleapis.com/calendar/v3/users/me/calendarList"));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "faked");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ctx.allowControl, false);
  assert.equal(seen[0].ctx.caller, "app");
});

for (const [url, reason] of [
  ["https://unknown-upstream.example.net/x", "unknown_host"],
  ["https://1.1.1.1/", "ip_literal"],
  ["https://127.0.0.1:18901/", "ip_literal"],
  ["https://[::1]/", "ip_literal"],
  ["http://www.googleapis.com/plain", "insecure_scheme"],
  ["https://www.googleapis.com:8443/x", "unknown_host"],
  ["https://evil.www.googleapis.com.example.net/x", "unknown_host"],
]) {
  test(`refused, logged, never faked: ${url}`, async () => {
    const { router, seen, refusals } = recordingRouter();
    const res = await router(new Request(url, { method: "POST", body: "x" }));
    assert.equal(res.status, 599);
    assert.equal((await res.json()).error, "local_e2e_outbound_refused");
    assert.equal(seen.length, 0);
    assert.equal(refusals.length, 1);
    assert.equal(refusals[0].reason, reason);
    assert.equal(refusals[0].method, "POST");
  });
}

test("a request from another realm (Miniflare's undici) is accepted", async () => {
  const { router, seen } = recordingRouter();
  const like = {
    url: "https://graph.microsoft.com/v1.0/me", method: "POST",
    headers: [["content-type", "application/json"]], arrayBuffer: async () => new TextEncoder().encode("{}").buffer,
  };
  const res = await router(like);
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "https://graph.microsoft.com/v1.0/me");
});

test("every https host the worker source names is mapped to the fake or listed as never fetched", () => {
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = path.join(d, n); statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") && files.push(p); } };
  walk(path.join(WORKER_DIR, "src"));
  const hosts = new Set(files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]+)/g)].map((m) => m[1])));
  const unknown = [...hosts].filter((h) => !UPSTREAM_HOSTS.includes(h) && !NOT_FETCHED_HOSTS.includes(h)).sort();
  assert.deepEqual(unknown, []);
  for (const h of NOT_FETCHED_HOSTS) assert.equal(UPSTREAM_HOSTS.includes(h), false, h);
});
