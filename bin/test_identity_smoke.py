#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Offline guards for bin/identity-smoke.py, the live admin-rebind smoke
(runbook §S "Admin rebind"): env guards (prod denied, mismatched env pair,
A and B the same account), the pure predicates every step asserts with, the
re-mint argv and export parsing, the drift step's login_email restore, step
sequencing, and the summary lines the smoke runner's colon parser reads.

The live run needs real tokens and a browser sign-in, so it is the operator's;
everything here runs with fakes.

Run: uv run bin/test_identity_smoke.py
"""
from __future__ import annotations

import importlib.util
import re
import sys
from datetime import datetime, timedelta, timezone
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


ids = _load("identity_smoke_test", "identity-smoke.py")
reg = _load("_smoke_registry_for_identity_test", "_smoke_registry.py")
smoke_lib = ids._smoke_lib

DEV_URL = "https://scheduler-dev.example.com"
A = "a@x.example"
B = "b@x.example"


# =============================================================================
# Env guards
# =============================================================================


def test_binds_the_shared_guards():
    assert ids.assert_dev_url is smoke_lib.assert_dev_url
    assert ids.assert_dev_db is smoke_lib.assert_dev_db
    assert ids.assert_env_consistent is smoke_lib.assert_env_consistent
    assert ids.d1_for_db_id is smoke_lib.d1_for_db_id


def _set_env(monkeypatch, url=DEV_URL, db_id=None, a=A, b=B):
    for k in ("SCHEDULER_URL", "A_BEARER", "A_REFRESH", "A_EXPECTED_EMAIL", "A_CLIENT_ID",
              "B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL", "B_CLIENT_ID", "D1_DATABASE_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SCHEDULER_URL", url)
    for k in ("A_BEARER", "A_REFRESH", "B_BEARER", "B_REFRESH"):
        monkeypatch.setenv(k, "x")
    monkeypatch.setenv("A_EXPECTED_EMAIL", a)
    monkeypatch.setenv("B_EXPECTED_EMAIL", b)
    monkeypatch.setenv("D1_DATABASE_ID", db_id or smoke_lib.DEV_DB_ID)


def test_env_accepts_dev(monkeypatch):
    _set_env(monkeypatch)
    env = ids.SmokeEnv.from_environ("google")
    assert env.a.expected_email == A
    assert env.b.expected_email == B
    assert env.b.client_id == "smoke-cli"
    assert env.provider == "google"


def test_env_reads_the_client_ids(monkeypatch):
    _set_env(monkeypatch)
    monkeypatch.setenv("B_CLIENT_ID", "other-cli")
    assert ids.SmokeEnv.from_environ("google").b.client_id == "other-cli"


def test_env_refuses_the_prod_url(monkeypatch):
    _set_env(monkeypatch, url="https://scheduler.example.com")
    with pytest.raises(SystemExit):
        ids.SmokeEnv.from_environ("google")


def test_env_refuses_the_prod_db(monkeypatch):
    _set_env(monkeypatch, db_id=smoke_lib.PROD_DB_ID)
    with pytest.raises(SystemExit):
        ids.SmokeEnv.from_environ("google")




@pytest.mark.parametrize("b", [A, A.upper(), f" {A} "])
def test_env_refuses_b_being_the_admin_account(monkeypatch, b):
    # A rebind revokes every token of the account it names: rebinding A
    # would kill the admin bearer driving the run.
    _set_env(monkeypatch, b=b)
    with pytest.raises(SystemExit) as ei:
        ids.SmokeEnv.from_environ("google")
    assert "same account" in str(ei.value)


def test_env_requires_every_var(monkeypatch):
    _set_env(monkeypatch)
    monkeypatch.delenv("B_REFRESH")
    with pytest.raises(SystemExit):
        ids.SmokeEnv.from_environ("google")


# =============================================================================
# State SQL — table/column names checked against the migrations and
# worker/src/auth/identity-rebind.ts, not guessed.
# =============================================================================


def test_state_sql_names_the_real_columns():
    sql = ids.state_sql(A, B, marker_id="t1", pending_id="p1", code_hash="c1", plan_hash="pl1", feed_id="f1")
    assert "FROM identity_tokens WHERE account_email = 'b@x.example'" in sql
    assert "FROM oauth_tokens WHERE subject = 'b@x.example' AND revoked_at IS NULL" in sql
    assert "FROM oauth_codes WHERE subject = 'b@x.example'" in sql
    assert "FROM pending_actions WHERE owner_subject = 'b@x.example'" in sql
    assert "FROM calendar_sync WHERE owner_subject = 'b@x.example'" in sql
    for col in ("next_sync_token", "channel_id", "channel_token", "channel_expires_at",
                "channel_resource_id", "channel_callback_url"):
        assert col in sql
    assert "FROM audit_log WHERE subject = 'b@x.example'" in sql
    assert "FROM users WHERE subject = 'a@x.example'" in sql
    assert "FROM tasks WHERE id = 't1' AND owner_subject = 'b@x.example'" in sql
    assert "FROM pending_actions WHERE id = 'p1'" in sql
    assert "FROM oauth_codes WHERE code_hash = 'c1'" in sql
    assert "FROM proposed_plans WHERE subject = 'b@x.example' AND committed_at IS NULL" in sql
    assert "FROM calendar_feed_tokens WHERE owner_subject = 'b@x.example' AND revoked_at IS NULL" in sql
    assert "FROM proposed_plans WHERE plan_hash = 'pl1'" in sql
    assert "FROM calendar_feed_tokens WHERE id = 'f1' AND revoked_at IS NULL" in sql


def test_state_sql_reads_the_credential_length_never_the_ciphertext():
    sql = ids.state_sql(A, B)
    assert "(SELECT length(refresh_token_encrypted) FROM identity_tokens WHERE account_email = 'b@x.example') AS b_cred_bytes" in sql
    assert "hex(refresh_token_encrypted)" not in sql
    assert "SELECT refresh_token_encrypted" not in sql


def test_state_sql_escapes_quotes():
    sql = ids.state_sql(A, "o'brien@x.example")
    assert "'o''brien@x.example'" in sql


def test_state_sql_without_seeds_reads_zero_for_them():
    sql = ids.state_sql(A, B)
    assert "0 AS marker_present" in sql
    assert "0 AS seeded_pending_present" in sql
    assert "0 AS seeded_code_present" in sql
    assert "0 AS seeded_plan_present" in sql
    assert "0 AS seeded_feed_live" in sql


# =============================================================================
# Pure predicates
# =============================================================================


def good_state(**over) -> dict:
    s = {
        "a_role": "admin", "a_active": 1,
        "b_role": "member", "b_active": 1, "b_created_at": "2026-01-01T00:00:00Z",
        "b_home_tz": None, "b_done_color_id": None,
        "b_ident_rows": 1, "b_provider": "google", "b_provider_subject": "10987",
        "b_login_email": B, "b_cred_bytes": 120,
        "b_live_tokens": 2, "b_codes": 1, "b_pending": 1,
        "b_sync_rows": 1, "b_sync_dirty": 1, "b_channels": 1,
        "b_rebind_audits": 0,
        "fp_task_templates": 3, "fp_config_business_hours": 1, "fp_config_weights": 0,
        "fp_config_contexts": 0, "fp_calendar_feed_tokens": 1,
        "marker_present": 1, "seeded_pending_present": 1, "seeded_code_present": 1,
        "b_pending_plans": 1, "b_live_feeds": 1, "seeded_plan_present": 1, "seeded_feed_live": 1,
        "fp_config_booking_page": 1,
        "b_delegations": 1, "seeded_delegation_present": 1,
        "b_actor_pending": 1, "seeded_actor_pending_present": 1,
        "b_actor_live_feeds": 1, "seeded_actor_feed_live": 1,
        "a_pending_other": 2, "a_live_feeds_other": 1,
        "b_callback_urls": 1, "probe_task_present": 1, "replan_plan_present": 1,
        "seeded_feed_rows": 1, "seeded_actor_feed_rows": 1, "seeded_booking_page": 1,
    }
    s.update(over)
    return s


def test_preflight_passes_a_good_state():
    assert ids.check_preflight(good_state(), B, "google") == []


@pytest.mark.parametrize("over,needle", [
    ({"a_role": "member"}, "A is not an active admin"),
    ({"a_active": 0}, "A is not an active admin"),
    ({"b_role": "admin"}, "B is an admin"),
    ({"b_active": 0}, "B is not active"),
    ({"b_ident_rows": 0}, "no identity_tokens row"),
    ({"b_provider": "microsoft"}, "provider"),
    ({"b_provider_subject": None}, "provider_subject"),
    ({"b_login_email": None}, "login_email is NULL"),
    ({"b_login_email": "renamed@x.example"}, "subject_drifted"),
    ({"b_live_tokens": 0}, "no live oauth_tokens"),
    ({"b_cred_bytes": 0}, "refresh credential"),
    ({"b_cred_bytes": None}, "refresh credential"),
])
def test_preflight_names_each_bad_precondition(over, needle):
    errs = ids.check_preflight(good_state(**over), B, "google")
    assert errs and any(needle in e for e in errs), errs


def test_preflight_null_provider_reads_as_google():
    assert ids.check_preflight(good_state(b_provider=None), B, "google") == []


def test_preflight_login_email_case_only_difference_is_not_drift():
    assert ids.check_preflight(good_state(b_login_email=B.upper()), B, "google") == []


def test_error_response_matches():
    assert ids.check_error_response(400, {"error": "validation_failed", "issues": []},
                                    400, "validation_failed", "blank") is None


@pytest.mark.parametrize("status,body", [
    (200, {"ok": True}),
    (400, {"error": "subject_required"}),
    (403, {"error": "validation_failed"}),
])
def test_error_response_mismatch_names_the_case(status, body):
    err = ids.check_error_response(status, body, 400, "validation_failed", "blank subject")
    assert err and "blank subject" in err and str(status) in err


def test_drift_response():
    body = {"error": "subject_drifted", "subject": B, "login_email": "d@x.example"}
    assert ids.check_drift_response(409, body, B, "d@x.example") is None
    assert ids.check_drift_response(200, {"ok": True}, B, "d@x.example")
    assert ids.check_drift_response(409, {**body, "login_email": B}, B, "d@x.example")
    assert ids.check_drift_response(409, {**body, "subject": A}, B, "d@x.example")


def test_drift_untouched_passes_when_nothing_changed():
    before = good_state()
    after = good_state(b_login_email="d@x.example")
    assert ids.check_drift_untouched(before, after, "d@x.example") == []


@pytest.mark.parametrize("over,needle", [
    ({"b_provider_subject": None}, "provider_subject"),
    ({"b_rebind_audits": 1}, "audit"),
    ({"b_live_tokens": 0}, "oauth_tokens"),
    ({"b_pending": 0}, "pending_actions"),
    ({"b_codes": 0}, "oauth_codes"),
    ({"b_sync_dirty": 0}, "calendar_sync"),
    ({"b_login_email": B}, "login_email"),
    ({"b_pending_plans": 0}, "proposed_plans"),
    ({"b_live_feeds": 0}, "calendar_feed_tokens"),
])
def test_drift_untouched_flags_any_write(over, needle):
    after = good_state(b_login_email="d@x.example")
    after.update(over)
    errs = ids.check_drift_untouched(good_state(), after, "d@x.example")
    assert errs and any(needle in e for e in errs), errs


def good_rebind_body(**over) -> dict:
    b = {"ok": True, "subject": B, "previous_provider": "google",
         "previous_provider_subject": "10987", "login_email": B, "forced": False}
    b.update(over)
    return b


def test_rebind_body_passes():
    assert ids.check_rebind_body(good_rebind_body(), B, good_state()) == []


@pytest.mark.parametrize("over,needle", [
    ({"ok": False}, "ok"),
    ({"subject": B.upper()}, "subject"),
    ({"previous_provider": "microsoft"}, "previous_provider"),
    ({"previous_provider_subject": None}, "previous_provider_subject"),
    ({"login_email": None}, "login_email"),
    ({"forced": True}, "forced"),
    ({"extra": 1}, "keys"),
])
def test_rebind_body_flags_each_field(over, needle):
    errs = ids.check_rebind_body(good_rebind_body(**over), B, good_state())
    assert errs and any(needle in e for e in errs), errs


def test_rebind_body_missing_key():
    body = good_rebind_body()
    del body["forced"]
    errs = ids.check_rebind_body(body, B, good_state())
    assert any("keys" in e for e in errs), errs


def cleared_state(**over) -> dict:
    s = good_state(b_provider_subject=None, b_live_tokens=0, b_codes=0, b_pending=0,
                   b_sync_dirty=0, b_channels=0, b_rebind_audits=1,
                   seeded_pending_present=0, seeded_code_present=0,
                   b_pending_plans=0, b_live_feeds=0, seeded_plan_present=0, seeded_feed_live=0,
                   b_cred_bytes=0, b_delegations=0, seeded_delegation_present=0,
                   b_actor_pending=0, seeded_actor_pending_present=0,
                   b_actor_live_feeds=0, seeded_actor_feed_live=0, b_callback_urls=0,
                   replan_plan_present=0)
    s.update(over)
    return s


def test_after_rebind_passes():
    assert ids.check_after_rebind(good_state(), cleared_state()) == []


@pytest.mark.parametrize("over,needle", [
    ({"b_provider_subject": "10987"}, "provider_subject"),
    ({"b_provider": "microsoft"}, "provider"),
    ({"b_login_email": None}, "login_email"),
    ({"b_sync_dirty": 1}, "calendar_sync"),
    ({"b_sync_rows": 0}, "calendar_sync"),
    ({"b_live_tokens": 1}, "oauth_tokens"),
    ({"b_codes": 1}, "oauth_codes"),
    ({"seeded_code_present": 1}, "oauth_codes"),
    ({"b_pending": 1}, "pending_actions"),
    ({"seeded_pending_present": 1}, "pending_actions"),
    ({"b_pending_plans": 1}, "proposed_plans"),
    ({"seeded_plan_present": 1}, "proposed_plans"),
    ({"b_live_feeds": 1}, "calendar_feed_tokens"),
    ({"seeded_feed_live": 1}, "calendar_feed_tokens"),
    ({"b_rebind_audits": 2}, "audit"),
    ({"b_rebind_audits": 0}, "audit"),
    ({"fp_task_templates": 2}, "fp_task_templates"),
    ({"marker_present": 0}, "marker_present"),
    ({"b_done_color_id": "11"}, "b_done_color_id"),
    ({"a_role": "member"}, "A"),
    ({"b_ident_rows": 0}, "identity_tokens"),
    ({"b_cred_bytes": 120}, "refresh credential"),
    ({"b_cred_bytes": None}, "refresh credential"),
])
def test_after_rebind_flags_each_regression(over, needle):
    errs = ids.check_after_rebind(good_state(), cleared_state(**over))
    assert errs and any(needle in e for e in errs), errs


def test_audit_row():
    row = {"action": "identity_rebind", "table_name": "identity_tokens", "source": "admin", "actor": A}
    assert ids.check_audit_row(row, A) == []
    assert ids.check_audit_row(None, A)
    assert ids.check_audit_row({**row, "action": "identity_rebind_forced"}, A)
    assert ids.check_audit_row({**row, "actor": B}, A)
    assert ids.check_audit_row({**row, "source": "api"}, A)
    assert ids.check_audit_row({**row, "table_name": "users"}, A)


def reanchored_state(**over) -> dict:
    s = cleared_state(b_provider_subject="10987", b_live_tokens=1, b_cred_bytes=131,
                      b_channels=1, b_callback_urls=1)
    s.update(over)
    return s


def test_after_remint_passes():
    assert ids.check_after_remint(good_state(), reanchored_state(), B, "google") == []


def test_after_remint_login_email_case_only_difference_passes():
    assert ids.check_after_remint(good_state(), reanchored_state(b_login_email=B.upper()), B, "google") == []


@pytest.mark.parametrize("over,needle", [
    ({"b_provider_subject": None}, "provider_subject"),
    ({"b_provider_subject": "other"}, "provider_subject"),
    ({"b_provider": "microsoft"}, "provider"),
    ({"b_login_email": None}, "login_email"),
    ({"b_login_email": "else@x.example"}, "login_email"),
    ({"b_live_tokens": 0}, "oauth_tokens"),
    ({"fp_config_business_hours": 0}, "fp_config_business_hours"),
    ({"marker_present": 0}, "marker_present"),
    ({"b_cred_bytes": 0}, "refresh credential"),
    ({"b_cred_bytes": None}, "refresh credential"),
])
def test_after_remint_flags_each_regression(over, needle):
    errs = ids.check_after_remint(good_state(), reanchored_state(**over), B, "google")
    assert errs and any(needle in e for e in errs), errs


def test_old_bearer_refusal_must_say_revoked():
    # requireBearer answers revoked_token for a revoked row, expired_token for
    # an expired one: only the first proves the rebind ended the session.
    assert ids.check_old_bearer_refusal(401, {"error": "revoked_token"}) is None
    assert ids.check_old_bearer_refusal(401, {"error": "expired_token"})
    assert ids.check_old_bearer_refusal(200, {"email": B})


def test_old_refresh_refusal_must_say_revoked():
    # "revoked" proves the rebind killed it, not an expiry or a client mismatch.
    assert ids.check_old_refresh_refusal(400, {"error": "invalid_grant", "error_description": "revoked"}) is None
    assert ids.check_old_refresh_refusal(400, {"error": "invalid_grant", "error_description": "expired"})
    assert ids.check_old_refresh_refusal(400, {"error": "invalid_grant"})
    assert ids.check_old_refresh_refusal(200, {"access_token": "x"})


def test_old_refresh_refusal_message_never_echoes_tokens():
    err = ids.check_old_refresh_refusal(200, {"access_token": "leaky", "refresh_token": "leaky2"})
    assert "leaky" not in err


def test_eventually_retries_until_clean():
    calls = []
    answers = [["lagging"], ["lagging"], []]

    def check():
        calls.append(1)
        return answers[len(calls) - 1]

    slept = []
    assert ids.eventually(check, attempts=5, delay=0.5, sleep=slept.append) == []
    assert len(calls) == 3
    assert slept == [0.5, 0.5]


def test_eventually_returns_the_last_errors():
    assert ids.eventually(lambda: ["still bad"], attempts=3, delay=0, sleep=lambda _s: None) == ["still bad"]


# =============================================================================
# Step sequencing and output
# =============================================================================


def test_run_steps_stops_at_the_first_failure():
    ran = []

    def ok(label):
        return lambda: ran.append(label)

    def boom():
        ran.append("I2")
        raise AssertionError("nope")

    results = ids.run_steps([ids.Step("I1", "", ok("I1")), ids.Step("I2", "", boom), ids.Step("I3", "", ok("I3"))],
                            clock=lambda: 0.0)
    assert ran == ["I1", "I2"]
    assert [(r.label, r.passed) for r in results] == [("I1", True), ("I2", False)]
    assert results[1].notes == "nope"


def test_run_steps_turns_an_unexpected_exception_into_a_failure():
    def crash():
        raise RuntimeError("wrangler exploded")

    results = ids.run_steps([ids.Step("I1", "", crash)], clock=lambda: 0.0)
    assert not results[0].passed
    assert "RuntimeError" in results[0].notes and "wrangler exploded" in results[0].notes


def test_summary_lines_parse_with_the_runner_colon_grammar():
    results = [ids.StepResult("I1", True, 1.25, ""), ids.StepResult("I2", False, 0.5, "bad 404")]
    text = "\n".join(ids.summary_lines(results))
    parsed = reg._parse_colon(text)
    assert [(p.label, p.status) for p in parsed] == [("I1", "PASS"), ("I2", "FAIL")]
    assert "TOTAL pass=1 skipped=0 of 8" in text
    assert "not run: I3, I4, I5, I6, I7, I8" in text


def test_summary_all_pass_has_the_terminal_marker():
    results = [ids.StepResult(s, True, 0.1, "") for s in ids.STEPS]
    text = "\n".join(ids.summary_lines(results))
    assert reg._COLON_SKIP_AWARE_TOTAL_RE.search(text)
    assert "TOTAL pass=8 skipped=0 of 8" in text
    assert "not run" not in text


def test_summary_reports_a_skipped_booking_step_as_skip_never_pass():
    results = [ids.StepResult(s, True, 0.0, "SKIP: off") if s in ("I7", "I8") else ids.StepResult(s, True, 0.1, "")
               for s in ids.STEPS]
    text = "\n".join(ids.summary_lines(results))
    parsed = {p.label: p.status for p in reg._parse_colon(text)}
    assert parsed["I7"] == "SKIP" and parsed["I8"] == "SKIP"
    assert "TOTAL pass=6 skipped=2 of 8" in text


# =============================================================================
# The drift step: login_email is restored even when the call goes wrong.
# =============================================================================


class FakeD1:
    def __init__(self, states):
        self.states = list(states)
        self.executed: list[str] = []

    def query(self, sql):
        assert self.states, f"unexpected query: {sql}"
        return [self.states.pop(0)]

    def execute(self, sql):
        self.executed.append(sql)


class FakeResp:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = str(body)

    def json(self):
        return self._body


class FakeSched:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def request(self, method, path, **kw):
        self.calls.append((method, path, kw))
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def _smoke(d1, sa, sb=None):
    env = ids.SmokeEnv(
        url=DEV_URL,
        a=smoke_lib.Identity(DEV_URL, "ab", "ar", A),
        b=smoke_lib.Identity(DEV_URL, "bb", "br", B),
        db_id=smoke_lib.DEV_DB_ID, repo_root=BIN.parent, provider="google",
    )
    s = ids.IdentitySmoke(env, d1=d1, sa=sa, sb=sb or FakeSched([]), http=None,
                          remint=None, sleep=lambda _s: None,
                          deployed_vars=lambda: dict(GOOD_VARS), read_sent_mail=lambda _epoch: [])
    s.before = good_state()
    return s


GOOD_VARS = {
    "BOOKING_PAGE_ENABLED": "true",
    "CALENDAR_RAW_TOKEN_ENABLED": "true",
    "GOOGLE_GMAIL_READ_SCOPE_ENABLED": "true",
    "MICROSOFT_MAIL_READ_SCOPE_ENABLED": "true",
}


def _restore_sql(s):
    return [q for q in s.d1.executed if "SET login_email = 'b@x.example'" in q]


def test_drift_step_passes_and_restores_login_email(monkeypatch):
    drift_holder = {}
    d1 = FakeD1([])
    sa = FakeSched([])

    def respond(method, path, **kw):
        drift = kw["json"]["subject"]
        assert drift == B
        email = drift_holder["email"]
        return FakeResp(409, {"error": "subject_drifted", "subject": B, "login_email": email})

    s = _smoke(d1, sa)
    monkeypatch.setattr(ids, "_drift_email", lambda: drift_holder.setdefault("email", "id-smoke-drift-1@example.invalid"))
    sa.request = respond
    d1.states = [good_state(b_login_email="id-smoke-drift-1@example.invalid"), good_state()]
    s.check_drift()
    assert any("SET login_email = 'id-smoke-drift-1@example.invalid'" in q for q in d1.executed)
    restore = _restore_sql(s)
    assert len(restore) == 1
    # CAS on the drift value, so a sign-in that landed meanwhile isn't clobbered.
    assert "AND login_email = 'id-smoke-drift-1@example.invalid'" in restore[0]
    assert s.login_email_to_restore is None


def test_drift_step_restores_even_when_the_call_raises(monkeypatch):
    d1 = FakeD1([good_state()])
    sa = FakeSched([RuntimeError("network down")])
    s = _smoke(d1, sa)
    monkeypatch.setattr(ids, "_drift_email", lambda: "id-smoke-drift-2@example.invalid")
    with pytest.raises(RuntimeError):
        s.check_drift()
    assert len(_restore_sql(s)) == 1
    assert s.login_email_to_restore is None


def test_drift_step_fails_on_a_200(monkeypatch):
    d1 = FakeD1([good_state()])
    sa = FakeSched([FakeResp(200, good_rebind_body(forced=False))])
    s = _smoke(d1, sa)
    monkeypatch.setattr(ids, "_drift_email", lambda: "id-smoke-drift-3@example.invalid")
    with pytest.raises(AssertionError) as ei:
        s.check_drift()
    assert "subject_drifted" in str(ei.value)
    assert len(_restore_sql(s)) == 1
    # The rebind ran, so the summary must tell the operator to re-mint B.
    assert s.rebind_attempted is True


def test_unverified_restore_is_left_for_cleanup(monkeypatch):
    d1 = FakeD1([good_state(b_login_email="id-smoke-drift-4@example.invalid")] * 20)
    sa = FakeSched([FakeResp(409, {"error": "subject_drifted", "subject": B,
                                   "login_email": "id-smoke-drift-4@example.invalid"})])
    s = _smoke(d1, sa)
    monkeypatch.setattr(ids, "_drift_email", lambda: "id-smoke-drift-4@example.invalid")
    with pytest.raises(AssertionError):
        s.check_drift()
    assert s.login_email_to_restore == (B, "id-smoke-drift-4@example.invalid")
    d1.executed.clear()
    s.cleanup()
    assert len(_restore_sql(s)) == 1


def test_negative_cases_send_the_non_admin_call_at_an_unknown_subject():
    # A broken admin gate must not be able to rebind anything: B's bearer is
    # aimed at a subject that doesn't exist, so a 404 (not 200) is the worst
    # case.
    sa = FakeSched([
        FakeResp(400, {"error": "validation_failed", "issues": []}),
        FakeResp(400, {"error": "validation_failed", "issues": []}),
        FakeResp(400, {"error": "validation_failed", "issues": []}),
        FakeResp(404, {"error": "unknown_subject"}),
    ])
    sb = FakeSched([FakeResp(403, {"error": "forbidden_not_admin"})])
    s = _smoke(FakeD1([]), sa, sb)
    s.check_refusals()
    assert [c[1] for c in sa.calls] == [ids.REBIND_PATH] * 4
    (_m, path, kw), = sb.calls
    assert path == ids.REBIND_PATH
    assert kw["json"]["subject"] != B and kw["json"]["subject"].endswith(".invalid")


def test_negative_cases_fail_on_a_wrong_status():
    sa = FakeSched([FakeResp(200, {"ok": True})])
    s = _smoke(FakeD1([]), sa)
    with pytest.raises(AssertionError) as ei:
        s.check_refusals()
    assert "missing subject" in str(ei.value)


def test_rebind_never_names_a():
    sa = FakeSched([])
    s = _smoke(FakeD1([]), sa)
    s.env = ids.SmokeEnv(url=DEV_URL, a=s.env.a,
                         b=smoke_lib.Identity(DEV_URL, "bb", "br", A.upper()),
                         db_id=s.env.db_id, repo_root=s.env.repo_root, provider="google")
    with pytest.raises(AssertionError):
        s.rebind_b()
    assert sa.calls == []


# =============================================================================
# I4-I6 against a routed fake D1
# =============================================================================


class RoutedD1:
    """Answers each query by what it reads; `state` is the next read_state row."""

    def __init__(self, state, stamps=("2026-10-24T00:00:00.000Z",), collateral=0, audit=None,
                 states=None, booking_row=None):
        # read_state answers states[0], states[1], ... and then the last one
        # for ever.
        self.states = list(states) if states else [state]
        self.booking_row = booking_row
        self.stamps = list(stamps)
        self.collateral = collateral
        self.audit = audit if audit is not None else {
            "action": "identity_rebind", "table_name": "identity_tokens", "source": "admin", "actor": A}
        self.queries: list[str] = []
        self.executed: list[str] = []

    def query(self, sql):
        self.queries.append(sql)
        if sql.startswith("SELECT (SELECT role FROM users"):
            return [self.states.pop(0) if len(self.states) > 1 else self.states[0]]
        if sql.startswith("SELECT slug, body FROM config_booking_page"):
            return [self.booking_row] if self.booking_row else []
        if sql.startswith("SELECT hashed_token"):
            return [{"hashed_token": "h1"}, {"hashed_token": "h2"}]
        if sql.startswith("SELECT DISTINCT revoked_at"):
            return [{"revoked_at": st} for st in self.stamps]
        if "COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IN" in sql:
            return [{"n": self.collateral}]
        if "FROM audit_log" in sql:
            return [self.audit] if self.audit else []
        raise AssertionError(f"unexpected query: {sql}")

    def execute(self, sql):
        self.executed.append(sql)


class FakeHttp:
    """The unauthenticated client: whoami with B's old bearer, the token
    endpoint, the emailed accept link and B's public booking page."""

    def __init__(self, bearer_resp=(401, {"error": "revoked_token"}),
                 refresh_resp=(400, {"error": "invalid_grant", "error_description": "revoked"}),
                 accept_get=(400, "<html>This link is no longer valid</html>"),
                 accept_post=(401, {"error": "invalid_token"}),
                 page=(200, "<html>book</html>"),
                 slots=(502, {"error": "calendar_unavailable"})):
        self.bearer_resp = bearer_resp
        self.refresh_resp = refresh_resp
        self.accept_get = accept_get
        self.accept_post = accept_post
        self.page = page
        self.slots = slots
        self.calls = []

    def get(self, url, **kw):
        self.calls.append(("GET", url, kw))
        if url.endswith("/v1/whoami"):
            return FakeResp(*self.bearer_resp)
        if "/accept" in url:
            return FakeResp(*self.accept_get)
        if url.endswith("/slots"):
            return FakeResp(*self.slots)
        if "/book/" in url:
            return FakeResp(*self.page)
        raise AssertionError(f"unexpected GET {url}")

    def post(self, url, **kw):
        self.calls.append(("POST", url, kw))
        if url.endswith("/oauth/token"):
            return FakeResp(*self.refresh_resp)
        if url.endswith("/accept"):
            return FakeResp(*self.accept_post)
        raise AssertionError(f"unexpected POST {url}")


