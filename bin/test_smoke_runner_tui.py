#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pytest-asyncio", "textual>=0.80", "httpx>=0.27"]
# ///
"""Guards for bin/smoke-runner.py (WP4): RunnerCore's UI-free orchestration
(queue, log tee + scrub, runs.jsonl, pruning, Blocked-never-spawns,
post-run re-probe, interactive-harness handling) and the Textual App's
Pilot-level behaviour (identity pane, select+run, result-chip presentation,
advisory banner + override). Per the internal design notes'
WP4 section — TDD per repo practice: written first, red against a module
that doesn't exist yet.

Built against WP1 (_smoke_registry.py) and WP2 (_smoke_identity.py)'s REAL
code, not stubs — this suite exercises the actual compose_env/classify_run/
seed_identities/classify/scrub_secrets it composes on top of.

Every RunnerCore/App in this file is constructed with an explicit tmp_path
state_dir, an explicit environ dict, and an explicit RunnerConfig — never the
real ~/.config or ~/.local/state, and no real subprocess is ever spawned
(execute/interactive_execute/probe are always fakes).

Run: uv run bin/test_smoke_runner_tui.py
"""
from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import importlib.util
import json
import sys
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest
from textual.widgets import Checkbox, Input, RadioButton, RadioSet, SelectionList, Static

BIN = Path(__file__).resolve().parent

_spec = importlib.util.spec_from_file_location("smoke_runner", BIN / "smoke-runner.py")
assert _spec and _spec.loader, "could not load smoke-runner module"
sr = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = sr
_spec.loader.exec_module(sr)

reg = sr._smoke_registry
ident = sr._smoke_identity

# The target hosting provider "microsoft" (where every Microsoft mode runs).
MICROSOFT_TARGET = "dev"


# =============================================================================
# Fixtures / helpers


@pytest.fixture(autouse=True)
def _pin_weekday(monkeypatch):
    """poll-smoke's advisory Mon-Thu gate reads reg._today(); pin a Thursday so
    tests queueing poll-smoke don't fail Fri-Sun. Day-gate tests re-pin."""
    monkeypatch.setattr(reg, "_today", lambda: date(2024, 1, 4))  # Thursday
# =============================================================================

START = datetime(2026, 9, 1, 12, 0, 0, tzinfo=timezone.utc)  # a Tuesday


class FakeClock:
    """Deterministic, monotonically-increasing clock — every call advances by
    one second so log-filename timestamps never collide within a test."""

    def __init__(self, start: datetime = START):
        self._t = start

    def __call__(self) -> datetime:
        t = self._t
        self._t = self._t + timedelta(seconds=1)
        return t


def token(seed: str) -> str:
    """A deterministic 43-char bearer/refresh-shaped string (the exact shape
    scrub_secrets targets: worker/src/auth/tokens.ts:6-9)."""
    return (seed * 43)[:43]


def make_cfg(**overrides) -> ident.RunnerConfig:
    base = dict(
        target="dev",
        google={"a": "a@example.com", "b": "b@example.com", "c": "c@example.com"},
        google_primary="a",
        microsoft={"a": "ms@example.com"},
        microsoft_primary="a",
        microsoft_attendee="",
        poll_invitee_a_set="",
        poll_invitee_b_set="",
    )
    base.update(overrides)
    return ident.RunnerConfig(**base)


def make_environ(cfg: ident.RunnerConfig, *, include_a: bool = True,
                  include_scheduler: bool = True, **extra) -> dict[str, str]:
    env: dict[str, str] = {
        "CLOUDFLARE_API_TOKEN": "op-injected-cf-token",
        "TURNSTILE_SECRET_DEV": "op-injected-turnstile-secret",
        "PATH": "/usr/bin:/bin",
    }
    if include_a:
        env["A_BEARER"] = token("qA")
        env["A_REFRESH"] = token("rA")
        env["A_EXPECTED_EMAIL"] = cfg.google["a"]
    if include_scheduler:
        env["SCHEDULER_BEARER"] = token("qS")
        env["SCHEDULER_REFRESH_TOKEN"] = token("rS")
        env["EXPECTED_TEST_ACCOUNT"] = cfg.microsoft.get(cfg.microsoft_primary, "")
    env.update(extra)
    return env


def make_environ_both_casts(cfg: ident.RunnerConfig, **extra) -> tuple[dict[str, str], dict[str, str]]:
    """Every letter of BOTH casts seeded (google:a/b/c via A_/B_/C_*,
    microsoft:a/b/c via MS_A_/MS_B_/MS_C_*) plus the SCHEDULER_* triple —
    returns (environ, email_by_bearer) so the caller can hand the second to
    make_probe. The shape a mixed campaign shell actually has."""
    env = make_environ(cfg, include_a=False, **extra)
    by_bearer: dict[str, str] = {env["SCHEDULER_BEARER"]: cfg.microsoft.get(cfg.microsoft_primary, "")}
    for L in ("a", "b", "c"):
        U = L.upper()
        if L in cfg.google:
            env[f"{U}_BEARER"] = token(f"q{U}"); env[f"{U}_REFRESH"] = token(f"r{U}")
            env[f"{U}_EXPECTED_EMAIL"] = cfg.google[L]
            by_bearer[env[f"{U}_BEARER"]] = cfg.google[L]
        if L in cfg.microsoft:
            env[f"MS_{U}_BEARER"] = token(f"mq{U}"); env[f"MS_{U}_REFRESH"] = token(f"mr{U}")
            env[f"MS_{U}_EXPECTED_EMAIL"] = cfg.microsoft[L]
            by_bearer[env[f"MS_{U}_BEARER"]] = cfg.microsoft[L]
    return env, by_bearer


def make_probe(email_by_bearer: dict[str, str], status: int = 200):
    """A fake probe_whoami: returns `status` with the email registered for
    the presented bearer (empty string if unregistered, which classify()
    will read as WRONG_ACCOUNT — never a crash)."""
    calls: list[tuple[str, str]] = []

    def probe(url: str, bearer: str, timeout: float = 10.0) -> ident.ProbeResult:
        calls.append((url, bearer))
        return ident.ProbeResult(status=status, body={"email": email_by_bearer.get(bearer, "")})

    probe.calls = calls  # type: ignore[attr-defined]
    return probe



@pytest.fixture
def dev_google_only(monkeypatch):
    """dev with provider "microsoft" switched off, so the drawer/M3 tests can
    pin how a Google-only current target renders a Microsoft mode whatever
    the real dev hosts."""
    monkeypatch.setitem(reg.TARGETS, "dev",
                        dataclasses.replace(reg.TARGETS["dev"], providers=("google",)))


@pytest.fixture
def staging_target(monkeypatch) -> str:
    """A second, Google-only target with its own host and wrangler env —
    for retarget/badge/secret tests that need somewhere other than dev to go."""
    monkeypatch.setitem(reg.TARGETS, "staging", reg.Target(
        name="staging",
        scheduler_url="https://weekly-scheduling-assistant-staging.example.workers.dev",
        db_id=reg._smoke_lib.DEV_DB_ID,
        wrangler_env="staging",
        providers=("google",),
    ))
    return "staging"


def interactive_poll_smoke(monkeypatch) -> None:
    """Re-flag poll-smoke as interactive=True for one test (the spawn-failure
    path). The registered interactive harnesses are identity-smoke and
    delegation-smoke; their summary-file path is pinned by the
    test_run_next_interactive_* tests above."""
    monkeypatch.setitem(reg.HARNESSES, "poll-smoke",
                        dataclasses.replace(reg.HARNESSES["poll-smoke"], interactive=True))


def fail_execute(argv, env, cwd, line_sink):
    raise AssertionError(f"execute should not have been called: {argv!r}")


def fail_interactive_execute(argv, env, cwd):
    raise AssertionError(f"interactive_execute should not have been called: {argv!r}")


def fail_remint_execute(argv, env, cwd):
    raise AssertionError(f"remint_execute should not have been called: {argv!r}")


def make_core(tmp_path: Path, *, execute=fail_execute, interactive_execute=fail_interactive_execute,
              clock=None, environ=None, cfg=None, probe=None, log_prune_n=200,
              config_path=None, remint_execute=fail_remint_execute) -> "sr.RunnerCore":
    cfg = cfg if cfg is not None else make_cfg()
    environ = environ if environ is not None else make_environ(cfg)
    probe = probe if probe is not None else make_probe({})
    # Always an explicit tmp config_path (never the real ~/.config default) —
    # and pre-write `cfg` to it, so that RunnerCore.rescan() (which reloads
    # from this path) reproduces the exact cfg this call constructed unless
    # a test deliberately edits the file afterward (the settings-round
    # tests do exactly that).
    config_path = config_path if config_path is not None else tmp_path / "config.toml"
    ident.save_config(cfg, config_path)
    return sr.RunnerCore(
        execute=execute,
        interactive_execute=interactive_execute,
        state_dir=tmp_path / "state",
        clock=clock or FakeClock(),
        environ=environ,
        cfg=cfg,
        config_path=config_path,
        probe=probe,
        log_prune_n=log_prune_n,
        remint_execute=remint_execute,
    )


async def wait_until(predicate, timeout: float = 5.0, interval: float = 0.02) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError("timed out waiting for condition")


def screen_up(app, cls) -> bool:
    """`cls` is the active screen AND it has mounted. push_screen puts the
    screen on the stack at once but composes and mounts it on a later
    message-loop turn, so isinstance alone can be true while the screen
    has no widgets yet (its text reads "" and a key can arrive before its
    bindings matter). Wait on this, never on isinstance alone."""
    screen = app.screen
    return isinstance(screen, cls) and screen.is_mounted


def identity_pane_text(app) -> str:
    """The identity pane is a container of per-row Static widgets (round 5:
    no longer a DataTable — row classes are how M's colour-semantics test
    picks a row apart), joined for simple substring assertions."""
    rows = list(app.query("#identity-rows .identity-row"))
    return " | ".join(str(r.content) for r in rows)


def identity_row(app, slot: str):
    return app.query_one(f"#{sr._slot_widget_id(slot)}", Static)


# =============================================================================
# RunnerCore — pure orchestration, no Textual
# =============================================================================


def test_default_execute_streams_lines_and_returns_exit_code():
    lines: list[str] = []
    code = sr.default_execute(
        [sys.executable, "-c", "print('alpha'); print('beta')"],
        {}, str(BIN.parent), lines.append,
    )
    assert code == 0
    assert lines == ["alpha", "beta"]


def test_run_next_produces_scrubbed_log_and_runs_jsonl_record(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    leaked = token("LEAK")

    def fake_execute(argv, env, cwd, line_sink):
        assert argv[:3] == ("uv", "run", "bin/config-smoke.py")
        assert env["A_BEARER"] == environ["A_BEARER"]
        assert cwd == str(BIN.parent)
        line_sink(f"leaked token {leaked} in this line")
        line_sink("C1 PASS")
        line_sink("C7 PASS — plan weights churn=400; curve took effect")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed = core.run_next()

    assert completed.blocked_reason is None
    assert completed.exit_code == 0
    assert completed.outcome.status == "PASS"
    assert [lv.label for lv in completed.outcome.levels] == ["C1", "C7"]

    assert completed.log_path is not None
    assert completed.log_path.parent == tmp_path / "state" / "logs"
    content = completed.log_path.read_text(encoding="utf-8")
    assert leaked not in content
    assert "[REDACTED-TOKEN]" in content
    assert "C1 PASS" in content

    runs_jsonl = tmp_path / "state" / "runs.jsonl"
    records = [json.loads(line) for line in runs_jsonl.read_text(encoding="utf-8").splitlines()]
    assert len(records) == 1
    rec = records[0]
    assert rec["harness"] == "config-smoke"
    assert rec["mode"] == "default"
    assert rec["target"] == "dev"
    assert rec["exit_code"] == 0
    assert rec["status"] == "PASS"
    assert rec["log_path"] == str(completed.log_path)
    assert rec["levels_detail"] == [
        {"label": "C1", "status": "PASS", "notes": ""},
        {"label": "C7", "status": "PASS", "notes": "plan weights churn=400; curve took effect"},
    ]
    assert rec["duration_s"] >= 0


def test_run_next_log_filename_shape(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    clock = FakeClock(datetime(2026, 3, 4, 5, 6, 7, tzinfo=timezone.utc))
    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, clock=clock,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.log_path.name == "20260304T050607Z-config-smoke.log"


def test_run_next_log_filename_includes_mode_suffix_for_non_default_mode(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="regression-smoke", mode="google", target="dev"))
    completed = core.run_next()
    assert completed.log_path.name.endswith("-regression-smoke-google.log")


def test_run_next_strict_sequential_execution(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    events: list[str] = []
    in_progress = {"n": 0}
    max_concurrent = {"n": 0}

    def fake_execute(argv, env, cwd, line_sink):
        events.append(f"start:{argv[2]}")
        in_progress["n"] += 1
        max_concurrent["n"] = max(max_concurrent["n"], in_progress["n"])
        line_sink("ALL PASS")
        in_progress["n"] -= 1
        events.append(f"end:{argv[2]}")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    core.enqueue(sr.QueuedRun(harness="feed-smoke", mode="default", target="dev"))

    core.run_next()
    core.run_next()

    assert max_concurrent["n"] == 1
    assert events == [
        "start:bin/config-smoke.py", "end:bin/config-smoke.py",
        "start:bin/feed-smoke.py", "end:bin/feed-smoke.py",
    ]


def test_run_next_prunes_logs_to_injected_n(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, log_prune_n=2,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    log_paths = []
    for _ in range(3):
        core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
        log_paths.append(core.run_next().log_path)

    logs_dir = tmp_path / "state" / "logs"
    remaining = sorted(p.name for p in logs_dir.glob("*.log"))
    assert len(remaining) == 2
    assert log_paths[0].name not in remaining
    assert log_paths[1].name in remaining
    assert log_paths[2].name in remaining


def test_run_next_blocked_run_never_spawns_and_is_not_recorded(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_a=False)  # no A_* -> google:a unseeded
    core = make_core(tmp_path, execute=fail_execute, environ=environ, cfg=cfg,
                      probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed = core.run_next()

    assert completed.outcome is None
    assert completed.exit_code is None
    assert completed.log_path is None
    assert "google:a" in completed.blocked_reason
    assert "mu-smoke-login.py" in completed.blocked_reason  # copy-ready login command

    assert not (tmp_path / "state" / "logs").exists() or not list((tmp_path / "state" / "logs").glob("*"))
    assert not (tmp_path / "state" / "runs.jsonl").exists()


def test_run_next_blocked_missing_d1_secret(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    del environ["CLOUDFLARE_API_TOKEN"]
    core = make_core(tmp_path, execute=fail_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="engine-smoke", mode="auto", target="dev"))
    completed = core.run_next()
    assert completed.outcome is None
    assert "CLOUDFLARE_API_TOKEN" in completed.blocked_reason


def test_run_next_reprobes_identities_after_run(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)  # only google:a seeded

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    probe = make_probe({environ["A_BEARER"]: cfg.google["a"]})
    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=probe)
    assert core.identity_statuses == {}  # not probed at construction time

    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    core.run_next()

    assert probe.calls == [(reg.TARGETS["dev"].scheduler_url, environ["A_BEARER"])]
    status = core.identity_statuses["google:a"]
    assert status.state == ident.IdentityState.VALID
    assert "expiry unknown" in status.detail


def identity_environ(cfg: ident.RunnerConfig) -> dict[str, str]:
    """A and B (google) seeded — identity-smoke's cast."""
    env = make_environ(cfg)
    env["B_BEARER"] = token("qB")
    env["B_REFRESH"] = token("rB")
    env["B_EXPECTED_EMAIL"] = cfg.google["b"]
    return env


IDENTITY_SUMMARY_PASS = "\n".join([
    "  I1: PASS  (1.0s)", "  I2: PASS  (1.0s)", "  I3: PASS  (1.0s)", "  I4: PASS  (1.0s)",
    "  I5: PASS  (1.0s)", "  I6: PASS  (1.0s)", "  I7: PASS  (0.2s)  SKIP: mail-read flag off",
    "  I8: PASS  (1.0s)", "TOTAL pass=7 skipped=1 of 8",
]) + "\n"


def test_run_next_interactive_harness_classifies_its_summary_file(tmp_path):
    # R1: the interactive child gets SMOKE_SUMMARY_PATH (under state/logs),
    # writes its summary there, and the runner classifies that text like any
    # captured stream — the file is the run's log.
    cfg = make_cfg()
    environ = identity_environ(cfg)
    seen = {}

    def fake_interactive_execute(argv, env, cwd):
        seen["path"] = Path(env["SMOKE_SUMMARY_PATH"])
        assert argv[:3] == ("uv", "run", "bin/identity-smoke.py")
        seen["path"].write_text(IDENTITY_SUMMARY_PASS + f"leaked {token('LEAK')}\n", encoding="utf-8")
        return 0

    core = make_core(tmp_path, execute=fail_execute, interactive_execute=fake_interactive_execute,
                      environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode="default", target="dev"))
    completed = core.run_next()

    assert seen["path"].parent == tmp_path / "state" / "logs"
    assert completed.log_path == seen["path"]
    assert completed.outcome.status == "PARTIAL"  # I7 skipped
    assert {lv.label: lv.status for lv in completed.outcome.levels}["I7"] == "SKIP"
    content = completed.log_path.read_text(encoding="utf-8")
    assert token("LEAK") not in content  # scrubbed like a captured log
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["log_path"] == str(seen["path"])
    assert rec["status"] == "PARTIAL"


def test_run_next_interactive_harness_without_a_summary_file_is_never_pass(tmp_path):
    cfg = make_cfg()
    environ = identity_environ(cfg)

    def fake_interactive_execute(argv, env, cwd):
        return 0

    core = make_core(tmp_path, execute=fail_execute, interactive_execute=fake_interactive_execute,
                      environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.outcome.status == "SUSPECT"
    assert "no summary file" in completed.outcome.detail
    assert "see log" not in completed.outcome.detail  # there is no log to see
    assert completed.log_path is None


def test_run_next_interactive_harness_failing_without_a_summary_file_points_at_the_terminal(tmp_path):
    cfg = make_cfg()
    environ = identity_environ(cfg)
    core = make_core(tmp_path, execute=fail_execute, interactive_execute=lambda argv, env, cwd: 2,
                      environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.outcome.status == "FAIL"
    assert "see log" not in completed.outcome.detail
    assert "terminal" in completed.outcome.detail and "exit code 2" in completed.outcome.detail


def test_run_next_interactive_harness_fail_keeps_its_levels(tmp_path):
    cfg = make_cfg()
    environ = identity_environ(cfg)

    def fake_interactive_execute(argv, env, cwd):
        Path(env["SMOKE_SUMMARY_PATH"]).write_text(
            "  I1: PASS  (1.0s)\n  I2: FAIL  (1.0s)  boom\nnot run: I3\nTOTAL pass=1 skipped=0 of 3\n",
            encoding="utf-8")
        return 1

    core = make_core(tmp_path, execute=fail_execute, interactive_execute=fake_interactive_execute,
                      environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.outcome.status == "FAIL"
    assert [lv.label for lv in completed.outcome.levels] == ["I1", "I2"]


def test_run_next_interactive_summary_path_is_not_inherited_from_the_shell(tmp_path):
    # A stale SMOKE_SUMMARY_PATH in the runner's own environment is scrubbed
    # (SMOKE_* is a smoke var) and replaced by this run's path.
    cfg = make_cfg()
    environ = identity_environ(cfg)
    environ["SMOKE_SUMMARY_PATH"] = "/tmp/stale-summary.log"
    seen = {}

    def fake_interactive_execute(argv, env, cwd):
        seen["path"] = env["SMOKE_SUMMARY_PATH"]
        return 0

    core = make_core(tmp_path, execute=fail_execute, interactive_execute=fake_interactive_execute,
                      environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode="default", target="dev"))
    core.run_next()
    assert seen["path"] != "/tmp/stale-summary.log"
    assert Path(seen["path"]).parent == tmp_path / "state" / "logs"


def test_run_next_passes_mode_levels_and_extra_args_to_classification(tmp_path):
    # R3: a multiuser subset run is classified against ITS levels, not the
    # registry default.
    cfg = make_cfg()
    environ = identity_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        for line in ("  M7: PASS  (1.0s)  ", "TOTAL 1/1"):
            line_sink(line)
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("7",)))
    assert core.run_next().outcome.status == "PASS"


def test_run_next_appends_extra_args_to_argv(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    seen = {}

    def fake_execute(argv, env, cwd, line_sink):
        seen["argv"] = argv
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="reset-smoke-env", mode="google", target="dev",
                              extra_args=("--dry-run",)))
    completed = core.run_next()
    assert seen["argv"][-1] == "--dry-run"
    # R5: a dry run with no "would seed" line proves nothing — never PASS.
    assert completed.outcome.status == "SUSPECT"


def test_run_next_reset_dry_run_is_recorded_as_dry_run_with_its_flags(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("would seed 80 events (16/week × 5 weeks)")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="reset-smoke-env", mode="google", target="dev",
                              extra_args=("--clear-all", "--dry-run")))
    completed = core.run_next()
    assert completed.outcome.status == "DRY_RUN"
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["status"] == "DRY_RUN"
    assert rec["extra_args"] == ["--clear-all", "--dry-run"]


