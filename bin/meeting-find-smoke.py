#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Internal meeting find smoke (runbook §U; plan internal design notes
internal-meeting-find.md, card M11). Smoke envs only: prod and trial are
refused by the shared guards before any call.

A (requester) finds a time with B (an Optical attendee) and C (a
calendar-only address: S1 offboards it, so it has no Optical account on this
deployment; free/busy readable by A), over a window that sits exactly on one of B's committed
task chunks, so every candidate displaces it. Then A books option 0, B's
webhook replan moves the chunk, and A's own replan leaves the found meeting
where it is (verdict `group_placed`, D7).

Steps (labels are the card's step numbers; they RUN in this order, every
find before the book, so a 202 on book resumes cleanly):
  S1  offboard C (A is an admin on the target: C is meeting-smoke's and
      booking-smoke's signed-in C, and the find needs it calendar-only; a
      404 means C never had an account), share B's free/busy with A if A
      can't read it yet (revoked at cleanup), seed B (a 60-min task titled with a per-run sentinel, resolved and
      committed in a blank week), check A can read B's and C's free/busy
      (C free), then A seeds a meeting with B a day off the chunk and B
      accepts it (A owns it as movable, B holds the same occurrence), then A
      finds with [B, C] over the chunk: 200, the sentinel never appears in
      the raw response (no titles), and `wrangler tail` holds exactly one
      `meeting_find` line with shared == 1 and waves == 2: A's leaf priced
      first, B's against A's landings (D12). The tail half is skipped, and
      said so, under --no-tail.
  S2  options[0]: B is kind "optical" with churn > 0 (or moved >= 1), C is
      kind "calendar_only", and a token is present.
  S7  --fanout only (dev, MEETING_FIND_FANOUT="true" deployed): the S1 find
      again returns the same option SET (sorted starts, not byte-identity:
      plan step 6 "Determinism caveat"), and `wrangler tail` holds exactly one
      `meeting_find_fanout` line with leaves == 2 (A and B; C has none) and
      rpc_failed == 0. A failed leaf is re-priced in-process with the same
      answer, so only those counts prove fan-out ran. Its `meeting_find`
      line must show the same 2 waves over RPC. Both finds' wall times
      are printed (compare with a default run on a fan-out-off deploy). The
      tail half is skipped, and said so, under --no-tail.
  S5  an attendee A can't read (UNREADABLE_EMAIL) -> 422
      attendee_availability_unknown listing it.
  S6  --provider microsoft only: a cross-provider attendee
      (CROSS_PROVIDER_EMAIL, a Google address) -> 422 listing it.
  S3  book optionIndex 0 -> 200 {eventId}, and the event is on A's calendar
      at that slot with B and C invited, stamped optical_find. A 202
      awaiting_confirmation (the smoke client is agent-confirm gated) is a
      clean stop: confirm the
      emailed link within the token's 15 minutes, then re-run with
      `--skip-to S3`, which re-discovers the run's event and seeded task.
  S4  B's webhook replan (bounded poll of B's latest plan covering the slot)
      proposes the seeded chunk off the meeting slot.
  S8  B accepts the invite; A's next resolve keeps the found meeting: its
      task row carries movable_verdict.reason "group_placed" and its block
      stays on the booked slot.

