#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Card H3 (internal design notes, decision L7): the
headless sign-in follower in bin/_headless_signin.py, which mint-token.py
--local, mu-smoke-login.py --local and google-direct-login.py --local use in
place of a browser under SMOKE_TARGET=local.

The worker and the fake IdP are simulated with httpx.MockTransport; no
network. Every request the follower makes is asserted to be loopback.

Run: uv run bin/test_headless_signin.py -q
"""
from __future__ import annotations

import importlib.util
import sys
import urllib.parse
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("_headless_signin", BIN / "_headless_signin.py")
assert _spec and _spec.loader
hs = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = hs
_spec.loader.exec_module(hs)

WORKER = "http://127.0.0.1:8790"
FAKE = "http://127.0.0.1:8788"
CLI_REDIRECT = "http://localhost:8976/callback"
NONCE = "nonce-abc"
LOGIN_STATE = "login-state-1"
IDP_AUTHORIZE = {
    "google": "https://accounts.google.com/o/oauth2/v2/auth",
    "microsoft": "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
}


def to_local(url: str) -> str:
    """What _smoke_lib.provider_url does under SMOKE_TARGET=local."""
    p = urllib.parse.urlsplit(url)
    return f"{FAKE}/{p.netloc}{p.path}" + (f"?{p.query}" if p.query else "")


def authorize_url(provider: str | None = "google", state: str = "client-st") -> str:
    q = {"response_type": "code", "client_id": "smoke-cli", "redirect_uri": CLI_REDIRECT,
         "code_challenge": "chal", "code_challenge_method": "S256", "scope": "scheduler:read",
         "state": state}
    if provider:
        q["provider"] = provider
    return f"{WORKER}/oauth/authorize?" + urllib.parse.urlencode(q)


class World:
    """The worker's sign-in routes plus the fake IdP's authorize route."""

    def __init__(self, *, chooser: bool = False, refuse: bool = False, idp_on_fake: bool = False,
                 chooser_href: str | None = None):
        self.chooser = chooser
        # Overrides the chooser's Google link (a page linking off loopback).
        self.chooser_href = chooser_href
        self.refuse = refuse
        # worker/local's redirect rewrite: the worker's 302 already names the
        # fake (http://127.0.0.1:<fake>/<idp host>/...), never the real IdP.
        self.idp_on_fake = idp_on_fake
        self.seen: list[httpx.Request] = []
        self.login_hints: list[str | None] = []
        self.client_state = None

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.seen.append(req)
        assert req.url.host in ("127.0.0.1", "localhost"), f"left loopback: {req.url}"
        assert str(req.url).startswith((WORKER, FAKE)), f"unexpected origin: {req.url}"
        q = dict(urllib.parse.parse_qsl(req.url.query.decode()))
        path = req.url.path
        if str(req.url).startswith(WORKER) and path == "/oauth/authorize":
            self.client_state = q["state"]
            if "provider" not in q and self.chooser:
                g = (self.chooser_href or authorize_url("google", q["state"]).replace(WORKER, "")).replace("&", "&amp;")
                m = authorize_url("microsoft", q["state"]).replace(WORKER, "").replace("&", "&amp;")
                html = (f'<a class="btn btn-google" href="{g}">G</a>'
                        f'<a class="btn btn-microsoft" href="{m}">M</a>')
                return httpx.Response(200, html=html)
            idp = IDP_AUTHORIZE[q.get("provider", "google")]
            if self.idp_on_fake:
                idp = to_local(idp)
            loc = idp + "?" + urllib.parse.urlencode({
                "client_id": "gid", "redirect_uri": f"{WORKER}/auth/callback", "state": LOGIN_STATE})
            return httpx.Response(302, headers=[
                ("location", loc),
                ("set-cookie", f"__Host-login_nonce={NONCE}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"),
            ])
        if str(req.url).startswith(FAKE):
            host, _, rest = path.lstrip("/").partition("/")
            assert "/" + rest == urllib.parse.urlsplit(IDP_AUTHORIZE["google" if "google" in host else "microsoft"]).path
            self.login_hints.append(q.get("login_hint"))
            back = q["redirect_uri"] + "?" + urllib.parse.urlencode({"code": "idp-code", "state": q["state"]})
            return httpx.Response(302, headers={"location": back})
        if path == "/auth/callback":
            if f"__Host-login_nonce={NONCE}" not in (req.headers.get("cookie") or ""):
                return httpx.Response(400, html="<p>Login session mismatch. Please start again.</p>")
            if self.refuse:
                return httpx.Response(403, html="<h1>Invitation only</h1><p>Ask the operator.</p>")
            back = CLI_REDIRECT + "?" + urllib.parse.urlencode({"code": "optical-code", "state": self.client_state})
            return httpx.Response(302, headers={"location": back})
        return httpx.Response(404, text="no route")


def client(world: World) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(world))


def test_follows_the_chain_to_the_cli_redirect_and_returns_its_query():
    w = World()
    q = hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local,
                          provider="google", login_hint="a@example.test")
    assert q == {"code": "optical-code", "state": "client-st"}
    # worker authorize -> fake IdP -> worker callback; the CLI redirect is never fetched
    assert [r.url.path for r in w.seen] == [
        "/oauth/authorize", "/accounts.google.com/o/oauth2/v2/auth", "/auth/callback"]


def test_carries_the_secure_host_nonce_cookie_by_hand_over_http():
    w = World()
    hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local,
                      provider="google", login_hint="a@example.test")
    cb = [r for r in w.seen if r.url.path == "/auth/callback"][0]
    assert f"__Host-login_nonce={NONCE}" in cb.headers["cookie"]
    # never sent to the fake (a different origin)
    fake_req = [r for r in w.seen if str(r.url).startswith(FAKE)][0]
    assert "cookie" not in fake_req.headers


def test_names_the_account_to_the_fake_idp_with_login_hint():
    w = World()
    hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local,
                      provider="google", login_hint="b@example.test")
    assert w.login_hints == ["b@example.test"]


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_an_idp_url_the_worker_already_put_on_the_fake_still_gets_the_login_hint(provider):
    # Under the local stack the worker's 302 names the fake directly
    # (worker/local's redirect rewrite), so the hop is loopback already and
    # the follower must still name the account to the fake IdP.
    w = World(idp_on_fake=True)
    q = hs.follow_sign_in(client(w), authorize_url(provider), stop_at=CLI_REDIRECT,
                          to_local=lambda u: pytest.fail(f"rewrote an already-local URL {u}"),
                          provider=provider, login_hint="b@example.test")
    assert q == {"code": "optical-code", "state": "client-st"}
    assert w.login_hints == ["b@example.test"]


def test_without_a_login_hint_the_idp_url_is_unchanged():
    w = World()
    hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local,
                      provider="google")
    assert w.login_hints == [None]


def test_picks_the_requested_provider_from_the_chooser():
    w = World(chooser=True)
    q = hs.follow_sign_in(client(w), authorize_url(provider=None), stop_at=CLI_REDIRECT,
                          to_local=to_local, provider="microsoft", login_hint="m@example.test")
    assert q["code"] == "optical-code"
    assert any(r.url.path.startswith("/login.microsoftonline.com/") for r in w.seen)
    assert w.login_hints == ["m@example.test"]


def test_a_refused_sign_in_raises_with_the_status_and_page_text():
    w = World(refuse=True)
    with pytest.raises(hs.HeadlessSignInError, match=r"403.*Invitation only"):
        hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local,
                          provider="google", login_hint="x@example.test")


def test_a_refused_sign_in_carries_the_terminal_status_path_and_whole_page():
    """Card T12: trial-posture tells "Invitation only" from "Account already
    linked" by the page's heading, which the 200-char summary can lose behind
    a <style> block; the error carries the whole page and where it stopped."""
    w = World(refuse=True)
    with pytest.raises(hs.HeadlessSignInError) as e:
        hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT, to_local=to_local)
    assert e.value.status == 403
    assert e.value.path == "/auth/callback"
    assert "<h1>Invitation only</h1>" in e.value.body


def test_the_loopback_check_is_smoke_identitys_shared_one():
    """One loopback test for the whole harness: 127.1, 0.0.0.0 and the other
    spellings a browser or resolver takes as this machine count here too."""
    assert hs.is_loopback_host.__module__ == "_smoke_identity"
    assert hs.is_loopback_host.__qualname__ == "is_loopback_host"
    assert all(hs.is_loopback_host(h) for h in ("127.1", "0.0.0.0", "localhost.", "[::ffff:127.0.0.1]"))


def test_refuses_a_non_loopback_start_url_without_a_request():
    w = World()
    with pytest.raises(hs.HeadlessSignInError, match="loopback"):
        hs.follow_sign_in(client(w), "https://scheduler.example.com/oauth/authorize?x=1",
                          stop_at=CLI_REDIRECT, to_local=to_local, provider="google")
    assert w.seen == []


def test_refuses_a_hop_the_rewrite_leaves_off_loopback():
    w = World()
    with pytest.raises(hs.HeadlessSignInError, match="loopback"):
        hs.follow_sign_in(client(w), authorize_url(), stop_at=CLI_REDIRECT,
                          to_local=lambda u: u, provider="google")
    assert len(w.seen) == 1  # the worker's authorize only; never accounts.google.com


def test_refuses_a_chooser_link_that_leaves_loopback():
    """A chooser page whose link is absolute and off loopback (a real IdP)
    is refused before it is fetched: a local sign-in never leaves the box."""
    w = World(chooser=True, chooser_href="https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s")
    with pytest.raises(hs.HeadlessSignInError, match="loopback"):
        hs.follow_sign_in(client(w), authorize_url(provider=None), stop_at=CLI_REDIRECT,
                          to_local=to_local, provider="google", login_hint="a@example.test")
    assert w.seen and all(hs.is_loopback_host(r.url.host) for r in w.seen)


def test_a_redirect_loop_stops_at_the_hop_limit():
    def loop(req: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": f"{WORKER}/again"})

    with pytest.raises(hs.HeadlessSignInError, match="hops"):
        hs.follow_sign_in(httpx.Client(transport=httpx.MockTransport(loop)), authorize_url(),
                          stop_at=CLI_REDIRECT, to_local=to_local, provider="google")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
