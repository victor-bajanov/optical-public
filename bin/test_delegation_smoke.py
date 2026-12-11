#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""Offline guards for bin/delegation-smoke.py, the live delegated-access smoke
(internal design notes card T9, ladder D1-D8), and the
_smoke_lib pieces it added: the `on_behalf_of=` request helper, private-event
creation, the Graph client pointed at another user's calendar.

Everything here runs with fakes and no network: env guards (prod, trial and a
mismatched env pair refused, A and B the same account), the pure predicates
every step asserts with, the delegation-scope strip used for the
reconsent_required check, mail parsing for the delegated-mail and confirm-link
checks, the D1 state/cleanup SQL, the step ladders per provider, the summary
lines the smoke runner's colon parser reads, and --dry-run.

The live run needs real tokens, provider sharing and a browser sign-in, so it
is the operator's.

Run: uv run bin/test_delegation_smoke.py
"""
from __future__ import annotations

import base64
import importlib.util
import json
import sys
from pathlib import Path

import httpx
import pytest

BIN = Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BIN / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ds = _load("delegation_smoke_test", "delegation-smoke.py")
reg = _load("_smoke_registry_for_delegation_test", "_smoke_registry.py")
lib = ds._smoke_lib

DEV_URL = f"https://{lib._DEV_HOST}"
A = "a@x.example"
B = "b@x.example"


# =============================================================================
# SMOKE_RECORD_DIR (card R1): the harness's own provider clients record too
# =============================================================================


def test_own_provider_clients_build_through_the_recorder_factory(monkeypatch):
    seen = []
    real = lib.provider_http_client

    def spy(**kw):
        seen.append(kw)
        return real(**kw)

    monkeypatch.setattr(lib, "provider_http_client", spy)
    ds.GoogleCalendarList(object())
    ds.GraphInbox(object())
    assert len(seen) == 2


# =============================================================================
# _smoke_lib: the on_behalf_of= request helper
# =============================================================================


def test_header_names_match_the_worker_contract():
    assert lib.ON_BEHALF_OF_HEADER == "Optical-On-Behalf-Of"
    assert lib.ACTING_FOR_HEADER == "Optical-Acting-For"


def _client_with(handler) -> "lib.SchedulerClient":
    c = lib.SchedulerClient(lib.Identity(DEV_URL, "bearer-1", "refresh-1", A))
    c._client = httpx.Client(transport=httpx.MockTransport(handler))
    return c


def test_request_sends_on_behalf_of_header():
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={})

    c = _client_with(handler)
    c.request("GET", "/v1/tasks", on_behalf_of=B)
    c.request("GET", "/v1/tasks")
    assert seen[0].headers["Optical-On-Behalf-Of"] == B
    assert "Optical-On-Behalf-Of" not in seen[1].headers


def test_request_retry_after_401_keeps_on_behalf_of_and_extra_headers():
    # Regression: the 401 retry popped `headers` a second time and so went out
    # without the caller's extra headers; under act-as that retry would land on
    # the actor's own calendar (or 400 owner_required).
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/oauth/token":
            return httpx.Response(200, json={"access_token": "bearer-2", "expires_in": 3600})
        seen.append(req)
        if len(seen) == 1:
            return httpx.Response(401, json={"error": "invalid_token"})
        return httpx.Response(200, json={})

    c = _client_with(handler)
    r = c.request("GET", "/v1/tasks", on_behalf_of=B, headers={"X-Extra": "1"})
    assert r.status_code == 200
    assert len(seen) == 2
    assert seen[1].headers["Optical-On-Behalf-Of"] == B
    assert seen[1].headers["X-Extra"] == "1"
    assert seen[1].headers["Authorization"] == "Bearer bearer-2"


# =============================================================================
# _smoke_lib: private events, another user's Graph calendar, Graph `from`
# =============================================================================


class _FakeSched:
    def request(self, method, path, **kw):  # only the raw-token route is hit
        return httpx.Response(200, json={"access_token": "raw"},
                              request=httpx.Request(method, f"{DEV_URL}{path}"))


def _recording(client, status=200, body=None):
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(status, json=body if body is not None else {"id": "ev-1", "value": []})

    client._client = httpx.Client(transport=httpx.MockTransport(handler))
    return seen


def test_google_create_event_private_sets_visibility():
    cal = lib.CalendarClient(_FakeSched(), calendar_id=B)
    seen = _recording(cal)
    cal.create_event("s", "2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z", private=True)
    cal.create_event("t", "2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z")
    assert json.loads(seen[0].content)["visibility"] == "private"
    assert "visibility" not in json.loads(seen[1].content)
    assert seen[0].url.path == f"/calendar/v3/calendars/{B}/events"


def test_graph_create_event_private_sets_sensitivity():
    cal = lib.GraphCalendarClient(_FakeSched())
    seen = _recording(cal)
    cal.create_event("s", "2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z", private=True)
    cal.create_event("t", "2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z")
    assert json.loads(seen[0].content)["sensitivity"] == "private"
    assert "sensitivity" not in json.loads(seen[1].content)


def test_graph_client_defaults_to_me():
    cal = lib.GraphCalendarClient(_FakeSched())
    seen = _recording(cal)
    cal.list_events_raw("2026-11-09T00:00:00Z", "2026-11-16T00:00:00Z")
    assert seen[0].url.path == "/v1.0/me/calendarView"


def test_graph_client_targets_another_users_calendar():
    cal = lib.GraphCalendarClient(_FakeSched(), user=B)
    seen = _recording(cal)
    cal.list_events_raw("2026-11-09T00:00:00Z", "2026-11-16T00:00:00Z")
    cal.create_event("s", "2026-11-09T22:00:00Z", "2026-11-09T23:00:00Z")
    cal.delete_event("ev-1")
    assert [r.url.raw_path.split(b"?")[0] for r in seen] == [
        b"/v1.0/users/b%40x.example/calendarView",
        b"/v1.0/users/b%40x.example/events",
        b"/v1.0/users/b%40x.example/events/ev-1",
    ]


def test_graph_mail_client_selects_from():
    assert "from" in lib.GraphMailClient._SELECT.split(",")


# =============================================================================
# Env guards
# =============================================================================


def _set_env(monkeypatch, url=DEV_URL, db_id=None, a=A, b=B):
    monkeypatch.setenv("SCHEDULER_URL", url)
    monkeypatch.setenv("D1_DATABASE_ID", db_id or lib.DEV_DB_ID)
    for pfx, email in (("A", a), ("B", b)):
        monkeypatch.setenv(f"{pfx}_BEARER", f"{pfx}-bearer")
        monkeypatch.setenv(f"{pfx}_REFRESH", f"{pfx}-refresh")
        monkeypatch.setenv(f"{pfx}_EXPECTED_EMAIL", email)
    monkeypatch.delenv("SMOKE_WRANGLER_ENV", raising=False)
    monkeypatch.delenv("DELEGATION_SMOKE_B_MAILBOX", raising=False)
    monkeypatch.delenv("DELEGATION_SMOKE_B_UPN", raising=False)


def test_env_happy_path(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    assert env.a.expected_email == A and env.b.expected_email == B
    assert env.b_address == B  # the header names B's mailbox; defaults to B's email


def test_env_b_mailbox_and_upn_overrides(monkeypatch):
    _set_env(monkeypatch)
    monkeypatch.setenv("DELEGATION_SMOKE_B_MAILBOX", "Exec@x.example")
    monkeypatch.setenv("DELEGATION_SMOKE_B_UPN", "exec.upn@x.example")
    env = ds.SmokeEnv.from_environ("microsoft")
    assert env.b_address == "exec@x.example"
    assert env.b_upn == "exec.upn@x.example"


def test_env_refuses_prod(monkeypatch):
    _set_env(monkeypatch, url=f"https://{lib._PROD_HOST}")
    with pytest.raises(SystemExit):
        ds.SmokeEnv.from_environ("google")




def test_env_refuses_a_and_b_the_same_account(monkeypatch):
    _set_env(monkeypatch, b=A.upper())
    with pytest.raises(SystemExit, match="same account"):
        ds.SmokeEnv.from_environ("google")


# =============================================================================
# Response predicates
# =============================================================================


def test_acting_for_problem():
    assert ds.acting_for_problem({"Optical-Acting-For": B}, B) is None
    assert ds.acting_for_problem({"optical-acting-for": B}, " B@X.example ") is None
    assert "missing" in ds.acting_for_problem({}, B)
    assert "c@x.example" in ds.acting_for_problem({"Optical-Acting-For": "c@x.example"}, B)


def test_no_acting_for_problem():
    assert ds.no_acting_for_problem({}) is None
    assert ds.no_acting_for_problem({"Optical-Acting-For": B}) is not None


def test_error_problem_matches_status_and_code():
    assert ds.error_problem(403, {"error": "reconsent_required"}, 403, "reconsent_required") is None
    assert "got 200" in ds.error_problem(200, {}, 403, "reconsent_required")
    assert "not_authorised_for_owner" in ds.error_problem(
        403, {"error": "not_authorised_for_owner"}, 403, "reconsent_required")


def test_error_problem_checks_the_act_as_unavailable_status():
    body = {"error": "act_as_unavailable", "status": "access_lost"}
    assert ds.error_problem(403, body, 403, "act_as_unavailable", status="access_lost") is None
    other = {"error": "act_as_unavailable", "status": "member_inactive"}
    assert "member_inactive" in ds.error_problem(403, other, 403, "act_as_unavailable", status="access_lost")


def test_owner_required_problem():
    body = {"error": "owner_required", "can_act_for": [A, B]}
    assert ds.owner_required_problem(400, body, [A, B]) is None
    assert ds.owner_required_problem(400, {"error": "owner_required", "can_act_for": [A.upper(), B]}, [A, B]) is None
    assert B in ds.owner_required_problem(400, {"error": "owner_required", "can_act_for": [A]}, [A, B])
    assert "got 200" in ds.owner_required_problem(200, {}, [A, B])


def test_listing_entry_and_problem():
    body = {"can_act_for": [{"owner": "B@x.example", "status": "active"}], "acting_for_me": []}
    assert ds.listing_entry(body, B)["status"] == "active"
    assert ds.listing_problem(body, B, "active") is None
    assert "access_lost" in ds.listing_problem(body, B, "access_lost")
    assert ds.listing_problem({"can_act_for": []}, B, None) is None
    assert "listed" in ds.listing_problem(body, B, None)
    assert "not listed" in ds.listing_problem({"can_act_for": []}, B, "active")


# =============================================================================
# The reconsent_required check: stripping the delegation scopes from A's grant
# =============================================================================


def test_strip_delegation_scopes_google():
    raw = ("https://www.googleapis.com/auth/calendar.events "
           "https://www.googleapis.com/auth/calendar.calendarlist "
           "https://www.googleapis.com/auth/gmail.settings.basic openid")
    out = ds.strip_delegation_scopes("google", raw)
    assert out == "https://www.googleapis.com/auth/calendar.events openid"


def test_strip_delegation_scopes_microsoft_both_forms():
    raw = ("openid Calendars.ReadWrite https://graph.microsoft.com/Calendars.ReadWrite.Shared "
           "User.ReadBasic.All offline_access")
    out = ds.strip_delegation_scopes("microsoft", raw)
    assert out == "openid Calendars.ReadWrite offline_access"


def test_strip_delegation_scopes_reports_nothing_to_strip():
    assert ds.strip_delegation_scopes("google", "openid") == "openid"
    assert ds.has_delegation_scopes("google", "openid") is False
    assert ds.has_delegation_scopes(
        "microsoft", "Calendars.ReadWrite.Shared https://graph.microsoft.com/User.ReadBasic.All") is True


# =============================================================================
# D1 state and cleanup SQL
# =============================================================================


def test_state_sql_reads_only_and_names_every_column():
    sql = ds.state_sql(A, "o'brien@x.example")
    assert sql.lstrip().upper().startswith("SELECT")
    for kw in ("DELETE", "UPDATE", "INSERT", "DROP"):
        assert kw not in sql.upper()
    assert "'o''brien@x.example'" in sql
    for col in ds.STATE_KEYS:
        assert f" AS {col}" in sql


class _FakeD1:
    """Just enough SQL for teardown: delegations rows, DELETE ... IN (...)."""

    def __init__(self, rows):
        self.rows = list(rows)  # (owner_subject, delegate_subject)
        self.sql: list[str] = []

    def _in(self, sql, col):
        import re as _re
        m = _re.search(col + r" IN \(([^)]*)\)", sql)
        return {x.strip().strip("'") for x in m.group(1).split(",")} if m else set()

    def query(self, sql):
        self.sql.append(sql)
        if "FROM delegations" in sql:
            cast = self._in(sql, "owner_subject")
            return [{"n": sum(1 for o, d in self.rows if o in cast or d in cast)}]
        return []

    def execute(self, sql):
        self.sql.append(sql)
        if sql.startswith("DELETE FROM delegations"):
            cast = self._in(sql, "owner_subject")
            self.rows = [(o, d) for o, d in self.rows if o not in cast and d not in cast]


def test_teardown_leaves_no_delegations_row_for_the_cast(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    d1 = _FakeD1([(B, A), ("other@x.example", "else@x.example")])
    rse = ds._load_reset()
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    monkeypatch.setattr(ds, "_load_reset", lambda: rse)
    smoke = ds.DelegationSmoke(env, d1=d1, sa=None, sb=None, http=None)
    smoke.b_subject = B
    monkeypatch.setattr(smoke, "_teardown_events", lambda: None)
    monkeypatch.setattr(smoke, "_teardown_sharing", lambda: None)
    smoke.teardown()
    assert d1.rows == [("other@x.example", "else@x.example")]


def test_teardown_task_deletes_match_the_title_inside_the_body_json(monkeypatch):
    # tasks has no title column: the title lives in the body JSON. A
    # `title LIKE` delete fails on D1 with "no such column: title".
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    d1 = _FakeD1([])
    rse = ds._load_reset()
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    monkeypatch.setattr(ds, "_load_reset", lambda: rse)
    smoke = ds.DelegationSmoke(env, d1=d1, sa=None, sb=None, http=None)
    smoke.b_subject = B
    monkeypatch.setattr(smoke, "_teardown_events", lambda: None)
    monkeypatch.setattr(smoke, "_teardown_sharing", lambda: None)
    smoke.teardown()
    deletes = [s for s in d1.sql if s.startswith("DELETE FROM tasks")]
    assert len(deletes) == 2
    for sql in deletes:
        assert " title LIKE" not in sql
        assert "json_extract(body, '$.title') LIKE '[dlg-smoke]%'" in sql


def _poll_smoke(monkeypatch, plans):
    """A smoke whose /v1/plans/latest answers from `plans` (None = no plan yet)."""
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    it = iter(plans)

    def as_b(method, path, **k):
        p = next(it, None)
        return httpx.Response(200, json={"plan": p}, request=httpx.Request(method, "https://x/" + path))

    monkeypatch.setattr(smoke, "as_b", as_b)
    return smoke


def test_wait_for_plan_nudges_once_when_no_replan_appears(monkeypatch):
    # Google sometimes holds a push for minutes (dev, 2026-11-03, one clean
    # channel): one follow-up edit gives it a fresh change to report.
    nudges: list[int] = []
    plan = {"plan_hash": "new", "render_snapshot": {}}
    smoke = _poll_smoke(monkeypatch, [None] * 15 + [plan])
    got = smoke.wait_for_plan("c", "old", 240.0, nudge=lambda: nudges.append(1))
    assert got == plan
    assert nudges == [1]


def test_wait_for_plan_does_not_nudge_when_the_replan_is_prompt(monkeypatch):
    nudges: list[int] = []
    plan = {"plan_hash": "new", "render_snapshot": {}}
    smoke = _poll_smoke(monkeypatch, [None, plan])
    smoke.wait_for_plan("c", "old", 240.0, nudge=lambda: nudges.append(1))
    assert nudges == []


def test_wait_for_plan_accepts_the_same_hash_rewritten_after_since(monkeypatch):
    # P37's Busy half: moving the conflict 30 min need not move any chunk, so
    # the replan can hash the same as the baseline; the row is rewritten with
    # a fresh snapshot (dev, 2026-11-03: baseline 1a1398fb… rewritten 03:46:45).
    old = {"plan_hash": "same", "created_at": "2026-11-03T03:44:00.000Z", "render_snapshot": {}}
    new = {"plan_hash": "same", "created_at": "2026-11-03T03:46:45.657Z", "render_snapshot": {}}
    smoke = _poll_smoke(monkeypatch, [old, old, new])
    got = smoke.wait_for_plan("c", "same", 240.0, since="2026-11-03T03:45:20+00:00")
    assert got == new


def test_wait_for_plan_without_since_still_needs_a_new_hash(monkeypatch):
    same = {"plan_hash": "same", "created_at": "2026-11-03T03:46:45.657Z", "render_snapshot": {}}
    smoke = _poll_smoke(monkeypatch, [same] * 1000)
    with pytest.raises(AssertionError):
        smoke.wait_for_plan("c", "same", 240.0)


def test_p37_busy_half_waits_for_a_rewrite_since_the_move(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t1", "t2"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "b0"})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda s, e, tag: "ev-c")
    monkeypatch.setattr(smoke, "listing", lambda client=None: {})
    monkeypatch.setattr(smoke, "_restore_private_access", lambda: None)
    monkeypatch.setattr(ds, "snapshot_title_problem", lambda *a: None)
    monkeypatch.setattr(ds, "listing_entry", lambda *a: {})
    monkeypatch.setattr(smoke, "await_access_role", lambda *a, **k: None)
    monkeypatch.setattr(smoke, "_p37_mail", lambda *a, **k: "m")

    class _BCal:
        _token = "tok"

        def create_event(self, *a, **k):
            return "ev-private"

    class _GL:
        def __init__(self, *a):
            pass

        def set_acl_role(self, cal, grantee, role):
            return httpx.Response(200, json={"role": role}, request=httpx.Request("PUT", "https://g/acl"))

        def close(self):
            pass

    order: list[str] = []

    class _ACal:
        def move_event(self, *a):
            order.append("move")

        def close(self):
            pass

    smoke.b_cal_cached = _BCal()
    monkeypatch.setattr(ds, "GoogleCalendarList", _GL)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _ACal())
    calls: list[dict] = []

    def wait(covers, not_hash, timeout_s, nudge=None, since=None):
        calls.append({"not_hash": not_hash, "since": since})
        order.append("wait")
        return {"plan_hash": "p1", "render_snapshot": {}}

    monkeypatch.setattr(smoke, "wait_for_plan", wait)
    smoke.p37()
    assert calls[0]["since"] is None
    assert calls[1]["not_hash"] == "p1" and calls[1]["since"] is not None
    assert order == ["wait", "move", "wait"]


def test_teardown_deletes_b_private_event_with_b_cached_token(monkeypatch):
    # After P37 lowers A to writerWithoutPrivateAccess (and fails before the
    # restore), A's token can't delete B's private event: they piled up on
    # B's calendar across runs.
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None)
    deleted: list[tuple[str, str]] = []

    class _Cal:
        def __init__(self, who):
            self.who = who

        def list_events(self, *a):
            return []

        def delete_event(self, ev_id):
            deleted.append((self.who, ev_id))

    smoke.b_cal_cached = _Cal("B")
    smoke.private_event_id = "ev-private"
    smoke.events_on_b = ["ev-c"]
    monkeypatch.setattr(smoke, "_b_calendar_client", lambda: _Cal("A"))
    smoke._teardown_events()
    assert ("B", "ev-private") in deleted
    assert ("A", "ev-private") not in deleted
    assert ("A", "ev-c") in deleted


def test_wait_for_plan_still_times_out_after_the_nudge(monkeypatch):
    nudges: list[int] = []
    smoke = _poll_smoke(monkeypatch, [None] * 1000)
    with pytest.raises(AssertionError, match="within 240s"):
        smoke.wait_for_plan("c", "old", 240.0, nudge=lambda: nudges.append(1))
    assert nudges == [1]


def test_d3_nudges_by_touching_the_conflict_event(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    smoke.d2_chunk = ("2026-11-09T22:00:00+00:00", "2026-11-09T23:00:00+00:00")
    smoke.d2_plan = "h0"
    counts = iter([1, 2])
    monkeypatch.setattr(smoke, "state", lambda: {"b_plans": next(counts)})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda s, e, tag: "ev-conflict")
    touched: list[str] = []
    monkeypatch.setattr(smoke, "touch_event_on_b", lambda ev: touched.append(ev))

    def wait(covers, not_hash, timeout_s, nudge=None):
        nudge()
        return {"plan_hash": "h1"}

    monkeypatch.setattr(smoke, "wait_for_plan", wait)
    smoke.d3()
    assert touched == ["ev-conflict"]


def test_touch_event_on_b_patches_only_the_description(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    cal = _StopCal(200)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: cal)
    smoke.touch_event_on_b("ev-1")
    (method, url, body), = cal.calls
    assert method == "PATCH" and url.endswith("/events/ev-1")
    assert set(body) == {"description"}


def test_rotation_warning_names_a_when_its_refresh_token_changed():
    class _C:
        refresh_token = "new"

    lines = ds.rotation_warnings({"A": _C()}, {"A_REFRESH": "old"}, "google", "https://dev")
    assert len(lines) == 1 and "A" in lines[0] and "re-mint" in lines[0]
    assert "new" not in lines[0] and "old" not in lines[0]  # never prints a token
    assert ds.rotation_warnings({"A": _C()}, {"A_REFRESH": "new"}, "google", "https://dev") == []


@pytest.mark.parametrize("provider,stem", [("google", "A_DLG"), ("microsoft", "MS_A_DLG")])
def test_rotation_warning_for_a_re_mints_the_delegation_slot(provider, stem):
    class _C:
        refresh_token = "new"

    env = {"A_REFRESH": "old", "A_CLIENT_ID": "smoke-cli-delegation"}
    lines = ds.rotation_warnings({"A": _C()}, env, provider, "https://dev")
    assert len(lines) == 1
    assert "bin/mu-smoke-login.py A_DLG" in lines[0] and "--client-id smoke-cli-delegation" in lines[0]
    assert stem in lines[0]


class _StopCal:
    """Records Google calls (channels.stop, event PATCH); answers `status`."""

    BASE = "https://www.googleapis.com/calendar/v3"
    _calendar_id = "b@x.example"

    def __init__(self, status=204):
        self.status, self.calls = status, []

    def _authed(self, method, url, **kw):
        self.calls.append((method, url, kw.get("json")))
        req = httpx.Request(method, url)
        return httpx.Response(self.status, request=req)

    def close(self):
        pass


def test_sigterm_becomes_an_interrupt_so_teardown_runs():
    # An interrupted run under `op run` got SIGTERM, and Python's default
    # SIGTERM exits without running finally: blocks, so teardown never ran
    # (ms, 2026-11-03: the pair, B's task and B's sync row were left behind).
    import signal
    old = signal.getsignal(signal.SIGTERM)
    try:
        ds.install_termination_handler()
        handler = signal.getsignal(signal.SIGTERM)
        with pytest.raises(KeyboardInterrupt):
            handler(signal.SIGTERM, None)
    finally:
        signal.signal(signal.SIGTERM, old)


def test_main_tears_down_when_the_run_is_interrupted(monkeypatch):
    _set_env(monkeypatch)
    torn: list[int] = []

    class _C:
        refresh_token = "A-refresh"

        def close(self):
            pass

    monkeypatch.setattr(ds, "_preflight_clients", lambda p, e: ({"A": _C(), "B": _C()}, None))
    monkeypatch.setattr(ds, "preflight", lambda *a, **k: [])
    monkeypatch.setattr(ds, "install_termination_handler", lambda: None)

    def interrupted(steps):
        raise KeyboardInterrupt

    monkeypatch.setattr(ds, "run_steps", interrupted)
    monkeypatch.setattr(ds.DelegationSmoke, "teardown", lambda self: torn.append(1))
    with pytest.raises(KeyboardInterrupt):
        ds.main([])
    assert torn == [1]


def test_stop_google_channel_posts_channels_stop():
    cal = _StopCal(204)
    assert ds.stop_google_channel(cal, "ch-1", "res-1") is True
    assert cal.calls == [("POST", "https://www.googleapis.com/calendar/v3/channels/stop",
                          {"id": "ch-1", "resourceId": "res-1"})]


def test_stop_google_channel_treats_404_as_already_gone():
    assert ds.stop_google_channel(_StopCal(404), "ch-1", "res-1") is False


def test_stop_google_channel_raises_on_other_errors():
    with pytest.raises(httpx.HTTPStatusError):
        ds.stop_google_channel(_StopCal(500), "ch-1", "res-1")


class _SyncD1(_FakeD1):
    """_FakeD1 plus B's calendar_sync row."""

    def __init__(self, rows, sync):
        super().__init__(rows)
        self.sync = sync

    def query(self, sql):
        if "FROM calendar_sync" in sql:
            self.sql.append(sql)
            return [self.sync] if self.sync else []
        return super().query(sql)


