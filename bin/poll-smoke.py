#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for the meeting-poll feature (scheduler-dev only).

Exercises the full poll lifecycle end to end against a deployed dev
environment: create -> invite -> paint -> the authenticated organiser status
page -> auto-book -> pinned import, plus the post-wave manual-nudge contract,
an unhappy (disjoint-paint -> needs_attention) path, and a hidden-invitee
variant (one invitee hides their name; asserts they're excluded from the
booked event's attendees). Structured like bin/booking-smoke.py /
bin/meeting-smoke.py: PEP 723 + uv, _smoke_lib's bearer/calendar clients,
secrets injected externally (`op run --env-file=.env -- uv run
bin/poll-smoke.py`), all output redirected to a file when run:

    op run --env-file=.env -- uv run bin/poll-smoke.py > /tmp/poll-smoke.out 2>&1

Written against the POST-WAVE-3 contract (this feature's stage-1 fan-out is
still landing across parallel worktrees as this harness is written):
  - manual nudge is valid on an OPEN poll only (409 invalid_status otherwise)
  - PUT /poll/:id/response's aggregate cells carry freeWho/ifNeededWho arrays
  - guest join returns 202 {sent:true} with no URL — NOT exercised here (the
    harness only ever needs per-invitee links, which guest join deliberately
    stopped returning)
  - the booked calendar event's attendees are the non-dropped, NON-HIDDEN
    invitees (hidden invitees get a private notice instead — HIDDEN mode
    reads it, ICS included)

2026-08-16 fix-pass contract (internal design notes, four bugs
fixed on top of the POST-WAVE-3 contract above; this harness now exercises
all four):
  - Card A: the status page's aggregate table renders availability as icon
    spans (av-free/av-ifneeded, a legend, a two-tier colspanned-date header)
    instead of literal "Free"/"If needed" text — hard-checked by the STATUS
    step once invitee A has painted.
  - Card B: a needs_attention (escalated) poll's grid UNLOCKS — GET/PUT
    /poll/:id/{grid,response} return the full payload, not {status:...}, and
    invitees can keep revising past the deadline. A save on a needs_attention
    poll never auto-books (that stays the organiser's manual
    resolveMeetingPoll{action:"book"} call) — exercised end to end by the
    UNHAPPY mode's extension (grid unlock -> overlapping revise -> held
    needs_attention -> nudge still refused -> organiser books via the API).
  - Card C: a guestLink:true poll never auto-books or escalates early, even
    once every named invitee is all-in with an overlapping paint — it waits
    for its deadline since a guest may still join. Exercised by the new
    GUESTWAIT mode (holds "open" across a window, no gcalEventId appears).
  - Card D: cancelling a poll now emails every non-dropped invitee a
    cancellation notice, and the cancel route is a real CAS: 409 on an
    already-booked poll (P7/UNHAPPY/HIDDEN/GUESTWAIT/EDIT's trailing
    cancels), 200-> cancelled on an open one (NUDGE, BOOKBEST-zero and
    EDIT-deadline's trailing cancels, each re-read and its mail counted).

bookBest add-on (docs/runbook.md §L "resolveMeetingPoll{action:'bookBest'}"):
resolveMeetingPoll{action:"bookBest"} books the best slot right now for
whoever has responded, pre-deadline, without the organiser picking a slot —
exercised by the new BOOKBEST mode: only invitee A responds (so her one
painted cell is the only qualifying candidate), bookBest books it and B (who
never responded) still lands on the event's attendee list; a second,
zero-response poll asserts the failure shape (400 no_responders, poll left
open — bookBest never escalates, unlike bookAtDeadline).

Card D add-on (internal design notes, `PATCH /v1/polls/{id}` /
`updateMeetingPoll` — `extendDeadline`/`dropInvitee` moved OUT of
`resolveMeetingPoll` outright, no aliases): exercised by the new EDIT mode.
Poll 1 covers the roster+location edit arm in one PATCH (add invitee C,
remove invitee B, change location meet -> in_person) — B's captured link
dies, A's untouched pre-PATCH link (same URL) keeps working, C's roster row
appears via getMeetingPoll, and the PATCH response itself already carries
the new location; A+C then paint an overlap to auto-book, and the booked
event is checked for the PATCHed location and B's exclusion from attendees.
Poll 2 covers the deadline arm in isolation (rotates EVERY non-dropped
invitee's token, unlike every other PATCH field) and the resolve-slimming
guard: `resolveMeetingPoll{action:"extendDeadline"}` and
`{action:"dropInvitee"}` now 400 `validation_failed` even when given a body
shaped exactly as the OLD (pre-slimming) schema required — proving the
action literal itself is gone from the union, not just that some other
required field was missing.

KNOWN GAP (T3, dev only, gated) — token relay is automated when the
organiser's OAuth token carries gmail.readonly: GOOGLE_GMAIL_READ_SCOPE_ENABLED
must be "true" on the target env AND identity A must have re-consented since
it went live (`./bin/mint-token.py --url https://scheduler-dev.… --client-id
smoke-cli` — same drill as calendar.freebusy/calendar.acls; see
docs/runbook.md §L). Precedence in resolve_token is env var FIRST — a
pre-supplied *_TOKEN is the operator's explicit intent and short-circuits
everything below it unconditionally, not merely "skips a prompt" — THEN the
mailbox, THEN the interactive prompt. When the mailbox path is live,
resolve_token polls the organiser's Sent folder (every poll email goes out
via the organiser's own gmail.send) and returns each invitee's CURRENT
personal link with no operator involved, including after a deadline change
re-issues it — but "newest matching message" is scoped to "sent at/after a not_before
watermark", not "newest overall": a mailbox with only a stale (pre-rotation)
match landed is treated as no match yet, not as a valid-but-old one, and each
call site that can invalidate its own token mid-run (the nudge step) passes
its own watermark rather than relying on the default (see resolve_token /
newest_matching_link / run_nudge_check docstrings — this replaced an earlier,
buggier version of this same feature that could hand back a token guaranteed
dead on arrival).

The mailbox path degrades gracefully rather than ever crashing a run: a 403
(scope missing) disables it immediately; any other Gmail/transport error is
retried within the poll and disables it on persistent failure; a poll that
times out with nothing ever matching ALSO disables it (once, not on every one
of the ~11 call sites — that would be ~16 minutes of dead time). "Disabled"
means every later resolve_token call in the run skips straight past the
mailbox to the interactive prompt: run attached to a terminal, watch for the
"waiting for <label>" prompts, and paste the token (or the whole link — see
extract_poll_token) copied out of the corresponding email once it arrives, or
pre-set the matching *_TOKEN env var to skip both the mailbox and the prompt
for that one call site. This is the same "some steps stay manual" trade-off
the task card itself makes for the nudge step's true-browser-render check.

Mail CONTENT is asserted too (smoke-assertion audit, 2026-11-07): the same
Sent-folder read counts, per exact To address and exact subject since a
watermark, every mail a step should cause — response-saved notices (and the
15-min debounce), the escalation, the hidden invitee's notice and its ICS,
the organiser's "You booked", cancellations (and none to a dropped invitee),
the EDIT PATCH's removal/invite (and nothing to the untouched invitee), and
"Deadline extended". The worker swallows every poll mail failure into
console.error, so these are the only proof a send happened. Each mail check
is its own `<STEP>-mail` line; with no mailbox reader (scope not granted, or
the relay disabled mid-run) it reports SKIP, never PASS, and the run never
prints ALL PASS.

Exit codes: 1 on any FAIL, and 1 when the steps passed but the CLEANUP block
lists anything NOT cleaned (always the case without D1_DATABASE_ID, whose
manual SQL is listed there); 2 when nothing ran or every step skipped;
otherwise 0 ("ALL PASS" only with no skips). The D1 wipe is re-read: no
[pollsmoke] polls, and none of this run's poll_invitees/bookings rows, left.

A true browser render of the grid (JS actually painting cells, not just the
static shell + asset check this script does) remains a separate manual step
— see internal design notes
"For T13" item 5.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL  (organiser identity)
  INVITEE_A_EMAIL, INVITEE_B_EMAIL                       (real, checkable mailboxes)
Optional:
  D1_DATABASE_ID  (must be the scheduler-dev id) — enables automatic D1
                   cleanup of the poll/poll_invitees/poll_responses rows
                   this harness creates (no DELETE endpoint exists for
                   those tables) and its re-read; without it, cleanup prints
                   the manual SQL (and the run exits 1 on that residue), and
                   UNHAPPY-escalated (polls.escalated_at) reports SKIP.
  INVITEE_A_TOKEN, INVITEE_B_TOKEN, NUDGE_INVITEE_EMAIL, NUDGE_OLD_TOKEN, NUDGE_TOKEN,
  UNHAPPY_A_TOKEN, UNHAPPY_B_TOKEN, HIDDEN_A_TOKEN, HIDDEN_B_TOKEN,
  GUESTWAIT_A_TOKEN, GUESTWAIT_B_TOKEN, BOOKBEST_A_TOKEN (skip the matching prompt)
  EDIT_A_TOKEN, EDIT_B_TOKEN, EDIT_C_TOKEN, EDIT_D_TOKEN, EDIT_D2_TOKEN (skip the matching
                   prompt); EDIT_C_EMAIL (override invitee C's mailbox — see
                   edit_invitee_c_email's docstring for the default '+' tag)
  POLL_SMOKE_ALLOW_ANY_DAY=true  (bypass the Mon-Thu gate — see is_run_day_ok)

Weekend caveat: like bin/regression-smoke.py's L6, this harness assumes
Mon-Fri business-hours availability exists ahead in the week; run Mon-Thu
(refuses otherwise unless POLL_SMOKE_ALLOW_ANY_DAY=true).

Microsoft organiser (WP2, internal design notes): pass
--provider microsoft (or set SMOKE_PROVIDER=microsoft) to run the ORGANISER
identity (A) against a Microsoft account — its calendar reads/writes go
through Graph (_smoke_lib.GraphCalendarClient) and its poll-mail relay reads
Sent Items through Graph (GraphReader/GraphMailClient) instead of Gmail.
Invitee mailboxes (INVITEE_A_EMAIL/INVITEE_B_EMAIL) are ALWAYS Gmail —
providers are never mixed on the invitee side, only the organiser's. This
needs MICROSOFT_MAIL_READ_SCOPE_ENABLED="true" on the target env (the
Microsoft analogue of GOOGLE_GMAIL_READ_SCOPE_ENABLED) AND identity A
re-consented since it went live (same drill as
GOOGLE_GMAIL_READ_SCOPE_ENABLED — re-mint with `./bin/mint-token.py
--provider microsoft --url … --client-id smoke-cli`); without the scope, the
mailbox path 403s once and falls back to the interactive-prompt relay for
the rest of the run, same graceful degradation as Google. A new preflight
GET /v1/whoami checks A_BEARER's email against A_EXPECTED_EMAIL always, and
— once the target worker's whoami route carries the additive `provider`
field (WP0 of internal design notes) — also confirms
A_BEARER actually belongs to the provider named by --provider, so a
Google bearer run under --provider microsoft fails in the first second
rather than twenty minutes in against a confusing Graph 401. Against a
worker predating that field, the provider half is skipped (not failed) and
a one-line stderr warning says so. EDIT mode's
Poll-1 create location kind is 'phone' (not 'meet') on Microsoft: Graph's
addMeet path 400s on a personal Microsoft account without a Teams license
(see edit_create_location). Known cosmetic gap: organiser-side poll mail
arrives from the MSA's outlook_<hex>@outlook.com proxy alias rather than
its real address (runbook §O open item) — invitee mailboxes still receive
it correctly, and the harness reads the organiser's own Sent Items, so this
never affects what's asserted.
"""

from __future__ import annotations

import argparse
import base64
import email.utils
import html
import importlib.util
import json
import os
import re
import sys
import time as _time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable
from urllib.parse import urlparse, parse_qs, unquote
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
CalendarClient = _smoke_lib.CalendarClient
GraphCalendarClient = _smoke_lib.GraphCalendarClient
make_calendar_client = _smoke_lib.make_calendar_client
GmailClient = _smoke_lib.GmailClient
GraphMailClient = _smoke_lib.GraphMailClient
MailScopeError = _smoke_lib.MailScopeError
GmailScopeError = _smoke_lib.GmailScopeError  # provider-neutral alias of MailScopeError
DevD1 = _smoke_lib.DevD1
sql_str = _smoke_lib.sql_str

# Duck-typed alias for the run_* functions' `cal` parameter: either calendar
# client exposes the same verbs (list_events/create_event/delete_event/...),
# normalised to Google's wire shape by GraphCalendarClient — see
# _smoke_lib.normalize_graph_event. Level code never branches on provider.
CalendarLike = CalendarClient | GraphCalendarClient

# =============================================================================
# Constants
# =============================================================================

DEV_DB_ID = _smoke_lib.DEV_DB_ID     # scheduler-dev
PROD_DB_ID = _smoke_lib.PROD_DB_ID   # scheduler (prod) — NEVER

# Title prefix for every poll this harness creates. Title-based sledgehammer
# match (poll_title_is_harness), same idiom as reset-smoke-env.py's
# "[regsmoke" catch-all — polls have no source/external_id column to key a
# lineage match on, so the title prefix IS the lineage here.
HARNESS_TITLE_PREFIX = "[pollsmoke]"

CLIENT_ASSET_RE = re.compile(r'src="(/poll/_static/poll\.[0-9a-f]+\.js)"')


# =============================================================================
# Dev/prod guards
# =============================================================================

# URL guard and required-env helper come from _smoke_lib — the canonical
# definitions (guarded by bin/test_smoke_lib_guards.py). A local copy here
# previously drifted: it was fail-open on prod's own workers.dev subdomain
# (see bin/test_poll_smoke_guard.py).
assert_dev_url = _smoke_lib.assert_dev_url
req = _smoke_lib.req


# The shared db guard (prod hard-denied) since 2026-09-02: the [pollsmoke]
# cleanup routes through the env-aware d1_for_db_id, so a run only ever
# wipes its own env's rows. Cross-checked against SCHEDULER_URL by
# assert_env_consistent. Pinned by bin/test_poll_smoke_guard.py.
assert_dev_db = _smoke_lib.assert_dev_db
assert_env_consistent = _smoke_lib.assert_env_consistent
d1_for_db_id = _smoke_lib.d1_for_db_id


def wrangler_env_for(url: str, db_id: str | None) -> str:
    """Which [env.<name>] wrangler block this run targets — an explicit
    SMOKE_WRANGLER_ENV (the runner sets it as part of the target triple) must
    match the URL's host and be a smoke env that owns the db id
    (_smoke_lib.smoke_wrangler_env, INF-02); else the db id's own env; else
    dev."""
    explicit = os.environ.get("SMOKE_WRANGLER_ENV")
    if explicit:
        _smoke_lib.assert_url_matches_env(url, explicit)
        return _smoke_lib.smoke_wrangler_env(db_id)
    if db_id:
        return d1_for_db_id(db_id, Path(__file__).resolve().parent.parent).env_name
    return "dev"


# =============================================================================
# Pure decision logic (guarded by bin/test_poll_smoke_predicate.py)
# =============================================================================


def is_run_day_ok(today: date) -> bool:
    """Mon-Thu only, mirrors bin/regression-smoke.py's L6 weekend caveat: the
    default poll range (poll_range) starts tomorrow — BOOKBEST's own range
    (bookbest_poll_range) starts further out (+3d) — and the grid needs
    several forward business days of availability to offer a meaningful set
    of paintable cells."""
    return today.weekday() in (0, 1, 2, 3)


def poll_title_is_harness(title: object) -> bool:
    """True iff `title` is a harness-created poll's title. Prefix match ONLY
    at the start (never mid-string — a poll that merely mentions "[pollsmoke]"
    in a forwarded/quoted title must not be swept up, same false-positive
    concern as regression-smoke's title-prefix catch-all)."""
    return isinstance(title, str) and title.startswith(HARNESS_TITLE_PREFIX)


def task_is_pollsmoke_meeting_import(task: dict, event_ids: set[str]) -> bool:
    """True iff `task` is a `context:"meeting"` row imported FOR one of this
    harness's booked poll events: source.kind == "meeting" AND
    source.external_id (the Google event id, per meetings/sync.ts) is one of
    `event_ids`. Used both for P6's assertion and as a cleanup safety net
    (harmless no-op today — see poll-smoke.py's P6 comment on why no such row
    is expected to exist yet)."""
    src = task.get("source") or {}
    return src.get("kind") == "meeting" and src.get("external_id") in event_ids


def booking_is_pollsmoke(booking: dict, poll_ids: set[str]) -> bool:
    """True iff `booking`'s poll_id is one of this harness's own polls. An
    ordinary booking-page claim never sets poll_id (NULL), so this can never
    match a real user's booking-page reservation."""
    return booking.get("poll_id") in poll_ids


def poll_booking_rows(bookings: list[dict], poll_id: str) -> list[dict]:
    """The subset of `bookings` (a GET /v1/bookings listing) belonging to
    `poll_id` — P5's row filter, wired onto booking_is_pollsmoke (the
    better-documented form of the same poll_id comparison; GET /v1/bookings
    now exposes poll_id (W2), which is what makes this usable here — it was
    previously dead code, kept alive only by cleanup's own unit tests)."""
    return [b for b in bookings if booking_is_pollsmoke(b, {poll_id})]


def booking_wait_outcome(rows: list[dict]) -> str:
    """Classifies P5's poll of poll_booking_rows' output for
    wait_for_confirmed_booking's retry loop: "missing" when no row has
    appeared yet, or the row's own `status` otherwise. "reserving" is the
    expected, transient, pre-confirm state — the worker publishes poll status
    "booked" (casSetBooked, polls/booking.ts:609) BEFORE confirmBooking flips
    the bookings row reserving->confirmed (:625), so a poll that already
    reports "booked" can briefly still carry a "reserving" row; "confirmed" is
    the terminal, expected state."""
    if not rows:
        return "missing"
    return rows[0].get("status", "missing")


def booking_wait_timeout_message(outcome: str, poll_id: str, elapsed_s: float, rows: list[dict]) -> str:
    """The FAIL text for wait_for_confirmed_booking's timeout, distinguishing
    a still-transient wedge from an outright regression so a human reading
    the run doesn't have to guess which:
      - "reserving": the documented, benign casSetBooked/confirmBooking
        ordering above just didn't resolve within the wait window — not proof
        of a bug on its own.
      - "missing": no row with this poll_id ever appeared at all — either the
        `poll_id` field regressed off GET /v1/bookings, or booking genuinely
        never happened despite the poll reporting "booked"."""
    if outcome == "reserving":
        return (
            f"row still reserving after {elapsed_s:.0f}s — possible confirmBooking wedge "
            f"(booked-with-reserving-row, documented edge): {rows!r}"
        )
    if outcome == "missing":
        return (
            f"no row with this poll_id ({poll_id}) at all after {elapsed_s:.0f}s "
            f"(field missing/regression): {rows!r}"
        )
    return f"unexpected bookings row status {outcome!r} after {elapsed_s:.0f}s: {rows!r}"


def bookings_disabled_by_flag(status: int, body: dict) -> bool:
    """True iff `status`/`body` is GET /v1/bookings' 403 for
    BOOKING_PAGE_ENABLED being off — a harness dependency the poll feature
    doesn't otherwise need, so this must read distinctly from an ordinary
    poll-side failure rather than as a poll bug (2026-08-17 adversarial-review
    finding 2)."""
    return status == 403 and body.get("error") == "feature_disabled"


def bookings_feature_disabled_message() -> str:
    """The FAIL text for the bookings_disabled_by_flag case — names the flag
    dependency explicitly rather than reading as a poll-code regression."""
    return (
        "GET /v1/bookings requires BOOKING_PAGE_ENABLED=true — dev has it on; "
        "this is a harness dependency, not a poll failure"
    )


def awaiting_agent_confirmation(status: int, body: dict) -> bool:
    """True iff a poll op answered O9.3's 202 awaiting_confirmation: this
    deployment lists the smoke's OAuth client in AGENT_CONFIRM_CLIENT_IDS
    (trial sets "*"), so every create/nudge/cancel/resolve/emailing edit is
    deferred until a human clicks an emailed link — the smoke can't drive
    that, and it must not read as a poll regression."""
    return status == 202 and isinstance(body, dict) and body.get("status") == "awaiting_confirmation"


def agent_confirm_gated_message() -> str:
    """The FAIL text for the awaiting_agent_confirmation case."""
    return (
        "createMeetingPoll answered 202 awaiting_confirmation: this deployment's "
        "AGENT_CONFIRM_CLIENT_IDS gates the smoke client (trial sets \"*\"), so poll ops "
        "wait for an emailed human confirmation — run poll-smoke against dev, where it is "
        "unset; this is a harness/environment mismatch, not a poll failure"
    )


def nudge_is_permitted(status: str) -> bool:
    """Post-wave contract (decision D4 / M5): manual nudge is valid on an OPEN
    poll only — a needs_attention poll is closed to invitees, so nudging it
    would open a closed page and re-issue a token for nothing."""
    return status == "open"


def overlapping_choice(paintable: list[str], count: int = 2) -> list[str]:
    """Deterministic (sorted) selection of `count` cells from `paintable`,
    for two invitees to BOTH paint the same cells (guaranteeing an
    intersection so all-in auto-book fires). Raises if fewer than `count`
    distinct cells are on offer — a poll range/business-hours combination too
    narrow to exercise the happy path is a setup bug, not a silent skip."""
    uniq = sorted(set(paintable))
    if len(uniq) < count:
        raise ValueError(
            f"overlapping_choice: need {count} paintable cells, only {len(uniq)} on offer: {uniq!r}"
        )
    return uniq[:count]


def disjoint_choices(paintable: list[str]) -> tuple[list[str], list[str]]:
    """Two guaranteed-non-overlapping single-cell selections (earliest vs
    latest paintable cell) for the unhappy-mode disjoint-paint scenario.
    Raises if fewer than 2 distinct cells are on offer."""
    uniq = sorted(set(paintable))
    if len(uniq) < 2:
        raise ValueError(
            f"disjoint_choices: need at least 2 distinct paintable cells, got {uniq!r}"
        )
    return [uniq[0]], [uniq[-1]]


def edit_invitee_c_email(invitee_a_email: str) -> str:
    """EDIT mode's third invitee ('C') email, for the updateMeetingPoll
    add-a-third-invitee step (Card D, internal design notes).
    poll-smoke only has two REAL invitee mailboxes (INVITEE_A_EMAIL /
    INVITEE_B_EMAIL — see mu-smoke-login.py's docstring: they're accounts B
    and C of the identity-minting scheme, not a third one), the same
    constraint GUESTWAIT's guest-self-join gap documents. C reuses invitee
    A's mailbox via a '+' subaddress tag (widely supported, including by
    Gmail, which is what this harness's real dev mailboxes are): mail to
    `local+editc@domain` is delivered to `local@domain`'s inbox, so the
    existing mailbox-relay/interactive-prompt path for A still resolves C's
    token, while C is still a genuinely distinct invitee row in the DB (its
    own email string, id, pseudonym, token) since the addresses differ as
    literal strings. Override with EDIT_C_EMAIL if INVITEE_A_EMAIL's
    provider doesn't support '+' tags — or if Google Calendar collapses the
    tagged address onto the same account as the base address for RSVP/
    attendee purposes (Calendar attendee matching is not guaranteed to treat
    a '+' subaddress as distinct from its base): if EDIT-book's attendee-set
    assertion fails that way on a live run (A and C's cells apparently
    merging into one attendee), set EDIT_C_EMAIL to a genuinely distinct
    mailbox rather than a tagged variant of A's."""
    local, _, domain = invitee_a_email.partition("@")
    return f"{local}+editc@{domain}"


def edit_create_location(provider: str) -> dict:
    """EDIT mode's Poll-1 create location kind
    (internal design notes Decision 7): 'meet' (Google Meet, no detail — the org's
    default for this poll pre-WP2) on a Google organiser, 'phone' (with a
    detail) on a Microsoft one — createEvent's addMeet path 400s on a
    personal Microsoft account without a Teams license
    (worker/src/providers/microsoft-calendar-provider.ts), so 'meet' is not
    exercisable there today."""
    if provider == "google":
        return {"kind": "meet"}
    if provider == "microsoft":
        return {"kind": "phone", "detail": "+61 2 5550 1234"}
    raise ValueError(f"unknown calendar provider {provider!r}; expected one of {_smoke_lib.PROVIDERS}")


def client_asset_referenced(html: str) -> bool:
    """True iff `html` references the content-hashed poll client module
    (/poll/_static/poll.<hash>.js) — the shape changes on every client edit,
    same reasoning as booking-smoke.py's BOOKING_CLIENT_SRC_RE, so this
    matches the pattern rather than a literal path."""
    return bool(CLIENT_ASSET_RE.search(html))


def client_asset_src(html: str) -> str | None:
    """The referenced client asset's path (for fetching it directly to prove
    it is actually SERVED, not merely referenced), or None if absent."""
    m = CLIENT_ASSET_RE.search(html)
    return m.group(1) if m else None


def bootstrap_attrs_present(html: str, poll_id: str, token: str) -> bool:
    """True iff `html` bootstraps with EXACTLY this poll id and token via the
    data-poll-id/data-token attributes (poll/page.ts's pinned cross-card
    contract). Deliberately exact-match on the token: this is what catches
    "every automatic nudge emailed a dead link" (wave3-additions.md item 5) —
    a STALE (superseded) token in the bootstrap must read as absent, not as
    some other token being present."""
    return f'data-poll-id="{poll_id}"' in html and f'data-token="{token}"' in html


def grid_response_has_who_arrays(aggregate: dict) -> bool:
    """True iff every cell in a grid/response payload's `aggregate` carries
    freeWho/ifNeededWho arrays (decision D3 / M3 hover-who contract). False on
    an empty aggregate (nothing to prove the contract with) or the pre-T11
    shape (free/ifNeeded counts only, no *Who arrays)."""
    if not aggregate:
        return False
    for cell in aggregate.values():
        if not isinstance(cell.get("freeWho"), list) or not isinstance(cell.get("ifNeededWho"), list):
            return False
    return True


def expected_attendee_emails(invitees: list[dict]) -> set[str]:
    """The booked event's expected attendee set (decision D2): non-dropped AND
    non-hidden invitees. A poll where every invitee hid their name yields the
    empty set — that is the card's documented correct edge case, not a bug."""
    return {i["email"] for i in invitees if not i.get("dropped") and not i.get("hideName")}


def status_page_has_landmarks(html: str, poll_title: str, invitee_names: list[str]) -> bool:
    """HARD check for GET /poll/:id/status (T11's organiser status page —
    R4-M3): a real HTML page (not a requireOwner 401/403 JSON error body),
    carrying the poll's title and every given invitee's display name. Real
    names, not pseudonyms: the happy-path smoke never sets hideName, and the
    card's own rule is the organiser always sees real names regardless."""
    if "<html" not in html.lower():
        return False
    if poll_title not in html:
        return False
    return all(name in html for name in invitee_names)


def grid_is_unlocked(payload: dict) -> bool:
    """True iff `payload` is a FULL grid/response payload (paintableCells +
    `you` present) — the shape GET /poll/:id/grid and PUT /poll/:id/response
    both return for an OPEN or NEEDS_ATTENTION poll, per the 2026-08-16
    fix-pass (worker/src/polls/route.ts:520/548 — Card B). False for the
    closed `{status: <status>}` shape a booked/cancelled poll still returns
    (and what a needs_attention poll used to return, pre-fix-pass). Mirrors
    the client's own (poll.client.js) "does this payload carry a status field
    with nothing else" check, rather than inventing a new rule."""
    return (
        isinstance(payload, dict)
        and isinstance(payload.get("paintableCells"), list)
        and "you" in payload
    )


def poll_status_stayed(observed: list[str], want: str) -> bool:
    """True iff every status in `observed` equals `want` — the pure decision
    hold_poll_status's live polling loop makes once its sampling window
    closes (2026-08-16 fix-pass: a needs_attention poll must NOT auto-book on
    an unlocked invitee edit, and a guestLink poll must NOT auto-book/
    escalate early — both asserted by holding a status across a window
    rather than a single point-in-time check, which could simply get lucky
    on timing). An EMPTY `observed` is deliberately False, never True: a hold
    that took zero samples proved nothing, and treating "nothing observed" as
    "nothing wrong observed" would silently pass a caller bug (e.g. a hold
    window shorter than one poll interval) as a real assertion."""
    if not observed:
        return False
    return all(status == want for status in observed)


_ICON_LEGEND_RE = re.compile(r'class="legend"')
_ICON_COLSPAN_RE = re.compile(r'colspan="\d+"')


def status_page_has_icon_aggregate(html: str) -> bool:
    """HARD check (Card A, 2026-08-16 fix-pass): the status page's aggregate
    table now renders per-cell availability as icon spans
    (`class="av av-free"`, `role="img"`) rather than the old literal "Free" /
    "If needed" cell text, plus a legend (`class="legend"`) and a two-tier
    header — a colspanned date `th` above time-only `th class="time"` cells
    (worker/src/web/poll-status-page.ts's aggregateTable/rosterRow). Only
    meaningful once at least one response has been painted: an empty
    aggregate renders the "No responses yet." paragraph instead of a table
    at all, so this correctly reads False there too — callers must gate on
    "has anyone painted" themselves before treating a miss as a regression."""
    if 'class="av av-free"' not in html:
        return False
    if 'role="img"' not in html:
        return False
    if not _ICON_LEGEND_RE.search(html):
        return False
    if not _ICON_COLSPAN_RE.search(html):
        return False
    if 'class="time"' not in html:
        return False
    return True


# --- mailbox-first token relay (T3) -----------------------------------------
# Every poll email goes out via the organiser's own gmail.send, so the
# invite/nudge/notice for ANY invitee lands in the ORGANISER's Sent folder —
# one account's read access (GOOGLE_GMAIL_READ_SCOPE_ENABLED, dev only) covers
# the whole harness. See resolve_token below for the impure retry/fallback
# wiring; these three are pure over already-fetched Gmail message dicts.


def gmail_query(invitee_email: str, after_epoch: int) -> str:
    """Gmail search query for this harness's poll emails to `invitee_email`,
    sent after `after_epoch` (unix seconds). Searches Sent (not Inbox/All
    Mail) because that's where the organiser's own sends land; the
    "[pollsmoke]" subject substring is the same title prefix
    poll_title_is_harness matches on, since renderInviteEmail/etc. build the
    subject straight from the poll title."""
    return f"in:sent to:{invitee_email} subject:[pollsmoke] after:{after_epoch}"


def _b64url_decode(data: str) -> str:
    if not data:
        return ""
    padded = data + "=" * (-len(data) % 4)
    try:
        return base64.urlsafe_b64decode(padded).decode("utf-8", errors="replace")
    except (ValueError, UnicodeDecodeError):
        return ""


# The shared helper (H3): `(mime_type, text)` for every decoded text/* leaf,
# text/calendar included. Readers join the texts into one body string.
decode_message_bodies = _smoke_lib.decode_message_bodies


def find_poll_link(bodies: list[str], poll_id: str) -> str | None:
    """The `.../poll/<poll_id>?t=<token>` personal-link URL for THIS poll id
    among `bodies` (decode_message_bodies' output, or a Microsoft organiser's
    raw HTML message body — see GraphReader), or None. A run has many
    concurrent polls sharing one Sent folder — matching on the id (not just
    "the first poll link in the email") is what keeps a relay from crossing
    polls. Feed the result to extract_poll_token.

    The match is html.unescape()'d before returning (WP2 review finding 1,
    belt-and-braces): the token suffix's own character class already
    excludes '&' (so a trailing '&amp;otherParam=…' can never corrupt the
    token), but the URL's host/path segment before "/poll/" is
    unconstrained and could legitimately carry an escaped '&' — unescaping
    the whole match keeps that segment correct too, rather than depending
    on the exclusion set alone forever."""
    pattern = re.compile(
        r'https?://[^\s"\'<>]*/poll/' + re.escape(poll_id) + r'\?t=[^\s"\'<>&]+'
    )
    for body in bodies:
        m = pattern.search(body)
        if m:
            return html.unescape(m.group(0))
    return None


def newest_matching_link(
    messages: list[tuple[int, str, list[str], str]], poll_id: str, not_before_epoch: int = 0,
) -> str | None:
    """The poll link for `poll_id` from the NEWEST of `messages`
    ((sent_at_epoch_seconds, subject, to_addresses, body_text) — the
    mailbox-reader protocol's shape, see GmailReader/GraphReader below)
    that contains one AND was sent
    at/after `not_before_epoch` (unix seconds; default 0 keeps everything,
    for backward compatibility), or None if nothing qualifies.

    Provider-agnostic: GmailReader builds its tuples from Gmail's
    internalDate (ms -> s) and joins every decoded text/* body part with
    "\\n"; GraphReader builds them from Graph's sentDateTime and
    body.content. This function itself never touches a provider-specific
    message shape.

    A deadline change re-issues the invitee's token, so an older matching
    email's link can be dead — scanning newest-first is what keeps this returning a LIVE token
    rather than whichever email happened to match first. But "newest among
    what HAS landed" is not the same as "newest overall": Gmail's own
    `after:` search operator is only day-level granular, so on the same day
    a stale pre-nudge invite can still satisfy the query while the fresher
    nudge email hasn't been indexed yet. The not_before_epoch cutoff is the
    actual (sub-day) gate — messages before it are excluded outright rather
    than merely sorted after fresher ones, so a stale-only Sent folder
    correctly yields None (caller retries/falls back) instead of a token
    that is guaranteed dead."""
    ordered = sorted(messages, key=lambda m: m[0], reverse=True)
    for sent_at, _subject, _to, body in ordered:
        if sent_at < not_before_epoch:
            continue
        link = find_poll_link([body], poll_id)
        if link:
            return link
    return None


# =============================================================================
# Mailbox-reader protocol — GmailReader (Google) / GraphReader (Microsoft).
# Both expose messages_to(invitee_email, not_before) -> list[(sent_at_epoch,
# subject, to_addresses, body_text)] and close(); the token relay
# (_mailbox_token/newest_matching_link) and the content assertions
# (fetch_mail/select_messages) drive either one identically. body_text joins
# every text part AND every text attachment (the hidden-invitee notice's ICS),
# so a predicate never branches on provider either.
# =============================================================================


def message_headers(message: dict) -> tuple[str, list[str]]:
    """(Subject, every To: address) from a Gmail `format="full"` message's
    payload headers. The To: value is parsed as an address list, so
    `Name <a@x>` yields `a@x`; case is kept (matching is case-insensitive
    downstream)."""
    subject = ""
    to_values: list[str] = []
    for h in (message.get("payload") or {}).get("headers") or []:
        name = (h.get("name") or "").lower()
        if name == "subject":
            subject = h.get("value") or ""
        elif name == "to":
            to_values.append(h.get("value") or "")
    addresses = [addr for _name, addr in email.utils.getaddresses(to_values) if addr]
    return subject, addresses


def gmail_attachment_refs(message: dict) -> list[str]:
    """attachmentIds of the text/* parts whose content Gmail kept out of the
    message (a part with a filename, like the notice's invite.ics, comes back
    as body.attachmentId with no body.data)."""
    refs: list[str] = []

    def walk(part: dict) -> None:
        body = part.get("body") or {}
        if (part.get("mimeType") or "").startswith("text/") and body.get("attachmentId") and not body.get("data"):
            refs.append(body["attachmentId"])
        for sub in part.get("parts") or []:
            walk(sub)

    walk(message.get("payload") or {})
    return refs


class PollGmailClient(GmailClient):
    """GmailClient plus the one read the content assertions need that the
    shared client lacks: an attachment body by id (the ICS on a hidden
    invitee's booking notice)."""

    def get_attachment(self, message_id: str, attachment_id: str) -> str:
        url = f"{self.BASE}/messages/{message_id}/attachments/{attachment_id}"
        r = self._authed("GET", url)
        if r.status_code == 403:
            raise MailScopeError(f"gmail.readonly scope missing: {r.text[:300]!r}")
        r.raise_for_status()
        return _b64url_decode(r.json().get("data") or "")


class PollGraphMailClient(GraphMailClient):
    """GraphMailClient plus attachments: selects hasAttachments on the Sent
    listing and reads a message's text file attachments (contentBytes is
    standard base64) for the ICS on a hidden invitee's booking notice."""

    _SELECT = GraphMailClient._SELECT + ",hasAttachments"

    def get_text_attachments(self, message_id: str) -> list[str]:
        url = f"{self.BASE}/me/messages/{message_id}/attachments"
        r = self._authed("GET", url)
        if r.status_code == 403:
            raise MailScopeError(f"Mail.Read scope missing: {r.text[:300]!r}")
        r.raise_for_status()
        out: list[str] = []
        for a in r.json().get("value", []) or []:
            ctype = (a.get("contentType") or "").lower()
            name = (a.get("name") or "").lower()
            if (ctype.startswith("text/") or name.endswith(".ics")) and a.get("contentBytes"):
                try:
                    out.append(base64.b64decode(a["contentBytes"]).decode("utf-8", errors="replace"))
                except ValueError:
                    continue
        return out


class GmailReader:
    """Wraps a GmailClient's list_messages+get_message split behind the
    reader protocol. gmail_query (module-level, see above) builds the
    Sent-folder search; message_headers reads Subject/To; every decoded
    text/* part, plus each text attachment fetched by id when the client can
    (PollGmailClient.get_attachment), is joined with "\n" into the one
    body_text this protocol carries per message."""

    def __init__(self, client: "_smoke_lib.GmailClient"):
        self._client = client

    def messages_to(self, invitee_email: str, not_before: int) -> list[tuple[int, str, list[str], str]]:
        query = gmail_query(invitee_email, not_before)
        out: list[tuple[int, str, list[str], str]] = []
        for stub in self._client.list_messages(query):
            msg = self._client.get_message(stub["id"])
            sent_at = int(msg.get("internalDate") or "0") // 1000
            subject, to_addresses = message_headers(msg)
            texts = [text for _mime, text in decode_message_bodies(msg)]
            get_attachment = getattr(self._client, "get_attachment", None)
            if get_attachment is not None:
                texts += [get_attachment(msg.get("id") or stub["id"], ref) for ref in gmail_attachment_refs(msg)]
            out.append((sent_at, subject, to_addresses, "\n".join(texts)))
        return out

    def close(self) -> None:
        self._client.close()


class GraphReader:
    """Wraps _smoke_lib.GraphMailClient behind the reader protocol. Graph
    rejects a request that filters and sorts on DIFFERENT properties, so
    GraphMailClient.list_sent_since only filters (and sorts) on sentDateTime
    server-side — the subject-prefix (HARNESS_TITLE_PREFIX, "[pollsmoke]")
    and to-recipient match happen here, client-side, mirroring GmailReader's
    own split (Gmail's query does the recipient/subject match, this one does
    the sentDateTime cutoff via the client — same division of labour,
    opposite property). The body carried through is whatever native format
    Graph returns (HTML for the worker's poll emails, which are HTML-only —
    see _smoke_lib.GraphMailClient's docstring), plus each text attachment
    when the message has any and the client can read them
    (PollGraphMailClient.get_text_attachments); find_poll_link matches the
    raw markup directly."""

    def __init__(self, client: "_smoke_lib.GraphMailClient"):
        self._client = client

    def messages_to(self, invitee_email: str, not_before: int) -> list[tuple[int, str, list[str], str]]:
        target = invitee_email.casefold()
        out: list[tuple[int, str, list[str], str]] = []
        for m in self._client.list_sent_since(not_before):
            subject = m.get("subject") or ""
            if HARNESS_TITLE_PREFIX not in subject:
                continue
            recipients = [
                (r.get("emailAddress") or {}).get("address") or ""
                for r in (m.get("toRecipients") or [])
            ]
            if target not in {r.casefold() for r in recipients}:
                continue
            sent_raw = m.get("sentDateTime") or ""
            try:
                # _smoke_lib.graph_datetime_to_epoch tolerates Graph's up-to-
                # 7-fractional-digit sentDateTime (WP2 review finding 4) —
                # the naive fromisoformat(sent_raw.replace("Z","+00:00")) this
                # replaced silently dropped every such message with no
                # diagnostic, which reads as a 90s mailbox timeout with no
                # clue why.
                sent_at = _smoke_lib.graph_datetime_to_epoch(sent_raw)
            except ValueError:
                print(
                    f"warning: GraphReader could not parse sentDateTime {sent_raw!r} on a "
                    f"[pollsmoke] message to {invitee_email} — skipping it",
                    file=sys.stderr,
                )
                continue
            body_text = (m.get("body") or {}).get("content") or ""
            get_attachments = getattr(self._client, "get_text_attachments", None)
            if m.get("hasAttachments") and get_attachments is not None:
                body_text = "\n".join([body_text, *get_attachments(m.get("id"))])
            out.append((sent_at, subject, recipients, body_text))
        return out

    def close(self) -> None:
        self._client.close()


def make_mail_reader(scheduler: SchedulerClient, provider: str) -> "GmailReader | GraphReader":
    """GmailReader (Google) or GraphReader (Microsoft) — the mailbox-first
    token relay's provider factory, mirroring _smoke_lib.make_calendar_client."""
    if provider == "google":
        return GmailReader(PollGmailClient(scheduler))
    if provider == "microsoft":
        return GraphReader(PollGraphMailClient(scheduler))
    raise ValueError(f"unknown mail provider {provider!r}; expected one of {_smoke_lib.PROVIDERS}")


def safe_json_body(text: str) -> dict:
    """Best-effort JSON decode of an HTTP response body. Found live: a fake
    bearer against the real dev host got back a plain-text `404 Not Found`
    body (an edge/CDN response, not the worker's own JSON error shape), which
    crashed every naive `r.json()` call site with an unhandled
    JSONDecodeError before this existed. Empty body -> {}; non-JSON body ->
    {"_raw": <first 300 chars>} so the caller's normal status-code/body
    FAIL-reporting path still runs instead of the whole script crashing."""
    if not text:
        return {}
    try:
        return json.loads(text)
    except ValueError:
        return {"_raw": text[:300]}


def extract_poll_token(value: str) -> str:
    """Accepts either a raw capability token (payload.sig) or a full pasted
    personal-link URL (.../poll/<id>?t=<token>) — whichever an operator finds
    it easiest to copy out of the invite/nudge email — and returns the bare
    token. Raises ValueError on blank input or a URL with no `t` param."""
    v = value.strip()
    if not v:
        raise ValueError("extract_poll_token: empty token/link")
    if v.startswith("http://") or v.startswith("https://"):
        qs = parse_qs(urlparse(v).query)
        t = qs.get("t")
        if not t or not t[0]:
            raise ValueError(f"extract_poll_token: no t= param in URL: {v!r}")
        return unquote(t[0])
    return v


# =============================================================================
# Content assertions (smoke-assertion audit, T-POLL) — pure predicates over
# already-read mail, calendar events, poll payloads and the status page.
# Every literal below is copied from the worker and pinned by
# bin/test_poll_smoke_predicate.py: polls/emails.ts (subjects, phrases,
# formatDateTime, the ICS), polls/booking.ts (event description),
# polls/route.ts (grid payload) and web/poll-status-page.ts (status page).
# =============================================================================

POLL_DURATION_MIN = 30  # create_poll_body's durationMin
EVENT_DESCRIPTION = "Booked via Optical meeting poll."
HIDDEN_NOTICE_PHRASE = "not listed by name on the calendar invite"
CANCELLED_PHRASE = "No meeting will be booked"
COULD_NOT_NOTIFY_PHRASE = "Could not notify privately"
UPDATED_RESPONSE_VERB = "updated their response to"
_INVITE_LINE_RE = re.compile(r"On the calendar invite: ([^\n<]+)")
_NOTIFIED_LINE_RE = re.compile(
    r"Notified privately \(asked to keep their response hidden from other invitees\): ([^\n<]+)"
)
_NO_ONE_ON_INVITE = "No one is listed on the calendar invite."


def subject_response_saved(respondent: str, title: str) -> str:
    return f"{respondent} responded: {title}"


def subject_booking_notice(title: str) -> str:
    return f"Booked: {title}"


def subject_you_booked(title: str) -> str:
    return f"You booked: {title}"


def subject_deadline_extended(title: str) -> str:
    return f"Deadline extended: {title}"


def subject_cancelled(title: str) -> str:
    return f"Cancelled: {title}"


def subject_removed(title: str) -> str:
    return f"Removed: {title}"


def subject_invite(title: str) -> str:
    return f"You're invited: {title} — pick your availability"


def subject_escalation(title: str) -> str:
    return f"Action needed: {title} — no slot works for everyone"


_WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August",
           "September", "October", "November", "December")


def parse_instant(value: str) -> datetime:
    """An ISO instant (Z, an offset, or Graph's normalised +00:00) as an aware
    datetime. Raises ValueError on anything else."""
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError(f"not an instant (no zone): {value!r}")
    return dt


def instants_equal(a: object, b: object) -> bool:
    """Same instant regardless of Z/offset/millisecond rendering."""
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    try:
        return parse_instant(a) == parse_instant(b)
    except ValueError:
        return False


def format_date_time_utc(iso: str) -> str:
    """polls/emails.ts formatDateTime(iso) with no tz: en-AU "Wed 19 August,
    4:00 AM UTC" (12-hour clock, midnight and noon read 12)."""
    dt = parse_instant(iso).astimezone(timezone.utc)
    hour = dt.hour % 12 or 12
    period = "AM" if dt.hour < 12 else "PM"
    return f"{_WEEKDAYS[dt.weekday()]} {dt.day} {_MONTHS[dt.month - 1]}, {hour}:{dt.minute:02d} {period} UTC"


def mail_text(body: str) -> str:
    """A message body with HTML entities decoded (Graph bodies are HTML-only)."""
    return html.unescape(body or "")


def sent_to(message: tuple, address: str) -> bool:
    """True iff `message` (reader protocol tuple) went to exactly `address`."""
    want = address.strip().lower()
    return any((a or "").strip().lower() == want for a in message[2])


def select_messages(messages: list[tuple], *, to: str, subject: str, not_before: int | float) -> list[tuple]:
    """The messages `_smoke_lib.count_messages` counts: exactly `to`, subject
    exactly `subject`, sent at/after `not_before`. Returned (not just
    counted) so a predicate can read their bodies."""
    picked = [m for m in messages if m[0] >= not_before and m[1] == subject and sent_to(m, to)]
    assert len(picked) == _smoke_lib.count_messages(messages, to=to, subject=subject, not_before=not_before)
    return picked


def count_title_messages(messages: list[tuple], *, to: str, title: str, not_before: int | float) -> int:
    """Messages to exactly `to`, at/after `not_before`, whose subject carries
    the poll title `title` as a whole title: at the end of the subject or
    before the " — " separator, so "[pollsmoke] EDIT deadline" never counts
    for "[pollsmoke] EDIT"."""
    pattern = re.compile(re.escape(title) + r"(?:$| — )")
    return sum(1 for m in messages if m[0] >= not_before and sent_to(m, to) and pattern.search(m[1] or ""))


def _exactly_one(messages: list[tuple], what: str) -> str | None:
    if len(messages) != 1:
        return f"expected exactly 1 {what} message, found {len(messages)}"
    return None


def _ics_unescape(value: str) -> str:
    out: list[str] = []
    i = 0
    while i < len(value):
        c = value[i]
        if c == "\\" and i + 1 < len(value):
            nxt = value[i + 1]
            out.append("\n" if nxt in "nN" else nxt)
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def ics_fields(text: str) -> dict[str, str]:
    """The first VEVENT's properties in `text` (RFC 5545: folded lines
    unfolded, parameters dropped from the name, TEXT values unescaped), or
    {} when there is none."""
    unfolded = re.sub(r"\r?\n[ \t]", "", text or "")
    lines = [line.rstrip("\r") for line in unfolded.split("\n")]
    try:
        start = lines.index("BEGIN:VEVENT")
    except ValueError:
        return {}
    out: dict[str, str] = {}
    for line in lines[start + 1:]:
        if line == "END:VEVENT":
            break
        name, sep, value = line.partition(":")
        if not sep:
            continue
        out.setdefault(name.split(";", 1)[0].upper(), _ics_unescape(value))
    return out


def ics_stamp(iso: str, plus_minutes: int = 0) -> str:
    """RFC 5545 UTC form (YYYYMMDDTHHMMSSZ), the notice's DTSTART/DTEND."""
    dt = parse_instant(iso).astimezone(timezone.utc) + timedelta(minutes=plus_minutes)
    return dt.strftime("%Y%m%dT%H%M%SZ")


def hidden_notice_ok(messages: list[tuple], poll_id: str, title: str, slot_utc: str, duration_min: int) -> str | None:
    """P-M1: the hidden invitee's private booking notice — one message, the
    "not listed by name" sentence, and an ICS whose UID/DTSTART/DTEND/SUMMARY
    are this poll's booked slot."""
    err = _exactly_one(messages, "booking-notice")
    if err:
        return err
    body = mail_text(messages[0][3])
    if HIDDEN_NOTICE_PHRASE not in body:
        return f"booking notice lacks {HIDDEN_NOTICE_PHRASE!r}"
    f = ics_fields(body)
    if not f:
        return "booking notice carries no ICS VEVENT (attachment missing or unreadable)"
    want = {
        "UID": f"poll-{poll_id}@optical",
        "DTSTART": ics_stamp(slot_utc),
        "DTEND": ics_stamp(slot_utc, duration_min),
        "SUMMARY": title,
    }
    for key, value in want.items():
        if f.get(key) != value:
            return f"ICS {key} {f.get(key)!r} != {value!r}"
    return None


def _names(line: str) -> set[str]:
    return {n.strip() for n in line.split(",") if n.strip()}


def booked_mail_ok(messages: list[tuple], attendee_names: set[str], hidden_names: set[str]) -> str | None:
    """P-M1/P5/BOOKBEST: the organiser's "You booked" mail — one message; the
    "On the calendar invite" line names exactly `attendee_names`; the
    "Notified privately" line names exactly `hidden_names` (absent when
    empty); never "Could not notify privately"."""
    err = _exactly_one(messages, "organiser booked")
    if err:
        return err
    body = mail_text(messages[0][3])
    if COULD_NOT_NOTIFY_PHRASE in body:
        return f"organiser mail says {COULD_NOT_NOTIFY_PHRASE!r} — a hidden invitee's notice failed to send"
    m = _INVITE_LINE_RE.search(body)
    if attendee_names:
        if not m or _names(m.group(1)) != attendee_names:
            got = _names(m.group(1)) if m else None
            return f"'On the calendar invite' names {got!r}, expected {sorted(attendee_names)!r}"
    elif m or _NO_ONE_ON_INVITE not in body:
        return f"'On the calendar invite' should read {_NO_ONE_ON_INVITE!r}"
    n = _NOTIFIED_LINE_RE.search(body)
    if hidden_names:
        if not n or _names(n.group(1)) != hidden_names:
            got = _names(n.group(1)) if n else None
            return f"'Notified privately' names {got!r}, expected {sorted(hidden_names)!r}"
    elif n:
        return f"unexpected 'Notified privately' line: {n.group(0)!r}"
    return None


def response_saved_mail_ok(
    messages: list[tuple], respondent: str, responded: int | tuple[int, ...], total: int,
) -> str | None:
    """P-M2: exactly one first-response notice for `respondent`, with the
    running count, and no "updated their response" (the 15-min debounce).
    `responded` may list several acceptable counts: the worker reads the
    count when its background send runs, so a sibling invitee's save landing
    in between legitimately raises it."""
    err = _exactly_one(messages, "response-saved")
    if err:
        return err
    body = mail_text(messages[0][3])
    if UPDATED_RESPONSE_VERB in body:
        return f"response-saved mail says {UPDATED_RESPONSE_VERB!r} on a first response"
    if f"{respondent} responded to" not in body:
        return f"response-saved mail lacks {respondent + ' responded to'!r}"
    counts = responded if isinstance(responded, tuple) else (responded,)
    lines = [f"{n} of {total} invitees have now responded." for n in counts]
    if not any(line in body for line in lines):
        return f"response-saved mail lacks {' or '.join(repr(line) for line in lines)}"
    return None


def escalation_mail_ok(messages: list[tuple], dropped_names: list[str]) -> str | None:
    """P-U1: exactly one escalation mail, with a near-miss line per name."""
    err = _exactly_one(messages, "escalation")
    if err:
        return err
    body = mail_text(messages[0][3])
    for name in dropped_names:
        if f"(works if you drop {name})" not in body:
            return f"escalation mail lacks the near-miss line '(works if you drop {name})'"
    return None


def cancel_mail_ok(messages: list[tuple]) -> str | None:
    """P-M5: exactly one cancellation notice, saying no meeting will be booked."""
    err = _exactly_one(messages, "cancellation")
    if err:
        return err
    if CANCELLED_PHRASE not in mail_text(messages[0][3]):
        return f"cancellation mail lacks {CANCELLED_PHRASE!r}"
    return None


def deadline_mail_ok(messages: list[tuple], deadline_iso: str) -> str | None:
    """P-M4: exactly one deadline-extended mail showing the new deadline."""
    err = _exactly_one(messages, "deadline-extended")
    if err:
        return err
    line = f"New deadline: {format_date_time_utc(deadline_iso)}"
    if line not in mail_text(messages[0][3]):
        return f"deadline-extended mail lacks {line!r}"
    return None


def _event_instant(part: object) -> str:
    if not isinstance(part, dict):
        return ""
    return part.get("dateTime") or ""


def event_matches_booking(
    event: dict, *, slot_utc: str, duration_min: int, title: str, poll_id: str, provider: str,
) -> str | None:
    """P-E1: the booked calendar event is the poll's booking — start at the
    booked slot, end `duration_min` later, summary the poll title, the
    optical_poll_id tag, the fixed description (Google's `description`;
    on Graph, inside the raw resource's HTML body), and no optional attendee
    (Google's `optional`, Graph's raw attendee `type`)."""
    start = _event_instant(event.get("start"))
    if not instants_equal(start, slot_utc):
        return f"event start {start!r} != booked slot {slot_utc!r}"
    end = _event_instant(event.get("end"))
    try:
        want_end = (parse_instant(slot_utc) + timedelta(minutes=duration_min)).isoformat()
    except ValueError:
        return f"booked slot {slot_utc!r} is not an instant"
    if not instants_equal(end, want_end):
        return f"event end {end!r} != slot + {duration_min} min ({want_end!r})"
    if event.get("summary") != title:
        return f"event summary {event.get('summary')!r} != poll title {title!r}"
    tag = ((event.get("extendedProperties") or {}).get("private") or {}).get("optical_poll_id")
    if tag != poll_id:
        return f"event optical_poll_id {tag!r} != {poll_id!r}"
    raw = event.get("_graph") or {}
    if provider == "microsoft":
        # Graph's normalised event has no description; the raw resource's
        # body is Exchange's HTML rendering of the text body createEvent set.
        content = mail_text((raw.get("body") or {}).get("content") or "")
        if EVENT_DESCRIPTION not in content:
            return f"event description (Graph body) lacks {EVENT_DESCRIPTION!r}: {content[:200]!r}"
    elif event.get("description") != EVENT_DESCRIPTION:
        return f"event description {event.get('description')!r} != {EVENT_DESCRIPTION!r}"
    if any(a.get("optional") is True for a in event.get("attendees") or []):
        return f"an attendee is optional: {event.get('attendees')!r}"
    if any((a.get("type") or "").lower() == "optional" for a in raw.get("attendees") or []):
        return f"an attendee is optional (Graph type): {raw.get('attendees')!r}"
    return None


def event_has_conference(event: dict) -> bool:
    """True iff the event carries an online meeting (Google conferenceData,
    Graph isOnlineMeeting)."""
    if event.get("conferenceData"):
        return True
    return bool((event.get("_graph") or {}).get("isOnlineMeeting"))


def booking_row_matches(row: dict, slot_utc: str, event_id: str, poll_id: str) -> str | None:
    """P-E1: the bookings row (GET /v1/bookings) is this booking."""
    if not instants_equal(row.get("start_utc"), slot_utc):
        return f"bookings row start_utc {row.get('start_utc')!r} != booked slot {slot_utc!r}"
    if row.get("google_event_id") != event_id:
        return f"bookings row google_event_id {row.get('google_event_id')!r} != event {event_id!r}"
    if row.get("poll_id") != poll_id:
        return f"bookings row poll_id {row.get('poll_id')!r} != {poll_id!r}"
    return None


def slot_in_cells(slot: object, cells: list[str]) -> bool:
    """True iff `slot` is one of `cells`, compared as instants."""
    return any(instants_equal(slot, c) for c in cells)


def cancelled_poll_ok(body: dict) -> str | None:
    """P-M5: a GET re-read of a cancelled poll."""
    if body.get("status") != "cancelled":
        return f"status {body.get('status')!r} != 'cancelled'"
    if body.get("bookedSlotUtc") is not None:
        return f"cancelled poll carries bookedSlotUtc {body.get('bookedSlotUtc')!r}"
    if body.get("gcalEventId") is not None:
        return f"cancelled poll carries gcalEventId {body.get('gcalEventId')!r}"
    return None


def held_body_proves_intersection(body: dict, cells: list[str]) -> str | None:
    """P-G1: GUESTWAIT's held poll is open with no event, every named invitee
    is in, and both painted cells qualify — so only the guest-link wait is
    holding the booking back."""
    if body.get("status") != "open" or body.get("gcalEventId") is not None:
        return f"held poll status {body.get('status')!r}, gcalEventId {body.get('gcalEventId')!r}"
    inter = body.get("intersection") or {}
    if inter.get("allIn") is not True:
        return f"intersection.allIn {inter.get('allIn')!r}, expected True"
    if not isinstance(inter.get("qualifyingCount"), int) or inter["qualifyingCount"] < 1:
        return f"intersection.qualifyingCount {inter.get('qualifyingCount')!r}, expected >= 1"
    starts = [c.get("slotStartUtc") for c in body.get("candidates") or []]
    missing = [c for c in cells if not slot_in_cells(c, starts)]
    if missing:
        return f"painted cells {missing!r} not in candidates {starts!r}"
    return None


def peer_payload_hides(
    payload: dict, *, hidden_names: list[str], want_labels: set[str], viewer_is_hidden: bool,
) -> str | None:
    """P-H2: a grid/response payload never shows a hidden invitee's real
    name to anyone: `respondents` labels are exactly `want_labels` (the
    hidden invitee by pseudonym), every freeWho/ifNeededWho label is one of
    them, and no hidden name appears anywhere in the JSON — except the
    hidden viewer's own `you` block (their own name, to themselves), which
    must then carry hideName true."""
    labels = {r.get("label") for r in payload.get("respondents") or []}
    if labels != want_labels:
        return f"respondents labels {sorted(map(str, labels))!r} != {sorted(want_labels)!r}"
    for cell, bucket in (payload.get("aggregate") or {}).items():
        for who in (bucket.get("freeWho") or []) + (bucket.get("ifNeededWho") or []):
            if who not in want_labels:
                return f"aggregate[{cell}] names {who!r}, not one of {sorted(want_labels)!r}"
    visible = {k: v for k, v in payload.items() if not (viewer_is_hidden and k == "you")}
    text = json.dumps(visible)
    for name in hidden_names:
        if name in text:
            return f"hidden invitee's real name {name!r} appears in the payload"
    if viewer_is_hidden and (payload.get("you") or {}).get("hideName") is not True:
        return f"hidden viewer's you.hideName is {(payload.get('you') or {}).get('hideName')!r}, expected True"
    return None


def status_url_shape(url: object, poll_id: str) -> str | None:
    """P-S1: the token in createMeetingPoll's statusUrl, or None unless it is
    `…/poll/<poll_id>/status?t=<non-empty>` (host not pinned: it is the
    deployment's OAUTH_ISSUER)."""
    if not isinstance(url, str):
        return None
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or parsed.path != f"/poll/{poll_id}/status":
        return None
    t = parse_qs(parsed.query).get("t")
    return t[0] if t and t[0] else None


def tamper_token(token: str) -> str:
    """`token` with one signature character changed, in the MIDDLE of the
    signature: every bit of a middle base64url character is used, so the
    decoded signature really changes (flipping the LAST character can touch
    only unused padding bits and decode to the same bytes)."""
    payload, sep, sig = token.rpartition(".")
    target = sig if sep else token
    i = len(target) // 2
    swapped = "A" if target[i] != "A" else "B"
    tampered = target[:i] + swapped + target[i + 1:]
    return f"{payload}.{tampered}" if sep else tampered


_ROSTER_ROW_RE = re.compile(
    r"<tr><td>(?P<name>[^<]*)</td><td>[^<]*</td><td><span class=\"(?:tick|cross)\">[^<]*</span> "
    r"(?P<state>responded|waiting|dropped)</td></tr>"
)
_OWNER_TZ_RE = re.compile(r"times shown in ([^<]+)</p>")
_CANDIDATE_RE = re.compile(r"<li>(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) &mdash;")
_AGG_DATE_RE = re.compile(r'<th class="date" colspan="(\d+)">([^<]+)</th>')
_AGG_TIME_RE = re.compile(r'<th class="time">([^<]+)</th>')


def _section(page: str, heading: str) -> str:
    start = page.find(f"<h2>{heading}</h2>")
    if start < 0:
        return ""
    end = page.find("<h2>", start + 1)
    return page[start:end if end >= 0 else len(page)]


def status_page_roster_states(page: str) -> dict[str, str]:
    """Roster name -> responded/waiting/dropped (web/poll-status-page.ts
    rosterRow). A hidden invitee's " (<pseudonym>)" suffix is stripped."""
    out: dict[str, str] = {}
    for m in _ROSTER_ROW_RE.finditer(_section(page, "Roster")):
        name = html.unescape(re.sub(r" \([^()]*\)$", "", m.group("name")))
        out[name] = m.group("state")
    return out


def status_page_owner_tz(page: str) -> str | None:
    m = _OWNER_TZ_RE.search(page)
    return html.unescape(m.group(1)).strip() if m else None


def status_page_candidate_starts(page: str) -> list[str]:
    """The "Top candidate times" rows, as rendered ("YYYY-MM-DD HH:MM" in the
    organiser's tz)."""
    return _CANDIDATE_RE.findall(_section(page, "Top candidate times"))


def status_page_aggregate_columns(page: str) -> list[str]:
    """The aggregate table's columns as "YYYY-MM-DD HH:MM" (colspanned date
    row x time row)."""
    section = _section(page, "Aggregate")
    dates: list[str] = []
    for span, day in _AGG_DATE_RE.findall(section):
        dates += [day] * int(span)
    times = _AGG_TIME_RE.findall(section)
    return [f"{d} {t}" for d, t in zip(dates, times)]


def format_in_tz(iso: str, tz: str) -> str:
    """web/poll-status-page.ts formatInTz: "YYYY-MM-DD HH:MM" in `tz`."""
    return parse_instant(iso).astimezone(ZoneInfo(tz)).strftime("%Y-%m-%d %H:%M")


def expected_single_painter_aggregate(cells: list[str], label: str) -> dict:
    """P3's exact aggregate after one invitee painted `cells` free."""
    return {c: {"free": 1, "ifNeeded": 0, "freeWho": [label], "ifNeededWho": []} for c in cells}


def resolve_window_for_slot(slot_utc: str) -> tuple[date, date]:
    """P6's resolve window: local days [slot's UTC date - 1, + 2), which
    holds the slot's local day in every zone (UTC-12..UTC+14)."""
    day = parse_instant(slot_utc).astimezone(timezone.utc).date()
    return day - timedelta(days=1), day + timedelta(days=2)


# =============================================================================
# Env / setup — `req` is the shared _smoke_lib.req, bound with the guards
# above.
# =============================================================================


@dataclass
class PollSmokeEnv:
    url: str
    organiser: Identity
    invitee_a_email: str
    invitee_b_email: str
    d1_database_id: str | None
    repo_root: Path
    wrangler_env: str = "dev"
    # Calendar provider of the organiser identity (--provider / SMOKE_PROVIDER,
    # see parse_args). Invitee mailboxes are always Gmail (module docstring) —
    # this names the ORGANISER's provider only. Read by run_edit_mode to pick
    # the EDIT-create location kind (edit_create_location) and by the
    # preflight whoami check (check_whoami).
    provider: str = "google"

    @classmethod
    def from_environ(cls, provider: str = "google") -> "PollSmokeEnv":
        url = req("SCHEDULER_URL").rstrip("/")
        assert_dev_url(url)
        organiser = Identity(
            scheduler_url=url,
            bearer=req("A_BEARER"),
            refresh_token=req("A_REFRESH"),
            expected_email=req("A_EXPECTED_EMAIL"),
            client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
        )
        db_id = os.environ.get("D1_DATABASE_ID")
        if db_id:
            assert_dev_db(db_id)
            assert_env_consistent(url, db_id)
        return cls(
            url=url,
            organiser=organiser,
            invitee_a_email=req("INVITEE_A_EMAIL"),
            invitee_b_email=req("INVITEE_B_EMAIL"),
            d1_database_id=db_id,
            repo_root=Path(__file__).resolve().parent.parent,
            wrangler_env=wrangler_env_for(url, db_id),
            provider=provider,
        )


# Module-level so resolve_token's many call sites (one per harness mode) need
# no signature change to go mailbox-first — main() opts the whole run in once
# via configure_mail_reader (or its back-compat alias, configure_gmail_client).
# None (the default) keeps the pre-T3 behaviour.
_mail_reader: "GmailReader | GraphReader | None" = None
_mail_reader_warned = False
# Coarse "run start" watermark for gmail_query's after_epoch and resolve_token's
# default not_before: every poll email this harness will ever look for is sent
# AFTER the process started, so this is a safe default for the (common) case
# where a call site has no fresher watermark of its own. A call site whose
# token can be invalidated mid-run by another action of its own (the nudge
# step's re-issue) MUST pass its own not_before instead — see run_nudge_check.
_HARNESS_START_EPOCH = int(_time.time())

# Sending is async (the worker's response returns before the mail has actually
# delivered into Sent) — poll for up to this long, a few seconds apart.
_MAILBOX_POLL_TIMEOUT_S = 90.0
_MAILBOX_POLL_INTERVAL_S = 5.0


def configure_mail_reader(reader: "GmailReader | GraphReader | None") -> None:
    """Called once from main(). Makes resolve_token mailbox-first (poll the
    organiser's Sent mail via the reader protocol — messages_to) for the
    rest of the run. Pass None to keep resolve_token on its pre-T3
    env-var/interactive-prompt behaviour (e.g. a dev env where the mail-read
    scope isn't live for the active provider)."""
    global _mail_reader, _mail_reader_warned
    _mail_reader = reader
    _mail_reader_warned = False


def configure_gmail_client(client: "_smoke_lib.GmailClient | None") -> None:
    """Back-compat alias (pre-WP2 call contract, still used by this module's
    own tests): wraps a raw GmailClient — or anything duck-typing its
    list_messages/get_message pair — in a GmailReader before handing it to
    configure_mail_reader."""
    configure_mail_reader(GmailReader(client) if client is not None else None)


def _disable_mail_reader(reason: str) -> None:
    """Circuit breaker: permanently (for the rest of this run) turn off the
    mailbox path and warn exactly once. Used both for a persistent scope
    error (403 — the token will never gain the mail-read scope mid-run) and
    for a persistent/timed-out mailbox poll (a repeat of the same ~90s wait
    on every one of the ~11 resolve_token call sites would be ~16 minutes of
    dead time for a problem that isn't going to resolve itself)."""
    global _mail_reader, _mail_reader_warned
    if not _mail_reader_warned:
        print(
            f"warning: {reason} — falling back to the env-var/interactive token "
            f"relay for the rest of this run.",
            file=sys.stderr,
        )
        _mail_reader_warned = True
    _mail_reader = None


def _mailbox_token(poll_id: str, label: str, invitee_email: str, not_before: int) -> str | None:
    """Poll the organiser's Sent mail (via the configured reader) for
    `invitee_email`'s current link on `poll_id`, sent at/after `not_before`
    (unix seconds). Returns None (never raises) on timeout, a scope error,
    or a persistent transport/HTTP error, so the caller always has a
    fallback path — mirrors resolve_token's own "no path available ->
    SystemExit, otherwise degrade gracefully" contract, just one level up.

    - MailScopeError (403 — GmailScopeError is the same class, provider-
      neutral since WP2) disables the mailbox path immediately — the token
      will never gain the mail-read scope mid-run, so there's nothing to
      retry.
    - Any other httpx.HTTPError (5xx, 429, a second 401 past the client's
      own retry, a connection/timeout failure, ...) is treated as transient:
      retried within this same polling loop rather than propagating and
      killing a run pre-T3 would have simply prompted through. If the
      deadline passes without ever succeeding, the mailbox path is disabled
      for the rest of the run same as a scope error (see _disable_mail_reader).
    - A clean timeout (every call succeeded, nothing ever matched) ALSO
      disables the mailbox path for the rest of the run — see
      _disable_mail_reader's docstring for why one full timeout is enough
      to stop trying, rather than paying the ~90s cost again on every
      remaining call site."""
    global _mail_reader
    reader = _mail_reader
    if reader is None:
        return None
    deadline = _time.monotonic() + _MAILBOX_POLL_TIMEOUT_S
    while True:
        try:
            # Exact To: only (P-M0): Gmail's `to:` search can also match a
            # '+' subaddress of this invitee (EDIT's C), whose link is a
            # different invitee's token for the same poll.
            messages = [m for m in reader.messages_to(invitee_email, not_before) if sent_to(m, invitee_email)]
            link = newest_matching_link(messages, poll_id, not_before_epoch=not_before)
        except MailScopeError as e:
            _disable_mail_reader(f"mail read scope unavailable ({e})")
            return None
        except httpx.HTTPError as e:
            if _time.monotonic() >= deadline:
                _disable_mail_reader(f"mail requests kept failing ({e!r})")
                return None
            _time.sleep(_MAILBOX_POLL_INTERVAL_S)
            continue
        if link:
            return extract_poll_token(link)
        if _time.monotonic() >= deadline:
            _disable_mail_reader(
                f"no {label} ({invitee_email}) email for poll {poll_id} found in the "
                f"organiser's Sent mail within {_MAILBOX_POLL_TIMEOUT_S:.0f}s"
            )
            return None
        _time.sleep(_MAILBOX_POLL_INTERVAL_S)


def resolve_token(
    env_var: str, label: str, poll_id: str, invitee_email: str, not_before: int | None = None,
) -> str:
    """Env var first, THEN mailbox, then interactive prompt.

    A pre-supplied `env_var` is the operator's explicit intent (e.g. "I
    already know this token, don't waste 90s polling for it") and is honoured
    unconditionally before any mailbox poll is attempted — it is NOT merely a
    fallback reached after a mailbox miss/timeout.

    Absent that, and if a GmailClient was configured (configure_gmail_client),
    poll the organiser's Sent folder for a link sent at/after `not_before`
    (defaults to _HARNESS_START_EPOCH — the process's own start time; a call
    site whose token was invalidated mid-run by its OWN action, like the nudge
    step re-issuing it, must pass the moment just before that action instead,
    or a stale-but-already-landed match can be handed back as if it were
    live — see run_nudge_check and newest_matching_link's docstring) and
    return the token straight off the live link, no operator involved.

    Otherwise (no client configured, or the mailbox poll times out or hits a
    persistent error — see _mailbox_token) falls back to the pre-T3
    behaviour: an interactive stdin prompt (stdout may be redirected to a log
    file — see the module docstring — but stdin is not, so this still works
    when the whole run is piped to `> file 2>&1`). Raises SystemExit with a
    clear message if that isn't available either (e.g. a non-interactive/CI
    invocation with no env var set) rather than hanging forever on a read
    from a closed stdin."""
    pre = os.environ.get(env_var)
    if pre:
        return extract_poll_token(pre)
    effective_not_before = _HARNESS_START_EPOCH if not_before is None else not_before
    mailbox = _mailbox_token(poll_id, label, invitee_email, effective_not_before)
    if mailbox:
        return mailbox
    prompt = (
        f"\nwaiting for {label} ({invitee_email}) on poll {poll_id} — "
        f"check that inbox, then paste the personal link (or just the token) "
        f"here and press Enter (or set {env_var} and re-run):\n> "
    )
    if not sys.stdin.isatty():
        raise SystemExit(
            f"{env_var} not set and stdin is not a TTY — cannot prompt for {label}'s "
            f"token. Set {env_var} to the token (or the full personal link) copied "
            f"from {invitee_email}'s inbox."
        )
    print(prompt, end="", flush=True)
    raw = sys.stdin.readline()
    return extract_poll_token(raw)


# --- content assertions' mail read ---------------------------------------------
# Separate from the token relay above: a content check waits for a message it
# KNOWS must arrive, and a missing one is a FAIL, not a reason to fall back.
# Every worker poll mail is sent with its failure swallowed into console.error
# (polls/booking.ts, handlers/polls.ts, polls/route.ts), so the Sent folder is
# the only place a lost send shows up.

_MAIL_WAIT_TIMEOUT_S = 120.0
_MAIL_CHECK_INTERVAL_S = 5.0
# After the expected count arrives, wait this long and read again, so a late
# duplicate is counted rather than missed.
_MAIL_SETTLE_S = 5.0
# Watermarks are taken a little early: Gmail's internalDate / Graph's
# sentDateTime come from the provider's clock, not this machine's.
_MAIL_CLOCK_SKEW_S = 2


class MailUnavailable(RuntimeError):
    """No mailbox reader for this run (mail-read scope not granted, or the
    relay was disabled earlier) — a content check reports SKIP, never PASS."""


def mail_watermark() -> int:
    return int(_time.time()) - _MAIL_CLOCK_SKEW_S


def mark_gap_wait(since: float, now: float) -> float:
    """Seconds to wait (monotonic clock) after a send at `since` before
    taking a mail_watermark that must EXCLUDE that send (a "nothing more
    arrived" count): the watermark is _MAIL_CLOCK_SKEW_S early and the
    provider's clock may lead by as much again."""
    return max(0.0, (2 * _MAIL_CLOCK_SKEW_S + 1) - (now - since))


def fetch_mail(
    to: str, subject: str, not_before: int, *, want_at_least: int = 1,
) -> list[tuple]:
    """Messages to exactly `to` with subject exactly `subject` sent at/after
    `not_before` (select_messages), read through the configured reader.
    Polls until `want_at_least` have landed (or _MAIL_WAIT_TIMEOUT_S), then
    settles and reads once more; want_at_least=0 just settles and reads.
    Raises MailUnavailable without a reader, or on a scope error (and turns
    the reader off for the run); raises the last httpx.HTTPError when every
    read in the window failed."""
    reader = _mail_reader
    if reader is None:
        raise MailUnavailable(
            "no organiser mailbox reader (mail-read scope not granted, or the relay was "
            "disabled earlier in this run) — mail content not verified"
        )
    deadline = _time.monotonic() + _MAIL_WAIT_TIMEOUT_S

    def read() -> list[tuple] | None:
        try:
            return select_messages(reader.messages_to(to, not_before), to=to, subject=subject, not_before=not_before)
        except MailScopeError as e:
            _disable_mail_reader(f"mail read scope unavailable ({e})")
            raise MailUnavailable(f"mail read scope unavailable ({e})") from e
        except httpx.HTTPError:
            if _time.monotonic() >= deadline:
                raise
            return None

    if want_at_least > 0:
        while True:
            got = read()
            if got is not None and len(got) >= want_at_least:
                break
            if _time.monotonic() >= deadline:
                break
            _time.sleep(_MAIL_CHECK_INTERVAL_S)
    _time.sleep(_MAIL_SETTLE_S)
    while True:
        got = read()
        if got is not None:
            return got
        _time.sleep(_MAIL_CHECK_INTERVAL_S)


def mail_check(
    state: "RunState", label: str, to: str, subject: str, not_before: int,
    predicate: Callable[[list[tuple]], str | None], ok_note: str,
) -> list[tuple] | None:
    """One content step: fetch_mail, then `predicate` (None = good). Records
    PASS, FAIL (predicate error, or the mailbox kept failing) or SKIP (no
    reader). Returns the messages on PASS, else None."""
    try:
        messages = fetch_mail(to, subject, not_before)
    except MailUnavailable as e:
        state.skip(label, str(e))
        return None
    except httpx.HTTPError as e:
        state.fail(label, f"mailbox read kept failing: {e!r}")
        return None
    err = predicate(messages)
    if err:
        state.fail(label, f"{subject!r} to {to}: {err}")
        return None
    state.ok(label, ok_note)
    return messages


# =============================================================================
# HTTP helpers (organiser bearer + public/anonymous)
# =============================================================================


def get_whoami(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("GET", "/v1/whoami")
    return r.status_code, safe_json_body(r.text)


def check_whoami(body: dict, expected_email: str, provider: str) -> str | None:
    """Pure predicate behind main()'s preflight GET /v1/whoami guard (WP2.4 —
    poll-smoke had no preflight at all before this): returns an error message
    if `body` (whoami's JSON) doesn't match, else None.

    - `email` must casefold-equal `expected_email` — a wrong A_BEARER should
      fail here, in the first second of the run, not mid-run against a
      confusing 403/404 on a poll it never created.
    - If `body` carries a 'provider' key (additive — worker/src/handlers/
      whoami.ts, WP0 of internal design notes) it must equal
      `provider`: the guard that stops a Google bearer running under
      --provider microsoft from failing twenty minutes in on a confusing
      Graph 401 instead of failing here. A body with no 'provider' key (an
      older worker, pre-WP0) skips that half silently rather than failing."""
    got_email = body.get("email") or ""
    if got_email.casefold() != expected_email.casefold():
        return (
            f"whoami email {got_email!r} does not match expected organiser "
            f"{expected_email!r} — wrong A_BEARER for this run?"
        )
    if "provider" in body:
        got_provider = body.get("provider")
        if got_provider != provider:
            return (
                f"whoami provider {got_provider!r} does not match --provider "
                f"{provider!r} — wrong bearer (or wrong --provider flag) for this run"
            )
    return None


def whoami_provider_warning(body: dict) -> str | None:
    """A one-line stderr warning for when `body` (whoami's JSON) has no
    'provider' key — check_whoami correctly treats that as "skip the
    provider check, don't fail" (an older, pre-WP0 worker), but the OPERATOR
    should still be told: a Google bearer run under --provider microsoft
    will only surface as a confusing Graph 401 later, not fail cleanly here.
    None when 'provider' IS present, whether it matches or not — a mismatch
    there is check_whoami's job, not this one's."""
    if "provider" in body:
        return None
    return (
        "whoami has no provider field — provider guard skipped; a Google "
        "bearer under --provider microsoft will fail later as a Graph 401"
    )


def post_poll(sched: SchedulerClient, body: dict) -> tuple[int, dict]:
    r = sched.request("POST", "/v1/polls", json=body)
    return r.status_code, safe_json_body(r.text)


def get_poll(sched: SchedulerClient, poll_id: str) -> tuple[int, dict]:
    r = sched.request("GET", f"/v1/polls/{poll_id}")
    return r.status_code, safe_json_body(r.text)


def patch_poll(sched: SchedulerClient, poll_id: str, body: dict) -> tuple[int, dict]:
    r = sched.request("PATCH", f"/v1/polls/{poll_id}", json=body)
    return r.status_code, safe_json_body(r.text)


def wait_for_poll_status(
    sched: SchedulerClient, poll_id: str, want: set[str], timeout: float = 60.0, interval: float = 2.0
) -> dict:
    """Poll GET /v1/polls/:id until status is one of `want`. The all-in ->
    book-or-escalate transition is fire-and-forget (waitUntil) behind the
    triggering PUT /response, so this closes that latency the same way
    meeting-smoke.py's wait_for_attendee_accept closes RSVP propagation."""
    deadline = _time.monotonic() + timeout
    last: dict = {}
    while _time.monotonic() < deadline:
        status, body = get_poll(sched, poll_id)
        if status != 200:
            raise AssertionError(f"wait_for_poll_status: GET poll {poll_id}: {status} {body!r}")
        last = body
        if body.get("status") in want:
            return body
        _time.sleep(interval)
    raise AssertionError(
        f"wait_for_poll_status: poll {poll_id} never reached {want!r} within "
        f"{timeout:.0f}s (last status {last.get('status')!r})"
    )


def hold_poll_status(
    sched: SchedulerClient, poll_id: str, want: str, hold_seconds: float = 25.0, interval: float = 3.0
) -> dict:
    """The negative-space counterpart to wait_for_poll_status: asserts the
    poll's status does NOT leave `want` for `hold_seconds` (2026-08-16
    fix-pass — the old all-in trigger booked/escalated within a couple of
    seconds, so this window is generous). Samples on `interval`, stops
    sampling the moment a divergence is seen (no point polling further once
    the assertion has already failed), and hands every observed status to
    poll_status_stayed for the actual pass/fail decision — this function is
    just the live loop around that pure predicate. Raises AssertionError with
    every observed status on failure, same "raise on unmet expectation"
    convention as wait_for_poll_status."""
    deadline = _time.monotonic() + hold_seconds
    observed: list[str] = []
    last_body: dict = {}
    while _time.monotonic() < deadline:
        status, body = get_poll(sched, poll_id)
        if status != 200:
            raise AssertionError(f"hold_poll_status: GET poll {poll_id}: {status} {body!r}")
        last_body = body
        observed.append(body.get("status", ""))
        if body.get("status") != want:
            break
        _time.sleep(interval)
    if not poll_status_stayed(observed, want):
        raise AssertionError(
            f"hold_poll_status: poll {poll_id} did not hold status {want!r} for {hold_seconds:.0f}s "
            f"(observed {observed!r}, last body {last_body!r})"
        )
    return last_body


def wait_for_confirmed_booking(
    sched: SchedulerClient, window_from: str, window_to: str, poll_id: str,
    timeout: float = 10.0, interval: float = 2.0,
) -> dict:
    """P5's confirm-wait: polls GET /v1/bookings until a row for `poll_id`
    reads "confirmed" (poll_booking_rows + booking_wait_outcome), or raises on
    timeout with a message that distinguishes the two failure shapes (see
    booking_wait_timeout_message) — 2026-08-17 adversarial-review finding 1.
    The worker publishes poll status "booked" (casSetBooked,
    polls/booking.ts:609) BEFORE confirmBooking flips the bookings row
    reserving->confirmed (:625), so a one-shot check right after
    wait_for_poll_status observes "booked" can catch a transient "reserving"
    row — this closes that race the same way wait_for_poll_status closes the
    all-in -> auto-book one.

    A 403 {"error":"feature_disabled"} (finding 2: GET /v1/bookings sits
    behind BOOKING_PAGE_ENABLED, which polls don't otherwise need) fails
    immediately with bookings_feature_disabled_message rather than being
    retried or read as a poll bug."""
    deadline = _time.monotonic() + timeout
    start = _time.monotonic()
    rows: list[dict] = []
    while True:
        r = sched.request("GET", "/v1/bookings", params={"from": window_from, "to": window_to})
        body = safe_json_body(r.text)
        if bookings_disabled_by_flag(r.status_code, body):
            raise AssertionError(bookings_feature_disabled_message())
        if r.status_code != 200:
            raise AssertionError(f"wait_for_confirmed_booking: GET /v1/bookings: {r.status_code} {body!r}")
        rows = poll_booking_rows(body.get("bookings", []), poll_id)
        outcome = booking_wait_outcome(rows)
        if outcome == "confirmed":
            return rows[0]
        if _time.monotonic() >= deadline:
            raise AssertionError(
                booking_wait_timeout_message(outcome, poll_id, _time.monotonic() - start, rows)
            )
        _time.sleep(interval)


def public_grid(public: httpx.Client, url: str, poll_id: str, token: str) -> tuple[int, dict]:
    r = public.get(f"{url}/poll/{poll_id}/grid", params={"t": token})
    return r.status_code, safe_json_body(r.text)


def public_put_response(
    public: httpx.Client, url: str, poll_id: str, token: str, cells: list[str], name: str, hide_name: bool = False
) -> tuple[int, dict]:
    r = public.put(
        f"{url}/poll/{poll_id}/response",
        params={"t": token},
        json={
            "cells": [{"cell": c, "state": "free"} for c in cells],
            "hideName": hide_name,
            "name": name,
        },
    )
    return r.status_code, safe_json_body(r.text)


# =============================================================================
# Poll body builders
# =============================================================================


def poll_range(now: datetime) -> tuple[str, str]:
    start = (now + timedelta(days=1)).date().isoformat()
    end = (now + timedelta(days=7)).date().isoformat()
    return start, end


def bookbest_poll_range(now: datetime) -> tuple[str, str]:
    """BOOKBEST's own range (+3 -> +9 days out), separate from the shared
    poll_range's +1 -> +7 used by every other mode. The two ranges DO
    overlap (days +3..+7) — the real separation from what
    HAPPY/UNHAPPY/HIDDEN/GUESTWAIT paint is selector DIRECTION, not range
    disjointness: overlapping_choice/disjoint_choices pick from the sorted
    EARLIEST offered cells, bookbest_cell_choice picks the LATEST qualifying
    one (see that function's docstring). The wider start (+3d, not +1d)
    exists so bookbest_cell_choice has room to find a slot well clear of the
    min-notice frontier."""
    start = (now + timedelta(days=3)).date().isoformat()
    end = (now + timedelta(days=9)).date().isoformat()
    return start, end


def bookbest_cell_choice(paintable: list[str], now: datetime) -> str:
    """Choose a BOOKBEST cell that is the structural opposite of the
    zero-slack lone hole that sank a live run (todo.md "poll-smoke BOOKBEST
    stakes its only candidate on a zero-slack slot": paintableCells[0] landed
    on a 30-minute hole with zero slack, and a boundary shift between the
    grid read and the booking engine's fresh re-validation deleted the only
    candidate). In order:
      1. keep only cells >= 48h out from `now` — clear of dev's
         MEETING_MIN_NOTICE_MINUTES and any near-now busy edge. Belt-and-
         braces: with BOOKBEST's own +3d range start (bookbest_poll_range)
         the earliest possible offered cell is already ~49h out, so this
         floor should never actually reject anything in practice — it's an
         explicit guard, not a load-bearing filter;
      2. of those, keep only cells whose BOTH 30-minute neighbours
         (cell -30min, cell +30min) are also in `paintable` — the middle of
         a contiguous >= 90-minute free run, so losing either boundary edge
         still leaves the cell bookable. Compared as INSTANTS, not string
         renderings: the worker's grid always emits millisecond-precision
         timestamps (`new Date(t).toISOString()`, worker/src/polls/grid.ts),
         so re-rendering a computed neighbour via Python's bare-second
         isoformat() would never match the worker's ".000Z" strings — same
         Z/offset/ms-precision trap _instants_equal guards against in
         bin/regression-smoke.py;
      3. pick the chronologically latest survivor (latest day, then latest
         time-of-day that day) — an afternoon-leaning pick, deliberately a
         different time-of-day band from overlapping_choice/disjoint_choices'
         sorted-earliest (morning) selections.
    Deterministic for a given (paintable, now). Raises AssertionError naming
    the full offered list if nothing survives step 2 — fail loudly at PAINT
    time, not as a 409 no_qualifying_slot at booking time."""
    uniq = sorted(set(paintable))
    parsed = {cell: datetime.fromisoformat(cell) for cell in uniq}
    have_instants = set(parsed.values())
    floor = now + timedelta(hours=48)

    def has_both_neighbours(cell: str) -> bool:
        dt = parsed[cell]
        return (dt - timedelta(minutes=30)) in have_instants and (dt + timedelta(minutes=30)) in have_instants

    candidates = [c for c in uniq if parsed[c] >= floor and has_both_neighbours(c)]
    if not candidates:
        raise AssertionError(
            f"bookbest_cell_choice: no cell >=48h out with both 30-min neighbours "
            f"also paintable, among {uniq!r}"
        )
    return max(candidates, key=lambda c: parsed[c])


def short_deadline(now: datetime, hours: float = 2.0) -> str:
    return (now + timedelta(hours=hours)).isoformat().replace("+00:00", "Z")


def deadline_extension_target(current_deadline_iso: str, range_end: str, extend_hours: float = 1.0) -> str:
    """EDIT mode's deadline-arm PATCH target: `current_deadline_iso` +
    `extend_hours`, capped so it never crosses validateDeadline's own ceiling
    (23:59:59 UTC on `range_end`, `worker/src/handlers/polls.ts:296`) — capped
    a minute short of that (23:59:00Z) as margin against the few-second gap
    between this computation and the PATCH actually landing.

    Deliberately derived from the poll's ACTUAL current deadline (read back
    via getMeetingPoll after creation), not an assumed/hardcoded value:
    POLL_SMOKE_DEADLINE_HOURS can widen create_poll_body's 2h default (see
    that env var's docstring) for operators relying on the slower
    interactive/manual token-relay path, and a fixed "+Nh from an assumed
    default" would silently stop tracking the real deadline once that env
    var is set.

    Raises AssertionError if there is no room left to extend into (the
    current deadline is already at/after the capped ceiling) — a setup bug
    (an operator-widened deadline eating the whole range), not something to
    silently paper over with a same-or-earlier "extension"."""
    current = datetime.fromisoformat(current_deadline_iso.replace("Z", "+00:00"))
    ceiling = datetime.fromisoformat(f"{range_end}T23:59:00+00:00")
    target = min(current + timedelta(hours=extend_hours), ceiling)
    if target <= current:
        raise AssertionError(
            f"deadline_extension_target: no room to extend past {current_deadline_iso!r} "
            f"within rangeEnd {range_end!r} (ceiling {ceiling.isoformat()!r})"
        )
    return target.isoformat().replace("+00:00", "Z")


def create_poll_body(
    title_suffix: str,
    invitees: list[dict],
    now: datetime,
    deadline_hours: float | None = None,
    range_fn: Callable[[datetime], tuple[str, str]] = poll_range,
) -> dict:
    # "Short deadline" per the task card, but tunable: token capture is
    # mailbox-first since the 2026-08-17 Gmail relay (resolve_token), but the
    # relay can be unavailable (scope not consented, circuit-broken mid-run),
    # dropping the operator back to the manual email-relay path, which can
    # take longer than a couple of hours in the worst case.
    # POLL_SMOKE_DEADLINE_HOURS lets an operator widen it for such a run
    # without editing the script; the 2h default stays short for unattended
    # runs with the relay active. The env-var default governs every
    # create_poll_body call that doesn't pass deadline_hours explicitly — the
    # main BOOKBEST poll pins its own 72h (run_bookbest_mode); the
    # BOOKBEST-zero poll keeps the default.
    if deadline_hours is None:
        deadline_hours = float(os.environ.get("POLL_SMOKE_DEADLINE_HOURS", "2"))
    rng_start, rng_end = range_fn(now)
    return {
        "title": f"{HARNESS_TITLE_PREFIX} {title_suffix}",
        "invitees": invitees,
        "durationMin": 30,
        "rangeStart": rng_start,
        "rangeEnd": rng_end,
        "deadlineUtc": short_deadline(now, deadline_hours),
        "location": {"kind": "phone", "detail": "+61 4 0000 0000"},
        "guestLink": False,
    }


# =============================================================================
# Cleanup — direct D1, lineage-robust (title-prefix match), mirrors
# booking-smoke.py's cleanup_booking_row / reset-smoke-env.py's title sweep
# =============================================================================


def wipe_harness_polls(d1: DevD1, dry_run: bool = False) -> int:
    """Delete every poll this harness created (title LIKE '[pollsmoke]%'),
    cascading through poll_responses -> poll_invitees -> bookings -> polls.
    Direct D1: there is no DELETE endpoint for any of these tables. Returns
    the number of poll rows deleted (0 in dry-run, which only reports)."""
    prefix = HARNESS_TITLE_PREFIX.replace("'", "''")
    like = f"{prefix}%"
    rows = d1.query(f"SELECT id FROM polls WHERE title LIKE {sql_str(like)}")
    poll_ids = [r["id"] for r in rows if isinstance(r.get("id"), str)]
    if dry_run or not poll_ids:
        return 0
    id_list = ",".join(sql_str(pid) for pid in poll_ids)
    d1.execute(
        f"DELETE FROM poll_responses WHERE invitee_id IN "
        f"(SELECT id FROM poll_invitees WHERE poll_id IN ({id_list}))"
    )
    d1.execute(f"DELETE FROM poll_invitees WHERE poll_id IN ({id_list})")
    d1.execute(f"DELETE FROM bookings WHERE poll_id IN ({id_list})")
    d1.execute(f"DELETE FROM polls WHERE id IN ({id_list})")
    return len(poll_ids)


def manual_poll_cleanup_hint(wrangler_env: str = "dev") -> str:
    return (
        "D1_DATABASE_ID not set — poll rows NOT deleted automatically. Clean up manually:\n"
        f"    cd worker && npx wrangler d1 execute DB --env {wrangler_env} --remote --command "
        f'"DELETE FROM poll_responses WHERE invitee_id IN (SELECT id FROM poll_invitees '
        f"WHERE poll_id IN (SELECT id FROM polls WHERE title LIKE '{HARNESS_TITLE_PREFIX}%')); "
        f"DELETE FROM poll_invitees WHERE poll_id IN (SELECT id FROM polls WHERE title LIKE "
        f"'{HARNESS_TITLE_PREFIX}%'); DELETE FROM bookings WHERE poll_id IN (SELECT id FROM polls "
        f"WHERE title LIKE '{HARNESS_TITLE_PREFIX}%'); DELETE FROM polls WHERE title LIKE "
        f"'{HARNESS_TITLE_PREFIX}%'\""
    )


def cleanup_verification_sql(poll_ids: set[str]) -> list[tuple[str, str]]:
    """(table, COUNT query) pairs that must all read 0 after
    wipe_harness_polls: every [pollsmoke] poll, and this run's poll ids'
    poll_invitees/bookings rows (the polls rows are gone by then, so those
    two key on the ids, not a subquery). Each query aliases its count `n`."""
    like = f"{HARNESS_TITLE_PREFIX.replace("'", "''")}%"
    out = [("polls", f"SELECT COUNT(*) AS n FROM polls WHERE title LIKE {sql_str(like)}")]
    if poll_ids:
        id_list = ",".join(sql_str(pid) for pid in sorted(poll_ids))
        out.append(("poll_invitees", f"SELECT COUNT(*) AS n FROM poll_invitees WHERE poll_id IN ({id_list})"))
        out.append(("bookings", f"SELECT COUNT(*) AS n FROM bookings WHERE poll_id IN ({id_list})"))
    return out


def cleanup_residue(wiped: int, poll_ids: set[str], counts: dict[str, int]) -> list[str]:
    """P-L: what the wipe left behind — fewer polls wiped than this run
    created, or any post-wipe count above 0. Empty when clean."""
    problems: list[str] = []
    if wiped < len(poll_ids):
        problems.append(f"wipe deleted {wiped} poll row(s) but this run created {len(poll_ids)}")
    for table, n in counts.items():
        if n:
            problems.append(f"{table}: {n} row(s) left after the wipe")
    return problems


def run_verdict(results: list["StepResult"], not_cleaned: list[str]) -> tuple[int, str]:
    """(exit code, terminal line). A failed step -> 1. R4: residue after an
    otherwise green run -> 1 too (the CLEANUP block names it). Nothing run,
    or every step skipped -> 2 (nothing genuinely exercised). A run with
    some skips is 0 but never prints "ALL PASS"."""
    failures = [r for r in results if r.status == "FAIL"]
    if failures:
        return 1, f"{len(failures)} step(s) FAILED"
    if not_cleaned:
        return 1, f"steps passed but cleanup left {len(not_cleaned)} item(s) behind — see CLEANUP — NOT cleaned"
    skipped = [r for r in results if r.status == "SKIP"]
    if not results or len(skipped) == len(results):
        return 2, "nothing genuinely exercised"
    if skipped:
        return 0, f"no failures; {len(skipped)} step(s) SKIPPED"
    return 0, "ALL PASS"


# =============================================================================
# Steps
# =============================================================================


@dataclass
class StepResult:
    label: str
    passed: bool
    notes: str = ""
    status: str = ""  # PASS | FAIL | SKIP; derived from `passed` when unset

    def __post_init__(self) -> None:
        if not self.status:
            self.status = "PASS" if self.passed else "FAIL"


@dataclass
class RunState:
    results: list[StepResult] = field(default_factory=list)
    poll_ids: set[str] = field(default_factory=set)
    event_ids: set[str] = field(default_factory=set)
    # Proposed plans P6's resolve stored; cleanup deletes them (cleanup_plans).
    plan_hashes: set[str] = field(default_factory=set)

    def ok(self, label: str, notes: str = "") -> None:
        print(f"{label} PASS" + (f" — {notes}" if notes else ""))
        self.results.append(StepResult(label, True, notes, status="PASS"))

    def fail(self, label: str, notes: str) -> None:
        print(f"{label} FAIL — {notes}")
        self.results.append(StepResult(label, False, notes, status="FAIL"))

    def skip(self, label: str, notes: str) -> None:
        # A check that could not run (no mailbox reader, no D1). Never a
        # PASS: run_verdict keeps "ALL PASS" for runs with no skips.
        print(f"{label} SKIP — {notes}")
        self.results.append(StepResult(label, False, notes, status="SKIP"))

    def soft_note(self, label: str, notes: str) -> None:
        # A step that is not a pass/fail against THIS harness's code — e.g. a
        # documented gap between the plan and the currently-merged behaviour
        # (see P6). Recorded but never fails the run.
        print(f"{label} NOTE — {notes}")


def find_event(cal: CalendarLike, event_id: str, window_from: str, window_to: str) -> dict | None:
    """The event with `event_id` from a fresh events.list over the window."""
    return next((e for e in cal.list_events(window_from, window_to) if e.get("id") == event_id), None)


def attendee_set(event: dict) -> set[str]:
    return {(a.get("email") or "").lower() for a in (event.get("attendees") or [])}


def live_poll_bookings(sched: SchedulerClient, poll_id: str, window_from: str, window_to: str) -> list[dict]:
    """GET /v1/bookings rows for `poll_id` (any status). Raises AssertionError
    on a non-200, naming the BOOKING_PAGE_ENABLED dependency on its 403."""
    r = sched.request("GET", "/v1/bookings", params={"from": window_from, "to": window_to})
    body = safe_json_body(r.text)
    if bookings_disabled_by_flag(r.status_code, body):
        raise AssertionError(bookings_feature_disabled_message())
    if r.status_code != 200:
        raise AssertionError(f"GET /v1/bookings: {r.status_code} {body!r}")
    return poll_booking_rows(body.get("bookings", []), poll_id)


def check_cancelled(sched: SchedulerClient, poll_id: str, window_from: str, window_to: str) -> str | None:
    """P-M5: after a 200 cancel, a GET re-read shows cancelled with no slot
    and no event, and no bookings row exists for the poll."""
    status, after = get_poll(sched, poll_id)
    if status != 200:
        return f"GET poll after cancel: {status} {after!r}"
    err = cancelled_poll_ok(after)
    if err:
        return err
    try:
        rows = live_poll_bookings(sched, poll_id, window_from, window_to)
    except AssertionError as e:
        return str(e)
    if rows:
        return f"cancelled poll has bookings row(s): {rows!r}"
    return None


def check_booked_event(
    cal: CalendarLike, env: "PollSmokeEnv", *, event_id: str, slot: str, title: str, poll_id: str,
    want_attendees: set[str], window_from: str, window_to: str,
) -> tuple[dict | None, str | None]:
    """Re-read the booked event and hold it to the booking (P-E1): found,
    attendees exactly `want_attendees`, event_matches_booking."""
    event = find_event(cal, event_id, window_from, window_to)
    if event is None:
        return None, f"calendar event {event_id} not found via events.list"
    got = attendee_set(event)
    want = {e.lower() for e in want_attendees}
    if got != want:
        return event, f"event attendees {sorted(got)!r} != expected {sorted(want)!r}"
    err = event_matches_booking(
        event, slot_utc=slot, duration_min=POLL_DURATION_MIN, title=title, poll_id=poll_id, provider=env.provider,
    )
    return event, err


def read_status_page(sched: SchedulerClient, poll_id: str) -> tuple[int, str]:
    r = sched.request("GET", f"/poll/{poll_id}/status")
    return r.status_code, r.text


def read_mailbox(to: str, not_before: int) -> list[tuple]:
    """Everything the reader returns for `to` since `not_before`, read once
    after _MAIL_SETTLE_S (for a "nothing else arrived" check). Same
    MailUnavailable / HTTPError contract as fetch_mail."""
    reader = _mail_reader
    if reader is None:
        raise MailUnavailable("no organiser mailbox reader — mail content not verified")
    _time.sleep(_MAIL_SETTLE_S)
    deadline = _time.monotonic() + _MAIL_WAIT_TIMEOUT_S
    while True:
        try:
            return reader.messages_to(to, not_before)
        except MailScopeError as e:
            _disable_mail_reader(f"mail read scope unavailable ({e})")
            raise MailUnavailable(f"mail read scope unavailable ({e})") from e
        except httpx.HTTPError:
            if _time.monotonic() >= deadline:
                raise
            _time.sleep(_MAIL_CHECK_INTERVAL_S)


def check_no_meeting_import(
    sched: SchedulerClient, cal: CalendarLike, state: RunState, *,
    poll_id: str, event_id: str, slot: str, window_from: str, window_to: str,
) -> bool:
    """P6 — a booked poll meeting is never imported as a movable task
    (meetings/identify.ts excludes optical_poll_id events before any other
    check). Resolve the booked slot's days so the owned-meeting import
    actually runs, then: no task row, and the event has not moved. A 200
    resolve stores a proposed plan; its hash goes to state.plan_hashes for
    cleanup_plans. Returns False on FAIL."""
    w_start, w_end = resolve_window_for_slot(slot)
    r = sched.request(
        "POST", "/v1/resolve", json={"window_start": f"{w_start.isoformat()}T00:00", "window_end": f"{w_end.isoformat()}T00:00"},
    )
    if r.status_code not in (200, 422):
        state.fail("P6", f"POST /v1/resolve over {w_start}..{w_end}: {r.status_code} {r.text[:300]!r}")
        return False
    resolve_status = r.status_code
    plan_hash = safe_json_body(r.text).get("plan_hash")
    if isinstance(plan_hash, str) and plan_hash:
        state.plan_hashes.add(plan_hash)
    r = sched.request("GET", "/v1/tasks")
    if r.status_code != 200:
        state.fail("P6", f"GET /v1/tasks: {r.status_code} {r.text[:300]!r}")
        return False
    imported = [t for t in safe_json_body(r.text).get("tasks", []) if task_is_pollsmoke_meeting_import(t, {event_id})]
    if imported:
        state.fail("P6", f"booked poll event {event_id} was imported as task row(s): {imported!r}")
        return False
    event = find_event(cal, event_id, window_from, window_to)
    if event is None:
        state.fail("P6", f"booked event {event_id} gone after the resolve")
        return False
    if not instants_equal(_event_instant(event.get("start")), slot):
        state.fail("P6", f"booked event moved after the resolve: start {event.get('start')!r} != {slot!r}")
        return False
    if ((event.get("extendedProperties") or {}).get("private") or {}).get("optical_poll_id") != poll_id:
        state.fail("P6", f"booked event lost its optical_poll_id tag after the resolve: {event!r}")
        return False
    state.ok(
        "P6",
        f"resolve over {w_start}..{w_end} ({resolve_status}) imported no task for event {event_id}; "
        f"event still at {slot} with optical_poll_id",
    )
    return True


def reset_organiser_mail_cap(d1: DevD1, subject: str) -> str:
    """Delete the organiser's outbound_mail_counts rows (migration 0044) so
    one run's third-party mail can't hit OUTBOUND_MAIL_DAILY_CAP left over
    from earlier runs the same UTC day (EDIT-deadline then 429s
    mail_cap_exceeded). Smoke D1s only: from_environ has already passed
    assert_dev_db. Returns a one-line note for the run log."""
    n = d1.execute_changes(f"DELETE FROM outbound_mail_counts WHERE subject = {sql_str(subject)}")
    return f"reset {subject}'s outbound mail cap counter ({n} row(s) deleted)"


def cleanup_plans(sched: SchedulerClient, plan_hashes: set[str]) -> tuple[list[str], list[str]]:
    """Delete each proposed plan P6's resolve stored (DELETE
    /v1/plans/{hash} -> 204) and re-read it (GET -> 404). Returns
    (cleaned, not_cleaned) lines for the CLEANUP block."""
    cleaned: list[str] = []
    not_cleaned: list[str] = []
    for plan_hash in sorted(plan_hashes):
        try:
            r = sched.request("DELETE", f"/v1/plans/{plan_hash}")
            already_gone = r.status_code == 404  # a later replan superseded it
            if r.status_code != 204 and not already_gone:
                not_cleaned.append(f"proposed plan {plan_hash} NOT deleted: DELETE {r.status_code} {r.text[:200]!r}")
                continue
            r = sched.request("GET", f"/v1/plans/{plan_hash}")
            if r.status_code != 404:
                not_cleaned.append(f"proposed plan {plan_hash} still readable after DELETE: GET {r.status_code}")
                continue
            how = "already gone" if already_gone else "deleted"
            cleaned.append(f"proposed plan {plan_hash} {how} (re-read: 404)")
        except httpx.HTTPError as e:
            not_cleaned.append(f"proposed plan {plan_hash} NOT deleted: {e!r}")
    return cleaned, not_cleaned


def run_happy_path(env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState) -> None:
    now = datetime.now(timezone.utc)
    organiser_email = env.organiser.expected_email
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke B"},
    ]
    poll_body_req = create_poll_body("P1 happy", invitees, now)
    poll_title = poll_body_req["title"]
    status, body = post_poll(sched, poll_body_req)
    if status != 201:
        if status == 403 and body.get("error") == "feature_disabled":
            state.soft_note("P1", "MEETING_POLL_ENABLED is not on for this deployment — SKIPPING the whole run")
            raise SystemExit(2)
        if awaiting_agent_confirmation(status, body):
            # Stop before the other modes each fail the same way; the stored
            # pending action expires unconfirmed in 24 h and sends nothing.
            raise SystemExit(f"P1 FAIL — {agent_confirm_gated_message()}")
        state.fail("P1", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)
    status_url = body.get("statusUrl")
    state.ok("P1", f"poll {poll_id} created")

    # P2 — what the API can prove at create time: both invitees are
    # registered against the poll, unresponded. (The invite mail itself is
    # proven by the relay: every token below is mined out of it.)
    status, poll_body = get_poll(sched, poll_id)
    if status != 200:
        state.fail("P2", f"GET poll: {status} {poll_body!r}")
        return
    got_emails = {i["email"] for i in poll_body.get("invitees", [])}
    want_emails = {env.invitee_a_email, env.invitee_b_email}
    if got_emails != want_emails or any(i["responded"] for i in poll_body["invitees"]):
        state.fail("P2", f"invitees not registered as expected: {poll_body.get('invitees')!r}")
        return
    state.ok("P2", "both invitees registered, unresponded")

    token_a = resolve_token("INVITEE_A_TOKEN", "invitee A", poll_id, env.invitee_a_email)
    token_b = resolve_token("INVITEE_B_TOKEN", "invitee B", poll_id, env.invitee_b_email)

    # P3 — invitee A
    status, grid_a = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or "paintableCells" not in grid_a:
        state.fail("P3", f"GET grid (A): {status} {grid_a!r}")
        return
    try:
        cells = overlapping_choice(grid_a["paintableCells"], count=2)
    except ValueError as e:
        state.fail("P3", str(e))
        return
    p3_mark = mail_watermark()
    status, resp_a = public_put_response(public, env.url, poll_id, token_a, cells, "Poll Smoke A")
    if status != 200:
        state.fail("P3", f"PUT response (A): {status} {resp_a!r}")
        return
    if not grid_response_has_who_arrays(resp_a.get("aggregate", {})):
        state.fail("P3", f"aggregate missing freeWho/ifNeededWho (decision D3/M3 contract): {resp_a.get('aggregate')!r}")
        return
    want_agg = expected_single_painter_aggregate(cells, "Poll Smoke A")
    if resp_a.get("aggregate") != want_agg:
        state.fail("P3", f"aggregate {resp_a.get('aggregate')!r} != exactly A's two free cells {want_agg!r}")
        return
    state.ok("P3", f"invitee A painted {cells!r}; aggregate is exactly those cells, free 1, freeWho [A]")
    mail_check(
        state, "P3-mail", organiser_email, subject_response_saved("Poll Smoke A", poll_title), p3_mark,
        lambda m: response_saved_mail_ok(m, "Poll Smoke A", 1, 2),
        "organiser got exactly 1 first-response notice for A ('1 of 2 invitees')",
    )

    # STATUS — organiser status page (bearer path). Placed HERE deliberately:
    # A has responded and B has not, so the poll is definitely still "open"
    # with a mixed roster, and this is BEFORE P4's PUT, which fires the
    # all-in -> auto-book race.
    status, status_html = read_status_page(sched, poll_id)
    if status != 200:
        state.fail("STATUS", f"GET status page: {status} {status_html[:300]!r}")
        return
    if not status_page_has_landmarks(status_html, poll_title, ["Poll Smoke A", "Poll Smoke B"]):
        state.fail("STATUS", f"status page missing title/invitee-name landmarks: {status_html[:300]!r}")
        return
    if not status_page_has_icon_aggregate(status_html):
        state.fail(
            "STATUS",
            f"aggregate table missing icon markup (av-free/legend/two-tier header — Card A "
            f"fix-pass): {status_html[:500]!r}",
        )
        return
    roster = status_page_roster_states(status_html)
    if roster != {"Poll Smoke A": "responded", "Poll Smoke B": "waiting"}:
        state.fail("STATUS", f"roster states {roster!r} != A responded, B waiting")
        return
    owner_tz = status_page_owner_tz(status_html)
    try:
        painted_cols = [format_in_tz(c, owner_tz or "") for c in cells]
    except (ValueError, KeyError) as e:
        state.fail("STATUS", f"status page owner tz {owner_tz!r} unusable: {e}")
        return
    columns = status_page_aggregate_columns(status_html)
    if columns != painted_cols:
        state.fail("STATUS", f"aggregate columns {columns!r} != A's painted cells in {owner_tz} {painted_cols!r}")
        return
    # Every non-dropped invitee is required, so with B unresponded no slot
    # qualifies yet (handlers/polls.ts rankPollCandidates + scoreSlot).
    candidates = status_page_candidate_starts(status_html)
    if candidates or "No candidate times yet." not in _section(status_html, "Top candidate times"):
        state.fail("STATUS", f"candidates {candidates!r} listed while B (required) has not responded")
        return
    state.ok(
        "STATUS",
        f"status page 200s: title + names, icon aggregate with exactly A's cells ({owner_tz}), "
        f"roster A responded / B waiting, no candidates while B is out",
    )

    # STATUS-link (P-S1) — the statusUrl createMeetingPoll returned opens the
    # same page without a bearer; a tampered token is a 404.
    status_token = status_url_shape(status_url, poll_id)
    if not status_token:
        state.fail("STATUS-link", f"create response statusUrl is not /poll/{poll_id}/status?t=…: {status_url!r}")
        return
    r = public.get(f"{env.url}/poll/{poll_id}/status", params={"t": status_token})
    if r.status_code != 200 or not status_page_has_landmarks(r.text, poll_title, ["Poll Smoke A", "Poll Smoke B"]):
        state.fail("STATUS-link", f"statusUrl without a bearer: {r.status_code} {r.text[:300]!r}")
        return
    r = public.get(f"{env.url}/poll/{poll_id}/status", params={"t": tamper_token(status_token)})
    if r.status_code != 404:
        state.fail("STATUS-link", f"tampered status token answered {r.status_code}, expected 404")
        return
    state.ok("STATUS-link", "statusUrl opens the status page with no bearer; a tampered token is 404")

    # P4 — invitee B, SAME cells (guarantees an intersection -> auto-book)
    status, grid_b = public_grid(public, env.url, poll_id, token_b)
    if status != 200:
        state.fail("P4", f"GET grid (B): {status} {grid_b!r}")
        return
    offered = set(grid_b.get("paintableCells", []))
    if not set(cells).issubset(offered):
        state.fail("P4", f"A's chosen cells {cells!r} not all offered to B: {sorted(offered)!r}")
        return
    p4_mark = mail_watermark()
    status, resp_b = public_put_response(public, env.url, poll_id, token_b, cells, "Poll Smoke B")
    if status != 200:
        state.fail("P4", f"PUT response (B): {status} {resp_b!r}")
        return
    state.ok("P4", f"invitee B painted the same cells {cells!r} (overlapping)")
    mail_check(
        state, "P4-mail", organiser_email, subject_response_saved("Poll Smoke B", poll_title), p4_mark,
        lambda m: response_saved_mail_ok(m, "Poll Smoke B", 2, 2),
        "organiser got exactly 1 first-response notice for B ('2 of 2 invitees')",
    )

    # P5 — auto-book
    try:
        booked = wait_for_poll_status(sched, poll_id, {"booked", "needs_attention"})
    except AssertionError as e:
        state.fail("P5", str(e))
        return
    if booked["status"] != "booked":
        state.fail("P5", f"expected booked, got {booked['status']!r} (candidates may not actually intersect): {booked!r}")
        return
    event_id = booked.get("gcalEventId")
    slot = booked.get("bookedSlotUtc")
    if not event_id or not slot:
        state.fail("P5", f"booked poll missing gcalEventId/bookedSlotUtc: {booked!r}")
        return
    state.event_ids.add(event_id)
    if not slot_in_cells(slot, cells):
        state.fail("P5", f"booked slot {slot!r} is not one of the painted cells {cells!r}")
        return

    window_from = (now - timedelta(days=1)).isoformat()
    window_to = (now + timedelta(days=8)).isoformat()
    _event, err = check_booked_event(
        cal, env, event_id=event_id, slot=slot, title=poll_title, poll_id=poll_id,
        want_attendees={env.invitee_a_email, env.invitee_b_email}, window_from=window_from, window_to=window_to,
    )
    if err:
        state.fail("P5", err)
        return

    # Short retry loop, not a one-shot check: the worker publishes poll status
    # "booked" BEFORE confirmBooking flips the bookings row reserving->
    # confirmed — see wait_for_confirmed_booking's docstring.
    try:
        row = wait_for_confirmed_booking(sched, window_from, window_to, poll_id)
    except AssertionError as e:
        state.fail("P5", str(e))
        return
    err = booking_row_matches(row, slot, event_id, poll_id)
    if err:
        state.fail("P5", err)
        return
    state.ok(
        "P5",
        f"poll booked at painted cell {slot}; event {event_id} starts there, +30 min, title/description/"
        f"optical_poll_id, both attendees required; bookings row confirmed with the same slot and event",
    )
    mail_check(
        state, "P5-mail", organiser_email, subject_you_booked(poll_title), p4_mark,
        lambda m: booked_mail_ok(m, {"Poll Smoke A", "Poll Smoke B"}, set()),
        "organiser got exactly 1 'You booked' naming A and B on the invite, no private notices",
    )

    if not check_no_meeting_import(
        sched, cal, state, poll_id=poll_id, event_id=event_id, slot=slot, window_from=window_from, window_to=window_to,
    ):
        return

    # P7 — cancel on an already-booked poll must be refused (the CAS guard in
    # handlers/polls.ts's cancel handler).
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 409:
        state.fail("P7", f"expected 409 cancelling an already-booked poll, got {r.status_code} {r.text[:300]!r}")
        return
    cancel_body = safe_json_body(r.text)
    if cancel_body.get("error") != "invalid_status":
        state.fail("P7", f"expected error=invalid_status cancelling a booked poll, got {cancel_body!r}")
        return
    state.ok("P7", "cancel on the booked poll correctly refused (409 invalid_status)")


def run_nudge_check(env: PollSmokeEnv, sched: SchedulerClient, public: httpx.Client, state: RunState) -> None:
    now = datetime.now(timezone.utc)
    window_from = (now - timedelta(days=1)).isoformat()
    window_to = (now + timedelta(days=8)).isoformat()
    nudge_email = os.environ.get("NUDGE_INVITEE_EMAIL", env.invitee_a_email)
    body_req = create_poll_body("NUDGE", [{"email": nudge_email, "name": "Poll Smoke Nudge Target"}], now)
    title = body_req["title"]
    status, body = post_poll(sched, body_req)
    if status != 201:
        state.fail("NUDGE", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)

    status, poll_body = get_poll(sched, poll_id)
    if status != 200 or not nudge_is_permitted(poll_body.get("status", "")):
        state.fail("NUDGE", f"poll not open before nudge: {status} {poll_body!r}")
        return

    # The invite's link, captured BEFORE the nudge (P-M3).
    old_token = resolve_token("NUDGE_OLD_TOKEN", "the nudge target's invite link", poll_id, nudge_email)
    # Live BEFORE the nudge, so NUDGE-same-link compares against a link that
    # really is this poll's (a stale token from the shell fails here).
    status, grid_before = public_grid(public, env.url, poll_id, old_token)
    if status != 200 or not grid_is_unlocked(grid_before):
        state.fail("NUDGE", f"invite link not live before the nudge (stale NUDGE_OLD_TOKEN?): {status} {grid_before!r}")
        return

    # Captured immediately BEFORE the nudge POST: the mailbox must hand back
    # the link the NUDGE mailed, not the invite's, or NUDGE-same-link would
    # compare the invite's link with itself (see newest_matching_link and
    # resolve_token).
    nudge_not_before = int(_time.time())
    r = sched.request("POST", f"/v1/polls/{poll_id}/nudge")
    if r.status_code != 200:
        state.fail("NUDGE", f"POST nudge: {r.status_code} {r.text[:300]!r}")
        return
    nudge_body = safe_json_body(r.text)
    if (nudge_body.get("nudged") != [nudge_email] or nudge_body.get("totalCount") != 1
            or nudge_body.get("respondedCount") != 0):
        state.fail("NUDGE", f"unexpected nudge response (want nudged=[{nudge_email}], 0 of 1): {nudge_body!r}")
        return
    state.ok("NUDGE-send", f"nudged {nudge_email!r} on open poll {poll_id} (0 of 1 responded)")

    fresh_token = resolve_token(
        "NUDGE_TOKEN", "the nudge target", poll_id, nudge_email, not_before=nudge_not_before,
    )

    # NUDGE-same-link — the deadline is unchanged, so the nudge re-issues the
    # invite's own link (the token's expiry is deadline + 7 days, absolute):
    # the mailed link is the invite's, and the invite's link still opens.
    if fresh_token != old_token:
        state.fail("NUDGE-same-link", "the nudge mailed a different link than the invite's (deadline unchanged), "
                                      "so the invite's link has been re-issued away")
        return
    status, grid_old = public_grid(public, env.url, poll_id, old_token)
    if status != 200 or not grid_is_unlocked(grid_old):
        state.fail("NUDGE-same-link", f"the invite's link no longer resolves after the nudge: {status} {grid_old!r}")
        return
    r = public.get(f"{env.url}/poll/{poll_id}", params={"t": old_token})
    if r.status_code != 200 or not bootstrap_attrs_present(r.text, poll_id, old_token):
        state.fail("NUDGE-same-link", f"the invite's link's page no longer bootstraps it: {r.status_code} {r.text[:300]!r}")
        return
    state.ok("NUDGE-same-link", "the nudge mailed the invite's own link, and it still opens (grid 200, page bootstraps it)")

    r = public.get(f"{env.url}/poll/{poll_id}", params={"t": fresh_token})
    if r.status_code != 200:
        state.fail("NUDGE-resolve", f"GET nudged link: {r.status_code}")
        return
    html_text = r.text
    if not bootstrap_attrs_present(html_text, poll_id, fresh_token):
        state.fail("NUDGE-resolve", "page did not bootstrap with the freshly nudged data-poll-id/data-token")
        return
    asset_path = client_asset_src(html_text)
    if not asset_path:
        state.fail("NUDGE-resolve", f"page did not reference the hashed client module: {html_text[:300]!r}")
        return
    r = public.get(f"{env.url}{asset_path}")
    if r.status_code != 200 or "text/javascript" not in r.headers.get("content-type", ""):
        state.fail("NUDGE-resolve", f"client JS asset not served: {r.status_code} {r.headers.get('content-type')!r}")
        return
    state.ok(
        "NUDGE-resolve",
        f"nudged link resolves 200, bootstrap attrs present, client JS asset {asset_path} served "
        f"(a true browser render remains a MANUAL step — see module docstring)",
    )

    # NUDGE-renudge — a second nudge still reaches the (still unresponded)
    # invitee, and the invite's link survives it too.
    r = sched.request("POST", f"/v1/polls/{poll_id}/nudge")
    renudge = safe_json_body(r.text)
    if r.status_code != 200 or renudge.get("nudged") != [nudge_email]:
        state.fail("NUDGE-renudge", f"re-nudge: {r.status_code} {renudge!r}")
        return
    status, grid_after = public_grid(public, env.url, poll_id, old_token)
    if status != 200 or not grid_is_unlocked(grid_after):
        state.fail("NUDGE-renudge", f"the invite's link no longer resolves after the re-nudge: {status} {grid_after!r}")
        return
    state.ok("NUDGE-renudge", "re-nudge 200 nudged the same invitee; the invite's link still opens")

    # Trailing cancel: this poll never got painted, so it's still open —
    # cancel must succeed and every non-dropped invitee is told (P-M5).
    cancel_mark = mail_watermark()
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 200:
        state.fail("NUDGE-cancel", f"expected 200 cancelling an open poll, got {r.status_code} {r.text[:300]!r}")
        return
    cancel_body = safe_json_body(r.text)
    if cancel_body.get("status") != "cancelled":
        state.fail("NUDGE-cancel", f"unexpected cancel body: {cancel_body!r}")
        return
    err = check_cancelled(sched, poll_id, window_from, window_to)
    if err:
        state.fail("NUDGE-cancel", err)
        return
    state.ok("NUDGE-cancel", "open poll cancelled; re-read shows cancelled, no slot, no event, no bookings row")
    mail_check(
        state, "NUDGE-cancel-mail", nudge_email, subject_cancelled(title), cancel_mark, cancel_mail_ok,
        "the one invitee got exactly 1 cancellation notice ('No meeting will be booked')",
    )


# How long after UNHAPPY2b's revise the debounce is held before re-counting
# the organiser's response notices (P-M2).
UNHAPPY_DEBOUNCE_HOLD_S = 45.0


def run_unhappy_mode(env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState) -> None:
    now = datetime.now(timezone.utc)
    organiser_email = env.organiser.expected_email
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke Unhappy A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke Unhappy B"},
    ]
    body_req = create_poll_body("UNHAPPY", invitees, now)
    title = body_req["title"]
    status, body = post_poll(sched, body_req)
    if status != 201:
        state.fail("UNHAPPY", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)

    token_a = resolve_token("UNHAPPY_A_TOKEN", "unhappy invitee A", poll_id, env.invitee_a_email)
    token_b = resolve_token("UNHAPPY_B_TOKEN", "unhappy invitee B", poll_id, env.invitee_b_email)

    status, grid_a = public_grid(public, env.url, poll_id, token_a)
    if status != 200:
        state.fail("UNHAPPY", f"GET grid (A): {status} {grid_a!r}")
        return
    try:
        cell_a, cell_b = disjoint_choices(grid_a["paintableCells"])
    except ValueError as e:
        state.fail("UNHAPPY", str(e))
        return

    first_save_mark = mail_watermark()
    status, _ = public_put_response(public, env.url, poll_id, token_a, cell_a, "Unhappy A")
    if status != 200:
        state.fail("UNHAPPY", f"PUT response (A): {status}")
        return
    status, _ = public_put_response(public, env.url, poll_id, token_b, cell_b, "Unhappy B")
    if status != 200:
        state.fail("UNHAPPY", f"PUT response (B): {status}")
        return

    try:
        after = wait_for_poll_status(sched, poll_id, {"needs_attention", "booked"})
    except AssertionError as e:
        state.fail("UNHAPPY", str(e))
        return
    if after["status"] != "needs_attention":
        state.fail("UNHAPPY", f"expected needs_attention from disjoint paints, got {after['status']!r}: {after!r}")
        return
    if after.get("bookedSlotUtc") is not None or after.get("gcalEventId") is not None:
        state.fail("UNHAPPY", f"needs_attention poll unexpectedly carries a booked slot/event: {after!r}")
        return
    state.ok("UNHAPPY", f"disjoint paints ({cell_a!r} vs {cell_b!r}) -> needs_attention")
    escalation_subject = subject_escalation(title)
    mail_check(
        state, "UNHAPPY-mail", organiser_email, escalation_subject, first_save_mark,
        lambda m: escalation_mail_ok(m, ["Unhappy A", "Unhappy B"]),
        "organiser got exactly 1 'Action needed' with both near-miss lines (drop Unhappy A / drop Unhappy B)",
    )

    # UNHAPPY-escalated — the escalation is stamped on the row.
    if not env.d1_database_id:
        state.skip("UNHAPPY-escalated", "D1_DATABASE_ID not set — polls.escalated_at not read")
    else:
        try:
            rows = d1_for_db_id(env.d1_database_id, env.repo_root).query(
                f"SELECT escalated_at FROM polls WHERE id = {sql_str(poll_id)}"
            )
        except Exception as e:  # wrangler/D1 failure: the check could not run
            state.fail("UNHAPPY-escalated", f"D1 read failed: {e}")
        else:
            if len(rows) != 1 or not rows[0].get("escalated_at"):
                state.fail("UNHAPPY-escalated", f"polls.escalated_at not set on the escalated poll: {rows!r}")
            else:
                state.ok("UNHAPPY-escalated", f"polls.escalated_at = {rows[0]['escalated_at']}")

    # UNHAPPY2a — needs_attention unlock (Card B, 2026-08-16 fix-pass).
    status, grid_after = public_grid(public, env.url, poll_id, token_a)
    if status != 200:
        state.fail("UNHAPPY2a", f"GET grid on needs_attention poll: {status} {grid_after!r}")
        return
    if not grid_is_unlocked(grid_after):
        state.fail(
            "UNHAPPY2a",
            f"needs_attention poll's grid GET returned a closed/status-only payload: {grid_after!r}",
        )
        return
    state.ok("UNHAPPY2a", "needs_attention poll's GET grid returns a full unlocked payload, not {status:...}")

    if not revise_and_hold(
        env, sched, public, state, poll_id=poll_id, title=title, token_a=token_a,
        cell_a=cell_a, cell_b=cell_b, first_save_mark=first_save_mark,
    ):
        return

    # UNHAPPY2c — manual nudge stays refused on needs_attention.
    r = sched.request("POST", f"/v1/polls/{poll_id}/nudge")
    nudge_err = safe_json_body(r.text)
    if r.status_code != 409 or nudge_err.get("error") != "invalid_status":
        state.fail("UNHAPPY2c", f"expected 409 invalid_status nudging a needs_attention poll, got {r.status_code} {nudge_err!r}")
        return
    state.ok("UNHAPPY2c", "nudge still refused (409 invalid_status) on needs_attention")

    # UNHAPPY2d — the organiser rescues the poll via the real API, booking
    # the now-overlapping slot both invitees actually share (cell_b).
    slot = cell_b[0]
    r = sched.request("POST", f"/v1/polls/{poll_id}/resolve", json={"action": "book", "slotStartUtc": slot})
    if r.status_code != 200:
        state.fail("UNHAPPY2d", f"resolve(action=book) on needs_attention poll: {r.status_code} {r.text[:300]!r}")
        return
    resolve_body = safe_json_body(r.text)
    if resolve_body.get("status") != "booked" or not resolve_body.get("gcalEventId"):
        state.fail("UNHAPPY2d", f"resolve(action=book) did not report booked+gcalEventId: {resolve_body!r}")
        return
    event_id = resolve_body["gcalEventId"]
    state.event_ids.add(event_id)
    status, reread = get_poll(sched, poll_id)
    if status != 200 or reread.get("status") != "booked" or not instants_equal(reread.get("bookedSlotUtc"), slot):
        state.fail("UNHAPPY2d", f"GET poll after resolve(book) didn't confirm booked at {slot!r}: {status} {reread!r}")
        return
    _event, err = check_booked_event(
        cal, env, event_id=event_id, slot=slot, title=title, poll_id=poll_id,
        want_attendees={env.invitee_a_email, env.invitee_b_email},
        window_from=(now - timedelta(days=1)).isoformat(), window_to=(now + timedelta(days=8)).isoformat(),
    )
    if err:
        state.fail("UNHAPPY2d", err)
        return
    state.ok(
        "UNHAPPY2d",
        f"organiser booked the escalated poll via resolve(action=book) at {slot!r}; re-read: poll booked "
        f"there, event {event_id} at the slot with both attendees and optical_poll_id",
    )

    # Trailing cancel: the poll is now booked (via UNHAPPY2d), so the CAS
    # guard must refuse it.
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 409:
        state.fail("UNHAPPY-cancel", f"expected 409 cancelling an already-booked poll, got {r.status_code} {r.text[:300]!r}")
        return
    state.ok("UNHAPPY-cancel", "cancel on the booked poll correctly refused (409 invalid_status)")


def revise_and_hold(
    env: "PollSmokeEnv", sched: SchedulerClient, public: httpx.Client, state: RunState, *,
    poll_id: str, title: str, token_a: str, cell_a: list[str], cell_b: list[str], first_save_mark: int,
) -> bool:
    """UNHAPPY2b and UNHAPPY2b-mail. Returns False when UNHAPPY2b failed."""
    organiser_email = env.organiser.expected_email
    escalation_subject = subject_escalation(title)
    # UNHAPPY2b — invitee A revises to ALSO paint B's cell (an overlap). The
    # save succeeds, the poll must NOT auto-book (route.ts only fires
    # maybeBookOnAllIn on a fresh "open" status), and the revise is within
    # the 15-minute quiet period of A's first save, so the organiser gets no
    # second response notice (P-M2). The first notice must have arrived
    # BEFORE the revise, or "still 1" would prove nothing.
    saved_subject = subject_response_saved("Unhappy A", title)
    mail_state: str | None = None  # None = mail checks run; else the skip reason
    try:
        first = fetch_mail(organiser_email, saved_subject, first_save_mark)
    except MailUnavailable as e:
        mail_state = str(e)
        first = []
    except httpx.HTTPError as e:
        state.fail("UNHAPPY2b-mail", f"mailbox read kept failing: {e!r}")
        mail_state = "failed"
        first = []
    if mail_state is None:
        err = response_saved_mail_ok(first, "Unhappy A", (1, 2), 2)
        if err:
            state.fail("UNHAPPY2b-mail", f"before the revise: {err}")
            mail_state = "failed"

    revise_at = _time.monotonic()
    status, put_after = public_put_response(public, env.url, poll_id, token_a, cell_a + cell_b, "Unhappy A")
    if status != 200:
        state.fail("UNHAPPY2b", f"PUT revise (A, now overlapping B): {status} {put_after!r}")
        return False
    try:
        hold_poll_status(sched, poll_id, "needs_attention", hold_seconds=25.0, interval=3.0)
    except AssertionError as e:
        state.fail("UNHAPPY2b", f"needs_attention poll auto-booked after an unlocked invitee edit: {e}")
        return False
    state.ok(
        "UNHAPPY2b",
        f"invitee A revised to overlap B's cell {cell_b!r}; poll held needs_attention "
        f"(no auto-book off an unlocked edit)",
    )

    if mail_state is None:
        _time.sleep(max(0.0, UNHAPPY_DEBOUNCE_HOLD_S - (_time.monotonic() - revise_at)))
        try:
            saved = fetch_mail(organiser_email, saved_subject, first_save_mark)
            escalations = fetch_mail(organiser_email, escalation_subject, first_save_mark)
        except MailUnavailable as e:
            state.skip("UNHAPPY2b-mail", str(e))
        except httpx.HTTPError as e:
            state.fail("UNHAPPY2b-mail", f"mailbox read kept failing: {e!r}")
        else:
            err = response_saved_mail_ok(saved, "Unhappy A", (1, 2), 2)
            if err is None and len(escalations) != 1:
                err = f"escalation mail count {len(escalations)} after the revise, expected still 1"
            if err:
                state.fail("UNHAPPY2b-mail", f"{UNHAPPY_DEBOUNCE_HOLD_S:.0f}s after the revise: {err}")
            else:
                state.ok(
                    "UNHAPPY2b-mail",
                    f"{UNHAPPY_DEBOUNCE_HOLD_S:.0f}s after the revise: still exactly 1 response notice for A "
                    f"(no 'updated their response'), still exactly 1 escalation",
                )
    elif mail_state != "failed":
        state.skip("UNHAPPY2b-mail", mail_state)
    return True


def run_hidden_invitee_mode(
    env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState
) -> None:
    """R4-M4: invitee B paints WITH hideName:True; invitee A paints normally.
    Both paint the SAME cells so this auto-books. B paints FIRST so A's
    grid can still be read open (P-H2): every payload a peer sees names B
    only by pseudonym. Then: the booked event's attendees include A and
    exclude B (decision D2), B gets the private notice with an ICS for the
    booked slot, and the organiser's "You booked" splits A (on the invite)
    from B (notified privately) (P-M1)."""
    now = datetime.now(timezone.utc)
    organiser_email = env.organiser.expected_email
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke Hidden A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke Hidden B"},
    ]
    body_req = create_poll_body("HIDDEN", invitees, now)
    title = body_req["title"]
    status, body = post_poll(sched, body_req)
    if status != 201:
        state.fail("HIDDEN", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)

    status, created = get_poll(sched, poll_id)
    b_row = next((i for i in created.get("invitees", []) if i.get("email") == env.invitee_b_email), None)
    if status != 200 or not b_row or not b_row.get("pseudonym"):
        state.fail("HIDDEN", f"GET poll: no pseudonym for invitee B: {status} {created!r}")
        return
    b_pseudonym = b_row["pseudonym"]

    token_a = resolve_token("HIDDEN_A_TOKEN", "hidden-mode invitee A (visible)", poll_id, env.invitee_a_email)
    token_b = resolve_token("HIDDEN_B_TOKEN", "hidden-mode invitee B (hides name)", poll_id, env.invitee_b_email)

    status, grid_a = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or "paintableCells" not in grid_a:
        state.fail("HIDDEN", f"GET grid (A): {status} {grid_a!r}")
        return
    try:
        cells = overlapping_choice(grid_a["paintableCells"], count=2)
    except ValueError as e:
        state.fail("HIDDEN", str(e))
        return

    booking_mark = mail_watermark()
    status, resp_b = public_put_response(public, env.url, poll_id, token_b, cells, "Hidden B", hide_name=True)
    if status != 200:
        state.fail("HIDDEN", f"PUT response (B, hideName=True): {status}")
        return
    status, grid_a_open = public_grid(public, env.url, poll_id, token_a)
    if status != 200:
        state.fail("HIDDEN", f"GET grid (A, after B hid): {status} {grid_a_open!r}")
        return
    status, resp_a = public_put_response(public, env.url, poll_id, token_a, cells, "Hidden A", hide_name=False)
    if status != 200:
        state.fail("HIDDEN", f"PUT response (A, visible): {status}")
        return

    # HIDDEN-peer (P-H2) — B's real name/address never reaches a peer.
    leaks = ["Hidden B", env.invitee_b_email]
    checks = [
        ("B's own PUT response", resp_b, {"Poll Smoke Hidden A", b_pseudonym}, True),
        ("A's grid after B hid", grid_a_open, {"Poll Smoke Hidden A", b_pseudonym}, False),
        ("A's PUT response", resp_a, {"Hidden A", b_pseudonym}, False),
    ]
    for what, payload, labels, viewer_hidden in checks:
        err = peer_payload_hides(payload, hidden_names=leaks, want_labels=labels, viewer_is_hidden=viewer_hidden)
        if err:
            state.fail("HIDDEN-peer", f"{what}: {err}")
            break
    else:
        status, page = read_status_page(sched, poll_id)
        if status != 200 or "Hidden B" not in status_page_roster_states(page):
            state.fail("HIDDEN-peer", f"organiser status page does not show Hidden B's real name: {status}")
        else:
            state.ok(
                "HIDDEN-peer",
                f"peers see B only as {b_pseudonym!r} (respondents, freeWho, whole payload); B's you.hideName "
                f"true; the organiser's status page still names Hidden B",
            )

    try:
        booked = wait_for_poll_status(sched, poll_id, {"booked", "needs_attention"})
    except AssertionError as e:
        state.fail("HIDDEN", str(e))
        return
    if booked["status"] != "booked":
        state.fail("HIDDEN", f"expected booked, got {booked['status']!r}: {booked!r}")
        return
    event_id = booked.get("gcalEventId")
    slot = booked.get("bookedSlotUtc")
    if not event_id or not slot:
        state.fail("HIDDEN", f"booked poll missing gcalEventId/bookedSlotUtc: {booked!r}")
        return
    state.event_ids.add(event_id)
    if not slot_in_cells(slot, cells):
        state.fail("HIDDEN", f"booked slot {slot!r} is not one of the painted cells {cells!r}")
        return
    mixed_invitees = [
        {"email": env.invitee_a_email, "dropped": False, "hideName": False},
        {"email": env.invitee_b_email, "dropped": False, "hideName": True},
    ]
    _event, err = check_booked_event(
        cal, env, event_id=event_id, slot=slot, title=title, poll_id=poll_id,
        want_attendees=expected_attendee_emails(mixed_invitees),
        window_from=(now - timedelta(days=1)).isoformat(), window_to=(now + timedelta(days=8)).isoformat(),
    )
    if err:
        state.fail("HIDDEN", f"{err} — decision D2 (hidden invitees excluded from the booked event)")
        return
    state.ok(
        "HIDDEN",
        f"booked at painted cell {slot}; event attendees exclude the hideName=True invitee "
        f"({env.invitee_b_email}); event fields match the booking",
    )
    mail_check(
        state, "HIDDEN-notice-mail", env.invitee_b_email, subject_booking_notice(title), booking_mark,
        lambda m: hidden_notice_ok(m, poll_id, title, slot, POLL_DURATION_MIN),
        "hidden invitee got exactly 1 private notice; its ICS has this poll's UID, the booked slot, +30 min, the title",
    )
    mail_check(
        state, "HIDDEN-organiser-mail", organiser_email, subject_you_booked(title), booking_mark,
        lambda m: booked_mail_ok(m, {"Hidden A"}, {"Hidden B"}),
        "organiser's 'You booked': Hidden A on the invite, Hidden B notified privately, no send failure",
    )

    # Trailing cancel: the poll is already booked, so the CAS guard must
    # refuse it.
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 409:
        state.fail("HIDDEN-cancel", f"expected 409 cancelling an already-booked poll, got {r.status_code} {r.text[:300]!r}")
        return
    state.ok("HIDDEN-cancel", "cancel on the booked poll correctly refused (409 invalid_status)")


def lift_guest_wait(
    env: "PollSmokeEnv", sched: SchedulerClient, cal: CalendarLike, state: RunState, *,
    poll_id: str, title: str, cells: list[str], window_from: str, window_to: str,
) -> None:
    """GUESTWAIT-lift (P-G1) — disabling the guest link lifts the wait and
    re-attempts the booking in the same call: the PATCH response itself
    (re-read after maybeBookOnAllIn) must say booked at a painted cell, and
    a GET and the calendar event agree. Then the now-booked poll refuses a
    cancel."""
    status, patched = patch_poll(sched, poll_id, {"guestLink": False})
    if status != 200:
        state.fail("GUESTWAIT-lift", f"PATCH guestLink:false: {status} {patched!r}")
        return
    if patched.get("status") != "booked" or not slot_in_cells(patched.get("bookedSlotUtc"), cells):
        state.fail(
            "GUESTWAIT-lift",
            f"PATCH guestLink:false did not book in the same call at a painted cell {cells!r}: "
            f"status {patched.get('status')!r}, bookedSlotUtc {patched.get('bookedSlotUtc')!r}",
        )
        return
    status, booked = get_poll(sched, poll_id)
    event_id = booked.get("gcalEventId")
    slot = booked.get("bookedSlotUtc")
    if status != 200 or booked.get("status") != "booked" or not event_id or not instants_equal(slot, patched["bookedSlotUtc"]):
        state.fail("GUESTWAIT-lift", f"GET after the PATCH disagrees with it: {status} {booked!r}")
        return
    state.event_ids.add(event_id)
    _event, err = check_booked_event(
        cal, env, event_id=event_id, slot=slot, title=title, poll_id=poll_id,
        want_attendees={env.invitee_a_email, env.invitee_b_email}, window_from=window_from, window_to=window_to,
    )
    if err:
        state.fail("GUESTWAIT-lift", err)
        return
    state.ok(
        "GUESTWAIT-lift",
        f"PATCH guestLink:false answered booked at painted cell {slot}; GET agrees; event {event_id} matches",
    )

    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 409 or safe_json_body(r.text).get("error") != "invalid_status":
        state.fail("GUESTWAIT-cancel", f"expected 409 invalid_status cancelling the now-booked poll, got {r.status_code} {r.text[:300]!r}")
        return
    state.ok("GUESTWAIT-cancel", "cancel on the now-booked poll correctly refused (409 invalid_status)")


def run_guestwait_mode(env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState) -> None:
    """Card C (2026-08-16 fix-pass): a poll created with guestLink:true must
    NOT auto-book (or escalate) early, even once every NAMED invitee has
    responded and their responses overlap — it waits for its deadline,
    because a guest may still join. Held "open" across a window, and the
    held poll must prove the wait is the ONLY thing stopping a booking:
    everyone is in, both painted cells qualify (getMeetingPoll and the
    status page agree). Then the organiser lifts the guard
    (`PATCH {guestLink:false}`), which re-attempts the booking at once
    (P-G1).

    NOT exercised here: guest self-join itself (POST /poll/:id/join) — it
    needs a THIRD mailbox and a Turnstile bracket; a follow-up (P-G2). This
    mode also deliberately does NOT wait out the real deadline.
    """
    now = datetime.now(timezone.utc)
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke Guestwait A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke Guestwait B"},
    ]
    body_req = create_poll_body("GUESTWAIT", invitees, now)
    body_req["guestLink"] = True
    title = body_req["title"]
    status, body = post_poll(sched, body_req)
    if status != 201:
        state.fail("GUESTWAIT", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)
    if not body.get("guestUrl"):
        state.fail("GUESTWAIT", f"guestLink:true poll missing guestUrl in the create response: {body!r}")
        return
    state.ok("GUESTWAIT-create", f"poll {poll_id} created with guestLink:true, guestUrl present")

    token_a = resolve_token("GUESTWAIT_A_TOKEN", "guestwait invitee A", poll_id, env.invitee_a_email)
    token_b = resolve_token("GUESTWAIT_B_TOKEN", "guestwait invitee B", poll_id, env.invitee_b_email)

    status, grid_a = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or "paintableCells" not in grid_a:
        state.fail("GUESTWAIT", f"GET grid (A): {status} {grid_a!r}")
        return
    try:
        cells = overlapping_choice(grid_a["paintableCells"], count=2)
    except ValueError as e:
        state.fail("GUESTWAIT", str(e))
        return

    status, _ = public_put_response(public, env.url, poll_id, token_a, cells, "Guestwait A")
    if status != 200:
        state.fail("GUESTWAIT", f"PUT response (A): {status}")
        return
    status, _ = public_put_response(public, env.url, poll_id, token_b, cells, "Guestwait B")
    if status != 200:
        state.fail("GUESTWAIT", f"PUT response (B): {status}")
        return

    # The guard is booking.ts's maybeBookOnAllIn:
    # `if (poll.guestTokenHash !== null && poll.status === "open") return;`.
    try:
        held = hold_poll_status(sched, poll_id, "open", hold_seconds=30.0, interval=3.0)
    except AssertionError as e:
        state.fail("GUESTWAIT", f"guest-link poll auto-booked/escalated early on an all-in overlapping paint: {e}")
        return
    err = held_body_proves_intersection(held, cells)
    if err:
        state.fail("GUESTWAIT", f"held poll does not prove a bookable intersection: {err}")
        return
    status, page = read_status_page(sched, poll_id)
    owner_tz = status_page_owner_tz(page) if status == 200 else None
    try:
        painted = [format_in_tz(c, owner_tz or "") for c in cells]
    except (ValueError, KeyError) as e:
        state.fail("GUESTWAIT", f"status page {status}, owner tz {owner_tz!r} unusable: {e}")
        return
    listed = status_page_candidate_starts(page)
    if not set(painted) <= set(listed):
        state.fail("GUESTWAIT", f"status page candidates {listed!r} lack the painted cells {painted!r} ({owner_tz})")
        return
    state.ok(
        "GUESTWAIT",
        f"all-in overlapping paint held open for 30s with no event; allIn, "
        f"{held['intersection']['qualifyingCount']} qualifying, both painted cells in getMeetingPoll's and "
        f"the status page's candidates",
    )

    lift_guest_wait(
        env, sched, cal, state, poll_id=poll_id, title=title, cells=cells,
        window_from=(now - timedelta(days=1)).isoformat(), window_to=(now + timedelta(days=8)).isoformat(),
    )


