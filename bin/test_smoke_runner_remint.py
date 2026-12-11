#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "textual>=0.80", "httpx>=0.27"]
# ///
"""Guards for the smoke runner's in-place re-mint core
(internal design notes, T1): the contract between
mu-smoke-login.py's export block and _smoke_identity.parse_login_exports,
RunnerCore.remint (D6, D8-D12), default_remint_execute (D17) and the
_token_destructive_slots_for refactor (D13).

No real subprocess and no network: every RunnerCore here gets a fake
`remint_execute`, a fake `probe` and a tmp_path state_dir. Fake tokens are
low-entropy repeats (token()), never random-looking literals (the public
release runs gitleaks over bin/).

Run: uv run bin/test_smoke_runner_remint.py
"""
from __future__ import annotations

import dataclasses
import importlib.util
import signal
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader, f"could not load {filename}"
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


sr = _load("smoke_runner_remint_subject", "smoke-runner.py")
login = _load("mu_smoke_login_remint_contract", "mu-smoke-login.py")
reg = sr._smoke_registry
ident = sr._smoke_identity

NOW = datetime(2026, 9, 1, 12, 0, 0, tzinfo=timezone.utc)
MINTED_AT = "2026-09-01T00:00:00+00:00"


def token(seed: str) -> str:
    """A deterministic 43-char bearer/refresh-shaped string."""
    return (seed * 43)[:43]


def make_cfg(**overrides) -> "ident.RunnerConfig":
    base = dict(
        target="dev",
        google={"a": "a@example.com", "b": "b@example.com", "c": "c@example.com"},
        microsoft={"a": "ms.a@example.com", "b": "ms.b@example.com"},
        microsoft_msa="me@outlook.example",
    )
    base.update(overrides)
    return ident.RunnerConfig(**base)


def microsoft_url() -> str:
    for tgt in reg.TARGETS.values():
        if "microsoft" in tgt.providers:
            return tgt.scheduler_url
    raise AssertionError("no target hosts microsoft")


def login_stdout(letter: str, url: str, bearer: str, refresh: str, *,
                 provider: str = "google", client_id: str = "smoke-cli",
                 emails: dict[str, str] | None = None) -> str:
    """The real producer's stdout for one letter (mu-smoke-login.py main
    prints merge_export_blocks([build_exports(...)]) joined by newlines)."""
    if emails is None:
        emails = ({"A": "ms.a@example.com", "B": "ms.b@example.com"} if provider == "microsoft"
                  else {"A": "a@example.com", "B": "b@example.com", "C": "c@example.com"})
        if letter == "MSA":
            emails = {"MSA": "me@outlook.example"}
    block = login.merge_export_blocks([
        login.build_exports(letter, url, bearer, refresh, MINTED_AT, emails, client_id, provider)
    ])
    return "\n".join(block) + "\n"


class FakeRemint:
    """Records every call; returns (code, stdout) or raises."""

    def __init__(self, code: int = 0, stdout: str = "", raises: Exception | None = None):
        self.code, self.stdout, self.raises = code, stdout, raises
        self.calls: list[tuple[list[str], dict[str, str], str]] = []

    def __call__(self, argv, env, cwd):
        self.calls.append((list(argv), dict(env), cwd))
        if self.raises is not None:
            raise self.raises
        return self.code, self.stdout


def make_core(tmp_path, environ, remint, cfg=None, **kw):
    cfg = cfg or make_cfg()
    return sr.RunnerCore(
        execute=lambda *a, **k: 0,
        interactive_execute=lambda *a, **k: 0,
        state_dir=tmp_path / "state",
        clock=lambda: NOW,
        environ=environ,
        cfg=cfg,
        config_path=tmp_path / "config.toml",
        probe=lambda url, bearer: ident.ProbeResult(status=None, body={}),
        repo_root=tmp_path / "repo",
        remint_execute=remint,
        **kw,
    )


def base_environ(**extra) -> dict[str, str]:
    env = {
        "PATH": "/usr/bin:/bin",
        "A_BEARER": token("qA"), "A_REFRESH": token("rA"),
        "B_BEARER": token("qB"), "B_REFRESH": token("rB"),
        "MS_B_BEARER": token("mqB"), "MS_B_REFRESH": token("mrB"),
    }
    env.update(extra)
    return env


# =============================================================================
# Contract: the real producer's block parses to the expected dict
# =============================================================================


