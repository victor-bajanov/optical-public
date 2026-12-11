#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "httpx>=0.27",
#     "python-dateutil>=2.9",
#     "rich>=13.7",
# ]
# ///
"""ms-smoke: Microsoft 365 (Outlook) calendar provider smoke harness (scheduler-dev only).

See internal design notes (Task 15) and
docs/runbook.md §O. Mirrors bin/regression-smoke.py's per-level structure (each
step is self-contained: seeds its own fixtures, tears them down) and
bin/meeting-smoke.py's Identity/ScenarioResult conventions, adapted for a
single Microsoft-provider organiser plus one cross-tenant attendee address.

Steps (selectable via --levels, default all "1,2,3,4,5,6"; run in ascending
order — 3 is a hard gate, see below):
  1. Gate probe    — MS_PROVIDER_ENABLED is on: a 302 to the deployment's own
     Microsoft authorize endpoint (tenant, client id, flag-driven scopes).
  2. Chunks        — resolve+commit places a task; its Outlook chunk events
     match its schedule entries (chunk id, start, end) and the commit count.
  3. Ext-prop gate — THE SPIKE VALIDATION (runbook §O). Fetch a created chunk
     event raw via Graph and confirm scheduler_chunk_id survives a second
     resolve (the worker's own read of it): the same event id stays at the
     same start/end, no duplicate, no re-create. On
     failure this step prints a loud FAIL and any later step requested in the
     same invocation is skipped — per the plan, do not build further on this
     property until it is fixed (see the open-extensions fallback, runbook §O).
  4. Webhook replan — subscribed=true and a live Graph channel in
     calendar_sync; a new conflicting Outlook event triggers the subscription
     -> a push-driven replan (next_sync_token advances) with a render_snapshot,
     no chunk over the conflict, and (Mail.Read deployments) the replan email
     in Sent Items.
  5. Done category — 5a: on the NULL done_color_id floor, tagging a chunk with
     the "Optical Done" category flips the task to done on the next resolve,
     with a colour chunk_completions row on that event; 5b: API done/undone
     adds/removes only the done category, keeping the user's own.
  6. Meeting freebusy degrade — an owned meeting with a cross-tenant attendee
     (no Exchange org relationship, so getSchedule can't read them — this is
     the DEFAULT unshared state for two unrelated M365 tenants, unlike Google
     where an explicit ACL revoke is needed) surfaces
     attendee_availability_unknown; degrade-to-immovable is asserted on the
     meeting task's movable_verdict, its absence from the schedule and an
     unmoved Outlook event after commit (bug_meeting_unknown_freebusy_moved).
     SKIP only when the deployed OWNED_MEETINGS_ENABLED is off.

Every sweep re-lists; leftover [ms-smoke] events or ms-smoke-* tasks print
CLEANUP RESIDUE and fail the run (exit 1).

PREREQUISITE (this harness does not, and cannot, automate it — mirrors how
meeting-smoke documents its calendar.acls re-consent prerequisite): a
Microsoft-provider identity must already be signed in. Run once, interactively:

  ./bin/mint-token.py --provider microsoft \\
      --url https://scheduler-dev.example.com --client-id smoke-cli

and export the two printed lines (SCHEDULER_BEARER, SCHEDULER_REFRESH_TOKEN)
alongside EXPECTED_TEST_ACCOUNT=<that Microsoft account's email>. Step 6 also
needs MS2_ATTENDEE_EMAIL (any mailbox address in a *different* M365 tenant —
no scheduler login required for it, it is only ever used as an attendee
address). Steps 1, 4 and 6 need CLOUDFLARE_API_TOKEN (they read the deployed
Worker's vars). Steps 4 and 5 need D1_DATABASE_ID (the target env's database
id — scheduler-dev's for dev): step 4 reads calendar_sync, step 5 reads
chunk_completions and sets users.done_color_id for the test account (NULL for
5a, "Optical Done" for 5b), since there is no API
write path for it (runbook §I); its cleanup RESTORES whatever value was there
before the step ran (NULL included) rather than unconditionally clearing it —
see Card H (internal design notes) for the 2026-08-21 outage
this fixed.

GAPS FOUND BY STATIC REVIEW WHILE BUILDING THIS HARNESS — both fixed pre-merge
(commit 5f734c3), not introduced or fixed by the harness itself:
  - worker/src/handlers/calendar-access-token.ts called
    defaultIdentityProvider(c.env) with NO provider argument, so it always
    resolved the GOOGLE IdentityProvider regardless of the caller's own
    provider. Every GraphClient call in this harness (which mints its Graph
    token via GET /v1/calendar-access-token, mirroring meeting-smoke's
    CalendarClient) would have failed or misbehaved for a Microsoft-provider
    subject. Fixed: the route now resolves the provider first
    (getSubjectProvider(...) -> defaultIdentityProvider(env, provider)).
  - worker/src/providers/microsoft-calendar-provider.ts fetchEventsInWindow
    requested only startDateTime/endDateTime on /me/calendarView/delta — no
    $expand=singleValueExtendedProperties(...). Fixed: the initial delta
    request now sends $expand=singleValueExtendedProperties($filter=...) for
    both scheduler_chunk_id and optical_meeting_task_id.
  Both fixes are unit-tested but NOT yet verified against live Graph — step 3
  below (the ext-prop round-trip gate) remains a required LIVE validation
  before this feature ships, not a settled fact.

LIVE-RUN NOTE: always redirect this harness's output to a file (memory:
buffer overflow otherwise), e.g.
    op run --env-file=.env -- uv run bin/ms-smoke.py >/tmp/ms-smoke.log 2>&1
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import sys
import time as _time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, TypeVar
from urllib.parse import parse_qs, urlparse

import httpx
from dateutil import tz
from rich.console import Console

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
DevD1 = _smoke_lib.DevD1
set_done_color_id = _smoke_lib.set_done_color_id
get_done_color_id = _smoke_lib.get_done_color_id
TokenAuthedClient = _smoke_lib.TokenAuthedClient
assert_dev_db = _smoke_lib.assert_dev_db
assert_dev_url = _smoke_lib.assert_dev_url
assert_env_consistent = _smoke_lib.assert_env_consistent
post_resolve = _smoke_lib.post_resolve
post_commit = _smoke_lib.post_commit

# =============================================================================
# Constants — must stay in sync with worker/src/providers/graph-event-mapping.ts
# =============================================================================

# Single source of truth is _smoke_lib (shared with regression-smoke.py's
# --provider microsoft path); re-exported here for the self-test.
GRAPH_BASE = _smoke_lib.GRAPH_BASE
SCHEDULER_PROPERTY_GUID = _smoke_lib.SCHEDULER_PROPERTY_GUID
OPTICAL_DONE_CATEGORY = _smoke_lib.OPTICAL_DONE_CATEGORY
_CHUNK_PROP_NAME = "scheduler_chunk_id"

# Prod-safety guards (DEV_DB_ID/PROD_DB_ID, assert_dev_db/assert_dev_url) live in
# _smoke_lib.py — shared with meeting-smoke.py. Re-export the IDs here since the
# self-test below exercises them directly.
DEV_DB_ID = _smoke_lib.DEV_DB_ID
PROD_DB_ID = _smoke_lib.PROD_DB_ID

_MS_EVENT_PREFIX = "[ms-smoke]"
_MS_TASK_PREFIX = "ms-smoke"


graph_prop_id = _smoke_lib.graph_prop_id


# =============================================================================
# Env
# =============================================================================


@dataclass(frozen=True)
class MsEnv:
    scheduler_url: str
    scheduler_bearer: str
    scheduler_refresh_token: str
    expected_test_account: str
    client_id: str = "smoke-cli"
    ms2_attendee_email: str | None = None  # required only for step 6
    d1_database_id: str | None = None      # required only for steps 4 and 5
    cloudflare_api_token: str | None = None  # required only for steps 1, 4, 6 (deployed vars)
    cloudflare_account_id: str = _smoke_lib.DEFAULT_ACCOUNT_ID
    wrangler_env: str = "dev"
    # Step 1's expected Location host: the run's Target (_smoke_lib.Target.authorize_host).
    authorize_host: str = ""

    @classmethod
    def from_environ(cls, levels: list[str], url: str | None = None,
                     client_id: str | None = None) -> "MsEnv":
        """`url`/`client_id` are the CLI --url/--client-id overrides (CLI wins
        over env when given; falls back to SCHEDULER_URL/SCHEDULER_CLIENT_ID
        otherwise) — main() must pass args.url/args.client_id through here,
        not just read them for argparse's own env-default convenience."""
        def req(name: str) -> str:
            v = os.environ.get(name)
            if not v:
                print(f"missing required env var: {name}", file=sys.stderr)
                raise SystemExit(1)
            return v

        resolved_url = url or os.environ.get("SCHEDULER_URL", "")
        if not resolved_url:
            print("missing required env var: SCHEDULER_URL (or pass --url)", file=sys.stderr)
            raise SystemExit(1)
        resolved_url = resolved_url.rstrip("/")
        assert_dev_url(resolved_url)

        ms2 = os.environ.get("MS2_ATTENDEE_EMAIL")
        if "6" in levels and not ms2:
            print("missing required env var for --levels 6: MS2_ATTENDEE_EMAIL "
                  "(a mailbox address in a DIFFERENT M365 tenant; no scheduler "
                  "login needed for it)", file=sys.stderr)
            raise SystemExit(1)

        d1_id = os.environ.get("D1_DATABASE_ID")
        if "4" in levels or "5" in levels:
            if not d1_id:
                print("missing required env var for --levels 4/5: D1_DATABASE_ID "
                      "(the target smoke env's D1 — step 4 reads calendar_sync, "
                      "step 5 seeds users.done_color_id (no API write path, "
                      "runbook §I) and reads chunk_completions)", file=sys.stderr)
                raise SystemExit(1)
        if d1_id:
            assert_dev_db(d1_id)
        # D8/m5: SCHEDULER_URL and D1_DATABASE_ID must name the SAME env — a
        # mismatched pair (one env's host with another env's db id) would
        # otherwise seed users.done_color_id into the wrong D1 with no error.
        assert_env_consistent(resolved_url, d1_id)

        # The deployed vars are read off this env's script; its name must
        # belong to the host under test, or step 1 would check one env's
        # client id against another env's redirect.
        wrangler_env = resolve_wrangler_env(os.environ, d1_id)
        cf_token = os.environ.get("CLOUDFLARE_API_TOKEN")
        if needs_deployed_vars(levels) and not _smoke_lib.is_local_target():
            _smoke_lib.assert_url_matches_env(resolved_url, wrangler_env)
        token_problem = deployed_vars_token_problem(levels, cf_token, os.environ)
        if token_problem:
            print(token_problem, file=sys.stderr)
            raise SystemExit(1)

        return cls(
            scheduler_url=resolved_url,
            scheduler_bearer=req("SCHEDULER_BEARER"),
            scheduler_refresh_token=req("SCHEDULER_REFRESH_TOKEN"),
            expected_test_account=req("EXPECTED_TEST_ACCOUNT"),
            client_id=client_id or os.environ.get("SCHEDULER_CLIENT_ID", "smoke-cli"),
            ms2_attendee_email=ms2,
            d1_database_id=d1_id,
            cloudflare_api_token=cf_token,
            cloudflare_account_id=os.environ.get("CLOUDFLARE_ACCOUNT_ID") or _smoke_lib.DEFAULT_ACCOUNT_ID,
            wrangler_env=wrangler_env,
            authorize_host=_smoke_lib.resolve_target(d1_id).authorize_host("microsoft"),
        )

    def identity(self) -> Identity:
        return Identity(
            scheduler_url=self.scheduler_url,
            bearer=self.scheduler_bearer,
            refresh_token=self.scheduler_refresh_token,
            expected_email=self.expected_test_account,
            client_id=self.client_id,
        )


