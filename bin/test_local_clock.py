#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest"]
# ///
"""Card K1 (internal design notes, decision L10, "S1
findings" 7): `bin/_local_clock.py` puts a harness process on the local
stack's virtual clock. The orchestrator (bin/local-smoke.py, card H4) reads
the launcher's offset, then runs each harness under time-machine with
`child_env(offset)` and `uv_run_args(...)`, so an unchanged harness's
`datetime.now()` matches the worker's. A local-only scenario jumps with
`jump(...)`, which moves the stack and then its own process.

The launcher is a stub `http` callable here; the subprocess rows run real
Python under a plain `uv run`, with time-machine installed once per session
into a temporary root (from uv's cache, so a cold cache downloads it once;
nothing else touches the network).

Run: uv run bin/test_local_clock.py -q
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
sys.path.insert(0, str(BIN))

import _local_clock as lc  # noqa: E402

ORIGIN = "http://127.0.0.1:19000"
DAY_MS = 86_400_000


class StubLauncher:
    """Answers GET/POST /__local/clock like worker/local/launch.mjs."""

    def __init__(self, offset_ms: int = -7 * DAY_MS, *, agree: bool = True, status: int = 200) -> None:
        self.offset_ms = offset_ms
        self.agree = agree
        self.status = status
        self.calls: list[tuple[str, str, object]] = []

    def __call__(self, method: str, url: str, body: object | None = None) -> tuple[int, object]:
        self.calls.append((method, url, body))
        if self.status != 200:
            return self.status, {"error": "invalid_clock", "message": "nope"}
        if method == "POST":
            previous = self.offset_ms
            if "advanceMs" in body:  # type: ignore[operator]
                self.offset_ms += body["advanceMs"]  # type: ignore[index]
            else:
                instant = datetime.fromisoformat(body["instant"])  # type: ignore[index]
                self.offset_ms = int(instant.timestamp() * 1000) - int(time.time() * 1000)
            return 200, {"offset_ms": self.offset_ms, "previous_offset_ms": previous}
        return 200, {"offset_ms": self.offset_ms, "agree": self.agree, "worker_offset_ms": self.offset_ms, "fake_offset_ms": self.offset_ms}


class Coordinates:
    def __init__(self) -> None:
        self.shifts: list[float] = []

    def shift(self, delta: float) -> None:
        self.shifts.append(delta)


def test_fetch_offset_reads_the_launchers_clock_and_refuses_disagreeing_clocks() -> None:
    stub = StubLauncher()
    assert lc.fetch_offset_ms(ORIGIN, http=stub) == -7 * DAY_MS
    assert stub.calls == [("GET", f"{ORIGIN}/__local/clock", None)]
    with pytest.raises(lc.LocalClockError, match="disagree"):
        lc.fetch_offset_ms(ORIGIN, http=StubLauncher(agree=False))
    with pytest.raises(lc.LocalClockError, match="500"):
        lc.fetch_offset_ms(ORIGIN, http=StubLauncher(status=500))


@pytest.fixture(scope="session")
def tm_root(tmp_path_factory) -> Path:
    """A time-machine root for this machine's default uv interpreter, installed
    once (from uv's cache) the way bin/local-smoke.py does per campaign."""
    root = tmp_path_factory.mktemp("tm-root")
    lc.ensure_time_machine(root)
    return root


def test_child_env_carries_the_offset_and_the_site_dir_without_touching_the_base() -> None:
    base = {"PATH": "/usr/bin", "PYTHONPATH": "/somewhere"}
    env = lc.child_env(-3600_000, base)
    assert env[lc.OFFSET_ENV] == "-3600000"
    # Where every descendant interpreter finds its own time-machine build.
    assert env[lc.TM_ROOT_ENV] == str(lc.DEFAULT_TM_ROOT)
    assert lc.child_env(0, {}, tm_root=Path("/x/tm"))[lc.TM_ROOT_ENV] == "/x/tm"
    assert env["PYTHONPATH"].split(os.pathsep) == [str(lc.SITE_DIR), "/somewhere"]
    assert env["PATH"] == "/usr/bin"
    assert base == {"PATH": "/usr/bin", "PYTHONPATH": "/somewhere"}
    # Idempotent: a nested child doesn't stack the site dir.
    assert lc.child_env(5, env)["PYTHONPATH"].split(os.pathsep) == [str(lc.SITE_DIR), "/somewhere"]
    assert lc.child_env(0, {})["PYTHONPATH"] == str(lc.SITE_DIR)
    with pytest.raises(TypeError):
        lc.child_env("5", {})  # type: ignore[arg-type]
    assert (lc.SITE_DIR / "sitecustomize.py").is_file()


def test_uv_run_args_are_plain_uv_run_because_the_clock_rides_the_environment() -> None:
    # A `--with` reaches one level only; a harness's own `uv run` children
    # would run without time-machine. The environment reaches them all.
    assert lc.uv_run_args("bin/regression-smoke.py", "--quick") == ["uv", "run", "bin/regression-smoke.py", "--quick"]
    assert lc.TIME_MACHINE == "time-machine==3.6.0"


class FakeRunner:
    """Answers `uv python find`, the interpreter's key probe and `uv pip install`."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def __call__(self, cmd: list[str]) -> tuple[int, str, str]:
        self.calls.append(cmd)
        if cmd[:3] == ["uv", "python", "find"]:
            return 0, "/py/bin/python3.12\n", ""
        if cmd[0] == "/py/bin/python3.12":
            return 0, "cpython-312-macosx-11.0-arm64\n", ""
        if cmd[:3] == ["uv", "pip", "install"]:
            target = Path(cmd[cmd.index("--target") + 1])
            (target / "time_machine").mkdir(parents=True)
            (target / "time_machine" / "__init__.py").write_text("")
            return 0, "", ""
        raise AssertionError(cmd)


def test_ensure_time_machine_installs_once_per_interpreter_into_its_own_dir(tmp_path) -> None:
    run = FakeRunner()
    d = lc.ensure_time_machine(tmp_path, run=run)
    assert d == tmp_path / "cpython-312-macosx-11.0-arm64"
    assert (d / "time_machine" / "__init__.py").is_file()
    (install,) = [c for c in run.calls if c[:3] == ["uv", "pip", "install"]]
    assert install[-1] == lc.TIME_MACHINE and install[install.index("--python") + 1] == "/py/bin/python3.12"
    # Installed into a scratch dir and renamed, so two campaigns never see a half-made one.
    assert Path(install[install.index("--target") + 1]).parent == tmp_path
    assert lc.ensure_time_machine(tmp_path, run=run) == d
    assert len([c for c in run.calls if c[:3] == ["uv", "pip", "install"]]) == 1, "idempotent"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["cpython-312-macosx-11.0-arm64"]


def test_ensure_time_machine_fails_loudly_when_it_cant_install(tmp_path) -> None:
    def run(cmd):
        if cmd[:3] == ["uv", "pip", "install"]:
            return 2, "", "no network"
        return FakeRunner()(cmd)
    with pytest.raises(lc.LocalClockError, match="no network"):
        lc.ensure_time_machine(tmp_path, run=run)
    assert list(tmp_path.iterdir()) == []


def test_jump_forward_moves_the_stack_then_this_process_and_its_future_children() -> None:
    stub = StubLauncher(offset_ms=0)
    environ = {lc.OFFSET_ENV: "0"}
    coords = Coordinates()
    out = lc.jump(ORIGIN, advance_ms=DAY_MS, http=stub, environ=environ, coordinates=coords)
    assert stub.calls == [("POST", f"{ORIGIN}/__local/clock", {"advanceMs": DAY_MS})]
    assert out["offset_ms"] == DAY_MS
    assert coords.shifts == [86_400.0]
    assert environ[lc.OFFSET_ENV] == str(DAY_MS)


def test_jump_to_an_instant_sends_a_zoned_iso_string_and_shifts_by_the_difference() -> None:
    stub = StubLauncher(offset_ms=DAY_MS)
    environ = {lc.OFFSET_ENV: str(DAY_MS)}
    coords = Coordinates()
    target = datetime(2026, 11, 10, 23, 0, tzinfo=timezone.utc)
    lc.jump(ORIGIN, instant=target, http=stub, environ=environ, coordinates=coords)
    assert stub.calls[0][2] == {"instant": "2026-11-10T23:00:00+00:00"}
    assert len(coords.shifts) == 1
    assert coords.shifts[0] == pytest.approx((stub.offset_ms - DAY_MS) / 1000)
    with pytest.raises(ValueError, match="zone"):
        lc.jump(ORIGIN, instant=datetime(2026, 11, 10, 10, 0), http=stub, environ=environ, coordinates=coords)


def test_jump_takes_exactly_one_target_and_fails_closed_on_a_refusal() -> None:
    stub = StubLauncher()
    for kwargs in ({}, {"advance_ms": 1, "instant": datetime.now(timezone.utc)}, {"advance_ms": -1}):
        with pytest.raises(ValueError):
            lc.jump(ORIGIN, http=stub, environ={}, coordinates=Coordinates(), **kwargs)
    assert stub.calls == []
    environ = {lc.OFFSET_ENV: "0"}
    coords = Coordinates()
    with pytest.raises(lc.LocalClockError, match="400"):
        lc.jump(ORIGIN, advance_ms=5, http=StubLauncher(status=400), environ=environ, coordinates=coords)
    assert coords.shifts == []
    assert environ[lc.OFFSET_ENV] == "0"


def test_jump_in_a_process_not_on_the_clock_moves_only_the_stack() -> None:
    stub = StubLauncher(offset_ms=0)
    environ: dict[str, str] = {}
    lc.jump(ORIGIN, advance_ms=1000, http=stub, environ=environ, coordinates=None)
    assert environ == {}


def test_the_refusal_names_a_command_that_installs_for_that_interpreter(tmp_path) -> None:
    env = {k: v for k, v in os.environ.items() if k not in (lc.OFFSET_ENV, lc.TM_ROOT_ENV)}
    py = subprocess.run(["uv", "python", "find"], capture_output=True, text=True, check=True).stdout.strip()
    r = subprocess.run(["uv", "run", str(BIN / "_local_clock.py"), "--install", "--python", py, "--root", str(tmp_path)],
                       env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    (d,) = list(tmp_path.iterdir())
    assert (d / "time_machine" / "__init__.py").is_file()
    assert r.stdout.strip() == str(d)


def _child(code: str, env: dict[str, str]) -> subprocess.CompletedProcess:
    return subprocess.run(lc.uv_run_args("python", "-c", code), env=env, capture_output=True, text=True, cwd=BIN, timeout=120)


def _run_child(code: str, env: dict[str, str]) -> str:
    r = _child(code, env)
    assert r.returncode == 0, r.stderr
    assert "Error in sitecustomize" not in r.stderr, r.stderr
    return r.stdout.strip()


def test_a_grandchild_started_with_plain_uv_run_is_on_the_virtual_clock_too(tmp_path, tm_root) -> None:
    """T8: mu-smoke-login runs mint-token with a plain `uv run`. Every
    descendant of a local harness reads the stack's time, not the wall's."""
    offset = -7 * DAY_MS
    code = ("import subprocess, sys; "
            "r = subprocess.run(['uv', 'run', 'python', '-c', 'import time; print(time.time())'], capture_output=True, text=True); "
            "sys.stderr.write(r.stderr); print(r.returncode); print(r.stdout.strip())")
    before = time.time()
    out = _run_child(code, lc.child_env(offset, os.environ, tm_root=tm_root))
    after = time.time()
    rc, t = out.splitlines()
    assert rc == "0"
    assert before + offset / 1000 - 2 <= float(t) <= after + offset / 1000 + 2, (t, before)


def test_a_python_that_cant_load_time_machine_refuses_rather_than_run_on_wall_time(tmp_path) -> None:
    """Python swallows an exception in sitecustomize; the hook must not."""
    empty = tmp_path / "no-time-machine-here"
    empty.mkdir()
    for env in (lc.child_env(-DAY_MS, os.environ, tm_root=empty),
                {k: v for k, v in lc.child_env(-DAY_MS, os.environ).items() if k != lc.TM_ROOT_ENV}):
        r = _child("print('ran on the wall clock')", env)
        assert r.returncode == lc.REFUSE_EXIT, (r.returncode, r.stderr)
        assert "ran on the wall clock" not in r.stdout
        assert "time-machine" in r.stderr and "virtual clock" in r.stderr, r.stderr


def test_an_unchanged_child_process_reads_the_virtual_clock_and_keeps_real_monotonic_time(tm_root) -> None:
    offset = -7 * DAY_MS - 1234
    code = ("import time, datetime; print(time.time()); print(datetime.datetime.now(datetime.timezone.utc).timestamp()); "
            "print(datetime.date.today().isoformat()); print(time.monotonic())")
    before, before_mono = time.time(), time.monotonic()
    out = _run_child(code, lc.child_env(offset, os.environ, tm_root=tm_root))
    after, after_mono = time.time(), time.monotonic()
    t, dt_now, today, mono = out.splitlines()
    for v in (float(t), float(dt_now)):
        assert before + offset / 1000 - 2 <= v <= after + offset / 1000 + 2, (v, before)
    assert today == datetime.fromtimestamp(float(t)).date().isoformat()
    # The monotonic clock is system-wide and NOT shifted: the child's reading
    # falls inside the parent's real interval (a shift would put it 7 days off).
    assert before_mono <= float(mono) <= after_mono, (before_mono, mono, after_mono)


def test_the_child_clock_ticks_from_start_up_not_from_its_first_read(tm_root) -> None:
    """time-machine's ticking clock counts real time from the FIRST read,
    not from `travel(...).start()`. The hook fixes the destination at
    start-up, so a child whose first read comes late (slow imports under CPU
    load) would lag the stack by that gap for its whole life, jumps
    included, and a `since` it took could fall before mail the fake had
    already stamped (LS6 NUDGE-ONCE). The child sleeps before its first
    read: it must still read real time plus the offset."""
    offset = -7 * DAY_MS
    pause = 1.5
    code = f"import time; time.sleep({pause}); print(time.time())"
    before = time.time()
    t = float(_run_child(code, lc.child_env(offset, os.environ, tm_root=tm_root)))
    after = time.time()
    assert before + offset / 1000 + pause <= t <= after + offset / 1000, (
        f"the child's clock lags by {before + offset / 1000 + pause - t:.3f}s")


def test_the_site_hook_is_inert_without_the_offset_and_a_child_can_shift_itself(tm_root) -> None:
    env = lc.child_env(0, os.environ, tm_root=tm_root)
    del env[lc.OFFSET_ENV]
    out = _run_child("import time, sitecustomize; print(time.time()); print(sitecustomize.COORDINATES)", env)
    t, coords = out.splitlines()
    assert abs(float(t) - time.time()) < 5
    assert coords == "None"
    shifted = _run_child(
        "import time, sitecustomize; t0 = time.time(); sitecustomize.COORDINATES.shift(3600); print(time.time() - t0)",
        lc.child_env(0, os.environ, tm_root=tm_root),
    )
    assert 3599 < float(shifted) < 3605


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))


def test_child_env_always_targets_the_local_stack() -> None:
    """The virtual clock is the local stack's: a child on it is a local run,
    whatever the base said."""
    assert lc.child_env(0, {"SMOKE_TARGET": "dev"})["SMOKE_TARGET"] == "local"
    assert lc.child_env(0, {})["SMOKE_TARGET"] == "local"


def test_a_child_on_the_clock_but_not_targeting_local_refuses_before_running(tm_root) -> None:
    """A leftover offset in a shell must never put a LIVE run on a shifted
    clock: with the offset set and SMOKE_TARGET not "local" the hook exits
    before time-machine loads or any harness code runs."""
    for target in ("", "dev", None):
        env = lc.child_env(-DAY_MS, os.environ, tm_root=tm_root)
        if target is None:
            del env["SMOKE_TARGET"]
        else:
            env["SMOKE_TARGET"] = target
        r = _child("print('ran')", env)
        assert r.returncode == lc.REFUSE_EXIT, (target, r.returncode, r.stderr)
        assert "ran" not in r.stdout
        assert lc.OFFSET_ENV in r.stderr and "SMOKE_TARGET" in r.stderr, r.stderr
