# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Offline tests for bin/ms-smoke.py's step predicates (smoke-assertion audit
MS-1 .. MS-9, internal design notes). Every check a
live step makes is a pure function here, exercised against fakes; no network,
no D1, no Graph."""
from __future__ import annotations

import importlib.util
import pathlib
import sys
from datetime import datetime, timezone
from urllib.parse import urlencode

import pytest

BIN = pathlib.Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ms = _load("ms_smoke_under_test", "ms-smoke.py")

CHUNK_PROP = ms.graph_prop_id("scheduler_chunk_id")


def graph_ev(eid: str, chunk: str | None, start: str, end: str, categories=None) -> dict:
    ev: dict = {
        "id": eid,
        "start": {"dateTime": start, "timeZone": "UTC"},
        "end": {"dateTime": end, "timeZone": "UTC"},
    }
    if chunk is not None:
        ev["singleValueExtendedProperties"] = [{"id": CHUNK_PROP, "value": chunk}]
    if categories is not None:
        ev["categories"] = categories
    return ev


# =============================================================================
# MS-1: step 6 observes the frozen verdict and an unmoved event
# =============================================================================


def test_frozen_verdict_accepts_attendee_availability_unknown():
    task = {"id": "t1", "movable_verdict": {"at": "2026-11-07T00:00:00Z", "ok": False,
                                            "reason": "attendee_availability_unknown"}}
    assert ms.check_frozen_verdict(task) is None


@pytest.mark.parametrize("verdict", [
    None,
    {"at": "x", "ok": True, "reason": None},
    {"at": "x", "ok": False, "reason": "imminent_notice"},
    {"at": "x", "ok": False, "reason": "no_constraining_attendees"},
])
def test_frozen_verdict_rejects_other_verdicts(verdict):
    task = {"id": "t1"}
    if verdict is not None:
        task["movable_verdict"] = verdict
    assert ms.check_frozen_verdict(task) is not None


def test_event_unmoved_accepts_same_span_despite_fraction_format():
    before = graph_ev("e", None, "2026-11-17T23:00:00.0000000", "2026-11-17T23:30:00.0000000")
    after = graph_ev("e", None, "2026-11-17T23:00:00", "2026-11-17T23:30:00")
    assert ms.check_event_unmoved(before, after) is None


def test_event_unmoved_rejects_a_moved_event():
    before = graph_ev("e", None, "2026-11-17T23:00:00", "2026-11-17T23:30:00")
    after = graph_ev("e", None, "2026-11-18T01:00:00", "2026-11-18T01:30:00")
    assert "moved" in ms.check_event_unmoved(before, after)


# =============================================================================
# MS-2: a step-6 skip only when the deployed flag is off
# =============================================================================


@pytest.mark.parametrize("flag,found,want", [
    ("true", True, "run"),
    ("true", False, "fail"),
    ("false", False, "skip"),
    (None, False, "skip"),
    ("TRUE", False, "skip"),  # the worker reads exactly "true"
    ("false", True, "run"),
])
def test_classify_step6_precondition(flag, found, want):
    assert ms.classify_step6_precondition(flag, found) == want


# =============================================================================
# MS-3: step 3(c) — the re-resolve kept the SAME event at the SAME time
# =============================================================================


def test_chunk_reused_accepts_same_id_same_start():
    ev = graph_ev("e1", "t#0", "2026-11-17T00:00:00.0000000", "2026-11-17T01:00:00.0000000")
    after = [graph_ev("e1", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")]
    assert ms.check_chunk_reused(ev, after) is None


def test_chunk_reused_rejects_delete_and_recreate():
    ev = graph_ev("e1", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")
    after = [graph_ev("e2", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")]
    assert "e2" in ms.check_chunk_reused(ev, after)


def test_chunk_reused_rejects_a_moved_chunk():
    ev = graph_ev("e1", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")
    after = [graph_ev("e1", "t#0", "2026-11-17T02:00:00", "2026-11-17T03:00:00")]
    assert ms.check_chunk_reused(ev, after) is not None


def test_chunk_reused_rejects_a_duplicate():
    ev = graph_ev("e1", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")
    after = [ev, graph_ev("e2", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")]
    assert "2" in ms.check_chunk_reused(ev, after)


# =============================================================================
# MS-4: step 5 — completion row, category merge, schedule exclusion, NULL floor
# =============================================================================


def test_completion_row_accepts_a_color_row_on_the_tagged_event():
    rows = [{"source": "color", "event_id": "ev1", "color_confirmed_at": "2026-11-07T00:00:00Z"}]
    assert ms.check_completion_row(rows, "ev1") is None


@pytest.mark.parametrize("rows", [
    [],
    [{"source": "api", "event_id": "ev1", "color_confirmed_at": "x"}],
    [{"source": "color", "event_id": "other", "color_confirmed_at": "x"}],
    [{"source": "color", "event_id": "ev1", "color_confirmed_at": None}],
])
def test_completion_row_rejects(rows):
    assert ms.check_completion_row(rows, "ev1") is not None


def test_completion_sql_is_scoped_to_owner_and_task():
    sql = ms.completion_rows_sql("o'wner@x", "task-1")
    assert "FROM chunk_completions" in sql
    assert "owner_subject = 'o''wner@x'" in sql
    assert "task_id = 'task-1'" in sql


def test_check_categories_is_set_equality():
    ev = {"categories": ["Optical Done", "ms-smoke keep"]}
    assert ms.check_categories(ev, {"ms-smoke keep", "Optical Done"}) is None
    assert ms.check_categories(ev, {"ms-smoke keep"}) is not None
    assert ms.check_categories({}, set()) is None
    assert ms.check_categories({}, {"ms-smoke keep"}) is not None


def test_task_absent_from_schedule():
    sched = [{"task_id": "a"}, {"task_id": "b"}]
    assert ms.check_task_not_scheduled(sched, "c") is None
    assert ms.check_task_not_scheduled(sched, "a") is not None


class _FakeD1:
    def __init__(self, initial):
        self.value = initial

    def query(self, sql):
        return [{"done_color_id": self.value}]

    def execute(self, sql):
        if "done_color_id = NULL" in sql:
            self.value = None
        else:
            start = sql.index("done_color_id = '") + len("done_color_id = '")
            self.value = sql[start:sql.index("'", start)]


def test_step5_runs_its_first_half_on_the_null_floor():
    """MS-4(a): the restore wrapper seeds NULL (not the category) so the
    tag-driven done scan exercises the provider's NULL floor."""
    d1 = _FakeD1("Optical Done")
    seen = []
    ms._step5_body_with_done_color_restore(d1, "u@x", None, lambda: seen.append(d1.value))
    assert seen == [None]
    assert d1.value == "Optical Done"