def test_contract_google_letter():
    url = reg.TARGETS["dev"].scheduler_url
    out = ident.parse_login_exports(login_stdout("B", url, token("nB"), token("nR")))
    assert out["SCHEDULER_URL"] == url
    assert "D1_DATABASE_ID" in out
    assert out["B_BEARER"] == token("nB")
    assert out["B_REFRESH"] == token("nR")
    assert out["B_EXPECTED_EMAIL"] == "b@example.com"
    assert out["B_MINTED_AT"] == MINTED_AT
    # A default-client mint unsets a stale client (review fix 2).
    assert out["B_CLIENT_ID"] is None
    assert out["A_EXPECTED_EMAIL"] == "a@example.com"
    assert out["C_EXPECTED_EMAIL"] == "c@example.com"
    assert out["INVITEE_A_EMAIL"] == "b@example.com"
    assert out["INVITEE_B_EMAIL"] == "c@example.com"


def test_contract_unknown_host_unsets_d1():
    out = ident.parse_login_exports(login_stdout("B", "https://unknown.example", token("nB"), token("nR")))
    assert out["D1_DATABASE_ID"] is None


def test_contract_microsoft_letter():
    url = microsoft_url()
    out = ident.parse_login_exports(
        login_stdout("B", url, token("nB"), token("nR"), provider="microsoft"))
    assert out["MS_B_BEARER"] == token("nB")
    assert out["MS_B_REFRESH"] == token("nR")
    assert out["MS_B_EXPECTED_EMAIL"] == "ms.b@example.com"
    assert out["MS_B_MINTED_AT"] == MINTED_AT
    assert out["MS_A_EXPECTED_EMAIL"] == "ms.a@example.com"
    assert "B_BEARER" not in out and "INVITEE_A_EMAIL" not in out


def test_contract_msa():
    out = ident.parse_login_exports(
        login_stdout("MSA", microsoft_url(), token("nM"), token("nN"), provider="microsoft"))
    assert out["MS_MSA_BEARER"] == token("nM")
    assert out["MS_MSA_REFRESH"] == token("nN")
    assert out["MS_MSA_EXPECTED_EMAIL"] == "me@outlook.example"
    assert out["MS_MSA_MINTED_AT"] == MINTED_AT


def test_contract_non_default_client():
    url = reg.TARGETS["dev"].scheduler_url
    out = ident.parse_login_exports(
        login_stdout("A", url, token("nA"), token("nR"), client_id="deleg-cli"))
    assert out["A_CLIENT_ID"] == "deleg-cli"


# =============================================================================
# RunnerCore.remint — success
# =============================================================================