# =============================================================================
# GraphClient — the Microsoft-Graph analogue of _smoke_lib.CalendarClient
# =============================================================================


class GraphClient(_smoke_lib.GraphCalendarClient):
    """ms-smoke's view of the shared Graph client (_smoke_lib.GraphCalendarClient,
    also what regression-smoke.py --provider microsoft drives). This harness
    inspects RAW Graph events (singleValueExtendedProperties for the step-3
    ext-prop gate), so list_events returns them un-normalised here."""

    def list_events(self, time_min_iso: str, time_max_iso: str) -> list[dict]:
        return self.list_events_raw(time_min_iso, time_max_iso)


def extract_chunk_id(graph_event: dict) -> str | None:
    """The scheduler_chunk_id ({taskId}#{idx}) off a raw Graph event's
    singleValueExtendedProperties, or None if absent/not a chunk event."""
    want = graph_prop_id(_CHUNK_PROP_NAME)
    for p in graph_event.get("singleValueExtendedProperties") or []:
        if p.get("id") == want:
            v = p.get("value")
            return v if isinstance(v, str) else None
    return None


def task_id_of_chunk(graph_event: dict) -> str | None:
    cid = extract_chunk_id(graph_event)
    return cid.split("#", 1)[0] if cid else None


# =============================================================================
# Pure step predicates (smoke-assertion audit MS-1..MS-9; bin/test_ms_smoke.py).
# Each returns None when the check holds, else a message naming both sides.
# =============================================================================

# worker/src/webhooks/callback-url.ts webhookCallbackUrl(env, "microsoft").
_MS_WEBHOOK_PATH = "/v1/webhook/microsoft-calendar"
_GRAPH_SCOPE = "https://graph.microsoft.com/"
_CALENDARS_SCOPE = _GRAPH_SCOPE + "Calendars.ReadWrite"
_MAIL_READ_SCOPE = _GRAPH_SCOPE + "Mail.Read"
# worker/src/auth/delegation-scopes.ts DELEGATION_SCOPES.microsoft.
_DELEGATION_SCOPES = (_GRAPH_SCOPE + "Calendars.ReadWrite.Shared", _GRAPH_SCOPE + "User.ReadBasic.All")
# Step 5b's user-owned category: the done-marker merge must leave it alone
# (microsoft-calendar-provider.ts updateEvent's categories read-merge).
_KEEP_CATEGORY = "ms-smoke keep"
_FROZEN_REASON = "attendee_availability_unknown"
# worker/src/diff/gmail-diff-renderer.ts subjectFor(), webhook trigger.
_REPLAN_SUBJECT_PREFIX = 'Scheduler: replan for invite "'


def mail_skip_line(flags: dict[str, str]) -> str | None:
    """Step 4's explicit SKIP sub-line when the replan email can't be read
    (no Mail.Read requested), else None. Not a `<label>: PASS|FAIL` line, so
    the runner never counts it as a level result."""
    if flags.get("MICROSOFT_MAIL_READ_SCOPE_ENABLED") == "true":
        return None
    return ("4 mail SKIP: replan email not checked — MICROSOFT_MAIL_READ_SCOPE_ENABLED "
            "is not \"true\" on this deployment (no Mail.Read)")


def _instant(value: str) -> datetime:
    """An ISO instant (schedule entry or D1 timestamp; Graph's 7-digit
    fractions tolerated) as an aware UTC datetime."""
    raw = _smoke_lib._strip_graph_fraction(value).replace("Z", "+00:00")
    dt = datetime.fromisoformat(raw)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def graph_span(ev: dict) -> tuple[datetime, datetime]:
    """A raw Graph event's [start, end) as aware UTC datetimes."""
    return (datetime.fromisoformat(_smoke_lib._graph_instant(ev.get("start"))),
            datetime.fromisoformat(_smoke_lib._graph_instant(ev.get("end"))))


def check_frozen_verdict(task: dict) -> str | None:
    """MS-1: the meeting's own persisted verdict, not the warning text (which
    three freeze reasons share), says it was held for unreadable free/busy."""
    v = task.get("movable_verdict")
    if not isinstance(v, dict) or v.get("ok") is not False or v.get("reason") != _FROZEN_REASON:
        return (f"meeting task {task.get('id')!r} movable_verdict is {v!r}; expected "
                f"ok=false, reason={_FROZEN_REASON!r}")
    return None


def check_event_unmoved(before: dict, after: dict) -> str | None:
    b, a = graph_span(before), graph_span(after)
    if b != a:
        return (f"event {before.get('id')!r} moved: {b[0].isoformat()}..{b[1].isoformat()} -> "
                f"{a[0].isoformat()}..{a[1].isoformat()}")
    return None


def classify_step6_precondition(owned_meetings_flag: str | None, task_found: bool) -> str:
    """MS-2: "run" when the meeting was imported; with no meeting task, "fail"
    when the deployed OWNED_MEETINGS_ENABLED is exactly "true" (the worker's
    own test) and "skip" only when the feature is off."""
    if task_found:
        return "run"
    return "fail" if owned_meetings_flag == "true" else "skip"


def check_chunk_reused(before: dict, after: list[dict]) -> str | None:
    """MS-3: the re-resolve kept the SAME Outlook event at the SAME time; a
    delete-and-recreate (new id) or a move is a failure, not a pass."""
    if len(after) != 1:
        return (f"re-resolve left {len(after)} chunk event(s) for the task (expected 1): "
                f"{[e.get('id') for e in after]!r}")
    if after[0].get("id") != before.get("id"):
        return (f"chunk event was re-created: id {before.get('id')!r} -> {after[0].get('id')!r}")
    if graph_span(after[0]) != graph_span(before):
        return check_event_unmoved(before, after[0])
    return None


