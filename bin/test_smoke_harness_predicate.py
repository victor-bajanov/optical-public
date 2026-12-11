# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "pydantic>=2.7", "rich>=13.7"]
# ///
"""Guard for the smoke harness's task-ownership predicate.

Regression context: RC4 made `source` a materialiser-owned reserved key, so
recurrence-sweep occurrences carry source {kind:"cron", external_id:None} — the
old `regsmoke-` source tag no longer survives materialisation. The harness must
still recognise those occurrences as harness-owned, but by LINEAGE (their
template_id ∈ the harness's live templates), not by a title regex. Lineage
matching is precise: it cannot sweep up an unrelated user's task that merely
shares the "[regsmoke" title prefix, and it leaves true orphans (template
already deleted) for reset-smoke-env.py's title-based catch-all to mop up.
"""
import importlib.util, pathlib, sys

_spec = importlib.util.spec_from_file_location(
    "regsmoke", pathlib.Path(__file__).parent / "regression-smoke.py"
)
assert _spec and _spec.loader, "could not load regression-smoke module"
regsmoke = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = regsmoke
_spec.loader.exec_module(regsmoke)

TEMPLATE_ID = "10ae3074-e940-466b-9531-0296649d960d"


def test_posted_task_with_regsmoke_source_is_harness():
    # A task the harness POSTed directly keeps its regsmoke- source tag — matched
    # regardless of which templates are live.
    t = {"title": "[regsmoke] Mandatory deliverable 1",
         "source": {"kind": "rest", "external_id": "regsmoke-L2-00"}}
    assert regsmoke._task_is_harness(t, set()) is True


def test_materialised_occurrence_is_harness_by_template_id():
    # Recurrence-sweep occurrence: source is materialiser-owned (RC4), so the
    # regsmoke- source tag is GONE — recognised by its template_id lineage.
    t = {"title": "[regsmoke] Standup",
         "template_id": TEMPLATE_ID,
         "source": {"kind": "cron", "external_id": None}}
    assert regsmoke._task_is_harness(t, {TEMPLATE_ID}) is True


def test_orphan_occurrence_is_not_matched_by_loop():
    # Same occurrence but its template is no longer live (not in the set) → an
    # orphan. The per-level loop must NOT match it (matching it after the
    # template is gone is exactly the orphaning hazard the ordering prevents);
    # orphans are reset-smoke-env.py's responsibility, not the loop's.
    t = {"title": "[regsmoke] Standup",
         "template_id": TEMPLATE_ID,
         "source": {"kind": "cron", "external_id": None}}
    assert regsmoke._task_is_harness(t, set()) is False


def test_l6_posted_task_is_harness_by_source():
    # The L6 family is POSTed (source-tagged regsmoke-L6…), so it matches by
    # source even though L6 has no templates.
    t = {"title": "[regsmoke L6] done-api 0",
         "source": {"kind": "mcp", "external_id": "regsmoke-L6-done-api-0"}}
    assert regsmoke._task_is_harness(t, set()) is True


def test_unrelated_cron_task_is_not_harness():
    # A genuine non-harness cron task must NOT be swept up (no false positives,
    # which would make the harness delete a real user's task).
    t = {"title": "Daily backup", "source": {"kind": "cron", "external_id": None}}
    assert regsmoke._task_is_harness(t, set()) is False


def test_foreign_title_with_regsmoke_prefix_is_not_matched():
    # A task that merely SHARES the "[regsmoke" title prefix but is neither
    # source-tagged nor a live-template occurrence is NOT harness-owned. This is
    # the false-positive the old title regex risked and lineage matching avoids.
    t = {"title": "[regsmoke] impostor", "source": {"kind": "rest", "external_id": "user-task"}}
    assert regsmoke._task_is_harness(t, set()) is False


def _full_env(monkeypatch, url):
    for k, v in {
        "SCHEDULER_URL": url, "SCHEDULER_BEARER": "b", "SCHEDULER_REFRESH_TOKEN": "r",
        "D1_DATABASE_ID": regsmoke._smoke_lib.DEV_DB_ID, "EXPECTED_TEST_ACCOUNT": "x@y",
    }.items():
        monkeypatch.setenv(k, v)


def test_env_refuses_prod_scheduler_url(monkeypatch):
    # regression-smoke mutates tasks/calendar over the bearer API; the prod host
    # must be refused at startup like every other harness (assert_dev_url).
    _full_env(monkeypatch, "https://scheduler.example.com")
    import pytest
    with pytest.raises(SystemExit):
        regsmoke.Env.from_environ()


def test_env_accepts_dev_scheduler_url(monkeypatch):
    _full_env(monkeypatch, "https://scheduler-dev.example.com/")
    assert regsmoke.Env.from_environ().scheduler_url == "https://scheduler-dev.example.com"


# ---------------------------------------------------------------------------
# Smoke-assertion audit (internal design notes, T-REG)
# ---------------------------------------------------------------------------
import io
import random
from datetime import date, datetime, timezone

import pytest

MON = date(2026, 7, 13)  # a Monday; Sydney is AEST (+10) and New York EDT (-4)
SYD = "Australia/Sydney"


def _uuid(n: int) -> str:
    return f"{n:08d}-0000-4000-8000-000000000000"


# -- G1: owned-meetings level reports SKIP honestly ---------------------------

def test_owned_meetings_gate_flag_unreadable_is_skip_naming_the_reason():
    outcome, note = regsmoke._owned_meetings_gate(None, "CLOUDFLARE_API_TOKEN is not set", imported=False)
    assert outcome == "skip"
    assert note.startswith("SKIP:") and "CLOUDFLARE_API_TOKEN" in note


def test_owned_meetings_gate_flag_off_but_imported_is_fail():
    outcome, note = regsmoke._owned_meetings_gate("false", None, imported=True)
    assert outcome == "fail"
    assert "OWNED_MEETINGS_ENABLED" in note


def test_owned_meetings_gate_flag_off_not_imported_is_skip():
    outcome, note = regsmoke._owned_meetings_gate("false", None, imported=False)
    assert outcome == "skip" and note.startswith("SKIP:") and "off" in note


