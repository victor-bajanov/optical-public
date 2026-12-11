# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "pydantic>=2.7", "rich>=13.7"]
# ///
"""The harness cleanup sweeps cover the user's LOCAL week, not the UTC one.

The harnesses seed and commit events in the user's own timezone, but their
cleanup sweeps listed `<monday>T00:00:00Z` to `<monday+7>T00:00:00Z`. East of
UTC a Monday 09:00 meeting sits on the Sunday in UTC (Sydney: Sunday 22:00Z),
so it fell outside the sweep and was left behind: regression-smoke's L2-L5.1
Monday-morning meetings, found by the local e2e cleanup diff (card N1).
`_smoke_lib.local_week_span(monday, tz)` is the owner's own local week
(Monday 00:00 to the next Monday 00:00 in their effective tz), and each
cleanup sweep lists through it; `week_sweep_span` (every zone's local week,
UTC+14 to UTC-12) is the fallback only where the tz can't be read.
regression-smoke's commit sweeps also match only chunks of this run's own
tasks (or the level's task-title prefix), never any Optical chunk: a shared
calendar can carry another deployment's chunks.

Run: uv run bin/test_smoke_cleanup_window.py
"""
from __future__ import annotations

import importlib.util
import sys
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

BIN = Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("_smoke_lib", "_smoke_lib.py")
regsmoke = _load("regsmoke_cleanup", "regression-smoke.py")
mssmoke = _load("mssmoke_cleanup", "ms-smoke.py")
mtgsmoke = _load("mtgsmoke_cleanup", "meeting-smoke.py")

MONDAY = date(2026, 11, 16)
ZONES = ["Pacific/Kiritimati", "Pacific/Auckland", "Australia/Sydney", "Asia/Kolkata", "UTC",
         "Europe/London", "America/New_York", "America/Los_Angeles", "Pacific/Honolulu",
         "Etc/GMT+12"]


def _z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _local(day: date, hour: int, minute: int, zone: str) -> str:
    return _z(datetime.combine(day, time(hour, minute), tzinfo=ZoneInfo(zone)))


@pytest.mark.parametrize("zone", ZONES)
def test_the_span_holds_every_zones_local_week(zone):
    lo, hi = lib.week_sweep_span(MONDAY)
    first = _local(MONDAY, 0, 0, zone)
    last = _local(MONDAY + timedelta(days=6), 23, 59, zone)
    assert lo <= first and last < hi, (zone, lo, first, last, hi)


@pytest.mark.parametrize("zone", ZONES)
def test_local_week_span_is_monday_to_monday_in_the_zone(zone):
    lo, hi = lib.local_week_span(MONDAY, zone)
    assert lo == _local(MONDAY, 0, 0, zone)
    assert hi == _local(MONDAY + timedelta(days=7), 0, 0, zone)


def test_local_week_span_without_a_zone_is_the_every_zone_span():
    assert lib.local_week_span(MONDAY, None) == lib.week_sweep_span(MONDAY)


def test_local_week_span_with_an_unknown_zone_is_the_every_zone_span():
    assert lib.local_week_span(MONDAY, "Not/AZone") == lib.week_sweep_span(MONDAY)


class _Resp:
    def __init__(self, status: int, body: dict):
        self.status_code, self._body = status, body

    def json(self):
        return self._body


class _Sched:
    def __init__(self, resp=None, exc=None):
        self.resp, self.exc = resp, exc

    def request(self, method, path, **_kw):
        assert (method, path) == ("GET", "/v1/whoami")
        if self.exc:
            raise self.exc
        return self.resp


def test_whoami_home_tz_reads_the_effective_zone():
    sched = _Sched(_Resp(200, {"email": "a@example.test", "home_tz": "Australia/Sydney"}))
    assert lib.whoami_home_tz(sched) == "Australia/Sydney"


@pytest.mark.parametrize("sched", [_Sched(_Resp(500, {})), _Sched(exc=RuntimeError("down")),
                                   _Sched(_Resp(200, {"email": "a@example.test"}))])
def test_whoami_home_tz_is_none_when_unreadable(sched):
    assert lib.whoami_home_tz(sched) is None


def test_the_span_stays_off_the_neighbouring_weeks_middles():
    lo, hi = lib.week_sweep_span(MONDAY)
    assert lo > _z(datetime.combine(MONDAY - timedelta(days=1), time(0), tzinfo=timezone.utc))
    assert hi < _z(datetime.combine(MONDAY + timedelta(days=8), time(0), tzinfo=timezone.utc))


class FakeCal:
    """list_events honours its window (by start), like Google and Graph."""

    def __init__(self, events: list[dict], title_key: str = "summary"):
        self.events = events
        self.title_key = title_key
        self.deleted: list[str] = []

    def list_events(self, time_min: str, time_max: str) -> list[dict]:
        return [e for e in self.events
                if time_min <= e["start"]["dateTime"] < time_max and e["id"] not in self.deleted]

    def delete_event(self, event_id: str, **_kw) -> None:
        self.deleted.append(event_id)


def _event(eid: str, title: str, start: str, title_key: str = "summary", task: str | None = None) -> dict:
    ev: dict = {"id": eid, title_key: title, "start": {"dateTime": start}}
    if task is not None:
        ev["extendedProperties"] = {"private": {"scheduler_chunk_id": f"{task}#0"}}
    return ev


