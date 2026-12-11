#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guard for bin/reset-smoke-env.py's harness-row D1 sledgehammer (WP5,
internal design notes).

`wipe_harness_d1` used to match only "[regsmoke"-titled tasks/templates. That
already missed most of regression-smoke.py's own tasks, and two other
harnesses leave D1 residue it never touched at all:

- bin/regression-smoke.py's generic L1-L5 tasks get a realistic-looking title
  ("Spec review", "Gym", "Run", "1:1", "Process inbox", ... — see
  `_TITLE_BY_CTX` there) and are identifiable ONLY by their
  `source.external_id` starting with "regsmoke-" (its own `_task_is_harness`
  keys on exactly that). Only the "must_include" family
  ("[regsmoke] Mandatory deliverable N") and templates carry the title
  prefix.
- bin/meeting-smoke.py tags its filler tasks AND its imported-meeting tasks
  (title inherited verbatim from the Google event summary, per
  worker/src/meetings/sync.ts:85) with the "[mtg-smoke]" title prefix.
- bin/multiuser-smoke.py's templates use the "[mu-smoke]" title prefix
  defensively (it never actually POSTs a template today), but its TASKS are
  posted with a generic title ("iso task" — see bin/multiuser-smoke.py's
  `_task_body`) and are instead identifiable only by their
  `source.external_id` starting with "mu-smoke-". A title-only sweep would
  silently leave every orphaned mu-smoke task behind.

This file pins the pure selection predicates (`is_harness_row`,
`is_harness_task`) against fixture rows, and `wipe_harness_d1` end-to-end
against a mocked SchedulerClient transport.

Caveat pinned by test_wipe_harness_d1_deletes_exactly_the_harness_rows_in_order:
the sweep runs as ONE identity (`/v1/tasks` is owner-scoped), so it only
ever sees and deletes rows owned by whichever account reset-smoke-env.py
authenticates as.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


rse = _load("reset_smoke_env_test", "reset-smoke-env.py")


# ---------------------------------------------------------------------------
# is_harness_row: pure title-prefix predicate, shared by tasks + templates.
# ---------------------------------------------------------------------------

