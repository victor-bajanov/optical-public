# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""LS3 (local e2e smoke, internal design notes "Local-only
scenarios"): bin/local-scenarios/credential-loss.py, the scenario that makes
the identity provider refuse a stored grant on cue (calendar-mocks' refresh
quirks and grant revoke), plus its registry entry, suite group and path-map
rule.

Run: uv run bin/test_credential_loss.py
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import sys

import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent


def _load(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
reg = _load("_smoke_registry", BIN / "_smoke_registry.py")
cl = _load("credential_loss_scenario", BIN / "local-scenarios" / "credential-loss.py")
ls = _load("local_smoke_for_credential_loss", BIN / "local-smoke.py")


@pytest.fixture
def local(monkeypatch, tmp_path):
    env = {
        "SMOKE_TARGET": "local",
        "SCHEDULER_URL": "http://127.0.0.1:22200",
        "SMOKE_LOCAL_UPSTREAM": "http://127.0.0.1:22201",
        "SMOKE_LOCAL_STATE": str(tmp_path),
        "SMOKE_LOCAL_WRANGLER_ENV": "dev",
    }
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    return env


# -- target ------------------------------------------------------------------------


def test_scenario_refuses_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit, match="local-only"):
        cl.require_local_target({})
    with pytest.raises(SystemExit, match="local-only"):
        cl.require_local_target({"SMOKE_TARGET": "dev"})


def test_scenario_accepts_local(local):
    cl.require_local_target()


# -- the fake's control plane ------------------------------------------------------


@pytest.mark.parametrize("provider,route", [("google", "google.oauth/token"), ("microsoft", "entra/token")])
def test_refresh_quirk_is_scoped_to_one_account_and_the_token_route(provider, route):
    act = cl.refresh_quirk(cl.INVALID_GRANT, provider, "gb@example.test")
    # Only the worker's refreshes (caller "app"), never a harness's own call.
    assert act == {"name": "refresh_invalid_grant",
                   "scope": {"accounts": ["gb@example.test"], "routes": [route], "callers": ["app"]}}
    assert ls.check_activation(act) == act
    other = cl.refresh_quirk(cl.INTERACTION_REQUIRED, provider, "gc@example.test")
    assert other["name"] == "refresh_interaction_required"
    assert ls.check_activation(other) == other


def test_refresh_quirk_refuses_an_unknown_quirk_or_provider():
    with pytest.raises(ValueError):
        cl.refresh_quirk("throttle", "google", "gb@example.test")
    with pytest.raises(ValueError):
        cl.refresh_quirk(cl.INVALID_GRANT, "yahoo", "gb@example.test")


@pytest.mark.parametrize("provider,path,body", [
    ("google", "/__fake/google/oauth/revoke-grants", {"address": "gb@example.test"}),
    ("microsoft", "/__fake/entra/revoke", {"address": "gb@example.test"}),
])
def test_revoke_call_per_provider(provider, path, body):
    assert cl.revoke_call(provider, "gb@example.test") == (path, body)


def test_revoke_call_refuses_an_unknown_provider():
    with pytest.raises(ValueError):
        cl.revoke_call("yahoo", "gb@example.test")


@pytest.mark.parametrize("quirk,provider,code", [
    # Google answers a reauthentication policy with invalid_grant
    # (error_subtype invalid_rapt); Entra with interaction_required.
    ("refresh_invalid_grant", "google", "invalid_grant"),
    ("refresh_invalid_grant", "microsoft", "invalid_grant"),
    ("refresh_interaction_required", "google", "invalid_grant"),
    ("refresh_interaction_required", "microsoft", "interaction_required"),
    ("revoked", "google", "invalid_grant"),
    ("revoked", "microsoft", "invalid_grant"),
])
def test_the_oauth_error_the_worker_logs_for_each_rejection(quirk, provider, code):
    assert cl.expected_code(quirk, provider) == code


# -- the known worker gaps -----------------------------------------------------------


def test_the_known_gaps_use_the_shared_helper():
    """gap_check lives in bin/_smoke_lib.py (bin/test_smoke_gap_check.py), so
    LS3 and LS5 record a known gap the same way: PASS plus a KNOWN GAP line."""
    assert not hasattr(cl, "gap_check")
    assert cl.GAP_FIXED == (cl.CREDENTIAL_MISSING,)


def test_a_known_gap_passes_only_on_todays_status_and_says_so():
    errs, line = lib.gap_check("B's commit", 500, {"_raw": "Internal Server Error"}, gap="unmapped refusal",
                               fixed=cl.GAP_FIXED)
    assert errs == []
    assert line.startswith("KNOWN GAP: ") and "B's commit" in line and "500" in line and "unmapped refusal" in line


def test_a_known_gap_turns_red_when_the_fix_lands():
    errs, _ = lib.gap_check("B's commit", 409, {"error": "identity_credential_missing"}, gap="g", fixed=cl.GAP_FIXED)
    assert len(errs) == 1 and "gap closed, update the expectation" in errs[0]


