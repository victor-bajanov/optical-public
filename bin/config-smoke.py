#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27", "tzdata>=2024.1"]
# ///
"""Live smoke for per-user cost-curve & weights customisation
(internal design notes). Runs against any non-prod env with
either provider's bearer — the resolve lands on whichever calendar the
bearer belongs to; nothing here is provider-specific.

Exercises the full GET/PATCH/DELETE contract for `/v1/contexts` and
`/v1/weights` end to end against a deployed dev environment, structured like
bin/booking-smoke.py / bin/poll-smoke.py: PEP 723 + uv, _smoke_lib's bearer
client, secrets injected externally (never `op` inside this script):

    op run --env-file=.env -- uv run bin/config-smoke.py > /tmp/config-smoke.out 2>&1

Flow (Card E of the plan; tightened by the 2026-11-07 assertion audit C1-C3):
  STARTUP  reset every context + the weights (asserted) and delete any
      leftover `[cfgsmoke]` task.
  C1  GET /v1/contexts baseline — 5 contexts, all source:"default"; each
      body is kept as the baseline.
  C2  GET /v1/weights baseline — source:"default"; the six weights kept.
  R0  Seed one `[cfgsmoke]` deep 60-min task (earliest_start = the window
      start of a local week 3+ weeks out) and POST /v1/resolve -> 200, the
      task placed, GET /v1/plans/{hash} body.weights == the C2 baseline.
  C3  PATCH /v1/contexts/deep with an extreme (but valid) fit_curve + caps;
      the response is the full snapshot (patch over C1's deep body).
  C3b PATCH /v1/contexts/admin {max_minutes_per_day: 300} (partial) — the
      response is C1's admin body with that one field changed, custom.
  C4  PATCH /v1/weights with an extreme churn_per_15min_moved value; the
      response is C2's weights with churn changed, custom.
  C5  GET /v1/contexts — deep and admin custom with their full snapshots
      (compared as one dict); the other three default with C1's bodies.
  C6  GET /v1/weights — custom, C2's dict with churn changed.
  C7  POST /v1/resolve over the same week -> 200 (a 422 is a FAIL); the
      plan body's weights carry churn 777, and the deep hour moved to an
      earlier local time of day (or, if it could not, body.objective's fit
      component changed).
  C7b The same resolve with weights_override {churn: 5} -> plan weights
      churn 5 (override beats the custom row).
  C7c DELETE /v1/weights echoes source:"default" with C2's weights; the
      next resolve's plan body carries the C2 weights.
  C7d PATCH deep with values equal to C1's defaults -> still source:custom
      (writing defaults is not a reset).
  N1-N7  Negative probes, each 400 with its exact code: a fractional weight
      (validation_failed — the solver types every weight int =
      Field(ge=0)), an out-of-order fit_curve (invalid_fit_curve), an empty
      PATCH on each route (empty_update), an unknown key on each route
      (validation_failed), a zero cap (validation_failed).
  C8  Cleanup (finally): delete the task + plans (verified: task 404, GET
      /v1/plans lists none), DELETE every context + the weights — each
      DELETE response must echo source:"default" with the baseline.
  C9  GET both again — all five contexts default with C1's bodies, the
      weights default with C2's dict.

Validation values are integers throughout (worker/src/handlers/contexts.ts,
worker/src/handlers/weights.ts): weights/penalties are non-negative INTEGERS
— the solver types every weight/penalty `int = Field(ge=0)`, so `12.5` 400s
but `12` (or `12.0` from a JSON client, which decodes to the int 12) is fine.
This corrects the plan doc's original "number >= 0" wording (fixed
2026-08-18 after a Card C review blocker).

CLEANUP ALWAYS RUNS, BUT IS BEST-EFFORT: DELETE of every context row and
DELETE /v1/weights run in a `finally` block so a failed assertion mid-run
still triggers a reset attempt, and every individual DELETE is itself
exception-guarded (a transport failure during cleanup must not replace an
in-flight AssertionError from the main flow — see reset_config). Both
endpoints are idempotent (a DELETE on an already-default row is still 200).
The run ALSO resets at startup (in case a previous run crashed before
reaching its own cleanup, or a human customised something by hand /
dev-ui), covering all five contexts, not just the one this harness writes —
so a residual "admin" or "meeting" customisation from outside this harness
can't fail C1's all-default baseline assertion.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL
Optional:
  A_CLIENT_ID (default "smoke-cli")

No D1 access is used or required: unlike bin/booking-smoke.py / bin/poll-
smoke.py, every resource this harness touches (contexts, weights, the seeded
task, its plans) has a real DELETE endpoint, so cleanup never needs a direct
database write. The seeded task's title prefix `[cfgsmoke]` is the literal
bin/reset-smoke-env.py sweeps.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
assert_dev_url = _smoke_lib.assert_dev_url
req = _smoke_lib.req
_safe_json = _smoke_lib.safe_json_body

# The 5 known contexts (worker/src/db/context-config.ts KNOWN_CONTEXTS).
# Hardcoded here rather than imported: this is a standalone Python script
# with no access to the worker's TS module graph.
CONTEXTS_TO_RESET = ("deep", "admin", "physical", "family", "meeting")

# The extreme-but-valid test fixtures. Values are deliberately far from the
# migration-seeded defaults (deep: 12:00-16:00-17:00 / 240 / 90 / 25 / 25;
# churn_per_15min_moved: 10 — see worker/test/handlers/contexts.test.ts and
# weights.test.ts) so a merge bug (e.g. reading the wrong owner's row, or the
# wholesale-fallback regression the plan's Card A guards against) can't hide
# behind a coincidental match.
EXTREME_DEEP_CURVE = {"peak_start": "00:00", "peak_end": "00:15", "falloff_end": "23:45"}
EXTREME_DEEP_CAPS = {
    "max_minutes_per_day": 480,
    "max_contiguous_minutes": 480,
    "over_daily_cap_penalty_per_15min": 999,
    "over_streak_cap_penalty_per_15min": 999,
}
EXTREME_CHURN = 777
# C7b: a per-resolve weights_override wins over the stored custom row.
OVERRIDE_CHURN = 5
# C3b: a partial PATCH on a second context (the snapshot-merge check).
ADMIN_PARTIAL_PATCH = {"max_minutes_per_day": 300}

TITLE_PREFIX = "[cfgsmoke]"  # bin/reset-smoke-env.py HARNESS_TITLE_PREFIXES needs this literal too
EXTERNAL_ID_PREFIX = "cfgsmoke-"


@dataclass(frozen=True)
class NegativeProbe:
    label: str
    route: str
    body: dict
    status: int
    expected_error: str


# Codes from worker/src/handlers/contexts.ts and weights.ts: an empty body is
# the handlers' own empty_update; anything the strict request schema rejects
# (unknown key, a non-positive cap, a fractional weight) is the default hook's
# validation_failed; an out-of-order curve is invalid_fit_curve.
NEGATIVE_PROBES = (
    NegativeProbe("N1", "/v1/weights", {"churn_per_15min_moved": 2.5}, 400, "validation_failed"),
    NegativeProbe("N2", "/v1/contexts/deep",
                  {"fit_curve": {"peak_start": "12:00", "peak_end": "11:00", "falloff_end": "15:00"}},
                  400, "invalid_fit_curve"),
    NegativeProbe("N3", "/v1/contexts/deep", {}, 400, "empty_update"),
    NegativeProbe("N4", "/v1/weights", {}, 400, "empty_update"),
    NegativeProbe("N5", "/v1/weights", {"not_a_weight": 1}, 400, "validation_failed"),
    NegativeProbe("N6", "/v1/contexts/deep", {"not_a_field": 1}, 400, "validation_failed"),
    NegativeProbe("N7", "/v1/contexts/deep", {"max_minutes_per_day": 0}, 400, "validation_failed"),
)


# =============================================================================
# Pure logic (bin/test_config_smoke.py)
# =============================================================================


def expected_snapshot(baseline: dict, patch: dict) -> dict:
    """What a PATCH must store: the partial body over the effective config,
    as a complete snapshot (saveContextConfig). fit_curve is atomic, so a
    shallow overlay is exact."""
    return {**baseline, **patch}


def with_weight(weights: dict, key: str, value: int) -> dict:
    return {**weights, key: value}


def contexts_by_name(contexts: list[dict]) -> dict[str, dict]:
    return {c.get("context"): c for c in contexts}


def context_mismatches(entry: dict, source: str, body: dict) -> list[str]:
    """Messages for each way `entry` differs from (source, body)."""
    out = []
    name = entry.get("context")
    if entry.get("source") != source:
        out.append(f"{name}: source {entry.get('source')!r} != {source!r}")
    if entry.get("body") != body:
        out.append(f"{name}: body {_trunc(entry.get('body'))} != {_trunc(body)}")
    return out


def contexts_back_at_baseline(contexts: list[dict], baseline: dict[str, dict]) -> list[str]:
    """Every baseline context is present, source "default", body == C1's."""
    by = contexts_by_name(contexts)
    out = []
    for name, body in baseline.items():
        if name not in by:
            out.append(f"{name}: missing from the response")
            continue
        out.extend(context_mismatches(by[name], "default", body))
    return out


