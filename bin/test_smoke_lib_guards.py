# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27", "python-dateutil>=2.9", "rich>=13.7"]
# ///
"""Guards for bin/_smoke_lib.py's prod-safety primitives, and (D4-D7) for
bin/ms-smoke.py's env-derivation and gate-probe classification.

D1 (R#14): _smoke_lib.py used to define `assert_dev_url` TWICE — once near
the top keyed on DEV_HOST/PROD_HOST, and again lower down (shadowing the
first) keyed on _DEV_HOST/_PROD_HOST, and the shadowing copy's narrower
allow-list refused smoke hosts bin/ms-smoke.py (a dedicated Microsoft-only
harness, not a `--provider` flag) is documented to run against. Fixed to a
single definition whose allow-list is the one _SMOKE_HOSTS constant sitting
next to SMOKE_DB_IDS.

D2 (R#15): bin/reset-smoke-env.py's poll wipe built `DevD1(repo_root=...)`
with no env, so it always hit the `dev` wrangler env's D1 binding regardless
of which D1_DATABASE_ID was actually targeted — a run against another smoke
env would wipe polls from scheduler-dev and leave its own D1 untouched/dirty.
Fixed to derive env_name from the db id (the env that owns it, else "dev").
An explicit SMOKE_WRANGLER_ENV is honoured only when it is a smoke env that
owns the db id; anything else is refused (INF-02, bin/test_smoke_env_retarget.py).

D3: `DoneMarking.for_provider` applied SMOKE_DONE_COLOR_ID verbatim
regardless of provider, so a stale Google value (e.g. "11") left over in the
shell from a Google run would silently pass through on a later
`--provider microsoft` run and break done-marking with a misleading error
far from the actual cause. For provider "microsoft", an override that is
neither the Optical Done category nor "" (clear) is now ignored — with a
one-line stderr warning — and the provider default is used instead; a valid
override (the category name, or "") still applies.

D4: `GraphCalendarClient._PREFER` (bin/_smoke_lib.py) was missing
`IdType="ImmutableId"` — the worker's own Graph client always sends it
(microsoft-calendar-provider.ts PREFER), since default Graph event ids can
change when an event moves folders; the harness's recorded ids need the
same immutability guarantee the worker relies on.

D5: bin/ms-smoke.py's `step1_gate_probe` only explicitly handled
`err == "unknown_provider"` (gate closed -> fail); every other outcome,
INCLUDING a 400 response whose body doesn't parse as JSON or carries no
"error" key, fell through to the bottom and was reported as "gate open,
pass" — an unjustified inference. Reclassified: unknown_provider -> fail
(unchanged); a different, parseable 400 error -> pass (per the route's own
check order, reaching client/redirect_uri validation proves the provider
gate already passed); an unparseable/keyless 400 body -> fail, showing the
raw body (ambiguous, not evidence the gate is open); any non-400 status
(302 to Microsoft, chooser HTML, etc.) -> pass (unchanged).
(Superseded by the smoke-assertion audit MS-7; the D5 and D6 tests now
live in bin/test_ms_smoke.py.)

D6: `main()` parsed `--url`/`--client-id` but never passed them to
`MsEnv.from_environ(levels)`, which read `SCHEDULER_URL`/`SCHEDULER_CLIENT_ID`
straight from `os.environ` — so the documented CLI flags were silently
ignored for both fields. `from_environ` now takes optional `url`/`client_id`
overrides (CLI wins over env, matching argparse's own env-default
behaviour for these two flags).

D7: `run_live`'s per-level dispatch for "5" and "6" carried `_skip` branches
for `d1 is None` / `not env.ms2_attendee_email` that can no longer trigger —
`MsEnv.from_environ` already `SystemExit`s during startup if level "5" is
requested without `D1_DATABASE_ID`, or level "6" without
`MS2_ATTENDEE_EMAIL`, using the SAME `levels` list `run_live` dispatches
over. Removed the dead branches (no new test: nothing exercises them).

D8 (adversarial review fix round): M1 corrects an inverted precondition in
D5's own fix — worker/src/auth/oauth-provider.ts actually checks
client_id/redirect_uri BEFORE the provider gate, so only unknown_provider
is evidence of anything; every other 400 now fails, showing the error,
instead of being read as "gate open". M2 adds a shared
`_smoke_lib.d1_for_db_id` helper (the db id's own env > "dev"; an explicit
SMOKE_WRANGLER_ENV must agree with it, INF-02) and fixes ms-smoke.py's run_live, which had the SAME
unparameterised-DevD1 bug D2 fixed only in reset-smoke-env.py. M3 makes
GraphCalendarClient send its Prefer (IdType=ImmutableId) header on every
request, not just the two GETs — create_event/move_event/set_categories/
delete_event previously went out with no Prefer at all, so a created
event's id could be the mutable one. M4 adds the assert_dev_url call
reset-smoke-env.py's main() was missing entirely. m1 refuses PROD's own
workers.dev subdomain (worker name "weekly-scheduling-assistant") under the
*.workers.dev allow-list. m2 deletes the now-fully-unused DEV_HOST/
PROD_HOST public pair. m3 was investigated and is NOT a bug: ms-smoke.py's
local GraphClient already overrides list_events to return raw (un-
normalised) events specifically so "subject" reads correctly — a lock-in
regression test was added, no code changed. m4 drops the dead ""-override
case from D3's microsoft guard (unreachable — an empty override already
reads as unset earlier in for_provider) and reframes the test that
exercised it. m5 adds `assert_env_consistent(url, db_id)` (each smoke host
<-> its own db; *.workers.dev hosts skip it) at both harnesses' startup. n3
corrects D1's rationale text, which wrongly implied meeting-smoke.py has a
--provider flag — it doesn't; ms-smoke.py is the actual beneficiary of the
allow-list fix.
"""
from __future__ import annotations

import ast
import base64
import importlib.util
import json
import pathlib
import socket
import sys

import pytest

BIN = pathlib.Path(__file__).parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


lib = _load("smoke_lib_guards_test_lib", "_smoke_lib.py")
ms_smoke = _load("ms_smoke_guards_test", "ms-smoke.py")


# =============================================================================
# The smoke-env registry — which D1s/hosts a harness may touch
# =============================================================================

EXPECTED_SMOKE_DB_IDS = {lib.DEV_DB_ID}
EXPECTED_MS_CONSTANTS: set[str] = set()


def test_smoke_db_ids():
    assert lib.SMOKE_DB_IDS == EXPECTED_SMOKE_DB_IDS
    assert lib.PROD_DB_ID not in lib.SMOKE_DB_IDS


def test_ms_constants():
    # Publicly the smoke envs are dev alone: no MS_* constants at all.
    assert {n for n in vars(lib) if n.startswith("MS_")} == EXPECTED_MS_CONSTANTS


def test_assert_dev_db_allows_every_smoke_db_and_refuses_prod():
    for db_id in EXPECTED_SMOKE_DB_IDS:
        lib.assert_dev_db(db_id)  # no raise
    with pytest.raises(SystemExit):
        lib.assert_dev_db(lib.PROD_DB_ID)
    with pytest.raises(SystemExit):
        lib.assert_dev_db("not-a-smoke-db")


# =============================================================================
# D1 — single assert_dev_url definition, every smoke host allow-listed
# =============================================================================

def test_smoke_lib_defines_assert_dev_url_exactly_once():
    """The old file had two `def assert_dev_url` — the second silently shadowed
    the first. Parse the source with ast and assert there is exactly one, so a
    future edit can't reintroduce the shadowing bug undetected."""
    tree = ast.parse((BIN / "_smoke_lib.py").read_text())
    names = [
        node.name for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef) and node.name == "assert_dev_url"
    ]
    assert names == ["assert_dev_url"], (
        f"expected exactly one assert_dev_url def, found {len(names)}"
    )


def test_assert_dev_url_allows_dev_custom_domain():
    lib.assert_dev_url("https://scheduler-dev.example.com")  # no raise


def test_assert_dev_url_allows_workers_dev():
    lib.assert_dev_url("https://weekly-scheduling-assistant-dev.someacct.workers.dev")  # no raise




def test_assert_dev_url_refuses_prod():
    with pytest.raises(SystemExit):
        lib.assert_dev_url("https://scheduler.example.com")


def test_assert_dev_url_refuses_unknown_host():
    with pytest.raises(SystemExit):
        lib.assert_dev_url("https://example.com")


# =============================================================================
# D8/m1 — the blanket *.workers.dev allow-list must not admit PROD's own
# workers.dev subdomain if it's ever live (worker name "weekly-scheduling-
# assistant", per worker/wrangler.toml top-level `name`)
# =============================================================================

def test_assert_dev_url_refuses_prod_workers_dev_subdomain():
    with pytest.raises(SystemExit):
        lib.assert_dev_url("https://weekly-scheduling-assistant.someacct.workers.dev")


def test_assert_dev_url_still_allows_smoke_workers_dev_subdomains():
    # Sanity: the refusal is scoped to the EXACT prod worker name as the
    # first label, not to "*workers.dev" broadly — the smoke envs' own
    # workers.dev subdomains (different, suffixed worker names) stay allowed.
    lib.assert_dev_url("https://weekly-scheduling-assistant-dev.someacct.workers.dev")


# =============================================================================
# O13 — bin/_env_hosts.py (the operator CLI's per-env table) agrees with the
# smoke guards' hosts, and a non-smoke env in it stays refused by the guard
# =============================================================================

