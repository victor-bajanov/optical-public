#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Offline tests for bin/config-smoke.py's pure logic: the blank-week pick,
the deep-context lookup, the PATCH snapshot merge, the plan-body weight
check, the curve-moved-earlier check, the baseline comparisons and the
fixture/cleanup predicates (internal design notes
C1-C3). No network.

Run: uv run bin/test_config_smoke.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from datetime import date
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent

_spec = importlib.util.spec_from_file_location("config_smoke", BIN / "config-smoke.py")
assert _spec and _spec.loader, "could not load config-smoke module"
cfg = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = cfg
_spec.loader.exec_module(cfg)


DEEP_DEFAULT = {
    "context": "deep",
    "fit_curve": {"peak_start": "12:00", "peak_end": "16:00", "falloff_end": "17:00"},
    "max_minutes_per_day": 240,
    "max_contiguous_minutes": 90,
    "over_daily_cap_penalty_per_15min": 25,
    "over_streak_cap_penalty_per_15min": 25,
}
ADMIN_DEFAULT = {
    "context": "admin",
    "fit_curve": {"peak_start": "09:00", "peak_end": "11:00", "falloff_end": "13:00"},
    "max_minutes_per_day": None,
    "max_contiguous_minutes": None,
    "over_daily_cap_penalty_per_15min": 0,
    "over_streak_cap_penalty_per_15min": 0,
}
WEIGHTS = {
    "time_of_day_fit_per_15min": 1,
    "churn_per_15min_moved": 10,
    "priority_unit": 5,
    "base_drop_penalty": 100,
    "preferred_day_miss": 3,
    "preferred_time_miss_per_15min": 1,
}


def entry(body: dict, source: str = "default") -> dict:
    return {"context": body["context"], "body": dict(body), "source": source}


# --- next_blank_monday + deep_context_entry ------------------------------------


def test_next_blank_monday_is_a_monday_at_least_21_days_out():
    for d in range(1, 15):
        today = date(2026, 11, d)
        m = cfg.next_blank_monday(today)
        assert m.weekday() == 0
        assert 21 <= (m - today).days < 28


def test_next_blank_monday_keeps_an_exact_monday():
    # 2026-11-02 is a Monday; +21 is Monday 23 Nov.
    assert cfg.next_blank_monday(date(2026, 11, 2)) == date(2026, 11, 23)


def test_deep_context_entry_finds_deep():
    contexts = [entry(ADMIN_DEFAULT), entry(DEEP_DEFAULT, "custom")]
    assert cfg.deep_context_entry(contexts)["source"] == "custom"


def test_deep_context_entry_raises_without_deep():
    with pytest.raises(AssertionError):
        cfg.deep_context_entry([entry(ADMIN_DEFAULT)])


# --- C2: snapshot merge ----------------------------------------------------------


def test_expected_snapshot_overlays_only_the_patched_fields():
    got = cfg.expected_snapshot(ADMIN_DEFAULT, {"max_minutes_per_day": 300})
    assert got == {**ADMIN_DEFAULT, "max_minutes_per_day": 300}
    assert ADMIN_DEFAULT["max_minutes_per_day"] is None  # baseline not mutated


def test_expected_snapshot_replaces_fit_curve_whole():
    curve = {"peak_start": "00:00", "peak_end": "00:15", "falloff_end": "23:45"}
    got = cfg.expected_snapshot(DEEP_DEFAULT, {"fit_curve": curve})
    assert got["fit_curve"] == curve
    assert got["max_minutes_per_day"] == DEEP_DEFAULT["max_minutes_per_day"]


def test_contexts_by_name_indexes_entries():
    by = cfg.contexts_by_name([entry(ADMIN_DEFAULT), entry(DEEP_DEFAULT)])
    assert set(by) == {"admin", "deep"}
    assert by["deep"]["body"] == DEEP_DEFAULT


def test_context_mismatches_empty_when_source_and_body_match():
    assert cfg.context_mismatches(entry(DEEP_DEFAULT), "default", DEEP_DEFAULT) == []


