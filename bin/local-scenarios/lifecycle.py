#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Local-only scenario LS4: the account lifecycle (plan
internal design notes, "Local-only scenarios"; runbook
"Account lifecycle"; CLAUDE.md "Membership and account lifecycle").

No live twin: it delists a cast member, needs about two months of clock and
deletes two accounts. It refuses every target but SMOKE_TARGET=local and runs
under bin/local-smoke.py, which starts the stack and mints A, B and C:

  uv run bin/local-smoke.py --provider both "lifecycle.py --provider {provider}"

It sets up what it needs itself: the feature vars go on through the
launcher's runtime vars change (_smoke_lib.set_local_flags, which restarts
the worker with the same seed and state) and come off again at cleanup; time
passes by virtual-clock jumps (bin/_local_clock.py), each followed by a forced
cron on the running worker (_smoke_lib.force_scheduled_cron). A, the admin,
calls whoami after every jump so it never goes idle.

  LC1  preflight: A, B and C whoami; deleteAccount is 404 before auth while
       SELF_SERVE_DELETE_ENABLED is off; then the scenario's vars go on
       (RETENTION_DAYS=20, DELETED_ACCOUNT_RETENTION_DAYS=30,
       SELF_SERVE_DELETE_ENABLED, system mail through the fake SMTP2GO) and
       A's bearer still works after the restart.
  LC2  B's public surfaces: a calendar feed (revealed, 200) and a booking
       page (200); a forced hourly cron logs no delisted_skip.
  LC3  delist B (MEMBERSHIP_ALLOWLIST narrowed to A and C): B's refresh is
       refused (400 invalid_grant, logged oauth_refresh_refused
       not_member); the feed and the booking page are 404
       with delisted_skip calendar_feed / booking_page; the forced poll
       sweep logs delisted_skip poll_sweep; A still works.
  LC4  the retention warning at max(R-14, 1) = 6 days idle, for B and C (C's
       own call first restarts its idle clock so its mark falls at 23:00
       UTC): an hour before B's mark the daily cron stamps nobody; an hour
       before C's, B (8 days idle) is stamped and C is not; an hour after,
       C is stamped (both audited retention_warned by cron-sweep, both
       mailed) and A never is. B is warned although delisted: retention
       runs regardless.
  LC5  activity clears the warning: C's next authenticated call clears C's
       stamp; B's stays.
  LC6  deletion on the UTC day 14 days after the warning: an hour before it
       B is already R days idle and still kept (only the warning rule holds
       it); an hour into it, under 14 x 24 h after the warning, the cron
       offboards B (sweep_offboard by cron-sweep, the deletion notice
       mailed); C, active since LC5, is kept.
  LC7  self-serve delete: C's DELETE /v1/account with someone else's
       address is 400 confirmation_mismatch and deletes nothing; with its
       own, 200: C deactivated, its credential gone, its bearer 401, the
       notice mailed.
  LC8  the purge window: an hour before DELETED_ACCOUNT_RETENTION_DAYS after
       each deactivation nothing is purged; after it every deactivated users
       row is gone, no audit row names the address any more, and each
       subject's rows carry one `deleted:<64 hex>` pseudonym (its earlier
       rows plus its account_purged row).

Cleanup always runs: every var the scenario set is dropped back to the env
block's value (B is re-listed). B and C stay deleted (on Microsoft the idle
MSA too: the retention sweep takes it with B), declared in
LOCAL_SMOKE_DESTROYS: the stack is per run.
Output is the colon grammar (_smoke_lib.format_summary, skip-aware); exit 0
only when every step passed and cleanup did.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Mapping

import httpx

BIN = Path(__file__).resolve().parent.parent
REPO = BIN.parent


def _load(name: str, path: Path):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_smoke_lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
_local_clock = _load("_local_clock", BIN / "_local_clock.py")
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
sql_str = _smoke_lib.sql_str

