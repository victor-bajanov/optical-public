#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Offline tests for bin/timezone-smoke.py's pure logic: the leftover-task
predicate, the error hint, the far-zone pick, the vacuity guard, the local-Monday window, and the shape-level
band invariants the behaviour leg asserts (internal design notes,
Card D). No network.

Run: uv run bin/test_timezone_smoke.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent

_spec = importlib.util.spec_from_file_location("timezone_smoke", BIN / "timezone-smoke.py")
assert _spec and _spec.loader, "could not load timezone-smoke module"
tzs = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = tzs
_spec.loader.exec_module(tzs)


# --- leftover sweep + error hint ---------------------------------------------


def test_is_tzsmoke_task_by_title_or_external_id():
    assert tzs.is_tzsmoke_task({"title": "[tzsmoke] task 0"})
    assert tzs.is_tzsmoke_task({"title": "renamed", "source": {"kind": "mcp", "external_id": "tzsmoke-ab12-3"}})
    assert not tzs.is_tzsmoke_task({"title": "Write memo", "source": {"external_id": "user-1"}})
    assert not tzs.is_tzsmoke_task({"title": "notes on [tzsmoke]", "source": "junk"})
    assert not tzs.is_tzsmoke_task({})


def test_task_bodies_are_recognised_by_the_sweep():
    for b in tzs.task_bodies("run1", "2026-10-18T13:00:00Z"):
        assert tzs.is_tzsmoke_task(b)


def test_tz_failure_names_the_missing_users_row():
    msg = tzs.tz_failure("STARTUP", "DELETE", 404, {"error": "no_user_row"})
    assert "no_user_row" in msg and "users row" in msg and "404" in msg


def test_tz_failure_plain_for_other_errors():
    msg = tzs.tz_failure("Z4", "PATCH", 500, {"error": "boom"})
    assert msg.startswith("Z4: PATCH /v1/timezone: 500") and "users row" not in msg


# --- far-zone pick -----------------------------------------------------------

AT = datetime(2026, 10, 19, 12, 0, tzinfo=timezone.utc)


def test_far_zone_maximises_the_circular_wall_clock_gap():
    # From Sydney (+11 in Oct) LA (-7) is 18 h behind, i.e. only 6 h round the
    # clock: Sydney 09-17 lands on LA 15-23, half inside LA business hours, so
    # a worker still applying Sydney hours could slip past the band check.
    # London (+1, 10 h gap) puts Sydney's day on London's night.
    assert tzs.far_zone("Australia/Sydney", AT) == "Europe/London"


def test_far_zone_from_los_angeles_is_not_los_angeles_and_is_far():
    z = tzs.far_zone("America/Los_Angeles", AT)
    assert z != "America/Los_Angeles"
    gap = abs(tzs.utc_offset_minutes(z, AT) - tzs.utc_offset_minutes("America/Los_Angeles", AT))
    assert min(gap, 1440 - gap) >= 8 * 60


def test_far_zone_from_utc_is_at_least_eight_hours_away():
    z = tzs.far_zone("UTC", AT)
    gap = abs(tzs.utc_offset_minutes(z, AT))
    assert min(gap, 1440 - gap) >= 8 * 60


def test_utc_offset_minutes_tracks_dst():
    # Sydney is AEDT (+11) in October, AEST (+10) in July.
    assert tzs.utc_offset_minutes("Australia/Sydney", AT) == 660
    assert tzs.utc_offset_minutes("Australia/Sydney", datetime(2026, 7, 1, tzinfo=timezone.utc)) == 600


# --- local Monday + window ---------------------------------------------------


def test_next_local_monday_is_a_monday_at_least_21_local_days_out():
    now = datetime(2026, 9, 28, 1, 0, tzinfo=timezone.utc)  # Mon 11:00 Sydney
    m = tzs.next_local_monday(now, "Australia/Sydney")
    assert m == date(2026, 10, 19)
    assert m.weekday() == 0


