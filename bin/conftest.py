"""Shared pytest guards for every bin/test_*.py.

No test may open a real browser. On 2026-11-18 a local e2e re-mint without
--local opened the developer's real browser on a local worker's
/oauth/authorize, which 302'd to the real accounts.google.com. Tests stub the
browser where they exercise it; this fixture makes forgetting to fail loudly
instead of opening one:

- webbrowser.open / open_new / open_new_tab raise in-process (a test that
  wants the live path monkeypatches its own stub over this one);
- SMOKE_NO_BROWSER=1 is set, so a login script a test runs as a subprocess
  (mint-token.py, google-direct-login.py) refuses its browser path too.

No test may write the developer's real smoke-runner history
(~/.local/state/optical-smoke/runs.jsonl and its logs). The same day a gate
run appended local entries there. Every test's XDG_STATE_HOME (inherited by
any subprocess) and in-process Path.home() point under its own tmp_path, so
a RunnerCore built without an explicit state_dir lands there too.
"""
from __future__ import annotations

import webbrowser
from pathlib import Path

import pytest


def _no_real_browser(*_a, **_k):
    raise AssertionError("a test tried to open a real browser: stub webbrowser.open")


@pytest.fixture(autouse=True)
def _never_a_real_browser(monkeypatch):
    for name in ("open", "open_new", "open_new_tab"):
        monkeypatch.setattr(webbrowser, name, _no_real_browser)
    monkeypatch.setenv("SMOKE_NO_BROWSER", "1")


@pytest.fixture(autouse=True)
def _never_the_real_state_dir(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "xdg-state"))
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
