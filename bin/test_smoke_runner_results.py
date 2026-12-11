#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guards for bin/_smoke_registry.py's result-parsing surface: parse_results
(per-grammar-family level extraction) and classify_run (exit-code cross-check
-> PASS/FAIL/ALL_SKIPPED/SUSPECT). Fixtures are hand-built combined-stream
excerpts under bin/fixtures/smoke_runner/ (see that dir's README for the
per-file provenance and exit code each was built against) — TDD per repo
practice: written first, red against a module that doesn't exist yet.

Run: uv run bin/test_smoke_runner_results.py
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

BIN = Path(__file__).resolve().parent
FIXTURES = BIN / "fixtures" / "smoke_runner"

_spec = importlib.util.spec_from_file_location("_smoke_registry", BIN / "_smoke_registry.py")
assert _spec and _spec.loader, "could not load _smoke_registry module"
reg = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = reg
_spec.loader.exec_module(reg)


def fx(name: str) -> str:
    return (FIXTURES / name).read_text()


def labels(levels) -> list[str]:
    return [lv.label for lv in levels]


def statuses(levels) -> dict[str, str]:
    return {lv.label: lv.status for lv in levels}


# =============================================================================
# dash family — booking-smoke, config-smoke, engine-smoke, feed-smoke, poll-smoke
# =============================================================================


def test_dash_booking_base_pass_parses_every_step_line():
    levels = reg.parse_results("booking-smoke", fx("dash_booking_base_pass.txt"))
    assert labels(levels) == ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B8b", "B9", "B10", "B10b"]
    assert statuses(levels)["B8b"] == "SKIP"
    assert all(lv.status == "PASS" for lv in levels if lv.label != "B8b")
    assert "4 bookable slot(s)" in levels[2].notes


def test_dash_booking_base_pass_all_pass_terminal_not_a_level():
    levels = reg.parse_results("booking-smoke", fx("dash_booking_base_pass.txt"))
    assert "ALL" not in labels(levels)


def test_dash_booking_decline_pass_d7_skip_and_a3_a4_pass():
    levels = reg.parse_results("booking-smoke", fx("dash_booking_decline_pass.txt"))
    by_label = statuses(levels)
    assert by_label["D7"] == "SKIP"
    assert by_label["A3"] == "PASS" and by_label["A4"] == "PASS"
    assert by_label["D5"] == "PASS"
    # "D7 — waiting ..." and "NOTE: D7 ..." are not level lines.
    assert labels(levels).count("D7") == 1
    assert "NOTE" not in labels(levels)


def test_dash_booking_decline_pass_decline_pass_terminal_not_a_level():
    levels = reg.parse_results("booking-smoke", fx("dash_booking_decline_pass.txt"))
    assert "DECLINE" not in labels(levels)


def test_dash_config_pass_parses_every_real_step_line():
    levels = reg.parse_results("config-smoke", fx("dash_config_pass.txt"))
    assert labels(levels) == [
        "C1", "C2", "R0", "C3", "C3b", "C4", "C5", "C6", "C7", "C7b", "C7c", "C7d",
        "N1", "N2", "N3", "N4", "N5", "N6", "N7", "C8", "C9",
    ]
    assert all(lv.status == "PASS" for lv in levels)


def test_dash_config_startup_ok_and_note_lines_are_not_levels():
    # "STARTUP OK — ..." (tag OK) and "NOTE — resolve 502 ..." (no label)
    # are outside the grammar.
    levels = reg.parse_results("config-smoke", fx("dash_config_pass.txt"))
    assert "STARTUP" not in labels(levels)
    assert "NOTE" not in labels(levels)


def test_dash_feed_fail_parses_f1_pass_f2_fail():
    levels = reg.parse_results("feed-smoke", fx("dash_feed_fail.txt"))
    by_label = statuses(levels)
    assert by_label["F1"] == "PASS"
    assert by_label["F2"] == "FAIL"


