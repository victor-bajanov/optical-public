# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guard for bin/poll-smoke.py's pure decision logic: harness-ownership
matching (poll titles, imported-meeting tasks, poll-tagged bookings — the
lineage-robust cleanup style of bin/test_smoke_harness_predicate.py, adapted
to the meeting-poll tables), grid-response cell selection (overlapping vs
disjoint paint pairs), the post-wave nudge-guard predicate, the client-asset /
bootstrap-attribute page checks the nudge step relies on, and the Mon-Thu run
gate (mirrors L6's weekend caveat).

Run: uv run bin/test_poll_smoke_predicate.py
"""
from __future__ import annotations

import base64
import importlib.util
import os
import sys
from datetime import date, datetime, timezone
from pathlib import Path

import httpx
import pytest

_spec = importlib.util.spec_from_file_location(
    "poll_smoke", Path(__file__).parent / "poll-smoke.py"
)
assert _spec and _spec.loader, "could not load poll-smoke module"
poll_smoke = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = poll_smoke
_spec.loader.exec_module(poll_smoke)


# =============================================================================
# is_run_day_ok — Mon-Thu gate (mirrors L6's weekend caveat)
# =============================================================================


def test_monday_is_ok():
    assert poll_smoke.is_run_day_ok(date(2026, 8, 17)) is True  # Monday


def test_thursday_is_ok():
    assert poll_smoke.is_run_day_ok(date(2026, 8, 20)) is True  # Thursday


def test_friday_is_not_ok():
    assert poll_smoke.is_run_day_ok(date(2026, 8, 21)) is False  # Friday


def test_saturday_is_not_ok():
    assert poll_smoke.is_run_day_ok(date(2026, 8, 22)) is False  # Saturday


def test_sunday_is_not_ok():
    assert poll_smoke.is_run_day_ok(date(2026, 8, 23)) is False  # Sunday


# =============================================================================
# poll_title_is_harness — title-based sledgehammer match (reset-smoke-env style)
# =============================================================================


def test_pollsmoke_title_matches():
    assert poll_smoke.poll_title_is_harness("[pollsmoke] P1 create") is True


def test_foreign_title_does_not_match():
    # Must not sweep up a real user's poll that merely happens to start
    # similarly — same false-positive concern as regression-smoke's
    # test_foreign_title_with_regsmoke_prefix_is_not_matched.
    assert poll_smoke.poll_title_is_harness("Quarterly planning sync") is False


def test_title_containing_prefix_midstring_does_not_match():
    assert poll_smoke.poll_title_is_harness("Re: [pollsmoke] forwarded") is False


def test_non_string_title_does_not_match():
    assert poll_smoke.poll_title_is_harness(None) is False


# =============================================================================
# task_is_pollsmoke_meeting_import — the P6 lookup (and cleanup safety net)
# =============================================================================


def test_task_matches_by_meeting_source_and_event_id():
    t = {"source": {"kind": "meeting", "external_id": "gcal-evt-1"}}
    assert poll_smoke.task_is_pollsmoke_meeting_import(t, {"gcal-evt-1"}) is True


def test_task_does_not_match_unrelated_event_id():
    t = {"source": {"kind": "meeting", "external_id": "gcal-evt-OTHER"}}
    assert poll_smoke.task_is_pollsmoke_meeting_import(t, {"gcal-evt-1"}) is False


def test_task_does_not_match_non_meeting_kind():
    # A task with the right external_id but the wrong source.kind must not
    # match — e.g. an unrelated mcp-sourced task that happens to reuse an id.
    t = {"source": {"kind": "mcp", "external_id": "gcal-evt-1"}}
    assert poll_smoke.task_is_pollsmoke_meeting_import(t, {"gcal-evt-1"}) is False


def test_task_with_no_source_does_not_match():
    assert poll_smoke.task_is_pollsmoke_meeting_import({}, {"gcal-evt-1"}) is False


# =============================================================================
# booking_is_pollsmoke — bookings-table cleanup safety net
# =============================================================================


def test_booking_matches_known_poll_id():
    b = {"id": "bk1", "poll_id": "poll-abc"}
    assert poll_smoke.booking_is_pollsmoke(b, {"poll-abc"}) is True


def test_booking_with_no_poll_id_does_not_match():
    # An ordinary booking-page claim never sets poll_id — must never be swept.
    b = {"id": "bk2", "poll_id": None}
    assert poll_smoke.booking_is_pollsmoke(b, {"poll-abc"}) is False


def test_booking_with_unrelated_poll_id_does_not_match():
    b = {"id": "bk3", "poll_id": "poll-someone-elses"}
    assert poll_smoke.booking_is_pollsmoke(b, {"poll-abc"}) is False


# =============================================================================
# poll_booking_rows — P5's row filter, wired onto booking_is_pollsmoke
# (2026-08-17 adversarial-review finding 4: booking_is_pollsmoke was dead
# code with live tests; GET /v1/bookings now exposes poll_id (W2), so P5
# uses it directly instead of a hand-rolled `b.get("poll_id") == poll_id`.)
# =============================================================================


def test_poll_booking_rows_filters_to_the_matching_poll():
    bookings = [
        {"id": "b1", "poll_id": "poll-abc", "status": "confirmed"},
        {"id": "b2", "poll_id": None, "status": "confirmed"},
        {"id": "b3", "poll_id": "poll-other", "status": "confirmed"},
    ]
    assert poll_smoke.poll_booking_rows(bookings, "poll-abc") == [bookings[0]]


def test_poll_booking_rows_empty_when_nothing_matches():
    bookings = [{"id": "b2", "poll_id": None, "status": "confirmed"}]
    assert poll_smoke.poll_booking_rows(bookings, "poll-abc") == []


def test_poll_booking_rows_empty_list_input():
    assert poll_smoke.poll_booking_rows([], "poll-abc") == []


# =============================================================================
# booking_wait_outcome / booking_wait_timeout_message — P5's confirm-wait
# retry loop (2026-08-17 adversarial-review finding 1): the worker publishes
# poll status "booked" (casSetBooked, polls/booking.ts:609) BEFORE
# confirmBooking flips the bookings row reserving->confirmed (:625), so a
# one-shot GET /v1/bookings can catch a transient "reserving" row — that must
# read differently from no row appearing at all (a real regression/field
# drop).
# =============================================================================


def test_booking_wait_outcome_confirmed():
    assert poll_smoke.booking_wait_outcome([{"status": "confirmed"}]) == "confirmed"


def test_booking_wait_outcome_reserving():
    assert poll_smoke.booking_wait_outcome([{"status": "reserving"}]) == "reserving"


def test_booking_wait_outcome_missing_when_no_rows():
    assert poll_smoke.booking_wait_outcome([]) == "missing"


def test_booking_wait_timeout_message_reserving_names_the_documented_edge():
    msg = poll_smoke.booking_wait_timeout_message("reserving", "poll-abc", 10.0, [{"status": "reserving"}])
    assert "reserving" in msg
    assert "confirmBooking" in msg
    assert "documented edge" in msg


def test_booking_wait_timeout_message_missing_names_regression_not_wedge():
    msg = poll_smoke.booking_wait_timeout_message("missing", "poll-abc", 10.0, [])
    assert "no row" in msg
    assert "poll-abc" in msg
    assert "regression" in msg
    assert "confirmBooking" not in msg


def test_booking_wait_timeout_message_reserving_and_missing_texts_differ():
    reserving_msg = poll_smoke.booking_wait_timeout_message("reserving", "poll-abc", 10.0, [{"status": "reserving"}])
    missing_msg = poll_smoke.booking_wait_timeout_message("missing", "poll-abc", 10.0, [])
    assert reserving_msg != missing_msg


# =============================================================================
# bookings_disabled_by_flag / bookings_feature_disabled_message — P5's 403
# special case (2026-08-17 adversarial-review finding 2): GET /v1/bookings
# sits behind BOOKING_PAGE_ENABLED, which polls don't otherwise depend on —
# that 403 must read as a harness dependency, not a poll bug.
# =============================================================================


def test_bookings_disabled_by_flag_true_for_feature_disabled_403():
    assert poll_smoke.bookings_disabled_by_flag(403, {"error": "feature_disabled"}) is True


def test_bookings_disabled_by_flag_false_for_a_different_403():
    assert poll_smoke.bookings_disabled_by_flag(403, {"error": "unauthorized"}) is False


def test_bookings_disabled_by_flag_false_for_a_non_403_status():
    assert poll_smoke.bookings_disabled_by_flag(200, {"error": "feature_disabled"}) is False


def test_bookings_feature_disabled_message_names_the_flag_and_the_harness_dependency():
    msg = poll_smoke.bookings_feature_disabled_message()
    assert "BOOKING_PAGE_ENABLED" in msg
    assert "harness dependency" in msg
    assert "not a poll failure" in msg


# =============================================================================
# nudge_is_permitted — post-wave contract: manual nudge is OPEN-only
# =============================================================================


def test_nudge_permitted_when_open():
    assert poll_smoke.nudge_is_permitted("open") is True


def test_nudge_not_permitted_when_needs_attention():
    # Pre-wave-3 behaviour allowed this; the post-wave contract this harness
    # is written against (decision D4 / M5) narrows nudge to OPEN only.
    assert poll_smoke.nudge_is_permitted("needs_attention") is False


def test_nudge_not_permitted_when_booked():
    assert poll_smoke.nudge_is_permitted("booked") is False


def test_nudge_not_permitted_when_cancelled():
    assert poll_smoke.nudge_is_permitted("cancelled") is False


# =============================================================================
# overlapping_choice / disjoint_choices — deterministic cell-pair selection
# =============================================================================


def test_overlapping_choice_is_deterministic_and_sorted():
    paintable = ["2026-08-18T02:00:00Z", "2026-08-18T01:00:00Z", "2026-08-18T03:00:00Z"]
    assert poll_smoke.overlapping_choice(paintable, count=2) == [
        "2026-08-18T01:00:00Z",
        "2026-08-18T02:00:00Z",
    ]


def test_overlapping_choice_raises_when_too_few_cells():
    import pytest

    with pytest.raises(ValueError):
        poll_smoke.overlapping_choice(["2026-08-18T01:00:00Z"], count=3)


def test_disjoint_choices_returns_two_non_overlapping_singletons():
    paintable = ["2026-08-18T02:00:00Z", "2026-08-18T01:00:00Z", "2026-08-18T03:00:00Z"]
    a, b = poll_smoke.disjoint_choices(paintable)
    assert set(a).isdisjoint(set(b))
    assert a == ["2026-08-18T01:00:00Z"]
    assert b == ["2026-08-18T03:00:00Z"]


def test_disjoint_choices_raises_when_fewer_than_two_cells():
    import pytest

    with pytest.raises(ValueError):
        poll_smoke.disjoint_choices(["2026-08-18T01:00:00Z"])


def test_disjoint_choices_raises_when_only_one_distinct_cell():
    # Guards against a caller accidentally passing duplicate entries for what
    # is really a single paintable cell — deduped, that is still len < 2.
    import pytest

    with pytest.raises(ValueError):
        poll_smoke.disjoint_choices(["2026-08-18T01:00:00Z", "2026-08-18T01:00:00Z"])


# =============================================================================
# edit_invitee_c_email — EDIT mode's third invitee reuses A's mailbox via a
# '+' subaddress (Card D: poll-smoke only has two real invitee mailboxes)
# =============================================================================


def test_edit_invitee_c_email_tags_the_local_part():
    assert poll_smoke.edit_invitee_c_email("invitee-a@example.com") == "invitee-a+editc@example.com"


def test_edit_invitee_c_email_is_distinct_from_the_base_address():
    base = "invitee-a@example.com"
    assert poll_smoke.edit_invitee_c_email(base) != base


def test_edit_invitee_c_email_preserves_the_domain():
    tagged = poll_smoke.edit_invitee_c_email("someone@sub.example.org")
    assert tagged.endswith("@sub.example.org")


def test_edit_invitee_c_email_is_deterministic():
    # Same input -> same output every call (no randomness/uniqueness suffix),
    # so a re-run's cleanup sweep and a mid-run resolve_token call agree on
    # the same address without threading it through extra state.
    a = "invitee-a@example.com"
    assert poll_smoke.edit_invitee_c_email(a) == poll_smoke.edit_invitee_c_email(a)


# =============================================================================
# deadline_extension_target — EDIT mode's deadline-arm PATCH target, derived
# from the poll's ACTUAL current deadline (not an assumed/hardcoded value),
# capped so it never crosses validateDeadline's own rangeEnd ceiling
# =============================================================================


def test_deadline_extension_target_extends_by_the_requested_hours():
    got = poll_smoke.deadline_extension_target("2026-08-18T10:00:00Z", "2026-08-25", extend_hours=1.0)
    assert got == "2026-08-18T11:00:00Z"


def test_deadline_extension_target_is_strictly_later_than_current():
    current = "2026-08-18T10:00:00Z"
    got = poll_smoke.deadline_extension_target(current, "2026-08-25", extend_hours=1.0)
    from datetime import datetime

    assert datetime.fromisoformat(got.replace("Z", "+00:00")) > datetime.fromisoformat(current.replace("Z", "+00:00"))


def test_deadline_extension_target_caps_at_rangeend_ceiling():
    # current + 1h would cross into the next day; the ceiling
    # (rangeEnd 23:59:00Z, a minute of margin short of validateDeadline's own
    # 23:59:59Z bound) must win instead.
    got = poll_smoke.deadline_extension_target("2026-08-18T23:30:00Z", "2026-08-18", extend_hours=1.0)
    assert got == "2026-08-18T23:59:00Z"


def test_deadline_extension_target_raises_when_no_room_left():
    # current is already AT the ceiling — there is nothing left to extend
    # into within rangeEnd, which is a setup bug (an operator-widened
    # POLL_SMOKE_DEADLINE_HOURS eating the whole range), not something to
    # silently paper over with a same-or-earlier "extension".
    import pytest

    with pytest.raises(AssertionError):
        poll_smoke.deadline_extension_target("2026-08-18T23:59:00Z", "2026-08-18", extend_hours=1.0)


def test_deadline_extension_target_output_ends_with_z():
    got = poll_smoke.deadline_extension_target("2026-08-18T10:00:00Z", "2026-08-25", extend_hours=1.0)
    assert got.endswith("Z")
    assert "+00:00" not in got


# =============================================================================
# bookbest_poll_range / bookbest_cell_choice — T2 (2026-08-17 hardening):
# BOOKBEST gets its own +3->+9-day range and a robust, slack-y cell pick
# instead of paintableCells[0] (the zero-slack lone-hole bug in todo.md
# "poll-smoke BOOKBEST stakes its only candidate on a zero-slack slot")
# =============================================================================

_NOW = datetime(2026, 8, 17, 0, 0, 0, tzinfo=timezone.utc)  # Monday 00:00Z


def test_bookbest_poll_range_is_three_to_nine_days_out():
    start, end = poll_smoke.bookbest_poll_range(_NOW)
    assert (start, end) == ("2026-08-20", "2026-08-26")


def test_bookbest_poll_range_differs_from_shared_poll_range():
    # The shared poll_range stays +1 -> +7 for every other mode — BOOKBEST's
    # own range must not collide with it.
    assert poll_smoke.poll_range(_NOW) == ("2026-08-18", "2026-08-24")
    assert poll_smoke.bookbest_poll_range(_NOW) != poll_smoke.poll_range(_NOW)


def test_bookbest_cell_choice_picks_the_slack_middle_cell_over_a_lone_hole():
    paintable = [
        "2026-08-19T09:00:00Z",
        "2026-08-19T09:30:00Z",  # slack: both neighbours (09:00/10:00) present
        "2026-08-19T10:00:00Z",
        "2026-08-20T14:00:00Z",  # lone hole: 13:30/14:30 both absent
    ]
    # 14:00 on the 20th is chronologically later but has no neighbours, so
    # despite the "prefer latest" rule it must be skipped in favour of the
    # slack cell.
    assert poll_smoke.bookbest_cell_choice(paintable, _NOW) == "2026-08-19T09:30:00Z"


def test_bookbest_cell_choice_respects_the_48h_floor():
    paintable = [
        # < 48h out from _NOW (2026-08-17T00:00Z), even though it has slack
        # on both sides — must be excluded.
        "2026-08-17T00:30:00Z",
        "2026-08-17T01:00:00Z",
        "2026-08-17T01:30:00Z",
        # >= 48h out, also with slack on both sides — the only eligible pick.
        "2026-08-20T15:00:00Z",
        "2026-08-20T15:30:00Z",
        "2026-08-20T16:00:00Z",
    ]
    assert poll_smoke.bookbest_cell_choice(paintable, _NOW) == "2026-08-20T15:30:00Z"


def test_bookbest_cell_choice_prefers_latest_qualifying_day_and_time():
    paintable = [
        "2026-08-19T09:00:00Z",
        "2026-08-19T09:30:00Z",
        "2026-08-19T10:00:00Z",
        "2026-08-20T15:00:00Z",
        "2026-08-20T15:30:00Z",
        "2026-08-20T16:00:00Z",
    ]
    assert poll_smoke.bookbest_cell_choice(paintable, _NOW) == "2026-08-20T15:30:00Z"


def test_bookbest_cell_choice_is_deterministic_regardless_of_input_order():
    paintable = [
        "2026-08-19T09:00:00Z",
        "2026-08-19T09:30:00Z",
        "2026-08-19T10:00:00Z",
        "2026-08-20T15:00:00Z",
        "2026-08-20T15:30:00Z",
        "2026-08-20T16:00:00Z",
    ]
    forward = poll_smoke.bookbest_cell_choice(paintable, _NOW)
    backward = poll_smoke.bookbest_cell_choice(list(reversed(paintable)), _NOW)
    assert forward == backward == "2026-08-20T15:30:00Z"


def test_bookbest_cell_choice_raises_when_nothing_qualifies():
    import pytest

    # Every cell is either a lone hole or inside the 48h floor.
    paintable = ["2026-08-17T09:00:00Z", "2026-08-25T09:00:00Z"]
    with pytest.raises(AssertionError) as exc:
        poll_smoke.bookbest_cell_choice(paintable, _NOW)
    assert "2026-08-17T09:00:00Z" in str(exc.value)
    assert "2026-08-25T09:00:00Z" in str(exc.value)


def test_bookbest_cell_choice_matches_worker_millisecond_precision_format():
    # worker/src/polls/grid.ts's cell list is built with
    # `new Date(t).toISOString()` (grid.ts:148-150), which ALWAYS renders
    # millisecond precision (e.g. "...T15:30:00.000Z") — the live worker
    # never emits the bare-second strings the fixtures above use as
    # shorthand. bookbest_cell_choice must compare INSTANTS, not string
    # renderings, or every real cell classifies as a lone hole (see
    # _instants_equal in bin/regression-smoke.py for the same
    # Z/offset/ms-precision trap on the calendar side).
    paintable = [
        "2026-08-20T15:00:00.000Z",
        "2026-08-20T15:30:00.000Z",  # slack: both neighbours present
        "2026-08-20T16:00:00.000Z",
    ]
    assert poll_smoke.bookbest_cell_choice(paintable, _NOW) == "2026-08-20T15:30:00.000Z"


def test_bookbest_cell_choice_handles_mixed_second_and_millisecond_formats():
    # A grid response is internally consistent (grid.ts renders every cell
    # the same way), but the choice function shouldn't assume a single
    # format — instant comparison must work regardless.
    paintable = [
        "2026-08-20T15:00:00Z",
        "2026-08-20T15:30:00.000Z",
        "2026-08-20T16:00:00Z",
    ]
    assert poll_smoke.bookbest_cell_choice(paintable, _NOW) == "2026-08-20T15:30:00.000Z"


# =============================================================================
# client_asset_referenced — the nudge step's "client JS asset is served" check
# =============================================================================


def test_client_asset_referenced_matches_hashed_src():
    html = '<script type="module" src="/poll/_static/poll.a1b2c3d4.js"></script>'
    assert poll_smoke.client_asset_referenced(html) is True


def test_client_asset_referenced_false_when_absent():
    assert poll_smoke.client_asset_referenced("<html><body>nothing here</body></html>") is False


def test_client_asset_referenced_false_for_flat_unhashed_path():
    # The flat, unhashed path stopped existing when content-hashing landed
    # (same regression booking-smoke.py's BOOKING_CLIENT_SRC_RE guards
    # against) — a stale flat reference must not read as present.
    html = '<script src="/poll/_static/poll.js"></script>'
    assert poll_smoke.client_asset_referenced(html) is False


# =============================================================================
# bootstrap_attrs_present — the nudge step's data-poll-id/data-token check
# =============================================================================


def test_bootstrap_attrs_present_when_both_match():
    html = '<div id="app" data-poll-id="poll-abc" data-token="tok.sig">'
    assert poll_smoke.bootstrap_attrs_present(html, "poll-abc", "tok.sig") is True


def test_bootstrap_attrs_present_false_when_token_is_stale():
    # This is exactly the "every automatic nudge emailed a dead link" bug the
    # additions doc calls out (wave3-additions.md item 5) — the page must
    # bootstrap with the FRESHLY nudged token, not a superseded one.
    html = '<div id="app" data-poll-id="poll-abc" data-token="OLD.sig">'
    assert poll_smoke.bootstrap_attrs_present(html, "poll-abc", "tok.sig") is False


def test_bootstrap_attrs_present_false_when_poll_id_mismatches():
    html = '<div id="app" data-poll-id="poll-OTHER" data-token="tok.sig">'
    assert poll_smoke.bootstrap_attrs_present(html, "poll-abc", "tok.sig") is False


# =============================================================================
# grid_response_has_who_arrays — decision D3 / M3 grid contract (freeWho/ifNeededWho)
# =============================================================================


def test_grid_response_has_who_arrays_true():
    aggregate = {
        "2026-08-18T01:00:00Z": {"free": 2, "ifNeeded": 0, "freeWho": ["Alice", "quiet-heron"], "ifNeededWho": []},
    }
    assert poll_smoke.grid_response_has_who_arrays(aggregate) is True


def test_grid_response_has_who_arrays_false_when_missing():
    # Pre-T11 shape (no freeWho/ifNeededWho) — must be detected as NOT
    # carrying the contract, not silently accepted.
    aggregate = {"2026-08-18T01:00:00Z": {"free": 2, "ifNeeded": 0}}
    assert poll_smoke.grid_response_has_who_arrays(aggregate) is False


def test_grid_response_has_who_arrays_false_when_empty_aggregate():
    assert poll_smoke.grid_response_has_who_arrays({}) is False


def test_grid_response_has_who_arrays_false_when_wrong_type():
    aggregate = {"2026-08-18T01:00:00Z": {"free": 2, "ifNeeded": 0, "freeWho": "Alice", "ifNeededWho": []}}
    assert poll_smoke.grid_response_has_who_arrays(aggregate) is False


# =============================================================================
# expected_attendee_emails — decision D2: hidden invitees excluded from the event
# =============================================================================


def test_expected_attendee_emails_excludes_hidden_and_dropped():
    invitees = [
        {"email": "a@example.com", "dropped": False, "hideName": False},
        {"email": "hidden@example.com", "dropped": False, "hideName": True},
        {"email": "dropped@example.com", "dropped": True, "hideName": False},
        {"email": "b@example.com", "dropped": False, "hideName": False},
    ]
    assert poll_smoke.expected_attendee_emails(invitees) == {"a@example.com", "b@example.com"}


def test_expected_attendee_emails_all_hidden_is_empty_set():
    # Card's documented edge case: all invitees hidden -> no attendees beyond
    # the organiser, and that is correct (not a bug the harness should flag).
    invitees = [{"email": "a@example.com", "dropped": False, "hideName": True}]
    assert poll_smoke.expected_attendee_emails(invitees) == set()


# =============================================================================
# extract_poll_token — accepts either a raw capability token or a pasted
# personal-link URL (both are what an operator might copy out of an invite/
# nudge email when hand-relaying it into the harness — see the module
# docstring's "no email-read capability" note)
# =============================================================================


def test_extract_poll_token_passes_through_a_raw_token():
    assert poll_smoke.extract_poll_token("abc123.def456") == "abc123.def456"


def test_extract_poll_token_pulls_t_param_from_a_full_url():
    url = "https://scheduler-dev.example.com/poll/poll-abc?t=abc123.def456"
    assert poll_smoke.extract_poll_token(url) == "abc123.def456"


def test_extract_poll_token_url_decodes_the_t_param():
    # signCapabilityWithEnv's payload/sig segments are base64url (no '+', '/',
    # '='), but the email link itself percent-encodes '.' boundaries the same
    # way inviteeUrlFor's encodeURIComponent does — round-trip that.
    url = "https://scheduler-dev.example.com/poll/poll-abc?t=abc%2Ddef.ghi"
    assert poll_smoke.extract_poll_token(url) == "abc-def.ghi"


def test_extract_poll_token_strips_surrounding_whitespace():
    assert poll_smoke.extract_poll_token("  abc123.def456  \n") == "abc123.def456"


def test_extract_poll_token_raises_when_url_has_no_t_param():
    import pytest

    with pytest.raises(ValueError):
        poll_smoke.extract_poll_token("https://scheduler-dev.example.com/poll/poll-abc")


def test_extract_poll_token_raises_on_empty_string():
    import pytest

    with pytest.raises(ValueError):
        poll_smoke.extract_poll_token("   ")


# =============================================================================
# status_page_has_landmarks — R4-M3: the organiser status page
# (worker/src/web/poll-status-page.ts) is a real page carrying the title and
# every invitee's name. The roster states, aggregate columns and candidate
# rows are hard checks too (status_page_roster_states & co., below).
# =============================================================================


def test_status_page_has_landmarks_true_for_a_real_page():
    html = (
        "<html><body><h1>[pollsmoke] P1 happy</h1>"
        "<table><tr><td>Poll Smoke A</td></tr><tr><td>Poll Smoke B</td></tr></table>"
        "</body></html>"
    )
    assert poll_smoke.status_page_has_landmarks(html, "[pollsmoke] P1 happy", ["Poll Smoke A", "Poll Smoke B"]) is True


def test_status_page_has_landmarks_false_for_a_json_error_body():
    # requireOwner / a 401-403 miss returns JSON, not a page — must not be
    # mistaken for a (very sparse) HTML page.
    html = '{"error":"unauthorized"}'
    assert poll_smoke.status_page_has_landmarks(html, "[pollsmoke] P1 happy", ["Poll Smoke A"]) is False


def test_status_page_has_landmarks_false_when_title_missing():
    html = "<html><body><table><tr><td>Poll Smoke A</td></tr></table></body></html>"
    assert poll_smoke.status_page_has_landmarks(html, "[pollsmoke] P1 happy", ["Poll Smoke A"]) is False


def test_status_page_has_landmarks_false_when_an_invitee_name_missing():
    html = "<html><body><h1>[pollsmoke] P1 happy</h1><table><tr><td>Poll Smoke A</td></tr></table></body></html>"
    assert poll_smoke.status_page_has_landmarks(html, "[pollsmoke] P1 happy", ["Poll Smoke A", "Poll Smoke B"]) is False


# =============================================================================
# safe_json_body — defensive response-body decode (found live: a fake bearer
# against the real dev host got a plain-text "404 Not Found" body, not JSON,
# and crashed post_poll with an unhandled JSONDecodeError before this fix)
# =============================================================================


def test_safe_json_body_decodes_valid_json():
    assert poll_smoke.safe_json_body('{"id": "poll-1"}') == {"id": "poll-1"}


def test_safe_json_body_empty_string_is_empty_dict():
    assert poll_smoke.safe_json_body("") == {}


def test_safe_json_body_non_json_text_is_preserved_under_raw():
    result = poll_smoke.safe_json_body("404 Not Found")
    assert result == {"_raw": "404 Not Found"}


def test_safe_json_body_truncates_a_long_non_json_body():
    long_text = "x" * 1000
    result = poll_smoke.safe_json_body(long_text)
    assert result["_raw"] == long_text[:300]


# =============================================================================
# grid_is_unlocked — 2026-08-16 fix-pass (Card B): GET /poll/:id/grid and PUT
# /poll/:id/response both return the FULL grid payload for an open OR
# needs_attention poll now (worker/src/polls/route.ts:520/548), not the closed
# `{status:...}` shape that used to gate needs_attention shut. Mirrors the
# client's own (poll.client.js) "does this payload carry paintableCells" check
# — same reasoning as status_page_has_landmarks: assert the shape the harness
# can be certain of.
# =============================================================================


def test_grid_is_unlocked_true_for_a_full_open_grid_payload():
    payload = {
        "paintableCells": ["2026-08-18T01:00:00Z"],
        "durationMin": 30,
        "aggregate": {},
        "respondents": [],
        "you": {"cells": [], "hideName": False, "name": ""},
        "ownerTz": "UTC",
    }
    assert poll_smoke.grid_is_unlocked(payload) is True


def test_grid_is_unlocked_false_for_closed_needs_attention_shape():
    # Pre-fix-pass behaviour: needs_attention used to return exactly this.
    assert poll_smoke.grid_is_unlocked({"status": "needs_attention"}) is False


def test_grid_is_unlocked_false_for_closed_booked_shape():
    assert poll_smoke.grid_is_unlocked({"status": "booked"}) is False


def test_grid_is_unlocked_false_when_paintable_cells_missing():
    assert poll_smoke.grid_is_unlocked({"you": {}}) is False


def test_grid_is_unlocked_false_when_paintable_cells_not_a_list():
    assert poll_smoke.grid_is_unlocked({"paintableCells": "oops", "you": {}}) is False


def test_grid_is_unlocked_false_when_you_key_missing():
    assert poll_smoke.grid_is_unlocked({"paintableCells": []}) is False


# =============================================================================
# poll_status_stayed — the pure decision behind hold_poll_status's live
# polling loop (2026-08-16 fix-pass: needs_attention no longer auto-books on
# an unlocked edit, and a guestLink poll no longer auto-books/escalates
# early — both are asserted by holding a status across a window rather than a
# one-shot check). An empty observation list must NOT pass: it proves the
# caller's loop never actually sampled anything.
# =============================================================================


def test_poll_status_stayed_true_when_every_observation_matches():
    assert poll_smoke.poll_status_stayed(["open", "open", "open"], "open") is True


def test_poll_status_stayed_false_when_any_observation_diverges():
    assert poll_smoke.poll_status_stayed(["open", "open", "booked"], "open") is False


def test_poll_status_stayed_false_when_no_observations_taken():
    assert poll_smoke.poll_status_stayed([], "open") is False


def test_poll_status_stayed_true_for_a_single_matching_observation():
    assert poll_smoke.poll_status_stayed(["needs_attention"], "needs_attention") is True


# =============================================================================
# status_page_has_icon_aggregate — Card A (2026-08-16 fix-pass): the status
# page's aggregate table now renders icon spans (class="av av-free"/
# "av-ifneeded", role="img") plus a legend and a two-tier (colspanned date +
# time-only) header, replacing the old literal "Free"/"If needed" cell text.
# HARD check (worker/src/web/poll-status-page.ts is merged, its markup is
# known) — but only meaningful once at least one response has been painted;
# an empty aggregate renders "No responses yet." instead of a table.
# =============================================================================


def test_status_page_has_icon_aggregate_true_for_real_markup():
    html = (
        '<table class="agg"><tr><th rowspan="2">Invitee</th>'
        '<th class="date" colspan="2">2026-08-18</th></tr>'
        '<tr><th class="time">09:00</th><th class="time">09:30</th></tr>'
        '<tr><td>Poll Smoke A</td><td class="av-cell">'
        '<span class="av av-free" role="img" title="Free" aria-label="Free">&#10003;</span>'
        '</td><td class="av-cell"></td></tr></table>'
        '<p class="legend">'
        '<span class="av av-free" aria-hidden="true" title="Free">&#10003;</span> free'
        ' &middot; <span class="av av-ifneeded" aria-hidden="true" title="If needed">&#9681;</span> if needed</p>'
    )
    assert poll_smoke.status_page_has_icon_aggregate(html) is True


def test_status_page_has_icon_aggregate_false_when_no_responses_painted_yet():
    html = '<h2>Aggregate</h2><p class="muted">No responses yet.</p>'
    assert poll_smoke.status_page_has_icon_aggregate(html) is False


def test_status_page_has_icon_aggregate_false_for_pre_fix_pass_text_markup():
    # The old literal-text shape (bug 1) — must not be mistaken for the icon
    # markup just because a table with invitee rows is present.
    html = (
        '<table><tr><th>Invitee</th><th>2026-08-18 09:00 UTC</th></tr>'
        '<tr><td>Poll Smoke A</td><td>Free</td></tr></table>'
    )
    assert poll_smoke.status_page_has_icon_aggregate(html) is False


def test_status_page_has_icon_aggregate_false_when_legend_missing():
    html = (
        '<table class="agg"><tr><th rowspan="2">Invitee</th>'
        '<th class="date" colspan="1">2026-08-18</th></tr><tr><th class="time">09:00</th></tr>'
        '<tr><td>A</td><td class="av-cell">'
        '<span class="av av-free" role="img" title="Free" aria-label="Free">&#10003;</span>'
        '</td></tr></table>'
    )
    assert poll_smoke.status_page_has_icon_aggregate(html) is False


# =============================================================================
# gmail_query / decode_message_bodies / find_poll_link / newest_matching_link
# — the mailbox-first token relay (T3)
# =============================================================================


def _b64u(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode("utf-8")).decode("ascii")


def _gmail_msg(parts: list[tuple[str, str]] | None, internal_date_ms: int,
               *, simple_mime: str | None = None, simple_text: str | None = None,
               to: str = "b@example.com") -> dict:
    """Build a realistic (trimmed) Gmail users.messages.get(format="full")
    fixture. Either pass `parts` (a list of (mimeType, text) leaves, wrapped
    in a multipart/alternative payload) or `simple_mime`/`simple_text` for a
    non-multipart message. Carries Subject/To headers (the relay matches the
    exact To address)."""
    if parts is not None:
        payload = {
            "mimeType": "multipart/alternative",
            "parts": [{"mimeType": mime, "body": {"data": _b64u(text)}} for mime, text in parts],
        }
    else:
        payload = {"mimeType": simple_mime, "body": {"data": _b64u(simple_text)}}
    payload["headers"] = [{"name": "Subject", "value": "[pollsmoke] test"}, {"name": "To", "value": to}]
    return {"id": "m1", "internalDate": str(internal_date_ms), "payload": payload}


def test_gmail_query_shape():
    q = poll_smoke.gmail_query("bob@example.com", 1755300000)
    assert q == "in:sent to:bob@example.com subject:[pollsmoke] after:1755300000"


def test_decode_message_bodies_is_the_shared_lib_helper():
    # P-M0 / H3: the local copy moved to _smoke_lib (it now keeps the mime
    # type next to each text, so the ICS part can be told apart).
    assert poll_smoke.decode_message_bodies is poll_smoke._smoke_lib.decode_message_bodies


def test_decode_message_bodies_simple_text_plain():
    msg = _gmail_msg(None, 1, simple_mime="text/plain", simple_text="hello world")
    assert poll_smoke.decode_message_bodies(msg) == [("text/plain", "hello world")]


def test_decode_message_bodies_multipart_alternative_both_parts():
    msg = _gmail_msg(
        [("text/plain", "plain body"), ("text/html", "<p>html body</p>")],
        1,
    )
    bodies = poll_smoke.decode_message_bodies(msg)
    assert ("text/plain", "plain body") in bodies
    assert ("text/html", "<p>html body</p>") in bodies


def test_decode_message_bodies_skips_non_text_parts():
    msg = {
        "id": "m2",
        "internalDate": "1",
        "payload": {
            "mimeType": "multipart/mixed",
            "parts": [
                {"mimeType": "text/plain", "body": {"data": _b64u("the actual body")}},
                {"mimeType": "application/octet-stream", "body": {"data": _b64u("\x00\x01binary")}},
            ],
        },
    }
    assert poll_smoke.decode_message_bodies(msg) == [("text/plain", "the actual body")]


def test_find_poll_link_matches_specific_poll_id():
    bodies = [
        'Mark your availability: https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1',
    ]
    link = poll_smoke.find_poll_link(bodies, "POLL-A")
    assert link == "https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1"


def test_find_poll_link_ignores_a_different_poll_id():
    # A run has many concurrent polls; a link for a DIFFERENT poll id in the
    # same mailbox must never be picked up as a match.
    bodies = [
        'Mark your availability: https://scheduler-dev.example.com/poll/POLL-B?t=tok-B-1',
    ]
    assert poll_smoke.find_poll_link(bodies, "POLL-A") is None


def test_find_poll_link_picks_the_right_one_among_several():
    bodies = [
        '<a href="https://scheduler-dev.example.com/poll/POLL-B?t=tok-B-1">link</a>'
        ' and <a href="https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1">link</a>',
    ]
    link = poll_smoke.find_poll_link(bodies, "POLL-A")
    assert link == "https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1"


def test_find_poll_link_no_match_returns_none():
    bodies = ["nothing relevant here"]
    assert poll_smoke.find_poll_link(bodies, "POLL-A") is None


def test_find_poll_link_matches_a_link_inside_an_html_anchor_href():
    # WP2 review finding 1: the worker's poll emails are HTML-only with the
    # link living only in a <a href="…"> (no plaintext alternative) —
    # find_poll_link must extract it straight from raw markup, no plaintext
    # conversion involved.
    body = (
        '<html><body><p>Mark your availability</p>'
        '<div style="margin-top:18px">'
        '<a href="https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1" '
        'style="display:inline-block">Mark your availability</a></div>'
        '</body></html>'
    )
    link = poll_smoke.find_poll_link([body], "POLL-A")
    assert link == "https://scheduler-dev.example.com/poll/POLL-A?t=tok-A-1"


def test_find_poll_link_unescapes_html_entities_in_the_matched_url():
    # Belt-and-braces (WP2 review finding 1): the token suffix's own char
    # class already excludes '&' (protects against a trailing query param
    # after t=…), but the URL's host/path segment BEFORE /poll/ is
    # unconstrained and could legitimately carry an escaped '&' (e.g. a
    # future link-wrapping prefix) — html.unescape() on the whole match
    # rather than relying on the regex's exclusion set to be sufficient
    # forever.
    body = '<a href="https://s.example.com/r?a=1&amp;b=2/poll/POLL-A?t=tok123">link</a>'
    link = poll_smoke.find_poll_link([body], "POLL-A")
    assert link == "https://s.example.com/r?a=1&b=2/poll/POLL-A?t=tok123"


# newest_matching_link now takes the READER PROTOCOL's shape —
# list[tuple[sent_at_epoch_seconds, body_text]] — not raw Gmail message
# dicts, so the same function drives both GmailReader (Gmail's internalDate
# ms -> epoch s, bodies joined with "\n") and GraphReader (Graph's
# sentDateTime -> epoch s, body.content as text). See GmailReader/GraphReader
# below for the provider-specific construction of these tuples.


def _m4(sent_at: int, body: str, subject: str = "[pollsmoke] x", to: str = "a@example.com"):
    """One reader-protocol message: (sent_at, subject, to_addresses, body)."""
    return (sent_at, subject, [to], body)


def test_newest_matching_link_picks_the_latest_message():
    # Nudges rotate the invitee's token — the OLDER message's link is dead, so
    # the newest matching message must win even though both match.
    older = _m4(1000, "https://s.example.com/poll/POLL-A?t=old-token")
    newer = _m4(2000, "https://s.example.com/poll/POLL-A?t=new-token")
    link = poll_smoke.newest_matching_link([older, newer], "POLL-A")
    assert link == "https://s.example.com/poll/POLL-A?t=new-token"


def test_newest_matching_link_ignores_messages_for_other_polls():
    other_poll = _m4(3000, "https://s.example.com/poll/POLL-B?t=other-token")
    match = _m4(1000, "https://s.example.com/poll/POLL-A?t=the-token")
    link = poll_smoke.newest_matching_link([other_poll, match], "POLL-A")
    assert link == "https://s.example.com/poll/POLL-A?t=the-token"


def test_newest_matching_link_returns_none_when_nothing_matches():
    msg = _m4(1, "https://s.example.com/poll/POLL-B?t=x")
    assert poll_smoke.newest_matching_link([msg], "POLL-A") is None


# --- not_before_epoch filtering (T3 adversarial-review finding 1) -----------
# newest_matching_link is "newest among what's landed", which is NOT the same
# as "newest overall" when a stale message (the pre-nudge invite) has already
# landed but a fresher one (the nudge) hasn't been indexed yet — the day-level
# granularity of Gmail's own `after:` query operator can't tell them apart, so
# the filter has to happen here, in code, on the exact sent-at timestamp.


def test_newest_matching_link_excludes_a_message_before_not_before_epoch():
    not_before = 1_700_000_000
    stale = _m4(not_before - 60, "https://s.example.com/poll/POLL-A?t=stale-token")
    assert poll_smoke.newest_matching_link([stale], "POLL-A", not_before_epoch=not_before) is None


def test_newest_matching_link_includes_a_message_at_or_after_not_before_epoch():
    not_before = 1_700_000_000
    fresh = _m4(not_before + 60, "https://s.example.com/poll/POLL-A?t=fresh-token")
    link = poll_smoke.newest_matching_link([fresh], "POLL-A", not_before_epoch=not_before)
    assert link == "https://s.example.com/poll/POLL-A?t=fresh-token"


def test_newest_matching_link_prefers_the_freshest_message_even_when_a_stale_one_also_matches():
    not_before = 1_700_000_000
    stale = _m4(not_before - 60, "https://s.example.com/poll/POLL-A?t=stale-invite-token")
    fresh = _m4(not_before + 60, "https://s.example.com/poll/POLL-A?t=fresh-nudge-token")
    link = poll_smoke.newest_matching_link([stale, fresh], "POLL-A", not_before_epoch=not_before)
    assert link == "https://s.example.com/poll/POLL-A?t=fresh-nudge-token"


def test_newest_matching_link_default_not_before_epoch_keeps_everything():
    # Backward-compat default (0): every existing caller/test that doesn't
    # pass not_before_epoch must keep working unchanged.
    old = _m4(1, "https://s.example.com/poll/POLL-A?t=x")
    assert poll_smoke.newest_matching_link([old], "POLL-A") == "https://s.example.com/poll/POLL-A?t=x"


# =============================================================================
# GmailReader / GraphReader — the two-method mailbox-reader protocol
# (messages_to(invitee_email, not_before) -> list[(sent_at_epoch, body_text)])
# poll-smoke's mailbox-first token relay drives through make_mail_reader.
# =============================================================================


class _FakeGmailClientForReader:
    """Duck-types _smoke_lib.GmailClient's two call sites (list_messages,
    get_message) — no HTTP involved, GmailReader is exercised directly
    against canned Gmail-shaped payloads."""

    def __init__(self, stubs_by_query: dict[str, list[dict]], full_by_id: dict[str, dict]):
        self._stubs_by_query = stubs_by_query
        self._full_by_id = full_by_id

    def list_messages(self, q: str) -> list[dict]:
        return self._stubs_by_query.get(q, [])

    def get_message(self, message_id: str, format: str = "full") -> dict:
        return self._full_by_id[message_id]


def test_gmail_reader_messages_to_uses_gmail_query_and_joins_bodies():
    query = poll_smoke.gmail_query("bob@example.com", 500)
    full = _gmail_msg(
        [("text/plain", "plain body"), ("text/html", "<p>html body</p>")],
        1_700_000_000_000,
    )
    full["payload"]["headers"] = [
        {"name": "Subject", "value": "[pollsmoke] P1 — you're invited"},
        {"name": "To", "value": "Bob <Bob@Example.com>, carol@example.com"},
    ]
    fake = _FakeGmailClientForReader({query: [{"id": "m1"}]}, {"m1": full})
    reader = poll_smoke.GmailReader(fake)
    out = reader.messages_to("bob@example.com", 500)
    assert len(out) == 1
    sent_at, subject, to_addresses, body = out[0]
    assert sent_at == 1_700_000_000  # internalDate ms -> epoch seconds
    assert subject == "[pollsmoke] P1 — you're invited"
    assert to_addresses == ["Bob@Example.com", "carol@example.com"]
    assert "plain body" in body and "<p>html body</p>" in body


def test_gmail_reader_messages_to_empty_when_query_has_no_stubs():
    fake = _FakeGmailClientForReader({}, {})
    reader = poll_smoke.GmailReader(fake)
    assert reader.messages_to("nobody@example.com", 0) == []


class _FakeGraphMailClientForReader:
    """Duck-types _smoke_lib.GraphMailClient.list_sent_since — GraphReader is
    exercised directly against canned Graph-shaped messages (no HTTP)."""

    def __init__(self, messages: list[dict]):
        self.messages = messages
        self.seen_not_before: int | None = None

    def list_sent_since(self, not_before_epoch: int) -> list[dict]:
        self.seen_not_before = not_before_epoch
        return self.messages


def _graph_mail_msg(subject: str, sent_iso: str, to_email: str, content: str) -> dict:
    return {
        "subject": subject,
        "sentDateTime": sent_iso,
        "toRecipients": [{"emailAddress": {"address": to_email}}],
        "body": {"contentType": "html", "content": content},
    }


def _rendered_invite_html(url: str, label: str = "Mark your availability") -> str:
    """A representative rendered poll-invite email body (WP2 review finding
    7) — mirrors worker/src/polls/emails.ts's emailShell(ctaButton(url,
    label)) output: the worker sends poll mail HTML-only, and the link
    lives ONLY inside this anchor's href, never as bare text."""
    return (
        '<!doctype html><html><body style="margin:0;padding:24px;background:#f6f8fc">'
        '<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:8px;padding:24px">'
        "<p>Sam Organiser wants to find a time for <strong>Poll Smoke Happy</strong> (30 minutes).</p>"
        "<p>Window: Mon 6 July – Mon 13 July<br>Responses close: Mon 6 July, 11:00 AM UTC</p>"
        f'<div style="margin-top:18px"><a href="{url}" '
        'style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;'
        f'font-size:14px;font-weight:600;padding:11px 24px;border-radius:6px">{label}</a></div>'
        "</div></body></html>"
    )


