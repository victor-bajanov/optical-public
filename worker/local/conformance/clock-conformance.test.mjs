// Clock conformance test (card K1, decision L10; plan
// internal design notes, "S1 findings" and "S0 findings",
// "Decided by coordinator"): the REAL worker on [env.dev], bundled from the
// virtual-clock wrapper (worker/local/entry.ts), under the launcher, with a
// stub fake that judges token expiry on the virtual clock (clock-fake.mjs).
//
// Rows: every clock the worker has (request handler, timer, waitUntil, the
// ResolveCoordinator DO, EngineRpc over the ENGINE_RPC self-binding,
// scheduled) agrees with the launcher and the fake, at the pinned start and
// after each jump; DO alarms are translated, and a forward jump fires one that
// became due; a jump purges the IdP access-token cache so the next provider
// call presents no expired token; POST /__fake/clock moves the worker too.
//
// Run with `npm run test:local-conformance` (run.mjs: cold, inside the
// no-egress sandbox). Ports 19000-19001 (LOCAL_E2E_CONFORMANCE_PORT_BASE moves
// them; ports.mjs). Not part of test:ci.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { startLocalStack, wranglerCli, WORKER_DIR, LOG_SINK_NAME } from "../launch.mjs";
import { pinnedInstantMs } from "../clock.mjs";
import { approve } from "./stub-fake.mjs";
import { createClockFake } from "./clock-fake.mjs";
import { conformancePorts } from "./ports.mjs";

// 19000-19001 unless LOCAL_E2E_CONFORMANCE_PORT_BASE moves them (ports.mjs).
const { port: PORT, fakePort: FAKE_PORT } = conformancePorts().clock;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const FAKE_ORIGIN = `http://127.0.0.1:${FAKE_PORT}`;
const STATE = path.join(WORKER_DIR, ".local-e2e", `clock-conformance-${process.pid}`);
const REDIRECT_URI = "http://localhost:19099/callback";
const GA = { email: "ga@example.test", googleId: "100000000000000000001" };
const DAY = 86_400_000;
/** How far two clocks may disagree: one request's own latency. */
const TOLERANCE_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const upstream = createClockFake();
const journal = upstream.journal;
const mark = () => journal.length;
const since = (m) => journal.slice(m);
const brief = (es) => es.map((e) => `${e.status} ${e.method} ${e.host}${e.path}${e.grant_type ? ` (${e.grant_type})` : ""}${e.expired ? " EXPIRED" : ""}`).join("\n");

function sinkRecords() {
  const file = path.join(STATE, LOG_SINK_NAME);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
/** The structured argument of every sink log line whose first word is `event`. */
function sinkEvents(event) {
  const out = [];
  for (const r of sinkRecords()) {
    for (const l of r.logs ?? []) {
      const m = Array.isArray(l.message) ? l.message : [l.message];
      if (m[0] === event) out.push({ ...(m[1] ?? {}), _timestamp: l.timestamp });
    }
  }
  return out;
}

function d1(sql) {
  return JSON.parse(wranglerCli(["d1", "execute", "DB", "--local", "--persist-to", STATE, "--env", "dev", "--json", "--command", sql]))[0].results;
}

async function http(method, p, { bearer, body, headers = {}, form, origin = ORIGIN } = {}) {
  const h = { ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  let b;
  if (form) {
    h["content-type"] = "application/x-www-form-urlencoded";
    b = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    h["content-type"] = "application/json";
    b = JSON.stringify(body);
  }
  const res = await fetch(origin + p, { method, headers: h, body: b, redirect: "manual" });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json };
}

/** A POST with headers fetch() won't let us forge (Host). */
function rawPost(port, p, headers, body) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: p, method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function waitFor(pred, ms, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(step);
  }
  return false;
}

async function signIn(account) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code", client_id: "clock-cli", redirect_uri: REDIRECT_URI, code_challenge: challenge,
    code_challenge_method: "S256", scope: "scheduler:read scheduler:write", state: "cs", provider: "google",
  });
  const a = await http("GET", `/oauth/authorize?${q}`);
  assert.equal(a.status, 302, a.text.slice(0, 300));
  const idpUrl = a.headers.get("location");
  const cookie = a.headers.get("set-cookie").split(";")[0];
  const code = approve(idpUrl, account);
  const cb = await http("GET", `/auth/callback?code=${code}&state=${new URL(idpUrl).searchParams.get("state")}`, { headers: { cookie } });
  assert.equal(cb.status, 302, cb.text.slice(0, 300));
  const back = new URL(cb.headers.get("location"));
  const tok = await http("POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code: back.searchParams.get("code"), client_id: "clock-cli", redirect_uri: REDIRECT_URI, code_verifier: verifier },
  });
  assert.equal(tok.status, 200, tok.text);
  return { bearer: tok.json.access_token, refresh: tok.json.refresh_token };
}

