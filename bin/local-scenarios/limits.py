#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Local-only scenario LS2: the request limits (plan
internal design notes, "Local-only scenarios"; runbook
"Auth model", "Request limits (SR-02)" and §K "Public read cache and limits";
CLAUDE.md "Request limits", "Public read cache and limits", "Agentic safety"
and "Internal meeting find").

No live twin: it fills quotas, spends a whole minute's write budget and
floods the public read limiters, which would poison a shared deployment. It
refuses every target but SMOKE_TARGET=local and runs under bin/local-smoke.py
from the `near-quota` fixture (A one row short of every SR-02 quota; the
suite entry and the runner pass --fixture near-quota):

  uv run bin/local-smoke.py --provider both --fixture near-quota "limits.py --provider {provider}"

The limits are the worker's own numbers (bin/test_local_limits.py pins them
to worker/src and wrangler.toml); nothing is tuned down for the run. The
rate limiters are the real [[ratelimits]] bindings: the launcher hands
wrangler's ratelimits to Miniflare, whose simulation runs in the worker's
isolate and counts fixed 60 s windows on that isolate's Date, the VIRTUAL
clock (worker/local/clock-boot.ts). Each burst's keys are untouched before
it, and a set_local_flags restart drops every bucket; each burst also starts
early in a virtual minute (burst_start_delay) and fails loudly if the clock
crossed one before it ended (window_crossed), since a window boundary mid-burst
would refill the budget. The rolling-hour counters (outbound mail, meeting-find
audit rows) are seeded here on the run's clock, tagged, and removed at
cleanup.

  PRECHECK        A and B whoami; A is exactly one row short of every quota
                  (else: run from --fixture near-quota).
  BODY-413        a 65,537-byte /v1 body is 413 body_too_large {max_bytes:
                  65536} with A's bearer, without any bearer (before auth),
                  and chunked with no content-length (counted, not trusted);
                  exactly 65,536 bytes reaches validation (400). No row.
  QUOTAS          tasks, templates, projects, polls, feeds: one create takes
                  the last slot, the next is 409 quota_exceeded {resource,
                  limit} and writes nothing; each created row is removed.
  MAIL-CAP        A's outbound count at 49 of 50: a poll for two third-party
                  invitees is 429 mail_cap_exceeded before any write (no
                  poll, no invitee, no mail, count unchanged); at 48 the same
                  poll is created and the count reaches exactly 50.
  PENDING-20      AGENT_CONFIRM_CLIENT_IDS names A's client: 20 distinct
                  booking-page publishes answer 202 awaiting_confirmation;
                  the first again is the same action (no new row); the 21st
                  is 429 too_many_pending_actions and stores nothing.
  FIND-REQUESTER  499 attendee calls by A's finds this hour: a find runs;
                  at 500 it is 429 rate_limited + Retry-After 60.
  FIND-ATTENDEE   B at 119 calls on its credential this hour: a find with B
                  is not `limited`; at 120 B is `limited`.
  FIND-HOURLY     19 finds by A this hour: the 20th runs, the 21st is 429
                  rate_limited + Retry-After 60 and writes no audit row.
  READ-IP         30 reads of A's booking page from one IPv4 address, then
                  the 31st is 429 rate_limited + Retry-After 60 while another
                  address still reads; two addresses in one IPv6 /64 share a
                  budget, another /64 doesn't.
  READ-TARGET     with the public read cache off (TTL 0, every read a miss),
                  120 reads from 120 addresses, then the 121st, from a fresh
                  address, is 429 rate_limited: the per-page budget.
  WRITE-601       B's 600 writes in one window are served (400s: an empty
                  task spends a unit and writes nothing); the 601st is 429
                  rate_limited + Retry-After 60 (logged v1_write_rate_limited);
                  A's write in the same window is served, and B's GET too.

Cleanup always runs: every var set goes back to the env block's value, the
booking page, pending actions, created rows and seeded audit rows are
removed, A's outbound count is restored, and a free/busy share this run made
is revoked. It destroys nothing (no LOCAL_SMOKE_DESTROYS).
Output is the colon grammar (_smoke_lib.format_summary, skip-aware); exit 0
only when every step passed and cleanup did.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterator, Mapping
from zoneinfo import ZoneInfo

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

UTC = timezone.utc
STEPS = ("PRECHECK", "BODY-413", "QUOTAS", "MAIL-CAP", "PENDING-20", "FIND-REQUESTER", "FIND-ATTENDEE",
         "FIND-HOURLY", "READ-IP", "READ-TARGET", "WRITE-601")

# The worker's numbers (bin/test_local_limits.py pins each to worker/src or
# wrangler.toml).
MAX_BODY_BYTES = 65_536
WRITE_BUDGET = 600
READ_IP_LIMIT = 30
READ_TARGET_LIMIT = 120
MAIL_CAP = 50
PENDING_CAP = 20
FIND_HOURLY = 20
FIND_ATTENDEE_CALLS = 120
FIND_REQUESTER_CALLS = 500
QUOTA_WINDOW_DAYS = 365
RETRY_AFTER = "60"
# The Workers Rate Limiting period every limiter here uses (wrangler.toml).
PERIOD_S = 60
FIND_ACTION = "meeting_find"
FIND_READ_ACTION = "meeting_find_attendee_read"
# Addresses from the documentation ranges (RFC 5737, RFC 3849).
IPV4_RANGES = ("192.0.2.", "198.51.100.", "203.0.113.")
IPV6_SAME_64 = ("2001:db8:a:1::1", "2001:db8:a:1::2")
IPV6_OTHER_64 = "2001:db8:a:2::1"
ATTEMPTS = 10
DELAY_S = 0.5