def _teardown_smoke(monkeypatch, sync, provider="google"):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ(provider)
    d1 = _SyncD1([(B, A)], sync)
    rse = ds._load_reset()
    monkeypatch.setattr(rse._smoke_lib, "d1_for_db_id", lambda *a: d1)
    monkeypatch.setattr(ds, "_load_reset", lambda: rse)
    smoke = ds.DelegationSmoke(env, d1=d1, sa=None, sb=None, http=None)
    smoke.b_subject = B
    monkeypatch.setattr(smoke, "_teardown_events", lambda: None)
    monkeypatch.setattr(smoke, "_teardown_sharing", lambda: None)
    stops: list[tuple[str, str]] = []

    def fake_stop(cal, ch, res):
        stops.append((ch, res))
        d1.sql.append(f"STOP {ch}")
        return True

    monkeypatch.setattr(ds, "stop_google_channel", fake_stop)
    monkeypatch.setattr(ds, "CalendarClient", lambda *a, **k: _StopCal())
    return smoke, d1, stops


def test_teardown_stops_the_channel_a_armed_before_wiping_the_pair(monkeypatch):
    # Teardown used to wipe the pair straight from D1, leaving A's channel on
    # B's calendar live; B's next sign-in then logged channel_stop_skipped
    # (credential_missing) and the channels piled up across runs (dev,
    # 2026-11-03: seven live channels on B's calendar).
    smoke, d1, stops = _teardown_smoke(monkeypatch, {
        "channel_id": "ch-a", "channel_resource_id": "res-b", "credential_subject": A})
    smoke.teardown()
    assert stops == [("ch-a", "res-b")]
    stop_at = d1.sql.index("STOP ch-a")
    wipe_at = next(i for i, s in enumerate(d1.sql) if s.startswith("DELETE FROM delegations"))
    assert stop_at < wipe_at


def test_teardown_leaves_b_own_channel_alone(monkeypatch):
    smoke, _, stops = _teardown_smoke(monkeypatch, {
        "channel_id": "ch-b", "channel_resource_id": "res-b", "credential_subject": None})
    smoke.teardown()
    assert stops == []


def test_stop_channels_mode_stops_each_listed_channel_with_a_token(monkeypatch):
    _set_env(monkeypatch)
    stops: list[tuple[str, str]] = []
    monkeypatch.setattr(ds, "_preflight_clients", lambda p, e: ({"A": object()}, None))
    monkeypatch.setattr(ds, "CalendarClient", lambda *a, **k: _StopCal())
    monkeypatch.setattr(ds, "stop_google_channel", lambda cal, ch, res: stops.append((ch, res)) or True)
    rc = ds.main(["--stop-channels", "ch-1, ch-2", "--resource-id", "res-b"])
    assert rc == 0
    assert stops == [("ch-1", "res-b"), ("ch-2", "res-b")]


def test_stop_channels_mode_needs_a_resource_id(monkeypatch):
    _set_env(monkeypatch)
    with pytest.raises(SystemExit):
        ds.main(["--stop-channels", "ch-1"])


def test_stop_graph_subscription_deletes_the_subscription():
    cal = _StopCal(204)
    assert ds.stop_graph_subscription(cal, "sub/1") is True
    assert cal.calls == [("DELETE", "https://graph.microsoft.com/v1.0/subscriptions/sub%2F1", None)]


@pytest.mark.parametrize("status", [404, 410])
def test_stop_graph_subscription_treats_gone_as_already_gone(status):
    assert ds.stop_graph_subscription(_StopCal(status), "sub-1") is False


def test_stop_graph_subscription_raises_on_other_errors():
    with pytest.raises(httpx.HTTPStatusError):
        ds.stop_graph_subscription(_StopCal(403), "sub-1")


def _graph_teardown_smoke(monkeypatch, sync):
    smoke, d1, _ = _teardown_smoke(monkeypatch, sync, provider="microsoft")
    deletes: list[str] = []

    def fake_delete(cal, sub):
        deletes.append(sub)
        d1.sql.append(f"DELETE SUB {sub}")
        return True

    monkeypatch.setattr(ds, "stop_graph_subscription", fake_delete)
    monkeypatch.setattr(ds, "GraphCalendarClient", lambda *a, **k: _StopCal())
    return smoke, d1, deletes


def test_teardown_deletes_the_graph_subscription_a_armed_before_wiping_the_pair(monkeypatch):
    # Microsoft stores the subscription id as channel_id with an empty
    # resource id; teardown used to skip Microsoft entirely, so A's
    # subscription on B's calendar lived until Graph expired it (ms, 2026-11-03).
    smoke, d1, deletes = _graph_teardown_smoke(monkeypatch, {
        "channel_id": "sub-a", "channel_resource_id": "", "credential_subject": A})
    smoke.teardown()
    assert deletes == ["sub-a"]
    del_at = d1.sql.index("DELETE SUB sub-a")
    wipe_at = next(i for i, s in enumerate(d1.sql) if s.startswith("DELETE FROM delegations"))
    assert del_at < wipe_at


def test_teardown_leaves_b_own_graph_subscription_alone(monkeypatch):
    smoke, _, deletes = _graph_teardown_smoke(monkeypatch, {
        "channel_id": "sub-b", "channel_resource_id": "", "credential_subject": None})
    smoke.teardown()
    assert deletes == []


def test_stop_channels_mode_microsoft_deletes_subscriptions_without_a_resource_id(monkeypatch):
    _set_env(monkeypatch)
    deletes: list[str] = []
    monkeypatch.setattr(ds, "_preflight_clients", lambda p, e: ({"A": object()}, None))
    monkeypatch.setattr(ds, "GraphCalendarClient", lambda *a, **k: _StopCal())
    monkeypatch.setattr(ds, "stop_graph_subscription", lambda cal, sub: deletes.append(sub) or True)
    monkeypatch.setattr(ds, "stop_google_channel", lambda *a: pytest.fail("Google stop on microsoft"))
    rc = ds.main(["--provider", "microsoft", "--stop-channels", "sub-1,sub-2"])
    assert rc == 0
    assert deletes == ["sub-1", "sub-2"]


def test_stop_channels_mode_microsoft_refuses_a_resource_id(monkeypatch):
    _set_env(monkeypatch)
    with pytest.raises(SystemExit):
        ds.main(["--provider", "microsoft", "--stop-channels", "sub-1", "--resource-id", "res"])


class _ShareCal:
    """A's client on B's calendar: 404s for the first `fails` lists."""

    def __init__(self, log, fails, status=404):
        self.log, self.fails, self.status = log, fails, status

    def list_events(self, tmin, tmax):
        self.log.append("list")
        if len(self.log) <= self.fails:
            req = httpx.Request("GET", "https://www.googleapis.com/calendar/v3/calendars/b/events")
            raise httpx.HTTPStatusError("nf", request=req, response=httpx.Response(self.status, request=req))
        return []

    def close(self):
        pass


def test_wait_for_share_retries_until_a_can_list_b_calendar(monkeypatch):
    # A fresh share takes a few seconds to reach Google's events backend: an
    # act-as resolve right after it saw 404 notFound while calendarList said
    # writer (dev, 2026-11-03).
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    log: list[str] = []
    sleeps: list[float] = []
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=sleeps.append)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _ShareCal(log, fails=2))
    smoke.wait_for_share()
    assert log == ["list", "list", "list"]
    assert len(sleeps) == 2


def test_wait_for_share_gives_up_with_a_clear_error(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    log: list[str] = []
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _ShareCal(log, fails=10_000))
    with pytest.raises(AssertionError, match="B's calendar"):
        smoke.wait_for_share()
    assert 1 < len(log) < 10_000


def test_wait_for_share_does_not_swallow_other_errors(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _ShareCal([], fails=1, status=500))
    with pytest.raises(httpx.HTTPStatusError):
        smoke.wait_for_share()


def test_p1_waits_for_the_share_before_offboarding_b(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    order: list[str] = []

    class _CalB:
        def _get_token(self):
            pass

        def insert_acl(self, *a, **k):
            order.append("share")

    class _SA:
        def request(self, method, path, **k):
            order.append(path)
            return httpx.Response(200, json={"subject": B})

    class _Reset:
        @staticmethod
        def purge_deactivated_user(*a, **k):
            return True

    class _D1:
        def query(self, sql):
            return [{"n": 0}]

    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", lambda *a: _CalB())
    monkeypatch.setattr(ds, "_load_reset", lambda: _Reset)
    smoke = ds.DelegationSmoke(env, d1=_D1(), sa=_SA(), sb=None, http=None, sleep=lambda s: None)
    monkeypatch.setattr(smoke, "_share_google", lambda cal, role: order.append("share"))
    monkeypatch.setattr(smoke, "wait_for_share", lambda: order.append("wait"))
    smoke.p1()
    assert order == ["share", "wait", "/admin/offboard"]


def test_d3_reads_the_plan_baseline_before_the_conflict(monkeypatch):
    # A fast push could land the replan between the conflict and a count read
    # taken after it, and the "new proposed_plans row" check would then fail.
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    order: list[str] = []
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)
    smoke.d2_chunk = ("2026-11-09T22:00:00+00:00", "2026-11-09T23:00:00+00:00")
    smoke.d2_plan = "h0"
    plans = iter([1, 2, 2])
    monkeypatch.setattr(smoke, "state", lambda: order.append("state") or {"b_plans": next(plans)})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda *a: order.append("conflict") or "ev")
    monkeypatch.setattr(smoke, "wait_for_plan", lambda *a, **k: order.append("wait") or {"plan_hash": "h1"})
    smoke.d3()
    assert order.index("state") < order.index("conflict")
    assert smoke.d3_plan == "h1"


# =============================================================================
# Render snapshot (decision 37), calendar stamps, mail
# =============================================================================


SLOT = "2026-11-09T09:00:00Z"


def _snap(titles):
    return {"days": [{"date": "2026-11-09",
                      "before": [{"title": t, "start": SLOT, "role": "existing", "origin": "own_event"}
                                 for t in titles],
                      "after": []}]}


def test_snapshot_title_problem_visible():
    assert ds.snapshot_title_problem(_snap(["[dlg-smoke] private x", "Busy"]), "[dlg-smoke] private x", True,
                                     SLOT) is None
    assert "not shown" in ds.snapshot_title_problem(_snap(["Busy"]), "[dlg-smoke] private x", True, SLOT)


def test_snapshot_title_problem_hidden():
    assert ds.snapshot_title_problem(_snap(["Busy"]), "[dlg-smoke] private x", False, SLOT) is None
    assert "leaked" in ds.snapshot_title_problem(_snap(["[dlg-smoke] private x"]), "[dlg-smoke] private x", False,
                                                 SLOT)
    # Vacuity guard: an empty snapshot has no "Busy" entry to stand for the event.
    assert "Busy" in ds.snapshot_title_problem(_snap([]), "[dlg-smoke] private x", False, SLOT)


@pytest.mark.parametrize("trigger", ["api", "monday-cron"])
def test_snapshot_title_problem_takes_a_string_trigger(trigger):
    # An agent-confirm client's resolve renders trigger "api", a string: P37's
    # act-as resolve under smoke-cli-delegation produced one and the check
    # crashed with AttributeError (ms, 2026-11-04).
    snap = {**_snap(["Busy"]), "trigger": trigger}
    assert ds.snapshot_title_problem(snap, "[dlg-smoke] private x", False, SLOT) is None


GRAPH_PERMS = "https://graph.microsoft.com/v1.0/me/calendar/calendarPermissions"
ALL_ROLES = ("read", "write", "delegateWithoutPrivateEventAccess", "delegateWithPrivateEventAccess")


class _GraphPerms:
    """B's own Graph client over a live calendarPermissions list: GET lists,
    POST creates, PATCH sets the role, DELETE removes. `refuse` maps
    (method, role) -> (status, Graph error code); (method, None) refuses
    every call of that method."""

    def __init__(self, perms=(), refuse=None, created_allowed=ALL_ROLES):
        self.perms = [dict(p) for p in perms]
        self.refuse = refuse or {}
        self.created_allowed = list(created_allowed)
        self.calls: list[tuple[str, str, dict | None]] = []

    def _authed(self, method, url, **kw):
        from urllib.parse import unquote
        body = kw.get("json")
        self.calls.append((method, url, body))
        req = httpx.Request(method, url)
        hit = self.refuse.get((method, (body or {}).get("role"))) or self.refuse.get((method, None))
        if hit:
            status, code = hit
            return httpx.Response(status, request=req, json={"error": {"code": code, "message": "refused"}})
        if method == "GET":
            return httpx.Response(200, request=req, json={"value": self.perms})
        if method == "POST":
            p = {"id": f"perm/{len(self.perms) + 1}", "role": body["role"], "allowedRoles": self.created_allowed,
                 "emailAddress": body["emailAddress"], "isRemovable": True}
            self.perms.append(p)
            return httpx.Response(201, request=req, json=p)
        pid = unquote(url.rsplit("/", 1)[1])
        p = next(x for x in self.perms if x["id"] == pid)
        if method == "PATCH":
            p["role"] = body["role"]
            return httpx.Response(200, request=req, json=p)
        self.perms.remove(p)
        return httpx.Response(204, request=req)

    def role_of(self, addr):
        return next((p["role"] for p in self.perms
                     if p["emailAddress"]["address"].lower() == addr.lower()), None)


def _perm(addr, role, allowed=ALL_ROLES, pid="perm/1"):
    return {"id": pid, "role": role, "allowedRoles": list(allowed), "isRemovable": True,
            "emailAddress": {"name": "A", "address": addr}}


def test_ensure_graph_delegate_creates_a_missing_delegate_with_private_access():
    cal = _GraphPerms([_perm("other@x.example", "read", pid="perm/0")])
    assert ds.ensure_graph_delegate(cal, A, "private") == "created"
    assert cal.calls == [
        ("GET", GRAPH_PERMS, None),
        ("POST", GRAPH_PERMS, {"emailAddress": {"address": A, "name": A}, "isInsideOrganization": True,
                               "isRemovable": True, "role": "delegateWithPrivateEventAccess"}),
    ]


def test_ensure_graph_delegate_leaves_a_matching_entry_alone():
    cal = _GraphPerms([_perm("A@X.example", "delegateWithPrivateEventAccess")])
    assert ds.ensure_graph_delegate(cal, A, "private") == "unchanged"
    assert [c[0] for c in cal.calls] == ["GET"]


@pytest.mark.parametrize("state,have,want", [
    ("no_private", "delegateWithPrivateEventAccess", "delegateWithoutPrivateEventAccess"),
    ("private", "delegateWithoutPrivateEventAccess", "delegateWithPrivateEventAccess"),
])
def test_ensure_graph_delegate_patches_the_private_items_role(state, have, want):
    cal = _GraphPerms([_perm("Other@x.example", "read", pid="perm/0"), _perm("A@X.example", have)])
    assert ds.ensure_graph_delegate(cal, A, state) == "patched"
    assert cal.calls[-1] == ("PATCH", f"{GRAPH_PERMS}/perm%2F1", {"role": want})
    assert cal.role_of(A) == want


def test_ensure_graph_delegate_replaces_a_plain_share_with_a_delegate():
    # A plain Editor share offers no delegate roles: the private-items flag
    # only exists on a delegate, so the share is removed and A added again.
    cal = _GraphPerms([_perm(A, "write", allowed=("read", "write"))])
    assert ds.ensure_graph_delegate(cal, A, "no_private") == "created"
    assert [c[0] for c in cal.calls] == ["GET", "DELETE", "POST"]
    assert cal.calls[1][1] == f"{GRAPH_PERMS}/perm%2F1"
    assert cal.role_of(A) == "delegateWithoutPrivateEventAccess"


def test_ensure_graph_delegate_absent_deletes_a_or_does_nothing():
    cal = _GraphPerms([_perm("other@x.example", "read", pid="perm/0"), _perm(A, "delegateWithPrivateEventAccess")])
    assert ds.ensure_graph_delegate(cal, A, "absent") == "deleted"
    assert cal.calls[-1] == ("DELETE", f"{GRAPH_PERMS}/perm%2F1", None)
    assert cal.role_of(A) is None and cal.role_of("other@x.example") == "read"
    again = _GraphPerms([_perm("other@x.example", "read", pid="perm/0")])
    assert ds.ensure_graph_delegate(again, A, "absent") == "unchanged"
    assert [c[0] for c in again.calls] == ["GET"]


def test_ensure_graph_delegate_falls_back_to_a_write_share_then_patches_when_create_refuses_the_role():
    # Graph's docs don't say whether POST takes a delegate role: on a 400 the
    # harness creates a plain "write" entry and PATCHes it to the delegate role.
    cal = _GraphPerms(refuse={("POST", "delegateWithPrivateEventAccess"): (400, "ErrorInvalidParameter")})
    assert ds.ensure_graph_delegate(cal, A, "private") == "created"
    assert [(c[0], (c[2] or {}).get("role")) for c in cal.calls] == [
        ("GET", None), ("POST", "delegateWithPrivateEventAccess"), ("POST", "write"),
        ("PATCH", "delegateWithPrivateEventAccess")]
    assert cal.role_of(A) == "delegateWithPrivateEventAccess"


def test_ensure_graph_delegate_names_status_and_code_when_the_fallback_is_refused_too():
    cal = _GraphPerms(refuse={("POST", None): (400, "ErrorInvalidParameter")})
    with pytest.raises(AssertionError, match=r"400.*ErrorInvalidParameter"):
        ds.ensure_graph_delegate(cal, A, "private")


def test_ensure_graph_delegate_fails_when_the_fallback_share_offers_no_delegate_role():
    cal = _GraphPerms(refuse={("POST", "delegateWithPrivateEventAccess"): (400, "ErrorInvalidParameter")},
                      created_allowed=("read", "write"))
    with pytest.raises(AssertionError, match="delegate"):
        ds.ensure_graph_delegate(cal, A, "private")


def test_ensure_graph_delegate_fails_cleanly_when_the_fallback_reply_has_no_id(monkeypatch):
    # A KeyError here escaped P37's restore, which only catches
    # AssertionError/HTTP errors (review of 51e6b6c7).
    cal = _GraphPerms(refuse={("POST", "delegateWithPrivateEventAccess"): (400, "ErrorInvalidParameter")})
    real = cal._authed

    def no_id(method, url, **kw):
        r = real(method, url, **kw)
        if method == "POST" and r.status_code in (200, 201):
            return httpx.Response(201, request=r.request, json={"role": "write"})
        return r

    cal._authed = no_id
    with pytest.raises(AssertionError, match="no id"):
        ds.ensure_graph_delegate(cal, A, "private")


def test_ensure_graph_delegate_does_not_fall_back_on_other_refusals():
    cal = _GraphPerms(refuse={("POST", None): (403, "ErrorAccessDenied")})
    with pytest.raises(AssertionError, match=r"403.*ErrorAccessDenied"):
        ds.ensure_graph_delegate(cal, A, "private")
    assert [c[0] for c in cal.calls] == ["GET", "POST"]


@pytest.mark.parametrize("method,state,perms", [
    ("GET", "private", []),
    ("PATCH", "no_private", [_perm(A, "delegateWithPrivateEventAccess")]),
    ("DELETE", "absent", [_perm(A, "delegateWithPrivateEventAccess")]),
])
def test_ensure_graph_delegate_names_status_and_code_on_a_refusal(method, state, perms):
    cal = _GraphPerms(perms, refuse={(method, None): (403, "ErrorAccessDenied")})
    with pytest.raises(AssertionError, match=rf"{method}.*403.*ErrorAccessDenied"):
        ds.ensure_graph_delegate(cal, A, state)


def test_ensure_graph_delegate_rejects_an_unknown_state():
    with pytest.raises(ValueError):
        ds.ensure_graph_delegate(_GraphPerms(), A, "editor")


