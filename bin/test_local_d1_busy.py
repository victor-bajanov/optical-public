# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Local e2e smoke: the local D1 CLI retries a busy database.

Under SMOKE_TARGET=local, `wrangler d1 execute --local` opens the same sqlite
file the running worker (Miniflare) holds, and under load it can fail with
SQLITE_BUSY. DevD1 retries that with a bounded backoff, local target only:

- A read-only run (every statement a SELECT) retries on any BUSY.
- A write retries only on a BUSY raised inside the query transaction
  (wrangler's JSON error text carries it): miniflare runs the whole --command
  as one transactionSync, so that BUSY rolled everything back. A BUSY that
  surfaces as workerd's "internal error" came after the transaction ran (at
  getCurrentBookmark) and may follow a commit, so a write is NOT retried then.
- Any other failure, and every failure on a deployed (remote) D1, is raised
  on the first attempt exactly as before.
"""
from __future__ import annotations

import importlib.util
import itertools
import pathlib
import sys

import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent
_counter = itertools.count()

_LOCAL_VARS = (
    "SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE",
    "SMOKE_LOCAL_UPSTREAM", "SMOKE_LOCAL_WRANGLER_ENV",
)

OK_READ = '[{"results": [{"n": 1}], "success": true, "meta": {"duration": 0}}]'
OK_WRITE = '[{"results": [], "success": true, "meta": {"duration": 0, "changes": 1}}]'
# Captured from wrangler 4.92 with another connection holding the write lock:
# a BUSY inside the query transaction (clean D1 error, rolled back) ...
BUSY_IN_TXN = ("", '\n{\n  "error": {\n    "text": "NOSENTRY database is locked: SQLITE_BUSY"\n  }\n}\n')
# ... and one raised after it, at getCurrentBookmark (stdout says only "internal error").
BUSY_AFTER_TXN = (
    "workerd/util/sqlite.c++:1672: failed: SENTRY_DO SQLite failed; NOSENTRY database is locked: SQLITE_BUSY\n",
    '\n{\n  "error": {\n    "text": "Failed to parse body as JSON, got: Error: internal error; '
    'reference = 5upi337emnp0ei9subohspsa\\n    at D1DatabaseObject.queryExecute"\n  }\n}\n',
)
# The internal-error shape with the BUSY on stdout too: still after the
# transaction, so the "internal error" guard alone keeps a write from retrying.
BUSY_AFTER_TXN_ON_STDOUT = (
    "",
    '{"error": {"text": "Failed to parse body as JSON, got: Error: internal error; '
    'reference = x; SENTRY_DO SQLite failed; NOSENTRY database is locked: SQLITE_BUSY"}}',
)
NO_TABLE = ("", '{"error": {"text": "no such table: nope: SQLITE_ERROR"}}')


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for v in _LOCAL_VARS:
        monkeypatch.delenv(v, raising=False)


@pytest.fixture
def local(monkeypatch, tmp_path):
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", "http://127.0.0.1:22601")
    return _load(f"local_d1_busy_lib_{next(_counter)}", "_smoke_lib.py")


@pytest.fixture
def live():
    return _load(f"local_d1_busy_live_{next(_counter)}", "_smoke_lib.py")


class _P:
    def __init__(self, rc, stdout, stderr=""):
        self.returncode, self.stdout, self.stderr = rc, stdout, stderr


def _script(mod, monkeypatch, outcomes):
    """Fake wrangler: one outcome per call (the last repeats). An outcome is
    a stdout string (exit 0) or an (stderr, stdout) failure pair (exit 1)."""
    calls, sleeps = [], []

    def fake_run(cmd, **kw):
        out = outcomes[min(len(calls), len(outcomes) - 1)]
        calls.append(cmd)
        return _P(0, out) if isinstance(out, str) else _P(1, out[1], out[0])

    monkeypatch.setattr(mod.subprocess, "run", fake_run)
    monkeypatch.setattr(mod.time, "sleep", sleeps.append)
    return calls, sleeps


@pytest.mark.parametrize("busy", [BUSY_IN_TXN, BUSY_AFTER_TXN])
def test_local_read_retries_busy_then_succeeds(local, monkeypatch, busy):
    calls, sleeps = _script(local, monkeypatch, [busy, busy, OK_READ])
    assert local.DevD1(repo_root=REPO).query("SELECT 1 AS n") == [{"n": 1}]
    assert len(calls) == 3 and calls[0] == calls[1] == calls[2]
    assert len(sleeps) == 2 and all(s > 0 for s in sleeps)


def test_local_write_retries_a_busy_inside_the_transaction(local, monkeypatch):
    calls, sleeps = _script(local, monkeypatch, [BUSY_IN_TXN, OK_WRITE])
    local.DevD1(repo_root=REPO).execute("INSERT INTO t VALUES (1)")
    assert len(calls) == 2 and len(sleeps) == 1


def test_local_execute_changes_retries_a_busy_inside_the_transaction(local, monkeypatch):
    two = ('[{"results": [], "success": true, "meta": {"duration": 0}},'
           ' {"results": [{"changes": 2}], "success": true, "meta": {"duration": 0}}]')
    calls, _ = _script(local, monkeypatch, [BUSY_IN_TXN, two])
    assert local.DevD1(repo_root=REPO).execute_changes("DELETE FROM t") == 2
    assert len(calls) == 2


@pytest.mark.parametrize("busy", [BUSY_AFTER_TXN, BUSY_AFTER_TXN_ON_STDOUT])
def test_local_write_is_not_retried_on_a_busy_after_the_transaction(local, monkeypatch, busy):
    # That BUSY may follow a commit: retrying would double-apply the write.
    calls, sleeps = _script(local, monkeypatch, [busy, OK_WRITE])
    with pytest.raises(RuntimeError) as exc:
        local.DevD1(repo_root=REPO).execute("INSERT INTO t VALUES (1)")
    assert "SQLITE_BUSY" in str(exc.value)
    assert len(calls) == 1 and sleeps == []


@pytest.mark.parametrize("sql", ["SELECT 1 AS n", "INSERT INTO t VALUES (1)"])
def test_local_busy_forever_gives_up_within_the_budget(local, monkeypatch, sql):
    calls, sleeps = _script(local, monkeypatch, [BUSY_IN_TXN])
    with pytest.raises(RuntimeError) as exc:
        local.DevD1(repo_root=REPO).query(sql)
    assert "SQLITE_BUSY" in str(exc.value)
    assert len(calls) == len(sleeps) + 1 >= 4
    assert 3.0 <= sum(sleeps) <= 5.0


def test_local_other_errors_are_not_retried(local, monkeypatch):
    calls, sleeps = _script(local, monkeypatch, [NO_TABLE, OK_READ])
    with pytest.raises(RuntimeError) as exc:
        local.DevD1(repo_root=REPO).query("SELECT * FROM nope")
    assert "no such table" in str(exc.value)
    assert len(calls) == 1 and sleeps == []


@pytest.mark.parametrize("busy", [BUSY_IN_TXN, BUSY_AFTER_TXN])
@pytest.mark.parametrize("sql", ["SELECT 1 AS n", "INSERT INTO t VALUES (1)"])
def test_remote_d1_never_retries(live, monkeypatch, busy, sql):
    calls, sleeps = _script(live, monkeypatch, [busy, OK_READ])
    with pytest.raises(RuntimeError):
        live.DevD1(repo_root=REPO, env_name="dev").query(sql)
    assert len(calls) == 1 and sleeps == []
    assert "--remote" in calls[0]


def _regsmoke_under(local, monkeypatch):
    monkeypatch.setitem(sys.modules, "_smoke_lib", local)
    rs = _load(f"local_d1_busy_regsmoke_{next(_counter)}", "regression-smoke.py")
    rs._smoke_lib = local
    return rs


ROW = '[{"results": [{"scheduled_for": "2026-11-10T00:00:00Z"}], "success": true}]'


def test_regression_smoke_task_read_retries_a_busy_local_d1(local, monkeypatch):
    rs = _regsmoke_under(local, monkeypatch)
    calls, sleeps = _script(local, monkeypatch, [BUSY_AFTER_TXN, ROW])
    assert rs._d1_read_task("abc", "local") == {"scheduled_for": "2026-11-10T00:00:00Z"}
    assert len(calls) == 2 and len(sleeps) == 1
    assert calls[0] == rs._d1_read_task_cmd("abc", "local")


def test_regression_smoke_task_read_keeps_its_timeout_and_cwd(local, monkeypatch):
    rs = _regsmoke_under(local, monkeypatch)
    seen = {}

    def fake_run(cmd, **kw):
        seen.update(kw)
        return _P(0, ROW)

    monkeypatch.setattr(local.subprocess, "run", fake_run)
    rs._d1_read_task("abc", "local")
    assert seen["timeout"] == 120
    assert pathlib.Path(seen["cwd"]) == REPO / "worker"


@pytest.mark.parametrize("outcome", [NO_TABLE, "banner only, no json", "[]", '[{"success": true}]',
                                     '[{"results": "x"}]'])
def test_regression_smoke_task_read_wraps_failures_as_d1_read_error(local, monkeypatch, outcome):
    rs = _regsmoke_under(local, monkeypatch)
    _script(local, monkeypatch, [outcome])
    with pytest.raises(rs.D1ReadError):
        rs._d1_read_task("abc", "local")


@pytest.mark.parametrize("sql,read_only", [
    ("SELECT 1", True),
    ("  select a FROM t WHERE x='update'; SELECT 2;", True),
    ("INSERT INTO t VALUES (1)", False),
    ("DELETE FROM t; SELECT changes() AS changes", False),
    ("WITH x AS (SELECT 1) DELETE FROM t", False),
    ("", False),
])
def test_read_only_classifier(live, sql, read_only):
    assert live.d1_sql_is_read_only(sql) is read_only


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