def test_context_mismatches_names_source_and_body_drift():
    drifted = entry({**DEEP_DEFAULT, "max_minutes_per_day": 1}, "custom")
    out = cfg.context_mismatches(drifted, "default", DEEP_DEFAULT)
    assert len(out) == 2
    assert any("source" in m for m in out) and any("body" in m for m in out)


def test_contexts_back_at_baseline_flags_any_custom_or_drifted_context():
    baseline = {"deep": DEEP_DEFAULT, "admin": ADMIN_DEFAULT}
    ok = [entry(DEEP_DEFAULT), entry(ADMIN_DEFAULT)]
    assert cfg.contexts_back_at_baseline(ok, baseline) == []
    bad = [entry(DEEP_DEFAULT, "custom"), entry({**ADMIN_DEFAULT, "max_minutes_per_day": 300})]
    out = cfg.contexts_back_at_baseline(bad, baseline)
    assert len(out) == 2 and any("deep" in m for m in out) and any("admin" in m for m in out)


def test_contexts_back_at_baseline_flags_a_missing_context():
    baseline = {"deep": DEEP_DEFAULT, "admin": ADMIN_DEFAULT}
    out = cfg.contexts_back_at_baseline([entry(DEEP_DEFAULT)], baseline)
    assert out and "admin" in out[0]


# --- C1: plan-body weights ---------------------------------------------------------


def test_effective_weights_ok_requires_an_exact_dict_match():
    assert cfg.effective_weights_ok({"weights": dict(WEIGHTS)}, WEIGHTS)
    assert not cfg.effective_weights_ok({"weights": {**WEIGHTS, "churn_per_15min_moved": 777}}, WEIGHTS)
    missing = {k: v for k, v in WEIGHTS.items() if k != "priority_unit"}
    assert not cfg.effective_weights_ok({"weights": missing}, WEIGHTS)


def test_effective_weights_ok_false_without_weights():
    assert not cfg.effective_weights_ok({}, WEIGHTS)
    assert not cfg.effective_weights_ok({"weights": None}, WEIGHTS)


def test_weights_mismatches_checks_source_and_the_whole_dict():
    assert cfg.weights_mismatches({"source": "default", "weights": dict(WEIGHTS)}, "default", WEIGHTS) == []
    out = cfg.weights_mismatches({"source": "custom", "weights": {**WEIGHTS, "priority_unit": 6}},
                                 "default", WEIGHTS)
    assert len(out) == 2
    assert cfg.weights_mismatches({}, "default", WEIGHTS)


def test_with_weight_overlays_one_key():
    got = cfg.with_weight(WEIGHTS, "churn_per_15min_moved", 777)
    assert got == {**WEIGHTS, "churn_per_15min_moved": 777}
    assert WEIGHTS["churn_per_15min_moved"] == 10


# --- C1: curve took effect ------------------------------------------------------------


def chunk(start: str, end: str, task_id: str = "t1") -> dict:
    return {"task_id": task_id, "chunk_id": f"{task_id}#0", "start": start, "end": end, "context": "deep"}


def test_local_start_minute_reads_the_chunk_in_the_zone():
    # 2026-11-30T02:00Z = Mon 30 Nov 13:00 AEDT (+11).
    assert cfg.local_start_minute(chunk("2026-11-30T02:00:00.000Z", "2026-11-30T03:00:00Z"),
                                  "Australia/Sydney") == 13 * 60


def test_chunk_moved_earlier_compares_local_time_of_day():
    tz = "Australia/Sydney"
    before = [chunk("2026-11-30T02:00:00Z", "2026-11-30T03:00:00Z")]  # 13:00 local
    after = [chunk("2026-12-01T22:00:00Z", "2026-12-01T23:00:00Z")]   # Wed 09:00 local, a later day
    assert cfg.chunk_moved_earlier(before, after, tz)
    assert not cfg.chunk_moved_earlier(after, before, tz)
    assert not cfg.chunk_moved_earlier(before, before, tz)


def test_chunk_moved_earlier_uses_the_earliest_chunk_of_each_side():
    tz = "UTC"
    before = [chunk("2026-11-30T15:00:00Z", "2026-11-30T16:00:00Z"),
              chunk("2026-11-30T12:00:00Z", "2026-11-30T13:00:00Z")]
    after = [chunk("2026-11-30T12:00:00Z", "2026-11-30T13:00:00Z")]
    assert not cfg.chunk_moved_earlier(before, after, tz)