def test_regsmoke_title_is_harness_row():
    row = {"title": "[regsmoke] Mandatory deliverable 1"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is True


def test_mtg_smoke_title_is_harness_row():
    # Both the filler-task title and an imported-meeting task's title (copied
    # from the calendar event summary) start with "[mtg-smoke]".
    row = {"title": "[mtg-smoke] filler my-label"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is True


def test_mu_smoke_template_title_is_harness_row():
    row = {"title": "[mu-smoke] weekly sync"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is True


def test_tzsmoke_task_title_is_harness_row():
    # bin/timezone-smoke.py's fixtures ("[tzsmoke] task N"); a crashed run
    # can leave them behind.
    row = {"title": "[tzsmoke] task 0"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is True


def test_id_smoke_marker_title_is_harness_row():
    # bin/identity-smoke.py's marker task ("[id-smoke] rebind marker"), owned
    # by B; a run killed before its cleanup leaves it behind.
    row = {"title": "[id-smoke] rebind marker"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is True


def test_dlg_smoke_task_is_harness_task():
    # bin/delegation-smoke.py's tasks, owned by its principal B (created by A
    # acting for B); a run killed before its teardown leaves them behind.
    assert rse.is_harness_row({"title": "[dlg-smoke] d2 0"}, rse.HARNESS_TITLE_PREFIXES) is True
    task = {"title": "renamed", "source": {"kind": "mcp", "external_id": "dlg-smoke-d2-0a1b2c3d-0"}}
    assert rse.is_harness_task(task) is True


def test_id_smoke_marker_matched_by_external_id():
    task = {"title": "renamed", "source": {"kind": "mcp", "external_id": "id-smoke-0123456789ab"}}
    assert rse.is_harness_task(task) is True


def test_real_user_row_is_not_harness_row():
    row = {"title": "Write memo"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is False


def test_title_merely_containing_prefix_midstring_is_not_harness_row():
    row = {"title": "Notes about [regsmoke stuff, ignore"}
    assert rse.is_harness_row(row, rse.HARNESS_TITLE_PREFIXES) is False


def test_non_string_title_is_not_harness_row():
    assert rse.is_harness_row({"title": None}, rse.HARNESS_TITLE_PREFIXES) is False
    assert rse.is_harness_row({}, rse.HARNESS_TITLE_PREFIXES) is False


# ---------------------------------------------------------------------------
# is_harness_task: title check plus the mu-smoke source.external_id fallback.
# ---------------------------------------------------------------------------

def test_mu_smoke_task_matched_by_external_id_despite_generic_title():
    task = {"title": "iso task", "source": {"kind": "mcp", "external_id": "mu-smoke-a-0"}}
    assert rse.is_harness_task(task) is True


def test_regsmoke_task_still_matched_by_title():
    task = {"title": "[regsmoke] Mandatory deliverable 1",
            "source": {"kind": "rest", "external_id": "regsmoke-L2-00"}}
    assert rse.is_harness_task(task) is True


def test_regsmoke_generic_titled_task_matched_by_external_id():
    # The generic L1-L5 family: a realistic title ("Gym"), matched only via
    # source.external_id ("regsmoke-L<label>-<nn>") like regression-smoke.py's
    # own _task_is_harness does.
    task = {"title": "Gym", "source": {"kind": "mcp", "external_id": "regsmoke-L3-05"}}
    assert rse.is_harness_task(task) is True


def test_real_task_with_generic_title_and_unrelated_source_not_matched():
    task = {"title": "iso task", "source": {"kind": "rest", "external_id": "user-1"}}
    assert rse.is_harness_task(task) is False


def test_task_missing_source_entirely_not_matched():
    assert rse.is_harness_task({"title": "Write memo"}) is False


def test_task_with_non_dict_source_not_matched_and_does_not_raise():
    task = {"title": "Write memo", "source": "not-a-dict"}
    assert rse.is_harness_task(task) is False


def test_external_id_without_trailing_hyphen_is_not_matched():
    # Negative pin on the trailing hyphen in the prefix: neither a bare
    # "mu-smoke" nor an unrelated "mu-smokeX" should match "mu-smoke-".
    assert rse.is_harness_task({"title": "x", "source": {"external_id": "mu-smoke"}}) is False
    assert rse.is_harness_task({"title": "x", "source": {"external_id": "mu-smokeX"}}) is False


# ---------------------------------------------------------------------------
# wipe_harness_d1: end-to-end against a mocked SchedulerClient transport.
# ---------------------------------------------------------------------------

TASKS = [
    {"id": "t-regsmoke", "title": "[regsmoke] Mandatory deliverable 1",
     "source": {"kind": "rest", "external_id": "regsmoke-L2-00"}},
    {"id": "t-regsmoke-generic", "title": "Gym",
     "source": {"kind": "mcp", "external_id": "regsmoke-L3-05"}},
    {"id": "t-mtgsmoke", "title": "[mtg-smoke] filler my-label",
     "source": {"kind": "mcp", "external_id": "mtg-smoke-filler-my-label"}},
    {"id": "t-mtgsmoke-meeting", "title": "[mtg-smoke] owned meeting my-label",
     "source": {"kind": "meeting", "external_id": "evt_abc123"}},
    {"id": "t-musmoke", "title": "iso task",
     "source": {"kind": "mcp", "external_id": "mu-smoke-a-0"}},
    {"id": "t-real", "title": "Write memo",
     "source": {"kind": "rest", "external_id": "user-1"}},
    # A poll-smoke leftover in the tasks table (unrealistic in practice — poll
    # rows live in the `polls` table, wiped separately by wipe_harness_polls
    # — but proves "[pollsmoke]" is deliberately NOT in HARNESS_TITLE_PREFIXES).
    {"id": "t-pollsmoke", "title": "[pollsmoke] leftover",
     "source": {"kind": "rest", "external_id": "user-2"}},
]
TEMPLATES = [
    {"id": "tpl-regsmoke", "title": "[regsmoke] Standup"},
    {"id": "tpl-musmoke", "title": "[mu-smoke] weekly sync"},
    {"id": "tpl-real", "title": "Gym"},
]


def _make_client(calls: list[tuple[str, str]]) -> "rse.SchedulerClient":
    tasks, templates = list(TASKS), list(TEMPLATES)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        calls.append((request.method, path))
        if request.method == "GET" and path == "/v1/tasks":
            return httpx.Response(200, json={"tasks": tasks})
        if request.method == "GET" and path == "/v1/templates":
            return httpx.Response(200, json={"templates": templates})
        if request.method == "DELETE":
            # Deletes really delete, so the post-wipe re-list (RS1) is clean.
            rid = path.rsplit("/", 1)[1]
            tasks[:] = [t for t in tasks if t["id"] != rid]
            templates[:] = [t for t in templates if t["id"] != rid]
            return httpx.Response(200, json={})
        raise AssertionError(f"unexpected request: {request.method} {path}")

    sched = rse.SchedulerClient(rse.Identity(
        scheduler_url="https://scheduler-dev.example",
        bearer="b", refresh_token="r", expected_email="x@y",
    ))
    sched._client = httpx.Client(transport=httpx.MockTransport(handler))
    return sched


def test_wipe_harness_d1_deletes_exactly_the_harness_rows_in_order():
    calls: list[tuple[str, str]] = []
    sched = _make_client(calls)
    rse.wipe_harness_d1(sched, dry_run=False)

    delete_calls = [c for c in calls if c[0] == "DELETE"]
    assert delete_calls == [
        ("DELETE", "/v1/tasks/t-regsmoke"),
        ("DELETE", "/v1/tasks/t-regsmoke-generic"),
        ("DELETE", "/v1/tasks/t-mtgsmoke"),
        ("DELETE", "/v1/tasks/t-mtgsmoke-meeting"),
        ("DELETE", "/v1/tasks/t-musmoke"),
        ("DELETE", "/v1/templates/tpl-regsmoke"),
        ("DELETE", "/v1/templates/tpl-musmoke"),
    ]
    # Real, non-harness rows are never touched, nor is a [pollsmoke] row
    # (that family is wiped from the polls table by wipe_harness_polls, not
    # from tasks/templates).
    assert ("DELETE", "/v1/tasks/t-real") not in calls
    assert ("DELETE", "/v1/tasks/t-pollsmoke") not in calls
    assert ("DELETE", "/v1/templates/tpl-real") not in calls


def test_wipe_harness_d1_dry_run_deletes_nothing(capsys):
    calls: list[tuple[str, str]] = []
    sched = _make_client(calls)
    rse.wipe_harness_d1(sched, dry_run=True)

    assert all(c[0] == "GET" for c in calls)
    out = capsys.readouterr().out
    assert "5 task(s)" in out
    assert "2 template(s)" in out


# ---------------------------------------------------------------------------
# --provider default: an exported-but-empty SMOKE_PROVIDER must not bypass
# argparse's choices= validation via `default=os.environ.get(...)` reading
# "" instead of falling back to "google".
# ---------------------------------------------------------------------------

def test_provider_default_falls_back_to_google_when_smoke_provider_is_empty(monkeypatch):
    monkeypatch.setenv("SMOKE_PROVIDER", "")
    args = rse.build_parser().parse_args([])
    assert args.provider == "google"



# ---------------------------------------------------------------------------
# Delegated access (bin/delegation-smoke.py, card T9). A delegate must name an
# owner on every /v1 call (400 owner_required otherwise), so a delegations row
# left for the cast would break every other ladder that calls as A or B
# without the header: the reset deletes the cast's rows. And the delegation
# ladder's pre-step offboards B, whose deactivated users row must go too, or
# discovery refuses B (403 owner_not_member, decision 29). Direct D1,
# smoke D1 ids only.
# ---------------------------------------------------------------------------

class _RecordingD1:
    def __init__(self, rows=None):
        self.sql: list[str] = []
        self.rows = rows or []

    def execute(self, sql: str) -> None:
        self.sql.append(sql)

    def query(self, sql: str) -> list[dict]:
        self.sql.append(sql)
        return self.rows


def test_delegation_cast_collects_every_projected_identity(monkeypatch):
    for k in ("EXPECTED_TEST_ACCOUNT", "A_EXPECTED_EMAIL", "B_EXPECTED_EMAIL", "C_EXPECTED_EMAIL"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("EXPECTED_TEST_ACCOUNT", "a@x.example")
    monkeypatch.setenv("A_EXPECTED_EMAIL", "a@x.example")
    monkeypatch.setenv("B_EXPECTED_EMAIL", "b@x.example")
    monkeypatch.setenv("C_EXPECTED_EMAIL", "")
    assert rse.delegation_cast() == ["a@x.example", "b@x.example"]


def test_delegation_wipe_sql_covers_both_sides_of_every_pair():
    sql = rse.delegation_wipe_sql(["a@x.example", "o'b@x.example"])
    assert sql == ("DELETE FROM delegations WHERE owner_subject IN ('a@x.example', 'o''b@x.example') "
                   "OR delegate_subject IN ('a@x.example', 'o''b@x.example')")
    assert rse.delegation_wipe_sql([]) is None


def test_purge_deactivated_user_sql_only_touches_a_deactivated_row():
    sql = rse.purge_deactivated_user_sql("b@x.example")
    assert sql == "DELETE FROM users WHERE subject = 'b@x.example' AND is_active = 0"


@pytest.mark.parametrize("db_id", [None, "", "REPLACE_WITH_YOUR_PROD_D1_DATABASE_ID", "not-a-smoke-db", "local"])
def test_delegation_wipes_refuse_anything_but_a_smoke_db(monkeypatch, db_id):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    calls: list = []
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: calls.append(a) or _RecordingD1())
    assert rse.wipe_delegations(db_id, BIN.parent, ["a@x.example"], dry_run=False) is False
    assert rse.purge_deactivated_user(db_id, BIN.parent, "b@x.example", dry_run=False) is False
    assert calls == []


# Card N1 (internal design notes): the `baseline` fixture
# is built by running this script against the local stack (SMOKE_TARGET=local,
# D1_DATABASE_ID=local). Its direct-D1 sweeps must run there too, and only
# there: the local sentinel is refused on a live target.

def _local_target(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)


def test_direct_d1_sweeps_run_on_the_local_stack(monkeypatch):
    _local_target(monkeypatch)
    d1 = _CountingD1(before=1, after=0)
    seen: list = []
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: seen.append(a[0]) or d1)
    local = rse._smoke_lib.LOCAL_DB_ID
    assert rse.wipe_delegations(local, BIN.parent, ["a@x.example"], dry_run=False) is True
    assert rse.purge_deactivated_user(local, BIN.parent, "b@x.example", dry_run=True) is True
    assert seen == [local, local]


def test_poll_wipe_runs_on_the_local_stack(monkeypatch, capsys):
    _local_target(monkeypatch)
    d1 = _PollD1(residue=0)
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    rse.wipe_harness_polls(rse._smoke_lib.LOCAL_DB_ID, BIN.parent, dry_run=False, sleep=lambda s: None)
    assert "wiped harness polls: 2 poll(s)" in capsys.readouterr().out


def test_the_local_sentinel_is_refused_on_a_live_target(monkeypatch, capsys):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    calls: list = []
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: calls.append(a) or _RecordingD1())
    local = rse._smoke_lib.LOCAL_DB_ID
    assert rse.wipe_delegations(local, BIN.parent, ["a@x.example"], dry_run=False) is False
    rse.wipe_harness_polls(local, BIN.parent, dry_run=False, sleep=lambda s: None)
    assert calls == []
    assert "REFUSING" in capsys.readouterr().err


def test_a_deployed_db_id_is_refused_on_the_local_target(monkeypatch):
    _local_target(monkeypatch)
    calls: list = []
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: calls.append(a) or _RecordingD1())
    assert rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"], dry_run=False) is False
    rse.wipe_harness_polls(rse._smoke_lib.DEV_DB_ID, BIN.parent, dry_run=False, sleep=lambda s: None)
    assert calls == []


def test_delegation_wipes_take_the_local_d1_only_under_the_local_target(monkeypatch):
    """delegation-smoke's P1 purge and teardown wipe under SMOKE_TARGET=local:
    the launcher's sqlite (D1_DATABASE_ID=local) is the smoke db there."""
    monkeypatch.setenv("SMOKE_TARGET", "local")
    d1 = _CountingD1(before=1, after=0)
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    assert rse.wipe_delegations("local", BIN.parent, ["a@x.example"], dry_run=False) is True
    assert rse.purge_deactivated_user("local", BIN.parent, "b@x.example", dry_run=False) is True
    # A deployed smoke db is never the local target's.
    assert rse.purge_deactivated_user(rse._smoke_lib.DEV_DB_ID, BIN.parent, "b@x.example", dry_run=False) is False


def test_wipe_delegations_deletes_the_cast_rows(monkeypatch):
    d1 = _CountingD1(before=2, after=0)
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    assert rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example", "b@x.example"],
                                dry_run=False) is True
    assert rse.delegation_wipe_sql(["a@x.example", "b@x.example"]) in d1.sql


def test_wipe_delegations_dry_run_only_counts(monkeypatch, capsys):
    d1 = _RecordingD1(rows=[{"n": 3}])
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    assert rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"], dry_run=True) is True
    assert all(s.lstrip().upper().startswith("SELECT") for s in d1.sql)
    assert "3" in capsys.readouterr().out


def test_purge_deactivated_user_deletes_only_the_deactivated_row(monkeypatch):
    d1 = _RecordingD1(rows=[{"n": 1}])
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    assert rse.purge_deactivated_user(rse._smoke_lib.DEV_DB_ID, BIN.parent, "b@x.example", dry_run=False) is True
    assert d1.sql[-1] == rse.purge_deactivated_user_sql("b@x.example")


def test_wipe_delegations_tolerates_an_unmigrated_d1(monkeypatch, capsys):
    # Before migration 0048 there is no delegations table, so there is
    # nothing to wipe: the reset must carry on, not crash mid-teardown.
    class _NoTable(_RecordingD1):
        def query(self, sql):
            raise RuntimeError("wrangler d1 execute failed: no such table: delegations: SQLITE_ERROR")

    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: _NoTable())
    assert rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"], dry_run=False) is True
    assert "no delegations table" in capsys.readouterr().out


def _footprint_args(dry_run=False, purge=()):
    return rse.build_parser().parse_args(
        (["--dry-run"] if dry_run else []) + [x for e in purge for x in ("--purge-deactivated-user", e)])


def test_d1_footprint_wipes_delegations_before_the_task_sweep(monkeypatch):
    # While a cast member is still a delegate, the header-less /v1/tasks sweep
    # answers 400 owner_required: the delegation wipe must run first.
    calls: list[str] = []
    monkeypatch.setattr(rse, "wipe_delegations", lambda *a, **k: calls.append("delegations") or True)
    monkeypatch.setattr(rse, "purge_deactivated_user", lambda *a, **k: calls.append("purge") or True)
    monkeypatch.setattr(rse, "wipe_harness_d1", lambda *a, **k: calls.append("tasks"))
    monkeypatch.setattr(rse, "wipe_harness_polls", lambda *a, **k: calls.append("polls"))
    rse.wipe_d1_footprint(object(), rse._smoke_lib.DEV_DB_ID, BIN.parent, _footprint_args(purge=["b@x.example"]))
    assert calls == ["delegations", "purge", "tasks", "polls"]


def test_owner_required_from_the_task_sweep_cannot_skip_the_delegation_wipe(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(rse, "wipe_delegations", lambda *a, **k: calls.append("delegations") or True)

    def sweep(*a, **k):
        req = httpx.Request("GET", "https://x/v1/tasks")
        raise httpx.HTTPStatusError("400", request=req,
                                    response=httpx.Response(400, json={"error": "owner_required"}, request=req))

    monkeypatch.setattr(rse, "wipe_harness_d1", sweep)
    with pytest.raises(httpx.HTTPStatusError):
        rse.wipe_d1_footprint(object(), rse._smoke_lib.DEV_DB_ID, BIN.parent, _footprint_args())
    assert calls == ["delegations"]


def test_purge_deactivated_user_flag_parses():
    args = rse.build_parser().parse_args(["--purge-deactivated-user", "b@x.example"])
    assert args.purge_deactivated_user == ["b@x.example"]


# ---------------------------------------------------------------------------
# RS1 (internal design notes): every wipe and the
# seed re-read what they changed and fail the run (ResidueError, exit 1) on
# residue, instead of printing a count of what they *asked* to delete.
# ---------------------------------------------------------------------------

def test_engine_and_config_smoke_rows_are_harness_rows():
    # bin/engine-smoke.py ("[enginesmoke] …", external_id "enginesmoke-…") and
    # bin/config-smoke.py ("[cfgsmoke] …", external_id "cfgsmoke-…").
    assert rse.is_harness_row({"title": "[enginesmoke] task 0"}, rse.HARNESS_TITLE_PREFIXES) is True
    assert rse.is_harness_row({"title": "[cfgsmoke] deep"}, rse.HARNESS_TITLE_PREFIXES) is True
    assert rse.is_harness_task({"title": "x", "source": {"external_id": "enginesmoke-r1-0"}}) is True
    assert rse.is_harness_task({"title": "x", "source": {"external_id": "cfgsmoke-r1"}}) is True


def test_await_empty_passes_once_the_relist_is_empty():
    lists = iter([["e1"], []])
    slept: list[float] = []
    rse.await_empty("x", lambda: next(lists), attempts=3, sleep=slept.append)
    assert slept == [rse.RELIST_DELAY_S]


def test_await_empty_raises_naming_the_residue_after_every_attempt():
    slept: list[float] = []
    with pytest.raises(rse.ResidueError) as ei:
        rse.await_empty("calendar wipe", lambda: ["e1", "e2"], attempts=3, sleep=slept.append)
    assert len(slept) == 2
    assert "calendar wipe" in str(ei.value) and "e1" in str(ei.value) and "2 left" in str(ei.value)


def _stateful_client(tasks, templates, delete_works=True):
    tasks, templates = list(tasks), list(templates)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "GET" and path == "/v1/tasks":
            return httpx.Response(200, json={"tasks": tasks})
        if request.method == "GET" and path == "/v1/templates":
            return httpx.Response(200, json={"templates": templates})
        if request.method == "DELETE":
            if delete_works:
                rid = path.rsplit("/", 1)[1]
                tasks[:] = [t for t in tasks if t["id"] != rid]
                templates[:] = [t for t in templates if t["id"] != rid]
            return httpx.Response(200, json={})
        raise AssertionError(f"unexpected request: {request.method} {path}")

    sched = rse.SchedulerClient(rse.Identity(
        scheduler_url="https://scheduler-dev.example",
        bearer="b", refresh_token="r", expected_email="x@y",
    ))
    sched._client = httpx.Client(transport=httpx.MockTransport(handler))
    return sched


def test_wipe_harness_d1_verifies_no_harness_row_is_left(capsys):
    sched = _stateful_client(TASKS, TEMPLATES)
    rse.wipe_harness_d1(sched, dry_run=False, sleep=lambda s: None)
    assert "wiped harness D1: 5 task(s) + 2 template(s)" in capsys.readouterr().out


def test_wipe_harness_d1_fails_when_a_deleted_row_is_still_listed():
    # A DELETE that answers 200 but leaves the row is exactly the silent
    # failure the old count-of-requests print hid.
    sched = _stateful_client(TASKS, TEMPLATES, delete_works=False)
    with pytest.raises(rse.ResidueError) as ei:
        rse.wipe_harness_d1(sched, dry_run=False, sleep=lambda s: None)
    assert "t-regsmoke" in str(ei.value) and "tpl-musmoke" in str(ei.value)


class _PollD1:
    """Fake D1 for the poll wipe: the residue query answers `residue`."""

    def __init__(self, residue: int):
        self.sql: list[str] = []
        self.residue = residue

    def query(self, sql: str) -> list[dict]:
        self.sql.append(sql)
        if sql.startswith("SELECT id FROM polls"):
            return [{"id": "p1"}, {"id": "p2"}]
        return [{"n": self.residue}]

    def execute(self, sql: str) -> None:
        self.sql.append(sql)


def test_poll_residue_sql_counts_polls_invitees_and_bookings():
    sql = rse.poll_residue_sql(["p1", "o'p"])
    assert sql.startswith("SELECT ")
    assert "FROM polls WHERE title LIKE '[pollsmoke]%'" in sql
    assert "FROM poll_invitees WHERE poll_id IN ('p1', 'o''p')" in sql
    assert "FROM bookings WHERE poll_id IN ('p1', 'o''p')" in sql
    assert sql.rstrip().endswith("AS n")


def test_wipe_harness_polls_recounts_after_deleting(monkeypatch, capsys):
    d1 = _PollD1(residue=0)
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    rse.wipe_harness_polls(rse._smoke_lib.DEV_DB_ID, BIN.parent, dry_run=False, sleep=lambda s: None)
    assert d1.sql[-1] == rse.poll_residue_sql(["p1", "p2"])
    assert "wiped harness polls: 2 poll(s)" in capsys.readouterr().out


def test_wipe_harness_polls_fails_on_residue(monkeypatch):
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: _PollD1(residue=3))
    with pytest.raises(rse.ResidueError):
        rse.wipe_harness_polls(rse._smoke_lib.DEV_DB_ID, BIN.parent, dry_run=False, sleep=lambda s: None)


class _CountingD1(_RecordingD1):
    """COUNT queries answer `before` first, then `after` on every re-count."""

    def __init__(self, before: int, after: int):
        super().__init__()
        self.counts = [before]
        self.after = after

    def query(self, sql: str) -> list[dict]:
        self.sql.append(sql)
        n = self.counts.pop(0) if self.counts else self.after
        return [{"n": n}]


def test_wipe_delegations_recounts_zero_after_the_delete(monkeypatch):
    d1 = _CountingD1(before=2, after=0)
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    assert rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"],
                                dry_run=False, sleep=lambda s: None) is True
    assert d1.sql[-1].startswith("SELECT COUNT(*) AS n FROM delegations")