class TokenSched(FakeSched):
    bearer = "old-bearer"
    refresh_token = "old-refresh"


def _whoami(email, provider="google"):
    return FakeResp(200, {"email": email, "home_tz": "UTC", "provider": provider})


def _rebound(d1, http=None, sa_responses=(), sb=None):
    s = _smoke(d1, FakeSched(list(sa_responses)), sb or TokenSched([]))
    s.http = http or FakeHttp()
    s.old_b_tokens = ("old-bearer", "old-refresh")
    s.old_b_hashes = ["h1", "h2"]
    s.accept_url = ACCEPT_URL
    s.mail_read_enabled = True
    s.booking_enabled = True
    s.booking_slug = "id-smoke-abc"
    s.booking_duration = 30
    s.original_login_email = B
    return s


ACCEPT_URL = f"{DEV_URL}/v1/plans/ph-1/accept?t=cap.token-1"


def test_preflight_checks_both_whoamis_and_the_state():
    d1 = RoutedD1(good_state())
    s = _smoke(d1, FakeSched([_whoami(A)]), FakeSched([_whoami(B)]))
    s.before = {}
    s.preflight()
    assert s.before == good_state()
    assert s.original_login_email == B


def test_preflight_refuses_a_bad_precondition():
    s = _smoke(RoutedD1(good_state(b_role="admin")), FakeSched([_whoami(A)]), FakeSched([_whoami(B)]))
    with pytest.raises(AssertionError) as ei:
        s.preflight()
    assert "B is an admin" in str(ei.value)