def test_remint_google_success_merges_only_the_stem_family(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    env = base_environ(SCHEDULER_URL="https://stale.example", INVITEE_A_EMAIL="old@example.com")
    core = make_core(tmp_path, env, fake)
    core.identity_statuses["google:b"] = object()  # any cached status
    before = dict(core.environ)

    result = core.remint("google:b")

    assert result == sr.RemintResult(slot="google:b", ok=True, error=None)
    assert len(fake.calls) == 1
    argv, child_env, cwd = fake.calls[0]
    assert argv == ["uv", "run", *ident.login_argv("google:b", core.cfg, url)]
    assert "--provider" not in argv and "--client-id" not in argv
    assert child_env == before
    assert cwd == str(tmp_path / "repo")

    changed = {k for k in set(before) | set(core.environ) if before.get(k) != core.environ.get(k)}
    assert changed == {"B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL", "B_MINTED_AT"}
    assert core.environ["SCHEDULER_URL"] == "https://stale.example"
    assert core.environ["INVITEE_A_EMAIL"] == "old@example.com"
    assert core.identities["google:b"].bearer == token("nB")
    assert core.identities["google:b"].refresh == token("nR")
    assert core.identities["google:b"].minted_at == ident.parse_minted_at(MINTED_AT)
    assert "google:b" not in core.identity_statuses
    assert core.reminted == {"google:b": (url, "smoke-cli")}


def test_remint_google_slot_uses_the_current_target(tmp_path, staging_target):
    # A deployed target other than dev, whichever this tree has (the public
    # tree has dev alone, and the local target re-mints through local-smoke).
    other = staging_target
    url = reg.TARGETS[other].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    core = make_core(tmp_path, base_environ(), fake, cfg=make_cfg(target=other))
    assert core.remint("google:b").ok
    argv = fake.calls[0][0]
    assert argv[argv.index("--url") + 1] == url
    assert core.reminted["google:b"][0] == url


@pytest.fixture
def staging_target(monkeypatch) -> str:
    """A second, Google-only target with its own host."""
    monkeypatch.setitem(reg.TARGETS, "staging", reg.Target(
        name="staging",
        scheduler_url="https://weekly-scheduling-assistant-staging.example.workers.dev",
        db_id=reg._smoke_lib.DEV_DB_ID,
        wrangler_env="staging",
        providers=("google",),
    ))
    return "staging"


def test_remint_with_an_explicit_target_mints_against_it_not_the_current_one(tmp_path, staging_target):
    # The offer re-mints against the target the destructive run used, even
    # if the operator cycled the current target (t) since.
    url = reg.TARGETS[staging_target].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    core = make_core(tmp_path, base_environ(), fake, cfg=make_cfg(target="dev"))
    assert core.remint("google:b", target=staging_target).ok
    argv = fake.calls[0][0]
    assert argv[argv.index("--url") + 1] == url
    assert core.reminted["google:b"] == (url, "smoke-cli")


def test_client_id_for_is_the_delegation_client_for_a_dlg_and_smoke_cli_for_the_rest(tmp_path):
    # 2026-11-12 D1: a slot's client is fixed by the slot, never inherited
    # from whatever the seeded env carried (the gated client leaked to every
    # ladder that way).
    cfg = make_cfg(google_delegation_client="g-dlg")
    core = make_core(tmp_path, base_environ(B_CLIENT_ID="other-cli"), FakeRemint(), cfg=cfg)
    assert core.identities["google:b"].client_id == "other-cli"   # seeded as exported
    assert core.client_id_for("google:b") == "smoke-cli"          # but re-minted as smoke-cli
    assert core.client_id_for("google:a") == "smoke-cli"
    assert core.client_id_for("google:c") == "smoke-cli"          # not seeded at all
    assert core.client_id_for("google:a-dlg") == "g-dlg"
    assert core.client_id_for("microsoft:a-dlg") == "smoke-cli-delegation"


def test_remint_microsoft_slot_uses_the_microsoft_host(tmp_path):
    url = microsoft_url()
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR"), provider="microsoft"))
    env = base_environ()
    core = make_core(tmp_path, env, fake)
    before = dict(core.environ)
    assert core.remint("microsoft:b").ok
    argv = fake.calls[0][0]
    assert argv[:2] == ["uv", "run"]
    assert argv[argv.index("--provider") + 1] == "microsoft"
    assert argv[argv.index("--url") + 1] == url
    changed = {k for k in set(before) | set(core.environ) if before.get(k) != core.environ.get(k)}
    assert changed == {"MS_B_BEARER", "MS_B_REFRESH", "MS_B_EXPECTED_EMAIL", "MS_B_MINTED_AT"}
    assert core.identities["microsoft:b"].bearer == token("nB")
    # The Google B family is untouched.
    assert core.identities["google:b"].bearer == token("qB")


def test_remint_msa_slot(tmp_path):
    url = microsoft_url()
    fake = FakeRemint(stdout=login_stdout("MSA", url, token("nM"), token("nN"), provider="microsoft"))
    core = make_core(tmp_path, base_environ(), fake)
    assert core.remint("microsoft:msa").ok
    assert fake.calls[0][0][2:] == ident.login_argv("microsoft:msa", core.cfg, url)
    assert core.identities["microsoft:msa"].bearer == token("nM")


def test_remint_absent_slot_mints_it(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("C", url, token("nC"), token("nR")))
    core = make_core(tmp_path, base_environ(), fake)
    assert "google:c" not in core.identities
    assert core.remint("google:c").ok
    assert core.identities["google:c"].bearer == token("nC")


def test_remint_of_the_delegation_slot_mints_a_dlg_under_its_client(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("A_DLG", url, token("nD"), token("nR"),
                                          client_id="smoke-cli-delegation"))
    core = make_core(tmp_path, base_environ(), fake)
    before_a = core.identities["google:a"]
    assert core.remint("google:a-dlg").ok
    argv = fake.calls[0][0]
    assert argv[3] == "A_DLG"
    assert argv[argv.index("--client-id") + 1] == "smoke-cli-delegation"
    assert core.environ["A_DLG_CLIENT_ID"] == "smoke-cli-delegation"
    assert core.identities["google:a-dlg"].bearer == token("nD")
    assert core.identities["google:a-dlg"].client_id == "smoke-cli-delegation"
    assert core.identities["google:a"] == before_a          # the plain A slot is untouched
    assert core.reminted["google:a-dlg"] == (url, "smoke-cli-delegation")


def test_a_gated_a_export_seeds_the_delegation_slot_and_survives_an_a_remint(tmp_path):
    # D1 seeding migration, in the runner's own (in-memory) environ: the
    # gated A_* becomes A_DLG_*, so re-minting plain A under smoke-cli can't
    # drop the delegation identity with it.
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("A", url, token("nA"), token("nR")))
    core = make_core(tmp_path, base_environ(A_CLIENT_ID="smoke-cli-delegation"), fake)
    assert "google:a" not in core.identities
    assert core.identities["google:a-dlg"].bearer == token("qA")
    assert core.environ["A_DLG_BEARER"] == token("qA") and "A_BEARER" not in core.environ
    assert any("google:a-dlg" in w for w in core.seed_warnings)
    assert core.remint("google:a").ok
    argv = fake.calls[0][0]
    assert argv[3] == "A" and "--client-id" not in argv
    assert core.identities["google:a"].bearer == token("nA")
    assert core.identities["google:a"].client_id == "smoke-cli"
    assert core.identities["google:a-dlg"].bearer == token("qA")
    # The migration notice stays on screen after later reseeds.
    assert any("google:a-dlg" in w for w in core.seed_warnings)
    core.rescan()
    assert any("google:a-dlg" in w for w in core.seed_warnings)


