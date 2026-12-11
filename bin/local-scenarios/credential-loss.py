#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Local-only scenario LS3: credential loss (plan
internal design notes, "Local-only scenarios"; CLAUDE.md
"Delegated access" (Lifecycle: RefreshGrantRejectedError) and "Microsoft 365
(Outlook) provider" (the kill switch); runbook §O and §T).

No live twin: it needs the identity provider to refuse a stored grant on cue,
which only the fake does (calendar-mocks' refresh_invalid_grant and
refresh_interaction_required quirks, and its grant revoke). It refuses every
target but SMOKE_TARGET=local and runs under bin/local-smoke.py, which starts
the stack from the `empty` fixture (its default; `baseline` works too) and
mints A, B and C:

  uv run bin/local-smoke.py --provider both "credential-loss.py --provider {provider}"

It drives the fake through its control plane itself (PUT /__fake/quirks,
scoped to one account and the provider's token route; the grant revoke
routes), never through local-smoke's own quirk support. A refresh is forced
by a virtual-clock jump past the fake's access-token lifetime (the jump also
purges the worker's cached token). The harness's own provider calls take a
token from the fake's control plane (_smoke_lib.local_fake_provider_token),
never through the worker's grant, which the steps break.

  CL1  preflight: A, B and C whoami; B's and C's credentials stored; the fake
       defines both refresh quirks and none is active.
  CL2  a refresh rejected between resolve and commit: B resolves a week with
       a task in it, then the IdP starts refusing B's refresh
       (refresh_invalid_grant) and the token cache lapses. B's commit is
       refused and writes nothing: no calendar write, the plan uncommitted
       with its claim released, the task still pending; the token endpoint
       answered 400; the worker wiped B's stored grant (provider_subject
       kept) and logged identity_grant_rejected {invalid_grant, wiped}.
  CL3  the wipe and 409 identity_credential_missing: B's resolve, replanNow
       and raw-token read each answer 409 identity_credential_missing; B's
       Optical session still answers whoami; no call refreshes the dead
       grant (no refused refresh at the fake). B signs in again (headless):
       the credential is back, the provider_subject the same, and B resolves.
  CL4  interaction_required: the IdP answers C's refresh with Google's
       reauth error (invalid_grant, invalid_rapt) or Entra's
       interaction_required. C's resolve is refused; the worker logs the
       provider's code and wipes the grant; the retry is 409
       identity_credential_missing. C signs in again and resolves.
  CL5  a grant revoked at the IdP while a webhook replan is in flight: an
       event lands on B's calendar, the push reaches the worker (200) and
       B's coordinator arms its replan; B's grant is revoked at the IdP
       before the replan runs. The replan's refresh is refused, the grant
       wiped, no plan made. A second push is answered 200 and skipped
       (credential_missing_skip webhook_replan) with no refresh. B signs in
       again.
  CL6  a delegate's lost credential: B shares its calendar with C, C's first
       call naming B bootstraps the pair (active, verified now), then C's
       grant is revoked at the IdP. The daily pass 47 h after the last
       verification wipes C's grant and keeps the pair (skipped,
       credential_unverifiable); the pass 49 h after it flips the pair to
       access_lost (credential_unverifiable), audited act_as_access_lost,
       with no notice mailed. The pair, the sharing and C's calendar-list
       entry are removed; C signs in again.
  CL7  the Microsoft kill switch thrown mid-run (MS_PROVIDER_ENABLED, through
       the launcher's runtime vars change, which restarts the worker).
       Microsoft: with it off, A's resolve fails closed, the worker reaches
       neither Entra nor Graph, the sign-in chooser drops Microsoft, and A's
       stored grant is untouched; with it back on, A resolves. Google: a
       Microsoft-only switch; thrown on, the chooser offers Microsoft; thrown
       off, it doesn't, and Google's A still refreshes and resolves.

Cleanup always runs: quirks cleared, the kill switch dropped back to the env
block's value, the delegation pair and sharing removed, the run's tasks and
events deleted, and any account whose grant is still wiped signed in again,
so the cleanup diff is empty and nothing is declared destroyed.
Output is the colon grammar (_smoke_lib.format_summary, skip-aware); exit 0
only when every step passed and cleanup did.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import os
import secrets
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Mapping
from zoneinfo import ZoneInfo

import httpx

BIN = Path(__file__).resolve().parent.parent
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
_headless = _load("_headless_signin", BIN / "_headless_signin.py")
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
sql_str = _smoke_lib.sql_str

UTC = timezone.utc
STEPS = ("CL1", "CL2", "CL3", "CL4", "CL5", "CL6", "CL7")
TITLE = "[credloss]"

INVALID_GRANT = "refresh_invalid_grant"
INTERACTION_REQUIRED = "refresh_interaction_required"
REFRESH_QUIRKS = (INVALID_GRANT, INTERACTION_REQUIRED)
# The module that answers each provider's token endpoint in the fake.
TOKEN_MODULES = {"google": "google.oauth", "microsoft": "entra"}
CALENDAR_MODULES = frozenset({"google.calendar", "graph-calendar"})
REVOKE_PATHS = {"google": "/__fake/google/oauth/revoke-grants", "microsoft": "/__fake/entra/revoke"}
# Past the fake's access-token lifetime (3599 s): an issued Entra token stays
# valid until it expires, as on the live service, and a jump purges the
# worker's token cache, so the next call refreshes.
TOKEN_EXPIRY_JUMP = timedelta(minutes=61)
# delegations/verified-recently.ts UNVERIFIED_GRACE_MS, either side of it.
UNVERIFIED_GRACE = timedelta(hours=48)
DAILY_CRON = "0 4 * * *"
CLI_REDIRECT = "http://localhost:8976/callback"
CLI_CLIENT = "smoke-cli"
CHOOSER_MICROSOFT = "Continue with Microsoft 365"
ATTEMPTS = 20
DELAY_S = 0.5


# =============================================================================
# Pure pieces (bin/test_credential_loss.py)
# =============================================================================


def require_local_target(environ: Mapping[str, str] | None = None) -> None:
    """A local-only scenario: SMOKE_TARGET=local, else refuse (decision L16)."""
    env = os.environ if environ is None else environ
    if env.get("SMOKE_TARGET") != _smoke_lib.SMOKE_TARGET_LOCAL or not _smoke_lib.is_local_target(env):
        raise SystemExit(
            "REFUSING TO RUN: credential-loss.py is a local-only scenario (it makes the identity provider "
            "refuse grants and wipes credentials); run it under bin/local-smoke.py, which sets SMOKE_TARGET=local."
        )


def refresh_quirk(quirk: str, provider: str, address: str) -> dict:
    """One activation of a refresh quirk for `address`'s refreshes only."""
    if quirk not in REFRESH_QUIRKS:
        raise ValueError(f"not a refresh quirk: {quirk!r}")
    if provider not in TOKEN_MODULES:
        raise ValueError(f"no token module for provider {provider!r}")
    # Caller "app": the worker's refreshes only, never a harness's own call.
    return {"name": quirk, "scope": {"accounts": [address], "routes": [f"{TOKEN_MODULES[provider]}/token"],
                                     "callers": ["app"]}}


def revoke_call(provider: str, address: str) -> tuple[str, dict]:
    """The fake's control call that revokes `address`'s grants at the IdP."""
    if provider not in REVOKE_PATHS:
        raise ValueError(f"no revoke route for provider {provider!r}")
    return REVOKE_PATHS[provider], {"address": address}


# The worker's answer once a gap below is fixed (the internal backlog).
CREDENTIAL_MISSING = (409, "identity_credential_missing")
GAP_COMMIT_REFUSED = "the commit doesn't map a refused refresh to 409 identity_credential_missing"
GAP_COMMIT_WIPED = "the commit doesn't map a wiped grant to 409 identity_credential_missing"
GAP_RESOLVE_REFUSED = ("resolve doesn't map a refused refresh to 409 identity_credential_missing, and echoes "
                       "the IdP's error body in `detail`")
GAP_KILL_SWITCH = "resolve under the Microsoft kill switch is a bare 500"
# What the fix of a gap here answers (_smoke_lib.gap_check's `fixed`); the
# kill switch's gap names none.
GAP_FIXED = (CREDENTIAL_MISSING,)


def expected_code(rejection: str, provider: str) -> str:
    """The OAuth error the worker logs (identity_grant_rejected.code) for a
    rejection: Google answers a reauthentication policy with invalid_grant
    (error_subtype invalid_rapt); Entra with interaction_required."""
    if rejection == INTERACTION_REQUIRED and provider == "microsoft":
        return "interaction_required"
    return "invalid_grant"


def refreshes(entries: list[dict], provider: str, status: int | None = None) -> list[dict]:
    """Journal entries for a refresh_token grant at the provider's token
    endpoint (optionally answered with one status). A sign-in's code
    exchange (the harness's own Entra token) is not one."""
    module = TOKEN_MODULES[provider]
    return [e for e in entries if e.get("module") == module and e.get("route") == "token"
            and "refresh_token" in urllib.parse.parse_qs(e.get("requestBody") or "").get("grant_type", [])
            and (status is None or e.get("status") == status)]


def calendar_writes(entries: list[dict]) -> list[dict]:
    """Successful non-GET calls on either provider's calendar module."""
    return [e for e in entries if e.get("module") in CALENDAR_MODULES and e.get("method") != "GET"
            and 200 <= int(e.get("status") or 0) < 300]


def provider_calls(entries: list[dict], provider: str) -> list[dict]:
    """Journal entries answered by one provider's modules (Microsoft: Entra
    and every graph-* module; Google: every google.* module)."""
    if provider == "microsoft":
        return [e for e in entries if (e.get("module") or "") == "entra" or (e.get("module") or "").startswith("graph")]
    return [e for e in entries if (e.get("module") or "").startswith("google.")]


def _messages(text: str):
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        for log in rec.get("logs") or []:
            msg = log.get("message") if isinstance(log, dict) else None
            if isinstance(msg, list) and msg:
                yield msg


def _named(text: str, name: str) -> list[dict]:
    return [m[1] for m in _messages(text) if m[0] == name and len(m) > 1 and isinstance(m[1], dict)]


def grant_rejections(text: str) -> list[tuple[str, str, bool]]:
    """(provider, code, wiped) of every identity_grant_rejected line."""
    return [(str(d.get("provider")), str(d.get("code")), d.get("wiped") is True)
            for d in _named(text, "identity_grant_rejected")]


def credential_skips(text: str) -> list[str]:
    """The `path` of every credential_missing_skip line."""
    return [str(d.get("path")) for d in _named(text, "credential_missing_skip")]


def json_lines(text: str, name: str) -> list[dict]:
    """util/json-log.ts lines (one console.log of a JSON object, `msg`
    first) named `name`."""
    out = []
    for m in _messages(text):
        if isinstance(m[0], str) and m[0].startswith("{"):
            try:
                d = json.loads(m[0])
            except ValueError:
                continue
            if isinstance(d, dict) and d.get("msg") == name:
                out.append(d)
    return out


def offers_microsoft(status: int, location: str | None, body: str) -> bool:
    """Whether /oauth/authorize (no ?provider=) lets a person sign in with
    Microsoft: two providers show the chooser page, Microsoft's button on it
    or not; one provider skips the page and 302s straight to its IdP, which
    is Entra's authorize path or not."""
    if status == 200:
        return CHOOSER_MICROSOFT in body
    if status in (302, 303) and location:
        return urllib.parse.urlsplit(location).path.endswith("/oauth2/v2.0/authorize")
    raise AssertionError(f"the sign-in chooser answered {status} (location {location!r}): {body[:200]}")


def grace_instants(verified_at: datetime) -> tuple[datetime, datetime]:
    """An hour either side of the 48 h grace after the pair's last
    verification: the pass before keeps it, the pass after flips it."""
    return verified_at + UNVERIFIED_GRACE - timedelta(hours=1), verified_at + UNVERIFIED_GRACE + timedelta(hours=1)


def summary_lines(results: list[StepResult], labels: list[str]) -> list[str]:
    return _smoke_lib.format_summary(results, labels, skip_aware=True)


def exit_code(results: list[StepResult], labels: list[str], cleanup_errors: list[str]) -> int:
    if cleanup_errors or len(results) != len(labels) or not all(r.passed for r in results):
        return 1
    return 0


def _ts(value) -> datetime:
    if not value:
        raise AssertionError("expected a timestamp, got none")
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(UTC)


def _require(errs: list[str]) -> None:
    if errs:
        raise AssertionError("; ".join(errs))


def _quarter(t: datetime) -> datetime:
    t = t.astimezone(UTC).replace(second=0, microsecond=0)
    return t + timedelta(minutes=(15 - t.minute % 15) % 15)


# =============================================================================
# The scenario
# =============================================================================


@dataclass(frozen=True)
class Cast:
    url: str
    a: Identity
    b: Identity
    c: Identity

    @classmethod
    def from_environ(cls) -> "Cast":
        url = _smoke_lib.req("SCHEDULER_URL").rstrip("/")

        def identity(pfx: str) -> Identity:
            return Identity(scheduler_url=url, bearer=_smoke_lib.req(f"{pfx}_BEARER"),
                            refresh_token=_smoke_lib.req(f"{pfx}_REFRESH"),
                            expected_email=_smoke_lib.req(f"{pfx}_EXPECTED_EMAIL"),
                            client_id=os.environ.get(f"{pfx}_CLIENT_ID", "smoke-cli"))

        a, b, c = identity("A"), identity("B"), identity("C")
        if len({x.expected_email.casefold() for x in (a, b, c)}) != 3:
            raise SystemExit("REFUSING TO RUN: A, B and C must be three different accounts.")
        return cls(url=url, a=a, b=b, c=c)


@dataclass
class State:
    task_ids: list = field(default_factory=list)
    # (owner letter, event id) of the events the harness put on a calendar.
    events: list = field(default_factory=list)
    plan_hash: str = ""
    quirks_set: bool = False
    flags_set: bool = False
    pair: bool = False
    shared: bool = False
    # Accounts whose stored grant the run may have wiped and not yet restored.
    wiped: set = field(default_factory=set)


class CredentialLoss:
    def __init__(self, cast: Cast, *, d1, http: httpx.Client, upstream: str, provider: str,
                 set_flags: Callable[..., dict] = _smoke_lib.set_local_flags,
                 jump: Callable[[datetime], None] | None = None,
                 sleep: Callable[[float], None] = time.sleep):
        self.cast = cast
        self.d1 = d1
        self.http = http
        self.upstream = upstream
        self.provider = provider
        self.set_flags = set_flags
        self.jump = jump or (lambda instant: _local_clock.jump(cast.url, instant=instant))
        self.sleep = sleep
        self.clients = {"A": SchedulerClient(cast.a), "B": SchedulerClient(cast.b), "C": SchedulerClient(cast.c)}
        self.emails = {"A": cast.a.expected_email, "B": cast.b.expected_email, "C": cast.c.expected_email}
        self.s = State()
        self.seq = 0
        self.anchors: dict[str, str] = {}

    # -- plumbing ----------------------------------------------------------------

    def close(self) -> None:
        for s in self.clients.values():
            s.close()

    def now(self) -> datetime:
        return datetime.now(UTC)

    def jump_by(self, delta: timedelta) -> None:
        self.jump(self.now() + delta)

    def fake(self, method: str, path: str, body=None, params=None) -> tuple[int, dict]:
        r = self.http.request(method, f"{self.upstream}{path}", json=body, params=params)
        return r.status_code, _smoke_lib.safe_json_body(r)

    def api(self, who: str, method: str, path: str, **kw) -> tuple[int, dict]:
        r = self.clients[who].request(method, path, **kw)
        return r.status_code, _smoke_lib.safe_json_body(r)

    def eventually(self, check: Callable[[], list[str]], attempts: int = ATTEMPTS) -> list[str]:
        errs: list[str] = []
        for i in range(attempts):
            errs = check()
            if not errs:
                return []
            if i + 1 < attempts:
                self.sleep(DELAY_S)
        return errs

    def tail(self):
        t = _smoke_lib.LocalLogTail(keep=False)
        t.start()
        return t

    # The fake's journal, read incrementally.
    def journal_since(self, seq: int) -> list[dict]:
        status, body = self.fake("GET", "/__fake/journal", params={"direction": "inbound", "since": seq})
        if status != 200 or not isinstance(body.get("entries"), list):
            raise AssertionError(f"the fake's journal: {status} {body}")
        return body["entries"]

    def mark(self) -> int:
        entries = self.journal_since(self.seq)
        if entries:
            self.seq = max(int(e["seq"]) for e in entries)
        return self.seq

    def set_quirks(self, activations: list[dict]) -> None:
        self.s.quirks_set = True
        status, body = self.fake("PUT", "/__fake/quirks", {"quirks": activations})
        if status != 200:
            raise AssertionError(f"PUT /__fake/quirks: {status} {body}")

    def clear_quirks(self) -> None:
        status, body = self.fake("PUT", "/__fake/quirks", {})
        if status != 200:
            raise AssertionError(f"clearing the fake's quirks: {status} {body}")
        self.s.quirks_set = False

    def revoke(self, who: str) -> None:
        path, body = revoke_call(self.provider, self.emails[who])
        self.s.wiped.add(who)
        status, out = self.fake("POST", path, body)
        if status != 200 or not out.get("revoked"):
            raise AssertionError(f"revoking {who}'s grant at the fake: {status} {out}")

    def credential(self, who: str) -> dict:
        rows = self.d1.query("SELECT length(refresh_token_encrypted) AS n, provider_subject FROM identity_tokens "
                             f"WHERE account_email = {sql_str(self.emails[who])}")
        if not rows:
            raise AssertionError(f"{who} has no identity_tokens row")
        return rows[0]

    def wiped(self, who: str) -> list[str]:
        row = self.credential(who)
        errs = [] if row["n"] == 0 else [f"{who}'s stored grant was not wiped"]
        if row["provider_subject"] != self.anchors[who]:
            errs.append(f"{who}'s provider_subject changed to {row['provider_subject']!r}")
        return errs

    def stored(self, who: str) -> list[str]:
        row = self.credential(who)
        errs = [] if row["n"] > 0 else [f"{who}'s stored grant is wiped"]
        if row["provider_subject"] != self.anchors[who]:
            errs.append(f"{who}'s provider_subject is {row['provider_subject']!r}, not {self.anchors[who]!r}")
        return errs

    def sign_in(self, who: str, provider: str | None = None) -> dict:
        """A headless sign-in through the worker's /oauth/authorize, then the
        code exchange (the cast's CLI client). Raises
        _headless.HeadlessSignInError on a refusal."""
        provider = provider or self.provider
        verifier = base64.urlsafe_b64encode(os.urandom(48)).rstrip(b"=").decode()
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        state = secrets.token_urlsafe(12)
        authorize = f"{self.cast.url}/oauth/authorize?" + urllib.parse.urlencode({
            "response_type": "code", "client_id": CLI_CLIENT, "redirect_uri": CLI_REDIRECT,
            "code_challenge": challenge, "code_challenge_method": "S256",
            "scope": "scheduler:read scheduler:write", "state": state, "provider": provider})
        with httpx.Client(timeout=30.0) as client:
            q = _headless.follow_sign_in(client, authorize, stop_at=CLI_REDIRECT, to_local=_smoke_lib.provider_url,
                                         provider=provider, login_hint=self.emails[who])
            if q.get("state") != state or not q.get("code"):
                raise AssertionError(f"{who}'s sign-in returned {q}")
            r = client.post(f"{self.cast.url}/oauth/token", data={
                "grant_type": "authorization_code", "code": q["code"], "client_id": CLI_CLIENT,
                "redirect_uri": CLI_REDIRECT, "code_verifier": verifier})
        if r.status_code != 200:
            raise AssertionError(f"{who}'s token exchange: {r.status_code} {r.text[:200]}")
        return r.json()

    def restore(self, who: str) -> None:
        """Sign `who` in again; their stored grant is back, on the same anchor."""
        self.sign_in(who)
        _require(self.stored(who))
        self.s.wiped.discard(who)

    def microsoft_offered(self) -> bool:
        r = self.http.get(f"{self.cast.url}/oauth/authorize", params={
            "response_type": "code", "client_id": CLI_CLIENT, "redirect_uri": CLI_REDIRECT,
            "code_challenge": "x" * 43, "code_challenge_method": "S256", "scope": "scheduler:read",
            "state": "chooser"}, follow_redirects=False)
        return offers_microsoft(r.status_code, r.headers.get("location"), r.text)

    def harness_calendar(self, who: str):
        """`who`'s calendar client on a token from the fake's control plane,
        never the worker's grant (which the steps break)."""
        sched = self.clients[who]
        cal = _smoke_lib.make_calendar_client(sched, self.provider)

        def token(force_refresh: bool = False) -> str:
            if cal._token is None or force_refresh:
                cal._token = _smoke_lib.local_fake_provider_token(sched)
            return cal._token

        cal._get_token = token
        return cal

    def tz(self, who: str) -> str:
        code, body = self.api(who, "GET", "/v1/timezone")
        if code != 200:
            raise AssertionError(f"{who}'s GET /v1/timezone: {code} {body}")
        return body["tz"]

    def monday(self, who: str) -> date:
        local = self.now().astimezone(ZoneInfo(self.tz(who))).date()
        return local - timedelta(days=local.weekday())

    def add_task(self, who: str, title: str) -> str:
        code, body = self.api(who, "POST", "/v1/tasks", json={
            "title": f"{TITLE} {title}", "context": "admin", "priority": 70, "duration_minutes": 60,
            "earliest_start": _quarter(self.now() + timedelta(hours=1)).isoformat().replace("+00:00", "Z"),
            "deadline": None, "preferred_windows": [], "dependencies": [], "pinned_at": None,
            "source": {"kind": "mcp", "external_id": f"ls3-{title}"}, "status": "pending"})
        if code not in (200, 201):
            raise AssertionError(f"{who}'s POST /v1/tasks: {code} {body}")
        self.s.task_ids.append(body["id"])
        return body["id"]

    def resolve(self, who: str) -> tuple[int, dict]:
        return _smoke_lib.post_resolve(self.clients[who], self.monday(who))

    def resolves(self, who: str) -> dict:
        code, body = self.resolve(who)
        if code != 200 or not body.get("plan_hash"):
            raise AssertionError(f"{who}'s resolve: {code} {body}")
        return body

    def gap(self, what: str, code: int, body: dict, gap: str, fixed=GAP_FIXED) -> list[str]:
        errs, line = _smoke_lib.gap_check(what, code, body, gap=gap, fixed=fixed)
        print(line, file=sys.stderr)
        return errs

    def refused(self, who: str, what: str, code: int, body: dict) -> list[str]:
        if code == 409 and body.get("error") == "identity_credential_missing":
            return []
        return [f"{who}'s {what}: {code} {body}, expected 409 identity_credential_missing"]

    def plans(self, who: str) -> int:
        return self.d1.query(f"SELECT COUNT(*) AS n FROM proposed_plans WHERE subject = {sql_str(self.emails[who])}")[0]["n"]

    def rejected(self, tail, code: str) -> list[str]:
        got = grant_rejections(tail.read())
        if (self.provider, code, True) in got:
            return []
        return [f"no identity_grant_rejected {{provider: {self.provider}, code: {code}, wiped: true}} "
                f"logged (got {got})"]

    # -- CL1 -----------------------------------------------------------------------

    def preflight(self) -> None:
        for who, client in self.clients.items():
            _smoke_lib.preflight_whoami(client, self.emails[who], self.provider, who)
        for who in ("A", "B", "C"):
            row = self.credential(who)
            if not row["n"] or not row["provider_subject"]:
                raise AssertionError(f"{who} holds no stored grant to lose: {row}")
            self.anchors[who] = row["provider_subject"]
        status, body = self.fake("GET", "/__fake/quirks")
        if status != 200:
            raise AssertionError(f"GET /__fake/quirks: {status} {body}")
        names = {q.get("name") for q in body.get("available") or [] if isinstance(q, dict)}
        missing = [q for q in REFRESH_QUIRKS if q not in names]
        if missing:
            raise AssertionError(f"the fake defines no {missing} (calendar-mocks too old?)")
        if body.get("active"):
            raise AssertionError(f"quirks already active before the run: {body.get('active')}")
        self.mark()

    # -- CL2 -----------------------------------------------------------------------

    def commit_rejected(self) -> None:
        task = self.add_task("B", "commit")
        plan = self.resolves("B")
        if not any(e.get("task_id") == task for e in plan.get("schedule") or []):
            raise AssertionError(f"B's plan doesn't place the task, so a commit would write nothing: {plan}")
        self.s.plan_hash = plan["plan_hash"]
        self.set_quirks([refresh_quirk(INVALID_GRANT, self.provider, self.emails["B"])])
        self.s.wiped.add("B")
        self.jump_by(TOKEN_EXPIRY_JUMP)
        seq = self.mark()
        tail = self.tail()
        code, body = _smoke_lib.post_commit(self.clients["B"], self.s.plan_hash)
        errs = self.gap("B's commit with its refresh refused", code, body, GAP_COMMIT_REFUSED)
        entries = self.journal_since(seq)
        writes = calendar_writes(entries)
        if writes:
            errs.append(f"the refused commit wrote the calendar: {[(e['method'], e['path']) for e in writes]}")
        if not refreshes(entries, self.provider, status=400):
            errs.append("the fake refused no refresh: the commit never asked for a token")
        row = self.d1.query("SELECT committed_at, commit_claim FROM proposed_plans "
                            f"WHERE plan_hash = {sql_str(self.s.plan_hash)}")[0]
        if row["committed_at"] or row["commit_claim"]:
            errs.append(f"B's plan after the refused commit: {row} (expected uncommitted, claim released)")
        task_row = self.d1.query(f"SELECT status, scheduled_for FROM tasks WHERE id = {sql_str(task)}")[0]
        if task_row["status"] != "pending" or task_row["scheduled_for"]:
            errs.append(f"B's task after the refused commit: {task_row}")
        _require(errs)
        _require(self.eventually(lambda: self.wiped("B") + self.rejected(tail, "invalid_grant")))
        tail.stop()

    # -- CL3 -----------------------------------------------------------------------

    def wipe_409(self) -> None:
        seq = self.mark()
        tail = self.tail()
        errs: list[str] = []
        errs += self.refused("B", "resolve", *self.resolve("B"))
        errs += self.refused("B", "replanNow", *self.api("B", "POST", "/v1/replan-now", json={}))
        errs += self.refused("B", "calendar-access-token", *self.api("B", "GET", "/v1/calendar-access-token"))
        code, body = _smoke_lib.post_commit(self.clients["B"], self.s.plan_hash)
        errs += self.gap("B's commit after the wipe", code, body, GAP_COMMIT_WIPED)
        code, body = self.api("B", "GET", "/v1/whoami")
        if code != 200:
            errs.append(f"B's Optical session after the wipe: whoami {code} {body}")
        dead = refreshes(self.journal_since(seq), self.provider)
        if dead:
            errs.append(f"{len(dead)} refresh call(s) after the wipe: the dead grant is still being refreshed")
        if "resolve" not in credential_skips(tail.read()):
            errs.append("no credential_missing_skip resolve logged")
        tail.stop()
        _require(errs)
        self.clear_quirks()
        self.restore("B")
        self.resolves("B")

    # -- CL4 -----------------------------------------------------------------------

    def interaction_required(self) -> None:
        self.set_quirks([refresh_quirk(INTERACTION_REQUIRED, self.provider, self.emails["C"])])
        self.s.wiped.add("C")
        self.jump_by(TOKEN_EXPIRY_JUMP)
        seq = self.mark()
        tail = self.tail()
        code, body = self.resolve("C")
        errs = self.gap("C's resolve with interaction required", code, body, GAP_RESOLVE_REFUSED)
        if not refreshes(self.journal_since(seq), self.provider, status=400):
            errs.append("the fake refused no refresh of C's")
        _require(errs)
        want = expected_code(INTERACTION_REQUIRED, self.provider)
        _require(self.eventually(lambda: self.wiped("C") + self.rejected(tail, want)))
        tail.stop()
        _require(self.refused("C", "resolve after the wipe", *self.resolve("C")))
        self.clear_quirks()
        self.restore("C")
        self.resolves("C")

    # -- CL5 -----------------------------------------------------------------------

    def _put_event(self, who: str, title: str) -> str:
        cal = self.harness_calendar(who)
        start = _quarter(self.now() + timedelta(days=1))
        eid = cal.create_event(f"{TITLE} {title}", start.isoformat(), (start + timedelta(minutes=30)).isoformat())
        self.s.events.append((who, eid))
        return eid

    def _scheduled(self, tail, who: str) -> list[str]:
        accounts = [str(d.get("account")) for d in _named(tail.read(), "resolve_coordinator_scheduled")]
        return [] if self.emails[who] in accounts else [
            f"no push armed {who}'s replan (resolve_coordinator_scheduled for {accounts})"]

    def webhook_revoked(self) -> None:
        plans = self.plans("B")
        tail = self.tail()
        self._put_event("B", "push 1")
        _require(self.eventually(lambda: self._scheduled(tail, "B"), attempts=40))
        # The replan is armed (the coordinator's debounce), not run: revoke now.
        self.revoke("B")
        seq = self.mark()
        self.jump_by(TOKEN_EXPIRY_JUMP)  # fires the armed alarm; the token cache is purged
        _require(self.eventually(lambda: self.wiped("B") + self.rejected(tail, "invalid_grant"), attempts=40))
        errs = [] if refreshes(self.journal_since(seq), self.provider, status=400) else [
            "the fake refused no refresh during the replan"]
        if self.plans("B") != plans:
            errs.append("the replan made a plan with B's grant revoked")
        tail.stop()
        _require(errs)
        # A second push after the wipe: accepted, then skipped with no refresh.
        tail = self.tail()
        seq = self.mark()
        self._put_event("B", "push 2")
        _require(self.eventually(lambda: self._scheduled(tail, "B"), attempts=40))
        self.jump_by(timedelta(seconds=30))  # past the debounce: fires the alarm
        _require(self.eventually(
            lambda: [] if "webhook_replan" in credential_skips(tail.read()) else [
                "no credential_missing_skip webhook_replan for the push after the wipe"], attempts=40))
        errs = []
        if refreshes(self.journal_since(seq), self.provider):
            errs.append("the skipped replan still called the token endpoint")
        if self.plans("B") != plans:
            errs.append("a plan was made for B after the wipe")
        tail.stop()
        _require(errs)
        self.restore("B")

    # -- CL6 -----------------------------------------------------------------------

    def _share(self, on: bool) -> None:
        """B shares (or stops sharing) its calendar with C, writable."""
        cal = self.harness_calendar("B")
        c = self.emails["C"]
        if self.provider == "google":
            base = f"{cal.BASE}/calendars/primary/acl"
            if on:
                r = cal._authed("POST", base, json={"role": "writer", "scope": {"type": "user", "value": c}})
                ok = r.status_code in (200, 201)
            else:
                r = cal._authed("DELETE", f"{base}/user:{c}")
                ok = r.status_code in (200, 204, 404)
        else:
            perms = f"{_smoke_lib.GRAPH_BASE}/me/calendar/calendarPermissions"
            if on:
                r = cal._authed("POST", perms, json={"emailAddress": {"address": c, "name": c},
                                                     "isInsideOrganization": True, "isRemovable": True,
                                                     "role": "write"})
                ok = r.status_code in (200, 201)
            else:
                r = cal._authed("GET", perms)
                ok = r.status_code == 200
                for p in (r.json().get("value") or []) if ok else []:
                    if ((p.get("emailAddress") or {}).get("address") or "").casefold() == c.casefold():
                        d = cal._authed("DELETE", f"{perms}/{urllib.parse.quote(p['id'], safe='')}")
                        ok = ok and d.status_code in (200, 204, 404)
        if not ok:
            raise AssertionError(f"B {'sharing' if on else 'unsharing'} its calendar with C: "
                                 f"{r.status_code} {r.text[:200]}")
        self.s.shared = on

    def _pair(self) -> dict | None:
        rows = self.d1.query("SELECT status, verified_at, lost_at FROM delegations "
                             f"WHERE owner_subject = {sql_str(self.emails['B'])} "
                             f"AND delegate_subject = {sql_str(self.emails['C'])}")
        return rows[0] if rows else None

    def _daily_pass(self) -> str:
        resp, path = _smoke_lib.force_scheduled_cron(REPO, DAILY_CRON)
        try:
            text = path.read_text(errors="replace")
        finally:
            path.unlink(missing_ok=True)
        if resp.status_code != 200:
            raise AssertionError(f"forced cron {DAILY_CRON!r}: {resp.status_code} {resp.text[:200]}")
        return text

    def _mail_count(self) -> int:
        status, body = self.fake("GET", "/__fake/outbox", params={"source": "mail"})
        if status != 200:
            raise AssertionError(f"the fake's mail outbox: {status} {body}")
        return len((body.get("outboxes") or {}).get("mail") or [])

    def delegate_lost(self) -> None:
        self._share(True)
        self.s.pair = True
        r = self.clients["C"].request("GET", "/v1/tasks", headers={"Optical-On-Behalf-Of": self.emails["B"]})
        if r.status_code != 200 or r.headers.get("optical-acting-for", "").casefold() != self.emails["B"].casefold():
            raise AssertionError(f"C acting for B (bootstrap): {r.status_code} {r.text[:200]}")
        pair = self._pair()
        if not pair or pair["status"] != "active" or not pair["verified_at"]:
            raise AssertionError(f"the pair after bootstrap: {pair}")
        verified = _ts(pair["verified_at"])
        before, after = grace_instants(verified)
        self.revoke("C")
        self.jump(before)
        mails = self._mail_count()
        text = self._daily_pass()
        errs = []
        pair = self._pair() or {}
        if pair.get("status") != "active":
            errs.append(f"the pair {UNVERIFIED_GRACE - timedelta(hours=1)} after its verification: {pair}, "
                        "expected still active")
        skips = [d.get("reason") for d in json_lines(text, "delegation_maintenance_skip")]
        if "credential_unverifiable" not in skips:
            errs.append(f"the first pass logged no credential_unverifiable skip (skips {skips})")
        _require(errs + self.eventually(lambda: self.wiped("C")))
        self.jump(after)
        text = self._daily_pass()
        pair = self._pair() or {}
        errs = []
        if pair.get("status") != "access_lost" or not pair.get("lost_at"):
            errs.append(f"the pair {UNVERIFIED_GRACE + timedelta(hours=1)} after its verification: {pair}, "
                        "expected access_lost")
        flips = [(d.get("to"), d.get("reason")) for d in json_lines(text, "delegation_status")]
        if ("access_lost", "credential_unverifiable") not in flips:
            errs.append(f"no delegation_status access_lost credential_unverifiable logged (got {flips})")
        n = self.d1.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'act_as_access_lost' "
                          f"AND subject = {sql_str(self.emails['B'])} AND actor = {sql_str(self.emails['C'])}")[0]["n"]
        if n != 1:
            errs.append(f"{n} act_as_access_lost audit row(s) for the pair")
        if self._mail_count() != mails:
            errs.append("a notice was mailed for a pair lost to an unverifiable credential")
        _require(errs)
        self._unpair()
        self.restore("C")

    def _unpair(self) -> None:
        """Remove what CL6 set up: the pair row, B's sharing, and the calendar
        list entry C's verify inserted (Google)."""
        self.d1.execute(f"DELETE FROM delegations WHERE owner_subject = {sql_str(self.emails['B'])} "
                        f"AND delegate_subject = {sql_str(self.emails['C'])}")
        self.s.pair = False
        if self.s.shared:
            self._share(False)
        if self.provider == "google":
            cal = self.harness_calendar("C")
            r = cal._authed("DELETE", f"{cal.BASE}/users/me/calendarList/{urllib.parse.quote(self.emails['B'])}")
            if r.status_code not in (200, 204, 404):
                raise AssertionError(f"removing B's calendar from C's list: {r.status_code} {r.text[:200]}")

    # -- CL7 -----------------------------------------------------------------------

    def kill_switch(self) -> None:
        self.s.flags_set = True
        if self.provider == "microsoft":
            self._kill_microsoft()
        else:
            self._kill_on_google()

    def _kill_microsoft(self) -> None:
        self.set_flags({"MS_PROVIDER_ENABLED": "false"})
        self.jump_by(TOKEN_EXPIRY_JUMP)  # A's cached token goes: anything now would refresh
        seq = self.mark()
        tail = self.tail()
        code, body = self.resolve("A")
        errs = self.gap("A's resolve with Microsoft switched off", code, body, GAP_KILL_SWITCH, fixed=())
        reached = provider_calls(self.journal_since(seq), "microsoft")
        if reached:
            errs.append(f"the worker reached Microsoft with the switch off: "
                        f"{[(e.get('module'), e.get('route')) for e in reached]}")
        if self.microsoft_offered():
            errs.append("sign-in still offers Microsoft")
        errs += self.stored("A")
        if grant_rejections(tail.read()):
            errs.append(f"a grant was rejected under the switch: {grant_rejections(tail.read())}")
        tail.stop()
        _require(errs)
        self.set_flags({"MS_PROVIDER_ENABLED": None}, expect={"MS_PROVIDER_ENABLED": "true"})
        self.s.flags_set = False
        self.resolves("A")
        _require(self.stored("A"))

    def _kill_on_google(self) -> None:
        self.set_flags({"MS_PROVIDER_ENABLED": "true"})
        if not self.microsoft_offered():
            raise AssertionError("sign-in doesn't offer Microsoft with MS_PROVIDER_ENABLED on")
        self.set_flags({"MS_PROVIDER_ENABLED": "false"})
        self.jump_by(TOKEN_EXPIRY_JUMP)
        seq = self.mark()
        errs = ["sign-in still offers Microsoft with the switch off"] if self.microsoft_offered() else []
        self.resolves("A")
        if not refreshes(self.journal_since(seq), "google", status=200):
            errs.append("A's resolve didn't refresh its Google grant (the check proves nothing)")
        errs += self.stored("A")
        _require(errs)
        self.set_flags({"MS_PROVIDER_ENABLED": None}, expect={"MS_PROVIDER_ENABLED": "false"})
        self.s.flags_set = False

    # -- cleanup -------------------------------------------------------------------

    def cleanup(self) -> list[str]:
        problems: list[str] = []

        def attempt(what: str, fn: Callable[[], None]) -> None:
            try:
                fn()
            except Exception as e:  # noqa: BLE001 - reported, never raised
                problems.append(f"{what}: {type(e).__name__}: {e}")

        if self.s.quirks_set:
            attempt("clearing the fake's quirks", self.clear_quirks)
        if self.s.flags_set:
            attempt("dropping MS_PROVIDER_ENABLED", lambda: self.set_flags({"MS_PROVIDER_ENABLED": None}))
        for who in sorted(self.s.wiped):
            if who in self.anchors:
                attempt(f"signing {who} in again", lambda w=who: self.restore(w) if self.credential(w)["n"] == 0
                        else self.s.wiped.discard(w))
        if self.s.pair or self.s.shared:
            attempt("removing the delegation pair and sharing", self._unpair)
        for who, eid in self.s.events:
            attempt(f"deleting {who}'s event {eid}", lambda w=who, e=eid: self.harness_calendar(w).delete_event(e))
        if self.s.task_ids:
            ids = ", ".join(sql_str(t) for t in self.s.task_ids)
            attempt("deleting the run's tasks", lambda: self.d1.execute(f"DELETE FROM tasks WHERE id IN ({ids})"))
        return problems

    def steps(self) -> list[Step]:
        return [Step(label, "", fn) for label, fn in zip(STEPS, (
            self.preflight, self.commit_rejected, self.wipe_409, self.interaction_required,
            self.webhook_revoked, self.delegate_lost, self.kill_switch))]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Local-only scenario LS3: credential loss (SMOKE_TARGET=local only).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS), default="google",
                   help="the provider A, B and C are signed in under (the stack's)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    require_local_target()
    cast = Cast.from_environ()
    d1 = _smoke_lib.d1_for_db_id(_smoke_lib.LOCAL_DB_ID, REPO)
    http = httpx.Client(timeout=60.0)
    scenario = CredentialLoss(cast, d1=d1, http=http, upstream=_smoke_lib.local_upstream_origin(),
                              provider=args.provider)
    print(f"credential-loss: A={scenario.emails['A']} B={scenario.emails['B']} C={scenario.emails['C']} "
          f"provider={args.provider} url={cast.url}", file=sys.stderr)
    steps = scenario.steps()
    labels = [s.label for s in steps]
    results: list[StepResult] = []
    try:
        results = _smoke_lib.run_steps(steps)
    finally:
        cleanup_errors = scenario.cleanup()
        scenario.close()
        http.close()
    out = summary_lines(results, labels)
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    for line in out:
        print(line)
    return exit_code(results, labels, cleanup_errors)


if __name__ == "__main__":
    sys.exit(main())
