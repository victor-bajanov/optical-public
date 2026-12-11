#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""bin/local-scenarios/many-accounts.py, its `crowd` fixture and seed step
(card LS1, plan internal design notes "Local-only
scenarios"): the registry entry (local only), the startup refusals, the crowd
roster and the fake seed built from it, and the pure pieces the steps assert
with (the isolation pairs, the find's attendee kinds, the poll's booked
attendees, the booking race's verdict).

Run: uv run bin/test_many_accounts.py -q
"""
from __future__ import annotations

import importlib.util
import json
import sys
import time
import urllib.parse
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent
REPO = BIN.parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


crowd_lib = _load("_local_crowd", BIN / "_local_crowd.py")
seed = _load("local_crowd_seed", BIN / "local-crowd-seed.py")
ma = _load("many_accounts", BIN / "local-scenarios" / "many-accounts.py")
reg = sys.modules.get("_smoke_registry") or _load("_smoke_registry", BIN / "_smoke_registry.py")
ls = _load("local_smoke", BIN / "local-smoke.py")

CAST = json.loads((REPO / "worker" / "local" / "cast.json").read_text())
LOCAL = {"SMOKE_TARGET": "local", "SCHEDULER_URL": "http://127.0.0.1:22000",
         "SMOKE_LOCAL_UPSTREAM": "http://127.0.0.1:22001"}
PROVIDERS = ("google", "microsoft")


# --- registry and suites ---------------------------------------------------------


def test_registered_for_the_local_target_only():
    h = reg.HARNESSES["many-accounts"]
    assert h.script == "bin/local-scenarios/many-accounts.py"
    assert {m.name: m.provider for m in h.modes} == {"google": "google", "microsoft": "microsoft"}
    for m in h.modes:
        assert m.targets == (reg.LOCAL_TARGET,), m
    assert h.parser == "colon" and h.exit_convention == "pass01"
    assert set(h.known_labels) == set(ma.LABELS)


def test_the_smoke_runner_starts_it_from_the_crowd_fixture():
    """The smoke runner's local invocation names `crowd` (Harness.local_fixture):
    without it local-smoke starts the run from `empty`, which has no crowd."""
    h = reg.HARNESSES["many-accounts"]
    assert h.local_fixture == "crowd"
    for mode in ("google", "microsoft"):
        argv = reg.local_argv(h, mode, ["--provider", mode], {})
        assert argv[argv.index("--fixture") + 1] == "crowd"
        assert argv[-1] == f"many-accounts.py --provider {mode}"


def test_the_live_runner_refuses_it_on_every_live_target():
    h = reg.HARNESSES["many-accounts"]
    for target in (t for t in reg.TARGETS if t != reg.LOCAL_TARGET):
        with pytest.raises(reg.Blocked, match="does not support target"):
            reg.compose_env(h, "google", target, {}, {}, None)


def test_the_full_tier_runs_it_from_the_crowd_fixture_on_both_providers():
    suites = ls.load_suites()
    group = suites["groups"]["many-accounts"]
    assert "pending" not in group
    specs = [ls.RunSpec.from_entry(e) for e in group["runs"]]
    assert [(s.name, s.args, s.fixture) for s in specs] == [
        ("many-accounts.py", ("--provider", "{provider}"), "crowd")]
    assert specs[0].providers == ()
    full, _ = ls.suite_specs("full")
    assert any(s.name == "many-accounts.py" and s.fixture == "crowd" for s in full)
    core, _ = ls.suite_specs("core")
    assert not any(s.name == "many-accounts.py" for s in core)


# --- the crowd fixture -----------------------------------------------------------


def test_crowd_is_a_valid_n1_fixture_whose_seed_step_is_a_bin_script():
    fx = ls.load_fixture("crowd")
    assert fx.description and fx.provider == "any" and fx.mint == "build" and fx.profile is None
    assert [(s.run, s.args) for s in fx.seed] == [("local-crowd-seed.py", ("--provider", "{provider}"))]
    # snapshot.mjs keys and runs a seed script from bin/ itself.
    assert (BIN / "local-crowd-seed.py").is_file()
    for p in ls.PROVIDERS:   # the public tree has no Microsoft env block
        assert ls.resolve_fixture("crowd", p).name == "crowd"
        assert ls.run_env_block("default", fx, p) == ls.ENV_BLOCKS[p]


def test_the_default_cast_is_untouched_by_the_crowd():
    """The crowd extends the cast for this fixture only: no crowd address is
    in worker/local/cast.json (which every other harness's fake is seeded from)."""
    cast_text = (REPO / "worker" / "local" / "cast.json").read_text()
    for p in PROVIDERS:
        for a in crowd_lib.load_crowd(p).everyone:
            assert a not in cast_text


@pytest.mark.parametrize("provider", PROVIDERS)
def test_the_roster_has_the_roles_the_steps_need(provider):
    c = crowd_lib.load_crowd(provider)
    everyone = c.everyone
    assert len(everyone) == len(set(everyone)) == 19
    assert all(a.endswith("@example.test") for a in everyone)
    cast = CAST[provider]
    assert not set(everyone) & {cast["a"], cast["b"], cast["c"], *cast["invitees"]}
    assert len(c.signed_in) == 7 and len(c.calendar_only_accounts) == 12
    assert set(c.signed_in) | set(c.calendar_only_accounts) == set(everyone)
    assert c.delegate in c.signed_in and set(c.delegates) <= set(c.signed_in)
    assert len(c.principals) == 5 and len(c.delegates) == 3
    assert c.shared_principal not in c.signed_in and not set(c.principals) & set(c.signed_in)
    assert len(c.calendar_only) == 5 and c.guest not in c.signed_in


def test_a_roster_naming_an_address_twice_or_off_the_cast_domain_is_refused(tmp_path):
    good = (BIN / "fixtures" / "local" / "crowd.toml").read_text()
    dup = tmp_path / "dup.toml"
    dup.write_text(good.replace('members = ["cg-m1@example.test"]', 'members = ["cg-f1@example.test"]'))
    with pytest.raises(ValueError, match="twice"):
        crowd_lib.load_crowd("google", dup)
    off = tmp_path / "off.toml"
    off.write_text(good.replace("cg-m1@example.test", "someone@gmail.com"))
    with pytest.raises(ValueError, match="example.test"):
        crowd_lib.load_crowd("google", off)
    with pytest.raises(ValueError, match="crowd"):
        crowd_lib.load_crowd("yahoo")


# --- the fake seed -----------------------------------------------------------------


def test_the_google_seed_adds_every_crowd_account_and_its_sharing():
    c = crowd_lib.load_crowd("google")
    body = crowd_lib.fake_seed_body(c, "google", CAST)
    assert sorted(a["email"] for a in body["googleOAuth"]["accounts"]) == sorted(c.everyone)
    acl = body["googleSharing"]["acl"]
    writers = {(r["calendar"], r["scope"]["value"]) for r in acl if r["role"] == "writer"}
    assert writers == ({(p, c.delegate) for p in c.principals}
                       | {(c.shared_principal, d) for d in c.delegates})
    for r in acl:
        if r["role"] == "writer":
            assert r["scope"]["type"] == "user"
    # Free/busy readable across the crowd and the cast's B and C (Workspace's
    # domain default, which the fake leaves to a seeded rule) and never more.
    fb = {r["calendar"] for r in acl if r["role"] == "freeBusyReader"}
    assert fb == set(c.everyone) | {CAST["google"]["b"], CAST["google"]["c"]}
    assert all(r["scope"] == {"type": "domain", "value": "example.test"} for r in acl if r["role"] == "freeBusyReader")
    listed = {(e["account"], e["calendar"]) for e in body["googleSharing"]["calendarList"]}
    assert listed == {(d, owner) for owner, d in writers} and set(body) == {"googleOAuth", "googleSharing"}


def test_the_microsoft_seed_puts_the_crowd_in_the_casts_tenant_with_write_access():
    c = crowd_lib.load_crowd("microsoft")
    body = crowd_lib.fake_seed_body(c, "microsoft", CAST)
    tenant = CAST["microsoft"]["tenant"]["id"]
    assert sorted(a["address"] for a in body["accounts"]) == sorted(c.everyone)
    assert all(a["provider"] == "microsoft" and a["tenant"] == tenant for a in body["accounts"])
    perms = {(p["mailbox"], p["address"], p["role"]) for p in body["graphDirectory"]["permissions"]}
    assert perms == ({(p, c.delegate, "write") for p in c.principals}
                     | {(c.shared_principal, d, "write") for d in c.delegates})
    shared = {(s["mailbox"], s["owner"]) for s in body["graphDirectory"]["sharedCalendars"]}
    assert shared == {(d, o) for o, d, _ in perms}
    assert set(body) == {"accounts", "graphDirectory"}


def test_a_withdrawn_share_is_re_seeded_in_the_rosters_order():
    """Cleanup puts a share the run withdrew back exactly: Graph lists a
    calendar's permissions in insertion order, so on Microsoft every one of
    the owner's delegates is re-seeded in the roster's order (the cleanup
    removes the rest first); Google's ACL is keyed by rule, so the one."""
    c = crowd_lib.load_crowd("microsoft")
    e1, e2, e3 = c.delegates
    body = crowd_lib.share_seed_body(c, "microsoft", c.shared_principal, [e3, e2, e1])
    assert [(p["mailbox"], p["address"]) for p in body["graphDirectory"]["permissions"]] == [
        (c.shared_principal, e1), (c.shared_principal, e2), (c.shared_principal, e3)]
    assert set(body) == {"graphDirectory"} and set(body["graphDirectory"]) == {"permissions"}
    g = crowd_lib.load_crowd("google")
    body = crowd_lib.share_seed_body(g, "google", g.shared_principal, [g.delegates[1]])
    assert body == {"googleSharing": {
        "acl": [{"calendar": g.shared_principal, "scope": {"type": "user", "value": g.delegates[1]}, "role": "writer"}],
        "calendarList": [{"account": g.delegates[1], "calendar": g.shared_principal}]}}
    with pytest.raises(ValueError, match="share"):
        crowd_lib.share_seed_body(g, "google", g.shared_principal, [g.delegate])


def test_the_seed_refuses_an_unknown_provider():
    with pytest.raises(ValueError):
        crowd_lib.fake_seed_body(crowd_lib.load_crowd("google"), "yahoo", CAST)


# --- headless sign-in (never a browser) -----------------------------------------------


def test_the_crowd_sign_in_is_headless_and_names_the_account():
    url = crowd_lib.authorize_url("http://127.0.0.1:22000", "microsoft", challenge="c" * 43, state="s")
    p = urllib.parse.urlsplit(url)
    q = dict(urllib.parse.parse_qsl(p.query))
    assert (p.scheme, p.netloc, p.path) == ("http", "127.0.0.1:22000", "/oauth/authorize")
    assert q["provider"] == "microsoft" and q["client_id"] == "smoke-cli"
    assert q["redirect_uri"] == ls.CLI_REDIRECT_URI and q["code_challenge_method"] == "S256"


def test_the_crowd_sign_in_refuses_a_live_target(monkeypatch):
    def no_browser(*_a, **_k):
        raise AssertionError("a crowd sign-in opened a browser")
    import webbrowser
    monkeypatch.setattr(webbrowser, "open", no_browser)
    with pytest.raises(SystemExit, match="local"):
        crowd_lib.headless_mint("https://scheduler-dev.example.com", "google", "cg-d@example.test", environ={})
    with pytest.raises(SystemExit, match="local"):
        crowd_lib.headless_mint("http://127.0.0.1:22000", "google", "cg-d@example.test",
                                environ={"SMOKE_TARGET": "dev"})


# --- startup refusals --------------------------------------------------------------------


@pytest.mark.parametrize("env", [{}, {"SMOKE_TARGET": "dev"}, {"SMOKE_TARGET": "live"}])
def test_the_scenario_and_its_seed_refuse_every_target_but_local(env):
    with pytest.raises(SystemExit, match="local"):
        ma.require_local_target(env)
    with pytest.raises(SystemExit, match="local"):
        seed.require_local_target(env)


def test_local_passes():
    ma.require_local_target(LOCAL)
    seed.require_local_target(LOCAL)


# --- pure pieces of the steps ------------------------------------------------------------


def test_isolation_pairs_every_ordered_pair_once():
    users = [f"u{i}" for i in range(10)]
    pairs = ma.ordered_pairs(users)
    assert len(pairs) == 90 == len(set(pairs))
    assert all(a != b for a, b in pairs)


def test_find_kinds_name_the_optical_and_calendar_only_attendees():
    option = {"attendees": [
        {"email": "a@example.test", "kind": "optical", "role": "requester"},
        {"email": "b@example.test", "kind": "optical", "role": "attendee"},
        {"email": "k@example.test", "kind": "calendar_only", "reason": "not_member"}]}
    assert ma.find_kind_errors(option, requester="a@example.test", optical={"b@example.test"},
                               calendar_only={"k@example.test"}) == []
    errs = ma.find_kind_errors(option, requester="a@example.test", optical={"b@example.test", "k@example.test"},
                               calendar_only=set())
    assert errs and "k@example.test" in errs[0]
    missing = ma.find_kind_errors(option, requester="a@example.test", optical={"b@example.test"},
                                  calendar_only={"k@example.test", "z@example.test"})
    assert any("z@example.test" in e for e in missing)


def test_the_booked_poll_invites_the_visible_invitees_and_the_guest_never_the_hidden():
    invitees = ["b@x.test", "h@x.test", "k@x.test"]
    want = ma.expected_poll_attendees(invitees, hidden={"h@x.test"}, guests={"g@x.test"}, organiser="a@x.test")
    assert want == {"b@x.test", "k@x.test", "g@x.test"}


def test_the_grid_check_finds_a_leaked_hidden_name_and_a_missing_visible_one():
    """POLL-12's hidden-name check with its positive control: a hidden
    invitee's name (or address) anywhere in the grid is a leak, and every
    visible invitee's name must be among the respondents, so a grid that
    shows no names at all (or the wrong page) cannot pass the leak check."""
    grid = {"respondents": [{"label": "b", "responded": True}, {"label": "k2", "responded": True},
                            {"label": "Quiet Otter", "responded": True}],
            "you": {"name": "b", "hideName": False}}
    assert ma.grid_name_errors(grid, hidden=["h@x.test"], visible=["b@x.test", "k2@x.test"]) == []
    leaked = ma.grid_name_errors({**grid, "respondents": [*grid["respondents"], {"label": "h"}]},
                                 hidden=["h@x.test"], visible=["b@x.test"])
    assert leaked and "h@x.test" in leaked[0]
    by_address = ma.grid_name_errors({**grid, "note": "h@x.test"}, hidden=["h@x.test"], visible=["b@x.test"])
    assert by_address and "h@x.test" in by_address[0]
    missing = ma.grid_name_errors({"respondents": []}, hidden=["h@x.test"], visible=["b@x.test", "k2@x.test"])
    assert any("b@x.test" in e for e in missing) and any("k2@x.test" in e for e in missing)
    # A label is matched whole: "k2" in "k21" is not k2's name.
    near = ma.grid_name_errors({"respondents": [{"label": "k21"}]}, hidden=[], visible=["k2@x.test"])
    assert near and "k2@x.test" in near[0]


def test_the_race_has_exactly_one_winner_and_every_loser_says_why():
    ok = [(201, {"booking_id": "b1"})] + [(409, {"error": "slot_unavailable"})] * 7
    assert ma.race_verdict(ok) == ("b1", [])
    _, errs = ma.race_verdict([(201, {"booking_id": "b1"}), (201, {"booking_id": "b2"})] + ok[1:])
    assert errs and "2" in errs[0]
    _, errs = ma.race_verdict([(409, {"error": "slot_unavailable"})] * 8)
    assert errs
    _, errs = ma.race_verdict([(201, {"booking_id": "b1"}), (500, {"error": "boom"})])
    assert any("500" in e for e in errs)


def test_the_race_holds_every_claim_at_its_last_byte_and_each_names_its_own_address():
    """BOOK-RACE's sender (last-byte sync): every claim's headers and all but
    its body's last byte are on the wire before any claim completes, so the
    server sees them all start together; each carries its own
    CF-Connecting-IP, so the per-IP claim cap is not what limits the
    winners. Answers come back in claim order, parsed."""
    import http.server
    import threading as th

    seen: list = []
    arrived = th.Event()
    lock = th.Lock()

    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802
            with lock:
                seen.append(("start", self.headers["CF-Connecting-IP"]))
                if sum(1 for s in seen if s[0] == "start") == 3:
                    arrived.set()
            # No claim completes until all three have started.
            assert arrived.wait(5)
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with lock:
                seen.append(("body", body["name"]))
            out = json.dumps({"you": body["name"]}).encode()
            self.send_response(201 if body["name"] == "n0" else 409)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    t = th.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        origin = f"http://127.0.0.1:{srv.server_address[1]}"
        got = ma.race_posts(origin, "/book/x", [{"name": f"n{i}"} for i in range(3)],
                            ips=["192.0.2.10", "192.0.2.11", "192.0.2.12"])
    finally:
        srv.shutdown()
    assert [(s, b) for s, b, _ in got] == [(201, {"you": "n0"}), (409, {"you": "n1"}), (409, {"you": "n2"})]
    assert sorted(ip for k, ip in seen if k == "start") == ["192.0.2.10", "192.0.2.11", "192.0.2.12"]
    assert [k for k, _ in seen][:3] == ["start"] * 3
    assert all(isinstance(span, tuple) and span[0] <= span[1] for *_, span in got)
    with pytest.raises(ValueError):
        ma.race_posts("http://127.0.0.1:1", "/x", [{}], ips=[])


def test_the_race_holds_the_owners_availability_reads_until_every_claim_is_reading():
    """BOOK-RACE's overlap is certain, not timed: the fake holds the owner's
    calendar reads (the claim's availability check, computeAvailability's
    fetchEventsInWindow: Google events.list, Graph calendarView) until the
    whole group is waiting. Writes and other routes are out of scope (they
    would count against the group)."""
    q = ma.race_hold_quirk(9, "gb@example.test")
    assert q == {
        "name": "hold_until_n",
        "params": {"n": 9, "maxHoldMs": 5000},
        # Only the group's own reads are held: a loser's courtesy slot
        # recompute (a second read) and anything after pass straight through.
        "times": 9,
        "scope": {"modules": ["google.calendar", "graph-calendar"],
                  "routes": ["google.calendar/events.list", "graph-calendar/*.calendarView"],
                  "accounts": ["gb@example.test"]},
    }


def test_the_race_hold_keeps_the_campaigns_quirks_and_restores_them():
    """A quirk-profile campaign's quirks stay on through BOOK-RACE, and
    cleanup puts back exactly what the run found."""
    state = {"profile": "realistic", "active": [
        {"id": 1, "name": "throttle", "params": {"n": 1}, "modules": ["google.calendar"], "scope": {},
         "times": None, "remaining": None, "fired": 0, "source": "profile:realistic"},
        {"id": 2, "name": "webhook_delay", "params": {"ms": 5}, "modules": ["webhooks"],
         "scope": {"accounts": ["a@example.test"]}, "times": 3, "remaining": 1, "fired": 2, "source": "explicit"},
    ]}
    hold = ma.race_hold_quirk(8, "gb@example.test")
    kept = {"name": "webhook_delay", "params": {"ms": 5}, "scope": {"accounts": ["a@example.test"]}, "times": 3}
    assert ma.quirks_with(state, hold) == {"profile": "realistic", "quirks": [kept, hold]}
    assert ma.quirks_with(state, None) == {"profile": "realistic", "quirks": [kept]}
    assert ma.quirks_with({"profile": "default", "active": []}, None) == {"profile": "default", "quirks": []}


def _hold_state(fired, remaining=0):
    return {"profile": "default", "active": [
        {"id": 1, "name": "hold_until_n", "params": {"n": 9}, "scope": {}, "times": 9, "remaining": remaining,
         "fired": fired, "source": "explicit"}]}


def test_the_hold_must_release_by_filling_not_by_its_timeout():
    """The race proves the overlap only when the group filled: every one of
    its reads held (fired == n) and the claims answered well inside
    maxHoldMs (a timeout release answers at ~5 s)."""
    assert ma.hold_problem(_hold_state(9), 9, 0.09) is None
    assert "fired 8" in ma.hold_problem(_hold_state(8, 1), 9, 0.09)
    assert "timeout" in ma.hold_problem(_hold_state(9), 9, 5.1)
    assert ma.hold_problem({"profile": "default", "active": []}, 9, 0.1)


def test_the_held_group_is_the_decoy_and_every_booker():
    """The fake answers the first read it held a step ahead of the rest, so
    the decoy (released first) must be in the held group and lead it: the
    group is the decoy plus the eight, and the decoy leaves first."""
    assert ma.RACE_GROUP == ma.BOOKERS + 1
    assert ma.DECOY_LEAD_S > 0


def test_a_lead_claim_is_released_first_and_the_rest_together_after_it():
    """The decoy (lead=(1, s)): its last byte goes out `s` before the
    others', which still leave together."""
    import http.server
    import threading as th

    done: dict = {}

    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            done[body["name"]] = time.monotonic()
            self.send_response(201)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    th.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        got = ma.race_posts(f"http://127.0.0.1:{srv.server_address[1]}", "/x",
                            [{"name": n} for n in ("decoy", "a", "b", "c")],
                            ips=ma.booker_ips(4), lead=(1, 0.2))
    finally:
        srv.shutdown()
    assert [s for s, *_ in got] == [201] * 4
    rest = [done[n] for n in ("a", "b", "c")]
    assert min(rest) - done["decoy"] >= 0.15
    assert max(rest) - min(rest) < 0.1
    with pytest.raises(ValueError):
        ma.race_posts("http://127.0.0.1:1", "/x", [{}], ips=["192.0.2.1"], lead=(2, 0.001))


def test_the_decoy_takes_the_last_slot_well_clear_of_the_raced_one():
    slots = ["2026-11-10T23:00:00.000Z", "2026-11-10T23:30:00.000Z", "2026-11-11T00:00:00.000Z",
             "2026-11-12T03:00:00.000Z"]
    assert ma.decoy_slot(slots, slots[0]) == slots[-1]
    # Nothing a day clear of the raced slot: no decoy (the step fails loudly).
    with pytest.raises(AssertionError, match="decoy"):
        ma.decoy_slot(slots[:3], slots[0])


def test_each_booker_claims_from_its_own_documentation_address():
    ips = ma.booker_ips(8)
    assert len(set(ips)) == 8
    assert all(ip.startswith("192.0.2.") for ip in ips)   # TEST-NET-1 (RFC 5737)


def test_the_scenario_declares_no_destruction():
    """Everything it changes is put back: the cleanup diff must be empty."""
    for p in PROVIDERS:
        assert ls.harness_destroys(BIN / "local-scenarios" / "many-accounts.py", p,
                                   ["--provider", p]) == ()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))