def test_step5_restore_survives_a_mid_body_reseed():
    d1 = _FakeD1(None)

    def body():
        ms.set_done_color_id(d1, "u@x", ms.OPTICAL_DONE_CATEGORY)

    ms._step5_body_with_done_color_restore(d1, "u@x", None, body)
    assert d1.value is None


# =============================================================================
# MS-5: step 4 — subscription, channel row, sync token, overlap, replan mail
# =============================================================================

NOW = datetime(2026, 11, 7, 0, 0, tzinfo=timezone.utc)


def _row(**kw):
    row = {
        "channel_id": "sub-1",
        "channel_expires_at": "2026-11-09T00:00:00.0000000Z",
        "channel_callback_url": "https://x.example/v1/webhook/microsoft-calendar",
        "next_sync_token": "tok",
    }
    row.update(kw)
    return row


def test_channel_row_accepts_a_live_microsoft_channel():
    assert ms.check_channel_row([_row()], NOW) is None


@pytest.mark.parametrize("rows", [
    [],
    [_row(), _row()],
    [_row(channel_id=None)],
    [_row(channel_expires_at="2026-11-06T00:00:00Z")],
    [_row(channel_expires_at=None)],
    [_row(channel_callback_url="https://x.example/v1/webhook/google-calendar")],
])
def test_channel_row_rejects(rows):
    assert ms.check_channel_row(rows, NOW) is not None


def test_sync_token_advanced():
    assert ms.check_sync_token_advanced("a", "b") is None
    assert ms.check_sync_token_advanced(None, "b") is None
    assert ms.check_sync_token_advanced("a", "a") is not None
    assert ms.check_sync_token_advanced("a", None) is not None