@pytest.mark.parametrize("code,body", [
    (200, {"plan_hash": "x"}), (401, {}), (502, {}), (503, {"error": "x"}), (409, {"error": "commit_in_progress"}),
])
def test_a_known_gap_turns_red_on_any_other_status(code, body):
    errs, _ = lib.gap_check("B's commit", code, body, gap="g", fixed=cl.GAP_FIXED)
    assert len(errs) == 1 and "gap closed" not in errs[0] and str(code) in errs[0]


def test_a_gap_without_a_named_fix_still_refuses_another_status():
    # The kill switch: no typed answer is promised yet; anything but 500 is news.
    assert lib.gap_check("A's resolve", 500, {}, gap="g", fixed=())[0] == []
    assert lib.gap_check("A's resolve", 409, {"error": "identity_credential_missing"}, gap="g", fixed=())[0]


# -- the fake's journal ------------------------------------------------------------


def _entry(module, route, method="POST", status=200, path="/x", seq=1, body=None):
    return {"seq": seq, "module": module, "route": route, "method": method, "status": status, "path": path,
            "direction": "inbound", "requestBody": body}


REFRESH = "grant_type=refresh_token&refresh_token=x&client_id=y"
CODE = "grant_type=authorization_code&code=x&client_id=y"


def test_refreshes_count_only_refresh_grants_on_the_providers_token_route():
    entries = [
        _entry("google.oauth", "token", status=400, body=REFRESH),
        _entry("google.oauth", "token", status=200, body="client_id=y&grant_type=refresh_token"),
        # A sign-in's code exchange (the harness's own Entra token) is no refresh.
        _entry("google.oauth", "token", status=200, body=CODE),
        _entry("google.oauth", "authorize", method="GET", status=302),
        _entry("entra", "token", status=400, body=REFRESH),
        _entry("entra", "token", status=200, body=CODE),
        _entry("google.calendar", "events.insert", body=REFRESH),
    ]
    assert len(cl.refreshes(entries, "google")) == 2
    assert len(cl.refreshes(entries, "google", status=400)) == 1
    assert len(cl.refreshes(entries, "microsoft")) == 1


def test_calendar_writes_are_successful_non_get_calls_on_either_calendar_module():
    entries = [
        _entry("google.calendar", "events.insert", status=200),
        _entry("google.calendar", "events.list", method="GET"),
        _entry("google.calendar", "events.insert", status=401),
        _entry("graph-calendar", "events.create", status=201),
        _entry("graph-calendar", "events.delete", method="DELETE", status=204),
        _entry("google.oauth", "token"),
        _entry(None, None),
    ]
    got = cl.calendar_writes(entries)
    assert [(e["module"], e["route"]) for e in got] == [
        ("google.calendar", "events.insert"), ("graph-calendar", "events.create"), ("graph-calendar", "events.delete")]


def test_provider_calls_name_the_modules_a_killed_microsoft_must_not_reach():
    entries = [_entry("entra", "token"), _entry("graph-calendar", "events.list", method="GET"),
               _entry("graph-directory", "users.get", method="GET"), _entry("google.oauth", "token"),
               _entry("graph-subscriptions", "subscriptions.create")]
    assert len(cl.provider_calls(entries, "microsoft")) == 4
    assert len(cl.provider_calls(entries, "google")) == 1


