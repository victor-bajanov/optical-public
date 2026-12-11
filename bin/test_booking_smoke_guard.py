#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Guard for bin/booking-smoke.py's dev-url/req guard: proves it binds the
SHARED _smoke_lib primitives rather than re-declaring its own drifted copy.

Same drift class bin/test_feed_smoke_guard.py fixed for feed-smoke.py: the
local assert_dev_url was fail-open on prod's own workers.dev subdomain
(weekly-scheduling-assistant.*.workers.dev). Behaviour gained by switching
to the shared import: prod's own workers.dev subdomain becomes REFUSED.

The db guard is NOT the shared one: booking-smoke's direct-D1 cleanup must
hit exactly the db its wrangler env owns (assert_smoke_db(db_id, env) —
dev<->scheduler-dev), which is TIGHTER than _smoke_lib.assert_dev_db. A
test below pins that so a future "switch everything" pass can't silently
widen it.

Run: uv run bin/test_booking_smoke_guard.py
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


booking_smoke = _load("booking_smoke_guard_test", "booking-smoke.py")
# booking-smoke.py loads _smoke_lib.py itself via importlib and stores that
# exact module instance as its own `_smoke_lib` global — reuse THAT instance
# for the `is` identity checks, and pin its file path so a decoy module
# can't satisfy them (same rationale as test_feed_smoke_guard.py).
smoke_lib = booking_smoke._smoke_lib


# =============================================================================
# booking-smoke binds the shared _smoke_lib primitives — not local copies
# =============================================================================


def test_booking_smoke_assert_dev_url_is_smoke_lib_assert_dev_url():
    assert booking_smoke.assert_dev_url is smoke_lib.assert_dev_url
    assert smoke_lib.__file__ == str((BIN / "_smoke_lib.py").resolve())


def test_booking_smoke_req_is_smoke_lib_req():
    assert booking_smoke.req is smoke_lib.req
    assert smoke_lib.__file__ == str((BIN / "_smoke_lib.py").resolve())


def test_booking_smoke_db_ids_come_from_smoke_lib():
    assert booking_smoke.DEV_DB_ID == smoke_lib.DEV_DB_ID
    assert booking_smoke.PROD_DB_ID == smoke_lib.PROD_DB_ID


# =============================================================================
# Behavioural spot-checks through the booking-smoke binding
# =============================================================================


def test_dev_host_accepted():
    booking_smoke.assert_dev_url("https://scheduler-dev.example.com")  # no raise




def test_prod_host_refused():
    with pytest.raises(SystemExit):
        booking_smoke.assert_dev_url("https://scheduler.example.com")


def test_prod_own_workers_dev_subdomain_refused():
    # Behaviour fix: the local copy's blanket "*.workers.dev" rule was
    # fail-open on prod's own workers.dev subdomain.
    with pytest.raises(SystemExit):
        booking_smoke.assert_dev_url("https://weekly-scheduling-assistant.someacct.workers.dev")


def test_other_workers_dev_subdomain_accepted():
    booking_smoke.assert_dev_url("https://weekly-scheduling-assistant-dev.someacct.workers.dev")  # no raise


# =============================================================================
# assert_smoke_db stays LOCAL — an env-consistency pin deliberately tighter
# than the shared guard. Pin it so it can't widen silently.
# =============================================================================


def test_assert_smoke_db_pins_the_db_to_the_wrangler_env():
    """The direct-D1 cleanup must hit exactly the db the target env owns,
    never another db and never prod."""
    booking_smoke.assert_smoke_db(smoke_lib.DEV_DB_ID, "dev")  # no raise
    for db_id, env in (
        (smoke_lib.PROD_DB_ID, "dev"),
        ("not-a-known-db", "dev"), (smoke_lib.DEV_DB_ID, "prod"),
    ):
        with pytest.raises(SystemExit):
            booking_smoke.assert_smoke_db(db_id, env)
    assert not hasattr(booking_smoke, "assert_dev_db")


def test_wrangler_envs_are_the_known_smoke_deployments():
    expected = ("dev",)
    assert booking_smoke.WRANGLER_ENVS == expected




# =============================================================================
# assert_url_matches_env (2026-09-17 final review, MUST-FIX): cross-checks
# SCHEDULER_URL against --wrangler-env before any Turnstile secret is
# swapped, so a mismatched pair can't swap one env's secret while probing
# another env's live booking page. Same shape as _smoke_lib's own
# assert_env_consistent (db_id <-> host), generalised to wrangler_env.
# =============================================================================


def test_assert_url_matches_env_accepts_the_dev_pair():
    booking_smoke.assert_url_matches_env("https://scheduler-dev.example.com", "dev")  # no raise


def test_assert_url_matches_env_skips_workers_dev_hosts_for_dev():
    booking_smoke.assert_url_matches_env(
        "https://weekly-scheduling-assistant-dev.someacct.workers.dev", "dev")  # no raise


def test_assert_url_matches_env_is_smoke_lib_assert_url_matches_env():
    assert booking_smoke.assert_url_matches_env is smoke_lib.assert_url_matches_env




# =============================================================================
# --provider / --wrangler-env (2026-09-17): booking-smoke on either provider.
# The Turnstile secret it restores is per env
# (TURNSTILE_SECRET_<ENV>), the D1 cleanup is pinned to that env's db, the
# calendar clients come from the provider factory, and preflight checks the
# bearer's provider — same shape as feed/poll/multiuser/meeting-smoke.
# =============================================================================


def test_booking_smoke_binds_the_shared_provider_primitives():
    assert booking_smoke.make_calendar_client is smoke_lib.make_calendar_client
    assert booking_smoke.preflight_whoami is smoke_lib.preflight_whoami
    # 2026-09-17 review fix: run_base_mode/run_decline_mode call
    # preflight_whoami directly now, so the old check_whoami/safe_json_body
    # bindings (never used elsewhere in this file) are gone.
    assert not hasattr(booking_smoke, "check_whoami")
    assert not hasattr(booking_smoke, "safe_json_body")


def test_booking_smoke_rsvps_through_the_provider_neutral_primitive():
    # 2026-09-17 review fix: decline mode's rsvp_invite binding (Google-only —
    # AttributeErrors on a GraphCalendarClient, and Graph gives each
    # attendee's copy a different event id from the organiser's anyway) is
    # gone; rsvp_as_attendee (bin/_smoke_lib.py) resolves that per provider.
    assert booking_smoke.rsvp_as_attendee is smoke_lib.rsvp_as_attendee
    assert not hasattr(booking_smoke, "rsvp_invite")


def test_turnstile_secret_var_follows_the_wrangler_env():
    assert booking_smoke.turnstile_secret_var("dev") == "TURNSTILE_SECRET_DEV"


def test_parse_args_provider_and_wrangler_env_defaults(monkeypatch):
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    a = booking_smoke.parse_args([])
    assert (a.mode, a.provider, a.wrangler_env) == ("base", "google", "dev")
    monkeypatch.setenv("SMOKE_PROVIDER", "")          # shell artifact -> still google
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "")
    a = booking_smoke.parse_args([])
    assert (a.provider, a.wrangler_env) == ("google", "dev")
    # Microsoft runs against the same dev deployment as Google.
    monkeypatch.setenv("SMOKE_PROVIDER", "microsoft")
    a = booking_smoke.parse_args(["--mode", "decline"])
    assert (a.mode, a.provider, a.wrangler_env) == ("decline", "microsoft", "dev")
    a = booking_smoke.parse_args(["--provider", "google", "--wrangler-env", "dev"])
    assert (a.provider, a.wrangler_env) == ("google", "dev")
    with pytest.raises(SystemExit):
        booking_smoke.parse_args(["--provider", "outlook"])
    for env in ("prod", "staging"):
        with pytest.raises(SystemExit):
            booking_smoke.parse_args(["--wrangler-env", env])




