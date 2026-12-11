#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pytest-asyncio", "textual>=0.80", "httpx>=0.27"]
# ///
"""Guards for the smoke runner's `local` target and the local-first prompt
(internal design notes, "Harness changes" 10, card T11):

  - _smoke_registry.TARGETS has `local`, hosting both providers; compose_env
    sets SMOKE_TARGET and, for `local`, delegates to bin/local-smoke.py
    (which starts the stack, mints the fake cast and runs the harness), so a
    local run never needs a sign-in, a secret, a config line or the day gate;
  - RunnerCore runs a local run non-interactively and classifies the
    harness's own log and exit, read back from local-smoke's summary.json;
  - before a live run, the runner looks up each harness's local twin in
    worker/.local-e2e/results.json: failed, never ran or ran on another tree
    is listed in ONE modal (run live anyway / run the local twins first /
    cancel); headless, the same list is a warning and the run proceeds.

No real subprocess, git or network: every seam is a fake. No sleeps: the TUI
tests wait on predicates only.

Run: uv run bin/test_smoke_runner_local.py
"""
from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import shlex
import signal
import sys
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
FIXTURES = BIN / "fixtures" / "smoke_runner"

_spec = importlib.util.spec_from_file_location("smoke_runner", BIN / "smoke-runner.py")
assert _spec and _spec.loader
sr = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = sr
_spec.loader.exec_module(sr)

reg = sr._smoke_registry
ident = sr._smoke_identity

# local-smoke's own start-line formatter, so the fake speaks its exact format.
_ls_spec = importlib.util.spec_from_file_location("local_smoke_for_runner_tests", BIN / "local-smoke.py")
assert _ls_spec and _ls_spec.loader
ls = importlib.util.module_from_spec(_ls_spec)
sys.modules[_ls_spec.name] = ls
_ls_spec.loader.exec_module(ls)

HEAD = "a" * 40
TREE = "b" * 64
START = datetime(2026, 11, 10, 10, 0, 0, tzinfo=timezone.utc)


def token(seed: str) -> str:
    return (seed * 43)[:43]


def make_cfg(**overrides) -> "ident.RunnerConfig":
    base = dict(target="dev", google={"a": "a@example.com"}, google_primary="a",
                microsoft={"a": "ms@example.com"}, microsoft_primary="a", microsoft_attendee="",
                poll_invitee_a_set="", poll_invitee_b_set="")
    base.update(overrides)
    return ident.RunnerConfig(**base)


def live_environ() -> dict[str, str]:
    return {"PATH": "/usr/bin:/bin", "A_BEARER": token("qA"), "A_REFRESH": token("rA"),
            "A_EXPECTED_EMAIL": "a@example.com", "CLOUDFLARE_API_TOKEN": "op-injected"}


class Clock:
    def __init__(self):
        self.t = START

    def __call__(self):
        self.t += timedelta(seconds=1)
        return self.t


def make_core(tmp_path: Path, *, execute=None, environ=None, cfg=None, local_results=None,
              interactive_execute=None) -> "sr.RunnerCore":
    cfg = cfg or make_cfg()
    config_path = tmp_path / "config.toml"
    ident.save_config(cfg, config_path)

    def no_execute(argv, env, cwd, sink):
        raise AssertionError(f"unexpected execute {argv!r}")

    def no_interactive(argv, env, cwd):
        raise AssertionError(f"unexpected interactive_execute {argv!r}")

    return sr.RunnerCore(execute=execute or no_execute,
                         interactive_execute=interactive_execute or no_interactive,
                         state_dir=tmp_path / "state", clock=Clock(), repo_root=tmp_path / "repo",
                         environ=environ if environ is not None else live_environ(),
                         cfg=cfg, config_path=config_path, probe=None, local_results=local_results)


def results_doc(**entries) -> dict:
    """{"config-smoke.py|google": ("pass", HEAD, TREE), ...} -> results.json shape."""
    return {"version": 1, "results": {
        k: {"status": s, "head": h, "tree": t, "harness_exit": 0, "args": [], "fixture": "empty", "at": "x"}
        for k, (s, h, t) in entries.items()}}


# =============================================================================
# Registry: the local target
# =============================================================================


def _load_local_smoke():
    spec = importlib.util.spec_from_file_location("local_smoke_for_t11", BIN / "local-smoke.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod  # its dataclasses resolve their module
    spec.loader.exec_module(mod)
    return mod


def test_local_target_hosts_both_providers_on_loopback():
    tgt = reg.TARGETS["local"]
    assert tgt.providers == ("google", "microsoft")
    assert tgt.db_id == "local" and tgt.wrangler_env == "local"
    ls = _load_local_smoke()
    assert tgt.scheduler_url == f"http://127.0.0.1:{ls.DEFAULT_PORT_BASE}"
    assert reg.LOCAL_DEFAULT_PORT_BASE == ls.DEFAULT_PORT_BASE
    # Last, so "the first target hosting microsoft" stays a live one.
    assert list(reg.TARGETS)[-1] == "local"


def test_compose_env_local_delegates_to_local_smoke_without_identities_or_secrets():
    composed = reg.compose_env(reg.HARNESSES["config-smoke"], "default", "local", live_environ(), {}, make_cfg())
    assert composed.argv == ("uv", "run", "bin/local-smoke.py", "--provider", "google",
                             "--port-base", str(reg.LOCAL_DEFAULT_PORT_BASE), "config-smoke.py")
    # local-smoke sets SMOKE_TARGET=local on the harness it runs; its own
    # process must not carry it (_smoke_lib would then demand the fake's
    # upstream at import, before any stack exists), nor a stale live one.
    assert "SMOKE_TARGET" not in composed.env
    composed = reg.compose_env(reg.HARNESSES["config-smoke"], "default", "local",
                               {"SMOKE_TARGET": "local"}, {}, make_cfg())
    assert "SMOKE_TARGET" not in composed.env
    # Never a live token or Cloudflare credential handed down.
    assert "A_BEARER" not in composed.env


def test_compose_env_local_microsoft_mode_passes_the_mode_args_inside_the_run_spec():
    composed = reg.compose_env(reg.HARNESSES["feed-smoke"], "microsoft", "local", {}, {}, make_cfg())
    assert composed.argv[:5] == ("uv", "run", "bin/local-smoke.py", "--provider", "microsoft")
    assert shlex.split(composed.argv[-1]) == ["feed-smoke.py", "--provider", "microsoft"]


def test_compose_env_local_port_base_comes_from_the_environment():
    composed = reg.compose_env(reg.HARNESSES["config-smoke"], "microsoft", "local",
                               {reg.LOCAL_PORT_BASE_VAR: "20800"}, {}, make_cfg())
    i = composed.argv.index("--port-base")
    assert composed.argv[i + 1] == "20800"
    assert reg.LOCAL_PORT_BASE_VAR not in composed.env


def test_compose_env_local_rejects_a_junk_port_base():
    with pytest.raises(reg.Blocked, match="SMOKE_LOCAL_PORT_BASE"):
        reg.compose_env(reg.HARNESSES["config-smoke"], "default", "local",
                        {reg.LOCAL_PORT_BASE_VAR: "nope"}, {}, make_cfg())


def test_compose_env_live_sets_smoke_target_to_the_target_name():
    ids = {"google:a": ident.IdentityTokens(slot="google:a", bearer=token("qA"), refresh=token("rA"),
                                           email="a@example.com")}
    composed = reg.compose_env(reg.HARNESSES["config-smoke"], "default", "dev",
                               {"SMOKE_TARGET": "local"}, ids, make_cfg())
    assert composed.env["SMOKE_TARGET"] == "dev"


@pytest.mark.parametrize("harness,mode", [
    ("regression-smoke", "google"),          # a dev-only mode
    ("multiuser-smoke", "default"),          # three identities
    ("ms-smoke", "default"),                 # MS2_ATTENDEE_EMAIL + d1 from config/env live
    ("poll-smoke", "default"),               # invitees from config live, the day gate
    ("engine-smoke", "auto"),                # CLOUDFLARE_API_TOKEN live
    ("meeting-find-smoke", "default"),
])
def test_compose_env_local_never_needs_a_sign_in_secret_or_config(harness, mode, monkeypatch):
    monkeypatch.setattr(reg, "_today", lambda: date(2026, 11, 14))  # a Saturday
    h = reg.HARNESSES[harness]
    mode = mode if any(m.name == mode for m in h.modes) else h.modes[0].name
    composed = reg.compose_env(h, mode, "local", {}, {}, make_cfg(google={}, microsoft={}))
    assert composed.argv[2] == "bin/local-smoke.py"
    assert "POLL_SMOKE_ALLOW_ANY_DAY" not in composed.env


def test_mode_runs_on_local_for_every_mode():
    for h in reg.HARNESSES.values():
        for m in h.modes:
            assert reg.mode_runs_on(m, "local"), (h.name, m.name)
            # A live target is still the mode's own Mode.targets.
            for live in (t for t in reg.TARGETS if t != "local"):
                assert reg.mode_runs_on(m, live) == (live in m.targets), (h.name, m.name, live)


def test_live_only_engine_phases_have_no_local_twin():
    engine = reg.HARNESSES["engine-smoke"]
    for phase in ("container", "shadow", "fallback"):
        assert not reg.has_local_twin(engine, "auto", ("--phase", phase))
        assert not reg.has_local_twin(engine, "auto", (f"--phase={phase}",))
    assert reg.has_local_twin(engine, "auto", ())
    assert reg.has_local_twin(engine, "fanout", ())
    assert reg.has_local_twin(reg.HARNESSES["config-smoke"], "default", ())


def test_live_only_phases_match_engine_smoke():
    import ast
    tree = ast.parse((BIN / "engine-smoke.py").read_text())
    values = [ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign)
              and any(isinstance(t, ast.Name) and t.id == "LIVE_ONLY_PHASES" for t in n.targets)]
    assert values == [reg.LIVE_ONLY_ENGINE_PHASES]