def test_preflight_turns_a_dead_b_token_into_a_remint_hint():
    sb = FakeSched([smoke_lib.RefreshRejected(B, 400, "invalid_grant")])
    s = _smoke(RoutedD1(good_state()), FakeSched([_whoami(A)]), sb)
    with pytest.raises(AssertionError) as ei:
        s.preflight()
    assert "mu-smoke-login.py B" in str(ei.value)


def test_preflight_refuses_the_wrong_b_account():
    s = _smoke(RoutedD1(good_state()), FakeSched([_whoami(A)]), FakeSched([_whoami("c@x.example")]))
    with pytest.raises(AssertionError):
        s.preflight()


def test_seed_creates_a_done_marker_a_channel_and_the_session_rows():
    d1 = RoutedD1(good_state())
    sb = seed_sched()
    s = _seedable(d1, sb)
    s.seed()
    (m1, p1, kw1), (m2, p2, _kw2) = sb.calls[:2]
    assert (m1, p1) == ("POST", "/v1/tasks")
    assert kw1["json"]["status"] == "done"
    assert kw1["json"]["source"]["external_id"].startswith("id-smoke-")
    assert (m2, p2) == ("POST", "/v1/webhook/subscribe")
    assert s.marker_id == "task-1"

    def insert(table, nth=0):
        return [q for q in d1.executed if q.startswith(f"INSERT INTO {table} ")][nth]

    pending, code, plan, feed = (insert("pending_actions"), insert("oauth_codes"),
                                 insert("proposed_plans"), insert("calendar_feed_tokens"))
    assert pending.startswith("INSERT INTO pending_actions") and f"'{s.pending_id}'" in pending
    assert "'b@x.example'" in pending
    assert code.startswith("INSERT INTO oauth_codes") and f"'{s.code_hash}'" in code
    assert "'b@x.example'" in code
    # A pending (uncommitted) plan the rebind must delete, and a live feed it
    # must revoke.
    assert plan.startswith("INSERT INTO proposed_plans") and f"'{s.plan_hash}'" in plan
    assert "'b@x.example'" in plan and "NULL" in plan
    assert feed.startswith("INSERT INTO calendar_feed_tokens") and f"'{s.feed_id}'" in feed
    assert "'b@x.example'" in feed
    # Both expire about an hour out: a run killed before the rebind must not
    # leave a row that holds one of B's 20 pending-action slots for ever (the
    # sweep only removes expired rows).
    for sql in (pending, code, plan):
        stamps = [datetime.fromisoformat(m.replace("Z", "+00:00"))
                  for m in re.findall(r"'(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)'", sql)]
        expires = max(stamps)
        now = datetime.now(timezone.utc)
        assert now + timedelta(minutes=50) < expires < now + timedelta(minutes=70), sql
    # read_state now carries the seeds.
    assert f"tasks WHERE id = 'task-1'" in d1.queries[-1]