# What a green run destroys (bin/local-smoke.py's cleanup diff): LC6 offboards
# B and LC7 deletes C, then LC8 purges them; on Microsoft the cast's MSA,
# minted and never used, goes idle past RETENTION_DAYS too and the same
# sweep warns and deletes it. A, kept active, loses nothing: its bearer's
# 401 after the jumps is expiry (its session stays live), not destruction.
LOCAL_SMOKE_DESTROYS = (
    "d1:users:removed:{B}",
    "d1:users:removed:{C}",
    "d1:users:removed:{MSA}",
    "d1:identity_tokens:removed:{B}",
    "d1:identity_tokens:removed:{C}",
    "d1:identity_tokens:removed:{MSA}",
    "d1:calendar_sync:removed:{B}/primary",
    "d1:calendar_sync:removed:{C}/primary",
    "d1:calendar_sync:removed:{MSA}/primary",
    "d1:oauth_tokens:removed:{B}/smoke-cli/access",
    "d1:oauth_tokens:removed:{B}/smoke-cli/refresh",
    "d1:oauth_tokens:removed:{C}/smoke-cli/access",
    "d1:oauth_tokens:removed:{C}/smoke-cli/refresh",
    "d1:oauth_tokens:removed:{MSA}/smoke-cli/access",
    "d1:oauth_tokens:removed:{MSA}/smoke-cli/refresh",
    "bearer:whoami:removed:{B}/B_BEARER",
    "bearer:whoami:removed:{C}/C_BEARER",
    "bearer:whoami:removed:{MSA}/MS_MSA_BEARER",
)

UTC = timezone.utc
STEPS = ("LC1", "LC2", "LC3", "LC4", "LC5", "LC6", "LC7", "LC8")
RETENTION_DAYS = 20
PURGE_DAYS = 30
# Days between the warning and the deletion it names (sweep-inactive.ts).
WARNING_LEAD_DAYS = 14
SYSTEM_MAIL_FROM = "optical-system@example.test"
POLL_CRON = "0 * * * *"
CLEANUP_CRON = "0 4 * * *"
WARNING_SUBJECT = "Your Optical data will be deleted on"
DELETED_SUBJECT = "Your Optical data has been deleted"
ACCOUNT_DELETED_SUBJECT = "Your Optical account has been deleted"
NOBODY = "nobody@example.test"
_PSEUDONYM_RE = re.compile(r"deleted:[0-9a-f]{64}")
# Local D1 answers at once, but a cron's waitUntil work can land just after
# the trigger returns.
ATTEMPTS = 10
DELAY_S = 1.0


# =============================================================================
# Pure pieces (bin/test_local_lifecycle.py)
# =============================================================================


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    """A local-only scenario: SMOKE_TARGET=local, else refuse (decision L16)."""
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit(
            "REFUSING TO RUN: lifecycle.py is a local-only scenario (it delists and deletes accounts on "
            "clock jumps); run it under bin/local-smoke.py, which sets SMOKE_TARGET=local."
        )


def scenario_flags() -> dict[str, str]:
    return {
        "RETENTION_DAYS": str(RETENTION_DAYS),
        "DELETED_ACCOUNT_RETENTION_DAYS": str(PURGE_DAYS),
        "SELF_SERVE_DELETE_ENABLED": "true",
        "SYSTEM_MAIL_ENABLED": "true",
        "SYSTEM_MAIL_FROM": SYSTEM_MAIL_FROM,
    }


def undo_flags() -> dict[str, None]:
    return {name: None for name in (*scenario_flags(), "MEMBERSHIP_ALLOWLIST")}


def allowlist_without(keep: Iterable[str]) -> str:
    """The narrowed MEMBERSHIP_ALLOWLIST: exactly these addresses."""
    entries = [a.strip() for a in keep if a and a.strip()]
    if not entries:
        raise ValueError("an empty allow-list switches membership off; name who stays")
    return ",".join(entries)


def warn_after_days(retention_days: int) -> int:
    """sweep-inactive.ts warnAfterDays: R - 14, at least one day."""
    return max(retention_days - WARNING_LEAD_DAYS, 1)


def _utc_day(t: datetime) -> datetime:
    t = t.astimezone(UTC)
    return datetime(t.year, t.month, t.day, tzinfo=UTC)