SYD = "Australia/Sydney"
SYDNEY_MONDAY_9AM = _local(MONDAY, 9, 0, SYD)  # Sunday 22:00Z
SYDNEY_NEXT_MONDAY_9AM = _local(MONDAY + timedelta(days=7), 9, 0, SYD)


def test_sydney_monday_morning_is_sunday_in_utc():
    assert SYDNEY_MONDAY_9AM.startswith(f"{(MONDAY - timedelta(days=1)).isoformat()}T22:00")


def test_regression_level_sweep_deletes_a_sydney_monday_morning_meeting():
    cal = FakeCal([_event("m1", "[regression-smoke L2] 1:1", SYDNEY_MONDAY_9AM),
                   _event("m2", "[regression-smoke L2] 1:1", SYDNEY_NEXT_MONDAY_9AM)])
    regsmoke.delete_regression_calendar_events(cal, MONDAY, "2", SYD)
    assert cal.deleted == ["m1"]


COMMIT_SWEEPS = [
    ("delete_l6_calendar_events", "[regsmoke L6]"),
    ("delete_l7_calendar_events", "[regsmoke L7]"),
    ("delete_l8_calendar_events", "[regsmoke L8]"),
    ("delete_lom_calendar_events", "[regsmoke LOM]"),
]


@pytest.mark.parametrize("fn,prefix", COMMIT_SWEEPS)
def test_regression_commit_sweeps_delete_this_runs_sydney_monday_morning_chunk(fn, prefix):
    cal = FakeCal([_event("c1", f"{prefix} task", SYDNEY_MONDAY_9AM, task="own")])
    getattr(regsmoke, fn)(cal, MONDAY, SYD, {"own"})
    assert cal.deleted == ["c1"]


@pytest.mark.parametrize("fn,prefix", COMMIT_SWEEPS)
def test_regression_commit_sweeps_spare_the_next_local_monday(fn, prefix):
    cal = FakeCal([_event("c2", f"{prefix} task", SYDNEY_NEXT_MONDAY_9AM, task="own")])
    getattr(regsmoke, fn)(cal, MONDAY, SYD, {"own"})
    assert cal.deleted == []


@pytest.mark.parametrize("fn,prefix", COMMIT_SWEEPS)
def test_regression_commit_sweeps_spare_another_tasks_chunk(fn, prefix):
    """Another deployment's (or a real task's) chunk in the same week."""
    cal = FakeCal([_event("f1", "Deep work", _local(MONDAY, 11, 0, SYD), task="foreign")])
    getattr(regsmoke, fn)(cal, MONDAY, SYD, {"own"})
    assert cal.deleted == []


@pytest.mark.parametrize("fn,prefix", COMMIT_SWEEPS)
def test_regression_commit_sweeps_still_take_titled_residue(fn, prefix):
    """A prior aborted run's chunk: its task id is gone, its title is not."""
    cal = FakeCal([_event("r1", f"{prefix} old", _local(MONDAY, 11, 0, SYD), task="gone")])
    getattr(regsmoke, fn)(cal, MONDAY, SYD, set())
    assert cal.deleted == ["r1"]


def test_regression_task_cleanup_returns_the_ids_it_deleted():
    class S:
        def __init__(self):
            self.deleted: list[str] = []

        def request(self, method, path, **_kw):
            if method == "DELETE":
                self.deleted.append(path)
                return _Resp(204, {})
            if path == "/v1/templates":
                return _RR({"templates": []})
            assert path == "/v1/tasks", path
            return _RR({"tasks": [
                {"id": "t1", "source": {"kind": "mcp", "external_id": "regsmoke-L6-x"}},
                {"id": "t2", "source": {"kind": "mcp", "external_id": "someone-else"}},
            ]})

    class _RR(_Resp):
        def __init__(self, body):
            super().__init__(200, body)

        def raise_for_status(self):
            pass

    s = S()
    assert regsmoke.delete_regression_tasks_and_templates(s) == {"t1"}
    assert s.deleted == ["/v1/tasks/t1"]


def test_ms_smoke_sweep_lists_the_owners_local_week():
    graph = FakeCal([_event("g1", f"{mssmoke._MS_EVENT_PREFIX} x", SYDNEY_MONDAY_9AM, "subject"),
                     _event("g2", f"{mssmoke._MS_EVENT_PREFIX} y", SYDNEY_NEXT_MONDAY_9AM, "subject")])
    assert mssmoke.sweep_ms_smoke_events(graph, MONDAY, SYD) == []
    assert graph.deleted == ["g1"]


def test_meeting_smoke_sweep_lists_the_owners_local_week():
    cal = FakeCal([_event("e1", f"{mtgsmoke._MS_EVENT_PREFIX} x", SYDNEY_MONDAY_9AM),
                   _event("e2", f"{mtgsmoke._MS_EVENT_PREFIX} y", SYDNEY_NEXT_MONDAY_9AM)])
    mtgsmoke.delete_mtgsmoke_calendar_events(cal, MONDAY, SYD)
    assert cal.deleted == ["e1"]


@pytest.mark.parametrize("filename,needle", [
    ("delegation-smoke.py", "local_week_span(self.w1, "),
    ("meeting-find-smoke.py", "local_week_span(monday, "),
    ("meeting-smoke.py", "local_week_span(ctx.monday, organiser_home_tz(label"),
])
def test_class_bound_cleanup_sweeps_list_the_owners_local_week(filename, needle):
    """Sweeps inside a harness class (no seam to call alone) name the span."""
    assert needle in (BIN / filename).read_text()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
