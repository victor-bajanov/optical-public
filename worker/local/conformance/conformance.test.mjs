// Runtime conformance test for the local e2e launcher (card W1): the S0 table
// (internal design notes, "S0 in detail" and "S0
// findings") as a permanent test. The REAL worker on [env.dev] runs under the
// launcher with a stub fake upstream; every fetch origin is driven through a
// real route and must show up in the journal of the router, and the unknown
// host must be refused. Bumping wrangler means re-running this (UPGRADE_CHECK
// in versions.mjs).
//
// Run it with `npm run test:local-conformance` (run.mjs), which runs it from
// cold (no cf.json cache) inside the no-egress sandbox and checks afterwards
// that no cf.json cache appeared. Ports 18900-18911 (LOCAL_E2E_CONFORMANCE_PORT_BASE
// moves them; ports.mjs). Not part of test:ci (it
// boots workerd, applies every migration and waits out real DO alarms).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalStack, wranglerCli, WORKER_DIR, LOG_SINK_NAME, OUTBOUND_LOG_NAME } from "../launch.mjs";
import { SECRET_NAMES } from "../overrides.mjs";
import { pinnedInstantMs } from "../clock.mjs";
import { handle as stubHandle, approve, switches, addBusyOverFirstEvent } from "./stub-fake.mjs";
import { UPSTREAM_HOSTS } from "../upstream.mjs";
import { conformancePorts } from "./ports.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 18900-18911 unless LOCAL_E2E_CONFORMANCE_PORT_BASE moves them (ports.mjs).
const { port: PORT, fakePort: FAKE_PORT, cliPort: CLI_PORT, cliFakePort: CLI_FAKE_PORT } = conformancePorts().w1;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const STATE = path.join(WORKER_DIR, ".local-e2e", `conformance-${process.pid}`);
const CLI_STATE = path.join(WORKER_DIR, ".local-e2e", `conformance-cli-${process.pid}`);
const REDIRECT_URI = "http://localhost:18999/callback";

const GA = { email: "ga@example.test", googleId: "100000000000000000001" };
const GB = { email: "gb@example.test", googleId: "100000000000000000002" };
const MA = { email: "ma@example.test", oid: "00000000-0000-4000-8000-0000000000a1" };

/** Feature flags the rows need on top of [env.dev] and the override list. */
const FLAGS = {
  MS_PROVIDER_ENABLED: "true",
  MEETING_FIND_FANOUT: "true",
  SYSTEM_MAIL_ENABLED: "true",
  SYSTEM_MAIL_FROM: "noreply@example.test",
  UPSTREAM_REVOKE_ENABLED: "true",
  SELF_SERVE_DELETE_ENABLED: "true",
  AGENT_CONFIRM_CLIENT_IDS: "conformance-cli-gated",
  WEEKLY_CRON_ENABLED: "true",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- The journal: every call the router routed to the stub, or refused ------
const journal = [];
const refused = [];
const upstream = {
  async handle(request) {
    const url = new URL(request.url);
    const entry = { seq: journal.length + 1, t: Date.now(), method: request.method, host: url.hostname, path: url.pathname, outcome: "fake" };
    if (request.method === "POST" && /token$/.test(url.pathname)) {
      try {
        entry.grant_type = new URLSearchParams(await request.clone().text()).get("grant_type");
      } catch { /* not a form */ }
    }
    journal.push(entry);
    const res = await stubHandle(request);
    entry.status = res.status;
    entry.done = Date.now();
    return res;
  },
};
const onRefuse = (r) => {
  const host = r.host.replace(/:\d+$/, "");
  refused.push(r);
  journal.push({ seq: journal.length + 1, t: Date.now(), method: r.method, host, path: r.url ? new URL(r.url).pathname : "", outcome: "refused", status: 599, reason: r.reason });
};
const mark = () => journal.length;
const since = (m) => journal.slice(m);
const brief = (es) => es.map((e) => `${e.outcome}:${e.status} ${e.method} ${e.host}${e.path}${e.grant_type ? ` (${e.grant_type})` : ""}`).join("\n");

function sinkRecords(state = STATE) {
  const file = path.join(state, LOG_SINK_NAME);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const sinkLogsMatching = (re) => sinkRecords().filter((it) => (it.logs ?? []).some((l) => re.test(JSON.stringify(l.message))));

function d1(sql, state = STATE) {
  return JSON.parse(wranglerCli(["d1", "execute", "DB", "--local", "--persist-to", state, "--env", "dev", "--json", "--command", sql]))[0].results;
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
  return { status: res.status, headers: res.headers, text, json, t: Date.now() };
}

async function waitFor(pred, ms = 20000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(step);
  }
  return false;
}

/** Headless sign-in: /oauth/authorize -> stub IdP approves -> /auth/callback -> /oauth/token. */
async function signIn(account, provider, clientId = "conformance-cli", scope = "scheduler:read scheduler:write calendar:raw-token") {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI,
    code_challenge: challenge, code_challenge_method: "S256", scope, state: "cs", provider,
  });
  const a = await http("GET", `/oauth/authorize?${q}`);
  if (a.status !== 302) throw new Error(`authorize ${a.status} ${a.text.slice(0, 300)}`);
  const idpUrl = a.headers.get("location");
  // The __Host- nonce cookie is Secure; carry it by hand over http.
  const cookie = a.headers.get("set-cookie").split(";")[0];
  const code = approve(idpUrl, account);
  const cbMark = mark();
  const cb = await http("GET", `/auth/callback?code=${code}&state=${new URL(idpUrl).searchParams.get("state")}`, { headers: { cookie } });
  if (cb.status !== 302) throw new Error(`callback ${cb.status} ${cb.text.slice(0, 400)}`);
  const back = new URL(cb.headers.get("location"));
  if (!back.searchParams.get("code")) throw new Error(`callback refused: ${back}`);
  const tok = await http("POST", "/oauth/token", {
    form: { grant_type: "authorization_code", code: back.searchParams.get("code"), client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier },
  });
  if (tok.status !== 200) throw new Error(`token ${tok.status} ${tok.text}`);
  return { bearer: tok.json.access_token, callbackAt: cb.t, cbMark };
}