def test_owned_meetings_gate_flag_on_not_imported_is_skip_naming_the_attendee_gap():
    # The fixture event has no attendee, so it is never an owned movable meeting
    # (isOwnedMovableMeeting needs a non-self attendee): an honest SKIP, never PASS.
    outcome, note = regsmoke._owned_meetings_gate("true", None, imported=False)
    assert outcome == "skip"
    assert "attendee" in note and "meeting-smoke" in note


def test_owned_meetings_gate_imported_with_flag_on_runs_the_move_assertions():
    assert regsmoke._owned_meetings_gate("true", None, imported=True)[0] == "run"
    # An unreadable flag can't make an observed import a skip either.
    assert regsmoke._owned_meetings_gate(None, "no token", imported=True)[0] == "run"


def test_imported_meeting_is_keyed_on_the_fixture_event_id():
    tasks = [
        {"id": "t-other", "source": {"kind": "meeting", "external_id": "some-other-event"}},
        {"id": "t-ours", "source": {"kind": "meeting", "external_id": "ev-owned"}},
    ]
    assert regsmoke._find_imported_meeting(tasks, "ev-owned") == "t-ours"
    # Any meeting row is NOT enough: only the fixture's own event counts.
    assert regsmoke._find_imported_meeting(tasks[:1], "ev-owned") is None
    assert regsmoke._find_imported_meeting(
        [{"id": "t", "source": {"kind": "mcp", "external_id": "ev-owned"}}], "ev-owned") is None


def test_read_owned_meetings_flag_without_a_token_reports_why():
    value, err = regsmoke._read_owned_meetings_flag("dev", environ={}, fetch=lambda *a: pytest.fail("no fetch"))
    assert value is None and "CLOUDFLARE_API_TOKEN" in err


def test_read_owned_meetings_flag_reads_the_deployed_var():
    seen = {}

    def fetch(account_id, script_name, api_token):
        seen.update(account=account_id, script=script_name, token=api_token)
        return {"OWNED_MEETINGS_ENABLED": "true"}

    value, err = regsmoke._read_owned_meetings_flag(
        "dev", environ={"CLOUDFLARE_API_TOKEN": "cf"}, fetch=fetch)
    assert (value, err) == ("true", None)
    assert seen["script"] == regsmoke._smoke_lib.script_name_for("dev") and seen["token"] == "cf"


def test_read_owned_meetings_flag_unset_on_the_deployment_reads_as_off():
    value, err = regsmoke._read_owned_meetings_flag(
        "dev", environ={"CLOUDFLARE_API_TOKEN": "cf"}, fetch=lambda *a: {})
    assert (value, err) == ("false", None)


def test_read_owned_meetings_flag_api_error_is_reported_not_raised():
    def fetch(*a):
        raise RuntimeError("could not read the deployed settings")

    value, err = regsmoke._read_owned_meetings_flag("dev", environ={"CLOUDFLARE_API_TOKEN": "cf"}, fetch=fetch)
    assert value is None and "could not read" in err


def test_read_owned_meetings_flag_transport_error_is_a_skip_reason_not_a_crash():
    import httpx

    def fetch(*a):
        raise httpx.ConnectError("dns failure")

    value, err = regsmoke._read_owned_meetings_flag("dev", environ={"CLOUDFLARE_API_TOKEN": "cf"}, fetch=fetch)
    assert value is None and "dns failure" in err


def test_owned_meetings_warnings_are_an_assertion_not_a_notice():
    assert regsmoke._warnings_problem({"schedule": []}, "owned-meetings") is None
    assert regsmoke._warnings_problem({"warnings": []}, "owned-meetings") is None
    msg = regsmoke._warnings_problem({"warnings": ["sync: attendee_availability_unknown"]}, "owned-meetings")
    assert msg is not None and "attendee_availability_unknown" in msg


# -- G1: SKIP rows, the summary table and the exit code ----------------------

def _res(level, passed, skipped=False):
    return regsmoke.LevelResult(level=level, passed=passed, http_status=200 if passed else 0,
                                scheduled_count=1, dropped_count=0, elapsed_seconds=1.0,
                                notes="SKIP: why" if skipped else "", skipped=skipped)


def test_a_skipped_level_is_never_passed():
    r = regsmoke._skip_result("owned-meetings", 1.0, "SKIP: fixture has no attendee")
    assert r.passed is False and r.skipped is True and r.notes.startswith("SKIP:")


def test_exit_code_conventions():
    ec = regsmoke._exit_code
    assert ec([_res("1", True), _res("2", True)]) == 0
    assert ec([_res("1", True), _res("2", False)]) == 1
    assert ec([_res("owned-meetings", False, skipped=True)]) == 2
    assert ec([_res("1", True), _res("owned-meetings", False, skipped=True)]) == 0
    assert ec([_res("1", False), _res("owned-meetings", False, skipped=True)]) == 1


def test_summary_renders_skip_status_and_a_total_with_the_skip_count():
    buf = io.StringIO()
    console = regsmoke.Console(file=buf, width=200, color_system=None)
    regsmoke.render_summary(console, [_res("1", True), _res("owned-meetings", False, skipped=True)], 3.0)
    out = buf.getvalue()
    row = next(line for line in out.splitlines() if "Lowned-meetings" in line)
    assert "SKIP" in row and "FAIL" not in row and "PASS" not in row
    total = next(line for line in out.splitlines() if line.startswith("TOTAL"))
    import re
    assert re.search(r"TOTAL 1/2\s+wall=3\.0s\s+skipped=1$", total), total


# -- G3: L1-L5 coverage (every harness task scheduled or dropped) ------------

def _l3():
    fx = regsmoke.Fixtures(
        meetings=[], tasks=regsmoke.gen_tasks(3, MON, random.Random(3), kind="generic", label="3"),
        templates=[])
    tasks = {}
    for n, t in enumerate(fx.tasks):
        tasks[_uuid(n)] = {"id": _uuid(n), "source": {"kind": "mcp", "external_id": t.id}}
    return fx, tasks


def _sched_for(fx, tasks, start="2026-07-13T23:00:00Z", end="2026-07-14T00:00:00Z"):
    by_ext = {b["source"]["external_id"]: u for u, b in tasks.items()}
    out = []
    for t in fx.tasks:
        uid = by_ext[t.id]
        n = len(t.body.get("chunks") or [None])
        for i in range(n):
            out.append({"task_id": uid, "chunk_id": f"{uid}#{i}", "start": start, "end": end})
    return out


