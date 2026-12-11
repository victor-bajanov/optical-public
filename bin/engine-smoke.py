#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for the bespoke solver engine (`SOLVER_ENGINE`, runbook §P,
internal design notes card H). Any smoke env (`SMOKE_WRANGLER_ENV`,
default dev, picks the worker for the settings API and `wrangler tail`); either provider's
bearer — the resolve lands on whichever calendar the bearer belongs to.

RUNS IN THE OPERATOR'S SHELL. An agent session cannot run this: it needs the
persistent smoke credentials (A_BEARER/A_REFRESH) and a `CLOUDFLARE_API_TOKEN`
for `wrangler tail` / `wrangler d1`, both of which live only in the operator's
environment and are injected externally — never by this script:

    op run --env-file=.env -- uv run bin/engine-smoke.py --phase shadow \\
      > /tmp/engine-smoke-shadow.out 2>&1

ONE PHASE PER RUN, DETECTED FROM THE DEPLOYMENT. Each phase asserts the
observable consequences of one deployed `SOLVER_ENGINE` value, and flipping
that value means editing `worker/wrangler.toml` and redeploying — something
this script deliberately does NOT do (a smoke harness that redeploys the
environment it is measuring can't tell a real failure from its own deploy).
With no `--phase`, the script reads the deployed posture itself — the Workers
settings API (`GET /accounts/{id}/workers/scripts/{name}/settings`) lists
every plain-text var as a binding, `SOLVER_ENGINE` included — and runs the
matching phase (P0 line names what it found):

    # asserts whatever dev is deployed with (container/shadow/fallback/worker):
    op run --env-file=.env -- uv run bin/engine-smoke.py
    # (dev only) with SOLVER_ENGINE = "worker" (or a certifying "fallback")
    # AND SOLVER_ENGINE_FANOUT = "true" + SOLVER_ENGINE_FANOUT_MIN_CHUNKS = "1"
    # deployed — fanout is never inferred (it needs a crowded week, below):
    op run --env-file=.env -- uv run bin/engine-smoke.py --phase fanout

`--phase <p>` still pins a phase explicitly, but the posture is read anyway
and must match (P0: the plain phases need SOLVER_ENGINE == the phase; fanout
needs worker/fallback + SOLVER_ENGINE_FANOUT="true" + a MIN_CHUNKS the seeded
week clears), so a mismatch fails up front with the cause named. The read
needs `CLOUDFLARE_API_TOKEN` (the same token `wrangler tail`/`d1` already
need) and the account id (`CLOUDFLARE_ACCOUNT_ID`, default: the optical
account).

SEEDED DEMAND. Every phase seeds the target week via POST /v1/tasks with
tagged fixtures (title `[enginesmoke] …`, source.external_id
`enginesmoke-<run>-<i>`, earliest_start = the week's start): 6 tasks / 8
chunks (two 2x60-min chunked deep tasks) for container/shadow/fallback/
worker, and the documented crowded week, 24 tasks / 36 chunks / 39 h, for
fanout. A blank week would hand the engine a trivial problem it certifies at
the root, which proves nothing. R1 asserts every seeded task is in the 200
body's schedule or dropped; R2 that `solver_calls.n_tasks` >= seeded. A
startup sweep deletes leftovers of a crashed run; cleanup deletes the
fixtures and the proposed plan and verifies (re-list shows no tagged task,
the plan reads 404). The reset harness also sweeps the `[enginesmoke]` prefix.

WHAT EACH PHASE CHECKS
  container         D1: engine='container' with a real HTTP call behind it.
                    LOG: no engine line at all (the engine never ran), and
                        the served `solver_diagnostics` line joining the row
                        says engine='container'.
  --phase shadow    D1: the resolve's `solver_calls` row has engine='container'
                        (shadow never changes who serves) with a real HTTP
                        call behind it (attempts + http_status non-NULL).
                    LOG: the `solver_shadow` line joining the row
                        (container_wall_ms == round_trip_ms) has sat_agree
                        true, NO `engine_error`, engine_status OPTIMAL or
                        FEASIBLE, and, when both sides are OPTIMAL, equal
                        objective totals.
  --phase fallback  D1: engine='worker', status='OPTIMAL', attempts and
                        http_status NULL (the engine served; no HTTP hop).
                    LOG: NO `solver_engine_disagreement` (call_id == row
                        id) for this resolve. `solver_fallback` lines are
                        NOTEs only: a fallback re-solve writes its own
                        engine='container' row, so F1 is the proof the
                        engine served.
  --phase worker    HTTP 200 (the plan lands) and D1 engine='worker' with
                        attempts/http_status NULL.
                    LOG: no `solver_engine_error` line.
  --phase fanout    D1: engine='worker' (the engine served). LOG: no
                        `engine_fanout_degraded`, no `solver_engine_error`,
                        the served `solver_diagnostics` line (engine
                        'worker', round_trip_ms == row) with fanout_subsolves
                        >= 1 matching an `engine_fanout {subsolves, batches,
                        wall_ms}` summary (subsolves <= 24, ceil(subsolves/8)
                        <= batches <= subsolves), and an eligible
                        `engine_fanout_gate` with call_id == row id. The
                        summary is REQUIRED whatever the served
                        status says (OPTIMAL is not a root-certified signal:
                        the phase can certify after fanning out, and a root
                        shortcut can serve FEASIBLE). A run with no summary
                        line validated nothing and fails. This
                        phase is what validates the two things no test can:
                        deploy-time acceptance of the self-referential
                        ENGINE_RPC binding, and the platform's real
                        same-worker invocation ceiling (runbook §P).
  every phase       LOG: no `solver_engine_unknown` line (that would mean the
                        deployed flag value is a typo and the worker fell back
                        to "container" — which would ALSO make the phase's own
                        assertions fail, confusingly, without this check).

MECHANICAL vs INSTRUCTED. The D1 assertions are unconditional and exact. The
log assertions need a live log stream: by default the script spawns its own
`npx wrangler tail --env dev --format json` around the resolve. Pass
`--tail-log <path>` to point it at a capture you started yourself, or
`--no-tail` to skip the log half entirely — a skipped check prints SKIP and is
never folded into a pass, and the run ends `PARTIAL PASS (log checks
skipped)` instead of `ALL PASS`.

Lines are joined to this run's `solver_calls` row, not attributed by time:
`solver_shadow` by container_wall_ms == round_trip_ms (one variable in the
worker), `solver_engine_disagreement`/`engine_fanout_gate` by
call_id == row id, `solver_diagnostics` by round_trip_ms + engine, and the
call-id-less `engine_fanout` through the served line's fanout_subsolves.
The row itself is pinned by window_start, `at`, owner = the caller and
trigger 'api'. Lines from dev's own cron/webhook replans are printed as
NOTEs and never asserted over.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL, D1_DATABASE_ID
Optional:
  A_CLIENT_ID (default "smoke-cli"), SMOKE_WRANGLER_ENV (default "dev"),
  CLOUDFLARE_API_TOKEN (needed by wrangler for both tail and d1 — normally
  already in the environment via `op run`)

SMOKE_TARGET=local (bin/local-smoke.py): no CLOUDFLARE_API_TOKEN; the posture
comes from the launcher's /__local/vars (SOLVER_ENGINE="worker", so the
unpinned run is the worker phase) and the logs from its sink. The container,
shadow and fallback phases are live-only and exit 2 there (P0 SKIP).
The fanout phase seeds a smaller crowded week there (_LOCAL_CROWDED_SHAPES:
the empty local calendar would push the live week's LNS past the 24-sub-solve cap).

It seeds and deletes its own tasks, triggers one `POST /v1/resolve` over a
future week and never commits, so nothing reaches the calendar; the proposed
plan is deleted at cleanup. It leaves one `solver_calls` row per run (the
point).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
assert_dev_url = _smoke_lib.assert_dev_url
assert_dev_db = _smoke_lib.assert_dev_db
assert_env_consistent = _smoke_lib.assert_env_consistent
d1_for_db_id = _smoke_lib.d1_for_db_id
post_resolve = _smoke_lib.post_resolve
req = _smoke_lib.req
sql_str = _smoke_lib.sql_str

REPO_ROOT = Path(__file__).resolve().parent.parent

# worker/src/engine/fanout.ts: DEFAULT_FANOUT_BATCH_CAP, MAX_SUBSOLVES_PER_RESOLVE.
FANOUT_BATCH_CAP = 8
FANOUT_MAX_SUBSOLVES = 24

# Every engine log line name (resolve-internal.ts). Parsed out of the tail
# capture; runbook §P documents each shape.
ENGINE_EVENTS = (
    # The served line (both branches): joined to the row on round_trip_ms +
    # engine, it carries the engine's own fanout_subsolves (E4) and names who
    # served on a container posture (C2). Parsed, never counted as "the
    # engine ran" — check_container excludes it.
    "solver_diagnostics",
    "solver_shadow",
    "solver_fallback",
    "solver_engine_disagreement",
    "solver_engine_unknown",
    "solver_engine_error",
    "engine_fanout",
    "engine_fanout_degraded",
    "engine_fanout_gate",
)

# With `--format json`, wrangler prints NOTHING on attach — both banners are
# gated on `format === "pretty"` (wrangler 4.92, cli.js) — so a quiet worker
# gives a silent tail forever and a banner regex can never fire. Readiness is
# therefore proven end-to-end instead: the capture actively probes the worker
# (a cheap GET /) until the first event RECORD lands in the log. The banner
# match is kept only as a fallback for a pretty-mode capture.
TAIL_READY_RE = re.compile(r"waiting for logs|Successfully created tail", re.I)
TAIL_READY_TIMEOUT_S = 45.0


def tail_attached(text: str) -> bool:
    """Whether a tail capture shows evidence of a live, delivering tail: a
    complete event record, or the pretty-mode banner. wrangler 4.92's json
    mode PRETTY-PRINTS each record across many lines, so this decodes from
    each '{' rather than per line — a bare '{' line is not a record, and an
    object still being flushed is not yet one either."""
    if TAIL_READY_RE.search(text):
        return True
    decoder = json.JSONDecoder()
    idx = text.find("{")
    while idx >= 0:
        try:
            obj, _end = decoder.raw_decode(text, idx)
        except ValueError:
            pass
        else:
            if isinstance(obj, dict):
                return True
        idx = text.find("{", idx + 1)
    return False


def wait_for_attach(
    *,
    read,
    probe,
    still_running,
    describe: str,
    timeout_s: float = TAIL_READY_TIMEOUT_S,
    sleep=time.sleep,
) -> None:
    """Block until `read()` shows an attached tail (`tail_attached`), firing
    `probe()` each pass to generate the event a silent json-mode tail needs.
    A probe failure is swallowed — the timeout is what surfaces a genuinely
    unreachable worker, with `describe` naming the capture file."""
    deadline = time.monotonic() + timeout_s
    while True:
        if not still_running():
            raise RuntimeError(f"wrangler tail exited early — {describe}")
        if tail_attached(read()):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(
                f"wrangler tail did not attach within {timeout_s:.0f}s — "
                f"{describe} (re-run with --no-tail to skip the log checks)"
            )
        if probe is not None:
            try:
                probe()
            except Exception:
                pass
        sleep(1.0)


def _trunc(obj) -> str:
    """Caps an interpolated body at 400 chars for failure messages — a 422
    resolve response can carry a full unsat core (the buffer-overflow failure
    mode bin/regression-smoke.py's docstring warns about)."""
    return repr(obj)[:400]


def js_iso(dt: datetime) -> str:
    """`new Date().toISOString()`'s exact format, which is what
    `solver_calls.at` holds — Python's own isoformat() writes "+00:00" where
    JS writes "Z", and these values are compared as TEXT in SQLite."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def next_blank_monday(today: date) -> date:
    """The first Monday at least 21 days out. Plain date math, not a live
    calendar check (as bin/config-smoke.py does): this harness only needs a
    week far enough from live traffic that the resolve is uneventful."""
    candidate = today + timedelta(days=21)
    candidate += timedelta(days=(7 - candidate.weekday()) % 7)
    return candidate


# =============================================================================
# Seeded demand (E1). A blank week sends the solver a trivial problem the
# engine certifies OPTIMAL at the root, which proves nothing; every phase
# seeds a tagged fixture set into the target week, and deletes it after.
# =============================================================================

TITLE_PREFIX = "[enginesmoke]"
EXTERNAL_ID_PREFIX = "enginesmoke-"

# (context, chunk minutes). One entry = a single-block task; two = a chunked
# task (`chunks` + `group_policy`). The modest set gives every non-fanout
# phase real search (8 chunks, incl. two chunked deep tasks).
_MODEST_SHAPES: tuple[tuple[str, tuple[int, ...]], ...] = (
    ("deep", (60, 60)),
    ("deep", (60, 60)),
    ("admin", (30,)),
    ("admin", (45,)),
    ("physical", (45,)),
    ("family", (30,)),
)
# The documented crowded fan-out week (runbook §P, 2026-08-26 pass): 24 tasks
# / 36 chunks / 39 h — twelve 2x60-min chunked deep tasks plus twelve 75-min
# singles. Crowded enough to leave the root gap open so the improvement phase
# (the only fan-out caller) runs.
_CROWDED_SHAPES: tuple[tuple[str, tuple[int, ...]], ...] = tuple(
    [("deep", (60, 60))] * 12
    + [(ctx, (75,)) for ctx in ("admin", "physical", "family") * 4]
)
# The crowded week under SMOKE_TARGET=local: 24 tasks / 24 chunks / 30 h of
# 75-min singles. The local calendar is empty, so the live week above leaves
# the LNS phase far more to do than dev had (70 sub-solves measured, past the
# 24-per-resolve cap, so FN2 saw `subsolve_cap`; dev's pass ran 8). This one
# measured 15 sub-solves, keeps the root gap open (the summary line still
# appears), and clears the ms block's default MIN_CHUNKS of 24.
_LOCAL_CROWDED_SHAPES: tuple[tuple[str, tuple[int, ...]], ...] = tuple(
    (ctx, (75,)) for ctx in ("admin", "physical", "family", "deep") * 6
)


def task_bodies(run_id: str, window_start: str, *, crowded: bool = False, environ=None) -> list[dict]:
    """The POST /v1/tasks bodies this run seeds, tagged by title prefix AND
    source.external_id prefix (so a startup sweep and the reset harness can
    find them), each pinned into the target week by `earliest_start` (a task
    with none is the current week's backlog, not this week's demand). The
    crowded week is _LOCAL_CROWDED_SHAPES under SMOKE_TARGET=local."""
    if crowded:
        shapes = _LOCAL_CROWDED_SHAPES if _smoke_lib.is_local_target(environ) else _CROWDED_SHAPES
    else:
        shapes = _MODEST_SHAPES
    out = []
    for i, (ctx, chunks) in enumerate(shapes):
        body: dict = {
            "title": f"{TITLE_PREFIX} task {i}",
            "context": ctx,
            "priority": 60,
            "earliest_start": window_start,
            "deadline": None,
            "preferred_windows": [],
            "dependencies": [],
            "pinned_at": None,
            "source": {"kind": "mcp", "external_id": f"{EXTERNAL_ID_PREFIX}{run_id}-{i}"},
            "status": "pending",
        }
        if len(chunks) == 1:
            body["duration_minutes"] = chunks[0]
        else:
            body["chunks"] = [{"duration_minutes": m} for m in chunks]
            body["group_policy"] = {"same_day": False, "ordered": True}
        out.append(body)
    return out


def seeded_chunk_count(bodies: list[dict]) -> int:
    return sum(len(b["chunks"]) if "chunks" in b else 1 for b in bodies)


def is_enginesmoke_task(task: dict) -> bool:
    """A task this harness created (title prefix, or external_id prefix if the
    title was edited)."""
    title = task.get("title")
    if isinstance(title, str) and title.startswith(TITLE_PREFIX):
        return True
    src = task.get("source")
    ext = src.get("external_id") if isinstance(src, dict) else None
    return isinstance(ext, str) and ext.startswith(EXTERNAL_ID_PREFIX)


def leftover_task_ids(tasks: list[dict]) -> list[str]:
    return [t["id"] for t in tasks if is_enginesmoke_task(t) and isinstance(t.get("id"), str)]


def seeded_all_placed(schedule: list[dict], dropped: list[dict], ids: set[str]) -> bool:
    """Every seeded task reached the solver: it is either scheduled or
    explicitly dropped in the 200 body (a task in neither was filtered out
    before the solve, so the run measured less demand than it seeded)."""
    seen = {c.get("task_id") for c in schedule} | {d.get("task_id") for d in dropped}
    return set(ids) <= seen


def n_tasks_ok(row: dict, seeded: int) -> bool:
    """The `solver_calls` row saw at least the seeded tasks (the account's
    own backlog in that week can only add)."""
    n = row.get("n_tasks")
    return isinstance(n, int) and n >= seeded


# =============================================================================
# Log capture
# =============================================================================

class TailCapture:
    """`npx wrangler tail --env <env> --format json`, spawned around the
    resolve and torn down afterwards.

    stdout+stderr go to a temp FILE, not a pipe: wrangler's own chatter can
    exceed the ~64KB OS pipe buffer and deadlock a reader that isn't draining
    it (the same trap bin/booking-smoke.py's force_scheduled_cron documents).
    Credential injection is external — this spawns wrangler directly and never
    wraps it in its own `op run`."""

    def __init__(self, wrangler_env: str):
        self._env = wrangler_env
        self._file = tempfile.NamedTemporaryFile(
            mode="w+", prefix="engine-smoke-tail-", suffix=".log", delete=False
        )
        self.path = Path(self._file.name)
        self._proc: subprocess.Popen | None = None

    def start(self, probe=None) -> None:
        """`probe` is a zero-arg callable that generates one worker event (a
        cheap GET /); required in practice for json-mode readiness — see
        `wait_for_attach`. Once an event record lands, the tail is proven
        attached AND delivering, so no extra settle is needed."""
        cmd = ["npx", "wrangler", "tail", "--env", self._env, "--format", "json"]
        self._proc = subprocess.Popen(
            cmd, cwd=str(REPO_ROOT / "worker"),
            stdin=subprocess.DEVNULL, stdout=self._file, stderr=subprocess.STDOUT, text=True,
        )
        try:
            wait_for_attach(
                read=lambda: self.path.read_text(errors="replace"),
                probe=probe,
                still_running=lambda: self._proc.poll() is None,
                describe=f"output: {self.path}",
            )
        except RuntimeError:
            self._file.flush()
            raise

    def stop(self) -> None:
        if self._proc is None:
            return
        self._proc.terminate()
        try:
            self._proc.wait(timeout=10.0)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=10.0)
        self._file.flush()
        self._file.close()
        self._proc = None


def open_tail(wrangler_env: str):
    """The run's log capture: `wrangler tail` live, the launcher's JSONL sink
    under SMOKE_TARGET=local (same records, same parsers)."""
    if _smoke_lib.is_local_target():
        return _smoke_lib.LocalLogTail()
    return TailCapture(wrangler_env)


def _strings_in(node) -> list[str]:
    """Every string inside a decoded tail record — the log message we want sits
    in logs[].message[], but wrangler's exact nesting has changed between
    majors, so walk rather than index."""
    if isinstance(node, str):
        return [node]
    if isinstance(node, list):
        return [s for item in node for s in _strings_in(item)]
    if isinstance(node, dict):
        return [s for value in node.values() for s in _strings_in(value)]
    return []


def _payload_after(text: str, start: int) -> dict | None:
    """The balanced-brace JSON object following `start`, decoded. The engine
    lines are `console.<level>(\"<name> <json>\")`, and a disagreement line
    nests a whole unsat core, so a non-greedy regex would truncate it."""
    open_at = text.find("{", start)
    if open_at < 0:
        return None
    depth, in_str, escaped = 0, False, False
    for i in range(open_at, len(text)):
        ch = text[i]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                try:
                    return json.loads(text[open_at:i + 1])
                except ValueError:
                    return None
    return None


def parse_events(path: Path) -> list[tuple[str, dict]]:
    """Every engine log line in a tail capture, in order, as (name, payload).

    Each tail record is one JSON line; the payload we want is a JSON object
    embedded in the message TEXT (worker/src/log.ts — the log pipeline drops
    structured console.* arguments, which is why the worker embeds rather than
    passes them). Lines that aren't JSON (wrangler's banner) are searched as
    raw text so a format change degrades to a weaker match rather than to
    silence."""
    found: list[tuple[str, dict]] = []
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        candidates: list[str]
        try:
            candidates = _strings_in(json.loads(line))
        except ValueError:
            candidates = [line]
        for text in candidates:
            for name in ENGINE_EVENTS:
                at = text.find(name)
                if at < 0:
                    continue
                # Word boundary: `engine_fanout` is a prefix of
                # `engine_fanout_degraded`, and a prefix match there would
                # fabricate a summary event out of a degrade line.
                end = at + len(name)
                if end < len(text) and (text[end].isalnum() or text[end] == "_"):
                    continue
                payload = _payload_after(text, end)
                if payload is not None:
                    found.append((name, payload))
    return found


def events_named(events: list[tuple[str, dict]], name: str) -> list[dict]:
    return [payload for n, payload in events if n == name]


# =============================================================================
# D1
# =============================================================================

# Read-after-write on a remote D1 through the external wrangler CLI is not
# instant (see the M7 offboard flake in runbook §D) — poll rather than assume.
D1_POLL_ATTEMPTS = 6
D1_POLL_INTERVAL_S = 5.0


def solver_call_sql(window_start: str, since: str, owner: str) -> str:
    """The newest `solver_calls` row for this resolve. Keyed on the exact
    `window_start` string the request sent (the worker stores it verbatim —
    resolve.ts passes `parsed.window_start` straight through), a lower bound
    on `at` (so a row from an earlier run over the same week can't be
    mistaken for this one), the caller's own subject, and trigger 'api' (a
    webhook or cron replan of the same week by the same account is not this
    run's resolve)."""
    return (
        "SELECT id, at, owner, trigger, engine, status, attempts, http_status, round_trip_ms, "
        "pass1_ms, pass2_ms, n_tasks, n_chunks, n_external, n_dropped "
        f"FROM solver_calls WHERE window_start = {sql_str(window_start)} "
        f"AND at >= {sql_str(since)} AND owner = {sql_str(owner)} AND trigger = 'api' "
        "ORDER BY at DESC LIMIT 1"
    )


def fetch_solver_call(d1, window_start: str, since: str, owner: str) -> dict | None:
    rows = d1.query(solver_call_sql(window_start, since, owner))
    return rows[0] if rows else None


def await_solver_call(d1, window_start: str, since: str, owner: str) -> dict:
    for attempt in range(1, D1_POLL_ATTEMPTS + 1):
        row = fetch_solver_call(d1, window_start, since, owner)
        if row is not None:
            return row
        if attempt < D1_POLL_ATTEMPTS:
            time.sleep(D1_POLL_INTERVAL_S)
    raise AssertionError(
        f"no solver_calls row for window_start={window_start} at>={since} owner={owner} "
        f"trigger=api after "
        f"{D1_POLL_ATTEMPTS} attempts — the resolve returned but recorded nothing "
        f"(is migration 0039 applied to this env? an unmigrated D1 fails every "
        f"insert with `solver_calls insert failed`)"
    )


# =============================================================================
# Phases
# =============================================================================

def _flag_hint(phase: str) -> str:
    return (
        f'is scheduler-dev deployed with SOLVER_ENGINE = "{phase}"? '
        f"(worker/wrangler.toml [env.dev] vars, then `npx wrangler deploy --env dev`)"
    )


def _print_lines(name: str, lines: list[dict], *, note: bool = False) -> None:
    for line in lines:
        prefix = "  NOTE (another resolve) " if note else "  "
        print(f"{prefix}{name} {json.dumps(line, sort_keys=True)}")


def shadow_line_for_row(events: list[tuple[str, dict]], row: dict) -> dict:
    """This resolve's `solver_shadow` line: the one whose container_wall_ms
    is the row's round_trip_ms (resolve-internal.ts passes the same variable
    to both). Exactly one, or the run can't be attributed. Every other
    shadow line in the tail window (dev's cron/webhook replans) is printed
    as a NOTE and never asserted over."""
    shadows = events_named(events, "solver_shadow")
    mine = [s for s in shadows if s.get("container_wall_ms") == row["round_trip_ms"]]
    _print_lines("solver_shadow", mine)
    _print_lines("solver_shadow", [s for s in shadows if s not in mine], note=True)
    assert mine, (
        f"S2: no `solver_shadow` line joins this resolve (container_wall_ms == "
        f"round_trip_ms {row['round_trip_ms']}; {len(shadows)} other shadow line(s) "
        f"captured) — {_flag_hint('shadow')}"
    )
    assert len(mine) == 1, (
        f"S2: {len(mine)} `solver_shadow` lines carry container_wall_ms "
        f"{row['round_trip_ms']} — ambiguous attribution, re-run: {_trunc(mine)}"
    )
    return mine[0]


def diagnostics_for_row(events: list[tuple[str, dict]], row: dict) -> list[dict]:
    """The served `solver_diagnostics` line(s) that join the row: same
    round_trip_ms (both written from one variable) and same engine."""
    return [
        d for d in events_named(events, "solver_diagnostics")
        if d.get("round_trip_ms") == row["round_trip_ms"] and d.get("engine") == row["engine"]
    ]


def lines_for_call(events: list[tuple[str, dict]], name: str, call_id: str) -> list[dict]:
    """Lines that carry `call_id` (= solver_calls.id) for this row."""
    return [p for p in events_named(events, name) if p.get("call_id") == call_id]


def check_unknown_mode(events: list[tuple[str, dict]] | None) -> None:
    """E0, every phase: the deployed SOLVER_ENGINE value is a recognised mode.

    A typo makes the worker fall back to "container", which would fail the
    phase's own assertions in a confusing way — this names the real cause. It
    announces its own SKIP under --no-tail for the same reason the phase
    checks do: a check that prints nothing reads as a check that passed."""
    if events is None:
        print("E0 SKIP — log assertions skipped (--no-tail); `solver_engine_unknown` was NOT checked")
        return
    unknown = events_named(events, "solver_engine_unknown")
    for line in unknown:
        print(f"  solver_engine_unknown {json.dumps(line, sort_keys=True)}")
    assert not unknown, (
        f"E0: solver_engine_unknown — the deployed SOLVER_ENGINE value is not a "
        f"recognised mode, so the worker fell back to \"container\": "
        f"{[u.get('value') for u in unknown]}"
    )
    print(f"E0 PASS — no solver_engine_unknown line ({len(events)} engine log line(s) captured)")


def check_shadow(row: dict, events: list[tuple[str, dict]] | None) -> None:
    assert row["engine"] == "container", (
        f"S1: shadow must not change who serves: expected engine='container', "
        f"got {_trunc(row)}"
    )
    assert row["attempts"] is not None and row["http_status"] is not None, (
        f"S1: a container-served row must record its HTTP call: {_trunc(row)}"
    )
    print(f"S1 PASS — solver_calls row served by the container (status={row['status']}, "
          f"attempts={row['attempts']}, http_status={row['http_status']})")

    if events is None:
        print("S2 SKIP — log assertions skipped (--no-tail); the `solver_shadow` line was NOT checked")
        return
    last = shadow_line_for_row(events, row)
    assert "engine_error" not in last, (
        f"S2: the engine threw during the shadow solve (a swallowed exception — "
        f"the soak's hard stop): {_trunc(last)}"
    )
    assert last.get("sat_agree") is True, (
        f"S2: engine and container disagreed on plan-vs-422: {_trunc(last)}"
    )
    # The week is seeded (E1), so the engine has a real problem to plan: a
    # plan, certified or not, is the only acceptable engine outcome.
    assert last.get("engine_status") in ("OPTIMAL", "FEASIBLE"), (
        f"S2: engine_status {last.get('engine_status')!r} on a seeded week — expected "
        f"OPTIMAL or FEASIBLE: {_trunc(last)}"
    )
    if last.get("engine_status") == "OPTIMAL" and last.get("container_status") == "OPTIMAL":
        # Two certified optima of one problem share one objective value;
        # anything else falsifies a certificate (runbook §P).
        assert last.get("objective_agree") is True and (
            last.get("engine_objective_total") == last.get("container_objective_total")
        ), (
            f"S2: both sides certified OPTIMAL but the objective totals differ "
            f"({last.get('engine_objective_total')} vs {last.get('container_objective_total')}) — "
            f"one certificate is wrong: {_trunc(last)}"
        )
    print(f"S2 PASS — solver_shadow sat_agree=true, no engine_error "
          f"(engine {last.get('engine_status')} {last.get('engine_wall_ms')}ms vs "
          f"container {last.get('container_status')} {last.get('container_wall_ms')}ms)")
    if last.get("status_agree") is not True:
        print(
            f"S2 NOTE — exact statuses differ ({last.get('engine_status')} vs "
            f"{last.get('container_status')}): legal, and exactly what the soak is "
            f"measuring, but not parity",
            file=sys.stderr,
        )
    if last.get("objective_agree") is False:
        print(
            f"S2 NOTE — objective totals differ ({last.get('engine_objective_total')} vs "
            f"{last.get('container_objective_total')}); legal because one side is not "
            f"certified (gated only where both say OPTIMAL, runbook §P)",
            file=sys.stderr,
        )


def check_fallback(row: dict, events: list[tuple[str, dict]] | None) -> None:
    assert row["engine"] == "worker", (
        f"F1: the engine did not serve this resolve (engine={row['engine']!r}) — either it "
        f"failed to certify (a legal outcome: check the solver_fallback reason below) or "
        f"{_flag_hint('fallback')}; row: {_trunc(row)}"
    )
    assert row["status"] == "OPTIMAL", (
        f"F1: fallback mode may only serve a certified answer: {_trunc(row)}"
    )
    assert row["attempts"] is None and row["http_status"] is None, (
        f"F1: an engine-served row must have no HTTP call behind it "
        f"(attempts/http_status NULL): {_trunc(row)}"
    )
    print(f"F1 PASS — engine served, certified: engine='worker' status=OPTIMAL, "
          f"no HTTP call (round_trip_ms={row['round_trip_ms']} = engine wall)")

    if events is None:
        print("F2 SKIP — log assertions skipped (--no-tail); `solver_engine_disagreement` was NOT checked")
        return
    # No solver_fallback line can belong to this resolve: F1 proved the
    # engine served (engine 'worker', no HTTP call), so round_trip_ms is the
    # ENGINE wall, while a fallback line carries a container wall and its
    # resolve writes an engine='container' row. Every one is a NOTE.
    _print_lines("solver_fallback", events_named(events, "solver_fallback"), note=True)
    all_disagreements = events_named(events, "solver_engine_disagreement")
    disagreements = lines_for_call(events, "solver_engine_disagreement", row["id"])
    _print_lines("solver_engine_disagreement", disagreements)
    _print_lines("solver_engine_disagreement",
                 [d for d in all_disagreements if d not in disagreements], note=True)
    assert not disagreements, (
        "F2: solver_engine_disagreement — the two solvers reached contradictory "
        "verdicts, which falsifies the parity claim. STOP and investigate before "
        "promoting anything."
    )
    print("F2 PASS — no solver_engine_disagreement line for this resolve "
          "(solver_fallback lines, if any, are other resolves')")


def check_worker(row: dict, events: list[tuple[str, dict]] | None) -> None:
    assert row["engine"] == "worker", (
        f"W1: expected the engine to serve (engine='worker'), got {_trunc(row)} — {_flag_hint('worker')}"
    )
    assert row["attempts"] is None and row["http_status"] is None, (
        f"W1: an engine-served row must have no HTTP call behind it "
        f"(attempts/http_status NULL): {_trunc(row)}"
    )
    print(f"W1 PASS — plan landed, served in-process: engine='worker' status={row['status']} "
          f"({row['n_tasks']} tasks / {row['n_chunks']} chunks, {row['round_trip_ms']}ms)")
    if row["status"] != "OPTIMAL":
        print(
            f"W1 NOTE — status {row['status']!r}, not OPTIMAL. Legal in worker mode "
            f"(it serves whatever the engine returns, certificate or not) but worth "
            f"knowing for a prod-shaped week — see runbook §P proof states.",
            file=sys.stderr,
        )
    if events is None:
        print("W2 SKIP — log assertions skipped (--no-tail); `solver_engine_error` was NOT checked")
        return
    errors = events_named(events, "solver_engine_error")
    for line in errors:
        print(f"  solver_engine_error {json.dumps(line, sort_keys=True)}")
    assert not errors, "W2: solver_engine_error — the engine threw; worker mode has no fallback"
    print("W2 PASS — no solver_engine_error line")


def check_fanout(row: dict, events: list[tuple[str, dict]] | None) -> None:
    """Card H: SOLVER_ENGINE_FANOUT="true" + SOLVER_ENGINE_FANOUT_MIN_CHUNKS="1"
    deployed on dev (dev only). Asserts a served engine plan, no degrade, and
    the one `engine_fanout {subsolves, batches, wall_ms}` summary line
    REGARDLESS of served status (final-review correction: OPTIMAL is not a
    root-certified signal — the phase can certify after fanning out, and a
    root shortcut can serve FEASIBLE, so a run with no line validated nothing
    and fails with seed-a-crowded-week guidance rather than passing)."""
    assert row["engine"] == "worker", (
        f"FN1: the engine did not serve this resolve (engine={row['engine']!r}) — is dev "
        f'deployed with SOLVER_ENGINE = "worker" (or "fallback" with a certifying week), '
        f'SOLVER_ENGINE_FANOUT = "true" and SOLVER_ENGINE_FANOUT_MIN_CHUNKS = "1"? '
        f"row: {_trunc(row)}"
    )
    print(f"FN1 PASS — engine-served plan (status={row['status']}, "
          f"{row['n_tasks']} tasks / {row['n_chunks']} chunks, {row['round_trip_ms']}ms)")

    if events is None:
        print("FN2 SKIP — log assertions skipped (--no-tail); engine_fanout lines NOT checked")
        return
    degraded = events_named(events, "engine_fanout_degraded")
    for line in degraded:
        print(f"  engine_fanout_degraded {json.dumps(line, sort_keys=True)}")
    assert not degraded, (
        f"FN2: fan-out degraded to sequential — the RPC path is broken on this "
        f"deployment (reason(s): {[d.get('reason') for d in degraded]}); "
        f"batches >= 1 means it engaged and fell over, 0 batches means the cap "
        f"refused up front"
    )
    errors = events_named(events, "solver_engine_error")
    assert not errors, f"FN2: solver_engine_error during the fan-out solve: {_trunc(errors[-1])}"
    print("FN2 PASS — no engine_fanout_degraded, no solver_engine_error")

    summaries = events_named(events, "engine_fanout")
    for line in summaries:
        print(f"  engine_fanout {json.dumps(line, sort_keys=True)}")
    # Served status is NOT a root-certified signal in either direction: the
    # phase can certify OPTIMAL after fanning out (deadline_soft-style, cost
    # reaches the root bound), and a root shortcut can serve FEASIBLE when
    # pass 1 is the uncertified half. So the contract is simply: this phase
    # exists to validate the RPC path, and a run where fan-out never engaged
    # has validated nothing — fail with the operational fix, whatever the
    # status says.
    assert summaries, (
        f"FN3: fan-out never engaged (status={row['status']!r}) — either the solve "
        "certified at the root before the improvement phase could run, or the "
        "flag/binding/threshold gate is not open on this deployment. If FN1/FN2 "
        "passed, the seeded crowded week still certified at the root: re-run "
        "with --monday on a week that already carries load, so the RPC path is exercised"
    )
    # engine_fanout carries no call_id: join it through the served
    # solver_diagnostics line (round_trip_ms == row, engine 'worker'), whose
    # fanout_subsolves is the engine's own count of the same sub-solves.
    diags = diagnostics_for_row(events, row)
    _print_lines("solver_diagnostics", diags)
    assert len(diags) == 1, (
        f"FN3: expected exactly one served solver_diagnostics line joining this resolve "
        f"(engine 'worker', round_trip_ms {row['round_trip_ms']}), got {len(diags)}"
    )
    diag_n = diags[0].get("fanout_subsolves")
    assert isinstance(diag_n, int) and diag_n >= 1, (
        f"FN3: the served solver_diagnostics line reports fanout_subsolves={diag_n!r} — "
        f"this resolve did not fan out (the engine_fanout line belongs to another resolve): "
        f"{_trunc(diags[0])}"
    )
    mine = [s for s in summaries if s.get("subsolves") == diag_n]
    assert mine, (
        f"FN3: no engine_fanout summary with subsolves == the served line's "
        f"fanout_subsolves {diag_n}: {_trunc(summaries)}"
    )
    last = mine[-1]
    subsolves, batches = last["subsolves"], last.get("batches")
    assert subsolves <= FANOUT_MAX_SUBSOLVES, (
        f"FN3: {subsolves} sub-solves exceed the per-resolve cap {FANOUT_MAX_SUBSOLVES} "
        f"(fanout.ts MAX_SUBSOLVES_PER_RESOLVE): {_trunc(last)}"
    )
    # Each improvement round is split into batches of <= FANOUT_BATCH_CAP, so
    # ceil(subsolves / cap) <= batches <= subsolves (2026-08-26: 8 in 5).
    assert isinstance(batches, int) and (
        math.ceil(subsolves / FANOUT_BATCH_CAP) <= batches <= subsolves
    ), (
        f"FN3: batches={batches!r} outside [ceil({subsolves}/{FANOUT_BATCH_CAP}), "
        f"{subsolves}]: {_trunc(last)}"
    )
    print(f"FN3 PASS — fan-out engaged for this resolve: {subsolves} sub-solve(s) "
          f"(= served fanout_subsolves) in {batches} batch(es), wall {last.get('wall_ms')}ms")

    # This phase deploys SOLVER_ENGINE_FANOUT="true" on a worker-mode env —
    # exactly the configuration that emits the flag-gated eligibility line
    # (worker and fallback modes only; shadow and container never reach the
    # gate, runbook §P).
    all_gates = events_named(events, "engine_fanout_gate")
    gates = lines_for_call(events, "engine_fanout_gate", row["id"])
    _print_lines("engine_fanout_gate", gates)
    _print_lines("engine_fanout_gate", [g for g in all_gates if g not in gates], note=True)
    assert gates, (
        f"FN4: no engine_fanout_gate line with call_id {row['id']!r} — the flag-gated eligibility line is "
        'emitted whenever SOLVER_ENGINE_FANOUT is "true" on a worker/fallback '
        "resolve, so its absence means the deployed flag or SOLVER_ENGINE mode "
        "is not what this phase assumes"
    )
    gate = gates[-1]
    assert gate.get("eligible") is True, (
        f"FN4: gate says ineligible — check binding_bound and chunk_count vs "
        f"min_chunks in the line itself: {_trunc(gate)}"
    )
    print(f"FN4 PASS — gate open (chunks {gate.get('chunk_count')} >= "
          f"min {gate.get('min_chunks')}, binding bound)")


def check_container(row: dict, events: list[tuple[str, dict]] | None) -> None:
    """Posture "container" (the flag absent or literally "container"): the
    engine is dark. Nothing engine-specific to prove, but the harness still
    pins the two things that would silently change if it weren't: who served
    (with an HTTP call behind it) and the absence of any engine line."""
    assert row["engine"] == "container", (
        f"C1: expected the container to serve (engine='container'), got {_trunc(row)} — "
        f"the deployed SOLVER_ENGINE says the engine is dark, yet something else answered"
    )
    assert row["attempts"] is not None and row["http_status"] is not None, (
        f"C1: a container-served row must record its HTTP call: {_trunc(row)}"
    )
    print(f"C1 PASS — container served (status={row['status']}, attempts={row['attempts']}, "
          f"http_status={row['http_status']})")
    if events is None:
        print("C2 SKIP — log assertions skipped (--no-tail); engine lines NOT checked")
        return
    engine_lines = [
        (n, p) for n, p in events if n not in ("solver_engine_unknown", "solver_diagnostics")
    ]
    for name, line in engine_lines:
        print(f"  {name} {json.dumps(line, sort_keys=True)}")
    assert not engine_lines, (
        f"C2: engine log line(s) on a container-posture deployment "
        f"({sorted({n for n, _ in engine_lines})}) — e.g. a solver_shadow line means the "
        f"engine ran; is the settings API reading a different deployment than the one "
        f"SCHEDULER_URL points at?"
    )
    # Cross-check who served from the log side: the served solver_diagnostics
    # line joining this row (round_trip_ms) names the container.
    joined = [
        d for d in events_named(events, "solver_diagnostics")
        if d.get("round_trip_ms") == row["round_trip_ms"]
    ]
    _print_lines("solver_diagnostics", joined)
    assert joined, (
        f"C2: no solver_diagnostics line joins this resolve (round_trip_ms "
        f"{row['round_trip_ms']}) — the served line is logged on every 200"
    )
    assert all(d.get("engine") == "container" for d in joined), (
        f"C2: the served solver_diagnostics line names engine "
        f"{sorted({str(d.get('engine')) for d in joined})}, not 'container': {_trunc(joined)}"
    )
    print("C2 PASS — no engine line captured; served solver_diagnostics says engine='container'")


PHASES = {
    "container": check_container,
    "shadow": check_shadow,
    "fallback": check_fallback,
    "worker": check_worker,
    "fanout": check_fanout,
}


# =============================================================================
# Posture detection — the deployed SOLVER_ENGINE, off the Workers settings API
# =============================================================================

# The deployed-settings reader moved to _smoke_lib (delegation-smoke's
# preflight reads the same API); these names stay for callers and tests.
WORKER_NAME = _smoke_lib.WORKER_NAME
DEFAULT_ACCOUNT_ID = _smoke_lib.DEFAULT_ACCOUNT_ID
script_name_for = _smoke_lib.script_name_for
fetch_deployed_vars = _smoke_lib.fetch_deployed_vars
# The runtime's own default when the var is unset (worker/src/env.ts).
DEFAULT_SOLVER_ENGINE = "container"
POSTURE_PHASES = ("container", "shadow", "fallback", "worker")


def phase_for_posture(deployed_vars: dict[str, str]) -> str:
    """The phase whose assertions match the deployed SOLVER_ENGINE (absent ->
    the runtime default "container"). An unrecognised value is the typo case
    E0 exists for — refuse rather than guess (the worker would fall back to
    "container" and the container phase would then pass, masking it)."""
    value = deployed_vars.get("SOLVER_ENGINE", DEFAULT_SOLVER_ENGINE)
    assert value in POSTURE_PHASES, (
        f"P0: deployed SOLVER_ENGINE={value!r} is not a recognised mode "
        f"({'/'.join(POSTURE_PHASES)}) — the worker falls back to \"container\" on a typo; "
        f"fix worker/wrangler.toml and redeploy"
    )
    return value


# The phases that need the solver container behind the SOLVER binding. The
# local e2e stack runs the engine only (SOLVER_ENGINE="worker", plan decision
# L6), so these stay live-only there.
LIVE_ONLY_PHASES = ("container", "shadow", "fallback")


def read_deployed_posture(account_id: str, wrangler_env: str, *, environ=None,
                          http_get=None) -> dict[str, str]:
    """The deployed plain-text vars. Live: the Workers settings API for the
    env's script, with CLOUDFLARE_API_TOKEN (required). SMOKE_TARGET=local:
    the launcher's /__local/vars (fetch_deployed_vars's local branch), no
    token and no deployed script name; local-smoke blanks the token."""
    env = os.environ if environ is None else environ
    kw = {"environ": env} | ({"http_get": http_get} if http_get is not None else {})
    if _smoke_lib.is_local_target(env):
        return fetch_deployed_vars("", "", "", **kw)
    token = env.get("CLOUDFLARE_API_TOKEN")
    if not token:
        raise SystemExit("missing required env var: CLOUDFLARE_API_TOKEN")
    return fetch_deployed_vars(account_id, script_name_for(wrangler_env), token, **kw)


def local_phase_refusal(phase: str, environ=None) -> str | None:
    """Why `phase` can't run under SMOKE_TARGET=local (None: it can). The
    local stack has no solver container, so container/shadow/fallback are
    live-only; worker and fanout run on the in-process engine."""
    if _smoke_lib.is_local_target(environ) and phase in LIVE_ONLY_PHASES:
        return (f"--phase {phase} is live-only: it needs the solver container, and the local stack "
                f"runs the engine only (SOLVER_ENGINE=\"worker\", decision L6)")
    return None


# The runtime default when SOLVER_ENGINE_FANOUT_MIN_CHUNKS is unset or
# unparseable (worker/src/engine/fanout.ts FANOUT_MIN_CHUNKS_DEFAULT).
DEFAULT_FANOUT_MIN_CHUNKS = 24


def _deployed_min_chunks(raw: str | None) -> int:
    """fanoutMinChunks(): unset/blank/unparseable -> the default; a value
    below 1 clamps up to 1."""
    try:
        n = math.floor(float(raw)) if raw is not None and raw.strip() else None
    except ValueError:
        n = None
    if n is None or math.isnan(n):
        return DEFAULT_FANOUT_MIN_CHUNKS
    return max(1, n)


def posture_matches(
    pinned: str, deployed: dict[str, str], seeded_chunks: int | None = None,
) -> tuple[bool, str]:
    """Whether the deployed vars are the posture a pinned `--phase` asserts.
    Plain phases need SOLVER_ENGINE (unset = "container") to equal the phase.
    fanout needs an engine-serving mode (worker/fallback), the fan-out flag
    "true", and a chunk threshold the seeded week clears. Returns (ok, why)."""
    engine = deployed.get("SOLVER_ENGINE", DEFAULT_SOLVER_ENGINE)
    if pinned != "fanout":
        if engine != pinned:
            return False, (
                f"--phase {pinned} but the deployed SOLVER_ENGINE is {engine!r}"
            )
        return True, ""
    if engine not in ("worker", "fallback"):
        return False, (
            f"--phase fanout needs SOLVER_ENGINE worker or fallback; deployed {engine!r}"
        )
    if deployed.get("SOLVER_ENGINE_FANOUT", "").strip() != "true":
        return False, (
            f"--phase fanout needs SOLVER_ENGINE_FANOUT=\"true\"; deployed "
            f"{deployed.get('SOLVER_ENGINE_FANOUT')!r}"
        )
    min_chunks = _deployed_min_chunks(deployed.get("SOLVER_ENGINE_FANOUT_MIN_CHUNKS"))
    if seeded_chunks is not None and min_chunks > seeded_chunks:
        return False, (
            f"--phase fanout: deployed SOLVER_ENGINE_FANOUT_MIN_CHUNKS={min_chunks} exceeds "
            f"the {seeded_chunks} chunks this run seeds, so the gate could stay shut"
        )
    return True, ""


def terminal_line(events: list[tuple[str, dict]] | None) -> str:
    """The run's last line. A --no-tail run checked only the D1 half, so it
    must not end like a full pass (the runner reads this line)."""
    return "PARTIAL PASS (log checks skipped)" if events is None else "ALL PASS"


def sweep_leftovers(sched: SchedulerClient) -> int:
    """Delete enginesmoke tasks a crashed earlier run left behind."""
    r = sched.request("GET", "/v1/tasks")
    r.raise_for_status()
    ids = leftover_task_ids(r.json().get("tasks", []))
    for tid in ids:
        dr = sched.request("DELETE", f"/v1/tasks/{tid}")
        assert dr.status_code in (200, 204, 404), (
            f"STARTUP: DELETE leftover task {tid}: {dr.status_code} {_trunc(dr.text)}"
        )
    return len(ids)


def cleanup(sched: SchedulerClient, task_ids: list[str], plan_hash: str | None) -> bool:
    """Delete this run's fixtures and its proposed plan, then VERIFY: no
    tagged task is left on a re-list and the plan reads 404. Never raises (it
    runs in `finally` and must not mask an in-flight AssertionError)."""
    if not task_ids and not plan_hash:
        return True  # nothing was seeded (e.g. the whoami guard refused)
    ok = True
    try:
        for tid in task_ids:
            r = sched.request("DELETE", f"/v1/tasks/{tid}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/tasks/{tid} returned {r.status_code}", file=sys.stderr)
                ok = False
        if plan_hash:
            r = sched.request("DELETE", f"/v1/plans/{plan_hash}")
            if r.status_code not in (200, 204, 404):
                print(f"CLEANUP: WARNING — DELETE /v1/plans/{plan_hash} returned {r.status_code}",
                      file=sys.stderr)
                ok = False
            r = sched.request("GET", f"/v1/plans/{plan_hash}")
            if r.status_code != 404:
                print(f"CLEANUP: WARNING — plan {plan_hash} still reads {r.status_code} after DELETE",
                      file=sys.stderr)
                ok = False
        r = sched.request("GET", "/v1/tasks")
        r.raise_for_status()
        left = leftover_task_ids(r.json().get("tasks", []))
        if left:
            print(f"CLEANUP: WARNING — {len(left)} [enginesmoke] task(s) still listed: {left}",
                  file=sys.stderr)
            ok = False
    except Exception as e:
        print(f"CLEANUP: WARNING — raised {e!r}", file=sys.stderr)
        ok = False
    if ok:
        print(f"CLEANUP PASS — {len(task_ids)} seeded task(s)"
              f"{' and plan ' + plan_hash[:12] if plan_hash else ''} deleted; re-list shows none")
    return ok


def main() -> None:
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(
        description="Live smoke for SOLVER_ENGINE (runbook §P). One phase per run.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Without --phase the deployed SOLVER_ENGINE is read off the Workers "
            "settings API and its phase asserted; with it, the deployment must "
            "already match. This script never edits wrangler.toml and never deploys."
        ),
    )
    parser.add_argument(
        "--phase", choices=sorted(PHASES),
        help="pin the phase to assert (the deployed posture is still read and must "
             "match); default: read the deployed SOLVER_ENGINE off the Workers settings "
             "API and assert that phase (fanout is never inferred — pass it explicitly)",
    )
    parser.add_argument(
        "--account-id", default=os.environ.get("CLOUDFLARE_ACCOUNT_ID", DEFAULT_ACCOUNT_ID),
        help="Cloudflare account for posture detection (default: $CLOUDFLARE_ACCOUNT_ID or the optical account)",
    )
    parser.add_argument(
        "--tail-log", metavar="PATH",
        help="read log lines from an existing `wrangler tail --format json` capture "
             "instead of spawning one",
    )
    parser.add_argument(
        "--no-tail", action="store_true",
        help="skip every log assertion (D1 assertions still run, and each skipped "
             "check prints SKIP)",
    )
    parser.add_argument(
        "--settle-seconds", type=float, default=10.0,
        help="how long to keep tailing after the resolve returns, so the log "
             "pipeline can deliver (default: 10)",
    )
    parser.add_argument(
        "--wrangler-env", default=os.environ.get("SMOKE_WRANGLER_ENV", "dev"),
        help="wrangler env for tail/d1 (default: $SMOKE_WRANGLER_ENV or dev)",
    )
    parser.add_argument(
        "--monday", metavar="YYYY-MM-DD",
        help="resolve this week instead of the first Monday 21+ days out",
    )
    args = parser.parse_args()

    if args.tail_log and args.no_tail:
        parser.error("--tail-log and --no-tail are mutually exclusive")

    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    db_id = req("D1_DATABASE_ID")
    assert_dev_db(db_id)
    assert_env_consistent(url, db_id)
    ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    sched = SchedulerClient(ident)
    d1 = d1_for_db_id(db_id, REPO_ROOT)

    monday = date.fromisoformat(args.monday) if args.monday else next_blank_monday(
        datetime.now(timezone.utc).date()
    )
    window_start = f"{monday.isoformat()}T00:00"
    run_id = uuid.uuid4().hex[:8]
    bodies = task_bodies(run_id, window_start, crowded=(args.phase == "fanout"))
    seeded_chunks = seeded_chunk_count(bodies)

    # The posture is ALWAYS read (E6): unpinned, it picks the phase; pinned,
    # it must agree, so a mismatch fails here with the cause named instead of
    # as a confusing S1/F1 later.
    refusal = local_phase_refusal(args.phase) if args.phase else None
    if refusal:
        print(f"P0 SKIP — {refusal}")
        sys.exit(2)
    try:
        deployed = read_deployed_posture(args.account_id, args.wrangler_env)
    except RuntimeError as e:
        raise RuntimeError(f"P0: could not read the deployed posture: {e}") from None
    fanout = deployed.get("SOLVER_ENGINE_FANOUT", "false")
    min_chunks = deployed.get("SOLVER_ENGINE_FANOUT_MIN_CHUNKS", "24")
    posture = (
        f"SOLVER_ENGINE={deployed.get('SOLVER_ENGINE', DEFAULT_SOLVER_ENGINE)!r} "
        f"SOLVER_ENGINE_FANOUT={fanout!r} SOLVER_ENGINE_FANOUT_MIN_CHUNKS={min_chunks!r}"
    )
    phase = args.phase
    if phase is None:
        phase = phase_for_posture(deployed)
        print(f"P0 PASS — deployed posture: {posture} -> phase {phase}")
        if fanout == "true" and phase in ("worker", "fallback"):
            print(
                "P0 NOTE — fan-out is deployed but never inferred: `--phase fanout` exercises "
                "the RPC path (it seeds the crowded week itself)",
                file=sys.stderr,
            )
    else:
        ok, why = posture_matches(phase, deployed, seeded_chunks)
        assert ok, f"P0: {why} ({posture})" + (
            "" if phase == "fanout" else f" — {_flag_hint(phase)}"
        )
        print(f"P0 PASS — deployed posture matches --phase {phase}: {posture}")

    tail: TailCapture | None = None
    task_ids: list[str] = []
    plan_hash: str | None = None
    events: list[tuple[str, dict]] | None = None
    cleaned = False
    try:
        r = sched.request("GET", "/v1/whoami")
        r.raise_for_status()
        active = r.json()
        if active.get("email") != ident.expected_email:
            sys.exit(
                f"active account {active.get('email')!r} != A_EXPECTED_EMAIL "
                f"{ident.expected_email!r}; refusing to run"
            )
        owner = active["email"]
        print(f"phase: {phase} · active account: {owner} · env: {args.wrangler_env}")

        swept = sweep_leftovers(sched)
        print(f"STARTUP PASS — {swept} leftover [enginesmoke] task(s) swept")

        # E1 — seed the target week so every phase solves real demand.
        for b in bodies:
            r = sched.request("POST", "/v1/tasks", json=b)
            assert r.status_code in (200, 201), (
                f"SEED: POST /v1/tasks: {r.status_code} {_trunc(r.text)}"
            )
            task_ids.append(r.json()["id"])
        print(f"SEED PASS — {len(task_ids)} [enginesmoke] task(s) / {seeded_chunks} chunk(s) "
              f"seeded into the week of {monday} (run {run_id})")

        if args.tail_log:
            print(f"log source: {args.tail_log} (pre-captured)")
        elif args.no_tail:
            print("log source: none (--no-tail) — log assertions will be SKIPped, not passed")
        else:
            tail = open_tail(args.wrangler_env)
            # The probe generates the event a silent json-mode tail needs
            # before it can be declared ready (GET / is the worker's health
            # route — unauthenticated, no side effects).
            tail.start(probe=lambda: sched.request("GET", "/"))
            source = ("local log sink" if _smoke_lib.is_local_target()
                      else f"wrangler tail --env {args.wrangler_env}")
            print(f"log source: {source} -> {tail.path}")

        # A minute of slack on the lower bound absorbs clock skew between this
        # machine and the edge; `window_start` + owner + trigger identify the
        # row.
        since = js_iso(datetime.now(timezone.utc) - timedelta(minutes=1))

        status, body = post_resolve(sched, monday)
        if status == 502:
            print(f"NOTE — first resolve attempt 502 (cold solver?): {_trunc(body)} — retrying once")
            status, body = post_resolve(sched, monday)
        if status == 200:
            plan_hash = body.get("plan_hash")
        assert status == 200, (
            f"R1: POST /v1/resolve (week of {monday}): expected 200, got {status} {_trunc(body)}"
            + (
                " — a 422 means the seeded week plus the account's own backlog is "
                "infeasible (clear tasks/task_templates in dev D1, runbook §D) rather "
                "than an engine fault"
                if status == 422 else ""
            )
        )
        ids = set(task_ids)
        assert seeded_all_placed(body.get("schedule", []), body.get("dropped", []), ids), (
            f"R1: seeded task(s) in neither schedule nor dropped: "
            f"{sorted(ids - {c.get('task_id') for c in body.get('schedule', [])} - {d.get('task_id') for d in body.get('dropped', [])})}"
        )
        n_placed = len(ids & {c.get("task_id") for c in body.get("schedule", [])})
        print(f"R1 PASS — POST /v1/resolve 200 for the week of {monday}; every seeded task "
              f"accounted for ({n_placed} placed, {len(ids) - n_placed} dropped)")

        if tail is not None:
            time.sleep(args.settle_seconds)
            tail.stop()

        if not args.no_tail:
            events = parse_events(Path(args.tail_log) if args.tail_log else tail.path)

        check_unknown_mode(events)

        row = await_solver_call(d1, window_start, since, owner)
        assert n_tasks_ok(row, len(task_ids)), (
            f"R2: solver_calls.n_tasks={row.get('n_tasks')!r} < {len(task_ids)} seeded — the "
            f"solve did not see the seeded demand: {_trunc(row)}"
        )
        print(f"R2 PASS — solver_calls row {row['id']} saw {row['n_tasks']} task(s) "
              f"/ {row['n_chunks']} chunk(s) (>= {len(task_ids)} seeded)")
        PHASES[phase](row, events)

    finally:
        if tail is not None:
            tail.stop()
        try:
            cleaned = cleanup(sched, task_ids, plan_hash)
        finally:
            sched.close()

    if not cleaned:
        sys.exit("CLEANUP FAIL — fixtures or the proposed plan were not removed (see WARNING lines)")
    print(terminal_line(events))


if __name__ == "__main__":
    main()