Group-cost moves (internal design notes, card
G14; runbook §J). Run only when the deployment has GROUP_COST_MOVES_ENABLED
and OWNED_MEETINGS_ENABLED both "true", read off the Workers settings API
(as engine-smoke does); otherwise each step is a SKIP naming the flag, and a
settings read that fails fails them. One `wrangler tail` serves them all
(each step reads its own window of `group_move` lines, re-reading until they
arrive: tail delivery lags, see await_tail); --no-tail skips the
log halves and says so. Each seeds its own blank week after S1's, except S9,
S10 and S13, which reuse S3's found meeting:
  S9  (Google only) A's blocker over the found meeting, B's share with A
      revoked (only a share the run made): A's resolve leaves it frozen;
      tail `group_move {displaced, found, fallback, attendee_unreadable}`.
      B's share is restored before S10.
  S10 B readable again: A's resolve moves it off the blocker; the row's
      `group_placement` memo is {kind displaced, from, to}; tail `move`;
      D1 shows `group_move` audit rows. A second resolve puts it at the same
      slot with a `reused:true` line and no new audit row (no attendee read).
  S11 B's committed chunk K in a new week, an A-B meeting a day off it, and A
      blocked everywhere but K: the displaced meeting moves onto K (today's
      mask excludes K, B is busy there; B's week can move the chunk).
  S12 A's must-fit task on the meeting's slot Z and blockers everywhere but
      Z and the next half hour Y, B's (uncommitted) must-fit task on Y: A's
      solve proposes Y, the group refuses (B would drop priority 100, staying
      drops A's 10): the meeting stays, memo kind fit with to == from, tail
      `{fit, ordinary, hold, stay_wins}`.
  In S10-S12 the webhook replan that settles the calendar change may decide
  and stamp the memo first, so the step's tail check accepts a fresh decision
  from any trigger in the step and the API resolve's own line fresh or
  reused (a reused hold logs reason null).
  S13 Commit the S10 and S11 moves: the events land with their attendees and
      the found meeting's optical_find stamp, no `commit_group_move_stale`;
      B's webhook replan moves K off S11's meeting; a further resolve moves
      neither.
  S14 Book a found meeting (B, C) in a new week and block the whole week:
      the resolve warns "<title>: unresolved_clash" and keeps it; exactly one
      clash notice in A's sent mail (a webhook replan of the same clash sends
      none, a tail line proves it ran); then the remedy: `meeting_attendees`
      off the row, a find and book in a later week, cancelMeeting on the
      original; the original is gone and the new event invites the same people.
A 202 on S13's commit or S14's book/cancel (agent-confirm gated client) skips
that step; nothing is resumed.

Cleanup on every exit except the 202 stop: the booked event (and any
"[mf-smoke]" event in the run's weeks on A's calendar), every event a group
step created, B's sentinel tasks and their chunk events, B's free/busy share
with A if the run made it (a share that already existed stays), A's imported
rows for the run's meetings and S12's task, and every pending plan of A's
and B's made since the run started whose week is one of the run's (the
webhook replans included). Anything that couldn't be removed is printed.

Env (tokens only ever from the environment, never written anywhere):
  SCHEDULER_URL, D1_DATABASE_ID          (guards: refuses prod and trial)
  A_BEARER/A_REFRESH/A_EXPECTED_EMAIL    requester (Optical)
  B_BEARER/B_REFRESH/B_EXPECTED_EMAIL    attendee (Optical)
  C_EMAIL                                calendar-only attendee address
  UNREADABLE_EMAIL                       optional, default below
  CROSS_PROVIDER_EMAIL                   --provider microsoft only
  CLOUDFLARE_API_TOKEN, SMOKE_WRANGLER_ENV  the tails, the deployed-flag read
                                         and S10's D1 audit check
  CLOUDFLARE_ACCOUNT_ID                  optional, the settings API's account
  SMOKE_TARGET=local (bin/local-smoke.py): no CLOUDFLARE_API_TOKEN; the
  tails read the launcher's sink, the deployed flags are its /__local/vars
  and S10's audit check reads the stack's D1 (wrangler d1 --local).

Usage:
  op run --env-file=.env -- uv run bin/meeting-find-smoke.py
  op run --env-file=.env -- uv run bin/meeting-find-smoke.py --fanout
  op run --env-file=.env -- uv run bin/meeting-find-smoke.py --provider microsoft
  uv run bin/meeting-find-smoke.py --self-test
"""
from __future__ import annotations

import argparse
import html
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import time as _time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Mapping
from zoneinfo import ZoneInfo

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)

assert_dev_url = _smoke_lib.assert_dev_url
assert_dev_db = _smoke_lib.assert_dev_db
assert_env_consistent = _smoke_lib.assert_env_consistent
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
Skip = _smoke_lib.Skip
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
run_steps = _smoke_lib.run_steps
format_summary = _smoke_lib.format_summary
safe_json_body = _smoke_lib.safe_json_body
post_resolve = _smoke_lib.post_resolve
post_commit = _smoke_lib.post_commit

REPO_ROOT = Path(__file__).resolve().parent.parent

# =============================================================================
# Constants
# =============================================================================

STEP_ORDER: tuple[str, ...] = ("S1", "S2", "S7", "S5", "S6", "S3", "S4", "S8",
                               "S9", "S10", "S11", "S12", "S13", "S14")
RESUME_POINTS: tuple[str, ...] = ("S3", "S4", "S8")
STEP_DESC = {
    "S1": "seed B's chunk and an A-B meeting; A finds with B and C (no titles, 2 waves)",
    "S2": "B optical with churn, C calendar_only",
    "S7": "fan-out: same option set, every leaf over RPC (leaves=2, rpc_failed=0)",
    "S5": "unreadable attendee -> 422",
    "S6": "cross-provider attendee -> 422 (microsoft)",
    "S3": "book option 0; event on A's calendar with B and C",
    "S4": "B's webhook replan moves the chunk",
    "S8": "A's replan keeps the found meeting (group_placed)",
    "S9": "found meeting, displaced, B unreadable -> stays put (Google only)",
    "S10": "found meeting, displaced -> moved at group cost; a second resolve reuses the memo",
    "S11": "ordinary meeting, displaced -> moved onto B's chunk (a slot today's mask excludes)",
    "S12": "fit move the group refuses -> held (stay_wins)",
    "S13": "commit the group moves; B replans its chunk; a further resolve leaves both alone",
    "S14": "unresolved clash: warning, one notice email, then cancel and rebook next week",
}

# What a green run destroys, in both modes (bin/local-smoke.py's cleanup
# diff): S1's admin offboard of C, so the find sees a calendar-only
# attendee, deactivates C's users row and removes C's credential,
# calendar_sync row and Optical sessions, so C's bearer is dead (re-mint C).
# Exact, no glob.
LOCAL_SMOKE_DESTROYS = (
    "d1:users:changed:{C}",
    "d1:identity_tokens:removed:{C}",
    "d1:calendar_sync:removed:{C}/primary",
    "d1:oauth_tokens:removed:{C}/smoke-cli/access",
    "d1:oauth_tokens:removed:{C}/smoke-cli/refresh",
    "bearer:whoami:removed:{C}/C_BEARER",
)

TASK_PREFIX = "regsmoke-mf"        # B's seeded task: title AND external_id
EVENT_PREFIX = "[mf-smoke]"        # the booked event's title prefix
BOOK_TITLE = f"{EVENT_PREFIX} meeting-find smoke"   # S3's booked event
FANOUT_EVENT = "meeting_find_fanout"
FIND_EVENT = "meeting_find"
# S1's seeded A-B meeting (A organises, B accepts): one shared meeting, so the
# find prices A in wave 1 and B in wave 2 (D12).
SHARED_MEETINGS = 1
SHARED_WAVES = 2
# S7's fan-out leaves: one per Optical person, the requester A and B. C is
# calendar-only and never gets a leaf.
FANOUT_LEAVES = 2
DEFAULT_UNREADABLE_EMAIL = "optical-smoke-unreadable@example.com"
TASK_MINUTES = 60
MEETING_MINUTES = 30               # window = the 60-min chunk: 3 candidates, all over it
TOKEN_TTL_MINUTES = 15
WEBHOOK_WAIT_S = 240.0
COMMIT_WAIT_S = 90.0
FIND_TIMEOUT_NOTE = "the find can take up to MEETING_FIND_WALL_BUDGET_S (20 s)"

# G14, group-cost moves (internal design notes,
# "Smoke harness", "Failure and degrade"). The contract the steps assert on.
GROUP_FLAG = "GROUP_COST_MOVES_ENABLED"
OWNED_FLAG = "OWNED_MEETINGS_ENABLED"
GROUP_MOVE_EVENT = "group_move"                    # log line and audit action
GROUP_READ_ACTION = "group_move_attendee_read"     # audit action, one per attendee call
RESOLVE_FALLBACK_EVENT = "group_move_resolve_fallback"
STALE_EVENT = "commit_group_move_stale"
GROUP_MOVE_FIELDS: tuple[str, ...] = ("kind", "subject_kind", "outcome", "reason", "attendees", "optical",
                                      "waves", "certified", "reused", "wall_ms", "trigger")
# The worker logs `reason: null` (JSON.stringify keeps it, and the tail carries
# the console string as written); a copy that drops null fields (Workers
# Observability does) has no key at all. Both read as None.
GROUP_MOVE_NULLABLE: tuple[str, ...] = ("reason",)
GROUP_OUTCOMES: tuple[str, ...] = ("move", "hold", "fallback")
GROUP_TRIGGERS: tuple[str, ...] = ("api", "webhook", "cron")
HOLD_REASONS: tuple[str, ...] = ("cooldown", "stay_wins")
FALLBACK_REASONS: tuple[str, ...] = ("rate_limited", "wall_budget", "attendee_unreadable",
                                     "availability_read_failed", "no_common_slot", "shortlist_infeasible",
                                     "organiser_unpriced",
                                     "no_constraining_attendees", "error")
UNREADABLE_REASONS: tuple[str, ...] = ("attendee_unreadable", "no_constraining_attendees")
UNKNOWN_FIELD_MAX_CHARS = 40       # a field the harness doesn't know: a code, never text
REUSED_HOLD_REASON = None          # orchestrate.ts logReuse: a remembered hold logs no reason
CLASH_CODE = "unresolved_clash"    # body.warnings: "<title>: unresolved_clash"
CLASH_WORDS = "unresolved clash"   # every user-facing surface's wording (G-D18)
CLASH_TITLE = f"{EVENT_PREFIX} clash smoke"
GROUP_TASK_MINUTES = 60            # S11's B chunk
SETTLE_WAIT_S = 120.0              # a calendar change's webhook replan, before an API resolve
TAIL_FLUSH_S = 5.0                 # tail lag before a step's first read of its lines
TAIL_WAIT_S = 45.0                 # the most a step waits for its lines, flush included (await_tail)
TAIL_POLL_S = 3.0                  # between re-reads
TAIL_SLACK_MS = 3000               # client/worker clock slack around a step's window
EMAIL_WAIT_S = 300.0
EMAIL_QUIET_S = 60.0               # after the first notice: nothing else may arrive
SECOND_RESOLVE_WAIT_S = 120.0      # the nudge's webhook resolve, which must send nothing


# =============================================================================
# Env
# =============================================================================


@dataclass(frozen=True)
class FindEnv:
    url: str
    db_id: str
    a: Identity = field(repr=False)
    b: Identity = field(repr=False)
    c_email: str
    unreadable_email: str
    cross_provider_email: str | None
    c_google: "_smoke_lib.DirectGoogleCredential | None" = None

    @classmethod
    def from_environ(cls, environ: Mapping[str, str], provider: str) -> "FindEnv":
        def req(name: str) -> str:
            v = environ.get(name)
            if not v:
                raise SystemExit(f"missing required env var: {name}")
            return v

        url = req("SCHEDULER_URL").rstrip("/")
        assert_dev_url(url)
        db_id = req("D1_DATABASE_ID")
        assert_dev_db(db_id)
        assert_env_consistent(url, db_id)

        def identity(pfx: str) -> Identity:
            return Identity(
                scheduler_url=url,
                bearer=req(f"{pfx}_BEARER"),
                refresh_token=req(f"{pfx}_REFRESH"),
                expected_email=req(f"{pfx}_EXPECTED_EMAIL"),
                client_id=environ.get(f"{pfx}_CLIENT_ID", "smoke-cli"),
            )

        cross = environ.get("CROSS_PROVIDER_EMAIL") or None
        if provider == "microsoft" and not cross:
            raise SystemExit(
                "missing required env var: CROSS_PROVIDER_EMAIL (--provider microsoft: a Google "
                "address, the cross-provider attendee step S6 expects a 422 for)"
            )
        c_google = None
        # Google only: a Google token can't share a Microsoft C's free/busy.
        if provider != "microsoft" and environ.get("C_GOOGLE_REFRESH"):
            # C's own Google token (bin/google-direct-login.py): the run shares
            # C's free/busy with A itself. Needs the Desktop client it was minted with.
            c_google = _smoke_lib.DirectGoogleCredential(
                refresh_token=environ["C_GOOGLE_REFRESH"],
                client_id=req("GOOGLE_DIRECT_CLIENT_ID"),
                client_secret=req("GOOGLE_DIRECT_CLIENT_SECRET"),
            )
        return cls(
            url=url, db_id=db_id, a=identity("A"), b=identity("B"),
            c_email=req("C_EMAIL"),
            unreadable_email=environ.get("UNREADABLE_EMAIL") or DEFAULT_UNREADABLE_EMAIL,
            cross_provider_email=cross,
            c_google=c_google,
        )


# =============================================================================
# Pure predicates (unit-tested in bin/test_meeting_find_smoke_guard.py)
# =============================================================================


def to_utc(iso: str) -> datetime:
    """An ISO instant as an aware UTC datetime; a naive one is read as UTC."""
    dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def overlaps(a_start: str, a_end: str, b_start: str, b_end: str) -> bool:
    return to_utc(a_start) < to_utc(b_end) and to_utc(b_start) < to_utc(a_end)


def attendee_entry(option: dict, email: str) -> dict | None:
    want = email.lower()
    for a in option.get("attendees") or []:
        if (a.get("email") or "").lower() == want:
            return a
    return None


def find_shape_problems(body: dict, b_email: str, c_email: str) -> list[str]:
    """Every way a find 200 misses S2's assertions; empty means it passes."""
    problems: list[str] = []
    if not body.get("token"):
        problems.append("no token in the find response")
    options = body.get("options") or []
    if not options:
        problems.append("no options in the find response")
        return problems
    top = options[0]
    b = attendee_entry(top, b_email)
    if b is None:
        problems.append(f"options[0] has no attendee {b_email}")
    else:
        if b.get("kind") != "optical":
            problems.append(f"{b_email} is kind {b.get('kind')!r}, expected 'optical'")
        churn = b.get("churn") or 0
        moved = b.get("moved") or 0
        if not (churn > 0 or moved >= 1):
            problems.append(
                f"{b_email}'s chunk under the slot isn't priced: churn={churn!r} moved={moved!r} "
                f"(expected churn > 0 or moved >= 1)"
            )
    c = attendee_entry(top, c_email)
    if c is None:
        problems.append(f"options[0] has no attendee {c_email}")
    elif c.get("kind") != "calendar_only":
        problems.append(f"{c_email} is kind {c.get('kind')!r}, expected 'calendar_only'")
    return problems


def assert_no_titles(raw: str, sentinels: list[str]) -> None:
    """D8: a find never carries a title. Substring scan of the raw body."""
    low = raw.lower()
    for s in sentinels:
        if s and s.lower() in low:
            raise AssertionError(f"title leak: the sentinel {s!r} appears in the find response")


def unreadable_422_problem(status: int, body: dict, email: str) -> str | None:
    if status != 422:
        return f"expected 422 attendee_availability_unknown, got {status}: {repr(body)[:300]}"
    if body.get("error") != "attendee_availability_unknown":
        return f"expected error attendee_availability_unknown, got {body.get('error')!r}"
    listed = [str(x).lower() for x in (body.get("unreadable") or [])]
    if email.lower() not in listed:
        return f"422 unreadable {body.get('unreadable')!r} doesn't list {email}"
    return None


def option_starts(body: dict) -> list[datetime]:
    return sorted(to_utc(o["start"]) for o in (body.get("options") or []))


def same_option_set(a: dict, b: dict) -> bool:
    return option_starts(a) == option_starts(b)


def book_outcome(status: int, body: dict) -> str:
    if status == 200 and body.get("eventId"):
        return "booked"
    if status == 202:
        return "awaiting"
    return "error"


def resume_hint(provider: str) -> str:
    flag = "" if provider == "google" else f" --provider {provider}"
    return (
        f"book answered 202 awaiting_confirmation: A's smoke client is agent-confirm gated. "
        f"Open the confirmation email in A's mailbox and confirm within {TOKEN_TTL_MINUTES} minutes "
        f"of the find (the token expires then), then re-run: "
        f"uv run bin/meeting-find-smoke.py{flag} --skip-to S3. "
        f"The seeded task was left in place for the resume."
    )


def missing_invitees(event: dict, emails: list[str]) -> list[str]:
    have = {(a.get("email") or "").lower() for a in (event.get("attendees") or [])}
    return [e for e in emails if e.lower() not in have]


def task_chunks(schedule: list[dict], task_id: str) -> list[dict]:
    return [c for c in schedule if c.get("task_id") == task_id]


def first_chunk(schedule: list[dict], task_id: str) -> dict | None:
    chunks = sorted(task_chunks(schedule, task_id), key=lambda c: to_utc(c["start"]))
    return chunks[0] if chunks else None


def chunk_moved_off(schedule: list[dict], task_id: str, slot_start: str, slot_end: str) -> bool:
    """The plan still schedules the task, and none of its blocks overlaps the slot."""
    chunks = task_chunks(schedule, task_id)
    return bool(chunks) and not any(overlaps(c["start"], c["end"], slot_start, slot_end) for c in chunks)


def found_meeting_row(tasks: list[dict], event_id: str) -> dict | None:
    for t in tasks:
        src = t.get("source") or {}
        if src.get("kind") == "meeting" and src.get("external_id") == event_id:
            return t
    return None


def verdict_reason(task: dict | None) -> str | None:
    if not task:
        return None
    return (task.get("movable_verdict") or {}).get("reason")


def c_offboard_problem(status: int, c_email: str) -> str | None:
    """Why A's offboard of C ([google].c or [microsoft].c, a signed-in
    account for meeting-smoke and booking-smoke) left C unfit as the
    calendar-only attendee, or None. 200 offboarded it (or it already was);
    404 unknown_subject means C never had an account."""
    if status in (200, 404):
        return None
    return (f"offboarding C ({c_email}) answered {status}: A must be an admin on the target "
            f"(admin scope) for the run to make C calendar-only")


def freebusy_problem(calendars: dict, email: str, label: str, provider: str = "google") -> str | None:
    """Why A can't use `email` as a free attendee over the queried slot, or None.
    `calendars` is a query_freebusy map (keys may differ in case)."""
    entry = calendars.get(email)
    if entry is None:
        entry = next((v for k, v in calendars.items() if k.lower() == email.lower()), None)
    if (entry is None or entry.get("errors")) and provider == "microsoft":
        return (f"A can't read {label} ({email})'s free/busy: it must be [microsoft].c in A's tenant, "
                f"with its calendar's My Organization sharing at free/busy or more, or the find "
                f"answers 422 attendee_availability_unknown")
    if entry is None or entry.get("errors"):
        return (f"A can't read {label} ({email})'s free/busy, and the run holds no token to share it: "
                f"sign {label} in to Google directly (eval \"$(op run --env-file=.env -- uv run "
                f"bin/google-direct-login.py C)\") and re-run, or the find answers 422 "
                f"attendee_availability_unknown")
    if entry.get("busy"):
        return f"{label} ({email}) is busy over the seeded slot: clear that calendar for the run's week"
    return None


def find_stamp(event: dict) -> str | None:
    """The booked event's private `optical_find` property (the find id), or None."""
    return ((event.get("extendedProperties") or {}).get("private") or {}).get("optical_find") or None


def run_plan_hashes(plans: list[dict], started_at: str, slot_start: str) -> list[str]:
    """Pending plans made since the run started whose window covers the slot:
    the run's own replans (webhook ones included), never older plans."""
    out: list[str] = []
    for p in plans:
        w = p.get("window")
        if not w or not p.get("created_at"):
            continue
        if to_utc(p["created_at"]) < to_utc(started_at):
            continue
        if to_utc(w["start"]) <= to_utc(slot_start) < to_utc(w["end"]):
            out.append(p["plan_hash"])
    return out


def _readable(calendars: dict, email: str) -> bool:
    entry = calendars.get(email)
    if entry is None:
        entry = next((v for k, v in calendars.items() if k.lower() == email.lower()), None)
    return entry is not None and not entry.get("errors")


def ensure_shared(owner_cal, viewer_cal, owner_email: str, viewer_email: str, owner_label: str,
                  time_min: str, time_max: str, provider: str = "google",
                  timeout: float | None = None, interval: float | None = None) -> bool:
    """Make `owner_email`'s free/busy readable from `viewer_cal`, so the run
    needs nothing shared by hand. Returns True when THIS call granted it
    (freeBusyReader, revoked at cleanup), False when it was already readable
    (a share the developer made stays untouched). The provider applies the
    change with lag (Google's ACL ~2 min, Exchange's org-default
    calendarPermissions up to ~10), so it polls for the provider's budget
    (_smoke_lib.sharing_propagation_timeout) until the viewer can read the owner."""
    if _readable(viewer_cal.query_freebusy([owner_email], time_min, time_max), owner_email):
        return False
    owner_cal.set_visibility(viewer_email, "freeBusyReader", owner_label)
    timeout = _smoke_lib.sharing_propagation_timeout(provider) if timeout is None else timeout
    interval = _smoke_lib.sharing_poll_interval(provider) if interval is None else interval
    if _smoke_lib.poll_sharing(
        lambda: _readable(viewer_cal.query_freebusy([owner_email], time_min, time_max), owner_email),
        timeout=timeout, interval=interval, what=f"{owner_label}'s free/busy share with {viewer_email}",
    ):
        return True
    raise AssertionError(
        f"{owner_label}'s free/busy share with {viewer_email} did not propagate within {timeout:.0f}s "
        f"(granted freeBusyReader; {_smoke_lib.sharing_propagation_hint(provider, owner_label)})"
    )


def make_sentinel(epoch: int, grants: str) -> str:
    """B's task title and external_id. `grants` names the shares with A this
    run made itself ("b", "c", "bc"), as `-g<grants>-`, so a --skip-to resume
    knows which to revoke."""
    return f"{TASK_PREFIX}-g{grants}-{epoch}" if grants else f"{TASK_PREFIX}-{epoch}"


def sentinel_grants(sentinel: str) -> str:
    m = re.fullmatch(rf"{re.escape(TASK_PREFIX)}-g([bc]+)-\d+", sentinel)
    return m.group(1) if m else ""


def sentinel_started_at(sentinel: str) -> str | None:
    """The epoch a `regsmoke-mf-<epoch>` sentinel was minted at, as ISO-Z: a
    --skip-to resume's cleanup window starts at the FIRST run, not the resume."""
    tail = sentinel.rsplit("-", 1)[-1]
    if not tail.isdigit():
        return None
    return iso_z(datetime.fromtimestamp(int(tail), tz=timezone.utc))


def _tail_entries(text: str, since_ms: int | None = None, until_ms: int | None = None):
    """Every console entry's message list in a `wrangler tail --format json`
    capture, in order: wrangler wraps each invocation's console calls in its
    own (pretty-printed) event, one `logs` entry per call. With a window, only
    entries whose (worker-side, epoch ms) timestamp falls inside it."""
    windowed = since_ms is not None or until_ms is not None
    dec = json.JSONDecoder()
    i = 0
    while (i := text.find("{", i)) != -1:
        try:
            event, end = dec.raw_decode(text, i)
        except ValueError:
            i += 1
            continue
        i = end
        if not isinstance(event, dict):
            continue
        for entry in event.get("logs") or []:
            entry = entry or {}
            ts = entry.get("timestamp")
            if windowed:
                if type(ts) is not int:
                    continue
                if since_ms is not None and ts < since_ms:
                    continue
                if until_ms is not None and ts > until_ms:
                    continue
            yield entry.get("message") or []


def log_lines(text: str, msg: str, since_ms: int | None = None, until_ms: int | None = None) -> list[dict]:
    """Every worker log line named `msg` in a `wrangler tail --format json`
    capture: the worker logs one JSON object per line as a console message
    (util/json-log.ts). `since_ms`/`until_ms` keep the lines logged inside a
    window (epoch ms), so one tail can serve several steps."""
    out: list[dict] = []
    for messages in _tail_entries(text, since_ms, until_ms):
        for m in messages:
            if not isinstance(m, str):
                continue
            try:
                line = json.loads(m)
            except ValueError:
                continue
            if isinstance(line, dict) and line.get("msg") == msg:
                out.append(line)
    return out


def named_log_entries(text: str, name: str, since_ms: int | None = None,
                      until_ms: int | None = None) -> list[dict]:
    """Every log entry named `name`, whichever way the worker wrote it: a JSON
    line with that `msg` (log()), or console.warn(name, {fields}) (wrangler
    keeps the arguments as a list). The latter comes back as {"msg": name,
    **fields}."""
    out: list[dict] = []
    for messages in _tail_entries(text, since_ms, until_ms):
        if messages and messages[0] == name:
            fields = next((m for m in messages[1:] if isinstance(m, dict)), {})
            out.append({"msg": name, **fields})
            continue
        for m in messages:
            if not isinstance(m, str):
                continue
            try:
                line = json.loads(m)
            except ValueError:
                continue
            if isinstance(line, dict) and line.get("msg") == name:
                out.append(line)
    return out


def fanout_summaries(text: str) -> list[dict]:
    return log_lines(text, FANOUT_EVENT)


def wave_problem(lines: list[dict]) -> str | None:
    """None when exactly one find priced in 2 waves over 1 shared meeting (D12):
    A organises the seeded meeting B accepted, so A's leaf runs first and B's
    is priced against A's landings. One wave means B never waited on A."""
    if not lines:
        return f"{FIND_EVENT} not in the tail (is the tail attached to this deployment?)"
    if len(lines) != 1:
        return f"{len(lines)} {FIND_EVENT} lines in the tail, expected 1 (another find ran on this target?)"
    waves, shared = lines[0].get("waves"), lines[0].get("shared")
    if type(waves) is not int or type(shared) is not int:
        return f"{FIND_EVENT} line has no int waves/shared (is this branch's worker deployed?): {lines[0]}"
    if shared != SHARED_MEETINGS or waves != SHARED_WAVES:
        return (f"{FIND_EVENT} shared={shared} waves={waves}, expected shared={SHARED_MEETINGS} "
                f"waves={SHARED_WAVES}: A's seeded meeting with B wasn't priced as a shared meeting "
                f"(not promoted to movable on A's side: OWNED_MEETINGS_ENABLED, B accepted, B readable "
                f"by A? or B's copy not matched)")
    return None


def shared_meeting_start(chunk_start: str, tz: str) -> str:
    """The seeded A-B meeting: a day off B's chunk at the same wall time, in the
    same Mon-Sun week of A's tz (back a day from Friday on), so it never
    overlaps the find window yet sits in the weeks the find prepares."""
    t = to_utc(chunk_start).astimezone(ZoneInfo(tz))
    return (t + timedelta(days=-1 if t.weekday() >= 4 else 1)).isoformat()


def shared_meeting_title(sentinel: str) -> str:
    """Carries the sentinel, so the no-titles scan covers it and cleanup finds it."""
    return f"{sentinel} shared"


def run_rows_of_a(tasks: list[dict]) -> list[dict]:
    """A's task rows this harness caused: the imported meetings (the seeded
    ones carry the sentinel, the booked ones the event prefix) and A's
    must-fit task of S12."""
    out = []
    for t in tasks:
        title = str(t.get("title") or "")
        if f"{TASK_PREFIX}-" in title or title.startswith(EVENT_PREFIX):
            out.append(t)
    return out


def fanout_problem(summaries: list[dict], expected_leaves: int) -> str | None:
    """None when exactly one find fanned out and every leaf answered over RPC.
    A failed or refused leaf is re-run in-process with the same answer, so the
    option set can't tell broken fan-out apart: only these counts can."""
    if not summaries:
        return f'{FANOUT_EVENT} not in the tail: is MEETING_FIND_FANOUT="true" deployed with ENGINE_RPC bound?'
    if len(summaries) != 1:
        return f"{len(summaries)} {FANOUT_EVENT} lines in the tail, expected 1 (another find ran on this target?)"
    s = summaries[0]
    leaves, failed = s.get("leaves"), s.get("rpc_failed")
    if type(leaves) is not int or type(failed) is not int:
        return f"malformed {FANOUT_EVENT} line: {s}"
    if leaves != expected_leaves:
        return (f"{FANOUT_EVENT} leaves={leaves}, expected {expected_leaves} (one per Optical person; "
                f"0 means no leaf went over RPC: an estimates-only budget, or no shortlist)")
    if failed != 0:
        return (f"{FANOUT_EVENT} rpc_failed={failed} of {leaves}: those leaves were re-priced in-process "
                f"(EngineRpc.pricePerson refused or failed: both flags \"true\" on the deployment, ENGINE_RPC bound?)")
    return None


def find_timing_note(first_s: float | None, repeat_s: float | None, summary: dict | None) -> str:
    """Client-side find times (and the server's fan-out wall when captured).
    Compare a default run on a fan-out-off deploy with a --fanout run."""
    fmt = lambda v: "n/a" if v is None else f"{v:.2f}s"  # noqa: E731
    parts = [f"S1 find {fmt(first_s)}"]
    if repeat_s is not None:
        parts.append(f"S7 find {fmt(repeat_s)}")
    if summary is not None:
        parts.append(f"{FANOUT_EVENT} wall_ms={summary.get('wall_ms')} leaves={summary.get('leaves')}")
    return "; ".join(parts)


def exit_code(results: list[StepResult]) -> int:
    """pass012: 1 on any failure, 0 with at least one genuine pass, else 2."""
    if any(not r.passed for r in results):
        return 1
    genuine = [r for r in results if not r.notes.startswith("SKIP:")]
    return 0 if genuine else 2


def steps_to_run(skip_to: str | None) -> list[str]:
    if skip_to is None:
        return list(STEP_ORDER)
    return list(STEP_ORDER[STEP_ORDER.index(skip_to):])


def is_run_sentinel(external_id: str) -> bool:
    """B's S1 task id (`regsmoke-mf[-g<grants>]-<epoch>`), never a group
    step's extra task (`regsmoke-mf-x-<label>-<epoch>`): a --skip-to resume
    must find the run's own seed."""
    return re.fullmatch(rf"{re.escape(TASK_PREFIX)}(-g[bc]+)?-\d+", external_id or "") is not None


def is_s3_booking(event: dict) -> bool:
    """S3's booked event, not one a group step booked or created."""
    return (event.get("summary") or "") == BOOK_TITLE


# --- G14: group-cost moves (S9-S14) -------------------------------------------


def group_posture(deployed: Mapping[str, str]) -> tuple[bool, str]:
    """(on, note) for the deployed vars: group-cost moves run only with
    GROUP_COST_MOVES_ENABLED and OWNED_MEETINGS_ENABLED both exactly "true"
    (group-moves/config.ts). The note says what is off, for the skip."""
    off = []
    for name in (GROUP_FLAG, OWNED_FLAG):
        value = deployed.get(name)
        if value != "true":
            off.append(f"{name} is {value!r}" if value is not None else f"{name} is unset")
    if not off:
        return True, ""
    return False, f"group-cost moves are off on the deployment ({'; '.join(off)}; both must be \"true\")"


def read_group_posture(st: "RunState", environ: Mapping[str, str], wrangler_env: str) -> None:
    """Read the deployed flags off the Workers settings API (engine-smoke's
    reader) into `st`. No token: the steps skip, saying why. A failed read is
    recorded, and every group step fails on it: a posture that couldn't be
    read is never taken as off. SMOKE_TARGET=local: the launcher's
    /__local/vars (fetch_deployed_vars's local branch), with no token
    (bin/local-smoke.py blanks it)."""
    local = _smoke_lib.is_local_target(environ)
    token = environ.get("CLOUDFLARE_API_TOKEN")
    if not token and not local:
        st.group_on, st.group_error = False, None
        st.group_note = (f"the deployed {GROUP_FLAG} can't be read without CLOUDFLARE_API_TOKEN "
                         f"(Workers settings API)")
        return
    account = environ.get("CLOUDFLARE_ACCOUNT_ID") or _smoke_lib.DEFAULT_ACCOUNT_ID
    try:
        if local:
            deployed = _smoke_lib.fetch_deployed_vars("", "", "", environ=environ)
        else:
            deployed = _smoke_lib.fetch_deployed_vars(account, _smoke_lib.script_name_for(wrangler_env), token)
    except RuntimeError as e:
        st.group_on, st.group_note = None, ""
        st.group_error = f"could not read {GROUP_FLAG} off the deployment: {e}"
        return
    st.group_on, st.group_note = group_posture(deployed)
    st.group_error = None


def _is_int(v) -> bool:
    return type(v) is int


def _is_instant(v) -> bool:
    if not isinstance(v, str) or not v:
        return False
    try:
        to_utc(v)
    except ValueError:
        return False
    return True


def same_instant(a: str, b: str) -> bool:
    return to_utc(a) == to_utc(b)


def _is_code(v) -> bool:
    """A value a counts-and-reasons line may carry in a field this harness
    doesn't know: a number, a boolean, null or a short code (never an
    address, a title or a structure)."""
    if v is None or isinstance(v, (bool, int, float)):
        return True
    return (isinstance(v, str) and len(v) <= UNKNOWN_FIELD_MAX_CHARS
            and "@" not in v and not any(c.isspace() for c in v))


def _with_nulls(line: dict) -> dict:
    """`line` with each absent nullable field (GROUP_MOVE_NULLABLE) as None."""
    return {**{k: None for k in GROUP_MOVE_NULLABLE}, **line}


def group_move_line_problem(line: dict) -> str | None:
    """Why one `group_move` log line misses its contract (place.ts
    logGroupMove: counts and reasons only), or None. Fields this harness
    doesn't know pass while their values are codes (G8 may add some);
    `outcome` and `reason` are checked only on the line a step asserts on
    (group_line_problem), so a new reason elsewhere fails nothing."""
    line = _with_nulls(line)
    missing = [k for k in GROUP_MOVE_FIELDS if k not in line]
    if missing:
        return f"group_move line is missing field(s) {missing}: {line}"
    leaks = sorted(k for k in set(line) - set(GROUP_MOVE_FIELDS) - {"msg"} if not _is_code(line[k]))
    if leaks:
        return (f"group_move line field(s) {leaks} carry more than a count or a code "
                f"(counts and reasons only): {line}")
    if line["kind"] not in ("fit", "displaced"):
        return f"group_move kind {line['kind']!r} is not fit|displaced"
    if line["subject_kind"] not in ("found", "ordinary"):
        return f"group_move subject_kind {line['subject_kind']!r} is not found|ordinary"
    if line["trigger"] not in GROUP_TRIGGERS:
        return f"group_move trigger {line['trigger']!r} is not one of {GROUP_TRIGGERS}"
    for k in ("attendees", "optical", "waves", "wall_ms"):
        if not _is_int(line[k]):
            return f"group_move {k} {line[k]!r} is not an int"
    for k in ("certified", "reused"):
        if type(line[k]) is not bool:
            return f"group_move {k} {line[k]!r} is not a bool"
    if not _is_code(line["outcome"]) or not _is_code(line["reason"]):
        return f"group_move outcome/reason {line['outcome']!r}/{line['reason']!r} are not codes"
    return None


def pick_group_moves(lines: list[dict], *, kind: str, subject_kind: str, trigger: str | None = None,
                     reused: bool | None = None) -> list[dict]:
    return [l for l in lines
            if l.get("kind") == kind and l.get("subject_kind") == subject_kind
            and (trigger is None or l.get("trigger") == trigger)
            and (reused is None or l.get("reused") is reused)]


def group_line_problem(lines: list[dict], step: str, *, outcome: str,
                       reasons: tuple[str, ...] | None = None) -> str | None:
    """None when one of `lines` (already picked for the resolve) has `outcome`
    (and a reason in `reasons`); every line must be well-formed."""
    if not lines:
        return (f"{step}: no group_move line for this resolve in the tail (is {GROUP_FLAG} live on "
                f"the deployment the tail watches, and did A's solve see the meeting?)")
    for line in lines:
        problem = group_move_line_problem(line)
        if problem:
            return f"{step}: malformed group_move line: {problem}"
    lines = [_with_nulls(line) for line in lines]
    for line in lines:
        if line["outcome"] != outcome:
            continue
        # A move carries no reason; hold and fallback carry one of the step's.
        if (line["reason"] is None) if reasons is None else (line["reason"] in reasons):
            return None
    seen = [(l["outcome"], l["reason"]) for l in lines]
    want = outcome if reasons is None else f"{outcome} ({'|'.join(str(r) for r in reasons)})"
    return f"{step}: expected a group_move {want}, the tail shows (outcome, reason) {seen}"


def first_resolve_problem(step_lines: list[dict], api_lines: list[dict], step: str, *, kind: str,
                          subject_kind: str, outcome: str, reasons: tuple[str, ...] | None = None) -> str | None:
    """The first API resolve after a calendar change: the webhook replan the
    change started (settle_a) may already have decided and remembered, and
    then the API resolve reuses that memo (orchestrate.ts logReuse:
    reused:true, a hold with a null reason). So: some fresh decision with
    `outcome` (and reason) in the step's window, any trigger; and the API
    resolve's own line carrying it, fresh or reused."""
    fresh = pick_group_moves(step_lines, kind=kind, subject_kind=subject_kind, reused=False)
    problem = group_line_problem(fresh, step, outcome=outcome, reasons=reasons)
    if problem:
        return problem
    mine = pick_group_moves(api_lines, kind=kind, subject_kind=subject_kind, trigger="api")
    api_reasons = reasons if reasons is None or outcome != "hold" else (*reasons, REUSED_HOLD_REASON)
    return group_line_problem(mine, f"{step} (the API resolve)", outcome=outcome, reasons=api_reasons)


def memo_problem(memo, *, kind: str, from_iso: str, to_iso: str | None = None,
                 hold: bool = False) -> str | None:
    """Why a meeting row's `group_placement` memo (group-moves/memo.ts) is not
    the decision the step expects, or None. `recheck` (commit's snapshot) is
    tolerated, never required: G10 strips it from API responses."""
    if not isinstance(memo, dict):
        return f"no group_placement memo on the meeting's row (got {memo!r})"
    if not _is_instant(memo.get("at")):
        return f"memo at {memo.get('at')!r} is not an instant"
    if memo.get("kind") != kind:
        return f"memo kind {memo.get('kind')!r}, expected {kind!r}"
    if not _is_instant(memo.get("from")) or not same_instant(memo["from"], from_iso):
        return f"memo from {memo.get('from')!r}, expected the meeting's live start {from_iso}"
    to = memo.get("to")
    if not _is_instant(to):
        return f"memo to {to!r} is not an instant"
    if hold and not same_instant(to, memo["from"]):
        return f"memo to {to} != from {memo['from']}: a hold records to == from"
    if not hold and same_instant(to, memo["from"]):
        return f"memo to == from ({to}): the step expected a move"
    if to_iso is not None and not same_instant(to, to_iso):
        return f"memo to {to}, but the plan put the meeting at {to_iso}"
    if not isinstance(memo.get("fingerprint"), str) or not memo["fingerprint"]:
        return f"memo fingerprint {memo.get('fingerprint')!r} is not a non-empty string"
    if type(memo.get("certified")) is not bool:
        return f"memo certified {memo.get('certified')!r} is not a bool"
    for k in ("attendees", "optical"):
        if not _is_int(memo.get(k)):
            return f"memo {k} {memo.get(k)!r} is not an int"
    if "committed_at" in memo and not _is_instant(memo["committed_at"]):
        return f"memo committed_at {memo['committed_at']!r} is not an instant"
    if "warned_fingerprint" in memo and not isinstance(memo["warned_fingerprint"], str):
        return f"memo warned_fingerprint {memo['warned_fingerprint']!r} is not a string"
    return None


def clash_warning(title: str) -> str:
    """The resolve's warning for a meeting nothing in the week works for (G-D18)."""
    return f"{title}: {CLASH_CODE}"


def has_clash_warning(warnings, title: str) -> bool:
    return clash_warning(title) in (warnings or [])


def _mail_text(subject: str, bodies: list[tuple[str, str]]) -> str:
    return html.unescape(" ".join([subject or "", *[b for _m, b in bodies or []]]))


def is_clash_notice(subject: str, bodies: list[tuple[str, str]]) -> bool:
    """A mail that speaks of an unresolved clash (G13's notice; the replan
    email carries the same words when its plan has other changes too)."""
    return CLASH_WORDS in _mail_text(subject, bodies).lower()


def is_clash_notice_for(subject: str, bodies: list[tuple[str, str]], title: str) -> bool:
    return is_clash_notice(subject, bodies) and title in _mail_text(subject, bodies)


def count_clash_notices(messages: list[tuple[str, list[tuple[str, str]]]], title: str) -> int:
    """How many of (subject, bodies) messages are the clash notice for `title`."""
    return sum(1 for subject, bodies in messages if is_clash_notice_for(subject, bodies, title))


def week_window(monday: date, tz: str) -> tuple[str, str]:
    """The local Mon 00:00 .. next Mon 00:00 week in `tz`, as UTC ISO: the
    window `post_resolve` asks for."""
    zone = ZoneInfo(tz)
    start = datetime.combine(monday, datetime.min.time(), tzinfo=zone)
    end = datetime.combine(monday + timedelta(days=7), datetime.min.time(), tzinfo=zone)
    return iso_z(start), iso_z(end)


def local_slot(monday: date, day_offset: int, hour: int, minute: int, minutes: int, tz: str) -> tuple[str, str]:
    """A wall-clock slot on the day `day_offset` days after `monday`, in `tz`."""
    start = datetime.combine(monday + timedelta(days=day_offset), datetime.min.time(),
                             tzinfo=ZoneInfo(tz)).replace(hour=hour, minute=minute)
    return iso_z(start), iso_z(start + timedelta(minutes=minutes))


def blocker_spans(week_start: str, week_end: str, keep_start: str, keep_end: str) -> list[tuple[str, str]]:
    """Hard busy over the whole week except [keep_start, keep_end): at most
    two spans, empty ones left out."""
    spans = [(week_start, keep_start), (keep_end, week_end)]
    return [(iso_z(to_utc(s)), iso_z(to_utc(e))) for s, e in spans if to_utc(s) < to_utc(e)]


def moved_start(schedule: list[dict], task_id: str, current_start: str) -> str | None:
    """Where the plan puts a meeting task, when that is not its live start. A
    frozen meeting has no chunk at all (it is a busy block): None."""
    chunk = first_chunk(schedule, task_id)
    if chunk is None or same_instant(chunk["start"], current_start):
        return None
    return chunk["start"]


def extra_task_id(label: str, epoch: int) -> str:
    """A group step's seeded task id: under TASK_PREFIX (so cleanup finds it),
    never a run sentinel (so a resume never takes it for S1's seed)."""
    return f"{TASK_PREFIX}-x-{label.lower()}-{epoch}"


def must_fit_task_body(title: str, external_id: str, monday: date, day: str, start: str, end: str,
                       minutes: int, priority: int, tz: str) -> dict:
    """A task that fits only at one wall-clock window of the week (a hard
    preferred window exactly its length): placing anything over that window
    drops it."""
    return {
        "title": title, "context": "admin", "priority": priority,
        "earliest_start": f"{monday.isoformat()}T00:00", "deadline": None,
        "preferred_windows": [{"days": [day], "start": start, "end": end, "hard": True, "tz": tz}],
        "dependencies": [], "pinned_at": None, "duration_minutes": minutes,
        "source": {"kind": "mcp", "external_id": external_id}, "status": "pending",
    }


def attendees_problem(row: dict, want: list[str], organiser: str) -> str | None:
    """Why a meeting row's `meeting_attendees` (G18) is not the people the
    remedy rebooks: every address in `want`, never the organiser."""
    got = row.get("meeting_attendees")
    if not isinstance(got, list):
        return f"the meeting's task row has no meeting_attendees list (got {got!r}; is G18 deployed with GROUP_COST_MOVES_ENABLED on?)"
    have = {str(a).lower() for a in got}
    missing = [w for w in want if w.lower() not in have]
    if missing:
        return f"meeting_attendees {got} lacks {missing}"
    if organiser.lower() in have:
        return f"meeting_attendees {got} lists the organiser {organiser} (self is never stored)"
    return None


def group_audit_sql(actor: str, since_iso: str) -> str:
    """Group-move audit rows A's resolves wrote since `since_iso`, by action:
    `group_move` (subject = organiser) and `group_move_attendee_read` (actor =
    organiser). audit_log.created_at is toISOString, so text compares."""
    a = _smoke_lib.sql_str(actor)
    return (f"SELECT action, COUNT(*) AS n FROM audit_log "
            f"WHERE action IN ('{GROUP_MOVE_EVENT}', '{GROUP_READ_ACTION}') "
            f"AND (subject = {a} OR actor = {a}) AND created_at >= {_smoke_lib.sql_str(since_iso)} "
            f"GROUP BY action")


def audit_counts(rows: list[dict]) -> dict[str, int]:
    out = {GROUP_MOVE_EVENT: 0, GROUP_READ_ACTION: 0}
    for r in rows:
        if r.get("action") in out:
            out[r["action"]] = int(r.get("n") or 0)
    return out


def sweep_ranges(st: "RunState") -> list[tuple[str, str]]:
    """Every (UTC) range the run seeded into: S1's week, then a day either
    side of each extra week a group step used."""
    out: list[tuple[str, str]] = []
    if st.sweep_from and st.sweep_to:
        out.append((st.sweep_from, st.sweep_to))
    for m in st.extra_mondays:
        out.append((f"{(m - timedelta(days=1)).isoformat()}T00:00:00Z",
                    f"{(m + timedelta(days=8)).isoformat()}T00:00:00Z"))
    return out


def plan_anchors(st: "RunState", tz: str) -> list[str]:
    """One instant inside each run week (Tuesday noon in A's tz for the
    extra weeks): pending plans covering one are the run's to delete."""
    out: list[str] = []
    first = st.slot[0] if st.slot else (st.chunk or {}).get("start")
    if first:
        out.append(first)
    for m in st.extra_mondays:
        out.append(local_slot(m, 1, 12, 0, 0, tz)[0])
    return out


# =============================================================================
# Tail capture (--fanout). Output goes to a temp file that is deleted on stop.
# =============================================================================


def tail_never_settles(_text: str) -> bool:
    """await_tail's predicate for a check that wants NO line: it waits the
    whole window out, then the step asserts the absence."""
    return False


def await_tail(read, settled, *, flush_s: float | None = None, wait_s: float | None = None,
               poll_s: float | None = None, sleep=None, clock=None) -> str:
    """Re-read a tail until `settled(text)` holds or the wait runs out, and
    return the last read. Live `wrangler tail` delivers an invocation's lines
    seconds after it ran (a Durable Object's replan most of all), so one read
    after a fixed flush can miss them; the local sink is synchronous unless
    the launcher's --tail-delay-ms holds it back. The step then evaluates the
    text as before, so its failure message is unchanged."""
    flush_s = TAIL_FLUSH_S if flush_s is None else flush_s
    wait_s = TAIL_WAIT_S if wait_s is None else wait_s
    poll_s = TAIL_POLL_S if poll_s is None else poll_s
    sleep = sleep or _time.sleep
    clock = clock or _time.monotonic
    deadline = clock() + max(wait_s, flush_s)
    sleep(flush_s)
    while True:
        text = read()
        left = deadline - clock()
        if settled(text) or left <= 0:
            return text
        sleep(min(poll_s, left))


def drain_tail(tail, settled) -> str:
    """S1/S7's own capture: wait for the step's lines (await_tail), then stop
    it (always) and return what it holds."""
    try:
        await_tail(tail.read, settled)
    finally:
        text = tail.stop()
    return text


class TailCapture:
    def __init__(self, wrangler_env: str):
        self._env = wrangler_env
        fd, name = tempfile.mkstemp(prefix="meeting-find-smoke-tail-", suffix=".log")
        os.close(fd)
        self.path = Path(name)
        self._fh = None
        self._proc: subprocess.Popen | None = None
        self.text = ""

    def start(self, probe, timeout_s: float = 45.0) -> None:
        self._fh = open(self.path, "w")
        self._proc = subprocess.Popen(
            ["npx", "wrangler", "tail", "--env", self._env, "--format", "json"],
            cwd=str(REPO_ROOT / "worker"), stdin=subprocess.DEVNULL,
            stdout=self._fh, stderr=subprocess.STDOUT, text=True,
        )
        deadline = _time.monotonic() + timeout_s
        while True:
            if self._proc.poll() is not None:
                raise RuntimeError("wrangler tail exited early (needs CLOUDFLARE_API_TOKEN; or pass --no-tail)")
            if "{" in self.path.read_text(errors="replace"):
                return
            if _time.monotonic() >= deadline:
                raise RuntimeError(f"wrangler tail did not attach within {timeout_s:.0f}s (pass --no-tail to skip)")
            try:
                probe()
            except Exception:
                pass
            _time.sleep(1.0)

    def read(self) -> str:
        """What the tail has written so far; the capture keeps running."""
        if self._fh is not None:
            self._fh.flush()
        try:
            return self.path.read_text(errors="replace")
        except FileNotFoundError:
            return self.text

    def stop(self) -> str:
        if self._proc is not None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=10.0)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self._proc.wait(timeout=10.0)
            self._proc = None
        if self._fh is not None:
            self._fh.close()
            self._fh = None
        try:
            self.text = self.path.read_text(errors="replace")
        finally:
            self.path.unlink(missing_ok=True)
        return self.text


