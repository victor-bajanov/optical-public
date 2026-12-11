#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for the per-user public booking page (either provider).

Exercises the full public flow end to end against a deployed environment
(internal design notes):

B1  PUT /v1/booking-page — configure slug `smoke-book`, one 30-min duration,
    zero notice, a single phone location mode (never Meet, so no conference
    is created); read the owner's tz (GET /v1/timezone).
B2  GET /book/smoke-book — the public page loads, pulls in the static client
    module, embeds a Turnstile site key of the 0x… shape, and serves its
    CSP + X-Frame-Options through the edge.
B3  GET /book/smoke-book/slots — a non-empty set of bookable starts.
B4  POST /book/smoke-book with location_kind "meet" (not offered by this
    page) — rejected 400 location_unavailable.
B5  POST /book/smoke-book with location_kind "phone" and no
    location_detail — rejected 400 invalid_body.
B6  POST /book/smoke-book — an anonymous booker claims the first slot with
    location_kind "phone", their own number and a note carrying markup.
B7  POST the same slot again — rejected 409 slot_unavailable (no double-book),
    the refusal's page-0 list no longer offers it, and (with D1) exactly one
    live bookings row holds it.
B8  GET /v1/bookings — the claim is listed confirmed with a real calendar
    event carrying the booker's location choice; the calendar event itself is
    fetched directly and checked to hold the booker's number, never an
    owner-supplied one (the property the whole feature exists for — the old
    code mailed the owner's own configured number to every booker), and to
    be what route.ts builds: optical_booking = the booking id,
    optical_deployment = the target's origin, the booker invited
    (needsAction), the title template substituted, the booker's address in
    the description, no conference, status confirmed.
B8b The owner's "New booking" notice, read back from A's own Sent folder
    (Gmail / Graph Sent Items): exact subject with the slot in the owner's
    tz, the booker's address, (30 minutes), the booker's number, the
    untrusted-note label and the note with its markup stripped. SKIP when A's
    mailbox can't be read (the mail-read scope flag is off on the target).
B9  GET .../slots again — the claimed start is no longer offered.
B10 Paging: B1 sets horizon_days 7 / max_horizon_days 14. Page 0 and page 1,
    fetched back to back: each window exactly 7 days, page 1 starting where
    page 0 ends, page 0 starting now, every slot inside its own window, the
    owner's tz and 30 minutes on both; page 2 is 400 page_out_of_range and
    page=abc is 400 invalid_page — each refused without a calendar read.
B10b A page-1 start is claimable (201) and then gone from page 1; a start past
    the 14-day reach is refused 409 slot_unavailable with no slots list.

Cleanup (always, in finally, in this order): restore the real Turnstile
secret and PROVE it (the dummy token is refused 403 challenge_failed again;
a timeout is CRITICAL), delete every calendar event of the run (including one
found only by its optical_booking stamp), delete the owner's owned-meeting
`tasks` rows those events imported (OWNED_MEETINGS_ENABLED imports a booking
event, organised by the owner with one attendee, on the next resolve, e.g.
the webhook replan after an RSVP; only rows whose source.external_id is one
of this run's event ids, direct D1), delete the `bookings` rows (direct
D1 against the target env — the API has no DELETE; cancelBooking marks a row
`cancelled` rather than removing it, and the residue check counts any row of
the run, so cleanup stays direct D1), disable the
page and check /book/smoke-book now 404s, put the owner's config_booking_page
row back as the run found it (direct D1, snapshotted before B1: deleted when
there was none, written back exactly when there was one; without D1 the page
is only left disabled), then re-read the calendar (and D1) for residue. Prints exactly what it did and did not clean up; anything not
cleaned makes the run exit 1.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL, TURNSTILE_SECRET_<ENV>
Optional (enables automatic D1 row cleanup instead of a printed manual step):
  D1_DATABASE_ID (must be the target env's own db — scheduler-dev for
  --wrangler-env dev), CLOUDFLARE_API_TOKEN

Provider / env (2026-09-17): --provider {google,microsoft} (default
$SMOKE_PROVIDER or google) names the provider A_BEARER was minted for — it
picks the calendar client the flow runs through (_smoke_lib.make_calendar_client)
and is checked against GET /v1/whoami in preflight, before the Turnstile
secret is ever swapped (same shape as feed/poll/multiuser/meeting-smoke).
--wrangler-env (default $SMOKE_WRANGLER_ENV or dev) picks the deployment:
TURNSTILE_SECRET_<ENV> is the secret restored in cleanup, and the direct-D1
cleanup is pinned to that env's own database (assert_smoke_db — tighter
than _smoke_lib.assert_dev_db). Both providers run against dev.

Brackets the whole run: swaps the target env's TURNSTILE_SECRET to
Cloudflare's published test secret before B1, then restores the real secret
(TURNSTILE_SECRET_<ENV>) first thing in cleanup. That restore runs on any
exception, assertion failure, or Ctrl-C — including a Ctrl-C landing during
the restore call itself, which prints the CRITICAL warning and aborts the
remaining cleanup rather than being silently swallowed — but NOT if the
process is SIGKILL'd/SIGTERM'd or the terminal closes; in that case the
target env is left on the test secret and TURNSTILE_SECRET must be checked
and restored by hand. See
internal design notes.

--mode decline (internal design notes, docs/runbook.md §M):
exercises the decline auto-cancel flow instead of B1-B10b. Books via the
public page using a second, real account (the "harness attendee") so its
RSVP is real; declines on the attendee's own event copy; waits for the
webhook to stamp `bookings.cancel_pending_at`; force-fires the */5 * * * *
sweep via the cookie-free cron trigger (`wrangler dev --env <env>
--test-scheduled` + `curl /__scheduled`, docs/runbook.md §E); asserts the
event is deleted, the row is `'cancelled'` (direct D1), and both the
booker's and owner's cancellation emails landed in the OWNER's own Sent
folder/Sent Items. On Google both emails are sent FROM the owner's Gmail
account (see booking-decline-sweep.ts) and are read back over Gmail
(GOOGLE_GMAIL_READ_SCOPE_ENABLED on the target env). On Microsoft
(--provider microsoft) the same two emails are read back from the owner's
Sent Items over Graph (_smoke_lib.GraphMailClient.list_sent_since +
graph_sent_matches), needing MICROSOFT_MAIL_READ_SCOPE_ENABLED live on the
target env with the owner (microsoft:a) re-consented.
Also exercises the abort path on a second booking: decline,
then re-accept before the (grace-shortened) grace elapses. The target env's
REAL */5 * * * * cron is also live (BOOKING_PAGE_ENABLED is "true"), so the
decline is timed just past one of its ticks (~4 minutes of margin); a row it
then cancels anyway FAILS A3. D7 reads the forced sweep's own
`booking_decline_sweep` summary from the wrangler log (checked/cancelled >= 1,
no failures or aborts, no "booking failed" line); if the real cron swept the
row first, D7 is a loud SKIP (the forced run has no evidence), never a PASS.
D9 also checks the attendee's copy is gone or cancelled, and D10 pins both
cancellation mails' exact subjects and bodies. Requires, in
addition to the above: C_BEARER, C_REFRESH, C_EXPECTED_EMAIL (the harness
attendee account), D1_DATABASE_ID + CLOUDFLARE_API_TOKEN (no longer optional
in this mode — the D1 assertions and cron-forcing subprocess both need
them). See docs/runbook.md §M's "Live smoke" subsection for the full
prerequisite list, including that the target env must be deployed from a
branch carrying BOOKING_DECLINE_GRACE_MINUTES="1" for the grace-shortening
to be live.
Do not run --mode base and --mode decline concurrently against the same
owner (one booking-page config row per owner_subject — see runbook §M).

Usage:
  op run --env-file=.env -- uv run bin/booking-smoke.py > /tmp/booking-smoke.out 2>&1
  op run --env-file=.env -- uv run bin/booking-smoke.py --mode decline > /tmp/booking-smoke-decline.out 2>&1
  op run --env-file=.env -- uv run bin/booking-smoke.py --provider microsoft > /tmp/booking-smoke-microsoft.out 2>&1
  op run --env-file=.env -- uv run bin/booking-smoke.py --mode decline --provider microsoft > /tmp/booking-smoke-decline-microsoft.out 2>&1