def test_run_next_reset_live_run_needs_its_seeded_line(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("seeded 80 events across 2026-09-07 → 2026-10-05")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="reset-smoke-env", mode="google", target="dev"))
    assert core.run_next().outcome.status == "PASS"
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["extra_args"] == []


def test_rescan_reseeds_from_environ(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_a=False)
    core = make_core(tmp_path, environ=environ, cfg=cfg)
    assert "google:a" not in core.identities

    core.environ["A_BEARER"] = token("qA")
    core.environ["A_REFRESH"] = token("rA")
    core.environ["A_EXPECTED_EMAIL"] = cfg.google["a"]
    report = core.rescan()
    assert "google:a" in core.identities
    assert "google:a" in report.identities


# =============================================================================
# Pilot / App tests
# =============================================================================


@pytest.mark.asyncio
async def test_app_boot_shows_seeded_identity_states(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    probe = make_probe({
        environ["A_BEARER"]: cfg.google["a"],
        environ["SCHEDULER_BEARER"]: cfg.microsoft["a"],
    })
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "VALID" in identity_pane_text(app))
        rows_text = identity_pane_text(app)
        assert "google:a" in rows_text
        assert cfg.google["a"] in rows_text
        assert "VALID" in rows_text
        # microsoft:primary is no longer a row — the SCHEDULER_* triple
        # classifies onto the concrete letter it matched (microsoft:a).
        assert "microsoft:a" in rows_text
        assert "microsoft:primary" not in rows_text
        # google:b/google:c are in the config cast but never seeded -> ABSENT
        assert "google:b" in rows_text
        assert "ABSENT" in rows_text


@pytest.mark.asyncio
async def test_identity_pane_lists_six_letter_slots_no_primary_sentinel(tmp_path):
    """WP1.5 task 1: the identity pane lists a row per configured letter
    slot on BOTH providers — no more single collapsed "microsoft:primary"
    row — plus an informational microsoft.attendee row (email-only, never
    logs in)."""
    cfg = make_cfg(
        google={"a": "a@example.com", "b": "b@example.com", "c": "c@example.com"},
        microsoft={"a": "msa@example.com", "b": "msb@example.com", "c": "msc@example.com"},
        microsoft_primary="a",
        microsoft_attendee="attendee@example.com",
    )
    environ = make_environ(cfg, include_scheduler=False)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        rows_text = identity_pane_text(app)
        for slot in ("google:a", "google:b", "google:c", "microsoft:a", "microsoft:b", "microsoft:c"):
            assert slot in rows_text
        assert "microsoft:primary" not in rows_text
        assert "microsoft.attendee" in rows_text
        assert "attendee@example.com" in rows_text
        assert "N/A" in rows_text
        assert "never logs in" in rows_text


@pytest.mark.asyncio
async def test_select_harness_and_run_renders_pass_chip(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("C1 PASS")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: len(calls) == 1 and not app._worker_active)
        await pilot.pause()

        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        row = rows[0]
        assert "status-pass" in row.classes
        text = str(row.content)
        assert "✓" in text
        assert "C1" in text


