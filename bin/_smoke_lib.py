# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Shared single-identity primitives for the smoke harnesses.

Extracted from bin/regression-smoke.py (Approach C). Holds the HTTP client
(bearer, proactive + on-401 refresh), the Google Calendar client, the Gmail
client (read-only, used by bin/poll-smoke.py's mailbox-first token relay),
and the Identity that parameterises them. No level/assertion logic.
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import re
import os
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Mapping
from urllib.parse import parse_qsl, quote, urlencode, urlparse, urlsplit

import httpx

# The one `wrangler d1 execute` command builder (bin/_d1_cmd.py, stdlib only so
# bin/optical-admin.py shares it without importing this module).
_d1_cmd_spec = importlib.util.spec_from_file_location(
    "_d1_cmd", str(Path(__file__).resolve().parent / "_d1_cmd.py")
)
assert _d1_cmd_spec and _d1_cmd_spec.loader, "could not load _d1_cmd module"
_d1_cmd = importlib.util.module_from_spec(_d1_cmd_spec)
_d1_cmd_spec.loader.exec_module(_d1_cmd)
d1_execute_cmd = _d1_cmd.d1_execute_cmd

# The smoke runner's identity module (stdlib only): this module shares its
# loopback test, so a local-stack check means the same thing everywhere.
_ident_spec = importlib.util.spec_from_file_location(
    "_smoke_identity", str(Path(__file__).resolve().parent / "_smoke_identity.py")
)
assert _ident_spec and _ident_spec.loader, "could not load _smoke_identity module"
_smoke_identity = importlib.util.module_from_spec(_ident_spec)
sys.modules.setdefault(_ident_spec.name, _smoke_identity)
_ident_spec.loader.exec_module(_smoke_identity)


def req(name: str) -> str:
    """A required env var, or exit with a pointer to what's missing."""
    v = os.environ.get(name)
    if not v:
        sys.exit(f"missing env: {name}")
    return v


def safe_json_body(r) -> dict:
    """r.json() with a non-JSON fallback capped small enough for terminals."""
    try:
        return r.json()
    except ValueError:
        return {"_raw": r.text[:300] if r.text else "<empty>"}


# =============================================================================
# Prod-safety guards — shared by every harness that mutates scheduler-dev.
# =============================================================================

DEV_DB_ID = "REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID"   # scheduler-dev
PROD_DB_ID = "REPLACE_WITH_YOUR_PROD_D1_DATABASE_ID"  # scheduler (prod) — NEVER

_DEV_HOST = "scheduler-dev.example.com"
_PROD_HOST = "scheduler.example.com"

# The smoke envs: every D1 a harness may touch, the custom-domain hosts it may
# drive, and which wrangler env owns each D1 (d1_for_db_id). All three are
# declared together so a smoke env can't be half-registered.
SMOKE_DB_IDS = {DEV_DB_ID}
_SMOKE_HOSTS: tuple[str, ...] = (_DEV_HOST,)
_WRANGLER_ENV_BY_DB_ID: dict[str, str] = {DEV_DB_ID: "dev"}

# The wrangler envs a harness may send SQL to: exactly the envs that own a
# smoke D1. Derived after the strip block so it follows the registry in both
# trees without a second literal (INF-02).
SMOKE_WRANGLER_ENVS: frozenset[str] = frozenset(_WRANGLER_ENV_BY_DB_ID.values())


def _refuse_non_smoke_env(env_name: str) -> None:
    if env_name not in SMOKE_WRANGLER_ENVS:
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_WRANGLER_ENV={env_name!r} is not a smoke env "
            f"({', '.join(sorted(SMOKE_WRANGLER_ENVS))}); unset it or set it to the "
            f"env that owns D1_DATABASE_ID."
        )


# =============================================================================
# Target: a deployed smoke env (SMOKE_WRANGLER_ENVS) or the local e2e stack
# =============================================================================
# internal design notes, card H1. `local` runs the same
# harnesses against the real worker under workerd on loopback, with every
# provider replaced by one fake. It is chosen ONLY by an explicit
# SMOKE_TARGET=local (bin/local-smoke.py sets it), never inferred from a URL or
# a D1 id. Its inputs are local-only variables that a live target ignores:
#
#   SMOKE_LOCAL_STATE         the launcher's state dir (wrangler --persist-to)
#   SMOKE_LOCAL_UPSTREAM      the fake's loopback origin, e.g. http://127.0.0.1:8788
#   SMOKE_LOCAL_WRANGLER_ENV  the wrangler.toml env block the launcher runs
#                             (default "dev"; the local sqlite is keyed by its D1)
#
# Under it D1_DATABASE_ID is the LOCAL_DB_ID sentinel, SMOKE_WRANGLER_ENV must
# be unset, SCHEDULER_URL must be loopback, and provider calls go to
# `<SMOKE_LOCAL_UPSTREAM>/<upstream host><path>` (the fake's standalone server
# serves each upstream host under its own path prefix). Without SMOKE_TARGET
# every one of those is refused, so the deployed smoke envs behave exactly as
# before.
#
# Later seams hang off `Target` (card H2: deployed vars, tail, cron forcer,
# Turnstile secret; H3: the authorize host for headless mint).

SMOKE_TARGET_LOCAL = "local"
LOCAL_DB_ID = "local"  # D1_DATABASE_ID under SMOKE_TARGET=local; refused anywhere else
_DEFAULT_LOCAL_WRANGLER_ENV = "dev"
_LOCAL_WRANGLER_ENV_RE = re.compile(r"[a-z][a-z0-9_-]*\Z")


def _environ(environ: Mapping[str, str] | None) -> Mapping[str, str]:
    return os.environ if environ is None else environ


def is_local_target(environ: Mapping[str, str] | None = None) -> bool:
    """True only for SMOKE_TARGET=local exactly. Unset/empty or a smoke env
    name (SMOKE_WRANGLER_ENVS) is a live target; anything else is a stale or
    mistyped shell and refused."""
    raw = _environ(environ).get("SMOKE_TARGET", "")
    if raw == "":
        return False
    if raw == SMOKE_TARGET_LOCAL:
        return True
    if raw in SMOKE_WRANGLER_ENVS:
        return False
    raise SystemExit(
        f"REFUSING TO RUN: SMOKE_TARGET={raw!r} is not a target "
        f"({', '.join(sorted(SMOKE_WRANGLER_ENVS | {SMOKE_TARGET_LOCAL}))}); unset it or fix it."
    )


# localhost(.), 127/8 in any browser spelling, ::1, ::ffff:127.x, 0.0.0.0 / ::.
is_loopback_host = _smoke_identity.is_loopback_host


def _refuse_wrangler_env_under_local(environ: Mapping[str, str]) -> None:
    explicit = environ.get("SMOKE_WRANGLER_ENV")
    if explicit:
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_TARGET=local but SMOKE_WRANGLER_ENV={explicit!r} names a "
            f"deployed env; unset it (the local stack's D1 is SMOKE_LOCAL_STATE)."
        )


def local_upstream_origin(environ: Mapping[str, str] | None = None) -> str:
    """The fake's origin under SMOKE_TARGET=local: a bare http loopback
    origin, else SystemExit. A local run never falls back to a real provider."""
    raw = (_environ(environ).get("SMOKE_LOCAL_UPSTREAM") or "").strip()
    p = urlsplit(raw)
    if (p.scheme != "http" or not is_loopback_host(p.hostname) or p.path not in ("", "/")
            or p.query or p.fragment or p.username or p.password):
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_TARGET=local needs SMOKE_LOCAL_UPSTREAM set to the fake's "
            f"loopback origin (http://127.0.0.1:<port>), got {raw!r}; a local run never "
            f"calls a real provider."
        )
    return f"http://{p.netloc}"


@dataclass(frozen=True)
class LocalStack:
    state_dir: Path      # absolute; wrangler runs from worker/
    wrangler_env: str    # the env block the launcher runs


def local_stack(environ: Mapping[str, str] | None = None) -> LocalStack:
    env = _environ(environ)
    _refuse_wrangler_env_under_local(env)
    raw = (env.get("SMOKE_LOCAL_STATE") or "").strip()
    if not raw:
        raise SystemExit("REFUSING TO RUN: SMOKE_TARGET=local needs SMOKE_LOCAL_STATE (the launcher's state dir).")
    state = Path(raw).expanduser().resolve()
    if not state.is_dir():
        raise SystemExit(f"REFUSING TO RUN: SMOKE_LOCAL_STATE {str(state)!r} is not a directory.")
    block = env.get("SMOKE_LOCAL_WRANGLER_ENV") or _DEFAULT_LOCAL_WRANGLER_ENV
    if not _LOCAL_WRANGLER_ENV_RE.match(block):
        raise SystemExit(f"REFUSING TO RUN: SMOKE_LOCAL_WRANGLER_ENV={block!r} is not an env block name.")
    return LocalStack(state_dir=state, wrangler_env=block)


def _rewrite_upstream(live_url: str, origin: str | None) -> str:
    """`live_url` itself on a live target; on local, the same host and path
    under the fake's origin: https://graph.microsoft.com/v1.0 ->
    http://127.0.0.1:8788/graph.microsoft.com/v1.0."""
    if origin is None:
        return live_url
    p = urlsplit(live_url)
    return f"{origin}/{p.netloc}{p.path}" + (f"?{p.query}" if p.query else "")


# The host each provider's /oauth/authorize 302 names (the worker's
# google-identity-provider.ts / microsoft-identity-provider.ts authorizeUrl()).
# Compared with a Location header, never fetched.
_AUTHORIZE_HOSTS = {
    "google": "accounts.google.com",
    "microsoft": "login.microsoftonline.com",
}


@dataclass(frozen=True)
class Target:
    """Where a run points: `name` is the wrangler env for a deployed
    target, or "local" with `local` and `upstream_origin` set."""
    name: str
    local: LocalStack | None = None
    upstream_origin: str | None = None

    @property
    def is_local(self) -> bool:
        return self.local is not None

    def provider_url(self, live_url: str) -> str:
        return _rewrite_upstream(live_url, self.upstream_origin)

    def authorize_host(self, provider: str) -> str:
        """The IdP host this target's worker names in its /oauth/authorize 302
        for `provider`. The bundle is the same on every target (decision L2);
        locally worker/local rewrites the 302 onto the fake
        (http://<fake>/<this host>/...) so a browser never reaches the real
        IdP, and provider_live_url reads such a Location back."""
        try:
            return _AUTHORIZE_HOSTS[provider]
        except KeyError:
            raise ValueError(f"no authorize host for provider {provider!r}") from None

    def d1_cmd(self, sql: str) -> list[str]:
        if self.local is not None:
            return d1_execute_cmd(sql, wrangler_env=self.local.wrangler_env, persist_to=self.local.state_dir)
        return d1_execute_cmd(sql, wrangler_env=self.name)


def resolve_target(db_id: str | None = None, environ: Mapping[str, str] | None = None) -> Target:
    """The run's Target from the environment and the D1 id, with every
    refusal smoke_wrangler_env applies."""
    env = _environ(environ)
    name = smoke_wrangler_env(db_id, env)
    if name == SMOKE_TARGET_LOCAL:
        return Target(name, local=local_stack(env), upstream_origin=local_upstream_origin(env))
    return Target(name)


# Fixed at import, like every provider base below: a harness imports this
# module once, after bin/local-smoke.py has set its environment.
_PROVIDER_ORIGIN: str | None = local_upstream_origin() if is_local_target() else None


def local_provider_url(live_url: str, environ: Mapping[str, str] | None = None) -> str:
    """`live_url` under the fake's loopback-checked origin of `environ`, read
    at call time: a caller that is local by the environ it was given never
    reaches a real provider, whatever the process looked like at import
    (provider_url's base is fixed then). SystemExit when `environ` has no
    loopback SMOKE_LOCAL_UPSTREAM."""
    return _rewrite_upstream(live_url, local_upstream_origin(environ))


def provider_url(live_url: str) -> str:
    """A provider URL as this run must call it: unchanged on a deployed
    target, on the fake under SMOKE_TARGET=local."""
    return _rewrite_upstream(live_url, _PROVIDER_ORIGIN)


def provider_live_url(url: str) -> str:
    """The inverse of provider_url: a URL on this run's fake
    (http://<fake>/<host>/<path>) as the live https://<host>/<path> it
    stands for. Anything else, and every URL on a deployed target, unchanged.
    For comparing a local worker's IdP redirect with the live endpoint."""
    if _PROVIDER_ORIGIN is None or not url.startswith(_PROVIDER_ORIGIN + "/"):
        return url
    return "https://" + url[len(_PROVIDER_ORIGIN) + 1:]


def smoke_wrangler_env(db_id: str | None, environ: Mapping[str, str] | None = None) -> str:
    """The wrangler env a harness may send SQL to (INF-02). An explicit
    SMOKE_WRANGLER_ENV must name a smoke env (SMOKE_WRANGLER_ENVS), and when
    `db_id` is a registered smoke D1 it must be the env that owns it: a
    disagreeing variable means a stale shell, so refuse rather than guess.
    Explicit with an unregistered id: the explicit env (assert_dev_db has
    already refused prod; the SQL can only reach a smoke env). Unset or empty:
    the env that owns `db_id`, else "dev".

    SMOKE_TARGET=local: "local", and only with no SMOKE_WRANGLER_ENV and a D1
    id that is absent or LOCAL_DB_ID. SMOKE_TARGET naming a smoke env must
    agree with the env resolved above. LOCAL_DB_ID without the local target
    is refused."""
    env = _environ(environ)
    if is_local_target(env):
        _refuse_wrangler_env_under_local(env)
        if db_id not in (None, LOCAL_DB_ID):
            raise SystemExit(
                f"REFUSING TO RUN: SMOKE_TARGET=local but D1_DATABASE_ID {db_id!r} is not "
                f"{LOCAL_DB_ID!r}; a local run never touches a deployed D1."
            )
        return SMOKE_TARGET_LOCAL
    if db_id == LOCAL_DB_ID:
        raise SystemExit(
            f"REFUSING TO RUN: D1_DATABASE_ID is {LOCAL_DB_ID!r} (the local stack) but "
            f"SMOKE_TARGET is not {SMOKE_TARGET_LOCAL!r}."
        )
    explicit = env.get("SMOKE_WRANGLER_ENV")
    owner = _WRANGLER_ENV_BY_DB_ID.get(db_id) if db_id else None
    if not explicit:
        resolved = owner or "dev"
    else:
        _refuse_non_smoke_env(explicit)
        if owner is not None and explicit != owner:
            raise SystemExit(
                f"REFUSING TO RUN: SMOKE_WRANGLER_ENV={explicit!r} but D1_DATABASE_ID "
                f"{db_id!r} is owned by {owner!r}; unset it or set it to {owner!r}."
            )
        resolved = explicit
    target = env.get("SMOKE_TARGET")
    if target and target != resolved:
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_TARGET={target!r} but the D1 resolves to wrangler env "
            f"{resolved!r}; unset SMOKE_TARGET or fix D1_DATABASE_ID / SMOKE_WRANGLER_ENV."
        )
    return resolved

# The prod worker's own name (worker/wrangler.toml top-level `name`) — its
# workers.dev subdomain, if it's ever live, would otherwise be blanket-
# allowed by the *.workers.dev rule below. The smoke envs' own workers.dev
# subdomains use different (suffixed) names, so this exact-match refusal
# doesn't touch them.
_PROD_WORKERS_DEV_LABEL = "weekly-scheduling-assistant"


def assert_dev_db(db_id: str, environ: Mapping[str, str] | None = None) -> None:
    if is_local_target(environ):
        if db_id != LOCAL_DB_ID:
            raise SystemExit(
                f"REFUSING TO RUN: SMOKE_TARGET=local but D1_DATABASE_ID {db_id!r} is not "
                f"{LOCAL_DB_ID!r}; a local run never touches a deployed D1."
            )
        return
    if db_id == PROD_DB_ID:
        raise SystemExit("REFUSING TO RUN: D1_DATABASE_ID is the PROD database.")
    if db_id not in SMOKE_DB_IDS:
        raise SystemExit(
            f"D1_DATABASE_ID {db_id!r} is not a known smoke db {sorted(SMOKE_DB_IDS)!r}; refusing."
        )


def assert_dev_url(url: str, environ: Mapping[str, str] | None = None) -> None:
    """Fail closed unless SCHEDULER_URL points at a dev/smoke worker.

    This is the PRIMARY safety guard: every create/mutate/delete a harness issues
    goes through the bearer API to SCHEDULER_URL. Allowed: a smoke env's custom
    domain (_SMOKE_HOSTS), or any *.workers.dev host (every smoke worker also
    serves there). The prod host is denied. Keep this the ONLY definition in
    the module — a second, lower one previously shadowed this one and silently
    dropped its allow-list without either raising an import error or being
    caught by any test.

    SMOKE_TARGET=local: a loopback host only (the local worker), and nothing
    else. Without it a loopback host is refused like any unknown host."""
    host = (urlparse(url).hostname or "").lower()
    if is_local_target(environ):
        if is_loopback_host(host):
            return
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_TARGET=local but SCHEDULER_URL host {host!r} is not "
            f"loopback; a local run only drives the local worker."
        )
    if host == _PROD_HOST:
        raise SystemExit(f"REFUSING TO RUN: SCHEDULER_URL host {host!r} is PROD.")
    if host.endswith(".workers.dev") and host.split(".")[0] == _PROD_WORKERS_DEV_LABEL:
        raise SystemExit(
            f"REFUSING TO RUN: SCHEDULER_URL host {host!r} is PROD's own "
            f"workers.dev subdomain."
        )
    if host in _SMOKE_HOSTS or host.endswith(".workers.dev"):
        return
    raise SystemExit(
        f"SCHEDULER_URL host {host!r} is not a known dev host "
        f"({', '.join(_SMOKE_HOSTS)}, or *.workers.dev); refusing."
    )


def assert_env_consistent(url: str, db_id: str | None) -> None:
    """D8/m5: cross-check that SCHEDULER_URL and D1_DATABASE_ID name the SAME
    env. assert_dev_url and assert_dev_db each independently allow-list
    known-safe values, but neither one checks the OTHER — so a mismatched
    pair (one smoke env's host with another db id) would sail through both
    individually while a harness reads/writes the wrong D1 the whole time,
    with no error at all (see the M2/D2 bug class this complements).

    Skipped for *.workers.dev hosts: every smoke worker also serves there,
    so the host alone can't disambiguate which env is meant — the other two
    guards already restrict it to known-safe values."""
    if db_id is None:
        return
    host = (urlparse(url).hostname or "").lower()
    if host.endswith(".workers.dev"):
        return
    if host == _DEV_HOST and db_id != DEV_DB_ID:
        raise SystemExit(
            f"REFUSING TO RUN: SCHEDULER_URL host {host!r} is the dev env but "
            f"D1_DATABASE_ID {db_id!r} is not DEV_DB_ID {DEV_DB_ID!r} — mismatched env pair."
        )