"""

from __future__ import annotations

import argparse
import html
import importlib.util
import math
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, NamedTuple
from zoneinfo import ZoneInfo

import httpx

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
GmailClient = _smoke_lib.GmailClient
GraphMailClient = _smoke_lib.GraphMailClient
DevD1 = _smoke_lib.DevD1
sql_str = _smoke_lib.sql_str
rsvp_as_attendee = _smoke_lib.rsvp_as_attendee
make_calendar_client = _smoke_lib.make_calendar_client
preflight_whoami = _smoke_lib.preflight_whoami
MailScopeError = _smoke_lib.MailScopeError
decode_message_bodies = _smoke_lib.decode_message_bodies
parse_sweep_summary = _smoke_lib.parse_sweep_summary
# Moved to the lib (T-LIB H2); returns (response, wrangler log path).
force_scheduled_cron = _smoke_lib.force_scheduled_cron

# The local stack's virtual clock (card K1): D7 jumps it under SMOKE_TARGET=local.
_clock_spec = importlib.util.spec_from_file_location(
    "_local_clock", str(Path(__file__).resolve().parent / "_local_clock.py")
)
_local_clock = importlib.util.module_from_spec(_clock_spec)
sys.modules[_clock_spec.name] = _local_clock
_clock_spec.loader.exec_module(_local_clock)

_ct_spec = importlib.util.spec_from_file_location(
    "_create_turnstile_widget",
    str(Path(__file__).resolve().parent / "create-turnstile-widget.py"),
)
_ct = importlib.util.module_from_spec(_ct_spec)
sys.modules[_ct_spec.name] = _ct
_ct_spec.loader.exec_module(_ct)

# URL guard and required-env helper come from _smoke_lib — the canonical
# definitions (guarded by bin/test_smoke_lib_guards.py). A local copy here
# previously drifted: it was fail-open on prod's own workers.dev subdomain
# (see bin/test_booking_smoke_guard.py).
assert_dev_url = _smoke_lib.assert_dev_url
# 2026-09-17 final review MUST-FIX: cross-check SCHEDULER_URL against
# --wrangler-env, so a mismatched pair can't sail through preflight and then
# swap the WRONG env's TURNSTILE_SECRET while probing the OTHER env's live
# booking page.
assert_url_matches_env = _smoke_lib.assert_url_matches_env
req = _smoke_lib.req
safe_json = _smoke_lib.safe_json_body

# D1 database ids, from the same canonical source. Only consulted if the
# caller opts into direct-D1 row cleanup by setting D1_DATABASE_ID.
DEV_DB_ID = _smoke_lib.DEV_DB_ID     # scheduler-dev
PROD_DB_ID = _smoke_lib.PROD_DB_ID   # scheduler (prod) — NEVER

# The deployments --wrangler-env may target, each with its own D1 db (the
# direct-D1 cleanup is pinned to it — assert_smoke_db) and Turnstile pair.
WRANGLER_ENVS: tuple[str, ...] = ("dev",)
_ENV_DB_IDS: dict[str, str] = {"dev": DEV_DB_ID}

SLUG = "smoke-book"
BOOKER_NAME = "Booking Smoke Tester"
BOOKER_EMAIL = "smoke-booker@example.com"
# The BOOKER's own number, supplied at claim time. Deliberately a different
# shape (mobile) from LEGACY_OWNER_PHONE_SENTINEL below, so the two can never
# be confused in an assertion.
BOOKER_PHONE = "+61 4 9876 5432"
# What the OLD config schema let an owner hardcode as the page's one phone
# number (`{"location": {"mode": "phone", "detail": "..."}}`), which then went
# out on every booker's calendar invite via `notifyAttendees: true`. The new
# schema has no way to attach a detail to a "phone" mode (worker/src/booking/
# location.ts OWNER_DETAIL is `custom`-only), so this value is never written
# to config here — it exists purely as a sentinel B8 checks is absent from the
# created event, proving the booker's number, not some owner-configured one,
# is what reached the calendar.
LEGACY_OWNER_PHONE_SENTINEL = "+61 2 5550 1234"
# B6's note: markup a booker might type. The calendar copy and the owner's
# notice carry it with the angle brackets stripped (route.ts
# sanitiseForCalendar); B8b checks that, under the untrusted-note label.
BOOKER_NOTE = "Smoke note <b>unchecked</b>"
# Cloudflare's documented dummy token: accepted by the "always passes" test
# secret key regardless of content, so this never touches a real challenge.
DUMMY_TURNSTILE_TOKEN = "XXXX.DUMMY.TOKEN.XXXX"
# Cloudflare's published always-passes secret. This harness installs it on
# the target env's TURNSTILE_SECRET for the duration of one run (main()
# restores the real secret in finally) — see
# internal design notes.
TEST_TURNSTILE_SECRET = "1x0000000000000000000000000000000AA"
# The booking page's client module is served under a content-hashed filename
# (bin/build-client-js.sh derives it from booking.client.js), so match the
# shape rather than a literal — the hash changes on every client edit. B2 used
# to assert the flat "/book/_static/booking.js"; that path stopped existing
# when the hashing landed, and worker/test/booking/static.test.ts now asserts
# it is ABSENT.
BOOKING_CLIENT_SRC_RE = re.compile(r'src="/book/_static/booking\.[0-9a-f]+\.js"')
# `wrangler secret put` returns when Cloudflare accepts the write, not when
# every isolate serving the worker sees it, so the first token-bearing request
# after the swap can still meet the OLD secret and 403. Poll until it doesn't.
TURNSTILE_SWAP_POLL_SECONDS = 3.0
TURNSTILE_SWAP_TIMEOUT_SECONDS = 90.0
# B10: page windows are now+k·7d off the server's clock; two back-to-back
# requests and this machine's clock agree to within this.
PAGE_DRIFT_S = 5.0


def _event_location(event: dict) -> str:
    """B8's calendar-event location text, coalesced to "" for both a missing
    key AND an explicit None — GraphCalendarClient's normalize_graph_event
    always emits a "location" key, but its value is None when Graph's event
    carries no location, never "". A bare `.get("location", "")` default
    never fires in that case, so `BOOKER_PHONE in None` raised TypeError on
    Microsoft."""
    return event.get("location") or ""


def turnstile_secret_var(wrangler_env: str) -> str:
    """The env var holding the wrangler env's own real Turnstile secret —
    TURNSTILE_SECRET_<ENV>, e.g. TURNSTILE_SECRET_DEV. Each env has its own
    Turnstile widget/secret pair (see bin/create-turnstile-widget.py)."""
    return f"TURNSTILE_SECRET_{wrangler_env.upper()}"


def assert_smoke_db(db_id: str, wrangler_env: str) -> None:
    """Deliberately TIGHTER than _smoke_lib.assert_dev_db: this harness's
    direct-D1 cleanup must hit exactly the db the target wrangler_env owns
    — never another db and never prod. Pinned by
    bin/test_booking_smoke_guard.py.

    SMOKE_TARGET=local: the env is "local" and the db is the launcher's
    LOCAL_DB_ID (_smoke_lib.assert_dev_db refuses anything else there, and
    "local" is refused on a live target)."""
    local = _smoke_lib.is_local_target()
    if local or wrangler_env == _smoke_lib.SMOKE_TARGET_LOCAL:
        if not local or wrangler_env != _smoke_lib.SMOKE_TARGET_LOCAL:
            raise SystemExit(
                f"REFUSING TO RUN: wrangler env {wrangler_env!r} under SMOKE_TARGET="
                f"{os.environ.get('SMOKE_TARGET')!r}; the local stack is only ever env "
                f"{_smoke_lib.SMOKE_TARGET_LOCAL!r}, and only under SMOKE_TARGET=local."
            )
        _smoke_lib.assert_dev_db(db_id)
        return
    if db_id == PROD_DB_ID:
        raise SystemExit("REFUSING TO RUN: D1_DATABASE_ID is the PROD database.")
    expected = _ENV_DB_IDS.get(wrangler_env)
    if expected is None or db_id != expected:
        raise SystemExit(
            f"D1_DATABASE_ID {db_id!r} is not the known db {expected!r} for "
            f"wrangler env {wrangler_env!r}; refusing."
        )


def real_turnstile_secret(wrangler_env: str) -> str | None:
    """The env's real TURNSTILE_SECRET, read before anything is swapped so
    cleanup can restore it. None under SMOKE_TARGET=local: nothing is
    swapped there, so there is nothing to restore and no secret to ask for."""
    if _smoke_lib.turnstile_swap_skip_reason() is not None:
        return None
    return req(turnstile_secret_var(wrangler_env))


def install_turnstile_secret(repo_root: Path, secret: str, wrangler_env: str = "dev") -> None:
    """Install `secret` as wrangler_env's TURNSTILE_SECRET. Never logs or
    raises with the secret value itself — only the wrangler command and its
    exit code.

    Doesn't reuse `_ct.install_secret`: that one raises `TurnstileError` with
    a "re-run with --force" message written for the widget-minting flow,
    which is actively misleading here — this failure path is printed to the
    operator as a CRITICAL restore failure, not a first-time setup problem.
    `repo_root` is unused here; the parameter only keeps this signature
    uniform with `cleanup_booking_row` below, the other main()-called helper
    in this file, which genuinely needs it for direct D1 access.

    SMOKE_TARGET=local: a no-op (_smoke_lib.turnstile_swap_skip_reason)."""
    if _smoke_lib.turnstile_swap_skip_reason() is not None:
        return
    cmd = _ct.secret_put_command(wrangler_env)
    code = _ct.subprocess_runner(cmd, secret)
    if code != 0:
        raise RuntimeError(f"`{' '.join(cmd)}` exited {code}")


def turnstile_setup_line() -> str:
    """SETUP's report of the swap: a SKIP under SMOKE_TARGET=local, never a
    claimed swap that didn't happen."""
    skip = _smoke_lib.turnstile_swap_skip_reason()
    if skip is not None:
        return f"SETUP SKIP — TURNSTILE_SECRET swap ({skip})"
    return "SETUP — TURNSTILE_SECRET swapped to Cloudflare's test secret for this run"


def restore_turnstile_secret(
    repo_root: Path, secret: str | None, cleaned: list[str], not_cleaned: list[str],
    wrangler_env: str = "dev",
) -> bool:
    """Restore wrangler_env's real TURNSTILE_SECRET, recording the outcome in
    the caller's cleanup lists, and return whether `wrangler secret put`
    succeeded (run_cleanup only probes the edge after a success). Catches BaseException, not Exception: a
    Ctrl-C landing in this call would otherwise skip both the CRITICAL
    warning and the CLEANUP summary that prints it, leaving the target env on
    the always-passes test secret with nothing said. An interrupt is
    re-raised after the warning is printed directly — the summary below never
    runs on that path, so this is the only chance to say it.

    SMOKE_TARGET=local: nothing was swapped, so record a SKIP and return
    False (no secret put ran, so there is no restore to probe)."""
    skip = _smoke_lib.turnstile_swap_skip_reason()
    if skip is not None:
        cleaned.append(f"TURNSTILE_SECRET SKIP — not restored ({skip})")
        return False
    try:
        install_turnstile_secret(repo_root, secret, wrangler_env)
        cleaned.append(f"TURNSTILE_SECRET restored to the real {wrangler_env} secret")
        return True
    except BaseException as e:
        cmd = " ".join(_ct.secret_put_command(wrangler_env))
        hint = (
            "'Turnstile Secret - Dev'" if wrangler_env == "dev"
            else f"the item {turnstile_secret_var(wrangler_env)} in .env points at"
        )
        msg = (
            f"CRITICAL: TURNSTILE_SECRET NOT restored to the real {wrangler_env} secret: {e} "
            f"— {wrangler_env}'s booking page now accepts unchallenged claims from any "
            f"public caller. Restore by hand: cd worker && {cmd} (paste the real secret "
            f"from 1Password: {hint})"
        )
        not_cleaned.append(msg)
        if not isinstance(e, Exception):
            print(msg)
            raise
        return False


def wait_for_turnstile_swap(probe, sleep, deadline_s: float) -> float:
    """Block until the target env verifies tokens against the swapped-in
    test secret, returning the seconds spent waiting.

    `probe` issues a claim whose location kind the page does not offer and
    returns its status code. The worker checks Turnstile *before* it validates
    the kind, so 403 (challenge_failed) means the swap has not reached this
    isolate yet and 400 (location_unavailable) means it has. That probe is free
    to repeat: neither outcome writes a bookings row, and the rate limiters
    count rows rather than attempts, so polling cannot burn the claim budget.
    """
    waited = 0.0
    while probe() == 403:
        if waited >= deadline_s:
            raise RuntimeError(
                f"TURNSTILE_SECRET swap did not take effect within {deadline_s:.0f}s "
                f"— the booking endpoint still answers challenge_failed against the "
                f"test secret. Aborting before B4 so this isn't mistaken for a real "
                f"B4 failure."
            )
        sleep(TURNSTILE_SWAP_POLL_SECONDS)
        waited += TURNSTILE_SWAP_POLL_SECONDS
    return waited


def challenge_status(status: int, body: dict | None) -> int:
    """The Turnstile probes' status: 403 only when the body is the challenge
    refusal itself. Any other 403 (e.g. feature_disabled) reads -1, so neither
    wait mistakes it for the secret it is waiting on."""
    if status == 403:
        return 403 if (body or {}).get("error") == "challenge_failed" else -1
    return status


def _probe_status(public: httpx.Client, url: str, slug: str, body: dict) -> int:
    r = public.post(f"{url}/book/{slug}", json=body)
    try:
        parsed = r.json()
    except ValueError:
        parsed = None
    return challenge_status(r.status_code, parsed if isinstance(parsed, dict) else None)


def wait_for_turnstile_restore(probe, sleep, deadline_s: float) -> float:
    """The mirror of wait_for_turnstile_swap for cleanup (A1): `wrangler
    secret put` exiting 0 says Cloudflare took the write, not that the edge
    serves it. Poll the same unoffered-kind probe until the dummy token is
    refused again (403 challenge_failed), returning the seconds waited.
    Raises RuntimeError on timeout: the page may still accept unchallenged
    claims."""
    waited = 0.0
    while probe() != 403:
        if waited >= deadline_s:
            raise RuntimeError(
                f"the booking endpoint still accepts the dummy Turnstile token "
                f"{deadline_s:.0f}s after the restore (no 403 challenge_failed)"
            )
        sleep(TURNSTILE_SWAP_POLL_SECONDS)
        waited += TURNSTILE_SWAP_POLL_SECONDS
    return waited


def run_cleanup(
    restore: Callable[[], bool],
    verify_restore: Callable[[], object] | None,
    steps: list[Callable[[], tuple[bool, str]]],
    cleaned: list[str],
    not_cleaned: list[str],
) -> None:
    """Both modes' cleanup, in a fixed order (A1): restore the real
    Turnstile secret, prove the edge refuses the dummy token again (while the
    page is still enabled, so the probe can reach it), then everything else.
    `restore` records its own outcome and returns whether it succeeded; an
    interrupt inside it propagates (restore_turnstile_secret prints the
    CRITICAL line first). `verify_restore` is None when the page never got
    configured, so nothing can be probed. Each step returns (ok, message);
    a raise is recorded as not cleaned and the next step still runs."""
    restored = restore()
    if restored and verify_restore is not None:
        try:
            verify_restore()
            cleaned.append("TURNSTILE_SECRET restore verified: the dummy token is refused 403 challenge_failed")
        except Exception as e:
            not_cleaned.append(
                f"CRITICAL: TURNSTILE_SECRET restore NOT verified: {e} — the booking page may "
                f"still accept unchallenged claims. Re-run the secret put by hand and probe again."
            )
    elif restored:
        cleaned.append("TURNSTILE_SECRET restore not verified (the page was never configured, nothing to probe)")
    for step in steps:
        try:
            ok, message = step()
        except Exception as e:
            not_cleaned.append(f"cleanup step failed: {e}")
            continue
        (cleaned if ok else not_cleaned).append(message)


# -- Pure checks for the tightened steps (smoke-assertion audit, T-BOOK) --------

# B2 (A11): the page carries a real-shaped Turnstile site key, never an empty
# or "undefined" attribute that would leave the widget dead.
SITEKEY_RE = re.compile(r'data-sitekey="(0x[0-9A-Za-z_-]{10,})"')

_WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_MONTHS = ("January", "February", "March", "April", "May", "June", "July",
           "August", "September", "October", "November", "December")