@pytest.mark.parametrize("over,needle", [
    ({"seeded_plan_present": 0}, "proposed_plans"),
    ({"seeded_feed_live": 0}, "calendar_feed_tokens"),
])
def test_seed_fails_when_a_plan_or_feed_seed_did_not_land(over, needle):
    d1 = RoutedD1(good_state(**over))
    s = _seedable(d1, seed_sched())
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert needle in str(ei.value)


def test_seed_fails_when_subscribe_reports_no_working_channel():
    # subscribeWebhook answers subscribed:true for an already-live channel
    # too, so false means B has no working push channel.
    d1 = RoutedD1(good_state())
    sb = FakeSched([FakeResp(201, {"id": "task-1"}), FakeResp(200, {"ok": True, "subscribed": False})])
    s = _seedable(d1, sb)
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "push subscribe" in str(ei.value)


def test_seed_fails_when_the_channel_did_not_land():
    d1 = RoutedD1(good_state(b_channels=0))
    s = _seedable(d1, seed_sched())
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "push channel" in str(ei.value)


def test_rebind_b_snapshots_the_live_tokens_and_sends_a_folded_subject():
    d1 = RoutedD1(good_state())
    sa = FakeSched([FakeResp(200, good_rebind_body())])
    s = _smoke(d1, sa, TokenSched([]))
    s.rebind_b()
    assert s.old_b_tokens == ("old-bearer", "old-refresh")
    assert s.old_b_hashes == ["h1", "h2"]
    (_m, path, kw), = sa.calls
    assert path == ids.REBIND_PATH
    assert kw["json"]["subject"] == f" {B.upper()} "
    assert s.rebind_attempted is True


def test_after_rebind_passes_with_a_clean_world():
    d1 = RoutedD1(cleared_state())
    s = _rebound(d1, sa_responses=[_whoami(A)])
    s.after_rebind()
    get = next(c for c in s.http.calls if c[1].endswith("/v1/whoami"))
    post = next(c for c in s.http.calls if c[1].endswith("/oauth/token"))
    assert get[2]["headers"] == {"Authorization": "Bearer old-bearer"}
    assert post[2]["data"]["refresh_token"] == "old-refresh" and post[2]["data"]["grant_type"] == "refresh_token"


def test_after_rebind_fails_when_another_subjects_token_shares_the_stamp():
    s = _rebound(RoutedD1(cleared_state(), collateral=1), sa_responses=[_whoami(A)])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "other subjects" in str(ei.value)


def test_after_rebind_fails_when_a_pre_rebind_token_is_still_live():
    s = _rebound(RoutedD1(cleared_state(), stamps=("2026-10-24T00:00:00.000Z", None)),
                 sa_responses=[_whoami(A)])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "still live" in str(ei.value)


def test_after_rebind_fails_on_a_bad_audit_actor():
    audit = {"action": "identity_rebind", "table_name": "identity_tokens", "source": "admin", "actor": B}
    s = _rebound(RoutedD1(cleared_state(), audit=audit), sa_responses=[_whoami(A)])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "actor" in str(ei.value)


def test_after_rebind_fails_when_the_old_bearer_still_works():
    s = _rebound(RoutedD1(cleared_state()), http=FakeHttp(bearer_resp=(200, {"email": B})),
                 sa_responses=[_whoami(A)])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "old bearer" in str(ei.value)


def test_after_rebind_fails_when_a_is_broken():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[FakeResp(401, {"error": "revoked_token"})])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "A after the rebind" in str(ei.value)


def test_remint_b_rebuilds_b_and_checks_the_reanchor():
    d1 = RoutedD1(None, states=[reanchored_state(b_login_email=None), reanchored_state()])
    s = _rebound(d1)
    s.marker_id = "task-1"
    seen = {}

    def fake_remint(url, provider, a_email, b_email, client_id):
        seen["args"] = (url, provider, a_email, b_email, client_id)
        return "new-bearer", "new-refresh"

    built = []

    def make_client(identity):
        built.append(identity)
        return FakeSched([_whoami(B), FakeResp(200, {"id": "task-1"})])

    s.remint = fake_remint
    s.make_client = make_client
    s.remint_b()
    assert seen["args"] == (DEV_URL, "google", A, B, "smoke-cli")
    assert built[0].bearer == "new-bearer" and built[0].refresh_token == "new-refresh"
    assert [c[1] for c in s.sb2.calls] == ["/v1/whoami", "/v1/tasks/task-1"]


def test_remint_b_fails_when_the_anchor_is_a_different_identity():
    s = _rebound(RoutedD1(None, states=[reanchored_state(b_login_email=None),
                                        reanchored_state(b_provider_subject="someone-else")]))
    s.marker_id = "task-1"
    s.remint = lambda *a: ("nb", "nr")
    s.make_client = lambda identity: FakeSched([_whoami(B), FakeResp(200, {})])
    with pytest.raises(AssertionError) as ei:
        s.remint_b()
    assert "provider_subject" in str(ei.value)


def test_remint_b_keeps_no_client_when_whoami_is_the_wrong_account():
    # Cleanup acts through sb2 (marker delete, channel re-subscribe), so a
    # client that isn't B must never become sb2.
    s = _rebound(RoutedD1(None, states=[reanchored_state(b_login_email=None), reanchored_state()]))
    s.marker_id = "task-1"
    s.remint = lambda *a: ("nb", "nr")
    s.make_client = lambda identity: FakeSched([_whoami("c@x.example")])
    with pytest.raises(AssertionError):
        s.remint_b()
    assert s.sb2 is None


def test_cleanup_deletes_seeds_and_resubscribes_with_the_new_bearer():
    d1 = RoutedD1(good_state())
    s = _smoke(d1, FakeSched([]))
    s.pending_id, s.code_hash, s.marker_id = "pa-1", "code-1", "task-1"
    s.plan_hash, s.feed_id = "plan-1", "feed-1"
    s.sb2 = FakeSched([FakeResp(204, {}), FakeResp(200, {"ok": True, "subscribed": True})])
    s.cleanup()
    assert any("DELETE FROM pending_actions WHERE id = 'pa-1'" in q for q in d1.executed)
    assert any("DELETE FROM oauth_codes WHERE code_hash = 'code-1'" in q for q in d1.executed)
    assert any("DELETE FROM proposed_plans WHERE plan_hash = 'plan-1' AND subject = 'b@x.example'" in q
               for q in d1.executed)
    assert any("DELETE FROM calendar_feed_tokens WHERE id = 'feed-1' AND owner_subject = 'b@x.example'" in q
               for q in d1.executed)
    assert not any("DELETE FROM tasks" in q for q in d1.executed)
    assert [(c[0], c[1]) for c in s.sb2.calls] == [("DELETE", "/v1/tasks/task-1"),
                                                   ("POST", "/v1/webhook/subscribe")]


def test_cleanup_without_a_new_b_deletes_the_marker_in_d1():
    d1 = RoutedD1(good_state())
    s = _smoke(d1, FakeSched([]))
    s.marker_id = "task-1"
    s.cleanup()
    assert any("DELETE FROM tasks WHERE id = 'task-1' AND owner_subject = 'b@x.example'" in q
               for q in d1.executed)


# =============================================================================
# Seeding helpers for the tightened steps
# =============================================================================


def mail_with_link(url=ACCEPT_URL, to=B):
    return {"to": [to], "subject": "Your week changed", "text": f'<a href="{url}">Accept this plan</a>'}


def seed_sched(replan=None, booking=(200, {"slug": "x", "enabled": True, "durations_minutes": [45, 60]})):
    """B's calls in I2, in order: marker task, push subscribe, probe task,
    replan-now, booking-page PUT."""
    return FakeSched([
        FakeResp(201, {"id": "task-1"}),
        FakeResp(200, {"ok": True, "subscribed": True}),
        FakeResp(201, {"id": "probe-1"}),
        FakeResp(*(replan or (200, {"ok": True, "replanned": True, "plan_hash": "ph-1", "email_sent": True}))),
        FakeResp(*booking),
    ])


def _seedable(d1, sb, http=None, mail=None, booking_enabled=True, mail_read=True):
    s = _smoke(d1, FakeSched([]), sb)
    s.mail_read_enabled = mail_read
    s.http = http or FakeHttp(accept_get=(200, "<html>accept</html>"))
    s.read_sent_mail = lambda _epoch: [mail_with_link()] if mail is None else mail
    s.booking_enabled = booking_enabled
    s.original_login_email = B
    return s


# =============================================================================
# State SQL for the new rows (I-2, I-3, I-5, I-6)
# =============================================================================


def _full_sql():
    return ids.state_sql(A, B, marker_id="t1", pending_id="p1", code_hash="c1", plan_hash="pl1", feed_id="f1",
                         delegate="id-smoke-del-x@example.invalid", actor_pending_id="ap1", actor_feed_id="af1",
                         booking_slug="id-smoke-x", probe_task_id="pt1", replan_hash="rh1")


def test_state_sql_counts_delegations_either_way_and_the_seeded_pair():
    sql = _full_sql()
    assert ("(SELECT COUNT(*) FROM delegations WHERE (owner_subject = 'b@x.example' "
            "OR delegate_subject = 'b@x.example')) AS b_delegations") in sql
    assert ("FROM delegations WHERE owner_subject = 'b@x.example' "
            "AND delegate_subject = 'id-smoke-del-x@example.invalid') AS seeded_delegation_present") in sql