def test_wipe_delegations_fails_when_a_pair_survives(monkeypatch):
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: _CountingD1(before=2, after=1))
    with pytest.raises(rse.ResidueError):
        rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"],
                             dry_run=False, sleep=lambda s: None)


class _FakeCal:
    """In-memory calendar: list_events filters by start instant overlap with
    [time_min, time_max); delete may be made a no-op; create may shift."""

    def __init__(self, events=(), delete_works=True, drop_creates=0, shift_hours=0):
        self.events = {e["id"]: e for e in events}
        self.delete_works = delete_works
        self.drop_creates = drop_creates
        self.shift_hours = shift_hours
        self._n = 0

    @staticmethod
    def _t(s: str):
        from datetime import datetime
        return datetime.fromisoformat(s)

    def list_events(self, time_min, time_max):
        lo, hi = self._t(time_min), self._t(time_max)
        return [e for e in self.events.values()
                if lo <= self._t(e["start"]["dateTime"]) < hi]

    def delete_event(self, event_id, send_updates=None):
        if self.delete_works:
            self.events.pop(event_id, None)

    def create_event(self, summary, start_iso, end_iso, **kw):
        from datetime import timedelta
        self._n += 1
        eid = f"ev{self._n}"
        if self.drop_creates:
            self.drop_creates -= 1
            return eid
        start = (self._t(start_iso) + timedelta(hours=self.shift_hours)).isoformat()
        self.events[eid] = {"id": eid, "summary": summary, "start": {"dateTime": start}}
        return eid