def test_coverage_all_tasks_placed_with_their_chunk_counts_passes():
    fx, tasks = _l3()
    assert regsmoke._coverage_mismatches(_sched_for(fx, tasks), [], fx, tasks) == []


def test_coverage_reports_a_task_in_neither_schedule_nor_dropped():
    # A task the worker shed from the solve (not loaded) is neither scheduled nor
    # dropped; expected_dropped_max=0 alone never noticed it.
    fx, tasks = _l3()
    sched = _sched_for(fx, tasks)
    missing = sched[-1]["task_id"]
    sched = [c for c in sched if c["task_id"] != missing]
    msgs = regsmoke._coverage_mismatches(sched, [], fx, tasks)
    assert any(missing in m and "neither" in m for m in msgs), msgs


def test_coverage_dropped_task_counts_as_covered():
    fx, tasks = _l3()
    sched = _sched_for(fx, tasks)
    gone = sched[-1]["task_id"]
    sched = [c for c in sched if c["task_id"] != gone]
    assert regsmoke._coverage_mismatches(sched, [{"task_id": gone, "reason": "cap"}], fx, tasks) == []


def test_coverage_task_both_scheduled_and_dropped_is_reported():
    fx, tasks = _l3()
    sched = _sched_for(fx, tasks)
    both = sched[-1]["task_id"]
    msgs = regsmoke._coverage_mismatches(sched, [{"task_id": both, "reason": "x"}], fx, tasks)
    assert msgs and any(both in m for m in msgs)


def test_coverage_reports_a_chunked_task_with_a_missing_chunk():
    fx, tasks = _l3()
    sched = _sched_for(fx, tasks)
    chunked = next(t for t in fx.tasks if t.body.get("chunks"))
    uid = next(u for u, b in tasks.items() if b["source"]["external_id"] == chunked.id)
    sched = [c for c in sched if c["chunk_id"] != f"{uid}#1"]
    msgs = regsmoke._coverage_mismatches(sched, [], fx, tasks)
    assert any(uid in m and "chunk" in m for m in msgs), msgs


def test_coverage_reports_a_hard_deadline_chunk_ending_after_the_deadline():
    fx, tasks = _l3()
    hard = next(t for t in fx.tasks if (t.body.get("deadline") or {}).get("hard"))
    uid = next(u for u, b in tasks.items() if b["source"]["external_id"] == hard.id)
    # deadline.at is a naive "YYYY-MM-DDT17:00", which the worker reads as UTC
    # (Date.parse; build-problem projectDeadline), not home-zone; end one minute
    # past it. A home-zone reading would put the deadline 10 h earlier (Sydney)
    # and call an on-time 16:59Z end late.
    dl = datetime.fromisoformat(hard.body["deadline"]["at"]).replace(tzinfo=timezone.utc)
    late_end = dl.replace(minute=1).isoformat().replace("+00:00", "Z")
    sched = _sched_for(fx, tasks)
    for c in sched:
        if c["task_id"] == uid:
            c["end"] = late_end
    msgs = regsmoke._coverage_mismatches(sched, [], fx, tasks)
    assert any(uid in m and "deadline" in m for m in msgs), msgs
    # Ending exactly at the deadline is fine.
    on_time = dl.isoformat().replace("+00:00", "Z")
    for c in sched:
        if c["task_id"] == uid:
            c["end"] = on_time
    assert regsmoke._coverage_mismatches(sched, [], fx, tasks) == []


def test_coverage_counts_a_template_occurrence_as_one_chunk():
    fx, tasks = _l3()
    tasks["occ"] = {"id": "occ", "template_id": "tpl-1", "source": {"kind": "cron", "external_id": None}}
    sched = _sched_for(fx, tasks) + [
        {"task_id": "occ", "chunk_id": "occ", "start": "2026-07-13T22:30:00Z", "end": "2026-07-13T22:45:00Z"}]
    assert regsmoke._coverage_mismatches(sched, [], fx, tasks) == []


# -- G4: L5.1 drops exactly the optimum; the colliding pins resolve to one ----

def test_level_51_expects_exactly_eight_drops():
    lvl = next(lv for lv in regsmoke.LEVELS if lv.label == "5.1")
    assert lvl.expected_dropped_exact == 8
    assert regsmoke._dropped_count_problem(lvl, 8) is None
    assert regsmoke._dropped_count_problem(lvl, 0) is not None  # `<= 8` accepted 0
    assert regsmoke._dropped_count_problem(lvl, 9) is not None
    l4 = next(lv for lv in regsmoke.LEVELS if lv.label == "4")
    assert regsmoke._dropped_count_problem(l4, 2) is None
    assert regsmoke._dropped_count_problem(l4, 3) is not None


def test_pinned_collision_one_placed_rest_dropped_passes():
    pins = {"a", "b", "c", "d"}
    sched = [{"task_id": "a", "chunk_id": "a", "start": "s", "end": "e"}]
    dropped = [{"task_id": t, "reason": "infeasible"} for t in ("b", "c", "d")]
    assert regsmoke._pinned_collision_mismatches(sched, dropped, pins) == []
    # None placed is also legal (all four dropped).
    assert regsmoke._pinned_collision_mismatches(
        [], dropped + [{"task_id": "a", "reason": "x"}], pins) == []


def test_pinned_collision_two_placed_is_reported():
    pins = {"a", "b", "c", "d"}
    sched = [{"task_id": t, "chunk_id": t, "start": "s", "end": "e"} for t in ("a", "b")]
    dropped = [{"task_id": t, "reason": "infeasible"} for t in ("c", "d")]
    assert regsmoke._pinned_collision_mismatches(sched, dropped, pins)


def test_pinned_collision_drop_without_a_reason_is_reported():
    pins = {"a", "b"}
    msgs = regsmoke._pinned_collision_mismatches(
        [{"task_id": "a", "chunk_id": "a", "start": "s", "end": "e"}], [{"task_id": "b"}], pins)
    assert msgs and "reason" in msgs[0]


def test_generic_200_levels_must_carry_no_warnings():
    assert regsmoke._warnings_problem({"schedule": []}, "L3") is None
    assert regsmoke._warnings_problem({"warnings": ["x: y"]}, "L3") is not None


# -- G5: commit side effects ---------------------------------------------------

