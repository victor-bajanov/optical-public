#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Guard for bin/meeting-smoke.py's provider axis (WP4,
internal design notes): the harness gains --provider
{google,microsoft}, a whoami preflight guard shared with bin/multiuser-
smoke.py, and calendar clients built via _smoke_lib.make_calendar_client so
level code never sees a provider. Modelled on bin/test_multiuser_smoke_guard.py.

Run: uv run bin/test_meeting_smoke_guard.py
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ms = _load("meeting_smoke_guard_test", "meeting-smoke.py")
smoke_lib = ms._smoke_lib


def test_binds_the_shared_guards():
    assert smoke_lib.__file__ == str((BIN / "_smoke_lib.py").resolve())
    assert ms.assert_dev_url is smoke_lib.assert_dev_url
    assert ms.assert_dev_db is smoke_lib.assert_dev_db


def test_self_test_still_passes():
    assert ms.self_test() == 0


# --- --provider (WP4): argparse flag, whoami guard, calendar-client wiring --

def test_calendar_client_module_binding_removed():
    # The Google-only `CalendarClient = _smoke_lib.CalendarClient` module
    # binding is gone (mirrors bin/multiuser-smoke.py's WP3 change): run_live
    # now goes through _smoke_lib.make_calendar_client(sched, provider), so
    # level code's type hints use a duck-typed alias instead.
    assert not hasattr(ms, "CalendarClient")
    assert ms.CalendarClientLike == (smoke_lib.CalendarClient | smoke_lib.GraphCalendarClient)


def test_check_whoami_is_the_shared_helper():
    # WP4's suggested refactor: bin/multiuser-smoke.py's check_whoami became
    # a thin binding to _smoke_lib.check_whoami_body; bin/meeting-smoke.py
    # uses the SAME shared helper directly rather than re-implementing it.
    assert ms.check_whoami is smoke_lib.check_whoami_body


def test_check_whoami_matching_email_and_provider_is_no_error_no_warning():
    body = {"email": "c@x.example", "provider": "microsoft"}
    assert ms.check_whoami(body, "c@x.example", "microsoft", "C") == (None, None)


def test_check_whoami_provider_mismatch_names_both():
    body = {"email": "c@x.example", "provider": "google"}
    err, warning = ms.check_whoami(body, "c@x.example", "microsoft", "C")
    assert warning is None
    assert err is not None and "google" in err and "microsoft" in err


class _FakeResp:
    def __init__(self, body: dict):
        self._body = body

    def raise_for_status(self):
        return None

    def json(self):
        return self._body


class _FakeSched:
    def __init__(self, body: dict):
        self._body = body

    def request(self, method, path):
        return _FakeResp(self._body)


def _menv(labels_and_emails: dict[str, str]) -> "ms.MeetingEnv":
    identities = {
        l: smoke_lib.Identity(
            scheduler_url="https://scheduler-dev.example.com",
            bearer="x", refresh_token="x", expected_email=email,
        )
        for l, email in labels_and_emails.items()
    }
    return ms.MeetingEnv(identities=identities, d1_database_id=smoke_lib.DEV_DB_ID,
                         repo_root=BIN.parent)


def test_preflight_passes_when_all_identities_match():
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    sched = {
        "B": _FakeSched({"email": "b@x.example", "provider": "microsoft"}),
        "C": _FakeSched({"email": "c@x.example", "provider": "microsoft"}),
    }
    ms.preflight(menv, sched, "microsoft")  # must not raise


def test_preflight_raises_on_provider_mismatch():
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    sched = {
        "B": _FakeSched({"email": "b@x.example", "provider": "microsoft"}),
        "C": _FakeSched({"email": "c@x.example", "provider": "google"}),
    }
    with pytest.raises(SystemExit) as exc_info:
        ms.preflight(menv, sched, "microsoft")
    assert "identity C" in str(exc_info.value)


def test_preflight_prints_one_warning_line_per_identity_when_provider_is_absent(capsys):
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    sched = {
        "B": _FakeSched({"email": "b@x.example"}),
        "C": _FakeSched({"email": "c@x.example"}),
    }
    ms.preflight(menv, sched, "google")
    err = capsys.readouterr().err
    assert err.count("provider field") == 2
    assert "identity B" in err and "identity C" in err


def test_argparse_provider_flag_defaults_to_google(monkeypatch):
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    parser_args = _parse(["--accounts", "2"])
    assert parser_args.provider == "google"


def test_argparse_provider_honours_smoke_provider_env(monkeypatch):
    monkeypatch.setenv("SMOKE_PROVIDER", "microsoft")
    parser_args = _parse([])
    assert parser_args.provider == "microsoft"


def test_argparse_provider_flag_overrides_env(monkeypatch):
    monkeypatch.setenv("SMOKE_PROVIDER", "google")
    parser_args = _parse(["--provider", "microsoft"])
    assert parser_args.provider == "microsoft"


def test_argparse_provider_rejects_unknown_value(monkeypatch):
    monkeypatch.delenv("SMOKE_PROVIDER", raising=False)
    with pytest.raises(SystemExit):
        _parse(["--provider", "yahoo"])


def _parse(argv: list[str]):
    return ms.build_parser().parse_args(argv)


def _build_parser():
    return ms.build_parser()


def test_dry_run_prints_the_provider(monkeypatch, capsys):
    for k in ("SCHEDULER_URL", "B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL",
              "C_BEARER", "C_REFRESH", "C_EXPECTED_EMAIL", "D1_DATABASE_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SCHEDULER_URL", "https://scheduler-dev.example.com")
    for l in ("B", "C"):
        monkeypatch.setenv(f"{l}_BEARER", "x")
        monkeypatch.setenv(f"{l}_REFRESH", "x")
        monkeypatch.setenv(f"{l}_EXPECTED_EMAIL", f"{l.lower()}@x.example")
    monkeypatch.setenv("D1_DATABASE_ID", smoke_lib.DEV_DB_ID)
    monkeypatch.setenv("MS2_ATTENDEE_EMAIL", "outside@elsewhere.example")
    monkeypatch.setattr(ms, "preflight", lambda *a, **k: None)
    args = _build_parser().parse_args(["--accounts", "2", "--dry-run", "--provider", "microsoft"])
    rc = ms.run_live(args)
    assert rc == 0
    err = capsys.readouterr().err
    assert "microsoft" in err


def test_run_live_builds_calendar_clients_via_make_calendar_client(monkeypatch):
    for k in ("SCHEDULER_URL", "B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL",
              "C_BEARER", "C_REFRESH", "C_EXPECTED_EMAIL", "D1_DATABASE_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SCHEDULER_URL", "https://scheduler-dev.example.com")
    for l in ("B", "C"):
        monkeypatch.setenv(f"{l}_BEARER", "x")
        monkeypatch.setenv(f"{l}_REFRESH", "x")
        monkeypatch.setenv(f"{l}_EXPECTED_EMAIL", f"{l.lower()}@x.example")
    monkeypatch.setenv("D1_DATABASE_ID", smoke_lib.DEV_DB_ID)
    monkeypatch.setenv("MS2_ATTENDEE_EMAIL", "outside@elsewhere.example")
    monkeypatch.setattr(ms, "preflight", lambda *a, **k: None)
    calls: list[str] = []
    real = smoke_lib.make_calendar_client

    def spy(sched, provider):
        calls.append(provider)
        return real(sched, provider)

    monkeypatch.setattr(smoke_lib, "make_calendar_client", spy)
    args = _build_parser().parse_args(["--accounts", "2", "--dry-run", "--provider", "microsoft"])
    rc = ms.run_live(args)
    assert rc == 0
    assert calls == ["microsoft", "microsoft"]


# --- visibility capture/restore sequence (WP4 review fix #6) ----------------
# hermetic_setup must snapshot each owner's Graph visibility BEFORE its own
# startup_sweep runs (on the Google path it clears a crashed prior run's
# stray grants; a Microsoft run no longer touches visibility there, see
# test_startup_sweep_never_hides_a_microsoft_calendar), and hermetic_teardown must restore
# exactly that snapshot — otherwise one run permanently narrows a tenant's
# real sharing default. Exercised over a real GraphCalendarClient on an
# httpx.MockTransport, not just spies, to prove the actual HTTP round trip.

class _FakeTaskSched:
    """Just enough of SchedulerClient for startup_sweep's delete_mtgsmoke_
    tasks call (GET /v1/tasks) and GraphCalendarClient's token fetch
    (GET /v1/calendar-access-token)."""

    def request(self, method, path, **kw):
        if path == "/v1/calendar-access-token":
            body = {"access_token": "graph-tok"}
        elif path == "/v1/tasks":
            body = {"tasks": []}
        else:
            body = {}
        return httpx.Response(200, json=body, request=httpx.Request(method, f"https://sched{path}"))


