#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Card H4 (internal design notes, "Harness changes" 11
and 12): bin/local-smoke.py, the local campaign orchestrator. Start a stack
per harness (launcher, own ports and state), restore the fixture, register
the PKCE clients, mint the cast headlessly, run the harness with the local
env, leak-check, tear down; --parallel N over separate stacks; exit codes;
summary.json and results.json.

Every subprocess, the launcher and HTTP go through a fake Platform: no
workerd, no network. The one real end-to-end proof is
`uv run bin/local-smoke.py --provider both` (proof mode, no harness).

Run: uv run bin/test_local_smoke.py -q
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import shlex
import signal
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
REPO = BIN.parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ls = _load("local_smoke", "local-smoke.py")

CAST = json.loads((REPO / "worker/local/cast.json").read_text())
PORT_BASE = 19100
# Card K1: every Python child is a plain `uv run`; the clock (and time-machine)
# rides the environment, so the harness's own children get it too.
UV = ["uv", "run"]
# The pinned stack's offset the fake launcher reports: a week back.
CLOCK_OFFSET = -7 * 86_400_000
# How far a take's restore moves the fake launcher's clock (a snapshot's instant).
AFTER_TAKE_SHIFT = -5_000


# =============================================================================
# Pure pieces
# =============================================================================


def test_parse_exports_reads_export_and_unset_lines_only():
    out = "\n".join([
        "# a comment",
        "export SCHEDULER_BEARER=tok=en",
        "export A_EXPECTED_EMAIL=ga@example.test",
        "unset D1_DATABASE_ID",
        "noise",
        "export D1_DATABASE_ID=local",
    ])
    assert ls.parse_exports(out) == {
        "SCHEDULER_BEARER": "tok=en", "A_EXPECTED_EMAIL": "ga@example.test", "D1_DATABASE_ID": "local",
    }
    assert ls.parse_exports("export X=1\nunset X\n") == {}


def test_provider_env_blocks():
    expected = {"google": "dev"}
    assert ls.ENV_BLOCKS == expected
    assert ls.providers_for("both") == list(expected)
    assert ls.providers_for("google") == ["google"]
    with pytest.raises(ValueError):
        ls.providers_for("yahoo")


def test_stack_ports_are_distinct_per_slot_and_never_wrangler_devs():
    seen = set()
    for slot in range(4):
        w, f = ls.stack_ports(slot, PORT_BASE)
        assert w != f and {w, f}.isdisjoint(seen)
        seen |= {w, f}
    assert ls.stack_ports(0, PORT_BASE) == (19100, 19101)
    with pytest.raises(ValueError):
        ls.stack_ports(0, 8787)
    with pytest.raises(ValueError):
        ls.stack_ports(0, 1000)


def test_no_egress_env_mirrors_the_launchers():
    src = (REPO / "worker/local/launch.mjs").read_text()
    block = src[src.index("export const NO_EGRESS_ENV"):]
    block = block[:block.index("});")]
    pairs = dict(re.findall(r'^\s+([A-Z_]+): "([^"]*)",', block, re.M))
    assert pairs and ls.NO_EGRESS_ENV == pairs


def test_launcher_cmd_puts_no_seed_or_secret_on_the_command_line(tmp_path):
    cmd = ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s")
    assert cmd[0].endswith("node_modules/.bin/tsx") and cmd[1] == "local/launch.mjs"
    assert cmd[2:] == ["--env", "dev", "--port", "19102", "--fake-port", "19103", "--state", str(tmp_path / "s")]
    assert "--seed" not in cmd


def test_launcher_cmd_passes_each_feature_flag_through(tmp_path):
    """--flag NAME=VALUE turns a feature var on for the run (e.g.
    MEETING_FIND_FANOUT for meeting-find-smoke --fanout); the launcher
    refuses a protected name, so nothing here re-checks it."""
    cmd = ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s", {"MEETING_FIND_FANOUT": "true", "A_B": "x"})
    assert cmd[10:] == ["--flag", "A_B=x", "--flag", "MEETING_FIND_FANOUT=true"]


def test_launcher_cmd_passes_a_tail_delay_only_when_set(tmp_path):
    """--tail-delay-ms holds the log sink back (live `wrangler tail` lags), so
    a harness's tail wait is exercised locally; 0 leaves the command as it was."""
    plain = ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s")
    assert ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s", tail_delay_ms=0) == plain
    cmd = ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s", tail_delay_ms=8000)
    assert cmd[:len(plain)] == plain and cmd[len(plain):] == ["--tail-delay-ms", "8000"]


def test_campaign_starts_every_stack_with_the_tail_delay(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], provider="both", tail_delay_ms=8000).run() == 0
    assert plat.started
    for cmd, _ in plat.started:
        assert cmd[cmd.index("--tail-delay-ms") + 1] == "8000"


@pytest.mark.parametrize("bad", ["-1", "x", "1.5"])
def test_tail_delay_must_be_a_whole_non_negative_ms(bad, capsys):
    with pytest.raises(SystemExit):
        ls.main(["--tail-delay-ms", bad, "config-smoke.py"])
    assert "--tail-delay-ms" in capsys.readouterr().err


@pytest.mark.parametrize("text,ok", [("MEETING_FIND_FANOUT=true", ("MEETING_FIND_FANOUT", "true")),
                                     ("A=", ("A", "")), ("lower=x", None), ("NOEQ", None)])
def test_parse_flag(text, ok):
    if ok is None:
        with pytest.raises(ValueError):
            ls.parse_flag(text)
    else:
        assert ls.parse_flag(text) == ok


def test_campaign_starts_every_stack_with_its_flags(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], provider="both",
                     flags={"MEETING_FIND_FANOUT": "true"}).run() == 0
    for cmd, _ in plat.started:
        assert cmd[cmd.index("--flag") + 1] == "MEETING_FIND_FANOUT=true"
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["flags"] == {"MEETING_FIND_FANOUT": "true"}


def test_child_env_is_an_allow_list_plus_the_local_exports(tmp_path):
    parent = {
        "PATH": "/usr/bin", "HOME": "/h", "LANG": "C", "TMPDIR": "/t",
        "SCHEDULER_BEARER": "stale-live-token", "CLOUDFLARE_API_TOKEN": "cf", "SMOKE_WRANGLER_ENV": "dev",
        "D1_DATABASE_ID": "e3fc", "MS_A_BEARER": "stale", "OP_SESSION_x": "op", "SMOKE_RECORD_DIR": "/r",
    }
    stack = ls.Stack(slot=0, provider="google", env_block="dev", worker_port=19100, fake_port=19101,
                     state_dir=tmp_path / "s", log_path=tmp_path / "l")
    env = ls.child_env(parent, stack, {"SCHEDULER_BEARER": "fresh", "A_BEARER": "a"})
    for k in ("CLOUDFLARE_API_TOKEN", "SMOKE_WRANGLER_ENV", "MS_A_BEARER", "OP_SESSION_x", "SMOKE_RECORD_DIR"):
        assert k not in env or env[k] == ls.NO_EGRESS_ENV.get(k), k
    assert env["CLOUDFLARE_API_TOKEN"] == ""
    assert env["PATH"] == "/usr/bin" and env["HOME"] == "/h"
    assert env["SCHEDULER_BEARER"] == "fresh" and env["A_BEARER"] == "a"
    assert env["SMOKE_TARGET"] == "local"
    assert env["SCHEDULER_URL"] == "http://127.0.0.1:19100"
    assert env["SMOKE_LOCAL_UPSTREAM"] == "http://127.0.0.1:19101"
    assert env["SMOKE_LOCAL_STATE"] == str(tmp_path / "s")
    assert env["SMOKE_LOCAL_WRANGLER_ENV"] == "dev"
    assert env["D1_DATABASE_ID"] == "local"
    for k, v in ls.NO_EGRESS_ENV.items():
        assert env[k] == v


def test_child_env_refuses_a_token_that_would_override_the_target(tmp_path):
    stack = ls.Stack(slot=0, provider="google", env_block="dev", worker_port=19100, fake_port=19101,
                     state_dir=tmp_path / "s", log_path=tmp_path / "l")
    with pytest.raises(ValueError, match="SCHEDULER_URL"):
        ls.child_env({}, stack, {"SCHEDULER_URL": "https://scheduler-dev.example"})


def test_child_env_accepts_a_mint_export_that_agrees_with_the_target(tmp_path):
    # mu-smoke-login always prints `export SCHEDULER_URL=<its --url>`; a mint
    # against this stack's own origin restates the target, it doesn't move it.
    stack = ls.Stack(slot=0, provider="microsoft", env_block="ms", worker_port=19100, fake_port=19101,
                     state_dir=tmp_path / "s", log_path=tmp_path / "l")
    env = ls.child_env({}, stack, {"SCHEDULER_URL": stack.origin, "MS_A_BEARER": "a"})
    assert env["SCHEDULER_URL"] == stack.origin and env["MS_A_BEARER"] == "a"


def test_cast_env_names_the_cross_tenant_attendee_for_microsoft_only():
    cast = ls.Cast.load()
    other = cast.of("microsoft")["other_tenant"]
    assert ls.cast_env("microsoft", cast)["MS2_ATTENDEE_EMAIL"] == other["attendee"]
    assert other["tenant"]["id"] != cast.of("microsoft")["tenant"]["id"]
    assert "MS2_ATTENDEE_EMAIL" not in ls.cast_env("google", cast)


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_cast_env_names_meeting_find_smokes_calendar_only_c(provider):
    """meeting-find-smoke's C_EMAIL: the live runner resolves [<provider>].c
    (compose_env step 5); locally it is the provider's cast C."""
    assert ls.cast_env(provider, ls.Cast.load())["C_EMAIL"] == CAST[provider]["c"]


def test_cast_env_names_a_google_cross_provider_attendee_for_microsoft_only():
    """S6 (--provider microsoft): a Google address a Microsoft A can't read,
    the live runner's [google].a default."""
    cast = ls.Cast.load()
    assert ls.cast_env("microsoft", cast)["CROSS_PROVIDER_EMAIL"] == CAST["google"]["a"]
    assert "CROSS_PROVIDER_EMAIL" not in ls.cast_env("google", cast)


def test_cast_env_gives_google_the_direct_client_google_direct_login_local_uses():
    """The harness spends C_GOOGLE_REFRESH with GOOGLE_DIRECT_CLIENT_*; under
    --local google-direct-login mints with the same pair (the fake's, never
    a real client), so the harness's refresh matches the mint's client."""
    gdl = _load("google_direct_login_for_local_smoke", "google-direct-login.py")
    env = ls.cast_env("google", ls.Cast.load())
    assert (env["GOOGLE_DIRECT_CLIENT_ID"], env["GOOGLE_DIRECT_CLIENT_SECRET"]) == gdl._LOCAL_CLIENT
    assert "GOOGLE_DIRECT_CLIENT_ID" not in ls.cast_env("microsoft", ls.Cast.load())


def test_extra_mints_sign_meeting_find_smokes_google_c_in_directly():
    """meeting-find-smoke shares C's free/busy with A on C's own direct
    Google token (C_GOOGLE_REFRESH); the live operator mints it with
    google-direct-login.py C, locally the campaign does, headlessly."""
    cast = ls.Cast.load()
    (cmd,) = ls.extra_mint_cmds("meeting-find-smoke.py", "google", cast)
    assert cmd[:3] == [*UV, str(BIN / "google-direct-login.py")]
    assert cmd[3] == "C" and "--local" in cmd and cmd[cmd.index("--email") + 1] == CAST["google"]["c"]
    assert ls.extra_mint_cmds("meeting-find-smoke.py", "microsoft", cast) == []
    assert ls.extra_mint_cmds("config-smoke.py", "google", cast) == []


def test_cast_env_names_each_providers_poll_invitees():
    """poll-smoke (card T6) reads INVITEE_A/B_EMAIL; no mint exports them.
    Each stack gets its own provider's cast invitees."""
    cast = ls.Cast.load()
    for provider in ls.PROVIDERS:
        inv = cast.of(provider)["invitees"]
        env = ls.cast_env(provider, cast)
        assert env["INVITEE_A_EMAIL"] == inv[0]
        assert env["INVITEE_B_EMAIL"] == inv[1]


def test_register_clients_cmd_is_local_only_and_registers_both_cli_clients(tmp_path):
    cmd = ls.register_clients_cmd("dev", tmp_path / "s")
    assert "--remote" not in cmd
    i = cmd.index("--persist-to")
    assert cmd[i + 1] == str(tmp_path / "s")
    assert cmd[cmd.index("--env") + 1] == "dev"
    sql = cmd[cmd.index("--command") + 1]
    for client in ("smoke-cli", "smoke-cli-delegation"):
        assert f"'{client}'" in sql
    assert ls.CLI_REDIRECT_URI == "http://localhost:8976/callback"
    assert ls.CLI_REDIRECT_URI in sql and "calendar:raw-token" in sql and "admin" in sql


def test_the_cli_clients_come_from_the_file_the_snapshot_key_hashes():
    """The clients a build registers are in every snapshot, so they live in
    worker/local/cli-clients.json, which snapshot.mjs hashes into the key
    (KEYED_LOCAL_FILES), not in constants the key can't see."""
    spec = json.loads((REPO / "worker" / "local" / "cli-clients.json").read_text())
    assert ls.CLI_CLIENTS == tuple(c["id"] for c in spec["clients"])
    assert ls.CLI_SCOPES == spec["scopes"]
    assert ls.CLI_REDIRECT_URI == spec["redirect_uri"]
    assert "cli-clients.json" in (REPO / "worker" / "local" / "snapshot.mjs").read_text()
    # Every column the rows get comes from the file: id, name, type.
    cmd = ls.register_clients_cmd("dev", Path("/s"))
    sql = cmd[cmd.index("--command") + 1]
    for c in spec["clients"]:
        assert f"('{c['id']}', '{c['name']}', '{c['type']}', " in sql, sql
    src = (BIN / "local-smoke.py").read_text()
    assert "'pkce'" not in src and "local e2e (" not in src, "no client column is a literal in local-smoke.py"


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_mint_cmds_pass_every_email_so_nothing_prompts(provider):
    cast = ls.Cast.load()
    single, multi = ls.mint_cmds(provider, "http://127.0.0.1:19100", cast)
    c = CAST[provider]
    assert single[:3] == [*UV, str(BIN / "mint-token.py")]
    assert single[single.index("--login-hint") + 1] == c["a"]
    assert single[single.index("--provider") + 1] == provider
    assert "--local" in single and single[single.index("--url") + 1] == "http://127.0.0.1:19100"
    assert multi[:3] == [*UV, str(BIN / "mu-smoke-login.py")]
    assert "--local" in multi and multi[multi.index("--provider") + 1] == provider
    for letter in ("a", "b", "c"):
        assert multi[multi.index(f"--email-{letter}") + 1] == c[letter]
    letters = multi[3:multi.index("--local")]
    if provider == "microsoft":
        assert letters == ["A", "B", "C", "A_DLG", "MSA"]
        assert multi[multi.index("--email-msa") + 1] == c["msa"]
    else:
        assert letters == ["A", "B", "C", "A_DLG"]
        assert "--email-msa" not in multi


def test_harness_path_takes_bin_scripts_only():
    assert ls.harness_path("config-smoke.py") == BIN / "config-smoke.py"
    for bad in ("../x.py", "/etc/passwd", "_smoke_lib.py", "local-smoke.py", "nope-smoke.py", "config-smoke"):
        with pytest.raises(ValueError):
            ls.harness_path(bad)


def test_parse_run_spec_splits_args_and_expands_provider():
    spec = ls.RunSpec.parse("regression-smoke.py --provider {provider} --l1")
    assert spec.name == "regression-smoke.py"
    assert spec.argv("microsoft") == ["--provider", "microsoft", "--l1"]


# =============================================================================
# Fixtures (card N1): bin/fixtures/local/<name>.toml
# =============================================================================


def test_fixture_definitions_load():
    empty = ls.load_fixture("empty")
    assert empty.provider == "any" and empty.mint == "run" and empty.seed == ()
    base = ls.load_fixture("baseline")
    assert (base.provider, base.profile, base.mint) == ("google", "dev", "build")
    assert base.letters == ("A", "B", "C", "A_DLG")
    assert base.seed == (ls.SeedStep("reset-smoke-env.py", ("--provider", "{provider}")),)
    ms = ls.load_fixture("baseline-ms")
    assert (ms.provider, ms.profile, ms.mint) == ("microsoft", None, "build")
    assert ms.letters == ("A", "B", "C", "A_DLG", "MSA")
    assert ms.seed == base.seed
    assert base.path == BIN / "fixtures/local/baseline.toml"


@pytest.mark.parametrize("provider", ls.PROVIDERS)
def test_a_fixture_resolves_per_provider(provider):
    fx = ls.resolve_fixture("baseline", provider)
    assert fx.name == ("baseline" if provider == "google" else "baseline-ms")
    assert fx.env_block(provider) == ls.ENV_BLOCKS[provider]
    assert ls.resolve_fixture("baseline-ms", provider).name == fx.name
    empty = ls.resolve_fixture("empty", provider)
    assert empty.name == "empty" and empty.env_block(provider) == ls.ENV_BLOCKS[provider]


def test_every_fixture_is_buildable_from_the_cast_and_bin():
    """Each letter is one mu-smoke-login mints for its provider, each seed
    step a bin/ script, each named directory entry is in cast.json, and the
    files name reserved test domains only."""
    for path in sorted((BIN / "fixtures/local").glob("*.toml")):
        fx = ls.load_fixture(path.stem)
        provs = list(ls.PROVIDERS) if fx.provider == "any" else [fx.provider]
        for prov in provs:
            allowed = {"A", "B", "C", "A_DLG"} | ({"MSA"} if prov == "microsoft" else set())
            assert set(fx.letters) <= allowed, (path.name, fx.letters)
            for entry in fx.unsigned:
                node = CAST[prov]
                for part in entry.split("."):
                    node = node[part]
                assert isinstance(node, str) and node.endswith("example.test"), entry
            for t in fx.tenants:
                assert CAST[prov][t] , t
        for step in fx.seed:
            ls.harness_path(step.run)
        text = path.read_text()
        for host in re.findall(r"@([a-z0-9.-]+)", text) + re.findall(r"https?://([a-z0-9.-]+)", text):
            assert host.endswith("example.test"), (path.name, host)


def test_unknown_fixtures_and_providers_are_refused():
    ls.check_fixture("empty", ["google"])
    ls.check_fixture("baseline", list(ls.PROVIDERS))
    for bad in ("nope", "../x", "Baseline"):
        with pytest.raises(ValueError, match="fixture"):
            ls.check_fixture(bad, ["google"])


def test_launcher_cmd_names_the_fixture_definition(tmp_path):
    cmd = ls.launcher_cmd("dev", 19102, 19103, tmp_path / "s", fixture=BIN / "fixtures/local/baseline.toml")
    assert cmd[cmd.index("--fixture") + 1] == str(BIN / "fixtures/local/baseline.toml")
    assert "--seed" not in cmd


def test_cast_env_text_round_trips_through_parse_exports():
    tokens = {"SCHEDULER_BEARER": "a=b", "A_BEARER": "x", "SCHEDULER_URL": "http://127.0.0.1:1"}
    text = ls.cast_env_text(tokens)
    assert text.splitlines() == sorted(text.splitlines()) and all(l.startswith("export ") for l in text.splitlines())
    assert ls.parse_exports(text) == tokens


def test_tree_key_names_head_and_the_uncommitted_diff():
    calls = []

    def git(args):
        calls.append(args)
        return {"rev-parse": "abc123\n", "diff": "diff-bytes", "ls-files": "new.py\n"}[args[0]]
    head, tree = ls.tree_key(git)
    assert head == "abc123" and re.fullmatch(r"[0-9a-f]{64}", tree)
    head2, tree2 = ls.tree_key(lambda a: {"rev-parse": "abc123\n", "diff": "other", "ls-files": "new.py\n"}[a[0]])
    assert tree2 != tree


# =============================================================================
# Leak check
# =============================================================================


def _leak_stack(tmp_path, outbound_lines=()):
    state = tmp_path / "state"
    state.mkdir()
    (state / "outbound.jsonl").write_text("".join(json.dumps(x) + "\n" for x in outbound_lines))
    return ls.Stack(slot=0, provider="google", env_block="dev", worker_port=19100, fake_port=19101,
                    state_dir=state, log_path=tmp_path / "l")


def _journal(faults=(), outbound=()):
    def get(url, headers=None):
        assert url.startswith("http://127.0.0.1:19101/__fake/journal?")
        if "fault=true" in url:
            return 200, {"entries": list(faults)}
        if "direction=outbound" in url:
            return 200, {"entries": list(outbound)}
        raise AssertionError(url)
    return get


def test_leak_check_clean(tmp_path):
    stack = _leak_stack(tmp_path, [{"outcome": "fake", "host": "www.googleapis.com", "status": 200}])
    assert ls.leak_check(stack, _journal()) == []


def test_leak_check_flags_router_refusals_fake_faults_and_non_loopback_fake_calls(tmp_path):
    stack = _leak_stack(tmp_path, [
        {"outcome": "refused", "host": "api.example.net", "method": "GET", "reason": "unknown_host"},
        {"outcome": "fake", "host": "www.googleapis.com", "status": 200},
    ])
    findings = ls.leak_check(stack, _journal(
        faults=[{"method": "GET", "host": "graph.microsoft.com", "path": "/v1.0/x", "status": 501,
                 "unimplemented": {"what": "x"}, "error": None}],
        outbound=[{"method": "POST", "host": "hooks.example.net", "path": "/w", "status": 200}],
    ))
    text = "\n".join(findings)
    assert len(findings) == 3
    assert "api.example.net" in text and "refused" in text
    assert "graph.microsoft.com" in text and "501" in text
    assert "hooks.example.net" in text and "loopback" in text


