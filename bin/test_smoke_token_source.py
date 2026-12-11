# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Card T12, harness change 13 (internal design notes):
the token source for a harness's own provider calls.

Every provider client in bin/_smoke_lib.py takes its access token from
`fetch_raw_provider_token`, which on every live target is
`GET /v1/calendar-access-token`. A profile whose vars switch that route off
(the trial profile: CALENDAR_RAW_TOKEN_ENABLED="false", a 404 before auth)
would leave the harness unable to read or write a calendar or a mailbox. So,
**only under SMOKE_TARGET=local and only when the launcher's vars say the
route is off**, the token comes from the fake's control plane instead:

- Google: `POST <fake>/__fake/google/oauth/grants` for the caller's address
  through the cast's direct client (never the worker's own client);
- Microsoft: a headless PKCE sign-in through the cast's public Entra app
  (Entra has no grant control route), stopping at its loopback redirect.

The caller's address and provider come from `GET /v1/whoami`. Live targets
and a local stack with the route on keep today's exact call.

Run: uv run bin/test_smoke_token_source.py
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import itertools
import json
import pathlib
import sys
import urllib.parse

import httpx
import pytest

BIN = pathlib.Path(__file__).parent
_FAKE = "http://127.0.0.1:20911"
_WORKER = "http://127.0.0.1:20910"
_GOOGLE_CLIENT = "local-e2e-direct-client"
_MS_CLIENT = "00000000-0000-4000-8000-0000000d17ec"
_MS_REDIRECT = "http://127.0.0.1/callback"
_ENV_VARS = ("SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE", "SMOKE_LOCAL_UPSTREAM",
             "SMOKE_LOCAL_WRANGLER_ENV", "SCHEDULER_URL", "SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID",
             "SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID", "SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI")
_counter = itertools.count()


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for v in _ENV_VARS:
        monkeypatch.delenv(v, raising=False)


def _fresh_lib():
    return _load(f"smoke_token_source_lib_{next(_counter)}", "_smoke_lib.py")


@pytest.fixture
def local(monkeypatch, tmp_path):
    state = tmp_path / "state"
    state.mkdir()
    for k, v in {"SMOKE_TARGET": "local", "SMOKE_LOCAL_STATE": str(state), "SMOKE_LOCAL_UPSTREAM": _FAKE,
                 "SCHEDULER_URL": _WORKER, "SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID": _GOOGLE_CLIENT,
                 "SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID": _MS_CLIENT,
                 "SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI": _MS_REDIRECT}.items():
        monkeypatch.setenv(k, v)
    return _fresh_lib()


class StubScheduler:
    """Duck-types SchedulerClient.request: whoami and the raw-token route."""

    def __init__(self, email="ga@example.test", provider="google", raw_status=200):
        self.email, self.provider, self.raw_status = email, provider, raw_status
        self.calls = []

    def request(self, method, path, **kw):
        self.calls.append((method, path))
        req = httpx.Request(method, f"{_WORKER}{path}")
        if path == "/v1/whoami":
            return httpx.Response(200, json={"email": self.email, "provider": self.provider}, request=req)
        if path == "/v1/calendar-access-token":
            if self.raw_status != 200:
                return httpx.Response(self.raw_status, json={"error": "not_found"}, request=req)
            return httpx.Response(200, json={"access_token": "raw-route-token"}, request=req)
        raise AssertionError(path)


def _vars(raw_on: str | None):
    bindings = [{"type": "plain_text", "name": "DEPLOY_ENV", "text": "trial"}]
    if raw_on is not None:
        bindings.append({"type": "plain_text", "name": "CALENDAR_RAW_TOKEN_ENABLED", "text": raw_on})
    body = {"success": True, "errors": [], "result": {"bindings": bindings}}
    seen = []

    def http_get(url, headers):
        seen.append(url)
        return 200, body
    return http_get, seen


def _no_fake(request):
    raise AssertionError(f"the fake must not be called: {request.method} {request.url}")


def _client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


# =============================================================================
# Unchanged paths
# =============================================================================


def test_live_target_uses_the_raw_token_route_and_never_reads_local_vars():
    lib = _fresh_lib()
    sched = StubScheduler()

    def http_get(url, headers):
        raise AssertionError("a live target never reads /__local/vars")
    assert lib.fetch_raw_provider_token(sched, http_get=http_get, client=_client(_no_fake)) == "raw-route-token"
    assert sched.calls == [("GET", "/v1/calendar-access-token")]


def test_live_target_404_is_still_raw_token_route_disabled():
    lib = _fresh_lib()
    with pytest.raises(lib.RawTokenRouteDisabled):
        lib.fetch_raw_provider_token(StubScheduler(raw_status=404))