def test_local_result_key_is_script_and_provider():
    assert reg.local_result_key(reg.HARNESSES["config-smoke"], "microsoft") == "config-smoke.py|microsoft"
    assert reg.local_result_key(reg.HARNESSES["feed-smoke"], "default") == "feed-smoke.py|google"


def test_local_result_key_keeps_a_non_default_mode_apart():
    """booking-smoke's base and decline modes don't share one twin record:
    the decline mode's key carries its --mode value, as local-smoke writes it."""
    h = reg.HARNESSES["booking-smoke"]
    assert reg.local_result_key(h, "base") == "booking-smoke.py|google"
    assert reg.local_result_key(h, "decline") == "booking-smoke.py|google|mode=decline"
    assert reg.local_result_key(h, "microsoft-base") == "booking-smoke.py|microsoft"
    assert reg.local_result_key(h, "microsoft-decline") == "booking-smoke.py|microsoft|mode=decline"
    for args, suffix in (((), ""), (("--mode", "base"), ""), (("--mode=decline",), "|mode=decline"),
                         (("--provider", "google", "--mode", "decline"), "|mode=decline"), (("--mode",), "")):
        assert reg.local_key_suffix(args) == suffix, args


def test_local_result_key_keeps_meeting_smokes_three_account_run_apart():
    """meeting-smoke's default (2 accounts: levels 2A-2F) and --accounts 3
    (M1-M3) are different checks: the 3-account twin has its own key, as
    local-smoke writes it from the run spec's args."""
    h = reg.HARNESSES["meeting-smoke"]
    assert reg.local_result_key(h, "2-account") == "meeting-smoke.py|google"
    assert reg.local_result_key(h, "3-account") == "meeting-smoke.py|google|accounts=3"
    assert reg.local_result_key(h, "microsoft-2-account") == "meeting-smoke.py|microsoft"
    assert reg.local_result_key(h, "microsoft-3-account") == "meeting-smoke.py|microsoft|accounts=3"
    for args, suffix in (((), ""), (("--accounts", "2"), ""), (("--accounts=3",), "|accounts=3"),
                         (("--provider", "microsoft", "--accounts", "3"), "|accounts=3")):
        assert reg.local_key_suffix(args) == suffix, args


def test_reset_smoke_env_has_no_local_twin():
    """A reset isn't a check: locally the fixture's mint runs it and a
    snapshot restores it, so a queued live reset never asks for a twin."""
    h = reg.HARNESSES["reset-smoke-env"]
    assert not any(reg.has_local_twin(h, m.name) for m in h.modes)
    runs = [sr.QueuedRun(harness="reset-smoke-env", mode=m.name, target="dev") for m in h.modes]
    assert sr.stale_local_twins(runs, results_doc(), (HEAD, TREE)) == []


# =============================================================================
# Runner: identities, needs and probes never involve a local run
# =============================================================================


def test_slots_never_probe_or_mint_against_the_local_target():
    assert sr._target_name_for_slot("google:a", "local") != "local"
    assert sr._target_name_for_slot("microsoft:a", "local") != "local"
    assert sr._target_name_for_slot("microsoft:a", "dev") != "local"


def test_a_local_run_needs_no_slot_and_destroys_none():
    cfg = make_cfg()
    run = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="local", levels=("7",))
    assert sr._run_needs(run, cfg) == frozenset()
    assert sr._token_destructive_slots_for(run, cfg) == ()


def test_drawer_offers_every_mode_on_the_local_target():
    harness = reg.HARNESSES["regression-smoke"]   # its google mode is dev-only live
    drawer = sr.HarnessDrawerScreen(harness, sr.HarnessSelection(mode="google", levels=None), "local")
    for m in harness.modes:
        assert drawer._disabled_reasons(m) == [], m.name


# =============================================================================
# Runner: run_next on a local run
# =============================================================================


def local_execute(calls: list, *, harness_text: str, harness_exit: int | None = 0, status: str = "pass",
                  exit_code: int = 0, error: str | None = None, leaks=(), write_summary: bool = True):
    """A fake bin/local-smoke.py: writes summary.json and the harness log
    into the --run-dir it was handed, like the real one."""
    def execute(argv, env, cwd, sink):
        calls.append((tuple(argv), dict(env)))
        run_dir = Path(argv[argv.index("--run-dir") + 1])
        run_dir.mkdir(parents=True, exist_ok=True)
        job = run_dir / "00-config-smoke-google"
        job.mkdir()
        (job / "harness.log").write_text(harness_text)
        sink("local-smoke: config-smoke.py [google] up on http://127.0.0.1:20800")
        if write_summary:
            (run_dir / "summary.json").write_text(json.dumps({"version": 1, "exit_code": exit_code, "runs": [{
                "harness": "config-smoke.py", "provider": "google", "status": status,
                "harness_exit": harness_exit, "log": str(job / "harness.log"), "error": error,
                "leaks": list(leaks)}]}))
        sink(f"local-smoke: exit {exit_code}")
        return exit_code
    return execute


def pass_text() -> str:
    return (FIXTURES / "dash_config_pass.txt").read_text()


def test_run_next_local_classifies_the_harness_log_from_the_summary(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=local_execute(calls, harness_text=pass_text()))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    done = core.run_next()
    assert done.outcome.status == "PASS", done.outcome.detail
    argv, env = calls[0]
    assert argv[2] == "bin/local-smoke.py"
    run_dir = Path(argv[argv.index("--run-dir") + 1])
    # The launcher refuses a state dir outside worker/.local-e2e/.
    assert run_dir.is_relative_to(tmp_path / "repo" / "worker" / ".local-e2e")
    assert argv[-1] == "config-smoke.py"  # the run spec stays last
    log = done.log_path.read_text()
    assert "local-smoke: exit 0" in log and "C1 PASS" in log


def test_run_next_local_harness_failure_is_fail(tmp_path):
    text = pass_text().replace("C4 PASS", "C4 FAIL", 1)
    core = make_core(tmp_path, execute=local_execute([], harness_text=text, harness_exit=1, status="fail",
                                                     exit_code=1))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    assert core.run_next().outcome.status == "FAIL"


def test_run_next_local_leak_fails_a_green_harness(tmp_path):
    core = make_core(tmp_path, execute=local_execute([], harness_text=pass_text(), status="leak", exit_code=1,
                                                     leaks=["fake fault: 501 GET /x"]))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    done = core.run_next()
    assert done.outcome.status == "FAIL"
    assert "leak" in done.outcome.detail and "501 GET /x" in done.outcome.detail


def test_run_next_local_stack_error_is_fail_with_the_error(tmp_path):
    core = make_core(tmp_path, execute=local_execute([], harness_text="", harness_exit=None, status="error",
                                                     exit_code=3, error="mint failed: boom"))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    done = core.run_next()
    assert done.outcome.status == "FAIL"
    assert "mint failed: boom" in done.outcome.detail