def _ev(eid, start):
    return {"id": eid, "summary": "x", "start": {"dateTime": start}}


def test_wipe_window_deletes_and_verifies_the_window_is_empty():
    cal = _FakeCal([_ev("a", "2026-09-08T09:00:00+10:00"), _ev("b", "2026-09-09T09:00:00+10:00")])
    n = rse.wipe_window(cal, "2026-09-07T00:00:00Z", "2026-09-14T00:00:00Z", "calendar wipe",
                        sleep=lambda s: None)
    assert n == 2 and cal.events == {}


def test_wipe_window_fails_when_an_event_survives():
    cal = _FakeCal([_ev("a", "2026-09-08T09:00:00+10:00")], delete_works=False)
    with pytest.raises(rse.ResidueError) as ei:
        rse.wipe_window(cal, "2026-09-07T00:00:00Z", "2026-09-14T00:00:00Z", "L6 current week",
                        sleep=lambda s: None)
    assert "L6 current week" in str(ei.value) and "a" in str(ei.value)


def test_clear_calendar_verifies_the_all_time_window():
    cal = _FakeCal([_ev("old", "2001-01-01T09:00:00+10:00")], delete_works=False)
    with pytest.raises(rse.ResidueError):
        rse.clear_calendar(cal, sleep=lambda s: None)