def _parse_iso(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def _iso_ms(dt: datetime) -> str:
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def expected_slot_time(iso: str, tz: str) -> str:
    """booking/emails.ts formatSlotTime(iso, tz), ported: en-AU Intl parts
    "Wed 19 August, 12:00 PM (Australia/Sydney)". Locale-free on purpose (no
    strftime %a/%B)."""
    local = _parse_iso(iso).astimezone(ZoneInfo(tz))
    hour = local.hour % 12 or 12
    period = "AM" if local.hour < 12 else "PM"
    return (f"{_WEEKDAYS[local.weekday()]} {local.day} {_MONTHS[local.month - 1]}, "
            f"{hour}:{local.minute:02d} {period} ({tz})")


def sanitised_note(note: str) -> str:
    """What route.ts sanitiseForCalendar leaves of a booker's note: angle
    brackets and control characters gone, line breaks kept."""
    return re.sub(r"[<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", note)


def _body_variants(bodies: list[tuple[str, str]]) -> list[str]:
    """Each decoded body as sent, plus each HTML body with its tags stripped
    and entities decoded (tags first, so an escaped `&lt;b&gt;` survives as a
    literal `<b>`). Hrefs match the raw form; prose matches the stripped one,
    whatever whitespace Exchange or Gmail added."""
    out: list[str] = []
    for mime, text in bodies:
        out.append(text)
        if "html" in (mime or "").lower():
            stripped = html.unescape(re.sub(r"<[^>]*>", " ", text))
            out.append(re.sub(r"\s+", " ", stripped))
    return out


def _contains(variants: list[str], needle: str) -> bool:
    flat = re.sub(r"\s+", " ", needle)
    return any(needle in v or flat in re.sub(r"\s+", " ", v) for v in variants)


def mail_problems(
    subject: str, bodies: list[tuple[str, str]], *, expected_subject: str,
    must_contain: tuple[str, ...] | list[str] = (), must_not_contain: tuple[str, ...] | list[str] = (),
) -> list[str]:
    """Exact subject, every `must_contain` in some body, no `must_not_contain`
    in any body. Returns what's wrong, empty when the mail is right."""
    problems: list[str] = []
    if subject != expected_subject:
        problems.append(f"subject {subject!r} != expected {expected_subject!r}")
    variants = _body_variants(bodies)
    for needle in must_contain:
        if not _contains(variants, needle):
            problems.append(f"body lacks {needle!r}")
    for needle in must_not_contain:
        if _contains(variants, needle):
            problems.append(f"body contains forbidden {needle!r}")
    return problems


def owner_notice_problems(
    subject: str, bodies: list[tuple[str, str]], *, booker_name: str, booker_email: str,
    duration_minutes: int, phone: str, raw_note: str, when: str, forbidden: tuple[str, ...] = (),
) -> list[str]:
    """B8b (A2): the owner's "New booking" notice (renderBookingOwnerNotifiedEmail)
    carries the booker, the time in the owner's tz, the duration, the booker's
    number, the untrusted-note label and the note with its markup stripped."""
    note = sanitised_note(raw_note)
    must_not = list(forbidden)
    if note != raw_note:
        must_not.append(raw_note)
    return mail_problems(
        subject, bodies,
        expected_subject=f"New booking: {booker_name}, {when}",
        must_contain=(
            booker_email,
            when,
            f"({duration_minutes} minutes)",
            f"How: Phone call: {phone}",
            f"Note from {booker_name} (their own words, not checked by Optical):",
            note,
        ),
        must_not_contain=tuple(must_not),
    )


def _event_description(event: dict) -> str:
    if event.get("description"):
        return event["description"]
    body = ((event.get("_graph") or {}).get("body") or {}).get("content") or ""
    return html.unescape(re.sub(r"<[^>]*>", " ", body))


def check_booking_event(
    event: dict, *, booking_id: str, deployment: str, booker_email: str, expected_summary: str,
) -> list[str]:
    """B8 (A3): the live calendar event route.ts created, on a Google raw
    event or a normalize_graph_event dict. Returns what's wrong."""
    problems: list[str] = []
    private = (event.get("extendedProperties") or {}).get("private") or {}
    if private.get("optical_booking") != booking_id:
        problems.append(f"optical_booking {private.get('optical_booking')!r} != {booking_id!r}")
    if private.get("optical_deployment") != deployment:
        problems.append(f"optical_deployment {private.get('optical_deployment')!r} != {deployment!r}")
    want = booker_email.casefold()
    booker = [a for a in event.get("attendees") or [] if (a.get("email") or "").casefold() == want]
    if not booker or booker[0].get("responseStatus") != "needsAction":
        problems.append(f"booker {booker_email} not an attendee with responseStatus needsAction: "
                        f"{event.get('attendees')!r}")
    if event.get("summary") != expected_summary:
        problems.append(f"summary {event.get('summary')!r} != {expected_summary!r}")
    if booker_email not in _event_description(event):
        problems.append(f"description lacks the booker's address {booker_email}")
    graph = event.get("_graph")
    if event.get("conferenceData") or (graph is not None and graph.get("isOnlineMeeting")):
        problems.append("event carries a conference (a phone booking must not add one)")
    if event.get("status") != "confirmed":
        problems.append(f"status {event.get('status')!r} != 'confirmed'")
    return problems


def check_page_geometry(
    page0: dict, page1: dict, horizon_days: int, drift_s: float, *,
    requested_at: float, tz: str, duration_minutes: int,
) -> list[str]:
    """B10 (A7): each page window is exactly horizon_days long, page 1 starts
    where page 0 ended, page 0 starts at the request time, and every slot
    (start through end) lies inside its own page's window."""
    problems: list[str] = []
    span = horizon_days * 86400.0
    dur = duration_minutes * 60.0
    for label, page in (("page 0", page0), ("page 1", page1)):
        w = page.get("window") or {}
        start, end = _parse_iso(w["start"]).timestamp(), _parse_iso(w["end"]).timestamp()
        if abs((end - start) - span) > 0.001:
            problems.append(f"{label} window is {end - start:.3f}s long, expected {span:.0f}s")
        for slot in page.get("slots") or []:
            s = _parse_iso(slot).timestamp()
            if s < start or s + dur > end:
                problems.append(f"{label} slot {slot} lies outside its window {w['start']}..{w['end']}")
        if page.get("timezone") != tz:
            problems.append(f"{label} timezone {page.get('timezone')!r} != the owner's {tz!r}")
        if page.get("duration_minutes") != duration_minutes:
            problems.append(f"{label} duration_minutes {page.get('duration_minutes')!r} != {duration_minutes}")
    p0_start = _parse_iso(page0["window"]["start"]).timestamp()
    p0_end = _parse_iso(page0["window"]["end"]).timestamp()
    p1_start = _parse_iso(page1["window"]["start"]).timestamp()
    if abs(p1_start - p0_end) > drift_s:
        problems.append(f"page 1 starts {p1_start - p0_end:+.1f}s from page 0's end (allowed ±{drift_s:.0f}s)")
    if abs(p0_start - requested_at) > drift_s:
        problems.append(f"page 0 starts {p0_start - requested_at:+.1f}s from the request time "
                        f"(allowed ±{drift_s:.0f}s)")
    return problems


def past_reach_start(now: datetime, days: int = 15) -> str:
    """A start past B1's 14-day reach, on the :00 grid (the next whole hour
    `days` days out)."""
    t = (now.astimezone(timezone.utc) + timedelta(days=days)).replace(minute=0, second=0, microsecond=0)
    return _iso_ms(t + timedelta(hours=1))


def past_reach_problems(status: int, body: dict) -> list[str]:
    """A8: a claim past the reach has no page, so it is refused 409 before any
    calendar read and WITHOUT the courtesy slot list."""
    problems: list[str] = []
    if status != 409 or body.get("error") != "slot_unavailable":
        problems.append(f"expected 409 slot_unavailable, got {status} {body!r}")
    if "slots" in body:
        problems.append(f"refusal carries a slots list (it has no page to list): {body!r}")
    return problems


def live_rows_holding_sql(slug: str, start: str) -> str:
    """B7: count the live bookings rows holding `start`. The slots list serves
    `...00.000Z`, but bookings.start_utc is stored without milliseconds
    (db/bookings.ts canonicalIso), so the start is canonicalised to match."""
    canonical = re.sub(r"\.\d{3}Z$", "Z", start)
    return (
        f"SELECT COUNT(*) AS n FROM bookings WHERE slug = {sql_str(slug)} "
        f"AND start_utc = {sql_str(canonical)} AND status IN ('reserving', 'confirmed')"
    )


def double_claim_problems(status: int, body: dict, first_slot: str) -> list[str]:
    """B7 (A12): the 409's courtesy list is page 0's, without the taken start."""
    problems: list[str] = []
    if status != 409 or body.get("error") != "slot_unavailable":
        problems.append(f"expected 409 slot_unavailable, got {status} {body!r}")
    if first_slot in (body.get("slots") or []):
        problems.append(f"the taken start {first_slot} is still in the refusal's slots")
    if body.get("page") != 0:
        problems.append(f"refusal page {body.get('page')!r} != 0")
    return problems


def booking_residue(events: list[dict], booking_ids: set[str], event_ids: set[str]) -> list[str]:
    """Ids of live calendar events this run created: by id, or by the
    optical_booking stamp (catches an event whose id was never captured)."""
    out: list[str] = []
    for e in events:
        if (e.get("status") or "").lower() == "cancelled":
            continue
        stamp = ((e.get("extendedProperties") or {}).get("private") or {}).get("optical_booking")
        if e.get("id") in event_ids or (stamp is not None and stamp in booking_ids):
            out.append(e.get("id"))
    return out


def attendee_live_copies(events: list[dict], event_id: str, ical_uid: str | None) -> list[dict]:
    """D9 (A12): the attendee's copies of the booking event that are still
    live — Google shares the organiser's id, Graph shares only the iCalUId."""
    out = []
    for e in events:
        if (e.get("status") or "").lower() == "cancelled":
            continue
        uid = e.get("iCalUID") or (e.get("_graph") or {}).get("iCalUId")
        if e.get("id") == event_id or (ical_uid and uid == ical_uid):
            out.append(e)
    return out


def seconds_until_safe_abort_window(now: float, period: int = 300, lo: int = 5, hi: int = 20) -> float:
    """A6: seconds until `now % period` falls in [lo, hi], i.e. just past a
    real */5 tick, leaving the abort path ~4 minutes before the next one."""
    phase = now % period
    if lo <= phase <= hi:
        return 0.0
    return float((lo - phase) % period)


def abort_window_wait(now: float) -> float:
    """A2's wait before declining. Live: seconds_until_safe_abort_window
    (dodge the env's real */5 tick). SMOKE_TARGET=local: 0, since no cron
    fires on its own there (A2 forces the sweep instead, a2_forces_the_sweep)."""
    if _smoke_lib.is_local_target():
        return 0.0
    return seconds_until_safe_abort_window(now)


def in_grace_sweep_problems(summary: dict | None, row: dict | None) -> list[str]:
    """A2's forced sweep (local) ran inside the grace: it cancelled nothing,
    and the abort-path row is still confirmed with its stamp."""
    problems: list[str] = []
    if summary is None:
        problems.append("no booking_decline_sweep summary in the forced run's log")
    elif summary.get("cancelled") != 0:
        problems.append(f"the in-grace sweep cancelled {summary.get('cancelled')!r} booking(s), expected 0")
    if row is None:
        problems.append("the abort-path row is gone")
    else:
        if row.get("status") != "confirmed":
            problems.append(f"the abort-path row is {row.get('status')!r}, expected 'confirmed'")
        if row.get("cancel_pending_at") is None:
            problems.append("the abort-path row lost its cancel_pending_at stamp")
    return problems


def a2_forces_the_sweep() -> bool:
    """Whether A2 forces the */5 sweep once the abort decline is stamped
    (inside the grace, so A3 proves the sweep leaves a not-yet-due row
    alone). Only under SMOKE_TARGET=local, where no natural tick would
    otherwise run the sweep at all during the abort path."""
    return _smoke_lib.is_local_target()


REACCEPT_EXCHANGE_SKIP = (
    "Exchange decline removes the attendee copy (fake models it; unverified live, needs an R2 "
    "recording); re-accept of the same copy is Google semantics"
)


def reaccept_skip_reason(provider: str) -> str | None:
    """Why A3/A4 (re-accept the attendee's declined copy) don't run, or None.
    Only Microsoft under SMOKE_TARGET=local: the fake takes a declined copy
    off the attendee's calendar as Exchange does, so there is nothing to
    re-accept. A live ms run still tries the steps and surfaces the real
    answer (calendar-mocks src/microsoft/attendees, "Responses")."""
    if provider == "microsoft" and _smoke_lib.is_local_target():
        return REACCEPT_EXCHANGE_SKIP
    return None


SWEEP_EVENT = "booking_decline_sweep"
SWEEP_FAILED_LINE = "booking-decline-sweep: booking failed"


def parse_sweep_preview_prefix(log_text: str) -> dict | None:
    """The `key: int` lines of the LAST `booking_decline_sweep Object {` (or,
    under `wrangler dev --remote`, bare `{`) preview block, up to V8's `...`
    overflow or the closing brace. None when there is no such block."""
    lines = log_text.splitlines()
    starts = [i for i, ln in enumerate(lines) if re.search(rf"\b{SWEEP_EVENT} (?:Object )?\{{\s*$", ln)]
    if not starts:
        return None
    out: dict = {}
    for ln in lines[starts[-1] + 1:]:
        body = ln.strip()
        if body in ("}", "...", "…"):
            break
        m = re.fullmatch(r"(\w+): (-?\d+),?", body)
        if m:
            out[m.group(1)] = int(m.group(2))
    return out


def check_sweep_log(log_text: str) -> tuple[list[str], str | None, dict | None]:
    """D7 (A5): the forced sweep's own summary. With the full summary:
    checked>=1, cancelled>=1, failed/aborted/skippedOwners == 0. wrangler dev
    prints the object's V8 preview, which stops after ~5 keys, so a
    truncated preview is checked on the keys it shows and the note names the
    rest. A `booking failed` line is a failure either way; no summary at all
    is a failure. Returns (problems, note, parsed)."""
    problems: list[str] = []
    note: str | None = None
    try:
        summary = parse_sweep_summary(log_text, SWEEP_EVENT)
        expect_zero = ("failed", "aborted", "skippedOwners")
    except ValueError:
        summary = parse_sweep_preview_prefix(log_text)
        expect_zero = ("aborted",)
        if summary is not None:
            unseen = [k for k in ("failed", "aborted", "skippedOwners") if k not in summary]
            if unseen:
                note = (f"wrangler's object preview stops before {', '.join(unseen)} "
                        f"(beyond V8's preview limit; the worker logs the summary as an object)")
                expect_zero = tuple(k for k in ("failed", "aborted", "skippedOwners") if k in summary)
            else:
                expect_zero = ("failed", "aborted", "skippedOwners")
    if summary is None:
        problems.append(f"no {SWEEP_EVENT} summary line in the forced run's log")
        return problems, note, None
    for key in ("checked", "cancelled"):
        if not isinstance(summary.get(key), int) or summary[key] < 1:
            problems.append(f"{key}={summary.get(key)!r}, expected >= 1")
    for key in expect_zero:
        if summary.get(key) != 0:
            problems.append(f"{key}={summary.get(key)!r}, expected 0")
    if SWEEP_FAILED_LINE in log_text:
        problems.append(f"the log has a '{SWEEP_FAILED_LINE}' line")
    return problems, note, summary


def cleanup_booking_row(
    repo_root: Path, booking_id: str, wrangler_env: str = "dev",
) -> tuple[bool, str]:
    """Delete the booking's D1 row directly. The API has no DELETE for a single
    booking: cancelBooking (POST /v1/bookings/{id}/cancel) marks a row
    `cancelled` rather than removing it, and verify_no_residue counts any row
    of the run, so this is direct D1 access against the target wrangler_env's
    own database, gated the same way bin/meeting-smoke.py gates its D1
    writes. Returns (did_delete, message)."""
    db_id = os.environ.get("D1_DATABASE_ID")
    if not db_id:
        return False, (
            f"D1_DATABASE_ID not set — booking row {booking_id} NOT deleted "
            f"automatically. Clean it up manually:\n"
            f"    cd worker && npx wrangler d1 execute DB --env {wrangler_env} --remote "
            f'--command "DELETE FROM bookings WHERE id = {sql_str(booking_id)}"'
        )
    assert_smoke_db(db_id, wrangler_env)
    DevD1(repo_root=repo_root, env_name=wrangler_env).execute(
        f"DELETE FROM bookings WHERE id = {sql_str(booking_id)}"
    )
    return True, f"booking row {booking_id} deleted from D1 ({wrangler_env})"


def origin_of(url: str) -> str:
    """scheme://host[:port] — what deploymentIdFromEnv stamps as
    optical_deployment (the target's OAUTH_ISSUER origin)."""
    from urllib.parse import urlsplit
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def refuse_workers_dev_target(url: str) -> None:
    """B8 checks optical_deployment and D10a the rebook link, both of which
    the worker builds from its OAUTH_ISSUER origin (the custom domain).
    assert_dev_url also accepts *.workers.dev hosts, whose origin differs,
    so those runs would fail falsely; refuse them before anything is
    touched."""
    from urllib.parse import urlsplit
    host = (urlsplit(url).hostname or "").lower()
    if host.endswith(".workers.dev"):
        raise SystemExit(
            f"REFUSING TO RUN: {host} is a workers.dev host. optical_deployment and the "
            f"rebook link are the OAUTH_ISSUER origin; run booking-smoke against the custom domain."
        )


def unoffered_probe_body(name: str, email: str) -> dict:
    """The Turnstile probe: a `meet` claim (no page here offers meet) with
    the dummy token. Turnstile is checked first, so the answer is 403
    challenge_failed under the real secret and 400 location_unavailable under
    the test secret; neither writes a row."""
    return {
        "start": "2099-01-01T00:00:00Z",
        "duration_minutes": 30,
        "name": name,
        "email": email,
        "location_kind": "meet",
        "location_detail": None,
        "turnstile_token": DUMMY_TURNSTILE_TOKEN,
    }


def delete_booking_events(
    cal, booking_ids: list[str], event_ids: set[str], time_min: str, time_max: str, label: str,
    deleted: set[str] | None = None,
) -> tuple[bool, str]:
    """Delete every live event this run created: known ids plus any event
    stamped optical_booking=<one of our bookings> (an id never captured).
    Each id it deletes joins `deleted`, so the import cleanup also reaches
    a stamp-found event's owned-meeting row."""
    if not booking_ids and not event_ids:
        return True, f"{label}: no booking created — nothing to delete on the calendar"
    targets = booking_residue(cal.list_events(time_min, time_max), set(booking_ids), set(event_ids))
    if not targets:
        return True, f"{label}: no calendar event of this run found to delete"
    failed: list[str] = []
    for eid in targets:
        try:
            cal.delete_event(eid)
        except Exception as e:
            failed.append(f"{eid}: {e}")
            continue
        if deleted is not None:
            deleted.add(eid)
    if failed:
        return False, f"{label} calendar event(s) NOT deleted: {'; '.join(failed)}"
    return True, f"{label} calendar event(s) {', '.join(targets)} deleted"


def _imported_meeting_rows_sql(select: str, owner_subject: str, event_ids: set[str]) -> str:
    ids = ", ".join(sql_str(e) for e in sorted(event_ids))
    return (f"{select} FROM tasks WHERE owner_subject = {sql_str(owner_subject)} "
            f"AND json_extract(body, '$.source.kind') = 'meeting' "
            f"AND json_extract(body, '$.source.external_id') IN ({ids})")


def delete_imported_meeting_rows(d1, owner_subject: str, event_ids: set[str]) -> tuple[bool, str]:
    """A booking event is organised by the owner with the booker as its one
    attendee, so with OWNED_MEETINGS_ENABLED on (every smoke env) the first
    resolve that sees it (a webhook replan after an RSVP: --mode decline's D5
    and A2) imports it as an owned-meeting `tasks` row of the owner's
    (source.kind "meeting", source.external_id = the event id). The worker
    never deletes such a row, so delete exactly the owner's meeting rows of
    this run's events (direct D1, like the bookings rows), after the events
    are gone so no resolve re-imports one, then re-read."""
    if not event_ids:
        return True, "no booking event created: no imported meeting row to delete"
    if d1 is None:
        return True, "D1 not configured: imported meeting rows (if any) not deleted"
    d1.execute(_imported_meeting_rows_sql("DELETE", owner_subject, event_ids))
    left = [r["id"] for r in d1.query(_imported_meeting_rows_sql("SELECT id", owner_subject, event_ids))]
    if left:
        return False, f"imported meeting row(s) {', '.join(left)} of {owner_subject} NOT deleted"
    return True, f"imported meeting rows of {len(event_ids)} booking event(s) deleted (none left)"


def delete_booking_rows(repo_root: Path, booking_ids: list[str], wrangler_env: str) -> tuple[bool, str]:
    """cleanup_booking_row for each booking this run created."""
    if not booking_ids:
        return True, "no booking row created — nothing to delete"
    results = [cleanup_booking_row(repo_root, bid, wrangler_env) for bid in booking_ids]
    return all(ok for ok, _ in results), "; ".join(msg for _, msg in results)


def disable_booking_page(sched) -> tuple[bool, str]:
    r = sched.request("PUT", "/v1/booking-page", json={"enabled": False})
    if r.status_code == 200:
        return True, "booking page set enabled=false"
    return False, f"could not disable booking page: {r.status_code} {r.text[:200]!r}"


def booking_owner_subject(sched) -> str:
    """The owner's subject, config_booking_page's key: whoami's `email` is the
    bearer's subject."""
    r = sched.request("GET", "/v1/whoami")
    if r.status_code != 200:
        raise SystemExit(f"GET /v1/whoami: {r.status_code} {r.text[:300]!r}")
    return r.json()["email"]


class PageSnapshot(NamedTuple):
    """The owner's config_booking_page row before the run (None: no row)."""
    row: dict | None


def _page_row_sql(subject: str) -> str:
    return (f"SELECT owner_subject, slug, body FROM config_booking_page "
            f"WHERE owner_subject = {sql_str(subject)}")


def snapshot_booking_page(d1, subject: str) -> PageSnapshot | None:
    """Read the owner's booking-page row before B1/D1 configures it, so
    cleanup can put it back. None when no D1 is configured."""
    if d1 is None:
        return None
    rows = d1.query(_page_row_sql(subject))
    return PageSnapshot(dict(rows[0]) if rows else None)


def restore_booking_page(d1, subject: str, snapshot: PageSnapshot | None) -> tuple[bool, str]:
    """Put the owner's config_booking_page row back as the snapshot found it:
    delete the row the run created, or write the prior row back exactly (the
    API has no DELETE and a PUT merges, so direct D1, like the bookings rows).
    Runs after page_gone, so the 404 probe still sees the disabled page."""
    if d1 is None or snapshot is None:
        return True, ("D1 not configured: the booking page is left disabled "
                      "(its config_booking_page row is not restored)")
    # One statement either way: an upsert over the PRIMARY KEY when there was a
    # row (never a DELETE, so a refused write leaves a row in place), else the
    # DELETE of the row the run created.
    prior = snapshot.row
    if prior is not None:
        slug = "NULL" if prior.get("slug") is None else sql_str(prior["slug"])
        d1.execute(
            f"INSERT INTO config_booking_page (owner_subject, slug, body) VALUES "
            f"({sql_str(subject)}, {slug}, {sql_str(prior['body'])}) "
            f"ON CONFLICT(owner_subject) DO UPDATE SET slug = excluded.slug, body = excluded.body"
        )
    else:
        d1.execute(f"DELETE FROM config_booking_page WHERE owner_subject = {sql_str(subject)}")
    rows = d1.query(_page_row_sql(subject))
    now = dict(rows[0]) if rows else None
    if prior is None and now is None:
        return True, "config_booking_page row deleted (the owner had none before the run)"
    if prior is not None and now == prior:
        return True, f"config_booking_page row restored to the pre-run config (slug {prior.get('slug')!r})"
    return False, (f"config_booking_page row for {subject} NOT restored: expected {prior!r}, "
                   f"found {now!r}")


def page_gone(public, url: str, slug: str, page_configured: bool) -> tuple[bool, str]:
    """A1: once disabled, the public page is a 404 (resolvePage)."""
    if not page_configured:
        return True, f"/book/{slug} never configured this run — nothing to probe"
    r = public.get(f"{url}/book/{slug}")
    if r.status_code == 404:
        return True, f"GET /book/{slug} answers 404 after disable"
    return False, f"GET /book/{slug} answers {r.status_code} after disable (expected 404)"


def verify_no_residue(
    cal, d1, booking_ids: list[str], event_ids: set[str], time_min: str, time_max: str,
) -> tuple[bool, str]:
    """A12: re-read the calendar (and D1 when configured) after cleanup:
    nothing this run created is left."""
    if not booking_ids and not event_ids:
        return True, "residue check: nothing was created"
    left = booking_residue(cal.list_events(time_min, time_max), set(booking_ids), set(event_ids))
    problems: list[str] = []
    if left:
        problems.append(f"calendar event(s) {', '.join(left)} still present")
    if d1 is not None and booking_ids:
        ids = ", ".join(sql_str(b) for b in booking_ids)
        rows = d1.query(f"SELECT COUNT(*) AS n FROM bookings WHERE id IN ({ids})")
        n = rows[0]["n"] if rows else None
        if n != 0:
            problems.append(f"{n!r} bookings row(s) of this run still in D1")
    if problems:
        return False, "residue after cleanup: " + "; ".join(problems)
    d1_note = "D1 rows gone" if d1 is not None else "D1 not configured, rows not re-read"
    return True, f"residue check: no calendar event of this run left; {d1_note}"


def print_cleanup_summary(cleaned: list[str], not_cleaned: list[str]) -> None:
    """The end-of-run CLEANUP block shared by both modes. The "NOT cleaned"
    header is printed only when something was actually left behind — an
    empty header at the very end of a green run read as a failure in the
    runner's log pane (live 2026-09-17, microsoft-base)."""
    print("CLEANUP — cleaned:")
    for c in cleaned:
        print(f"  - {c}")
    if not_cleaned:
        print("CLEANUP — NOT cleaned:")
        for n in not_cleaned:
            print(f"  - {n}")


def run_base_mode(provider: str, wrangler_env: str) -> list[str]:
    """The B1-B10b full public-flow smoke (see module docstring), provider-
    and env-aware (2026-09-17). Reads its own env. Returns what cleanup
    could NOT clean (main exits 1 when it isn't empty)."""
    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    assert_url_matches_env(url, wrangler_env)
    refuse_workers_dev_target(url)
    # D1_DATABASE_ID is optional here (only used for the cleanup-row D1
    # delete), but if it IS set it must be validated up front — before the
    # preflight/Turnstile swap — not merely inside cleanup_booking_row's
    # `finally` call. Validating it only there means a mismatched db id
    # SystemExits OUT of the finally block, skipping the rest of cleanup
    # (the booking page is left enabled and the CLEANUP summary never
    # prints) instead of failing before anything was ever touched.
    early_db_id = os.environ.get("D1_DATABASE_ID")
    if early_db_id:
        assert_smoke_db(early_db_id, wrangler_env)
    real_secret = real_turnstile_secret(wrangler_env)
    ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    sched = SchedulerClient(ident)
    # Preflight: the bearer is who (and which provider) we think it is —
    # before the Turnstile secret is ever swapped, so a wrong cast fails
    # here (nothing to restore yet) rather than mid-run or as a confusing
    # Graph/Google 401.
    preflight_whoami(sched, ident.expected_email, provider, "A")

    cal = make_calendar_client(sched, provider)
    repo_root = Path(__file__).resolve().parent.parent
    public = _smoke_lib.http_client(timeout=30.0)  # unauthenticated, as a real booker sees it
    d1 = DevD1(repo_root=repo_root, env_name=wrangler_env) if early_db_id else None
    deployment = origin_of(url)
    # The owner's booking-page row as found, restored at cleanup (before
    # anything is touched, so a failed read changes nothing).
    page_owner = booking_owner_subject(sched)
    page_snapshot = snapshot_booking_page(d1, page_owner)

    # Every booking this run creates (B6, B10b) and every event id it learns.
    # Cleanup also finds an event whose id was never captured, by its
    # optical_booking stamp.
    booking_ids: list[str] = []
    event_ids: set[str] = set()
    page_configured = False
    cleaned: list[str] = []
    not_cleaned: list[str] = []
    try:
        # Before anything else touches the booking API: swap to the test
        # secret so DUMMY_TURNSTILE_TOKEN keeps working through B1-B10b. This
        # has to be inside `try` rather than ahead of it: `wrangler secret
        # put` POSTs to Cloudflare and waits for the ack, so a nonzero exit
        # doesn't prove the write never landed — if it commits on Cloudflare's
        # side but the ack is lost, the target env is left on the test secret
        # with no indication. Only `finally` running unconditionally
        # afterwards catches that case.
        install_turnstile_secret(repo_root, TEST_TURNSTILE_SECRET, wrangler_env)
        print(turnstile_setup_line())

        # B1 — configure the page
        r = sched.request("PUT", "/v1/booking-page", json={
            "slug": SLUG,
            "enabled": True,
            "durations_minutes": [30],
            "min_notice_minutes": 0,
            "horizon_days": 7,
            # Two pages of 7: B10 pages to the second and expects no third.
            "max_horizon_days": 14,
            "bookable_over_movable_meetings": False,
            "location": {"modes": [{"kind": "phone"}]},
        })
        assert r.status_code == 200, f"B1: configure booking page: {r.status_code} {r.text[:500]!r}"
        page_configured = True
        assert r.json().get("slug") == SLUG, f"B1: slug not reflected: {r.text[:500]!r}"
        assert r.json().get("max_horizon_days") == 14, f"B1: max_horizon_days not reflected: {r.text[:500]!r}"
        event_title = r.json().get("event_title")
        assert isinstance(event_title, str) and event_title, f"B1: no event_title in the config: {r.text[:500]!r}"
        # The owner's effective tz: the slots pages report it and the owner
        # notice renders the slot in it.
        r = sched.request("GET", "/v1/timezone")
        assert r.status_code == 200, f"B1: GET /v1/timezone: {r.status_code} {r.text[:300]!r}"
        owner_tz = r.json()["tz"]
        print(f"B1 PASS — booking page configured (slug=smoke-book, 30-min, phone location, "
              f"2 pages of 7 days); owner tz {owner_tz}")

        # B2 — the public page loads, with its security headers intact
        r = public.get(f"{url}/book/{SLUG}")
        assert r.status_code == 200, f"B2: GET /book/{SLUG}: {r.status_code} {r.text[:500]!r}"
        assert BOOKING_CLIENT_SRC_RE.search(r.text), (
            f"B2: page did not reference the hashed static client module: {r.text[:500]!r}"
        )
        # A page without a real site key renders a dead widget: no booker can
        # ever get a token, so every claim fails challenge_failed.
        assert SITEKEY_RE.search(r.text), (
            f"B2: no Turnstile data-sitekey of the 0x… shape on the page: {r.text[:800]!r}"
        )
        # Only a live deployment proves these survive the edge. The page is an
        # unauthenticated form whose success sends an invitation from the
        # owner's account, so being frameable is a real clickjacking surface.
        csp = r.headers.get("content-security-policy", "")
        for directive in (
            "default-src 'none'",
            "frame-ancestors 'none'",
            # These keep the page WORKING; a CSP that breaks the booking flow is
            # worse than no CSP at all (runbook §K).
            "script-src 'self' https://challenges.cloudflare.com",
            "style-src 'unsafe-inline'",
            "frame-src https://challenges.cloudflare.com",
            # Full directive, not the "connect-src 'self'" prefix: that prefix
            # stayed true when the Turnstile source was added, so it passed
            # while silently no longer checking the source the widget needs.
            "connect-src 'self' https://challenges.cloudflare.com",
        ):
            assert directive in csp, f"B2: CSP missing {directive!r}: {csp!r}"
        xfo = r.headers.get("x-frame-options")
        assert xfo == "DENY", f"B2: X-Frame-Options not DENY: {xfo!r}"
        print("B2 PASS — page loads, references the hashed client module and a Turnstile site key, "
              "CSP + X-Frame-Options served")

        # B3 — bookable slots
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30})
        assert r.status_code == 200, f"B3: GET slots: {r.status_code} {r.text[:500]!r}"
        slots = r.json().get("slots") or []
        assert slots, f"B3: no bookable slots offered: {r.text[:500]!r}"
        first_slot = slots[0]
        # No `page` param is page 0 — the pre-paging request shape must keep
        # working — and with a 14-day reach over 7-day pages it has a successor.
        page0 = r.json()
        assert page0.get("page") == 0 and page0.get("has_more") is True, (
            f"B3: expected page 0 with has_more: {r.text[:500]!r}"
        )
        print(f"B3 PASS — {len(slots)} bookable slot(s) on page 0 (has_more); first is {first_slot}")

        # B4 — a kind this page does not offer (only "phone" is configured)
        # is refused before any reservation is taken.
        not_offered_body = {
            "start": first_slot,
            "duration_minutes": 30,
            "name": BOOKER_NAME,
            "email": BOOKER_EMAIL,
            "location_kind": "meet",
            "location_detail": None,
            "turnstile_token": DUMMY_TURNSTILE_TOKEN,
        }
        # B1-B3 need no token, so B4 is the first request the swapped secret has
        # to be live for. Wait it out here rather than letting a propagation lag
        # surface as a bogus B4 failure.
        waited = wait_for_turnstile_swap(
            probe=lambda: _probe_status(public, url, SLUG, not_offered_body),
            sleep=time.sleep,
            deadline_s=TURNSTILE_SWAP_TIMEOUT_SECONDS,
        )
        if waited:
            print(f"SETUP — waited {waited:.0f}s for the TURNSTILE_SECRET swap to reach the edge")

        r = public.post(f"{url}/book/{SLUG}", json=not_offered_body)
        assert r.status_code == 400, f"B4: expected 400 for unoffered kind: {r.status_code} {r.text[:500]!r}"
        assert r.json().get("error") == "location_unavailable", (
            f"B4: expected error=location_unavailable: {r.text[:500]!r}"
        )
        print("B4 PASS — claiming an unoffered location kind rejected 400 location_unavailable")

        # B5 — "phone" is offered but requires a detail; omitting it is refused.
        missing_detail_body = {
            "start": first_slot,
            "duration_minutes": 30,
            "name": BOOKER_NAME,
            "email": BOOKER_EMAIL,
            "location_kind": "phone",
            "location_detail": None,
            "turnstile_token": DUMMY_TURNSTILE_TOKEN,
        }
        r = public.post(f"{url}/book/{SLUG}", json=missing_detail_body)
        assert r.status_code == 400, f"B5: expected 400 for missing detail: {r.status_code} {r.text[:500]!r}"
        assert r.json().get("error") == "invalid_body", (
            f"B5: expected error=invalid_body: {r.text[:500]!r}"
        )
        print("B5 PASS — phone claim missing location_detail rejected 400 invalid_body")

        # B6 — claim the first slot, choosing "phone" and giving the booker's
        # own number, plus a note carrying markup (B8b checks the owner's
        # notice shows it stripped and labelled as untrusted).
        claim_body = {
            "start": first_slot,
            "duration_minutes": 30,
            "name": BOOKER_NAME,
            "email": BOOKER_EMAIL,
            "note": BOOKER_NOTE,
            "location_kind": "phone",
            "location_detail": BOOKER_PHONE,
            "turnstile_token": DUMMY_TURNSTILE_TOKEN,
        }
        # The owner notice is searched for from here (whole seconds, Gmail's
        # after: granularity; a second's slack for the two clocks).
        notice_after = int(time.time()) - 1
        r = public.post(f"{url}/book/{SLUG}", json=claim_body)
        assert r.status_code == 201, f"B6: claim slot: {r.status_code} {r.text[:500]!r}"
        booking_id = r.json().get("booking_id")
        assert booking_id, f"B6: no booking_id in response: {r.text[:500]!r}"
        booking_ids.append(booking_id)
        print(f"B6 PASS — claimed {first_slot} as booking {booking_id} (location_kind=phone, with a note)")

        # B7 — the same slot is no longer claimable, the refusal's courtesy
        # list no longer offers it, and exactly one live row holds it.
        r = public.post(f"{url}/book/{SLUG}", json=claim_body)
        problems = double_claim_problems(r.status_code, safe_json(r), first_slot)
        assert not problems, f"B7: {problems} — {r.text[:500]!r}"
        held = "no D1 configured, row count not checked"
        if d1 is not None:
            rows = d1.query(live_rows_holding_sql(SLUG, first_slot))
            n = rows[0]["n"] if rows else None
            assert n == 1, f"B7: {n!r} live bookings rows hold {first_slot} (expected exactly 1)"
            held = "exactly one live row holds it"
        print(f"B7 PASS — double-claim rejected 409 slot_unavailable, start gone from the refusal's list; {held}")

        # B8 — the booking is listed, confirmed, with a real calendar event
        # that carries the booker's own number and not any owner-supplied one
        window_from = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        window_to = (datetime.now(timezone.utc) + timedelta(days=8)).isoformat()
        r = sched.request("GET", "/v1/bookings", params={"from": window_from, "to": window_to})
        assert r.status_code == 200, f"B8: GET /v1/bookings: {r.status_code} {r.text[:500]!r}"
        rows = [b for b in r.json().get("bookings", []) if b.get("id") == booking_id]
        assert rows, f"B8: booking {booking_id} not listed: {r.text[:500]!r}"
        row = rows[0]
        assert row.get("status") == "confirmed", f"B8: expected confirmed, got {row!r}"
        assert row.get("location_kind") == "phone", f"B8: expected location_kind=phone, got {row!r}"
        assert row.get("location_detail") == BOOKER_PHONE, (
            f"B8: booking row location_detail does not match the booker's number: {row!r}"
        )
        google_event_id = row.get("google_event_id")
        assert google_event_id, f"B8: google_event_id is null: {row!r}"
        event_ids.add(google_event_id)

        # The row alone doesn't prove the calendar event was actually built
        # from it — read the live event back and check what route.ts wrote.
        events = cal.list_events(window_from, window_to)
        matches = [e for e in events if e.get("id") == google_event_id]
        assert matches, f"B8: calendar event {google_event_id} not found via events.list"
        event_location = _event_location(matches[0])
        assert BOOKER_PHONE in event_location, (
            f"B8: booker's number missing from calendar event location: {event_location!r}"
        )
        assert LEGACY_OWNER_PHONE_SENTINEL not in event_location, (
            f"B8: an owner-supplied number leaked onto the calendar event: {event_location!r}"
        )
        problems = check_booking_event(
            matches[0], booking_id=booking_id, deployment=deployment, booker_email=BOOKER_EMAIL,
            expected_summary=event_title.replace("{booker_name}", BOOKER_NAME),
        )
        assert not problems, f"B8: calendar event {google_event_id}: {problems}"
        print(
            f"B8 PASS — booking confirmed with calendar event {google_event_id}: location carries the "
            f"booker's number only; stamped optical_booking + optical_deployment={deployment}; booker "
            f"invited (needsAction); title substituted; no conference"
        )

        # B8b — the owner hears about it: the "New booking" notice in their
        # own Sent folder, rendered in their tz, with the untrusted note.
        when = expected_slot_time(first_slot, owner_tz)
        reader = make_sent_reader(sched, provider)
        try:
            msgs = wait_for_sent_messages(
                reader, ident.expected_email, f"New booking: {BOOKER_NAME}", notice_after, "owner notice",
            )
        except MailScopeError as e:
            print(f"B8b SKIP — the owner's Sent folder is not readable ({e}); needs "
                  f"GOOGLE_GMAIL_READ_SCOPE_ENABLED / MICROSOFT_MAIL_READ_SCOPE_ENABLED on the target "
                  f"and a re-consented A")
        else:
            results = [
                owner_notice_problems(
                    m.subject, m.bodies, booker_name=BOOKER_NAME, booker_email=BOOKER_EMAIL,
                    duration_minutes=30, phone=BOOKER_PHONE, raw_note=BOOKER_NOTE, when=when,
                    forbidden=(LEGACY_OWNER_PHONE_SENTINEL,),
                )
                for m in msgs
            ]
            assert any(not p for p in results), f"B8b: owner notice wrong: {results}"
            print(f"B8b PASS — owner notice sent: {when}, 30 minutes, the booker's number, the note "
                  f"stripped of markup under the untrusted label")
        finally:
            reader.close()

        # B9 — the claimed start is no longer offered
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30})
        assert r.status_code == 200, f"B9: GET slots: {r.status_code} {r.text[:500]!r}"
        remaining = r.json().get("slots") or []
        assert first_slot not in remaining, (
            f"B9: claimed start {first_slot} was still offered: {r.text[:500]!r}"
        )
        print("B9 PASS — claimed start no longer offered")

        # B10 — paging: page 0 and page 1 fetched back to back, so their
        # windows can be checked against each other and the clock; nothing
        # past the reach, and junk page values, are refused before any
        # calendar read.
        requested_at = time.time()
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30})
        assert r.status_code == 200, f"B10: GET slots page 0: {r.status_code} {r.text[:500]!r}"
        page0 = r.json()
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30, "page": 1})
        assert r.status_code == 200, f"B10: GET slots page 1: {r.status_code} {r.text[:500]!r}"
        page1 = r.json()
        assert page1.get("page") == 1 and page1.get("has_more") is False, (
            f"B10: expected the last page (page 1, no more): {r.text[:500]!r}"
        )
        page1_starts = page1.get("slots") or []
        # A weekday must fall inside any 7-day window, so page 1 is never
        # legitimately empty for a Mon-Fri owner.
        assert page1_starts, f"B10: page 1 offered nothing: {r.text[:500]!r}"
        problems = check_page_geometry(
            page0, page1, 7, PAGE_DRIFT_S, requested_at=requested_at, tz=owner_tz, duration_minutes=30,
        )
        assert not problems, f"B10: page geometry: {problems}"
        assert first_slot not in page1_starts, "B10: page 0's first slot leaked onto page 1"
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30, "page": 2})
        assert r.status_code == 400 and safe_json(r).get("error") == "page_out_of_range", (
            f"B10: page 2 past the 14-day reach: {r.status_code} {r.text[:500]!r}"
        )
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30, "page": "abc"})
        assert r.status_code == 400 and safe_json(r).get("error") == "invalid_page", (
            f"B10: page=abc: {r.status_code} {r.text[:500]!r}"
        )
        print(f"B10 PASS — page 1 holds {len(page1_starts)} later slot(s); both windows exactly 7 days, "
              f"back to back from now, every slot inside its own; tz {owner_tz}, 30 min; page 2 out of "
              f"range, junk page rejected")

        # B10b — a start on page 1 is claimable (the claim re-verifies against
        # the page holding it) and then gone from it; a start past the reach
        # is refused with no courtesy list.
        page1_slot = page1_starts[0]
        r = public.post(f"{url}/book/{SLUG}", json={**claim_body, "start": page1_slot, "note": None})
        assert r.status_code == 201, f"B10b: claim page-1 slot {page1_slot}: {r.status_code} {r.text[:500]!r}"
        page1_booking = r.json().get("booking_id")
        assert page1_booking, f"B10b: no booking_id in response: {r.text[:500]!r}"
        booking_ids.append(page1_booking)
        r = public.get(f"{url}/book/{SLUG}/slots", params={"duration": 30, "page": 1})
        assert r.status_code == 200, f"B10b: GET slots page 1: {r.status_code} {r.text[:500]!r}"
        assert page1_slot not in (r.json().get("slots") or []), (
            f"B10b: claimed page-1 start {page1_slot} still offered on page 1"
        )
        beyond = past_reach_start(datetime.now(timezone.utc))
        r = public.post(f"{url}/book/{SLUG}", json={**claim_body, "start": beyond, "note": None})
        problems = past_reach_problems(r.status_code, safe_json(r))
        assert not problems, f"B10b: claim at {beyond}: {problems}"
        print(f"B10b PASS — claimed page-1 start {page1_slot} as {page1_booking}, gone from page 1; "
              f"{beyond} past the reach refused 409 slot_unavailable with no slots list")
        print("ALL PASS")
    finally:
        probe_body = unoffered_probe_body(BOOKER_NAME, BOOKER_EMAIL)
        cal_from = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        cal_to = (datetime.now(timezone.utc) + timedelta(days=16)).isoformat()
        # restore → verify the edge refuses the dummy token (A1) → events →
        # rows → page off → the page 404s → nothing of this run is left.
        deleted_events: set[str] = set()
        run_cleanup(
            restore=lambda: restore_turnstile_secret(
                repo_root, real_secret, cleaned, not_cleaned, wrangler_env
            ),
            verify_restore=(
                (lambda: wait_for_turnstile_restore(
                    probe=lambda: _probe_status(public, url, SLUG, probe_body),
                    sleep=time.sleep, deadline_s=TURNSTILE_SWAP_TIMEOUT_SECONDS,
                )) if page_configured else None
            ),
            steps=[
                lambda: delete_booking_events(cal, booking_ids, event_ids, cal_from, cal_to, "booking",
                                              deleted=deleted_events),
                lambda: delete_imported_meeting_rows(d1, page_owner, event_ids | deleted_events),
                lambda: delete_booking_rows(repo_root, booking_ids, wrangler_env),
                lambda: disable_booking_page(sched),
                lambda: page_gone(public, url, SLUG, page_configured),
                lambda: restore_booking_page(d1, page_owner, page_snapshot),
                lambda: verify_no_residue(cal, d1, booking_ids, event_ids, cal_from, cal_to),
            ],
            cleaned=cleaned, not_cleaned=not_cleaned,
        )
        print_cleanup_summary(cleaned, not_cleaned)

        sched.close()
        cal.close()
        public.close()
    return not_cleaned