def test_local_stack_with_the_route_on_uses_the_route(local):
    http_get, seen = _vars("true")
    sched = StubScheduler()
    assert local.fetch_raw_provider_token(sched, http_get=http_get, client=_client(_no_fake)) == "raw-route-token"
    assert sched.calls == [("GET", "/v1/calendar-access-token")]
    assert seen == [f"{_WORKER}/__local/vars"]


# =============================================================================
# Route off, local only: the fake's control plane
# =============================================================================


@pytest.mark.parametrize("raw_on", ["false", None])
def test_route_off_google_token_is_a_fake_grant_through_the_direct_client(local, raw_on):
    http_get, _ = _vars(raw_on)
    sched = StubScheduler("gb@example.test", "google")
    seen = []

    def fake(request: httpx.Request):
        seen.append(request)
        assert str(request.url) == f"{_FAKE}/__fake/google/oauth/grants"
        assert request.headers["content-type"] == "application/json"
        return httpx.Response(200, json={"access_token": "fake-google-at", "expires_in": 3599, "token_type": "Bearer"})
    assert local.fetch_raw_provider_token(sched, http_get=http_get, client=_client(fake)) == "fake-google-at"
    assert sched.calls == [("GET", "/v1/whoami")], "never the raw-token route (it is a 404 there)"
    body = json.loads(seen[0].content)
    assert body["address"] == "gb@example.test" and body["clientId"] == _GOOGLE_CLIENT
    assert "https://www.googleapis.com/auth/calendar" in body["scopes"]
    assert "https://www.googleapis.com/auth/gmail.readonly" in body["scopes"]


def test_route_off_microsoft_token_is_a_headless_pkce_sign_in_through_the_harness_app(local):
    http_get, _ = _vars("false")
    sched = StubScheduler("mc@example.test", "microsoft")
    seen = []

    def fake(request: httpx.Request):
        seen.append(request)
        if request.method == "GET":
            assert request.url.path == "/login.microsoftonline.com/common/oauth2/v2.0/authorize"
            q = dict(request.url.params)
            assert q["client_id"] == _MS_CLIENT and q["redirect_uri"] == _MS_REDIRECT
            assert q["login_hint"] == "mc@example.test" and q["response_type"] == "code"
            assert q["code_challenge_method"] == "S256" and "Mail.Read" in q["scope"]
            return httpx.Response(302, headers={"location": f"{_MS_REDIRECT}?code=c0de&state={q['state']}"})
        assert request.url.path == "/login.microsoftonline.com/common/oauth2/v2.0/token"
        form = dict(urllib.parse.parse_qsl(request.content.decode()))
        assert form["grant_type"] == "authorization_code" and form["code"] == "c0de"
        assert form["client_id"] == _MS_CLIENT and form["redirect_uri"] == _MS_REDIRECT
        assert "client_secret" not in form, "a public client presents no secret"
        auth_q = dict(seen[0].url.params)
        digest = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest()).rstrip(b"=")
        assert digest.decode() == auth_q["code_challenge"]
        return httpx.Response(200, json={"access_token": "fake-graph-at", "expires_in": 3599})
    assert local.fetch_raw_provider_token(sched, http_get=http_get, client=_client(fake)) == "fake-graph-at"
    assert [r.method for r in seen] == ["GET", "POST"]
    assert all(r.url.host == "127.0.0.1" for r in seen)
    assert sched.calls == [("GET", "/v1/whoami")]


@pytest.mark.parametrize("provider,address", [("google", "gi2@example.test"), ("microsoft", "mi2@example.test")])
def test_a_token_for_an_address_that_never_signed_in_to_optical(local, provider, address):
    """LS5's principal is a cast account with no Optical session: its token
    comes from the fake by address alone, never through a whoami."""
    seen = []

    def fake(request: httpx.Request):
        seen.append(request)
        if request.url.path == "/__fake/google/oauth/grants":
            assert json.loads(request.content)["address"] == address
            return httpx.Response(200, json={"access_token": "fake-google-at"})
        if request.method == "GET":
            q = dict(request.url.params)
            assert q["login_hint"] == address
            return httpx.Response(302, headers={"location": f"{_MS_REDIRECT}?code=c0de&state={q['state']}"})
        return httpx.Response(200, json={"access_token": "fake-graph-at"})
    want = "fake-google-at" if provider == "google" else "fake-graph-at"
    assert local.local_fake_token_for(address, provider, client=_client(fake)) == want
    assert all(r.url.host == "127.0.0.1" for r in seen)


def test_route_off_microsoft_sign_in_that_does_not_reach_the_redirect_fails_loudly(local):
    http_get, _ = _vars("false")

    def fake(request):
        return httpx.Response(302, headers={"location": f"{_MS_REDIRECT}?error=access_denied&state=x"})
    with pytest.raises(local.LocalTokenSourceError, match="access_denied"):
        local.fetch_raw_provider_token(StubScheduler("mc@example.test", "microsoft"), http_get=http_get,
                                       client=_client(fake))


