#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guards for bin/meeting-find-smoke.py (internal meeting find, card M11):
the shared prod/trial guards, argument parsing, env loading (tokens from the
environment only), and the pure response-shape predicates every live step
asserts with. No network.

Run: uv run bin/test_meeting_find_smoke_guard.py -q
"""
from __future__ import annotations

import importlib.util
import json
import sys
import types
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


mf = _load("meeting_find_smoke_guard_test", "meeting-find-smoke.py")
smoke_lib = mf._smoke_lib

DEV_URL = "https://example-dev.workers.dev"
B = "b@example.com"
C = "c@example.com"


# --- guard ------------------------------------------------------------------

def test_binds_the_shared_guards():
    assert smoke_lib.__file__ == str((BIN / "_smoke_lib.py").resolve())
    assert mf.assert_dev_url is smoke_lib.assert_dev_url
    assert mf.assert_dev_db is smoke_lib.assert_dev_db


def test_self_test_passes():
    assert mf.self_test() == 0


def _env(**over) -> dict:
    env = {
        "SCHEDULER_URL": DEV_URL, "D1_DATABASE_ID": smoke_lib.DEV_DB_ID,
        "A_BEARER": "ta", "A_REFRESH": "ra", "A_EXPECTED_EMAIL": "a@example.com",
        "B_BEARER": "tb", "B_REFRESH": "rb", "B_EXPECTED_EMAIL": B,
        "C_EMAIL": C,
    }
    env.update(over)
    return env


def test_env_refuses_the_prod_url():
    with pytest.raises(SystemExit):
        mf.FindEnv.from_environ(_env(SCHEDULER_URL="https://" + smoke_lib._PROD_HOST), "google")


def test_env_refuses_prods_workers_dev_subdomain():
    url = f"https://{smoke_lib._PROD_WORKERS_DEV_LABEL}.someone.workers.dev"
    with pytest.raises(SystemExit):
        mf.FindEnv.from_environ(_env(SCHEDULER_URL=url), "google")


def test_env_refuses_an_unknown_host_such_as_trial():
    # Trial has no workers.dev route and isn't a smoke host: refused.
    with pytest.raises(SystemExit):
        mf.FindEnv.from_environ(_env(SCHEDULER_URL="https://app.example.org"), "google")


def test_env_refuses_the_prod_db():
    with pytest.raises(SystemExit):
        mf.FindEnv.from_environ(_env(D1_DATABASE_ID=smoke_lib.PROD_DB_ID), "google")


def test_env_requires_c_email_and_both_identities():
    for missing in ("C_EMAIL", "A_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL", "D1_DATABASE_ID"):
        env = _env()
        del env[missing]
        with pytest.raises(SystemExit):
            mf.FindEnv.from_environ(env, "google")


def test_env_reads_tokens_from_env_and_defaults_the_unreadable_address():
    fe = mf.FindEnv.from_environ(_env(), "google")
    assert fe.a.bearer == "ta" and fe.b.refresh_token == "rb"
    assert fe.c_email == C
    assert fe.unreadable_email == mf.DEFAULT_UNREADABLE_EMAIL
    assert fe.cross_provider_email is None
    fe2 = mf.FindEnv.from_environ(_env(UNREADABLE_EMAIL="x@example.com"), "google")
    assert fe2.unreadable_email == "x@example.com"


def test_env_microsoft_requires_a_cross_provider_attendee():
    with pytest.raises(SystemExit):
        mf.FindEnv.from_environ(_env(), "microsoft")
    fe = mf.FindEnv.from_environ(_env(CROSS_PROVIDER_EMAIL="g@example.com"), "microsoft")
    assert fe.cross_provider_email == "g@example.com"


def test_env_repr_never_shows_a_token():
    fe = mf.FindEnv.from_environ(_env(A_BEARER="SECRET-A", B_REFRESH="SECRET-B"), "google")
    assert "SECRET" not in repr(fe)


# --- argument parsing -------------------------------------------------------

def test_parse_args_defaults():
    a = mf.parse_args([])
    assert a.provider == "google"
    assert a.fanout is False and a.no_tail is False and a.self_test is False
    assert a.skip_to is None


def _second_smoke_env(monkeypatch) -> tuple[str, str]:
    """A non-dev smoke env that owns its own D1. The public tree registers dev
    alone, so the test plants one rather than relying on a private env."""
    db_id, owner = "00000000-0000-4000-8000-0000000000aa", "other"
    monkeypatch.setitem(smoke_lib._WRANGLER_ENV_BY_DB_ID, db_id, owner)
    monkeypatch.setattr(smoke_lib, "SMOKE_WRANGLER_ENVS",
                        frozenset(smoke_lib._WRANGLER_ENV_BY_DB_ID.values()))
    return db_id, owner


def test_wrangler_env_defaults_to_the_env_that_owns_the_d1(monkeypatch):
    # INF-02: the tail and the deployed-flag read must hit the deployment whose
    # D1 the steps use, even with SMOKE_WRANGLER_ENV unset.
    db_id, owner = _second_smoke_env(monkeypatch)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.setenv("D1_DATABASE_ID", db_id)
    assert mf.parse_args([]).wrangler_env == owner
    assert mf.parse_args(["--wrangler-env", "dev"]).wrangler_env == "dev"


def test_wrangler_env_refuses_a_stale_variable_that_disagrees_with_the_d1(monkeypatch):
    db_id, owner = _second_smoke_env(monkeypatch)
    monkeypatch.setenv("D1_DATABASE_ID", db_id)
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "dev")
    with pytest.raises(SystemExit):
        mf.parse_args([])
    # --self-test never touches a deployment, so a stale shell doesn't stop it.
    assert mf.parse_args(["--self-test"]).self_test


def test_parse_args_flags():
    a = mf.parse_args(["--fanout", "--no-tail", "--provider", "microsoft", "--skip-to", "S3"])
    assert a.fanout and a.no_tail and a.provider == "microsoft" and a.skip_to == "S3"


@pytest.mark.parametrize("bad", [["--provider", "yahoo"], ["--skip-to", "S1"], ["--skip-to", "S9"]])
def test_parse_args_rejects_bad_values(bad):
    with pytest.raises(SystemExit):
        mf.parse_args(bad)


def test_steps_to_run_full_and_resumed():
    assert mf.steps_to_run(None) == list(mf.STEP_ORDER)
    # book (S3) runs after every find, so a 202 resume repeats only S3 on.
    assert mf.STEP_ORDER.index("S3") > max(mf.STEP_ORDER.index(s) for s in ("S1", "S2", "S5", "S6", "S7"))
    # A resume runs the rest of the ladder, the group steps (S9-S14) included.
    assert mf.steps_to_run("S3") == ["S3", "S4", "S8", "S9", "S10", "S11", "S12", "S13", "S14"]
    assert mf.steps_to_run("S4")[:2] == ["S4", "S8"]


# --- response-shape predicates ---------------------------------------------

def _find_body(b_churn=450, b_moved=2, c_kind="calendar_only") -> dict:
    return {
        "token": "tok", "certified": True, "policy": "normalised_sum",
        "options": [{
            "start": "2026-11-17T00:00:00.000Z", "end": "2026-11-17T00:30:00.000Z",
            "drops": 0, "total": 1.4,
            "attendees": [
                {"email": "a@example.com", "kind": "optical", "role": "requester", "certified": True,
                 "limited": False, "source": "exact", "fit": 0, "churn": 0, "drop": 0, "moved": 0,
                 "dropped": 0, "normalised": 0, "drops": 0},
                {"email": B.upper(), "kind": "optical", "role": "attendee", "certified": True,
                 "limited": False, "source": "exact", "fit": 150, "churn": b_churn, "drop": 0,
                 "moved": b_moved, "dropped": 0, "normalised": 0.6, "drops": 0},
                ({"email": C, "kind": "calendar_only", "reason": "not_member"} if c_kind == "calendar_only"
                 else {"email": C, "kind": "optical", "role": "attendee", "churn": 0, "moved": 0}),
            ],
        }],
        "limited": [], "degraded": [],
    }


def test_find_shape_accepts_priced_optical_b_and_calendar_only_c():
    assert mf.find_shape_problems(_find_body(), B, C) == []


def test_find_shape_accepts_moved_without_churn():
    assert mf.find_shape_problems(_find_body(b_churn=0, b_moved=1), B, C) == []


def test_find_shape_flags_an_unpriced_b():
    probs = mf.find_shape_problems(_find_body(b_churn=0, b_moved=0), B, C)
    assert probs and any("churn" in p for p in probs)


def test_find_shape_flags_c_not_calendar_only():
    probs = mf.find_shape_problems(_find_body(c_kind="optical"), B, C)
    assert any("calendar_only" in p for p in probs)


def test_find_shape_flags_missing_token_and_options():
    body = _find_body()
    body["token"] = ""
    assert any("token" in p for p in mf.find_shape_problems(body, B, C))
    assert any("options" in p for p in mf.find_shape_problems({"token": "t", "options": []}, B, C))


def test_find_shape_flags_missing_attendee():
    body = _find_body()
    body["options"][0]["attendees"] = body["options"][0]["attendees"][:2]
    assert any(C in p for p in mf.find_shape_problems(body, B, C))


def test_no_titles_scan_catches_the_sentinel_anywhere():
    body = _find_body()
    raw = json.dumps(body)
    mf.assert_no_titles(raw, ["regsmoke-mf-123"])  # clean: no raise
    body["options"][0]["attendees"][1]["note"] = "Busy: regsmoke-mf-123 deep work"
    with pytest.raises(AssertionError, match="regsmoke-mf-123"):
        mf.assert_no_titles(json.dumps(body), ["regsmoke-mf-123"])


def test_no_titles_scan_is_case_insensitive_and_ignores_empty_sentinels():
    with pytest.raises(AssertionError):
        mf.assert_no_titles('{"x":"REGSMOKE-MF-9"}', ["regsmoke-mf-9"])
    mf.assert_no_titles('{"x":"y"}', [""])


def test_unreadable_422_predicate():
    ok = {"error": "attendee_availability_unknown", "unreadable": ["Nobody@Example.com"]}
    assert mf.unreadable_422_problem(422, ok, "nobody@example.com") is None
    assert mf.unreadable_422_problem(200, ok, "nobody@example.com") is not None
    assert mf.unreadable_422_problem(422, {"error": "no_common_slot"}, "nobody@example.com") is not None
    assert mf.unreadable_422_problem(
        422, {"error": "attendee_availability_unknown", "unreadable": ["other@example.com"]},
        "nobody@example.com") is not None


def test_option_set_comparison_ignores_order_and_instant_spelling():
    a = {"options": [{"start": "2026-11-17T00:00:00.000Z"}, {"start": "2026-11-17T00:15:00Z"}]}
    b = {"options": [{"start": "2026-11-17T00:15:00.000+00:00"}, {"start": "2026-11-17T00:00:00Z"}]}
    assert mf.option_starts(a) == mf.option_starts(b)
    assert mf.same_option_set(a, b)
    c = {"options": [{"start": "2026-11-17T00:30:00Z"}, {"start": "2026-11-17T00:00:00Z"}]}
    assert not mf.same_option_set(a, c)


def test_book_outcome_classifies_200_202_and_errors():
    assert mf.book_outcome(200, {"eventId": "e1"}) == "booked"
    assert mf.book_outcome(202, {"status": "awaiting_confirmation"}) == "awaiting"
    assert mf.book_outcome(409, {"error": "slot_unavailable"}) == "error"
    assert mf.book_outcome(200, {}) == "error"


def test_resume_hint_names_the_skip_to_flag():
    hint = mf.resume_hint("google")
    assert "--skip-to S3" in hint and "15 minutes" in hint


def test_missing_invitees_on_event():
    ev = {"attendees": [{"email": "B@Example.com"}, {"email": "a@example.com"}]}
    assert mf.missing_invitees(ev, [B, C]) == [C]
    assert mf.missing_invitees({"attendees": [{"email": B}, {"email": C}]}, [B, C]) == []


def test_chunk_moved_off_slot():
    slot = ("2026-11-17T00:00:00Z", "2026-11-17T00:30:00Z")
    still = [{"task_id": "t", "start": "2026-11-17T00:00:00Z", "end": "2026-11-17T01:00:00Z"}]
    moved = [{"task_id": "t", "start": "2026-11-17T02:00:00Z", "end": "2026-11-17T03:00:00Z"},
             {"task_id": "u", "start": "2026-11-17T00:00:00Z", "end": "2026-11-17T01:00:00Z"}]
    assert not mf.chunk_moved_off(still, "t", *slot)
    assert mf.chunk_moved_off(moved, "t", *slot)
    # a task dropped from the plan isn't "moved" (nothing proposed for it)
    assert not mf.chunk_moved_off([], "t", *slot)


def test_first_chunk_for_task_is_the_earliest():
    sched = [{"task_id": "t", "start": "2026-11-17T03:00:00Z", "end": "2026-11-17T04:00:00Z"},
             {"task_id": "t", "start": "2026-11-17T01:00:00Z", "end": "2026-11-17T02:00:00Z"},
             {"task_id": "u", "start": "2026-11-17T00:00:00Z", "end": "2026-11-17T01:00:00Z"}]
    assert mf.first_chunk(sched, "t")["start"] == "2026-11-17T01:00:00Z"
    assert mf.first_chunk(sched, "x") is None


def test_found_meeting_verdict():
    tasks = [
        {"id": "1", "source": {"kind": "mcp", "external_id": "ev1"}, "movable_verdict": None},
        {"id": "2", "source": {"kind": "meeting", "external_id": "ev1"},
         "movable_verdict": {"ok": False, "reason": "group_placed", "at": "x"}},
    ]
    assert mf.found_meeting_row(tasks, "ev1")["id"] == "2"
    assert mf.found_meeting_row(tasks, "ev2") is None
    assert mf.verdict_reason(mf.found_meeting_row(tasks, "ev1")) == "group_placed"
    assert mf.verdict_reason({"movable_verdict": None}) is None


def _tail_event(*messages: str) -> str:
    """One `wrangler tail --format json` event, pretty-printed as wrangler does."""
    return json.dumps({"outcome": "ok", "scriptName": "w",
                       "logs": [{"message": [m], "level": "log", "timestamp": 1} for m in messages],
                       "exceptions": []}, indent=2) + "\n"


def _fanout_line(leaves: int, rpc_failed: int, wall_ms: int = 900) -> str:
    return json.dumps({"msg": "meeting_find_fanout", "leaves": leaves, "rpc_failed": rpc_failed,
                       "wall_ms": wall_ms})


def test_fanout_summaries_parse_the_json_line_out_of_tail_events():
    text = (_tail_event('{"msg":"other","x":1}') + _tail_event("plain text log")
            + _tail_event(_fanout_line(2, 0, 812)))
    assert mf.fanout_summaries(text) == [{"msg": "meeting_find_fanout", "leaves": 2, "rpc_failed": 0,
                                          "wall_ms": 812}]


def test_fanout_summaries_ignore_lookalike_events_and_noise():
    text = ("wrangler banner, not json\n"
            + _tail_event(json.dumps({"msg": "meeting_find_fanout_degraded", "leaves": 2}))
            + _tail_event(json.dumps({"msg": "meeting_find", "leaves": 2}))
            + '{"truncated": ')
    assert mf.fanout_summaries(text) == []


def _find_line(waves: int, shared: int, optical: int = 2) -> str:
    return json.dumps({"msg": "meeting_find", "findId": "f", "attendees": 2, "optical": optical,
                       "options": 3, "certified": True, "waves": waves, "shared": shared})


def test_log_lines_pick_one_message_by_exact_name():
    text = _tail_event(_find_line(2, 1)) + _tail_event(_fanout_line(2, 0))
    assert [l["msg"] for l in mf.log_lines(text, "meeting_find")] == ["meeting_find"]
    assert [l["msg"] for l in mf.log_lines(text, "meeting_find_fanout")] == ["meeting_find_fanout"]


def test_wave_problem_passes_a_two_wave_find_over_one_shared_meeting():
    assert mf.wave_problem([json.loads(_find_line(2, 1))]) is None


def test_wave_problem_catches_a_single_wave_find():
    # The shared meeting wasn't matched or promoted: B was priced alongside A,
    # not after A's what-if, so the D12 second wave never ran.
    msg = mf.wave_problem([json.loads(_find_line(1, 0))])
    assert msg and "shared=0" in msg and "waves=1" in msg


def test_wave_problem_catches_a_shared_meeting_that_ran_one_wave():
    assert "waves=1" in mf.wave_problem([json.loads(_find_line(1, 1))])


def test_wave_problem_wants_exactly_one_find_line_with_int_fields():
    assert "not in the tail" in mf.wave_problem([])
    line = json.loads(_find_line(2, 1))
    assert "2 " in mf.wave_problem([line, line])
    assert mf.wave_problem([{"msg": "meeting_find"}]) is not None


@pytest.mark.parametrize("chunk_start, want", [
    # Mon 10:00 Sydney is Sunday in UTC: the weekday is read in A's tz.
    ("2026-11-15T23:00:00Z", "2026-11-16T23:00:00Z"),        # Mon -> Tue
    ("2026-11-19T14:15:00+11:00", "2026-11-20T14:15:00+11:00"),  # Thu -> Fri
    ("2026-11-19T22:00:00Z", "2026-11-18T22:00:00Z"),        # Fri 09:00 -> Thu (stays in the week)
    ("2026-11-22T09:00:00+11:00", "2026-11-21T09:00:00+11:00"),  # Sun -> Sat
])
def test_shared_meeting_start_is_a_day_off_the_chunk_in_the_same_local_week(chunk_start, want):
    got = mf.shared_meeting_start(chunk_start, "Australia/Sydney")
    assert mf.to_utc(got) == mf.to_utc(want)


def test_shared_meeting_title_carries_the_sentinel_so_the_no_titles_scan_covers_it():
    title = mf.shared_meeting_title("regsmoke-mf-gb-123")
    assert "regsmoke-mf-gb-123" in title and not title.startswith(mf.EVENT_PREFIX)


def test_sweepable_a_task_matches_the_shared_meeting_row_by_title():
    rows = [{"id": "1", "title": "regsmoke-mf-gb-1 shared", "source": {"kind": "meeting", "external_id": "e"}},
            {"id": "2", "title": "Real meeting", "source": {"kind": "meeting", "external_id": "x"}},
            {"id": "3", "title": None, "source": None}]
    assert [t["id"] for t in mf.run_rows_of_a(rows)] == ["1"]


def test_fanout_problem_passes_only_all_leaves_over_rpc():
    assert mf.fanout_problem([json.loads(_fanout_line(2, 0))], 2) is None


def test_fanout_problem_catches_every_leaf_degrading_in_process():
    # The answer is identical when every leaf fails over to in-process pricing,
    # so this is the only signal that fan-out is broken.
    msg = mf.fanout_problem([json.loads(_fanout_line(2, 2))], 2)
    assert msg and "rpc_failed" in msg and "2" in msg


def test_fanout_problem_catches_a_partial_failure_and_the_wrong_leaf_count():
    assert "rpc_failed" in mf.fanout_problem([json.loads(_fanout_line(2, 1))], 2)
    assert "leaves" in mf.fanout_problem([json.loads(_fanout_line(1, 0))], 2)
    assert "leaves" in mf.fanout_problem([json.loads(_fanout_line(0, 0))], 2)


def test_fanout_problem_wants_exactly_one_summary_line():
    assert "not in the tail" in mf.fanout_problem([], 2)
    line = json.loads(_fanout_line(2, 0))
    assert "2 " in mf.fanout_problem([line, line], 2)


def test_fanout_problem_flags_a_malformed_summary():
    assert mf.fanout_problem([{"msg": "meeting_find_fanout", "leaves": "2"}], 2) is not None


def test_find_timing_note_reports_both_finds_and_the_servers_wall():
    note = mf.find_timing_note(4.2, 3.15, {"leaves": 2, "rpc_failed": 0, "wall_ms": 812})
    assert "S1 find 4.20s" in note and "S7 find 3.15s" in note and "wall_ms=812" in note
    note = mf.find_timing_note(None, 3.0, None)
    assert "S1 find n/a" in note and "S7 find 3.00s" in note and "wall_ms" not in note
    assert mf.find_timing_note(2.5, None, None).startswith("S1 find 2.50s")


def test_exit_code_convention():
    R = smoke_lib.StepResult
    assert mf.exit_code([R("S1", True, 1.0), R("S7", True, 0.0, "SKIP: x")]) == 0
    assert mf.exit_code([R("S1", True, 1.0), R("S2", False, 0.0, "boom")]) == 1
    assert mf.exit_code([R("S7", True, 0.0, "SKIP: x")]) == 2
    assert mf.exit_code([]) == 2


def test_to_utc_handles_z_offset_and_naive():
    assert mf.to_utc("2026-11-17T00:00:00Z") == mf.to_utc("2026-11-17T11:00:00+11:00")
    assert mf.to_utc("2026-11-17T00:00:00") == mf.to_utc("2026-11-17T00:00:00.000Z")


# --- review fixes (rev-M11) ---------------------------------------------------

def test_freebusy_problem_flags_unreadable_and_busy_with_a_hint():
    ok = {B: {"busy": []}}
    assert mf.freebusy_problem(ok, B, "B") is None
    assert mf.freebusy_problem({B.upper(): {"busy": []}}, B, "B") is None
    unreadable = mf.freebusy_problem({B: {"errors": [{"reason": "notFound"}]}}, B, "B")
    assert unreadable and "share" in unreadable and B in unreadable
    assert "share" in mf.freebusy_problem({}, B, "B")
    busy = mf.freebusy_problem({B: {"busy": [{"start": "x", "end": "y"}]}}, B, "B")
    assert busy and "busy" in busy


def test_find_stamp_reads_the_private_optical_find_property():
    assert mf.find_stamp({"extendedProperties": {"private": {"optical_find": "f1"}}}) == "f1"
    assert mf.find_stamp({"extendedProperties": {"private": {}}}) is None
    assert mf.find_stamp({}) is None


def test_run_plan_hashes_picks_plans_made_since_start_covering_the_slot():
    started = "2026-11-10T00:00:00Z"
    slot = "2026-11-17T00:00:00Z"
    plans = [
        {"plan_hash": "new-covering", "created_at": "2026-11-10T00:05:00.000Z",
         "window": {"start": "2026-11-16T13:00:00Z", "end": "2026-11-23T13:00:00Z"}},
        {"plan_hash": "old-covering", "created_at": "2026-11-09T23:00:00Z",
         "window": {"start": "2026-11-16T13:00:00Z", "end": "2026-11-23T13:00:00Z"}},
        {"plan_hash": "new-other-week", "created_at": "2026-11-10T00:05:00Z",
         "window": {"start": "2026-11-23T13:00:00Z", "end": "2026-11-30T13:00:00Z"}},
        {"plan_hash": "no-window", "created_at": "2026-11-10T00:05:00Z", "window": None},
    ]
    assert mf.run_plan_hashes(plans, started, slot) == ["new-covering"]


def test_sentinel_started_at_recovers_the_first_runs_start_for_a_resume():
    assert mf.to_utc(mf.sentinel_started_at("regsmoke-mf-1763337600")) == mf.to_utc("2025-11-17T00:00:00Z")
    assert mf.sentinel_started_at("regsmoke-mf-junk") is None


# --- D6 (2026-11-12): every mode offboards C at S1 -------------------------

class _StopAfterOffboard(Exception):
    pass


class _FakeSession:
    def __init__(self, calls: list, status: int = 200):
        self.calls, self.status = calls, status

    def request(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs.get("json")))
        return types.SimpleNamespace(status_code=self.status, raise_for_status=lambda: None)


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_s1_offboards_c_for_every_provider(provider, monkeypatch, capsys):
    from datetime import date
    calls: list = []

    def stop(*_a, **_k):
        raise _StopAfterOffboard

    monkeypatch.setattr(mf, "ensure_shared", stop)
    fake = types.SimpleNamespace(
        sa=_FakeSession(calls), sb=_FakeSession([]), provider=provider,
        blank_monday=lambda: date(2026, 11, 16), st=mf.RunState(),
        fe=types.SimpleNamespace(c_email=C), cb=None, cc=None, ca=None,
        b_email=B, a_email="a@example.com",
    )
    with pytest.raises(_StopAfterOffboard):
        mf.Run.s1(fake)
    assert ("POST", "/admin/offboard", {"subject": C}) in calls
    assert f"re-mint {provider}:c afterwards" in capsys.readouterr().out




# --- self-sufficient free/busy sharing (B -> A) --------------------------------

class _FakeCal:
    """Owner and viewer in one: `readable` is what the viewer's freeBusy query
    sees of the owner; a freeBusyReader grant flips it after `lag` polls."""

    def __init__(self, readable: bool, lag: int = 0):
        self.readable = readable
        self.lag = lag
        self.grants: list[tuple[str, str]] = []

    def query_freebusy(self, emails, time_min, time_max):
        if not self.readable and self.grants:
            if self.lag == 0:
                self.readable = True
            else:
                self.lag -= 1
        e = emails[0]
        return {e: {"busy": []}} if self.readable else {e: {"errors": [{"reason": "notFound"}]}}

    def set_visibility(self, grantee, role, owner_label):
        self.grants.append((grantee, role))


def test_ensure_shared_leaves_an_existing_share_alone():
    cal = _FakeCal(readable=True)
    assert mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z") is False
    assert cal.grants == []


def test_ensure_shared_grants_and_waits_until_readable():
    cal = _FakeCal(readable=False, lag=2)
    granted = mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z",
                               interval=0)
    assert granted is True
    assert cal.grants == [("a@x", "freeBusyReader")]


def test_ensure_shared_fails_when_the_grant_never_propagates():
    class Never(_FakeCal):
        def query_freebusy(self, emails, time_min, time_max):
            return {emails[0]: {"errors": [{"reason": "notFound"}]}}
    cal = Never(readable=False)
    with pytest.raises(AssertionError, match="did not propagate"):
        mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z",
                         timeout=0, interval=0)


def test_sentinel_records_which_shares_the_run_granted():
    plain = mf.make_sentinel(1762500000, "")
    assert plain == "regsmoke-mf-1762500000"
    for grants in ("b", "c", "bc"):
        s = mf.make_sentinel(1762500000, grants)
        assert s.startswith("regsmoke-mf-") and s != plain
        assert mf.sentinel_grants(s) == grants
        # A --skip-to resume still recovers the first run's start.
        assert mf.sentinel_started_at(s) == mf.sentinel_started_at(plain)
    assert mf.sentinel_grants(plain) == ""


def test_env_reads_cs_direct_google_token_with_the_direct_client():
    fe = mf.FindEnv.from_environ(_env(C_GOOGLE_REFRESH="c-refresh-zz9", GOOGLE_DIRECT_CLIENT_ID="cid",
                                      GOOGLE_DIRECT_CLIENT_SECRET="c-secret-zz9"), "google")
    assert fe.c_google is not None
    assert (fe.c_google.refresh_token, fe.c_google.client_id,
            fe.c_google.client_secret) == ("c-refresh-zz9", "cid", "c-secret-zz9")
    assert "zz9" not in repr(fe)


def test_env_without_cs_token_has_no_direct_google_client():
    assert mf.FindEnv.from_environ(_env(), "google").c_google is None


def test_env_refuses_cs_token_without_the_direct_client():
    with pytest.raises(SystemExit, match="GOOGLE_DIRECT_CLIENT_ID"):
        mf.FindEnv.from_environ(_env(C_GOOGLE_REFRESH="cr"), "google")


def test_unreadable_c_hint_names_the_direct_login():
    msg = mf.freebusy_problem({}, "c@x", "C_EMAIL")
    assert "google-direct-login.py" in msg


def test_unreadable_c_hint_on_microsoft_names_the_tenant_sharing_default():
    msg = mf.freebusy_problem({}, "c@x", "C_EMAIL", provider="microsoft")
    assert "google-direct-login.py" not in msg
    assert "My Organization" in msg and "[microsoft].c" in msg


def test_env_microsoft_ignores_cs_google_token():
    # A Google token can't share a Microsoft C's free/busy: never build the
    # Google client in the Microsoft mode, even with the direct client set.
    fe = mf.FindEnv.from_environ(_env(CROSS_PROVIDER_EMAIL="g@example.com", C_GOOGLE_REFRESH="cr",
                                      GOOGLE_DIRECT_CLIENT_ID="cid", GOOGLE_DIRECT_CLIENT_SECRET="cs"),
                                 "microsoft")
    assert fe.c_google is None
    fe2 = mf.FindEnv.from_environ(_env(CROSS_PROVIDER_EMAIL="g@example.com", C_GOOGLE_REFRESH="cr"),
                                  "microsoft")
    assert fe2.c_google is None


def test_c_offboard_accepts_done_or_no_account():
    # 200: offboarded (or already was); 404 unknown_subject: C never had one.
    assert mf.c_offboard_problem(200, "c@x") is None
    assert mf.c_offboard_problem(404, "c@x") is None


def test_c_offboard_refusal_names_the_admin_requirement():
    msg = mf.c_offboard_problem(403, "c@x")
    assert msg is not None and "c@x" in msg and "admin" in msg
    assert mf.c_offboard_problem(409, "c@x") is not None


# --- provider-aware share propagation budget ---------------------------------

def _capture_poll(monkeypatch, result: bool) -> list[dict]:
    seen: list[dict] = []

    def fake(check, **kw):
        seen.append(kw)
        return result

    monkeypatch.setattr(smoke_lib, "poll_sharing", fake)
    return seen


@pytest.mark.parametrize("provider,budget", [("google", 120.0), ("microsoft", 600.0)])
def test_ensure_shared_waits_the_provider_budget(provider, budget, monkeypatch):
    seen = _capture_poll(monkeypatch, True)
    cal = _FakeCal(readable=False)
    assert mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z",
                            provider=provider) is True
    assert seen[0]["timeout"] == budget
    assert seen[0]["interval"] == smoke_lib.sharing_poll_interval(provider)


def test_ensure_shared_microsoft_failure_hint_is_not_google(monkeypatch):
    _capture_poll(monkeypatch, False)
    cal = _FakeCal(readable=False)
    with pytest.raises(AssertionError) as e:
        mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z",
                         provider="microsoft")
    msg = str(e.value)
    assert "did not propagate within 600s" in msg
    assert "Google" not in msg and "calendar.acls" not in msg
    assert "Exchange" in msg and "My Organization" in msg


def test_ensure_shared_google_failure_hint_keeps_calendar_acls(monkeypatch):
    _capture_poll(monkeypatch, False)
    cal = _FakeCal(readable=False)
    with pytest.raises(AssertionError, match="calendar.acls") as e:
        mf.ensure_shared(cal, cal, "b@x", "a@x", "B", "2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z")
    assert "within 120s" in str(e.value)


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_s1_shares_with_the_runs_provider(provider, monkeypatch):
    from datetime import date
    seen: list = []

    def stop(*_a, **kw):
        seen.append(kw.get("provider"))
        raise _StopAfterOffboard

    monkeypatch.setattr(mf, "ensure_shared", stop)
    fake = types.SimpleNamespace(
        sa=_FakeSession([]), sb=_FakeSession([]), provider=provider,
        blank_monday=lambda: date(2026, 11, 16), st=mf.RunState(),
        fe=types.SimpleNamespace(c_email=C), cb=None, cc=None, ca=None,
        b_email=B, a_email="a@example.com",
    )
    with pytest.raises(_StopAfterOffboard):
        mf.Run.s1(fake)
    assert seen == [provider]


# --- G14: group-cost moves, steps S9-S14 (internal design notes) ---

def test_group_steps_run_after_s8_in_plan_order():
    assert mf.STEP_ORDER[-6:] == ("S9", "S10", "S11", "S12", "S13", "S14")
    assert all(s in mf.STEP_DESC for s in mf.STEP_ORDER)
    # The book-202 resume points are unchanged: a group step never resumes.
    assert mf.RESUME_POINTS == ("S3", "S4", "S8")
    assert mf.steps_to_run("S8")[:2] == ["S8", "S9"]


@pytest.mark.parametrize("deployed, on", [
    ({"GROUP_COST_MOVES_ENABLED": "true", "OWNED_MEETINGS_ENABLED": "true"}, True),
    ({"GROUP_COST_MOVES_ENABLED": "true", "OWNED_MEETINGS_ENABLED": "false"}, False),
    ({"GROUP_COST_MOVES_ENABLED": "TRUE", "OWNED_MEETINGS_ENABLED": "true"}, False),
    ({"OWNED_MEETINGS_ENABLED": "true"}, False),
    ({}, False),
])
def test_group_posture_is_on_only_when_both_flags_are_exactly_true(deployed, on):
    got, note = mf.group_posture(deployed)
    assert got is on
    if not on:
        # The skip note names what is off, so the operator knows what to deploy.
        assert "GROUP_COST_MOVES_ENABLED" in note or "OWNED_MEETINGS_ENABLED" in note


def test_group_posture_off_note_names_the_var_and_its_value():
    _on, note = mf.group_posture({"GROUP_COST_MOVES_ENABLED": "false", "OWNED_MEETINGS_ENABLED": "true"})
    assert "GROUP_COST_MOVES_ENABLED" in note and "'false'" in note
    _on, note = mf.group_posture({"GROUP_COST_MOVES_ENABLED": "true"})
    assert "OWNED_MEETINGS_ENABLED" in note and "unset" in note


def _gm(**over) -> dict:
    line = {"msg": "group_move", "kind": "displaced", "subject_kind": "found", "outcome": "move",
            "reason": None, "attendees": 2, "optical": 1, "waves": 2, "certified": True,
            "reused": False, "wall_ms": 840, "trigger": "api"}
    line.update(over)
    return line


def test_fallback_reasons_mirror_the_worker_union():
    """FALLBACK_REASONS is the worker's GroupMoveFallbackReason union
    (group-moves/place.ts), as a set: a reason added there lands here too."""
    import re
    src = (BIN.parent / "worker/src/group-moves/place.ts").read_text()
    body = src.split("export type GroupMoveFallbackReason =", 1)[1].split(";", 1)[0]
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    union = set(re.findall(r'"([a-z_]+)"', body))
    assert "shortlist_infeasible" in union
    assert set(mf.FALLBACK_REASONS) == union


def test_group_move_line_shape_accepts_every_documented_outcome():
    assert mf.group_move_line_problem(_gm()) is None
    assert mf.group_move_line_problem(_gm(kind="fit", subject_kind="ordinary", outcome="hold",
                                          reason="stay_wins")) is None
    assert mf.group_move_line_problem(_gm(outcome="hold", kind="fit", reason="cooldown")) is None
    for reason in ("rate_limited", "wall_budget", "attendee_unreadable", "availability_read_failed",
                   "no_common_slot", "shortlist_infeasible", "organiser_unpriced",
                   "no_constraining_attendees", "error"):
        assert mf.group_move_line_problem(_gm(outcome="fallback", reason=reason)) is None, reason
    assert mf.group_move_line_problem(_gm(reused=True, trigger="webhook")) is None


@pytest.mark.parametrize("bad, needle", [
    ({"kind": "moved"}, "kind"),
    ({"subject_kind": "booked"}, "subject_kind"),
    ({"trigger": "admin"}, "trigger"),
    ({"attendees": "2"}, "attendees"),
    ({"wall_ms": True}, "wall_ms"),
    ({"certified": 1}, "certified"),
    ({"reused": "false"}, "reused"),
])
def test_group_move_line_shape_flags_a_wrong_field(bad, needle):
    problem = mf.group_move_line_problem(_gm(**bad))
    assert problem and needle in problem


def test_group_move_line_shape_flags_a_missing_field_and_a_title_or_address():
    line = _gm()
    del line["waves"]
    assert "waves" in mf.group_move_line_problem(line)
    # Counts and reasons only: an address, free text or a structure is a leak.
    assert "attendee" in mf.group_move_line_problem(_gm(attendee="b@example.com"))
    assert "note" in mf.group_move_line_problem(_gm(note="Team sync with the board about Q3 plans"))
    assert "detail" in mf.group_move_line_problem(_gm(detail={"title": "x"}))
    assert "ids" in mf.group_move_line_problem(_gm(ids=["a"]))


def test_group_move_line_shape_tolerates_new_counts_flags_and_codes_from_g8():
    # A field G8 adds later (a count, a flag, a short code) must not fail
    # every group step.
    assert mf.group_move_line_problem(_gm(capped=True, candidates=3, share=0.5, cap="per_resolve")) is None


def test_group_move_line_shape_leaves_outcome_and_reason_to_the_asserting_step():
    # A new outcome or reason on a line no step asserts on is not a failure.
    assert mf.group_move_line_problem(_gm(outcome="fallback", reason="per_resolve_cap")) is None
    assert mf.group_move_line_problem(_gm(outcome="deferred", reason=None)) is None


@pytest.mark.parametrize("line, kw", [
    (_gm(outcome="moved"), {"outcome": "move"}),
    (_gm(outcome="move", reason="stay_wins"), {"outcome": "move"}),
    (_gm(outcome="hold", reason="no_common_slot"), {"outcome": "hold", "reasons": ("stay_wins",)}),
    (_gm(outcome="fallback", reason="stay_wins"), {"outcome": "fallback", "reasons": ("no_common_slot",)}),
    (_gm(outcome="fallback", reason=None), {"outcome": "fallback", "reasons": ("no_common_slot",)}),
])
def test_the_asserting_step_checks_outcome_and_reason(line, kw):
    msg = mf.group_line_problem([line], "S", **kw)
    assert msg and "outcome" in msg and "reason" in msg


def test_the_asserting_step_ignores_a_new_reason_on_another_line():
    lines = [_gm(outcome="fallback", reason="per_resolve_cap", subject_kind="found"), _gm()]
    assert mf.group_line_problem(lines, "S10", outcome="move") is None


def _tail_at(ts: int, *messages) -> str:
    return json.dumps({"outcome": "ok", "scriptName": "w",
                       "logs": [{"message": [m], "level": "log", "timestamp": ts} for m in messages],
                       "exceptions": []}, indent=2) + "\n"


def test_log_lines_filter_by_the_log_entrys_timestamp():
    text = (_tail_at(1000, json.dumps(_gm(wall_ms=1))) + _tail_at(2000, json.dumps(_gm(wall_ms=2)))
            + _tail_at(3000, json.dumps(_gm(wall_ms=3))))
    assert [l["wall_ms"] for l in mf.log_lines(text, "group_move")] == [1, 2, 3]
    assert [l["wall_ms"] for l in mf.log_lines(text, "group_move", since_ms=1500)] == [2, 3]
    assert [l["wall_ms"] for l in mf.log_lines(text, "group_move", since_ms=1500, until_ms=2500)] == [2]


def test_pick_group_moves_filters_by_kind_subject_trigger_and_reuse():
    lines = [_gm(), _gm(subject_kind="ordinary"), _gm(trigger="webhook"), _gm(reused=True),
             _gm(kind="fit", subject_kind="ordinary", outcome="hold", reason="stay_wins")]
    assert len(mf.pick_group_moves(lines, kind="displaced", subject_kind="found")) == 3
    assert len(mf.pick_group_moves(lines, kind="displaced", subject_kind="found", trigger="api")) == 2
    assert len(mf.pick_group_moves(lines, kind="displaced", subject_kind="found", trigger="api",
                                   reused=False)) == 1
    assert len(mf.pick_group_moves(lines, kind="fit", subject_kind="ordinary")) == 1


def test_group_line_expectation_passes_on_a_match_and_names_what_was_seen():
    lines = [_gm(outcome="fallback", reason="attendee_unreadable")]
    assert mf.group_line_problem(lines, "S9", outcome="fallback",
                                 reasons=("attendee_unreadable", "no_constraining_attendees")) is None
    msg = mf.group_line_problem(lines, "S10", outcome="move")
    assert msg and "S10" in msg and "fallback" in msg and "attendee_unreadable" in msg
    assert "no group_move line" in mf.group_line_problem([], "S10", outcome="move")
    # A malformed line fails on its shape, whatever its outcome.
    assert "outcome" in mf.group_line_problem([_gm(outcome="moved")], "S10", outcome="move")


def _memo(**over) -> dict:
    memo = {"at": "2026-11-18T01:00:00.000Z", "kind": "displaced", "from": "2026-12-01T00:00:00.000Z",
            "to": "2026-12-01T03:00:00.000Z", "fingerprint": "ab12", "certified": True,
            "attendees": 2, "optical": 1}
    memo.update(over)
    return memo


def test_memo_shape_for_a_move_and_a_hold():
    assert mf.memo_problem(_memo(), kind="displaced", from_iso="2026-12-01T00:00:00Z",
                           to_iso="2026-12-01T03:00:00Z") is None
    hold = _memo(kind="fit", to="2026-12-01T00:00:00.000Z")
    assert mf.memo_problem(hold, kind="fit", from_iso="2026-12-01T00:00:00Z", hold=True) is None
    # committed_at / warned_fingerprint / recheck may be present (D1 read keeps recheck).
    assert mf.memo_problem(_memo(committed_at="2026-11-18T02:00:00Z", warned_fingerprint="ff",
                                 recheck=[{"p": "x", "busy": []}]),
                           kind="displaced", from_iso="2026-12-01T00:00:00Z") is None


@pytest.mark.parametrize("memo, kw, needle", [
    (None, {}, "no group_placement"),
    (_memo(kind="fit"), {}, "kind"),
    (_memo(**{"from": "2026-12-02T00:00:00Z"}), {}, "from"),
    (_memo(to="2026-12-01T00:00:00Z"), {}, "to"),
    (_memo(), {"to_iso": "2026-12-01T05:00:00Z"}, "to"),
    (_memo(), {"hold": True}, "to"),
    (_memo(fingerprint=""), {}, "fingerprint"),
    (_memo(at="yesterday"), {}, "at"),
    (_memo(certified="yes"), {}, "certified"),
    (_memo(optical=None), {}, "optical"),
    (_memo(committed_at="soon"), {}, "committed_at"),
])
def test_memo_shape_flags_each_wrong_field(memo, kw, needle):
    problem = mf.memo_problem(memo, kind="displaced", from_iso="2026-12-01T00:00:00Z", **kw)
    assert problem and needle in problem


def test_clash_warning_is_the_exact_title_code_pair():
    title = "[mf-smoke] clash smoke regsmoke-mf-1"
    assert mf.clash_warning(title) == f"{title}: unresolved_clash"
    assert mf.has_clash_warning([f"{title}: unresolved_clash"], title)
    assert not mf.has_clash_warning([f"{title}: attendee_availability_unknown"], title)
    assert not mf.has_clash_warning(["Other: unresolved_clash"], title)
    assert not mf.has_clash_warning([], title)
    assert not mf.has_clash_warning(None, title)


def test_clash_notice_needs_the_words_and_the_meetings_title():
    title = "[mf-smoke] clash smoke regsmoke-mf-1"
    assert mf.is_clash_notice("Unresolved clash: [mf-smoke] clash smoke regsmoke-mf-1", [])
    assert mf.is_clash_notice_for("Your week", [("text/html", f"<p>{title}</p><p>An unresolved clash</p>")], title)
    assert not mf.is_clash_notice_for("Review a proposed plan", [("text/plain", title)], title)
    assert not mf.is_clash_notice_for("Unresolved clash", [("text/plain", "Other meeting")], title)


def test_count_clash_notices_counts_one_per_message():
    title = "M regsmoke-mf-1"
    msgs = [("Unresolved clash", [("text/plain", title)]),
            ("Unresolved clash", [("text/plain", title), ("text/html", title)]),
            ("Review a proposed plan", [("text/plain", title)])]
    assert mf.count_clash_notices(msgs, title) == 2


def test_week_window_is_the_local_week_in_utc_across_a_dst_change():
    from datetime import date
    # Sydney leaves DST on 2027-04-04 (Sun): the week starts at +11 and ends at +10.
    start, end = mf.week_window(date(2027, 3, 29), "Australia/Sydney")
    assert start == "2027-03-28T13:00:00Z" and end == "2027-04-04T14:00:00Z"


def test_local_slot_is_a_wall_clock_time_on_a_day_of_the_week():
    from datetime import date
    s, e = mf.local_slot(date(2026, 11, 30), 1, 10, 0, 30, "Australia/Sydney")
    assert (s, e) == ("2026-11-30T23:00:00Z", "2026-11-30T23:30:00Z")  # Tue 10:00 +11


def test_blocker_spans_cover_the_week_except_the_kept_slot():
    ws, we = "2026-11-29T13:00:00Z", "2026-12-06T13:00:00Z"
    spans = mf.blocker_spans(ws, we, "2026-12-01T23:00:00Z", "2026-12-02T00:00:00Z")
    assert spans == [(ws, "2026-12-01T23:00:00Z"), ("2026-12-02T00:00:00Z", we)]
    # A kept slot at an edge leaves one span; nothing ever overlaps it.
    assert mf.blocker_spans(ws, we, ws, "2026-11-29T14:00:00Z") == [("2026-11-29T14:00:00Z", we)]
    assert mf.blocker_spans(ws, we, "2026-12-06T12:00:00Z", we) == [(ws, "2026-12-06T12:00:00Z")]


def test_moved_start_reports_a_different_start_only():
    sched = [{"task_id": "m", "chunk_id": "m#0", "start": "2026-12-01T03:00:00.000Z", "end": "x"}]
    assert mf.moved_start(sched, "m", "2026-12-01T00:00:00Z") == "2026-12-01T03:00:00.000Z"
    assert mf.moved_start(sched, "m", "2026-12-01T14:00:00+11:00") is None  # same instant
    assert mf.moved_start([], "m", "2026-12-01T00:00:00Z") is None        # frozen: no chunk


def test_must_fit_task_body_pins_one_wall_clock_window_hard():
    from datetime import date
    body = mf.must_fit_task_body("regsmoke-mf-gb-1 S12 A", "regsmoke-mf-x-s12a-1", date(2026, 11, 30),
                                 "tue", "10:30", "11:00", 30, 100, "Australia/Sydney")
    assert body["title"] == "regsmoke-mf-gb-1 S12 A"
    assert body["source"] == {"kind": "mcp", "external_id": "regsmoke-mf-x-s12a-1"}
    assert body["duration_minutes"] == 30 and body["priority"] == 100
    assert body["earliest_start"] == "2026-11-30T00:00"
    assert body["preferred_windows"] == [{"days": ["tue"], "start": "10:30", "end": "11:00", "hard": True,
                                          "tz": "Australia/Sydney"}]
    # Cleanup finds it: B's tasks by the external_id prefix, A's by the title.
    assert body["source"]["external_id"].startswith(f"{mf.TASK_PREFIX}-")
    assert mf.run_rows_of_a([{"id": "t", **body}])


def test_extra_task_ids_never_resume_as_the_runs_sentinel():
    assert mf.is_run_sentinel("regsmoke-mf-1763337600")
    assert mf.is_run_sentinel("regsmoke-mf-gbc-1763337600")
    assert not mf.is_run_sentinel("regsmoke-mf-x-s11-1763337600")
    assert not mf.is_run_sentinel("regsmoke-mf-gb-1763337600 S11")


def test_attendees_problem_wants_b_and_c_and_never_the_organiser():
    assert mf.attendees_problem({"meeting_attendees": ["B@Example.com", "c@example.com"]},
                                ["b@example.com", "c@example.com"], "a@example.com") is None
    assert "c@example.com" in mf.attendees_problem({"meeting_attendees": ["b@example.com"]},
                                                   ["b@example.com", "c@example.com"], "a@example.com")
    assert "organiser" in mf.attendees_problem(
        {"meeting_attendees": ["b@example.com", "A@example.com"]}, ["b@example.com"], "a@example.com")
    assert "meeting_attendees" in mf.attendees_problem({}, ["b@example.com"], "a@example.com")
    # G22: the sync stores the list only with GROUP_COST_MOVES_ENABLED on.
    assert "GROUP_COST_MOVES_ENABLED" in mf.attendees_problem({}, ["b@example.com"], "a@example.com")


def test_audit_sql_counts_group_rows_by_action_since_an_instant():
    sql = mf.group_audit_sql("a@example.com", "2026-11-18T01:00:00.000Z")
    assert "FROM audit_log" in sql and "'group_move'" in sql and "'group_move_attendee_read'" in sql
    assert "'a@example.com'" in sql and "created_at >= '2026-11-18T01:00:00.000Z'" in sql
    assert "GROUP BY action" in sql
    rows = [{"action": "group_move", "n": 1}, {"action": "group_move_attendee_read", "n": "3"}]
    assert mf.audit_counts(rows) == {"group_move": 1, "group_move_attendee_read": 3}
    assert mf.audit_counts([]) == {"group_move": 0, "group_move_attendee_read": 0}


def test_named_log_entries_count_console_warn_and_json_lines():
    warn = json.dumps({"outcome": "ok", "logs": [
        {"message": ["commit_group_move_stale", {"taskId": "t", "reason": "busy"}], "level": "warn",
         "timestamp": 2000},
        {"message": [json.dumps({"msg": "commit_group_move_stale", "taskId": "u", "reason": "no_snapshot"})],
         "level": "log", "timestamp": 2100},
        {"message": ["commit_group_move_stale_other", {}], "level": "warn", "timestamp": 2200},
    ]})
    got = mf.named_log_entries(warn, "commit_group_move_stale")
    assert [g["reason"] for g in got] == ["busy", "no_snapshot"]
    assert mf.named_log_entries(warn, "commit_group_move_stale", since_ms=2050) == [
        {"msg": "commit_group_move_stale", "taskId": "u", "reason": "no_snapshot"}]


def test_run_rows_of_a_includes_the_runs_booked_and_rebooked_events():
    rows = [{"id": "1", "title": "[mf-smoke] clash smoke regsmoke-mf-1"},
            {"id": "2", "title": "[mf-smoke] meeting-find smoke"},
            {"id": "3", "title": "Team sync"}]
    assert [t["id"] for t in mf.run_rows_of_a(rows)] == ["1", "2"]


def test_rediscover_picks_the_s3_booking_not_a_group_steps_event():
    assert mf.is_s3_booking({"summary": mf.BOOK_TITLE})
    assert not mf.is_s3_booking({"summary": f"{mf.EVENT_PREFIX} clash smoke regsmoke-mf-1"})
    assert not mf.is_s3_booking({"summary": f"{mf.EVENT_PREFIX} S11 fill"})


def test_sweep_ranges_cover_every_week_the_run_used():
    from datetime import date
    st = mf.RunState(sweep_from="2026-11-23T00:00:00Z", sweep_to="2026-11-30T00:00:00Z")
    st.extra_mondays = [date(2026, 12, 7), date(2026, 12, 21)]
    assert mf.sweep_ranges(st) == [
        ("2026-11-23T00:00:00Z", "2026-11-30T00:00:00Z"),
        ("2026-12-06T00:00:00Z", "2026-12-15T00:00:00Z"),
        ("2026-12-20T00:00:00Z", "2026-12-29T00:00:00Z"),
    ]


def test_plan_anchors_name_one_instant_per_run_week():
    from datetime import date
    st = mf.RunState(slot=("2026-11-24T23:00:00Z", "2026-11-24T23:30:00Z"))
    st.extra_mondays = [date(2026, 12, 7)]
    assert mf.plan_anchors(st, "Australia/Sydney") == ["2026-11-24T23:00:00Z", "2026-12-08T01:00:00Z"]


# --- G14: live group steps, gated (fakes; no network) --------------------------

def _group_fake(**over):
    st = mf.RunState()
    st.group_on, st.group_note, st.group_error = True, "", None
    fake = types.SimpleNamespace(st=st, provider="google", args=types.SimpleNamespace(no_tail=True))
    for k, v in over.items():
        setattr(fake, k, v)
    fake.group_gate = lambda: mf.Run.group_gate(fake)
    return fake


@pytest.mark.parametrize("step", ["s9", "s10", "s11", "s12", "s13", "s14"])
def test_group_steps_skip_with_the_flag_note_when_the_deploy_has_it_off(step):
    fake = _group_fake()
    fake.st.group_on, fake.st.group_note = False, "GROUP_COST_MOVES_ENABLED is 'false' on the deployment"
    with pytest.raises(smoke_lib.Skip, match="GROUP_COST_MOVES_ENABLED"):
        getattr(mf.Run, step)(fake)


@pytest.mark.parametrize("step", ["s9", "s14"])
def test_group_steps_fail_when_the_posture_could_not_be_read(step):
    fake = _group_fake()
    fake.st.group_on, fake.st.group_error = None, "could not read the deployed settings: HTTP 403"
    with pytest.raises(AssertionError, match="HTTP 403"):
        getattr(mf.Run, step)(fake)


@pytest.mark.parametrize("step", ["s9", "s11", "s14"])
def test_group_steps_skip_while_book_awaits_confirmation(step):
    fake = _group_fake()
    fake.st.awaiting = True
    with pytest.raises(smoke_lib.Skip, match="S3"):
        getattr(mf.Run, step)(fake)


def test_s9_skips_on_microsoft():
    fake = _group_fake(provider="microsoft")
    with pytest.raises(smoke_lib.Skip, match="Google only"):
        mf.Run.s9(fake)


def test_s9_toggles_only_a_share_the_run_made():
    fake = _group_fake()
    fake.st.event_id, fake.st.slot, fake.st.grants = "ev", ("2026-12-01T00:00:00Z", "2026-12-01T00:30:00Z"), "c"
    with pytest.raises(smoke_lib.Skip, match="pre-existed"):
        mf.Run.s9(fake)


def test_group_posture_unknown_without_a_cloudflare_token():
    st = mf.RunState()
    mf.read_group_posture(st, {}, "dev")
    assert st.group_on is False and "CLOUDFLARE_API_TOKEN" in st.group_note and st.group_error is None


def test_group_posture_read_failure_is_recorded_not_raised(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("could not read the deployed settings for w: HTTP 403")
    monkeypatch.setattr(smoke_lib, "fetch_deployed_vars", boom)
    st = mf.RunState()
    mf.read_group_posture(st, {"CLOUDFLARE_API_TOKEN": "t"}, "dev")
    assert st.group_on is None and "HTTP 403" in st.group_error


def test_group_posture_read_uses_the_wrangler_envs_script(monkeypatch):
    seen = {}

    def fake(account, script, token, **_k):
        seen.update(account=account, script=script, token=token)
        return {"GROUP_COST_MOVES_ENABLED": "true", "OWNED_MEETINGS_ENABLED": "true"}
    monkeypatch.setattr(smoke_lib, "fetch_deployed_vars", fake)
    st = mf.RunState()
    mf.read_group_posture(st, {"CLOUDFLARE_API_TOKEN": "tok"}, "ms")
    assert st.group_on is True
    assert seen == {"account": smoke_lib.DEFAULT_ACCOUNT_ID, "script": smoke_lib.script_name_for("ms"),
                    "token": "tok"}


# --- SMOKE_TARGET=local (bin/local-smoke.py blanks CLOUDFLARE_API_TOKEN) ------

LOCAL_ENV = {"SMOKE_TARGET": "local"}


def test_group_posture_under_local_reads_the_launchers_vars_without_a_token(monkeypatch):
    """local-smoke blanks CLOUDFLARE_API_TOKEN, so the token-less skip would
    skip S9-S14 on every local run: the posture is the launcher's
    /__local/vars (fetch_deployed_vars's local branch), as engine-smoke reads it."""
    seen = {}

    def fake(account, script, token, **k):
        seen.update(k)
        return {"GROUP_COST_MOVES_ENABLED": "true", "OWNED_MEETINGS_ENABLED": "true"}
    monkeypatch.setattr(smoke_lib, "fetch_deployed_vars", fake)
    st = mf.RunState()
    mf.read_group_posture(st, LOCAL_ENV, "local")
    assert (st.group_on, st.group_error) == (True, None)
    assert seen.get("environ") is LOCAL_ENV


def test_group_posture_under_local_off_and_unreadable(monkeypatch):
    monkeypatch.setattr(smoke_lib, "fetch_deployed_vars",
                        lambda *_a, **_k: {"GROUP_COST_MOVES_ENABLED": "false", "OWNED_MEETINGS_ENABLED": "true"})
    st = mf.RunState()
    mf.read_group_posture(st, LOCAL_ENV, "local")
    assert st.group_on is False and "GROUP_COST_MOVES_ENABLED is 'false'" in st.group_note

    def boom(*_a, **_k):
        raise RuntimeError("GET http://127.0.0.1:1/__local/vars answered 502")
    monkeypatch.setattr(smoke_lib, "fetch_deployed_vars", boom)
    st = mf.RunState()
    mf.read_group_posture(st, LOCAL_ENV, "local")
    assert st.group_on is None and "502" in st.group_error


def test_group_tail_under_local_is_the_launchers_sink_not_wrangler(monkeypatch, tmp_path):
    """The group steps' tail must be open_tail's: under SMOKE_TARGET=local a
    `wrangler tail` would reach Cloudflare (and see nothing of the local worker)."""
    started = []

    class NoWrangler:
        def __init__(self, *_a, **_k):
            started.append("wrangler tail")

        def start(self, **_k):
            pass
    monkeypatch.setattr(mf, "TailCapture", NoWrangler)
    monkeypatch.setattr(smoke_lib, "is_local_target", lambda *_a, **_k: True)
    monkeypatch.setattr(smoke_lib, "local_log_sink", lambda *_a, **_k: tmp_path / "sink.jsonl")
    fake = types.SimpleNamespace(args=types.SimpleNamespace(no_tail=False, wrangler_env="local"),
                                 group_tail=None, sa=types.SimpleNamespace(request=lambda *_a, **_k: None))
    tail = mf.Run.ensure_group_tail(fake)
    assert started == [] and isinstance(tail, smoke_lib.LocalLogTail) and fake.group_tail is tail


def test_group_d1_under_local_needs_no_cloudflare_token(monkeypatch):
    """S10's audit checks and the memo fallback read the local stack's D1
    (wrangler d1 --local), which needs no CLOUDFLARE_API_TOKEN."""
    d1 = object()
    seen = []
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.setattr(smoke_lib, "is_local_target", lambda *_a, **_k: True)
    monkeypatch.setattr(smoke_lib, "d1_for_db_id", lambda db_id, root: seen.append(db_id) or d1)
    fake = types.SimpleNamespace(_d1=None, _d1_tried=False, fe=types.SimpleNamespace(db_id="local"))
    assert mf.Run.d1(fake) is d1 and seen == ["local"]


def test_group_d1_live_still_needs_the_token(monkeypatch):
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.setattr(smoke_lib, "is_local_target", lambda *_a, **_k: False)
    monkeypatch.setattr(smoke_lib, "d1_for_db_id", lambda *_a: pytest.fail("no D1 without a token on a live target"))
    fake = types.SimpleNamespace(_d1=None, _d1_tried=False, fe=types.SimpleNamespace(db_id="x"))
    assert mf.Run.d1(fake) is None


class _RecCal:
    """A calendar that records list ranges and deletes; every range holds one
    run event and one stranger's."""

    def __init__(self, summaries):
        self.listed: list[tuple[str, str]] = []
        self.deleted: list[str] = []
        self.summaries = summaries

    def list_events(self, lo, hi):
        self.listed.append((lo, hi))
        return [{"id": f"{s}@{lo}", "summary": s} for s in self.summaries]

    def delete_event(self, event_id, send_updates=None):
        self.deleted.append(event_id)

    def set_visibility(self, *_a):
        pass


class _RecSched:
    def __init__(self, tasks=None, plans=None):
        self.calls: list[tuple[str, str]] = []
        self.tasks, self.plans = tasks or [], plans or []

    def request(self, method, path, **_k):
        self.calls.append((method, path))
        body = {"tasks": self.tasks} if path == "/v1/tasks" else {"plans": self.plans}
        return types.SimpleNamespace(status_code=200, json=lambda: body, raise_for_status=lambda: None)


def test_cleanup_removes_every_group_event_and_sweeps_every_run_week():
    from datetime import date
    st = mf.RunState(sweep_from="2026-11-23T00:00:00Z", sweep_to="2026-11-30T00:00:00Z",
                     slot=("2026-11-24T23:00:00Z", "2026-11-24T23:30:00Z"), tz="Australia/Sydney")
    st.extra_mondays = [date(2026, 12, 7)]
    st.a_events = ["blocker-1", "booked-2"]
    ca = _RecCal(["[mf-smoke] S11 fill", "Team sync"])
    cb = _RecCal(["regsmoke-mf-gb-1 S11", "Dentist"])
    plans = [{"plan_hash": "w2", "created_at": "2026-11-18T05:00:00Z",
              "window": {"start": "2026-12-06T13:00:00Z", "end": "2026-12-13T13:00:00Z"}}]
    sa = _RecSched(tasks=[{"id": "ta", "title": "regsmoke-mf-gb-1 S12 A"}, {"id": "tx", "title": "Mine"}],
                   plans=plans)
    sb = _RecSched(tasks=[{"id": "tb", "source": {"external_id": "regsmoke-mf-x-s12b-1"}}])
    st.started_at = "2026-11-18T00:00:00Z"
    fake = types.SimpleNamespace(st=st, ca=ca, cb=cb, cc=None, sa=sa, sb=sb, a_email="a@example.com")
    left = mf.Run.cleanup(fake)
    assert left == []
    assert {"blocker-1", "booked-2"} <= set(ca.deleted)
    # Both weeks swept on both calendars; strangers' events never touched.
    assert {r for r in ca.listed} >= set(mf.sweep_ranges(st))
    assert {r for r in cb.listed} >= set(mf.sweep_ranges(st))
    assert not any(d.startswith("Team sync") for d in ca.deleted)
    assert not any(d.startswith("Dentist") for d in cb.deleted)
    assert ("DELETE", "/v1/tasks/ta") in sa.calls and ("DELETE", "/v1/tasks/tx") not in sa.calls
    assert ("DELETE", "/v1/tasks/tb") in sb.calls
    # The extra week's pending plan is the run's to delete.
    assert ("DELETE", "/v1/plans/w2") in sa.calls


def test_close_stops_the_group_tail():
    stopped = []
    tail = types.SimpleNamespace(stop=lambda: stopped.append(True))
    fake = types.SimpleNamespace(ca=None, cb=None, cc=None, sa=None, sb=None, group_tail=tail)
    mf.Run.close(fake)
    assert stopped == [True] and fake.group_tail is None


def test_every_step_label_runs_its_own_method():
    run = types.SimpleNamespace(**{f"s{n}": f"fn-s{n}" for n in range(1, 15)})
    fns = mf.step_functions(run)
    assert set(fns) == set(mf.STEP_ORDER)
    assert all(fns[label] == f"fn-{label.lower()}" for label in mf.STEP_ORDER)


# --- G8 landed (3f785886): the first API resolve may reuse the settle's decision ---

def test_reused_line_shape_matches_g8s_reuse_log():
    # orchestrate.ts logReuse: reused:true, waves:0, wall_ms:0; a hold has a
    # null reason, a remembered clash is fallback no_common_slot.
    assert mf.group_move_line_problem(_gm(reused=True, waves=0, wall_ms=0)) is None
    assert mf.group_move_line_problem(_gm(kind="fit", subject_kind="ordinary", outcome="hold", reason=None,
                                          reused=True, waves=0, wall_ms=0)) is None


def test_first_resolve_accepts_a_reuse_of_the_webhooks_fresh_decision():
    webhook = _gm(kind="fit", subject_kind="ordinary", outcome="hold", reason="stay_wins", trigger="webhook")
    api = _gm(kind="fit", subject_kind="ordinary", outcome="hold", reason=None, reused=True, waves=0, wall_ms=0)
    assert mf.first_resolve_problem([webhook, api], [api], "S12", kind="fit", subject_kind="ordinary",
                                    outcome="hold", reasons=("stay_wins",)) is None


def test_first_resolve_accepts_a_fresh_api_decision():
    api = _gm(subject_kind="ordinary")
    assert mf.first_resolve_problem([api], [api], "S11", kind="displaced", subject_kind="ordinary",
                                    outcome="move") is None


def test_first_resolve_needs_a_fresh_decision_in_the_steps_window():
    api = _gm(reused=True, waves=0, wall_ms=0)
    msg = mf.first_resolve_problem([api], [api], "S10", kind="displaced", subject_kind="found", outcome="move")
    assert msg and "S10" in msg and "no group_move line" in msg


def test_first_resolve_needs_the_api_resolve_to_carry_the_decision():
    webhook = _gm(trigger="webhook")
    api = _gm(outcome="fallback", reason="per_resolve_cap")
    msg = mf.first_resolve_problem([webhook, api], [api], "S10", kind="displaced", subject_kind="found",
                                   outcome="move")
    assert msg and "per_resolve_cap" in msg


def test_first_resolve_refuses_a_reused_hold_that_carries_a_fresh_reason_elsewhere():
    # A reused hold logs reason null; a fresh fallback on the API line is not a hold.
    webhook = _gm(kind="fit", subject_kind="ordinary", outcome="hold", reason="stay_wins", trigger="webhook")
    api = _gm(kind="fit", subject_kind="ordinary", outcome="fallback", reason="wall_budget")
    assert mf.first_resolve_problem([webhook, api], [api], "S12", kind="fit", subject_kind="ordinary",
                                    outcome="hold", reasons=("stay_wins",)) is not None


# --- What a green run destroys (bin/local-smoke.py's cleanup diff, card N1) ---

MODES = {"default": lambda p: ["--provider", p], "fanout": lambda p: ["--provider", p, "--fanout"]}


def _green_run_findings(c: dict, provider: str, mode: str) -> list[str]:
    """What a green meeting-find run leaves behind on the local stack, both
    providers and both modes (the same set), recorded from live local runs
    with S9-S14 on (they restore B's share and remove what they seed, so
    they add nothing): S1's admin offboard of C (so the find sees a calendar-only attendee)
    deactivates C's users row and removes C's credential, calendar_sync row
    and Optical sessions, so C's bearer is dead (re-mint C)."""
    cc = c["c"]
    return [f"d1:users:changed:{cc}", f"d1:calendar_sync:removed:{cc}/primary",
            f"d1:identity_tokens:removed:{cc}", f"d1:oauth_tokens:removed:{cc}/smoke-cli/access",
            f"d1:oauth_tokens:removed:{cc}/smoke-cli/refresh", f"bearer:whoami:removed:{cc}/C_BEARER"]


def _strays(c: dict) -> list[str]:
    return [f"d1:users:removed:{c['c']}", f"bearer:whoami:removed:{c['b']}/B_BEARER",
            f"d1:identity_tokens:removed:{c['b']}", f"bearer:whoami:removed:{c['a']}/A_BEARER",
            f"d1:tasks:removed:{c['c']}", f"d1:oauth_tokens:removed:{c['a']}/smoke-cli/access"]

ls = _load("local_smoke_for_meeting_find_test", "local-smoke.py")
PROVIDERS = ("google", "microsoft")
RUNS = [(p, m) for p in PROVIDERS for m in MODES]


def _declared(provider: str, mode: str) -> tuple[str, ...]:
    """What bin/local-smoke.py excuses for this run: the harness's scoped
    declaration for the run's provider and argv."""
    return ls.harness_destroys(BIN / "meeting-find-smoke.py", provider, MODES[mode](provider))


def _split(provider: str, mode: str, keys: list[str]):
    return ls.split_expected([ls.Finding(k) for k in keys], _declared(provider, mode), ls.Cast.load(), provider)


@pytest.mark.parametrize("provider,mode", RUNS)
def test_meeting_find_declares_exactly_what_a_green_run_destroys(provider, mode):
    c = ls.Cast.load().of(provider)
    keys = _green_run_findings(c, provider, mode)
    leaks, expected = _split(provider, mode, keys)
    assert leaks == [] and len(expected) == len(keys)
    # Exact: no glob, so a stray finding is never excused.
    assert not any(set("*?[]") & set(p) for p in _declared(provider, mode))
    for stray in _strays(c):
        assert _split(provider, mode, [stray])[0], stray


@pytest.mark.parametrize("provider,mode", RUNS)
def test_meeting_find_every_declared_destroy_is_used_by_its_run(provider, mode):
    """A declared pattern no green run of this provider and mode produces
    would silently excuse a future leak there."""
    keys = [ls.Finding(k) for k in _green_run_findings(ls.Cast.load().of(provider), provider, mode)]
    unused = [p for p in _declared(provider, mode)
              if not ls.split_expected(keys, (p,), ls.Cast.load(), provider)[1]]
    assert unused == []


# --- The mutation table (bin/local-suites.toml [[mutate]], card Q3) -----------

def test_a_revoke_that_keeps_granting_turns_s9_red():
    """S9 must see B's revoke land before it judges the found meeting (no
    resolve may decide with B readable): with the fake's revocation_lag far
    past S9's wait, A still reads B, and S9 must go red rather than judge a
    resolve that could read B. Google only: S9 skips on Microsoft."""
    rows = [r for r in ls.load_mutations() if r.spec.name == "meeting-find-smoke.py" and r.step == "S9"]
    assert len(rows) == 1
    r = rows[0]
    assert list(r.spec.providers) == ["google"]
    assert (r.expect, r.gap) == ("fail", "")
    quirks = [json.loads(q) for q in r.spec.quirks]
    assert [q["name"] for q in quirks] == ["revocation_lag"]
    # Far past the reads S9's wait makes (one per poll interval until the timeout).
    polls = smoke_lib.sharing_propagation_timeout("google") / smoke_lib.sharing_poll_interval("google")
    assert quirks[0]["params"]["calls"] > 10 * polls


# --- Tail delivery lag: a step waits for its lines (live S11, 2026-11-20) ------

class _Clock:
    """A fake monotonic clock: sleep() advances it, nothing really waits."""
    def __init__(self):
        self.now = 0.0
        self.slept: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, s: float) -> None:
        self.slept.append(s)
        self.now += s

    def time(self) -> float:
        return 1_700_000_000.0 + self.now