# =============================================================================
# --mode decline: booking-page decline auto-cancel (docs/runbook.md §M)
# =============================================================================

DECLINE_SLUG = "smoke-book-decline"
ATTENDEE_BOOKER_NAME = "Booking Decline Smoke Attendee"
ATTENDEE_PHONE = "+61 4 1111 2222"
# The claimed slot's start has to stay in the FUTURE through detection
# (webhook/change-notification push latency), the forced sweep's wrangler
# boot, and the (env-shortened) grace period — a few minutes, worst case.
# min_notice=0 (as base mode uses) can return a slot starting momentarily,
# which the sweep's own future-start check would then treat as "already
# started" and abort instead of cancel. Base mode is intentionally left
# alone — it never waits this long between claiming and checking.
DECLINE_MIN_NOTICE_MINUTES = 90

# The webhook-side detection stamp (Card C) fires off a real push
# notification reaching the OWNER's calendar (a Google push channel or a
# Graph change notification, depending on provider) after the attendee's
# RSVP change propagates — not instant. Generous but bounded.
CANCEL_PENDING_POLL_TIMEOUT_S = 180.0
CANCEL_PENDING_POLL_INTERVAL_S = 5.0
# Email delivery (Gmail or Graph Sent Items, depending on provider) is async
# relative to the worker's own HTTP response.
EMAIL_POLL_TIMEOUT_S = 90.0
EMAIL_POLL_INTERVAL_S = 5.0
# Must match BOOKING_DECLINE_GRACE_MINUTES under every smoke env's vars in
# worker/wrangler.toml ([env.dev]): the sweep applies the grace cutoff
# ITSELF (listCancelPendingDue only returns rows with cancel_pending_at <=
# now - grace), so force-firing the cron does not bypass it — the harness has
# to wait the stamp out first (seconds_until_sweep_due) or the forced fire
# finds zero due rows and D8 times out.
SMOKE_GRACE_MINUTES = 1
# Covers clock skew between the worker's stamp and this machine's clock.
SWEEP_DUE_BUFFER_S = 10.0
# D9: the attendee's copy of a deleted event (sendUpdates=all) follows within
# this; Graph applies the cancellation to the attendee's mailbox async.
ATTENDEE_COPY_TIMEOUT_S = 90.0