def test_pattern_seeds_80_events_over_5_weeks():
    assert len(rse.PATTERN) == 16
    assert rse.SEED_WEEKS * len(rse.PATTERN) == 80


def test_seed_week_mismatch_accepts_the_exact_pattern():
    from datetime import date
    cal = _FakeCal()
    mon = date(2026, 9, 7)
    for wd, s, e, summ in rse.PATTERN:
        cal.create_event(summ, f"2026-09-{7 + wd:02d}T{s}:00+10:00", f"2026-09-{7 + wd:02d}T{e}:00+10:00")
    assert rse.seed_week_mismatch(mon, list(cal.events.values())) is None


def test_seed_week_mismatch_reports_count_and_first_last():
    from datetime import date
    mon = date(2026, 9, 7)
    good = [_ev(f"e{i}", f"2026-09-{7 + wd:02d}T{s}:00+10:00") for i, (wd, s, _e, _m) in enumerate(rse.PATTERN)]
    assert "count" in rse.seed_week_mismatch(mon, good[1:])
    # Same count, every start shifted 10 h (an offset the provider ignored).
    from datetime import datetime, timedelta
    shifted = [_ev(e["id"], (datetime.fromisoformat(e["start"]["dateTime"]) + timedelta(hours=10)).isoformat())
               for e in good]
    assert "first" in rse.seed_week_mismatch(mon, shifted)


