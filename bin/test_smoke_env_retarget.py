# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""INF-02 (security review 2026-11-10): a leftover SMOKE_WRANGLER_ENV sent
smoke SQL to another env's D1.

`d1_for_db_id` took an explicit SMOKE_WRANGLER_ENV unconditionally, and
`DevD1.env_name` defaulted from it with no check, while every guard a harness
runs (assert_dev_url, assert_dev_db, assert_env_consistent) compares the URL
and the D1 id, never the wrangler env. With the variable left at `trial` from
earlier work, a direct run against the dev URL and dev D1 id passed every
guard and built `wrangler d1 execute DB --remote --env trial …`.

The rule now lives in one place, `_smoke_lib.smoke_wrangler_env`: an explicit
SMOKE_WRANGLER_ENV must name a smoke env (SMOKE_WRANGLER_ENVS) and, when the
D1 id is a registered smoke D1, the env that owns it. `DevD1` refuses a
non-smoke env at construction, and ms-smoke.py and poll-smoke.py route their
own copies of the precedence through the same rule.

This is the review's PoC (security-review/poc-infra/infra_pocs.py,
inf_smoke_env_retarget) with its assertion inverted.

Run: uv run bin/test_smoke_env_retarget.py
"""
from __future__ import annotations

import importlib.util
import pathlib
import sys

import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent

# Left over from earlier work on an env no smoke harness may write to.
_LEFTOVER = "trial"


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("smoke_env_retarget_test_lib", "_smoke_lib.py")
ms_smoke = _load("smoke_env_retarget_test_ms", "ms-smoke.py")
poll_smoke = _load("smoke_env_retarget_test_poll", "poll-smoke.py")

_DEV_URL = f"https://{lib._DEV_HOST}"


def test_inf02_a_leftover_smoke_wrangler_env_never_retargets_the_dev_d1(monkeypatch):
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", _LEFTOVER)
    # Controls: the URL/D1 guards still pass for the dev pair (they were never
    # the ones that should catch this).
    lib.assert_dev_url(_DEV_URL)
    lib.assert_dev_db(lib.DEV_DB_ID)
    lib.assert_env_consistent(_DEV_URL, lib.DEV_DB_ID)
    # The D1 helper refuses before any command is built or run (no wrangler
    # on PATH is needed: the raise precedes _cmd).
    with pytest.raises(SystemExit) as exc:
        lib.d1_for_db_id(lib.DEV_DB_ID, REPO)._cmd("DELETE FROM users WHERE subject='x'")
    msg = str(exc.value)
    assert _LEFTOVER in msg and "dev" in msg


def test_a_dev_d1_cannot_be_built_for_a_non_smoke_env(monkeypatch):
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", _LEFTOVER)
    with pytest.raises(SystemExit) as exc:
        lib.DevD1(repo_root=REPO)
    assert _LEFTOVER in str(exc.value)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV")
    with pytest.raises(SystemExit):
        lib.DevD1(repo_root=REPO, env_name=_LEFTOVER)
    for bad in ("prod", "", "custom-env"):
        with pytest.raises(SystemExit):
            lib.DevD1(repo_root=REPO, env_name=bad)


def _env_of(cmd: list[str]) -> str:
    return cmd[cmd.index("--env") + 1]


def test_an_explicit_env_must_own_the_database(monkeypatch):
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    assert _env_of(lib.d1_for_db_id(lib.DEV_DB_ID, REPO)._cmd("SELECT 1")) == "dev"
    assert lib.smoke_wrangler_env(lib.DEV_DB_ID, {}) == "dev"
    assert lib.smoke_wrangler_env(None, {}) == "dev"
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "dev")
    assert _env_of(lib.d1_for_db_id(lib.DEV_DB_ID, REPO)._cmd("SELECT 1")) == "dev"
    # An empty value is a shell artifact, read as unset.
    assert lib.smoke_wrangler_env(lib.DEV_DB_ID, {"SMOKE_WRANGLER_ENV": ""}) == "dev"


def test_the_smoke_envs_follow_the_registry():
    assert lib.SMOKE_WRANGLER_ENVS == frozenset(lib._WRANGLER_ENV_BY_DB_ID.values())
    assert _LEFTOVER not in lib.SMOKE_WRANGLER_ENVS


def test_every_harness_copy_of_the_rule_refuses(monkeypatch):
    with pytest.raises(SystemExit):
        ms_smoke.resolve_wrangler_env({"SMOKE_WRANGLER_ENV": _LEFTOVER}, lib.DEV_DB_ID)
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", _LEFTOVER)
    with pytest.raises(SystemExit):
        poll_smoke.wrangler_env_for(_DEV_URL, lib.DEV_DB_ID)
    with pytest.raises(SystemExit):
        poll_smoke.wrangler_env_for(_DEV_URL, None)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
