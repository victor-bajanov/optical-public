# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""LS4 (local e2e smoke, internal design notes "Local-only
scenarios"): bin/local-scenarios/lifecycle.py, the account-lifecycle scenario
no live smoke can run (it delists a cast member and needs weeks of clock),
plus the harness side of the launcher's runtime vars change
(_smoke_lib.set_local_flags) and its registry entry.

Run: uv run bin/test_local_lifecycle.py
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import sys
from datetime import datetime, timedelta, timezone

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
lc = _load("lifecycle_scenario", BIN / "local-scenarios" / "lifecycle.py")

UTC = timezone.utc


def at(text: str) -> datetime:
    return datetime.fromisoformat(text).astimezone(UTC)


@pytest.fixture
def local(monkeypatch, tmp_path):
    env = {
        "SMOKE_TARGET": "local",
        "SCHEDULER_URL": "http://127.0.0.1:21000",
        "SMOKE_LOCAL_UPSTREAM": "http://127.0.0.1:21001",
        "SMOKE_LOCAL_STATE": str(tmp_path),
        "SMOKE_LOCAL_WRANGLER_ENV": "dev",
    }
    for k in ("SMOKE_WRANGLER_ENV",):
        monkeypatch.delenv(k, raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    return env


# -- _smoke_lib.set_local_flags ------------------------------------------------


def _settings(vars_: dict[str, str]) -> dict:
    return {"success": True, "errors": [], "result": {"bindings": [
        {"type": "plain_text", "name": k, "text": v} for k, v in vars_.items()]}}


def test_set_local_flags_posts_to_the_fake_port_then_confirms_on_the_worker(local):
    calls = []

    def post(url, body):
        calls.append(("POST", url, body))
        return 200, {"ok": True, "flags": {"RETENTION_DAYS": "20"}}

    def get(url, headers):
        calls.append(("GET", url, None))
        return 200, _settings({"RETENTION_DAYS": "20", "SELF_SERVE_DELETE_ENABLED": "false"})

    out = lib.set_local_flags({"RETENTION_DAYS": "20", "SELF_SERVE_DELETE_ENABLED": None},
                              http_post=post, http_get=get, expect={"SELF_SERVE_DELETE_ENABLED": "false"})
    assert calls[0] == ("POST", "http://127.0.0.1:21001/__fake/local-vars",
                        {"set": {"RETENTION_DAYS": "20", "SELF_SERVE_DELETE_ENABLED": None}})
    assert calls[1][:2] == ("GET", "http://127.0.0.1:21000/__local/vars")
    assert out["RETENTION_DAYS"] == "20"


def test_set_local_flags_fails_closed(local):
    with pytest.raises(RuntimeError, match="invalid_flags"):
        lib.set_local_flags({"OAUTH_ISSUER": "x"}, http_post=lambda u, b: (400, {"error": "invalid_flags"}),
                            http_get=lambda u, h: (200, _settings({})))
    # The worker doesn't show the value: the restart didn't take.
    with pytest.raises(RuntimeError, match="RETENTION_DAYS"):
        lib.set_local_flags({"RETENTION_DAYS": "20"}, http_post=lambda u, b: (200, {"ok": True, "flags": {}}),
                            http_get=lambda u, h: (200, _settings({"RETENTION_DAYS": ""})))


def test_set_local_flags_refuses_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit, match="SMOKE_TARGET=local"):
        lib.set_local_flags({"X": "1"}, http_post=lambda u, b: (200, {}), http_get=lambda u, h: (200, {}))


# -- the scenario refuses every target but local ---------------------------------


def test_scenario_refuses_a_live_target(monkeypatch):
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    with pytest.raises(SystemExit, match="local"):
        lc.require_local_target()
    monkeypatch.setenv("SMOKE_TARGET", "dev")
    with pytest.raises(SystemExit, match="local"):
        lc.require_local_target()


def test_scenario_accepts_local(local):
    lc.require_local_target()