def test_next_local_monday_uses_the_local_date_not_utc():
    # 20:00 UTC on Mon 28 Sep is already Tue 29 Sep 06:00 in Sydney (AEST)
    # but still Mon 28 Sep 13:00 in LA. +21 local days: Sydney Tue 20 Oct ->
    # Mon 26 Oct; LA Mon 19 Oct is itself a Monday.
    now = datetime(2026, 9, 28, 20, 0, tzinfo=timezone.utc)
    syd = tzs.next_local_monday(now, "Australia/Sydney")
    la = tzs.next_local_monday(now, "America/Los_Angeles")
    assert syd == date(2026, 10, 26)
    assert la == date(2026, 10, 19)
    assert syd != la


def test_local_week_window_is_local_midnight_to_local_midnight_in_utc():
    start, end = tzs.local_week_window(date(2026, 10, 19), "Australia/Sydney")
    assert start == "2026-10-18T13:00:00Z"
    assert end == "2026-10-25T13:00:00Z"
    start, end = tzs.local_week_window(date(2026, 10, 19), "America/Los_Angeles")
    assert start == "2026-10-19T07:00:00Z"
    assert end == "2026-10-26T07:00:00Z"


def test_local_week_window_across_a_dst_change_is_not_168_hours():
    # LA falls back on Sun 1 Nov 2026: the week of Mon 26 Oct is 169 h long.
    start, end = tzs.local_week_window(date(2026, 10, 26), "America/Los_Angeles")
    assert start == "2026-10-26T07:00:00Z"
    assert end == "2026-11-02T08:00:00Z"


def test_local_week_window_rejects_a_non_monday():
    with pytest.raises(ValueError):
        tzs.local_week_window(date(2026, 10, 20), "UTC")


# --- chunk local spans, band derivation, band check --------------------------


def chunk(start: str, end: str, task_id: str = "t1") -> dict:
    return {"task_id": task_id, "chunk_id": f"{task_id}:0", "start": start, "end": end, "context": "deep"}


def test_chunk_local_span_in_sydney():
    # 2026-10-18T22:00Z = Mon 19 Oct 09:00 AEDT.
    c = chunk("2026-10-18T22:00:00.000Z", "2026-10-18T23:00:00.000Z")
    assert tzs.chunk_local_span(c, "Australia/Sydney") == (0, 9 * 60, 10 * 60)


def test_chunk_local_span_ending_at_local_midnight_is_1440():
    c = chunk("2026-10-19T12:00:00Z", "2026-10-19T13:00:00Z")  # Mon 23:00-24:00 AEDT
    assert tzs.chunk_local_span(c, "Australia/Sydney") == (0, 23 * 60, 24 * 60)


def test_derive_band_is_the_envelope_of_the_placed_chunks():
    tz = "Australia/Sydney"
    chunks = [
        chunk("2026-10-18T22:00:00Z", "2026-10-18T23:00:00Z", "a"),  # Mon 09-10
        chunk("2026-10-21T03:00:00Z", "2026-10-21T04:30:00Z", "b"),  # Wed 14:00-15:30
    ]
    band = tzs.derive_band(chunks, tz)
    assert band == tzs.Band(start_min=9 * 60, end_min=15 * 60 + 30)
    assert band.width_min == 6 * 60 + 30


def test_derive_band_needs_at_least_one_chunk():
    with pytest.raises(ValueError):
        tzs.derive_band([], "UTC")


BAND = tzs.Band(start_min=9 * 60, end_min=17 * 60)


def test_band_violations_empty_when_every_chunk_is_inside_in_its_own_tz():
    # Tue 20 Oct 10:00-11:00 PDT (-7).
    c = chunk("2026-10-20T17:00:00Z", "2026-10-20T18:00:00Z")
    assert tzs.band_violations([c], "America/Los_Angeles", BAND) == []


def test_band_violations_ignore_the_weekday():
    # Sun 25 Oct 10:00-11:00 PDT: time of day inside, weekday irrelevant.
    c = chunk("2026-10-25T17:00:00Z", "2026-10-25T18:00:00Z")
    assert tzs.band_violations([c], "America/Los_Angeles", BAND) == []


