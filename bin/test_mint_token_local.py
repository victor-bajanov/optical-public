#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Card H3 (internal design notes, decision L7):
`mint-token.py --local` signs in headlessly against the local e2e stack
(worker + fake IdP) instead of opening a browser, and prints the same
export block. Valid only under SMOKE_TARGET=local; the live path (no
--local) must not change, which the last tests pin.

The worker and the fake are an httpx.MockTransport; the token exchange and
whoami are the script's own seams, monkeypatched. No network.

Run: uv run bin/test_mint_token_local.py -q
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import sys
import urllib.parse
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).resolve().parent
sys.path.insert(0, str(BIN))
import test_headless_signin as world_mod  # noqa: E402  (the simulated worker + fake)


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


mint = _load("mint_token_local_test", "mint-token.py")

WORKER = world_mod.WORKER
FAKE = world_mod.FAKE
LIVE_URL = "https://scheduler.example.com"


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch, tmp_path):
    for v in ("SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE", "SMOKE_LOCAL_UPSTREAM",
              "SMOKE_LOCAL_WRANGLER_ENV", "SCHEDULER_URL", "D1_DATABASE_ID"):
        monkeypatch.delenv(v, raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "no-config"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))


@pytest.fixture
def local_env(monkeypatch, tmp_path):
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", FAKE)


@pytest.fixture
def no_browser(monkeypatch):
    def boom(*_a, **_k):
        raise AssertionError("a --local mint must never open a browser or a listener")
    monkeypatch.setattr(mint.webbrowser, "open", boom)
    monkeypatch.setattr(mint, "make_callback_server", boom)


class Seams:
    def __init__(self, monkeypatch, world, whoami: str | None = None):
        self.world = world
        self.exchanged: list[tuple[str, dict]] = []
        monkeypatch.setattr(mint, "_local_http_client",
                            lambda: httpx.Client(transport=httpx.MockTransport(world)))

        def exchange(base, form):
            self.exchanged.append((base, form))
            return {"access_token": "bear-1", "refresh_token": "refr-1", "scope": "scheduler:read"}

        monkeypatch.setattr(mint, "exchange_code", exchange)
        monkeypatch.setattr(mint, "fetch_whoami_email", lambda base, bearer: whoami)


def test_local_mint_follows_the_chain_and_prints_the_live_export_block(local_env, no_browser, monkeypatch, capsys):
    s = Seams(monkeypatch, world_mod.World(), whoami="a@example.test")
    rc = mint.main(["--local", "--url", WORKER, "--login-hint", "a@example.test"])
    out, err = capsys.readouterr()
    assert rc == 0, err
    lines = out.splitlines()
    assert lines[:2] == ["export SCHEDULER_BEARER=bear-1", "export SCHEDULER_REFRESH_TOKEN=refr-1"]
    assert lines[2].startswith("export SCHEDULER_MINTED_AT=")
    assert lines[3:] == ["export EXPECTED_TEST_ACCOUNT=a@example.test"]
    assert s.world.login_hints == ["a@example.test"]
    # The code the worker issued is exchanged at the worker, with the PKCE pair.
    base, form = s.exchanged[0]
    assert base == WORKER
    assert form["code"] == "optical-code" and form["client_id"] == "smoke-cli"
    assert form["redirect_uri"] == "http://localhost:8976/callback"
    sent = dict(urllib.parse.parse_qsl(s.world.seen[0].url.query.decode()))
    challenge = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest()).rstrip(b"=").decode()
    assert sent["code_challenge"] == challenge and sent["provider"] == "google"


def test_local_mint_passes_the_provider_to_the_worker(local_env, no_browser, monkeypatch, capsys):
    s = Seams(monkeypatch, world_mod.World())
    rc = mint.main(["--local", "--url", WORKER, "--provider", "microsoft", "--login-hint", "m@example.test"])
    assert rc == 0, capsys.readouterr().err
    assert any(r.url.path.startswith("/login.microsoftonline.com/") for r in s.world.seen)