def test_graph_reader_matches_subject_prefix_and_recipient_and_maps_epoch():
    rendered = _rendered_invite_html("https://s.example.com/poll/POLL-A?t=tok")
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg(
            "[pollsmoke] Poll Smoke Happy — you're invited", "2026-07-06T09:00:00Z",
            "Bob@Example.com", rendered,
        ),
    ])
    reader = poll_smoke.GraphReader(fake)
    out = reader.messages_to("bob@example.com", 0)  # recipient match is casefolded
    assert len(out) == 1
    sent_at, subject, to_addresses, body = out[0]
    assert subject == "[pollsmoke] Poll Smoke Happy — you're invited"
    assert to_addresses == ["Bob@Example.com"]
    assert sent_at == int(datetime(2026, 7, 6, 9, 0, 0, tzinfo=timezone.utc).timestamp())
    assert body == rendered
    # And the harness's real extraction path finds the link inside the href,
    # not as bare text (WP2 review finding 1/7).
    link = poll_smoke.find_poll_link([body], "POLL-A")
    assert link == "https://s.example.com/poll/POLL-A?t=tok"


def test_graph_reader_excludes_messages_missing_the_subject_prefix():
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg("not ours", "2026-07-06T09:00:00Z", "bob@example.com", "irrelevant"),
    ])
    reader = poll_smoke.GraphReader(fake)
    assert reader.messages_to("bob@example.com", 0) == []