def test_leak_check_and_the_platform_take_the_shared_loopback_test(tmp_path):
    """local-smoke has no loopback test of its own: _smoke_identity's (127.1,
    0.0.0.0, ...) decides both the leak check and the Platform's refusals."""
    assert not hasattr(ls, "_is_loopback")
    stack = _leak_stack(tmp_path, [])
    assert ls.leak_check(stack, _journal(outbound=[
        {"method": "GET", "host": h, "path": "/x", "status": 200} for h in ("127.1:9", "0.0.0.0:9", "[::1]:9")])) == []
    with pytest.raises(ValueError, match="non-loopback"):
        ls.Platform().http_get_json("http://127.0.0.1.example.test:9/")


def test_leak_check_unreadable_journal_is_a_finding_not_a_pass(tmp_path):
    stack = _leak_stack(tmp_path)
    assert any("journal" in f for f in ls.leak_check(stack, lambda url, headers=None: (500, {})))


# =============================================================================
# Cleanup diff (card N1): what a harness left behind in D1 and in the fake
# =============================================================================

import sqlite3


def _d1(tmp_path, name="d1.sqlite", rows=()):
    """A sqlite with a few of the real tables' shapes."""
    path = tmp_path / name
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE tasks (id TEXT PRIMARY KEY, body TEXT, owner_subject TEXT, updated_at TEXT);
        CREATE TABLE users (subject TEXT PRIMARY KEY, role TEXT, is_active INTEGER, last_seen TEXT);
        CREATE TABLE identity_tokens (account_email TEXT PRIMARY KEY, refresh_token_encrypted BLOB, updated_at TEXT,
                                      provider TEXT);
        CREATE TABLE template_exclusions (owner_subject TEXT, template_id TEXT, occurrence_date TEXT);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT);
        CREATE TABLE oauth_tokens (hashed_token TEXT PRIMARY KEY, client_id TEXT, subject TEXT, refresh_of TEXT,
                                   revoked_at TEXT);
    """)
    for sql in rows:
        db.execute(sql)
    db.commit()
    db.close()
    return path


BASE_ROWS = (
    "INSERT INTO users VALUES ('ga@example.test', 'admin', 1, '2026-11-10T00:00:00Z')",
    "INSERT INTO users VALUES ('gb@example.test', 'member', 1, '2026-11-10T00:00:00Z')",
    "INSERT INTO identity_tokens VALUES ('gb@example.test', x'00ff', '2026-11-10', 'google')",
)
# B's Optical session: an access token and the refresh token that rotates it.
B_SESSION = (
    "INSERT INTO oauth_tokens VALUES ('at1', 'smoke-cli', 'gb@example.test', NULL, NULL)",
    "INSERT INTO oauth_tokens VALUES ('rt1', 'smoke-cli', 'gb@example.test', 'at1', NULL)",
)


def _fake(events=None, acl=None, accounts=None):
    accounts = accounts or [{"key": "google:ga@example.test", "provider": "google", "address": "ga@example.test",
                             "subject": "111"}]
    return {"format": "calendar-mocks/snapshot", "version": 1, "takenAt": "2026-11-10T00:00:00Z",
            "clock": {"nowMs": 0, "offsetMs": 0},
            "store": {"ids": {"seed": "s", "counters": {"x": 1}},
                      "directory": {"tenants": [], "accounts": accounts},
                      "slots": {"google.calendar.data.state": {"calendars": {}, "calendarList": {},
                                                               "events": {"google:111": dict(events or {})}},
                                "google.sharing.state": {"rules": dict(acl or {}), "rev": 0},
                                "mail.messages": {"messages": []}}}}


SEEDED = {"ev1": {"id": "ev1", "status": "confirmed", "summary": "Quarterly review", "start": {"ms": 1}, "rev": 1,
                  "updatedMs": 5}}


def test_cleanup_diff_is_empty_for_an_untouched_stack(tmp_path):
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)), fake=_fake(SEEDED))
    after = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "b", BASE_ROWS)), fake=_fake(SEEDED))
    assert ls.cleanup_diff(before, after) == []


def test_cleanup_diff_finds_a_stray_tasks_row_and_a_stray_fake_event(tmp_path):
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)), fake=_fake(SEEDED))
    stray_event = {"id": "ev9", "status": "confirmed", "summary": "[regsmoke] Spec review", "start": {"ms": 2}}
    after = ls.StackState(
        d1=ls.read_d1(_d1(tmp_path, "b", BASE_ROWS + (
            "INSERT INTO tasks VALUES ('t1', '{\"title\":\"Spec review\"}', 'ga@example.test', 'x')",)),),
        fake=_fake({**SEEDED, "ev9": stray_event}))
    keys = [f.key for f in ls.cleanup_diff(before, after)]
    assert keys == ["d1:tasks:added:t1", "fake:google event:added:ga@example.test/ev9"]
    text = "\n".join(str(f) for f in ls.cleanup_diff(before, after))
    assert "Spec review" in text, "a finding says what was left, not just its id"


def test_cleanup_diff_finds_removed_and_changed_rows_and_records(tmp_path):
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)),
                           fake=_fake(SEEDED, acl={"google:111": {"r1": {"id": "r1", "role": "reader", "rev": 1}}}))
    moved = {**SEEDED["ev1"], "start": {"ms": 99}, "rev": 7, "updatedMs": 9}
    after = ls.StackState(
        d1=ls.read_d1(_d1(tmp_path, "b", (BASE_ROWS[0],
                                          "INSERT INTO users VALUES ('gb@example.test', 'member', 0, 'later')"))),
        fake=_fake({"ev1": moved}, acl={"google:111": {"r1": {"id": "r1", "role": "reader", "rev": 2, "deleted": True}}}))
    keys = sorted(f.key for f in ls.cleanup_diff(before, after))
    assert keys == sorted([
        "d1:identity_tokens:removed:gb@example.test",
        "d1:users:changed:gb@example.test",
        "fake:google acl:removed:ga@example.test/r1",
        "fake:google event:changed:ga@example.test/ev1",
    ])
    users = next(f for f in ls.cleanup_diff(before, after) if f.key == "d1:users:changed:gb@example.test")
    assert "is_active" in users.detail and "last_seen" not in users.detail


def test_cleanup_diff_ignores_churn_no_harness_can_or_should_undo(tmp_path):
    """Logs, token rotation, last-seen stamps, revision counters, sent mail,
    and an event the harness created and deleted again (Google keeps it as
    cancelled) are not leftovers."""
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)), fake=_fake(SEEDED))
    touched = {**SEEDED["ev1"], "rev": 9, "updatedMs": 99, "sequence": 3}
    fake_after = _fake({"ev1": touched, "gone": {"id": "gone", "status": "cancelled", "summary": "tmp"}})
    fake_after["store"]["slots"]["mail.messages"]["messages"].append({"id": "m1"})
    fake_after["store"]["ids"]["counters"]["x"] = 40
    after = ls.StackState(
        d1=ls.read_d1(_d1(tmp_path, "b", (
            "INSERT INTO users VALUES ('ga@example.test', 'admin', 1, '2026-11-11T09:00:00Z')",
            BASE_ROWS[1],
            "INSERT INTO identity_tokens VALUES ('gb@example.test', x'beef', '2026-11-11', 'google')",
            "INSERT INTO audit_log (action) VALUES ('resolve')",
            # B refreshed: the old pair revoked, a new pair live.
            "INSERT INTO oauth_tokens VALUES ('at1', 'smoke-cli', 'gb@example.test', NULL, '2026-11-11')",
            "INSERT INTO oauth_tokens VALUES ('rt1', 'smoke-cli', 'gb@example.test', 'at1', '2026-11-11')",
            "INSERT INTO oauth_tokens VALUES ('at2', 'smoke-cli', 'gb@example.test', NULL, NULL)",
            "INSERT INTO oauth_tokens VALUES ('rt2', 'smoke-cli', 'gb@example.test', 'at2', NULL)",
            # A new session for an existing account is not a leftover either.
            "INSERT INTO oauth_tokens VALUES ('at9', 'smoke-cli', 'ga@example.test', NULL, NULL)",
        ))),
        fake=fake_after)
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a2", BASE_ROWS + B_SESSION)), fake=_fake(SEEDED))
    assert ls.cleanup_diff(before, after) == []


def test_cleanup_diff_sees_a_wiped_refresh_credential(tmp_path):
    """identity_tokens.refresh_token_encrypted rotates on every refresh, so its
    value is churn, but whether a credential is there at all is not: a wipe
    (X'', or NULL) is a finding."""
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)), fake=_fake())
    for i, wiped in enumerate(("x''", "NULL")):
        after = ls.StackState(d1=ls.read_d1(_d1(tmp_path, f"b{i}", BASE_ROWS[:2] + (
            f"INSERT INTO identity_tokens VALUES ('gb@example.test', {wiped}, '2026-11-11', 'google')",))), fake=_fake())
        (f,) = ls.cleanup_diff(before, after)
        assert f.key == "d1:identity_tokens:changed:gb@example.test"
        assert "refresh_token_encrypted: present -> absent" in f.detail, f.detail
        assert "00ff" not in f.detail, "never the ciphertext"


def test_cleanup_diff_sees_a_revoked_optical_session(tmp_path):
    """oauth_tokens is compared by whether each account's session (per client,
    access and refresh) is still live, not row by row: rotation adds and
    revokes rows, but a session revoked with no live successor is gone."""
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS + B_SESSION)), fake=_fake())
    after = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "b", BASE_ROWS + (
        "INSERT INTO oauth_tokens VALUES ('at1', 'smoke-cli', 'gb@example.test', NULL, NULL)",
        "INSERT INTO oauth_tokens VALUES ('rt1', 'smoke-cli', 'gb@example.test', 'at1', '2026-11-11')",
    ))), fake=_fake())
    assert [f.key for f in ls.cleanup_diff(before, after)] == ["d1:oauth_tokens:removed:gb@example.test/smoke-cli/refresh"]
    # Deleting the rows is the same as revoking them.
    gone = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "c", BASE_ROWS)), fake=_fake())
    assert sorted(f.key for f in ls.cleanup_diff(before, gone)) == [
        "d1:oauth_tokens:removed:gb@example.test/smoke-cli/access",
        "d1:oauth_tokens:removed:gb@example.test/smoke-cli/refresh",
    ]


def test_cleanup_diff_treats_a_cancelled_graph_meeting_as_gone():
    """Outlook keeps a cancelled meeting in each attendee's calendar
    ("Canceled: ...", isCancelled) until the attendee removes it, as Google
    keeps a cancelled event: the organiser's harness can't undo it, and it is
    not busy time. A live event that turns cancelled is removed."""
    def graph(events):
        f = _fake()
        f["store"]["slots"]["graph-calendar-store.events"] = {
            "mailboxes": {"microsoft:inv": {"events": [dict(e) for e in events]}}}
        f["store"]["directory"]["accounts"].append(
            {"key": "microsoft:mi1@example.test", "provider": "microsoft", "address": "mi1@example.test", "subject": "inv"})
        return f
    kept = {"immutableId": "e1", "subject": "Kept", "isCancelled": False}
    before = ls.StackState(d1={}, fake=graph([kept]))
    after = ls.StackState(d1={}, fake=graph([kept, {"immutableId": "e2", "subject": "Canceled: [pollsmoke] P1", "isCancelled": True}]))
    assert ls.cleanup_diff(before, after) == []
    gone = ls.StackState(d1={}, fake=graph([{**kept, "subject": "Canceled: Kept", "isCancelled": True}]))
    assert [f.key for f in ls.cleanup_diff(before, gone)] == ["fake:graph event:removed:mi1@example.test/e1"]


def test_cleanup_diff_treats_a_record_the_fake_created_at_its_default_as_absent():
    """The fake materialises some records on first touch: a Google calendar
    list on its first read ([]), a Graph calendar's sharing on its first
    permissions read (organisation free/busy, no users). One back at that
    default (delegation-smoke un-shares in its teardown) is not a leftover;
    one with a real entry still is."""
    def snap(calendar_list=None, sharing=None):
        f = _fake()
        if calendar_list is not None:
            f["store"]["slots"]["google.calendar.data.state"]["calendarList"]["google:111"] = calendar_list
        f["store"]["slots"]["graph-sharing.state"] = {"calendars": {} if sharing is None else {"microsoft:mb": sharing},
                                                      "links": {}}
        f["store"]["directory"]["accounts"].append(
            {"key": "microsoft:mb@example.test", "provider": "microsoft", "address": "mb@example.test", "subject": "mb"})
        return f
    blank = {"organization": "freeBusyRead", "anonymous": "none", "users": []}
    before = ls.StackState(d1={}, fake=snap())
    assert ls.cleanup_diff(before, ls.StackState(d1={}, fake=snap([], blank))) == []
    shared = {**blank, "users": [{"address": "ma@example.test", "role": "write"}]}
    left = ls.StackState(d1={}, fake=snap(["google:999"], shared))
    assert [f.key for f in ls.cleanup_diff(before, left)] == [
        "fake:google calendar list:added:ga@example.test",
        "fake:graph calendar sharing:added:mb@example.test",
    ]
    # A non-default record that returns to the default was reset, not removed.
    assert ls.cleanup_diff(ls.StackState(d1={}, fake=snap([], blank)), before) == []


def test_cleanup_diff_treats_a_google_primary_calendar_created_on_first_use_as_absent():
    """Every Google account has a primary calendar, which the fake creates on
    first use (calendar-mocks google/calendar/data.ts): LS5's principal, a
    cast invitee, first shares its calendar there. One at that default (no
    id, no summary, UTC) is not a leftover; a secondary calendar, or a
    primary someone renamed, still is."""
    def snap(*recs):
        f = _fake()
        f["store"]["slots"]["google.calendar.data.state"]["calendars"] = {r["key"]: r for r in recs}
        f["store"]["directory"]["accounts"].append(
            {"key": "google:gi2@example.test", "provider": "google", "address": "gi2@example.test", "subject": "222"})
        return f
    primary = {"key": "google:222", "ownerRef": "google:222", "id": None, "timeZone": "UTC", "summary": None}
    before = ls.StackState(d1={}, fake=snap())
    assert ls.cleanup_diff(before, ls.StackState(d1={}, fake=snap(primary))) == []
    renamed = {**primary, "summary": "Work"}
    secondary = {"key": "c_abc", "ownerRef": "google:222", "id": "c_abc@group.calendar.google.test", "timeZone": "UTC",
                 "summary": None}
    assert [f.key for f in ls.cleanup_diff(before, ls.StackState(d1={}, fake=snap(renamed, secondary)))] == [
        "fake:google calendar:added:c_abc", "fake:google calendar:added:gi2@example.test"]


def test_cleanup_diff_treats_a_soft_deleted_row_as_gone(tmp_path):
    """Feed tokens are revoked (revoked_at), reveals and pending actions
    consumed (consumed_at): the API's only cleanup leaves the row. A row
    added and then soft-deleted is not left behind; a live row that was
    there before and is soft-deleted after is removed."""
    def db(name, rows):
        path = tmp_path / name
        c = sqlite3.connect(path)
        c.executescript("""
            CREATE TABLE calendar_feed_tokens (id TEXT PRIMARY KEY, label TEXT, revoked_at TEXT);
            CREATE TABLE calendar_feed_reveals (id TEXT PRIMARY KEY, consumed_at TEXT);
            CREATE TABLE pending_actions (id TEXT PRIMARY KEY, consumed_at TEXT);
        """)
        for r in rows:
            c.execute(r)
        c.commit()
        c.close()
        return ls.read_d1(path)
    before = db("a", ["INSERT INTO calendar_feed_tokens VALUES ('live', 'kept', NULL)"])
    after = db("b", [
        "INSERT INTO calendar_feed_tokens VALUES ('live', 'kept', '2026-11-10')",
        "INSERT INTO calendar_feed_tokens VALUES ('tmp', 'smoke', '2026-11-10')",
        "INSERT INTO calendar_feed_tokens VALUES ('open', 'smoke', NULL)",
        "INSERT INTO calendar_feed_reveals VALUES ('r1', '2026-11-10')",
        "INSERT INTO pending_actions VALUES ('p1', '2026-11-10')",
        "INSERT INTO pending_actions VALUES ('p2', NULL)",
    ])
    keys = [f.key for f in ls.cleanup_diff(ls.StackState(d1=before, fake=_fake()), ls.StackState(d1=after, fake=_fake()))]
    assert sorted(keys) == ["d1:calendar_feed_tokens:added:open", "d1:calendar_feed_tokens:removed:live",
                            "d1:pending_actions:added:p2"]


def test_cleanup_diff_compares_tables_without_a_primary_key_by_row(tmp_path):
    row = "INSERT INTO template_exclusions VALUES ('ga@example.test', 'tpl', '2026-11-12')"
    before = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "a", BASE_ROWS)), fake=_fake())
    after = ls.StackState(d1=ls.read_d1(_d1(tmp_path, "b", BASE_ROWS + (row,))), fake=_fake())
    (f,) = ls.cleanup_diff(before, after)
    assert f.key.startswith("d1:template_exclusions:added:") and "tpl" in f.key


def test_d1_file_is_the_one_database_in_the_state_dir(tmp_path):
    d = tmp_path / "state" / "v3" / "d1" / "miniflare-D1DatabaseObject"
    d.mkdir(parents=True)
    (d / "metadata.sqlite").write_bytes(b"")
    with pytest.raises(ValueError, match="D1"):
        ls.d1_file(tmp_path / "state")
    (d / "abc.sqlite").write_bytes(b"")
    assert ls.d1_file(tmp_path / "state") == d / "abc.sqlite"
    (d / "def.sqlite").write_bytes(b"")
    with pytest.raises(ValueError, match="D1"):
        ls.d1_file(tmp_path / "state")


def test_a_harness_declares_what_it_destroys(tmp_path):
    h = tmp_path / "x-smoke.py"
    h.write_text('"""doc"""\nLOCAL_SMOKE_DESTROYS = ("d1:identity_tokens:removed:{B}", "fake:google acl:changed:{A}/*",\n'
                 '                        "bearer:whoami:removed:{B}/*")\nX = 1\n')
    assert ls.harness_destroys(h) == ("d1:identity_tokens:removed:{B}", "fake:google acl:changed:{A}/*",
                                      "bearer:whoami:removed:{B}/*")
    plain = tmp_path / "y-smoke.py"
    plain.write_text("X = 1\n")
    assert ls.harness_destroys(plain) == ()
    bad = tmp_path / "z-smoke.py"
    bad.write_text("LOCAL_SMOKE_DESTROYS = make()\n")
    with pytest.raises(ValueError, match="LOCAL_SMOKE_DESTROYS"):
        ls.harness_destroys(bad)



_SCOPED = """raise SystemExit("never imported")
LOCAL_SMOKE_DESTROYS = ("d1:identity_tokens:removed:{B}",)


def local_smoke_destroys(provider, argv):
    out = []
    if "--offboard" in argv:
        out += list(LOCAL_SMOKE_DESTROYS)
        if provider == "microsoft":
            out.append("d1:users:changed:{B}")
    return out