@pytest.mark.parametrize("status,location,body,offered", [
    # Two providers: the chooser page, Microsoft's button on it or not.
    (200, None, '<a class="btn btn-microsoft" href="/x">Continue with Microsoft 365</a>', True),
    (200, None, '<a class="btn btn-google" href="/x">Continue with Google</a>', False),
    # One provider: no page, straight to its IdP (on the fake, locally).
    (302, "http://127.0.0.1:22201/common/oauth2/v2.0/authorize?client_id=x", "", True),
    (302, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1", "", True),
    (302, "http://127.0.0.1:22201/o/oauth2/v2/auth?client_id=x", "", False),
])
def test_whether_sign_in_offers_microsoft(status, location, body, offered):
    assert cl.offers_microsoft(status, location, body) is offered


def test_whether_sign_in_offers_microsoft_refuses_anything_else():
    with pytest.raises(AssertionError):
        cl.offers_microsoft(500, None, "boom")
    with pytest.raises(AssertionError):
        cl.offers_microsoft(302, None, "")


# -- the worker's log sink ---------------------------------------------------------


def _record(*messages):
    return json.dumps({"logs": [{"message": list(m), "level": "info", "timestamp": 0} for m in messages],
                       "event": {}})


def test_grant_rejections_read_from_sink_records():
    text = "\n".join([
        _record(["identity_grant_rejected", {"provider": "google", "code": "invalid_grant", "wiped": True}]),
        "not json",
        _record(["something else"]),
        _record(["identity_grant_rejected", {"provider": "microsoft", "code": "interaction_required",
                                             "wiped": False}]),
    ])
    assert cl.grant_rejections(text) == [("google", "invalid_grant", True),
                                         ("microsoft", "interaction_required", False)]
    assert cl.grant_rejections("") == []


def test_credential_skips_read_from_sink_records():
    text = "\n".join([
        _record(["credential_missing_skip", {"path": "webhook_replan", "reason": "identity_credential_missing"}]),
        _record(["credential_missing_skip", {"path": "resolve", "reason": "identity_credential_missing"}]),
    ])
    assert cl.credential_skips(text) == ["webhook_replan", "resolve"]


def test_json_lines_read_the_delegation_modules_log_shape():
    # util/json-log.ts: one console.log of a JSON string, msg first.
    text = "\n".join([
        _record([json.dumps({"msg": "delegation_maintenance_skip", "reason": "credential_unverifiable"})]),
        _record([json.dumps({"msg": "delegation_status", "from": "active", "to": "access_lost",
                             "reason": "credential_unverifiable"})]),
        _record(["delegation_status not json"]),
    ])
    assert cl.json_lines(text, "delegation_maintenance_skip") == [
        {"msg": "delegation_maintenance_skip", "reason": "credential_unverifiable"}]
    assert [d["reason"] for d in cl.json_lines(text, "delegation_status")] == ["credential_unverifiable"]
    assert cl.json_lines(text, "nothing") == []


# -- the delegation grace ----------------------------------------------------------


def test_the_access_lost_instants_straddle_the_48_hour_grace():
    from datetime import datetime, timedelta, timezone
    verified = datetime(2026, 11, 10, 12, 0, tzinfo=timezone.utc)
    before, after = cl.grace_instants(verified)
    assert before == verified + timedelta(hours=47)
    assert after == verified + timedelta(hours=49)
    # Past the act-as fast path's 26 h, so the pass, not a cached read, decides.
    assert before - verified > timedelta(hours=26)


# -- summary, exit, registry -------------------------------------------------------


def test_exit_code_and_summary():
    ok = lib.StepResult("CL1", True, 0.1)
    bad = lib.StepResult("CL2", False, 0.1, "boom")
    assert cl.exit_code([ok], ["CL1"], []) == 0
    assert cl.exit_code([ok, bad], ["CL1", "CL2"], []) == 1
    assert cl.exit_code([ok], ["CL1", "CL2"], []) == 1
    assert cl.exit_code([ok], ["CL1"], ["quirks left on"]) == 1
    assert cl.summary_lines([ok], ["CL1"])[-1] == "TOTAL pass=1 skipped=0 of 1"


def test_credential_loss_is_registered_local_only_on_both_providers():
    h = reg.HARNESSES["credential-loss"]
    assert h.script == "bin/local-scenarios/credential-loss.py"
    assert (REPO / h.script).is_file()
    assert {m.provider for m in h.modes} == {"google", "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,)
        assert set(m.identities) == {"A", "B", "C"}
        assert all(slot.startswith(m.provider + ":") for slot in m.identities.values())
        assert reg.mode_runs_on(m, reg.LOCAL_TARGET)
        for live in (t for t in reg.TARGETS if not reg.is_local(t)):
            assert not reg.mode_runs_on(m, live), (m.name, live)
    assert h.parser == "colon"
    assert h.token_destructive_prefixes == ()  # local-smoke mints the cast per run
    assert tuple(h.known_labels) == cl.STEPS


def test_credential_loss_output_parses_with_its_registered_grammar():
    results = [lib.StepResult(s, True, 0.5) for s in cl.STEPS]
    text = "\n".join(cl.summary_lines(results, list(cl.STEPS)))
    parsed = reg._parse_with(reg.HARNESSES["credential-loss"].parser, text)
    assert [p.label for p in parsed] == list(cl.STEPS)
    assert all(p.status == "PASS" for p in parsed)


def test_the_suite_group_runs_the_scenario_on_every_provider():
    suites = ls.load_suites()
    group = suites["groups"]["credential-loss"]
    assert "pending" not in group
    assert group["runs"] == ["credential-loss.py --provider {provider}"]
    specs, notes = ls.suite_specs("affected", changed=["worker/src/auth/identity-store.ts"])
    assert "credential-loss.py" in [s.name for s in specs]
    assert not any(n.startswith("credential-loss:") for n in notes), notes
    # Full tier, not core.
    core, _ = ls.suite_specs("core")
    assert "credential-loss.py" not in [s.name for s in core]


def test_the_scenario_restores_every_credential_it_wipes():
    """Every wiped grant is signed in again (by its step, else by cleanup),
    so the run declares no destruction."""
    assert ls.harness_destroys(BIN / "local-scenarios" / "credential-loss.py") == ()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
