"""Puts an UNCHANGED harness process, and every Python process it starts,
on the local stack's virtual clock (card K1, decision L10; plan
internal design notes, "S1 findings" 7).

bin/_local_clock.child_env() puts this directory on PYTHONPATH and sets
LOCAL_E2E_CLOCK_OFFSET_MS (virtual minus real time, ms) and
LOCAL_E2E_CLOCK_TM_ROOT. Python imports `sitecustomize` at start-up, before
the harness's own code, and time-machine then shifts time.time(),
datetime.now(), date.today() etc. by the offset while still ticking in real
time. time.monotonic and perf_counter stay real, so timeouts and sleeps
don't move. Without the offset this module does nothing.

Children inherit the variables, so a harness's own plain `uv run` children
(mu-smoke-login running mint-token) come here too. time-machine is a
compiled extension: bin/_local_clock.ensure_time_machine() installs it per
interpreter ABI under the root, and this hook adds the dir for the
interpreter it runs in (the key matches _local_clock.TM_KEY_CODE).

With the offset set and SMOKE_TARGET not "local", the process EXITS 70
before time-machine loads: the virtual clock is the local stack's only, and
an offset left in a shell must not shift a live run. child_env sets
SMOKE_TARGET=local.

With the offset set and time-machine not loadable, the process EXITS 70
before any harness code runs. Python prints and swallows an exception raised
here, which would leave this one process on the wall clock while the rest
of the run is on the virtual one.

A process jumps itself with COORDINATES.shift(seconds), which
bin/_local_clock.jump() does after the launcher has jumped.
"""

import os

COORDINATES = None

_raw = os.environ.get("LOCAL_E2E_CLOCK_OFFSET_MS")
if _raw and os.environ.get("SMOKE_TARGET") != "local":
    # The virtual clock is the local stack's. An offset left in a shell (a
    # kept-running stack's exports) must never put a live run on a shifted
    # clock, so refuse before time-machine loads or any harness code runs.
    import sys

    sys.stderr.write(
        f"local e2e: LOCAL_E2E_CLOCK_OFFSET_MS={_raw} is set but SMOKE_TARGET is "
        f"{os.environ.get('SMOKE_TARGET')!r}, not 'local': the virtual clock is only for the local stack.\n"
        "  for a live run, unset LOCAL_E2E_CLOCK_OFFSET_MS and LOCAL_E2E_CLOCK_TM_ROOT and drop\n"
        "  bin/local_clock_site from PYTHONPATH; for a local run, set SMOKE_TARGET=local.\n"
        "  refusing to run.\n"
    )
    sys.stderr.flush()
    os._exit(70)
if _raw:
    import sys
    import sysconfig
    import time as _time

    _root = os.environ.get("LOCAL_E2E_CLOCK_TM_ROOT", "")
    _dir = os.path.join(_root, sys.implementation.cache_tag + "-" + sysconfig.get_platform()) if _root else ""
    if _dir and os.path.isdir(_dir) and _dir not in sys.path:
        sys.path.insert(0, _dir)
    try:
        import time_machine

        COORDINATES = time_machine.travel(_time.time() + int(_raw) / 1000.0, tick=True).start()
        # time-machine starts ticking at the first READ, not at start():
        # read now, or the process lags the stack by however long its
        # imports take before the harness first asks the time (tens of ms,
        # more under CPU load), for its whole life, jumps included.
        _time.time()
    except BaseException as _err:  # noqa: BLE001 - anything short of the clock is a refusal
        sys.stderr.write(
            "local e2e: this process must run on the stack's virtual clock "
            f"(LOCAL_E2E_CLOCK_OFFSET_MS={_raw}) but can't start time-machine: {type(_err).__name__}: {_err}\n"
            f"  interpreter: {sys.executable} ({sys.implementation.cache_tag}-{sysconfig.get_platform()})\n"
            f"  looked in: {_dir or '(LOCAL_E2E_CLOCK_TM_ROOT unset)'}\n"
            f"  install it for this interpreter: uv run bin/_local_clock.py --install --python {sys.executable}\n"
            "  refusing to run on the wall clock.\n"
        )
        sys.stderr.flush()
        os._exit(70)