_S = [
    {"task_id": "t1", "chunk_id": "t1#0", "start": "2026-07-14T00:00:00Z", "end": "2026-07-14T00:30:00Z"},
    {"task_id": "t1", "chunk_id": "t1#1", "start": "2026-07-13T23:00:00Z", "end": "2026-07-13T23:30:00Z"},
    {"task_id": "t2", "chunk_id": "t2", "start": "2026-07-14T01:00:00Z", "end": "2026-07-14T02:00:00Z"},
    {"task_id": "other", "chunk_id": "other", "start": "2026-07-14T03:00:00Z", "end": "2026-07-14T04:00:00Z"},
]
_ORIGIN = "https://optical-a.example.com"


def _ev(cid, start, end, summary, color="5", stamp=_ORIGIN, eid=None):
    priv = {"scheduler_chunk_id": cid}
    if stamp is not None:
        priv["optical_deployment"] = stamp
    return {"id": eid or f"ev-{cid}", "summary": summary, "colorId": color,
            "start": {"dateTime": start.replace("Z", "+00:00")}, "end": {"dateTime": end},
            "extendedProperties": {"private": priv}}


def _good():
    events = [_ev(e["chunk_id"], e["start"], e["end"], f"title {e['task_id']}") for e in _S]
    tasks = {"t1": {"title": "title t1", "status": "committed"},
             "t2": {"title": "title t2", "status": "committed"}}
    sf = {"t1": "2026-07-13T23:00:00.000Z", "t2": "2026-07-14T01:00:00Z"}
    return events, tasks, sf


def _cm(events, tasks, sf, **kw):
    args = dict(harness_ids={"t1", "t2"}, events=events, tasks=tasks, scheduled_for=sf,
                expected_color="5", expected_origin=_ORIGIN,
                earliest=regsmoke._earliest_chunk_starts(_S, {"t1", "t2"}))
    args.update(kw)
    return regsmoke._commit_mismatches(_S, **args)


def test_commit_mismatches_clean_commit_passes():
    assert _cm(*_good()) == []


def test_commit_mismatches_skips_the_scheduled_for_check_when_d1_is_unavailable():
    events, tasks, _ = _good()
    assert _cm(events, tasks, None) == []


@pytest.mark.parametrize("mutate,needle", [
    (lambda ev, t, sf: ev.pop(0), "no calendar event"),
    (lambda ev, t, sf: ev[0].update(start={"dateTime": "2026-07-14T00:15:00Z"}), "start"),
    (lambda ev, t, sf: ev[0].update(end={"dateTime": "2026-07-14T00:45:00Z"}), "end"),
    (lambda ev, t, sf: ev[0].update(summary="wrong"), "summary"),
    (lambda ev, t, sf: ev[0].update(colorId="11"), "colorId"),
    (lambda ev, t, sf: ev[0]["extendedProperties"]["private"].pop("optical_deployment"), "optical_deployment"),
    (lambda ev, t, sf: ev.append(dict(ev[0], id="dup")), "2 calendar events"),
    (lambda ev, t, sf: t["t2"].update(status="pending"), "status"),
    (lambda ev, t, sf: sf.update(t1="2026-07-14T00:00:00Z"), "scheduled_for"),
    (lambda ev, t, sf: sf.update(t2=None), "scheduled_for"),
])
def test_commit_mismatches_reports_each_side_effect(mutate, needle):
    events, tasks, sf = _good()
    mutate(events, tasks, sf)
    msgs = _cm(events, tasks, sf)
    assert any(needle in m for m in msgs), msgs


def test_commit_mismatches_graph_undone_colour_is_none():
    events, tasks, sf = _good()
    for ev in events:
        ev["colorId"] = None
    assert _cm(events, tasks, sf, expected_color=None) == []


def test_commit_mismatches_ignores_non_harness_entries():
    events, tasks, sf = _good()
    events = [e for e in events if e["extendedProperties"]["private"]["scheduler_chunk_id"] != "other"]
    assert _cm(events, tasks, sf) == []


def test_commit_body_problem():
    p = regsmoke._commit_body_problem
    assert p(200, {"plan_hash": "h", "committed": 3}, _S) is None  # t1, t2, other
    assert "already_committed" in p(200, {"plan_hash": "h", "already_committed": True}, _S)
    assert "committed" in p(200, {"plan_hash": "h", "committed": 2}, _S)
    assert "409" in p(409, {"error": "commit_in_progress"}, _S)


def test_earliest_chunk_starts_is_the_min_instant_per_harness_task():
    got = regsmoke._earliest_chunk_starts(_S, {"t1", "t2"})
    assert got == {"t1": "2026-07-13T23:00:00Z", "t2": "2026-07-14T01:00:00Z"}  # "other" excluded


def test_commit_mismatches_judges_scheduled_for_against_the_earliest_it_is_given():
    # _verify_commit computes earliest once and hands the same map to the D1 poll
    # and to this check, so the two can't disagree: the check must not recompute.
    events, tasks, sf = _good()
    sf["t1"] = "2026-07-14T00:00:00Z"  # #0's start, not the min over the schedule
    given = {"t1": "2026-07-14T00:00:00Z", "t2": "2026-07-14T01:00:00Z"}
    assert _cm(events, tasks, sf, earliest=given) == []
    # A harness task missing from `earliest` is not status/scheduled_for-checked.
    tasks["t2"]["status"] = "pending"
    assert _cm(events, tasks, sf, earliest={"t1": given["t1"]}) == []


class _Resp:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = repr(body)

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(self.status_code)


class _FakeSched:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def request(self, method, path, **kw):
        self.calls.append((method, path))
        out = self.routes[(method, path)]
        return out(kw) if callable(out) else out


class _TeardownSched:
    """Fake scheduler for the webhook-check teardown: DELETE answers per path
    (an int status or an exception), GET /v1/tasks lists `remaining`."""
    def __init__(self, deletes, remaining):
        self.deletes, self.remaining, self.calls = deletes, remaining, []

    def request(self, method, path, **kw):
        self.calls.append((method, path))
        if method == "DELETE":
            out = self.deletes.get(path, 204)
            if isinstance(out, Exception):
                raise out
            return _Resp(out, {})
        if (method, path) == ("GET", "/v1/tasks"):
            return _Resp(200, {"tasks": self.remaining})
        raise AssertionError(f"unexpected {method} {path}")