def test_local_mint_refuses_the_wrong_account(local_env, no_browser, monkeypatch, capsys):
    Seams(monkeypatch, world_mod.World(), whoami="other@example.test")
    rc = mint.main(["--local", "--url", WORKER, "--login-hint", "a@example.test"])
    out, err = capsys.readouterr()
    assert rc == 1 and out == ""
    assert "other@example.test" in err


def test_local_mint_reports_a_refused_sign_in(local_env, no_browser, monkeypatch, capsys):
    Seams(monkeypatch, world_mod.World(refuse=True))
    rc = mint.main(["--local", "--url", WORKER, "--login-hint", "x@example.test"])
    out, err = capsys.readouterr()
    assert rc == 1 and out == ""
    assert "Invitation only" in err


def test_local_mint_defaults_the_url_to_scheduler_url(local_env, no_browser, monkeypatch, capsys):
    s = Seams(monkeypatch, world_mod.World())
    monkeypatch.setenv("SCHEDULER_URL", WORKER + "/")
    assert mint.main(["--local", "--no-verify"]) == 0, capsys.readouterr().err
    assert str(s.world.seen[0].url).startswith(WORKER + "/oauth/authorize?")


def test_local_mint_ignores_the_smoke_config(local_env, no_browser, monkeypatch, capsys, tmp_path):
    cfg = tmp_path / "cfg.toml"
    cfg.write_text('[defaults]\ntarget = "dev"\n[google]\na = "live@example.com"\nprimary = "a"\n')
    s = Seams(monkeypatch, world_mod.World())
    rc = mint.main(["--local", "--url", WORKER, "--config", str(cfg)])
    out, err = capsys.readouterr()
    assert rc == 0, err
    assert "EXPECTED_TEST_ACCOUNT" not in out
    assert s.world.login_hints == [None]


def test_local_needs_smoke_target_local(no_browser, monkeypatch, capsys):
    monkeypatch.setattr(mint, "_local_http_client", lambda: pytest.fail("no request without SMOKE_TARGET=local"))
    rc = mint.main(["--local", "--url", WORKER])
    assert rc == 2
    assert "SMOKE_TARGET=local" in capsys.readouterr().err


def test_local_refuses_a_non_loopback_url(local_env, no_browser, monkeypatch):
    monkeypatch.setattr(mint, "_local_http_client", lambda: pytest.fail("no request to a live host"))
    with pytest.raises(SystemExit, match="loopback"):
        mint.main(["--local", "--url", LIVE_URL])


def test_login_hint_is_only_valid_with_local(no_browser, capsys):
    rc = mint.main(["--url", LIVE_URL, "--no-config", "--login-hint", "a@example.test"])
    assert rc == 2
    assert "--local" in capsys.readouterr().err


# -- the live path is unchanged ------------------------------------------------


class _RefusedCallback:
    query = {"error": ["access_denied"]}

    def handle_request(self):
        pass

    def server_close(self):
        pass


def test_live_mint_opens_the_browser_with_todays_authorize_url(monkeypatch, capsys):
    monkeypatch.delenv("SMOKE_NO_BROWSER", raising=False)  # bin/conftest.py's guard
    opened: list[str] = []
    monkeypatch.setattr(mint.webbrowser, "open", opened.append)
    monkeypatch.setattr(mint, "make_callback_server", lambda port, timeout: _RefusedCallback())
    monkeypatch.setattr(mint, "_local_http_client", lambda: pytest.fail("live path went headless"))
    rc = mint.main(["--url", LIVE_URL, "--no-config"])
    assert rc == 1  # the fake callback refused; nothing was exchanged
    (url,) = opened
    p = urllib.parse.urlsplit(url)
    assert f"{p.scheme}://{p.netloc}{p.path}" == LIVE_URL + "/oauth/authorize"
    q = urllib.parse.parse_qsl(p.query)
    assert [k for k, _ in q] == ["response_type", "client_id", "redirect_uri", "code_challenge",
                                 "code_challenge_method", "scope", "state", "provider"]
    d = dict(q)
    assert (d["response_type"], d["client_id"], d["redirect_uri"], d["code_challenge_method"], d["provider"]) == (
        "code", "smoke-cli", "http://localhost:8976/callback", "S256", "google")
    assert d["scope"] == "scheduler:read scheduler:write calendar:raw-token admin"


