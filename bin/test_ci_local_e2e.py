#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pyyaml", "httpx>=0.27"]
# ///
"""Cards C1 and Q4 (internal design notes, "CI
integration"): the local e2e jobs in .github/workflows/ci.yml, and
bin/test_*.py in CI.

Parses ci.yml and pins: three jobs, all advisory (no continue-on-error
hiding a red result), in the CI run the `merge` label dispatches
(bin/test_ci_merge_flow.py pins the triggers). `local-e2e-tier` picks the
tier from the PR's own diff and labels (bin/local-smoke.py --print-tier)
before anything is installed; `local-e2e` runs Core plus the Affected
harnesses (`--suite affected --base HEAD^1`, bin/local-suites.toml) on both
providers when the tier is Affected, or Core alone on Core and Full;
`local-e2e-full` runs `--suite full` as two parallel jobs split by provider
when the tier is Full (the `local-e2e:full` label, nothing else). Each
running job: the runtime conformance test with LOCAL_E2E_EGRESS_SANDBOX=none,
the fake-dump redaction test, failure uploads of the run's logs, summary and
fake dump, and the calendar-mocks deploy key loaded and unloaded only inside
release:strip markers. Every bin/test_*.py runs.

Holds on the scrubbed public tree too (no key steps, no Microsoft leg there).

Run: uv run bin/test_ci_local_e2e.py -q
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
CI = REPO / ".github" / "workflows" / "ci.yml"
TEXT = CI.read_text()
WF = yaml.safe_load(TEXT)
TIER_JOB = WF["jobs"].get("local-e2e-tier") or {}
CORE = WF["jobs"].get("local-e2e") or {}
FULL = WF["jobs"].get("local-e2e-full") or {}
RUNNERS = {"local-e2e": CORE, "local-e2e-full": FULL}
TIER_OUT = "needs.local-e2e-tier.outputs.tier"


def _steps(job):
    return job.get("steps", [])


def _step(job, pred):
    found = [s for s in _steps(job) if pred(s)]
    assert len(found) == 1, found
    return found[0]


def _index(job, step) -> int:
    return next(i for i, s in enumerate(_steps(job)) if s is step)


def test_the_jobs_exist_and_follow_the_tier():
    assert TIER_JOB and CORE and FULL, "ci.yml has local-e2e-tier, local-e2e and local-e2e-full"
    assert TIER_JOB["needs"] == "pr"
    for job in (CORE, FULL):
        assert job["needs"] == ["pr", "local-e2e-tier"]
    assert CORE["if"] == f"{TIER_OUT} != 'skip'"
    assert FULL["if"] == f"{TIER_OUT} == 'full'"


def test_the_jobs_are_advisory_and_never_hide_their_result():
    for job in (TIER_JOB, CORE, FULL):
        assert "continue-on-error" not in job
        assert [s.get("name") for s in _steps(job) if "continue-on-error" in s] == []


def test_superseded_runs_are_cancelled_by_the_workflows_group():
    assert WF["concurrency"]["cancel-in-progress"] is True
    for job in (TIER_JOB, CORE, FULL):
        assert "concurrency" not in job, "the existing workflow-level group covers it"


def test_the_tier_is_decided_first_from_the_prs_own_diff_and_labels():
    checkout = _step(TIER_JOB, lambda s: s.get("uses", "").startswith("actions/checkout@"))
    # The PR merge commit and its first parent (the base): the PR's own diff.
    assert checkout["with"]["fetch-depth"] == 2
    tier = _step(TIER_JOB, lambda s: s.get("id") == "tier")
    # --no-renames: a move out of worker/src lists the old path too, so it is never a Skip.
    assert "git diff --name-only --no-renames HEAD^1 HEAD" in tier["run"]
    assert "bin/local-smoke.py --print-tier" in tier["run"]
    # Labels reach the script through the environment, never spliced into the script.
    assert '--labels-json "$PR_LABELS"' in tier["run"]
    assert tier["env"]["PR_LABELS"] == "${{ needs.pr.outputs.labels }}"
    assert "${{" not in tier["run"]
    assert 'tier=' in tier["run"] and "$GITHUB_OUTPUT" in tier["run"]
    assert TIER_JOB["outputs"]["tier"] == "${{ steps.tier.outputs.tier }}"
    # Nothing heavier than uv runs there: a Skip PR installs nothing.
    assert all(s.get("uses", "").split("@")[0] in ("actions/checkout", "astral-sh/setup-uv")
               for s in _steps(TIER_JOB) if s is not tier)


def test_core_runs_core_plus_affected_on_an_affected_pr_or_core_alone_otherwise():
    checkout = _step(CORE, lambda s: s.get("uses", "").startswith("actions/checkout@"))
    assert checkout["with"]["fetch-depth"] == 2, "--base HEAD^1 needs the base commit"
    affected = _step(CORE, lambda s: "bin/local-smoke.py --suite affected" in s.get("run", ""))
    assert "--base HEAD^1" in affected["run"]
    assert affected["if"] == f"{TIER_OUT} == 'affected'"
    core = _step(CORE, lambda s: "bin/local-smoke.py --suite core" in s.get("run", ""))
    # Core, and Full (whose legs run the rest): an "everything" path without
    # the label is Core, and `--suite affected` would expand it to Full here.
    assert core["if"] == f"{TIER_OUT} != 'affected'"
    for s in (affected, core):
        assert "--provider both" in s["run"] and "--parallel 4" in s["run"]
        assert '--run-dir "$RUN_DIR"' in s["run"]


def _local_smoke_providers() -> list[str]:
    """bin/local-smoke.py's PROVIDERS in this tree (the public one has no
    Microsoft env block, so `--provider both` is Google alone there)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("local_smoke_ci", REPO / "bin" / "local-smoke.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["local_smoke_ci"] = mod
    spec.loader.exec_module(mod)
    return list(mod.PROVIDERS)


def test_full_runs_as_parallel_jobs_one_per_provider_this_tree_has():
    want = ["google"]
    assert FULL["strategy"]["matrix"]["provider"] == want == _local_smoke_providers()
    assert FULL["strategy"]["fail-fast"] is False, "one provider's failure must not cancel the other"
    # Core already ran on every provider in local-e2e: the legs run the rest.
    full = _step(FULL, lambda s: "bin/local-smoke.py --suite full-extra" in s.get("run", ""))
    # The matrix value reaches the script through the environment (no ${{ }} in run).
    assert full["env"]["PROVIDER"] == "${{ matrix.provider }}"
    assert '--provider "$PROVIDER"' in full["run"] and "--parallel 4" in full["run"]
    assert "${{" not in full["run"]
    assert '--run-dir "$RUN_DIR"' in full["run"]
    assert not any("--suite affected" in s.get("run", "") for s in _steps(FULL))


def test_full_runs_the_mutation_table_as_its_own_step_never_core():
    """Card Q3: the (quirk, harness, step) table runs on the Full legs as an
    invocation of its own (`--mutate`), after the Full suite and even when it
    went red: no suite run turns a quirk on, and Core never runs the table."""
    full = _step(FULL, lambda s: "bin/local-smoke.py --suite full-extra" in s.get("run", ""))
    mut = _step(FULL, lambda s: "bin/local-smoke.py --mutate" in s.get("run", ""))
    assert _index(FULL, mut) > _index(FULL, full)
    assert "failure()" in mut.get("if", "") and "cancelled()" not in mut.get("if", "")
    assert mut["env"]["PROVIDER"] == "${{ matrix.provider }}"
    assert '--provider "$PROVIDER"' in mut["run"] and "--parallel 4" in mut["run"] and "${{" not in mut["run"]
    assert '--run-dir "$RUN_DIR/mutate"' in mut["run"]
    up = _step(FULL, lambda s: s.get("uses", "").startswith("actions/upload-artifact@"))
    paths = [p.strip() for p in up["with"]["path"].splitlines() if p.strip()]
    for want in ("mutate/summary.json", "mutate/*/*.log", "mutate/*/fake-journal.json", "mutate/*/fake-state.json"):
        assert f"${{{{ env.RUN_DIR }}}}/{want}" in paths, want
    assert _index(FULL, up) > _index(FULL, mut)
    assert not any("--mutate" in s.get("run", "") or "--quirk" in s.get("run", "") for s in _steps(CORE))
    assert not any("--quirk" in s.get("run", "") for s in _steps(FULL))


@pytest.mark.parametrize("job_id", RUNNERS)
def test_node_22_and_uv(job_id):
    job = RUNNERS[job_id]
    node = _step(job, lambda s: s.get("uses", "").startswith("actions/setup-node@"))
    assert str(node["with"]["node-version"]) == "22"
    _step(job, lambda s: s.get("uses", "").startswith("astral-sh/setup-uv@"))


@pytest.mark.parametrize("job_id", RUNNERS)
def test_the_runtime_conformance_test_runs_without_the_macos_sandbox(job_id):
    conf = _step(RUNNERS[job_id], lambda s: "npm run test:local-conformance" in s.get("run", ""))
    assert conf["env"]["LOCAL_E2E_EGRESS_SANDBOX"] == "none"
    assert conf.get("working-directory") == "worker"


@pytest.mark.parametrize("job_id", RUNNERS)
def test_the_real_fake_redaction_test_runs_after_npm_ci_and_may_not_skip(job_id):
    """It needs worker/node_modules, which only these jobs install; with
    LOCAL_E2E_REQUIRE_FAKE=1 a missing fake fails it instead of skipping."""
    job = RUNNERS[job_id]
    step = _step(job, lambda s: "bin/test_local_smoke.py" in s.get("run", ""))
    assert step["run"].strip() == "uv run bin/test_local_smoke.py -q -k real_fake_dump"
    assert step["env"]["LOCAL_E2E_REQUIRE_FAKE"] == "1"
    npm = _step(job, lambda s: s.get("run", "").strip() == "npm ci")
    assert _index(job, step) > _index(job, npm)


@pytest.mark.parametrize("job_id", RUNNERS)
def test_failures_upload_logs_summary_and_the_fake_dump(job_id):
    job = RUNNERS[job_id]
    up = _step(job, lambda s: s.get("uses", "").startswith("actions/upload-artifact@"))
    assert "failure()" in up["if"]
    paths = [p.strip() for p in up["with"]["path"].splitlines() if p.strip()]
    for want in ("summary.json", "*/*.log", "*/fake-journal.json", "*/fake-state.json",
                 "*/state/worker-log.jsonl", "*/state/outbound.jsonl"):
        assert any(p.endswith(want) for p in paths), want
    assert all(p.startswith("${{ env.RUN_DIR }}/") for p in paths)
    assert job["env"]["RUN_DIR"] == "worker/.local-e2e/ci"
    # Artifact names are unique per run attempt, and per leg of the Full matrix.
    assert "${{ github.run_id }}-${{ github.run_attempt }}" in up["with"]["name"]
    if job is FULL:
        assert "${{ matrix.provider }}" in up["with"]["name"]


def test_the_deploy_key_is_only_ever_inside_strip_markers():
    # Built, not literal: a literal marker in this file would read as one to
    # scripts/release/sanitize.py.
    begin, end = ("release:strip-" + s for s in ("begin", "end"))
    inside = False
    for n, line in enumerate(TEXT.splitlines(), 1):
        if begin in line:
            assert not inside, f"line {n}: nested strip-begin"
            inside = True
        elif end in line:
            assert inside, f"line {n}: strip-end without begin"
            inside = False
        elif re.search(r"CALENDAR_MOCKS_DEPLOY_KEY|ssh-agent|ssh-add|deploy key", line):
            assert inside, f"line {n} outside the strip markers: {line.strip()}"
    assert not inside


@pytest.mark.parametrize("job_id", RUNNERS)
def test_the_key_is_loaded_before_npm_ci_and_unloaded_after(job_id):
    job = RUNNERS[job_id]
    npm = _step(job, lambda s: s.get("run", "").strip() == "npm ci")
    loads = [s for s in _steps(job) if "ssh-add" in s.get("run", "")]
    unloads = [s for s in _steps(job) if "ssh-agent -k" in s.get("run", "")]
    for s in loads:
        assert _index(job, s) < _index(job, npm)
    for s in unloads:
        assert _index(job, s) == _index(job, npm) + 1 and "always()" in s["if"]


def test_every_bin_test_runs_in_ci():
    runs = [s.get("run", "") for job in WF["jobs"].values() for s in job.get("steps", [])]
    loop = [r for r in runs if "bin/test_*.py" in r]
    assert len(loop) == 1
    assert 'uv run "$f"' in loop[0]
    # Every file, not the first failure: the loop records and fails at the end.
    assert "exit 1" in loop[0] and "failed=" in loop[0]


@pytest.mark.parametrize("path", sorted(REPO.glob("bin/test_*.py")), ids=lambda p: p.name)
def test_every_bin_test_actually_runs_under_uv_run(path):
    """`uv run bin/test_x.py` silently runs nothing without a __main__ guard."""
    guard = re.search(r'^if __name__ == "__main__":\n((?:[ \t]+.*\n?)+)', path.read_text(), re.M)
    assert guard, "no __main__ guard"
    assert re.search(r"pytest\b.*\.main\(", guard.group(1)), guard.group(1)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