class _LaggyTail:
    """A tail whose reads show `text` only from read number `reveal_at` on
    (live `wrangler tail` delivery lags the invocation, a DO's most)."""
    def __init__(self, text: str, reveal_at: int):
        self.text_ready, self.reveal_at, self.reads, self.stopped = text, reveal_at, 0, False

    def read(self) -> str:
        self.reads += 1
        return self.text_ready if self.reads >= self.reveal_at else ""

    def stop(self) -> str:
        self.stopped = True
        return self.read()


# The two lines Workers Observability showed for the live S11 that failed:
# both a move, neither with a "reason" key (observability drops nulls).
_S11_WEBHOOK = {"msg": "group_move", "kind": "displaced", "subject_kind": "ordinary", "outcome": "move",
                "trigger": "webhook", "reused": False, "certified": True, "attendees": 1, "optical": 1,
                "waves": 1, "wall_ms": 2470}
_S11_API = {**_S11_WEBHOOK, "trigger": "api", "reused": True, "waves": 0, "wall_ms": 0}


def _has_find_line(text: str) -> bool:
    return bool(mf.log_lines(text, mf.FIND_EVENT))


def test_await_tail_rereads_until_the_steps_lines_arrive():
    clock = _Clock()
    tail = _LaggyTail(_tail_event(_find_line(2, 1)), reveal_at=4)
    text = mf.await_tail(tail.read, _has_find_line, sleep=clock.sleep, clock=clock.monotonic)
    assert _has_find_line(text) and tail.reads == 4
    # The initial flush, then a poll per empty read; well inside the deadline.
    assert clock.slept[0] == mf.TAIL_FLUSH_S and clock.now < mf.TAIL_WAIT_S


