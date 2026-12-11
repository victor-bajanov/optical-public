#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pyyaml"]
# ///
"""Which runner each CI job runs on (.github/workflows/ci.yml).

The heavy jobs (the worker vitest suite and the local e2e tiers) run on the
runner the repo variable HEAVY_RUNNER names, falling back to GitHub's
ubuntu-latest when it is unset: the public tree, a fork, or an outage at the
third-party runner (clear the variable). The light jobs always run on
GitHub's runner. The worker job's lane count comes from the repo variable
CI_TEST_LANES, falling back to the script's `auto` (serial below 4 usable
cores), because a third-party "vCPU" may be a hyperthread: Ubicloud's
x64 standard-4 is two physical cores, where 4 lanes starve the
vitest-pool-workers keepalive.

Run: uv run bin/test_ci_runners.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
WF = yaml.safe_load((REPO / ".github" / "workflows" / "ci.yml").read_text())
JOBS = WF["jobs"]

HEAVY = {"worker", "local-e2e", "local-e2e-full"}
HEAVY_RUNS_ON = "${{ vars.HEAVY_RUNNER || 'ubuntu-latest' }}"
LANES = "${{ vars.CI_TEST_LANES || 'auto' }}"


def test_the_heavy_jobs_exist():
    assert HEAVY <= set(JOBS)


@pytest.mark.parametrize("job", sorted(HEAVY))
def test_heavy_jobs_run_on_the_heavy_runner_variable_falling_back_to_github(job):
    assert JOBS[job]["runs-on"] == HEAVY_RUNS_ON


@pytest.mark.parametrize("job", sorted(set(JOBS) - HEAVY))
def test_light_jobs_stay_on_github(job):
    assert JOBS[job]["runs-on"] == "ubuntu-latest"


def test_worker_lane_count_comes_from_the_repo_variable_falling_back_to_auto():
    step = next(s for s in JOBS["worker"]["steps"] if s.get("run") == "npm run test:ci")
    assert step.get("env", {}).get("CI_TEST_LANES") == LANES


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