def assert_url_matches_env(url: str, wrangler_env: str) -> None:
    """Cross-check that SCHEDULER_URL's host actually belongs to
    `wrangler_env` — same shape as assert_env_consistent (which cross-checks
    D1_DATABASE_ID against the host), generalised to any caller whose
    `--wrangler-env` is an independently-set flag rather than something
    derived from SCHEDULER_URL itself.

    assert_dev_url alone accepts ANY known smoke host for any caller, so a
    mismatched pair (SCHEDULER_URL pointed at one env's host with
    --wrangler-env naming another) would sail straight through it:
    bin/booking-smoke.py would then read/swap the WRONG env's
    TURNSTILE_SECRET (via `wrangler secret put --env <wrangler_env>`) while
    actually probing the OTHER env's live booking page for up to 90s, and
    only then restore the wrong secret — with no error at all.

    Skipped for *.workers.dev hosts: every smoke worker also serves there,
    so the host alone can't disambiguate which env is meant — same as
    assert_env_consistent's own workers.dev skip."""
    host = (urlparse(url).hostname or "").lower()
    if host.endswith(".workers.dev"):
        return
    if host == _DEV_HOST and wrangler_env != "dev":
        raise SystemExit(
            f"REFUSING TO RUN: SCHEDULER_URL host {host!r} is the dev env but "
            f"--wrangler-env is {wrangler_env!r} — mismatched env pair."
        )


class VisibilityError(RuntimeError):
    """A visibility-topology write returned 403 — the owner's token lacks the
    scope that write needs: Google calendar.acls (an ACL insert/delete), or
    the Graph calendarPermissions read/write (WP4's organisation-default
    permission model — see runbook §J's Microsoft accounts subsection).
    Carries the owner label and the provider's error body for a clear
    operator message."""


# Provider-neutral name introduced in WP4 (meeting-smoke on a Microsoft work
# tenant) — kept as a plain alias, not a subclass, so `except AclScopeError`
# (bin/meeting-smoke.py's run_scenario) catches a Graph VisibilityError
# identically, mirroring GmailScopeError/MailScopeError below.
AclScopeError = VisibilityError


class MailScopeError(RuntimeError):
    """A mail-read API call returned 403 — the organiser's token lacks the
    provider's mail-read scope (Google: gmail.readonly, gated by
    GOOGLE_GMAIL_READ_SCOPE_ENABLED; Microsoft: Mail.Read, gated by
    MICROSOFT_MAIL_READ_SCOPE_ENABLED — neither live on the target env, or
    the account has not re-consented since it went live). Callers should warn
    once and fall back to the env-var/interactive token relay for the rest of
    the run — see runbook.md §L and bin/mint-token.py."""


# Provider-neutral name introduced in WP2 (poll-smoke on a Microsoft
# organiser) — kept as a plain alias, not a subclass, so `except
# GmailScopeError` (bin/poll-smoke.py's circuit breaker) and `except
# MailScopeError` (GraphMailClient's callers) catch identically regardless
# of which provider's client raised it.
GmailScopeError = MailScopeError


def check_whoami_body(
    body: dict, expected_email: str, provider: str, letter: str
) -> tuple[str | None, str | None]:
    """Pure preflight guard for one identity's /v1/whoami body against the
    identity + provider we THINK we minted. `letter` names the identity slot
    (e.g. "A"/"B"/"C") — used only to name the right env var in messages.
    Returns (error, warning):

      error    None when the identity (and, if checkable, the provider)
               check out, else a string naming both sides of whichever
               check failed. Fatal — the caller should abort the run.
      warning  None unless the body has no `provider` field at all (an old
               worker, pre WP0's additive field) — then a heads-up that the
               provider guard could not run for this identity. Non-fatal.

    Email match must be EXACT, not merely case-insensitive: `expected_email`
    is used VERBATIM as a D1 subject key throughout the harnesses that call
    this (multiuser-smoke's per-user rows, meeting-smoke's per-account
    business-hours/home_tz seeding), and SQLite `=` on TEXT is case-sensitive
    (the worker stores whoami's email as-is; Microsoft returns
    `preferred_username` verbatim). A case-only difference (e.g. a mixed-case
    Entra UPN) would otherwise pass preflight and fail confusingly deep
    inside a later level, so it is its own failure here, distinct from a
    genuine wrong-account mismatch, with a message naming the exact env var
    to fix.

    Provider is checked only when the body carries one: an old worker (pre
    WP0's additive `provider` field) omits it entirely, and that's "can't
    tell", not a mismatch — surfaced as a warning, not a block.

    Shared by bin/multiuser-smoke.py (WP3) and bin/meeting-smoke.py (WP4) —
    the original guard was multiuser-smoke-local; extracted here so both
    harnesses' preflight run the identical check
    (internal design notes WP4)."""
    got_email = body.get("email")
    if not isinstance(got_email, str):
        return f"whoami email {got_email!r} != expected {expected_email!r}", None
    if got_email != expected_email:
        if got_email.casefold() == expected_email.casefold():
            lower_letter = letter.lower()
            return (
                f"whoami reports {got_email!r} — set config.toml's "
                f"[{provider}].{lower_letter} (or {letter}_EXPECTED_EMAIL when "
                f"running the harness directly) to that exact casing; it is "
                f"used verbatim as the D1 subject key",
                None,
            )
        return f"whoami email {got_email!r} != expected {expected_email!r}", None
    got_provider = body.get("provider")
    if got_provider is None:
        return None, (
            "whoami has no provider field — provider guard skipped; a Google "
            "bearer under --provider microsoft will fail later as a Graph 401"
        )
    if got_provider != provider:
        return (
            f"whoami provider {got_provider!r} != expected {provider!r} "
            f"(email {got_email!r})",
            None,
        )
    return None, None


# =============================================================================
# Deployed settings: the plain-text vars of a deployed Worker, off the
# Workers settings API (engine-smoke's posture detection, delegation-smoke's
# preflight)
# =============================================================================

# worker/wrangler.toml top-level `name`; wrangler names an env deployment
# `<name>-<env>` (e.g. weekly-scheduling-assistant-dev).
WORKER_NAME = _PROD_WORKERS_DEV_LABEL
DEFAULT_ACCOUNT_ID = "REPLACE_WITH_YOUR_CLOUDFLARE_ACCOUNT_ID"  # same constant as bin/container-usage.py


def script_name_for(wrangler_env: str) -> str:
    """The deployed script for a wrangler env. The local stack has none: a
    name built for it could only be sent to the Cloudflare API, so it is
    refused (its vars come from fetch_local_vars)."""
    if wrangler_env == SMOKE_TARGET_LOCAL:
        raise SystemExit(
            f"REFUSING TO RUN: there is no deployed script for the {SMOKE_TARGET_LOCAL!r} "
            f"target; its vars come from the launcher's /__local/vars."
        )
    return f"{WORKER_NAME}-{wrangler_env}"


def _http_get_json(url: str, headers: dict[str, str]) -> tuple[int, dict]:
    r = httpx.get(url, headers=headers, timeout=30.0)
    try:
        body = r.json()
    except ValueError:
        body = {}
    return r.status_code, body if isinstance(body, dict) else {}


def _plain_text_vars(status: int, body: dict, what: str, hint: str) -> dict[str, str]:
    """The plain_text bindings of a Workers-settings-shaped body, failing
    closed on a non-200 or a `success` that isn't true."""
    if status != 200 or not body.get("success"):
        errors = body.get("errors") or []
        messages = "; ".join(str(e.get("message", e)) for e in errors) if errors else f"HTTP {status}"
        raise RuntimeError(f"could not read the deployed settings for {what}: {messages} ({hint})")
    out: dict[str, str] = {}
    for b in (body.get("result") or {}).get("bindings") or []:
        if b.get("type") == "plain_text" and isinstance(b.get("name"), str) and isinstance(b.get("text"), str):
            out[b["name"]] = b["text"]
    return out


_FEED_URL_LIVE_RE = re.compile(r"(https://\S+/cal/\S+/busy\.ics)")
_FEED_URL_ANY_RE = re.compile(r"(https?://\S+/cal/\S+/busy\.ics)")


def feed_url_in(page: str, environ: Mapping[str, str] | None = None) -> str | None:
    """The busy-feed URL a /cal-reveal page renders (feed-smoke, regression
    --feed-check). Live: the first https match, nothing else. Under
    SMOKE_TARGET=local the worker's issuer is its own loopback origin, so a
    feed URL on a loopback host only (http or https); anything off loopback
    is not this stack's feed."""
    if not is_local_target(environ):
        m = _FEED_URL_LIVE_RE.search(page)
        return m.group(1) if m else None
    for m in _FEED_URL_ANY_RE.finditer(page):
        if is_loopback_host(urlsplit(m.group(1)).hostname):
            return m.group(1)
    return None


def local_worker_origin(environ: Mapping[str, str] | None = None) -> str:
    """The local worker's origin under SMOKE_TARGET=local: SCHEDULER_URL's
    scheme and host, which must be loopback (the launcher's /__local/* and
    Miniflare's /cdn-cgi/handler/scheduled live there). Anything else is a
    refusal, never a fallback."""
    raw = (_environ(environ).get("SCHEDULER_URL") or "").strip()
    p = urlsplit(raw)
    if p.scheme not in ("http", "https") or not is_loopback_host(p.hostname):
        raise SystemExit(
            f"REFUSING TO RUN: SMOKE_TARGET=local needs SCHEDULER_URL set to the local "
            f"worker's loopback origin, got {raw!r}."
        )
    return f"{p.scheme}://{p.netloc}"


def fetch_local_vars(origin: str | None = None, *, environ: Mapping[str, str] | None = None,
                     http_get=_http_get_json) -> dict[str, str]:
    """The local worker's plain-text vars, from the launcher (card W1).

    Contract: `GET <worker origin>/__local/vars` (no Authorization header)
    answers 200 with the Workers settings API's own body,
    `{"success": true, "errors": [], "result": {"bindings": [{"type":
    "plain_text", "name": <var>, "text": <value>}, ...]}}`: every resolved
    plain-text var of the env block the launcher runs, overrides applied.
    Secrets may be listed as `secret_text` with no value, or left out; they
    are dropped either way. Parsed by the same code as fetch_deployed_vars,
    and fails closed the same way."""
    base = origin or local_worker_origin(environ)
    url = f"{base}/__local/vars"
    status, body = http_get(url, {"Accept": "application/json"})
    return _plain_text_vars(status, body, url, "is the local launcher running?")


def _http_post_json(url: str, body: dict) -> tuple[int, dict]:
    # A restart takes a few seconds: the launcher answers once the worker is back.
    r = httpx.post(url, json=body, timeout=120.0)
    try:
        out = r.json()
    except ValueError:
        out = {}
    return r.status_code, out if isinstance(out, dict) else {}


LOCAL_VARS_CHANGE_PATH = "/__fake/local-vars"


def set_local_flags(changes: Mapping[str, str | None], *, expect: Mapping[str, str] | None = None,
                    environ: Mapping[str, str] | None = None, http_post=_http_post_json,
                    http_get=_http_get_json) -> dict[str, str]:
    """Change feature vars on the RUNNING local stack (SMOKE_TARGET=local
    only; local-only scenarios, bin/local-scenarios/): the launcher restarts
    the worker on its launch flags with `changes` merged in, a None dropping a
    flag back to the env block's value (worker/local/runtime-vars.mjs). Same
    seed, state and clock, so tokens and rows survive. The override list and
    the secrets are refused (MEMBERSHIP_ALLOWLIST may only be narrowed inside
    the cast's domain).

    Contract: `POST <fake origin>/__fake/local-vars {"set": changes}` (the
    fake's port: the worker can't answer a request that restarts it) answers
    200 once the worker is back; then `GET <worker>/__local/vars` must show
    every value set, and each dropped name's `expect` value when one is given.
    Returns the vars in force. Fails closed (RuntimeError) on anything else."""
    if not is_local_target(environ):
        raise SystemExit("REFUSING TO RUN: changing the worker's vars needs SMOKE_TARGET=local (a local stack).")
    url = f"{local_upstream_origin(environ)}{LOCAL_VARS_CHANGE_PATH}"
    status, body = http_post(url, {"set": dict(changes)})
    if status != 200 or body.get("ok") is not True:
        raise RuntimeError(f"POST {url} answered {status}: {body.get('error')} {body.get('message') or ''}".rstrip())
    in_force = fetch_local_vars(environ=environ, http_get=http_get)
    wrong = []
    for name, value in changes.items():
        want = value if value is not None else (expect or {}).get(name)
        if want is not None and in_force.get(name) != want:
            wrong.append(f"{name}={in_force.get(name)!r} (wanted {want!r})")
    if wrong:
        raise RuntimeError(f"the restarted worker doesn't run the changed vars: {', '.join(wrong)}")
    return in_force


def fetch_deployed_vars(account_id: str, script_name: str, api_token: str, *, http_get=_http_get_json,
                        environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """Every plain-text var on the deployed script, as {name: value}. Secrets
    come back as `secret_text` bindings WITHOUT a value and are dropped here
    (never printed, never needed). Fails closed on any API error — a posture
    that couldn't be read must not default to anything.

    SMOKE_TARGET=local: the account, script and token are ignored and the
    vars come from the launcher (fetch_local_vars); the Cloudflare API is
    never called."""
    if is_local_target(environ):
        return fetch_local_vars(environ=environ, http_get=http_get)
    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/"
        f"{script_name}/settings"
    )
    status, body = http_get(url, {"Authorization": f"Bearer {api_token}", "Accept": "application/json"})
    return _plain_text_vars(status, body, script_name, "CLOUDFLARE_API_TOKEN needs Workers Scripts read")


# =============================================================================
# Turnstile secret swap (booking-smoke)
# =============================================================================

def turnstile_swap_skip_reason(environ: Mapping[str, str] | None = None) -> str | None:
    """Why booking-smoke's TURNSTILE_SECRET swap/restore doesn't run, or None
    when it must. Under SMOKE_TARGET=local the launcher always gives the
    worker Cloudflare's always-pass test secret, so there is nothing to swap
    and no `wrangler secret put` may run (it would reach Cloudflare)."""
    if is_local_target(environ):
        return "local target: the local worker always holds Cloudflare's test secret, nothing to swap"
    return None


def sql_str(value: str) -> str:
    """Single-quote-escape a string for inline SQL (harness-controlled values only)."""
    return "'" + value.replace("'", "''") + "'"


def _d1_error_message(returncode: int, stdout: str, stderr: str, sql: str) -> str:
    """Diagnostic for a failed `wrangler d1 execute`. wrangler with --json writes
    failures to STDOUT, so surface BOTH streams plus the exit code — stderr alone
    is usually blank on failure, which renders the error unreadable."""
    parts = [f"wrangler d1 execute failed (exit {returncode})"]
    err = (stderr or "").strip()
    out = (stdout or "").strip()
    if err:
        parts.append(f"stderr: {err}")
    if out:
        parts.append(f"stdout: {out}")
    parts.append(f"SQL: {sql}")
    return "\n".join(parts)


# Local D1 busy retry (SMOKE_TARGET=local only). `wrangler d1 execute --local`
# opens the sqlite file the running worker (Miniflare) holds, so under load it
# can fail with SQLITE_BUSY. Write safety (wrangler 4.92 / miniflare): the
# whole --command is one db.batch(), which the D1 object runs as one
# transactionSync, on a WAL database. A BUSY raised inside that transaction
# (wrangler's JSON error text names it) rolled the batch back, so it is safe
# to retry, read or write. A BUSY that shows up as workerd's "internal error"
# (SQLITE_BUSY on stderr only) was raised after the transaction ran, at
# getCurrentBookmark, and may follow a commit: only a read-only run is
# retried then. A deployed (remote) D1 is never retried.
_D1_BUSY_MARKERS = ("SQLITE_BUSY", "database is locked")
# Sleeps between attempts: 4.9 s in all, plus the CLI's own run time.
LOCAL_D1_BUSY_BACKOFF_S = (0.1, 0.2, 0.4, 0.8, 1.4, 2.0)


def d1_sql_is_read_only(sql: str) -> bool:
    """Every statement of `sql` is a SELECT (conservative: anything else,
    a WITH included, counts as a write)."""
    stmts = [s.strip() for s in sql.split(";") if s.strip()]
    return bool(stmts) and all(re.match(r"(?i)select\b", s) for s in stmts)


def _d1_busy_retryable(proc, sql: str) -> bool:
    out, err = proc.stdout or "", proc.stderr or ""
    if not any(m in out or m in err for m in _D1_BUSY_MARKERS):
        return False
    in_txn = any(m in out for m in _D1_BUSY_MARKERS) and "internal error" not in out
    return in_txn or d1_sql_is_read_only(sql)


def _default_d1_env_name() -> str:
    if is_local_target():
        return SMOKE_TARGET_LOCAL
    return os.environ.get("SMOKE_WRANGLER_ENV") or "dev"