@pytest.mark.asyncio
async def test_all_skipped_and_suspect_presentation_via_widget_classes(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()

        run1 = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
        await app._mount_queued_row(run1)
        app._handle_completed(sr.CompletedRun(
            queued=run1,
            outcome=reg.RunOutcome("ALL_SKIPPED", (), "harness reported all-skipped (exit 2) — not a pass"),
            blocked_reason=None, advisory=False, exit_code=2, log_path=None, duration_s=1.0, started_at=START,
        ))

        run2 = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
        await app._mount_queued_row(run2)
        app._handle_completed(sr.CompletedRun(
            queued=run2,
            outcome=reg.RunOutcome("SUSPECT", (), "parsed output disagrees with exit code"),
            blocked_reason=None, advisory=False, exit_code=0, log_path=None, duration_s=1.0, started_at=START,
        ))

        rows = list(app.query(".run-result"))
        skip_rows = [r for r in rows if "status-all-skipped" in r.classes]
        suspect_rows = [r for r in rows if "status-suspect" in r.classes]
        assert len(skip_rows) == 1
        assert len(suspect_rows) == 1
        assert "PASS" not in "status-all-skipped"  # sanity: distinct class name
        assert "ALL-SKIPPED" in str(skip_rows[0].content)
        assert "?" in str(suspect_rows[0].content)
        # SUSPECT must never render with the pass class (magenta, not green)
        assert "status-pass" not in suspect_rows[0].classes
        assert "status-pass" not in skip_rows[0].classes


@pytest.mark.asyncio
async def test_blocked_run_renders_blocked_class_with_reason(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_a=False)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        # the run completes Blocked; the sign-in is offered when the queue
        # drains, and declining leaves it Blocked
        await wait_until(lambda: screen_up(app, sr.SignInOfferModal))
        await pilot.press("n")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        assert "status-blocked" in rows[0].classes
        assert "google:a" in str(rows[0].content)


@pytest.mark.asyncio
async def test_advisory_banner_shown_and_override_runs_it(tmp_path, monkeypatch):
    monkeypatch.setattr(reg, "_today", lambda: date(2024, 1, 6))  # Saturday
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["poll-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert calls == []  # the day-gate Blocked run never spawned
        banner = app.query_one("#advisory-banner")
        assert "hidden" not in banner.classes
        banner_text = str(banner.content)
        assert "override" in banner_text

        await pilot.press("o")
        await wait_until(lambda: len(calls) == 1)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert len(calls) == 1
        banner_after = app.query_one("#advisory-banner")
        assert "hidden" in banner_after.classes

        rows = list(app.query(".run-result"))
        assert any("status-pass" in r.classes for r in rows)


# =============================================================================
# WP1 round 2 (bda3a3f): typed Blocked.advisory, compose_env extra_args,
# classify_run output_unavailable — RunnerCore-level pins.
# =============================================================================


def test_completed_run_advisory_true_only_for_the_day_gate(tmp_path, monkeypatch):
    monkeypatch.setattr(reg, "_today", lambda: date(2024, 1, 6))  # Saturday
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="poll-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.outcome is None
    assert completed.advisory is True

    core2 = make_core(tmp_path, environ=make_environ(cfg, include_a=False), cfg=cfg, probe=make_probe({}))
    core2.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed2 = core2.run_next()
    assert completed2.outcome is None
    assert completed2.advisory is False


def test_completed_run_advisory_false_for_a_successful_run(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed = core.run_next()
    assert completed.advisory is False


# =============================================================================
# Queue reorder (design doc: "visible and reorderable before start")
# =============================================================================


@pytest.mark.asyncio
async def test_queue_reorder_before_start_swaps_core_queue_and_visible_rows(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "feed-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()

        # Enqueue two runs directly (bypassing action_run_selected, which
        # would also start the worker — reordering is only meaningful/
        # supported before the worker starts draining, see _move_queue_item).
        run_a = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
        run_b = sr.QueuedRun(harness="feed-smoke", mode="default", target="dev")
        id_a = await app._mount_queued_row(run_a)
        core.enqueue(run_a)
        id_b = await app._mount_queued_row(run_b)
        core.enqueue(run_b)
        assert [r.harness for r in core.queue] == ["config-smoke", "feed-smoke"]
        assert not app._worker_active

        row_b = app.query_one(f"#{id_b}", Static)
        row_b.focus()
        await pilot.pause()
        await pilot.press("[")  # move the focused (second) row up one slot
        await pilot.pause()

        assert [r.harness for r in core.queue] == ["feed-smoke", "config-smoke"]
        results = app.query_one("#results")
        assert [w.id for w in results.children] == [id_b, id_a]

        # Moving the now-first row further up is a no-op (nothing above it).
        await pilot.press("[")
        await pilot.pause()
        assert [r.harness for r in core.queue] == ["feed-smoke", "config-smoke"]

        # "]" moves it back down.
        await pilot.press("]")
        await pilot.pause()
        assert [r.harness for r in core.queue] == ["config-smoke", "feed-smoke"]
        assert [w.id for w in results.children] == [id_a, id_b]


@pytest.mark.asyncio
async def test_queue_reorder_is_a_noop_once_worker_is_active(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "feed-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        run_a = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
        run_b = sr.QueuedRun(harness="feed-smoke", mode="default", target="dev")
        id_a = await app._mount_queued_row(run_a)
        core.enqueue(run_a)
        id_b = await app._mount_queued_row(run_b)
        core.enqueue(run_b)

        row_b = app.query_one(f"#{id_b}", Static)
        row_b.focus()
        await pilot.pause()

        app._worker_active = True  # simulate: the queue is currently draining
        await pilot.press("[")  # must not raise, must not touch a draining queue
        await pilot.pause()

        assert [r.harness for r in core.queue] == ["config-smoke", "feed-smoke"]
        results = app.query_one("#results")
        assert [w.id for w in results.children] == [id_a, id_b]


# =============================================================================
# Log viewer: search, follow-tail, jump-to-first-FAIL (design doc promises
# all three — bda3a3f review round: documented no-ops don't satisfy it).
# =============================================================================


@pytest.mark.asyncio
async def test_log_viewer_search_finds_and_highlights_the_match(tmp_path):
    log_path = tmp_path / "sample.log"
    log_path.write_text("L1 PASS\nspecial-marker-XYZ here\nL2 PASS\n", encoding="utf-8")
    core = make_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await app.push_screen(sr.LogViewerScreen(log_path, "t"))
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, sr.LogViewerScreen)

        await pilot.press("/")
        await pilot.pause()
        search = screen.query_one("#log-search", Input)
        assert "hidden" not in search.classes
        assert search.has_focus

        for ch in "special-marker-XYZ":
            await pilot.press(ch)
        await pilot.press("enter")
        await pilot.pause()

        assert screen._matches == [1]
        assert screen._match_idx == 0
        assert "hidden" in search.classes  # closes itself on submit

        body = screen.query_one("#log-body", Static)
        # N3: styling is a rich.text.Text style SPAN, not a markup string —
        # no per-line markup cost for the common (unstyled) case.
        assert any(style == "reverse" for _start, _end, style in body.content.spans)
        assert "special-marker-XYZ" in str(body.content)


@pytest.mark.asyncio
async def test_log_viewer_next_match_steps_through_multiple_hits(tmp_path):
    log_path = tmp_path / "sample.log"
    log_path.write_text("needle one\nplain\nneedle two\nplain\nneedle three\n", encoding="utf-8")
    core = make_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await app.push_screen(sr.LogViewerScreen(log_path, "t"))
        await pilot.pause()
        screen = app.screen

        await pilot.press("/")
        for ch in "needle":
            await pilot.press(ch)
        await pilot.press("enter")
        await pilot.pause()
        assert screen._matches == [0, 2, 4]
        assert screen._match_idx == 0

        await pilot.press("n")
        await pilot.pause()
        assert screen._match_idx == 1

        await pilot.press("n")
        await pilot.pause()
        assert screen._match_idx == 2

        await pilot.press("n")  # wraps back to the first match
        await pilot.pause()
        assert screen._match_idx == 0

        await pilot.press("N")
        await pilot.pause()
        assert screen._match_idx == 2


@pytest.mark.asyncio
async def test_log_viewer_follow_tail_picks_up_appended_lines(tmp_path):
    log_path = tmp_path / "live.log"
    log_path.write_text("L1 PASS\n", encoding="utf-8")
    core = make_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await app.push_screen(sr.LogViewerScreen(log_path, "t", follow=True))
        await pilot.pause()
        screen = app.screen
        assert screen._lines == ["L1 PASS"]

        with log_path.open("a", encoding="utf-8") as f:
            f.write("L2 PASS\nL3 FAIL\n")
        # The test calls the polling method directly rather than waiting on
        # the wall-clock timer that wires it in production (on_mount) — see
        # poll_for_new_lines's docstring.
        appended = screen.poll_for_new_lines()
        await pilot.pause()

        assert appended == 2
        assert screen._lines == ["L1 PASS", "L2 PASS", "L3 FAIL"]
        body = screen.query_one("#log-body", Static)
        assert "L2 PASS" in str(body.content)
        assert any(style == "red" for _start, _end, style in body.content.spans)  # the FAIL line is tinted

        # A second poll with nothing new appended is a true no-op.
        assert screen.poll_for_new_lines() == 0


@pytest.mark.asyncio
async def test_log_viewer_jump_first_fail_scrolls_to_it(tmp_path):
    lines = [f"L{i} PASS" for i in range(60)] + ["L60 FAIL"] + [f"L{i} PASS" for i in range(61, 100)]
    log_path = tmp_path / "big.log"
    log_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    core = make_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await app.push_screen(sr.LogViewerScreen(log_path, "t"))
        await pilot.pause()
        screen = app.screen

        await pilot.press("f")
        await pilot.pause()

        scroll = screen.query_one("#log-scroll")
        assert scroll.scroll_y == 60


# =============================================================================
# Mode/level drawer (design doc: "Harness pane: checkbox selection;
# per-harness mode/level pickers in a drawer (enter)" — round-3 gap).
# =============================================================================


@pytest.mark.asyncio
async def test_drawer_meeting_smoke_modes_and_level_universe_switches_with_mode(tmp_path, dev_google_only):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["meeting-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()

        screen = app.screen
        assert isinstance(screen, sr.HarnessDrawerScreen)

        radios = list(screen.query("RadioButton"))
        labels = [str(r.label) for r in radios]
        # meeting-smoke now has four modes: 2-account/3-account (google) and
        # microsoft-2-account/microsoft-3-account — the microsoft pair is
        # disabled on target=dev (make_cfg's default) when dev doesn't host
        # provider "microsoft" (Target.providers; dev_google_only), the same
        # way a wrong-target mode is disabled.
        assert len(radios) == 4
        assert any("2-account" in lbl and "microsoft" not in lbl for lbl in labels)
        assert any("3-account" in lbl and "microsoft" not in lbl for lbl in labels)
        ms2 = next(lbl for lbl in labels if "microsoft-2-account" in lbl)
        ms3 = next(lbl for lbl in labels if "microsoft-3-account" in lbl)
        assert "disabled" in ms2 and "disabled" in ms3

        # default mode is meeting-smoke's first mode (2-account) -> its own
        # levels, all pre-checked (2-account has no default_levels override).
        for lvl in ("2A", "2B", "2C", "2D", "2E", "2F"):
            assert screen.query_one(f"#drawer-level-{lvl}", Checkbox).value is True
        with pytest.raises(Exception):
            screen.query_one("#drawer-level-M1", Checkbox)

        await pilot.click("#drawer-mode-3-account")
        await pilot.pause()

        # switching mode live-resets the level universe to 3-account's own
        for lvl in ("M1", "M2", "M3"):
            assert screen.query_one(f"#drawer-level-{lvl}", Checkbox).value is True
        with pytest.raises(Exception):
            screen.query_one("#drawer-level-2A", Checkbox)


@pytest.mark.asyncio
async def test_drawer_shows_harness_and_mode_advisories_as_info_lines(tmp_path):
    """WP1.5 task 5/6: Harness.advisories (rendered nowhere before this)
    and the currently-selected Mode.advisories both show as info lines in
    the drawer — and the info lines live-update when the mode radio
    switches (meeting-smoke's microsoft-* modes carry their own "needs a
    work tenant" advisory that 2-account/3-account don't)."""
    cfg = make_cfg(target=MICROSOFT_TARGET)  # hosts microsoft too, so the mode isn't disabled
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["meeting-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, sr.HarnessDrawerScreen)

        def advisories_text() -> str:
            return " | ".join(str(lbl.content) for lbl in screen.query("#drawer-advisories Label"))

        # 2-account (the default mode) carries no Mode.advisories of its own.
        assert "work tenant" not in advisories_text()

        await pilot.click("#drawer-mode-microsoft-2-account")
        await pilot.pause()
        assert "work tenant" in advisories_text()


@pytest.mark.asyncio
async def test_drawer_shows_harness_level_advisories(tmp_path):
    """Harness-level advisories (multiuser-smoke's reset recommendation and
    M7 re-mint prose) render in the drawer regardless of which mode is
    selected — distinct from the per-mode Mode.advisories."""
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, sr.HarnessDrawerScreen)
        text = " | ".join(str(lbl.content) for lbl in screen.query("#drawer-advisories Label"))
        assert "reset recommended" in text
        assert "M7 offboard" in text


@pytest.mark.asyncio
async def test_drawer_engine_smoke_phase_radio_with_no_levels(tmp_path, dev_google_only):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()

        screen = app.screen
        assert isinstance(screen, sr.HarnessDrawerScreen)

        radios = list(screen.query("RadioButton"))
        labels = {str(r.label) for r in radios}
        assert len(radios) == 3
        for mode in ("auto", "fanout", "microsoft"):
            assert any(mode in lbl for lbl in labels)
        # a Google-only dev doesn't host microsoft — the microsoft mode is
        # rendered disabled, with the reason, at target dev
        ms_radio = screen.query_one("#drawer-mode-microsoft", RadioButton)
        assert ms_radio.disabled
        assert "disabled" in str(ms_radio.label)

        levels_container = screen.query_one("#drawer-levels")
        assert list(levels_container.children) == []


@pytest.mark.asyncio
async def test_drawer_deselecting_a_level_enqueues_the_explicit_tuple(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("ALL PASS")
        line_sink("TOTAL 1/1 wall=0.1s")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")  # open drawer
        await pilot.pause()

        screen = app.screen
        cb7 = screen.query_one("#drawer-level-7", Checkbox)
        assert cb7.value is True  # "7" is in default_levels
        # Toggle directly rather than via pilot.click: regression-smoke's
        # drawer has 10 level checkboxes and can run off the default 24-row
        # headless terminal, which pilot.click refuses to target
        # (OutOfBounds) — setting the reactive value is what a click would
        # ultimately do anyway.
        cb7.value = False
        await pilot.pause()
        assert cb7.value is False

        await pilot.press("enter")  # apply (screen-level priority binding)
        await pilot.pause()

        sel = app._harness_selection["regression-smoke"]
        assert sel.mode == "google"
        assert sel.levels == ("1", "2", "3", "4", "5.1", "5.2", "6", "8")
        # persisted selection is reflected on the harness row's own label
        assert any("levels:1,2,3,4,5.1,5.2,6,8" in opt_label for opt_label, _value in app._harness_options())

        # Select the harness directly via the widget API rather than a
        # 'space' keypress: _refresh_harness_options() (fired by the drawer
        # closing) rebuilds the option list and can leave the highlighted
        # index in a state a keypress can't reliably rely on.
        sl2 = app.query_one("#harness-list", SelectionList)
        sl2.select("regression-smoke")
        await pilot.pause()
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active and len(calls) == 1)
        await pilot.pause()

        assert len(calls) == 1
        argv = calls[0]
        assert "--levels" in argv
        assert argv[argv.index("--levels") + 1] == "1,2,3,4,5.1,5.2,6,8"


@pytest.mark.asyncio
async def test_drawer_selection_equal_to_default_enqueues_levels_none(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("ALL PASS")
        line_sink("TOTAL 1/1 wall=0.1s")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")  # open drawer
        await pilot.pause()
        await pilot.press("enter")  # apply, unchanged -> matches the default set
        await pilot.pause()

        sel = app._harness_selection["regression-smoke"]
        assert sel.mode == "google"
        assert sel.levels is None

        sl2 = app.query_one("#harness-list", SelectionList)
        sl2.select("regression-smoke")  # see the previous test's comment on why not 'space'
        await pilot.pause()
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active and len(calls) == 1)
        await pilot.pause()

        assert len(calls) == 1
        assert "--levels" not in calls[0]


@pytest.mark.asyncio
async def test_drawer_mode_incompatible_with_current_target_is_disabled(tmp_path, dev_google_only):
    cfg = make_cfg()  # cfg.target defaults to "dev"
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app.core.cfg.target == "dev"
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()

        screen = app.screen
        ms_radio = screen.query_one("#drawer-mode-microsoft")
        assert ms_radio.disabled is True
        assert "disabled" in str(ms_radio.label)
        assert "'dev'" in str(ms_radio.label)

        google_radio = screen.query_one("#drawer-mode-google")
        assert google_radio.disabled is False


@pytest.mark.asyncio
async def test_drawer_single_mode_harness_shows_blocked_info_for_wrong_target(tmp_path, dev_google_only):
    cfg = make_cfg()  # cfg.target defaults to "dev", which can't run ms-smoke's only (microsoft) mode
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["ms-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("enter")
        await pilot.pause()

        screen = app.screen
        with pytest.raises(Exception):
            screen.query_one("#drawer-mode", RadioSet)  # single mode -> no RadioSet

        info = screen.query_one("#drawer-mode-info")
        text = str(info.content)
        assert "BLOCKED" in text
        assert "'dev'" in text


# =============================================================================
# Round 4 (Opus review, REQUEST-CHANGES) — B1 SECURITY blocker + M1-M9 + N1-N6.
# =============================================================================


# -- B1 (SECURITY): a spawn exception must never escape run_next/_drain_queue,
# and must never carry a raw token into any surfaced text ------------------


def test_default_execute_survives_a_non_utf8_byte_in_child_output():
    lines: list[str] = []
    code = sr.default_execute(
        [sys.executable, "-c",
         "import sys; sys.stdout.buffer.write(b'ok \\xff\\xfe end\\n'); sys.stdout.flush()"],
        {}, str(BIN.parent), lines.append,
    )
    assert code == 0
    assert len(lines) == 1
    assert "end" in lines[0]  # decoded with errors='replace', not raised


def test_run_next_execute_exception_is_caught_scrubbed_and_recorded(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    leaked_token = environ["A_BEARER"]

    def raising_execute(argv, env, cwd, line_sink):
        # A realistic Popen failure message might well echo argv/env-shaped
        # text back — scrub_secrets must catch a token-shaped substring
        # anywhere in str(exc), not just in a known-safe field.
        raise FileNotFoundError(f"[Errno 2] No such file or directory: 'uv' (bearer={leaked_token})")

    core = make_core(tmp_path, execute=raising_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    completed = core.run_next()  # must not raise

    assert completed.outcome is not None
    assert completed.outcome.status == "FAIL"
    assert leaked_token not in completed.outcome.detail
    assert "[REDACTED-TOKEN]" in completed.outcome.detail
    assert completed.exit_code is None

    runs_jsonl = tmp_path / "state" / "runs.jsonl"
    rec = json.loads(runs_jsonl.read_text(encoding="utf-8").splitlines()[0])
    assert rec["status"] == "FAIL"
    assert rec["exit_code"] is None
    assert leaked_token not in json.dumps(rec)


def test_run_next_interactive_execute_exception_is_caught_and_scrubbed(tmp_path, monkeypatch):
    interactive_poll_smoke(monkeypatch)
    cfg = make_cfg(poll_invitee_a_set="b@example.com", poll_invitee_b_set="c@example.com")
    environ = make_environ(cfg)
    leaked_token = environ["A_BEARER"]

    def raising_interactive(argv, env, cwd):
        raise RuntimeError(f"boom bearer={leaked_token}")

    core = make_core(tmp_path, interactive_execute=raising_interactive, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="poll-smoke", mode="default", target="dev"))
    completed = core.run_next()

    assert completed.outcome.status == "FAIL"
    assert leaked_token not in completed.outcome.detail
    assert completed.log_path is None


@pytest.mark.asyncio
async def test_drain_queue_survives_execute_exception_and_notifies_scrubbed(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    leaked_token = environ["A_BEARER"]

    def raising_execute(argv, env, cwd, line_sink):
        raise FileNotFoundError(f"No such file or directory: 'uv' (bearer={leaked_token})")

    core = make_core(tmp_path, execute=raising_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:  # would raise WorkerFailed if this crashed the app
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        rows = list(app.query(".run-result"))
        assert any("status-fail" in r.classes for r in rows)
        for r in rows:
            assert leaked_token not in str(r.content)


# -- M1: an enqueue landing during worker teardown must not strand a run ----


def test_mark_worker_idle_restarts_drain_if_queue_is_non_empty(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    started = []

    def fake_start_queue_worker():
        started.append(True)

    app._start_queue_worker = fake_start_queue_worker  # observe restart without a real Textual loop
    app._worker_active = True

    # Simulate the exact race: something got enqueued in the window between
    # _drain_queue seeing an empty queue and _mark_worker_idle running.
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    app._mark_worker_idle()

    assert app._worker_active is False
    assert started == [True]  # M1: restarted, not stranded


def test_mark_worker_idle_does_not_restart_when_queue_is_empty(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    started = []
    app._start_queue_worker = lambda: started.append(True)
    app._worker_active = True

    app._mark_worker_idle()

    assert app._worker_active is False
    assert started == []


# -- M2: 'enter' on a results-pane row opens its log; a running row opens
# with follow=True ----------------------------------------------------------


@pytest.mark.asyncio
async def test_enter_on_completed_row_opens_log_viewer_without_follow(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("C1 PASS")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        rows[0].focus()
        await pilot.pause()
        await pilot.press("enter")
        await pilot.pause()

        assert isinstance(app.screen, sr.LogViewerScreen)
        assert app.screen._follow is False
        assert "C1 PASS" in "\n".join(app.screen._lines)


@pytest.mark.asyncio
async def test_enter_on_running_row_opens_log_viewer_with_follow(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    release = threading.Event()

    def blocking_execute(argv, env, cwd, line_sink):
        line_sink("C1 PASS")
        release.wait(timeout=5)  # held open until the test presses enter and checks state
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=blocking_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")

        rows = None
        try:
            await wait_until(lambda: bool(list(app.query(".status-running"))), timeout=3.0)
            await pilot.pause()
            rows = list(app.query(".status-running"))
            assert len(rows) == 1
            rows[0].focus()
            await pilot.pause()
            await pilot.press("enter")
            await pilot.pause()

            assert isinstance(app.screen, sr.LogViewerScreen)
            assert app.screen._follow is True
        finally:
            release.set()
            await wait_until(lambda: not app._worker_active)


# -- M3: target no longer auto-corrected — a Blocked row + no spawn --------


@pytest.mark.asyncio
async def test_other_target_with_dev_only_mode_renders_blocked_and_never_spawns(tmp_path, staging_target):
    # engine-smoke's fanout mode is dev-only (it needs dev's
    # SOLVER_ENGINE_FANOUT_MIN_CHUNKS override).
    cfg = make_cfg(target=staging_target)
    environ = make_environ(cfg, TURNSTILE_SECRET_STAGING="op-injected-staging-secret")
    core = make_core(tmp_path, execute=fail_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke"])
    app._harness_selection["engine-smoke"] = sr.HarnessSelection(mode="fanout", levels=None)
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app.core.cfg.target == staging_target

        label = next(lbl for lbl, name in app._harness_options() if name == "engine-smoke")
        assert "BLOCKED" in label
        assert f"'{staging_target}'" in label

        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        assert "status-blocked" in rows[0].classes
        assert f"'{staging_target}'" in str(rows[0].content)


@pytest.mark.asyncio
async def test_booking_smoke_microsoft_default_at_target_dev_renders_blocked_not_a_silent_google_run(
        tmp_path, dev_google_only):
    """2026-09-17 review nit: at target dev with provider=microsoft (`P`),
    _default_mode_for picks booking-smoke's microsoft-base (the first mode
    naming the campaign provider) — but a Google-only dev can't run
    microsoft-base. The M3 design rule applies here too: that mismatch must render as a loud
    BLOCKED row naming target 'dev', never silently fall back to running
    booking-smoke's Google `base` mode instead."""
    cfg = make_cfg(target="dev", provider="microsoft")
    environ = make_environ(cfg)
    core = make_core(tmp_path, execute=fail_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["booking-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app.core.cfg.target == "dev"
        assert app.core.cfg.provider == "microsoft"

        label = next(lbl for lbl, name in app._harness_options() if name == "booking-smoke")
        assert label.startswith("booking-smoke  (microsoft-base)")
        assert "BLOCKED" in label
        assert "'dev'" in label

        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        assert "status-blocked" in rows[0].classes
        assert "'dev'" in str(rows[0].content)


# -- M4: STALE/WRONG_ACCOUNT identity rows carry the login command ---------


def test_stale_identity_status_reachable_via_core_probe_all(tmp_path):
    """Sanity precondition for the Pilot test below: classify() really does
    reach STALE for a 401 revoked_token, via the same probe_all() path the
    app uses — isolates a classify()/registry regression from an App bug."""
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    core = make_core(tmp_path, environ=environ, cfg=cfg,
                      probe=lambda url, bearer, timeout=10.0: ident.ProbeResult(
                          status=401, body={"error": "revoked_token"}))
    core.probe_all()
    assert core.identity_statuses["google:a"].state == ident.IdentityState.STALE


@pytest.mark.asyncio
async def test_identity_table_login_command_pilot(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    core = make_core(
        tmp_path, environ=environ, cfg=cfg,
        probe=lambda url, bearer, timeout=10.0: ident.ProbeResult(status=401, body={"error": "revoked_token"}),
    )
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "STALE" in identity_pane_text(app))
        rows_text = identity_pane_text(app)
        assert "STALE" in rows_text
        assert "mu-smoke-login.py" in rows_text  # the copy-ready command, in the pane itself


@pytest.mark.asyncio
async def test_identity_pane_login_command_for_microsoft_letter_targets_its_host(tmp_path, staging_target):
    """WP1.5 task 4: a microsoft:<letter> row's login command/hint is built
    against the host of the target hosting provider "microsoft" even while
    the app's current target is a Google-only one — mirrors _probe_url_for_slot."""
    cfg = make_cfg(target=staging_target, microsoft={"a": "msa@example.com"}, microsoft_primary="a")
    environ = make_environ(cfg, include_scheduler=False)
    core = make_core(
        tmp_path, environ=environ, cfg=cfg,
        probe=lambda url, bearer, timeout=10.0: ident.ProbeResult(status=401, body={"error": "revoked_token"}),
    )
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "microsoft:a" in identity_pane_text(app))
        row_text = str(identity_row(app, "microsoft:a").content)
        assert reg.TARGETS[MICROSOFT_TARGET].scheduler_url in row_text
        assert reg.TARGETS[staging_target].scheduler_url not in row_text
        assert "--provider microsoft" in row_text


# -- M5: probe_all runs off the UI thread ------------------------------------


@pytest.mark.asyncio
async def test_probe_runs_via_worker_and_first_paint_is_not_blocked(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    probe_started = threading.Event()
    probe_may_finish = threading.Event()

    def slow_probe(url, bearer, timeout=10.0):
        probe_started.set()
        probe_may_finish.wait(timeout=5)
        return ident.ProbeResult(status=200, body={"email": cfg.google["a"]})

    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=slow_probe)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    try:
        async with app.run_test() as pilot:
            # If probe_all() ran synchronously in on_mount, run_test() itself
            # would already have blocked for the probe above — reaching here
            # at all, promptly, is the first half of the proof.
            await pilot.pause()
            rows_text = identity_pane_text(app)
            assert "UNPROBED" in rows_text  # first paint landed before the slow probe returned

            await wait_until(lambda: probe_started.is_set(), timeout=3.0)
            probe_may_finish.set()
            await wait_until(lambda: core.identity_statuses.get("google:a") is not None)
            await wait_until(lambda: "VALID" in identity_pane_text(app) or "FRESH" in identity_pane_text(app))
            rows_text2 = identity_pane_text(app)
            assert "VALID" in rows_text2 or "FRESH" in rows_text2
    finally:
        probe_may_finish.set()


# -- M6: SUSPECT no longer shares a colour token with ALL-SKIPPED/BLOCKED --


def test_suspect_css_uses_secondary_not_accent():
    assert "$secondary" in sr.SmokeRunnerApp.CSS
    # the .status-suspect rule specifically, not just $secondary appearing
    # somewhere unrelated in the stylesheet
    idx = sr.SmokeRunnerApp.CSS.index(".status-suspect")
    rule_body = sr.SmokeRunnerApp.CSS[idx:idx + 200]
    assert "$secondary" in rule_body
    assert "color: $accent" not in rule_body


# -- M7: target/op-secrets badges are real widgets carrying their classes --


@pytest.mark.asyncio
async def test_target_and_op_secrets_badges_render_with_classes(tmp_path, staging_target):
    cfg = make_cfg(target="dev")
    environ = make_environ(cfg)  # CLOUDFLARE_API_TOKEN present -> op-secrets-ok
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    next_target = list(reg.TARGETS)[1]  # `t` cycles TARGETS in order
    async with app.run_test() as pilot:
        await pilot.pause()
        target_badge = app.query_one("#target-badge")
        assert "target-dev" in target_badge.classes
        assert f"target-{next_target}" not in target_badge.classes
        op_badge = app.query_one("#op-secrets-badge")
        assert "op-secrets-ok" in op_badge.classes
        assert "✓" in str(op_badge.content)

        await pilot.press("t")
        await pilot.pause()

        target_badge2 = app.query_one("#target-badge")
        assert f"target-{next_target}" in target_badge2.classes
        assert "target-dev" not in target_badge2.classes
        assert next_target in str(target_badge2.content)
        # every non-dev target gets the loud badge colour, not just one name
        assert "target-other" in target_badge2.classes
        idx = sr.SmokeRunnerApp.CSS.index("#target-badge.target-other")
        assert "$secondary" in sr.SmokeRunnerApp.CSS[idx:idx + 80]


@pytest.mark.asyncio
async def test_t_persists_target_to_config_and_survives_app_focus_rescan(tmp_path, staging_target):
    """`t` used to change only the in-memory cfg, so the next app-focus
    rescan reloaded config.toml and snapped the target back. It now writes
    config.toml (the tmp config_path make_core pins, never ~/.config)."""
    cfg = make_cfg(target="dev")
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    next_target = list(reg.TARGETS)[1]
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("t")
        await pilot.pause()
        assert ident.load_config(core.config_path).target == next_target

        app.on_app_focus(None)
        await pilot.pause()
        assert app.core.cfg.target == next_target
        assert next_target in str(app.query_one("#target-badge").content)


@pytest.mark.asyncio
async def test_P_persists_provider_to_config_and_survives_rescan(tmp_path):
    cfg = make_cfg(target="dev", provider="google")
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("P")
        await pilot.pause()
        assert ident.load_config(core.config_path).provider == "microsoft"

        await pilot.press("e")  # explicit rescan, same path as app focus
        await pilot.pause()
        assert app.core.cfg.provider == "microsoft"
        assert "microsoft" in str(app.query_one("#provider-badge").content)


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["t", "P"])
async def test_t_and_P_keep_a_hand_edit_made_since_the_last_rescan(tmp_path, staging_target, key):
    """A terminal without focus events never rescans, so the in-memory cfg
    can be older than config.toml. t/P must re-read the file and change only
    their own field, not write the stale cfg over a hand edit."""
    cfg = make_cfg(target="dev", provider="google")
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        edited = dataclasses.replace(cfg, google={**cfg.google, "b": "edited@example.com"})
        ident.save_config(edited, core.config_path)  # hand edit, no rescan

        await pilot.press(key)
        await pilot.pause()

        on_disk = ident.load_config(core.config_path)
        assert on_disk.google["b"] == "edited@example.com"
        assert app.core.cfg.google["b"] == "edited@example.com"
        if key == "t":
            assert on_disk.target == list(reg.TARGETS)[1]
        else:
            assert on_disk.provider == "microsoft"


# -- kitty keyboard protocol is popped on exit -------------------------------


class _FakeTty:
    def __init__(self, isatty: bool = True):
        self.written: list[str] = []
        self._isatty = isatty

    def write(self, s: str) -> int:
        self.written.append(s)
        return len(s)

    def flush(self) -> None:
        pass

    def isatty(self) -> bool:
        return self._isatty

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_reset_kitty_keyboard_writes_pop_all_to_dev_tty():
    tty = _FakeTty()
    opened: list[str] = []

    def opener(path):
        opened.append(path)
        return tty

    stdout = _FakeTty(isatty=True)
    sr.reset_kitty_keyboard(opener=opener, stdout=stdout)
    assert opened == ["/dev/tty"]
    assert "".join(tty.written) == "\x1b[<99u"
    assert stdout.written == []  # /dev/tty worked, so no second write


def test_reset_kitty_keyboard_falls_back_to_a_tty_stdout():
    def opener(path):
        raise OSError("no controlling terminal")

    stdout = _FakeTty(isatty=True)
    sr.reset_kitty_keyboard(opener=opener, stdout=stdout)
    assert "".join(stdout.written) == "\x1b[<99u"


def test_reset_kitty_keyboard_is_a_silent_noop_without_any_tty():
    def opener(path):
        raise OSError("no controlling terminal")

    stdout = _FakeTty(isatty=False)
    sr.reset_kitty_keyboard(opener=opener, stdout=stdout)  # must not raise
    assert stdout.written == []


def test_reset_kitty_keyboard_survives_a_none_stdout_without_dev_tty(monkeypatch):
    """sys.stdout can be None (a detached process); .isatty() then raises
    AttributeError, which must not escape the finally and mask run()'s own
    exception."""
    def opener(path):
        raise OSError("no controlling terminal")

    sr.reset_kitty_keyboard(opener=opener, stdout=None)  # must not raise
    monkeypatch.setattr(sys, "stdout", None)
    sr.reset_kitty_keyboard(opener=opener)  # the default, sys.stdout, is None too


def test_reset_kitty_keyboard_swallows_a_write_error():
    class _Broken(_FakeTty):
        def write(self, s):
            raise OSError("EIO")

    sr.reset_kitty_keyboard(opener=lambda p: _Broken(), stdout=_Broken(isatty=True))


def test_run_with_terminal_reset_resets_even_when_run_raises():
    calls: list[str] = []

    def boom():
        calls.append("run")
        raise RuntimeError("crash")

    with pytest.raises(RuntimeError):
        sr.run_with_terminal_reset(boom, reset=lambda: calls.append("reset"))
    assert calls == ["run", "reset"]


def test_run_with_terminal_reset_resets_after_a_clean_run():
    calls: list[str] = []
    sr.run_with_terminal_reset(lambda: calls.append("run"), reset=lambda: calls.append("reset"))
    assert calls == ["run", "reset"]


@pytest.mark.asyncio
async def test_op_secrets_badge_missing_class_without_cloudflare_token(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    del environ["CLOUDFLARE_API_TOKEN"]
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        op_badge = app.query_one("#op-secrets-badge")
        assert "op-secrets-missing" in op_badge.classes
        assert "✗" in str(op_badge.content)


# -- M8: a row shows a running state between queued and its final status --


@pytest.mark.asyncio
async def test_row_status_flips_queued_running_then_final(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    release = threading.Event()
    seen_running = threading.Event()

    def blocking_execute(argv, env, cwd, line_sink):
        release.wait(timeout=5)
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=blocking_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("r")
        # Not asserting "status-queued" here: the background worker (and its
        # call_from_thread hop to _mark_row_running) can plausibly already
        # have flipped the row to "status-running" by the time this
        # coroutine resumes — the meaningful assertion is the transition
        # itself (queued was the row's class at creation; running is
        # observed next; the final status follows release.set()).
        try:
            await wait_until(lambda: "status-running" in list(app.query(".run-result"))[0].classes, timeout=3.0)
            seen_running.set()
            row = list(app.query(".run-result"))[0]
            assert "status-queued" not in row.classes
            assert "⏳" in str(row.content)
        finally:
            release.set()

        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        row_final = list(app.query(".run-result"))[0]
        assert "status-running" not in row_final.classes
        assert "status-pass" in row_final.classes
        assert seen_running.is_set()


# -- M9: additional test gaps -------------------------------------------------


def test_runs_jsonl_record_has_ts_and_levels_keys(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev", levels=("1", "2")))
    completed = core.run_next()
    assert completed.outcome.status in ("PASS", "SUSPECT")  # config-smoke has no level concept; just don't crash

    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert "ts" in rec and rec["ts"]
    assert "levels" in rec
    assert rec["levels"] == ["1", "2"]


@pytest.mark.asyncio
async def test_reset_env_modal_pilot_flow_provider_maps_to_target_and_flags_land_in_argv(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("R")
        await pilot.pause()
        assert isinstance(app.screen, sr.ResetEnvModal)

        await pilot.click("#reset-microsoft")
        await pilot.click("#reset-dry-run")
        await pilot.pause()
        await pilot.press("enter")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert len(calls) == 1
        argv = calls[0]
        assert argv[2] == "bin/reset-smoke-env.py"
        assert "--provider" in argv and argv[argv.index("--provider") + 1] == "microsoft"
        assert "--dry-run" in argv

        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        assert "(microsoft)" in str(rows[0].content) or "reset-smoke-env" in str(rows[0].content)


def test_meeting_3account_blocked_when_google_a_unseeded(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)  # only google:a's own letter set is present, and 3-account needs it too — remove it
    del environ["A_BEARER"], environ["A_REFRESH"], environ["A_EXPECTED_EMAIL"]
    core = make_core(tmp_path, execute=fail_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="meeting-smoke", mode="3-account", target="dev"))
    completed = core.run_next()
    assert completed.outcome is None
    assert "google:a" in completed.blocked_reason
    assert "mu-smoke-login.py" in completed.blocked_reason


def test_meeting_3account_seeded_projects_argv_and_identities(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, B_BEARER=token("qB"), B_REFRESH=token("rB"), B_EXPECTED_EMAIL=cfg.google["b"],
                            C_BEARER=token("qC"), C_REFRESH=token("rC"), C_EXPECTED_EMAIL=cfg.google["c"])
    seen = {}

    def fake_execute(argv, env, cwd, line_sink):
        seen["argv"] = argv
        seen["env"] = env
        line_sink("TOTAL pass=3 skipped=0 of 3")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="meeting-smoke", mode="3-account", target="dev"))
    completed = core.run_next()

    assert completed.blocked_reason is None
    assert "--accounts" in seen["argv"]
    assert seen["argv"][seen["argv"].index("--accounts") + 1] == "3"
    assert seen["env"]["A_BEARER"] == environ["A_BEARER"]
    assert seen["env"]["B_BEARER"] == environ["B_BEARER"]
    assert seen["env"]["C_BEARER"] == environ["C_BEARER"]


# -- N1: log filename dedupe within the same wall-clock second -------------


def test_log_filename_dedupes_within_the_same_second(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    # A clock that never advances -> both runs compute the identical
    # yyyymmddThhmmssZ prefix, forcing the collision N1 must dedupe.
    const_clock = lambda: START  # noqa: E731

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, clock=const_clock,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    first = core.run_next()
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    second = core.run_next()

    assert first.log_path != second.log_path
    assert first.log_path.exists() and second.log_path.exists()
    assert second.log_path.name.endswith("-2.log")


# -- N4: follow-tail only autoscrolls when already at the bottom ------------


@pytest.mark.asyncio
async def test_follow_tail_does_not_autoscroll_when_scrolled_up(tmp_path):
    log_path = tmp_path / "live.log"
    initial = "\n".join(f"line {i}" for i in range(100)) + "\n"
    log_path.write_text(initial, encoding="utf-8")
    core = make_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await app.push_screen(sr.LogViewerScreen(log_path, "t", follow=True))
        await pilot.pause()
        screen = app.screen
        scroll = screen.query_one("#log-scroll")
        scroll.scroll_to(y=0, animate=False)  # scroll to the top, away from the bottom
        await pilot.pause()
        y_before = scroll.scroll_y
        assert y_before < scroll.max_scroll_y

        with log_path.open("a", encoding="utf-8") as f:
            f.write("new line A\nnew line B\n")
        screen.poll_for_new_lines()
        await pilot.pause()

        assert scroll.scroll_y == y_before  # did not get yanked to the bottom


# =============================================================================
# Round 5 (final clean-context review) — seed diagnostics, probe-worker crash
# guard everywhere, identity colour semantics, settings + rescan reload.
# =============================================================================


# -- item 1: seed diagnostics surfaced, not dropped -------------------------


@pytest.mark.asyncio
async def test_seed_warnings_rendered_in_identity_pane(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    # A SCHEDULER_* triple whose account matches nothing in the config cast
    # -> seed_identities surfaces a warning (SeedReport.warnings) instead of
    # silently dropping the triple.
    environ["SCHEDULER_BEARER"] = token("qS")
    environ["SCHEDULER_REFRESH_TOKEN"] = token("rS")
    environ["EXPECTED_TEST_ACCOUNT"] = "nobody@example.com"
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    assert core.seed_warnings  # precondition: RunnerCore really computed one

    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        banner = app.query_one("#seed-warnings")
        assert "hidden" not in banner.classes
        assert "nobody@example.com" in str(banner.content)
        assert "config cast" in str(banner.content)


@pytest.mark.asyncio
async def test_seed_warnings_banner_hidden_when_none(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    assert core.seed_warnings == ()
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        banner = app.query_one("#seed-warnings")
        assert "hidden" in banner.classes


def test_seed_partial_reported_by_core(tmp_path):
    cfg = make_cfg(google={"a": "a@example.com"})  # no 'b' letter in config at all
    environ = make_environ(cfg)
    environ["B_BEARER"] = token("qB")  # B_REFRESH deliberately missing -> a half-export
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    assert "google:b" in core.seed_partial
    assert "B_REFRESH" in core.seed_partial["google:b"]


@pytest.mark.asyncio
async def test_partial_seed_shown_as_absent_with_missing_detail(tmp_path):
    cfg = make_cfg(google={"a": "a@example.com"})  # 'b' has no configured email
    environ = make_environ(cfg)
    environ["B_BEARER"] = token("qB")  # B_REFRESH missing
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        row = identity_row(app, "google:b")
        text = str(row.content)
        assert "ABSENT" in text
        assert "missing B_REFRESH" in text
        assert "identity-absent" in row.classes


# -- item 2: B1(c) crash guard applied to the probe workers too -------------


def test_probe_workers_declare_exit_on_error_false():
    """Static-inspection guard (deliberately not a Pilot test that fakes a
    worker crash — Textual's own exit_on_error handling isn't something this
    suite should re-verify): every run_worker(...) call that dispatches
    _probe_and_render must carry exit_on_error=False, the same B1(c) posture
    _start_queue_worker's run_worker(_drain_queue, ...) call already has —
    an exception surfacing through call_from_thread here would otherwise
    reach Textual's fatal show_locals renderer with an IdentityTokens
    (bearer/refresh) in frame locals."""
    src = Path(sr.__file__).read_text(encoding="utf-8")
    calls = [
        line for line in src.splitlines()
        if "run_worker(self._probe_and_render" in line
    ]
    assert len(calls) == 4  # on_mount, action_probe_now, action_rescan_env, _remint_slots
    for line in calls:
        assert "exit_on_error=False" in line, line


@pytest.mark.asyncio
async def test_probe_and_render_survives_probe_all_exception_and_notifies_scrubbed(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    leaked_token = environ["A_BEARER"]
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))

    def raising_probe_all():
        raise RuntimeError(f"boom bearer={leaked_token}")

    core.probe_all = raising_probe_all  # simulate a bug reaching _probe_and_render's own try/except
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:  # would raise if this crashed the app
        await pilot.pause()
        await pilot.press("p")
        await pilot.pause()
        # No assertion needs the notify toast's exact text (Textual renders
        # notifications outside what query() sees by default) — surviving
        # to here, with the app still alive and no token anywhere in the
        # accessible DOM, is the proof.
        rendered = "".join(str(w.content) for w in app.query("Static") if hasattr(w, "content"))
        assert leaked_token not in rendered


# -- item 3: identity-pane colour semantics ----------------------------------


@pytest.mark.asyncio
async def test_identity_row_classes_for_fresh_stale_absent(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    minted_at = (START - timedelta(minutes=1)).isoformat()  # fresh, well over 10m left
    environ["A_MINTED_AT"] = minted_at
    core = make_core(tmp_path, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}),
                      clock=FakeClock(START))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: core.identity_statuses.get("google:a") is not None)
        await wait_until(lambda: "identity-fresh" in identity_row(app, "google:a").classes)

        fresh_row = identity_row(app, "google:a")
        assert "identity-fresh" in fresh_row.classes
        assert "identity-fresh-dimming" not in fresh_row.classes

        absent_row = identity_row(app, "google:b")  # in the config cast, never seeded
        assert "identity-absent" in absent_row.classes


@pytest.mark.asyncio
async def test_identity_row_stale_class(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    core = make_core(tmp_path, environ=environ, cfg=cfg,
                      probe=lambda url, bearer, timeout=10.0: ident.ProbeResult(
                          status=401, body={"error": "revoked_token"}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "identity-stale" in identity_row(app, "google:a").classes)
        assert "identity-stale" in identity_row(app, "google:a").classes


def test_identity_row_class_fresh_dims_under_ten_minutes():
    # 9 minutes remaining -> "bearer 9m" in the detail -> dims to yellow.
    assert sr._identity_row_class("FRESH", "bearer 9m · refresh 89d") == "identity-fresh-dimming"
    assert sr._identity_row_class("FRESH", "bearer 43m · refresh 89d") == "identity-fresh"
    assert sr._identity_row_class("VALID", "probe ok — expiry unknown") == "identity-valid"
    assert sr._identity_row_class("BEARER_EXPIRED", "x") == "identity-bearer-expired"
    assert sr._identity_row_class("STALE", "x") == "identity-stale"
    assert sr._identity_row_class("WRONG_ACCOUNT", "x") == "identity-wrong-account"
    assert sr._identity_row_class("ABSENT", "x") == "identity-absent"
    assert sr._identity_row_class("PROBE_ERROR", "x") == "identity-unprobed"


# -- item 4: settings — rescan reloads config.toml; a minimal settings modal -


def test_rescan_reloads_config_from_disk(tmp_path, staging_target):
    cfg = make_cfg(target="dev")
    core = make_core(tmp_path, cfg=cfg, probe=make_probe({}))
    assert core.cfg.target == "dev"

    edited = dataclasses.replace(cfg, target=staging_target, microsoft_attendee="new-attendee@example.com")
    ident.save_config(edited, core.config_path)

    core.rescan()

    assert core.cfg.target == staging_target
    assert core.cfg.microsoft_attendee == "new-attendee@example.com"


@pytest.mark.asyncio
async def test_app_focus_triggers_rescan(tmp_path, staging_target):
    cfg = make_cfg(target="dev")
    core = make_core(tmp_path, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        edited = dataclasses.replace(cfg, target=staging_target)
        ident.save_config(edited, core.config_path)

        app.on_app_focus(None)  # events.AppFocus.handler_name == "on_app_focus"
        await pilot.pause()

        assert core.cfg.target == staging_target
        badge = app.query_one("#target-badge")
        assert f"target-{staging_target}" in badge.classes


@pytest.mark.asyncio
async def test_settings_modal_apply_writes_file_and_updates_pane(tmp_path, staging_target):
    cfg = make_cfg(target="dev")
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        target_input = app.screen.query_one("#settings-target", Input)
        target_input.value = staging_target
        attendee_input = app.screen.query_one("#settings-ms-attendee", Input)
        attendee_input.value = "attendee2@example.com"

        await pilot.press("enter")
        await pilot.pause()

        on_disk = ident.load_config(core.config_path)
        assert on_disk.target == staging_target
        assert on_disk.microsoft_attendee == "attendee2@example.com"
        assert core.cfg.target == staging_target  # rescanned in

        badge = app.query_one("#target-badge")
        assert f"target-{staging_target}" in badge.classes
        assert staging_target in str(badge.content)


@pytest.mark.asyncio
async def test_settings_modal_apply_preserves_the_microsoft_letter_cast(tmp_path):
    """BLOCKING (identity review): SettingsModal.action_apply used to build
    RunnerConfig(...) WITHOUT microsoft=, so pressing enter silently wiped
    the [microsoft] letter cast from config.toml even when nothing about it
    was touched. Opening settings and applying unchanged must round-trip
    every configured Microsoft letter."""
    cfg = make_cfg(microsoft={"a": "msa@example.com", "b": "msb@example.com"}, microsoft_primary="b")
    environ = make_environ(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        # Sanity: the modal actually loaded both letters into the form.
        assert app.screen.query_one("#settings-ms-a", Input).value == "msa@example.com"
        assert app.screen.query_one("#settings-ms-b", Input).value == "msb@example.com"
        assert app.screen.query_one("#settings-ms-primary", Input).value == "b"

        await pilot.press("enter")  # apply unchanged
        await pilot.pause()

        on_disk = ident.load_config(core.config_path)
        assert on_disk.microsoft == {"a": "msa@example.com", "b": "msb@example.com"}
        assert on_disk.microsoft_primary == "b"
        assert core.cfg.microsoft == {"a": "msa@example.com", "b": "msb@example.com"}


@pytest.mark.asyncio
async def test_settings_modal_apply_preserves_local_parallel(tmp_path):
    """[defaults].local_parallel has no form field: applying the modal must
    keep the configured value, not reset it to the default."""
    cfg = make_cfg(local_parallel=3)
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await wait_until(lambda: screen_up(app, sr.SettingsModal))
        await pilot.press("enter")
        await wait_until(lambda: not isinstance(app.screen, sr.SettingsModal))
        assert ident.load_config(core.config_path).local_parallel == 3
        assert core.cfg.local_parallel == 3


@pytest.mark.asyncio
async def test_settings_modal_rejects_invalid_microsoft_primary_and_stays_open(tmp_path):
    """BLOCKING (review round 2): a junk microsoft primary ("d") used to
    reach _smoke_identity.RunnerConfig fine (it's just a str field) and
    only blow up as a ValueError inside save_config, called from the
    push_screen dismiss callback — an uncaught exception there took the
    whole TUI down with a traceback, orphaning any running harness child.
    action_apply must validate BEFORE dismissing and keep the modal open
    on invalid input, notifying why."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    notified: list[tuple[tuple, dict]] = []
    app.notify = lambda *a, **k: notified.append((a, k))
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        app.screen.query_one("#settings-ms-primary", Input).value = "d"
        await pilot.press("enter")
        await pilot.pause()

        # The app must still be alive and the modal must still be open —
        # invalid input is rejected, not fatal.
        assert app.is_running
        assert isinstance(app.screen, sr.SettingsModal)
        assert notified
        assert any("a/b/c" in str(call[0]) for call in notified)

        # On disk, nothing was written — the original config is untouched.
        on_disk = ident.load_config(core.config_path)
        assert on_disk.microsoft_primary == cfg.microsoft_primary


@pytest.mark.asyncio
async def test_settings_modal_rejects_invalid_google_primary_and_stays_open(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    notified: list[tuple[tuple, dict]] = []
    app.notify = lambda *a, **k: notified.append((a, k))
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        app.screen.query_one("#settings-google-primary", Input).value = "zz"
        await pilot.press("enter")
        await pilot.pause()

        assert app.is_running
        assert isinstance(app.screen, sr.SettingsModal)
        assert notified
        assert any("a/b/c" in str(call[0]) for call in notified)


@pytest.mark.asyncio
async def test_settings_modal_rejects_invalid_target_and_stays_open(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    notified: list[tuple[tuple, dict]] = []
    app.notify = lambda *a, **k: notified.append((a, k))
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        app.screen.query_one("#settings-target", Input).value = "prod"
        await pilot.press("enter")
        await pilot.pause()

        assert app.is_running
        assert isinstance(app.screen, sr.SettingsModal)
        assert notified
        assert any(all(name in str(call[0]) for name in reg.TARGETS) for call in notified)


@pytest.mark.asyncio
async def test_settings_modal_save_config_value_error_notifies_instead_of_crashing(tmp_path, monkeypatch):
    """Belt-and-braces (review round 2): even with action_apply's own
    validation in place, _on_result wraps save_config in try/except
    ValueError -> notify, so a ValueError from any OTHER path through
    save_config can never propagate out of the push_screen callback."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    notified: list[tuple[tuple, dict]] = []
    app.notify = lambda *a, **k: notified.append((a, k))

    def raiser(*a, **k):
        raise ValueError("boom")
    monkeypatch.setattr(sr._smoke_identity, "save_config", raiser)

    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)

        await pilot.press("enter")  # apply unchanged — every field is valid
        await pilot.pause()

        assert app.is_running  # never crashed
        assert notified
        assert any("boom" in str(call[0]) for call in notified)


@pytest.mark.asyncio
async def test_settings_modal_cancel_writes_nothing(tmp_path):
    cfg = make_cfg(target="dev")
    core = make_core(tmp_path, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        await pilot.press("escape")
        await pilot.pause()

        assert not isinstance(app.screen, sr.SettingsModal)
        on_disk = ident.load_config(core.config_path)
        assert on_disk.target == "dev"


# -- NIT: one HistoryScreen Pilot test (row select -> log viewer opens) -----


@pytest.mark.asyncio
async def test_history_screen_row_select_opens_log_viewer(tmp_path):
    state_dir = tmp_path / "state"
    (state_dir / "logs").mkdir(parents=True)
    log_path = state_dir / "logs" / "20260101T000000Z-config-smoke.log"
    log_path.write_text("C1 PASS\n", encoding="utf-8")
    record = {
        "ts": "2026-01-01T00:00:00+00:00", "harness": "config-smoke", "mode": "default",
        "target": "dev", "levels": None, "exit_code": 0, "status": "PASS",
        "levels_detail": [], "log_path": str(log_path), "duration_s": 1.0,
    }
    (state_dir / "runs.jsonl").write_text(json.dumps(record) + "\n", encoding="utf-8")

    cfg = make_cfg()
    core = make_core(tmp_path, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("h")
        await pilot.pause()
        assert isinstance(app.screen, sr.HistoryScreen)

        table = app.screen.query_one("#history-table")
        table.focus()
        await pilot.pause()
        await pilot.press("enter")
        await pilot.pause()

        assert isinstance(app.screen, sr.LogViewerScreen)
        assert "C1 PASS" in "\n".join(app.screen._lines)


# =============================================================================
# Token-destructive queue planning — plan_queue + action_run_selected wiring
# =============================================================================


def _qr(harness: str, levels=None, mode: str = "default", extra_args=()) -> "sr.QueuedRun":
    return sr.QueuedRun(harness=harness, mode=mode, target="dev", levels=levels, extra_args=extra_args)


def test_plan_queue_splits_multiuser_and_defers_m7_to_the_end():
    planned = sr.plan_queue([_qr("multiuser-smoke"), _qr("config-smoke")])
    assert [(r.harness, r.levels) for r in planned] == [
        ("multiuser-smoke", ("1", "2", "3", "4", "5", "6", "8")),
        ("config-smoke", None),
        ("multiuser-smoke", ("7",)),
    ]


def test_plan_queue_leaves_a_final_destructive_run_intact():
    # M7 is already last-in-batch AND last within the harness's own level
    # order — splitting it off would buy nothing but a second uv spawn.
    runs = [_qr("config-smoke"), _qr("multiuser-smoke")]
    assert sr.plan_queue(runs) == runs


def test_plan_queue_single_destructive_run_is_not_split():
    runs = [_qr("multiuser-smoke")]
    assert sr.plan_queue(runs) == runs


def test_plan_queue_destructive_only_selection_moves_whole_run_last():
    planned = sr.plan_queue([_qr("multiuser-smoke", levels=("7",)), _qr("config-smoke")])
    assert [(r.harness, r.levels) for r in planned] == [
        ("config-smoke", None),
        ("multiuser-smoke", ("7",)),
    ]


def test_plan_queue_non_destructive_selection_is_untouched():
    runs = [_qr("multiuser-smoke", levels=("1", "2")), _qr("config-smoke")]
    assert sr.plan_queue(runs) == runs


def test_plan_queue_final_run_still_split_when_destructive_not_at_its_tail():
    # A programmatic selection could order the destructive level first; the
    # last-in-batch exemption only holds when the destructive levels already
    # sit at the tail of the run's own level order.
    planned = sr.plan_queue([_qr("config-smoke"), _qr("multiuser-smoke", levels=("7", "1"))])
    assert [(r.harness, r.levels) for r in planned] == [
        ("config-smoke", None),
        ("multiuser-smoke", ("1",)),
        ("multiuser-smoke", ("7",)),
    ]


def test_plan_queue_defers_an_empty_selection_identity_run():
    # levels=() runs identity-smoke's default rebind, which kills B's tokens:
    # it must still go last.
    planned = sr.plan_queue([_qr("identity-smoke", levels=()), _qr("config-smoke")])
    assert [(r.harness, r.levels) for r in planned] == [
        ("config-smoke", None),
        ("identity-smoke", ("rebind",)),
    ]


def test_plan_queue_empty_batch():
    assert sr.plan_queue([]) == []


# -- D3 (2026-11-12): reset first, safe runs in selection order, destructive
# parts last in a greedy order that keeps the most runs runnable.

def test_plan_queue_puts_reset_first():
    reset = _qr("reset-smoke-env", mode="google")
    planned = sr.plan_queue([_qr("config-smoke"), reset, _qr("feed-smoke")])
    assert [r.harness for r in planned] == ["reset-smoke-env", "config-smoke", "feed-smoke"]


def test_plan_queue_orders_destructive_parts_so_the_most_still_run():
    # Greedy: pick the part whose destroyed slots the fewest other remaining
    # parts need. meeting-find destroys C, which no other destructive part
    # needs: first. M7, the rebind and delegation each destroy B, which the
    # other two need (2 each): selection order breaks the tie, M7. Then the
    # rebind and delegation need each other's victim (1 each): the rebind.
    runs = [
        _qr("multiuser-smoke", levels=("7",)),
        _qr("identity-smoke"),
        _qr("delegation-smoke"),
        _qr("meeting-find-smoke"),
        _qr("meeting-smoke", mode="2-account"),     # safe, needs B and C
        _qr("reset-smoke-env", mode="google"),
    ]
    planned = sr.plan_queue(runs, make_cfg())
    assert [(r.harness, r.levels) for r in planned] == [
        ("reset-smoke-env", None),
        ("meeting-smoke", None),
        ("meeting-find-smoke", ("ladder",)),
        ("multiuser-smoke", ("7",)),
        ("identity-smoke", ("rebind",)),
        ("delegation-smoke", ("ladder",)),
    ]


def test_plan_queue_greedy_defers_a_part_that_kills_what_a_later_part_needs():
    # Delegation kills A and B, which meeting-find needs; meeting-find kills
    # only C, which delegation doesn't need: meeting-find runs first even
    # though delegation was selected first.
    planned = sr.plan_queue([_qr("delegation-smoke"), _qr("meeting-find-smoke")], make_cfg())
    assert [r.harness for r in planned] == ["meeting-find-smoke", "delegation-smoke"]


def test_plan_queue_keeps_the_single_destructive_tail_exemption_with_reset_first():
    runs = [_qr("reset-smoke-env", mode="google"), _qr("config-smoke"), _qr("multiuser-smoke")]
    assert sr.plan_queue(runs, make_cfg()) == runs
    moved = [_qr("config-smoke"), _qr("multiuser-smoke"), _qr("reset-smoke-env", mode="google")]
    assert sr.plan_queue(moved, make_cfg()) == [moved[2], moved[0], moved[1]]


@pytest.mark.asyncio
async def test_run_selected_defers_m7_behind_other_selected_harnesses(tmp_path):
    cfg = make_cfg()
    environ = make_environ(
        cfg,
        B_BEARER=token("qB"), B_REFRESH=token("rB"), B_EXPECTED_EMAIL=cfg.google["b"],
    )
    calls: list[tuple[str, ...]] = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(tuple(argv))
        if "multiuser-smoke" in argv[2]:
            line_sink("  M1: PASS  (0.1s)  ")
            line_sink("TOTAL 1/1")
        else:
            line_sink("C1 PASS")
            line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg,
                      probe=make_probe({environ["A_BEARER"]: cfg.google["a"],
                                        environ["B_BEARER"]: cfg.google["b"]}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")        # select multiuser-smoke
        await pilot.press("down")
        await pilot.press("space")        # select config-smoke
        await pilot.press("r")
        # The trailing M7 run revokes B, so once the queue drains the runner
        # offers its sign-in; decline it and the drain finishes.
        await wait_until(lambda: len(calls) == 3 and offer_up(app))
        await pilot.press("n")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert [c[2] for c in calls] == [
            "bin/multiuser-smoke.py", "bin/config-smoke.py", "bin/multiuser-smoke.py",
        ]
        # multiuser-smoke's "default" mode is provider="google" and carries
        # provider_flag="--provider" (internal design notes
        # WP1) — compose_env appends [--provider, google] before --levels.
        assert calls[0][3:] == ("--provider", "google", "--levels", "1,2,3,4,5,6,8")
        assert calls[2][3:] == ("--provider", "google", "--levels", "7")
        # Three result rows — the split is visible, not silent.
        rows = list(app.query(".run-result"))
        assert len(rows) == 3
        # The deferred M7-only run (queue order: safe multiuser run,
        # config-smoke, destructive multiuser run) names the CONCRETE slot
        # it destroys — google:b for multiuser-smoke's "default" mode
        # (token_destructive_slots resolves the harness-level "B" prefix
        # through the mode actually selected).
        assert "google:b" in str(rows[2].content)


@pytest.mark.asyncio
async def test_queued_row_label_shows_extra_args(tmp_path):
    # R5: a --dry-run reset row must be tellable apart from a real one.
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["reset-smoke-env"])
    async with app.run_test() as pilot:
        await pilot.pause()
        wid = await app._mount_queued_row(_qr("reset-smoke-env", mode="google",
                                              extra_args=("--clear-all", "--dry-run")))
        row = app.query_one(f"#{wid}", Static)
        assert "--clear-all --dry-run" in str(row.content)


def test_partial_and_dry_run_statuses_have_a_symbol_and_class():
    for status in ("PARTIAL", "DRY_RUN"):
        assert status in sr._STATUS_SYMBOL and status in sr._STATUS_CLASS
    assert sr._STATUS_SYMBOL["PARTIAL"] != sr._STATUS_SYMBOL["PASS"]
    assert sr._STATUS_CLASS["DRY_RUN"] != sr._STATUS_CLASS["PASS"]


@pytest.mark.asyncio
async def test_queued_row_label_shows_explicit_levels(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        wid = await app._mount_queued_row(_qr("multiuser-smoke", levels=("7",)))
        row = app.query_one(f"#{wid}", Static)
        assert "levels:7" in str(row.content)


@pytest.mark.asyncio
async def test_queued_row_names_the_concrete_token_destructive_slot_per_mode(tmp_path):
    """WP1.5: the M7 re-mint advisory (Harness.advisories' generic "offers
    to re-mint the slot named by token_destructive_slots" prose) is rendered as a
    CONCRETE slot per mode — google:b for multiuser-smoke's "default" mode,
    microsoft:b for its "microsoft" mode — computed via
    _smoke_registry.token_destructive_slots, not hardcoded."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        wid_default = await app._mount_queued_row(_qr("multiuser-smoke", mode="default", levels=("7",)))
        row_default = app.query_one(f"#{wid_default}", Static)
        assert "google:b" in str(row_default.content)

        wid_ms = await app._mount_queued_row(_qr("multiuser-smoke", mode="microsoft", levels=("7",)))
        row_ms = app.query_one(f"#{wid_ms}", Static)
        assert "microsoft:b" in str(row_ms.content)

        # A run carrying only SAFE levels gets no such annotation.
        wid_safe = await app._mount_queued_row(_qr("multiuser-smoke", mode="default", levels=("1",)))
        row_safe = app.query_one(f"#{wid_safe}", Static)
        assert "google:b" not in str(row_safe.content)


@pytest.mark.asyncio
async def test_handle_completed_carries_the_token_destructive_note_completed_and_omits_it_when_safe(tmp_path):
    """SHOULD-FIX (review round 2): the completed-row M7 note (the row
    rewrite inside _handle_completed) is exercised directly here, the same
    style as the ALL_SKIPPED/SUSPECT presentation test above — not just
    indirectly via a full action_run_selected pilot flow."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()

        destructive_run = _qr("multiuser-smoke", mode="default", levels=("7",))
        wid = await app._mount_queued_row(destructive_run)
        app._handle_completed(sr.CompletedRun(
            queued=destructive_run,
            outcome=reg.RunOutcome("PASS", (), "1/1"),
            blocked_reason=None, advisory=False, exit_code=0, log_path=None, duration_s=1.0, started_at=START,
        ))
        row = app.query_one(f"#{wid}", Static)
        assert "google:b" in str(row.content)

        safe_run = _qr("multiuser-smoke", mode="default", levels=("1",))
        wid_safe = await app._mount_queued_row(safe_run)
        app._handle_completed(sr.CompletedRun(
            queued=safe_run,
            outcome=reg.RunOutcome("PASS", (), "1/1"),
            blocked_reason=None, advisory=False, exit_code=0, log_path=None, duration_s=1.0, started_at=START,
        ))
        row_safe = app.query_one(f"#{wid_safe}", Static)
        assert "google:b" not in str(row_safe.content)


@pytest.mark.asyncio
async def test_mark_row_running_carries_the_token_destructive_note(tmp_path):
    """NIT (review round 2): _mark_row_running's "⏳ running…" rewrite used
    to drop the M7 re-mint note — a Ctrl-C or a crash mid-run would then
    lose the "which slot am I about to destroy" reminder the queued row
    had. The note must survive the queued -> running rewrite too."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        run = _qr("multiuser-smoke", mode="default", levels=("7",))
        wid = await app._mount_queued_row(run)
        app._mark_row_running(None)
        row = app.query_one(f"#{wid}", Static)
        assert "⏳" in str(row.content)
        assert "google:b" in str(row.content)


@pytest.mark.asyncio
async def test_rows_name_their_target_in_every_state(tmp_path):
    """After LocalFirstModal's "run the local twins first", the results pane
    held a local twin and its live run with identical labels: nothing said
    which row ran on the local stack and which on a live target. Every row state
    (queued, running, completed, blocked) leads with the run's target, and
    the running row keeps the mode."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["booking-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        local = sr.QueuedRun(harness="booking-smoke", mode="microsoft-base", target="local")
        live = sr.QueuedRun(harness="booking-smoke", mode="microsoft-base", target="ms")
        wid_local = await app._mount_queued_row(local)
        wid_live = await app._mount_queued_row(live)

        def text(wid):
            return str(app.query_one(f"#{wid}", Static).content)

        assert text(wid_local).startswith("local · booking-smoke (microsoft-base)")
        assert text(wid_live).startswith("ms · booking-smoke (microsoft-base)")
        assert text(wid_local).endswith("— queued")

        app._mark_row_running(None)
        assert text(wid_local).startswith("local · booking-smoke (microsoft-base) ⏳ running…")
        assert text(wid_live).startswith("ms · ")  # still queued

        app._handle_completed(sr.CompletedRun(
            queued=local, outcome=reg.RunOutcome("PASS", (), "9/9"),
            blocked_reason=None, advisory=False, exit_code=0, log_path=None, duration_s=1.0, started_at=START,
        ))
        assert text(wid_local).startswith("local · booking-smoke (microsoft-base) ")
        assert "9/9" in text(wid_local)

        app._mark_row_running(None)
        assert text(wid_live).startswith("ms · booking-smoke (microsoft-base) ⏳ running…")
        app._handle_completed(sr.CompletedRun(
            queued=live, outcome=None, blocked_reason="not signed in",
            advisory=False, exit_code=None, log_path=None, duration_s=0.0, started_at=START,
        ))
        assert text(wid_live).startswith("ms · booking-smoke (microsoft-base) BLOCKED — not signed in")


# =============================================================================
# Header layout (M8): the header bar must be one row, and both badges must
# actually be on screen.
# =============================================================================


@pytest.mark.asyncio
async def test_header_bar_is_one_row_and_badges_are_on_screen(tmp_path):
    """Textual's `Horizontal` container defaults to `height: 1fr`, so an
    un-styled header bar splits the terminal 50/50 with #main — half the
    screen was a blank panel with a one-line title in its top row. And an
    un-sized `Static` inside it takes the full row width, so the target and
    op-secrets badges were laid out at x=131 and x=261 on a 132-col terminal:
    the "unmissable" target badge M7 added was never visible. Pin both, at
    the same 132x36 geometry the bug was observed at."""
    cfg = make_cfg(target=MICROSOFT_TARGET)
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test(size=(132, 36)) as pilot:
        await pilot.pause()
        header = app.query_one("#header-bar")
        assert header.region.height == 1, f"header bar is {header.region.height} rows tall"
        screen_width = app.size.width
        for wid in ("#header-title", "#target-badge", "#provider-badge", "#op-secrets-badge"):
            w = app.query_one(wid)
            r = w.region
            assert r.y == 0, f"{wid} not on the header row: {r}"
            assert r.width >= 1 and r.x + r.width <= screen_width, f"{wid} off-screen: {r}"
        badge = app.query_one("#target-badge")
        title = app.query_one("#header-title")
        assert badge.region.x >= title.region.x + len("optical smoke"), (
            f"badge overlaps title: title={title.region} badge={badge.region}"
        )
        main = app.query_one("#main")
        assert main.region.height >= 30, f"#main only got {main.region.height} rows"


# =============================================================================
# Campaign provider axis (2026-09-17): [defaults].provider picks each
# harness's default mode, toggled with P, shown as a header badge.
# =============================================================================


def _ms_campaign_cfg(**overrides):
    base = dict(
        target=MICROSOFT_TARGET,
        provider="microsoft",
        microsoft={"a": "ms.a@example.com", "b": "ms.b@example.com", "c": "ms.c@example.com"},
        microsoft_attendee="ms2@other.example",
    )
    base.update(overrides)
    return make_cfg(**base)


def test_default_mode_for_prefers_the_campaign_provider_then_agnostic_then_first():
    reg = sr._smoke_registry
    # A harness with both providers: the provider's own mode wins.
    assert sr._default_mode_for(reg.HARNESSES["regression-smoke"], "microsoft").name == "microsoft"
    assert sr._default_mode_for(reg.HARNESSES["regression-smoke"], "google").name == "google"
    assert sr._default_mode_for(reg.HARNESSES["meeting-smoke"], "microsoft").name == "microsoft-2-account"
    assert sr._default_mode_for(reg.HARNESSES["poll-smoke"], "microsoft").name == "microsoft"
    # Only a microsoft mode (ms-smoke): a google campaign still falls back
    # to the first mode rather than to nothing.
    assert sr._default_mode_for(reg.HARNESSES["ms-smoke"], "google").name == "default"
    # A provider-agnostic (provider=None) mode matches either campaign when
    # nothing names the provider exactly.
    agnostic = reg.Harness(name="x", script="x", modes=(
        reg.Mode(name="google-only", provider="google"),
        reg.Mode(name="any", provider=None),
    ))
    assert sr._default_mode_for(agnostic, "microsoft").name == "any"
    assert sr._default_mode_for(agnostic, "google").name == "google-only"


@pytest.mark.asyncio
async def test_microsoft_campaign_defaults_every_harness_with_a_microsoft_mode_to_it(tmp_path):
    """The bug (2026-09-17 screenshot): at the Microsoft target the runner
    defaulted every harness to modes[0] — the Google mode — so regression/
    reset showed BLOCKED (their google modes are dev-only) and multiuser/
    meeting/poll silently ran their GOOGLE modes there. Only ms-smoke looked
    like a Microsoft run. With provider=microsoft the matching mode must be
    the default, and runnable."""
    cfg = _ms_campaign_cfg()
    environ, by_bearer = make_environ_both_casts(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe(by_bearer))
    app = sr.SmokeRunnerApp(core)
    async with app.run_test(size=(200, 50)) as pilot:
        await pilot.pause()
        labels = {name: str(lbl) for lbl, name in app._harness_options()}
        expected_mode = {
            "regression-smoke": "microsoft",
            "reset-smoke-env": "microsoft",
            "multiuser-smoke": "microsoft",
            "meeting-smoke": "microsoft-2-account",
            "poll-smoke": "microsoft",
            "ms-smoke": "default",
        }
        for name, mode in expected_mode.items():
            assert labels[name].startswith(f"{name}  ({mode})"), labels[name]
        for name in ("regression-smoke", "reset-smoke-env", "multiuser-smoke", "meeting-smoke", "ms-smoke"):
            assert "BLOCKED" not in labels[name], labels[name]
        # poll-smoke carries a weekday gate (run_days) — only its mode is
        # asserted so this test doesn't depend on the calendar.


@pytest.mark.asyncio
async def test_P_toggles_provider_refreshes_badge_and_drops_mismatched_selections(tmp_path):
    cfg = _ms_campaign_cfg(provider="google")
    environ, by_bearer = make_environ_both_casts(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe(by_bearer))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke", "meeting-smoke", "ms-smoke"])
    async with app.run_test(size=(200, 50)) as pilot:
        await pilot.pause()
        badge = app.query_one("#provider-badge")
        assert "provider-google" in badge.classes and "google" in str(badge.content)
        assert dict((n, str(l)) for l, n in app._harness_options())["regression-smoke"].startswith(
            "regression-smoke  (google)")
        # An explicit drawer choice of a google mode, plus one that already
        # matches microsoft.
        app._harness_selection["meeting-smoke"] = sr.HarnessSelection(mode="3-account", levels=("M1",))
        app._harness_selection["ms-smoke"] = sr.HarnessSelection(mode="default", levels=("1", "2"))

        await pilot.press("P")
        await pilot.pause()

        assert app.core.cfg.provider == "microsoft"
        assert "provider-microsoft" in badge.classes and "provider-google" not in badge.classes
        assert "microsoft" in str(badge.content)
        labels = dict((n, str(l)) for l, n in app._harness_options())
        assert labels["regression-smoke"].startswith("regression-smoke  (microsoft)")
        # the google-mode selection was dropped (a whole-campaign switch
        # must not keep a stale mode pinned), the matching one survived
        assert "meeting-smoke" not in app._harness_selection
        assert labels["meeting-smoke"].startswith("meeting-smoke  (microsoft-2-account)")
        assert app._harness_selection["ms-smoke"].levels == ("1", "2")

        await pilot.press("P")
        await pilot.pause()
        assert app.core.cfg.provider == "google"
        assert "provider-google" in badge.classes


@pytest.mark.asyncio
async def test_settings_modal_provider_field_round_trips_and_rejects_junk(tmp_path):
    cfg = make_cfg(target=MICROSOFT_TARGET)
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    notified: list[tuple[tuple, dict]] = []
    app.notify = lambda *a, **k: notified.append((a, k))
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)
        field = app.screen.query_one("#settings-provider", Input)
        assert field.value == "google"

        field.value = "outlook"
        await pilot.press("enter")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)
        assert any("google" in str(call[0]) and "microsoft" in str(call[0]) for call in notified)

        field.value = "microsoft"
        await pilot.press("enter")
        await pilot.pause()
        assert not isinstance(app.screen, sr.SettingsModal)
        assert ident.load_config(core.config_path).provider == "microsoft"
        assert core.cfg.provider == "microsoft"
        assert "provider-microsoft" in app.query_one("#provider-badge").classes


@pytest.mark.asyncio
async def test_identity_pane_title_shows_the_probe_and_rescan_keys_literally(tmp_path):
    """"IDENTITIES  [p]robe [e]scan" rendered as "IDENTITIES  robe scan"
    (2026-09-17 screenshot): Label parses console markup by default, and
    [p]/[e] are eaten as style tags. The key hints must survive."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        title = app.query_one("#identities-title")
        assert "[p]robe [e]scan" in title.visual.plain


@pytest.mark.asyncio
async def test_op_secrets_badge_names_the_current_targets_turnstile_secret(tmp_path, staging_target):
    """booking-smoke restores TURNSTILE_SECRET_<ENV> (2026-09-17), so the
    op-secrets indicator must ask for the CURRENT target's secret — on
    another target a shell with only TURNSTILE_SECRET_DEV is not
    "everything available"."""
    cfg = make_cfg(target="dev")
    environ = make_environ(cfg)  # TURNSTILE_SECRET_DEV + CLOUDFLARE_API_TOKEN
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    # `t` cycles TARGETS in order; the first live target after dev (local
    # asks for no secret, and the public tree has no other live env, so
    # staging_target may come after it).
    order = list(reg.TARGETS)
    next_target = next(t for t in order[order.index("dev") + 1:] if not reg.is_local(t))
    next_var = f"TURNSTILE_SECRET_{reg.TARGETS[next_target].wrangler_env.upper()}"
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app._op_secrets_missing() == []
        for _ in range(len(order)):
            await pilot.press("t")
            await pilot.pause()
            if app.core.cfg.target == next_target:
                break
        assert app.core.cfg.target == next_target
        assert app._op_secrets_missing() == [next_var]
        badge = app.query_one("#op-secrets-badge")
        assert "op-secrets-missing" in badge.classes and "✗" in str(badge.content)
        core.environ[next_var] = "op-injected-next-secret"
        await pilot.press("e")  # rescan re-reads the runner's env
        await pilot.pause()
        assert app._op_secrets_missing() == []
        assert "op-secrets-ok" in app.query_one("#op-secrets-badge").classes
        for _ in range(len(reg.TARGETS)):  # cycle back round to dev
            if app.core.cfg.target == "dev":
                break
            await pilot.press("t")
            await pilot.pause()
        assert app.core.cfg.target == "dev"
        assert app._op_secrets_missing() == []


@pytest.mark.asyncio
async def test_settings_modal_apply_refreshes_the_op_secrets_badge(tmp_path, staging_target):
    """2026-09-17 review fix: _refresh_op_secrets_badge was wired into
    action_change_target and action_rescan_env but not into the
    settings-apply callback (action_show_settings's _on_result) — applying a
    target change through the settings modal left the badge showing the OLD
    target's secret status until the next 't'/'e'."""
    cfg = make_cfg(target="dev")
    environ = make_environ(cfg)  # TURNSTILE_SECRET_DEV present, TURNSTILE_SECRET_STAGING absent
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app._op_secrets_missing() == []
        assert "op-secrets-ok" in app.query_one("#op-secrets-badge").classes

        await pilot.press("s")
        await pilot.pause()
        assert isinstance(app.screen, sr.SettingsModal)
        target_input = app.screen.query_one("#settings-target", Input)
        target_input.value = staging_target
        await pilot.press("enter")
        await pilot.pause()

        assert core.cfg.target == staging_target
        assert app._op_secrets_missing() == ["TURNSTILE_SECRET_STAGING"]
        badge = app.query_one("#op-secrets-badge")
        assert "op-secrets-missing" in badge.classes
        assert "✗" in str(badge.content)


# =============================================================================
# 2026-09-02: poll-smoke is captured like every other harness; the child's
# stdin is detached so a harness that would prompt (poll-smoke's mailbox-miss
# fallback) sees "not a TTY" and exits with its own message instead of
# reading keystrokes the TUI is also reading.
# =============================================================================

def test_default_execute_detaches_the_child_stdin(tmp_path):
    import os
    lines = []
    script = "import sys; print(sys.stdin.isatty()); print(repr(sys.stdin.read()))"
    # Make fd 0 a pipe with content for the duration: an inherited stdin
    # would read the sentinel back; a detached one reads nothing.
    r, w = os.pipe()
    os.write(w, b"SHOULD_NOT_BE_READ"); os.close(w)
    saved = os.dup(0)
    try:
        os.dup2(r, 0); os.close(r)
        rc = sr.default_execute([sys.executable, "-c", script], {"PATH": os.environ.get("PATH", "")},
                                str(tmp_path), lines.append)
    finally:
        os.dup2(saved, 0); os.close(saved)
    assert rc == 0
    assert lines == ["False", "''"]


def test_run_next_poll_smoke_is_captured_like_every_other_harness(tmp_path):
    cfg = make_cfg(poll_invitee_a_set="binv@example.com", poll_invitee_b_set="cinv@example.com")
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        assert argv[:3] == ("uv", "run", "bin/poll-smoke.py")
        line_sink("P1 PASS — poll created")
        line_sink("P2 PASS — booked")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, interactive_execute=fail_interactive_execute,
                      environ=environ, cfg=cfg, probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    core.enqueue(sr.QueuedRun(harness="poll-smoke", mode="default", target="dev"))
    completed = core.run_next()

    assert len(calls) == 1
    assert completed.log_path is not None and completed.log_path.exists()
    assert completed.outcome.status == "PASS"
    assert [lv.label for lv in completed.outcome.levels] == ["P1", "P2"]
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["log_path"] == str(completed.log_path)


# =============================================================================
# Identity probe URL follows the target for Google slots (a token is minted
# against one host; with meeting/poll/multiuser runnable on several targets,
# the pane must check the A/B/C tokens against the host they'll actually be
# used on). A microsoft:<letter> slot is always probed against the target
# hosting provider "microsoft" (derived from Target.providers, not hardcoded).
# =============================================================================

def test_probe_url_follows_target_for_google_slots_and_pins_the_microsoft_host(tmp_path, staging_target):
    cfg = make_cfg(target=staging_target)
    environ = make_environ(cfg, include_scheduler=True)
    probe = make_probe({environ["A_BEARER"]: cfg.google["a"],
                        environ["SCHEDULER_BEARER"]: cfg.microsoft["a"]})
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe)
    core.probe_all()
    by_bearer = {bearer: url for url, bearer in probe.calls}
    assert by_bearer[environ["A_BEARER"]] == reg.TARGETS[staging_target].scheduler_url
    assert by_bearer[environ["SCHEDULER_BEARER"]] == reg.TARGETS[MICROSOFT_TARGET].scheduler_url


def test_probe_url_is_dev_for_google_slots_on_the_dev_target(tmp_path):
    cfg = make_cfg(target="dev")
    environ = make_environ(cfg, include_scheduler=False)
    probe = make_probe({environ["A_BEARER"]: cfg.google["a"]})
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe)
    core.probe_all()
    assert probe.calls == [(reg.TARGETS["dev"].scheduler_url, environ["A_BEARER"])]


# =============================================================================
# WP1.5 review round 2: pure-function NITs (widget-id collision, the
# dotted-slot target guard, and sort order).
# =============================================================================


def test_slot_widget_id_no_collision_between_dotted_and_colon_forms():
    """NIT: "microsoft.attendee" and a hypothetical "microsoft:attendee"
    used to collide on the same widget id (both '.' and ':' mapped to '-').
    Distinct replacement characters keep them apart."""
    assert sr._slot_widget_id("microsoft.attendee") != sr._slot_widget_id("microsoft:attendee")


def test_target_name_for_slot_explicit_guard_for_a_non_identity_slot():
    """NIT: "microsoft.attendee" is not a provider:letter identity slot (it
    never logs in, is never probed) — the guard for it must be an explicit
    early return, not an accidental fallback via slot_provider() reading the
    whole dotted string as a bogus "provider"."""
    assert sr._target_name_for_slot("microsoft.attendee", "staging") == "dev"
    assert sr._target_name_for_slot("microsoft.attendee", "dev") == "dev"


def test_all_config_slots_sorts_letters_before_the_attendee_row():
    """NIT: a plain string sort put "microsoft.attendee" ('.' < ':')
    ahead of every microsoft:<letter> row, and even ahead of google:*
    rows that sort after "microsoft" — the docs sketch (and plain
    legibility) wants every real identity slot first, the informational
    attendee row last."""
    cfg = make_cfg(
        google={"a": "a@example.com"},
        microsoft={"a": "msa@example.com", "b": "msb@example.com"},
        microsoft_attendee="attendee@example.com",
    )
    slots = sr._all_config_slots(cfg)
    assert slots[-1] == "microsoft.attendee"
    assert slots.index("google:a") < slots.index("microsoft.attendee")
    assert slots.index("microsoft:a") < slots.index("microsoft.attendee")
    assert slots.index("microsoft:b") < slots.index("microsoft.attendee")


@pytest.mark.asyncio
async def test_reset_env_modal_google_mode_targets_dev(tmp_path):
    """NIT: ResetEnvModal.action_apply now derives the target from the
    resolved mode's own Mode.targets[0] instead of a hardcoded per-provider
    target literal — exercise the default (google) radio,
    which the microsoft-radio pilot test above doesn't touch, and check the
    SCHEDULER_URL the composed env actually carries."""
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append((argv, env))
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("R")
        await pilot.pause()
        assert isinstance(app.screen, sr.ResetEnvModal)
        # Default RadioButton selection is "google" — press enter without
        # touching the radio set.
        await pilot.press("enter")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert len(calls) == 1
        argv, env = calls[0]
        assert "--provider" in argv and argv[argv.index("--provider") + 1] == "google"
        assert env["SCHEDULER_URL"] == reg.TARGETS["dev"].scheduler_url


# =============================================================================
# Copying out of the TUI: Textual owns the mouse, so the log viewer offers
# "o" to hand the log to $PAGER on the real terminal (App.suspend), where
# native selection works.
# =============================================================================

@pytest.mark.asyncio
async def test_log_viewer_o_opens_the_log_in_the_pager_under_suspend(tmp_path, monkeypatch):
    monkeypatch.setenv("PAGER", "my-pager --flag")
    log = tmp_path / "x.log"
    log.write_text("L1 PASS — hi\n", encoding="utf-8")
    events = []

    @contextlib.contextmanager
    def fake_suspend():
        events.append("suspend-enter")
        yield
        events.append("suspend-exit")

    def fake_pager(argv):
        events.append(("pager", tuple(argv)))
        return 0

    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, suspend_factory=fake_suspend, pager_execute=fake_pager)
    async with app.run_test() as pilot:
        await pilot.pause()
        app.push_screen(sr.LogViewerScreen(log, "log: x"))
        await pilot.pause()
        await pilot.press("o")
        await pilot.pause()
    assert events == ["suspend-enter", ("pager", ("my-pager", "--flag", str(log))), "suspend-exit"]


# =============================================================================
# The MSA slot (2026-11-03): [microsoft].msa shows as its own identity row,
# is probed against the Microsoft host, and survives a settings apply.
# =============================================================================


def test_all_config_slots_includes_the_msa_slot_when_configured():
    cfg = make_cfg(microsoft={"a": "msa@example.com"}, microsoft_msa="me@outlook.example")
    slots = sr._all_config_slots(cfg)
    assert "microsoft:msa" in slots
    assert slots.index("microsoft:msa") > slots.index("microsoft:a")
    assert "microsoft:msa" not in sr._all_config_slots(make_cfg())


def test_msa_slot_is_probed_and_logged_in_against_the_microsoft_host():
    assert sr._target_name_for_slot("microsoft:msa", "dev") == MICROSOFT_TARGET


@pytest.mark.asyncio
async def test_settings_modal_apply_preserves_the_msa(tmp_path):
    cfg = make_cfg(microsoft_msa="me@outlook.example")
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await pilot.pause()
        assert app.screen.query_one("#settings-ms-msa", Input).value == "me@outlook.example"
        await pilot.press("enter")  # apply unchanged
        await pilot.pause()
    assert ident.load_config(core.config_path).microsoft_msa == "me@outlook.example"


@pytest.mark.asyncio
async def test_failures_only_filter_keeps_partial_rows_visible(tmp_path):
    # A PARTIAL run is not a full pass: "failures only" must still show it.
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        rows = {}
        for status in ("PARTIAL", "PASS"):
            run = sr.QueuedRun(harness="engine-smoke", mode="auto", target="dev")
            wid = await app._mount_queued_row(run)
            app._handle_completed(sr.CompletedRun(
                queued=run, outcome=reg.RunOutcome(status, (), "x"), blocked_reason=None, advisory=False,
                exit_code=0, log_path=None, duration_s=1.0, started_at=START,
            ))
            rows[status] = app.query_one(f"#{wid}", Static)
        app.action_toggle_failures_only()
        assert "hidden" not in rows["PARTIAL"].classes
        assert "hidden" in rows["PASS"].classes



# =============================================================================
# In-runner re-mint (internal design notes, T2):
# `m` on a focused identity row, the post-run offer modal, and the
# no-token-anywhere guarantee. Every re-mint goes through a fake
# remint_execute and a recording suspend factory — never a real
# mu-smoke-login.py, a real terminal hand-off or the network.
# =============================================================================


def remint_stdout(stem: str, bearer: str, refresh: str, *, email: str | None = None) -> str:
    """mu-smoke-login.py's export block for one letter, built from token()
    values in code (never a high-entropy literal: gitleaks scans bin/)."""
    minted = datetime.now(timezone.utc).isoformat(timespec="seconds")
    lines = [
        f"export SCHEDULER_URL={reg.TARGETS['dev'].scheduler_url}",
        f"export {stem}_BEARER={bearer}",
        f"export {stem}_REFRESH={refresh}",
        f"export {stem}_MINTED_AT={minted}",
    ]
    if email:
        lines.append(f"export {stem}_EXPECTED_EMAIL={email}")
    return "\n".join(lines) + "\n"


class FakeRemint:
    """A remint_execute fake: hands back `results` in order (the last one
    repeats), each a (code, stdout) pair or an exception to raise. Logs
    ("remint", letter) into the shared `events` list so a test can pin the
    order against suspend and execute."""

    def __init__(self, results, events: list | None = None):
        self.results = list(results)
        self.events = events if events is not None else []
        self.calls: list[list[str]] = []

    def __call__(self, argv, env, cwd):
        self.calls.append(list(argv))
        self.events.append(("remint", argv[3]))
        result = self.results.pop(0) if len(self.results) > 1 else self.results[0]
        if isinstance(result, BaseException):
            raise result
        return result


def recording_suspend(events: list):
    @contextlib.contextmanager
    def factory():
        events.append("suspend-enter")
        try:
            yield
        finally:
            events.append("suspend-exit")
    return factory


def capture_notices(app) -> list[tuple[str, str]]:
    notices: list[tuple[str, str]] = []

    def fake_notify(message, *args, **kwargs):
        notices.append((str(message), kwargs.get("severity", "information")))

    app.notify = fake_notify
    return notices


def row_text(app, slot: str) -> str:
    """"" while the pane is mid-rebuild (remove_children → mount)."""
    try:
        return str(identity_row(app, slot).content)
    except Exception:
        return ""


def screen_text(screen) -> str:
    return " ".join(str(w.content) for w in screen.query(Static))


def b_environ(cfg) -> dict[str, str]:
    return make_environ(cfg, B_BEARER=token("qB"), B_REFRESH=token("rB"),
                        B_EXPECTED_EMAIL=cfg.google["b"])


def two_harness_execute(events: list):
    """multiuser-smoke prints a passing M7 line, anything else passes too."""
    def execute(argv, env, cwd, line_sink):
        events.append(("execute", argv[2]))
        if "multiuser-smoke" in argv[2]:
            line_sink("  M7: PASS  (0.1s)  ")
            line_sink("TOTAL 1/1")
        else:
            line_sink("C1 PASS")
            line_sink("ALL PASS")
        return 0
    return execute


async def queue_runs(app, *runs) -> None:
    """Mount and enqueue every run BEFORE starting the drain, so the second
    run is already waiting when the first one's offer comes up."""
    for run in runs:
        await app._mount_queued_row(run)
        app.core.enqueue(run)
    app._start_queue_worker()


M7_RUN = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("7",))
CONFIG_RUN = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")


def executed(events: list) -> list[str]:
    return [e[1] for e in events if isinstance(e, tuple) and e[0] == "execute"]


@pytest.mark.asyncio
async def test_m_on_a_focused_identity_row_remints_under_suspend_then_reprobes(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    probe = make_probe({environ["A_BEARER"]: cfg.google["a"], token("nB"): cfg.google["b"]})
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe, remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        identity_row(app, "google:b").focus()
        await pilot.press("m")
        await wait_until(lambda: (sr._target_url_for_slot(cfg, "google:b"), token("nB")) in probe.calls)
        await wait_until(lambda: "google:b" in core.identity_statuses
                         and "UNPROBED" not in row_text(app, "google:b")
                         and row_text(app, "google:b") != "")
        await pilot.pause()

        assert events == ["suspend-enter", ("remint", "B"), "suspend-exit"]
        assert remint.calls[0][:4] == ["uv", "run", "bin/mu-smoke-login.py", "B"]
        assert core.identities["google:b"].bearer == token("nB")
        assert core.identity_statuses["google:b"].state.value in ("FRESH", "VALID")
        assert "google:b" in core.reminted
        # Focus survives the post-re-mint (and post-probe) re-render.
        assert isinstance(app.focused, sr.IdentityRow) and app.focused.slot == "google:b"


@pytest.mark.asyncio
async def test_identity_row_focus_survives_a_pane_rerender(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        identity_row(app, "google:c").focus()
        await pilot.pause()
        await app._render_identity_pane()
        await pilot.pause()
        assert isinstance(app.focused, sr.IdentityRow)
        assert app.focused.slot == "google:c"
        assert app.focused is identity_row(app, "google:c")  # the NEW row, not a dead one


@pytest.mark.asyncio
async def test_m_is_refused_while_the_queue_runs(tmp_path):
    cfg = make_cfg()
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))])
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        identity_row(app, "google:b").focus()
        app._worker_active = True
        await pilot.press("m")
        await pilot.pause()
        app._worker_active = False
        assert remint.calls == []
        assert any("queue" in msg and "offer" in msg for msg, _sev in notices)


@pytest.mark.asyncio
async def test_m_on_the_attendee_row_runs_nothing_and_says_why(tmp_path):
    cfg = make_cfg(microsoft_attendee="att@example.com")
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        identity_row(app, "microsoft.attendee").focus()
        await pilot.press("m")
        await pilot.pause()
        assert remint.calls == []
        assert any("microsoft.attendee" in msg for msg, _sev in notices)


@pytest.mark.asyncio
async def test_m_without_an_identity_row_focused_runs_nothing_and_says_how(tmp_path):
    cfg = make_cfg()
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        app.query_one("#harness-list", SelectionList).focus()
        await pilot.press("m")
        await pilot.pause()
        assert remint.calls == []
        assert any("identity row" in msg for msg, _sev in notices)


# -- D4 (2026-11-12): never park mid-queue. A destructive run marks its slots
# dead (no modal); a run needing one completes BLOCKED and the queue moves on;
# one offer at the end of the drain lists the slots and the blocked runs.

M1_RUN = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("1",))


def offer_up(app) -> bool:
    return screen_up(app, sr.SignInOfferModal)


def multiuser_m1_execute(events: list):
    """multiuser-smoke prints the line for whichever level it was given."""
    def execute(argv, env, cwd, line_sink):
        events.append(("execute", argv[2]))
        if "multiuser-smoke" in argv[2]:
            lvl = argv[argv.index("--levels") + 1] if "--levels" in argv else "7"
            line_sink(f"  M{lvl}: PASS  (0.1s)  ")
            line_sink("TOTAL 1/1")
        else:
            line_sink("C1 PASS")
            line_sink("ALL PASS")
        return 0
    return execute


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["y", "enter"])
async def test_no_modal_between_runs_and_the_drain_end_offer_signs_in_and_reruns(tmp_path, key):
    cfg = make_cfg()
    environ = b_environ(cfg)
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=environ, cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN, M1_RUN, CONFIG_RUN)
        await wait_until(lambda: offer_up(app))
        # Nothing parked between runs: M7 ran, M1 completed BLOCKED (B is
        # dead), config-smoke ran, and only then the offer.
        assert executed(events) == ["bin/multiuser-smoke.py", "bin/config-smoke.py"]
        rows = list(app.query(".run-result"))
        assert "status-blocked" in rows[1].classes
        assert "needs re-mint: google:b" in str(rows[1].content)
        text = screen_text(app.screen)
        assert "google:b" in text and "multiuser-smoke" in text
        assert core.identity_statuses["google:b"].detail == "offboarded by multiuser-smoke"

        await pilot.press(key)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert events == [
            ("execute", "bin/multiuser-smoke.py"),
            ("execute", "bin/config-smoke.py"),
            "suspend-enter", ("remint", "B"), "suspend-exit",
            ("execute", "bin/multiuser-smoke.py"),     # the blocked M1, re-queued
        ]
        assert core.identities["google:b"].bearer == token("nB")
        rows = list(app.query(".run-result"))
        assert len(rows) == 4 and "status-pass" in rows[3].classes


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["n", "escape"])
async def test_declining_the_drain_end_offer_leaves_the_runs_blocked(tmp_path, key):
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN, M1_RUN)
        await wait_until(lambda: offer_up(app))
        await pilot.press(key)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert remint.calls == []
        assert executed(events) == ["bin/multiuser-smoke.py"]
        rows = list(app.query(".run-result"))
        assert len(rows) == 2 and "status-blocked" in rows[1].classes
        assert "[re-mint google:b after it runs]" in str(rows[0].content)
        assert core.is_dead("google:b")


@pytest.mark.asyncio
async def test_the_drain_end_offer_alone_after_a_destructive_run_remints_the_dead_slot(tmp_path):
    # Nothing blocked, but the destroyed slot is still offered once the
    # queue drains (the old post-run offer, moved to the end).
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN, CONFIG_RUN)
        await wait_until(lambda: offer_up(app))
        assert executed(events) == ["bin/multiuser-smoke.py", "bin/config-smoke.py"]
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        assert [c[3] for c in remint.calls] == ["B"]
        assert not core.is_dead("google:b")
        assert "google:b" in core.reminted


@pytest.mark.asyncio
async def test_a_slot_destroyed_again_by_a_rerun_is_offered_again(tmp_path):
    # The re-queued M7 kills the freshly signed-in B: that is a new death
    # (a new bearer), so the drain offers it once more.
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR"))),
                         (0, remint_stdout("B", token("mB"), token("mR")))], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN, M7_RUN)
        await wait_until(lambda: offer_up(app))
        await pilot.press("y")
        await wait_until(lambda: len(executed(events)) == 2 and offer_up(app))
        await pilot.press("n")
        await wait_until(lambda: not app._worker_active)
        assert len(remint.calls) == 1
        assert core.is_dead("google:b")


@pytest.mark.asyncio
async def test_no_offer_after_a_blocked_destructive_run(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    del environ["CLOUDFLARE_API_TOKEN"]  # multiuser needs d1: Blocked, never spawns
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert "status-blocked" in list(app.query(".run-result"))[0].classes
        assert not offer_up(app)
        assert remint.calls == []


@pytest.mark.asyncio
async def test_no_offer_after_a_non_destructive_run(tmp_path):
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, CONFIG_RUN)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert executed(events) == ["bin/config-smoke.py"]
        assert not offer_up(app)
        assert remint.calls == []


def _blocked(run, missing) -> "sr.CompletedRun":
    return sr.CompletedRun(queued=run, outcome=None, blocked_reason="x", advisory=False, exit_code=None,
                           log_path=None, duration_s=0.0, started_at=START, missing_slots=tuple(missing))


def test_signin_offer_plan_unions_blocked_and_dead_slots_and_drops_non_sign_in_slots():
    a, b = M1_RUN, CONFIG_RUN
    slots, runs = sr.signin_offer_plan(
        [_blocked(a, ["google:b", "microsoft.attendee"]), _blocked(b, ["google:c"])],
        dead=("google:a", "google:b"), live=frozenset({"google:a"}))
    # google:a is live again (nothing to sign in), the attendee never signs
    # in; the rest in identity-pane order
    assert slots == ("google:b", "google:c")
    slots2, _ = sr.signin_offer_plan([_blocked(b, ["google:c"])], dead=("google:b", "google:a-dlg"),
                                     live=frozenset())
    assert slots2 == ("google:a-dlg", "google:b", "google:c")
    # a run that needs a slot no sign-in can produce is never re-queued
    assert runs == (b,)


def test_signin_offer_plan_is_empty_with_nothing_blocked_or_dead():
    assert sr.signin_offer_plan([], dead=(), live=frozenset()) == ((), ())


@pytest.mark.asyncio
async def test_interactive_delegation_kills_both_a_slots_and_b_and_a_failed_sign_in_does_not_stop_the_rest(
        tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    environ.update(A_DLG_BEARER=token("qD"), A_DLG_REFRESH=token("rD"), A_DLG_CLIENT_ID="smoke-cli-delegation")
    events: list = []

    def fake_interactive(argv, env, cwd):
        events.append(("execute", argv[2]))
        assert env["A_BEARER"] == token("qD") and env["A_CLIENT_ID"] == "smoke-cli-delegation"
        return 0

    remint = FakeRemint([(0, remint_stdout("A", token("nA"), token("nR"))), (1, ""),
                         (0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=two_harness_execute(events), interactive_execute=fake_interactive,
                     environ=environ, cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["delegation-smoke", "config-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        await queue_runs(app, sr.QueuedRun(harness="delegation-smoke", mode="default", target="dev"),
                         CONFIG_RUN)
        await wait_until(lambda: offer_up(app))
        text = screen_text(app.screen)
        assert "google:a-dlg" in text and "google:a," in text and "google:b" in text
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        # config-smoke needs google:a, which delegation's A offboard killed.
        assert events == [
            "suspend-enter", ("execute", "bin/delegation-smoke.py"), "suspend-exit",
            # one terminal hand-off for every sign-in
            "suspend-enter", ("remint", "A"), ("remint", "A_DLG"), ("remint", "B"), "suspend-exit",
            ("execute", "bin/config-smoke.py"),          # re-queued once google:a is back
        ]
        assert set(core.reminted) == {"google:a", "google:b"}
        assert core.is_dead("google:a-dlg")
        errors = [msg for msg, sev in notices if sev == "error"]
        assert any("google:a-dlg" in msg for msg in errors)
        assert any("google:a-dlg" in msg and "google:b" in msg for msg, _ in notices)   # the summary


@pytest.mark.asyncio
async def test_an_exception_in_the_offer_flow_never_stalls_the_queue(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    events: list = []
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=environ, cfg=cfg,
                     probe=make_probe({}))

    def exploding_remint(slot, target=None):
        raise RuntimeError(f"boom {environ['B_BEARER']}")

    core.remint = exploding_remint
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        await queue_runs(app, M7_RUN, CONFIG_RUN)
        await wait_until(lambda: offer_up(app))
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert executed(events) == ["bin/multiuser-smoke.py", "bin/config-smoke.py"]
        errors = [msg for msg, sev in notices if sev == "error"]
        assert any("google:b" in msg for msg in errors)
        assert not any(environ["B_BEARER"] in msg for msg, _sev in notices)


@pytest.mark.asyncio
async def test_quitting_with_the_offer_pending_never_hangs_or_reruns(tmp_path):
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, "")], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=contextlib.nullcontext)
    drains: list[float] = []
    real_drain = app._drain_queue

    def counting_drain():
        drains.append(time.monotonic())
        return real_drain()

    app._drain_queue = counting_drain  # _start_queue_worker looks it up per call

    async def session():
        async with app.run_test() as pilot:
            await pilot.pause()
            await queue_runs(app, M7_RUN, M1_RUN)
            await wait_until(lambda: offer_up(app))
            app.exit()

    await asyncio.wait_for(session(), timeout=10)
    await asyncio.sleep(0.3)  # give a wrongly-released worker time to re-run
    assert executed(events) == ["bin/multiuser-smoke.py"]
    assert remint.calls == []
    assert len(drains) == 1


def test_no_offer_once_the_app_is_closing(tmp_path):
    # Unmount can land just as the queue drains: the worker must then
    # neither push a modal on a dead app nor park on a Future nobody will
    # ever resolve.
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core)
    app.on_unmount()
    assert app._end_of_drain_offer([_blocked(M1_RUN, ["google:c"])]) == []  # never call_from_thread
    assert app._pending_offer is None


@pytest.mark.asyncio
async def test_no_token_reaches_notices_screen_or_disk_after_a_remint(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    sentinel = token("Zq")
    events: list = []
    remint = FakeRemint([
        (0, remint_stdout("B", sentinel, token("Zr"), email=cfg.google["b"])),   # google:b ok
        (1, remint_stdout("C", sentinel, token("Zr"))),                          # google:c exits 1
        (0, f"export C_BEARER={sentinel}\ngarbage {sentinel}\n"),                # google:c unparseable
    ], events)
    probe = make_probe({environ["A_BEARER"]: cfg.google["a"], sentinel: cfg.google["b"]})
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=environ, cfg=cfg,
                     probe=probe, remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        identity_row(app, "google:b").focus()
        await pilot.press("m")
        await wait_until(lambda: "google:b" in core.identity_statuses)
        for _ in range(2):
            identity_row(app, "google:c").focus()
            await pilot.press("m")
            await pilot.pause()
        await wait_until(lambda: len(remint.calls) == 3)
        await queue_runs(app, CONFIG_RUN)  # a run after the re-mint, so runs.jsonl exists
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()

        assert core.identities["google:b"].bearer == sentinel  # it did land, in memory
        assert set(core.reminted) == {"google:b"}
        assert sum(1 for _m, sev in notices if sev == "error") == 2
        for msg, _sev in notices:
            assert sentinel not in msg and token("Zr") not in msg
        rendered = "".join(str(w.content) for w in app.query("Static"))
        rendered += app.export_screenshot()
        assert sentinel not in rendered and token("Zr") not in rendered

    runs_jsonl = tmp_path / "state" / "runs.jsonl"
    assert runs_jsonl.is_file()
    for path in tmp_path.rglob("*"):
        if path.is_file():
            body = path.read_text(encoding="utf-8", errors="replace")
            assert sentinel not in body, path
            assert token("Zr") not in body, path


@pytest.mark.asyncio
async def test_footer_binds_m_and_the_title_and_login_notice_name_it(tmp_path):
    assert any(b.key == "m" and b.action == "remint_focused" and b.description == "re-mint" and b.show
               for b in sr.SmokeRunnerApp.BINDINGS)
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert "m" in app.active_bindings
        title = app.query_one("#identities-title").visual.plain
        assert "[p]robe [e]scan" in title and "[m] re-mint" in title
        notices = capture_notices(app)
        await pilot.press("l")  # nothing probed yet: every slot gets its command
        await pilot.pause()
        assert notices[-1][0].splitlines()[-1] == "or focus a row and press m to sign in from here"



# -- code-review gate fixes (2026-11-09) ---------------------------------------


@pytest.mark.asyncio
async def test_the_offer_remints_against_the_destructive_runs_target_even_after_t(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    events: list = []
    dev_url = reg.TARGETS["dev"].scheduler_url
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=environ, cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M7_RUN)  # M7_RUN.target == "dev"
        await wait_until(lambda: offer_up(app))
        app.action_change_target()     # the operator cycles away from dev meanwhile
        assert core.cfg.target != "dev"
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        argv = remint.calls[0]
        assert argv[argv.index("--url") + 1] == dev_url
        assert core.reminted["google:b"][0] == dev_url


@pytest.mark.asyncio
async def test_the_offer_waits_while_another_screen_is_open(tmp_path):
    cfg = make_cfg()
    environ = b_environ(cfg)
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=environ, cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        app.push_screen(sr.HistoryScreen(core.state_dir))
        await pilot.pause()
        await queue_runs(app, M7_RUN, CONFIG_RUN)
        await wait_until(lambda: any("google:b" in m for m, _s in notices))
        await asyncio.sleep(0.6)       # several retries' worth
        assert isinstance(app.screen, sr.HistoryScreen)
        assert sum(1 for m, _s in notices if "google:b" in m) == 1   # notified once
        await pilot.press("n")         # not an answer: nothing is on top to take it
        await asyncio.sleep(0.3)
        assert remint.calls == []

        app.pop_screen()
        await wait_until(lambda: offer_up(app))
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        assert [c[3] for c in remint.calls] == ["B"]
        assert executed(events) == ["bin/multiuser-smoke.py", "bin/config-smoke.py"]


@pytest.mark.asyncio
async def test_quitting_while_the_offer_is_deferred_never_hangs(tmp_path):
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, "")], events)
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=contextlib.nullcontext)

    async def session():
        async with app.run_test() as pilot:
            await pilot.pause()
            notices = capture_notices(app)
            app.push_screen(sr.HistoryScreen(core.state_dir))
            await pilot.pause()
            await queue_runs(app, M7_RUN, CONFIG_RUN)
            await wait_until(lambda: any("google:b" in m for m, _s in notices))
            app.exit()

    await asyncio.wait_for(session(), timeout=10)
    await asyncio.sleep(0.3)
    assert executed(events) == ["bin/multiuser-smoke.py", "bin/config-smoke.py"]
    assert remint.calls == []


@pytest.mark.asyncio
async def test_an_identity_render_caught_by_shutdown_stops_quietly(tmp_path):
    """Quitting while a pane re-render is in flight (a post-run re-probe
    scheduled it): app.exit() makes every widget report detached
    (is_attached is False once app._exit is set), so the render's next row
    mount raised MountError, which the render worker turned into a crash on
    the way out (the an internal PR CI flake). Quit exactly between its awaits."""
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        container = app.query_one("#identity-rows")
        real_remove_children = container.remove_children

        async def remove_children_then_quit():
            await real_remove_children()
            app.exit()

        container.remove_children = remove_children_then_quit
        await app._render_identity_pane()  # must stop, not raise MountError
        assert not container.is_attached


@pytest.mark.asyncio
async def test_quitting_mid_batch_enqueue_stops_the_batch_quietly(tmp_path):
    """Same class as the identity render: a multi-run batch mounts one
    queued row per run with awaits between, so a quit after the first row
    made the next #results mount raise MountError. The batch stops: nothing
    more is queued and no drain starts."""
    cfg = make_cfg()
    events: list = []
    core = make_core(tmp_path, execute=two_harness_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        enqueued: list = []
        real_enqueue = core.enqueue

        def enqueue_then_quit(run):
            real_enqueue(run)
            enqueued.append(run)
            app.exit()

        core.enqueue = enqueue_then_quit
        await app._enqueue_batch_and_start([CONFIG_RUN, CONFIG_RUN])  # must stop, not raise
        assert enqueued == [CONFIG_RUN]
        assert not app._worker_active
    assert executed(events) == []


@pytest.mark.asyncio
async def test_copy_ready_commands_name_each_slots_own_client(tmp_path):
    # D1: a gated A_* export is seeded as google:a-dlg; google:a is then not
    # signed in, and its command carries no --client-id. The a-dlg command
    # names the configured delegation client, not whatever the env carried.
    cfg = make_cfg()
    environ = make_environ(cfg, A_CLIENT_ID="deleg-client")
    probe = make_probe({environ["A_BEARER"]: "someone-else@example.com"})  # a-dlg reads WRONG_ACCOUNT
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "WRONG_ACCOUNT" in row_text(app, "google:a-dlg"))
        assert "mu-smoke-login.py A_DLG" in row_text(app, "google:a-dlg")
        assert "--client-id smoke-cli-delegation" in row_text(app, "google:a-dlg")
        assert "ABSENT" in row_text(app, "google:a") and "--client-id" not in row_text(app, "google:a")
        notices = capture_notices(app)
        await pilot.press("l")
        await pilot.pause()
        lines = notices[-1][0].splitlines()
        dlg = [ln for ln in lines if ln.startswith("google:a-dlg:")]
        plain = [ln for ln in lines if ln.startswith("google:a:")]
        assert dlg and "--client-id smoke-cli-delegation" in dlg[0]
        assert plain and "--client-id" not in plain[0]


@pytest.mark.asyncio
async def test_the_harness_list_has_focus_at_startup_not_an_identity_row(tmp_path):
    # Identity rows became focusable for `m`; Textual's auto-focus would
    # then land on the first one, and space at launch would select nothing.
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app.focused is app.query_one("#harness-list", SelectionList)


@pytest.mark.asyncio
async def test_a_focused_identity_row_is_visibly_styled(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=b_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        unfocused_bg = identity_row(app, "google:a").styles.background
        identity_row(app, "google:b").focus()
        await pilot.pause()
        assert identity_row(app, "google:b").styles.background != unfocused_bg
        assert identity_row(app, "google:a").styles.background == unfocused_bg




# --- identity pane: the campaign provider's rows first ----------------------
# A pane full of stale Google rows pushed the Microsoft rows off screen in an
# ms campaign (2026-11-09).

def test_slot_sort_key_puts_the_campaign_providers_slots_first():
    slots = ["google:a", "google:b", "microsoft:a", "microsoft:msa", "microsoft.attendee"]
    ms_first = sorted(slots, key=lambda s: sr._slot_sort_key(s, "microsoft"))
    assert ms_first == ["microsoft:a", "microsoft:msa", "microsoft.attendee", "google:a", "google:b"]
    g_first = sorted(slots, key=lambda s: sr._slot_sort_key(s, "google"))
    assert g_first == ["google:a", "google:b", "microsoft:a", "microsoft:msa", "microsoft.attendee"]
    # the default (no provider) keeps the old order: google first
    assert sorted(slots, key=sr._slot_sort_key) == g_first


def _identity_slots_in_order(app) -> list[str]:
    return [r.slot for r in app.query("#identity-rows .identity-row")]


@pytest.mark.asyncio
async def test_identity_pane_orders_rows_by_campaign_provider_and_follows_P(tmp_path):
    cfg = _ms_campaign_cfg(provider="microsoft")
    environ, by_bearer = make_environ_both_casts(cfg)
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe(by_bearer))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test(size=(200, 50)) as pilot:
        await pilot.pause()
        await wait_until(lambda: _identity_slots_in_order(app))
        order = _identity_slots_in_order(app)
        assert order[0].startswith("microsoft"), order
        assert max(i for i, s in enumerate(order) if s.startswith("microsoft")) < \
            min(i for i, s in enumerate(order) if s.startswith("google")), order

        await pilot.press("P")
        await pilot.pause()
        await wait_until(lambda: _identity_slots_in_order(app)[:1] == ["google:a"])
        order = _identity_slots_in_order(app)
        assert max(i for i, s in enumerate(order) if s.startswith("google")) < \
            min(i for i, s in enumerate(order) if s.startswith("microsoft")), order


# -- A run missing a slot (2026-11-12 D4): BLOCKED at once, the queue moves
# on, and the sign-in is offered when it drains, then the run re-runs.

@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["y", "enter"])
async def test_a_run_missing_a_slot_is_blocked_then_signed_in_and_rerun_at_drain_end(tmp_path, key):
    cfg = make_cfg()
    environ = make_environ(cfg)  # A only: multiuser's B is missing
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR")))], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=environ, cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "config-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M1_RUN, CONFIG_RUN)
        await wait_until(lambda: offer_up(app))
        assert executed(events) == ["bin/config-smoke.py"]   # M1 blocked, config ran
        text = screen_text(app.screen)
        assert "google:b" in text and "multiuser-smoke" in text
        await pilot.press(key)
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert events[1:] == ["suspend-enter", ("remint", "B"), "suspend-exit",
                              ("execute", "bin/multiuser-smoke.py")]
        rows = list(app.query(".run-result"))
        assert "status-blocked" in rows[0].classes and "status-pass" in rows[-1].classes


@pytest.mark.asyncio
async def test_a_failed_drain_end_sign_in_leaves_the_run_blocked_and_never_loops(tmp_path):
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(1, "")], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=make_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"],
                            suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, M1_RUN)
        await wait_until(lambda: offer_up(app))
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert executed(events) == []
        assert len(remint.calls) == 1
        rows = list(app.query(".run-result"))
        assert len(rows) == 1 and "status-blocked" in rows[0].classes
        assert not offer_up(app)