def test_no_operator_prompt_is_left_outside_the_send_on_behalf_opt_in():
    # The whole Microsoft ladder runs unattended: the sharing changes go
    # through Graph; only M.SOB (no Graph API for Send on Behalf) still asks,
    # and only when DELEGATION_SMOKE_SOB=1.
    import re as _re
    src = (BIN / "delegation-smoke.py").read_text()
    body = src.split("    def m_sob(self)", 1)[1].split("\n    # -- ", 1)[0]
    rest = src.replace(body, "")
    assert not _re.findall(r"\b_prompt\(", rest.split("def _prompt(", 1)[1])
    assert "_prompt(" in body


def _ms_smoke(monkeypatch, **env_over):
    _set_env(monkeypatch)
    for k, v in env_over.items():
        monkeypatch.setenv(k, v)
    env = ds.SmokeEnv.from_environ("microsoft")
    return ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)


# -- the sharing invitation A may get when the harness creates the entry ----


def _msg(subject, sender="someone@x.example"):
    return {"subject": subject, "from": {"emailAddress": {"address": sender}}}


def test_sharing_invites_matches_sharing_or_delegate_mail_and_mail_from_b():
    msgs = [_msg("B has shared their calendar with you"), _msg("You've been added as a delegate"),
            _msg("Lunch?", sender="B@x.example"), _msg("[dlg-smoke] replan"), _msg("Invitation: sharing"),
            # Optical's own mail is never the provider's invitation, even sent from B's mailbox.
            _msg("You can no longer act for someone in Optical"), _msg("Confirm: commit a plan", sender=B)]
    got = ds.sharing_invites(msgs, [B])
    assert got == ["B has shared their calendar with you", "You've been added as a delegate", "Lunch?",
                   "Invitation: sharing"]


class _Inbox:
    def __init__(self, batches):
        self.batches, self.reads = list(batches), 0

    def since(self, t0):
        self.reads += 1
        return self.batches.pop(0) if self.batches else []

    def close(self):
        pass


def test_observe_invite_after_a_create_expects_one_and_waits_for_it(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    inbox = _Inbox([[], [_msg("B has shared their calendar with you")]])
    monkeypatch.setattr(ds, "GraphInbox", lambda sched: inbox)
    smoke.observe_invite("P1", "created", 0)
    assert inbox.reads == 2
    note = smoke.notes[-1]
    assert "P1" in note and "expected" in note and "not expected" not in note and "1 " in note


def test_observe_invite_after_no_create_expects_none_and_reads_once(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    inbox = _Inbox([[]])
    monkeypatch.setattr(ds, "GraphInbox", lambda sched: inbox)
    smoke.observe_invite("P1", "unchanged", 0)
    assert inbox.reads == 1
    assert "not expected" in smoke.notes[-1] and "0 " in smoke.notes[-1]


def test_observe_invite_records_an_unexpected_invitation(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    monkeypatch.setattr(ds, "GraphInbox", lambda sched: _Inbox([[_msg("Sharing invitation")]]))
    smoke.observe_invite("P1", "patched", 0)
    assert "not expected" in smoke.notes[-1] and "Sharing invitation" in smoke.notes[-1]


def test_observe_invite_never_fails_the_step(monkeypatch):
    smoke = _ms_smoke(monkeypatch)

    class _Dead:
        def since(self, t0):
            raise lib.MailScopeError("Mail.Read missing")

        def close(self):
            pass

    monkeypatch.setattr(ds, "GraphInbox", lambda sched: _Dead())
    smoke.observe_invite("P1", "created", 0)
    assert "unreadable" in smoke.notes[-1]


# -- P1, P37, D6 and teardown ensure the delegate through Graph -------------


def _p1_fakes(monkeypatch, smoke, order, outcome="created"):
    class _CalB:
        def _get_token(self):
            order.append("token")

    class _SA:
        def request(self, method, path, **k):
            order.append(path)
            return httpx.Response(200, json={"subject": B})

    class _Reset:
        @staticmethod
        def purge_deactivated_user(*a, **k):
            return True

    class _D1:
        def query(self, sql):
            return [{"n": 0}]

    cal = _CalB()
    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", lambda *a: cal)
    monkeypatch.setattr(ds, "_load_reset", lambda: _Reset)
    monkeypatch.setattr(ds, "_prompt", lambda *a: pytest.fail("prompted"))
    smoke.sa, smoke.d1 = _SA(), _D1()
    monkeypatch.setattr(ds, "ensure_graph_delegate",
                        lambda c, a, state: order.append(("ensure", c is cal, a, state)) or outcome)
    monkeypatch.setattr(smoke, "wait_for_share", lambda: order.append("wait"))
    monkeypatch.setattr(smoke, "observe_invite", lambda step, out, t0: order.append(("invite", step, out)))
    return cal


@pytest.mark.parametrize("outcome", ["created", "unchanged", "patched"])
def test_p1_microsoft_ensures_a_private_delegate_through_graph_without_a_prompt(monkeypatch, outcome):
    smoke = _ms_smoke(monkeypatch)
    order: list = []
    cal = _p1_fakes(monkeypatch, smoke, order, outcome)
    smoke.p1()
    assert smoke.b_cal_cached is cal
    assert order == ["token", ("ensure", True, smoke.a, "private"), "wait", ("invite", "P1", outcome),
                     "/admin/offboard"]
    assert any("P1" in n and outcome in n for n in smoke.notes)


def test_p1_microsoft_fails_on_a_refused_ensure(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    order: list = []
    _p1_fakes(monkeypatch, smoke, order)

    def refused(*a):
        raise AssertionError("POST calendarPermissions answered 403 ErrorAccessDenied")

    monkeypatch.setattr(ds, "ensure_graph_delegate", refused)
    with pytest.raises(AssertionError, match="403 ErrorAccessDenied"):
        smoke.p1()
    assert "/admin/offboard" not in order


def test_p37_microsoft_never_signed_in_principal_reads_busy_with_private_sharing(monkeypatch):
    # Decision 37 on Microsoft: write_private needs the principal's own
    # calendarPermissions read, so a never-signed-in B reads Busy even with
    # private sharing on. No untick, no restore, no S3b resolve.
    smoke = _ms_smoke(monkeypatch)
    states: list[str] = []
    roles: list[str] = []
    checks: list[bool] = []
    waits: list[dict] = []
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t1", "t2"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "b0"})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda s, e, tag: "ev-c")
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: pytest.fail("act-as call outside wait_for_plan"))
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: pytest.fail("moved the conflict"))
    monkeypatch.setattr(smoke, "_restore_private_access", lambda: pytest.fail("restored"))
    monkeypatch.setattr(smoke, "await_access_role", lambda want, timeout_s=300.0, **k: roles.append(want) or want)
    monkeypatch.setattr(ds, "snapshot_title_problem", lambda snap, title, visible, start: checks.append(visible))
    mails: list = []
    monkeypatch.setattr(smoke, "_p37_mail", lambda since, ev, plan_hash, visible, exclude=(): mails.append(
        (ev, plan_hash, visible)) or "m")
    monkeypatch.setattr(ds, "_prompt", lambda *a: pytest.fail("prompted"))
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda cal, a, state: states.append(state) or "unchanged")

    class _BCal:
        def create_event(self, *a, **k):
            states.append("event")
            return "ev-private"

    def wait(covers, not_hash, timeout_s, nudge=None, since=None):
        waits.append({"covers": covers, "not_hash": not_hash})
        return {"plan_hash": "p1", "render_snapshot": {}}

    smoke.b_cal_cached = _BCal()
    monkeypatch.setattr(smoke, "wait_for_plan", wait)
    smoke.p37()
    assert states == ["private", "event"]
    assert roles == ["write"]
    assert checks == [False]
    assert len(waits) == 1 and waits[0]["not_hash"] == "b0"
    assert smoke.p37_covers == waits[0]["covers"]
    assert any("P37" in n and "never-signed-in Microsoft principal reads Busy" in n for n in smoke.notes)
    assert mails == [("ev-c", "p1", False)]   # the replan mail through A is redacted too


def test_p37_microsoft_render_showing_the_private_title_fails(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t1", "t2"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "b0"})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda s, e, tag: "ev-c")
    monkeypatch.setattr(smoke, "await_access_role", lambda want, timeout_s=300.0, **k: want)
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda *a: "unchanged")

    class _BCal:
        def create_event(self, *a, **k):
            return "ev-private"

    smoke.b_cal_cached = _BCal()
    leaked = {"days": [{"before": [{"title": smoke.private_title}], "after": []}]}
    monkeypatch.setattr(smoke, "wait_for_plan", lambda *a, **k: {"plan_hash": "p1", "render_snapshot": leaked})
    with pytest.raises(AssertionError, match="leaked"):
        smoke.p37()


def test_p37_microsoft_dead_b_token_at_the_ensure_fails_clearly(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t"])
    monkeypatch.setattr(smoke, "resolve", lambda *a: {"plan_hash": "h0"})

    def dead(*a):
        raise lib.RefreshRejected(B, 400, "invalid_grant")

    monkeypatch.setattr(ds, "ensure_graph_delegate", dead)
    smoke.b_cal_cached = object()
    with pytest.raises(AssertionError, match="provider token"):
        smoke.p37()


def _d6_smoke(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    smoke.sb2 = object()
    log: list = []
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t-d6"])
    monkeypatch.setattr(smoke, "resolve", lambda *a: {"plan_hash": "h", "schedule": [{"task_id": "t-d6"}]})
    monkeypatch.setattr(smoke, "commit_or_confirm", lambda h: (202, None))
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: {})
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: _Resp(403, {"error": "act_as_unavailable",
                                                                      "status": "access_lost"}))
    monkeypatch.setattr(smoke, "_wait_reactivated", lambda t: log.append("reactivated"))
    monkeypatch.setattr(smoke, "_assert_lost", lambda since, step, notices=True: log.append(("lost", step)))
    monkeypatch.setattr(smoke, "_assert_reactivated", lambda since, step: log.append(("react-ok", step)))
    monkeypatch.setattr(smoke, "observe_invite", lambda step, out, t0: log.append(("invite", step, out)))
    monkeypatch.setattr(ds, "_prompt", lambda *a: pytest.fail("prompted"))

    class _Cal:
        def close(self):
            log.append("close")

    def make(sched, provider):
        assert sched is smoke.sb2 and provider == "microsoft"
        return _Cal()

    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", make)
    return smoke, log


def test_d6_microsoft_removes_then_re_adds_the_delegate_with_b_fresh_token(monkeypatch):
    smoke, log = _d6_smoke(monkeypatch)
    outcomes = iter(["deleted", "created"])
    monkeypatch.setattr(ds, "ensure_graph_delegate",
                        lambda cal, a, state: log.append(("ensure", state)) or next(outcomes))
    smoke.d6()
    ensures = [x for x in log if isinstance(x, tuple) and x[0] == "ensure"]
    assert ensures == [("ensure", "absent"), ("ensure", "private")]
    assert log.index(("ensure", "private")) < log.index("reactivated") < log.index(("invite", "D6", "created"))


def _lost_after(monkeypatch, smoke, ok_polls):
    """as_b answers 200 for `ok_polls` polls, then 403 access_lost."""
    calls = {"n": 0}

    def as_b(*a, **k):
        calls["n"] += 1
        if calls["n"] <= ok_polls:
            return _Resp(200, {"tasks": []})
        return _Resp(403, {"error": "act_as_unavailable", "status": "access_lost"})

    monkeypatch.setattr(smoke, "as_b", as_b)
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: {})


def test_d6_lost_timeout_is_longer_on_microsoft(monkeypatch):
    # Exchange took more than D6's 4 minutes to revoke a removed delegate
    # (ms, 2026-11-05: Graph still let A edit B's calendar at 258 s, then
    # refused it a few minutes later). Google stays at 4 minutes.
    assert _ms_smoke(monkeypatch).d6_lost_timeout() == 900.0
    _set_env(monkeypatch)
    google = ds.DelegationSmoke(ds.SmokeEnv.from_environ("google"), d1=None, sa=None, sb=None, http=None)
    assert google.d6_lost_timeout() == 240.0


def test_await_access_lost_waits_past_four_minutes_and_records_the_lag(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    _lost_after(monkeypatch, smoke, ok_polls=40)   # 400 s at the 10 s poll
    assert smoke.await_access_lost(900.0) == 400.0
    assert any("400 s" in n and "D6" in n for n in smoke.notes)


def test_await_access_lost_fails_at_the_timeout(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    _lost_after(monkeypatch, smoke, ok_polls=10_000)
    with pytest.raises(AssertionError, match="act_as_unavailable"):
        smoke.await_access_lost(900.0)


def test_d6_microsoft_fails_when_the_removal_is_refused(monkeypatch):
    smoke, log = _d6_smoke(monkeypatch)

    def refused(cal, a, state):
        raise AssertionError("DELETE calendarPermissions answered 403 ErrorAccessDenied")

    monkeypatch.setattr(ds, "ensure_graph_delegate", refused)
    with pytest.raises(AssertionError, match="403"):
        smoke.d6()
    assert "reactivated" not in log


def _sharing_teardown(monkeypatch, sb2=True, cached=True, fail=()):
    smoke = _ms_smoke(monkeypatch)
    calls: list = []

    class _Cal:
        def __init__(self, who):
            self.who = who

        def close(self):
            pass

    smoke.sb2 = object() if sb2 else None
    smoke.b_cal_cached = _Cal("cached") if cached else None
    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", lambda s, p: _Cal("fresh"))

    def ensure(cal, a, state):
        calls.append((cal.who, state))
        if cal.who in fail:
            raise lib.RefreshRejected(B, 400, "invalid_grant")
        return "deleted"

    monkeypatch.setattr(ds, "ensure_graph_delegate", ensure)
    return smoke, calls


def test_teardown_sharing_microsoft_removes_the_delegate_with_b_fresh_token(monkeypatch, capsys):
    smoke, calls = _sharing_teardown(monkeypatch)
    smoke._teardown_sharing()
    assert calls == [("fresh", "absent")]
    assert "by hand" not in capsys.readouterr().err


def test_teardown_sharing_microsoft_falls_back_to_b_kept_token(monkeypatch, capsys):
    smoke, calls = _sharing_teardown(monkeypatch, fail=("fresh",))
    smoke._teardown_sharing()
    assert calls == [("fresh", "absent"), ("cached", "absent")]
    smoke, calls = _sharing_teardown(monkeypatch, sb2=False)
    smoke._teardown_sharing()
    assert calls == [("cached", "absent")]


def test_teardown_sharing_microsoft_prints_the_instruction_only_when_no_token_works(monkeypatch, capsys):
    smoke, calls = _sharing_teardown(monkeypatch, fail=("fresh", "cached"))
    with pytest.raises(Exception):
        smoke._teardown_sharing()
    assert "remove A" in capsys.readouterr().err


def test_teardown_sharing_microsoft_without_p1_does_nothing(monkeypatch, capsys):
    smoke, calls = _sharing_teardown(monkeypatch, sb2=False, cached=False)
    smoke._teardown_sharing()
    assert calls == []


def test_teardown_removes_the_delegate_before_wiping_the_pair(monkeypatch):
    smoke, d1, _ = _teardown_smoke(monkeypatch, None, provider="microsoft")
    order: list[str] = []
    monkeypatch.setattr(smoke, "_teardown_sharing", lambda: order.append("sharing") or d1.sql.append("SHARING"))
    smoke.teardown()
    wipe_at = next(i for i, s in enumerate(d1.sql) if s.startswith("DELETE FROM delegations"))
    assert d1.sql.index("SHARING") < wipe_at


# -- M.SOB: Send on Behalf has no Graph API, so it is an explicit opt-in ----


def test_m_sob_skips_by_default_without_prompting(monkeypatch):
    monkeypatch.delenv("DELEGATION_SMOKE_SOB", raising=False)
    smoke = _ms_smoke(monkeypatch)
    monkeypatch.setattr(ds, "_prompt", lambda *a: pytest.fail("prompted"))
    with pytest.raises(ds.Skip, match="DELEGATION_SMOKE_SOB=1"):
        smoke.m_sob()


def test_m_sob_prompts_only_when_opted_in(monkeypatch):
    smoke = _ms_smoke(monkeypatch, DELEGATION_SMOKE_SOB="1")
    asked: list[str] = []
    monkeypatch.setattr(ds, "_prompt", lambda text: asked.append(text) or False)
    with pytest.raises(ds.Skip, match="by the operator"):
        smoke.m_sob()
    assert asked and "Send on Behalf" in asked[0]


def test_preflight_wants_a_terminal_only_for_the_send_on_behalf_opt_in():
    env = _full_environ("microsoft")
    assert not [x for x in ds.preflight("microsoft", env, isatty=False, probes=None) if "terminal" in x]
    env = _full_environ("microsoft", DELEGATION_SMOKE_SOB="1")
    line = next(x for x in ds.preflight("microsoft", env, isatty=False, probes=None) if "terminal" in x)
    assert "M.SOB" in line and "P1" not in line



def _local_ms_smoke(monkeypatch, sob_calls):
    smoke = _ms_smoke(monkeypatch)
    # After the env is built (its URL guard wants a loopback worker locally).
    monkeypatch.setenv("SMOKE_TARGET", "local")
    monkeypatch.setenv("SMOKE_LOCAL_UPSTREAM", "http://127.0.0.1:20301")
    monkeypatch.delenv("DELEGATION_SMOKE_SOB", raising=False)
    monkeypatch.setattr(ds, "_prompt", lambda *a: pytest.fail("prompted"))
    monkeypatch.setattr(ds, "fake_send_on_behalf", lambda mailbox, delegate, present: sob_calls.append(
        (mailbox, delegate, present)))
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "h0"})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda *a: "ev")
    monkeypatch.setattr(smoke, "wait_for_plan", lambda *a, **k: {"plan_hash": "h1"})
    monkeypatch.setattr(smoke, "state", lambda: {"pair_mail_route": "delegate"})

    class _Inbox:
        def __init__(self, sched):
            pass

        def since(self, t0):
            return []

        def close(self):
            pass

    monkeypatch.setattr(ds, "GraphInbox", _Inbox)
    return smoke


def test_m_sob_runs_unattended_under_the_local_target_with_the_fake_as_exchange_admin(monkeypatch):
    """Locally there is no operator and nothing to opt into: the fake's
    control plane makes the operator's two Send-on-Behalf changes."""
    calls: list = []
    smoke = _local_ms_smoke(monkeypatch, calls)
    smoke.m_sob()
    assert calls == [(smoke.b_addr, A, False), (smoke.b_addr, A, True)]
    assert any("mail_route after removal: 'delegate'" in n for n in smoke.notes)


def test_fake_send_on_behalf_seeds_the_mailbox_grant_on_the_fake_only(monkeypatch):
    posts: list = []

    def post(url, json=None, timeout=None):
        posts.append((url, json))
        return httpx.Response(200, json={}, request=httpx.Request("POST", url))

    env = {"SMOKE_TARGET": "local", "SMOKE_LOCAL_UPSTREAM": "http://127.0.0.1:20301"}
    ds.fake_send_on_behalf(B, A, False, environ=env, post=post)
    assert posts == [("http://127.0.0.1:20301/__fake/seed",
                      {"graphMail": {"permissions": [{"mailbox": B, "delegate": A, "sendOnBehalf": False}]}})]
    with pytest.raises(SystemExit):
        ds.fake_send_on_behalf(B, A, True, environ={}, post=post)
    assert len(posts) == 1

    def refused(url, json=None, timeout=None):
        return httpx.Response(400, text="no", request=httpx.Request("POST", url))

    with pytest.raises(AssertionError, match="400"):
        ds.fake_send_on_behalf(B, A, True, environ=env, post=refused)


def test_preflight_wants_no_terminal_for_m_sob_under_the_local_target():
    env = _full_environ("microsoft", DELEGATION_SMOKE_SOB="1", SMOKE_TARGET="local", CLOUDFLARE_API_TOKEN=None)
    assert not [x for x in ds.preflight("microsoft", env, isatty=False, probes=None) if "terminal" in x]


def _role_smoke(monkeypatch, roles):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("microsoft")
    slept: list[float] = []
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=slept.append)
    seq = iter(roles)
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: {
        "can_act_for": [{"owner": env.b_address, "status": "active", "access_role": next(seq)}]})
    return smoke, slept


def test_await_access_role_polls_until_the_listing_shows_it(monkeypatch):
    smoke, slept = _role_smoke(monkeypatch, ["write_private", "write_private", "write"])
    assert smoke.await_access_role("write", timeout_s=60) == "write"
    assert len(slept) == 2


def test_await_access_role_fails_when_the_role_never_changes(monkeypatch):
    # The Outlook untick didn't take (or Graph never reflected it): testing
    # "Busy" with private access still on would prove nothing (ms, 2026-11-04).
    smoke, _ = _role_smoke(monkeypatch, ["write_private"] * 100)
    with pytest.raises(AssertionError, match="still 'write_private'"):
        smoke.await_access_role("write", timeout_s=30)


def test_await_access_role_failure_names_the_given_cause(monkeypatch):
    smoke, _ = _role_smoke(monkeypatch, ["write_private"] * 100)
    with pytest.raises(AssertionError, match="predates"):
        smoke.await_access_role("write", timeout_s=30, cause="the worker predates it")


def test_p37_microsoft_stuck_write_private_names_a_stale_worker(monkeypatch):
    # P37 changes no sharing: a role stuck at write_private means the
    # deployed worker predates the principal-side rule.
    smoke, _ = _role_smoke(monkeypatch, ["write_private"] * 1000)
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t1", "t2"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "b0"})
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda *a: "unchanged")

    class _BCal:
        def create_event(self, *a, **k):
            return "ev-private"

    smoke.b_cal_cached = _BCal()
    with pytest.raises(AssertionError, match="predates the principal-side rule"):
        smoke.p37()


def test_local_slot_converts_wall_clock_to_utc():
    from datetime import date
    # 2026-11-10 is in Sydney daylight time (+11:00).
    start, end = ds.local_slot(date(2026, 11, 10), 9, "Australia/Sydney")
    assert start == "2026-11-09T22:00:00+00:00"
    assert end == "2026-11-09T23:00:00+00:00"


def test_task_body_with_a_hard_deadline():
    from datetime import date
    body = ds._task_body("e", "t", date(2026, 11, 10), deadline=date(2026, 11, 10))
    assert body["earliest_start"] == "2026-11-10T00:00"
    assert body["deadline"] == {"at": "2026-11-10T23:00", "hard": True}
    assert ds._task_body("e", "t", date(2026, 11, 10))["deadline"] is None


