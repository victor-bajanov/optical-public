#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Sign a smoke account in to Google DIRECTLY (not through Optical) and print
its refresh token as an eval-able export, so a harness can manage that
account's own calendar sharing with no manual step.

For meeting-find-smoke's C: a calendar-only attendee must have no Optical
account on the target, so the scheduler's raw-token route can't serve it.
With C_GOOGLE_REFRESH set, the smoke grants A freeBusyReader on C's calendar
itself and revokes it at cleanup.

  eval "$(op run --env-file=.env -- uv run bin/google-direct-login.py C)"

Scope: openid email calendar.acls, nothing else (the email proves which
account signed in; calendar.acls is all the harness spends it on).

The OAuth client is a Google "Desktop app" client (any loopback port works,
no redirect URI to register), from the environment only:
  GOOGLE_DIRECT_CLIENT_ID, GOOGLE_DIRECT_CLIENT_SECRET   (inject with op run)
Its consent screen must list calendar.acls; while the app is in Testing, add C
as a test user, and Google expires the refresh token after 7 days.

The address defaults to $C_EMAIL, else [google].c in the smoke config. The
token goes to stdout only: never to disk, never into a vault item.

Local e2e stack (internal design notes, card H3): the
Google URLs go through _smoke_lib.provider_url, so under SMOKE_TARGET=local
they are the fake's. `--local` (refused without SMOKE_TARGET=local) signs in
headlessly: it follows the fake's authorize redirect with httpx
(bin/_headless_signin.py, login_hint = the address) instead of opening a
browser, and needs no op-injected client (the fake registers the cast's
installed client, worker/local/cast.json google.direct_client; the env's
client is used when set, as bin/local-smoke.py does). Without --local the
browser path is refused (non-zero exit, never a fallback) whenever the local
stack shows: SMOKE_TARGET=local, SMOKE_LOCAL_UPSTREAM set, a loopback
$SCHEDULER_URL, or a local-e2e GOOGLE_DIRECT_CLIENT_ID; with SMOKE_NO_BROWSER
set (every harness unit test, bin/conftest.py) no browser opens at all. The
export is the same:

  eval "$(uv run bin/google-direct-login.py C --local --email c@example.test)"
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import os
import secrets
import shlex
import sys
import tomllib
import urllib.parse
import webbrowser
from collections.abc import Mapping
from pathlib import Path

import importlib.util

import httpx

_BIN = Path(__file__).resolve().parent


def _load_bin_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, _BIN / filename)
    assert spec and spec.loader, f"could not load {filename}"
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


# Fresh, so its provider origin is this process's SMOKE_TARGET (fixed at import).
_smoke_lib = _load_bin_module("_smoke_lib", "_smoke_lib.py")
provider_url = _smoke_lib.provider_url
_smoke_identity = _load_bin_module("_smoke_identity", "_smoke_identity.py")

AUTH_URL = provider_url("https://accounts.google.com/o/oauth2/v2/auth")
TOKEN_URL = provider_url("https://oauth2.googleapis.com/token")
USERINFO_URL = provider_url("https://openidconnect.googleapis.com/v1/userinfo")
# The local stack's Desktop (installed) client: worker/local/cast.json
# google.direct_client, which the fake registers (fake-config.mjs). A local
# run needs no injected secret.
_LOCAL_CLIENT = ("local-e2e-direct-client", "local-e2e-direct-secret")
SCOPES = ("openid", "email", "https://www.googleapis.com/auth/calendar.acls")
DEFAULT_PORT = 8977
CALLBACK_TIMEOUT_S = 300
CONFIG_PATH = Path.home() / ".config" / "optical-smoke" / "config.toml"


def authorize_url(client_id: str, redirect_uri: str, challenge: str, state: str, email: str) -> str:
    return AUTH_URL + "?" + urllib.parse.urlencode({
        "client_id": client_id, "redirect_uri": redirect_uri, "response_type": "code",
        "scope": " ".join(SCOPES), "access_type": "offline",
        # consent: Google only returns a refresh token on a consent grant.
        "prompt": "consent select_account", "login_hint": email,
        "code_challenge": challenge, "code_challenge_method": "S256", "state": state,
    })


def code_exchange_form(client_id: str, client_secret: str, code: str, redirect_uri: str,
                       verifier: str) -> dict[str, str]:
    return {"grant_type": "authorization_code", "client_id": client_id,
            "client_secret": client_secret, "code": code, "redirect_uri": redirect_uri,
            "code_verifier": verifier}


def export_line(letter: str, refresh: str) -> str:
    return f"export {letter}_GOOGLE_REFRESH={shlex.quote(refresh)}"


def check_email(expected: str, got: str) -> None:
    if expected.strip().lower() != got.strip().lower():
        raise SystemExit(f"signed in as {got}, expected {expected}: sign in again as {expected}")


def client_from_env(environ: Mapping[str, str]) -> tuple[str, str]:
    cid, secret = environ.get("GOOGLE_DIRECT_CLIENT_ID"), environ.get("GOOGLE_DIRECT_CLIENT_SECRET")
    if not cid or not secret:
        raise SystemExit(
            "missing GOOGLE_DIRECT_CLIENT_ID/GOOGLE_DIRECT_CLIENT_SECRET: launch under op run "
            "(the smoke's Google Desktop OAuth client, mapped in .env)"
        )
    return cid, secret