def test_graph_reader_excludes_messages_to_a_different_recipient():
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg("[pollsmoke] invite", "2026-07-06T09:00:00Z", "carol@example.com", "irrelevant"),
    ])
    reader = poll_smoke.GraphReader(fake)
    assert reader.messages_to("bob@example.com", 0) == []


def test_graph_reader_forwards_not_before_to_the_client():
    fake = _FakeGraphMailClientForReader([])
    poll_smoke.GraphReader(fake).messages_to("bob@example.com", 12345)
    assert fake.seen_not_before == 12345


def test_graph_reader_html_only_body_link_inside_href_survives_to_full_token():
    # WP2 review finding 1 end-to-end: the worker sends contentType HTML
    # with no plaintext alternative, and the poll URL exists only inside the
    # CTA button's href. With GraphMailClient no longer requesting a text
    # conversion (see _smoke_lib.GraphMailClient.list_sent_since), the FULL
    # token must round-trip through GraphReader -> newest_matching_link ->
    # extract_poll_token, unmangled and untruncated.
    long_token = "abc123" + "x" * 300 + ".fine-sig"
    html_body = _rendered_invite_html(f"https://s.example.com/poll/POLL-A?t={long_token}")
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg(
            "[pollsmoke] Poll Smoke Happy — you're invited", "2026-07-06T09:00:00Z",
            "bob@example.com", html_body,
        ),
    ])
    reader = poll_smoke.GraphReader(fake)
    messages = reader.messages_to("bob@example.com", 0)
    link = poll_smoke.newest_matching_link(messages, "POLL-A")
    assert link is not None
    assert poll_smoke.extract_poll_token(link) == long_token