def test_sydney_business_hours_read_in_the_far_zone_are_all_flagged():
    # The regression the smoke exists to catch: a worker still applying
    # Sydney 09-17 after the switch. Every hour of Mon 19 Oct 09-17 AEDT
    # (+11), read in far_zone("Australia/Sydney"), must leave a 09-17 band.
    far = tzs.far_zone("Australia/Sydney", AT)
    chunks = []
    for h in range(8):  # 09:00 AEDT = 18 Oct 22:00Z
        s = datetime(2026, 10, 18, 22, tzinfo=timezone.utc) + timedelta(hours=h)
        e = s + timedelta(hours=1)
        chunks.append(chunk(s.strftime("%Y-%m-%dT%H:%M:%SZ"), e.strftime("%Y-%m-%dT%H:%M:%SZ"), f"t{h}"))
    assert tzs.band_violations(chunks, "Australia/Sydney", BAND) == []
    out = tzs.band_violations(chunks, far, BAND)
    assert len(out) == 8 and "t0" in out[0]


# --- vacuity guard ---------------------------------------------------------------


def test_inconclusive_when_the_gap_is_narrower_than_the_band():
    # Sydney vs London is 10 h round the clock in October; a 12 h band would
    # let shifted placements overlap it, so the band check proves nothing.
    wide = tzs.Band(start_min=7 * 60, end_min=19 * 60)
    reason = tzs.inconclusive_reason("Australia/Sydney", "Europe/London", AT, wide)
    assert reason is not None and "inconclusive" in reason


def test_conclusive_when_the_gap_covers_the_band():
    assert tzs.inconclusive_reason("Australia/Sydney", "Europe/London", AT, BAND) is None
    exact = tzs.Band(start_min=8 * 60, end_min=18 * 60)  # 10 h == gap
    assert tzs.inconclusive_reason("Australia/Sydney", "Europe/London", AT, exact) is None


def test_band_violations_flags_time_of_day_outside_the_band():
    c = chunk("2026-10-20T14:00:00Z", "2026-10-20T15:00:00Z")  # Tue 07:00-08:00 PDT
    assert len(tzs.band_violations([c], "America/Los_Angeles", BAND)) == 1


def test_band_violations_flags_a_chunk_ending_past_the_band():
    c = chunk("2026-10-20T23:30:00Z", "2026-10-21T00:30:00Z")  # Tue 16:30-17:30 PDT
    assert len(tzs.band_violations([c], "America/Los_Angeles", BAND)) == 1


# --- instants + harness filtering --------------------------------------------


def test_start_instants_normalise_iso_spellings():
    a = [chunk("2026-10-19T00:00:00.000Z", "2026-10-19T01:00:00Z")]
    b = [chunk("2026-10-19T00:00:00Z", "2026-10-19T01:00:00Z")]
    c = [chunk("2026-10-19T00:00:00+00:00", "2026-10-19T01:00:00Z")]
    assert tzs.start_instants(a) == tzs.start_instants(b) == tzs.start_instants(c)


def test_start_instants_differ_for_shifted_placements():
    a = [chunk("2026-10-18T22:00:00Z", "2026-10-18T23:00:00Z")]
    b = [chunk("2026-10-19T16:00:00Z", "2026-10-19T17:00:00Z")]
    assert tzs.start_instants(a) != tzs.start_instants(b)


def test_harness_chunks_keeps_only_this_runs_tasks():
    schedule = [chunk("2026-10-19T00:00:00Z", "2026-10-19T01:00:00Z", "mine"),
                chunk("2026-10-19T02:00:00Z", "2026-10-19T03:00:00Z", "other")]
    assert [c["task_id"] for c in tzs.harness_chunks(schedule, {"mine"})] == ["mine"]


# --- task bodies ---------------------------------------------------------------


def test_task_bodies_fill_most_of_a_working_week():
    # 12-16 h of work, so the placed envelope approaches the real
    # business-hours hull rather than one morning.
    total = sum(b["duration_minutes"] for b in tzs.task_bodies("run1", "2026-10-18T13:00:00Z"))
    assert 12 * 60 <= total <= 16 * 60


def test_task_bodies_are_free_floating_and_tagged():
    bodies = tzs.task_bodies("run1", "2026-10-18T13:00:00Z")
    assert len(bodies) >= 3
    for b in bodies:
        assert b["pinned_at"] is None and b["deadline"] is None
        assert b["earliest_start"] == "2026-10-18T13:00:00Z"
        assert b["source"]["kind"] == "mcp"
        assert b["source"]["external_id"].startswith("tzsmoke-run1-")
        assert "duration_minutes" in b and "chunks" not in b