def test_dash_poll_pass_parses_p_labels_and_hyphenated_label():
    levels = reg.parse_results("poll-smoke", fx("dash_poll_pass.txt"))
    by_label = statuses(levels)
    for lbl in ("P1", "P2", "P3", "P4", "P5", "P6", "P7"):
        assert by_label[lbl] == "PASS"
    assert by_label["NUDGE-send"] == "PASS"
    assert by_label["P3-mail"] == "PASS"
    assert by_label["EDIT-resolve-slim-extend"] == "PASS"


def test_dash_poll_pass_summary_block_lines_are_not_levels():
    # Two-space "PASS  label  notes" lines must not parse — only the single-
    # space "label PASS — notes" lines from the live run do.
    levels = reg.parse_results("poll-smoke", fx("dash_poll_pass.txt"))
    assert len(levels) == 55  # every green-run step exactly once (not doubled by SUMMARY)


def test_dash_poll_mail_skip_lines_parse_as_skip():
    levels = reg.parse_results("poll-smoke", fx("dash_poll_pass_with_skips.txt"))
    by_label = statuses(levels)
    assert by_label["P3-mail"] == "SKIP" and by_label["P4-mail"] == "SKIP"
    assert by_label["P3"] == "PASS"


def test_dash_poll_fail_parses_the_fail_step():
    levels = reg.parse_results("poll-smoke", fx("dash_poll_fail.txt"))
    by_label = statuses(levels)
    assert by_label["P4"] == "FAIL"
    assert by_label["P1"] == "PASS"


def test_dash_poll_all_skipped_parses_no_levels():
    # The feature-off path prints only a "P1 NOTE — ..." line (tag NOTE).
    levels = reg.parse_results("poll-smoke", fx("dash_poll_all_skipped.txt"))
    assert levels == ()


# =============================================================================
# colon family — multiuser-smoke, meeting-smoke, ms-smoke
# =============================================================================


def test_colon_multiuser_pass_parses_all_eight_levels_in_harness_order():
    levels = reg.parse_results("multiuser-smoke", fx("colon_multiuser_pass.txt"))
    assert labels(levels) == ["M1", "M2", "M3", "M4", "M5", "M6", "M8", "M7"]
    assert all(lv.status == "PASS" for lv in levels)


def test_colon_multiuser_fail_parses_the_fail_level_with_notes():
    levels = reg.parse_results("multiuser-smoke", fx("colon_multiuser_fail.txt"))
    by_label = statuses(levels)
    assert by_label["M2"] == "FAIL"
    m2 = [lv for lv in levels if lv.label == "M2"][0]
    assert "freebusy" in m2.notes


def test_colon_meeting_skip_is_pass_with_skip_prefixed_notes():
    levels = reg.parse_results("meeting-smoke", fx("colon_meeting_pass_with_skip.txt"))
    by_label = statuses(levels)
    assert by_label["2B"] == "SKIP"
    assert by_label["2D"] == "SKIP"
    assert by_label["2A"] == "PASS"


def test_colon_meeting_bare_skip_stdout_line_is_not_a_second_level():
    # "2B SKIP: ..." (no colon right after the label) must not also parse —
    # only the "  2B: PASS  (0.1s)  SKIP: ..." status line should.
    levels = reg.parse_results("meeting-smoke", fx("colon_meeting_pass_with_skip.txt"))
    assert labels(levels).count("2B") == 1


def test_colon_meeting_all_skipped_every_level_is_skip():
    levels = reg.parse_results("meeting-smoke", fx("colon_meeting_all_skipped.txt"))
    assert len(levels) == 6
    assert all(lv.status == "SKIP" for lv in levels)


def test_colon_ms_pass_parses_digit_labels():
    levels = reg.parse_results("ms-smoke", fx("colon_ms_pass.txt"))
    assert labels(levels) == ["1", "2", "3", "4", "5", "6"]
    assert all(lv.status == "PASS" for lv in levels)


def test_colon_ms_fail_gates_level_4_into_skip():
    levels = reg.parse_results("ms-smoke", fx("colon_ms_fail.txt"))
    by_label = statuses(levels)
    assert by_label["3"] == "FAIL"
    assert by_label["4"] == "SKIP"


# =============================================================================
# regression family
# =============================================================================