@dataclass(frozen=True)
class Quota:
    resource: str
    limit: int
    table: str


QUOTAS = (
    Quota("tasks", 20_000, "tasks"),
    Quota("templates", 500, "task_templates"),
    Quota("projects", 500, "projects"),
    Quota("polls", 2_000, "polls"),
    Quota("feeds", 1_000, "calendar_feed_tokens"),
)


# =============================================================================
# Pure pieces (bin/test_local_limits.py)
# =============================================================================


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    """A local-only scenario: SMOKE_TARGET=local, else refuse (decision L16)."""
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit(
            "REFUSING TO RUN: limits.py is a local-only scenario (it fills quotas and spends rate limits); "
            "run it under bin/local-smoke.py --fixture near-quota, which sets SMOKE_TARGET=local."
        )


def iso_ms(t: datetime) -> str:
    """Date#toISOString(): what the worker stamps and compares."""
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.astimezone(UTC).microsecond // 1000:03d}Z"


def quota_window_start(now: datetime) -> str:
    """db/quotas.ts quotaWindowStart."""
    return iso_ms(now - timedelta(days=QUOTA_WINDOW_DAYS))


def quota_count_queries(subject: str, now: datetime) -> dict[str, tuple[str, tuple]]:
    """{resource: (SQL, params)}: the rows each quota counts for `subject`,
    with the worker's own predicate (the count inside each create's INSERT)."""
    o, w = sql_str(subject), sql_str(quota_window_start(now))
    return {
        "tasks": (f"SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = {o}", ()),
        "templates": (f"SELECT COUNT(*) AS n FROM task_templates WHERE owner_subject = {o}", ()),
        "projects": (f"SELECT COUNT(*) AS n FROM projects WHERE owner_subject = {o} "
                     f"AND json_extract(body, '$.created_at') > {w}", ()),
        "polls": (f"SELECT COUNT(*) AS n FROM polls WHERE subject = {o} AND created_at > {w}", ()),
        "feeds": (f"SELECT COUNT(*) AS n FROM calendar_feed_tokens WHERE owner_subject = {o} AND created_at > {w}", ()),
    }


def limiter_now_s(clock: Mapping) -> float:
    """The instant Miniflare's rate limiter counts on, from GET /__local/clock:
    the virtual `now_ms` (the limiter runs in the worker's isolate, whose Date
    is the virtual clock), never `now_ms - offset_ms`."""
    return int(clock["now_ms"]) / 1000.0