def test_seed_weeks_creates_and_verifies_every_week(capsys):
    from datetime import date
    cal = _FakeCal()
    assert rse.seed_weeks(cal, date(2026, 9, 7)) == 80
    out = capsys.readouterr().out
    assert "seeded week 5/5 (2026-10-05): 16 events" in out


def test_seed_weeks_fails_when_a_created_event_is_missing():
    from datetime import date
    with pytest.raises(rse.ResidueError) as ei:
        rse.seed_weeks(_FakeCal(drop_creates=1), date(2026, 9, 7), sleep=lambda s: None)
    assert "week 1" in str(ei.value)


def test_seed_weeks_fails_when_starts_land_elsewhere():
    from datetime import date
    with pytest.raises(rse.ResidueError):
        rse.seed_weeks(_FakeCal(shift_hours=10), date(2026, 9, 7), sleep=lambda s: None)


def test_main_exits_nonzero_on_residue(monkeypatch, capsys):
    for k in rse._REQUIRED_ENV:
        monkeypatch.setenv(k, "x")
    monkeypatch.setattr(rse, "EXPECTED_TEST_ACCOUNT", "a@x.example")
    monkeypatch.setattr(rse, "assert_dev_url", lambda *a: None)
    monkeypatch.setattr(rse, "assert_env_consistent", lambda *a: None)

    class _S:
        def __init__(self, *a, **k): pass
        def close(self): pass

    class _C(_FakeCal):
        def close(self): pass

    monkeypatch.setattr(rse, "SchedulerClient", _S)
    monkeypatch.setattr(rse._smoke_lib, "make_calendar_client", lambda *a: _C())
    monkeypatch.setattr(rse, "get_active_account", lambda s: "a@x.example")

    def boom(*a, **k):
        raise rse.ResidueError("harness D1: 1 left: t1")

    monkeypatch.setattr(rse, "wipe_d1_footprint", boom)
    monkeypatch.setattr(sys, "argv", ["reset-smoke-env.py"])
    assert rse.main() == 1
    err = capsys.readouterr().err
    assert "RESET FAIL" in err and "t1" in err