def test_graph_sent_matches_filters_on_recipient_and_subject():
    """Graph's Sent Items read (GraphMailClient.list_sent_since) filters only
    on sentDateTime server-side; recipient + subject matching is the
    caller's, exactly as for poll-smoke's GraphReader. Recipient match is
    case-insensitive (Exchange returns addresses as the directory has them),
    subject is a substring match like the Gmail query's subject:"..."."""
    msgs = [
        {"subject": "Cancelled: your booking with Victor",
         "toRecipients": [{"emailAddress": {"address": "Bob@Example.com"}}]},
        {"subject": "Booking cancelled: Alice declined",
         "toRecipients": [{"emailAddress": {"address": "owner@example.com"}}]},
        {"subject": "unrelated", "toRecipients": []},
    ]
    assert booking_smoke.graph_sent_matches(msgs, "bob@example.com", "Cancelled: your")
    assert booking_smoke.graph_sent_matches(msgs, "owner@example.com", "Alice declined")
    assert not booking_smoke.graph_sent_matches(msgs, "owner@example.com", "Cancelled: your")
    assert not booking_smoke.graph_sent_matches(msgs, "nobody@example.com", "Cancelled")
    assert not booking_smoke.graph_sent_matches([], "bob@example.com", "Cancelled")


def test_cleanup_booking_row_manual_command_names_the_env(monkeypatch):
    monkeypatch.delenv("D1_DATABASE_ID", raising=False)
    did, msg = booking_smoke.cleanup_booking_row(Path("/repo"), "bk-1", "dev")
    assert did is False
    assert "--env dev" in msg and "d1 execute DB" in msg and "bk-1" in msg


def test_cleanup_booking_row_refuses_a_db_the_env_does_not_own(monkeypatch):
    for db_id in (smoke_lib.PROD_DB_ID, "not-a-known-db"):
        monkeypatch.setenv("D1_DATABASE_ID", db_id)
        with pytest.raises(SystemExit):
            booking_smoke.cleanup_booking_row(Path("/repo"), "bk-1", "dev")


def _fake_d1(seen: dict):
    class FakeD1:
        def __init__(self, repo_root, env_name="dev"):
            seen["env_name"] = env_name

        def execute(self, sql):
            seen["sql"] = sql
    return FakeD1


def test_cleanup_booking_row_hits_the_envs_binding(monkeypatch):
    monkeypatch.setenv("D1_DATABASE_ID", smoke_lib.DEV_DB_ID)
    seen: dict = {}
    monkeypatch.setattr(booking_smoke, "DevD1", _fake_d1(seen))
    did, msg = booking_smoke.cleanup_booking_row(Path("/repo"), "bk-1", "dev")
    assert did is True
    assert seen["env_name"] == "dev" and "bk-1" in seen["sql"]
    assert "(dev)" in msg




# =============================================================================
# Loading booking-smoke.py via importlib must execute only defs — main()
# stays __main__-guarded.
# =============================================================================


def test_loading_booking_smoke_module_has_no_side_effects():
    assert callable(booking_smoke.main)


# =============================================================================
# make_sent_reader / find_sent_messages — Gmail (Google) vs Graph (Microsoft)
# readers for the owner-Sent-folder reads (B8b, D10), mirroring poll-smoke's
# make_mail_reader/GmailReader/GraphReader split.
# =============================================================================


class _FakeGmailClientForReader:
    def __init__(self, results_by_query: dict):
        self._results = results_by_query
        self.queries: list[str] = []
        self.closed = False

    def list_messages(self, query):
        self.queries.append(query)
        return self._results.get(query, [])

    def close(self):
        self.closed = True


class _FakeGraphClientForReader:
    def __init__(self, messages: list):
        self._messages = messages
        self.calls: list[int] = []
        self.closed = False

    def list_sent_since(self, after_epoch):
        self.calls.append(after_epoch)
        return self._messages

    def close(self):
        self.closed = True


def test_make_sent_reader_dispatches_on_provider():
    assert isinstance(booking_smoke.make_sent_reader(object(), "google"), booking_smoke.GmailSentReader)
    assert isinstance(booking_smoke.make_sent_reader(object(), "microsoft"), booking_smoke.GraphSentReader)
    with pytest.raises(ValueError):
        booking_smoke.make_sent_reader(object(), "outlook")


# =============================================================================
# _event_location: B8 reads the live calendar event's location text back.
# normalize_graph_event emits "location": None (never ""), so a bare
# .get("location", "") default never fires and `BOOKER_PHONE in None` raised
# TypeError on Microsoft. _event_location must coalesce None to "".
# =============================================================================


def test_event_location_coalesces_none_to_empty_string():
    assert booking_smoke._event_location({"location": None}) == ""


def test_event_location_returns_missing_key_as_empty_string():
    assert booking_smoke._event_location({}) == ""


def test_event_location_returns_the_real_string_unchanged():
    assert booking_smoke._event_location({"location": "+61 4 9876 5432"}) == "+61 4 9876 5432"


# =============================================================================
# run_base_mode / run_decline_mode: preflight GET /v1/whoami must abort
# (SystemExit) BEFORE install_turnstile_secret is ever called — there is
# nothing to restore yet at that point, so a wrong-provider/wrong-account
# bearer must never touch the target env's live TURNSTILE_SECRET. Same fake
# SchedulerClient shape as bin/test_feed_smoke_guard.py's preflight tests.
# =============================================================================


class _FakeResponseForPreflight:
    def __init__(self, status_code: int, body: dict):
        self.status_code = status_code
        self._body = body
        self.text = str(body)

    def json(self):
        return self._body


class _FakeSchedulerForPreflight:
    """Answers only GET /v1/whoami; anything else is a test failure — the
    preflight must abort before the harness issues its first real call."""
    instances: list["_FakeSchedulerForPreflight"] = []

    def __init__(self, ident, whoami_body: dict):
        self.ident = ident
        self.whoami_body = whoami_body
        self.calls: list[tuple[str, str]] = []
        self.closed = False
        _FakeSchedulerForPreflight.instances.append(self)

    def request(self, method: str, path: str, **kw):
        self.calls.append((method, path))
        assert (method, path) == ("GET", "/v1/whoami"), f"unexpected call {method} {path}"
        return _FakeResponseForPreflight(200, self.whoami_body)

    def close(self):
        self.closed = True


def _base_mode_env(monkeypatch):
    monkeypatch.setenv("SCHEDULER_URL", "https://scheduler-dev.example.com")
    monkeypatch.setenv("A_BEARER", "A" * 43)
    monkeypatch.setenv("A_REFRESH", "a" * 43)
    monkeypatch.setenv("A_EXPECTED_EMAIL", "a@example.com")
    monkeypatch.setenv("TURNSTILE_SECRET_DEV", "ts-secret")
    monkeypatch.delenv("D1_DATABASE_ID", raising=False)


