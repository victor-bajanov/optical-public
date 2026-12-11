#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Local-only scenario LS6: everything that waits on the clock, run in
minutes on the local stack's virtual clock (plan
internal design notes, "Local-only scenarios", decision
L16; runbook "Local-only scenarios").

    uv run bin/local-smoke.py --provider both "time-driven.py --provider {provider}"

Live smoke can't run any of this: it would take days of real time. Here the
scenario moves the stack's clock (bin/_local_clock.py jump(): the fake, the
worker and this process together) and fires the crons through Miniflare's
trigger route (_smoke_lib.force_scheduled_cron). It refuses any target but
`local` at startup. Mail is read from the fake's outbox (GET
/__fake/outbox?source=mail), which holds every message any provider sent.

Starts from the `empty` fixture with the cast minted (fixtures and snapshots,
card N1, aren't built yet) and seeds everything else itself. One timeline,
from the stack's start (Tue 10:00 SCHEDULER_TZ), every jump forward:

  SETUP          the vars it needs, set on the running stack where the env
                 block lacks them (_smoke_lib.set_local_flags; dropped again
                 at teardown): WEEKLY_CRON_ENABLED=true, MEETING_POLL_ENABLED,
                 BOOKING_PAGE_ENABLED, and AGENT_CONFIRM_CLIENT_IDS naming
                 A_DLG's client; whoami A, B, C and A_DLG.
  LEASE-HELD     A's resolve, then a commit claim written into the plan's row
                 (another commit holding it): commit is 409 commit_in_progress,
                 and still is 110 s after the claim.
  LEASE-LAPSED   125 s after the claim the commit takes it over: 200, the row
                 committed and its claim cleared.
  DECLINE-STAMP  A's booking page; C claims a slot and declines the invite;
                 the webhook path stamps cancel_pending_at.
  DECLINE-GRACE  the */5 sweep forced inside the grace cancels nothing.
  DECLINE-SWEEP  the clock jumps past BOOKING_DECLINE_GRACE_MINUTES (no real
                 wait): the forced sweep cancels the row and deletes the event.
  CONFIRM-DEFER  A_DLG (an agent-confirm client) creates a poll: 202
                 awaiting_confirmation, the /confirm link mailed to A opens.
  POLL-CREATE    three polls, deadline in 30 h: AUTO (one of two invitees
                 responds), ESC (two respond with disjoint cells, a third
                 never does), GUEST (guest link on; both named invitees
                 respond with overlapping cells, and it stays open).
  NUDGE-AGE      3 h in, the hourly sweep sends no reminder: not even for
                 AGE (a fourth poll, deadline 26 h, one silent invitee),
                 whose deadline - 24 h lead window is open, since the 6 h
                 age floor holds it.
  NUDGE          6 h 10 m in (past the age floor and the main polls'
                 deadline - 24 h): one reminder to each non-responder of
                 AUTO, ESC and AGE and nobody else (none for LEAD, a fifth
                 poll with a 40 h deadline, whose lead window opens at 16 h), carrying the
                 invite's own link (an unchanged deadline re-mints the same
                 token), which still opens the grid.
  NUDGE-ONCE     the sweep again: no second reminder.
  CONFIRM-LIVE   23 h 50 m after the deferral the confirm page still opens.
  CONFIRM-EXPIRED 24 h 5 m after: GET and POST refused, the poll never made.
  GUEST-WAIT     10 min before the deadline the sweep books nothing: every
                 poll still open (GUEST waits although all named are in).
  DEADLINE       5 min after: AUTO booked in its responder's cells, ESC
                 needs_attention with the "Action needed" mail to A, GUEST
                 booked.
  MONDAY-TZ      A in America/Los_Angeles, B in Asia/Kolkata (PATCH
                 /v1/timezone), a task each in their upcoming week; the clock
                 jumps to the next Sun 15:00 UTC and the Monday cron is forced:
                 each gets a replan mail whose plan's window is their own
                 upcoming local week (upcomingLocalWeekWindow) in their own tz.
  ACCEPT-LIVE    71 h 50 m after the cron A's accept link still opens.
  ACCEPT-EXPIRED 72 h 5 m after: GET and POST refused, the plan uncommitted.

Teardown resets A's and B's timezone and drops the vars SETUP set; the stack itself is thrown away by
bin/local-smoke.py.

