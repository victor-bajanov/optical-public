#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["textual>=0.80", "httpx>=0.27"]
# ///
"""Unified smoke runner — a Textual TUI over bin/_smoke_registry.py (WP1) and
bin/_smoke_identity.py (WP2). See internal design notes (design) and
internal design notes (WP4 section, the mechanical
contract this file implements).

Two layers, deliberately separated so the orchestration is testable without a
real terminal or a real subprocess (bin/test_smoke_runner_tui.py):

  RunnerCore    UI-free: queue, env composition (via _smoke_registry), spawn
                (via an injectable `execute`/`interactive_execute`), log tee +
                scrub, runs.jsonl, pruning, post-run identity re-probe.
                Every I/O boundary (execute, clock, state_dir, environ, probe)
                is a constructor parameter — default_execute/probe_whoami are
                just the production defaults.

  SmokeRunnerApp  Textual App: renders RunnerCore's state, drives the queue
                  from a background thread (`run_worker(thread=True)`), and
                  is the only place App.suspend() is ever called (an
                  interactive harness — identity-smoke, delegation-smoke —
                  hands the real TTY to the child, see
                  _run_interactive_locked; the log viewer's $PAGER
                  hand-off, open_log_in_pager; and the in-runner re-mint's
                  mu-smoke-login.py sign-in, _remint_slots). An interactive child writes
                  its summary to SMOKE_SUMMARY_PATH, which is classified
                  like a captured stream and kept as the run's log.

The runner never imports harness code — harnesses are spawned as
subprocesses, exactly as the shell does today (_smoke_registry.compose_env
builds their argv/env; nothing here parses or interprets what a harness
does).

The `local` target (internal design notes, "Harness
changes" 10) hands runs to bin/local-smoke.py, which starts the stacks and
mints the fake cast. Consecutive local runs that need the same local-smoke
invocation (same --provider, --profile and --fixture: local_invocation_key)
go to ONE `bin/local-smoke.py --parallel N` (RunnerCore.run_next_batch; N is
config.toml's [defaults].local_parallel, default 6), each harness on its own
stack, and plan_queue groups a queue's local runs by that key so they line
up. A run needing another invocation (the other provider, limits'
near-quota fixture, trial-posture's trial profile) is its own batch, after
the one before it. Every row still runs, logs and records on its own: a
batch's rows read "queued in batch" at its start, each flips to running when
local-smoke prints its start line (local-smoke.py start_line), and all
complete from their own summary.json record at its end; a live run after a
batch starts only once the whole batch is over; the kill switch stops the
whole batch (rows it never started end cancelled). Before a
live batch, the local-first prompt
(LocalFirstModal) lists the runs whose local twin isn't a fresh pass in
worker/.local-e2e/results.json. `smoke-runner.py --run HARNESS[:MODE] ...`
runs a queue headless (headless_main; the local-first list is a warning
there). Runbook: "The smoke runner's local target and the local-first
prompt".
"""
from __future__ import annotations

import argparse
import contextlib
import dataclasses
import hashlib
import importlib.util
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import threading
from collections import deque
from concurrent.futures import Future
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Mapping, Sequence

_BIN_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _BIN_DIR.parent


def _load_sibling(name: str):
    """Load bin/<name>.py by path, under sys.modules[name] — the same
    pattern _smoke_registry.py itself uses for _smoke_lib, and every
    bin/test_*.py uses for its subject module. Robust regardless of how
    THIS file is loaded (as __main__, or sibling-loaded by a test via
    spec_from_file_location, which does not put bin/ on sys.path)."""
    spec = importlib.util.spec_from_file_location(name, _BIN_DIR / f"{name}.py")
    assert spec and spec.loader, f"could not load {name} module"
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


_smoke_registry = _load_sibling("_smoke_registry")
_smoke_identity = _load_sibling("_smoke_identity")


# =============================================================================
# RunnerCore — UI-free orchestration
# =============================================================================

DEFAULT_LOG_PRUNE_N = 200


@dataclass(frozen=True)
class QueuedRun:
    harness: str
    mode: str
    target: str
    levels: tuple[str, ...] | None = None
    override_run_day: bool = False
    # WP4-level flag-picker args (reset-smoke-env's --clear-all/--l6-current-
    # week/--dry-run) that aren't part of the registry Mode.args — see the
    # implementation plan's WP1 notes on why they live here, not in the
    # registry. Appended verbatim after compose_env's own argv.
    extra_args: tuple[str, ...] = ()
    # "Run with args…" (key c): the operator's own args, passed verbatim
    # after the row's fixed `uv run <script>` in place of everything
    # harness_args would build (mode args, provider flag, extra_args,
    # --levels). None for every normal run. `levels` is then derived from
    # these args (custom_run), so queue planning, dead-slot marking and
    # classification follow what the harness is actually told to run.
    custom_args: tuple[str, ...] | None = None


class CustomArgsRefused(ValueError):
    """custom_run refused the operator's args; str() is the modal's message."""


def prefill_args(run: QueuedRun) -> str:
    """The "Run with args…" field's starting text: exactly the args a normal
    run of `run` passes after its script (_smoke_registry.harness_args, the
    same builder compose_env uses), shell-quoted."""
    harness = _smoke_registry.HARNESSES[run.harness]
    return shlex.join(_smoke_registry.harness_args(harness, run.mode, run.levels, run.extra_args))


def custom_run(base: QueuedRun, text: str) -> QueuedRun:
    """`base` (the row's harness, mode and campaign target) as a custom run
    of `text`, split with shlex into argv tokens (never a shell). Raises
    CustomArgsRefused for unparseable text or args that would retarget
    another env or provider (_smoke_registry.custom_args_problem)."""
    try:
        args = shlex.split(text)
    except ValueError as e:
        raise CustomArgsRefused(f"could not parse the args: {e}") from None
    harness = _smoke_registry.HARNESSES[base.harness]
    problem = _smoke_registry.custom_args_problem(harness, base.mode, base.target, args)
    if problem is not None:
        raise CustomArgsRefused(problem)
    return dataclasses.replace(base, custom_args=tuple(args), extra_args=(),
                               levels=_smoke_registry.levels_from_args(harness, base.mode, args))


def _custom_tag(run: QueuedRun) -> str:
    """The results-pane marker for a custom run (its exact args), else ""."""
    return f" [custom: {shlex.join(run.custom_args)}]" if run.custom_args is not None else ""


def _run_args(run: QueuedRun) -> tuple[str, ...]:
    """The flags classification reads (reset's --clear-all, ...): a custom
    run's own args, else the modal's extra_args."""
    return run.custom_args if run.custom_args is not None else run.extra_args


@dataclass(frozen=True)
class CompletedRun:
    queued: QueuedRun
    outcome: "_smoke_registry.RunOutcome | None"  # None iff blocked_reason is set
    blocked_reason: str | None
    # Mirrors _smoke_registry.Blocked.advisory (typed, not a substring match
    # on blocked_reason): True only for the overridable run-day gate; False
    # for every other Blocked reason, and for a non-blocked run.
    advisory: bool
    exit_code: int | None
    log_path: Path | None
    duration_s: float
    started_at: datetime
    # Blocked on identities that aren't usable (Blocked.missing_slots: not
    # signed in, or dead after a destructive run), in mode order — what the
    # end-of-drain sign-in offer collects (D4). () for every other run.
    missing_slots: tuple[str, ...] = ()
    # The kill switch landed after this run left the queue but before it
    # spawned: it never ran (outcome None, blocked_reason says so, nothing
    # recorded). The TUI finds its row by identity, if K hasn't already
    # cancelled it.
    cancelled: bool = False


_CANCELLED_REASON = "cancelled (kill switch) before it started"

# bin/local-smoke.py prints one of these on stdout as each job starts
# (local-smoke.py start_line; test_smoke_runner_local speaks it through
# local-smoke's own formatter): `local-smoke:start {"index": i, "harness":
# "<script>", "provider": "<p>"}`, i the job's position in summary.json.
_LOCAL_START_PREFIX = "local-smoke:start "


def _parse_local_start_line(line: str) -> "tuple[int, str] | None":
    """(index, script basename) of a local-smoke start line, else None."""
    if not line.startswith(_LOCAL_START_PREFIX):
        return None
    try:
        d = json.loads(line[len(_LOCAL_START_PREFIX):])
    except ValueError:
        return None
    if not isinstance(d, dict) or type(d.get("index")) is not int or not isinstance(d.get("harness"), str):
        return None
    return d["index"], Path(d["harness"]).name


def plan_queue(runs: Sequence[QueuedRun],
               cfg: "_smoke_identity.RunnerConfig | None" = None) -> list[QueuedRun]:
    """Order a prospective batch (internal design notes
    login.md D3):

      1. reset-smoke-env runs, if any, first.
      2. Every non-destructive run, then the safe half of each split run,
         in selection order.
      3. The token-destructive parts (Harness.token_destructive_levels —
         multiuser's M7 offboard, identity's rebind, delegation's ladder,
         meeting-find's C offboard) last, each an explicit --levels subset,
         greedily ordered to keep the most of them runnable: repeatedly
         take the remaining part whose destroyed slots
         (token_destructive_slots) the fewest OTHER remaining parts need
         (mode_slots); ties keep selection order.

    A custom run ("Run with args…", QueuedRun.custom_args) is never split:
    its args are the operator's exact argv, so a destructive one is deferred
    whole, and one whose args carry --dry-run/--self-test is not deferred.

    One exemption avoids a pointless split: when exactly one run carries
    destructive levels, it is the last run of the batch (reset aside), and
    those levels already sit at the tail of its own level order (true for
    the registry default and for any drawer selection, which preserves
    universe order), the run is left intact — nothing would execute after
    the destruction anyway, and a second uv spawn buys nothing.

    `cfg` resolves the primary sentinels for needs/destroys (default: the
    default config). Applied to the batch action_run_selected enqueues and
    to the runs the end-of-drain sign-in re-queues; a run appended later
    (another 'r' press mid-drain, the reset modal, the day-gate override)
    joins the tail of the live queue as always and is NOT re-planned
    against runs already queued — the queue-reorder keys can still move it.

    Last, local runs are grouped by invocation (group_local_runs), so the
    ones that can share one bin/local-smoke.py run as one parallel batch."""
    return group_local_runs(_plan_queue(runs, cfg))


def _plan_queue(runs: Sequence[QueuedRun],
                cfg: "_smoke_identity.RunnerConfig | None") -> list[QueuedRun]:
    cfg = cfg if cfg is not None else _smoke_identity.default_config()
    resets = [r for r in runs if r.harness == "reset-smoke-env"]
    rest = [r for r in runs if r.harness != "reset-smoke-env"]
    safe_out: list[QueuedRun] = []
    # (origin index, effective levels, safe half, destructive half)
    deferred: list[tuple[int, tuple[str, ...], tuple[str, ...], tuple[str, ...]]] = []
    for i, run in enumerate(rest):
        harness = _smoke_registry.HARNESSES[run.harness]
        effective = _smoke_registry.effective_levels(harness, run.mode, run.levels)
        if run.custom_args is not None:
            # A custom run is the operator's exact argv: never split, but
            # still deferred whole behind the runs its destruction harms
            # (none when its args make it a --dry-run/--self-test).
            if _token_destructive_slots_for(run, cfg):
                deferred.append((i, effective, (), effective))
            else:
                safe_out.append(run)
            continue
        safe, destructive = _smoke_registry.split_token_destructive(harness, run.mode, run.levels)
        if not destructive:
            safe_out.append(run)
            continue
        if safe:
            safe_out.append(dataclasses.replace(run, levels=safe))
        deferred.append((i, effective, safe, destructive))
    if not deferred:
        return resets + safe_out
    if len(deferred) == 1:
        origin_idx, effective, safe, destructive = deferred[0]
        if origin_idx == len(rest) - 1 and effective == safe + destructive:
            return resets + list(rest)
    parts = [rest[i] if rest[i].custom_args is not None else dataclasses.replace(rest[i], levels=destructive)
             for i, _e, _s, destructive in deferred]
    return resets + safe_out + _greedy_destructive_order(parts, cfg)


def local_invocation_key(run: QueuedRun) -> "tuple[str, ...] | None":
    """The bin/local-smoke.py options a local run needs besides its own run
    spec (its mode's --provider, the harness's --profile and --fixture), or
    None for a live run. local-smoke takes each of those once per
    invocation, so only local runs with the same key can share one: a
    custom run's args live inside its spec and never change it."""
    harness = _smoke_registry.HARNESSES.get(run.harness)
    if harness is None or not _smoke_registry.is_local(run.target):
        return None
    try:
        return tuple(_smoke_registry.local_argv(harness, run.mode, (), {})[:-1])
    except (_smoke_registry.Blocked, KeyError, ValueError):
        return None


def group_local_runs(runs: Sequence[QueuedRun]) -> list[QueuedRun]:
    """Within each stretch of consecutive local runs, the runs that share a
    local_invocation_key, grouped together in the order each key first
    appears (stable within a key), so each group drains as one
    `bin/local-smoke.py --parallel N` batch (RunnerCore.run_next_batch).
    Safe because every local run starts its own stacks from the fixture:
    their order never matters. Live runs never move."""
    out: list[QueuedRun] = []
    segment: dict[tuple[str, ...], list[QueuedRun]] = {}

    def flush() -> None:
        for group in segment.values():
            out.extend(group)
        segment.clear()
    for run in runs:
        key = local_invocation_key(run)
        if key is None:
            flush()
            out.append(run)
        else:
            segment.setdefault(key, []).append(run)
    flush()
    return out


def _run_needs(run: QueuedRun, cfg: "_smoke_identity.RunnerConfig") -> frozenset[str]:
    if _smoke_registry.is_local(run.target):
        return frozenset()  # local-smoke mints the fake cast itself
    try:
        return frozenset(_smoke_registry.mode_slots(_smoke_registry.HARNESSES[run.harness], run.mode, cfg))
    except (_smoke_registry.Blocked, KeyError, ValueError):
        return frozenset()


def _greedy_destructive_order(parts: list[QueuedRun], cfg: "_smoke_identity.RunnerConfig") -> list[QueuedRun]:
    """D3 step 3: each round, the remaining part whose destroyed slots the
    fewest other remaining parts need (first in selection order on a tie)."""
    needs = [_run_needs(p, cfg) for p in parts]
    destroys = [frozenset(_token_destructive_slots_for(p, cfg)) for p in parts]
    remaining = list(range(len(parts)))
    out: list[QueuedRun] = []
    while remaining:
        def harmed(i: int) -> int:
            return sum(1 for j in remaining if j != i and destroys[i] & needs[j])
        best = min(remaining, key=lambda i: (harmed(i), i))
        out.append(parts[best])
        remaining.remove(best)
    return out


# =============================================================================
# The local target and the local-first prompt (internal design notes
# e2e-smoke.md, "Harness changes" 10)
# =============================================================================

# bin/local-smoke.py's record of the last local result per harness|provider.
LOCAL_RESULTS_PATH = _REPO_ROOT / "worker" / ".local-e2e" / "results.json"


def tree_key(git: Callable[[list[str]], str]) -> tuple[str, str]:
    """(HEAD, sha256 of the uncommitted diff plus untracked file names): the
    key bin/local-smoke.py records each result under (its tree_key, pinned
    equal by a test; the runner can't import it without its stack code)."""
    head = git(["rev-parse", "HEAD"]).strip()
    h = hashlib.sha256()
    h.update(git(["diff", "HEAD", "--binary"]).encode())
    h.update(b"\0untracked\0")
    h.update(git(["ls-files", "--others", "--exclude-standard"]).encode())
    return head, h.hexdigest()


def read_local_results(path: Path = LOCAL_RESULTS_PATH) -> dict:
    """results.json, or an empty document when it is missing or unreadable
    (every twin then reads as never run)."""
    try:
        doc = json.loads(path.read_text())
        if isinstance(doc, dict) and isinstance(doc.get("results"), dict):
            return doc
    except (OSError, ValueError):
        pass
    return {"version": 1, "results": {}}


def default_local_results() -> "tuple[dict, tuple[str, str] | None]":
    """The production source for RunnerCore.local_results: the recorded
    results and this checkout's tree key (None when git can't say)."""
    def git(args: list[str]) -> str:
        return subprocess.run(["git", "-C", str(_REPO_ROOT), *args], capture_output=True, text=True,
                              check=True).stdout
    try:
        tree = tree_key(git)
    except (OSError, subprocess.CalledProcessError):
        tree = None
    return read_local_results(), tree


@dataclass(frozen=True)
class StaleTwin:
    run: QueuedRun   # the live run whose local twin isn't a fresh pass
    reason: str


def stale_local_twins(runs: Sequence[QueuedRun], results: Mapping,
                      tree: "tuple[str, str] | None") -> list[StaleTwin]:
    """The live runs whose local twin failed (anything but `pass`), never
    ran, or ran on another tree (HEAD or uncommitted diff), one per twin, in
    queue order. Local runs and runs with no twin (engine-smoke pinned to a
    container phase) are never listed."""
    recorded = results.get("results") or {}
    out: list[StaleTwin] = []
    seen: set[str] = set()
    for run in runs:
        if _smoke_registry.is_local(run.target):
            continue
        harness = _smoke_registry.HARNESSES.get(run.harness)
        if harness is None or not _smoke_registry.has_local_twin(harness, run.mode, _run_args(run)):
            continue
        key = _smoke_registry.local_result_key(harness, run.mode)
        if key in seen:
            continue
        seen.add(key)
        rec = recorded.get(key)
        if not isinstance(rec, dict):
            reason = "never ran locally"
        elif rec.get("status") != "pass":
            reason = f"last local run: {rec.get('status')}"
        elif tree is None:
            reason = "can't tell which tree it ran on"
        elif (rec.get("head"), rec.get("tree")) != tuple(tree):
            reason = "ran on a different tree"
        else:
            continue
        out.append(StaleTwin(run=run, reason=reason))
    return out


def local_twin_runs(stale: Sequence[StaleTwin]) -> list[QueuedRun]:
    """The same selections on the local target ("run the local twins
    first")."""
    return [dataclasses.replace(s.run, target=_smoke_registry.LOCAL_TARGET) for s in stale]


def default_execute(argv: Sequence[str], env: Mapping[str, str], cwd: str,
                     line_sink: Callable[[str], None],
                     on_spawn: "Callable[[subprocess.Popen], None] | None" = None) -> int:
    """subprocess.Popen, stderr merged into stdout, line-buffered tee — every
    line reaches `line_sink` as soon as the child writes it (design doc:
    "stdout+stderr stream to the per-run log file (unbuffered tee)")."""
    # stdin detached: the TUI owns the terminal, so a child that would
    # prompt (poll-smoke's mailbox-miss fallback) must see "not a TTY" and
    # exit with its own message rather than block on keystrokes the TUI is
    # also reading.
    # start_new_session: the child leads its own process group (pgid == pid),
    # so the kill switch (K, RunnerCore.kill) can signal `uv run` and the
    # harness under it together. Nothing here needs the terminal (stdin is
    # detached, output is piped).
    proc = subprocess.Popen(
        list(argv), cwd=cwd, env=dict(env),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, errors="replace", start_new_session=True,
    )
    if on_spawn is not None:
        on_spawn(proc)
    assert proc.stdout is not None
    for raw_line in proc.stdout:
        line_sink(raw_line.rstrip("\n"))
    return proc.wait()


def default_interactive_execute(argv: Sequence[str], env: Mapping[str, str], cwd: str) -> int:
    """No pipes at all — the child inherits the real stdio. Only correct to
    call while the terminal has been handed over via App.suspend() (see
    SmokeRunnerApp._run_interactive_locked); RunnerCore itself never calls
    suspend — it captures nothing for an interactive harness and reads the
    summary file the child writes to SMOKE_SUMMARY_PATH instead."""
    proc = subprocess.Popen(list(argv), cwd=cwd, env=dict(env))
    return proc.wait()


def default_remint_execute(argv: Sequence[str], env: Mapping[str, str], cwd: str,
                           run: Callable[..., "subprocess.CompletedProcess"] = subprocess.run,
                           ) -> tuple[int, str]:
    """Run mu-smoke-login.py for an in-runner re-mint (D17): stdout (the
    export block, tokens included) is captured into memory only; stdin and
    stderr are inherited, so its prompts and the browser hand-off reach the
    real terminal — only correct inside App.suspend().

    While the child runs, the parent's SIGINT handler is a Python no-op:
    Ctrl-C at the sign-in prompt reaches the child (same process group) and
    aborts the login without killing the runner and its queue. Not SIG_IGN —
    an ignored disposition survives exec, so the child would ignore Ctrl-C
    too. Restored in `finally`. signal.signal only works on the main thread;
    off it, the handler is left alone."""
    swap = threading.current_thread() is threading.main_thread()
    previous = signal.getsignal(signal.SIGINT) if swap else None
    if swap:
        signal.signal(signal.SIGINT, _ignore_sigint)
    try:
        proc = run(list(argv), cwd=cwd, env=dict(env), stdout=subprocess.PIPE, text=True)
    finally:
        if swap:
            signal.signal(signal.SIGINT, previous)
    return proc.returncode, proc.stdout or ""


def _ignore_sigint(signum, frame) -> None:
    """A Python-level no-op SIGINT handler (see default_remint_execute)."""


@dataclass(frozen=True)
class RemintResult:
    """One in-runner re-mint's outcome. `error` names the slot and the exit
    code or parse failure only — never the login's stdout, which holds the
    tokens (D11, D12)."""
    slot: str
    ok: bool
    error: str | None = None


# Seeded-from-SCHEDULER_* keys: when a re-minted slot's old bearer came from
# this triple, the triple holds the same revoked token and is dropped (D9).
_SCHEDULER_TRIPLE_KEYS = ("SCHEDULER_BEARER", "SCHEDULER_REFRESH_TOKEN", "SCHEDULER_CLIENT_ID",
                          "SCHEDULER_MINTED_AT", "EXPECTED_TEST_ACCOUNT")


def pager_argv(pager: str | None, log_path: Path) -> list[str]:
    """$PAGER split shell-style (it may carry flags, e.g. "less -R"), the
    log path appended. Default `less -R` keeps the harness's ANSI colour."""
    import shlex
    base = shlex.split(pager) if pager and pager.strip() else ["less", "-R"]
    return [*base, str(log_path)]