env_hosts = _load("env_hosts_smoke_guard_test", "_env_hosts.py")


def test_env_hosts_agree_with_smoke_lib_hosts():
    assert env_hosts.ENV_HOSTS["dev"] == lib._DEV_HOST
    assert env_hosts.ENV_HOSTS["prod"] == lib._PROD_HOST




# =============================================================================
# D8/m2 — _smoke_lib.py defines the dev/prod host constants exactly once
# (only the underscore-prefixed pair; the old duplicate public DEV_HOST/
# PROD_HOST pair — dead since only the underscore pair was ever read — is
# gone entirely)
# =============================================================================

def test_smoke_lib_defines_host_constants_exactly_once():
    tree = ast.parse((BIN / "_smoke_lib.py").read_text())
    assigned_names = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    assigned_names.append(target.id)
    assert assigned_names.count("_DEV_HOST") == 1
    assert assigned_names.count("_PROD_HOST") == 1
    assert "DEV_HOST" not in assigned_names
    assert "PROD_HOST" not in assigned_names


# =============================================================================
# D2 — reset-smoke-env.py's poll wipe derives env_name from the db id
# =============================================================================

reset_env = _load("reset_smoke_env_guards_test", "reset-smoke-env.py")


class _RecorderDevD1:
    """Stand-in for _smoke_lib.DevD1 that records its constructor args instead
    of shelling out to wrangler. `env_name` mirrors the real dataclass field
    (default_factory reading SMOKE_WRANGLER_ENV), but the test always passes
    it explicitly so the default never fires."""

    last_kwargs: dict | None = None

    def __init__(self, **kwargs):
        type(self).last_kwargs = kwargs

    def query(self, sql: str) -> list[dict]:
        return []

    def execute(self, sql: str) -> None:
        pass




def test_wipe_harness_polls_derives_dev_env_from_dev_db_id(monkeypatch):
    # D8/M2: wipe_harness_polls now routes through the shared
    # _smoke_lib.d1_for_db_id helper, which calls DevD1 inside ITS OWN
    # module namespace — patch it there, not the (now-unused for this path)
    # `reset_env.DevD1` alias.
    monkeypatch.setattr(reset_env._smoke_lib, "DevD1", _RecorderDevD1)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    _RecorderDevD1.last_kwargs = None

    reset_env.wipe_harness_polls(
        db_id=reset_env._smoke_lib.DEV_DB_ID,
        repo_root=pathlib.Path("/tmp/does-not-matter"),
        dry_run=False,
    )

    assert _RecorderDevD1.last_kwargs is not None
    assert _RecorderDevD1.last_kwargs.get("env_name") == "dev"


def test_wipe_harness_polls_explicit_env_must_be_a_smoke_env_that_owns_the_id(monkeypatch):
    # D8/M2: wipe_harness_polls now routes through the shared
    # _smoke_lib.d1_for_db_id helper, which calls DevD1 inside ITS OWN
    # module namespace — patch it there, not the (now-unused for this path)
    # `reset_env.DevD1` alias. INF-02: an explicit env that is not a smoke
    # env is refused before any DevD1 is built; one that owns the id is used.
    monkeypatch.setattr(reset_env._smoke_lib, "DevD1", _RecorderDevD1)
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "custom-env")
    _RecorderDevD1.last_kwargs = None

    with pytest.raises(SystemExit):
        reset_env.wipe_harness_polls(
            db_id=reset_env._smoke_lib.DEV_DB_ID,
            repo_root=pathlib.Path("/tmp/does-not-matter"),
            dry_run=False,
        )
    assert _RecorderDevD1.last_kwargs is None

    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "dev")
    reset_env.wipe_harness_polls(
        db_id=reset_env._smoke_lib.DEV_DB_ID,
        repo_root=pathlib.Path("/tmp/does-not-matter"),
        dry_run=False,
    )
    assert _RecorderDevD1.last_kwargs is not None
    assert _RecorderDevD1.last_kwargs.get("env_name") == "dev"


# =============================================================================
# D3 — DoneMarking.for_provider ignores a nonsensical SMOKE_DONE_COLOR_ID on
# the microsoft provider, with a warning, rather than passing it through
# =============================================================================

def test_done_marking_microsoft_ignores_stale_google_override_with_warning(monkeypatch, capsys):
    # A Google colorId like "11" left in the shell must not silently pass
    # through to a Microsoft run: it isn't the Optical Done category and
    # isn't "", so it's meaningless on Graph (see GraphCalendarClient.recolor_
    # event, which would otherwise raise a confusing ValueError far from the
    # real cause — a stale env var).
    monkeypatch.setenv("SMOKE_DONE_COLOR_ID", "11")
    m = lib.DoneMarking.for_provider("microsoft")
    assert (m.done, m.undone) == (lib.OPTICAL_DONE_CATEGORY, "")
    err = capsys.readouterr().err
    assert "SMOKE_DONE_COLOR_ID" in err and "11" in err


def test_done_marking_microsoft_accepts_valid_category_override(monkeypatch, capsys):
    # D8/m4: the ONLY value that means anything on Graph as a non-empty
    # override is the Optical Done category itself (a no-op override, but
    # must not warn). "" is NOT a second valid value here — an empty
    # SMOKE_DONE_COLOR_ID reads as unset via `if not override: return base`
    # earlier in for_provider, so it can never reach this guard at all; see
    # test_done_marking_empty_string_override_reads_as_unset below, which
    # tests THAT short-circuit instead of a (dead) "valid override" path.
    monkeypatch.setenv("SMOKE_DONE_COLOR_ID", lib.OPTICAL_DONE_CATEGORY)
    m = lib.DoneMarking.for_provider("microsoft")
    assert (m.done, m.undone) == (lib.OPTICAL_DONE_CATEGORY, "")
    assert capsys.readouterr().err == ""


def test_done_marking_empty_string_override_reads_as_unset(monkeypatch, capsys):
    # D8/m4: previously named ..._accepts_empty_string_override and framed as
    # exercising the microsoft-guard's "" acceptance — but "" is unreachable
    # there (an empty env var IS "not override", so for_provider returns
    # `base` before the guard runs at all). Renamed/reframed to test the
    # actual, reachable behaviour: empty reads as unset, no warning either.
    monkeypatch.setenv("SMOKE_DONE_COLOR_ID", "")
    m = lib.DoneMarking.for_provider("microsoft")
    assert m.done == lib.OPTICAL_DONE_CATEGORY
    assert capsys.readouterr().err == ""


def test_done_marking_google_override_unaffected_by_microsoft_guard(monkeypatch, capsys):
    # The google branch must keep accepting any override verbatim — the new
    # validation is microsoft-only.
    monkeypatch.setenv("SMOKE_DONE_COLOR_ID", "7")
    g = lib.DoneMarking.for_provider("google")
    assert (g.done, g.undone) == ("7", "5")
    assert capsys.readouterr().err == ""


# =============================================================================
# D4 — GraphCalendarClient's Prefer header carries IdType="ImmutableId"
# =============================================================================

def test_graph_calendar_client_prefer_requests_immutable_ids():
    # Default Graph event ids can change when an event moves folders (e.g. a
    # delete-to-Deleted-Items then restore); IdType="ImmutableId" pins the id
    # the harness records so a later GET/PATCH by that id keeps resolving.
    # worker/src/providers/microsoft-calendar-provider.ts's own Graph client
    # always sends this — the harness needs the same guarantee.
    assert 'IdType="ImmutableId"' in lib.GraphCalendarClient._PREFER
    # The existing UTC-timezone preference (relied on by _graph_instant) must
    # still be present alongside it.
    assert 'outlook.timezone="UTC"' in lib.GraphCalendarClient._PREFER


# =============================================================================
# D8/M2 — a single _smoke_lib.d1_for_db_id(db_id, repo_root) helper, used by
# BOTH reset-smoke-env.py's poll wipe and ms-smoke.py's run_live — the D2 fix
# only patched reset-smoke-env.py; ms-smoke.py's own DevD1(repo_root=...)
# construction (step 5, users.done_color_id seeding) had the identical bug.
# =============================================================================



def test_d1_for_db_id_unknown_db_falls_back_to_dev(monkeypatch):
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.setattr(lib, "DevD1", _RecorderDevD1)
    _RecorderDevD1.last_kwargs = None
    lib.d1_for_db_id("not-a-smoke-db", pathlib.Path("/tmp/repo"))
    assert _RecorderDevD1.last_kwargs.get("env_name") == "dev"


def test_d1_for_db_id_dev(monkeypatch):
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.setattr(lib, "DevD1", _RecorderDevD1)
    _RecorderDevD1.last_kwargs = None
    lib.d1_for_db_id(lib.DEV_DB_ID, pathlib.Path("/tmp/repo"))
    assert _RecorderDevD1.last_kwargs.get("env_name") == "dev"


def test_d1_for_db_id_explicit_env_must_be_a_smoke_env_that_owns_the_id(monkeypatch):
    # INF-02: the explicit env still wins when it is consistent; otherwise
    # it is refused (never silently replaced by the id's owner).
    monkeypatch.setattr(lib, "DevD1", _RecorderDevD1)
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "custom-env")
    _RecorderDevD1.last_kwargs = None
    with pytest.raises(SystemExit):
        lib.d1_for_db_id(lib.DEV_DB_ID, pathlib.Path("/tmp/repo"))
    assert _RecorderDevD1.last_kwargs is None
    monkeypatch.setenv("SMOKE_WRANGLER_ENV", "dev")
    lib.d1_for_db_id(lib.DEV_DB_ID, pathlib.Path("/tmp/repo"))
    assert _RecorderDevD1.last_kwargs.get("env_name") == "dev"