def test_await_tail_returns_at_once_when_the_first_read_has_the_lines():
    clock = _Clock()
    tail = _LaggyTail(_tail_event(_find_line(2, 1)), reveal_at=1)
    mf.await_tail(tail.read, _has_find_line, sleep=clock.sleep, clock=clock.monotonic)
    assert tail.reads == 1 and clock.slept == [mf.TAIL_FLUSH_S]


def test_await_tail_gives_up_at_the_deadline_with_the_last_read():
    """Lines that never come: the step evaluates what the tail holds then,
    and its failure message is as precise as before."""
    clock = _Clock()
    tail = _LaggyTail(_tail_event(_find_line(2, 1)), reveal_at=10_000)
    text = mf.await_tail(tail.read, _has_find_line, sleep=clock.sleep, clock=clock.monotonic)
    assert text == "" and tail.reads >= 2
    assert mf.TAIL_WAIT_S <= clock.now <= mf.TAIL_WAIT_S + mf.TAIL_POLL_S
    assert "not in the tail" in mf.wave_problem(mf.log_lines(text, mf.FIND_EVENT))


def test_await_tail_waits_out_the_window_for_a_nothing_logged_check():
    """A check that wants NO line (S13: no commit_group_move_stale) never
    settles early: it waits the whole window, then passes on an empty tail."""
    clock = _Clock()
    tail = _LaggyTail("", reveal_at=1)
    text = mf.await_tail(tail.read, mf.tail_never_settles, sleep=clock.sleep, clock=clock.monotonic)
    assert clock.now >= mf.TAIL_WAIT_S
    assert mf.named_log_entries(text, mf.STALE_EVENT) == []


