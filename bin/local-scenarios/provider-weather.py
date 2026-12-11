#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Local-only scenario LS5: provider weather, the provider misbehaving on cue
(plan internal design notes, "Local-only scenarios" and
"Quirk modes"; runbook "Local-only scenarios").

    uv run bin/local-smoke.py --provider both --fixture baseline "provider-weather.py --provider {provider}"

Live smoke can't run any of this without damage or luck: a throttle burst, a
lost or repeated push, a sync token the provider forgets, a calendar refusing
every write in a poll's booking walk, a refused subscription, a channel that
lapses. The fake (calendar-mocks) does each on cue as a named quirk, turned
on through its control plane (PUT /__fake/quirks; the same activations as
bin/local-smoke.py --quirk) for one step and cleared after it. Every
provider-call quirk is scoped to the worker's own calls (callers=["app"]) on
one account, so the harness's own reads stay well-behaved. It refuses any
target but `local` at startup.

Starts from the `baseline` fixture (A, B, C signed in, each with a push
channel; A's calendar seeded). Observes the worker through its log sink
(resolve_coordinator_fired and friends; DEBUG_LOG is on locally), the fake's
webhook record (GET /__fake/webhooks), its quirk counts (GET
/__fake/quirks), D1 and the API. One timeline:

  SETUP          the fake has no quirk on (a campaign's --quirk or
                 --quirk-profile refuses the run: each step replaces the
                 whole set); whoami A and B; A's channel is live; four tasks
                 in A's next week and a baseline resolve.
  WH-BASE        an event on A's calendar over one of the plan's chunks: one
                 delivery, one coordinator run (replanned), the new plan off it.
  WH-DROP        webhook_drop: the next change's notification is lost (the
                 fake records it dropped, the worker schedules nothing, the
                 plan still sits on the event); the change after it, delivered,
                 replans clear of both (the incremental sync recovers the lost one).
  WH-DUP         webhook_duplicate: one change, two deliveries, both 200; one
                 coordinator run and one replan mail (the DO's debounce).
  WH-REORDER     notifications arriving late or out of order. Microsoft: A's
                 create is held (webhook_delay) and its move sent ahead
                 (webhook_reorder), so the update lands before the create and
                 A's plan ends clear of the event's final slot. Google
                 coalesces a channel's pending notifications (a later change
                 can't overtake on one channel), so A's first notification is
                 held and A's second change merges into it: exactly one late
                 notification, whose one webhook read (dbg_webhook_fetch)
                 fetches both events and whose one replan clears both.
  SYNC-GONE      sync_token_gone: the webhook's incremental read is refused
                 (Google 410 fullSyncRequired, Graph 410 SyncStateNotFound);
                 the worker takes the full-resync path (dbg_webhook_fetch
                 path full_resync) and still replans clear of the change; the
                 next change reads incrementally again.
  THROTTLE-WH    a one-call throttle burst (429) on the webhook's read: the
                 coordinator run fails (resolve_coordinator_alarm_failed, no
                 plan); the next change replans clear of both.
  THROTTLE-SLOTS a two-call burst on A's public booking page read: two 502
                 calendar_unavailable, then the slots again.
  THROTTLE-RESOLVE one 429 on a resolve's calendar read. Today it is a 500
                 internal_error, a known worker gap (no retry): the step
                 passes with a KNOWN GAP line (_smoke_lib.gap_check, as LS3
                 records its gaps); the fix's 200 or 502/503
                 calendar_unavailable fails it as "gap closed".
  POLL-CAPPED    every event create fails (503): an all-in poll's booking
                 walk stops after MAX_WRITE_FAILURES_PER_WALK (3) writes,
                 logs poll_booking_walk_capped and escalates (needs_attention,
                 the "Action needed" mail); nothing booked.
  POLL-REJECTED  calendar_write_rejected: the walk stops at the first write
                 (poll_booking_write_rejected) and escalates.
  RENEW          the clock jumps to 47 h before A's channel expires; the daily
                 cron's renewal (subscription_renewal) moves its expiry out,
                 and the renewed channel delivers.
  EXPIRY         the clock jumps past the renewed channel's expiry: a change
                 reaches nobody (no delivery, no run); the daily cron
                 re-subscribes and the next change is delivered and run.
  PUSH-REFUSED   a never-signed-in principal (a cast invitee) shares their
                 calendar with A, and A's first act-as call enrols the pair
                 with the provider refusing the push subscription
                 (Microsoft: graph_subscription_refused; Google: the watch
                 refused, push_https_only): delegation_poll_fallback, no
                 channel; the */5 cron's poll pass (delegated_poll_pass) pokes
                 the principal's coordinator, which runs.

Cleanup deletes what the run created (events by id or the [ls5] title
prefix, tasks, polls and their claims, the booking page, the delegation, the
principal's users row and sharing) and clears the quirks, so local-smoke's
cleanup diff is empty; the stack itself is thrown away.

Requires (bin/local-smoke.py sets all of them): SMOKE_TARGET=local,
SCHEDULER_URL, SMOKE_LOCAL_UPSTREAM, SMOKE_LOCAL_STATE, D1_DATABASE_ID=local,
the clock (LOCAL_E2E_CLOCK_OFFSET_MS) and A_*, B_* tokens.
"""
from __future__ import annotations

import argparse
import html
import importlib.util
import json
import os
import re
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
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
    "SETUP", "WH-BASE", "WH-DROP", "WH-DUP", "WH-REORDER", "SYNC-GONE", "THROTTLE-WH", "THROTTLE-SLOTS",
    "THROTTLE-RESOLVE", "POLL-CAPPED", "POLL-REJECTED", "RENEW", "EXPIRY", "PUSH-REFUSED",
)

TITLE = "[ls5]"
SLUG = "ls5-weather"
WAIT_S = 60.0
# worker/src/durable-objects/resolve-coordinator.ts DEBOUNCE_MS, plus margin:
# how long a notification that reached the worker takes to show as a run.
DEBOUNCE_S = 10.0
# A notification goes out 100 ms after a change (the fake's default); a
# dropped one is recorded at once. Past this, nothing more is coming.
QUIET_S = 3.0
# worker/src/polls/booking.ts MAX_WRITE_FAILURES_PER_WALK.
MAX_WRITE_FAILURES_PER_WALK = 3
# worker/src/webhooks/subscription-manager.ts RENEW_THRESHOLD_MS (48 h).
RENEW_LEAD = timedelta(hours=47)
REORDER_HOLD_MS = 4000
CLEANUP_CRON = "0 4 * * *"
DECLINE_CRON = "*/5 * * * *"
GOOGLE_ACL = "https://www.googleapis.com/calendar/v3/calendars/primary/acl"
GRAPH_PERMISSIONS = "https://graph.microsoft.com/v1.0/me/calendar/calendarPermissions"


# =============================================================================
# Pure pieces (bin/test_provider_weather.py)
# =============================================================================


def target_refusal(environ: Mapping[str, str]) -> str | None:
    """Why this scenario won't run against `environ`'s target, or None on
    the local target. It has no live twin (plan decision L16)."""
    raw = environ.get("SMOKE_TARGET", "")
    if raw == _smoke_lib.SMOKE_TARGET_LOCAL:
        return None
    return (f"provider-weather.py is a local-only scenario: it turns the fake's quirks on, so it runs only "
            f"under SMOKE_TARGET=local (bin/local-smoke.py), never against {raw or 'a live target'!r}")


def sink_events(text: str, name: str) -> list[dict]:
    """The object argument of every `console.*("<name>", {...})` line in the
    local log sink's JSONL `text` (bin/_smoke_lib.LocalLogTail), in order."""
    out: list[dict] = []
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        logs = rec.get("logs") if isinstance(rec, dict) else None
        if not isinstance(logs, list):
            continue
        for entry in logs:
            msg = entry.get("message") if isinstance(entry, dict) else None
            if not isinstance(msg, list) or not msg:
                continue
            if len(msg) >= 2 and msg[0] == name and isinstance(msg[1], dict):
                out.append(msg[1])
            elif isinstance(msg[0], str) and msg[0].startswith(name + " {"):
                # debugLog's one string, `<name> {json}`.
                try:
                    obj = json.loads(msg[0][len(name) + 1:])
                except ValueError:
                    continue
                if isinstance(obj, dict):
                    out.append(obj)
    return out


def coordinator_runs(text: str, account: str) -> list[str]:
    """The ResolveCoordinator runs for `account` in `text`, in order: each
    resolve_coordinator_fired's kind, or "failed" for an alarm that threw."""
    want = account.lower()
    out: list[str] = []
    for line in text.splitlines():
        for name in ("resolve_coordinator_fired", "resolve_coordinator_alarm_failed"):
            for ev in sink_events(line, name):
                if str(ev.get("account") or "").lower() == want:
                    out.append(str(ev.get("kind")) if name == "resolve_coordinator_fired" else "failed")
    return out


def channel_subscription(webhooks: Mapping, channel_id: str | None) -> dict | None:
    """The fake's subscription for a D1 channel_id: a Google channel (its
    client-chosen id in meta.channelId) or a Graph subscription (its id)."""
    if not channel_id:
        return None
    for sub in webhooks.get("subscriptions") or []:
        if sub.get("id") == channel_id or (sub.get("meta") or {}).get("channelId") == channel_id:
            return sub
    return None


def finished_deliveries(webhooks: Mapping, sub_id: str, since_ms: int) -> list[dict]:
    """One subscription's finished deliveries (delivered, failed, skipped,
    dropped) enqueued at or after `since_ms` (fake clock), oldest first."""
    got = [d for d in webhooks.get("deliveries") or []
           if d.get("subscription") == sub_id and int(d.get("enqueuedAtMs") or 0) >= since_ms]
    return sorted(got, key=lambda d: (int(d.get("enqueuedAtMs") or 0), int(d.get("finishedAtMs") or 0)))


def delivered(d: Mapping) -> bool:
    """A delivery the worker accepted (Google's webhook answers 200, Graph's 202)."""
    return d.get("state") == "delivered" and 200 <= int(d.get("lastStatus") or 0) < 300


def sub_live(sub: Mapping, at_ms: int) -> bool:
    exp = sub.get("expiresAtMs")
    return exp is None or int(exp) > at_ms


def activation(name: str, account: str, *, params: Mapping | None = None, times: int | None = None,
               callers: list[str] | None = ("app",), modules: list[str] | None = None,
               routes: list[str] | None = None) -> dict:
    """One quirk activation (calendar-mocks PUT /__fake/quirks), scoped to
    `account` and, for a provider-call quirk, to the worker's own calls
    (callers ["app"]): the harness's reads stay well-behaved. A delivery
    quirk (webhook_*) has no caller: pass callers=None."""
    scope: dict = {}
    if callers:
        scope["callers"] = list(callers)
    scope["accounts"] = [account]
    if modules:
        scope["modules"] = list(modules)
    if routes:
        scope["routes"] = list(routes)
    act: dict = {"name": name}
    if params is not None:
        act["params"] = dict(params)
    act["scope"] = scope
    if times is not None:
        act["times"] = times
    return act


def fired(quirks_state: Mapping, name: str) -> int:
    """How often the active quirk `name` has applied (GET /__fake/quirks)."""
    return sum(int(q.get("fired") or 0) for q in quirks_state.get("active") or [] if q.get("name") == name)


@dataclass(frozen=True)
class Routes:
    module: str   # the calendar module's quirk scope
    insert: str   # an event create, as a quirk route glob
    read: str     # the webhook's incremental read


def routes(provider: str) -> Routes:
    if provider == "google":
        return Routes("google.calendar", "google.calendar/events.insert", "google.calendar/events.list")
    return Routes("graph-calendar", "graph-calendar/*events.create", "graph-calendar/*calendarView*")


def reorder_mode(provider: str) -> str:
    """Google coalesces a channel's pending notifications (calendar-mocks
    google.channels), so a later change can't overtake an earlier one on one
    channel: A's first notification is held, A's second change merges into
    it, and one late notification must replan both ("merged"). Graph sends
    one notification per change: the reorder runs within A's subscription."""
    return "merged" if provider == "google" else "within"


def refused_push_quirk(provider: str) -> str:
    """The quirk that has the provider refuse a principal's push channel."""
    return "push_https_only" if provider == "google" else "graph_subscription_refused"


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def overlapping(schedule: list[dict], span: tuple[str, str]) -> list[str]:
    """The task ids of `schedule`'s chunks overlapping the half-open `span`."""
    s, e = _instant(span[0]), _instant(span[1])
    return [c["task_id"] for c in schedule if _instant(c["start"]) < e and s < _instant(c["end"])]


GAP_THROTTLE_RESOLVE = ("one provider 429 on the resolve's calendar read is a 500 internal_error "
                        "(no retry, no 503 calendar_unavailable)")
# What the fix answers: the read retried (200), or the throttle said (502/503).
THROTTLE_RESOLVE_FIXED = ((200, None), (502, "calendar_unavailable"), (503, "calendar_unavailable"))


def throttle_resolve_gap(code: int, body: Mapping) -> tuple[list[str], str]:
    """A resolve whose calendar read was throttled once, against the known
    worker gap (_smoke_lib.gap_check, as LS3 records its gaps): today's 500
    internal_error passes with a KNOWN GAP line; the fix's 200 or
    502/503 calendar_unavailable fails as "gap closed"; anything else fails."""
    return _smoke_lib.gap_check("A's resolve with one throttled read", code, body, gap=GAP_THROTTLE_RESOLVE,
                                pinned=500, pinned_error="internal_error", fixed=THROTTLE_RESOLVE_FIXED)


def quirks_in_use(state: Mapping) -> str | None:
    """Why the scenario won't start over the fake's quirk state (GET
    /__fake/quirks): a campaign's --quirk or --quirk-profile is on, and every
    step's PUT replaces the fake's whole set. None when nothing is on."""
    profile = state.get("profile") or "default"
    active = [q.get("name") for q in state.get("active") or []]
    if profile == "default" and not active:
        return None
    return (f"the fake already has quirks on (profile {profile!r}, active {active}): provider-weather.py "
            "turns its own quirks on per step and each PUT /__fake/quirks replaces the whole set, so it "
            "won't run under a campaign's --quirk or --quirk-profile")


def merged_delivery_problems(got: list[dict], hold_ms: int) -> list[str]:
    """What's wrong with one subscription's deliveries for two changes the
    fake should have merged: exactly one, accepted, and held `hold_ms`."""
    shape = [(d.get("state"), d.get("lastStatus"), d.get("enqueuedAtMs"), d.get("finishedAtMs")) for d in got]
    if len(got) != 1:
        return [f"two changes made {len(got)} deliveries, expected one merged notification: {shape}"]
    d = got[0]
    if not delivered(d):
        return [f"the merged notification wasn't accepted: {shape}"]
    held = int(d.get("finishedAtMs") or 0) - int(d.get("enqueuedAtMs") or 0)
    if held < hold_ms:
        return [f"the notification went out after {held} ms, not held {hold_ms} ms: {shape}"]
    return []


def merged_replan_problems(fetched: list[list[str]], runs: list[str], changed: set[str]) -> list[str]:
    """What's wrong with the worker's handling of one merged notification:
    one webhook read that fetched every changed event, one replan."""
    problems: list[str] = []
    if len(fetched) != 1:
        problems.append(f"the merged notification made {len(fetched)} webhook reads, expected one: {fetched}")
    elif not changed <= set(fetched[0]):
        problems.append(f"the webhook read fetched {fetched[0]}, missing {sorted(changed - set(fetched[0]))}")
    if runs != ["replanned"]:
        problems.append(f"A's coordinator runs {runs}, expected one replan for both changes")
    return problems


def fetched_event_ids(text: str, owner: str) -> list[list[str]]:
    """The event ids each of `owner`'s webhook reads fetched (Google's
    dbg_webhook_fetch `events`), one list per read, in order."""
    want = owner.lower()
    return [[str(e.get("id")) for e in ev.get("events") or []]
            for ev in sink_events(text, "dbg_webhook_fetch") if str(ev.get("owner") or "").lower() == want]


def iso_ms(t: datetime) -> str:
    u = t.astimezone(timezone.utc)
    return u.strftime("%Y-%m-%dT%H:%M:%S.") + f"{u.microsecond // 1000:03d}Z"


_POLL_LINK = re.compile(r"https?://[^\s\"'<>]+/poll/[A-Za-z0-9_-]+\?t=[^\s\"'<>]+")


def poll_links(text: str) -> list[str]:
    out: list[str] = []
    for m in _POLL_LINK.finditer(text or ""):
        url = html.unescape(m.group(0))
        if url not in out:
            out.append(url)
    return out


# =============================================================================
# The scenario
# =============================================================================


@dataclass
class Who:
    email: str
    sched: SchedulerClient


@dataclass
class State:
    tz: str = ""
    monday: datetime | None = None
    task_ids: list = field(default_factory=list)
    plan_hash: str = ""
    channel_id: str = ""
    sub_id: str = ""
    # (calendar owner letter, event id, start, end) of every event made.
    events: list = field(default_factory=list)
    polls: list = field(default_factory=list)
    page_before: dict | None = None
    page_set: bool = False
    principal: str = ""
    principal_share: tuple | None = None   # (provider token, rule/permission id)


def _env_letter(environ: Mapping[str, str], prefix: str) -> tuple[str, str, str, str]:
    return (environ[f"{prefix}_BEARER"], environ[f"{prefix}_REFRESH"], environ[f"{prefix}_EXPECTED_EMAIL"],
            environ.get(f"{prefix}_CLIENT_ID", "smoke-cli"))


class Weather:
    def __init__(self, provider: str, environ: Mapping[str, str]):
        self.provider = provider
        self.environ = dict(environ)
        self.url = environ["SCHEDULER_URL"].rstrip("/")
        self.upstream = _smoke_lib.local_upstream_origin(environ)
        self.http = httpx.Client(timeout=60.0)

        def who(prefix: str) -> Who:
            bearer, refresh, email, client = _env_letter(environ, prefix)
            return Who(email, SchedulerClient(Identity(self.url, bearer, refresh, email, client)))

        self.a, self.b = who("A"), who("B")
        self.d1 = DevD1(repo_root=REPO)
        self.s = State()
        self.r = routes(provider)
        cast = json.loads((REPO / "worker" / "local" / "cast.json").read_text())[provider]
        self.invitees = list(cast["invitees"])
        self.cals: dict = {}
        # Set once the run turns a quirk on (cleanup clears only then).
        self.quirks_set = False

    # --- plumbing ---------------------------------------------------------

    def now(self) -> datetime:
        return datetime.now(timezone.utc)

    def fake_now_ms(self) -> int:
        return int(self.now().timestamp() * 1000)

    def cal(self, who: Who):
        if who.email not in self.cals:
            self.cals[who.email] = _smoke_lib.make_calendar_client(who.sched, self.provider)
        return self.cals[who.email]

    def api(self, who: Who, method: str, path: str, **kw) -> tuple[int, dict]:
        r = who.sched.request(method, path, **kw)
        return r.status_code, _smoke_lib.safe_json_body(r)

    def fake_get(self, path: str, **params) -> dict:
        r = self.http.get(f"{self.upstream}{path}", params=params or None)
        assert r.status_code == 200, f"GET {path}: {r.status_code} {r.text[:300]!r}"
        return r.json()

    def set_quirks(self, *acts: dict) -> None:
        self.quirks_set = True
        r = self.http.put(f"{self.upstream}/__fake/quirks", json={"quirks": list(acts)})
        assert r.status_code == 200, f"PUT /__fake/quirks: {r.status_code} {r.text[:300]!r}"

    def clear_quirks(self) -> None:
        r = self.http.put(f"{self.upstream}/__fake/quirks", json={})
        assert r.status_code == 200, f"PUT /__fake/quirks (clear): {r.status_code} {r.text[:300]!r}"

    def release_quirks(self) -> None:
        """Cleanup's clear, only when the run turned a quirk on: a SETUP
        refused over a campaign's quirks leaves them as they were."""
        if self.quirks_set:
            self.clear_quirks()

    def quirk_fired(self, name: str) -> int:
        return fired(self.fake_get("/__fake/quirks"), name)

    def webhooks(self) -> dict:
        return self.fake_get("/__fake/webhooks")

    def tail(self):
        t = _smoke_lib.LocalLogTail(keep=False, environ=self.environ)
        t.start()
        return t

    def wait_runs(self, tail, account: str, count: int = 1, timeout: float = WAIT_S) -> list[str]:
        """The coordinator runs for `account` since `tail` started, once
        there are `count` of them (or the timeout)."""
        deadline = time.monotonic() + timeout
        runs: list[str] = []
        while time.monotonic() < deadline:
            runs = coordinator_runs(tail.read(), account)
            if len(runs) >= count:
                break
            time.sleep(0.5)
        return runs

    def scheduled(self, tail, account: str) -> list[dict]:
        return [e for e in sink_events(tail.read(), "resolve_coordinator_scheduled")
                if str(e.get("account") or "").lower() == account.lower()]

    def wait_deliveries(self, sub_id: str, since_ms: int, pred: Callable[[list[dict]], bool], what: str,
                        timeout: float = WAIT_S) -> list[dict]:
        deadline = time.monotonic() + timeout
        got: list[dict] = []
        while time.monotonic() < deadline:
            got = finished_deliveries(self.webhooks(), sub_id, since_ms)
            if pred(got):
                return got
            time.sleep(0.25)
        raise AssertionError(f"timed out waiting for {what}: deliveries {[(d['state'], d.get('lastStatus')) for d in got]}")

    def week_covers(self) -> str:
        return iso_ms(self.s.monday + timedelta(days=2, hours=12))

    def latest_plan(self) -> dict:
        code, body = self.api(self.a, "GET", "/v1/plans/latest", params={"covers": self.week_covers()})
        assert code == 200 and body.get("plan"), f"GET /v1/plans/latest: {code} {body}"
        plan_hash = body["plan"]["plan_hash"]
        code, body = self.api(self.a, "GET", f"/v1/plans/{plan_hash}")
        assert code == 200 and isinstance(body.get("body"), dict), f"GET /v1/plans/{plan_hash}: {code} {body}"
        return {"plan_hash": plan_hash, "schedule": body["body"].get("schedule") or []}

    def our_chunks(self, plan: dict) -> list[dict]:
        return [c for c in plan.get("schedule") or [] if c.get("task_id") in self.s.task_ids]

    def event_spans(self, owner: Who | None = None) -> list[tuple[str, str]]:
        return [(s, e) for (w, _id, s, e) in self.s.events if owner is None or w == owner.email]

    def free_chunk(self, plan: dict) -> dict:
        """A chunk of ours in `plan` clear of every event the run made."""
        for c in self.our_chunks(plan):
            if not any(overlapping([c], span) for span in self.event_spans()):
                return c
        raise AssertionError(f"no chunk of the run's tasks clear of its events in plan {plan.get('plan_hash')}")

    def add_event(self, who: Who, start: str, end: str, label: str) -> str:
        eid = self.cal(who).create_event(f"{TITLE} {label}", start, end)
        self.s.events.append((who.email, eid, start, end))
        return eid

    def move_event(self, who: Who, eid: str, start: str, end: str) -> None:
        self.cal(who).move_event(eid, start, end)
        self.s.events = [(w, i, start, end) if i == eid else (w, i, s, e) for (w, i, s, e) in self.s.events]

    def change_on_a(self, label: str) -> tuple[str, str]:
        """An event on A's calendar exactly over one of the latest plan's
        chunks (clear of the run's earlier events): the replan must move it."""
        chunk = self.free_chunk(self.latest_plan())
        self.add_event(self.a, chunk["start"], chunk["end"], label)
        return chunk["start"], chunk["end"]

    def assert_replanned_clear(self, tail, what: str) -> dict:
        runs = self.wait_runs(tail, self.a.email)
        assert runs and runs[-1] == "replanned", f"{what}: A's coordinator runs {runs}, expected a replan"
        plan = self.latest_plan()
        hit = {span: overlapping(self.our_chunks(plan), span) for span in self.event_spans(self.a)}
        hit = {k: v for k, v in hit.items() if v}
        assert not hit, f"{what}: plan {plan['plan_hash']} still places chunks over A's events: {hit}"
        self.s.plan_hash = plan["plan_hash"]
        return plan

    def channel_row(self, who: Who) -> dict:
        rows = self.d1.query("SELECT channel_id, channel_expires_at FROM calendar_sync "
                             f"WHERE owner_subject = {sql_str(who.email)}")
        assert rows and rows[0].get("channel_id"), f"{who.email} has no push channel in calendar_sync: {rows}"
        return rows[0]

    def live_sub_of(self, who: Who) -> dict:
        row = self.channel_row(who)
        sub = channel_subscription(self.webhooks(), row["channel_id"])
        assert sub is not None, f"{who.email}'s channel {row['channel_id']} is unknown to the fake"
        assert sub_live(sub, self.fake_now_ms()), f"{who.email}'s channel {row['channel_id']} has expired in the fake"
        return sub

    def outbox(self) -> dict:
        return self.fake_get("/__fake/outbox", source="mail")

    def mail_to(self, address: str, since_ms: int, subject_has: str = "") -> list[dict]:
        out = []
        for m in (self.outbox().get("outboxes") or {}).get("mail") or []:
            if int(m.get("sentAtMs") or 0) < since_ms:
                continue
            if address.lower() not in {(t.get("address") or "").lower() for t in m.get("to") or []}:
                continue
            if subject_has.lower() not in (m.get("subject") or "").lower():
                continue
            out.append(m)
        return out

    def wait_mail(self, address: str, since_ms: int, subject_has: str) -> list[dict]:
        deadline = time.monotonic() + WAIT_S
        got: list[dict] = []
        while time.monotonic() < deadline:
            got = self.mail_to(address, since_ms, subject_has)
            if got:
                return got
            time.sleep(0.5)
        raise AssertionError(f"no mail to {address} with {subject_has!r} since {since_ms}")

    def jump_to(self, instant: datetime) -> None:
        assert instant > self.now(), f"clock jump to {instant.isoformat()} is not forward of {self.now().isoformat()}"
        _local_clock.jump(self.url, instant=instant)

    def force(self, cron: str, event: str) -> dict | None:
        resp, log_path = _smoke_lib.force_scheduled_cron(REPO, cron)
        try:
            assert resp.status_code == 200, f"forced cron {cron!r}: {resp.status_code} {resp.text[:300]!r}"
            return _smoke_lib.parse_sweep_summary(log_path.read_text(errors="replace"), event)
        finally:
            log_path.unlink(missing_ok=True)

    # --- steps ------------------------------------------------------------

    def setup(self) -> None:
        vars_ = _smoke_lib.fetch_local_vars(self.url)
        need = {"MEETING_POLL_ENABLED": "true", "BOOKING_PAGE_ENABLED": "true", "DEBUG_LOG": "true",
                "DELEGATION_ENABLED": "true"}
        wrong = {k: vars_.get(k) for k, v in need.items() if vars_.get(k) != v}
        assert not wrong, f"the stack's env block lacks {wrong} (the smoke deployments' blocks set them)"
        busy = quirks_in_use(self.fake_get("/__fake/quirks"))
        assert busy is None, busy
        for label, who in (("A", self.a), ("B", self.b)):
            _smoke_lib.preflight_whoami(who.sched, who.email, self.provider, label)
        sub = self.live_sub_of(self.a)
        self.s.sub_id = sub["id"]
        self.s.channel_id = self.channel_row(self.a)["channel_id"]
        self.live_sub_of(self.b)
        code, body = self.api(self.a, "GET", "/v1/timezone")
        assert code == 200, f"GET /v1/timezone: {code} {body}"
        self.s.tz = body["tz"]
        local = self.now().astimezone(ZoneInfo(self.s.tz)).date()
        monday = local + timedelta(days=7 - local.weekday())
        self.s.monday = datetime(monday.year, monday.month, monday.day, tzinfo=ZoneInfo(self.s.tz))
        for i in range(4):
            code, body = self.api(self.a, "POST", "/v1/tasks", json={
                "title": f"{TITLE} task {i}", "context": "deep", "priority": 75, "duration_minutes": 60,
                # The resolve window's own form (_smoke_lib.post_resolve), so
                # the week's resolve claims them.
                "earliest_start": f"{self.s.monday.date().isoformat()}T00:00", "deadline": None, "preferred_windows": [],
                "dependencies": [], "pinned_at": None, "source": {"kind": "mcp", "external_id": f"ls5-{i}"},
                "status": "pending"})
            assert code in (200, 201), f"POST /v1/tasks: {code} {body}"
            self.s.task_ids.append(body["id"])
        code, body = _smoke_lib.post_resolve(self.a.sched, self.s.monday.date())
        assert code == 200 and body.get("plan_hash"), f"baseline resolve: {code} {body}"
        chunks = [c for c in body.get("schedule") or [] if c.get("task_id") in self.s.task_ids]
        assert len(chunks) >= len(self.s.task_ids), (
            f"the baseline plan placed {len(chunks)} chunks of 4 tasks: dropped {body.get('dropped')}, "
            f"window {body.get('window')}, schedule {(body.get('schedule') or [])[:3]}, keys {sorted(body)}")
        self.s.plan_hash = body["plan_hash"]

    def wh_base(self) -> None:
        tail = self.tail()
        since = self.fake_now_ms()
        self.change_on_a("base")
        got = self.wait_deliveries(self.s.sub_id, since, lambda d: any(x["state"] == "delivered" for x in d),
                                   "A's notification")
        assert [delivered(d) for d in got] == [True], f"deliveries {got}"
        self.assert_replanned_clear(tail, "WH-BASE")

    def wh_drop(self) -> None:
        tail = self.tail()
        since = self.fake_now_ms()
        self.set_quirks(activation("webhook_drop", self.a.email, times=1, callers=None))
        try:
            span = self.change_on_a("dropped")
            got = self.wait_deliveries(self.s.sub_id, since, lambda d: bool(d), "the dropped notification")
            assert self.quirk_fired("webhook_drop") == 1, "webhook_drop never fired"
        finally:
            self.clear_quirks()
        time.sleep(QUIET_S)
        got = finished_deliveries(self.webhooks(), self.s.sub_id, since)
        assert [d["state"] for d in got] == ["dropped"], f"deliveries after the drop: {[d['state'] for d in got]}"
        assert not self.scheduled(tail, self.a.email), "the worker scheduled a run off a dropped notification"
        plan = self.latest_plan()
        assert plan["plan_hash"] == self.s.plan_hash and overlapping(self.our_chunks(plan), span), (
            f"the plan moved ({plan['plan_hash']} vs {self.s.plan_hash}) although the notification was lost")
        tail = self.tail()
        self.change_on_a("after drop")
        self.assert_replanned_clear(tail, "WH-DROP recovery")

    def wh_dup(self) -> None:
        tail = self.tail()
        since = self.fake_now_ms()
        self.set_quirks(activation("webhook_duplicate", self.a.email, times=1, callers=None))
        try:
            self.change_on_a("duplicated")
            got = self.wait_deliveries(self.s.sub_id, since, lambda d: len(d) >= 2, "two deliveries")
            assert self.quirk_fired("webhook_duplicate") == 1, "webhook_duplicate never fired"
        finally:
            self.clear_quirks()
        assert [delivered(d) for d in got] == [True, True], f"deliveries {got}"
        self.assert_replanned_clear(tail, "WH-DUP")
        time.sleep(QUIET_S + DEBOUNCE_S / 2)
        runs = coordinator_runs(tail.read(), self.a.email)
        assert runs == ["replanned"], f"two deliveries of one change ran A's coordinator {runs}"
        mails = self.mail_to(self.a.email, since)
        assert len(mails) == 1, f"replan mails to A for one duplicated change: {[m.get('subject') for m in mails]}"

    def wh_reorder(self) -> None:
        if reorder_mode(self.provider) == "merged":
            self._wh_merged()
            return
        tail = self.tail()
        since = self.fake_now_ms()
        chunk = self.free_chunk(self.latest_plan())
        self.set_quirks(activation("webhook_delay", self.a.email, params={"ms": REORDER_HOLD_MS}, times=1,
                                   callers=None))
        try:
            first = self.add_event(self.a, chunk["start"], chunk["end"], "reordered")
            assert self.quirk_fired("webhook_delay") == 1, "webhook_delay never fired"
            self.set_quirks(activation("webhook_reorder", self.a.email, times=1, callers=None))
            target = next(c for c in self.our_chunks(self.latest_plan())
                          if c["start"] != chunk["start"]
                          and not any(overlapping([c], s) for s in self.event_spans()))
            self.move_event(self.a, first, target["start"], target["end"])
            assert self.quirk_fired("webhook_reorder") == 1, "webhook_reorder never fired"
        finally:
            self.clear_quirks()
        mine = self.wait_deliveries(self.s.sub_id, since, lambda d: len(d) >= 2
                                    and all(x["state"] == "delivered" for x in d), "A's deliveries",
                                    timeout=REORDER_HOLD_MS / 1000 + WAIT_S)
        # The create (enqueued first) finished last.
        assert mine[0]["finishedAtMs"] > mine[1]["finishedAtMs"], (
            f"the create's notification wasn't overtaken: {[(d['enqueuedAtMs'], d['finishedAtMs']) for d in mine]}")
        self.assert_replanned_clear(tail, "WH-REORDER")

    def _wh_merged(self) -> None:
        """Google: A's first notification is held; A's second change, made
        while it waits, merges into it (the channel coalesces); the one late
        notification's read must fetch both changes and its one replan
        clear both events."""
        tail = self.tail()
        since = self.fake_now_ms()
        plan = self.latest_plan()
        self.set_quirks(activation("webhook_delay", self.a.email, params={"ms": REORDER_HOLD_MS}, times=1,
                                   callers=None))
        try:
            first = self.free_chunk(plan)
            held = self.add_event(self.a, first["start"], first["end"], "held")
            assert self.quirk_fired("webhook_delay") == 1, "webhook_delay never fired"
            second = self.free_chunk(plan)
            merged = self.add_event(self.a, second["start"], second["end"], "merged")
        finally:
            self.clear_quirks()
        self.wait_deliveries(self.s.sub_id, since, lambda d: any(delivered(x) for x in d), "the merged delivery",
                             timeout=REORDER_HOLD_MS / 1000 + WAIT_S)
        time.sleep(QUIET_S)
        problems = merged_delivery_problems(finished_deliveries(self.webhooks(), self.s.sub_id, since),
                                            REORDER_HOLD_MS)
        assert not problems, "; ".join(problems)
        self.assert_replanned_clear(tail, "WH-REORDER")
        time.sleep(DEBOUNCE_S / 2)
        text = tail.read()
        problems = merged_replan_problems(fetched_event_ids(text, self.a.email),
                                          coordinator_runs(text, self.a.email), {held, merged})
        assert not problems, "; ".join(problems)

    def sync_gone(self) -> None:
        tail = self.tail()
        self.set_quirks(activation("sync_token_gone", self.a.email, times=1, modules=[self.r.module]))
        try:
            self.change_on_a("token gone")
            self.assert_replanned_clear(tail, "SYNC-GONE")
            assert self.quirk_fired("sync_token_gone") == 1, "sync_token_gone never fired"
        finally:
            self.clear_quirks()
        paths = [e.get("path") for e in sink_events(tail.read(), "dbg_webhook_fetch")
                 if str(e.get("owner") or "").lower() == self.a.email.lower()]
        assert paths and paths[0] == "full_resync", f"A's webhook fetch paths with the token refused: {paths}"
        tail = self.tail()
        self.change_on_a("after resync")
        self.assert_replanned_clear(tail, "SYNC-GONE next change")
        paths = [e.get("path") for e in sink_events(tail.read(), "dbg_webhook_fetch")
                 if str(e.get("owner") or "").lower() == self.a.email.lower()]
        assert paths and paths[0] == "incremental", f"A's next webhook fetch paths: {paths}"

    def throttle_wh(self) -> None:
        tail = self.tail()
        self.set_quirks(activation("throttle", self.a.email, params={"status": 429, "n": 1},
                                   modules=[self.r.module]))
        try:
            self.change_on_a("throttled")
            runs = self.wait_runs(tail, self.a.email)
            assert self.quirk_fired("throttle") == 1, "the throttle never fired"
        finally:
            self.clear_quirks()
        assert runs == ["failed"], f"A's coordinator under a throttled read: {runs}, expected the run to fail"
        plan = self.latest_plan()
        assert plan["plan_hash"] == self.s.plan_hash, "a plan was made although the read was throttled"
        tail = self.tail()
        self.change_on_a("after throttle")
        self.assert_replanned_clear(tail, "THROTTLE-WH recovery")

    def throttle_slots(self) -> None:
        rows = self.d1.query("SELECT owner_subject, slug, body FROM config_booking_page "
                             f"WHERE owner_subject = {sql_str(self.a.email)}")
        self.s.page_before = rows[0] if rows else None
        self.s.page_set = True
        code, body = self.api(self.a, "PUT", "/v1/booking-page", json={
            "slug": SLUG, "enabled": True, "durations_minutes": [30], "min_notice_minutes": 90,
            "horizon_days": 14, "bookable_over_movable_meetings": False,
            "location": {"modes": [{"kind": "phone"}]}})
        assert code == 200, f"PUT /v1/booking-page: {code} {body}"
        burst = 2
        self.set_quirks(activation("throttle", self.a.email, params={"status": 429, "n": burst},
                                   modules=[self.r.module]))
        try:
            answers = []
            for _ in range(burst + 1):
                r = self.http.get(f"{self.url}/book/{SLUG}/slots", params={"duration": 30})
                answers.append((r.status_code, _smoke_lib.safe_json_body(r).get("error"),
                                bool(_smoke_lib.safe_json_body(r).get("slots"))))
            n = self.quirk_fired("throttle")
        finally:
            self.clear_quirks()
        assert answers == [(502, "calendar_unavailable", False)] * burst + [(200, None, True)], (
            f"slots through a {burst}-call throttle burst: {answers}")
        # The fake counts every request the activation matched, refused or
        # let through: one calendar read per slots request.
        assert n == burst + 1, f"the throttle matched {n} reads, expected {burst + 1} (one per slots request)"

    def throttle_resolve(self) -> None:
        self.set_quirks(activation("throttle", self.a.email, params={"status": 429, "n": 1},
                                   modules=[self.r.module]))
        try:
            code, body = _smoke_lib.post_resolve(self.a.sched, self.s.monday.date())
            n = self.quirk_fired("throttle")
        finally:
            self.clear_quirks()
        assert n == 1, f"the throttle fired {n} times on one resolve"
        errs, line = throttle_resolve_gap(code, body)
        print(line, file=sys.stderr)
        assert not errs, "; ".join(errs)

    def _poll(self, name: str, quirk: dict) -> tuple[str, int]:
        invitee = self.invitees[0]
        local = self.now().astimezone(ZoneInfo(self.s.tz)).date()
        start = local + timedelta(days=2)
        since = self.fake_now_ms()
        code, body = self.api(self.a, "POST", "/v1/polls", json={
            "title": f"{TITLE} {name}", "invitees": [{"email": invitee, "name": "invitee"}], "durationMin": 30,
            "rangeStart": start.isoformat(), "rangeEnd": (start + timedelta(days=3)).isoformat(),
            "deadlineUtc": iso_ms(self.now() + timedelta(hours=30)),
            "location": {"kind": "phone", "detail": "+61 4 0000 0000"}, "guestLink": False})
        assert code == 201, f"create poll {name}: {code} {body}"
        poll_id = body["id"]
        self.s.polls.append(poll_id)
        link = None
        deadline = time.monotonic() + WAIT_S
        while link is None and time.monotonic() < deadline:
            for m in self.mail_to(invitee, since, f"{TITLE} {name}"):
                found = [u for u in poll_links((m.get("text") or "") + (m.get("html") or "")) if f"/poll/{poll_id}?" in u]
                link = found[0] if found else link
            time.sleep(0.5)
        assert link, f"no poll link in {invitee}'s invite to {name}"
        token = urllib.parse.parse_qs(urllib.parse.urlsplit(link).query)["t"][0]
        r = self.http.get(f"{self.url}/poll/{poll_id}/grid", params={"t": token})
        assert r.status_code == 200, f"GET grid: {r.status_code}"
        cells = r.json()["paintableCells"]
        assert len(cells) >= 6, f"only {len(cells)} paintable cells"
        tail = self.tail()
        self.set_quirks(quirk)
        try:
            r = self.http.put(f"{self.url}/poll/{poll_id}/response", params={"t": token},
                              json={"cells": [{"cell": c, "state": "free"} for c in cells[:8]], "hideName": False,
                                    "name": "invitee"})
            assert r.status_code == 200, f"the response: {r.status_code} {r.text[:300]!r}"
            status = None
            deadline = time.monotonic() + WAIT_S
            while time.monotonic() < deadline:
                code, body = self.api(self.a, "GET", f"/v1/polls/{poll_id}")
                status = body.get("status")
                if status != "open":
                    break
                time.sleep(0.5)
            n = self.quirk_fired(quirk["name"])
        finally:
            self.clear_quirks()
        assert status == "needs_attention", f"{name}: poll {status!r} after the walk, expected needs_attention"
        self.wait_mail(self.a.email, since, "Action needed")
        bookings = self.d1.query(f"SELECT status FROM bookings WHERE poll_id = {sql_str(poll_id)}")
        assert all(b["status"] != "confirmed" for b in bookings), f"{name}: a booking was confirmed: {bookings}"
        self._tail_text = tail.read()
        return poll_id, n

    def poll_capped(self) -> None:
        quirk = activation("throttle", self.a.email, params={"status": 503}, modules=[self.r.module],
                           routes=[self.r.insert])
        poll_id, n = self._poll("capped", quirk)
        capped = [e for e in sink_events(self._tail_text, "poll_booking_walk_capped") if e.get("pollId") == poll_id]
        assert capped == [{"pollId": poll_id, "failures": MAX_WRITE_FAILURES_PER_WALK}], (
            f"poll_booking_walk_capped lines: {capped}")
        assert n == MAX_WRITE_FAILURES_PER_WALK, (
            f"event creates refused: {n}, expected the walk to stop at {MAX_WRITE_FAILURES_PER_WALK}")

    def poll_rejected(self) -> None:
        quirk = activation("calendar_write_rejected", self.a.email, modules=[self.r.module])
        poll_id, n = self._poll("rejected", quirk)
        rejected = [e for e in sink_events(self._tail_text, "poll_booking_write_rejected") if e.get("pollId") == poll_id]
        assert len(rejected) == 1, f"poll_booking_write_rejected lines: {rejected}"
        assert n == 1, f"event creates refused: {n}, expected the walk to stop at the first"

    def renew(self) -> None:
        before = self.channel_row(self.a)
        expires = _instant(before["channel_expires_at"])
        self.jump_to(expires - RENEW_LEAD)
        summary = self.force(CLEANUP_CRON, "subscription_renewal")
        assert summary is not None and int(summary.get("renewed", 0)) >= 1 and int(summary.get("failed", 1)) == 0, (
            f"subscription_renewal 47 h before A's channel expires: {summary}")
        after = self.channel_row(self.a)
        assert _instant(after["channel_expires_at"]) > expires, (
            f"A's channel expiry {after['channel_expires_at']} not moved past {before['channel_expires_at']}")
        sub = self.live_sub_of(self.a)
        self.s.sub_id, self.s.channel_id = sub["id"], after["channel_id"]
        self._delivered_and_run("renewed")

    def _delivered_and_run(self, label: str) -> None:
        tail = self.tail()
        since = self.fake_now_ms()
        start = self.now() + timedelta(days=1)
        start = start.replace(minute=0, second=0, microsecond=0)
        self.add_event(self.a, iso_ms(start), iso_ms(start + timedelta(minutes=30)), label)
        got = self.wait_deliveries(self.s.sub_id, since, lambda d: any(x["state"] == "delivered" for x in d),
                                   f"A's notification on the {label} channel")
        assert delivered(got[0]), f"delivery {got[0]}"
        runs = self.wait_runs(tail, self.a.email)
        assert runs and runs[-1] != "failed", f"A's coordinator after a {label}-channel delivery: {runs}"

    def expiry(self) -> None:
        row = self.channel_row(self.a)
        expires = _instant(row["channel_expires_at"])
        self.jump_to(expires + timedelta(minutes=5))
        tail = self.tail()
        since = self.fake_now_ms()
        start = self.now() + timedelta(days=1)
        start = start.replace(minute=0, second=0, microsecond=0)
        self.add_event(self.a, iso_ms(start), iso_ms(start + timedelta(minutes=30)), "dark")
        time.sleep(QUIET_S)
        assert finished_deliveries(self.webhooks(), self.s.sub_id, since) == [], "an expired channel delivered"
        assert not self.scheduled(tail, self.a.email), "the worker ran off an expired channel"
        summary = self.force(CLEANUP_CRON, "subscription_renewal")
        assert summary is not None and int(summary.get("renewed", 0)) >= 1 and int(summary.get("failed", 1)) == 0, (
            f"subscription_renewal past A's channel expiry: {summary}")
        sub = self.live_sub_of(self.a)
        self.s.sub_id, self.s.channel_id = sub["id"], self.channel_row(self.a)["channel_id"]
        self._delivered_and_run("re-subscribed")

    def _share_with_a(self, principal: str) -> None:
        """The principal (never signed in to Optical; its token from the
        fake by address) gives A write access to its calendar."""
        token = _smoke_lib.local_fake_token_for(principal, self.provider, environ=self.environ)
        auth = {"Authorization": f"Bearer {token}"}
        if self.provider == "google":
            url = _smoke_lib.local_provider_url(GOOGLE_ACL, self.environ)
            r = self.http.post(url, headers=auth, json={"role": "writer", "scope": {"type": "user", "value": self.a.email}})
        else:
            url = _smoke_lib.local_provider_url(GRAPH_PERMISSIONS, self.environ)
            r = self.http.post(url, headers=auth, json={
                "emailAddress": {"address": self.a.email, "name": "A"}, "role": "write",
                "isInsideOrganization": True, "isRemovable": True})
        assert r.status_code in (200, 201), f"{principal} sharing its calendar with A: {r.status_code} {r.text[:300]!r}"
        self.s.principal_share = (token, r.json()["id"])

    def _unshare(self) -> None:
        if self.s.principal_share is None:
            return
        token, rid = self.s.principal_share
        base = GOOGLE_ACL if self.provider == "google" else GRAPH_PERMISSIONS
        r = self.http.delete(_smoke_lib.local_provider_url(f"{base}/{urllib.parse.quote(rid, safe='')}", self.environ),
                             headers={"Authorization": f"Bearer {token}"})
        assert r.status_code in (200, 204, 404), f"removing the principal's share: {r.status_code} {r.text[:200]!r}"
        self.s.principal_share = None

    def push_refused(self) -> None:
        principal = self.invitees[1]
        self.s.principal = principal
        self._share_with_a(principal)
        quirk = refused_push_quirk(self.provider)
        if self.provider == "google":
            # events.watch checks it against the watching token's account
            # (the delegate, A) and no caller.
            act = activation(quirk, self.a.email, callers=None)
        else:
            act = activation(quirk, principal, routes=["graph-subscriptions/subscriptions.create/delegated"])
        tail = self.tail()
        self.set_quirks(act)
        try:
            r = self.a.sched.request("GET", "/v1/tasks", on_behalf_of=principal)
            assert r.status_code == 200 and (r.headers.get("Optical-Acting-For") or "").lower() == principal, (
                f"A's first act-as call for {principal}: {r.status_code} {r.text[:300]!r}")
            deadline = time.monotonic() + WAIT_S
            boot: list[dict] = []
            while not boot and time.monotonic() < deadline:
                boot = sink_events(tail.read(), "delegation_bootstrap_subscribe")
                time.sleep(0.5)
            n = self.quirk_fired(quirk)
        finally:
            self.clear_quirks()
        assert boot == [{"subscribed": False, "skipped": "poll_fallback"}], f"delegation_bootstrap_subscribe: {boot}"
        assert n == 1, f"{quirk} fired {n} times, expected the one subscription it refused"
        fallback = sink_events(tail.read(), "delegation_poll_fallback")
        assert len(fallback) == 1 and fallback[0].get("provider") == self.provider, f"delegation_poll_fallback: {fallback}"
        rows = self.d1.query("SELECT channel_id FROM calendar_sync WHERE owner_subject = "
                             f"{sql_str(principal)} AND channel_id IS NOT NULL")
        assert not rows, f"the refused principal has a channel: {rows}"
        tail = self.tail()
        summary = self.force(DECLINE_CRON, "delegated_poll_pass")
        assert summary is not None and int(summary.get("polled", 0)) == 1 and int(summary.get("failed", 1)) == 0, (
            f"the */5 poll pass: {summary}")
        runs = self.wait_runs(tail, principal)
        assert runs and runs[-1] != "failed", f"{principal}'s coordinator after the poll pass: {runs}"

    def _undo_principal(self) -> list[str]:
        """The act-as pair and what its bootstrap made: the delegation, the
        principal's users and calendar_sync rows, and the share."""
        problems: list[str] = []
        p = self.s.principal
        if not p:
            return problems
        for stmt in (f"DELETE FROM delegations WHERE owner_subject = {sql_str(p)}",
                     f"DELETE FROM calendar_sync WHERE owner_subject = {sql_str(p)}",
                     f"DELETE FROM users WHERE subject = {sql_str(p)}"):
            try:
                self.d1.execute(stmt)
            except Exception as e:  # noqa: BLE001
                problems.append(f"D1: {type(e).__name__}: {e}")
        try:
            self._unshare()
        except Exception as e:  # noqa: BLE001
            problems.append(f"the principal's share: {type(e).__name__}: {e}")
        return problems

    def steps(self) -> list:
        fns = (self.setup, self.wh_base, self.wh_drop, self.wh_dup, self.wh_reorder, self.sync_gone, self.throttle_wh,
               self.throttle_slots, self.throttle_resolve, self.poll_capped, self.poll_rejected, self.renew,
               self.expiry, self.push_refused)
        return [Step(label, (fn.__doc__ or "").strip(), fn) for label, fn in zip(LABELS, fns)]

    # --- cleanup ----------------------------------------------------------

    def cleanup(self) -> list[str]:
        """Remove what the run created so local-smoke's cleanup diff is
        empty. Returns the problems."""
        problems: list[str] = []
        try:
            self.release_quirks()
        except Exception as e:  # noqa: BLE001
            problems.append(f"clearing quirks: {type(e).__name__}: {e}")
        # First: while A delegates for anyone, A's own calls must name an owner.
        problems += self._undo_principal()
        for who in (self.a, self.b):
            mine = {i for (w, i, _s, _e) in self.s.events if w == who.email}
            try:
                cal = self.cal(who)
                now = self.now()
                lo, hi = (now - timedelta(days=40)).isoformat(), (now + timedelta(days=40)).isoformat()
                for e in cal.list_events(lo, hi):
                    if e.get("id") in mine or (e.get("summary") or "").startswith(TITLE):
                        mine.add(e["id"])
                        cal.delete_event(e["id"])
                left = [e["id"] for e in cal.list_events(lo, hi) if e.get("id") in mine]
                if left:
                    problems.append(f"{who.email}'s calendar still holds {left}")
            except Exception as e:  # noqa: BLE001 — report, then go on
                problems.append(f"calendar cleanup for {who.email}: {type(e).__name__}: {e}")
        polls = ", ".join(sql_str(p) for p in self.s.polls) or "NULL"
        tasks = ", ".join(sql_str(t) for t in self.s.task_ids) or "NULL"
        sql = [
            f"DELETE FROM tasks WHERE id IN ({tasks})",
            f"DELETE FROM poll_responses WHERE invitee_id IN (SELECT id FROM poll_invitees WHERE poll_id IN ({polls}))",
            f"DELETE FROM poll_invitees WHERE poll_id IN ({polls})",
            f"DELETE FROM bookings WHERE poll_id IN ({polls})",
            f"DELETE FROM polls WHERE id IN ({polls})",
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
        for who in (self.a, self.b):
            who.sched.close()
        self.http.close()


def main(argv: list[str] | None = None) -> int:
    reason = target_refusal(os.environ)
    if reason:
        raise SystemExit(f"REFUSING TO RUN: {reason}")
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--provider", choices=("google", "microsoft"), required=True,
                    help="the stack's provider (local-smoke: --provider {provider})")
    args = ap.parse_args(argv)
    scenario = Weather(args.provider, os.environ)
    cleanup_errors: list[str] = []
    try:
        results = _smoke_lib.run_steps(scenario.steps())
    finally:
        cleanup_errors = scenario.cleanup()
        scenario.teardown()
    out = _smoke_lib.format_summary(results, list(LABELS), skip_aware=True)
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    for line in out:
        print(line)
    ok = len(results) == len(LABELS) and all(r.passed for r in results) and not cleanup_errors
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