def test_startup_sweep_then_restore_round_trips_graph_visibility_via_mocktransport():
    permissions_state = {"role": "limitedRead"}

    def handler(req: httpx.Request):
        if req.url.path.endswith("/v1/tasks"):
            return httpx.Response(200, json={"tasks": []})
        if req.url.path.endswith("/me/calendar/calendarPermissions") and req.method == "GET":
            return httpx.Response(200, json={"value": [
                {"id": "perm-org-default", "role": permissions_state["role"],
                 "isInsideOrganization": True, "isRemovable": False,
                 "emailAddress": {"name": "My Organization"}},
            ]})
        if req.url.path.endswith("/calendarPermissions/perm-org-default") and req.method == "PATCH":
            permissions_state["role"] = json.loads(req.content)["role"]
            return httpx.Response(200, json={})
        raise AssertionError(f"unexpected request {req.method} {req.url.path}")

    fake_sched = _FakeTaskSched()
    graph_cal = smoke_lib.GraphCalendarClient(fake_sched)
    graph_cal._client = httpx.Client(transport=httpx.MockTransport(handler))

    menv = _menv({"B": "b@x.example"})
    sched = {"B": fake_sched}
    cal = {"B": graph_cal}

    # 1. hermetic_setup's capture, BEFORE startup_sweep runs.
    baseline = {l: cal[l].snapshot_visibility() for l in menv.labels}
    assert baseline["B"] == "limitedRead"

    # 2. startup_sweep (Graph's list_freebusy_grantees always returns the
    #    "<org-default>" sentinel when role != "none", so this unconditionally
    #    clears it — the exact behaviour review fix #6 is about).
    ms.startup_sweep(menv, sched, cal)
    assert permissions_state["role"] == "none"

    # 3. hermetic_teardown's restore — must put back the EXACT original role,
    #    not a coarser "freeBusyRead" stand-in.
    for label, snapshot in baseline.items():
        cal[label].restore_visibility(snapshot)
    assert permissions_state["role"] == "limitedRead"


class _RejectingSched:
    def request(self, method, path):
        raise smoke_lib.RefreshRejected(expected_email="c@x.example", status=400, error="invalid_grant")


def test_preflight_turns_a_refresh_rejection_into_a_clean_exit_naming_the_label():
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    sched = {
        "B": _FakeSched({"email": "b@x.example", "provider": "microsoft"}),
        "C": _RejectingSched(),
    }
    with pytest.raises(SystemExit) as ei:
        ms.preflight(menv, sched, "microsoft")
    msg = str(ei.value)
    assert msg.startswith("identity C (c@x.example): refresh token rejected")
    assert "mu-smoke-login.py C --provider microsoft" in msg



# --- smoke-assertion audit T-MEET (MS1-MS4) ---------------------------------
# internal design notes. Pure predicates plus
# fake-driven flows: the verdict reason (three freeze reasons share one
# warning string), the committed move re-read off D1 and both calendars, a
# SKIP after a proven import, and cleanup that re-lists what it deleted.

from datetime import datetime, timedelta, timezone

T0 = datetime(2026, 11, 7, 1, 0, 0, tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def _plus(iso: str, minutes: int) -> str:
    return _iso(datetime.fromisoformat(iso.replace("Z", "+00:00")) + timedelta(minutes=minutes))


def _task(verdict) -> dict:
    return {"id": "t1", "source": {"kind": "meeting", "external_id": "evt-1"},
            "movable_verdict": verdict}


def test_assert_verdict_accepts_a_fresh_matching_freeze():
    v = {"at": _iso(T0 + timedelta(seconds=5)), "ok": False,
         "reason": "attendee_availability_unknown"}
    ms.assert_verdict(_task(v), False, "attendee_availability_unknown", T0,
                      label="2B", until=T0 + timedelta(minutes=1))


def test_assert_verdict_accepts_a_positive_verdict():
    v = {"at": _iso(T0 + timedelta(seconds=5)), "ok": True, "reason": None}
    ms.assert_verdict(_task(v), True, None, T0, label="2A",
                      until=T0 + timedelta(minutes=1))


@pytest.mark.parametrize("reason", ["no_constraining_attendees",
                                    "no_availability_windows",
                                    "commit_stability"])
def test_assert_verdict_rejects_a_different_freeze_reason(reason):
    # The three freezes that share the warning string must not pass for 2B.
    v = {"at": _iso(T0 + timedelta(seconds=5)), "ok": False, "reason": reason}
    with pytest.raises(AssertionError, match=reason):
        ms.assert_verdict(_task(v), False, "attendee_availability_unknown", T0, label="2B")


def test_assert_verdict_rejects_ok_mismatch():
    v = {"at": _iso(T0 + timedelta(seconds=5)), "ok": True, "reason": None}
    with pytest.raises(AssertionError):
        ms.assert_verdict(_task(v), False, "attendee_availability_unknown", T0, label="2B")


@pytest.mark.parametrize("verdict", [None, {}, {"ok": False, "reason": "x"}, "nope"])
def test_assert_verdict_rejects_missing_or_malformed(verdict):
    with pytest.raises(AssertionError):
        ms.assert_verdict(_task(verdict), False, "x", T0, label="t")


def test_assert_verdict_rejects_missing_task():
    with pytest.raises(AssertionError):
        ms.assert_verdict(None, True, None, T0, label="t")


def test_assert_verdict_rejects_a_stale_verdict_from_before_the_scenario():
    # A verdict left by an earlier resolve proves nothing about this one.
    v = {"at": _iso(T0 - timedelta(hours=1)), "ok": False,
         "reason": "attendee_availability_unknown"}
    with pytest.raises(AssertionError, match="before"):
        ms.assert_verdict(_task(v), False, "attendee_availability_unknown", T0, label="2B")


def test_assert_verdict_rejects_a_verdict_after_until():
    v = {"at": _iso(T0 + timedelta(hours=1)), "ok": True, "reason": None}
    with pytest.raises(AssertionError, match="after"):
        ms.assert_verdict(_task(v), True, None, T0, label="t",
                          until=T0 + timedelta(minutes=1))


def test_committed_move_stamp_sql_quotes_the_id():
    sql = ms.committed_move_stamp_sql("ab'c")
    assert sql == "SELECT last_committed_move_at FROM tasks WHERE id = 'ab''c'"


def test_assert_move_stamp():
    ok = [{"last_committed_move_at": _iso(T0 + timedelta(seconds=3))}]
    ms.assert_move_stamp(ok, T0, "2F")
    for rows in ([], [{"last_committed_move_at": None}],
                 [{"last_committed_move_at": _iso(T0 - timedelta(hours=2))}]):
        with pytest.raises(AssertionError):
            ms.assert_move_stamp(rows, T0, "2F")


def test_assert_rsvp_reset():
    ms.assert_rsvp_reset({"c@x.example": "needsAction"}, "C@x.example", "2F")
    with pytest.raises(AssertionError, match="accepted"):
        ms.assert_rsvp_reset({"c@x.example": "accepted"}, "c@x.example", "2F")
    with pytest.raises(AssertionError):
        ms.assert_rsvp_reset({}, "c@x.example", "2F")


def test_assert_event_at():
    ev = {"id": "e", "start": {"dateTime": "2026-11-17T00:00:00+11:00"}}
    ms.assert_event_at(ev, "2026-11-16T13:00:00Z", "M1")
    with pytest.raises(AssertionError):
        ms.assert_event_at(ev, "2026-11-16T13:30:00Z", "M1")
    with pytest.raises(AssertionError):
        ms.assert_event_at(None, "2026-11-16T13:00:00Z", "M1")


def test_find_event_in_by_id_or_summary():
    evs = [{"id": "a", "summary": "[mtg-smoke] owned meeting 2F"},
           {"id": "b", "summary": "other"}]
    assert ms.find_event_in(evs, event_id="b")["id"] == "b"
    assert ms.find_event_in(evs, summary="[mtg-smoke] owned meeting 2F")["id"] == "a"
    assert ms.find_event_in(evs, event_id="zzz") is None


def test_poll_until_retries_then_reraises():
    calls = []

    def check():
        calls.append(1)
        if len(calls) < 3:
            raise AssertionError("not yet")

    ms.poll_until(check, timeout=10, interval=0, sleep=lambda s: None)
    assert len(calls) == 3
    with pytest.raises(AssertionError, match="never"):
        ms.poll_until(lambda: (_ for _ in ()).throw(AssertionError("never")),
                      timeout=0, interval=0, sleep=lambda s: None)


# --- fakes for ctx-level flows ------------------------------------------------

class _Resp:
    def __init__(self, body, status=200):
        self._body, self.status_code = body, status

    def raise_for_status(self):
        return None

    def json(self):
        return self._body


class _TaskSched:
    """Fake SchedulerClient over a task list. A PATCH of a meeting task behaves
    like the SR-04 worker: a changed duration_minutes is 400
    invalid_meeting_patch and writes nothing, an echo is 200. `calls` records
    every (method, path, json)."""

    def __init__(self, tasks):
        self.tasks = list(tasks)
        self.deleted: list[str] = []
        self.calls: list[tuple[str, str, dict | None]] = []

    def _task(self, tid):
        return next((t for t in self.tasks if t.get("id") == tid), None)

    def request(self, method, path, **kw):
        self.calls.append((method, path, kw.get("json")))
        if method == "GET" and path == "/v1/tasks":
            return _Resp({"tasks": list(self.tasks)})
        if method == "GET" and path.startswith("/v1/tasks/"):
            t = self._task(path.rsplit("/", 1)[1])
            return _Resp(dict(t), 200) if t else _Resp({"error": "not_found"}, 404)
        if method == "PATCH" and path.startswith("/v1/tasks/"):
            t = self._task(path.rsplit("/", 1)[1])
            if t is None:
                return _Resp({"error": "not_found"}, 404)
            patch = kw.get("json") or {}
            if (t.get("source") or {}).get("kind") == "meeting" and any(
                    k in patch and patch[k] != t.get(k) for k in ("duration_minutes",)):
                return _Resp({"error": "invalid_meeting_patch", "fields": ["duration_minutes"]}, 400)
            t.update(patch)
            return _Resp(dict(t))
        if method == "DELETE" and path.startswith("/v1/tasks/"):
            tid = path.rsplit("/", 1)[1]
            self.deleted.append(tid)
            self.tasks = [t for t in self.tasks if t.get("id") != tid]
            return _Resp({})
        return _Resp({})


class _FakeD1:
    def __init__(self, rows):
        self.rows, self.sql = rows, []

    def query(self, sql):
        self.sql.append(sql)
        return self.rows

    def execute(self, sql):
        self.sql.append(sql)


class _FakeCal:
    def __init__(self, events=None, responses=None, grantees=None, snapshot=None):
        self.events = list(events or [])
        self.responses = responses or {}
        self.grantees = list(grantees or [])
        self.snapshot = snapshot

    def list_events(self, time_min, time_max):
        return list(self.events)

    def attendee_responses(self, event_id):
        return dict(self.responses)

    def delete_event(self, event_id, send_updates=None):
        self.events = [e for e in self.events if e.get("id") != event_id]

    def list_freebusy_grantees(self):
        return list(self.grantees)

    def snapshot_visibility(self):
        return self.snapshot


def _ctx(sched, cal, d1=None, labels=("B", "C")):
    menv = _menv({l: f"{l.lower()}@x.example" for l in labels})
    return ms.RunContext(menv=menv, d1=d1, accounts=2, monday=__import__("datetime").date(2026, 11, 16),
                         sched=sched, cal=cal, acl_grants=[],
                         visibility_baseline={l: None for l in labels},
                         cleanup_settle_s=0.0)


def test_resolve_and_gate_returns_the_task_and_marks_import_proven(monkeypatch):
    task = {"id": "t1", "source": {"kind": "meeting", "external_id": "evt-1"}, "duration_minutes": 30,
            "movable_verdict": {"at": _iso(T0), "ok": True, "reason": None}}
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {"plan_hash": "h"}))
    ctx = _ctx({"B": _TaskSched([task])}, {})
    assert ctx.meeting_import_proven is False
    body, tid, got = ms.resolve_and_gate(ctx, "B", "evt-1", "2A")
    assert tid == "t1" and got == task and body == {"plan_hash": "h"}
    assert ctx.meeting_import_proven is True