@dataclass(frozen=True)
class WarnPlan:
    """LC4's clock. B and C were minted together; C's own call at
    `c_activity` restarts C's idle clock so its warnAfter mark falls at 22:00
    UTC. Crons at `b_before` (an hour before B's mark: nobody warned),
    `c_before` (an hour before C's: B warned, C not) and `c_after` (an hour
    past C's: C warned). B's warning thus lands late in a UTC day at least a
    full day after its mark, which LC6 needs (delete_instants)."""
    c_activity: datetime
    b_before: datetime
    c_before: datetime
    c_after: datetime


def warn_plan(b_last_seen: datetime, retention_days: int) -> WarnPlan:
    lead = timedelta(days=warn_after_days(retention_days))
    hour = timedelta(hours=1)
    c_after = _utc_day(b_last_seen + lead + timedelta(days=1) + hour) + timedelta(hours=23)
    plan = WarnPlan(c_activity=c_after - lead - hour, b_before=b_last_seen + lead - hour,
                    c_before=c_after - 2 * hour, c_after=c_after)
    if not (b_last_seen < plan.c_activity < plan.b_before < plan.c_before < plan.c_after):
        raise AssertionError(f"no warning plan pins both boundaries for R={retention_days}: {plan}")
    if plan.b_before - plan.c_activity >= lead or plan.c_before - b_last_seen <= lead:
        raise AssertionError(f"the warning plan for R={retention_days} would warn the wrong user: {plan}")
    delete_instants(plan.c_before, b_last_seen, retention_days)
    return plan


def delete_instants(warned_at: datetime, last_seen: datetime, retention_days: int) -> tuple[datetime, datetime]:
    """An hour either side of the UTC day 14 days after the warning. Refuses
    a warning that can't pin the rule: at `before` the user must already be
    R days idle (so only the warning rule keeps them), and `after` must come
    under 14 x 24 h after the warning (so a rolling 14 days would still keep
    them and only the UTC-day rule deletes)."""
    due_day = _utc_day(warned_at) + timedelta(days=WARNING_LEAD_DAYS)
    before, after = due_day - timedelta(hours=1), due_day + timedelta(hours=1)
    if before - last_seen <= timedelta(days=retention_days):
        raise AssertionError(f"not {retention_days} days idle an hour before the deletion day "
                             f"(warned {warned_at.isoformat()}): the check would pass on idleness alone")
    if after - warned_at >= timedelta(days=WARNING_LEAD_DAYS):
        raise AssertionError(f"an hour into the deletion day is past a rolling 14 days from the warning "
                             f"({warned_at.isoformat()}): the check couldn't tell the UTC-day rule from it")
    return before, after


def purge_instants(deactivated: Iterable[datetime], purge_days: int) -> tuple[datetime, datetime]:
    d = list(deactivated)
    window = timedelta(days=purge_days)
    return min(d) + window - timedelta(hours=1), max(d) + window + timedelta(hours=1)


def forward_only(target: datetime, now: datetime) -> datetime:
    if target <= now:
        raise AssertionError(f"a clock jump to {target.isoformat()} would go backwards from {now.isoformat()}")
    return target


def _messages(text: str):
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        for log in rec.get("logs") or []:
            msg = log.get("message") if isinstance(log, dict) else None
            if isinstance(msg, list) and msg:
                yield msg


def delisted_skips(text: str) -> list[str]:
    """The `path` of every `delisted_skip` line in sink records, in order."""
    out = []
    for msg in _messages(text):
        if msg[0] == "delisted_skip" and len(msg) > 1 and isinstance(msg[1], dict):
            out.append(str(msg[1].get("path")))
    return out


def refresh_refusals(text: str) -> list[str]:
    """The `reason` of every `oauth_refresh_refused` line in sink records."""
    return [str(m[1].get("reason")) for m in _messages(text)
            if m[0] == "oauth_refresh_refused" and len(m) > 1 and isinstance(m[1], dict)]


def is_pseudonym(value: str) -> bool:
    return bool(_PSEUDONYM_RE.fullmatch(value or ""))