def default_pager_execute(argv: Sequence[str]) -> int:
    """Real stdio inherited — only correct inside App.suspend()."""
    return subprocess.call(list(argv))


# Where an interactive harness writes its summary (identity-smoke and
# delegation-smoke read it as their --summary-file default). A SMOKE_* name,
# so compose_env scrubs any stale value from the runner's own shell first.
SUMMARY_PATH_VAR = "SMOKE_SUMMARY_PATH"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class RunnerCore:
    """UI-free orchestration: queue, executor, log tee, runs.jsonl, pruning,
    identity seeding/re-probe. Every I/O seam is injectable so tests never
    touch a real subprocess, the real filesystem outside tmp_path, or the
    network."""

    def __init__(
        self,
        *,
        execute: Callable[[Sequence[str], Mapping[str, str], str, Callable[[str], None]], int] = default_execute,
        interactive_execute: Callable[[Sequence[str], Mapping[str, str], str], int] = default_interactive_execute,
        state_dir: Path | None = None,
        clock: Callable[[], datetime] = _utc_now,
        environ: Mapping[str, str] | None = None,
        cfg: "_smoke_identity.RunnerConfig | None" = None,
        config_path: Path | None = None,
        probe: Callable[[str, str], "_smoke_identity.ProbeResult"] | None = _smoke_identity.probe_whoami,
        log_prune_n: int = DEFAULT_LOG_PRUNE_N,
        repo_root: Path | None = None,
        remint_execute: Callable[[Sequence[str], Mapping[str, str], str], tuple[int, str]] = default_remint_execute,
        local_results: "Callable[[], tuple[dict, tuple[str, str] | None]] | None" = None,
    ) -> None:
        # The default spawner reports its child so the kill switch can reach
        # it; an injected execute (tests) calls register_process itself.
        self.execute = (
            (lambda a, e, c, s: default_execute(a, e, c, s, on_spawn=self.register_process))
            if execute is default_execute else execute
        )
        # Kill switch state (K): the running child, how far a kill has gone
        # for it (0 none, 1 SIGINT, 2 SIGKILL), guarded across the app and
        # queue-worker threads. killpg is a seam for tests.
        self._proc_lock = threading.Lock()
        self._proc = None
        self._kill_stage = 0
        # Every kill() bumps the epoch; a run notes it before leaving the
        # queue (_begin_run), so a kill that lands before its child is
        # registered still stops it: the spawn is skipped (_kill_since), or
        # register_process signals the child at once.
        self._kill_epoch = 0
        self._run_epoch: int | None = None
        self.killpg: Callable[[int, int], None] = os.killpg
        self.remint_execute = remint_execute
        # The local-first prompt's source (default_local_results in
        # production); None turns the prompt off.
        self.local_results = local_results
        self.interactive_execute = interactive_execute
        self.state_dir = Path(state_dir) if state_dir is not None else _smoke_identity.state_dir()
        self.clock = clock
        self.environ: dict[str, str] = dict(environ) if environ is not None else dict(os.environ)
        # config_path anchors where rescan() (below) re-reads from — kept
        # distinct from the `cfg` this constructor was handed, so passing an
        # explicit `cfg` still boots with exactly that snapshot (existing
        # callers/tests are unaffected); only an explicit rescan() call
        # reloads from disk.
        self.config_path = config_path if config_path is not None else _smoke_identity.CONFIG_PATH
        self.cfg = cfg if cfg is not None else _smoke_identity.load_config(self.config_path)
        self.probe = probe
        self.log_prune_n = log_prune_n
        self.repo_root = Path(repo_root) if repo_root is not None else _REPO_ROOT
        # A local run's history (runs.jsonl, logs) never lands in the real
        # default state dir: unless the caller injected a state_dir or set
        # XDG_STATE_HOME, it goes under worker/.local-e2e/ (git-ignored).
        self._local_state_dir: Path | None = (
            None if state_dir is not None or os.environ.get("XDG_STATE_HOME")
            else self.repo_root / "worker" / ".local-e2e" / "smoke-runner")

        self.queue: list[QueuedRun] = []
        self.identities: dict[str, _smoke_identity.IdentityTokens] = {}
        self.identity_statuses: dict[str, _smoke_identity.IdentityStatus] = {}
        self.seed_warnings: tuple[str, ...] = ()
        # slot -> "missing X, Y" for a half-exported letter (SeedReport.partial)
        # — computed by seed_identities and, before this round, dropped on
        # the floor; the identity pane now shows these too (a typo'd export
        # must never be invisible).
        self.seed_partial: dict[str, str] = {}
        # slot -> (url, client_id) it was re-minted against in this runner
        # (memory only) — the exit reminder names these: the parent shell
        # still holds their old, revoked tokens.
        self.reminted: dict[str, tuple[str, str]] = {}
        # slot -> (bearer, harness, target) for a slot a token-destructive
        # run destroyed (D4): dead while its identity still holds that
        # bearer, so a re-mint or a rescan with new tokens revives it on its
        # own. `target` is where the end-of-drain offer re-mints it.
        self._dead: dict[str, tuple[str, str, str]] = {}
        # One-line notes from the delegation migration (D1), kept for the
        # session: the first reseed rewrites self.environ, so later ones
        # have nothing left to migrate and would otherwise drop the notice.
        self._migration_notes: list[str] = []
        self._reseed()

    # -- kill switch ----------------------------------------------------

    def register_process(self, proc) -> None:
        """The running child (its pid leads its own process group). A kill
        that landed since its run left the queue, while there was no process
        to signal, is delivered now (SIGINT, so its cleanup still runs)."""
        with self._proc_lock:
            self._proc = proc
            late = (self._run_epoch is not None and self._kill_epoch != self._run_epoch
                    and self._kill_stage == 0)
            if late:
                self._kill_stage = 1
        if late:
            try:
                self.killpg(proc.pid, signal.SIGINT)
            except ProcessLookupError:
                pass

    def _begin_run(self) -> int:
        """Note the kill epoch as a run (or a batch) leaves the queue."""
        with self._proc_lock:
            self._run_epoch = self._kill_epoch
            return self._run_epoch

    def _kill_since(self, epoch: int) -> bool:
        with self._proc_lock:
            return self._kill_epoch != epoch

    def _clear_run(self) -> None:
        with self._proc_lock:
            self._run_epoch = None

    def kill(self) -> str:
        """The kill switch (K). Drops every queued run, then escalates on the
        running child's process group: the first call sends SIGINT, so the
        harness's own finally/teardown still cleans up its calendar events,
        tasks and settings; a second call sends SIGKILL (no cleanup). Returns
        "interrupt", "force", "cleared" (nothing running, queue dropped) or
        "idle" (nothing to do). An interactive harness owns the terminal and
        is stopped with Ctrl-C instead; it never registers a process here."""
        dropped = bool(self.queue)
        self.queue.clear()
        with self._proc_lock:
            self._kill_epoch += 1
            proc = self._proc
            if proc is None:
                # A run between the queue and its spawn is stopped too.
                return "cleared" if dropped or self._run_epoch is not None else "idle"
            if self._kill_stage == 0:
                self._kill_stage, sig, result = 1, signal.SIGINT, "interrupt"
            else:
                self._kill_stage, sig, result = 2, signal.SIGKILL, "force"
        try:
            self.killpg(proc.pid, sig)
        except ProcessLookupError:
            pass  # it exited between the check and the signal
        return result

    def _end_process(self) -> int:
        """Forget the finished child; return how far a kill went for it."""
        with self._proc_lock:
            stage, self._proc, self._kill_stage = self._kill_stage, None, 0
            self._run_epoch = None
        return stage

    # -- identities -----------------------------------------------------

    def _reseed(self) -> "_smoke_identity.SeedReport":
        # D1: a gated A_* export becomes A_DLG_* in the runner's own environ
        # (memory only), so a later re-mint of plain A under smoke-cli can't
        # take the delegation identity down with it.
        self.environ, notes = _smoke_identity.migrate_delegation_env(self.environ)
        for note in notes:
            if note not in self._migration_notes:
                self._migration_notes.append(note)
        report = _smoke_identity.seed_identities(self.environ, self.cfg)
        self.identities = report.identities
        self.seed_warnings = tuple(self._migration_notes) + tuple(
            w for w in report.warnings if w not in self._migration_notes)
        self.seed_partial = dict(report.partial)
        return report

    def rescan(self) -> "_smoke_identity.SeedReport":
        """Re-read self.environ (NOT necessarily the real process env — see
        the `environ` ctor param — this can never see exports a shell made
        in its OWN environment after this process started; the UI is what
        says so, not this method) AND config.toml, via self.config_path —
        an on-disk edit (hand-editing, or the settings modal's apply) must
        take effect on rescan, not sit ignored behind the boot-time cfg
        snapshot."""
        self.cfg = _smoke_identity.load_config(self.config_path)
        return self._reseed()

    def client_id_for(self, slot: str) -> str:
        """The OAuth client `slot` is minted with (D1): the configured
        delegation client for an a-dlg slot, smoke-cli for every other slot
        whatever the seeded env carried. Re-mints and every copy-ready login
        command pass it."""
        return _smoke_identity.slot_client_id(slot, self.cfg)

    # -- dead slots (D4) ----------------------------------------------------

    def is_dead(self, slot: str) -> bool:
        """True while `slot` still holds the bearer a destructive run
        destroyed."""
        dead = self._dead.get(slot)
        tokens = self.identities.get(slot)
        return dead is not None and tokens is not None and tokens.bearer == dead[0]

    def dead_slots(self) -> tuple[str, ...]:
        """Every slot currently dead, in the order the runs destroyed them."""
        return tuple(s for s in self._dead if self.is_dead(s))

    def live_identities(self) -> dict[str, "_smoke_identity.IdentityTokens"]:
        """The seeded identities minus the dead ones: what a run composes
        against, so a dead slot reads as not signed in."""
        return {s: t for s, t in self.identities.items() if not self.is_dead(s)}

    def _dead_status(self, slot: str) -> "_smoke_identity.IdentityStatus":
        return _smoke_identity.IdentityStatus(
            slot=slot, state=_smoke_identity.IdentityState.STALE,
            detail=f"offboarded by {self._dead[slot][1]}")

    def _mark_dead(self, run: QueuedRun) -> None:
        """After `run` actually ran: the slots its destructive levels
        destroy are dead from now on (no probe needed, no modal)."""
        for slot in _token_destructive_slots_for(run, self.cfg):
            tokens = self.identities.get(slot)
            if tokens is None:
                continue  # nothing seeded: it already reads as not signed in
            self._dead[slot] = (tokens.bearer, run.harness, run.target)
            self.identity_statuses[slot] = self._dead_status(slot)

    def dead_target(self, slot: str) -> str | None:
        """The target of the run that destroyed `slot` (None if not dead)."""
        dead = self._dead.get(slot)
        return dead[2] if dead is not None else None

    def remint(self, slot: str, target: str | None = None) -> RemintResult:
        """Sign `slot` in again from inside the runner (plan D6, D8-D12):
        run mu-smoke-login.py for that one slot via `remint_execute` (stdout
        captured in memory), parse its export block, merge ONLY the slot's
        own token family into self.environ, and reseed. Never probes (the
        App starts the probe off the UI thread), and writes no runs.jsonl
        record or log file. On any failure — a non-login slot, a raised
        exception, a non-zero exit, unparseable output, a missing required
        key — environ, identities, identity_statuses and reminted are left
        exactly as they were, and the error never carries the stdout.

        `target` is the target to mint against (default: the current one).
        The end-of-drain sign-in offer passes the target of the run that
        needed or destroyed the slot, which the operator may have cycled
        away from since."""
        def fail(why: str) -> RemintResult:
            return RemintResult(slot=slot, ok=False, error=f"re-mint {slot}: {why}")

        try:
            stem = _smoke_identity.slot_env_stem(slot)
        except ValueError:
            return fail("no sign-in for this slot")
        url = _smoke_registry.TARGETS[_target_name_for_slot(slot, target or self.cfg.target)].scheduler_url
        existing = self.identities.get(slot)
        client_id = self.client_id_for(slot)
        argv = ["uv", "run", *_smoke_identity.login_argv(slot, self.cfg, url, client_id)]

        try:
            code, stdout = self.remint_execute(argv, dict(self.environ), str(self.repo_root))
        except Exception as e:  # noqa: BLE001 — must never escape to the UI
            return fail(f"could not run the sign-in — {type(e).__name__}: "
                        f"{_smoke_identity.scrub_secrets(str(e))}")
        if code != 0:
            return fail(f"sign-in exited {code}")
        try:
            exports = _smoke_identity.parse_login_exports(stdout)
        except ValueError as e:
            return fail(str(e))  # names the line number only

        required = {k: exports.get(f"{stem}_{k}") for k in ("BEARER", "REFRESH", "MINTED_AT")}
        missing = [f"{stem}_{k}" for k, v in required.items() if not v]
        if missing:
            return fail(f"sign-in output has no {', '.join(missing)}")

        new_env = dict(self.environ)
        scheduler_bearer = (new_env.get("SCHEDULER_BEARER") or "").strip()
        if existing is not None and scheduler_bearer and existing.bearer == scheduler_bearer:
            for k in _SCHEDULER_TRIPLE_KEYS:
                new_env.pop(k, None)
        for k, v in required.items():
            new_env[f"{stem}_{k}"] = v
        email = exports.get(f"{stem}_EXPECTED_EMAIL")
        if email:
            new_env[f"{stem}_EXPECTED_EMAIL"] = email
        new_client = exports.get(f"{stem}_CLIENT_ID")
        if new_client:
            new_env[f"{stem}_CLIENT_ID"] = new_client
        else:
            new_env.pop(f"{stem}_CLIENT_ID", None)

        saved = (self.environ, self.identities, self.seed_warnings, self.seed_partial)
        try:
            self.environ = new_env
            self._reseed()
        except Exception as e:  # noqa: BLE001
            self.environ, self.identities, self.seed_warnings, self.seed_partial = saved
            return fail(f"reseed failed — {type(e).__name__}")
        self.identity_statuses.pop(slot, None)
        self.reminted[slot] = (url, client_id)
        return RemintResult(slot=slot, ok=True)

    def _probe_url_for_slot(self, slot: str) -> str:
        """A bearer is minted against one host, so probe each slot where it
        will actually be used: a microsoft:<letter> slot always against the
        target hosting provider "microsoft" (see _target_name_for_slot,
        which derives this from Target.providers rather than a hardcoded
        literal); Google letters against the CURRENT target —
        meeting/poll/multiuser run on several targets, with A/B/C tokens
        minted against the current host (`mu-smoke-login.py <L> --url
        <host>`)."""
        return _target_url_for_slot(self.cfg, slot)

    def probe_all(self) -> dict[str, "_smoke_identity.IdentityStatus"]:
        """GET /v1/whoami for every currently-seeded identity. Side-effect-
        free per _smoke_identity.probe_whoami; a probe exception (a fake in
        tests raising, or a genuinely broken injected probe) degrades to
        PROBE_ERROR rather than propagating — a probe hiccup must never take
        the whole pane down.

        Probes run on a thread and can overlap a re-mint (or a newer probe),
        so the verdicts are merged, not swapped in wholesale: a slot keeps
        this probe's verdict only if its bearer is still the one probed.
        A slot whose bearer changed meanwhile keeps whatever a newer probe
        wrote (or stays unprobed) — never the revoked token's verdict."""
        now = self.clock()
        snapshot = dict(self.identities)
        statuses: dict[str, _smoke_identity.IdentityStatus] = {}
        for slot, tokens in snapshot.items():
            result = None
            if self.probe is not None:
                try:
                    result = self.probe(self._probe_url_for_slot(slot), tokens.bearer)
                except Exception:
                    result = _smoke_identity.ProbeResult(status=None, body={})
            statuses[slot] = _smoke_identity.classify(tokens, result, now)
        merged: dict[str, _smoke_identity.IdentityStatus] = {}
        previous = self.identity_statuses
        for slot, tokens in self.identities.items():
            probed = snapshot.get(slot)
            if probed is not None and probed.bearer == tokens.bearer and slot in statuses:
                merged[slot] = statuses[slot]
            elif slot in previous:
                merged[slot] = previous[slot]
            if self.is_dead(slot):
                # A destroyed token is dead whatever a probe says.
                merged[slot] = self._dead_status(slot)
        self.identity_statuses = merged
        return statuses

    # -- local-first ------------------------------------------------------

    def stale_local_twins(self, runs: Sequence[QueuedRun]) -> list[StaleTwin]:
        """The live runs in `runs` whose local twin isn't a fresh pass, or []
        when the prompt is off. Never raises: an unreadable source lists
        nothing rather than blocking a live run."""
        if self.local_results is None:
            return []
        try:
            results, tree = self.local_results()
        except Exception:  # noqa: BLE001 - advisory only, never in the way
            return []
        return stale_local_twins(runs, results, tree)

    # -- queue ------------------------------------------------------------

    def enqueue(self, run: QueuedRun) -> None:
        self.queue.append(run)

    def reorder(self, new_order: Sequence[int]) -> None:
        """Reorder the still-pending queue by index permutation — the design
        doc requires the queue be "visible and reorderable before start"."""
        self.queue = [self.queue[i] for i in new_order]

    # -- log naming / pruning / runs.jsonl ---------------------------------

    def state_dir_for(self, run: QueuedRun) -> Path:
        """Where `run`'s log and runs.jsonl record go: the state dir, except
        that a local run (the local target, or SMOKE_TARGET=local in the
        runner's own env) never writes the real default one."""
        local = (_smoke_registry.is_local(run.target)
                 or self.environ.get("SMOKE_TARGET") == _smoke_registry.LOCAL_TARGET)
        if local and self._local_state_dir is not None:
            return self._local_state_dir
        return self.state_dir

    def _log_path_for(self, run: QueuedRun, started: datetime) -> Path:
        ts = started.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        suffix = f"-{run.mode}" if run.mode != "default" else ""
        base = self.state_dir_for(run) / "logs" / f"{ts}-{run.harness}{suffix}"
        candidate = base.with_suffix(".log")
        n = 2
        # N1: two runs completing within the same wall-clock second (a fast
        # harness, or several Blocked-then-real runs in quick succession)
        # would otherwise collide on this 1-second-resolution filename and
        # the second run's open("w", ...) would silently truncate the
        # first's log — dedupe with a numeric suffix instead.
        while candidate.exists():
            candidate = base.parent / f"{base.name}-{n}.log"
            n += 1
        return candidate

    def _prune_logs(self, run: QueuedRun) -> None:
        logs_dir = self.state_dir_for(run) / "logs"
        if not logs_dir.is_dir():
            return
        # Filename timestamps are yyyymmddThhmmssZ prefixes -> lexicographic
        # sort is chronological sort.
        files = sorted(logs_dir.glob("*.log"))
        excess = len(files) - self.log_prune_n
        for f in files[:max(excess, 0)]:
            f.unlink(missing_ok=True)

    def _append_run_record(self, run: QueuedRun, exit_code: int | None,
                            outcome: "_smoke_registry.RunOutcome",
                            log_path: Path | None, duration: float, started: datetime) -> None:
        runs_path = self.state_dir_for(run) / "runs.jsonl"
        runs_path.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "ts": started.astimezone(timezone.utc).isoformat(),
            "harness": run.harness,
            "mode": run.mode,
            "target": run.target,
            "levels": list(run.levels) if run.levels is not None else None,
            "extra_args": list(run.extra_args),
            "custom": run.custom_args is not None,
            "custom_args": list(run.custom_args) if run.custom_args is not None else None,
            "exit_code": exit_code,
            "status": outcome.status,
            "levels_detail": [
                {"label": lv.label, "status": lv.status, "notes": lv.notes} for lv in outcome.levels
            ],
            "log_path": str(log_path) if log_path is not None else None,
            "duration_s": duration,
        }
        with runs_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record) + "\n")

    # -- run ----------------------------------------------------------------

    def compose_for(
        self, run: QueuedRun,
    ) -> "tuple[_smoke_registry.ComposedRun, None] | tuple[None, _smoke_registry.Blocked]":
        """Compose env for `run` (or determine why it's Blocked) WITHOUT
        popping it off the queue — a pure peek. run_next() accepts the
        result back via `precomposed` so a caller that needs to know the
        verdict ahead of time (SmokeRunnerApp: is this interactive run
        actually going to spawn, before deciding whether to hand over the
        TTY) and the actual spawn share the exact same compose_env call
        rather than two — closing the window for a concurrent rescan() to
        produce a different verdict between the pre-check and the spawn."""
        harness = _smoke_registry.HARNESSES[run.harness]
        try:
            composed = _smoke_registry.compose_env(
                harness, run.mode, run.target, self.environ, self.live_identities(), self.cfg,
                levels=run.levels, override_run_day=run.override_run_day,
                extra_args=run.extra_args,
            )
            if run.custom_args is not None:
                argv = (_smoke_registry.local_argv(harness, run.mode, run.custom_args, self.environ)
                        if _smoke_registry.is_local(run.target)
                        else _smoke_registry.custom_argv(harness, run.custom_args))
                composed = dataclasses.replace(composed, argv=argv)
            return composed, None
        except _smoke_registry.Blocked as e:
            return None, self._explain_dead(run, e)

    def config_blocked(self, run: QueuedRun) -> "_smoke_registry.Blocked | None":
        """Why `run` can't compose for a reason no sign-in fixes (wrong
        target, a missing secret or setting, the day gate), or None: every
        slot the mode projects is assumed signed in (D5's "blocked by
        config")."""
        identities: dict[str, object] = dict(self.live_identities())
        for slot in _run_needs(run, self.cfg):
            identities.setdefault(slot, _smoke_identity.IdentityTokens(
                slot=slot, bearer="", refresh="", email=_smoke_identity.slot_email(slot, self.cfg)))
        try:
            _smoke_registry.compose_env(
                _smoke_registry.HARNESSES[run.harness], run.mode, run.target, self.environ, identities,
                self.cfg, levels=run.levels, override_run_day=run.override_run_day, extra_args=run.extra_args)
        except _smoke_registry.Blocked as e:
            return e
        return None

    def _explain_dead(self, run: QueuedRun, blocked: "_smoke_registry.Blocked") -> "_smoke_registry.Blocked":
        """A Blocked whose missing slots include a dead one says so ("needs
        re-mint: google:b (offboarded by multiuser-smoke)") rather than
        "not signed in"; missing_slots is unchanged."""
        dead = [s for s in blocked.missing_slots if self.is_dead(s)]
        if not dead:
            return blocked
        absent = [s for s in blocked.missing_slots if s not in dead]
        by = sorted({self._dead[s][1] for s in dead})
        reason = f"needs re-mint: {', '.join(dead)} (offboarded by {', '.join(by)})"
        if absent:
            reason += f"; not signed in: {', '.join(absent)}"
        reason += (f" — needed by {run.harness} mode {run.mode!r}; the runner offers the sign-in "
                   f"when the queue drains, or press m on the identity row")
        return _smoke_registry.Blocked(reason, advisory=blocked.advisory,
                                       missing_slots=blocked.missing_slots)

    def run_next(
        self,
        *,
        on_start: Callable[[QueuedRun, Path | None], None] | None = None,
        precomposed: "tuple | None" = None,
    ) -> CompletedRun:
        """Compose env, spawn (or, for a Blocked run, don't), tee+scrub to
        the log file, parse, record, re-probe. Synchronous and blocking by
        design — the callers (SmokeRunnerApp's worker thread, headless_main)
        drain the queue through run_next_batch, which is this for a live run
        and a batch of consecutive local runs otherwise. A local run here
        is a batch of one.

        `on_start(run, log_path)` fires exactly once, right after the
        Blocked-check passes and the log path (for an interactive harness,
        the summary file it is asked to write) is known — but strictly
        BEFORE the child is actually
        spawned, so a caller can flip a "running" UI state at the right
        moment (SmokeRunnerApp._mark_row_running) — never for a Blocked run,
        which never spawns.

        `precomposed`: an (composed, blocked) pair already produced by
        compose_for(run) for this exact run — pass it to skip recomposing
        (see compose_for's docstring, N2). Composed fresh via compose_for()
        when omitted (every existing direct caller/test)."""
        if not self.queue:
            raise IndexError("run_next() called on an empty queue")
        epoch = self._begin_run()
        run = self.queue.pop(0)
        harness = _smoke_registry.HARNESSES[run.harness]
        started = self.clock()

        composed, blocked = precomposed if precomposed is not None else self.compose_for(run)

        if blocked is not None:
            self._clear_run()
            return CompletedRun(
                queued=run, outcome=None, blocked_reason=blocked.reason, advisory=blocked.advisory,
                exit_code=None, log_path=None, duration_s=0.0, started_at=started,
                missing_slots=tuple(getattr(blocked, "missing_slots", ()) or ()),
            )

        # A local run is bin/local-smoke.py's, which runs any harness headless
        # and captured (it mints the cast itself), so never the TTY hand-off:
        # a batch of one (run_next_batch).
        if _smoke_registry.is_local(run.target):
            return self._run_local_batch([(run, composed)], started, on_start, epoch)[0]

        argv = composed.argv  # extra_args (or a custom run's own args) already in place
        classify = self._classify_args(run)
        if harness.interactive:
            # R1: the child owns the real TTY, so nothing is captured; it
            # writes its summary (the colon step lines + TOTAL) to this path
            # instead, which then goes through the same classify_run as any
            # captured stream and stays as the run's log.
            summary_path = self._log_path_for(run, started)
            summary_path.parent.mkdir(parents=True, exist_ok=True)
            env = {**composed.env, SUMMARY_PATH_VAR: str(summary_path)}
            if on_start is not None:
                on_start(run, summary_path)
            try:
                exit_code = self.interactive_execute(argv, env, str(self.repo_root))
            except Exception as e:
                return self._spawn_failure(run, started, None, e)
            finally:
                self._clear_run()
            text, log_path = self._read_summary(summary_path)
            outcome = _smoke_registry.classify_run(run.harness, exit_code, text, **classify)
            if log_path is None:
                # No log exists to "see": the child's output went to the
                # terminal only.
                reason = outcome.detail.replace(" — see log", "")
                outcome = dataclasses.replace(outcome, detail=(
                    f"no summary file — output went to the terminal only "
                    f"(exit code {exit_code}); {reason}"))
            self._prune_logs(run)
        else:
            log_path = self._log_path_for(run, started)
            log_path.parent.mkdir(parents=True, exist_ok=True)
            if on_start is not None:
                on_start(run, log_path)
            if self._kill_since(epoch):
                return self._cancelled([run], [log_path], started)[0]
            lines: list[str] = []
            try:
                with log_path.open("w", encoding="utf-8") as f:
                    def line_sink(line: str, _f=f, _lines=lines) -> None:
                        scrubbed = _smoke_identity.scrub_secrets(line)
                        _f.write(scrubbed + "\n")
                        _f.flush()
                        _lines.append(scrubbed)
                    try:
                        exit_code = self.execute(argv, composed.env, str(self.repo_root), line_sink)
                    finally:
                        kill_stage = self._end_process()
            except Exception as e:
                self._prune_logs(run)
                return self._spawn_failure(run, started, log_path, e)
            text = "\n".join(lines)
            outcome = _smoke_registry.classify_run(run.harness, exit_code, text, **classify)
            if kill_stage:
                outcome = _killed_outcome(outcome, kill_stage, exit_code)
            self._prune_logs(run)

        return self._finish(run, exit_code, outcome, log_path, started)

    def _finish(self, run: QueuedRun, exit_code: int | None, outcome: "_smoke_registry.RunOutcome",
                log_path: Path | None, started: datetime, *, probe: bool = True) -> CompletedRun:
        """The tail every spawned run shares: the custom dry-run verdict, the
        runs.jsonl record, dead-slot marking and the post-run re-probe."""
        outcome = _custom_dry_run_outcome(run, exit_code, outcome)
        finished = self.clock()
        duration = (finished - started).total_seconds()
        self._append_run_record(run, exit_code, outcome, log_path, duration, started)
        # D4: the child ran (a dry run changes nothing). A failed run counts
        # too: the runner can't tell whether the revocation happened first.
        if outcome.status != "DRY_RUN":
            self._mark_dead(run)
        if probe and self.probe is not None:
            self.probe_all()

        return CompletedRun(
            queued=run, outcome=outcome, blocked_reason=None, advisory=False,
            exit_code=exit_code, log_path=log_path, duration_s=duration, started_at=started,
        )

    @staticmethod
    def _classify_args(run: QueuedRun) -> dict:
        harness = _smoke_registry.HARNESSES[run.harness]
        return dict(
            mode=run.mode,
            expected_levels=_smoke_registry.effective_levels(harness, run.mode, run.levels),
            extra_args=_run_args(run),
        )

    # -- local batches ------------------------------------------------------

    def run_next_batch(
        self,
        *,
        on_start: Callable[[QueuedRun, Path | None], None] | None = None,
        on_queued: Callable[[QueuedRun, Path | None], None] | None = None,
        precomposed: "tuple | None" = None,
    ) -> list[CompletedRun]:
        """Run the head of the queue and return its completions, in queue
        order. A live run (or a Blocked one) is run_next's, alone. A local
        run takes every run straight after it in the queue that is local,
        composes, and needs the same bin/local-smoke.py invocation (same
        argv but the run spec, same env: local_invocation_key's provider,
        profile and fixture, and the port base), and they run as ONE
        `bin/local-smoke.py --parallel <config local_parallel>` with every
        run spec, each harness on its own stack. The batch stops at the
        first run that can't join; that run is the next batch. Synchronous:
        what follows a batch (a live run above all) starts only once the
        whole batch is over.

        local-smoke runs `local_parallel` harnesses at once and queues the
        rest, so a batch of several runs fires `on_queued(run, log_path)` for
        each, in order, before the one spawn, and `on_start(run, log_path)`
        for a run only when local-smoke prints that run's start line
        (local-smoke.py start_line; any order). A run local-smoke never said
        it started gets `on_start` just before it completes (a local-smoke
        that prints no start lines), unless the kill switch stopped the
        batch: then it completes cancelled. A batch of one fires `on_start`
        before its spawn, as run_next does. `precomposed` is
        compose_for(head), as for run_next."""
        if not self.queue:
            raise IndexError("run_next_batch() called on an empty queue")
        head = self.queue[0]
        if not _smoke_registry.is_local(head.target):
            return [self.run_next(on_start=on_start, precomposed=precomposed)]
        composed, blocked = precomposed if precomposed is not None else self.compose_for(head)
        if blocked is not None:
            return [self.run_next(on_start=on_start, precomposed=(composed, blocked))]
        key = self._batch_key(composed)
        batch: list[tuple[QueuedRun, "_smoke_registry.ComposedRun"]] = [(head, composed)]
        for nxt in list(self.queue[1:]):
            if not _smoke_registry.is_local(nxt.target):
                break
            c, b = self.compose_for(nxt)
            if b is not None or self._batch_key(c) != key:
                break
            batch.append((nxt, c))
        # Pop exactly the runs gathered, unless the kill switch emptied the
        # queue meanwhile (then run what was already taken, or nothing).
        epoch = self._begin_run()
        taken: list[tuple[QueuedRun, "_smoke_registry.ComposedRun"]] = []
        for run, c in batch:
            try:
                if self.queue[0] is not run:
                    break
                self.queue.pop(0)
            except IndexError:
                break
            taken.append((run, c))
        if not taken:
            self._clear_run()
            raise IndexError("the queue was emptied before the batch started")
        return self._run_local_batch(taken, self.clock(), on_start, epoch, on_queued)

    def _cancelled(self, runs: Sequence[QueuedRun], logs: Sequence[Path],
                   started: datetime) -> list[CompletedRun]:
        """The runs a kill stopped before their spawn: their (empty) log
        files go, nothing is recorded, each completes cancelled."""
        self._clear_run()
        for log_path in logs:
            log_path.unlink(missing_ok=True)
        return [CompletedRun(queued=run, outcome=None, blocked_reason=_CANCELLED_REASON, advisory=False,
                             exit_code=None, log_path=None, duration_s=0.0, started_at=started,
                             cancelled=True)
                for run in runs]

    @staticmethod
    def _batch_key(composed: "_smoke_registry.ComposedRun") -> tuple:
        return tuple(composed.argv[:-1]), tuple(sorted(composed.env.items()))

    def _run_local_batch(self, batch: "Sequence[tuple[QueuedRun, _smoke_registry.ComposedRun]]",
                         started: datetime,
                         on_start: Callable[[QueuedRun, Path | None], None] | None,
                         epoch: int,
                         on_queued: Callable[[QueuedRun, Path | None], None] | None = None) -> list[CompletedRun]:
        """One bin/local-smoke.py for every run of `batch` (all composed
        with the same invocation, run_next_batch): `--run-dir`, then
        `--parallel N` when there is more than one run, then the shared
        options and every run spec in queue order. Each run keeps its own
        log file and runs.jsonl record: local-smoke's lines are teed into
        every run's log, then each run's own harness log is appended and
        its verdict read from its own record in summary.json (records are
        in run-spec order). Rows start as run_next_batch describes."""
        logs: list[Path] = []
        for run, _c in batch:
            log_path = self._log_path_for(run, started)
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.touch()  # reserve the name: the next run's must differ
            logs.append(log_path)
        head_argv = batch[0][1].argv
        # local-smoke's summary.json and the harness logs land here, under
        # worker/.local-e2e/ (git-ignored; the launcher refuses a state dir
        # anywhere else).
        run_dir = self.repo_root / "worker" / ".local-e2e" / f"runner-{logs[0].stem}"
        parallel = ("--parallel", str(self.cfg.local_parallel)) if len(batch) > 1 else ()
        argv = (*head_argv[:3], "--run-dir", str(run_dir), *parallel, *head_argv[3:-1],
                *(c.argv[-1] for _r, c in batch))
        # The rows that are running: a batch of one from its spawn, a bigger
        # batch's from each one's start line.
        running: set[int] = set()

        def start(i: int) -> None:
            if i not in running:
                running.add(i)
                if on_start is not None:
                    on_start(batch[i][0], logs[i])
        if len(batch) == 1:
            start(0)
        elif on_queued is not None:
            for (run, _c), log_path in zip(batch, logs):
                on_queued(run, log_path)
        # K after the batch left the queue, before local-smoke has a process
        # to signal: never spawn it.
        if self._kill_since(epoch):
            return self._cancelled([r for r, _c in batch], logs, started)
        scripts = [Path(shlex.split(c.argv[-1])[0]).name if c.argv[-1] else "" for _r, c in batch]
        try:
            with contextlib.ExitStack() as files_cm:
                files = [files_cm.enter_context(p.open("w", encoding="utf-8")) for p in logs]

                def line_sink(line: str) -> None:
                    scrubbed = _smoke_identity.scrub_secrets(line)
                    for f in files:
                        f.write(scrubbed + "\n")
                        f.flush()
                    begun = _parse_local_start_line(line)
                    # A line naming no row of this batch (or another script
                    # than the row's) is not trusted to start anything.
                    if begun is not None and 0 <= begun[0] < len(batch) and begun[1] == scripts[begun[0]]:
                        start(begun[0])
                try:
                    exit_code = self.execute(argv, batch[0][1].env, str(self.repo_root), line_sink)
                finally:
                    kill_stage = self._end_process()
        except Exception as e:
            self._prune_logs(batch[0][0])
            return [self._spawn_failure(run, started, log_path, e) for (run, _c), log_path in zip(batch, logs)]
        records = self._read_local_summary(run_dir)
        # Records pair with runs by position only: a summary with another
        # count can't be paired with any confidence, so every row fails.
        miscounted = records is not None and len(records) != len(batch)
        out: list[CompletedRun] = []
        for i, ((run, _c), log_path) in enumerate(zip(batch, logs)):
            rec = records[i] if records is not None and i < len(records) else None
            # A harness that ran has a duration in its record, start line or
            # not; one that never started has none.
            ran = i in running or (not miscounted and isinstance(rec, dict) and "duration_s" in rec)
            if kill_stage and not ran:
                # The kill stopped the batch before this harness started:
                # cancelled, like a queued run (nothing recorded).
                log_path.unlink(missing_ok=True)
                out.append(CompletedRun(queued=run, outcome=None, blocked_reason=_CANCELLED_REASON,
                                        advisory=False, exit_code=None, log_path=None, duration_s=0.0,
                                        started_at=started, cancelled=True))
                continue
            start(i)
            if miscounted:
                outcome = _smoke_registry.RunOutcome("FAIL", (), (
                    f"local-smoke's summary has {len(records)} record(s) for this batch's "
                    f"{len(batch)} run(s) (exit {exit_code}) — see log"))
            else:
                outcome = self._local_outcome(run, exit_code, rec, log_path, self._classify_args(run))
            # A harness the kill cut short (or never let start) is killed;
            # one that had already finished keeps its own verdict.
            if kill_stage and (not isinstance(rec, dict) or rec.get("status") == "interrupted"):
                outcome = _killed_outcome(outcome, kill_stage, exit_code)
            out.append(self._finish(run, exit_code, outcome, log_path, started, probe=False))
        self._prune_logs(batch[0][0])
        if self.probe is not None:
            self.probe_all()
        return out

    @staticmethod
    def _read_local_summary(run_dir: Path) -> "list | None":
        """summary.json's run records (one per run spec, in order), or None
        when local-smoke wrote none or it can't be read."""
        try:
            runs = json.loads((run_dir / "summary.json").read_text())["runs"]
        except (OSError, ValueError, KeyError, TypeError):
            return None
        return runs if isinstance(runs, list) else None

    def _local_outcome(self, run: QueuedRun, exit_code: int, rec: object, log_path: Path,
                       classify: dict) -> "_smoke_registry.RunOutcome":
        """A local run's verdict: the harness's own log and exit code, read
        back from its record in local-smoke's summary.json and classified
        like a live run. A stack, fixture or mint failure, no record, or a
        leak is FAIL. The harness log is appended (scrubbed) to the run's
        log."""
        def fail(detail: str) -> "_smoke_registry.RunOutcome":
            return _smoke_registry.RunOutcome("FAIL", (), detail)
        if not isinstance(rec, dict):
            return fail(f"bin/local-smoke.py exited {exit_code} without a summary — see log")
        script = Path(_smoke_registry.HARNESSES[run.harness].script).name
        if rec.get("harness") not in (None, script):
            return fail(f"local-smoke's summary record is {rec.get('harness')!r}, not {script!r} — see log")
        status, harness_exit = rec.get("status"), rec.get("harness_exit")
        if harness_exit is None or status in ("error", "interrupted"):
            why = _smoke_identity.scrub_secrets(str(rec.get("error") or "no harness ran"))
            return fail(f"local stack {status}: {why} (local-smoke exit {exit_code}) — see log")
        try:
            raw = Path(rec["log"]).read_text(encoding="utf-8", errors="replace")
        except (OSError, KeyError, TypeError):
            return fail("the harness log is missing — see log")
        lines = [_smoke_identity.scrub_secrets(line) for line in raw.splitlines()]
        text = "\n".join(lines)
        with log_path.open("a", encoding="utf-8") as f:
            f.write(f"---- harness log ({rec['log']}) ----\n{text}\n")
        outcome = _smoke_registry.classify_run(run.harness, harness_exit, text, **classify)
        leaks = [_smoke_identity.scrub_secrets(str(x)) for x in rec.get("leaks") or ()]
        if leaks:
            outcome = _smoke_registry.RunOutcome(
                "FAIL", outcome.levels, f"leak check: {'; '.join(leaks)} (harness: {outcome.status})")
        return outcome

    @staticmethod
    def _read_summary(path: Path) -> "tuple[str, Path | None]":
        """An interactive run's summary file, scrubbed in place like a
        captured log. ("", None) when the child never wrote one (it crashed
        first, or predates the flag)."""
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            return "", None
        lines = [_smoke_identity.scrub_secrets(line) for line in raw.splitlines()]
        text = "\n".join(lines)
        path.write_text(text + ("\n" if lines else ""), encoding="utf-8")
        return text, path

    def _spawn_failure(self, run: QueuedRun, started: datetime, log_path: Path | None,
                        exc: Exception) -> CompletedRun:
        """SECURITY (B1): an exception escaping the actual spawn — a Popen
        failure (e.g. `uv` missing -> FileNotFoundError), a mid-stream
        decode error, anything else — must NEVER propagate out of run_next.
        An uncaught exception reaches Textual's default crash handler, whose
        rich.traceback.Traceback(show_locals=True) prints this frame's
        locals — including `composed.env`, which holds REAL bearer/refresh
        tokens — to the terminal. scrub_secrets() belt-and-braces the
        message text too, in case str(exc) itself echoed a token shape back
        (e.g. a URL or header an OS error message happened to quote)."""
        finished = self.clock()
        duration = (finished - started).total_seconds()
        detail = f"spawn failed — {_smoke_identity.scrub_secrets(str(exc))}"
        outcome = _smoke_registry.RunOutcome("FAIL", (), detail)
        self._append_run_record(run, None, outcome, log_path, duration, started)
        return CompletedRun(
            queued=run, outcome=outcome, blocked_reason=None, advisory=False,
            exit_code=None, log_path=log_path, duration_s=duration, started_at=started,
        )


