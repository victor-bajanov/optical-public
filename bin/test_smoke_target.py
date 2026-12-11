# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""H1 (local e2e smoke, internal design notes): the
harness `Target` seam in bin/_smoke_lib.py.

A third target, `local`, runs the unchanged harnesses against the real worker
under workerd on loopback with every provider replaced by one fake. It is
selected ONLY by an explicit SMOKE_TARGET=local (set by bin/local-smoke.py,
never inferred). Under it:

- assert_dev_url accepts a loopback SCHEDULER_URL and refuses anything else;
  without it, loopback is refused exactly as before.
- assert_dev_db accepts only the LOCAL_DB_ID sentinel; a smoke env or the
  prod D1 id is a startup refusal, and so is any SMOKE_WRANGLER_ENV (INF-02
  extended: a stale shell can't send local SQL to a deployed D1).
- DevD1 builds `wrangler d1 execute DB --local --persist-to <state> --env
  <block>`: never `--remote`, whatever env name a caller passes.
- Provider base URLs (Google Calendar, Gmail, Graph, Google token) move onto
  the fake's loopback origin as `<origin>/<upstream host><path>`. Without a
  loopback origin a local run refuses to start rather than call Google.

The deployed smoke targets keep today's exact commands and URLs (pinned below),
and the local-only variables are ignored there, so a stray one can't point a
live run at a fake.

The private D1 command copies in bin/regression-smoke.py and
bin/optical-admin.py are gone; both build through the shared builder
(bin/_d1_cmd.py, stdlib-only so the operator CLI needn't import the smoke
lib).

Run: uv run bin/test_smoke_target.py
"""
from __future__ import annotations

import ast
import importlib.util
import itertools
import pathlib
import re
import sys

import httpx
import pytest

BIN = pathlib.Path(__file__).parent
REPO = BIN.parent

_LOCAL_VARS = (
    "SMOKE_TARGET", "SMOKE_WRANGLER_ENV", "SMOKE_LOCAL_STATE",
    "SMOKE_LOCAL_UPSTREAM", "SMOKE_LOCAL_WRANGLER_ENV",
)
_FAKE = "http://127.0.0.1:8788"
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
    """_smoke_lib imported now, under whatever env the test has set (its
    provider bases are fixed at import, as every harness imports it once)."""
    return _load(f"smoke_target_test_lib_{next(_counter)}", "_smoke_lib.py")


@pytest.fixture
def local(monkeypatch, state):
    """SMOKE_TARGET=local with a valid stack, and a lib imported under it."""
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", _FAKE)
    return _fresh_lib()


lib = _fresh_lib()

_LIVE_BASES = {
    "calendar": "https://www.googleapis.com/calendar/v3",
    "gmail": "https://gmail.googleapis.com/gmail/v1/users/me",
    "graph": "https://graph.microsoft.com/v1.0",
    "google_token": "https://oauth2.googleapis.com/token",
}


def _bases(mod) -> dict[str, str]:
    assert mod.GraphCalendarClient.BASE == mod.GRAPH_BASE
    assert mod.GraphMailClient.BASE == mod.GRAPH_BASE
    return {
        "calendar": mod.CalendarClient.BASE,
        "gmail": mod.GmailClient.BASE,
        "graph": mod.GRAPH_BASE,
        "google_token": mod.DirectGoogleCalendarClient.TOKEN_URL,
    }


# =============================================================================
# dev / ms: today's behaviour, byte for byte
# =============================================================================

def test_live_provider_bases_are_todays_literals():
    assert _bases(lib) == _LIVE_BASES
    assert lib.DirectGoogleCalendarClient.BASE == _LIVE_BASES["calendar"]


@pytest.mark.parametrize("target", ["", "dev"])
def test_live_bases_ignore_stray_local_variables(monkeypatch, state, target):
    # A leftover local variable in a live shell must not point a live run at
    # the fake: only SMOKE_TARGET=local honours them.
    monkeypatch.setenv("SMOKE_TARGET", target)
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", _FAKE)
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))
    assert _bases(_fresh_lib()) == _LIVE_BASES


def test_live_provider_url_is_identity():
    assert lib.provider_url("https://openidconnect.googleapis.com/v1/userinfo") == \
        "https://openidconnect.googleapis.com/v1/userinfo"


def test_live_devd1_commands_are_byte_identical_for_every_smoke_env(monkeypatch, state):
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(state))  # ignored on a live target
    for env in sorted(lib.SMOKE_WRANGLER_ENVS):
        assert lib.DevD1(repo_root=REPO, env_name=env)._cmd("SELECT 1") == [
            "npx", "wrangler", "d1", "execute", "DB",
            "--remote", "--env", env, "--json", "--command", "SELECT 1",
        ]


def test_live_d1_for_db_id_is_unchanged():
    for db_id, env in lib._WRANGLER_ENV_BY_DB_ID.items():
        d1 = lib.d1_for_db_id(db_id, REPO)
        assert d1.env_name == env
        assert "--remote" in d1._cmd("SELECT 1") and "--local" not in d1._cmd("SELECT 1")


def test_live_target_is_the_wrangler_env():
    for db_id, env in lib._WRANGLER_ENV_BY_DB_ID.items():
        t = lib.resolve_target(db_id)
        assert (t.name, t.is_local) == (env, False)
        assert t.d1_cmd("SELECT 1") == lib.DevD1(repo_root=REPO, env_name=env)._cmd("SELECT 1")


def test_live_guards_unchanged_and_still_refuse_loopback():
    lib.assert_dev_url(f"https://{lib._DEV_HOST}")
    lib.assert_dev_url("https://weekly-scheduling-assistant-dev.acct.workers.dev")
    for db_id in lib.SMOKE_DB_IDS:
        lib.assert_dev_db(db_id)
    for url in ("http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"):
        with pytest.raises(SystemExit):
            lib.assert_dev_url(url)


def test_live_refuses_the_local_sentinels():
    with pytest.raises(SystemExit):
        lib.assert_dev_db(lib.LOCAL_DB_ID)
    with pytest.raises(SystemExit):
        lib.smoke_wrangler_env(lib.LOCAL_DB_ID)
    with pytest.raises(SystemExit):
        lib.DevD1(repo_root=REPO, env_name="local")


def test_explicit_live_target_must_agree_with_the_d1_env(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "dev")
    assert lib.smoke_wrangler_env(lib.DEV_DB_ID) == "dev"
    for db_id, env in lib._WRANGLER_ENV_BY_DB_ID.items():
        if env != "dev":
            with pytest.raises(SystemExit):
                lib.smoke_wrangler_env(db_id)


# =============================================================================
# Target selection: explicit SMOKE_TARGET only
# =============================================================================

def test_target_selection_is_explicit(monkeypatch):
    assert lib.is_local_target({}) is False
    assert lib.is_local_target({"SMOKE_TARGET": ""}) is False
    assert lib.is_local_target({"SMOKE_TARGET": "local"}) is True
    for env in lib.SMOKE_WRANGLER_ENVS:
        assert lib.is_local_target({"SMOKE_TARGET": env}) is False
    for bad in ("Local", " local", "prod", "trial", "loopback"):
        with pytest.raises(SystemExit):
            lib.is_local_target({"SMOKE_TARGET": bad})


def test_unknown_target_refuses_at_import(monkeypatch):
    monkeypatch.setenv("SMOKE_TARGET", "prod")
    with pytest.raises(SystemExit):
        _fresh_lib()


# =============================================================================
# local: guards
# =============================================================================

@pytest.mark.parametrize("url", [
    "http://127.0.0.1:8787", "http://localhost:9100", "http://[::1]:8787", "http://127.0.0.2:8787",
])
def test_local_accepts_loopback_urls(local, url):
    local.assert_dev_url(url)


@pytest.mark.parametrize("url", [
    "https://scheduler-dev.example.com",
    "https://weekly-scheduling-assistant-dev.acct.workers.dev",
    "https://scheduler.example.com",
    "http://example.com:8787",
    "http://10.0.0.5:8787",
])
def test_local_refuses_non_loopback_urls(local, url):
    with pytest.raises(SystemExit):
        local.assert_dev_url(url)


def test_local_db_guard_takes_only_the_sentinel(local):
    local.assert_dev_db(local.LOCAL_DB_ID)
    for db_id in sorted(local.SMOKE_DB_IDS | {local.PROD_DB_ID, "some-other-id"}):
        with pytest.raises(SystemExit):
            local.assert_dev_db(db_id)


def test_local_refuses_any_smoke_wrangler_env(local, monkeypatch):
    for env in sorted(local.SMOKE_WRANGLER_ENVS | {"trial"}):
        monkeypatch.setenv("SMOKE_WRANGLER_ENV", env)
        with pytest.raises(SystemExit) as exc:
            local.smoke_wrangler_env(local.LOCAL_DB_ID)
        assert "SMOKE_TARGET=local" in str(exc.value)
        with pytest.raises(SystemExit):
            local.DevD1(repo_root=REPO)
        with pytest.raises(SystemExit):
            local.resolve_target(local.LOCAL_DB_ID)


def test_local_refuses_a_deployed_d1_id(local):
    for db_id in sorted(local.SMOKE_DB_IDS | {local.PROD_DB_ID}):
        with pytest.raises(SystemExit):
            local.smoke_wrangler_env(db_id)
        with pytest.raises(SystemExit):
            local.d1_for_db_id(db_id, REPO)


# =============================================================================
# local: D1 command builder
# =============================================================================

def _local_cmd(state, block="dev", sql="SELECT 1"):
    return [
        "npx", "wrangler", "d1", "execute", "DB",
        "--local", "--persist-to", str(state), "--env", block, "--json", "--command", sql,
    ]


def test_local_devd1_builds_a_local_command(local, state):
    d1 = local.DevD1(repo_root=REPO)
    assert d1.env_name == "local"
    assert d1._cmd("SELECT 1") == _local_cmd(state)
    assert local.d1_for_db_id(local.LOCAL_DB_ID, REPO)._cmd("SELECT 1") == _local_cmd(state)
    t = local.resolve_target(local.LOCAL_DB_ID)
    assert (t.name, t.is_local) == ("local", True)
    assert t.d1_cmd("SELECT 1") == _local_cmd(state)


def test_local_block_follows_the_launcher_env(local, state, monkeypatch):
    monkeypatch.setenv("SMOKE_LOCAL_WRANGLER_ENV", "ms")
    assert local.DevD1(repo_root=REPO)._cmd("SELECT 1") == _local_cmd(state, block="ms")
    for bad in ("", "dev --remote", "../dev", "DEV"):
        monkeypatch.setenv("SMOKE_LOCAL_WRANGLER_ENV", bad)
        if bad == "":
            # empty means the default block
            assert local.DevD1(repo_root=REPO)._cmd("SELECT 1") == _local_cmd(state)
            continue
        with pytest.raises(SystemExit):
            local.DevD1(repo_root=REPO)


def test_local_never_builds_a_remote_command(local):
    # Whatever env name a harness passes (booking-smoke passes its
    # --wrangler-env), SMOKE_TARGET=local refuses to build a --remote command.
    for env in sorted(local.SMOKE_WRANGLER_ENVS | {"trial", "prod"}):
        with pytest.raises(SystemExit):
            local.DevD1(repo_root=REPO, env_name=env)


def test_local_state_dir_is_required_and_must_exist(monkeypatch, local, tmp_path):
    monkeypatch.delenv("SMOKE_LOCAL_STATE")
    with pytest.raises(SystemExit):
        local.DevD1(repo_root=REPO)
    monkeypatch.setenv("SMOKE_LOCAL_STATE", str(tmp_path / "missing"))
    with pytest.raises(SystemExit):
        local.DevD1(repo_root=REPO)


def test_local_state_dir_is_made_absolute(monkeypatch, local, state):
    # wrangler runs from worker/, so a relative path would resolve somewhere else.
    monkeypatch.chdir(state.parent)
    monkeypatch.setenv("SMOKE_LOCAL_STATE", state.name)
    cmd = local.DevD1(repo_root=REPO)._cmd("SELECT 1")
    assert cmd[cmd.index("--persist-to") + 1] == str(state.resolve())


def test_local_devd1_runs_wrangler_from_worker(local, monkeypatch, state):
    seen = {}

    class _P:
        returncode, stdout, stderr = 0, '[{"results":[{"n":1}]}]', ""

    def fake_run(cmd, **kw):
        seen.update(cmd=cmd, cwd=kw.get("cwd"))
        return _P()

    monkeypatch.setattr(local.subprocess, "run", fake_run)
    assert local.DevD1(repo_root=REPO).query("SELECT 1 AS n") == [{"n": 1}]
    assert seen["cmd"] == _local_cmd(state, sql="SELECT 1 AS n")
    assert pathlib.Path(seen["cwd"]) == REPO / "worker"


def _fake_local_wrangler(local, monkeypatch, stdout):
    seen = []

    class _P:
        returncode, stderr = 0, ""

    def fake_run(cmd, **kw):
        seen.append(cmd)
        p = _P()
        p.stdout = stdout
        return p

    monkeypatch.setattr(local.subprocess, "run", fake_run)
    return seen


def test_local_execute_changes_counts_with_sqlite_changes(local, monkeypatch, state):
    # Local `wrangler d1 execute` reports no meta.changes (only duration), so
    # the write is followed by `SELECT changes()` in the same run (one sqlite
    # connection) and the count is read from that second result. Card T6:
    # poll-smoke's mail-cap reset died here.
    seen = _fake_local_wrangler(local, monkeypatch, (
        '[{"results": [], "success": true, "meta": {"duration": 0}},'
        ' {"results": [{"changes": 2}], "success": true, "meta": {"duration": 0}}]'
    ))
    assert local.DevD1(repo_root=REPO).execute_changes("DELETE FROM t") == 2
    assert seen == [_local_cmd(state, sql="DELETE FROM t; SELECT changes() AS changes")]


@pytest.mark.parametrize("stdout", [
    '[{"results": [], "meta": {"duration": 0}}]',
    '[{"results": []}, {"results": []}]',
    '[{"results": []}, {"results": [{"changes": "two"}]}]',
    '[{"results": []}, {"results": [{"changes": 1}]}, {"results": [{"changes": 1}]}]',
])
def test_local_execute_changes_raises_without_a_count(local, monkeypatch, stdout):
    _fake_local_wrangler(local, monkeypatch, stdout)
    with pytest.raises(RuntimeError) as exc:
        local.DevD1(repo_root=REPO).execute_changes("DELETE FROM t")
    assert "changes" in str(exc.value)


# =============================================================================
# local: provider base URLs
# =============================================================================

def test_local_provider_bases_point_at_the_fake(local):
    assert _bases(local) == {
        "calendar": f"{_FAKE}/www.googleapis.com/calendar/v3",
        "gmail": f"{_FAKE}/gmail.googleapis.com/gmail/v1/users/me",
        "graph": f"{_FAKE}/graph.microsoft.com/v1.0",
        "google_token": f"{_FAKE}/oauth2.googleapis.com/token",
    }
    assert local.provider_url("https://openidconnect.googleapis.com/v1/userinfo?x=1") == \
        f"{_FAKE}/openidconnect.googleapis.com/v1/userinfo?x=1"


def test_local_upstream_trailing_slash_and_localhost(monkeypatch, state):
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", "http://localhost:9188/")
    assert _fresh_lib().GRAPH_BASE == "http://localhost:9188/graph.microsoft.com/v1.0"


@pytest.mark.parametrize("upstream", [
    None, "", "https://www.googleapis.com", "http://example.com:8788", "http://10.0.0.5:8788",
    "http://127.0.0.1:8788/prefix", "http://127.0.0.1:8788?x=1", "127.0.0.1:8788", "ftp://127.0.0.1:8788",
])
def test_local_refuses_to_start_without_a_loopback_fake(monkeypatch, upstream):
    # Never fall back to the real provider under SMOKE_TARGET=local.
    monkeypatch.setenv("SMOKE_TARGET", "local")
    if upstream is not None:
        monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", upstream)
    with pytest.raises(SystemExit):
        _fresh_lib()


def test_local_calendar_client_sends_to_the_fake(local):
    seen: list[httpx.URL] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url)
        return httpx.Response(200, json={"items": []})

    class _Sched:
        pass

    cal = local.CalendarClient(_Sched())
    cal._token = "tok"
    cal._client = httpx.Client(transport=httpx.MockTransport(handler))
    assert cal.list_events("2026-11-17T00:00:00Z", "2026-11-18T00:00:00Z") == []
    assert seen and seen[0].host == "127.0.0.1" and seen[0].port == 8788
    assert seen[0].path == "/www.googleapis.com/calendar/v3/calendars/primary/events"


# =============================================================================
# The private D1 command copies are gone
# =============================================================================

def test_no_private_wrangler_d1_command_copies():
    for name in ("regression-smoke.py", "optical-admin.py"):
        src = (BIN / name).read_text()
        assert '"--remote"' not in src, f"{name} still builds its own wrangler d1 command"
        assert '"execute", "DB"' not in src, f"{name} still builds its own wrangler d1 command"


def test_regression_smoke_l8_read_uses_the_lib_builder(monkeypatch):
    rs = _load("smoke_target_test_regsmoke", "regression-smoke.py")
    for env in sorted(rs._smoke_lib.SMOKE_WRANGLER_ENVS):
        cmd = rs._d1_read_task_cmd("abc", env)
        assert cmd[:-1] == rs._smoke_lib.DevD1(repo_root=REPO, env_name=env)._cmd("x")[:-1]
        assert "FROM tasks WHERE id='abc'" in cmd[-1]


def test_regression_smoke_l8_read_is_local_under_local(local, monkeypatch, state):
    monkeypatch.setitem(sys.modules, "_smoke_lib", local)
    rs = _load("smoke_target_test_regsmoke_local", "regression-smoke.py")
    rs._smoke_lib = local
    cmd = rs._d1_read_task_cmd("abc", "local")
    assert cmd[:-1] == _local_cmd(state)[:-1]
    with pytest.raises(SystemExit):
        rs._d1_read_task_cmd("abc", "dev")


def _regsmoke_env(monkeypatch, url, db_id):
    for k, v in {
        "SCHEDULER_URL": url, "SCHEDULER_BEARER": "b", "SCHEDULER_REFRESH_TOKEN": "r",
        "D1_DATABASE_ID": db_id, "EXPECTED_TEST_ACCOUNT": "a@example.test",
    }.items():
        monkeypatch.setenv(k, v)


def test_regression_smoke_env_takes_the_local_stack(local, monkeypatch):
    rs = _load("smoke_target_test_regsmoke_env_local", "regression-smoke.py")
    _regsmoke_env(monkeypatch, "http://127.0.0.1:8787", local.LOCAL_DB_ID)
    env = rs.Env.from_environ()
    assert env.d1_database_id == "local" and env.scheduler_url == "http://127.0.0.1:8787"
    assert rs._wrangler_env(env) == "local"
    for db_id in sorted(local.SMOKE_DB_IDS):
        _regsmoke_env(monkeypatch, "http://127.0.0.1:8787", db_id)
        with pytest.raises(SystemExit):
            rs.Env.from_environ()


def test_regression_smoke_env_live_refuses_the_local_pair(monkeypatch):
    rs = _load("smoke_target_test_regsmoke_env_live", "regression-smoke.py")
    _regsmoke_env(monkeypatch, f"https://{lib._DEV_HOST}", lib.LOCAL_DB_ID)
    with pytest.raises(SystemExit):
        rs.Env.from_environ()
    _regsmoke_env(monkeypatch, "http://127.0.0.1:8787", lib.DEV_DB_ID)
    with pytest.raises(SystemExit):
        rs.Env.from_environ()
    _regsmoke_env(monkeypatch, f"https://{lib._DEV_HOST}", lib.DEV_DB_ID)
    assert rs.Env.from_environ().d1_database_id == lib.DEV_DB_ID


def test_shared_builder_shapes():
    d1cmd = _load("smoke_target_test_d1cmd", "_d1_cmd.py")
    assert d1cmd.d1_execute_cmd("SELECT 1", wrangler_env="dev") == [
        "npx", "wrangler", "d1", "execute", "DB", "--remote", "--env", "dev",
        "--json", "--command", "SELECT 1",
    ]
    # prod is the top-level config: no --env at all
    assert d1cmd.d1_execute_cmd("SELECT 1", wrangler_env=None) == [
        "npx", "wrangler", "d1", "execute", "DB", "--remote", "--json", "--command", "SELECT 1",
    ]
    assert d1cmd.d1_execute_cmd(
        "SELECT 1", wrangler_env="dev", persist_to=pathlib.Path("/s"),
    ) == ["npx", "wrangler", "d1", "execute", "DB", "--local", "--persist-to", "/s",
          "--env", "dev", "--json", "--command", "SELECT 1"]
    with pytest.raises(ValueError):
        d1cmd.d1_execute_cmd("SELECT 1", wrangler_env=None, persist_to=pathlib.Path("/s"))


# =============================================================================
# No provider URL bypasses provider_url
# =============================================================================

# Hosts the local fake stands in for. A string literal naming one in a bin/
# script is a call that would reach the real provider under SMOKE_TARGET=local,
# unless it is the argument of provider_url(...) or exempted below.
_PROVIDER_HOSTS = re.compile(
    r"(?:[a-z0-9-]+\.)*googleapis\.com|accounts\.google\.com|graph\.microsoft\.com"
    r"|login\.microsoftonline\.com|login\.live\.com|challenges\.cloudflare\.com"
    r"|(?:[a-z0-9-]+\.)*smtp2go\.com"
)

# (file, literal) pairs allowed to name a provider host directly. Each says
# why: an OAuth scope or CSP string is an identifier, never fetched; the rest
# belong to the card that moves them onto the Target.
_PROVIDER_LITERAL_EXEMPT = {
    # OAuth scope identifiers (compared with granted scopes, never fetched).
    ("delegation-smoke.py", "https://www.googleapis.com/auth/calendar.calendarlist"),
    ("delegation-smoke.py", "https://www.googleapis.com/auth/gmail.settings.basic"),
    ("delegation-smoke.py", "https://graph.microsoft.com/Calendars.ReadWrite.Shared"),
    ("delegation-smoke.py", "https://graph.microsoft.com/User.ReadBasic.All"),
    ("delegation-smoke.py", "https://graph.microsoft.com/"),  # _GRAPH_PREFIX, scope prefix
    ("ms-smoke.py", "https://graph.microsoft.com/"),  # _GRAPH_SCOPE, scope prefix
    ("google-direct-login.py", "https://www.googleapis.com/auth/calendar.acls"),  # scope
    # Card T12: the scope prefix of the fake token source's Google grant.
    ("_smoke_lib.py", "https://www.googleapis.com/auth/"),
    # Expected Content-Security-Policy text on the booking page (asserted, not fetched).
    ("booking-smoke.py", "script-src 'self' https://challenges.cloudflare.com"),
    ("booking-smoke.py", "frame-src https://challenges.cloudflare.com"),
    ("booking-smoke.py", "connect-src 'self' https://challenges.cloudflare.com"),
    # The hosts a worker's /oauth/authorize redirect names (Target.authorize_host):
    # compared with a 302 Location, never fetched.
    ("_smoke_lib.py", "accounts.google.com"),
    ("_smoke_lib.py", "login.microsoftonline.com"),
}


def _docstring_nodes(tree: ast.AST) -> set[int]:
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            out.add(id(node.value))
    return out


def _routed_nodes(tree: ast.AST) -> set[int]:
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            f = node.func
            name = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else None
            # local_provider_url: the fake's origin from the environ at call
            # time; it refuses (SystemExit) rather than answer a live URL.
            if name in ("provider_url", "local_provider_url") and node.args \
                    and isinstance(node.args[0], ast.Constant):
                out.add(id(node.args[0]))
    return out


def _unrouted_provider_literals() -> list[tuple[str, int, str]]:
    found = []
    for path in sorted(BIN.glob("*.py")):
        if path.name.startswith("test_"):
            continue
        tree = ast.parse(path.read_text(), filename=str(path))
        skip = _docstring_nodes(tree) | _routed_nodes(tree)
        for node in ast.walk(tree):
            if (isinstance(node, ast.Constant) and isinstance(node.value, str)
                    and id(node) not in skip and _PROVIDER_HOSTS.search(node.value)
                    and (path.name, node.value) not in _PROVIDER_LITERAL_EXEMPT):
                found.append((path.name, node.lineno, node.value))
    return found


def test_no_provider_url_literal_bypasses_provider_url():
    assert _unrouted_provider_literals() == []


def test_the_exemption_list_has_no_stale_entries():
    # Every exemption still names a literal that exists outside provider_url(...),
    # so a card that moves one onto the Target must drop its entry too.
    present = set()
    for path in BIN.glob("*.py"):
        if path.name.startswith("test_"):
            continue
        tree = ast.parse(path.read_text())
        routed = _routed_nodes(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in routed:
                present.add((path.name, node.value))
    assert _PROVIDER_LITERAL_EXEMPT - present == set()


def test_delegation_calendar_list_follows_the_target(local):
    ds = _load("smoke_target_test_delegation_local", "delegation-smoke.py")
    assert ds.GoogleCalendarList.BASE == f"{_FAKE}/www.googleapis.com/calendar/v3"


# =============================================================================
# The expected authorize host (plan "Harness changes" items 2 and 9)
# =============================================================================

_LIVE_AUTHORIZE_HOSTS = {"google": "accounts.google.com", "microsoft": "login.microsoftonline.com"}


def test_live_authorize_hosts_are_todays_literals():
    for db_id in [None, *lib._WRANGLER_ENV_BY_DB_ID]:
        t = lib.resolve_target(db_id)
        for provider, host in _LIVE_AUTHORIZE_HOSTS.items():
            assert t.authorize_host(provider) == host, (t.name, provider)


def _launcher_upstream_hosts() -> set[str]:
    src = (REPO / "worker/local/upstream.mjs").read_text()
    block = src[src.index("export const UPSTREAM_HOSTS"):]
    block = block[:block.index("]);")]
    return set(re.findall(r'"([a-z0-9.-]+)"', block))


def test_local_authorize_host_is_one_the_launcher_routes_to_the_fake(local):
    # The local worker is the deployed bundle (decision L2); worker/local
    # rewrites its IdP redirect onto the fake under /<this host>/..., which
    # provider_live_url reads back. So a local step 1 asserts the same host,
    # and it can only lead into the fake.
    t = local.resolve_target(local.LOCAL_DB_ID)
    routed = _launcher_upstream_hosts()
    for provider in _LIVE_AUTHORIZE_HOSTS:
        host = t.authorize_host(provider)
        assert host in routed, (provider, host, sorted(routed))
        assert t.provider_url(f"https://{host}/x/authorize").startswith(f"{_FAKE}/{host}/")


def test_authorize_host_refuses_an_unknown_provider(local):
    for t in (lib.resolve_target(None), local.resolve_target(local.LOCAL_DB_ID)):
        with pytest.raises(ValueError):
            t.authorize_host("yahoo")


def test_lib_reexports_the_shared_builder():
    assert lib.d1_execute_cmd("SELECT 1", wrangler_env="dev") == \
        lib.DevD1(repo_root=REPO, env_name="dev")._cmd("SELECT 1")



# =============================================================================
# local: keep-alive below the local servers' idle timeout (card T6)
# =============================================================================
# The local worker (workerd's socket) and the fake close an idle keep-alive
# connection at 5 s, the same as httpx's default keepalive_expiry, so a request
# sent ~5 s after the last one can land on a socket the server is closing
# ("Server disconnected without sending a response"; poll-smoke EDIT-create's
# mark_gap_wait on Microsoft). Locally every client expires idle connections
# well before that; live clients keep httpx's default.

def _expiry(client) -> float:
    return client._transport._pool._keepalive_expiry


def test_local_clients_expire_idle_connections_before_the_server_does(local):
    assert local.LOCAL_KEEPALIVE_EXPIRY_S < 5.0
    sched = local.SchedulerClient(local.Identity(
        scheduler_url="http://127.0.0.1:8790", bearer="b", refresh_token="r", expected_email="a@example.test"))
    assert _expiry(sched._client) == local.LOCAL_KEEPALIVE_EXPIRY_S
    assert _expiry(local.provider_http_client()) == local.LOCAL_KEEPALIVE_EXPIRY_S
    assert _expiry(local.http_client(timeout=30.0)) == local.LOCAL_KEEPALIVE_EXPIRY_S


def test_live_clients_keep_httpx_default_keepalive():
    default = _expiry(httpx.Client())
    sched = lib.SchedulerClient(lib.Identity(
        scheduler_url="https://example.test", bearer="b", refresh_token="r", expected_email="a@example.test"))
    assert _expiry(sched._client) == default
    assert _expiry(lib.provider_http_client()) == default
    assert _expiry(lib.http_client(timeout=30.0)) == default


def test_local_provider_url_never_answers_a_live_url():
    url = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
    assert lib.local_provider_url(url, {"SMOKE_LOCAL_UPSTREAM": _FAKE}) == \
        f"{_FAKE}/login.microsoftonline.com/common/oauth2/v2.0/token"
    for bad in ({}, {"SMOKE_LOCAL_UPSTREAM": "https://login.microsoftonline.com"}):
        with pytest.raises(SystemExit):
            lib.local_provider_url(url, bad)


# Harnesses whose every client goes through _smoke_lib.http_client (or a
# client built on it), so the local keep-alive above reaches them too (card T6).
_ROUTED_CLIENT_HARNESSES = ("booking-smoke.py", "multiuser-smoke.py")


@pytest.mark.parametrize("name", _ROUTED_CLIENT_HARNESSES)
def test_harness_builds_no_raw_httpx_client(name):
    tree = ast.parse((BIN / name).read_text())
    raw = [n.lineno for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
           and n.func.attr == "Client" and isinstance(n.func.value, ast.Name) and n.func.value.id == "httpx"]
    assert raw == [], f"{name}: raw httpx.Client at lines {raw}; use _smoke_lib.http_client"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