def drop_then_cancel(
    env: "PollSmokeEnv", sched: SchedulerClient, state: RunState, *,
    poll_id: str, title: str, drop_id: str, window_from: str, window_to: str,
) -> None:
    """BOOKBEST-zero-cancel (P-M5) — drop invitee B (`drop_id`), then cancel
    the open poll: the re-read shows it cancelled with no booking, only the
    non-dropped invitee (A) gets a cancellation notice, and B gets none."""
    status, patched = patch_poll(sched, poll_id, {"removeInviteeIds": [drop_id]})
    if status != 200 or patched.get("status") != "open":
        state.fail("BOOKBEST-zero-cancel", f"PATCH removeInviteeIds [B]: {status} {patched!r}")
        return
    cancel_mark = mail_watermark()
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 200 or safe_json_body(r.text).get("status") != "cancelled":
        state.fail("BOOKBEST-zero-cancel", f"expected 200 cancelled, got {r.status_code} {r.text[:300]!r}")
        return
    err = check_cancelled(sched, poll_id, window_from, window_to)
    if err:
        state.fail("BOOKBEST-zero-cancel", err)
        return
    state.ok("BOOKBEST-zero-cancel", "B dropped, poll cancelled; re-read shows cancelled, no slot, no bookings row")
    try:
        to_a = fetch_mail(env.invitee_a_email, subject_cancelled(title), cancel_mark)
        to_b = fetch_mail(env.invitee_b_email, subject_cancelled(title), cancel_mark, want_at_least=0)
    except MailUnavailable as e:
        state.skip("BOOKBEST-zero-cancel-mail", str(e))
        return
    except httpx.HTTPError as e:
        state.fail("BOOKBEST-zero-cancel-mail", f"mailbox read kept failing: {e!r}")
        return
    err = cancel_mail_ok(to_a)
    if err is None and to_b:
        err = f"dropped invitee B got {len(to_b)} cancellation notice(s), expected 0"
    if err:
        state.fail("BOOKBEST-zero-cancel-mail", err)
        return
    state.ok("BOOKBEST-zero-cancel-mail", "A got exactly 1 cancellation notice; dropped B got none")


