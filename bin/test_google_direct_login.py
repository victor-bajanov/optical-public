#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""bin/google-direct-login.py (a calendar-only smoke account's own Google
token, so a harness can share that calendar itself) and the client in
_smoke_lib that spends it. No network.

Run: uv run bin/test_google_direct_login.py -q
"""
from __future__ import annotations

import importlib.util
import shlex
import sys
import urllib.parse
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


gl = _load("google_direct_login_test", "google-direct-login.py")
smoke_lib = _load("_smoke_lib", "_smoke_lib.py")


def test_authorize_url_asks_for_acls_offline_with_a_login_hint_and_pkce():
    url = gl.authorize_url("cid", "http://127.0.0.1:8977/callback", "chal", "st8", "c@x.example")
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
    assert url.startswith("https://accounts.google.com/o/oauth2/v2/auth?")
    assert set(q["scope"].split()) == {"openid", "email", "https://www.googleapis.com/auth/calendar.acls"}
    assert q["access_type"] == "offline" and "consent" in q["prompt"]
    assert q["login_hint"] == "c@x.example"
    assert (q["code_challenge"], q["code_challenge_method"], q["state"]) == ("chal", "S256", "st8")
    assert q["redirect_uri"] == "http://127.0.0.1:8977/callback" and q["client_id"] == "cid"


def test_code_exchange_form_carries_the_verifier_and_secret():
    f = gl.code_exchange_form("cid", "csec", "code1", "http://127.0.0.1:8977/callback", "ver")
    assert f == {"grant_type": "authorization_code", "client_id": "cid", "client_secret": "csec",
                 "code": "code1", "redirect_uri": "http://127.0.0.1:8977/callback", "code_verifier": "ver"}


def test_export_block_is_shell_safe():
    line = gl.export_line("C", "1//a b'c")
    assert line.startswith("export C_GOOGLE_REFRESH=")
    assert shlex.split(line.split("=", 1)[1]) == ["1//a b'c"]


def test_email_check_is_case_insensitive_and_refuses_another_account():
    gl.check_email("C@X.example", "c@x.example")
    with pytest.raises(SystemExit, match="signed in as other@x.example"):
        gl.check_email("c@x.example", "other@x.example")


def test_client_comes_only_from_the_environment():
    assert gl.client_from_env({"GOOGLE_DIRECT_CLIENT_ID": "i", "GOOGLE_DIRECT_CLIENT_SECRET": "s"}) == ("i", "s")
    with pytest.raises(SystemExit, match="op run"):
        gl.client_from_env({"GOOGLE_DIRECT_CLIENT_ID": "i"})


def test_direct_calendar_client_spends_the_refresh_token_once_and_caches():
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        if req.url.host == "oauth2.googleapis.com":
            form = dict(urllib.parse.parse_qsl(req.content.decode()))
            assert form == {"grant_type": "refresh_token", "refresh_token": "r1",
                            "client_id": "cid", "client_secret": "cs"}
            return httpx.Response(200, json={"access_token": "at1", "expires_in": 3599})
        assert req.headers["Authorization"] == "Bearer at1"
        return httpx.Response(200, json={"id": "user:a@x"})

    cal = smoke_lib.DirectGoogleCalendarClient(
        smoke_lib.DirectGoogleCredential("r1", "cid", "cs"),
        transport=httpx.MockTransport(handler))
    cal.insert_acl("a@x", "C")
    cal.insert_acl("a@x", "C")
    assert sum(1 for c in calls if c.url.host == "oauth2.googleapis.com") == 1


def test_direct_calendar_client_says_to_re_sign_in_when_google_refuses_the_token():
    def handler(req):
        return httpx.Response(400, json={"error": "invalid_grant"})
    cal = smoke_lib.DirectGoogleCalendarClient(
        smoke_lib.DirectGoogleCredential("r1", "cid", "cs"), transport=httpx.MockTransport(handler))
    with pytest.raises(SystemExit, match="google-direct-login.py") as e:
        cal.insert_acl("a@x", "C")
    assert "--local" not in str(e.value) and "op run" in str(e.value)


def test_direct_calendar_client_re_sign_in_hint_is_the_local_form_on_the_local_stack(monkeypatch):
    """Under SMOKE_TARGET=local the hint is the headless --local sign-in (no
    op run: the fake registers the cast's client); a live one is refused."""
    monkeypatch.setenv("SMOKE_TARGET", "local")

    def handler(req):
        return httpx.Response(400, json={"error": "invalid_grant"})
    cal = smoke_lib.DirectGoogleCalendarClient(
        smoke_lib.DirectGoogleCredential("r1", "cid", "cs"), transport=httpx.MockTransport(handler))
    with pytest.raises(SystemExit) as e:
        cal._get_token(force_refresh=True)
    assert 'eval "$(uv run bin/google-direct-login.py C --local)"' in str(e.value)
    assert "op run" not in str(e.value)



# =============================================================================
# --local (card H3, internal design notes): the provider
# URLs follow the Target, and --local signs C in headlessly against the fake
# =============================================================================

FAKE = "http://127.0.0.1:8788"
_LOCAL_VARS = ("SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE", "SMOKE_LOCAL_UPSTREAM",
               "SMOKE_LOCAL_WRANGLER_ENV", "GOOGLE_DIRECT_CLIENT_ID", "GOOGLE_DIRECT_CLIENT_SECRET",
               "C_EMAIL")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for v in _LOCAL_VARS:
        monkeypatch.delenv(v, raising=False)


@pytest.fixture
def gl_local(monkeypatch, tmp_path):
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", FAKE)
    return _load("google_direct_login_local_test", "google-direct-login.py")


def test_live_provider_urls_are_unchanged():
    assert gl.AUTH_URL == "https://accounts.google.com/o/oauth2/v2/auth"
    assert gl.TOKEN_URL == "https://oauth2.googleapis.com/token"
    assert gl.USERINFO_URL == "https://openidconnect.googleapis.com/v1/userinfo"


def test_local_provider_urls_point_at_the_fake(gl_local):
    assert gl_local.AUTH_URL == f"{FAKE}/accounts.google.com/o/oauth2/v2/auth"
    assert gl_local.TOKEN_URL == f"{FAKE}/oauth2.googleapis.com/token"
    assert gl_local.USERINFO_URL == f"{FAKE}/openidconnect.googleapis.com/v1/userinfo"


class FakeGoogle:
    """The fake's Google authorize, token and userinfo routes."""

    def __init__(self, signed_in: str):
        self.signed_in = signed_in
        self.seen: list[httpx.Request] = []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.seen.append(req)
        assert req.url.host == "127.0.0.1" and req.url.port == 8788, f"left the fake: {req.url}"
        path = req.url.path
        if path == "/accounts.google.com/o/oauth2/v2/auth":
            q = dict(urllib.parse.parse_qsl(req.url.query.decode()))
            self.login_hint = q.get("login_hint")
            back = q["redirect_uri"] + "?" + urllib.parse.urlencode({"code": "gcode", "state": q["state"]})
            return httpx.Response(302, headers={"location": back})
        if path == "/oauth2.googleapis.com/token":
            self.form = dict(urllib.parse.parse_qsl(req.content.decode()))
            return httpx.Response(200, json={
                "access_token": "at", "refresh_token": "1//local-refresh",
                "scope": "openid email https://www.googleapis.com/auth/calendar.acls"})
        if path == "/openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(200, json={"email": self.signed_in})
        return httpx.Response(404)


def _no_browser(monkeypatch, mod):
    def boom(*_a, **_k):
        raise AssertionError("--local must not open a browser or a listener")
    monkeypatch.setattr(mod.webbrowser, "open", boom)
    monkeypatch.setattr(mod.http.server, "HTTPServer", boom)


def test_local_signs_in_headlessly_and_prints_the_live_export(gl_local, monkeypatch, capsys):
    fake = FakeGoogle("c@example.test")
    _no_browser(monkeypatch, gl_local)
    monkeypatch.setattr(gl_local, "_http_client", lambda: httpx.Client(transport=httpx.MockTransport(fake)))
    assert gl_local.main(["C", "--local", "--email", "c@example.test"]) == 0
    out = capsys.readouterr().out
    assert out.splitlines() == [gl_local.export_line("C", "1//local-refresh")]
    assert fake.login_hint == "c@example.test"
    assert fake.form["code"] == "gcode" and fake.form["redirect_uri"] == "http://127.0.0.1:8977/callback"
    assert fake.form["code_verifier"]


def test_local_needs_no_op_injected_client(gl_local, monkeypatch, capsys):
    # The fake accepts any Desktop client: a local run needs no secret.
    fake = FakeGoogle("c@example.test")
    _no_browser(monkeypatch, gl_local)
    monkeypatch.setattr(gl_local, "_http_client", lambda: httpx.Client(transport=httpx.MockTransport(fake)))
    assert gl_local.main(["C", "--local", "--email", "c@example.test"]) == 0
    assert fake.form["client_id"] and fake.form["client_secret"]


def test_local_refuses_the_wrong_account(gl_local, monkeypatch):
    fake = FakeGoogle("other@example.test")
    _no_browser(monkeypatch, gl_local)
    monkeypatch.setattr(gl_local, "_http_client", lambda: httpx.Client(transport=httpx.MockTransport(fake)))
    with pytest.raises(SystemExit, match="signed in as other@example.test"):
        gl_local.main(["C", "--local", "--email", "c@example.test"])


def test_local_needs_smoke_target_local(monkeypatch):
    _no_browser(monkeypatch, gl)
    monkeypatch.setattr(gl, "_http_client", lambda: pytest.fail("no request without SMOKE_TARGET=local"))
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_ID", "i")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_SECRET", "s")
    with pytest.raises(SystemExit, match="SMOKE_TARGET=local"):
        gl.main(["C", "--local", "--email", "c@example.test"])