def test_flags_the_scenario_sets_and_undoes():
    on = lc.scenario_flags()
    assert on["RETENTION_DAYS"] == str(lc.RETENTION_DAYS)
    assert on["DELETED_ACCOUNT_RETENTION_DAYS"] == str(lc.PURGE_DAYS)
    assert on["SELF_SERVE_DELETE_ENABLED"] == "true"
    assert on["SYSTEM_MAIL_ENABLED"] == "true"
    assert on["SYSTEM_MAIL_FROM"].endswith("@example.test")
    # Cleanup drops every one back to the env block, the allow-list too.
    assert lc.undo_flags() == {k: None for k in (*on, "MEMBERSHIP_ALLOWLIST")}


def test_delist_keeps_everyone_but_the_delisted():
    assert lc.allowlist_without(["ga@example.test", "gc@example.test"]) == "ga@example.test,gc@example.test"
    with pytest.raises(ValueError):
        lc.allowlist_without([])


# -- the clock arithmetic ---------------------------------------------------------


def test_warn_after_days_mirrors_the_worker():
    assert lc.warn_after_days(20) == 6
    assert lc.warn_after_days(14) == 1
    assert lc.warn_after_days(3) == 1


def test_warn_plan_straddles_max_r_minus_14_for_each_and_lands_bs_warning_late_in_its_utc_day():
    l_b = at("2026-11-09T23:00:05Z")
    p = lc.warn_plan(l_b, 20)
    # B: nobody is warned an hour before B is 6 days idle.
    assert p.b_before == at("2026-11-15T22:00:05Z")
    # C's clock restarts (its own call) so that its 6-day mark falls at 22:00 UTC ...
    assert p.c_activity == at("2026-11-11T22:00:00Z")
    assert p.c_before == at("2026-11-17T21:00:00Z")   # ... C not yet warned; B warned here
    assert p.c_after == at("2026-11-17T23:00:00Z")    # C warned an hour past its 6 days
    assert p.c_activity < p.b_before < p.c_before < p.c_after
    # B's warning (at c_before) leaves room for both deletion predicates.
    lc.delete_instants(p.c_before, l_b, 20)


def test_warn_plan_refuses_a_plan_that_would_not_pin_the_boundaries():
    # R=15: warnAfter is 1 day, so C's restarted clock can't sit days before B's mark.
    with pytest.raises(AssertionError):
        lc.warn_plan(at("2026-11-09T23:00:05Z"), 15)


def test_deletion_straddles_the_utc_day_14_days_after_the_warning():
    warned = at("2026-11-17T21:00:02Z")
    last_seen = at("2026-11-09T23:00:05Z")
    before, after = lc.delete_instants(warned, last_seen, 20)
    # An hour before that UTC day B is already over R days idle: only the
    # warning rule keeps B.
    assert before == at("2026-11-30T23:00:00Z")
    assert before - last_seen > timedelta(days=20)
    # An hour into it: under 14 x 24 h since the warning, so a rolling 14 days
    # would still keep B; the UTC-day rule deletes.
    assert after == at("2026-12-01T01:00:00Z")
    assert after - warned < timedelta(days=14)


def test_deletion_instants_refuse_a_warning_that_cannot_pin_either_rule():
    last_seen = at("2026-11-09T23:00:05Z")
    with pytest.raises(AssertionError, match="idle"):   # warned too soon: not R days idle by then
        lc.delete_instants(at("2026-11-16T00:01:00Z"), last_seen, 20)
    with pytest.raises(AssertionError, match="rolling"):  # warned at 00:30: +1 h is past 14 x 24 h
        lc.delete_instants(at("2026-11-18T00:30:00Z"), last_seen, 20)


def test_purge_window_straddles_n_days_after_each_deactivation():
    deact = [at("2026-11-30T01:00:10Z"), at("2026-11-30T01:05:00Z")]
    before, after = lc.purge_instants(deact, 30)
    assert before == at("2026-12-30T00:00:10Z")
    assert after == at("2026-12-30T02:05:00Z")