def classify_forced_sweep(problems: list[str], summary: dict | None, row_status_after: str | None) -> str:
    """D7 (A5): "pass" when the forced run's summary checks out; "skip" when
    it saw nothing because the target env's real */5 cron already swept the
    row (checked == 0 and the row is cancelled): a loud SKIP, never a PASS;
    otherwise "fail"."""
    if not problems:
        return "pass"
    if summary is not None and summary.get("checked") == 0 and row_status_after == "cancelled":
        return "skip"
    return "fail"


def seconds_until_sweep_due(
    cancel_pending_at_iso: str, now_epoch: float,
    grace_minutes: int, buffer_s: float = SWEEP_DUE_BUFFER_S,
) -> float:
    """Seconds to wait before a force-fired sweep will consider the stamp due."""
    stamp = datetime.fromisoformat(
        cancel_pending_at_iso.replace("Z", "+00:00")
    ).timestamp()
    return max(0.0, stamp + grace_minutes * 60.0 + buffer_s - now_epoch)


def wait_out_grace(due_wait: float, origin: str, *, sleep=time.sleep, jump=None) -> str | None:
    """D7: lets the decline stamp age past the grace before the forced sweep.
    Live: a real sleep. SMOKE_TARGET=local: a K1 clock jump of the same
    length (bin/_local_clock.jump moves the fake, the worker and this
    process), so the run spends no wall time. Returns what it did, or None
    when the stamp is already due."""
    if due_wait <= 0:
        return None
    if _smoke_lib.is_local_target():
        advance_ms = math.ceil(due_wait * 1000)
        (jump or _local_clock.jump)(origin, advance_ms=advance_ms)
        return f"jumped the local clock {advance_ms / 1000:.1f}s past the {SMOKE_GRACE_MINUTES}-min grace"
    sleep(due_wait)
    return f"waiting {due_wait:.0f}s for the {SMOKE_GRACE_MINUTES}-min grace to elapse"


