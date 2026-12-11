#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "tzdata>=2024.1"]
# ///
"""bin/local-scenarios/provider-weather.py (card LS5, plan
internal design notes "Local-only scenarios"): the
registry entry (local only), the startup refusal of any other target, and the
pure pieces the scenario's steps assert with (the worker's log sink lines,
the fake's webhook record and quirk counts, the quirk activations it turns
on, the overlap check and the known resolve-throttle gap).

Run: uv run bin/test_provider_weather.py -q
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
SCRIPT = BIN / "local-scenarios" / "provider-weather.py"

_spec = importlib.util.spec_from_file_location("provider_weather", SCRIPT)
assert _spec and _spec.loader
pw = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = pw
_spec.loader.exec_module(pw)

_reg_spec = importlib.util.spec_from_file_location("_smoke_registry", BIN / "_smoke_registry.py")
assert _reg_spec and _reg_spec.loader
reg = importlib.util.module_from_spec(_reg_spec)
sys.modules.setdefault("_smoke_registry", reg)
_reg_spec.loader.exec_module(reg)

_ls_spec = importlib.util.spec_from_file_location("local_smoke_for_pw", BIN / "local-smoke.py")
assert _ls_spec and _ls_spec.loader
ls = importlib.util.module_from_spec(_ls_spec)
sys.modules[_ls_spec.name] = ls
_ls_spec.loader.exec_module(ls)


# --- registry -----------------------------------------------------------------


def test_registered_for_the_local_target_only():
    h = reg.HARNESSES["provider-weather"]
    assert h.script == "bin/local-scenarios/provider-weather.py"
    assert {m.name: m.provider for m in h.modes} == {"google": "google", "microsoft": "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,), m
    assert h.parser == "colon" and h.exit_convention == "pass01"
    assert set(h.known_labels) == set(pw.LABELS)


def test_the_live_runner_refuses_it_on_every_live_target():
    h = reg.HARNESSES["provider-weather"]
    for target in (t for t in reg.TARGETS if t != reg.LOCAL_TARGET):
        with pytest.raises(reg.Blocked, match="does not support target"):
            reg.compose_env(h, "google", target, {}, {}, None)


def test_the_full_tier_runs_it_on_both_providers():
    suites = ls.load_suites()
    group = suites["groups"]["provider-weather"]
    assert "pending" not in group
    assert group["runs"] == ["provider-weather.py --provider {provider}"]


# --- startup refusal ----------------------------------------------------------


@pytest.mark.parametrize("environ", [{}, {"SMOKE_TARGET": ""}, {"SMOKE_TARGET": "dev"}, {"SMOKE_TARGET": "ms"}])
def test_refuses_any_target_but_local(environ):
    assert "local" in (pw.target_refusal(environ) or "")


def test_runs_on_the_local_target():
    assert pw.target_refusal({"SMOKE_TARGET": "local"}) is None


def test_main_exits_before_any_call_off_the_local_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit) as exc:
        pw.main(["--provider", "google"])
    assert "REFUSING TO RUN" in str(exc.value)


# --- the worker's log sink ------------------------------------------------------


def _record(*messages) -> str:
    return json.dumps({"logs": [{"message": list(m), "level": "log", "timestamp": 1} for m in messages],
                       "outcome": "ok"})


def test_sink_events_reads_each_object_argument_of_the_named_line():
    text = "\n".join([
        _record(("resolve_coordinator_fired", {"account": "a@x.test", "kind": "replanned"})),
        _record(("resolve_coordinator_scheduled", {"account": "a@x.test"}),
                ("resolve_coordinator_fired", {"account": "b@x.test", "kind": "no_changes"})),
        "not json",
        json.dumps({"logs": "garbled"}),
        _record(("resolve_coordinator_fired_later", {"account": "a@x.test"})),
        _record(("resolve_coordinator_fired",)),
    ])
    assert pw.sink_events(text, "resolve_coordinator_fired") == [
        {"account": "a@x.test", "kind": "replanned"}, {"account": "b@x.test", "kind": "no_changes"}]
    assert pw.sink_events(text, "resolve_coordinator_scheduled") == [{"account": "a@x.test"}]


def test_sink_events_reads_debug_log_lines_too():
    """debugLog (DEBUG_LOG) logs one string, `<name> {json}`."""
    text = "\n".join([
        _record(('dbg_webhook_fetch {"owner":"a@x.test","path":"full_resync"}',)),
        _record(('dbg_webhook_fetch_more {"owner":"a@x.test"}',)),
        _record(("dbg_webhook_fetch {not json",)),
    ])
    assert pw.sink_events(text, "dbg_webhook_fetch") == [{"owner": "a@x.test", "path": "full_resync"}]


def test_coordinator_runs_are_one_accounts_kinds_in_order():
    text = "\n".join([
        _record(("resolve_coordinator_fired", {"account": "A@x.test", "kind": "replanned"})),
        _record(("resolve_coordinator_fired", {"account": "b@x.test", "kind": "replanned"})),
        _record(("resolve_coordinator_alarm_failed", {"account": "a@x.test", "error": "boom"})),
        _record(("resolve_coordinator_fired", {"account": "a@x.test", "kind": "no_changes"})),
    ])
    assert pw.coordinator_runs(text, "a@x.test") == ["replanned", "failed", "no_changes"]
    assert pw.coordinator_runs(text, "c@x.test") == []


# --- the fake's webhook record ------------------------------------------------


WEBHOOKS = {
    "subscriptions": [
        {"id": "g-sub", "module": "google.channels", "meta": {"channelId": "chan-a"}, "expiresAtMs": 2000},
        {"id": "graph-sub-b", "module": "graph-subscriptions", "meta": {}, "expiresAtMs": None},
    ],
    "pending": [{"id": "d3", "subscription": "g-sub", "state": "pending", "enqueuedAtMs": 1500}],
    "deliveries": [
        {"id": "d0", "subscription": "g-sub", "state": "delivered", "enqueuedAtMs": 900, "finishedAtMs": 950},
        {"id": "d1", "subscription": "g-sub", "state": "dropped", "enqueuedAtMs": 1000, "finishedAtMs": 1000},
        {"id": "d2", "subscription": "graph-sub-b", "state": "delivered", "enqueuedAtMs": 1100, "finishedAtMs": 1200},
    ],
}


def test_channel_subscription_finds_a_google_channel_or_a_graph_subscription():
    assert pw.channel_subscription(WEBHOOKS, "chan-a")["id"] == "g-sub"
    assert pw.channel_subscription(WEBHOOKS, "graph-sub-b")["id"] == "graph-sub-b"
    assert pw.channel_subscription(WEBHOOKS, "nope") is None
    assert pw.channel_subscription(WEBHOOKS, None) is None


def test_finished_deliveries_are_one_subscriptions_since_a_mark_oldest_first():
    got = pw.finished_deliveries(WEBHOOKS, "g-sub", 1000)
    assert [d["id"] for d in got] == ["d1"]
    assert [d["id"] for d in pw.finished_deliveries(WEBHOOKS, "g-sub", 0)] == ["d0", "d1"]
    assert pw.finished_deliveries(WEBHOOKS, "graph-sub-b", 2000) == []


@pytest.mark.parametrize("d,ok", [
    ({"state": "delivered", "lastStatus": 200}, True),     # Google's webhook
    ({"state": "delivered", "lastStatus": 202}, True),     # Graph's
    ({"state": "failed", "lastStatus": 500}, False),
    ({"state": "dropped", "lastStatus": None}, False),
])
def test_a_delivery_the_worker_accepted(d, ok):
    assert pw.delivered(d) is ok


def test_sub_is_live_at_an_instant():
    sub = WEBHOOKS["subscriptions"][0]
    assert pw.sub_live(sub, 1999) and not pw.sub_live(sub, 2000)
    assert pw.sub_live(WEBHOOKS["subscriptions"][1], 10**15)


# --- quirks -------------------------------------------------------------------


def test_activation_is_scoped_to_the_workers_calls_on_one_account():
    act = pw.activation("throttle", "a@x.test", params={"status": 429, "n": 2}, modules=["google.calendar"])
    assert act == {"name": "throttle", "params": {"status": 429, "n": 2},
                   "scope": {"callers": ["app"], "accounts": ["a@x.test"], "modules": ["google.calendar"]}}
    # A delivery quirk has no caller (the fake sends it): never scope callers there.
    wh = pw.activation("webhook_drop", "a@x.test", times=1, callers=None)
    assert wh == {"name": "webhook_drop", "scope": {"accounts": ["a@x.test"]}, "times": 1}
    assert pw.activation("calendar_write_rejected", "a@x.test", routes=["google.calendar/events.insert"]) == {
        "name": "calendar_write_rejected",
        "scope": {"callers": ["app"], "accounts": ["a@x.test"], "routes": ["google.calendar/events.insert"]}}
    # Every activation is one local-smoke's own checker takes.
    for a in (act, wh):
        assert ls.check_activation(a) == a


def test_fired_sums_one_quirks_uses():
    state = {"active": [{"name": "throttle", "fired": 2}, {"name": "throttle", "fired": 1},
                        {"name": "webhook_drop", "fired": 0}]}
    assert pw.fired(state, "throttle") == 3
    assert pw.fired(state, "webhook_drop") == 0
    assert pw.fired(state, "sync_token_gone") == 0


@pytest.mark.parametrize("provider,module,insert,read", [
    ("google", "google.calendar", "google.calendar/events.insert", "google.calendar/events.list"),
    ("microsoft", "graph-calendar", "graph-calendar/*events.create", "graph-calendar/*calendarView*"),
])
def test_provider_routes(provider, module, insert, read):
    r = pw.routes(provider)
    assert (r.module, r.insert, r.read) == (module, insert, read)


def test_reorder_mode_per_provider():
    # Google coalesces a channel's pending notifications, so a later change
    # on the same channel can't overtake: A's held notification takes A's
    # second change too, one late merged delivery. Graph sends one per change.
    assert pw.reorder_mode("google") == "merged"
    assert pw.reorder_mode("microsoft") == "within"


def test_fetched_event_ids_are_one_owners_per_webhook_read():
    text = "\n".join([
        _record(('dbg_webhook_fetch {"owner":"A@x.test","path":"incremental","events":[{"id":"e1"},{"id":"e2"}]}',)),
        _record(('dbg_webhook_fetch {"owner":"b@x.test","path":"incremental","events":[{"id":"e9"}]}',)),
        _record(('dbg_webhook_fetch {"owner":"a@x.test","path":"incremental"}',)),
    ])
    assert pw.fetched_event_ids(text, "a@x.test") == [["e1", "e2"], []]
    assert pw.fetched_event_ids(text, "c@x.test") == []


def _d(enq, fin, state="delivered", status=200):
    return {"state": state, "lastStatus": status, "enqueuedAtMs": enq, "finishedAtMs": fin}


@pytest.mark.parametrize("got,ok", [
    ([_d(1000, 5100)], True),                       # one delivery, held the whole hold
    ([_d(1000, 1200)], False),                      # not held: no merge to speak of
    ([_d(1000, 5100), _d(2000, 2100)], False),      # the second change got its own
    ([_d(1000, 5100, "failed", 500)], False),       # the worker refused it
    ([], False),
])
def test_merged_delivery_problems(got, ok):
    assert (pw.merged_delivery_problems(got, 4000) == []) is ok


@pytest.mark.parametrize("fetched,runs,ok", [
    ([["e1", "e2", "x"]], ["replanned"], True),
    ([["e1"]], ["replanned"], False),               # the read missed the second change
    ([["e1"], ["e2"]], ["replanned"], False),       # two reads: not one merged replan
    ([["e1", "e2"]], ["replanned", "replanned"], False),
    ([["e1", "e2"]], ["no_changes"], False),
])
def test_merged_replan_problems(fetched, runs, ok):
    assert (pw.merged_replan_problems(fetched, runs, {"e1", "e2"}) == []) is ok


def test_refused_push_quirk_per_provider():
    assert pw.refused_push_quirk("google") == "push_https_only"
    assert pw.refused_push_quirk("microsoft") == "graph_subscription_refused"


# --- plan checks --------------------------------------------------------------


def test_overlapping_chunks():
    sched = [{"task_id": "t1", "start": "2026-11-16T00:00:00Z", "end": "2026-11-16T01:00:00Z"},
             {"task_id": "t2", "start": "2026-11-16T02:00:00.000Z", "end": "2026-11-16T03:00:00.000Z"}]
    assert pw.overlapping(sched, ("2026-11-16T00:30:00Z", "2026-11-16T00:45:00Z")) == ["t1"]
    assert pw.overlapping(sched, ("2026-11-16T01:00:00Z", "2026-11-16T02:00:00Z")) == []
    assert pw.overlapping(sched, ("2026-11-16T12:00:00+11:00", "2026-11-16T13:30:00+11:00")) == ["t2"]


# --- THROTTLE-RESOLVE: the known gap, recorded as LS3 records one ------------


@pytest.mark.parametrize("code,body,closed", [
    (200, {"plan_hash": "h"}, True),
    (503, {"error": "calendar_unavailable"}, True),
    (502, {"error": "calendar_unavailable"}, True),
    (500, {"error": "solver_failed"}, False),
    (400, {}, False),
])
def test_throttle_resolve_gap_turns_red_off_todays_500(code, body, closed):
    errs, _ = pw.throttle_resolve_gap(code, body)
    assert len(errs) == 1
    assert ("gap closed, update the expectation" in errs[0]) is closed


def test_throttle_resolve_gap_passes_todays_500_with_a_known_gap_line():
    errs, line = pw.throttle_resolve_gap(500, {"error": "internal_error"})
    assert errs == [] and line.startswith("KNOWN GAP: ") and "500" in line


class _Quirks:
    """The fake's quirk control plane, as Weather's plumbing calls it."""

    def __init__(self, put_status=200, state=None):
        self.puts: list = []
        self.put_status = put_status
        self.state = state if state is not None else {"profile": "default", "active": []}

    def put(self, url, json=None):
        self.puts.append(json)
        return type("R", (), {"status_code": self.put_status, "text": "x"})()


class _Stub:
    def __init__(self, http=None):
        self.http = http or _Quirks()
        self.upstream = "http://127.0.0.1:1"
        self.quirks_set = False
        self.clear_quirks = lambda: pw.Weather.clear_quirks(self)


def _throttle_stub(monkeypatch, code, body):
    stub = _Stub()
    stub.r = pw.routes("google")
    stub.a = type("Who", (), {"email": "a@x.test", "sched": object()})()
    stub.s = pw.State(monday=pw.datetime(2026, 11, 16, tzinfo=pw.timezone.utc))
    stub.set_quirks = lambda *a: pw.Weather.set_quirks(stub, *a)
    stub.quirk_fired = lambda name: 1
    monkeypatch.setattr(pw._smoke_lib, "post_resolve", lambda sched, monday: (code, body))
    return stub


def test_throttle_resolve_step_passes_on_the_gap_and_the_verdicts_agree(monkeypatch, capsys):
    stub = _throttle_stub(monkeypatch, 500, {"error": "internal_error"})
    results = pw._smoke_lib.run_steps([pw.Step("THROTTLE-RESOLVE", "", lambda: pw.Weather.throttle_resolve(stub))])
    assert "KNOWN GAP: " in capsys.readouterr().err
    out = "\n".join(pw._smoke_lib.format_summary(results, ["THROTTLE-RESOLVE"], skip_aware=True))
    # The step, its TOTAL and the campaign verdict all say PASS (no SKIP).
    assert "THROTTLE-RESOLVE: PASS" in out and "SKIP" not in out and "skipped=0" in out
    status, skipped, _ = ls.partial_verdict(out, None, "google")
    assert (status, skipped) == ("pass", [])


def test_throttle_resolve_step_is_red_once_the_gap_closes(monkeypatch):
    stub = _throttle_stub(monkeypatch, 503, {"error": "calendar_unavailable"})
    with pytest.raises(AssertionError, match="gap closed"):
        pw.Weather.throttle_resolve(stub)


# --- the fake's whole quirk set is the scenario's ---------------------------------


@pytest.mark.parametrize("state,refused", [
    ({"profile": "default", "active": []}, False),
    ({"profile": "realistic", "active": []}, True),
    ({"profile": "default", "active": [{"name": "throttle", "source": "explicit"}]}, True),
])
def test_quirks_in_use_refuses_a_campaigns_quirks(state, refused):
    why = pw.quirks_in_use(state)
    assert bool(why) is refused
    if refused:
        assert "--quirk" in why and "replaces" in why


def test_clear_quirks_asserts_the_fake_cleared_them():
    stub = _Stub(_Quirks(put_status=500))
    with pytest.raises(AssertionError, match="PUT /__fake/quirks"):
        pw.Weather.clear_quirks(stub)


def test_release_quirks_clears_only_quirks_the_run_set():
    stub = _Stub()
    pw.Weather.release_quirks(stub)
    assert stub.http.puts == []      # a refused SETUP leaves the campaign's quirks alone
    pw.Weather.set_quirks(stub, {"name": "throttle"})
    pw.Weather.release_quirks(stub)
    assert stub.http.puts == [{"quirks": [{"name": "throttle"}]}, {}]


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