def test_task_ids_reads_the_list_tasks_envelope():
    assert ds.task_ids({"tasks": [{"id": "t1"}, {"id": "t2"}]}) == {"t1", "t2"}
    assert ds.task_ids({}) == set()


def test_expected_issuer_origin():
    assert ds.expected_issuer_origin(DEV_URL + "/") == DEV_URL
    assert ds.expected_issuer_origin("https://x.workers.dev", wrangler_env="nope") is None


def test_chunk_events_for_task():
    ev1 = {"id": "1", "extendedProperties": {"private": {"scheduler_chunk_id": "t-1#0"}}}
    ev2 = {"id": "2", "extendedProperties": {"private": {"scheduler_chunk_id": "t-2#0"}}}
    ev3 = {"id": "3"}
    assert [e["id"] for e in ds.chunk_events_for_task([ev1, ev2, ev3], "t-1")] == ["1"]


def test_stamp_problem():
    ev = {"id": "1", "extendedProperties": {"private": {"optical_deployment": DEV_URL}}}
    assert ds.stamp_problem(ev, DEV_URL) is None
    assert "optical_deployment" in ds.stamp_problem({"id": "1"}, DEV_URL)
    assert "other" in ds.stamp_problem(
        {"id": "1", "extendedProperties": {"private": {"optical_deployment": "https://other"}}}, DEV_URL)


def _b64(s: str) -> str:
    return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")


def test_gmail_fields_decodes_headers_and_parts():
    msg = {"id": "m1", "payload": {
        "headers": [{"name": "From", "value": f"Exec <{B}>"}, {"name": "To", "value": B},
                    {"name": "Subject", "value": "Your plan"}],
        "parts": [{"mimeType": "text/plain", "body": {"data": _b64("hello\nSent by Optical for b via a")}},
                  {"mimeType": "text/html", "body": {"data": _b64("<p>hello</p>")}}],
    }}
    f = ds.gmail_fields(msg)
    assert f["from"] == B and f["to"] == [B] and f["subject"] == "Your plan"
    assert "Sent by Optical for b via a" in f["text"]


def test_graph_fields():
    msg = {"id": "m1", "subject": "Your plan", "from": {"emailAddress": {"address": B}},
           "toRecipients": [{"emailAddress": {"address": B}}], "body": {"content": "<p>x</p>"}}
    f = ds.graph_fields(msg)
    assert f == {"id": "m1", "from": B, "to": [B], "subject": "Your plan", "text": "<p>x</p>"}


def test_delegated_mail_problem():
    footer = f"Sent by Optical for {B} via {A}"
    ok_principal = {"from": B, "to": [B], "text": f"plan\n{footer}"}
    ok_delegate = {"from": A, "to": [B], "text": f"plan\n{footer}"}
    assert ds.delegated_mail_problem(ok_principal, B, A, "principal") is None
    assert ds.delegated_mail_problem(ok_delegate, B, A, "delegate") is None
    assert ds.delegated_mail_problem(ok_delegate, B, A, None) is None  # unprobed: Gmail sends from A
    assert "From" in ds.delegated_mail_problem(ok_delegate, B, A, "principal")
    assert "footer" in ds.delegated_mail_problem({"from": B, "to": [B], "text": "plan"}, B, A, "principal")


def test_delegated_mail_problem_microsoft_unprobed_route_sends_as_principal():
    footer = f"Sent by Optical for {B} via {A}"
    msg = {"from": B, "to": [B], "text": footer}
    assert ds.delegated_mail_problem(msg, B, A, None, provider="microsoft") is None


def test_delegated_mail_problem_send_as_uses_the_calendar_mailbox():
    # The footer names the owner's notification address (their subject while
    # never signed in); send-as goes From the calendar target (the mailbox).
    msg = {"from": "exec@x.example", "to": [B], "text": f"Sent by Optical for {B} via {A}"}
    assert ds.delegated_mail_problem(msg, B, A, "principal", principal_mailbox="Exec@x.example") is None
    assert "From" in ds.delegated_mail_problem(msg, B, A, "principal")


def test_delegated_mail_problem_footer_may_name_any_of_the_principals_names():
    # A never-signed-in Microsoft principal keyed on the UPN: their mail goes
    # to (and the footer names) the anchored mailbox, not the subject the
    # harness keys on (code-review #4). Any of B's names is accepted.
    upn, mailbox = "exec.smith@x.example", "exec@x.example"
    msg = {"from": mailbox, "to": [mailbox], "text": f"Sent by Optical for {mailbox} via {A}"}
    assert ds.delegated_mail_problem(msg, [upn, mailbox], A, None, provider="microsoft",
                                     principal_mailbox=mailbox) is None
    assert "footer" in ds.delegated_mail_problem(msg, [upn], A, None, provider="microsoft",
                                                 principal_mailbox=mailbox)
    # With a list, From on the principal route still wants the mailbox.
    assert "From" in ds.delegated_mail_problem({**msg, "from": upn}, [upn, mailbox], A, "principal",
                                               principal_mailbox=mailbox)


def test_d3_mail_passes_every_name_of_b():
    src = (Path(__file__).parent / "delegation-smoke.py").read_text()
    call = src[src.index("last = delegated_mail_problem("):]
    call = call[:call.index(")") + 1]
    assert "self.b_names()" in call


def test_accept_page_matches_any_of_the_owners_names():
    page = "<p>This plan is for the calendar of <strong>exec@x.example</strong>, which you act for.</p>"
    assert ds.accept_page_problem(200, page, [B, "exec@x.example"]) is None
    assert ds.accept_page_problem(200, page, [B]) is not None


def test_find_accept_url():
    text = (f'<a href="{DEV_URL}/v1/plans/abc123/accept?t=tok.en-1_2">Review</a> '
            f"{DEV_URL}/v1/plans/other/accept?t=zzz")
    assert ds.find_accept_url(text, "abc123") == f"{DEV_URL}/v1/plans/abc123/accept?t=tok.en-1_2"
    assert ds.find_accept_url(text, "nope") is None
    assert ds.find_accept_url("x&amp;y " + f"{DEV_URL}/v1/plans/h/accept?t=a&amp;ws=1", "h") == \
        f"{DEV_URL}/v1/plans/h/accept?t=a&ws=1"


_LOCAL = "http://127.0.0.1:20300"


def test_find_accept_url_reads_the_local_workers_http_link_only_under_the_local_target():
    """Plan "Harness changes" 9: the local worker's OAUTH_ISSUER is plain
    http on loopback, so its emailed accept links are too."""
    text = f'<a href="{_LOCAL}/v1/plans/abc/accept?t=tok">Review</a>'
    assert ds.find_accept_url(text, "abc", environ={"SMOKE_TARGET": "local"}) == f"{_LOCAL}/v1/plans/abc/accept?t=tok"
    # A live target stays https-only, and http off loopback is never a link, local or not.
    assert ds.find_accept_url(text, "abc", environ={}) is None
    public = "http://scheduler-dev.example/v1/plans/abc/accept?t=tok"
    assert ds.find_accept_url(public, "abc", environ={"SMOKE_TARGET": "local"}) is None
    # An https link still matches under the local target.
    assert ds.find_accept_url(f"{DEV_URL}/v1/plans/abc/accept?t=tok", "abc", environ={"SMOKE_TARGET": "local"}) == \
        f"{DEV_URL}/v1/plans/abc/accept?t=tok"


def test_accept_page_names_owner():
    page = f"<p>This plan is for the calendar of <strong>{B}</strong>, which you act for.</p>"
    assert ds.accept_page_problem(200, page, B) is None
    assert "names" in ds.accept_page_problem(200, "<h1>Review</h1>", B)
    assert "400" in ds.accept_page_problem(400, page, B)


# =============================================================================
# Ladders, summary lines, dry run
# =============================================================================


def test_google_ladder_order():
    labels = [s.label for s in ds.ladder("google")]
    assert labels[:2] == ["P0", "P1"]
    core = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"]
    assert [lbl for lbl in labels if lbl in core] == core
    assert labels.index("D2.MAIL") > labels.index("D2")
    assert labels.index("P37") < labels.index("D5")  # delegated transport, before B signs in
    assert labels.index("D6.LINK") > labels.index("D6")
    assert not [lbl for lbl in labels if lbl.startswith("M.")]


def test_microsoft_ladder_adds_the_graph_checks_and_skips_calendar_list_removal():
    labels = [s.label for s in ds.ladder("microsoft")]
    for lbl in ("M.UPN", "M.SOB", "M.MSA"):
        assert lbl in labels
    assert "D7" not in labels
    assert labels.index("M.UPN") > labels.index("D1")
    assert labels.index("M.SOB") < labels.index("D5")


def test_every_label_matches_the_runner_colon_grammar():
    for provider in ("google", "microsoft"):
        for step in ds.ladder(provider):
            line = ds.format_summary([ds.StepResult(step.label, True, 1.0)], [step.label])[0]
            parsed = reg._parse_colon(line)
            assert parsed and parsed[0].label == step.label, line


def test_summary_is_skip_aware_and_has_a_terminal_marker():
    results = [ds.StepResult("D1", True, 1.0), ds.StepResult("D2.MAIL", True, 0.1, "SKIP: not gated"),
               ds.StepResult("D2", False, 2.0, "boom")]
    lines = ds.format_summary(results, ["D1", "D2.MAIL", "D2", "D3"], skip_aware=True)
    text = "\n".join(lines)
    levels = reg._parse_colon(text)
    assert [(lv.label, lv.status) for lv in levels] == [("D1", "PASS"), ("D2.MAIL", "SKIP"), ("D2", "FAIL")]
    assert "not run: D3" in text
    assert lines[-1] == "TOTAL pass=1 skipped=1 of 4"
    assert reg._has_terminal_marker(reg.HARNESSES["delegation-smoke"], text)


def test_run_steps_records_skip_and_stops_at_first_failure():
    calls: list[str] = []

    def ok():
        calls.append("ok")

    def skip():
        calls.append("skip")
        raise ds.Skip("not gated")

    def boom():
        calls.append("boom")
        raise AssertionError("bad")

    def never():
        calls.append("never")

    steps = [ds.Step("A1", "", ok), ds.Step("A2", "", skip), ds.Step("A3", "", boom), ds.Step("A4", "", never)]
    results = ds.run_steps(steps, clock=iter(range(100)).__next__)
    assert calls == ["ok", "skip", "boom"]
    assert [(r.label, r.passed, r.notes) for r in results] == [
        ("A1", True, ""), ("A2", True, "SKIP: not gated"), ("A3", False, "bad")]


def test_dry_run_is_offline_and_prints_the_ladder(monkeypatch, capsys):
    for var in ("SCHEDULER_URL", "D1_DATABASE_ID", "A_BEARER", "B_BEARER"):
        monkeypatch.delenv(var, raising=False)

    def no_network(*a, **kw):
        raise AssertionError("dry run touched the network")

    monkeypatch.setattr(httpx.Client, "send", no_network)
    monkeypatch.setattr(lib.subprocess, "run", no_network)
    assert ds.main(["--dry-run", "--provider", "microsoft"]) == 0
    out = capsys.readouterr().out
    for step in ds.ladder("microsoft"):
        assert step.label in out


# =============================================================================
# Preflight: every credential and setting, checked up front, listed at once
# =============================================================================


def _full_environ(provider="google", **over):
    env = {"SCHEDULER_URL": DEV_URL, "D1_DATABASE_ID": lib.DEV_DB_ID, "CLOUDFLARE_API_TOKEN": "cf"}
    for pfx, email in (("A", A), ("B", B)):
        env.update({f"{pfx}_BEARER": "t", f"{pfx}_REFRESH": "r", f"{pfx}_EXPECTED_EMAIL": email})
    if provider == "microsoft":
        env.update({"DELEGATION_SMOKE_B_UPN": "exec.upn@x.example", "MS_MSA_BEARER": "t", "MS_MSA_REFRESH": "r",
                    "MS_MSA_EXPECTED_EMAIL": "me@outlook.example"})
    env.update(over)
    return {k: v for k, v in env.items() if v is not None}


_GOOD_VARS = {
    "google": {"DELEGATION_ENABLED": "true", "MEMBERSHIP_ALLOWLIST": "*@x.example", "CALENDAR_RAW_TOKEN_ENABLED": "true",
               "AGENT_CONFIRM_CLIENT_IDS": "smoke-cli", "GOOGLE_GMAIL_READ_SCOPE_ENABLED": "true",
               "GOOGLE_ACL_SCOPE_ENABLED": "true"},
    "microsoft": {"DELEGATION_ENABLED": "true", "MEMBERSHIP_ALLOWLIST": "*@x.example", "CALENDAR_RAW_TOKEN_ENABLED": "true",
                  "AGENT_CONFIRM_CLIENT_IDS": "*", "MICROSOFT_MAIL_READ_SCOPE_ENABLED": "true"},
}
_A_SCOPES = {
    "google": " ".join(ds.DELEGATION_SCOPES["google"]),
    "microsoft": " ".join(ds.DELEGATION_SCOPES["microsoft"]),
}


class _FakeProbes:
    """Every probe answers well unless told otherwise."""

    def __init__(self, provider="google", deployed=None, whoami=None, account=None, mail=None):
        self.provider = provider
        self._deployed = _GOOD_VARS[provider] if deployed is None else deployed
        self._whoami = whoami or {}
        self._account = account
        self._mail = mail or {}
        self.mail_read: list[str] = []

    def deployed_vars(self):
        if isinstance(self._deployed, Exception):
            raise self._deployed
        return self._deployed

    def whoami(self, letter, email):
        got = self._whoami.get(letter)
        if isinstance(got, Exception):
            raise got
        return got or (200, {"email": email, "provider": self.provider})

    def account(self, email):
        if self._account is not None:
            return self._account
        return {"role": "admin", "is_active": 1, "scopes": _A_SCOPES[self.provider]}

    def read_mail(self, letter):
        self.mail_read.append(letter)
        err = self._mail.get(letter)
        if err:
            raise err


def test_preflight_lists_every_missing_google_credential_at_once():
    problems = ds.preflight("google", {}, isatty=True, probes=None)
    text = "\n".join(problems)
    for name in ("SCHEDULER_URL", "D1_DATABASE_ID", "CLOUDFLARE_API_TOKEN",
                 "A_BEARER", "A_REFRESH", "A_EXPECTED_EMAIL", "B_BEARER", "B_REFRESH", "B_EXPECTED_EMAIL"):
        assert name in text, name
    # Google needs neither the MSA nor a UPN, nor a terminal for prompts.
    for name in ("MS_MSA_BEARER", "DELEGATION_SMOKE_B_UPN", "terminal"):
        assert name not in text, name


def test_preflight_lists_every_missing_microsoft_credential_at_once():
    text = "\n".join(ds.preflight("microsoft", {}, isatty=False, probes=None))
    for name in ("A_BEARER", "B_EXPECTED_EMAIL", "DELEGATION_SMOKE_B_UPN",
                 "MS_MSA_BEARER", "MS_MSA_REFRESH", "MS_MSA_EXPECTED_EMAIL"):
        assert name in text, name
    assert "C_BEARER" not in text


def test_preflight_lines_say_how_to_supply_each_item():
    lines = ds.preflight("microsoft", {}, isatty=True, probes=None)
    a_line = next(x for x in lines if "A_BEARER" in x)
    # Review fix 4: A is the a-dlg slot (A on its own gated client), never a
    # smoke-cli mint of A, which every other ladder shares.
    assert "bin/mu-smoke-login.py A_DLG --provider microsoft" in a_line
    assert "microsoft:a-dlg" in a_line and "MS_A_DLG_" in a_line
    assert "bin/mu-smoke-login.py A --provider" not in a_line
    msa_line = next(x for x in lines if "MS_MSA_BEARER" in x)
    assert "M.MSA" in msa_line
    assert "microsoft:msa" in msa_line and "msa = " in msa_line   # the runner slot and its config line
    assert "bin/mu-smoke-login.py MSA --provider microsoft" in msa_line
    cf = next(x for x in lines if "CLOUDFLARE_API_TOKEN" in x)
    assert "op run" in cf


def test_preflight_refuses_a_upn_equal_to_bs_mailbox():
    env = _full_environ("microsoft", DELEGATION_SMOKE_B_UPN=B)
    text = "\n".join(ds.preflight("microsoft", env, isatty=True, probes=None))
    assert "DELEGATION_SMOKE_B_UPN" in text


def test_preflight_skip_upn_drops_the_upn_requirement():
    # A tenant whose principals all have mailbox == UPN can't exercise M.UPN;
    # an explicit DELEGATION_SMOKE_SKIP_UPN=1 lets the rest of the ladder run.
    env = _full_environ("microsoft", DELEGATION_SMOKE_SKIP_UPN="1")
    env.pop("DELEGATION_SMOKE_B_UPN", None)
    text = "\n".join(ds.preflight("microsoft", env, isatty=True, probes=_FakeProbes("microsoft")))
    assert "DELEGATION_SMOKE_B_UPN" not in text
    env["DELEGATION_SMOKE_B_UPN"] = B   # equal to the mailbox: ignored under the skip too
    text = "\n".join(ds.preflight("microsoft", env, isatty=True, probes=_FakeProbes("microsoft")))
    assert "DELEGATION_SMOKE_B_UPN" not in text


def test_m_upn_skips_with_the_reason_under_skip_upn(monkeypatch):
    _set_env(monkeypatch)
    monkeypatch.setenv("DELEGATION_SMOKE_SKIP_UPN", "1")
    env = ds.SmokeEnv.from_environ("microsoft")
    smoke = ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None)
    with pytest.raises(ds.Skip, match="DELEGATION_SMOKE_SKIP_UPN"):
        smoke.m_upn()


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_preflight_passes_when_everything_is_present(provider):
    probes = _FakeProbes(provider)
    assert ds.preflight(provider, _full_environ(provider), isatty=True, probes=probes) == []
    # Both mailboxes are probed: A's (confirm and replan mail) and B's (D5).
    assert sorted(probes.mail_read) == ["A", "B"]


def test_preflight_collects_every_live_gap_in_one_list():
    probes = _FakeProbes(
        "google",
        deployed={"CALENDAR_RAW_TOKEN_ENABLED": "true", "AGENT_CONFIRM_CLIENT_IDS": "someone-else"},
        whoami={"B": lib.RefreshRejected(B, 400, "invalid_grant")},
        account={"role": "user", "is_active": 1, "scopes": "openid"},
        mail={"A": lib.MailScopeError("gmail.readonly scope missing")},
    )
    text = "\n".join(ds.preflight("google", _full_environ(), isatty=True, probes=probes))
    for want in ("DELEGATION_ENABLED", "AGENT_CONFIRM_CLIENT_IDS", "GOOGLE_GMAIL_READ_SCOPE_ENABLED",
                 "GOOGLE_ACL_SCOPE_ENABLED", "re-mint", "admin", "delegation scopes", "A's mailbox"):
        assert want in text, want
    assert "MICROSOFT_MAIL_READ_SCOPE_ENABLED" not in text


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_preflight_needs_no_cloudflare_token_under_the_local_target(provider):
    """SMOKE_TARGET=local: D1 is the launcher's sqlite (wrangler --local) and
    the vars come from /__local/vars, so no Cloudflare token is asked for, and
    the probes that used to wait for one still run."""
    env = _full_environ(provider, SMOKE_TARGET="local", CLOUDFLARE_API_TOKEN=None)
    assert not [x for x in ds.preflight(provider, env, isatty=True, probes=None) if "CLOUDFLARE_API_TOKEN" in x]
    probes = _FakeProbes(provider, deployed={"DELEGATION_ENABLED": "false"}, account={"role": "user"})
    text = "\n".join(ds.preflight(provider, env, isatty=True, probes=probes))
    assert "DELEGATION_ENABLED" in text and "active admin" in text
    # A live target still needs it.
    live = _full_environ(provider, CLOUDFLARE_API_TOKEN=None)
    assert [x for x in ds.preflight(provider, live, isatty=True, probes=None) if "CLOUDFLARE_API_TOKEN" in x]


def test_preflight_checklist_drops_the_cloudflare_token_under_the_local_target():
    env = _full_environ(SMOKE_TARGET="local", CLOUDFLARE_API_TOKEN=None)
    assert "CLOUDFLARE_API_TOKEN" not in "\n".join(ds.preflight_checklist("google", env, isatty=True))


def test_live_probes_read_the_launchers_vars_under_the_local_target(monkeypatch):
    seen = []
    monkeypatch.setattr(lib, "fetch_local_vars", lambda **kw: seen.append(kw) or {"DELEGATION_ENABLED": "true"})
    monkeypatch.setattr(lib, "fetch_deployed_vars", lambda *a, **k: pytest.fail("the Cloudflare API was called"))
    env = {"SMOKE_TARGET": "local", "SCHEDULER_URL": _LOCAL}
    probes = ds.LiveProbes(env, "google", {}, d1=None)
    assert probes.deployed_vars() == {"DELEGATION_ENABLED": "true"}
    assert seen == [{"environ": env}]


def test_preflight_reports_unreadable_settings_and_still_probes_the_rest():
    probes = _FakeProbes("google", deployed=RuntimeError("Authentication error"),
                         mail={"B": lib.MailScopeError("nope")})
    text = "\n".join(ds.preflight("google", _full_environ(), isatty=True, probes=probes))
    assert "Authentication error" in text
    assert "B's mailbox" in text


def test_settings_problems_agent_confirm_accepts_star_or_the_client():
    base = dict(_GOOD_VARS["google"])
    assert ds.settings_problems("google", {**base, "AGENT_CONFIRM_CLIENT_IDS": "*"}, "smoke-cli") == []
    assert ds.settings_problems("google", {**base, "AGENT_CONFIRM_CLIENT_IDS": "x, smoke-cli"}, "smoke-cli") == []
    bad = ds.settings_problems("google", {**base, "AGENT_CONFIRM_CLIENT_IDS": "x"}, "smoke-cli")
    assert len(bad) == 1 and "AGENT_CONFIRM_CLIENT_IDS" in bad[0] and "smoke-cli" in bad[0]
    assert "google:a-dlg" in bad[0] and "A_DLG" in bad[0]   # how A gets a client of its own