def test_schedule_overlaps_is_half_open():
    start = datetime(2026, 11, 16, 23, 0, tzinfo=timezone.utc)
    end = datetime(2026, 11, 17, 0, 0, tzinfo=timezone.utc)
    sched = [
        {"chunk_id": "a#0", "start": "2026-11-16T22:00:00.000Z", "end": "2026-11-16T23:00:00.000Z"},
        {"chunk_id": "b#0", "start": "2026-11-16T23:30:00.000Z", "end": "2026-11-17T00:30:00.000Z"},
        {"chunk_id": "c#0", "start": "2026-11-17T00:00:00+00:00", "end": "2026-11-17T01:00:00+00:00"},
    ]
    assert [c["chunk_id"] for c in ms.schedule_overlaps(sched, start, end)] == ["b#0"]


def test_replan_mail_matches_the_webhook_subject_for_the_plan():
    msgs = [
        {"subject": "Scheduler: weekly replan ready (abcdef1)"},
        {"subject": 'Scheduler: replan for invite "[ms-smoke] webhook conflict" (abcdef1)'},
    ]
    assert ms.find_replan_mail(msgs, "abcdef1234567") == msgs[1]
    assert ms.find_replan_mail(msgs, "1234567abc") is None
    assert ms.find_replan_mail([{"subject": None}], "abcdef1234567") is None


# =============================================================================
# MS-6: preflight checks the provider, not just the email
# =============================================================================


def test_whoami_preflight_rejects_a_google_bearer():
    err, _ = ms.whoami_preflight({"email": "a@x", "provider": "google"}, "a@x")
    assert err and "provider" in err


def test_whoami_preflight_accepts_microsoft():
    assert ms.whoami_preflight({"email": "a@x", "provider": "microsoft"}, "a@x") == (None, None)


# =============================================================================
# MS-7: step 1 requires a 302 to the configured Microsoft authorize endpoint
# =============================================================================

FLAGS = {"MICROSOFT_OAUTH_CLIENT_ID": "cid-1", "MICROSOFT_TENANT": "common"}
BASE_SCOPES = ["openid", "profile", "email", "offline_access",
               "https://graph.microsoft.com/Calendars.ReadWrite",
               "https://graph.microsoft.com/Mail.Send"]


def ms_location(scopes, client_id="cid-1", tenant="common", host="login.microsoftonline.com") -> str:
    q = urlencode({"client_id": client_id, "scope": " ".join(scopes), "response_type": "code"})
    return f"https://{host}/{tenant}/oauth2/v2.0/authorize?{q}"


ENTRA_LOGIN_HOST = "login.microsoftonline.com"


def gate(*args, **kwargs):
    """classify_gate_probe against the live Microsoft authorize host."""
    return ms.classify_gate_probe(*args, authorize_host=ENTRA_LOGIN_HOST, **kwargs)


def test_gate_probe_reads_a_local_workers_redirect_onto_the_fake(monkeypatch):
    # Under the local stack worker/local rewrites the worker's 302 onto the
    # fake (http://<fake>/login.microsoftonline.com/...), so a browser never
    # reaches the real Entra. The probe reads it back as the live endpoint.
    fake = "http://127.0.0.1:21201"
    monkeypatch.setattr(ms._smoke_lib, "_PROVIDER_ORIGIN", fake)
    local = ms_location(BASE_SCOPES).replace("https://", f"{fake}/", 1)
    assert gate(302, local, FLAGS) is None
    err = gate(302, local.replace("/common/", "/other/"), FLAGS)
    assert err is not None and "path" in err


def test_gate_probe_on_a_live_target_refuses_a_redirect_onto_a_fake(monkeypatch):
    monkeypatch.setattr(ms._smoke_lib, "_PROVIDER_ORIGIN", None)
    local = ms_location(BASE_SCOPES).replace("https://", "http://127.0.0.1:21201/", 1)
    err = gate(302, local, FLAGS)
    assert err is not None and "127.0.0.1" in err


def test_gate_probe_asserts_the_configured_authorize_host():
    # The host comes from the run's Target, not a constant in the harness.
    other = "idp.example.test"
    assert ms.classify_gate_probe(302, ms_location(BASE_SCOPES, host=other), FLAGS,
                                  authorize_host=other) is None
    err = ms.classify_gate_probe(302, ms_location(BASE_SCOPES), FLAGS, authorize_host=other)
    assert err is not None and other in err and ENTRA_LOGIN_HOST in err


def test_gate_probe_accepts_the_microsoft_redirect():
    assert gate(302, ms_location(BASE_SCOPES), FLAGS) is None