async function refreshBearer(session) {
  const tok = await http("POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: session.refresh, client_id: "clock-cli" } });
  assert.equal(tok.status, 200, tok.text);
  return { bearer: tok.json.access_token, refresh: tok.json.refresh_token };
}

/** This week on the virtual clock: yesterday to six days on. */
function virtualWindow() {
  const now = stack.clock.nowMs();
  return { window_start: new Date(now - DAY).toISOString(), window_end: new Date(now + 6 * DAY).toISOString() };
}

function sandboxCheck() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "192.0.2.1", port: 443 });
    const done = (r) => { sock.destroy(); resolve(r); };
    sock.setTimeout(2000, () => done({ refused_by_os: false, code: "timeout" }));
    sock.on("connect", () => done({ refused_by_os: false, code: "connected" }));
    sock.on("error", (e) => done({ refused_by_os: e.code === "EPERM", code: e.code }));
  });
}

/** Every clock in one request, each compared with the launcher's virtual now. */
async function assertAllClocksAgree(label) {
  const before = stack.clock.nowMs();
  const tag = `${label}-${randomBytes(4).toString("hex")}`;
  const p = await http("GET", `/__local/clock/probe?tag=${encodeURIComponent(tag)}`);
  const after = stack.clock.nowMs();
  assert.equal(p.status, 200, p.text);
  const w = p.json.worker;
  assert.equal(w.offset_ms, stack.clock.offsetMs(), `${label}: worker offset`);
  assert.equal(p.json.fake_offset_ms, stack.clock.offsetMs(), `${label}: fake offset`);
  const within = (v, what) => assert.ok(v >= before - TOLERANCE_MS && v <= after + TOLERANCE_MS,
    `${label}: ${what} ${new Date(v).toISOString()} not within [${new Date(before).toISOString()}, ${new Date(after).toISOString()}]`);
  within(w.main_ms, "request handler");
  within(w.timer_ms, "setTimeout callback");
  within(w.do.now_ms, "ResolveCoordinator DO");
  assert.ok(w.rpc, "ENGINE_RPC is bound in [env.dev]");
  within(w.rpc.now_ms, "EngineRpc over ENGINE_RPC");
  assert.equal(w.do.offset_ms, stack.clock.offsetMs());
  assert.equal(w.rpc.offset_ms, stack.clock.offsetMs());
  within(upstream.clock.now(), "fake");
  assert.ok(await waitFor(() => sinkEvents("local_e2e_clock_probe").some((e) => e.tag === tag), 5000), `${label}: waitUntil line`);
  const wu = sinkEvents("local_e2e_clock_probe").find((e) => e.tag === tag);
  within(wu.now_ms, "waitUntil continuation");
  // The sink shifts runtime timestamps by the offset, so harness time filters line up.
  within(wu._timestamp, "sink timestamp");
  const s = await http("GET", "/__local/clock");
  assert.equal(s.json.agree, true, JSON.stringify(s.json));
}

let stack;