"""


def test_a_harness_scopes_its_destroys_by_provider_and_argv(tmp_path):
    """local_smoke_destroys(provider, argv), when defined, is the declaration
    for that run (the module is never imported: only the function and the
    static literal are evaluated)."""
    h = tmp_path / "x-smoke.py"
    h.write_text(_SCOPED)
    assert ls.harness_destroys(h, "google", ["--levels", "1"]) == ()
    assert ls.harness_destroys(h, "google", ["--offboard"]) == ("d1:identity_tokens:removed:{B}",)
    assert ls.harness_destroys(h, "microsoft", ["--offboard"]) == ("d1:identity_tokens:removed:{B}",
                                                                   "d1:users:changed:{B}")
    # Without a run, the static literal (the fallback).
    assert ls.harness_destroys(h) == ("d1:identity_tokens:removed:{B}",)


def test_without_the_function_every_run_takes_the_static_literal(tmp_path):
    h = tmp_path / "x-smoke.py"
    h.write_text('LOCAL_SMOKE_DESTROYS = ("d1:identity_tokens:removed:{B}",)\n')
    assert ls.harness_destroys(h, "microsoft", ["--any"]) == ("d1:identity_tokens:removed:{B}",)


@pytest.mark.parametrize("body", [
    "def local_smoke_destroys(provider, argv):\n    return ['d1:tasks:*:x']\n",          # a bad pattern
    "def local_smoke_destroys(provider, argv):\n    return 'd1:users:changed:{B}'\n",    # not a list
    "def local_smoke_destroys(provider, argv):\n    import os\n    return []\n",        # no imports
    "def local_smoke_destroys(provider, argv):\n    return open('/etc/hosts') and []\n",  # no I/O
    "def local_smoke_destroys(provider, argv):\n    return HELPER\nHELPER = []\n",      # self-contained
])
def test_a_scoped_declaration_is_checked_and_self_contained(tmp_path, body):
    h = tmp_path / "x-smoke.py"
    h.write_text(body)
    with pytest.raises(ValueError, match="local_smoke_destroys"):
        ls.harness_destroys(h, "google", [])

@pytest.mark.parametrize("pattern", [
    "*",                                   # everything
    "d1:*",                                # a whole source
    "d1:*:removed:{B}",                    # a table glob
    "d1:tasks:*:t1",                       # an op glob: would match added
    "d1:tasks:added:t1",                   # a leftover is never "destroyed"
    "d1:tasks:remov?d:t1",                 # the op is a literal
    "d1:tasks:removed",                    # no id part
    "d1:tas[k]s:removed:t1",               # a table class
    "kv:tasks:removed:t1",                 # an unknown source
    "fake:google *:removed:x",             # a fake kind glob
])
def test_a_destroys_pattern_names_a_literal_source_table_and_removed_or_changed(tmp_path, pattern):
    h = tmp_path / "x-smoke.py"
    h.write_text(f"LOCAL_SMOKE_DESTROYS = ({pattern!r},)\n")
    with pytest.raises(ValueError, match="LOCAL_SMOKE_DESTROYS"):
        ls.harness_destroys(h)


def test_declared_destruction_is_expected_not_a_leak():
    cast = ls.Cast.load()
    findings = [ls.Finding("d1:identity_tokens:removed:gb@example.test", ""),
                ls.Finding("d1:users:changed:gb@example.test", ""),
                ls.Finding("d1:tasks:added:t1", "")]
    leaks, expected = ls.split_expected(findings, ("d1:identity_tokens:removed:{B}", "d1:users:changed:{B}"),
                                        cast, "google")
    assert [f.key for f in leaks] == ["d1:tasks:added:t1"]
    assert [f.key for f in expected] == ["d1:identity_tokens:removed:gb@example.test", "d1:users:changed:gb@example.test"]
    # {B} is the run's provider's B.
    leaks, _ = ls.split_expected(findings[:1], ("d1:identity_tokens:removed:{B}",), cast, "microsoft")
    assert len(leaks) == 1


# =============================================================================
# The campaign, against a fake Platform
# =============================================================================


class FakePlatform:
    """Records every call. The launcher 'starts' by writing its ready line;
    mint commands print export lines; harnesses exit with `harness_rc`."""

    def __init__(self, tmp_path, *, harness_rc=0, mint_rc=0, faults=(), launcher_dies=False,
                 harness_terminal="ALL PASS",
                 sigterm_when_running=0, harness_waits_for_abort=False, clock_agree=True, seed_rc=0,
                 take_status=200, d1_states=(), fake_states=(), dead_after_harness=lambda tok: False,
                 settle_statuses=(), settle_shift_ms=0, clock_now_ms=None, quirk_status=200, quirk_fired=1,
                 quirk_get_status=200, harness_raises=False):
        self.tmp = tmp_path
        # Card Q3: the fake's quirk control plane. Every PUT body, the
        # answer's status, how often each active quirk "fired" by the time it
        # is read back, and the order quirk calls land relative to the
        # harness and the cleanup diff's reads.
        self.quirk_puts = []
        self.quirk_status = quirk_status
        self.quirk_fired = quirk_fired
        self.quirk_get_status = quirk_get_status
        self.harness_raises = harness_raises
        self.active_quirks = []
        self.order = []
        # How far each settle moves the clock (a settle jumps it to fire an
        # armed alarm), and the virtual instant the clock reports.
        self.settle_shift_ms = settle_shift_ms
        self.settled_shift = 0
        self.clock_now_ms = clock_now_ms
        # The settle route's answers, in order (then 200).
        self.settle_statuses = list(settle_statuses)
        # Every settle, D1 read and fake-store read, in order.
        self.events = []
        # Bearers /v1/whoami refuses (401) once a harness has run.
        self.dead_after_harness = dead_after_harness
        self.harness_ran = False
        # Card N1: the launcher's snapshot cache, as the launcher keeps it:
        # one dir per fixture and port, "complete" once a take wrote cast.env.
        self.snap_root = tmp_path / "snapshots"
        self.fixture_dirs = {}   # fake port -> snapshot dir
        self.posts = []
        self.seed_rc = seed_rc
        self.take_status = take_status
        self.d1_states = list(d1_states)
        self.fake_states = list(fake_states)
        self.d1_reads = []
        self.taken = 0
        self.clock_agree = clock_agree
        self.harness_rc = harness_rc
        self.harness_terminal = harness_terminal
        self.mint_rc = mint_rc
        self.faults = list(faults)
        self.launcher_dies = launcher_dies
        # SIGTERM the campaign once this many harnesses are running at once
        # (0: never). The barrier is the point: a harness that fired on its
        # own could interrupt the campaign before a sibling job had started,
        # and that job is (rightly) skipped, never launched.
        self.sigterm_barrier = threading.Barrier(sigterm_when_running) if sigterm_when_running else None
        # A harness that runs until the campaign aborts it, so a cancel always
        # finds it running (no job can finish first).
        self.harness_waits_for_abort = harness_waits_for_abort
        self.abort_event = threading.Event()
        self.aborted = False
        self.handles = []
        self.lock = threading.Lock()
        self.started = []    # (cmd, log_path)
        self.stopped = []
        self.runs = []       # (cmd, env)
        self.gets = []
        self.tokens = []
        self.concurrent = 0
        self.max_concurrent = 0

    def start_launcher(self, cmd, log_path):
        state = Path(cmd[cmd.index("--state") + 1])
        state.mkdir(parents=True, exist_ok=True)
        (state / "outbound.jsonl").write_text("")
        port = int(cmd[cmd.index("--port") + 1])
        fport = int(cmd[cmd.index("--fake-port") + 1])
        fixture = None
        if "--fixture" in cmd:
            name = Path(cmd[cmd.index("--fixture") + 1]).stem
            d = self.snap_root / f"{name}-{port}"
            self.fixture_dirs[fport] = d
            restored = (d / "manifest.json").exists()
            fixture = {"name": name, "key": "k" * 64, "dir": str(d), "restored": restored,
                       "restore_ms": 42 if restored else None}
        if self.launcher_dies:
            log_path.write_text("launch: refusing something\n")
        else:
            log_path.write_text(json.dumps({"event": "local_e2e_ready", "origin": f"http://127.0.0.1:{port}",
                                            "upstream_origin": f"http://127.0.0.1:{fport}",
                                            "state_dir": str(state), "pid": 4242, "fixture": fixture}) + "\n")
        handle = {"cmd": cmd, "alive": not self.launcher_dies, "pid": 5000 + len(self.started)}
        with self.lock:
            self.started.append((cmd, log_path))
            self.handles.append(handle)
        return handle

    def alive(self, handle):
        return handle["alive"]

    def pid(self, handle):
        return handle["pid"]

    def abort(self):
        self.aborted = True
        self.abort_event.set()

    def stop(self, handle):
        handle["alive"] = False
        with self.lock:
            self.stopped.append(handle["cmd"])

    def run(self, cmd, *, env=None, log_path=None, cwd=None):
        with self.lock:
            self.runs.append((cmd, env))
        name = Path(cmd[2]).name if cmd[:2] == UV else cmd[0]
        if name == "mint-token.py":
            hint = cmd[cmd.index("--login-hint") + 1]
            tok = f"single-{hint}-{len(self.runs)}"
            with self.lock:
                self.tokens.append(tok)
            out = (f"export SCHEDULER_BEARER={tok}\nexport SCHEDULER_REFRESH_TOKEN=r-{tok}\n"
                   f"export SCHEDULER_MINTED_AT=2026-11-18T00:00:00+00:00\nexport EXPECTED_TEST_ACCOUNT={hint}\n")
            return self.mint_rc, out, "minted"
        if name == "mu-smoke-login.py":
            pre = "MS_" if cmd[cmd.index("--provider") + 1] == "microsoft" else ""
            tok = f"multi-{len(self.runs)}"
            with self.lock:
                self.tokens.append(tok)
            # As the real mu-smoke-login does: SCHEDULER_URL first (the --url it was given).
            url = cmd[cmd.index("--url") + 1]
            return 0, (f"export SCHEDULER_URL={url}\nexport D1_DATABASE_ID=local\nexport {pre}A_BEARER={tok}\n"
                       f"export {pre}A_DLG_BEARER=dlg-{tok}\n"), ""
        if name == "google-direct-login.py":
            tok = f"direct-{len(self.runs)}"
            with self.lock:
                self.tokens.append(tok)
            return 0, f"export C_GOOGLE_REFRESH={tok}\n", ""
        if name == "npx":
            return 0, "[]", ""
        if name == "reset-smoke-env.py":
            if log_path is not None:
                log_path.write_text("seeded\n")
            return self.seed_rc, "", ""
        # a harness
        with self.lock:
            self.order.append("harness")
            self.harness_ran = True
            self.concurrent += 1
            self.max_concurrent = max(self.max_concurrent, self.concurrent)
        try:
            if self.harness_raises:
                raise OSError("the harness could not be started")
            if log_path is not None:
                log_path.write_text(f"harness {cmd} ran\n{self.harness_terminal}\n")
            if self.sigterm_barrier is not None:
                if self.sigterm_barrier.wait(timeout=10) == 0:
                    # To the main thread, as a CI cancel's signal is handled there.
                    signal.pthread_kill(threading.main_thread().ident, signal.SIGTERM)
                assert self.abort_event.wait(10), "the campaign never aborted its children"
                return -15, "", ""
            if self.harness_waits_for_abort:
                assert self.abort_event.wait(10), "the campaign never aborted its children"
                return -15, "", ""
            time.sleep(0.05)
            return self.harness_rc, "", ""
        finally:
            with self.lock:
                self.concurrent -= 1

    def http_get_json(self, url, headers=None):
        with self.lock:
            self.gets.append((url, headers))
        if url.endswith("/__local/health"):
            return 200, {"ok": True}
        if url.endswith("/__local/clock"):
            # A take restores the snapshot, which puts the clock back on its instant.
            offset = CLOCK_OFFSET + (AFTER_TAKE_SHIFT if self.taken else 0) + self.settled_shift
            body = {"offset_ms": offset, "agree": self.clock_agree}
            if self.clock_now_ms is not None:
                body["now_ms"] = self.clock_now_ms
            return 200, body
        if url.endswith("/__fake/quirks"):
            with self.lock:
                self.order.append("get_quirks")
            if self.quirk_get_status != 200:
                return self.quirk_get_status, None
            return 200, {"profile": "default", "active": [dict(q, fired=self.quirk_fired) for q in self.active_quirks]}
        if url.endswith("/__fake/snapshot"):
            with self.lock:
                self.events.append("read_fake")
                self.order.append("read_fake")
            return 200, (self.fake_states.pop(0) if self.fake_states else _fake())
        if "/__fake/journal" in url:
            if "?" not in url:
                return 200, {"entries": [
                    {"method": "GET", "host": "www.googleapis.com", "path": "/all",
                     "requestHeaders": {"authorization": "Bearer at-1", "accept": "application/json"}},
                    {"method": "POST", "host": "oauth2.googleapis.com", "path": "/token",
                     "url": "https://accounts.google.test/auth?code=c0de&state=st",
                     "requestBody": "grant_type=authorization_code&code=c0de&client_secret=s3cr3t&code_verifier=v",
                     "responseBody": '{"access_token": "at-2", "expires_in": 3599, "refresh_token": "rt-2"}'},
                ]}
            return 200, {"entries": self.faults if "fault=true" in url else []}
        if url.endswith("/__fake/state"):
            return 200, {"store": {"calendars": 1, "clients": [{"clientId": "c", "clientSecret": "s3cr3t"}], "grants": [{"refresh_token": "rt", "accessToken": "at", "tokenType": "Bearer", "password": "pw", "secret_hash": "h"}]}}
        if url.endswith("/v1/whoami"):
            bearer = headers["Authorization"].split(" ", 1)[1]
            if self.harness_ran and self.dead_after_harness(bearer):
                return 401, {"error": "invalid_token"}
            if bearer.startswith("multi-"):
                return 200, {"email": CAST["google"]["a"]}
            return 200, {"email": bearer.split("-", 1)[1].rsplit("-", 1)[0]}
        raise AssertionError(url)

    def http_post_json(self, url, body):
        with self.lock:
            self.posts.append((url, body))
        fport = int(url.split("/")[2].rsplit(":", 1)[1])
        if url.endswith("/__fake/local-e2e/settle"):
            with self.lock:
                self.events.append("settle")
            status = self.settle_statuses.pop(0) if self.settle_statuses else 200
            self.settled_shift += self.settle_shift_ms
            return status, ({"settle_ms": 7} if status == 200 else {"error": "local_e2e_snapshot_failed",
                                                                      "message": "a Durable Object alarm is still pending"})
        assert url.endswith("/__fake/local-e2e/snapshot"), url
        if self.take_status != 200:
            return self.take_status, {"error": "snapshot_exists"}
        d = self.fixture_dirs[fport]
        d.mkdir(parents=True, exist_ok=True)
        (d / "cast.env").write_text(body["cast_env"])
        (d / "manifest.json").write_text("{}")
        self.taken += 1
        return 200, {"dir": str(d), "restore_ms": 5, "took_ms": 9}

    def http_put_json(self, url, body):
        assert url.endswith("/__fake/quirks") and url.startswith("http://127.0.0.1:"), url
        with self.lock:
            self.quirk_puts.append((url, body))
            self.order.append("put_quirks" if body else "clear_quirks")
        if self.quirk_status != 200:
            return self.quirk_status, {"error": "invalid_quirks", "message": "quirks[0]: unknown quirk \"nope\""}
        self.active_quirks = [{"name": q["name"], "source": "explicit"} for q in body.get("quirks", [])]
        if body.get("profile"):
            self.active_quirks.append({"name": "webhook_delay", "source": f"profile:{body['profile']}"})
        return 200, {"profile": body.get("profile", "default"), "active": self.active_quirks}

    def read_d1(self, state_dir):
        with self.lock:
            self.order.append("read_d1")
            self.d1_reads.append(state_dir)
            self.events.append("read_d1")
        return self.d1_states.pop(0) if self.d1_states else {}

    def git(self, args):
        return {"rev-parse": "deadbeef\n", "diff": "", "ls-files": ""}[args[0]]


def _campaign(tmp_path, plat, specs, **kw):
    opts = dict(provider="google", fixture="empty", parallel=1, port_base=PORT_BASE, keep=False,
                state="keep-on-failure", leak_check=True, run_dir=tmp_path / "run",
                results_path=tmp_path / "results.json", ready_timeout=5.0)
    opts.update(kw)
    opts.setdefault("prepare_clock", getattr(plat, "prepare_clock", lambda: None))
    return ls.Campaign(platform=plat, specs=[ls.RunSpec.parse(s) for s in specs], parent_env={"PATH": "/usr/bin"},
                       **opts)


def _harness_runs(plat):
    return [(c, e) for c, e in plat.runs if c[:2] == UV and Path(c[2]).name.endswith("-smoke.py")]


def _takes(plat):
    """The snapshot takes the campaign posted (not its settles)."""
    return [(u, b) for u, b in plat.posts if u.endswith("/__fake/local-e2e/snapshot")]


def test_campaign_happy_path_order_env_and_teardown(tmp_path):
    plat = FakePlatform(tmp_path)
    camp = _campaign(tmp_path, plat, ["config-smoke.py --foo"])
    assert camp.run() == 0
    names = [Path(c[2]).name if c[:2] == UV else c[0] for c, _ in plat.runs]
    assert names == ["npx", "mint-token.py", "mu-smoke-login.py", "config-smoke.py"]
    (cmd, env), = _harness_runs(plat)
    assert cmd[3:] == ["--foo"]
    assert env["SMOKE_TARGET"] == "local" and env["SCHEDULER_BEARER"].startswith("single-ga@example.test")
    assert env["A_BEARER"].startswith("multi-") and env["D1_DATABASE_ID"] == "local"
    assert len(plat.stopped) == 1
    state = Path(plat.started[0][0][plat.started[0][0].index("--state") + 1])
    assert not state.exists(), "a passing run's state is deleted by default"


def test_campaign_writes_summary_and_results_with_no_token_on_disk(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], provider="both").run() == 0
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["exit_code"] == 0
    assert [(r["harness"], r["provider"], r["status"]) for r in summary["runs"]] == [
        ("config-smoke.py", p, "pass") for p in ls.PROVIDERS]
    results = json.loads((tmp_path / "results.json").read_text())
    entry = results["results"][f"config-smoke.py|{ls.PROVIDERS[-1]}"]
    assert entry["status"] == "pass" and entry["head"] == "deadbeef" and re.fullmatch(r"[0-9a-f]{64}", entry["tree"])
    blobs = [p.read_text(errors="replace") for p in tmp_path.rglob("*") if p.is_file()]
    assert plat.tokens
    for tok in plat.tokens:
        assert not any(tok in b for b in blobs), f"token {tok} reached disk"




@pytest.mark.parametrize("provider", ls.PROVIDERS)
def test_harness_env_carries_the_cast_addresses(tmp_path, provider):
    # Per provider, not per env block: the public tree has no Microsoft block.
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["ms-smoke.py"], provider=provider).run() == 0
    (_, env), = _harness_runs(plat)
    want = ls.cast_env(provider, ls.Cast.load())
    assert {k: env[k] for k in want} == want
    cast = ls.Cast.load()
    assert want["C_EMAIL"] == cast.of(provider)["c"]
    assert (want["INVITEE_A_EMAIL"], want["INVITEE_B_EMAIL"]) == tuple(cast.of(provider)["invitees"][:2])
    if provider == "microsoft":
        assert want["MS2_ATTENDEE_EMAIL"] == cast.of("microsoft")["other_tenant"]["attendee"]
        assert want["CROSS_PROVIDER_EMAIL"] == cast.of("google")["a"]
        # The cast's B signs in as a UPN apart from its mailbox (the fake
        # seeds the mailbox as its primary SMTP address), so delegation-smoke
        # runs M.UPN, as the live runner does with [microsoft].b_upn set.
        assert want["DELEGATION_SMOKE_B_UPN"] == cast.of("microsoft")["b_upn"] != cast.of("microsoft")["b"]
        assert "DELEGATION_SMOKE_SKIP_UPN" not in want
        assert {"C_EMAIL", "MS2_ATTENDEE_EMAIL", "CROSS_PROVIDER_EMAIL"} <= set(want)
    else:
        assert "MS2_ATTENDEE_EMAIL" not in env and "DELEGATION_SMOKE_SKIP_UPN" not in env
        assert "DELEGATION_SMOKE_B_UPN" not in env
        assert {"C_EMAIL", "GOOGLE_DIRECT_CLIENT_ID", "GOOGLE_DIRECT_CLIENT_SECRET"} <= set(want)


def test_meeting_find_smoke_job_gets_cs_direct_token_and_client(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["meeting-find-smoke.py"], provider="google").run() == 0
    names = [Path(c[2]).name if c[:2] == UV else c[0] for c, _ in plat.runs]
    assert names == ["npx", "mint-token.py", "mu-smoke-login.py", "google-direct-login.py",
                     "meeting-find-smoke.py"]
    (_, mint_env), = [(c, e) for c, e in plat.runs if c[:2] == UV and Path(c[2]).name == "google-direct-login.py"]
    assert mint_env["SMOKE_TARGET"] == "local" and mint_env["GOOGLE_DIRECT_CLIENT_ID"]
    (_, env), = _harness_runs(plat)
    assert env["C_GOOGLE_REFRESH"].startswith("direct-")
    assert env["GOOGLE_DIRECT_CLIENT_ID"] == mint_env["GOOGLE_DIRECT_CLIENT_ID"]
    assert env["C_EMAIL"] == CAST["google"]["c"]


def test_project_cast_maps_the_microsoft_letters_like_the_live_runner():
    toks = {"MS_A_BEARER": "a", "MS_A_DLG_REFRESH": "r", "MS_MSA_EXPECTED_EMAIL": "m@example.test",
            "SCHEDULER_BEARER": "s", "D1_DATABASE_ID": "local"}
    out = ls.project_cast(toks, "microsoft")
    # As project_identity: letters A/B/C go plain; MS_A_DLG_* and MS_MSA_* are
    # those slots' own live names and stay as they are.
    assert out == {**toks, "A_BEARER": "a"}
    assert ls.project_cast(toks, "google") == toks


_DLG_TOKENS = {
    "A_BEARER": "a", "A_REFRESH": "ar", "A_EXPECTED_EMAIL": "ga@example.test",
    "A_MINTED_AT": "2026-11-10T00:00:00+00:00",
    "A_DLG_BEARER": "d", "A_DLG_REFRESH": "dr", "A_DLG_EXPECTED_EMAIL": "ga@example.test",
    "A_DLG_CLIENT_ID": "smoke-cli-delegation",
    "B_BEARER": "b", "B_REFRESH": "br", "B_EXPECTED_EMAIL": "gb@example.test",
}


def test_project_cast_projects_delegation_smokes_a_dlg_slot_as_its_a():
    """The live runner's delegation-smoke modes map A to <provider>:a-dlg
    (_smoke_registry Mode.identities): the harness's A is account A on the
    delegation client. The whole family moves, so a plain-A field the dlg
    mint didn't print (A_MINTED_AT here) can't survive under A."""
    out = ls.project_cast(_DLG_TOKENS, "google", harness="delegation-smoke.py")
    assert {k: v for k, v in out.items() if k.startswith("A_") and not k.startswith("A_DLG_")} == {
        "A_BEARER": "d", "A_REFRESH": "dr", "A_EXPECTED_EMAIL": "ga@example.test",
        "A_CLIENT_ID": "smoke-cli-delegation"}
    assert out["B_BEARER"] == "b" and out["A_DLG_BEARER"] == "d"


def test_project_cast_leaves_a_on_smoke_cli_for_every_other_harness():
    for harness in (None, "config-smoke.py", "multiuser-smoke.py", "not-registered.py"):
        assert ls.project_cast(_DLG_TOKENS, "google", harness=harness) == _DLG_TOKENS


def test_project_cast_projects_the_microsoft_a_dlg_slot_and_keeps_the_msa():
    toks = {"MS_A_BEARER": "a", "MS_A_DLG_BEARER": "d", "MS_A_DLG_CLIENT_ID": "smoke-cli-delegation",
            "MS_B_BEARER": "b", "MS_MSA_BEARER": "m"}
    out = ls.project_cast(toks, "microsoft", harness="delegation-smoke.py")
    assert out["A_BEARER"] == "d" and out["A_CLIENT_ID"] == "smoke-cli-delegation"
    assert out["B_BEARER"] == "b" and out["MS_MSA_BEARER"] == "m"
    # Without the harness, microsoft:a is A (T1's default projection).
    assert ls.project_cast(toks, "microsoft")["A_BEARER"] == "a"


# ls.PROVIDERS: the providers this tree has a local stack for (the public
# tree has no Microsoft env block, so there it is Google alone).
@pytest.mark.parametrize("provider", ls.PROVIDERS)
def test_delegation_smokes_child_gets_the_a_dlg_slot_as_a(tmp_path, provider):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["delegation-smoke.py --provider {provider}"], provider=provider).run() == 0
    (_, env), = _harness_runs(plat)
    stem = "MS_A_DLG" if provider == "microsoft" else "A_DLG"
    assert env["A_BEARER"] == env[f"{stem}_BEARER"]


def test_harness_failure_is_exit_1_and_keeps_state(tmp_path):
    plat = FakePlatform(tmp_path, harness_rc=1)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 1
    state = Path(plat.started[0][0][plat.started[0][0].index("--state") + 1])
    assert state.exists()
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "fail" and summary["runs"][0]["harness_exit"] == 1


def test_harness_skip_exit_2_is_its_own_status_never_a_pass(tmp_path):
    """A harness exits 2 when no step ran (skip, usage or preflight):
    recorded as `skip` in the summary and results.json, and the campaign
    still exits 1, since a skip is never a pass."""
    plat = FakePlatform(tmp_path, harness_rc=2)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "skip" and summary["runs"][0]["harness_exit"] == 2
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert results["config-smoke.py|google"]["status"] == "skip"
    state = Path(plat.started[0][0][plat.started[0][0].index("--state") + 1])
    assert state.exists()


def test_the_script_runs_under_its_own_inline_dependencies():
    """`uv run bin/local-smoke.py` resolves only its own PEP 723 block, not
    this test's: everything it imports (the registry pulls in _smoke_lib,
    which needs httpx) must be declared there."""
    import subprocess
    p = subprocess.run(["uv", "run", "--script", str(BIN / "local-smoke.py"), "--help"],
                       capture_output=True, text=True, timeout=120,
                       env={k: v for k, v in os.environ.items() if not k.startswith("SMOKE_")})
    assert p.returncode == 0, p.stderr[-800:]


def test_exit_0_with_a_partial_terminal_is_partial_never_a_pass(tmp_path):
    """booking-smoke on Microsoft locally exits 0 with `no failures; 2
    step(s) SKIPPED` (A3/A4): the smoke runner calls that PARTIAL, so the
    summary and results.json say `partial` and the campaign exits 1."""
    plat = FakePlatform(tmp_path, harness_terminal="no failures; 2 step(s) SKIPPED")
    assert _campaign(tmp_path, plat, ["booking-smoke.py --mode decline"]).run() == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "partial" and summary["runs"][0]["harness_exit"] == 0
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert results["booking-smoke.py|google|mode=decline"]["status"] == "partial"


def test_leak_outranks_a_skip(tmp_path):
    fault = {"method": "GET", "host": "www.googleapis.com", "path": "/x", "status": 501, "unimplemented": {}, "error": None}
    plat = FakePlatform(tmp_path, harness_rc=2, faults=[fault])
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "leak"


def test_leak_fails_a_passing_harness_unless_skipped(tmp_path):
    fault = {"method": "GET", "host": "www.googleapis.com", "path": "/x", "status": 501, "unimplemented": {}, "error": None}
    plat = FakePlatform(tmp_path, faults=[fault])
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "leak" and summary["runs"][0]["leaks"]
    plat2 = FakePlatform(tmp_path, faults=[fault])
    assert _campaign(tmp_path, plat2, ["config-smoke.py"], leak_check=False, run_dir=tmp_path / "run2").run() == 0


def test_clock_env_puts_a_child_on_the_stacks_virtual_clock(tmp_path):
    stack = ls.Stack(slot=0, provider="google", env_block="dev", worker_port=19100, fake_port=19101,
                     state_dir=tmp_path / "s", log_path=tmp_path / "l", clock_offset_ms=-5000)
    clock = ls._local_clock
    assert ls.clock_env(stack) == {clock.OFFSET_ENV: "-5000", "PYTHONPATH": str(clock.SITE_DIR),
                                   clock.TM_ROOT_ENV: str(clock.DEFAULT_TM_ROOT), "SMOKE_TARGET": "local"}
    env = ls.child_env({"PATH": "/usr/bin", "SMOKE_TARGET": "dev"}, stack, {})
    assert env[clock.OFFSET_ENV] == "-5000" and env["PYTHONPATH"] == str(clock.SITE_DIR)
    # The site hook refuses an offset unless the child targets the local stack.
    assert env["SMOKE_TARGET"] == "local"
    # A stack whose clock hasn't been read yet puts nothing on.
    bare = ls.Stack(slot=0, provider="google", env_block="dev", worker_port=19100, fake_port=19101,
                    state_dir=tmp_path / "s", log_path=tmp_path / "l")
    assert ls.clock_env(bare) == {}
    assert clock.OFFSET_ENV not in ls.child_env({"PATH": "/usr/bin"}, bare, {})


def test_campaign_runs_the_mints_and_the_harness_on_the_stacks_clock(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 0
    assert any(url.endswith("/__local/clock") for url, _ in plat.gets), "the offset is read from the launcher"
    py = [(c, e) for c, e in plat.runs if c[0] == "uv"]
    assert [Path(c[2]).name for c, _ in py] == ["mint-token.py", "mu-smoke-login.py", "config-smoke.py"]
    for cmd, env in py:
        assert cmd[:2] == UV and "--with" not in cmd, cmd
        assert env[ls._local_clock.TM_ROOT_ENV] == str(ls._local_clock.DEFAULT_TM_ROOT), cmd
        # The fixture was built on this stack: its take restored the
        # snapshot's instant, which the mints and the harness then run on.
        assert env[ls._local_clock.OFFSET_ENV] == str(CLOCK_OFFSET + AFTER_TAKE_SHIFT), cmd
        assert env["PYTHONPATH"].split(os.pathsep)[0] == str(ls._local_clock.SITE_DIR)


def test_time_machine_is_installed_once_per_campaign_before_any_python_child(tmp_path):
    plat = FakePlatform(tmp_path)
    order = []
    plat.prepare_clock = lambda: order.append(("prepare", len([c for c, _ in plat.runs if c[0] == "uv"])))
    assert _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], provider="both", parallel=2).run() == 0
    assert order == [("prepare", 0)], "once, before the first mint"


def test_a_campaign_that_cant_install_time_machine_is_exit_3_and_runs_no_python(tmp_path):
    plat = FakePlatform(tmp_path)

    def broken():
        raise ls._local_clock.LocalClockError("installing time-machine==3.6.0 failed: offline")
    assert _campaign(tmp_path, plat, ["config-smoke.py"], prepare_clock=broken).run() == 3
    assert [c for c, _ in plat.runs if c[0] == "uv"] == []
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert "time-machine" in summary["runs"][0]["error"]


def test_a_stack_whose_clocks_disagree_is_exit_3_and_nothing_runs_on_it(tmp_path):
    plat = FakePlatform(tmp_path, clock_agree=False)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 3
    assert [c for c, _ in plat.runs if c[0] == "uv"] == []
    assert len(plat.stopped) == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "error" and "clock" in summary["runs"][0]["error"]


def test_mint_failure_is_exit_3_harness_never_runs_stack_still_stopped(tmp_path):
    plat = FakePlatform(tmp_path, mint_rc=1)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 3
    assert _harness_runs(plat) == []
    assert len(plat.stopped) == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["status"] == "error" and "mint" in summary["runs"][0]["error"]


def test_launcher_that_dies_is_exit_3_with_its_log_in_the_error(tmp_path):
    plat = FakePlatform(tmp_path, launcher_dies=True)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 3
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert "refusing something" in summary["runs"][0]["error"]


def test_keep_leaves_the_stack_running_and_names_its_process_group(tmp_path):
    plat = FakePlatform(tmp_path)
    out = io.StringIO()
    assert _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], keep=True, out=out).run() == 0
    assert plat.stopped == []
    state = Path(plat.started[0][0][plat.started[0][0].index("--state") + 1])
    assert state.exists()
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    pgids = [r["launcher_pgid"] for r in summary["runs"]]
    assert pgids == [r["launcher_pid"] for r in summary["runs"]] and len(set(pgids)) == 2
    for pgid in pgids:
        assert f"kill -TERM -- -{pgid}" in out.getvalue()
    # A harness run by hand against a kept stack needs its clock too (card K1).
    assert f"LOCAL_E2E_CLOCK_OFFSET_MS={CLOCK_OFFSET + AFTER_TAKE_SHIFT}" in out.getvalue()
    ports = [c[c.index("--port") + 1] for c, _ in plat.started]
    assert len(set(ports)) == 2, "kept stacks never share ports"


def test_without_keep_no_process_group_is_advertised(tmp_path):
    plat = FakePlatform(tmp_path)
    out = io.StringIO()
    assert _campaign(tmp_path, plat, ["config-smoke.py"], out=out).run() == 0
    assert "kill -TERM" not in out.getvalue()
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["launcher_pgid"] is None


# =============================================================================
# Snapshots in the campaign (card N1)
# =============================================================================


def _run_names(plat):
    return [Path(c[2]).name if c[:2] == UV else c[0] for c, _ in plat.runs]


def test_baseline_is_built_once_then_restored_from_the_cache(tmp_path):
    plat = FakePlatform(tmp_path)
    camp = _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], fixture="baseline")
    assert camp.run() == 0
    # Job 1 builds (clients, cast, the seed), job 2 restores: one mint, one seed.
    assert _run_names(plat) == ["npx", "mint-token.py", "mu-smoke-login.py", "reset-smoke-env.py", "config-smoke.py",
                            "feed-smoke.py"]
    for cmd, _ in plat.started:
        assert cmd[cmd.index("--fixture") + 1] == str(BIN / "fixtures/local/baseline.toml")
    (seed_cmd, seed_env), = [(c, e) for c, e in plat.runs if c[:2] == UV and Path(c[2]).name == "reset-smoke-env.py"]
    assert seed_cmd[3:] == ["--provider", "google"]
    assert seed_env["SMOKE_TARGET"] == "local" and seed_env["SCHEDULER_BEARER"].startswith("single-ga@")
    (url, body), = _takes(plat)
    assert url == f"http://127.0.0.1:{PORT_BASE + 1}/__fake/local-e2e/snapshot"
    assert ls.parse_exports(body["cast_env"])["SCHEDULER_BEARER"].startswith("single-ga@")
    envs = [e for _, e in _harness_runs(plat)]
    assert envs[0]["SCHEDULER_BEARER"] == envs[1]["SCHEDULER_BEARER"], "job 2 runs on the snapshot's cast"
    assert envs[1]["A_BEARER"] == envs[0]["A_BEARER"]
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    r1, r2 = summary["runs"]
    assert (r1["fixture"], r1["snapshot_built"], r1["fixture_restored"]) == ("baseline", True, False)
    assert (r2["fixture"], r2["snapshot_built"], r2["fixture_restored"], r2["restore_ms"]) == ("baseline", False, True, 42)




def test_after_a_take_the_harness_runs_on_the_restored_clock(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 0
    (_, env), = _harness_runs(plat)
    assert env[ls._local_clock.OFFSET_ENV] == str(CLOCK_OFFSET + AFTER_TAKE_SHIFT)




def test_empty_registers_clients_once_and_mints_after_every_restore(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"]).run() == 0
    assert _run_names(plat) == ["npx", "mint-token.py", "mu-smoke-login.py", "config-smoke.py",
                            "mint-token.py", "mu-smoke-login.py", "feed-smoke.py"]
    (_, body), = _takes(plat)
    assert body == {"cast_env": ""}, "empty keeps no cast in its snapshot"


def test_a_failed_seed_step_is_exit_3_and_nothing_is_snapshotted(tmp_path):
    plat = FakePlatform(tmp_path, seed_rc=1)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 3
    assert _takes(plat) == [] and _harness_runs(plat) == []
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert "reset-smoke-env.py" in summary["runs"][0]["error"]


def test_a_refused_take_is_exit_3(tmp_path):
    plat = FakePlatform(tmp_path, take_status=409)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 3
    assert _harness_runs(plat) == []
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert "snapshot" in summary["runs"][0]["error"]


def test_tokens_reach_disk_only_in_the_snapshots_cast_env(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline", provider="both").run() == 0
    assert plat.tokens
    outside = [p for p in tmp_path.rglob("*") if p.is_file() and plat.snap_root not in p.parents]
    for tok in plat.tokens:
        assert not any(tok in p.read_text(errors="replace") for p in outside), tok


def test_a_leftover_fails_a_passing_harness_with_the_cleanup_diff(tmp_path):
    clean = ls.read_d1(_d1(tmp_path, "a", BASE_ROWS))
    dirty = ls.read_d1(_d1(tmp_path, "b", BASE_ROWS + ("INSERT INTO tasks VALUES ('t1', '{}', 'ga@example.test', 'x')",)))
    stray = {"id": "ev9", "status": "confirmed", "summary": "stray"}
    plat = FakePlatform(tmp_path, d1_states=[clean, dirty], fake_states=[_fake(SEEDED), _fake({**SEEDED, "ev9": stray})])
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 1
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    r = summary["runs"][0]
    assert r["status"] == "leak"
    assert [c.split(" ", 1)[0] for c in r["cleanup"]] == ["d1:tasks:added:t1", "fake:google"]
    assert any("ev9" in c for c in r["cleanup"])
    assert len(plat.d1_reads) == 2, "once before the harness, once after"


def test_a_bearer_the_harness_killed_is_a_leak_unless_declared(tmp_path, monkeypatch):
    """Every cast bearer is probed (GET /v1/whoami) before and after the
    harness: one that answered before and is refused after was destroyed."""
    dead = lambda tok: tok.startswith("multi-")
    plat = FakePlatform(tmp_path, dead_after_harness=dead)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 1
    r = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "leak"
    assert [c.split(" ", 1)[0] for c in r["cleanup"]] == [f"bearer:whoami:removed:{CAST['google']['a']}/A_BEARER"]
    probes = [h["Authorization"] for u, h in plat.gets if u.endswith("/v1/whoami")]
    assert len(probes) == 6, "three bearers (A, A_DLG, the single mint), each probed before and after"
    calls = []
    monkeypatch.setattr(ls, "harness_destroys",
                        lambda path, *run: calls.append(run) or ("bearer:whoami:removed:{A}/*",))
    plat = FakePlatform(tmp_path, dead_after_harness=dead)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline", run_dir=tmp_path / "run2").run() == 0
    r = json.loads((tmp_path / "run2" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "pass"
    assert [e.split(" ", 1)[0] for e in r["expected_destroyed"]] == [f"bearer:whoami:removed:{CAST['google']['a']}/A_BEARER"]
    assert calls == [("google", [])], "the run's provider and argv scope the declaration"


_HOUR_MS = 3_600_000
_T0 = 1_762_768_800_000  # 2026-11-10T10:00:00Z


def _iso(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _sessions(*rows):
    """A D1 read holding only oauth_tokens: (hash, subject, client, refresh_of, expires_ms, revoked)."""
    return {"oauth_tokens": {"pk": ["hashed_token"], "cols": [], "rows": [
        {"hashed_token": h, "subject": sub, "client_id": cl, "refresh_of": ro,
         "expires_at": None if exp is None else _iso(exp), "revoked_at": "x" if rev else None}
        for h, sub, cl, ro, exp, rev in rows]}}


def test_a_bearer_whose_token_expired_on_the_virtual_clock_is_not_destroyed():
    """After a clock jump past the access token's lifetime a bearer nobody
    revoked answers 401: that's expiry, as long as its session is still live
    (a refresh rotated it). The session diff catches a revocation itself."""
    a = "ga@example.test"
    before = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, False),
                       ("rt1", a, "smoke-cli", "at1", _T0 + 90 * 86_400_000, False))
    # A refreshed: at1 revoked by the rotation, at2 is the live session.
    after = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, True),
                      ("rt1", a, "smoke-cli", "at1", _T0 + 90 * 86_400_000, True),
                      ("at2", a, "smoke-cli", None, _T0 + 40 * 86_400_000, False),
                      ("rt2", a, "smoke-cli", "at2", _T0 + 129 * 86_400_000, False))
    alive = {"tok-a": ("A_BEARER", a)}
    later = _T0 + 39 * 86_400_000
    assert ls.expired_bearers(alive, before, after, later) == {"tok-a"}
    assert ls.bearer_findings(alive, {"tok-a": 401}, expired={"tok-a"}) == []
    # Before the token's lifetime is up, a 401 is not expiry.
    assert ls.expired_bearers(alive, before, after, _T0 + _HOUR_MS - 1) == set()
    # A refusal other than 401 is never explained by expiry.
    assert [f.key for f in ls.bearer_findings(alive, {"tok-a": 403}, expired={"tok-a"})] == [
        f"bearer:whoami:changed:{a}/A_BEARER"]


def test_an_expired_bearer_whose_session_is_gone_is_still_removed():
    b = "gb@example.test"
    before = _sessions(("at1", b, "smoke-cli", None, _T0 + _HOUR_MS, False),
                       ("rt1", b, "smoke-cli", "at1", _T0 + 90 * 86_400_000, False))
    alive = {"tok-b": ("B_BEARER", b)}
    later = _T0 + 39 * 86_400_000
    # Offboarded: every row gone.
    assert ls.expired_bearers(alive, before, {"oauth_tokens": {"rows": []}}, later) == set()
    # Revoked, no new session.
    revoked = _sessions(("at1", b, "smoke-cli", None, _T0 + _HOUR_MS, True),
                        ("rt1", b, "smoke-cli", "at1", _T0 + 90 * 86_400_000, True))
    assert ls.expired_bearers(alive, before, revoked, later) == set()
    assert [f.key for f in ls.bearer_findings(alive, {"tok-b": 401}, expired=set())] == [
        f"bearer:whoami:removed:{b}/B_BEARER"]


def test_a_revoke_then_re_mint_after_a_clock_jump_reads_as_expiry_a_known_residual():
    """The residual expired_bearers' docstring and the runbook name: a harness
    that revokes a bearer's session and then re-mints the same subject and
    client after a clock jump past the access lifetime leaves a live session
    of that (subject, client) behind, so the old bearer's 401 reads as expiry
    and the session diff has nothing removed either. Pinned so a change to
    the rule is deliberate; neither side can tell the two apart without the
    worker's hashing key."""
    a = "ga@example.test"
    before = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, False),
                       ("rt1", a, "smoke-cli", "at1", _T0 + 90 * 86_400_000, False))
    # Revoked (destroyed), then a fresh mint for the same client.
    after = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, True),
                      ("rt1", a, "smoke-cli", "at1", _T0 + 90 * 86_400_000, True),
                      ("at9", a, "smoke-cli", None, _T0 + 3 * _HOUR_MS, False),
                      ("rt9", a, "smoke-cli", "at9", _T0 + 92 * 86_400_000, False))
    alive = {"tok-a": ("A_BEARER", a)}
    assert ls.expired_bearers(alive, before, after, _T0 + 2 * _HOUR_MS) == {"tok-a"}
    assert ls.cleanup_diff(ls.StackState(d1=before, fake={}), ls.StackState(d1=after, fake={})) == []
    doc = ls.expired_bearers.__doc__
    assert "re-mint" in doc and "residual" in doc