def open_tail(wrangler_env: str):
    """`wrangler tail` live; the launcher's JSONL sink under SMOKE_TARGET=local
    (same records; deleted on stop like TailCapture's file)."""
    if _smoke_lib.is_local_target():
        return _smoke_lib.LocalLogTail(keep=False)
    return TailCapture(wrangler_env)


# =============================================================================
# Live run
# =============================================================================


@dataclass
class RunState:
    monday: date | None = None
    sweep_from: str | None = None
    sweep_to: str | None = None
    sentinel: str | None = None
    task_id: str | None = None
    chunk: dict | None = None
    find_body: dict | None = None
    event_id: str | None = None
    slot: tuple[str, str] | None = None
    a_plan_hashes: set[str] = field(default_factory=set)
    b_plan_hashes: set[str] = field(default_factory=set)
    awaiting: bool = False
    grants: str = ""                   # shares with A this run made: "b", "c" (revoked at cleanup)
    find_s: float | None = None        # S1's find, client-side seconds
    shared_event_id: str | None = None # S1's seeded A-B meeting (A organises, B accepted)
    started_at: str = field(default_factory=lambda: iso_z(datetime.now(timezone.utc) - timedelta(seconds=5)))
    # G14 (S9-S14)
    group_on: bool | None = None       # deployed posture: None = unread (see group_error)
    group_note: str = ""               # why the group steps skip
    group_error: str | None = None     # the posture read failed: every group step fails on it
    tz: str | None = None              # A's effective tz
    extra_mondays: list[date] = field(default_factory=list)  # blank weeks S11, S12, S14 used
    a_events: list[str] = field(default_factory=list)        # A events a group step created
    found_blocker: str | None = None   # A's hard busy over the found meeting's slot (S9/S10)
    found_row_id: str | None = None
    f_to: str | None = None            # S10: where the group moved the found meeting
    s11: dict | None = None            # S11's meeting: week, B's task and chunk, event, row, from, to