def _booking_row(d1: "_smoke_lib.DevD1", booking_id: str) -> dict | None:
    rows = d1.query(f"SELECT * FROM bookings WHERE id = {sql_str(booking_id)}")
    return rows[0] if rows else None


def wait_for_booking_row(
    d1: "_smoke_lib.DevD1", booking_id: str, predicate, description: str,
    timeout: float, interval: float = 5.0,
) -> dict:
    """Poll the `bookings` row for `booking_id` until `predicate(row)` is
    true. Returns the matching row. Raises AssertionError (with the
    last-seen row) on timeout."""
    deadline = time.monotonic() + timeout
    last_row: dict | None = None
    while time.monotonic() < deadline:
        last_row = _booking_row(d1, booking_id)
        if last_row is not None and predicate(last_row):
            return last_row
        time.sleep(interval)
    raise AssertionError(
        f"timed out after {timeout:.0f}s waiting for {description} on "
        f"booking {booking_id}; last row seen: {last_row!r}"
    )


def gmail_sent_query(to_email: str, subject_substring: str, after_epoch: int) -> str:
    """Gmail search-syntax query for a message the OWNER's own Gmail account
    sent (both decline-cancel emails are sent FROM the owner's account —
    booking-decline-sweep.ts builds its NotificationProvider off the owner
    subject for both the booker and the owner recipient, so both land in the
    OWNER's Sent folder — same infra bin/poll-smoke.py's mailbox read relies
    on, just read from Sent instead of inferred from it) to `to_email`,
    subject containing `subject_substring`, at/after `after_epoch` (unix
    seconds, same convention as poll-smoke's gmail_query)."""
    return f'in:sent to:{to_email} subject:"{subject_substring}" after:{after_epoch}'


def graph_sent_matches(messages: list[dict], to_email: str, subject_substring: str) -> bool:
    """True if any Graph message resource (as returned by
    _smoke_lib.GraphMailClient.list_sent_since, which filters only on
    sentDateTime server-side) has `subject_substring` in its subject and
    `to_email` among its toRecipients — the client-side half of the match,
    mirroring poll-smoke's GraphReader split (Graph rejects filtering and
    sorting on different properties, so recipient/subject matching happens
    here instead of server-side). Recipient match is case-insensitive
    (Exchange returns addresses as the directory has them); subject is a
    plain substring match, like the Gmail query's subject:"..."."""
    target = to_email.casefold()
    for m in messages:
        subject = m.get("subject") or ""
        if subject_substring not in subject:
            continue
        recipients = {
            ((r.get("emailAddress") or {}).get("address") or "").casefold()
            for r in (m.get("toRecipients") or [])
        }
        if target in recipients:
            return True
    return False


