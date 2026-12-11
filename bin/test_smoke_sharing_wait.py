#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guards for the shared free/busy sharing-propagation wait in
bin/_smoke_lib.py: one provider-aware budget (Google 120 s, Microsoft 600 s,
since Exchange applies an org-default calendarPermissions change slowly),
a poll loop that prints an occasional progress line instead of spamming,
and a provider-correct hint for a share that never propagated. Used by
bin/meeting-smoke.py (grant and revoke waits) and bin/meeting-find-smoke.py
(S1's share). No network.

Run: uv run bin/test_smoke_sharing_wait.py -q
"""
from __future__ import annotations

import importlib.util
import io
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("_smoke_lib_sharing_wait_test", "_smoke_lib.py")


def test_timeout_is_provider_aware():
    assert lib.SHARING_PROPAGATION_TIMEOUT_S == {"google": 120.0, "microsoft": 600.0}
    assert lib.sharing_propagation_timeout("google") == 120.0
    assert lib.sharing_propagation_timeout("microsoft") == 600.0


def test_every_provider_has_a_timeout_and_an_interval():
    for p in lib.PROVIDERS:
        assert lib.sharing_propagation_timeout(p) > 0
        assert 0 < lib.sharing_poll_interval(p) <= 15


def test_unknown_provider_is_refused():
    with pytest.raises(ValueError, match="outlook"):
        lib.sharing_propagation_timeout("outlook")
    with pytest.raises(ValueError, match="outlook"):
        lib.sharing_poll_interval("outlook")


class _Clock:
    def __init__(self):
        self.t = 0.0

    def now(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.t += s


def test_poll_returns_true_once_the_check_passes():
    clock, out = _Clock(), io.StringIO()
    hits = iter([False, False, True])
    assert lib.poll_sharing(lambda: next(hits), timeout=600, interval=10, what="B's share",
                            clock=clock.now, sleep=clock.sleep, out=out) is True
    assert clock.t == 20


def test_poll_times_out_false_after_the_budget():
    clock, out = _Clock(), io.StringIO()
    calls = []

    def never():
        calls.append(clock.t)
        return False

    assert lib.poll_sharing(never, timeout=600, interval=10, what="B's share",
                            clock=clock.now, sleep=clock.sleep, out=out) is False
    assert clock.t >= 600
    assert len(calls) <= 62  # ~one check per interval, not a busy loop


def test_poll_progress_is_occasional_not_per_poll():
    clock, out = _Clock(), io.StringIO()
    lib.poll_sharing(lambda: False, timeout=600, interval=10, what="B's share",
                     clock=clock.now, sleep=clock.sleep, out=out)
    lines = [l for l in out.getvalue().splitlines() if l.strip()]
    # 600 s at one line a minute: about ten lines, never sixty.
    assert 5 <= len(lines) <= 11, lines
    assert all("still waiting" in l and "B's share" in l and "/600s" in l for l in lines)
    assert "60s/600s" in lines[0]


def test_poll_is_silent_when_it_converges_inside_a_minute():
    clock, out = _Clock(), io.StringIO()
    hits = iter([False] * 5 + [True])
    assert lib.poll_sharing(lambda: next(hits), timeout=600, interval=10, what="x",
                            clock=clock.now, sleep=clock.sleep, out=out) is True
    assert out.getvalue() == ""


def test_poll_checks_at_least_once_with_zero_budget():
    clock, out = _Clock(), io.StringIO()
    assert lib.poll_sharing(lambda: True, timeout=0, interval=0, what="x",
                            clock=clock.now, sleep=clock.sleep, out=out) is True


def test_google_hint_names_calendar_acls():
    hint = lib.sharing_propagation_hint("google", "B")
    assert "calendar.acls" in hint and "B" in hint


def test_microsoft_hint_is_exchange_specific_and_never_google():
    hint = lib.sharing_propagation_hint("microsoft", "B")
    assert "Google" not in hint and "calendar.acls" not in hint
    assert "Exchange" in hint
    assert "My Organization" in hint
    assert "calendarPermissions" in hint
    assert "Calendars.ReadWrite" in hint
    assert "same tenant" in hint
    assert "600" in hint



def test_microsoft_revoke_hint_expects_not_shared():
    hint = lib.sharing_propagation_hint("microsoft", "C", visible=False)
    assert "Google" not in hint and "calendar.acls" not in hint
    assert "Exchange" in hint and "My Organization" in hint
    assert "none" in hint
    assert "free/busy or more" not in hint


def test_google_revoke_hint_names_the_acl_delete():
    hint = lib.sharing_propagation_hint("google", "C", visible=False)
    assert "re-consent" not in hint
    assert "freeBusyReader" in hint and "C" in hint


def test_grant_is_the_default_direction():
    assert lib.sharing_propagation_hint("microsoft", "B") == lib.sharing_propagation_hint("microsoft", "B", visible=True)

if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
