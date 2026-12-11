# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""LS2 (local e2e smoke, internal design notes "Local-only
scenarios"): bin/local-scenarios/limits.py, the request-limits scenario (the
SR-02 write budget, body cap and quotas, the public read limiters, the
outbound mail cap, the pending-action cap and the meeting-find hourly
limits), its `near-quota` fixture and seed (bin/fixtures/local/near-quota.toml,
bin/near-quota-seed.py) and its registry entry.

Run: uv run bin/test_local_limits.py
"""
from __future__ import annotations

import importlib.util
import pathlib
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent
WORKER_SRC = REPO / "worker" / "src"


def _load(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("_smoke_lib", BIN / "_smoke_lib.py")
reg = _load("_smoke_registry", BIN / "_smoke_registry.py")
lm = _load("limits_scenario", BIN / "local-scenarios" / "limits.py")
seed = _load("near_quota_seed", BIN / "near-quota-seed.py")
ls = _load("local_smoke_for_limits", BIN / "local-smoke.py")

UTC = timezone.utc
NOW = datetime(2026, 11, 10, 0, 0, tzinfo=UTC)
A = "ga@example.test"


def _ts_const(path: str, name: str) -> int:
    m = re.search(rf"export const {name}\s*=\s*([0-9_]+)\s*;", (WORKER_SRC / path).read_text())
    assert m, f"{name} not found in {path}"
    return int(m.group(1).replace("_", ""))


# -- the numbers are the worker's ------------------------------------------------------


def test_quota_table_matches_the_worker_constants():
    want = {
        "tasks": _ts_const("db/d1.ts", "TASKS_ROW_QUOTA"),
        "templates": _ts_const("db/quotas.ts", "TEMPLATES_ROW_QUOTA"),
        "projects": _ts_const("db/quotas.ts", "PROJECTS_ROW_QUOTA"),
        "polls": _ts_const("db/quotas.ts", "POLLS_ROW_QUOTA"),
        "feeds": _ts_const("db/quotas.ts", "FEEDS_ROW_QUOTA"),
    }
    assert {q.resource: q.limit for q in lm.QUOTAS} == want
    assert seed.QUOTAS == want


def test_the_other_limits_are_the_worker_s():
    assert lm.MAX_BODY_BYTES == _ts_const("middleware/body-limit.ts", "V1_MAX_BODY_BYTES")
    assert lm.PENDING_CAP == _ts_const("db/pending-actions.ts", "PENDING_ACTION_LIVE_CAP")
    assert lm.FIND_HOURLY == _ts_const("meeting-find/config.ts", "DEFAULT_HOURLY_LIMIT")
    assert lm.FIND_ATTENDEE_CALLS == _ts_const("meeting-find/config.ts", "DEFAULT_ATTENDEE_HOURLY_CALLS")
    assert lm.FIND_REQUESTER_CALLS == _ts_const("meeting-find/config.ts", "DEFAULT_REQUESTER_HOURLY_CALLS")
    assert lm.MAIL_CAP == _ts_const("mail/outbound-cap.ts", "DEFAULT_OUTBOUND_MAIL_DAILY_CAP")
    toml = (REPO / "worker" / "wrangler.toml").read_text()
    for name, limit in (("V1_WRITE_LIMITER", lm.WRITE_BUDGET), ("PUBLIC_READ_IP_LIMITER", lm.READ_IP_LIMIT),
                        ("PUBLIC_READ_TARGET_LIMITER", lm.READ_TARGET_LIMIT)):
        blocks = re.findall(rf'name = "{name}"\s*\nnamespace_id = "\d+"\s*\nsimple = {{ limit = (\d+), period = 60 }}', toml)
        assert blocks and set(blocks) == {str(limit)}, (name, blocks)


# -- the near-quota seed ---------------------------------------------------------------


def _migrated() -> sqlite3.Connection:
    db = sqlite3.connect(":memory:")
    for f in sorted((REPO / "worker" / "migrations").glob("*.sql")):
        db.executescript(f.read_text())
    return db


def test_the_seed_leaves_every_quota_one_short_for_its_owner_only():
    db = _migrated()
    for sql in seed.seed_statements(A, NOW):
        db.executescript(sql)
    db.executescript("".join(seed.seed_statements("gb@example.test", NOW)[:1]))  # someone else's rows don't count
    counts = {r: db.execute(sql, params).fetchone()[0] for r, (sql, params) in lm.quota_count_queries(A, NOW).items()}
    assert counts == {r: n - 1 for r, n in seed.QUOTAS.items()}


def test_the_count_queries_use_the_worker_s_windows():
    """Projects, polls and feeds count only rows created in the last 365 days
    (db/quotas.ts quotaWindowStart); tasks and templates count every row."""
    db = _migrated()
    for sql in seed.seed_statements(A, NOW - timedelta(days=366)):
        db.executescript(sql)
    counts = {r: db.execute(sql, params).fetchone()[0] for r, (sql, params) in lm.quota_count_queries(A, NOW).items()}
    assert counts["tasks"] == seed.QUOTAS["tasks"] - 1
    assert counts["templates"] == seed.QUOTAS["templates"] - 1
    assert counts["projects"] == counts["polls"] == counts["feeds"] == 0


def test_seeded_rows_are_inert_and_recognisable():
    db = _migrated()
    for sql in seed.seed_statements(A, NOW):
        db.executescript(sql)
    assert db.execute("SELECT COUNT(*) FROM tasks WHERE status != 'done'").fetchone()[0] == 0
    assert db.execute("SELECT COUNT(*) FROM polls WHERE status != 'cancelled'").fetchone()[0] == 0
    assert db.execute("SELECT COUNT(*) FROM calendar_feed_tokens WHERE revoked_at IS NULL").fetchone()[0] == 0
    assert db.execute("SELECT MIN(active_from) FROM task_templates").fetchone()[0] >= "2099-01-01"
    for table in ("tasks", "task_templates", "projects", "polls", "calendar_feed_tokens"):
        assert db.execute(f"SELECT COUNT(*) FROM {table} WHERE id NOT LIKE 'nq-%'").fetchone()[0] == 0, table


def test_the_near_quota_fixture_is_a_valid_n1_fixture():
    fx = ls.load_fixture("near-quota")
    assert fx.description and fx.provider == "any" and fx.mint == "build" and fx.profile is None
    assert set(fx.letters) == {"A", "B"}
    assert fx.seed == (ls.SeedStep("near-quota-seed.py"),)
    assert ls.harness_path("near-quota-seed.py") == BIN / "near-quota-seed.py"
    for prov in ls.PROVIDERS:
        assert ls.resolve_fixture("near-quota", prov).name == "near-quota"


def test_the_seed_refuses_any_target_but_local():
    with pytest.raises(SystemExit, match="local"):
        seed.require_local_target({"SMOKE_TARGET": "dev"})


# -- pure verdicts -----------------------------------------------------------------------


def test_require_local_target_refuses_live_targets():
    with pytest.raises(SystemExit, match="local-only"):
        lm.require_local_target({"SMOKE_TARGET": "dev"})
    with pytest.raises(SystemExit, match="local-only"):
        lm.require_local_target({})


@pytest.mark.parametrize("wall,need,want", [
    (120.5, 10, 0.0),        # early in a window with room: go now
    (120.0, 10, 0.3),        # right on the boundary: wait the lead
    (170.0, 10, 10.3),       # 10 s left, needs 10: next window
    (179.9, 5, 0.4),         # 0.1 s left: next window plus the lead
    (161.0, 15, 0.0),        # 19 s left, needs 15: go now
])
def test_burst_start_delay_starts_a_burst_inside_one_fixed_window(wall, need, want):
    assert lm.burst_start_delay(wall, need) == pytest.approx(want, abs=1e-6)


def test_burst_start_delay_refuses_a_burst_longer_than_a_window():
    with pytest.raises(ValueError):
        lm.burst_start_delay(0.0, 60)


@pytest.mark.parametrize("start,end,crossed", [
    (120.3, 140.0, False), (120.3, 179.99, False), (120.3, 180.0, True), (170.0, 185.0, True), (0.5, 0.6, False),
])
def test_window_crossed_compares_fixed_windows(start, end, crossed):
    assert lm.window_crossed(start, end) is crossed


def test_the_burst_clock_is_the_virtual_one():
    """Miniflare's rate limiter runs in the worker's isolate, whose Date is the
    virtual clock (worker/local/clock-boot.ts): windows follow now_ms, never
    now_ms - offset_ms."""
    clock = {"now_ms": 1_794_000_020_000, "offset_ms": -735_547_517}
    assert lm.limiter_now_s(clock) == pytest.approx(1_794_000_020.0)


def test_burst_problem_pins_the_exact_boundary():
    assert lm.burst_problem([400] * 600 + [429], 600) is None
    assert "before the limit" in lm.burst_problem([400] * 599 + [429, 429], 600)
    assert "#601" in lm.burst_problem([400] * 601, 600)
    assert "expected 601" in lm.burst_problem([400] * 10, 600)


def test_rate_limited_problem():
    ok = lm.rate_limited_problem(429, {"retry-after": "60"}, {"error": "rate_limited"})
    assert ok is None
    assert "Retry-After" in lm.rate_limited_problem(429, {}, {"error": "rate_limited"})
    assert "429" in lm.rate_limited_problem(200, {"retry-after": "60"}, {})
    assert "rate_limited" in lm.rate_limited_problem(429, {"retry-after": "60"}, {"error": "other"})


def test_quota_refusal_problem():
    assert lm.quota_refusal_problem(409, {"error": "quota_exceeded", "resource": "tasks", "limit": 20000},
                                    "tasks", 20000) is None
    assert "409" in lm.quota_refusal_problem(201, {}, "tasks", 20000)
    assert "limit" in lm.quota_refusal_problem(409, {"error": "quota_exceeded", "resource": "tasks", "limit": 1},
                                               "tasks", 20000)
    assert "resource" in lm.quota_refusal_problem(409, {"error": "quota_exceeded", "resource": "polls",
                                                        "limit": 20000}, "tasks", 20000)


def test_audit_seed_sql_inserts_n_tagged_rows_inside_the_rolling_hour():
    db = _migrated()
    sql = lm.audit_seed_sql("tag1", n=7, action="meeting_find_attendee_read", subject="x@example.test",
                            actor=A, at=NOW - timedelta(minutes=5))
    db.executescript(sql)
    rows = db.execute("SELECT id, subject, actor, action, source, created_at FROM audit_log").fetchall()
    assert len(rows) == 7 and len({r[0] for r in rows}) == 7
    assert all(r[0].startswith("ls2-tag1-") and r[1:4] == ("x@example.test", A, "meeting_find_attendee_read")
               for r in rows)
    assert all(r[5] == "2026-11-09T23:55:00.000Z" for r in rows)
    assert lm.audit_seed_sql("t", n=0, action="a", subject="s", actor="a", at=NOW) == ""


def test_distinct_ips_never_repeat_and_stay_in_documentation_ranges():
    ips = lm.distinct_ipv4(300)
    assert len(set(ips)) == 300
    assert all(ip.startswith(("192.0.2.", "198.51.100.", "203.0.113.")) for ip in ips)


def test_ipv6_pair_shares_a_64_and_the_third_does_not():
    a, b, c = lm.IPV6_SAME_64 + (lm.IPV6_OTHER_64,)
    assert a.split("::")[0] == b.split("::")[0] and a != b
    assert not c.startswith(a.split("::")[0] + "::")


# -- the registry entry ------------------------------------------------------------------


def test_limits_is_registered_local_only_on_both_providers_from_near_quota():
    h = reg.HARNESSES["limits"]
    assert h.script == "bin/local-scenarios/limits.py"
    assert (REPO / h.script).is_file()
    assert {m.provider for m in h.modes} == {"google", "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,)
        assert reg.mode_runs_on(m, reg.LOCAL_TARGET)
        for live in (t for t in reg.TARGETS if not reg.is_local(t)):
            assert not reg.mode_runs_on(m, live), (m.name, live)
    assert h.parser == "colon" and h.token_destructive_prefixes == ()
    assert tuple(h.known_labels) == lm.STEPS
    assert h.local_fixture == "near-quota"
    argv = reg.local_argv(h, "microsoft", ["--provider", "microsoft"], {})
    assert argv[argv.index("--fixture") + 1] == "near-quota"
    assert argv[-1] == "limits.py --provider microsoft"
    # Every other harness keeps today's argv (no --fixture: local-smoke's default).
    assert "--fixture" not in reg.local_argv(reg.HARNESSES["config-smoke"], "default", [], {})


def test_limits_output_parses_with_its_registered_grammar():
    results = [lib.StepResult(s, True, 0.5) for s in lm.STEPS]
    text = "\n".join(lm.summary_lines(results, list(lm.STEPS)))
    parsed = reg._parse_with(reg.HARNESSES["limits"].parser, text)
    assert [p.label for p in parsed] == list(lm.STEPS)


def test_the_limits_suite_group_starts_from_near_quota():
    suites = ls.load_suites()
    group = suites["groups"]["limits"]
    assert "pending" not in group
    specs = [ls.RunSpec.from_entry(e) for e in group["runs"]]
    assert [(s.name, s.args, s.fixture) for s in specs] == [("limits.py", ("--provider", "{provider}"), "near-quota")]


def test_limits_destroys_nothing():
    assert ls.harness_destroys(BIN / "local-scenarios" / "limits.py") == ()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