# =============================================================================
# SmokeRunnerApp — Textual UI
# =============================================================================

# Deferred textual imports: RunnerCore above has zero Textual dependency, so
# any test that only exercises RunnerCore never needs Textual to import
# cleanly. (In practice textual is always installed per this file's own PEP
# 723 header, but keeping the import boundary honest documents the layering.)
from textual.app import App, ComposeResult  # noqa: E402
from textual.binding import Binding  # noqa: E402
from textual.containers import Horizontal, Vertical, VerticalScroll  # noqa: E402
from textual.message import Message  # noqa: E402
from textual.screen import ModalScreen, Screen  # noqa: E402
from textual.widget import Widget  # noqa: E402
from textual.widgets import (  # noqa: E402
    Checkbox, DataTable, Footer, Input, Label, OptionList, RadioButton, RadioSet, SelectionList, Static,
)
from rich.text import Text  # noqa: E402


_STATUS_SYMBOL = {
    "PASS": "✓",       # ✓
    "FAIL": "✗",       # ✗
    "SUSPECT": "?",
    "ALL_SKIPPED": "ALL-SKIPPED",
    # Exit 0 but not a full pass: engine-smoke --no-tail, a poll run with
    # skipped steps (the SKIP chips say which).
    "PARTIAL": "PARTIAL",
    # reset-smoke-env --dry-run: nothing was changed.
    "DRY_RUN": "DRY-RUN",
}
_STATUS_CLASS = {
    "PASS": "status-pass",
    "FAIL": "status-fail",
    "SUSPECT": "status-suspect",
    "ALL_SKIPPED": "status-all-skipped",
    "PARTIAL": "status-partial",
    "DRY_RUN": "status-dry-run",
}
_LEVEL_SYMBOL = {"PASS": "✓", "FAIL": "✗", "SKIP": "–"}  # ✓ ✗ –


class QueueRow(Static):
    """A single result-pane row. Focusable so the queue-reorder bindings
    ('[' / ']') have something to act on — Tab/Shift+Tab or a click moves
    focus onto one of these; a completed row is harmlessly focusable too
    (only a row still carrying "status-queued" is eligible to move)."""

    can_focus = True


class IdentityRow(Static):
    """One identity-pane row, focusable so `m` (re-mint) has a slot to act
    on (plan D2). Rebuilt on every pane render; _render_identity_pane
    refocuses the new row for the slot that had focus."""

    can_focus = True

    def __init__(self, content: str, *, slot: str, **kwargs) -> None:
        super().__init__(content, **kwargs)
        self.slot = slot


def _slot_can_sign_in(slot: str) -> bool:
    """True when mu-smoke-login.py can mint `slot` (login_argv accepts it):
    a letter slot or the MSA, never microsoft.attendee or a sentinel."""
    try:
        _smoke_identity.slot_env_stem(slot)
    except ValueError:
        return False
    return True


def _resolve_offer(fut: "Future[bool]", value: bool) -> None:
    """Resolve the sign-in offer's Future at most once (the dismiss callback
    and on_unmount may both try; both run on the app thread)."""
    if not fut.done():
        fut.set_result(value)


@dataclass(frozen=True)
class HarnessSelection:
    """The operator's persisted (mode, levels) choice for one harness row —
    set by the mode/level drawer (design doc: "per-harness mode/level
    pickers in a drawer (enter)"), read by action_run_selected. `levels`
    mirrors QueuedRun.levels: None means "the default set" (compose_env
    omits --levels for that case; see the implementation plan's WP1
    section) — a customised-but-equal-to-default selection is deliberately
    collapsed back to None so that behaviour holds."""

    mode: str
    levels: tuple[str, ...] | None = None


