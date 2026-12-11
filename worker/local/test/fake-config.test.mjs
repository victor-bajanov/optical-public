// The fake the launcher mounts (worker/local/fake-config.mjs): every provider
// module calendar-mocks has, seeded so the REAL worker's sign-in, mail and
// aux calls succeed against it with the launcher's override list and the
// run's derived secrets (card H4, Part A).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ALL_MODULES } from "calendar-mocks";
import { CAST, FAKE_MODULE_NAMES, createLocalFake, fakeIdSeed, fakeOutbound, localSeed } from "../fake-config.mjs";
import { CAST_DOMAIN, deriveSecrets, overrideVars } from "../overrides.mjs";
import { defaultUpstream } from "../upstream.mjs";

const ORIGIN = "http://127.0.0.1:19150";
const SEED = "fake-config-test";

async function localFake() {
  return createLocalFake({ seed: SEED, origin: ORIGIN, vars: overrideVars(ORIGIN), secrets: deriveSecrets(SEED) });
}

function form(body) {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() };
}

test("every provider module calendar-mocks ships is mounted, in its own order", () => {
  assert.deepEqual([...FAKE_MODULE_NAMES], [
    "google.oauth", "google.calendar", "google.channels", "google.gmail", "google.sharing", "google.attendees",
    "entra", "graph-calendar", "graph-mail", "graph-subscriptions", "graph-directory", "graph-attendees",
    "quirk-profiles", "smtp2go", "turnstile",
  ]);
  assert.deepEqual([...FAKE_MODULE_NAMES], ALL_MODULES.map((m) => m.name));
});

test("push channels are modelled: Google events/watch and Graph subscriptions answer, not 501", async () => {
  const fake = await localFake();
  const watch = await fake.handle(new Request("https://www.googleapis.com/calendar/v3/calendars/primary/events/watch", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "ch-1", type: "web_hook", address: `${ORIGIN}/webhook/google-calendar` }),
  }), { caller: "app" });
  assert.equal(watch.status, 401, await watch.clone().text());
  const sub = await fake.handle(new Request("https://graph.microsoft.com/v1.0/subscriptions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ changeType: "created,updated,deleted", notificationUrl: `${ORIGIN}/webhook/microsoft-calendar`, resource: "me/events" }),
  }), { caller: "app" });
  assert.equal(sub.status, 401, await sub.clone().text());
});

test("the cast is reserved-domain only, and its A accounts are the override list's operators", () => {
  const all = [
    CAST.google.a, CAST.google.b, CAST.google.c, ...CAST.google.invitees,
    CAST.microsoft.a, CAST.microsoft.b, CAST.microsoft.c, CAST.microsoft.msa, ...CAST.microsoft.invitees,
  ];
  assert.equal(CAST.domain, CAST_DOMAIN);
  for (const a of all) assert.match(a, /^[a-z0-9]+@example\.test$/, a);
  assert.equal(new Set(all).size, all.length, "addresses are unique across providers");
  assert.deepEqual(overrideVars(ORIGIN).OPERATOR_EMAIL.split(","), [CAST.google.a, CAST.microsoft.a]);
});

test("the seed registers the worker's own OAuth clients, the SMTP2GO key and the cast", () => {
  const vars = overrideVars(ORIGIN);
  const secrets = deriveSecrets(SEED);
  const seed = localSeed({ origin: ORIGIN, vars, secrets });
  assert.deepEqual(seed.googleOAuth.clients, [{
    clientId: vars.GOOGLE_OAUTH_CLIENT_ID, clientSecret: secrets.GOOGLE_OAUTH_CLIENT_SECRET, type: "web",
    redirectUris: [`${ORIGIN}/auth/callback`],
  }, {
    // bin/google-direct-login.py --local's Desktop client (meeting-find-smoke's C).
    clientId: CAST.google.direct_client.id, clientSecret: CAST.google.direct_client.secret, type: "installed",
  }]);
  assert.equal(vars.GOOGLE_OAUTH_REDIRECT_URI, `${ORIGIN}/auth/callback`);
  assert.equal(seed.entra.applications[0].clientId, vars.MICROSOFT_OAUTH_CLIENT_ID);
  assert.equal(seed.entra.applications[0].clientSecret, secrets.MICROSOFT_OAUTH_CLIENT_SECRET);
  assert.deepEqual(seed.entra.applications[0].redirectUris, [`${ORIGIN}/auth/callback`]);
  assert.deepEqual(seed.smtp2go.apiKeys, [secrets.SYSTEM_MAIL_API_KEY]);
  const ms = seed.accounts.filter((a) => a.provider === "microsoft").map((a) => a.address);
  assert.ok(ms.includes(CAST.microsoft.msa));
  assert.equal(seed.accounts.find((a) => a.address === CAST.microsoft.msa).attributes.msa, true);
});