def test_await_empty_reports_a_row_count_as_the_count():
    with pytest.raises(rse.ResidueError) as ei:
        rse.await_empty("cast delegations", lambda: 3, attempts=1, sleep=lambda s: None)
    assert "3 row(s) left after delete" in str(ei.value)
    rse.await_empty("cast delegations", lambda: 0, attempts=1, sleep=lambda s: None)


def test_seed_week_mismatch_accepts_utc_normalised_starts():
    # Graph reads back with outlook.timezone="UTC": "…+00:00", not the sent "+10:00".
    from datetime import date, datetime, timezone
    mon = date(2026, 9, 7)
    listed = [_ev(f"e{i}", datetime.fromisoformat(f"2026-09-{7 + wd:02d}T{s}:00+10:00")
                  .astimezone(timezone.utc).isoformat())
              for i, (wd, s, _e, _m) in enumerate(rse.PATTERN)]
    assert all(e["start"]["dateTime"].endswith("+00:00") for e in listed)
    assert rse.seed_week_mismatch(mon, listed) is None


class _LaggingCal(_FakeCal):
    """The first list after a create misses the newest event (calendarView lag)."""

    def __init__(self):
        super().__init__()
        self.lag = True

    def list_events(self, time_min, time_max):
        out = super().list_events(time_min, time_max)
        if self.lag and out:
            self.lag = False
            return out[:-1]
        return out