# --- graph_datetime_to_epoch usage / warn-and-skip on unparseable ------------
# WP2 review finding 4: a naive fromisoformat(sentDateTime.replace("Z",
# "+00:00")) rejects Graph's 7-fractional-digit sentDateTime, and the old
# `except ValueError: continue` swallowed the drop with no diagnostic —
# every message silently vanishes, 90s timeout, no clue why.


def test_graph_reader_tolerates_seven_fractional_digits_in_sent_date_time():
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg(
            "[pollsmoke] invite", "2026-07-06T09:00:00.1234567Z",
            "bob@example.com", "https://s.example.com/poll/POLL-A?t=tok",
        ),
    ])
    reader = poll_smoke.GraphReader(fake)
    out = reader.messages_to("bob@example.com", 0)
    assert len(out) == 1
    sent_at = out[0][0]
    assert sent_at == int(datetime(2026, 7, 6, 9, 0, 0, tzinfo=timezone.utc).timestamp())


def test_graph_reader_warns_and_skips_an_unparseable_sent_date_time(capsys):
    fake = _FakeGraphMailClientForReader([
        _graph_mail_msg("[pollsmoke] invite", "not-a-date", "bob@example.com", "irrelevant"),
    ])
    reader = poll_smoke.GraphReader(fake)
    out = reader.messages_to("bob@example.com", 0)
    assert out == []
    err = capsys.readouterr().err
    assert "not-a-date" in err
    assert "warning" in err.lower()


# --- make_mail_reader ---------------------------------------------------------


def test_make_mail_reader_google_wraps_gmail_client():
    class FakeSched:
        def request(self, method, path, **kw):
            import httpx as _httpx
            return _httpx.Response(200, json={"access_token": "t"},
                                   request=_httpx.Request("GET", "https://sched/v1/calendar-access-token"))
    reader = poll_smoke.make_mail_reader(FakeSched(), "google")
    assert isinstance(reader, poll_smoke.GmailReader)


def test_make_mail_reader_microsoft_wraps_graph_mail_client():
    class FakeSched:
        def request(self, method, path, **kw):
            import httpx as _httpx
            return _httpx.Response(200, json={"access_token": "t"},
                                   request=_httpx.Request("GET", "https://sched/v1/calendar-access-token"))
    reader = poll_smoke.make_mail_reader(FakeSched(), "microsoft")
    assert isinstance(reader, poll_smoke.GraphReader)


def test_make_mail_reader_rejects_unknown_provider():
    with pytest.raises(ValueError):
        poll_smoke.make_mail_reader(None, "icloud")


# =============================================================================
# resolve_token / _mailbox_token with a stub GmailClient (T3 adversarial
# review, findings 1-3) — configure_gmail_client + resolve_token end to end,
# scaling _MAILBOX_POLL_TIMEOUT_S/_MAILBOX_POLL_INTERVAL_S down so these run
# fast. Every test restores both the timing constants and the gmail client to
# a clean state in a finally block so test order never leaks state.
# =============================================================================


def _scaled_mailbox_timing(timeout_s: float, interval_s: float):
    """Context-manager-less save/restore helper: returns (restore_fn)."""
    orig_timeout = poll_smoke._MAILBOX_POLL_TIMEOUT_S
    orig_interval = poll_smoke._MAILBOX_POLL_INTERVAL_S
    poll_smoke._MAILBOX_POLL_TIMEOUT_S = timeout_s
    poll_smoke._MAILBOX_POLL_INTERVAL_S = interval_s

    def restore():
        poll_smoke._MAILBOX_POLL_TIMEOUT_S = orig_timeout
        poll_smoke._MAILBOX_POLL_INTERVAL_S = orig_interval
        poll_smoke.configure_gmail_client(None)

    return restore


def test_resolve_token_env_var_wins_before_touching_mailbox():
    # Finding 3(a): a pre-supplied *_TOKEN is the operator's explicit intent
    # and must be consulted BEFORE any mailbox poll, not after a timeout.
    class ShouldNotBeQueried:
        def list_messages(self, q):
            raise AssertionError("mailbox must not be queried when the env var is set")

        def get_message(self, *a, **k):
            raise AssertionError("mailbox must not be queried when the env var is set")

    restore = _scaled_mailbox_timing(0.05, 0.01)
    poll_smoke.configure_gmail_client(ShouldNotBeQueried())
    os.environ["PRECEDENCE_TEST_TOKEN"] = "OPERATOR-SUPPLIED"
    try:
        tok = poll_smoke.resolve_token("PRECEDENCE_TEST_TOKEN", "x", "P1", "a@example.com")
        assert tok == "OPERATOR-SUPPLIED"
    finally:
        os.environ.pop("PRECEDENCE_TEST_TOKEN", None)
        restore()


def test_resolve_token_mailbox_ignores_pre_nudge_invite_and_falls_back():
    # Regression for finding 1 (probe.py): the Sent folder is frozen at "only
    # the pre-nudge invite has landed" for the whole scaled poll window. With
    # not_before correctly excluding it, resolve_token must NOT hand back the
    # invite's (dead-after-nudge) token — it must exhaust its retries and fall
    # through to the interactive prompt, which raises SystemExit under pytest
    # (no TTY, no env var) rather than silently returning the wrong token.
    stale_invite = _gmail_msg(
        [("text/plain", "Mark when you're free: "
          "https://s.example.com/poll/POLL-N?t=INVITE-TOKEN-DEAD-AFTER-NUDGE")],
        1_000_000,
    )

    class StaleOnlyMailbox:
        def list_messages(self, q):
            return [{"id": "invite"}]

        def get_message(self, mid, format="full"):
            return stale_invite

    restore = _scaled_mailbox_timing(0.05, 0.01)
    poll_smoke.configure_gmail_client(StaleOnlyMailbox())
    os.environ.pop("NUDGE_TEST_TOKEN_UNSET", None)
    try:
        with pytest.raises(SystemExit):
            poll_smoke.resolve_token(
                "NUDGE_TEST_TOKEN_UNSET", "the nudge target", "POLL-N", "b@example.com",
                not_before=2_000,
            )
    finally:
        restore()


def test_resolve_token_mailbox_picks_the_post_not_before_message_when_both_present():
    # Once the nudge email also lands (both now present in Sent), resolve_token
    # must pick the FRESH (post-not_before) one, not the stale invite, proving
    # not_before is actually threaded through end to end.
    invite = _gmail_msg(
        [("text/plain", "https://s.example.com/poll/POLL-N?t=INVITE-TOKEN-DEAD-AFTER-NUDGE")],
        1_000_000,
    )
    nudge = _gmail_msg(
        [("text/plain", "https://s.example.com/poll/POLL-N?t=NUDGE-TOKEN-LIVE")],
        5_000_000,
    )

    class BothLanded:
        def list_messages(self, q):
            return [{"id": "invite"}, {"id": "nudge"}]

        def get_message(self, mid, format="full"):
            return invite if mid == "invite" else nudge

    restore = _scaled_mailbox_timing(1.0, 0.01)
    poll_smoke.configure_gmail_client(BothLanded())
    os.environ.pop("NUDGE_TEST_TOKEN_UNSET2", None)
    try:
        tok = poll_smoke.resolve_token(
            "NUDGE_TEST_TOKEN_UNSET2", "the nudge target", "POLL-N", "b@example.com",
            not_before=2_000,
        )
        assert tok == "NUDGE-TOKEN-LIVE"
    finally:
        restore()


def test_mailbox_transient_http_status_error_does_not_crash_and_falls_back():
    # Finding 2: a non-403 Gmail failure (500) must not propagate and kill the
    # run — it must be retried within the polling loop and eventually fall
    # back like any other mailbox miss.
    class Failing500:
        def list_messages(self, q):
            req = httpx.Request("GET", "https://gmail.googleapis.com/x")
            raise httpx.HTTPStatusError("500", request=req, response=httpx.Response(500, request=req))

        def get_message(self, *a, **k):
            ...

    restore = _scaled_mailbox_timing(0.05, 0.01)
    poll_smoke.configure_gmail_client(Failing500())
    os.environ.pop("TRANSIENT_TEST_TOKEN", None)
    try:
        with pytest.raises(SystemExit):
            poll_smoke.resolve_token("TRANSIENT_TEST_TOKEN", "x", "P1", "a@example.com")
    finally:
        restore()


def test_mailbox_connection_error_does_not_crash_and_falls_back():
    # Finding 2: a transport-level error (DNS/connect failure) must not
    # propagate either.
    class NetDead:
        def list_messages(self, q):
            raise httpx.ConnectError("dns fail")

        def get_message(self, *a, **k):
            ...

    restore = _scaled_mailbox_timing(0.05, 0.01)
    poll_smoke.configure_gmail_client(NetDead())
    os.environ.pop("NETDEAD_TEST_TOKEN", None)
    try:
        with pytest.raises(SystemExit):
            poll_smoke.resolve_token("NETDEAD_TEST_TOKEN", "x", "P1", "a@example.com")
    finally:
        restore()


def test_mailbox_circuit_breaker_disables_after_full_timeout():
    # Finding 3(b): after the FIRST full mailbox timeout (no match found in
    # the whole window), the mailbox path must be disabled for the rest of
    # the run — a second resolve_token call must not touch the mailbox again
    # (otherwise 11 call sites x 90s is ~16 minutes of dead time).
    class NeverFinds:
        def __init__(self):
            self.calls = 0

        def list_messages(self, q):
            self.calls += 1
            return []

        def get_message(self, *a, **k):
            ...

    client = NeverFinds()
    restore = _scaled_mailbox_timing(0.05, 0.01)
    poll_smoke.configure_gmail_client(client)
    os.environ.pop("BREAKER_TEST_TOKEN", None)
    try:
        with pytest.raises(SystemExit):
            poll_smoke.resolve_token("BREAKER_TEST_TOKEN", "x", "P1", "a@example.com")
        calls_after_first = client.calls
        assert calls_after_first >= 1

        with pytest.raises(SystemExit):
            poll_smoke.resolve_token("BREAKER_TEST_TOKEN", "x", "P1", "a@example.com")
        assert client.calls == calls_after_first, "mailbox was queried again after the circuit opened"
    finally:
        restore()


# =============================================================================
# awaiting_agent_confirmation — O9.3 gated deployments (AGENT_CONFIRM_CLIENT_IDS)
# =============================================================================


def test_202_awaiting_confirmation_is_recognised():
    body = {"status": "awaiting_confirmation", "action_id": "a1", "expires_at": "x", "message": "m"}
    assert poll_smoke.awaiting_agent_confirmation(202, body) is True


def test_ordinary_created_and_errors_are_not_gating():
    assert poll_smoke.awaiting_agent_confirmation(201, {"id": "p"}) is False
    assert poll_smoke.awaiting_agent_confirmation(202, {"status": "other"}) is False
    assert poll_smoke.awaiting_agent_confirmation(400, {"error": "invalid_range"}) is False


def test_gating_message_names_the_flag_not_a_poll_bug():
    msg = poll_smoke.agent_confirm_gated_message()
    assert "AGENT_CONFIRM_CLIENT_IDS" in msg
    assert "not a poll failure" in msg
    # The public release's ms-deployment leak rule (scripts/release/lib/rules.toml)
    # rejects naming the private Microsoft smoke deployment; name dev only.
    import re
    assert not re.search(r"\bdev/ms\b|\bms/dev\b|\b(against|on) `?ms`?\b", msg)
    assert "against dev" in msg



# =============================================================================
# Smoke-assertion audit (T-POLL): mail content, event fields, peer payloads,
# status page, cleanup and exit verdict. Every exact worker string pinned
# here is copied from worker/src/polls/emails.ts, polls/booking.ts,
# polls/route.ts or web/poll-status-page.ts.
# =============================================================================

TITLE = "[pollsmoke] HIDDEN"
ORG = "organiser@example.com"


def _msg(subject: str, body: str, *, to: str = ORG, sent_at: int = 2_000):
    return (sent_at, subject, [to], body)


# --- subjects ---------------------------------------------------------------


