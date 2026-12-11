#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pyyaml"]
# ///
"""worker/scripts/ci-test.sh (`npm run test:ci`): batches across lanes.

The workers pool runs one batch on about one core (`singleWorker`), so the
script runs its batches concurrently, one lane per core (CI_TEST_LANES,
default the core count capped at 4; 1 = serial, in place, as before). Each
lane is its own copy of worker/ (source copied, node_modules hardlinked or
cloned, the repo's other top-level entries linked beside it), because two
vitest processes in one tree corrupt .vite and .wrangler/tmp.

Drives the real script against a fake worker/ tree with a stub `npx` on PATH
that records each call's lane, arguments and timing, and pins: every batch
runs exactly once; a lane never runs two batches at once and lanes do run
concurrently; every batch starts without a .vite cache; a lane sees the
repo's siblings (bench/, schema/) but not .git; CI_TEST_SPLIT_DIRS splits a
directory into one chunk per lane and runs those first; a failing batch fails
the run, is named, and the rest still run; the lanes are removed afterwards.
The stub appends each record in one write, so lanes that finish together
can't interleave their lines.

Run: uv run bin/test_ci_test_lanes.py -q
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "worker" / "scripts" / "ci-test.sh"
CI = REPO / ".github" / "workflows" / "ci.yml"

DIRS = ["admin", "booking", "engine", "planning", "polls", "local-fake"]
TZ_FILES = [f"{n}.tzmatrix.test.ts" for n in ("alpha", "bravo", "charlie", "delta", "echo")]
TOP = ["a.test.ts", "b.test.ts"]

STUB = r"""#!/usr/bin/env bash
# Stub npx: records one JSON line per `npx vitest run ...` call.
start=$(python3 -c 'import time;print(time.time())')
vite=false; [ -e node_modules/.vite ] && vite=true
sib=false; [ -f ../schema/openapi.json ] && [ -f ../bench/marker ] && sib=true
git=false; [ -e ../.git ] && git=true
sleep "${STUB_SLEEP:-0.4}"
mkdir -p node_modules/.vite && touch node_modules/.vite/marker
end=$(python3 -c 'import time;print(time.time())')
# One os.write per record on an O_APPEND descriptor: lanes finish together,
# and print() can take two writes (PYTHONUNBUFFERED), which interleave.
${STUB_RECORDER:-python3} - "$start" "$end" "$PWD" "$vite" "$sib" "$git" "$@" <<'EOF'
import json, os, sys
s, e, cwd, vite, sib, git, *args = sys.argv[1:]
line = json.dumps({"start": float(s), "end": float(e), "cwd": cwd, "vite": vite == "true",
                   "siblings": sib == "true", "git": git == "true", "args": args}) + "\n"