def test_resolve_and_gate_before_any_import_returns_none(monkeypatch):
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {}))
    ctx = _ctx({"B": _TaskSched([])}, {})
    assert ms.resolve_and_gate(ctx, "B", "evt-1", "2A") is None


def test_resolve_and_gate_after_a_proven_import_fails_instead_of_skipping(monkeypatch):
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {}))
    ctx = _ctx({"B": _TaskSched([])}, {})
    ctx.meeting_import_proven = True
    with pytest.raises(AssertionError, match="imported"):
        ms.resolve_and_gate(ctx, "B", "evt-1", "2C")


def test_skip_after_proof_makes_the_run_exit_1(monkeypatch):
    # Scenario 1 proves the import; scenario 2's import vanishes. Before the
    # fix scenario 2 was a SKIP and the run exited 0.
    task = {"id": "t1", "source": {"kind": "meeting", "external_id": "evt-1"}, "duration_minutes": 30}
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {}))
    sched = _TaskSched([task])
    ctx = _ctx({"B": sched}, {})
    started = datetime.now(tz=timezone.utc)

    def scenario(label, ext):
        def fn(c):
            try:
                if ms.resolve_and_gate(c, "B", ext, label) is None:
                    return ms._skip(label, started, "feature OFF")
                return ms._pass(label, started)
            except AssertionError as e:
                return ms._fail(label, started, str(e))
        return fn

    results = [ms.run_scenario("2A", scenario("2A", "evt-1"), ctx),
               ms.run_scenario("2B", scenario("2B", "evt-2"), ctx)]
    assert [r.skipped for r in results] == [False, False]
    assert results[1].passed is False
    assert ms.compute_exit_code(results) == 1


def test_acl_scope_error_after_proof_is_still_a_skip():
    ctx = _ctx({}, {})
    ctx.meeting_import_proven = True

    def fn(c):
        raise ms.AclScopeError("re-consent C with calendar.acls")

    r = ms.run_scenario("2C", fn, ctx)
    assert r.skipped and r.passed


def test_verify_committed_move_checks_stamp_both_copies_and_rsvp():
    slot = "2026-11-16T23:30:00Z"
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    org = _FakeCal(events=[{"id": "evt-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": slot}, "end": {"dateTime": _plus(slot, 30)}}],
                   responses={"c@x.example": "needsAction"})
    att = _FakeCal(events=[{"id": "copy-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": slot}}])
    d1 = _FakeD1([{"last_committed_move_at": _iso(T0 + timedelta(seconds=2))}])
    ctx = _ctx({}, {"B": org, "C": att}, d1=d1)
    ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0, "2F",
                             timeout=0)
    assert d1.sql == [ms.committed_move_stamp_sql("t1")]


@pytest.mark.parametrize("broken", ["stamp", "organiser", "attendee_copy", "rsvp", "length"])
def test_verify_committed_move_fails_on_each_missing_proof(broken):
    slot = "2026-11-16T23:30:00Z"
    other = "2026-11-16T23:00:00Z"
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    org_start = other if broken == "organiser" else slot
    # "length": the move stretched the meeting (SR-04: a move keeps the live length).
    org_end = _plus(org_start, 60 if broken == "length" else 30)
    org = _FakeCal(events=[{"id": "evt-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": org_start}, "end": {"dateTime": org_end}}],
                   responses={"c@x.example": "accepted" if broken == "rsvp" else "needsAction"})
    att = _FakeCal(events=[{"id": "copy-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": other if broken == "attendee_copy" else slot}}])
    d1 = _FakeD1([{"last_committed_move_at": None if broken == "stamp" else _iso(T0)}])
    ctx = _ctx({}, {"B": org, "C": att}, d1=d1)
    with pytest.raises(AssertionError):
        ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0, "2F",
                                 timeout=0)


# --- cleanup verification (MS4) ---------------------------------------------

def test_cleanup_residue_names_harness_tasks_and_prefix_events_only():
    tasks = [{"id": "f", "source": {"kind": "mcp", "external_id": "mtg-smoke-filler-2A"}},
             {"id": "m", "source": {"kind": "meeting", "external_id": "evt-1"}},
             {"id": "real", "source": {"kind": "meeting", "external_id": "evt-REAL"}}]
    events = [{"id": "e1", "summary": "[mtg-smoke] owned meeting 2A"},
              {"id": "e2", "summary": "Lunch"}]
    out = ms.cleanup_residue("B", tasks, events, {"evt-1"})
    assert len(out) == 3
    assert any("f" in r for r in out) and any("e1" in r for r in out)
    assert not any("real" in r or "Lunch" in r for r in out)
    assert ms.cleanup_residue("B", [], [{"id": "e2", "summary": "Lunch"}], set()) == []


def test_visibility_residue():
    active = {"b@x.example", "c@x.example"}
    assert ms.visibility_residue("C", ["b@x.example"], active, None, None)
    assert ms.visibility_residue("C", ["someone@else"], active, None, None) == []
    # Graph: the sentinel is fine when the org default is back at its baseline.
    assert ms.visibility_residue("C", ["<org-default>"], active, "limitedRead", "limitedRead") == []
    assert ms.visibility_residue("C", ["<org-default>"], active, "freeBusyRead", "limitedRead")


def test_final_exit_code_turns_residue_into_a_failure():
    assert ms.final_exit_code(0, []) == 0
    assert ms.final_exit_code(2, []) == 2
    assert ms.final_exit_code(0, ["B: task x"]) == 1
    assert ms.final_exit_code(2, ["B: task x"]) == 1


def test_teardown_relists_and_records_residue():
    layout_summary = "[mtg-smoke] owned meeting 2A"

    class _StickyCal(_FakeCal):
        def delete_event(self, event_id, send_updates=None):
            return None  # the delete "succeeds" but the event stays

    sched = {"B": _TaskSched([]), "C": _TaskSched([])}
    cal = {"B": _StickyCal(events=[{"id": "e1", "summary": layout_summary}]),
           "C": _FakeCal(grantees=["b@x.example"])}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda *a, **k: None
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ms.hermetic_teardown(ctx)
    assert any("e1" in r for r in ctx.residue)
    assert any("b@x.example" in r for r in ctx.residue)


