#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""bin/_smoke_lib.py gap_check: a known worker gap pinned at today's answer.

A local scenario step that meets a known worker gap passes on today's status
and prints a `KNOWN GAP:` line, so the step, the run's TOTAL and the
campaign's verdict all say PASS while the gap stays visible; the fix's answer
(or any other) turns the step red, the fix with "gap closed, update the
expectation". LS3 (credential-loss) and LS5 (provider-weather) share it.

Run: uv run bin/test_smoke_gap_check.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent

_spec = importlib.util.spec_from_file_location("_smoke_lib_gap", BIN / "_smoke_lib.py")
assert _spec and _spec.loader
lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = lib
_spec.loader.exec_module(lib)

FIX = ((409, "identity_credential_missing"),)


def test_todays_status_passes_and_says_so():
    errs, line = lib.gap_check("B's commit", 500, {"_raw": "Internal Server Error"}, gap="unmapped refusal",
                               fixed=FIX)
    assert errs == []
    assert line.startswith("KNOWN GAP: ") and "B's commit" in line and "500" in line and "unmapped refusal" in line


def test_the_fixs_answer_turns_it_red_as_gap_closed():
    errs, _ = lib.gap_check("B's commit", 409, {"error": "identity_credential_missing"}, gap="g", fixed=FIX)
    assert len(errs) == 1 and "gap closed, update the expectation" in errs[0]


def test_one_of_several_fixes_closes_it_and_a_fix_may_name_no_error():
    fixed = ((200, None), (503, "calendar_unavailable"))
    assert "gap closed" in lib.gap_check("A's resolve", 200, {"plan_hash": "h"}, gap="g", fixed=fixed)[0][0]
    assert "gap closed" in lib.gap_check("A's resolve", 503, {"error": "calendar_unavailable"}, gap="g",
                                         fixed=fixed)[0][0]
    # 503 with another error is not the fix: red, but not "gap closed".
    errs, _ = lib.gap_check("A's resolve", 503, {"error": "x"}, gap="g", fixed=fixed)
    assert len(errs) == 1 and "gap closed" not in errs[0]


@pytest.mark.parametrize("code,body", [
    (200, {"plan_hash": "x"}), (401, {}), (502, {}), (503, {"error": "x"}), (409, {"error": "commit_in_progress"}),
])
def test_any_other_status_turns_it_red(code, body):
    errs, _ = lib.gap_check("B's commit", code, body, gap="g", fixed=FIX)
    assert len(errs) == 1 and "gap closed" not in errs[0] and str(code) in errs[0]


def test_a_gap_without_a_named_fix_still_refuses_another_status():
    assert lib.gap_check("A's resolve", 500, {}, gap="g")[0] == []
    assert lib.gap_check("A's resolve", 409, {"error": "identity_credential_missing"}, gap="g")[0]


def test_a_pinned_error_must_match_too():
    assert lib.gap_check("A's resolve", 500, {"error": "internal_error"}, gap="g", pinned_error="internal_error")[0] == []
    errs, _ = lib.gap_check("A's resolve", 500, {"error": "solver_failed"}, gap="g", pinned_error="internal_error")
    assert len(errs) == 1 and "internal_error" in errs[0]


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
