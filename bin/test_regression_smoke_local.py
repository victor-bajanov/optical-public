# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "pydantic>=2.7", "rich>=13.7"]
# ///
"""regression-smoke under SMOKE_TARGET=local (card T2,
internal design notes).

The local worker's OAUTH_ISSUER is its own loopback origin, so every link it
renders (the feed URL on the /cal-reveal page included) is `http://127.0.0.1:…`.
A live target keeps the https-only match byte for byte; the local target
accepts http on a loopback host only.
"""
import importlib.util
import pathlib
import sys

import pytest

_spec = importlib.util.spec_from_file_location(
    "regsmoke_local", pathlib.Path(__file__).parent / "regression-smoke.py"
)
assert _spec and _spec.loader
regsmoke = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = regsmoke
_spec.loader.exec_module(regsmoke)

PAGE = "<code>{url}</code><button>Copy</button>"


def test_live_feed_url_is_https_only():
    live = "https://scheduler-dev.example.com/cal/abc123/busy.ics"
    assert regsmoke._feed_url_in(PAGE.format(url=live), {}) == live
    assert regsmoke._feed_url_in(PAGE.format(url="http://127.0.0.1:19500/cal/abc/busy.ics"), {}) is None


def test_local_feed_url_is_the_loopback_worker():
    env = {"SMOKE_TARGET": "local"}
    url = "http://127.0.0.1:19500/cal/abc123/busy.ics"
    assert regsmoke._feed_url_in(PAGE.format(url=url), env) == url


@pytest.mark.parametrize("url", [
    "http://scheduler-dev.example.com/cal/abc/busy.ics",   # http off loopback
    "https://scheduler-dev.example.com/cal/abc/busy.ics",  # a live host under local
])
def test_local_feed_url_refuses_anything_off_loopback(url):
    assert regsmoke._feed_url_in(PAGE.format(url=url), {"SMOKE_TARGET": "local"}) is None


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