class SentMessage(NamedTuple):
    """One message read back from the owner's Sent folder: subject and its
    decoded text parts as (mime_type, text)."""
    subject: str
    bodies: list[tuple[str, str]]


class GmailSentReader:
    """Wraps _smoke_lib.GmailClient behind the find_sent_messages(to_email,
    subject_substring, after_epoch) protocol shared with GraphSentReader —
    gmail_sent_query does the recipient/subject match server-side."""

    def __init__(self, client: "_smoke_lib.GmailClient"):
        self._client = client

    def find_sent_messages(self, to_email: str, subject_substring: str, after_epoch: int) -> list["SentMessage"]:
        """The matching messages in full: subject header + every decoded
        text/* part (decode_message_bodies)."""
        out: list[SentMessage] = []
        for stub in self._client.list_messages(gmail_sent_query(to_email, subject_substring, after_epoch)):
            full = self._client.get_message(stub["id"])
            headers = (full.get("payload") or {}).get("headers") or []
            subject = next((h.get("value") or "" for h in headers if (h.get("name") or "").lower() == "subject"), "")
            out.append(SentMessage(subject=subject, bodies=decode_message_bodies(full)))
        return out

    def close(self) -> None:
        self._client.close()


class GraphSentReader:
    """Wraps _smoke_lib.GraphMailClient behind the same find_sent_messages
    protocol. list_sent_since filters only on sentDateTime server-side;
    graph_sent_matches does the recipient/subject match client-side — same
    division of labour as GmailSentReader, opposite property."""

    def __init__(self, client: "_smoke_lib.GraphMailClient"):
        self._client = client

    def find_sent_messages(self, to_email: str, subject_substring: str, after_epoch: int) -> list["SentMessage"]:
        """The matching messages in full: Graph's subject + its one native
        body (HTML for the worker's mail; see GraphMailClient)."""
        out: list[SentMessage] = []
        for m in self._client.list_sent_since(after_epoch):
            if not graph_sent_matches([m], to_email, subject_substring):
                continue
            body = m.get("body") or {}
            mime = "text/html" if (body.get("contentType") or "").lower() == "html" else "text/plain"
            out.append(SentMessage(subject=m.get("subject") or "", bodies=[(mime, body.get("content") or "")]))
        return out

    def close(self) -> None:
        self._client.close()


def make_sent_reader(scheduler: "_smoke_lib.SchedulerClient", provider: str):
    """GmailSentReader (Google) or GraphSentReader (Microsoft) — the decline
    mode's owner-Sent-folder provider factory, mirroring
    _smoke_lib.make_calendar_client / poll-smoke's make_mail_reader."""
    if provider == "google":
        return GmailSentReader(GmailClient(scheduler))
    if provider == "microsoft":
        return GraphSentReader(GraphMailClient(scheduler))
    raise ValueError(f"unknown mail provider {provider!r}; expected one of {_smoke_lib.PROVIDERS}")


def wait_for_sent_messages(
    reader, to_email: str, subject_substring: str, after_epoch: int, label: str,
    timeout: float = EMAIL_POLL_TIMEOUT_S, interval: float = EMAIL_POLL_INTERVAL_S,
) -> list[SentMessage]:
    """Poll reader.find_sent_messages until at least one message matches;
    return them (newest first on Graph, Gmail's order on Google)."""
    deadline = time.monotonic() + timeout
    while True:
        found = reader.find_sent_messages(to_email, subject_substring, after_epoch)
        if found:
            return found
        if time.monotonic() >= deadline:
            raise AssertionError(
                f"{label} email not found within {timeout:.0f}s "
                f"(to={to_email!r}, subject contains {subject_substring!r})"
            )
        time.sleep(interval)


def _claim_decline_slot(
    public: httpx.Client, url: str, slug: str, start: str, name: str, email: str,
) -> httpx.Response:
    return public.post(f"{url}/book/{slug}", json={
        "start": start,
        "duration_minutes": 30,
        "name": name,
        "email": email,
        "location_kind": "phone",
        "location_detail": ATTENDEE_PHONE,
        "turnstile_token": DUMMY_TURNSTILE_TOKEN,
    })


def _decline_invite(organiser_cal, attendee_cal, event_id: str, self_email: str) -> None:
    """Thin wrapper over the shared, provider-neutral `rsvp_as_attendee`
    (bin/_smoke_lib.py), pinned to response='declined' for this file's D5
    and abort-path decline steps. Provider-neutral (2026-09-17 review fix):
    the harness used to call rsvp_invite directly, which is Google-only (it
    builds a Google REST URL off attendee_cal.BASE/_calendar_id and PATCHes a
    Google attendees array) — AttributeError on a GraphCalendarClient, and
    Graph gives each attendee's copy a DIFFERENT event id from the
    organiser's anyway, so the organiser's id wouldn't even locate the right
    copy there. rsvp_as_attendee resolves whichever identifier attendee_cal's
    provider needs without this call site branching on provider itself —
    same shape as bin/meeting-smoke.py's accept_invite."""
    rsvp_as_attendee(organiser_cal, attendee_cal, event_id, self_email, "declined")


def _accept_invite(organiser_cal, attendee_cal, event_id: str, self_email: str) -> None:
    """Thin wrapper over the shared `rsvp_as_attendee`, pinned to
    response='accepted' for the abort path's re-accept step."""
    rsvp_as_attendee(organiser_cal, attendee_cal, event_id, self_email, "accepted")