# -- a local stack never gets the browser path (2026-11-18 incident) ----------
#
# A re-mint without --local opened the developer's real browser on the local
# worker's /oauth/authorize, whose 302 named the real accounts.google.com
# ("Error 401: invalid_client" for local-e2e.apps.googleusercontent.test).
# Any sign of the local stack now refuses the browser path, never falls back.


def _browser_must_not_open(monkeypatch):
    monkeypatch.delenv("SMOKE_NO_BROWSER", raising=False)  # prove the local check alone refuses
    monkeypatch.setattr(mint.webbrowser, "open", lambda *a, **k: pytest.fail("opened a browser"))
    monkeypatch.setattr(mint, "make_callback_server", lambda *a, **k: pytest.fail("opened a listener"))
    monkeypatch.setattr(mint, "_local_http_client", lambda: pytest.fail("went headless without --local"))


def test_live_mint_under_a_local_shell_refuses_the_browser(local_env, monkeypatch, capsys):
    _browser_must_not_open(monkeypatch)
    assert mint.main(["--url", WORKER, "--no-config"]) == 2
    err = capsys.readouterr().err
    assert "--local" in err and "SMOKE_TARGET=local" in err


@pytest.mark.parametrize("url", ["http://127.0.0.1:21200", "http://localhost:21200", "http://[::1]:21200",
                                 "http://127.1:21200", "http://0.0.0.0:21200", "http://localhost.:21200"])
def test_live_mint_against_a_loopback_url_refuses_the_browser(monkeypatch, capsys, url):
    _browser_must_not_open(monkeypatch)
    assert mint.main(["--url", url, "--no-config"]) == 2
    assert "--local" in capsys.readouterr().err


def test_live_mint_with_a_loopback_scheduler_url_refuses_the_browser(monkeypatch, capsys):
    _browser_must_not_open(monkeypatch)
    monkeypatch.setenv("SCHEDULER_URL", "http://127.0.0.1:21200")
    assert mint.main(["--no-config"]) == 2
    assert "--local" in capsys.readouterr().err


def test_live_mint_with_the_local_fake_in_the_shell_refuses_the_browser(monkeypatch, capsys):
    _browser_must_not_open(monkeypatch)
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", FAKE)
    assert mint.main(["--url", LIVE_URL, "--no-config"]) == 2
    assert "SMOKE_LOCAL_UPSTREAM" in capsys.readouterr().err


def test_smoke_no_browser_refuses_even_a_live_mint(monkeypatch, capsys):
    monkeypatch.setenv("SMOKE_NO_BROWSER", "1")
    monkeypatch.setattr(mint.webbrowser, "open", lambda *a, **k: pytest.fail("opened a browser"))
    monkeypatch.setattr(mint, "make_callback_server", lambda *a, **k: pytest.fail("opened a listener"))
    assert mint.main(["--url", LIVE_URL, "--no-config"]) == 2
    assert "SMOKE_NO_BROWSER" in capsys.readouterr().err


def test_bin_conftest_guards_every_test_against_a_real_browser():
    # bin/conftest.py: any test that reaches webbrowser.open unstubbed fails,
    # and any login script a test runs as a subprocess refuses the browser.
    import os
    import webbrowser
    assert os.environ.get("SMOKE_NO_BROWSER") == "1"
    for name in ("open", "open_new", "open_new_tab"):
        with pytest.raises(AssertionError, match="real browser"):
            getattr(webbrowser, name)("https://example.test/")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