def test_reset_smoke_env_wipe_polls_uses_shared_helper(monkeypatch):
    # Call site 1/2: reset-smoke-env.py must route through the shared helper
    # rather than re-deriving env_name itself (the D2 fix's own logic, now
    # centralised so it can't drift out of sync between call sites).
    calls = []

    def fake_helper(db_id, repo_root):
        calls.append((db_id, repo_root))
        return _RecorderDevD1(repo_root=repo_root, env_name="dev")

    monkeypatch.setattr(reset_env._smoke_lib, "d1_for_db_id", fake_helper)
    reset_env.wipe_harness_polls(
        db_id=reset_env._smoke_lib.DEV_DB_ID,
        repo_root=pathlib.Path("/tmp/does-not-matter"),
        dry_run=False,
    )
    assert calls == [(reset_env._smoke_lib.DEV_DB_ID, pathlib.Path("/tmp/does-not-matter"))]


class _FakeSchedGraphForRunLive:
    """Stand-in for both SchedulerClient and GraphClient in a run_live() smoke
    test — run_live only needs .request()/.close() from the first and
    .close() from the second before dispatching any level."""

    def __init__(self, *args, **kwargs):
        pass

    def request(self, method, path, **kwargs):
        class _R:
            def raise_for_status(self):
                pass

            def json(self):
                return {"email": "smoke@example.com"}

        return _R()

    def close(self):
        pass


def test_run_live_constructs_d1_via_shared_helper(monkeypatch):
    # Call site 2/2: ms-smoke.py's run_live must route through the shared
    # helper too (it once built an unparameterised DevD1(repo_root=...), so
    # step 5's done-category seeding could land in the wrong env's D1).
    calls = []

    def fake_helper(db_id, repo_root):
        calls.append(db_id)
        return _RecorderDevD1(repo_root=repo_root, env_name="dev")

    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.setattr(ms_smoke, "SchedulerClient", _FakeSchedGraphForRunLive)
    monkeypatch.setattr(ms_smoke, "GraphClient", _FakeSchedGraphForRunLive)
    monkeypatch.setattr(ms_smoke._smoke_lib, "d1_for_db_id", fake_helper)

    env = ms_smoke.MsEnv(
        scheduler_url="https://scheduler-dev.example.com",
        scheduler_bearer="b", scheduler_refresh_token="r",
        expected_test_account="smoke@example.com",
        d1_database_id=ms_smoke._smoke_lib.DEV_DB_ID,
    )
    console = ms_smoke.Console(stderr=True)
    ms_smoke.run_live(env, [], console)  # no levels: exercises only the setup path

    assert calls == [ms_smoke._smoke_lib.DEV_DB_ID]




# =============================================================================
# D8/M3 — GraphCalendarClient sends the Prefer header on EVERY request, not
# just the two GETs. create_event previously returned a MUTABLE Graph id
# while the harness (and the worker) compare against an IMMUTABLE one
# elsewhere, so e.g. ms-smoke step 6's find_meeting_task_id / the harness's
# own event-sweep keep-set could never match the id it just created.
# =============================================================================

class _FakeTokenScheduler:
    def request(self, method, path, **kwargs):
        class _R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {"access_token": "tok-123"}

        return _R()


class _RecordingGraphHttpClient:
    def __init__(self):
        self.calls = []

    def request(self, method, url, headers=None, **kwargs):
        self.calls.append({"method": method, "url": url, "headers": dict(headers or {})})

        class _R:
            status_code = 201

            def raise_for_status(self):
                pass

            def json(self):
                return {"id": "evt-created"}

        return _R()


def _graph_client_with_recorder():
    client = lib.GraphCalendarClient(_FakeTokenScheduler())
    recorder = _RecordingGraphHttpClient()
    client._client = recorder
    return client, recorder


def test_graph_create_event_sends_prefer_header():
    client, recorder = _graph_client_with_recorder()
    client.create_event("Test", "2026-07-06T09:00:00+00:00", "2026-07-06T10:00:00+00:00")
    assert recorder.calls
    assert recorder.calls[-1]["headers"].get("Prefer") == lib.GraphCalendarClient._PREFER


def test_graph_move_event_sends_prefer_header():
    client, recorder = _graph_client_with_recorder()
    client.move_event("evt1", "2026-07-06T09:00:00+00:00", "2026-07-06T10:00:00+00:00")
    assert recorder.calls[-1]["headers"].get("Prefer") == lib.GraphCalendarClient._PREFER


def test_graph_set_categories_sends_prefer_header():
    client, recorder = _graph_client_with_recorder()
    client.set_categories("evt1", [lib.OPTICAL_DONE_CATEGORY])
    assert recorder.calls[-1]["headers"].get("Prefer") == lib.GraphCalendarClient._PREFER


def test_graph_delete_event_sends_prefer_header():
    client, recorder = _graph_client_with_recorder()
    client.delete_event("evt1")
    assert recorder.calls[-1]["headers"].get("Prefer") == lib.GraphCalendarClient._PREFER


# =============================================================================
# D8/m3 (investigated, not a bug) — sweep_ms_smoke_events reads ev["subject"].
# ms-smoke.py's local GraphClient OVERRIDES list_events to return
# list_events_raw (raw Graph dicts, native "subject" field) specifically so
# this file can inspect un-normalised events — normalize_graph_event's
# "summary" translation never runs in this path. Empirically confirmed
# (uv run against a stub graph client) the sweep already matches and deletes
# correctly. No code change; this test locks the (already-correct) behaviour
# in so a future refactor of GraphClient.list_events can't silently regress
# it back to the base class's normalised shape.
# =============================================================================

class _StubGraphForSweep:
    def __init__(self, events):
        self._events = events
        self.deleted: list[str] = []

    def list_events(self, time_min, time_max):
        return self._events

    def delete_event(self, event_id):
        self.deleted.append(event_id)


def test_sweep_ms_smoke_events_matches_raw_subject_field():
    from datetime import date
    stub = _StubGraphForSweep([
        {"id": "keep1", "subject": "Some other meeting"},
        {"id": "del1", "subject": f"{ms_smoke._MS_EVENT_PREFIX} chunk"},
    ])
    ms_smoke.sweep_ms_smoke_events(stub, date(2026, 7, 6))
    assert stub.deleted == ["del1"]


# =============================================================================
# D8/M4 — reset-smoke-env.py's main() never called assert_dev_url; it built
# a SchedulerClient straight from the (unchecked) SCHEDULER_URL env var, so
# --clear-all against a mistyped/prod URL had no guard at all (unlike every
# other harness's main()).
# =============================================================================

def test_reset_smoke_env_main_calls_assert_dev_url(monkeypatch):
    # main() previously never called assert_dev_url at all, so --clear-all
    # against a mistyped/prod SCHEDULER_URL had no guard. Spy on
    # assert_dev_url and make it raise (mirroring its real prod-refusal
    # behaviour) to prove main() calls it — and calls it with the actual
    # SCHEDULER_URL — BEFORE constructing a SchedulerClient, decoupled from
    # SCHEDULER_BEARER/SCHEDULER_REFRESH_TOKEN/etc, which are module-level
    # constants captured once at import time and can't be monkeypatched via
    # os.environ after the fact.
    monkeypatch.setattr(sys, "argv", ["reset-smoke-env.py"])
    calls: list[str] = []

    def fake_assert_dev_url(url: str) -> None:
        calls.append(url)
        raise SystemExit("REFUSING TO RUN: stopped by test spy")

    monkeypatch.setattr(reset_env, "assert_dev_url", fake_assert_dev_url)
    monkeypatch.setattr(reset_env, "SCHEDULER_URL", "https://scheduler.example.com")
    monkeypatch.setenv("SCHEDULER_URL", "https://scheduler.example.com")
    monkeypatch.setenv("EXPECTED_TEST_ACCOUNT", "smoke@example.com")
    monkeypatch.setenv("SCHEDULER_BEARER", "bearer-token")
    monkeypatch.setenv("SCHEDULER_REFRESH_TOKEN", "refresh-token")

    with pytest.raises(SystemExit):
        reset_env.main()
    assert calls == ["https://scheduler.example.com"]


# =============================================================================
# D8/m5 — assert_env_consistent(url, db_id) cross-checks SCHEDULER_URL and
# D1_DATABASE_ID name the SAME env, so a mismatched pair (one env's URL with
# another db id) can't quietly read/write the wrong database.
# =============================================================================

def test_assert_env_consistent_dev_host_with_dev_db_ok():
    lib.assert_env_consistent("https://scheduler-dev.example.com", lib.DEV_DB_ID)  # no raise


def test_assert_env_consistent_dev_host_with_other_db_refused():
    with pytest.raises(SystemExit):
        lib.assert_env_consistent("https://scheduler-dev.example.com", "some-other-db")


def test_assert_env_consistent_skips_workers_dev_hosts():
    # *.workers.dev serves every smoke worker — the host alone can't
    # disambiguate, so this check steps aside there (assert_dev_url/
    # assert_dev_db already independently allow-list only known-safe values).
    lib.assert_env_consistent("https://weekly-scheduling-assistant-dev.acct.workers.dev", "some-other-db")


