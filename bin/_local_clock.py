"""The harness side of the local stack's virtual clock (card K1, decision L10;
plan internal design notes, "S1 findings").

The local launcher (worker/local/launch.mjs) runs the worker and the fake at
a chosen instant (default: Tuesday 2026-11-10 10:00 in the scheduler tz) that
still ticks in real time. A harness takes "this week" from its own
`datetime.now()`, so its process has to be on the same clock. The
orchestrator (bin/local-smoke.py) does that WITHOUT editing any harness:

    ensure_time_machine()                      # once per machine and interpreter
    offset = fetch_offset_ms(origin)
    subprocess.run(uv_run_args("bin/regression-smoke.py", ...), env=child_env(offset))

`child_env` puts bin/local_clock_site/ on PYTHONPATH (its sitecustomize.py
starts time-machine at the offset) and sets LOCAL_E2E_CLOCK_OFFSET_MS and
LOCAL_E2E_CLOCK_TM_ROOT. Every descendant inherits all three, however it was
started: a harness's own plain `uv run` children (mu-smoke-login running
mint-token) included. time-machine is a compiled extension, so
`ensure_time_machine` installs it once per interpreter ABI under the root
(`<root>/<cache_tag>-<platform>`), and the hook adds the dir that matches
the interpreter it runs in. A Python that still can't load time-machine
(an interpreter nobody installed for) exits REFUSE_EXIT at start-up instead
of running on the wall clock; Python would otherwise swallow the error.

A local-only scenario jumps between steps (never during a request) with
`jump(origin, advance_ms=...)` or `jump(origin, instant=...)`: the launcher
moves the fake and then the worker, and this process shifts itself after.

Stdlib only, so any harness can import it.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Callable, MutableMapping, Mapping

OFFSET_ENV = "LOCAL_E2E_CLOCK_OFFSET_MS"
TM_ROOT_ENV = "LOCAL_E2E_CLOCK_TM_ROOT"
SITE_DIR = Path(__file__).resolve().parent / "local_clock_site"
# Durable and gitignored: an install serves every later campaign.
DEFAULT_TM_ROOT = Path(__file__).resolve().parent.parent / "worker" / ".local-e2e" / "time-machine"
# The version S1 verified (with CPython 3.12).
TIME_MACHINE = "time-machine==3.6.0"
CLOCK_PATH = "/__local/clock"
# What the site hook exits with when the offset is set and time-machine
# can't be loaded (EX_SOFTWARE).
REFUSE_EXIT = 70
# The interpreter's dir under the root; sitecustomize.py computes the same.
TM_KEY_CODE = "import sys, sysconfig; print(sys.implementation.cache_tag + '-' + sysconfig.get_platform())"

Runner = Callable[[list[str]], "tuple[int, str, str]"]

Http = Callable[[str, str, "object | None"], "tuple[int, object]"]


class LocalClockError(RuntimeError):
    """The launcher's clock couldn't be read or moved."""


def _http_json(method: str, url: str, body: object | None = None) -> tuple[int, object]:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Accept": "application/json", "Content-Type": "application/json", "User-Agent": "optical-local-e2e"})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read() or b"null")
    except urllib.error.HTTPError as err:
        raw = err.read()
        try:
            return err.code, json.loads(raw)
        except ValueError:
            return err.code, raw.decode(errors="replace")


def fetch_clock(origin: str, *, http: Http = _http_json) -> dict:
    """`GET <origin>/__local/clock`: the launcher's offset and whether the
    worker and the fake are on it. Fails closed on an error or a disagreement."""
    url = origin.rstrip("/") + CLOCK_PATH
    status, body = http("GET", url, None)
    if status != 200 or not isinstance(body, dict) or not isinstance(body.get("offset_ms"), int):
        raise LocalClockError(f"GET {url} answered {status}: {body!r} (is the local launcher running?)")
    if body.get("agree") is not True:
        raise LocalClockError(f"the local stack's clocks disagree: {body!r}")
    return body


def fetch_offset_ms(origin: str, *, http: Http = _http_json) -> int:
    return int(fetch_clock(origin, http=http)["offset_ms"])


def _run(cmd: list[str]) -> tuple[int, str, str]:
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def ensure_time_machine(root: Path = DEFAULT_TM_ROOT, *, python: str | None = None, run: Runner = _run) -> Path:
    """Installs time-machine for `python` (default: the interpreter `uv run`
    picks, `uv python find`) into `<root>/<cache_tag>-<platform>`, once; the
    site hook loads it from there in any process on that interpreter. The
    install lands in a scratch dir and is renamed into place, so concurrent
    campaigns never see a half-made one. Returns the dir."""
    root = Path(root)
    if python is None:
        rc, out, err = run(["uv", "python", "find"])
        if rc != 0 or not out.strip():
            raise LocalClockError(f"`uv python find` failed ({rc}): {err.strip()}")
        python = out.strip().splitlines()[-1]
    rc, out, err = run([python, "-c", TM_KEY_CODE])
    if rc != 0 or not out.strip():
        raise LocalClockError(f"couldn't read {python}'s ABI ({rc}): {err.strip()}")
    final = root / out.strip().splitlines()[-1]
    if (final / "time_machine" / "__init__.py").is_file():
        return final
    root.mkdir(parents=True, exist_ok=True)
    scratch = root / f".install-{os.getpid()}-{final.name}"
    shutil.rmtree(scratch, ignore_errors=True)
    rc, out, err = run(["uv", "pip", "install", "--quiet", "--target", str(scratch), "--python", python, TIME_MACHINE])
    if rc != 0:
        shutil.rmtree(scratch, ignore_errors=True)
        raise LocalClockError(f"installing {TIME_MACHINE} for {python} failed ({rc}): {err.strip()[-400:]}")
    try:
        os.rename(scratch, final)
    except OSError:
        # Another campaign got there first: theirs is complete, ours goes.
        shutil.rmtree(scratch, ignore_errors=True)
        if not (final / "time_machine" / "__init__.py").is_file():
            raise
    return final


def child_env(offset_ms: int, base: Mapping[str, str] | None = None, *, tm_root: Path = DEFAULT_TM_ROOT) -> dict[str, str]:
    """A copy of `base` (default os.environ) that starts a Python child, and
    every Python it starts in turn, on the virtual clock: the offset, the
    time-machine root, the site dir first on PYTHONPATH, and
    SMOKE_TARGET=local (the site hook refuses an offset without it)."""
    if not isinstance(offset_ms, int) or isinstance(offset_ms, bool):
        raise TypeError(f"offset_ms must be an int, got {offset_ms!r}")
    env = dict(os.environ if base is None else base)
    env[OFFSET_ENV] = str(offset_ms)
    env[TM_ROOT_ENV] = str(tm_root)
    # The site hook refuses an offset without it: the clock is local only.
    env["SMOKE_TARGET"] = "local"
    rest = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p and p != str(SITE_DIR)]
    env["PYTHONPATH"] = os.pathsep.join([str(SITE_DIR), *rest])
    return env


def uv_run_args(script: str | os.PathLike[str], *args: str) -> list[str]:
    """`uv run` for a harness left unedited. Plain: time-machine comes from
    the environment (child_env), which reaches the harness's own children
    too; a `--with` would reach one level only."""
    return ["uv", "run", str(script), *args]


def _this_process_coordinates():
    site = sys.modules.get("sitecustomize")
    return getattr(site, "COORDINATES", None)


_UNSET = object()


def jump(origin: str, *, advance_ms: int | None = None, instant: datetime | None = None, http: Http = _http_json,
         environ: MutableMapping[str, str] | None = None, coordinates=_UNSET) -> dict:
    """Jumps the local stack's clock (`POST /__local/clock`), then this process
    and its future children by the same amount. Exactly one of `advance_ms`
    (forward, >= 0) or `instant` (an aware datetime, earlier or later)."""
    if (advance_ms is None) == (instant is None):
        raise ValueError("give exactly one of advance_ms, instant")
    if advance_ms is not None:
        if not isinstance(advance_ms, int) or advance_ms < 0:
            raise ValueError(f"advance_ms must be an int >= 0, got {advance_ms!r}")
        body: dict = {"advanceMs": advance_ms}
    else:
        if instant.tzinfo is None or instant.utcoffset() is None:  # type: ignore[union-attr]
            raise ValueError("instant needs a zone (an aware datetime)")
        body = {"instant": instant.isoformat()}  # type: ignore[union-attr]
    env = os.environ if environ is None else environ
    coords = _this_process_coordinates() if coordinates is _UNSET else coordinates
    url = origin.rstrip("/") + CLOCK_PATH
    status, out = http("POST", url, body)
    if status != 200 or not isinstance(out, dict) or not isinstance(out.get("offset_ms"), int):
        raise LocalClockError(f"POST {url} {body} answered {status}: {out!r}")
    new_offset = int(out["offset_ms"])
    if OFFSET_ENV in env:
        old_offset = int(env[OFFSET_ENV])
        if coords is not None:
            coords.shift((new_offset - old_offset) / 1000.0)
        env[OFFSET_ENV] = str(new_offset)
    return out


def main(argv: list[str]) -> int:
    """`uv run bin/_local_clock.py --install [--python P] [--root DIR]`:
    installs time-machine for one interpreter (the site hook's refusal names
    this command). Prints the dir."""
    import argparse

    ap = argparse.ArgumentParser(prog="_local_clock.py", description=main.__doc__)
    ap.add_argument("--install", action="store_true", required=True)
    ap.add_argument("--python", default=None, help="interpreter (default: the one `uv python find` picks)")
    ap.add_argument("--root", type=Path, default=DEFAULT_TM_ROOT)
    args = ap.parse_args(argv)
    try:
        print(ensure_time_machine(args.root, python=args.python))
    except LocalClockError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