def test_seed_weeks_retries_a_lagging_re_read():
    from datetime import date
    slept: list[float] = []
    assert rse.seed_weeks(_LaggingCal(), date(2026, 9, 7), sleep=slept.append) == 80
    assert slept == [rse.RELIST_DELAY_S]


# A D1 count must be exactly one row with an int `n`: an empty answer is not
# "0 left", it is no answer at all.
def test_d1_count_reads_one_int_row():
    assert rse._count([{"n": 0}], "SELECT 1") == 0
    assert rse._count([{"n": 3}], "SELECT 1") == 3


@pytest.mark.parametrize("rows", [[], [{"n": 0}, {"n": 0}], [{"n": "0"}], [{"n": None}], [{}], [{"n": True}]])
def test_d1_count_refuses_anything_but_one_int_row(rows):
    with pytest.raises(RuntimeError) as ei:
        rse._count(rows, "SELECT COUNT(*) AS n FROM polls")
    assert "SELECT COUNT(*) AS n FROM polls" in str(ei.value)


def test_wipe_delegations_empty_recount_is_not_clean(monkeypatch):
    class _EmptyAfter(_CountingD1):
        def query(self, sql):
            self.sql.append(sql)
            return [{"n": self.counts.pop(0)}] if self.counts else []

    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: _EmptyAfter(before=1, after=0))
    with pytest.raises(RuntimeError) as ei:
        rse.wipe_delegations(rse._smoke_lib.DEV_DB_ID, BIN.parent, ["a@x.example"],
                             dry_run=False, sleep=lambda s: None)
    assert not isinstance(ei.value, rse.ResidueError)
    assert "FROM delegations" in str(ei.value)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