def test_regression_pass_parses_every_level_including_fractional_labels():
    levels = reg.parse_results("regression-smoke", fx("regression_pass.txt"))
    by_label = statuses(levels)
    for lbl in ("1", "2", "3", "4", "5.1", "5.2", "6", "7", "8"):
        assert by_label[lbl] == "PASS", lbl


def test_regression_fail_parses_l6_fail_and_owned_meetings_quirk():
    levels = reg.parse_results("regression-smoke", fx("regression_fail.txt"))
    by_label = statuses(levels)
    assert by_label["6"] == "FAIL"
    # The rich table renders the owned-meetings row as "Lowned-meetings" (no
    # space between the L prefix and the label) — the row must still parse
    # with label "owned-meetings", not "owned-meetings" mangled some other way.
    assert by_label["owned-meetings"] == "PASS"


# =============================================================================
# none family — reset-smoke-env has no level-line grammar at all
# =============================================================================


def test_none_family_parses_no_levels_regardless_of_content():
    assert reg.parse_results("reset-smoke-env", fx("none_reset_pass.txt")) == ()
    assert reg.parse_results("reset-smoke-env", fx("none_reset_fail.txt")) == ()


# =============================================================================
# classify_run — exit-code cross-check
# =============================================================================


def test_classify_dash_pass_with_a_skip_is_partial():
    outcome = reg.classify_run("booking-smoke", 0, fx("dash_booking_base_pass.txt"))
    assert outcome.status == "PARTIAL"  # B8b SKIP
    assert len(outcome.levels) == 12


def test_classify_dash_decline_with_d7_skip_is_partial():
    outcome = reg.classify_run("booking-smoke", 0, fx("dash_booking_decline_pass.txt"))
    assert outcome.status == "PARTIAL"  # D7 SKIP


def test_classify_dash_config_pass():
    outcome = reg.classify_run("config-smoke", 0, fx("dash_config_pass.txt"))
    assert outcome.status == "PASS"


def test_classify_dash_suspect_missing_terminal_marker():
    # Every level PASSed but the run never printed "ALL PASS" — exit 0 here
    # disagrees with the parsed output's own missing terminal.
    outcome = reg.classify_run("config-smoke", 0, fx("dash_config_suspect_no_terminal.txt"))
    assert outcome.status == "SUSPECT"