def test_remint_pops_a_stale_client_id_the_output_does_not_set(tmp_path):
    # An earlier eval left B_CLIENT_ID=smoke-cli behind; this sign-in used
    # the default client, so its output has no B_CLIENT_ID. D8: pop it, so
    # the runner holds exactly the client the new tokens were minted for.
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    core = make_core(tmp_path, base_environ(B_CLIENT_ID="smoke-cli"), fake)
    assert core.remint("google:b").ok
    assert "B_CLIENT_ID" not in core.environ


def test_remint_drops_the_scheduler_triple_when_it_was_the_source(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    env = {
        "PATH": "/usr/bin:/bin",
        "SCHEDULER_BEARER": token("qS"), "SCHEDULER_REFRESH_TOKEN": token("rS"),
        "EXPECTED_TEST_ACCOUNT": "b@example.com",
        "SCHEDULER_CLIENT_ID": "smoke-cli", "SCHEDULER_MINTED_AT": MINTED_AT,
    }
    core = make_core(tmp_path, env, fake)
    assert core.identities["google:b"].bearer == token("qS")
    assert core.remint("google:b").ok
    for k in ("SCHEDULER_BEARER", "SCHEDULER_REFRESH_TOKEN", "SCHEDULER_CLIENT_ID",
              "SCHEDULER_MINTED_AT", "EXPECTED_TEST_ACCOUNT"):
        assert k not in core.environ, k
    assert core.identities["google:b"].bearer == token("nB")
    assert core.seed_warnings == ()


def test_remint_keeps_the_scheduler_triple_when_it_was_not_the_source(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    fake = FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR")))
    env = base_environ(SCHEDULER_BEARER=token("qS"), SCHEDULER_REFRESH_TOKEN=token("rS"),
                       EXPECTED_TEST_ACCOUNT="a@example.com")
    core = make_core(tmp_path, env, fake)
    assert core.remint("google:b").ok
    assert core.environ["SCHEDULER_BEARER"] == token("qS")
    assert core.environ["EXPECTED_TEST_ACCOUNT"] == "a@example.com"


# =============================================================================
# RunnerCore.remint — failure changes nothing
# =============================================================================

_SENTINEL = token("zQ")
_SENTINEL_R = token("zR")


def _sentinel_stdout() -> str:
    return login_stdout("B", reg.TARGETS["dev"].scheduler_url, _SENTINEL, _SENTINEL_R)


def _assert_unchanged_failure(core, result, env_before, ids_before, statuses_before, stdout):
    assert result.ok is False
    assert result.slot == "google:b"
    assert result.error
    assert core.environ == env_before
    assert core.identities == ids_before
    assert core.identity_statuses == statuses_before
    assert core.reminted == {}
    assert _SENTINEL not in result.error and _SENTINEL_R not in result.error
    for line in stdout.splitlines():
        if line.strip():
            assert line not in result.error


@pytest.mark.parametrize("fake_factory", [
    pytest.param(lambda: FakeRemint(code=1, stdout=_sentinel_stdout()), id="exit-1"),
    pytest.param(lambda: FakeRemint(raises=RuntimeError(f"boom {_SENTINEL}")), id="raises"),
    pytest.param(lambda: FakeRemint(stdout=_sentinel_stdout() + "garbage line\n"), id="unparseable"),
    pytest.param(lambda: FakeRemint(stdout="\n".join(
        l for l in _sentinel_stdout().splitlines() if "_MINTED_AT" not in l) + "\n"),
        id="missing-minted-at"),
    pytest.param(lambda: FakeRemint(stdout=_sentinel_stdout().replace(
        f"export B_REFRESH={_SENTINEL_R}", "unset B_REFRESH")), id="unset-refresh"),
])
def test_remint_failure_changes_nothing_and_leaks_nothing(tmp_path, fake_factory):
    fake = fake_factory()
    core = make_core(tmp_path, base_environ(), fake)
    core.identity_statuses["google:b"] = "cached"
    env_before = dict(core.environ)
    ids_before = dict(core.identities)
    statuses_before = dict(core.identity_statuses)
    result = core.remint("google:b")
    _assert_unchanged_failure(core, result, env_before, ids_before, statuses_before, fake.stdout)


def test_remint_restores_state_when_reseed_raises(tmp_path, monkeypatch):
    fake = FakeRemint(stdout=_sentinel_stdout())
    core = make_core(tmp_path, base_environ(), fake)
    env_before = dict(core.environ)
    ids_before = dict(core.identities)
    warnings_before, partial_before = core.seed_warnings, dict(core.seed_partial)

    def boom(environ, cfg):
        raise RuntimeError(f"seed exploded {environ.get('B_BEARER')}")

    monkeypatch.setattr(ident, "seed_identities", boom)
    result = core.remint("google:b")
    assert result.ok is False and result.slot == "google:b" and result.error
    assert core.environ == env_before
    assert core.identities == ids_before
    assert core.seed_warnings == warnings_before and core.seed_partial == partial_before
    assert core.reminted == {}
    assert _SENTINEL not in result.error and _SENTINEL_R not in result.error


def test_remint_failure_after_a_success_keeps_the_earlier_record(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    ok = FakeRemint(stdout=login_stdout("A", url, token("nA"), token("nR")))
    core = make_core(tmp_path, base_environ(), ok)
    assert core.remint("google:a").ok
    core.remint_execute = FakeRemint(code=2)
    assert not core.remint("google:b").ok
    assert set(core.reminted) == {"google:a"}


def test_remint_refuses_a_non_login_slot_without_running(tmp_path):
    fake = FakeRemint(stdout=_sentinel_stdout())
    core = make_core(tmp_path, base_environ(), fake)
    result = core.remint("microsoft.attendee")
    assert result.ok is False and result.error
    assert fake.calls == []
    assert core.reminted == {}


def test_remint_writes_nothing_to_disk(tmp_path):
    state = tmp_path / "state"
    core = make_core(tmp_path, base_environ(), FakeRemint(stdout=_sentinel_stdout()))
    assert core.remint("google:b").ok
    core.remint_execute = FakeRemint(code=1, stdout=_sentinel_stdout())
    assert not core.remint("google:b").ok
    assert not (state / "runs.jsonl").exists()
    for f in (tmp_path).rglob("*"):
        if f.is_file():
            data = f.read_bytes()
            assert _SENTINEL.encode() not in data and _SENTINEL_R.encode() not in data, f


def test_remint_never_probes(tmp_path):
    calls = []
    core = make_core(tmp_path, base_environ(), FakeRemint(stdout=_sentinel_stdout()))
    core.probe = lambda url, bearer: calls.append(bearer)
    assert core.remint("google:b").ok
    assert calls == []


def test_runner_core_default_remint_execute_and_empty_reminted(tmp_path):
    core = sr.RunnerCore(
        state_dir=tmp_path, environ={}, cfg=make_cfg(), config_path=tmp_path / "c.toml",
        probe=None,
    )
    assert core.remint_execute is sr.default_remint_execute
    assert core.reminted == {}


# =============================================================================
# default_remint_execute (D17)
# =============================================================================


class FakeRun:
    def __init__(self, returncode=0, stdout="", raises=None):
        self.returncode, self.stdout, self.raises = returncode, stdout, raises
        self.kwargs = None
        self.args = None
        self.handler_during = None

    def __call__(self, args, **kwargs):
        self.args, self.kwargs = args, kwargs
        self.handler_during = signal.getsignal(signal.SIGINT)
        if self.raises is not None:
            raise self.raises
        return subprocess.CompletedProcess(args, self.returncode, stdout=self.stdout)


def test_default_remint_execute_returns_code_and_stdout():
    fake = FakeRun(returncode=3, stdout="export X=y\n")
    code, out = sr.default_remint_execute(["uv", "run", "x"], {"K": "V"}, "/repo", run=fake)
    assert (code, out) == (3, "export X=y\n")
    assert fake.args == ["uv", "run", "x"]
    assert fake.kwargs["stdout"] is subprocess.PIPE
    assert fake.kwargs.get("text") is True
    assert fake.kwargs["cwd"] == "/repo"
    assert fake.kwargs["env"] == {"K": "V"}
    for k in ("stderr", "stdin", "capture_output", "input"):
        assert fake.kwargs.get(k) is None, k


def test_default_remint_execute_ignores_sigint_with_a_python_handler_and_restores_it():
    def prior(signum, frame):  # pragma: no cover - never invoked
        pass

    old = signal.signal(signal.SIGINT, prior)
    try:
        fake = FakeRun(stdout="")
        sr.default_remint_execute(["x"], {}, "/", run=fake)
        assert callable(fake.handler_during)
        assert fake.handler_during not in (prior, signal.SIG_IGN, signal.SIG_DFL)
        assert signal.getsignal(signal.SIGINT) is prior
    finally:
        signal.signal(signal.SIGINT, old)


def test_default_remint_execute_restores_sigint_when_run_raises():
    def prior(signum, frame):  # pragma: no cover
        pass

    old = signal.signal(signal.SIGINT, prior)
    try:
        with pytest.raises(FileNotFoundError):
            sr.default_remint_execute(["x"], {}, "/", run=FakeRun(raises=FileNotFoundError("uv")))
        assert signal.getsignal(signal.SIGINT) is prior
    finally:
        signal.signal(signal.SIGINT, old)


# =============================================================================
# _token_destructive_slots_for (D13 refactor)
# =============================================================================


def test_token_destructive_slots_for_multiuser_m7():
    cfg = make_cfg()
    run = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("7",))
    assert sr._token_destructive_slots_for(run, cfg) == ("google:b",)


def test_token_destructive_slots_for_multiuser_microsoft_m7():
    cfg = make_cfg()
    run = sr.QueuedRun(harness="multiuser-smoke", mode="microsoft", target="dev", levels=("7",))
    assert sr._token_destructive_slots_for(run, cfg) == ("microsoft:b",)


def test_token_destructive_slots_for_safe_levels_is_empty():
    cfg = make_cfg()
    run = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("1",))
    assert sr._token_destructive_slots_for(run, cfg) == ()


def test_token_destructive_slots_for_non_destructive_harness_is_empty():
    run = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")
    assert sr._token_destructive_slots_for(run, make_cfg()) == ()


def test_token_destructive_slots_for_unknown_harness_is_empty():
    run = sr.QueuedRun(harness="no-such-harness", mode="default", target="dev")
    assert sr._token_destructive_slots_for(run, make_cfg()) == ()


def test_token_destructive_slots_for_delegation_names_both_a_slots_and_b():
    run = sr.QueuedRun(harness="delegation-smoke", mode="default", target="dev")
    assert sr._token_destructive_slots_for(run, make_cfg()) == ("google:a-dlg", "google:a", "google:b")


# =============================================================================
# Dead slots (2026-11-12 D4): a destructive run marks the slots it destroyed
# dead in memory; a later run needing one is Blocked "needs re-mint".
# =============================================================================

M7 = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("7",))
M1 = sr.QueuedRun(harness="multiuser-smoke", mode="default", target="dev", levels=("1",))
CONFIG = sr.QueuedRun(harness="config-smoke", mode="default", target="dev")