def window_crossed(start_s: float, end_s: float, period: float = PERIOD_S) -> bool:
    """Did the limiter clock pass a multiple of `period` between the two?"""
    return int(start_s // period) != int(end_s // period)


def burst_start_delay(now_s: float, need_s: float, period: float = PERIOD_S, lead: float = 0.3) -> float:
    """Seconds to wait so a burst needing `need_s` runs inside one fixed
    window of `period` seconds on the limiter's (virtual) clock (Miniflare's
    simulation clears every key at each multiple of the period): now, when at least
    `lead` into a window with the time left; else `lead` into the next."""
    if need_s + lead >= period:
        raise ValueError(f"a burst of {need_s} s can't fit in a {period} s window")
    pos = now_s % period
    if pos >= lead and period - pos >= need_s + lead:
        return 0.0
    if pos < lead:
        return lead - pos
    return period - pos + lead


def burst_problem(codes: list[int], limit: int) -> str | None:
    """`limit + 1` requests in one window: the first `limit` served, the
    next refused (429)."""
    if len(codes) != limit + 1:
        return f"{len(codes)} request(s) sent, expected {limit + 1}"
    early = [i + 1 for i, c in enumerate(codes[:limit]) if c == 429]
    if early:
        return f"refused before the limit: request #{early[0]} of {limit} was 429"
    if codes[limit] != 429:
        return f"request #{limit + 1} answered {codes[limit]}, expected 429 past the limit of {limit}"
    return None


def rate_limited_problem(status: int, headers: Mapping[str, str], body: Mapping) -> str | None:
    if status != 429:
        return f"answered {status}, expected 429"
    errs = []
    if (body or {}).get("error") != "rate_limited":
        errs.append(f"error {(body or {}).get('error')!r}, expected 'rate_limited'")
    got = {k.lower(): v for k, v in headers.items()}.get("retry-after")
    if got != RETRY_AFTER:
        errs.append(f"Retry-After {got!r}, expected {RETRY_AFTER!r}")
    return "; ".join(errs) or None


def quota_refusal_problem(status: int, body: Mapping, resource: str, limit: int) -> str | None:
    if status != 409:
        return f"{resource} past its quota answered {status}, expected 409"
    want = {"error": "quota_exceeded", "resource": resource, "limit": limit}
    got = {k: (body or {}).get(k) for k in want}
    if got != want:
        bad = [k for k in want if got[k] != want[k]]
        return f"{resource}'s 409 body {got} differs in {', '.join(bad)} from {want}"
    return None


def audit_seed_sql(tag: str, *, n: int, action: str, subject: str, actor: str, at: datetime) -> str:
    """`n` audit rows (ids `ls2-<tag>-<i>`, removed at cleanup) at `at`."""
    if n <= 0:
        return ""
    return (f"WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < {n}) "
            "INSERT INTO audit_log (id, subject, actor, action, table_name, source, created_at) "
            f"SELECT 'ls2-{tag}-' || i, {sql_str(subject)}, {sql_str(actor)}, {sql_str(action)}, NULL, 'api', "
            f"{sql_str(iso_ms(at))} FROM seq;")


def distinct_ipv4(n: int, skip: int = 0) -> list[str]:
    out = []
    for k in range(skip, skip + n):
        prefix = IPV4_RANGES[k // 254]
        out.append(f"{prefix}{k % 254 + 1}")
    return out


def summary_lines(results: list[StepResult], labels: list[str]) -> list[str]:
    return _smoke_lib.format_summary(results, labels, skip_aware=True)


def exit_code(results: list[StepResult], labels: list[str], cleanup_errors: list[str]) -> int:
    if cleanup_errors or len(results) != len(labels) or not all(r.passed for r in results):
        return 1
    return 0


def _messages(text: str) -> Iterator[list]:
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        for log in (rec.get("logs") or []) if isinstance(rec, dict) else []:
            msg = log.get("message") if isinstance(log, dict) else None
            if isinstance(msg, list) and msg:
                yield msg


def logged(text: str, event: str) -> list[dict]:
    return [m[1] if len(m) > 1 and isinstance(m[1], dict) else {} for m in _messages(text) if m[0] == event]


# =============================================================================
# The scenario
# =============================================================================


@dataclass(frozen=True)
class Who:
    email: str
    client_id: str
    sched: SchedulerClient


@dataclass
class Cleanup:
    flags: set[str] = field(default_factory=set)
    sql: list[str] = field(default_factory=list)
    mail_count: tuple[str, int | None] | None = None   # (utc day, the count before, None: no row)
    share_granted: bool = False


class Limits:
    def __init__(self, provider: str, environ: Mapping[str, str], *, d1, http: httpx.Client,
                 set_flags: Callable[..., dict] = _smoke_lib.set_local_flags, sleep: Callable[[float], None] = time.sleep):
        self.provider = provider
        self.url = environ["SCHEDULER_URL"].rstrip("/")
        self.upstream = _smoke_lib.local_upstream_origin(environ)
        self.d1 = d1
        self.http = http
        self.set_flags = set_flags
        self.sleep = sleep

        def who(prefix: str) -> Who:
            email = environ[f"{prefix}_EXPECTED_EMAIL"]
            client = environ.get(f"{prefix}_CLIENT_ID", "smoke-cli")
            return Who(email, client, SchedulerClient(Identity(self.url, environ[f"{prefix}_BEARER"],
                                                               environ[f"{prefix}_REFRESH"], email, client)))

        self.a, self.b = who("A"), who("B")
        if self.a.email.casefold() == self.b.email.casefold():
            raise SystemExit("REFUSING TO RUN: A and B must be two different accounts.")
        cast = json.loads((REPO / "worker" / "local" / "cast.json").read_text())[provider]
        self.invitees: list[str] = list(cast["invitees"])
        self.tag = uuid.uuid4().hex[:8]
        self.c = Cleanup()
        self.slug = f"ls2-{self.tag}"
        self.page_published = False
        self.pending_ids: list[str] = []
        self._tz: str | None = None

    # -- plumbing ------------------------------------------------------------------

    def close(self) -> None:
        for w in (self.a, self.b):
            w.sched.close()

    def now(self) -> datetime:
        return datetime.now(UTC)

    def since_ms(self) -> int:
        return int(self.now().timestamp() * 1000)

    def api(self, w: Who, method: str, path: str, **kw) -> tuple[int, dict, httpx.Response]:
        r = w.sched.request(method, path, **kw)
        return r.status_code, _smoke_lib.safe_json_body(r), r

    def raw(self, method: str, path: str, bearer: str | None, **kw) -> httpx.Response:
        headers = dict(kw.pop("headers", None) or {})
        if bearer:
            headers["Authorization"] = f"Bearer {bearer}"
        return self.http.request(method, f"{self.url}{path}", headers=headers, **kw)

    def n(self, sql: str) -> int:
        return int(self.d1.query(sql)[0]["n"])

    def counts(self) -> dict[str, int]:
        """Every quota's count in one D1 call (each wrangler call costs ~1 s)."""
        queries = quota_count_queries(self.a.email, self.now())
        row = self.d1.query("SELECT " + ", ".join(f"({sql}) AS {r}" for r, (sql, _) in queries.items()))[0]
        return {r: int(row[r]) for r in queries}

    def tz(self) -> str:
        if self._tz is None:
            self._tz = _smoke_lib.whoami_home_tz(self.a.sched) or "UTC"
        return self._tz

    def limiter_s(self) -> float:
        """The clock Miniflare's rate limiter counts on: the stack's virtual
        clock (the limiter runs in the worker's isolate)."""
        return limiter_now_s(_local_clock.fetch_clock(self.url))

    def at_window_start(self, need_s: float) -> float:
        """Waits for room in one limiter window; returns the clock at the start."""
        self.sleep(burst_start_delay(self.limiter_s(), need_s))
        return self.limiter_s()

    def same_window(self, start_s: float, what: str) -> None:
        """Fails loudly when a burst straddled a limiter window (its budget
        would have refilled mid-burst), naming that rather than a limit."""
        end_s = self.limiter_s()
        if window_crossed(start_s, end_s):
            raise AssertionError(
                f"{what} crossed a {PERIOD_S} s rate-limit window on the virtual clock "
                f"({start_s:.1f} -> {end_s:.1f}): the budget refilled mid-burst, so the result proves nothing")

    def outbox_to(self, address: str, since_ms: int) -> list[dict]:
        r = self.http.get(f"{self.upstream}/__fake/outbox", params={"source": "mail"})
        assert r.status_code == 200, f"GET /__fake/outbox: {r.status_code} {r.text[:200]}"
        want = address.casefold()
        return [m for m in (r.json().get("outboxes") or {}).get("mail") or []
                if int(m.get("sentAtMs") or 0) >= since_ms
                and want in {(a.get("address") or "").casefold() for a in m.get("to") or []}]

    def flags(self, changes: Mapping[str, str | None]) -> None:
        self.c.flags |= {k for k, v in changes.items() if v is not None}
        self.set_flags(changes)
        for k, v in changes.items():
            if v is None:
                self.c.flags.discard(k)

    def _eventually(self, check: Callable[[], str | None]) -> str | None:
        problem = None
        for i in range(ATTEMPTS):
            problem = check()
            if problem is None:
                return None
            if i + 1 < ATTEMPTS:
                self.sleep(DELAY_S)
        return problem

    def poll_body(self, title: str, invitees: list[str]) -> dict:
        now = self.now()
        start = (now + timedelta(days=2)).astimezone(ZoneInfo(self.tz())).date()
        return {
            "title": title, "invitees": [{"email": e, "name": e.split("@")[0]} for e in invitees],
            "durationMin": 30, "rangeStart": start.isoformat(), "rangeEnd": (start + timedelta(days=4)).isoformat(),
            "deadlineUtc": iso_ms(now + timedelta(hours=30)), "location": {"kind": "phone", "detail": "+61 4 0000 0000"},
            "guestLink": False,
        }

    def forget_poll(self, poll_id: str) -> None:
        self.d1.execute(f"DELETE FROM poll_invitees WHERE poll_id = {sql_str(poll_id)}; "
                        f"DELETE FROM polls WHERE id = {sql_str(poll_id)}")

    # -- PRECHECK ------------------------------------------------------------------

    def precheck(self) -> None:
        for w in (self.a, self.b):
            code, body, _ = self.api(w, "GET", "/v1/whoami")
            assert code == 200 and str(body.get("email", "")).casefold() == w.email.casefold(), \
                f"whoami {w.email}: {code} {body}"
        got = self.counts()
        want = {q.resource: q.limit - 1 for q in QUOTAS}
        assert got == want, (f"A ({self.a.email}) is not one row short of every quota: {got}, expected {want}. "
                             "Run limits.py from the near-quota fixture (bin/local-smoke.py --fixture near-quota).")
        vars_ = _smoke_lib.fetch_local_vars(environ={**os.environ})
        off = {k: "true" for k in ("BOOKING_PAGE_ENABLED", "MEETING_POLL_ENABLED", "MEETING_FIND_ENABLED",
                                   "CALENDAR_FEED_ENABLED") if vars_.get(k) != "true"}
        if off:
            self.flags(off)

    # -- BODY-413 ------------------------------------------------------------------

    def _body_413(self, what: str, r: httpx.Response) -> str | None:
        body = _smoke_lib.safe_json_body(r)
        if r.status_code != 413 or body != {"error": "body_too_large", "max_bytes": MAX_BODY_BYTES}:
            return f"{what}: {r.status_code} {body}, expected 413 {{error: body_too_large, max_bytes: {MAX_BODY_BYTES}}}"
        return None

    def body_413(self) -> None:
        over = b"{" + b" " * (MAX_BODY_BYTES - 1) + b"}"
        exact = b"{" + b" " * (MAX_BODY_BYTES - 2) + b"}"
        before = self.counts()["tasks"]
        bearer = self.a.sched.bearer
        problems = []

        def fresh(method: str, *, bearer: str | None, content, headers: dict | None = None) -> httpx.Response:
            # A refused body is left unread on the connection: one client each.
            h = {"Content-Type": "application/json", **(headers or {})}
            if bearer:
                h["Authorization"] = f"Bearer {bearer}"
            with httpx.Client(timeout=30.0) as c:
                return c.request(method, f"{self.url}/v1/tasks", headers=h, content=content)

        def chunks() -> Iterator[bytes]:
            for i in range(0, len(over), 8192):
                yield over[i:i + 8192]

        problems.append(self._body_413("65,537 bytes with A's bearer", fresh("POST", bearer=bearer, content=over)))
        problems.append(self._body_413("65,537 bytes with no bearer (the cap runs before auth)",
                                       fresh("POST", bearer=None, content=over)))
        r = fresh("POST", bearer=bearer, content=chunks())
        problems.append(self._body_413("65,537 bytes chunked, no content-length", r))
        r = fresh("POST", bearer=bearer, content=exact)
        if r.status_code != 400:
            problems.append(f"exactly {MAX_BODY_BYTES:,} bytes: {r.status_code}, expected 400 (validation, under the cap)")
        after = self.counts()["tasks"]
        if after != before:
            problems.append(f"A's task count moved {before} -> {after}")
        problems = [p for p in problems if p]
        assert not problems, "; ".join(problems)

    # -- QUOTAS --------------------------------------------------------------------

    def _create(self, q: Quota, i: int) -> tuple[int, dict]:
        name = f"ls2 {self.tag} {q.resource} {i}"
        if q.resource == "tasks":
            day = (self.now() + timedelta(days=1)).astimezone(ZoneInfo(self.tz())).date().isoformat()
            body = {"title": name, "context": "deep", "priority": 50, "earliest_start": f"{day}T00:00",
                    "deadline": None, "preferred_windows": [], "dependencies": [], "pinned_at": None,
                    "duration_minutes": 30, "source": {"kind": "mcp", "external_id": f"ls2-{self.tag}-{i}"},
                    "status": "pending"}
            code, out, _ = self.api(self.a, "POST", "/v1/tasks", json=body)
        elif q.resource == "templates":
            code, out, _ = self.api(self.a, "POST", "/v1/templates", json={
                "title": name, "context": "deep", "rrule": "FREQ=WEEKLY;BYDAY=MO", "duration_minutes": 30,
                "active_from": "2099-01-01"})
        elif q.resource == "projects":
            code, out, _ = self.api(self.a, "POST", "/v1/projects", json={"title": name})
        elif q.resource == "polls":
            code, out, _ = self.api(self.a, "POST", "/v1/polls", json=self.poll_body(name, self.invitees[:1]))
        else:
            code, out, _ = self.api(self.a, "POST", "/v1/calendar-feeds", json={"label": f"ls2-{self.tag}-{i}"})
        return code, out

    def _forget(self, q: Quota, row_id: str, body: dict) -> None:
        if q.resource == "tasks":
            code, out, _ = self.api(self.a, "DELETE", f"/v1/tasks/{row_id}")
        elif q.resource == "templates":
            code, out, _ = self.api(self.a, "DELETE", f"/v1/templates/{row_id}")
        elif q.resource == "projects":
            self.d1.execute(f"DELETE FROM projects WHERE id = {sql_str(row_id)}")
            return
        elif q.resource == "polls":
            self.forget_poll(row_id)
            return
        else:
            # Deleting a feed through the API only revokes it, and a revoked
            # row still counts: the row (and its staged reveal) goes from D1.
            self.d1.execute(self._forget_sql(q, row_id))
            return
        assert code in (200, 204), f"removing the {q.resource} row {row_id}: {code} {out}"

    def quotas(self) -> None:
        problems = []
        for q in QUOTAS:
            code, body = self._create(q, 1)
            if code not in (200, 201) or not body.get("id"):
                problems.append(f"{q.resource}: the last slot ({q.limit:,}th row) answered {code} {body}")
                continue
            row_id = str(body["id"])
            self.c.sql.append(self._forget_sql(q, row_id))
            try:
                code2, body2 = self._create(q, 2)
                problems.append(quota_refusal_problem(code2, body2, q.resource, q.limit))
                if code2 in (200, 201) and body2.get("id"):
                    self._forget(q, str(body2["id"]), body2)
                got = self.counts()[q.resource]
                if got != q.limit:
                    problems.append(f"{q.resource}: {got:,} rows after the refusal, expected {q.limit:,}")
            finally:
                self._forget(q, row_id, body)
                self.c.sql.pop()
        got = self.counts()
        if got != {q.resource: q.limit - 1 for q in QUOTAS}:
            problems.append(f"the created rows weren't all removed: {got}")
        problems = [p for p in problems if p]
        assert not problems, "; ".join(problems)

    def _forget_sql(self, q: Quota, row_id: str) -> str:
        rid = sql_str(row_id)
        if q.resource == "polls":
            return f"DELETE FROM poll_invitees WHERE poll_id = {rid}; DELETE FROM polls WHERE id = {rid}"
        if q.resource == "feeds":
            return (f"DELETE FROM calendar_feed_reveals WHERE feed_id = {rid}; "
                    f"DELETE FROM calendar_feed_tokens WHERE id = {rid}")
        return f"DELETE FROM {q.table} WHERE id = {rid}"

    # -- MAIL-CAP ------------------------------------------------------------------

    def _mail_count(self, day: str) -> int | None:
        rows = self.d1.query(f"SELECT count FROM outbound_mail_counts WHERE subject = {sql_str(self.a.email)} "
                             f"AND utc_day = {sql_str(day)}")
        return int(rows[0]["count"]) if rows else None

    def _set_mail_count(self, day: str, n: int) -> None:
        self.d1.execute("INSERT INTO outbound_mail_counts (subject, utc_day, count) "
                        f"VALUES ({sql_str(self.a.email)}, {sql_str(day)}, {n}) "
                        "ON CONFLICT (subject, utc_day) DO UPDATE SET count = excluded.count")

    def mail_cap(self) -> None:
        day = iso_ms(self.now())[:10]
        if self.c.mail_count is None:
            self.c.mail_count = (day, self._mail_count(day))
        pair = self.invitees[:2]
        polls_before = self.counts()["polls"]
        invitees_before = self.n("SELECT COUNT(*) AS n FROM poll_invitees")
        self._set_mail_count(day, MAIL_CAP - 1)
        since = self.since_ms()
        code, body, _ = self.api(self.a, "POST", "/v1/polls", json=self.poll_body(f"ls2 {self.tag} capped", pair))
        problems = []
        if code != 429 or body.get("error") != "mail_cap_exceeded":
            problems.append(f"a poll for 2 invitees at {MAIL_CAP - 1}/{MAIL_CAP}: {code} {body}, "
                            "expected 429 mail_cap_exceeded")
            if code in (200, 201) and body.get("id"):
                self.forget_poll(str(body["id"]))
        if self.counts()["polls"] != polls_before:
            problems.append("the refused poll was written")
        if self.n("SELECT COUNT(*) AS n FROM poll_invitees") != invitees_before:
            problems.append("the refused poll's invitees were written")
        if self._mail_count(day) != MAIL_CAP - 1:
            problems.append(f"the refused poll moved the count to {self._mail_count(day)}")
        mailed = [e for e in pair if self.outbox_to(e, since)]
        if mailed:
            problems.append(f"the refused poll mailed {mailed}")
        assert not problems, "; ".join(problems)
        # At 48 the same two fit exactly.
        self._set_mail_count(day, MAIL_CAP - 2)
        code, body, _ = self.api(self.a, "POST", "/v1/polls", json=self.poll_body(f"ls2 {self.tag} fits", pair))
        if code == 201 and body.get("id"):
            self.forget_poll(str(body["id"]))
        assert code == 201, f"a poll for 2 invitees at {MAIL_CAP - 2}/{MAIL_CAP}: {code} {body}, expected 201"
        got = self._mail_count(day)
        assert got == MAIL_CAP, f"after the poll that fits, A's count is {got}, expected exactly {MAIL_CAP}"

    # -- PENDING-20 ----------------------------------------------------------------

    def _live_pending(self) -> int:
        return self.n("SELECT COUNT(*) AS n FROM pending_actions WHERE owner_subject = "
                      f"{sql_str(self.a.email)} AND consumed_at IS NULL AND expires_at > {sql_str(iso_ms(self.now()))}")

    def _publish(self, i: int) -> tuple[int, dict]:
        code, body, _ = self.api(self.a, "PUT", "/v1/booking-page",
                                 json={"enabled": True, "slug": f"ls2-{self.tag}-pa-{i}"})
        if body.get("action_id"):
            self.pending_ids.append(str(body["action_id"]))
        return code, body

    def pending_20(self) -> None:
        self.flags({"AGENT_CONFIRM_CLIENT_IDS": self.a.client_id})
        start = self._live_pending()
        assert start < PENDING_CAP, f"A already has {start} live pending actions"
        problems = []
        first = None
        for i in range(1, PENDING_CAP - start + 1):
            code, body = self._publish(i)
            if code != 202 or body.get("status") != "awaiting_confirmation":
                problems.append(f"publish #{i}: {code} {body}, expected 202 awaiting_confirmation")
                break
            first = first or body.get("action_id")
        assert not problems, "; ".join(problems)
        if len(set(self.pending_ids)) != PENDING_CAP - start:
            problems.append(f"{len(set(self.pending_ids))} distinct action ids for {PENDING_CAP - start} publishes")
        code, body = self._publish(1)
        if code != 202 or body.get("action_id") != first:
            problems.append(f"the first publish again: {code} {body}, expected its own 202 ({first})")
        live = self._live_pending()
        if live != PENDING_CAP:
            problems.append(f"{live} live pending actions after the repeat, expected {PENDING_CAP}")
        code, body = self._publish(PENDING_CAP + 1)
        if code != 429 or body.get("error") != "too_many_pending_actions":
            problems.append(f"publish #{PENDING_CAP + 1}: {code} {body}, expected 429 too_many_pending_actions")
        if self._live_pending() != PENDING_CAP:
            problems.append(f"the refused publish stored a row ({self._live_pending()} live)")
        if self.n(f"SELECT COUNT(*) AS n FROM config_booking_page WHERE owner_subject = {sql_str(self.a.email)}"):
            problems.append("a deferred publish changed A's booking page")
        self.flags({"AGENT_CONFIRM_CLIENT_IDS": None})
        self._drop_pending()
        assert not problems, "; ".join(problems)

    def _drop_pending(self) -> None:
        if self.pending_ids:
            ids = ",".join(sql_str(i) for i in set(self.pending_ids))
            self.d1.execute(f"DELETE FROM pending_actions WHERE id IN ({ids})")
            self.pending_ids = []

    # -- FIND-* --------------------------------------------------------------------

    def _window(self) -> dict:
        tz = ZoneInfo(self.tz())
        day = (self.now() + timedelta(days=1)).astimezone(tz).date()
        start = datetime(day.year, day.month, day.day, 9, 0, tzinfo=tz)
        return {"start": start.isoformat(), "end": (start + timedelta(hours=8)).isoformat()}

    def find(self) -> tuple[int, dict, httpx.Response]:
        return self.api(self.a, "POST", "/v1/meeting-find",
                        json={"attendees": [self.b.email], "durationMinutes": 30, "window": self._window()})

    def _audit(self, column: str, who: str, action: str) -> int:
        since = sql_str(iso_ms(self.now() - timedelta(hours=1)))
        return self.n(f"SELECT COUNT(*) AS n FROM audit_log WHERE {column} = {sql_str(who)} "
                      f"AND action = {sql_str(action)} AND created_at >= {since}")

    def _seed_audit(self, n: int, *, action: str, subject: str, actor: str) -> None:
        sql = audit_seed_sql(f"{self.tag}-{uuid.uuid4().hex[:6]}", n=n, action=action, subject=subject, actor=actor,
                             at=self.now() - timedelta(minutes=5))
        if sql:
            self.d1.execute(sql)

    def _drop_seeded_audit(self) -> None:
        self.d1.execute(f"DELETE FROM audit_log WHERE id LIKE 'ls2-{self.tag}-%'")

    def _ensure_b_readable(self) -> None:
        """B's free/busy readable from A's credential, as meeting-find-smoke
        does it: granted (freeBusyReader) when it isn't, revoked at cleanup."""
        win = self._window()
        ca = _smoke_lib.make_calendar_client(self.a.sched, self.provider)
        try:
            if _readable(ca.query_freebusy([self.b.email], win["start"], win["end"]), self.b.email):
                return
            cb = _smoke_lib.make_calendar_client(self.b.sched, self.provider)
            try:
                self.c.share_granted = True
                cb.set_visibility(self.a.email, "freeBusyReader", "B")
            finally:
                cb.close()
            problem = self._eventually(lambda: None if _readable(
                ca.query_freebusy([self.b.email], win["start"], win["end"]), self.b.email)
                else "B's free/busy is still unreadable from A after the share")
            assert problem is None, problem
        finally:
            ca.close()

    def find_requester(self) -> None:
        self._ensure_b_readable()
        other = f"ls2-requester-{self.tag}@example.test"
        self._seed_audit(FIND_REQUESTER_CALLS - 1 - self._audit("actor", self.a.email, FIND_READ_ACTION),
                         action=FIND_READ_ACTION, subject=other, actor=self.a.email)
        code, body, r = self.find()
        assert code == 200, (f"a find at {FIND_REQUESTER_CALLS - 1} attendee calls this hour: {code} {body}, "
                             "expected 200")
        self._seed_audit(FIND_REQUESTER_CALLS - self._audit("actor", self.a.email, FIND_READ_ACTION),
                         action=FIND_READ_ACTION, subject=other, actor=self.a.email)
        code, body, r = self.find()
        problem = rate_limited_problem(code, r.headers, body)
        assert problem is None, f"a find at {FIND_REQUESTER_CALLS} attendee calls this hour: {problem} ({body})"
        self._drop_seeded_audit()

    def find_attendee(self) -> None:
        other = f"ls2-other-{self.tag}@example.test"
        self._seed_audit(FIND_ATTENDEE_CALLS - 1 - self._audit("subject", self.b.email, FIND_READ_ACTION),
                         action=FIND_READ_ACTION, subject=self.b.email, actor=other)
        code, body, _ = self.find()
        assert code == 200, f"a find with B at {FIND_ATTENDEE_CALLS - 1} calls: {code} {body}"
        limited = [str(e).casefold() for e in body.get("limited") or []]
        assert self.b.email.casefold() not in limited, \
            f"B is limited at {FIND_ATTENDEE_CALLS - 1} calls this hour (limited: {limited})"
        self._seed_audit(FIND_ATTENDEE_CALLS - self._audit("subject", self.b.email, FIND_READ_ACTION),
                         action=FIND_READ_ACTION, subject=self.b.email, actor=other)
        code, body, _ = self.find()
        assert code == 200, f"a find with B at {FIND_ATTENDEE_CALLS} calls: {code} {body}"
        limited = [str(e).casefold() for e in body.get("limited") or []]
        assert self.b.email.casefold() in limited, \
            f"B is not limited at {FIND_ATTENDEE_CALLS} calls this hour (limited: {limited})"
        assert self.a.email.casefold() not in limited, f"A is limited too: {limited}"
        self._drop_seeded_audit()

    def find_hourly(self) -> None:
        self._seed_audit(FIND_HOURLY - 1 - self._audit("actor", self.a.email, FIND_ACTION),
                         action=FIND_ACTION, subject=self.a.email, actor=self.a.email)
        code, body, _ = self.find()
        assert code == 200, f"find #{FIND_HOURLY} this hour: {code} {body}, expected 200"
        n = self._audit("actor", self.a.email, FIND_ACTION)
        assert n == FIND_HOURLY, f"{n} meeting_find rows after find #{FIND_HOURLY}, expected {FIND_HOURLY}"
        code, body, r = self.find()
        problem = rate_limited_problem(code, r.headers, body)
        assert problem is None, f"find #{FIND_HOURLY + 1} this hour: {problem} ({body})"
        n = self._audit("actor", self.a.email, FIND_ACTION)
        assert n == FIND_HOURLY, f"the refused find wrote an audit row ({n} meeting_find rows)"
        self._drop_seeded_audit()

    # -- READ-* --------------------------------------------------------------------

    def _publish_page(self) -> None:
        if self.page_published:
            return
        self.page_published = True
        code, body, _ = self.api(self.a, "PUT", "/v1/booking-page", json={"enabled": True, "slug": self.slug})
        assert code == 200, f"A's booking page: {code} {body}"

    def slots(self, ip: str) -> httpx.Response:
        return self.http.get(f"{self.url}/book/{self.slug}/slots", params={"duration": 30},
                             headers={"CF-Connecting-IP": ip})

    def read_ip(self) -> None:
        self._publish_page()
        ips = distinct_ipv4(2, skip=500)
        start = self.at_window_start(need_s=20)
        codes = [self.slots(ips[0]).status_code for _ in range(READ_IP_LIMIT)]
        last = self.slots(ips[0])
        other = self.slots(ips[1])
        v6 = [self.slots(IPV6_SAME_64[0]).status_code for _ in range(READ_IP_LIMIT)]
        v6_same = self.slots(IPV6_SAME_64[1])
        v6_other = self.slots(IPV6_OTHER_64)
        self.same_window(start, "READ-IP's reads")
        problems = []
        if codes != [200] * READ_IP_LIMIT:
            problems.append(f"the first {READ_IP_LIMIT} reads from {ips[0]}: {sorted(set(codes))}, expected all 200")
        p = rate_limited_problem(last.status_code, last.headers, _smoke_lib.safe_json_body(last))
        if p:
            problems.append(f"read #{READ_IP_LIMIT + 1} from {ips[0]}: {p}")
        if other.status_code != 200:
            problems.append(f"another address ({ips[1]}) in the same window: {other.status_code}, expected 200")
        if v6 != [200] * READ_IP_LIMIT:
            problems.append(f"the first {READ_IP_LIMIT} reads from {IPV6_SAME_64[0]}: {sorted(set(v6))}")
        p = rate_limited_problem(v6_same.status_code, v6_same.headers, _smoke_lib.safe_json_body(v6_same))
        if p:
            problems.append(f"{IPV6_SAME_64[1]}, in the same /64: {p}")
        if v6_other.status_code != 200:
            problems.append(f"{IPV6_OTHER_64}, another /64: {v6_other.status_code}, expected 200")
        assert not problems, "; ".join(problems)

    def read_target(self) -> None:
        self._publish_page()
        self.flags({"PUBLIC_READ_CACHE_TTL_SECONDS": "0"})
        ips = distinct_ipv4(READ_TARGET_LIMIT + 1, skip=0)
        start = self.at_window_start(need_s=40)
        codes = [self.slots(ip).status_code for ip in ips]
        problem = burst_problem(codes, READ_TARGET_LIMIT)
        last = self.slots(distinct_ipv4(1, skip=READ_TARGET_LIMIT + 1)[0])
        self.same_window(start, "READ-TARGET's reads")
        self.flags({"PUBLIC_READ_CACHE_TTL_SECONDS": None})
        assert problem is None, f"{READ_TARGET_LIMIT + 1} uncached reads of one page from as many addresses: {problem}"
        p = rate_limited_problem(last.status_code, last.headers, _smoke_lib.safe_json_body(last))
        assert p is None, f"a further read from a fresh address: {p}"

    # -- WRITE-601 -----------------------------------------------------------------

    def write_601(self) -> None:
        tail = _smoke_lib.LocalLogTail(keep=False)
        tail.start()
        try:
            b_tasks = self.n(f"SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = {sql_str(self.b.email)}")
            b_bearer, a_bearer = self.b.sched.bearer, self.a.sched.bearer
            start = self.at_window_start(need_s=20)
            rs = [self.raw("POST", "/v1/tasks", b_bearer, json={}) for _ in range(WRITE_BUDGET + 1)]
            a_write = self.raw("POST", "/v1/tasks", a_bearer, json={})
            b_read = self.raw("GET", "/v1/whoami", b_bearer)
            self.same_window(start, "WRITE-601's writes")
            codes = [r.status_code for r in rs]
            problems = [burst_problem(codes, WRITE_BUDGET)]
            served = {c for c in codes[:WRITE_BUDGET]}
            if served - {400}:
                problems.append(f"B's served writes answered {sorted(served)}, expected 400 (an empty task)")
            last = rs[-1]
            p = rate_limited_problem(last.status_code, last.headers, _smoke_lib.safe_json_body(last))
            if p:
                problems.append(f"B's write #{WRITE_BUDGET + 1}: {p}")
            if a_write.status_code != 400:
                problems.append(f"A's write in B's spent window: {a_write.status_code}, expected 400 (its own budget)")
            if b_read.status_code != 200:
                problems.append(f"B's GET in its spent window: {b_read.status_code}, expected 200 (reads don't spend)")
            if self.n(f"SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = {sql_str(self.b.email)}") != b_tasks:
                problems.append("B's refused or invalid writes created a task")

            def logged_once() -> str | None:
                ops = [m.get("op") for m in logged(tail.read(), "v1_write_rate_limited")]
                return None if "createTask" in ops else f"no v1_write_rate_limited {{op: createTask}} logged ({ops})"

            problems.append(self._eventually(logged_once))
        finally:
            tail.stop()
        problems = [p for p in problems if p]
        assert not problems, "; ".join(problems)

    # -- cleanup -------------------------------------------------------------------

    def cleanup(self) -> list[str]:
        errors = []

        def attempt(what: str, fn: Callable[[], None]) -> None:
            try:
                fn()
            except Exception as e:  # noqa: BLE001 - reported, never raised
                errors.append(f"{what}: {e}")

        if self.c.flags:
            attempt("dropping the scenario's vars", lambda: self.flags({k: None for k in sorted(self.c.flags)}))
        if self.page_published:
            attempt("removing A's booking page", lambda: self.d1.execute(
                f"DELETE FROM config_booking_page WHERE owner_subject = {sql_str(self.a.email)}"))
        attempt("removing the pending actions", self._drop_pending)
        attempt("removing the seeded audit rows", self._drop_seeded_audit)
        for sql in self.c.sql:
            attempt("removing a created row", lambda sql=sql: self.d1.execute(sql))
        if self.c.mail_count is not None:
            day, before = self.c.mail_count
            attempt("restoring A's outbound mail count", lambda: self.d1.execute(
                f"DELETE FROM outbound_mail_counts WHERE subject = {sql_str(self.a.email)} AND utc_day = {sql_str(day)}"
                if before is None else
                f"UPDATE outbound_mail_counts SET count = {before} WHERE subject = {sql_str(self.a.email)} "
                f"AND utc_day = {sql_str(day)}"))
        if self.c.share_granted:
            def revoke() -> None:
                cb = _smoke_lib.make_calendar_client(self.b.sched, self.provider)
                try:
                    cb.set_visibility(self.a.email, "none", "B")
                finally:
                    cb.close()
            attempt("revoking B's free/busy share with A", revoke)
        return errors

    def steps(self) -> list[Step]:
        return [Step(label, "", fn) for label, fn in zip(STEPS, (
            self.precheck, self.body_413, self.quotas, self.mail_cap, self.pending_20, self.find_requester,
            self.find_attendee, self.find_hourly, self.read_ip, self.read_target, self.write_601))]


def _readable(calendars: dict, email: str) -> bool:
    entry = calendars.get(email)
    if entry is None:
        entry = next((v for k, v in calendars.items() if k.lower() == email.lower()), None)
    return entry is not None and not entry.get("errors")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Local-only scenario LS2: the request limits (SMOKE_TARGET=local only).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS), default="google",
                   help="the provider A and B are signed in under (the stack's)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    require_local_target()
    http = httpx.Client(timeout=60.0)
    scenario = Limits(args.provider, os.environ, d1=_smoke_lib.DevD1(repo_root=REPO), http=http)
    print(f"limits: A={scenario.a.email} B={scenario.b.email} provider={args.provider} url={scenario.url}",
          file=sys.stderr)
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