def check_purge(subjects: list[str], before: Mapping[str, int], obs: Mapping) -> list[str]:
    """After the purge: no users row, no audit row naming an address, one
    pseudonym per subject, and every earlier row plus each account_purged
    row carried by those pseudonyms."""
    errs = []
    if obs["users_left"]:
        errs.append(f"{obs['users_left']} deactivated users row(s) left after the purge window")
    if obs["named_rows"]:
        errs.append(f"{obs['named_rows']} audit row(s) still name a purged address")
    purged = set(obs["purged_pseudonyms"])
    if len(purged) != len(subjects):
        errs.append(f"{len(purged)} account_purged pseudonym(s) for {len(subjects)} purged account(s)")
    want = sum(before.values()) + len(subjects)
    got = sum(obs["rows_per_pseudonym"].values())
    if got != want:
        errs.append(f"the pseudonyms carry {got} audit row(s), expected {want} (the earlier rows + account_purged)")
    if obs["bad_pseudonyms"]:
        errs.append(f"malformed pseudonym(s): {obs['bad_pseudonyms']}")
    return errs


def mail_to(sends: list[dict], address: str, subject_prefix: str) -> int:
    a = address.strip().casefold()
    return sum(1 for s in sends
               if any(str(t).strip().casefold() == a for t in s.get("to") or [])
               and str(s.get("subject") or "").startswith(subject_prefix))


def summary_lines(results: list[StepResult], labels: list[str]) -> list[str]:
    return _smoke_lib.format_summary(results, labels, skip_aware=True)


def exit_code(results: list[StepResult], labels: list[str], cleanup_errors: list[str]) -> int:
    if cleanup_errors or len(results) != len(labels) or not all(r.passed for r in results):
        return 1
    return 0


def _ts(value) -> datetime:
    if not value:
        raise AssertionError("expected a timestamp, got none")
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(UTC)


# =============================================================================
# The scenario
# =============================================================================


@dataclass(frozen=True)
class Cast:
    url: str
    a: Identity
    b: Identity
    c: Identity

    @classmethod
    def from_environ(cls) -> "Cast":
        url = _smoke_lib.req("SCHEDULER_URL").rstrip("/")

        def identity(pfx: str) -> Identity:
            return Identity(scheduler_url=url, bearer=_smoke_lib.req(f"{pfx}_BEARER"),
                            refresh_token=_smoke_lib.req(f"{pfx}_REFRESH"),
                            expected_email=_smoke_lib.req(f"{pfx}_EXPECTED_EMAIL"),
                            client_id=os.environ.get(f"{pfx}_CLIENT_ID", "smoke-cli"))

        a, b, c = identity("A"), identity("B"), identity("C")
        if len({x.expected_email.casefold() for x in (a, b, c)}) != 3:
            raise SystemExit("REFUSING TO RUN: A, B and C must be three different accounts.")
        return cls(url=url, a=a, b=b, c=c)