@dataclass
class _RowInfo:
    """Mutable per-row bookkeeping the results pane needs beyond what's on
    the widget itself: which QueuedRun this row is, its log file (known
    once the run actually starts — None while queued or if it was Blocked),
    and whether it's the run currently executing (M2: open with
    follow=True) or already finished (open as a static read)."""

    run: QueuedRun
    log_path: Path | None = None
    running: bool = False


def _find_mode(harness: "_smoke_registry.Harness", mode_name: str) -> "_smoke_registry.Mode":
    for m in harness.modes:
        if m.name == mode_name:
            return m
    return harness.modes[0]


def _default_mode_for(harness: "_smoke_registry.Harness", provider: str) -> "_smoke_registry.Mode":
    """The mode a harness row starts on when the operator hasn't picked one
    in the drawer — chosen off the campaign provider (RunnerConfig.provider,
    2026-09-17), not blindly modes[0]. modes[0] is always the Google mode,
    which at the Microsoft target left regression/reset BLOCKED (their
    google modes are dev-only) and multiuser/meeting/poll silently running
    their GOOGLE modes there, so a "Microsoft campaign" looked like
    ms-smoke alone.

    Precedence: the first mode naming `provider` exactly; else the first
    provider-agnostic mode (provider=None — config-smoke/engine-smoke's
    resolve-only modes, which apply to either campaign); else modes[0] (a
    harness with only the OTHER provider's modes, e.g. ms-smoke under a
    google campaign — it then shows as whatever compose_env says, loudly).
    Target validity is deliberately NOT considered here: M3's rule is that
    a target mismatch renders as a BLOCKED row, never as a silent switch to
    whatever mode happens to fit."""
    for m in harness.modes:
        if m.provider == provider:
            return m
    for m in harness.modes:
        if m.provider is None:
            return m
    return harness.modes[0]


def _levels_universe(harness: "_smoke_registry.Harness", mode_obj: "_smoke_registry.Mode") -> tuple[str, ...]:
    """Every selectable label for this harness/mode (harness.levels
    includes e.g. regression's "owned-meetings", which default_levels
    excludes) — the exact contract compose_env's own argv construction relies on."""
    return mode_obj.levels if mode_obj.levels is not None else harness.levels


def _level_widget_id(lvl: str) -> str:
    """Textual widget ids allow only letters/numbers/underscore/hyphen — a
    level label like regression-smoke's "5.1"/"5.2" contains a literal '.'
    and would otherwise raise BadIdentifier at mount time. '.' -> '_' is
    injective over this registry's actual level labels (no label collides
    with another's post-substitution form), so it round-trips safely
    without needing a separate id<->label table."""
    return "drawer-level-" + lvl.replace(".", "_")


def _default_level_set(harness: "_smoke_registry.Harness", mode_obj: "_smoke_registry.Mode") -> tuple[str, ...]:
    """The subset that runs when levels=None/omitted — delegates to the
    registry's own _default_levels rather than re-deriving the mode.levels
    / harness.default_levels / harness.levels fallback chain a second time,
    so WP4 can never drift from the exact algorithm compose_env's
    omit-the-flag-when-default decision (step 8) already uses."""
    return _smoke_registry._default_levels(harness, mode_obj)


def _all_config_slots(cfg: "_smoke_identity.RunnerConfig",
                       partial_slots: "Sequence[str]" = ()) -> list[str]:
    """Every slot the identity pane should show a row for: config-known
    letters on BOTH providers — six letter slots, plus microsoft:msa when
    [microsoft].msa is set — never the collapsed "microsoft:primary"
    sentinel (internal design notes, Decision 2: Microsoft
    gets signed-in letters mirroring Google) — plus
    any slot with a half-exported env attempt (SeedReport.partial) even
    when config doesn't name that letter at all — a typo'd export must
    never be invisible just because the operator never got as far as
    adding its email to config.toml. "microsoft.attendee" (email-only,
    never logs in) is included too, when configured, as a purely
    informational row — see _render_identity_pane's special-case for it."""
    slots = {f"google:{L}" for L in ("a", "b", "c") if cfg.google.get(L)}
    slots |= {f"microsoft:{L}" for L in ("a", "b", "c") if cfg.microsoft.get(L)}
    # Account A's delegation slot (D1) on each provider that names an A.
    slots |= {f"{p}:{_smoke_identity.DLG_LETTER}" for p, cast in (("google", cfg.google),
                                                                  ("microsoft", cfg.microsoft))
              if cast.get("a")}
    if (cfg.microsoft_msa or "").strip():
        slots.add(_smoke_identity.MSA_SLOT)
    if (cfg.microsoft_attendee or "").strip():
        slots.add("microsoft.attendee")
    slots.update(partial_slots)
    return sorted(slots, key=_slot_sort_key)


def _slot_sort_key(slot: str, provider: str = "google") -> tuple[int, int, str]:
    """The campaign `provider`'s slots first (a pane of stale Google rows
    pushed the Microsoft ones off screen in an ms campaign), then the other
    provider's. Within a provider, every real "provider:letter" identity slot
    sorts first, alphabetically; a purely informational dotted slot (today:
    only microsoft.attendee, review round 2: '.' < ':' put it first) sorts
    after them."""
    slot_provider = slot.replace(".", ":").split(":", 1)[0]
    return (0 if slot_provider == provider else 1, 0 if ":" in slot else 1, slot)


def _target_name_for_slot(slot: str, current_target: str) -> str:
    """Which target's host a slot's bearer should be probed/logged in
    against: a google letter follows the app's CURRENT target (meeting/
    poll/multiuser run on several targets, with A/B/C tokens minted against
    whichever host is current); any other provider is pinned to the first
    target that actually hosts it — derived from Target.providers rather
    than a hardcoded literal, so moving a provider between targets needs no
    runner change. Falls back to "dev" when nothing hosts the provider
    (should never happen given the registry, but must never raise from a
    render path)."""
    # NIT (review round 2): a dotted slot ("microsoft.attendee") is not a
    # "provider:letter" identity slot at all — it never logs in and is
    # never probed, so it has no real target. Guard for it EXPLICITLY
    # (rather than letting slot_provider() read the whole dotted string as
    # a bogus "provider" that then accidentally falls through to the "dev"
    # fallback below) — "dev" here is a documented placeholder no caller
    # may actually dereference for this slot, not an inferred answer.
    if ":" not in slot:
        return "dev"
    provider = _smoke_identity.slot_provider(slot)
    # Never the local target: its identities are the fake cast that
    # local-smoke mints per run, so a shell token is never probed or
    # re-minted there.
    if provider == "google":
        if current_target in _smoke_registry.TARGETS and not _smoke_registry.is_local(current_target):
            return current_target
        return "dev"
    for name, tgt in _smoke_registry.TARGETS.items():
        if provider in tgt.providers and not _smoke_registry.is_local(name):
            return name
    return "dev"


def _target_url_for_slot(cfg: "_smoke_identity.RunnerConfig", slot: str) -> str:
    return _smoke_registry.TARGETS[_target_name_for_slot(slot, cfg.target)].scheduler_url


# Flags under which no harness that has them revokes a token: --self-test is
# pure, and --dry-run never mutates (it prints the plan; some harnesses run a
# read-only preflight first: meeting-smoke's whoami, identity-smoke's I1),
# never a rebind or offboard. Matched exactly, so an abbreviation (--dry)
# errs safe and still marks slots dead.
_NO_NETWORK_FLAGS = frozenset({"--dry-run", "--self-test"})


def _custom_dry_run_outcome(run: QueuedRun, exit_code: int | None,
                            outcome: "_smoke_registry.RunOutcome") -> "_smoke_registry.RunOutcome":
    """A custom run whose args carry --dry-run/--self-test prints a plan (or
    runs pure checks) and exits without the harness's terminal line, which
    classify_run reads as SUSPECT. Exit 0 with no FAIL level is DRY_RUN
    instead (nothing exercised, never a pass); any other outcome stands."""
    if (run.custom_args is None or exit_code != 0 or not (_NO_NETWORK_FLAGS & set(run.custom_args))
            or any(lv.status == "FAIL" for lv in outcome.levels)):
        return outcome
    return _smoke_registry.RunOutcome("DRY_RUN", outcome.levels,
                                      "custom dry run / self-test — nothing was exercised")


def _token_destructive_slots_for(run: QueuedRun, cfg: "_smoke_identity.RunnerConfig") -> tuple[str, ...]:
    """The concrete slot(s) `run`'s effective levels will revoke the tokens
    of — () when the run carries no token-destructive level at all
    (split_token_destructive resolves run.levels=None against the
    harness/mode default the same way compose_env does). Backs both the
    row note (_token_destructive_note) and the dead-slot marking a finished
    run applies (RunnerCore._mark_dead), which the end-of-drain sign-in
    offer reads."""
    harness = _smoke_registry.HARNESSES.get(run.harness)
    if harness is None or not harness.token_destructive_prefixes:
        return ()
    if _smoke_registry.is_local(run.target):
        return ()  # a fresh stack per run: no shell token is touched
    if run.custom_args is not None and _NO_NETWORK_FLAGS & set(run.custom_args):
        return ()  # a custom --dry-run/--self-test prints and exits
    if (run.custom_args is not None and run.harness == "meeting-find-smoke"
            and _smoke_registry.flag_present(run.custom_args, "--skip-to")):
        return ()  # --skip-to resumes after S1, the only step that offboards C
    _safe, destructive = _smoke_registry.split_token_destructive(harness, run.mode, run.levels)
    if not destructive:
        return ()
    return _smoke_registry.token_destructive_slots(harness, run.mode, cfg)


def _killed_outcome(outcome: "_smoke_registry.RunOutcome", kill_stage: int,
                    exit_code: int | None) -> "_smoke_registry.RunOutcome":
    """The verdict of a run the kill switch stopped (stage 1 SIGINT, 2
    SIGKILL)."""
    how = ("SIGINT; its own cleanup ran" if kill_stage == 1
           else "SIGKILL; no cleanup ran, consider reset-env")
    return _smoke_registry.RunOutcome("FAIL", outcome.levels, f"killed by operator ({how}), exit code {exit_code}")


def signin_offer_plan(blocked: Sequence[CompletedRun], *, dead: Sequence[str],
                      live: "frozenset[str] | set[str]") -> tuple[tuple[str, ...], tuple[QueuedRun, ...]]:
    """What the end-of-drain offer (D4) proposes: (slots to sign in, runs to
    re-queue once they are). Slots: every blocked run's missing slots, then
    every dead slot, minus slots already live again and slots no sign-in
    produces (microsoft.attendee), in identity-pane order. Runs: the blocked
    runs whose missing slots can all be signed in."""
    slots: list[str] = []
    for s in [s for c in blocked for s in c.missing_slots] + list(dead):
        if s not in slots and s not in live and _slot_can_sign_in(s):
            slots.append(s)
    slots.sort(key=_slot_sort_key)
    runs = tuple(c.queued for c in blocked
                 if c.missing_slots and all(_slot_can_sign_in(s) for s in c.missing_slots))
    return tuple(slots), runs


def _run_label(run: QueuedRun) -> str:
    label = f"{run.harness} ({run.mode})"
    if run.levels is not None:
        label += f" levels:{','.join(run.levels)}"
    return label


def _row_label(run: QueuedRun) -> str:
    """Every results-pane row's identity, in every state (queued, running,
    completed, blocked, cancelled): the run's target first, then the harness,
    mode, levels, the reset modal's flags and the custom tag. After "run the
    local twins first" a local twin and its live run are otherwise
    identical, so the leading "local · " / "ms · " is what tells them apart.
    Plain text: rows are rich Text, never markup."""
    label = f"{run.target} · {_run_label(run)}"
    # The reset modal's flags (--dry-run above all) must be visible: a
    # dry run is not a reset.
    if run.extra_args:
        label += f" {' '.join(run.extra_args)}"
    return label + _custom_tag(run)


def _slot_widget_id(slot: str) -> str:
    """":' and '.' aren't valid Textual widget-id characters (same class of
    issue as _level_widget_id's '.') — "google:a" -> "google-a",
    "microsoft.attendee" -> "microsoft_attendee". NIT (review round 2):
    ':' and '.' must map to DISTINCT replacement characters — mapping both
    to '-' made "microsoft.attendee" and a hypothetical "microsoft:attendee"
    collide on the same widget id."""
    return "identity-" + slot.replace(":", "-").replace(".", "_")


_BEARER_MINUTES_RE = re.compile(r"bearer (\d+)m")


def _identity_row_class(state_label: str, detail: str) -> str:
    """Design doc colour table: FRESH green, VALID cyan, BEARER_EXPIRED
    yellow, STALE/WRONG_ACCOUNT red, ABSENT dim — plus "countdown dims to
    yellow when bearer <10 min" for an otherwise-green FRESH row. PROBE_ERROR
    and the pane's own UNPROBED (not an _smoke_identity.IdentityState —
    "seeded but no probe result yet") aren't in the design's table; both get
    the same dim treatment as ABSENT (neither is a "you must act" state)."""
    if state_label == "FRESH":
        m = _BEARER_MINUTES_RE.search(detail)
        if m and int(m.group(1)) < 10:
            return "identity-fresh-dimming"
        return "identity-fresh"
    if state_label == "VALID":
        return "identity-valid"
    if state_label == "BEARER_EXPIRED":
        return "identity-bearer-expired"
    if state_label == "STALE":
        return "identity-stale"
    if state_label == "WRONG_ACCOUNT":
        return "identity-wrong-account"
    if state_label == "ABSENT":
        return "identity-absent"
    return "identity-unprobed"  # PROBE_ERROR, and the pane's own "UNPROBED"


class LogViewerScreen(Screen):
    """Full-screen overlay reading a run's log file: search (/, submit to
    jump to the first match, n/N to step through the rest), follow-tail
    while the log's run is still executing (poll_for_new_lines — wired to a
    timer here, called directly by tests), and jump-to-first-FAIL (f)."""

    BINDINGS = [
        Binding("escape", "dismiss_viewer", "close"),
        Binding("slash", "start_search", "search", show=False),
        Binding("n", "next_match", "next match", show=False),
        Binding("N", "prev_match", "prev match", show=False),
        Binding("f", "jump_first_fail", "first FAIL", show=False),
        # Textual owns the mouse, so native drag-select needs the terminal's
        # bypass modifier (Shift in WezTerm/kitty/Ghostty, Option in iTerm2)
        # or Textual's own click-drag + ctrl+c (OSC 52). 'o' sidesteps both:
        # the log opens in $PAGER on the real terminal.
        Binding("o", "open_in_pager", "open in $PAGER"),
    ]

    def __init__(self, log_path: Path, title: str, *, follow: bool = False,
                 poll_interval: float = 0.5) -> None:
        super().__init__()
        self.log_path = log_path
        self._title = title
        self._follow = follow
        self._poll_interval = poll_interval
        self._lines: list[str] = []
        self._read_pos = 0  # byte offset already consumed from log_path — follow-tail resumes from here
        self._matches: list[int] = []
        self._match_idx = -1

    def compose(self) -> ComposeResult:
        yield Static(self._title, id="log-title")
        # disabled=True (not just the "hidden" CSS class) so it's excluded
        # from the initial focus chain — otherwise Textual auto-focuses the
        # first focusable widget on mount and this Input (invisible but
        # still focused) would silently swallow every subsequent keypress
        # ('/', 'f', 'n'...) as literal text instead of letting the
        # screen-level bindings fire.
        yield Input(placeholder="search log…", id="log-search", classes="hidden", disabled=True)
        yield VerticalScroll(Static(id="log-body"), id="log-scroll")
        yield Footer()

    def on_mount(self) -> None:
        self._load_full()
        if self._follow:
            self.set_interval(self._poll_interval, self.poll_for_new_lines)

    def _render_body(self) -> None:
        """N3: build a rich.text.Text with style SPANS applied only to the
        FAIL/ERROR/current-match lines, rather than converting every line to
        a markup string. A per-line [red]...[/red]/escape pass used to cost
        something on every single line regardless of whether it needed
        styling — exactly the "no per-line markup cost" a huge unsat-core
        dump must avoid (design doc). Text.append with no `style` never
        parses its argument as markup, so a literal '[' in raw harness
        output (JSON, an "[INFO]" prefix) needs no escaping at all here."""
        body = self.query_one("#log-body", Static)
        current = self._matches[self._match_idx] if 0 <= self._match_idx < len(self._matches) else None
        text = Text()
        for i, line in enumerate(self._lines):
            if i:
                text.append("\n")
            if i == current:
                text.append(line, style="reverse")
            elif "FAIL" in line or "ERROR" in line:
                text.append(line, style="red")
            else:
                text.append(line)
        body.update(text)

    def _load_full(self) -> None:
        try:
            data = self.log_path.read_bytes()
        except OSError as e:
            self._lines = [f"(could not read log: {e})"]
            self._read_pos = 0
            self._render_body()
            return
        self._read_pos = len(data)
        self._lines = data.decode("utf-8", errors="replace").splitlines()
        self._render_body()

    def poll_for_new_lines(self) -> int:
        """Re-read the log file from where the last read left off and append
        any newly-written lines (the follow-tail mechanism for a run that's
        still executing). Returns the count of new lines appended — a plain
        synchronous value, deliberately not gated on `self._follow`, so a
        test can call this directly instead of waiting on the timer that
        wires it in production (on_mount, when follow=True)."""
        try:
            data = self.log_path.read_bytes()
        except OSError:
            return 0
        if len(data) <= self._read_pos:
            return 0
        new_text = data[self._read_pos:].decode("utf-8", errors="replace")
        self._read_pos = len(data)
        new_lines = new_text.splitlines()
        if not new_lines:
            return 0
        scroll = self.query_one("#log-scroll", VerticalScroll)
        # N4: only follow the tail if the viewer was already at the bottom —
        # a viewer who scrolled up to inspect earlier output must not get
        # yanked back down every time the still-running child writes another
        # line.
        was_at_bottom = scroll.scroll_y >= scroll.max_scroll_y
        self._lines.extend(new_lines)
        self._render_body()
        if was_at_bottom:
            scroll.scroll_end(animate=False)
        return len(new_lines)

    def _scroll_to_line(self, i: int) -> None:
        self.query_one("#log-scroll", VerticalScroll).scroll_to(y=i, animate=False)

    def action_dismiss_viewer(self) -> None:
        self.dismiss()

    def action_open_in_pager(self) -> None:
        self.app.open_log_in_pager(self.log_path)

    def action_jump_first_fail(self) -> None:
        for i, line in enumerate(self._lines):
            if "FAIL" in line:
                self._scroll_to_line(i)
                return

    def action_start_search(self) -> None:
        search = self.query_one("#log-search", Input)
        search.disabled = False
        search.remove_class("hidden")
        search.value = ""
        search.focus()

    def on_input_submitted(self, event: Input.Submitted) -> None:
        if event.input.id != "log-search":
            return
        query = event.value
        event.input.add_class("hidden")
        event.input.disabled = True
        self.set_focus(None)
        if not query:
            self._matches = []
            self._match_idx = -1
            return
        self._matches = [i for i, line in enumerate(self._lines) if query in line]
        self._match_idx = 0 if self._matches else -1
        self._render_body()
        if self._matches:
            self._scroll_to_line(self._matches[0])

    def action_next_match(self) -> None:
        if not self._matches:
            return
        self._match_idx = (self._match_idx + 1) % len(self._matches)
        self._render_body()
        self._scroll_to_line(self._matches[self._match_idx])

    def action_prev_match(self) -> None:
        if not self._matches:
            return
        self._match_idx = (self._match_idx - 1) % len(self._matches)
        self._render_body()
        self._scroll_to_line(self._matches[self._match_idx])


class HistoryScreen(Screen):
    """Lists runs.jsonl entries (newest first) and opens their logs."""

    BINDINGS = [Binding("escape", "dismiss_history", "close")]

    def __init__(self, state_dir: Path) -> None:
        super().__init__()
        self.state_dir = state_dir
        self._records: list[dict] = []

    def compose(self) -> ComposeResult:
        yield Static("HISTORY", id="history-title")
        # cursor_type="row": the default is "cell", which fires CellSelected
        # on Enter, not the RowSelected on_data_table_row_selected listens
        # for — selecting anywhere in a row must open that run's log.
        yield DataTable(id="history-table", cursor_type="row")
        yield Footer()

    def on_mount(self) -> None:
        table = self.query_one("#history-table", DataTable)
        table.add_columns("ts", "harness", "mode", "target", "status", "custom", "log")
        runs_path = self.state_dir / "runs.jsonl"
        records: list[dict] = []
        if runs_path.exists():
            for line in runs_path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    records.append(json.loads(line))
                except ValueError:
                    continue
        records.reverse()
        self._records = records
        for rec in records:
            custom = (f"custom: {shlex.join(rec.get('custom_args') or [])}".rstrip()
                      if rec.get("custom") else "")
            # Text, not str: a DataTable parses a str cell as markup, and the
            # args runs.jsonl keeps may hold some ("[/]").
            table.add_row(rec.get("ts", ""), rec.get("harness", ""), rec.get("mode", ""),
                          rec.get("target", ""), rec.get("status", ""), Text(custom),
                          rec.get("log_path") or "-")

    def action_dismiss_history(self) -> None:
        self.dismiss()

    def on_data_table_row_selected(self, event: DataTable.RowSelected) -> None:
        idx = event.cursor_row
        if 0 <= idx < len(self._records):
            log_path = self._records[idx].get("log_path")
            if log_path:
                self.app.push_screen(LogViewerScreen(Path(log_path), f"log: {self._records[idx]['harness']}"))