def test_settings_problems_requires_a_non_empty_allow_list():
    # Security fix 1: delegationEnabled is off without a non-empty
    # MEMBERSHIP_ALLOWLIST, whatever DELEGATION_ENABLED says.
    for provider in ("google", "microsoft"):
        base = dict(_GOOD_VARS[provider])
        assert ds.settings_problems(provider, base, "smoke-cli") == []
        for empty in (None, "", " , "):
            deployed = {**base, "MEMBERSHIP_ALLOWLIST": empty}
            if empty is None:
                del deployed["MEMBERSHIP_ALLOWLIST"]
            bad = ds.settings_problems(provider, deployed, "smoke-cli")
            assert len(bad) == 1 and "MEMBERSHIP_ALLOWLIST" in bad[0], (provider, empty, bad)


def test_preflight_checklist_names_the_allow_list():
    text = "\n".join(ds.preflight_checklist("google", _full_environ(), isatty=True))
    assert "MEMBERSHIP_ALLOWLIST" in text


def test_settings_problems_microsoft_wants_mail_read_not_the_google_flags():
    text = "\n".join(ds.settings_problems("microsoft", {}, "smoke-cli"))
    assert "MICROSOFT_MAIL_READ_SCOPE_ENABLED" in text
    assert "GOOGLE_" not in text


def test_main_exits_nonzero_with_the_checklist_and_runs_no_step(monkeypatch, capsys):
    for k in list(_full_environ("microsoft")):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(ds, "run_steps", lambda *a, **k: (_ for _ in ()).throw(AssertionError("ran a step")))
    rc = ds.main(["--provider", "google"])
    assert rc != 0
    out = capsys.readouterr()
    text = out.out + out.err
    assert "A_BEARER" in text and "B_REFRESH" in text and "SCHEDULER_URL" in text


def test_dry_run_prints_the_preflight_checklist(monkeypatch, capsys):
    for k in list(_full_environ("microsoft")):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(httpx.Client, "send", lambda *a, **k: (_ for _ in ()).throw(AssertionError("net")))
    assert ds.main(["--dry-run", "--provider", "microsoft"]) == 0
    out = capsys.readouterr().out
    for want in ("A_BEARER", "MS_MSA_BEARER", "DELEGATION_SMOKE_B_UPN", "DELEGATION_ENABLED",
                 "AGENT_CONFIRM_CLIENT_IDS", "MICROSOFT_MAIL_READ_SCOPE_ENABLED", "missing"):
        assert want in out, want


def test_fetch_deployed_vars_lives_in_the_shared_lib():
    def fake_get(url, headers):
        assert url.endswith("/workers/scripts/weekly-scheduling-assistant-dev/settings")
        return 200, {"success": True, "result": {"bindings": [
            {"type": "plain_text", "name": "DELEGATION_ENABLED", "text": "true"},
            {"type": "secret_text", "name": "S"}]}}

    assert lib.fetch_deployed_vars("acct", lib.script_name_for("dev"), "tok", http_get=fake_get) == {
        "DELEGATION_ENABLED": "true"}


# =============================================================================
# Missing credentials and config fail; only an operator's decline skips
# =============================================================================


def _smoke(monkeypatch, provider="google", **env_over):
    _set_env(monkeypatch)
    for k, v in env_over.items():
        monkeypatch.setenv(k, v)
    env = ds.SmokeEnv.from_environ(provider)
    return ds.DelegationSmoke(env, d1=None, sa=None, sb=None, http=None, sleep=lambda s: None)


def test_every_remaining_skip_is_an_operator_decline():
    import re as _re
    src = (BIN / "delegation-smoke.py").read_text()
    raises = _re.findall(r"raise Skip\(([^\n]*)", src)
    assert raises, "expected the operator-decline skips"
    for r in raises:
        assert "by the operator" in r, r


def test_harness_never_calls_op():
    import re as _re
    src = (BIN / "delegation-smoke.py").read_text()
    assert not _re.search(r"""["']op["']""", src)


def test_m_upn_without_a_upn_fails(monkeypatch):
    smoke = _smoke(monkeypatch, "microsoft")
    with pytest.raises(AssertionError, match="DELEGATION_SMOKE_B_UPN"):
        smoke.m_upn()


def test_m_msa_without_the_msa_fails(monkeypatch):
    for k in ("MS_MSA_BEARER", "MS_MSA_REFRESH", "MS_MSA_EXPECTED_EMAIL"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("C_BEARER", "t")   # C is no longer the MSA
    monkeypatch.setenv("C_REFRESH", "r")
    monkeypatch.setenv("C_EXPECTED_EMAIL", "c@x.example")
    smoke = _smoke(monkeypatch, "microsoft")
    with pytest.raises(AssertionError, match="MS_MSA_BEARER"):
        smoke.m_msa()


def test_d3_mail_unreadable_mailbox_fails(monkeypatch):
    smoke = _smoke(monkeypatch)
    smoke.d3_plan, smoke.d3_conflict = "abcdef0", "ev"
    smoke.conflict_titles["ev"] = "[dlg-smoke] conflict x"
    monkeypatch.setattr(smoke, "state", lambda: {"pair_mail_route": None})

    def no_scope(*a):
        raise lib.MailScopeError("gmail.readonly scope missing")

    monkeypatch.setattr(ds, "sent_mail_since", no_scope)
    with pytest.raises(AssertionError, match="mail can't be read"):
        smoke.d3_mail()


class _Resp:
    def __init__(self, status, body=None):
        self.status_code, self._body, self.text, self.headers = status, body or {}, json.dumps(body or {}), {}

    def json(self):
        return self._body


def test_commit_not_under_agent_confirm_fails(monkeypatch):
    smoke = _smoke(monkeypatch)
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: _Resp(200, {}))
    with pytest.raises(AssertionError, match="AGENT_CONFIRM_CLIENT_IDS"):
        smoke.commit_or_confirm("h1")


def test_mail_steps_fail_when_their_check_never_ran(monkeypatch):
    smoke = _smoke(monkeypatch)
    with pytest.raises(AssertionError):
        smoke.d2_mail_step()
    with pytest.raises(AssertionError):
        smoke.d6_link_step()


def test_prompt_without_a_terminal_fails(monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False, raising=False)
    with pytest.raises(AssertionError, match="terminal"):
        ds._prompt("do a thing")


def test_p37_dead_b_provider_token_fails(monkeypatch):
    smoke = _smoke(monkeypatch)
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "Australia/Sydney")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t"])
    monkeypatch.setattr(smoke, "resolve", lambda *a: {"plan_hash": "h0"})

    class DeadCal:
        def create_event(self, *a, **k):
            raise lib.RefreshRejected(B, 400, "invalid_grant")

    smoke.b_cal_cached = DeadCal()
    with pytest.raises(AssertionError, match="provider token"):
        smoke.p37()


# =============================================================================
# D5: the sign-in notice in B's own mailbox
# =============================================================================


def _notice(subject=None, to=B, text=None):
    return {"id": "m", "from": B, "to": [to], "subject": subject or ds.SIGN_IN_NOTICE_SUBJECT,
            "text": text if text is not None else f"These people can act for you in Optical:\n- {A}\n"}


def test_sign_in_notice_subject_matches_the_worker_template():
    tpl = (BIN.parent / "worker/src/mail/lifecycle-templates.ts").read_text()
    assert f'subject: "{ds.SIGN_IN_NOTICE_SUBJECT}"' in tpl


def test_sign_in_notice_problem():
    assert ds.sign_in_notice_problem([_notice()], [B], A) is None
    assert ds.sign_in_notice_problem([_notice(to="Exec@x.example")], [B, "exec@x.example"], A) is None
    assert "no" in ds.sign_in_notice_problem([], [B], A).lower()
    assert ds.sign_in_notice_problem([_notice(subject="Your plan")], [B], A) is not None
    assert A in ds.sign_in_notice_problem([_notice(text="nobody listed")], [B], A)
    assert ds.sign_in_notice_problem([_notice(to="other@x.example")], [B], A) is not None


def _d5_smoke(monkeypatch, mail, provider="google", callback=None):
    smoke = _smoke(monkeypatch, provider)
    smoke.b_subject = B
    anchor = {"pair_anchor": "tid:oid", "b_provider_subject": "tid:oid"}
    after = {"b_channel_id": "c1", "b_sync_credential": None, "pair_status": "active", **anchor,
             "b_channel_expires": "2999-01-01T00:00:00.000Z",
             "b_callback": callback or DEV_URL + ds.WEBHOOK_PATHS[provider]}
    states = iter([{"b_channel_id": "c0", "b_resource_id": "r0", "b_sync_credential": A, "pair_status": "active",
                    **anchor}] + [after] * 50)
    monkeypatch.setattr(smoke, "state", lambda: next(states))
    monkeypatch.setattr(smoke, "_old_channel_live", lambda ch, res: False)

    class D1:
        def query(self, sql):
            return [{"n": 1}]

    smoke.d1 = D1()
    smoke.remint = lambda *a: ("bearer-b2", "refresh-b2")

    class FakeSched:
        def __init__(self, ident):
            self.ident = ident

        def request(self, method, path, **kw):
            return _Resp(200, {"email": B})

        def close(self):
            pass

    monkeypatch.setattr(ds, "SchedulerClient", FakeSched)
    seen = {}

    def fake_sent(sched, provider, epoch):
        seen["sched"] = sched
        return mail

    monkeypatch.setattr(ds, "sent_mail_since", fake_sent)
    return smoke, seen


def test_d5_asserts_the_sign_in_notice_in_bs_mailbox(monkeypatch):
    smoke, seen = _d5_smoke(monkeypatch, [_notice()])
    smoke.d5()
    assert seen["sched"] is smoke.sb2  # read with B's own (re-minted) token


def test_d5_fails_without_the_sign_in_notice(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [])
    monkeypatch.setattr(ds.time, "monotonic", iter(range(0, 10_000, 60)).__next__)
    with pytest.raises(AssertionError, match=ds.SIGN_IN_NOTICE_SUBJECT):
        smoke.d5()


def _visible_snap(title):
    return {"days": [{"before": [{"title": title, "start": "2026-11-10T09:00:00Z"}], "after": []}]}


def test_d5_microsoft_awaits_write_private_and_the_visible_title(monkeypatch):
    # After B (the principal) signs in, B's own calendarPermissions read
    # moves the pair to write_private, and the P37 plan, redacted on read,
    # now shows the private title to A acting for B.
    smoke, _ = _d5_smoke(monkeypatch, [_notice()], provider="microsoft")
    smoke.p37_covers = "2026-11-10T10:00:00+00:00"
    smoke.p37_private_start = "2026-11-10T09:00:00+00:00"
    order: list = []
    monkeypatch.setattr(smoke, "_wait_sign_in_notice", lambda t0: order.append("notice"))
    monkeypatch.setattr(smoke, "await_access_role",
                        lambda want, timeout_s=300.0: order.append(("role", want, timeout_s)) or want)

    def as_b(method, path, owner=None, **kw):
        order.append((method, path, kw.get("params")))
        return _Resp(200, {"plan": {"plan_hash": "p1", "render_snapshot": _visible_snap(smoke.private_title)}})

    monkeypatch.setattr(smoke, "as_b", as_b)
    smoke.d5()
    assert order == ["notice", ("role", "write_private", 300.0),
                     ("GET", "/v1/plans/latest", {"covers": smoke.p37_covers})]


def test_d5_microsoft_still_busy_after_sign_in_fails(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()], provider="microsoft")
    smoke.p37_covers = "2026-11-10T10:00:00+00:00"
    monkeypatch.setattr(smoke, "_wait_sign_in_notice", lambda t0: None)
    monkeypatch.setattr(smoke, "await_access_role", lambda want, timeout_s=300.0, **k: want)
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: _Resp(200, {"plan": {
        "plan_hash": "p1", "render_snapshot": _visible_snap("Busy")}}))
    with pytest.raises(AssertionError, match="not shown"):
        smoke.d5()


def test_d5_microsoft_role_never_reaching_write_private_names_the_address_limitation(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()], provider="microsoft")
    smoke.p37_covers = "c"
    monkeypatch.setattr(smoke, "_wait_sign_in_notice", lambda t0: None)

    def never(want, timeout_s=300.0):
        raise AssertionError(f"B's access_role is still 'write' after 300s, expected {want!r}")

    monkeypatch.setattr(smoke, "await_access_role", never)
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: pytest.fail("read the plan"))
    with pytest.raises(AssertionError, match="another address"):
        smoke.d5()


def test_d5_microsoft_without_p37_plan_skips_the_render_half_with_obs(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()], provider="microsoft")
    assert smoke.p37_covers is None
    roles: list[str] = []
    monkeypatch.setattr(smoke, "_wait_sign_in_notice", lambda t0: None)
    monkeypatch.setattr(smoke, "await_access_role", lambda want, timeout_s=300.0, **k: roles.append(want) or want)
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: pytest.fail("read the plan"))
    smoke.d5()
    assert roles == ["write_private"]
    assert any("D5" in n and "P37" in n for n in smoke.notes)


def test_d5_google_unchanged(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()])
    smoke.p37_covers = "c"
    monkeypatch.setattr(smoke, "await_access_role", lambda *a, **k: pytest.fail("waited for a role"))
    monkeypatch.setattr(smoke, "as_b", lambda *a, **k: pytest.fail("read the plan"))
    smoke.d5()
    assert not smoke.notes


def test_microsoft_sent_mail_reads_through_the_shared_paging_client(monkeypatch):
    seen = {}

    class FakeGraphMail:
        def __init__(self, sched):
            seen["sched"] = sched

        def list_sent_since(self, epoch):
            seen["epoch"] = epoch
            return [{"id": "m1", "subject": "s", "from": {"emailAddress": {"address": "A@x"}},
                     "toRecipients": [{"emailAddress": {"address": "b@x"}}], "body": {"content": "hi"}}]

        def close(self):
            seen["closed"] = True

    monkeypatch.setattr(lib, "GraphMailClient", FakeGraphMail)
    got = ds.sent_mail_since("sched", "microsoft", 123)
    assert got == [{"id": "m1", "from": "a@x", "to": ["b@x"], "subject": "s", "text": "hi"}]
    assert seen == {"sched": "sched", "epoch": 123, "closed": True}




# =============================================================================
# The MSA comes from MS_MSA_* (the smoke runner's microsoft:msa slot, or
# mu-smoke-login MSA --provider microsoft directly), never from C_*.
# =============================================================================


def test_preflight_probes_the_msa_by_its_own_family():
    env = _full_environ("microsoft")
    probes = _FakeProbes("microsoft", whoami={"MS_MSA": (200, {"email": "other@outlook.example",
                                                               "provider": "microsoft"})})
    text = "\n".join(ds.preflight("microsoft", env, isatty=True, probes=probes))
    assert "MS_MSA_BEARER" in text and "M.MSA" in text
    assert "mu-smoke-login.py MSA --provider microsoft" in text


def test_preflight_clients_key_the_msa_client_as_ms_msa(monkeypatch):
    env = _full_environ("microsoft", C_BEARER="t", C_REFRESH="r", C_EXPECTED_EMAIL="c@x.example")
    clients, _d1 = ds._preflight_clients("microsoft", env)
    try:
        assert set(clients) == {"A", "B", "MS_MSA"}
        assert clients["MS_MSA"]._id.expected_email == "me@outlook.example"
    finally:
        for c in clients.values():
            c.close()


def test_preflight_rejected_msa_refresh_names_the_msa_mint_command():
    env = _full_environ("microsoft")
    probes = _FakeProbes("microsoft", whoami={"MS_MSA": lib.RefreshRejected("me@outlook.example", 400,
                                                                            "invalid_grant")})
    line = next(x for x in ds.preflight("microsoft", env, isatty=True, probes=probes) if "MS_MSA_BEARER" in x)
    assert "mu-smoke-login.py MSA --provider microsoft" in line
    assert "mu-smoke-login.py MS_MSA" not in line


def test_preflight_checklist_marks_m_sob_opt_in_and_asks_for_a_terminal_only_with_it():
    text = "\n".join(ds.preflight_checklist("microsoft", _full_environ("microsoft"), isatty=False))
    assert "an interactive terminal on stdin" not in text and "[skip   ] M.SOB" in text
    assert "DELEGATION_SMOKE_SOB=1" in text
    text = "\n".join(ds.preflight_checklist("microsoft", _full_environ("microsoft", DELEGATION_SMOKE_SOB="1"),
                                            isatty=False))
    assert "[missing] an interactive terminal" in text
    assert "SOB" not in "\n".join(ds.preflight_checklist("google", _full_environ(), isatty=False))


# =============================================================================
# Assertion tightening (internal design notes, D-1 -
# D-11): every step proves the behaviour it names.
# =============================================================================


class _ScriptD1:
    """query/execute answered by the first `(substring, rows)` whose
    substring is in the SQL (rows may be a callable of the SQL); records
    every statement."""

    def __init__(self, answers=()):
        self.answers = list(answers)
        self.sql: list[str] = []

    def query(self, sql):
        self.sql.append(sql)
        for sub, rows in self.answers:
            if sub in sql:
                return rows(sql) if callable(rows) else rows
        return []

    def execute(self, sql):
        self.sql.append(sql)


NOW = 1_800_000_000.0
FUTURE = "2027-03-01T00:00:00.000Z"
PAST = "2020-01-01T00:00:00.000Z"
CB_G = DEV_URL + "/v1/webhook/google-calendar"


def _armed(**over):
    row = {"b_channel_id": "ch-1", "b_channel_expires": FUTURE, "b_callback": CB_G, "b_resource_id": "res-1"}
    row.update(over)
    return row


# -- D-1: the push channel is asserted, not observed --------------------------


def test_iso_ms_matches_the_worker_timestamp_shape():
    # audit_log.created_at and delegations.* are Date.toISOString(): a
    # seconds-only bound would sort after "…:03.456Z" for the same second.
    assert ds.iso_ms(0) == "1970-01-01T00:00:00.000Z"
    assert ds.iso_ms(NOW) < "2027-01-15T08:00:00.001Z"


def test_parse_iso_takes_graph_seven_digit_fractions():
    assert ds.parse_iso("2026-11-10T01:02:03.4560000Z").timestamp() == ds.parse_iso("2026-11-10T01:02:03.456Z").timestamp()
    assert ds.parse_iso(None) is None and ds.parse_iso("garbage") is None


def test_expected_callback_is_the_provider_webhook_on_this_deployment():
    assert ds.expected_callback(DEV_URL, "google") == (DEV_URL, "/v1/webhook/google-calendar")
    assert ds.expected_callback(DEV_URL, "microsoft") == (DEV_URL, "/v1/webhook/microsoft-calendar")
    assert ds.expected_callback("https://x.workers.dev", "google") == (None, "/v1/webhook/google-calendar")


def test_expected_callback_paths_match_the_worker():
    src = (BIN.parent / "worker/src/webhooks/callback-url.ts").read_text()
    for path in ds.WEBHOOK_PATHS.values():
        assert "${env.OAUTH_ISSUER}" + path in src


def test_channel_armed_problem():
    exp = ds.expected_callback(DEV_URL, "google")
    assert ds.channel_armed_problem(_armed(), exp, NOW) is None
    assert "channel_id is NULL" in ds.channel_armed_problem(_armed(b_channel_id=None), exp, NOW)
    assert "expired" in ds.channel_armed_problem(_armed(b_channel_expires=PAST), exp, NOW)
    assert "channel_expires_at" in ds.channel_armed_problem(_armed(b_channel_expires=None), exp, NOW)
    assert "callback" in ds.channel_armed_problem(_armed(b_callback=CB_G.replace("google", "microsoft")), exp, NOW)
    assert "callback" in ds.channel_armed_problem(_armed(b_callback="https://other.example/v1/webhook/google-calendar"),
                                                  exp, NOW)
    # A *.workers.dev target can't know its issuer: the path still must match.
    wd = ds.expected_callback("https://x.workers.dev", "google")
    assert ds.channel_armed_problem(_armed(), wd, NOW) is None
    assert ds.channel_armed_problem(_armed(b_callback="https://o.example/v1/webhook/microsoft-calendar"), wd, NOW)


def test_channel_armed_problem_microsoft_poll_fallback_is_named_not_failed():
    exp = ds.expected_callback(DEV_URL, "microsoft")
    none = _armed(b_channel_id=None, b_channel_expires=None, b_callback=None)
    assert ds.channel_armed_problem(none, exp, NOW, provider="microsoft") is None
    assert ds.channel_outcome(none) == "poll_fallback"
    assert ds.channel_outcome(_armed()) == "push"
    # An armed Microsoft subscription is held to the same shape.
    bad = _armed(b_callback=CB_G)
    assert "callback" in ds.channel_armed_problem(bad, exp, NOW, provider="microsoft")


def test_state_sql_reads_the_channel_and_pair_lifecycle_columns():
    sql = ds.state_sql(A, B)
    for col in ("b_channel_expires", "b_resource_id", "b_has_sync_token", "pair_lost_at", "pair_verified_at",
                "b_home_tz"):
        assert col in ds.STATE_KEYS and f" AS {col}" in sql
    # The sync token is a credential-adjacent cursor: only whether it is set.
    assert "next_sync_token IS NOT NULL" in sql
    assert " next_sync_token AS" not in sql


def test_push_nudge_note_is_an_observation_on_google_only():
    # A healthy push plus the DO debounce and a solve can outlast the 60 s
    # nudge; a dead channel still fails at the timeout.
    assert "nudge" in ds.push_nudge_note("google", True)
    assert ds.push_nudge_note("google", False) is None
    assert ds.push_nudge_note("microsoft", True) is None
    assert not hasattr(ds, "push_nudge_problem")


def test_wait_for_plan_records_whether_it_nudged(monkeypatch):
    plan = {"plan_hash": "new", "render_snapshot": {}}
    smoke = _poll_smoke(monkeypatch, [None] * 15 + [plan])
    smoke.wait_for_plan("c", "old", 240.0, nudge=lambda: None)
    assert smoke.nudged is True
    smoke = _poll_smoke(monkeypatch, [plan])
    smoke.wait_for_plan("c", "old", 240.0, nudge=lambda: None)
    assert smoke.nudged is False