test("the seed holds a second Entra tenant with one attendee (ms-smoke step 6's cross-tenant address)", () => {
  const other = CAST.microsoft.other_tenant;
  assert.match(other.attendee, /^[a-z0-9]+@[a-z0-9.]+\.example\.test$/);
  assert.notEqual(other.tenant.id, CAST.microsoft.tenant.id);
  assert.notEqual(other.tenant.domain, CAST.microsoft.tenant.domain);
  assert.ok(other.attendee.endsWith(`@${other.tenant.domain}`));
  const seed = localSeed({ origin: ORIGIN, vars: overrideVars(ORIGIN), secrets: deriveSecrets(SEED) });
  assert.deepEqual(seed.tenants.map((t) => t.id), [CAST.microsoft.tenant.id, other.tenant.id]);
  assert.equal(seed.tenants[1].kind, "entra");
  const acct = seed.accounts.find((a) => a.address === other.attendee);
  assert.equal(acct?.tenant, other.tenant.id);
});

test("Google: the worker's authorize URL signs in the hinted account and the code exchanges with the derived secret", async () => {
  const fake = await localFake();
  const vars = overrideVars(ORIGIN);
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({
    client_id: vars.GOOGLE_OAUTH_CLIENT_ID, redirect_uri: vars.GOOGLE_OAUTH_REDIRECT_URI, response_type: "code",
    scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.events",
    access_type: "offline", prompt: "consent", state: "st", login_hint: CAST.google.b,
  })) auth.searchParams.set(k, v);
  const r = await fake.handle(new Request(auth), { caller: "app" });
  assert.equal(r.status, 302, await r.clone().text());
  const back = new URL(r.headers.get("location"));
  assert.equal(`${back.origin}${back.pathname}`, `${ORIGIN}/auth/callback`);
  const tok = await fake.handle(new Request("https://oauth2.googleapis.com/token", form({
    grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: vars.GOOGLE_OAUTH_REDIRECT_URI,
    client_id: vars.GOOGLE_OAUTH_CLIENT_ID, client_secret: deriveSecrets(SEED).GOOGLE_OAUTH_CLIENT_SECRET,
  })), { caller: "app" });
  assert.equal(tok.status, 200, await tok.clone().text());
  assert.ok((await tok.json()).refresh_token);
});

test("Microsoft: the worker's authorize URL signs in a tenant account and an MSA", async () => {
  const fake = await localFake();
  const vars = overrideVars(ORIGIN);
  for (const who of [CAST.microsoft.a, CAST.microsoft.msa]) {
    const auth = new URL(`https://login.microsoftonline.com/${vars.MICROSOFT_TENANT}/oauth2/v2.0/authorize`);
    for (const [k, v] of Object.entries({
      client_id: vars.MICROSOFT_OAUTH_CLIENT_ID, redirect_uri: `${ORIGIN}/auth/callback`, response_type: "code",
      scope: "openid profile email offline_access https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Mail.Send",
      prompt: "select_account", state: "st", login_hint: who,
    })) auth.searchParams.set(k, v);
    const r = await fake.handle(new Request(auth), { caller: "app" });
    assert.equal(r.status, 302, await r.clone().text());
    const back = new URL(r.headers.get("location"));
    assert.ok(back.searchParams.get("code"), `${who}: ${back}`);
    const tok = await fake.handle(new Request(`https://login.microsoftonline.com/${vars.MICROSOFT_TENANT}/oauth2/v2.0/token`, form({
      grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: `${ORIGIN}/auth/callback`,
      client_id: vars.MICROSOFT_OAUTH_CLIENT_ID, client_secret: deriveSecrets(SEED).MICROSOFT_OAUTH_CLIENT_SECRET,
    })), { caller: "app" });
    assert.equal(tok.status, 200, await tok.clone().text());
    assert.ok((await tok.json()).id_token);
  }
});

