#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Guard for bin/multiuser-smoke.py's env guards (2026-09-02): the harness
binds the SHARED _smoke_lib primitives — assert_dev_url (it had NO url guard
before: only the db was checked), assert_dev_db (prod denied),
assert_env_consistent, and the env-aware DevD1 via d1_for_db_id — instead of
its own dev-only copies with `wrangler d1 execute scheduler-dev --env dev`
hardcoded.

Run: uv run bin/test_multiuser_smoke_guard.py
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


mu = _load("multiuser_smoke_guard_test", "multiuser-smoke.py")
smoke_lib = mu._smoke_lib


def test_binds_the_shared_guards():
    assert smoke_lib.__file__ == str((BIN / "_smoke_lib.py").resolve())
    assert mu.assert_dev_url is smoke_lib.assert_dev_url
    assert mu.assert_dev_db is smoke_lib.assert_dev_db
    assert mu.assert_env_consistent is smoke_lib.assert_env_consistent
    assert mu.DevD1 is smoke_lib.DevD1
    assert mu.d1_for_db_id is smoke_lib.d1_for_db_id


def _set_env(monkeypatch, url: str, db_id: str) -> None:
    for k in ("SCHEDULER_URL", "A_BEARER", "A_REFRESH", "A_EXPECTED_EMAIL",
              "B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL", "D1_DATABASE_ID", "SMOKE_WRANGLER_ENV"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SCHEDULER_URL", url)
    for k in ("A_BEARER", "A_REFRESH", "B_BEARER", "B_REFRESH"):
        monkeypatch.setenv(k, "x")
    monkeypatch.setenv("A_EXPECTED_EMAIL", "a@x.example")
    monkeypatch.setenv("B_EXPECTED_EMAIL", "b@x.example")
    monkeypatch.setenv("D1_DATABASE_ID", db_id)


def test_env_refuses_the_prod_url(monkeypatch):
    _set_env(monkeypatch, "https://scheduler.example.com", smoke_lib.DEV_DB_ID)
    with pytest.raises(SystemExit):
        mu.MultiEnv.from_environ()


def test_env_refuses_the_prod_db(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.PROD_DB_ID)
    with pytest.raises(SystemExit):
        mu.MultiEnv.from_environ()




def test_env_on_dev_routes_d1_to_the_dev_binding(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    assert mu.MultiEnv.from_environ().d1().env_name == "dev"


def test_self_test_still_passes():
    assert mu.self_test() == 0


# --- --provider (WP3): whoami guard, argparse flag, calendar-client wiring --

def test_check_whoami_matching_email_and_provider_is_no_error_no_warning():
    body = {"email": "a@x.example", "provider": "microsoft"}
    assert mu.check_whoami(body, "a@x.example", "microsoft", "A") == (None, None)


def test_check_whoami_wrong_email_names_both():
    body = {"email": "wrong@x.example", "provider": "google"}
    err, warning = mu.check_whoami(body, "a@x.example", "google", "A")
    assert warning is None
    assert err is not None
    assert "wrong@x.example" in err and "a@x.example" in err


def test_check_whoami_provider_mismatch_names_both():
    body = {"email": "a@x.example", "provider": "google"}
    err, warning = mu.check_whoami(body, "a@x.example", "microsoft", "A")
    assert warning is None
    assert err is not None
    assert "google" in err and "microsoft" in err


def test_check_whoami_body_without_provider_is_a_warning_not_an_error():
    # Old worker, pre WP0 (no `provider` field on whoami yet) — can't tell,
    # so surface it as a non-fatal warning instead of blocking the run.
    body = {"email": "a@x.example"}
    err, warning = mu.check_whoami(body, "a@x.example", "microsoft", "A")
    assert err is None
    assert warning is not None and "provider" in warning


def test_check_whoami_case_only_email_difference_is_a_specific_failure():
    # expected_email is used VERBATIM as a D1 subject key elsewhere in this
    # harness — M4's business-hours/home_tz rows, M7's precondition counts,
    # offboard payload, audit-actor compare and reactivation UPDATE, M8's
    # calendar_sync query — and SQLite `=` on TEXT is case-sensitive. A
    # case-only difference between whoami's email and expected_email (e.g. a
    # mixed-case Entra UPN) must therefore FAIL preflight with a message
    # naming the exact env var to fix, not silently pass as before: passing
    # it here would let M7 fail deep inside with "B has no tasks to purge",
    # or worse, leave B deactivated when the reactivation UPDATE in the
    # finally block matches zero rows.
    # The message must name BOTH ways that casing is actually sourced under
    # the runner: config.toml's [google]/[microsoft].<l> (which the runner
    # projects onto <L>_EXPECTED_EMAIL, so telling the operator to edit the
    # env var directly would be overwritten on the next run) and the env var
    # itself, for anyone running the harness directly without the runner.
    body = {"email": "A@X.EXAMPLE", "provider": "google"}
    err, warning = mu.check_whoami(body, "a@x.example", "google", "B")
    assert warning is None
    assert err is not None
    assert "A@X.EXAMPLE" in err
    assert "config.toml" in err
    assert "[google]" in err or "[microsoft]" in err
    assert "B_EXPECTED_EMAIL" in err


def test_check_whoami_exact_case_match_is_fine():
    body = {"email": "a@x.example", "provider": "google"}
    assert mu.check_whoami(body, "a@x.example", "google", "A") == (None, None)


def test_parse_args_provider_defaults_to_google(monkeypatch):
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    args = mu.parse_args(["--levels", "1"])
    assert args.provider == "google"


def test_parse_args_provider_honours_smoke_provider_env(monkeypatch):
    monkeypatch.setenv("SMOKE_PROVIDER", "microsoft")
    args = mu.parse_args([])
    assert args.provider == "microsoft"


def test_parse_args_provider_falls_back_to_google_when_smoke_provider_is_empty(monkeypatch):
    # An exported-but-empty SMOKE_PROVIDER (e.g. `export SMOKE_PROVIDER=`)
    # must not bypass argparse's choices= validation by handing it "" as the
    # default straight from os.environ.get.
    monkeypatch.setenv("SMOKE_PROVIDER", "")
    args = mu.parse_args([])
    assert args.provider == "google"


def test_parse_args_provider_rejects_unknown_value(monkeypatch, capsys):
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    with pytest.raises(SystemExit):
        mu.parse_args(["--provider", "yahoo"])


def test_parse_args_provider_flag_overrides_env(monkeypatch):
    monkeypatch.setenv("SMOKE_PROVIDER", "google")
    args = mu.parse_args(["--provider", "microsoft"])
    assert args.provider == "microsoft"


def test_calendar_client_module_binding_removed():
    # The Google-only `CalendarClient = _smoke_lib.CalendarClient` module
    # binding is gone; run_live now goes through _smoke_lib.make_calendar_
    # client(sched, provider) so it can hand back either client.
    assert not hasattr(mu, "CalendarClient")


def test_run_live_builds_calendar_clients_via_make_calendar_client(monkeypatch, capsys):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    monkeypatch.setattr(mu, "preflight", lambda *a, **k: None)
    calls: list[str] = []
    real = smoke_lib.make_calendar_client

    def spy(sched, provider):
        calls.append(provider)
        return real(sched, provider)

    monkeypatch.setattr(smoke_lib, "make_calendar_client", spy)
    args = mu.parse_args(["--levels", "1", "--dry-run", "--provider", "microsoft"])
    rc = mu.run_live(args)
    assert rc == 0
    assert calls == ["microsoft", "microsoft"]


def test_dry_run_prints_the_provider(monkeypatch, capsys):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    monkeypatch.setattr(mu, "preflight", lambda *a, **k: None)
    args = mu.parse_args(["--levels", "1", "--dry-run", "--provider", "microsoft"])
    rc = mu.run_live(args)
    assert rc == 0
    err = capsys.readouterr().err
    assert "microsoft" in err


class _FakeResp:
    def __init__(self, body: dict):
        self._body = body

    def raise_for_status(self):
        return None

    def json(self):
        return self._body


class _FakeSched:
    def __init__(self, body: dict):
        self._body = body

    def request(self, method, path):
        return _FakeResp(self._body)


def test_preflight_raises_on_provider_mismatch(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    menv = mu.MultiEnv.from_environ()

    # A matches; only B is on the wrong provider — a preflight that checked
    # just one identity (e.g. only A, or always the last-seen response)
    # would incorrectly pass this.
    sched_a = _FakeSched({"email": menv.a.expected_email, "provider": "microsoft"})
    sched_b = _FakeSched({"email": menv.b.expected_email, "provider": "google"})
    with pytest.raises(SystemExit) as exc_info:
        mu.preflight(menv, sched_a, sched_b, "microsoft")
    assert "identity B" in str(exc_info.value)


def test_preflight_passes_when_both_identities_match(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    menv = mu.MultiEnv.from_environ()
    sched_a = _FakeSched({"email": menv.a.expected_email, "provider": "microsoft"})
    sched_b = _FakeSched({"email": menv.b.expected_email, "provider": "microsoft"})
    mu.preflight(menv, sched_a, sched_b, "microsoft")  # must not raise


def test_preflight_prints_one_warning_line_per_identity_when_provider_is_absent(
    monkeypatch, capsys
):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    menv = mu.MultiEnv.from_environ()
    sched_a = _FakeSched({"email": menv.a.expected_email})
    sched_b = _FakeSched({"email": menv.b.expected_email})
    mu.preflight(menv, sched_a, sched_b, "google")
    err = capsys.readouterr().err
    assert err.count("provider field") == 2
    assert "identity A" in err and "identity B" in err


# -- M8 renewal verdict: provider-aware (Google rotates, Graph renews in place) --

from datetime import datetime, timedelta, timezone as _tz

_THU = datetime(2026, 9, 17, 7, 0, tzinfo=_tz.utc)   # a weekday
_SUN = datetime(2026, 9, 20, 7, 0, tzinfo=_tz.utc)   # UTC Sunday (forced rotate)
_FUTURE = _THU + timedelta(days=2)


def test_multienv_carries_the_provider_defaulting_to_google(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    assert mu.MultiEnv.from_environ().provider == "google"
    assert mu.MultiEnv.from_environ(provider="microsoft").provider == "microsoft"


def test_run_live_threads_the_cli_provider_into_multienv(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    seen: list[str] = []

    def spy(menv, sa, sb, provider):
        seen.append(menv.provider)

    monkeypatch.setattr(mu, "preflight", spy)
    args = mu.parse_args(["--levels", "1", "--dry-run", "--provider", "microsoft"])
    assert mu.run_live(args) == 0
    assert seen == ["microsoft"]


def test_m8_renewal_verdict_google_requires_rotation():
    assert mu.m8_renewal_verdict("google", "old", "new", _FUTURE, now=_THU) is None
    msg = mu.m8_renewal_verdict("google", "old", "old", _FUTURE, now=_THU)
    assert msg and "not rotated" in msg


def test_m8_renewal_verdict_microsoft_weekday_renews_in_place():
    assert mu.m8_renewal_verdict("microsoft", "old", "old", _FUTURE, now=_THU) is None
    msg = mu.m8_renewal_verdict("microsoft", "old", "new", _FUTURE, now=_THU)
    assert msg and "in place" in msg and "rotated" in msg


def test_m8_renewal_verdict_microsoft_utc_sunday_forces_rotation():
    assert mu.m8_renewal_verdict("microsoft", "old", "new", _SUN + timedelta(days=2), now=_SUN) is None
    msg = mu.m8_renewal_verdict("microsoft", "old", "old", _SUN + timedelta(days=2), now=_SUN)
    assert msg and "Sunday" in msg and "not rotated" in msg


def test_m8_renewal_verdict_rejects_a_stale_expiry_for_either_provider():
    stale = _THU - timedelta(minutes=5)
    for provider, new in (("google", "new"), ("microsoft", "old")):
        msg = mu.m8_renewal_verdict(provider, "old", new, stale, now=_THU)
        assert msg and "expired" in msg, (provider, msg)


class _M8D1:
    """calendar_sync rows for B: channel id fixed (in-place renew), expiry refreshed."""

    def __init__(self, channel_after: str):
        self.channel_after = channel_after
        self.executed: list[str] = []
        self._queries = 0

    def query(self, sql):
        self._queries += 1
        cid = "chan-old" if self._queries == 1 else self.channel_after
        return [{"channel_id": cid,
                 "channel_expires_at": (datetime.now(tz=_tz.utc) + timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")}]

    def execute(self, sql):
        self.executed.append(sql)


class _M8Resp:
    status_code = 200
    text = ""

    def raise_for_status(self):
        pass

    def json(self):
        # One fake answers both the subscribe (U8 reads `subscribed`) and the sweep.
        return {"ok": True, "renewed": 1, "subscribed": True}


class _M8Sched:
    def request(self, *a, **k):
        return _M8Resp()


def _menv_with_provider(monkeypatch, provider):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    return mu.MultiEnv.from_environ(provider=provider)


def test_run_m8_accepts_an_in_place_renewal_when_the_provider_is_microsoft(monkeypatch):
    menv = _menv_with_provider(monkeypatch, "microsoft")
    if datetime.now(tz=_tz.utc).weekday() == 6:
        pytest.skip("UTC Sunday: the sweep forces a rotate, in-place is not expected")
    d1 = _M8D1(channel_after="chan-old")
    mu.run_m8(menv, d1, _M8Sched(), _M8Sched(), None, None)   # no AssertionError
    assert any("channel_expires_at" in q for q in d1.executed)


def test_run_m8_still_demands_rotation_when_the_provider_is_google(monkeypatch):
    menv = _menv_with_provider(monkeypatch, "google")
    d1 = _M8D1(channel_after="chan-old")
    with pytest.raises(AssertionError, match="not rotated"):
        mu.run_m8(menv, d1, _M8Sched(), _M8Sched(), None, None)


class _RejectingSched:
    def request(self, method, path):
        raise smoke_lib.RefreshRejected(expected_email="b@x.example", status=400, error="invalid_grant")


def test_preflight_turns_a_refresh_rejection_into_a_clean_exit_naming_the_label(monkeypatch):
    _set_env(monkeypatch, "https://scheduler-dev.example.com", smoke_lib.DEV_DB_ID)
    menv = mu.MultiEnv.from_environ()
    sched_a = _FakeSched({"email": menv.a.expected_email, "provider": "microsoft"})
    with pytest.raises(SystemExit) as ei:
        mu.preflight(menv, sched_a, _RejectingSched(), "microsoft")
    msg = str(ei.value)
    assert msg.startswith("identity B (b@x.example): refresh token rejected")
    assert "mu-smoke-login.py B --provider microsoft" in msg


# O9.1: offboard must also purge pending_actions (migration 0042), the
# agent-confirm deferrals; M7 seeds one for B and asserts it's gone.
class _RecordingD1:
    def __init__(self):
        self.executed: list[str] = []

    def execute(self, sql: str):
        self.executed.append(sql)


def test_m7_purge_tables_include_pending_actions():
    assert "pending_actions" in mu.M7_PURGED_TABLES
    assert "pending_actions" in mu.M7_SEEDED_TABLES
    # Everything M7 seeds it must also assert purged.
    assert set(mu.M7_SEEDED_TABLES) <= set(mu.M7_PURGED_TABLES)


def test_m7_purge_tables_include_delegations():
    # Delegated access (migration 0048): offboard deletes the leaver's
    # delegations rows, as principal (owner_subject) and as delegate.
    assert "delegations" in mu.M7_PURGED_TABLES


def test_seed_pending_action_inserts_an_unexpired_row_owned_by_the_subject():
    d1 = _RecordingD1()
    mu._seed_pending_action(d1, "b@x.example")
    assert len(d1.executed) == 1
    sql = d1.executed[0]
    assert sql.startswith("INSERT INTO pending_actions")
    assert "'b@x.example'" in sql
    assert "'2099-" in sql   # never expired, so only offboard can remove it



# =============================================================================
# Assertion-tightness audit (2026-11-07, U1-U9): pure predicates the levels use
# =============================================================================

# -- U8: every subscribe call reads the body; `subscribed` must be True -------

def test_check_subscribe_body_accepts_subscribed_true():
    assert mu.check_subscribe_body({"ok": True, "subscribed": True}, "B") is None


@pytest.mark.parametrize("body", [
    {"ok": True, "subscribed": False},      # unusable grant: 200 but no channel
    {"ok": True},                           # field missing
    {"ok": True, "subscribed": "true"},     # wrong type
])
def test_check_subscribe_body_rejects_anything_but_subscribed_true(body):
    msg = mu.check_subscribe_body(body, "B")
    assert msg and "B" in msg and "subscribed" in msg


class _Resp:
    def __init__(self, status: int = 200, body=None, text: str = ""):
        self.status_code = status
        self._body = {} if body is None else body
        self.text = text

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def json(self):
        return self._body


class _RouteSched:
    """Records (method, path, json) and answers via `handler`."""

    def __init__(self, handler):
        self.handler = handler
        self.calls: list[tuple[str, str, object]] = []

    def request(self, method, path, **kw):
        self.calls.append((method, path, kw.get("json")))
        return self.handler(method, path, kw)


def test_subscribe_fails_the_level_on_subscribed_false():
    s = _RouteSched(lambda m, p, kw: _Resp(200, {"ok": True, "subscribed": False}))
    with pytest.raises(AssertionError, match="subscribed"):
        mu._subscribe(s, "B")
    assert s.calls == [("POST", "/v1/webhook/subscribe", None)]


def test_m8_fails_when_subscribe_reports_no_channel(monkeypatch):
    menv = _menv_with_provider(monkeypatch, "google")
    s = _RouteSched(lambda m, p, kw: _Resp(200, {"ok": True, "subscribed": False}))
    with pytest.raises(AssertionError, match="subscribed"):
        mu.run_m8(menv, _M8D1(channel_after="chan-new"), s, s, None, None)


# -- U7: _count requires exactly one row carrying n --------------------------

class _CountD1:
    def __init__(self, rows):
        self.rows = rows
        self.sql: list[str] = []

    def query(self, sql):
        self.sql.append(sql)
        return self.rows


def test_count_reads_n():
    assert mu._count(_CountD1([{"n": 3}]), "tasks", "b@x.example") == 3


@pytest.mark.parametrize("rows", [[], [{"n": 1}, {"n": 2}], [{"count": 1}], [{"n": None}]])
def test_count_raises_unless_exactly_one_row_with_n(rows):
    with pytest.raises(AssertionError):
        mu._count(_CountD1(rows), "tasks", "b@x.example")


@pytest.mark.parametrize("table,column", [
    ("tasks", "owner_subject"), ("projects", "owner_subject"),
    ("proposed_plans", "subject"), ("solver_calls", "owner"),
    ("oauth_tokens", "subject"), ("identity_tokens", "account_email"),
])
def test_count_uses_the_subject_column_per_table(table, column):
    d1 = _CountD1([{"n": 0}])
    mu._count(d1, table, "b@x.example")
    assert f"FROM {table} WHERE {column} = 'b@x.example'" in d1.sql[0]


# -- U2: M7 seeds every purged table; a 0 precondition fails -----------------

def test_m7_purged_tables_cover_the_audit_additions():
    for t in ("projects", "proposed_plans", "solver_calls", "oauth_tokens",
              "identity_tokens", "task_templates", "calendar_sync"):
        assert t in mu.M7_PURGED_TABLES, t
    # Every purged table except delegations (no pair without real sharing)
    # has a precondition, so no purge check compares 0 to 0.
    assert set(mu.M7_PURGED_TABLES) - set(mu.M7_SEEDED_TABLES) == {"delegations"}


def test_every_m7_table_has_a_subject_column():
    for t in mu.M7_PURGED_TABLES:
        assert t in mu.SUBJECT_COLUMN, t


def test_m7_preconditions_fail_on_an_unseeded_table():
    counts = {t: 2 for t in mu.M7_SEEDED_TABLES}
    counts["solver_calls"] = 0
    fails = mu.m7_precondition_failures(counts)
    assert len(fails) == 1 and "solver_calls" in fails[0]
    assert mu.m7_precondition_failures({t: 2 for t in mu.M7_SEEDED_TABLES}) == []


def test_m7_preconditions_need_two_tasks():
    counts = {t: 1 for t in mu.M7_SEEDED_TABLES}
    assert any("tasks" in f for f in mu.m7_precondition_failures(counts))


_NOW = datetime(2026, 11, 7, 1, 0, tzinfo=_tz.utc)


def test_m7_channel_live_needs_a_channel_with_a_future_expiry():
    live = [{"channel_id": "c1", "channel_expires_at": "2026-11-10T00:00:00.000Z"}]
    assert mu.m7_channel_verdict(live, _NOW) is None
    assert "no calendar_sync" in mu.m7_channel_verdict([], _NOW)
    assert "channel_id" in mu.m7_channel_verdict(
        [{"channel_id": None, "channel_expires_at": "2026-11-10T00:00:00.000Z"}], _NOW)
    assert "expired" in mu.m7_channel_verdict(
        [{"channel_id": "c1", "channel_expires_at": "2026-11-06T00:00:00.000Z"}], _NOW)
    assert "expired" in mu.m7_channel_verdict([{"channel_id": "c1", "channel_expires_at": None}], _NOW)


# -- U6: bounded re-read until zero ------------------------------------------

def _reader(values):
    it = iter(values)
    return lambda: next(it)


def test_wait_until_zero_stops_at_the_first_zero():
    slept: list[float] = []
    assert mu.wait_until_zero(_reader([1, 1, 0]), attempts=5, sleep=2.0, sleeper=slept.append) == 0
    assert slept == [2.0, 2.0]


def test_wait_until_zero_returns_the_last_count_when_it_never_drains():
    slept: list[float] = []
    assert mu.wait_until_zero(_reader([1, 1, 1, 1, 1]), attempts=5, sleep=2.0, sleeper=slept.append) == 1
    assert len(slept) == 4   # no sleep after the last read


# -- U3/U9: exact rejection status and error ---------------------------------

def test_expect_dead_bearer():
    assert mu.expect_dead_bearer(401, {"error": "invalid_token"}) is None
    assert mu.expect_dead_bearer(200, {"email": "b@x"})
    assert mu.expect_dead_bearer(401, {"error": "revoked_token"})
    assert mu.expect_dead_bearer(403, {"error": "invalid_token"})


def test_expect_rejection_names_status_and_error():
    assert mu.expect_rejection(400, {"error": "invalid_grant"}, 400, "invalid_grant") is None
    msg = mu.expect_rejection(200, {"access_token": "x"}, 400, "invalid_grant")
    assert "200" in msg and "invalid_grant" in msg
    assert "x" not in msg.replace("expected", "").replace("invalid", "")  # never echoes a token


def test_m5_rejections_are_exact_401s():
    # M5 used to accept 403; the worker answers 401 with these two codes.
    assert mu.expect_rejection(401, {"error": "missing_bearer"}, 401, "missing_bearer") is None
    assert mu.expect_rejection(403, {"error": "missing_bearer"}, 401, "missing_bearer")
    assert mu.expect_rejection(401, {"error": "invalid_token"}, 401, "missing_bearer")


# -- U4: exactly one offboard audit row since t0 ------------------------------

def test_offboard_audit_rows_filters_on_action_source_actor_and_t0():
    t0 = "2026-11-07T01:00:00.000Z"
    rows = [
        {"subject": "b@x", "actor": "a@x", "action": "offboard", "source": "admin", "created_at": "2026-11-07T01:00:05.000Z"},
        {"subject": "b@x", "actor": "a@x", "action": "offboard", "source": "admin", "created_at": "2026-11-06T01:00:05.000Z"},  # prior run
        {"subject": "b@x", "actor": "z@x", "action": "offboard", "source": "admin", "created_at": "2026-11-07T01:00:06.000Z"},
        {"subject": "b@x", "actor": "a@x", "action": "acted_for", "source": "admin", "created_at": "2026-11-07T01:00:06.000Z"},
        {"subject": "b@x", "actor": "a@x", "action": "offboard", "source": "api", "created_at": "2026-11-07T01:00:06.000Z"},
        {"subject": "c@x", "actor": "a@x", "action": "offboard", "source": "admin", "created_at": "2026-11-07T01:00:06.000Z"},
    ]
    got = mu.offboard_audit_rows(rows, "b@x", "a@x", t0)
    assert got == [rows[0]]


def test_m7_user_verdict():
    assert mu.m7_user_verdict([{"is_active": 0, "deactivated_at": "2026-11-07T01:00:00Z", "home_tz": None}]) is None
    assert "deactivated_at" in mu.m7_user_verdict([{"is_active": 0, "deactivated_at": None, "home_tz": None}])
    assert "home_tz" in mu.m7_user_verdict([{"is_active": 0, "deactivated_at": "x", "home_tz": "Australia/Sydney"}])
    assert "is_active" in mu.m7_user_verdict([{"is_active": 1, "deactivated_at": "x", "home_tz": None}])
    assert mu.m7_user_verdict([])


# -- U5: scheduler-owned events ----------------------------------------------

def test_scheduler_owned():
    assert mu.scheduler_owned({"extendedProperties": {"private": {"scheduler_chunk_id": "t#0"}}})
    assert not mu.scheduler_owned({"extendedProperties": {"private": {}}})
    assert not mu.scheduler_owned({})
    assert not mu.scheduler_owned({"extendedProperties": {"private": {"scheduler_chunk_id": 5}}})


# -- U1: M6 leak verdict -----------------------------------------------------

def test_overlaps():
    a, b = "2026-11-09T23:00:00Z", "2026-11-10T00:00:00Z"
    assert mu.overlaps("2026-11-09T23:30:00Z", "2026-11-10T00:30:00Z", a, b)
    assert mu.overlaps("2026-11-09T22:00:00+00:00", "2026-11-09T23:00:01+00:00", a, b)
    assert not mu.overlaps("2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z", a, b)   # touching
    assert not mu.overlaps("2026-11-10T00:00:00Z", "2026-11-10T01:00:00Z", a, b)


def test_m6_leak_verdict_passes_a_clean_run():
    assert mu.m6_leak_verdict("t1", "t1", a_webhook_calls=0, b_webhook_calls=1, b_conflicts=[]) is None


def test_m6_leak_verdict_catches_an_identical_replan_of_a():
    # Same content hash, but the ON CONFLICT upsert bumped created_at.
    msg = mu.m6_leak_verdict("t1", "t2", 0, 1, [])
    assert msg and "created_at" in msg


def test_m6_leak_verdict_catches_a_webhook_solve_for_a():
    msg = mu.m6_leak_verdict("t1", "t1", 1, 1, [])
    assert msg and "A" in msg and "webhook" in msg


def test_m6_leak_verdict_needs_a_webhook_solve_for_b():
    msg = mu.m6_leak_verdict("t1", "t1", 0, 0, [])
    assert msg and "B" in msg


def test_m6_leak_verdict_catches_b_chunks_on_the_conflict():
    msg = mu.m6_leak_verdict("t1", "t1", 0, 1, [{"task_id": "x", "start": "s", "end": "e"}])
    assert msg and "conflict" in msg


def test_conflicting_chunks_only_counts_the_seeded_tasks():
    sched = [
        {"task_id": "b1", "start": "2026-11-09T23:00:00Z", "end": "2026-11-10T00:00:00Z"},
        {"task_id": "other", "start": "2026-11-09T23:00:00Z", "end": "2026-11-10T00:00:00Z"},
        {"task_id": "b2", "start": "2026-11-09T10:00:00Z", "end": "2026-11-09T11:00:00Z"},
    ]
    got = mu.conflicting_chunks(sched, {"b1", "b2"}, "2026-11-09T23:00:00Z", "2026-11-10T00:00:00Z")
    assert [c["task_id"] for c in got] == ["b1"]


def test_d1_now_reads_the_d1_clock_in_iso_millis():
    d1 = _CountD1([{"now": "2026-11-07T01:02:03.456Z"}])
    assert mu._d1_now(d1) == "2026-11-07T01:02:03.456Z"
    assert "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" in d1.sql[0]


# -- U9: M3 needs all of A's tasks and drops exactly the plans it made --------

def _m3_sched(prefix: str, schedule_ids_for, hash_):
    n = {"i": 0}

    def handler(method, path, kw):
        if method == "POST" and path == "/v1/tasks":
            n["i"] += 1
            return _Resp(200, {"id": f"{prefix}{n['i']}"})
        if method == "POST" and path == "/v1/resolve":
            return _Resp(200, {"plan_hash": hash_,
                               "schedule": [{"task_id": t} for t in schedule_ids_for()]})
        if method == "GET" and path == "/v1/tasks":
            return _Resp(200, {"tasks": []})
        return _Resp(200, {})
    return _RouteSched(handler)


def test_m3_fails_when_only_one_of_as_tasks_is_scheduled():
    sa = _m3_sched("a", lambda: ["a1"], "ha")
    sb = _m3_sched("b", lambda: ["b1", "b2", "b3"], "hb")
    with pytest.raises(AssertionError, match="not scheduled"):
        mu.run_m3(None, None, sa, sb, None, None)


def test_m3_finally_deletes_the_captured_plan_hashes_without_resolving_again():
    sa = _m3_sched("a", lambda: ["a1", "a2", "a3"], "ha")
    sb = _m3_sched("b", lambda: ["b1", "b2", "b3"], "hb")
    mu.run_m3(None, None, sa, sb, None, None)
    assert ("DELETE", "/v1/plans/ha", None) in sa.calls
    assert ("DELETE", "/v1/plans/hb", None) in sb.calls
    assert sum(1 for c in sa.calls if c[1] == "/v1/resolve") == 1
    assert sum(1 for c in sb.calls if c[1] == "/v1/resolve") == 1


# -- U9: M4's default-config check is scoped to its own task -----------------

def test_m4_default_check_needs_the_default_task_itself(monkeypatch):
    menv = _menv_with_provider(monkeypatch, "google")
    ids = iter(["a-cfg", "b-cfg", "a-default"])
    # Sydney 09:00 Mon = 22:00Z Sun; New York 14:00 = 19:00Z.
    plans = iter([
        {"plan_hash": "h1", "schedule": [{"task_id": "a-cfg", "start": "2026-11-08T22:00:00Z"}]},
        {"plan_hash": "h2", "schedule": [{"task_id": "b-cfg", "start": "2026-11-09T19:00:00Z"}]},
        # The default-config resolve schedules SOMETHING, but not a-default.
        {"plan_hash": "h3", "schedule": [{"task_id": "backlog", "start": "2026-11-09T01:00:00Z"}]},
    ])

    def handler(method, path, kw):
        if method == "POST" and path == "/v1/tasks":
            return _Resp(200, {"id": next(ids)})
        if method == "POST" and path == "/v1/resolve":
            return _Resp(200, next(plans, {"plan_hash": None, "schedule": []}))
        if method == "GET" and path == "/v1/tasks":
            return _Resp(200, {"tasks": []})
        return _Resp(200, {})

    s = _RouteSched(handler)
    with pytest.raises(AssertionError, match="a-default|default"):
        mu.run_m4(menv, _RecordingD1(), s, s, None, None)


class _BusyCal:
    """Every week is busy; records the windows searched."""

    def __init__(self):
        self.mondays: list[str] = []

    def list_events(self, time_min, time_max):
        self.mondays.append(time_min)
        return [{"id": "x"}]


def test_find_blank_monday_honours_a_horizon():
    from datetime import date as _date
    cal = _BusyCal()
    with pytest.raises(RuntimeError):
        mu._find_blank_monday(cal, _date(2026, 11, 7), horizon_days=mu.M7_BLANK_WEEK_HORIZON_DAYS)
    last = _date.fromisoformat(cal.mondays[-1][:10])
    # The offboard sweep covers 366 days; the whole searched week must fit.
    assert last + timedelta(days=7) <= _date(2026, 11, 7) + timedelta(days=366)

# -- M7 seeds B's config rows through the real PATCH endpoints ----------------
# A hand-written `{}` body is a row the API can never write (PATCH stores a
# complete snapshot); the engine read its missing fields as NaN and B's
# resolve 500'd.

def _config_handler(m, p, kw):
    if (m, p) == ("GET", "/v1/weights"):
        return _Resp(200, {"weights": {"churn_per_15min_moved": 7, "priority_unit": 3}, "source": "default"})
    if (m, p) == ("GET", "/v1/contexts"):
        return _Resp(200, {"contexts": [
            {"context": "admin", "body": {"over_daily_cap_penalty_per_15min": 1}, "source": "default"},
            {"context": "deep", "body": {"over_daily_cap_penalty_per_15min": 5}, "source": "default"},
        ]})
    if (m, p) == ("PATCH", "/v1/weights"):
        return _Resp(200, {"weights": {}, "source": "custom"})
    if (m, p) == ("PATCH", "/v1/contexts/deep"):
        return _Resp(200, {"context": "deep", "body": {}, "source": "custom"})
    raise AssertionError(f"unexpected {m} {p}")


def test_seed_config_rows_patches_current_values_back_through_the_api():
    s = _RouteSched(_config_handler)
    mu._seed_config_rows(s)
    assert ("PATCH", "/v1/weights", {"churn_per_15min_moved": 7}) in s.calls
    assert ("PATCH", "/v1/contexts/deep", {"over_daily_cap_penalty_per_15min": 5}) in s.calls


def test_seed_config_rows_fails_when_a_patch_does_not_go_custom():
    def handler(m, p, kw):
        if (m, p) == ("PATCH", "/v1/contexts/deep"):
            return _Resp(200, {"context": "deep", "body": {}, "source": "default"})
        return _config_handler(m, p, kw)
    with pytest.raises(AssertionError, match="custom"):
        mu._seed_config_rows(_RouteSched(handler))


def test_m7_writes_no_hand_made_config_rows():
    src = (BIN / "multiuser-smoke.py").read_text()
    assert "INSERT OR REPLACE INTO config_weights" not in src
    assert "INSERT OR REPLACE INTO config_contexts" not in src


class _NowD1:
    def __init__(self):
        self.sql = []

    def query(self, sql):
        self.sql.append(sql)
        return [{"now": "2026-11-18T07:00:00.000Z"}]


def test_d1_now_live_still_reads_the_d1_clock():
    d1 = _NowD1()
    assert mu._d1_now(d1, environ={}) == "2026-11-18T07:00:00.000Z"
    assert d1.sql == ["SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now"]


def test_d1_now_local_is_the_virtual_clock_not_the_d1_cli():
    # Locally the worker writes timestamps on the stack's virtual clock (K1),
    # which this harness process shares; the local D1 CLI's SQLite 'now' is
    # wall time, so a `>= t0` compare against it would see no rows (M6, M7).
    from datetime import datetime, timezone
    d1 = _NowD1()
    pinned = datetime(2026, 11, 10, 9, 0, 5, 123456, tzinfo=timezone.utc)
    got = mu._d1_now(d1, environ={"SMOKE_TARGET": "local"}, now=lambda: pinned)
    assert got == "2026-11-10T09:00:05.123Z" and d1.sql == []



# --- What a green run destroys (bin/local-smoke.py's cleanup diff, card N1) ---

MODES = {
    "full": lambda p: ["--provider", p],
    "core": lambda p: ["--provider", p, "--levels", "1,2,3,4,5,6"],  # bin/local-suites.toml core
}


def _green_run_findings(c: dict, provider: str, mode: str) -> list[str]:
    """What a green multiuser run leaves behind on the local stack, recorded
    from live local runs: Core's levels 1-6 nothing; the full run's M7 admin
    offboard of B removes B's credential, calendar_sync row and Optical
    sessions, so B's bearer is dead (re-mint B), and on Microsoft B's users
    row keeps the offboard's reset done colour."""
    if mode == "core":
        return []
    b = c["b"]
    out = [f"d1:calendar_sync:removed:{b}/primary", f"d1:identity_tokens:removed:{b}",
           f"d1:oauth_tokens:removed:{b}/smoke-cli/access", f"d1:oauth_tokens:removed:{b}/smoke-cli/refresh",
           f"bearer:whoami:removed:{b}/B_BEARER"]
    if provider == "microsoft":
        out.append(f"d1:users:changed:{b}")
    return out


def _strays(c: dict) -> list[str]:
    return [f"d1:users:removed:{c['b']}", f"bearer:whoami:removed:{c['a']}/A_BEARER",
            f"d1:identity_tokens:removed:{c['a']}", f"d1:tasks:removed:{c['b']}",
            f"bearer:whoami:removed:{c['c']}/C_BEARER", f"d1:oauth_tokens:removed:{c['b']}/smoke-cli-x/access"]


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_multiuser_core_excuses_nothing(provider):
    assert ls.harness_destroys(BIN / "multiuser-smoke.py", provider, MODES["core"](provider)) == ()


@pytest.mark.parametrize("argv", [["--levels", "7"], ["--levels=8,7"], ["--levels", "1, 7"]])
def test_multiuser_m7_in_any_spelling_declares_the_offboard(argv):
    assert "bearer:whoami:removed:{B}/B_BEARER" in ls.harness_destroys(BIN / "multiuser-smoke.py", "google", argv)


def test_multiuser_destroys_default_levels_is_the_parsers_default():
    """local_smoke_destroys must stay self-contained (local-smoke evaluates it
    alone, builtins only), so it carries its own copy of --levels' default:
    this pins the copy to parse_args's."""
    import ast
    fn = next(n for n in ast.parse((BIN / "multiuser-smoke.py").read_text()).body
              if isinstance(n, ast.FunctionDef) and n.name == "local_smoke_destroys")
    copies = [n.value.value for n in ast.walk(fn) if isinstance(n, ast.Assign)
              and any(isinstance(t, ast.Name) and t.id == "levels" for t in n.targets)
              and isinstance(n.value, ast.Constant)]
    assert copies == [mu.parse_args([]).levels]


def test_multiuser_users_changed_is_microsoft_only():
    assert "d1:users:changed:{B}" not in _declared("google", "full")
    assert "d1:users:changed:{B}" in _declared("microsoft", "full")

ls = _load("local_smoke_for_multiuser_test", "local-smoke.py")
PROVIDERS = ("google", "microsoft")
RUNS = [(p, m) for p in PROVIDERS for m in MODES]


def _declared(provider: str, mode: str) -> tuple[str, ...]:
    """What bin/local-smoke.py excuses for this run: the harness's scoped
    declaration for the run's provider and argv."""
    return ls.harness_destroys(BIN / "multiuser-smoke.py", provider, MODES[mode](provider))


def _split(provider: str, mode: str, keys: list[str]):
    return ls.split_expected([ls.Finding(k) for k in keys], _declared(provider, mode), ls.Cast.load(), provider)


@pytest.mark.parametrize("provider,mode", RUNS)
def test_multiuser_declares_exactly_what_a_green_run_destroys(provider, mode):
    c = ls.Cast.load().of(provider)
    keys = _green_run_findings(c, provider, mode)
    leaks, expected = _split(provider, mode, keys)
    assert leaks == [] and len(expected) == len(keys)
    # Exact: no glob, so a stray finding is never excused.
    assert not any(set("*?[]") & set(p) for p in _declared(provider, mode))
    for stray in _strays(c):
        assert _split(provider, mode, [stray])[0], stray


@pytest.mark.parametrize("provider,mode", RUNS)
def test_multiuser_every_declared_destroy_is_used_by_its_run(provider, mode):
    """A declared pattern no green run of this provider and mode produces
    would silently excuse a future leak there."""
    keys = [ls.Finding(k) for k in _green_run_findings(ls.Cast.load().of(provider), provider, mode)]
    unused = [p for p in _declared(provider, mode)
              if not ls.split_expected(keys, (p,), ls.Cast.load(), provider)[1]]
    assert unused == []


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