DECLINE_RUN = sr.QueuedRun(harness="booking-smoke", mode="decline", target="dev")


@pytest.mark.asyncio
async def test_a_run_whose_sign_in_failed_is_rerun_when_a_later_offer_signs_it_in(tmp_path):
    # Review fix 3. Round 1: booking decline is BLOCKED on C, M7 on B; B
    # signs in, C fails, so only M7 re-runs. M7 kills B again, so round 2
    # offers B, and C again for the still-blocked decline run; both sign in
    # and the decline run re-runs. The bug dropped the decline run after
    # round 1: C was never offered again and the run never re-ran.
    cfg = make_cfg()
    events: list = []
    remint = FakeRemint([(0, remint_stdout("B", token("nB"), token("nR"))),
                         (1, ""),
                         (0, remint_stdout("B", token("mB"), token("mR"))),
                         (0, remint_stdout("C", token("nC"), token("nD"), email=cfg.google["c"]))], events)
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=make_environ(cfg), cfg=cfg,
                     probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke", "booking-smoke"],
                            suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await queue_runs(app, DECLINE_RUN, M7_RUN)
        await wait_until(lambda: offer_up(app))
        assert executed(events) == []
        await pilot.press("y")
        await wait_until(lambda: len(executed(events)) == 1 and offer_up(app))
        assert executed(events) == ["bin/multiuser-smoke.py"]
        text = screen_text(app.screen)
        assert "google:b" in text and "google:c" in text and "booking-smoke" in text
        await pilot.press("y")
        await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        assert [c[3] for c in remint.calls] == ["B", "C", "B", "C"]
        assert executed(events) == ["bin/multiuser-smoke.py", "bin/booking-smoke.py"]


