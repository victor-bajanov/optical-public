#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Local-only scenario LS1: many accounts (plan
internal design notes, "Local-only scenarios").

No live twin: it needs more accounts than any live environment has. It
refuses every target but SMOKE_TARGET=local and starts from the `crowd`
fixture (bin/fixtures/local/crowd.toml): the standard cast plus 19 crowd
accounts per provider in the fake, seven of them Optical users, with the
calendar sharing the delegation steps act through.

  uv run bin/local-smoke.py --provider both --fixture crowd "many-accounts.py --provider {provider}"

  CROWD             the crowd's seven Optical members sign in again
                    (headless, bin/_local_crowd.py) and each whoami is
                    theirs; the twelve calendar-only addresses have no users
                    row.
  ISOLATION         ten users (A, B, C and the seven), one task each: for
                    every ordered pair (90) the other's task is 404 to GET,
                    PATCH and DELETE, each user's list holds only their own,
                    and naming the other in Optical-On-Behalf-Of is 403
                    not_authorised_for_owner, a list and a PATCH of their
                    task alike (free/busy sharing is not delegation); every
                    task row is unchanged after (D1, before and after).
  FIND-8            A finds a time with eight attendees (the cap): B, C and
                    two crowd users (kind optical, each priced) and four
                    calendar-only addresses (kind calendar_only, not_member).
  FIND-9            a ninth attendee: 400 too_many_attendees, refused before
                    any read (no meeting_find or attendee-read audit row).
  POLL-12           A's poll with twelve invitees (nine Optical, three
                    calendar-only), two answering hidden, and the guest link:
                    twelve distinct personal links mailed, a guest joins and
                    gets the thirteenth; with everyone in the poll stays open
                    (the guest link waits); no hidden name in another
                    invitee's grid, which does name every visible invitee
                    and the guest (the positive control); bookBest books a painted cell with every
                    visible invitee and the guest on the event, never a
                    hidden one, who gets a private notice instead.
  ACT-FOR-5         one delegate acts for five never-signed-in principals:
                    each first request bootstraps its pair (200,
                    Optical-Acting-For); listActAs lists all five active on
                    the delegated transport; no header is 400 owner_required
                    naming them; a task created for one principal is theirs
                    alone, audited acted_for.
  THREE-DELEGATES   three delegates of one never-signed-in principal enrol
                    in the order E2, E3, E1 (so the oldest is not the
                    first by name): the principal's push channel is armed
                    with the first, E2.
  TRANSPORT         E2's sharing is withdrawn at the provider (the
                    principal's own token, from the fake); the daily pass
                    flips E2's pair to access_lost and releases its channel,
                    and the renewal re-arms it through the OLDEST usable
                    pair: E3, not E1.
  BOOK-RACE         eight bookers, each from its own address, claim one slot
                    of B's booking page at the same instant (last-byte sync;
                    the fake holds B's availability reads until a decoy
                    claim on another day and all eight are reading, and the
                    decoy takes the held group's lead, so the eight reach
                    the INSERT on a free slot together): exactly
                    one 201, seven 409 slot_unavailable, one live row, one
                    event.