@pytest.mark.parametrize("status,location", [
    (200, None),  # the chooser page is NOT the Microsoft redirect
    (500, None),
    (302, None),
    (302, ms_location(BASE_SCOPES, host="accounts.google.com")),
    (302, ms_location(BASE_SCOPES, tenant="organizations")),
    (302, ms_location(BASE_SCOPES, client_id="someone-else")),
    (302, ms_location([s for s in BASE_SCOPES if "Calendars" not in s]
                      + ["https://graph.microsoft.com/Calendars.ReadWrite.Shared"])),
])
def test_gate_probe_rejects(status, location):
    assert gate(status, location, FLAGS) is not None


def test_gate_probe_400_unknown_provider_names_the_flag():
    err = gate(400, None, FLAGS, body_error="unknown_provider")
    assert "MS_PROVIDER_ENABLED" in err


def test_gate_probe_requires_the_deployed_client_id():
    assert gate(302, ms_location(BASE_SCOPES), {}) is not None


def test_gate_probe_tenant_defaults_to_common():
    assert gate(302, ms_location(BASE_SCOPES),
                                  {"MICROSOFT_OAUTH_CLIENT_ID": "cid-1"}) is None


DELEG = ["https://graph.microsoft.com/Calendars.ReadWrite.Shared",
         "https://graph.microsoft.com/User.ReadBasic.All"]
MAIL = ["https://graph.microsoft.com/Mail.Read"]


def test_gate_probe_flag_driven_scopes():
    on = {**FLAGS, "DELEGATION_ENABLED": "true", "MEMBERSHIP_ALLOWLIST": "a@x",
          "MICROSOFT_MAIL_READ_SCOPE_ENABLED": "true"}
    assert gate(302, ms_location(BASE_SCOPES + MAIL + DELEG), on) is None
    assert gate(302, ms_location(BASE_SCOPES + DELEG), on) is not None
    assert gate(302, ms_location(BASE_SCOPES + MAIL), on) is not None
    # Off (or delegation on with no allow-list): the extra scopes must be absent.
    assert gate(302, ms_location(BASE_SCOPES + MAIL), FLAGS) is not None
    no_list = {**FLAGS, "DELEGATION_ENABLED": "true", "MEMBERSHIP_ALLOWLIST": " , "}
    assert gate(302, ms_location(BASE_SCOPES), no_list) is None


# =============================================================================
# MS-8: step 2 ties the Outlook chunks to the seeded task and its schedule
# =============================================================================


def _entry(chunk, start, end):
    return {"chunk_id": chunk, "task_id": chunk.split("#")[0], "start": start, "end": end}


def test_chunks_match_schedule_accepts_matching_events():
    sched = [_entry("t#0", "2026-11-17T00:00:00.000Z", "2026-11-17T01:00:00.000Z")]
    evs = [graph_ev("e", "t#0", "2026-11-17T00:00:00.0000000", "2026-11-17T01:00:00.0000000")]
    assert ms.check_chunks_match_schedule(evs, sched, "t", {"committed": 1}) is None