def _d3_smoke(monkeypatch, provider="google", nudged=False):
    smoke = _smoke(monkeypatch, provider)
    smoke.d2_chunk = ("2026-11-09T22:00:00+00:00", "2026-11-09T23:00:00+00:00")
    smoke.d2_plan = "h0"
    counts = iter([1, 2])
    monkeypatch.setattr(smoke, "state", lambda: {"b_plans": next(counts)})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda *a: "ev")

    def wait(*a, **k):
        smoke.nudged = nudged
        return {"plan_hash": "h1"}

    monkeypatch.setattr(smoke, "wait_for_plan", wait)
    return smoke


def test_d3_google_records_a_replan_that_came_only_after_the_nudge(monkeypatch):
    smoke = _d3_smoke(monkeypatch, nudged=True)
    smoke.d3()
    assert any("D3" in n and "nudge" in n for n in smoke.notes)
    smoke = _d3_smoke(monkeypatch, nudged=False)
    smoke.d3()
    assert not any("nudge" in n for n in smoke.notes)


def test_d3_microsoft_names_the_channel_outcome(monkeypatch):
    smoke = _d3_smoke(monkeypatch, "microsoft", nudged=True)
    smoke.channel_mode = "poll_fallback"
    smoke.d3()
    assert any("D3" in n and "poll_fallback" in n for n in smoke.notes)


def test_d3_records_the_conflict_title(monkeypatch):
    smoke = _smoke(monkeypatch)
    created: list[str] = []

    class _Cal:
        def create_event(self, title, s, e):
            created.append(title)
            return "ev-1"

        def close(self):
            pass

    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _Cal())
    assert smoke._conflict_on_b("s", "e", "conflict") == "ev-1"
    assert smoke.conflict_titles["ev-1"] == created[0] == f"{ds.TITLE_PREFIX} conflict {smoke.run_id}"


# -- D-1 / D-4 / D-11: D1 bootstrap side effects ------------------------------


def _d1_smoke(monkeypatch, provider="google", state=None, audit=None, scopes_after=None, mail=None, route=None):
    smoke = _smoke(monkeypatch, provider)
    smoke.sleep = lambda s: None
    original = "openid " + " ".join(ds.DELEGATION_SCOPES[provider])
    scopes = iter([original, scopes_after if scopes_after is not None else original])
    monkeypatch.setattr(smoke, "a_scopes", lambda: next(scopes))
    listings = iter([{"can_act_for": []}] + [{"can_act_for": [{"owner": B, "status": "active"}]}] * 10)
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: next(listings))
    calls = {"n": 0}

    def as_b(method, path, **k):
        calls["n"] += 1
        if calls["n"] == 1:
            return _Resp(403, {"error": "reconsent_required"})
        r = _Resp(200, {"tasks": []})
        r.headers = {"Optical-Acting-For": B}
        return r

    monkeypatch.setattr(smoke, "as_b", as_b)
    base = {"pair_rows": 1, "pair_status": "active", "b_users": 1, "b_sync_credential": A,
            "pair_role": "writer" if provider == "google" else "write", "b_active": 1,
            "b_home_tz": "UTC" if provider == "google" else None,
            "pair_mail_route": route,
            "pair_anchor": "tid:oid", "b_done_color": ds.OPTICAL_DONE_CATEGORY,
            **_armed(b_callback=DEV_URL + ds.WEBHOOK_PATHS[provider])}
    base.update(state or {})
    monkeypatch.setattr(smoke, "state", lambda: dict(base))
    smoke.d1 = _ScriptD1([("FROM delegations WHERE delegate_subject", [{"owner_subject": B}]),
                          ("FROM audit_log", audit if audit is not None else [{"table_name": "delegations", "n": 1}])])
    footer = ds.FOOTER_TEMPLATE.format(principal=B, delegate=A)
    sender = A if provider == "google" else B
    msgs = mail if mail is not None else [{"id": "n1", "from": sender, "to": [B], "text": footer,
                                           "subject": ds.DISCOVERED_NOTICE_SUBJECT}]
    monkeypatch.setattr(ds, "sent_mail_since", lambda sched, provider, epoch: msgs)
    monkeypatch.setattr(ds.time, "time", lambda: NOW)
    return smoke


def test_d1_passes_with_every_bootstrap_side_effect(monkeypatch):
    smoke = _d1_smoke(monkeypatch)
    smoke.d1_step()
    assert smoke.channel_mode == "push"
    audit = [s for s in smoke.d1.sql if "FROM audit_log" in s]
    assert audit and "'act_as_discovered'" in audit[0] and f"created_at >= '{ds.iso_ms(NOW - 5)}'" in audit[0]


def test_d1_fails_without_a_google_push_channel(monkeypatch):
    smoke = _d1_smoke(monkeypatch, state={"b_channel_id": None})
    with pytest.raises(AssertionError, match="channel_id is NULL"):
        smoke.d1_step()


def test_d1_microsoft_poll_fallback_is_a_named_outcome(monkeypatch):
    smoke = _d1_smoke(monkeypatch, "microsoft", state={"b_channel_id": None, "b_callback": None})
    smoke.d1_step()
    assert smoke.channel_mode == "poll_fallback"
    assert any("poll_fallback" in n for n in smoke.notes)


def test_d1_microsoft_poll_fallback_accepts_no_sync_row_yet(monkeypatch):
    # Graph refused the subscription: no calendar_sync row until a */5 tick.
    smoke = _d1_smoke(monkeypatch, "microsoft", state={"b_channel_id": None, "b_callback": None,
                                                       "b_sync_credential": None})
    smoke.d1_step()
    assert smoke.channel_mode == "poll_fallback"
    assert any("poll_fallback" in n and "credential_subject" in n for n in smoke.notes)


def test_d1_google_still_needs_a_as_the_credential(monkeypatch):
    smoke = _d1_smoke(monkeypatch, state={"b_sync_credential": None})
    with pytest.raises(AssertionError, match="credential_subject"):
        smoke.d1_step()


def test_d1_fails_when_the_reconsent_restore_did_not_stick(monkeypatch):
    smoke = _d1_smoke(monkeypatch, scopes_after="openid")
    with pytest.raises(AssertionError, match="scopes"):
        smoke.d1_step()


@pytest.mark.parametrize("state,match", [
    ({"pair_role": "writerWithoutPrivateAccess"}, "access_role"),
    ({"b_active": 0}, "is_active"),
    ({"b_home_tz": None}, "home_tz"),
])
def test_d1_fails_on_a_wrong_bootstrap_row(monkeypatch, state, match):
    smoke = _d1_smoke(monkeypatch, state=state)
    with pytest.raises(AssertionError, match=match):
        smoke.d1_step()


def test_d1_fails_without_the_discovered_audit_row(monkeypatch):
    smoke = _d1_smoke(monkeypatch, audit=[])
    with pytest.raises(AssertionError, match="act_as_discovered"):
        smoke.d1_step()


def test_d1_fails_without_the_discovered_notice(monkeypatch):
    smoke = _d1_smoke(monkeypatch, mail=[])
    with pytest.raises(AssertionError, match=ds.DISCOVERED_NOTICE_SUBJECT):
        smoke.d1_step()


def test_d1_discovered_notice_needs_the_footer(monkeypatch):
    smoke = _d1_smoke(monkeypatch, mail=[{"id": "n", "from": A, "to": [B], "text": "no footer here",
                                          "subject": ds.DISCOVERED_NOTICE_SUBJECT}])
    with pytest.raises(AssertionError, match="footer"):
        smoke.d1_step()


def test_d1_google_notice_was_sent_before_any_route_probe(monkeypatch):
    # The pair is created by the request that sends the notice, so its route
    # was unprobed (From A) even if a later listing probes 'principal'.
    smoke = _d1_smoke(monkeypatch, route="principal")
    smoke.d1_step()


def test_bootstrap_problem():
    ok = {"pair_role": "writer", "b_active": 1, "b_home_tz": "Australia/Sydney"}
    assert ds.bootstrap_problem(ok, "google") is None
    assert ds.bootstrap_problem({**ok, "pair_role": "write", "b_home_tz": None}, "microsoft") is None
    assert "access_role" in ds.bootstrap_problem({**ok, "pair_role": "owner"}, "google")
    assert "is_active" in ds.bootstrap_problem({**ok, "b_active": None}, "google")
    assert "home_tz" in ds.bootstrap_problem({**ok, "b_home_tz": ""}, "google")
    # Microsoft's verify reports no zone, so bootstrap seeds none.
    ms = {**ok, "pair_role": "write", "b_home_tz": None}
    assert ds.bootstrap_problem(ms, "microsoft") is None
    assert "home_tz" in ds.bootstrap_problem({**ms, "b_home_tz": "UTC"}, "microsoft")


def test_bootstrap_home_tz_follows_the_providers_verify():
    # The expectation is pinned to the provider source: a worker that starts
    # seeding a Microsoft principal's zone flips this test.
    ms = (BIN.parent / "worker/src/providers/microsoft-delegation-provider.ts").read_text()
    g = (BIN.parent / "worker/src/providers/google-delegation-provider.ts").read_text()
    assert ('kind: "writable", accessRole: role, calendarTarget: mailbox, timeZone: null' in ms) == \
        (ds.BOOTSTRAP_HOME_TZ["microsoft"] is False)
    assert "timeZone: entry.timeZone ?? null" in g and ds.BOOTSTRAP_HOME_TZ["google"] is True


def test_discovered_notice_route():
    assert ds.discovered_notice_route("google", "principal") is None
    assert ds.discovered_notice_route("microsoft", "delegate") == "delegate"


@pytest.mark.parametrize("const,fn", [
    ("DISCOVERED_NOTICE_SUBJECT", "delegationDiscoveredEmail"),
    ("LOST_TO_PRINCIPAL_SUBJECT", "delegationAccessLostToPrincipalEmail"),
    ("LOST_TO_DELEGATE_SUBJECT", "delegationAccessLostToDelegateEmail"),
    ("DELEGATE_OFFBOARDED_SUBJECT", "delegationDelegateOffboardedEmail"),
])
def test_notice_subjects_match_the_worker_templates(const, fn):
    tpl = (BIN.parent / "worker/src/mail/lifecycle-templates.ts").read_text()
    body = tpl.split(f"export function {fn}(", 1)[1].split("export function", 1)[0]
    assert f'subject: "{getattr(ds, const)}"' in body


def test_notice_problem_matches_subject_recipient_and_sender():
    m = {"id": "1", "from": B, "to": [B], "subject": ds.LOST_TO_PRINCIPAL_SUBJECT, "text": ""}
    assert ds.notice_problem([m], ds.LOST_TO_PRINCIPAL_SUBJECT, [B], from_names=[B]) is None
    assert ds.notice_problem([m], ds.LOST_TO_DELEGATE_SUBJECT, [B]) is not None
    assert ds.notice_problem([m], ds.LOST_TO_PRINCIPAL_SUBJECT, [A]) is not None
    assert "From" in ds.notice_problem([m], ds.LOST_TO_PRINCIPAL_SUBJECT, [B], from_names=[A])


# -- D-2: an unshare while A carries B's transport releases A's channel -------


def test_ladder_runs_the_release_step_on_the_delegated_transport():
    for provider in ("google", "microsoft"):
        labels = [s.label for s in ds.ladder(provider)]
        assert labels.index("P37") < labels.index("CH.REL") < labels.index("D4") < labels.index("D5")
        if provider == "microsoft":
            assert labels.index("CH.REL") < labels.index("M.SOB")


def test_released_problem():
    ok = {"b_channel_id": None, "b_sync_credential": None, "b_has_sync_token": 0}
    assert ds.released_problem(ok) is None
    assert "channel_id" in ds.released_problem({**ok, "b_channel_id": "ch"})
    assert "credential_subject" in ds.released_problem({**ok, "b_sync_credential": A})
    assert "next_sync_token" in ds.released_problem({**ok, "b_has_sync_token": 1})


def test_lost_and_reactivated_state_problems():
    assert ds.lost_state_problem({"pair_status": "access_lost", "pair_lost_at": "2026-11-07T00:00:00.000Z"}) is None
    assert "access_lost" in ds.lost_state_problem({"pair_status": "active", "pair_lost_at": None})
    assert "lost_at" in ds.lost_state_problem({"pair_status": "access_lost", "pair_lost_at": None})
    since = "2026-11-07T00:00:00.000Z"
    good = {"pair_status": "active", "pair_lost_at": None, "pair_verified_at": "2026-11-07T00:00:05.123Z"}
    assert ds.reactivated_state_problem(good, since) is None
    assert "lost_at" in ds.reactivated_state_problem({**good, "pair_lost_at": since}, since)
    assert "verified_at" in ds.reactivated_state_problem({**good, "pair_verified_at": "2026-11-06T23:59:59.000Z"},
                                                         since)
    assert "active" in ds.reactivated_state_problem({**good, "pair_status": "access_lost"}, since)


def test_audit_rows_sql_and_problem():
    sql = ds.audit_rows_sql(B, A, "act_as_access_lost", "2026-11-07T00:00:00.000Z")
    assert sql.lstrip().upper().startswith("SELECT") and "GROUP BY table_name" in sql
    assert "action = 'act_as_access_lost'" in sql and "created_at >= '2026-11-07T00:00:00.000Z'" in sql
    assert ds.audit_problem([{"table_name": "delegations", "n": 1}], {"delegations": 1}, "x") is None
    assert "x" in ds.audit_problem([{"table_name": "delegations", "n": 2}], {"delegations": 1}, "x")
    assert ds.audit_problem([], {"delegations": 1}, "x") is not None


def test_old_channel_problem():
    assert ds.old_channel_problem(False, "ch") is None
    assert "still live" in ds.old_channel_problem(True, "ch")


def _chrel_smoke(monkeypatch, provider="google", stopped=False, release=True, resolve=None):
    smoke = _smoke(monkeypatch, provider)
    smoke.b_subject = B
    log: list = []
    before = _armed()
    after = {"b_channel_id": None, "b_sync_credential": None, "b_has_sync_token": 0,
             "pair_status": "access_lost", "pair_lost_at": "2026-11-07T00:00:00.000Z"}
    if not release:
        after = {**after, "b_channel_id": "ch-1", "b_sync_credential": A}
    states = iter([before] + [after] * 50)
    monkeypatch.setattr(smoke, "state", lambda: next(states))
    answers = iter(resolve or [_Resp(200, {}), _Resp(409, {"error": "delegation_access_lost"})])
    monkeypatch.setattr(smoke, "as_b", lambda m, p, **k: log.append((m, p)) or next(answers))
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: pytest.fail("the listing flips without a release"))
    monkeypatch.setattr(smoke, "_unshare", lambda cal, step: log.append(("unshare", step)))
    monkeypatch.setattr(smoke, "_reshare", lambda cal, step: log.append(("reshare", step)))
    monkeypatch.setattr(smoke, "_wait_reactivated", lambda t: log.append("reactivated"))
    monkeypatch.setattr(smoke, "_assert_lost", lambda since, step, notices=True: log.append(("lost", step, notices)))
    monkeypatch.setattr(smoke, "_assert_reactivated", lambda since, step: log.append(("reactivated-ok", step)))
    monkeypatch.setattr(smoke, "_old_channel_live", lambda ch, res: log.append(("stop", ch, res)) or stopped)
    monkeypatch.setattr(smoke, "_rearm_via_a", lambda: log.append("rearm"))
    smoke.b_cal_cached = object()
    return smoke, log


def test_ch_rel_unshares_drives_the_denial_and_asserts_the_release(monkeypatch):
    smoke, log = _chrel_smoke(monkeypatch)
    smoke.ch_rel()
    assert log[0] == ("unshare", "CH.REL")
    assert ("POST", "/v1/resolve") in log
    assert log.index(("lost", "CH.REL", False)) < log.index(("stop", "ch-1", "res-1"))
    assert log.index(("stop", "ch-1", "res-1")) < log.index(("reshare", "CH.REL")) < log.index("reactivated")
    # Re-armed through A last, so D5's handover has an old channel to verify.
    assert log[-2:] == [("reactivated-ok", "CH.REL"), "rearm"]


def _rearm_smoke(monkeypatch, provider="google", subscribed=True, state=None, mode="push"):
    smoke = _smoke(monkeypatch, provider)
    smoke.b_subject = B
    smoke.channel_mode = mode
    calls: list = []
    monkeypatch.setattr(smoke, "as_b", lambda m, p, **k: calls.append((m, p)) or _Resp(
        200, {"ok": True, "subscribed": subscribed}))
    row = {**_armed(b_callback=DEV_URL + ds.WEBHOOK_PATHS[provider]), "b_sync_credential": A, **(state or {})}
    monkeypatch.setattr(smoke, "state", lambda: dict(row))
    return smoke, calls


def test_rearm_via_a_subscribes_and_asserts_a_carries_the_channel(monkeypatch):
    smoke, calls = _rearm_smoke(monkeypatch)
    smoke._rearm_via_a()
    assert calls == [("POST", "/v1/webhook/subscribe")]


@pytest.mark.parametrize("kw,match", [
    ({"subscribed": False}, "subscribed"),
    ({"state": {"b_channel_id": None}}, "channel_id"),
    ({"state": {"b_sync_credential": None}}, "credential_subject"),
])
def test_rearm_via_a_fails_without_a_channel_armed_by_a(monkeypatch, kw, match):
    smoke, _ = _rearm_smoke(monkeypatch, **kw)
    with pytest.raises(AssertionError, match=match):
        smoke._rearm_via_a()


def test_rearm_via_a_microsoft_poll_fallback_is_named(monkeypatch):
    smoke, _ = _rearm_smoke(monkeypatch, "microsoft", subscribed=False, mode="poll_fallback",
                            state={"b_channel_id": None, "b_callback": None})
    smoke._rearm_via_a()
    assert any("CH.REL" in n and "poll_fallback" in n for n in smoke.notes)


def test_ch_rel_accepts_a_loss_another_path_recorded(monkeypatch):
    smoke, log = _chrel_smoke(monkeypatch, resolve=[_Resp(403, {"error": "act_as_unavailable",
                                                                 "status": "access_lost"})])
    smoke.ch_rel()


def test_ch_rel_fails_when_the_channel_was_not_released(monkeypatch):
    smoke, _ = _chrel_smoke(monkeypatch, release=False)
    with pytest.raises(AssertionError, match="channel_id"):
        smoke.ch_rel()


def test_ch_rel_fails_when_the_provider_still_had_the_old_channel(monkeypatch):
    smoke, log = _chrel_smoke(monkeypatch, stopped=True)
    with pytest.raises(AssertionError, match="still live"):
        smoke.ch_rel()
    assert ("reshare", "CH.REL") not in log


def test_ch_rel_times_out_when_access_is_never_lost(monkeypatch):
    smoke, _ = _chrel_smoke(monkeypatch, resolve=[_Resp(200, {})] * 10_000)
    with pytest.raises(AssertionError, match="CH.REL"):
        smoke.ch_rel()


def test_ch_rel_without_an_old_channel_records_why_nothing_was_stopped(monkeypatch):
    smoke, log = _chrel_smoke(monkeypatch, "microsoft")
    states = iter([{"b_channel_id": None}] + [{"b_channel_id": None, "b_sync_credential": None,
                                               "b_has_sync_token": 0}] * 50)
    monkeypatch.setattr(smoke, "state", lambda: next(states))
    smoke.ch_rel()
    assert not [x for x in log if isinstance(x, tuple) and x[0] == "stop"]
    assert any("CH.REL" in n and "no channel" in n for n in smoke.notes)


def test_old_channel_live_uses_the_provider_stop_with_a_token(monkeypatch):
    smoke = _smoke(monkeypatch)
    smoke.sa = object()
    seen = []
    monkeypatch.setattr(ds, "CalendarClient", lambda *a, **k: _StopCal())
    monkeypatch.setattr(ds, "stop_google_channel", lambda cal, ch, res: seen.append((ch, res)) or False)
    assert smoke._old_channel_live("ch-1", "res-1") is False
    assert seen == [("ch-1", "res-1")]
    ms = _smoke(monkeypatch, "microsoft")
    ms.sa = object()
    monkeypatch.setattr(ds, "GraphCalendarClient", lambda *a, **k: _StopCal())
    monkeypatch.setattr(ds, "stop_graph_subscription", lambda cal, ch: seen.append(ch) or True)
    assert ms._old_channel_live("sub-1", "") is True


# -- Google sharing changes are made with acl.update/insert and re-read -------


class _AclApi:
    """B's Google ACL: PUT updates an existing rule (404 if none), POST
    inserts, DELETE removes, GET reads. `refuse` maps method -> status."""

    BASE = "https://www.googleapis.com/calendar/v3"

    def __init__(self, role=None, refuse=None, echo=None):
        self.role, self.refuse, self.echo, self.calls = role, refuse or {}, echo, []

    def _authed(self, method, url, **kw):
        self.calls.append((method, url, kw.get("json")))
        req = httpx.Request(method, url)
        if method in self.refuse:
            return httpx.Response(self.refuse[method], request=req, json={"error": {"message": "no"}})
        if method == "GET":
            if self.role is None:
                return httpx.Response(404, request=req, json={})
            return httpx.Response(200, request=req, json={"role": self.role})
        if method == "DELETE":
            self.role = None
            return httpx.Response(204, request=req)
        if method == "PUT" and self.role is None:
            return httpx.Response(404, request=req, json={})
        self.role = kw["json"]["role"]
        return httpx.Response(200, request=req, json={"role": self.echo or self.role})

    def close(self):
        pass


def _gl_with(api):
    gl = ds.GoogleCalendarList.__new__(ds.GoogleCalendarList)
    gl._authed = api._authed
    gl.close = api.close
    return gl


def test_grant_role_updates_or_inserts_the_rule():
    api = _AclApi(role="reader")
    r = _gl_with(api).grant_role("primary", A, "writer")
    assert r.status_code == 200 and [c[0] for c in api.calls] == ["PUT"]
    api = _AclApi(role=None)
    r = _gl_with(api).grant_role("primary", A, "writer")
    assert r.status_code == 200 and [c[0] for c in api.calls] == ["PUT", "POST"]
    assert api.calls[1][2] == {"role": "writer", "scope": {"type": "user", "value": A}}


def test_acl_role_problem():
    assert ds.acl_role_problem(200, {"role": "writer"}, "writer") is None
    assert "409" in ds.acl_role_problem(409, {}, "writer")
    assert "reader" in ds.acl_role_problem(200, {"role": "reader"}, "writer")