// Card T12, harness change 13: where the raw-token route is off (the trial
// profile), a harness takes provider tokens for its own direct calls from the
// fake. Google has a grant control route (the direct client above); Entra has
// none, so the harness signs in through its own public app, headlessly.
test("the harness's own Entra app is a public loopback client that signs a cast account in with PKCE", async () => {
  const app = CAST.microsoft.direct_client;
  assert.match(app.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal("secret" in app, false, "a public client: no secret to leak or hardcode");
  assert.notEqual(app.id, overrideVars(ORIGIN).MICROSOFT_OAUTH_CLIENT_ID, "never the worker's own app");
  const seed = localSeed({ origin: ORIGIN, vars: overrideVars(ORIGIN), secrets: deriveSecrets(SEED) });
  assert.deepEqual(seed.entra.applications[1], {
    clientId: app.id, clientSecret: null, redirectUris: [app.redirect_uri], signInAudience: "AzureADandPersonalMicrosoftAccount",
  });
  const fake = await localFake();
  const verifier = "v".repeat(64);
  const challenge = (await import("node:crypto")).createHash("sha256").update(verifier).digest("base64url");
  const auth = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  for (const [k, v] of Object.entries({
    client_id: app.id, redirect_uri: app.redirect_uri, response_type: "code", scope: "offline_access Mail.Read",
    state: "st", login_hint: CAST.microsoft.b, code_challenge: challenge, code_challenge_method: "S256",
  })) auth.searchParams.set(k, v);
  const r = await fake.handle(new Request(auth), { caller: "tester" });
  assert.equal(r.status, 302, await r.clone().text());
  const back = new URL(r.headers.get("location"));
  const tok = await fake.handle(new Request("https://login.microsoftonline.com/common/oauth2/v2.0/token", form({
    grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: app.redirect_uri,
    client_id: app.id, code_verifier: verifier, scope: "offline_access Mail.Read",
  })), { caller: "tester" });
  assert.equal(tok.status, 200, await tok.clone().text());
  assert.ok((await tok.json()).access_token);
});

test("SMTP2GO accepts the worker's derived SYSTEM_MAIL_API_KEY and refuses another", async () => {
  const fake = await localFake();
  const send = (key) => fake.handle(new Request("https://api.smtp2go.com/v3/email/send", {
    method: "POST", headers: { "content-type": "application/json", "X-Smtp2go-Api-Key": key },
    body: JSON.stringify({ sender: "noreply@example.test", to: [CAST.google.a], subject: "s", text_body: "t" }),
  }), { caller: "app" });
  assert.equal((await send(deriveSecrets(SEED).SYSTEM_MAIL_API_KEY)).status, 200);
  assert.equal((await send("not-the-key")).status, 401);
});

test("Turnstile: the launcher's always-pass secret verifies", async () => {
  const fake = await localFake();
  const r = await fake.handle(new Request("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: deriveSecrets(SEED).TURNSTILE_SECRET, response: "anything" }),
  }), { caller: "app" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).success, true);
});

test("the fake's own outbound calls (webhooks) reach the local worker only", async () => {
  const seen = [];
  const out = fakeOutbound(ORIGIN, async (req) => { seen.push(req.url); return new Response("ok"); });
  assert.equal((await out(new Request(`${ORIGIN}/webhook/google-calendar`, { method: "POST" }))).status, 200);
  for (const url of ["https://www.googleapis.com/x", "http://127.0.0.1:19151/webhook", "http://localhost:19150/x"]) {
    await assert.rejects(() => out(new Request(url)), /local_e2e_fake_outbound_refused/);
  }
  assert.deepEqual(seen, [`${ORIGIN}/webhook/google-calendar`]);
});