class ResetEnvModal(ModalScreen[QueuedRun | None]):
    """The flag-picker for `reset-smoke-env` (design doc: "bound to the R
    action with a flag-picker modal, not a harness checkbox")."""

    # priority=True: RadioSet/RadioButton/Checkbox each bind bare Enter
    # themselves (toggle) — a plain `key_enter` handler here would never see
    # the keypress while any of those has focus, since the focused widget's
    # own binding wins first. A Screen-level *priority* binding is checked
    # before the focus chain, so Enter reliably submits regardless of which
    # control currently has focus (verified empirically against Textual's
    # binding resolution order).
    BINDINGS = [
        Binding("escape", "cancel", "cancel", priority=True),
        Binding("enter", "apply", "run", priority=True),
    ]

    def __init__(self, cfg: "_smoke_identity.RunnerConfig") -> None:
        super().__init__()
        self.cfg = cfg

    def compose(self) -> ComposeResult:
        with Vertical(id="reset-modal"):
            yield Label("reset-smoke-env")
            with RadioSet(id="reset-provider"):
                yield RadioButton("google", value=True, id="reset-google")
                yield RadioButton("microsoft", id="reset-microsoft")
            yield Checkbox("--clear-all", id="reset-clear-all")
            yield Checkbox("--l6-current-week", id="reset-l6")
            yield Checkbox("--dry-run", id="reset-dry-run")
            yield Label("[enter] run   [escape] cancel")

    def action_cancel(self) -> None:
        self.dismiss(None)

    def action_apply(self) -> None:
        provider_set = self.query_one("#reset-provider", RadioSet)
        pressed = provider_set.pressed_button
        mode = "microsoft" if pressed is not None and pressed.id == "reset-microsoft" else "google"
        # NIT (review round 2): derive the target from the resolved mode's
        # own Mode.targets (its first entry) rather than a hardcoded
        # per-provider literal, so this modal can never drift from the
        # registry's own target list for reset-smoke-env.
        reset_harness = _smoke_registry.HARNESSES["reset-smoke-env"]
        reset_mode_obj = _find_mode(reset_harness, mode)
        target = reset_mode_obj.targets[0] if reset_mode_obj.targets else "dev"
        extra_args: list[str] = []
        if self.query_one("#reset-clear-all", Checkbox).value:
            extra_args.append("--clear-all")
        if self.query_one("#reset-l6", Checkbox).value:
            extra_args.append("--l6-current-week")
        if self.query_one("#reset-dry-run", Checkbox).value:
            extra_args.append("--dry-run")
        self.dismiss(QueuedRun(harness="reset-smoke-env", mode=mode, target=target,
                                extra_args=tuple(extra_args)))


class CustomRunModal(ModalScreen[QueuedRun | None]):
    """"Run with args…" (key c on a harness row): one text field prefilled
    with the exact args a normal run of the row would pass (prefill_args),
    the harness's debug presets under it (enter on one applies it to the
    field, _smoke_registry.apply_preset), enter in the field queues the
    custom run, escape cancels. The executable is fixed by the row; the
    text is split with shlex into argv, never run through a shell. Args
    that retarget another env or provider are refused here, in
    #custom-error, and nothing is queued (custom_run)."""

    # Escape only: enter is left to the focused widget, so the field's own
    # Input.Submitted runs and the preset list's OptionSelected applies.
    BINDINGS = [Binding("escape", "cancel", "cancel", priority=True)]

    def __init__(self, base: QueuedRun) -> None:
        super().__init__()
        self.base = base
        self.harness = _smoke_registry.HARNESSES[base.harness]

    def compose(self) -> ComposeResult:
        with Vertical(id="custom-run-modal"):
            yield Label(f"Run {self.base.harness} ({self.base.mode}) on {self.base.target} with args:")
            yield Label(f"uv run {self.harness.script}", id="custom-executable")
            yield Input(value=prefill_args(self.base), id="custom-args")
            yield Static("", id="custom-error")
            if self.harness.presets:
                yield Label("presets (enter applies to the field):")
                yield OptionList(*[
                    f"{p.flag}{' ' + p.value if p.value is not None else ''}  {p.help}".rstrip()
                    for p in self.harness.presets
                ], id="custom-presets")
            yield Label("[enter] run   [escape] cancel")

    def on_mount(self) -> None:
        self.query_one("#custom-args", Input).focus()

    def _error(self, text: str) -> None:
        # Text, never markup: the message echoes the operator's args ("[/]").
        self.query_one("#custom-error", Static).update(Text(text))

    def on_input_submitted(self, event: Input.Submitted) -> None:
        event.stop()
        try:
            run = custom_run(self.base, event.value)
        except CustomArgsRefused as e:
            self._error(f"refused: {e}")
            return
        self.dismiss(run)

    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        event.stop()
        field = self.query_one("#custom-args", Input)
        try:
            args = shlex.split(field.value)
        except ValueError as e:
            self._error(f"fix the args before applying a preset: {e}")
            return
        preset = self.harness.presets[event.option_index]
        field.value = shlex.join(_smoke_registry.apply_preset(args, preset))
        self._error("")

    def action_cancel(self) -> None:
        self.dismiss(None)


async def _mount_if_attached(container: Widget, widget: Widget) -> bool:
    """Mount one widget; False (nothing mounted) once the container is gone.
    The identity-pane render and a multi-run batch mount in a loop with
    awaits between, and quitting mid-loop detaches every widget (Textual's
    is_attached is False from app.exit() on), so the next mount would raise
    MountError and the worker would crash the app on its way out. Checked
    right before the mount call, with no await between: mount() raises on
    exactly this condition, synchronously."""
    if not container.is_attached:
        return False
    await container.mount(widget)
    return True


class SignInOfferModal(ModalScreen[bool]):
    """The end-of-drain sign-in offer (D4): once the queue drains, the
    slots to sign in (dead after a destructive run, or missing for a run
    that completed BLOCKED) and the runs that re-run once they are. y/enter
    signs them all in, one terminal hand-off; n/escape leaves those runs
    BLOCKED. Priority bindings, like ResetEnvModal, so no focused widget can
    swallow the answer."""

    BINDINGS = [
        Binding("y", "accept", "sign in", priority=True),
        Binding("enter", "accept", "sign in", priority=True),
        Binding("n", "decline", "skip", priority=True),
        Binding("escape", "decline", "skip", priority=True),
    ]

    def __init__(self, slots: Sequence[str], runs: Sequence[str] = ()) -> None:
        super().__init__()
        self.slots = tuple(slots)
        self.runs = tuple(runs)

    def compose(self) -> ComposeResult:
        # markup=False: "[y/enter]" would otherwise be eaten as a style tag.
        with Vertical(id="remint-offer"):
            yield Label(f"Queue finished. Sign in: {', '.join(self.slots)}.", markup=False)
            if self.runs:
                yield Label(f"Then re-run (BLOCKED on those): {'; '.join(self.runs)}.", markup=False)
            yield Label("One browser sign-in per slot, in one terminal hand-off.", markup=False)
            yield Label("[y/enter] sign in   [n/escape] skip"
                        + (" (those runs stay BLOCKED)" if self.runs else ""), markup=False)

    def action_accept(self) -> None:
        self.dismiss(True)

    def action_decline(self) -> None:
        self.dismiss(False)


class LocalFirstModal(ModalScreen["str | None"]):
    """The local-first prompt (plan "Harness changes" 10, decision Q6: warn,
    don't refuse): the queued live runs whose local twin failed, never ran
    or ran on another tree, once per batch. l runs live anyway, t queues the
    local twins first, n/escape cancels. Dismisses "live" | "twins" | None."""

    BINDINGS = [
        Binding("l", "live", "run live anyway", priority=True),
        Binding("t", "twins", "local twins first", priority=True),
        Binding("n", "cancel", "cancel", priority=True),
        Binding("escape", "cancel", "cancel", priority=True),
    ]

    def __init__(self, stale: Sequence[StaleTwin]) -> None:
        super().__init__()
        self.stale = tuple(stale)

    def compose(self) -> ComposeResult:
        with Vertical(id="remint-offer"):
            yield Label("These live runs have no fresh local pass on this tree:", markup=False)
            for s in self.stale:
                yield Label(f"  {_run_label(s.run)}: {s.reason}", markup=False)
            yield Label("[l] run live anyway   [t] run the local twins first   [n/escape] cancel",
                        markup=False)

    def action_live(self) -> None:
        self.dismiss("live")

    def action_twins(self) -> None:
        self.dismiss("twins")

    def action_cancel(self) -> None:
        self.dismiss(None)


class SignInAllModal(ModalScreen["str | None"]):
    """`M`'s confirm (D2): exactly the slots that will be signed in, and the
    FRESH ones skipped. y/enter signs in the listed slots, a includes the
    fresh ones too, n/escape cancels. Dismisses "todo" | "all" | None."""

    BINDINGS = [
        Binding("y", "todo", "sign in", priority=True),
        Binding("enter", "todo", "sign in", priority=True),
        Binding("a", "all", "all, including fresh", priority=True),
        Binding("n", "cancel", "cancel", priority=True),
        Binding("escape", "cancel", "cancel", priority=True),
    ]

    def __init__(self, provider: str, todo: Sequence[str], fresh: Sequence[str]) -> None:
        super().__init__()
        self.provider = provider
        self.todo = tuple(todo)
        self.fresh = tuple(fresh)

    def compose(self) -> ComposeResult:
        with Vertical(id="remint-offer"):
            yield Label(f"Sign in every {self.provider} slot the harnesses use, one after another "
                        "in one terminal hand-off.", markup=False)
            if self.todo:
                yield Label(f"Will sign in: {', '.join(self.todo)}", markup=False)
            else:
                yield Label("Nothing to sign in: every slot is FRESH.", markup=False)
            if self.fresh:
                yield Label(f"Skipped: {', '.join(f'{s} (FRESH)' for s in self.fresh)}", markup=False)
            yield Label("[y/enter] sign in the listed slots   [a] all, including fresh   "
                        "[n/escape] cancel", markup=False)

    def action_todo(self) -> None:
        self.dismiss("todo")

    def action_all(self) -> None:
        self.dismiss("all")

    def action_cancel(self) -> None:
        self.dismiss(None)


class SettingsModal(ModalScreen["_smoke_identity.RunnerConfig | None"]):
    """Pragmatic v1 of the design's settings screen: the account cast
    (design doc "TUI has a settings screen that edits this file") — target
    plus every RunnerConfig field save_config/load_config round-trip.
    Input fields only, apply/cancel — no live validation beyond what
    RunnerConfig's own constructor accepts. Applying writes through
    _smoke_identity.save_config (already covered by WP2's own test suite)
    and the caller re-seeds via RunnerCore.rescan()."""

    BINDINGS = [
        Binding("escape", "cancel", "cancel", priority=True),
        Binding("enter", "apply", "save", priority=True),
    ]

    _FIELDS: "tuple[tuple[str, str], ...]" = (
        ("settings-target", f"target ({'/'.join(_smoke_registry.TARGETS)})"),
        ("settings-provider", "provider (google/microsoft)"),
        ("settings-google-a", "google a"),
        ("settings-google-b", "google b"),
        ("settings-google-c", "google c"),
        ("settings-google-primary", "google primary (a/b/c)"),
        ("settings-ms-a", "microsoft a"),
        ("settings-ms-b", "microsoft b"),
        ("settings-ms-c", "microsoft c"),
        ("settings-ms-primary", "microsoft primary (a/b/c)"),
        ("settings-ms-attendee", "microsoft attendee"),
        ("settings-ms-msa", "microsoft msa (personal account, delegation-smoke M.MSA)"),
        ("settings-ms-b-upn", "microsoft b upn (delegation-smoke M.UPN; blank = skip it)"),
        ("settings-google-dlg-client", "google delegation client (the a-dlg slot; blank = smoke-cli-delegation)"),
        ("settings-ms-dlg-client", "microsoft delegation client (the a-dlg slot; blank = smoke-cli-delegation)"),
        ("settings-poll-a", "poll invitee a (blank = derive from google.b)"),
        ("settings-poll-b", "poll invitee b (blank = derive from google.c)"),
    )

    def __init__(self, cfg: "_smoke_identity.RunnerConfig") -> None:
        super().__init__()
        self.cfg = cfg

    def _initial_value(self, field_id: str) -> str:
        cfg = self.cfg
        return {
            "settings-target": cfg.target,
            "settings-provider": cfg.provider,
            "settings-google-a": cfg.google.get("a", ""),
            "settings-google-b": cfg.google.get("b", ""),
            "settings-google-c": cfg.google.get("c", ""),
            "settings-google-primary": cfg.google_primary,
            "settings-ms-a": cfg.microsoft.get("a", ""),
            "settings-ms-b": cfg.microsoft.get("b", ""),
            "settings-ms-c": cfg.microsoft.get("c", ""),
            "settings-ms-primary": cfg.microsoft_primary or "a",
            "settings-ms-attendee": cfg.microsoft_attendee,
            "settings-ms-msa": cfg.microsoft_msa,
            "settings-ms-b-upn": cfg.microsoft_b_upn,
            "settings-google-dlg-client": cfg.google_delegation_client,
            "settings-ms-dlg-client": cfg.microsoft_delegation_client,
            "settings-poll-a": cfg.poll_invitee_a_set,
            "settings-poll-b": cfg.poll_invitee_b_set,
        }[field_id]

    def compose(self) -> ComposeResult:
        with Vertical(id="settings-modal"):
            yield Label("settings — config.toml")
            for field_id, caption in self._FIELDS:
                yield Label(caption)
                yield Input(value=self._initial_value(field_id), id=field_id)
            yield Label("[enter] save   [escape] cancel")

    def action_cancel(self) -> None:
        self.dismiss(None)

    def _val(self, field_id: str) -> str:
        return self.query_one(f"#{field_id}", Input).value.strip()

    def action_apply(self) -> None:
        target = self._val("settings-target") or "dev"
        provider = self._val("settings-provider") or "google"
        google_primary = self._val("settings-google-primary") or "a"
        ms_primary = self._val("settings-ms-primary") or "a"

        # BLOCKING (review round 2): a junk value here ("d", "1", "prod")
        # used to reach RunnerConfig fine (they're plain str fields) and
        # only blow up as a ValueError inside save_config — raised from
        # push_screen's dismiss callback, which took the whole TUI down
        # with a traceback and orphaned any running harness child. Validate
        # BEFORE dismissing and keep the modal open (never dismiss) on
        # invalid input, notifying exactly why.
        errors: list[str] = []
        if target not in _smoke_registry.TARGETS:
            errors.append(f"target must be one of {', '.join(sorted(_smoke_registry.TARGETS))}, got {target!r}")
        if provider not in _smoke_identity.PROVIDERS:
            errors.append(f"provider must be one of {', '.join(_smoke_identity.PROVIDERS)}, got {provider!r}")
        if google_primary.lower() not in ("a", "b", "c"):
            errors.append(f"google primary must be a/b/c, got {google_primary!r}")
        if ms_primary.lower() not in ("a", "b", "c"):
            errors.append(f"microsoft primary must be a/b/c, got {ms_primary!r}")
        if errors:
            self.notify("; ".join(errors), severity="error")
            return

        google = {}
        for L in ("a", "b", "c"):
            v = self._val(f"settings-google-{L}")
            if v:
                google[L] = v
        # BLOCKING (identity review): this used to build RunnerConfig(...)
        # WITHOUT microsoft=, so applying — even unchanged — silently wiped
        # the [microsoft] letter cast from config.toml. Build it the same
        # way as google, above.
        microsoft = {}
        for L in ("a", "b", "c"):
            v = self._val(f"settings-ms-{L}")
            if v:
                microsoft[L] = v
        new_cfg = _smoke_identity.RunnerConfig(
            target=target,
            provider=provider,
            google=google,
            google_primary=google_primary,
            microsoft=microsoft,
            microsoft_primary=ms_primary,
            microsoft_attendee=self._val("settings-ms-attendee"),
            microsoft_msa=self._val("settings-ms-msa"),
            microsoft_b_upn=self._val("settings-ms-b-upn"),
            google_delegation_client=(self._val("settings-google-dlg-client")
                                      or _smoke_identity.DEFAULT_DELEGATION_CLIENT),
            microsoft_delegation_client=(self._val("settings-ms-dlg-client")
                                         or _smoke_identity.DEFAULT_DELEGATION_CLIENT),
            poll_invitee_a_set=self._val("settings-poll-a"),
            poll_invitee_b_set=self._val("settings-poll-b"),
            # No form field: kept as configured (config.toml only).
            local_parallel=self.cfg.local_parallel,
        )
        self.dismiss(new_cfg)


class HarnessList(SelectionList):
    """The harness pane's SelectionList with 'enter' repurposed to open the
    mode/level drawer (design doc: "per-harness mode/level pickers in a
    drawer (enter)") instead of OptionList's inherited toggle-on-enter
    behaviour. 'space' is untouched (still toggles the run selection) — only
    the 'enter' binding is overridden, by redeclaring that one key in this
    subclass's own BINDINGS (verified empirically: a subclass BINDINGS entry
    for a key ancestor classes also bind wins outright, not additively)."""

    BINDINGS = [Binding("enter", "open_drawer", "mode/levels", show=False)]

    class OpenDrawer(Message):
        def __init__(self, index: int) -> None:
            self.index = index
            super().__init__()

    def action_open_drawer(self) -> None:
        if self.highlighted is not None:
            self.post_message(self.OpenDrawer(self.highlighted))


class HarnessDrawerScreen(ModalScreen[HarnessSelection | None]):
    """Per-harness mode + level picker (design doc: "Harness pane: checkbox
    selection; per-harness mode/level pickers in a drawer (enter)").

    Mode selection is a RadioSet when the harness has more than one mode
    (single-mode harnesses show a plain info line instead — nothing to
    pick); a mode whose `targets` doesn't include the app's current target,
    OR whose `provider` the current target doesn't host (Target.providers —
    internal design notes WP1.5 task 6; meeting-smoke's
    microsoft-* modes are the first case of this), renders disabled, with
    the reason in its own label (never silently unselectable). Level
    selection is a Checkbox per label in _levels_universe(harness, mode),
    pre-checked to `current.levels` if the mode matches what was already
    selected, else that mode's own _default_level_set — switching modes
    live-resets the level checkboxes to the newly-selected mode's defaults
    (meeting-smoke's 2-account vs 3-account levels are entirely different
    sets). Harness.advisories and the currently-selected Mode.advisories
    both render as info lines (#drawer-advisories), live-updating with the
    mode switch — see _populate_advisories."""

    # priority=True for the same reason as ResetEnvModal's BINDINGS: every
    # RadioSet/RadioButton/Checkbox in this drawer binds bare Enter itself
    # (toggle) — only a priority Screen-level binding is checked before that
    # focus-chain interception (see ResetEnvModal's comment).
    BINDINGS = [
        Binding("escape", "cancel", "cancel", priority=True),
        Binding("enter", "apply", "apply", priority=True),
    ]

    def __init__(self, harness: "_smoke_registry.Harness", current: HarnessSelection, target: str) -> None:
        super().__init__()
        self.harness = harness
        self.current = current
        self.target = target
        self._mode = current.mode

    def _disabled_reasons(self, m: "_smoke_registry.Mode") -> list[str]:
        """Every reason `m` can't be selected against self.target — a
        target-mismatch (Mode.targets) and/or a provider-hosting mismatch
        (Mode.provider not in Target.providers), checked independently
        since compose_env itself raises Blocked for either one on its own
        (steps 3 and 3b) — a mode can fail one, the other, or both."""
        reasons = []
        if m.targets and not _smoke_registry.mode_runs_on(m, self.target):
            reasons.append(f"not valid for target {self.target!r}")
        tgt = _smoke_registry.TARGETS.get(self.target)
        if m.provider is not None and tgt is not None and m.provider not in tgt.providers:
            reasons.append(f"target {self.target!r} does not host provider {m.provider!r}")
        return reasons

    def compose(self) -> ComposeResult:
        with Vertical(id="drawer"):
            yield Label(f"{self.harness.name} — mode / levels")
            if len(self.harness.modes) > 1:
                with RadioSet(id="drawer-mode"):
                    for m in self.harness.modes:
                        reasons = self._disabled_reasons(m)
                        label = f"{m.name}  (targets: {', '.join(m.targets) or 'any'})"
                        if reasons:
                            label += "  — disabled: " + "; ".join(reasons)
                        yield RadioButton(label, id=f"drawer-mode-{m.name}",
                                           value=(m.name == self.current.mode), disabled=bool(reasons))
            else:
                only_mode = self.harness.modes[0]
                reasons = self._disabled_reasons(only_mode)
                text = f"mode: {only_mode.name}  (targets: {', '.join(only_mode.targets) or 'any'})"
                if reasons:
                    text += "  — BLOCKED: " + "; ".join(reasons)
                yield Label(text, id="drawer-mode-info")
            yield Vertical(id="drawer-advisories")
            yield Vertical(id="drawer-levels")
            yield Label("[enter] apply   [escape] cancel")

    async def on_mount(self) -> None:
        await self._populate_advisories()
        await self._populate_levels()

    async def _populate_advisories(self) -> None:
        """Harness.advisories (rendered nowhere before this — WP1.5 task 5)
        plus the currently-selected Mode.advisories (task 6) as plain info
        lines — purely informational, never a Blocked, so shown regardless
        of whether the mode is itself disabled."""
        container = self.query_one("#drawer-advisories", Vertical)
        await container.remove_children()
        mode_obj = _find_mode(self.harness, self._mode)
        for line in (*self.harness.advisories, *mode_obj.advisories):
            await container.mount(Label(f"· {line}", classes="drawer-advisory"))

    async def _populate_levels(self) -> None:
        container = self.query_one("#drawer-levels", Vertical)
        await container.remove_children()
        mode_obj = _find_mode(self.harness, self._mode)
        universe = _levels_universe(self.harness, mode_obj)
        default_set = _default_level_set(self.harness, mode_obj)
        checked = self.current.levels if (self.current.levels is not None and self._mode == self.current.mode) else default_set
        for lvl in universe:
            await container.mount(Checkbox(lvl, id=_level_widget_id(lvl), value=(lvl in checked)))

    async def on_radio_set_changed(self, event: RadioSet.Changed) -> None:
        if event.radio_set.id != "drawer-mode":
            return
        pressed = event.pressed
        if pressed is None or pressed.id is None:
            return
        self._mode = pressed.id[len("drawer-mode-"):]
        await self._populate_advisories()
        await self._populate_levels()

    def action_cancel(self) -> None:
        self.dismiss(None)

    def action_apply(self) -> None:
        mode_obj = _find_mode(self.harness, self._mode)
        if self._disabled_reasons(mode_obj):
            return  # defensive: a disabled mode must never be applied
        universe = _levels_universe(self.harness, mode_obj)
        levels: tuple[str, ...] | None
        if universe:
            selected = tuple(lvl for lvl in universe if self.query_one(f"#{_level_widget_id(lvl)}", Checkbox).value)
            levels = None if selected == _default_level_set(self.harness, mode_obj) else selected
        else:
            levels = None
        self.dismiss(HarnessSelection(mode=self._mode, levels=levels))


