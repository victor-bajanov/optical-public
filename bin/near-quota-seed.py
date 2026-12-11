#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""The `near-quota` fixture's seed step (bin/fixtures/local/near-quota.toml;
card LS2): puts A one row short of every SR-02 per-owner quota, so
bin/local-scenarios/limits.py reaches each with a single create.

Run by bin/local-smoke.py when it builds the fixture's snapshot (a cache miss),
with the cast's tokens in its environment; never by hand. Local only: it
writes to the stack's own D1 (`wrangler d1 execute --local`), stamped on the
stack's virtual clock (GET /__local/clock), and refuses any other target.

What it writes, all for A, all inert and with `nq-` ids:
  tasks           QUOTA-1 rows, status done (every row counts, any status)
  task_templates  QUOTA-1 rows, active from 2099 (never materialised)
  projects        QUOTA-1 rows created a day ago (inside the 365-day window)
  polls           QUOTA-1 rows, cancelled, created a day ago
  calendar_feed_tokens  QUOTA-1 revoked rows created a day ago (revoked rows
                  count; the 10-active cap stays free)
"""
from __future__ import annotations

import importlib.util
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Mapping

BIN = Path(__file__).resolve().parent
REPO = BIN.parent


def _load(name: str, path: Path):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_smoke_lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
_local_clock = _load("_local_clock", BIN / "_local_clock.py")

UTC = timezone.utc
# The worker's quotas (bin/test_local_limits.py pins them to worker/src).
QUOTAS = {"tasks": 20_000, "templates": 500, "projects": 500, "polls": 2_000, "feeds": 1_000}
PREFIX = "nq-"


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit("REFUSING TO RUN: near-quota-seed.py seeds a local stack's D1 only "
                         "(bin/local-smoke.py runs it, with SMOKE_TARGET=local).")


def _iso(t: datetime) -> str:
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _rows(n: int) -> str:
    """A recursive CTE `seq(i)` of 1..n (SQLite's default depth allows it)."""
    return f"WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < {n}) "


def seed_statements(subject: str, now: datetime) -> list[str]:
    """One INSERT per table, each leaving `subject` exactly one row short of
    its quota. `now` is the stack's clock: the windowed rows are a day old."""
    owner = _smoke_lib.sql_str(subject)
    tag = _smoke_lib.sql_str(PREFIX + subject.split("@")[0] + "-")
    day_ago = _smoke_lib.sql_str(_iso(now - timedelta(days=1)))
    n = {k: v - 1 for k, v in QUOTAS.items()}
    return [
        _rows(n["tasks"]) +
        "INSERT INTO tasks (id, owner_subject, body, template_id, project_id, status, created_at, updated_at) "
        f"SELECT {tag} || 'task-' || i, {owner}, "
        f"json_object('id', {tag} || 'task-' || i, 'title', 'near-quota task ' || i, 'status', 'done'), "
        f"NULL, NULL, 'done', {day_ago}, {day_ago} FROM seq;",
        _rows(n["templates"]) +
        "INSERT INTO task_templates (id, owner_subject, body, active_from, active_until) "
        f"SELECT {tag} || 'tpl-' || i, {owner}, "
        f"json_object('id', {tag} || 'tpl-' || i, 'title', 'near-quota template ' || i, 'context', 'deep', "
        f"'rrule', 'FREQ=WEEKLY;BYDAY=MO', 'duration_minutes', 30, 'active_from', '2099-01-01', "
        f"'created_at', {day_ago}), '2099-01-01', NULL FROM seq;",
        _rows(n["projects"]) +
        "INSERT INTO projects (id, owner_subject, body) "
        f"SELECT {tag} || 'proj-' || i, {owner}, "
        f"json_object('id', {tag} || 'proj-' || i, 'title', 'near-quota project ' || i, 'created_at', {day_ago}) "
        "FROM seq;",
        _rows(n["polls"]) +
        "INSERT INTO polls (id, subject, title, duration_min, range_start, range_end, deadline_utc, location, "
        "status, created_at) "
        f"SELECT {tag} || 'poll-' || i, {owner}, 'near-quota poll ' || i, 30, '2026-01-05', '2026-01-09', "
        f"'2026-01-04T00:00:00.000Z', '{{\"kind\":\"phone\",\"detail\":null}}', 'cancelled', {day_ago} FROM seq;",
        _rows(n["feeds"]) +
        "INSERT INTO calendar_feed_tokens (id, owner_subject, token_hash, label, reveal_rules, created_at, "
        "revoked_at, actor_subject) "
        f"SELECT {tag} || 'feed-' || i, {owner}, {tag} || 'hash-' || i, 'near-quota feed ' || i, '[]', "
        f"{day_ago}, {day_ago}, NULL FROM seq;",
    ]


def main(argv: list[str] | None = None) -> int:
    require_local_target()
    url = _smoke_lib.req("SCHEDULER_URL").rstrip("/")
    subject = _smoke_lib.req("A_EXPECTED_EMAIL")
    now = datetime.fromisoformat(str(_local_clock.fetch_clock(url)["now"]).replace("Z", "+00:00"))
    d1 = _smoke_lib.DevD1(repo_root=REPO)
    for sql in seed_statements(subject, now):
        d1.execute(sql)
    print(f"near-quota-seed: {subject} one row short of {', '.join(f'{k} {v:,}' for k, v in QUOTAS.items())} "
          f"(clock {now.isoformat()})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
