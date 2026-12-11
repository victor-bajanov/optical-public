# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""H2 (local e2e smoke, internal design notes): the
deployed-vars, tail, cron and Turnstile backends of the `local` target.

Under SMOKE_TARGET=local (card H1's seam):

- deployed vars come from `GET <worker origin>/__local/vars`, a launcher
  endpoint answering in the Workers settings API's own shape, parsed by the
  same code; never the Cloudflare API, never a token.
- `wrangler tail --format json` is replaced by the launcher's JSONL log sink
  `<SMOKE_LOCAL_STATE>/worker-log.jsonl` (one tail-shaped record per line),
  read from the offset where a step started.
- `force_scheduled_cron` GETs Miniflare's `/cdn-cgi/handler/scheduled?cron=`
  (S0 findings: Miniflare has no `/__scheduled`) on the already-running
  local worker and returns the sink lines the forced run wrote; no `wrangler
  dev`, no port check.
- booking-smoke's TURNSTILE_SECRET swap and restore are a recorded SKIP.

The deployed targets keep today's exact URLs, headers and commands.

Run: uv run bin/test_smoke_local_backends.py
"""
from __future__ import annotations

import importlib.util
import itertools
import json
import pathlib
import sys

import httpx
import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent

_LOCAL_VARS = (
    "SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE",
    "SMOKE_LOCAL_UPSTREAM", "SMOKE_LOCAL_WRANGLER_ENV", "SCHEDULER_URL",
    "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID",
)
_FAKE = "http://127.0.0.1:8788"
_WORKER = "http://127.0.0.1:8790"
_counter = itertools.count()


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for v in _LOCAL_VARS:
        monkeypatch.delenv(v, raising=False)


@pytest.fixture
def state(tmp_path):
    d = tmp_path / "state"
    d.mkdir()
    return d


def _fresh_lib():
    return _load(f"smoke_local_backends_lib_{next(_counter)}", "_smoke_lib.py")


lib = _fresh_lib()


@pytest.fixture
def local(monkeypatch, state):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", _FAKE)
    monkeypatch.setenv("SCHEDULER_URL", _WORKER)
    return _fresh_lib()


# The Workers settings API body the live parser reads (result.bindings[],
# plain_text bindings carry `text`; secrets carry no value). /__local/vars
# answers in exactly this shape.
_SETTINGS_BODY = {"success": True, "errors": [], "messages": [], "result": {"bindings": [
    {"type": "plain_text", "name": "SOLVER_ENGINE", "text": "worker"},
    {"type": "plain_text", "name": "OWNED_MEETINGS_ENABLED", "text": "true"},
    {"type": "secret_text", "name": "HMAC_KEY"},
    {"type": "d1", "name": "DB", "id": "local"},
]}}


def _no_network(*_a, **_k):
    raise AssertionError("a local run must not reach the network here")


# =============================================================================
# Deployed vars
# =============================================================================

def test_live_fetch_deployed_vars_is_unchanged():
    seen = {}

    def fake_get(url, headers):
        seen.update(url=url, headers=headers)
        return 200, _SETTINGS_BODY

    out = lib.fetch_deployed_vars("acct", lib.script_name_for("dev"), "cf-tok", http_get=fake_get)
    assert out == {"SOLVER_ENGINE": "worker", "OWNED_MEETINGS_ENABLED": "true"}
    assert seen == {
        "url": "https://api.cloudflare.com/client/v4/accounts/acct/workers/scripts/"
               "weekly-scheduling-assistant-dev/settings",
        "headers": {"Authorization": "Bearer cf-tok", "Accept": "application/json"},
    }


def test_live_script_name_is_unchanged():
    assert lib.script_name_for("dev") == "weekly-scheduling-assistant-dev"
    assert lib.script_name_for("blk") == "weekly-scheduling-assistant-blk"


def test_script_name_for_refuses_the_local_target_name():
    # There is no deployed script behind the local stack; a name built for it
    # could only ever reach the Cloudflare API.
    with pytest.raises(SystemExit, match="local"):
        lib.script_name_for("local")


def test_local_vars_read_the_launcher_endpoint_in_settings_api_shape(local):
    seen = {}

    def fake_get(url, headers):
        seen.update(url=url, headers=headers)
        return 200, _SETTINGS_BODY

    assert local.fetch_local_vars(http_get=fake_get) == {
        "SOLVER_ENGINE": "worker", "OWNED_MEETINGS_ENABLED": "true",
    }
    assert seen["url"] == f"{_WORKER}/__local/vars"
    assert "Authorization" not in seen["headers"]


def test_local_fetch_deployed_vars_never_calls_cloudflare(local):
    seen = []

    def fake_get(url, headers):
        seen.append((url, headers))
        return 200, _SETTINGS_BODY

    out = local.fetch_deployed_vars("acct", "weekly-scheduling-assistant-dev", "cf-tok", http_get=fake_get)
    assert out["SOLVER_ENGINE"] == "worker"
    assert [u for u, _ in seen] == [f"{_WORKER}/__local/vars"]
    assert all("Authorization" not in h for _, h in seen)


def test_local_vars_fail_closed(local):
    with pytest.raises(RuntimeError, match="/__local/vars"):
        local.fetch_local_vars(http_get=lambda u, h: (404, {}))
    with pytest.raises(RuntimeError, match="/__local/vars"):
        local.fetch_local_vars(http_get=lambda u, h: (200, {"success": False, "errors": []}))


@pytest.mark.parametrize("url", ["https://scheduler-dev.example.com", "", "http://10.0.0.1:8787"])
def test_local_vars_refuse_a_non_loopback_worker(local, monkeypatch, url):
    monkeypatch.setenv("SCHEDULER_URL", url)
    with pytest.raises(SystemExit, match="loopback"):
        local.fetch_local_vars(http_get=_no_network)


def test_local_worker_origin_strips_the_path(local, monkeypatch):
    monkeypatch.setenv("SCHEDULER_URL", "http://localhost:8790/")
    assert local.local_worker_origin() == "http://localhost:8790"


def test_local_vars_default_transport_has_the_documented_contract():
    doc = lib.fetch_local_vars.__doc__ or ""
    for needle in ("/__local/vars", "plain_text", "result", "bindings", "success"):
        assert needle in doc


# --- regression-smoke's owned-meetings flag reader --------------------------

regsmoke = _load("smoke_local_backends_regsmoke", "regression-smoke.py")


def test_regression_owned_meetings_flag_reads_local_vars_without_a_token(monkeypatch, state):
    env = {"SMOKE_TARGET": "local", "SMOKE_LOCAL_STATE": str(state),
           "SMOKE_LOCAL_UPSTREAM": _FAKE, "SCHEDULER_URL": _WORKER}
    seen = []

    def local_get(url, headers):
        seen.append(url)
        return 200, _SETTINGS_BODY

    value, err = regsmoke._read_owned_meetings_flag(
        "local", environ=env, fetch=lambda *a: pytest.fail("no Cloudflare fetch under local"),
        http_get=local_get,
    )
    assert (value, err) == ("true", None)
    assert seen == [f"{_WORKER}/__local/vars"]


def test_regression_owned_meetings_flag_live_still_needs_the_token():
    value, err = regsmoke._read_owned_meetings_flag("dev", environ={}, fetch=lambda *a: pytest.fail("no fetch"))
    assert value is None and "CLOUDFLARE_API_TOKEN" in err


# --- ms-smoke ----------------------------------------------------------------

ms = _load("smoke_local_backends_ms", "ms-smoke.py")


def test_ms_read_flags_live_reads_the_deployed_script():
    seen = {}

    def fetch(account, script, token):
        seen.update(account=account, script=script, token=token)
        return {"MS_PROVIDER_ENABLED": "true"}

    env = type("E", (), {"cloudflare_account_id": "acct", "wrangler_env": "blk",
                         "cloudflare_api_token": "cf"})()
    assert ms.read_deployed_flags(env, environ={}, fetch=fetch) == {"MS_PROVIDER_ENABLED": "true"}
    assert seen == {"account": "acct", "script": "weekly-scheduling-assistant-blk", "token": "cf"}


def test_ms_read_flags_local_reads_the_launcher(state):
    environ = {"SMOKE_TARGET": "local", "SMOKE_LOCAL_STATE": str(state),
               "SMOKE_LOCAL_UPSTREAM": _FAKE, "SCHEDULER_URL": _WORKER}
    env = type("E", (), {"cloudflare_account_id": "acct", "wrangler_env": "local",
                         "cloudflare_api_token": None})()
    seen = []

    def local_get(url, headers):
        seen.append(url)
        return 200, _SETTINGS_BODY

    out = ms.read_deployed_flags(env, environ=environ, fetch=lambda *a: pytest.fail("no CF"),
                                 http_get=local_get)
    assert out["OWNED_MEETINGS_ENABLED"] == "true"
    assert seen == [f"{_WORKER}/__local/vars"]


def test_ms_needs_no_cloudflare_token_under_local(state):
    environ = {"SMOKE_TARGET": "local"}
    assert ms.deployed_vars_token_problem(["1"], None, environ) is None
    assert "CLOUDFLARE_API_TOKEN" in ms.deployed_vars_token_problem(["1"], None, {})
    assert ms.deployed_vars_token_problem(["1"], "cf", {}) is None
    assert ms.deployed_vars_token_problem(["2"], None, {}) is None


# =============================================================================
# Tail: the launcher's JSONL sink
# =============================================================================

def _record(message: list, **extra) -> str:
    rec = {"outcome": "ok", "scriptName": "local", "eventTimestamp": 1,
           "event": extra.pop("event", {"request": {"url": "http://127.0.0.1/", "method": "GET"}}),
           "logs": [{"message": message, "level": "info", "timestamp": 1}],
           "exceptions": []}
    rec.update(extra)
    return json.dumps(rec) + "\n"


def test_local_log_sink_path(local, state):
    assert local.local_log_sink() == state / "worker-log.jsonl"


def test_local_tail_sees_only_lines_after_start(local, state):
    sink = state / "worker-log.jsonl"
    sink.write_text(_record(["before"]))
    tail = local.LocalLogTail()
    tail.start(probe=_no_network)  # no attach wait: the sink is a file
    with sink.open("a") as f:
        f.write(_record(["solver_shadow {\"a\":1}"]))
    text = tail.stop()
    assert "before" not in text
    assert "solver_shadow" in text
    assert tail.path.read_text() == text


def test_local_tail_ignores_a_half_written_last_line(local, state):
    sink = state / "worker-log.jsonl"
    tail = local.LocalLogTail()
    tail.start()
    full = _record(["one"])
    with sink.open("a") as f:
        f.write(full + '{"logs": [')
    assert tail.read() == full


def test_local_tail_before_the_sink_exists_reads_from_its_start(local, state):
    tail = local.LocalLogTail()
    tail.start()
    (state / "worker-log.jsonl").write_text(_record(["first"]))
    assert "first" in tail.stop()


def test_local_tail_restarts_after_a_truncated_sink(local, state):
    sink = state / "worker-log.jsonl"
    sink.write_text(_record(["old"]) * 5)
    tail = local.LocalLogTail()
    tail.start()
    sink.write_text(_record(["after-restore"]))
    text = tail.read()
    assert "after-restore" in text and "old" not in text


def test_local_tail_started_mid_write_skips_the_fragment(local, state):
    sink = state / "worker-log.jsonl"
    earlier = _record(['solver_shadow {"stale":true}'])
    cut = len(earlier) // 2
    sink.write_text(_record(["done"]) + earlier[:cut])  # launcher mid-write
    tail = local.LocalLogTail()
    tail.start()
    with sink.open("a") as f:
        f.write(earlier[cut:] + _record(["fresh"]))
    text = tail.read()
    assert "stale" not in text and text == _record(["fresh"])


def test_local_tail_restarts_after_truncation_then_regrowth(local, state):
    sink = state / "worker-log.jsonl"
    sink.write_text(_record(["old-1"]) + _record(["old-2"]))
    tail = local.LocalLogTail()
    tail.start()
    # A restore truncates the sink and the worker writes more than before,
    # past the saved offset, before the step reads.
    sink.write_text("".join(_record([f"new-{i}"]) for i in range(5)))
    text = tail.read()
    assert "old-" not in text
    assert all(f"new-{i}" in text for i in range(5))


def test_local_tail_restarts_after_the_sink_is_replaced(local, state):
    sink = state / "worker-log.jsonl"
    sink.write_text(_record(["aaaa"]))
    tail = local.LocalLogTail()
    tail.start()
    replacement = state / "next.jsonl"
    replacement.write_text(_record(["aaaa"]) + _record(["bbbb"]))
    replacement.replace(sink)  # same leading bytes, new file
    assert tail.read() == _record(["aaaa"]) + _record(["bbbb"])


def test_local_tail_keep_false_leaves_no_file(local, state):
    tail = local.LocalLogTail(keep=False)
    tail.start()
    (state / "worker-log.jsonl").write_text(_record(["x"]))
    assert "x" in tail.stop()
    assert not tail.path.exists()


def test_local_tail_refused_on_a_live_target():
    with pytest.raises(SystemExit, match="SMOKE_TARGET=local"):
        lib.LocalLogTail()


engine = _load("smoke_local_backends_engine", "engine-smoke.py")
mfs = _load("smoke_local_backends_mfs", "meeting-find-smoke.py")


def test_engine_tail_is_the_sink_under_local(local, monkeypatch, state):
    monkeypatch.setattr(engine.subprocess, "Popen", _no_network)
    tail = engine.open_tail("dev")
    assert isinstance(tail, engine._smoke_lib.LocalLogTail)
    assert tail.sink == state / "worker-log.jsonl"


def test_engine_tail_is_wrangler_tail_live():
    assert isinstance(engine.open_tail("dev"), engine.TailCapture)


def test_meeting_find_tail_is_the_sink_under_local(local, monkeypatch, state):
    monkeypatch.setattr(mfs.subprocess, "Popen", _no_network)
    tail = mfs.open_tail("dev")
    assert isinstance(tail, mfs._smoke_lib.LocalLogTail)
    (state / "worker-log.jsonl").write_text("")
    tail.start(probe=lambda: None)
    with (state / "worker-log.jsonl").open("a") as f:
        f.write(_record(['meeting_find {"shared":1,"waves":2}']))
    text = tail.stop()
    assert 'meeting_find' in text and not tail.path.exists()


def test_meeting_find_tail_is_wrangler_tail_live():
    assert isinstance(mfs.open_tail("dev"), mfs.TailCapture)


def test_engine_parser_reads_a_sink_record(tmp_path):
    # The tail parser runs unmodified on a sink line (the plan's L11).
    p = tmp_path / "t.log"
    p.write_text(_record(['solver_shadow {"engine_status":"OPTIMAL"}']))
    assert any(e for e in engine.parse_events(p))


# =============================================================================
# Cron: /__scheduled on the running local worker
# =============================================================================

def _cron_client(state, cron_expr, *, write=True, status=200):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        if write:
            with (state / "worker-log.jsonl").open("a") as f:
                f.write(_record(
                    ["booking_decline_sweep", {"checked": 1, "cancelled": 1, "failed": 0}],
                    event={"cron": cron_expr, "scheduledTime": 1},
                ))
        return httpx.Response(status, text="Ran scheduled event")

    return httpx.Client(transport=httpx.MockTransport(handler)), seen


def test_local_cron_hits_the_running_worker_without_wrangler_dev(local, state, monkeypatch):
    monkeypatch.setattr(local.subprocess, "Popen", _no_network)
    monkeypatch.setattr(local, "_listener_on", _no_network)
    (state / "worker-log.jsonl").write_text(_record(["booking_decline_sweep", {"checked": 9}],
                                                    event={"cron": "*/5 * * * *"}))
    client, seen = _cron_client(state, "*/5 * * * *")
    resp, log_path = local.force_scheduled_cron(REPO, "*/5 * * * *", client=client)
    assert resp.status_code == 200
    assert seen == [f"{_WORKER}/cdn-cgi/handler/scheduled?cron=%2A%2F5+%2A+%2A+%2A+%2A"]
    summary = local.parse_sweep_summary(log_path.read_text(), "booking_decline_sweep")
    assert summary == {"checked": 1, "cancelled": 1, "failed": 0}  # not the earlier run's
    log_path.unlink()


def test_local_cron_waits_briefly_for_the_sink_then_returns(local, state):
    client, _ = _cron_client(state, "*/5 * * * *", write=False)
    sleeps = []
    resp, log_path = local.force_scheduled_cron(
        REPO, "*/5 * * * *", client=client, sink_wait_s=2.0, sleep=sleeps.append,
    )
    assert resp.status_code == 200 and log_path.read_text() == ""
    assert sleeps and sum(sleeps) >= 2.0
    log_path.unlink()


def test_local_cron_waits_for_the_matching_cron_record(local, state):
    sink = state / "worker-log.jsonl"

    def handler(request):
        with sink.open("a") as f:
            f.write(_record(["a fetch"]))
            f.write(_record(["other cron"], event={"cron": "0 4 * * *"}))
        return httpx.Response(200)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    polls = []

    def sleep(s):
        polls.append(s)
        if len(polls) == 3:
            with sink.open("a") as f:
                f.write(_record(["booking_decline_sweep", {"checked": 4}],
                                event={"cron": "*/5 * * * *"}))

    _resp, log_path = local.force_scheduled_cron(
        REPO, "*/5 * * * *", client=client, sink_wait_s=10.0, sleep=sleep)
    assert len(polls) == 3  # kept polling past the non-matching records, stopped at the match
    assert local.parse_sweep_summary(log_path.read_text(), "booking_decline_sweep") == {"checked": 4}
    log_path.unlink()


def test_local_cron_ignores_port_overrides(local, state, monkeypatch):
    monkeypatch.setenv("SMOKE_WRANGLER_DEV_PORT", "not-a-port")
    client, seen = _cron_client(state, "0 3 * * *")
    _resp, log_path = local.force_scheduled_cron(REPO, "0 3 * * *", port=8787, client=client)
    assert seen[0].startswith(f"{_WORKER}/cdn-cgi/handler/scheduled?")
    log_path.unlink()


# =============================================================================
# parse_sweep_summary: a tail-shaped record with an object argument
# =============================================================================

def test_sweep_summary_from_a_tail_record_with_an_object_argument():
    text = _record(["booking_decline_sweep", {"checked": 2, "cancelled": 1}])
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {"checked": 2, "cancelled": 1}


def test_sweep_summary_tail_object_argument_is_word_bounded_and_last_wins():
    text = (_record(["booking_decline_sweep", {"checked": 1}])
            + _record(["booking_decline_sweep_started", {"checked": 99}])
            + _record(["booking_decline_sweep", {"checked": 3}]))
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {"checked": 3}


def test_sweep_summary_wrangler_dev_remote_brace_block():
    # wrangler 4.92 `dev --remote` prints the object without the `Object`
    # prefix (live dev D7, 2026-11-23): `name {` then `  key: value,` lines.
    text = ("[wrangler:info] GET /__scheduled 200 OK (25ms)\n"
            "booking_decline_sweep {\n  checked: 1,\n  cancelled: 1,\n  failed: 0\n}\n")
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {
        "checked": 1, "cancelled": 1, "failed": 0}


def test_sweep_summary_unclosed_remote_brace_block_is_truncated():
    with pytest.raises(ValueError):
        lib.parse_sweep_summary("booking_decline_sweep {\n  checked: 1,\n", "booking_decline_sweep")


def test_sweep_summary_wrangler_dev_text_unchanged():
    text = "booking_decline_sweep Object {\n  checked: 1,\n  cancelled: 0\n}\n"
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {"checked": 1, "cancelled": 0}


# =============================================================================
# Turnstile: no secret swap under local
# =============================================================================

booking = _load("smoke_local_backends_booking", "booking-smoke.py")


def test_turnstile_swap_skip_reason():
    assert lib.turnstile_swap_skip_reason({}) is None
    assert lib.turnstile_swap_skip_reason({"SMOKE_TARGET": "dev"}) is None
    reason = lib.turnstile_swap_skip_reason({"SMOKE_TARGET": "local"})
    assert reason and "test secret" in reason


def test_booking_install_is_a_no_op_under_local(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setattr(booking._ct, "subprocess_runner", _no_network)
    booking.install_turnstile_secret(REPO, booking.TEST_TURNSTILE_SECRET, "dev")


def test_booking_restore_records_a_skip_under_local(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setattr(booking._ct, "subprocess_runner", _no_network)
    cleaned, not_cleaned = [], []
    restored = booking.restore_turnstile_secret(REPO, "real", cleaned, not_cleaned, "dev")
    assert restored is False and not_cleaned == []
    assert len(cleaned) == 1 and cleaned[0].startswith("TURNSTILE_SECRET SKIP")


def test_booking_install_live_still_runs_secret_put(monkeypatch):
    seen = []
    monkeypatch.setattr(booking._ct, "subprocess_runner", lambda cmd, s: seen.append(cmd) or 0)
    booking.install_turnstile_secret(REPO, "x", "dev")
    assert seen == [booking._ct.secret_put_command("dev")]


def test_booking_setup_line_says_skip_under_local(monkeypatch):
    assert booking.turnstile_setup_line().startswith("SETUP — TURNSTILE_SECRET swapped")
    monkeypatch.setenv("SMOKE_TARGET", "local")
    assert booking.turnstile_setup_line().startswith("SETUP SKIP — TURNSTILE_SECRET swap")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