def test_a_bearer_with_an_unexpired_token_of_its_subject_is_not_excused():
    """Which row is the bearer's is unknown (the hash needs the worker's key):
    every live access row of its subject must have expired."""
    a = "ga@example.test"
    before = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, False),
                       ("at7", a, "other-cli", None, _T0 + 50 * 86_400_000, False))
    alive = {"tok-a": ("A_BEARER", a)}
    assert ls.expired_bearers(alive, before, before, _T0 + 2 * _HOUR_MS) == set()


def test_a_campaign_does_not_report_a_bearer_that_expired_during_a_clock_jump(tmp_path):
    a = CAST["google"]["a"]
    before = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, False))
    after = _sessions(("at1", a, "smoke-cli", None, _T0 + _HOUR_MS, True),
                      ("at2", a, "smoke-cli", None, _T0 + 30 * 86_400_000, False))
    plat = FakePlatform(tmp_path, dead_after_harness=lambda tok: tok.startswith("multi-"),
                        d1_states=[before, after], clock_now_ms=_T0 + 29 * 86_400_000)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 0
    r = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "pass", r["cleanup"]


def test_the_harness_runs_on_the_clock_the_pre_harness_settle_left(tmp_path):
    """The settle before the harness can jump the clock (an armed alarm):
    the harness's offset is read after it, not before."""
    plat = FakePlatform(tmp_path, settle_shift_ms=30_000)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 0
    (_, env), = _harness_runs(plat)
    assert env[ls._local_clock.OFFSET_ENV] == str(CLOCK_OFFSET + AFTER_TAKE_SHIFT + 30_000)


def test_a_bearer_that_was_already_dead_is_not_probed_again(tmp_path):
    plat = FakePlatform(tmp_path, dead_after_harness=lambda tok: False)
    plat.harness_ran = True
    plat.dead_after_harness = lambda tok: tok.startswith("multi-")
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 0


def test_a_restored_fixture_still_gets_the_harness_s_own_mints(tmp_path):
    """meeting-find-smoke's direct C token is the harness's, not the
    fixture's: it is minted after every restore, never kept in cast.env."""
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["meeting-find-smoke.py"], provider="google", fixture="baseline").run() == 0
    assert _campaign(tmp_path, plat, ["meeting-find-smoke.py"], provider="google", fixture="baseline",
                     run_dir=tmp_path / "run2").run() == 0
    names = [Path(c[2]).name for c, _ in plat.runs if c[:2] == UV]
    assert names.count("google-direct-login.py") == 2
    (_, _), (_, env) = _harness_runs(plat)
    assert env["C_GOOGLE_REFRESH"].startswith("direct-")
    snap = next(plat.snap_root.iterdir())
    assert "C_GOOGLE_REFRESH" not in (snap / "cast.env").read_text()


def test_the_cleanup_diff_reads_only_a_settled_stack(tmp_path):
    """A harness's last webhook delivery, waitUntil or debounced replan lands
    after it exits: the stack settles (the launcher's settle route) before the
    before read and before the after read, so the diff sees what landed."""
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 0
    assert plat.events == ["settle", "read_d1", "read_fake", "settle", "read_d1", "read_fake"]
    settles = [u for u, _ in plat.posts if u.endswith("/__fake/local-e2e/settle")]
    assert len(settles) == 2 and all(u.startswith("http://127.0.0.1:") for u in settles)


def test_a_stack_that_never_settles_after_the_harness_is_a_finding(tmp_path):
    plat = FakePlatform(tmp_path, settle_statuses=[200, 500])
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 1
    r = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "leak"
    assert any("did not settle" in c and "alarm" in c for c in r["cleanup"]), r["cleanup"]


def test_a_stack_that_never_settles_before_the_harness_is_a_stack_error(tmp_path):
    plat = FakePlatform(tmp_path, settle_statuses=[500])
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline").run() == 3
    r = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "error" and "settle" in r["error"]
    assert _harness_runs(plat) == [], "no harness runs on an unsettled stack"