def run_bookbest_mode(env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState) -> None:
    """resolveMeetingPoll{action:"bookBest"} (bookBest add-on to the 2026-08-16
    fix-pass): book the best slot right now for whoever has responded, without
    picking a slot and without waiting for all-in or the deadline. Only
    invitee A responds (paints exactly one free cell) — the required-set rule
    bookBest shares with bookAtDeadline (non-dropped invitees who have
    responded) — so that single cell is the only qualifying candidate,
    letting the booked slot be asserted exactly. B never responds but must
    still land on the booked event's attendee list (ranked out of the slot
    choice, never dropped from the invite — see CLAUDE.md's Meeting polls
    section). A second, separate poll with zero responses exercises the
    failure shape: 400 no_responders, poll left open — bookBest never
    escalates on failure (see "Booking semantics" in docs/runbook.md §L).
    That poll then drops B and is cancelled: only A is told (P-M5).

    T2 hardening (2026-08-17, todo.md "poll-smoke BOOKBEST stakes its only
    candidate on a zero-slack slot"): this mode runs a long-dated poll
    (deadline_hours=72, range +3->+9 days via bookbest_poll_range) and picks
    its one painted cell via bookbest_cell_choice: a >=48h-out cell whose
    30-minute neighbours are both also paintable. Every failure in the book
    path below carries the full paintableCells list for forensics.

    CAUTION: the 72h deadline means a BOOKBEST poll abandoned mid-mode (the
    run killed between create and cleanup) stays live for up to 72h and
    WILL nudge/auto-book at its deadline like any other open poll — always
    run this harness with D1_DATABASE_ID set so wipe_harness_polls actually
    reaches it, rather than leaving it to the manual-SQL fallback.
    """
    now = datetime.now(timezone.utc)
    organiser_email = env.organiser.expected_email
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke BookBest A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke BookBest B"},
    ]
    poll_body_req = create_poll_body(
        "BOOKBEST", invitees, now, deadline_hours=72.0, range_fn=bookbest_poll_range
    )
    title = poll_body_req["title"]
    status, body = post_poll(sched, poll_body_req)
    if status != 201:
        state.fail("BOOKBEST", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)

    token_a = resolve_token("BOOKBEST_A_TOKEN", "bookbest invitee A", poll_id, env.invitee_a_email)

    status, grid_a = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or not grid_a.get("paintableCells"):
        state.fail("BOOKBEST", f"GET grid (A): {status} {grid_a!r}")
        return
    paintable = grid_a["paintableCells"]
    try:
        cell = bookbest_cell_choice(paintable, now)
    except AssertionError as e:
        state.fail("BOOKBEST", str(e))
        return

    status, _ = public_put_response(public, env.url, poll_id, token_a, [cell], "Bookbest A")
    if status != 200:
        state.fail("BOOKBEST", f"PUT response (A): {status} (chosen cell {cell!r}, paintableCells={paintable!r})")
        return
    state.ok("BOOKBEST", f"invitee A painted {cell!r}; invitee B left deliberately unresponded")

    book_mark = mail_watermark()
    r = sched.request("POST", f"/v1/polls/{poll_id}/resolve", json={"action": "bookBest"})
    if r.status_code != 200:
        state.fail(
            "BOOKBEST-book",
            f"resolve(action=bookBest): {r.status_code} {r.text[:300]!r} "
            f"(chosen cell {cell!r}, paintableCells={paintable!r})",
        )
        return
    resolve_body = safe_json_body(r.text)
    if resolve_body.get("status") != "booked" or not resolve_body.get("gcalEventId"):
        state.fail(
            "BOOKBEST-book",
            f"resolve(action=bookBest) did not report booked+gcalEventId: {resolve_body!r} "
            f"(chosen cell {cell!r}, paintableCells={paintable!r})",
        )
        return
    if resolve_body.get("bookedSlotUtc") != cell:
        state.fail(
            "BOOKBEST-book",
            f"booked slot {resolve_body.get('bookedSlotUtc')!r} != A's only painted cell {cell!r} "
            f"(A was the only responder, so it's the only qualifying candidate; paintableCells={paintable!r})",
        )
        return
    event_id = resolve_body["gcalEventId"]
    state.event_ids.add(event_id)

    # FIX 6 (adversarial review): a re-read, matching P5's rigor.
    status, after_book = get_poll(sched, poll_id)
    if status != 200 or after_book.get("status") != "booked" or after_book.get("bookedSlotUtc") != cell:
        state.fail(
            "BOOKBEST-book",
            f"GET poll after resolve(bookBest) didn't confirm booked at {cell!r}: {status} {after_book!r} "
            f"(paintableCells={paintable!r})",
        )
        return

    # BOOKBEST's range runs +3 -> +9 days out (bookbest_poll_range), so the
    # calendar-events window has to cover that.
    _event, err = check_booked_event(
        cal, env, event_id=event_id, slot=cell, title=title, poll_id=poll_id,
        want_attendees={env.invitee_a_email, env.invitee_b_email},
        window_from=(now - timedelta(days=1)).isoformat(), window_to=(now + timedelta(days=10)).isoformat(),
    )
    if err:
        state.fail(
            "BOOKBEST-book",
            f"{err} — B (never responded) must still be invited, only ranked out of the slot choice "
            f"(paintableCells={paintable!r})",
        )
        return
    state.ok(
        "BOOKBEST-book",
        f"resolve(action=bookBest) booked A's only painted slot {cell!r} pre-deadline (event "
        f"{event_id}), confirmed via a GET re-read; event at the slot with both invitees including "
        f"non-responder B, title/description/optical_poll_id",
    )
    mail_check(
        state, "BOOKBEST-mail", organiser_email, subject_you_booked(title), book_mark,
        lambda m: booked_mail_ok(m, {"Bookbest A", "Poll Smoke BookBest B"}, set()),
        "organiser's 'You booked' names A and non-responder B on the invite",
    )

    # BOOKBEST-zero — a second, freshly created poll with NO responses at
    # all: bookBest must 400 no_responders and leave the poll open, never
    # escalating (decisions 1/5 of the bookBest plan).
    zero_req = create_poll_body("BOOKBEST zero", invitees, now)
    zero_title = zero_req["title"]
    status, zero_body = post_poll(sched, zero_req)
    if status != 201:
        state.fail("BOOKBEST-zero", f"create poll: {status} {zero_body!r}")
        return
    zero_poll_id = zero_body["id"]
    state.poll_ids.add(zero_poll_id)

    r = sched.request("POST", f"/v1/polls/{zero_poll_id}/resolve", json={"action": "bookBest"})
    if r.status_code != 400:
        state.fail(
            "BOOKBEST-zero",
            f"expected 400 no_responders on a zero-response poll, got {r.status_code} {r.text[:300]!r}",
        )
        return
    zero_error = safe_json_body(r.text)
    if zero_error.get("error") != "no_responders":
        state.fail("BOOKBEST-zero", f"expected error=no_responders, got {zero_error!r}")
        return
    status, after = get_poll(sched, zero_poll_id)
    if status != 200 or after.get("status") != "open":
        state.fail("BOOKBEST-zero", f"poll status after failed bookBest should stay open, got {status} {after!r}")
        return
    state.ok("BOOKBEST-zero", "bookBest on a zero-response poll 400s no_responders, poll left open (no escalation)")

    b_row = next((i for i in after.get("invitees", []) if i.get("email") == env.invitee_b_email), None)
    if not b_row:
        state.fail("BOOKBEST-zero-cancel", f"invitee B not on the zero poll: {after!r}")
        return
    drop_then_cancel(
        env, sched, state, poll_id=zero_poll_id, title=zero_title, drop_id=b_row["id"],
        window_from=(now - timedelta(days=1)).isoformat(), window_to=(now + timedelta(days=10)).isoformat(),
    )