@pytest.mark.parametrize("evs,commit", [
    ([], {"committed": 1}),
    ([graph_ev("e", "other#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")], {"committed": 1}),
    ([graph_ev("e", "t#0", "2026-11-17T02:00:00", "2026-11-17T03:00:00")], {"committed": 1}),
    ([graph_ev("e", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00"),
      graph_ev("f", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")], {"committed": 1}),
    ([graph_ev("e", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")], {"committed": 0}),
    ([graph_ev("e", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")], None),
])
def test_chunks_match_schedule_rejects(evs, commit):
    sched = [_entry("t#0", "2026-11-17T00:00:00.000Z", "2026-11-17T01:00:00.000Z")]
    assert ms.check_chunks_match_schedule(evs, sched, "t", commit) is not None


def test_chunks_match_schedule_rejects_an_unplaced_task():
    assert ms.check_chunks_match_schedule([], [], "t", {"committed": 0}) is not None


def test_committed_counts_every_scheduled_task():
    sched = [_entry("t#0", "2026-11-17T00:00:00Z", "2026-11-17T01:00:00Z"),
             _entry("u#0", "2026-11-17T02:00:00Z", "2026-11-17T03:00:00Z"),
             _entry("u#1", "2026-11-17T04:00:00Z", "2026-11-17T05:00:00Z")]
    evs = [graph_ev("e", "t#0", "2026-11-17T00:00:00", "2026-11-17T01:00:00")]
    assert ms.check_chunks_match_schedule(evs, sched, "t", {"committed": 2}) is None
    assert ms.check_chunks_match_schedule(evs, sched, "t", {"committed": 1}) is not None


# =============================================================================
# MS-9: sweeps re-list and report residue; residue fails the run
# =============================================================================


class _Resp:
    def __init__(self, body):
        self._body = body

    def raise_for_status(self):
        return None

    def json(self):
        return self._body


class _FakeSched:
    def __init__(self, tasks, sticky=()):
        self.tasks = list(tasks)
        self.sticky = set(sticky)  # ids whose DELETE silently does nothing

    def request(self, method, path, **kw):
        if method == "GET" and path == "/v1/tasks":
            return _Resp({"tasks": list(self.tasks)})
        if method == "DELETE":
            tid = path.rsplit("/", 1)[1]
            if tid not in self.sticky:
                self.tasks = [t for t in self.tasks if t["id"] != tid]
            return _Resp({})
        raise AssertionError(f"unexpected {method} {path}")


class _FakeGraph:
    def __init__(self, events, sticky=()):
        self.events = list(events)
        self.sticky = set(sticky)

    def list_events(self, a, b):
        return list(self.events)

    def delete_event(self, eid, send_updates=None):
        if eid not in self.sticky:
            self.events = [e for e in self.events if e["id"] != eid]


def _task(tid, ext):
    return {"id": tid, "source": {"kind": "mcp", "external_id": ext}}


@pytest.fixture(autouse=True)
def _clear_residue():
    ms._CLEANUP_RESIDUE.clear()
    yield
    ms._CLEANUP_RESIDUE.clear()


def test_task_sweep_clean_returns_no_residue():
    s = _FakeSched([_task("1", "ms-smoke-step2"), _task("2", "user-own"), _task("3", "MEETING-EV")])
    assert ms.sweep_ms_smoke_tasks(s, {"MEETING-EV"}) == []
    assert [t["id"] for t in s.tasks] == ["2"]
    assert ms._CLEANUP_RESIDUE == []


def test_task_sweep_reports_residue():
    s = _FakeSched([_task("1", "ms-smoke-step2")], sticky={"1"})
    residue = ms.sweep_ms_smoke_tasks(s)
    assert [t["id"] for t in residue] == ["1"]
    assert ms._CLEANUP_RESIDUE


def test_event_sweep_reports_residue_and_leaves_others():
    from datetime import date
    g = _FakeGraph([{"id": "a", "subject": "[ms-smoke] x"}, {"id": "b", "subject": "real"},
                    {"id": "c", "subject": "[ms-smoke] y"}], sticky={"c"})
    residue = ms.sweep_ms_smoke_events(g, date(2026, 11, 16))
    assert [e["id"] for e in residue] == ["c"]
    assert [e["id"] for e in g.events] == ["b", "c"]
    assert ms._CLEANUP_RESIDUE


def test_residue_fails_the_exit_code():
    R = ms.ScenarioResult
    assert ms.compute_exit_code([R("1", True, 1.0)], residue=["task 1"]) == 1
    assert ms.compute_exit_code([R("1", True, 1.0)], residue=[]) == 0


# =============================================================================
# Deployed-vars plumbing
# =============================================================================


def test_wrangler_env_explicit_must_own_the_db_id_else_db_id():
    # INF-02: an explicit env that disagrees with the D1's owner is refused.
    with pytest.raises(SystemExit):
        ms.resolve_wrangler_env({"SMOKE_WRANGLER_ENV": "ms"}, ms.DEV_DB_ID)
    with pytest.raises(SystemExit):
        ms.resolve_wrangler_env({"SMOKE_WRANGLER_ENV": "trial"}, None)
    assert ms.resolve_wrangler_env({"SMOKE_WRANGLER_ENV": "dev"}, ms.DEV_DB_ID) == "dev"
    assert ms.resolve_wrangler_env({}, ms.DEV_DB_ID) == "dev"
    assert ms.resolve_wrangler_env({}, None) == "dev"


def test_levels_needing_deployed_vars():
    assert ms.needs_deployed_vars(["2", "3", "5"]) is False
    for lvl in ("1", "4", "6"):
        assert ms.needs_deployed_vars([lvl]) is True


# =============================================================================
# Review fixes: step 5's week bound, step 4's mail SKIP line
# =============================================================================


class _StubWeeks:
    def __init__(self, windows):
        self._windows = list(windows)

    def list_events(self, a, b):
        return self._windows.pop(0) if self._windows else []


def test_step5_max_monday_stays_inside_the_recolour_scan():
    from datetime import date
    # Sat 2026-11-07: current week's Monday is 2026-11-02; scan ends +28 d, so
    # the last week whose 7 days fit is the one starting 2026-11-23.
    assert ms.recolour_scan_max_monday(date(2026, 11, 7)) == date(2026, 11, 23)
    assert ms.recolour_scan_max_monday(date(2026, 11, 2)) == date(2026, 11, 23)


def test_find_blank_monday_respects_a_bound():
    from datetime import date
    busy = [{"subject": "x"}]
    g = _StubWeeks([busy, busy, busy, []])
    with pytest.raises(ms.NoBlankWeek, match=r"recolour scan \(±28 d\)"):
        ms.find_blank_monday(g, date(2026, 11, 7), max_monday=date(2026, 11, 23))
    g = _StubWeeks([busy, []])
    assert ms.find_blank_monday(g, date(2026, 11, 7), max_monday=date(2026, 11, 23)) == date(2026, 11, 16)


def test_recolour_week_prefers_the_first_blank_week_in_the_scan():
    from datetime import date
    busy = [{"subject": "x"}]
    g = _StubWeeks([busy, [], busy])
    assert ms.find_recolour_week(g, date(2026, 11, 9)) == (date(2026, 11, 23), [])


def test_recolour_week_falls_back_to_the_least_busy_week_when_none_is_blank():
    # Mon 2026-11-09: candidates are 16, 23 and 30 Nov (scan max 30 Nov). None
    # is blank, so step 5 runs in the least-busy one (earliest on a tie): its
    # chunks are found by task id and the sweep only removes harness events,
    # so foreign events there are safe. They are returned for the step's note.
    from datetime import date
    two = [{"subject": "a"}, {"subject": "b"}]
    one = [{"subject": "c"}]
    g = _StubWeeks([two, one, list(one)])
    monday, occupants = ms.find_recolour_week(g, date(2026, 11, 9))
    assert monday == date(2026, 11, 23)
    assert [ev["subject"] for ev in occupants] == ["c"]


def test_recolour_week_note_names_the_occupants():
    from datetime import date
    note = ms.recolour_week_note(date(2026, 11, 23), [{"subject": "Standup"}, {"subject": "[ms-smoke] old"}])
    assert "2026-11-23" in note and "'Standup'" in note and "'[ms-smoke] old'" in note
    assert ms.recolour_week_note(date(2026, 11, 23), []) == ""


def test_mail_check_line_is_an_explicit_skip_when_the_flag_is_off():
    line = ms.mail_skip_line({})
    assert line.startswith("4 mail SKIP:") and "MICROSOFT_MAIL_READ_SCOPE_ENABLED" in line
    assert ms.mail_skip_line({"MICROSOFT_MAIL_READ_SCOPE_ENABLED": "true"}) is None
    # Never parsed as a level result by the runner's colon grammar.
    import re
    assert not re.match(r"^\s*[A-Z0-9.-]+: (PASS|FAIL)", line)


# =============================================================================
# step1_gate_probe wiring (moved from test_smoke_lib_guards.py D5): the HTTP
# response reaches classify_gate_probe intact, 400 bodies included. The
# classification itself is covered by the classify_gate_probe tests above.
# =============================================================================

_UNSET = object()


class _ProbeResponse:
    def __init__(self, status_code: int, json_body=_UNSET, text: str = "", location: str | None = None):
        self.status_code = status_code
        self._json_body = json_body
        self.text = text
        self.headers = {"location": location} if location else {}

    def json(self):
        if self._json_body is _UNSET:
            raise ValueError("no JSON body")
        return self._json_body


def _probe(monkeypatch, resp):
    monkeypatch.setattr(ms.httpx, "get", lambda *a, **k: resp)
    return ms.step1_gate_probe("https://example-dev.workers.dev", "smoke-cli", FLAGS, ENTRA_LOGIN_HOST)


def test_step1_fails_on_unknown_provider(monkeypatch):
    result = _probe(monkeypatch, _ProbeResponse(400, json_body={"error": "unknown_provider"}))
    assert result.passed is False
    assert "MS_PROVIDER_ENABLED" in result.notes


def test_step1_fails_on_a_pre_gate_400(monkeypatch):
    # oauth-provider.ts checks client_id and the redirect_uri allow-list
    # BEFORE the provider gate, so another 400 never reached the gate.
    result = _probe(monkeypatch, _ProbeResponse(400, json_body={"error": "invalid_client"}))
    assert result.passed is False
    assert "invalid_client" in result.notes


def test_step1_fails_on_unparseable_400_body(monkeypatch):
    result = _probe(monkeypatch, _ProbeResponse(400, text="<html>502-ish garbage</html>"))
    assert result.passed is False
    assert "400" in result.notes and "garbage" in result.notes


def test_step1_fails_on_400_with_no_error_key(monkeypatch):
    result = _probe(monkeypatch, _ProbeResponse(400, json_body={"message": "something else"}))
    assert result.passed is False


def test_step1_passes_on_a_redirect_to_the_deployed_microsoft_client(monkeypatch):
    result = _probe(monkeypatch, _ProbeResponse(302, location=ms_location(BASE_SCOPES)))
    assert result.passed is True


def test_step1_checks_and_names_the_configured_authorize_host(monkeypatch, capsys):
    other = "idp.example.test"
    monkeypatch.setattr(ms.httpx, "get",
                        lambda *a, **k: _ProbeResponse(302, location=ms_location(BASE_SCOPES, host=other)))
    assert ms.step1_gate_probe("https://example-dev.workers.dev", "smoke-cli", FLAGS, other).passed is True
    assert f"302 to {other}" in capsys.readouterr().out
    assert ms.step1_gate_probe("https://example-dev.workers.dev", "smoke-cli", FLAGS, ENTRA_LOGIN_HOST).passed is False


def test_step1_fails_on_a_bare_302(monkeypatch):
    result = _probe(monkeypatch, _ProbeResponse(302))
    assert result.passed is False


# =============================================================================
# MsEnv.from_environ threads --url / --client-id through (CLI wins); moved
# from test_smoke_lib_guards.py D6. Level 1 reads deployed vars, so it also
# needs CLOUDFLARE_API_TOKEN.
# =============================================================================


def _base_env(monkeypatch):
    monkeypatch.setenv("SCHEDULER_URL", "https://env-value.workers.dev")
    monkeypatch.setenv("SCHEDULER_CLIENT_ID", "env-client")
    monkeypatch.setenv("EXPECTED_TEST_ACCOUNT", "smoke@example.com")
    monkeypatch.setenv("SCHEDULER_BEARER", "bearer-token")
    monkeypatch.setenv("SCHEDULER_REFRESH_TOKEN", "refresh-token")
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "cf-token")
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.delenv("D1_DATABASE_ID", raising=False)


def test_from_environ_uses_cli_url_and_client_id_over_env(monkeypatch):
    _base_env(monkeypatch)
    env = ms.MsEnv.from_environ(["1"], url="https://cli-value.workers.dev", client_id="cli-client")
    assert env.scheduler_url == "https://cli-value.workers.dev"
    assert env.client_id == "cli-client"


def test_from_environ_falls_back_to_env_when_cli_omitted(monkeypatch):
    _base_env(monkeypatch)
    env = ms.MsEnv.from_environ(["1"], url=None, client_id=None)
    assert env.scheduler_url == "https://env-value.workers.dev"
    assert env.client_id == "env-client"
    assert env.cloudflare_api_token == "cf-token"


def test_from_environ_takes_the_authorize_host_from_the_target(monkeypatch):
    _base_env(monkeypatch)
    assert ms.MsEnv.from_environ(["1"], url=None, client_id=None).authorize_host == ENTRA_LOGIN_HOST

    class _Target:
        def authorize_host(self, provider):
            assert provider == "microsoft"
            return "idp.example.test"

    monkeypatch.setattr(ms._smoke_lib, "resolve_target", lambda db_id=None, environ=None: _Target())
    assert ms.MsEnv.from_environ(["1"], url=None, client_id=None).authorize_host == "idp.example.test"


def test_from_environ_level1_requires_the_cloudflare_token(monkeypatch):
    _base_env(monkeypatch)
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN")
    with pytest.raises(SystemExit):
        ms.MsEnv.from_environ(["1"], url=None, client_id=None)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