def test_run_base_mode_aborts_in_preflight_before_installing_turnstile(monkeypatch):
    _base_mode_env(monkeypatch)
    _FakeSchedulerForPreflight.instances.clear()
    monkeypatch.setattr(
        booking_smoke, "SchedulerClient",
        lambda ident: _FakeSchedulerForPreflight(ident, {"email": "a@example.com", "provider": "google"}),
    )

    def _never(*a, **k):
        raise AssertionError("install_turnstile_secret must not run after a failed preflight")
    monkeypatch.setattr(booking_smoke, "install_turnstile_secret", _never)

    with pytest.raises(SystemExit) as exc:
        booking_smoke.run_base_mode("microsoft", "dev")
    assert "google" in str(exc.value) and "microsoft" in str(exc.value)
    assert _FakeSchedulerForPreflight.instances[0].calls == [("GET", "/v1/whoami")]
    assert _FakeSchedulerForPreflight.instances[0].closed is True


def test_run_base_mode_aborts_in_preflight_on_wrong_account(monkeypatch):
    _base_mode_env(monkeypatch)
    _FakeSchedulerForPreflight.instances.clear()
    monkeypatch.setattr(
        booking_smoke, "SchedulerClient",
        lambda ident: _FakeSchedulerForPreflight(ident, {"email": "someone-else@example.com", "provider": "google"}),
    )
    monkeypatch.setattr(
        booking_smoke, "install_turnstile_secret",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("unreachable")),
    )
    with pytest.raises(SystemExit) as exc:
        booking_smoke.run_base_mode("google", "dev")
    assert "someone-else@example.com" in str(exc.value)


def test_run_base_mode_validates_d1_database_id_before_the_preflight_and_turnstile_swap(monkeypatch):
    """2026-09-17 review fix: assert_smoke_db used to run only INSIDE
    cleanup_booking_row, called from the `finally` block — a mismatched db id
    then SystemExited OUT of that finally, skipping the rest of cleanup (the
    booking page left enabled, the CLEANUP summary never printed). It must be
    validated up front instead, before anything else runs at all."""
    _base_mode_env(monkeypatch)
    wrong_db = "not-a-known-db"
    monkeypatch.setenv("D1_DATABASE_ID", wrong_db)  # wrong for wrangler_env="dev"

    def _never(*a, **k):
        raise AssertionError("nothing past the D1 guard should run")
    monkeypatch.setattr(booking_smoke, "SchedulerClient", _never)
    monkeypatch.setattr(booking_smoke, "install_turnstile_secret", _never)

    with pytest.raises(SystemExit):
        booking_smoke.run_base_mode("google", "dev")


def test_run_base_mode_with_no_d1_database_id_set_reaches_preflight(monkeypatch):
    # D1_DATABASE_ID is optional for base mode — its absence must not block
    # the run at the new up-front guard.
    _base_mode_env(monkeypatch)
    _FakeSchedulerForPreflight.instances.clear()
    monkeypatch.setattr(
        booking_smoke, "SchedulerClient",
        lambda ident: _FakeSchedulerForPreflight(ident, {"email": "a@example.com", "provider": "google"}),
    )
    monkeypatch.setattr(
        booking_smoke, "install_turnstile_secret",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("stop right after a successful preflight")),
    )
    with pytest.raises(AssertionError):
        booking_smoke.run_base_mode("google", "dev")
    # The preflight's GET happened (and succeeded) before anything else —
    # cleanup's own best-effort PUT attempt in `finally` may append further
    # calls after the fact, so only the first call is pinned here.
    assert _FakeSchedulerForPreflight.instances[0].calls[0] == ("GET", "/v1/whoami")


def test_run_decline_mode_preflights_both_a_and_c_before_installing_turnstile(monkeypatch):
    monkeypatch.setenv("SCHEDULER_URL", "https://scheduler-dev.example.com")
    monkeypatch.setenv("D1_DATABASE_ID", smoke_lib.DEV_DB_ID)
    monkeypatch.setenv("A_BEARER", "A" * 43)
    monkeypatch.setenv("A_REFRESH", "a" * 43)
    monkeypatch.setenv("A_EXPECTED_EMAIL", "a@example.com")
    monkeypatch.setenv("C_BEARER", "C" * 43)
    monkeypatch.setenv("C_REFRESH", "c" * 43)
    monkeypatch.setenv("C_EXPECTED_EMAIL", "c@example.com")
    monkeypatch.setenv("TURNSTILE_SECRET_DEV", "ts-secret")

    instances: list[_FakeSchedulerForPreflight] = []

    def _make(ident):
        # A passes; C's whoami reports a DIFFERENT email than C_EXPECTED_EMAIL.
        body = {"email": ident.expected_email, "provider": "google"}
        if ident.expected_email == "c@example.com":
            body = {"email": "someone-else@example.com", "provider": "google"}
        fake = _FakeSchedulerForPreflight(ident, body)
        instances.append(fake)
        return fake
    monkeypatch.setattr(booking_smoke, "SchedulerClient", _make)

    def _never(*a, **k):
        raise AssertionError("install_turnstile_secret must not run after a failed preflight")
    monkeypatch.setattr(booking_smoke, "install_turnstile_secret", _never)

    with pytest.raises(SystemExit) as exc:
        booking_smoke.run_decline_mode("google", "dev")
    assert "someone-else@example.com" in str(exc.value)
    # Both A and C were constructed and preflighted — A passed, C caught the
    # mismatch.
    assert len(instances) == 2
    # 2026-09-17 review fix: A's SchedulerClient (owner_sched) must not leak
    # when C's preflight fails after A's already succeeded — both fakes are
    # closed, not just the one preflight_whoami closed on its own failure
    # path (C's).
    owner_fake, c_fake = instances
    assert owner_fake.closed is True
    assert c_fake.closed is True


# -- cleanup summary: no empty "NOT cleaned" header ----------------------------

def test_print_cleanup_summary_omits_the_not_cleaned_header_when_nothing_was_left(capsys):
    booking_smoke.print_cleanup_summary(["secret restored", "row deleted"], [])
    out = capsys.readouterr().out
    assert "CLEANUP — cleaned:" in out
    assert "  - secret restored" in out and "  - row deleted" in out
    assert "NOT cleaned" not in out


def test_print_cleanup_summary_lists_leftovers_under_the_not_cleaned_header(capsys):
    booking_smoke.print_cleanup_summary(["secret restored"], ["event still on calendar"])
    out = capsys.readouterr().out
    assert "CLEANUP — NOT cleaned:" in out
    assert "  - event still on calendar" in out


def test_both_modes_print_cleanup_through_the_shared_summary():
    src = (BIN / "booking-smoke.py").read_text()
    assert src.count("print_cleanup_summary(cleaned, not_cleaned)") == 2
    # The literal header lives only inside the helper, never inline in a mode.
    assert src.count('print("CLEANUP — NOT cleaned:")') == 1


# =============================================================================
# Smoke-assertion audit (2026-11-07, T-BOOK): every step proves what it names.
# Pure predicates, pinned here against fixtures; the live calls only feed them.
# =============================================================================


# -- A2/A4: formatSlotTime port. Fixtures generated with Node's Intl (en-AU),
# the same ICU call booking/emails.ts makes.

