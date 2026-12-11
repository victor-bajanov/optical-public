#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "tzdata>=2024.1"]
# ///
"""bin/local-scenarios/time-driven.py (card LS6, plan
internal design notes "Local-only scenarios"): the
registry entry (local only), the startup refusal of any other target, and the
pure pieces the scenario's steps assert with (the Monday cron's per-user week,
the links it reads out of the fake's outbox, the flags it needs).

Run: uv run bin/test_time_driven.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
SCRIPT = BIN / "local-scenarios" / "time-driven.py"

_spec = importlib.util.spec_from_file_location("time_driven", SCRIPT)
assert _spec and _spec.loader
td = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = td
_spec.loader.exec_module(td)

_reg_spec = importlib.util.spec_from_file_location("_smoke_registry", BIN / "_smoke_registry.py")
assert _reg_spec and _reg_spec.loader
reg = importlib.util.module_from_spec(_reg_spec)
sys.modules.setdefault("_smoke_registry", reg)
_reg_spec.loader.exec_module(reg)


# --- registry -----------------------------------------------------------------


def test_registered_for_the_local_target_only():
    h = reg.HARNESSES["time-driven"]
    assert h.script == "bin/local-scenarios/time-driven.py"
    assert {m.name: m.provider for m in h.modes} == {"google": "google", "microsoft": "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,), m
    assert h.parser == "colon" and h.exit_convention == "pass01"
    assert set(h.known_labels) == set(td.LABELS)


def test_the_live_runner_refuses_it_on_every_live_target():
    h = reg.HARNESSES["time-driven"]
    for target in (t for t in reg.TARGETS if t != reg.LOCAL_TARGET):
        with pytest.raises(reg.Blocked, match="does not support target"):
            reg.compose_env(h, "google", target, {}, {}, None)


# --- startup refusal ----------------------------------------------------------


@pytest.mark.parametrize("environ", [{}, {"SMOKE_TARGET": ""}, {"SMOKE_TARGET": "dev"}, {"SMOKE_TARGET": "ms"}])
def test_refuses_any_target_but_local(environ):
    assert "local" in (td.target_refusal(environ) or "")


def test_runs_on_the_local_target():
    assert td.target_refusal({"SMOKE_TARGET": "local"}) is None


def test_main_exits_before_any_call_off_the_local_target(monkeypatch, capsys):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit) as exc:
        td.main(["--provider", "google"])
    assert "REFUSING TO RUN" in str(exc.value)


# --- flags --------------------------------------------------------------------


def test_missing_flags_names_each_var_the_scenario_needs():
    vars_ = {"WEEKLY_CRON_ENABLED": "false", "MEETING_POLL_ENABLED": "true", "BOOKING_PAGE_ENABLED": "true",
             "AGENT_CONFIRM_CLIENT_IDS": "smoke-cli-delegation"}
    assert td.missing_flags(vars_, "smoke-cli-delegation") == ["WEEKLY_CRON_ENABLED=true"]
    vars_["WEEKLY_CRON_ENABLED"] = "true"
    assert td.missing_flags(vars_, "smoke-cli-delegation") == []
    # A list or "*" covers the delegation client; a list without it doesn't.
    assert td.missing_flags({**vars_, "AGENT_CONFIRM_CLIENT_IDS": "*"}, "smoke-cli-delegation") == []
    assert td.missing_flags({**vars_, "AGENT_CONFIRM_CLIENT_IDS": "a, smoke-cli-delegation"},
                            "smoke-cli-delegation") == []
    assert td.missing_flags({**vars_, "AGENT_CONFIRM_CLIENT_IDS": "other"}, "smoke-cli-delegation") == [
        "AGENT_CONFIRM_CLIENT_IDS=smoke-cli-delegation"]
    assert td.missing_flags({}, "c") == [
        "WEEKLY_CRON_ENABLED=true", "MEETING_POLL_ENABLED=true", "BOOKING_PAGE_ENABLED=true",
        "AGENT_CONFIRM_CLIENT_IDS=c"]


def test_flag_changes_is_what_setup_sets_on_the_running_stack():
    vars_ = {"WEEKLY_CRON_ENABLED": "false", "MEETING_POLL_ENABLED": "true", "BOOKING_PAGE_ENABLED": "true",
             "AGENT_CONFIRM_CLIENT_IDS": "other"}
    assert td.flag_changes(vars_, "c") == {"WEEKLY_CRON_ENABLED": "true", "AGENT_CONFIRM_CLIENT_IDS": "c"}
    assert td.flag_changes({**vars_, "WEEKLY_CRON_ENABLED": "true", "AGENT_CONFIRM_CLIENT_IDS": "*"}, "c") == {}


# --- the Monday cron ----------------------------------------------------------


def test_next_monday_cron_is_the_next_sunday_1500_utc():
    tue = datetime(2026, 11, 9, 23, 0, tzinfo=timezone.utc)  # the stack's start: Tue 10:00 Sydney
    assert td.next_monday_cron(tue) == datetime(2026, 11, 15, 15, 0, tzinfo=timezone.utc)
    on_it = datetime(2026, 11, 15, 15, 0, tzinfo=timezone.utc)
    assert td.next_monday_cron(on_it) == datetime(2026, 11, 22, 15, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize("tz,start_utc", [
    # West of UTC+9 the cron fires on the user's Sunday: the UPCOMING week.
    ("America/Los_Angeles", datetime(2026, 11, 16, 8, 0, tzinfo=timezone.utc)),
    ("Asia/Kolkata", datetime(2026, 11, 15, 18, 30, tzinfo=timezone.utc)),
    # Sydney (AEDT, +11) is already on Monday: the week just begun.
    ("Australia/Sydney", datetime(2026, 11, 15, 13, 0, tzinfo=timezone.utc)),
])
def test_upcoming_week_start_mirrors_the_worker(tz, start_utc):
    fire = datetime(2026, 11, 15, 15, 0, tzinfo=timezone.utc)
    start, end = td.upcoming_week_window(fire, tz)
    assert start == start_utc
    assert (end - start).days == 7


def test_the_two_cron_zones_get_different_weeks_at_the_same_instant():
    fire = datetime(2026, 11, 15, 15, 0, tzinfo=timezone.utc)
    a, b = (td.upcoming_week_window(fire, z)[0] for z in td.CRON_ZONES)
    assert a != b
    assert len(set(td.CRON_ZONES)) == 2


# --- nudge probes --------------------------------------------------------------


def test_each_nudge_condition_has_its_own_probe():
    """poll-sweep's final nudge needs BOTH now >= deadline - 24 h (the lead)
    and age >= 6 h (the floor). AGE's lead opens before the floor, LEAD's
    floor before its lead, so each probe holds by one condition alone."""
    lead, floor = td.FINAL_NUDGE_LEAD, td.MIN_NUDGE_AGE
    age_poll, lead_poll = td.NUDGE_POLL_DEADLINES["AGE"], td.NUDGE_POLL_DEADLINES["LEAD"]
    # NUDGE-AGE: AGE's lead window is open, its age floor isn't.
    assert age_poll - lead <= td.NUDGE_AGE_PROBE < floor
    assert age_poll - lead > timedelta(0)            # not born inside its window
    # NUDGE: every poll's floor has passed; LEAD's lead window hasn't opened.
    assert td.NUDGE_PROBE >= floor
    assert td.NUDGE_PROBE < lead_poll - lead
    # ...while the main polls' and AGE's windows are open at NUDGE.
    assert td.POLL_DEADLINE - lead <= td.NUDGE_PROBE and age_poll - lead <= td.NUDGE_PROBE


# --- links out of the fake's outbox --------------------------------------------


def _msg(to, subject, text, sent_ms=1_000, html=None):
    return {"to": [{"name": None, "address": to}], "subject": subject, "text": text, "html": html,
            "sentAtMs": sent_ms}


def test_mail_to_filters_by_recipient_time_and_subject():
    payload = {"outboxes": {"mail": [
        _msg("a@example.test", "Hello", "x", 500),
        _msg("a@example.test", "Hello again", "y", 1_500),
        _msg("b@example.test", "Hello", "z", 2_000),
    ]}}
    got = td.mail_to(payload, "A@example.test", since_ms=1_000)
    assert [m["text"] for m in got] == ["y"]
    assert [m["text"] for m in td.mail_to(payload, "b@example.test", 0, subject_has="hello")] == ["z"]
    assert td.mail_to(payload, "b@example.test", 0, subject_has="nope") == []


def test_links_reads_each_kind_and_unescapes_html():
    origin = "http://127.0.0.1:21100"
    text = (f"Accept: {origin}/v1/plans/abc123/accept?t=tok.1-_~ \n"
            f'<a href="{origin}/confirm/act-9?t=c.2&amp;x=1">Confirm</a>\n'
            f"Paint: {origin}/poll/p1?t=inv.3\n")
    assert td.links(text, "accept") == [f"{origin}/v1/plans/abc123/accept?t=tok.1-_~"]
    assert td.links(text, "confirm") == [f"{origin}/confirm/act-9?t=c.2&x=1"]
    assert td.links(text, "poll") == [f"{origin}/poll/p1?t=inv.3"]
    assert td.plan_hash_of(td.links(text, "accept")[0]) == "abc123"
    assert td.query_token(td.links(text, "poll")[0]) == "inv.3"


def test_links_ignores_a_status_or_guest_link():
    text = "http://h/poll/p1/status?t=s.1 http://h/poll/p1?g=guest.2"
    assert td.links(text, "poll") == []


# --- the commit lease ---------------------------------------------------------


def test_lease_probes_straddle_the_120_s_lease():
    assert 0 < td.LEASE_HELD_PROBE_S < td.COMMIT_LEASE_S == 120 < td.LEASE_LAPSED_PROBE_S
    # The held probe sits close to the lease (a jump to an absolute instant,
    # claim + probe), so a lease shortened to 90 s or more already fails it;
    # what it leaves is the few real seconds between the jump and the commit.
    assert td.LEASE_HELD_PROBE_S >= 110


def test_quarter_ceils_to_the_15_minute_grid_tasks_need():
    assert td.quarter(datetime(2026, 11, 10, 1, 0, 6, 934000, tzinfo=timezone.utc)) == datetime(
        2026, 11, 10, 1, 15, tzinfo=timezone.utc)
    on = datetime(2026, 11, 10, 1, 30, tzinfo=timezone.utc)
    assert td.quarter(on) == on


def test_iso_ms_matches_the_workers_toisostring():
    assert td.iso_ms(datetime(2026, 11, 10, 1, 2, 3, 456789, tzinfo=timezone.utc)) == "2026-11-10T01:02:03.456Z"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