class SmokeRunnerApp(App):
    """Identity pane / harness pane / results pane / footer — see
    the internal design notes' TUI layout ASCII sketch. Colour is always
    paired with a word/symbol (never the sole channel) and uses Textual's
    semantic theme tokens rather than hard-coded hex."""

    CSS = """
    #header-bar {
        /* Horizontal defaults to height: 1fr — un-pinned, it split the
           terminal 50/50 with #main (M8). */
        height: 1;
        background: $panel;
        padding: 0 1;
    }
    #header-title, #target-badge, #provider-badge, #op-secrets-badge {
        /* Static has no default width, so each stretched to the full row and
           pushed the badges off-screen (M8). */
        width: auto;
    }
    #advisory-banner {
        background: $warning;
        color: $text;
        padding: 0 1;
    }
    #advisory-banner.hidden {
        display: none;
    }
    #log-search.hidden {
        display: none;
    }
    .run-result.hidden {
        display: none;
    }
    #main {
        height: 1fr;
    }
    #left-pane {
        width: 45%;
        border-right: solid $panel-lighten-1;
    }
    #right-pane {
        width: 1fr;
    }
    #seed-warnings {
        background: $warning;
        color: $text;
        padding: 0 1;
    }
    #seed-warnings.hidden {
        display: none;
    }
    #identity-rows {
        height: auto;
        max-height: 10;
    }
    .identity-row {
        padding: 0 1;
    }
    .identity-row:focus {
        /* `m` acts on the focused row, so the operator must see which. */
        background: $accent 40%;
        text-style: bold;
    }
    .identity-fresh {
        color: $success;
    }
    .identity-fresh-dimming {
        /* design doc: bearer countdown <10m dims FRESH to yellow */
        color: $warning;
    }
    .identity-valid {
        color: cyan;
    }
    .identity-bearer-expired {
        color: $warning;
    }
    .identity-stale, .identity-wrong-account {
        color: $error;
    }
    .identity-absent, .identity-probe-error, .identity-unprobed {
        color: $text-muted;
    }
    #harness-list {
        height: 1fr;
    }
    #results {
        height: 1fr;
    }
    .run-result {
        padding: 0 1;
        border-left: thick $panel;
    }
    .status-queued {
        color: $text-muted;
    }
    .status-pass {
        color: $success;
        border-left: thick $success;
    }
    .status-fail {
        color: $error;
        border-left: thick $error;
    }
    .status-running {
        color: $accent;
        border-left: thick $accent;
        text-style: bold;
    }
    .status-suspect {
        /* M6: $accent == $warning in the built-in themes, which made
           SUSPECT/ALL-SKIPPED/BLOCKED (and now status-running) render
           identically — $secondary keeps this a distinct semantic colour
           while staying a theme token, not a hard-coded hex. */
        color: $secondary;
        border-left: thick $secondary;
        text-style: bold;
    }
    .status-all-skipped {
        color: $warning;
        border-left: thick $warning;
    }
    .status-blocked {
        color: $warning;
        border-left: thick $warning;
    }
    .status-partial {
        color: $warning;
        border-left: thick $warning;
        text-style: italic;
    }
    .status-dry-run {
        color: $text-muted;
        border-left: thick $primary;
    }
    #target-badge {
        padding: 0 1;
        text-style: bold;
    }
    .target-dev {
        background: $primary;
    }
    /* Any other target (.target-<name>): $accent == $warning in the
       built-in themes (same collision M6 fixed for status-suspect) —
       $secondary is a token that's actually visually distinct from dev's
       $primary badge, while staying loud enough for "a whole-campaign
       retarget must be unmissable". */
    #target-badge.target-other {
        background: $secondary;
    }
    #provider-badge {
        /* Same colour pairing as the target badge: $primary is the
           Google/dev default, $secondary the Microsoft side — a
           whole-campaign provider switch is as unmissable as a retarget. */
        padding: 0 1;
        text-style: bold;
    }
    .provider-google {
        background: $primary;
    }
    .provider-microsoft {
        background: $secondary;
    }
    #op-secrets-badge {
        padding: 0 1;
    }
    .op-secrets-ok {
        color: $success;
    }
    .op-secrets-missing {
        color: $warning;
    }
    #settings-modal, #reset-modal, #drawer, #remint-offer, #custom-run-modal {
        background: $panel;
        border: solid $panel-lighten-1;
        padding: 1 2;
        width: auto;
        height: auto;
        max-height: 90%;
    }
    """

    BINDINGS = [
        Binding("r", "run_selected", "run"),
        Binding("o", "override_and_run", "override & run", show=False),
        Binding("l", "show_login", "login"),
        Binding("R", "reset_env", "reset-env"),
        Binding("c", "custom_run", "run with args"),
        Binding("K", "kill_run", "kill run"),
        Binding("t", "change_target", "target"),
        Binding("P", "change_provider", "provider"),
        Binding("s", "show_settings", "settings"),
        Binding("h", "show_history", "history"),
        Binding("p", "probe_now", "probe"),
        Binding("e", "rescan_env", "rescan"),
        Binding("m", "remint_focused", "re-mint"),
        Binding("M", "signin_all", "sign in all"),
        Binding("a", "select_all_runnable", "select all"),
        Binding("f", "toggle_failures_only", "failures only", show=False),
        Binding("[", "move_queue_up", "move up", show=False),
        Binding("]", "move_queue_down", "move down", show=False),
        # M2: only fires when the focused widget doesn't claim 'enter'
        # itself — HarnessList overrides 'enter' for its own drawer, so this
        # is reached only when a QueueRow (or nothing) has focus.
        Binding("enter", "open_log_for_focused_row", "open log", show=False),
    ]

    def __init__(self, core: RunnerCore, *, harness_names: Sequence[str] | None = None,
                 suspend_factory: Callable[[], "AbstractContextManager"] | None = None,
                 pager_execute: Callable[[Sequence[str]], int] | None = None) -> None:
        super().__init__()
        self.core = core
        # Test seam for open_log_in_pager (production: subprocess.call on
        # the real TTY, inside App.suspend()).
        self._pager_execute = pager_execute if pager_execute is not None else default_pager_execute
        self._harness_names = list(harness_names) if harness_names is not None else list(_smoke_registry.HARNESSES)
        self._run_counter = 0
        self._pending_widget_ids: deque[str] = deque()
        self._worker_active = False
        self._last_blocked_run: QueuedRun | None = None
        self._failures_only = False
        # Per-harness (mode, levels) choice made via the drawer (enter on a
        # harness row) — persists across drawer opens/rescans/target
        # changes; absent entries fall back to _selection_for's default
        # (the harness's first mode, the default level set).
        self._harness_selection: dict[str, HarnessSelection] = {}
        # D5: harness -> every mode `a` selected for the campaign provider and
        # target; `r` queues each of them. Dropped for a harness when its
        # drawer applies a selection, and entirely on P or t.
        self._run_all: dict[str, tuple[str, ...]] = {}
        # widget_id -> _RowInfo, populated in _mount_queued_row, updated by
        # _mark_row_running (M2/M8) and _handle_completed.
        self._row_info: dict[str, _RowInfo] = {}
        # Test seam: production code leaves this None and gets the real
        # App.suspend() (see _run_interactive_locked) — a headless Pilot
        # test has no terminal to suspend, so it injects e.g.
        # contextlib.nullcontext instead. Never used for the compose/Blocked
        # decision itself (core.compose_for, in _drain_queue), only for the
        # actual TTY handoff.
        self._suspend_factory = suspend_factory
        # The end-of-drain sign-in offer the queue worker is parked on
        # (batch-login plan D4; the queue never parks mid-drain), and
        # whether the app is shutting down: on_unmount resolves the pending
        # offer so quitting never hangs on the parked thread, and _closing
        # stops the drain from running anything after it.
        self._offer_lock = threading.Lock()
        self._pending_offer: "Future[bool] | None" = None
        self._closing = False
        # The identity slot to refocus after a pane rebuild (D2); see
        # _render_identity_pane.
        self._identity_focus_slot: str | None = None

    # -- compose --------------------------------------------------------

    def _target_classes(self) -> str:
        """`target-<name>` for a known target, plus `target-other` for any
        target but dev (the loud badge colour); unknown names read as dev."""
        target = self.core.cfg.target
        if target == "dev" or target not in _smoke_registry.TARGETS:
            return "target-dev"
        return f"target-{target} target-other"

    def _op_secrets_missing(self) -> list[str]:
        """Both D1 (CLOUDFLARE_API_TOKEN) and Turnstile (TURNSTILE_SECRET_<ENV>)
        harnesses exist — the indicator only means "everything's available"
        when both secrets are, not just the one D1 harnesses happen to need.
        The Turnstile var is the CURRENT target's own (booking-smoke restores
        TURNSTILE_SECRET_<ENV> for its --wrangler-env, 2026-09-17) — a shell
        with only TURNSTILE_SECRET_DEV is not "everything available" once
        the target is another env. A local run needs neither (its D1 is the
        stack's own, its Turnstile the test pair), so nothing is missing."""
        if _smoke_registry.is_local(self.core.cfg.target):
            return []
        missing = []
        if not (self.core.environ.get("CLOUDFLARE_API_TOKEN") or "").strip():
            missing.append("CLOUDFLARE_API_TOKEN")
        turnstile_var = f"TURNSTILE_SECRET_{_smoke_registry.TARGETS[self.core.cfg.target].wrangler_env.upper()}"
        if not (self.core.environ.get(turnstile_var) or "").strip():
            missing.append(turnstile_var)
        return missing

    def _op_secrets_ok(self) -> bool:
        return not self._op_secrets_missing()

    def _op_secrets_text(self) -> str:
        if _smoke_registry.is_local(self.core.cfg.target):
            return "op-secrets: - (local)"
        return f"op-secrets: {'✓' if self._op_secrets_ok() else '✗'}"

    def _op_secrets_class(self) -> str:
        return "op-secrets-ok" if self._op_secrets_ok() else "op-secrets-missing"

    def _op_secrets_tooltip(self) -> str | None:
        if _smoke_registry.is_local(self.core.cfg.target):
            return "not needed: a local run uses no op-injected secret"
        missing = self._op_secrets_missing()
        return f"missing: {', '.join(missing)}" if missing else None

    def _selection_for(self, name: str) -> HarnessSelection:
        sel = self._harness_selection.get(name)
        if sel is not None:
            return sel
        harness = _smoke_registry.HARNESSES[name]
        return HarnessSelection(mode=_default_mode_for(harness, self.core.cfg.provider).name, levels=None)

    def _harness_options(self):
        opts = []
        for name in self._harness_names:
            harness = _smoke_registry.HARNESSES[name]
            sel = self._selection_for(name)
            # M3: don't auto-correct the target to
            # whatever the mode happens to support — pass the app's actual
            # current target straight through and let compose_env's own
            # target check produce Blocked. A silent auto-correction is how
            # "header says one target, run went to dev" happens; a loud BLOCKED row
            # is what the design's "a whole-campaign retarget must be
            # unmissable" actually calls for.
            target = self.core.cfg.target
            if name in self._run_all:
                opts.append((f"{name}  (all: {', '.join(self._run_all[name])})", name))
                continue
            # core.compose_for: a dead slot reads "needs re-mint" here too.
            _composed, blocked = self.core.compose_for(
                QueuedRun(harness=name, mode=sel.mode, target=target, levels=sel.levels))
            reason = blocked.reason if blocked is not None else None
            label = f"{name}  ({sel.mode})"
            if sel.levels is not None:
                label += f"  levels:{','.join(sel.levels)}"
            if reason:
                label += f"  BLOCKED: {reason}"
            opts.append((label, name))
        return opts

    def compose(self) -> ComposeResult:
        # M7: the target badge and op-secrets indicator are real widgets
        # carrying .target-<name>/.op-secrets-ok/.op-secrets-missing — those
        # CSS classes were dead (never applied to anything) when the header
        # was one plain Static. The loud non-dev badge in particular is an
        # explicit design requirement ("a whole-campaign retarget must be
        # unmissable").
        with Horizontal(id="header-bar"):
            yield Static("optical smoke", id="header-title")
            yield Static(f"target: {self.core.cfg.target}", id="target-badge", classes=self._target_classes())
            yield Static(f"provider: {self.core.cfg.provider}", id="provider-badge",
                         classes=self._provider_class())
            op_secrets_badge = Static(self._op_secrets_text(), id="op-secrets-badge", classes=self._op_secrets_class())
            op_secrets_badge.tooltip = self._op_secrets_tooltip()
            yield op_secrets_badge
        yield Static("", id="advisory-banner", classes="hidden")
        with Horizontal(id="main"):
            with Vertical(id="left-pane"):
                # markup=False: Label parses console markup by default and
                # ate [p]/[e] as style tags ("IDENTITIES  robe scan").
                yield Label("IDENTITIES  [p]robe [e]scan [m] re-mint [M] sign in all", id="identities-title",
                            markup=False)
                yield Static("", id="seed-warnings", classes="hidden")
                yield Vertical(id="identity-rows")
                yield Label(
                    "rescan re-reads THIS process's env — it cannot see "
                    "exports made in your shell after launch",
                    id="rescan-caption",
                )
                yield Label("HARNESSES (space=select, a=all runnable, enter=mode/levels, r=run, R=reset-env)")
                yield HarnessList(*self._harness_options(), id="harness-list")
            with Vertical(id="right-pane"):
                yield Label("RESULTS  (enter=open log, f=failures only, h=history)")
                yield VerticalScroll(id="results")
        yield Footer()

    async def on_mount(self) -> None:
        await self._render_identity_pane()  # first paint: whatever's seeded, unprobed — never blocks on the network
        # Identity rows are focusable (for `m`), so auto-focus would land on
        # the first one; launch on the harness list, where space selects.
        self.query_one("#harness-list", SelectionList).focus()
        if self.core.probe is not None:
            # Off the UI thread — a dead network must not freeze the whole
            # app (including this very first paint) for ~10s per identity
            # while probe_whoami's timeout ticks down serially.
            # exit_on_error=False here too, same posture as the queue
            # worker: an exception through call_from_thread otherwise
            # reaches the fatal show_locals renderer with an IdentityTokens
            # (bearer/refresh) in frame locals — _probe_and_render's own
            # try/except is the inner guard, this is the outer one.
            self.run_worker(self._probe_and_render, thread=True, exclusive=True, group="probe", exit_on_error=False)

    def _probe_and_render(self) -> None:
        try:
            self.core.probe_all()
        except Exception as e:
            # Same B1(c) posture as the queue worker's own guard: an
            # uncaught exception here would reach Textual's default crash
            # handler with an IdentityTokens (bearer/refresh) in this
            # frame's locals — exit_on_error=False on the run_worker() calls
            # below is the outer guard; this is belt-and-braces for the
            # inner body, matching _drain_queue's pattern exactly.
            msg = _smoke_identity.scrub_secrets(str(e))
            self.call_from_thread(self.notify, f"smoke runner: probe error — {msg}", severity="error")
            return
        self.call_from_thread(self._refresh_identity_pane)

    def _refresh_identity_pane(self) -> None:
        """Fire-and-forget scheduling of the async identity-pane render — it
        needs to await remove_children()/mount() on the per-row container,
        so this is the sync-context entry point every non-async caller uses
        (on_mount is itself async and awaits _render_identity_pane directly)."""
        self.run_worker(self._render_identity_pane(), exclusive=True, group="identity-render")

    # -- identity pane ----------------------------------------------------

    def _render_seed_warnings(self) -> None:
        banner = self.query_one("#seed-warnings", Static)
        warnings = self.core.seed_warnings
        if not warnings:
            banner.add_class("hidden")
            return
        banner.update("⚠ " + " · ".join(warnings))
        banner.remove_class("hidden")

    async def _render_identity_pane(self) -> None:
        self._render_seed_warnings()
        container = self.query_one("#identity-rows", Vertical)
        # D2: the rebuild drops focus, so remember which slot had it and
        # focus that slot's new row afterwards (the post-re-mint probe
        # re-render would otherwise lose it every time). Kept on self until
        # the refocus lands: renders are exclusive, so a newer one can
        # cancel this one after remove_children() has already moved focus
        # off the pane, and the newer one must still know the slot.
        focused = self.focused
        if isinstance(focused, IdentityRow):
            self._identity_focus_slot = focused.slot
        focused_slot = self._identity_focus_slot
        await container.remove_children()
        new_rows: dict[str, IdentityRow] = {}
        cfg = self.core.cfg
        slots = sorted(set(_all_config_slots(cfg, self.core.seed_partial)) | set(self.core.identities),
                       key=lambda s: _slot_sort_key(s, cfg.provider))
        for slot in slots:
            # microsoft.attendee is informational only — email-only,
            # never logs in, never seeded/probed — a slot in name only.
            if slot == "microsoft.attendee":
                row_text = f"{slot}  {cfg.microsoft_attendee}  N/A  never logs in"
                new_rows[slot] = IdentityRow(row_text, slot=slot, id=_slot_widget_id(slot),
                                             classes="identity-row identity-absent")
                if not await _mount_if_attached(container, new_rows[slot]):
                    return
                continue
            status = self.core.identity_statuses.get(slot)
            tokens = self.core.identities.get(slot)
            partial_reason = self.core.seed_partial.get(slot)
            email = tokens.email if tokens is not None else _smoke_identity.slot_email(slot, cfg)
            if status is not None:
                state = status.state.value
                detail = status.detail
                # M4: ABSENT/STALE/WRONG_ACCOUNT must carry the copy-ready
                # login command IN THE TABLE (design promise), not only in
                # the 'l' notify toast — classify()'s own detail text for
                # these states never includes it.
                if status.state in (
                    _smoke_identity.IdentityState.ABSENT,
                    _smoke_identity.IdentityState.STALE,
                    _smoke_identity.IdentityState.WRONG_ACCOUNT,
                ):
                    target_url = _target_url_for_slot(cfg, slot)
                    try:
                        detail = (f"{detail} — "
                                  f"{_smoke_identity.login_command(slot, cfg, target_url, self.core.client_id_for(slot))}")
                    except ValueError:
                        pass
            elif tokens is None:
                state = "ABSENT"
                # A half-exported letter (SeedReport.partial) shows its own
                # "missing X, Y" reason instead of the generic "not seeded" —
                # a typo'd export must never be invisible, even when the
                # slot's email isn't in config.toml at all (_all_config_slots
                # includes it anyway).
                detail = partial_reason if partial_reason else "not seeded"
                target_url = _target_url_for_slot(cfg, slot)
                try:
                    detail = f"{detail} — {_smoke_identity.login_command(slot, cfg, target_url)}"
                except ValueError:
                    pass
            else:
                state = "UNPROBED"
                detail = "not probed yet"
            row_text = f"{slot}  {email}  {state}  {detail}"
            css_class = _identity_row_class(state, detail)
            new_rows[slot] = IdentityRow(row_text, slot=slot, id=_slot_widget_id(slot),
                                         classes=f"identity-row {css_class}")
            if not await _mount_if_attached(container, new_rows[slot]):
                return
        if focused_slot is not None and focused_slot in new_rows:
            new_rows[focused_slot].focus()
        self._identity_focus_slot = None

    # -- results pane -------------------------------------------------------

    def _token_destructive_note(self, run: QueuedRun) -> str | None:
        """WP1.5 task 5: the M7 re-mint advisory, resolved to the CONCRETE
        slot(s) this run's effective levels will actually destroy — never
        the generic Harness.advisories prose ("marks ... dead and offers its
        sign-in when the queue drains"). The note
        describes the run, not the slot's current state: it stays after an
        accepted offer or an `m` re-mint (plan D19). None when this run carries no
        token-destructive level at all (split_token_destructive resolves
        run.levels=None against the harness/mode default the same way
        compose_env does, so a non-split, default-level multiuser run that
        happens to include M7 is caught too, not just an explicit split).

        NIT (review round 2): this reads self.core.cfg — whatever it is
        AT CALL TIME, not a snapshot taken when the run was queued — so a
        config edit (settings modal, or a hand-edit picked up by 'e'
        rescan) between queueing and this call could in principle change
        the slot named here, including at completion time (the widest
        window: _handle_completed calls this well after the run was
        queued, potentially after a whole harness run's wall-clock time).
        Harmless today: every registered token-destructive mode
        (multiuser-smoke's "default"/"microsoft") maps its destroyed
        prefix ("B") to a concrete slot directly in Mode.identities, never
        through the google:primary/microsoft:primary config sentinels
        _resolve_slot() would re-read — so the note is stable across a cfg
        edit in practice. Would need re-examining if a future
        token-destructive mode ever destroyed a sentinel-resolved slot."""
        slots = _token_destructive_slots_for(run, self.core.cfg)
        if not slots:
            return None
        return f"re-mint {', '.join(slots)} after it runs"

    async def _mount_queued_row(self, run: QueuedRun) -> str | None:
        widget_id = f"result-{self._run_counter}"
        self._run_counter += 1
        # An explicit level subset in the row label keeps a plan_queue split
        # legible — two otherwise-identical multiuser rows must be tellable
        # apart (which is the safe half, which is the deferred M7).
        label = _row_label(run)
        note = self._token_destructive_note(run)
        if note:
            label += f"  [{note}]"
        # Every results row is a rich Text, never markup: a custom run's args
        # and a harness's output (level labels, the outcome detail) reach it
        # verbatim, and "[/x]" there raised MarkupError mid-drain (a
        # backslash escape inside the shell-quoted args also showed as "\[").
        widget = QueueRow(Text(f"{label} — queued"),
                           id=widget_id, classes="run-result status-queued")
        if not await _mount_if_attached(self.query_one("#results", VerticalScroll), widget):
            return None  # quitting: the caller queues nothing more
        self._pending_widget_ids.append(widget_id)
        self._row_info[widget_id] = _RowInfo(run=run)
        return widget_id

    def action_open_log_for_focused_row(self) -> None:
        """M2: 'enter' on a results-pane row opens its log — a completed
        row opens a static read; a still-running row (info.running, its
        log_path known since _mark_row_running) opens with follow=True so
        the viewer picks up lines as the child keeps writing them."""
        focused = self.focused
        if not isinstance(focused, QueueRow) or focused.id is None:
            return
        info = self._row_info.get(focused.id)
        if info is None or info.log_path is None:
            return
        self.push_screen(LogViewerScreen(info.log_path, f"log: {info.run.harness}", follow=info.running))

    def _pending_row_of(self, run: QueuedRun) -> str | None:
        """The pending row holding this very QueuedRun (rows hold the run
        that was queued), else None."""
        return next((w for w in self._pending_widget_ids
                     if (i := self._row_info.get(w)) is not None and i.run is run), None)

    def _mark_row_queued_in_batch(self, run: QueuedRun, log_path: Path | None) -> None:
        """A local batch has spawned with this run in it, but local-smoke
        runs `local_parallel` harnesses at once: the row waits, queued in
        the batch, until its harness's start line (run_next_batch's
        on_queued). It keeps the queued class, so K cancels it."""
        widget_id = self._pending_row_of(run)
        if widget_id is None:
            return
        info = self._row_info[widget_id]
        if info.running:
            return
        info.log_path = log_path
        try:
            row = self.query_one(f"#{widget_id}", Static)
        except Exception:
            return
        text = f"{_row_label(run)} — queued in batch"
        note = self._token_destructive_note(run)
        if note:
            text += f"  [{note}]"
        row.update(Text(text))

    def _mark_row_running(self, log_path: Path | None, run: QueuedRun | None = None) -> None:
        """M2/M8: the row about to execute flips queued -> running, right
        before its child actually spawns (called from run_next's on_start —
        never for a Blocked run, which never reaches on_start at all), or,
        in a local batch, when local-smoke starts its harness. With `run`,
        that run's own row, and nothing when it has none pending (K already
        cancelled it); without, the first pending row not already
        running."""
        if run is not None:
            widget_id = self._pending_row_of(run)
        else:
            widget_id = next((w for w in self._pending_widget_ids
                              if (i := self._row_info.get(w)) is None or not i.running), None)
        if widget_id is None:
            return
        info = self._row_info.get(widget_id)
        if info is not None:
            info.running = True
            info.log_path = log_path
        try:
            row = self.query_one(f"#{widget_id}", Static)
        except Exception:
            return
        row.remove_class("status-queued")
        row.add_class("status-running")
        text = f"{_row_label(info.run) if info is not None else ''} ⏳ running…"
        # NIT (review round 2): the queued -> running rewrite used to drop
        # the M7 re-mint note the queued row carried — carry it through.
        if info is not None:
            note = self._token_destructive_note(info.run)
            if note:
                text += f"  [{note}]"
        row.update(Text(text))

    def _handle_completed(self, completed: CompletedRun) -> None:
        if completed.cancelled:
            self._handle_cancelled(completed)
            return
        if not self._pending_widget_ids:
            # N6: a completed run with no matching queued row is internal
            # state drift, not something to swallow silently.
            msg = "smoke runner: a completed run had no matching queued row (internal state drift)"
            self.notify(msg, severity="warning")
            self.log.warning(msg)
            return
        # Its own row: a local batch's rows can finish around a row K
        # cancelled. A run whose row K already settled is not drift.
        widget_id = self._pending_row_of(completed.queued)
        if widget_id is not None:
            self._pending_widget_ids.remove(widget_id)
        elif any(i.run is completed.queued for i in self._row_info.values()):
            return
        else:
            widget_id = self._pending_widget_ids.popleft()
        info = self._row_info.get(widget_id)
        if info is not None:
            info.running = False
            info.log_path = completed.log_path
        try:
            row = self.query_one(f"#{widget_id}", Static)
        except Exception:
            return
        row.remove_class("status-queued")
        row.remove_class("status-running")

        if completed.outcome is None:
            row.add_class("status-blocked")
            row.update(Text(f"{_row_label(completed.queued)} BLOCKED — "
                            f"{completed.blocked_reason}"))
            # Typed flag (_smoke_registry.Blocked.advisory), not a substring
            # match on the free-form reason text.
            if completed.advisory:
                self._last_blocked_run = completed.queued
                self._show_advisory_banner(completed.blocked_reason or "")
        else:
            status = completed.outcome.status
            row.add_class(_STATUS_CLASS[status])
            symbol = _STATUS_SYMBOL[status]
            chips = " ".join(
                f"{lv.label}{_LEVEL_SYMBOL.get(lv.status, '?')}"
                for lv in completed.outcome.levels
            )
            text = f"{_row_label(completed.queued)} {symbol}"
            if chips:
                text += f"  {chips}"
            text += f" — {completed.outcome.detail}"
            if completed.log_path is not None:
                text += f"  · log: {completed.log_path.name}"
            note = self._token_destructive_note(completed.queued)
            if note:
                text += f"  [{note}]"
            row.update(Text(text))
            self._hide_advisory_banner()

        self._refresh_identity_pane()
        self._apply_failures_only()

    def _handle_cancelled(self, completed: CompletedRun) -> None:
        """A run the kill switch stopped before its spawn. Its row is found
        by identity (the row holds the very QueuedRun that was queued): K
        already cancelled it if it wasn't running yet, so then there is
        nothing left to do."""
        widget_id = self._pending_row_of(completed.queued)
        if widget_id is None:
            return
        self._pending_widget_ids.remove(widget_id)
        info = self._row_info[widget_id]
        info.running, info.log_path = False, None
        try:
            row = self.query_one(f"#{widget_id}", Static)
        except Exception:
            return
        row.remove_class("status-queued", "status-running")
        row.add_class("status-blocked")
        row.update(Text(f"{_row_label(completed.queued)} — cancelled (kill switch)"))

    def action_kill_run(self) -> None:
        """K: the kill switch (RunnerCore.kill). Queued rows are cancelled at
        once; the running row finishes as "killed" when its child exits."""
        result = self.core.kill()
        running = [w for w in self._pending_widget_ids
                   if (info := self._row_info.get(w)) is not None and info.running]
        for wid in [w for w in self._pending_widget_ids if w not in running]:
            self._pending_widget_ids.remove(wid)
            try:
                row = self.query_one(f"#{wid}", Static)
            except Exception:
                continue
            info = self._row_info.get(wid)
            name = _row_label(info.run) if info is not None else ""
            row.remove_class("status-queued")
            row.add_class("status-blocked")
            row.update(Text(f"{name} — cancelled (kill switch)"))
        msg = {
            "interrupt": "kill: SIGINT sent; the harness is cleaning up. K again to force (no cleanup)",
            "force": "kill: SIGKILL sent; no cleanup ran (reset-env may be needed)",
            "cleared": "kill: nothing running; queue cleared",
            "idle": "kill: nothing running or queued",
        }[result]
        self.notify(msg, severity="warning" if result in ("interrupt", "force") else "information")

    def _queued_widget_ids(self) -> list[str]:
        """Row ids still in core.queue (status-queued, not yet started), in
        queue order — equals list(_pending_widget_ids) exactly whenever the
        worker is idle (nothing has been popped off core.queue without its
        _handle_completed having already run), which is the only state
        _move_queue_item allows reordering in."""
        ids: list[str] = []
        for wid in self._pending_widget_ids:
            try:
                row = self.query_one(f"#{wid}", Static)
            except Exception:
                continue
            if "status-queued" in row.classes:
                ids.append(wid)
        return ids

    def action_move_queue_up(self) -> None:
        self._move_queue_item(-1)

    def action_move_queue_down(self) -> None:
        self._move_queue_item(1)

    def _move_queue_item(self, direction: int) -> None:
        """Swap the focused still-queued row with its neighbour, in both
        core.queue and the visible results list. Design doc: "the queue is
        visible and reorderable before start" — deliberately a no-op once
        the worker is draining it (see _queued_widget_ids's docstring for
        why the queue/rows correspondence isn't safe to mutate mid-drain)."""
        if self._worker_active:
            return
        focused = self.focused
        if focused is None or focused.id is None:
            return
        queued_ids = self._queued_widget_ids()
        if focused.id not in queued_ids:
            return
        idx = queued_ids.index(focused.id)
        new_idx = idx + direction
        if not (0 <= new_idx < len(queued_ids)):
            return

        order = list(range(len(queued_ids)))
        order[idx], order[new_idx] = order[new_idx], order[idx]
        self.core.reorder(order)

        neighbour_id = queued_ids[new_idx]
        queued_ids[idx], queued_ids[new_idx] = queued_ids[new_idx], queued_ids[idx]
        self._pending_widget_ids = deque(queued_ids)

        row_a = self.query_one(f"#{focused.id}", Static)
        row_b = self.query_one(f"#{neighbour_id}", Static)
        results = self.query_one("#results", VerticalScroll)
        if direction < 0:
            results.move_child(row_a, before=row_b)
        else:
            results.move_child(row_a, after=row_b)
        focused.focus()

    def _apply_failures_only(self) -> None:
        for row in self.query(".run-result"):
            keep = ("status-fail", "status-suspect", "status-partial")
            hide = self._failures_only and not any(c in row.classes for c in keep)
            row.set_class(hide, "hidden")

    # -- advisory banner ------------------------------------------------

    def _show_advisory_banner(self, reason: str) -> None:
        banner = self.query_one("#advisory-banner", Static)
        banner.update(f"⚠ {reason}  [o]verride")
        banner.remove_class("hidden")

    def _hide_advisory_banner(self) -> None:
        banner = self.query_one("#advisory-banner", Static)
        banner.add_class("hidden")

    # -- queue worker -------------------------------------------------------

    def _start_queue_worker(self) -> None:
        if self._worker_active:
            return
        self._worker_active = True
        # B1(c): exit_on_error=False — a worker exception must never reach
        # Textual's default crash handler (which would rich-traceback-print
        # this call stack's locals, including composed env/tokens, to the
        # terminal). Belt-and-braces on top of run_next()'s own try/except
        # around the actual spawn (_spawn_failure): _drain_queue's own
        # try/except below is the last line of defence for anything else
        # that might raise in this loop.
        self.run_worker(self._drain_queue, thread=True, exclusive=True, group="queue", exit_on_error=False)

    def _mark_worker_idle(self) -> None:
        self._worker_active = False
        # M1: an enqueue landing on the main thread during this exact
        # teardown window (after the loop saw an empty queue and returned,
        # before this callback ran) must not strand that run as "queued"
        # forever — restart the drain if something's there now. Never while
        # the app is closing: the drain would return at once on _closing and
        # its finally would land here again, spinning (code-review gate).
        if self.core.queue and not self._closing:
            self._start_queue_worker()

    def _on_start_from_worker_thread(self, run: QueuedRun, log_path: Path | None) -> None:
        if self._closing:
            return  # quitting: no row to flip, and no app loop to hand it to
        self.call_from_thread(self._mark_row_running, log_path, run)

    def _on_queued_from_worker_thread(self, run: QueuedRun, log_path: Path | None) -> None:
        if self._closing:
            return
        self.call_from_thread(self._mark_row_queued_in_batch, run, log_path)

    def _on_start_from_main_thread(self, run: QueuedRun, log_path: Path | None) -> None:
        # _run_interactive_locked already runs on the app's own thread (it
        # was itself dispatched via call_from_thread) — calling
        # call_from_thread again from here would raise ("must run in a
        # different thread from the app"), so this variant updates directly.
        self._mark_row_running(log_path, run)

    def _drain_queue(self) -> None:
        """Queue worker thread. Never parks between runs (D4): a run that
        needs a dead or missing slot completes BLOCKED and the next one
        starts. Once the queue drains, one offer lists the slots to sign in
        and the runs blocked on them; accepting signs them in and re-queues
        those runs (ordered by plan_queue), and the drain carries on."""
        blocked_runs: list[CompletedRun] = []
        # (slot, its bearer then) for every slot already offered in this
        # drain: a declined or failed sign-in is not offered again after the
        # re-queued runs drain, only a slot that is newly dead or missing.
        offered: set[tuple[str, str | None]] = set()
        try:
            while True:
                while self.core.queue and not self._closing:
                    try:
                        next_run = self.core.queue[0]
                    except IndexError:  # the kill switch emptied it just now
                        break
                    harness = _smoke_registry.HARNESSES[next_run.harness]
                    # N2: compose exactly once per run — this same (composed,
                    # blocked) pair is what run_next() below actually executes
                    # (via `precomposed`), so a concurrent rescan() can't
                    # produce a different verdict between this pre-check and
                    # the spawn.
                    precomposed = self.core.compose_for(next_run)
                    will_spawn = precomposed[1] is None
                    # A local run never takes the TTY hand-off (local-smoke
                    # runs every harness captured): it drains as a batch.
                    local = _smoke_registry.is_local(next_run.target)
                    if harness.interactive and will_spawn and not local:
                        completions = [self.call_from_thread(self._run_interactive_locked, precomposed)]
                    else:
                        try:
                            # One run, or a whole local batch (run_next_batch):
                            # nothing after it starts until all of it is over.
                            completions = self.core.run_next_batch(
                                on_start=self._on_start_from_worker_thread,
                                on_queued=self._on_queued_from_worker_thread, precomposed=precomposed,
                            )
                        except IndexError:  # emptied by the kill switch before the pop
                            break
                        if self._closing:
                            return  # quit mid-run: the rows are gone
                        for completed in completions:
                            self.call_from_thread(self._handle_completed, completed)
                    blocked_runs.extend(c for c in completions if c.outcome is None and c.missing_slots)
                if self._closing:
                    return
                requeue = self._end_of_drain_offer(blocked_runs, offered)
                # A run whose slots didn't all sign in stays blocked into the
                # next round, so a later offer that signs them in re-runs it
                # (review fix 3); a re-queued run is judged afresh.
                live = frozenset(self.core.live_identities())
                blocked_runs = [c for c in blocked_runs
                                if not all(s in live for s in c.missing_slots)]
                if not requeue:
                    return
                self.call_from_thread(self._requeue_runs, requeue)
        except Exception as e:
            # B1(c) belt-and-braces: run_next() already catches spawn
            # failures itself (_spawn_failure) — this is for anything else
            # in this loop (a bug in _handle_completed, a call_from_thread
            # failure, ...). Scrubbed the same way _spawn_failure is.
            msg = _smoke_identity.scrub_secrets(str(e))
            if not self._closing:
                self.call_from_thread(self.notify, f"smoke runner: unexpected error — {msg}", severity="error")
        finally:
            if not self._closing:
                self.call_from_thread(self._mark_worker_idle)

    async def _requeue_runs(self, runs: Sequence[QueuedRun]) -> None:
        for run in runs:
            if await self._mount_queued_row(run) is None:
                return
            self.core.enqueue(run)

    # -- sign-in offers (internal design notes) --

    def _end_of_drain_offer(self, blocked: Sequence[CompletedRun],
                            offered: "set[tuple[str, str | None]] | None" = None) -> list[QueuedRun]:
        """Queue worker thread, queue drained (D4): offer the sign-in of
        every dead slot and every slot a blocked run missed, and return the
        blocked runs to re-queue — those whose slots are all live once the
        sign-ins are done, ordered by plan_queue. [] when there is nothing
        to offer, the offer is declined, or the app is closing. `offered`
        (the drain's memory) holds every (slot, bearer) already offered: an
        offer whose slots were all offered before (a declined or failed
        sign-in) is not shown again."""
        slots, runs = signin_offer_plan(blocked, dead=self.core.dead_slots(),
                                        live=frozenset(self.core.live_identities()))
        offered = offered if offered is not None else set()

        def key(slot: str) -> tuple[str, str | None]:
            tokens = self.core.identities.get(slot)
            return slot, tokens.bearer if tokens is not None else None
        if not slots or all(key(s) in offered for s in slots):
            return []
        offered.update(key(s) for s in slots)
        # Each slot is re-minted against the target of the run that needed
        # it (or destroyed it), not whatever target is current by now.
        targets: dict[str, str] = {}
        for c in blocked:
            for slot in c.missing_slots:
                targets.setdefault(slot, c.queued.target)
        for slot in slots:
            dead_target = self.core.dead_target(slot)
            if dead_target is not None:
                targets.setdefault(slot, dead_target)
        if not self._park_on_offer(slots, [_run_label(r) for r in runs], targets):
            return []
        live = frozenset(self.core.live_identities())
        missing = {id(c.queued): c.missing_slots for c in blocked}
        ready = [r for r in runs if all(s in live for s in missing.get(id(r), ()))]
        return plan_queue(ready, self.core.cfg)

    def _park_on_offer(self, slots: Sequence[str], runs: Sequence[str],
                       targets: Mapping[str, str]) -> bool:
        """Show the sign-in offer on the app thread and park this worker
        thread until it is answered (or the app unmounts). True iff accepted."""
        fut: Future[bool] = Future()
        with self._offer_lock:
            if self._closing:
                return False
            self._pending_offer = fut
        try:
            self.call_from_thread(self._show_signin_offer, slots, runs, fut, targets)
            return bool(fut.result())
        finally:
            with self._offer_lock:
                if self._pending_offer is fut:
                    self._pending_offer = None

    _OFFER_RETRY_S = 0.25

    def _show_signin_offer(self, slots: Sequence[str], runs: Sequence[str], fut: "Future[bool]",
                           targets: Mapping[str, str], *, notified: bool = False) -> None:
        """App thread: push the offer modal. Accepting signs every slot in,
        one terminal hand-off, each against its own target; then, in a
        finally, the parked worker is released either way.

        Never stacked on another screen (history, the log viewer, a
        settings or drawer modal): their keys — n, escape, typed search
        text — would answer it. While one is open the offer says so once
        and retries until it closes; a resolved Future (the app unmounting)
        stops the retries."""
        if fut.done():
            return
        if len(self.screen_stack) > 1:
            if not notified:
                self.notify(f"the sign-in offer for {', '.join(slots)} waits until you close this screen",
                            severity="warning")
            self.set_timer(self._OFFER_RETRY_S,
                           lambda: self._show_signin_offer(slots, runs, fut, targets, notified=True))
            return

        def _on_answer(yes: bool | None) -> None:
            try:
                if yes:
                    self._remint_slots(slots, targets=targets, one_handoff=True)
            finally:
                _resolve_offer(fut, bool(yes))

        self.push_screen(SignInOfferModal(slots, runs), _on_answer)

    def _remint_slots(self, slots: Sequence[str], target: str | None = None, *,
                      targets: "Mapping[str, str] | None" = None,
                      one_handoff: bool = False) -> list[RemintResult]:
        """App thread: sign each slot in turn under suspend (the sign-in
        needs the real terminal), one attempt each (D16). A failure is
        reported by slot and the next slot is still tried. Then refresh the
        pane and re-probe off the UI thread (D10). Notices name slots and
        exit codes only, never the login's output (D12). Each slot mints
        against targets[slot], else `target`, else the current target.

        `one_handoff` (M and the end-of-drain offer, D2/D4): every sign-in
        inside a single terminal hand-off, then one summary notice listing
        each slot's outcome."""
        results: list[RemintResult] = []

        def one(slot: str) -> RemintResult:
            try:
                return self.core.remint(slot, target=(targets or {}).get(slot, target))
            except Exception as e:  # noqa: BLE001 — never a traceback with env in its locals
                return RemintResult(slot=slot, ok=False, error=(
                    f"re-mint {slot}: {type(e).__name__}: {_smoke_identity.scrub_secrets(str(e))}"))

        def suspend_cm():
            return self._suspend_factory() if self._suspend_factory is not None else self.suspend()

        if one_handoff:
            try:
                with suspend_cm():
                    for slot in slots:
                        results.append(one(slot))
            except Exception as e:  # noqa: BLE001 — the hand-off itself failed
                done = {r.slot for r in results}
                results += [RemintResult(slot=s, ok=False, error=(
                    f"re-mint {s}: {type(e).__name__}: {_smoke_identity.scrub_secrets(str(e))}"))
                    for s in slots if s not in done]
        else:
            for slot in slots:
                try:
                    with suspend_cm():
                        result = one(slot)
                except Exception as e:  # noqa: BLE001
                    result = RemintResult(slot=slot, ok=False, error=(
                        f"re-mint {slot}: {type(e).__name__}: {_smoke_identity.scrub_secrets(str(e))}"))
                results.append(result)
        for result in results:
            if not result.ok:
                self.notify(result.error or f"re-mint {result.slot} failed", severity="error")
        ok = [r.slot for r in results if r.ok]
        failed = [r.slot for r in results if not r.ok]
        if one_handoff:
            parts = []
            if ok:
                parts.append(f"signed in {', '.join(ok)}")
            if failed:
                parts.append(f"failed {', '.join(failed)}")
            self.notify("sign-in: " + "; ".join(parts) + (" — probing" if ok else ""),
                        severity="warning" if failed else "information")
        elif ok:
            self.notify(f"re-minted {', '.join(ok)} — probing")
        self._refresh_identity_pane()
        self._refresh_harness_options()
        if ok and self.core.probe is not None:
            self.run_worker(self._probe_and_render, thread=True, exclusive=True, group="probe", exit_on_error=False)
        return results

    def action_remint_focused(self) -> None:
        """`m` (D1, D3, D4): re-mint the focused identity row's slot, ABSENT
        included. Refused while the queue runs — the worker may be composing
        a run from core.environ — and for a slot with no sign-in."""
        focused = self.focused
        if not isinstance(focused, IdentityRow):
            self.notify("focus an identity row (tab) and press m to re-mint it", severity="warning")
            return
        if self._worker_active:
            self.notify("m waits until the queue is idle — the runner offers the sign-in "
                        "when the queue drains", severity="warning")
            return
        if not _slot_can_sign_in(focused.slot):
            self.notify(f"{focused.slot} never signs in — nothing to re-mint", severity="warning")
            return
        self._remint_slots([focused.slot])

    def _selected_runs(self, names: Sequence[str]) -> list[QueuedRun]:
        """The runs `r` queues for these harness rows: every mode `a` chose
        (D5), else the row's own (mode, levels)."""
        target = self.core.cfg.target
        runs: list[QueuedRun] = []
        for name in names:
            if name in self._run_all:
                runs += [QueuedRun(harness=name, mode=m, target=target) for m in self._run_all[name]]
                continue
            sel = self._selection_for(name)
            runs.append(QueuedRun(harness=name, mode=sel.mode, target=target, levels=sel.levels))
        return runs

    def _signin_all_candidates(self) -> list[str]:
        """D2: every slot of the campaign provider that a selected harness
        (or, with nothing selected, any harness in the list) can project,
        that can sign in and has an email in config.toml."""
        cfg = self.core.cfg
        selected = list(self.query_one("#harness-list", SelectionList).selected)
        if selected:
            runs = self._selected_runs(selected)
        else:
            runs = [QueuedRun(harness=name, mode=m.name, target=cfg.target)
                    for name in self._harness_names for m in _smoke_registry.HARNESSES[name].modes]
        slots: set[str] = set()
        for run in runs:
            slots |= _run_needs(run, cfg)
        keep = [s for s in slots
                if ":" in s and _smoke_identity.slot_provider(s) == cfg.provider
                and _slot_can_sign_in(s) and _smoke_identity.slot_email(s, cfg)]
        return sorted(keep, key=lambda s: _slot_sort_key(s, cfg.provider))

    def action_signin_all(self) -> None:
        """`M` (D2): sign in every slot of the campaign provider in one
        terminal hand-off, after a confirm that lists exactly which. FRESH
        slots are skipped unless the confirm's `a` asks for all."""
        if self._worker_active:
            self.notify("M waits until the queue is idle — the runner offers the sign-in "
                        "when the queue drains", severity="warning")
            return
        candidates = self._signin_all_candidates()
        if not candidates:
            self.notify(f"no {self.core.cfg.provider} slot to sign in: add the cast's emails in "
                        "settings (s)", severity="warning")
            return
        fresh = [s for s in candidates
                 if (st := self.core.identity_statuses.get(s)) is not None
                 and st.state == _smoke_identity.IdentityState.FRESH
                 and not self.core.is_dead(s)]
        todo = [s for s in candidates if s not in fresh]

        def _on_answer(choice: "str | None") -> None:
            if choice is None:
                return
            slots = candidates if choice == "all" else todo
            if slots:
                self._remint_slots(slots, one_handoff=True)

        self.push_screen(SignInAllModal(self.core.cfg.provider, todo, fresh), _on_answer)

    def action_select_all_runnable(self) -> None:
        """`a` (D5): select every harness mode of the campaign provider that
        the current target can run — any mode not Blocked, or Blocked only
        on a sign-in (it is offered when the queue drains) or the
        overridable day gate. A mode Blocked by config (wrong target, a
        missing secret or setting) is left out. `r` then queues them all,
        ordered by plan_queue."""
        cfg = self.core.cfg
        self._run_all = {}
        for name in self._harness_names:
            modes = []
            for m in _smoke_registry.HARNESSES[name].modes:
                if m.provider not in (cfg.provider, None):
                    continue
                blocked = self.core.config_blocked(QueuedRun(harness=name, mode=m.name, target=cfg.target))
                if blocked is None or blocked.advisory:
                    modes.append(m.name)
            if modes:
                self._run_all[name] = tuple(modes)
        sl = self.query_one("#harness-list", SelectionList)
        sl.deselect_all()
        self._refresh_harness_options()
        for name in self._run_all:
            sl.select(name)
        count = sum(len(m) for m in self._run_all.values())
        self.notify(f"selected {count} runs across {len(self._run_all)} harnesses "
                    f"({cfg.provider} @ {cfg.target}) — r runs them")

    def on_unmount(self) -> None:
        """D14: quitting with the offer up must never hang on the parked
        queue worker, nor let it run the next queued run."""
        with self._offer_lock:
            self._closing = True
            fut = self._pending_offer
        if fut is not None:
            _resolve_offer(fut, False)

    def open_log_in_pager(self, log_path: Path) -> None:
        """Hand `log_path` to $PAGER (default `less -R`) on the real terminal
        — the one way to copy text out that needs nothing from the terminal
        emulator (Textual's mouse capture defeats native drag-select; its
        own ctrl+c copy needs OSC 52 support). Runs under App.suspend(),
        same hand-off as an interactive harness; resumes the TUI when the
        pager exits."""
        argv = pager_argv(os.environ.get("PAGER"), log_path)
        suspend_cm = self._suspend_factory() if self._suspend_factory is not None else self.suspend()
        with suspend_cm:
            try:
                self._pager_execute(argv)
            except Exception as e:
                self.notify(f"pager failed — {_smoke_identity.scrub_secrets(str(e))}", severity="error")

    def _run_interactive_locked(self, precomposed) -> CompletedRun:
        """Called via call_from_thread, so this body runs on the app's own
        thread — the only place App.suspend() may be called from. Only
        reached when `precomposed` has already said this run will actually
        spawn (a Blocked interactive run takes the plain core.run_next()
        branch above instead, which never touches suspend). Returns the
        CompletedRun (call_from_thread hands it back) so the worker can
        note a run BLOCKED on missing slots for the end-of-drain sign-in
        offer (batch-login D4); the dead-slot marking happens in
        core.run_next."""
        suspend_cm = self._suspend_factory() if self._suspend_factory is not None else self.suspend()
        with suspend_cm:
            completed = self.core.run_next(on_start=self._on_start_from_main_thread, precomposed=precomposed)
        self._handle_completed(completed)
        return completed

    # -- actions ------------------------------------------------------------

    async def action_run_selected(self) -> None:
        sl = self.query_one("#harness-list", SelectionList)
        selected = list(sl.selected)
        # M3: the app's actual current target, unmodified — see
        # _harness_options's identical comment.
        runs = self._selected_runs(selected)
        # Reset first, token-destructive parts last in a greedy order — see
        # plan_queue (D3).
        planned = plan_queue(runs, self.core.cfg)
        stale = self.core.stale_local_twins(planned)
        if stale:
            # Local-first: one modal for the whole batch; it never refuses.
            def _on_answer(choice: "str | None") -> None:
                if choice is None:
                    return
                twins = plan_queue(local_twin_runs(stale), self.core.cfg) if choice == "twins" else []
                self.run_worker(self._enqueue_batch_and_start([*twins, *planned]), exclusive=False)
            self.push_screen(LocalFirstModal(stale), _on_answer)
            return
        for run in planned:
            if await self._mount_queued_row(run) is None:
                return
            self.core.enqueue(run)
        if selected:
            self._start_queue_worker()

    async def _enqueue_batch_and_start(self, runs: Sequence[QueuedRun]) -> None:
        for run in runs:
            if await self._mount_queued_row(run) is None:
                return
            self.core.enqueue(run)
        if runs:
            self._start_queue_worker()

    def on_harness_list_open_drawer(self, event: HarnessList.OpenDrawer) -> None:
        if not (0 <= event.index < len(self._harness_names)):
            return
        name = self._harness_names[event.index]
        harness = _smoke_registry.HARNESSES[name]
        current = self._selection_for(name)

        def _on_result(result: HarnessSelection | None) -> None:
            if result is None:
                return
            self._harness_selection[name] = result
            self._run_all.pop(name, None)
            self._refresh_harness_options()

        self.push_screen(HarnessDrawerScreen(harness, current, self.core.cfg.target), _on_result)

    def action_override_and_run(self) -> None:
        if self._last_blocked_run is None:
            return
        run = dataclasses.replace(self._last_blocked_run, override_run_day=True)
        self._last_blocked_run = None
        self.run_worker(self._enqueue_and_start(run), exclusive=False)

    async def _enqueue_and_start(self, run: QueuedRun) -> None:
        if await self._mount_queued_row(run) is None:
            return
        self.core.enqueue(run)
        self._start_queue_worker()

    def action_probe_now(self) -> None:
        # M5: off the UI thread, same as on_mount.
        self.run_worker(self._probe_and_render, thread=True, exclusive=True, group="probe", exit_on_error=False)

    def _provider_class(self) -> str:
        return f"provider-{self.core.cfg.provider}"

    def _refresh_provider_badge(self) -> None:
        badge = self.query_one("#provider-badge", Static)
        badge.update(f"provider: {self.core.cfg.provider}")
        for cls in list(badge.classes):
            if cls.startswith("provider-"):
                badge.remove_class(cls)
        badge.add_class(self._provider_class())

    def _persist_cfg(self, update: Callable[["_smoke_identity.RunnerConfig"],
                                            "_smoke_identity.RunnerConfig"]) -> bool:
        """Apply `update` to a fresh read of config.toml, save it, then adopt
        the result in memory. `t` and `P` persist like the settings modal
        does: an in-memory-only change was undone by the next rescan (`e`, or
        every app-focus event), which reloads config.toml. Re-reading first
        matters on a terminal without focus events, where the in-memory cfg
        can predate a hand edit made in another pane; saving it whole would
        silently drop that edit. Comments in the file are still lost, since
        save_config rewrites the schema (the settings modal does the same). A
        load or save error leaves both copies unchanged."""
        try:
            new_cfg = update(_smoke_identity.load_config(self.core.config_path))
            _smoke_identity.save_config(new_cfg, self.core.config_path)
        except (OSError, ValueError) as e:
            self.notify(f"settings not saved: {e}", severity="error")
            return False
        self.core.cfg = new_cfg
        return True

    def action_change_provider(self) -> None:
        """Toggle the campaign provider (google <-> microsoft) and persist it
        to config.toml, like action_change_target. Drawer selections whose
        mode names the OTHER provider are dropped so the row falls back to
        _default_mode_for under the new campaign; a selection whose mode
        already matches (or is provider-agnostic) keeps its levels."""
        cfg = self.core.cfg
        new_provider = "microsoft" if cfg.provider == "google" else "google"
        if not self._persist_cfg(lambda c: dataclasses.replace(c, provider=new_provider)):
            return
        self._run_all.clear()  # chosen for the old provider
        for name in list(self._harness_selection):
            harness = _smoke_registry.HARNESSES.get(name)
            if harness is None:
                continue
            mode_obj = _find_mode(harness, self._harness_selection[name].mode)
            if mode_obj.provider is not None and mode_obj.provider != new_provider:
                del self._harness_selection[name]
        self._refresh_provider_badge()
        self._refresh_harness_options()
        self._refresh_identity_pane()  # the new campaign provider's rows go first

    def _refresh_target_badge(self) -> None:
        badge = self.query_one("#target-badge", Static)
        badge.update(f"target: {self.core.cfg.target}")
        badge.remove_class("target-dev", "target-other",
                           *(f"target-{name}" for name in _smoke_registry.TARGETS))
        badge.add_class(*self._target_classes().split())

    def _refresh_op_secrets_badge(self) -> None:
        badge = self.query_one("#op-secrets-badge", Static)
        badge.update(self._op_secrets_text())
        badge.remove_class("op-secrets-ok")
        badge.remove_class("op-secrets-missing")
        badge.add_class(self._op_secrets_class())
        badge.tooltip = self._op_secrets_tooltip()

    def action_rescan_env(self) -> None:
        self.core.rescan()  # re-reads self.environ AND config.toml (RunnerCore.rescan)
        self._refresh_identity_pane()  # freshly-seeded (UNPROBED) state, immediately
        self._refresh_harness_options()
        self._refresh_target_badge()    # config.toml may have changed either axis
        self._refresh_provider_badge()
        self._refresh_target_badge()  # config.toml's [defaults].target may have changed too
        self._refresh_op_secrets_badge()  # target may have changed which secret it asks for
        if self.core.probe is not None:
            self.run_worker(self._probe_and_render, thread=True, exclusive=True, group="probe", exit_on_error=False)

    def on_app_focus(self, event: object) -> None:
        # Settings, v1: config.toml can be hand-edited (or, now, edited via
        # the settings modal from a different session) while this one is
        # backgrounded — re-read it the same way 'e' does, the moment the
        # terminal reports focus back. A no-op cost if the terminal never
        # sends focus events at all (Textual simply never calls this).
        self.action_rescan_env()

    def _refresh_harness_options(self) -> None:
        sl = self.query_one("#harness-list", SelectionList)
        previously_selected = set(sl.selected)
        sl.clear_options()
        sl.add_options(self._harness_options())
        for value in previously_selected:
            try:
                sl.select(value)
            except Exception:
                pass

    def action_change_target(self) -> None:
        """Cycle to the next target in TARGETS order (a no-op with one) and
        persist it to config.toml (see _persist_cfg)."""
        names = list(_smoke_registry.TARGETS)
        current = names.index(self.core.cfg.target) if self.core.cfg.target in names else -1
        new_target = names[(current + 1) % len(names)]
        if not self._persist_cfg(lambda c: dataclasses.replace(c, target=new_target)):
            return
        self._run_all.clear()  # chosen for the old target
        self._refresh_target_badge()
        self._refresh_op_secrets_badge()
        self._refresh_harness_options()

    def action_toggle_failures_only(self) -> None:
        self._failures_only = not self._failures_only
        self._apply_failures_only()

    def action_show_history(self) -> None:
        self.push_screen(HistoryScreen(self.core.state_dir))

    def action_show_login(self) -> None:
        cfg = self.core.cfg
        lines = []
        for slot in _all_config_slots(cfg):
            # microsoft.attendee never logs in — not a login-command target.
            if slot == "microsoft.attendee":
                continue
            status = self.core.identity_statuses.get(slot)
            needs_login = status is None or status.state in (
                _smoke_identity.IdentityState.ABSENT,
                _smoke_identity.IdentityState.STALE,
                _smoke_identity.IdentityState.WRONG_ACCOUNT,
            )
            if not needs_login:
                continue
            target_url = _target_url_for_slot(cfg, slot)
            try:
                lines.append(f"{slot}: "
                             f"{_smoke_identity.login_command(slot, cfg, target_url, self.core.client_id_for(slot))}")
            except ValueError:
                continue
        if lines:
            lines.append("or focus a row and press m to sign in from here")
        self.notify("\n".join(lines) if lines else "every configured identity looks fine")

    def action_show_settings(self) -> None:
        def _on_result(new_cfg: "_smoke_identity.RunnerConfig | None") -> None:
            if new_cfg is None:
                return
            # Belt-and-braces (review round 2): SettingsModal.action_apply
            # already validates target/google_primary/microsoft_primary
            # before ever dismissing, so this should be unreachable in
            # practice — but a save_config ValueError must never propagate
            # out of a push_screen dismiss callback (that takes the whole
            # TUI down with a traceback, orphaning any running harness
            # child) regardless of how it got here.
            try:
                _smoke_identity.save_config(new_cfg, self.core.config_path)
            except ValueError as e:
                self.notify(f"settings not saved: {e}", severity="error")
                return
            self.core.rescan()  # reload + re-seed against what was just written
            self._refresh_identity_pane()
            self._refresh_harness_options()
            self._refresh_target_badge()
            self._refresh_provider_badge()
            self._refresh_op_secrets_badge()
        self.push_screen(SettingsModal(self.core.cfg), _on_result)

    def action_custom_run(self) -> None:
        """`c`: "Run with args…" on the highlighted harness row — its own
        (mode, levels) on the campaign target, the same run `r` would queue
        for it, opened in CustomRunModal for editing. The custom run joins
        the tail of the queue like the reset modal's."""
        sl = self.query_one("#harness-list", SelectionList)
        idx = sl.highlighted
        if idx is None or not (0 <= idx < len(self._harness_names)):
            self.notify("highlight a harness row and press c to run it with custom args", severity="warning")
            return
        name = self._harness_names[idx]
        sel = self._selection_for(name)
        base = QueuedRun(harness=name, mode=sel.mode, target=self.core.cfg.target, levels=sel.levels)

        def _on_result(result: QueuedRun | None) -> None:
            if result is None:
                return
            self.run_worker(self._enqueue_and_start(result), exclusive=False)
        self.push_screen(CustomRunModal(base), _on_result)

    def action_reset_env(self) -> None:
        def _on_result(result: QueuedRun | None) -> None:
            if result is None:
                return
            self.run_worker(self._enqueue_and_start(result), exclusive=False)
        self.push_screen(ResetEnvModal(self.core.cfg), _on_result)