function window7d() {
  const now = Date.now();
  return { window_start: new Date(now - 864e5).toISOString(), window_end: new Date(now + 6 * 864e5).toISOString() };
}

/** The no-egress check proves itself: a non-loopback connect must be refused
 *  by the OS (EPERM). TEST-NET-1, so an unsandboxed attempt reaches nobody. */
function sandboxCheck() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "192.0.2.1", port: 443 });
    const done = (r) => { sock.destroy(); resolve(r); };
    sock.setTimeout(2000, () => done({ refused_by_os: false, code: "timeout" }));
    sock.on("connect", () => done({ refused_by_os: false, code: "connected" }));
    sock.on("error", (e) => done({ refused_by_os: e.code === "EPERM", code: e.code }));
  });
}

let stack;

describe("runtime conformance: the S0 table against the real [env.dev] worker", { concurrency: false }, () => {
  before(async () => {
    if (process.env.LOCAL_E2E_EGRESS_SANDBOX !== "none") {
      const check = await sandboxCheck();
      assert.equal(check.refused_by_os, true, `not inside the no-egress sandbox (connect gave ${check.code}); run npm run test:local-conformance`);
    }
    rmSync(STATE, { recursive: true, force: true });
    stack = await startLocalStack({
      env: "dev", port: PORT, fakePort: FAKE_PORT, stateDir: STATE, seed: "conformance", flags: FLAGS,
      // Real time: the stub fake and several rows here (window7d, the 4 AM
      // cron's channel expiry) take "now" from Node's own clock. The virtual
      // clock has its own test (clock-conformance.test.mjs).
      clock: "real",
      upstream, onRefuse, log: () => {},
      extraWorkers: [{
        name: "conformance-aux", modules: true, scriptPath: path.join(HERE, "aux-worker.mjs"),
        compatibilityDate: "2025-03-28", compatibilityFlags: ["nodejs_compat"], durableObjects: { PROBE: "AlarmProbe" },
      }],
    });
    d1(`INSERT INTO oauth_clients (id, name, type, redirect_uris, allowed_scopes, created_at) VALUES
      ('conformance-cli','conformance','pkce','["${REDIRECT_URI}"]','scheduler:read scheduler:write calendar:raw-token',datetime('now')),
      ('conformance-cli-gated','conformance gated','pkce','["${REDIRECT_URI}"]','scheduler:read scheduler:write',datetime('now'))`);
  });
  after(async () => {
    await stack?.stop();
    if (!process.env.LOCAL_E2E_KEEP_STATE) rmSync(STATE, { recursive: true, force: true });
  });

  let ga, gb, ma, plan;

  it("launcher: /__local/health and /__local/vars on the worker origin", async () => {
    const h = await http("GET", "/__local/health");
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.script_name, "weekly-scheduling-assistant-dev");
    assert.equal(h.json.wrangler, "4.92.0");
    const v = await http("GET", "/__local/vars");
    assert.equal(v.status, 200);
    assert.equal(v.json.success, true);
    const plain = Object.fromEntries(v.json.result.bindings.filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));
    assert.equal(plain.OAUTH_ISSUER, ORIGIN);
    assert.equal(plain.SOLVER_ENGINE, "worker");
    assert.equal(plain.MS_PROVIDER_ENABLED, "true");
    const secrets = v.json.result.bindings.filter((b) => b.type === "secret_text");
    assert.deepEqual(secrets.map((b) => b.name).sort(), [...SECRET_NAMES].sort());
    assert.ok(secrets.every((b) => !("text" in b)));
    assert.equal((await http("GET", "/__local/nope")).status, 404);
  });

  it("launcher: the fake is served on its own port, upstream hosts under /<host>/...", async () => {
    const r = await fetch(`http://127.0.0.1:${FAKE_PORT}/www.googleapis.com/calendar/v3/calendars/primary/events`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).kind, "calendar#events");
  });

  it("no real provider host reaches a browser: /oauth/authorize for Google and Microsoft (and the chooser) stay on loopback", async () => {
    // 2026-11-18: a browser sent to a local worker's /oauth/authorize
    // followed its 302 to the real accounts.google.com. Locally the IdP
    // redirect names the fake (worker/local/idp-redirect.ts); no real
    // provider host may appear as a URL in any header or the body. (OAuth
    // scope strings ride percent-encoded in the query: identifiers, not
    // navigation, and the fake expects them verbatim.)
    const real = [...new Set([...UPSTREAM_HOSTS, "accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com",
      "login.microsoftonline.com", "graph.microsoft.com"])];
    const leaks = (r) => {
      const found = [];
      for (const [k, v] of r.headers) for (const h of real) if (v.toLowerCase().includes(`//${h}`)) found.push(`${k}: ${h}`);
      for (const h of real) if (r.text.toLowerCase().includes(`//${h}`)) found.push(`body: ${h}`);
      return found;
    };
    const base = { response_type: "code", client_id: "conformance-cli", redirect_uri: REDIRECT_URI, code_challenge: "c".repeat(43),
      code_challenge_method: "S256", scope: "scheduler:read", state: "leak-check" };
    for (const [provider, idpHost, idpPath] of [["google", "accounts.google.com", "/o/oauth2/v2/auth"],
      ["microsoft", "login.microsoftonline.com", "/common/oauth2/v2.0/authorize"]]) {
      const r = await http("GET", `/oauth/authorize?${new URLSearchParams({ ...base, provider })}`);
      assert.equal(r.status, 302, `${provider}: ${r.text.slice(0, 300)}`);
      const loc = new URL(r.headers.get("location"));
      assert.equal(loc.origin, `http://127.0.0.1:${FAKE_PORT}`, `${provider} authorize left loopback: ${loc}`);
      assert.ok(loc.pathname.startsWith(`/${idpHost}`), `${provider}: ${loc.pathname}`);
      assert.ok(loc.pathname.endsWith(idpPath), `${provider}: ${loc.pathname}`);
      assert.deepEqual(leaks(r), [], `${provider}: a real provider host reached the browser`);
    }
    const chooser = await http("GET", `/oauth/authorize?${new URLSearchParams(base)}`);
    assert.equal(chooser.status, 200, chooser.text.slice(0, 300));
    assert.deepEqual(leaks(chooser), [], "the provider chooser names a real provider host");
  });

  it("identity: Google /auth/callback token exchange + userinfo; waitUntil: push subscribe after the callback", async () => {
    ga = await signIn(GA, "google");
    await waitFor(() => since(ga.cbMark).some((e) => e.path.endsWith("/events/watch")), 5000);
    const es = since(ga.cbMark);
    assert.ok(es.some((e) => e.host === "oauth2.googleapis.com" && e.grant_type === "authorization_code"), brief(es));
    assert.ok(es.some((e) => e.path === "/oauth2/v2/userinfo"), brief(es));
    const watch = es.find((e) => e.path.endsWith("/events/watch"));
    assert.ok(watch, brief(es));
  });

  it("D1: a worker write is visible to the wrangler CLI (and the CLI's client insert was visible to the worker)", () => {
    assert.ok(d1("SELECT subject FROM users").length > 0);
  });

  it("request handler: POST /v1/resolve reads the calendar", async () => {
    const task = await http("POST", "/v1/tasks", { bearer: ga.bearer, body: { title: "conformance task", context: "deep", priority: 50, duration_minutes: 60 } });
    assert.equal(task.status < 300, true, task.text);
    const m = mark();
    const res = await http("POST", "/v1/resolve", { bearer: ga.bearer, body: window7d() });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    plan = res.json.plan_hash;
    assert.ok(since(m).some((e) => e.path.includes("/events")), brief(since(m)));
  });

  it("waitUntil: commit's calendar write completes after the client disconnects", async () => {
    switches.writeDelayMs = 1500;
    const m = mark();
    const ac = new AbortController();
    const abortAt = Date.now() + 300;
    setTimeout(() => ac.abort(), 300);
    const client = await fetch(ORIGIN + "/v1/commit", {
      method: "POST", signal: ac.signal,
      headers: { authorization: `Bearer ${ga.bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ plan_hash: plan }),
    }).then((r) => `status ${r.status}`, (e) => `client ${e.name}`);
    await waitFor(() => since(m).some((e) => e.method === "POST" && /\/events$/.test(e.path) && e.done), 8000);
    switches.writeDelayMs = 0;
    assert.equal(client, "client AbortError");
    const writes = since(m).filter((e) => e.method === "POST" && /\/events$/.test(e.path));
    assert.ok(writes.some((e) => e.done > abortAt), brief(since(m)));
    assert.ok(await waitFor(() => d1(`SELECT committed_at FROM proposed_plans WHERE plan_hash='${plan}'`)[0]?.committed_at, 5000, 250));
  });

  it("webhook (Google) -> DO notifyChange -> DO alarm replan: sync read and mail at the router", async () => {
    addBusyOverFirstEvent("primary");
    const [sync] = d1(`SELECT channel_id, channel_token FROM calendar_sync WHERE owner_subject = (SELECT account_email FROM identity_tokens WHERE login_email='${GA.email}')`);
    const before = sinkLogsMatching(/resolve_coordinator_fired/).length;
    const m = mark();
    const wh = await http("POST", "/v1/webhook/google-calendar", {
      headers: { "x-goog-channel-id": sync.channel_id, "x-goog-channel-token": sync.channel_token, "x-goog-resource-state": "exists" },
    });
    assert.ok(wh.status < 300, wh.text);
    assert.ok(await waitFor(() => sinkLogsMatching(/resolve_coordinator_fired/).length > before, 25000), "the DO alarm fired");
    await waitFor(() => since(m).some((e) => e.host === "gmail.googleapis.com"), 5000);
    const reads = since(m).filter((e) => e.t > wh.t);
    assert.ok(reads.some((e) => e.path.includes("/events")), brief(since(m)));
    assert.ok(reads.some((e) => e.host === "gmail.googleapis.com"), brief(since(m)));
  });

  it("identity: Microsoft sign-in (id_token) and the Graph subscription under waitUntil", async () => {
    ma = await signIn(MA, "microsoft");
    await waitFor(() => since(ma.cbMark).some((e) => e.path.endsWith("/subscriptions")), 5000);
    const es = since(ma.cbMark);
    assert.ok(es.some((e) => e.host === "login.microsoftonline.com" && e.grant_type === "authorization_code"), brief(es));
    assert.ok(es.some((e) => e.path.endsWith("/subscriptions") && e.method === "POST"), brief(es));
  });

  it("webhook (Microsoft) -> DO alarm replan: Graph read at the router", async () => {
    const [sync] = d1(`SELECT channel_id, channel_token FROM calendar_sync WHERE owner_subject = (SELECT account_email FROM identity_tokens WHERE login_email='${MA.email}')`);
    const before = sinkLogsMatching(/resolve_coordinator_fired/).length;
    const m = mark();
    const wh = await http("POST", "/v1/webhook/microsoft-calendar", {
      body: { value: [{ subscriptionId: sync.channel_id, clientState: sync.channel_token, changeType: "updated", resource: "me/events/x" }] },
    });
    assert.ok(wh.status < 300, wh.text);
    assert.ok(await waitFor(() => sinkLogsMatching(/resolve_coordinator_fired/).length > before, 25000), "the DO alarm fired");
    assert.ok(since(m).some((e) => e.host === "graph.microsoft.com"), brief(since(m)));
  });

  it("request handler: POST /v1/replan-now reads the calendar", async () => {
    const m = mark();
    const rn = await http("POST", "/v1/replan-now", { bearer: ga.bearer, body: {} });
    assert.ok(rn.status < 300, rn.text.slice(0, 300));
    assert.ok(since(m).some((e) => e.path.includes("/events")), brief(since(m)));
  });

  it("EngineRpc over ENGINE_RPC: meeting-find fan-out leaves read at the router", async () => {
    gb = await signIn(GB, "google");
    const m = mark();
    const t0 = Date.now();
    const find = await http("POST", "/v1/meeting-find", {
      bearer: ga.bearer,
      body: { attendees: [GB.email], durationMinutes: 30, window: { start: new Date().toISOString(), end: new Date(Date.now() + 6 * 864e5).toISOString() } },
    });
    assert.equal(find.status, 200, find.text.slice(0, 400));
    await sleep(500);
    const rpc = sinkRecords().filter((it) => it.eventTimestamp >= t0 - 50 && JSON.stringify(it.event ?? {}).includes("pricePerson"));
    assert.ok(rpc.length > 0, "pricePerson ran over the ENGINE_RPC self-binding");
    assert.ok(rpc.every((it) => it.entrypoint === "EngineRpc"));
    const lo = Math.min(...rpc.map((it) => it.eventTimestamp));
    const hi = Math.max(...rpc.flatMap((it) => (it.logs ?? []).map((l) => l.timestamp)));
    assert.ok(since(m).some((e) => e.t >= lo && e.t <= hi), `no call inside a leaf window\n${brief(since(m))}`);
  });

  for (const cron of ["0 15 * * SUN", "0 4 * * *", "0 * * * *", "*/5 * * * *"]) {
    it(`scheduled: cron "${cron}" runs, and its sink record carries event.cron`, async () => {
      if (cron === "0 4 * * *") d1(`UPDATE calendar_sync SET channel_expires_at = '${new Date(Date.now() + 3600e3).toISOString()}'`);
      const m = mark();
      const s = await http("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}`);
      assert.equal(s.status, 200);
      assert.ok(await waitFor(() => sinkRecords().some((r) => r.event?.cron === cron), 10000), "sink record with event.cron");
      if (cron === "0 4 * * *") assert.ok(since(m).some((e) => e.path.endsWith("/events/watch") || e.path.endsWith("/channels/stop")), brief(since(m)));
      if (cron === "0 15 * * SUN") assert.ok(since(m).some((e) => e.path.includes("/events")), brief(since(m)));
    });
  }

  it("redirect following: the second hop (another upstream host) comes back through the router", async () => {
    switches.userinfoRedirectKnown = true;
    let r;
    try { r = await signIn({ ...GB }, "google"); } finally { switches.userinfoRedirectKnown = false; }
    const es = since(r.cbMark);
    assert.equal(es.find((e) => e.path === "/oauth2/v2/userinfo")?.status, 302, brief(es));
    assert.ok(es.some((e) => e.host === "openidconnect.googleapis.com"), brief(es));
  });

  it("unknown host (a real route's redirect): 599 local_e2e_outbound_refused, logged to outbound.jsonl", async () => {
    switches.userinfoRedirectUnknown = true;
    const before = refused.length;
    try { await signIn({ ...GB }, "google").catch(() => {}); } finally { switches.userinfoRedirectUnknown = false; }
    const mine = refused.slice(before).filter((r) => r.host === "unknown-upstream.example.net");
    assert.ok(mine.length > 0);
    assert.equal(mine[0].reason, "unknown_host");
    const log = readFileSync(path.join(STATE, OUTBOUND_LOG_NAME), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(log.some((l) => l.outcome === "refused" && l.event === "local_e2e_outbound_refused" && l.host === "unknown-upstream.example.net"));
  });

  it("aux: a booking claim verifies Turnstile at the router", async () => {
    const m = mark();
    const bp = await http("PUT", "/v1/booking-page", { bearer: gb.bearer, body: { enabled: true, slug: "conformance-gb" } });
    assert.ok(bp.status < 300, bp.text.slice(0, 300));
    const slots = await http("GET", "/book/conformance-gb/slots?duration=30");
    const slot = slots.json?.slots?.[0];
    assert.ok(slot, slots.text.slice(0, 300));
    await http("POST", "/book/conformance-gb", {
      body: { start: slot, duration_minutes: 30, name: "Booker", email: "booker@example.test", location_kind: "video", turnstile_token: "XXXX.DUMMY.TOKEN.XXXX" },
    });
    assert.ok(since(m).some((e) => e.host === "challenges.cloudflare.com"), brief(since(m)));
  });

  it("aux: an agent-confirm mail falls back to system mail (SMTP2GO) when the mailbox send fails", async () => {
    const gated = await signIn(GA, "google", "conformance-cli-gated", "scheduler:read scheduler:write");
    await http("POST", "/v1/tasks", { bearer: ga.bearer, body: { title: "conformance task 2", context: "admin", priority: 40, duration_minutes: 30 } });
    const res = await http("POST", "/v1/resolve", { bearer: gated.bearer, body: window7d() });
    switches.mailboxSendFails = true;
    const m = mark();
    try {
      await http("POST", "/v1/commit", { bearer: gated.bearer, body: { plan_hash: res.json?.plan_hash } });
      await waitFor(() => since(m).some((e) => e.host === "api.smtp2go.com"), 3000);
    } finally {
      switches.mailboxSendFails = false;
    }
    assert.ok(since(m).some((e) => e.host === "api.smtp2go.com"), brief(since(m)));
  });

  it("identity: a refresh-token grant and an upstream revoke at the router", async () => {
    switches.accessTtl = 1;
    let short;
    try { short = await signIn(GB, "google"); } finally { switches.accessTtl = 3600; }
    await sleep(1500);
    // KV caches the access token: drop it from Node so the next call refreshes.
    const kv = await stack.mf.getKVNamespace("GOOGLE_TOKEN_CACHE", "weekly-scheduling-assistant-dev");
    for (const k of (await kv.list()).keys) await kv.delete(k.name);
    let m = mark();
    await http("POST", "/v1/resolve", { bearer: short.bearer, body: window7d() });
    assert.ok(since(m).some((e) => e.grant_type === "refresh_token"), brief(since(m)));
    m = mark();
    const del = await http("DELETE", "/v1/account", { bearer: short.bearer, body: { confirm: GB.email } });
    assert.ok(del.status < 300, del.text.slice(0, 300));
    await waitFor(() => since(m).some((e) => e.path === "/revoke"), 3000);
    assert.ok(since(m).some((e) => e.path === "/revoke"), brief(since(m)));
  });

  it("aux worker: a fetch from a setTimeout callback and from a DO alarm are hooked", async () => {
    const aux = await stack.mf.getWorker("conformance-aux");
    let m = mark();
    await aux.fetch("http://aux/timeout");
    assert.ok(await waitFor(() => since(m).some((e) => e.path === "/conformance-probe/set-timeout"), 3000), brief(since(m)));
    m = mark();
    await aux.fetch("http://aux/alarm");
    assert.ok(await waitFor(() => since(m).some((e) => e.path === "/conformance-probe/do-alarm"), 5000), brief(since(m)));
  });

  for (const p of ["/unknown", "/ip-literal", "/plain-http"]) {
    it(`fail closed: aux ${p} is refused with 599`, async () => {
      const aux = await stack.mf.getWorker("conformance-aux");
      const m = mark();
      const body = await (await aux.fetch(`http://aux${p}`)).text();
      assert.equal(body, "599");
      assert.ok(since(m).length > 0 && since(m).every((e) => e.outcome === "refused"), brief(since(m)));
    });
  }

  it("sink: every line is newline-terminated, tail-shaped and names the script", () => {
    const text = readFileSync(path.join(STATE, LOG_SINK_NAME), "utf8");
    assert.ok(text.endsWith("\n"));
    const recs = sinkRecords();
    assert.ok(recs.length > 10);
    for (const r of recs) {
      assert.equal(r.scriptName === "weekly-scheduling-assistant-dev" || r.scriptName === "conformance-aux", true, JSON.stringify(r).slice(0, 200));
      assert.ok(Array.isArray(r.logs));
      assert.equal(typeof r.eventTimestamp, "number");
      assert.ok("outcome" in r && "event" in r);
    }
    assert.ok(recs.some((r) => r.event?.request?.url?.startsWith(ORIGIN)));
  });

  it("journal: every outbound call was answered by the stub or refused, nothing else", () => {
    assert.ok(journal.length > 20);
    assert.deepEqual(journal.filter((e) => e.outcome !== "fake" && e.outcome !== "refused"), []);
    // The aux probes' paths are deliberately unknown to the stub.
    const unknown = journal.filter((e) => e.outcome === "fake" && e.status === 501 && !e.path.startsWith("/conformance-probe/"));
    assert.deepEqual(unknown, [], "the stub was asked for something it doesn't know");
  });

  it("restart on the same state dir with the same seed keeps bearers valid", async () => {
    await stack.stop();
    stack = await startLocalStack({ env: "dev", port: PORT, fakePort: FAKE_PORT, stateDir: STATE, seed: "conformance", flags: FLAGS, clock: "real", upstream, onRefuse, log: () => {} });
    assert.equal((await http("GET", "/v1/whoami", { bearer: ga.bearer })).status, 200);
  });
});

