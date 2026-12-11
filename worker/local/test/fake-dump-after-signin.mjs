// A REAL calendar-mocks dump after one sign-in per provider, for
// bin/test_local_smoke.py's redaction test (bin/local-smoke.py redact()).
// Builds the local fake in-process exactly as the launcher does
// (fake-config.mjs createLocalFake), then, as the worker would: signs `ga`
// in to Google (one code exchanged, one left unredeemed), arms a Calendar
// push channel with a channel token, signs `ma` in to Entra and creates a
// Graph subscription with a clientState. Prints one JSON document:
//   {state, journal, secrets}
// where `state` and `journal` are the fake's GET /__fake/state and
// /__fake/journal bodies and `secrets` every credential this run created.
// Not a test file itself (test:local runs *.test.mjs only).
//
//   node_modules/.bin/tsx local/test/fake-dump-after-signin.mjs
import { randomBytes } from "node:crypto";
import { CAST, createLocalFake } from "../fake-config.mjs";
import { deriveSecrets, overrideVars } from "../overrides.mjs";

const ORIGIN = "http://127.0.0.1:19290";
const REDIRECT = `${ORIGIN}/auth/callback`;
const rand = () => randomBytes(18).toString("base64url");
const secrets = [];
const keep = (...xs) => {
  for (const x of xs) if (typeof x === "string" && x !== "") secrets.push(x);
};

const seed = rand();
const vars = overrideVars(ORIGIN);
const sec = deriveSecrets(seed);
keep(sec.GOOGLE_OAUTH_CLIENT_SECRET, sec.MICROSOFT_OAUTH_CLIENT_SECRET, sec.SYSTEM_MAIL_API_KEY);

// The worker's webhook endpoints, answering Graph's validation handshake.
const outbound = async (input, init) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const token = new URL(req.url).searchParams.get("validationToken");
  if (token !== null) return new Response(token, { status: 200, headers: { "content-type": "text/plain" } });
  return new Response(null, { status: 202 });
};
const fake = await createLocalFake({ seed, origin: ORIGIN, vars, secrets: sec, outbound });

async function call(url, init = {}) {
  const res = await fake.handle(new Request(url, init), { caller: "worker" });
  const text = await res.text();
  return { status: res.status, location: res.headers.get("location"), text };
}
const form = (fields) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
const json = (body, bearer) => ({
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
  body: JSON.stringify(body),
});
function must(r, status, what) {
  if (r.status !== status) throw new Error(`${what}: ${r.status} ${r.text.slice(0, 300)}`);
  return r;
}
const codeOf = (r) => new URL(r.location).searchParams.get("code");

// --- Google ------------------------------------------------------------------
const gAuth = (state) => {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({
    client_id: vars.GOOGLE_OAUTH_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", access_type: "offline",
    prompt: "consent", state, login_hint: CAST.google.a,
    scope: "openid email https://www.googleapis.com/auth/calendar.events",
  })) u.searchParams.set(k, v);
  return u.toString();
};
const gCode = codeOf(must(await call(gAuth("st-g1")), 302, "google authorize"));
const gUnused = codeOf(must(await call(gAuth("st-g2")), 302, "google authorize (left unredeemed)"));
keep(gCode, gUnused);
const gTok = JSON.parse(must(await call("https://oauth2.googleapis.com/token", form({
  grant_type: "authorization_code", code: gCode, client_id: vars.GOOGLE_OAUTH_CLIENT_ID,
  client_secret: sec.GOOGLE_OAUTH_CLIENT_SECRET, redirect_uri: REDIRECT,
})), 200, "google token").text);
keep(gTok.access_token, gTok.refresh_token, gTok.id_token);
const channelToken = `chan-${rand()}`;
keep(channelToken);
must(await call("https://www.googleapis.com/calendar/v3/calendars/primary/events/watch", json({
  id: `ch-${rand()}`, type: "web_hook", address: `${ORIGIN}/webhook/google-calendar`, token: channelToken,
}, gTok.access_token)), 200, "google events.watch");

// --- Microsoft ---------------------------------------------------------------
const mAuth = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
for (const [k, v] of Object.entries({
  client_id: vars.MICROSOFT_OAUTH_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", state: "st-m1",
  login_hint: CAST.microsoft.a,
  scope: "openid profile email offline_access https://graph.microsoft.com/Calendars.ReadWrite",
})) mAuth.searchParams.set(k, v);
const mCode = codeOf(must(await call(mAuth.toString()), 302, "entra authorize"));
keep(mCode);
const mTok = JSON.parse(must(await call("https://login.microsoftonline.com/common/oauth2/v2.0/token", form({
  grant_type: "authorization_code", code: mCode, client_id: vars.MICROSOFT_OAUTH_CLIENT_ID,
  client_secret: sec.MICROSOFT_OAUTH_CLIENT_SECRET, redirect_uri: REDIRECT,
})), 200, "entra token").text);
keep(mTok.access_token, mTok.refresh_token, mTok.id_token);
const clientState = `cs-${rand()}`;
keep(clientState);
must(await call("https://graph.microsoft.com/v1.0/subscriptions", json({
  changeType: "created,updated,deleted", resource: "/me/events", clientState,
  notificationUrl: `${ORIGIN}/webhook/microsoft-calendar`,
  expirationDateTime: new Date(fake.clock.now() + 60 * 60_000).toISOString(),
}, mTok.access_token)), 201, "graph subscription");

const control = async (path) => {
  const res = await fake.handle(new Request(`http://127.0.0.1${path}`), { allowControl: true, caller: "tester" });
  if (res.status !== 200) throw new Error(`${path}: ${res.status}`);
  return res.json();
};
process.stdout.write(JSON.stringify({
  state: await control("/__fake/state"),
  journal: await control("/__fake/journal"),
  secrets,
}));