def test_mail_subjects_match_the_worker_templates():
    t = "[pollsmoke] P1 happy"
    assert poll_smoke.subject_response_saved("Poll Smoke A", t) == "Poll Smoke A responded: [pollsmoke] P1 happy"
    assert poll_smoke.subject_booking_notice(t) == "Booked: [pollsmoke] P1 happy"
    assert poll_smoke.subject_you_booked(t) == "You booked: [pollsmoke] P1 happy"
    assert poll_smoke.subject_deadline_extended(t) == "Deadline extended: [pollsmoke] P1 happy"
    assert poll_smoke.subject_cancelled(t) == "Cancelled: [pollsmoke] P1 happy"
    assert poll_smoke.subject_removed(t) == "Removed: [pollsmoke] P1 happy"
    assert poll_smoke.subject_invite(t) == "You're invited: [pollsmoke] P1 happy — pick your availability"
    assert poll_smoke.subject_escalation(t) == "Action needed: [pollsmoke] P1 happy — no slot works for everyone"


def test_mail_phrases_match_the_worker_templates():
    assert poll_smoke.HIDDEN_NOTICE_PHRASE == "not listed by name on the calendar invite"
    assert poll_smoke.CANCELLED_PHRASE == "No meeting will be booked"
    assert poll_smoke.COULD_NOT_NOTIFY_PHRASE == "Could not notify privately"
    assert poll_smoke.UPDATED_RESPONSE_VERB == "updated their response to"
    assert poll_smoke.EVENT_DESCRIPTION == "Booked via Optical meeting poll."


# --- formatDateTime port ------------------------------------------------------
# Expectations from node's Intl (en-AU, timeZone UTC), the same call
# polls/emails.ts formatDateTime makes for a deadline with no invitee tz.


@pytest.mark.parametrize("iso,want", [
    ("2026-08-17T00:00:00Z", "Mon 17 August, 12:00 AM UTC"),
    ("2026-08-18T12:30:00Z", "Tue 18 August, 12:30 PM UTC"),
    ("2026-08-19T04:00:00Z", "Wed 19 August, 4:00 AM UTC"),
    ("2026-08-20T23:59:00Z", "Thu 20 August, 11:59 PM UTC"),
    ("2026-08-21T13:05:00Z", "Fri 21 August, 1:05 PM UTC"),
    ("2026-08-22T00:00:00.000Z", "Sat 22 August, 12:00 AM UTC"),
    ("2026-08-23T11:59:59.123456Z", "Sun 23 August, 11:59 AM UTC"),
])
def test_format_date_time_utc_matches_the_worker(iso, want):
    assert poll_smoke.format_date_time_utc(iso) == want


# --- select_messages / count_title_messages -----------------------------------


def test_select_messages_is_exact_on_to_subject_and_not_before():
    msgs = [
        _msg("Cancelled: [pollsmoke] NUDGE", "x", to="a@example.com", sent_at=100),
        _msg("Cancelled: [pollsmoke] NUDGE", "old", to="a@example.com", sent_at=10),
        _msg("Cancelled: [pollsmoke] NUDGE", "y", to="a+editc@example.com", sent_at=100),
        _msg("Cancelled: [pollsmoke] NUDGE extra", "z", to="a@example.com", sent_at=100),
        _msg("Cancelled: [pollsmoke] NUDGE", "w", to="A@Example.com", sent_at=100),
    ]
    got = poll_smoke.select_messages(msgs, to="a@example.com", subject="Cancelled: [pollsmoke] NUDGE", not_before=50)
    assert [m[3] for m in got] == ["x", "w"]
    assert len(got) == poll_smoke._smoke_lib.count_messages(
        msgs, to="a@example.com", subject="Cancelled: [pollsmoke] NUDGE", not_before=50)


def test_count_title_messages_tells_a_title_from_a_longer_one_and_tagged_addresses():
    msgs = [
        _msg("Removed: [pollsmoke] EDIT", "x", to="b@example.com"),
        _msg("You're invited: [pollsmoke] EDIT — pick your availability", "x", to="a+editc@example.com"),
        _msg("You're invited: [pollsmoke] EDIT deadline — pick your availability", "x", to="a@example.com"),
        _msg("Removed: [pollsmoke] EDITED", "x", to="a@example.com"),
    ]
    assert poll_smoke.count_title_messages(msgs, to="a@example.com", title="[pollsmoke] EDIT", not_before=0) == 0
    msgs.append(_msg("Deadline extended: [pollsmoke] EDIT", "x", to="a@example.com"))
    assert poll_smoke.count_title_messages(msgs, to="a@example.com", title="[pollsmoke] EDIT", not_before=0) == 1
    assert poll_smoke.count_title_messages(msgs, to="a@example.com", title="[pollsmoke] EDIT", not_before=5_000) == 0


# --- ICS ----------------------------------------------------------------------

_ICS = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//optical//meeting-poll//EN\r\n"
    "CALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\nBEGIN:VEVENT\r\n"
    "UID:poll-POLL1@optical\r\nDTSTAMP:20261107T010203Z\r\n"
    "DTSTART:20261110T230000Z\r\nDTEND:20261110T233000Z\r\n"
    "SUMMARY:[pollsmoke] HIDDEN\\, with a comma and a long tail that folds acr\r\n oss lines\r\n"
    "LOCATION:+61 4 0000 0000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)


def test_ics_fields_unfolds_and_unescapes():
    f = poll_smoke.ics_fields("<p>html first</p>\n" + _ICS)
    assert f["UID"] == "poll-POLL1@optical"
    assert f["DTSTART"] == "20261110T230000Z"
    assert f["DTEND"] == "20261110T233000Z"
    assert f["SUMMARY"] == "[pollsmoke] HIDDEN, with a comma and a long tail that folds across lines"


def test_ics_fields_empty_without_a_vevent():
    assert poll_smoke.ics_fields("no calendar here") == {}


def _notice_body(ics: str, phrase: bool = True) -> str:
    text = (
        'organiser@example.com booked "[pollsmoke] HIDDEN" (30 minutes).\n\nWhen: Tue 10 November, 11:00 PM UTC\n\n'
        + ("You're not listed by name on the calendar invite, since you asked to keep your response private. "
           if phrase else "")
    )
    return text + "\n" + ics


def _hidden_ics(uid="poll-POLL1@optical", start="20261110T230000Z", end="20261110T233000Z", summary=TITLE):
    return (
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n"
        f"UID:{uid}\r\nDTSTAMP:20261107T010203Z\r\nDTSTART:{start}\r\nDTEND:{end}\r\nSUMMARY:{summary}\r\n"
        "END:VEVENT\r\nEND:VCALENDAR\r\n"
    )


def test_hidden_notice_ok_accepts_the_real_shape():
    msgs = [_msg("Booked: [pollsmoke] HIDDEN", _notice_body(_hidden_ics()))]
    assert poll_smoke.hidden_notice_ok(msgs, "POLL1", TITLE, "2026-11-10T23:00:00.000Z", 30) is None


@pytest.mark.parametrize("body,needle", [
    (_notice_body(_hidden_ics(), phrase=False), "not listed by name"),
    (_notice_body(_hidden_ics(uid="poll-OTHER@optical")), "UID"),
    (_notice_body(_hidden_ics(start="20261110T223000Z")), "DTSTART"),
    (_notice_body(_hidden_ics(end="20261111T000000Z")), "DTEND"),
    (_notice_body(_hidden_ics(summary="[pollsmoke] OTHER")), "SUMMARY"),
    ("no ics at all, not listed by name on the calendar invite", "ICS"),
])
def test_hidden_notice_ok_rejects(body, needle):
    err = poll_smoke.hidden_notice_ok([_msg("Booked: x", body)], "POLL1", TITLE, "2026-11-10T23:00:00.000Z", 30)
    assert err is not None and needle in err


def test_hidden_notice_ok_needs_exactly_one():
    one = _msg("Booked: x", _notice_body(_hidden_ics()))
    assert "exactly 1" in poll_smoke.hidden_notice_ok([], "POLL1", TITLE, "2026-11-10T23:00:00Z", 30)
    assert "exactly 1" in poll_smoke.hidden_notice_ok([one, one], "POLL1", TITLE, "2026-11-10T23:00:00Z", 30)


# --- organiser "You booked" ---------------------------------------------------


def _booked_body(invite: str | None, hidden: str | None = None, failed: str | None = None) -> str:
    lines = ['"[pollsmoke] HIDDEN" is booked for Wed 11 November, 10:00 AM (30 minutes).', "Where: +61 4", ""]
    lines.append(f"On the calendar invite: {invite}" if invite else "No one is listed on the calendar invite.")
    if hidden:
        lines.append(f"Notified privately (asked to keep their response hidden from other invitees): {hidden}")
    if failed:
        lines.append(
            "Could not notify privately — their booking-notice email failed to send, so they may not know "
            f"about this meeting yet: {failed}")
    text = "\n".join(lines)
    html = "<p>On the calendar invite: " + (invite or "") + "</p>"
    return text + "\n" + html


def test_booked_mail_ok_accepts_names_in_any_order():
    msgs = [_msg("You booked: x", _booked_body("Poll Smoke B, Poll Smoke A"))]
    assert poll_smoke.booked_mail_ok(msgs, {"Poll Smoke A", "Poll Smoke B"}, set()) is None


def test_booked_mail_ok_hidden_split():
    msgs = [_msg("You booked: x", _booked_body("Hidden A", hidden="Hidden B"))]
    assert poll_smoke.booked_mail_ok(msgs, {"Hidden A"}, {"Hidden B"}) is None


@pytest.mark.parametrize("body,attendees,hidden,needle", [
    (_booked_body("Hidden A", hidden="Hidden B", failed="Hidden B"), {"Hidden A"}, {"Hidden B"}, "Could not notify"),
    (_booked_body("Hidden A"), {"Hidden A"}, {"Hidden B"}, "Notified privately"),
    (_booked_body("Hidden A", hidden="Hidden B"), {"Hidden A"}, set(), "Notified privately"),
    (_booked_body("Hidden A, Hidden B"), {"Hidden A"}, set(), "On the calendar invite"),
    (_booked_body(None), {"Hidden A"}, set(), "On the calendar invite"),
])
def test_booked_mail_ok_rejects(body, attendees, hidden, needle):
    err = poll_smoke.booked_mail_ok([_msg("You booked: x", body)], attendees, hidden)
    assert err is not None and needle in err


def test_booked_mail_ok_needs_exactly_one():
    m = _msg("You booked: x", _booked_body("A"))
    assert "exactly 1" in poll_smoke.booked_mail_ok([m, m], {"A"}, set())


# --- response-saved -----------------------------------------------------------


def _saved_body(name: str, verb: str, n: int, total: int) -> str:
    return (f'{name} {verb} "[pollsmoke] P1 happy".\n\n{n} of {total} invitees have now responded.\n'
            f"<p>{name} {verb} <strong>[pollsmoke] P1 happy</strong>.</p>")


def test_response_saved_mail_ok_first_response():
    msgs = [_msg("Poll Smoke A responded: x", _saved_body("Poll Smoke A", "responded to", 1, 2))]
    assert poll_smoke.response_saved_mail_ok(msgs, "Poll Smoke A", 1, 2) is None


@pytest.mark.parametrize("body,needle", [
    (_saved_body("Poll Smoke A", "updated their response to", 1, 2), "updated their response to"),
    (_saved_body("Poll Smoke A", "responded to", 2, 2), "1 of 2"),
    (_saved_body("Someone Else", "responded to", 1, 2), "Poll Smoke A responded to"),
])
def test_response_saved_mail_ok_rejects(body, needle):
    err = poll_smoke.response_saved_mail_ok([_msg("s", body)], "Poll Smoke A", 1, 2)
    assert err is not None and needle in err


def test_response_saved_mail_ok_accepts_any_of_several_counts():
    # The count is read when the background send runs (route.ts
    # fireOrganiserResponseNotification), so a sibling's save that lands in
    # between can legitimately make A's first notice read "2 of 2".
    msgs = [_msg("s", _saved_body("Unhappy A", "responded to", 2, 2))]
    assert poll_smoke.response_saved_mail_ok(msgs, "Unhappy A", (1, 2), 2) is None
    err = poll_smoke.response_saved_mail_ok(msgs, "Unhappy A", (1,), 2)
    assert err is not None and "1 of 2" in err


def test_response_saved_mail_ok_needs_exactly_one():
    m = _msg("s", _saved_body("Poll Smoke A", "responded to", 1, 2))
    assert "exactly 1" in poll_smoke.response_saved_mail_ok([m, m], "Poll Smoke A", 1, 2)
    assert "exactly 1" in poll_smoke.response_saved_mail_ok([], "Poll Smoke A", 1, 2)


# --- escalation / cancel / deadline --------------------------------------------


def _escalation_body(*names: str) -> str:
    lines = ['No time works for everyone invited to "[pollsmoke] UNHAPPY" (30 minutes, deadline x).', "",
             "Near-miss times:"]
    lines += [f"- Tue 10 November, 9:00 AM (works if you drop {n})" for n in names]
    return "\n".join(lines)


def test_escalation_mail_ok():
    msgs = [_msg("Action needed: x", _escalation_body("Unhappy A", "Unhappy B"))]
    assert poll_smoke.escalation_mail_ok(msgs, ["Unhappy A", "Unhappy B"]) is None


def test_escalation_mail_ok_rejects_a_missing_near_miss_and_duplicates():
    one = _msg("Action needed: x", _escalation_body("Unhappy B"))
    err = poll_smoke.escalation_mail_ok([one], ["Unhappy A", "Unhappy B"])
    assert err is not None and "works if you drop Unhappy A" in err
    good = _msg("Action needed: x", _escalation_body("Unhappy A", "Unhappy B"))
    assert "exactly 1" in poll_smoke.escalation_mail_ok([good, good], ["Unhappy A"])


def test_cancel_mail_ok():
    good = _msg("Cancelled: x", "This poll has been cancelled. No meeting will be booked, and any links …")
    assert poll_smoke.cancel_mail_ok([good]) is None
    assert "No meeting will be booked" in poll_smoke.cancel_mail_ok([_msg("Cancelled: x", "something else")])
    assert "exactly 1" in poll_smoke.cancel_mail_ok([good, good])
    assert "exactly 1" in poll_smoke.cancel_mail_ok([])


def test_deadline_mail_ok_matches_the_formatted_deadline():
    body = "Window: Mon 9 November – Sun 15 November\nNew deadline: Wed 11 November, 3:00 AM UTC\n"
    assert poll_smoke.deadline_mail_ok([_msg("Deadline extended: x", body)], "2026-11-11T03:00:00Z") is None
    err = poll_smoke.deadline_mail_ok([_msg("Deadline extended: x", body)], "2026-11-11T04:00:00Z")
    assert err is not None and "Wed 11 November, 4:00 AM UTC" in err


def test_mail_predicates_read_html_entities_unescaped():
    # Graph returns HTML-only bodies: an apostrophe or quote may be an entity.
    body = "<p>You&#39;re not listed by name on the calendar invite</p>" + _hidden_ics()
    assert poll_smoke.hidden_notice_ok([_msg("Booked: x", body)], "POLL1", TITLE, "2026-11-10T23:00:00Z", 30) is None


# --- calendar event vs booking ------------------------------------------------


def _google_event(**over):
    ev = {
        "id": "ev1",
        "summary": "[pollsmoke] P1 happy",
        "description": "Booked via Optical meeting poll.",
        "start": {"dateTime": "2026-11-11T10:00:00+11:00", "timeZone": "Australia/Sydney"},
        "end": {"dateTime": "2026-11-11T10:30:00+11:00", "timeZone": "Australia/Sydney"},
        "attendees": [{"email": "a@example.com", "responseStatus": "needsAction"}],
        "extendedProperties": {"private": {"optical_poll_id": "POLL1"}},
    }
    ev.update(over)
    return ev