def completion_rows_sql(owner: str, task_id: str) -> str:
    return (
        "SELECT chunk_id, source, event_id, color_confirmed_at FROM chunk_completions "
        f"WHERE owner_subject = {_smoke_lib.sql_str(owner)} AND task_id = {_smoke_lib.sql_str(task_id)}"
    )


def check_completion_row(rows: list[dict], event_id: str) -> str | None:
    """MS-4(b): the done scan recorded a colour-sourced completion confirmed by
    the very event the harness tagged."""
    for r in rows:
        if r.get("source") == "color" and r.get("event_id") == event_id and r.get("color_confirmed_at"):
            return None
    return (f"no chunk_completions row with source='color', event_id={event_id!r} and "
            f"color_confirmed_at set; rows were {rows!r}")


def check_categories(event: dict, expected: set[str]) -> str | None:
    got = set(event.get("categories") or [])
    if got != expected:
        return f"event {event.get('id')!r} categories {sorted(got)!r} != expected {sorted(expected)!r}"
    return None


def check_task_not_scheduled(schedule: list[dict], task_id: str) -> str | None:
    hits = [c for c in schedule if c.get("task_id") == task_id]
    if hits:
        return f"task {task_id!r} is still in the schedule: {[c.get('chunk_id') for c in hits]!r}"
    return None


def check_channel_row(rows: list[dict], now: datetime) -> str | None:
    """MS-5: the subscription the replan rides is a live Graph channel on the
    Microsoft webhook path, not a stale or Google one."""
    if len(rows) != 1:
        return f"expected exactly one calendar_sync row, got {len(rows)}: {rows!r}"
    r = rows[0]
    if not r.get("channel_id"):
        return f"calendar_sync.channel_id is empty: {r!r}"
    exp = r.get("channel_expires_at")
    try:
        live = isinstance(exp, str) and _instant(exp) > now
    except ValueError:
        live = False
    if not live:
        return f"calendar_sync.channel_expires_at {exp!r} is not after {now.isoformat()}"
    cb = r.get("channel_callback_url")
    if not (isinstance(cb, str) and cb.endswith(_MS_WEBHOOK_PATH)):
        return f"calendar_sync.channel_callback_url {cb!r} does not end with {_MS_WEBHOOK_PATH!r}"
    return None


def calendar_sync_sql(owner: str) -> str:
    return (
        "SELECT channel_id, channel_expires_at, channel_callback_url, next_sync_token "
        f"FROM calendar_sync WHERE owner_subject = {_smoke_lib.sql_str(owner)}"
    )


def check_sync_token_advanced(before: str | None, after: str | None) -> str | None:
    """MS-5: the push-driven replan read the calendar incrementally, so the
    stored delta token moved on."""
    if not after or after == before:
        return f"calendar_sync.next_sync_token did not advance ({before!r} -> {after!r})"
    return None


