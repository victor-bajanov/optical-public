#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "pyyaml"]
# ///
"""The merge-label CI flow (.github/workflows/ci.yml, merge-label.yml,
scrub-check.yml).

A push to a PR runs only the `scrub` leak guard. Adding the `merge` label
dispatches CI (merge-label.yml -> `workflow_dispatch` on the PR's head
branch, so no job in ci.yml is ever skipped by a label filter: a skipped job
would report a passing required check on untested code). CI resolves the PR,
tests its merge commit, and a final `merge` job merges with a merge commit
pinned to the tested head (`--match-head-commit`), or removes the label and
comments naming what failed. There is no post-merge run on main.

Run: uv run bin/test_ci_merge_flow.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
WFD = REPO / ".github" / "workflows"


def _load(name: str) -> dict:
    path = WFD / name
    assert path.exists(), f"{name} exists"
    return yaml.safe_load(path.read_text())


def _on(wf: dict) -> dict:
    # `on:` parses as True under YAML 1.1.
    return wf.get("on") or wf.get(True)


CI = _load("ci.yml")
JOBS = CI["jobs"]
REQUIRED_NAMES = {"worker typecheck + tests", "solver contract (TS↔Pydantic)", "solver unit tests"}


def _job_by_name(name: str) -> tuple[str, dict]:
    found = [(k, j) for k, j in JOBS.items() if j.get("name") == name]
    assert len(found) == 1, name
    return found[0]


def _runs(job: dict) -> str:
    return "\n".join(s.get("run", "") for s in job.get("steps", []))


# --- triggers -----------------------------------------------------------------

def test_ci_runs_only_on_workflow_dispatch_with_a_pr_number():
    on = _on(CI)
    assert set(on) == {"workflow_dispatch"}, "no pull_request, no push to main"
    pr = on["workflow_dispatch"]["inputs"]["pr"]
    assert pr["required"] is True and pr["type"] == "number"


def test_ci_cancels_a_superseded_run_for_the_same_pr():
    conc = CI["concurrency"]
    assert "inputs.pr" in conc["group"]
    assert conc["cancel-in-progress"] is True


def test_merge_label_dispatches_ci_on_the_prs_head_branch():
    wf = _load("merge-label.yml")
    on = _on(wf)
    assert set(on) == {"pull_request"}
    assert on["pull_request"]["types"] == ["labeled"]
    (job,) = wf["jobs"].values()
    assert job["if"] == "github.event.label.name == 'merge'"
    assert job["permissions"] == {"actions": "write"}
    run = _runs(job)
    # The head branch: the dispatched run's checks attach to the PR's head commit.
    assert 'gh workflow run ci.yml --ref "$HEAD_REF" -f pr="$PR"' in run
    env = job["steps"][-1]["env"]
    assert env["HEAD_REF"] == "${{ github.event.pull_request.head.ref }}"
    assert env["PR"] == "${{ github.event.pull_request.number }}"
    assert not any(s.get("uses", "").startswith("actions/checkout@") for s in job["steps"])
    # Its name is no required check's, so a skip on another label hides nothing.
    assert job.get("name", "") not in REQUIRED_NAMES | {"scrub"}


def test_scrub_runs_on_every_pr_push_and_cancels_superseded_runs():
    if not (WFD / "scrub-check.yml").exists():
        pytest.skip("the public tree ships no scrub-check.yml")
    wf = _load("scrub-check.yml")
    assert set(_on(wf)) == {"pull_request"}
    conc = wf["concurrency"]
    assert "github.event.pull_request.number" in conc["group"]
    assert conc["cancel-in-progress"] is True


# --- the resolve job ------------------------------------------------------------

def test_every_job_waits_for_the_resolved_pr():
    for jid, job in JOBS.items():
        if jid == "pr":
            continue
        needs = job["needs"] if isinstance(job["needs"], list) else [job["needs"]]
        # Directly: needs.pr.outputs is read only through a direct need.
        assert "pr" in needs, jid
    # The required checks keep their names (ruleset "main").
    for name in REQUIRED_NAMES:
        _job_by_name(name)


def test_pr_job_pins_the_tested_head_and_merge_commit():
    pr = JOBS["pr"]
    assert pr["permissions"] == {"contents": "read", "pull-requests": "read"}
    outs = pr["outputs"]
    for k in ("head_sha", "test_sha", "labels"):
        assert k in outs, k
    run = _runs(pr)
    # The dispatch must be on the PR's head, or the checks land on another commit.
    assert '"$GITHUB_SHA" != "$head_sha"' in run
    # The merge commit's second parent is the head we record.
    assert "parents" in run and "merge_commit_sha" in run
    assert not any(s.get("uses", "").startswith("actions/checkout@") for s in pr["steps"])


def test_code_jobs_check_out_the_resolved_merge_commit():
    for jid, job in JOBS.items():
        for s in job.get("steps", []):
            if s.get("uses", "").startswith("actions/checkout@"):
                assert s["with"]["ref"] == "${{ needs.pr.outputs.test_sha }}", jid


# --- the full tier needs its label ----------------------------------------------

def test_the_tier_reads_the_resolved_prs_labels():
    tier = next(s for s in JOBS["local-e2e-tier"]["steps"] if s.get("id") == "tier")
    assert tier["env"]["PR_LABELS"] == "${{ needs.pr.outputs.labels }}"


# --- the merge job --------------------------------------------------------------

MERGE = JOBS.get("merge") or {}


def test_merge_waits_for_every_job_and_runs_unless_cancelled():
    assert MERGE, "ci.yml has a merge job"
    others = set(JOBS) - {"merge"}
    assert set(MERGE["needs"]) == others
    # Not always(): a run cancelled by a relabel must not strip the new run's label.
    assert MERGE["if"] == "${{ !cancelled() }}"


def test_merge_has_write_scope_and_runs_no_repo_code():
    assert MERGE["permissions"] == {"contents": "write", "pull-requests": "write", "statuses": "write"}
    assert not any(s.get("uses") for s in MERGE["steps"]), "no checkout, no actions"


def test_merge_is_a_merge_commit_pinned_to_the_tested_head():
    run = _runs(MERGE)
    assert 'gh pr merge "$PR" --merge --match-head-commit "$HEAD_SHA"' in run
    env = {k: v for s in MERGE["steps"] for k, v in (s.get("env") or {}).items()}
    assert env["HEAD_SHA"] == "${{ needs.pr.outputs.head_sha }}"
    assert env["PR"] == "${{ inputs.pr }}"
    assert env["NEEDS"] == "${{ toJSON(needs) }}"
    assert env["GH_TOKEN"] == "${{ github.token }}"


def test_any_failed_or_cancelled_job_blocks_the_merge_advisory_included():
    run = _runs(MERGE)
    # Every need counts: success and skipped pass, anything else blocks.
    assert '"success"' in run and '"skipped"' in run
    # The jobs that must actually have run.
    for jid in ("pr", "worker", "solver-contract", "solver", "harness-tests", "local-e2e-tier"):
        assert jid in run, jid


def test_a_failure_removes_the_label_and_comments():
    run = _runs(MERGE)
    assert "issues/$PR/labels/merge" in run and "-X DELETE" in run
    assert "issues/$PR/comments" in run
    assert "head moved" in run


# --- the merge script, run against a stub gh -----------------------------------

ALL_GREEN = {j: "success" for j in ("pr", "worker", "solver-contract", "solver", "harness-tests",
                                     "local-e2e-tier", "local-e2e")} | {"local-e2e-full": "skipped"}
SHA = "a" * 40


def _run_merge(tmp_path, results: dict, head_now: str = SHA, merge_ok: bool = True):
    """Runs the merge job's script with `gh` stubbed: it logs every call and
    answers the head lookup with `head_now`."""
    import json
    import os
    import shutil
    import subprocess
    if not shutil.which("jq"):
        pytest.skip("jq not installed")
    log = tmp_path / "gh.log"
    stub = tmp_path / "gh"
    stub.write_text(
        "#!/bin/sh\n"
        f'printf "%s\\n" "$*" >> {log}\n'
        f'case "$*" in *"--jq .head.sha"*) echo {head_now};; esac\n'
        f'case "$1" in pr) exit {0 if merge_ok else 1};; esac\n'
    )
    stub.chmod(0o755)
    step = MERGE["steps"][-1]
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "GH_REPO": "o/r", "PR": "7",
           "HEAD_SHA": SHA, "MERGE_RETRY_DELAY": "0", "RUN_URL": "https://example.invalid/run",
           "NEEDS": json.dumps({k: {"result": v, "outputs": {}} for k, v in results.items()})}
    p = subprocess.run(["bash", "-e", "-c", step["run"]], env=env, capture_output=True, text=True)
    calls = log.read_text().splitlines() if log.exists() else []
    return p.returncode, calls


def test_script_merges_when_every_job_passed_or_was_skipped_by_its_tier(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN | {"local-e2e": "skipped"})
    assert rc == 0, calls
    assert f"pr merge 7 --merge --match-head-commit {SHA}" in calls
    assert not any("comments" in c or "DELETE" in c for c in calls)


@pytest.mark.parametrize("job,result", [
    ("worker", "failure"), ("local-e2e", "failure"), ("local-e2e-full", "failure"),
    ("local-e2e-full", "cancelled"), ("solver", "skipped"), ("local-e2e-tier", "skipped"),
])
def test_script_unlabels_and_names_the_failed_job(tmp_path, job, result):
    rc, calls = _run_merge(tmp_path, ALL_GREEN | {job: result})
    assert rc == 1
    assert not any(c.startswith("pr merge") for c in calls)
    assert "api -X DELETE repos/o/r/issues/7/labels/merge" in calls
    comment = next(c for c in calls if "issues/7/comments" in c)
    assert f"{job} ({result})" in comment
    # Only the failed job is named.
    others = [j for j in ALL_GREEN if j != job and not (j == "local-e2e" and job == "local-e2e-tier")]
    assert not any(f"{j} (" in comment for j in others), comment


def _status_calls(calls):
    return [c for c in calls if f"repos/o/r/statuses/{SHA}" in c]


def test_script_posts_the_required_checks_as_statuses_before_merging(tmp_path):
    # A dispatched run's check runs aren't linked to the PR, so the ruleset
    # never counts them; commit statuses on the tested head are counted.
    rc, calls = _run_merge(tmp_path, ALL_GREEN)
    assert rc == 0, calls
    posted = _status_calls(calls)
    for name in REQUIRED_NAMES:
        assert any("state=success" in c and f"context={name}" in c and "target_url=https://example.invalid/run" in c
                   for c in posted), (name, posted)
    assert len(posted) == len(REQUIRED_NAMES)
    merge_at = next(i for i, c in enumerate(calls) if c.startswith("pr merge"))
    assert max(calls.index(c) for c in posted) < merge_at


def test_script_posts_no_status_when_a_job_failed(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN | {"worker": "failure"})
    assert rc == 1
    assert not _status_calls(calls)


def test_script_posts_no_status_on_a_moved_head(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN, head_now="b" * 40)
    assert rc == 1
    assert not _status_calls(calls)


def test_script_retries_a_refused_merge_once(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN, merge_ok=False)
    assert rc == 1
    assert sum(c.startswith("pr merge") for c in calls) == 2


def test_script_never_merges_a_moved_head(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN, head_now="b" * 40)
    assert rc == 1
    assert not any(c.startswith("pr merge") for c in calls)
    assert any("head moved" in c for c in calls if "comments" in c)


def test_script_unlabels_when_github_refuses_the_merge(tmp_path):
    rc, calls = _run_merge(tmp_path, ALL_GREEN, merge_ok=False)
    assert rc == 1
    assert any("gh pr merge refused" in c for c in calls if "comments" in c)
    assert "api -X DELETE repos/o/r/issues/7/labels/merge" in calls


# --- the resolve script, run against a stub gh ---------------------------------

def _run_resolve(tmp_path, *, head=SHA, dispatched=SHA, mergeable="true", parents=None, state="open"):
    import json
    import os
    import shutil
    import subprocess
    if not shutil.which("jq"):
        pytest.skip("jq not installed")
    parents = parents if parents is not None else f"{'c' * 40} {head}"
    pull = {"state": state, "head": {"sha": head}, "mergeable": json.loads(mergeable),
            "merge_commit_sha": "m" * 40, "labels": [{"name": "merge"}, {"name": "local-e2e:full"}]}
    (tmp_path / "pull.json").write_text(json.dumps(pull))
    stub = tmp_path / "gh"
    stub.write_text(
        "#!/bin/sh\n"
        f'case "$*" in *commits/*) echo "{parents}";; *pulls/*) cat {tmp_path / "pull.json"};; esac\n'
    )
    (tmp_path / "sleep").write_text("#!/bin/sh\nexit 0\n")
    for f in ("gh", "sleep"):
        (tmp_path / f).chmod(0o755)
    out = tmp_path / "out"
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "GH_REPO": "o/r", "PR": "7",
           "GITHUB_SHA": dispatched, "GITHUB_OUTPUT": str(out)}
    p = subprocess.run(["bash", "-e", "-c", JOBS["pr"]["steps"][-1]["run"]], env=env,
                       capture_output=True, text=True)
    outputs = dict(l.split("=", 1) for l in out.read_text().splitlines()) if out.exists() else {}
    return p.returncode, outputs, p.stdout + p.stderr


def test_resolve_outputs_the_head_merge_commit_and_labels(tmp_path):
    rc, outs, log = _run_resolve(tmp_path)
    assert rc == 0, log
    assert outs == {"head_sha": SHA, "test_sha": "m" * 40, "labels": '["merge","local-e2e:full"]'}


@pytest.mark.parametrize("kw,why", [
    ({"dispatched": "d" * 40}, "dispatch with --ref"),
    ({"mergeable": "false"}, "conflicts"),
    ({"state": "closed"}, "is closed"),
    # GitHub's merge commit is of an older head: never test it as this one.
    ({"parents": f"{'c' * 40} {'e' * 40}"}, "no merge commit"),
    ({"mergeable": "null"}, "no merge commit"),
])
def test_resolve_refuses_what_it_cannot_pin(tmp_path, kw, why):
    rc, outs, log = _run_resolve(tmp_path, **kw)
    assert rc == 1 and outs == {}
    assert why in log


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