Cleanup always runs and puts back everything the run changed (the withdrawn
sharing re-seeded, events deleted with their attendees' copies, D1 rows no
API deletes removed directly), so local-smoke's cleanup diff is empty.
Output is the colon grammar (_smoke_lib.format_summary, skip-aware); exit 0
only when every step passed and cleanup did.
"""
from __future__ import annotations

import argparse
import html
import http.client
import importlib.util
import json
import os
import re
import sys
import time
import urllib.parse
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Mapping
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
_local_crowd = _load("_local_crowd", BIN / "_local_crowd.py")
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
sql_str = _smoke_lib.sql_str

# Nothing is destroyed: every change is put back at cleanup.
LOCAL_SMOKE_DESTROYS = ()

LABELS = ("CROWD", "ISOLATION", "FIND-8", "FIND-9", "POLL-12", "ACT-FOR-5", "THREE-DELEGATES", "TRANSPORT",
          "BOOK-RACE")
TITLE = "[ls1]"
UTC = timezone.utc
CLEANUP_CRON = "0 4 * * *"
BOOKERS = 8
# BOOK-RACE (book_race): how far the decoy claim leads the eight, so its
# availability read is the first the fake holds; the held group (the decoy and
# the eight); and the longest the fake holds it (calendar-mocks hold_until_n).
DECOY_LEAD_S = 0.2
RACE_GROUP = BOOKERS + 1
RACE_HOLD_MS = 5000
DUMMY_TURNSTILE_TOKEN = "XXXX.DUMMY.TOKEN.XXXX"
ON_BEHALF = "Optical-On-Behalf-Of"
ACTING_FOR = "Optical-Acting-For"
WAIT_S = 30.0
CRON_TRIES = 4
_POLL_LINK = re.compile(r"https?://[^\s\"'<>]+/poll/[A-Za-z0-9_-]+\?t=[^\s\"'<>]+")


# =============================================================================
# Pure pieces (bin/test_many_accounts.py)
# =============================================================================


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    """A local-only scenario: SMOKE_TARGET=local, else refuse (decision L16)."""
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit(
            "REFUSING TO RUN: many-accounts.py is a local-only scenario (it needs the crowd fixture's "
            "accounts); run it under bin/local-smoke.py --fixture crowd, which sets SMOKE_TARGET=local.")


def ordered_pairs(users: Iterable[str]) -> list[tuple[str, str]]:
    us = list(users)
    return [(a, b) for a in us for b in us if a != b]


def find_kind_errors(option: Mapping, *, requester: str, optical: set[str], calendar_only: set[str]) -> list[str]:
    """What's wrong with one find option's attendees: the requester an
    optical requester, each of `optical` an optical attendee, each of
    `calendar_only` calendar_only (not_member), and nobody else."""
    errs = []
    got = {str(a.get("email", "")).casefold(): a for a in option.get("attendees") or []}
    want = {requester.casefold(): ("optical", "requester")}
    want.update({a.casefold(): ("optical", "attendee") for a in optical})
    want.update({a.casefold(): ("calendar_only", "not_member") for a in calendar_only})
    for email, (kind, detail) in sorted(want.items()):
        a = got.get(email)
        if a is None:
            errs.append(f"{email} missing from the option")
            continue
        have = (a.get("kind"), a.get("role") if kind == "optical" else a.get("reason"))
        if have != (kind, detail):
            errs.append(f"{email} is {have}, expected {(kind, detail)}")
    extra = sorted(set(got) - set(want))
    if extra:
        errs.append(f"unexpected attendees {extra}")
    return errs


def expected_poll_attendees(invitees: Iterable[str], *, hidden: set[str], guests: set[str],
                            organiser: str) -> set[str]:
    """The booked poll event's attendees (runbook §L): every visible invitee
    and guest; a hidden invitee is notified privately instead."""
    hid = {h.casefold() for h in hidden}
    out = {i.casefold() for i in invitees if i.casefold() not in hid} | {g.casefold() for g in guests}
    out.discard(organiser.casefold())
    return out


def grid_name_errors(grid: Mapping, *, hidden: Iterable[str], visible: Iterable[str]) -> list[str]:
    """An invitee's poll grid (GET /poll/{id}/grid) checked both ways: a
    hidden invitee's name (an address's local part, as the run names them)
    or address anywhere in it is a leak, and every visible invitee's name
    must be a respondent label (the positive control: the grid shows names,
    so their absence is not why no hidden one is found)."""
    text = json.dumps(grid)
    labels = {str(r.get("label")) for r in grid.get("respondents") or []}
    errs = [f"the grid shows hidden invitee {h}" for h in hidden
            if h in text or re.search(rf'"{re.escape(h.split("@")[0])}"', text)]
    errs += [f"the grid has no respondent {v.split('@')[0]!r} for visible invitee {v}" for v in visible
             if v.split("@")[0] not in labels]
    return errs


def race_verdict(results: list[tuple[int, Mapping]]) -> tuple[str | None, list[str]]:
    """(the winner's booking id, problems): exactly one 201, every other
    claim 409 slot_unavailable."""
    wins = [b for s, b in results if s == 201]
    errs = []
    if len(wins) != 1:
        errs.append(f"{len(wins)} claims won the slot, expected exactly 1")
    for s, b in results:
        if s != 201 and (s != 409 or b.get("error") != "slot_unavailable"):
            errs.append(f"a losing claim answered {s} {dict(b)}, expected 409 slot_unavailable")
    return (str(wins[0].get("booking_id")) if len(wins) == 1 else None), errs


def decoy_slot(slots: list[str], raced: str) -> str:
    """BOOK-RACE's decoy claim: the page's last slot, a day or more clear of
    the raced one, so no buffer or overlap ties the two together."""
    clear = [s for s in slots if abs(_instant(s) - _instant(raced)) >= timedelta(days=1)]
    assert clear, f"no slot a day clear of {raced} for the decoy: {slots}"
    return clear[-1]


def race_hold_quirk(n: int, owner: str) -> dict:
    """BOOK-RACE's fake quirk: `owner`'s calendar reads on the routes a
    claim's availability check uses (computeAvailability's
    fetchEventsInWindow: Google events.list, Graph calendarView) are answered
    only once `n` are waiting, so no claim's check can see another's
    booking through the calendar, and they all answer together. Only those
    `n` are held (`times`): a loser's courtesy slot recompute, a second read,
    passes straight through instead of waiting out maxHoldMs."""
    return {"name": "hold_until_n", "params": {"n": n, "maxHoldMs": RACE_HOLD_MS}, "times": n,
            "scope": {"modules": ["google.calendar", "graph-calendar"],
                      "routes": ["google.calendar/events.list", "graph-calendar/*.calendarView"],
                      "accounts": [owner]}}


def quirks_with(state: Mapping, extra: Mapping | None) -> dict:
    """The PUT /__fake/quirks body that keeps the fake's quirks as `state`
    (its GET) shows them, the profile and the explicit activations, plus
    `extra`; with None, the body that puts `state` back."""
    kept = []
    for a in state.get("active") or []:
        if a.get("source") != "explicit":
            continue   # the profile's own, re-applied by naming it
        q = {"name": a["name"], "params": a.get("params") or {}, "scope": a.get("scope") or {}}
        if a.get("times") is not None:
            q["times"] = a["times"]
        kept.append(q)
    return {"profile": state.get("profile") or "default", "quirks": [*kept, *([dict(extra)] if extra else [])]}


def hold_problem(state: Mapping, n: int, elapsed_s: float) -> str | None:
    """Why the race's hold didn't release by filling, or None: every one of
    its `n` reads held (`fired`, from GET /__fake/quirks) and the claims
    answered well inside maxHoldMs. A group that never fills is released by
    the timeout, and the race then proves no overlap."""
    mine = [a for a in state.get("active") or [] if a.get("name") == "hold_until_n" and a.get("source") == "explicit"]
    if len(mine) != 1:
        return f"the race's hold_until_n isn't on the fake: {state.get('active')}"
    if mine[0].get("fired") != n:
        return f"the hold fired {mine[0].get('fired')} of {n} reads (a claim read B's calendar another way)"
    if elapsed_s * 1000 >= RACE_HOLD_MS / 2:
        return f"the claims took {elapsed_s * 1000:.0f} ms: the hold was released by its timeout, not by filling"
    return None


def booker_ips(n: int) -> list[str]:
    """One client address per booker, from TEST-NET-1 (RFC 5737): distinct,
    so the per-IP claim cap (five a day) never decides the race."""
    return [f"192.0.2.{10 + i}" for i in range(n)]


def race_posts(origin: str, path: str, payloads: list[Mapping], *, ips: list[str],
               lead: tuple[int, float] = (0, 0.0),
               timeout: float = 60.0) -> list[tuple[int, dict, tuple[float, float]]]:
    """POSTs every payload to `origin` + `path` at once, by last-byte sync:
    each claim's headers and all but its body's last byte go out first, on
    its own connection with its own CF-Connecting-IP; then every last byte
    in a tight loop, so the server holds every claim mid-body until they are
    all in and releases them together. `lead` = (k, s): the first k
    payloads' last bytes go out s seconds before the rest (a decoy).
    (status, JSON body, (sent, answered) monotonic seconds) per payload, in
    order."""
    if len(ips) != len(payloads):
        raise ValueError(f"{len(payloads)} payloads but {len(ips)} client addresses")
    if not 0 <= lead[0] < len(payloads) or lead[1] < 0:
        raise ValueError(f"lead {lead} for {len(payloads)} payloads")
    u = urllib.parse.urlsplit(origin)
    conns = []
    try:
        for payload, ip in zip(payloads, ips):
            body = json.dumps(payload).encode()
            conn = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
            conn.putrequest("POST", path)
            for k, v in (("Content-Type", "application/json"), ("Content-Length", str(len(body))),
                         ("CF-Connecting-IP", ip)):
                conn.putheader(k, v)
            conn.endheaders()
            conn.send(body[:-1])
            conns.append((conn, body[-1:]))
        sent = []
        for k, (conn, last) in enumerate(conns):
            if k == lead[0] and lead[1] > 0:
                time.sleep(lead[1])
            conn.send(last)
            sent.append(time.monotonic())
        out = []
        for (conn, _), t0 in zip(conns, sent):
            resp = conn.getresponse()
            raw = resp.read()
            try:
                parsed = json.loads(raw) if raw else {}
            except ValueError:
                parsed = {"raw": raw[:300].decode("utf-8", "replace")}
            out.append((resp.status, parsed if isinstance(parsed, dict) else {"body": parsed},
                        (t0, time.monotonic())))
        return out
    finally:
        for conn, _ in conns:
            conn.close()


def poll_links(text: str, poll_id: str) -> list[str]:
    out = []
    for m in _POLL_LINK.finditer(text or ""):
        url = html.unescape(m.group(0))
        if f"/poll/{poll_id}?" in url and url not in out:
            out.append(url)
    return out


def query_token(url: str) -> str:
    return urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["t"][0]


def iso_ms(t: datetime) -> str:
    u = t.astimezone(UTC)
    return u.strftime("%Y-%m-%dT%H:%M:%S.") + f"{u.microsecond // 1000:03d}Z"


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(UTC)


def summary_lines(results: list[StepResult], labels: list[str]) -> list[str]:
    return _smoke_lib.format_summary(results, labels, skip_aware=True)


def exit_code(results: list[StepResult], labels: list[str], cleanup_errors: list[str]) -> int:
    if cleanup_errors or len(results) != len(labels) or not all(r.passed for r in results):
        return 1
    return 0


# =============================================================================
# The scenario
# =============================================================================


@dataclass
class State:
    task_ids: dict = field(default_factory=dict)        # email -> isolation task id
    act_task: str = ""
    poll_id: str = ""
    event_ids: dict = field(default_factory=dict)       # owner email -> {event ids}
    slug: str = ""
    page_set: bool = False
    enrolled: list = field(default_factory=list)        # principals the run enrolled
    revoked: tuple | None = None                        # (owner, delegate) withdrawn at the provider


class ManyAccounts:
    def __init__(self, provider: str, environ: Mapping[str, str]):
        self.provider = provider
        self.environ = environ
        self.url = environ["SCHEDULER_URL"].rstrip("/")
        self.upstream = _smoke_lib.local_upstream_origin(environ)
        self.http = httpx.Client(timeout=60.0)
        self.d1 = _smoke_lib.DevD1(repo_root=REPO)
        self.crowd = _local_crowd.load_crowd(provider)
        self.tag = uuid.uuid4().hex[:8]
        self.s = State()
        self.users: dict[str, SchedulerClient] = {}
        for letter in ("A", "B", "C"):
            email = environ[f"{letter}_EXPECTED_EMAIL"]
            self.users[email] = SchedulerClient(Identity(
                scheduler_url=self.url, bearer=environ[f"{letter}_BEARER"], refresh_token=environ[f"{letter}_REFRESH"],
                expected_email=email, client_id=environ.get(f"{letter}_CLIENT_ID", "smoke-cli")))
        self.A, self.B, self.C = (environ[f"{x}_EXPECTED_EMAIL"] for x in ("A", "B", "C"))

    # --- plumbing -------------------------------------------------------------

    def now(self) -> datetime:
        return datetime.now(UTC)

    def since_ms(self) -> int:
        return int(self.now().timestamp() * 1000)

    def call(self, who: str, method: str, path: str, *, on_behalf: str | None = None,
             **kw) -> httpx.Response:
        headers = dict(kw.pop("headers", {}) or {})
        if on_behalf is not None:
            headers[ON_BEHALF] = on_behalf
        return self.users[who].request(method, path, headers=headers, **kw)

    def api(self, who: str, method: str, path: str, **kw) -> tuple[int, dict]:
        r = self.call(who, method, path, **kw)
        return r.status_code, _smoke_lib.safe_json_body(r)

    def force_cron(self, expr: str) -> None:
        resp, path = _smoke_lib.force_scheduled_cron(REPO, expr)
        path.unlink(missing_ok=True)
        if resp.status_code != 200:
            raise AssertionError(f"forced cron {expr!r}: {resp.status_code} {resp.text[:200]}")

    def outbox(self) -> list[dict]:
        r = self.http.get(f"{self.upstream}/__fake/outbox", params={"source": "mail"})
        assert r.status_code == 200, f"GET /__fake/outbox: {r.status_code} {r.text[:300]!r}"
        return (r.json().get("outboxes") or {}).get("mail") or []

    def mail_to(self, address: str, since_ms: int) -> list[dict]:
        want = address.casefold()
        return sorted((m for m in self.outbox() if int(m.get("sentAtMs") or 0) >= since_ms
                       and want in {(a.get("address") or "").casefold() for a in m.get("to") or []}),
                      key=lambda m: int(m.get("sentAtMs") or 0))

    def wait_for(self, check: Callable[[], list[str]], timeout: float = WAIT_S) -> None:
        deadline = time.monotonic() + timeout
        while True:
            errs = check()
            if not errs:
                return
            if time.monotonic() >= deadline:
                raise AssertionError("; ".join(errs))
            time.sleep(0.5)

    def link_for(self, address: str, since_ms: int, poll_id: str) -> str:
        found: list[str] = []

        def got() -> list[str]:
            found[:] = [u for m in self.mail_to(address, since_ms)
                        for u in poll_links((m.get("text") or "") + "\n" + (m.get("html") or ""), poll_id)]
            return [] if found else [f"no poll link mailed to {address}"]

        self.wait_for(got)
        return found[-1]

    def tz_of(self, who: str) -> str:
        code, body = self.api(who, "GET", "/v1/timezone")
        assert code == 200, f"GET /v1/timezone ({who}): {code} {body}"
        return body["tz"]

    def add_task(self, who: str, title: str, *, on_behalf: str | None = None) -> str:
        start = (self.now() + timedelta(days=2)).replace(minute=0, second=0, microsecond=0)
        code, body = self.api(who, "POST", "/v1/tasks", on_behalf=on_behalf, json={
            "title": title, "context": "admin", "priority": 50, "duration_minutes": 30,
            "earliest_start": iso_ms(start), "deadline": None, "preferred_windows": [], "dependencies": [],
            "pinned_at": None, "source": {"kind": "mcp", "external_id": f"ls1-{self.tag}-{uuid.uuid4().hex[:6]}"},
            "status": "pending"})
        assert code in (200, 201), f"POST /v1/tasks as {who}{' for ' + on_behalf if on_behalf else ''}: {code} {body}"
        return body["id"]

    def cal(self, who: str):
        return _smoke_lib.make_calendar_client(self.users[who], self.provider)

    def users_row(self, subject: str) -> dict | None:
        rows = self.d1.query(f"SELECT subject, is_active FROM users WHERE subject = {sql_str(subject)}")
        return rows[0] if rows else None

    def audit_count(self, action: str, subject: str | None = None, actor: str | None = None) -> int:
        where = [f"action = {sql_str(action)}"]
        if subject is not None:
            where.append(f"subject = {sql_str(subject)}")
        if actor is not None:
            where.append(f"actor = {sql_str(actor)}")
        return int(self.d1.query(f"SELECT COUNT(*) AS n FROM audit_log WHERE {' AND '.join(where)}")[0]["n"])

    def channel_holder(self, owner: str) -> str | None:
        rows = self.d1.query("SELECT credential_subject FROM calendar_sync WHERE owner_subject = "
                             f"{sql_str(owner)} AND calendar_id = 'primary'")
        return rows[0]["credential_subject"] if rows else None

    def pair_status(self, owner: str, delegate: str) -> str | None:
        rows = self.d1.query(f"SELECT status FROM delegations WHERE owner_subject = {sql_str(owner)} "
                             f"AND delegate_subject = {sql_str(delegate)}")
        return rows[0]["status"] if rows else None

    # --- CROWD ------------------------------------------------------------------

    def sign_in_crowd(self) -> None:
        for address in self.crowd.signed_in:
            bearer, refresh = _local_crowd.headless_mint(self.url, self.provider, address, environ=self.environ)
            self.users[address] = SchedulerClient(Identity(scheduler_url=self.url, bearer=bearer,
                                                           refresh_token=refresh, expected_email=address,
                                                           client_id="smoke-cli"))
        errs = []
        for address, client in self.users.items():
            r = client.request("GET", "/v1/whoami")
            got = _smoke_lib.safe_json_body(r).get("email")
            if r.status_code != 200 or str(got).casefold() != address.casefold():
                errs.append(f"{address}'s whoami: {r.status_code} {got!r}")
            elif _smoke_lib.safe_json_body(r).get("provider") not in (None, self.provider):
                errs.append(f"{address} signed in under {_smoke_lib.safe_json_body(r).get('provider')}")
        for address in self.crowd.calendar_only_accounts:
            if self.users_row(address) is not None:
                errs.append(f"calendar-only {address} has a users row")
        assert not errs, "; ".join(errs)

    # --- ISOLATION ----------------------------------------------------------------

    @property
    def ten(self) -> list[str]:
        return [self.A, self.B, self.C, *self.crowd.signed_in]

    def isolation(self) -> None:
        users = self.ten
        assert len(users) == 10, users
        for u in users:
            self.s.task_ids[u] = self.add_task(u, f"{TITLE} {self.tag} iso {u}")
        rows_sql = ("SELECT id, owner_subject, body, status, updated_at FROM tasks WHERE id IN ("
                    + ", ".join(sql_str(t) for t in self.s.task_ids.values()) + ") ORDER BY id")
        before = self.d1.query(rows_sql)
        errs = []
        for i, j in ordered_pairs(users):
            tj = self.s.task_ids[j]
            # The same write, naming the owner: refused at the act-as gate.
            r = self.call(i, "PATCH", f"/v1/tasks/{tj}", on_behalf=j,
                          json={"title": f"{TITLE} hijacked by {i} for {j}"})
            body = _smoke_lib.safe_json_body(r)
            if r.status_code != 403 or body.get("error") != "not_authorised_for_owner":
                errs.append(f"{i} PATCH {j}'s task acting for {j}: {r.status_code} {body.get('error')!r}, "
                            "expected 403 not_authorised_for_owner")
            for method, kw in (("GET", {}), ("PATCH", {"json": {"title": f"{TITLE} hijacked by {i}"}}),
                               ("DELETE", {})):
                r = self.call(i, method, f"/v1/tasks/{tj}", **kw)
                if r.status_code != 404:
                    errs.append(f"{i} {method} {j}'s task: {r.status_code}, expected 404")
            r = self.call(i, "GET", "/v1/tasks", on_behalf=j)
            body = _smoke_lib.safe_json_body(r)
            if r.status_code != 403 or body.get("error") != "not_authorised_for_owner":
                errs.append(f"{i} acting for {j}: {r.status_code} {body.get('error')!r}, "
                            "expected 403 not_authorised_for_owner")
        for u in users:
            code, body = self.api(u, "GET", "/v1/tasks")
            mine = {t["id"] for t in body.get("tasks") or [] if str(t.get("title", "")).startswith(f"{TITLE} {self.tag}")}
            if code != 200 or mine != {self.s.task_ids[u]}:
                errs.append(f"{u}'s task list holds {sorted(mine)}, expected only {self.s.task_ids[u]}")
            code, body = self.api(u, "GET", f"/v1/tasks/{self.s.task_ids[u]}")
            if code != 200 or body.get("title") != f"{TITLE} {self.tag} iso {u}":
                errs.append(f"{u}'s own task after the other nine tried it: {code} {body.get('title')!r}")
        after = self.d1.query(rows_sql)
        if after != before or len(after) != len(users):
            errs.append(f"the ten task rows changed: before {before}, after {after}")
        assert not errs, f"{len(errs)} isolation failure(s): " + "; ".join(errs[:12])

    # --- FIND ---------------------------------------------------------------------

    def _find_window(self) -> dict:
        start = (self.now() + timedelta(days=1)).replace(minute=0, second=0, microsecond=0)
        return {"start": start.isoformat(), "end": (start + timedelta(days=5)).isoformat()}

    @property
    def find_optical(self) -> list[str]:
        return [self.B, self.C, *self.crowd.attendees]

    def find_eight(self) -> None:
        cal_only = list(self.crowd.calendar_only[:4])
        attendees = [*self.find_optical, *cal_only]
        assert len(attendees) == 8, attendees
        before = self.audit_count("meeting_find", subject=self.A)
        code, body = self.api(self.A, "POST", "/v1/meeting-find", json={
            "attendees": attendees, "durationMinutes": 30, "window": self._find_window()})
        assert code == 200, f"find with eight attendees: {code} {body}"
        options = body.get("options") or []
        assert options and body.get("token"), f"no options or token: {body}"
        errs = []
        for n, option in enumerate(options):
            errs += [f"option {n}: {e}" for e in find_kind_errors(
                option, requester=self.A, optical=set(self.find_optical), calendar_only=set(cal_only))]
        if body.get("degraded") or body.get("limited"):
            errs.append(f"degraded {body.get('degraded')} limited {body.get('limited')}")
        if self.audit_count("meeting_find", subject=self.A) != before + 1:
            errs.append("not exactly one meeting_find audit row for the find")
        assert not errs, "; ".join(errs)

    def find_nine(self) -> None:
        attendees = [*self.find_optical, *self.crowd.calendar_only]
        assert len(attendees) == 9, attendees
        finds = self.audit_count("meeting_find", subject=self.A)
        reads = self.audit_count("meeting_find_attendee_read")
        code, body = self.api(self.A, "POST", "/v1/meeting-find", json={
            "attendees": attendees, "durationMinutes": 30, "window": self._find_window()})
        assert code == 400 and body.get("error") == "too_many_attendees", (
            f"find with nine attendees: {code} {body}, expected 400 too_many_attendees")
        assert self.audit_count("meeting_find", subject=self.A) == finds, "the refused find was audited as a find"
        assert self.audit_count("meeting_find_attendee_read") == reads, "the refused find read an attendee"

    # --- POLL-12 ---------------------------------------------------------------------

    @property
    def poll_invitees(self) -> list[str]:
        return [self.B, self.C, *self.crowd.signed_in, *self.crowd.calendar_only[:3]]

    @property
    def poll_hidden(self) -> set[str]:
        return {self.crowd.attendees[0], self.crowd.calendar_only[0]}

    def _respond(self, poll_id: str, link: str, email: str, cells: list[str]) -> None:
        r = self.http.put(f"{self.url}/poll/{poll_id}/response", params={"t": query_token(link)},
                          json={"cells": [{"cell": c, "state": "free"} for c in cells],
                                "hideName": email in self.poll_hidden, "name": email.split("@")[0]})
        assert r.status_code == 200, f"{email}'s response: {r.status_code} {r.text[:300]!r}"

    def poll_twelve(self) -> None:
        invitees = self.poll_invitees
        assert len(invitees) == 12 == len(set(invitees)), invitees
        tz = self.tz_of(self.A)
        first = (self.now() + timedelta(days=2)).astimezone(ZoneInfo(tz)).date()
        title = f"{TITLE} {self.tag} poll"
        since = self.since_ms()
        code, body = self.api(self.A, "POST", "/v1/polls", json={
            "title": title, "invitees": [{"email": e, "name": e.split("@")[0]} for e in invitees],
            "durationMin": 30, "rangeStart": first.isoformat(), "rangeEnd": (first + timedelta(days=4)).isoformat(),
            "deadlineUtc": iso_ms(self.now() + timedelta(days=5)),
            "location": {"kind": "phone", "detail": "+61 4 0000 0000"}, "guestLink": True})
        assert code == 201 and body.get("guestUrl"), f"create the twelve-invitee poll: {code} {body}"
        poll_id = self.s.poll_id = body["id"]
        guest_token = urllib.parse.parse_qs(urllib.parse.urlsplit(body["guestUrl"]).query)["g"][0]
        links = {e: self.link_for(e, since, poll_id) for e in invitees}
        tokens = {query_token(u) for u in links.values()}
        assert len(tokens) == 12, f"{len(tokens)} distinct personal links for twelve invitees"
        grid = self.http.get(f"{self.url}/poll/{poll_id}/grid", params={"t": query_token(links[self.B])})
        assert grid.status_code == 200, f"B's grid: {grid.status_code}"
        cells = grid.json()["paintableCells"][:4]
        assert len(cells) == 4, f"paintable cells: {cells}"
        for e in invitees:
            self._respond(poll_id, links[e], e, cells)
        guest = self.crowd.guest
        joined_at = self.since_ms()
        r = self.http.post(f"{self.url}/poll/{poll_id}/join", json={
            "name": guest.split("@")[0], "email": guest, "turnstileToken": DUMMY_TURNSTILE_TOKEN,
            "guestToken": guest_token})
        assert r.status_code == 202, f"the guest's join: {r.status_code} {r.text[:300]!r}"
        guest_link = self.link_for(guest, joined_at, poll_id)
        assert query_token(guest_link) not in tokens, "the guest got an invitee's link"
        self._respond(poll_id, guest_link, guest, cells)
        code, st = self.api(self.A, "GET", f"/v1/polls/{poll_id}")
        assert code == 200 and st.get("status") == "open", (
            f"with all twelve and the guest in, the guest-link poll is {st.get('status')!r}, expected open")
        rows = self.d1.query(f"SELECT COUNT(*) AS n FROM poll_invitees WHERE poll_id = {sql_str(poll_id)}")
        assert rows[0]["n"] == 13, f"{rows[0]['n']} invitee rows, expected twelve and the guest"
        seen = self.http.get(f"{self.url}/poll/{poll_id}/grid", params={"t": query_token(links[self.B])})
        assert seen.status_code == 200, f"B's grid after every response: {seen.status_code}"
        visible = [e for e in invitees if e not in self.poll_hidden] + [guest]
        errs = grid_name_errors(seen.json(), hidden=sorted(self.poll_hidden), visible=visible)
        assert not errs, "B's grid: " + "; ".join(errs)
        since = self.since_ms()
        code, body = self.api(self.A, "POST", f"/v1/polls/{poll_id}/resolve", json={"action": "bookBest"})
        assert code == 200, f"bookBest: {code} {body}"
        code, st = self.api(self.A, "GET", f"/v1/polls/{poll_id}")
        assert st.get("status") == "booked" and st.get("gcalEventId"), f"after bookBest: {st}"
        event_id = st["gcalEventId"]
        self.s.event_ids.setdefault(self.A, set()).add(event_id)
        assert any(_instant(st["bookedSlotUtc"]) == _instant(c) for c in cells), (
            f"booked {st['bookedSlotUtc']}, outside the painted {cells}")
        cal = self.cal(self.A)
        slot = _instant(st["bookedSlotUtc"])
        events = [e for e in cal.list_events((slot - timedelta(hours=1)).isoformat(),
                                             (slot + timedelta(hours=2)).isoformat()) if e.get("id") == event_id]
        assert events, f"the booked event {event_id} is not on A's calendar"
        got = {str(a.get("email", "")).casefold() for a in events[0].get("attendees") or []} - {self.A.casefold()}
        want = expected_poll_attendees(invitees, hidden=self.poll_hidden, guests={guest}, organiser=self.A)
        assert got == want, (f"the booked event's attendees: missing {sorted(want - got)}, "
                             f"unexpected {sorted(got - want)}")
        for h in self.poll_hidden:
            self.wait_for(lambda h=h: [] if self.mail_to(h, since) else [f"no private booking notice to {h}"])

    # --- ACT-FOR-5 --------------------------------------------------------------------

    def act_for_five(self) -> None:
        d = self.crowd.delegate
        errs = []
        for p in self.crowd.principals:
            self.s.enrolled.append(p)
            r = self.call(d, "GET", "/v1/tasks", on_behalf=p)
            if r.status_code != 200 or (r.headers.get(ACTING_FOR) or "").casefold() != p.casefold():
                errs.append(f"{d} acting for {p}: {r.status_code} {r.headers.get(ACTING_FOR)!r} {r.text[:120]}")
            row = self.users_row(p)
            if not row or row.get("is_active") != 1:
                errs.append(f"{p} has no active users row after its bootstrap: {row}")
        assert not errs, "; ".join(errs)
        code, body = self.api(d, "GET", "/v1/act-as")
        listed = {str(x.get("owner")).casefold(): x for x in body.get("can_act_for") or []}
        for p in self.crowd.principals:
            x = listed.get(p.casefold())
            if not x or x.get("status") != "active" or x.get("transport") != "delegated":
                errs.append(f"{p} in {d}'s listActAs: {x}")
        assert code == 200 and not errs, f"listActAs {code}: " + "; ".join(errs)
        code, body = self.api(d, "GET", "/v1/tasks")
        named = {str(x.get("owner") if isinstance(x, dict) else x).casefold() for x in body.get("can_act_for") or []}
        assert code == 400 and body.get("error") == "owner_required", f"no header: {code} {body}"
        assert {p.casefold() for p in self.crowd.principals} <= named, f"owner_required names {sorted(named)}"
        p1, p3 = self.crowd.principals[0], self.crowd.principals[2]
        acted = self.audit_count("acted_for", subject=p3, actor=d)
        self.s.act_task = self.add_task(d, f"{TITLE} {self.tag} for {p3}", on_behalf=p3)
        rows = self.d1.query(f"SELECT owner_subject FROM tasks WHERE id = {sql_str(self.s.act_task)}")
        assert rows and rows[0]["owner_subject"] == p3, f"the task made for {p3} is owned by {rows}"
        for owner, want in ((p3, True), (p1, False), (d, False)):
            code, body = self.api(d, "GET", "/v1/tasks", on_behalf=owner)
            has = any(t.get("id") == self.s.act_task for t in body.get("tasks") or [])
            assert code == 200 and has is want, f"{owner}'s tasks {'lack' if want else 'hold'} {p3}'s task ({code})"
        assert self.audit_count("acted_for", subject=p3, actor=d) == acted + 1, "the act-as create was not audited"

    # --- THREE-DELEGATES and TRANSPORT ---------------------------------------------------

    @property
    def enrol_order(self) -> list[str]:
        e1, e2, e3 = self.crowd.delegates
        return [e2, e3, e1]

    def three_delegates(self) -> None:
        q = self.crowd.shared_principal
        self.s.enrolled.append(q)
        for n, e in enumerate(self.enrol_order):
            if n:
                time.sleep(1.1)   # created_at apart even at one-second resolution
            r = self.call(e, "GET", "/v1/tasks", on_behalf=q)
            assert r.status_code == 200 and (r.headers.get(ACTING_FOR) or "").casefold() == q.casefold(), (
                f"{e} acting for {q}: {r.status_code} {r.text[:200]}")
            code, body = self.api(e, "GET", "/v1/act-as")
            mine = [x for x in body.get("can_act_for") or [] if str(x.get("owner")).casefold() == q.casefold()]
            assert code == 200 and mine and mine[0].get("status") == "active", f"{e}'s listActAs: {code} {body}"
        rows = self.d1.query(f"SELECT delegate_subject FROM delegations WHERE owner_subject = {sql_str(q)} "
                             "ORDER BY created_at, delegate_subject")
        assert [r["delegate_subject"] for r in rows] == self.enrol_order, f"pairs oldest first: {rows}"
        first = self.enrol_order[0]
        self.wait_for(lambda: [] if self.channel_holder(q) == first else [
            f"{q}'s channel is armed with {self.channel_holder(q)!r}, expected the first delegate {first}"])

    def _withdraw_share(self, owner: str, delegate: str) -> None:
        token = _smoke_lib.local_fake_token_for(owner, self.provider, environ=self.environ, client=self.http)
        auth = {"Authorization": f"Bearer {token}"}
        if self.provider == "google":
            url = _smoke_lib.local_provider_url(
                "https://www.googleapis.com/calendar/v3/calendars/"
                f"{urllib.parse.quote(owner)}/acl/{urllib.parse.quote('user:' + delegate)}", self.environ)
            r = self.http.delete(url, headers=auth)
            assert r.status_code in (200, 204), f"withdrawing {delegate}'s ACL on {owner}: {r.status_code} {r.text[:200]}"
            return
        base = _smoke_lib.local_provider_url("https://graph.microsoft.com/v1.0/me/calendar/calendarPermissions",
                                             self.environ)
        r = self.http.get(base, headers=auth)
        assert r.status_code == 200, f"{owner}'s calendarPermissions: {r.status_code} {r.text[:200]}"
        ids = [p["id"] for p in r.json().get("value") or []
               if str((p.get("emailAddress") or {}).get("address", "")).casefold() == delegate.casefold()]
        assert len(ids) == 1, f"{delegate}'s permission on {owner}: {ids}"
        r = self.http.delete(f"{base}/{urllib.parse.quote(ids[0])}", headers=auth)
        assert r.status_code in (200, 204), f"withdrawing {delegate}'s permission on {owner}: {r.status_code} {r.text[:200]}"

    def transport(self) -> None:
        q = self.crowd.shared_principal
        first, second, last = self.enrol_order
        self.s.revoked = (q, first)
        self._withdraw_share(q, first)
        state: dict = {}
        for _ in range(CRON_TRIES):
            self.force_cron(CLEANUP_CRON)
            try:
                self.wait_for(lambda: [] if self.pair_status(q, first) == "access_lost"
                              and self.channel_holder(q) == second else ["not yet"], timeout=5.0)
                break
            except AssertionError:
                state = {"pair": self.pair_status(q, first), "channel": self.channel_holder(q)}
        else:
            raise AssertionError(f"after {CRON_TRIES} daily passes: {first}'s pair {state.get('pair')!r} "
                                 f"(expected access_lost), {q}'s channel armed with {state.get('channel')!r} "
                                 f"(expected the oldest usable pair, {second}, not {last})")
        for e, want in ((first, "access_lost"), (second, "active"), (last, "active")):
            assert self.pair_status(q, e) == want, f"{e}'s pair is {self.pair_status(q, e)!r}, expected {want}"
        code, body = self.api(second, "GET", "/v1/act-as")
        mine = [x for x in body.get("can_act_for") or [] if str(x.get("owner")).casefold() == q.casefold()]
        assert mine and mine[0].get("transport") == "delegated", f"{second}'s listActAs: {body}"

    # --- BOOK-RACE ---------------------------------------------------------------------

    def book_race(self) -> None:
        self.s.slug = f"ls1-{self.tag}"
        self.s.page_set = True
        code, body = self.api(self.B, "PUT", "/v1/booking-page", json={
            "slug": self.s.slug, "enabled": True, "durations_minutes": [30], "min_notice_minutes": 0,
            "horizon_days": 7, "bookable_over_movable_meetings": False,
            "location": {"modes": [{"kind": "phone"}]}})
        assert code == 200, f"B's booking page: {code} {body}"
        r = self.http.get(f"{self.url}/book/{self.s.slug}/slots", params={"duration": 30})
        slots = r.json().get("slots") if r.status_code == 200 else None
        assert slots, f"B's slots: {r.status_code} {r.text[:200]}"
        start = slots[0]
        decoy = decoy_slot(slots, start)

        def claim(slot: str, i: int, who: str) -> dict:
            return {"start": slot, "duration_minutes": 30, "name": who, "email": f"ls1-booker{i}@example.com",
                    "location_kind": "phone", "location_detail": f"+61 4 0000 00{i:02d}",
                    "turnstile_token": DUMMY_TURNSTILE_TOKEN}

        # Last-byte sync, each booker from its own address (the per-IP cap,
        # five a day, must not be what stops the winners). The fake holds B's
        # availability reads until the decoy's and all eight are waiting
        # (hold_until_n), then answers them together, but the first read it
        # held reaches the worker a step ahead of the rest (every instrumented
        # run): alone, it reads D1's bookings and INSERTs before the others
        # read. The decoy, a claim on another day released DECOY_LEAD_S first,
        # is that first read, so the eight pass the availability check on a
        # free slot together and the INSERT's overlap guard alone decides
        # (with it deleted, all eight win; without the decoy, one).
        r = self.http.get(f"{self.upstream}/__fake/quirks")
        assert r.status_code == 200, f"GET /__fake/quirks: {r.status_code} {r.text[:200]}"
        found = r.json()
        r = self.http.put(f"{self.upstream}/__fake/quirks", json=quirks_with(found, race_hold_quirk(RACE_GROUP, self.B)))
        assert r.status_code == 200, f"holding B's reads: {r.status_code} {r.text[:300]}"
        try:
            claims = race_posts(self.url, f"/book/{self.s.slug}",
                                [claim(decoy, BOOKERS, "Decoy"),
                                 *(claim(start, i, f"Booker {i}") for i in range(BOOKERS))],
                                ips=booker_ips(RACE_GROUP), lead=(1, DECOY_LEAD_S))
            r = self.http.get(f"{self.upstream}/__fake/quirks")
            assert r.status_code == 200, f"GET /__fake/quirks: {r.status_code} {r.text[:200]}"
            elapsed = max(b for *_, (_, b) in claims) - min(a for *_, (a, _) in claims)
            held = hold_problem(r.json(), RACE_GROUP, elapsed)
        finally:
            r = self.http.put(f"{self.upstream}/__fake/quirks", json=quirks_with(found, None))
            assert r.status_code == 200, f"putting the fake's quirks back: {r.status_code} {r.text[:300]}"
        assert held is None, f"BOOK-RACE's hold: {held}"
        decoy_status, decoy_body, _ = claims[0]
        claims = claims[1:]
        results = [(st, body) for st, body, _ in claims]
        spans = [span for _, _, span in claims]
        _, errs = race_verdict(results)
        if decoy_status != 201:
            errs.append(f"the decoy's claim on {decoy}: {decoy_status} {decoy_body}, expected 201")
        t_first = min(a for a, _ in spans)
        print("BOOK-RACE claims (sent..answered ms, status, slots offered): " + "; ".join(
            f"{(a - t_first) * 1000:.0f}..{(b - t_first) * 1000:.0f} {st} {len(body.get('slots') or [])}"
            for (a, b), (st, body) in zip(spans, results)), file=sys.stderr)
        canonical = re.sub(r"\.\d{3}Z$", "Z", start)
        live = self.d1.query(f"SELECT id, start_utc, google_event_id FROM bookings WHERE slug = "
                             f"{sql_str(self.s.slug)} AND status IN ('reserving', 'confirmed')")
        for row in live:
            if row.get("google_event_id"):
                self.s.event_ids.setdefault(self.B, set()).add(row["google_event_id"])
        rows = [row for row in live if row.get("start_utc") == canonical]
        if len(rows) != 1:
            errs.append(f"{len(rows)} live bookings rows hold {start}")
        t0 = _instant(start)
        events = [e for e in self.cal(self.B).list_events((t0 - timedelta(minutes=1)).isoformat(),
                                                          (t0 + timedelta(minutes=31)).isoformat())
                  if e.get("status") != "cancelled" and _instant((e.get("start") or {}).get("dateTime") or "1970-01-01T00:00:00Z") == t0]
        if len(events) != 1:
            errs.append(f"{len(events)} events on B's calendar at {start}")
        assert not errs, f"{BOOKERS} bookers on one slot: " + "; ".join(errs)

    # --- cleanup ------------------------------------------------------------------------

    def _restore_share(self, owner: str, delegate: str) -> None:
        """Puts `owner`'s sharing back as the fixture seeded it. Google's ACL
        is keyed by rule: the one rule. Graph lists permissions in insertion
        order: the owner's other delegates are withdrawn too, then all are
        re-seeded in the roster's order."""
        delegates = [delegate]
        if self.provider == "microsoft":
            delegates = [d for o, d in _local_crowd.share_pairs(self.crowd) if o == owner]
            for d in delegates:
                if d != delegate:
                    self._withdraw_share(owner, d)
        body = _local_crowd.share_seed_body(self.crowd, self.provider, owner, delegates)
        r = self.http.post(f"{self.upstream}/__fake/seed", json=body)
        if r.status_code != 200:
            raise AssertionError(f"re-seeding {delegate}'s share of {owner}: {r.status_code} {r.text[:300]}")

    def cleanup(self) -> list[str]:
        problems: list[str] = []

        def attempt(what: str, fn: Callable[[], None]) -> None:
            try:
                fn()
            except Exception as e:  # noqa: BLE001 - reported, never raised
                problems.append(f"{what}: {type(e).__name__}: {e}")

        if self.s.revoked:
            attempt("restoring the withdrawn share", lambda: self._restore_share(*self.s.revoked))
        for owner, ids in self.s.event_ids.items():
            for event_id in sorted(ids):
                attempt(f"deleting {owner}'s event {event_id}",
                        lambda o=owner, i=event_id: self.cal(o).delete_event(i, send_updates=True))
        tasks = [*self.s.task_ids.values(), *([self.s.act_task] if self.s.act_task else [])]
        enrolled = ", ".join(sql_str(p) for p in self.s.enrolled) or "NULL"
        poll = sql_str(self.s.poll_id or "")
        sql = [
            f"DELETE FROM tasks WHERE id IN ({', '.join(sql_str(t) for t in tasks) or 'NULL'})",
            f"DELETE FROM poll_responses WHERE invitee_id IN (SELECT id FROM poll_invitees WHERE poll_id = {poll})",
            f"DELETE FROM poll_invitees WHERE poll_id = {poll}",
            f"DELETE FROM poll_join_attempts WHERE poll_id = {poll}",
            f"DELETE FROM bookings WHERE poll_id = {poll} OR slug = {sql_str(self.s.slug or '')}",
            f"DELETE FROM polls WHERE id = {poll}",
            f"DELETE FROM delegations WHERE owner_subject IN ({enrolled})",
            f"DELETE FROM calendar_sync WHERE owner_subject IN ({enrolled})",
            f"DELETE FROM users WHERE subject IN ({enrolled})",
        ]
        if self.s.page_set:
            sql.append(f"DELETE FROM config_booking_page WHERE owner_subject = {sql_str(self.B)}")
        for stmt in sql:
            attempt("D1", lambda stmt=stmt: self.d1.execute(stmt))
        return problems

    def close(self) -> None:
        for c in self.users.values():
            c.close()
        self.http.close()

    def steps(self) -> list[Step]:
        fns = (self.sign_in_crowd, self.isolation, self.find_eight, self.find_nine, self.poll_twelve,
               self.act_for_five, self.three_delegates, self.transport, self.book_race)
        return [Step(label, "", fn) for label, fn in zip(LABELS, fns)]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Local-only scenario LS1: many accounts (SMOKE_TARGET=local only).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS), default="google",
                   help="the provider the stack and its crowd sign in under")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    require_local_target()
    scenario = ManyAccounts(args.provider, os.environ)
    print(f"many-accounts: A={scenario.A} B={scenario.B} C={scenario.C} + {len(scenario.crowd.everyone)} crowd "
          f"provider={args.provider} url={scenario.url}", file=sys.stderr)
    steps = scenario.steps()
    labels = [s.label for s in steps]
    results: list[StepResult] = []
    try:
        results = _smoke_lib.run_steps(steps)
    finally:
        cleanup_errors = scenario.cleanup()
        scenario.close()
    out = summary_lines(results, labels)
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    for line in out:
        print(line)
    return exit_code(results, labels, cleanup_errors)


if __name__ == "__main__":
    sys.exit(main())