def test_assert_env_consistent_skips_when_db_id_is_none():
    lib.assert_env_consistent("https://scheduler-dev.example.com", None)  # no raise


def test_assert_url_matches_env_dev():
    lib.assert_url_matches_env("https://scheduler-dev.example.com", "dev")  # no raise
    with pytest.raises(SystemExit):
        lib.assert_url_matches_env("https://scheduler-dev.example.com", "other")
    lib.assert_url_matches_env("https://weekly-scheduling-assistant-dev.acct.workers.dev", "other")




# =============================================================================
# rsvp_invite — PATCH-request mechanics (moved from bin/test_booking_smoke_
# turnstile.py, 2026-09-17 review round 3: booking-smoke.py's own production
# code no longer calls rsvp_invite directly — see rsvp_as_attendee below and
# bin/booking-smoke.py's _decline_invite/_accept_invite — so these tests
# belong against the shared primitive itself, not a booking-smoke.py binding
# that no longer exists.
# =============================================================================


class _FakeGetResponse:
    def __init__(self, status_code: int, body: dict | None = None):
        self.status_code = status_code
        self._body = body or {}
        self.text = str(self._body)

    def json(self):
        return self._body


class _FakePatchResponse:
    def __init__(self, status_code: int = 200):
        self.status_code = status_code

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _FakeCalendarClient:
    """Minimal stand-in for _smoke_lib.CalendarClient — only the surface
    rsvp_invite touches (BASE, _calendar_id, _authed). No network."""

    BASE = "https://www.googleapis.com/calendar/v3"

    def __init__(self, get_sequence: list):
        self._calendar_id = "primary"
        self._get_sequence = list(get_sequence)
        self.patch_calls: list[dict] = []

    def _authed(self, method: str, url: str, **kwargs):
        if method == "GET":
            return self._get_sequence.pop(0)
        if method == "PATCH":
            self.patch_calls.append({"url": url, "params": kwargs.get("params"), "json": kwargs.get("json")})
            return _FakePatchResponse()
        raise AssertionError(f"unexpected method {method!r}")


def test_rsvp_invite_declined_pins_the_patch_request_shape():
    attendees = [
        {"email": "owner@x", "organizer": True, "self": True, "responseStatus": "accepted"},
        {"email": "attendee@x", "responseStatus": "needsAction"},
    ]
    cal = _FakeCalendarClient(get_sequence=[_FakeGetResponse(200, {"attendees": attendees})])

    lib.rsvp_invite(cal, "evt-123", "attendee@x", "declined")

    assert len(cal.patch_calls) == 1
    call = cal.patch_calls[0]
    assert call["url"] == f"{_FakeCalendarClient.BASE}/calendars/primary/events/evt-123"
    # sendUpdates='none': no Google email — this harness is exercising the
    # worker's own detection/notification paths, not Google's RSVP mail.
    assert call["params"] == {"sendUpdates": "none"}
    patched = {a["email"]: a for a in call["json"]["attendees"]}
    assert patched["attendee@x"]["responseStatus"] == "declined"
    # Other attendees (here, the organiser's own self=True entry) are
    # preserved verbatim — only the named self_email's entry changes.
    assert patched["owner@x"]["responseStatus"] == "accepted"


def test_rsvp_invite_polls_past_a_404_before_the_invite_propagates(monkeypatch):
    # 404 = the invited copy hasn't landed on the attendee's calendar yet
    # (see rsvp_invite's docstring in bin/_smoke_lib.py) — confirms the
    # polling behaviour survives the response='declined' generalisation,
    # not just the response='accepted' path meeting-smoke's self-test covers.
    monkeypatch.setattr(lib.time, "sleep", lambda seconds: None)
    attendees = [{"email": "attendee@x", "responseStatus": "needsAction"}]
    cal = _FakeCalendarClient(get_sequence=[
        _FakeGetResponse(404),
        _FakeGetResponse(200, {"attendees": attendees}),
    ])

    lib.rsvp_invite(cal, "evt-123", "attendee@x", "declined")

    assert len(cal.patch_calls) == 1
    assert cal.patch_calls[0]["json"]["attendees"][0]["responseStatus"] == "declined"


# -- rsvp_invite PATCH failures (2026-11-12: meeting-find S8 lost Google's
# 403 reason to a bare raise_for_status) ------------------------------------

class _FakePatchWithBody:
    def __init__(self, status_code: int, text: str = ""):
        self.status_code = status_code
        self.text = text

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _PatchSequenceCalendar(_FakeCalendarClient):
    def __init__(self, get_body: dict, patch_sequence: list):
        super().__init__(get_sequence=[])
        self._get_body = get_body
        self._patch_sequence = list(patch_sequence)

    def _authed(self, method: str, url: str, **kwargs):
        if method == "GET":
            return _FakeGetResponse(200, self._get_body)
        if method == "PATCH":
            self.patch_calls.append({"url": url, "params": kwargs.get("params"), "json": kwargs.get("json")})
            return self._patch_sequence.pop(0)
        raise AssertionError(f"unexpected method {method!r}")


_RSVP_GET = {"attendees": [{"email": "attendee@x", "responseStatus": "needsAction"}]}
_FORBIDDEN = '{"error":{"code":403,"errors":[{"reason":"forbiddenForNonOrganizer"}]}}'
_RATE = '{"error":{"code":403,"errors":[{"reason":"rateLimitExceeded"}]}}'


def test_rsvp_invite_patch_failure_names_googles_status_and_reason(monkeypatch):
    monkeypatch.setattr(lib.time, "sleep", lambda seconds: None)
    cal = _PatchSequenceCalendar(_RSVP_GET, [_FakePatchWithBody(403, _FORBIDDEN)])
    with pytest.raises(AssertionError) as e:
        lib.rsvp_invite(cal, "evt-123", "attendee@x", "accepted")
    assert "403" in str(e.value) and "forbiddenForNonOrganizer" in str(e.value)
    assert len(cal.patch_calls) == 1  # a non-rate-limit 403 fails fast


def test_rsvp_invite_retries_a_rate_limited_patch(monkeypatch):
    monkeypatch.setattr(lib.time, "sleep", lambda seconds: None)
    cal = _PatchSequenceCalendar(_RSVP_GET, [
        _FakePatchWithBody(403, _RATE), _FakePatchWithBody(429, "slow down"), _FakePatchWithBody(200, "{}"),
    ])
    lib.rsvp_invite(cal, "evt-123", "attendee@x", "accepted")
    assert len(cal.patch_calls) == 3


def test_rsvp_invite_gives_up_on_a_persistent_rate_limit_with_the_reason(monkeypatch):
    monkeypatch.setattr(lib.time, "sleep", lambda seconds: None)
    clock = iter(range(0, 10_000, 5))
    monkeypatch.setattr(lib.time, "monotonic", lambda: next(clock))
    cal = _PatchSequenceCalendar(_RSVP_GET, [_FakePatchWithBody(403, _RATE)] * 200)
    with pytest.raises(AssertionError) as e:
        lib.rsvp_invite(cal, "evt-123", "attendee@x", "accepted", timeout=30.0)
    assert "rateLimitExceeded" in str(e.value)


# -- RefreshRejected: a revoked refresh token is a clean "re-mint" exit ------

class _RefreshResp:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = str(body)

    def raise_for_status(self):
        assert self.status_code < 400, "success-path fake only"

    def json(self):
        return self._body


class _RefreshHttp:
    def __init__(self, resp):
        self.resp = resp
        self.posted = []

    def post(self, url, data=None):
        self.posted.append((url, data))
        return self.resp


def _client_with_refresh_response(status, body):
    ident = lib.Identity(scheduler_url="https://scheduler-dev.example.com",
                         bearer="stale", refresh_token="revoked", expected_email="b@x.example",
                         client_id="smoke-cli")
    c = lib.SchedulerClient(ident)
    c._client = _RefreshHttp(_RefreshResp(status, body))
    return c


def test_do_refresh_raises_refresh_rejected_on_a_4xx_from_oauth_token():
    c = _client_with_refresh_response(400, {"error": "invalid_grant"})
    with pytest.raises(lib.RefreshRejected) as ei:
        c._do_refresh()
    e = ei.value
    assert e.status == 400 and e.error == "invalid_grant"
    assert e.expected_email == "b@x.example"
    assert "revoked" not in str(e)   # never leaks the refresh token value


def test_do_refresh_still_applies_a_successful_refresh():
    c = _client_with_refresh_response(200, {"access_token": "fresh", "refresh_token": "next", "expires_in": 60})
    c._do_refresh()
    assert c._bearer == "fresh" and c._refresh == "next"


def test_refresh_rejected_message_names_label_email_status_and_the_remint_command():
    e = lib.RefreshRejected(expected_email="b@x.example", status=400, error="invalid_grant")
    msg = lib.refresh_rejected_message(e, "B", "microsoft")
    assert msg.startswith("identity B (b@x.example): refresh token rejected")
    assert "400 invalid_grant" in msg
    assert 'eval "$(bin/mu-smoke-login.py B --provider microsoft)"' in msg
    assert "re-mint" in msg