def weights_mismatches(body: dict, source: str, weights: dict) -> list[str]:
    """Messages for each way a /v1/weights response differs from
    (source, weights); the six weights compare as one dict."""
    out = []
    if body.get("source") != source:
        out.append(f"weights: source {body.get('source')!r} != {source!r}")
    if body.get("weights") != weights:
        out.append(f"weights: {_trunc(body.get('weights'))} != {_trunc(weights)}")
    return out


def effective_weights_ok(plan_body: dict, expected: dict) -> bool:
    """The stored plan body's weights (the effective set the solver ran
    with, weights_override merged) equal `expected`, all six keys."""
    weights = plan_body.get("weights")
    return isinstance(weights, dict) and weights == expected


def _parse_instant(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def local_start_minute(chunk: dict, tz: str) -> int:
    s = _parse_instant(chunk["start"]).astimezone(ZoneInfo(tz))
    return s.hour * 60 + s.minute


def chunk_moved_earlier(before: list[dict], after: list[dict], tz: str) -> bool:
    """The earliest chunk's local time of day in `tz` is strictly earlier
    after than before. The extreme curve peaks at 00:00 and falls off all
    day, so a curve that took effect pulls the deep hour to the start of
    business hours; the default deep curve peaks 12:00-16:00."""
    if not before or not after:
        return False
    return min(local_start_minute(c, tz) for c in after) < min(local_start_minute(c, tz) for c in before)


def fit_component(plan_body: dict):
    obj = plan_body.get("objective")
    comps = obj.get("components") if isinstance(obj, dict) else None
    return comps.get("fit") if isinstance(comps, dict) else None


def deep_task_body(run_id: str, earliest_start: str) -> dict:
    return {
        "title": f"{TITLE_PREFIX} deep hour",
        "context": "deep",
        "priority": 70,
        "duration_minutes": 60,
        "earliest_start": earliest_start,
        "deadline": None,
        "preferred_windows": [],
        "dependencies": [],
        "pinned_at": None,
        "source": {"kind": "mcp", "external_id": f"{EXTERNAL_ID_PREFIX}{run_id}"},
        "status": "pending",
    }


def is_cfgsmoke_task(task: dict) -> bool:
    title = task.get("title")
    if isinstance(title, str) and title.startswith(TITLE_PREFIX):
        return True
    src = task.get("source")
    ext = src.get("external_id") if isinstance(src, dict) else None
    return isinstance(ext, str) and ext.startswith(EXTERNAL_ID_PREFIX)


def task_placement_problem(resolve_body: dict, task_id: str) -> str | None:
    """None when `task_id` has a chunk in the schedule and is not dropped."""
    for d in resolve_body.get("dropped") or []:
        if d.get("task_id") == task_id:
            return f"task {task_id} dropped ({d.get('reason')})"
    if not any(c.get("task_id") == task_id for c in resolve_body.get("schedule") or []):
        return f"task {task_id} not placed"
    return None


def task_chunks(resolve_body: dict, task_id: str) -> list[dict]:
    return [c for c in resolve_body.get("schedule") or [] if c.get("task_id") == task_id]


def listed_plan_hashes(plans_body: dict, hashes: set[str]) -> set[str]:
    """The subset of `hashes` GET /v1/plans still lists."""
    return {p.get("plan_hash") for p in plans_body.get("plans") or []} & set(hashes)


def local_week_window(monday: date, tz: str) -> tuple[str, str]:
    """[local Mon 00:00, next local Mon 00:00) in `tz`, as UTC ISO-Z."""
    zone = ZoneInfo(tz)
    nxt = monday + timedelta(days=7)
    start = datetime(monday.year, monday.month, monday.day, tzinfo=zone)
    end = datetime(nxt.year, nxt.month, nxt.day, tzinfo=zone)
    fmt = "%Y-%m-%dT%H:%M:%SZ"
    return start.astimezone(timezone.utc).strftime(fmt), end.astimezone(timezone.utc).strftime(fmt)


def _trunc(obj) -> str:
    """Caps an interpolated response body/payload at 400 chars for failure
    messages. A 422 resolve response can carry a full unsat core — the exact
    "overflow terminal/pipe buffers" failure mode bin/regression-smoke.py's
    module docstring warns about — and this harness's own output is meant to
    stay modest (redirected to a file, per house convention)."""
    return repr(obj)[:400]


def get_contexts(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("GET", "/v1/contexts")
    return r.status_code, _safe_json(r)


def patch_context(sched: SchedulerClient, context: str, body: dict) -> tuple[int, dict]:
    r = sched.request("PATCH", f"/v1/contexts/{context}", json=body)
    return r.status_code, _safe_json(r)


def delete_context(sched: SchedulerClient, context: str) -> tuple[int, dict]:
    r = sched.request("DELETE", f"/v1/contexts/{context}")
    return r.status_code, _safe_json(r)


def get_weights(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("GET", "/v1/weights")
    return r.status_code, _safe_json(r)


def patch_weights(sched: SchedulerClient, body: dict) -> tuple[int, dict]:
    r = sched.request("PATCH", "/v1/weights", json=body)
    return r.status_code, _safe_json(r)


def delete_weights(sched: SchedulerClient) -> tuple[int, dict]:
    r = sched.request("DELETE", "/v1/weights")
    return r.status_code, _safe_json(r)


def patch_raw(sched: SchedulerClient, route: str, body: dict) -> tuple[int, dict]:
    r = sched.request("PATCH", route, json=body)
    return r.status_code, _safe_json(r)


def post_resolve(sched: SchedulerClient, window: tuple[str, str],
                 weights_override: dict | None = None) -> tuple[int, dict]:
    body: dict = {"window_start": window[0], "window_end": window[1]}
    if weights_override is not None:
        body["weights_override"] = weights_override
    r = sched.request("POST", "/v1/resolve", json=body)
    status, out = r.status_code, _safe_json(r)
    if status == 502:
        # A single retry tolerates a cold solver.
        print(f"NOTE — resolve 502 (cold solver?): {_trunc(out)} — retrying once")
        r = sched.request("POST", "/v1/resolve", json=body)
        status, out = r.status_code, _safe_json(r)
    return status, out


def get_plan_body(sched: SchedulerClient, label: str, plan_hash: str) -> dict:
    r = sched.request("GET", f"/v1/plans/{plan_hash}")
    out = _safe_json(r)
    assert r.status_code == 200, f"{label}: GET /v1/plans/{plan_hash}: {r.status_code} {_trunc(out)}"
    body = out.get("body")
    assert isinstance(body, dict), f"{label}: plan {plan_hash} has no body: {_trunc(out)}"
    return body


def resolve_seeded(sched: SchedulerClient, label: str, window: tuple[str, str], task_id: str,
                   plan_hashes: set[str], weights_override: dict | None = None) -> tuple[dict, dict]:
    """POST /v1/resolve -> 200 (a 422 is a FAIL: one free-floating hour in a
    week 3+ weeks out is always feasible), the seeded task placed, and the
    stored plan body. Returns (resolve body, plan body)."""
    status, body = post_resolve(sched, window, weights_override)
    assert status == 200, f"{label}: POST /v1/resolve {window}: expected 200, got {status} {_trunc(body)}"
    plan_hash = body.get("plan_hash")
    assert isinstance(plan_hash, str) and plan_hash, f"{label}: no plan_hash in {_trunc(body)}"
    plan_hashes.add(plan_hash)
    problem = task_placement_problem(body, task_id)
    assert problem is None, f"{label}: {problem} (dropped={_trunc(body.get('dropped'))})"
    return body, get_plan_body(sched, label, plan_hash)


def check_plan_weights(label: str, plan_body: dict, expected: dict) -> None:
    assert effective_weights_ok(plan_body, expected), (
        f"{label}: plan body weights {_trunc(plan_body.get('weights'))} != expected {_trunc(expected)}"
    )


def sweep_leftover_tasks(sched: SchedulerClient) -> int:
    """Delete cfgsmoke tasks a crashed earlier run left behind."""
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    n = 0
    for t in r.json().get("tasks", []):
        if is_cfgsmoke_task(t) and isinstance(t.get("id"), str):
            dr = sched.request("DELETE", f"/v1/tasks/{t['id']}")
            assert dr.status_code in (200, 204, 404), (
                f"STARTUP: DELETE leftover task {t['id']}: {dr.status_code} {_trunc(_safe_json(dr))}"
            )
            n += 1
    return n


def cleanup_fixtures(sched: SchedulerClient, task_ids: list[str], plan_hashes: set[str]) -> bool:
    """Delete this run's task and plans, then VERIFY: each task GETs 404 and
    GET /v1/plans lists none of the run's hashes. Never raises (it runs in
    a finally and must not mask the main flow's AssertionError)."""
    ok = True
    for tid in task_ids:
        try:
            r = sched.request("DELETE", f"/v1/tasks/{tid}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/tasks/{tid} returned {r.status_code}", file=sys.stderr)
                ok = False
            r = sched.request("GET", f"/v1/tasks/{tid}")
            if r.status_code != 404:
                print(f"CLEANUP: WARNING — task {tid} still there after DELETE ({r.status_code})", file=sys.stderr)
                ok = False
        except Exception as e:
            print(f"CLEANUP: WARNING — task {tid} cleanup raised {e!r}", file=sys.stderr)
            ok = False
    for h in plan_hashes:
        try:
            r = sched.request("DELETE", f"/v1/plans/{h}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/plans/{h} returned {r.status_code}", file=sys.stderr)
                ok = False
        except Exception as e:
            print(f"CLEANUP: WARNING — DELETE /v1/plans/{h} raised {e!r}", file=sys.stderr)
            ok = False
    if plan_hashes:
        try:
            r = sched.request("GET", "/v1/plans")
            left = listed_plan_hashes(_safe_json(r), plan_hashes) if r.status_code == 200 else None
            if left is None or left:
                print(f"CLEANUP: WARNING — GET /v1/plans {r.status_code}, still listed: {left!r}", file=sys.stderr)
                ok = False
        except Exception as e:
            print(f"CLEANUP: WARNING — GET /v1/plans raised {e!r}", file=sys.stderr)
            ok = False
    return ok

def next_blank_monday(today: date) -> date:
    """The first Monday at least 21 days out from `today`. This is plain
    date math, NOT a live-calendar blank-week check like
    bin/regression-smoke.py's find_blank_monday — C7 only needs a week the
    resolve can run over without colliding with anything, and this harness
    never writes to the calendar itself, so a generous fixed offset clear
    of the current week's live traffic is enough."""
    candidate = today + timedelta(days=21)
    candidate += timedelta(days=(7 - candidate.weekday()) % 7)
    return candidate


def deep_context_entry(contexts: list[dict]) -> dict:
    entry = next((c for c in contexts if c.get("context") == "deep"), None)
    if entry is None:
        raise AssertionError(f"no 'deep' entry in contexts response: {_trunc(contexts)}")
    return entry


def reset_config(sched: SchedulerClient, label: str,
                 baseline_contexts: dict[str, dict] | None = None,
                 baseline_weights: dict | None = None) -> bool:
    """Idempotent DELETE of every context row + the weights row. Used both at
    startup (clean up residue from a previous crashed run, or from hand-
    testing / the dev-ui touching a context this harness doesn't otherwise
    write) and in the `finally` cleanup block.

    Never raises: a transport-level failure here must not replace an
    in-flight AssertionError from the caller's main flow, so every DELETE is
    individually exception-guarded and reported as a warning rather than
    propagated. Returns True iff every DELETE both completed and returned
    200 — callers use this to decide whether it's honest to report cleanup
    as fully successful. When the C1/C2 baselines are passed (the cleanup
    call), each DELETE response must also echo source "default" with the
    baseline body/weights."""
    ok = True
    for context in CONTEXTS_TO_RESET:
        try:
            status, body = delete_context(sched, context)
        except Exception as e:
            print(f"{label}: WARNING — DELETE /v1/contexts/{context} raised {e!r}", file=sys.stderr)
            ok = False
            continue
        if status != 200:
            print(
                f"{label}: WARNING — DELETE /v1/contexts/{context} returned {status} {_trunc(body)}",
                file=sys.stderr,
            )
            ok = False
            continue
        if baseline_contexts is not None and context in baseline_contexts:
            for m in context_mismatches(body, "default", baseline_contexts[context]):
                print(f"{label}: WARNING — DELETE /v1/contexts/{context} echo: {m}", file=sys.stderr)
                ok = False
    try:
        status, body = delete_weights(sched)
    except Exception as e:
        print(f"{label}: WARNING — DELETE /v1/weights raised {e!r}", file=sys.stderr)
        ok = False
    else:
        if status != 200:
            print(f"{label}: WARNING — DELETE /v1/weights returned {status} {_trunc(body)}", file=sys.stderr)
            ok = False
        elif baseline_weights is not None:
            for m in weights_mismatches(body, "default", baseline_weights):
                print(f"{label}: WARNING — DELETE /v1/weights echo: {m}", file=sys.stderr)
                ok = False
    return ok


def main() -> None:
    sys.stdout.reconfigure(line_buffering=True)
    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    sched = SchedulerClient(ident)

    try:
        r = sched.request("GET", "/v1/whoami")
        r.raise_for_status()
        active = r.json()
        if active.get("email") != ident.expected_email:
            sys.exit(
                f"active account {active.get('email')!r} != A_EXPECTED_EMAIL "
                f"{ident.expected_email!r}; refusing to run"
            )
        home_tz = active.get("home_tz")
        assert isinstance(home_tz, str) and home_tz, f"whoami has no home_tz: {_trunc(active)}"
        print(f"active account: {active.get('email')} (home_tz {home_tz})")

        # Startup reset: clear any residue from a previous crashed run (or
        # hand-testing / the dev-ui) before baselining anything below. Asserted:
        # a half-reset account would make C1's baseline the wrong baseline.
        assert reset_config(sched, "STARTUP"), "STARTUP: reset_config did not fully succeed; see warnings above"
        swept = sweep_leftover_tasks(sched)
        print(f"STARTUP OK — config reset; {swept} leftover cfgsmoke task(s) removed")

        run_id = uuid.uuid4().hex[:8]
        task_ids: list[str] = []
        plan_hashes: set[str] = set()
        baseline_contexts: dict[str, dict] | None = None
        baseline_weights: dict | None = None
        try:
            # C1 — baseline contexts: 5 entries, all default.
            status, body = get_contexts(sched)
            assert status == 200, f"C1: GET /v1/contexts: {status} {_trunc(body)}"
            contexts = body.get("contexts", [])
            assert len(contexts) == 5, f"C1: expected 5 contexts, got {len(contexts)}: {_trunc(contexts)}"
            non_default = [c["context"] for c in contexts if c.get("source") != "default"]
            assert not non_default, f"C1: expected all-default baseline, custom: {non_default!r}"
            baseline_contexts = {c["context"]: dict(c["body"]) for c in contexts}
            assert set(baseline_contexts) == set(CONTEXTS_TO_RESET), (
                f"C1: context names {sorted(baseline_contexts)} != {sorted(CONTEXTS_TO_RESET)}"
            )
            print(f"C1 PASS — 5 contexts, all source:default ({[c['context'] for c in contexts]})")

            # C2 — baseline weights: default.
            status, body = get_weights(sched)
            assert status == 200, f"C2: GET /v1/weights: {status} {_trunc(body)}"
            assert body.get("source") == "default", f"C2: expected source:default, got {_trunc(body)}"
            baseline_weights = dict(body["weights"])
            print(f"C2 PASS — weights source:default (churn={baseline_weights['churn_per_15min_moved']})")

            # R0 — seed one deep hour and resolve it under the default config:
            # the "before" placement for C7's curve check, and the stored plan
            # body carries the baseline weights.
            monday = next_blank_monday(datetime.now(ZoneInfo(home_tz)).date())
            window = local_week_window(monday, home_tz)
            r = sched.request("POST", "/v1/tasks", json=deep_task_body(run_id, window[0]))
            assert r.status_code in (200, 201), f"R0: POST /v1/tasks: {r.status_code} {_trunc(_safe_json(r))}"
            task_id = r.json()["id"]
            task_ids.append(task_id)
            body0, plan0 = resolve_seeded(sched, "R0", window, task_id, plan_hashes)
            check_plan_weights("R0", plan0, baseline_weights)
            before = task_chunks(body0, task_id)
            fit_before = fit_component(plan0)
            print(f"R0 PASS — seeded deep hour placed at local {local_start_minute(before[0], home_tz) // 60:02d}:"
                  f"{local_start_minute(before[0], home_tz) % 60:02d} ({home_tz}, week of {monday}); "
                  f"plan weights == baseline; fit={fit_before}")

            # C3 — PATCH deep with an extreme curve + caps. fit_curve nests
            # under its own key (ContextConfigBody.strict()) — the caps are
            # flat top-level fields alongside it. The response is the full
            # stored snapshot: the patch over C1's deep body.
            patch_body = {"fit_curve": EXTREME_DEEP_CURVE, **EXTREME_DEEP_CAPS}
            expected_deep = expected_snapshot(baseline_contexts["deep"], patch_body)
            status, body = patch_context(sched, "deep", patch_body)
            assert status == 200, f"C3: PATCH /v1/contexts/deep: {status} {_trunc(body)}"
            bad = context_mismatches(body, "custom", expected_deep)
            assert not bad, f"C3: {bad}"
            print("C3 PASS — PATCH /v1/contexts/deep stored the extreme curve + caps over the default snapshot")

            # C3b — a partial PATCH on a second context stores the full
            # snapshot: one field changed, every other field C1's admin value.
            expected_admin = expected_snapshot(baseline_contexts["admin"], ADMIN_PARTIAL_PATCH)
            status, body = patch_context(sched, "admin", ADMIN_PARTIAL_PATCH)
            assert status == 200, f"C3b: PATCH /v1/contexts/admin: {status} {_trunc(body)}"
            bad = context_mismatches(body, "custom", expected_admin)
            assert not bad, f"C3b: {bad}"
            print(f"C3b PASS — partial PATCH admin {ADMIN_PARTIAL_PATCH} stored as a full snapshot")

            # C4 — PATCH weights with an extreme churn value.
            status, body = patch_weights(sched, {"churn_per_15min_moved": EXTREME_CHURN})
            assert status == 200, f"C4: PATCH /v1/weights: {status} {_trunc(body)}"
            bad = weights_mismatches(body, "custom", with_weight(baseline_weights, "churn_per_15min_moved", EXTREME_CHURN))
            assert not bad, f"C4: {bad}"
            print(f"C4 PASS — PATCH /v1/weights applied churn_per_15min_moved={EXTREME_CHURN}")

            # C5 — re-GET contexts: deep and admin custom with their full
            # snapshots; the other three still default with C1's bodies.
            status, body = get_contexts(sched)
            assert status == 200, f"C5: GET /v1/contexts: {status} {_trunc(body)}"
            by = contexts_by_name(body.get("contexts", []))
            bad = []
            for name, base in baseline_contexts.items():
                if name not in by:
                    bad.append(f"{name}: missing")
                elif name == "deep":
                    bad += context_mismatches(by[name], "custom", expected_deep)
                elif name == "admin":
                    bad += context_mismatches(by[name], "custom", expected_admin)
                else:
                    bad += context_mismatches(by[name], "default", base)
            assert not bad, f"C5: {bad}"
            print("C5 PASS — deep and admin source:custom with their full snapshots; "
                  "other 3 source:default with the C1 bodies")

            # C6 — re-GET weights: custom, churn set, the other five C2's.
            status, body = get_weights(sched)
            assert status == 200, f"C6: GET /v1/weights: {status} {_trunc(body)}"
            bad = weights_mismatches(body, "custom", with_weight(baseline_weights, "churn_per_15min_moved", EXTREME_CHURN))
            assert not bad, f"C6: {bad}"
            print("C6 PASS — weights source:custom, churn set, other 5 weights untouched")

            # C7 — the customised config reaches the solver: the stored plan
            # body's weights are the custom row, and the deep hour moves to an
            # earlier local time under the 00:00-peak curve (or, if it was
            # already at the earliest business-hours slot, the fit cost
            # changed). 200 only: a 422 is a FAIL.
            body7, plan7 = resolve_seeded(sched, "C7", window, task_id, plan_hashes)
            check_plan_weights("C7", plan7, with_weight(baseline_weights, "churn_per_15min_moved", EXTREME_CHURN))
            after = task_chunks(body7, task_id)
            fit_after = fit_component(plan7)
            moved = chunk_moved_earlier(before, after, home_tz)
            assert moved or fit_after != fit_before, (
                f"C7: the extreme deep curve had no effect: chunk {before[0].get('start')} -> "
                f"{after[0].get('start')} ({home_tz}), fit {fit_before} -> {fit_after}"
            )
            how = "chunk moved earlier" if moved else f"fit {fit_before} -> {fit_after} (start unchanged)"
            print(f"C7 PASS — plan weights churn={EXTREME_CHURN}; curve took effect: {how}")

            # C7b — a per-resolve weights_override wins over the custom row.
            _, plan7b = resolve_seeded(sched, "C7b", window, task_id, plan_hashes,
                                       weights_override={"churn_per_15min_moved": OVERRIDE_CHURN})
            check_plan_weights("C7b", plan7b, with_weight(baseline_weights, "churn_per_15min_moved", OVERRIDE_CHURN))
            print(f"C7b PASS — weights_override churn={OVERRIDE_CHURN} beat the custom row in the plan body")

            # C7c — DELETE /v1/weights echoes the C2 default; the next resolve
            # runs with it.
            status, body = delete_weights(sched)
            assert status == 200, f"C7c: DELETE /v1/weights: {status} {_trunc(body)}"
            bad = weights_mismatches(body, "default", baseline_weights)
            assert not bad, f"C7c: {bad}"
            _, plan7c = resolve_seeded(sched, "C7c", window, task_id, plan_hashes)
            check_plan_weights("C7c", plan7c, baseline_weights)
            print("C7c PASS — DELETE /v1/weights echoed the default; the next plan body carries it")

            # C7d — writing values equal to the defaults is not a reset: the
            # row stays source:custom (it would freeze if defaults changed).
            deep_defaults = {k: v for k, v in baseline_contexts["deep"].items() if k != "context"}
            status, body = patch_context(sched, "deep", deep_defaults)
            assert status == 200, f"C7d: PATCH /v1/contexts/deep (defaults): {status} {_trunc(body)}"
            bad = context_mismatches(body, "custom", baseline_contexts["deep"])
            assert not bad, f"C7d: {bad}"
            print("C7d PASS — PATCH deep with the default values keeps source:custom")

            # N1-N7 — negative probes: each refused 400 with its exact code.
            for p in NEGATIVE_PROBES:
                status, body = patch_raw(sched, p.route, p.body)
                assert status == p.status, f"{p.label}: PATCH {p.route} {p.body}: expected {p.status}, got {status} {_trunc(body)}"
                assert body.get("error") == p.expected_error, (
                    f"{p.label}: PATCH {p.route} {p.body}: expected error:{p.expected_error}, got {_trunc(body)}"
                )
                print(f"{p.label} PASS — PATCH {p.route} {p.body} rejected {p.status} {p.expected_error}")

        finally:
            # C8 — cleanup: always attempted, even on a mid-flow assertion
            # failure. Neither helper raises (see their docstrings), so this
            # can't mask an exception from the block above; only report
            # success when cleanup actually reported success.
            fixtures_ok = cleanup_fixtures(sched, task_ids, plan_hashes)
            cleanup_ok = reset_config(sched, "CLEANUP", baseline_contexts, baseline_weights)
            if cleanup_ok and fixtures_ok:
                print(f"C8 PASS — DELETE /v1/contexts/* + DELETE /v1/weights echoed the defaults; "
                      f"{len(task_ids)} task(s) and {len(plan_hashes)} plan(s) removed and verified gone")
            else:
                print("C8 WARNING — cleanup did not fully succeed; see warnings above", file=sys.stderr)

        # C9 — verify the reset actually took: every context default with its
        # C1 body, weights default with the C2 dict.
        assert cleanup_ok and fixtures_ok, "C9: cleanup (C8) did not fully succeed; see warnings above"
        status, body = get_contexts(sched)
        assert status == 200, f"C9: GET /v1/contexts: {status} {_trunc(body)}"
        bad = contexts_back_at_baseline(body.get("contexts", []), baseline_contexts)
        assert not bad, f"C9: contexts not back at the C1 baseline: {bad}"

        status, body = get_weights(sched)
        assert status == 200, f"C9: GET /v1/weights: {status} {_trunc(body)}"
        bad = weights_mismatches(body, "default", baseline_weights)
        assert not bad, f"C9: weights not back at the C2 baseline: {bad}"
        print("C9 PASS — all 5 contexts and the weights back to source:default with the baseline values")

        print("ALL PASS")

    finally:
        sched.close()


if __name__ == "__main__":
    main()