def test_a_jump_never_goes_backwards():
    now = at("2026-12-01T00:00:00Z")
    with pytest.raises(AssertionError, match="backwards"):
        lc.forward_only(at("2026-11-30T00:00:00Z"), now)
    assert lc.forward_only(at("2026-12-02T00:00:00Z"), now) == at("2026-12-02T00:00:00Z")


# -- log and audit checks ----------------------------------------------------------


def _record(*messages, cron=None):
    rec = {"logs": [{"message": list(m), "level": "info", "timestamp": 0} for m in messages], "event": {}}
    if cron:
        rec["event"]["cron"] = cron
    return json.dumps(rec)


def test_delisted_skip_paths_read_from_sink_records():
    text = "\n".join([
        _record(["delisted_skip", {"path": "poll_sweep"}], ["poll_sweep", {"checked": 1}], cron="0 * * * *"),
        _record(["something else"]),
        "not json",
        _record(["delisted_skip", {"path": "calendar_feed"}]),
    ])
    assert lc.delisted_skips(text) == ["poll_sweep", "calendar_feed"]
    assert lc.delisted_skips("") == []


def test_refresh_refusals_read_from_sink_records():
    text = "\n".join([
        _record(["oauth_refresh_refused", {"reason": "not_member", "client_id": "smoke-cli"}]),
        _record(["oauth_refresh_refused", {"reason": "revoked", "client_id": "smoke-cli"}]),
        _record(["delisted_skip", {"path": "poll_sweep"}]),
    ])
    assert lc.refresh_refusals(text) == ["not_member", "revoked"]
    assert lc.refresh_refusals("") == []


@pytest.mark.parametrize("value,ok", [
    ("deleted:" + "a" * 64, True),
    ("deleted:" + "0123456789abcdef" * 4, True),
    ("deleted:" + "A" * 64, False),
    ("deleted:" + "a" * 63, False),
    ("gb@example.test", False),
    ("deleted:", False),
])
def test_pseudonym_shape(value, ok):
    assert lc.is_pseudonym(value) is ok


def test_purge_check_accounts_for_every_row():
    subjects = ["gb@example.test", "gc@example.test"]
    before = {"gb@example.test": 3, "gc@example.test": 2}
    p1, p2 = "deleted:" + "1" * 64, "deleted:" + "2" * 64
    good = {
        "users_left": 0, "named_rows": 0,
        "purged_pseudonyms": [p1, p2],
        "rows_per_pseudonym": {p1: 4, p2: 3},
        "bad_pseudonyms": [],
    }
    assert lc.check_purge(subjects, before, good) == []
    assert lc.check_purge(subjects, before, {**good, "users_left": 1})
    assert lc.check_purge(subjects, before, {**good, "named_rows": 2})
    assert lc.check_purge(subjects, before, {**good, "purged_pseudonyms": [p1]})
    assert lc.check_purge(subjects, before, {**good, "rows_per_pseudonym": {p1: 4, p2: 2}})
    assert lc.check_purge(subjects, before, {**good, "bad_pseudonyms": ["deleted:zz"]})


def test_mail_to_counts_sends_by_recipient_and_subject_prefix():
    sends = [
        {"to": ["gb@example.test"], "subject": "Your Optical data will be deleted on 30 Nov 2026"},
        {"to": ["gc@example.test"], "subject": "Your Optical data will be deleted on 30 Nov 2026"},
        {"to": ["gb@example.test"], "subject": "Your Optical data has been deleted"},
    ]
    assert lc.mail_to(sends, "GB@example.test", lc.WARNING_SUBJECT) == 1
    assert lc.mail_to(sends, "gb@example.test", lc.DELETED_SUBJECT) == 1
    assert lc.mail_to(sends, "ga@example.test", lc.WARNING_SUBJECT) == 0