def test_state_sql_reads_the_actor_branches_and_a_s_other_rows():
    sql = _full_sql()
    assert "FROM pending_actions WHERE actor_subject = 'b@x.example') AS b_actor_pending" in sql
    assert "FROM pending_actions WHERE id = 'ap1') AS seeded_actor_pending_present" in sql
    assert ("FROM calendar_feed_tokens WHERE actor_subject = 'b@x.example' AND revoked_at IS NULL) "
            "AS b_actor_live_feeds") in sql
    assert "FROM calendar_feed_tokens WHERE id = 'af1' AND revoked_at IS NULL) AS seeded_actor_feed_live" in sql
    assert "FROM calendar_feed_tokens WHERE id = 'af1') AS seeded_actor_feed_rows" in sql
    assert "FROM calendar_feed_tokens WHERE id = 'f1') AS seeded_feed_rows" in sql
    # A's own rows outside the seeds: the rebind of B must not touch them.
    assert "FROM pending_actions WHERE owner_subject = 'a@x.example' AND id != 'ap1') AS a_pending_other" in sql
    assert ("FROM calendar_feed_tokens WHERE owner_subject = 'a@x.example' AND revoked_at IS NULL "
            "AND id != 'af1') AS a_live_feeds_other") in sql


def test_state_sql_a_other_counts_without_seeds_count_everything():
    sql = ids.state_sql(A, B)
    assert "FROM pending_actions WHERE owner_subject = 'a@x.example') AS a_pending_other" in sql
    assert "FROM calendar_feed_tokens WHERE owner_subject = 'a@x.example' AND revoked_at IS NULL) AS a_live_feeds_other" in sql


def test_state_sql_dirty_includes_the_credential_subject():
    # The rebind NULLs calendar_sync.credential_subject as the seventh column.
    sql = ids.state_sql(A, B)
    dirty = sql.split("AS b_sync_rows")[1].split("AS b_sync_dirty")[0]
    assert "credential_subject IS NOT NULL" in dirty
    assert "channel_callback_url IS NOT NULL" in dirty


def test_state_sql_counts_callback_urls():
    assert ("FROM calendar_sync WHERE owner_subject = 'b@x.example' AND channel_callback_url IS NOT NULL) "
            "AS b_callback_urls") in ids.state_sql(A, B)


def test_state_sql_fingerprints_the_booking_page_and_reads_the_seeded_slug():
    sql = _full_sql()
    assert "FROM config_booking_page WHERE owner_subject = 'b@x.example') AS fp_config_booking_page" in sql
    assert ("FROM config_booking_page WHERE owner_subject = 'b@x.example' AND slug = 'id-smoke-x') "
            "AS seeded_booking_page") in sql


def test_state_sql_reads_the_probe_task_and_its_replan_plan():
    sql = _full_sql()
    assert "FROM tasks WHERE id = 'pt1' AND owner_subject = 'b@x.example') AS probe_task_present" in sql
    assert "FROM proposed_plans WHERE plan_hash = 'rh1' AND subject = 'b@x.example') AS replan_plan_present" in sql


@pytest.mark.parametrize("alias", [
    "seeded_delegation_present", "seeded_actor_pending_present", "seeded_actor_feed_live",
    "seeded_actor_feed_rows", "seeded_feed_rows", "seeded_booking_page", "probe_task_present",
    "replan_plan_present",
])
def test_state_sql_without_the_new_seeds_reads_zero(alias):
    assert f"0 AS {alias}" in ids.state_sql(A, B)


# =============================================================================
# Predicates for the new rows
# =============================================================================


@pytest.mark.parametrize("over,needle", [
    ({"b_delegations": 0}, "delegations"),
    ({"b_actor_pending": 0}, "pending_actions (actor"),
    ({"b_actor_live_feeds": 0}, "calendar_feed_tokens (actor"),
    ({"a_pending_other": 1}, "A's pending_actions"),
    ({"a_live_feeds_other": 0}, "A's calendar_feed_tokens"),
])
def test_drift_untouched_flags_writes_to_the_new_rows(over, needle):
    after = good_state(b_login_email="d@x.example", **over)
    errs = ids.check_drift_untouched(good_state(), after, "d@x.example")
    assert errs and any(needle in e for e in errs), errs


@pytest.mark.parametrize("over,needle", [
    ({"b_delegations": 1}, "delegations"),
    ({"seeded_delegation_present": 1}, "delegations"),
    ({"b_actor_pending": 1}, "actor"),
    ({"seeded_actor_pending_present": 1}, "actor"),
    ({"b_actor_live_feeds": 1}, "actor"),
    ({"seeded_actor_feed_live": 1}, "actor"),
    ({"a_pending_other": 1}, "A's pending_actions"),
    ({"a_live_feeds_other": 0}, "A's calendar_feed_tokens"),
    ({"fp_config_booking_page": 0}, "fp_config_booking_page"),
])
def test_after_rebind_flags_the_new_rows(over, needle):
    errs = ids.check_after_rebind(good_state(), cleared_state(**over))
    assert errs and any(needle in e for e in errs), errs


@pytest.mark.parametrize("provider,anchor", [
    ("google", "109876543210987654321"),
    ("microsoft", "72f988bf-86f1-41af-91ab-2d7cd011db47:0b2c9a1e-1234-4c5d-9e8f-001122334455"),
])
def test_after_remint_accepts_each_provider_anchor_shape(provider, anchor):
    before = good_state(b_provider=provider, b_provider_subject=anchor)
    after = reanchored_state(b_provider=provider, b_provider_subject=anchor)
    assert ids.check_after_remint(before, after, B, provider) == []


@pytest.mark.parametrize("provider,anchor", [
    ("google", "b@x.example"),
    ("google", "10987 "),
    ("microsoft", "109876543210"),
    ("microsoft", "72f988bf-86f1-41af-91ab-2d7cd011db47"),
    ("microsoft", "b@x.example"),
])
def test_after_remint_flags_an_anchor_of_the_wrong_shape(provider, anchor):
    before = good_state(b_provider=provider, b_provider_subject=anchor)
    after = reanchored_state(b_provider=provider, b_provider_subject=anchor)
    errs = ids.check_after_remint(before, after, B, provider)
    assert any("shape" in e for e in errs), errs


@pytest.mark.parametrize("over,needle", [
    ({"b_channels": 0}, "push channel"),
    ({"b_channels": 2}, "push channel"),
    ({"b_callback_urls": 0}, "channel_callback_url"),
])
def test_after_remint_requires_the_rearmed_channel(over, needle):
    errs = ids.check_after_remint(good_state(), reanchored_state(**over), B, "google")
    assert errs and any(needle in e for e in errs), errs


def test_deployment_problems_pass_with_the_smoke_flags():
    assert ids.deployment_problems(GOOD_VARS, "google") == []


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_deployment_problems_name_a_missing_raw_token_route(provider):
    vars_ = {k: v for k, v in GOOD_VARS.items() if k != "CALENDAR_RAW_TOKEN_ENABLED"}
    errs = ids.deployment_problems(vars_, provider)
    assert errs and any("CALENDAR_RAW_TOKEN_ENABLED" in e for e in errs), errs


@pytest.mark.parametrize("provider,flag", [
    ("google", "GOOGLE_GMAIL_READ_SCOPE_ENABLED"),
    ("microsoft", "MICROSOFT_MAIL_READ_SCOPE_ENABLED"),
])
def test_mail_read_off_is_not_a_hard_problem(provider, flag):
    # A Google run where GOOGLE_GMAIL_READ_SCOPE_ENABLED is off
    # must still run the ladder; only the accept-link checks SKIP.
    vars_ = {**GOOD_VARS, flag: "false"}
    assert ids.deployment_problems(vars_, provider) == []
    assert ids.mail_read_enabled(vars_, provider) is False
    assert ids.mail_read_enabled(GOOD_VARS, provider) is True


def test_booking_page_enabled_is_exactly_true():
    assert ids.booking_page_enabled({"BOOKING_PAGE_ENABLED": "true"}) is True
    assert ids.booking_page_enabled({"BOOKING_PAGE_ENABLED": "false"}) is False
    assert ids.booking_page_enabled({"BOOKING_PAGE_ENABLED": "TRUE"}) is False
    assert ids.booking_page_enabled({}) is False


def test_replan_sent():
    err, h = ids.check_replan_sent(200, {"ok": True, "replanned": True, "plan_hash": "ph", "email_sent": True})
    assert err is None and h == "ph"


@pytest.mark.parametrize("status,body,needle", [
    (409, {"error": "identity_credential_missing"}, "409"),
    (200, {"ok": True, "replanned": False, "reason": "no_diff"}, "no_diff"),
    (200, {"ok": True, "replanned": True, "plan_hash": "ph", "email_sent": False, "email_skipped": "duplicate"},
     "duplicate"),
    (200, {"ok": True, "replanned": True, "email_sent": True}, "plan_hash"),
])
def test_replan_sent_names_what_went_wrong(status, body, needle):
    err, _h = ids.check_replan_sent(status, body)
    assert err and needle in err, err


def test_find_accept_url_matches_the_plan_and_unescapes():
    text = f'<a href="{DEV_URL}/v1/plans/ph-1/accept?t=abc.def&amp;ws=x">go</a>'
    assert ids.find_accept_url(text, "ph-1") == f"{DEV_URL}/v1/plans/ph-1/accept?t=abc.def&ws=x"
    assert ids.find_accept_url(text, "ph-2") is None
    assert ids.find_accept_url("", "ph-1") is None


def test_gmail_fields_decodes_a_multipart_body():
    import base64
    enc = lambda t: base64.urlsafe_b64encode(t.encode()).decode().rstrip("=")
    msg = {"id": "m1", "payload": {
        "headers": [{"name": "To", "value": "B <B@x.example>"}, {"name": "Subject", "value": "Week"}],
        "mimeType": "multipart/alternative",
        "parts": [{"mimeType": "text/plain", "body": {"data": enc("plain")}},
                  {"mimeType": "text/html", "body": {"data": enc("<b>html</b>")}}]}}
    f = ids.gmail_fields(msg)
    assert f["to"] == ["b@x.example"] and f["subject"] == "Week"
    assert "plain" in f["text"] and "<b>html</b>" in f["text"]


def test_graph_fields_reads_recipients_and_body():
    msg = {"id": "g1", "subject": "Week", "toRecipients": [{"emailAddress": {"address": "B@x.example"}}],
           "body": {"content": "<a href='u'>x</a>"}}
    f = ids.graph_fields(msg)
    assert f == {"to": ["b@x.example"], "subject": "Week", "text": "<a href='u'>x</a>"}


def test_accept_page_dead():
    # The GET confirm page answers 400 (an error page) for a link whose
    # anchor no longer holds (planning/accept.ts).
    assert ids.check_accept_page_dead(400) is None
    assert ids.check_accept_page_dead(200)
    assert ids.check_accept_page_dead(500)