def _check(ev, provider="google", slot="2026-11-10T23:00:00.000Z"):
    return poll_smoke.event_matches_booking(
        ev, slot_utc=slot, duration_min=30, title="[pollsmoke] P1 happy", poll_id="POLL1", provider=provider)


def test_event_matches_booking_accepts_the_real_shape():
    assert _check(_google_event()) is None


@pytest.mark.parametrize("over,needle", [
    ({"start": {"dateTime": "2026-11-11T10:30:00+11:00"}}, "start"),
    ({"end": {"dateTime": "2026-11-11T11:00:00+11:00"}}, "end"),
    ({"summary": "something else"}, "summary"),
    ({"description": "edited"}, "description"),
    ({"extendedProperties": {"private": {}}}, "optical_poll_id"),
    ({"attendees": [{"email": "a@example.com", "optional": True}]}, "optional"),
])
def test_event_matches_booking_rejects(over, needle):
    err = _check(_google_event(**over))
    assert err is not None and needle in err


def test_event_matches_booking_microsoft_reads_the_raw_attendee_type():
    ev = _google_event()
    ev.pop("description")
    ev["_graph"] = {"attendees": [{"type": "required", "emailAddress": {"address": "a@example.com"}}],
                    "body": {"contentType": "html", "content": "<p>Booked via Optical meeting poll.</p>"}}
    assert _check(ev, provider="microsoft") is None
    ev["_graph"]["attendees"][0]["type"] = "optional"
    assert "optional" in _check(ev, provider="microsoft")


def test_event_matches_booking_microsoft_reads_the_description_from_the_raw_body():
    ev = _google_event()
    ev.pop("description")
    ev["_graph"] = {"attendees": [], "body": {"contentType": "html",
                                              "content": '<html><body><div class="PlainText">Booked via Optical '
                                                         "meeting poll.</div></body></html>"}}
    assert _check(ev, provider="microsoft") is None
    ev["_graph"]["body"]["content"] = "<html><body>edited</body></html>"
    assert "description" in _check(ev, provider="microsoft")


def test_event_has_conference():
    assert poll_smoke.event_has_conference(_google_event()) is False
    assert poll_smoke.event_has_conference(_google_event(conferenceData={"entryPoints": []})) is True
    assert poll_smoke.event_has_conference({"_graph": {"isOnlineMeeting": True}}) is True
    assert poll_smoke.event_has_conference({"_graph": {"isOnlineMeeting": False}}) is False


def test_booking_row_matches():
    row = {"start_utc": "2026-11-10T23:00:00.000Z", "google_event_id": "ev1", "poll_id": "POLL1",
           "status": "confirmed"}
    assert poll_smoke.booking_row_matches(row, "2026-11-10T23:00:00Z", "ev1", "POLL1") is None
    assert "start_utc" in poll_smoke.booking_row_matches(row, "2026-11-10T23:30:00Z", "ev1", "POLL1")
    assert "google_event_id" in poll_smoke.booking_row_matches(row, "2026-11-10T23:00:00Z", "ev2", "POLL1")
    assert "poll_id" in poll_smoke.booking_row_matches(row, "2026-11-10T23:00:00Z", "ev1", "POLL2")


def test_slot_in_cells_compares_instants():
    cells = ["2026-11-10T23:00:00.000Z", "2026-11-10T23:30:00.000Z"]
    assert poll_smoke.slot_in_cells("2026-11-10T23:00:00Z", cells) is True
    assert poll_smoke.slot_in_cells("2026-11-11T10:30:00+11:00", cells) is True
    assert poll_smoke.slot_in_cells("2026-11-11T00:00:00Z", cells) is False
    assert poll_smoke.slot_in_cells(None, cells) is False


def test_cancelled_poll_ok():
    assert poll_smoke.cancelled_poll_ok({"status": "cancelled", "bookedSlotUtc": None, "gcalEventId": None}) is None
    assert "status" in poll_smoke.cancelled_poll_ok({"status": "open", "bookedSlotUtc": None, "gcalEventId": None})
    assert "bookedSlotUtc" in poll_smoke.cancelled_poll_ok(
        {"status": "cancelled", "bookedSlotUtc": "2026-11-10T23:00:00Z", "gcalEventId": None})
    assert "gcalEventId" in poll_smoke.cancelled_poll_ok(
        {"status": "cancelled", "bookedSlotUtc": None, "gcalEventId": "ev"})


# --- GUESTWAIT held body ------------------------------------------------------


def _held(**over):
    body = {
        "status": "open", "gcalEventId": None, "bookedSlotUtc": None,
        "intersection": {"allIn": True, "qualifyingCount": 2},
        "candidates": [{"slotStartUtc": "2026-11-10T23:00:00.000Z"}, {"slotStartUtc": "2026-11-10T23:30:00.000Z"}],
    }
    body.update(over)
    return body


def test_held_body_proves_intersection():
    cells = ["2026-11-10T23:00:00.000Z", "2026-11-10T23:30:00.000Z"]
    assert poll_smoke.held_body_proves_intersection(_held(), cells) is None
    assert "allIn" in poll_smoke.held_body_proves_intersection(
        _held(intersection={"allIn": False, "qualifyingCount": 2}), cells)
    assert "qualifyingCount" in poll_smoke.held_body_proves_intersection(
        _held(intersection={"allIn": True, "qualifyingCount": 0}), cells)
    assert "candidates" in poll_smoke.held_body_proves_intersection(
        _held(candidates=[{"slotStartUtc": cells[0]}]), cells)
    assert "status" in poll_smoke.held_body_proves_intersection(_held(status="booked"), cells)


# --- hidden-name peer payloads ------------------------------------------------


def _payload(labels, who, you_name="Hidden A", you_hidden=False):
    return {
        "paintableCells": ["c1"],
        "respondents": [{"label": label, "responded": True} for label in labels],
        "aggregate": {"c1": {"free": len(who), "ifNeeded": 0, "freeWho": list(who), "ifNeededWho": []}},
        "you": {"cells": [], "hideName": you_hidden, "name": you_name, "realigned": False},
    }


def test_peer_payload_hides_accepts_a_pseudonymised_peer():
    p = _payload(["Hidden A", "Quiet Otter"], ["Hidden A", "Quiet Otter"])
    assert poll_smoke.peer_payload_hides(
        p, hidden_names=["Hidden B"], want_labels={"Hidden A", "Quiet Otter"}, viewer_is_hidden=False) is None


def test_peer_payload_hides_rejects_a_leaked_name_anywhere():
    p = _payload(["Hidden A", "Quiet Otter"], ["Hidden A", "Hidden B"])
    err = poll_smoke.peer_payload_hides(
        p, hidden_names=["Hidden B"], want_labels={"Hidden A", "Quiet Otter"}, viewer_is_hidden=False)
    assert err is not None and "Hidden B" in err


def test_peer_payload_hides_rejects_wrong_labels():
    p = _payload(["Hidden A", "Hidden B"], [])
    err = poll_smoke.peer_payload_hides(
        p, hidden_names=["Hidden B"], want_labels={"Hidden A", "Quiet Otter"}, viewer_is_hidden=False)
    assert err is not None and "respondents" in err


def test_peer_payload_hides_lets_the_hidden_viewer_see_their_own_name_in_you():
    p = _payload(["Hidden A", "Quiet Otter"], ["Quiet Otter"], you_name="Hidden B", you_hidden=True)
    assert poll_smoke.peer_payload_hides(
        p, hidden_names=["Hidden B"], want_labels={"Hidden A", "Quiet Otter"}, viewer_is_hidden=True) is None
    p["you"]["hideName"] = False
    err = poll_smoke.peer_payload_hides(
        p, hidden_names=["Hidden B"], want_labels={"Hidden A", "Quiet Otter"}, viewer_is_hidden=True)
    assert err is not None and "hideName" in err


# --- status link --------------------------------------------------------------


def test_status_url_shape():
    url = "https://scheduler-dev.example.com/poll/POLL1/status?t=eyJwIjoxfQ.c2lnbmF0dXJlLWJ5dGVz"
    assert poll_smoke.status_url_shape(url, "POLL1") == "eyJwIjoxfQ.c2lnbmF0dXJlLWJ5dGVz"
    assert poll_smoke.status_url_shape(url, "POLL2") is None
    assert poll_smoke.status_url_shape("https://x/poll/POLL1/status", "POLL1") is None
    assert poll_smoke.status_url_shape("https://x/poll/POLL1?t=abc", "POLL1") is None
    assert poll_smoke.status_url_shape(None, "POLL1") is None


def test_tamper_token_changes_the_decoded_signature():
    sig_bytes = bytes(range(32))
    sig = base64.urlsafe_b64encode(sig_bytes).decode().rstrip("=")
    for payload in ("eyJwIjoxfQ", "x"):
        tok = f"{payload}.{sig}"
        bad = poll_smoke.tamper_token(tok)
        assert bad != tok and bad.split(".")[0] == payload
        bad_sig = bad.split(".", 1)[1]
        decoded = base64.urlsafe_b64decode(bad_sig + "=" * (-len(bad_sig) % 4))
        assert decoded != sig_bytes  # an unused-bits-only change would decode the same


# --- status page parsers --------------------------------------------------------


def _status_page(roster_rows: str, agg: str = "", candidates: str = '<p class="muted">No candidate times yet.</p>',
                 tz: str = "Australia/Sydney") -> str:
    return (
        "<!doctype html><html><head><title>t</title></head><body><div class=\"pane\" data-poll-id=\"POLL1\">"
        "<div class=\"head\"><h1>[pollsmoke] P1 happy</h1>"
        f"<p class=\"muted\">30 min &middot; 2026-11-08 to 2026-11-14 &middot; responses close 2026-11-07 14:00 "
        f"&middot; times shown in {tz}</p></div><div class=\"body\">"
        "<h2>Roster</h2><div class=\"overflow\"><table><tr><th>Name</th><th>Email</th><th>Status</th></tr>"
        + roster_rows + "</table></div><h2>Aggregate</h2>" + agg + "<h2>Top candidate times</h2>" + candidates
        + "<h2>Actions</h2></div></div></body></html>"
    )


_ROSTER = (
    '<tr><td>Poll Smoke A</td><td>a@example.com</td><td><span class="tick">&#10003;</span> responded</td></tr>'
    '<tr><td>Hidden B (Quiet Otter)</td><td>b@example.com</td><td><span class="cross">&mdash;</span> waiting</td></tr>'
    '<tr><td>Gone C</td><td>c@example.com</td><td><span class="cross">&mdash;</span> dropped</td></tr>'
)


def test_status_page_roster_states():
    states = poll_smoke.status_page_roster_states(_status_page(_ROSTER))
    assert states == {"Poll Smoke A": "responded", "Hidden B": "waiting", "Gone C": "dropped"}


def test_status_page_owner_tz():
    assert poll_smoke.status_page_owner_tz(_status_page(_ROSTER)) == "Australia/Sydney"
    assert poll_smoke.status_page_owner_tz("<html></html>") is None


def test_status_page_candidate_starts():
    cands = ('<ol><li>2026-11-11 10:00 &mdash; <span class="score">score 1.0</span> (organiser fit 1.0)</li>'
             '<li>2026-11-11 10:30 &mdash; <span class="score">score 0.9</span> (organiser fit 0.9)</li></ol>')
    assert poll_smoke.status_page_candidate_starts(_status_page(_ROSTER, candidates=cands)) == [
        "2026-11-11 10:00", "2026-11-11 10:30"]
    assert poll_smoke.status_page_candidate_starts(_status_page(_ROSTER)) == []


def test_status_page_aggregate_columns():
    agg = ('<div class="overflow"><table class="agg"><tr><th rowspan="2">Invitee</th>'
           '<th class="date" colspan="2">2026-11-11</th><th class="date" colspan="1">2026-11-12</th></tr>'
           '<tr><th class="time">10:00</th><th class="time">10:30</th><th class="time">09:00</th></tr></table></div>')
    assert poll_smoke.status_page_aggregate_columns(_status_page(_ROSTER, agg=agg)) == [
        "2026-11-11 10:00", "2026-11-11 10:30", "2026-11-12 09:00"]


def test_format_in_tz_matches_the_status_page_rendering():
    assert poll_smoke.format_in_tz("2026-11-10T23:00:00.000Z", "Australia/Sydney") == "2026-11-11 10:00"
    assert poll_smoke.format_in_tz("2026-11-10T23:00:00Z", "UTC") == "2026-11-10 23:00"


# --- P3 aggregate exactness -----------------------------------------------------


def test_expected_single_painter_aggregate():
    cells = ["2026-11-10T23:00:00.000Z", "2026-11-10T23:30:00.000Z"]
    assert poll_smoke.expected_single_painter_aggregate(cells, "Poll Smoke A") == {
        c: {"free": 1, "ifNeeded": 0, "freeWho": ["Poll Smoke A"], "ifNeededWho": []} for c in cells}


# --- P6 resolve window ----------------------------------------------------------


def test_resolve_window_for_slot_brackets_the_slot_in_every_zone():
    start, end = poll_smoke.resolve_window_for_slot("2026-11-10T23:00:00.000Z")
    assert start == date(2026, 11, 9) and end == date(2026, 11, 12)


# --- cleanup verification and exit verdict ----------------------------------------


def test_mark_gap_wait_keeps_an_earlier_send_out_of_a_skewed_watermark():
    # EDIT-mail counts 0 messages to A since a watermark taken
    # _MAIL_CLOCK_SKEW_S early; A's invite (sent at create) must be older
    # than that even when the tokens came from env vars with no delay.
    gap = 2 * poll_smoke._MAIL_CLOCK_SKEW_S + 1
    assert poll_smoke.mark_gap_wait(100.0, 100.0) == gap
    assert poll_smoke.mark_gap_wait(100.0, 100.0 + gap - 1) == 1
    assert poll_smoke.mark_gap_wait(100.0, 100.0 + gap + 30) == 0


def test_cleanup_verification_sql_names_the_three_tables():
    sql = dict(poll_smoke.cleanup_verification_sql({"P1", "P2"}))
    assert set(sql) == {"polls", "poll_invitees", "bookings"}
    assert "[pollsmoke]%" in sql["polls"]
    assert "'P1'" in sql["poll_invitees"] and "'P2'" in sql["bookings"]


def test_cleanup_verification_sql_without_ids_checks_polls_only():
    assert [name for name, _ in poll_smoke.cleanup_verification_sql(set())] == ["polls"]


def test_cleanup_residue():
    zero = {"polls": 0, "poll_invitees": 0, "bookings": 0}
    assert poll_smoke.cleanup_residue(3, {"P1", "P2"}, zero) == []
    problems = poll_smoke.cleanup_residue(1, {"P1", "P2"}, zero)
    assert problems and "1" in problems[0] and "2" in problems[0]
    problems = poll_smoke.cleanup_residue(2, {"P1", "P2"}, {"polls": 0, "poll_invitees": 3, "bookings": 0})
    assert problems == ["poll_invitees: 3 row(s) left after the wipe"]


def _r(label, status):
    return poll_smoke.StepResult(label, status == "PASS", "", status=status)