def test_run_next_local_without_a_summary_is_fail(tmp_path):
    core = make_core(tmp_path, execute=local_execute([], harness_text=pass_text(), exit_code=2,
                                                     write_summary=False))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    done = core.run_next()
    assert done.outcome.status == "FAIL"
    assert "summary" in done.outcome.detail


def test_run_next_local_interactive_harness_runs_captured(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=local_execute(calls, harness_text="I1 PASS\nTOTAL 1/1\n"))
    core.enqueue(sr.QueuedRun(harness="identity-smoke", mode=reg.HARNESSES["identity-smoke"].modes[0].name,
                              target="local"))
    core.run_next()
    assert calls, "a local interactive harness runs through execute, never the TTY hand-off"


def test_run_next_local_custom_args_wrap_in_local_smoke(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=local_execute(calls, harness_text=pass_text()))
    base = sr.QueuedRun(harness="config-smoke", mode="default", target="local")
    core.enqueue(sr.custom_run(base, "--self-test"))
    core.run_next()
    argv = calls[0][0]
    assert argv[2] == "bin/local-smoke.py"
    assert shlex.split(argv[-1]) == ["config-smoke.py", "--self-test"]


def test_run_next_single_local_run_passes_no_parallel(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=local_execute(calls, harness_text=pass_text()))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    core.run_next_batch()
    assert "--parallel" not in calls[0][0]


# =============================================================================
# Runner: consecutive local runs share one bin/local-smoke.py --parallel N
# =============================================================================

PASS_TEXTS = {"config-smoke.py": "dash_config_pass.txt", "poll-smoke.py": "dash_poll_pass.txt",
              "regression-smoke.py": "regression_pass.txt"}


def local_run(harness: str, mode: str = "default") -> "sr.QueuedRun":
    return sr.QueuedRun(harness=harness, mode=mode, target="local")


CONFIG_L, POLL_L, REGRESSION_L = local_run("config-smoke"), local_run("poll-smoke"), local_run("regression-smoke", "google")


def batch_specs(argv) -> list[str]:
    """The run specs of a local-smoke argv: every token after `uv run
    bin/local-smoke.py` that isn't an option or an option's value (every
    option the runner passes takes one)."""
    out, rest, i = [], list(argv[3:]), 0
    while i < len(rest):
        if rest[i].startswith("--"):
            i += 2
            continue
        out.append(rest[i])
        i += 1
    return out


class Gate:
    """Holds a fake local-smoke inside its run until released, registered as
    the core's running process like default_execute's child."""

    def __init__(self):
        self.started, self.release = threading.Event(), threading.Event()


def batch_execute(calls: list, verdicts: "dict | None" = None, *, gate: "Gate | None" = None, core_box=None,
                  exit_code: int | None = None, mangle=None, live_text: str | None = None,
                  starts="all", before_start=None):
    """A fake bin/local-smoke.py that takes several run specs: one job per
    spec, in order, each writing its harness log under the --run-dir and
    its record into summary.json, like the real Campaign. `verdicts` maps a
    run spec (exactly as passed, so two modes of one harness differ), else
    its script, to (harness text, harness exit, status, leaks); a run with
    no entry passes. `mangle(records)` rewrites the records before they are
    written (a short, long or out-of-order summary). A non-local argv (a
    live run) streams `live_text` and exits 0.

    Like local-smoke, each job prints its start line (ls.start_line) as it
    starts: `starts` is "all", the job indices that start (in that order;
    the others never start), or None for a local-smoke that prints none.
    `before_start(i)` runs just before job i's line (a gate the test holds).
    A started job's record carries duration_s, as a real one does."""
    verdicts = verdicts or {}

    def execute(argv, env, cwd, sink):
        argv = tuple(argv)
        calls.append(argv)
        if argv[2] != "bin/local-smoke.py":
            for line in (live_text or pass_text()).splitlines():
                sink(line)
            return 0
        specs = batch_specs(argv)
        if gate is not None:
            core_box["core"].register_process(_FakeProc())
        order = range(len(specs)) if starts == "all" else (starts or ())
        for i in order:
            if before_start is not None:
                before_start(i)
            if starts is not None:
                sink(ls.start_line(i, shlex.split(specs[i])[0], "google"))
        if gate is not None:
            gate.started.set()
            gate.release.wait(timeout=5)
        run_dir = Path(argv[argv.index("--run-dir") + 1])
        run_dir.mkdir(parents=True, exist_ok=True)
        records = []
        for i, spec in enumerate(specs):
            script = shlex.split(spec)[0]
            verdict = verdicts.get(spec) or verdicts.get(script)
            text, hexit, status, leaks = verdict or ((FIXTURES / PASS_TEXTS[script]).read_text(), 0, "pass", [])
            job = run_dir / f"{i:02d}-{script}"
            job.mkdir()
            (job / "harness.log").write_text(f"own log of {spec}\n{text}")
            sink(f"[{status.upper():5}] {script} (google, http://127.0.0.1:{18800 + 2 * i})")
            records.append({"harness": script, "provider": "google", "status": status,
                            "harness_exit": hexit, "log": str(job / "harness.log"), "error": None,
                            "leaks": list(leaks)})
            if starts is not None and (starts == "all" or i in starts):
                records[-1]["duration_s"] = 1.0
        code = exit_code if exit_code is not None else (0 if all(r["status"] == "pass" for r in records) else 1)
        written = mangle(records) if mangle is not None else records
        (run_dir / "summary.json").write_text(json.dumps({"version": 1, "exit_code": code, "runs": written}))
        sink(f"local-smoke: exit {code}")
        return code
    return execute


class _FakeProc:
    pid = 4343


def test_consecutive_local_runs_become_one_local_smoke_with_parallel_6(tmp_path):
    calls: list = []
    order: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    for run in (CONFIG_L, POLL_L, REGRESSION_L):
        core.enqueue(run)

    def on_queued(run, log_path):
        order.append(("queued", run.harness, log_path))
        assert calls == [], "every row of a batch is queued in it before local-smoke spawns"

    def on_start(run, log_path):
        order.append(("start", run.harness, log_path))
        assert len(calls) == 1, "a row starts when local-smoke starts its harness"
    done = core.run_next_batch(on_start=on_start, on_queued=on_queued)

    assert len(calls) == 1 and core.queue == []
    argv = calls[0]
    assert argv[:3] == ("uv", "run", "bin/local-smoke.py")
    assert argv[argv.index("--parallel") + 1] == "6"
    assert batch_specs(argv) == [
        "config-smoke.py", "poll-smoke.py --provider google", "regression-smoke.py --provider google"]
    assert [d.queued for d in done] == [CONFIG_L, POLL_L, REGRESSION_L]
    assert [d.outcome.status for d in done] == ["PASS"] * 3, [d.outcome.detail for d in done]
    assert [o[:2] for o in order] == [("queued", "config-smoke"), ("queued", "poll-smoke"),
                                      ("queued", "regression-smoke"), ("start", "config-smoke"),
                                      ("start", "poll-smoke"), ("start", "regression-smoke")]
    # Each row's log is its own file: the log the row was started with, then
    # that harness's own log, never another's.
    logs = [d.log_path for d in done]
    assert len(set(logs)) == 3 and logs == [o[2] for o in order[3:]] == [o[2] for o in order[:3]]
    for d, script in zip(done, ("config-smoke.py", "poll-smoke.py", "regression-smoke.py")):
        text = d.log_path.read_text()
        assert f"own log of {script}" in text
        assert all(f"own log of {other}" not in text for other in PASS_TEXTS if other != script)
    # History: one runs.jsonl record per row, as for a serial run.
    recs = [json.loads(x) for x in (tmp_path / "state" / "runs.jsonl").read_text().splitlines()]
    assert [(r["harness"], r["target"], r["status"]) for r in recs] == [
        ("config-smoke", "local", "PASS"), ("poll-smoke", "local", "PASS"), ("regression-smoke", "local", "PASS")]
    assert [r["log_path"] for r in recs] == [str(p) for p in logs]


def test_local_parallel_comes_from_the_config(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls), cfg=make_cfg(local_parallel=2))
    core.enqueue(CONFIG_L)
    core.enqueue(POLL_L)
    core.run_next_batch()
    assert calls[0][calls[0].index("--parallel") + 1] == "2"