def test_exit_code_and_summary():
    ok = lib.StepResult("LC1", True, 0.1)
    bad = lib.StepResult("LC2", False, 0.1, "boom")
    assert lc.exit_code([ok], ["LC1"], []) == 0
    assert lc.exit_code([ok, bad], ["LC1", "LC2"], []) == 1
    assert lc.exit_code([ok], ["LC1", "LC2"], []) == 1
    assert lc.exit_code([ok], ["LC1"], ["flags left on"]) == 1
    lines = lc.summary_lines([ok], ["LC1"])
    assert lines[-1] == "TOTAL pass=1 skipped=0 of 1"


# -- the registry entry --------------------------------------------------------------


def test_lifecycle_is_registered_local_only_on_both_providers():
    h = reg.HARNESSES["lifecycle"]
    assert h.script == "bin/local-scenarios/lifecycle.py"
    assert (REPO / h.script).is_file()
    assert {m.provider for m in h.modes} == {"google", "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,)
        assert set(m.identities) == {"A", "B", "C"}
        assert all(slot.startswith(m.provider + ":") for slot in m.identities.values())
        # Never on a deployed target; always on local.
        assert reg.mode_runs_on(m, reg.LOCAL_TARGET)
        for live in (t for t in reg.TARGETS if not reg.is_local(t)):
            assert not reg.mode_runs_on(m, live), (m.name, live)
    assert h.parser == "colon"
    assert h.token_destructive_prefixes == ()  # local-smoke mints the cast per run
    assert tuple(h.known_labels) == lc.STEPS
    assert not hasattr(reg, "LOCAL_SCENARIOS")


def test_lifecycle_output_parses_with_its_registered_grammar():
    results = [lib.StepResult(s, True, 0.5) for s in lc.STEPS]
    text = "\n".join(lc.summary_lines(results, list(lc.STEPS)))
    parsed = reg._parse_with(reg.HARNESSES["lifecycle"].parser, text)
    assert [p.label for p in parsed] == list(lc.STEPS)
    assert all(p.status == "PASS" for p in parsed)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))


# --- What the scenario declares it destroys (card N1's cleanup diff) ---------

ls = _load("local_smoke_for_lifecycle", BIN / "local-smoke.py")


def _baseline_findings(cast: dict, provider: str) -> list[str]:
    """What a green lifecycle run leaves behind (both providers, live local
    run): B and C (and, on Microsoft, the idle MSA, which retention also
    sweeps) deleted, their sessions and bearers gone."""
    gone = [cast["b"], cast["c"]] + ([cast["msa"]] if provider == "microsoft" else [])
    out = []
    for who in gone:
        out += [f"d1:calendar_sync:removed:{who}/primary", f"d1:identity_tokens:removed:{who}",
                f"d1:oauth_tokens:removed:{who}/smoke-cli/access", f"d1:oauth_tokens:removed:{who}/smoke-cli/refresh",
                f"d1:users:removed:{who}"]
    out += [f"bearer:whoami:removed:{cast['b']}/B_BEARER", f"bearer:whoami:removed:{cast['c']}/C_BEARER"]
    if provider == "microsoft":
        out.append(f"bearer:whoami:removed:{cast['msa']}/MS_MSA_BEARER")
    return out


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_lifecycle_declares_exactly_the_accounts_it_deletes(provider):
    cast = ls.Cast.load()
    patterns = ls.harness_destroys(BIN / "local-scenarios" / "lifecycle.py")
    findings = [ls.Finding(k) for k in _baseline_findings(cast.of(provider), provider)]
    leaks, expected = ls.split_expected(findings, patterns, cast, provider)
    assert leaks == [] and len(expected) == len(findings)
    # Exact: no glob anywhere, so nothing about A (or a stray) is ever excused.
    assert not any(set("*?[]") & set(p) for p in patterns), patterns
    a = cast.of(provider)["a"]
    for stray in (f"bearer:whoami:removed:{a}/A_BEARER", f"d1:users:removed:{a}",
                  f"d1:oauth_tokens:removed:{a}/smoke-cli/access", f"d1:tasks:removed:{cast.of(provider)['b']}"):
        assert ls.split_expected([ls.Finding(stray)], patterns, cast, provider)[0], stray