def test_run_verdict():
    assert poll_smoke.run_verdict([_r("P1", "PASS")], []) == (0, "ALL PASS")
    assert poll_smoke.run_verdict([_r("P1", "PASS"), _r("P2", "FAIL")], [])[0] == 1
    code, line = poll_smoke.run_verdict([_r("P1", "PASS")], ["calendar event x NOT deleted"])
    assert code == 1 and "cleanup" in line.lower()
    assert poll_smoke.run_verdict([], [])[0] == 2
    assert poll_smoke.run_verdict([_r("P1-mail", "SKIP")], [])[0] == 2
    code, line = poll_smoke.run_verdict([_r("P1", "PASS"), _r("P1-mail", "SKIP")], [])
    assert code == 0 and "1 step(s) SKIPPED" in line and line != "ALL PASS"


def test_run_state_skip_prints_a_dash_line(capsys):
    state = poll_smoke.RunState()
    state.skip("P3-mail", "mailbox reader unavailable")
    assert capsys.readouterr().out.strip() == "P3-mail SKIP — mailbox reader unavailable"
    assert state.results[0].status == "SKIP" and state.results[0].passed is False


# --- readers carry attachments; the relay matches the exact To address -------------


def test_gmail_reader_appends_text_attachments_fetched_by_id():
    ics = _hidden_ics()
    msg = {
        "id": "m9", "internalDate": "5000",
        "payload": {
            "mimeType": "multipart/mixed",
            "headers": [{"name": "Subject", "value": "Booked: [pollsmoke] HIDDEN"},
                        {"name": "To", "value": "b@example.com"}],
            "parts": [
                {"mimeType": "multipart/alternative", "parts": [
                    {"mimeType": "text/plain", "body": {"data": _b64u("notice text")}}]},
                {"mimeType": "text/calendar", "filename": "invite.ics",
                 "body": {"attachmentId": "att-1", "size": len(ics)}},
            ],
        },
    }

    class Fake(_FakeGmailClientForReader):
        def get_attachment(self, message_id, attachment_id):
            assert (message_id, attachment_id) == ("m9", "att-1")
            return ics

    q = poll_smoke.gmail_query("b@example.com", 0)
    out = poll_smoke.GmailReader(Fake({q: [{"id": "m9"}]}, {"m9": msg})).messages_to("b@example.com", 0)
    assert out[0][1] == "Booked: [pollsmoke] HIDDEN"
    assert "notice text" in out[0][3]
    assert poll_smoke.ics_fields(out[0][3])["UID"] == "poll-POLL1@optical"


def test_gmail_attachment_refs_only_text_parts_without_inline_data():
    msg = {"payload": {"parts": [
        {"mimeType": "text/calendar", "body": {"attachmentId": "a1"}},
        {"mimeType": "application/pdf", "body": {"attachmentId": "a2"}},
        {"mimeType": "text/plain", "body": {"data": _b64u("x")}},
    ]}}
    assert poll_smoke.gmail_attachment_refs(msg) == ["a1"]


def test_graph_reader_appends_text_attachments_when_the_message_has_any():
    m = _graph_mail_msg("Booked: [pollsmoke] HIDDEN", "2026-07-06T09:00:00Z", "b@example.com", "<p>notice</p>")
    m["id"] = "g1"
    m["hasAttachments"] = True

    class Fake(_FakeGraphMailClientForReader):
        def get_text_attachments(self, message_id):
            assert message_id == "g1"
            return [_hidden_ics()]

    out = poll_smoke.GraphReader(Fake([m])).messages_to("b@example.com", 0)
    assert poll_smoke.ics_fields(out[0][3])["UID"] == "poll-POLL1@optical"


def test_poll_mail_clients_extend_the_lib_clients():
    assert issubclass(poll_smoke.PollGmailClient, poll_smoke.GmailClient)
    assert issubclass(poll_smoke.PollGraphMailClient, poll_smoke.GraphMailClient)
    assert "hasAttachments" in poll_smoke.PollGraphMailClient._SELECT.split(",")


def test_resolve_token_mailbox_ignores_a_link_sent_to_a_tagged_address():
    # P-M0: Gmail's to: search can match a '+' subaddress; the relay must
    # only take a link from a message sent to exactly this invitee.
    tagged = _gmail_msg([("text/plain", "https://s.example.com/poll/P-E?t=C-TOKEN")], 5_000_000)
    tagged["payload"]["headers"] = [{"name": "To", "value": "a+editc@example.com"},
                                     {"name": "Subject", "value": "[pollsmoke] EDIT"}]
    own = _gmail_msg([("text/plain", "https://s.example.com/poll/P-E?t=A-TOKEN")], 4_000_000)
    own["payload"]["headers"] = [{"name": "To", "value": "a@example.com"},
                                  {"name": "Subject", "value": "[pollsmoke] EDIT"}]

    class Both:
        def list_messages(self, q):
            return [{"id": "tagged"}, {"id": "own"}]

        def get_message(self, mid, format="full"):
            return tagged if mid == "tagged" else own

    restore = _scaled_mailbox_timing(1.0, 0.01)
    poll_smoke.configure_gmail_client(Both())
    os.environ.pop("EXACT_TO_TEST_TOKEN", None)
    try:
        assert poll_smoke.resolve_token("EXACT_TO_TEST_TOKEN", "x", "P-E", "a@example.com", not_before=0) == "A-TOKEN"
    finally:
        restore()


# --- fetch_mail: the content-assertion read path -----------------------------------


class _ScriptedReader:
    def __init__(self, batches):
        self.batches = list(batches)
        self.calls = 0

    def messages_to(self, to, not_before):
        self.calls += 1
        return self.batches[min(self.calls - 1, len(self.batches) - 1)]

    def close(self):
        pass


def _scaled_mail_wait(timeout_s, interval_s, settle_s):
    names = ("_MAIL_WAIT_TIMEOUT_S", "_MAIL_CHECK_INTERVAL_S", "_MAIL_SETTLE_S")
    orig = {n: getattr(poll_smoke, n) for n in names}
    for n, v in zip(names, (timeout_s, interval_s, settle_s)):
        setattr(poll_smoke, n, v)

    def restore():
        for n, v in orig.items():
            setattr(poll_smoke, n, v)
        poll_smoke.configure_mail_reader(None)

    return restore


def test_fetch_mail_unavailable_without_a_reader():
    poll_smoke.configure_mail_reader(None)
    with pytest.raises(poll_smoke.MailUnavailable):
        poll_smoke.fetch_mail("a@example.com", "s", 0)


def test_fetch_mail_waits_for_the_message_then_rereads_after_settling():
    m = _msg("Cancelled: x", "No meeting will be booked", to="a@example.com")
    reader = _ScriptedReader([[], [], [m], [m, m]])
    restore = _scaled_mail_wait(1.0, 0.0, 0.0)
    poll_smoke.configure_mail_reader(reader)
    try:
        got = poll_smoke.fetch_mail("a@example.com", "Cancelled: x", 0)
        assert len(got) == 2  # the settle re-read catches a late duplicate
        assert reader.calls == 4
    finally:
        restore()


def test_fetch_mail_zero_expected_reads_once_after_settling():
    reader = _ScriptedReader([[]])
    restore = _scaled_mail_wait(1.0, 0.0, 0.0)
    poll_smoke.configure_mail_reader(reader)
    try:
        assert poll_smoke.fetch_mail("a@example.com", "s", 0, want_at_least=0) == []
        assert reader.calls == 1
    finally:
        restore()


def test_fetch_mail_scope_error_is_unavailable_and_disables_the_reader():
    class NoScope:
        def messages_to(self, to, nb):
            raise poll_smoke.MailScopeError("403")

        def close(self):
            pass

    restore = _scaled_mail_wait(0.05, 0.0, 0.0)
    poll_smoke.configure_mail_reader(NoScope())
    try:
        with pytest.raises(poll_smoke.MailUnavailable):
            poll_smoke.fetch_mail("a@example.com", "s", 0)
        assert poll_smoke._mail_reader is None
    finally:
        restore()


def test_fetch_mail_persistent_http_error_raises_after_the_timeout():
    class Down:
        def messages_to(self, to, nb):
            raise httpx.ConnectError("down")

        def close(self):
            pass

    restore = _scaled_mail_wait(0.05, 0.0, 0.0)
    poll_smoke.configure_mail_reader(Down())
    try:
        with pytest.raises(httpx.HTTPError):
            poll_smoke.fetch_mail("a@example.com", "s", 0)
    finally:
        restore()


def test_mail_check_records_skip_pass_and_fail():
    restore = _scaled_mail_wait(0.05, 0.0, 0.0)
    try:
        state = poll_smoke.RunState()
        poll_smoke.configure_mail_reader(None)
        poll_smoke.mail_check(state, "X-mail", "a@example.com", "Cancelled: x", 0, poll_smoke.cancel_mail_ok, "ok")
        good = _msg("Cancelled: x", "No meeting will be booked", to="a@example.com")
        poll_smoke.configure_mail_reader(_ScriptedReader([[good]]))
        poll_smoke.mail_check(state, "Y-mail", "a@example.com", "Cancelled: x", 0, poll_smoke.cancel_mail_ok, "ok")
        poll_smoke.configure_mail_reader(_ScriptedReader([[]]))
        poll_smoke.mail_check(state, "Z-mail", "a@example.com", "Cancelled: x", 0, poll_smoke.cancel_mail_ok, "ok")
        assert [(r.label, r.status) for r in state.results] == [
            ("X-mail", "SKIP"), ("Y-mail", "PASS"), ("Z-mail", "FAIL")]
    finally:
        restore()


# --- run_nudge_check wiring, against fakes -------------------------------------


class _NudgeWorld:
    """Fake organiser API + public pages for one NUDGE poll. A correct
    server re-sends the invite's own link on a nudge (the deadline is
    unchanged), so "OLD" stays live. `rotate_at` = n simulates a regression
    where the n-th nudge re-issues a different link and kills "OLD"."""

    def __init__(self, rotate_at=None, old_live_before=True):
        self.rotate_at = rotate_at
        self.old_live_before = old_live_before  # False: a stale token from the shell
        self.nudges = 0
        self.status = "open"

    @staticmethod
    def _resp(code, body=None, text=None, headers=None):
        req = httpx.Request("GET", "https://x")
        if text is not None:
            return httpx.Response(code, text=text, headers=headers or {}, request=req)
        return httpx.Response(code, json=body, request=req)

    # SchedulerClient.request
    def request(self, method, path, **kw):
        if (method, path) == ("POST", "/v1/polls"):
            return self._resp(201, {"id": "PN", "statusUrl": "https://x/poll/PN/status?t=s"})
        if (method, path) == ("GET", "/v1/polls/PN"):
            return self._resp(200, {"status": self.status, "bookedSlotUtc": None, "gcalEventId": None})
        if (method, path) == ("POST", "/v1/polls/PN/nudge"):
            self.nudges += 1
            return self._resp(200, {"nudged": ["n@example.com"], "respondedCount": 0, "totalCount": 1})
        if (method, path) == ("POST", "/v1/polls/PN/cancel"):
            self.status = "cancelled"
            return self._resp(200, {"id": "PN", "status": "cancelled"})
        if (method, path) == ("GET", "/v1/bookings"):
            return self._resp(200, {"bookings": []})
        raise AssertionError(f"unexpected {method} {path}")

    def _live(self, token):
        if token == "OLD":
            return self.old_live_before and (self.rotate_at is None or self.nudges < self.rotate_at)
        if token == "FRESH":
            return self.nudges >= 1
        return False

    # public httpx.Client.get
    def get(self, url, params=None):
        t = (params or {}).get("t")
        if url.endswith("/poll/PN/grid"):
            if self._live(t):
                return self._resp(200, {"paintableCells": [], "you": {}})
            return self._resp(401, {"error": "invalid_token"})
        if url.endswith("/poll/PN"):
            if self._live(t):
                return self._resp(200, text=(f'<html data-poll-id="PN" data-token="{t}">'
                                             '<script src="/poll/_static/poll.abc123.js"></script></html>'))
            return self._resp(200, text="<html><p>This link has expired.</p></html>")
        if url.endswith("/poll/_static/poll.abc123.js"):
            return self._resp(200, text="//js", headers={"content-type": "text/javascript"})
        raise AssertionError(f"unexpected GET {url}")


def _run_nudge(monkeypatch, world, nudge_link="OLD"):
    monkeypatch.setenv("NUDGE_INVITEE_EMAIL", "n@example.com")
    monkeypatch.setenv("NUDGE_OLD_TOKEN", "OLD")
    monkeypatch.setenv("NUDGE_TOKEN", nudge_link)
    poll_smoke.configure_mail_reader(None)
    env = poll_smoke.PollSmokeEnv(
        url="https://x", organiser=None, invitee_a_email="a@example.com", invitee_b_email="b@example.com",
        d1_database_id=None, repo_root=Path("."),
    )
    state = poll_smoke.RunState()
    poll_smoke.run_nudge_check(env, world, world, state)
    return [(r.label, r.status) for r in state.results]


def test_run_nudge_check_proves_the_invite_link_survives_both_nudges_and_the_cancel(monkeypatch):
    assert _run_nudge(monkeypatch, _NudgeWorld()) == [
        ("NUDGE-send", "PASS"), ("NUDGE-same-link", "PASS"), ("NUDGE-resolve", "PASS"),
        ("NUDGE-renudge", "PASS"), ("NUDGE-cancel", "PASS"), ("NUDGE-cancel-mail", "SKIP"),
    ]


def test_run_nudge_check_fails_when_the_nudge_mails_a_different_link(monkeypatch):
    results = _run_nudge(monkeypatch, _NudgeWorld(rotate_at=1), nudge_link="FRESH")
    assert results == [("NUDGE-send", "PASS"), ("NUDGE-same-link", "FAIL")]


def test_run_nudge_check_fails_when_the_same_link_is_mailed_but_no_longer_resolves(monkeypatch):
    # The mailed token matches, but the server stored some other hash.
    results = _run_nudge(monkeypatch, _NudgeWorld(rotate_at=1), nudge_link="OLD")
    assert results == [("NUDGE-send", "PASS"), ("NUDGE-same-link", "FAIL")]


def test_run_nudge_check_fails_when_the_second_nudge_kills_the_invite_link(monkeypatch):
    results = _run_nudge(monkeypatch, _NudgeWorld(rotate_at=2))
    assert results[-1] == ("NUDGE-renudge", "FAIL")
    assert ("NUDGE-same-link", "PASS") in results



def test_run_nudge_check_fails_when_the_invite_link_is_not_live_before_the_nudge(monkeypatch):
    # Review finding 2: a stale NUDGE_OLD_TOKEN 401s on this poll whether or
    # not the nudge rotates, so "dead after" proves nothing unless the link
    # was shown live first.
    world = _NudgeWorld(old_live_before=False)
    assert _run_nudge(monkeypatch, world) == [("NUDGE", "FAIL")]
    assert world.nudges == 0


# --- recorded-call fakes for the other modes' wiring (review finding 4) ---------