def test_no_leak_check_skips_the_cleanup_diff(tmp_path):
    dirty = ls.read_d1(_d1(tmp_path, "b", BASE_ROWS + ("INSERT INTO tasks VALUES ('t1', '{}', 'ga@example.test', 'x')",)))
    plat = FakePlatform(tmp_path, d1_states=[{}, dirty])
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline", leak_check=False).run() == 0
    assert plat.d1_reads == []
    assert not [u for u, _ in plat.gets if u.endswith("/__fake/snapshot")]


def test_declared_destruction_is_reported_not_failed(tmp_path, monkeypatch):
    before = ls.read_d1(_d1(tmp_path, "a", BASE_ROWS))
    after = ls.read_d1(_d1(tmp_path, "b", BASE_ROWS[:2]))
    monkeypatch.setattr(ls, "harness_destroys", lambda path, *run: ("d1:identity_tokens:removed:{B}",))
    plat = FakePlatform(tmp_path, d1_states=[before, after])
    assert _campaign(tmp_path, plat, ["multiuser-smoke.py"], fixture="baseline").run() == 0
    r = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"][0]
    assert r["status"] == "pass" and r["cleanup"] == []
    assert [e.split(" ", 1)[0] for e in r["expected_destroyed"]] == ["d1:identity_tokens:removed:gb@example.test"]


def test_proof_mode_on_a_snapshot_reads_the_cast_from_it(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, [], provider="both", fixture="baseline").run() == 0
    assert _campaign(tmp_path, plat, [], provider="both", fixture="baseline", run_dir=tmp_path / "run2").run() == 0
    summary = json.loads((tmp_path / "run2" / "summary.json").read_text())
    assert [(r["status"], r["fixture_restored"]) for r in summary["runs"]] == [("pass", True)] * len(ls.PROVIDERS)
    assert plat.d1_reads == [], "the whoami proof runs no harness, so there's nothing to diff"


# =============================================================================
# SIGTERM (a CI cancel) tears the stacks down
# =============================================================================


def test_sigterm_handler_turns_sigterm_into_keyboard_interrupt():
    old = signal.getsignal(signal.SIGTERM)
    try:
        ls.install_sigterm_handler()
        with pytest.raises(KeyboardInterrupt):
            # raise_signal delivers to this thread synchronously: the handler
            # runs before the next line, no waiting.
            signal.raise_signal(signal.SIGTERM)
            pytest.fail("SIGTERM did not interrupt")
    finally:
        signal.signal(signal.SIGTERM, old)


@pytest.mark.parametrize("keep", [False, True])
def test_sigterm_mid_campaign_stops_every_launcher_and_child(tmp_path, keep):
    old = signal.getsignal(signal.SIGTERM)
    plat = FakePlatform(tmp_path, sigterm_when_running=2)
    try:
        ls.install_sigterm_handler()
        code = _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], parallel=2, keep=keep).run()
    finally:
        signal.signal(signal.SIGTERM, old)
    assert code == 130
    assert plat.aborted
    assert len(plat.stopped) >= len(plat.started) == 2
    assert all(not h["alive"] for h in plat.handles)
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["exit_code"] == 130 and summary["interrupted"] is True


def test_sigterm_skips_a_job_that_has_not_started(tmp_path):
    old = signal.getsignal(signal.SIGTERM)
    plat = FakePlatform(tmp_path, sigterm_when_running=1)
    try:
        ls.install_sigterm_handler()
        code = _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], parallel=1).run()
    finally:
        signal.signal(signal.SIGTERM, old)
    assert code == 130
    assert len(plat.started) == 1, "the queued job never starts a launcher after the cancel"
    assert len(plat.stopped) >= 1 and all(not h["alive"] for h in plat.handles)
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert [r["status"] for r in summary["runs"]] == ["interrupted", "interrupted"], \
        [(r.get("status"), r.get("error"), r.get("harness_exit")) for r in summary["runs"]]


def test_a_cancel_during_submission_still_reports_every_job(tmp_path, monkeypatch):
    """The cancel can land while the campaign is still handing jobs to its
    pool (a fast first job's harness, or a CI cancel, before the second job
    is submitted). The unsubmitted job must still be in the summary."""
    real = ls.ThreadPoolExecutor

    class CancelOnSecondSubmit(real):
        submitted = 0

        def submit(self, fn, *a, **kw):
            type(self).submitted += 1
            if type(self).submitted == 2:
                raise KeyboardInterrupt("cancel mid-submission")
            return super().submit(fn, *a, **kw)
    monkeypatch.setattr(ls, "ThreadPoolExecutor", CancelOnSecondSubmit)
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], parallel=2).run() == 130
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert [(r["harness"], r["provider"]) for r in summary["runs"]] == [
        ("config-smoke.py", "google"), ("feed-smoke.py", "google")]
    assert summary["runs"][1]["status"] == "interrupted"
    assert all(not h["alive"] for h in plat.handles)


def test_a_cancel_never_raises_inside_the_campaigns_pool(tmp_path, monkeypatch):
    """The flake's root cause. A SIGTERM handled as KeyboardInterrupt can land
    anywhere in the main thread, including inside ThreadPoolExecutor.submit
    between starting a worker thread and registering it, which orphans a
    running job from shutdown(): its row was written before the job ended
    ('error', no error text). While the pool runs, a cancel must only be
    noted, and acted on at the campaign's own checkpoint."""
    real = ls.ThreadPoolExecutor
    raised_inside = []

    class SignalInsideSubmit(real):
        def submit(self, fn, *a, **kw):
            fut = super().submit(fn, *a, **kw)
            try:
                signal.raise_signal(signal.SIGTERM)  # synchronous: the handler runs here
            except KeyboardInterrupt:
                raised_inside.append(True)
                raise
            return fut
    monkeypatch.setattr(ls, "ThreadPoolExecutor", SignalInsideSubmit)
    old = signal.getsignal(signal.SIGTERM)
    plat = FakePlatform(tmp_path, harness_waits_for_abort=True)
    try:
        ls.install_sigterm_handler()
        before = signal.getsignal(signal.SIGTERM)
        code = _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], parallel=2).run()
        assert signal.getsignal(signal.SIGTERM) is before, "run() restores the handler it found"
    finally:
        signal.signal(signal.SIGTERM, old)
    assert raised_inside == [], "a SIGTERM raised inside the pool's own code"
    assert code == 130
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["interrupted"] is True
    for r in summary["runs"]:
        assert r["status"] == "interrupted", r
    assert all(not h["alive"] for h in plat.handles)


def test_a_cancel_during_pool_shutdown_is_not_swallowed(tmp_path, monkeypatch):
    """A SIGTERM after the loop's last check but before the handlers are
    restored (here: inside shutdown) still interrupts the run."""
    real = ls.ThreadPoolExecutor

    class SignalInsideShutdown(real):
        def shutdown(self, *a, **kw):
            signal.raise_signal(signal.SIGTERM)  # trapped: only sets the flag
            return super().shutdown(*a, **kw)
    monkeypatch.setattr(ls, "ThreadPoolExecutor", SignalInsideShutdown)
    old = signal.getsignal(signal.SIGTERM)
    plat = FakePlatform(tmp_path)
    try:
        ls.install_sigterm_handler()
        code = _campaign(tmp_path, plat, ["config-smoke.py"]).run()
    finally:
        signal.signal(signal.SIGTERM, old)
    assert code == 130
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["interrupted"] is True and summary["exit_code"] == 130
    assert plat.aborted and all(not h["alive"] for h in plat.handles)


def test_the_signal_trap_is_undone_when_the_pool_cannot_be_built(tmp_path, monkeypatch):
    class Broken:
        def __init__(self, *a, **kw):
            raise RuntimeError("no threads for you")
    monkeypatch.setattr(ls, "ThreadPoolExecutor", Broken)
    before = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
    with pytest.raises(RuntimeError, match="no threads"):
        _campaign(tmp_path, FakePlatform(tmp_path), ["config-smoke.py"]).run()
    assert {sig: signal.getsignal(sig) for sig in before} == before


class _Events:
    """local-smoke's start-line stream: each line, with how many stacks had
    been started and stopped when it was written."""

    def __init__(self, plat):
        self.plat, self.lines, self._buf = plat, [], ""

    def write(self, text):
        self._buf += text
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            self.lines.append((line, len(self.plat.started), len(self.plat.stopped)))
        return len(text)

    def flush(self):
        pass

    def starts(self):
        return [(ls.parse_start_line(line), started, stopped) for line, started, stopped in self.lines
                if ls.parse_start_line(line) is not None]


def test_each_job_prints_a_start_line_when_it_takes_a_slot(tmp_path):
    """The smoke runner shows a batch row running only once local-smoke
    starts its harness: one machine-readable line per job on stdout, with
    the job's index in run-spec order (summary.json's) and its script."""
    plat = FakePlatform(tmp_path)
    events = _Events(plat)
    specs = ["config-smoke.py", "timezone-smoke.py", "feed-smoke.py", "booking-smoke.py --mode base"]
    assert _campaign(tmp_path, plat, specs, parallel=2, events=events).run() == 0
    starts = events.starts()
    assert sorted(s for s, _a, _b in starts) == [
        (0, "config-smoke.py", "google"), (1, "timezone-smoke.py", "google"),
        (2, "feed-smoke.py", "google"), (3, "booking-smoke.py", "google")]
    for (index, _h, _p), started, stopped in starts:
        # Only once a slot is free (the first two take the two slots), and
        # before its own stack starts: the other slot's is the only one up.
        assert stopped >= index - 1 and started - stopped <= 1, (index, started, stopped)
    # Exactly one line each, and nothing else on the stream.
    assert len(events.lines) == 4
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert [r["harness"] for r in summary["runs"]] == [h for (_i, h, _p), _a, _b in sorted(starts)]


def test_start_lines_round_trip_and_ignore_other_output():
    line = ls.start_line(3, "poll-smoke.py", "microsoft")
    assert line.startswith("local-smoke:start {")
    assert ls.parse_start_line(line) == (3, "poll-smoke.py", "microsoft")
    for other in ("local-smoke: exit 0; summary x", "[PASS ] config-smoke.py (google, http://127.0.0.1:1)",
                  "local-smoke:start not-json", 'local-smoke:start {"index": "x"}', ""):
        assert ls.parse_start_line(other) is None, other


def test_a_job_the_cancel_skips_prints_no_start_line(tmp_path):
    old = signal.getsignal(signal.SIGTERM)
    plat = FakePlatform(tmp_path, sigterm_when_running=1)
    events = _Events(plat)
    try:
        ls.install_sigterm_handler()
        code = _campaign(tmp_path, plat, ["config-smoke.py", "feed-smoke.py"], parallel=1, events=events).run()
    finally:
        signal.signal(signal.SIGTERM, old)
    assert code == 130
    assert [s for s, _a, _b in events.starts()] == [(0, "config-smoke.py", "google")]


def test_parallel_runs_on_separate_stacks_ports_and_state(tmp_path):
    plat = FakePlatform(tmp_path)
    specs = ["config-smoke.py", "timezone-smoke.py", "feed-smoke.py", "booking-smoke.py"]
    assert _campaign(tmp_path, plat, specs, parallel=2).run() == 0
    assert plat.max_concurrent == 2
    ports = {(c[c.index("--port") + 1], c[c.index("--fake-port") + 1]) for c, _ in plat.started}
    assert ports == {("19100", "19101"), ("19102", "19103")}
    states = [c[c.index("--state") + 1] for c, _ in plat.started]
    assert len(set(states)) == 4, "every harness starts from its own fresh state"
    assert len(plat.stopped) == 4


def test_proof_mode_mints_and_checks_whoami_per_provider(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, [], provider="both").run() == 0
    whoami = [u for u, _ in plat.gets if u.endswith("/v1/whoami")]
    assert len(whoami) == len(ls.PROVIDERS)
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert [(r["harness"], r["provider"], r["status"], r["whoami"]) for r in summary["runs"]] == [
        ("(whoami)", p, "pass", CAST[p]["a"]) for p in ls.PROVIDERS]


def test_cli_rejects_bad_input_with_exit_2(capsys):
    assert ls.main(["--fixture", "nope", "config-smoke.py"]) == 2
    assert ls.main(["nope-smoke.py"]) == 2
    assert ls.main(["--parallel", "0", "config-smoke.py"]) == 2
    assert ls.main(["--port-base", "8787", "config-smoke.py"]) == 2


def test_cli_wires_flags_into_the_campaign(monkeypatch, tmp_path):
    seen = {}

    class Spy:
        def __init__(self, **kw):
            seen.update(kw)

        def run(self):
            return 0
    monkeypatch.setattr(ls, "Campaign", Spy)
    installed = []
    monkeypatch.setattr(ls, "install_sigterm_handler", lambda: installed.append(True))
    assert ls.main(["--provider", "both", "--parallel", "3", "--port-base", "19120", "--state", "delete",
                    "--no-leak-check", "--keep", "config-smoke.py --x", "feed-smoke.py"]) == 0
    assert seen["provider"] == "both" and seen["parallel"] == 3 and seen["port_base"] == 19120
    assert seen["state"] == "delete" and seen["leak_check"] is False and seen["keep"] is True
    assert [s.name for s in seen["specs"]] == ["config-smoke.py", "feed-smoke.py"]
    assert seen["results_path"] == REPO / "worker/.local-e2e/results.json"
    assert installed == [True], "main installs the SIGTERM teardown before the campaign starts"



# =============================================================================
# Card C1: suites, the CI tier, and the fake dump a failed run leaves
# =============================================================================


def test_suites_file_holds_core_and_every_run_is_a_harness():
    suites = ls.load_suites()
    assert "core" in suites["suites"], "CI runs --suite core"
    for name, runs in suites["suites"].items():
        assert isinstance(runs, list), name
        for run in runs:
            ls.RunSpec.parse(run)


def test_core_holds_the_ladders_green_locally_so_far():
    """Plan "What runs on a PR", Core: the plan's list, as ladders land (T1:
    config, timezone, feed; T2 regression with --webhook-check; T4 multiuser
    M1-M6; T7 booking base; T6 poll P1-P7 and the rest of poll-smoke; T9
    delegation D1-D8, added by the coordinator past the plan's list). ms-smoke
    (T3) is green but not in Core."""
    core = [ls.RunSpec.parse(r) for r in ls.load_suites()["suites"]["core"]]
    assert [(s.name, s.argv("microsoft")) for s in core] == [
        ("config-smoke.py", []),
        ("timezone-smoke.py", []),
        ("feed-smoke.py", ["--provider", "microsoft"]),
        ("regression-smoke.py", ["--provider", "microsoft"]),
        ("regression-smoke.py", ["--provider", "microsoft", "--webhook-check"]),
        ("multiuser-smoke.py", ["--provider", "microsoft", "--levels", "1,2,3,4,5,6"]),
        ("booking-smoke.py", ["--provider", "microsoft"]),
        ("poll-smoke.py", ["--provider", "microsoft"]),
        ("delegation-smoke.py", ["--provider", "microsoft"]),
    ]


def test_skip_tier_paths_are_the_plans():
    """Plan "CI integration": docs-only, marketing, analysis or bench PRs run nothing."""
    assert ls.load_suites()["skip"]["paths"] == ["docs/**", "*.md", "marketing/**", "analysis/**", "bench/**"]


@pytest.mark.parametrize("changed,tier", [
    (["docs/runbook.md", "docs/guide/x.txt"], "skip"),
    (["README.md", "worker/CLAUDE.md", "marketing/video/a.tsx", "analysis/c.csv", "bench/runners/x.mjs"], "skip"),
    (["docs/runbook.md", "worker/src/index.ts"], "core"),
    (["docs.txt"], "core"),
    ([], "core"),
    # Card Q4: a mapped path adds to Core. An "everything" path is Core in CI:
    # only the local-e2e:full label buys the Full tier.
    (["worker/src/booking/claim.ts"], "affected"),
    (["docs/runbook.md", "bin/meeting-smoke.py"], "affected"),
    (["bin/local-smoke.py"], "core"),
    (["worker/src/util/address.ts", "worker/migrations/0099_x.sql"], "core"),
    (["worker/src/booking/claim.ts", "worker/migrations/0099_x.sql"], "core"),
])
def test_tier_for_changed_paths(changed, tier):
    assert ls.tier_for(changed) == tier


@pytest.mark.parametrize("changed,labels,tier", [
    (["worker/src/util/address.ts"], ["local-e2e:full"], "full"),
    (["worker/migrations/0099_x.sql"], ["local-e2e:full"], "full"),
    # An explicit ask wins even on a docs-only PR.
    (["docs/runbook.md"], ["local-e2e:full"], "full"),
    (["docs/runbook.md"], ["other", "local-e2e:fullish"], "skip"),
    (["worker/src/util/address.ts"], ["bug"], "core"),
])
def test_the_full_label_selects_the_full_tier(changed, labels, tier):
    assert ls.tier_for(changed, labels=labels) == tier