def test_teardown_clean_run_records_no_residue():
    sched = {"B": _TaskSched([{"id": "m", "source": {"kind": "meeting", "external_id": "evt-1"}}]),
             "C": _TaskSched([])}
    cal = {"B": _FakeCal(events=[{"id": "e1", "summary": "[mtg-smoke] owned meeting 2A"}]),
           "C": _FakeCal()}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda *a, **k: None
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ctx.meeting_event_ids.add("evt-1")
    ms.hermetic_teardown(ctx)
    assert ctx.residue == []
    assert sched["B"].deleted == ["m"]


def test_scenario_cleanup_records_residue_it_could_not_delete():
    class _NoDeleteSched(_TaskSched):
        def request(self, method, path, **kw):
            if method == "DELETE":
                return _Resp({})
            return super().request(method, path, **kw)

    sched = {"B": _NoDeleteSched([{"id": "f", "source": {"kind": "mcp",
                                                          "external_id": "mtg-smoke-filler-2A"}}])}
    cal = {"B": _FakeCal(), "C": _FakeCal()}
    ctx = _ctx(sched, cal)
    ms._scenario_cleanup(ctx, "B", "evt-1", [], set())
    assert any("f" in r for r in ctx.residue)


def _http_error(status):
    req = httpx.Request("GET", "https://x/acl")
    return httpx.HTTPStatusError("boom", request=req, response=httpx.Response(status, request=req))


@pytest.mark.parametrize("status,residue", [(403, False), (500, True)])
def test_teardown_grant_listing_403_is_not_residue_but_other_errors_are(status, residue):
    class _NoAclCal(_FakeCal):
        def list_freebusy_grantees(self):
            raise _http_error(status)

    sched = {"B": _TaskSched([]), "C": _TaskSched([])}
    cal = {"B": _FakeCal(), "C": _NoAclCal()}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda *a, **k: None
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ms.hermetic_teardown(ctx)
    assert bool(ctx.residue) is residue, ctx.residue


# --- scenario wiring: the verdict/commit checks are actually called ---------

def _stub_scenario_io(monkeypatch, gates, events_cal=None):
    """Stub every network step around a scenario; `gates` is the sequence of
    resolve_and_gate return values."""
    seq = list(gates)
    for name in ("grant_and_wait", "revoke_and_wait", "seed_filler_task", "_scenario_cleanup",
                 "wait_for_webhook_replan", "wait_for_busy_at"):
        monkeypatch.setattr(ms, name, lambda *a, **k: None)
    monkeypatch.setattr(ms, "setup_meeting", lambda *a, **k: "evt-1")
    monkeypatch.setattr(ms, "resolve_and_gate", lambda *a, **k: seq.pop(0))
    monkeypatch.setattr(ms, "post_commit", lambda *a, **k: (200, {}))
    cal = {l: _FakeCal() for l in ("A", "B", "C")}
    for c in cal.values():
        c.create_event = lambda *a, **k: "block-1"
    return _ctx({l: _TaskSched([]) for l in cal}, cal, labels=("A", "B", "C"))


def _verdict(ok, reason):
    return {"id": "t1", "movable_verdict": {"at": _iso(datetime.now(tz=timezone.utc)),
                                            "ok": ok, "reason": reason}}


@pytest.mark.parametrize("fn", ["run_2b", "run_m2", "run_m3"])
def test_freeze_scenarios_fail_on_a_sibling_freeze_reason(monkeypatch, fn):
    body = {"warnings": ["x: attendee_availability_unknown"], "schedule": []}
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(False, "no_constraining_attendees"))])
    r = getattr(ms, fn)(ctx)
    assert not r.passed and "no_constraining_attendees" in r.notes


@pytest.mark.parametrize("fn", ["run_2b", "run_m2", "run_m3"])
def test_freeze_scenarios_pass_on_attendee_availability_unknown(monkeypatch, fn):
    body = {"warnings": ["x: attendee_availability_unknown"], "schedule": []}
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(False, "attendee_availability_unknown"))])
    r = getattr(ms, fn)(ctx)
    assert r.passed and not r.skipped, r.notes


def test_m2_fails_when_the_meeting_got_a_chunk(monkeypatch):
    body = {"warnings": ["x: attendee_availability_unknown"],
            "schedule": [{"task_id": "t1", "start": "2026-11-17T00:00:00Z"}]}
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(False, "attendee_availability_unknown"))])
    r = ms.run_m2(ctx)
    assert not r.passed and "chunk" in r.notes


def test_2f_verifies_the_commit_and_the_commit_stability_verdict(monkeypatch):
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    body1 = {"plan_hash": "h1", "warnings": [],
             "schedule": [{"task_id": "t1", "start": layout.y1_start_iso}]}
    body2 = {"warnings": [], "schedule": []}
    calls = []
    monkeypatch.setattr(ms, "verify_committed_move", lambda *a, **k: calls.append(a) or [])
    ctx = _stub_scenario_io(monkeypatch, [(body1, "t1", _verdict(True, None)),
                                          (body2, "t1", _verdict(False, "commit_stability"))])
    r = ms.run_2f(ctx)
    assert r.passed, r.notes
    assert len(calls) == 1 and calls[0][1:3] == ("B", "C") and calls[0][6] == layout.y1_start_iso


def test_2f_fails_when_the_second_verdict_is_not_commit_stability(monkeypatch):
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    body1 = {"plan_hash": "h1", "warnings": [],
             "schedule": [{"task_id": "t1", "start": layout.y1_start_iso}]}
    monkeypatch.setattr(ms, "verify_committed_move", lambda *a, **k: [])
    ctx = _stub_scenario_io(monkeypatch, [(body1, "t1", _verdict(True, None)),
                                          ({"schedule": []}, "t1",
                                           _verdict(False, "attendee_availability_unknown"))])
    r = ms.run_2f(ctx)
    assert not r.passed and "commit_stability" in r.notes


def test_m1_verifies_the_commit_landed_at_y2(monkeypatch):
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "M1")
    body = {"plan_hash": "h1", "warnings": [],
            "schedule": [{"task_id": "t1", "start": layout.y2_start_iso}]}
    calls = []
    monkeypatch.setattr(ms, "verify_committed_move", lambda *a, **k: calls.append(a) or [])
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(True, None))])
    r = ms.run_m1(ctx)
    assert r.passed, r.notes
    assert calls[0][1:3] == ("A", "B") and calls[0][6] == layout.y2_start_iso


@pytest.mark.parametrize("fn,organiser", [("run_m1", "A"), ("run_2f", "B")])
def test_commit_scenarios_wait_for_the_webhook_and_re_resolve_after_a_404(monkeypatch, fn, organiser):
    label = "M1" if fn == "run_m1" else "2F"
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), label)
    slot = layout.y2_start_iso if fn == "run_m1" else layout.y1_start_iso
    body1 = {"plan_hash": "h1", "warnings": [], "schedule": [{"task_id": "t1", "start": slot}]}
    body2 = {"plan_hash": "h2", "warnings": [], "schedule": [{"task_id": "t1", "start": slot}]}
    gates = [(body1, "t1", _verdict(True, None)), (body2, "t1", _verdict(True, None))]
    if fn == "run_2f":
        gates.append(({"warnings": [], "schedule": []}, "t1", _verdict(False, "commit_stability")))
    monkeypatch.setattr(ms, "verify_committed_move", lambda *a, **k: [])
    ctx = _stub_scenario_io(monkeypatch, gates)
    waits, commits = [], []
    monkeypatch.setattr(ms, "wait_for_webhook_replan", lambda sched, since, slot_iso, lbl: waits.append(lbl))
    answers = iter([(404, {"error": "not_found"}), (200, {})])
    monkeypatch.setattr(ms, "post_commit", lambda sched, h: commits.append(h) or next(answers))
    r = getattr(ms, fn)(ctx)
    assert r.passed, r.notes
    assert waits == [label] and commits == ["h1", "h2"]


@pytest.mark.parametrize("fn,slot", [("run_2a", "y2"), ("run_2c", "x"), ("run_2d", "y1"),
                                     ("run_2e", "y2")])
def test_placement_scenarios_require_an_ok_verdict(monkeypatch, fn, slot):
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), fn[-2:].upper())
    body = {"warnings": [], "schedule": [{"task_id": "t1",
                                          "start": getattr(layout, f"{slot}_start_iso")}]}
    monkeypatch.setattr(ms, "wait_for_busy_at", lambda *a, **k: None)
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(False, "imminent_notice"))])
    r = getattr(ms, fn)(ctx)
    assert not r.passed and "imminent_notice" in r.notes
    ctx = _stub_scenario_io(monkeypatch, [(body, "t1", _verdict(True, None))])
    r = getattr(ms, fn)(ctx)
    assert r.passed, r.notes


# --- review fixes on a5e24849 ------------------------------------------------

class _RecSched(_TaskSched):
    def __init__(self, tasks, log, label):
        super().__init__(tasks)
        self.log, self.label = log, label

    def request(self, method, path, **kw):
        if method == "DELETE" and path.startswith("/v1/tasks/"):
            self.log.append(("task_delete", self.label))
        return super().request(method, path, **kw)