def test_tail_wait_outlasts_the_flush():
    assert mf.TAIL_WAIT_S > mf.TAIL_FLUSH_S > 0 and 0 < mf.TAIL_POLL_S < mf.TAIL_WAIT_S


def test_group_tail_text_waits_for_a_laggy_line(monkeypatch):
    """The group steps' read: the API resolve's line lands on the third read."""
    clock = _Clock()
    monkeypatch.setattr(mf, "_time", clock)
    tail = _LaggyTail(_tail_event(json.dumps(_S11_WEBHOOK), json.dumps(_S11_API)), reveal_at=3)
    fake = types.SimpleNamespace(group_tail=tail)
    text = mf.Run.tail_text(fake, lambda t: bool(mf.log_lines(t, mf.GROUP_MOVE_EVENT)))
    assert len(mf.log_lines(text, mf.GROUP_MOVE_EVENT)) == 2 and tail.reads == 3


def test_group_tail_text_is_none_without_a_tail():
    assert mf.Run.tail_text(types.SimpleNamespace(group_tail=None), mf.tail_never_settles) is None


def test_drain_tail_waits_for_the_lines_then_stops_the_capture(monkeypatch):
    """S1 and S7 open their own tail: it must stay attached until the find's
    lines arrive, and be stopped after."""
    clock = _Clock()
    monkeypatch.setattr(mf, "_time", clock)
    tail = _LaggyTail(_tail_event(_find_line(2, 1)), reveal_at=3)
    text = mf.drain_tail(tail, _has_find_line)
    assert tail.stopped and mf.wave_problem(mf.log_lines(text, mf.FIND_EVENT)) is None


def test_drain_tail_stops_the_capture_even_when_the_wait_raises(monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(mf, "_time", clock)
    tail = _LaggyTail("", reveal_at=1)

    def boom(_text):
        raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        mf.drain_tail(tail, boom)
    assert tail.stopped


def test_group_move_line_without_a_reason_key_reads_as_null():
    """The worker logs reason: null (JSON.stringify keeps it, and wrangler
    tail carries the console string as written); a copy that drops nulls
    (Workers Observability does) must still read as a well-formed move."""
    line = dict(_gm())
    del line["reason"]
    assert mf.group_move_line_problem(line) is None
    assert mf.group_line_problem([line], "S10", outcome="move") is None
    # A hold or fallback without its reason is not the step's hold/fallback.
    no_reason_hold = {k: v for k, v in _gm(outcome="hold", kind="fit", reason="stay_wins").items() if k != "reason"}
    assert mf.group_line_problem([no_reason_hold], "S12", outcome="hold", reasons=("stay_wins",)) is not None


def test_first_resolve_accepts_the_live_s11_lines():
    assert mf.first_resolve_problem([_S11_WEBHOOK, _S11_API], [_S11_API], "S11", kind="displaced",
                                    subject_kind="ordinary", outcome="move") is None


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