def test_refresh_rejected_message_under_the_local_target_names_the_headless_remint():
    # A pasted live re-mint against a local worker is refused (it would open a
    # browser); under SMOKE_TARGET=local the hint is the --local form.
    e = lib.RefreshRejected(expected_email="b@example.test", status=400, error="invalid_grant")
    msg = lib.refresh_rejected_message(e, "B", "google", environ={"SMOKE_TARGET": "local"})
    assert 'eval "$(bin/mu-smoke-login.py B --provider google --local --url "$SCHEDULER_URL")"' in msg
    assert "--local" not in lib.refresh_rejected_message(e, "B", "google", environ={})


# One loopback test for the whole harness (2026-11-18 follow-up): the local
# refusals and the --local login commands use _smoke_identity's, and
# _smoke_lib.is_loopback_host is the same function. A browser or a resolver
# takes every one of these as this machine.
_LOOPBACK_HOSTS = ("localhost", "LOCALHOST", "localhost.", "127.0.0.1", "127.1", "127.0.1", "127.255.255.254",
                   "0x7f.1", "0.0.0.0", "0", "::1", "[::1]", "::", "::ffff:127.0.0.1", "[::ffff:7f00:1]")
_NOT_LOOPBACK_HOSTS = ("", None, "example.test", "localhost.example.test", "127.0.0.1.example.test",
                       "128.0.0.1", "10.0.0.1", "192.0.2.1", "2001:db8::1", "scheduler-dev.example.com")


@pytest.mark.parametrize("host", _LOOPBACK_HOSTS)
def test_is_loopback_host_takes_every_spelling_of_this_machine(host):
    assert lib.is_loopback_host(host) is True


@pytest.mark.parametrize("host", _NOT_LOOPBACK_HOSTS)
def test_is_loopback_host_refuses_everything_else(host):
    assert lib.is_loopback_host(host) is False


def test_is_loopback_host_is_smoke_identitys_shared_function():
    ident = _load("_smoke_identity", "_smoke_identity.py")
    assert lib.is_loopback_host.__module__ == "_smoke_identity"
    assert lib.is_loopback_host.__qualname__ == ident.is_loopback_host.__qualname__


@pytest.mark.parametrize("url", ["http://127.1:21200", "http://0.0.0.0:21200", "http://localhost.:21200",
                                 "http://[::ffff:127.0.0.1]:21200", "http://0x7f.1:21200/x"])
def test_is_loopback_url_takes_the_shorthand_spellings(url):
    ident = _load("_smoke_identity", "_smoke_identity.py")
    assert ident.is_loopback_url(url) is True
    assert lib.remint_argv(url, "google", "a@example.test", "b@example.test", "smoke-cli", environ={})[-1] == "--local"


@pytest.mark.parametrize("url", ["", "not a url", "http://[::1", "https://scheduler-dev.example.com",
                                 "http://127.0.0.1.example.test:1"])
def test_is_loopback_url_refuses_the_rest(url):
    ident = _load("_smoke_identity", "_smoke_identity.py")
    assert ident.is_loopback_url(url) is False


class _RejectingSched:
    def __init__(self):
        self.closed = False

    def request(self, method, path, **kw):
        raise lib.RefreshRejected(expected_email="c@x.example", status=400, error="invalid_grant")

    def close(self):
        self.closed = True


def test_preflight_whoami_turns_a_refresh_rejection_into_a_clean_exit():
    sched = _RejectingSched()
    with pytest.raises(SystemExit) as ei:
        lib.preflight_whoami(sched, "c@x.example", "google", "C")
    msg = str(ei.value)
    assert msg.startswith("identity C (c@x.example): refresh token rejected")
    assert "mu-smoke-login.py C --provider google" in msg
    assert sched.closed


# The current token pair is readable (bin/identity-smoke.py checks that the
# exact bearer and refresh token B holds just before the rebind are dead
# after it, and a 401 refresh in preflight may have rotated them away from
# the env's values).
def test_scheduler_client_exposes_its_current_tokens():
    import httpx
    ident = lib.Identity("https://dev.example", "bear-0", "refr-0", "b@x.example")
    s = lib.SchedulerClient(ident)
    assert (s.bearer, s.refresh_token) == ("bear-0", "refr-0")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"access_token": "bear-1", "refresh_token": "refr-1",
                                         "expires_in": 3600})

    s._client = httpx.Client(transport=httpx.MockTransport(handler))
    s._do_refresh()
    assert (s.bearer, s.refresh_token) == ("bear-1", "refr-1")
    s.close()


# =============================================================================
# Shared harness plumbing: re-mint, step runner, next Monday
# (moved here from identity-smoke.py, delegation-smoke.py and meeting-smoke.py)
# =============================================================================

_URL = "https://scheduler-dev.example"
_A, _B = "a@example.com", "b@example.com"


def test_mu_login_points_at_the_login_harness():
    assert lib.MU_LOGIN == BIN.resolve() / "mu-smoke-login.py"


def test_remint_argv_defaults_and_client_id():
    argv = lib.remint_argv(_URL, "microsoft", _A, _B, "smoke-cli")
    assert argv == [str(lib.MU_LOGIN), "B", "--url", _URL, "--provider", "microsoft",
                    "--email-a", _A, "--email-b", _B, "--no-config"]
    assert lib.remint_argv(_URL, "google", _A, _B, "other")[-2:] == ["--client-id", "other"]


def test_remint_argv_is_headless_under_the_local_target():
    # Local (card T8): the fake IdP signs B in headlessly, never a browser.
    local = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:20400"}
    argv = lib.remint_argv("http://127.0.0.1:20400", "google", _A, _B, "smoke-cli", environ=local)
    assert argv == [str(lib.MU_LOGIN), "B", "--url", "http://127.0.0.1:20400", "--provider", "google",
                    "--email-a", _A, "--email-b", _B, "--no-config", "--local"]
    # Live: byte-identical to before.
    assert lib.remint_argv(_URL, "google", _A, _B, "smoke-cli", environ={}) == [
        str(lib.MU_LOGIN), "B", "--url", _URL, "--provider", "google",
        "--email-a", _A, "--email-b", _B, "--no-config"]


@pytest.mark.parametrize("url", ("http://127.0.0.1:21200", "http://localhost:21200", "http://[::1]:21200"))
def test_remint_argv_is_headless_against_any_loopback_url(url):
    # A re-mint against a local worker is headless even when SMOKE_TARGET
    # has not reached this process: a browser re-mint against a local
    # worker's /oauth/authorize lands on the real IdP (2026-11-18 incident).
    argv = lib.remint_argv(url, "google", _A, _B, "smoke-cli", environ={})
    assert argv[-1] == "--local" and argv.count("--local") == 1


def test_parse_login_exports_per_provider_family():
    out = "export B_BEARER=bg\nexport B_REFRESH=rg\nexport MS_B_BEARER=bm\nexport MS_B_REFRESH=rm\n"
    assert lib.parse_login_exports(out, "B", "google") == ("bg", "rg")
    assert lib.parse_login_exports(out, "B", "microsoft") == ("bm", "rm")


def test_parse_login_exports_missing_pair_never_echoes_tokens():
    with pytest.raises(ValueError) as e:
        lib.parse_login_exports("export B_BEARER=secret-bearer\n", "B", "google")
    assert "secret-bearer" not in str(e.value)


def test_default_remint_runs_the_login_and_parses():
    class Proc:
        returncode = 0
        stdout = "export B_BEARER=nb\nexport B_REFRESH=nr\n"

    seen = {}

    def fake_run(argv, **kw):
        seen["argv"] = argv
        seen["kw"] = kw
        return Proc()

    assert lib.default_remint(_URL, "google", _A, _B, "smoke-cli", run=fake_run) == ("nb", "nr")
    assert seen["argv"] == lib.remint_argv(_URL, "google", _A, _B, "smoke-cli")
    # stdout captured (the exports), stderr inherited (the browser prompts).
    assert seen["kw"].get("stdout") is not None
    assert "stderr" not in seen["kw"]


@pytest.mark.parametrize("code,stdout", [(1, ""), (0, "no exports here\n")])
def test_default_remint_failure_raises_remint_failed(code, stdout):
    class Proc:
        returncode = code

    Proc.stdout = stdout
    with pytest.raises(lib.RemintFailed):
        lib.default_remint(_URL, "google", _A, _B, "smoke-cli", run=lambda argv, **kw: Proc())


def test_run_steps_records_skip_continues_and_stops_at_first_failure(capsys):
    calls: list[str] = []

    def ok():
        calls.append("ok")

    def skip():
        calls.append("skip")
        raise lib.Skip("not gated")

    def boom():
        calls.append("boom")
        raise AssertionError("bad")

    steps = [lib.Step("S1", "first", ok), lib.Step("S2", "", skip), lib.Step("S3", "", boom),
             lib.Step("S4", "", lambda: calls.append("never"))]
    results = lib.run_steps(steps, clock=iter(range(100)).__next__)
    assert calls == ["ok", "skip", "boom"]
    assert [(r.label, r.passed, r.notes) for r in results] == [
        ("S1", True, ""), ("S2", True, "SKIP: not gated"), ("S3", False, "bad")]
    assert [r.seconds for r in results] == [1, 1, 1]
    err = capsys.readouterr().err.splitlines()
    assert err == ["S1 starting: first", "S2 starting...", "S3 starting..."]


