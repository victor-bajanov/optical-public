"""The `crowd` fixture's accounts (card LS1; plan
internal design notes, "Local-only scenarios"): the roster
in bin/fixtures/local/crowd.toml, the fake seed that adds it to the local
stack's fake upstream, and a headless sign-in for its Optical members.

Shared by the fixture's seed step (bin/local-crowd-seed.py) and the scenario
(bin/local-scenarios/many-accounts.py). The crowd extends the standard cast
(worker/local/cast.json) for this fixture only; the cast itself is untouched.

Local only: the sign-in follows the worker's sign-in chain with httpx against
the loopback stack (bin/_headless_signin.py), never a browser, and refuses any
target but SMOKE_TARGET=local.
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import secrets
import sys
import tomllib
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Mapping

BIN = Path(__file__).resolve().parent
REPO = BIN.parent
CROWD_FIXTURE = BIN / "fixtures" / "local" / "crowd.toml"
CAST_FILE = REPO / "worker" / "local" / "cast.json"
CLI_CLIENTS_FILE = REPO / "worker" / "local" / "cli-clients.json"
DOMAIN = "example.test"
PROVIDERS = ("google", "microsoft")
_ROLE_LISTS = ("delegates", "attendees", "members", "principals", "calendar_only")
_ROLE_ONES = ("delegate", "shared_principal", "guest")


@dataclass(frozen=True)
class Crowd:
    """One provider's crowd. Signed in: `delegate`, `delegates` (oldest
    first), `attendees`, `members`. Never signed in: `principals`,
    `shared_principal`, `calendar_only`, `guest`."""
    provider: str
    delegate: str
    delegates: tuple[str, ...]
    attendees: tuple[str, ...]
    members: tuple[str, ...]
    principals: tuple[str, ...]
    shared_principal: str
    calendar_only: tuple[str, ...]
    guest: str

    @property
    def signed_in(self) -> tuple[str, ...]:
        return (self.delegate, *self.delegates, *self.attendees, *self.members)

    @property
    def calendar_only_accounts(self) -> tuple[str, ...]:
        return (*self.principals, self.shared_principal, *self.calendar_only, self.guest)

    @property
    def everyone(self) -> tuple[str, ...]:
        return (*self.signed_in, *self.calendar_only_accounts)


def load_crowd(provider: str, path: Path = CROWD_FIXTURE) -> Crowd:
    """`[crowd.<provider>]` of the fixture, checked: every role present, every
    address at the cast's reserved domain and named once."""
    raw = tomllib.loads(Path(path).read_text())
    part = (raw.get("crowd") or {}).get(provider)
    if provider not in PROVIDERS or not isinstance(part, dict):
        raise ValueError(f"{path.name} has no [crowd.{provider}] table")
    missing = [k for k in (*_ROLE_LISTS, *_ROLE_ONES) if k not in part]
    if missing:
        raise ValueError(f"[crowd.{provider}] lacks {', '.join(missing)}")
    crowd = Crowd(provider=provider, **{k: tuple(part[k]) for k in _ROLE_LISTS},
                  **{k: str(part[k]) for k in _ROLE_ONES})
    seen: set[str] = set()
    for a in crowd.everyone:
        if not a.lower().endswith(f"@{DOMAIN}") or a != a.strip():
            raise ValueError(f"[crowd.{provider}] {a!r} is not an address at {DOMAIN}")
        if a.lower() in seen:
            raise ValueError(f"[crowd.{provider}] names {a} twice")
        seen.add(a.lower())
    return crowd


def load_cast() -> dict:
    return json.loads(CAST_FILE.read_text())


def share_pairs(crowd: Crowd) -> list[tuple[str, str]]:
    """(owner, delegate) pairs the provider's sharing grants: write access."""
    return [(p, crowd.delegate) for p in crowd.principals] + [(crowd.shared_principal, d) for d in crowd.delegates]


def _name(address: str) -> str:
    return address.split("@")[0].upper()


def fake_seed_body(crowd: Crowd, provider: str, cast: Mapping) -> dict:
    """The `POST /__fake/seed` body that adds `crowd` to a fake already
    seeded with the cast (worker/local/fake-config.mjs): the accounts, and the
    sharing the scenario acts through. Google: every crowd calendar plus the
    cast's B and C free/busy-readable across the domain (Workspace's default,
    which the fake leaves to a seeded rule), and each share a `writer` ACL
    rule plus the delegate's calendar-list entry. Microsoft: the crowd in the
    cast's tenant (free/busy readable in-tenant by default), each share a
    `write` calendar permission plus the delegate's saved link."""
    shares = share_pairs(crowd)
    if provider == "google":
        acl = [{"calendar": a, "scope": {"type": "domain", "value": DOMAIN}, "role": "freeBusyReader"}
               for a in (*crowd.everyone, cast["google"]["b"], cast["google"]["c"])]
        sharing = _share_sections(provider, shares)["googleSharing"]
        return {
            "googleOAuth": {"accounts": [{"email": a, "name": _name(a)} for a in crowd.everyone]},
            "googleSharing": {"acl": acl + sharing["acl"], "calendarList": sharing["calendarList"]},
        }
    if provider == "microsoft":
        tenant = cast["microsoft"]["tenant"]["id"]
        directory = _share_sections(provider, shares)["graphDirectory"]
        directory["sharedCalendars"] = [{"mailbox": d, "owner": owner} for owner, d in shares]
        return {
            "accounts": [{"provider": "microsoft", "address": a, "tenant": tenant, "displayName": _name(a)}
                         for a in crowd.everyone],
            "graphDirectory": directory,
        }
    raise ValueError(f"no crowd seed for provider {provider!r}")


