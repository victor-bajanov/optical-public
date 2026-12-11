#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""bin/engine-smoke.py under the local e2e target (card T10, plan
internal design notes decision L6): the posture comes
from the launcher's /__local/vars with no CLOUDFLARE_API_TOKEN, auto-detect
picks `worker` (the launcher pins SOLVER_ENGINE="worker"), and the
container-backed phases are refused as live-only. The live path reads the
Workers settings API exactly as before.

Run: uv run bin/test_engine_smoke_local.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent

_spec = importlib.util.spec_from_file_location("engine_smoke_local", BIN / "engine-smoke.py")
assert _spec and _spec.loader
es = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = es
_spec.loader.exec_module(es)

LOCAL = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:20500", "CLOUDFLARE_API_TOKEN": ""}


def _settings(**vars_):
    return 200, {"success": True, "errors": [], "result": {"bindings": [
        {"type": "plain_text", "name": k, "text": v} for k, v in vars_.items()]}}


def test_local_posture_reads_the_launcher_with_no_cloudflare_token():
    """local-smoke blanks CLOUDFLARE_API_TOKEN for every child: the read
    must not require it, nor build a deployed script name."""
    calls = []

    def http_get(url, headers):
        calls.append((url, headers))
        return _settings(SOLVER_ENGINE="worker", SOLVER_ENGINE_FANOUT="true")

    got = es.read_deployed_posture("acct", "dev", environ=LOCAL, http_get=http_get)
    assert got["SOLVER_ENGINE"] == "worker"
    (url, headers), = calls
    assert url == "http://127.0.0.1:20500/__local/vars" and "Authorization" not in headers


def test_local_auto_detect_picks_the_worker_phase():
    def http_get(url, headers):
        return _settings(SOLVER_ENGINE="worker")

    deployed = es.read_deployed_posture("acct", "dev", environ=LOCAL, http_get=http_get)
    assert es.phase_for_posture(deployed) == "worker"
    assert es.local_phase_refusal("worker", LOCAL) is None


def test_live_posture_still_needs_the_token_and_calls_the_settings_api():
    calls = []

    def http_get(url, headers):
        calls.append((url, headers))
        return _settings(SOLVER_ENGINE="fallback")

    env = {"CLOUDFLARE_API_TOKEN": "cf-tok"}
    assert es.read_deployed_posture("acct", "dev", environ=env, http_get=http_get)["SOLVER_ENGINE"] == "fallback"
    (url, headers), = calls
    assert url == ("https://api.cloudflare.com/client/v4/accounts/acct/workers/scripts/"
                   "weekly-scheduling-assistant-dev/settings")
    assert headers["Authorization"] == "Bearer cf-tok"
    with pytest.raises(SystemExit, match="CLOUDFLARE_API_TOKEN"):
        es.read_deployed_posture("acct", "dev", environ={}, http_get=http_get)


@pytest.mark.parametrize("phase", ["container", "shadow", "fallback"])
def test_container_phases_are_live_only_under_local(phase):
    why = es.local_phase_refusal(phase, LOCAL)
    assert why and "live-only" in why and "container" in why
    assert es.local_phase_refusal(phase, {}) is None


@pytest.mark.parametrize("phase", ["worker", "fanout"])
def test_engine_phases_run_locally(phase):
    assert es.local_phase_refusal(phase, LOCAL) is None



def test_live_crowded_week_is_unchanged():
    """The documented 2026-08-26 dev week: 24 tasks / 36 chunks / 39 h."""
    bodies = es.task_bodies("r", "2026-11-30T00:00", crowded=True, environ={})
    assert len(bodies) == 24 and es.seeded_chunk_count(bodies) == 36
    assert sum(b.get("duration_minutes") or sum(c["duration_minutes"] for c in b["chunks"]) for b in bodies) == 39 * 60


def test_local_crowded_week_keeps_the_lns_inside_the_fanout_cap():
    """Locally the calendar is empty, so the live week leaves the LNS 70
    sub-solves, past the 24-per-resolve cap (FN2 would see subsolve_cap).
    Twenty-four 75-min singles (30 h) measured 15 sub-solves and still clear
    the ms block's default MIN_CHUNKS (24) and the gate on dev (1)."""
    bodies = es.task_bodies("r", "2026-11-30T00:00", crowded=True, environ=LOCAL)
    assert len(bodies) == 24 and all(b.get("duration_minutes") == 75 for b in bodies)
    assert es.seeded_chunk_count(bodies) >= es.DEFAULT_FANOUT_MIN_CHUNKS
    assert es.posture_matches("fanout", {"SOLVER_ENGINE": "worker", "SOLVER_ENGINE_FANOUT": "true"},
                              es.seeded_chunk_count(bodies))[0]
    # The modest week is the same everywhere.
    assert es.task_bodies("r", "w", environ=LOCAL) == es.task_bodies("r", "w", environ={})


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