@pytest.mark.parametrize("iso,tz,expected", [
    ("2026-08-19T02:00:00.000Z", "Australia/Sydney", "Wed 19 August, 12:00 PM (Australia/Sydney)"),
    ("2026-11-09T23:30:00.000Z", "Australia/Sydney", "Tue 10 November, 10:30 AM (Australia/Sydney)"),
    ("2026-11-10T00:05:00.000Z", "Europe/London", "Tue 10 November, 12:05 AM (Europe/London)"),
    ("2026-03-01T17:45:00.000Z", "America/New_York", "Sun 1 March, 12:45 PM (America/New_York)"),
])
def test_expected_slot_time_matches_the_workers_intl_rendering(iso, tz, expected):
    assert booking_smoke.expected_slot_time(iso, tz) == expected


def test_sanitised_note_strips_angle_brackets_like_sanitise_for_calendar():
    assert booking_smoke.sanitised_note("Smoke note <b>unchecked</b>") == "Smoke note bunchecked/b"


# -- A2: the owner's "New booking" notice.

WHEN = "Wed 19 August, 12:00 PM (Australia/Sydney)"
NOTE = "Smoke note <b>unchecked</b>"


def _owner_notice_bodies(**over):
    v = {
        "name": booking_smoke.BOOKER_NAME,
        "email": booking_smoke.BOOKER_EMAIL,
        "when": WHEN,
        "phone": booking_smoke.BOOKER_PHONE,
        "note": booking_smoke.sanitised_note(NOTE),
    }
    v.update(over)
    label = f"Note from {v['name']} (their own words, not checked by Optical):"
    text = (
        f"{v['name']} <{v['email']}> booked {v['when']} (30 minutes) through your booking page.\n"
        f"How: Phone call: {v['phone']}\n\n{label}\n{v['note']}\n\n"
        f"It's on your calendar, and {v['name']} has been sent the invitation."
    )
    html = (
        f"<p><strong>{v['name']}</strong> &lt;{v['email']}&gt; booked <strong>{v['when']}</strong> "
        f"(30 minutes) through your booking page.<br>How: Phone call: {v['phone']}</p>"
        f"<p>{label}</p><blockquote>{v['note'].replace('<', '&lt;').replace('>', '&gt;')}</blockquote>"
    )
    return [("text/plain", text), ("text/html", html)]


def _notice_missing(subject, bodies):
    return booking_smoke.owner_notice_problems(
        subject, bodies,
        booker_name=booking_smoke.BOOKER_NAME, booker_email=booking_smoke.BOOKER_EMAIL,
        duration_minutes=30, phone=booking_smoke.BOOKER_PHONE, raw_note=NOTE, when=WHEN,
        forbidden=(booking_smoke.LEGACY_OWNER_PHONE_SENTINEL,),
    )


def test_owner_notice_problems_accepts_the_rendered_notice():
    subject = f"New booking: {booking_smoke.BOOKER_NAME}, {WHEN}"
    assert _notice_missing(subject, _owner_notice_bodies()) == []


def test_owner_notice_problems_accepts_an_html_only_graph_body():
    subject = f"New booking: {booking_smoke.BOOKER_NAME}, {WHEN}"
    assert _notice_missing(subject, _owner_notice_bodies()[1:]) == []


def test_owner_notice_problems_flags_a_wrong_subject_time_and_missing_lines():
    subject = f"New booking: {booking_smoke.BOOKER_NAME}, Wed 19 August, 1:00 PM (Australia/Sydney)"
    problems = _notice_missing(subject, [("text/plain", "nothing useful")])
    joined = "\n".join(problems)
    assert "subject" in joined
    for needle in (booking_smoke.BOOKER_EMAIL, "(30 minutes)", f"How: Phone call: {booking_smoke.BOOKER_PHONE}",
                   "(their own words, not checked by Optical):", "Smoke note bunchecked/b", WHEN):
        assert needle in joined, needle


def test_owner_notice_problems_flags_an_unsanitised_note():
    bodies = _owner_notice_bodies(note=NOTE)
    problems = _notice_missing(f"New booking: {booking_smoke.BOOKER_NAME}, {WHEN}", bodies)
    assert any("<b>" in p for p in problems), problems


def test_owner_notice_problems_flags_the_legacy_owner_phone():
    bodies = _owner_notice_bodies(phone=booking_smoke.LEGACY_OWNER_PHONE_SENTINEL)
    problems = _notice_missing(f"New booking: {booking_smoke.BOOKER_NAME}, {WHEN}", bodies)
    assert any(booking_smoke.LEGACY_OWNER_PHONE_SENTINEL in p for p in problems), problems


def test_mail_problems_matches_hrefs_in_raw_html_and_text_in_stripped_html():
    url = "https://scheduler-dev.example/book/smoke-book-decline"
    bodies = [("text/html", f'<p>Your booking for <strong>{WHEN}</strong> was cancelled.</p>'
                            f'<a href="{url}">Book again</a>')]
    assert booking_smoke.mail_problems(
        f"Cancelled: your {WHEN} booking", bodies,
        expected_subject=f"Cancelled: your {WHEN} booking", must_contain=(url, f"booking for {WHEN} was"),
    ) == []
    problems = booking_smoke.mail_problems(
        "Cancelled: your booking", bodies,
        expected_subject=f"Cancelled: your {WHEN} booking", must_contain=(url + "x",),
    )
    assert len(problems) == 2


# -- A3: the created calendar event, on both providers' shapes.

DEPLOYMENT = "https://scheduler-dev.example.com"


def _google_event(**over):
    e = {
        "id": "evt1",
        "status": "confirmed",
        "summary": "Meeting with Booking Smoke Tester",
        "description": "Booked via Optical by Booking Smoke Tester <smoke-booker@example.com>.",
        "attendees": [{"email": "smoke-booker@example.com", "responseStatus": "needsAction"}],
        "extendedProperties": {"private": {"optical_booking": "bk1", "optical_deployment": DEPLOYMENT}},
        "location": "Phone: +61 4 9876 5432",
    }
    e.update(over)
    return e


def _graph_event(**over):
    raw = {
        "id": "AAMk1", "subject": "Meeting with Booking Smoke Tester", "isCancelled": False,
        "isOnlineMeeting": False,
        "body": {"contentType": "html", "content": "<html><body>Booked via Optical by Booking Smoke Tester "
                                                    "&lt;smoke-booker@example.com&gt;.</body></html>"},
        "attendees": [{"emailAddress": {"address": "Smoke-Booker@example.com"}, "status": {"response": "none"}}],
        "singleValueExtendedProperties": [
            {"id": smoke_lib.graph_prop_id("optical_booking"), "value": "bk1"},
            {"id": smoke_lib.graph_prop_id("optical_deployment"), "value": DEPLOYMENT},
        ],
        "start": {"dateTime": "2026-11-10T00:00:00.0000000", "timeZone": "UTC"},
        "end": {"dateTime": "2026-11-10T00:30:00.0000000", "timeZone": "UTC"},
    }
    raw.update(over)
    return smoke_lib.normalize_graph_event(raw)


def _check(event):
    return booking_smoke.check_booking_event(
        event, booking_id="bk1", deployment=DEPLOYMENT, booker_email="smoke-booker@example.com",
        expected_summary="Meeting with Booking Smoke Tester",
    )


def test_check_booking_event_accepts_google_and_graph_shapes():
    assert _check(_google_event()) == []
    assert _check(_graph_event()) == []