class _Recorder:
    """Stands in for SchedulerClient (request) and the public httpx.Client
    (get/put). `routes` maps (METHOD, path) to (status, json-or-text) or to
    a callable taking the call's kwargs; every call is recorded in order,
    into `log` too when one is shared with other fakes."""

    def __init__(self, routes, log=None):
        self.routes = routes
        self.calls = log if log is not None else []

    def _do(self, method, path, kw):
        self.calls.append((method, path, kw))
        route = self.routes.get((method, path))
        if route is None:
            raise AssertionError(f"unexpected {method} {path}")
        code, body = route(kw) if callable(route) else route
        req = httpx.Request(method, "https://x" + path)
        if body is None:
            return httpx.Response(code, request=req)
        if isinstance(body, str):
            return httpx.Response(code, text=body, request=req)
        return httpx.Response(code, json=body, request=req)

    def request(self, method, path, **kw):
        return self._do(method, path, kw)

    def get(self, url, params=None):
        from urllib.parse import urlparse as _up
        return self._do("GET", _up(url).path, {"params": params})

    def put(self, url, params=None, json=None):
        from urllib.parse import urlparse as _up
        return self._do("PUT", _up(url).path, {"params": params, "json": json})


class _Cal:
    def __init__(self, events):
        self.events = events

    def list_events(self, a, b):
        return self.events


def _env(**over):
    kw = dict(url="https://x", organiser=None, invitee_a_email="a@example.com", invitee_b_email="b@example.com",
              d1_database_id=None, repo_root=Path("."))
    kw.update(over)
    return poll_smoke.PollSmokeEnv(**kw)


C0, C1 = "2026-11-10T23:00:00.000Z", "2026-11-10T23:30:00.000Z"


def _booked_event(title, poll_id, attendees, slot=C0):
    return {
        "id": "EV", "summary": title, "description": "Booked via Optical meeting poll.",
        "start": {"dateTime": slot}, "end": {"dateTime": poll_smoke.parse_instant(slot).replace(minute=30).isoformat()},
        "attendees": [{"email": a} for a in attendees],
        "extendedProperties": {"private": {"optical_poll_id": poll_id}},
    }


def _labels(state):
    return [(r.label, r.status) for r in state.results]


# P6


def _p6(tasks, event):
    sched = _Recorder({
        ("POST", "/v1/resolve"): (200, {"plan_hash": "H1"}),
        ("GET", "/v1/tasks"): (200, {"tasks": tasks}),
    })
    state = poll_smoke.RunState()
    poll_smoke.check_no_meeting_import(
        sched, _Cal([event]), state, poll_id="P1", event_id="EV", slot=C0, window_from="a", window_to="b",
    )
    return sched, state


def test_p6_resolves_the_booked_days_then_reads_tasks_and_keeps_the_plan_for_cleanup():
    sched, state = _p6([], _booked_event("t", "P1", []))
    assert [(m, p) for m, p, _ in sched.calls] == [("POST", "/v1/resolve"), ("GET", "/v1/tasks")]
    assert sched.calls[0][2]["json"] == {"window_start": "2026-11-09T00:00", "window_end": "2026-11-12T00:00"}
    assert _labels(state) == [("P6", "PASS")]
    assert state.plan_hashes == {"H1"}


def test_p6_fails_on_an_imported_row_or_a_moved_event():
    _s, state = _p6([{"id": "T", "source": {"kind": "meeting", "external_id": "EV"}}], _booked_event("t", "P1", []))
    assert _labels(state) == [("P6", "FAIL")]
    _s, state = _p6([], _booked_event("t", "P1", [], slot=C1))
    assert _labels(state) == [("P6", "FAIL")]


def test_cleanup_plans_deletes_and_rereads_each_plan():
    sched = _Recorder({
        ("DELETE", "/v1/plans/H1"): (204, None), ("GET", "/v1/plans/H1"): (404, {"error": "not_found"}),
        ("DELETE", "/v1/plans/H2"): (409, {"error": "already_committed"}),
    })
    cleaned, not_cleaned = poll_smoke.cleanup_plans(sched, {"H1", "H2"})
    assert len(cleaned) == 1 and "H1" in cleaned[0]
    assert len(not_cleaned) == 1 and "H2" in not_cleaned[0] and "409" in not_cleaned[0]


class _MailCapD1:
    def __init__(self, changes: int = 1):
        self.sql: list[str] = []
        self._changes = changes

    def execute_changes(self, sql: str) -> int:
        self.sql.append(sql)
        return self._changes


def test_reset_mail_cap_deletes_only_the_organisers_counter_rows():
    # Several runs in one UTC day used up OUTBOUND_MAIL_DAILY_CAP (50) and
    # EDIT-deadline got 429 mail_cap_exceeded (2026-11-12). The harness resets
    # the organiser's own counter before it runs, on smoke D1s only.
    d1 = _MailCapD1(changes=1)
    note = poll_smoke.reset_organiser_mail_cap(d1, "O'Rg@example.com")
    assert d1.sql == ["DELETE FROM outbound_mail_counts WHERE subject = 'O''Rg@example.com'"]
    assert "O'Rg@example.com" in note and "1" in note


def test_cleanup_plans_counts_a_plan_already_gone_as_cleaned():
    # A later replan of the organiser's week supersedes P6's plan, so the
    # DELETE finds nothing (404). The re-read confirms it's gone: cleaned.
    sched = _Recorder({("DELETE", "/v1/plans/H1"): (404, {"error": "not_found"}),
                       ("GET", "/v1/plans/H1"): (404, {"error": "not_found"})})
    cleaned, not_cleaned = poll_smoke.cleanup_plans(sched, {"H1"})
    assert not_cleaned == [] and "H1" in cleaned[0] and "already gone" in cleaned[0]


def test_cleanup_plans_flags_a_plan_still_readable_after_delete():
    sched = _Recorder({("DELETE", "/v1/plans/H1"): (204, None), ("GET", "/v1/plans/H1"): (200, {"plan_hash": "H1"})})
    cleaned, not_cleaned = poll_smoke.cleanup_plans(sched, {"H1"})
    assert cleaned == [] and "H1" in not_cleaned[0]


# GUESTWAIT lift


def _lift(patch_body):
    title = "[pollsmoke] GUESTWAIT"
    booked = {"status": "booked", "bookedSlotUtc": C0, "gcalEventId": "EV"}
    sched = _Recorder({
        ("PATCH", "/v1/polls/PG"): (200, patch_body),
        ("GET", "/v1/polls/PG"): (200, booked),
        ("POST", "/v1/polls/PG/cancel"): (409, {"error": "invalid_status"}),
    })
    state = poll_smoke.RunState()
    poll_smoke.lift_guest_wait(
        _env(), sched, _Cal([_booked_event(title, "PG", ["a@example.com", "b@example.com"])]), state,
        poll_id="PG", title=title, cells=[C0, C1], window_from="a", window_to="b",
    )
    return sched, state


def test_guestwait_lift_patches_the_guest_link_off_and_books_in_that_call():
    sched, state = _lift({"status": "booked", "bookedSlotUtc": C0, "gcalEventId": "EV"})
    assert sched.calls[0][:2] == ("PATCH", "/v1/polls/PG") and sched.calls[0][2]["json"] == {"guestLink": False}
    assert _labels(state) == [("GUESTWAIT-lift", "PASS"), ("GUESTWAIT-cancel", "PASS")]
    assert state.event_ids == {"EV"}


def test_guestwait_lift_fails_when_the_patch_response_itself_is_not_booked():
    # Review finding 3: updatePollCore re-reads after maybeBookOnAllIn, so
    # the PATCH response must already say booked at a painted cell.
    _s, state = _lift({"status": "open", "bookedSlotUtc": None, "gcalEventId": None})
    assert _labels(state)[0] == ("GUESTWAIT-lift", "FAIL")
    _s, state = _lift({"status": "booked", "bookedSlotUtc": "2026-11-11T05:00:00.000Z", "gcalEventId": "EV"})
    assert _labels(state)[0] == ("GUESTWAIT-lift", "FAIL")


# BOOKBEST-zero drop + cancel


def _zero(extra_messages):
    title = "[pollsmoke] BOOKBEST zero"
    sched = _Recorder({
        ("PATCH", "/v1/polls/PZ"): (200, {"status": "open"}),
        ("POST", "/v1/polls/PZ/cancel"): (200, {"status": "cancelled"}),
        ("GET", "/v1/polls/PZ"): (200, {"status": "cancelled", "bookedSlotUtc": None, "gcalEventId": None}),
        ("GET", "/v1/bookings"): (200, {"bookings": []}),
    })
    msgs = [_msg(f"Cancelled: {title}", "No meeting will be booked", to="a@example.com", sent_at=10**10)]
    restore = _scaled_mail_wait(0.05, 0.0, 0.0)
    poll_smoke.configure_mail_reader(_ScriptedReader([msgs + extra_messages]))
    try:
        state = poll_smoke.RunState()
        poll_smoke.drop_then_cancel(
            _env(), sched, state, poll_id="PZ", title=title, drop_id="IDB", window_from="a", window_to="b",
        )
    finally:
        restore()
    return sched, state


def test_bookbest_zero_drops_b_before_cancelling_and_only_a_is_told():
    sched, state = _zero([])
    assert [(m, p) for m, p, _ in sched.calls][:2] == [("PATCH", "/v1/polls/PZ"), ("POST", "/v1/polls/PZ/cancel")]
    assert sched.calls[0][2]["json"] == {"removeInviteeIds": ["IDB"]}
    assert _labels(state) == [("BOOKBEST-zero-cancel", "PASS"), ("BOOKBEST-zero-cancel-mail", "PASS")]


def test_bookbest_zero_fails_when_the_dropped_invitee_is_told():
    _s, state = _zero([_msg("Cancelled: [pollsmoke] BOOKBEST zero", "No meeting will be booked",
                            to="b@example.com", sent_at=10**10)])
    assert _labels(state)[-1] == ("BOOKBEST-zero-cancel-mail", "FAIL")


# UNHAPPY2b hold


def _hold(monkeypatch, later):
    title = "[pollsmoke] UNHAPPY"
    log = []
    saved = _msg(f"Unhappy A responded: {title}", _saved_body("Unhappy A", "responded to", 1, 2), to=ORG, sent_at=10**10)
    esc = _msg(f"Action needed: {title} — no slot works for everyone", "x", to=ORG, sent_at=10**10)

    class Reader:
        def messages_to(self, to, nb):
            log.append(("mail", to))
            revised = any(c[0] == "PUT" for c in log)
            return [saved, esc] + (later if revised else [])

        def close(self):
            pass

    public = _Recorder({("PUT", "/poll/PU/response"): (200, {"paintableCells": [], "you": {}})}, log=log)
    monkeypatch.setattr(poll_smoke, "hold_poll_status", lambda *a, **k: log.append(("hold",)) or {})
    monkeypatch.setattr(poll_smoke, "UNHAPPY_DEBOUNCE_HOLD_S", 0.0)
    restore = _scaled_mail_wait(0.05, 0.0, 0.0)
    poll_smoke.configure_mail_reader(Reader())
    try:
        state = poll_smoke.RunState()
        poll_smoke.revise_and_hold(
            _env(organiser=poll_smoke.Identity(scheduler_url="x", bearer="b", refresh_token="r", expected_email=ORG)),
            None, public, state, poll_id="PU", title=title, token_a="TA", cell_a=[C0], cell_b=[C1],
            first_save_mark=0,
        )
    finally:
        restore()
    return log, state


def test_unhappy2b_reads_the_first_notice_before_the_revise_and_recounts_after_the_hold(monkeypatch):
    log, state = _hold(monkeypatch, [])
    kinds = [entry[0] for entry in log]
    assert kinds.index("mail") < kinds.index("PUT") < kinds.index("hold") < len(kinds) - 1 - kinds[::-1].index("mail")
    put = next(entry for entry in log if entry[0] == "PUT")
    assert put[2]["json"]["cells"] == [{"cell": C0, "state": "free"}, {"cell": C1, "state": "free"}]
    assert _labels(state) == [("UNHAPPY2b", "PASS"), ("UNHAPPY2b-mail", "PASS")]


def test_unhappy2b_fails_on_a_second_notice_after_the_revise(monkeypatch):
    late = _msg("Unhappy A responded: [pollsmoke] UNHAPPY",
                _saved_body("Unhappy A", "updated their response to", 2, 2), to=ORG, sent_at=10**10)
    _log, state = _hold(monkeypatch, [late])
    assert _labels(state) == [("UNHAPPY2b", "PASS"), ("UNHAPPY2b-mail", "FAIL")]


# HIDDEN: B paints first


def test_hidden_mode_paints_b_first_then_reads_a_open_grid_then_a_books(monkeypatch):
    title = "[pollsmoke] HIDDEN"
    painted = {"A": False}
    invitees = [{"id": "IA", "email": "a@example.com", "pseudonym": "Calm Heron"},
                {"id": "IB", "email": "b@example.com", "pseudonym": "Quiet Otter"}]

    def poll_get(kw):
        if painted["A"]:
            return 200, {"status": "booked", "bookedSlotUtc": C0, "gcalEventId": "EV", "invitees": invitees}
        return 200, {"status": "open", "bookedSlotUtc": None, "gcalEventId": None, "invitees": invitees}

    def grid(a_name):
        return {"paintableCells": [C0, C1],
                "respondents": [{"label": a_name, "responded": True}, {"label": "Quiet Otter", "responded": True}],
                "aggregate": {C0: {"free": 1, "ifNeeded": 0, "freeWho": ["Quiet Otter"], "ifNeededWho": []}},
                "you": {"cells": [], "hideName": False, "name": a_name, "realigned": False}}

    def put(kw):
        if kw["params"]["t"] == "TB":
            body = grid("Poll Smoke Hidden A")
            body["you"] = {"cells": [], "hideName": True, "name": "Hidden B", "realigned": False}
            return 200, body
        painted["A"] = True
        return 200, grid("Hidden A")

    page = ('<html><h2>Roster</h2><table><tr><td>Hidden B (Quiet Otter)</td><td>b@example.com</td>'
            '<td><span class="tick">&#10003;</span> responded</td></tr></table><h2>Aggregate</h2></html>')
    log = []
    sched = _Recorder({
        ("POST", "/v1/polls"): (201, {"id": "PH"}),
        ("GET", "/v1/polls/PH"): poll_get,
        ("GET", "/poll/PH/status"): (200, page),
        ("POST", "/v1/polls/PH/cancel"): (409, {"error": "invalid_status"}),
    }, log=log)
    public = _Recorder({
        ("GET", "/poll/PH/grid"): (200, grid("Poll Smoke Hidden A")),
        ("PUT", "/poll/PH/response"): put,
    }, log=log)
    monkeypatch.setenv("HIDDEN_A_TOKEN", "TA")
    monkeypatch.setenv("HIDDEN_B_TOKEN", "TB")
    poll_smoke.configure_mail_reader(None)
    state = poll_smoke.RunState()
    env = _env(organiser=poll_smoke.Identity(scheduler_url="x", bearer="b", refresh_token="r", expected_email=ORG))
    poll_smoke.run_hidden_invitee_mode(env, sched, _Cal([_booked_event(title, "PH", ["a@example.com"])]), public, state)

    public_calls = [(m, (kw.get("params") or {}).get("t"), (kw.get("json") or {}).get("hideName"))
                    for m, p, kw in log if p.startswith("/poll/PH/") and p != "/poll/PH/status"]
    assert public_calls == [("GET", "TA", None), ("PUT", "TB", True), ("GET", "TA", None), ("PUT", "TA", False)]
    assert _labels(state) == [
        ("HIDDEN-peer", "PASS"), ("HIDDEN", "PASS"), ("HIDDEN-notice-mail", "SKIP"),
        ("HIDDEN-organiser-mail", "SKIP"), ("HIDDEN-cancel", "PASS"),
    ]


if __name__ == "__main__":
    sys.exit(__import__("pytest").main([__file__, "-v"]))