def test_route_off_a_fake_refusal_fails_loudly(local):
    http_get, _ = _vars("false")

    def fake(request):
        return httpx.Response(400, json={"error": "unknown_account"})
    with pytest.raises(local.LocalTokenSourceError, match="unknown_account"):
        local.fetch_raw_provider_token(StubScheduler(), http_get=http_get, client=_client(fake))


def test_route_off_without_the_cast_clients_refuses(local, monkeypatch):
    monkeypatch.delenv("SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID")
    http_get, _ = _vars("false")
    with pytest.raises(SystemExit, match="SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID"):
        local.fetch_raw_provider_token(StubScheduler(), http_get=http_get, client=_client(_no_fake))


def test_the_route_state_is_read_once_per_stack(local):
    http_get, seen = _vars("false")

    def fake(request):
        return httpx.Response(200, json={"access_token": "t"})
    for _ in range(3):
        local.fetch_raw_provider_token(StubScheduler(), http_get=http_get, client=_client(fake))
    assert seen == [f"{_WORKER}/__local/vars"]


def test_token_authed_clients_take_the_same_source(local, monkeypatch):
    """Every provider client goes through fetch_raw_provider_token, so none
    of them can reach the 404 route under the trial profile."""
    got = []
    monkeypatch.setattr(local, "fetch_raw_provider_token", lambda s: got.append(s) or "tok")
    sched = StubScheduler()
    for cls in (local.CalendarClient, local.GraphCalendarClient, local.GmailClient, local.GraphMailClient):
        c = cls(sched)
        assert c._get_token() == "tok"
    assert len(got) == 4


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))


def test_the_entra_urls_follow_the_given_environ_not_the_import_time_one(tmp_path):
    """A lib imported with no local env (the provider bases are then the live
    ones) and called with a local `environ` must still sign in at the fake:
    the Entra URLs come from the loopback-checked upstream of the environ it
    is given, never from os.environ at import (a reviewer reproduced a call
    to the real login.microsoftonline.com)."""
    lib = _fresh_lib()   # _clean_env: no SMOKE_TARGET at import
    state = tmp_path / "state"
    state.mkdir()
    environ = {"SMOKE_TARGET": "local", "SMOKE_LOCAL_STATE": str(state), "SMOKE_LOCAL_UPSTREAM": _FAKE,
               "SCHEDULER_URL": _WORKER, "SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID": _MS_CLIENT,
               "SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI": _MS_REDIRECT}
    seen = []

    def fake(request: httpx.Request):
        seen.append(str(request.url))
        if request.url.host != "127.0.0.1":
            return httpx.Response(599, text="off loopback")
        if request.method == "GET":
            q = dict(request.url.params)
            return httpx.Response(302, headers={"location": f"{_MS_REDIRECT}?code=c0de&state={q['state']}"})
        return httpx.Response(200, json={"access_token": "fake-graph-at"})
    sched = StubScheduler("mc@example.test", "microsoft")
    assert lib.local_fake_provider_token(sched, environ=environ, client=_client(fake)) == "fake-graph-at"
    assert [u.split("?")[0] for u in seen] == [
        f"{_FAKE}/login.microsoftonline.com/common/oauth2/v2.0/authorize",
        f"{_FAKE}/login.microsoftonline.com/common/oauth2/v2.0/token"]


# =============================================================================
# By address (card LS1): a never-signed-in account's token, no scheduler
# =============================================================================


def test_a_token_for_any_fake_account_by_address(local):
    """many-accounts.py withdraws a never-signed-in principal's sharing with
    the principal's own token: the same fake sources, keyed by address and
    provider, with no whoami (the principal has no Optical account)."""
    seen = []

    def fake(request: httpx.Request):
        seen.append(request)
        if request.url.path == "/__fake/google/oauth/grants":
            assert json.loads(request.content)["address"] == "cg-q@example.test"
            return httpx.Response(200, json={"access_token": "g-at"})
        if request.method == "GET":
            q = dict(request.url.params)
            assert q["login_hint"] == "cm-q@example.test"
            return httpx.Response(302, headers={"location": f"{_MS_REDIRECT}?code=c&state={q['state']}"})
        return httpx.Response(200, json={"access_token": "m-at"})
    assert local.local_fake_token_for("cg-q@example.test", "google", client=_client(fake)) == "g-at"
    assert local.local_fake_token_for("cm-q@example.test", "microsoft", client=_client(fake)) == "m-at"
    with pytest.raises(local.LocalTokenSourceError, match="provider"):
        local.local_fake_token_for("x@example.test", "yahoo", client=_client(fake))


def test_a_token_by_address_refuses_a_live_target(monkeypatch):
    lib = _fresh_lib()
    with pytest.raises(SystemExit, match="local"):
        lib.local_fake_token_for("cg-q@example.test", "google", environ={"SMOKE_TARGET": "dev"},
                                 client=_client(_no_fake))