describe("the launcher CLI", { concurrency: false }, () => {
  let child;
  let ready;
  before(async () => {
    rmSync(CLI_STATE, { recursive: true, force: true });
    child = spawn(path.join(WORKER_DIR, "node_modules/.bin/tsx"),
      [path.join(HERE, "..", "launch.mjs"), "--env", "dev", "--port", String(CLI_PORT), "--fake-port", String(CLI_FAKE_PORT), "--state", CLI_STATE],
      { cwd: WORKER_DIR, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stderr.on("data", (d) => { err += d; });
    ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ready line in 120 s\n${err}`)), 120000);
      child.stdout.on("data", (d) => {
        out += d;
        const line = out.split("\n").find((l) => l.includes("local_e2e_ready"));
        if (line) { clearTimeout(timer); resolve(JSON.parse(line)); }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`launcher exited ${code}\n${err}`)); });
    });
  });
  after(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
    }
    rmSync(CLI_STATE, { recursive: true, force: true });
  });

  it("prints a ready line naming the origins and the state dir", () => {
    assert.equal(ready.origin, `http://127.0.0.1:${CLI_PORT}`);
    assert.equal(ready.upstream_origin, `http://127.0.0.1:${CLI_FAKE_PORT}`);
    assert.equal(ready.state_dir, CLI_STATE);
  });

  it("starts on the pinned Tuesday by default (decision L10), with the worker and calendar-mocks on one offset", async () => {
    const pinned = pinnedInstantMs("Australia/Sydney");
    assert.ok(Date.parse(ready.clock.now) >= pinned && Date.parse(ready.clock.now) < pinned + 5 * 60_000, ready.clock.now);
    const c = await http("GET", "/__local/clock", { origin: ready.origin });
    assert.equal(c.json.start, "pinned");
    assert.equal(c.json.agree, true, c.text);
    assert.equal(c.json.offset_ms, ready.clock.offset_ms);
    assert.equal(c.json.fake_offset_ms, c.json.offset_ms);
  });

  it("serves vars with the issuer on its own origin, and calendar-mocks (providers mounted, strict 501) on the fake port", async () => {
    const v = await http("GET", "/__local/vars", { origin: ready.origin });
    const plain = Object.fromEntries(v.json.result.bindings.filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));
    assert.equal(plain.OAUTH_ISSUER, ready.origin);
    // A modelled route is the provider module's: no token, so 401, as Google answers.
    const modelled = await fetch(`${ready.upstream_origin}/www.googleapis.com/calendar/v3/users/me/calendarList`);
    assert.equal(modelled.status, 401);
    // An unmodelled one on an upstream host is a loud 501, never a silent 200.
    const r = await fetch(`${ready.upstream_origin}/www.googleapis.com/drive/v3/files`);
    assert.equal(r.status, 501);
    assert.equal((await r.json()).error, "fake_unimplemented");
    const clock = await fetch(`${ready.upstream_origin}/__fake/clock`);
    assert.equal(clock.status, 200);
  });

  it("the cron route runs the scheduled handler and writes event.cron to the sink", async () => {
    const s = await http("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("*/5 * * * *")}`, { origin: ready.origin });
    assert.equal(s.status, 200);
    assert.ok(await waitFor(() => sinkRecords(CLI_STATE).some((r) => r.event?.cron === "*/5 * * * *"), 10000));
  });

  it("exits 0 on SIGTERM", async () => {
    child.kill("SIGTERM");
    const code = await new Promise((r) => child.once("exit", r));
    assert.equal(code, 0);
  });
});