def test_share_google_fails_when_google_keeps_another_role(monkeypatch):
    smoke = _smoke(monkeypatch)
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(_AclApi(role="reader", echo="reader")))
    with pytest.raises(AssertionError, match="reader"):
        smoke._share_google(object(), "writer")


def test_unshare_google_rereads_the_rule(monkeypatch):
    smoke = _smoke(monkeypatch)
    api = _AclApi(role="writer")
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(api))
    smoke._unshare(object(), "D6")
    assert [c[0] for c in api.calls] == ["DELETE", "GET"]
    stuck = _AclApi(role="writer", refuse={"DELETE": 500})
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(stuck))
    with pytest.raises(Exception):
        smoke._unshare(object(), "D6")


def test_p1_google_grants_writer_with_acl_update_and_checks_the_role(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")
    order: list = []

    class _CalB:
        _token = "tok"

        def _get_token(self):
            pass

        def insert_acl(self, *a, **k):
            pytest.fail("insert_acl reads a 409 of any role as success")

    class _SA:
        def request(self, method, path, **k):
            order.append(path)
            return httpx.Response(200, json={"subject": B})

    class _Reset:
        @staticmethod
        def purge_deactivated_user(*a, **k):
            return True

    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", lambda *a: _CalB())
    monkeypatch.setattr(ds, "_load_reset", lambda: _Reset)
    smoke = ds.DelegationSmoke(env, d1=_ScriptD1([("FROM users", [{"users": 0, "tokens": 0, "sync": 0}])]),
                               sa=_SA(), sb=None, http=None, sleep=lambda s: None)
    monkeypatch.setattr(smoke, "_share_google", lambda cal, role: order.append(("share", role)))
    monkeypatch.setattr(smoke, "wait_for_share", lambda: order.append("wait"))
    smoke.p1()
    assert order == [("share", "writer"), "wait", "/admin/offboard"]


def test_p1_fails_when_b_identity_or_sync_rows_survive_the_purge(monkeypatch):
    _set_env(monkeypatch)
    env = ds.SmokeEnv.from_environ("google")

    class _CalB:
        _token = "tok"

        def _get_token(self):
            pass

    class _SA:
        def request(self, method, path, **k):
            return httpx.Response(200, json={"subject": B})

    class _Reset:
        @staticmethod
        def purge_deactivated_user(*a, **k):
            return True

    monkeypatch.setattr(ds._smoke_lib, "make_calendar_client", lambda *a: _CalB())
    monkeypatch.setattr(ds, "_load_reset", lambda: _Reset)
    for row, match in (({"users": 0, "tokens": 1, "sync": 0}, "identity_tokens"),
                       ({"users": 0, "tokens": 0, "sync": 1}, "calendar_sync"),
                       ({"users": 1, "tokens": 0, "sync": 0}, "users")):
        smoke = ds.DelegationSmoke(env, d1=_ScriptD1([("FROM users", [row])]), sa=_SA(), sb=None, http=None,
                                   sleep=lambda s: None)
        monkeypatch.setattr(smoke, "_share_google", lambda cal, role: None)
        monkeypatch.setattr(smoke, "wait_for_share", lambda: None)
        with pytest.raises(AssertionError, match=match):
            smoke.p1()


def test_purge_problem():
    assert ds.purge_problem({"users": 0, "tokens": 0, "sync": 0}) is None
    assert "identity_tokens" in ds.purge_problem({"users": 0, "tokens": 1, "sync": 0})


# -- D-3: D2 audit is exact; the chunk was created by A on B's calendar -------


def test_acted_for_problem_wants_each_op_exactly_once():
    rows = [{"table_name": k, "n": 1} for k in ("createTask", "resolve", "commit", "acceptPlan")]
    assert ds.acted_for_problem(rows) is None
    assert ds.acted_for_problem(rows[:3]) is not None
    assert ds.acted_for_problem(rows + [{"table_name": "createTask", "n": 1}]) is None  # merged by GROUP BY
    assert ds.acted_for_problem([{**rows[0], "n": 2}, *rows[1:]]) is not None


def test_acted_for_ops_are_the_worker_operation_ids():
    for op, path in (("createTask", "handlers/tasks.ts"), ("resolve", "planning/resolve.ts"),
                     ("commit", "planning/commit.ts"), ("acceptPlan", "planning/accept.ts")):
        assert op in ds.EXPECTED_ACTED_FOR
        assert f'operationId: "{op}"' in (BIN.parent / "worker/src" / path).read_text()


def test_chunk_actor_problem():
    ev = {"id": "e", "creator": {"email": "A@x.example"}, "organizer": {"email": B}}
    assert ds.chunk_actor_problem(ev, A, [B]) is None
    assert "creator" in ds.chunk_actor_problem({**ev, "creator": {"email": B}}, A, [B])
    assert "organizer" in ds.chunk_actor_problem({**ev, "organizer": {"email": A}}, A, [B])


def test_d2_db_problem():
    rows = [{"table_name": k, "n": 1} for k in ds.EXPECTED_ACTED_FOR]
    plan = [{"subject": B, "committed_at": "2026-11-07T00:00:00.000Z"}]
    assert ds.d2_db_problem(plan, B, rows) is None
    assert "proposed_plans" in ds.d2_db_problem([], B, rows)
    assert "acted_for" in ds.d2_db_problem(plan, B, rows[:1])


# -- D-5: lost and reactivated leave their audit rows and notices -------------


def _lost_smoke(monkeypatch, state, audit, a_mail, b_mail, provider="google"):
    smoke = _smoke(monkeypatch, provider)
    smoke.b_subject = B
    smoke.sb2 = "sb2"
    monkeypatch.setattr(smoke, "state", lambda: dict(state))
    smoke.d1 = _ScriptD1([("FROM audit_log", audit)])
    monkeypatch.setattr(ds, "sent_mail_since", lambda sched, p, epoch: b_mail if sched == "sb2" else a_mail)
    return smoke


def _note(subject, frm, to):
    return {"id": subject, "from": frm, "to": [to], "subject": subject, "text": ""}


LOST = {"pair_status": "access_lost", "pair_lost_at": "2026-11-07T00:00:00.000Z"}
LOST_AUDIT = [{"table_name": "delegations", "n": 1}]


def test_assert_lost_checks_state_audit_and_both_notices(monkeypatch):
    smoke = _lost_smoke(monkeypatch, LOST, LOST_AUDIT, [_note(ds.LOST_TO_DELEGATE_SUBJECT, A, A)],
                        [_note(ds.LOST_TO_PRINCIPAL_SUBJECT, B, B)])
    smoke._assert_lost(NOW, "D6")
    assert "'act_as_access_lost'" in smoke.d1.sql[0]


@pytest.mark.parametrize("kw,match", [
    ({"state": {"pair_status": "active"}}, "access_lost"),
    ({"audit": []}, "act_as_access_lost"),
    ({"a_mail": []}, "You can no longer act for someone"),
    ({"b_mail": []}, "An assistant can no longer act for you"),
])
def test_assert_lost_fails_on_each_missing_effect(monkeypatch, kw, match):
    args = {"state": LOST, "audit": LOST_AUDIT, "a_mail": [_note(ds.LOST_TO_DELEGATE_SUBJECT, A, A)],
            "b_mail": [_note(ds.LOST_TO_PRINCIPAL_SUBJECT, B, B)], **kw}
    smoke = _lost_smoke(monkeypatch, **args)
    with pytest.raises(AssertionError, match=match):
        smoke._assert_lost(NOW, "D6")


def test_assert_lost_without_notices_checks_only_state_and_audit(monkeypatch):
    smoke = _lost_smoke(monkeypatch, LOST, LOST_AUDIT, [], [])
    smoke._assert_lost(NOW, "CH.REL", notices=False)


def test_assert_reactivated_checks_state_and_audit(monkeypatch):
    good = {"pair_status": "active", "pair_lost_at": None, "pair_verified_at": "2027-01-15T08:00:00.000Z"}
    smoke = _lost_smoke(monkeypatch, good, [{"table_name": "delegations", "n": 1}], [], [])
    smoke._assert_reactivated(NOW, "D6")
    assert "'act_as_reactivated'" in smoke.d1.sql[0]
    smoke = _lost_smoke(monkeypatch, good, [], [], [])
    with pytest.raises(AssertionError, match="act_as_reactivated"):
        smoke._assert_reactivated(NOW, "D6")


def _audit_db(rows):
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE audit_log (subject TEXT, actor TEXT, action TEXT, table_name TEXT, created_at TEXT)")
    db.executemany("INSERT INTO audit_log VALUES (?, ?, ?, 'delegations', ?)", [(B, A, a, t) for a, t in rows])
    return db


# D6 then D7 as a fast (local) run leaves them: D7's lost lands 1.4 s after D6's
# reactivation, inside the 5 s a step backdates its window by.
_D6_D7 = [("act_as_access_lost", "2026-11-09T23:01:23.460Z"), ("act_as_reactivated", "2026-11-09T23:02:21.236Z"),
          ("act_as_access_lost", "2026-11-09T23:02:22.695Z"), ("act_as_reactivated", "2026-11-09T23:03:24.629Z")]


def test_a_reactivation_is_counted_only_after_the_loss_it_ends():
    """D7's window (t1 = after its loss, minus 5 s) reaches back over D6's
    reactivation when the steps run seconds apart: the count starts at the
    latest act_as_access_lost row, so only D7's own reactivation is counted."""
    db = _audit_db(_D6_D7)
    since = "2026-11-09T23:02:18.000Z"
    sql = ds.audit_rows_sql(B, A, "act_as_reactivated", since, after="act_as_access_lost")
    assert [tuple(r) for r in db.execute(sql)] == [("delegations", 1)]
    # Without the floor, the old count: both reactivations.
    assert [tuple(r) for r in db.execute(ds.audit_rows_sql(B, A, "act_as_reactivated", since))] == [("delegations", 2)]


def test_a_loss_is_counted_only_after_the_previous_reactivation():
    db = _audit_db(_D6_D7[:3])
    sql = ds.audit_rows_sql(B, A, "act_as_access_lost", "2026-11-09T23:01:00.000Z", after="act_as_reactivated")
    assert [tuple(r) for r in db.execute(sql)] == [("delegations", 1)]
    # No earlier transition (CH.REL's first loss): the step's own window applies.
    db = _audit_db(_D6_D7[:1])
    assert [tuple(r) for r in db.execute(sql)] == [("delegations", 1)]


def test_assert_lost_and_reactivated_floor_on_the_opposite_transition(monkeypatch):
    good = {"pair_status": "active", "pair_lost_at": None, "pair_verified_at": "2027-01-15T08:00:00.000Z"}
    smoke = _lost_smoke(monkeypatch, good, [{"table_name": "delegations", "n": 1}], [], [])
    smoke._assert_reactivated(NOW, "D7")
    assert "action = 'act_as_access_lost'" in smoke.d1.sql[0]
    smoke = _lost_smoke(monkeypatch, LOST, LOST_AUDIT, [], [])
    smoke._assert_lost(NOW, "D7", notices=False)
    assert "action = 'act_as_reactivated'" in smoke.d1.sql[0]

def test_d6_asserts_lost_then_reactivated_effects_in_order(monkeypatch):
    smoke, log = _d6_smoke(monkeypatch)
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda cal, a, state: "deleted" if state == "absent"
                        else "created")
    smoke.d6()
    lost = next(i for i, x in enumerate(log) if isinstance(x, tuple) and x[0] == "lost")
    react = log.index("reactivated")
    assert lost < react < next(i for i, x in enumerate(log) if isinstance(x, tuple) and x[0] == "react-ok")


def test_d7_asserts_lost_then_reactivated_effects(monkeypatch):
    smoke = _smoke(monkeypatch)
    log: list = []

    class _GL:
        def __init__(self, *a):
            pass

        def remove(self, cal):
            return 204

        def present(self, cal):
            return True

        def close(self):
            pass

    monkeypatch.setattr(ds, "GoogleCalendarList", _GL)
    monkeypatch.setattr(smoke, "listing", lambda *a, **k: {"can_act_for": [{"owner": B, "status": "access_lost"}]})
    monkeypatch.setattr(smoke, "_wait_reactivated", lambda t: log.append("reactivated"))
    monkeypatch.setattr(smoke, "_assert_lost", lambda since, step, notices=True: log.append(("lost", step)))
    monkeypatch.setattr(smoke, "_assert_reactivated", lambda since, step: log.append(("react-ok", step)))
    smoke.d7()
    assert log == [("lost", "D7"), "reactivated", ("react-ok", "D7")]


# -- D-6: P37 is slot-matched; role changes are awaited and restored ----------


P_START = "2026-11-17T09:00:00+00:00"


def _slot_snap(entries):
    return {"days": [{"date": "2026-11-17", "before": [
        {"title": t, "start": s, "end": s, "role": "existing", "origin": "own_event"} for t, s in entries],
        "after": []}]}


def test_snapshot_title_problem_is_slot_matched():
    title = "[dlg-smoke] private x"
    # Visible: the title at the private event's start.
    assert ds.snapshot_title_problem(_slot_snap([(title, "2026-11-17T09:00:00Z")]), title, True, P_START) is None
    assert "not shown" in ds.snapshot_title_problem(_slot_snap([(title, "2026-11-17T10:00:00Z")]), title, True,
                                                   P_START)
    # Hidden: a Busy entry at that start; a Busy elsewhere proves nothing.
    assert ds.snapshot_title_problem(_slot_snap([("Busy", "2026-11-17T09:00:00.000Z")]), title, False, P_START) is None
    assert "Busy" in ds.snapshot_title_problem(_slot_snap([("Busy", "2026-11-17T10:00:00Z")]), title, False, P_START)
    assert "leaked" in ds.snapshot_title_problem(_slot_snap([(title, "2026-11-17T12:00:00Z"),
                                                             ("Busy", "2026-11-17T09:00:00Z")]), title, False, P_START)


def _p37_google(monkeypatch, acl_status=200, restore_status=200):
    smoke = _smoke(monkeypatch)
    log: list = []
    monkeypatch.setattr(smoke, "tz_of_b", lambda: "UTC")
    monkeypatch.setattr(smoke, "seed_tasks", lambda *a, **k: ["t1", "t2"])
    monkeypatch.setattr(smoke, "resolve", lambda monday: {"plan_hash": "b0"})
    monkeypatch.setattr(smoke, "_conflict_on_b", lambda s, e, tag: "ev-c")
    smoke.conflict_titles["ev-c"] = "[dlg-smoke] p37 conflict x"
    monkeypatch.setattr(smoke, "listing", lambda client=None: {})
    monkeypatch.setattr(ds, "snapshot_title_problem", lambda snap, title, visible, start: log.append(
        ("snap", visible, start)))
    monkeypatch.setattr(smoke, "await_access_role", lambda want, timeout_s=300.0, **k: log.append(("role", want)))
    monkeypatch.setattr(smoke, "_p37_mail", lambda since, ev, plan_hash, visible, exclude=(): log.append(
        ("mail", visible)) or "m-1")
    statuses = iter([acl_status, restore_status])

    class _GL:
        def __init__(self, *a):
            pass

        def set_acl_role(self, cal, grantee, role):
            log.append(("acl", role))
            return httpx.Response(next(statuses), json={"role": role}, request=httpx.Request("PUT", "https://g"))

        def close(self):
            pass

    class _BCal:
        _token = "tok"

        def create_event(self, *a, **k):
            return "ev-private"

    class _ACal:
        def move_event(self, *a):
            log.append("move")

        def close(self):
            pass

    smoke.b_cal_cached = _BCal()
    monkeypatch.setattr(ds, "GoogleCalendarList", _GL)
    monkeypatch.setattr(smoke, "a_cal_on_b", lambda: _ACal())
    monkeypatch.setattr(smoke, "wait_for_plan", lambda *a, **k: log.append("wait") or {"plan_hash": "p1",
                                                                                       "render_snapshot": {}})
    return smoke, log


def test_p37_google_awaits_each_role_and_checks_render_and_mail(monkeypatch):
    smoke, log = _p37_google(monkeypatch)
    smoke.p37()
    p_start = ds.local_slot(smoke.w2 + ds.timedelta(days=1), 9, "UTC")[0]
    assert log == ["wait", ("snap", True, p_start), ("mail", True),
                   ("acl", "writerWithoutPrivateAccess"), ("role", "writerWithoutPrivateAccess"), "move",
                   "wait", ("snap", False, p_start), ("mail", False),
                   ("acl", "writer"), ("role", "writer")]


def test_p37_google_refused_role_change_fails_instead_of_passing(monkeypatch):
    smoke, log = _p37_google(monkeypatch, acl_status=400)
    with pytest.raises(AssertionError, match="writerWithoutPrivateAccess"):
        smoke.p37()
    assert "move" not in log


def test_p37_google_refused_restore_fails(monkeypatch):
    smoke, _ = _p37_google(monkeypatch, restore_status=403)
    with pytest.raises(AssertionError, match="writer"):
        smoke.p37()


# -- D-7: D5's handover stopped A's old channel; B's own one is this webhook --


def test_d5_stops_nothing_live_and_records_b_channel(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()])
    stops: list = []
    monkeypatch.setattr(smoke, "_old_channel_live", lambda ch, res: stops.append((ch, res)) or False)
    smoke.d5()
    assert stops == [("c0", "r0")]
    assert smoke.d5_channel == "c1"


def test_d5_fails_when_the_old_channel_was_still_live(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()])
    monkeypatch.setattr(smoke, "_old_channel_live", lambda ch, res: True)
    with pytest.raises(AssertionError, match="still live"):
        smoke.d5()


def test_d5_fails_when_b_channel_is_not_this_deployment_webhook(monkeypatch):
    smoke, _ = _d5_smoke(monkeypatch, [_notice()], callback="https://elsewhere.example/v1/webhook/google-calendar")
    monkeypatch.setattr(smoke, "_old_channel_live", lambda ch, res: False)
    with pytest.raises(AssertionError, match="callback"):
        smoke.d5()


# -- D-8: the replan mail is the one for this conflict and plan ---------------


def test_replan_subject_matches_the_renderer():
    src = (BIN.parent / "worker/src/diff/gmail-diff-renderer.ts").read_text()
    assert 'const shortHash = (h: string) => h.slice(0, 7);' in src
    assert 'return `Scheduler: replan for invite "${model.trigger.inviteTitle}" (${shortHash(planHash)})`;' in src
    assert ds.replan_subject_for("[dlg-smoke] conflict x", "abcdef0123") == \
        'Scheduler: replan for invite "[dlg-smoke] conflict x" (abcdef0)'


def _d3_mail_smoke(monkeypatch, msgs):
    smoke = _smoke(monkeypatch)
    smoke.sleep = lambda s: None
    smoke.d3_plan, smoke.d3_conflict = "abcdef0123", "ev"
    smoke.conflict_titles["ev"] = "[dlg-smoke] conflict x"
    monkeypatch.setattr(smoke, "state", lambda: {"pair_mail_route": None})
    monkeypatch.setattr(ds, "sent_mail_since", lambda *a: msgs)
    monkeypatch.setattr(ds.time, "monotonic", iter(range(0, 100_000, 30)).__next__)
    return smoke


def _replan_mail(subject):
    return {"id": "m", "from": A, "to": [B], "subject": subject,
            "text": ds.FOOTER_TEMPLATE.format(principal=B, delegate=A)}


def test_d3_mail_needs_the_replan_subject_for_this_conflict_and_plan(monkeypatch):
    good = ds.replan_subject_for("[dlg-smoke] conflict x", "abcdef0123")
    _d3_mail_smoke(monkeypatch, [_replan_mail(good)]).d3_mail()
    with pytest.raises(AssertionError, match="replan for invite"):
        _d3_mail_smoke(monkeypatch, [_replan_mail("Scheduler: weekly replan ready (abcdef0)")]).d3_mail()


def test_mail_title_problem():
    t = "[dlg-smoke] private x"
    assert ds.mail_title_problem({"text": f"<td>{t}</td>"}, t, True) is None
    assert "missing" in ds.mail_title_problem({"text": "Busy"}, t, True)
    assert ds.mail_title_problem({"text": "Busy"}, t, False) is None
    assert "leaked" in ds.mail_title_problem({"text": t}, t, False)
    assert "Busy" in ds.mail_title_problem({"text": "nothing"}, t, False)


def test_p37_mail_reads_a_sent_mail_for_the_plan(monkeypatch):
    smoke = _smoke(monkeypatch)
    smoke.sleep = lambda s: None
    smoke.conflict_titles["ev"] = "[dlg-smoke] p37 conflict x"
    subject = ds.replan_subject_for("[dlg-smoke] p37 conflict x", "p1aaaaaaa")
    msgs = [{"id": "old", "from": A, "to": [B], "subject": subject, "text": smoke.private_title},
            {"id": "new", "from": A, "to": [B], "subject": subject, "text": "Busy"}]
    monkeypatch.setattr(ds, "sent_mail_since", lambda *a: msgs)
    assert smoke._p37_mail(NOW, "ev", "p1aaaaaaa", True) == "old"
    assert smoke._p37_mail(NOW, "ev", "p1aaaaaaa", False, exclude=("old",)) == "new"
    with pytest.raises(AssertionError, match="leaked"):
        smoke._p37_mail(NOW, "ev", "p1aaaaaaa", False, exclude=("new",))


# -- D-9: the MSA proves the scope rule, not just whoami ---------------------


def test_msa_expectation():
    assert ds.msa_expectation("openid Calendars.ReadWrite") == (403, "reconsent_required")
    full = "openid " + " ".join(ds.DELEGATION_SCOPES["microsoft"])
    assert ds.msa_expectation(full) == (403, "not_authorised_for_owner")
    assert ds.msa_expectation(None) == (403, "reconsent_required")


def _msa_smoke(monkeypatch, scopes, listing, answer):
    smoke = _smoke(monkeypatch, "microsoft", MS_MSA_BEARER="t", MS_MSA_REFRESH="r",
                   MS_MSA_EXPECTED_EMAIL="me@outlook.example")
    seen: list = []

    class _SC:
        def request(self, method, path, **kw):
            seen.append((method, path, kw.get("on_behalf_of")))
            if path == "/v1/whoami":
                return _Resp(200, {"provider": "microsoft"})
            if path == "/v1/act-as":
                return _Resp(200, listing)
            return _Resp(*answer)

    smoke.sc = _SC()
    smoke.d1 = _ScriptD1([("FROM identity_tokens", [{"scopes": scopes}])])
    return smoke, seen