Requires (bin/local-smoke.py sets all of them): SMOKE_TARGET=local,
SCHEDULER_URL, SMOKE_LOCAL_UPSTREAM, SMOKE_LOCAL_STATE, D1_DATABASE_ID=local,
the clock (LOCAL_E2E_CLOCK_OFFSET_MS), and A_*, B_*, C_*, A_DLG_* (Microsoft:
MS_A_DLG_*) tokens.
"""
from __future__ import annotations

import argparse
import html
import importlib.util
import os
import re
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Mapping
from zoneinfo import ZoneInfo

import httpx

BIN = Path(__file__).resolve().parent.parent
REPO = BIN.parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    assert spec and spec.loader, f"could not load {path}"
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_smoke_lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
_local_clock = _load("_local_clock", BIN / "_local_clock.py")

Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
Step = _smoke_lib.Step
DevD1 = _smoke_lib.DevD1
sql_str = _smoke_lib.sql_str

LABELS = (
    "SETUP", "LEASE-HELD", "LEASE-LAPSED", "DECLINE-STAMP", "DECLINE-GRACE", "DECLINE-SWEEP",
    "CONFIRM-DEFER", "POLL-CREATE", "NUDGE-AGE", "NUDGE", "NUDGE-ONCE", "CONFIRM-LIVE",
    "CONFIRM-EXPIRED", "GUEST-WAIT", "DEADLINE", "MONDAY-TZ", "ACCEPT-LIVE", "ACCEPT-EXPIRED",
)

# worker/src/planning/proposed-plans.ts COMMIT_CLAIM_LEASE_MS.
COMMIT_LEASE_S = 120
LEASE_HELD_PROBE_S = 110
LEASE_LAPSED_PROBE_S = 125
# worker/src/planning/accept-ttl.ts ACCEPT_TTL_SECONDS; confirm/defer.ts PENDING_ACTION_TTL_SECONDS.
ACCEPT_TTL = timedelta(hours=72)
CONFIRM_TTL = timedelta(hours=24)
# Just inside / just past a TTL.
BEFORE_EXPIRY = timedelta(minutes=10)
AFTER_EXPIRY = timedelta(minutes=5)
# worker/src/cron/scheduled-entry.ts.
MONDAY_CRON = "0 15 * * SUN"
POLL_CRON = "0 * * * *"
DECLINE_CRON = "*/5 * * * *"
# The two user zones the Monday cron is checked in. At Sun 15:00 UTC both
# are still on Sunday (LA morning, Kolkata evening), so each must get its
# UPCOMING local week, and neither is SCHEDULER_TZ (Sydney, already on
# Monday). Their weeks start at different instants.
CRON_ZONES = ("America/Los_Angeles", "Asia/Kolkata")
POLL_DEADLINE = timedelta(hours=30)
# worker/src/cron/poll-sweep.ts: the final nudge needs now >= deadline -
# FINAL_NUDGE_LEAD_MS AND age >= MIN_NUDGE_AGE_MS. The main polls meet both
# at the same instant (deadline 30 h), so two one-invitee polls hold by one
# condition each: AGE's lead window opens at 2 h, before its floor (probed at
# 3 h, NUDGE-AGE); LEAD's floor passes at 6 h, before its window (16 h:
# probed at NUDGE, 6 h 10 m).
FINAL_NUDGE_LEAD = timedelta(hours=24)
MIN_NUDGE_AGE = timedelta(hours=6)
NUDGE_POLL_DEADLINES = {"AGE": timedelta(hours=26), "LEAD": timedelta(hours=40)}
NUDGE_AGE_PROBE = timedelta(hours=3)
NUDGE_PROBE = timedelta(hours=6, minutes=10)
MAIN_POLLS = ("AUTO", "ESC", "GUEST")
CONFIRM_CLIENT = "smoke-cli-delegation"
TITLE = "[ls6]"
WAIT_S = 60.0


# =============================================================================
# Pure pieces (bin/test_time_driven.py)
# =============================================================================


def target_refusal(environ: Mapping[str, str]) -> str | None:
    """Why this scenario won't run against `environ`'s target, or None on
    the local target. It has no live twin (plan decision L16)."""
    raw = environ.get("SMOKE_TARGET", "")
    if raw == _smoke_lib.SMOKE_TARGET_LOCAL:
        return None
    return (f"time-driven.py is a local-only scenario: it jumps the stack's clock, so it runs only "
            f"under SMOKE_TARGET=local (bin/local-smoke.py), never against {raw or 'a live target'!r}")


def missing_flags(vars_: Mapping[str, str], confirm_client: str) -> list[str]:
    """The NAME=VALUE settings the stack lacks (pass them as local-smoke --flag)."""
    out = [f"{name}=true" for name in ("WEEKLY_CRON_ENABLED", "MEETING_POLL_ENABLED", "BOOKING_PAGE_ENABLED")
           if vars_.get(name) != "true"]
    ids = [c.strip() for c in (vars_.get("AGENT_CONFIRM_CLIENT_IDS") or "").split(",")]
    if "*" not in ids and confirm_client not in ids:
        out.append(f"AGENT_CONFIRM_CLIENT_IDS={confirm_client}")
    return out


def flag_changes(vars_: Mapping[str, str], confirm_client: str) -> dict[str, str]:
    """missing_flags as the {NAME: value} SETUP sets on the running stack."""
    return dict(m.split("=", 1) for m in missing_flags(vars_, confirm_client))


def next_monday_cron(after: datetime) -> datetime:
    """The first Sun 15:00 UTC strictly after `after`."""
    t = after.astimezone(timezone.utc)
    days = (6 - t.weekday()) % 7
    fire = datetime(t.year, t.month, t.day, 15, 0, tzinfo=timezone.utc) + timedelta(days=days)
    return fire if fire > t else fire + timedelta(days=7)


def upcoming_week_window(now: datetime, tz: str) -> tuple[datetime, datetime]:
    """worker/src/planning/datetime.ts upcomingLocalWeekWindow: the local
    Mon 00:00 -> next Mon 00:00 (in `tz`, as UTC instants) of the week
    holding now + 3.5 days."""
    zone = ZoneInfo(tz)
    local = (now + timedelta(days=3.5)).astimezone(zone).date()
    monday = local - timedelta(days=local.weekday())
    start = datetime(monday.year, monday.month, monday.day, tzinfo=zone)
    end_day = monday + timedelta(days=7)
    end = datetime(end_day.year, end_day.month, end_day.day, tzinfo=zone)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def quarter(t: datetime) -> datetime:
    """`t` rounded up to the 15-minute grid task times must sit on."""
    u = t.astimezone(timezone.utc)
    floor = u.replace(minute=u.minute - u.minute % 15, second=0, microsecond=0)
    return floor if floor == u else floor + timedelta(minutes=15)


def iso_ms(t: datetime) -> str:
    """JS Date.prototype.toISOString: UTC, milliseconds, Z."""
    u = t.astimezone(timezone.utc)
    return u.strftime("%Y-%m-%dT%H:%M:%S.") + f"{u.microsecond // 1000:03d}Z"


def mail_to(payload: dict, address: str, since_ms: int, subject_has: str | None = None) -> list[dict]:
    """The fake outbox's sent messages to `address`, sent at or after
    `since_ms` (virtual epoch ms), whose subject contains `subject_has`
    (case-insensitive), oldest first."""
    want = address.lower()
    out = []
    for m in (payload.get("outboxes") or {}).get("mail") or []:
        if int(m.get("sentAtMs") or 0) < since_ms:
            continue
        if want not in {(a.get("address") or "").lower() for a in m.get("to") or []}:
            continue
        if subject_has is not None and subject_has.lower() not in (m.get("subject") or "").lower():
            continue
        out.append(m)
    return sorted(out, key=lambda m: int(m.get("sentAtMs") or 0))


_LINK_RES = {
    "accept": re.compile(r"https?://[^\s\"'<>]+/v1/plans/[A-Za-z0-9_-]+/accept\?t=[^\s\"'<>]+"),
    "confirm": re.compile(r"https?://[^\s\"'<>]+/confirm/[A-Za-z0-9_-]+\?t=[^\s\"'<>]+"),
    "poll": re.compile(r"https?://[^\s\"'<>]+/poll/[A-Za-z0-9_-]+\?t=[^\s\"'<>]+"),
}


def links(text: str, kind: str) -> list[str]:
    """Every `kind` link (accept, confirm, poll) in a mail body, HTML
    entities undone, in order, without repeats."""
    out: list[str] = []
    for m in _LINK_RES[kind].finditer(text or ""):
        url = html.unescape(m.group(0))
        if url not in out:
            out.append(url)
    return out


def plan_hash_of(accept_url: str) -> str:
    return urllib.parse.urlsplit(accept_url).path.split("/")[3]


def query_token(url: str) -> str:
    return urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["t"][0]


def _body_text(m: dict) -> str:
    return (m.get("text") or "") + "\n" + (m.get("html") or "")


# =============================================================================
# The scenario
# =============================================================================


@dataclass
class Who:
    email: str
    sched: SchedulerClient


@dataclass
class State:
    plan_hash: str = ""
    claim_at: datetime | None = None
    booking_id: str = ""
    event_id: str = ""
    grace_min: int = 1
    defer_at: datetime | None = None
    confirm_url: str = ""
    confirm_title: str = ""
    polls: dict = field(default_factory=dict)       # name -> poll id
    invite: dict = field(default_factory=dict)      # (name, email) -> link
    painted: dict = field(default_factory=dict)     # name -> cells
    created_at: datetime | None = None
    deadline: datetime | None = None
    cron_at: datetime | None = None
    accept_url: str = ""
    accept_hash: str = ""
    # What the run created, for cleanup.
    task_ids: list = field(default_factory=list)
    event_ids: set = field(default_factory=set)
    action_id: str = ""
    page_before: dict | None = None
    page_set: bool = False


def _env_letter(environ: Mapping[str, str], prefix: str) -> tuple[str, str, str, str]:
    return (environ[f"{prefix}_BEARER"], environ[f"{prefix}_REFRESH"], environ[f"{prefix}_EXPECTED_EMAIL"],
            environ.get(f"{prefix}_CLIENT_ID", "smoke-cli"))


class TimeDriven:
    def __init__(self, provider: str, environ: Mapping[str, str]):
        self.provider = provider
        self.url = environ["SCHEDULER_URL"].rstrip("/")
        self.upstream = _smoke_lib.local_upstream_origin(environ)
        self.http = httpx.Client(timeout=60.0)

        def who(prefix: str) -> Who:
            bearer, refresh, email, client = _env_letter(environ, prefix)
            return Who(email, SchedulerClient(Identity(self.url, bearer, refresh, email, client)))

        self.a, self.b, self.c = who("A"), who("B"), who("C")
        self.a_dlg = who("MS_A_DLG" if provider == "microsoft" and "MS_A_DLG_BEARER" in environ else "A_DLG")
        self.d1 = DevD1(repo_root=REPO)
        self.s = State()
        self.flags_set: list[str] = []
        cast = __import__("json").loads((REPO / "worker" / "local" / "cast.json").read_text())[provider]
        self.invitees = [cast["b"], cast["c"], *cast["invitees"]]

    # --- plumbing ---------------------------------------------------------

    def now(self) -> datetime:
        return datetime.now(timezone.utc)

    def jump_to(self, instant: datetime) -> None:
        if instant <= self.now():
            raise AssertionError(f"clock jump to {instant.isoformat()} is not forward of {self.now().isoformat()}")
        _local_clock.jump(self.url, instant=instant)

    def force(self, cron: str, event: str) -> dict | None:
        resp, log_path = _smoke_lib.force_scheduled_cron(REPO, cron)
        try:
            assert resp.status_code == 200, f"forced cron {cron!r}: {resp.status_code} {resp.text[:300]!r}"
            return _smoke_lib.parse_sweep_summary(log_path.read_text(errors="replace"), event)
        finally:
            log_path.unlink(missing_ok=True)

    def outbox(self) -> dict:
        r = self.http.get(f"{self.upstream}/__fake/outbox", params={"source": "mail"})
        assert r.status_code == 200, f"GET /__fake/outbox: {r.status_code} {r.text[:300]!r}"
        return r.json()

    def wait_mail(self, to: str, since_ms: int, subject_has: str, count: int = 1,
                  timeout: float = WAIT_S) -> list[dict]:
        deadline = time.monotonic() + timeout
        while True:
            got = mail_to(self.outbox(), to, since_ms, subject_has)
            if len(got) >= count or time.monotonic() >= deadline:
                break
            time.sleep(0.5)
        assert len(got) >= count, (f"expected {count} mail(s) to {to} with {subject_has!r} since {since_ms}, "
                                   f"got {len(got)}: {[m.get('subject') for m in got]}")
        return got

    def since_ms(self) -> int:
        return int(self.now().timestamp() * 1000)

    def api(self, who: Who, method: str, path: str, **kw) -> tuple[int, dict]:
        r = who.sched.request(method, path, **kw)
        return r.status_code, _smoke_lib.safe_json_body(r)

    def poll_status(self, name: str) -> dict:
        code, body = self.api(self.a, "GET", f"/v1/polls/{self.s.polls[name]}")
        assert code == 200, f"GET poll {name}: {code} {body}"
        return body

    def booking_row(self) -> dict | None:
        rows = self.d1.query(f"SELECT * FROM bookings WHERE id = {sql_str(self.s.booking_id)}")
        return rows[0] if rows else None

    def wait_booking(self, pred: Callable[[dict], bool], what: str, timeout: float = WAIT_S) -> dict:
        deadline = time.monotonic() + timeout
        row = None
        while time.monotonic() < deadline:
            row = self.booking_row()
            if row and pred(row):
                return row
            time.sleep(1.0)
        raise AssertionError(f"booking {self.s.booking_id}: timed out waiting for {what}; last row {row!r}")

    def tz_of(self, who: Who) -> str:
        code, body = self.api(who, "GET", "/v1/timezone")
        assert code == 200, f"GET /v1/timezone: {code} {body}"
        return body["tz"]

    def add_task(self, who: Who, title: str, earliest: datetime, minutes: int = 60) -> str:
        code, body = self.api(who, "POST", "/v1/tasks", json={
            "title": title, "context": "admin", "priority": 70, "duration_minutes": minutes,
            "earliest_start": iso_ms(quarter(earliest)), "deadline": None, "preferred_windows": [], "dependencies": [],
            "pinned_at": None, "source": {"kind": "mcp", "external_id": f"ls6-{title}"}, "status": "pending",
        })
        assert code in (200, 201), f"POST /v1/tasks {title!r}: {code} {body}"
        self.s.task_ids.append(body["id"])
        return body["id"]

    # --- steps ------------------------------------------------------------

    def setup(self) -> None:
        vars_ = _smoke_lib.fetch_local_vars(self.url)
        changes = flag_changes(vars_, CONFIRM_CLIENT)
        if changes:
            # The launcher restarts the worker with them (same state, seed
            # and clock); teardown drops them back to the env block's.
            self.flags_set = list(changes)
            vars_ = _smoke_lib.set_local_flags(changes)
        assert not missing_flags(vars_, CONFIRM_CLIENT), f"the stack still lacks {missing_flags(vars_, CONFIRM_CLIENT)}"
        self.s.grace_min = max(1, int(vars_.get("BOOKING_DECLINE_GRACE_MINUTES") or "10"))
        for label, who in (("A", self.a), ("B", self.b), ("C", self.c), ("A_DLG", self.a_dlg)):
            _smoke_lib.preflight_whoami(who.sched, who.email, self.provider, label)
        assert self.a_dlg.email == self.a.email, f"A_DLG is {self.a_dlg.email}, not A ({self.a.email})"

    def lease_held(self) -> None:
        tz = self.tz_of(self.a)
        now = self.now()
        local = now.astimezone(ZoneInfo(tz)).date()
        monday = local - timedelta(days=local.weekday())
        self.add_task(self.a, f"{TITLE} lease", now + timedelta(hours=2))
        code, body = _smoke_lib.post_resolve(self.a.sched, monday)
        assert code == 200 and body.get("plan_hash"), f"resolve: {code} {body}"
        self.s.plan_hash = body["plan_hash"]
        # Another commit's claim, taken now (the harness's clock is the
        # stack's; D1's own 'now' would be wall time).
        self.s.claim_at = self.now()
        # (The local D1 CLI reports no meta.changes: read the row back.)
        self.d1.execute(
            f"UPDATE proposed_plans SET commit_claim = 'ls6-other-commit', "
            f"commit_claimed_at = {sql_str(iso_ms(self.s.claim_at))} "
            f"WHERE plan_hash = {sql_str(self.s.plan_hash)} AND committed_at IS NULL")
        assert self._plan_row(self.s.plan_hash)["commit_claim"] == "ls6-other-commit", "the claim write didn't land"
        for probe in (0, LEASE_HELD_PROBE_S):
            if probe:
                self.jump_to(self.s.claim_at + timedelta(seconds=probe))
            code, body = _smoke_lib.post_commit(self.a.sched, self.s.plan_hash)
            assert code == 409 and body.get("error") == "commit_in_progress", (
                f"commit {probe}s into another commit's claim: expected 409 commit_in_progress, got {code} {body}")
        row = self._plan_row(self.s.plan_hash)
        assert row["committed_at"] is None and row["commit_claim"] == "ls6-other-commit", f"plan row {row}"

    def _plan_row(self, plan_hash: str) -> dict:
        rows = self.d1.query("SELECT plan_hash, committed_at, commit_claim, window_start, window_end, window_tz, "
                             f"subject FROM proposed_plans WHERE plan_hash = {sql_str(plan_hash)}")
        assert rows, f"no proposed_plans row {plan_hash}"
        return rows[0]

    def lease_lapsed(self) -> None:
        self.jump_to(self.s.claim_at + timedelta(seconds=LEASE_LAPSED_PROBE_S))
        code, body = _smoke_lib.post_commit(self.a.sched, self.s.plan_hash)
        assert code == 200 and not body.get("already_committed"), (
            f"commit {LEASE_LAPSED_PROBE_S}s after the claim: expected 200 (the lapsed claim taken over), "
            f"got {code} {body}")
        row = self._plan_row(self.s.plan_hash)
        assert row["committed_at"] and row["commit_claim"] is None, f"plan row after the commit: {row}"

    def decline_stamp(self) -> None:
        rows = self.d1.query("SELECT owner_subject, slug, body FROM config_booking_page "
                             f"WHERE owner_subject = {sql_str(self.a.email)}")
        self.s.page_before = rows[0] if rows else None
        self.s.page_set = True
        code, body = self.api(self.a, "PUT", "/v1/booking-page", json={
            "slug": "ls6-decline", "enabled": True, "durations_minutes": [30], "min_notice_minutes": 90,
            "horizon_days": 14, "bookable_over_movable_meetings": False,
            "location": {"modes": [{"kind": "phone"}]},
        })
        assert code == 200, f"PUT /v1/booking-page: {code} {body}"
        r = self.http.get(f"{self.url}/book/ls6-decline/slots", params={"duration": 30})
        slots = (r.json().get("slots") if r.status_code == 200 else None) or []
        assert slots, f"GET slots: {r.status_code} {r.text[:300]!r}"
        r = self.http.post(f"{self.url}/book/ls6-decline", json={
            "start": slots[0], "duration_minutes": 30, "name": "LS6 Booker", "email": self.c.email,
            "location_kind": "phone", "location_detail": "+61 4 1111 2222",
            "turnstile_token": "XXXX.DUMMY.TOKEN.XXXX",
        })
        assert r.status_code == 201, f"claim {slots[0]}: {r.status_code} {r.text[:300]!r}"
        self.s.booking_id = r.json()["booking_id"]
        row = self.wait_booking(lambda r: r.get("status") == "confirmed" and r.get("google_event_id"), "confirmed")
        self.s.event_id = row["google_event_id"]
        self.s.event_ids.add(self.s.event_id)
        owner_cal = _smoke_lib.make_calendar_client(self.a.sched, self.provider)
        attendee_cal = _smoke_lib.make_calendar_client(self.c.sched, self.provider)
        _smoke_lib.rsvp_as_attendee(owner_cal, attendee_cal, self.s.event_id, self.c.email, "declined")
        self.wait_booking(lambda r: r.get("cancel_pending_at") is not None, "cancel_pending_at stamped",
                          timeout=180.0)

    def decline_grace(self) -> None:
        summary = self.force(DECLINE_CRON, "booking_decline_sweep")
        row = self.booking_row() or {}
        assert summary is not None, "no booking_decline_sweep summary from the forced sweep"
        assert summary.get("cancelled") == 0, f"the in-grace sweep cancelled: {summary}"
        assert row.get("status") == "confirmed" and row.get("cancel_pending_at"), f"row after the in-grace sweep: {row}"

    def decline_sweep(self) -> None:
        stamped = datetime.fromisoformat((self.booking_row() or {})["cancel_pending_at"].replace("Z", "+00:00"))
        self.jump_to(stamped + timedelta(minutes=self.s.grace_min, seconds=30))
        summary = self.force(DECLINE_CRON, "booking_decline_sweep")
        assert summary is not None and summary.get("cancelled") == 1 and summary.get("failed") == 0, (
            f"the sweep past the {self.s.grace_min}-min grace: {summary}")
        row = self.wait_booking(lambda r: r.get("status") == "cancelled", "status cancelled")
        assert row["status"] == "cancelled"
        owner_cal = _smoke_lib.make_calendar_client(self.a.sched, self.provider)
        now = self.now()
        events = owner_cal.list_events((now - timedelta(days=1)).isoformat(), (now + timedelta(days=15)).isoformat())
        assert not any(e.get("id") == self.s.event_id for e in events), f"event {self.s.event_id} still on A's calendar"

    def _poll_body(self, title: str, invitees: list[str], guest: bool, deadline: datetime | None = None) -> dict:
        tz = self.tz_of(self.a)
        now = self.now()
        start = (now + timedelta(days=2)).astimezone(ZoneInfo(tz)).date()
        return {
            "title": title, "invitees": [{"email": e, "name": e.split("@")[0]} for e in invitees],
            "durationMin": 30, "rangeStart": start.isoformat(), "rangeEnd": (start + timedelta(days=4)).isoformat(),
            "deadlineUtc": iso_ms(deadline or self.s.deadline), "location": {"kind": "phone", "detail": "+61 4 0000 0000"},
            "guestLink": guest,
        }

    def confirm_defer(self) -> None:
        self.s.deadline = self.now() + POLL_DEADLINE
        self.s.confirm_title = f"{TITLE} confirm expiry"
        since = self.since_ms()
        self.s.defer_at = self.now()
        code, body = self.api(self.a_dlg, "POST", "/v1/polls",
                              json=self._poll_body(self.s.confirm_title, self.invitees[:1], False))
        assert code == 202 and body.get("status") == "awaiting_confirmation", f"createMeetingPoll via A_DLG: {code} {body}"
        action = body["action_id"]
        self.s.action_id = action
        mails = self.wait_mail(self.a.email, since, "")
        found = [u for m in mails for u in links(_body_text(m), "confirm") if f"/confirm/{action}?" in u]
        assert found, f"no /confirm/{action} link in the mail to A: {[m.get('subject') for m in mails]}"
        self.s.confirm_url = found[0]
        r = self.http.get(self.s.confirm_url)
        assert r.status_code == 200, f"GET the fresh confirm link: {r.status_code}"

    def poll_create(self) -> None:
        x, y, z, w = self.invitees[:4]
        plan = {"AUTO": ([x, y], False), "ESC": ([x, y, z], False), "GUEST": ([x, y], True),
                "AGE": ([w], False), "LEAD": ([w], False)}
        since = self.since_ms()
        self.s.created_at = self.now()
        for name, (invitees, guest) in plan.items():
            deadline = self.s.created_at + NUDGE_POLL_DEADLINES[name] if name in NUDGE_POLL_DEADLINES else None
            code, body = self.api(self.a, "POST", "/v1/polls",
                                  json=self._poll_body(f"{TITLE} {name}", invitees, guest, deadline))
            assert code == 201, f"create {name}: {code} {body}"
            self.s.polls[name] = body["id"]
            for email in invitees:
                mails = self.wait_mail(email, since, f"invited: {TITLE} {name}")
                found = [u for u in links(_body_text(mails[-1]), "poll") if f"/poll/{body['id']}?" in u]
                assert found, f"no poll link in {email}'s {name} invite"
                self.s.invite[(name, email)] = found[0]
        cells = self._grid(self.s.invite[("AUTO", x)])["paintableCells"]
        assert len(cells) >= 10, f"only {len(cells)} paintable cells"
        self.s.painted = {"AUTO": cells[0:4], "GUEST": cells[4:8], "ESC-x": cells[8:9], "ESC-y": cells[-1:]}
        self._respond("AUTO", x, self.s.painted["AUTO"])
        self._respond("ESC", x, self.s.painted["ESC-x"])
        self._respond("ESC", y, self.s.painted["ESC-y"])
        self._respond("GUEST", x, self.s.painted["GUEST"])
        self._respond("GUEST", y, self.s.painted["GUEST"])
        for name in self.s.polls:
            st = self.poll_status(name)["status"]
            assert st == "open", f"{name} is {st!r} right after the responses, expected open"
        assert self.poll_status("GUEST")["intersection"]["allIn"] is True, "GUEST: both named invitees are in"

    def _grid(self, link: str) -> dict:
        poll_id = urllib.parse.urlsplit(link).path.split("/")[2]
        r = self.http.get(f"{self.url}/poll/{poll_id}/grid", params={"t": query_token(link)})
        assert r.status_code == 200, f"GET grid: {r.status_code} {r.text[:300]!r}"
        return r.json()

    def _respond(self, name: str, email: str, cells: list[str]) -> None:
        link = self.s.invite[(name, email)]
        r = self.http.put(f"{self.url}/poll/{self.s.polls[name]}/response", params={"t": query_token(link)},
                          json={"cells": [{"cell": c, "state": "free"} for c in cells], "hideName": False,
                                "name": email.split("@")[0]})
        assert r.status_code == 200, f"{name}: {email}'s response: {r.status_code} {r.text[:300]!r}"

    def _reminders(self, since: int) -> dict[str, list[dict]]:
        box = self.outbox()
        return {e: mail_to(box, e, since, f"Reminder: {TITLE}") for e in self.invitees[:4]}

    def nudge_age(self) -> None:
        self.jump_to(self.s.created_at + NUDGE_AGE_PROBE)
        since = self.since_ms()
        summary = self.force(POLL_CRON, "poll_sweep")
        assert summary is not None and summary.get("nudgedFinal") == 0, (
            f"poll_sweep {NUDGE_AGE_PROBE} in (AGE's lead window open, its age floor not passed): {summary}")
        sent = {e: len(m) for e, m in self._reminders(since).items() if m}
        assert not sent, f"reminders {NUDGE_AGE_PROBE} in: {sent}"

    def nudge(self) -> None:
        self.jump_to(self.s.created_at + NUDGE_PROBE)
        since = self.since_ms()
        summary = self.force(POLL_CRON, "poll_sweep")
        # AUTO, ESC, GUEST (stamped, nobody to remind) and AGE; not LEAD.
        assert summary is not None and summary.get("nudgedFinal") == 4, f"poll_sweep at {NUDGE_PROBE}: {summary}"
        x, y, z, w = self.invitees[:4]
        got = self._reminders(since)
        titles = {e: sorted(m["subject"] for m in ms) for e, ms in got.items()}
        assert titles == {x: [], y: [f"Reminder: {TITLE} AUTO — poll closes soon"],
                          z: [f"Reminder: {TITLE} ESC — poll closes soon"],
                          w: [f"Reminder: {TITLE} AGE — poll closes soon"]}, f"reminders: {titles}"
        # An unchanged deadline re-mints the same token (handlers/polls.ts
        # mintInviteeToken), so the reminder carries the invite's link, and
        # it still opens the grid.
        again = links(_body_text(got[y][0]), "poll")
        assert again == [self.s.invite[("AUTO", y)]], f"the reminder's link {again} is not the invite's"
        assert self._grid(again[0])["paintableCells"], "the reminder's link opens no grid"

    def nudge_once(self) -> None:
        since = self.since_ms()
        summary = self.force(POLL_CRON, "poll_sweep")
        assert summary is not None and summary.get("nudgedFinal") == 0, f"the second sweep: {summary}"
        sent = {e: len(m) for e, m in self._reminders(since).items() if m}
        assert not sent, f"a second reminder: {sent}"

    def confirm_live(self) -> None:
        self.jump_to(self.s.defer_at + CONFIRM_TTL - BEFORE_EXPIRY)
        r = self.http.get(self.s.confirm_url)
        assert r.status_code == 200, f"GET the confirm link {CONFIRM_TTL - BEFORE_EXPIRY} in: {r.status_code}"

    def confirm_expired(self) -> None:
        self.jump_to(self.s.defer_at + CONFIRM_TTL + AFTER_EXPIRY)
        r = self.http.get(self.s.confirm_url)
        assert r.status_code in (400, 410), f"GET the confirm link past 24 h: {r.status_code}"
        p = urllib.parse.urlsplit(self.s.confirm_url)
        r = self.http.post(f"{self.url}{p.path}", data={"t": query_token(self.s.confirm_url)})
        assert r.status_code in (400, 410), f"POST the confirm link past 24 h: {r.status_code}"
        rows = self.d1.query(f"SELECT COUNT(*) AS n FROM polls WHERE title = {sql_str(self.s.confirm_title)}")
        assert rows[0]["n"] == 0, "the expired confirmation created its poll"

    def guest_wait(self) -> None:
        self.jump_to(self.s.deadline - timedelta(minutes=10))
        self.force(POLL_CRON, "poll_sweep")
        states = {n: self.poll_status(n)["status"] for n in MAIN_POLLS}
        assert states == {"AUTO": "open", "ESC": "open", "GUEST": "open"}, f"10 min before the deadline: {states}"

    def deadline(self) -> None:
        self.jump_to(self.s.deadline + timedelta(minutes=5))
        since = self.since_ms()
        summary = self.force(POLL_CRON, "poll_sweep")
        assert summary is not None and summary.get("deadlineProcessed") == 3, f"poll_sweep past the deadline: {summary}"
        got = {n: self.poll_status(n) for n in MAIN_POLLS}
        self.s.event_ids.update(b["gcalEventId"] for b in got.values() if b.get("gcalEventId"))
        states = {n: b["status"] for n, b in got.items()}
        assert states == {"AUTO": "booked", "ESC": "needs_attention", "GUEST": "booked"}, f"after the deadline: {states}"
        for name, cells in (("AUTO", self.s.painted["AUTO"]), ("GUEST", self.s.painted["GUEST"])):
            slot = got[name]["bookedSlotUtc"]
            assert any(_same_instant(slot, c) for c in cells), f"{name} booked {slot}, outside {cells}"
        self.wait_mail(self.a.email, since, f"Action needed: {TITLE} ESC")

    def monday_tz(self) -> None:
        fire = next_monday_cron(self.now())
        for who, tz in zip((self.a, self.b), CRON_ZONES):
            code, body = self.api(who, "PATCH", "/v1/timezone", json={"tz": tz})
            assert code == 200 and body.get("tz") == tz, f"PATCH /v1/timezone {tz}: {code} {body}"
            start, _ = upcoming_week_window(fire, tz)
            self.add_task(who, f"{TITLE} monday {tz}", start + timedelta(hours=1))
        self.jump_to(fire + timedelta(seconds=5))
        self.s.cron_at = self.now()
        since = self.since_ms()
        self.force(MONDAY_CRON, "monday_resolve")
        for who, tz in zip((self.a, self.b), CRON_ZONES):
            mails = self.wait_mail(who.email, since, "")
            accept = [u for m in mails for u in links(_body_text(m), "accept")]
            assert accept, f"no accept link in the cron's mail to {who.email}: {[m.get('subject') for m in mails]}"
            row = self._plan_row(plan_hash_of(accept[-1]))
            want_start, want_end = upcoming_week_window(fire, tz)
            got = (_instant(row["window_start"]), _instant(row["window_end"]))
            assert got == (want_start, want_end) and row["window_tz"] == tz, (
                f"{who.email} in {tz}: plan window {row['window_start']}..{row['window_end']} tz {row['window_tz']}, "
                f"expected {want_start.isoformat()}..{want_end.isoformat()} in {tz}")
            if who is self.a:
                self.s.accept_url, self.s.accept_hash = accept[-1], plan_hash_of(accept[-1])

    def accept_live(self) -> None:
        self.jump_to(self.s.cron_at + ACCEPT_TTL - BEFORE_EXPIRY)
        r = self.http.get(self.s.accept_url)
        assert r.status_code == 200 and f"/v1/plans/{self.s.accept_hash}/accept" in r.text, (
            f"GET A's accept link {ACCEPT_TTL - BEFORE_EXPIRY} in: {r.status_code}")

    def accept_expired(self) -> None:
        self.jump_to(self.s.cron_at + ACCEPT_TTL + AFTER_EXPIRY)
        r = self.http.get(self.s.accept_url)
        assert r.status_code == 400, f"GET A's accept link past 72 h: {r.status_code}"
        r = self.http.post(f"{self.url}/v1/plans/{self.s.accept_hash}/accept",
                           data={"t": query_token(self.s.accept_url)})
        assert 400 <= r.status_code < 500, f"POST A's accept link past 72 h: {r.status_code}"
        assert self._plan_row(self.s.accept_hash)["committed_at"] is None, "the expired accept committed the plan"

    def steps(self) -> list:
        fns = (self.setup, self.lease_held, self.lease_lapsed, self.decline_stamp, self.decline_grace,
               self.decline_sweep, self.confirm_defer, self.poll_create, self.nudge_age, self.nudge,
               self.nudge_once, self.confirm_live, self.confirm_expired, self.guest_wait, self.deadline,
               self.monday_tz, self.accept_live, self.accept_expired)
        return [Step(label, (fn.__doc__ or "").strip(), fn) for label, fn in zip(LABELS, fns)]

    def cleanup(self) -> list[str]:
        """Remove what the run created, so local-smoke's cleanup diff is
        empty: A's calendar events of the run (by id or the title prefix;
        deleted with updates, so the attendees' copies go too), then the D1
        rows no API deletes (direct D1, as poll-smoke and booking-smoke do).
        Returns the problems."""
        problems: list[str] = []
        try:
            cal = _smoke_lib.make_calendar_client(self.a.sched, self.provider)
            now = self.now()
            events = cal.list_events((now - timedelta(days=40)).isoformat(), (now + timedelta(days=40)).isoformat())
            for e in events:
                if e.get("id") in self.s.event_ids or (e.get("summary") or "").startswith(TITLE):
                    self.s.event_ids.add(e["id"])
                    cal.delete_event(e["id"], send_updates=True)
            left = [e["id"] for e in cal.list_events((now - timedelta(days=40)).isoformat(),
                                                     (now + timedelta(days=40)).isoformat())
                    if e.get("id") in self.s.event_ids]
            if left:
                problems.append(f"A's calendar still holds {left}")
        except Exception as e:  # noqa: BLE001 — report, then go on to D1
            problems.append(f"calendar cleanup: {type(e).__name__}: {e}")
        polls = ", ".join(sql_str(p) for p in self.s.polls.values()) or "NULL"
        tasks = ", ".join(sql_str(t) for t in self.s.task_ids) or "NULL"
        events = ", ".join(sql_str(e) for e in sorted(self.s.event_ids)) or "NULL"
        sql = [
            f"DELETE FROM tasks WHERE id IN ({tasks}) OR (owner_subject = {sql_str(self.a.email)} "
            f"AND json_extract(body, '$.source.kind') = 'meeting' "
            f"AND json_extract(body, '$.source.external_id') IN ({events}))",
            "DELETE FROM poll_responses WHERE invitee_id IN "
            f"(SELECT id FROM poll_invitees WHERE poll_id IN ({polls}))",
            f"DELETE FROM poll_invitees WHERE poll_id IN ({polls})",
            f"DELETE FROM bookings WHERE poll_id IN ({polls}) OR id = {sql_str(self.s.booking_id)}",
            f"DELETE FROM polls WHERE id IN ({polls})",
            f"DELETE FROM pending_actions WHERE id = {sql_str(self.s.action_id)}",
        ]
        if self.s.page_set:
            before = self.s.page_before
            sql.append(f"DELETE FROM config_booking_page WHERE owner_subject = {sql_str(self.a.email)}" if before
                       is None else "INSERT INTO config_booking_page (owner_subject, slug, body) VALUES "
                       f"({sql_str(before['owner_subject'])}, "
                       f"{'NULL' if before['slug'] is None else sql_str(before['slug'])}, {sql_str(before['body'])}) "
                       "ON CONFLICT(owner_subject) DO UPDATE SET slug = excluded.slug, body = excluded.body")
        for stmt in sql:
            try:
                self.d1.execute(stmt)
            except Exception as e:  # noqa: BLE001
                problems.append(f"D1: {type(e).__name__}: {e}")
        return problems

    def teardown(self) -> None:
        if self.flags_set:
            try:
                _smoke_lib.set_local_flags({name: None for name in self.flags_set})
            except Exception as e:  # noqa: BLE001 — best effort; the stack is thrown away
                print(f"teardown: dropping {self.flags_set}: {e}", file=sys.stderr)
        for who in (self.a, self.b):
            try:
                who.sched.request("DELETE", "/v1/timezone")
            except Exception as e:  # noqa: BLE001 — best effort; the stack is thrown away
                print(f"teardown: DELETE /v1/timezone for {who.email}: {e}", file=sys.stderr)
        for who in (self.a, self.b, self.c, self.a_dlg):
            who.sched.close()
        self.http.close()


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def _same_instant(a: str | None, b: str) -> bool:
    return a is not None and _instant(a) == _instant(b)


def main(argv: list[str] | None = None) -> int:
    reason = target_refusal(os.environ)
    if reason:
        raise SystemExit(f"REFUSING TO RUN: {reason}")
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--provider", choices=("google", "microsoft"), required=True,
                    help="the stack's provider (local-smoke: --provider {provider})")
    args = ap.parse_args(argv)
    scenario = TimeDriven(args.provider, os.environ)
    cleanup_errors: list[str] = []
    try:
        results = _smoke_lib.run_steps(scenario.steps())
    finally:
        cleanup_errors = scenario.cleanup()
        scenario.teardown()
    out = _smoke_lib.format_summary(results, list(LABELS))
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    for line in out:
        print(line)
    ok = len(results) == len(LABELS) and all(r.passed for r in results) and not cleanup_errors
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