def test_chunk_moved_earlier_false_when_a_side_is_empty():
    c = [chunk("2026-11-30T12:00:00Z", "2026-11-30T13:00:00Z")]
    assert not cfg.chunk_moved_earlier([], c, "UTC")
    assert not cfg.chunk_moved_earlier(c, [], "UTC")


def test_fit_component_reads_the_objective():
    assert cfg.fit_component({"objective": {"total": 9, "components": {"fit": 4}}}) == 4
    assert cfg.fit_component({}) is None


# --- fixtures, placement and cleanup ---------------------------------------------------


def test_deep_task_body_is_a_tagged_free_floating_deep_hour():
    b = cfg.deep_task_body("run1", "2026-11-29T13:00:00Z")
    assert b["title"].startswith(cfg.TITLE_PREFIX)
    assert b["context"] == "deep" and b["duration_minutes"] == 60
    assert b["earliest_start"] == "2026-11-29T13:00:00Z"
    assert b["pinned_at"] is None and b["deadline"] is None and b["preferred_windows"] == []
    assert b["source"] == {"kind": "mcp", "external_id": "cfgsmoke-run1"}
    assert cfg.is_cfgsmoke_task(b)


def test_title_prefix_is_cfgsmoke():
    # bin/reset-smoke-env.py HARNESS_TITLE_PREFIXES carries this literal.
    assert cfg.TITLE_PREFIX == "[cfgsmoke]"


def test_is_cfgsmoke_task_by_title_or_external_id():
    assert cfg.is_cfgsmoke_task({"title": "[cfgsmoke] deep"})
    assert cfg.is_cfgsmoke_task({"title": "renamed", "source": {"external_id": "cfgsmoke-ab12"}})
    assert not cfg.is_cfgsmoke_task({"title": "notes on [cfgsmoke]", "source": "junk"})
    assert not cfg.is_cfgsmoke_task({})


def test_task_placement_problem_none_when_placed_and_not_dropped():
    body = {"schedule": [chunk("2026-11-30T02:00:00Z", "2026-11-30T03:00:00Z", "t1")], "dropped": []}
    assert cfg.task_placement_problem(body, "t1") is None


def test_task_placement_problem_names_a_drop_or_a_missing_chunk():
    dropped = {"schedule": [], "dropped": [{"task_id": "t1", "reason": "capacity"}]}
    assert "dropped" in cfg.task_placement_problem(dropped, "t1")
    missing = {"schedule": [chunk("2026-11-30T02:00:00Z", "2026-11-30T03:00:00Z", "other")], "dropped": []}
    assert "not placed" in cfg.task_placement_problem(missing, "t1")


def test_listed_plan_hashes_returns_the_runs_hashes_still_listed():
    plans = {"plans": [{"plan_hash": "a"}, {"plan_hash": "z"}]}
    assert cfg.listed_plan_hashes(plans, {"a", "b"}) == {"a"}
    assert cfg.listed_plan_hashes({"plans": []}, {"a"}) == set()
    assert cfg.listed_plan_hashes({}, {"a"}) == set()


# --- negative probes ----------------------------------------------------------------------


def test_negative_probes_cover_empty_unknown_key_and_zero_cap():
    probes = {(p.route, p.expected_error) for p in cfg.NEGATIVE_PROBES}
    assert ("/v1/contexts/deep", "empty_update") in probes
    assert ("/v1/weights", "empty_update") in probes
    assert ("/v1/weights", "validation_failed") in probes
    assert ("/v1/contexts/deep", "validation_failed") in probes
    bodies = {p.label: p.body for p in cfg.NEGATIVE_PROBES}
    assert any(b == {"max_minutes_per_day": 0} for b in bodies.values())
    assert sum(1 for b in bodies.values() if b == {}) == 2
    for p in cfg.NEGATIVE_PROBES:
        assert p.status == 400


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *(sys.argv[1:] or ["-v"])]))