class Run:
    def __init__(self, fe: FindEnv, args: argparse.Namespace):
        self.fe = fe
        self.args = args
        self.provider = args.provider
        self.sa = SchedulerClient(fe.a)
        self.sb = SchedulerClient(fe.b)
        self.ca = _smoke_lib.make_calendar_client(self.sa, self.provider)
        self.cb = _smoke_lib.make_calendar_client(self.sb, self.provider)
        # C has no Optical account: its calendar client, when present, runs on
        # C's own direct Google token (sharing only).
        self.cc = _smoke_lib.DirectGoogleCalendarClient(fe.c_google) if fe.c_google else None
        self.st = RunState()
        self.group_tail: TailCapture | None = None
        self._d1 = None
        self._d1_tried = False

    @property
    def a_email(self) -> str:
        return self.fe.a.expected_email

    @property
    def b_email(self) -> str:
        return self.fe.b.expected_email

    # --- helpers --------------------------------------------------------

    def find(self, attendees: list[str], window: tuple[str, str] | None = None) -> tuple[int, dict, str]:
        if window is None:
            chunk = self.st.chunk
            assert chunk is not None
            window = (chunk["start"], chunk["end"])
        r = self.sa.request("POST", "/v1/meeting-find", json={
            "attendees": attendees, "durationMinutes": MEETING_MINUTES,
            "window": {"start": iso_z(to_utc(window[0])), "end": iso_z(to_utc(window[1]))},
            "maxOptions": 3,
        })
        body = safe_json_body(r)
        if r.status_code == 403 and body.get("error") == "feature_disabled":
            raise AssertionError('find answered 403 feature_disabled: MEETING_FIND_ENABLED is not "true" on this deployment')
        assert_no_titles(r.text or "", [self.st.sentinel or ""])
        return r.status_code, body, r.text or ""

    def blank_monday(self) -> date:
        candidate = _smoke_lib.next_monday(date.today() + timedelta(days=6))
        horizon = date.today() + timedelta(days=400)
        while candidate <= horizon:
            lo, hi = f"{candidate.isoformat()}T00:00:00Z", f"{(candidate + timedelta(days=7)).isoformat()}T00:00:00Z"
            if not self.ca.list_events(lo, hi) and not self.cb.list_events(lo, hi):
                return candidate
            candidate += timedelta(days=7)
        raise AssertionError("no week blank on both A's and B's calendars within a year; clean them")

    def wait_for_chunk_event(self, start: str) -> None:
        deadline = _time.monotonic() + COMMIT_WAIT_S
        lo = iso_z(to_utc(start) - timedelta(minutes=1))
        hi = iso_z(to_utc(start) + timedelta(minutes=TASK_MINUTES + 1))
        while _time.monotonic() < deadline:
            for ev in self.cb.list_events(lo, hi):
                if self.st.sentinel and self.st.sentinel in (ev.get("summary") or ""):
                    return
            _time.sleep(3.0)
        raise AssertionError(f"B's committed chunk never appeared on B's calendar at {start} within {COMMIT_WAIT_S:.0f}s")

    def latest_b_plan_body(self, covers: str) -> tuple[str, dict] | None:
        r = self.sb.request("GET", "/v1/plans/latest", params={"covers": covers})
        r.raise_for_status()
        plan = r.json().get("plan")
        if not plan:
            return None
        h = plan["plan_hash"]
        self.st.b_plan_hashes.add(h)
        r2 = self.sb.request("GET", f"/v1/plans/{h}")
        if r2.status_code != 200:
            return None
        return h, r2.json().get("body") or {}

    # --- steps ------------------------------------------------------------

    def s1(self) -> None:
        for s in (self.sa, self.sb):
            s.request("POST", "/v1/webhook/subscribe").raise_for_status()
        monday = self.blank_monday()
        self.st.monday = monday
        # A's and B's own local weeks (the sweep lists both calendars).
        spans = [_smoke_lib.local_week_span(monday, _smoke_lib.whoami_home_tz(s)) for s in (self.sa, self.sb)]
        self.st.sweep_from = min(lo for lo, _ in spans)
        self.st.sweep_to = max(hi for _, hi in spans)
        # C ([google].c / [microsoft].c) is other harnesses' signed-in C:
        # offboard it so the find sees a calendar-only attendee (a
        # deactivated account is not an Optical party), whatever the
        # provider. The smoke runner marks <provider>:c dead and offers its
        # sign-in once its queue drains. C's direct Google token
        # (C_GOOGLE_REFRESH) is a different client and survives.
        r = self.sa.request("POST", "/admin/offboard", json={"subject": self.fe.c_email})
        problem = c_offboard_problem(r.status_code, self.fe.c_email)
        assert problem is None, problem
        print(f"S1 note: offboarded C ({self.fe.c_email}) for the run: re-mint {self.provider}:c afterwards"
              if r.status_code == 200 else f"S1 note: C ({self.fe.c_email}) has no account on the target")
        # B, and C when the run holds C's token, share their free/busy with A
        # when it isn't readable yet (no manual setup; revoked at cleanup).
        owners = [("b", self.cb, self.b_email, "B")]
        if self.cc is not None:
            owners.append(("c", self.cc, self.fe.c_email, "C"))
        for letter, cal, email, label in owners:
            try:
                if ensure_shared(cal, self.ca, email, self.a_email, label,
                                 self.st.sweep_from, self.st.sweep_to, provider=self.provider):
                    self.st.grants += letter
            except AssertionError:
                self.st.grants += letter  # granted but never propagated: still revoke it
                raise
        self.st.sentinel = make_sentinel(int(_time.time()), self.st.grants)
        r = self.sb.request("POST", "/v1/tasks", json={
            "title": self.st.sentinel, "context": "deep", "priority": 75,
            "earliest_start": f"{monday.isoformat()}T00:00", "deadline": None,
            "preferred_windows": [], "dependencies": [], "pinned_at": None,
            "duration_minutes": TASK_MINUTES,
            "source": {"kind": "mcp", "external_id": self.st.sentinel}, "status": "pending",
        })
        assert r.status_code in (200, 201), f"seed task: {r.status_code} {r.text[:300]}"
        self.st.task_id = r.json()["id"]
        status, body = post_resolve(self.sb, monday)
        assert status == 200, f"B's resolve: {status} {repr(body)[:300]}"
        h = body.get("plan_hash")
        chunk = first_chunk(body.get("schedule") or [], self.st.task_id)
        assert h and chunk, "B's resolve didn't schedule the seeded task (is B's week crowded?)"
        self.st.b_plan_hashes.add(h)
        cs, cbody = post_commit(self.sb, h)
        assert cs == 200, (
            f"committing B's seed plan answered {cs} {repr(cbody)[:200]} (a 202 means B's client is "
            f"agent-confirm gated: run B with an ungated client id)"
        )
        self.st.chunk = chunk
        self.wait_for_chunk_event(chunk["start"])
        # B is busy there with its own chunk, so B is checked for readability
        # only; C must be readable AND free.
        fb_b = self.ca.query_freebusy([self.b_email], chunk["start"], chunk["end"])
        problem = freebusy_problem({k: {**v, "busy": []} for k, v in fb_b.items()}, self.b_email, "B")
        assert problem is None, problem
        fb_c = self.ca.query_freebusy([self.fe.c_email], chunk["start"], chunk["end"])
        problem = freebusy_problem(fb_c, self.fe.c_email, "C_EMAIL", self.provider)
        assert problem is None, problem
        self.seed_shared_meeting(chunk["start"])
        tail = None if self.args.no_tail else open_tail(self.args.wrangler_env)
        try:
            if tail is not None:
                tail.start(probe=lambda: self.sa.request("GET", "/"))
            t0 = _time.monotonic()
            status, fbody, _raw = self.find([self.b_email, self.fe.c_email])
            self.st.find_s = _time.monotonic() - t0
        except BaseException:
            if tail is not None:
                tail.stop()
            raise
        text = "" if tail is None else drain_tail(
            tail, lambda t: status != 200 or wave_problem(log_lines(t, FIND_EVENT)) is None)
        print(f"S1 note: {find_timing_note(self.st.find_s, None, None)}", file=sys.stderr)
        assert status == 200, f"find answered {status}: {repr(fbody)[:300]} ({FIND_TIMEOUT_NOTE})"
        self.st.find_body = fbody
        if tail is None:
            print(f"S1 note: tail check skipped (--no-tail): the D12 second wave (A's shared meeting priced "
                  f"before B) was exercised but NOT verified", file=sys.stderr)
            return
        problem = wave_problem(log_lines(text, FIND_EVENT))
        assert problem is None, problem

    def seed_shared_meeting(self, chunk_start: str) -> None:
        """A organises a meeting with B a day off B's chunk, and B accepts: A
        owns it as a movable meeting and B holds the same occurrence, so the
        find prices A first and B against A's landings (D12, wave 2)."""
        start = shared_meeting_start(chunk_start, self.a_tz())
        assert self.st.sentinel
        self.st.shared_event_id = self.meeting_with_b(
            shared_meeting_title(self.st.sentinel), start,
            "A wouldn't own it as movable, so the find would run one wave")

    def a_tz(self) -> str:
        if self.st.tz is None:
            r = self.sa.request("GET", "/v1/timezone")
            r.raise_for_status()
            self.st.tz = r.json()["tz"]
        return self.st.tz

    def meeting_with_b(self, title: str, start: str, why: str) -> str:
        """A organises a MEETING_MINUTES meeting with B at `start` and B
        accepts; returns once the accept reached A's copy (the one the worker
        reads)."""
        end = iso_z(to_utc(start) + timedelta(minutes=MEETING_MINUTES))
        event_id = self.ca.create_event(title, start, end, attendee_emails=[self.b_email], send_updates=False)
        _smoke_lib.rsvp_as_attendee(self.ca, self.cb, event_id, self.b_email, "accepted")
        deadline = _time.monotonic() + 60.0
        while self.ca.attendee_responses(event_id).get(self.b_email.lower()) != "accepted":
            if _time.monotonic() >= deadline:
                raise AssertionError(f"B's accept of {title!r} never reached A's copy within 60s ({why})")
            _time.sleep(2.0)
        return event_id

    def s2(self) -> None:
        assert self.st.find_body is not None, "no S1 find to check"
        problems = find_shape_problems(self.st.find_body, self.b_email, self.fe.c_email)
        assert not problems, "; ".join(problems)

    def s7(self) -> None:
        if not self.args.fanout:
            raise Skip("--fanout not given")
        tail = None if self.args.no_tail else open_tail(self.args.wrangler_env)
        try:
            if tail is not None:
                tail.start(probe=lambda: self.sa.request("GET", "/"))
            t0 = _time.monotonic()
            status, again, _raw = self.find([self.b_email, self.fe.c_email])
            repeat_s = _time.monotonic() - t0
        except BaseException:
            if tail is not None:
                tail.stop()
            raise
        text = "" if tail is None else drain_tail(
            tail, lambda t: status != 200 or (fanout_problem(fanout_summaries(t), FANOUT_LEAVES) is None
                                              and wave_problem(log_lines(t, FIND_EVENT)) is None))
        assert status == 200, f"repeat find answered {status}: {repr(again)[:300]}"
        assert same_option_set(self.st.find_body or {}, again), (
            f"fan-out find options differ: {[iso_z(d) for d in option_starts(self.st.find_body or {})]} "
            f"vs {[iso_z(d) for d in option_starts(again)]}"
        )
        if tail is None:
            print(f"S7 note: {find_timing_note(self.st.find_s, repeat_s, None)}", file=sys.stderr)
            print(f"S7 note: tail check skipped (--no-tail): {FANOUT_EVENT} was NOT checked, so fan-out "
                  f"is unproven (a failed leaf degrades in-process with the same answer)", file=sys.stderr)
            return
        summaries = fanout_summaries(text)
        print(f"S7 note: {find_timing_note(self.st.find_s, repeat_s, summaries[0] if len(summaries) == 1 else None)}",
              file=sys.stderr)
        problem = fanout_problem(summaries, FANOUT_LEAVES)
        assert problem is None, problem
        problem = wave_problem(log_lines(text, FIND_EVENT))
        assert problem is None, f"fan-out find: {problem}"

    def s5(self) -> None:
        status, body, _raw = self.find([self.b_email, self.fe.unreadable_email])
        problem = unreadable_422_problem(status, body, self.fe.unreadable_email)
        assert problem is None, problem

    def s6(self) -> None:
        if self.provider != "microsoft":
            raise Skip("cross-provider attendee runs with --provider microsoft only")
        assert self.fe.cross_provider_email
        status, body, _raw = self.find([self.fe.cross_provider_email])
        problem = unreadable_422_problem(status, body, self.fe.cross_provider_email)
        assert problem is None, problem

    def s3(self) -> None:
        if self.args.skip_to is not None and self.st.find_body is None:
            self.rediscover()
        else:
            assert self.st.find_body is not None, "no S1 find to book"
            r = self.sa.request("POST", "/v1/meeting-find/book", json={
                "token": self.st.find_body["token"], "optionIndex": 0,
                "title": BOOK_TITLE,
            })
            body = safe_json_body(r)
            outcome = book_outcome(r.status_code, body)
            if outcome == "awaiting":
                self.st.awaiting = True
                hint = resume_hint(self.provider)
                print(hint, file=sys.stderr)
                raise Skip(hint)
            assert outcome == "booked", f"book answered {r.status_code}: {repr(body)[:300]}"
            top = self.st.find_body["options"][0]
            self.st.event_id = body["eventId"]
            self.st.slot = (top["start"], top["end"])
        assert self.st.slot and self.st.event_id
        lo = iso_z(to_utc(self.st.slot[0]) - timedelta(minutes=1))
        hi = iso_z(to_utc(self.st.slot[1]) + timedelta(minutes=1))
        ev = next((e for e in self.ca.list_events(lo, hi) if e.get("id") == self.st.event_id), None)
        assert ev is not None, f"booked event {self.st.event_id} isn't on A's calendar at {self.st.slot[0]}"
        assert to_utc((ev.get("start") or {}).get("dateTime", "")) == to_utc(self.st.slot[0]), (
            f"booked event starts {ev.get('start')!r}, expected {self.st.slot[0]}"
        )
        missing = missing_invitees(ev, [self.b_email, self.fe.c_email])
        assert not missing, f"booked event doesn't invite {missing}"
        assert find_stamp(ev), (
            f"booked event {self.st.event_id} carries no private optical_find property "
            f"(it would not be frozen as group_placed)"
        )

    def s4(self) -> None:
        if self.st.awaiting:
            raise Skip("waiting on S3's confirmation (re-run with --skip-to S3)")
        if self.st.slot is None:
            self.rediscover()
        assert self.st.slot and self.st.task_id
        start, end = self.st.slot
        deadline = _time.monotonic() + WEBHOOK_WAIT_S
        last = None
        while _time.monotonic() < deadline:
            got = self.latest_b_plan_body(start)
            if got is not None:
                last = got[0]
                if chunk_moved_off(got[1].get("schedule") or [], self.st.task_id, start, end):
                    return
            _time.sleep(5.0)
        raise AssertionError(
            f"B's webhook replan didn't propose moving the seeded chunk off {start} within "
            f"{WEBHOOK_WAIT_S:.0f}s (last B plan seen: {last})"
        )

    def s8(self) -> None:
        if self.st.awaiting:
            raise Skip("waiting on S3's confirmation (re-run with --skip-to S3)")
        if self.st.slot is None:
            self.rediscover()
        assert self.st.slot and self.st.event_id
        _smoke_lib.rsvp_as_attendee(self.ca, self.cb, self.st.event_id, self.b_email, "accepted")
        monday = self.st.monday or (to_utc(self.st.slot[0]).date() - timedelta(days=to_utc(self.st.slot[0]).weekday()))
        status, body = post_resolve(self.sa, monday)
        assert status == 200, f"A's resolve: {status} {repr(body)[:300]}"
        if body.get("plan_hash"):
            self.st.a_plan_hashes.add(body["plan_hash"])
        r = self.sa.request("GET", "/v1/tasks")
        r.raise_for_status()
        row = found_meeting_row(r.json().get("tasks") or [], self.st.event_id)
        assert row is not None, (
            f"A has no task row for the found meeting {self.st.event_id} (is OWNED_MEETINGS_ENABLED on?)"
        )
        reason = verdict_reason(row)
        assert reason == "group_placed", f"found meeting's movable_verdict.reason is {reason!r}, expected 'group_placed'"
        blocks = task_chunks(body.get("schedule") or [], row["id"])
        moved = [c for c in blocks if to_utc(c["start"]) != to_utc(self.st.slot[0])]
        assert not moved, f"A's replan proposes moving the found meeting: {moved}"

    # --- G14: group-cost moves (S9-S14) -----------------------------------

    def group_gate(self) -> None:
        """Every group step: fail on an unread posture, skip when the deploy
        has group-cost moves off, skip while S3 waits on its confirmation."""
        if self.st.group_error:
            raise AssertionError(self.st.group_error)
        if not self.st.group_on:
            raise Skip(self.st.group_note or f"{GROUP_FLAG} is off on the deployment")
        if self.st.awaiting:
            raise Skip("waiting on S3's confirmation (re-run with --skip-to S3)")

    def need_found(self) -> tuple[str, str]:
        assert self.st.event_id and self.st.slot and self.st.monday, "S3 booked no found meeting to displace"
        return self.st.slot

    def next_blank_monday(self) -> date:
        """A week after every week the run used, blank on A's and B's calendars
        (a day either side included)."""
        used = [m for m in (self.st.monday, *self.st.extra_mondays) if m is not None]
        candidate = (max(used) + timedelta(days=7)) if used else _smoke_lib.next_monday(date.today() + timedelta(days=6))
        horizon = date.today() + timedelta(days=400)
        while candidate <= horizon:
            lo = f"{(candidate - timedelta(days=1)).isoformat()}T00:00:00Z"
            hi = f"{(candidate + timedelta(days=8)).isoformat()}T00:00:00Z"
            if not self.ca.list_events(lo, hi) and not self.cb.list_events(lo, hi):
                self.st.extra_mondays.append(candidate)
                return candidate
            candidate += timedelta(days=7)
        raise AssertionError("no further week blank on both A's and B's calendars within a year; clean them")

    def a_event(self, summary: str, start: str, end: str) -> str:
        """Hard busy on A's calendar (no attendees), removed at cleanup."""
        event_id = self.ca.create_event(summary, start, end)
        self.st.a_events.append(event_id)
        return event_id

    def ensure_found_blocker(self) -> None:
        if self.st.found_blocker is None:
            start, end = self.need_found()
            self.st.found_blocker = self.a_event(f"{EVENT_PREFIX} S9 blocker", start, end)

    def resolve_a(self, monday: date) -> dict:
        status, body = post_resolve(self.sa, monday)
        assert status == 200, f"A's resolve of {monday}: {status} {repr(body)[:300]}"
        if body.get("plan_hash"):
            self.st.a_plan_hashes.add(body["plan_hash"])
        return body

    def a_rows(self) -> list[dict]:
        r = self.sa.request("GET", "/v1/tasks")
        r.raise_for_status()
        return r.json().get("tasks") or []

    def row_for(self, event_id: str, what: str) -> dict:
        row = found_meeting_row(self.a_rows(), event_id)
        assert row is not None, f"A has no task row for {what} ({event_id}): is OWNED_MEETINGS_ENABLED on?"
        return row

    def d1(self):
        if not self._d1_tried:
            self._d1_tried = True
            # The local stack's D1 is `wrangler d1 --local`: no token.
            if _smoke_lib.is_local_target() or os.environ.get("CLOUDFLARE_API_TOKEN"):
                self._d1 = _smoke_lib.d1_for_db_id(self.fe.db_id, REPO_ROOT)
        return self._d1

    def memo_of(self, row: dict):
        """The row's group_placement: off the task API, else (G10 not
        exposing it) straight from D1."""
        if "group_placement" in row:
            return row["group_placement"]
        d1 = self.d1()
        if d1 is None:
            return None
        rows = d1.query(f"SELECT json_extract(body, '$.group_placement') AS gp FROM tasks "
                        f"WHERE id = {_smoke_lib.sql_str(row['id'])}")
        gp = rows[0].get("gp") if rows else None
        return json.loads(gp) if isinstance(gp, str) else gp

    def audit(self, since_iso: str) -> dict[str, int] | None:
        d1 = self.d1()
        if d1 is None:
            return None
        return audit_counts(d1.query(group_audit_sql(self.a_email, since_iso)))

    def ensure_group_tail(self) -> TailCapture | None:
        """One tail for every group step (each reads its own window)."""
        if self.args.no_tail:
            return None
        if self.group_tail is None:
            tail = open_tail(self.args.wrangler_env)
            self.group_tail = tail
            tail.start(probe=lambda: self.sa.request("GET", "/"))
        return self.group_tail

    def tail_text(self, settled) -> str | None:
        """The group tail once `settled(text)` holds (await_tail), or None
        under --no-tail. Each step passes the check it is about to make."""
        if self.group_tail is None:
            return None
        return await_tail(self.group_tail.read, settled)

    def window_lines(self, text: str | None, msg: str, t0: int, t1: int) -> list[dict] | None:
        if text is None:
            return None
        return log_lines(text, msg, t0 - TAIL_SLACK_MS, t1 + TAIL_SLACK_MS)

    def settle_a(self, since_iso: str, covers: str) -> None:
        """Wait for the webhook replan A's calendar change started, so an API
        resolve after it measures only itself. A change that leaves the plan
        as it was makes no plan: then this just waits its budget out."""
        deadline = _time.monotonic() + SETTLE_WAIT_S
        while _time.monotonic() < deadline:
            r = self.sa.request("GET", "/v1/plans")
            if r.status_code == 200:
                hashes = run_plan_hashes(r.json().get("plans") or [], since_iso, covers)
                if hashes:
                    self.st.a_plan_hashes.update(hashes)
                    return
            _time.sleep(5.0)
        print(f"note: no webhook replan of A's week covering {covers} within {SETTLE_WAIT_S:.0f}s; going on",
              file=sys.stderr)

    def seed_b_chunk(self, monday: date, label: str) -> tuple[str, dict]:
        """B's committed GROUP_TASK_MINUTES chunk in `monday`'s week."""
        assert self.st.sentinel
        r = self.sb.request("POST", "/v1/tasks", json={
            "title": f"{self.st.sentinel} {label}", "context": "deep", "priority": 75,
            "earliest_start": f"{monday.isoformat()}T00:00", "deadline": None,
            "preferred_windows": [], "dependencies": [], "pinned_at": None,
            "duration_minutes": GROUP_TASK_MINUTES,
            "source": {"kind": "mcp", "external_id": extra_task_id(label, int(_time.time()))},
            "status": "pending",
        })
        assert r.status_code in (200, 201), f"{label}: seed B's task: {r.status_code} {r.text[:300]}"
        task_id = r.json()["id"]
        status, body = post_resolve(self.sb, monday)
        assert status == 200, f"{label}: B's resolve: {status} {repr(body)[:300]}"
        chunk = first_chunk(body.get("schedule") or [], task_id)
        assert body.get("plan_hash") and chunk, f"{label}: B's resolve didn't schedule the seeded task"
        self.st.b_plan_hashes.add(body["plan_hash"])
        cs, cbody = post_commit(self.sb, body["plan_hash"])
        assert cs == 200, f"{label}: committing B's plan answered {cs} {repr(cbody)[:200]}"
        self.wait_for_chunk_event(chunk["start"])
        return task_id, chunk

    def wait_event_at(self, event_id: str, start: str, label: str) -> dict:
        """A's event `event_id`, once it starts at `start` (commit writes the
        calendar after it answers)."""
        lo = iso_z(to_utc(start) - timedelta(minutes=1))
        hi = iso_z(to_utc(start) + timedelta(minutes=MEETING_MINUTES + 1))
        deadline = _time.monotonic() + COMMIT_WAIT_S
        while True:
            ev = next((e for e in self.ca.list_events(lo, hi) if e.get("id") == event_id), None)
            if ev is not None and same_instant((ev.get("start") or {}).get("dateTime", lo), start):
                return ev
            if _time.monotonic() >= deadline:
                raise AssertionError(f"{label}: event {event_id} isn't on A's calendar at {start} within "
                                     f"{COMMIT_WAIT_S:.0f}s (a commit_group_move_stale skip leaves it where it was)")
            _time.sleep(3.0)

    def fallback_hint(self, text: str | None, t0: int, t1: int, subject_kind: str) -> str:
        if text is None:
            return " (no tail: run without --no-tail to see the group_move outcome)"
        seen = [(l.get("kind"), l.get("outcome"), l.get("reason"))
                for l in self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or []
                if l.get("subject_kind") == subject_kind]
        fallbacks = len(self.window_lines(text, RESOLVE_FALLBACK_EVENT, t0, t1) or [])
        return f" (tail: group_move (kind, outcome, reason) {seen}; {RESOLVE_FALLBACK_EVENT} x{fallbacks})"

    def book(self, find_body: dict, title: str, label: str) -> tuple[str, tuple[str, str]]:
        r = self.sa.request("POST", "/v1/meeting-find/book", json={
            "token": find_body["token"], "optionIndex": 0, "title": title})
        body = safe_json_body(r)
        outcome = book_outcome(r.status_code, body)
        if outcome == "awaiting":
            raise Skip(f"{label}: book answered 202 awaiting_confirmation: A's client is agent-confirm gated, "
                       f"and the step needs an ungated one (leave the emailed confirmation unused)")
        assert outcome == "booked", f"{label}: book answered {r.status_code}: {repr(body)[:300]}"
        self.st.a_events.append(body["eventId"])
        top = find_body["options"][0]
        return body["eventId"], (top["start"], top["end"])

    def sent_messages(self, since_epoch: int) -> list[tuple[str, list[tuple[str, str]]]]:
        """A's sent mail since `since_epoch`, as (subject, decoded bodies):
        Optical's mail to the user goes from and to their own mailbox."""
        try:
            if self.provider == "microsoft":
                client = _smoke_lib.GraphMailClient(self.sa)
                try:
                    return [(m.get("subject") or "",
                             [("text/html", (m.get("body") or {}).get("content") or "")])
                            for m in client.list_sent_since(since_epoch)]
                finally:
                    client.close()
            gmail = _smoke_lib.GmailClient(self.sa)
            try:
                out = []
                for stub in gmail.list_messages(f"in:sent after:{since_epoch}"):
                    full = gmail.get_message(stub["id"])
                    headers = (full.get("payload") or {}).get("headers") or []
                    subject = next((h.get("value") or "" for h in headers
                                    if (h.get("name") or "").lower() == "subject"), "")
                    out.append((subject, _smoke_lib.decode_message_bodies(full)))
                return out
            finally:
                gmail.close()
        except _smoke_lib.MailScopeError as e:
            scope = ("Mail.Read (MICROSOFT_MAIL_READ_SCOPE_ENABLED)" if self.provider == "microsoft"
                     else "gmail.readonly (GOOGLE_GMAIL_READ_SCOPE_ENABLED)")
            raise AssertionError(f"S14 reads A's sent mail for the clash notice: A's token lacks {scope}; "
                                 f"enable it on the target and re-mint A ({e})") from None

    def s9(self) -> None:
        """Found meeting, displaced by A's hard busy, with an Optical attendee A
        can't read: it stays frozen (G-D7, "Failure and degrade")."""
        self.group_gate()
        if self.provider == "microsoft":
            raise Skip("Google only: the harness doesn't toggle Exchange sharing, so B can't be made unreadable")
        if "b" not in self.st.grants:
            raise Skip("B's free/busy share with A pre-existed this run, and S9 toggles only a share the run "
                       "made (remove the hand-made share to run it)")
        start, end = self.need_found()
        self.ensure_group_tail()
        provider = self.provider
        self.cb.set_visibility(self.a_email, "none", "B")
        try:
            lapsed = _smoke_lib.poll_sharing(
                lambda: not _readable(self.ca.query_freebusy([self.b_email], start, end), self.b_email),
                timeout=_smoke_lib.sharing_propagation_timeout(provider),
                interval=_smoke_lib.sharing_poll_interval(provider), what="B's free/busy share with A to lapse")
            assert lapsed, (f"S9: A can still read B's free/busy after the revoke "
                            f"({_smoke_lib.sharing_propagation_hint(provider, 'B', visible=False)})")
            # The blocker after the revoke: no resolve may decide with B readable.
            since = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
            self.ensure_found_blocker()
            self.settle_a(since, start)
            t0 = int(_time.time() * 1000)
            body = self.resolve_a(self.st.monday)
            t1 = int(_time.time() * 1000)
            row = self.row_for(self.st.event_id, "the found meeting")
            to = moved_start(body.get("schedule") or [], row["id"], start)

            def line_problem(text: str) -> str | None:
                return group_line_problem(
                    pick_group_moves(self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or [],
                                     kind="displaced", subject_kind="found", trigger="api"),
                    "S9", outcome="fallback", reasons=UNREADABLE_REASONS)
            text = self.tail_text(lambda t: line_problem(t) is None)
            assert to is None, (f"S9: A's plan moves the found meeting to {to} although A can't read B's "
                                f"free/busy: it must stay frozen{self.fallback_hint(text, t0, t1, 'found')}")
            if text is None:
                print("S9 note: tail check skipped (--no-tail): the fallback reason was NOT verified", file=sys.stderr)
                return
            problem = line_problem(text)
            assert problem is None, problem
        finally:
            ensure_shared(self.cb, self.ca, self.b_email, self.a_email, "B",
                          self.st.sweep_from or start, self.st.sweep_to or end, provider=provider)

    def s10(self) -> None:
        """Found meeting, displaced: moved to the group's cheapest slot; the
        next resolve reuses the decision with no attendee read (G-D16)."""
        self.group_gate()
        start, end = self.need_found()
        self.ensure_group_tail()
        # The step's window: on Microsoft (no S9) the blocker's webhook replan
        # decides first, and the API resolve below reuses its memo.
        since_iso = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
        step_t0 = int(_time.time() * 1000)
        if self.st.found_blocker is None:  # S9 skipped
            self.ensure_found_blocker()
            self.settle_a(since_iso, start)
        t0 = int(_time.time() * 1000)
        body = self.resolve_a(self.st.monday)
        t1 = int(_time.time() * 1000)
        row = self.row_for(self.st.event_id, "the found meeting")
        self.st.found_row_id = row["id"]
        to = moved_start(body.get("schedule") or [], row["id"], start)

        def line_problem(text: str) -> str | None:
            return first_resolve_problem(self.window_lines(text, GROUP_MOVE_EVENT, step_t0, t1) or [],
                                         self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or [], "S10",
                                         kind="displaced", subject_kind="found", outcome="move")
        text = self.tail_text(lambda t: line_problem(t) is None)
        assert to is not None, (f"S10: A's plan leaves the displaced found meeting at {start} under A's "
                                f"blocker{self.fallback_hint(text, t0, t1, 'found')}")
        to_end = iso_z(to_utc(to) + timedelta(minutes=MEETING_MINUTES))
        assert not overlaps(to, to_end, start, end), f"S10: moved to {to}, still under A's blocker {start}..{end}"
        problem = memo_problem(self.memo_of(row), kind="displaced", from_iso=start, to_iso=to)
        assert problem is None, f"S10: {problem}"
        if text is not None:
            problem = line_problem(text)
            assert problem is None, problem
        first = self.audit(since_iso)
        if first is not None:
            assert first[GROUP_MOVE_EVENT] >= 1, (
                f"S10: no group_move audit row for A since {since_iso}: the placement wrote none, or the audit "
                f"query misses A's rows (subject/actor {self.a_email})")
        self.st.f_to = to
        # The second resolve: the memo is fresh and its fingerprint holds.
        _time.sleep(3.0)
        since2 = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
        t2 = int(_time.time() * 1000)
        body2 = self.resolve_a(self.st.monday)
        t3 = int(_time.time() * 1000)
        to2 = moved_start(body2.get("schedule") or [], row["id"], start)
        assert to2 is not None and same_instant(to2, to), (
            f"S10: the second resolve puts the found meeting at {to2}, not the remembered {to}")

        def reuses(text: str) -> list[dict]:
            return pick_group_moves(self.window_lines(text, GROUP_MOVE_EVENT, t2, t3) or [],
                                    kind="displaced", subject_kind="found", trigger="api")

        def reused_only(text: str) -> bool:
            mine = reuses(text)
            return bool(mine) and all(l.get("reused") is True for l in mine)
        text2 = self.tail_text(reused_only)
        if text2 is not None:
            mine = reuses(text2)
            assert reused_only(text2), (
                f"S10: the second resolve should reuse the memo (one reused:true group_move line), "
                f"the tail shows {mine}")
        second = self.audit(since2)
        if second is None:
            print("S10 note: no CLOUDFLARE_API_TOKEN for D1: 'no attendee reads on reuse' was NOT verified",
                  file=sys.stderr)
        else:
            assert second == {GROUP_MOVE_EVENT: 0, GROUP_READ_ACTION: 0}, (
                f"S10: the reusing resolve wrote audit rows {second}: a reuse reads no attendee")

    def s11(self) -> None:
        """Ordinary meeting, displaced, with the only slot A has free on B's
        chunk: free/busy shows B busy there, so today's mask excludes it; B's
        week can move the chunk, so the group takes it (G-D10a)."""
        self.group_gate()
        self.ensure_group_tail()
        tz = self.a_tz()
        monday = self.next_blank_monday()
        b_task, chunk = self.seed_b_chunk(monday, "S11")
        start = iso_z(to_utc(shared_meeting_start(chunk["start"], tz)))
        event_id = self.meeting_with_b(f"{self.st.sentinel} S11 meeting", start, "S11 needs B as an Optical attendee")
        self.st.a_events.append(event_id)
        week_start, week_end = week_window(monday, tz)
        since = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
        step_t0 = int(_time.time() * 1000)
        for s, e in blocker_spans(week_start, week_end, chunk["start"], chunk["end"]):
            self.a_event(f"{EVENT_PREFIX} S11 fill", s, e)
        self.settle_a(since, start)
        t0 = int(_time.time() * 1000)
        body = self.resolve_a(monday)
        t1 = int(_time.time() * 1000)
        row = self.row_for(event_id, "S11's meeting")
        to = moved_start(body.get("schedule") or [], row["id"], start)

        def line_problem(text: str) -> str | None:
            return first_resolve_problem(self.window_lines(text, GROUP_MOVE_EVENT, step_t0, t1) or [],
                                         self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or [], "S11",
                                         kind="displaced", subject_kind="ordinary", outcome="move")
        text = self.tail_text(lambda t: line_problem(t) is None)
        assert to is not None, (f"S11: A's plan leaves the displaced meeting at {start}; the group should "
                                f"have moved it onto B's chunk {chunk['start']}{self.fallback_hint(text, t0, t1, 'ordinary')}")
        to_end = iso_z(to_utc(to) + timedelta(minutes=MEETING_MINUTES))
        assert overlaps(to, to_end, chunk["start"], chunk["end"]), (
            f"S11: moved to {to}, not onto B's chunk {chunk['start']}..{chunk['end']} (the only time A has "
            f"free that week; is it inside A's business hours?)")
        problem = memo_problem(self.memo_of(row), kind="displaced", from_iso=start, to_iso=to)
        assert problem is None, f"S11: {problem}"
        if text is not None:
            problem = line_problem(text)
            assert problem is None, problem
        self.st.s11 = {"monday": monday, "b_task": b_task, "chunk": chunk, "event_id": event_id,
                       "row_id": row["id"], "from": start, "to": to}

    def s12(self) -> None:
        """A fit move the group refuses. A's must-fit task sits on the
        meeting's slot Z, so A's own solve proposes the meeting at Y, the only
        other time A has free; B's must-fit task (uncommitted, so free/busy
        shows B free) sits on Y. Moving drops B's task (priority 100),
        staying drops A's (10): staying wins and the meeting is held."""
        self.group_gate()
        self.ensure_group_tail()
        tz = self.a_tz()
        monday = self.next_blank_monday()
        z = local_slot(monday, 1, 10, 0, MEETING_MINUTES, tz)
        y = local_slot(monday, 1, 10, 30, MEETING_MINUTES, tz)
        event_id = self.meeting_with_b(f"{self.st.sentinel} S12 meeting", z[0], "S12 needs B as an Optical attendee")
        self.st.a_events.append(event_id)
        epoch = int(_time.time())
        for sched, label, (s_hm, e_hm), prio in ((self.sa, "S12 A", ("10:00", "10:30"), 10),
                                                  (self.sb, "S12 B", ("10:30", "11:00"), 100)):
            body = must_fit_task_body(f"{self.st.sentinel} {label}", extra_task_id(label.replace(" ", ""), epoch),
                                      monday, "tue", s_hm, e_hm, MEETING_MINUTES, prio, tz)
            r = sched.request("POST", "/v1/tasks", json=body)
            assert r.status_code in (200, 201), f"S12: seed {label}'s task: {r.status_code} {r.text[:300]}"
        week_start, week_end = week_window(monday, tz)
        since = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
        step_t0 = int(_time.time() * 1000)
        for s, e in blocker_spans(week_start, week_end, z[0], y[1]):
            self.a_event(f"{EVENT_PREFIX} S12 fill", s, e)
        self.settle_a(since, z[0])
        t0 = int(_time.time() * 1000)
        body = self.resolve_a(monday)
        t1 = int(_time.time() * 1000)
        row = self.row_for(event_id, "S12's meeting")
        to = moved_start(body.get("schedule") or [], row["id"], z[0])

        def line_problem(text: str) -> str | None:
            return first_resolve_problem(self.window_lines(text, GROUP_MOVE_EVENT, step_t0, t1) or [],
                                         self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or [], "S12",
                                         kind="fit", subject_kind="ordinary", outcome="hold",
                                         reasons=("stay_wins",))
        text = self.tail_text(lambda t: line_problem(t) is None)
        assert to is None, (f"S12: A's plan moves the meeting to {to}; the group should have held it (B would "
                            f"drop its must-fit task){self.fallback_hint(text, t0, t1, 'ordinary')}")
        problem = memo_problem(self.memo_of(row), kind="fit", from_iso=z[0], hold=True)
        assert problem is None, (f"S12: {problem} (no memo means A's own solve never proposed the move: did it "
                                 f"drop A's must-fit task instead?)")
        if text is not None:
            problem = line_problem(text)
            assert problem is None, problem

    def commit_move(self, label: str, monday: date, row_id: str, current: str) -> str:
        """Resolve afresh and commit the plan that moves `row_id`; the start
        it was committed to."""
        for attempt in range(3):
            body = self.resolve_a(monday)
            to = moved_start(body.get("schedule") or [], row_id, current)
            assert to is not None, f"S13: A's fresh plan no longer moves {label} off {current}"
            status, cbody = post_commit(self.sa, body["plan_hash"])
            if status == 202:
                raise Skip("S13: commit answered 202 awaiting_confirmation: A's client is agent-confirm gated, "
                           "and S13 needs an ungated one")
            if status == 409 and attempt < 2:
                _time.sleep(5.0)
                continue
            assert status == 200, f"S13: committing {label}'s plan answered {status} {repr(cbody)[:300]}"
            return to
        raise AssertionError(f"S13: {label}'s plan kept answering 409")

    def s13(self) -> None:
        """Commit the group moves: the events land with their attendees (and
        the found meeting's optical_find stamp); B replans its chunk off S11's
        meeting; a further resolve moves neither again."""
        self.group_gate()
        moves = []
        if self.st.f_to and self.st.found_row_id:
            moves.append(("S10's found meeting", self.st.monday, self.st.event_id, self.st.found_row_id,
                          self.st.slot[0], [self.b_email, self.fe.c_email], True))
        if self.st.s11:
            s = self.st.s11
            moves.append(("S11's meeting", s["monday"], s["event_id"], s["row_id"], s["from"], [self.b_email], False))
        if not moves:
            raise Skip("no group move from S10 or S11 to commit")
        self.ensure_group_tail()
        t0 = int(_time.time() * 1000)
        landed = {}
        for label, monday, event_id, row_id, current, _people, _found in moves:
            landed[event_id] = self.commit_move(label, monday, row_id, current)
        for label, _monday, event_id, _row, _cur, people, found in moves:
            ev = self.wait_event_at(event_id, landed[event_id], f"S13 {label}")
            missing = missing_invitees(ev, people)
            assert not missing, f"S13: {label} lost attendee(s) {missing} in the move"
            if found:
                assert find_stamp(ev), f"S13: {label} lost its optical_find stamp in the move"
        t1 = int(_time.time() * 1000)
        # Wants NO stale line: waits the whole window out before judging.
        text = self.tail_text(tail_never_settles)
        if text is not None:
            stale = named_log_entries(text, STALE_EVENT, t0 - TAIL_SLACK_MS, t1 + TAIL_SLACK_MS)
            assert not stale, f"S13: commit skipped a group move: {[x.get('reason') for x in stale]}"
        if self.st.s11:
            s = self.st.s11
            to = landed[s["event_id"]]
            to_end = iso_z(to_utc(to) + timedelta(minutes=MEETING_MINUTES))
            deadline = _time.monotonic() + WEBHOOK_WAIT_S
            last = None
            while True:
                got = self.latest_b_plan_body(to)
                if got is not None:
                    last = got[0]
                    if chunk_moved_off(got[1].get("schedule") or [], s["b_task"], to, to_end):
                        break
                assert _time.monotonic() < deadline, (
                    f"S13: B's webhook replan didn't propose moving its chunk off S11's meeting at {to} within "
                    f"{WEBHOOK_WAIT_S:.0f}s (last B plan seen: {last})")
                _time.sleep(5.0)
        for label, monday, event_id, row_id, _cur, _people, _found in moves:
            body = self.resolve_a(monday)
            again = first_chunk(body.get("schedule") or [], row_id)
            assert again is None or same_instant(again["start"], landed[event_id]), (
                f"S13: a further resolve moves {label} again, to {again['start'] if again else None}")

    def s14(self) -> None:
        """Unresolved clash: a displaced found meeting with no common slot in
        its week stays, the resolve warns, the organiser gets one notice (a
        second resolve sends none). Then the remedy an assistant runs: the
        attendees off the row (G18), a find and book next week, cancelMeeting
        on the original (G17)."""
        self.group_gate()
        self.ensure_group_tail()
        tz = self.a_tz()
        monday = self.next_blank_monday()
        people = [self.b_email, self.fe.c_email]
        status, fbody, _raw = self.find(people, local_slot(monday, 1, 10, 0, 120, tz))
        assert status == 200, f"S14: find answered {status}: {repr(fbody)[:300]}"
        title = f"{CLASH_TITLE} {self.st.sentinel}"
        event_id, slot = self.book(fbody, title, "S14")
        week_start, week_end = week_window(monday, tz)
        mail_from = int(_time.time()) - 5
        since = iso_z(datetime.now(timezone.utc) - timedelta(seconds=1))
        self.a_event(f"{EVENT_PREFIX} S14 fill", week_start, week_end)
        self.settle_a(since, slot[0])
        t0 = int(_time.time() * 1000)
        body = self.resolve_a(monday)
        t1 = int(_time.time() * 1000)

        def line_problem(text: str) -> str | None:
            return group_line_problem(
                pick_group_moves(self.window_lines(text, GROUP_MOVE_EVENT, t0, t1) or [],
                                 kind="displaced", subject_kind="found", trigger="api"),
                "S14", outcome="fallback", reasons=("no_common_slot",))
        text = self.tail_text(lambda t: line_problem(t) is None)
        assert has_clash_warning(body.get("warnings"), title), (
            f"S14: the resolve's warnings {body.get('warnings')} lack {clash_warning(title)!r}"
            f"{self.fallback_hint(text, t0, t1, 'found')}")
        row = self.row_for(event_id, "S14's found meeting")
        assert moved_start(body.get("schedule") or [], row["id"], slot[0]) is None, (
            "S14: the found meeting moved although nothing in its week is free")
        if text is not None:
            problem = line_problem(text)
            assert problem is None, problem
        # The notice: the webhook replans the fill started send it, once.
        deadline = _time.monotonic() + EMAIL_WAIT_S
        while count_clash_notices(self.sent_messages(mail_from), title) == 0:
            assert _time.monotonic() < deadline, (
                f"S14: no unresolved-clash notice naming {title!r} in A's sent mail within {EMAIL_WAIT_S:.0f}s "
                f"(the webhook replan sends it, even with nothing else to accept)")
            _time.sleep(10.0)
        _time.sleep(EMAIL_QUIET_S)
        n = count_clash_notices(self.sent_messages(mail_from), title)
        assert n == 1, f"S14: {n} unresolved-clash notices for one clash, expected exactly 1"
        # A second resolve of the same clash, through the webhook path (the
        # one that mails): a change elsewhere in the week leaves the clash's
        # fingerprint as it was.
        t2 = int(_time.time() * 1000)
        self.a_event(f"{EVENT_PREFIX} S14 nudge", *local_slot(monday, 3, 15, 0, 15, tz))
        _time.sleep(SECOND_RESOLVE_WAIT_S)
        t3 = int(_time.time() * 1000)
        n = count_clash_notices(self.sent_messages(mail_from), title)
        assert n == 1, f"S14: a second resolve of the same clash sent another notice ({n} in all)"

        def nudged(text: str) -> list[dict]:
            return pick_group_moves(self.window_lines(text, GROUP_MOVE_EVENT, t2, t3) or [],
                                    kind="displaced", subject_kind="found", trigger="webhook")
        text = self.tail_text(lambda t: bool(nudged(t)))
        if text is None:
            print("S14 note: --no-tail: that the nudge's webhook resolve ran was NOT verified", file=sys.stderr)
        else:
            assert nudged(text), (
                "S14: no webhook group_move line after the nudge: the second resolve never ran, so "
                "'a second resolve sends none' is unproven")
        # The remedy, as an assistant would run it.
        row = self.row_for(event_id, "S14's found meeting")
        problem = attendees_problem(row, people, self.a_email)
        assert problem is None, f"S14: {problem}"
        attendees = list(row["meeting_attendees"])
        later = self.next_blank_monday()
        status, f2, _raw = self.find(attendees, local_slot(later, 1, 10, 0, 120, tz))
        assert status == 200, f"S14: the rebook's find answered {status}: {repr(f2)[:300]}"
        new_id, new_slot = self.book(f2, title, "S14 rebook")
        r = self.sa.request("POST", f"/v1/meetings/{row['id']}/cancel")
        cbody = safe_json_body(r)
        if r.status_code == 202:
            raise Skip("S14: cancelMeeting answered 202 awaiting_confirmation: A's client is agent-confirm gated "
                       "(leave the emailed confirmation unused; cleanup deletes both events)")
        assert r.status_code == 200 and cbody.get("status") == "cancelled", (
            f"S14: cancelMeeting answered {r.status_code}: {repr(cbody)[:300]}")
        lo = iso_z(to_utc(slot[0]) - timedelta(minutes=1))
        hi = iso_z(to_utc(slot[1]) + timedelta(minutes=1))
        left = [e for e in self.ca.list_events(lo, hi)
                if e.get("id") == event_id and (e.get("status") or "") != "cancelled"]
        assert not left, f"S14: the cancelled meeting {event_id} is still on A's calendar"
        ev = self.wait_event_at(new_id, new_slot[0], "S14 rebook")
        missing = missing_invitees(ev, attendees)
        assert not missing, f"S14: the rebooked meeting doesn't invite {missing}"

    # --- resume -----------------------------------------------------------

    def rediscover(self) -> None:
        """--skip-to: find this run's seeded B task and booked A event again."""
        r = self.sb.request("GET", "/v1/tasks")
        r.raise_for_status()
        seeded = [t for t in r.json().get("tasks") or []
                  if is_run_sentinel(str((t.get("source") or {}).get("external_id") or ""))]
        assert seeded, f"nothing to resume: B has no {TASK_PREFIX}- task (run without --skip-to)"
        task = max(seeded, key=lambda t: t["source"]["external_id"])
        self.st.task_id = task["id"]
        self.st.sentinel = task["source"]["external_id"]
        self.st.grants = sentinel_grants(self.st.sentinel)
        self.st.started_at = sentinel_started_at(self.st.sentinel) or self.st.started_at
        lo = iso_z(datetime.now(timezone.utc) - timedelta(days=1))
        hi = iso_z(datetime.now(timezone.utc) + timedelta(days=400))
        found = [e for e in self.ca.list_events(lo, hi) if is_s3_booking(e)]
        assert found, f"nothing to resume: no {EVENT_PREFIX} event on A's calendar (was the emailed link confirmed?)"
        ev = found[-1]
        self.st.event_id = ev["id"]
        self.st.slot = (ev["start"]["dateTime"], ev["end"]["dateTime"])
        day = to_utc(self.st.slot[0]).date()
        self.st.monday = day - timedelta(days=day.weekday())
        self.st.sweep_from = iso_z(to_utc(self.st.slot[0]) - timedelta(days=7))
        self.st.sweep_to = iso_z(to_utc(self.st.slot[0]) + timedelta(days=7))

    # --- cleanup ----------------------------------------------------------

    def cleanup(self) -> list[str]:
        left: list[str] = []

        def attempt(what: str, fn) -> None:
            try:
                fn()
            except Exception as e:  # best effort: report, keep going
                left.append(f"{what} ({type(e).__name__}: {e})")

        if self.st.event_id:
            attempt(f"A's booked event {self.st.event_id}",
                    lambda: self.ca.delete_event(self.st.event_id, send_updates=False))
        if self.st.shared_event_id:
            attempt(f"A's seeded shared meeting {self.st.shared_event_id}",
                    lambda: self.ca.delete_event(self.st.shared_event_id, send_updates=False))
        for event_id in self.st.a_events:
            attempt(f"A's group-step event {event_id}",
                    lambda event_id=event_id: self.ca.delete_event(event_id, send_updates=False))
        for lo, hi in sweep_ranges(self.st):
            def sweep_a(lo=lo, hi=hi):
                for ev in self.ca.list_events(lo, hi):
                    summary = ev.get("summary") or ""
                    if summary.startswith(EVENT_PREFIX) or f"{TASK_PREFIX}-" in summary:
                        self.ca.delete_event(ev["id"], send_updates=False)

            def sweep_b(lo=lo, hi=hi):
                for ev in self.cb.list_events(lo, hi):
                    if TASK_PREFIX in (ev.get("summary") or ""):
                        self.cb.delete_event(ev["id"], send_updates=False)
            attempt(f"[mf-smoke] and {TASK_PREFIX} events on A's calendar ({lo}..{hi})", sweep_a)
            attempt(f"{TASK_PREFIX} chunk events on B's calendar ({lo}..{hi})", sweep_b)

        def tasks_b():
            r = self.sb.request("GET", "/v1/tasks")
            r.raise_for_status()
            for t in r.json().get("tasks") or []:
                if str((t.get("source") or {}).get("external_id") or "").startswith(f"{TASK_PREFIX}-"):
                    self.sb.request("DELETE", f"/v1/tasks/{t['id']}")
        attempt(f"B's {TASK_PREFIX} tasks", tasks_b)

        if self.st.event_id:
            def task_a():
                r = self.sa.request("GET", "/v1/tasks")
                r.raise_for_status()
                row = found_meeting_row(r.json().get("tasks") or [], self.st.event_id)
                if row:
                    self.sa.request("DELETE", f"/v1/tasks/{row['id']}")
            attempt("A's found-meeting task row", task_a)
        def rows_a():
            r = self.sa.request("GET", "/v1/tasks")
            r.raise_for_status()
            for t in run_rows_of_a(r.json().get("tasks") or []):
                self.sa.request("DELETE", f"/v1/tasks/{t['id']}")
        attempt("A's run task rows (imported meetings, S12's task)", rows_a)
        # Plans the run caused but never saw (the webhook replans): pending,
        # made since the run started, covering one of the run's weeks.
        for covers in plan_anchors(self.st, self.st.tz or "UTC"):
            for label, sched, seen in (("A", self.sa, self.st.a_plan_hashes),
                                       ("B", self.sb, self.st.b_plan_hashes)):
                def collect(sched=sched, seen=seen, covers=covers):
                    r = sched.request("GET", "/v1/plans")
                    r.raise_for_status()
                    seen.update(run_plan_hashes(r.json().get("plans") or [],
                                                self.st.started_at, covers))
                attempt(f"{label}'s pending plans list", collect)
        for h in sorted(self.st.b_plan_hashes):
            attempt(f"B's plan {h}", lambda h=h: self.sb.request("DELETE", f"/v1/plans/{h}"))
        for h in sorted(self.st.a_plan_hashes):
            attempt(f"A's plan {h}", lambda h=h: self.sa.request("DELETE", f"/v1/plans/{h}"))
        if "b" in self.st.grants:
            attempt(f"B's free/busy share with A ({self.a_email})",
                    lambda: self.cb.set_visibility(self.a_email, "none", "B"))
        if "c" in self.st.grants:
            if self.cc is None:
                left.append(f"C's free/busy share with A ({self.a_email}): no C_GOOGLE_REFRESH to revoke it with")
            else:
                attempt(f"C's free/busy share with A ({self.a_email})",
                        lambda: self.cc.set_visibility(self.a_email, "none", "C"))
        return left

    def close(self) -> None:
        if getattr(self, "group_tail", None) is not None:
            try:
                self.group_tail.stop()
            except Exception:
                pass
            self.group_tail = None
        for c in (self.ca, self.cb, self.cc, self.sa, self.sb):
            if c is None:
                continue
            try:
                c.close()
            except Exception:
                pass