# --- Z2 invalid zones ---------------------------------------------------------


def test_invalid_zones_cover_an_unknown_name_an_offset_and_a_bare_legacy_name():
    # Intl accepts "+10:00" and "EST" (→ America/Panama); the server must 400 both.
    assert "Not/AZone" in tzs.INVALID_ZONES
    assert "+10:00" in tzs.INVALID_ZONES
    assert "EST" in tzs.INVALID_ZONES


# --- Z2 error code + alias canonicalisation (T5) ------------------------------


def test_invalid_zone_refusal_needs_400_validation_failed():
    assert tzs.invalid_zone_refusal_ok(400, {"error": "validation_failed"})
    assert not tzs.invalid_zone_refusal_ok(400, {"error": "invalid_tz"})
    assert not tzs.invalid_zone_refusal_ok(200, {"error": "validation_failed"})
    assert not tzs.invalid_zone_refusal_ok(400, {})


def test_alias_zone_is_a_legacy_spelling_with_its_canonical_target():
    alias, canonical = tzs.ALIAS_ZONE
    assert alias == "Asia/Calcutta" and canonical == "Asia/Kolkata"


# --- Z1/Z6/Z7: base tz vs the deployed SCHEDULER_TZ (T3) -----------------------


def test_scheduler_tz_verdict_skips_without_deployed_vars():
    status, msg = tzs.scheduler_tz_verdict("Australia/Sydney", None)
    assert status == "SKIP" and "CLOUDFLARE_API_TOKEN" in msg


def test_scheduler_tz_verdict_passes_on_a_match_and_fails_otherwise():
    assert tzs.scheduler_tz_verdict("Australia/Sydney", {"SCHEDULER_TZ": "Australia/Sydney"})[0] == "PASS"
    status, msg = tzs.scheduler_tz_verdict("Australia/Sydney", {"SCHEDULER_TZ": "Europe/London"})
    assert status == "FAIL" and "Europe/London" in msg


def test_scheduler_tz_verdict_fails_when_the_var_is_missing():
    status, msg = tzs.scheduler_tz_verdict("Australia/Sydney", {"OTHER": "x"})
    assert status == "FAIL" and "SCHEDULER_TZ" in msg


# --- Z3 full placement + band width (T4) ---------------------------------------


def test_all_placed_needs_every_task_placed_and_none_dropped():
    body = {"schedule": [chunk("2026-10-19T00:00:00Z", "2026-10-19T01:00:00Z", "a"),
                         chunk("2026-10-19T02:00:00Z", "2026-10-19T03:00:00Z", "b")],
            "dropped": [{"task_id": "other"}]}
    assert tzs.all_placed(body, {"a", "b"})
    assert not tzs.all_placed(body, {"a", "b", "c"})
    dropped = {**body, "dropped": [{"task_id": "b"}]}
    assert not tzs.all_placed(dropped, {"a", "b"})


def test_band_wide_enough_at_four_hours():
    assert tzs.band_wide_enough(tzs.Band(9 * 60, 13 * 60))
    assert not tzs.band_wide_enough(tzs.Band(9 * 60, 12 * 60 + 45))
    assert tzs.MIN_BAND_MINUTES == 240


# --- Z3/Z5/Z6 plan listing (T2) -------------------------------------------------


def test_plan_listed():
    plans = {"plans": [{"plan_hash": "h1", "window": None}, {"plan_hash": "h2"}]}
    assert tzs.plan_listed(plans, "h1")
    assert not tzs.plan_listed(plans, "h3")
    assert not tzs.plan_listed({}, "h1")


def test_listed_run_hashes():
    plans = {"plans": [{"plan_hash": "h1"}, {"plan_hash": "x"}]}
    assert tzs.listed_run_hashes(plans, {"h1", "h2"}) == {"h1"}


# --- Z4 preferred_windows stamping (T1) ------------------------------------------


def test_exactly_one_fixture_has_an_untimezoned_window():
    bodies = tzs.task_bodies("run1", "2026-10-18T13:00:00Z")
    windowed = [b for b in bodies if b["preferred_windows"]]
    assert len(windowed) == 1
    assert bodies.index(windowed[0]) == tzs.WINDOWED_INDEX
    (w,) = windowed[0]["preferred_windows"]
    assert "tz" not in w
    assert w["hard"] is False and w["days"] and w["start"] < w["end"]