class _TeardownCal:
    def __init__(self, fail=None):
        self.fail, self.deleted = fail, []

    def delete_event(self, event_id):
        if self.fail:
            raise self.fail
        self.deleted.append(event_id)


def test_webhook_teardown_clean_run_reports_nothing(capsys):
    sched = _TeardownSched({"/v1/tasks/t2": 404, "/v1/plans/h1": 200}, remaining=[
        {"id": "x", "title": "Unrelated task"}])
    lines = regsmoke._webhook_teardown(sched, _TeardownCal(), "ev1", ["t1", "t2"], {"h1"})
    assert lines == [] and "webhook-check cleanup" not in capsys.readouterr().out
    assert ("GET", "/v1/tasks") in sched.calls  # residue is re-listed, not assumed


@pytest.mark.parametrize("deletes,cal_fail,needle", [
    ({"/v1/tasks/t1": 500}, None, "task t1"),
    ({"/v1/tasks/t1": RuntimeError("boom")}, None, "task t1"),
    ({"/v1/plans/h1": 409}, None, "plan h1"),
    ({}, RuntimeError("gone"), "event ev1"),
])
def test_webhook_teardown_reports_each_failed_delete(capsys, deletes, cal_fail, needle):
    sched = _TeardownSched(deletes, remaining=[])
    lines = regsmoke._webhook_teardown(sched, _TeardownCal(cal_fail), "ev1", ["t1"], {"h1"})
    assert len(lines) == 1 and needle in lines[0]
    assert lines[0].startswith("webhook-check cleanup: could not ")
    assert lines[0] in capsys.readouterr().out


def test_webhook_teardown_reports_seeded_task_residue_from_the_relist(capsys):
    sched = _TeardownSched({}, remaining=[{"id": "t9", "title": "[regsmoke-webhook] task 0"}])
    lines = regsmoke._webhook_teardown(sched, _TeardownCal(), None, [], set())
    assert len(lines) == 1 and "t9" in lines[0] and lines[0].startswith("webhook-check cleanup: could not ")


def test_webhook_teardown_relist_failure_is_reported():
    class S(_TeardownSched):
        def request(self, method, path, **kw):
            if method == "GET":
                return _Resp(500, {})
            return super().request(method, path, **kw)
    lines = regsmoke._webhook_teardown(S({}, []), _TeardownCal(), None, [], set())
    assert len(lines) == 1 and "re-list" in lines[0]


def test_commit_resolve_without_a_plan_hash_is_a_failure():
    sched = _FakeSched({("POST", "/v1/resolve"): _Resp(200, {"schedule": [], "dropped": []})})
    with pytest.raises(AssertionError, match="plan_hash"):
        regsmoke._commit_resolve(sched, MON, set(), "Lx")


def test_commit_resolve_already_committed_is_a_failure():
    sched = _FakeSched({
        ("POST", "/v1/resolve"): _Resp(200, {"plan_hash": "h", "schedule": [], "dropped": []}),
        ("POST", "/v1/commit"): _Resp(200, {"plan_hash": "h", "already_committed": True}),
    })
    with pytest.raises(AssertionError, match="already_committed"):
        regsmoke._commit_resolve(sched, MON, set(), "Lx")


class _SeqSched:
    """Fake scheduler answering each (method, path) from a queue, in order."""
    def __init__(self, routes):
        self.routes = {k: list(v) for k, v in routes.items()}
        self.calls = []

    def request(self, method, path, **kw):
        self.calls.append((method, path, kw.get("json")))
        return self.routes[(method, path)].pop(0)


_NOT_FOUND = _Resp(404, {"error": "not_found"})


def _resolved(h, tid):
    return _Resp(200, {"plan_hash": h, "schedule": [{"task_id": tid, "chunk_id": f"{tid}#0"}],
                       "dropped": [h]})


def test_commit_resolve_survives_a_webhook_replan_superseding_the_plan(capsys):
    # The harness's own calendar edits fire a webhook replan of the same week;
    # landing between resolve and commit it replaces the pending plan, and
    # commit answers 404 not_found. Re-resolve and commit the new plan.
    sched = _SeqSched({
        ("POST", "/v1/resolve"): [_resolved("h1", "a"), _resolved("h2", "b")],
        ("POST", "/v1/commit"): [_NOT_FOUND, _Resp(200, {"committed": 1})],
    })
    hashes: set[str] = set()
    body = regsmoke._commit_resolve(sched, MON, hashes, "L6 replan")
    assert body["plan_hash"] == "h2" and body["dropped"] == ["h2"]  # the committed resolve
    assert hashes == {"h1", "h2"}  # every plan recorded for teardown
    commits = [c[2] for c in sched.calls if c[1] == "/v1/commit"]
    assert commits == [{"plan_hash": "h1"}, {"plan_hash": "h2"}]
    out = capsys.readouterr().out
    assert "L6 replan note:" in out and "h1" in out and "replan" in out


def test_commit_resolve_persistent_404_fails_after_the_bound():
    n = regsmoke.COMMIT_SUPERSEDE_ATTEMPTS
    sched = _SeqSched({
        ("POST", "/v1/resolve"): [_resolved(f"h{i}", "a") for i in range(n)],
        ("POST", "/v1/commit"): [_NOT_FOUND] * n,
    })
    hashes: set[str] = set()
    with pytest.raises(AssertionError, match="404"):
        regsmoke._commit_resolve(sched, MON, hashes, "Lx")
    assert len([c for c in sched.calls if c[1] == "/v1/commit"]) == n == 3
    assert hashes == {f"h{i}" for i in range(n)}


@pytest.mark.parametrize("resp", [
    _Resp(500, {"error": "internal"}),
    _Resp(409, {"error": "commit_in_progress"}),
    _Resp(404, {"error": "something_else"}),
])
def test_commit_resolve_other_commit_errors_fail_at_once(resp):
    sched = _SeqSched({
        ("POST", "/v1/resolve"): [_resolved("h1", "a"), _resolved("h2", "a")],
        ("POST", "/v1/commit"): [resp, _Resp(200, {"committed": 1})],
    })
    with pytest.raises(AssertionError, match=f"HTTP {resp.status_code}"):
        regsmoke._commit_resolve(sched, MON, set(), "Lx")
    assert len([c for c in sched.calls if c[1] == "/v1/resolve"]) == 1


# -- G2: the done-by-colour completion record ---------------------------------