def test_run_steps_turns_an_unexpected_exception_into_a_failure():
    def crash():
        raise RuntimeError("wrangler exploded")

    results = lib.run_steps([lib.Step("S1", "", crash), lib.Step("S2", "", lambda: None)], clock=lambda: 0.0)
    assert len(results) == 1 and not results[0].passed
    assert results[0].notes == "RuntimeError: wrangler exploded"


def test_format_summary_plain_total():
    results = [lib.StepResult("I1", True, 1.25), lib.StepResult("I2", False, 0.5, "bad 404")]
    assert lib.format_summary(results, ["I1", "I2", "I3"]) == [
        "  I1: PASS  (1.2s)", "  I2: FAIL  (0.5s)  bad 404", "not run: I3", "TOTAL 1/3"]


def test_format_summary_skip_aware_total():
    results = [lib.StepResult("D1", True, 1.0), lib.StepResult("D2", True, 0.1, "SKIP: not gated")]
    assert lib.format_summary(results, ["D1", "D2"], skip_aware=True) == [
        "  D1: PASS  (1.0s)", "  D2: PASS  (0.1s)  SKIP: not gated", "TOTAL pass=1 skipped=1 of 2"]


def test_next_monday_is_strictly_after():
    from datetime import date
    assert lib.next_monday(date(2026, 7, 13)) == date(2026, 7, 20)  # Mon -> next Mon
    assert lib.next_monday(date(2026, 7, 14)) == date(2026, 7, 20)  # Tue
    assert lib.next_monday(date(2026, 7, 19)) == date(2026, 7, 20)  # Sun


# =============================================================================
# H1 / H5 — DevD1 never turns a non-JSON wrangler run into an empty result
# =============================================================================


class _FakeCompleted:
    def __init__(self, stdout: str, returncode: int = 0, stderr: str = ""):
        self.stdout, self.returncode, self.stderr = stdout, returncode, stderr


def _fake_wrangler(monkeypatch, stdout: str, returncode: int = 0):
    calls: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return _FakeCompleted(stdout, returncode)

    monkeypatch.setattr(lib.subprocess, "run", fake_run)
    return calls


def _d1():
    return lib.DevD1(repo_root=pathlib.Path("/nonexistent"), env_name="dev")


def test_devd1_query_raises_on_successful_run_without_json(monkeypatch):
    # H1: an exit-0 wrangler run that printed no JSON array used to become
    # {"results": []}, so every COUNT-to-zero assertion passed vacuously.
    _fake_wrangler(monkeypatch, "Logged in as someone\nnothing useful here\n")
    with pytest.raises(RuntimeError) as exc:
        _d1().query("SELECT COUNT(*) AS n FROM tasks")
    assert "no JSON" in str(exc.value)
    assert "Logged in as someone" in str(exc.value)


def test_devd1_query_error_quotes_at_most_300_chars_of_stdout(monkeypatch):
    _fake_wrangler(monkeypatch, "x" * 1000)
    with pytest.raises(RuntimeError) as exc:
        _d1().query("SELECT 1")
    assert "x" * 300 in str(exc.value)
    assert "x" * 301 not in str(exc.value)


def test_devd1_execute_raises_on_successful_run_without_json(monkeypatch):
    _fake_wrangler(monkeypatch, "")
    with pytest.raises(RuntimeError):
        _d1().execute("DELETE FROM tasks WHERE 0")


def test_devd1_query_returns_results_from_json(monkeypatch):
    _fake_wrangler(monkeypatch, 'banner\n[{"results": [{"n": 3}], "success": true, "meta": {"changes": 0}}]')
    assert _d1().query("SELECT COUNT(*) AS n FROM tasks") == [{"n": 3}]


def test_devd1_nonzero_exit_still_raises_with_both_streams(monkeypatch):
    _fake_wrangler(monkeypatch, '{"error": "boom"}', returncode=1)
    with pytest.raises(RuntimeError) as exc:
        _d1().query("SELECT 1")
    assert "exit 1" in str(exc.value) and "boom" in str(exc.value)


def test_devd1_execute_changes_reads_meta_changes(monkeypatch):
    calls = _fake_wrangler(
        monkeypatch, '[{"results": [], "success": true, "meta": {"changes": 2, "duration": 0.3}}]',
    )
    assert _d1().execute_changes("DELETE FROM tasks WHERE title LIKE 'x%'") == 2
    assert calls and calls[0][-1] == "DELETE FROM tasks WHERE title LIKE 'x%'"


def test_devd1_execute_changes_zero_is_zero(monkeypatch):
    _fake_wrangler(monkeypatch, '[{"results": [], "meta": {"changes": 0}}]')
    assert _d1().execute_changes("DELETE FROM tasks WHERE 0") == 0


@pytest.mark.parametrize("stdout", [
    '[{"results": []}]',
    # Two statements: never silently report only the first one's count.
    '[{"results": [], "meta": {"changes": 1}}, {"results": [], "meta": {"changes": 4}}]',
    '[{"results": [], "meta": {}}]',
    '[{"results": [], "meta": {"changes": "two"}}]',
    '[]',
])
def test_devd1_execute_changes_raises_without_meta_changes(monkeypatch, stdout):
    _fake_wrangler(monkeypatch, stdout)
    with pytest.raises(RuntimeError) as exc:
        _d1().execute_changes("DELETE FROM tasks WHERE 0")
    assert "changes" in str(exc.value)


# =============================================================================
# H2 — force_scheduled_cron keeps its log; parse_sweep_summary reads it
# =============================================================================


class _FakeProc:
    def __init__(self):
        self.returncode = None
        self.terminated = False

    def poll(self):
        return None

    def terminate(self):
        self.terminated = True
        self.returncode = 0

    def wait(self, timeout=None):
        return 0

    def kill(self):
        self.returncode = -9


class _FakeHttp:
    def __init__(self, *a, **kw):
        self.gets: list[tuple[str, dict]] = []

    def get(self, url, params=None, timeout=None):
        self.gets.append((url, params or {}))
        return lib.httpx.Response(200, request=lib.httpx.Request("GET", url))

    def close(self):
        pass


def _port_free(monkeypatch):
    """Nothing listens on the port: every connect is refused."""
    attempts: list[tuple] = []

    def refused(addr, timeout=None):
        attempts.append(addr)
        raise ConnectionRefusedError(61, "Connection refused")

    monkeypatch.setattr(lib.socket, "create_connection", refused)
    return attempts


class _FakeSock:
    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


def _cron_fakes(monkeypatch):
    spawned: list[list[str]] = []
    monkeypatch.setattr(lib.subprocess, "Popen", lambda cmd, **kw: spawned.append(cmd) or _FakeProc())
    monkeypatch.setattr(lib.httpx, "Client", lambda *a, **kw: _FakeHttp())
    return spawned


def test_force_scheduled_cron_port_from_env_var(monkeypatch, tmp_path):
    # the operator's machine has a permanent service on 8787, so the port needs a knob.
    monkeypatch.setenv("SMOKE_WRANGLER_DEV_PORT", "8899")
    attempts = _port_free(monkeypatch)
    spawned = _cron_fakes(monkeypatch)
    _resp, log_path = lib.force_scheduled_cron(tmp_path, "*/5 * * * *")
    pathlib.Path(log_path).unlink()
    assert attempts and all(port == 8899 for _host, port in attempts)
    assert spawned[0][spawned[0].index("--port") + 1] == "8899"


def test_force_scheduled_cron_picks_a_free_port_when_env_unset(monkeypatch, tmp_path):
    # Unpinned, the harness asks the OS for a free loopback port rather than
    # 8787, which a machine may hold permanently (live dev D7, 2026-11-23).
    monkeypatch.delenv("SMOKE_WRANGLER_DEV_PORT", raising=False)
    monkeypatch.setattr(lib, "_free_loopback_port", lambda: 45123)
    attempts = _port_free(monkeypatch)
    spawned = _cron_fakes(monkeypatch)
    _resp, log_path = lib.force_scheduled_cron(tmp_path, "*/5 * * * *")
    pathlib.Path(log_path).unlink()
    assert attempts and all(port == 45123 for _host, port in attempts)
    assert spawned[0][spawned[0].index("--port") + 1] == "45123"


def test_free_loopback_port_is_bindable_and_skips_a_held_one():
    held = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    held.bind(("127.0.0.1", 0))
    held.listen()
    try:
        port = lib._free_loopback_port()
        assert 1 <= port <= 65535 and port != held.getsockname()[1]
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            probe.bind(("127.0.0.1", port))
        finally:
            probe.close()
    finally:
        held.close()


def test_force_scheduled_cron_explicit_port_beats_env_var(monkeypatch, tmp_path):
    monkeypatch.setenv("SMOKE_WRANGLER_DEV_PORT", "8899")
    attempts = _port_free(monkeypatch)
    spawned = _cron_fakes(monkeypatch)
    _resp, log_path = lib.force_scheduled_cron(tmp_path, "*/5 * * * *", port=9001)
    pathlib.Path(log_path).unlink()
    assert all(port == 9001 for _host, port in attempts)
    assert spawned[0][spawned[0].index("--port") + 1] == "9001"


@pytest.mark.parametrize("raw", ["abc", "0", "-5", "", "80.5"])
def test_force_scheduled_cron_bad_port_env_var_raises_naming_it(monkeypatch, tmp_path, raw):
    monkeypatch.setenv("SMOKE_WRANGLER_DEV_PORT", raw)
    _port_free(monkeypatch)
    spawned = _cron_fakes(monkeypatch)
    with pytest.raises(ValueError) as exc:
        lib.force_scheduled_cron(tmp_path, "*/5 * * * *")
    assert "SMOKE_WRANGLER_DEV_PORT" in str(exc.value)
    assert spawned == []