def test_stamped_windows_ok_needs_every_window_on_the_old_zone():
    win = {"days": ["mon"], "start": "10:00", "end": "12:00", "hard": False}
    assert tzs.stamped_windows_ok({"preferred_windows": [{**win, "tz": "Australia/Sydney"}]}, "Australia/Sydney")
    assert not tzs.stamped_windows_ok({"preferred_windows": [win]}, "Australia/Sydney")
    assert not tzs.stamped_windows_ok({"preferred_windows": [{**win, "tz": "Europe/London"}]}, "Australia/Sydney")
    assert not tzs.stamped_windows_ok({"preferred_windows": []}, "Australia/Sydney")
    assert not tzs.stamped_windows_ok({}, "Australia/Sydney")


def test_stamped_windows_ok_keeps_the_window_itself():
    win = {"days": ["mon"], "start": "10:00", "end": "12:00", "hard": False}
    stamped = {"preferred_windows": [{**win, "tz": "UTC"}]}
    assert tzs.stamped_windows_ok(stamped, "UTC", expected_window=win)
    moved = {"preferred_windows": [{**win, "start": "11:00", "tz": "UTC"}]}
    assert not tzs.stamped_windows_ok(moved, "UTC", expected_window=win)


# --- review fixes: Z7 per-hash 404, deployed-var env guard -----------------------


def test_plans_still_present_needs_404_for_every_hash():
    assert tzs.plans_still_present({"a": 404, "b": 404}) == []
    assert tzs.plans_still_present({"a": 404, "b": 200, "c": 500}) == ["b", "c"]


def test_read_deployed_vars_none_without_a_token():
    calls = []
    assert tzs.read_deployed_vars("https://x", {}, fetch=lambda *a: calls.append(a)) is None
    assert calls == []


def test_read_deployed_vars_checks_the_url_against_the_env_before_reading():
    calls = []
    url = "https://" + tzs._smoke_lib._DEV_HOST
    env = {"CLOUDFLARE_API_TOKEN": "t", "SMOKE_WRANGLER_ENV": "ms"}
    with pytest.raises(SystemExit):
        tzs.read_deployed_vars(url, env, fetch=lambda *a: calls.append(a) or {})
    assert calls == []


def test_read_deployed_vars_reads_the_matching_script():
    calls = []
    url = "https://" + tzs._smoke_lib._DEV_HOST
    env = {"CLOUDFLARE_API_TOKEN": "t", "SMOKE_WRANGLER_ENV": "dev", "CLOUDFLARE_ACCOUNT_ID": "acct"}
    out = tzs.read_deployed_vars(url, env, fetch=lambda *a: calls.append(a) or {"SCHEDULER_TZ": "UTC"})
    assert out == {"SCHEDULER_TZ": "UTC"}
    assert calls == [("acct", tzs.script_name_for("dev"), "t")]


def test_read_deployed_vars_local_target_reads_the_launcher_without_a_token():
    """SMOKE_TARGET=local: Z1.tz is checked against /__local/vars (plan item 4),
    with no Cloudflare token, account or script name involved."""
    calls = []
    env = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:19400"}

    def fetch_local(*, environ):
        calls.append(dict(environ))
        return {"SCHEDULER_TZ": "Australia/Sydney"}
    out = tzs.read_deployed_vars("http://127.0.0.1:19400", env, fetch_local=fetch_local)
    assert out == {"SCHEDULER_TZ": "Australia/Sydney"}
    assert calls == [env]


def test_read_deployed_vars_local_target_never_calls_the_cloudflare_fetch():
    env = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:19400", "CLOUDFLARE_API_TOKEN": "t"}
    live = []
    out = tzs.read_deployed_vars("http://127.0.0.1:19400", env, fetch=lambda *a: live.append(a),
                                 fetch_local=lambda *, environ: {"SCHEDULER_TZ": "UTC"})
    assert out == {"SCHEDULER_TZ": "UTC"} and live == []


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *(sys.argv[1:] or ["-v"])]))