class Lifecycle:
    def __init__(self, cast: Cast, *, d1, http: httpx.Client, upstream: str, provider: str,
                 set_flags: Callable[..., dict] = _smoke_lib.set_local_flags,
                 jump: Callable[[datetime], None] | None = None,
                 force_cron: Callable[[str], str] | None = None,
                 sleep: Callable[[float], None] = time.sleep):
        self.cast = cast
        self.d1 = d1
        self.http = http
        self.upstream = upstream
        self.provider = provider
        self.set_flags = set_flags
        self.jump = jump or (lambda instant: _local_clock.jump(cast.url, instant=instant))
        self.force_cron = force_cron or self._force_cron
        self.sleep = sleep
        self.sa = SchedulerClient(cast.a)
        self.sb = SchedulerClient(cast.b)
        self.sc = SchedulerClient(cast.c)
        self.tag = uuid.uuid4().hex[:10]
        self.flags_set = False
        self.feed_url: str | None = None
        self.slug: str | None = None

    # -- helpers -----------------------------------------------------------------

    @property
    def A(self) -> str:
        return self.cast.a.expected_email

    @property
    def B(self) -> str:
        return self.cast.b.expected_email

    @property
    def C(self) -> str:
        return self.cast.c.expected_email

    def close(self) -> None:
        for s in (self.sa, self.sb, self.sc):
            s.close()

    @staticmethod
    def _force_cron(expr: str) -> str:
        resp, path = _smoke_lib.force_scheduled_cron(REPO, expr)
        try:
            text = path.read_text(errors="replace")
        finally:
            path.unlink(missing_ok=True)
        if resp.status_code != 200:
            raise AssertionError(f"forced cron {expr!r} answered {resp.status_code}: {resp.text[:200]}")
        return text

    def _eventually(self, check: Callable[[], list[str]]) -> list[str]:
        errs: list[str] = []
        for i in range(ATTEMPTS):
            errs = check()
            if not errs:
                return []
            if i + 1 < ATTEMPTS:
                self.sleep(DELAY_S)
        return errs

    @staticmethod
    def _require(errs: list[str]) -> None:
        if errs:
            raise AssertionError("; ".join(errs))

    def user(self, subject: str) -> dict | None:
        rows = self.d1.query(
            "SELECT subject, is_active, last_seen, retention_warned_at, deactivated_at FROM users "
            f"WHERE subject = {sql_str(subject)}")
        return rows[0] if rows else None

    def _whoami(self, client: SchedulerClient, who: str) -> dict:
        r = client.request("GET", "/v1/whoami")
        if r.status_code != 200:
            raise AssertionError(f"{who} whoami: {r.status_code} {r.text[:200]}")
        return r.json()

    def _now(self) -> datetime:
        return datetime.now(UTC)

    def _jump_and_sweep(self, instant: datetime, cron: str = CLEANUP_CRON) -> str:
        """Jump the stack's clock, keep A active, fire the cron; its sink lines."""
        self.jump(forward_only(instant, self._now()))
        self._whoami(self.sa, "A")
        return self.force_cron(cron)

    def _outbox(self) -> list[dict]:
        r = self.http.get(f"{self.upstream}/__fake/outbox", params={"source": "smtp2go"})
        if r.status_code != 200:
            raise AssertionError(f"the fake's smtp2go outbox: {r.status_code} {r.text[:200]}")
        return (r.json().get("outboxes") or {}).get("smtp2go") or []

    def _tail(self):
        tail = _smoke_lib.LocalLogTail(keep=False)
        tail.start()
        return tail

    def _raw(self, method: str, path: str, bearer: str, **kw) -> httpx.Response:
        return self.http.request(method, f"{self.cast.url}{path}", headers={"Authorization": f"Bearer {bearer}"}, **kw)

    # -- LC1 -----------------------------------------------------------------------

    def preflight(self) -> None:
        for client, who, want in ((self.sa, "A", self.A), (self.sb, "B", self.B), (self.sc, "C", self.C)):
            me = self._whoami(client, who)
            got = str(me.get("email") or me.get("subject") or "")
            if got.casefold() != want.casefold():
                raise AssertionError(f"{who} whoami is {got!r}, expected {want!r}")
        for who in (self.B, self.C):
            row = self.user(who)
            if not row or row.get("is_active") != 1:
                raise AssertionError(f"{who} has no active users row: {row!r}")
        # Flag off: a 404 that runs before auth. Someone else's address, so
        # nothing could be deleted even if the flag were on.
        r = self._raw("DELETE", "/v1/account", self.sc.bearer, json={"confirm": NOBODY})
        if r.status_code != 404:
            raise AssertionError(f"deleteAccount with SELF_SERVE_DELETE_ENABLED off: {r.status_code}, expected 404")
        self.flags_set = True
        self.set_flags(scenario_flags())
        self._whoami(self.sa, "A (after the restart)")

    # -- LC2 -----------------------------------------------------------------------

    def seed_public(self) -> None:
        r = self.sb.request("POST", "/v1/calendar-feeds", json={"label": f"ls4-{self.tag}"})
        if r.status_code != 200:
            raise AssertionError(f"B's calendar feed: {r.status_code} {r.text[:200]}")
        reveal = self.http.post(r.json()["reveal_url"])
        self.feed_url = _smoke_lib.feed_url_in(reveal.text) if reveal.status_code == 200 else None
        if not self.feed_url:
            raise AssertionError(f"B's feed reveal: {reveal.status_code}, no feed URL")
        r = self.http.get(self.feed_url)
        if r.status_code != 200:
            raise AssertionError(f"B's feed before the delist: {r.status_code}")
        self.slug = f"ls4-{self.tag}"
        r = self.sb.request("PUT", "/v1/booking-page", json={"enabled": True, "slug": self.slug})
        if r.status_code != 200:
            raise AssertionError(f"B's booking page: {r.status_code} {r.text[:200]}")
        r = self.http.get(f"{self.cast.url}/book/{self.slug}")
        if r.status_code != 200:
            raise AssertionError(f"B's booking page before the delist: {r.status_code}")
        skips = delisted_skips(self.force_cron(POLL_CRON))
        if skips:
            raise AssertionError(f"the poll sweep skipped someone before any delist: {skips}")

    # -- LC3 -----------------------------------------------------------------------

    def delist_b(self) -> None:
        self.set_flags({"MEMBERSHIP_ALLOWLIST": allowlist_without([self.A, self.C])})
        refresh_tail = self._tail()
        r = self.http.post(f"{self.cast.url}/oauth/token", data={
            "grant_type": "refresh_token", "refresh_token": self.sb.refresh_token, "client_id": self.cast.b.client_id})
        error = _smoke_lib.safe_json_body(r).get("error")
        if r.status_code != 400 or error != "invalid_grant":
            raise AssertionError(f"B's refresh after the delist: {r.status_code} {error!r}, expected 400 invalid_grant")

        def refused_as_non_member() -> list[str]:
            reasons = refresh_refusals(refresh_tail.read())
            return [] if "not_member" in reasons else [
                f"B's refresh was refused, but not as a non-member (oauth_refresh_refused reasons: {reasons})"]

        self._require(self._eventually(refused_as_non_member))
        refresh_tail.stop()
        tail = self._tail()
        feed = self.http.get(self.feed_url)
        page = self.http.get(f"{self.cast.url}/book/{self.slug}")
        errs = []
        if feed.status_code != 404:
            errs.append(f"B's feed after the delist: {feed.status_code}, expected 404")
        if page.status_code != 404:
            errs.append(f"B's booking page after the delist: {page.status_code}, expected 404")
        self._require(errs)

        def logged() -> list[str]:
            missing = {"calendar_feed", "booking_page"} - set(delisted_skips(tail.read()))
            return [f"no delisted_skip {sorted(missing)} logged for the public pages"] if missing else []

        self._require(self._eventually(logged))
        tail.stop()
        skips = delisted_skips(self.force_cron(POLL_CRON))
        if "poll_sweep" not in skips:
            raise AssertionError(f"the forced poll sweep logged no delisted_skip poll_sweep (got {skips})")
        self._whoami(self.sa, "A (still listed)")

    # -- LC4 -----------------------------------------------------------------------

    def _warned(self, who: str) -> bool:
        return bool((self.user(who) or {}).get("retention_warned_at"))

    def warn(self) -> None:
        plan = warn_plan(_ts(self.user(self.B)["last_seen"]), RETENTION_DAYS)
        days = warn_after_days(RETENTION_DAYS)
        # C's own call restarts its idle clock (no cron here).
        self.jump(forward_only(plan.c_activity, self._now()))
        self._whoami(self.sc, "C")
        self._whoami(self.sa, "A")
        mails = self._outbox()
        sent = {w: mail_to(mails, w, WARNING_SUBJECT) for w in (self.B, self.C)}
        self._jump_and_sweep(plan.b_before)
        early = [w for w in (self.B, self.C) if self._warned(w)]
        if early:
            raise AssertionError(f"warned before {days} days idle: {early}")
        self._jump_and_sweep(plan.c_before)
        errs = self._eventually(lambda: [] if self._warned(self.B) else [f"B not warned after {days} days idle"])
        if self._warned(self.C):
            errs.append(f"C warned an hour before its {days} days idle")
        self._require(errs)
        self._jump_and_sweep(plan.c_after)

        def warned() -> list[str]:
            errs = [] if self._warned(self.C) else [f"C not warned an hour after {days} days idle"]
            if self._warned(self.A):
                errs.append("A, active, was warned")
            audits = self.d1.query(
                "SELECT subject FROM audit_log WHERE action = 'retention_warned' AND actor = 'cron-sweep' "
                f"AND subject IN ({sql_str(self.B)}, {sql_str(self.C)})")
            if sorted(r["subject"] for r in audits) != sorted([self.B, self.C]):
                errs.append(f"retention_warned audit rows for {sorted(r['subject'] for r in audits)}")
            box = self._outbox()
            errs += [f"no warning mailed to {w}" for w in (self.B, self.C)
                     if mail_to(box, w, WARNING_SUBJECT) != sent[w] + 1]
            return errs

        self._require(self._eventually(warned))

    # -- LC5 -----------------------------------------------------------------------

    def activity_clears(self) -> None:
        self._whoami(self.sc, "C")

        def cleared() -> list[str]:
            c, b = self.user(self.C) or {}, self.user(self.B) or {}
            errs = []
            if c.get("retention_warned_at"):
                errs.append("C's activity did not clear its retention warning")
            if not b.get("retention_warned_at"):
                errs.append("B's warning went with no activity")
            return errs

        self._require(self._eventually(cleared))

    # -- LC6 -----------------------------------------------------------------------

    def delete_b(self) -> None:
        b = self.user(self.B)
        before, after = delete_instants(_ts(b["retention_warned_at"]), _ts(b["last_seen"]), RETENTION_DAYS)
        self._jump_and_sweep(before)
        if (self.user(self.B) or {}).get("is_active") != 1:
            raise AssertionError(f"B, {RETENTION_DAYS}+ days idle, was deleted before the UTC day 14 days "
                                 "after its warning")
        sent = mail_to(self._outbox(), self.B, DELETED_SUBJECT)
        self._jump_and_sweep(after)

        def deleted() -> list[str]:
            b, c = self.user(self.B) or {}, self.user(self.C) or {}
            errs = []
            if b.get("is_active") != 0 or not b.get("deactivated_at"):
                errs.append(f"B not offboarded on the UTC day 14 days after its warning "
                            f"(under 14 x 24 h after it): {b!r}")
            if c.get("is_active") != 1:
                errs.append("C, active since LC5, was deleted")
            n = self.d1.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sweep_offboard' "
                              f"AND actor = 'cron-sweep' AND subject = {sql_str(self.B)}")[0]["n"]
            if n != 1:
                errs.append(f"{n} sweep_offboard audit row(s) for B")
            if mail_to(self._outbox(), self.B, DELETED_SUBJECT) != sent + 1:
                errs.append("no deletion notice mailed to B")
            return errs

        self._require(self._eventually(deleted))

    # -- LC7 -----------------------------------------------------------------------

    def self_delete_c(self) -> None:
        r = self.sc.request("DELETE", "/v1/account", json={"confirm": NOBODY})
        error = _smoke_lib.safe_json_body(r).get("error")
        if r.status_code != 400 or error != "confirmation_mismatch":
            raise AssertionError(f"C's delete naming someone else: {r.status_code} {error!r}")
        if (self.user(self.C) or {}).get("is_active") != 1:
            raise AssertionError("a mismatched confirmation deleted C")
        sent = mail_to(self._outbox(), self.C, ACCOUNT_DELETED_SUBJECT)
        r = self.sc.request("DELETE", "/v1/account", json={"confirm": self.C})
        if r.status_code != 200 or _smoke_lib.safe_json_body(r).get("ok") is not True:
            raise AssertionError(f"C's self-serve delete: {r.status_code} {r.text[:200]}")
        c = self.user(self.C) or {}
        errs = []
        if c.get("is_active") != 0 or not c.get("deactivated_at"):
            errs.append(f"C not deactivated: {c!r}")
        n = self.d1.query(f"SELECT COUNT(*) AS n FROM identity_tokens WHERE account_email = {sql_str(self.C)}")[0]["n"]
        if n:
            errs.append("C's credential survived the delete")
        gone = self._raw("GET", "/v1/whoami", self.sc.bearer)
        if gone.status_code != 401:
            errs.append(f"C's bearer after the delete: {gone.status_code}, expected 401")
        if mail_to(self._outbox(), self.C, ACCOUNT_DELETED_SUBJECT) != sent + 1:
            errs.append("no account-deleted notice mailed to C")
        self._require(errs)

    # -- LC8 -----------------------------------------------------------------------

    def _audit_count(self, value: str) -> int:
        v = sql_str(value)
        return self.d1.query(f"SELECT COUNT(*) AS n FROM audit_log WHERE subject = {v} OR actor = {v}")[0]["n"]

    def purge(self) -> None:
        rows = self.d1.query("SELECT subject, deactivated_at FROM users WHERE is_active = 0")
        subjects = sorted(r["subject"] for r in rows)
        if not {self.B, self.C} <= set(subjects):
            raise AssertionError(f"B and C are not both deactivated before the purge: {subjects}")
        before_at, after_at = purge_instants([_ts(r["deactivated_at"]) for r in rows], PURGE_DAYS)
        self._jump_and_sweep(before_at)
        left = self.d1.query("SELECT COUNT(*) AS n FROM users WHERE subject IN ("
                             + ",".join(sql_str(s) for s in subjects) + ")")[0]["n"]
        if left != len(subjects):
            raise AssertionError(f"purged before {PURGE_DAYS} days: {len(subjects) - left} row(s) gone early")
        before = {s: self._audit_count(s) for s in subjects}
        if not before[self.B] or not before[self.C]:
            raise AssertionError(f"no audit rows to pseudonymise: {before}")
        self._jump_and_sweep(after_at)
        in_list = ",".join(sql_str(s) for s in subjects)

        def purged() -> list[str]:
            users_left = self.d1.query(f"SELECT COUNT(*) AS n FROM users WHERE subject IN ({in_list})")[0]["n"]
            named = self.d1.query(
                f"SELECT COUNT(*) AS n FROM audit_log WHERE subject IN ({in_list}) OR actor IN ({in_list})")[0]["n"]
            pseudos = [r["subject"] for r in self.d1.query(
                "SELECT subject FROM audit_log WHERE action = 'account_purged' AND actor = 'cron-sweep'")]
            seen = {r["v"] for r in self.d1.query(
                "SELECT subject AS v FROM audit_log WHERE subject LIKE 'deleted:%' "
                "UNION SELECT actor AS v FROM audit_log WHERE actor LIKE 'deleted:%'")}
            return check_purge(subjects, before, {
                "users_left": users_left, "named_rows": named, "purged_pseudonyms": pseudos,
                "rows_per_pseudonym": {p: self._audit_count(p) for p in set(pseudos)},
                "bad_pseudonyms": sorted(v for v in seen if not is_pseudonym(v)),
            })

        self._require(self._eventually(purged))

    # -- cleanup -------------------------------------------------------------------

    def cleanup(self) -> list[str]:
        if not self.flags_set:
            return []
        try:
            self.set_flags(undo_flags())
        except Exception as e:  # noqa: BLE001 - reported, never raised
            return [f"could not drop the scenario's vars back to the env block: {e}"]
        return []

    def steps(self) -> list[Step]:
        return [Step(label, "", fn) for label, fn in zip(STEPS, (
            self.preflight, self.seed_public, self.delist_b, self.warn, self.activity_clears, self.delete_b,
            self.self_delete_c, self.purge))]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Local-only scenario LS4: the account lifecycle (SMOKE_TARGET=local only).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS), default="google",
                   help="the provider A, B and C are signed in under (the stack's)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    require_local_target()
    cast = Cast.from_environ()
    d1 = _smoke_lib.DevD1(repo_root=REPO)
    http = httpx.Client(timeout=30.0)
    scenario = Lifecycle(cast, d1=d1, http=http, upstream=_smoke_lib.local_upstream_origin(), provider=args.provider)
    print(f"lifecycle: A={scenario.A} (admin) B={scenario.B} (delisted, swept) C={scenario.C} (self-deletes) "
          f"provider={args.provider} url={cast.url}", file=sys.stderr)
    steps = scenario.steps()
    labels = [s.label for s in steps]
    results: list[StepResult] = []
    try:
        results = _smoke_lib.run_steps(steps)
    finally:
        cleanup_errors = scenario.cleanup()
        scenario.close()
        http.close()
    out = summary_lines(results, labels)
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    for line in out:
        print(line)
    return exit_code(results, labels, cleanup_errors)


if __name__ == "__main__":
    sys.exit(main())