def _must_not_open(monkeypatch, mod):
    monkeypatch.delenv("SMOKE_NO_BROWSER", raising=False)  # prove the local check alone refuses
    monkeypatch.setattr(mod.webbrowser, "open", lambda *a, **k: pytest.fail("opened a browser"))
    monkeypatch.setattr(mod.http.server, "HTTPServer", lambda *a, **k: pytest.fail("opened a listener"))
    monkeypatch.setattr(mod, "_http_client", lambda: pytest.fail("made a request"))


def test_without_local_under_the_local_stack_refuses_the_browser(gl_local, monkeypatch):
    # 2026-11-18 incident: a local run must never open a browser, never fall back.
    _must_not_open(monkeypatch, gl_local)
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_ID", "i")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_SECRET", "s")
    with pytest.raises(SystemExit, match="--local") as e:
        gl_local.main(["C", "--email", "c@example.test"])
    assert e.value.code not in (0, None)


def test_without_local_against_a_loopback_worker_refuses_the_browser(monkeypatch):
    _must_not_open(monkeypatch, gl)
    monkeypatch.setenv("SCHEDULER_URL", "http://127.0.0.1:21200")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_ID", "i")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_SECRET", "s")
    with pytest.raises(SystemExit, match="--local"):
        gl.main(["C", "--email", "c@example.test"])


def test_without_local_with_the_local_stacks_client_refuses_the_browser(monkeypatch):
    _must_not_open(monkeypatch, gl)
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_ID", "local-e2e-direct-client")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_SECRET", "local-e2e-direct-secret")
    with pytest.raises(SystemExit, match="--local"):
        gl.main(["C", "--email", "c@example.test"])


def test_smoke_no_browser_refuses_even_a_live_sign_in(monkeypatch):
    monkeypatch.setenv("SMOKE_NO_BROWSER", "1")
    monkeypatch.setattr(gl.webbrowser, "open", lambda *a, **k: pytest.fail("opened a browser"))
    monkeypatch.setattr(gl.http.server, "HTTPServer", lambda *a, **k: pytest.fail("opened a listener"))
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_ID", "i")
    monkeypatch.setenv("GOOGLE_DIRECT_CLIENT_SECRET", "s")
    with pytest.raises(SystemExit, match="SMOKE_NO_BROWSER"):
        gl.main(["C", "--email", "c@example.test"])


def test_live_still_needs_the_op_injected_client():
    with pytest.raises(SystemExit, match="op run"):
        gl.main(["C", "--email", "c@example.test"])


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