def test_accept_link_dead():
    # The emailed form's POST: 401 invalid_token before any commit.
    assert ids.check_accept_link_dead(401, {"error": "invalid_token"}) is None
    assert ids.check_accept_link_dead(200, {"ok": True})
    assert ids.check_accept_link_dead(410, {"error": "plan_expired"})
    assert ids.check_accept_link_dead(401, {"error": "revoked_token"})


def test_slots_idle_and_live():
    assert ids.check_slots_idle(502, {"error": "calendar_unavailable"}) is None
    assert ids.check_slots_idle(200, {"slots": []})
    assert ids.check_slots_idle(500, {})
    assert ids.check_slots_live(200, {"slots": [], "timezone": "UTC"}) is None
    assert ids.check_slots_live(200, {"error": "x"})
    assert ids.check_slots_live(502, {"error": "calendar_unavailable"})


def test_check_cleanup_names_every_residue():
    clean = {k: 0 for k in ids.CLEANUP_KEYS}
    assert ids.check_cleanup(clean) == []
    for key in ids.CLEANUP_KEYS:
        errs = ids.check_cleanup({**clean, key: 1})
        assert errs and any(key in e for e in errs), (key, errs)
    assert ids.check_cleanup({})  # an unreadable state is not clean


def test_cleanup_keys_cover_every_seed():
    assert set(ids.CLEANUP_KEYS) >= {
        "marker_present", "probe_task_present", "replan_plan_present", "seeded_pending_present",
        "seeded_code_present", "seeded_plan_present", "seeded_feed_rows", "seeded_delegation_present",
        "seeded_actor_pending_present", "seeded_actor_feed_rows", "seeded_booking_page"}


def test_booking_restore_sql_deletes_a_page_b_never_had():
    sql = ids.booking_restore_sql(B, "id-smoke-x", None)
    assert sql == "DELETE FROM config_booking_page WHERE owner_subject = 'b@x.example' AND slug = 'id-smoke-x'"


def test_booking_restore_sql_puts_back_b_s_own_page():
    sql = ids.booking_restore_sql(B, "id-smoke-x", {"slug": "bee", "body": '{"enabled":false}'})
    assert sql == ("UPDATE config_booking_page SET slug = 'bee', body = '{\"enabled\":false}' "
                   "WHERE owner_subject = 'b@x.example' AND slug = 'id-smoke-x'")
    assert "slug = NULL" in ids.booking_restore_sql(B, "id-smoke-x", {"slug": None, "body": "{}"})


def test_exit_code():
    ok = [ids.StepResult(s, True, 0.0, "") for s in ids.STEPS]
    assert ids.exit_code(ok, list(ids.STEPS), []) == 0
    assert ids.exit_code(ok, list(ids.STEPS), ["cleanup: residue"]) == 1
    assert ids.exit_code(ok[:-1], list(ids.STEPS), []) == 1
    assert ids.exit_code([*ok[:-1], ids.StepResult("I7", False, 0.0, "x")], list(ids.STEPS), []) == 1


# =============================================================================
# I1: the deployment's flags
# =============================================================================


def test_preflight_reads_the_booking_flag():
    s = _smoke(RoutedD1(good_state()), FakeSched([_whoami(A)]), FakeSched([_whoami(B)]))
    s.deployed_vars = lambda: {**GOOD_VARS, "BOOKING_PAGE_ENABLED": "false"}
    s.preflight()
    assert s.booking_enabled is False


def test_preflight_records_mail_read_off_and_goes_on():
    s = _smoke(RoutedD1(good_state()), FakeSched([_whoami(A)]), FakeSched([_whoami(B)]))
    s.deployed_vars = lambda: {**GOOD_VARS, "GOOGLE_GMAIL_READ_SCOPE_ENABLED": "false"}
    s.preflight()
    assert s.mail_read_enabled is False


def test_preflight_still_fails_without_the_raw_token_route():
    s = _smoke(RoutedD1(good_state()), FakeSched([_whoami(A)]), FakeSched([_whoami(B)]))
    s.deployed_vars = lambda: {**GOOD_VARS, "CALENDAR_RAW_TOKEN_ENABLED": "false"}
    with pytest.raises(AssertionError) as ei:
        s.preflight()
    assert "CALENDAR_RAW_TOKEN_ENABLED" in str(ei.value)


# =============================================================================
# I2: the new seeds
# =============================================================================


def test_seed_inserts_the_delegation_and_the_actor_rows():
    d1 = RoutedD1(good_state())
    s = _seedable(d1, seed_sched())
    s.seed()
    deleg = [q for q in d1.executed if q.startswith("INSERT INTO delegations ")]
    assert len(deleg) == 1
    assert s.delegate.startswith("id-smoke-del-") and s.delegate.endswith("@example.invalid")
    assert f"'{B}'" in deleg[0] and f"'{s.delegate}'" in deleg[0]
    assert "'google'" in deleg[0] and "'active'" in deleg[0]
    pa = [q for q in d1.executed if q.startswith("INSERT INTO pending_actions ") and s.actor_pending_id in q]
    assert len(pa) == 1 and "actor_subject" in pa[0]
    # owner A, actor B
    assert pa[0].index(f"'{A}'") < pa[0].index(f"'{B}'")
    feeds = [q for q in d1.executed if q.startswith("INSERT INTO calendar_feed_tokens ") and s.actor_feed_id in q]
    assert len(feeds) == 1 and "actor_subject" in feeds[0]
    assert feeds[0].index(f"'{A}'") < feeds[0].index(f"'{B}'")
    # read_state carries the new seeds.
    assert s.delegate in d1.queries[-1] and s.actor_pending_id in d1.queries[-1]


def test_seed_replans_b_reads_the_accept_link_and_opens_it():
    d1 = RoutedD1(good_state())
    sb = seed_sched()
    s = _seedable(d1, sb)
    s.seed()
    (_m, p3, kw3), (m4, p4, kw4) = sb.calls[2:4]
    assert p3 == "/v1/tasks" and kw3["json"].get("status", "pending") == "pending"
    assert kw3["json"]["title"].startswith("[id-smoke]")
    assert (m4, p4) == ("POST", "/v1/replan-now") and kw4["params"] == {"force": "true"}
    assert s.probe_task_id == "probe-1" and s.replan_hash == "ph-1"
    assert s.accept_url == ACCEPT_URL
    gets = [c for c in s.http.calls if c[0] == "GET"]
    assert [c[1] for c in gets] == [ACCEPT_URL]
    # Never POSTed before the rebind: that would commit B's plan.
    assert not [c for c in s.http.calls if c[0] == "POST"]


def test_seed_fails_when_the_replan_sends_no_email():
    s = _seedable(RoutedD1(good_state()), seed_sched(
        replan=(200, {"ok": True, "replanned": True, "plan_hash": "ph-1", "email_sent": False,
                      "email_skipped": "undeliverable"})))
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "undeliverable" in str(ei.value)


def test_seed_fails_when_no_mail_carries_the_link():
    s = _seedable(RoutedD1(good_state()), seed_sched(), mail=[mail_with_link(url=f"{DEV_URL}/v1/plans/other/accept?t=x")])
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "accept link" in str(ei.value)


def test_seed_fails_when_the_link_went_to_someone_else():
    s = _seedable(RoutedD1(good_state()), seed_sched(), mail=[mail_with_link(to="c@x.example")])
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "c@x.example" in str(ei.value)


def test_seed_fails_when_the_live_link_does_not_open():
    s = _seedable(RoutedD1(good_state()), seed_sched(), http=FakeHttp(accept_get=(400, "bad")))
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "accept link" in str(ei.value) and "400" in str(ei.value)


def test_seed_publishes_b_s_booking_page_and_saves_the_prior_row():
    prior = {"slug": "bee", "body": '{"enabled":false}'}
    d1 = RoutedD1(good_state(), booking_row=prior)
    sb = seed_sched()
    s = _seedable(d1, sb)
    s.seed()
    (m, p, kw) = sb.calls[4]
    assert (m, p) == ("PUT", "/v1/booking-page")
    assert kw["json"] == {"enabled": True, "slug": s.booking_slug}
    assert re.fullmatch(r"id-smoke-[0-9a-f]{12}", s.booking_slug)
    assert s.booking_prior == prior
    # The first duration the published page offers.
    assert s.booking_duration == 45


def test_seed_without_a_prior_booking_row_remembers_none():
    s = _seedable(RoutedD1(good_state()), seed_sched())
    s.seed()
    assert s.booking_prior is None and s.booking_slug


def test_seed_fails_when_the_publish_waits_for_confirmation():
    s = _seedable(RoutedD1(good_state()), seed_sched(booking=(202, {"status": "awaiting_confirmation"})))
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert "AGENT_CONFIRM_CLIENT_IDS" in str(ei.value)


def test_seed_skips_the_booking_page_when_the_flag_is_off():
    sb = seed_sched()
    sb.responses.pop()  # no PUT
    s = _seedable(RoutedD1(good_state(seeded_booking_page=0)), sb, booking_enabled=False)
    s.seed()
    assert s.booking_slug is None
    assert not [c for c in sb.calls if c[1] == "/v1/booking-page"]


@pytest.mark.parametrize("over,needle", [
    ({"seeded_delegation_present": 0}, "delegations"),
    ({"seeded_actor_pending_present": 0}, "actor"),
    ({"seeded_actor_feed_live": 0}, "actor"),
    ({"seeded_booking_page": 0}, "booking page"),
    ({"probe_task_present": 0}, "probe task"),
    ({"replan_plan_present": 0}, "replan"),
])
def test_seed_fails_when_a_new_seed_did_not_land(over, needle):
    s = _seedable(RoutedD1(good_state(**over)), seed_sched())
    with pytest.raises(AssertionError) as ei:
        s.seed()
    assert needle in str(ei.value)


# =============================================================================
# I5: the accept link and the booking page while B is idle
# =============================================================================


def test_after_rebind_finds_the_accept_link_dead_and_the_page_idle():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[_whoami(A)])
    s.after_rebind()
    accept_get = [c for c in s.http.calls if c[0] == "GET" and "/accept" in c[1]]
    assert [c[1] for c in accept_get] == [ACCEPT_URL]
    (post,) = [c for c in s.http.calls if c[0] == "POST" and c[1].endswith("/accept")]
    assert post[1] == f"{DEV_URL}/v1/plans/ph-1/accept"
    assert post[2]["data"] == {"t": "cap.token-1"}
    assert post[2]["headers"]["Sec-Fetch-Site"] == "same-origin"
    assert "Authorization" not in post[2]["headers"]
    page = [c for c in s.http.calls if c[1] == f"{DEV_URL}/book/id-smoke-abc"]
    slots = [c for c in s.http.calls if c[1] == f"{DEV_URL}/book/id-smoke-abc/slots"]
    assert len(page) == 1
    # Exactly one slots read: a second would only measure the read cache.
    assert len(slots) == 1 and slots[0][2]["params"] == {"duration": 30}