class _RecCal(_FakeCal):
    def __init__(self, log, label, **kw):
        super().__init__(**kw)
        self.log, self.label = log, label

    def delete_event(self, event_id, send_updates=None):
        self.log.append(("event_delete", self.label))
        super().delete_event(event_id, send_updates)


def _assert_events_before_tasks(log):
    kinds = [k for k, _ in log]
    assert "event_delete" in kinds and "task_delete" in kinds, log
    last_event = max(i for i, k in enumerate(kinds) if k == "event_delete")
    first_task = min(i for i, k in enumerate(kinds) if k == "task_delete")
    assert last_event < first_task, log


def _rec_world(log):
    meeting = {"id": "m", "source": {"kind": "meeting", "external_id": "evt-1"}}
    sched = {"B": _RecSched([meeting], log, "B"), "C": _RecSched([], log, "C")}
    cal = {"B": _RecCal(log, "B", events=[{"id": "evt-1", "summary": "[mtg-smoke] owned meeting 2A"}]),
           "C": _RecCal(log, "C", events=[{"id": "c1", "summary": "[mtg-smoke] owned meeting 2A"}])}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda *a, **k: None
    return sched, cal


def test_scenario_cleanup_deletes_events_before_tasks():
    # A webhook replan ~10 s after a calendar change re-imports any meeting
    # whose event still exists; deleting the task first reopens that gap.
    log = []
    sched, cal = _rec_world(log)
    ctx = _ctx(sched, cal)
    ms._scenario_cleanup(ctx, "B", "evt-1", [], set())
    _assert_events_before_tasks(log)
    assert ctx.residue == []


def test_teardown_deletes_events_before_tasks():
    log = []
    sched, cal = _rec_world(log)
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ctx.meeting_event_ids.add("evt-1")
    ms.hermetic_teardown(ctx)
    _assert_events_before_tasks(log)
    assert ctx.residue == []


def test_residue_relist_polls_until_state_settles(monkeypatch):
    # The first re-list still sees a (re-imported) task; a later one doesn't.
    monkeypatch.setattr(ms._time, "sleep", lambda s: None)

    class _Settling(_TaskSched):
        def __init__(self):
            super().__init__([])
            self.gets = 0

        def request(self, method, path, **kw):
            if method == "GET" and path == "/v1/tasks":
                self.gets += 1
                if self.gets == 2:  # 1 = delete sweep, 2 = first re-list
                    return _Resp({"tasks": [{"id": "f", "source": {
                        "kind": "mcp", "external_id": "mtg-smoke-filler-2A"}}]})
            return super().request(method, path, **kw)

    sched = {"B": _Settling(), "C": _TaskSched([])}
    ctx = _ctx(sched, {"B": _FakeCal(), "C": _FakeCal()})
    ctx.cleanup_settle_s = 30.0
    ms._scenario_cleanup(ctx, "B", "evt-1", [], set())
    assert ctx.residue == []
    assert sched["B"].gets >= 3


def _verify_world(responses, att_slot, provider):
    slot = "2026-11-16T23:30:00Z"
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    org = _FakeCal(events=[{"id": "evt-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": slot}, "end": {"dateTime": _plus(slot, 30)}}],
                   responses=responses)
    att = _FakeCal(events=[{"id": "copy-1", "summary": layout.meeting_summary,
                            "start": {"dateTime": att_slot or slot}}])
    d1 = _FakeD1([{"last_committed_move_at": _iso(T0)}])
    ctx = _ctx({}, {"B": org, "C": att}, d1=d1)
    ctx.provider = provider
    return ctx, layout, slot


def test_verify_committed_move_microsoft_skips_rsvp_reset_never_passes_it():
    ctx, layout, slot = _verify_world({"c@x.example": "accepted"}, None, "microsoft")
    skips = ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0,
                                     "2F", timeout=0)
    assert skips == ["RSVP-reset check SKIP: Exchange response reset not verified; "
                     "attendee copy moved is the Microsoft proof"]


def test_verify_committed_move_microsoft_still_requires_the_attendee_copy_moved():
    ctx, layout, slot = _verify_world({}, "2026-11-16T23:00:00Z", "microsoft")
    with pytest.raises(AssertionError, match="copy"):
        ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0,
                                 "2F", timeout=0)


def test_verify_committed_move_google_checks_rsvp_and_reports_no_skip():
    ctx, layout, slot = _verify_world({"c@x.example": "needsAction"}, None, "google")
    assert ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0,
                                    "2F", timeout=0) == []
    ctx, layout, slot = _verify_world({"c@x.example": "accepted"}, None, "google")
    with pytest.raises(AssertionError, match="needsAction"):
        ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0,
                                 "2F", timeout=0)


def test_verify_committed_move_polls_the_d1_stamp(monkeypatch):
    # wrangler's D1 CLI has shown read-after-write lag (M7 flake note).
    monkeypatch.setattr(ms._time, "sleep", lambda s: None)
    ctx, layout, slot = _verify_world({"c@x.example": "needsAction"}, None, "google")

    class _LaggyD1(_FakeD1):
        def query(self, sql):
            self.sql.append(sql)
            return [] if len(self.sql) == 1 else [{"last_committed_move_at": _iso(T0)}]

    ctx.d1 = _LaggyD1([])
    assert ms.verify_committed_move(ctx, "B", "C", "t1", "evt-1", layout, slot, T0,
                                    "2F", timeout=30) == []
    assert len(ctx.d1.sql) == 2


def test_2f_reports_the_rsvp_skip_in_its_notes(monkeypatch):
    layout = ms.gen_layout(__import__("datetime").date(2026, 11, 16), "2F")
    body1 = {"plan_hash": "h1", "warnings": [],
             "schedule": [{"task_id": "t1", "start": layout.y1_start_iso}]}
    note = "RSVP-reset check SKIP: Exchange response reset not verified; attendee copy moved is the Microsoft proof"
    monkeypatch.setattr(ms, "verify_committed_move", lambda *a, **k: [note])
    ctx = _stub_scenario_io(monkeypatch, [(body1, "t1", _verdict(True, None)),
                                          ({"schedule": []}, "t1", _verdict(False, "commit_stability"))])
    r = ms.run_2f(ctx)
    assert r.passed and note in r.notes


# --- provider-aware sharing propagation budget (2026-11-16 Exchange lag) -----

class _VisCal:
    def __init__(self):
        self.set_calls: list = []

    def set_visibility(self, grantee, role, owner_label):
        self.set_calls.append((grantee, role, owner_label))

    def query_freebusy(self, emails, time_min, time_max):
        # Hidden, so grant_and_wait always grants and waits (an already
        # visible owner skips both).
        return {emails[0]: {"errors": ["5037"]}}

    def get_visibility_role(self):
        return "none"  # hidden on Graph too, so a Microsoft grant writes


@pytest.mark.parametrize("provider,budget", [("google", 120.0), ("microsoft", 600.0)])
@pytest.mark.parametrize("want_visible", [True, False])
def test_wait_for_visibility_uses_the_provider_budget(provider, budget, want_visible, monkeypatch):
    seen: list[dict] = []

    def fake(check, **kw):
        seen.append(kw)
        return True

    monkeypatch.setattr(smoke_lib, "poll_sharing", fake)
    ms.wait_for_visibility(_VisCal(), "c@x.example", want_visible=want_visible,
                           time_min="2026-11-17T00:00:00Z", time_max="2026-11-18T00:00:00Z",
                           provider=provider)
    assert seen[0]["timeout"] == budget
    assert seen[0]["interval"] == smoke_lib.sharing_poll_interval(provider)


def test_wait_for_visibility_microsoft_timeout_names_600s_and_exchange(monkeypatch):
    monkeypatch.setattr(smoke_lib, "poll_sharing", lambda check, **kw: False)
    with pytest.raises(AssertionError) as e:
        ms.wait_for_visibility(_VisCal(), "c@x.example", want_visible=False,
                               time_min="2026-11-17T00:00:00Z", time_max="2026-11-18T00:00:00Z",
                               provider="microsoft")
    msg = str(e.value)
    assert "within 600s" in msg and "Exchange" in msg and "calendar.acls" not in msg
    assert "free/busy or more" not in msg  # a revoke expects My Organization = none


@pytest.mark.parametrize("fn", ["grant_and_wait", "revoke_and_wait"])
@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_grant_and_revoke_wait_with_the_runs_provider(fn, provider, monkeypatch):
    seen: list = []
    monkeypatch.setattr(ms, "wait_for_visibility", lambda *a, **kw: seen.append(kw.get("provider")))
    ctx = _ctx({}, {"B": _VisCal(), "C": _VisCal()})
    ctx.provider = provider
    layout = ms.gen_layout(ctx.monday, "2C")
    getattr(ms, fn)(ctx, "C", "B", layout)
    assert seen == [provider]

if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))


# --- webhook replan race (M1/2F commit 404 on Microsoft, 2026-11-09) --------
# Creating the meeting fires the organiser's webhook; its debounced replan
# resolves the same week and supersedes (deletes) the harness's pending plan,
# so a commit right after the harness's own resolve can 404.