def dead_core(tmp_path, *, execute=None, remint=None, probe=None):
    env = base_environ(CLOUDFLARE_API_TOKEN="cf", A_EXPECTED_EMAIL="a@example.com",
                       B_EXPECTED_EMAIL="b@example.com")

    def default_execute(argv, env, cwd, line_sink):
        line_sink("  M7: PASS  (0.1s)  ")
        line_sink("TOTAL 1/1")
        return 0
    core = make_core(tmp_path, env, remint or FakeRemint())
    core.execute = execute or default_execute
    if probe is not None:
        core.probe = probe
    return core


def test_a_destructive_run_marks_its_slots_dead_and_stale(tmp_path):
    core = dead_core(tmp_path)
    core.enqueue(M7)
    done = core.run_next()
    assert done.outcome is not None and done.outcome.status == "PASS"
    assert core.dead_slots() == ("google:b",)
    status = core.identity_statuses["google:b"]
    assert status.state == ident.IdentityState.STALE
    assert status.detail == "offboarded by multiuser-smoke"
    assert core.is_dead("google:b") and not core.is_dead("google:a")


def test_a_run_needing_a_dead_slot_is_blocked_needing_its_remint(tmp_path):
    core = dead_core(tmp_path)
    core.enqueue(M7)
    core.run_next()
    core.enqueue(M1)
    core.enqueue(CONFIG)
    blocked = core.run_next()
    assert blocked.outcome is None
    assert blocked.blocked_reason.startswith("needs re-mint: google:b")
    assert "multiuser-smoke" in blocked.blocked_reason
    assert blocked.missing_slots == ("google:b",)
    assert core.run_next().outcome is not None   # config-smoke needs only A: it runs


