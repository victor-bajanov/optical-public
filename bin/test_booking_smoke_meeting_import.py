# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""booking-smoke removes the owned-meeting rows its booking events imported.

A booking-page event is organised by the owner (A) with the booker as its one
attendee, so with OWNED_MEETINGS_ENABLED on (every smoke env) the first resolve
that sees it (a webhook replan after the attendee's RSVP, --mode decline's D5
and A2) imports it as a `tasks` row of A's: context "meeting",
source {kind: "meeting", external_id: <the event id>}. Cleanup deleted the
events and the bookings rows but never those rows, so every decline run left
two behind (found by the local e2e cleanup diff, card N1; live too, since the
worker never deletes a meeting row: it only cancels one when it next resolves
that week). Cleanup now deletes exactly A's meeting rows whose external_id is
one of this run's event ids, by direct D1 like the bookings rows, and re-reads.

Run: uv run bin/test_booking_smoke_meeting_import.py
"""
from __future__ import annotations

import importlib.util
import inspect
import json
import sqlite3
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


bs = _load("booking_smoke_meeting_import", "booking-smoke.py")

OWNER = "ga@example.test"
OTHER = "gb@example.test"


class SqliteD1:
    """A tasks table in sqlite (JSON1 json_extract, as D1 has), behind the
    DevD1 surface the helpers use (query/execute)."""

    def __init__(self, rows: list[tuple[str, str, dict]]):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_subject TEXT, body TEXT, status TEXT)")
        for tid, owner, body in rows:
            self.db.execute("INSERT INTO tasks VALUES (?, ?, ?, 'pending')", (tid, owner, json.dumps(body)))
        self.sql: list[str] = []

    def query(self, sql: str) -> list[dict]:
        self.sql.append(sql)
        return [dict(r) for r in self.db.execute(sql).fetchall()]

    def execute(self, sql: str) -> None:
        self.sql.append(sql)
        self.db.execute(sql)

    def ids(self) -> set[str]:
        return {r[0] for r in self.db.execute("SELECT id FROM tasks")}


def _meeting(eid: str) -> dict:
    return {"title": "Phone call with Smoke Booker", "context": "meeting",
            "source": {"kind": "meeting", "external_id": eid}}


def _d1() -> SqliteD1:
    return SqliteD1([
        ("t-ev1", OWNER, _meeting("ev1")),             # this run's first booking event
        ("t-ev2", OWNER, _meeting("ev2")),             # this run's abort-path booking event
        ("t-real", OWNER, _meeting("ev-real")),        # a real meeting of A's: never touched
        ("t-task", OWNER, {"title": "ev1", "source": {"kind": "manual", "external_id": "ev1"}}),
        ("t-b", OTHER, _meeting("ev1")),               # another owner's row: never touched
        ("t-plain", OWNER, {"title": "plain"}),
    ])


def test_deletes_only_the_owners_meeting_rows_of_this_runs_events():
    d1 = _d1()
    ok, msg = bs.delete_imported_meeting_rows(d1, OWNER, {"ev1", "ev2"})
    assert ok, msg
    assert d1.ids() == {"t-real", "t-task", "t-b", "t-plain"}
    assert "2" in msg


def test_nothing_imported_is_clean():
    d1 = SqliteD1([("t-real", OWNER, _meeting("ev-real"))])
    ok, msg = bs.delete_imported_meeting_rows(d1, OWNER, {"ev1"})
    assert ok, msg
    assert d1.ids() == {"t-real"}


def test_no_event_and_no_d1_touch_nothing():
    d1 = _d1()
    assert bs.delete_imported_meeting_rows(d1, OWNER, set())[0]
    assert d1.sql == []
    ok, msg = bs.delete_imported_meeting_rows(None, OWNER, {"ev1"})
    assert ok and "D1 not configured" in msg


def test_event_ids_are_quoted():
    d1 = SqliteD1([("t-q", OWNER, _meeting("ev'1"))])
    ok, msg = bs.delete_imported_meeting_rows(d1, OWNER, {"ev'1"})
    assert ok, msg
    assert d1.ids() == set()


def test_a_row_that_survives_the_delete_is_reported():
    d1 = _d1()
    d1.execute = lambda sql: d1.sql.append(sql)  # a refused write: nothing deleted
    ok, msg = bs.delete_imported_meeting_rows(d1, OWNER, {"ev1", "ev2"})
    assert not ok
    assert "t-ev1" in msg and "t-ev2" in msg


@pytest.mark.parametrize("mode", ["run_base_mode", "run_decline_mode"])
def test_both_modes_delete_the_imports_after_the_events(mode):
    """After the events (so no resolve can re-import a live one) and before
    the residue check."""
    src = inspect.getsource(getattr(bs, mode))
    events, imports = src.index("delete_booking_events("), src.index("delete_imported_meeting_rows(")
    residue = src.index("verify_no_residue(")
    assert events < imports < residue


class _Cal:
    def __init__(self, events, fail=()):
        self.events, self.fail, self.deleted = events, set(fail), []

    def list_events(self, _from, _to):
        return self.events

    def delete_event(self, eid):
        if eid in self.fail:
            raise RuntimeError("refused")
        self.deleted.append(eid)


def test_delete_booking_events_reports_every_event_it_deleted_stamp_found_ones_too():
    """An event found only by its optical_booking stamp (its id never
    captured) is deleted too, and its id must reach the import cleanup."""
    cal = _Cal([{"id": "ev1"}, {"id": "ev-stamp", "extendedProperties": {"private": {"optical_booking": "bk2"}}},
                {"id": "ev-fail", "extendedProperties": {"private": {"optical_booking": "bk3"}}},
                {"id": "ev-other"}], fail={"ev-fail"})
    deleted: set[str] = set()
    ok, _ = bs.delete_booking_events(cal, ["bk1", "bk2", "bk3"], {"ev1"}, "a", "b", "t", deleted=deleted)
    assert not ok
    assert deleted == {"ev1", "ev-stamp"}


def test_a_stamp_found_events_imported_row_is_deleted():
    d1 = SqliteD1([("t-stamp", OWNER, _meeting("ev-stamp")), ("t-real", OWNER, _meeting("ev-real"))])
    cal = _Cal([{"id": "ev-stamp", "extendedProperties": {"private": {"optical_booking": "bk2"}}}])
    deleted: set[str] = set()
    bs.delete_booking_events(cal, ["bk2"], set(), "a", "b", "t", deleted=deleted)
    ok, msg = bs.delete_imported_meeting_rows(d1, OWNER, set() | deleted)
    assert ok, msg
    assert d1.ids() == {"t-real"}


@pytest.mark.parametrize("mode", ["run_base_mode", "run_decline_mode"])
def test_both_modes_pass_the_deleted_events_to_the_import_cleanup(mode):
    src = inspect.getsource(getattr(bs, mode))
    assert "deleted=deleted_events)" in src
    assert "delete_imported_meeting_rows(d1, page_owner, event_ids | deleted_events)" in src


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