def step_functions(run) -> dict:
    """Each step label's method on `run`."""
    return {label: getattr(run, label.lower()) for label in STEP_ORDER}


def run_live(args: argparse.Namespace) -> int:
    fe = FindEnv.from_environ(os.environ, args.provider)
    run = Run(fe, args)
    try:
        _smoke_lib.preflight_whoami(run.sa, fe.a.expected_email, args.provider, "A")
        _smoke_lib.preflight_whoami(run.sb, fe.b.expected_email, args.provider, "B")
    except BaseException:
        run.close()  # nothing seeded yet, so nothing to clean up
        raise
    # S9-S14 run only where group-cost moves are deployed on.
    read_group_posture(run.st, os.environ, args.wrangler_env)
    print(f"group-cost moves: {run.st.group_error or ('on' if run.st.group_on else run.st.group_note)}",
          file=sys.stderr)
    try:
        fns = step_functions(run)
        labels = steps_to_run(args.skip_to)
        results = run_steps([Step(l, STEP_DESC[l], fns[l]) for l in labels])
        for line in format_summary(results, labels, skip_aware=True):
            print(line)
        return exit_code(results)
    finally:
        if run.st.awaiting:
            print("cleanup deferred: the seeded task stays for the --skip-to S3 resume", file=sys.stderr)
        else:
            left = run.cleanup()
            if left:
                print("cleanup left behind:", file=sys.stderr)
                for item in left:
                    print(f"  - {item}", file=sys.stderr)
        run.close()


