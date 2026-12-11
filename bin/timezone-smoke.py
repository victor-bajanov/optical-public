#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Live smoke for the user-settable timezone (internal design notes,
Card D). Runs against any non-prod env with either provider's bearer;
nothing here is provider-specific (the resolves land on whichever calendar
the bearer belongs to, and only ever propose — no calendar writes).

Structured like bin/config-smoke.py: PEP 723 + uv, _smoke_lib's bearer
client, secrets injected externally (never `op` inside this script):

    op run --env-file=.env -- uv run bin/timezone-smoke.py > /tmp/timezone-smoke.out 2>&1

Flow:
  STARTUP  DELETE /v1/timezone (must come back source "default") and delete
      any leftover tzsmoke tasks, so a crashed earlier run can't leave the
      account on a far zone or crowd the week.
  Z1  GET /v1/timezone baseline — source "default", superseded_plans 0,
      tz == whoami.home_tz. Z1.tz: that default is the deployed
      SCHEDULER_TZ var (read off the Workers settings API with
      CLOUDFLARE_API_TOKEN; without the token the line is SKIP, never PASS;
      under SMOKE_TARGET=local it is read off the launcher's /__local/vars).
  Z2  PATCH each invalid zone (unknown name, UTC offset, bare EST) -> 400
      validation_failed; the stored zone is unchanged.
  Z2b PATCH the legacy alias Asia/Calcutta -> stored as Asia/Kolkata,
      source "user"; DELETE restores the default (before any fixture exists).
  Z3  Baseline behaviour leg: ~14 h of free-floating tasks, POST
      /v1/resolve over the user's local Mon 00:00 -> next Mon 00:00 in the
      baseline zone; every task placed, none dropped. The local time-of-day
      band (the placed chunks' envelope) is derived from THIS resolve, not
      hardcoded, so the smoke tracks whatever config_business_hours the
      account has, and must be >= 4 h wide. The fixtures are sized to fill
      most of a working week, so the envelope approaches the real
      business-hours hull. Weekdays are not checked: which days the solver
      picks is not a timezone property. GET /v1/plans lists the Z3 plan.
      One fixture carries a soft preferred window with no tz; it is kept
      out of the band (derive and check), since after Z4 it pulls toward
      the old zone's hours.
  Z4  PATCH a far zone, lower-cased (e.g. "europe/london" from
      Australia/Sydney) -> 200, tz canonical, source "user",
      superseded_plans >= 1; whoami.home_tz matches; GET /v1/plans/{Z3 hash}
      is 404 and GET /v1/plans no longer lists it; the windowed fixture's
      preferred_windows[0].tz is now the baseline zone (the zone being
      left), the window otherwise unchanged, and every other fixture's
      preferred_windows is still [].
  Z5  Vacuity guard first: the round-the-clock gap between the two zones
      (at the new window's start) must be >= the band's width, or the band
      check could not tell old-zone hours from new-zone hours — that FAILS
      as "inconclusive", never passes silently. Then the same tasks are
      resolved over the user's local week in the NEW zone: every placed
      chunk, read in the new zone, sits inside the Z3 band (business hours
      followed the user), and the UTC instants differ from Z3's. GET
      /v1/plans (which lists only plans stored in the current zone) lists
      the Z5 plan, so it was stored with window_tz = the far zone.
  Z6  DELETE /v1/timezone -> source "default", tz == the baseline,
      superseded_plans >= 1 and GET /v1/plans/{Z5 hash} is 404;
      whoami.home_tz matches.
  Z7  Teardown (finally): delete this run's tasks and plans and DELETE
      /v1/timezone, then verify GET /v1/timezone is back at the default,
      GET /v1/plans lists none of the run's plans, and GET /v1/plans/{hash}
      is 404 for each (that route does not filter by zone).

Scope: both resolves pass their window EXPLICITLY, so this smoke proves
business hours follow the user's zone within a given window. It does not
exercise week-identity derivation (which week the webhook replan, Monday
cron or accept path picks for a zone); that is covered by the worker's
vitest suite, not here.

The far zone maximises the ROUND-THE-CLOCK gap from the baseline (see
far_zone): a worker that still applied the old zone's business hours would
place chunks on the new zone's night, which the band check catches. A zone
that is 18 h behind (Sydney -> LA) is only 6 h round the clock, and would
leave half the old hours inside the new band.

A subject with no users row gets 404 {error:"no_user_row"} from PATCH/DELETE
(not expected for a minted smoke account); the failure message says so.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL
Optional:
  A_CLIENT_ID (default "smoke-cli"); CLOUDFLARE_API_TOKEN (Workers Scripts
  read, for Z1.tz — absent = SKIP), CLOUDFLARE_ACCOUNT_ID (default the
  optical account), SMOKE_WRANGLER_ENV (default "dev": the script read is
  `<name>-<env>`)

No D1 access: every write this harness makes has an API undo. The account
is left on the instance default zone (source "default"), whatever it had
before — the startup DELETE is the crash-residue reset, like config-smoke's
reset_config.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
assert_dev_url = _smoke_lib.assert_dev_url
req = _smoke_lib.req
_safe_json = _smoke_lib.safe_json_body
fetch_deployed_vars = _smoke_lib.fetch_deployed_vars
script_name_for = _smoke_lib.script_name_for
DEFAULT_ACCOUNT_ID = _smoke_lib.DEFAULT_ACCOUNT_ID

# Candidate far zones, all canonical IANA names. far_zone picks whichever is
# furthest round the clock from the baseline at the time of the run.
FAR_ZONE_CANDIDATES = (
    "Europe/London",
    "America/Los_Angeles",
    "America/New_York",
    "Asia/Tokyo",
    "Asia/Kolkata",
    "Australia/Sydney",
)
# "+10:00" is a valid Intl timeZone under current ECMA-402 but not an IANA zone;
# "EST" resolves to America/Panama (no DST), so the server rejects bare names.
INVALID_ZONES = ("Not/AZone", "+10:00", "EST")
# How far out the resolved week sits: clear of the current week's live
# traffic, same idea as config-smoke's next_blank_monday.
MIN_DAYS_OUT = 21
# Free-floating fixtures: no pin, no deadline, no windows. earliest_start is
# set to the resolved window's start (a future window only admits an
# unanchored task whose earliest_start floor is inside it —
# worker/src/planning/task-window.ts).
# ~14 h in total: enough to fill most of a working week's business hours so
# the Z3 envelope approaches the real hull (bin/test_timezone_smoke.py pins
# 12-16 h).
_TASK_SHAPES = (
    ("deep", 120), ("admin", 90), ("deep", 120), ("admin", 90),
    ("deep", 120), ("admin", 90), ("deep", 90), ("admin", 120),
)
TITLE_PREFIX = "[tzsmoke]"  # also in bin/reset-smoke-env.py HARNESS_TITLE_PREFIXES
EXTERNAL_ID_PREFIX = "tzsmoke-"
# Z4 stamping check: fixture WINDOWED_INDEX carries one soft preferred window
# with no tz; the zone change must stamp the zone being left onto it
# (stampPreferredWindowTzStmt) and leave every other fixture's [] alone.
# Soft, so it never overrides the business-hours floor the band check reads.
WINDOWED_INDEX = 0
UNTIMEZONED_WINDOW = {"days": ["mon", "tue", "wed", "thu", "fri"], "start": "10:00", "end": "12:00", "hard": False}
# A legacy alias and its canonical zone (schema/common.ts alias map).
ALIAS_ZONE = ("Asia/Calcutta", "Asia/Kolkata")
# Z3's derived band must be at least this wide, or "every Z5 chunk inside the
# band" is a narrow claim about a sliver of the day.
MIN_BAND_MINUTES = 240


# =============================================================================
# Pure logic (bin/test_timezone_smoke.py)
# =============================================================================


def is_tzsmoke_task(task: dict) -> bool:
    """A task this harness created (title prefix, or external_id prefix if
    the title was edited). Used by the startup leftover sweep."""
    title = task.get("title")
    if isinstance(title, str) and title.startswith(TITLE_PREFIX):
        return True
    src = task.get("source")
    ext = src.get("external_id") if isinstance(src, dict) else None
    return isinstance(ext, str) and ext.startswith(EXTERNAL_ID_PREFIX)


def tz_failure(label: str, method: str, status: int, body: dict) -> str:
    msg = f"{label}: {method} /v1/timezone: {status} {_trunc(body)}"
    if status == 404 and isinstance(body, dict) and body.get("error") == "no_user_row":
        msg += (" — the subject has no users row (no_user_row); sign in once "
                "(re-mint the smoke identity) so the worker provisions it")
    return msg


def utc_offset_minutes(tz: str, at: datetime) -> int:
    off = at.astimezone(ZoneInfo(tz)).utcoffset()
    assert off is not None
    return int(off.total_seconds() // 60)


def _circular_gap(a: int, b: int) -> int:
    d = abs(a - b) % 1440
    return min(d, 1440 - d)


def far_zone(baseline_tz: str, at: datetime) -> str:
    """The candidate furthest from `baseline_tz` round the clock at `at`
    (ties go to the earlier candidate)."""
    base = utc_offset_minutes(baseline_tz, at)
    best, best_gap = None, -1
    for z in FAR_ZONE_CANDIDATES:
        if z == baseline_tz:
            continue
        gap = _circular_gap(utc_offset_minutes(z, at), base)
        if gap > best_gap:
            best, best_gap = z, gap
    assert best is not None
    return best


def next_local_monday(now_utc: datetime, tz: str, min_days: int = MIN_DAYS_OUT) -> date:
    """The first Monday at least `min_days` after the user's LOCAL today."""
    local_today = now_utc.astimezone(ZoneInfo(tz)).date()
    cand = local_today + timedelta(days=min_days)
    return cand + timedelta(days=(7 - cand.weekday()) % 7)


def _utc_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def local_week_window(monday: date, tz: str) -> tuple[str, str]:
    """[local Mon 00:00, next local Mon 00:00) as UTC ISO-Z. Each end is
    localised separately, so a DST week is 167 or 169 h, not 168."""
    if monday.weekday() != 0:
        raise ValueError(f"{monday} is not a Monday")
    zone = ZoneInfo(tz)
    nxt = monday + timedelta(days=7)
    start = datetime(monday.year, monday.month, monday.day, tzinfo=zone)
    end = datetime(nxt.year, nxt.month, nxt.day, tzinfo=zone)
    return _utc_z(start), _utc_z(end)


def _parse_instant(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def chunk_local_span(chunk: dict, tz: str) -> tuple[int, int, int]:
    """(weekday Mon=0, start minute-of-day, end minute) in `tz`. The end is
    measured from the start day's midnight, so a chunk ending at local
    midnight is 1440 and one crossing it exceeds 1440."""
    zone = ZoneInfo(tz)
    s = _parse_instant(chunk["start"]).astimezone(zone)
    e = _parse_instant(chunk["end"]).astimezone(zone)
    start_min = s.hour * 60 + s.minute
    end_min = (e.date() - s.date()).days * 1440 + e.hour * 60 + e.minute
    return s.weekday(), start_min, end_min


@dataclass(frozen=True)
class Band:
    """A local time-of-day envelope, in minutes from local midnight. No
    weekday component: which days the solver uses is not a tz property."""
    start_min: int
    end_min: int

    @property
    def width_min(self) -> int:
        return self.end_min - self.start_min

    def describe(self) -> str:
        return (f"{self.start_min // 60:02d}:{self.start_min % 60:02d}-"
                f"{self.end_min // 60:02d}:{self.end_min % 60:02d}")


def derive_band(chunks: list[dict], tz: str) -> Band:
    """The local time-of-day envelope of the placed chunks, read in `tz`."""
    if not chunks:
        raise ValueError("cannot derive a band from zero placed chunks")
    spans = [chunk_local_span(c, tz) for c in chunks]
    return Band(start_min=min(s for _, s, _ in spans), end_min=max(e for _, _, e in spans))


def inconclusive_reason(base_tz: str, far_tz: str, at: datetime, band: Band) -> str | None:
    """None when the band check can discriminate: old-zone placements are
    shifted by the zones' round-the-clock gap, and miss a band of width w
    entirely only when that gap is >= w. Otherwise a reason string."""
    gap = _circular_gap(utc_offset_minutes(far_tz, at), utc_offset_minutes(base_tz, at))
    if gap >= band.width_min:
        return None
    return (f"inconclusive: {base_tz} and {far_tz} are {gap} min apart round the clock at {_utc_z(at)}, "
            f"narrower than the {band.width_min} min band {band.describe()} — old-zone placements "
            f"could still land inside it, so the band check proves nothing")


def band_violations(chunks: list[dict], tz: str, band: Band) -> list[str]:
    """One message per chunk whose local time of day in `tz` leaves `band`."""
    out = []
    for c in chunks:
        wd, s, e = chunk_local_span(c, tz)
        if not (s >= band.start_min and e <= band.end_min):
            out.append(
                f"task {c.get('task_id')} chunk {c.get('chunk_id')} at {c.get('start')}..{c.get('end')} "
                f"is weekday {wd} {s // 60:02d}:{s % 60:02d}-{e // 60:02d}:{e % 60:02d} in {tz}, "
                f"outside {band.describe()}"
            )
    return out


def start_instants(chunks: list[dict]) -> frozenset[datetime]:
    return frozenset(_parse_instant(c["start"]) for c in chunks)


def harness_chunks(schedule: list[dict], task_ids: set[str]) -> list[dict]:
    return [c for c in schedule if c.get("task_id") in task_ids]


def invalid_zone_refusal_ok(status: int, body: dict) -> bool:
    return status == 400 and isinstance(body, dict) and body.get("error") == "validation_failed"


def scheduler_tz_verdict(base_tz: str, deployed: dict[str, str] | None) -> tuple[str, str]:
    """("PASS"|"FAIL"|"SKIP", message): is the default zone the worker reports
    the deployed SCHEDULER_TZ var? `deployed` None = no CLOUDFLARE_API_TOKEN,
    so the sub-check can't run (a SKIP, never a PASS)."""
    if deployed is None:
        return "SKIP", "deployed SCHEDULER_TZ not read (no CLOUDFLARE_API_TOKEN in the environment)"
    want = deployed.get("SCHEDULER_TZ")
    if not want:
        return "FAIL", "the deployed worker has no SCHEDULER_TZ plain-text var"
    if want != base_tz:
        return "FAIL", f"default tz {base_tz!r} != deployed SCHEDULER_TZ {want!r}"
    return "PASS", f"default tz == deployed SCHEDULER_TZ ({want})"


def all_placed(body: dict, task_ids: set[str]) -> bool:
    """Every one of `task_ids` has a chunk in the schedule and none is dropped."""
    dropped = {d.get("task_id") for d in body.get("dropped") or []}
    placed = {c.get("task_id") for c in body.get("schedule") or []}
    return not (task_ids & dropped) and task_ids <= placed


def band_wide_enough(band: Band, min_minutes: int = MIN_BAND_MINUTES) -> bool:
    return band.width_min >= min_minutes


def listed_run_hashes(plans_body: dict, hashes: set[str]) -> set[str]:
    return {p.get("plan_hash") for p in plans_body.get("plans") or []} & set(hashes)


def plan_listed(plans_body: dict, plan_hash: str) -> bool:
    return bool(listed_run_hashes(plans_body, {plan_hash}))


def stamped_windows_ok(task: dict, expected_tz: str, expected_window: dict | None = None) -> bool:
    """Every preferred window on `task` carries `expected_tz` (and, when
    given, is otherwise `expected_window` unchanged). An empty list is not
    stamped: the fixture had a window."""
    wins = task.get("preferred_windows")
    if not isinstance(wins, list) or not wins:
        return False
    for w in wins:
        if not isinstance(w, dict) or w.get("tz") != expected_tz:
            return False
        if expected_window is not None and {k: v for k, v in w.items() if k != "tz"} != expected_window:
            return False
    return True


def task_bodies(run_id: str, earliest_start: str) -> list[dict]:
    out = []
    for i, (ctx, minutes) in enumerate(_TASK_SHAPES):
        ext = f"{EXTERNAL_ID_PREFIX}{run_id}-{i}"
        out.append({
            "title": f"{TITLE_PREFIX} task {i}",
            "context": ctx,
            "priority": 70,
            "duration_minutes": minutes,
            "earliest_start": earliest_start,
            "deadline": None,
            "preferred_windows": [dict(UNTIMEZONED_WINDOW)] if i == WINDOWED_INDEX else [],
            "dependencies": [],
            "pinned_at": None,
            "source": {"kind": "mcp", "external_id": ext},
            "status": "pending",
        })
    return out


# =============================================================================
# HTTP
# =============================================================================


def _trunc(obj) -> str:
    return repr(obj)[:400]


def get_tz(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("GET", "/v1/timezone")
    return r.status_code, _safe_json(r)


def patch_tz(sched: SchedulerClient, tz: str) -> tuple[int, dict]:
    r = sched.request("PATCH", "/v1/timezone", json={"tz": tz})
    return r.status_code, _safe_json(r)


def delete_tz(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("DELETE", "/v1/timezone")
    return r.status_code, _safe_json(r)


def whoami_home_tz(sched: SchedulerClient) -> str | None:
    r = sched.request("GET", "/v1/whoami")
    r.raise_for_status()
    return r.json().get("home_tz")


def post_resolve(sched: SchedulerClient, window: tuple[str, str]) -> tuple[int, dict]:
    body = {"window_start": window[0], "window_end": window[1]}
    r = sched.request("POST", "/v1/resolve", json=body)
    status, out = r.status_code, _safe_json(r)
    if status == 502:
        print(f"NOTE — resolve 502 (cold solver?): {_trunc(out)} — retrying once")
        r = sched.request("POST", "/v1/resolve", json=body)
        status, out = r.status_code, _safe_json(r)
    return status, out


def check_tz_body(label: str, body: dict) -> None:
    assert isinstance(body.get("tz"), str) and body["tz"], f"{label}: no tz in {_trunc(body)}"
    assert body.get("source") in ("user", "default"), f"{label}: bad source in {_trunc(body)}"
    assert isinstance(body.get("superseded_plans"), int), f"{label}: bad superseded_plans in {_trunc(body)}"


def resolve_placed(label: str, sched: SchedulerClient, window: tuple[str, str],
                   task_ids: set[str], plan_hashes: set[str],
                   require_all: bool = False) -> tuple[list[dict], str, dict]:
    """POST /v1/resolve -> 200 with a plan_hash and at least one of this
    run's chunks (every task placed, none dropped, with `require_all`).
    Returns (this run's chunks, plan_hash, resolve body)."""
    status, body = post_resolve(sched, window)
    assert status == 200, f"{label}: POST /v1/resolve {window}: expected 200, got {status} {_trunc(body)}"
    plan_hash = body.get("plan_hash")
    assert isinstance(plan_hash, str) and plan_hash, f"{label}: no plan_hash in {_trunc(body)}"
    plan_hashes.add(plan_hash)
    placed = harness_chunks(body.get("schedule", []), task_ids)
    assert placed, (
        f"{label}: none of this run's tasks were placed over {window} "
        f"(dropped={_trunc(body.get('dropped'))})"
    )
    if require_all:
        assert all_placed(body, task_ids), (
            f"{label}: not every task placed over {window}: placed "
            f"{sorted({c.get('task_id') for c in placed})} of {sorted(task_ids)}, "
            f"dropped={_trunc(body.get('dropped'))}"
        )
    return placed, plan_hash, body


def get_plans(sched: SchedulerClient, label: str) -> dict:
    r = sched.request("GET", "/v1/plans")
    out = _safe_json(r)
    assert r.status_code == 200, f"{label}: GET /v1/plans: {r.status_code} {_trunc(out)}"
    return out


def plan_status(sched: SchedulerClient, plan_hash: str) -> int:
    return sched.request("GET", f"/v1/plans/{plan_hash}").status_code


def get_task(sched: SchedulerClient, label: str, task_id: str) -> dict:
    r = sched.request("GET", f"/v1/tasks/{task_id}")
    out = _safe_json(r)
    assert r.status_code == 200, f"{label}: GET /v1/tasks/{task_id}: {r.status_code} {_trunc(out)}"
    return out


def read_deployed_vars(url: str, environ=os.environ, fetch=None, fetch_local=None) -> dict[str, str] | None:
    """The deployed worker's plain-text vars, or None without a
    CLOUDFLARE_API_TOKEN (the SCHEDULER_TZ sub-check is then a SKIP). The
    script is `<name>-<SMOKE_WRANGLER_ENV>` (default dev), the account
    CLOUDFLARE_ACCOUNT_ID (default the optical account). SCHEDULER_URL is
    checked against that env first (assert_url_matches_env), so a stale
    SMOKE_WRANGLER_ENV can't read another worker's vars. SMOKE_TARGET=local
    reads the launcher's /__local/vars instead (no token needed). An API error with a
    token present raises: a posture that couldn't be read is not a skip."""
    if _smoke_lib.is_local_target(environ):
        # The launcher's /__local/vars: no token, account or script name.
        return (fetch_local or _smoke_lib.fetch_local_vars)(environ=environ)
    token = environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        return None
    wrangler_env = environ.get("SMOKE_WRANGLER_ENV", "dev")
    _smoke_lib.assert_url_matches_env(url, wrangler_env)
    return (fetch or fetch_deployed_vars)(
        environ.get("CLOUDFLARE_ACCOUNT_ID", DEFAULT_ACCOUNT_ID),
        script_name_for(wrangler_env),
        token,
    )


def plans_still_present(statuses: dict[str, int]) -> list[str]:
    """Hashes whose GET /v1/plans/{h} was not 404 (that route does not
    filter by zone, unlike GET /v1/plans)."""
    return sorted(h for h, st in statuses.items() if st != 404)


def cleanup(sched: SchedulerClient, task_ids: list[str], plan_hashes: set[str]) -> bool:
    """Never raises (must not mask an in-flight AssertionError). A 404 on a
    plan is fine: the tz change already superseded it."""
    ok = True
    for tid in task_ids:
        try:
            r = sched.request("DELETE", f"/v1/tasks/{tid}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/tasks/{tid} returned {r.status_code}", file=sys.stderr)
                ok = False
        except Exception as e:
            print(f"CLEANUP: WARNING — DELETE /v1/tasks/{tid} raised {e!r}", file=sys.stderr)
            ok = False
    for h in plan_hashes:
        try:
            r = sched.request("DELETE", f"/v1/plans/{h}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/plans/{h} returned {r.status_code}", file=sys.stderr)
                ok = False
        except Exception as e:
            print(f"CLEANUP: WARNING — DELETE /v1/plans/{h} raised {e!r}", file=sys.stderr)
            ok = False
    return ok


def reset_tz(sched: SchedulerClient, label: str) -> bool:
    """DELETE /v1/timezone. Never raises; see cleanup."""
    try:
        status, body = delete_tz(sched)
    except Exception as e:
        print(f"{label}: WARNING — DELETE /v1/timezone raised {e!r}", file=sys.stderr)
        return False
    if status != 200 or body.get("source") != "default":
        print(f"{label}: WARNING — {tz_failure(label, 'DELETE', status, body)}", file=sys.stderr)
        return False
    return True


def sweep_leftovers(sched: SchedulerClient) -> int:
    """Delete tzsmoke tasks a crashed earlier run left behind."""
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    n = 0
    for t in r.json().get("tasks", []):
        if is_tzsmoke_task(t) and isinstance(t.get("id"), str):
            dr = sched.request("DELETE", f"/v1/tasks/{t['id']}")
            assert dr.status_code in (200, 204, 404), (
                f"STARTUP: DELETE leftover task {t['id']}: {dr.status_code} {_trunc(_safe_json(dr))}"
            )
            n += 1
    return n


# =============================================================================
# Main
# =============================================================================


def main() -> None:
    sys.stdout.reconfigure(line_buffering=True)
    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    sched = SchedulerClient(ident)

    try:
        r = sched.request("GET", "/v1/whoami")
        r.raise_for_status()
        active = r.json()
        if active.get("email") != ident.expected_email:
            sys.exit(
                f"active account {active.get('email')!r} != A_EXPECTED_EMAIL "
                f"{ident.expected_email!r}; refusing to run"
            )
        print(f"active account: {active.get('email')}")

        # STARTUP — crash-residue reset: back to the instance default zone
        # (asserted, not best-effort: the baseline below must be "default")
        # and no leftover fixtures from an earlier run.
        status, body = delete_tz(sched)
        assert status == 200, tz_failure("STARTUP", "DELETE", status, body)
        assert body.get("source") == "default", f"STARTUP: DELETE did not reset to default: {_trunc(body)}"
        swept = sweep_leftovers(sched)
        print(f"STARTUP OK — timezone reset to default ({body.get('tz')}); {swept} leftover tzsmoke task(s) removed")

        # Z1 — baseline.
        status, baseline = get_tz(sched)
        assert status == 200, tz_failure("Z1", "GET", status, baseline)
        check_tz_body("Z1", baseline)
        assert baseline["source"] == "default", f"Z1: expected source:default after reset: {_trunc(baseline)}"
        assert baseline["superseded_plans"] == 0, f"Z1: GET must report superseded_plans 0: {_trunc(baseline)}"
        base_tz = baseline["tz"]
        home = whoami_home_tz(sched)
        assert home == base_tz, f"Z1: whoami.home_tz {home!r} != GET /v1/timezone tz {base_tz!r}"
        now = datetime.now(timezone.utc)
        far = far_zone(base_tz, now)
        print(f"Z1 PASS — baseline tz={base_tz} source=default; far zone {far}")
        # Z1.tz — the default is the deployed SCHEDULER_TZ, not just whatever
        # GET /v1/timezone says (Z6/Z7 compare against base_tz, so they ride
        # this check). No token: SKIP, never PASS.
        tz_verdict, tz_msg = scheduler_tz_verdict(base_tz, read_deployed_vars(url))
        assert tz_verdict != "FAIL", f"Z1.tz: {tz_msg}"
        print(f"Z1.tz {tz_verdict} — {tz_msg}")

        run_id = uuid.uuid4().hex[:8]
        task_ids: list[str] = []
        plan_hashes: set[str] = set()
        try:
            # Z2 — each invalid zone is refused and changes nothing.
            for zone in INVALID_ZONES:
                status, body = patch_tz(sched, zone)
                assert invalid_zone_refusal_ok(status, body), (
                    f"Z2: PATCH {zone!r}: expected 400 validation_failed, got {status} {_trunc(body)}"
                )
                status, after = get_tz(sched)
                assert status == 200 and after.get("tz") == base_tz and after.get("source") == "default", (
                    f"Z2: invalid PATCH {zone!r} changed the stored zone: {_trunc(after)}"
                )
                print(f"Z2 PASS — PATCH {zone!r} rejected 400 ({body.get('error')}); zone unchanged")

            # Z2b — a legacy alias is stored canonical; then back to default.
            # Runs before any fixture exists, so its stamping touches none.
            alias, canonical = ALIAS_ZONE
            status, body = patch_tz(sched, alias)
            assert status == 200, tz_failure("Z2b", "PATCH", status, body)
            assert body.get("tz") == canonical and body.get("source") == "user", (
                f"Z2b: PATCH {alias!r}: expected tz={canonical} source=user, got {_trunc(body)}"
            )
            status, body = delete_tz(sched)
            assert status == 200, tz_failure("Z2b", "DELETE", status, body)
            assert body.get("tz") == base_tz and body.get("source") == "default", (
                f"Z2b: DELETE did not restore tz={base_tz} source=default: {_trunc(body)}"
            )
            print(f"Z2b PASS — PATCH {alias!r} stored as {canonical}; DELETE restored {base_tz}")

            # Z3 — baseline resolve; derive the local band from it.
            monday_a = next_local_monday(now, base_tz)
            window_a = local_week_window(monday_a, base_tz)
            for b in task_bodies(run_id, window_a[0]):
                r = sched.request("POST", "/v1/tasks", json=b)
                assert r.status_code in (200, 201), f"Z3: POST /v1/tasks: {r.status_code} {_trunc(_safe_json(r))}"
                task_ids.append(r.json()["id"])
            ids = set(task_ids)
            windowed_id = task_ids[WINDOWED_INDEX]
            # The windowed fixture's soft window pulls it toward old-zone
            # hours after Z4, so it stays out of the band (derive and check).
            band_ids = ids - {windowed_id}
            placed_a, z3_hash, _ = resolve_placed("Z3", sched, window_a, ids, plan_hashes, require_all=True)
            band = derive_band(harness_chunks(placed_a, band_ids), base_tz)
            assert band_wide_enough(band), (
                f"Z3: local band {band.describe()} is {band.width_min} min, narrower than "
                f"{MIN_BAND_MINUTES} — too thin for the Z5 band check to mean anything"
            )
            assert plan_listed(get_plans(sched, "Z3"), z3_hash), f"Z3: GET /v1/plans does not list {z3_hash}"
            print(f"Z3 PASS — all {len(ids)} task(s) placed ({len(placed_a)} chunk(s)) over local week of "
                  f"{monday_a} in {base_tz}; local band {band.describe()}; GET /v1/plans lists {z3_hash}")

            # Z4 — lower-cased far zone is canonicalised; whoami follows.
            status, body = patch_tz(sched, far.lower())
            assert status == 200, tz_failure("Z4", "PATCH", status, body)
            check_tz_body("Z4", body)
            assert body["tz"] == far, f"Z4: expected canonical {far!r}, got {_trunc(body)}"
            assert body["source"] == "user", f"Z4: expected source:user, got {_trunc(body)}"
            assert body["superseded_plans"] >= 1, (
                f"Z4: Z3 left a pending plan but superseded_plans is {body['superseded_plans']}"
            )
            superseded = body["superseded_plans"]
            home = whoami_home_tz(sched)
            assert home == far, f"Z4: whoami.home_tz {home!r} != {far!r}"
            # The discard is of Z3's plan itself, not just a count.
            st = plan_status(sched, z3_hash)
            assert st == 404, f"Z4: GET /v1/plans/{z3_hash} after the zone change: expected 404, got {st}"
            assert not plan_listed(get_plans(sched, "Z4"), z3_hash), f"Z4: GET /v1/plans still lists {z3_hash}"
            # The untimezoned window is frozen in the zone being left; the
            # window-less fixtures are untouched.
            t = get_task(sched, "Z4", windowed_id)
            assert stamped_windows_ok(t, base_tz, UNTIMEZONED_WINDOW), (
                f"Z4: task {windowed_id} preferred_windows not stamped with {base_tz}: "
                f"{_trunc(t.get('preferred_windows'))}"
            )
            for tid in task_ids:
                if tid == windowed_id:
                    continue
                pw = get_task(sched, "Z4", tid).get("preferred_windows")
                assert pw == [], f"Z4: window-less task {tid} gained preferred_windows {_trunc(pw)}"
            print(f"Z4 PASS — PATCH {far.lower()!r} -> tz={far} source=user superseded_plans={superseded}; "
                  f"whoami.home_tz={home}; Z3 plan 404 and unlisted; untimezoned window stamped {base_tz}, "
                  f"other {len(task_ids) - 1} task(s) still []")

            # Z5 — vacuity guard, then the same tasks over the user's local
            # week in the new zone.
            monday_b = next_local_monday(now, far)
            window_b = local_week_window(monday_b, far)
            reason = inconclusive_reason(base_tz, far, _parse_instant(window_b[0]), band)
            assert reason is None, f"Z5: {reason}"
            for tid in task_ids:
                r = sched.request("PATCH", f"/v1/tasks/{tid}", json={"earliest_start": window_b[0]})
                assert r.status_code == 200, f"Z5: PATCH /v1/tasks/{tid}: {r.status_code} {_trunc(_safe_json(r))}"
            placed_b, z5_hash, _ = resolve_placed("Z5", sched, window_b, ids, plan_hashes)
            bad = band_violations(harness_chunks(placed_b, band_ids), far, band)
            assert not bad, "Z5: chunks outside the baseline's local band:\n  " + "\n  ".join(bad)
            assert start_instants(placed_b) != start_instants(placed_a), (
                "Z5: placements have the same UTC instants under both zones — business hours did not move"
            )
            # Listed under the new zone: the plan was stored with window_tz = far.
            assert plan_listed(get_plans(sched, "Z5"), z5_hash), (
                f"Z5: GET /v1/plans (effective tz {far}) does not list {z5_hash}"
            )
            print(f"Z5 PASS — {len(placed_b)} chunk(s) over local week of {monday_b} in {far} all inside "
                  f"{band.describe()} local; UTC instants moved; GET /v1/plans lists {z5_hash}")

            # Z6 — DELETE falls back to the instance default.
            status, body = delete_tz(sched)
            assert status == 200, tz_failure("Z6", "DELETE", status, body)
            check_tz_body("Z6", body)
            assert body["source"] == "default", f"Z6: expected source:default, got {_trunc(body)}"
            assert body["tz"] == base_tz, f"Z6: default tz {body['tz']!r} != baseline default {base_tz!r}"
            assert body["superseded_plans"] >= 1, (
                f"Z6: Z5 left a pending plan but superseded_plans is {body['superseded_plans']}"
            )
            home = whoami_home_tz(sched)
            assert home == base_tz, f"Z6: whoami.home_tz {home!r} != {base_tz!r}"
            st = plan_status(sched, z5_hash)
            assert st == 404, f"Z6: GET /v1/plans/{z5_hash} after DELETE: expected 404, got {st}"
            print(f"Z6 PASS — DELETE -> tz={body['tz']} source=default superseded_plans="
                  f"{body['superseded_plans']}; whoami.home_tz={home}; Z5 plan 404")

        finally:
            # Always DELETE: the account ends on the instance default,
            # never a far zone, whatever happened above.
            tasks_ok = cleanup(sched, task_ids, plan_hashes)
            tz_ok = reset_tz(sched, "CLEANUP")
            if tasks_ok and tz_ok:
                print(f"CLEANUP OK — {len(task_ids)} task(s) and {len(plan_hashes)} plan(s) removed; "
                      f"timezone reset to default")
            else:
                print("CLEANUP WARNING — teardown did not fully succeed; see warnings above", file=sys.stderr)

        # Z7 — the teardown reset actually took.
        status, body = get_tz(sched)
        assert status == 200, tz_failure("Z7", "GET", status, body)
        assert body.get("tz") == base_tz and body.get("source") == "default", (
            f"Z7: expected tz={base_tz} source=default, got {_trunc(body)}"
        )
        left = listed_run_hashes(get_plans(sched, "Z7"), plan_hashes)
        assert not left, f"Z7: GET /v1/plans still lists this run's plan(s): {sorted(left)}"
        # GET /v1/plans lists only the current zone's plans; a far-zone plan
        # left behind would not show there, so every hash must also be 404.
        present = plans_still_present({h: plan_status(sched, h) for h in plan_hashes})
        assert not present, f"Z7: GET /v1/plans/{{hash}} not 404 for: {present}"
        assert tasks_ok and tz_ok, "Z7: teardown did not fully succeed; see warnings above"
        print(f"Z7 PASS — back to tz={base_tz} source=default; none of the run's "
              f"{len(plan_hashes)} plan(s) listed, each 404")

        print("ALL PASS")

    finally:
        sched.close()


if __name__ == "__main__":
    main()