def test_each_row_takes_its_own_outcome_from_the_batch_summary(tmp_path):
    poll_fail = (FIXTURES / "dash_poll_fail.txt").read_text()
    core = make_core(tmp_path, execute=batch_execute([], {
        "poll-smoke.py": (poll_fail, 1, "fail", []),
        "regression-smoke.py": ((FIXTURES / "regression_pass.txt").read_text(), 0, "leak",
                             ["fake fault: 501 GET /x"]),
    }))
    for run in (CONFIG_L, POLL_L, REGRESSION_L):
        core.enqueue(run)
    done = core.run_next_batch()
    assert [d.outcome.status for d in done] == ["PASS", "FAIL", "FAIL"]
    assert "leak" in done[2].outcome.detail and "501 GET /x" in done[2].outcome.detail
    assert all(d.exit_code == 1 for d in done)  # local-smoke's own exit, as for a serial run


@pytest.mark.parametrize("mangle", [lambda r: r[:1], lambda r: r + r[:1]], ids=["short", "long"])
def test_a_summary_whose_record_count_differs_from_the_batch_fails_every_row(tmp_path, mangle):
    # Which record belongs to which run can't be trusted any more: none is.
    core = make_core(tmp_path, execute=batch_execute([], mangle=mangle, exit_code=3))
    core.enqueue(CONFIG_L)
    core.enqueue(POLL_L)
    done = core.run_next_batch()
    assert [d.outcome.status for d in done] == ["FAIL", "FAIL"]
    assert all("summary" in d.outcome.detail for d in done)


def test_a_record_for_another_harness_fails_its_row(tmp_path):
    core = make_core(tmp_path, execute=batch_execute([], mangle=lambda r: r[::-1]))
    core.enqueue(CONFIG_L)
    core.enqueue(POLL_L)
    done = core.run_next_batch()
    assert [d.outcome.status for d in done] == ["FAIL", "FAIL"]
    assert "'poll-smoke.py', not 'config-smoke.py'" in done[0].outcome.detail
    assert "'config-smoke.py', not 'poll-smoke.py'" in done[1].outcome.detail


def test_two_modes_of_one_harness_in_a_batch_keep_their_own_records(tmp_path):
    # booking-smoke base and decline: the same script twice, told apart only
    # by position in the summary. Each row must get its own verdict.
    calls: list = []
    base, decline = local_run("booking-smoke", "base"), local_run("booking-smoke", "decline")
    base_spec = "booking-smoke.py --mode base --provider google"
    decline_spec = "booking-smoke.py --mode decline --provider google"
    decline_text = (FIXTURES / "dash_booking_decline_pass.txt").read_text()
    base_fail = (FIXTURES / "dash_booking_base_pass.txt").read_text().replace(" PASS", " FAIL", 1)
    core = make_core(tmp_path, execute=batch_execute(calls, {
        base_spec: (base_fail, 1, "fail", []), decline_spec: (decline_text, 0, "pass", [])}))
    core.enqueue(base)
    core.enqueue(decline)
    done = core.run_next_batch()
    assert batch_specs(calls[0]) == [base_spec, decline_spec]
    assert [d.queued for d in done] == [base, decline]
    # (the decline fixture skips D7 by design: PARTIAL, still not the base row's FAIL)
    assert [d.outcome.status for d in done] == ["FAIL", "PARTIAL"], [d.outcome.detail for d in done]
    assert f"own log of {base_spec}" in done[0].log_path.read_text()
    assert f"own log of {decline_spec}" in done[1].log_path.read_text()


def test_a_live_run_waits_for_the_local_batch(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    live = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    for run in (CONFIG_L, POLL_L, live, REGRESSION_L):
        core.enqueue(run)
    first = core.run_next_batch()
    assert [d.queued for d in first] == [CONFIG_L, POLL_L]
    assert core.queue == [live, REGRESSION_L]   # the live run hasn't started
    second = core.run_next_batch()
    assert [d.queued for d in second] == [live]
    assert [c[2] for c in calls] == ["bin/local-smoke.py", "bin/config-smoke.py"]
    third = core.run_next_batch()
    assert [d.queued for d in third] == [REGRESSION_L]
    assert "--parallel" not in calls[2]   # a batch of one is today's single run


def test_local_runs_that_cannot_share_an_invocation_run_as_their_own_batch(tmp_path):
    """local-smoke takes one --provider, --profile and --fixture per
    invocation: a local run needing another (the Microsoft mode, limits'
    near-quota fixture) ends the batch and starts its own."""
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls, {
        "limits.py": ("PRECHECK: PASS\n", 0, "pass", [])}))
    ms_config = local_run("config-smoke", "microsoft")
    limits = local_run("limits", "google")
    for run in (CONFIG_L, POLL_L, ms_config, limits, REGRESSION_L):
        core.enqueue(run)
    sizes = []
    while core.queue:
        sizes.append(len(core.run_next_batch()))
    assert sizes == [2, 1, 1, 1]
    assert [batch_specs(c) for c in calls] == [
        ["config-smoke.py", "poll-smoke.py --provider google"], ["config-smoke.py"], ["limits.py --provider google"],
        ["regression-smoke.py --provider google"]]
    assert calls[1][calls[1].index("--provider") + 1] == "microsoft"
    assert calls[2][calls[2].index("--fixture") + 1] == "near-quota"


def test_a_custom_local_run_shares_the_batch(tmp_path):
    # Its args live inside its own run spec: the invocation is the same.
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    core.enqueue(CONFIG_L)
    core.enqueue(sr.custom_run(POLL_L, "--levels P1"))
    assert len(core.run_next_batch()) == 2
    assert batch_specs(calls[0]) == ["config-smoke.py", "poll-smoke.py --levels P1"]


def test_plan_queue_groups_local_runs_by_invocation_keeping_order():
    ms_config = local_run("config-smoke", "microsoft")
    ms_poll = local_run("poll-smoke", "microsoft")
    limits = local_run("limits", "google")
    planned = sr.plan_queue([CONFIG_L, ms_config, limits, POLL_L, ms_poll, REGRESSION_L])
    assert planned == [CONFIG_L, POLL_L, REGRESSION_L, ms_config, ms_poll, limits]


def test_plan_queue_leaves_live_runs_in_place():
    runs = [sr.QueuedRun(harness="config-smoke", mode="default", target="dev"),
            sr.QueuedRun(harness="config-smoke", mode="microsoft", target="ms"),
            sr.QueuedRun(harness="poll-smoke", mode="default", target="dev")]
    assert sr.plan_queue(runs) == runs


def test_kill_stops_the_whole_batch_and_every_unfinished_row_is_killed(tmp_path):
    calls: list = []
    gate, box = Gate(), {}
    core = make_core(tmp_path, execute=batch_execute(calls, {
        "poll-smoke.py": ("", None, "interrupted", []),
        "regression-smoke.py": ("", None, "interrupted", []),
    }, gate=gate, core_box=box, exit_code=130))
    box["core"] = core
    signals: list = []
    core.killpg = lambda pid, sig: signals.append((pid, sig))
    live = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    for run in (CONFIG_L, POLL_L, REGRESSION_L, live):
        core.enqueue(run)
    out: dict = {}
    t = threading.Thread(target=lambda: out.setdefault("done", core.run_next_batch()))
    t.start()
    assert gate.started.wait(3)
    assert core.kill() == "interrupt"
    assert signals == [(_FakeProc.pid, signal.SIGINT)]   # one process group: the whole batch
    assert core.queue == []                              # the live run never starts
    gate.release.set()
    t.join(3)
    done = out["done"]
    # config-smoke finished before the kill and keeps its verdict; the rest
    # were cut short.
    assert [d.outcome.status for d in done] == ["PASS", "FAIL", "FAIL"]
    assert all("killed by operator" in d.outcome.detail for d in done[1:])
    assert len(calls) == 1
    assert core.kill() == "idle"


def test_a_batch_row_runs_only_once_local_smoke_starts_its_harness(tmp_path):
    """local-smoke runs N harnesses at once and queues the rest: a row is
    queued in the batch until its own start line, then running."""
    events: list = []
    box: dict = {}

    def before_start(i):
        events.append(("before", i))
    core = make_core(tmp_path, execute=batch_execute([], before_start=before_start, starts=[0, 2, 1]))
    box["core"] = core
    for run in (CONFIG_L, POLL_L, REGRESSION_L):
        core.enqueue(run)
    queued_logs: dict = {}
    done = core.run_next_batch(on_queued=lambda run, log: queued_logs.setdefault(run.harness, log),
                               on_start=lambda run, log: events.append(("start", run.harness, log)))
    # Out of order on purpose: the line's index names the row, not arrival.
    assert [e[:2] for e in events] == [("before", 0), ("start", "config-smoke"), ("before", 2),
                                       ("start", "regression-smoke"), ("before", 1), ("start", "poll-smoke")]
    assert all(e[2] == queued_logs[e[1]] for e in events if e[0] == "start")
    assert [d.outcome.status for d in done] == ["PASS"] * 3