@pytest.mark.parametrize("http,needle", [
    (dict(accept_get=(200, "<html>accept</html>")), "accept"),
    (dict(accept_post=(410, {"error": "plan_expired"})), "accept"),
    (dict(page=(404, "nope")), "booking page"),
    (dict(slots=(200, {"slots": []})), "slots"),
])
def test_after_rebind_fails_on_a_live_link_or_page(http, needle):
    s = _rebound(RoutedD1(cleared_state()), http=FakeHttp(**http), sa_responses=[_whoami(A)])
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert needle in str(ei.value)


def test_after_rebind_without_a_recorded_accept_link_fails():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[_whoami(A)])
    s.accept_url = None
    with pytest.raises(AssertionError) as ei:
        s.after_rebind()
    assert "accept link" in str(ei.value)


def test_after_rebind_with_the_booking_flag_off_reads_no_page():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[_whoami(A)])
    s.booking_enabled, s.booking_slug = False, None
    s.after_rebind()
    assert not [c for c in s.http.calls if "/book/" in c[1]]


# =============================================================================
# I6: login_email is NULLed first, so the sign-in must write it
# =============================================================================


def _remintable(states):
    s = _rebound(RoutedD1(None, states=states))
    s.marker_id = "task-1"
    s.remint = lambda *a: ("nb", "nr")
    s.make_client = lambda identity: FakeSched([_whoami(B), FakeResp(200, {"id": "task-1"})])
    return s


def test_remint_nulls_login_email_before_the_sign_in():
    s = _remintable([reanchored_state(b_login_email=None), reanchored_state()])
    order = []
    s.remint = lambda *a: (order.append(("remint", list(s.d1.executed))), ("nb", "nr"))[1]
    s.remint_b()
    nulls = [q for q in s.d1.executed if "SET login_email = NULL" in q]
    assert nulls == ["UPDATE identity_tokens SET login_email = NULL WHERE account_email = 'b@x.example' "
                     "AND login_email = 'b@x.example'"]
    assert nulls[0] in order[0][1]
    assert s.login_email_nulled is False


def test_remint_fails_when_the_sign_in_never_writes_login_email():
    s = _remintable([reanchored_state(b_login_email=None)])
    with pytest.raises(AssertionError) as ei:
        s.remint_b()
    assert "login_email" in str(ei.value)
    assert s.login_email_nulled is True


def test_remint_refuses_to_sign_in_when_the_null_did_not_land():
    s = _remintable([reanchored_state()])
    called = []
    s.remint = lambda *a: called.append(1) or ("nb", "nr")
    with pytest.raises(AssertionError):
        s.remint_b()
    assert called == []


def test_cleanup_restores_a_nulled_login_email():
    d1 = RoutedD1(good_state(), states=[good_state(b_login_email=None), good_state(),
                                        {k: 0 for k in ids.CLEANUP_KEYS}])
    s = _smoke(d1, FakeSched([]))
    s.original_login_email = B
    s.login_email_nulled = True
    s.cleanup()
    restore = [q for q in d1.executed if "SET login_email = 'b@x.example'" in q]
    assert restore == ["UPDATE identity_tokens SET login_email = 'b@x.example' WHERE account_email = "
                       "'b@x.example' AND login_email IS NULL"]


# =============================================================================
# I7: the booking page answers again after the sign-in
# =============================================================================


def test_booking_after_signin_reads_slots():
    s = _rebound(RoutedD1(reanchored_state()), http=FakeHttp(slots=(200, {"slots": ["x"], "timezone": "UTC"})))
    s.booking_after_signin()
    (c,) = [c for c in s.http.calls if c[1].endswith("/slots")]
    assert c[2]["params"] == {"duration": 30}


def test_booking_after_signin_fails_while_the_page_is_still_idle():
    s = _rebound(RoutedD1(reanchored_state()))
    with pytest.raises(AssertionError) as ei:
        s.booking_after_signin()
    assert "502" in str(ei.value)


def test_booking_after_signin_is_a_loud_skip_when_the_flag_is_off():
    s = _rebound(RoutedD1(reanchored_state()))
    s.booking_enabled, s.booking_slug = False, None
    with pytest.raises(smoke_lib.Skip) as ei:
        s.booking_after_signin()
    assert "BOOKING_PAGE_ENABLED" in str(ei.value)
    (r,) = ids.run_steps([ids.Step("I7", "", s.booking_after_signin)], clock=lambda: 0.0)
    assert r.notes.startswith("SKIP:")


def test_steps_run_the_booking_check_last():
    s = _smoke(RoutedD1(good_state()), FakeSched([]))
    assert [st.label for st in s.steps()] == list(ids.STEPS) == ["I1", "I2", "I3", "I4", "I5", "I6", "I7", "I8"]
    assert s.steps()[-2].fn == s.booking_after_signin
    assert s.steps()[-1].fn == s.accept_link_verdict


# =============================================================================
# Mail read off: the accept-link checks SKIP loudly in I8, the rest runs
# =============================================================================


def test_seed_with_mail_read_off_makes_no_probe_and_no_replan():
    sb = seed_sched()
    del sb.responses[2:4]  # no probe task, no replan-now
    s = _seedable(RoutedD1(good_state(probe_task_present=0, replan_plan_present=0)), sb, mail_read=False)
    s.seed()
    assert s.probe_task_id is None and s.replan_hash is None and s.accept_url is None
    assert not [c for c in sb.calls if c[1] == "/v1/replan-now"]
    assert [c[1] for c in sb.calls] == ["/v1/tasks", "/v1/webhook/subscribe", "/v1/booking-page"]
    assert s.http.calls == []


def test_after_rebind_with_mail_read_off_touches_no_accept_link():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[_whoami(A)])
    s.mail_read_enabled, s.accept_url = False, None
    s.after_rebind()
    assert not [c for c in s.http.calls if "/accept" in c[1]]
    assert s.accept_link_dead_checked is False


def test_after_rebind_records_the_accept_link_checks():
    s = _rebound(RoutedD1(cleared_state()), sa_responses=[_whoami(A)])
    s.after_rebind()
    assert s.accept_link_dead_checked is True


def test_accept_link_verdict_is_a_loud_skip_naming_the_flag():
    s = _rebound(RoutedD1(reanchored_state()))
    s.mail_read_enabled = False
    with pytest.raises(smoke_lib.Skip) as ei:
        s.accept_link_verdict()
    assert "GOOGLE_GMAIL_READ_SCOPE_ENABLED" in str(ei.value)
    (r,) = ids.run_steps([ids.Step("I8", "", s.accept_link_verdict)], clock=lambda: 0.0)
    assert r.passed and r.notes.startswith("SKIP:")


def test_accept_link_verdict_names_the_microsoft_flag():
    s = _rebound(RoutedD1(reanchored_state()))
    s.env = ids.SmokeEnv(url=DEV_URL, a=s.env.a, b=s.env.b, db_id=s.env.db_id, repo_root=s.env.repo_root,
                         provider="microsoft")
    s.mail_read_enabled = False
    with pytest.raises(smoke_lib.Skip) as ei:
        s.accept_link_verdict()
    assert "MICROSOFT_MAIL_READ_SCOPE_ENABLED" in str(ei.value)


def test_accept_link_verdict_passes_once_i5_proved_the_link_dead():
    s = _rebound(RoutedD1(reanchored_state()))
    s.accept_link_dead_checked = True
    s.accept_link_verdict()


def test_accept_link_verdict_fails_when_the_checks_never_ran():
    s = _rebound(RoutedD1(reanchored_state()))
    s.accept_link_dead_checked = False
    with pytest.raises(AssertionError):
        s.accept_link_verdict()


# =============================================================================
# Cleanup removes every seed and verifies it
# =============================================================================


def _seeded_smoke(final_state, sb2=None, booking_prior=None):
    d1 = RoutedD1(final_state)
    s = _smoke(d1, FakeSched([]))
    s.original_login_email = B
    s.pending_id, s.code_hash, s.marker_id = "pa-1", "code-1", "task-1"
    s.plan_hash, s.feed_id = "plan-1", "feed-1"
    s.delegate, s.actor_pending_id, s.actor_feed_id = "id-smoke-del-1@example.invalid", "apa-1", "afeed-1"
    s.probe_task_id, s.replan_hash = "probe-1", "ph-1"
    s.booking_slug, s.booking_prior = "id-smoke-abc", booking_prior
    s.sb2 = sb2
    return s


def test_cleanup_deletes_the_new_seeds_and_verifies():
    sb2 = FakeSched([FakeResp(204, {}), FakeResp(204, {}), FakeResp(200, {"ok": True, "subscribed": True})])
    s = _seeded_smoke({k: 0 for k in ids.CLEANUP_KEYS}, sb2=sb2)
    assert s.cleanup() == []
    ex = s.d1.executed
    assert any("DELETE FROM delegations WHERE owner_subject = 'b@x.example' AND delegate_subject = "
               "'id-smoke-del-1@example.invalid'" in q for q in ex)
    assert any("DELETE FROM pending_actions WHERE id = 'apa-1'" in q for q in ex)
    assert any("DELETE FROM calendar_feed_tokens WHERE id = 'afeed-1' AND owner_subject = 'a@x.example'" in q
               for q in ex)
    assert any("DELETE FROM proposed_plans WHERE plan_hash = 'ph-1' AND subject = 'b@x.example' "
               "AND committed_at IS NULL" in q for q in ex)
    assert ids.booking_restore_sql(B, "id-smoke-abc", None) in ex
    assert [(c[0], c[1]) for c in sb2.calls] == [("DELETE", "/v1/tasks/task-1"), ("DELETE", "/v1/tasks/probe-1"),
                                                ("POST", "/v1/webhook/subscribe")]
    # The last read is the verification.
    assert "id-smoke-abc" in s.d1.queries[-1] and "probe-1" in s.d1.queries[-1]


def test_cleanup_without_a_new_b_deletes_the_probe_task_in_d1():
    s = _seeded_smoke({k: 0 for k in ids.CLEANUP_KEYS})
    assert s.cleanup() == []
    assert any("DELETE FROM tasks WHERE id = 'probe-1' AND owner_subject = 'b@x.example'" in q
               for q in s.d1.executed)


def test_cleanup_reports_residue():
    s = _seeded_smoke({**{k: 0 for k in ids.CLEANUP_KEYS}, "seeded_delegation_present": 1})
    errs = s.cleanup()
    assert errs and any("seeded_delegation_present" in e for e in errs), errs


def test_cleanup_reports_a_resubscribe_that_left_no_channel():
    sb2 = FakeSched([FakeResp(204, {}), FakeResp(204, {}), FakeResp(200, {"ok": True, "subscribed": False})])
    s = _seeded_smoke({k: 0 for k in ids.CLEANUP_KEYS}, sb2=sb2)
    errs = s.cleanup()
    assert errs and any("push channel" in e for e in errs), errs


def test_cleanup_reports_a_step_that_raised():
    class Boom(RoutedD1):
        def execute(self, sql):
            if sql.startswith("DELETE FROM delegations"):
                raise RuntimeError("wrangler down")
            super().execute(sql)

    s = _seeded_smoke({k: 0 for k in ids.CLEANUP_KEYS})
    s.d1 = Boom({k: 0 for k in ids.CLEANUP_KEYS})
    errs = s.cleanup()
    assert any("delegations" in e and "wrangler down" in e for e in errs), errs