def run_decline_mode(provider: str, wrangler_env: str) -> list[str]:
    """Decline-triggered auto-cancel smoke (docs/runbook.md §M). See the
    module docstring's "--mode decline" section for the full flow and env
    requirements. Returns what cleanup could NOT clean."""
    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    assert_url_matches_env(url, wrangler_env)
    refuse_workers_dev_target(url)
    db_id = req("D1_DATABASE_ID")
    assert_smoke_db(db_id, wrangler_env)
    real_secret = real_turnstile_secret(wrangler_env)
    owner_ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    attendee_ident = Identity(
        scheduler_url=url,
        bearer=req("C_BEARER"),
        refresh_token=req("C_REFRESH"),
        expected_email=req("C_EXPECTED_EMAIL"),
        client_id=os.environ.get("C_CLIENT_ID", "smoke-cli"),
    )
    attendee_email = attendee_ident.expected_email

    owner_sched = SchedulerClient(owner_ident)
    preflight_whoami(owner_sched, owner_ident.expected_email, provider, "A")
    attendee_sched = SchedulerClient(attendee_ident)
    # If C's preflight fails, owner_sched must not leak: preflight_whoami
    # already closes attendee_sched itself on this failure path, but it has
    # no way to know about owner_sched (already-successful A), so this
    # caller closes it explicitly before re-raising.
    try:
        preflight_whoami(attendee_sched, attendee_ident.expected_email, provider, "C")
    except SystemExit:
        owner_sched.close()
        raise

    owner_cal = make_calendar_client(owner_sched, provider)
    owner_mail = make_sent_reader(owner_sched, provider)
    attendee_cal = make_calendar_client(attendee_sched, provider)
    repo_root = Path(__file__).resolve().parent.parent
    public = _smoke_lib.http_client(timeout=30.0)
    d1 = DevD1(repo_root=repo_root, env_name=wrangler_env)
    page_owner = booking_owner_subject(owner_sched)
    page_snapshot = snapshot_booking_page(d1, page_owner)

    run_start_epoch = int(time.time())
    booking_id: str | None = None
    google_event_id: str | None = None
    abort_booking_id: str | None = None
    abort_google_event_id: str | None = None
    page_configured = False
    cleaned: list[str] = []
    not_cleaned: list[str] = []
    probe_body = unoffered_probe_body(ATTENDEE_BOOKER_NAME, attendee_email)
    try:
        install_turnstile_secret(repo_root, TEST_TURNSTILE_SECRET, wrangler_env)
        print(turnstile_setup_line())

        # D1 — configure the page (same shape as B1, but a distinct slug —
        # for keeping this mode's rows/events identifiable, NOT for
        # concurrency: config_booking_page is one row per owner_subject, so
        # a concurrently-run --mode base would still overwrite this PUT
        # wholesale, 404-ing whichever mode ran first. Don't run base and
        # decline modes at the same time against the same owner — see
        # docs/runbook.md §M).
        r = owner_sched.request("PUT", "/v1/booking-page", json={
            "slug": DECLINE_SLUG,
            "enabled": True,
            "durations_minutes": [30],
            "min_notice_minutes": DECLINE_MIN_NOTICE_MINUTES,
            "horizon_days": 14,
            "bookable_over_movable_meetings": False,
            "location": {"modes": [{"kind": "phone"}]},
        })
        assert r.status_code == 200, f"D1: configure booking page: {r.status_code} {r.text[:500]!r}"
        page_configured = True
        # Both cancellation notices render the slot in the owner's tz.
        r = owner_sched.request("GET", "/v1/timezone")
        assert r.status_code == 200, f"D1: GET /v1/timezone: {r.status_code} {r.text[:300]!r}"
        owner_tz = r.json()["tz"]
        print(f"D1 PASS — booking page configured (slug={DECLINE_SLUG}); owner tz {owner_tz}")

        # Probe with an unoffered kind ("meet" — this page only offers
        # "phone"), same shape as base mode's B4: Turnstile is checked first
        # and `locationForEvent` rejects the kind with 400 before any
        # D1/calendar work, so polling this in a loop is cheap and never
        # touches computeAvailability or the rate limiters (unlike probing
        # with a real, offered kind would).
        waited = wait_for_turnstile_swap(
            probe=lambda: _probe_status(public, url, DECLINE_SLUG, probe_body),
            sleep=time.sleep,
            deadline_s=TURNSTILE_SWAP_TIMEOUT_SECONDS,
        )
        if waited:
            print(f"SETUP — waited {waited:.0f}s for the TURNSTILE_SECRET swap to reach the edge")

        def next_slot() -> str:
            r = public.get(f"{url}/book/{DECLINE_SLUG}/slots", params={"duration": 30})
            assert r.status_code == 200, f"D2: GET slots: {r.status_code} {r.text[:500]!r}"
            slots = r.json().get("slots") or []
            assert slots, f"D2: no bookable slots offered: {r.text[:500]!r}"
            return slots[0]

        # D2/D3 — the attendee claims a slot with their own real email, so
        # its notification delivery — and its RSVP — are both real.
        first_slot = next_slot()
        r = _claim_decline_slot(public, url, DECLINE_SLUG, first_slot, ATTENDEE_BOOKER_NAME, attendee_email)
        assert r.status_code == 201, f"D3: claim slot: {r.status_code} {r.text[:500]!r}"
        booking_id = r.json().get("booking_id")
        assert booking_id, f"D3: no booking_id in response: {r.text[:500]!r}"
        print(f"D3 PASS — claimed {first_slot} as booking {booking_id} for {attendee_email}")

        # D4 — wait for the claim to confirm (calendar write + confirmBooking)
        # and capture the real google_event_id, plus its iCalUID: on Graph
        # the attendee's copy shares only that (D9 looks it up by it).
        row = wait_for_booking_row(
            d1, booking_id, lambda r: r.get("status") == "confirmed",
            "status='confirmed'", timeout=60.0, interval=3.0,
        )
        google_event_id = row["google_event_id"]
        assert google_event_id, f"D4: confirmed row has no google_event_id: {row!r}"
        ical_uid = owner_cal.get_event_icaluid(google_event_id)
        print(f"D4 PASS — booking confirmed, calendar event {google_event_id}")

        # D5 — decline on the ATTENDEE's own copy of the event.
        _decline_invite(owner_cal, attendee_cal, google_event_id, attendee_email)
        print(f"D5 PASS — {attendee_email} declined the invite")

        # D6 — the webhook-side detector (booking/decline-cancel.ts) stamps
        # cancel_pending_at once the provider's push/change notification
        # reaches the owner's calendar and runWebhookReplan sees the decline.
        stamped = wait_for_booking_row(
            d1, booking_id, lambda r: r.get("cancel_pending_at") is not None,
            "cancel_pending_at stamped (webhook detection)",
            timeout=CANCEL_PENDING_POLL_TIMEOUT_S, interval=CANCEL_PENDING_POLL_INTERVAL_S,
        )
        print("D6 PASS — cancel_pending_at stamped")

        # D7 — force the */5 * * * * sweep so this run doesn't have to wait
        # for the real cron's own cadence. Forcing does NOT bypass the grace
        # cutoff (the sweep computes due-ness itself), so wait the stamp out
        # first — with the target env's 1-minute grace this is at most ~70s
        # live; locally wait_out_grace jumps the virtual clock instead.
        # Then read the forced run's own summary line: it, not the row, is
        # the evidence that THIS sweep did the work.
        due_wait = seconds_until_sweep_due(
            stamped["cancel_pending_at"], time.time(), SMOKE_GRACE_MINUTES,
        )
        waited = wait_out_grace(due_wait, url)
        if waited:
            print(f"D7 — {waited}")
        before = _booking_row(d1, booking_id) or {}
        if before.get("status") == "cancelled":
            print("D7 SKIP — the real */5 * * * * cron swept the row before the forced run; the forced "
                  "sweep was not fired, so there is no summary to check (D8-D10 still check the outcome)")
        else:
            resp, log_path = force_scheduled_cron(repo_root, "*/5 * * * *", wrangler_env=wrangler_env, await_event=SWEEP_EVENT)
            assert resp.status_code == 200, (
                f"D7: /__scheduled?cron=*/5+*+*+*+*: {resp.status_code} {resp.text[:500]!r} (log {log_path})"
            )
            problems, note, summary = check_sweep_log(log_path.read_text(errors="replace"))
            after = (_booking_row(d1, booking_id) or {}).get("status")
            verdict = classify_forced_sweep(problems, summary, after)
            if note:
                print(f"NOTE: D7 {note}")
            if verdict == "skip":
                print(f"D7 SKIP — the real */5 * * * * cron swept the row while wrangler booted; the forced "
                      f"run's summary {summary!r} carries no evidence (log {log_path})")
            else:
                assert verdict == "pass", f"D7: forced sweep summary {summary!r}: {problems} (log {log_path})"
                print(f"D7 PASS — forced the booking-decline sweep: {summary!r}, no booking failed line")
            log_path.unlink(missing_ok=True)

        # D8 — the sweep re-verified (still all-declined, still future),
        # deleted the event, and CAS'd the row to 'cancelled'.
        wait_for_booking_row(
            d1, booking_id, lambda r: r.get("status") == "cancelled",
            "status='cancelled'", timeout=30.0, interval=3.0,
        )
        print("D8 PASS — booking row cancelled")

        window = (
            (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(),
            (datetime.now(timezone.utc) + timedelta(days=15)).isoformat(),
        )
        events = owner_cal.list_events(*window)
        assert not any(e.get("id") == google_event_id for e in events), (
            f"D9: calendar event {google_event_id} still present after the sweep"
        )
        # The sweep deletes with sendUpdates=all, so the attendee's own copy
        # goes too (Google: gone or status cancelled; Graph: isCancelled).
        deadline = time.monotonic() + ATTENDEE_COPY_TIMEOUT_S
        while True:
            live = attendee_live_copies(attendee_cal.list_events(*window), google_event_id, ical_uid)
            if not live or time.monotonic() >= deadline:
                break
            time.sleep(EMAIL_POLL_INTERVAL_S)
        assert not live, (
            f"D9: the attendee's copy is still live {ATTENDEE_COPY_TIMEOUT_S:.0f}s after the sweep: "
            f"{[(e.get('id'), e.get('status')) for e in live]}"
        )
        print("D9 PASS — calendar event deleted; the attendee's copy is gone or cancelled")

        # D10 — both notification emails landed in the OWNER's Sent folder/
        # Sent Items (both are sent from the owner's own mailbox — Gmail on
        # Google, Graph Sent Items on Microsoft), with the exact subject and
        # the slot rendered in the owner's tz.
        when = expected_slot_time(first_slot, owner_tz)
        booker_subject = f"Cancelled: your {when} booking"
        msgs = wait_for_sent_messages(
            owner_mail, attendee_email, "Cancelled: your", run_start_epoch, "booker cancellation",
        )
        results = [
            mail_problems(m.subject, m.bodies, expected_subject=booker_subject,
                          must_contain=(f"{url}/book/{DECLINE_SLUG}",))
            for m in msgs
        ]
        assert any(not p for p in results), f"D10a: booker cancellation email wrong: {results}"
        print(f"D10a PASS — booker cancellation email {booker_subject!r} with the rebook link "
              f"found in owner's Sent folder")
        owner_subject = f"Booking cancelled: {ATTENDEE_BOOKER_NAME} declined"
        msgs = wait_for_sent_messages(
            owner_mail, owner_ident.expected_email, owner_subject, run_start_epoch, "owner heads-up",
        )
        results = [
            mail_problems(m.subject, m.bodies, expected_subject=owner_subject, must_contain=(when,))
            for m in msgs
        ]
        assert any(not p for p in results), f"D10b: owner heads-up email wrong: {results}"
        print(f"D10b PASS — owner heads-up email {owner_subject!r} naming {when} found in owner's Sent folder")
        print("DECLINE PASS")

        # --- Abort path: decline, then re-accept before the (dev-shortened)
        # grace elapses. A second, independent booking so the already-fired
        # cancellation above can't interfere. ---
        second_slot = next_slot()
        r = _claim_decline_slot(public, url, DECLINE_SLUG, second_slot, ATTENDEE_BOOKER_NAME, attendee_email)
        assert r.status_code == 201, f"A1: claim slot: {r.status_code} {r.text[:500]!r}"
        abort_booking_id = r.json().get("booking_id")
        assert abort_booking_id, f"A1: no booking_id in response: {r.text[:500]!r}"
        print(f"A1 PASS — claimed {second_slot} as booking {abort_booking_id}")

        row = wait_for_booking_row(
            d1, abort_booking_id, lambda r: r.get("status") == "confirmed",
            "status='confirmed'", timeout=60.0, interval=3.0,
        )
        abort_google_event_id = row["google_event_id"]
        assert abort_google_event_id, f"A1: confirmed row has no google_event_id: {row!r}"

        # The target env's REAL */5 * * * * cron is live too. Decline just
        # past one of its ticks, so the stamp (push latency), the 1-minute
        # grace and the re-accept's clear all fit before the next tick, ~4
        # minutes on. With that margin, a row the real cron cancels is a
        # real failure, not the race.
        align = abort_window_wait(time.time())
        if align > 0:
            print(f"A2 — waiting {align:.0f}s to decline just past a */5 tick")
            time.sleep(align)
        _decline_invite(owner_cal, attendee_cal, abort_google_event_id, attendee_email)
        wait_for_booking_row(
            d1, abort_booking_id, lambda r: r.get("cancel_pending_at") is not None,
            "cancel_pending_at stamped (webhook detection)",
            timeout=CANCEL_PENDING_POLL_TIMEOUT_S, interval=CANCEL_PENDING_POLL_INTERVAL_S,
        )
        if a2_forces_the_sweep():
            # No natural */5 tick locally: run the sweep now, inside the
            # grace, so A3 below proves it left the not-yet-due row alone.
            resp, log_path = force_scheduled_cron(repo_root, "*/5 * * * *", wrangler_env=wrangler_env, await_event=SWEEP_EVENT)
            assert resp.status_code == 200, (
                f"A2: forced */5 sweep: {resp.status_code} {resp.text[:500]!r} (log {log_path})"
            )
            _, _, summary = check_sweep_log(log_path.read_text(errors="replace"))
            problems = in_grace_sweep_problems(summary, _booking_row(d1, abort_booking_id))
            assert not problems, f"A2: in-grace sweep {summary!r}: {problems} (log {log_path})"
            log_path.unlink(missing_ok=True)
            print(f"A2 — forced the */5 sweep inside the grace (no real cron runs locally): {summary!r}, "
                  f"row still confirmed and stamped")
        print("A2 PASS — declined and cancel_pending_at stamped")

        # Locally on Microsoft the declined copy is gone (Exchange semantics,
        # reaccept_skip_reason): A3/A4 are a recorded SKIP, never a pass.
        skip = reaccept_skip_reason(provider)
        if skip is not None:
            print(f"A3 SKIP — {skip}")
            print(f"A4 SKIP — {skip}")
            print("no failures; 2 step(s) SKIPPED")
        else:
            # Re-accept promptly — the whole point is to beat the grace period.
            # Wait for EITHER outcome (a cancelled row never clears
            # cancel_pending_at, so waiting for NULL alone would hang for the
            # full timeout), then fail on the cancelled one.
            _accept_invite(owner_cal, attendee_cal, abort_google_event_id, attendee_email)
            row = wait_for_booking_row(
                d1, abort_booking_id,
                lambda r: r.get("cancel_pending_at") is None or r.get("status") == "cancelled",
                "cancel_pending_at cleared (un-decline abort) OR row cancelled",
                timeout=CANCEL_PENDING_POLL_TIMEOUT_S, interval=CANCEL_PENDING_POLL_INTERVAL_S,
            )
            assert row.get("status") != "cancelled", (
                f"A3: the abort-path booking was cancelled although it was re-accepted within the "
                f"grace, with ~4 minutes to the next real */5 tick: {row!r}"
            )
            print("A3 PASS — re-accepted; cancel_pending_at cleared")
            assert row.get("status") == "confirmed", (
                f"A4: abort-path booking is not 'confirmed': {row!r}"
            )
            events = owner_cal.list_events(*window)
            assert any(e.get("id") == abort_google_event_id for e in events), (
                f"A4: abort-path calendar event {abort_google_event_id} is missing "
                f"despite the row reading 'confirmed'"
            )
            print("A4 PASS — abort path held: event survives, row still confirmed")
            print("ALL PASS")
    finally:
        booking_ids = [b for b in (booking_id, abort_booking_id) if b]
        event_ids = {e for e in (google_event_id, abort_google_event_id) if e}
        cal_from = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        cal_to = (datetime.now(timezone.utc) + timedelta(days=16)).isoformat()
        deleted_events: set[str] = set()
        run_cleanup(
            restore=lambda: restore_turnstile_secret(
                repo_root, real_secret, cleaned, not_cleaned, wrangler_env
            ),
            verify_restore=(
                (lambda: wait_for_turnstile_restore(
                    probe=lambda: _probe_status(public, url, DECLINE_SLUG, probe_body),
                    sleep=time.sleep, deadline_s=TURNSTILE_SWAP_TIMEOUT_SECONDS,
                )) if page_configured else None
            ),
            steps=[
                lambda: delete_booking_events(owner_cal, booking_ids, event_ids, cal_from, cal_to, "decline-mode",
                                              deleted=deleted_events),
                lambda: delete_imported_meeting_rows(d1, page_owner, event_ids | deleted_events),
                lambda: delete_booking_rows(repo_root, booking_ids, wrangler_env),
                lambda: disable_booking_page(owner_sched),
                lambda: page_gone(public, url, DECLINE_SLUG, page_configured),
                lambda: restore_booking_page(d1, page_owner, page_snapshot),
                lambda: verify_no_residue(owner_cal, d1, booking_ids, event_ids, cal_from, cal_to),
            ],
            cleaned=cleaned, not_cleaned=not_cleaned,
        )
        print_cleanup_summary(cleaned, not_cleaned)

        owner_sched.close()
        owner_cal.close()
        owner_mail.close()
        attendee_sched.close()
        attendee_cal.close()
        public.close()
    return not_cleaned


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode", choices=["base", "decline"], default="base",
        help="'base' (default): B1-B10b full public-flow smoke. 'decline': "
             "decline-triggered auto-cancel smoke (docs/runbook.md §M).",
    )
    parser.add_argument(
        "--provider", choices=list(_smoke_lib.PROVIDERS),
        # `or "google"`, not a default= of the env value: SMOKE_PROVIDER=""
        # (a common shell artifact) would otherwise become argparse's literal
        # default and bypass `choices` (poll-smoke WP2 finding 6).
        default=os.environ.get("SMOKE_PROVIDER") or "google",
        help="Calendar provider A_BEARER was minted for (default: $SMOKE_PROVIDER "
             "or google). Picks the client the flow runs through and is checked "
             "against GET /v1/whoami in preflight, before the Turnstile secret "
             "is ever swapped.",
    )
    # SMOKE_TARGET=local: the only env is "local" (the launcher's stack), and
    # a deployed env named there is refused; live, "local" is not a choice.
    local = _smoke_lib.is_local_target()
    parser.add_argument(
        "--wrangler-env", dest="wrangler_env",
        choices=[_smoke_lib.SMOKE_TARGET_LOCAL] if local else list(WRANGLER_ENVS),
        default=_smoke_lib.SMOKE_TARGET_LOCAL if local else (os.environ.get("SMOKE_WRANGLER_ENV") or "dev"),
        help="Deployment to run against (default: $SMOKE_WRANGLER_ENV or dev). "
             "Picks the Turnstile secret restored in cleanup (TURNSTILE_SECRET_"
             "<ENV>) and pins the direct-D1 cleanup to that env's own database.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    # Line-buffer our own stdout: wrangler writes straight to the terminal while
    # this process's prints sit in a block buffer when piped, so the swap/restore
    # subprocess output otherwise lands ahead of the step lines that explain it —
    # and the wait below would show nothing at all until the run ended.
    sys.stdout.reconfigure(line_buffering=True)
    args = parse_args(argv)
    if args.mode == "decline":
        left = run_decline_mode(args.provider, args.wrangler_env)
    else:
        left = run_base_mode(args.provider, args.wrangler_env)
    # R4: a green run that left residue (or an unverified Turnstile restore)
    # is not a pass.
    if left:
        print(f"CLEANUP INCOMPLETE — {len(left)} item(s) not cleaned; exit 1")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