def test_completion_row_problem_present():
    p = regsmoke._completion_row_problem
    ok = [{"source": "color", "color_confirmed_at": "2026-07-14T00:00:00Z"}]
    assert p(ok, want_present=True) is None
    assert p([], want_present=True) is not None
    assert p([{"source": "api", "color_confirmed_at": "x"}], want_present=True) is not None
    assert p([{"source": "color", "color_confirmed_at": None}], want_present=True) is not None


def test_completion_row_problem_absent():
    p = regsmoke._completion_row_problem
    assert p([], want_present=False) is None
    assert p([{"source": "color", "color_confirmed_at": "x"}], want_present=False) is not None


def test_l7_chunk_split_problem():
    p = regsmoke._chunk_split_problem
    sched = [{"task_id": "u", "chunk_id": "u#1"}]
    assert p(sched, "u#0", "u#1") is None
    assert p(sched + [{"task_id": "u", "chunk_id": "u#0"}], "u#0", "u#1") is not None
    assert p([], "u#0", "u#1") is not None


# -- G7: D1 reads fail closed --------------------------------------------------

def test_parse_d1_rows_reads_the_results():
    out = '[{"results":[{"scheduled_for":"2026-07-14T00:00:00Z"}],"success":true}]'
    assert regsmoke._parse_d1_rows(out) == [{"scheduled_for": "2026-07-14T00:00:00Z"}]


def test_parse_d1_rows_tolerates_a_banner_before_the_json():
    out = 'wrangler 4.0\n[{"results":[],"success":true}]'
    assert regsmoke._parse_d1_rows(out) == []


@pytest.mark.parametrize("out", ["", "not json", "{}", "[]", '[{"success":true}]'])
def test_parse_d1_rows_unparseable_is_an_error_not_no_rows(out):
    with pytest.raises(regsmoke.D1ReadError):
        regsmoke._parse_d1_rows(out)


def test_d1_read_task_distinguishes_no_rows_from_an_error(monkeypatch):
    import subprocess as sp

    def run_ok(cmd, **kw):
        return sp.CompletedProcess(cmd, 0, stdout='[{"results":[]}]', stderr="")

    monkeypatch.setattr(regsmoke.subprocess, "run", run_ok)
    assert regsmoke._d1_read_task(_uuid(1), "dev") is None

    def run_fail(cmd, **kw):
        return sp.CompletedProcess(cmd, 1, stdout="", stderr="auth")

    monkeypatch.setattr(regsmoke.subprocess, "run", run_fail)
    with pytest.raises(regsmoke.D1ReadError):
        regsmoke._d1_read_task(_uuid(1), "dev")

    def run_missing(cmd, **kw):
        raise FileNotFoundError("npx")

    monkeypatch.setattr(regsmoke.subprocess, "run", run_missing)
    with pytest.raises(regsmoke.D1ReadError):
        regsmoke._d1_read_task(_uuid(1), "dev")


def test_d1_read_task_targets_the_given_wrangler_env(monkeypatch):
    # Same env as the other D1 reads (_wrangler_env -> d1_for_db_id), so an ms
    # run with SMOKE_WRANGLER_ENV unset doesn't read the dev database. Every
    # smoke env this tree has (the public tree has dev alone).
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    for env in sorted(regsmoke._smoke_lib.SMOKE_WRANGLER_ENVS):
        cmd = regsmoke._d1_read_task_cmd(_uuid(1), env)
        assert cmd[cmd.index("--env") + 1] == env


def test_poll_until_retries_a_lagging_read_then_returns_it():
    reads = iter([[], [], [{"source": "color"}]])
    slept = []
    got = regsmoke._poll_until(lambda: next(reads), lambda rows: bool(rows), attempts=6, delay=2.0,
                               sleep=slept.append)
    assert got == [{"source": "color"}] and slept == [2.0, 2.0]


def test_poll_until_gives_up_after_the_attempts_with_the_last_read():
    slept = []
    got = regsmoke._poll_until(lambda: ["row"], lambda rows: not rows, attempts=6, delay=2.0,
                               sleep=slept.append)
    assert got == ["row"] and slept == [2.0] * 5


def test_allow_no_d1_flag_parses():
    assert regsmoke.parse_args(["--allow-no-d1"]).allow_no_d1 is True
    assert regsmoke.parse_args([]).allow_no_d1 is False


def test_d1_unavailable_fails_unless_allowed():
    err = regsmoke.D1ReadError("wrangler exit 1")
    with pytest.raises(AssertionError, match="--allow-no-d1"):
        regsmoke._on_d1_unavailable("L8 basic", err, allow=False)
    regsmoke._on_d1_unavailable("L8 basic", err, allow=True)  # notice only


# -- G10: template occurrences ------------------------------------------------

# The harness sends a naive window "Mon T00:00"; the worker reads it with
# Date.parse as UTC (resolve-internal.ts, materialise.ts), so the resolve and
# recurrence-sweep window is [Mon 00:00Z, next Mon 00:00Z), not the home week.
WS = datetime(2026, 7, 13, 0, 0, tzinfo=timezone.utc)
WE = datetime(2026, 7, 20, 0, 0, tzinfo=timezone.utc)


def test_expected_template_instants_use_the_utc_window():
    tm = {t.id: t for t in regsmoke.gen_templates(5)}
    standup = regsmoke._expected_template_instants(tm["regsmoke-tmpl-standup"].body, WS, WE, SYD)
    assert len(standup) == 5
    # Mon 13 08:30 AEST is Sun 12 22:30Z — before the window, so not materialised;
    # next Monday's (Mon 20 08:30 AEST = Sun 19 22:30Z) is inside it.
    assert datetime(2026, 7, 12, 22, 30, tzinfo=timezone.utc) not in standup
    assert standup[0] == datetime(2026, 7, 13, 22, 30, tzinfo=timezone.utc)  # Tue 08:30 AEST
    assert standup[-1] == datetime(2026, 7, 19, 22, 30, tzinfo=timezone.utc)  # next Mon 08:30 AEST
    nyc = regsmoke._expected_template_instants(tm["regsmoke-tmpl-nyc-sync"].body, WS, WE, SYD)
    assert nyc == [datetime(2026, 7, 14, 13, 0, tzinfo=timezone.utc)]  # Tue 09:00 EDT
    pilates = regsmoke._expected_template_instants(tm["regsmoke-tmpl-pilates"].body, WS, WE, SYD)
    assert pilates == [datetime(2026, 7, 17, 9, 0, tzinfo=timezone.utc)]  # Fri 19:00 AEST