def test_classify_dash_feed_fail_exit_1():
    outcome = reg.classify_run("feed-smoke", 1, fx("dash_feed_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_dash_poll_pass():
    outcome = reg.classify_run("poll-smoke", 0, fx("dash_poll_pass.txt"))
    assert outcome.status == "PASS"


def test_classify_dash_poll_fail_exit_1():
    outcome = reg.classify_run("poll-smoke", 1, fx("dash_poll_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_dash_poll_all_skipped_exit_2_is_all_skipped_never_pass():
    outcome = reg.classify_run("poll-smoke", 2, fx("dash_poll_all_skipped.txt"))
    assert outcome.status == "ALL_SKIPPED"


def test_classify_dash_suspect_fail_line_present_but_exit_0():
    outcome = reg.classify_run("booking-smoke", 0, fx("dash_suspect_fail_line_exit0.txt"))
    assert outcome.status == "SUSPECT"


def test_classify_colon_multiuser_empty_stream_exit_0_is_suspect():
    # MINOR-2: an empty/truncated stream with exit 0 must not read as a
    # silent PASS on a colon harness — the missing TOTAL line is itself
    # evidence the captured output disagrees with the exit code.
    outcome = reg.classify_run("multiuser-smoke", 0, "")
    assert outcome.status == "SUSPECT"


def test_classify_colon_ms_empty_stream_exit_0_is_suspect():
    outcome = reg.classify_run("ms-smoke", 0, "")
    assert outcome.status == "SUSPECT"


def test_classify_colon_multiuser_pass():
    outcome = reg.classify_run("multiuser-smoke", 0, fx("colon_multiuser_pass.txt"))
    assert outcome.status == "PASS"


def test_classify_colon_multiuser_fail_exit_1():
    outcome = reg.classify_run("multiuser-smoke", 1, fx("colon_multiuser_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_colon_meeting_pass_with_skip_is_partial_not_all_skipped():
    outcome = reg.classify_run("meeting-smoke", 0, fx("colon_meeting_pass_with_skip.txt"))
    assert outcome.status == "PARTIAL"


def test_classify_colon_meeting_all_skipped_exit_2():
    outcome = reg.classify_run("meeting-smoke", 2, fx("colon_meeting_all_skipped.txt"))
    assert outcome.status == "ALL_SKIPPED"


def test_classify_colon_meeting_all_skip_but_exit_0_is_suspect():
    # The harness itself should have exited 2 (compute_exit_code) whenever
    # every parsed level is SKIP — an exit-0 report of that same content is
    # evidence the parse and the exit code disagree, not a genuine pass.
    outcome = reg.classify_run("meeting-smoke", 0, fx("colon_meeting_all_skipped.txt"))
    assert outcome.status == "SUSPECT"


def test_classify_colon_ms_pass():
    outcome = reg.classify_run("ms-smoke", 0, fx("colon_ms_pass.txt"))
    assert outcome.status == "PASS"


def test_classify_colon_ms_fail_exit_1():
    outcome = reg.classify_run("ms-smoke", 1, fx("colon_ms_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_regression_pass():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_pass.txt"))
    assert outcome.status == "PASS"


def test_classify_regression_fail_exit_1():
    outcome = reg.classify_run("regression-smoke", 1, fx("regression_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_regression_suspect_missing_total_line():
    # Truncate the fixture to drop the TOTAL line — exit 0 with no
    # authoritative terminal is SUSPECT even though every parsed row PASSed.
    text = fx("regression_pass.txt")
    truncated = "\n".join(
        line for line in text.splitlines() if not line.startswith("TOTAL")
    )
    outcome = reg.classify_run("regression-smoke", 0, truncated)
    assert outcome.status == "SUSPECT"


def test_classify_none_reset_smoke_env_pass_exit_0():
    outcome = reg.classify_run("reset-smoke-env", 0, fx("none_reset_pass.txt"))
    assert outcome.status == "PASS"
    assert outcome.levels == ()


def test_classify_none_reset_smoke_env_fail_exit_1():
    outcome = reg.classify_run("reset-smoke-env", 1, fx("none_reset_fail.txt"))
    assert outcome.status == "FAIL"


def test_classify_exit_2_on_a_pass01_harness_is_fail_not_all_skipped():
    # argparse usage errors (SystemExit(2)) on a plain pass01 harness are not
    # the pass012 all-skipped convention — they're a hard failure.
    outcome = reg.classify_run("config-smoke", 2, "")
    assert outcome.status == "FAIL"


def test_classify_no_level_line_at_all_with_nonzero_exit_is_fail_with_detail():
    outcome = reg.classify_run("feed-smoke", 1, "Traceback (most recent call last):\n  ...\n")
    assert outcome.status == "FAIL"
    assert outcome.levels == ()
    assert "log" in outcome.detail.lower()


def test_classify_unexpected_exit_code_is_fail():
    outcome = reg.classify_run("config-smoke", 137, "")
    assert outcome.status == "FAIL"


# =============================================================================
# R2 — regression SKIP rows
# =============================================================================


def test_regression_skip_row_parses_as_skip_with_its_notes():
    levels = reg.parse_results("regression-smoke", fx("regression_skip_mixed.txt"))
    by_label = statuses(levels)
    assert by_label == {"1": "PASS", "owned-meetings": "SKIP"}
    om = [lv for lv in levels if lv.label == "owned-meetings"][0]
    assert om.notes.startswith("SKIP:")
    assert [lv for lv in levels if lv.label == "1"][0].notes == ""


def test_regression_pass_row_with_skip_notes_is_a_skip():
    # An older render that kept PASS in the status cell but marked the skip
    # in Notes is still a SKIP, never a PASS.
    row = "│ Lowned-meetings │ PASS   │ 200  │         - │       - │     2.4 │ SKIP: no attendee │"
    levels = reg.parse_results("regression-smoke", row)
    assert [(lv.label, lv.status) for lv in levels] == [("owned-meetings", "SKIP")]


def test_classify_regression_some_skipped_exit_0_is_partial_with_skip_chip():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_skip_mixed.txt"),
                               mode="google", expected_levels=("1", "owned-meetings"))
    assert outcome.status == "PARTIAL"
    assert statuses(outcome.levels)["owned-meetings"] == "SKIP"


def test_classify_regression_all_skipped_exit_2_is_all_skipped():
    outcome = reg.classify_run("regression-smoke", 2, fx("regression_all_skipped.txt"),
                               mode="google", expected_levels=("owned-meetings",))
    assert outcome.status == "ALL_SKIPPED"


def test_classify_regression_all_skipped_exit_0_is_suspect():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_all_skipped.txt"),
                               mode="google", expected_levels=("owned-meetings",))
    assert outcome.status == "SUSPECT"


def test_regression_harness_is_pass012():
    assert reg.HARNESSES["regression-smoke"].exit_convention == "pass012"


# =============================================================================
# R3 — expected levels and totals
# =============================================================================


def test_classify_regression_total_0_of_0_is_never_pass():
    text = "TOTAL 0/0  wall=0.1s  skipped=0\n"
    outcome = reg.classify_run("regression-smoke", 0, text, mode="google", expected_levels=())
    assert outcome.status == "SUSPECT"


def test_classify_regression_missing_expected_level_is_suspect():
    text = "\n".join(ln for ln in fx("regression_pass.txt").splitlines() if "│ L8 " not in ln)
    outcome = reg.classify_run("regression-smoke", 0, text, mode="google")
    assert outcome.status == "SUSPECT"
    assert "8" in outcome.detail


def test_classify_regression_total_disagreeing_with_expected_count_is_suspect():
    text = fx("regression_pass.txt").replace("TOTAL 9/9", "TOTAL 9/10")
    outcome = reg.classify_run("regression-smoke", 0, text, mode="google")
    assert outcome.status == "SUSPECT"


def test_classify_regression_default_expected_levels_are_the_registry_defaults():
    # No expected_levels: the registry's default tuple (L1..L8 incl 5.1/5.2).
    assert reg.classify_run("regression-smoke", 0, fx("regression_pass.txt")).status == "PASS"
    two = fx("regression_skip_mixed.txt")
    assert reg.classify_run("regression-smoke", 0, two).status == "SUSPECT"


def test_classify_multiuser_subset_run_matches_its_explicit_levels():
    text = "\n".join([
        "  M1: PASS  (1.0s)  ", "  M2: PASS  (1.0s)  ", "TOTAL 2/2",
    ])
    assert reg.classify_run("multiuser-smoke", 0, text, mode="default",
                            expected_levels=("1", "2")).status == "PASS"
    assert reg.classify_run("multiuser-smoke", 0, text, mode="default").status == "SUSPECT"


def test_classify_multiuser_missing_level_is_suspect():
    text = "\n".join(ln for ln in fx("colon_multiuser_pass.txt").splitlines() if "M8:" not in ln)
    text = text.replace("TOTAL 8/8", "TOTAL 7/7")
    outcome = reg.classify_run("multiuser-smoke", 0, text, mode="default")
    assert outcome.status == "SUSPECT"
    assert "M8" in outcome.detail


def test_classify_multiuser_total_not_all_passed_is_suspect():
    text = fx("colon_multiuser_pass.txt").replace("TOTAL 8/8", "TOTAL 7/8")
    assert reg.classify_run("multiuser-smoke", 0, text, mode="default").status == "SUSPECT"


def test_classify_meeting_mode_levels_are_the_expected_set():
    text = fx("colon_meeting_pass_with_skip.txt")
    assert reg.classify_run("meeting-smoke", 0, text, mode="2-account").status == "PARTIAL"
    assert reg.classify_run("meeting-smoke", 0, text, mode="3-account").status == "SUSPECT"


def test_classify_ms_pass_with_default_levels():
    assert reg.classify_run("ms-smoke", 0, fx("colon_ms_pass.txt"), mode="default").status == "PASS"


def test_classify_skip_aware_total_counts_must_add_up():
    text = fx("colon_ms_pass.txt").replace("TOTAL pass=6 skipped=0 of 6", "TOTAL pass=5 skipped=0 of 6")
    assert reg.classify_run("ms-smoke", 0, text, mode="default").status == "SUSPECT"


def test_classify_identity_summary_pass_with_a_skipped_step_is_partial():
    outcome = reg.classify_run("identity-smoke", 0, fx("colon_identity_summary_pass.txt"), mode="default")
    assert outcome.status == "PARTIAL"
    assert statuses(outcome.levels)["I7"] == "SKIP"


def test_classify_identity_summary_with_steps_not_run_but_exit_0_is_suspect():
    text = fx("colon_identity_summary_fail.txt")
    assert reg.classify_run("identity-smoke", 1, text, mode="default").status == "FAIL"
    assert reg.classify_run("identity-smoke", 0, text, mode="default").status == "SUSPECT"


def test_classify_delegation_summary_pass():
    outcome = reg.classify_run("delegation-smoke", 0, fx("colon_delegation_summary_pass.txt"), mode="default")
    assert outcome.status == "PASS"
    assert len(outcome.levels) == 15


def test_classify_identity_empty_summary_exit_0_is_suspect():
    assert reg.classify_run("identity-smoke", 0, "", mode="default").status == "SUSPECT"


def test_classify_poll_unknown_step_label_is_suspect():
    outcome = reg.classify_run("poll-smoke", 0, fx("dash_poll_unknown_label_exit0.txt"))
    assert outcome.status == "SUSPECT"
    assert "P8" in outcome.detail


# =============================================================================
# R4 — residue after a green run
# =============================================================================


def test_dirty_cleanup_lines_reads_items_and_critical_lines():
    lines = reg.dirty_cleanup_lines(fx("dash_booking_dirty_cleanup_exit0.txt"))
    assert lines[0] == "calendar event evt_123 DELETE answered 500"
    assert lines[1].startswith("CRITICAL: TURNSTILE_SECRET restore NOT verified")
    assert len(lines) == 2


def test_dirty_cleanup_lines_empty_header_is_clean():
    # poll-smoke prints the header even when nothing is left.
    assert reg.dirty_cleanup_lines(fx("dash_poll_pass.txt")) == []


def test_dirty_cleanup_lines_bare_critical_line():
    assert reg.dirty_cleanup_lines("ALL PASS\nCRITICAL: secret not restored\n") == ["CRITICAL: secret not restored"]


def test_classify_exit_0_with_residue_is_suspect_naming_it():
    outcome = reg.classify_run("booking-smoke", 0, fx("dash_booking_dirty_cleanup_exit0.txt"))
    assert outcome.status == "SUSPECT"
    assert "evt_123" in outcome.detail


def test_classify_clean_booking_runs_are_not_suspect():
    # No residue: the B8b / D7 skips make them PARTIAL, never SUSPECT.
    assert reg.classify_run("booking-smoke", 0, fx("dash_booking_base_pass.txt")).status == "PARTIAL"
    assert reg.classify_run("booking-smoke", 0, fx("dash_booking_decline_pass.txt")).status == "PARTIAL"


# =============================================================================
# R5 — reset-smoke-env needs its live terminal; a dry run is DRY_RUN
# =============================================================================


def test_classify_reset_dry_run_is_dry_run_never_pass():
    outcome = reg.classify_run("reset-smoke-env", 0, fx("none_reset_dry_run.txt"),
                               mode="google", extra_args=("--dry-run",))
    assert outcome.status == "DRY_RUN"


def test_classify_reset_would_seed_without_the_flag_is_still_dry_run():
    outcome = reg.classify_run("reset-smoke-env", 0, fx("none_reset_dry_run.txt"), mode="google")
    assert outcome.status == "DRY_RUN"


def test_classify_reset_without_seeded_line_exit_0_is_suspect():
    assert reg.classify_run("reset-smoke-env", 0, "", mode="google").status == "SUSPECT"
    assert reg.classify_run("reset-smoke-env", 0, "", mode="google",
                            extra_args=("--dry-run",)).status == "SUSPECT"


def test_classify_reset_clear_all_needs_the_cleared_line():
    assert reg.classify_run("reset-smoke-env", 0, fx("none_reset_clear_all_pass.txt"), mode="google",
                            extra_args=("--clear-all",)).status == "PASS"
    assert reg.classify_run("reset-smoke-env", 0, fx("none_reset_pass.txt"), mode="google",
                            extra_args=("--clear-all",)).status == "SUSPECT"


# =============================================================================
# R6 — exit 2 is ALL_SKIPPED only with the harness's own marker
# =============================================================================


def test_classify_pass012_exit_2_without_marker_is_fail():
    outcome = reg.classify_run("poll-smoke", 2, "usage: poll-smoke.py [-h]\nerror: unrecognized arguments\n")
    assert outcome.status == "FAIL"
    assert "without an all-skipped marker" in outcome.detail


def test_classify_poll_nothing_genuinely_exercised_is_all_skipped():
    text = "\nCLEANUP — cleaned:\nCLEANUP — NOT cleaned:\n\n=== SUMMARY ===\n\nnothing genuinely exercised\n"
    assert reg.classify_run("poll-smoke", 2, text).status == "ALL_SKIPPED"


def test_classify_meeting_exit_2_without_banner_is_fail():
    text = fx("colon_meeting_all_skipped.txt").replace("ALL SCENARIOS SKIPPED", "")
    assert reg.classify_run("meeting-smoke", 2, text).status == "FAIL"


def test_classify_ms_all_skipped_exit_2():
    assert reg.classify_run("ms-smoke", 2, fx("colon_ms_all_skipped.txt"),
                            mode="default", expected_levels=("6",)).status == "ALL_SKIPPED"


def test_classify_ms_exit_2_without_banner_is_fail():
    text = fx("colon_ms_all_skipped.txt").replace("ALL STEPS SKIPPED", "")
    assert reg.classify_run("ms-smoke", 2, text, mode="default").status == "FAIL"


# =============================================================================
# R7 — webhook-check / feed-check modes classify on their own lines
# =============================================================================


def test_classify_webhook_check_pass():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_webhook_check_pass.txt"),
                               mode="webhook-check")
    assert outcome.status == "PASS"
    assert statuses(outcome.levels) == {"webhook-check": "PASS", "webhook-check model": "PASS"}


def test_classify_webhook_check_missing_model_line_is_suspect():
    text = "\n".join(ln for ln in fx("regression_webhook_check_pass.txt").splitlines() if "model OK" not in ln)
    assert reg.classify_run("regression-smoke", 0, text, mode="webhook-check").status == "SUSPECT"


def test_classify_webhook_check_cleanup_problem_is_suspect():
    text = fx("regression_webhook_check_pass.txt") + \
        "webhook-check cleanup: could not delete event evt_9: 500\n"
    assert reg.classify_run("regression-smoke", 0, text, mode="webhook-check").status == "SUSPECT"


def test_classify_feed_check_pass():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_feed_check_pass.txt"), mode="feed-check")
    assert outcome.status == "PASS"


def test_classify_feed_check_feature_off_exit_2_is_all_skipped():
    outcome = reg.classify_run("regression-smoke", 2, fx("regression_feed_check_skipped.txt"), mode="feed-check")
    assert outcome.status == "ALL_SKIPPED"


def test_classify_feed_check_skip_line_with_exit_0_is_suspect():
    outcome = reg.classify_run("regression-smoke", 0, fx("regression_feed_check_skipped.txt"), mode="feed-check")
    assert outcome.status == "SUSPECT"


def test_classify_webhook_check_exit_2_is_fail():
    assert reg.classify_run("regression-smoke", 2, "", mode="webhook-check").status == "FAIL"


# =============================================================================
# R8 / E5 — every level skipped, and not-full-pass terminals
# =============================================================================


def test_classify_all_skip_on_a_pass01_harness_exit_0_is_suspect():
    text = "C1 SKIP — no token\nC2 SKIP — no token\nALL PASS\n"
    assert reg.classify_run("config-smoke", 0, text).status == "SUSPECT"


def test_classify_engine_no_tail_is_partial_never_pass():
    outcome = reg.classify_run("engine-smoke", 0, fx("dash_engine_partial.txt"), mode="auto")
    assert outcome.status == "PARTIAL"
    assert "PARTIAL" not in labels(outcome.levels)
    assert statuses(outcome.levels)["F2"] == "SKIP"


def test_classify_any_skipped_level_demotes_pass_to_partial_for_every_parser():
    # booking prints "B8b SKIP" / "D7 SKIP" then ALL PASS; meeting and
    # identity carry SKIP-via-notes; regression a SKIP row. None is a full pass.
    cases = [
        ("booking-smoke", None, fx("dash_booking_base_pass.txt"), None),
        ("booking-smoke", None, fx("dash_booking_decline_pass.txt"), None),
        ("timezone-smoke", None, fx("dash_timezone_pass_with_skip.txt"), None),
        ("meeting-smoke", "2-account", fx("colon_meeting_pass_with_skip.txt"), None),
        ("identity-smoke", "default", fx("colon_identity_summary_pass.txt"), None),
        ("regression-smoke", "google", fx("regression_skip_mixed.txt"), ("1", "owned-meetings")),
    ]
    for name, mode, text, expected in cases:
        kw = {"mode": mode} if mode else {}
        if expected is not None:
            kw["expected_levels"] = expected
        outcome = reg.classify_run(name, 0, text, **kw)
        assert outcome.status == "PARTIAL", (name, outcome)
        assert "SKIP" in outcome.detail


def test_classify_fully_green_runs_stay_pass():
    base = fx("dash_booking_base_pass.txt").replace(
        "B8b SKIP — the owner's Sent folder is not readable", "B8b PASS — owner notice sent")
    assert reg.classify_run("booking-smoke", 0, base).status == "PASS"
    assert reg.classify_run("timezone-smoke", 0,
                            fx("dash_timezone_pass_with_skip.txt").replace("Z1.tz SKIP", "Z1.tz PASS")
                            ).status == "PASS"


def test_classify_all_skipped_stays_suspect_not_partial():
    assert reg.classify_run("meeting-smoke", 0, fx("colon_meeting_all_skipped.txt")).status == "SUSPECT"


def test_classify_poll_run_with_skips_is_partial():
    outcome = reg.classify_run("poll-smoke", 0, fx("dash_poll_pass_with_skips.txt"))
    assert outcome.status == "PARTIAL"
    assert statuses(outcome.levels)["P3-mail"] == "SKIP"


# =============================================================================
# classify_run(output_unavailable=True) — a caller with no captured stream at
# all: exit-code-only, SUSPECT never fires. The runner no longer takes this
# path: its interactive harnesses (identity-smoke, delegation-smoke) write a
# summary file (SMOKE_SUMMARY_PATH) that goes through the normal classify_run
# path; these pin the fallback API itself.
# =============================================================================


def test_classify_output_unavailable_exit_0_is_pass():
    outcome = reg.classify_run("poll-smoke", 0, "", output_unavailable=True)
    assert outcome.status == "PASS"
    assert outcome.levels == ()
    assert "output not captured" in outcome.detail


def test_classify_output_unavailable_exit_1_is_fail():
    outcome = reg.classify_run("poll-smoke", 1, "", output_unavailable=True)
    assert outcome.status == "FAIL"
    assert outcome.levels == ()
    assert "output not captured" in outcome.detail


def test_classify_output_unavailable_exit_2_is_all_skipped():
    outcome = reg.classify_run("poll-smoke", 2, "", output_unavailable=True)
    assert outcome.status == "ALL_SKIPPED"
    assert outcome.levels == ()
    assert "output not captured" in outcome.detail


def test_classify_output_unavailable_ignores_any_text_content():
    # Even text that WOULD normally trigger SUSPECT (a FAIL line with exit 0)
    # must be ignored entirely under output_unavailable — there's nothing to
    # cross-check against.
    outcome = reg.classify_run("poll-smoke", 0, "P3 FAIL — should be irrelevant here",
                               output_unavailable=True)
    assert outcome.status == "PASS"


if __name__ == "__main__":
    sys.exit(__import__("pytest").main([__file__, "-v"]))
