# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""booking-smoke puts the owner's config_booking_page row back as it found it.

Cleanup used to PUT enabled=false and stop there, so a run on an owner with no
booking page left a disabled row behind (found by the local e2e cleanup diff,
card N1), and a run on an owner WITH a page left theirs overwritten by the
smoke's config. The API has no DELETE for the page, so, like the bookings rows,
the row is restored by direct D1: snapshotted before B1/D1 configures it, then
deleted when there was none, or written back exactly when there was one.

Run: uv run bin/test_booking_smoke_page_restore.py
"""
from __future__ import annotations

import importlib.util
import re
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


bs = _load("booking_smoke_restore", "booking-smoke.py")

OWNER = "ga@example.test"
PRIOR = {"owner_subject": OWNER, "slug": "victors-page",
         "body": '{"enabled":true,"durations_minutes":[45],"event_title":"It\'s {booker_name}"}'}
SMOKE = {"owner_subject": OWNER, "slug": "smoke-book", "body": '{"enabled":false}'}


class FakeD1:
    """config_booking_page as a dict keyed by owner_subject; understands the
    three statement shapes the helpers send (SELECT/DELETE/INSERT by owner)."""

    def __init__(self, rows: list[dict]):
        self.rows = {r["owner_subject"]: dict(r) for r in rows}
        self.sql: list[str] = []

    @staticmethod
    def _owner(sql: str) -> str:
        m = re.search(r"owner_subject = '((?:[^']|'')*)'", sql)
        assert m, sql
        return m.group(1).replace("''", "'")

    def query(self, sql: str) -> list[dict]:
        self.sql.append(sql)
        assert sql.startswith("SELECT owner_subject, slug, body FROM config_booking_page"), sql
        row = self.rows.get(self._owner(sql))
        return [dict(row)] if row else []

    def execute(self, sql: str) -> None:
        """One execute is one D1 batch: all of its statements apply, or none."""
        self.sql.append(sql)
        before = {k: dict(v) for k, v in self.rows.items()}
        try:
            for stmt in [x.strip() for x in sql.split(";\n") if x.strip()]:
                self._statement(stmt)
        except Exception:
            self.rows = before
            raise

    def _statement(self, sql: str) -> None:
        if sql.startswith("DELETE FROM config_booking_page"):
            self.rows.pop(self._owner(sql), None)
            return
        m = re.fullmatch(
            r"INSERT INTO config_booking_page \(owner_subject, slug, body\) VALUES "
            r"\('((?:[^']|'')*)', (NULL|'((?:[^']|'')*)'), '((?:[^']|'')*)'\)"
            r"( ON CONFLICT\(owner_subject\) DO UPDATE SET slug = excluded\.slug, body = excluded\.body)?",
            sql)
        assert m, sql
        un = lambda s: s.replace("''", "'")  # noqa: E731
        owner = un(m.group(1))
        assert m.group(5) or owner not in self.rows, "INSERT over a live row"
        self.rows[owner] = {"owner_subject": owner,
                            "slug": None if m.group(2) == "NULL" else un(m.group(3)),
                            "body": un(m.group(4))}


def test_snapshot_reads_the_owners_row():
    d1 = FakeD1([PRIOR])
    snap = bs.snapshot_booking_page(d1, OWNER)
    assert snap is not None and snap.row == PRIOR


def test_snapshot_of_an_owner_with_no_page_is_an_empty_snapshot():
    snap = bs.snapshot_booking_page(FakeD1([]), OWNER)
    assert snap is not None and snap.row is None


def test_no_d1_takes_no_snapshot():
    assert bs.snapshot_booking_page(None, OWNER) is None


def test_restore_deletes_the_row_the_run_created():
    d1 = FakeD1([])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)  # B1's PUT, then cleanup's disable
    ok, msg = bs.restore_booking_page(d1, OWNER, snap)
    assert ok, msg
    assert OWNER not in d1.rows
    assert "deleted" in msg


def test_restore_writes_the_prior_row_back_exactly():
    d1 = FakeD1([PRIOR])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    ok, msg = bs.restore_booking_page(d1, OWNER, snap)
    assert ok, msg
    assert d1.rows[OWNER] == PRIOR
    assert "restored" in msg


def test_a_prior_row_is_restored_by_one_upsert_and_never_deleted():
    """One statement, no DELETE: a refused write leaves the row in place,
    without relying on a multi-statement query being atomic remotely."""
    d1 = FakeD1([PRIOR])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    d1.sql.clear()
    bs.restore_booking_page(d1, OWNER, snap)
    writes = [q for q in d1.sql if not q.startswith("SELECT")]
    assert len(writes) == 1, writes
    assert writes[0].startswith("INSERT INTO config_booking_page") and "ON CONFLICT(owner_subject)" in writes[0]
    assert "DELETE" not in writes[0] and ";" not in writes[0]


def test_no_prior_row_is_restored_by_one_delete():
    d1 = FakeD1([])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    d1.sql.clear()
    bs.restore_booking_page(d1, OWNER, snap)
    writes = [q for q in d1.sql if not q.startswith("SELECT")]
    assert writes == [f"DELETE FROM config_booking_page WHERE owner_subject = '{OWNER}'"], writes


def test_a_failed_insert_keeps_a_row():
    class InsertFails(FakeD1):
        def _statement(self, sql: str) -> None:
            if sql.startswith("INSERT"):
                raise RuntimeError("SQLITE_CONSTRAINT")
            super()._statement(sql)
    d1 = InsertFails([PRIOR])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    with pytest.raises(RuntimeError):
        bs.restore_booking_page(d1, OWNER, snap)
    assert d1.rows.get(OWNER) == SMOKE, "nothing was deleted: the row is still there"


def test_restore_writes_a_prior_null_slug_back_as_null():
    prior = {**PRIOR, "slug": None}
    d1 = FakeD1([prior])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    ok, _ = bs.restore_booking_page(d1, OWNER, snap)
    assert ok and d1.rows[OWNER] == prior


def test_restore_reports_a_row_that_did_not_come_back():
    class Stuck(FakeD1):
        def execute(self, sql: str) -> None:
            self.sql.append(sql)  # the write never lands
    d1 = Stuck([])
    snap = bs.snapshot_booking_page(d1, OWNER)
    d1.rows[OWNER] = dict(SMOKE)
    ok, msg = bs.restore_booking_page(d1, OWNER, snap)
    assert not ok and "config_booking_page" in msg


def test_restore_without_a_snapshot_says_the_row_is_left_disabled():
    ok, msg = bs.restore_booking_page(None, OWNER, None)
    assert ok and "left" in msg and "disabled" in msg


def test_owner_subject_is_whoamis_email():
    class R:
        status_code = 200
        def json(self):
            return {"email": OWNER, "home_tz": "UTC", "provider": "google"}

    class Sched:
        def request(self, method, path, **_kw):
            assert (method, path) == ("GET", "/v1/whoami")
            return R()

    assert bs.booking_owner_subject(Sched()) == OWNER


@pytest.mark.parametrize("mode", ["run_base_mode", "run_decline_mode"])
def test_both_modes_snapshot_before_configuring_and_restore_after_page_gone(mode):
    import inspect
    src = inspect.getsource(getattr(bs, mode))
    snap, put = src.index("snapshot_booking_page("), src.index('"PUT", "/v1/booking-page"')
    gone, restore = src.index("page_gone("), src.index("restore_booking_page(")
    assert snap < put, "the snapshot must be taken before the page is configured"
    assert gone < restore, "the 404 probe runs on the disabled page, before the restore"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