@dataclass(frozen=True)
class DevD1:
    """Runs SQL against scheduler-dev via wrangler.

    Secret injection is external: launch the harness under
    `op run --env-file=… --` so CLOUDFLARE_API_TOKEN is already in wrangler's
    environment. Do NOT wrap wrangler in its own `op run` here. Never used
    against prod — the meeting harness guards D1_DATABASE_ID at startup."""
    repo_root: Path
    # wrangler environment whose `DB` binding to hit ([env.<env_name>] in
    # worker/wrangler.toml). Using the binding rather than a database name
    # means the same helper targets whichever smoke env's D1 is meant
    # (d1_for_db_id) — the D1_DATABASE_ID guard upstream still decides what
    # is allowed. Default from SMOKE_WRANGLER_ENV so every harness picks it up;
    # a non-smoke env (a leftover `trial`, a stray --wrangler-env) is refused
    # here, before any command is built (INF-02).
    # SMOKE_TARGET=local: env_name is "local" (the default there) and the
    # command is `--local --persist-to <state>`; any other env_name is refused,
    # so a local run can never build a --remote command. "local" is refused
    # on a live target.
    env_name: str = field(default_factory=lambda: _default_d1_env_name())
    # Per CLI call (subprocess.TimeoutExpired past it); None = no limit.
    timeout_s: float | None = None
    _target: Target | None = field(default=None, init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        if is_local_target():
            if self.env_name != SMOKE_TARGET_LOCAL:
                raise SystemExit(
                    f"REFUSING TO RUN: SMOKE_TARGET=local but a D1 for wrangler env "
                    f"{self.env_name!r} was asked for; a local run never sends SQL to a "
                    f"deployed D1."
                )
            target = resolve_target(None)
        else:
            if self.env_name == SMOKE_TARGET_LOCAL:
                raise SystemExit(
                    f"REFUSING TO RUN: a {SMOKE_TARGET_LOCAL!r} D1 needs SMOKE_TARGET=local."
                )
            _refuse_non_smoke_env(self.env_name)
            target = Target(self.env_name)
        object.__setattr__(self, "_target", target)

    def _cmd(self, sql: str) -> list[str]:
        assert self._target is not None
        return self._target.d1_cmd(sql)

    def _run(self, sql: str) -> dict:
        # H1: an exit-0 run that printed no JSON array is not "no rows" —
        # treating it as {"results": []} made every COUNT-to-zero check pass
        # without D1 ever answering. _run_all raises instead.
        parsed = self._run_all(sql)
        return parsed[0] if parsed else {"results": []}

    def _run_all(self, sql: str) -> list:
        """Every per-statement result object of one run (the whole array)."""
        cmd = self._cmd(sql)
        assert self._target is not None
        backoff = iter(LOCAL_D1_BUSY_BACKOFF_S if self._target.is_local else ())
        while True:
            proc = subprocess.run(
                cmd, cwd=str(self.repo_root / "worker"),
                capture_output=True, text=True, timeout=self.timeout_s,
            )
            if proc.returncode == 0 or not _d1_busy_retryable(proc, sql):
                break
            delay = next(backoff, None)
            if delay is None:
                break
            time.sleep(delay)
        if proc.returncode != 0:
            raise RuntimeError(
                _d1_error_message(proc.returncode, proc.stdout, proc.stderr, sql)
            )
        out = proc.stdout.strip()
        start = out.find("[")
        if start < 0:
            raise RuntimeError(
                f"wrangler d1 execute exited 0 but printed no JSON array; "
                f"stdout (first 300 chars): {out[:300]!r}\nSQL: {sql}"
            )
        parsed = json.loads(out[start:])
        if not isinstance(parsed, list):
            raise RuntimeError(f"wrangler d1 execute output is not a JSON array; SQL: {sql}")
        return parsed

    def query(self, sql: str) -> list[dict]:
        return self._run(sql).get("results", []) or []

    def execute(self, sql: str) -> None:
        self._run(sql)

    def execute_changes(self, sql: str) -> int:
        """Run a write and return D1's `meta.changes` (rows written). Raises
        when the output carries no integer `meta.changes`, so a cleanup that
        must delete N rows can assert N rather than assume it.

        Local (SMOKE_TARGET=local): `wrangler d1 execute --local` reports no
        `meta.changes`, so the write is followed by `SELECT changes()` in the
        same run (one sqlite connection) and the count is that row's."""
        assert self._target is not None
        if self._target.is_local:
            parsed = self._run_all(f"{sql}; SELECT changes() AS changes")
            rows = (parsed[1] or {}).get("results") if len(parsed) == 2 else None
            changes = (rows[0] or {}).get("changes") if isinstance(rows, list) and len(rows) == 1 else None
            if not isinstance(changes, int) or isinstance(changes, bool):
                raise RuntimeError(
                    f"local wrangler d1 execute gave no integer changes() count "
                    f"(got {changes!r}); SQL: {sql}"
                )
            return changes
        parsed = self._run_all(sql)
        if len(parsed) != 1:
            raise RuntimeError(
                f"execute_changes expects exactly one statement result, got "
                f"{len(parsed)} (no changes count is reported for a partial run); SQL: {sql}"
            )
        changes = ((parsed[0] or {}).get("meta") or {}).get("changes")
        if not isinstance(changes, int) or isinstance(changes, bool):
            raise RuntimeError(
                f"wrangler d1 execute output carries no integer meta.changes "
                f"(got {changes!r}); SQL: {sql}"
            )
        return changes


def d1_for_db_id(db_id: str, repo_root: Path) -> DevD1:
    """The DevD1 for whichever wrangler env owns `db_id` (smoke_wrangler_env):
    an explicit SMOKE_WRANGLER_ENV must be a smoke env that owns the db id
    (INF-02); otherwise the env that owns the db id (_WRANGLER_ENV_BY_DB_ID),
    anything else -> "dev". Shared by
    every harness that constructs a DevD1 from a D1_DATABASE_ID, so one smoke
    env's D1 is never silently mistaken for another's (D8/M2: reset-smoke-
    env.py's poll wipe and ms-smoke.py's step-5 done-category seeding both
    had this bug independently before routing through this one helper)."""
    return DevD1(repo_root=repo_root, env_name=smoke_wrangler_env(db_id))


def seed_business_hours(d1: DevD1, subject: str, start_hhmm: str, end_hhmm: str,
                        days: list[str] | None = None) -> None:
    """Set Mon–Fri business hours [start,end] for `subject` (= the user's email)."""
    body = json.dumps({
        "days": days or ["mon", "tue", "wed", "thu", "fri"],
        "start": start_hhmm, "end": end_hhmm,
    })
    d1.execute(
        f"INSERT OR REPLACE INTO config_business_hours (owner_subject, body) "
        f"VALUES ({sql_str(subject)}, {sql_str(body)})"
    )


def set_home_tz(d1: DevD1, subject: str, home_tz: str | None) -> None:
    val = "NULL" if home_tz is None else sql_str(home_tz)
    d1.execute(f"UPDATE users SET home_tz = {val} WHERE subject = {sql_str(subject)}")


def set_done_color_id(d1: DevD1, subject: str, done_color_id: str | None) -> None:
    """Per-user done-marking override (see runbook §I). For Microsoft-provider
    subjects this must be the exact Outlook category name (graph-event-mapping.ts
    OPTICAL_DONE_CATEGORY, "Optical Done") — the mapping module compares against
    that literal string regardless of what DONE_COLOR_ID/this column holds, so a
    numeric Google colorId here would leave MS done-marking permanently silent."""
    val = "NULL" if done_color_id is None else sql_str(done_color_id)
    d1.execute(f"UPDATE users SET done_color_id = {val} WHERE subject = {sql_str(subject)}")


def get_done_color_id(d1: DevD1, subject: str) -> str | None:
    """Read the current users.done_color_id for `subject` (None when unset, or
    when the row doesn't exist yet — same NULL-is-legitimate reading
    set_done_color_id uses). Companion to set_done_color_id: ms-smoke.py
    step 5 captures the prior value with this BEFORE seeding
    OPTICAL_DONE_CATEGORY, so its cleanup can restore exactly that value
    instead of unconditionally nulling the column, which was the root cause
    of the 2026-08-21 Microsoft L6/L7 done-marking outage (see
    internal design notes and runbook §O)."""
    rows = d1.query(f"SELECT done_color_id FROM users WHERE subject = {sql_str(subject)}")
    if not rows:
        return None
    return rows[0].get("done_color_id")


def clear_config(d1: DevD1, subject: str) -> None:
    for tbl in ("config_business_hours", "config_weights", "config_contexts"):
        d1.execute(f"DELETE FROM {tbl} WHERE owner_subject = {sql_str(subject)}")


# Delegated access (internal design notes §4.4): the
# request header naming whose calendar a /v1 call is for, and the response
# header every act-as response carries. Once an account is a delegate, every
# /v1 call must name its owner (its own address included), else 400
# owner_required; pass `on_behalf_of=` to SchedulerClient.request.
ON_BEHALF_OF_HEADER = "Optical-On-Behalf-Of"
ACTING_FOR_HEADER = "Optical-Acting-For"


@dataclass(frozen=True)
class Identity:
    """One authenticated scheduler user: the connected calendar/subject."""
    scheduler_url: str
    bearer: str
    refresh_token: str
    expected_email: str
    client_id: str = "smoke-cli"


class RefreshRejected(RuntimeError):
    """The scheduler's /oauth/token refused a refresh_token grant (4xx).

    In practice this means the identity's tokens were revoked out from under
    the shell that minted them — multiuser M7 offboards B (revoking B's
    bearer + refresh), a provider switch resets the subject, or the token
    simply aged past the refresh window. Nothing a harness can recover from:
    the fix is a re-mint. Carries the identity (never the token) so a
    preflight can turn it into a one-line "re-mint X" exit instead of an
    httpx traceback (seen live 2026-09-17: meeting-smoke ran after M7 with
    B's dead token and died in preflight on a raw HTTPStatusError)."""

    def __init__(self, expected_email: str, status: int, error: str):
        self.expected_email = expected_email
        self.status = status
        self.error = error
        super().__init__(
            f"refresh token rejected by /oauth/token for {expected_email}: {status} {error}"
        )


def refresh_rejected_message(exc: RefreshRejected, label: str, provider: str,
                             environ: Mapping[str, str] | None = None) -> str:
    """The one-line operator message every preflight prints for a
    RefreshRejected: which identity, why, and the exact re-mint command.
    Under SMOKE_TARGET=local that command is the headless --local one: a
    pasted live re-mint against a local worker is refused (no browser)."""
    local = ' --local --url "$SCHEDULER_URL"' if is_local_target(environ) else ""
    return (
        f"identity {label} ({exc.expected_email}): refresh token rejected by "
        f"/oauth/token ({exc.status} {exc.error}) — its tokens were revoked "
        f"(an M7 offboard rotates B's; a provider switch resets the subject). "
        f're-mint: eval "$(bin/mu-smoke-login.py {label} --provider {provider}{local})"'
    )


# The local worker (workerd's socket) and the fake close an idle keep-alive
# connection at 5 s, which is also httpx's default keepalive_expiry: a request
# sent ~5 s after the previous one can race the server's close and come back
# "Server disconnected without sending a response". Under SMOKE_TARGET=local
# every harness client drops idle connections well before that. Live clients
# keep httpx's default (card T6).
LOCAL_KEEPALIVE_EXPIRY_S = 2.0


def _keepalive_kwargs(environ: Mapping[str, str] | None = None) -> dict:
    if not is_local_target(environ):
        return {}
    return {"limits": httpx.Limits(keepalive_expiry=LOCAL_KEEPALIVE_EXPIRY_S)}


def http_client(*, timeout, environ: Mapping[str, str] | None = None, **kwargs) -> httpx.Client:
    """httpx.Client(timeout=..., **kwargs), with idle connections expired
    before the local servers close them under SMOKE_TARGET=local."""
    return httpx.Client(timeout=timeout, **_keepalive_kwargs(environ), **kwargs)


class SchedulerClient:
    """Wraps httpx.Client. Carries the OAuth bearer and refreshes it
    proactively when < 5 min to expiry, and on 401. A refresh the worker
    refuses (4xx) raises RefreshRejected, not httpx.HTTPStatusError."""

    def __init__(self, identity: Identity):
        self._id = identity
        self._bearer = identity.bearer
        self._refresh = identity.refresh_token
        self._expires_at: datetime | None = None
        self._client = http_client(
            timeout=httpx.Timeout(connect=10.0, read=120.0, write=10.0, pool=10.0),
        )

    @property
    def scheduler_url(self) -> str:
        return self._id.scheduler_url

    @property
    def bearer(self) -> str:
        """The bearer in use now (a refresh may have rotated it away from the
        Identity's). Never print it."""
        return self._bearer

    @property
    def refresh_token(self) -> str:
        """The refresh token in use now. Never print it."""
        return self._refresh

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h = {
            "Authorization": f"Bearer {self._bearer}",
            "Content-Type": "application/json",
        }
        if extra:
            h.update(extra)
        return h

    def _maybe_refresh_bearer(self) -> None:
        if self._expires_at is None:
            return
        if (self._expires_at - datetime.now(tz=timezone.utc)) > timedelta(minutes=5):
            return
        self._do_refresh()

    def _do_refresh(self) -> None:
        url = f"{self._id.scheduler_url}/oauth/token"
        r = self._client.post(
            url,
            data={
                "grant_type": "refresh_token",
                "refresh_token": self._refresh,
                "client_id": self._id.client_id,
            },
        )
        if 400 <= r.status_code < 500:
            try:
                error = str(r.json().get("error") or r.text[:120])
            except Exception:
                error = r.text[:120]
            raise RefreshRejected(self._id.expected_email, r.status_code, error)
        r.raise_for_status()
        body = r.json()
        self._bearer = body["access_token"]
        self._refresh = body.get("refresh_token", self._refresh)
        self._expires_at = datetime.now(tz=timezone.utc) + timedelta(
            seconds=int(body.get("expires_in", 3600))
        )

    def request(self, method: str, path: str, *, on_behalf_of: str | None = None,
                **kwargs) -> httpx.Response:
        """`on_behalf_of` names the owner the call is for (delegated access:
        the Optical-On-Behalf-Of header); None sends no header (the caller's
        own calendar, for an account that is nobody's delegate). Extra
        `headers` and the owner survive the 401 refresh-and-retry."""
        self._maybe_refresh_bearer()
        url = f"{self._id.scheduler_url}{path}"
        extra = dict(kwargs.pop("headers", None) or {})
        if on_behalf_of is not None:
            extra[ON_BEHALF_OF_HEADER] = on_behalf_of
        r = self._client.request(method, url, headers=self._headers(extra), **kwargs)
        if r.status_code == 401:
            self._do_refresh()
            r = self._client.request(method, url, headers=self._headers(extra), **kwargs)
        return r

    def close(self) -> None:
        self._client.close()


def preflight_whoami(sched: SchedulerClient, expected_email: str, provider: str, letter: str) -> None:
    """Shared preflight for every provider-aware harness (feed-smoke,
    booking-smoke, …): abort (SystemExit) if the identity or provider don't
    match what the caller thinks it minted — before the harness's first real
    call, so a wrong cast fails here rather than as a confusing Graph/Google
    401 deep inside the run. Closes `sched` before raising on failure; the
    caller remains responsible for closing it on the success path, same as
    every other _smoke_lib helper that doesn't own the client it's given.

    Extracted from bin/feed-smoke.py's original inline preflight (2026-09-17)
    so bin/booking-smoke.py's run_base_mode/run_decline_mode share the exact
    same check rather than a second, driftable copy."""
    try:
        r = sched.request("GET", "/v1/whoami")
    except RefreshRejected as e:
        sched.close()
        raise SystemExit(refresh_rejected_message(e, letter, provider)) from None
    if r.status_code != 200:
        sched.close()
        raise SystemExit(
            f"preflight GET /v1/whoami failed for {letter}: {r.status_code} {r.text[:300]}"
        )
    whoami_err, whoami_warning = check_whoami_body(safe_json_body(r), expected_email, provider, letter)
    if whoami_err:
        sched.close()
        raise SystemExit(f"preflight whoami check failed for {letter}: {whoami_err}")
    if whoami_warning:
        print(f"warning: {whoami_warning}", file=sys.stderr)


def post_resolve(sched: SchedulerClient, monday: date) -> tuple[int, dict]:
    body = {
        "window_start": f"{monday.isoformat()}T00:00",
        "window_end": f"{(monday + timedelta(days=7)).isoformat()}T00:00",
    }
    r = sched.request("POST", "/v1/resolve", json=body)
    try:
        return r.status_code, r.json()
    except ValueError:
        # Non-JSON body (e.g. 502 from Cloudflare with HTML, or empty 5xx).
        snippet = r.text[:200] if r.text else "<empty>"
        return r.status_code, {"_raw": snippet}


def post_commit(sched: SchedulerClient, plan_hash: str) -> tuple[int, dict]:
    """Commit a proposed plan to the calendar (creates/updates/deletes events).
    /v1/resolve only proposes; several harness levels need committed events so
    calendar-visible effects (chunk placement, orphan-deletion, write-back) are
    observable."""
    r = sched.request("POST", "/v1/commit", json={"plan_hash": plan_hash})
    try:
        return r.status_code, r.json()
    except ValueError:
        return r.status_code, {"_raw": r.text[:200] if r.text else "<empty>"}


class RawTokenRouteDisabled(SystemExit):
    """GET /v1/calendar-access-token answered 404: the target deployment has
    CALENDAR_RAW_TOKEN_ENABLED off, so the route doesn't exist there (worker
    answers 404 not_found before auth). Every provider client in this module
    needs that token, so no level can run: a SystemExit subclass ends the run
    with the message (no traceback) and isn't swallowed by a level's
    `except Exception`."""


RAW_TOKEN_PATH = "/v1/calendar-access-token"


def fetch_raw_provider_token(scheduler: "SchedulerClient", *, environ: Mapping[str, str] | None = None,
                             http_get=None, client: httpx.Client | None = None) -> str:
    """The caller's raw provider access token from the scheduler. A 404 means
    the route is switched off on that deployment (RawTokenRouteDisabled);
    any other error status raises httpx.HTTPStatusError as before.

    Harness change 13 (card T12): under SMOKE_TARGET=local only, when the
    launcher's vars say the route is off (the trial profile), the token
    comes from the fake's control plane instead (local_fake_provider_token).
    Every live target, and a local stack with the route on, is unchanged.
    `http_get` and `client` are test seams for that local path only."""
    if is_local_target(environ) and not local_raw_token_route_enabled(environ, http_get=http_get):
        return local_fake_provider_token(scheduler, environ=environ, client=client)
    r = scheduler.request("GET", RAW_TOKEN_PATH)
    if r.status_code == 404:
        raise RawTokenRouteDisabled(
            f"GET {RAW_TOKEN_PATH} answered 404: CALENDAR_RAW_TOKEN_ENABLED is not "
            f'"true" on this deployment, so the smoke harness cannot read or write the '
            f"calendar. Only the smoke deployments set it (worker/wrangler.toml); "
            f"check you are targeting a smoke env and that it was deployed with "
            f"the flag set."
        )
    r.raise_for_status()
    return r.json()["access_token"]


# --- Token source where the raw-token route is off (harness change 13, T12) --
# Local only. The trial profile runs [env.trial], whose
# CALENDAR_RAW_TOKEN_ENABLED="false" makes GET /v1/calendar-access-token a 404
# before auth, so the harness's own provider calls (reading a mailbox, moving
# an event) take a token from the fake instead, for the caller whoami names,
# through the cast's direct clients (worker/local/cast.json `direct_client`,
# exported by bin/local-smoke.py), never the worker's own client or grant.

class LocalTokenSourceError(RuntimeError):
    """The fake refused or didn't answer with a token."""


_LOCAL_ROUTE_STATE: dict[str, bool] = {}

_GOOGLE_SCOPE_PREFIX = "https://www.googleapis.com/auth/"  # a scope identifier prefix, never fetched
LOCAL_GOOGLE_TOKEN_SCOPES = ("openid", "email",
                             *(_GOOGLE_SCOPE_PREFIX + s for s in ("calendar", "gmail.readonly", "gmail.send")))
LOCAL_MICROSOFT_TOKEN_SCOPES = ("offline_access User.Read Calendars.ReadWrite Calendars.ReadWrite.Shared "
                                "Mail.ReadWrite Mail.Send")


def local_raw_token_route_enabled(environ: Mapping[str, str] | None = None, *, http_get=None) -> bool:
    """Whether the local worker serves GET /v1/calendar-access-token
    (CALENDAR_RAW_TOKEN_ENABLED exactly "true", as env.ts reads it), from the
    launcher's vars, read once per worker origin."""
    origin = local_worker_origin(environ)
    if origin not in _LOCAL_ROUTE_STATE:
        got = fetch_local_vars(origin, http_get=http_get or _http_get_json)
        _LOCAL_ROUTE_STATE[origin] = got.get("CALENDAR_RAW_TOKEN_ENABLED") == "true"
    return _LOCAL_ROUTE_STATE[origin]


def _token_client_var(environ: Mapping[str, str], name: str) -> str:
    v = (environ.get(name) or "").strip()
    if not v:
        raise SystemExit(f"REFUSING TO RUN: SMOKE_TARGET=local with the raw-token route off needs {name} "
                         f"(bin/local-smoke.py exports it from worker/local/cast.json).")
    return v


def _token_from(r: httpx.Response, what: str) -> str:
    try:
        body = r.json()
    except ValueError:
        body = {"_raw": r.text[:200]}
    tok = body.get("access_token") if isinstance(body, dict) else None
    if r.status_code != 200 or not isinstance(tok, str) or not tok:
        raise LocalTokenSourceError(f"{what} answered {r.status_code}: {body}")
    return tok


def local_fake_provider_token(scheduler: "SchedulerClient", *, environ: Mapping[str, str] | None = None,
                              client: httpx.Client | None = None) -> str:
    """A provider access token for the scheduler's caller, from the fake
    (local_fake_token_for, with the caller's address and provider from
    whoami). SMOKE_TARGET=local only."""
    env = _environ(environ)
    if not is_local_target(env):
        raise SystemExit("REFUSING TO RUN: the fake's token source is for SMOKE_TARGET=local only.")
    r = scheduler.request("GET", "/v1/whoami")
    who = safe_json_body(r)
    address, provider = who.get("email"), who.get("provider")
    if r.status_code != 200 or not isinstance(address, str) or not address:
        raise LocalTokenSourceError(f"whoami answered {r.status_code}: {who}")
    return local_fake_token_for(address, provider, environ=env, client=client)


def local_fake_token_for(address: str, provider: str | None, *, environ: Mapping[str, str] | None = None,
                         client: httpx.Client | None = None) -> str:
    """A provider access token for any account of the fake, by address:
    Google through its grant control route, Microsoft through a headless
    PKCE sign-in to the harness's public Entra app (the fake's Entra has no
    grant route). Needs no Optical account (many-accounts.py acts with a
    never-signed-in principal's own token). SMOKE_TARGET=local only."""
    env = _environ(environ)
    if not is_local_target(env):
        raise SystemExit("REFUSING TO RUN: the fake's token source is for SMOKE_TARGET=local only.")
    upstream = local_upstream_origin(env)
    own = client is None
    http = client or httpx.Client(timeout=30.0)
    try:
        if provider == "google":
            cid = _token_client_var(env, "SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID")
            res = http.post(f"{upstream}/__fake/google/oauth/grants", json={
                "address": address, "clientId": cid, "scopes": list(LOCAL_GOOGLE_TOKEN_SCOPES), "accessType": "online"})
            return _token_from(res, f"the fake's Google grant for {address}")
        if provider == "microsoft":
            cid = _token_client_var(env, "SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID")
            redirect = _token_client_var(env, "SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI")
            verifier = base64.urlsafe_b64encode(os.urandom(48)).rstrip(b"=").decode()
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
            state = base64.urlsafe_b64encode(os.urandom(12)).rstrip(b"=").decode()
            res = http.get(local_provider_url("https://login.microsoftonline.com/common/oauth2/v2.0/authorize", env), params={
                "client_id": cid, "redirect_uri": redirect, "response_type": "code",
                "scope": LOCAL_MICROSOFT_TOKEN_SCOPES, "state": state, "login_hint": address,
                "code_challenge": challenge, "code_challenge_method": "S256"}, follow_redirects=False)
            back = urlsplit(res.headers.get("location") or "")
            q = dict(parse_qsl(back.query))
            if res.status_code not in (302, 303) or f"{back.scheme}://{back.netloc}{back.path}" != redirect \
                    or q.get("state") != state or not q.get("code"):
                raise LocalTokenSourceError(
                    f"the fake's Entra sign-in for {address} ended at {res.status_code} "
                    f"{q.get('error') or ''} {q.get('error_description') or res.text[:200]}".rstrip())
            res = http.post(local_provider_url("https://login.microsoftonline.com/common/oauth2/v2.0/token", env), data={
                "grant_type": "authorization_code", "client_id": cid, "code": q["code"],
                "redirect_uri": redirect, "code_verifier": verifier, "scope": LOCAL_MICROSOFT_TOKEN_SCOPES})
            return _token_from(res, f"the fake's Entra token for {address}")
        raise LocalTokenSourceError(f"no fake token source for provider {provider!r} ({address})")
    finally:
        if own:
            http.close()


# --- Provider-traffic recorder (SMOKE_RECORD_DIR, card R1) -------------------
# With SMOKE_RECORD_DIR set, every exchange a provider client makes is written
# raw, one file per exchange in calendar-mocks' capture format
# (`calendar-mocks/exchange/v1`, its src/scrub/README.md), for its scrubber.
# Raw captures carry live tokens, addresses and titles: the directory must be
# outside every git work tree, is 0700, and every file is 0600. Only the
# provider clients below record; the worker's own API (`/v1/...`) never does.
# Unset or empty: provider_http_client builds the same httpx.Client as before.

CAPTURE_FORMAT = "calendar-mocks/exchange/v1"


def git_work_tree_containing(path: Path) -> Path | None:
    """The nearest ancestor of `path` (itself included) holding a `.git`
    directory or file (a linked worktree's), or None."""
    p = Path(os.path.realpath(path))
    for candidate in (p, *p.parents):
        if (candidate / ".git").exists():
            return candidate
    return None


def _record_dir(environ: Mapping[str, str]) -> Path | None:
    raw = environ.get("SMOKE_RECORD_DIR", "")
    if not raw:
        return None
    if is_local_target(environ):
        raise SystemExit(
            f"SMOKE_RECORD_DIR={raw} is set under SMOKE_TARGET=local: recording is for "
            "live targets only (a recording of the local fake would feed the fake's "
            "shape tests its own output). Unset SMOKE_RECORD_DIR for local runs.")
    # realpath, not abspath: a symlink (or symlinked parent) into a repo
    # must not pass the work-tree walk.
    d = Path(os.path.realpath(os.path.expanduser(raw)))
    repo = git_work_tree_containing(d)
    if repo is not None:
        raise SystemExit(
            f"SMOKE_RECORD_DIR={raw} is inside the git work tree {repo}: raw captures "
            "hold live tokens and must never be committable. Point it outside every "
            "repo (e.g. ~/optical-captures/<campaign>).")
    if d.exists():
        if not d.is_dir():
            raise SystemExit(f"SMOKE_RECORD_DIR={raw} exists and is not a directory")
        if d.stat().st_mode & 0o077:
            raise SystemExit(
                f"SMOKE_RECORD_DIR={raw} is readable by other users: chmod 700 it first")
    else:
        d.mkdir(parents=True, mode=0o700)
        os.chmod(d, 0o700)  # mkdir's mode is masked by the umask
    return d


def _is_worker_api(url: httpx.URL) -> bool:
    return url.path == "/v1" or url.path.startswith("/v1/")


def _capture_headers(headers: httpx.Headers, drop: frozenset[str] = frozenset()
                     ) -> dict[str, str | list[str]]:
    out: dict[str, str | list[str]] = {}
    for name, value in headers.multi_items():
        name = name.lower()
        if name in drop:
            continue
        if name in out:
            prev = out[name]
            out[name] = [*prev, value] if isinstance(prev, list) else [prev, value]
        else:
            out[name] = value
    return out


def _capture_body(data: bytes) -> dict | None:
    return {"text": data.decode("utf-8", errors="replace")} if data else None


# Form fields a capture never holds: a token-endpoint grant carries the live
# refresh token and client secret, and the recorder writes them to disk.
_REDACTED_FORM_FIELDS = frozenset({"refresh_token", "client_secret"})


def _capture_request_body(headers: httpx.Headers, data: bytes) -> dict | None:
    """The recorded request body: a form-encoded body keeps every key but
    records refresh_token and client_secret as REDACTED. The request sent
    upstream is not touched."""
    content_type = headers.get("content-type", "").split(";")[0].strip().lower()
    if data and content_type == "application/x-www-form-urlencoded":
        pairs = parse_qsl(data.decode("utf-8", errors="replace"), keep_blank_values=True)
        data = urlencode([(k, "REDACTED" if k in _REDACTED_FORM_FIELDS else v)
                          for k, v in pairs]).encode()
    return _capture_body(data)


# The response body is recorded decoded (content-encoding undone), so the
# headers describing the wire encoding no longer match it and are left out.
_DECODED_BODY_DROPS = frozenset({"content-encoding", "content-length"})


class RecordingTransport(httpx.BaseTransport):
    """Wraps a transport and writes each provider exchange to `directory`.
    Both bodies are buffered first (request.read(), response.read()), so a
    streamed body is captured whole and the caller still reads it normally.
    The response body is recorded decoded (content-encoding undone, so the
    content-encoding and content-length headers are dropped); an exchange that
    raises (timeout, transport error) is not recorded; non-UTF-8 bytes are
    replaced, since capture v1 has no binary body form."""

    def __init__(self, inner: httpx.BaseTransport, directory: Path):
        self._inner = inner
        self._dir = directory
        self._seq = 0

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if _is_worker_api(request.url):
            return self._inner.handle_request(request)
        request_body = request.read()
        response = self._inner.handle_request(request)
        response_body = response.read()
        self._write(request, request_body, response, response_body)
        return response

    def _write(self, request, request_body, response, response_body) -> None:
        self._seq += 1
        now = datetime.now(timezone.utc)
        record = {
            "format": CAPTURE_FORMAT,
            "seq": self._seq,
            "recorded_at": now.isoformat(),
            "request": {
                "method": request.method,
                "url": str(request.url),
                "headers": _capture_headers(request.headers),
                "body": _capture_request_body(request.headers, request_body),
            },
            "response": {
                "status": response.status_code,
                "headers": _capture_headers(response.headers, _DECODED_BODY_DROPS),
                "body": _capture_body(response_body),
            },
        }
        # Path order is capture order (the scrubber's contract), across
        # processes sharing one directory too: time first, then pid, then seq.
        name = f"{time.time_ns():020d}-{os.getpid()}-{self._seq:06d}.json"
        fd = os.open(self._dir / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(record, f, indent=2)

    def close(self) -> None:
        self._inner.close()


def provider_http_client(*, timeout: float = 30.0, transport: httpx.BaseTransport | None = None,
                         environ: Mapping[str, str] | None = None) -> httpx.Client:
    """The httpx.Client every provider client uses. With SMOKE_RECORD_DIR set
    its transport records each exchange (RecordingTransport); unset, it is
    exactly httpx.Client(timeout=timeout, transport=transport)."""
    directory = _record_dir(_environ(environ))
    if directory is None:
        return http_client(timeout=timeout, transport=transport, environ=environ)
    return httpx.Client(timeout=timeout,
                        transport=RecordingTransport(transport or httpx.HTTPTransport(), directory))


class TokenAuthedClient:
    """Base for HTTP clients that authenticate via a bearer token minted from
    the scheduler's /v1/calendar-access-token route (proactive cache, retried
    once on 401 with a forced refresh). Subclasses set self._scheduler and
    self._client in their own __init__ and call _authed() for outbound calls."""

    _scheduler: SchedulerClient
    _client: httpx.Client
    _token: str | None

    def _get_token(self, force_refresh: bool = False) -> str:
        if self._token and not force_refresh:
            return self._token
        self._token = fetch_raw_provider_token(self._scheduler)
        return self._token

    def _authed(self, method: str, url: str, **kwargs) -> httpx.Response:
        token = self._get_token()
        headers = kwargs.pop("headers", {}) or {}
        headers["Authorization"] = f"Bearer {token}"
        r = self._client.request(method, url, headers=headers, **kwargs)
        if r.status_code == 401:
            token = self._get_token(force_refresh=True)
            headers["Authorization"] = f"Bearer {token}"
            r = self._client.request(method, url, headers=headers, **kwargs)
        return r


class CalendarClient(TokenAuthedClient):
    """Talks directly to Google Calendar API using a token fetched from the
    scheduler's /v1/calendar-access-token (bearer-authenticated)."""

    BASE = provider_url("https://www.googleapis.com/calendar/v3")

    def __init__(self, scheduler: SchedulerClient, calendar_id: str = "primary"):
        self._scheduler = scheduler
        self._calendar_id = calendar_id
        self._token: str | None = None
        self._client = provider_http_client()

    def list_events(self, time_min: str, time_max: str) -> list[dict]:
        url = f"{self.BASE}/calendars/{self._calendar_id}/events"
        params = {
            "timeMin": time_min, "timeMax": time_max,
            "singleEvents": "true", "showDeleted": "false", "maxResults": "250",
        }
        events: list[dict] = []
        page_token: str | None = None
        while True:
            if page_token:
                params["pageToken"] = page_token
            r = self._authed("GET", url, params=params)
            r.raise_for_status()
            body = r.json()
            events.extend(body.get("items", []))
            page_token = body.get("nextPageToken")
            if not page_token:
                break
        return events

    def create_event(self, summary: str, start_iso: str, end_iso: str,
                     attendee_emails: list[str] | None = None,
                     send_updates: bool | None = None, private: bool = False) -> str:
        """Create an event, optionally with attendees (folds bin/meeting-
        smoke.py's former create_event_with_attendees in here — WP4).

        send_updates is a three-state flag (review fix #8, 2026-09-03):
        default None sends NO sendUpdates param at all — exactly the pre-
        WP4 behaviour every OTHER caller of this method already relies on
        (feed-smoke, poll-smoke, booking-smoke, regression-smoke, multiuser-
        smoke, reset-smoke-env), none of which know about this WP4-only
        kwarg and all of which need Google's own default (bookers/poll
        invitees ARE meant to receive invite email). Only an EXPLICIT
        send_updates=False maps to sendUpdates='none' (no invite email; the
        calendar entry is still registered on each attendee's calendar
        server-side, necessary for freeBusy to reflect it) — the shape
        bin/meeting-smoke.py passes explicitly, folding in the old always-
        quiet create_event_with_attendees helper. send_updates=True behaves
        the same as the None default (no param sent)."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/events"
        payload: dict = {
            "summary": summary,
            "start": {"dateTime": start_iso},
            "end": {"dateTime": end_iso},
        }
        if attendee_emails:
            payload["attendees"] = [{"email": e} for e in attendee_emails]
        if private:
            # bin/delegation-smoke.py, decision 37: a private event a delegate
            # sees only when the owner's sharing grants private access.
            payload["visibility"] = "private"
        params = {"sendUpdates": "none"} if send_updates is False else None
        r = self._authed("POST", url, params=params, json=payload)
        r.raise_for_status()
        return r.json()["id"]

    def move_event(self, event_id: str, start_iso: str, end_iso: str) -> None:
        """Re-time an existing event (PATCH start/end). This is what a user does
        when they hand-drag a scheduler chunk to a new slot; for a scheduler-owned
        chunk event it is the signal the webhook manual-move write-back keys on
        (the calendar start differs from the committed plan's recorded start)."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/events/{event_id}"
        r = self._authed("PATCH", url, json={
            "start": {"dateTime": start_iso},
            "end": {"dateTime": end_iso},
        })
        r.raise_for_status()

    def delete_event(self, event_id: str, send_updates: bool | None = None) -> None:
        """Delete an event. Same three-state send_updates contract as
        create_event (review fix #8): default None sends no sendUpdates
        param (Google's own default — the pre-WP4 behaviour every other
        caller of this method relies on, e.g. a booking-page cancellation
        the booker must actually be notified of); only explicit
        send_updates=False maps to sendUpdates='none' (folding in the old
        delete_event_quietly helper's always-quiet behaviour — what bin/
        meeting-smoke.py's harness-artifact cleanup passes explicitly)."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/events/{event_id}"
        params = {"sendUpdates": "none"} if send_updates is False else None
        r = self._authed("DELETE", url, params=params)
        if r.status_code not in (200, 204, 404, 410):
            r.raise_for_status()

    def recolor_event(self, event_id: str, color_id: str) -> None:
        """PATCH a Google event's colorId — the user-side done-marking gesture
        (DONE_COLOR_ID) or its reversal (the create colour)."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/events/{event_id}"
        r = self._authed("PATCH", url, json={"colorId": color_id})
        r.raise_for_status()

    def get_event_raw(self, event_id: str) -> dict:
        """Fetch the raw Google event resource for `event_id` on this
        calendar (WP4)."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/events/{event_id}"
        r = self._authed("GET", url)
        r.raise_for_status()
        return r.json()

    def get_event_icaluid(self, event_id: str) -> str:
        """The RFC 5545 iCalUID for `event_id`. Google's own event id happens
        to be shared verbatim across every attendee's calendar (unlike Graph,
        where each attendee's copy gets a DIFFERENT id), so Google callers
        rarely need this; it exists for interface parity with
        GraphCalendarClient.get_event_icaluid — rsvp_as_attendee (below) calls
        it uniformly so bin/meeting-smoke.py's level code never branches on
        provider itself (WP4)."""
        return self.get_event_raw(event_id)["iCalUID"]

    def attendee_responses(self, event_id: str) -> dict[str, str]:
        """{email.lower(): responseStatus} for every attendee on THIS
        calendar's copy of `event_id` — typically called on the organiser's
        copy, the one the worker's accepted-attendee mask reads. Generalised
        from bin/meeting-smoke.py's former wait_for_attendee_accept, which
        now polls this instead of a raw GET (WP4)."""
        ev = self.get_event_raw(event_id)
        return {
            (a.get("email") or "").lower(): a.get("responseStatus")
            for a in (ev.get("attendees") or [])
        }

    def query_freebusy(self, emails: list[str], time_min: str, time_max: str) -> dict:
        """Google freeBusy.query — moved here from bin/meeting-smoke.py's
        module-level query_freebusy (WP4) so provider-neutral callers
        (wait_for_busy_at, wait_for_visibility) can call `cal.query_freebusy(
        ...)` without knowing which provider `cal` is. Returns the
        `calendars` map: {email: {"busy":[...]} | {"errors":[...]}}."""
        url = f"{self.BASE}/freeBusy"
        r = self._authed("POST", url, json={
            "timeMin": time_min, "timeMax": time_max,
            "items": [{"id": e} for e in emails],
        })
        r.raise_for_status()
        return r.json().get("calendars", {}) or {}

    def rsvp(self, event_id: str, self_email: str, response: str,
             timeout: float = 30.0) -> None:
        """Method form of the module-level rsvp_invite (WP4) — exists so
        provider-neutral callers (rsvp_as_attendee, below) can call
        `attendee_cal.rsvp(...)` without knowing whether attendee_cal is
        Google or Graph. See rsvp_invite's docstring for the propagate-and-
        patch mechanics; unchanged here (kept as the single implementation —
        booking-smoke.py's decline mode still calls rsvp_invite directly with
        a duck-typed stand-in that has no `rsvp` method of its own)."""
        rsvp_invite(self, event_id, self_email, response, timeout=timeout)

    # --- ACL (free/busy sharing) management -------------------------------
    # These operate on the OWNER's own calendar (calendar_id="primary"), using
    # the owner's raw token. `grantee_email` is the account being granted/denied
    # visibility. Used only by bin/meeting-smoke.py to set topology in dev.

    def insert_acl(self, grantee_email: str, owner_label: str,
                   role: str = "freeBusyReader") -> None:
        """Grant `grantee_email` `role` on this (owner) calendar. Idempotent:
        a 409 / already-existing rule is treated as success. A 403 means the
        owner token lacks calendar.acls → raise AclScopeError."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/acl"
        r = self._authed("POST", url, json={
            "role": role,
            "scope": {"type": "user", "value": grantee_email},
        })
        if r.status_code in (200, 201, 409):
            return
        if r.status_code == 403:
            raise VisibilityError(
                f"owner {owner_label!r} cannot manage ACLs (calendar.acls scope "
                f"missing) — re-consent {owner_label} with calendar.acls on dev. "
                f"Google said: {r.text[:300]!r}"
            )
        r.raise_for_status()

    def delete_acl(self, grantee_email: str) -> None:
        """Remove the freeBusyReader rule for `grantee_email` on this calendar.
        404/410 (already absent) are treated as success."""
        rule_id = f"user:{grantee_email}"
        url = f"{self.BASE}/calendars/{self._calendar_id}/acl/{rule_id}"
        r = self._authed("DELETE", url)
        if r.status_code == 403:
            raise VisibilityError(
                "cannot manage ACLs (calendar.acls scope missing) — re-consent "
                f"the owner with calendar.acls on dev. Google said: {r.text[:300]!r}"
            )
        if r.status_code not in (200, 204, 404, 410):
            r.raise_for_status()

    def set_visibility(self, grantee_email: str, role: str, owner_label: str) -> None:
        """Provider-neutral entry point bin/meeting-smoke.py drives instead of
        insert_acl/delete_acl directly (WP4): role='none' revokes
        `grantee_email`'s access; any other value (e.g. 'freeBusyReader') grants
        that ACL role. Kept alongside insert_acl/delete_acl (not replacing them)
        since they carry the real per-grantee ACL semantics this method wraps."""
        if role == "none":
            self.delete_acl(grantee_email)
        else:
            self.insert_acl(grantee_email, owner_label, role=role)

    def snapshot_visibility(self):
        """No-op on Google (review fix #6, 2026-09-03): insert_acl/delete_acl
        only ever touch the one specific grantee rule a scenario itself adds,
        tracked separately by RunContext.acl_grants — 'restore' there is
        simply 'undo exactly what this run added', already correct without a
        baseline capture. Returns None (an opaque placeholder consumed only
        by restore_visibility, below); exists purely for interface parity
        with GraphCalendarClient.snapshot_visibility, so bin/meeting-smoke.py
        can call it on either provider without branching."""
        return None

    def restore_visibility(self, snapshot) -> None:
        """No-op on Google — see snapshot_visibility's docstring. Never makes
        a network call, so calling it with an unused snapshot is always safe."""
        return None

    def list_freebusy_grantees(self) -> list[str]:
        """Return the grantee emails of every freeBusyReader rule on this
        calendar. Used by the startup sweep to clear grants a crashed run left."""
        url = f"{self.BASE}/calendars/{self._calendar_id}/acl"
        r = self._authed("GET", url)
        r.raise_for_status()
        out: list[str] = []
        for rule in r.json().get("items", []) or []:
            if rule.get("role") != "freeBusyReader":
                continue
            scope = rule.get("scope") or {}
            if scope.get("type") == "user" and scope.get("value"):
                out.append(scope["value"])
        return out

    def close(self) -> None:
        self._client.close()


def set_self_response(attendees: list[dict], self_email: str, response: str) -> list[dict]:
    """Return a COPY of `attendees` with the entry matching `self_email`
    (case-insensitive) set to `responseStatus=response` (e.g. 'accepted',
    'declined', 'needsAction', 'tentative'). Other entries are preserved
    verbatim. Raises AssertionError if no entry matches.

    Generalised from bin/meeting-smoke.py's `set_self_accepted` (which is now
    a thin wrapper calling this with response='accepted') so bin/booking-
    smoke.py's decline mode can drive the same PATCH shape with
    response='declined'."""
    target = self_email.lower()
    out: list[dict] = []
    found = False
    for a in attendees:
        if (a.get("email") or "").lower() == target:
            out.append({**a, "responseStatus": response})
            found = True
        else:
            out.append(dict(a))
    if not found:
        raise AssertionError(
            f"set_self_response: no attendee entry for {self_email!r} in {attendees!r}"
        )
    return out


def rsvp_invite(
    attendee_cal: "CalendarClient", event_id: str, self_email: str, response: str,
    timeout: float = 30.0,
) -> None:
    """Have `attendee_cal`'s account RSVP `response` (e.g. 'accepted' or
    'declined') to the invite for `event_id`, on the ATTENDEE's own copy of
    the event.

    The invited copy of the event may take a moment to propagate onto the
    attendee's calendar, so we poll GET until it appears, then PATCH the
    attendees array with this account's responseStatus set to `response`
    (sendUpdates='none' — no Google email; the worker's own detection/
    notification paths are what callers are exercising, not Google's own
    RSVP-change mail).

    Generalised from bin/meeting-smoke.py's `accept_invite` (kept there as a
    thin wrapper for its existing call sites, response='accepted' pinned) so
    bin/booking-smoke.py's decline mode can reuse the same propagate-and-
    patch mechanics with response='declined'."""
    url = f"{attendee_cal.BASE}/calendars/{attendee_cal._calendar_id}/events/{event_id}"
    deadline = time.monotonic() + timeout
    last_status = None
    while time.monotonic() < deadline:
        g = attendee_cal._authed("GET", url)
        last_status = g.status_code
        if g.status_code == 200:
            attendees = g.json().get("attendees", []) or []
            patched = set_self_response(attendees, self_email, response)
            p = attendee_cal._authed(
                "PATCH", url, params={"sendUpdates": "none"}, json={"attendees": patched}
            )
            if p.status_code < 400:
                return
            # Google's rate limits come back as 403 rateLimitExceeded /
            # userRateLimitExceeded (or 429): retry with the GET. Any other
            # failure is final; keep Google's reason in the message.
            body = p.text or ""
            rate_limited = p.status_code == 429 or (
                p.status_code == 403 and "ateLimitExceeded" in body
            )
            if not rate_limited or time.monotonic() >= deadline:
                raise AssertionError(
                    f"rsvp_invite: PATCH {event_id} for {self_email} returned "
                    f"{p.status_code}: {body[:300]!r}"
                )
            time.sleep(5.0)
            continue
        # 404 = the invited copy hasn't propagated to this calendar yet; keep
        # polling. Any other error (403/5xx) is not going to clear by waiting —
        # fail fast with the body rather than burning the whole timeout.
        if g.status_code != 404:
            raise AssertionError(
                f"rsvp_invite: GET {event_id} for {self_email} returned "
                f"{g.status_code}: {g.text[:300]!r}"
            )
        time.sleep(2.0)
    raise AssertionError(
        f"rsvp_invite: event {event_id} never appeared on {self_email}'s calendar "
        f"within {timeout}s (last GET status {last_status})"
    )


def rsvp_as_attendee(
    organiser_cal, attendee_cal, event_id: str, self_email: str, response: str,
    timeout: float = 30.0,
) -> None:
    """Have `attendee_cal`'s account RSVP `response` to the invite for the
    event `organiser_cal` created as `event_id` — provider-neutral (WP4):
    Google reuses the organiser's event id verbatim across every attendee's
    calendar, so `event_id` already locates it there and attendee_cal.rsvp is
    called directly; Graph gives each attendee's copy a DIFFERENT id, so the
    correlating value is the event's iCalUId instead, resolved once via
    organiser_cal.get_event_icaluid(event_id). This is the one place that
    branches on provider so bin/meeting-smoke.py's level code never has to —
    the branch is forced by that underlying protocol difference, not by
    carelessness."""
    if isinstance(attendee_cal, GraphCalendarClient):
        ical_uid = organiser_cal.get_event_icaluid(event_id)
        attendee_cal.rsvp(ical_uid, self_email, response, timeout=timeout)
    else:
        attendee_cal.rsvp(event_id, self_email, response, timeout=timeout)


# =============================================================================
# Microsoft Graph calendar client — provider-agnostic harness surface
# =============================================================================
# bin/regression-smoke.py (and friends) read events in GOOGLE wire shape. To
# drive the same levels against a Microsoft-provider account this client talks
# to Graph and normalises every event into that shape, so level code never
# branches on provider. Constants mirror worker/src/providers/graph-event-
# mapping.ts — keep them in lock-step.

GRAPH_BASE = provider_url("https://graph.microsoft.com/v1.0")
SCHEDULER_PROPERTY_GUID = "7f9d5e6a-1b3c-4a8d-9e2f-6c5b4a3d2e1f"
OPTICAL_DONE_CATEGORY = "Optical Done"
# Private extended properties the worker stamps on events it owns.
# optical_poll_id: stamped by worker/src/polls/booking.ts on a poll's booked
# event — the harness needs it read back to confirm a Microsoft-organiser
# poll booked the right event (bin/poll-smoke.py's WP2 provider coverage).
# optical_deployment: the creating deployment's OAUTH_ISSUER origin
# (worker/src/providers/deployment-scope.ts); L7 checks it on a Microsoft run
# too. Absent on events from pre-stamp deployments.
# optical_booking: stamped by worker/src/booking/route.ts on a booking-page
# booking's event. optical_find: stamped by the meeting find's book
# (worker/src/handlers/meeting-find.ts). The full tuple mirrors the worker's
# expandOpticalProperties.
_GRAPH_PRIVATE_PROPS = (
    "scheduler_chunk_id", "optical_meeting_task_id", "optical_poll_id", "optical_deployment",
    "optical_booking", "optical_find",
)
_GRAPH_RESPONSE_MAP = {
    "accepted": "accepted", "declined": "declined",
    "tentativelyAccepted": "tentative", "organizer": "accepted",
    "none": "needsAction", "notResponded": "needsAction",
}


def graph_prop_id(name: str) -> str:
    """Graph singleValueExtendedProperties id for one of our named props."""
    return f"String {{{SCHEDULER_PROPERTY_GUID}}} Name {name}"


def _strip_graph_fraction(raw: str) -> str:
    """Strip Graph's optional fractional-seconds suffix (up to 7 digits),
    tolerating every shape Graph emits across its endpoints:

      "…T10:00:00.0000000"   bare fraction (normal calendar-event shape)
      "…T10:00:00.0000000Z"  fraction immediately before a trailing "Z"
                              (seen on getSchedule's scheduleItems — review
                              fix #9, 2026-09-03)
      "…T10:00:00Z"          no fraction, trailing "Z"
      "…T10:00:00"           no fraction, no "Z"

    A trailing "Z" is preserved if present; only the fraction is dropped.
    Shared by `_graph_instant` (calendar event start/end) and
    `graph_datetime_to_epoch` (Sent-mail timestamps) — before this factor-out
    each carried its own regex and only `_graph_instant`'s tolerated the
    fraction-before-Z shape, so a message with 7 fractional digits and no
    intervening Z-strip step could still fail to parse via the other call
    site."""
    return re.sub(r"\.\d+(Z)?$", r"\1", raw)


def _graph_instant(part: dict | None) -> str:
    """Graph `{dateTime, timeZone}` → fromisoformat-safe ISO string. Graph emits
    7 fractional digits ("…T09:00:00.0000000"), which Python 3.11's
    fromisoformat rejects; we request outlook.timezone="UTC" so the zone is
    always UTC and can be written as +00:00 (what the harness compares on).

    Fraction-stripping is handled by the shared `_strip_graph_fraction`
    (tolerant of the fraction appearing bare or immediately before a
    trailing "Z" — see its docstring); this then drops that Z too (it's
    re-added as +00:00 below)."""
    if not part or not part.get("dateTime"):
        return ""
    raw = str(part["dateTime"])
    raw = _strip_graph_fraction(raw)
    if raw.endswith("Z"):
        raw = raw[:-1]
    if part.get("timeZone", "UTC") != "UTC":
        # Not expected (we always Prefer UTC) — keep it honest rather than
        # silently mislabel the zone.
        raise ValueError(f"Graph returned non-UTC dateTime {part!r}; expected outlook.timezone=UTC")
    return raw + "+00:00"


def graph_datetime_to_epoch(value: str) -> int:
    """Parse a Graph UTC `dateTimeOffset` string (e.g. a message's
    sentDateTime) to unix epoch seconds. Graph emits up to 7 fractional
    digits ("…T09:00:00.0000000Z"), which Python 3.11's
    datetime.fromisoformat rejects outright — this strips them via the same
    shared `_strip_graph_fraction` helper `_graph_instant` uses for calendar
    event start/end (WP2 review finding 4: a naive
    fromisoformat(value.replace("Z", "+00:00")) silently dropped every
    message with fractional seconds). Raises ValueError on a value that
    still doesn't parse — the caller (bin/poll-smoke.py's GraphReader)
    decides whether to warn-and-skip or propagate, this function never
    swallows anything itself."""
    raw = _strip_graph_fraction(value)
    raw = raw.replace("Z", "+00:00")
    return int(datetime.fromisoformat(raw).timestamp())


def normalize_graph_event(g: dict) -> dict:
    """Graph event → Google-Calendar-shaped dict (the keys the harness reads).
    The raw Graph event rides along under `_graph` for provider-specific
    probes (e.g. ms-smoke's ext-prop gate)."""
    private: dict[str, str] = {}
    for p in g.get("singleValueExtendedProperties") or []:
        for name in _GRAPH_PRIVATE_PROPS:
            if p.get("id") == graph_prop_id(name) and isinstance(p.get("value"), str):
                private[name] = p["value"]
    attendees = []
    for a in g.get("attendees") or []:
        email = ((a.get("emailAddress") or {}).get("address") or "").lower()
        resp = ((a.get("status") or {}).get("response")) or "none"
        attendees.append({"email": email, "responseStatus": _GRAPH_RESPONSE_MAP.get(resp, "needsAction")})
    done = OPTICAL_DONE_CATEGORY in (g.get("categories") or [])
    return {
        "id": g.get("id"),
        "summary": g.get("subject") or "",
        "status": "cancelled" if g.get("isCancelled") else "confirmed",
        "start": {"dateTime": _graph_instant(g.get("start"))},
        "end": {"dateTime": _graph_instant(g.get("end"))},
        "colorId": OPTICAL_DONE_CATEGORY if done else None,
        "extendedProperties": {"private": private},
        "attendees": attendees,
        # location.displayName is the whole shape Graph gives back for what
        # createEvent wrote as `location: { displayName: event.location }`
        # (microsoft-calendar-provider.ts:242) — None when absent (WP2
        # review finding 9), mirroring Google's raw event dict, which simply
        # has no `location` key at all when unset (so .get("location") is
        # None there too) — level code (e.g. poll-smoke's EDIT-mode location
        # assertion) reads one key with one absent-value convention on both
        # providers.
        "location": (g.get("location") or {}).get("displayName") or None,
        "_graph": g,
    }


class GraphCalendarClient(TokenAuthedClient):
    """Microsoft Graph analogue of CalendarClient. Same verbs, same return
    shapes (see normalize_graph_event), token minted via the scheduler's
    /v1/calendar-access-token exactly like the Google client."""

    BASE = GRAPH_BASE
    _EXPAND = "singleValueExtendedProperties($filter=" + " or ".join(
        f"id eq '{graph_prop_id(n)}'" for n in _GRAPH_PRIVATE_PROPS) + ")"
    # IdType="ImmutableId": default Graph ids can change when an event moves
    # folders — worker/src/providers/microsoft-calendar-provider.ts's own
    # Graph client always sends this (see its PREFER constant); the harness
    # needs the same guarantee for the ids it records to keep resolving.
    _PREFER = 'IdType="ImmutableId", outlook.timezone="UTC"'

    def __init__(self, scheduler: SchedulerClient, user: str | None = None):
        """`user` points the client at another account's default calendar
        (`/users/{user}/...`, Calendars.ReadWrite.Shared) instead of the
        token holder's own (`/me/...`): bin/delegation-smoke.py reads and
        writes a principal's calendar with the delegate's raw token."""
        self._scheduler = scheduler
        self._token: str | None = None
        self._client = provider_http_client()
        self._root = "/me" if user is None else f"/users/{quote(user, safe='')}"

    def _authed(self, method: str, url: str, **kwargs) -> httpx.Response:
        """D8/M3: inject Prefer on EVERY request, not just the two GETs.
        create_event/move_event/set_categories/delete_event previously went
        out with no Prefer header at all, so create_event could return a
        MUTABLE Graph id while the harness (and the worker) compare against
        the IMMUTABLE one elsewhere — e.g. ms-smoke's find_meeting_task_id
        and its own event-sweep keep-set could never match an id it had
        just created."""
        headers = kwargs.pop("headers", {}) or {}
        headers.setdefault("Prefer", self._PREFER)
        return super()._authed(method, url, headers=headers, **kwargs)

    def list_events_raw(self, time_min: str, time_max: str) -> list[dict]:
        """calendarView over [time_min, time_max) — raw Graph events, expanded
        for the scheduler's private properties, all pages followed."""
        url: str | None = f"{self.BASE}{self._root}/calendarView"
        params: dict | None = {
            "startDateTime": time_min, "endDateTime": time_max,
            "$expand": self._EXPAND, "$top": "250",
        }
        out: list[dict] = []
        while url:
            r = self._authed("GET", url, params=params)
            r.raise_for_status()
            body = r.json()
            out.extend(body.get("value", []))
            url = body.get("@odata.nextLink")
            params = None  # nextLink is a complete absolute URL
        return out

    def list_events(self, time_min: str, time_max: str) -> list[dict]:
        return [normalize_graph_event(g) for g in self.list_events_raw(time_min, time_max)]

    def get_event_raw(self, event_id: str) -> dict:
        r = self._authed("GET", f"{self.BASE}{self._root}/events/{event_id}",
                         params={"$expand": self._EXPAND})
        r.raise_for_status()
        return r.json()

    def create_event(self, summary: str, start_iso: str, end_iso: str,
                     attendee_emails: list[str] | None = None,
                     send_updates: bool | None = None, private: bool = False) -> str:
        """`send_updates` is accepted for interface parity with
        CalendarClient.create_event's three-state contract (WP4, review fix
        #8) but is a documented no-op here:
        Graph has no sendUpdates=none equivalent — an event created with
        attendees always sends them an invitation email, regardless of this
        flag. Callers (bin/meeting-smoke.py) note this in their own
        docstrings under --provider microsoft."""
        payload: dict = {
            "subject": summary,
            "start": {"dateTime": start_iso, "timeZone": "UTC"},
            "end": {"dateTime": end_iso, "timeZone": "UTC"},
        }
        if attendee_emails:
            payload["attendees"] = [
                {"emailAddress": {"address": e}, "type": "required"} for e in attendee_emails
            ]
        if private:
            payload["sensitivity"] = "private"
        r = self._authed("POST", f"{self.BASE}{self._root}/events", json=payload)
        r.raise_for_status()
        return r.json()["id"]

    def move_event(self, event_id: str, start_iso: str, end_iso: str) -> None:
        r = self._authed("PATCH", f"{self.BASE}{self._root}/events/{event_id}", json={
            "start": {"dateTime": start_iso, "timeZone": "UTC"},
            "end": {"dateTime": end_iso, "timeZone": "UTC"},
        })
        r.raise_for_status()

    def set_categories(self, event_id: str, categories: list[str]) -> None:
        r = self._authed("PATCH", f"{self.BASE}{self._root}/events/{event_id}", json={"categories": categories})
        r.raise_for_status()

    def recolor_event(self, event_id: str, color_id: str) -> None:
        """Done-marking translation, mirroring graph-event-mapping.toGraphPatch:
        OPTICAL_DONE_CATEGORY sets the category, "" clears it. Any other value
        (a Google numeric colorId) has no Outlook meaning — the worker drops it
        silently, so the harness must refuse rather than pass vacuously."""
        if color_id == OPTICAL_DONE_CATEGORY:
            self.set_categories(event_id, [OPTICAL_DONE_CATEGORY])
        elif color_id == "":
            self.set_categories(event_id, [])
        else:
            raise ValueError(
                f"colorId {color_id!r} is meaningless on Graph; use "
                f"{OPTICAL_DONE_CATEGORY!r} (done) or '' (clear). Run the harness "
                f"with --provider microsoft so SMOKE_DONE_COLOR_ID defaults correctly."
            )

    def delete_event(self, event_id: str, send_updates: bool | None = None) -> None:
        """`send_updates` accepted for interface parity with CalendarClient.
        delete_event's three-state contract (WP4); a documented no-op on Graph."""
        r = self._authed("DELETE", f"{self.BASE}{self._root}/events/{event_id}")
        if r.status_code not in (200, 204, 404, 410):
            r.raise_for_status()

    def get_event_icaluid(self, event_id: str) -> str:
        """The event's iCalUId — the correlating identifier rsvp_as_attendee
        (above) resolves once on the organiser's copy so it can find the
        SAME event on an attendee's calendar, where Graph gives it a
        DIFFERENT `id` (WP4)."""
        return self.get_event_raw(event_id)["iCalUId"]

    def attendee_responses(self, event_id: str) -> dict[str, str]:
        """{email: responseStatus} for every attendee on this calendar's copy
        of `event_id`, via the existing Google-shaped normalisation (WP4)."""
        ev = normalize_graph_event(self.get_event_raw(event_id))
        return {a["email"]: a["responseStatus"] for a in ev["attendees"]}

    _RSVP_ACTION = {"accepted": "accept", "declined": "decline", "tentative": "tentativelyAccept"}

    def rsvp(self, ical_uid: str, self_email: str, response: str,
             timeout: float = 30.0) -> None:
        """Have this account RSVP `response` to the invite whose iCalUId is
        `ical_uid` (WP4). Graph's attendee copy has its OWN `id`, different
        from the organiser's — so, unlike Google, this cannot GET by the
        organiser's event id directly. Instead: poll `GET /me/events?$filter=
        iCalUId eq '<ical_uid>'` until the attendee's copy lands, then POST
        the accept/decline/tentativelyAccept action with sendResponse: true.

        Unlike Google's sendUpdates='none' PATCH (which changes RSVP state
        without generating any message), Graph's RSVP action call IS the
        response message — with sendResponse:false Graph applies no response
        at all, so the organiser's copy would keep status.response == "none"
        forever and wait_for_attendee_accept (and the worker's own
        identify.ts, which reads exactly that field to build the accepted-
        attendee free/busy mask) would never see "accepted" (review fix,
        2026-09-03). This means RSVP mail to the organiser is unavoidable on
        Graph under --provider microsoft — the same acceptable-for-smoke-
        mailboxes tradeoff as the unsuppressable invitation mail on
        create_event. `self_email` is accepted for interface parity with
        CalendarClient.rsvp (Graph resolves 'self' from the bearer, not from
        an email argument)."""
        action = self._RSVP_ACTION.get(response)
        if action is None:
            raise ValueError(
                f"unsupported RSVP response {response!r} on Graph; expected "
                f"one of {sorted(self._RSVP_ACTION)}"
            )
        # OData string literals escape an embedded single quote by doubling
        # it — review fix #10: an unescaped quote in ical_uid would both
        # break the $filter query and (worse) is an injection vector.
        escaped_uid = ical_uid.replace("'", "''")
        deadline = time.monotonic() + timeout
        event_id = None
        while time.monotonic() < deadline:
            r = self._authed("GET", f"{self.BASE}{self._root}/events",
                             params={"$filter": f"iCalUId eq '{escaped_uid}'"})
            r.raise_for_status()
            items = r.json().get("value", []) or []
            if items:
                event_id = items[0]["id"]
                break
            time.sleep(2.0)
        if event_id is None:
            raise AssertionError(
                f"rsvp: no event with iCalUId {ical_uid!r} found on "
                f"{self_email}'s calendar within {timeout}s"
            )
        p = self._authed("POST", f"{self.BASE}{self._root}/events/{event_id}/{action}",
                         json={"sendResponse": True})
        p.raise_for_status()

    # Review fix #4 (2026-09-03): Graph error codes that plausibly mean "this
    # mailbox cannot answer getSchedule" (personal/MSA mailboxes, or a
    # sharing/access denial) — the ONLY shapes this method launders into a
    # per-email `errors` entry rather than raising. This allowlist is a
    # best guess, NOT yet confirmed against a real MSA response — WP4.3's
    # live probe must confirm the actual code(s) Graph returns and this list
    # updated accordingly. Deliberately narrow: a broken/malformed harness
    # request must raise, not silently make every attendee look "invisible"
    # and let 2B/M2 pass for the wrong reason.
    _MSA_UNREADABLE_ERROR_CODES = {
        "ErrorAccessDenied", "MailboxNotEnabledForRESTAPI",
        "ErrorInvalidUser", "ErrorInvalidRecipients",
    }

    _THIRTY_MIN = timedelta(minutes=30)

    def _busy_from_availability_view(self, view: str, time_min: str, time_max: str) -> list[dict]:
        """Derive busy blocks from getSchedule's coarse `availabilityView`
        string, exactly mirroring worker/src/providers/microsoft-calendar-
        provider.ts's queryFreeBusyBatch fallback: one character per
        `availabilityViewInterval` (30 min, matching the request below);
        '0' free, '4' workingElsewhere (free), anything else busy. The
        view's slot 0 is anchored to a 30-min boundary from the UNIX epoch,
        not to time_min verbatim, so time_min is floored down to that
        boundary before indexing — otherwise a :15/:45 time_min shifts every
        reported slot by up to 30 minutes. The final slot is clamped to
        time_max so a short trailing slot isn't reported as spanning past
        the requested window."""
        win_start = datetime.fromisoformat(time_min.replace("Z", "+00:00"))
        win_end = datetime.fromisoformat(time_max.replace("Z", "+00:00"))
        epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
        floor_units = (win_start - epoch) // self._THIRTY_MIN
        floored_start = epoch + floor_units * self._THIRTY_MIN
        busy = []
        for i, ch in enumerate(view):
            if ch in ("0", "4"):
                continue
            slot_start = floored_start + i * self._THIRTY_MIN
            slot_end = min(slot_start + self._THIRTY_MIN, win_end)
            busy.append({
                "start": slot_start.isoformat(),
                "end": slot_end.isoformat(),
            })
        return busy

    def query_freebusy(self, emails: list[str], time_min: str, time_max: str) -> dict:
        """Graph's getSchedule, normalised to Google's freeBusy.query shape:
        {email: {"busy":[...]} | {"errors":[...]}} (WP4) — mirroring
        worker/src/providers/microsoft-calendar-provider.ts's
        queryFreeBusyBatch response handling field-for-field (review fix,
        2026-09-03), since the harness's own read of a scenario's free/busy
        topology needs to agree with what the worker itself would see during
        a real resolve:

          - results are matched to requested emails by `scheduleId`
            (casefold-compared), NOT by response list position — Graph does
            not guarantee response order matches request order;
          - an id absent from the response entirely -> errors:
            ["missing_in_response"];
          - a per-schedule `error` -> errors: [responseCode or message or
            "schedule_error"] (a STRING, not the raw error object);
          - a non-empty `scheduleItems` -> busy blocks from items whose
            status is NOT "free"/"workingElsewhere" (busy/tentative/oof all
            block, matching Google freebusy semantics — see
            isBusyGraphEvent's identical exclusion rule for calendar events);
          - an EMPTY `scheduleItems` with no `availabilityView` -> busy: []
            (Graph read the schedule and confirmed nothing — genuinely free,
            not unreadable);
          - no `scheduleItems` but a non-empty `availabilityView` ->
            _busy_from_availability_view (the coarse fallback Graph uses for
            availability-only sharing, cross-tenant, and personal mailboxes
            — exactly the cases the freeze-on-unknown policy needs
            surfaced);
          - neither field present at all -> errors: ["no_schedule_detail"].

        A getSchedule HTTP failure only degrades to `errors` for every
        requested email when the body carries a recognised personal-mailbox-
        shaped error code (_MSA_UNREADABLE_ERROR_CODES); anything else
        raises — see that constant's docstring for why."""
        r = self._authed("POST", f"{self.BASE}{self._root}/calendar/getSchedule", json={
            "schedules": list(emails),
            "startTime": {"dateTime": time_min, "timeZone": "UTC"},
            "endTime": {"dateTime": time_max, "timeZone": "UTC"},
            "availabilityViewInterval": 30,
        })
        if not r.is_success:
            code = ((safe_json_body(r) or {}).get("error") or {}).get("code")
            if code in self._MSA_UNREADABLE_ERROR_CODES:
                return {email: {"errors": [code]} for email in emails}
            r.raise_for_status()
        by_id = {}
        for s in r.json().get("value", []) or []:
            sid = s.get("scheduleId")
            if isinstance(sid, str):
                by_id[sid.casefold()] = s
        out: dict = {}
        for email in emails:
            s = by_id.get(email.casefold())
            if s is None:
                out[email] = {"errors": ["missing_in_response"]}
                continue
            err = s.get("error")
            # JS truthiness on an object differs from Python's on a dict: an
            # empty {} is truthy in JS (the worker's `else if (s.error)`
            # branch fires), but falsy in Python — check `is not None`
            # instead of bare truthiness so an empty error object still
            # takes this branch (and correctly falls through to the generic
            # "schedule_error" string).
            if err is not None:
                out[email] = {"errors": [err.get("responseCode") or err.get("message") or "schedule_error"]}
                continue
            items = s.get("scheduleItems")
            if items:
                busy = []
                for si in items:
                    if si.get("status") in ("free", "workingElsewhere"):
                        continue
                    start, end = si.get("start"), si.get("end")
                    if not (start or {}).get("dateTime") or not (end or {}).get("dateTime"):
                        continue
                    busy.append({"start": _graph_instant(start), "end": _graph_instant(end)})
                out[email] = {"busy": busy}
                continue
            view = s.get("availabilityView")
            if view:
                out[email] = {"busy": self._busy_from_availability_view(view, time_min, time_max)}
                continue
            if "scheduleItems" in s:
                out[email] = {"busy": []}
                continue
            out[email] = {"errors": ["no_schedule_detail"]}
        return out

    _ORG_DEFAULT_PERMISSION_NAME = "My Organization"

    def _find_org_default_permission(self) -> dict | None:
        """The tenant's organisation-default sharing entry in this account's
        calendarPermissions — WP4's visibility topology analogue to Google's
        per-grantee ACL, since Graph has no per-grantee equivalent.

        Matched STRUCTURALLY (review fix #5, 2026-09-03), not by the
        localised display name: `isInsideOrganization is True` AND (no
        `emailAddress.address` OR `isRemovable is False`) — a tenant can
        localise "My Organization" to another language, so relying on that
        exact English string would silently find nothing there. The English
        name is used only as a TIEBREAKER among multiple structural matches
        (unexpected, but possible), never as the primary signal. None if no
        entry matches structurally at all."""
        r = self._authed("GET", f"{self.BASE}{self._root}/calendar/calendarPermissions")
        if r.status_code == 403:
            raise VisibilityError(
                f"cannot read calendar permissions (scope missing): {r.text[:300]!r}"
            )
        r.raise_for_status()
        structural = []
        for entry in r.json().get("value", []) or []:
            if entry.get("isInsideOrganization") is not True:
                continue
            addr = entry.get("emailAddress") or {}
            if addr.get("address") and entry.get("isRemovable") is not False:
                continue
            structural.append(entry)
        if not structural:
            return None
        if len(structural) == 1:
            return structural[0]
        named = [
            e for e in structural
            if (e.get("emailAddress") or {}).get("name") == self._ORG_DEFAULT_PERMISSION_NAME
        ]
        return named[0] if named else structural[0]

    def _patch_org_default_role(self, raw_role: str, owner_label: str) -> None:
        """PATCH the org-default calendarPermissions entry to EXACTLY
        `raw_role` (a real Graph calendarRoleType string). Shared by
        set_visibility (which only ever passes "none" or "freeBusyRead" —
        the two states scenarios need) and restore_visibility (which passes
        back whatever exact role snapshot_visibility captured, e.g.
        "limitedRead" — review fix #6)."""
        entry = self._find_org_default_permission()
        if entry is None:
            raise VisibilityError(
                f"owner {owner_label!r} has no organisation-default "
                f"permission entry on their calendar — cannot model "
                f"visibility on Graph"
            )
        r = self._authed(
            "PATCH", f"{self.BASE}{self._root}/calendar/calendarPermissions/{entry['id']}",
            json={"role": raw_role},
        )
        if r.status_code == 403:
            raise VisibilityError(
                f"owner {owner_label!r} cannot manage calendar permissions "
                f"(scope missing): {r.text[:300]!r}"
            )
        r.raise_for_status()

    def set_visibility(self, grantee_email: str, role: str, owner_label: str) -> None:
        """Graph analogue of CalendarClient.set_visibility (WP4). There is no
        per-grantee ACL on Graph the way Google's ACL API has one — a
        tenant's calendar sharing is controlled by the ORGANISATION-DEFAULT
        permission entry, so `grantee_email` is accepted for interface parity
        but IGNORED: the change is org-wide, affecting every tenant member's
        visibility of this account's calendar at once, not just
        grantee_email's (see runbook §J's Microsoft accounts subsection).
        role: "none" maps to Graph's "none"; any other value (e.g.
        "freeBusyReader", matching the Google role name) maps to Graph's
        "freeBusyRead". For restoring a tenant's true original role exactly
        (which may be neither of those two), see restore_visibility."""
        graph_role = "none" if role == "none" else "freeBusyRead"
        self._patch_org_default_role(graph_role, owner_label)

    def get_visibility_role(self) -> str:
        """The org-default permission's CURRENT raw role string (e.g.
        "freeBusyRead", "limitedRead", "none"), or "none" if no org-default
        entry exists at all — matches list_freebusy_grantees' none-role
        reading (review fix #6)."""
        entry = self._find_org_default_permission()
        if entry is None:
            return "none"
        return entry.get("role") or "none"

    def snapshot_visibility(self) -> str:
        """Capture the CURRENT org-default role, for restore_visibility to
        put back later (review fix #6). Graph's visibility is a single
        shared field per owner, not an additive per-grantee ACL rule the way
        Google's is — a startup sweep or teardown that just sets it to
        "none" would otherwise permanently narrow the tenant's real sharing
        default. bin/meeting-smoke.py calls this ONCE per owner, before
        anything in a run touches visibility at all (including its own
        startup sweep)."""
        return self.get_visibility_role()

    def restore_visibility(self, snapshot: str | None) -> None:
        """PATCH the org-default entry back to the EXACT raw role
        snapshot_visibility captured — unlike set_visibility (which only
        distinguishes "none" from "freeBusyRead", the two states scenarios
        need), this restores whatever the tenant's true original role was
        (e.g. "limitedRead"), so a scenario run never permanently coarsens a
        tenant's real sharing default (review fix #6). snapshot=None (never
        produced by snapshot_visibility, but accepted for interface parity
        with CalendarClient.restore_visibility) is a no-op."""
        if snapshot is None:
            return
        self._patch_org_default_role(snapshot, "restore")

    def list_freebusy_grantees(self) -> list[str]:
        """Graph analogue of CalendarClient.list_freebusy_grantees (WP4): a
        single sentinel "<org-default>" when the organisation-default
        permission is anything other than "none" (i.e. visible to the whole
        tenant), else an empty list. There is no per-grantee list on Graph —
        see set_visibility's docstring."""
        entry = self._find_org_default_permission()
        if entry is None or entry.get("role") == "none":
            return []
        return ["<org-default>"]

    def close(self) -> None:
        self._client.close()


PROVIDERS = ("google", "microsoft")


# How long a free/busy sharing change (grant or revoke) may take to show in
# the viewer's freebusy read. Google applies an ACL change within ~2 min.
# Exchange applies a Graph org-default calendarPermissions PATCH to
# getSchedule much more slowly: live 2026-11-16 a grant still read error 5037
# and a revoke still read visible after 120 s (meeting-smoke 2C/2D/2E,
# meeting-find S1). Shared by meeting-smoke's wait_for_visibility and
# meeting-find-smoke's ensure_shared. Runbook §J, §U.
SHARING_PROPAGATION_TIMEOUT_S = {"google": 120.0, "microsoft": 600.0}
SHARING_POLL_INTERVAL_S = {"google": 5.0, "microsoft": 10.0}
SHARING_PROGRESS_EVERY_S = 60.0


def _per_provider(table: dict[str, float], provider: str) -> float:
    try:
        return table[provider]
    except KeyError:
        raise ValueError(f"unknown provider {provider!r} (expected one of {PROVIDERS})") from None


def sharing_propagation_timeout(provider: str) -> float:
    """Seconds to wait for a free/busy share change to propagate on `provider`."""
    return _per_provider(SHARING_PROPAGATION_TIMEOUT_S, provider)


def sharing_poll_interval(provider: str) -> float:
    """Seconds between freebusy reads while waiting on a share change."""
    return _per_provider(SHARING_POLL_INTERVAL_S, provider)


def poll_sharing(check: Callable[[], bool], *, timeout: float, interval: float, what: str,
                 clock: Callable[[], float] = time.monotonic,
                 sleep: Callable[[float], None] = time.sleep,
                 out=None, progress_every: float = SHARING_PROGRESS_EVERY_S) -> bool:
    """Call `check` every `interval` s until it returns True (-> True) or
    `timeout` s pass (-> False); always checks at least once. Prints a
    "still waiting" line to stderr at most once per `progress_every` s, so a
    10-minute Exchange wait shows it is alive without a line per poll."""
    out = out if out is not None else sys.stderr
    start = clock()
    next_note = start + progress_every
    while True:
        if check():
            return True
        now = clock()
        if now - start >= timeout:
            return False
        if now >= next_note:
            print(f"  still waiting for {what} ({now - start:.0f}s/{timeout:.0f}s)", file=out, flush=True)
            next_note = now + progress_every
        sleep(max(0.0, min(interval, timeout - (now - start))))


def sharing_propagation_hint(provider: str, owner_label: str, visible: bool = True) -> str:
    """What to check when `owner_label`'s free/busy share change never
    propagated: a grant (`visible=True`) or a revoke (`visible=False`)."""
    if not visible:
        if provider == "microsoft":
            return (
                f"the Graph PATCH of {owner_label}'s 'My Organization' calendarPermissions entry to "
                f"none succeeded, so this is Exchange propagation: it can take longer than the "
                f"{sharing_propagation_timeout('microsoft'):.0f}s budget. Check in Outlook that "
                f"{owner_label}'s calendar shares nothing with 'My Organization' (none / not shared), "
                f"then re-run"
            )
        return (f"the freeBusyReader rule was deleted; check {owner_label}'s calendar sharing has no "
                f"other rule (a domain or public share) still exposing free/busy, then re-run")
    if provider == "microsoft":
        return (
            f"the Graph PATCH of {owner_label}'s 'My Organization' calendarPermissions entry succeeded "
            f"(a missing Calendars.ReadWrite consent on {owner_label}'s grant would have 403'd as "
            f"VisibilityError), so this is Exchange propagation: it can take longer than the "
            f"{sharing_propagation_timeout('microsoft'):.0f}s budget. Check in Outlook that "
            f"{owner_label}'s calendar shares 'My Organization' at free/busy or more, that both "
            f"mailboxes are in the same tenant, then re-run"
        )
    return (f"if Google refused the ACL write, re-consent {owner_label} with calendar.acls on dev "
            f"and re-run")


@dataclass(frozen=True)
class DirectGoogleCredential:
    """A Google refresh token minted OUTSIDE Optical (bin/google-direct-login.py)
    for an account with no Optical account on the target (meeting-find's
    calendar-only C), plus the Desktop OAuth client it was minted with. From
    the environment only; never printed."""
    refresh_token: str = field(repr=False)
    client_id: str
    client_secret: str = field(repr=False)


class DirectGoogleCalendarClient(CalendarClient):
    """CalendarClient whose token comes from Google's own token endpoint
    (refresh grant on a DirectGoogleCredential) instead of the scheduler's
    raw-token route. Scope is calendar.acls only: insert_acl/delete_acl/
    set_visibility are the verbs it is for."""

    TOKEN_URL = provider_url("https://oauth2.googleapis.com/token")

    def __init__(self, cred: DirectGoogleCredential, calendar_id: str = "primary",
                 transport: httpx.BaseTransport | None = None):
        self._cred = cred
        self._calendar_id = calendar_id
        self._token: str | None = None
        self._client = provider_http_client(transport=transport)

    def _get_token(self, force_refresh: bool = False) -> str:
        if self._token and not force_refresh:
            return self._token
        r = self._client.post(self.TOKEN_URL, data={
            "grant_type": "refresh_token", "refresh_token": self._cred.refresh_token,
            "client_id": self._cred.client_id, "client_secret": self._cred.client_secret,
        })
        if 400 <= r.status_code < 500:
            # Locally the sign-in is headless and needs no op-injected client
            # (a live one against the local stack is refused).
            login = ("uv run bin/google-direct-login.py C --local" if is_local_target()
                     else "op run --env-file=.env -- uv run bin/google-direct-login.py C")
            raise SystemExit(
                f"Google refused the direct refresh token ({r.status_code} {r.text[:120]!r}): "
                f"sign in again with `eval \"$({login})\"`"
            )
        r.raise_for_status()
        self._token = r.json()["access_token"]
        return self._token


def make_calendar_client(scheduler: SchedulerClient, provider: str):
    """CalendarClient (Google) or GraphCalendarClient (Microsoft) — the two
    share every verb the harnesses use."""
    if provider == "google":
        return CalendarClient(scheduler)
    if provider == "microsoft":
        return GraphCalendarClient(scheduler)
    raise ValueError(f"unknown calendar provider {provider!r}; expected one of {PROVIDERS}")


@dataclass(frozen=True)
class DoneMarking:
    """The two calendar-side sentinels the worker's done-marking understands,
    for one provider — the single source of truth every harness level reads.

      done    what a user paints a chunk event to mark its task done
              (Google: colorId DONE_COLOR_ID "11"; Microsoft: the
              "Optical Done" Outlook category)
      undone  what un-painting it back to looks like, i.e. the state the
              worker writes on commit (Google: create colour "5";
              Microsoft: no category — "" means clear)

    SMOKE_DONE_COLOR_ID overrides `done` for a differently-configured
    instance; it must never equal `undone` or detection is a no-op."""
    done: str
    undone: str

    @classmethod
    def for_provider(cls, provider: str) -> "DoneMarking":
        if provider == "google":
            base = cls(done="11", undone="5")
        elif provider == "microsoft":
            base = cls(done=OPTICAL_DONE_CATEGORY, undone="")
        else:
            raise ValueError(f"unknown calendar provider {provider!r}; expected one of {PROVIDERS}")
        override = os.environ.get("SMOKE_DONE_COLOR_ID")
        if not override:
            # An empty (or unset) env var reads as unset here — "" can never
            # reach the microsoft guard below, since it's excluded by this
            # check first (D8/m4: it used to also appear in that guard's
            # "valid" tuple, which was dead code).
            return base
        if provider == "microsoft" and override != OPTICAL_DONE_CATEGORY:
            # A Google colorId (e.g. "11") left over from a prior run is
            # meaningless on Graph — GraphCalendarClient.recolor_event would
            # otherwise raise a confusing ValueError far from the real cause.
            # Ignore it and warn, rather than letting it silently break a
            # later --provider microsoft run.
            print(
                f"warning: SMOKE_DONE_COLOR_ID={override!r} is not a valid "
                f"Microsoft done marker ({OPTICAL_DONE_CATEGORY!r}); ignoring it",
                file=sys.stderr,
            )
            return base
        return cls(done=override, undone=base.undone)


class GmailClient:
    """Talks directly to the Gmail API using a token fetched from the
    scheduler's /v1/calendar-access-token (bearer-authenticated) — same
    raw-token + 401-refresh pattern as CalendarClient. Requires the
    organiser's token to carry gmail.readonly (GOOGLE_GMAIL_READ_SCOPE_ENABLED,
    dev only — see google-identity-provider.ts). Used by bin/poll-smoke.py to
    read the organiser's Sent mail for per-invitee poll links instead of an
    operator pasting them in."""

    BASE = provider_url("https://gmail.googleapis.com/gmail/v1/users/me")

    def __init__(self, scheduler: SchedulerClient):
        self._scheduler = scheduler
        self._token: str | None = None
        self._client = provider_http_client()

    def _get_token(self, force_refresh: bool = False) -> str:
        if self._token and not force_refresh:
            return self._token
        self._token = fetch_raw_provider_token(self._scheduler)
        return self._token

    def _authed(self, method: str, url: str, **kwargs) -> httpx.Response:
        token = self._get_token()
        headers = kwargs.pop("headers", {})
        headers["Authorization"] = f"Bearer {token}"
        r = self._client.request(method, url, headers=headers, **kwargs)
        if r.status_code == 401:
            token = self._get_token(force_refresh=True)
            headers["Authorization"] = f"Bearer {token}"
            r = self._client.request(method, url, headers=headers, **kwargs)
        return r

    def list_messages(self, q: str) -> list[dict]:
        """Returns the raw {id, threadId} stubs from users.messages.list —
        call get_message for each to fetch the full payload (list does not
        include the body). Raises MailScopeError on 403 (gmail.readonly
        missing from the organiser's token)."""
        url = f"{self.BASE}/messages"
        r = self._authed("GET", url, params={"q": q})
        if r.status_code == 403:
            raise MailScopeError(f"gmail.readonly scope missing: {r.text[:300]!r}")
        r.raise_for_status()
        return r.json().get("messages", []) or []

    def get_message(self, message_id: str, format: str = "full") -> dict:
        """Fetch one message's full payload (headers + multipart body tree).
        Raises MailScopeError on 403."""
        url = f"{self.BASE}/messages/{message_id}"
        r = self._authed("GET", url, params={"format": format})
        if r.status_code == 403:
            raise MailScopeError(f"gmail.readonly scope missing: {r.text[:300]!r}")
        r.raise_for_status()
        return r.json()

    def close(self) -> None:
        self._client.close()


class GraphMailClient(TokenAuthedClient):
    """Microsoft Graph analogue of GmailClient — reads the organiser's Sent
    Items instead of the Gmail API, for the same purpose: bin/poll-smoke.py's
    mailbox-first token relay on a Microsoft organiser (--provider
    microsoft). Requires the organiser's token to carry Mail.Read
    (MICROSOFT_MAIL_READ_SCOPE_ENABLED — see microsoft-identity-provider.ts).

    Unlike GmailClient's two-step list+get, Graph returns the full message
    (including body, given the right $select) in one page of results, so
    there is a single read method rather than a stub-list/full-get split.

    Subject-prefix ("[pollsmoke]") and to-recipient matching are deliberately
    NOT done here: Graph rejects a request that filters and sorts on
    DIFFERENT properties, so this filters (and sorts, WP2 review finding 2 —
    $orderby on the SAME property as $filter, sentDateTime, IS allowed) only
    on sentDateTime server-side and leaves the rest to the caller
    (bin/poll-smoke.py's GraphReader, WP2.3) — the same division GmailClient
    already has with its caller doing the subject/recipient match over
    decoded bodies.

    Deliberately requests NO `Prefer: outlook.body-content-type="text"`
    (WP2 review finding 1): the worker's poll emails go out HTML-only
    (MicrosoftGraphNotificationProvider.sendMail sends contentType: "HTML"
    with no plaintext alternative) with the poll link living only inside a
    `ctaButton`'s `<a href="…">` (worker/src/polls/emails.ts). Forcing
    Exchange to convert that to text either drops the href outright or
    line-wraps the ~320-char URL at whitespace, truncating the token —
    either way find_poll_link's regex would never see a live link.
    Requesting the native (HTML) body and matching the raw markup is what
    actually works; see GraphReader in bin/poll-smoke.py."""

    BASE = GRAPH_BASE
    _SELECT = "id,subject,sentDateTime,from,toRecipients,body"
    _PAGE_SIZE = "50"

    def __init__(self, scheduler: SchedulerClient):
        self._scheduler = scheduler
        self._token: str | None = None
        self._client = provider_http_client()

    def list_sent_since(self, not_before_epoch: int) -> list[dict]:
        """Raw Graph message resources from Sent Items with
        sentDateTime >= not_before_epoch (unix seconds), newest first
        ($orderby sentDateTime desc), all pages followed via @odata.nextLink.
        Raises MailScopeError on 403 (Mail.Read missing from the organiser's
        token)."""
        iso = datetime.fromtimestamp(not_before_epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        url: str | None = f"{self.BASE}/me/mailFolders/sentitems/messages"
        params: dict | None = {
            "$filter": f"sentDateTime ge {iso}",
            "$orderby": "sentDateTime desc",
            "$select": self._SELECT,
            "$top": self._PAGE_SIZE,
        }
        out: list[dict] = []
        while url:
            r = self._authed("GET", url, params=params)
            if r.status_code == 403:
                raise MailScopeError(f"Mail.Read scope missing: {r.text[:300]!r}")
            r.raise_for_status()
            body = r.json()
            out.extend(body.get("value", []) or [])
            url = body.get("@odata.nextLink")
            params = None  # nextLink is a complete absolute URL, same as GraphCalendarClient
        return out

    def close(self) -> None:
        self._client.close()


# =============================================================================
# Re-mint: bin/mu-smoke-login.py does the browser sign-in and its own whoami
# check; its stdout (the exports) is captured, never printed or stored
# =============================================================================


MU_LOGIN = Path(__file__).resolve().parent / "mu-smoke-login.py"


class RemintFailed(RuntimeError):
    pass


def remint_argv(url: str, provider: str, a_email: str, b_email: str, client_id: str,
                environ: Mapping[str, str] | None = None) -> list[str]:
    """Under SMOKE_TARGET=local the sign-in is headless (mu-smoke-login
    --local: the fake IdP signs B in by its email); live it's the browser."""
    argv = [str(MU_LOGIN), "B", "--url", url, "--provider", provider,
            "--email-a", a_email, "--email-b", b_email, "--no-config"]
    if client_id != "smoke-cli":
        argv += ["--client-id", client_id]
    # SMOKE_TARGET=local, or a loopback URL even without it: a re-mint
    # against a local worker is never a browser (2026-11-18 incident).
    if is_local_target(environ) or is_loopback_host(urlsplit(url).hostname):
        argv.append("--local")
    return argv


def parse_login_exports(stdout: str, letter: str, provider: str) -> tuple[str, str]:
    prefix = "MS_" if provider == "microsoft" else ""
    found: dict[str, str] = {}
    for line in stdout.splitlines():
        for suffix in ("BEARER", "REFRESH"):
            head = f"export {prefix}{letter}_{suffix}="
            if line.startswith(head):
                found[suffix] = line[len(head):]
    if not found.get("BEARER") or not found.get("REFRESH"):
        raise ValueError(f"mu-smoke-login printed no {prefix}{letter}_BEARER/_REFRESH pair")
    return found["BEARER"], found["REFRESH"]


def default_remint(url: str, provider: str, a_email: str, b_email: str, client_id: str,
                   run=subprocess.run) -> tuple[str, str]:
    proc = run(remint_argv(url, provider, a_email, b_email, client_id),
               stdout=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        raise RemintFailed(f"mu-smoke-login exited {proc.returncode}")
    try:
        return parse_login_exports(proc.stdout, "B", provider)
    except ValueError as e:
        raise RemintFailed(str(e)) from None


# =============================================================================
# Step sequencing and output (the smoke runner's colon grammar)
# =============================================================================


class Skip(Exception):
    """A step that cannot run in this deployment's configuration (recorded as
    PASS with a "SKIP:" note, which the runner's colon parser reads as SKIP)."""


def gap_check(what: str, code: int, body: Mapping, *, gap: str, pinned: int = 500,
              pinned_error: str | None = None,
              fixed: Iterable[tuple[int, str | None]] = ()) -> tuple[list[str], str]:
    """A known worker gap, pinned at today's answer (`pinned`, and
    `pinned_error` when given), so a fix or any other answer turns the step
    red: (errors, the `KNOWN GAP:` line to print). The step PASSes on
    today's answer, so its line, the run's TOTAL and a campaign's verdict
    agree, and the gap shows in the KNOWN GAP line, never as a SKIP.
    `fixed` lists the answers a fix would give, (status, error) with error
    None for any body: one of them is "gap closed, update the expectation"."""
    line = f"KNOWN GAP: {what} answered {code} ({gap})"
    error = body.get("error") if isinstance(body, Mapping) else None
    if code == pinned and (pinned_error is None or error == pinned_error):
        return [], line
    for fix_code, fix_error in fixed:
        if code == fix_code and (fix_error is None or error == fix_error):
            return [f"{what} answered {code} {fix_error or ''}: gap closed, update the expectation ({gap})"], line
    want = f"{pinned} {pinned_error}" if pinned_error else f"{pinned}"
    return [f"{what} answered {code} {body}, expected the known gap's {want} ({gap})"], line


@dataclass(frozen=True)
class Step:
    label: str
    desc: str
    fn: Callable[[], None]


@dataclass(frozen=True)
class StepResult:
    label: str
    passed: bool
    seconds: float
    notes: str = ""


def run_steps(steps: list[Step], clock: Callable[[], float] = time.monotonic) -> list[StepResult]:
    """Run in order; a Skip is recorded and the ladder goes on; stop at the
    first failure (every step builds on the last)."""
    results: list[StepResult] = []
    for step in steps:
        start = f"{step.label} starting: {step.desc}" if step.desc else f"{step.label} starting..."
        print(start, file=sys.stderr, flush=True)
        started = clock()
        try:
            step.fn()
            results.append(StepResult(step.label, True, clock() - started))
        except Skip as e:
            results.append(StepResult(step.label, True, clock() - started, f"SKIP: {e}"))
        except AssertionError as e:
            results.append(StepResult(step.label, False, clock() - started, str(e)))
            break
        except Exception as e:
            results.append(StepResult(step.label, False, clock() - started, f"{type(e).__name__}: {e}"))
            break
    return results


def format_summary(results: list[StepResult], labels: list[str], *, skip_aware: bool = False) -> list[str]:
    """One colon line per result, the steps never reached, then the TOTAL
    line: `TOTAL <pass>/<n>`, or with skip_aware `TOTAL pass=P skipped=S of N`."""
    lines = [f"  {r.label}: {'PASS' if r.passed else 'FAIL'}  ({r.seconds:.1f}s)  {r.notes}".rstrip()
             for r in results]
    done = {r.label for r in results}
    not_run = [lbl for lbl in labels if lbl not in done]
    if not_run:
        lines.append(f"not run: {', '.join(not_run)}")
    if skip_aware:
        skipped = sum(1 for r in results if r.passed and r.notes.startswith("SKIP:"))
        passed = sum(1 for r in results if r.passed) - skipped
        lines.append(f"TOTAL pass={passed} skipped={skipped} of {len(labels)}")
    else:
        lines.append(f"TOTAL {sum(r.passed for r in results)}/{len(labels)}")
    return lines


def next_monday(day: date) -> date:
    """The first Monday strictly after `day` (a Monday gives the next one)."""
    return day + timedelta(days=(7 - day.weekday()) % 7 or 7)


def week_sweep_span(monday: date) -> tuple[str, str]:
    """(time_min, time_max) spanning every zone's LOCAL week of `monday`:
    Monday 00:00 at UTC+14 (Sunday 10:00Z) to the next Monday 00:00 at UTC-12
    (Monday 12:00Z). Only the fallback for local_week_span when the owner's tz
    can't be read: it reaches up to 14 hours into the neighbouring weeks."""
    return (f"{(monday - timedelta(days=1)).isoformat()}T10:00:00Z",
            f"{(monday + timedelta(days=7)).isoformat()}T12:00:00Z")


def local_week_span(monday: date, tz_name: str | None) -> tuple[str, str]:
    """(time_min, time_max) for a cleanup sweep of the week of `monday` in the
    owner's own tz: local Monday 00:00 to the next local Monday 00:00, as Z
    instants. The harnesses seed and commit in that tz, so a
    `<monday>T00:00:00Z` sweep misses a Monday-morning event east of UTC
    (Sydney 09:00 is Sunday 22:00Z) and reaches into the next local Monday.
    An unknown or unreadable tz (None) falls back to week_sweep_span."""
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
    try:
        zone = ZoneInfo(tz_name) if tz_name else None
    except (ZoneInfoNotFoundError, ValueError):
        zone = None
    if zone is None:
        return week_sweep_span(monday)

    def z(day: date) -> str:
        local = datetime(day.year, day.month, day.day, tzinfo=zone)
        return local.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    return z(monday), z(monday + timedelta(days=7))


def whoami_home_tz(sched) -> str | None:
    """The bearer's effective tz (GET /v1/whoami `home_tz`), or None when it
    can't be read: cleanup callers fall back rather than raise."""
    try:
        r = sched.request("GET", "/v1/whoami")
        if r.status_code != 200:
            return None
        tz_name = r.json().get("home_tz")
    except Exception:
        return None
    return tz_name if isinstance(tz_name, str) and tz_name else None


# =============================================================================
# Forced cron runs (wrangler dev --test-scheduled) and their log lines
# =============================================================================

# How long to give `wrangler dev --test-scheduled` to start serving.
WRANGLER_DEV_READY_TIMEOUT_S = 90.0
# /__scheduled blocks until the WHOLE forced cron branch finishes, so this is
# generous and deliberately separate from the readiness timeout above.
WRANGLER_SCHEDULED_TIMEOUT_S = 180.0
# Under `--remote` /__scheduled answers at once and the branch's console lines
# stream in afterwards: how long to keep wrangler up for an awaited summary.
WRANGLER_AWAIT_EVENT_TIMEOUT_S = 120.0


def _listener_on(port: int) -> tuple[str, int] | None:
    """The first loopback address where a TCP connect to `port` succeeds, or
    None when every connect is refused (or the address family is absent)."""
    for host in ("127.0.0.1", "::1"):
        try:
            sock = socket.create_connection((host, port), timeout=1.0)
        except OSError:
            continue
        sock.close()
        return (host, port)
    return None


def wrangler_dev_port(environ=os.environ) -> int | None:
    """The pinned port for a forced-cron `wrangler dev`: SMOKE_WRANGLER_DEV_PORT
    when set (a positive int; anything else raises ValueError naming the var),
    else None, and force_scheduled_cron takes a free one (_free_loopback_port)."""
    raw = environ.get("SMOKE_WRANGLER_DEV_PORT")
    if raw is None:
        return None
    try:
        port = int(raw.strip())
    except ValueError:
        port = 0
    if port < 1 or port > 65535:
        raise ValueError(
            f"SMOKE_WRANGLER_DEV_PORT must be a port number 1-65535, got {raw!r}"
        )
    return port


def _free_loopback_port() -> int:
    """A loopback TCP port nothing holds right now, from the OS (bind port 0).
    Unpinned forced crons use it, so a machine where 8787 is permanently taken
    (an unrelated local service) needs no SMOKE_WRANGLER_DEV_PORT."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# =============================================================================
# The local stack's log sink (stands in for `wrangler tail --format json`)
# =============================================================================
# Contract with the launcher (card W1, S0 findings "Log sink"): a tail consumer
# worker forwards each invocation's TraceItem to Node, which appends ONE JSON
# object per line to <SMOKE_LOCAL_STATE>/worker-log.jsonl, in the shape
# `wrangler tail --format json` emits: {logs: [{message: [...], level,
# timestamp}], exceptions, outcome, eventTimestamp, scriptName, event, ...},
# with `event.cron` on a scheduled invocation. console arguments stay JSON
# values in message[] (a string, or an object for console.info("x", obj)).
# A line is complete only once its "\n" is written.

LOCAL_LOG_SINK_NAME = "worker-log.jsonl"


def local_log_sink(environ: Mapping[str, str] | None = None) -> Path:
    """The launcher's JSONL sink. SMOKE_TARGET=local only."""
    if not is_local_target(environ):
        raise SystemExit("REFUSING TO RUN: the local log sink needs SMOKE_TARGET=local.")
    return local_stack(environ).state_dir / LOCAL_LOG_SINK_NAME


_SINK_FINGERPRINT_BYTES = 64


@dataclass(frozen=True)
class _SinkMark:
    """Where a step started reading the sink: its size then, whether that
    ended mid-line (a record the launcher was still writing, which belongs
    to before the step), the file's inode, and the bytes just before the
    offset. If the inode or those bytes no longer match (the sink was
    truncated, even if it has since regrown past the offset, or replaced),
    the mark is stale and the sink is read from its start."""
    offset: int = 0
    mid_line: bool = False
    inode: int | None = None
    fingerprint: bytes = b""


def _sink_mark(sink: Path) -> _SinkMark:
    try:
        data = sink.read_bytes()
        inode = sink.stat().st_ino
    except FileNotFoundError:
        return _SinkMark()
    offset = len(data)
    return _SinkMark(offset, bool(data) and not data.endswith(b"\n"), inode,
                     data[max(0, offset - _SINK_FINGERPRINT_BYTES):offset])


def _sink_lines_from(sink: Path, mark: _SinkMark) -> str:
    """Complete lines of `sink` after `mark`, or from its start when the mark
    is stale (see _SinkMark)."""
    try:
        data = sink.read_bytes()
        inode = sink.stat().st_ino
    except FileNotFoundError:
        return ""
    offset = mark.offset
    if offset and (
        inode != mark.inode or len(data) < offset
        or data[offset - len(mark.fingerprint):offset] != mark.fingerprint
    ):
        offset = 0
    elif mark.mid_line:
        # The rest of the record in flight at start() is not the step's.
        newline = data.find(b"\n", offset)
        offset = len(data) if newline < 0 else newline + 1
    chunk = data[offset:]
    return chunk[:chunk.rfind(b"\n") + 1].decode("utf-8", errors="replace")


class LocalLogTail:
    """`wrangler tail --format json` for the local target: the lines the
    launcher appends to its sink after start(). Same surface as the
    harnesses' TailCapture (start(probe), stop() -> text, path), so their
    parsers read it unmodified. There is no attach wait: the sink is a file.
    keep=False deletes `path` on stop (meeting-find's capture does)."""

    def __init__(self, sink: Path | None = None, *, keep: bool = True,
                 environ: Mapping[str, str] | None = None):
        self.sink = sink if sink is not None else local_log_sink(environ)
        fd, name = tempfile.mkstemp(prefix="smoke-local-tail-", suffix=".log")
        os.close(fd)
        self.path = Path(name)
        self._keep = keep
        self._mark = _SinkMark()
        self.text = ""

    def start(self, probe=None, **_ignored) -> None:
        self._mark = _sink_mark(self.sink)

    def read(self) -> str:
        """Every complete line since start() (not consumed)."""
        return _sink_lines_from(self.sink, self._mark)

    def stop(self) -> str:
        self.text = self.read()
        if self._keep:
            self.path.write_text(self.text)
        else:
            self.path.unlink(missing_ok=True)
        return self.text


LOCAL_SCHEDULED_PATH = "/cdn-cgi/handler/scheduled"
LOCAL_SINK_WAIT_S = 10.0


def _cron_record_in(text: str, cron_expr: str) -> bool:
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if isinstance(rec, dict) and isinstance(rec.get("event"), dict) and rec["event"].get("cron") == cron_expr:
            return True
    return False


def _force_scheduled_cron_local(
    cron_expr: str, scheduled_timeout: float, *, client: httpx.Client | None,
    sink_wait_s: float, sleep, environ: Mapping[str, str] | None = None,
) -> tuple[httpx.Response, Path]:
    """Fire `cron_expr` on the RUNNING local worker through Miniflare's
    trigger route (it has no `/__scheduled`; S0 findings) and return the
    response plus a file holding the sink lines written since the call
    started. The route blocks until the handler finishes, as /__scheduled
    does; the tail record can land a moment later, so wait up to
    `sink_wait_s` for the record whose event.cron is `cron_expr`, then
    return whatever is there (the caller's parser reports a missing
    summary). No wrangler, no port, no network beyond loopback."""
    origin = local_worker_origin(environ)
    tail = LocalLogTail(environ=environ)
    tail.start()
    own = client is None
    http = client if client is not None else httpx.Client(timeout=10.0)
    try:
        resp = http.get(f"{origin}{LOCAL_SCHEDULED_PATH}", params={"cron": cron_expr},
                        timeout=scheduled_timeout)
    finally:
        if own:
            http.close()
    waited = 0.0
    while not _cron_record_in(tail.read(), cron_expr) and waited < sink_wait_s:
        sleep(0.25)
        waited += 0.25
    tail.stop()
    return resp, tail.path


def force_scheduled_cron(
    repo_root: Path, cron_expr: str, wrangler_env: str = "dev",
    port: int | None = None, ready_timeout: float = WRANGLER_DEV_READY_TIMEOUT_S,
    scheduled_timeout: float = WRANGLER_SCHEDULED_TIMEOUT_S,
    *, client: httpx.Client | None = None, sink_wait_s: float = LOCAL_SINK_WAIT_S,
    sleep=time.sleep, await_event: str | None = None,
    await_timeout: float = WRANGLER_AWAIT_EVENT_TIMEOUT_S,
) -> tuple[httpx.Response, Path]:
    """Force a specific cron branch to run for real, against live remote
    bindings (docs/runbook.md §E "Cookie-free alternative"): spawn
    `npx wrangler dev --env <wrangler_env> --remote --test-scheduled --port
    <port> --inspector-port 0`, wait for it to serve, GET
    /__scheduled?cron=<cron_expr>, then always tear the subprocess down
    (SIGTERM, escalating to kill()).

    Returns `(response, log_path)`. The wrangler log is KEPT (success and
    failure alike) so the caller can read the forced branch's own summary
    line with `parse_sweep_summary(log_path.read_text(), "<event>")`; the
    caller deletes it when done.

    Ported from bin/booking-smoke.py, same semantics: two deliberately
    different timeouts (`ready_timeout` bounds the readiness poll only;
    `scheduled_timeout` bounds /__scheduled, which locally blocks until the
    whole branch finishes, so a short shared timeout could tear wrangler down
    mid-sweep). Under `--remote` /__scheduled answers before the branch has
    run (25 ms, wrangler 4.92), so a caller that reads a summary line passes
    `await_event`: wrangler stays up until that summary is complete in the
    log, or `await_timeout` passes (_await_log_event). `--port` is the explicit `port`, else SMOKE_WRANGLER_DEV_PORT,
    else a free one from the OS (_free_loopback_port), and must be free beforehand, so a
    stale `wrangler dev` can't answer the probe; stdin=DEVNULL keeps wrangler's hotkey UI off the
    tty; stdout goes to a file, not a PIPE, so boot chatter can't fill the
    pipe buffer and deadlock the poll loop.

    Credential injection is external (run the harness under `op run`). The
    env's real cron also fires; the branches are idempotent, so a race is
    harmless.

    SMOKE_TARGET=local: no `wrangler dev` and no port check; the cron fires
    on the already-running local worker and the returned log holds its sink
    lines (_force_scheduled_cron_local). `wrangler_env`, `port` and
    `ready_timeout` are ignored there; `client`, `sink_wait_s` and `sleep`
    are used only there."""
    if is_local_target():
        return _force_scheduled_cron_local(
            cron_expr, scheduled_timeout, client=client, sink_wait_s=sink_wait_s, sleep=sleep,
        )
    if port is None:
        port = wrangler_dev_port()
    if port is None:
        port = _free_loopback_port()
    cmd = [
        "npx", "wrangler", "dev", "--env", wrangler_env, "--remote", "--test-scheduled",
        "--port", str(port), "--inspector-port", "0",
    ]
    holder = _listener_on(port)
    if holder is not None:
        raise RuntimeError(
            f"something is already listening on {holder[0]} port {port} (a stale "
            f"`wrangler dev`?); it would answer the readiness probe and take the "
            f"/__scheduled hit instead of the fresh instance. Stop it and re-run, "
            f"or set SMOKE_WRANGLER_DEV_PORT to a free port."
        )
    log_file = tempfile.NamedTemporaryFile(
        mode="w+", prefix="smoke-wrangler-dev-", suffix=".log", delete=False,
    )
    log_path = Path(log_file.name)
    proc = subprocess.Popen(
        cmd, cwd=str(repo_root / "worker"),
        stdin=subprocess.DEVNULL, stdout=log_file, stderr=subprocess.STDOUT, text=True,
    )
    base = f"http://localhost:{port}"
    client = httpx.Client(timeout=10.0)
    try:
        deadline = time.monotonic() + ready_timeout
        while True:
            if proc.poll() is not None:
                log_file.flush()
                raise RuntimeError(
                    f"`{' '.join(cmd)}` exited early (code {proc.returncode}) "
                    f"before serving — full output: {log_path}"
                )
            try:
                r = client.get(base + "/")
                if r.status_code < 500:
                    break
            except httpx.TransportError:
                pass
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"wrangler dev --test-scheduled did not start serving on "
                    f"{base} within {ready_timeout:.0f}s — output: {log_path}"
                )
            time.sleep(1.0)
        resp = client.get(
            f"{base}/__scheduled", params={"cron": cron_expr}, timeout=scheduled_timeout,
        )
        if await_event is not None:
            _await_log_event(log_file, log_path, await_event, await_timeout, sleep)
        return resp, log_path
    finally:
        client.close()
        proc.terminate()
        try:
            proc.wait(timeout=10.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10.0)
        log_file.close()


def _await_log_event(log_file, log_path: Path, event_name: str, timeout: float, sleep) -> None:
    """Poll the wrangler log until a complete `event_name` summary is in it
    (parse_sweep_summary returns one and doesn't call it truncated), or
    `timeout` passes. `wrangler dev --remote` answers /__scheduled before the
    branch has run, so stopping wrangler on the response loses the line (live
    dev D7, 2026-11-23). Returns either way; the caller asserts on the log."""
    deadline = time.monotonic() + timeout
    while True:
        log_file.flush()
        text = log_path.read_text()
        try:
            if parse_sweep_summary(text, event_name) is not None:
                return
        except ValueError:
            # Still streaming in, or a closed preview V8 cut short (`...`),
            # which won't grow: stop on that, the caller reads its prefix.
            if _last_event_block_closed(text, event_name):
                return
        if time.monotonic() >= deadline:
            return
        sleep(1.0)


def _last_event_block_closed(text: str, event_name: str) -> bool:
    """True when a line that is just `}` follows the last line naming
    `event_name` (word-bounded): that preview block is complete."""
    lines = text.splitlines()
    starts = [i for i, ln in enumerate(lines) if _event_at(ln, event_name) >= 0]
    return bool(starts) and any(ln.strip() == "}" for ln in lines[starts[-1] + 1:])


def _log_strings(node) -> list[str]:
    """Every string inside a decoded JSON log record (walk, don't index:
    wrangler's nesting changes between majors)."""
    if isinstance(node, str):
        return [node]
    if isinstance(node, list):
        return [s for item in node for s in _log_strings(item)]
    if isinstance(node, dict):
        return [s for value in node.values() for s in _log_strings(value)]
    return []


def _json_object_after(text: str, start: int) -> dict | None:
    """The balanced-brace JSON object at or after `start`, decoded, or None.
    String-aware, so a `}` inside a value doesn't end it early."""
    open_at = text.find("{", start)
    if open_at < 0:
        return None
    depth, in_str, escaped = 0, False, False
    for i in range(open_at, len(text)):
        ch = text[i]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                try:
                    parsed = json.loads(text[open_at:i + 1])
                except ValueError:
                    return None
                return parsed if isinstance(parsed, dict) else None
    return None


_TRUNCATED = object()  # parse_sweep_summary: the matched block was cut short


def _preview_scalar(raw: str):
    """One wrangler object-preview value: CDP preview strings are unquoted, so
    ints, floats, true/false and null are typed; anything else (strings, and
    nested `Array(n)` / `Object` placeholders) stays an opaque string."""
    if raw == "true":
        return True
    if raw == "false":
        return False
    if raw == "null":
        return None
    if re.fullmatch(r"-?\d+", raw):
        return int(raw)
    if re.fullmatch(r"-?\d+\.\d+(?:e[+-]?\d+)?", raw):
        return float(raw)
    return raw


def _parse_object_preview(lines: list[str], start: int):
    """Parse a wrangler `Object {` preview block whose property lines start at
    `lines[start]`. Returns the dict, or _TRUNCATED when the preview overflowed
    (`  ...`), a value was abbreviated (`…`), or the block never closed."""
    out: dict = {}
    for raw in lines[start:]:
        line = raw.rstrip()
        if line.strip() == "}":
            return out
        if not line.strip():
            continue
        body = line.strip()
        if body in ("...", "…") or "…" in body:
            return _TRUNCATED
        if body.endswith(","):
            body = body[:-1]
        key, sep, value = body.partition(": ")
        if not sep:
            key, sep, value = body.partition(":")
        if not sep or not key:
            return _TRUNCATED
        out[key] = _preview_scalar(value.strip())
    return _TRUNCATED


def _event_at(text: str, event_name: str) -> int:
    """End index of the first word-bounded `event_name` in `text` whose next
    non-space character starts a payload, or -1."""
    at = text.find(event_name)
    while at >= 0:
        end = at + len(event_name)
        before_ok = at == 0 or not (text[at - 1].isalnum() or text[at - 1] == "_")
        after_ok = end == len(text) or not (text[end].isalnum() or text[end] == "_")
        if before_ok and after_ok:
            return end
        at = text.find(event_name, end)
    return -1


def _tail_object_argument(record, event_name: str) -> dict | None:
    """The LAST `console.info("<event_name>", obj)` object in a tail-shaped
    record (logs[].message = ["<event_name>", {...}]), or None. The local
    sink keeps console arguments as JSON values, so the summary is the
    object itself, not text."""
    if not isinstance(record, dict):
        return None
    found = None
    for entry in record.get("logs") or []:
        message = entry.get("message") if isinstance(entry, dict) else None
        if not isinstance(message, list):
            continue
        for first, second in zip(message, message[1:]):
            if isinstance(first, str) and first.strip() == event_name and isinstance(second, dict):
                found = second
    return found


def parse_sweep_summary(log_text: str, event_name: str) -> dict | None:
    """The summary payload of the LAST `<event_name> …` log line in a wrangler
    log, or None when there isn't one. Two shapes:

    - `console.info("<event_name>", obj)` under `wrangler dev` (how the sweeps
      log: booking-decline-sweep.ts, poll-sweep.ts, renew-subscriptions.ts).
      wrangler's logConsoleMessage prints the object's V8 preview as
      `<event_name> Object {` then `  key: value` lines (joined ",\n") and a
      `}` line. Values are unquoted; nested values read `Array(n)`/`Object`
      and are kept as opaque strings.
    - `<event_name> {…json…}` embedded in the message text (also inside JSON
      tail records).
    - a tail-shaped JSON record whose logs[].message is `["<event_name>",
      {…}]` (the local log sink keeps console arguments as JSON values).

    Raises ValueError naming the event when the last match is a truncated
    preview (V8's `  ...` overflow, an abbreviated `…` value, or a block that
    never closes) or a `{…}` payload that doesn't decode — never falling back
    to an earlier summary — so a caller never asserts on a partial or stale
    dict. Matches on a
    word boundary: `foo_sweep` never matches `foo_sweep_started`."""
    found = None
    lines = log_text.splitlines()
    for idx, raw in enumerate(lines):
        line = raw.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except ValueError:
            record, candidates = None, [line]
        else:
            object_arg = _tail_object_argument(record, event_name)
            if object_arg is not None:
                found = object_arg
                continue
            candidates = _log_strings(record)
        for text in candidates:
            end = _event_at(text, event_name)
            if end < 0:
                continue
            rest = text[end:].strip()
            if re.fullmatch(r"(?:Object )?\{", rest):
                # A preview block: `Object {` (wrangler dev, local) or a bare
                # `{` (wrangler dev --remote), then `key: value` lines.
                if len(candidates) == 1 and text == line:
                    found = _parse_object_preview(lines, idx + 1)
                else:
                    # A preview inside a JSON record has no following lines.
                    found = _parse_object_preview(text.split("\n"), 1)
            elif rest.startswith("{"):
                # The last match or raise: an undecodable payload is recorded
                # as truncated, never skipped back to an earlier summary.
                payload = _json_object_after(text, end)
                found = payload if payload is not None else _TRUNCATED
    if found is _TRUNCATED:
        raise ValueError(
            f"{event_name}: the last summary is truncated or undecodable "
            f"(preview overflow '...', an abbreviated '…' value, an unclosed "
            f"block, or JSON that doesn't parse); "
            f"refusing to return a partial summary"
        )
    return found


# =============================================================================
# Mail readers' pure helpers
# =============================================================================


def _b64url_decode(data: str) -> str:
    if not data:
        return ""
    padded = data + "=" * (-len(data) % 4)
    try:
        return base64.urlsafe_b64decode(padded).decode("utf-8", errors="replace")
    except (ValueError, UnicodeDecodeError):
        return ""


def decode_message_bodies(message_payload: dict) -> list[tuple[str, str]]:
    """Every decoded text/* leaf of a Gmail `users.messages.get(format="full")`
    message, in document order, as `(mime_type, text)`. base64url lives in
    payload.body.data for a simple message, or under nested parts[] for a
    multipart one. text/calendar (an ICS attachment) is included. Non-text
    parts are excluded but still walked, in case they nest text parts.
    Ported from bin/poll-smoke.py, with the mime type kept alongside."""
    bodies: list[tuple[str, str]] = []

    def walk(part: dict) -> None:
        mime = part.get("mimeType") or ""
        data = (part.get("body") or {}).get("data")
        if mime.startswith("text/") and data:
            bodies.append((mime, _b64url_decode(data)))
        for sub in part.get("parts") or []:
            walk(sub)

    walk(message_payload.get("payload") or {})
    return bodies


def count_messages(messages, *, to: str, subject: str, not_before: int | float) -> int:
    """How many of `messages` — `(sent_at_epoch, subject, to_addresses, body)`
    tuples — went to exactly `to` (case-insensitive, whole address, any of
    the recipients), with a subject exactly equal to `subject`, sent at or
    after `not_before`. A substring or prefix match on either never counts."""
    want = to.strip().lower()
    return sum(
        1 for sent_at, subj, addresses, _body in messages
        if sent_at >= not_before
        and subj == subject
        and any((a or "").strip().lower() == want for a in addresses)
    )