def test_webhook_plan_since_finds_a_newer_plan_covering_the_slot():
    plans = [
        {"plan_hash": "old", "created_at": "2026-11-09T12:38:00.000Z",
         "window": {"start": "2027-01-03T13:00:00.000Z", "end": "2027-01-10T13:00:00.000Z"}},
        {"plan_hash": "other-week", "created_at": "2026-11-09T12:38:40.000Z",
         "window": {"start": "2027-01-10T13:00:00.000Z", "end": "2027-01-17T13:00:00.000Z"}},
    ]
    slot = "2027-01-05T00:00:00Z"
    since = "2026-11-09T12:38:20Z"
    assert ms.webhook_plan_since(plans, since, slot) is None
    plans.append({"plan_hash": "hook", "created_at": "2026-11-09T12:38:42.905Z",
                  "window": {"start": "2027-01-03T13:00:00.000Z", "end": "2027-01-10T13:00:00.000Z"}})
    assert ms.webhook_plan_since(plans, since, slot) == "hook"


def test_commit_surviving_supersede_re_resolves_after_a_404():
    resolves, commits = [], []

    def resolve_check():
        resolves.append(1)
        return {"plan_hash": f"p{len(resolves)}"}

    answers = iter([(404, {"error": "not_found"}), (200, {"committed": 1})])

    def commit(h):
        commits.append(h)
        return next(answers)

    body, cbody = ms.commit_surviving_supersede(resolve_check, commit, "M1")
    assert commits == ["p1", "p2"] and body == {"plan_hash": "p2"} and cbody == {"committed": 1}


def test_commit_surviving_supersede_rechecks_each_new_plan():
    # A re-resolve whose answer changed fails on the scenario's own checks.
    n = iter([{"plan_hash": "p1"}, None])

    def resolve_check():
        body = next(n)
        if body is None:
            raise AssertionError("M1: meeting not at Y2")
        return body

    with pytest.raises(AssertionError, match="not at Y2"):
        ms.commit_surviving_supersede(resolve_check, lambda h: (404, {}), "M1")


def test_commit_surviving_supersede_gives_up_and_other_errors_fail_at_once():
    with pytest.raises(AssertionError, match=r"M1: commit returned 404 3 times"):
        ms.commit_surviving_supersede(lambda: {"plan_hash": "p"}, lambda h: (404, {}), "M1")
    calls = []
    with pytest.raises(AssertionError, match=r"M1: commit returned 409"):
        ms.commit_surviving_supersede(lambda: {"plan_hash": "p"},
                                      lambda h: calls.append(h) or (409, {"error": "x"}), "M1")
    assert calls == ["p"]
    with pytest.raises(AssertionError, match="no plan_hash"):
        ms.commit_surviving_supersede(lambda: {}, lambda h: (200, {}), "M1")


# --- SR-04 pin: a meeting's length is the calendar's ---------------------------

def _meeting(duration=30):
    return {"id": "t1", "source": {"kind": "meeting", "external_id": "evt-1"},
            "duration_minutes": duration}