@pytest.mark.parametrize("over,needle", [
    ({"extendedProperties": {"private": {"optical_deployment": DEPLOYMENT}}}, "optical_booking"),
    ({"extendedProperties": {"private": {"optical_booking": "bk1"}}}, "optical_deployment"),
    ({"extendedProperties": {"private": {"optical_booking": "bk1", "optical_deployment": "https://other"}}},
     "optical_deployment"),
    ({"attendees": [{"email": "smoke-booker@example.com", "responseStatus": "accepted"}]}, "needsAction"),
    ({"attendees": []}, "needsAction"),
    ({"summary": "Meeting with {booker_name}"}, "summary"),
    ({"description": "Booked via Optical."}, "description"),
    ({"conferenceData": {"conferenceId": "abc"}}, "conference"),
    ({"status": "cancelled"}, "status"),
])
def test_check_booking_event_flags_each_google_defect(over, needle):
    problems = _check(_google_event(**over))
    assert any(needle in p for p in problems), problems


def test_check_booking_event_flags_a_graph_online_meeting():
    problems = _check(_graph_event(isOnlineMeeting=True))
    assert any("conference" in p for p in problems), problems


# -- A7: B10 page geometry.

def _page(start, days, slots, page, has_more, tz="Australia/Sydney", dur=30):
    from datetime import datetime, timedelta
    s = datetime.fromisoformat(start.replace("Z", "+00:00"))
    e = s + timedelta(days=days)
    iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.") + f"{d.microsecond // 1000:03d}Z"
    return {"page": page, "has_more": has_more, "timezone": tz, "duration_minutes": dur,
            "window": {"start": iso(s), "end": iso(e)}, "slots": slots}


def _geometry(page0, page1, requested_at=1794182400.0):
    return booking_smoke.check_page_geometry(
        page0, page1, 7, 5.0, requested_at=requested_at, tz="Australia/Sydney", duration_minutes=30,
    )


# 1794182400 == 2026-11-09T00:00:00Z
P0 = "2026-11-09T00:00:01.250Z"
P1 = "2026-11-16T00:00:02.000Z"


def test_check_page_geometry_accepts_two_consecutive_pages():
    page0 = _page(P0, 7, ["2026-11-09T23:00:00.000Z", "2026-11-15T23:30:00.000Z"], 0, True)
    page1 = _page(P1, 7, ["2026-11-16T22:00:00.000Z"], 1, False)
    assert _geometry(page0, page1) == []


@pytest.mark.parametrize("mutate,needle", [
    (lambda p0, p1: p0["slots"].append("2026-11-16T00:00:00.000Z"), "outside"),
    (lambda p0, p1: p1["slots"].append("2026-11-22T23:45:00.000Z"), "outside"),
    (lambda p0, p1: p0["window"].update(end="2026-11-16T00:00:00.000Z"), "long"),
    (lambda p0, p1: p1["window"].update(start="2026-11-16T00:00:30.000Z", end="2026-11-23T00:00:30.000Z"), "page 0's end"),
    (lambda p0, p1: p1.update(timezone="UTC"), "timezone"),
    (lambda p0, p1: p0.update(duration_minutes=60), "duration"),
])
def test_check_page_geometry_flags_each_defect(mutate, needle):
    page0 = _page(P0, 7, ["2026-11-09T23:00:00.000Z"], 0, True)
    page1 = _page(P1, 7, ["2026-11-16T22:00:00.000Z"], 1, False)
    mutate(page0, page1)
    problems = _geometry(page0, page1)
    assert any(needle in p for p in problems), problems


def test_check_page_geometry_flags_a_page0_start_far_from_the_request():
    page0 = _page(P0, 7, [], 0, True)
    page1 = _page(P1, 7, [], 1, False)
    problems = _geometry(page0, page1, requested_at=1794182400.0 - 60)
    assert any("request" in p for p in problems), problems


# -- A8: a start past the 14-day reach, on the :00 grid.

def test_past_reach_start_is_fifteen_days_out_on_the_hour():
    from datetime import datetime, timezone
    now = datetime(2026, 11, 9, 3, 17, 42, tzinfo=timezone.utc)
    assert booking_smoke.past_reach_start(now) == "2026-11-24T04:00:00.000Z"


def test_past_reach_refusal_requires_no_slots_key():
    assert booking_smoke.past_reach_problems(409, {"error": "slot_unavailable"}) == []
    assert booking_smoke.past_reach_problems(409, {"error": "slot_unavailable", "slots": []})
    assert booking_smoke.past_reach_problems(201, {"booking_id": "x"})


# -- A12: B7's 409 body.

def test_double_claim_problems():
    first = "2026-11-09T23:00:00.000Z"
    ok = {"error": "slot_unavailable", "slots": ["2026-11-09T23:30:00.000Z"], "page": 0}
    assert booking_smoke.double_claim_problems(409, ok, first) == []
    assert booking_smoke.double_claim_problems(409, {**ok, "slots": [first]}, first)
    assert booking_smoke.double_claim_problems(409, {**ok, "page": 1}, first)
    assert booking_smoke.double_claim_problems(201, ok, first)


def test_live_rows_holding_sql_matches_the_stored_canonical_start():
    # bookings.start_utc is written without milliseconds (db/bookings.ts
    # canonicalIso); the slots list serves them, so B7's count must drop them.
    sql = booking_smoke.live_rows_holding_sql("smoke-book", "2026-11-09T00:00:00.000Z")
    assert "start_utc = '2026-11-09T00:00:00Z'" in sql
    assert ".000Z" not in sql
    assert "slug = 'smoke-book'" in sql
    assert "status IN ('reserving', 'confirmed')" in sql


# -- A11: the Turnstile site key the page embeds.

def test_sitekey_re_matches_a_real_site_key_shape_only():
    page = '<div class="cf-turnstile" data-sitekey="0x00000000000000000_-AA">'
    m = booking_smoke.SITEKEY_RE.search(page)
    assert m and m.group(1) == "0x00000000000000000_-AA"
    assert not booking_smoke.SITEKEY_RE.search('data-sitekey=""')
    assert not booking_smoke.SITEKEY_RE.search('data-sitekey="undefined"')


# -- A12/cleanup: residue on the owner's calendar.

def test_booking_residue_finds_events_by_id_or_optical_booking():
    events = [
        {"id": "e1", "extendedProperties": {"private": {"optical_booking": "bk1"}}},
        {"id": "e2", "extendedProperties": {"private": {"optical_booking": "other"}}},
        {"id": "e3"},
        {"id": "e4", "status": "cancelled", "extendedProperties": {"private": {"optical_booking": "bk2"}}},
    ]
    assert booking_smoke.booking_residue(events, {"bk1", "bk2"}, {"e3"}) == ["e1", "e3"]
    assert booking_smoke.booking_residue(events, set(), set()) == []


# -- A12/D9: the attendee's copy is gone or cancelled.

def test_attendee_live_copies_matches_by_id_or_ical_uid():
    events = [
        {"id": "g1", "status": "confirmed", "iCalUID": "uid-1"},
        {"id": "x", "status": "confirmed", "_graph": {"iCalUId": "uid-1"}},
        {"id": "y", "status": "cancelled", "_graph": {"iCalUId": "uid-1"}},
        {"id": "z", "status": "confirmed", "iCalUID": "uid-2"},
    ]
    live = booking_smoke.attendee_live_copies(events, "g1", "uid-1")
    assert [e["id"] for e in live] == ["g1", "x"]
    assert booking_smoke.attendee_live_copies(events, "nope", "uid-9") == []


# -- A6: the abort path starts just past a */5 tick.

@pytest.mark.parametrize("now,wait", [
    (1800.0 + 5, 0.0),
    (1800.0 + 20, 0.0),
    (1800.0 + 12.5, 0.0),
    (1800.0 + 21, 284.0),
    (1800.0 + 0, 5.0),
    (1800.0 + 299, 6.0),
])
def test_seconds_until_safe_abort_window(now, wait):
    assert booking_smoke.seconds_until_safe_abort_window(now) == wait


# -- A5: the forced sweep's own summary line.

FULL_SWEEP_LOG = (
    "[wrangler:info] Ready on http://localhost:8787\n"
    'booking_decline_sweep {"checked":1,"cancelled":1,"cleared":0,"closedQuietly":0,"aborted":0,'
    '"failed":0,"skippedOwners":0,"skippedRows":0,"deferred":0}\n'
)
PREVIEW_SWEEP_LOG = (
    "[wrangler:info] Ready on http://localhost:8787\n"
    "booking_decline_sweep Object {\n"
    "  checked: 1,\n"
    "  cancelled: 1,\n"
    "  cleared: 0,\n"
    "  closedQuietly: 0,\n"
    "  aborted: 0,\n"
    "  ...\n"
    "}\n"
)


def test_parse_sweep_preview_prefix_reads_the_last_block_up_to_the_overflow():
    log = PREVIEW_SWEEP_LOG.replace("checked: 1", "checked: 7") + PREVIEW_SWEEP_LOG
    assert booking_smoke.parse_sweep_preview_prefix(log) == {
        "checked": 1, "cancelled": 1, "cleared": 0, "closedQuietly": 0, "aborted": 0,
    }
    assert booking_smoke.parse_sweep_preview_prefix("nothing here") is None


REMOTE_SWEEP_LOG = (
    "[wrangler:info] GET /__scheduled 200 OK (25ms)\n"
    "booking_decline_sweep {\n  checked: 1,\n  cancelled: 1,\n  cleared: 0,\n"
    "  closedQuietly: 0,\n  aborted: 0,\n  failed: 0,\n  skippedOwners: 0,\n"
    "  skippedRows: 0,\n  deferred: 0\n}\n"
)


def test_check_sweep_log_reads_the_remote_brace_block():
    # wrangler dev --remote prints `name {` with no `Object` (live dev D7, 2026-11-23).
    problems, note, summary = booking_smoke.check_sweep_log(REMOTE_SWEEP_LOG)
    assert problems == [] and note is None and summary["cancelled"] == 1


def test_parse_sweep_preview_prefix_reads_a_bare_brace_block():
    log = REMOTE_SWEEP_LOG.replace("  deferred: 0\n", "  ...\n")
    assert booking_smoke.parse_sweep_preview_prefix(log)["checked"] == 1


def test_check_sweep_log_full_summary():
    problems, note, summary = booking_smoke.check_sweep_log(FULL_SWEEP_LOG)
    assert problems == [] and note is None and summary["cancelled"] == 1
    bad = FULL_SWEEP_LOG.replace('"failed":0', '"failed":1').replace('"skippedOwners":0', '"skippedOwners":1')
    problems, _, _ = booking_smoke.check_sweep_log(bad)
    assert any("failed" in p for p in problems) and any("skippedOwners" in p for p in problems)


def test_check_sweep_log_truncated_preview_falls_back_and_names_the_unseen_keys():
    problems, note, summary = booking_smoke.check_sweep_log(PREVIEW_SWEEP_LOG)
    assert problems == []
    assert note and "failed" in note and "skippedOwners" in note
    assert summary["checked"] == 1
    problems, _, _ = booking_smoke.check_sweep_log(PREVIEW_SWEEP_LOG.replace("aborted: 0", "aborted: 1"))
    assert any("aborted" in p for p in problems)
    problems, _, _ = booking_smoke.check_sweep_log(PREVIEW_SWEEP_LOG.replace("cancelled: 1", "cancelled: 0"))
    assert any("cancelled" in p for p in problems)


def test_check_sweep_log_fails_on_a_booking_failed_line_or_no_block():
    log = PREVIEW_SWEEP_LOG + "booking-decline-sweep: booking failed Object {\n  bookingId: 'bk1'\n}\n"
    problems, _, _ = booking_smoke.check_sweep_log(log)
    assert any("booking failed" in p for p in problems)
    problems, _, summary = booking_smoke.check_sweep_log("[wrangler:info] Ready\n")
    assert problems and summary is None


# -- R4: main exits 1 when cleanup left residue.

def test_main_returns_one_when_cleanup_left_residue(monkeypatch):
    monkeypatch.setattr(booking_smoke, "run_base_mode", lambda provider, env: ["event e1 NOT deleted"])
    assert booking_smoke.main(["--mode", "base"]) == 1
    monkeypatch.setattr(booking_smoke, "run_base_mode", lambda provider, env: [])
    assert booking_smoke.main(["--mode", "base"]) == 0
    monkeypatch.setattr(booking_smoke, "run_decline_mode", lambda provider, env: ["row bk1 left"])
    assert booking_smoke.main(["--mode", "decline"]) == 1


def test_module_exits_with_mains_return_code():
    src = (BIN / "booking-smoke.py").read_text()
    assert "sys.exit(main())" in src


# -- A2/A4: the Sent readers return subject + decoded bodies, not just a bool.

def _b64(s: str) -> str:
    import base64
    return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")


class _FakeGmailFull(_FakeGmailClientForReader):
    def __init__(self, results_by_query, full_by_id):
        super().__init__(results_by_query)
        self._full = full_by_id

    def get_message(self, message_id, format="full"):
        return self._full[message_id]


def test_gmail_sent_reader_find_sent_messages_decodes_subject_and_bodies():
    query = booking_smoke.gmail_sent_query("a@example.com", "New booking: X", 1700000000)
    full = {"payload": {
        "headers": [{"name": "Subject", "value": "New booking: X, Wed"}],
        "mimeType": "multipart/alternative",
        "parts": [{"mimeType": "text/plain", "body": {"data": _b64("plain body")}},
                  {"mimeType": "text/html", "body": {"data": _b64("<p>html body</p>")}}],
    }}
    reader = booking_smoke.GmailSentReader(_FakeGmailFull({query: [{"id": "m1"}]}, {"m1": full}))
    msgs = reader.find_sent_messages("a@example.com", "New booking: X", 1700000000)
    assert msgs == [booking_smoke.SentMessage(
        subject="New booking: X, Wed",
        bodies=[("text/plain", "plain body"), ("text/html", "<p>html body</p>")],
    )]


def test_graph_sent_reader_find_sent_messages_filters_and_keeps_the_html_body():
    messages = [
        {"subject": "New booking: X, Wed", "toRecipients": [{"emailAddress": {"address": "A@example.com"}}],
         "body": {"contentType": "html", "content": "<p>hi</p>"}},
        {"subject": "Other", "toRecipients": [{"emailAddress": {"address": "a@example.com"}}],
         "body": {"contentType": "text", "content": "no"}},
    ]
    reader = booking_smoke.GraphSentReader(_FakeGraphClientForReader(messages))
    msgs = reader.find_sent_messages("a@example.com", "New booking: X", 1700000000)
    assert msgs == [booking_smoke.SentMessage(subject="New booking: X, Wed", bodies=[("text/html", "<p>hi</p>")])]


def test_wait_for_sent_messages_polls_until_one_lands(monkeypatch):
    slept: list[float] = []
    monkeypatch.setattr(booking_smoke.time, "sleep", slept.append)
    found = booking_smoke.SentMessage(subject="s", bodies=[])
    results = iter([[], [found]])

    class R:
        def find_sent_messages(self, *a):
            return next(results)

    assert booking_smoke.wait_for_sent_messages(R(), "a@x", "s", 0, "label", timeout=60, interval=2) == [found]
    assert slept == [2]


# -- Cleanup steps (A1/A12): each returns (ok, message); fakes stand in for
# the calendar, D1, the scheduler and the public client.

class _FakeCal:
    def __init__(self, events):
        self.events = list(events)
        self.deleted: list[str] = []
        self.listed = 0

    def list_events(self, time_min, time_max):
        self.listed += 1
        return [e for e in self.events if e["id"] not in self.deleted]

    def delete_event(self, event_id, send_updates=None):
        self.deleted.append(event_id)


def test_origin_of_drops_path_and_trailing_slash():
    assert booking_smoke.origin_of("https://scheduler-dev.example.com/") == "https://scheduler-dev.example.com"
    assert booking_smoke.origin_of("https://h.example:8443/x/y") == "https://h.example:8443"


def test_unoffered_probe_body_is_a_meet_claim_with_the_dummy_token():
    body = booking_smoke.unoffered_probe_body("N", "e@x")
    assert body["location_kind"] == "meet" and body["turnstile_token"] == booking_smoke.DUMMY_TURNSTILE_TOKEN
    assert body["name"] == "N" and body["email"] == "e@x"


def test_delete_booking_events_deletes_known_and_stamped_events():
    cal = _FakeCal([
        {"id": "e1"},
        {"id": "e2", "extendedProperties": {"private": {"optical_booking": "bk2"}}},
        {"id": "e3", "extendedProperties": {"private": {"optical_booking": "someone-else"}}},
    ])
    ok, msg = booking_smoke.delete_booking_events(cal, ["bk1", "bk2"], {"e1"}, "a", "b", "booking")
    assert ok and sorted(cal.deleted) == ["e1", "e2"] and "e1" in msg and "e2" in msg


def test_delete_booking_events_with_nothing_created_reads_nothing():
    cal = _FakeCal([{"id": "e1"}])
    ok, msg = booking_smoke.delete_booking_events(cal, [], set(), "a", "b", "booking")
    assert ok and cal.listed == 0 and "nothing" in msg


def test_delete_booking_events_reports_a_failed_delete():
    class Boom(_FakeCal):
        def delete_event(self, event_id, send_updates=None):
            raise RuntimeError("410 gone wrong")
    ok, msg = booking_smoke.delete_booking_events(Boom([{"id": "e1"}]), ["bk1"], {"e1"}, "a", "b", "booking")
    assert not ok and "410 gone wrong" in msg


def test_delete_booking_rows_runs_each_row_and_combines(monkeypatch):
    seen = []

    def fake(repo_root, bid, env):
        seen.append(bid)
        return (bid != "bk2"), f"row {bid}"
    monkeypatch.setattr(booking_smoke, "cleanup_booking_row", fake)
    ok, msg = booking_smoke.delete_booking_rows(Path("/r"), ["bk1", "bk2"], "dev")
    assert seen == ["bk1", "bk2"] and not ok and "row bk1" in msg and "row bk2" in msg
    ok, msg = booking_smoke.delete_booking_rows(Path("/r"), [], "dev")
    assert ok and "nothing" in msg


class _Resp:
    def __init__(self, status, body=None):
        self.status_code = status
        self._body = body or {}
        self.text = str(body)

    def json(self):
        return self._body


def test_disable_booking_page():
    class S:
        def __init__(self, status):
            self.status = status
            self.calls = []

        def request(self, method, path, **kw):
            self.calls.append((method, path, kw.get("json")))
            return _Resp(self.status)
    s = S(200)
    assert booking_smoke.disable_booking_page(s)[0] is True
    assert s.calls == [("PUT", "/v1/booking-page", {"enabled": False})]
    assert booking_smoke.disable_booking_page(S(500))[0] is False


def test_page_gone_requires_a_404_once_disabled():
    class P:
        def __init__(self, status):
            self.status = status
            self.urls = []

        def get(self, url, **kw):
            self.urls.append(url)
            return _Resp(self.status)
    p = P(404)
    assert booking_smoke.page_gone(p, "https://h", "smoke-book", True)[0] is True
    assert p.urls == ["https://h/book/smoke-book"]
    assert booking_smoke.page_gone(P(200), "https://h", "smoke-book", True)[0] is False
    never = P(200)
    ok, msg = booking_smoke.page_gone(never, "https://h", "smoke-book", False)
    assert ok and never.urls == []


def test_verify_no_residue_relists_calendar_and_d1():
    class D1:
        def __init__(self, n):
            self.n = n
            self.sql = []

        def query(self, sql):
            self.sql.append(sql)
            return [{"n": self.n}]
    cal = _FakeCal([{"id": "e9", "extendedProperties": {"private": {"optical_booking": "bk1"}}}])
    ok, msg = booking_smoke.verify_no_residue(cal, D1(0), ["bk1"], set(), "a", "b")
    assert not ok and "e9" in msg
    cal.deleted.append("e9")
    d1 = D1(0)
    ok, msg = booking_smoke.verify_no_residue(cal, d1, ["bk1", "bk2"], {"e1"}, "a", "b")
    assert ok and "'bk1'" in d1.sql[0] and "'bk2'" in d1.sql[0]
    ok, msg = booking_smoke.verify_no_residue(cal, D1(1), ["bk1"], set(), "a", "b")
    assert not ok and "1" in msg
    ok, msg = booking_smoke.verify_no_residue(cal, None, ["bk1"], set(), "a", "b")
    assert ok and "D1 not configured" in msg
    nothing = _FakeCal([])
    assert booking_smoke.verify_no_residue(nothing, None, [], set(), "a", "b")[0] is True
    assert nothing.listed == 0


# -- A5: the real */5 cron can sweep the row before the forced run does. That
# outcome is a loud SKIP (no evidence from the forced run), never a PASS, and
# anything else wrong is a FAIL.

def test_classify_forced_sweep():
    c = booking_smoke.classify_forced_sweep
    assert c([], {"checked": 1, "cancelled": 1}, "cancelled") == "pass"
    assert c(["checked=0, expected >= 1", "cancelled=0, expected >= 1"], {"checked": 0, "cancelled": 0},
             "cancelled") == "skip"
    assert c(["checked=0, expected >= 1"], {"checked": 0}, "confirmed") == "fail"
    assert c(["aborted=1, expected 0"], {"checked": 1, "aborted": 1}, "cancelled") == "fail"
    assert c(["no booking_decline_sweep summary line in the forced run's log"], None, "cancelled") == "fail"


# -- Review nit 1: optical_deployment and the rebook link are the OAUTH_ISSUER
# origin, i.e. the custom domain; a workers.dev target would fail B8/D10a
# falsely, so it is refused up front.

def test_refuse_workers_dev_target():
    with pytest.raises(SystemExit) as exc:
        booking_smoke.refuse_workers_dev_target("https://weekly-scheduling-assistant-dev.acct.workers.dev")
    assert "OAUTH_ISSUER" in str(exc.value) and "custom domain" in str(exc.value)
    booking_smoke.refuse_workers_dev_target("https://scheduler-dev.example.com")  # no raise


@pytest.mark.parametrize("mode", ["run_base_mode", "run_decline_mode"])
def test_both_modes_refuse_a_workers_dev_target_before_turnstile(monkeypatch, mode):
    monkeypatch.setenv("SCHEDULER_URL", "https://weekly-scheduling-assistant-dev.acct.workers.dev")
    monkeypatch.setattr(booking_smoke, "install_turnstile_secret",
                        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not swap")))
    with pytest.raises(SystemExit) as exc:
        getattr(booking_smoke, mode)("google", "dev")
    assert "OAUTH_ISSUER" in str(exc.value)


# -- Review nit 2: a cut-off `aborted` is named in the NOTE, not silently unchecked.

def test_check_sweep_log_names_every_cut_off_zero_key():
    log = ("booking_decline_sweep Object {\n  checked: 1,\n  cancelled: 1,\n  cleared: 0,\n"
           "  closedQuietly: 0,\n  ...\n}\n")
    problems, note, _ = booking_smoke.check_sweep_log(log)
    assert problems == []
    assert "aborted" in note and "failed" in note and "skippedOwners" in note


# =============================================================================
# SMOKE_TARGET=local (card T7, internal design notes):
# the run's env is "local", its D1 is the launcher's LOCAL_DB_ID, there is
# no real Turnstile secret to read, and no real */5 cron to dodge.
# =============================================================================


def _local(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)


def test_parse_args_under_the_local_target_defaults_to_the_local_env(monkeypatch):
    _local(monkeypatch)
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    a = booking_smoke.parse_args(["--mode", "decline"])
    assert (a.mode, a.wrangler_env) == ("decline", "local")
    # A deployed env named under the local target is refused, never run.
    for env in ("dev", "ms"):
        with pytest.raises(SystemExit):
            booking_smoke.parse_args(["--wrangler-env", env])


def test_parse_args_never_offers_the_local_env_on_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    with pytest.raises(SystemExit):
        booking_smoke.parse_args(["--wrangler-env", "local"])


def test_assert_smoke_db_pins_the_local_db_to_the_local_target(monkeypatch):
    _local(monkeypatch)
    booking_smoke.assert_smoke_db(smoke_lib.LOCAL_DB_ID, "local")  # no raise
    for db_id, env in (
        (smoke_lib.DEV_DB_ID, "local"), (smoke_lib.PROD_DB_ID, "local"),
        (smoke_lib.LOCAL_DB_ID, "dev"),
    ):
        with pytest.raises(SystemExit):
            booking_smoke.assert_smoke_db(db_id, env)


def test_assert_smoke_db_refuses_the_local_db_on_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit):
        booking_smoke.assert_smoke_db(smoke_lib.LOCAL_DB_ID, "local")


def test_real_turnstile_secret_is_not_read_under_the_local_target(monkeypatch):
    _local(monkeypatch)
    monkeypatch.delenv("TURNSTILE_SECRET_LOCAL", raising=False)
    assert booking_smoke.real_turnstile_secret("local") is None


def test_real_turnstile_secret_is_required_on_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    monkeypatch.setenv("TURNSTILE_SECRET_DEV", "real")
    assert booking_smoke.real_turnstile_secret("dev") == "real"
    monkeypatch.delenv("TURNSTILE_SECRET_DEV")
    with pytest.raises(SystemExit):
        booking_smoke.real_turnstile_secret("dev")


def test_abort_path_has_no_real_cron_to_dodge_locally_so_it_forces_one(monkeypatch):
    """A2: live, the abort path waits to decline just past a real */5 tick.
    Locally no cron fires on its own: no wait, and A2 forces the sweep
    itself (inside the grace, so A3 proves the sweep honours it)."""
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    assert booking_smoke.abort_window_wait(0.0) == booking_smoke.seconds_until_safe_abort_window(0.0)
    assert booking_smoke.abort_window_wait(0.0) > 0
    assert booking_smoke.a2_forces_the_sweep() is False
    _local(monkeypatch)
    assert booking_smoke.abort_window_wait(0.0) == 0.0
    assert booking_smoke.a2_forces_the_sweep() is True


def test_d7_waits_out_the_grace_live_and_jumps_the_clock_locally(monkeypatch):
    """D7: the sweep applies the grace itself, so the stamp has to age first.
    Live that is a real sleep. Locally the stack runs on the K1 virtual
    clock, so D7 jumps it (worker, fake and this process) instead of
    spending ~66 s of wall time."""
    sleeps: list[float] = []
    jumps: list[tuple[str, int]] = []

    def fake_jump(origin, *, advance_ms):
        jumps.append((origin, advance_ms))
        return {"offset_ms": advance_ms}

    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    how = booking_smoke.wait_out_grace(65.2, "https://dev.example.test", sleep=sleeps.append, jump=fake_jump)
    assert sleeps == [65.2] and jumps == [] and "waiting" in how

    sleeps.clear()
    _local(monkeypatch)
    how = booking_smoke.wait_out_grace(65.2, "http://127.0.0.1:23100", sleep=sleeps.append, jump=fake_jump)
    assert sleeps == [] and jumps == [("http://127.0.0.1:23100", 65_200)] and "jumped" in how

    jumps.clear()
    assert booking_smoke.wait_out_grace(0.0, "http://127.0.0.1:23100", sleep=sleeps.append, jump=fake_jump) is None
    assert sleeps == [] and jumps == []


def test_d7_goes_through_wait_out_grace():
    """The decline mode's D7 waits only through wait_out_grace (no bare
    time.sleep(due_wait) left behind)."""
    src = (BIN / "booking-smoke.py").read_text()
    assert "time.sleep(due_wait)" not in src
    assert "wait_out_grace(due_wait, url)" in src


def test_microsoft_reaccept_is_a_recorded_skip_on_the_local_target_only(monkeypatch):
    """A3/A4 re-accept the attendee's declined copy: Google semantics.
    Exchange removes a declined copy (the fake models it), so locally on
    Microsoft A3/A4 are a SKIP with the reason; a live ms run still tries
    them and surfaces the real answer."""
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    assert booking_smoke.reaccept_skip_reason("microsoft") is None
    assert booking_smoke.reaccept_skip_reason("google") is None
    _local(monkeypatch)
    assert booking_smoke.reaccept_skip_reason("google") is None
    reason = booking_smoke.reaccept_skip_reason("microsoft")
    assert reason and "Exchange decline removes the attendee copy" in reason
    assert "Google semantics" in reason


def test_in_grace_sweep_problems_accepts_a_sweep_that_left_the_row_alone():
    """A2's forced sweep (local) ran inside the grace: it must cancel nothing,
    and the abort-path row must still be confirmed and stamped."""
    row = {"status": "confirmed", "cancel_pending_at": "2026-11-10T00:00:00Z"}
    assert booking_smoke.in_grace_sweep_problems({"checked": 1, "cancelled": 0}, row) == []


def test_in_grace_sweep_problems_flags_a_cancel_a_missing_summary_and_a_changed_row():
    row = {"status": "confirmed", "cancel_pending_at": "2026-11-10T00:00:00Z"}
    assert booking_smoke.in_grace_sweep_problems({"cancelled": 1}, row)
    assert booking_smoke.in_grace_sweep_problems(None, row)
    assert booking_smoke.in_grace_sweep_problems({"cancelled": 0}, {**row, "status": "cancelled"})
    assert booking_smoke.in_grace_sweep_problems({"cancelled": 0}, {**row, "cancel_pending_at": None})
    assert booking_smoke.in_grace_sweep_problems({"cancelled": 0}, None)


if __name__ == "__main__":
    sys.exit(__import__("pytest").main([__file__, "-v"]))