def test_force_scheduled_cron_stale_listener_message_hints_port_knob(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_WRANGLER_DEV_PORT", raising=False)
    monkeypatch.setattr(lib.socket, "create_connection", lambda addr, timeout=None: _FakeSock())
    _cron_fakes(monkeypatch)
    with pytest.raises(RuntimeError) as exc:
        lib.force_scheduled_cron(tmp_path, "*/5 * * * *")
    assert "or set SMOKE_WRANGLER_DEV_PORT to a free port" in str(exc.value)


def test_force_scheduled_cron_refuses_a_stale_listener(monkeypatch, tmp_path):
    # A stale `wrangler dev` holding the port would answer the readiness probe,
    # take the /__scheduled hit, and leave the new (empty) log to be read.
    spawned: list = []
    monkeypatch.setattr(lib.socket, "create_connection", lambda addr, timeout=None: _FakeSock())
    monkeypatch.setattr(lib.subprocess, "Popen", lambda cmd, **kw: spawned.append(cmd) or _FakeProc())
    monkeypatch.setattr(lib.httpx, "Client", lambda *a, **kw: _FakeHttp())
    with pytest.raises(RuntimeError) as exc:
        lib.force_scheduled_cron(tmp_path, "*/5 * * * *", port=8899)
    assert "8899" in str(exc.value) and "already" in str(exc.value)
    assert spawned == []


def _cron_with_late_log(monkeypatch, late_lines: str, after_sleeps: int):
    """Popen fake whose log gains `late_lines` once `sleep` has been called
    `after_sleeps` times: `wrangler dev --remote` answers /__scheduled at once
    and streams the cron's console lines afterwards (live dev D7, 2026-11-23)."""
    procs: list[_FakeProc] = []
    files: list = []

    def popen(cmd, **kw):
        files.append(kw["stdout"])
        procs.append(_FakeProc())
        return procs[-1]

    monkeypatch.setattr(lib.subprocess, "Popen", popen)
    monkeypatch.setattr(lib.httpx, "Client", lambda *a, **kw: _FakeHttp())
    _port_free(monkeypatch)
    sleeps: list[float] = []

    def sleep(s):
        assert not procs[0].terminated, "slept after wrangler was stopped"
        sleeps.append(s)
        if len(sleeps) == after_sleeps:
            files[0].write(late_lines)
            files[0].flush()

    return procs, sleeps, sleep


def test_force_scheduled_cron_waits_for_the_awaited_event_before_stopping(monkeypatch, tmp_path):
    block = "booking_decline_sweep {\n  checked: 1,\n  cancelled: 1\n}\n"
    procs, sleeps, sleep = _cron_with_late_log(monkeypatch, block, after_sleeps=3)
    _resp, log_path = lib.force_scheduled_cron(
        tmp_path, "*/5 * * * *", port=8899, sleep=sleep, await_event="booking_decline_sweep")
    text = pathlib.Path(log_path).read_text()
    pathlib.Path(log_path).unlink()
    assert procs[0].terminated and len(sleeps) == 3
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {"checked": 1, "cancelled": 1}


def test_force_scheduled_cron_waits_past_a_half_streamed_block(monkeypatch, tmp_path):
    # The block's first lines arrive before its close: keep waiting, don't
    # stop wrangler on a summary the parser calls truncated.
    procs, sleeps, sleep = _cron_with_late_log(
        monkeypatch, "booking_decline_sweep {\n  checked: 1,\n", after_sleeps=1)
    paths: list[str] = []
    orig_ntf = lib.tempfile.NamedTemporaryFile

    def ntf(*a, **kw):
        f = orig_ntf(*a, **kw)
        paths.append(f.name)
        return f

    def finishing_sleep(s):
        sleep(s)
        if len(sleeps) == 2:
            with open(paths[0], "a") as f:
                f.write("  cancelled: 0\n}\n")

    monkeypatch.setattr(lib.tempfile, "NamedTemporaryFile", ntf)
    _resp, log_path = lib.force_scheduled_cron(
        tmp_path, "*/5 * * * *", port=8899, sleep=finishing_sleep, await_event="booking_decline_sweep")
    text = pathlib.Path(log_path).read_text()
    pathlib.Path(log_path).unlink()
    assert len(sleeps) == 2
    assert lib.parse_sweep_summary(text, "booking_decline_sweep") == {"checked": 1, "cancelled": 0}


def test_force_scheduled_cron_stops_waiting_on_a_closed_truncated_preview(monkeypatch, tmp_path):
    # V8's `...` overflow makes the parser refuse the block, but the block is
    # closed and won't grow: stop there, the caller reads the prefix.
    block = "booking_decline_sweep Object {\n  checked: 1,\n  ...\n}\n"
    procs, sleeps, sleep = _cron_with_late_log(monkeypatch, block, after_sleeps=1)
    _resp, log_path = lib.force_scheduled_cron(
        tmp_path, "*/5 * * * *", port=8899, sleep=sleep,
        await_event="booking_decline_sweep", await_timeout=60.0)
    pathlib.Path(log_path).unlink()
    assert procs[0].terminated and len(sleeps) == 1


def test_force_scheduled_cron_gives_up_waiting_after_the_timeout(monkeypatch, tmp_path):
    procs, sleeps, sleep = _cron_with_late_log(monkeypatch, "", after_sleeps=-1)
    _resp, log_path = lib.force_scheduled_cron(
        tmp_path, "*/5 * * * *", port=8899, sleep=sleep,
        await_event="booking_decline_sweep", await_timeout=0.05)
    pathlib.Path(log_path).unlink()
    assert procs[0].terminated and sleeps


def test_force_scheduled_cron_checks_the_requested_port(monkeypatch, tmp_path):
    attempts = _port_free(monkeypatch)
    monkeypatch.setattr(lib.subprocess, "Popen", lambda cmd, **kw: _FakeProc())
    monkeypatch.setattr(lib.httpx, "Client", lambda *a, **kw: _FakeHttp())
    resp, log_path = lib.force_scheduled_cron(tmp_path, "*/5 * * * *", port=8899)
    assert attempts and all(port == 8899 for _host, port in attempts)
    pathlib.Path(log_path).unlink()


def test_force_scheduled_cron_returns_response_and_kept_log_path(monkeypatch, tmp_path):
    popen_calls: list[dict] = []
    proc = _FakeProc()

    def fake_popen(cmd, **kwargs):
        kwargs["stdout"].write("booking_decline_sweep {\"due\":1}\n")
        popen_calls.append({"cmd": cmd, **kwargs})
        return proc

    clients: list[_FakeHttp] = []

    def fake_client(*a, **kw):
        c = _FakeHttp()
        clients.append(c)
        return c

    monkeypatch.setattr(lib.subprocess, "Popen", fake_popen)
    _port_free(monkeypatch)
    monkeypatch.setattr(lib.httpx, "Client", fake_client)
    resp, log_path = lib.force_scheduled_cron(tmp_path, "*/5 * * * *", wrangler_env="qa", port=9999)
    assert resp.status_code == 200
    cmd = popen_calls[0]["cmd"]
    assert cmd[:3] == ["npx", "wrangler", "dev"]
    assert "--test-scheduled" in cmd and "--remote" in cmd
    assert cmd[cmd.index("--env") + 1] == "qa"
    assert cmd[cmd.index("--port") + 1] == "9999"
    assert popen_calls[0]["cwd"] == str(tmp_path / "worker")
    assert clients[0].gets[-1] == ("http://localhost:9999/__scheduled", {"cron": "*/5 * * * *"})
    assert proc.terminated
    # Kept on success so a caller can parse the sweep's own summary line.
    assert pathlib.Path(log_path).exists()
    assert "booking_decline_sweep" in pathlib.Path(log_path).read_text()
    pathlib.Path(log_path).unlink()


def test_force_scheduled_cron_early_exit_raises_naming_log(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_WRANGLER_DEV_PORT", raising=False)
    class _DeadProc(_FakeProc):
        def poll(self):
            self.returncode = 1
            return 1

    monkeypatch.setattr(lib.subprocess, "Popen", lambda cmd, **kw: _DeadProc())
    _port_free(monkeypatch)
    monkeypatch.setattr(lib.httpx, "Client", lambda *a, **kw: _FakeHttp())
    with pytest.raises(RuntimeError) as exc:
        lib.force_scheduled_cron(tmp_path, "*/5 * * * *")
    assert "exited early" in str(exc.value) and ".log" in str(exc.value)


# Real wrangler 4.92 `dev --remote` output for `console.info("booking_decline_sweep", summary)`
# (worker/src/cron/booking-decline-sweep.ts): logConsoleMessage prints a plain
# object's CDP preview as `Object {` + `  name: value` lines joined by ",\n",
# with "\n  ..." appended when the preview overflows. Values are unquoted
# preview strings; nested objects/arrays read as `Object` / `Array(n)`.
_SWEEP_TAIL = """\
⎔ Starting local server...
[wrangler:info] Ready on http://localhost:8787
booking_decline_sweep Object {
  checked: 0,
  cancelled: 0,
  cleared: 0,
  closedQuietly: 0,
  aborted: 0,
  failed: 0,
  skippedOwners: 0,
  skippedRows: 0,
  deferred: 0
}
booking-decline-sweep: booking failed Object {
  bookingId: abc,
  error: Error: boom
}
booking_decline_sweep Object {
  checked: 1,
  cancelled: 1,
  cleared: 0,
  closedQuietly: 0,
  aborted: 0,
  failed: 0,
  skippedOwners: 0,
  skippedRows: 0,
  deferred: 0
}
[wrangler:info] GET /__scheduled 200 OK (1200ms)
"""

_REAL_KEYS = {"checked", "cancelled", "cleared", "closedQuietly", "aborted",
              "failed", "skippedOwners", "skippedRows", "deferred"}


def test_parse_sweep_summary_reads_wrangler_object_preview_last_block():
    got = lib.parse_sweep_summary(_SWEEP_TAIL, "booking_decline_sweep")
    assert got == {"checked": 1, "cancelled": 1, "cleared": 0, "closedQuietly": 0, "aborted": 0,
                   "failed": 0, "skippedOwners": 0, "skippedRows": 0, "deferred": 0}
    assert set(got) == _REAL_KEYS


def test_parse_sweep_summary_preview_scalar_and_opaque_values():
    tail = ("poll_sweep Object {\n  n: -3,\n  ok: true,\n  off: false,\n  gone: null,\n"
            "  name: hello world,\n  ids: Array(0),\n  extra: Object\n}\n")
    assert lib.parse_sweep_summary(tail, "poll_sweep") == {
        "n": -3, "ok": True, "off": False, "gone": None,
        "name": "hello world", "ids": "Array(0)", "extra": "Object",
    }


def test_parse_sweep_summary_empty_preview_block():
    assert lib.parse_sweep_summary("renew_subscriptions Object {\n\n}\n", "renew_subscriptions") == {}


@pytest.mark.parametrize("tail", [
    # V8 preview overflow: wrangler appends "\n  ..." before the closing brace.
    "booking_decline_sweep Object {\n  checked: 1,\n  cancelled: 0\n  ...\n}\n",
    # A long string value abbreviated by the preview.
    "booking_decline_sweep Object {\n  checked: 1,\n  note: aaaaaaa…\n}\n",
    # The block never closes (log cut off mid-block).
    "booking_decline_sweep Object {\n  checked: 1,\n  cancelled: 0,\n",
])
def test_parse_sweep_summary_truncated_preview_raises_naming_event(tail):
    with pytest.raises(ValueError) as exc:
        lib.parse_sweep_summary(tail, "booking_decline_sweep")
    assert "booking_decline_sweep" in str(exc.value)


def test_parse_sweep_summary_truncated_earlier_block_superseded_by_complete_last():
    tail = ("booking_decline_sweep Object {\n  checked: 1\n  ...\n}\n"
            "booking_decline_sweep Object {\n  checked: 2\n}\n")
    assert lib.parse_sweep_summary(tail, "booking_decline_sweep") == {"checked": 2}


def test_parse_sweep_summary_reads_json_text_form():
    tail = ('booking_decline_sweep {"checked":2,"cancelled":1,"errors":[{"id":"b1","msg":"x}y"}],'
            '"nested":{"a":{"b":1}}} trailing\n')
    assert lib.parse_sweep_summary(tail, "booking_decline_sweep") == {
        "checked": 2, "cancelled": 1, "errors": [{"id": "b1", "msg": "x}y"}], "nested": {"a": {"b": 1}},
    }


def test_parse_sweep_summary_respects_word_boundary():
    tail = ("booking_decline_sweep_started Object {\n  at: x\n}\n"
            "xbooking_decline_sweep Object {\n  checked: 9\n}\n")
    assert lib.parse_sweep_summary(tail, "booking_decline_sweep") is None
    assert lib.parse_sweep_summary(tail, "booking_decline_sweep_started") == {"at": "x"}


def test_parse_sweep_summary_reads_json_tail_records():
    record = json.dumps({"logs": [{"message": ['booking_decline_sweep {"checked":3}']}]})
    assert lib.parse_sweep_summary(record + "\n", "booking_decline_sweep") == {"checked": 3}


def test_parse_sweep_summary_none_when_absent_or_unparseable():
    assert lib.parse_sweep_summary("", "booking_decline_sweep") is None
    assert lib.parse_sweep_summary("booking_decline_sweep no payload\n", "booking_decline_sweep") is None


@pytest.mark.parametrize("last", [
    'booking_decline_sweep {bad json}',
    'booking_decline_sweep {"checked":2,"cancelled":',
])
def test_parse_sweep_summary_undecodable_last_json_raises_never_earlier(last):
    # Contract: the LAST match or raise — never fall back to an earlier summary.
    tail = 'booking_decline_sweep {"checked":1,"cancelled":0}\n' + last + "\n"
    with pytest.raises(ValueError) as exc:
        lib.parse_sweep_summary(tail, "booking_decline_sweep")
    assert "booking_decline_sweep" in str(exc.value)


# =============================================================================
# H3 — decode_message_bodies (Gmail users.messages.get format=full)
# =============================================================================


def _b64url(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def test_decode_message_bodies_walks_multipart_including_calendar():
    message = {"payload": {
        "mimeType": "multipart/mixed",
        "parts": [
            {"mimeType": "multipart/alternative", "parts": [
                {"mimeType": "text/plain", "body": {"data": _b64url("Hello — plain ü")}},
                {"mimeType": "text/html", "body": {"data": _b64url("<p>Hello</p>")}},
            ]},
            {"mimeType": "text/calendar", "body": {"data": _b64url("BEGIN:VCALENDAR\nEND:VCALENDAR")}},
            {"mimeType": "application/octet-stream", "body": {"data": _b64url("binary")}, "parts": [
                {"mimeType": "text/plain", "body": {"data": _b64url("nested")}},
            ]},
            {"mimeType": "text/plain", "body": {}},
        ],
    }}
    assert lib.decode_message_bodies(message) == [
        ("text/plain", "Hello — plain ü"),
        ("text/html", "<p>Hello</p>"),
        ("text/calendar", "BEGIN:VCALENDAR\nEND:VCALENDAR"),
        ("text/plain", "nested"),
    ]


def test_decode_message_bodies_simple_and_empty():
    assert lib.decode_message_bodies(
        {"payload": {"mimeType": "text/plain", "body": {"data": _b64url("hi")}}},
    ) == [("text/plain", "hi")]
    assert lib.decode_message_bodies({}) == []


# =============================================================================
# H4 — count_messages: exact To, exact subject, not-before
# =============================================================================


_MSGS = [
    (1000, "Booking cancelled", ["Booker@Example.com"], "a"),
    (1001, "Booking cancelled", ["other@example.com", "booker@example.com"], "b"),
    (999, "Booking cancelled", ["booker@example.com"], "too early"),
    (1002, "Booking cancelled (again)", ["booker@example.com"], "subject differs"),
    (1003, "Booking cancelled", ["notbooker@example.com"], "substring address"),
    (1004, "Booking cancelled", ["booker@example.com.au"], "longer address"),
]


def test_count_messages_exact_matching():
    assert lib.count_messages(
        _MSGS, to="booker@example.com", subject="Booking cancelled", not_before=1000,
    ) == 2


def test_count_messages_to_is_case_insensitive_and_not_before_inclusive():
    assert lib.count_messages(
        _MSGS, to="BOOKER@example.COM", subject="Booking cancelled", not_before=999,
    ) == 3


def test_count_messages_subject_is_case_sensitive_exact():
    assert lib.count_messages(
        _MSGS, to="booker@example.com", subject="booking cancelled", not_before=0,
    ) == 0


def test_count_messages_accepts_any_iterable():
    assert lib.count_messages(
        iter(_MSGS), to="booker@example.com", subject="Booking cancelled (again)", not_before=0,
    ) == 1



# --- feed_url_in: the feed URL a /cal-reveal page renders (T1/T2) -----------

_FEED_PAGE = "<code>{}/cal/tok123/busy.ics</code>"


def test_feed_url_in_live_is_the_first_https_match_only():
    """Off the local target: exactly re.search(r"(https://\\S+/cal/\\S+/busy\\.ics)")."""
    assert lib.feed_url_in(_FEED_PAGE.format("https://scheduler-dev.example"), {}) == \
        "https://scheduler-dev.example/cal/tok123/busy.ics"
    assert lib.feed_url_in(_FEED_PAGE.format("http://127.0.0.1:19400"), {}) is None
    # One token holding an http prefix: the https match inside it still wins.
    page = "<code>http://a.example/https://b.example/cal/t/busy.ics</code>"
    assert lib.feed_url_in(page, {}) == "https://b.example/cal/t/busy.ics"


@pytest.mark.parametrize("origin", ["http://127.0.0.1:19400", "http://[::1]:19400", "http://localhost:19400"])
def test_feed_url_in_local_accepts_the_loopback_worker(origin):
    env = {"SMOKE_TARGET": "local"}
    assert lib.feed_url_in(_FEED_PAGE.format(origin), env) == f"{origin}/cal/tok123/busy.ics"


@pytest.mark.parametrize("origin", ["http://scheduler-dev.example", "https://scheduler-dev.example"])
def test_feed_url_in_local_refuses_anything_off_loopback(origin):
    assert lib.feed_url_in(_FEED_PAGE.format(origin), {"SMOKE_TARGET": "local"}) is None


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