class _ScriptedSched:
    """Answers each request with the next scripted (status, body); records calls."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls: list[tuple[str, str, dict | None]] = []

    def request(self, method, path, **kw):
        self.calls.append((method, path, kw.get("json")))
        status, body = self.answers.pop(0)
        return _Resp(body, status)


REFUSED = (400, {"error": "invalid_meeting_patch", "fields": ["duration_minutes"]})


def test_meeting_length_locked_passes_on_the_exact_refusal():
    sched = _ScriptedSched(REFUSED, (200, _meeting(30)), (200, _meeting(30)))
    ms.assert_meeting_length_locked(sched, _meeting(30), "2A")
    assert sched.calls == [
        ("PATCH", "/v1/tasks/t1", {"duration_minutes": 45}),
        ("GET", "/v1/tasks/t1", None),
        ("PATCH", "/v1/tasks/t1", {"duration_minutes": 30}),
    ]


@pytest.mark.parametrize("answers, match", [
    ([(200, _meeting(45))], "accepted"),
    ([(400, {"error": "validation_failed", "issues": []})], "invalid_meeting_patch"),
    ([(400, {"error": "invalid_meeting_patch", "fields": ["title"]})], "duration_minutes"),
    ([REFUSED, (200, _meeting(45))], "45"),
    ([REFUSED, (200, _meeting(30)), (400, {"error": "invalid_meeting_patch"})], "echo"),
])
def test_meeting_length_locked_fails_unless_the_worker_refuses(answers, match):
    with pytest.raises(AssertionError, match=match):
        ms.assert_meeting_length_locked(_ScriptedSched(*answers), _meeting(30), "2A")


def test_meeting_length_locked_needs_a_stored_length():
    with pytest.raises(AssertionError, match="duration_minutes"):
        ms.assert_meeting_length_locked(_ScriptedSched(), {"id": "t1"}, "2A")


def test_resolve_and_gate_pins_the_lock_exactly_once(monkeypatch):
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {"plan_hash": "h"}))
    sched = _TaskSched([_meeting(30)])
    ctx = _ctx({"B": sched}, {})
    assert ms.resolve_and_gate(ctx, "B", "evt-1", "2A") is not None
    patches = [c for c in sched.calls if c[0] == "PATCH"]
    assert patches == [("PATCH", "/v1/tasks/t1", {"duration_minutes": 45}),
                       ("PATCH", "/v1/tasks/t1", {"duration_minutes": 30})]
    assert sched.tasks[0]["duration_minutes"] == 30


def test_resolve_and_gate_fails_when_the_worker_accepts_a_length_change(monkeypatch):
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {}))

    class _PreFix(_TaskSched):
        def request(self, method, path, **kw):
            if method == "PATCH":
                self.calls.append((method, path, kw.get("json")))
                self.tasks[0].update(kw.get("json") or {})
                return _Resp(dict(self.tasks[0]))
            return super().request(method, path, **kw)

    ctx = _ctx({"B": _PreFix([_meeting(30)])}, {})
    with pytest.raises(AssertionError, match="2C"):
        ms.resolve_and_gate(ctx, "B", "evt-1", "2C")


def test_resolve_and_gate_pins_nothing_when_the_meeting_is_not_imported(monkeypatch):
    monkeypatch.setattr(ms, "post_resolve", lambda s, m: (200, {}))
    sched = _TaskSched([])
    assert ms.resolve_and_gate(_ctx({"B": sched}, {}), "B", "evt-1", "2A") is None
    assert [c for c in sched.calls if c[0] != "GET"] == []


def test_assert_event_length():
    ev = {"id": "e", "start": {"dateTime": "2026-11-17T00:00:00+11:00"},
          "end": {"dateTime": "2026-11-16T13:30:00Z"}}
    ms.assert_event_length(ev, 30, "2F")
    with pytest.raises(AssertionError, match="60"):
        ms.assert_event_length({**ev, "end": {"dateTime": "2026-11-16T14:00:00Z"}}, 30, "2F")
    with pytest.raises(AssertionError):
        ms.assert_event_length({"id": "e", "start": {"dateTime": "2026-11-16T13:00:00Z"}}, 30, "2F")
    with pytest.raises(AssertionError):
        ms.assert_event_length(None, 30, "2F")


# --- INF-02: run_live's D1 is the one that owns D1_DATABASE_ID ------------------

def test_run_live_takes_its_d1_from_d1_for_db_id(monkeypatch):
    # A bare DevD1(repo_root=…) would follow a stale SMOKE_WRANGLER_ENV (say
    # "ms") while the URL and D1_DATABASE_ID are dev's, writing to another
    # env's D1. d1_for_db_id resolves (and, with INF-02, polices) the env.
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    monkeypatch.setattr(ms.MeetingEnv, "from_environ", classmethod(lambda cls, accounts: menv))

    class _Closable:
        def __init__(self, *a, **k):
            pass

        def close(self):
            pass

    monkeypatch.setattr(ms, "SchedulerClient", _Closable)
    monkeypatch.setattr(smoke_lib, "make_calendar_client", lambda s, p: _Closable())
    monkeypatch.setattr(ms, "preflight", lambda *a, **k: None)
    seen = []
    monkeypatch.setattr(smoke_lib, "d1_for_db_id", lambda db_id, root: seen.append((db_id, root)) or object())

    def _no_bare_devd1(*a, **k):
        raise AssertionError("run_live built a DevD1 directly")

    monkeypatch.setattr(ms, "DevD1", _no_bare_devd1)
    args = ms.build_parser().parse_args(["--dry-run"])
    assert ms.run_live(args) == 0
    assert seen == [(menv.d1_database_id, menv.repo_root)]


# --- visibility flips: 2B first, grant only when needed, no per-scenario revoke

def test_default_two_account_order_runs_2b_first():
    # 2B is the only scenario that needs C hidden; every other one needs C
    # visible. Running it first means a run hides C at most once (Exchange
    # applies a hide slowly, observed > 600 s on 2026-11-17).
    assert ms.default_levels(2) == ["2B", "2A", "2C", "2D", "2E", "2F"]


def test_order_levels_puts_2b_first_and_keeps_the_rest_in_canonical_order():
    assert ms.order_levels(["2A", "2C", "2B"], 2) == ["2B", "2A", "2C"]
    assert ms.order_levels(["2F", "2A"], 2) == ["2A", "2F"]
    # An unknown label keeps its place at the end (run_live reports it).
    assert ms.order_levels(["2Z", "2B"], 2) == ["2B", "2Z"]
    assert ms.order_levels(["M3", "M1"], 3) == ["M1", "M3"]


class _ToggleCal:
    """Calendar fake for grant_and_wait: records set_visibility, answers
    query_freebusy as visible or not."""

    def __init__(self, visible):
        self.visible = visible
        self.set_calls = []

    def set_visibility(self, grantee, role, owner_label):
        self.set_calls.append((grantee, role))

    def query_freebusy(self, emails, time_min, time_max):
        return {e: ({"busy": []} if self.visible else {"errors": ["5037"]}) for e in emails}


def _layout():
    return ms.gen_layout(__import__("datetime").date(2026, 11, 23), "2A", "Australia/Sydney")


def test_grant_and_wait_skips_the_patch_when_already_visible(monkeypatch):
    waited = []
    monkeypatch.setattr(ms, "wait_for_visibility", lambda *a, **k: waited.append(k))
    owner, viewer = _ToggleCal(True), _ToggleCal(True)
    ctx = _ctx({}, {"C": owner, "B": viewer})
    ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert owner.set_calls == [] and ctx.acl_grants == [] and waited == []


def test_grant_and_wait_grants_records_and_waits_when_hidden(monkeypatch):
    waited = []
    monkeypatch.setattr(ms, "wait_for_visibility", lambda *a, **k: waited.append(k))
    owner, viewer = _ToggleCal(False), _ToggleCal(False)
    ctx = _ctx({}, {"C": owner, "B": viewer})
    ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert owner.set_calls == [("b@x.example", "freeBusyReader")]
    assert ctx.acl_grants == [("C", "b@x.example")]
    assert len(waited) == 1 and waited[0]["want_visible"] is True


class _ScenarioCal:
    def create_event(self, *a, **k):
        return "blk-1"


def _stub_scenario(monkeypatch, calls):
    monkeypatch.setattr(ms, "grant_and_wait", lambda *a, **k: calls.append("grant"))
    monkeypatch.setattr(ms, "revoke_and_wait", lambda *a, **k: calls.append("revoke"))
    monkeypatch.setattr(ms, "setup_meeting", lambda *a, **k: "evt-1")
    monkeypatch.setattr(ms, "seed_filler_task", lambda *a, **k: "t-1")
    monkeypatch.setattr(ms, "wait_for_webhook_replan", lambda *a, **k: None)
    monkeypatch.setattr(ms, "wait_for_busy_at", lambda *a, **k: calls.append(("busy", a, k)))
    monkeypatch.setattr(ms, "resolve_and_gate", lambda *a, **k: calls.append("resolve") or None)
    monkeypatch.setattr(ms, "_scenario_cleanup", lambda *a, **k: None)


@pytest.mark.parametrize("label", ["2A", "2C", "2D", "2E", "2F"])
def test_visible_scenarios_leave_c_visible_for_the_next_one(monkeypatch, label):
    # The next scenario (all but 2B need C visible) would only grant it back,
    # and on Microsoft each hide waited the full 600 s without converging.
    # Teardown restores the baseline once at the end of the run.
    calls = []
    _stub_scenario(monkeypatch, calls)
    ctx = _ctx({"B": object(), "C": object()}, {"B": _ScenarioCal(), "C": _ScenarioCal()})
    ms.SCENARIOS[2][label](ctx)
    assert "revoke" not in calls


def test_2a_waits_for_cs_block_to_show_in_bs_freebusy_before_resolving(monkeypatch):
    # Exchange publishes a new event to free/busy with a delay; 2A resolved
    # straight after creating C's Y1 block and the meeting landed on Y1
    # (2026-11-17, Microsoft).
    calls = []
    _stub_scenario(monkeypatch, calls)
    ctx = _ctx({"B": object(), "C": object()}, {"B": _ScenarioCal(), "C": _ScenarioCal()})
    ctx.provider = "microsoft"
    ms.run_2a(ctx)
    busy = [c for c in calls if isinstance(c, tuple) and c[0] == "busy"]
    assert busy, "2A never waited for C's block"
    assert calls.index(busy[0]) < calls.index("resolve")
    _, args, kwargs = busy[0]
    lay = ms.gen_layout(ctx.monday, "2A", ms.organiser_home_tz("B", __import__("os").environ))
    assert args[1] == "c@x.example" and args[2] == lay.y1_start_iso and args[3] == lay.y1_end_iso
    assert kwargs.get("timeout") == smoke_lib.sharing_propagation_timeout("microsoft")


# --- Microsoft: no sharing toggles (Exchange applies them in minutes to hours)

def _graph_perm_cal(state):
    def handler(req: httpx.Request):
        if req.url.path.endswith("/v1/tasks"):
            return httpx.Response(200, json={"tasks": []})
        if req.url.path.endswith("/me/calendar/calendarPermissions") and req.method == "GET":
            return httpx.Response(200, json={"value": [
                {"id": "perm-org-default", "role": state["role"],
                 "isInsideOrganization": True, "isRemovable": False,
                 "emailAddress": {"name": "My Organization"}},
            ]})
        if req.url.path.endswith("/calendarPermissions/perm-org-default") and req.method == "PATCH":
            state["patches"].append(json.loads(req.content)["role"])
            state["role"] = state["patches"][-1]
            return httpx.Response(200, json={})
        raise AssertionError(f"unexpected request {req.method} {req.url.path}")

    sched = _FakeTaskSched()
    cal = smoke_lib.GraphCalendarClient(sched)
    cal._client = httpx.Client(transport=httpx.MockTransport(handler))
    return sched, cal


def test_startup_sweep_never_hides_a_microsoft_calendar():
    # The sweep used to set every Graph org-default to none: a hide Exchange
    # then applied after 10+ minutes, and a run that died before teardown
    # left the calendar hidden for the next run's baseline.
    state = {"role": "freeBusyRead", "patches": []}
    sched, cal = _graph_perm_cal(state)
    menv = _menv({"B": "b@x.example"})
    ms.startup_sweep(menv, {"B": sched}, {"B": cal}, provider="microsoft")
    assert state["patches"] == [] and state["role"] == "freeBusyRead"


def test_teardown_restore_skips_the_patch_when_visibility_is_unchanged():
    restored = []
    sched = {"B": _TaskSched([]), "C": _TaskSched([])}
    cal = {"B": _FakeCal(snapshot="freeBusyRead"), "C": _FakeCal(snapshot="freeBusyRead")}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda snap, _r=restored: _r.append(snap)
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ctx.visibility_baseline = {"B": "freeBusyRead", "C": "freeBusyRead"}
    ms.hermetic_teardown(ctx)
    assert restored == []


def test_teardown_restore_patches_when_visibility_changed():
    restored = []
    sched = {"B": _TaskSched([]), "C": _TaskSched([])}
    cal = {"B": _FakeCal(snapshot="freeBusyRead"), "C": _FakeCal(snapshot="none")}
    for c in cal.values():
        c.set_visibility = lambda *a, **k: None
        c.restore_visibility = lambda snap, _r=restored: _r.append(snap)
    ctx = _ctx(sched, cal, d1=_FakeD1([]))
    ctx.visibility_baseline = {"B": "freeBusyRead", "C": "freeBusyRead"}
    ms.hermetic_teardown(ctx)
    assert restored == ["freeBusyRead"]


def test_2b_on_microsoft_uses_the_outside_attendee_and_never_hides_c(monkeypatch):
    # An address outside the tenant is unreadable to getSchedule by default
    # (ms-smoke step 6 proves it live), which is exactly 2B's "invisible
    # attendee" without touching C's sharing.
    calls = []
    _stub_scenario(monkeypatch, calls)
    seen = {}
    monkeypatch.setattr(ms, "setup_meeting",
                        lambda ctx, org, labels, layout, accept=True, outside_emails=(): seen.update(
                            labels=list(labels), accept=accept, outside=list(outside_emails)) or "evt-1")

    class _NoBlockCal:
        def create_event(self, *a, **k):
            raise AssertionError("2B on Microsoft must not block C's calendar")

    ctx = _ctx({"B": object(), "C": object()}, {"B": _ScenarioCal(), "C": _NoBlockCal()})
    ctx.provider = "microsoft"
    ctx.outside_attendee = "outside@elsewhere.example"
    ms.run_2b(ctx)
    assert "revoke" not in calls
    assert seen == {"labels": [], "accept": False, "outside": ["outside@elsewhere.example"]}


def test_2b_on_google_still_hides_c(monkeypatch):
    calls = []
    _stub_scenario(monkeypatch, calls)
    ctx = _ctx({"B": object(), "C": object()}, {"B": _ScenarioCal(), "C": _ScenarioCal()})
    ms.run_2b(ctx)
    assert "revoke" in calls


def test_setup_meeting_invites_outside_emails_without_accepting(monkeypatch):
    created = {}

    class _OrgCal:
        def create_event(self, summary, start, end, attendee_emails=(), send_updates=None):
            created["attendees"] = list(attendee_emails)
            return "evt-9"

    monkeypatch.setattr(ms, "accept_invite", lambda *a, **k: (_ for _ in ()).throw(AssertionError("accepted")))
    ctx = _ctx({}, {"B": _OrgCal()})
    eid = ms.setup_meeting(ctx, "B", [], _layout(), accept=False, outside_emails=["o@else.example"])
    assert eid == "evt-9" and created["attendees"] == ["o@else.example"]
    assert "evt-9" in ctx.meeting_event_ids


def _run_live_ctx(monkeypatch, env):
    menv = _menv({"B": "b@x.example", "C": "c@x.example"})
    monkeypatch.setattr(ms.MeetingEnv, "from_environ", classmethod(lambda cls, accounts: menv))

    class _Closable:
        def __init__(self, *a, **k):
            pass

        def close(self):
            pass

    monkeypatch.setattr(ms, "SchedulerClient", _Closable)
    monkeypatch.setattr(smoke_lib, "make_calendar_client", lambda s, p: _Closable())
    monkeypatch.setattr(ms, "preflight", lambda *a, **k: None)
    monkeypatch.setattr(smoke_lib, "d1_for_db_id", lambda *a: object())
    for k in ("MS2_ATTENDEE_EMAIL",):
        monkeypatch.delenv(k, raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)


def test_run_live_microsoft_2b_needs_the_outside_attendee(monkeypatch):
    _run_live_ctx(monkeypatch, {})
    args = ms.build_parser().parse_args(["--dry-run", "--provider", "microsoft"])
    with pytest.raises(SystemExit) as e:
        ms.run_live(args)
    assert "MS2_ATTENDEE_EMAIL" in str(e.value)


def test_run_live_microsoft_without_2b_needs_no_outside_attendee(monkeypatch):
    _run_live_ctx(monkeypatch, {})
    args = ms.build_parser().parse_args(["--dry-run", "--provider", "microsoft", "--levels", "2C"])
    assert ms.run_live(args) == 0


def test_run_live_google_needs_no_outside_attendee(monkeypatch):
    _run_live_ctx(monkeypatch, {})
    args = ms.build_parser().parse_args(["--dry-run", "--provider", "google"])
    assert ms.run_live(args) == 0


# --- Microsoft: one readability wait per run, no redundant permission writes

class _GraphVisCal:
    def __init__(self, visible, role="freeBusyRead"):
        self.visible, self.role = visible, role
        self.set_calls, self.queries = [], 0

    def set_visibility(self, grantee, role, owner_label):
        self.set_calls.append(role)

    def get_visibility_role(self):
        return self.role

    def query_freebusy(self, emails, time_min, time_max):
        self.queries += 1
        return {e: ({"busy": []} if self.visible else {"errors": ["5037"]}) for e in emails}


def _ms_ctx(owner, viewer):
    ctx = _ctx({}, {"C": owner, "B": viewer})
    ctx.provider = "microsoft"
    return ctx


def test_ms_grant_does_not_rewrite_a_permission_that_already_shares(monkeypatch):
    # Re-writing "My Organization" while Exchange is still applying it just
    # restarts the wait; only a role of none needs a write.
    waited = []
    monkeypatch.setattr(ms, "wait_for_visibility", lambda *a, **k: waited.append(k))
    owner, viewer = _GraphVisCal(False, "freeBusyRead"), _GraphVisCal(False)
    ctx = _ms_ctx(owner, viewer)
    ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert owner.set_calls == [] and len(waited) == 1


def test_ms_grant_writes_when_the_permission_is_none(monkeypatch):
    monkeypatch.setattr(ms, "wait_for_visibility", lambda *a, **k: None)
    owner, viewer = _GraphVisCal(False, "none"), _GraphVisCal(False)
    ctx = _ms_ctx(owner, viewer)
    ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert owner.set_calls == ["freeBusyReader"]


def test_ms_grant_waits_once_per_run_then_fails_fast(monkeypatch):
    # Five scenarios each waiting 600 s cost ~50 min (2026-11-17); after one
    # failed wait the rest fail at once with the same cause.
    waits = []

    def never(*a, **k):
        waits.append(1)
        raise AssertionError("topology did not propagate: c expected visible within 600s")

    monkeypatch.setattr(ms, "wait_for_visibility", never)
    owner, viewer = _GraphVisCal(False), _GraphVisCal(False)
    ctx = _ms_ctx(owner, viewer)
    with pytest.raises(AssertionError):
        ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    q = viewer.queries
    with pytest.raises(AssertionError) as e:
        ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert len(waits) == 1 and viewer.queries == q
    assert "earlier in this run" in str(e.value) and "within 600s" in str(e.value)


def test_google_grant_still_waits_every_time(monkeypatch):
    waits = []

    def never(*a, **k):
        waits.append(1)
        raise AssertionError("nope")

    monkeypatch.setattr(ms, "wait_for_visibility", never)
    owner, viewer = _ToggleCal(False), _ToggleCal(False)
    ctx = _ctx({}, {"C": owner, "B": viewer})
    for _ in range(2):
        with pytest.raises(AssertionError):
            ms.grant_and_wait(ctx, owner_label="C", grantee_label="B", layout=_layout())
    assert len(waits) == 2


# --- Microsoft 3-account: M2/M3 use the outside attendee, nothing is hidden

def _ms3_ctx(monkeypatch, calls, seen):
    _stub_scenario(monkeypatch, calls)
    monkeypatch.setattr(ms, "setup_meeting",
                        lambda ctx, org, labels, layout, accept=True, outside_emails=(): seen.setdefault(
                            "meetings", []).append((org, list(labels), accept, list(outside_emails))) or "evt-1")
    monkeypatch.setattr(ms, "commit_surviving_supersede", lambda check, commit, label: check())
    cals = {l: _ScenarioCal() for l in ("A", "B", "C")}
    ctx = _ctx({l: object() for l in cals}, cals, labels=("A", "B", "C"))
    ctx.provider = "microsoft"
    ctx.outside_attendee = "outside@elsewhere.example"
    return ctx


def test_m2_on_microsoft_invites_the_outside_attendee_and_never_hides(monkeypatch):
    calls, seen = [], {}
    ctx = _ms3_ctx(monkeypatch, calls, seen)
    ms.run_m2(ctx)
    assert "revoke" not in calls
    assert seen["meetings"] == [("C", [], False, ["outside@elsewhere.example"])]


def test_m3_on_microsoft_invites_b_and_the_outside_attendee_and_never_hides(monkeypatch):
    calls, seen = [], {}
    ctx = _ms3_ctx(monkeypatch, calls, seen)
    ms.run_m3(ctx)
    assert "revoke" not in calls
    # B accepts as before; the outside attendee stays needsAction.
    assert seen["meetings"] == [("C", ["B"], True, ["outside@elsewhere.example"])]


def test_m1_on_microsoft_never_hides_and_waits_for_bs_block(monkeypatch):
    calls, seen = [], {}
    ctx = _ms3_ctx(monkeypatch, calls, seen)
    ms.run_m1(ctx)
    assert "revoke" not in calls
    busy = [c for c in calls if isinstance(c, tuple) and c[0] == "busy"]
    assert busy and calls.index(busy[0]) < calls.index("resolve")
    _, args, kwargs = busy[0]
    assert args[1] == "b@x.example"
    assert kwargs.get("timeout") == smoke_lib.sharing_propagation_timeout("microsoft")


@pytest.mark.parametrize("fn", ["run_m1", "run_m2", "run_m3"])
def test_m_scenarios_on_google_still_set_their_topology(monkeypatch, fn):
    calls = []
    _stub_scenario(monkeypatch, calls)
    monkeypatch.setattr(ms, "commit_surviving_supersede", lambda check, commit, label: check())
    cals = {l: _ScenarioCal() for l in ("A", "B", "C")}
    ctx = _ctx({l: object() for l in cals}, cals, labels=("A", "B", "C"))
    getattr(ms, fn)(ctx)
    assert ("revoke" in calls) or ("grant" in calls)
    if fn in ("run_m2", "run_m3"):
        assert "revoke" in calls


def test_run_live_microsoft_three_account_needs_the_outside_attendee(monkeypatch):
    _run_live_ctx(monkeypatch, {})
    menv = _menv({"A": "a@x.example", "B": "b@x.example", "C": "c@x.example"})
    monkeypatch.setattr(ms.MeetingEnv, "from_environ", classmethod(lambda cls, accounts: menv))
    args = ms.build_parser().parse_args(["--dry-run", "--provider", "microsoft", "--accounts", "3"])
    with pytest.raises(SystemExit) as e:
        ms.run_live(args)
    assert "MS2_ATTENDEE_EMAIL" in str(e.value)


def test_run_live_microsoft_m1_alone_needs_no_outside_attendee(monkeypatch):
    _run_live_ctx(monkeypatch, {})
    menv = _menv({"A": "a@x.example", "B": "b@x.example", "C": "c@x.example"})
    monkeypatch.setattr(ms.MeetingEnv, "from_environ", classmethod(lambda cls, accounts: menv))
    args = ms.build_parser().parse_args(
        ["--dry-run", "--provider", "microsoft", "--accounts", "3", "--levels", "M1"])
    assert ms.run_live(args) == 0