# -- M (D2): sign in every slot of the campaign provider, one hand-off -------

@pytest.mark.asyncio
async def test_M_lists_the_providers_slots_and_skips_fresh_ones_by_default(tmp_path):
    cfg = make_cfg()
    now = START.isoformat()
    environ = make_environ(cfg, include_scheduler=False, A_MINTED_AT=now)
    events: list = []
    remint = FakeRemint([(0, remint_stdout("A_DLG", token("nD"), token("nE"))),
                         (0, remint_stdout("B", token("nB"), token("nR"))),
                         (1, "")], events)
    probe = make_probe({environ["A_BEARER"]: cfg.google["a"]})
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=probe, remint_execute=remint,
                     clock=lambda: START)
    app = sr.SmokeRunnerApp(core, suspend_factory=recording_suspend(events))
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: core.identity_statuses.get("google:a") is not None
                         and core.identity_statuses["google:a"].state.value == "FRESH")
        notices = capture_notices(app)
        await pilot.press("M")
        await wait_until(lambda: screen_up(app, sr.SignInAllModal))
        modal = app.screen
        assert modal.todo == ("google:a-dlg", "google:b", "google:c")
        assert modal.fresh == ("google:a",)
        text = screen_text(modal)
        assert "google:b" in text and "google:a (FRESH)" in text
        assert "microsoft" not in text              # the campaign provider's slots only
        await pilot.press("y")
        await wait_until(lambda: len(remint.calls) == 3)
        await pilot.pause()

        assert events == ["suspend-enter", ("remint", "A_DLG"), ("remint", "B"), ("remint", "C"),
                          "suspend-exit"]
        assert core.identities["google:b"].bearer == token("nB")
        assert core.identities["google:a-dlg"].bearer == token("nD")
        # one failed sign-in didn't stop the rest; the summary names each
        assert any("google:c" in m and "google:b" in m for m, _ in notices), notices