def test_cli_print_tier_reads_a_changed_files_list(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(ls, "Campaign", lambda **kw: pytest.fail("--print-tier never starts a campaign"))
    f = tmp_path / "changed.txt"
    f.write_text("docs/a.md\n\nbench/x.py\n")
    assert ls.main(["--print-tier", str(f)]) == 0
    assert capsys.readouterr().out == "skip\n"
    f.write_text("docs/a.md\nworker/src/x.ts\n")
    assert ls.main(["--print-tier", str(f)]) == 0
    assert capsys.readouterr().out == "core\n"


def _spy_campaign(monkeypatch):
    seen = {}

    class Spy:
        def __init__(self, **kw):
            seen.update(kw)

        def run(self):
            return 0
    monkeypatch.setattr(ls, "Campaign", Spy)
    monkeypatch.setattr(ls, "install_sigterm_handler", lambda: None)
    return seen


def test_cli_suite_runs_the_suites_list(monkeypatch):
    seen = _spy_campaign(monkeypatch)
    monkeypatch.setattr(ls, "load_suites", lambda: {"suites": {"core": ["config-smoke.py", "feed-smoke.py --x"]},
                                                    "skip": {"paths": []}})
    assert ls.main(["--suite", "core", "--provider", "both"]) == 0
    assert [(s.name, s.args) for s in seen["specs"]] == [("config-smoke.py", ()), ("feed-smoke.py", ("--x",))]


def test_a_bare_cli_spec_inherits_its_suite_runs_flags(monkeypatch, capsys):
    """The smoke runner hands local-smoke a bare run spec. One that is a
    bin/local-suites.toml run ({provider} filled in, args exactly) gets that
    entry's setup, as CI's suite run does: meeting-find-smoke's fanout twin
    needs MEETING_FIND_FANOUT on its stacks."""
    seen = _spy_campaign(monkeypatch)
    assert ls.main(["--provider", "google", "meeting-find-smoke.py --provider google --fanout",
                    "meeting-find-smoke.py --provider google"]) == 0
    fanout, plain = seen["specs"]
    assert dict(fanout.flags) == {"MEETING_FIND_FANOUT": "true"}
    assert plain.flags == ()
    err = capsys.readouterr().err
    assert "meeting-find-smoke.py --provider google --fanout" in err and "MEETING_FIND_FANOUT=true" in err


def _suites(*runs):
    return {"suites": {"core": []}, "groups": {"g": {"runs": list(runs)}}, "skip": {"paths": []}}


def test_a_bare_cli_spec_inherits_its_suite_runs_profile_fixture_and_expected_partial():
    suites = _suites({"run": "limits.py --provider {provider}", "fixture": "near-quota"},
                     # A harness both trees ship (the public one has no trial-posture.py).
                     {"run": "time-driven.py --provider {provider}", "profile": "trial"},
                     {"run": "poll-smoke.py --provider {provider}",
                      "expect_partial": {"microsoft": ["P9"]}})
    specs, notes = ls.inherit_suite_setup(
        [ls.RunSpec.parse("limits.py --provider microsoft"), ls.RunSpec.parse("time-driven.py --provider google"),
         ls.RunSpec.parse("poll-smoke.py --provider microsoft"), ls.RunSpec.parse("limits.py --provider x")],
        ("google", "microsoft"), suites)
    assert specs[0].fixture == "near-quota"
    assert specs[1].profile == "trial"
    assert specs[2].expect_partial == (("microsoft", ("P9",)),)
    assert specs[3] == ls.RunSpec.parse("limits.py --provider x")   # args differ: no match
    assert len(notes) == 3


def test_a_bare_cli_spec_matching_suite_runs_that_disagree_inherits_nothing():
    """config-smoke.py is a core run and, under the trial profile, a
    trial-posture run: which one a bare spec means is unknowable, so it
    keeps the plain setup."""
    suites = _suites("config-smoke.py", {"run": "config-smoke.py", "profile": "trial"})
    specs, notes = ls.inherit_suite_setup([ls.RunSpec.parse("config-smoke.py")], ("google",), suites)
    assert specs == [ls.RunSpec.parse("config-smoke.py")]
    assert notes == []


def test_a_cli_profile_or_fixture_wins_over_an_inherited_one():
    suites = _suites({"run": "limits.py --provider {provider}", "fixture": "near-quota",
                      "flags": {"X_FLAG": "1"}})
    specs, _notes = ls.inherit_suite_setup([ls.RunSpec.parse("limits.py --provider google")], ("google",), suites,
                                           cli_fixture="baseline")
    assert specs[0].fixture is None and dict(specs[0].flags) == {"X_FLAG": "1"}


def test_every_suite_run_with_a_setup_reaches_its_bare_twin():
    """Every flags/profile/fixture entry of the real bin/local-suites.toml is
    what its bare twin (as the smoke runner writes it) runs under, unless
    another entry with the same run disagrees."""
    suites = ls.load_suites()
    entries = [*[e for v in suites["suites"].values() if isinstance(v, list) for e in v],
               *[e for g in suites.get("groups", {}).values() for e in g.get("runs", [])]]
    checked = 0
    for e in entries:
        if not isinstance(e, dict) or not ({"flags", "profile", "fixture"} & set(e)):
            continue
        spec = ls.RunSpec.from_entry(e)
        if spec.profile not in ls.PROFILES:
            continue
        prov = (spec.providers or ls.PROVIDERS)[0]
        bare = ls.RunSpec.parse(shlex.join([spec.name, *spec.argv(prov)]))
        got, _ = ls.inherit_suite_setup([bare], (prov,), suites)
        rivals = {(o.flags, o.profile, o.fixture) for o in map(ls.RunSpec.from_entry, entries)
                  if o.name == spec.name and o.argv(prov) == spec.argv(prov)}
        if len(rivals) == 1:
            assert (got[0].flags, got[0].profile, got[0].fixture) == (spec.flags, spec.profile, spec.fixture), e
            checked += 1
    # A floor so the loop can't silently check nothing: the public suites have
    # three such entries (its trial-posture run is stripped), this tree four.
    assert checked >= 3


def test_cli_empty_suite_is_the_whoami_proof(monkeypatch):
    """Until the ladders land, core holds no harness: the job still proves
    bring-up, mint and teardown."""
    seen = _spy_campaign(monkeypatch)
    monkeypatch.setattr(ls, "load_suites", lambda: {"suites": {"core": []}, "skip": {"paths": []}})
    assert ls.main(["--suite", "core"]) == 0
    assert seen["specs"] == []


def test_cli_relative_run_dir_is_made_absolute(monkeypatch, tmp_path):
    """The launcher runs in worker/, so a relative --run-dir (CI passes one)
    would name a state dir under worker/worker/ and be refused."""
    seen = _spy_campaign(monkeypatch)
    monkeypatch.chdir(tmp_path)
    assert ls.main(["--run-dir", "rel/ci"]) == 0
    assert seen["run_dir"] == tmp_path.resolve() / "rel" / "ci"


def test_cli_suite_refuses_unknown_names_and_explicit_runs(monkeypatch):
    _spy_campaign(monkeypatch)
    assert ls.main(["--suite", "nope"]) == 2
    assert ls.main(["--suite", "core", "config-smoke.py"]) == 2


def test_a_failed_run_dumps_the_fake_journal_and_state_before_teardown(tmp_path):
    plat = FakePlatform(tmp_path, harness_rc=1)
    real_stop = plat.stop

    def stop(handle):
        assert any(u.endswith("/__fake/state") for u, _ in plat.gets), "dump while the stack is still up"
        real_stop(handle)
    plat.stop = stop
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 1
    assert plat.stopped
    job_dir = next((tmp_path / "run").glob("00-*"))
    journal = json.loads((job_dir / "fake-journal.json").read_text())["entries"]
    assert journal[0]["path"] == "/all"
    assert journal[0]["requestHeaders"] == {"authorization": "<redacted>", "accept": "application/json"}
    assert journal[1]["url"] == "https://accounts.google.test/auth?code=<redacted>&state=st"
    assert journal[1]["requestBody"] == \
        "grant_type=authorization_code&code=<redacted>&client_secret=<redacted>&code_verifier=<redacted>"
    assert json.loads(journal[1]["responseBody"]) == {"access_token": "<redacted>", "expires_in": 3599,
                                                      "refresh_token": "<redacted>"}
    for secret in ("at-1", "at-2", "rt-2", "c0de", "s3cr3t"):
        assert secret not in (job_dir / "fake-journal.json").read_text(), secret
    assert json.loads((job_dir / "fake-state.json").read_text()) == {"store": {"calendars": 1, "clients": [{"clientId": "c", "clientSecret": "<redacted>"}], "grants": [{"refresh_token": "<redacted>", "accessToken": "<redacted>", "tokenType": "Bearer", "password": "<redacted>", "secret_hash": "<redacted>"}]}}
    assert "s3cr3t" not in (job_dir / "fake-state.json").read_text()
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summary["runs"][0]["fake_dump"] == [str(job_dir / "fake-journal.json"), str(job_dir / "fake-state.json")]


def test_a_passing_run_dumps_nothing(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 0
    job_dir = next((tmp_path / "run").glob("00-*"))
    assert not (job_dir / "fake-state.json").exists()
    assert not any(u.endswith("/__fake/state") for u, _ in plat.gets)


_DUMP_DRIVER = REPO / "worker/local/test/fake-dump-after-signin.mjs"
_TSX = REPO / "worker/node_modules/.bin/tsx"


def _fake_gate(available: bool, env) -> str:
    """The real-fake test needs worker/node_modules. Locally a missing fake is
    a skip; CI's local-e2e job sets LOCAL_E2E_REQUIRE_FAKE=1, where it is a
    failure, so the test can never silently stop running there."""
    if available:
        return "run"
    return "fail" if env.get("LOCAL_E2E_REQUIRE_FAKE") == "1" else "skip"


@pytest.mark.parametrize("available,env,want", [
    (True, {}, "run"),
    (True, {"LOCAL_E2E_REQUIRE_FAKE": "1"}, "run"),
    (False, {}, "skip"),
    (False, {"LOCAL_E2E_REQUIRE_FAKE": "0"}, "skip"),
    (False, {"LOCAL_E2E_REQUIRE_FAKE": "1"}, "fail"),
])
def test_the_real_fake_is_required_only_when_ci_says_so(available, env, want):
    assert _fake_gate(available, env) == want


def test_redact_scrubs_every_credential_from_a_real_fake_dump():
    """The fake's live credentials are dict KEYS (`codes`, `accessTokens`,
    `refreshTokens` in Google OAuth and Entra state), and Graph's
    `clientState` sits both as a field and inside request bodies. Built from
    the pinned calendar-mocks, in-process, after a sign-in per provider."""
    gate = _fake_gate(_TSX.exists() and (REPO / "worker/node_modules/calendar-mocks").exists(), os.environ)
    if gate != "run":
        msg = "needs worker/node_modules (npm ci) to build the real fake"
        pytest.fail(f"{msg}; LOCAL_E2E_REQUIRE_FAKE=1 forbids a skip") if gate == "fail" else pytest.skip(msg)
    import subprocess
    out = subprocess.run([str(_TSX), str(_DUMP_DRIVER.relative_to(REPO / "worker"))], cwd=REPO / "worker",
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    dump = json.loads(out.stdout)
    raw = json.dumps(dump["state"]) + json.dumps(dump["journal"])
    present = [s for s in dump["secrets"] if s in raw]
    assert len(present) >= 10, "the dump carries the run's credentials, so the check below means something"
    red = json.dumps(ls.redact(dump["state"])) + json.dumps(ls.redact(dump["journal"]))
    survivors = [s[:8] + "..." for s in present if s in red]
    assert survivors == []
    # Still a useful dump: who signed in, and the subscription itself.
    assert CAST["google"]["a"] in red and "/me/events" in red


# =============================================================================
# Card Q4: the path map, the Affected and Full tiers
# =============================================================================

SUITES = ls.load_suites()
SMOKE_HARNESSES = sorted(p.name for p in BIN.glob("*-smoke.py") if p.name != "local-smoke.py")
SRC_DIRS = sorted(p.name for p in (REPO / "worker" / "src").iterdir() if p.is_dir())


def _names(specs):
    return [(s.name, s.args) for s in specs]


def test_every_smoke_harness_is_reachable_from_the_path_map():
    assert SMOKE_HARNESSES, "bin/*-smoke.py"
    assert ls.unreachable_harnesses(SUITES, BIN) == []


def test_the_reachability_check_fails_for_a_harness_the_map_lost():
    doctored = json.loads(json.dumps(SUITES))
    del doctored["groups"]["meeting"]
    assert ls.unreachable_harnesses(doctored, BIN) == ["meeting-smoke.py"]


def test_every_worker_src_directory_is_mapped():
    assert "polls" in SRC_DIRS
    assert ls.unmapped_src_dirs(SUITES, REPO / "worker" / "src") == []


def test_the_src_check_fails_for_a_new_directory(tmp_path):
    (tmp_path / "polls").mkdir()
    (tmp_path / "brand-new").mkdir()
    assert ls.unmapped_src_dirs(SUITES, tmp_path) == ["brand-new"]


def test_every_rule_names_known_groups_and_every_group_run_is_a_harness():
    groups = SUITES["groups"]
    for rule in SUITES["affected"]:
        assert rule["paths"], rule
        for g in rule["adds"]:
            assert g == "everything" or g in groups, (rule, g)
    for name, g in groups.items():
        for entry in g.get("runs", []):
            ls.RunSpec.from_entry(entry)
        if not g.get("runs"):
            assert g.get("pending"), f"group {name} has no runs and names no card"


@pytest.mark.parametrize("path,groups", [
    # The plan's table, row by row.
    ("worker/src/polls/engine.ts", {"poll"}),
    ("worker/src/cron/poll-sweep.ts", {"poll"}),
    ("bin/poll-smoke.py", {"poll"}),
    ("worker/src/booking/claim.ts", {"booking"}),
    ("worker/src/cron/booking-decline-sweep.ts", {"booking"}),
    ("bin/booking-smoke.py", {"booking"}),
    ("worker/src/meetings/identify.ts", {"meeting"}),
    ("bin/meeting-smoke.py", {"meeting"}),
    ("worker/src/meeting-find/find.ts", {"meeting-find", "engine"}),
    ("worker/src/meeting-placement/x.ts", {"meeting-find", "engine"}),
    ("worker/src/engine/search.ts", {"meeting-find", "engine"}),
    ("worker/src/delegations/route.ts", {"delegation"}),
    ("worker/src/auth/credential-route.ts",
     {"delegation", "identity", "trial-posture", "lifecycle", "credential-loss"}),
    ("worker/src/auth/oauth.ts", {"identity", "delegation", "trial-posture", "lifecycle", "credential-loss"}),
    ("worker/src/lifecycle/offboard.ts", {"identity", "delegation", "trial-posture", "lifecycle", "credential-loss"}),
    ("worker/src/admin/rebind.ts", {"identity", "delegation", "trial-posture", "lifecycle", "credential-loss"}),
    ("worker/src/confirm/page.ts", {"identity", "delegation", "trial-posture", "lifecycle", "credential-loss"}),
    ("worker/src/middleware/body-limit.ts", {"limits"}),
    ("worker/src/db/quotas.ts", {"limits"}),
    ("worker/src/public-read/cache.ts", {"limits"}),
    ("worker/src/calendar-feed/ics.ts", {"feed"}),
    ("bin/identity-smoke.py", {"identity"}),
    ("bin/ms-smoke.py", {"ms"}),
    # LS6: the Monday cron, the cron dispatch and the scenario itself.
    ("worker/src/cron/monday-resolve.ts", {"time-driven"}),
    ("worker/src/cron/scheduled-entry.ts", {"time-driven"}),
    ("bin/local-scenarios/time-driven.py", {"time-driven"}),
    # LS3: the scenario itself, and the delegation grace it pins (CL6).
    ("bin/local-scenarios/credential-loss.py", {"credential-loss"}),
    ("worker/src/delegations/verified-recently.ts", {"delegation", "credential-loss"}),
    ("worker/src/cron/delegation-maintenance.ts", {"delegation", "credential-loss"}),
    # LS2: the scenario, its fixture's seed, and the limits' own sources
    # outside the plan's three rows (mail cap, pending-action cap).
    ("bin/local-scenarios/limits.py", {"limits"}),
    ("bin/near-quota-seed.py", {"limits"}),
    ("worker/src/mail/outbound-cap.ts", {"limits"}),
    ("worker/src/db/pending-actions.ts", {"limits"}),
    # LS5: the webhook debounce, renewal, the poll walk's write cap, the
    # delegated poll pass and the scenario itself.
    ("worker/src/cron/renew-subscriptions.ts", {"multiuser", "provider-weather"}),
    ("worker/src/durable-objects/resolve-coordinator.ts", {"provider-weather"}),
    ("worker/src/polls/booking.ts", {"poll", "provider-weather"}),
    ("worker/src/cron/delegated-poll-pass.ts", {"delegation", "provider-weather"}),
    ("bin/local-scenarios/provider-weather.py", {"provider-weather"}),
    # LS4: the scenario.
    ("bin/local-scenarios/lifecycle.py", {"lifecycle"}),
    # LS1: the scenario, its crowd seed step and their shared helper.
    ("bin/local-scenarios/many-accounts.py", {"many-accounts"}),
    ("bin/local-crowd-seed.py", {"many-accounts"}),
    ("bin/_local_crowd.py", {"many-accounts"}),
    # Not in the plan's table: whole-directory core-only rules keep every
    # worker/src directory mapped (core already covers them).
    ("worker/src/util/address.ts", set()),
    ("worker/src/schema/task.ts", set()),
    ("worker/src/index.ts", set()),
    ("README.txt", set()),
])
def test_the_path_map(path, groups):
    assert ls.path_groups(path, SUITES) == groups


@pytest.mark.parametrize("path", [
    "worker/src/providers/google/calendar.ts", "worker/src/index-providers.ts", "worker/src/webhooks/google.ts",
    "worker/src/planning/resolve.ts", "worker/migrations/0099_x.sql", "worker/wrangler.toml",
    "bin/_smoke_lib.py", "bin/_smoke_registry.py", "bin/smoke-runner.py", "bin/local-smoke.py",
    "bin/fixtures/local/baseline.json", "worker/local/launch.mjs", "worker/package.json",
    "worker/package-lock.json",
])
def test_everything_paths(path):
    assert ls.path_groups(path, SUITES) == {"everything"}


def test_affected_is_core_plus_the_mapped_groups_without_duplicates():
    specs, notes = ls.suite_specs("affected", changed=["worker/src/booking/claim.ts", "docs/x.md"])
    core, _ = ls.suite_specs("core")
    assert _names(specs[:len(core)]) == _names(core)
    # Booking base is already core; only decline is added.
    assert _names(specs[len(core):]) == [("booking-smoke.py", ("--provider", "{provider}", "--mode", "decline"))]
    assert notes == []


def test_affected_with_nothing_mapped_is_core():
    specs, _ = ls.suite_specs("affected", changed=["worker/src/util/address.ts"])
    assert _names(specs) == _names(ls.suite_specs("core")[0])


def test_affected_with_an_everything_path_is_full():
    specs, notes = ls.suite_specs("affected", changed=["worker/src/planning/resolve.ts"])
    full, full_notes = ls.suite_specs("full")
    assert _names(specs) == _names(full) and notes == full_notes


def test_a_pending_group_is_named_not_run():
    """A group whose card hasn't landed is mapped but not run: named in the
    notes, on Affected and Full alike. Every real group has landed, so the
    test pends a synthetic one in its own copy of the suites."""
    import copy
    suites = copy.deepcopy(SUITES)
    suites["groups"]["not-landed"] = {"pending": "LS99", "runs": []}
    suites["affected"].append({"paths": ["worker/src/not-landed/**"], "adds": ["not-landed"]})
    specs, notes = ls.suite_specs("affected", changed=["worker/src/not-landed/x.ts"], suites=suites)
    assert "not-landed: not run yet (card LS99)" in notes, notes
    assert _names(specs) == _names(ls.suite_specs("core", suites=suites)[0])
    specs, notes = ls.suite_specs("full", suites=suites)
    assert "not-landed: not run yet (card LS99)" in notes, notes
    # T12, LS3 and LS5 landed: trial-posture, credential-loss and
    # provider-weather run, never noted.
    for g in ("trial-posture", "credential-loss", "provider-weather"):
        assert "pending" not in SUITES["groups"][g], g
    specs, notes = ls.suite_specs("affected", changed=["worker/src/auth/x.ts"])
    assert not any(" not run yet " in n for n in notes), notes


def test_no_landed_local_scenario_is_still_pending():
    """A local-only scenario registers in HARNESSES when its card lands; its
    group must then run it, not stay `pending` (LS4's lifecycle sat pending
    after it landed, so Full and Affected skipped it)."""
    harnesses = ls._registry().HARNESSES
    stale = []
    for name, g in SUITES["groups"].items():
        h = harnesses.get(name)
        if not g.get("pending") or h is None:
            continue
        if h.script.startswith("bin/local-scenarios/") and (REPO / h.script).is_file():
            stale.append(f"{name} (pending {g['pending']}, {h.script} registered)")
    assert stale == [], stale


def test_lifecycle_group_runs_once_ls4_landed():
    """LS4 landed: the lifecycle group runs the scenario on every provider,
    from the campaign's fixture, on Full and on an auth/lifecycle change."""
    assert "pending" not in SUITES["groups"]["lifecycle"]
    assert SUITES["groups"]["lifecycle"]["runs"] == ["lifecycle.py --provider {provider}"]
    specs, notes = ls.suite_specs("full")
    assert ("lifecycle.py", ("--provider", "{provider}")) in _names(specs)
    assert not any(n.startswith("lifecycle:") for n in notes), notes
    specs, notes = ls.suite_specs("affected", changed=["worker/src/lifecycle/sweep-inactive.ts"])
    assert "lifecycle.py" in [s.name for s in specs]
    specs, _ = ls.suite_specs("affected", changed=["bin/local-scenarios/lifecycle.py"])
    assert "lifecycle.py" in [s.name for s in specs]


def test_delegation_group_runs_once_t9_landed():
    """T9 landed delegation-smoke green locally: a delegation change runs it."""
    specs, notes = ls.suite_specs("affected", changed=["worker/src/delegations/x.ts"])
    assert "delegation-smoke.py" in [s.name for s in specs]
    assert not any(n.startswith("delegation:") for n in notes), notes


def test_poll_group_runs_once_t6_landed():
    """T6 landed poll-smoke green locally: its group is no longer pending."""
    assert "pending" not in SUITES["groups"]["poll"]
    assert SUITES["groups"]["poll"]["runs"] == ["poll-smoke.py --provider {provider}"]
    specs, notes = ls.suite_specs("affected", changed=["worker/src/polls/engine.ts"])
    assert "poll-smoke.py" in [s.name for s in specs]
    assert not any(n.startswith("poll:") for n in notes), notes


def test_full_is_core_and_every_group_on_its_providers():
    specs, notes = ls.suite_specs("full")
    names = _names(specs)
    core, _ = ls.suite_specs("core")
    assert names[:len(core)] == _names(core)
    assert len(specs) == len({ls._key(s) for s in specs})
    for name, g in SUITES["groups"].items():
        if g.get("pending"):
            continue
        for entry in g["runs"]:
            want = ls.RunSpec.from_entry(entry)
            if want.profile not in ls.PROFILES:
                # The public tree lacks the trial profile: noted, not run.
                assert any(n.startswith(f"{want.name}: profile {want.profile}") for n in notes), (name, notes)
                continue
            assert (want.name, want.args) in names, (name, entry)
    ms = next(s for s in specs if s.name == "ms-smoke.py")
    assert ms.providers == ("microsoft",)
    # The hooks the later cards fill are named on every Full run.
    for hook in ("realistic_profile", "second_instant", "reset_dirty"):
        assert hook in SUITES["full"]["hooks"], hook
        assert any(n.startswith(f"{hook}: not built yet") for n in notes), (hook, notes)
    # Card Q3 built the mutation table: its own invocation (--mutate), which
    # CI's Full legs run as a step of their own, never a Full run's quirk.
    assert "mutation_table" not in SUITES["full"]["hooks"]
    assert "--quirk-profile realistic" in SUITES["full"]["hooks"]["realistic_profile"]
    # Every local-only scenario card has landed: no group is pending.
    assert [g for g, v in SUITES["groups"].items() if v.get("pending")] == []
    # LS1 landed: its group runs the scenario from its own `crowd` fixture.
    assert "pending" not in SUITES["groups"]["many-accounts"]
    assert SUITES["groups"]["many-accounts"]["runs"] == [
        {"run": "many-accounts.py --provider {provider}", "fixture": "crowd"}]
    # LS3 landed: its group runs the scenario on every provider.
    assert "pending" not in SUITES["groups"]["credential-loss"]
    assert SUITES["groups"]["credential-loss"]["runs"] == ["credential-loss.py --provider {provider}"]
    # LS2 landed: its group runs the scenario from its own fixture.
    assert "pending" not in SUITES["groups"]["limits"]
    assert SUITES["groups"]["limits"]["runs"] == [{"run": "limits.py --provider {provider}", "fixture": "near-quota"}]
    # LS5 landed: its group runs the scenario on every provider.
    assert "pending" not in SUITES["groups"]["provider-weather"]
    assert SUITES["groups"]["provider-weather"]["runs"] == ["provider-weather.py --provider {provider}"]
    # LS6 landed: its group runs the scenario on every provider.
    assert "pending" not in SUITES["groups"]["time-driven"]
    assert SUITES["groups"]["time-driven"]["runs"] == ["time-driven.py --provider {provider}"]


def test_a_provider_restricted_run_only_runs_on_its_provider(tmp_path):
    spec = ls.RunSpec.from_entry({"run": "ms-smoke.py", "providers": ["microsoft"]})
    camp = ls.Campaign(platform=FakePlatform(tmp_path), specs=[spec, ls.RunSpec.parse("config-smoke.py")],
                       parent_env={}, provider="both", fixture="empty", parallel=1, port_base=PORT_BASE,
                       keep=False, state="delete", leak_check=True, run_dir=tmp_path / "r",
                       results_path=tmp_path / "res.json", ready_timeout=1.0)
    got = [(j.spec.name, j.provider) for j in camp.jobs()]
    assert got == [("ms-smoke.py", p) for p in ls.PROVIDERS if p == "microsoft"] + \
        [("config-smoke.py", p) for p in ls.PROVIDERS]


def test_run_entries_refuse_unknown_keys():
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry({"run": "ms-smoke.py", "provider": ["microsoft"]})


def test_changed_since_is_the_branch_diff_plus_uncommitted_and_untracked():
    calls = []

    def git(args):
        calls.append(args)
        return {"merge-base": "b45e\n",
                "diff": "worker/src/a.ts\nbin/x-smoke.py\n",
                "ls-files": "bin/new-smoke.py\nworker/src/a.ts\n"}[args[0]]
    assert ls.changed_since("main", git) == ["worker/src/a.ts", "bin/x-smoke.py", "bin/new-smoke.py"]
    assert calls[0] == ["merge-base", "main", "HEAD"]
    # Against the working tree (no HEAD): uncommitted edits count; --no-renames lists a move's old path.
    assert calls[1] == ["diff", "--name-only", "--no-renames", "b45e"]
    assert calls[2] == ["ls-files", "--others", "--exclude-standard"]


def test_cli_suite_affected_needs_base_and_reads_the_diff(monkeypatch, capsys):
    seen = _spy_campaign(monkeypatch)
    assert ls.main(["--suite", "affected"]) == 2
    assert "--base" in capsys.readouterr().err
    assert ls.main(["--suite", "core", "--base", "HEAD^1"]) == 2, "--base is for --suite affected only"
    monkeypatch.setattr(ls, "changed_since", lambda base, git: ["worker/src/booking/x.ts"] if base == "abc" else [])
    assert ls.main(["--suite", "affected", "--base", "abc"]) == 0
    assert "booking-smoke.py" in [s.name for s in seen["specs"]]
    assert ("--provider", "{provider}", "--mode", "decline") in [s.args for s in seen["specs"]]


def test_cli_full_prints_what_it_does_not_run_yet(monkeypatch, capsys):
    seen = _spy_campaign(monkeypatch)
    assert ls.main(["--suite", "full", "--provider", "google"]) == 0
    err = capsys.readouterr().err
    assert "trial_posture" not in err and "trial-posture: not run yet" not in err, "card T12 built it"
    assert "poll: not run yet" not in err and "delegation: not run yet" not in err
    assert len(seen["specs"]) > len(ls.suite_specs("core")[0])


def test_cli_print_tier_reads_labels(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(ls, "Campaign", lambda **kw: pytest.fail("--print-tier never starts a campaign"))
    f = tmp_path / "changed.txt"
    f.write_text("worker/src/util/address.ts\n")
    assert ls.main(["--print-tier", str(f), "--labels-json", '["bug", "local-e2e:full"]']) == 0
    assert capsys.readouterr().out == "full\n"
    # GitHub's toJSON of no labels.
    assert ls.main(["--print-tier", str(f), "--labels-json", "[]"]) == 0
    assert capsys.readouterr().out == "core\n"
    assert ls.main(["--print-tier", str(f), "--labels-json", "{nope"]) == 2


def test_cli_affected_with_an_unknown_base_is_a_usage_error(monkeypatch, capsys):
    _spy_campaign(monkeypatch)

    def bad(self, args):
        raise ls.subprocess.CalledProcessError(128, ["git", *args], stderr="fatal: Not a valid object name nope")
    monkeypatch.setattr(ls.Platform, "git", bad)
    assert ls.main(["--suite", "affected", "--base", "nope"]) == 2
    assert "nope" in capsys.readouterr().err


# --- Q4 review fixes ----------------------------------------------------------


def test_landed_ladders_are_not_pending_and_run_their_landed_invocations():
    """T8 identity, T9 delegation and T10 meeting-find/engine landed: their
    groups run, with the invocations their cards made green (runbook)."""
    groups = SUITES["groups"]
    for name in ("identity", "delegation", "meeting-find", "engine"):
        assert "pending" not in groups[name], name
    assert groups["identity"]["runs"] == ["identity-smoke.py --provider {provider}"]
    assert groups["delegation"]["runs"] == ["delegation-smoke.py --provider {provider}"]
    assert groups["engine"]["runs"] == ["engine-smoke.py", "engine-smoke.py --phase fanout"]
    find = [ls.RunSpec.from_entry(e) for e in groups["meeting-find"]["runs"]]
    assert [(s.name, s.args, s.flags) for s in find] == [
        ("meeting-find-smoke.py", ("--provider", "{provider}"), ()),
        ("meeting-find-smoke.py", ("--provider", "{provider}", "--fanout"), (("MEETING_FIND_FANOUT", "true"),)),
    ]


@pytest.mark.parametrize("entry", [
    {"run": "ms-smoke.py", "providers": "microsoft"},          # a bare string, not a list
    {"run": "ms-smoke.py", "providers": ["microsoft", "yahoo"]},
    {"run": "ms-smoke.py", "providers": []},
    {"run": "ms-smoke.py", "providers": [1]},
    {"run": "x-smoke.py --fanout", "flags": {"lower": "true"}},
    {"run": "meeting-find-smoke.py", "flags": "MEETING_FIND_FANOUT=true"},
    {"run": "meeting-find-smoke.py", "flags": {"MEETING_FIND_FANOUT": True}},
])
def test_run_entries_validate_providers_and_flags(entry):
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry(entry)


def test_a_runs_flags_reach_its_own_stacks_only(tmp_path):
    plat = FakePlatform(tmp_path)
    specs = [ls.RunSpec.parse("config-smoke.py"),
             ls.RunSpec.from_entry({"run": "feed-smoke.py --x", "flags": {"MEETING_FIND_FANOUT": "true"}})]
    camp = ls.Campaign(platform=plat, specs=specs, parent_env={"PATH": "/usr/bin"}, provider="google",
                       fixture="empty", parallel=1, port_base=PORT_BASE, keep=False, state="delete",
                       leak_check=True, run_dir=tmp_path / "run", results_path=tmp_path / "res.json",
                       ready_timeout=5.0, flags={"A_B": "x"})
    assert camp.run() == 0
    cmds = [c for c, _ in plat.started]
    flags = [[c[i + 1] for i, a in enumerate(c) if a == "--flag"] for c in cmds]
    assert flags == [["A_B=x"], ["A_B=x", "MEETING_FIND_FANOUT=true"]]
    runs = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert [r["flags"] for r in runs] == [{"A_B": "x"}, {"A_B": "x", "MEETING_FIND_FANOUT": "true"}]


def test_full_extra_is_full_without_what_core_already_ran():
    """A Full PR runs core once (local-e2e, both providers); the Full legs run the rest."""
    full, notes = ls.suite_specs("full")
    extra, extra_notes = ls.suite_specs("full-extra")
    core = {ls._key(s) for s in ls.suite_specs("core")[0]}
    # By run key: a core harness under another profile (trial) is still extra.
    assert [ls._key(s) for s in extra] == [ls._key(s) for s in full if ls._key(s) not in core]
    assert extra and notes == extra_notes


def test_both_means_every_provider_this_tree_has():
    """The public tree has no Microsoft env block: `both` there is Google alone."""
    assert ls.providers_for("both") == list(ls.PROVIDERS)
    assert set(ls.PROVIDERS) <= set(ls.KNOWN_PROVIDERS)


# =============================================================================
# Expected partials: a suite entry may name the steps a provider skips by design
# =============================================================================

_DECLINE_PARTIAL = ("SETUP SKIP — TURNSTILE_SECRET swap (local target)\nA2 PASS — x\n"
                    "A3 SKIP — Exchange decline removes the attendee copy\n"
                    "A4 SKIP — Exchange decline removes the attendee copy\nno failures; 2 step(s) SKIPPED")
_DECLINE_ENTRY = {"run": "booking-smoke.py --provider {provider} --mode decline",
                  "expect_partial": {"google": ["A3", "A4"]}}


def _expect_campaign(tmp_path, plat, entry, **kw):
    opts = dict(provider="google", fixture="empty", parallel=1, port_base=PORT_BASE, keep=False,
                state="keep-on-failure", leak_check=True, run_dir=tmp_path / "run",
                results_path=tmp_path / "results.json", ready_timeout=5.0,
                prepare_clock=getattr(plat, "prepare_clock", lambda: None))
    opts.update(kw)
    return ls.Campaign(platform=plat, specs=[ls.RunSpec.from_entry(entry)], parent_env={"PATH": "/usr/bin"}, **opts)


def test_expect_partial_parses_per_provider_step_lists():
    spec = ls.RunSpec.from_entry({"run": "booking-smoke.py --mode decline",
                                  "expect_partial": {"microsoft": ["A4", "A3"]}})
    assert spec.expected_partial("microsoft") == ("A3", "A4")
    assert spec.expected_partial("google") is None
    assert ls.RunSpec.parse("booking-smoke.py").expected_partial("microsoft") is None


@pytest.mark.parametrize("bad", [
    {"nope": ["A3"]},                 # unknown provider
    {"microsoft": []},                # an empty set declares nothing
    {"microsoft": "A3"},              # not a list
    {"microsoft": ["A3", "A3"]},      # repeated
    {"microsoft": ["A3", 4]},         # not a step name
    ["A3"],                           # not a table
])
def test_expect_partial_refuses_a_malformed_declaration(bad):
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry({"run": "booking-smoke.py --mode decline", "expect_partial": bad})


def test_expect_partial_refuses_a_provider_the_run_never_runs_on():
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry({"run": "booking-smoke.py", "providers": ["google"],
                               "expect_partial": {"microsoft": ["A3"]}})


def test_two_entries_for_one_run_must_agree_on_its_expected_partial():
    a = ls.RunSpec.from_entry({"run": "booking-smoke.py --mode decline", "expect_partial": {"microsoft": ["A3"]}})
    b = ls.RunSpec.parse("booking-smoke.py --mode decline")
    assert ls._dedupe([a, a]) == [a]
    with pytest.raises(ValueError, match="expect_partial"):
        ls._dedupe([a, b])


@pytest.mark.parametrize("default_spelling", ["booking-smoke.py", "booking-smoke.py --mode base",
                                              "booking-smoke.py --mode=base"])
def test_a_harness_modes_keep_their_own_results_keys(tmp_path, default_spelling):
    """booking-smoke's base and decline runs are different checks: each keeps
    its own results.json key (the --mode value, the default's left off), the
    same one the smoke runner looks its live mode's twin up by."""
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, [default_spelling, "booking-smoke.py --mode decline"]).run() == 0
    keys = set(json.loads((tmp_path / "results.json").read_text())["results"])
    assert keys == {"booking-smoke.py|google", "booking-smoke.py|google|mode=decline"}
    reg = ls._registry()
    assert {reg.local_result_key(reg.HARNESSES["booking-smoke"], m) for m in ("base", "decline")} == keys


def test_the_declared_partial_counts_as_a_pass_and_says_so(tmp_path):
    plat = FakePlatform(tmp_path, harness_terminal=_DECLINE_PARTIAL)
    out = io.StringIO()
    assert _expect_campaign(tmp_path, plat, _DECLINE_ENTRY, out=out).run() == 0
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "pass" and run["expected_partial"] == ["A3", "A4"]
    assert run["skipped_steps"] == ["A3", "A4"]
    assert "partial (expected: A3,A4)" in out.getvalue()
    # results.json keeps the smoke runner's word for it: those steps never ran.
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert results["booking-smoke.py|google|mode=decline"]["status"] == "partial"


def test_another_skip_set_stays_a_failure(tmp_path):
    only_a3 = "A2 PASS — x\nA3 SKIP — y\nno failures; 1 step(s) SKIPPED"
    plat = FakePlatform(tmp_path, harness_terminal=only_a3)
    out = io.StringIO()
    assert _expect_campaign(tmp_path, plat, _DECLINE_ENTRY, out=out).run() == 1
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "partial" and run["skipped_steps"] == ["A3"]
    assert "skipped A3 (expected: A3,A4)" in out.getvalue()


def test_a_skip_count_that_disagrees_with_the_skip_lines_stays_a_failure(tmp_path):
    lying = _DECLINE_PARTIAL.replace("2 step(s)", "3 step(s)")
    plat = FakePlatform(tmp_path, harness_terminal=lying)
    assert _expect_campaign(tmp_path, plat, _DECLINE_ENTRY).run() == 1
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "partial"


def test_a_partial_on_an_undeclared_provider_stays_a_failure(tmp_path):
    plat = FakePlatform(tmp_path, harness_terminal=_DECLINE_PARTIAL)
    out = io.StringIO()
    entry = {**_DECLINE_ENTRY, "expect_partial": {"microsoft": ["A3", "A4"]}}
    assert _expect_campaign(tmp_path, plat, entry, out=out).run() == 1
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "partial"
    assert "skipped A3,A4 (none expected on google)" in out.getvalue()


def test_a_declared_partial_that_runs_fully_green_fails_as_stale(tmp_path):
    plat = FakePlatform(tmp_path, harness_terminal="A2 PASS — x\nA3 PASS — y\nA4 PASS — y\nALL PASS")
    assert _expect_campaign(tmp_path, plat, _DECLINE_ENTRY).run() == 1
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "fail" and "stale expect_partial" in run["error"]


def test_a_leak_still_outranks_an_expected_partial(tmp_path):
    fault = {"method": "GET", "host": "www.googleapis.com", "path": "/x", "status": 501, "unimplemented": {}, "error": None}
    plat = FakePlatform(tmp_path, harness_terminal=_DECLINE_PARTIAL, faults=[fault])
    assert _expect_campaign(tmp_path, plat, _DECLINE_ENTRY).run() == 1
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "leak"
    # results.json says what the run ended as, not what its skips were.
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert results["booking-smoke.py|google|mode=decline"]["status"] == "leak"


def test_an_expected_partial_interrupted_after_its_harness_records_interrupted(tmp_path, monkeypatch):
    """A cancel landing after the harness's verdict (here, in the after-run
    settle) leaves the run `interrupted`, in results.json too."""
    plat = FakePlatform(tmp_path, harness_terminal=_DECLINE_PARTIAL)
    real, calls = ls.Campaign._settle, []

    def settle(self, stack):
        calls.append(stack)
        if len(calls) == 2:
            raise KeyboardInterrupt
        return real(self, stack)
    monkeypatch.setattr(ls.Campaign, "_settle", settle)
    _expect_campaign(tmp_path, plat, _DECLINE_ENTRY).run()
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "interrupted" and run["expected_partial"] == ["A3", "A4"]
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert results["booking-smoke.py|google|mode=decline"]["status"] == "interrupted"


def test_booking_decline_expects_its_microsoft_partial_wherever_it_runs():
    """Exchange decline removes the attendee copy, so on Microsoft locally
    A3/A4 are a recorded SKIP by design (runbook §local "Turnstile"/booking)."""
    decline = [ls.RunSpec.from_entry(e) for g in SUITES["groups"].values() for e in g.get("runs", [])]
    decline += [ls.RunSpec.from_entry(e) for runs in SUITES["suites"].values() for e in runs]
    decline = [s for s in decline if s.name == "booking-smoke.py" and "decline" in s.args]
    assert decline
    for s in decline:
        assert s.expected_partial("microsoft") == ("A3", "A4")
        assert s.expected_partial("google") is None
    full, _ = ls.suite_specs("full", suites=SUITES)
    assert [s.expected_partial("microsoft") for s in full if s.name == "booking-smoke.py" and "decline" in s.args] \
        == [("A3", "A4")]


def test_no_local_suite_runs_the_owned_meetings_level():
    """regression-smoke's owned-meetings level can never run locally (its
    fixture event has no attendee, so nothing is an owned movable meeting; a
    known SKIP since T2): no suite runs it, and live runs keep it."""
    entries = [e for g in SUITES["groups"].values() for e in g.get("runs", [])]
    entries += [e for runs in SUITES["suites"].values() for e in runs]
    specs = [ls.RunSpec.from_entry(e) for e in entries]
    assert not [s for s in specs if s.name == "regression-smoke.py" and "owned-meetings" in s.args]
    full, _ = ls.suite_specs("full", suites=SUITES)
    assert not [s for s in full if "owned-meetings" in s.args]


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))


# =============================================================================
# Card T12: profiles (--profile), the trial fixture's invited cast, and the
# token-source clients harness change 13 signs in with
# =============================================================================


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_cast_env_names_the_token_source_clients_for_every_provider(provider):
    """Harness change 13: where the raw-token route is off, _smoke_lib takes
    provider tokens from the fake, through the cast's own direct clients
    (worker/local/cast.json `direct_client`), never the worker's."""
    env = ls.cast_env(provider, ls.Cast.load())
    assert env["SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID"] == CAST["google"]["direct_client"]["id"]
    assert env["SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID"] == CAST["microsoft"]["direct_client"]["id"]
    assert env["SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI"] == CAST["microsoft"]["direct_client"]["redirect_uri"]


def test_the_default_profile_is_the_provider_env_blocks():
    assert ls.PROFILES[0] == "default"
    for p in ls.PROVIDERS:
        assert ls.profile_env_block("default", p) == ls.ENV_BLOCKS[p]
    assert ls.profile_members("default", ls.Cast.load()) is None
    with pytest.raises(ValueError, match="profile"):
        ls.profile_env_block("nope", "google")




def test_a_suite_run_names_its_profile_and_an_unknown_one_is_refused():
    assert ls.RunSpec.parse("config-smoke.py").profile == "default"
    with pytest.raises(ValueError, match="profile"):
        ls.RunSpec.from_entry({"run": "config-smoke.py", "profile": "nope"})
    assert set(ls.PROFILES) <= set(ls.KNOWN_PROFILES)


def test_results_json_records_a_suite_runs_own_fixture_not_the_campaigns(tmp_path):
    """Card LS1: results.json's `fixture` is the one the run started from. A
    run naming its own (many-accounts.py's `crowd`) is recorded under that
    name, not the campaign's --fixture; any other run keeps the campaign's."""
    plat = FakePlatform(tmp_path)
    specs = [ls.RunSpec.parse("config-smoke.py"),
             ls.RunSpec.from_entry({"run": "feed-smoke.py", "fixture": "baseline"})]
    camp = ls.Campaign(platform=plat, specs=specs, parent_env={"PATH": "/usr/bin"}, provider="both",
                       fixture="empty", parallel=1, port_base=PORT_BASE, keep=False, state="delete",
                       leak_check=True, run_dir=tmp_path / "run", results_path=tmp_path / "results.json",
                       ready_timeout=5.0, prepare_clock=lambda: None)
    assert camp.run() == 0
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    for p in ls.PROVIDERS:
        assert results[f"feed-smoke.py|{p}"]["fixture"] == "baseline"
        assert results[f"config-smoke.py|{p}"]["fixture"] == "empty"


def test_a_suite_run_whose_profile_this_tree_lacks_is_noted_not_run(monkeypatch):
    """The public tree has no [env.trial] (stripped), so its trial-profile runs
    are left out with a note, as a provider the tree has no stack for is."""
    monkeypatch.setattr(ls, "PROFILES", ("default",))
    suites = {"suites": {"core": []}, "groups": {"g": {"runs": [
        "config-smoke.py", {"run": "no-such-scenario.py", "profile": "trial"}]}}}
    specs, notes = ls.suite_specs("full", suites=suites)
    assert [s.name for s in specs] == ["config-smoke.py"]
    assert any("no-such-scenario.py" in n and "trial" in n for n in notes), notes


def test_a_default_campaign_keeps_its_results_keys_and_starts_no_members(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"]).run() == 0
    assert not any(a.startswith("MEMBERSHIP_ALLOWLIST=") for a in plat.started[0][0])
    results = json.loads((tmp_path / "results.json").read_text())["results"]
    assert set(results) == {"config-smoke.py|google"}
    assert json.loads((tmp_path / "run" / "summary.json").read_text())["profile"] == "default"


# --- The env-block rule: profile and fixture (T12 on N1) --------------------

def _fixture_dir(tmp_path, **fixtures):
    d = tmp_path / "fixtures"
    d.mkdir(exist_ok=True)
    (d / "empty.toml").write_text((ls.BIN / "fixtures" / "local" / "empty.toml").read_text())
    for name, body in fixtures.items():
        (d / f"{name}.toml").write_text(body)
    return d


def test_a_default_run_takes_the_fixtures_env_block(tmp_path, monkeypatch):
    """One rule picks the env block: a non-default profile's block, else the
    fixture's (its `profile`, else the provider's)."""
    monkeypatch.setattr(ls, "FIXTURES_DIR", _fixture_dir(
        tmp_path, other='description = "x"\nprovider = "any"\nprofile = "custom"\n[cast]\nmint = "run"\n'))
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], fixture="other").run() == 0
    cmd = plat.started[0][0]
    assert cmd[cmd.index("--env") + 1] == "custom"