def test_start_lines_that_name_no_row_of_the_batch_are_ignored(tmp_path):
    started: list = []

    def execute(argv, env, cwd, sink):
        sink(ls.start_line(7, "config-smoke.py", "google"))       # no such row
        sink(ls.start_line(1, "config-smoke.py", "google"))       # row 1 is poll-smoke
        sink(ls.start_line(0, "config-smoke.py", "google"))
        sink(ls.start_line(0, "config-smoke.py", "google"))       # a repeat
        return batch_execute([], starts=None)(argv, env, cwd, lambda line: None)
    core = make_core(tmp_path, execute=execute)
    core.enqueue(CONFIG_L)
    core.enqueue(POLL_L)
    core.run_next_batch(on_start=lambda run, log: started.append(run.harness))
    # poll-smoke never said it started (and has no duration): it starts
    # late, as a local-smoke without start lines would have it.
    assert started == ["config-smoke", "poll-smoke"]


def test_a_local_smoke_without_start_lines_still_starts_every_row(tmp_path):
    """Fallback: an older local-smoke prints no start lines. Every row still
    gets on_start (with its log) before it completes."""
    calls: list = []
    order: list = []
    core = make_core(tmp_path, execute=batch_execute(calls, starts=None))
    for run in (CONFIG_L, POLL_L):
        core.enqueue(run)
    done = core.run_next_batch(on_start=lambda run, log: order.append((run.harness, log)))
    assert [h for h, _l in order] == ["config-smoke", "poll-smoke"]
    assert [d.log_path for d in done] == [log for _h, log in order]
    assert [d.outcome.status for d in done] == ["PASS", "PASS"]