fd = os.open(os.environ["STUB_LOG"], os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
os.write(fd, line.encode())
os.close(fd)
EOF
for a in "$@"; do [ -n "${STUB_FAIL:-}" ] && [ "$a" = "$STUB_FAIL" ] && { echo "stub: failing $a"; exit 1; }; done
echo "stub: ok $*"
"""


@pytest.fixture
def tree(tmp_path):
    repo = tmp_path / "repo"
    w = repo / "worker"
    for d in DIRS:
        (w / "test" / d).mkdir(parents=True)
        (w / "test" / d / f"{d}.test.ts").write_text("x" * (100 * (DIRS.index(d) + 1)))
    (w / "test" / "tz-matrix").mkdir()
    for f in TZ_FILES:
        (w / "test" / "tz-matrix" / f).write_text("tz")
    (w / "test" / "tz-matrix" / "zones.ts").write_text("helper")
    for f in TOP:
        (w / "test" / f).write_text("top")
    (w / "node_modules" / "pkg").mkdir(parents=True)
    (w / "node_modules" / "pkg" / "index.js").write_text("module.exports = 1")
    (w / "scripts").mkdir()
    shutil.copy(SCRIPT, w / "scripts" / "ci-test.sh")
    (repo / "schema").mkdir()
    (repo / "schema" / "openapi.json").write_text("{}")
    (repo / "bench").mkdir()
    (repo / "bench" / "marker").write_text("")
    (repo / ".git").mkdir()
    stub_dir = tmp_path / "stubbin"
    stub_dir.mkdir()
    (stub_dir / "npx").write_text(STUB)
    (stub_dir / "npx").chmod(0o755)
    return {"worker": w, "log": tmp_path / "calls.jsonl", "path": f"{stub_dir}{os.pathsep}{os.environ['PATH']}"}


def run(tree, lanes, **env):
    e = {**os.environ, "PATH": tree["path"], "STUB_LOG": str(tree["log"]), "CI_TEST_LANES": str(lanes)}
    e.update({k: str(v) for k, v in env.items()})
    p = subprocess.run(["bash", "scripts/ci-test.sh"], cwd=tree["worker"], env=e,
                       capture_output=True, text=True, timeout=120)
    calls = [json.loads(l) for l in tree["log"].read_text().splitlines()] if tree["log"].exists() else []
    for c in calls:
        assert c["args"][:2] == ["vitest", "run"], c
        c["targets"] = c["args"][2:]
    return p, calls


def expected_targets():
    """Every test file or directory the run must cover, as the script names them."""
    return sorted([f"test/{d}/" for d in DIRS] + [f"test/tz-matrix/{f}" for f in TZ_FILES]
                  + [f"test/{f}" for f in TOP])


def covered(calls):
    """Targets run, with a whole tz-matrix directory expanded to its files."""
    out = []
    for c in calls:
        for t in c["targets"]:
            out += [f"test/tz-matrix/{f}" for f in TZ_FILES] if t == "test/tz-matrix/" else [t]
    return sorted(out)


def overlaps(a, b):
    return a["start"] < b["end"] and b["start"] < a["end"]


def test_serial_is_todays_behaviour_in_place(tree):
    p, calls = run(tree, 1)
    assert p.returncode == 0, p.stdout + p.stderr
    assert covered(calls) == expected_targets()
    assert {c["cwd"] for c in calls} == {str(tree["worker"])}
    assert ["test/tz-matrix/"] in [c["targets"] for c in calls], "lanes=1 keeps the directory whole"
    assert not any(overlaps(a, b) for i, a in enumerate(calls) for b in calls[i + 1:])


@pytest.mark.parametrize("lanes", [2, 3])
def test_lanes_run_every_test_exactly_once(tree, lanes):
    p, calls = run(tree, lanes)
    assert p.returncode == 0, p.stdout + p.stderr
    assert covered(calls) == expected_targets()


@pytest.mark.skipif(not shutil.which("strace"), reason="needs strace (Linux)")
def test_stub_records_stay_whole_when_lanes_finish_together(tree):
    """Lanes start together and the stub sleeps a fixed time, so two lanes'
    records land on STUB_LOG within microseconds. With PYTHONUNBUFFERED set
    (as in the agent containers), print() wrote a record as two write()s,
    JSON then newline, and two lanes interleaved into one unparseable line:
    the intermittent failure of test_lanes_run_every_test_exactly_once[3].
    strace stretches every write by 0.3 s here, so a record that takes more
    than one write is always split by the other lane's."""
    slow = "strace -qq -f -o /dev/null -e trace=write -e inject=write:delay_exit=300000 python3"
    p, calls = run(tree, 2, STUB_RECORDER=slow, PYTHONUNBUFFERED="1")
    assert p.returncode == 0, p.stdout + p.stderr
    assert covered(calls) == expected_targets()


def test_lanes_never_share_a_tree_and_run_concurrently(tree):
    p, calls = run(tree, 2)
    assert p.returncode == 0, p.stdout + p.stderr
    cwds = {c["cwd"] for c in calls}
    assert len(cwds) == 2
    assert str(tree["worker"]) not in cwds, "a lane must not run in the source tree"
    for cwd in cwds:
        mine = [c for c in calls if c["cwd"] == cwd]
        assert not any(overlaps(a, b) for i, a in enumerate(mine) for b in mine[i + 1:]), cwd
    assert any(overlaps(a, b) for a in calls for b in calls if a["cwd"] != b["cwd"])


@pytest.mark.parametrize("lanes", [1, 2])
def test_every_batch_starts_without_a_vite_cache(tree, lanes):
    (tree["worker"] / "node_modules" / ".vite").mkdir()
    p, calls = run(tree, lanes)
    assert p.returncode == 0, p.stdout + p.stderr
    assert calls and not any(c["vite"] for c in calls)


def test_lanes_see_the_repo_siblings_but_not_git(tree):
    p, calls = run(tree, 2)
    assert p.returncode == 0, p.stdout + p.stderr
    assert all(c["siblings"] for c in calls)
    assert not any(c["git"] for c in calls)


def test_split_dir_gets_one_chunk_per_lane_and_runs_first(tree):
    p, calls = run(tree, 2, STUB_SLEEP=0.3)
    assert p.returncode == 0, p.stdout + p.stderr
    tz = [c for c in calls if any(t.startswith("test/tz-matrix/") for t in c["targets"])]
    assert len(tz) == 2
    assert all(t.endswith(".test.ts") for c in tz for t in c["targets"]), "zones.ts is a helper, not a test"
    first_two = sorted(calls, key=lambda c: c["start"])[:2]
    assert first_two == sorted(tz, key=lambda c: c["start"])


def test_split_can_be_turned_off(tree):
    p, calls = run(tree, 2, CI_TEST_SPLIT_DIRS="")
    assert p.returncode == 0, p.stdout + p.stderr
    assert ["test/tz-matrix/"] in [c["targets"] for c in calls]


@pytest.mark.parametrize("lanes", [1, 2])
def test_a_failing_batch_fails_the_run_and_the_rest_still_run(tree, lanes):
    p, calls = run(tree, lanes, STUB_FAIL="test/booking/")
    assert p.returncode == 1
    assert covered(calls) == expected_targets()
    assert "batch failed: test/booking/" in p.stdout
    assert "FAILED batches (1)" in p.stdout


def test_batch_output_is_grouped_whole(tree):
    p, _ = run(tree, 2)
    lines = p.stdout.splitlines()
    groups = [i for i, l in enumerate(lines) if l.startswith("::group::")]
    ends = [i for i, l in enumerate(lines) if l == "::endgroup::"]
    assert len(groups) == len(ends) > 0, p.stdout
    for g, e in zip(groups, ends):
        assert g < e and not any(l.startswith("::group::") for l in lines[g + 1:e]), p.stdout


RACY_MKDIR = r"""#!/usr/bin/env bash
# A mkdir that checks, then creates without failing on EEXIST: the race a
# non-GNU mkdir can have (CI's Ubuntu 26.04 runner printed two batches' groups
# interleaved). The script's exclusion must not depend on mkdir's atomicity.
for a in "$@"; do case "$a" in -*) ;; *) t="$a" ;; esac; done
[ -e "$t" ] && { echo "mkdir: $t: File exists" >&2; exit 1; }
sleep 0.2
exec /bin/mkdir -p "$@"
"""


def test_exclusion_does_not_rely_on_mkdir_being_atomic(tree):
    shim = Path(tree["path"].split(os.pathsep)[0]) / "mkdir"
    shim.write_text(RACY_MKDIR)
    shim.chmod(0o755)
    p, calls = run(tree, 2, STUB_SLEEP=0.3)
    assert p.returncode == 0, p.stdout + p.stderr
    assert covered(calls) == expected_targets(), "a batch was claimed by two lanes"
    lines = p.stdout.splitlines()
    groups = [i for i, l in enumerate(lines) if l.startswith("::group::")]
    ends = [i for i, l in enumerate(lines) if l == "::endgroup::"]
    assert len(groups) == len(ends) > 0, p.stdout
    for g, e in zip(groups, ends):
        assert g < e and not any(l.startswith("::group::") for l in lines[g + 1:e]), p.stdout


def test_lanes_are_removed_afterwards(tree):
    p, calls = run(tree, 2)
    assert p.returncode == 0, p.stdout + p.stderr
    assert not (tree["worker"] / ".ci-lanes").exists()
    assert not any(Path(c["cwd"]).exists() for c in calls)


def default_lanes(usable: int) -> int:
    """Below 4 usable cores, serial: on a 2-vCPU GitHub runner two lanes took
    the test step from 19.4 to 15.9 min and starved vitest-pool-workers'
    keepalive ("Network connection lost", run #528). From 4, one per core,
    capped at 4."""
    return 1 if usable < 4 else min(usable, 4)


def test_default_lane_count_is_serial_below_four_cores_then_one_per_core_capped_at_four(tree):
    e = {k: v for k, v in os.environ.items() if k != "CI_TEST_LANES"}
    e.update(PATH=tree["path"], STUB_LOG=str(tree["log"]), STUB_SLEEP="0")
    p = subprocess.run(["bash", "scripts/ci-test.sh"], cwd=tree["worker"], env=e,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout + p.stderr
    usable = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
    assert f"lanes: {default_lanes(usable)} " in p.stdout


def test_core_count_survives_a_minimal_path(tree):
    """The release's promote.py runs the public tree's checks with a minimal
    PATH (/usr/local/bin:/usr/bin:/bin). macOS has no nproc and keeps sysctl in
    /usr/sbin, so a bare `sysctl` there fell back to 1 core and the lane count
    disagreed with the machine (v1.4.0's first promote failed on it)."""
    stub_dir = tree["path"].split(os.pathsep)[0]
    e = {k: v for k, v in os.environ.items() if k != "CI_TEST_LANES"}
    e.update(PATH=os.pathsep.join([stub_dir, "/usr/local/bin", "/usr/bin", "/bin"]),
             STUB_LOG=str(tree["log"]), STUB_SLEEP="0")
    p = subprocess.run(["bash", "scripts/ci-test.sh"], cwd=tree["worker"], env=e,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout + p.stderr
    usable = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
    assert f"(cores: {usable}, " in p.stdout


@pytest.mark.skipif(not shutil.which("taskset"), reason="needs taskset (Linux)")
@pytest.mark.parametrize("cpus", [1, 2, 3, 4, 6])
def test_default_lane_count_by_usable_cores(tree, cpus):
    if cpus > len(os.sched_getaffinity(0)):
        pytest.skip(f"needs {cpus} CPUs")
    e = {k: v for k, v in os.environ.items() if k != "CI_TEST_LANES"}
    e.update(PATH=tree["path"], STUB_LOG=str(tree["log"]), STUB_SLEEP="0")
    mask = ",".join(str(c) for c in sorted(os.sched_getaffinity(0))[:cpus])
    p = subprocess.run(["taskset", "-c", mask, "bash", "scripts/ci-test.sh"], cwd=tree["worker"], env=e,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout + p.stderr
    assert f"lanes: {default_lanes(cpus)} " in p.stdout


def test_an_explicit_lane_count_still_applies_below_four_cores(tree):
    """CI_TEST_LANES overrides the default, e.g. 2 on a 2-core machine."""
    p, calls = run(tree, 2)
    assert p.returncode == 0, p.stdout + p.stderr
    assert "lanes: 2 " in p.stdout


@pytest.mark.skipif(not shutil.which("taskset"), reason="needs taskset (Linux)")
def test_default_lane_count_respects_the_cpus_this_process_may_use(tree):
    """A cgroup or affinity limit (taskset, a container) is the core count."""
    e = {k: v for k, v in os.environ.items() if k != "CI_TEST_LANES"}
    e.update(PATH=tree["path"], STUB_LOG=str(tree["log"]), STUB_SLEEP="0")
    p = subprocess.run(["taskset", "-c", "0", "bash", "scripts/ci-test.sh"], cwd=tree["worker"], env=e,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stdout + p.stderr
    assert "lanes: 1 " in p.stdout


def test_lane_dir_is_git_ignored():
    ignore = (REPO / "worker" / ".gitignore").read_text().splitlines()
    assert ".ci-lanes/" in ignore


def test_ci_runs_the_batched_script_without_pinning_one_lane():
    wf = yaml.safe_load(CI.read_text())
    steps = wf["jobs"]["worker"]["steps"]
    step = next(s for s in steps if s.get("run") == "npm run test:ci")
    assert str(step.get("env", {}).get("CI_TEST_LANES", "auto")) != "1"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