def run_edit_mode(
    env: PollSmokeEnv, sched: SchedulerClient, cal: CalendarLike, public: httpx.Client, state: RunState
) -> None:
    """Card D / `updateMeetingPoll` (internal design notes): the
    new `PATCH /v1/polls/{id}` endpoint's least-email-principle contract, end
    to end.

    Poll 1 exercises the roster+location edit arm: create with invitees A + B
    (location kind 'meet'), then ONE PATCH that adds a third invitee C,
    removes B, and changes location to 'in_person' with a detail — asserting
    B's captured link goes dead, A's ORIGINAL link (captured before the
    PATCH, same URL) keeps working untouched, C's roster row appears via a
    follow-up getMeetingPoll, the PATCH response itself already carries the
    new location, and the mail went only where it should: one removal notice
    to B, one invite to C, nothing to A. A and C then paint an overlap to
    auto-book, and the booked calendar event is checked for the PATCHed
    location, no online meeting, and B's absence from the attendee list.

    Poll 2 exercises the deadline arm in isolation — unlike every other PATCH
    field, extending the deadline rotates EVERY non-dropped invitee's token
    (capability tokens expire at deadline+7d, so a new deadline needs
    re-minted ones): the old link dies, the re-issued link (mined from the
    "Deadline extended" mail, which must show the new deadline) works — and
    the resolve-slimming guard: `resolveMeetingPoll{action:"extendDeadline"}`
    must now 400, since Card C deletes both `extendDeadline` and
    `dropInvitee` from `ResolveBody`'s discriminated union.

    Invitee C reuses invitee A's mailbox via a '+' subaddress
    (edit_invitee_c_email) — see that function's docstring for why. Mail is
    matched on the exact To address, so A and C never count for each other.
    """
    now = datetime.now(timezone.utc)
    window_from = (now - timedelta(days=1)).isoformat()
    window_to = (now + timedelta(days=8)).isoformat()

    # --- Poll 1: roster + location edit -------------------------------------
    invitees = [
        {"email": env.invitee_a_email, "name": "Poll Smoke Edit A"},
        {"email": env.invitee_b_email, "name": "Poll Smoke Edit B"},
    ]
    body_req = create_poll_body("EDIT", invitees, now)
    body_req["location"] = edit_create_location(env.provider)
    title = body_req["title"]
    status, body = post_poll(sched, body_req)
    if status != 201:
        state.fail("EDIT", f"create poll: {status} {body!r}")
        return
    poll_id = body["id"]
    state.poll_ids.add(poll_id)
    created_at = _time.monotonic()

    status, poll_body = get_poll(sched, poll_id)
    if status != 200:
        state.fail("EDIT", f"GET poll after create: {status} {poll_body!r}")
        return
    b_row = next((i for i in poll_body.get("invitees", []) if i["email"] == env.invitee_b_email), None)
    if not b_row:
        state.fail("EDIT", f"invitee B not registered on the just-created poll: {poll_body!r}")
        return
    b_invitee_id = b_row["id"]

    # Captured BEFORE the PATCH — this is the "untouched" URL the least-
    # disturb assertion below re-uses verbatim.
    token_a = resolve_token("EDIT_A_TOKEN", "edit invitee A", poll_id, env.invitee_a_email)
    token_b = resolve_token("EDIT_B_TOKEN", "edit invitee B (about to be removed)", poll_id, env.invitee_b_email)
    # Both links live BEFORE the PATCH, so EDIT-remove's "B is dead" is not
    # vacuous (a stale EDIT_B_TOKEN 401s regardless).
    for who, tok in (("A", token_a), ("B", token_b)):
        status, grid_before = public_grid(public, env.url, poll_id, tok)
        if status != 200 or not grid_is_unlocked(grid_before):
            state.fail("EDIT-create", f"invitee {who}'s link not live before the PATCH: {status} {grid_before!r}")
            return
    state.ok(
        "EDIT-create",
        f"poll {poll_id} created (location={body_req['location']['kind']}, invitees A+B), "
        f"both links captured",
    )

    c_email = os.environ.get("EDIT_C_EMAIL") or edit_invitee_c_email(env.invitee_a_email)
    edit_location_detail = "42 Test Ave, Sydney NSW"
    # Watermark for C's invite email: it is sent BY this PATCH call, so C's
    # token must only be accepted from a Sent message at/after this moment
    # (same reasoning as run_nudge_check's nudge_not_before).
    # A's own invite (sent at create) must fall before edit_mark, or
    # EDIT-mail's "nothing to A" count would see it.
    _time.sleep(mark_gap_wait(created_at, _time.monotonic()))
    c_not_before = int(_time.time())
    edit_mark = mail_watermark()
    patch_status, patch_body = patch_poll(
        sched,
        poll_id,
        {
            "addInvitees": [{"email": c_email, "name": "Poll Smoke Edit C"}],
            "removeInviteeIds": [b_invitee_id],
            "location": {"kind": "in_person", "detail": edit_location_detail},
        },
    )
    if patch_status != 200:
        state.fail("EDIT-patch", f"PATCH poll: {patch_status} {patch_body!r}")
        return
    patch_location = patch_body.get("location") or {}
    if patch_location.get("kind") != "in_person" or patch_location.get("detail") != edit_location_detail:
        state.fail("EDIT-patch", f"PATCH response location not updated as expected: {patch_location!r}")
        return
    state.ok("EDIT-patch", f"PATCH 200s; response location already reflects in_person/{edit_location_detail!r}")

    # B's captured link must now be dead (removed invitees are locked out).
    status, grid_b_dead = public_grid(public, env.url, poll_id, token_b)
    if status != 401 or grid_b_dead.get("error") != "invalid_token":
        state.fail("EDIT-remove", f"removed invitee B's captured link still resolves: {status} {grid_b_dead!r}")
        return
    # A's link is untouched by this PATCH — the SAME token/URL must resolve.
    status, grid_a_after = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or "paintableCells" not in grid_a_after:
        state.fail(
            "EDIT-remove",
            f"invitee A's untouched pre-PATCH link stopped working (least-disturb violated): "
            f"{status} {grid_a_after!r}",
        )
        return
    state.ok("EDIT-remove", "removed invitee B's link is dead; untouched invitee A's link (same URL) still works")

    status, poll_after = get_poll(sched, poll_id)
    if status != 200:
        state.fail("EDIT-roster", f"GET poll after PATCH: {status} {poll_after!r}")
        return
    c_row = next((i for i in poll_after.get("invitees", []) if i["email"] == c_email), None)
    b_row_after = next((i for i in poll_after.get("invitees", []) if i["email"] == env.invitee_b_email), None)
    if not c_row or c_row.get("dropped"):
        state.fail("EDIT-roster", f"invitee C's roster row missing/dropped via getMeetingPoll: {poll_after.get('invitees')!r}")
        return
    if not b_row_after or not b_row_after.get("dropped"):
        state.fail("EDIT-roster", f"invitee B's roster row not marked dropped via getMeetingPoll: {poll_after.get('invitees')!r}")
        return
    state.ok("EDIT-roster", "getMeetingPoll shows C's new roster row present and B's row marked dropped")

    # EDIT-mail (P-L least email) — the PATCH emails exactly B (removed) and
    # C (invited); A, untouched, gets nothing for this poll.
    try:
        removed = fetch_mail(env.invitee_b_email, subject_removed(title), edit_mark)
        invited = fetch_mail(c_email, subject_invite(title), edit_mark)
        to_a = read_mailbox(env.invitee_a_email, edit_mark)
    except MailUnavailable as e:
        state.skip("EDIT-mail", str(e))
    except httpx.HTTPError as e:
        state.fail("EDIT-mail", f"mailbox read kept failing: {e!r}")
    else:
        a_count = count_title_messages(to_a, to=env.invitee_a_email, title=title, not_before=edit_mark)
        if len(removed) != 1 or len(invited) != 1 or a_count != 0:
            state.fail(
                "EDIT-mail",
                f"after the PATCH: {len(removed)} 'Removed' to B (want 1), {len(invited)} invite(s) to C "
                f"(want 1), {a_count} {title!r} message(s) to untouched A (want 0)",
            )
        else:
            state.ok("EDIT-mail", "the PATCH mailed exactly 1 'Removed' to B and 1 invite to C; nothing to A")

    token_c = resolve_token(
        "EDIT_C_TOKEN", "edit invitee C (newly added by the PATCH)", poll_id, c_email, not_before=c_not_before,
    )

    status, grid_a2 = public_grid(public, env.url, poll_id, token_a)
    if status != 200 or "paintableCells" not in grid_a2:
        state.fail("EDIT-book", f"GET grid (A, post-patch): {status} {grid_a2!r}")
        return
    try:
        cells = overlapping_choice(grid_a2["paintableCells"], count=2)
    except ValueError as e:
        state.fail("EDIT-book", str(e))
        return
    status, _ = public_put_response(public, env.url, poll_id, token_a, cells, "Edit A")
    if status != 200:
        state.fail("EDIT-book", f"PUT response (A): {status}")
        return
    status, _ = public_put_response(public, env.url, poll_id, token_c, cells, "Edit C")
    if status != 200:
        state.fail("EDIT-book", f"PUT response (C): {status}")
        return

    try:
        booked = wait_for_poll_status(sched, poll_id, {"booked", "needs_attention"})
    except AssertionError as e:
        state.fail("EDIT-book", str(e))
        return
    if booked["status"] != "booked":
        state.fail("EDIT-book", f"expected booked, got {booked['status']!r}: {booked!r}")
        return
    event_id = booked.get("gcalEventId")
    slot = booked.get("bookedSlotUtc")
    if not event_id or not slot:
        state.fail("EDIT-book", f"booked poll missing gcalEventId/bookedSlotUtc: {booked!r}")
        return
    state.event_ids.add(event_id)
    if not slot_in_cells(slot, cells):
        state.fail("EDIT-book", f"booked slot {slot!r} is not one of the painted cells {cells!r}")
        return

    event, err = check_booked_event(
        cal, env, event_id=event_id, slot=slot, title=title, poll_id=poll_id,
        want_attendees={env.invitee_a_email, c_email}, window_from=window_from, window_to=window_to,
    )
    if err:
        state.fail("EDIT-book", f"{err} (expected A+C, removed B excluded)")
        return
    if event.get("location") != edit_location_detail:
        state.fail(
            "EDIT-book",
            f"booked event location {event.get('location')!r} != PATCHed detail {edit_location_detail!r}",
        )
        return
    if event_has_conference(event):
        state.fail("EDIT-book", f"in_person booking carries an online meeting: {event.get('conferenceData')!r}")
        return
    state.ok(
        "EDIT-book",
        f"A+C's overlapping paint auto-booked at painted cell {slot}; event {event_id} carries the PATCHed "
        f"location, no online meeting, and excludes removed invitee B",
    )

    # Trailing guard: the poll is now booked, so cancel's CAS must refuse it.
    r = sched.request("POST", f"/v1/polls/{poll_id}/cancel")
    if r.status_code != 409:
        state.fail("EDIT-cancel", f"expected 409 cancelling an already-booked poll, got {r.status_code} {r.text[:300]!r}")
        return
    state.ok("EDIT-cancel", "cancel on the booked poll correctly refused (409 invalid_status)")

    # --- Poll 2: deadline arm + resolve-slimming guard -----------------------
    # The PATCH target is derived from whatever deadline actually comes back,
    # not an assumed value.
    deadline_invitees = [{"email": env.invitee_a_email, "name": "Poll Smoke Edit Deadline"}]
    body_req2 = create_poll_body("EDIT deadline", deadline_invitees, now)
    title2 = body_req2["title"]
    status, body2 = post_poll(sched, body_req2)
    if status != 201:
        state.fail("EDIT-deadline", f"create poll: {status} {body2!r}")
        return
    poll_id2 = body2["id"]
    state.poll_ids.add(poll_id2)

    status, poll2_created = get_poll(sched, poll_id2)
    if status != 200:
        state.fail("EDIT-deadline", f"GET poll after create: {status} {poll2_created!r}")
        return
    current_deadline = poll2_created.get("deadlineUtc")
    range_end = poll2_created.get("rangeEnd")
    a_row_2 = next((i for i in poll2_created.get("invitees", []) if i["email"] == env.invitee_a_email), None)
    if not current_deadline or not range_end or not a_row_2:
        state.fail("EDIT-deadline", f"created poll missing deadlineUtc/rangeEnd/invitee A row: {poll2_created!r}")
        return
    a_invitee_id_2 = a_row_2["id"]

    # Captured BEFORE the deadline PATCH — extending the deadline rotates
    # every non-dropped invitee's token, so this link must go dead.
    token_d = resolve_token("EDIT_D_TOKEN", "edit-deadline invitee", poll_id2, env.invitee_a_email)
    status, grid_before = public_grid(public, env.url, poll_id2, token_d)
    if status != 200 or not grid_is_unlocked(grid_before):
        state.fail("EDIT-deadline", f"invitee link not live before the deadline PATCH: {status} {grid_before!r}")
        return

    try:
        new_deadline = deadline_extension_target(current_deadline, range_end)
    except AssertionError as e:
        state.fail("EDIT-deadline", str(e))
        return
    relink_not_before = int(_time.time())
    deadline_mark = mail_watermark()
    patch_status, patch_body2 = patch_poll(sched, poll_id2, {"deadlineUtc": new_deadline})
    if patch_status != 200:
        state.fail("EDIT-deadline", f"PATCH deadlineUtc: {patch_status} {patch_body2!r}")
        return
    want_dt = parse_instant(new_deadline)
    if not instants_equal(patch_body2.get("deadlineUtc"), new_deadline):
        state.fail(
            "EDIT-deadline",
            f"PATCH response deadlineUtc {patch_body2.get('deadlineUtc')!r} != requested {new_deadline!r}",
        )
        return

    status, grid_d_dead = public_grid(public, env.url, poll_id2, token_d)
    if status != 401 or grid_d_dead.get("error") != "invalid_token":
        state.fail(
            "EDIT-deadline",
            f"pre-PATCH invitee link still resolves after a deadline extension (should have rotated): "
            f"{status} {grid_d_dead!r}",
        )
        return

    status, poll2_after = get_poll(sched, poll_id2)
    if status != 200:
        state.fail("EDIT-deadline", f"GET poll after deadline PATCH: {status} {poll2_after!r}")
        return
    try:
        reread_dt = parse_instant(poll2_after.get("deadlineUtc") or "")
    except ValueError:
        state.fail("EDIT-deadline", f"re-read deadlineUtc not parseable: {poll2_after!r}")
        return
    if abs((reread_dt - want_dt).total_seconds()) > 1.0:
        state.fail(
            "EDIT-deadline",
            f"re-read poll deadlineUtc {poll2_after.get('deadlineUtc')!r} != requested {new_deadline!r}",
        )
        return

    # The re-issued link (P-M4) — mined from the "Deadline extended" mail —
    # opens the unlocked grid.
    token_d2 = resolve_token(
        "EDIT_D2_TOKEN", "edit-deadline invitee (re-linked by the PATCH)", poll_id2, env.invitee_a_email,
        not_before=relink_not_before,
    )
    status, grid_d2 = public_grid(public, env.url, poll_id2, token_d2)
    if status != 200 or not grid_is_unlocked(grid_d2):
        state.fail("EDIT-deadline", f"re-issued link after the deadline PATCH does not open the grid: {status} {grid_d2!r}")
        return
    state.ok(
        "EDIT-deadline",
        "PATCH deadlineUtc rotates the pre-PATCH link dead, the re-issued link opens the grid, and the "
        "poll re-reads with the new deadline",
    )
    mail_check(
        state, "EDIT-deadline-mail", env.invitee_a_email, subject_deadline_extended(title2), deadline_mark,
        lambda m: deadline_mail_ok(m, new_deadline),
        f"invitee got exactly 1 'Deadline extended' showing {format_date_time_utc(new_deadline)}",
    )

    # Resolve slimming (Card C): extendDeadline/dropInvitee are gone from
    # ResolveBody's discriminated union — a zod 400 validation_failed. Both
    # bodies are shaped exactly as the pre-slimming schema required, so the
    # 400 can only come from the action literal itself being gone.
    try:
        extend_target = deadline_extension_target(new_deadline, range_end)
    except AssertionError as e:
        state.fail("EDIT-resolve-slim", str(e))
        return
    r = sched.request(
        "POST", f"/v1/polls/{poll_id2}/resolve", json={"action": "extendDeadline", "deadlineUtc": extend_target},
    )
    if r.status_code != 400:
        state.fail(
            "EDIT-resolve-slim-extend",
            f"expected 400 rejecting resolveMeetingPoll{{action:extendDeadline}} (moved to PATCH), "
            f"got {r.status_code} {r.text[:300]!r}",
        )
        return
    extend_slim_body = safe_json_body(r.text)
    if extend_slim_body.get("error") != "validation_failed":
        state.fail(
            "EDIT-resolve-slim-extend",
            f"expected error=validation_failed rejecting the removed extendDeadline action, got {extend_slim_body!r}",
        )
        return
    state.ok(
        "EDIT-resolve-slim-extend",
        "resolveMeetingPoll{action:'extendDeadline', deadlineUtc:<a value the OLD schema would have "
        "accepted>} now 400s validation_failed — moved to updateMeetingPoll",
    )

    r = sched.request(
        "POST", f"/v1/polls/{poll_id2}/resolve", json={"action": "dropInvitee", "inviteeId": a_invitee_id_2},
    )
    if r.status_code != 400:
        state.fail(
            "EDIT-resolve-slim-drop",
            f"expected 400 rejecting resolveMeetingPoll{{action:dropInvitee}} (moved to PATCH), "
            f"got {r.status_code} {r.text[:300]!r}",
        )
        return
    drop_slim_body = safe_json_body(r.text)
    if drop_slim_body.get("error") != "validation_failed":
        state.fail(
            "EDIT-resolve-slim-drop",
            f"expected error=validation_failed rejecting the removed dropInvitee action, got {drop_slim_body!r}",
        )
        return
    state.ok(
        "EDIT-resolve-slim-drop",
        "resolveMeetingPoll{action:'dropInvitee', inviteeId:<invitee A's real id>} now 400s "
        "validation_failed — moved to updateMeetingPoll",
    )

    # Trailing cancel: this poll never got painted, so it's still open —
    # cancel must succeed, and its one invitee is told (P-M5).
    cancel_mark = mail_watermark()
    r = sched.request("POST", f"/v1/polls/{poll_id2}/cancel")
    if r.status_code != 200:
        state.fail("EDIT-deadline-cancel", f"expected 200 cancelling an open poll, got {r.status_code} {r.text[:300]!r}")
        return
    cancel_body = safe_json_body(r.text)
    if cancel_body.get("status") != "cancelled":
        state.fail("EDIT-deadline-cancel", f"unexpected cancel body: {cancel_body!r}")
        return
    err = check_cancelled(sched, poll_id2, window_from, window_to)
    if err:
        state.fail("EDIT-deadline-cancel", err)
        return
    state.ok("EDIT-deadline-cancel", "open deadline-arm poll cancelled; re-read cancelled, no slot, no bookings row")
    mail_check(
        state, "EDIT-deadline-cancel-mail", env.invitee_a_email, subject_cancelled(title2), cancel_mark,
        cancel_mail_ok, "the invitee got exactly 1 cancellation notice",
    )