# =============================================================================
# CLI
# =============================================================================


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Internal meeting find smoke (smoke envs only; never prod or trial).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS),
                   default=os.environ.get("SMOKE_PROVIDER") or "google",
                   help="provider A and B are signed in under (default $SMOKE_PROVIDER or google); "
                        "microsoft adds the cross-provider 422 step S6")
    p.add_argument("--fanout", action="store_true",
                   help='dev only, MEETING_FIND_FANOUT="true" deployed: step S7 repeats the find and '
                        "checks the option set and the meeting_find_fanout log line")
    p.add_argument("--no-tail", action="store_true",
                   help="skip the wrangler tail checks of S1 and S7 (they need CLOUDFLARE_API_TOKEN): "
                        "the D12 waves and fan-out are then exercised but not verified")
    p.add_argument("--wrangler-env", default=None,
                   help="wrangler env for the tails and the deployed-flag read (default: the env that owns "
                        "D1_DATABASE_ID, as every D1 call resolves it; a disagreeing $SMOKE_WRANGLER_ENV is refused)")
    p.add_argument("--skip-to", choices=list(RESUME_POINTS), default=None,
                   help="resume after a 202 on book: S3 re-finds the run's event and seeded task")
    p.add_argument("--self-test", action="store_true", help="pure checks, no network")
    args = p.parse_args(argv)
    if args.wrangler_env is None and not args.self_test:
        # INF-02: the same env every D1 call uses, so the tail and the flag
        # read watch the deployment the steps hit.
        args.wrangler_env = _smoke_lib.smoke_wrangler_env(os.environ.get("D1_DATABASE_ID"))
    return args