def _share_sections(provider: str, shares: list[tuple[str, str]]) -> dict:
    """Seed sections granting each (owner, delegate) write access: Google a
    `writer` rule and the delegate's calendar-list entry, Microsoft a `write`
    permission (the delegate's saved link is separate: a withdrawn
    permission leaves it, as Exchange does)."""
    if provider == "google":
        return {"googleSharing": {
            "acl": [{"calendar": o, "scope": {"type": "user", "value": d}, "role": "writer"} for o, d in shares],
            "calendarList": [{"account": d, "calendar": o} for o, d in shares]}}
    if provider == "microsoft":
        return {"graphDirectory": {"permissions": [{"mailbox": o, "address": d, "role": "write"} for o, d in shares]}}
    raise ValueError(f"no crowd seed for provider {provider!r}")


def share_seed_body(crowd: Crowd, provider: str, owner: str, delegates: Iterable[str]) -> dict:
    """The seed that grants `owner`'s share to `delegates` again, in the
    roster's order (the fixture's own seed order: Graph lists a calendar's
    permissions in insertion order, so a restore must keep it)."""
    want = {d.casefold() for d in delegates}
    shares = [(o, d) for o, d in share_pairs(crowd) if o.casefold() == owner.casefold() and d.casefold() in want]
    if len(shares) != len(want):
        raise ValueError(f"not every one of {sorted(want)} holds a share of {owner} in the crowd")
    return _share_sections(provider, shares)


# =============================================================================
# Headless sign-in (SMOKE_TARGET=local only; never a browser)
# =============================================================================


def _cli() -> dict:
    return json.loads(CLI_CLIENTS_FILE.read_text())


def _load_bin(name: str):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, BIN / f"{name}.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def authorize_url(origin: str, provider: str, *, challenge: str, state: str, client_id: str = "smoke-cli") -> str:
    """The worker's /oauth/authorize on the CLI client the local stack
    registers (worker/local/cli-clients.json), as mint-token.py builds it;
    the account is named to the fake by follow_sign_in's login_hint."""
    cli = _cli()
    return origin.rstrip("/") + "/oauth/authorize?" + urllib.parse.urlencode({
        "response_type": "code", "client_id": client_id, "redirect_uri": cli["redirect_uri"],
        "code_challenge": challenge, "code_challenge_method": "S256", "scope": cli["scopes"],
        "state": state, "provider": provider,
    })


def _refuse_unless_local(origin: str, environ: Mapping[str, str]) -> None:
    host = urllib.parse.urlsplit(origin).hostname or ""
    if environ.get("SMOKE_TARGET") != "local" or host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("REFUSING TO RUN: a crowd sign-in is headless against the local e2e stack only "
                         "(SMOKE_TARGET=local and a loopback SCHEDULER_URL).")


def headless_mint(origin: str, provider: str, address: str, *, environ: Mapping[str, str] | None = None,
                  client=None, client_id: str = "smoke-cli") -> tuple[str, str]:
    """Signs `address` in to the local worker headlessly and returns
    (bearer, refresh). The fake auto-approves the account `login_hint`
    names; the chain stops at the CLI redirect and is never fetched."""
    env = os.environ if environ is None else environ
    _refuse_unless_local(origin, env)
    import httpx  # local only
    smoke_lib = _load_bin("_smoke_lib")
    headless = _load_bin("_headless_signin")
    verifier = base64.urlsafe_b64encode(os.urandom(48)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    redirect = _cli()["redirect_uri"]
    own = client is None
    http = client or httpx.Client(timeout=30.0)
    try:
        query = headless.follow_sign_in(
            http, authorize_url(origin, provider, challenge=challenge, state=state, client_id=client_id),
            stop_at=redirect, to_local=smoke_lib.provider_url, provider=provider, login_hint=address)
        if query.get("state") != state or not query.get("code"):
            raise RuntimeError(f"sign-in of {address} came back without a code: {query.get('error') or query}")
        r = http.post(f"{origin.rstrip('/')}/oauth/token", data={
            "grant_type": "authorization_code", "code": query["code"], "client_id": client_id,
            "redirect_uri": redirect, "code_verifier": verifier})
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        if r.status_code != 200 or not body.get("access_token") or not body.get("refresh_token"):
            raise RuntimeError(f"token exchange for {address}: {r.status_code} {r.text[:200]}")
        return body["access_token"], body["refresh_token"]
    finally:
        if own:
            http.close()