# Pops the whole kitty keyboard-protocol stack. Textual pushes the protocol
# (ESC[>25u) on start and pops one level (ESC[<u) on stop, but some terminals
# (Orca) and abrupt exits leave it pushed, so the shell afterwards prints
# keys as `27u`-style codes. Popping a deep count is harmless when the stack
# is already empty.
_KITTY_KEYBOARD_POP_ALL = "\x1b[<99u"


def reset_kitty_keyboard(*, opener: Callable[[str], object] | None = None,
                         stdout: object | None = None) -> None:
    """Write _KITTY_KEYBOARD_POP_ALL to the controlling terminal (/dev/tty),
    falling back to stdout only when it is a tty. Never raises."""
    opener = opener if opener is not None else (lambda path: open(path, "w"))
    stdout = stdout if stdout is not None else sys.stdout
    try:
        with opener("/dev/tty") as tty:
            tty.write(_KITTY_KEYBOARD_POP_ALL)
            tty.flush()
        return
    except OSError:
        pass
    try:
        if stdout.isatty():
            stdout.write(_KITTY_KEYBOARD_POP_ALL)
            stdout.flush()
    except Exception:  # sys.stdout may be None; this runs in a finally
        pass


def run_with_terminal_reset(run: Callable[[], object],
                            reset: Callable[[], None] = reset_kitty_keyboard) -> None:
    try:
        run()
    finally:
        reset()