test("defaultUpstream is the seeded local fake: a known host is modelled, not a 501", async () => {
  const fake = await defaultUpstream({ seed: SEED, origin: ORIGIN, vars: overrideVars(ORIGIN), secrets: deriveSecrets(SEED) });
  const res = await fake.handle(new Request("https://www.googleapis.com/calendar/v3/calendars/primary/events"), { caller: "app" });
  assert.equal(res.status, 401);
});

test("the launcher's secret seed never reaches the fake: its state and snapshots carry a one-way id seed", async () => {
  const fake = await localFake();
  const state = await fake.handle(new Request("http://127.0.0.1/__fake/state"), { allowControl: true, caller: "test" });
  assert.equal(state.status, 200);
  const stateText = await state.text();
  const snapText = JSON.stringify(fake.exportSnapshot());
  for (const text of [stateText, snapText]) assert.equal(text.includes(SEED), false, "the launcher seed leaked");
  const expected = createHmac("sha256", SEED).update("calendar-mocks-ids").digest("hex");
  assert.equal(fakeIdSeed(SEED), expected);
  assert.ok(stateText.includes(expected), "the fake runs on the derived id seed");
});

test("Microsoft A holds Send on Behalf on B's mailbox, as an Exchange delegate does (delegation-smoke M.SOB)", async () => {
  const m = CAST.microsoft;
  const seed = localSeed({ origin: ORIGIN, vars: overrideVars(ORIGIN), secrets: deriveSecrets(SEED) });
  assert.deepEqual(seed.graphMail, { permissions: [{ mailbox: m.b, delegate: m.a, sendOnBehalf: true }] });
  // The seed applies: createLocalFake fails the start on a refused seed.
  await localFake();
});

test("Microsoft B's UPN is not its mailbox, as in a tenant where they differ (delegation-smoke M.UPN)", async () => {
  const m = CAST.microsoft;
  assert.ok(m.b_upn && m.b_upn !== m.b && m.b_upn.endsWith(`@${CAST_DOMAIN}`), m.b_upn);
  const fake = await localFake();
  const vars = overrideVars(ORIGIN);
  // Signed in by its mailbox (every harness's B_EXPECTED_EMAIL): the id_token
  // carries the mailbox as `email` (verified, so the worker's identity is the
  // mailbox) and the UPN as `preferred_username`.
  const auth = new URL(`https://login.microsoftonline.com/${vars.MICROSOFT_TENANT}/oauth2/v2.0/authorize`);
  for (const [k, v] of Object.entries({
    client_id: vars.MICROSOFT_OAUTH_CLIENT_ID, redirect_uri: `${ORIGIN}/auth/callback`, response_type: "code",
    scope: "openid profile email offline_access https://graph.microsoft.com/Calendars.ReadWrite",
    prompt: "select_account", state: "st", login_hint: m.b,
  })) auth.searchParams.set(k, v);
  const r = await fake.handle(new Request(auth), { caller: "app" });
  assert.equal(r.status, 302, await r.clone().text());
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tok = await fake.handle(new Request(`https://login.microsoftonline.com/${vars.MICROSOFT_TENANT}/oauth2/v2.0/token`, form({
    grant_type: "authorization_code", code, redirect_uri: `${ORIGIN}/auth/callback`,
    client_id: vars.MICROSOFT_OAUTH_CLIENT_ID, client_secret: deriveSecrets(SEED).MICROSOFT_OAUTH_CLIENT_SECRET,
  })), { caller: "app" });
  assert.equal(tok.status, 200, await tok.clone().text());
  const claims = JSON.parse(Buffer.from((await tok.json()).id_token.split(".")[1], "base64url").toString());
  assert.equal(claims.email, m.b);
  assert.equal(claims.xms_edov, true);
  assert.equal(claims.preferred_username, m.b_upn);
});
