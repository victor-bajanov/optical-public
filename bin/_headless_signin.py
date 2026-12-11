"""Headless sign-in for the local e2e stack (card H3, decision L7 of
internal design notes).

Under SMOKE_TARGET=local the identity provider is the fake, which
auto-approves an authorize request for the account named by `login_hint`.
So instead of opening a browser, mint-token.py --local (and through it
mu-smoke-login.py --local) and google-direct-login.py --local follow the
redirect chain with httpx:

  worker /oauth/authorize  (the provider chooser, if shown: pick a provider)
  -> the IdP authorize URL the worker emits: already on the fake under the
     local stack (worker/local rewrites the 302), else the real host (e.g.
     accounts.google.com) rewritten onto the fake by `to_local`
     (_smoke_lib.provider_url); either way with `login_hint` added
  -> the fake 302s back to the worker's /auth/callback
  -> the worker 302s to the CLI's redirect_uri: stop there, never fetch it,
     and return its query (code + state, or error).

Cookies are carried by hand, per origin: the worker's `__Host-login_nonce`
is `Secure`, so an httpx cookie jar would not send it to http://127.0.0.1.

Every request stays on loopback. A hop that is not loopback is rewritten by
`to_local`; if that still is not loopback the follow stops before the
request (a local run never reaches a real provider).

Only the caller's httpx client is used; this module imports nothing
third-party, so a script can load it lazily on its --local path.
"""
from __future__ import annotations

import html
import importlib.util
import re
import sys
import urllib.parse
from pathlib import Path
from typing import Callable

MAX_HOPS = 12


class HeadlessSignInError(RuntimeError):
    """The chain ended anywhere but the CLI redirect (a refused sign-in, an
    error page, a non-loopback hop, a loop). When it stopped at a page,
    `status`, `path` and the whole `body` say which (a refused sign-in's
    heading names why); otherwise they are None."""

    def __init__(self, message: str, *, status: int | None = None, path: str | None = None,
                 body: str | None = None):
        super().__init__(message)
        self.status = status
        self.path = path
        self.body = body


def _load_smoke_identity():
    """bin/_smoke_identity.py (stdlib only), shared through sys.modules the
    way _smoke_lib loads it."""
    mod = sys.modules.get("_smoke_identity")
    if mod is not None:
        return mod
    spec = importlib.util.spec_from_file_location(
        "_smoke_identity", str(Path(__file__).resolve().parent / "_smoke_identity.py"))
    assert spec and spec.loader, "could not load _smoke_identity module"
    mod = importlib.util.module_from_spec(spec)
    sys.modules.setdefault(spec.name, mod)
    spec.loader.exec_module(mod)
    return mod


# The harness's one loopback test (localhost, 127.0.0.0/8 in any spelling,
# ::1, 0.0.0.0, ...): _smoke_identity's, which _smoke_lib re-exports.
is_loopback_host = _load_smoke_identity().is_loopback_host


def _same_endpoint(a: str, b: str) -> bool:
    pa, pb = urllib.parse.urlsplit(a), urllib.parse.urlsplit(b)
    return (pa.scheme, pa.netloc.lower(), pa.path or "/") == (pb.scheme, pb.netloc.lower(), pb.path or "/")


def _with_login_hint(url: str, login_hint: str | None) -> str:
    if not login_hint:
        return url
    p = urllib.parse.urlsplit(url)
    q = urllib.parse.parse_qsl(p.query, keep_blank_values=True)
    if any(k == "login_hint" for k, _ in q):
        return url
    q.append(("login_hint", login_hint))
    return urllib.parse.urlunsplit(p._replace(query=urllib.parse.urlencode(q)))


def _page_text(body: str, limit: int = 200) -> str:
    text = re.sub(r"<[^>]+>", " ", body)
    return " ".join(html.unescape(text).split())[:limit]


_CHOOSER_LINK = re.compile(r'<a\b[^>]*class="[^"]*\bbtn-(google|microsoft)\b[^"]*"[^>]*href="([^"]+)"')


def _chooser_link(body: str, provider: str | None) -> str | None:
    links = {m.group(1): html.unescape(m.group(2)) for m in _CHOOSER_LINK.finditer(body)}
    return links.get(provider or "")


def follow_sign_in(
    client,
    start_url: str,
    *,
    stop_at: str,
    to_local: Callable[[str], str],
    provider: str | None = None,
    login_hint: str | None = None,
    max_hops: int = MAX_HOPS,
) -> dict[str, str]:
    """Follow the sign-in chain from `start_url` (loopback) until a redirect
    to `stop_at` (scheme, host and path compared), and return that
    redirect's query as a flat dict. Raises HeadlessSignInError otherwise."""
    if not is_loopback_host(urllib.parse.urlsplit(start_url).hostname):
        raise HeadlessSignInError(f"refusing a non-loopback start URL {start_url!r}: a local sign-in stays on loopback")
    jar: dict[str, dict[str, str]] = {}  # netloc -> {cookie name: value}
    url = start_url
    for _ in range(max_hops):
        netloc = urllib.parse.urlsplit(url).netloc.lower()
        headers = {"user-agent": "optical-headless-signin/1"}
        if jar.get(netloc):
            headers["cookie"] = "; ".join(f"{k}={v}" for k, v in jar[netloc].items())
        client.cookies.clear()  # only the hand-carried jar above, never httpx's
        resp = client.get(url, headers=headers, follow_redirects=False)
        for raw in resp.headers.get_list("set-cookie"):
            name, sep, value = raw.split(";", 1)[0].strip().partition("=")
            if sep and name:
                jar.setdefault(netloc, {})[name] = value
        if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
            nxt = urllib.parse.urljoin(url, resp.headers["location"])
            if _same_endpoint(nxt, stop_at):
                return dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(nxt).query))
            if not is_loopback_host(urllib.parse.urlsplit(nxt).hostname):
                nxt = _with_login_hint(to_local(nxt), login_hint)
                if not is_loopback_host(urllib.parse.urlsplit(nxt).hostname):
                    raise HeadlessSignInError(
                        f"refusing to follow {nxt!r}: not loopback (is SMOKE_LOCAL_UPSTREAM the fake?)")
            elif urllib.parse.urlsplit(nxt).netloc.lower() != urllib.parse.urlsplit(start_url).netloc.lower():
                # Already on the fake (worker/local rewrites the worker's IdP
                # redirect): still name the account to it.
                nxt = _with_login_hint(nxt, login_hint)
            url = nxt
            continue
        if resp.status_code == 200:
            link = _chooser_link(resp.text, provider)
            if link:
                url = urllib.parse.urljoin(url, link)
                if not is_loopback_host(urllib.parse.urlsplit(url).hostname):
                    raise HeadlessSignInError(
                        f"refusing to follow the chooser link {url!r}: not loopback")
                continue
        stopped = urllib.parse.urlsplit(url).path
        raise HeadlessSignInError(
            f"sign-in stopped at {stopped} with {resp.status_code}: {_page_text(resp.text)}",
            status=resp.status_code, path=stopped, body=resp.text)
    raise HeadlessSignInError(f"sign-in did not reach {stop_at} within {max_hops} hops")