def test_cleanup_with_nothing_seeded_reads_nothing():
    d1 = RoutedD1(good_state())
    s = _smoke(d1, FakeSched([]))
    assert s.cleanup() == []
    assert d1.queries == []


# =============================================================================
# CLI
# =============================================================================


def test_parse_args_defaults():
    args = ids.parse_args([])
    assert args.provider == "google"
    assert args.dry_run is False


def test_parse_args_accepts_the_registry_level():
    assert ids.parse_args(["--levels", "rebind"]).levels == "rebind"


def test_parse_args_rejects_an_unknown_level():
    with pytest.raises(SystemExit):
        ids.parse_args(["--levels", "I3"])


def test_parse_args_summary_file_defaults_to_the_runner_env_var(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_SUMMARY_PATH", raising=False)
    assert ids.parse_args([]).summary_file is None
    monkeypatch.setenv("SMOKE_SUMMARY_PATH", str(tmp_path / "env.log"))
    assert ids.parse_args([]).summary_file == str(tmp_path / "env.log")
    assert ids.parse_args(["--summary-file", str(tmp_path / "flag.log")]).summary_file == str(tmp_path / "flag.log")


def test_emit_summary_prints_and_writes_the_same_lines(tmp_path, capsys):
    path = tmp_path / "summary.log"
    ids.emit_summary(["  I1: PASS  (1.0s)", "TOTAL pass=1 skipped=0 of 1"], str(path))
    assert capsys.readouterr().out == "  I1: PASS  (1.0s)\nTOTAL pass=1 skipped=0 of 1\n"
    assert path.read_text() == "  I1: PASS  (1.0s)\nTOTAL pass=1 skipped=0 of 1\n"
    ids.emit_summary(["x"], None)  # no path: print only
    assert capsys.readouterr().out == "x\n"


class _FakeClient:
    def __init__(self, *a, **k):
        pass

    def close(self):
        pass


def _main_fakes(monkeypatch, results, cleanup_errors):
    class _Env:
        a = b = type("I", (), {"expected_email": "x@example.com"})()
        db_id, repo_root, provider, url = "db", Path("."), "google", "https://dev.example"

    class _Smoke:
        sb2 = None
        rebind_attempted = False

        def __init__(self, *a, **k):
            pass

        def steps(self):
            return [ids.Step(lbl, "", lambda: None) for lbl in ids.STEPS]

        def cleanup(self):
            return cleanup_errors

    monkeypatch.setattr(ids.SmokeEnv, "from_environ", staticmethod(lambda provider: _Env()))
    monkeypatch.setattr(ids, "d1_for_db_id", lambda db_id, root: object())
    monkeypatch.setattr(ids, "SchedulerClient", _FakeClient)
    monkeypatch.setattr(ids, "IdentitySmoke", _Smoke)
    monkeypatch.setattr(ids, "run_steps", lambda steps: results)


def test_main_writes_the_runner_summary_file(monkeypatch, tmp_path):
    # R1: the runner can't capture an interactive run, so the summary lines
    # it classifies go to --summary-file as well as the terminal.
    results = [ids.StepResult(lbl, True, 1.0) for lbl in ids.STEPS]
    results[6] = ids.StepResult("I7", True, 0.1, "SKIP: mail-read flag off")
    _main_fakes(monkeypatch, results, [])
    path = tmp_path / "summary.log"
    assert ids.main(["--summary-file", str(path)]) == 0
    text = path.read_text()
    assert text.splitlines()[-1] == "TOTAL pass=7 skipped=1 of 8"
    outcome = reg.classify_run("identity-smoke", 0, text, mode="default")
    assert outcome.status == "PARTIAL"  # I7 skipped: never a full pass
    assert {lv.label: lv.status for lv in outcome.levels}["I7"] == "SKIP"


def test_main_summary_file_carries_the_cleanup_failure(monkeypatch, tmp_path):
    _main_fakes(monkeypatch, [ids.StepResult(lbl, True, 1.0) for lbl in ids.STEPS], ["booking row left"])
    path = tmp_path / "summary.log"
    assert ids.main(["--summary-file", str(path)]) == 1
    assert "cleanup: FAIL (1 problem(s) above)" in path.read_text()


LEAKY = [
    "  I1: PASS  (1.0s)  bearer " + "Q" * 43,
    "  I2: PASS  (1.0s)  google ya29.a0AfH6SMBx-secret_part",
    "  I3: PASS  (1.0s)  graph eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
]


def test_emit_summary_writes_tokens_masked(tmp_path):
    # The file sits on disk under the runner's logs/: never a token in it,
    # even if the runner dies before its own scrub.
    path = tmp_path / "summary.log"
    ids.emit_summary(LEAKY, str(path))
    text = path.read_text()
    assert "Q" * 43 not in text and "ya29." not in text and "eyJhbGciOi" not in text
    assert text.count("[REDACTED-TOKEN]") == 3
    assert text.splitlines()[0].startswith("  I1: PASS  (1.0s)  bearer ")


def test_main_summary_file_lists_each_cleanup_problem_above_the_verdict(monkeypatch, tmp_path):
    _main_fakes(monkeypatch, [ids.StepResult(lbl, True, 1.0) for lbl in ids.STEPS],
                ["booking row left", "pending action left"])
    path = tmp_path / "summary.log"
    assert ids.main(["--summary-file", str(path)]) == 1
    lines = path.read_text().splitlines()
    verdict = lines.index("cleanup: FAIL (2 problem(s) above)")
    assert any("booking row left" in ln for ln in lines[:verdict])
    assert any("pending action left" in ln for ln in lines[:verdict])


# =============================================================================
# Deployment vars: the Workers settings API live, the launcher under local
# =============================================================================

_LOCAL_ENV = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:20400"}


def test_deployed_vars_local_reads_the_launcher_without_a_token():
    seen = {}

    def fetch_local(*, environ):
        seen["environ"] = environ
        return {"CALENDAR_RAW_TOKEN_ENABLED": "true"}

    def fetch(*a, **k):
        raise AssertionError("the Cloudflare API must not be called under SMOKE_TARGET=local")

    got = ids.read_deployed_vars("local", _LOCAL_ENV, fetch=fetch, fetch_local=fetch_local)
    assert got == {"CALENDAR_RAW_TOKEN_ENABLED": "true"}
    assert seen["environ"] is _LOCAL_ENV


def test_deployed_vars_live_still_needs_the_token():
    with pytest.raises(AssertionError, match="CLOUDFLARE_API_TOKEN is not set"):
        ids.read_deployed_vars("dev", {}, fetch=lambda *a: {}, fetch_local=lambda **k: {})


def test_deployed_vars_live_reads_the_settings_api_unchanged():
    seen = {}

    def fetch(account, script, token):
        seen["args"] = (account, script, token)
        return {"X": "1"}

    got = ids.read_deployed_vars("ms", {"CLOUDFLARE_API_TOKEN": "tok", "CLOUDFLARE_ACCOUNT_ID": "acct"},
                                 fetch=fetch, fetch_local=lambda **k: {})
    assert got == {"X": "1"}
    assert seen["args"] == ("acct", smoke_lib.script_name_for("ms"), "tok")
    ids.read_deployed_vars("dev", {"CLOUDFLARE_API_TOKEN": "tok"}, fetch=fetch, fetch_local=lambda **k: {})
    assert seen["args"] == (smoke_lib.DEFAULT_ACCOUNT_ID, smoke_lib.script_name_for("dev"), "tok")


def test_rebind_reminder_is_live_only():
    # Under local every job mints fresh, so there is no shell to re-mint B in.
    assert ids.remint_reminder("http://127.0.0.1:20400", "google", _LOCAL_ENV) is None
    msg = ids.remint_reminder(DEV_URL, "microsoft", {})
    assert "re-mint B" in msg and "--provider microsoft" in msg and DEV_URL in msg


def test_signin_prompt_asks_for_the_browser_live_only():
    live = ids.signin_prompt(B, {})
    assert "browser window" in live and B in live
    local = ids.signin_prompt(B, _LOCAL_ENV)
    assert "browser" not in local and "headless" in local and B in local



# --- What a green run destroys (bin/local-smoke.py's cleanup diff, card N1) ---

MODES = {"default": lambda p: ["--provider", p]}


def _green_run_findings(c: dict, provider: str, mode: str) -> list[str]:
    """What a green identity run leaves behind on the local stack, both
    providers, recorded from live local runs: I4's rebind revokes B's
    sessions and I6 signs B in again, so B's credential and a session are
    back, but the cast's B bearer (the pre-rebind one) is dead."""
    return [f"bearer:whoami:removed:{c['b']}/B_BEARER"]


def _strays(c: dict) -> list[str]:
    return [f"d1:identity_tokens:removed:{c['b']}", f"d1:identity_tokens:changed:{c['b']}",
            f"d1:oauth_tokens:removed:{c['b']}/smoke-cli/refresh", f"bearer:whoami:removed:{c['a']}/A_BEARER",
            f"d1:users:changed:{c['b']}", f"bearer:whoami:removed:{c['b']}/SCHEDULER_BEARER"]

ls = _load("local_smoke_for_identity_test", "local-smoke.py")
PROVIDERS = ("google", "microsoft")
RUNS = [(p, m) for p in PROVIDERS for m in MODES]


def _declared(provider: str, mode: str) -> tuple[str, ...]:
    """What bin/local-smoke.py excuses for this run: the harness's scoped
    declaration for the run's provider and argv."""
    return ls.harness_destroys(BIN / "identity-smoke.py", provider, MODES[mode](provider))


def _split(provider: str, mode: str, keys: list[str]):
    return ls.split_expected([ls.Finding(k) for k in keys], _declared(provider, mode), ls.Cast.load(), provider)


@pytest.mark.parametrize("provider,mode", RUNS)
def test_identity_declares_exactly_what_a_green_run_destroys(provider, mode):
    c = ls.Cast.load().of(provider)
    keys = _green_run_findings(c, provider, mode)
    leaks, expected = _split(provider, mode, keys)
    assert leaks == [] and len(expected) == len(keys)
    # Exact: no glob, so a stray finding is never excused.
    assert not any(set("*?[]") & set(p) for p in _declared(provider, mode))
    for stray in _strays(c):
        assert _split(provider, mode, [stray])[0], stray


@pytest.mark.parametrize("provider,mode", RUNS)
def test_identity_every_declared_destroy_is_used_by_its_run(provider, mode):
    """A declared pattern no green run of this provider and mode produces
    would silently excuse a future leak there."""
    keys = [ls.Finding(k) for k in _green_run_findings(ls.Cast.load().of(provider), provider, mode)]
    unused = [p for p in _declared(provider, mode)
              if not ls.split_expected(keys, (p,), ls.Cast.load(), provider)[1]]
    assert unused == []


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