def test_resolve_window_reads_a_naive_body_window_as_utc():
    assert regsmoke._resolve_window({"window": {"start": "2026-07-13T00:00", "end": "2026-07-20T00:00"}}, MON) == (WS, WE)
    # Absent window: the one the harness sent (same UTC reading).
    assert regsmoke._resolve_window({}, MON) == (WS, WE)


def test_naive_instants_are_utc_whatever_the_host_zone(monkeypatch):
    import time as _t
    monkeypatch.setenv("TZ", "Australia/Sydney")
    _t.tzset()
    try:
        assert regsmoke._to_ms("2026-07-13T00:00") == WS.timestamp()
        assert regsmoke._instants_equal("2026-07-13T00:00", "2026-07-13T00:00:00Z")
    finally:
        monkeypatch.delenv("TZ")
        _t.tzset()


def _tmpl_world():
    tmpls = regsmoke.gen_templates(3)  # standup + NYC
    ids = {t.id: f"tpl-{t.id}" for t in tmpls}
    tasks, sched = {}, []
    for t in tmpls:
        for k, inst in enumerate(regsmoke._expected_template_instants(t.body, WS, WE, SYD)):
            uid = f"{t.id}-{k}"
            z = inst.isoformat().replace("+00:00", "Z")
            tasks[uid] = {"id": uid, "template_id": ids[t.id], "pinned_at": z,
                          "source": {"kind": "cron", "external_id": None}}
            sched.append({"task_id": uid, "chunk_id": uid, "start": z, "end": z})
    return tmpls, ids, tasks, sched


def test_template_occurrences_all_present_and_pinned_passes():
    tmpls, ids, tasks, sched = _tmpl_world()
    assert regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD) == []


def test_template_occurrence_missing_is_reported():
    tmpls, ids, tasks, sched = _tmpl_world()
    gone = "regsmoke-tmpl-standup-4"
    del tasks[gone]
    sched = [c for c in sched if c["task_id"] != gone]
    msgs = regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD)
    assert any("regsmoke-tmpl-standup" in m and "4" in m and "5" in m for m in msgs), msgs


def test_template_occurrence_with_a_wrong_pinned_at_is_reported():
    tmpls, ids, tasks, sched = _tmpl_world()
    tasks["regsmoke-tmpl-standup-1"]["pinned_at"] = "2026-07-14T23:30:00Z"  # 09:30, not 08:30
    msgs = regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD)
    assert any("pinned_at" in m for m in msgs), msgs


def test_template_occurrence_scheduled_off_its_pin_is_reported():
    tmpls, ids, tasks, sched = _tmpl_world()
    for c in sched:
        if c["task_id"] == "regsmoke-tmpl-nyc-sync-0":
            c["start"] = "2026-07-14T14:00:00Z"
    msgs = regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD)
    assert any("regsmoke-tmpl-nyc-sync" in m and "start" in m for m in msgs), msgs


def test_template_with_no_occurrence_scheduled_is_reported():
    tmpls, ids, tasks, sched = _tmpl_world()
    sched = [c for c in sched if not c["task_id"].startswith("regsmoke-tmpl-nyc-sync")]
    msgs = regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD)
    assert any("regsmoke-tmpl-nyc-sync" in m and "scheduled" in m for m in msgs), msgs


def test_template_not_found_is_reported():
    tmpls, ids, tasks, sched = _tmpl_world()
    del ids["regsmoke-tmpl-nyc-sync"]
    msgs = regsmoke._template_occurrence_mismatches(tmpls, ids, tasks, sched, WS, WE, SYD)
    assert any("regsmoke-tmpl-nyc-sync" in m for m in msgs), msgs


# -- Shed template occurrence diagnostics (live MS failure 2026-11-16) --------
# L3 "14 scheduled + 0 dropped != 15 harness tasks": one ext=None task (a
# template occurrence) was shed, and the log said only "task <uuid> (None)".

SHED = "shed-occ"
# Fri 10 Jul 08:30 AEST = Thu 9 22:30Z: outside both the UTC window and the
# home-zone week, so an extra occurrence the template check counts as one too
# many. (Mon 13 08:30 AEST is in the home week: a concurrent webhook replan's,
# which the checks leave out; see the G10b tests below.)
SHED_PIN = "2026-07-09T22:30:00Z"


def _l3_with_shed_occurrence():
    fx, tasks = _l3()
    tmpls, ids, occ_tasks, occ_sched = _tmpl_world()
    sched = _sched_for(fx, tasks)
    fx = regsmoke.Fixtures(meetings=[], tasks=fx.tasks, templates=tmpls)
    tasks.update(occ_tasks)
    tasks[SHED] = {"id": SHED, "title": "[regsmoke] Standup", "template_id": ids["regsmoke-tmpl-standup"],
                   "pinned_at": SHED_PIN, "earliest_start": SHED_PIN,
                   "source": {"kind": "cron", "external_id": None}}
    return fx, ids, tasks, sched + occ_sched


def test_coverage_names_a_shed_occurrence_by_template_and_dates():
    fx, ids, tasks, sched = _l3_with_shed_occurrence()
    msgs = regsmoke._coverage_mismatches(sched, [], fx, tasks, template_ids=ids, home_tz=SYD)
    shed = [m for m in msgs if SHED in m]
    assert len(shed) == 1, msgs
    m = shed[0]
    assert "(None)" not in m
    assert "regsmoke-tmpl-standup" in m
    assert "occurrence_date=2026-07-10" in m  # pinned_at's date in the pin zone (Sydney)
    assert f"pinned_at={SHED_PIN}" in m and f"earliest_start={SHED_PIN}" in m
    assert "neither" in m


def test_coverage_names_an_unresolvable_occurrence_by_title():
    fx, ids, tasks, sched = _l3_with_shed_occurrence()
    tasks[SHED]["template_id"] = "tpl-gone"
    tasks[SHED]["occurrence_date"] = "2026-07-13"
    msgs = regsmoke._coverage_mismatches(sched, [], fx, tasks, template_ids=ids, home_tz=SYD)
    m = next(m for m in msgs if SHED in m)
    assert "[regsmoke] Standup" in m and "occurrence_date=2026-07-13" in m, m