def test_m_msa_without_the_shared_scope_expects_reconsent(monkeypatch):
    smoke, seen = _msa_smoke(monkeypatch, "openid", {"can_act_for": []}, (403, {"error": "reconsent_required"}))
    smoke.m_msa()
    assert ("GET", "/v1/tasks", smoke.b_addr) in seen


def test_m_msa_with_the_scope_expects_not_authorised(monkeypatch):
    full = " ".join(ds.DELEGATION_SCOPES["microsoft"])
    smoke, _ = _msa_smoke(monkeypatch, full, {"can_act_for": []}, (403, {"error": "not_authorised_for_owner"}))
    smoke.m_msa()
    smoke, _ = _msa_smoke(monkeypatch, full, {"can_act_for": []}, (403, {"error": "reconsent_required"}))
    with pytest.raises(AssertionError, match="not_authorised_for_owner"):
        smoke.m_msa()


def test_m_msa_fails_when_the_msa_lists_an_owner(monkeypatch):
    smoke, _ = _msa_smoke(monkeypatch, "openid", {"can_act_for": [{"owner": B}]},
                          (403, {"error": "reconsent_required"}))
    with pytest.raises(AssertionError, match="can_act_for"):
        smoke.m_msa()


# -- D-10: teardown re-reads what it undid and fails the run on residue -------


def test_teardown_residue():
    assert ds.teardown_residue(pairs=0, sharing=None, sync_rows=0, a_active=1, tasks=0) == []
    got = ds.teardown_residue(pairs=1, sharing="A still writer on B's calendar", sync_rows=2, a_active=0, tasks=3)
    text = "; ".join(got)
    for frag in ("delegations", "writer", "calendar_sync", "is_active", "tasks"):
        assert frag in text
    assert ds.teardown_residue(pairs=0, sharing=None, sync_rows=0, a_active=None, tasks=0)


def test_teardown_returns_the_residue_it_reads(monkeypatch):
    smoke, d1, _ = _teardown_smoke(monkeypatch, None)
    monkeypatch.setattr(smoke, "_sharing_residue", lambda: None)
    d1.answers = [("FROM users WHERE subject", [{"is_active": 1}])]
    orig = d1.query

    def query(sql):
        if "AS residue_sync" in sql:
            return [{"residue_sync": 1}]
        if "AS residue_tasks" in sql:
            return [{"residue_tasks": 0}]
        if "SELECT is_active FROM users" in sql:
            return [{"is_active": 1}]
        return orig(sql)

    d1.query = query
    residue = smoke.teardown()
    assert any("calendar_sync" in r for r in residue)


def test_teardown_clears_b_sync_row_a_carried(monkeypatch):
    smoke, d1, _ = _teardown_smoke(monkeypatch, None)
    smoke.teardown()
    clears = [s for s in d1.sql if s.startswith("UPDATE calendar_sync")]
    assert clears and f"credential_subject = '{A}'" in clears[0] and "credential_subject = NULL" in clears[0]


def test_teardown_clears_the_sync_row_after_a_stop_that_answered(monkeypatch):
    smoke, d1, stops = _teardown_smoke(monkeypatch, {
        "channel_id": "ch-a", "channel_resource_id": "res-b", "credential_subject": A})
    residue = smoke.teardown()
    assert stops == [("ch-a", "res-b")]
    assert [s for s in d1.sql if s.startswith("UPDATE calendar_sync")]
    assert not any("--stop-channels" in r for r in residue)


@pytest.mark.parametrize("sync", [
    {"channel_id": "ch-a", "channel_resource_id": "res-b", "credential_subject": A},
    {"channel_id": "ch-a", "channel_resource_id": None, "credential_subject": A},  # unstoppable on Google
])
def test_teardown_keeps_the_sync_row_when_the_stop_failed(monkeypatch, sync):
    smoke, d1, _ = _teardown_smoke(monkeypatch, sync)

    def boom(cal, ch, res):
        req = httpx.Request("POST", "https://g/channels/stop")
        raise httpx.HTTPStatusError("500", request=req, response=httpx.Response(500, request=req))

    monkeypatch.setattr(ds, "stop_google_channel", boom)
    residue = smoke.teardown()
    assert not [s for s in d1.sql if s.startswith("UPDATE calendar_sync")]
    hint = next(r for r in residue if "--stop-channels" in r)
    assert "ch-a" in hint and ("--resource-id res-b" in hint or sync["channel_resource_id"] is None)


def test_sharing_residue_google(monkeypatch):
    smoke = _smoke(monkeypatch)
    assert smoke._sharing_residue() is None   # P1 never ran: nothing was shared
    smoke.b_cal_cached = object()
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(_AclApi(role=None)))
    assert smoke._sharing_residue() is None
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(_AclApi(role="writer")))
    assert "writer" in smoke._sharing_residue()
    monkeypatch.setattr(smoke, "_b_acl", lambda cal: _gl_with(_AclApi(refuse={"GET": 401})))
    assert "unverified" in smoke._sharing_residue()


def test_sharing_residue_microsoft(monkeypatch):
    smoke = _ms_smoke(monkeypatch)
    smoke.b_cal_cached = _GraphPerms([_perm(A, "delegateWithPrivateEventAccess")])
    assert A in smoke._sharing_residue()
    smoke.b_cal_cached = _GraphPerms([_perm("other@x.example", "read")])
    assert smoke._sharing_residue() is None


def test_main_fails_the_run_on_teardown_residue(monkeypatch, capsys):
    _set_env(monkeypatch)

    class _C:
        refresh_token = "A-refresh"

        def close(self):
            pass

    monkeypatch.setattr(ds, "_preflight_clients", lambda p, e: ({"A": _C(), "B": _C()}, None))
    monkeypatch.setattr(ds, "preflight", lambda *a, **k: [])
    monkeypatch.setattr(ds, "install_termination_handler", lambda: None)
    monkeypatch.setattr(ds, "run_steps", lambda steps: [ds.StepResult(s.label, True, 0.1) for s in steps])
    monkeypatch.setattr(ds.DelegationSmoke, "teardown", lambda self: ["1 delegations row(s) left"])
    assert ds.main([]) == 1
    assert "teardown incomplete: 1 delegations row(s) left" in capsys.readouterr().out
    monkeypatch.setattr(ds.DelegationSmoke, "teardown", lambda self: [])
    assert ds.main([]) == 0


def test_parse_args_summary_file_defaults_to_the_runner_env_var(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_SUMMARY_PATH", raising=False)
    assert ds.parse_args([]).summary_file is None
    monkeypatch.setenv("SMOKE_SUMMARY_PATH", str(tmp_path / "env.log"))
    assert ds.parse_args([]).summary_file == str(tmp_path / "env.log")
    assert ds.parse_args(["--summary-file", str(tmp_path / "f.log")]).summary_file == str(tmp_path / "f.log")


def test_main_writes_the_runner_summary_file(monkeypatch, tmp_path):
    # R1: the summary the runner classifies (step lines, TOTAL, and the
    # teardown verdict) also goes to --summary-file.
    _set_env(monkeypatch)

    class _C:
        refresh_token = "A-refresh"

        def close(self):
            pass

    monkeypatch.setattr(ds, "_preflight_clients", lambda p, e: ({"A": _C(), "B": _C()}, None))
    monkeypatch.setattr(ds, "preflight", lambda *a, **k: [])
    monkeypatch.setattr(ds, "install_termination_handler", lambda: None)
    monkeypatch.setattr(ds, "run_steps", lambda steps: [ds.StepResult(s.label, True, 0.1) for s in steps])
    monkeypatch.setattr(ds.DelegationSmoke, "teardown", lambda self: [])
    path = tmp_path / "summary.log"
    assert ds.main(["--summary-file", str(path)]) == 0
    text = path.read_text()
    assert reg.classify_run("delegation-smoke", 0, text, mode="default").status == "PASS"
    monkeypatch.setattr(ds.DelegationSmoke, "teardown", lambda self: ["1 delegations row(s) left"])
    assert ds.main(["--summary-file", str(path)]) == 1
    assert "teardown incomplete: 1 delegations row(s) left" in path.read_text()


LEAKY = [
    "  I1: PASS  (1.0s)  bearer " + "Q" * 43,
    "  I2: PASS  (1.0s)  google ya29.a0AfH6SMBx-secret_part",
    "  I3: PASS  (1.0s)  graph eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
]


def test_emit_summary_writes_tokens_masked(tmp_path):
    # The file sits on disk under the runner's logs/: never a token in it,
    # even if the runner dies before its own scrub.
    path = tmp_path / "summary.log"
    ds.emit_summary(LEAKY, str(path))
    text = path.read_text()
    assert "Q" * 43 not in text and "ya29." not in text and "eyJhbGciOi" not in text
    assert text.count("[REDACTED-TOKEN]") == 3
    assert text.splitlines()[0].startswith("  I1: PASS  (1.0s)  bearer ")


# -- D-11: the smaller ones ---------------------------------------------------


def test_notice_delegates_reads_the_list_from_text_and_html():
    text = f"These people can act for you:\n\n- {A}\n- c@x.example\n\nEach of them"
    assert ds.notice_delegates(text) == [A, "c@x.example"]
    html_body = f"<p>These people:</p><p>- {A}<br>- c@x.example</p><p>Each</p>"
    assert ds.notice_delegates(html_body) == [A, "c@x.example"]
    assert ds.notice_delegates(text + "\n" + html_body) == [A, "c@x.example"]


def test_sign_in_notice_problem_wants_exactly_a_from_b():
    assert ds.sign_in_notice_problem([_notice(text=f"- {A}\n- c@x.example\n")], [B], A) is not None
    assert "From" in ds.sign_in_notice_problem([{**_notice(), "from": A}], [B], A)


def test_dead_link_problem():
    src = (BIN.parent / "worker/src/planning/accept.ts").read_text()
    assert f'invalidLink: "{ds.INVALID_LINK_COPY}"' in src
    assert ds.dead_link_problem(400, f"<p>{ds.INVALID_LINK_COPY}</p>") is None
    assert "400" in ds.dead_link_problem(200, "ok")
    assert "invalid" in ds.dead_link_problem(400, "<p>nope</p>")


def test_d6_link_checks_the_page_the_plan_and_the_link_after_the_reshare(monkeypatch):
    smoke, log = _d6_smoke(monkeypatch)
    smoke.env = smoke.env  # noqa
    monkeypatch.setattr(smoke, "commit_or_confirm", lambda h: (202, "https://x/v1/plans/h/accept?t=tok"))
    pages = iter([(200, f"This plan is for the calendar of <strong>{B}</strong>"),
                  (400, ds.INVALID_LINK_COPY),
                  (200, f"This plan is for the calendar of <strong>{B}</strong>")])

    class _Http:
        def get(self, url):
            status, text = next(pages)
            return httpx.Response(status, text=text, request=httpx.Request("GET", url))

    smoke.http = _Http()
    smoke.d1 = _ScriptD1([("FROM proposed_plans", [{"committed_at": None}])])
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda cal, a, state: "deleted")
    smoke.d6()
    assert smoke.d6_link is None


def test_d6_link_fails_when_the_link_stays_dead_after_the_reshare(monkeypatch):
    smoke, log = _d6_smoke(monkeypatch)
    monkeypatch.setattr(smoke, "commit_or_confirm", lambda h: (202, "https://x/v1/plans/h/accept?t=tok"))
    pages = iter([(200, f"This plan is for the calendar of <strong>{B}</strong>"),
                  (400, ds.INVALID_LINK_COPY), (400, ds.INVALID_LINK_COPY)])

    class _Http:
        def get(self, url):
            status, text = next(pages)
            return httpx.Response(status, text=text, request=httpx.Request("GET", url))

    smoke.http = _Http()
    smoke.d1 = _ScriptD1([("FROM proposed_plans", [{"committed_at": None}])])
    monkeypatch.setattr(ds, "ensure_graph_delegate", lambda cal, a, state: "deleted")
    smoke.d6()
    assert "after the reshare" in smoke.d6_link


def test_d8_checks_b_channel_and_the_offboarded_notice(monkeypatch):
    smoke = _smoke(monkeypatch)
    smoke.b_subject, smoke.d2_task, smoke.d5_channel, smoke.sb2 = B, "t-1", "c-b", "sb2"
    monkeypatch.setattr(smoke, "state", lambda: {"actor_rows": 0, "b_channel_id": "c-b"})

    class _SA:
        def request(self, *a, **k):
            return _Resp(200, {})

    smoke.sa = _SA()
    smoke.d1 = _ScriptD1([("FROM tasks", [{"n": 1}])])
    mail = [_note(ds.DELEGATE_OFFBOARDED_SUBJECT, B, B)]
    monkeypatch.setattr(ds, "sent_mail_since", lambda sched, p, epoch: mail if sched == "sb2" else [])
    smoke.d8()
    mail.clear()
    smoke.a_offboarded = False
    with pytest.raises(AssertionError, match=ds.DELEGATE_OFFBOARDED_SUBJECT):
        smoke.d8()
    mail.append(_note(ds.DELEGATE_OFFBOARDED_SUBJECT, B, B))
    monkeypatch.setattr(smoke, "state", lambda: {"actor_rows": 0, "b_channel_id": "c-other"})
    with pytest.raises(AssertionError, match="channel"):
        smoke.d8()


def test_preflight_names_every_step_that_reads_mail_or_changes_the_acl():
    mail = next(n for n in ds.setting_needs("google") if n.name == "GOOGLE_GMAIL_READ_SCOPE_ENABLED")
    for step in ("D1", "P37", "D7", "D8"):
        assert step in mail.steps
    acl = next(n for n in ds.setting_needs("google") if n.name == "GOOGLE_ACL_SCOPE_ENABLED")
    assert "CH.REL" in acl.steps
    probes = _FakeProbes("google", mail={"A": lib.MailScopeError("no"), "B": lib.MailScopeError("no")})
    lines = ds.preflight("google", _full_environ(), isatty=True, probes=probes)
    a_line = next(x for x in lines if x.startswith("A's mailbox"))
    b_line = next(x for x in lines if x.startswith("B's mailbox"))
    assert "D1" in a_line and "P37" in a_line and "D8" in b_line


def test_old_channel_live_names_a_refused_stop(monkeypatch):
    # Graph may refuse A's DELETE of a subscription on a calendar A can no
    # longer see: the harness can't tell whether the worker stopped it.
    smoke = _ms_smoke(monkeypatch)
    smoke.sa = object()
    monkeypatch.setattr(ds, "GraphCalendarClient", lambda *a, **k: _StopCal())

    def refused(cal, ch):
        req = httpx.Request("DELETE", "https://graph/subscriptions/x")
        raise httpx.HTTPStatusError("403", request=req, response=httpx.Response(403, request=req))

    monkeypatch.setattr(ds, "stop_graph_subscription", refused)
    with pytest.raises(AssertionError, match="can't tell"):
        smoke._old_channel_live("sub-1", "")


def test_p37_mail_accepts_the_private_event_as_the_trigger(monkeypatch):
    # The private event and the conflict land in one sync: the replan's
    # trigger may be either. Visible, the private title may be the subject;
    # hidden, a private trigger reads "Busy", and a subject naming it leaks.
    smoke = _smoke(monkeypatch)
    smoke.sleep = lambda s: None
    smoke.conflict_titles["ev"] = "[dlg-smoke] p37 conflict x"
    via_private = ds.replan_subject_for(smoke.private_title, "p1aaaaaaa")
    msgs = [{"id": "v", "from": A, "to": [B], "subject": via_private, "text": smoke.private_title}]
    monkeypatch.setattr(ds, "sent_mail_since", lambda *a: msgs)
    assert smoke._p37_mail(NOW, "ev", "p1aaaaaaa", True) == "v"
    msgs[:] = [{"id": "h", "from": A, "to": [B], "subject": ds.replan_subject_for("Busy", "p1aaaaaaa"),
                "text": "Busy"}]
    assert smoke._p37_mail(NOW, "ev", "p1aaaaaaa", False) == "h"
    msgs[:] = [{"id": "x", "from": A, "to": [B], "subject": via_private, "text": "Busy"}]
    with pytest.raises(AssertionError):
        smoke._p37_mail(NOW, "ev", "p1aaaaaaa", False)


def test_remint_hint_is_the_live_command_on_a_deployed_target():
    msg = ds.remint_hint("B", "B's shell tokens were revoked by the P1 offboard", "microsoft", DEV_URL, {})
    assert msg == ("B's shell tokens were revoked by the P1 offboard: re-mint B "
                   f'(eval "$(bin/mu-smoke-login.py B --provider microsoft --url {DEV_URL})").')


def test_rotation_warnings_are_skipped_under_the_local_target():
    class _C:
        refresh_token = "new"
    env = {"A_REFRESH": "old", "SMOKE_TARGET": "local"}
    assert ds.rotation_warnings({"A": _C()}, env, "google", "http://127.0.0.1:21200") == []


def test_remint_hint_is_skipped_under_the_local_target():
    # A pasted live re-mint against a local worker would be a browser sign-in
    # (refused since 2026-11-18); each local run mints its own cast anyway,
    # as identity-smoke's remint_reminder says.
    assert ds.remint_hint("A", "A was offboarded at D8 (its row reactivated)", "google",
                          "http://127.0.0.1:21200", {"SMOKE_TARGET": "local"}) is None


@pytest.mark.parametrize("url", ["http://127.0.0.1:21200", "http://127.1:21200", "http://localhost:21200"])
def test_no_live_re_mint_hint_for_a_loopback_url_even_without_smoke_target(url):
    """As _smoke_lib.remint_argv: a loopback URL is the local stack whatever
    the shell says, and a pasted live re-mint there is refused."""
    class _C:
        refresh_token = "new"
    assert ds.remint_hint("A", "A was offboarded at D8", "google", url, {}) is None
    assert ds.rotation_warnings({"A": _C()}, {"A_REFRESH": "old"}, "google", url) == []


def test_accept_via_link_posts_to_the_links_own_origin_port_included(monkeypatch):
    """The confirm POST goes back to the origin the link names, port and all:
    the local worker's link is http://127.0.0.1:<port>/... (a live link has
    no port, which hid the dropped one)."""
    smoke = _smoke(monkeypatch)
    smoke.b_subject = B
    posts = []

    class _Http:
        def get(self, url):
            return httpx.Response(200, text=f"This plan is for the calendar of <strong>{B}</strong>",
                                  request=httpx.Request("GET", url))

        def post(self, url, data=None, headers=None):
            posts.append((url, data))
            return httpx.Response(200, request=httpx.Request("POST", url))

    smoke.http = _Http()
    smoke.accept_via_link(f"{_LOCAL}/v1/plans/h1/accept?t=tok")
    smoke.accept_via_link(f"{DEV_URL}/v1/plans/h2/accept?t=tok2")
    assert posts == [(f"{_LOCAL}/v1/plans/h1/accept", {"t": "tok"}),
                     (f"{DEV_URL}/v1/plans/h2/accept", {"t": "tok2"})]


# --- What a green run destroys (bin/local-smoke.py's cleanup diff, card N1) ---

ls = _load("local_smoke_for_delegation_test", "local-smoke.py")


def _green_run_findings(cast: dict, provider: str) -> list[str]:
    """What a green delegation run leaves behind on the local stack (both
    providers, live local runs): D8 offboards A (its row reactivated, so on
    Microsoft its done colour is back to the default), P1 offboards and
    purges B before D1 re-bootstraps it, and every A and B bearer is dead."""
    a, b = cast["a"], cast["b"]
    out = [f"d1:calendar_sync:removed:{a}/primary", f"d1:identity_tokens:removed:{a}",
           f"d1:oauth_tokens:removed:{a}/smoke-cli-delegation/access",
           f"d1:oauth_tokens:removed:{a}/smoke-cli-delegation/refresh",
           f"d1:oauth_tokens:removed:{a}/smoke-cli/access", f"d1:oauth_tokens:removed:{a}/smoke-cli/refresh",
           f"d1:users:changed:{b}",
           f"bearer:whoami:removed:{a}/A_BEARER", f"bearer:whoami:removed:{a}/SCHEDULER_BEARER",
           f"bearer:whoami:removed:{b}/B_BEARER"]
    if provider == "microsoft":
        out += [f"d1:users:changed:{a}", f"bearer:whoami:removed:{a}/MS_A_DLG_BEARER"]
    else:
        out.append(f"bearer:whoami:removed:{a}/A_DLG_BEARER")
    return out


@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_delegation_declares_exactly_what_a_green_run_destroys(provider):
    cast = ls.Cast.load()
    patterns = ls.harness_destroys(BIN / "delegation-smoke.py", provider, ["--provider", provider])
    findings = [ls.Finding(k) for k in _green_run_findings(cast.of(provider), provider)]
    leaks, expected = ls.split_expected(findings, patterns, cast, provider)
    assert leaks == [] and len(expected) == len(findings)
    # Exact: no glob, so a stray of A's or B's (or C's) is never excused.
    assert not any(set("*?[]") & set(p) for p in patterns), patterns
    c = cast.of(provider)
    for stray in (f"d1:users:removed:{c['b']}", f"d1:tasks:removed:{c['a']}", f"bearer:whoami:removed:{c['c']}/C_BEARER",
                  f"d1:oauth_tokens:removed:{c['b']}/smoke-cli/refresh", f"d1:delegations:added:{c['a']}/{c['b']}"):
        assert ls.split_expected([ls.Finding(stray)], patterns, cast, provider)[0], stray

@pytest.mark.parametrize("provider", ["google", "microsoft"])
def test_delegation_every_declared_destroy_is_used_on_its_provider(provider):
    """Scoped per run: a pattern only the other provider produces (A's done
    colour, the other provider's A_DLG bearer) is not excused here."""
    cast = ls.Cast.load()
    patterns = ls.harness_destroys(BIN / "delegation-smoke.py", provider, ["--provider", provider])
    keys = [ls.Finding(k) for k in _green_run_findings(cast.of(provider), provider)]
    assert [p for p in patterns if not ls.split_expected(keys, (p,), cast, provider)[1]] == []


def test_delegation_users_changed_of_a_is_microsoft_only():
    google = ls.harness_destroys(BIN / "delegation-smoke.py", "google", ["--provider", "google"])
    microsoft = ls.harness_destroys(BIN / "delegation-smoke.py", "microsoft", ["--provider", "microsoft"])
    assert "d1:users:changed:{A}" not in google and "d1:users:changed:{A}" in microsoft


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