def schedule_overlaps(schedule: list[dict], start: datetime, end: datetime) -> list[dict]:
    """Schedule entries overlapping the half-open [start, end)."""
    out = []
    for c in schedule:
        try:
            s, e = _instant(c["start"]), _instant(c["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if s < end and start < e:
            out.append(c)
    return out


def find_replan_mail(messages: list[dict], plan_hash: str) -> dict | None:
    """The webhook replan email for `plan_hash` among Sent Items messages:
    `Scheduler: replan for invite "<title>" (<hash[:7]>)`."""
    suffix = f"({plan_hash[:7]})"
    for m in messages:
        subj = m.get("subject")
        if isinstance(subj, str) and subj.startswith(_REPLAN_SUBJECT_PREFIX) and subj.endswith(suffix):
            return m
    return None


def whoami_preflight(body: dict, expected_email: str) -> tuple[str | None, str | None]:
    """MS-6: exact email AND provider "microsoft" (a Google bearer would
    otherwise pass preflight and fail later as a Graph 401)."""
    return _smoke_lib.check_whoami_body(body, expected_email, "microsoft", "SCHEDULER")


def _csv(value: str | None) -> list[str]:
    return [s.strip() for s in (value or "").split(",") if s.strip()]


def expected_extra_scopes(flags: dict[str, str]) -> dict[str, bool]:
    """Flag-driven Microsoft scopes and whether each must be requested
    (worker/src/auth/scope-check.ts microsoftScopeOptions: Mail.Read on
    MICROSOFT_MAIL_READ_SCOPE_ENABLED; the delegation pair only when
    DELEGATION_ENABLED and a non-empty MEMBERSHIP_ALLOWLIST)."""
    delegation = flags.get("DELEGATION_ENABLED") == "true" and bool(_csv(flags.get("MEMBERSHIP_ALLOWLIST")))
    out = {_MAIL_READ_SCOPE: flags.get("MICROSOFT_MAIL_READ_SCOPE_ENABLED") == "true"}
    for s in _DELEGATION_SCOPES:
        out[s] = delegation
    return out


def classify_gate_probe(status: int, location: str | None, flags: dict[str, str],
                        body_error: str | None = None, *, authorize_host: str) -> str | None:
    """MS-7: the gate is open only on a 302 to the deployment's own Microsoft
    authorize endpoint (`authorize_host` from the run's Target, tenant, client
    id, flag-driven scope list). A 400
    `unknown_provider` is the closed gate; any other 400 never reached it
    (client_id/redirect_uri are checked first, oauth-provider.ts)."""
    if status == 400:
        if body_error == "unknown_provider":
            return ('MS_PROVIDER_ENABLED is not "true" on this deployment (or '
                    "MICROSOFT_TENANT/MICROSOFT_OAUTH_CLIENT_ID missing) — see runbook §O "
                    "'Gate flag'. Set it and redeploy before running ms-smoke.")
        return (f"400 before reaching the provider gate ({body_error!r}) — client/harness "
                f"misconfigured for this env? (e.g. register-pkce-client.sh not run)")
    if status != 302 or not location:
        return f"expected a 302 to Microsoft, got status {status} (Location {location!r})"
    # Locally the worker's 302 names the fake (worker/local's rewrite, so a
    # browser never reaches the real Entra): read it as the live endpoint.
    u = urlparse(_smoke_lib.provider_live_url(location))
    if u.hostname != authorize_host:
        return f"302 Location host {u.hostname!r} != {authorize_host!r}"
    tenant = flags.get("MICROSOFT_TENANT") or "common"
    want_path = f"/{tenant}/oauth2/v2.0/authorize"
    if u.path != want_path:
        return f"302 Location path {u.path!r} != {want_path!r}"
    q = parse_qs(u.query)
    want_client = flags.get("MICROSOFT_OAUTH_CLIENT_ID")
    if not want_client:
        return "deployed MICROSOFT_OAUTH_CLIENT_ID is unset; cannot check the redirect's client_id"
    got_client = (q.get("client_id") or [None])[0]
    if got_client != want_client:
        return f"302 client_id {got_client!r} != deployed MICROSOFT_OAUTH_CLIENT_ID {want_client!r}"
    scopes = set(((q.get("scope") or [""])[0]).split())
    if _CALENDARS_SCOPE not in scopes:
        return f"302 scope lacks {_CALENDARS_SCOPE!r}: {sorted(scopes)!r}"
    for scope, wanted in expected_extra_scopes(flags).items():
        if wanted and scope not in scopes:
            return f"302 scope lacks {scope!r}, which the deployed flags request: {sorted(scopes)!r}"
        if not wanted and scope in scopes:
            return f"302 scope has {scope!r}, which the deployed flags don't request: {sorted(scopes)!r}"
    return None


def check_chunks_match_schedule(events: list[dict], schedule: list[dict], task_id: str,
                                commit_body: dict | None) -> str | None:
    """MS-8: the Outlook chunk events ARE the seeded task's scheduled chunks
    (one per entry, same start/end), and the commit reports every scheduled
    task committed."""
    entries = [c for c in schedule if c.get("task_id") == task_id]
    if not entries:
        return f"task {task_id!r} is not in the committed schedule"
    mine = [ev for ev in events if task_id_of_chunk(ev) == task_id]
    if len(mine) != len(entries):
        return (f"{len(mine)} Outlook chunk event(s) for task {task_id!r} != "
                f"{len(entries)} schedule entr(y/ies)")
    by_chunk = {extract_chunk_id(ev): ev for ev in mine}
    for c in entries:
        ev = by_chunk.get(c.get("chunk_id"))
        if ev is None:
            return f"no Outlook event carries chunk {c.get('chunk_id')!r}"
        want = (_instant(c["start"]), _instant(c["end"]))
        if graph_span(ev) != want:
            got = graph_span(ev)
            return (f"chunk {c.get('chunk_id')!r} event at {got[0].isoformat()}..{got[1].isoformat()} "
                    f"!= schedule {want[0].isoformat()}..{want[1].isoformat()}")
    want_committed = len({c.get("task_id") for c in schedule})
    got = (commit_body or {}).get("committed")
    if got != want_committed:
        return f"commit body committed={got!r} != {want_committed} scheduled task(s) ({commit_body!r})"
    return None


def harness_owned_tasks(tasks: list[dict], extra_external_ids=frozenset()) -> list[dict]:
    out = []
    for t in tasks:
        ext = (t.get("source") or {}).get("external_id")
        if ((isinstance(ext, str) and ext.startswith(_MS_TASK_PREFIX)) or ext in extra_external_ids) \
                and isinstance(t.get("id"), str):
            out.append(t)
    return out


def harness_owned_events(events: list[dict]) -> list[dict]:
    return [ev for ev in events if (ev.get("subject") or "").startswith(_MS_EVENT_PREFIX)]


_DEPLOYED_VAR_LEVELS = frozenset({"1", "4", "6"})


def needs_deployed_vars(levels: list[str]) -> bool:
    """Step 1 (client id, tenant, scope flags), 4 (mail-read flag) and 6
    (OWNED_MEETINGS_ENABLED) read the deployed Worker's vars."""
    return bool(_DEPLOYED_VAR_LEVELS & set(levels))


def deployed_vars_token_problem(levels: list[str], cf_token: str | None, environ) -> str | None:
    """Why the run can't read the deployed vars, or None. Live, levels 1/4/6
    need CLOUDFLARE_API_TOKEN; under SMOKE_TARGET=local they read the
    launcher's /__local/vars and need no token."""
    if not needs_deployed_vars(levels) or cf_token or _smoke_lib.is_local_target(environ):
        return None
    return ("missing required env var for --levels 1/4/6: CLOUDFLARE_API_TOKEN "
            "(Workers Scripts read — steps 1, 4 and 6 read the deployed "
            "Worker's vars; launch under op run)")


def read_deployed_flags(env, environ=None, *, fetch=None, http_get=None) -> dict[str, str]:
    """The deployment's plain-text vars: the Workers settings API for the
    env's script live, the launcher's /__local/vars under SMOKE_TARGET=local
    (never a Cloudflare call, never a script name). Fails closed."""
    environ = os.environ if environ is None else environ
    if _smoke_lib.is_local_target(environ):
        return _smoke_lib.fetch_local_vars(
            environ=environ, **({"http_get": http_get} if http_get else {}))
    assert env.cloudflare_api_token
    fetch = _smoke_lib.fetch_deployed_vars if fetch is None else fetch
    return fetch(env.cloudflare_account_id, _smoke_lib.script_name_for(env.wrangler_env),
                 env.cloudflare_api_token)


def resolve_wrangler_env(environ, db_id: str | None) -> str:
    """The shared rule (_smoke_lib.smoke_wrangler_env, INF-02): an explicit
    SMOKE_WRANGLER_ENV must be a smoke env that owns D1_DATABASE_ID; else the
    env owning D1_DATABASE_ID, else dev."""
    return _smoke_lib.smoke_wrangler_env(db_id, environ)


# =============================================================================
# Scheduler helpers (post_resolve/post_commit live in _smoke_lib.py, shared
# with regression-smoke.py and meeting-smoke.py)
# =============================================================================


def commit_resolve(sched: SchedulerClient, monday: date, plan_hashes: set[str],
                   label: str) -> tuple[dict, dict | None]:
    """resolve then commit; raises AssertionError on any non-200. Returns
    (resolve body — the committed plan's schedule, commit body — its
    `committed` count; None when the resolve produced no plan_hash)."""
    status, body = post_resolve(sched, monday)
    if status != 200:
        raise AssertionError(f"{label}: resolve returned {status}: {body!r}")
    plan_hash = body.get("plan_hash")
    c_body = None
    if plan_hash:
        plan_hashes.add(plan_hash)
        c_status, c_body = post_commit(sched, plan_hash)
        if c_status != 200:
            raise AssertionError(f"{label}: commit returned {c_status}: {c_body!r}")
    return body, c_body


def seed_task(sched: SchedulerClient, monday: date, label: str, external_suffix: str) -> str:
    body = {
        "title": f"{_MS_EVENT_PREFIX} {label}",
        "context": "deep",
        "priority": 75,
        "earliest_start": f"{monday.isoformat()}T00:00",
        "deadline": None,
        "preferred_windows": [],
        "dependencies": [],
        "pinned_at": None,
        "duration_minutes": 60,
        "source": {"kind": "mcp", "external_id": f"{_MS_TASK_PREFIX}-{external_suffix}"},
        "status": "pending",
    }
    r = sched.request("POST", "/v1/tasks", json=body)
    r.raise_for_status()
    return r.json()["id"]


def find_meeting_task_id(sched: SchedulerClient, meeting_event_id: str) -> str | None:
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    for t in r.json().get("tasks", []):
        src = t.get("source") or {}
        if src.get("kind") == "meeting" and src.get("external_id") == meeting_event_id:
            tid = t.get("id")
            return tid if isinstance(tid, str) else None
    return None


# Cleanup residue found by any sweep's re-list in this run (MS-9). run_live
# prints it and fails the exit code: a sweep that leaves harness rows or
# events behind is not a clean run.
_CLEANUP_RESIDUE: list[str] = []


def sweep_ms_smoke_tasks(sched: SchedulerClient, extra_external_ids: set[str] = frozenset()) -> list[dict]:
    """Delete harness-owned tasks: anything whose source.external_id starts
    with the ms-smoke prefix, plus any explicitly-listed external ids (meeting
    tasks imported under the real Graph event id, which doesn't carry the
    prefix — mirrors meeting-smoke's task_is_harness_owned). Re-lists after
    the deletes and returns (and records) whatever is still there."""
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    for t in harness_owned_tasks(r.json().get("tasks", []), extra_external_ids):
        sched.request("DELETE", f"/v1/tasks/{t['id']}")
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    residue = harness_owned_tasks(r.json().get("tasks", []), extra_external_ids)
    for t in residue:
        line = f"task {t['id']} ({(t.get('source') or {}).get('external_id')!r}) survived the sweep"
        print(f"CLEANUP RESIDUE: {line}")
        _CLEANUP_RESIDUE.append(line)
    return residue


def sweep_ms_smoke_events(graph: GraphClient, monday: date, home_tz: str | None = None) -> list[dict]:
    time_min, time_max = _smoke_lib.local_week_span(monday, home_tz)
    for ev in harness_owned_events(graph.list_events(time_min, time_max)):
        graph.delete_event(ev["id"])
    residue = harness_owned_events(graph.list_events(time_min, time_max))
    for ev in residue:
        line = f"event {ev['id']} ({ev.get('subject')!r}) survived the sweep"
        print(f"CLEANUP RESIDUE: {line}")
        _CLEANUP_RESIDUE.append(line)
    return residue


class NoBlankWeek(AssertionError):
    """No empty week inside the bound a step needs (step 5: the API recolour
    scan). An AssertionError so the step reports FAIL with this message."""


# worker/src/handlers/tasks.ts PATCH: the done/undone recolour scans the
# owner's current local week's Monday ±28 days.
_RECOLOUR_SCAN_DAYS = 28


def recolour_scan_max_monday(today: date) -> date:
    """Latest Monday whose whole week lies inside the recolour scan
    (current week's Monday + 28 d, minus the week's own 7 days)."""
    this_monday = today - timedelta(days=today.weekday())
    return this_monday + timedelta(days=_RECOLOUR_SCAN_DAYS - 7)


def find_blank_monday(graph: GraphClient, start_after: date, max_monday: date | None = None) -> date:
    """First Monday strictly after start_after whose 7-day week has no
    Outlook events (mirrors regression-smoke.py's find_blank_monday). With
    `max_monday`, raises NoBlankWeek past it instead of searching on."""
    candidate = start_after + timedelta(days=(7 - start_after.weekday()) % 7 or 7)
    horizon = max_monday if max_monday is not None else start_after + timedelta(days=400)
    while candidate <= horizon:
        time_min = f"{candidate.isoformat()}T00:00:00Z"
        time_max = f"{(candidate + timedelta(days=7)).isoformat()}T00:00:00Z"
        if not graph.list_events(time_min, time_max):
            return candidate
        candidate += timedelta(days=7)
    if max_monday is not None:
        raise NoBlankWeek(
            f"no blank week inside the recolour scan (±{_RECOLOUR_SCAN_DAYS} d): every week "
            f"from after {start_after} to {max_monday} has Outlook events; clear one"
        )
    raise RuntimeError(
        f"no empty week found within a year of {start_after}; clean the sandbox calendar"
    )


def find_recolour_week(graph: GraphClient, today: date) -> tuple[date, list[dict]]:
    """Step 5's week: the first blank week inside the recolour scan, else the
    least-busy one (earliest on a tie), with the events already in it. A
    blank week isn't required: step 5 finds its chunks by task id, its sweep
    deletes only harness events, and the baseline asserts both tasks placed,
    so a busy calendar is no longer a manual setup step."""
    max_monday = recolour_scan_max_monday(today)
    candidate = today + timedelta(days=(7 - today.weekday()) % 7 or 7)
    best: tuple[date, list[dict]] | None = None
    while candidate <= max_monday:
        time_min = f"{candidate.isoformat()}T00:00:00Z"
        time_max = f"{(candidate + timedelta(days=7)).isoformat()}T00:00:00Z"
        events = graph.list_events(time_min, time_max)
        if not events:
            return candidate, []
        if best is None or len(events) < len(best[1]):
            best = (candidate, events)
        candidate += timedelta(days=7)
    if best is None:
        raise NoBlankWeek(f"no week inside the recolour scan (±{_RECOLOUR_SCAN_DAYS} d) after {today}")
    return best


def recolour_week_note(monday: date, occupants: list[dict]) -> str:
    """One line naming what already sits in step 5's week ("" when blank),
    so a run shows whether those are leftovers from other smokes."""
    if not occupants:
        return ""
    names = ", ".join(repr(ev.get("subject") or "(no subject)") for ev in occupants)
    return f"5 note: no blank week in the recolour scan; using {monday} with {len(occupants)} existing event(s): {names}"


# =============================================================================
# Scenario result bookkeeping (mirrors meeting-smoke.py)
# =============================================================================


@dataclass
class ScenarioResult:
    label: str
    passed: bool
    elapsed_seconds: float
    notes: str = ""
    skipped: bool = False


def _elapsed(started: datetime) -> float:
    return (datetime.now(tz=timezone.utc) - started).total_seconds()


def _pass(label: str, started: datetime, notes: str = "") -> ScenarioResult:
    return ScenarioResult(label, passed=True, elapsed_seconds=_elapsed(started), notes=notes)


def _fail(label: str, started: datetime, notes: str) -> ScenarioResult:
    return ScenarioResult(label, passed=False, elapsed_seconds=_elapsed(started), notes=notes)


def _skip(label: str, started: datetime, notes: str) -> ScenarioResult:
    print(f"{label} SKIP: {notes}")
    return ScenarioResult(label, passed=True, elapsed_seconds=_elapsed(started),
                          notes=f"SKIP: {notes}", skipped=True)


def compute_exit_code(results: list[ScenarioResult], residue: list[str] = ()) -> int:
    """0 = at least one genuine pass and no failures; 1 = any failure, or
    any cleanup residue (MS-9); 2 = nothing genuinely exercised (empty or
    all-skipped) — not a pass."""
    if any(not r.passed for r in results) or residue:
        return 1
    genuine = [r for r in results if not r.skipped]
    return 0 if genuine else 2


# =============================================================================
# Step 1 — MS_PROVIDER_ENABLED gate probe
# =============================================================================


def step1_gate_probe(url: str, client_id: str, flags: dict[str, str],
                     authorize_host: str) -> ScenarioResult:
    """Probe GET /oauth/authorize?provider=microsoft (MS-7). worker/src/auth/
    oauth-provider.ts validates client_id (unknown_client) and the
    redirect_uri allow-list (redirect_uri_not_allowed) BEFORE the provider
    gate (unknown_provider), so `unknown_provider` is the only 400 that says
    the gate is closed; any other 400 never reached it. The only positive
    evidence the gate is open is a 302 to THIS deployment's Microsoft
    authorize endpoint: host `authorize_host` (the run's Target), path
    /<MICROSOFT_TENANT>/oauth2/v2.0/authorize, client_id == the deployed
    MICROSOFT_OAUTH_CLIENT_ID, and the scope list the deployed flags ask for
    (classify_gate_probe). The provider chooser page (200) is not that."""
    started = datetime.now(tz=timezone.utc)
    try:
        probe = httpx.get(
            f"{url}/oauth/authorize",
            params={
                "response_type": "code", "client_id": client_id,
                "redirect_uri": "http://localhost:8976/callback",
                "code_challenge": "ms-smoke-gate-probe-only",
                "code_challenge_method": "S256",
                "state": "ms-smoke-gate-probe", "scope": "scheduler:read",
                "provider": "microsoft",
            },
            follow_redirects=False, timeout=15.0,
        )
    except httpx.HTTPError as exc:
        return _fail("1", started, f"could not reach {url}/oauth/authorize: {exc}")
    body_error = None
    if probe.status_code == 400:
        try:
            body = probe.json()
        except ValueError:
            body = None
        body_error = body.get("error") if isinstance(body, dict) else (
            probe.text[:300] if probe.text else "<empty>")
    err = classify_gate_probe(probe.status_code, probe.headers.get("location"), flags, body_error,
                              authorize_host=authorize_host)
    if err:
        return _fail("1", started, err)
    print(f"1 OK: MS provider gate is open (302 to {authorize_host} with the "
          f"deployed client id and scope list)")
    return _pass("1", started)


# =============================================================================
# Step 2 — resolve+commit places chunks in the Outlook calendar
# =============================================================================


def step2_chunks(sched: SchedulerClient, graph: GraphClient) -> ScenarioResult:
    started = datetime.now(tz=timezone.utc)
    monday = find_blank_monday(graph, date.today())
    task_ids: list[str] = []
    plan_hashes: set[str] = set()
    try:
        task_id = seed_task(sched, monday, "step2 task", "step2")
        task_ids.append(task_id)
        body, commit_body = commit_resolve(sched, monday, plan_hashes, "step2")
        events = graph.list_events(
            f"{monday.isoformat()}T00:00:00Z",
            f"{(monday + timedelta(days=7)).isoformat()}T00:00:00Z",
        )
        # MS-8: the chunk events must be THIS task's scheduled chunks, one per
        # schedule entry at the planned start/end, and the commit must report
        # every scheduled task committed.
        err = check_chunks_match_schedule(events, body.get("schedule", []), task_id, commit_body)
        if err:
            raise AssertionError(f"step2: {err}")
        n = sum(1 for ev in events if task_id_of_chunk(ev) == task_id)
        print(f"2 OK: {n} chunk event(s) for task {task_id} committed to Outlook "
              f"at their scheduled times for week of {monday.isoformat()} "
              f"(commit committed={commit_body.get('committed')})")
        return _pass("2", started)
    except AssertionError as e:
        return _fail("2", started, str(e))
    finally:
        sweep_ms_smoke_tasks(sched)
        sweep_ms_smoke_events(graph, monday, _smoke_lib.whoami_home_tz(sched))
        for h in plan_hashes:
            sched.request("DELETE", f"/v1/plans/{h}")


# =============================================================================
# Step 3 — extended-property round-trip gate (THE spike validation, runbook §O)
# =============================================================================

_EXT_PROP_FAIL_BANNER = (
    "\n" + "!" * 78 + "\n"
    "EXTENDED-PROPERTY ROUND-TRIP GATE FAILED (runbook §O spike validation).\n"
    "scheduler_chunk_id did not survive the round-trip the worker actually uses.\n"
    "STOP: do not proceed to steps 4-6 until this is fixed. Fallback per the\n"
    'runbook: switch to Graph "open extensions" instead of\n'
    "singleValueExtendedProperties, isolated behind graphPropId()/the mapping\n"
    "module (worker/src/providers/graph-event-mapping.ts) so no other code has\n"
    "to change.\n" + "!" * 78
)


def step3_ext_prop_gate(sched: SchedulerClient, graph: GraphClient) -> ScenarioResult:
    started = datetime.now(tz=timezone.utc)
    monday = find_blank_monday(graph, date.today())
    task_ids: list[str] = []
    plan_hashes: set[str] = set()
    try:
        task_id = seed_task(sched, monday, "step3 task", "step3")
        task_ids.append(task_id)
        commit_resolve(sched, monday, plan_hashes, "step3 baseline")

        time_min = f"{monday.isoformat()}T00:00:00Z"
        time_max = f"{(monday + timedelta(days=7)).isoformat()}T00:00:00Z"
        window_events = [ev for ev in graph.list_events(time_min, time_max)
                         if task_id_of_chunk(ev) == task_id]
        if not window_events:
            raise AssertionError("step3: no committed chunk event found for the seeded task")
        event = window_events[0]
        event_id = event["id"]

        # (a) Direct single-event GET with the same $expand/$filter.
        raw = graph.get_event_raw(event_id)
        raw_value = extract_chunk_id(raw)
        if raw_value is None:
            raise AssertionError(
                "step3(a): singleValueExtendedProperties came back empty on a "
                "direct GET /me/events/{id}?$expand=... — the property write "
                "itself did not stick (see graph-event-mapping.ts toGraphPatch / "
                "MicrosoftCalendarProvider.createEvent)."
            )

        # (b) calendarView-expanded value (already captured above) must agree.
        window_value = extract_chunk_id(event)
        if window_value != raw_value:
            raise AssertionError(
                f"step3(b): calendarView $expand value {window_value!r} != "
                f"single-event GET value {raw_value!r} — the property does not "
                f"round-trip consistently across Graph read surfaces."
            )

        # (c) Re-resolve the SAME week. If the worker's own read path
        # (fetchEventsInWindow) recognises the existing chunk via this
        # property, the SAME event stays at the SAME time (MS-3: a count of
        # one would also pass a delete-and-recreate).
        commit_resolve(sched, monday, plan_hashes, "step3 re-resolve")
        after = [ev for ev in graph.list_events(time_min, time_max)
                if task_id_of_chunk(ev) == task_id]
        err = check_chunk_reused(event, after)
        if err:
            raise AssertionError(
                f"step3(c): {err} — the worker did not recognise the existing "
                f"chunk via scheduler_chunk_id on read-back, so it was "
                f"re-created/duplicated/moved instead of reused."
            )

        print(f"3 OK: scheduler_chunk_id {raw_value!r} round-trips through both "
              f"a direct GET and calendarView, and is recognised on re-resolve "
              f"(same event {event_id!r}, same start/end)")
        return _pass("3", started)
    except AssertionError as e:
        print(_EXT_PROP_FAIL_BANNER)
        return _fail("3", started, str(e))
    finally:
        sweep_ms_smoke_tasks(sched)
        sweep_ms_smoke_events(graph, monday, _smoke_lib.whoami_home_tz(sched))
        for h in plan_hashes:
            sched.request("DELETE", f"/v1/plans/{h}")


# =============================================================================
# Step 4 — webhook-driven replan with a rendered email
# =============================================================================


def _sync_row(d1: DevD1, subject: str) -> list[dict]:
    return d1.query(calendar_sync_sql(subject))


def step4_webhook_replan(sched: SchedulerClient, graph: GraphClient, d1: DevD1,
                         subject: str, flags: dict[str, str]) -> ScenarioResult:
    """Mirrors regression-smoke.py's run_webhook_smoke: seed pending tasks in a
    blank week, resolve+commit a baseline (no render_snapshot), then create a
    NEW conflicting Outlook event so the Graph subscription delivers a change
    notification -> debounced replan -> render_snapshot + email. This is
    distinct from "hand-dragging a committed chunk", which the write-back path
    (mirrored by regression-smoke's L8) patches silently with no replan/email —
    the plan's wording ("move a chunk ... -> replan email observed") is
    satisfied here by the full-replan path, which is the one that actually
    produces an email.

    MS-5: the subscribe call must report subscribed=true and leave a live
    Graph channel on the Microsoft webhook path in calendar_sync; the replan
    must be push-driven (calendar_sync.next_sync_token advances past its
    pre-conflict value) and must clear the conflict slot; and, when the
    deployment requests Mail.Read, the replan email must be in Sent Items."""
    started = datetime.now(tz=timezone.utc)
    monday = find_blank_monday(graph, date.today())
    task_ids: list[str] = []
    plan_hashes: set[str] = set()
    event_id: str | None = None
    mail: _smoke_lib.GraphMailClient | None = None
    try:
        r = sched.request("POST", "/v1/webhook/subscribe")
        r.raise_for_status()
        if r.json().get("subscribed") is not True:
            raise AssertionError(f"step4: /v1/webhook/subscribe answered {r.json()!r}; expected subscribed=true")
        err = check_channel_row(_sync_row(d1, subject), datetime.now(tz=timezone.utc))
        if err:
            raise AssertionError(f"step4: {err}")
        for i in range(3):
            task_ids.append(seed_task(sched, monday, f"step4 task {i}", f"step4-{i}"))

        status, body = post_resolve(sched, monday)
        if status != 200:
            raise AssertionError(f"step4: baseline resolve returned {status}: {body!r}")
        baseline_hash = body.get("plan_hash")
        if baseline_hash:
            plan_hashes.add(baseline_hash)
        if not [c for c in body.get("schedule", []) if c.get("task_id") in task_ids]:
            raise AssertionError("step4: seeded tasks were not scheduled in the baseline plan")

        token_before = (_sync_row(d1, subject) or [{}])[0].get("next_sync_token")
        start = datetime.combine(monday, datetime.min.time(), tzinfo=timezone.utc) + timedelta(hours=23)
        end = start + timedelta(hours=1)
        conflict_epoch = int(_time.time()) - 60  # Sent Items clock-skew slack
        event_id = graph.create_event(
            f"{_MS_EVENT_PREFIX} webhook conflict", start.isoformat(), end.isoformat(),
        )

        covers = start.isoformat()
        plan = None
        deadline = _time.monotonic() + 120.0
        while _time.monotonic() < deadline:
            r = sched.request("GET", "/v1/plans/latest", params={"covers": covers})
            r.raise_for_status()
            p = r.json().get("plan")
            if p and p.get("plan_hash") != baseline_hash and p.get("render_snapshot") is not None:
                plan = p
                plan_hashes.add(p["plan_hash"])
                break
            _time.sleep(3.0)
        if plan is None:
            raise AssertionError(
                f"step4: no replanned plan with a render_snapshot covering {covers} "
                f"within 120s (baseline {baseline_hash!r}) — Graph subscription "
                f"delivery may not have fired"
            )
        plan_hash = plan["plan_hash"]

        # Push attribution: the webhook's incremental read stores a new delta token.
        token_after = token_before
        token_deadline = _time.monotonic() + 30.0
        while True:
            token_after = (_sync_row(d1, subject) or [{}])[0].get("next_sync_token")
            if check_sync_token_advanced(token_before, token_after) is None or _time.monotonic() > token_deadline:
                break
            _time.sleep(3.0)
        err = check_sync_token_advanced(token_before, token_after)
        if err:
            raise AssertionError(f"step4: {err} — the replan was not driven by the Graph notification")

        r = sched.request("GET", f"/v1/plans/{plan_hash}")
        r.raise_for_status()
        schedule = (r.json().get("body") or {}).get("schedule", [])
        clash = schedule_overlaps(schedule, start, end)
        if clash:
            raise AssertionError(
                f"step4: replanned plan {plan_hash} still places "
                f"{[c.get('chunk_id') for c in clash]!r} over the conflict "
                f"{start.isoformat()}..{end.isoformat()}"
            )

        mail_note = ""
        skip_line = mail_skip_line(flags)
        if skip_line is None:
            mail = _smoke_lib.GraphMailClient(sched)
            found = None
            mail_deadline = _time.monotonic() + 90.0
            while found is None and _time.monotonic() < mail_deadline:
                try:
                    found = find_replan_mail(mail.list_sent_since(conflict_epoch), plan_hash)
                except _smoke_lib.MailScopeError as exc:
                    raise AssertionError(
                        f"step4: Sent Items unreadable ({exc}) although the deployment "
                        f"requests Mail.Read — re-mint the Microsoft token to re-consent"
                    ) from None
                if found is None:
                    _time.sleep(5.0)
            if found is None:
                raise AssertionError(
                    f"step4: no Sent Items message {_REPLAN_SUBJECT_PREFIX}…\" "
                    f"({plan_hash[:7]}) within 90s of the replan"
                )
            mail_note = f"; replan email {found.get('subject')!r} in Sent Items"
        else:
            print(skip_line)
            mail_note = "; replan email SKIPPED (see '4 mail SKIP' line)"

        win = plan.get("window") or {}
        print(f"4 OK: subscribed, live Graph channel; replanned plan {plan_hash} for window "
              f"{win.get('start')}..{win.get('end')} carries a render_snapshot (baseline "
              f"{baseline_hash}), next_sync_token advanced, conflict slot cleared{mail_note}")
        return _pass("4", started, notes="mail sub-check skipped (flag off)" if skip_line else "")
    except AssertionError as e:
        return _fail("4", started, str(e))
    finally:
        if mail is not None:
            mail.close()
        if event_id is not None:
            try:
                graph.delete_event(event_id)
            except Exception as exc:
                print(f"step4 cleanup: could not delete event {event_id}: {exc}")
        sweep_ms_smoke_tasks(sched)
        sweep_ms_smoke_events(graph, monday, _smoke_lib.whoami_home_tz(sched))
        for h in plan_hashes:
            sched.request("DELETE", f"/v1/plans/{h}")


# =============================================================================
# Step 5 — "Optical Done" category marks the task done
# =============================================================================

_T = TypeVar("_T")


def _step5_body_with_done_color_restore(
    d1: DevD1, subject: str, seed: str | None, body: Callable[[], _T],
) -> _T:
    """Seed `subject`'s users.done_color_id to `seed` (None = NULL) for the
    duration of `body()`, then restore whatever value was there BEFORE (which
    may legitimately be NULL — e.g. a Google-provider subject on dev) once
    `body` returns OR raises, whatever `body` set in between. Replaces the
    old unconditional `set_done_color_id(d1, subject, None)` cleanup, which
    wiped out a real login's seeded value regardless of what it had been —
    the root cause of a 2026-08-21 L6/L7 done-marking regression-smoke
    failure on a Microsoft identity (Card H, internal design notes,
    runbook §O)."""
    prior = get_done_color_id(d1, subject)
    set_done_color_id(d1, subject, seed)
    try:
        return body()
    finally:
        try:
            set_done_color_id(d1, subject, prior)
        except Exception as exc:
            print(f"step5 cleanup: could not restore done_color_id: {exc}")


def step5_done_category(sched: SchedulerClient, graph: GraphClient, d1: DevD1, subject: str) -> ScenarioResult:
    """Two halves over two seeded tasks in one blank week (MS-4):

    5a  users.done_color_id NULL (the provider's "Optical Done" floor,
        microsoft-calendar-provider.ts defaultDoneColorId): tag task A's chunk
        with the category; the next resolve's done scan flips A to done,
        records a chunk_completions row (source='color', event_id = the
        tagged event, color_confirmed_at set) and leaves A out of the
        schedule.
    5b  users.done_color_id seeded "Optical Done": give task B's chunk a
        user category, then PATCH B done -> the event carries both
        categories (the read-merge keeps the user's); PATCH B pending -> only
        the user's category is left."""
    started = datetime.now(tz=timezone.utc)
    try:
        monday, occupants = find_recolour_week(graph, date.today())
    except NoBlankWeek as e:
        return _fail("5", started, f"step5: {e}")
    note = recolour_week_note(monday, occupants)
    if note:
        print(note)
    plan_hashes: set[str] = set()

    def run() -> ScenarioResult:
        try:
            task_a = seed_task(sched, monday, "step5a task", "step5a")
            task_b = seed_task(sched, monday, "step5b task", "step5b")
            baseline, _ = commit_resolve(sched, monday, plan_hashes, "step5 baseline")
            placed = {c.get("task_id") for c in baseline.get("schedule", [])}
            if not {task_a, task_b} <= placed:
                raise AssertionError(f"step5: seeded tasks were not both placed in the baseline ({placed!r})")

            time_min = f"{monday.isoformat()}T00:00:00Z"
            time_max = f"{(monday + timedelta(days=7)).isoformat()}T00:00:00Z"
            events = graph.list_events(time_min, time_max)
            ev_a = next((ev for ev in events if task_id_of_chunk(ev) == task_a), None)
            ev_b = next((ev for ev in events if task_id_of_chunk(ev) == task_b), None)
            if ev_a is None or ev_b is None:
                raise AssertionError("step5: no committed chunk event found to tag for each task")

            # --- 5a: category tag, NULL done_color_id (provider floor) ---
            graph.set_categories(ev_a["id"], [OPTICAL_DONE_CATEGORY])
            status, body = post_resolve(sched, monday)
            if status != 200:
                raise AssertionError(f"step5a: post-tag resolve returned {status}")
            if body.get("plan_hash"):
                plan_hashes.add(body["plan_hash"])
            r = sched.request("GET", f"/v1/tasks/{task_a}")
            r.raise_for_status()
            seen_status = r.json().get("status")
            if seen_status != "done":
                raise AssertionError(
                    f"step5a: task {task_a} status is {seen_status!r}, expected "
                    f'"done" after tagging its chunk with the "{OPTICAL_DONE_CATEGORY}" '
                    f"category with users.done_color_id NULL (the provider floor)"
                )
            err = check_completion_row(d1.query(completion_rows_sql(subject, task_a)), ev_a["id"]) \
                or check_task_not_scheduled(body.get("schedule", []), task_a)
            if err:
                raise AssertionError(f"step5a: {err}")

            # --- 5b: API done/undone, seeded done_color_id, category merge ---
            set_done_color_id(d1, subject, OPTICAL_DONE_CATEGORY)
            graph.set_categories(ev_b["id"], [_KEEP_CATEGORY])
            for want_status, want_cats in (("done", {_KEEP_CATEGORY, OPTICAL_DONE_CATEGORY}),
                                           ("pending", {_KEEP_CATEGORY})):
                r = sched.request("PATCH", f"/v1/tasks/{task_b}", json={"status": want_status})
                r.raise_for_status()
                err = check_categories(graph.get_event_raw(ev_b["id"]), want_cats)
                if err:
                    raise AssertionError(
                        f"step5b: after PATCH status={want_status!r}: {err} (the done-marker "
                        f"read-merge must keep the user's own categories)"
                    )

            print(f"5 OK: task {task_a} flipped to done via the \"{OPTICAL_DONE_CATEGORY}\" tag on "
                  f"the NULL floor (color completion row on {ev_a['id']}, out of the schedule); "
                  f"task {task_b} done/undone via the API kept the user's category")
            return _pass("5", started)
        except AssertionError as e:
            return _fail("5", started, str(e))
        finally:
            sweep_ms_smoke_tasks(sched)
            sweep_ms_smoke_events(graph, monday, _smoke_lib.whoami_home_tz(sched))
            for h in plan_hashes:
                sched.request("DELETE", f"/v1/plans/{h}")

    return _step5_body_with_done_color_restore(d1, subject, None, run)


# =============================================================================
# Step 6 — owned-meeting freebusy degrade-to-immovable (cross-tenant attendee)
# =============================================================================


def step6_freebusy_degrade(sched: SchedulerClient, graph: GraphClient, attendee_email: str,
                           flags: dict[str, str]) -> ScenarioResult:
    """Unlike the Google harness (bin/meeting-smoke.py 2B), no explicit
    unshare/ACL step is needed: two unrelated Microsoft 365 tenants have no
    Exchange Organization Relationship by default, so getSchedule cannot read
    a cross-tenant attendee's calendar out of the box — this IS the unshared
    state. The attendee is left at the default needsAction (we hold no
    credentials for their mailbox, so there is nothing to accept programmatically
    — matches 2E's demonstration that a needsAction attendee still constrains
    under the not_declined default; here it just can't be READ at all).

    MS-1: the warning text alone is shared by three freeze reasons, so the
    step also reads the meeting task's persisted movable_verdict (ok=false,
    reason attendee_availability_unknown), checks the task is out of the
    schedule, commits the plan and confirms the Outlook event did not move.
    MS-2: a missing meeting task is a SKIP only when the deployed
    OWNED_MEETINGS_ENABLED is off; with it "true" it is a FAIL."""
    started = datetime.now(tz=timezone.utc)
    monday = find_blank_monday(graph, date.today())
    meeting_event_id: str | None = None
    plan_hashes: set[str] = set()
    try:
        start = datetime.combine(monday, datetime.min.time(), tzinfo=timezone.utc) + timedelta(days=1, hours=23)
        end = start + timedelta(minutes=30)
        meeting_event_id = graph.create_event(
            f"{_MS_EVENT_PREFIX} owned meeting", start.isoformat(), end.isoformat(),
            attendee_emails=[attendee_email],
        )
        before = graph.get_event_raw(meeting_event_id)

        status, body = post_resolve(sched, monday)
        if status != 200:
            raise AssertionError(f"step6: resolve returned {status}: {body!r}")
        if body.get("plan_hash"):
            plan_hashes.add(body["plan_hash"])
        meeting_task_id = find_meeting_task_id(sched, meeting_event_id)
        flag = flags.get("OWNED_MEETINGS_ENABLED")
        pre = classify_step6_precondition(flag, meeting_task_id is not None)
        if pre == "skip":
            return _skip("6", started, f"OWNED_MEETINGS_ENABLED is {flag!r} on this "
                         "deployment (not \"true\"), so no owned meeting is imported")
        if pre == "fail":
            raise AssertionError(
                "step6: OWNED_MEETINGS_ENABLED is \"true\" but the owned meeting was not "
                "imported as a task — has the organiser re-consented with the "
                "free/busy scope (re-mint)?"
            )
        assert meeting_task_id is not None

        warnings = body.get("warnings") or []
        if not any(_FROZEN_REASON in w for w in warnings):
            raise AssertionError(
                f"step6: expected {_FROZEN_REASON} for the cross-tenant attendee "
                f"{attendee_email!r}; warnings were {warnings!r}"
            )
        r = sched.request("GET", f"/v1/tasks/{meeting_task_id}")
        r.raise_for_status()
        err = check_frozen_verdict(r.json()) or check_task_not_scheduled(body.get("schedule", []), meeting_task_id)
        if err:
            raise AssertionError(f"step6: {err}")

        if body.get("plan_hash"):
            c_status, c_body = post_commit(sched, body["plan_hash"])
            if c_status != 200:
                raise AssertionError(f"step6: commit returned {c_status}: {c_body!r}")
        err = check_event_unmoved(before, graph.get_event_raw(meeting_event_id))
        if err:
            raise AssertionError(f"step6: frozen meeting moved on commit: {err}")

        print(f"6 OK: cross-tenant attendee {attendee_email!r} unreadable -> meeting task "
              f"{meeting_task_id} frozen (movable_verdict {_FROZEN_REASON}), out of the "
              f"schedule, and its Outlook event unmoved after commit")
        return _pass("6", started)
    except AssertionError as e:
        return _fail("6", started, str(e))
    finally:
        if meeting_event_id is not None:
            try:
                graph.delete_event(meeting_event_id)
            except Exception as exc:
                print(f"step6 cleanup: could not delete meeting event: {exc}")
        sweep_ms_smoke_tasks(sched, {meeting_event_id} if meeting_event_id else set())
        sweep_ms_smoke_events(graph, monday, _smoke_lib.whoami_home_tz(sched))
        for h in plan_hashes:
            sched.request("DELETE", f"/v1/plans/{h}")


# =============================================================================
# Self-test (pure functions only, no network)
# =============================================================================


def self_test() -> int:
    assert graph_prop_id("scheduler_chunk_id") == (
        f"String {{{SCHEDULER_PROPERTY_GUID}}} Name scheduler_chunk_id"
    )

    ev_with_prop = {
        "id": "evt1",
        "singleValueExtendedProperties": [
            {"id": graph_prop_id("scheduler_chunk_id"), "value": "task-123#0"},
            {"id": graph_prop_id("other_prop"), "value": "ignored"},
        ],
    }
    assert extract_chunk_id(ev_with_prop) == "task-123#0"
    assert task_id_of_chunk(ev_with_prop) == "task-123"
    assert extract_chunk_id({"id": "evt2"}) is None
    assert task_id_of_chunk({"id": "evt2"}) is None

    assert_dev_url("https://scheduler-dev.example.com")  # ok
    assert_dev_url("https://weekly-scheduling-assistant-dev.someacct.workers.dev")  # ok
    try:
        assert_dev_url("https://scheduler.example.com")
        raise AssertionError("expected SystemExit")
    except SystemExit:
        pass
    assert_dev_db(DEV_DB_ID)  # ok
    try:
        assert_dev_db(PROD_DB_ID)
        raise AssertionError("expected SystemExit")
    except SystemExit:
        pass

    R = ScenarioResult
    assert compute_exit_code([R("1", True, 1.0), R("2", True, 1.0)]) == 0
    assert compute_exit_code([R("1", True, 1.0), R("2", False, 1.0)]) == 1
    assert compute_exit_code([R("1", True, 1.0, skipped=True)]) == 2
    assert compute_exit_code([]) == 2

    class _StubGraph:
        def __init__(self, windows: list[list[dict]]):
            self._windows = list(windows)

        def list_events(self, time_min: str, time_max: str) -> list[dict]:
            return self._windows.pop(0) if self._windows else []

    empty = _StubGraph([[]])
    assert find_blank_monday(empty, date(2026, 7, 12)) == date(2026, 7, 13)
    busy = _StubGraph([[{"subject": "x"}], []])
    assert find_blank_monday(busy, date(2026, 7, 12)) == date(2026, 7, 20)

    print("self-test: OK")
    return 0


# =============================================================================
# CLI + live run
# =============================================================================

_ALL_LEVELS = ["1", "2", "3", "4", "5", "6"]


def parse_levels(raw: str) -> list[str]:
    requested = [s.strip() for s in raw.split(",") if s.strip()]
    unknown = [s for s in requested if s not in _ALL_LEVELS]
    if unknown:
        raise SystemExit(f"unknown --levels entries {unknown!r}; choose from {_ALL_LEVELS}")
    # Always run in ascending order regardless of how they were listed — step 3
    # is a hard gate for anything after it in the SAME invocation.
    return [l for l in _ALL_LEVELS if l in requested]


def run_live(env: MsEnv, levels: list[str], console: Console) -> int:
    sched = SchedulerClient(env.identity())
    graph = GraphClient(sched)
    # D8/M2: route through the shared helper (db id -> its wrangler env; an
    # explicit SMOKE_WRANGLER_ENV must agree with it, INF-02) instead of the unparameterised
    # DevD1(repo_root=...) this used to call — that always hit scheduler-dev's
    # binding regardless of env.d1_database_id, so another env's step 5
    # (done-category seeding) would silently write users.done_color_id into
    # scheduler-dev. reset-smoke-env.py's poll wipe had the identical bug
    # (D2), fixed there first; this routes both through one helper so they
    # can't drift out of sync again.
    d1 = (
        _smoke_lib.d1_for_db_id(env.d1_database_id, Path(__file__).resolve().parent.parent)
        if env.d1_database_id else None
    )

    r = sched.request("GET", "/v1/whoami")
    r.raise_for_status()
    whoami_err, whoami_warning = whoami_preflight(r.json(), env.expected_test_account)
    if whoami_err:
        raise SystemExit(f"preflight whoami check failed: {whoami_err}")
    if whoami_warning:
        print(f"warning: {whoami_warning}", file=sys.stderr)

    # Steps 1, 4 and 6 assert against the deployed Worker's own vars (client
    # id, tenant, scope flags, OWNED_MEETINGS_ENABLED); fails closed.
    flags: dict[str, str] = {}
    if needs_deployed_vars(levels):
        flags = read_deployed_flags(env)

    results: list[ScenarioResult] = []
    stop = False
    try:
        for level in levels:
            if stop:
                results.append(_skip(level, datetime.now(tz=timezone.utc),
                                     "step 3 (extended-property round-trip gate) failed earlier in this run"))
                continue
            console.print(f"[bold]{level} starting...[/]")
            if level == "1":
                result = step1_gate_probe(env.scheduler_url, env.client_id, flags, env.authorize_host)
            elif level == "2":
                result = step2_chunks(sched, graph)
            elif level == "3":
                result = step3_ext_prop_gate(sched, graph)
                if not result.passed:
                    stop = True
            elif level == "4":
                # MsEnv.from_environ SystemExits without D1_DATABASE_ID for 4.
                assert d1 is not None
                result = step4_webhook_replan(sched, graph, d1, env.expected_test_account, flags)
            elif level == "5":
                # MsEnv.from_environ already SystemExits at startup if "5" is
                # requested without D1_DATABASE_ID (same `levels` list this
                # loop dispatches over) — d1 is guaranteed non-None here.
                assert d1 is not None
                result = step5_done_category(sched, graph, d1, env.expected_test_account)
            elif level == "6":
                # Same guarantee as above, for MS2_ATTENDEE_EMAIL / level "6".
                assert env.ms2_attendee_email
                result = step6_freebusy_degrade(sched, graph, env.ms2_attendee_email, flags)
            else:
                continue
            results.append(result)
            tag = "PASS" if result.passed else "FAIL"
            console.print(f"  {level}: {tag}  ({result.elapsed_seconds:.1f}s)  {result.notes}")

        genuine_pass = sum(1 for r in results if r.passed and not r.skipped)
        skipped = sum(1 for r in results if r.skipped)
        if _CLEANUP_RESIDUE:
            console.print(f"[bold red]CLEANUP RESIDUE[/] ({len(_CLEANUP_RESIDUE)}) — the sweeps "
                          f"left harness rows/events behind; run fails:")
            for line in _CLEANUP_RESIDUE:
                console.print(f"  {line}")
        console.print(f"TOTAL pass={genuine_pass} skipped={skipped} of {len(results)}")
        code = compute_exit_code(results, _CLEANUP_RESIDUE)
        if code == 2:
            console.print(
                "[bold yellow]ALL STEPS SKIPPED[/] — the live Microsoft path was "
                "never exercised. This is NOT a pass."
            )
        return code
    finally:
        graph.close()
        sched.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Microsoft 365 (Outlook) provider smoke harness")
    parser.add_argument("--url", default=os.environ.get("SCHEDULER_URL", ""),
                        help="Scheduler base URL (default: $SCHEDULER_URL).")
    parser.add_argument("--client-id", default=os.environ.get("SCHEDULER_CLIENT_ID", "smoke-cli"),
                        help="PKCE client_id the bearer/refresh token was minted under (default: smoke-cli).")
    parser.add_argument("--levels", default="1,2,3,4,5,6",
                        help="Comma-separated step numbers 1-6 (default: all). Always runs in "
                             "ascending order; step 3 gates anything after it in the same run.")
    parser.add_argument("--dry-run", action="store_true",
                        help="Print the selected steps and exit without making network calls.")
    parser.add_argument("--self-test", action="store_true",
                        help="Run pure-function tests only (no network).")
    args = parser.parse_args()

    if args.self_test:
        return self_test()

    levels = parse_levels(args.levels)
    console = Console(stderr=True)

    if args.dry_run:
        console.print(f"[bold]ms-smoke steps:[/] {levels}")
        return 0

    env = MsEnv.from_environ(levels, url=args.url, client_id=args.client_id)
    return run_live(env, levels, console)


if __name__ == "__main__":
    sys.exit(main())