def default_email(letter: str, environ: Mapping[str, str]) -> str | None:
    if environ.get(f"{letter}_EMAIL"):
        return environ[f"{letter}_EMAIL"]
    if CONFIG_PATH.exists():
        google = tomllib.loads(CONFIG_PATH.read_text()).get("google") or {}
        return google.get(letter.lower()) or None
    return None


def _http_client() -> httpx.Client:
    return httpx.Client(timeout=30.0)


def _pkce() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/callback":
            self.send_error(404)
            return
        self.server.query = dict(urllib.parse.parse_qsl(parsed.query))  # type: ignore[attr-defined]
        body = b"<!doctype html><h2>Signed in.</h2><p>Close this tab and return to the terminal.</p>"
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args) -> None:
        pass


def _browser_sign_in(url: str, port: int, email: str) -> dict[str, str] | None:
    server = http.server.HTTPServer(("127.0.0.1", port), _Handler)
    server.timeout = CALLBACK_TIMEOUT_S
    server.query = None  # type: ignore[attr-defined]
    print(f"# sign in as {email} (opening the browser; or open this URL):\n# {url}", file=sys.stderr)
    webbrowser.open(url)
    server.handle_request()
    q = server.query  # type: ignore[attr-defined]
    server.server_close()
    return q


def _local_sign_in(url: str, redirect_uri: str, email: str) -> dict[str, str]:
    headless = _load_bin_module("_headless_signin", "_headless_signin.py")
    print(f"# signing in as {email} headlessly (local e2e fake)", file=sys.stderr)
    try:
        with _http_client() as client:
            return headless.follow_sign_in(client, url, stop_at=redirect_uri, to_local=provider_url,
                                           provider="google", login_hint=email)
    except headless.HeadlessSignInError as e:
        raise SystemExit(f"headless sign-in failed: {e}") from None


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Direct Google sign-in for a calendar-only smoke account.")
    p.add_argument("letter", nargs="?", default="C", choices=["C"])
    p.add_argument("--email", default=None, help="the account to sign in as (default $C_EMAIL, else [google].c)")
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--local", action="store_true",
                   help="SMOKE_TARGET=local only: sign in headlessly against the local e2e fake")
    args = p.parse_args(argv)

    if args.local:
        if not _smoke_lib.is_local_target():
            raise SystemExit("--local needs SMOKE_TARGET=local (the local e2e stack); "
                             "a live sign-in opens the browser")
        env_client = (os.environ.get("GOOGLE_DIRECT_CLIENT_ID"), os.environ.get("GOOGLE_DIRECT_CLIENT_SECRET"))
        cid, secret = env_client if all(env_client) else _LOCAL_CLIENT
    else:
        # Never the browser path against the local e2e stack (2026-11-18):
        # refuse, never fall back. AUTH_URL is the fake's under SMOKE_TARGET=local.
        refusal = _smoke_identity.local_browser_refusal(
            "google-direct-login.py", os.environ, urls=(AUTH_URL,),
            client_ids=(os.environ.get("GOOGLE_DIRECT_CLIENT_ID") or "",))
        if refusal:
            raise SystemExit(refusal)
        cid, secret = client_from_env(os.environ)
    email = args.email or default_email(args.letter, os.environ)
    if not email:
        raise SystemExit(f"no address for {args.letter}: pass --email, export {args.letter}_EMAIL, "
                         f"or set [google].{args.letter.lower()} in {CONFIG_PATH}")

    redirect_uri = f"http://127.0.0.1:{args.port}/callback"
    verifier, challenge = _pkce()
    state = secrets.token_urlsafe(16)
    url = authorize_url(cid, redirect_uri, challenge, state, email)
    if args.local:
        q = _local_sign_in(url, redirect_uri, email)
    else:
        refusal = _smoke_identity.no_browser_refusal("google-direct-login.py", os.environ)
        if refusal:
            raise SystemExit(refusal)
        q = _browser_sign_in(url, args.port, email)
    if not q:
        raise SystemExit(f"no callback within {CALLBACK_TIMEOUT_S}s")
    if q.get("state") != state:
        raise SystemExit("state mismatch on the callback: refusing it")
    if "error" in q or "code" not in q:
        raise SystemExit(f"Google refused the sign-in: {q.get('error', 'no code')}")

    with _http_client() as client:
        r = client.post(TOKEN_URL, data=code_exchange_form(cid, secret, q["code"], redirect_uri, verifier))
        if r.status_code != 200:
            raise SystemExit(f"token exchange failed: {r.status_code} {r.text[:200]}")
        tok = r.json()
        refresh = tok.get("refresh_token")
        if not refresh:
            raise SystemExit("Google returned no refresh token (re-run: the consent prompt grants one)")
        granted = set((tok.get("scope") or "").split())
        if SCOPES[-1] not in granted:
            raise SystemExit("calendar.acls was not granted: tick the calendar sharing box on the consent screen")
        info = client.get(USERINFO_URL, headers={"Authorization": f"Bearer {tok['access_token']}"})
        info.raise_for_status()
        check_email(email, str(info.json().get("email") or ""))

    print(f"# {args.letter} = {email}: direct Google token minted (calendar.acls)", file=sys.stderr)
    print(export_line(args.letter, refresh))
    return 0


if __name__ == "__main__":
    sys.exit(main())