def test_assert_expectations_reports_coverage_and_template_findings_together():
    fx, ids, tasks, sched = _l3_with_shed_occurrence()
    level = next(lv for lv in regsmoke.LEVELS if lv.label == "3")
    with pytest.raises(AssertionError) as ei:
        regsmoke.assert_expectations(
            level, 200, {"schedule": sched, "dropped": []}, fx, SYD, set(tasks),
            harness_tasks=tasks, template_ids=ids, monday=MON,
        )
    msg = str(ei.value)
    assert "coverage" in msg and "harness tasks" in msg and "regsmoke-tmpl-standup" in msg, msg
    # The template check's view of the same occurrence is printed too.
    assert "templates:" in msg and "6 occurrence(s) materialised, want 5" in msg, msg
    assert f"occurrence {SHED} pinned_at" in msg, msg


# -- G10b: a concurrent webhook replan's occurrence (live dev flake 2026-11-23) --
# The level's meetings fire webhooks; the webhook replan resolves the HOME-ZONE
# week [Mon 00:00 Sydney, +7d) while the harness resolved the UTC week. In
# Sydney the home week starts 10-11 h earlier, so a replan landing before the
# harness reads /v1/tasks back materialises Monday 08:30's standup, which the
# harness's own resolve never saw: L5.1 "6 occurrence(s) materialised, want 5".

REPLAN_PIN = "2026-07-12T22:30:00Z"  # Mon 13 Jul 08:30 AEST: home week, not UTC window


def _with_replan_occurrence():
    fx, ids, tasks, sched = _l3_with_shed_occurrence()
    del tasks[SHED]
    tasks["replan-occ"] = {"id": "replan-occ", "title": "[regsmoke] Standup",
                           "template_id": ids["regsmoke-tmpl-standup"],
                           "pinned_at": REPLAN_PIN, "earliest_start": REPLAN_PIN,
                           "source": {"kind": "cron", "external_id": None}}
    return fx, ids, tasks, sched


def test_replan_occurrences_are_the_home_week_ones_outside_the_utc_window():
    _fx, _ids, tasks, _sched = _with_replan_occurrence()
    tasks[SHED] = {"id": SHED, "template_id": "tpl-regsmoke-tmpl-standup", "pinned_at": SHED_PIN}
    assert regsmoke._replan_occurrence_ids(tasks, WS, WE, MON, SYD) == {"replan-occ"}


def test_replan_occurrences_ignore_posted_tasks_and_in_window_occurrences():
    tasks = {
        # a POSTed (non-template) task pinned in the same gap is the harness's own
        "posted": {"id": "posted", "pinned_at": REPLAN_PIN, "source": {"external_id": "regsmoke-L3-00"}},
        "in-window": {"id": "in-window", "template_id": "t", "pinned_at": "2026-07-13T22:30:00Z"},
        "no-pin": {"id": "no-pin", "template_id": "t"},
    }
    assert regsmoke._replan_occurrence_ids(tasks, WS, WE, MON, SYD) == set()


def test_assert_expectations_leaves_out_a_concurrent_replan_occurrence():
    fx, ids, tasks, sched = _with_replan_occurrence()
    level = next(lv for lv in regsmoke.LEVELS if lv.label == "3")
    regsmoke.assert_expectations(
        level, 200, {"schedule": sched, "dropped": []}, fx, SYD, set(tasks),
        harness_tasks=tasks, template_ids=ids, monday=MON,
    )


# -- G12: webhook-check render model + subscribe -------------------------------

def _snapshot(days):
    return {"trigger": {"kind": "webhook", "inviteTitle": "Busy"}, "days": days}


def _day(*entries):
    return {"date": "2026-07-13", "before": [], "after": list(entries)}


SEEDED = {"[regsmoke-webhook] task 0", "[regsmoke-webhook] task 1"}


def test_render_snapshot_none_fails():
    with pytest.raises(AssertionError):
        regsmoke._assert_render_snapshot_model(None, SEEDED)


def test_render_snapshot_empty_days_fails():
    with pytest.raises(AssertionError):
        regsmoke._assert_render_snapshot_model(_snapshot([]), SEEDED)


def test_render_snapshot_diff_must_name_a_seeded_task():
    other = {"title": "Some other task", "role": "added", "origin": "task"}
    with pytest.raises(AssertionError, match="seeded"):
        regsmoke._assert_render_snapshot_model(_snapshot([_day(other)]), SEEDED)
    ours = {"title": "[regsmoke-webhook] task 1", "role": "added", "origin": "task"}
    regsmoke._assert_render_snapshot_model(_snapshot([_day(other, ours)]), SEEDED)


def test_subscribe_problem():
    p = regsmoke._subscribe_problem
    assert p(200, {"ok": True, "subscribed": True}) is None
    assert "subscribed" in p(200, {"ok": True, "subscribed": False})
    assert p(500, {}) is not None


# -- G13: dead flags ----------------------------------------------------------

@pytest.mark.parametrize("flag", ["--baseline-record", "--baseline-check"])
def test_baseline_flags_are_not_implemented(flag):
    with pytest.raises(SystemExit, match="not implemented"):
        regsmoke.parse_args([flag])


# -- G15: L5.2 persists no plan ------------------------------------------------

def test_pending_plans_in_window():
    # Plan windows come back naive (the window the harness sent), read as UTC.
    plans = [
        {"plan_hash": "in", "window": {"start": "2026-07-13T00:00", "end": "2026-07-20T00:00"}},
        {"plan_hash": "before", "window": {"start": "2026-07-06T00:00", "end": "2026-07-13T00:00"}},
        {"plan_hash": "after", "window": {"start": "2026-07-20T00:00", "end": "2026-07-27T00:00"}},
        {"plan_hash": "legacy", "window": None},
    ]
    assert regsmoke._pending_plans_in_window(plans, WS, WE) == ["in"]


# -- feed-check: a feature-disabled skip is not a pass -------------------------

def test_feed_check_feature_disabled_reports_not_exercised():
    sched = _FakeSched({("POST", "/v1/calendar-feeds"): _Resp(403, {"error": "feature_disabled"})})
    assert regsmoke.run_feed_smoke(None, sched) is False


if __name__ == "__main__":
    sys.exit(__import__("pytest").main([__file__, "-v"]))