@pytest.mark.asyncio
async def test_M_all_including_fresh_signs_in_every_slot(tmp_path):
    cfg = make_cfg(google={"a": "a@example.com", "b": "b@example.com"})
    environ = make_environ(cfg, include_scheduler=False, A_MINTED_AT=START.isoformat())
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({environ["A_BEARER"]: "a@example.com"}),
                     remint_execute=remint, clock=lambda: START)
    app = sr.SmokeRunnerApp(core, suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await wait_until(lambda: "google:a" in core.identity_statuses)
        await pilot.press("M")
        await wait_until(lambda: screen_up(app, sr.SignInAllModal))
        await pilot.press("a")
        await wait_until(lambda: len(remint.calls) == 3)
        assert [c[3] for c in remint.calls] == ["A", "A_DLG", "B"]


@pytest.mark.asyncio
async def test_M_cancel_signs_in_nothing(tmp_path):
    cfg = make_cfg()
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("M")
        await wait_until(lambda: screen_up(app, sr.SignInAllModal))
        await pilot.press("escape")
        await pilot.pause()
        assert remint.calls == []


@pytest.mark.asyncio
async def test_M_follows_the_selected_harnesses_and_the_campaign_provider(tmp_path):
    cfg = _ms_campaign_cfg(provider="microsoft", microsoft_msa="me@outlook.example")
    remint = FakeRemint([(0, "")])
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}), remint_execute=remint)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "delegation-smoke"],
                            suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("M")    # nothing selected: any harness
        await wait_until(lambda: screen_up(app, sr.SignInAllModal))
        assert app.screen.todo == ("microsoft:a", "microsoft:a-dlg", "microsoft:b", "microsoft:msa")
        await pilot.press("escape")
        await pilot.pause()
        app.query_one("#harness-list", SelectionList).select("config-smoke")
        await pilot.press("M")    # only what the selection projects
        await wait_until(lambda: screen_up(app, sr.SignInAllModal))
        assert app.screen.todo == ("microsoft:a",)


