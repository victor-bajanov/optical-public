// The local worker's provider-redirect rewrite (worker/local/idp-redirect.ts,
// wired in by entry.ts). On 2026-11-18 a browser sent to a local worker's
// /oauth/authorize followed its 302 to the real accounts.google.com
// ("Error 401: invalid_client" for the local client id). Locally, any
// Location naming a real provider host now names the fake instead, so a
// browser (or anything else following it) stays on loopback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUpstreamRewrite, rewriteProviderRedirect, UPSTREAM_REWRITE_BINDING } from "../idp-redirect.ts";
import { UPSTREAM_HOSTS } from "../upstream.mjs";

const FAKE = "http://127.0.0.1:21201";
const rw = { origin: FAKE, hosts: [...UPSTREAM_HOSTS] };

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth?client_id=local-e2e.apps.googleusercontent.test&state=s1&scope=openid+email";
const ENTRA_AUTH = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=c&scope=https%3A%2F%2Fgraph.microsoft.com%2FCalendars.ReadWrite";

function redirect(location, extra = {}) {
  const headers = new Headers({ location, ...extra });
  headers.append("set-cookie", "__Host-login_nonce=n1; Path=/; Secure; HttpOnly");
  headers.append("set-cookie", "other=v2; Path=/");
  return new Response("redirect body", { status: 302, headers });
}

test("the binding is named LOCAL_E2E_UPSTREAM_REWRITE", () => {
  assert.equal(UPSTREAM_REWRITE_BINDING, "LOCAL_E2E_UPSTREAM_REWRITE");
});

for (const [name, live, local] of [
  ["Google authorize", GOOGLE_AUTH, `${FAKE}/accounts.google.com/o/oauth2/v2/auth?client_id=local-e2e.apps.googleusercontent.test&state=s1&scope=openid+email`],
  ["Entra authorize", ENTRA_AUTH, `${FAKE}/login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=c&scope=https%3A%2F%2Fgraph.microsoft.com%2FCalendars.ReadWrite`],
  ["Google token (any upstream host)", "https://oauth2.googleapis.com/token", `${FAKE}/oauth2.googleapis.com/token`],
  ["Graph", "https://graph.microsoft.com/v1.0/me", `${FAKE}/graph.microsoft.com/v1.0/me`],
  ["plain http, explicit port, upper-case host", "http://ACCOUNTS.google.com:443/x?y=1#f", `${FAKE}/accounts.google.com/x?y=1#f`],
]) {
  test(`a ${name} Location is moved onto the fake, everything else kept`, async () => {
    const res = rewriteProviderRedirect(redirect(live, { "x-keep": "1" }), rw);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), local);
    assert.equal(res.headers.get("x-keep"), "1");
    assert.deepEqual(res.headers.getSetCookie(), [
      "__Host-login_nonce=n1; Path=/; Secure; HttpOnly", "other=v2; Path=/"]);
    assert.equal(await res.text(), "redirect body");
  });
}

test("a Location on anything but an upstream host is left alone, response and all", () => {
  for (const loc of [
    "http://localhost:8976/callback?code=c&state=s", // the CLI's redirect
    "http://127.0.0.1:21200/auth/callback",
    "/oauth/authorize?provider=google", // relative
    "https://developers.google.com/identity", // a link host, never fetched
    "https://accounts.google.com.evil.example/x", // a lookalike, not the host
    "not a url at all",
  ]) {
    const res = redirect(loc);
    assert.equal(rewriteProviderRedirect(res, rw), res, loc);
  }
  const plain = new Response("ok");
  assert.equal(rewriteProviderRedirect(plain, rw), plain);
});

test("the binding must be a loopback http origin and a non-empty host list, else it refuses", () => {
  assert.deepEqual(parseUpstreamRewrite(JSON.stringify(rw)), rw);
  for (const bad of [
    undefined, "", "{", "null", JSON.stringify({ hosts: rw.hosts }),
    JSON.stringify({ origin: "https://127.0.0.1:1", hosts: rw.hosts }), // not http
    JSON.stringify({ origin: "http://fake.example:1", hosts: rw.hosts }), // not loopback
    JSON.stringify({ origin: `${FAKE}/path`, hosts: rw.hosts }), // not a bare origin
    JSON.stringify({ origin: FAKE, hosts: [] }),
    JSON.stringify({ origin: FAKE, hosts: ["ok.example", 3] }),
  ]) {
    assert.throws(() => parseUpstreamRewrite(bad), /LOCAL_E2E_UPSTREAM_REWRITE/, String(bad));
  }
});