# ======================================================================


# =============================================================================
# Card Q3: --quirk, --quirk-profile and --mutate (the (quirk, harness, step) table)
# =============================================================================


def test_parse_quirk_takes_a_name_or_a_json_activation():
    assert ls.parse_quirk("webhook_drop") == {"name": "webhook_drop"}
    act = ls.parse_quirk('{"name": "throttle", "params": {"status": 429}, "scope": {"callers": ["app"]}, "times": 2}')
    assert act == {"name": "throttle", "params": {"status": 429}, "scope": {"callers": ["app"]}, "times": 2}
    for bad in ("", "Webhook-Drop", "webhook drop", "[1]", '{"params": {}}', '{"name": "x", "colour": 1}',
                '{"name": "x", "times": 0}', '{"name": "x", "scope": []}', "{not json"):
        with pytest.raises(ValueError):
            ls.parse_quirk(bad)


def test_a_run_with_no_quirk_and_the_default_quirk_profile_is_quirk_free():
    assert ls.quirk_body(None, ()) is None
    assert ls.quirk_body("default", ()) is None
    assert ls.quirk_body("realistic", ()) == {"profile": "realistic", "quirks": []}
    assert ls.quirk_body(None, ({"name": "webhook_drop"},)) == {"quirks": [{"name": "webhook_drop"}]}
    with pytest.raises(ValueError):
        ls.quirk_body("Hostile!", ())


def test_a_default_run_never_touches_the_fake_s_quirks(tmp_path):
    """L9: the default profile is well-behaved and instant. No PUT, no read."""
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], provider="both", fixture="baseline").run() == 0
    assert plat.quirk_puts == [] and "get_quirks" not in plat.order
    runs = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert all(r["quirks"] is None for r in runs)


def test_no_suite_turns_a_quirk_on(tmp_path):
    """Core and Full (and full-extra) are quirk-free; the mutation table is
    its own invocation (--mutate), never a suite's run."""
    for name in ("core", "full", "full-extra"):
        specs, _ = ls.suite_specs(name)
        assert specs and all(s.quirks == () and s.quirk_profile is None for s in specs), name
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry({"run": "config-smoke.py", "quirks": [{"name": "webhook_drop"}]})
    with pytest.raises(ValueError):
        ls.RunSpec.from_entry({"run": "config-smoke.py", "quirk_profile": "hostile"})
    plat = FakePlatform(tmp_path)
    specs, _ = ls.suite_specs("core")
    ls.Campaign(platform=plat, specs=specs[:2], parent_env={"PATH": "/usr/bin"}, provider="google",
                run_dir=tmp_path / "run", results_path=tmp_path / "r.json", ready_timeout=5.0,
                port_base=PORT_BASE, prepare_clock=lambda: None).run()
    assert plat.quirk_puts == []