@pytest.mark.asyncio
async def test_M_is_refused_while_the_queue_runs(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        notices = capture_notices(app)
        app._worker_active = True
        await pilot.press("M")
        await pilot.pause()
        app._worker_active = False
        assert not isinstance(app.screen, sr.SignInAllModal)
        assert any("queue" in m for m, _s in notices)


# -- a (D5): select every runnable mode of the campaign provider and target --

@pytest.mark.asyncio
async def test_a_selects_every_runnable_mode_and_r_runs_them_in_plan_order(tmp_path, dev_google_only):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    calls: list = []

    def execute(argv, env, cwd, line_sink):
        calls.append(tuple(argv))
        line_sink("C1 PASS")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=execute, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke", "config-smoke", "ms-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("a")
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        # ms-smoke has only a Microsoft mode: not this campaign's
        assert set(sl.selected) == {"engine-smoke", "config-smoke"}
        assert app._run_all["engine-smoke"] == ("auto", "fanout")
        labels = [str(o.prompt) for o in sl._options]
        assert any("engine-smoke" in lb and "all: auto, fanout" in lb for lb in labels)
        await pilot.press("r")
        await wait_until(lambda: not app._worker_active and len(calls) == 3)
        assert [(c[2], "--phase" in c) for c in calls] == [
            ("bin/engine-smoke.py", False), ("bin/engine-smoke.py", True), ("bin/config-smoke.py", False)]


@pytest.mark.asyncio
async def test_a_skips_modes_blocked_by_config_but_keeps_ones_missing_a_sign_in(tmp_path, dev_google_only):
    cfg = make_cfg()
    environ = make_environ(cfg, include_scheduler=False)
    del environ["CLOUDFLARE_API_TOKEN"]          # engine-smoke needs d1: config-blocked
    core = make_core(tmp_path, environ=environ, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke", "multiuser-smoke", "config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("a")
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        assert "engine-smoke" not in sl.selected
        # multiuser needs d1 too (blocked); config-smoke only needs A
        assert set(sl.selected) == {"config-smoke"}

    environ2 = make_environ(cfg, include_scheduler=False)        # B never signed in
    core2 = make_core(tmp_path / "2", environ=environ2, cfg=cfg, probe=make_probe({}))
    app2 = sr.SmokeRunnerApp(core2, harness_names=["multiuser-smoke"])
    async with app2.run_test() as pilot:
        await pilot.pause()
        await pilot.press("a")
        await pilot.pause()
        assert set(app2.query_one("#harness-list", SelectionList).selected) == {"multiuser-smoke"}


@pytest.mark.asyncio
async def test_the_drawer_and_P_drop_a_run_all_selection(tmp_path, dev_google_only):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg, include_scheduler=False), cfg=cfg,
                     probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["engine-smoke", "config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("a")
        await pilot.pause()
        assert "engine-smoke" in app._run_all
        await pilot.press("P")
        await pilot.pause()
        assert app._run_all == {}


@pytest.mark.asyncio
async def test_footer_binds_M_and_a(tmp_path):
    assert any(b.key == "M" and b.action == "signin_all" and b.show for b in sr.SmokeRunnerApp.BINDINGS)
    assert any(b.key == "a" and b.action == "select_all_runnable" and b.show
               for b in sr.SmokeRunnerApp.BINDINGS)
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert "M" in app.active_bindings and "a" in app.active_bindings
        title = app.query_one("#identities-title").visual.plain
        assert "[M] sign in all" in title


@pytest.mark.asyncio
async def test_identity_pane_shows_the_delegation_slots(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert "a@example.com" in row_text(app, "google:a-dlg")
        assert "mu-smoke-login.py A_DLG" in row_text(app, "google:a-dlg")
        assert "microsoft:a-dlg" in identity_pane_text(app)


@pytest.mark.asyncio
async def test_settings_edits_the_delegation_clients(tmp_path):
    cfg = make_cfg(google_delegation_client="g-dlg")
    config_path = tmp_path / "config.toml"
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}),
                     config_path=config_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await wait_until(lambda: screen_up(app, sr.SettingsModal))
        assert app.screen.query_one("#settings-google-dlg-client", Input).value == "g-dlg"
        app.screen.query_one("#settings-ms-dlg-client", Input).value = "m-dlg"
        await pilot.press("enter")
        await wait_until(lambda: not isinstance(app.screen, sr.SettingsModal))
        loaded = ident.load_config(config_path)
        assert loaded.google_delegation_client == "g-dlg"
        assert loaded.microsoft_delegation_client == "m-dlg"


@pytest.mark.asyncio
async def test_settings_edits_microsoft_b_upn(tmp_path):
    cfg = make_cfg(microsoft_b_upn="bob.upn@x.example")
    core = make_core(tmp_path, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"], suspend_factory=contextlib.nullcontext)
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("s")
        await wait_until(lambda: screen_up(app, sr.SettingsModal))
        assert app.screen.query_one("#settings-ms-b-upn", Input).value == "bob.upn@x.example"



# =============================================================================
# "Run with args…" (custom run, key c)
# =============================================================================


def test_prefill_args_is_what_a_normal_run_passes():
    run = sr.QueuedRun(harness="regression-smoke", mode="microsoft", target=MICROSOFT_TARGET, levels=("3", "4"))
    assert sr.prefill_args(run) == "--provider microsoft --levels 3,4"
    reset = sr.QueuedRun(harness="reset-smoke-env", mode="google", target="dev", extra_args=("--dry-run",))
    assert sr.prefill_args(reset) == "--provider google --dry-run"


def test_custom_run_parses_shlex_and_derives_levels():
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
    run = sr.custom_run(base, "--provider google --levels '1,7'")
    assert run.custom_args == ("--provider", "google", "--levels", "1,7")
    assert run.levels == ("1", "7")
    assert run.extra_args == ()
    assert sr.custom_run(base, "--provider google").levels is None


@pytest.mark.parametrize("text,needle", [
    ("--provider microsoft", "--provider"),
    ("--levels '1", "quot"),
    ("", "--provider"),     # empty is fine for google... but multiuser microsoft mode needs it (below)
])
def test_custom_run_refusals(text, needle):
    mode = "microsoft" if text == "" else "default"
    target = MICROSOFT_TARGET if mode == "microsoft" else "dev"
    base = sr.QueuedRun(harness="multiuser-smoke", mode=mode, target=target)
    with pytest.raises(sr.CustomArgsRefused) as ei:
        sr.custom_run(base, text)
    assert needle in str(ei.value)


def test_custom_meeting_run_with_one_scenario_passes(tmp_path):
    """meeting-smoke's levels live on its modes: a custom --levels 2A must be
    the expected level set, so a passing 2A run is PASS, not SUSPECT."""
    cfg = make_cfg()
    environ = make_environ(cfg, B_BEARER=token("qB"), B_REFRESH=token("rB"), B_EXPECTED_EMAIL=cfg.google["b"],
                           C_BEARER=token("qC"), C_REFRESH=token("rC"), C_EXPECTED_EMAIL=cfg.google["c"])

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("  2A: PASS  (0.1s)  ")
        line_sink("TOTAL pass=1 skipped=0 of 1")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    base = sr.QueuedRun(harness="meeting-smoke", mode="2-account", target="dev")
    run = sr.custom_run(base, "--accounts 2 --provider google --levels 2A")
    assert run.levels == ("2A",)
    core.enqueue(run)
    assert core.run_next().outcome.status == "PASS"


def test_custom_run_shell_metacharacters_are_plain_argv():
    base = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    run = sr.custom_run(base, "; rm -rf / && echo $(whoami)")
    assert run.custom_args == (";", "rm", "-rf", "/", "&&", "echo", "$(whoami)")


def test_run_next_custom_run_spawns_the_rows_script_with_exactly_those_args(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append((argv, env))
        line_sink("C1 PASS")
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, environ=environ, cfg=cfg, probe=make_probe({}))
    base = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    core.enqueue(sr.custom_run(base, "--whatever 'a b'"))
    completed = core.run_next()
    argv, env = calls[0]
    assert argv == ("uv", "run", "bin/config-smoke.py", "--whatever", "a b")
    assert env["A_BEARER"] == environ["A_BEARER"]          # the normal composed token env
    assert env["SCHEDULER_URL"] == reg.TARGETS["dev"].scheduler_url
    assert completed.outcome.status == "PASS"
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["custom"] is True
    assert rec["custom_args"] == ["--whatever", "a b"]


def test_runs_jsonl_marks_a_normal_run_not_custom(tmp_path):
    cfg = make_cfg()

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    core.run_next()
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["custom"] is False
    assert rec["custom_args"] is None


def test_custom_run_blocked_like_a_normal_run_when_an_identity_is_missing(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, execute=fail_execute, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
    core.enqueue(sr.custom_run(base, "--provider google --levels 1"))
    completed = core.run_next()
    assert completed.outcome is None and "google:b" in completed.missing_slots


def test_custom_m7_marks_b_dead_from_the_args_actually_passed(tmp_path):
    cfg = make_cfg()
    events: list = []
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}))
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
    core.enqueue(sr.custom_run(base, "--provider google --levels 7"))
    core.run_next()
    assert core.is_dead("google:b")