def test_a_missing_slot_blocked_run_carries_its_missing_slots(tmp_path):
    core = dead_core(tmp_path)
    core.environ.pop("B_BEARER")
    core.rescan()
    core.enqueue(M1)
    blocked = core.run_next()
    assert blocked.outcome is None and blocked.missing_slots == ("google:b",)
    assert "not signed in" in blocked.blocked_reason


def test_the_probe_never_revives_a_dead_slot(tmp_path):
    core = dead_core(tmp_path, probe=lambda url, bearer: ident.ProbeResult(
        status=200, body={"email": "b@example.com"}))
    core.enqueue(M7)
    core.run_next()           # run_next re-probes after the run
    core.probe_all()
    assert core.identity_statuses["google:b"].state == ident.IdentityState.STALE


def test_a_remint_brings_a_dead_slot_back(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    core = dead_core(tmp_path, remint=FakeRemint(stdout=login_stdout("B", url, token("nB"), token("nR"))))
    core.enqueue(M7)
    core.run_next()
    assert core.remint("google:b").ok
    assert not core.is_dead("google:b") and core.dead_slots() == ()
    core.enqueue(M1)
    assert core.run_next().outcome is not None


def test_a_rescan_with_new_tokens_brings_a_dead_slot_back(tmp_path):
    core = dead_core(tmp_path)
    core.enqueue(M7)
    core.run_next()
    core.rescan()                              # same tokens: still dead
    assert core.is_dead("google:b")
    core.environ["B_BEARER"] = token("zB")     # a fresh export (the shell re-minted)
    core.rescan()
    assert not core.is_dead("google:b")


@pytest.mark.parametrize("make_run, why", [
    (lambda: dataclasses.replace(M7, levels=("1",)), "no destructive level"),
])
def test_a_safe_run_kills_nothing(tmp_path, make_run, why):
    core = dead_core(tmp_path)
    core.enqueue(make_run())
    core.run_next()
    assert core.dead_slots() == (), why


def test_a_spawn_failure_kills_nothing(tmp_path):
    def boom(*a, **k):
        raise FileNotFoundError("uv")
    core = dead_core(tmp_path, execute=boom)
    core.enqueue(M7)
    core.run_next()
    assert core.dead_slots() == ()


def test_a_blocked_destructive_run_kills_nothing(tmp_path):
    core = dead_core(tmp_path)
    core.environ.pop("CLOUDFLARE_API_TOKEN")
    core.enqueue(M7)
    assert core.run_next().outcome is None
    assert core.dead_slots() == ()


def test_a_dry_run_kills_nothing(tmp_path, monkeypatch):
    core = dead_core(tmp_path)
    monkeypatch.setattr(reg, "classify_run", lambda *a, **k: reg.RunOutcome("DRY_RUN", (), "dry"))
    core.enqueue(M7)
    core.run_next()
    assert core.dead_slots() == ()


def test_delegation_kills_both_a_slots(tmp_path):
    env = base_environ(CLOUDFLARE_API_TOKEN="cf", A_DLG_BEARER=token("qD"), A_DLG_REFRESH=token("rD"),
                       A_DLG_CLIENT_ID="smoke-cli-delegation")
    core = make_core(tmp_path, env, FakeRemint())
    core.enqueue(sr.QueuedRun(harness="delegation-smoke", mode="default", target="dev"))
    core.run_next()
    assert core.dead_slots() == ("google:a-dlg", "google:a", "google:b")



# =============================================================================
# T3: exit reminder (D18) and main()
# =============================================================================

def test_exit_reminder_is_none_when_nothing_was_reminted():
    assert sr.remint_exit_reminder({}, make_cfg()) is None


def test_exit_reminder_names_each_slot_with_its_recorded_url_and_client():
    cfg = make_cfg(target="dev")
    current_url = reg.TARGETS["dev"].scheduler_url
    minted_url = "https://minted-then.example"  # the target has moved since
    # Recorded, not the current target's (the public tree runs Microsoft on dev).
    ms_url = "https://minted-ms-then.example"
    reminted = {
        "microsoft:b": (ms_url, "smoke-cli"),
        "google:a": (minted_url, "deleg-client"),
        "google:b": (minted_url, "smoke-cli"),
    }
    text = sr.remint_exit_reminder(reminted, cfg)
    assert text is not None
    assert "revoked" in text and "shell" in text
    for slot, (url, client) in reminted.items():
        assert ident.login_command(slot, cfg, url, client) in text
    assert "--client-id deleg-client" in text
    assert text.count("--client-id") == 1
    assert current_url not in text  # the recorded URL, never the current target
    lines = text.splitlines()
    order = [next(i for i, ln in enumerate(lines) if ln.lstrip().startswith(s))
             for s in ("google:a", "google:b", "microsoft:b")]
    assert order == sorted(order)


def test_exit_reminder_prints_no_token(tmp_path):
    url = reg.TARGETS["dev"].scheduler_url
    sentinel = token("Zq")
    fake = FakeRemint(stdout=login_stdout("B", url, sentinel, token("Zr")))
    core = make_core(tmp_path, base_environ(), fake)
    assert core.remint("google:b").ok
    text = sr.remint_exit_reminder(core.reminted, core.cfg)
    assert text is not None
    assert sentinel not in text and token("Zr") not in text
    for v in core.environ.values():
        if v and len(v) >= 20 and v.isalnum():
            assert v not in text


class FakeApp:
    def __init__(self, events, reminted, cfg, raises=None):
        self.events, self.raises = events, raises
        self.core = type("C", (), {"reminted": reminted, "cfg": cfg})()

    def run(self):
        self.events.append("run")
        if self.raises is not None:
            raise self.raises


class RecordingStderr:
    def __init__(self, events):
        self.events, self.text = events, ""

    def write(self, s):
        self.events.append("stderr")
        self.text += s
        return len(s)

    def flush(self):
        pass


def _main_with(events, app):
    err = RecordingStderr(events)
    sr.main(app_factory=lambda: app, stderr=err, reset=lambda: events.append("reset"))
    return err


def test_main_prints_the_reminder_after_the_terminal_reset():
    events: list[str] = []
    url = reg.TARGETS["dev"].scheduler_url
    app = FakeApp(events, {"google:b": (url, "smoke-cli")}, make_cfg())
    err = _main_with(events, app)
    assert events[:2] == ["run", "reset"]
    assert set(events[2:]) == {"stderr"} and len(events) > 2
    assert ident.login_command("google:b", make_cfg(), url) in err.text


def test_main_prints_nothing_when_nothing_was_reminted():
    events: list[str] = []
    err = _main_with(events, FakeApp(events, {}, make_cfg()))
    assert events == ["run", "reset"]
    assert err.text == ""


def test_main_still_reminds_when_the_app_run_raises():
    events: list[str] = []
    url = reg.TARGETS["dev"].scheduler_url
    app = FakeApp(events, {"google:b": (url, "smoke-cli")}, make_cfg(),
                  raises=RuntimeError("boom"))
    err = RecordingStderr(events)
    with pytest.raises(RuntimeError, match="boom"):
        sr.main(app_factory=lambda: app, stderr=err, reset=lambda: events.append("reset"))
    assert events[:2] == ["run", "reset"]
    assert ident.login_command("google:b", make_cfg(), url) in err.text


def test_main_reads_reminted_at_exit_not_at_start():
    """A re-mint happens DURING app.run, so main must read core.reminted
    after the run, not snapshot it before."""
    events: list[str] = []
    url = reg.TARGETS["dev"].scheduler_url
    app = FakeApp(events, {}, make_cfg())
    real_run = app.run

    def run_and_remint():
        real_run()
        app.core.reminted["google:b"] = (url, "smoke-cli")

    app.run = run_and_remint
    err = _main_with(events, app)
    assert "google:b" in err.text


if __name__ == "__main__":
    sys.exit(pytest.main([__file__]))