def remint_exit_reminder(reminted: Mapping[str, tuple[str, str]],
                         cfg: "_smoke_identity.RunnerConfig") -> str | None:
    """D18: the stderr text for slots re-minted inside the runner, or None.
    The parent shell still holds those slots' old, revoked tokens; each line
    names the slot and the copy-ready login_command for the URL and client
    recorded at re-mint time (not the current target). Never a token."""
    if not reminted:
        return None
    lines = ["smoke-runner: these slots were re-minted in the runner, so your shell "
             "still holds their old, revoked tokens. Refresh each in the shell:"]
    for slot in sorted(reminted, key=_slot_sort_key):
        url, client_id = reminted[slot]
        lines.append(f"  {slot}: {_smoke_identity.login_command(slot, cfg, url, client_id)}")
    return "\n".join(lines) + "\n"


def main(app_factory: Callable[[], "SmokeRunnerApp"] | None = None,
         stderr=None, reset: Callable[[], None] = reset_kitty_keyboard) -> None:
    """Run the TUI under run_with_terminal_reset, then (in a finally, so a
    crash still reminds) print remint_exit_reminder to stderr after the
    terminal is restored. app.core.reminted is read at exit."""
    app = (app_factory or (lambda: SmokeRunnerApp(RunnerCore(local_results=default_local_results))))()
    try:
        run_with_terminal_reset(app.run, reset)
    finally:
        text = remint_exit_reminder(app.core.reminted, app.core.cfg)
        if text:
            out = stderr if stderr is not None else sys.stderr
            out.write(text)
            out.flush()


def headless_main(argv: Sequence[str], *, core: RunnerCore | None = None, out=None, err=None) -> int:
    """`smoke-runner.py --run HARNESS[:MODE] ...`: run the queue without the
    TUI and exit 0 only when every run PASSes (1 otherwise, 2 bad usage).
    Composition, queue planning and classification are the TUI's. A live
    run whose local twin isn't a fresh pass gets the local-first list as a
    warning on stderr, then runs anyway. No identity probes."""
    out = out if out is not None else sys.stdout
    err = err if err is not None else sys.stderr
    ap = argparse.ArgumentParser(prog="smoke-runner.py", description=(
        "Without arguments: the TUI. With --run: run those harnesses headless."))
    ap.add_argument("--run", action="append", required=True, metavar="HARNESS[:MODE]",
                    help="a registry harness, optionally with its mode (repeatable); without a mode, "
                         "the harness's mode for each --provider")
    ap.add_argument("--target", default=None, help=f"one of {', '.join(_smoke_registry.TARGETS)} "
                                                   "(default: config.toml's)")
    ap.add_argument("--provider", choices=["google", "microsoft", "both"], default=None,
                    help="for a --run without a mode (default: config.toml's)")
    ap.add_argument("--local-port-base", type=int, default=None,
                    help=f"the local target's --port-base (sets {_smoke_registry.LOCAL_PORT_BASE_VAR})")
    try:
        args = ap.parse_args(list(argv))
    except SystemExit as e:
        return 0 if e.code == 0 else 2
    core = core if core is not None else RunnerCore(probe=None, local_results=default_local_results)
    target = args.target or core.cfg.target
    if target not in _smoke_registry.TARGETS:
        print(f"error: unknown target {target!r}", file=err)
        return 2
    provider = args.provider or core.cfg.provider
    providers = ["google", "microsoft"] if provider == "both" else [provider]
    runs: list[QueuedRun] = []
    for spec in args.run:
        name, _, mode = spec.partition(":")
        harness = _smoke_registry.HARNESSES.get(name)
        if harness is None:
            print(f"error: unknown harness {name!r}", file=err)
            return 2
        modes = [mode] if mode else [_default_mode_for(harness, p).name for p in providers]
        for m in modes:
            if not any(x.name == m for x in harness.modes):
                print(f"error: {name} has no mode {m!r}", file=err)
                return 2
            run = QueuedRun(harness=name, mode=m, target=target)
            if run not in runs:
                runs.append(run)
    if args.local_port_base is not None:
        core.environ[_smoke_registry.LOCAL_PORT_BASE_VAR] = str(args.local_port_base)
    planned = plan_queue(runs, core.cfg)
    stale = core.stale_local_twins(planned)
    if stale:
        print("smoke-runner: warning: these live runs have no fresh local pass on this tree "
              "(running them anyway):", file=err)
        for s in stale:
            print(f"  {_run_label(s.run)}: {s.reason}", file=err)
    for run in planned:
        core.enqueue(run)
    ok = True

    def started(run: QueuedRun, log_path: Path | None) -> None:
        print(f"RUN  {_run_label(run)} on {run.target} — log {log_path}", file=out, flush=True)
    while core.queue:
        # Consecutive local runs drain as one local-smoke --parallel batch.
        for done in core.run_next_batch(on_start=started):
            label = f"{_run_label(done.queued)} on {done.queued.target}"
            if done.blocked_reason is not None:
                ok = False
                print(f"BLOCKED  {label} — {done.blocked_reason}", file=out, flush=True)
                continue
            status = done.outcome.status
            ok = ok and status == "PASS"
            print(f"{status}  {label} — {done.outcome.detail} ({done.duration_s:.0f}s, log {done.log_path})",
                  file=out, flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    if len(sys.argv) > 1:
        sys.exit(headless_main(sys.argv[1:]))
    main()