def test_a_batch_of_one_starts_before_its_spawn(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    core.enqueue(CONFIG_L)
    seen: list = []
    core.run_next_batch(on_start=lambda run, log: seen.append(len(calls)),
                        on_queued=lambda run, log: seen.append("queued"))
    assert seen == [0]


def test_a_kill_cancels_the_rows_whose_harness_never_started(tmp_path):
    """K mid-batch: a row whose harness had started ends killed (or keeps the
    verdict it already had); a row local-smoke never started ends cancelled,
    recording nothing, as a queued row does."""
    calls: list = []
    gate, box = Gate(), {}
    core = make_core(tmp_path, execute=batch_execute(calls, {
        "poll-smoke.py": ("", None, "interrupted", []),
        "regression-smoke.py": ("", None, "interrupted", []),
    }, gate=gate, core_box=box, exit_code=130, starts=[0, 1]))
    box["core"] = core
    core.killpg = lambda pid, sig: None
    for run in (CONFIG_L, POLL_L, REGRESSION_L):
        core.enqueue(run)
    out: dict = {}
    t = threading.Thread(target=lambda: out.setdefault("done", core.run_next_batch()))
    t.start()
    assert gate.started.wait(3)
    assert core.kill() == "interrupt"
    gate.release.set()
    t.join(3)
    done = out["done"]
    assert [d.queued for d in done] == [CONFIG_L, POLL_L, REGRESSION_L]
    assert done[0].outcome.status == "PASS"
    assert done[1].outcome.status == "FAIL" and "killed by operator" in done[1].outcome.detail
    assert done[2].cancelled and done[2].outcome is None and done[2].log_path is None
    recs = [json.loads(x) for x in (tmp_path / "state" / "runs.jsonl").read_text().splitlines()]
    assert [r["harness"] for r in recs] == ["config-smoke", "poll-smoke"]
    assert core.kill() == "idle"


def test_a_kill_between_taking_the_batch_and_its_spawn_cancels_it(tmp_path):
    """K can land after the runs left the queue but before local-smoke has a
    process to signal (kill() then sees none): the spawn is skipped and
    every run of the batch completes cancelled, recording nothing."""
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    for run in (CONFIG_L, POLL_L, REGRESSION_L):
        core.enqueue(run)
    logs: list = []

    def on_queued(run, log_path):
        logs.append(log_path)
        if run is POLL_L:
            core.kill()   # nothing registered yet
    done = core.run_next_batch(on_queued=on_queued)
    assert calls == []
    assert [d.queued for d in done] == [CONFIG_L, POLL_L, REGRESSION_L]
    assert all(d.cancelled and d.outcome is None and "cancelled" in d.blocked_reason for d in done)
    assert all(d.log_path is None for d in done) and not any(p.exists() for p in logs)
    assert not (tmp_path / "state" / "runs.jsonl").exists()
    assert core.kill() == "idle"   # nothing carried over


def test_a_kill_between_a_live_runs_pop_and_its_spawn_cancels_it(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    core.enqueue(LIVE_CONFIG)
    done = core.run_next_batch(on_start=lambda run, log_path: core.kill())
    assert calls == []
    assert len(done) == 1 and done[0].cancelled and done[0].queued is LIVE_CONFIG


def test_a_kill_before_the_child_registers_signals_it_on_registration(tmp_path):
    """The last window: the kill lands after the skip check, before the
    spawned child is registered. Registering it delivers the SIGINT."""
    signals: list = []
    box: dict = {}

    def execute(argv, env, cwd, sink):
        box["core"].kill()
        box["core"].register_process(_FakeProc())
        sink("C1 PASS")
        return -2
    core = make_core(tmp_path, execute=execute)
    box["core"] = core
    core.killpg = lambda pid, sig: signals.append((pid, sig))
    core.enqueue(LIVE_CONFIG)
    done = core.run_next_batch()
    assert signals == [(_FakeProc.pid, signal.SIGINT)]
    assert done[0].outcome.status == "FAIL" and "killed by operator" in done[0].outcome.detail


def test_a_spawn_failure_fails_every_row_of_the_batch(tmp_path):
    def boom(argv, env, cwd, sink):
        raise FileNotFoundError("uv not found")
    core = make_core(tmp_path, execute=boom)
    core.enqueue(CONFIG_L)
    core.enqueue(POLL_L)
    done = core.run_next_batch()
    assert [d.outcome.status for d in done] == ["FAIL", "FAIL"]
    assert all("spawn failed" in d.outcome.detail for d in done)
    recs = (tmp_path / "state" / "runs.jsonl").read_text().splitlines()
    assert len(recs) == 2


# =============================================================================
# Local-first: the twin lookup
# =============================================================================


def test_stale_local_twins_lists_failed_never_ran_and_other_tree():
    runs = [
        sr.QueuedRun(harness="config-smoke", mode="default", target="dev"),       # fresh pass
        sr.QueuedRun(harness="timezone-smoke", mode="default", target="dev"),     # failed
        sr.QueuedRun(harness="feed-smoke", mode="microsoft", target="ms"),        # never ran
        sr.QueuedRun(harness="poll-smoke", mode="default", target="dev"),         # other tree
        sr.QueuedRun(harness="config-smoke", mode="microsoft", target="local"),   # local: not checked
        sr.QueuedRun(harness="engine-smoke", mode="auto", target="dev",
                     custom_args=("--phase", "shadow")),                           # no twin
        sr.QueuedRun(harness="timezone-smoke", mode="default", target="dev"),     # duplicate twin
    ]
    doc = results_doc(**{
        "config-smoke.py|google": ("pass", HEAD, TREE),
        "timezone-smoke.py|google": ("fail", HEAD, TREE),
        "poll-smoke.py|google": ("pass", HEAD, "c" * 64),
    })
    stale = sr.stale_local_twins(runs, doc, (HEAD, TREE))
    assert [(s.run.harness, s.run.mode, s.reason) for s in stale] == [
        ("timezone-smoke", "default", "last local run: fail"),
        ("feed-smoke", "microsoft", "never ran locally"),
        ("poll-smoke", "default", "ran on a different tree"),
    ]


def test_stale_local_twins_partial_and_skip_are_not_fresh():
    runs = [sr.QueuedRun(harness="config-smoke", mode="default", target="dev")]
    for status in ("partial", "skip", "leak", "error"):
        doc = results_doc(**{"config-smoke.py|google": (status, HEAD, TREE)})
        assert sr.stale_local_twins(runs, doc, (HEAD, TREE))[0].reason == f"last local run: {status}"


def test_stale_local_twins_unknown_tree_lists_everything_as_unverifiable():
    runs = [sr.QueuedRun(harness="config-smoke", mode="default", target="dev")]
    doc = results_doc(**{"config-smoke.py|google": ("pass", HEAD, TREE)})
    stale = sr.stale_local_twins(runs, doc, None)
    assert stale[0].reason == "can't tell which tree it ran on"


def test_local_twin_runs_are_the_same_selection_on_local():
    live = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("1", "2"))
    stale = [sr.StaleTwin(run=live, reason="never ran locally")]
    assert sr.local_twin_runs(stale) == [sr.QueuedRun(harness="multiuser-smoke", mode="default",
                                                      target="local", levels=("1", "2"))]


def test_read_local_results_tolerates_a_missing_or_junk_file(tmp_path):
    assert sr.read_local_results(tmp_path / "nope.json") == {"version": 1, "results": {}}
    (tmp_path / "junk.json").write_text("{not json")
    assert sr.read_local_results(tmp_path / "junk.json") == {"version": 1, "results": {}}


def test_runner_tree_key_is_local_smokes():
    """The runner and local-smoke must hash the tree the same way, or every
    twin reads as 'ran on a different tree'."""
    ls = _load_local_smoke()
    # The whole argv, not just the subcommand: a runner that hashed another
    # diff (say without --binary, or the index) would still agree here.
    outputs = {("rev-parse", "HEAD"): HEAD + "\n", ("diff", "HEAD", "--binary"): "diff --git a/x b/x\n",
               ("ls-files", "--others", "--exclude-standard"): "new.py\n"}
    calls = []

    def git(args):
        calls.append(tuple(args))
        return outputs[tuple(args)]
    assert sr.tree_key(git) == ls.tree_key(git)
    assert sorted(set(calls)) == sorted(outputs)


def test_core_stale_local_twins_is_off_without_a_results_source(tmp_path):
    core = make_core(tmp_path)
    assert core.stale_local_twins([sr.QueuedRun(harness="config-smoke", mode="default", target="dev")]) == []


def test_core_stale_local_twins_reads_its_source(tmp_path):
    doc = results_doc()
    core = make_core(tmp_path, local_results=lambda: (doc, (HEAD, TREE)))
    stale = core.stale_local_twins([sr.QueuedRun(harness="config-smoke", mode="default", target="dev")])
    assert [s.reason for s in stale] == ["never ran locally"]


# =============================================================================
# Local-first: the TUI modal
# =============================================================================


async def wait_until(predicate, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("timed out waiting for condition")


def recording_execute(events: list):
    def execute(argv, env, cwd, sink):
        events.append(tuple(argv))
        if argv[2] == "bin/local-smoke.py":
            return local_execute([], harness_text=pass_text())(argv, env, cwd, sink)
        for line in pass_text().splitlines():
            sink(line)
        return 0
    return execute


async def select_config_and_run(app, pilot) -> None:
    app.query_one("#harness-list").focus()
    await pilot.press("space")
    await pilot.press("r")
    await pilot.pause()


def tui_app(tmp_path, events, doc):
    from textual.widgets import Static  # noqa: F401 - textual is a dependency of the subject
    core = make_core(tmp_path, execute=recording_execute(events),
                     local_results=lambda: (doc, (HEAD, TREE)))
    return sr.SmokeRunnerApp(core, harness_names=["config-smoke"]), core


def modal_text(screen) -> str:
    from textual.widgets import Static
    return " ".join(str(w.content) for w in screen.query(Static))


@pytest.mark.asyncio
async def test_stale_twin_shows_one_modal_and_run_live_anyway_runs_live(tmp_path):
    events: list = []
    app, core = tui_app(tmp_path, events, results_doc())
    async with app.run_test() as pilot:
        await pilot.pause()
        await select_config_and_run(app, pilot)
        await wait_until(lambda: isinstance(app.screen, sr.LocalFirstModal))
        text = modal_text(app.screen)
        assert "config-smoke (default)" in text and "never ran locally" in text
        assert events == []                     # nothing runs until answered
        await pilot.press("l")
        await wait_until(lambda: len(events) == 1 and not app._worker_active)
        assert events[0][2] == "bin/config-smoke.py"


@pytest.mark.asyncio
async def test_run_local_twins_first_queues_the_twin_before_the_live_run(tmp_path):
    events: list = []
    app, core = tui_app(tmp_path, events, results_doc())
    async with app.run_test() as pilot:
        await pilot.pause()
        await select_config_and_run(app, pilot)
        await wait_until(lambda: isinstance(app.screen, sr.LocalFirstModal))
        await pilot.press("t")
        await wait_until(lambda: len(events) == 2 and not app._worker_active)
        assert [e[2] for e in events] == ["bin/local-smoke.py", "bin/config-smoke.py"]


@pytest.mark.asyncio
async def test_cancel_queues_nothing(tmp_path):
    events: list = []
    app, core = tui_app(tmp_path, events, results_doc())
    async with app.run_test() as pilot:
        await pilot.pause()
        await select_config_and_run(app, pilot)
        await wait_until(lambda: isinstance(app.screen, sr.LocalFirstModal))
        await pilot.press("escape")
        await wait_until(lambda: not isinstance(app.screen, sr.LocalFirstModal))
        await pilot.pause()
        assert events == [] and core.queue == []


@pytest.mark.asyncio
async def test_op_secrets_badge_asks_for_nothing_on_local(tmp_path):
    """A local run needs no op-injected secret (no Cloudflare token, and the
    local stack has no TURNSTILE_SECRET_LOCAL to ask for): the badge says so
    instead of a red cross naming two variables nobody can set."""
    core = make_core(tmp_path, environ={"PATH": "/usr/bin:/bin"}, cfg=make_cfg(target="local"))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    async with app.run_test() as pilot:
        await pilot.pause()
        assert app._op_secrets_missing() == []
        badge = app.query_one("#op-secrets-badge")
        assert "✗" not in str(badge.content) and "local" in str(badge.content)
        assert "op-secrets-missing" not in badge.classes
        assert "not needed" in (badge.tooltip or "")


@pytest.mark.asyncio
async def test_fresh_twin_shows_no_modal(tmp_path):
    events: list = []
    app, core = tui_app(tmp_path, events, results_doc(**{"config-smoke.py|google": ("pass", HEAD, TREE)}))
    async with app.run_test() as pilot:
        await pilot.pause()
        await select_config_and_run(app, pilot)
        await wait_until(lambda: len(events) == 1 and not app._worker_active)
        assert not isinstance(app.screen, sr.LocalFirstModal)


# =============================================================================
# The TUI drains a local batch: rows run together, each completes on its own
# =============================================================================


def row_texts(app) -> list[str]:
    return [str(r.content) for r in app.query(".run-result")]


def gated_batch_app(tmp_path, verdicts=None, *, cfg=None, exit_code=None, names=None):
    calls: list = []
    gate, box = Gate(), {}
    core = make_core(tmp_path, execute=batch_execute(calls, verdicts, gate=gate, core_box=box, exit_code=exit_code),
                     cfg=cfg or make_cfg())
    box["core"] = core
    signals: list = []
    core.killpg = lambda pid, sig: signals.append((pid, sig))
    app = sr.SmokeRunnerApp(core, harness_names=names or ["config-smoke", "poll-smoke", "regression-smoke"])
    return app, core, calls, gate, signals


LIVE_CONFIG = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")


@pytest.mark.asyncio
async def test_tui_local_batch_rows_run_together_and_complete_with_their_own_outcomes(tmp_path):
    poll_fail = (FIXTURES / "dash_poll_fail.txt").read_text()
    app, core, calls, gate, _signals = gated_batch_app(
        tmp_path, {"poll-smoke.py": (poll_fail, 1, "fail", [])}, cfg=make_cfg(target="local"))
    async with app.run_test() as pilot:
        await pilot.pause()
        app.query_one("#harness-list").focus()
        for key in ("space", "down", "space", "down", "space", "r"):
            await pilot.press(key)
        try:
            await wait_until(gate.started.is_set)
            await wait_until(lambda: sum("running" in t for t in row_texts(app)) == 3)
            assert len(calls) == 1 and calls[0][calls[0].index("--parallel") + 1] == "6"
        finally:
            gate.release.set()
        await wait_until(lambda: not app._worker_active and not any("running" in t for t in row_texts(app)))
        texts = row_texts(app)
        assert "config-smoke" in texts[0] and "✓" in texts[0]
        assert "poll-smoke" in texts[1] and "✗" in texts[1]
        assert "regression-smoke" in texts[2] and "✓" in texts[2]
        logs = [t.split("log: ", 1)[1].split()[0] for t in texts]
        assert len(set(logs)) == 3
        # enter on a row opens that row's own log.
        infos = [app._row_info[w] for w in sorted(app._row_info, key=lambda w: int(w.split("-")[1]))]
        assert "own log of poll-smoke.py" in infos[1].log_path.read_text()
        assert "own log of poll-smoke.py" not in infos[0].log_path.read_text()


def progressive_batch_app(tmp_path, n: int, parallel: int, *, starts="all"):
    """A fake local-smoke that starts `parallel` harnesses at once and each
    later one only once the test sets its event (a slot freed), then holds
    every job at the gate until released."""
    calls: list = []
    gate, box = Gate(), {}
    freed = {i: threading.Event() for i in range(parallel, n)}

    def before_start(i):
        if i in freed:
            freed[i].wait(timeout=5)
    core = make_core(tmp_path, execute=batch_execute(calls, gate=gate, core_box=box, starts=starts,
                                                     before_start=before_start),
                     cfg=make_cfg(local_parallel=parallel))
    box["core"] = core
    signals: list = []
    core.killpg = lambda pid, sig: signals.append((pid, sig))
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke"])
    return app, core, calls, gate, freed, signals


def count(app, needle: str) -> int:
    return sum(needle in t for t in row_texts(app))


@pytest.mark.asyncio
async def test_tui_batch_rows_run_only_once_their_harness_starts(tmp_path):
    """A batch of 8 on --parallel 6: local-smoke starts 6 harnesses and
    queues 2. Only the started rows read running; the others read queued in
    the batch until their own start line, then run, then complete."""
    app, core, calls, gate, freed, _signals = progressive_batch_app(tmp_path, 8, 6)
    runs = [local_run("config-smoke") for _ in range(8)]
    async with app.run_test() as pilot:
        await pilot.pause()
        try:
            await app._enqueue_batch_and_start(runs)
            await wait_until(lambda: count(app, "running") == 6 and count(app, "queued in batch") == 2)
            texts = row_texts(app)
            assert all("running" in t for t in texts[:6]), texts
            assert all(t.startswith("local · config-smoke") and t.endswith("— queued in batch")
                       for t in texts[6:]), texts
            assert len(calls) == 1 and calls[0][calls[0].index("--parallel") + 1] == "6"
            freed[6].set()
            await wait_until(lambda: count(app, "running") == 7 and count(app, "queued in batch") == 1)
            assert "running" in row_texts(app)[6]
            freed[7].set()
            await wait_until(lambda: count(app, "running") == 8)
        finally:
            for ev in freed.values():
                ev.set()
            gate.release.set()
        await wait_until(lambda: not app._worker_active and count(app, "running") == 0)
        assert all("✓" in t for t in row_texts(app)), row_texts(app)


@pytest.mark.asyncio
async def test_tui_kill_mid_batch_cancels_the_rows_still_queued_in_it(tmp_path):
    """K with 2 of 3 harnesses started: the started rows end killed, the
    row still queued in the batch ends cancelled, and nothing drifts."""
    calls: list = []
    gate, box = Gate(), {}
    core = make_core(tmp_path, execute=batch_execute(calls, {
        "config-smoke.py": ("", None, "interrupted", []),
        "poll-smoke.py": ("", None, "interrupted", []),
        "regression-smoke.py": ("", None, "interrupted", []),
    }, gate=gate, core_box=box, exit_code=130, starts=[0, 1]), cfg=make_cfg(local_parallel=2))
    box["core"] = core
    core.killpg = lambda pid, sig: None
    app = sr.SmokeRunnerApp(core, harness_names=["config-smoke", "poll-smoke", "regression-smoke"])
    notes: list = []
    real_notify = app.notify

    def notify(message, *a, **kw):
        notes.append(str(message))
        return real_notify(message, *a, **kw)
    app.notify = notify
    async with app.run_test() as pilot:
        await pilot.pause()
        try:
            await app._enqueue_batch_and_start([CONFIG_L, POLL_L, REGRESSION_L])
            await wait_until(lambda: count(app, "running") == 2 and count(app, "queued in batch") == 1)
            await wait_until(gate.started.is_set)
            app.action_kill_run()
            await wait_until(lambda: "cancelled" in row_texts(app)[2])
        finally:
            gate.release.set()
        await wait_until(lambda: not app._worker_active and count(app, "running") == 0)
        texts = row_texts(app)
        assert all("killed by operator" in t for t in texts[:2]), texts
        assert "cancelled" in texts[2], texts
        assert not any("drift" in n for n in notes), notes
        assert not app._pending_widget_ids


@pytest.mark.asyncio
async def test_tui_a_live_run_waits_for_the_local_batch(tmp_path):
    app, core, calls, gate, _signals = gated_batch_app(tmp_path)
    async with app.run_test() as pilot:
        await pilot.pause()
        await app._enqueue_batch_and_start([CONFIG_L, POLL_L, LIVE_CONFIG])
        try:
            await wait_until(gate.started.is_set)
            await wait_until(lambda: sum("running" in t for t in row_texts(app)) == 2)
            assert "queued" in row_texts(app)[2]
            assert [c[2] for c in calls] == ["bin/local-smoke.py"]
        finally:
            gate.release.set()
        await wait_until(lambda: not app._worker_active and len(calls) == 2)
        assert [c[2] for c in calls] == ["bin/local-smoke.py", "bin/config-smoke.py"]
        assert all("✓" in t for t in row_texts(app)), row_texts(app)


@pytest.mark.asyncio
async def test_tui_kill_stops_the_batch_and_cancels_what_follows(tmp_path):
    interrupted = ("", None, "interrupted", [])
    app, core, calls, gate, signals = gated_batch_app(
        tmp_path, {s: interrupted for s in PASS_TEXTS}, exit_code=130)
    async with app.run_test() as pilot:
        await pilot.pause()
        await app._enqueue_batch_and_start([CONFIG_L, POLL_L, LIVE_CONFIG])
        try:
            await wait_until(gate.started.is_set)
            await wait_until(lambda: sum("running" in t for t in row_texts(app)) == 2)
            await pilot.press("K")
            await wait_until(lambda: "cancelled" in row_texts(app)[2])
            assert signals == [(_FakeProc.pid, signal.SIGINT)]
        finally:
            gate.release.set()
        await wait_until(lambda: not app._worker_active and not any("running" in t for t in row_texts(app)))
        texts = row_texts(app)
        assert all("killed by operator" in t for t in texts[:2]), texts
        assert [c[2] for c in calls] == ["bin/local-smoke.py"]   # the live run never ran


@pytest.mark.asyncio
async def test_tui_kill_before_the_batch_spawns_cancels_every_row_cleanly(tmp_path):
    """K between a batch's first and last queued-in-batch callback: the
    rows are cancelled by the kill switch, and the batch never spawns.
    Every row ends cancelled; no drift warning."""
    app, core, calls, gate, signals = gated_batch_app(tmp_path)
    notes: list = []
    real_notify, real_mark = app.notify, app._mark_row_queued_in_batch

    def notify(message, *a, **kw):
        notes.append(str(message))
        return real_notify(message, *a, **kw)

    def mark_then_kill(run, log_path):
        real_mark(run, log_path)
        if not notes:
            app.action_kill_run()
    app.notify = notify
    app._mark_row_queued_in_batch = mark_then_kill
    async with app.run_test() as pilot:
        await pilot.pause()
        await app._enqueue_batch_and_start([CONFIG_L, POLL_L, REGRESSION_L])
        await wait_until(lambda: not app._worker_active
                         and all("cancelled" in t for t in row_texts(app)))
        assert calls == [] and signals == []
        assert not any("drift" in n for n in notes), notes
        assert not app._pending_widget_ids


@pytest.mark.asyncio
async def test_tui_quitting_mid_batch_never_touches_the_rows_after_close(tmp_path):
    app, core, calls, gate, _signals = gated_batch_app(tmp_path)
    handled: list = []
    drained = threading.Event()
    real_drain = app._drain_queue

    def watched_drain():
        try:
            real_drain()
        finally:
            drained.set()
    app._drain_queue = watched_drain
    app._handle_completed = handled.append

    async def session():
        async with app.run_test() as pilot:
            await pilot.pause()
            await app._enqueue_batch_and_start([CONFIG_L, POLL_L])
            await wait_until(gate.started.is_set)
            app.exit()

    try:
        await asyncio.wait_for(session(), timeout=10)
    finally:
        gate.release.set()
    await wait_until(drained.is_set)
    assert handled == []
    assert len(calls) == 1


# =============================================================================
# Headless: no TTY, a warning, and the run proceeds
# =============================================================================


def test_headless_local_runs_both_providers_and_exits_zero(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=local_execute(calls, harness_text=pass_text()))
    out, err = io.StringIO(), io.StringIO()
    code = sr.headless_main(["--target", "local", "--run", "config-smoke", "--provider", "both",
                             "--local-port-base", "20800"], core=core, out=out, err=err)
    assert code == 0, out.getvalue() + err.getvalue()
    assert [c[0][c[0].index("--provider") + 1] for c in calls] == ["google", "microsoft"]
    assert all(c[0][c[0].index("--port-base") + 1] == "20800" for c in calls)
    assert out.getvalue().count("PASS") == 2
    assert err.getvalue() == ""


def test_headless_local_batches_consecutive_runs_and_reports_each_row(tmp_path):
    calls: list = []
    poll_fail = (FIXTURES / "dash_poll_fail.txt").read_text()
    core = make_core(tmp_path, execute=batch_execute(calls, {"poll-smoke.py": (poll_fail, 1, "fail", [])}))
    out, err = io.StringIO(), io.StringIO()
    code = sr.headless_main(["--target", "local", "--provider", "google", "--run", "config-smoke",
                             "--run", "poll-smoke", "--run", "regression-smoke"], core=core, out=out, err=err)
    assert code == 1, out.getvalue() + err.getvalue()
    assert len(calls) == 1 and calls[0][calls[0].index("--parallel") + 1] == "6"
    lines = out.getvalue().splitlines()
    # Every row of the batch starts, then each reports its own verdict.
    assert [ln.split()[0] for ln in lines] == ["RUN", "RUN", "RUN", "PASS", "FAIL", "PASS"]
    assert "config-smoke" in lines[3] and "poll-smoke" in lines[4] and "regression-smoke" in lines[5]
    logs = [ln.rsplit("log ", 1)[1].rstrip(")") for ln in lines[3:]]
    assert len(set(logs)) == 3


def test_headless_both_providers_run_one_batch_per_provider(tmp_path):
    calls: list = []
    core = make_core(tmp_path, execute=batch_execute(calls))
    out, err = io.StringIO(), io.StringIO()
    code = sr.headless_main(["--target", "local", "--provider", "both", "--run", "config-smoke",
                             "--run", "poll-smoke"], core=core, out=out, err=err)
    assert code == 0, out.getvalue() + err.getvalue()
    assert [(c[c.index("--provider") + 1], batch_specs(c)) for c in calls] == [
        ("google", ["config-smoke.py", "poll-smoke.py --provider google"]),
        ("microsoft", ["config-smoke.py", "poll-smoke.py --provider microsoft"])]


def test_headless_live_with_stale_twins_warns_and_proceeds(tmp_path):
    events: list = []
    core = make_core(tmp_path, execute=recording_execute(events),
                     local_results=lambda: (results_doc(), (HEAD, TREE)))
    out, err = io.StringIO(), io.StringIO()
    code = sr.headless_main(["--target", "dev", "--run", "config-smoke:default"], core=core, out=out, err=err)
    assert code == 0
    assert "config-smoke (default)" in err.getvalue() and "never ran locally" in err.getvalue()
    assert [e[2] for e in events] == ["bin/config-smoke.py"]


def test_headless_failure_or_blocked_exits_one(tmp_path):
    core = make_core(tmp_path, environ={"PATH": "/bin"})  # dev, nobody signed in: BLOCKED
    out, err = io.StringIO(), io.StringIO()
    assert sr.headless_main(["--target", "dev", "--run", "config-smoke:default"], core=core,
                            out=out, err=err) == 1
    assert "BLOCKED" in out.getvalue()


def test_headless_rejects_an_unknown_harness_or_mode(tmp_path):
    core = make_core(tmp_path)
    err = io.StringIO()
    assert sr.headless_main(["--target", "local", "--run", "nope-smoke"], core=core,
                            out=io.StringIO(), err=err) == 2
    assert sr.headless_main(["--target", "local", "--run", "config-smoke:nope"], core=core,
                            out=io.StringIO(), err=err) == 2


# =============================================================================
# Run history: a local run never writes the real default state dir
# =============================================================================


def default_state_core(tmp_path: Path, execute) -> "sr.RunnerCore":
    """A core with NO injected state_dir: it resolves the state dir like
    production does (XDG_STATE_HOME, else ~/.local/state)."""
    cfg = make_cfg()
    config_path = tmp_path / "config.toml"
    ident.save_config(cfg, config_path)
    return sr.RunnerCore(execute=execute, interactive_execute=lambda *a: pytest.fail("interactive"),
                         clock=Clock(), repo_root=tmp_path / "repo", environ=live_environ(),
                         cfg=cfg, config_path=config_path, probe=None)


@pytest.fixture
def fake_home(tmp_path, monkeypatch) -> Path:
    """Production's fallback (no XDG_STATE_HOME): ~ is a temp folder, so the
    code under test can never reach the developer's real ~/.local/state."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("XDG_STATE_HOME", raising=False)
    return home


LOCAL_STATE = ("repo", "worker", ".local-e2e", "smoke-runner")


def test_bin_conftest_points_the_state_dir_at_a_temp_folder(tmp_path):
    # bin/conftest.py: every test's default state dir is under its tmp_path,
    # so no test can append to ~/.local/state/optical-smoke/runs.jsonl.
    assert ident.state_dir().is_relative_to(tmp_path)
    core = default_state_core(tmp_path, execute=lambda *a: pytest.fail("execute"))
    assert core.state_dir.is_relative_to(tmp_path)
    assert Path.home().is_relative_to(tmp_path)  # the ~ fallback too


def test_local_run_without_xdg_state_home_writes_history_under_local_e2e(tmp_path, fake_home):
    core = default_state_core(tmp_path, local_execute([], harness_text=pass_text()))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    done = core.run_next()
    assert done.outcome.status == "PASS", done.outcome.detail
    assert not (fake_home / ".local").exists()  # nothing under the default state dir
    local_state = tmp_path.joinpath(*LOCAL_STATE)
    rec = json.loads((local_state / "runs.jsonl").read_text().splitlines()[-1])
    assert rec["target"] == "local" and rec["status"] == "PASS"
    assert done.log_path.is_relative_to(local_state / "logs")


def test_inherited_smoke_target_local_never_writes_the_default(tmp_path, fake_home):
    # SMOKE_TARGET=local in the runner's own environment marks every run as
    # local for history, whatever target its row names.
    core = default_state_core(tmp_path, execute=lambda *a: pytest.fail("execute"))
    core.environ["SMOKE_TARGET"] = "local"
    run = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    assert core.state_dir_for(run) == tmp_path.joinpath(*LOCAL_STATE)


def test_local_run_with_explicit_xdg_state_home_writes_there(tmp_path, fake_home, monkeypatch):
    xdg = tmp_path / "xdg"
    monkeypatch.setenv("XDG_STATE_HOME", str(xdg))
    core = default_state_core(tmp_path, local_execute([], harness_text=pass_text()))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="local"))
    core.run_next()
    assert (xdg / "optical-smoke" / "runs.jsonl").exists()
    assert not tmp_path.joinpath(*LOCAL_STATE).exists()
    assert not (fake_home / ".local").exists()


def test_live_run_still_writes_the_default_state_dir(tmp_path, fake_home):
    core = default_state_core(tmp_path, recording_execute([]))
    core.enqueue(sr.QueuedRun(harness="config-smoke", mode="default", target="dev"))
    done = core.run_next()
    assert done.outcome.status == "PASS", done.outcome.detail
    default = fake_home / ".local" / "state" / "optical-smoke"
    rec = json.loads((default / "runs.jsonl").read_text().splitlines()[-1])
    assert rec["target"] == "dev"
    assert done.log_path.is_relative_to(default / "logs")
    assert not tmp_path.joinpath(*LOCAL_STATE).exists()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