def self_test() -> int:
    """Offline: the guards refuse prod, the predicates hold on samples."""
    for bad_url in (f"https://{_smoke_lib._PROD_HOST}", "https://app.example.org"):
        try:
            assert_dev_url(bad_url)
            raise AssertionError(f"assert_dev_url must refuse {bad_url}")
        except SystemExit:
            pass
    try:
        assert_dev_db(_smoke_lib.PROD_DB_ID)
        raise AssertionError("assert_dev_db must refuse the prod db")
    except SystemExit:
        pass
    sample = {"token": "t", "options": [{"start": "2026-11-17T00:00:00Z", "end": "2026-11-17T00:30:00Z",
              "attendees": [{"email": "b@x.example", "kind": "optical", "churn": 5, "moved": 1},
                            {"email": "c@x.example", "kind": "calendar_only"}]}]}
    assert find_shape_problems(sample, "b@x.example", "c@x.example") == []
    try:
        assert_no_titles('{"t":"regsmoke-mf-1"}', ["regsmoke-mf-1"])
        raise AssertionError("the no-titles scan must catch the sentinel")
    except AssertionError as e:
        if "title leak" not in str(e):
            raise
    assert unreadable_422_problem(422, {"error": "attendee_availability_unknown", "unreadable": ["u@x"]}, "u@x") is None
    assert same_option_set(sample, sample)
    assert steps_to_run("S3")[:3] == ["S3", "S4", "S8"]
    assert group_posture({GROUP_FLAG: "true", OWNED_FLAG: "true"}) == (True, "")
    assert group_move_line_problem({"msg": GROUP_MOVE_EVENT, "kind": "fit", "subject_kind": "ordinary",
                                    "outcome": "hold", "reason": "stay_wins", "attendees": 1, "optical": 1,
                                    "waves": 1, "certified": True, "reused": False, "wall_ms": 1,
                                    "trigger": "api"}) is None
    assert has_clash_warning(["M: unresolved_clash"], "M")
    print("self-test: OK", file=sys.stderr)
    return 0


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.self_test:
        return self_test()
    return run_live(args)


if __name__ == "__main__":
    sys.exit(main())