describe("virtual clock conformance against the real [env.dev] worker", { concurrency: false }, () => {
  let session;
  let accountEmail;

  before(async () => {
    if (process.env.LOCAL_E2E_EGRESS_SANDBOX !== "none") {
      const check = await sandboxCheck();
      assert.equal(check.refused_by_os, true, `not inside the no-egress sandbox (connect gave ${check.code}); run npm run test:local-conformance`);
    }
    rmSync(STATE, { recursive: true, force: true });
    // No `clock`: the default is the pinned Tuesday.
    stack = await startLocalStack({ env: "dev", port: PORT, fakePort: FAKE_PORT, stateDir: STATE, seed: "clock", upstream, log: () => {} });
    d1(`INSERT INTO oauth_clients (id, name, type, redirect_uris, allowed_scopes, created_at) VALUES
      ('clock-cli','clock conformance','pkce','["${REDIRECT_URI}"]','scheduler:read scheduler:write','${new Date(stack.clock.nowMs()).toISOString()}')`);
  });
  after(async () => {
    await stack?.stop();
    if (!process.env.LOCAL_E2E_KEEP_STATE) rmSync(STATE, { recursive: true, force: true });
  });

  it("starts on the pinned Tuesday 10:00 Sydney, and the worker, the fake and the launcher agree", async () => {
    const pinned = pinnedInstantMs("Australia/Sydney");
    const s = await http("GET", "/__local/clock");
    assert.equal(s.status, 200, s.text);
    assert.equal(s.json.start, "pinned");
    assert.equal(s.json.agree, true, s.text);
    // Ticking since the launcher started (bundle, migrations, boot): minutes at most.
    assert.ok(s.json.now_ms >= pinned && s.json.now_ms < pinned + 5 * 60_000, s.json.now);
    assert.equal(new Date(s.json.now_ms).toLocaleDateString("en-AU", { timeZone: "Australia/Sydney", weekday: "long" }), "Tuesday");
    const fakeClock = await (await fetch(`${FAKE_ORIGIN}/__fake/clock`)).json();
    assert.equal(fakeClock.offsetMs, s.json.offset_ms);
    await assertAllClocksAgree("start");
  });

  it("the worker's own D1 stamps are virtual: the bearer's expiry, the plan's created_at", async () => {
    session = await signIn(GA);
    [{ account_email: accountEmail }] = d1(`SELECT account_email FROM identity_tokens WHERE login_email='${GA.email}'`);
    // The access token's 1 h and the refresh token's 90 d, both off virtual now.
    const exps = d1("SELECT expires_at FROM oauth_tokens WHERE expires_at IS NOT NULL").map((r) => Date.parse(r.expires_at));
    const now = stack.clock.nowMs();
    assert.ok(exps.some((e) => Math.abs(e - (now + 3600_000)) < 60_000), `no bearer expiring 1 h after virtual now ${new Date(now).toISOString()}: ${exps.map((e) => new Date(e).toISOString())}`);
    assert.ok(exps.every((e) => e > now), "every token is still live on the virtual clock");
    const task = await http("POST", "/v1/tasks", { bearer: session.bearer, body: { title: "clock task", context: "deep", priority: 50, duration_minutes: 60 } });
    assert.ok(task.status < 300, task.text);
    const res = await http("POST", "/v1/resolve", { bearer: session.bearer, body: virtualWindow() });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    const [plan] = d1(`SELECT created_at FROM proposed_plans WHERE plan_hash='${res.json.plan_hash}'`);
    assert.ok(Math.abs(Date.parse(plan.created_at) - stack.clock.nowMs()) < 60_000, plan.created_at);
  });

  it("scheduled: the cron handler's Date and its scheduledTime are virtual", async () => {
    const cron = "*/5 * * * *";
    const before = sinkEvents("local_e2e_clock_scheduled").length;
    const s = await http("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}`);
    assert.equal(s.status, 200);
    assert.ok(await waitFor(() => sinkEvents("local_e2e_clock_scheduled").length > before, 10_000));
    const ev = sinkEvents("local_e2e_clock_scheduled").at(-1);
    assert.equal(ev.cron, cron);
    assert.equal(ev.offset_ms, stack.clock.offsetMs());
    assert.ok(Math.abs(ev.now_ms - stack.clock.nowMs()) < 10_000, JSON.stringify(ev));
    assert.ok(Math.abs(ev.scheduled_time_ms - ev.now_ms) < 5000, `scheduledTime ${ev.scheduled_time_ms} vs now ${ev.now_ms}`);
  });

  it("a jump of +1 day purges the IdP token cache: the next provider call refreshes, and no expired token is presented", async () => {
    const m = mark();
    const j = await http("POST", "/__local/clock", { body: { advanceMs: DAY } });
    assert.equal(j.status, 200, j.text);
    assert.equal(j.json.offset_ms, j.json.previous_offset_ms + DAY);
    await assertAllClocksAgree("after +1d");
    // The 1 h bearer from "yesterday" is expired on the virtual clock (S1).
    assert.equal((await http("GET", "/v1/whoami", { bearer: session.bearer })).status, 401);
    session = await refreshBearer(session);
    const res = await http("POST", "/v1/resolve", { bearer: session.bearer, body: virtualWindow() });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    const calls = since(m);
    assert.deepEqual(calls.filter((e) => e.expired), [], `an expired IdP token was presented after the jump:\n${brief(calls)}`);
    const firstBearer = calls.findIndex((e) => e.bearer);
    const refresh = calls.findIndex((e) => e.grant_type === "refresh_token");
    assert.ok(refresh >= 0 && refresh < firstBearer, `no refresh before the first provider call:\n${brief(calls)}`);
    assert.ok(calls.some((e) => e.path.includes("/events") && e.status === 200), brief(calls));
    assert.ok(j.json.worker.kv_purged >= 1, JSON.stringify(j.json));
  });

  it("DO alarms are translated: the 10 s debounce holds on the virtual clock, and a forward jump fires it at once", async () => {
    const [sync] = d1(`SELECT channel_id, channel_token FROM calendar_sync WHERE owner_subject='${accountEmail}'`);
    const fired = () => sinkEvents("resolve_coordinator_fired").length;
    const firedBefore = fired();
    const wh = await http("POST", "/v1/webhook/google-calendar", {
      headers: { "x-goog-channel-id": sync.channel_id, "x-goog-channel-token": sync.channel_token, "x-goog-resource-state": "exists" },
    });
    assert.ok(wh.status < 300, wh.text);
    assert.ok(await waitFor(() => sinkEvents("resolve_coordinator_scheduled").length > 0, 5000), "the webhook armed the DO");
    const probe = await http("GET", `/__local/clock/probe?owner=${encodeURIComponent(accountEmail)}`);
    const { do: d } = probe.json.worker;
    assert.ok(d.alarm_ms !== null, JSON.stringify(d));
    // getAlarm answers virtual: due 10 s after the virtual arming.
    assert.ok(d.alarm_ms - d.now_ms > 7000 && d.alarm_ms - d.now_ms <= 10_000, `alarm in ${d.alarm_ms - d.now_ms} ms`);
    // Untranslated, a past virtual alarm fires in 1 ms (S1): here it waits.
    await sleep(2500);
    assert.equal(fired(), firedBefore, "the debounce fired early: the alarm wasn't translated");
    const m = mark();
    const jumpAt = Date.now();
    const j = await http("POST", "/__local/clock", { body: { advanceMs: DAY } });
    assert.equal(j.status, 200, j.text);
    assert.ok(await waitFor(() => fired() > firedBefore, 4000), "a forward jump past the alarm fires it now, not at its old real time");
    assert.ok(Date.now() - jumpAt < 5500, "fired before the original 10 s debounce would have");
    assert.ok(j.json.worker.alarms_shifted >= 1, JSON.stringify(j.json));
    assert.deepEqual(since(m).filter((e) => e.expired), [], `the replan presented an expired token:\n${brief(since(m))}`);
    // The alarm the jump fired ran on the NEW clock, and the sink stamps its
    // lines with the offset in effect when they ran, not when they arrived.
    const line = sinkEvents("resolve_coordinator_fired").at(-1);
    assert.ok(Math.abs(line._timestamp - stack.clock.nowMs()) < 30_000,
      `the fired line is stamped ${new Date(line._timestamp).toISOString()}, virtual now ${new Date(stack.clock.nowMs()).toISOString()}`);
    await assertAllClocksAgree("after alarm jump");
  });

  it("POST /__fake/clock on the fake's port is the same jump: the worker and the launcher follow", async () => {
    const before = stack.clock.offsetMs();
    const r = await fetch(`${FAKE_ORIGIN}/__fake/clock`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ advanceMs: 3_600_000 }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).offsetMs, before + 3_600_000);
    assert.equal(stack.clock.offsetMs(), before + 3_600_000);
    await assertAllClocksAgree("after fake-port jump");
  });

  it("a backward jump to an instant puts every clock there; a refused body moves nothing", async () => {
    const target = pinnedInstantMs("Australia/Sydney");
    const j = await http("POST", "/__local/clock", { body: { instant: new Date(target).toISOString() } });
    assert.equal(j.status, 200, j.text);
    assert.ok(Math.abs(stack.clock.nowMs() - target) < 5000);
    await assertAllClocksAgree("after backward jump");
    const offset = stack.clock.offsetMs();
    for (const bad of [{ advanceMs: -1 }, { instant: "2026-11-10T10:00:00" }, { offset_ms: 0 }]) {
      const r = await http("POST", "/__local/clock", { body: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.error, "invalid_clock");
    }
    assert.equal(stack.clock.offsetMs(), offset);
    assert.equal((await http("GET", "/__local/clock")).json.agree, true);
  });

  it("a cross-site jump is refused on the worker origin: a non-loopback Host (DNS rebinding) is 403, a non-JSON body 415", async () => {
    const offset = stack.clock.offsetMs();
    const body = JSON.stringify({ advanceMs: DAY });
    for (const [host, type, status] of [
      [`rebind.example.com:${PORT}`, "application/json", 403],
      [`127.0.0.1:${PORT}`, "text/plain", 415],
      [`127.0.0.1:${PORT}`, "application/x-www-form-urlencoded", 415],
    ]) {
      const r = await rawPost(PORT, "/__local/clock", { host, "content-type": type }, body);
      assert.equal(r.status, status, `${host} ${type}: ${r.text}`);
    }
    const fakeSide = await fetch(`${FAKE_ORIGIN}/__fake/clock`, { method: "POST", headers: { "content-type": "text/plain" }, body });
    assert.equal(fakeSide.status, 415);
    assert.equal(stack.clock.offsetMs(), offset, "nothing moved");
    // The genuine request still works.
    const ok = await rawPost(PORT, "/__local/clock", { host: `localhost:${PORT}`, "content-type": "application/json" }, JSON.stringify({ advanceMs: 0 }));
    assert.equal(ok.status, 200, ok.text);
  });

  it("the wrapper's own /__local/clock refuses a request without the run's key", async () => {
    const w = await stack.mf.getWorker(stack.scriptName);
    const r = await w.fetch("http://127.0.0.1/__local/clock", { method: "POST", body: JSON.stringify({ offset_ms: 0 }) });
    assert.equal(r.status, 403);
    assert.notEqual(stack.clock.offsetMs(), 0);
  });
});