def test_custom_m1_leaves_b_alive(tmp_path):
    cfg = make_cfg()
    events: list = []
    core = make_core(tmp_path, execute=multiuser_m1_execute(events), environ=b_environ(cfg), cfg=cfg,
                     probe=make_probe({}))
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("7",))
    core.enqueue(sr.custom_run(base, "--provider google --levels 1"))
    core.run_next()
    assert not core.is_dead("google:b")


def test_custom_meeting_find_skip_to_destroys_nothing():
    """--skip-to resumes after S1, the only step that offboards C."""
    base = sr.QueuedRun(harness="meeting-find-smoke", mode="default", target="dev")
    assert sr._token_destructive_slots_for(base, make_cfg()) != ()
    run = sr.custom_run(base, "--provider google --skip-to S3")
    assert sr._token_destructive_slots_for(run, make_cfg()) == ()


def _quiet_execute(code):
    def execute(argv, env, cwd, line_sink):
        line_sink("planned levels: 1,2")
        return code
    return execute


@pytest.mark.parametrize("harness_name,mode,text", [
    ("regression-smoke", "google", "--provider google --dry-run"),
    ("regression-smoke", "google", "--provider google --self-test"),
    ("multiuser-smoke", "default", "--provider google --levels 7 --dry-run"),
    ("meeting-smoke", "2-account", "--accounts 2 --provider google --dry-run"),
])
def test_custom_dry_run_exit_0_is_dry_run(tmp_path, harness_name, mode, text):
    cfg = make_cfg()
    environ, _ = make_environ_both_casts(cfg)
    core = make_core(tmp_path, execute=_quiet_execute(0), environ=environ, cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.custom_run(sr.QueuedRun(harness=harness_name, mode=mode, target="dev"), text))
    assert core.run_next().outcome.status == "DRY_RUN"
    rec = json.loads((tmp_path / "state" / "runs.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert rec["status"] == "DRY_RUN"


def test_custom_dry_run_of_an_interactive_harness_is_dry_run(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg, A_DLG_BEARER=token("qD"), A_DLG_REFRESH=token("rD"),
                           A_DLG_EXPECTED_EMAIL=cfg.google["a"], A_DLG_CLIENT_ID="smoke-cli-delegation",
                           B_BEARER=token("qB"), B_REFRESH=token("rB"), B_EXPECTED_EMAIL=cfg.google["b"])
    core = make_core(tmp_path, interactive_execute=lambda argv, env, cwd: 0, environ=environ, cfg=cfg,
                     probe=make_probe({}))
    run = sr.custom_run(sr.QueuedRun(harness="delegation-smoke", mode="default", target="dev"),
                        "--provider google --dry-run")
    core.enqueue(run)
    completed = core.run_next()
    assert completed.blocked_reason is None, completed.blocked_reason
    assert completed.outcome.status == "DRY_RUN"


def test_custom_dry_run_that_fails_stays_fail(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, execute=_quiet_execute(1), cfg=cfg, probe=make_probe({}))
    core.enqueue(sr.custom_run(sr.QueuedRun(harness="regression-smoke", mode="google", target="dev"),
                               "--provider google --dry-run"))
    assert core.run_next().outcome.status == "FAIL"


@pytest.mark.asyncio
async def test_rich_markup_in_custom_args_is_shown_literally(tmp_path):
    cfg = make_cfg()
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("TOTAL 0/0 wall=0s")
        return 1

    core = make_core(tmp_path, execute=fake_execute, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        # The modal's refusal echoes the args.
        await _open_custom_modal(app, pilot)
        field = app.screen.query_one("#custom-args", Input)
        field.value = "--provider '[/]'"
        field.focus()
        await pilot.press("enter")
        await pilot.pause()
        assert "[/]" in str(app.screen.query_one("#custom-error", Static).render())
        # A queued (and completed) row carries them in its label and tag.
        field.value = "--provider google --levels '[/]'"
        await pilot.press("enter")
        await wait_until(lambda: calls and not app._worker_active)
        await pilot.pause()
        row = list(app.query(".run-result"))[0]
        assert "[/]" in str(row.render())
        # History re-reads runs.jsonl, which keeps them.
        await pilot.press("h")
        await wait_until(lambda: screen_up(app, sr.HistoryScreen))
        await pilot.pause()
        table = app.screen.query_one("#history-table")
        assert any("[/]" in str(c) for c in table.get_row_at(0))


@pytest.mark.asyncio
async def test_markup_in_a_completed_rows_detail_and_chips_is_shown_literally(tmp_path):
    """Exit 0 with L1 only, against custom --levels '[/x]': the detail names
    the missing '[/x]' and must not raise MarkupError (which left the row
    running and dropped the rest of the queue)."""
    cfg = make_cfg()
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("│ L1 │ PASS │ 200 │ 3 │ 0 │ 1.0 │ ok │")
        line_sink("TOTAL 1/1 wall=0.1s")
        return 0

    core = make_core(tmp_path, execute=fake_execute, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    notes: list[str] = []
    real_notify = app.notify
    app.notify = lambda message, *a, **k: (notes.append(str(message)), real_notify(message, *a, **k))
    async with app.run_test() as pilot:
        await pilot.pause()
        base = sr.QueuedRun(harness="regression-smoke", mode="google", target="dev")
        await queue_runs(app, sr.custom_run(base, "--provider google --levels '[/x]'"), CONFIG_RUN)
        await wait_until(lambda: len(calls) == 2 and not app._worker_active)
        await pilot.pause()
        rows = list(app.query(".run-result"))
        text = str(rows[0].render())
        assert "missing [/x]" in text
        assert "--levels '[/x]'" in text          # the tag shows the args as typed, no "\\["
        assert "status-running" not in rows[0].classes
        assert not any("unexpected error" in n for n in notes)


@pytest.mark.parametrize("flag", ["--dry-run", "--self-test"])
def test_custom_destructive_levels_with_a_no_network_flag_destroy_nothing(flag):
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
    run = sr.custom_run(base, f"--provider google --levels 7 {flag}")
    assert sr._token_destructive_slots_for(run, make_cfg()) == ()


def test_plan_queue_never_splits_a_custom_run_but_still_defers_it():
    base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
    custom = sr.custom_run(base, "--provider google --levels 7,1")
    planned = sr.plan_queue([custom, _qr("config-smoke")])
    assert planned == [_qr("config-smoke"), custom]


def test_custom_reset_classifies_against_its_own_flags(tmp_path):
    """--clear-all among the custom args needs its cleared-all line, exactly
    as the reset modal's flag does."""
    cfg = make_cfg()

    def fake_execute(argv, env, cwd, line_sink):
        line_sink("seeded 80 events across 2026-09-07 → 2026-10-05")
        return 0

    core = make_core(tmp_path, execute=fake_execute, cfg=cfg, probe=make_probe({}))
    base = sr.QueuedRun(harness="reset-smoke-env", mode="google", target="dev")
    core.enqueue(sr.custom_run(base, "--provider google --clear-all"))
    assert core.run_next().outcome.status == "SUSPECT"


async def _open_custom_modal(app, pilot, index: int = 0):
    sl = app.query_one("#harness-list", SelectionList)
    sl.focus()
    sl.highlighted = index
    await pilot.pause()
    await pilot.press("c")
    await wait_until(lambda: screen_up(app, sr.CustomRunModal))


@pytest.mark.asyncio
async def test_c_opens_the_custom_run_modal_prefilled_and_enter_queues_it(tmp_path):
    cfg = make_cfg()
    calls = []

    def fake_execute(argv, env, cwd, line_sink):
        calls.append(argv)
        line_sink("ALL PASS")
        return 0

    core = make_core(tmp_path, execute=fake_execute, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        app._harness_selection["regression-smoke"] = sr.HarnessSelection(mode="google", levels=("3", "4"))
        await _open_custom_modal(app, pilot, index=1)
        field = app.screen.query_one("#custom-args", Input)
        assert field.value == "--provider google --levels 3,4"
        field.value = "--provider google --levels 8 --keep-artifacts"
        field.focus()
        await pilot.press("enter")
        await wait_until(lambda: not isinstance(app.screen, sr.CustomRunModal))
        await wait_until(lambda: calls and not app._worker_active)
        await pilot.pause()
        assert calls[0] == ("uv", "run", "bin/regression-smoke.py", "--provider", "google",
                            "--levels", "8", "--keep-artifacts")
        rows = list(app.query(".run-result"))
        assert len(rows) == 1
        assert "custom: --provider google --levels 8 --keep-artifacts" in str(rows[0].content)


@pytest.mark.asyncio
async def test_custom_run_modal_refuses_a_retarget_and_queues_nothing(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, execute=fail_execute, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await _open_custom_modal(app, pilot)
        field = app.screen.query_one("#custom-args", Input)
        field.value = "--provider microsoft"
        field.focus()
        await pilot.press("enter")
        await pilot.pause()
        assert isinstance(app.screen, sr.CustomRunModal)
        assert "--provider" in str(app.screen.query_one("#custom-error", Static).content)
        assert core.queue == [] and list(app.query(".run-result")) == []
        await pilot.press("escape")
        await wait_until(lambda: not isinstance(app.screen, sr.CustomRunModal))
        assert core.queue == [] and list(app.query(".run-result")) == []


@pytest.mark.asyncio
async def test_custom_run_modal_presets_edit_the_field(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, execute=fail_execute, cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["regression-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await _open_custom_modal(app, pilot)
        presets = app.screen.query_one("#custom-presets")
        flags = [p.flag for p in reg.HARNESSES["regression-smoke"].presets]
        presets.focus()
        presets.highlighted = flags.index("--keep-artifacts")
        await pilot.press("enter")
        await pilot.pause()
        assert isinstance(app.screen, sr.CustomRunModal)
        assert app.screen.query_one("#custom-args", Input).value == "--provider google --keep-artifacts"


@pytest.mark.asyncio
async def test_a_blocked_custom_run_keeps_its_custom_tag(tmp_path):
    cfg = make_cfg()
    core = make_core(tmp_path, execute=fail_execute, environ=make_environ(cfg), cfg=cfg, probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["multiuser-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        base = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev")
        await queue_runs(app, sr.custom_run(base, "--provider google --levels 1"))
        await wait_until(lambda: offer_up(app))   # B is not signed in: the drain-end offer
        row = list(app.query(".run-result"))[0]
        assert "status-blocked" in row.classes
        assert "[custom: --provider google --levels 1]" in str(row.content)


@pytest.mark.asyncio
async def test_history_screen_tags_custom_runs(tmp_path):
    state_dir = tmp_path / "state"
    state_dir.mkdir(parents=True)
    rec = {"ts": "2026-01-01T00:00:00+00:00", "harness": "regression-smoke", "mode": "google",
           "target": "dev", "status": "PASS", "log_path": None,
           "custom": True, "custom_args": ["--levels", "8", "--keep-artifacts"]}
    (state_dir / "runs.jsonl").write_text(json.dumps(rec) + "\n", encoding="utf-8")
    core = make_core(tmp_path, cfg=make_cfg(), probe=make_probe({}))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        await pilot.press("h")
        await wait_until(lambda: screen_up(app, sr.HistoryScreen))
        table = app.screen.query_one("#history-table")
        row = [str(c) for c in table.get_row_at(0)]
        assert "custom: --levels 8 --keep-artifacts" in row

if __name__ == "__main__":
    sys.exit(__import__("pytest").main([__file__, "-v"]))


# -- kill switch (K): interrupt the running harness, drop the queue ---------

import signal as _signal


class _FakeProc:
    pid = 4242


def test_default_execute_starts_its_own_process_group_and_reports_the_proc(monkeypatch):
    # Its own session (pgid == pid), so the kill switch can signal the whole
    # group: `uv run` and the python harness under it alike.
    seen = {}

    class _Popen:
        def __init__(self, argv, **kw):
            seen.update(kw)
            self.pid = 777
            self.stdout = iter(["one\n"])

        def wait(self):
            return 0

    monkeypatch.setattr(sr.subprocess, "Popen", _Popen)
    got = []
    lines = []
    rc = sr.default_execute(["x"], {}, "/", lines.append, on_spawn=got.append)
    assert rc == 0 and lines == ["one"]
    assert seen.get("start_new_session") is True
    assert [p.pid for p in got] == [777]


def _blocking_core(tmp_path):
    cfg = make_cfg()
    environ = make_environ(cfg)
    started, release = threading.Event(), threading.Event()
    holder = {}

    def execute(argv, env, cwd, line_sink):
        holder["core"].register_process(_FakeProc())
        started.set()
        release.wait(timeout=5)
        line_sink("C1 PASS")
        return -2  # killed by SIGINT
    core = make_core(tmp_path, execute=execute, environ=environ, cfg=cfg,
                     probe=make_probe({environ["A_BEARER"]: cfg.google["a"]}))
    holder["core"] = core
    signals = []
    core.killpg = lambda pid, sig: signals.append((pid, sig))
    return core, started, release, signals


def test_kill_interrupts_then_force_kills_and_drops_the_queue(tmp_path):
    core, started, release, signals = _blocking_core(tmp_path)
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("c", core.run_next()))
    t.start()
    assert started.wait(3)
    assert core.kill() == "interrupt"
    assert signals == [(4242, _signal.SIGINT)] and core.queue == []
    assert core.kill() == "force"
    assert signals[-1] == (4242, _signal.SIGKILL)
    release.set()
    t.join(3)
    c = out["c"]
    assert c.outcome.status == "FAIL" and "killed" in c.outcome.detail
    # The next run starts clean: no kill carried over.
    assert core.kill() == "idle"


def test_kill_with_nothing_running_clears_the_queue_only(tmp_path):
    core, _started, _release, signals = _blocking_core(tmp_path)
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    assert core.kill() == "cleared"
    assert core.queue == [] and signals == []
    assert core.kill() == "idle"


@pytest.mark.asyncio
async def test_K_kills_the_running_row_and_cancels_the_queued_ones(tmp_path):
    core, started, release, signals = _blocking_core(tmp_path)
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "timezone-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        sl = app.query_one("#harness-list", SelectionList)
        sl.focus()
        await pilot.press("space")
        await pilot.press("down")
        await pilot.press("space")
        await pilot.press("r")
        try:
            await wait_until(lambda: started.is_set(), timeout=3.0)
            await pilot.pause()
            await pilot.press("K")
            await pilot.pause()
            assert signals == [(4242, _signal.SIGINT)]
            cancelled = [r for r in app.query(".run-result") if "cancelled" in str(r.render())]
            assert len(cancelled) == 1
        finally:
            release.set()
            await wait_until(lambda: not app._worker_active)
        await pilot.pause()
        texts = [str(r.render()) for r in app.query(".run-result")]
        assert any("killed" in t for t in texts)