# =============================================================================
# main
# =============================================================================


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Live smoke for the meeting-poll feature.")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS),
                   # WP2 review finding 6: os.environ.get(..., "google") only
                   # substitutes "google" when SMOKE_PROVIDER is entirely
                   # UNSET — SMOKE_PROVIDER="" (a common shell artifact) would
                   # otherwise become argparse's literal default and bypass
                   # `choices` validation.
                   default=os.environ.get("SMOKE_PROVIDER") or "google",
                   help="Calendar provider of the ORGANISER identity (default: $SMOKE_PROVIDER "
                        "or google). Invitee mailboxes stay Gmail regardless (see module "
                        "docstring's Microsoft organiser section). microsoft drives Graph for "
                        "the organiser's calendar and Sent-mail relay, and switches EDIT "
                        "mode's Poll-1 create location kind from 'meet' to 'phone'.")
    return p.parse_args(argv)


def main() -> int:
    # WP2 review finding 5: parse_args() runs BEFORE the Mon-Thu run-day
    # gate, so --help or an invalid --provider surfaces argparse's own
    # error immediately — even on a Fri-Sun — instead of a "REFUSING TO
    # RUN" weekend message that has nothing to do with what was actually
    # wrong with the invocation.
    args = parse_args()
    provider = args.provider

    if os.environ.get("POLL_SMOKE_ALLOW_ANY_DAY", "").lower() != "true":
        today = date.today()
        if not is_run_day_ok(today):
            raise SystemExit(
                f"REFUSING TO RUN on {today} ({today.strftime('%A')}) — this harness needs "
                f"Mon-Thu business-hours availability ahead in the week (like L6's weekend "
                f"caveat). Set POLL_SMOKE_ALLOW_ANY_DAY=true to override."
            )

    env = PollSmokeEnv.from_environ(provider=provider)
    sched = SchedulerClient(env.organiser)

    # Preflight (WP2.4 — poll-smoke had none before this): a wrong A_BEARER
    # or a Google bearer run under --provider microsoft must fail here, in
    # the first second of the run, not mid-run against a confusing 403/404
    # or Graph 401 twenty minutes in.
    whoami_status, whoami_body = get_whoami(sched)
    if whoami_status != 200:
        raise SystemExit(f"preflight GET /v1/whoami failed: {whoami_status} {whoami_body!r}")
    whoami_err = check_whoami(whoami_body, env.organiser.expected_email, provider)
    if whoami_err:
        raise SystemExit(f"preflight whoami check failed: {whoami_err}")
    whoami_warning = whoami_provider_warning(whoami_body)
    if whoami_warning:
        print(f"warning: {whoami_warning}", file=sys.stderr)

    cal = make_calendar_client(sched, provider)
    # Mailbox-first token relay (T3, extended to Microsoft in WP2): unconditional
    # construction is safe and cheap — neither reader makes an API call until
    # first used, so if the organiser's token lacks the provider's mail-read
    # scope (GOOGLE_GMAIL_READ_SCOPE_ENABLED / MICROSOFT_MAIL_READ_SCOPE_ENABLED
    # not live on this env, or A hasn't re-consented) the first real call
    # 403s, resolve_token's fallback kicks in, and every prompt after that
    # behaves exactly as it did pre-T3.
    reader = make_mail_reader(sched, provider)
    configure_mail_reader(reader)
    public = _smoke_lib.http_client(timeout=30.0)
    state = RunState()
    if env.d1_database_id:
        print(reset_organiser_mail_cap(d1_for_db_id(env.d1_database_id, env.repo_root), whoami_body["email"]))
    else:
        print("warning: D1_DATABASE_ID not set — the organiser's outbound mail cap counter was not reset; "
              "a second run in one UTC day can 429 mail_cap_exceeded", file=sys.stderr)

    try:
        run_happy_path(env, sched, cal, public, state)
        run_nudge_check(env, sched, public, state)
        run_unhappy_mode(env, sched, cal, public, state)
        run_hidden_invitee_mode(env, sched, cal, public, state)
        run_guestwait_mode(env, sched, cal, public, state)
        run_bookbest_mode(env, sched, cal, public, state)
        run_edit_mode(env, sched, cal, public, state)
    finally:
        cleaned: list[str] = []
        not_cleaned: list[str] = []
        for eid in state.event_ids:
            try:
                cal.delete_event(eid)
                cleaned.append(f"calendar event {eid} deleted")
            except Exception as e:
                not_cleaned.append(f"calendar event {eid} NOT deleted: {e}")
        if env.d1_database_id:
            try:
                d1 = d1_for_db_id(env.d1_database_id, env.repo_root)
                n = wipe_harness_polls(d1)
                counts = {
                    table: int((d1.query(sql) or [{}])[0].get("n", -1))
                    for table, sql in cleanup_verification_sql(state.poll_ids)
                }
                residue = cleanup_residue(n, state.poll_ids, counts)
                if residue:
                    not_cleaned.extend(residue)
                else:
                    cleaned.append(
                        f"{n} poll row(s) + cascaded poll_invitees/poll_responses/bookings wiped from D1 "
                        f"(re-read: 0 left)"
                    )
            except Exception as e:
                not_cleaned.append(f"D1 poll wipe failed: {e}")
        else:
            not_cleaned.append(manual_poll_cleanup_hint(env.wrangler_env))

        plans_cleaned, plans_not_cleaned = cleanup_plans(sched, state.plan_hashes)
        cleaned.extend(plans_cleaned)
        not_cleaned.extend(plans_not_cleaned)

        print("\nCLEANUP — cleaned:")
        for c in cleaned:
            print(f"  - {c}")
        print("CLEANUP — NOT cleaned:")
        for n in not_cleaned:
            print(f"  - {n}")

        sched.close()
        cal.close()
        reader.close()
        public.close()

    print("\n=== SUMMARY ===")
    for r in state.results:
        print(f"{r.status}  {r.label}  {r.notes}")
    code, line = run_verdict(state.results, not_cleaned)
    print(f"\n{line}")
    return code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except KeyboardInterrupt:
        sys.exit("interrupted")