def test_a_quirk_goes_on_just_before_the_harness_and_off_just_after(tmp_path):
    """Fixture build, mints and the before read run on a well-behaved fake (a
    snapshot never holds a quirk's effects); the quirk is cleared before the
    after read, so the cleanup diff reads the stack, not the quirk."""
    plat = FakePlatform(tmp_path, quirk_fired=3)
    camp = _campaign(tmp_path, plat, ["config-smoke.py"], fixture="baseline",
                     quirks=({"name": "webhook_drop", "times": 1},))
    assert camp.run() == 0
    assert plat.order == ["read_d1", "read_fake", "put_quirks", "harness", "get_quirks", "clear_quirks",
                          "read_d1", "read_fake"]
    (url, body), (_, cleared) = plat.quirk_puts
    assert url == f"http://127.0.0.1:{PORT_BASE + 1}/__fake/quirks"
    assert body == {"quirks": [{"name": "webhook_drop", "times": 1}]} and cleared == {}
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["quirks"]["config"] == body
    assert [(q["name"], q["fired"]) for q in run["quirks"]["active"]] == [("webhook_drop", 3)]


def test_a_quirk_profile_is_put_with_the_explicit_quirks_on_top(tmp_path):
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], quirk_profile="realistic",
                     quirks=({"name": "sync_token_gone"},), leak_check=False).run() == 0
    assert plat.quirk_puts[0][1] == {"profile": "realistic", "quirks": [{"name": "sync_token_gone"}]}
    assert plat.order == ["put_quirks", "harness", "get_quirks", "clear_quirks"]


def test_a_quirk_the_fake_refuses_is_an_infrastructure_error_and_no_harness_runs(tmp_path):
    plat = FakePlatform(tmp_path, quirk_status=400)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], quirks=({"name": "nope"},)).run() == 3
    assert _harness_runs(plat) == []
    run, = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert run["status"] == "error" and 'unknown quirk "nope"' in run["error"]


def test_a_quirked_run_is_never_recorded_as_the_harness_s_local_twin(tmp_path):
    """The runner's local-first lookup reads `<harness>|<provider>`: a run
    under a quirk proves something else, so it is keyed apart."""
    plat = FakePlatform(tmp_path)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], quirks=({"name": "webhook_drop"},)).run() == 0
    assert _campaign(tmp_path, plat, ["config-smoke.py"], quirk_profile="hostile", run_dir=tmp_path / "r2").run() == 0
    keys = set(json.loads((tmp_path / "results.json").read_text())["results"])
    assert "config-smoke.py|google" not in keys
    assert {"config-smoke.py|google|quirks=webhook_drop", "config-smoke.py|google|quirks=hostile"} <= keys


def test_cli_quirk_flags_and_the_profile_naming_clash(tmp_path, capsys, monkeypatch):
    seen = {}

    class Stop(Exception):
        pass

    def fake_campaign(**kw):
        seen.update(kw)
        raise Stop
    monkeypatch.setattr(ls, "Campaign", fake_campaign)
    with pytest.raises(Stop):
        ls.main(["--quirk", "webhook_drop", "--quirk", '{"name": "throttle", "times": 2}',
                 "--quirk-profile", "realistic", "config-smoke.py"])
    assert seen["quirks"] == ({"name": "webhook_drop"}, {"name": "throttle", "times": 2})
    assert seen["quirk_profile"] == "realistic" and seen["profile"] == "default"
    # --profile is the worker posture (T12), never a quirk profile: say so.
    with pytest.raises(SystemExit):
        ls.main(["--profile", "realistic", "config-smoke.py"])
    assert "--quirk-profile" in capsys.readouterr().err
    assert ls.main(["--quirk", "Bad Name", "config-smoke.py"]) == 2


# --- the mutation table -------------------------------------------------------


def test_the_mutation_table_loads_and_every_row_is_well_formed():
    rows = ls.load_mutations()
    assert rows
    ids = [r.id for r in rows]
    assert len(ids) == len(set(ids))
    keys = [(ls._key(r.spec), r.spec.providers) for r in rows]
    assert len(keys) == len(set(keys)), "two rows run the same thing: make it one row"
    for r in rows:
        assert r.expect in ("fail", "pass"), r.id
        assert r.spec.quirks or r.spec.quirk_profile, r.id
        assert r.step, r.id
        assert r.why, r.id
        ls.harness_path(r.spec.name)
        assert ls.registry_name(r.spec.name) in ls._registry().HARNESSES, r.id


def test_the_mutation_table_proves_detection_on_every_provider():
    rows = ls.load_mutations()
    for prov in ls.PROVIDERS:
        mine = [r for r in rows if not r.spec.providers or prov in r.spec.providers]
        assert any(r.expect == "fail" and not r.gap for r in mine), prov
        assert any(r.expect == "pass" for r in mine), prov
    # The runbook's own example: with webhook_drop on, multiuser M6 notices.
    drop = [r for r in rows if r.spec.name == "multiuser-smoke.py" and r.step == "M6"
            and any(json.loads(q)["name"] == "webhook_drop" for q in r.spec.quirks)]
    assert drop and not drop[0].spec.providers and drop[0].expect == "fail"


def test_an_unverified_entra_email_must_not_bind_b_s_mailbox():
    """The cast's Microsoft B signs in as a UPN apart from its mailbox
    (M.UPN), so with the Entra email claim unattested (no xms_edov) the
    worker takes the UPN: B's re-sign-in at identity-smoke I6 mints as
    mb.upn@, and mu-smoke-login refuses it against the --login-hint (the
    mailbox), so I6 goes red (the anchor tid:oid is still B's). A worker
    that trusted the claim (nOAuth) would mint as the mailbox and pass. The
    UPN fallback itself is pinned by microsoft-identity-provider.test.ts."""
    cast = ls.Cast.load().of("microsoft")
    assert cast["b_upn"] != cast["b"]
    rows = [r for r in ls.load_mutations() if r.id == "unverified-email-identity"]
    assert len(rows) == 1
    r = rows[0]
    assert list(r.spec.providers) == ["microsoft"]
    assert (r.step, r.expect, r.gap) == ("I6", "fail", "")
    assert [json.loads(q)["name"] for q in r.spec.quirks] == ["unverified_email_claim"]


def test_no_mutation_row_throttles_the_harness_s_own_calls():
    """An unscoped throttle (or the hostile profile, whose throttles are
    unscoped) also hits the harness's setup reads, so it crashes before the
    step under test: such a row passes by coincidence. Throttles target the
    worker (callers ["app"])."""
    for r in ls.load_mutations():
        assert r.spec.quirk_profile != "hostile", r.id
        for q in map(json.loads, r.spec.quirks):
            if q["name"] == "throttle":
                assert q.get("scope", {}).get("callers") == ["app"], r.id


def test_load_mutations_refuses_a_bad_row():
    def table(**row):
        base = {"id": "x", "run": "multiuser-smoke.py --levels 6", "quirks": [{"name": "webhook_drop"}],
                "step": "M6", "expect": "fail", "why": "w"}
        base.update(row)
        return {"mutate": [{k: v for k, v in base.items() if v is not None}]}
    assert len(ls.load_mutations(table())) == 1
    for bad in (dict(expect="maybe"), dict(step=None), dict(quirks=None), dict(why=None), dict(id="Bad id"),
                dict(quirks=[{"name": "Bad"}]), dict(run="nope-smoke.py"), dict(profile="trial"),
                dict(colour="red"), dict(quirk_profile="realistic", quirks=None, expect="sometimes")):
        with pytest.raises(ValueError):
            ls.load_mutations(table(**bad))
    assert ls.load_mutations(table(quirks=None, quirk_profile="realistic", expect="pass"))[0].spec.quirk_profile == "realistic"
    with pytest.raises(ValueError, match="twice"):
        ls.load_mutations({"mutate": table()["mutate"] * 2})


def test_selecting_mutation_rows_by_id_or_quirk_name():
    t = {"mutate": [
        {"id": "a", "run": "multiuser-smoke.py --levels 6", "quirks": [{"name": "webhook_drop"}], "step": "M6",
         "expect": "fail", "why": "w"},
        {"id": "b", "run": "regression-smoke.py --webhook-check", "quirks": [{"name": "webhook_duplicate"}],
         "step": "webhook-check", "expect": "pass", "why": "w"},
    ]}
    assert [r.id for r in ls.load_mutations(t, select="*")] == ["a", "b"]
    assert [r.id for r in ls.load_mutations(t, select="b")] == ["b"]
    assert [r.id for r in ls.load_mutations(t, select="webhook_drop")] == ["a"]
    with pytest.raises(ValueError, match="no mutation row"):
        ls.load_mutations(t, select="nothing_like_it")


def _row(expect="fail", step="M6", gap="", run="multiuser-smoke.py --levels 6"):
    return ls.load_mutations({"mutate": [{
        "id": "r", "run": run, "quirks": [{"name": "webhook_drop"}], "step": step, "expect": expect,
        "why": "w", **({"gap": gap} if gap else {})}]})[0]


_M6_FAIL = "  M1: PASS  (0.1s)  \n  M6: FAIL  (120.0s)  B's calendar push did not replan B\nTOTAL 1/2\n"
_M6_PASS = "  M1: PASS  (0.1s)  \n  M6: PASS  (3.0s)  \nTOTAL 2/2\n"
_FIRED = {"active": [{"name": "webhook_drop", "fired": 2}]}


@pytest.mark.parametrize("expect, status, log, fired, verdict", [
    ("fail", "fail", _M6_FAIL, 2, "ok"),
    ("fail", "pass", _M6_PASS, 2, "undetected"),
    ("fail", "fail", "  M1: FAIL  (0.1s)  boom\nTOTAL 0/1\n", 2, "wrong_step"),
    ("fail", "fail", _M6_FAIL, 0, "not_fired"),
    ("fail", "leak", _M6_PASS, 2, "undetected"),
    ("pass", "pass", _M6_PASS, 2, "ok"),
    ("pass", "fail", _M6_FAIL, 2, "not_tolerated"),
    ("pass", "leak", _M6_PASS, 2, "not_tolerated"),
    ("pass", "pass", _M6_PASS, 0, "not_fired"),
    ("pass", "error", "", 2, "error"),
])
def test_mutation_verdicts(expect, status, log, fired, verdict):
    result = {"status": status, "quirks": {"active": [{"name": "webhook_drop", "fired": fired}]}}
    v = ls.mutation_verdict(_row(expect), result, log)
    assert v["verdict"] == verdict, v
    assert v["detail"]


def test_a_gap_row_is_reported_not_failed_until_the_gap_closes():
    gap = _row(gap="the worker ignores it (worker bug, not fixed in v1)")
    v = ls.mutation_verdict(gap, {"status": "pass", "quirks": _FIRED}, _M6_PASS)
    assert v["verdict"] == "gap" and "worker bug" in v["detail"]
    v = ls.mutation_verdict(gap, {"status": "fail", "quirks": _FIRED}, _M6_FAIL)
    assert v["verdict"] == "gap_closed"
    assert ls.MUTATION_OK == {"ok", "gap"}


def test_mutation_step_reads_a_check_mode_s_own_grammar():
    row = _row(step="webhook-check", run="regression-smoke.py --provider google --webhook-check")
    log = ("Traceback (most recent call last):\n  File \"x\", line 1\n"
           "AssertionError: webhook-check FAILED: no replanned plan within 120s\n")
    assert ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, log)["verdict"] == "ok"
    row = _row(step="webhook-check", run="regression-smoke.py --provider google --webhook-check", expect="pass")
    log = "webhook-check OK: replanned\nwebhook-check model OK: fine\n"
    assert ls.mutation_verdict(row, {"status": "pass", "quirks": _FIRED}, log)["verdict"] == "ok"


@pytest.mark.parametrize("log", [
    "AssertionError: no replan\n",                       # names no step
    "",                                                  # no output at all
    "httpx.HTTPStatusError: Client error '429 Too Many Requests' for url 'http://x/events'\n",  # setup crash
    "AssertionError: B6: claim slot: 502\nAssertionError: B5: invalid body\n",              # the LAST names B5
])
def test_a_crash_with_no_step_line_is_the_row_s_step_only_when_its_exception_names_it(log):
    """No step line for the row: the run counts only when the last exception
    line names the step (`webhook-check FAILED:`, `B6: claim slot`); a crash
    in the harness's own setup is a wrong step, never detection."""
    row = _row(step="B6", run="booking-smoke.py --provider google")
    v = ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, log)
    assert v["verdict"] == "wrong_step", v


def test_a_crash_naming_the_step_is_detection():
    row = _row(step="B6", run="booking-smoke.py --provider google")
    log = "Traceback ...\n    assert r.status_code == 201\nAssertionError: B6: claim slot: 502 '{}'\n"
    assert ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, log)["verdict"] == "ok"
    # B6 must be a whole label, not part of B60.
    log = "AssertionError: B60: something else\n"
    assert ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, log)["verdict"] == "wrong_step"


def test_a_tolerance_gap_counts_only_when_the_named_step_failed():
    """A gap row (expect pass) whose harness died before its step proves
    nothing about the gap: wrong_step, not gap."""
    row = _row(expect="pass", step="L1", run="regression-smoke.py --provider google --levels 1",
               gap="the worker doesn't retry a 429")
    l1_fail = "\u2502 L1    \u2502 FAIL   \u2502 -    \u2502 - \u2502 - \u2502 0.0 \u2502 L1: got 500 \u2502\nTOTAL 0/1  wall=0.0s  skipped=0\n"
    assert ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, l1_fail)["verdict"] == "gap"
    setup = "httpx.HTTPStatusError: Client error '429 Too Many Requests' for url 'http://x'\n"
    assert ls.mutation_verdict(row, {"status": "fail", "quirks": _FIRED}, setup)["verdict"] == "wrong_step"


def test_the_quirk_is_cleared_even_when_reading_it_back_fails(tmp_path):
    """A --keep stack is never left running with a quirk on."""
    plat = FakePlatform(tmp_path, quirk_get_status=500)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], keep=True, leak_check=False,
                     quirks=({"name": "webhook_drop"},)).run() == 3
    assert [b for _, b in plat.quirk_puts] == [{"quirks": [{"name": "webhook_drop"}]}, {}]


def test_the_quirk_is_cleared_even_when_the_harness_run_raises(tmp_path):
    plat = FakePlatform(tmp_path, harness_raises=True)
    assert _campaign(tmp_path, plat, ["config-smoke.py"], keep=True, leak_check=False,
                     quirks=({"name": "webhook_drop"},)).run() == 3
    assert [b for _, b in plat.quirk_puts] == [{"quirks": [{"name": "webhook_drop"}]}, {}]


def test_mutation_rows_on_one_harness_and_quirk_name_never_share_a_results_key(tmp_path):
    rows = ls.load_mutations({"mutate": [
        {"id": "every", "run": "multiuser-smoke.py --levels 6", "quirks": [{"name": "throttle"}], "step": "M6",
         "expect": "fail", "why": "w"},
        {"id": "once", "run": "multiuser-smoke.py --levels 6", "quirks": [{"name": "throttle", "times": 1}],
         "step": "M6", "expect": "fail", "why": "w"},
    ]})
    plat = FakePlatform(tmp_path, harness_rc=1, harness_terminal=_M6_FAIL)
    assert _campaign(tmp_path, plat, [], mutations=rows).run() == 0
    keys = set(json.loads((tmp_path / "results.json").read_text())["results"])
    assert keys == {"multiuser-smoke.py|google|mutate=every", "multiuser-smoke.py|google|mutate=once"}


def test_a_mutate_campaign_passes_when_the_named_step_goes_red(tmp_path):
    rows = [_row()]
    plat = FakePlatform(tmp_path, harness_rc=1, harness_terminal=_M6_FAIL)
    camp = _campaign(tmp_path, plat, [], mutations=rows, provider="both")
    assert camp.run() == 0
    summary = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert [r["mutation"]["verdict"] for r in summary["runs"]] == ["ok"] * len(ls.PROVIDERS)
    assert summary["mutate"] == {"rows": len(ls.PROVIDERS), "ok": len(ls.PROVIDERS), "gap": 0, "failed": 0}
    assert all(b == {"quirks": [{"name": "webhook_drop"}]} for _, b in plat.quirk_puts[::2])


def test_a_mutate_campaign_fails_when_the_harness_does_not_notice(tmp_path):
    plat = FakePlatform(tmp_path, harness_rc=0, harness_terminal=_M6_PASS)
    out = io.StringIO()
    camp = _campaign(tmp_path, plat, [], mutations=[_row()], out=out)
    assert camp.run() == 1
    assert "undetected" in out.getvalue()


def test_a_mutate_row_restricted_to_a_provider_runs_only_there(tmp_path):
    row = ls.load_mutations({"mutate": [{
        "id": "ms-only", "run": "multiuser-smoke.py --levels 6", "quirks": [{"name": "webhook_drop"}],
        "step": "M6", "expect": "fail", "why": "w", "providers": ["google"]}]})[0]
    plat = FakePlatform(tmp_path, harness_rc=1, harness_terminal=_M6_FAIL)
    assert _campaign(tmp_path, plat, [], mutations=[row], provider="both").run() == 0
    runs = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    assert [r["provider"] for r in runs] == ["google"]


def test_cli_mutate_is_exclusive_with_runs_suites_and_quirks(capsys):
    assert ls.main(["--mutate", "config-smoke.py"]) == 2
    assert ls.main(["--mutate", "--suite", "core"]) == 2
    assert ls.main(["--mutate", "--quirk", "webhook_drop"]) == 2
    assert ls.main(["--mutate", "--quirk-profile", "hostile"]) == 2
    assert ls.main(["--mutate=no_such_row_or_quirk"]) == 2
    err = capsys.readouterr().err
    assert "--mutate" in err and "no mutation row" in err


def test_cli_mutate_builds_a_campaign_over_the_table(monkeypatch):
    seen = {}

    class Stop(Exception):
        pass

    def fake_campaign(**kw):
        seen.update(kw)
        raise Stop
    monkeypatch.setattr(ls, "Campaign", fake_campaign)
    with pytest.raises(Stop):
        ls.main(["--mutate", "--provider", "both", "--parallel", "4"])
    rows = ls.load_mutations()
    assert seen["mutations"] == rows and seen["specs"] == []
    assert seen.get("quirks", ()) == () and seen.get("quirk_profile") is None


# --- A suite run's own fixture (card LS2: limits.py starts from near-quota) ---

def test_a_suite_run_names_its_own_fixture_and_takes_it_not_the_campaigns(tmp_path):
    """`{run, fixture}`: that run starts from its own fixture (resolved per
    provider), whatever the campaign's --fixture; every other run keeps the
    campaign's."""
    plat = FakePlatform(tmp_path)
    specs = [ls.RunSpec.parse("config-smoke.py"),
             ls.RunSpec.from_entry({"run": "timezone-smoke.py", "fixture": "empty"})]
    assert specs[1].fixture == "empty" and specs[0].fixture is None
    c = ls.Campaign(platform=plat, specs=specs, parent_env={"PATH": "/usr/bin"}, provider="both",
                    fixture="baseline", parallel=1, port_base=PORT_BASE, keep=False, state="delete",
                    leak_check=True, run_dir=tmp_path / "run", results_path=tmp_path / "results.json",
                    ready_timeout=5.0, prepare_clock=lambda: None)
    assert c.run() == 0
    runs = json.loads((tmp_path / "run" / "summary.json").read_text())["runs"]
    got = {(r["harness"].split()[0], r["provider"]): r["fixture"] for r in runs}
    for p in ls.PROVIDERS:
        assert got[("config-smoke.py", p)] == ls.resolve_fixture("baseline", p).name
        assert got[("timezone-smoke.py", p)] == "empty"


def test_a_suite_runs_fixture_must_exist_and_excludes_a_profile():
    with pytest.raises(ValueError, match="fixture"):
        ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "nope"})
    with pytest.raises(ValueError, match="profile or a fixture"):
        ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "empty", "profile": ls.KNOWN_PROFILES[-1]})


def test_suite_entries_differing_only_in_fixture_are_two_runs():
    specs = [ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "empty"}),
             ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "baseline"}),
             ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "empty"})]
    assert [s.fixture for s in ls._dedupe(specs)] == ["empty", "baseline"]


def test_a_mutation_row_may_name_its_fixture():
    row = ls.load_mutations({"mutate": [{
        "id": "r", "run": "limits.py --provider {provider}", "fixture": "near-quota",
        "quirks": [{"name": "webhook_drop"}], "step": "QUOTAS", "expect": "fail", "why": "w"}]})[0]
    assert row.spec.fixture == "near-quota"


def test_a_suite_run_s_own_fixture_still_obeys_the_profile_rule(tmp_path, monkeypatch):
    """A run's fixture is checked like the campaign's (run_env_block): one that
    names another profile's env block is refused up front."""
    monkeypatch.setattr(ls, "FIXTURES_DIR", _fixture_dir(
        tmp_path, owned='description = "x"\nprovider = "any"\nprofile = "custom"\n[cast]\nmint = "run"\n'))
    monkeypatch.setitem(ls._PROFILE_BLOCKS, "custom", "custom")
    spec = ls.RunSpec.from_entry({"run": "config-smoke.py", "fixture": "owned"})
    with pytest.raises(ValueError, match="--profile custom"):
        ls.Campaign(platform=FakePlatform(tmp_path), specs=[spec], parent_env={"PATH": "/usr/bin"},
                    provider="google", fixture="empty", parallel=1, port_base=PORT_BASE, keep=False,
                    state="delete", leak_check=True, run_dir=tmp_path / "run",
                    results_path=tmp_path / "results.json", ready_timeout=5.0, prepare_clock=lambda: None)
