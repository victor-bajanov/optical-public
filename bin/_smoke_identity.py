# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Env-seeded, in-memory identity model for the unified smoke runner.

Companion to internal design notes ("Identity model — env-seeded,
in-memory only") and internal design notes (WP2, the
mechanical contract this module implements exactly). Stdlib only — no repo
imports, no third-party deps — so `bin/_smoke_registry.py` and
`bin/smoke-runner.py` can both sit on top of it without dragging httpx/Textual
into a module that has to import cleanly before any of that is installed.

Two things this module deliberately does NOT do, by design (see the doc):
  - it never writes a token to disk — the environment is the sole token
    channel, config.toml holds only email addresses;
  - it never refreshes a token — refresh rotates the pair server-side, and a
    proactive refresh here would strand whatever the shell still has exported.

Everything below is pure logic except `probe_whoami` (network) and
`load_config`/`save_config` (disk).
"""
from __future__ import annotations

import enum
import ipaddress
import json
import os
import re
import socket
import tomllib
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

# Verified server facts (worker/src/auth/oauth-provider.ts:45-47;
# worker/src/auth/tokens.ts:6-9) — encode them, don't re-derive them.
ACCESS_TTL_S = 3600
REFRESH_TTL_DAYS = 90
PROVIDERS = ("google", "microsoft")

DEFAULT_CLIENT_ID = "smoke-cli"
_LETTERS = ("A", "B", "C")  # env-var-prefix / IdentityTokens.slot casing

# The personal-Microsoft-account (MSA) slot: [microsoft].msa in config.toml,
# seeded from MS_MSA_BEARER/_REFRESH/_EXPECTED_EMAIL(/_CLIENT_ID/_MINTED_AT),
# which `mu-smoke-login.py MSA --provider microsoft` prints. Kept apart from
# the A/B/C letters so a tenant cast and an MSA never share a slot.
MSA_SLOT = "microsoft:msa"
MSA_ENV_STEM = "MS_MSA"

# The delegation slot (internal design notes D1):
# "<provider>:a-dlg" is account A minted under the delegation client
# ([google]/[microsoft].delegation_client, default DEFAULT_DELEGATION_CLIENT),
# seeded from A_DLG_* / MS_A_DLG_* (`mu-smoke-login.py A_DLG` prints them).
# Only delegation-smoke projects it (as A). A gated client must never ride on
# the plain A slot, which every other ladder projects.
DLG_LETTER = "a-dlg"
DLG_ENV_LETTER = "A_DLG"
DEFAULT_DELEGATION_CLIENT = "smoke-cli-delegation"
# How many local stacks the smoke runner runs at once ([defaults].local_parallel).
DEFAULT_LOCAL_PARALLEL = 6


# =============================================================================
# The local e2e stack never gets a browser sign-in
# =============================================================================
#
# On 2026-11-18 a re-mint without --local opened the developer's real browser
# on a local worker's /oauth/authorize, whose 302 named the real
# accounts.google.com. mint-token.py, mu-smoke-login.py and
# google-direct-login.py ask local_browser_refusal before their browser path, and
# login_argv adds --local for a loopback target. Literals here, not
# _smoke_lib's: this module and mint-token.py stay stdlib-only.

NO_BROWSER_VAR = "SMOKE_NO_BROWSER"  # set by bin/conftest.py for every test
_LOCAL_TARGET = "local"  # _smoke_lib.SMOKE_TARGET_LOCAL
_LOCAL_UPSTREAM_VAR = "SMOKE_LOCAL_UPSTREAM"  # the fake's origin under the local stack
_LOCAL_CLIENT_MARK = "local-e2e"  # worker/local/overrides.mjs and cast.json client ids


_IPV4_SHORTHAND = re.compile(r"(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+)){0,3}")


def _ipv4_shorthand(host: str) -> ipaddress.IPv4Address | None:
    """`host` as the IPv4 address a browser or inet_aton reads it as (127.1,
    0x7f.1, 0), else None. ipaddress only takes the dotted-quad form."""
    if not _IPV4_SHORTHAND.fullmatch(host):
        return None
    try:
        return ipaddress.IPv4Address(socket.inet_aton(host))
    except OSError:
        return None


def is_loopback_host(host: str | None) -> bool:
    """True for every spelling of this machine: localhost (also with a
    trailing dot), 127.0.0.0/8 in any form a browser parses (127.1, 0x7f.1),
    ::1, the IPv4-mapped ::ffff:127.x, and the unspecified 0.0.0.0 / ::
    (which connect here). The one loopback test the harnesses share
    (_smoke_lib.is_loopback_host is this function)."""
    h = (host or "").strip().lower().strip("[]").rstrip(".")
    if h == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        ip = _ipv4_shorthand(h)
        if ip is None:
            return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback or ip.is_unspecified


def is_loopback_url(url: str | None) -> bool:
    """True for a URL whose host is_loopback_host."""
    try:
        return is_loopback_host(urlsplit((url or "").strip()).hostname)
    except ValueError:
        return False


def local_stack_signal(environ: Mapping[str, str], urls=(), client_ids=()) -> str | None:
    """Why this sign-in is aimed at the local e2e stack, or None. Any one is
    enough: SMOKE_TARGET=local; the fake's origin in SMOKE_LOCAL_UPSTREAM; a
    loopback target (the URLs given, and $SCHEDULER_URL); a local-e2e client
    id."""
    if environ.get("SMOKE_TARGET", "") == _LOCAL_TARGET:
        return "SMOKE_TARGET=local"
    if (environ.get(_LOCAL_UPSTREAM_VAR) or "").strip():
        return f"{_LOCAL_UPSTREAM_VAR} is set (the local fake)"
    for url in (*urls, environ.get("SCHEDULER_URL")):
        if url and is_loopback_url(url):
            return f"the target {url} is loopback (a local worker)"
    for cid in client_ids:
        if cid and _LOCAL_CLIENT_MARK in cid:
            return f"the client id {cid!r} is the local e2e stack's"
    return None


def local_browser_refusal(script: str, environ: Mapping[str, str], urls=(), client_ids=(),
                          remedy: str | None = None) -> str | None:
    """The error to exit with instead of a browser sign-in aimed at the local
    stack, or None for a live sign-in. Never a fallback: a local sign-in is
    headless (--local) or nothing. `remedy` replaces the --local advice for a
    script that has no --local."""
    why = local_stack_signal(environ, urls, client_ids)
    if why is None:
        return None
    advice = remedy or (f"A local e2e sign-in is headless: re-run {script} with --local "
                        f"(and SMOKE_TARGET=local)")
    return (f"error: refusing to open a browser: {why}. {advice}. A live sign-in needs a "
            f"live --url and no local-stack settings in the shell.")


def no_browser_refusal(script: str, environ: Mapping[str, str]) -> str | None:
    """The error to exit with when SMOKE_NO_BROWSER forbids any browser
    (bin/conftest.py sets it for every harness unit test), else None."""
    if (environ.get(NO_BROWSER_VAR) or "").strip() in ("", "0"):
        return None
    return f"error: {script} would open a browser, and {NO_BROWSER_VAR} is set: refusing."


# =============================================================================
# Config file paths — $XDG_CONFIG_HOME|~/.config, $XDG_STATE_HOME|~/.local/state
# =============================================================================


def _xdg_path(env_var: str, fallback_parts: tuple[str, ...], environ: Mapping[str, str]) -> Path:
    base = environ.get(env_var)
    if base:
        return Path(base)
    return Path.home().joinpath(*fallback_parts)


def config_path(environ: Mapping[str, str] | None = None) -> Path:
    """~/.config/optical-smoke/config.toml, or $XDG_CONFIG_HOME's equivalent.
    `environ` is injectable so tests never depend on the real process env or
    home directory; omit it to read os.environ."""
    env = environ if environ is not None else os.environ
    return _xdg_path("XDG_CONFIG_HOME", (".config",), env) / "optical-smoke" / "config.toml"


def state_dir(environ: Mapping[str, str] | None = None) -> Path:
    """~/.local/state/optical-smoke, or $XDG_STATE_HOME's equivalent. WP4's
    log files and runs.jsonl live under here."""
    env = environ if environ is not None else os.environ
    return _xdg_path("XDG_STATE_HOME", (".local", "state"), env) / "optical-smoke"


# Module-level convenience constants (computed once at import, from the real
# process env) — what most callers want. Pass an explicit `path` to
# load_config/save_config to bypass these (every test does).
CONFIG_PATH = config_path()
STATE_DIR = state_dir()


# =============================================================================
# RunnerConfig — the persisted account cast (design doc "Config file")
# =============================================================================


@dataclass(frozen=True)
class RunnerConfig:
    # BLOCKING B1 (Opus review): the pinned duck-type contract (see
    # bin/_smoke_registry.py's docstring, WP1) is that `.poll_invitee_a` and
    # `.poll_invitee_b` themselves ARE the set-value-else-derived result —
    # WP1's compose_env reads them directly with no derivation step of its
    # own. So those two names are PROPERTIES below, not fields; the raw
    # stored value (what the operator actually put under [poll], or "" for
    # nothing) lives in the differently-named fields below instead.
    target: str = "dev"                      # a _smoke_registry.TARGETS key
    # Campaign provider axis (2026-09-17): which provider's mode each harness
    # defaults to in the runner ("google" | "microsoft" — PROVIDERS). Target
    # says which host; provider says which calendar cast. Independent axes:
    # a target declares the providers it hosts (Target.providers), and
    # compose_env still blocks a mode the target can't host (a microsoft
    # campaign on a Google-only target is a loud BLOCKED row per harness,
    # never a silent auto-correction).
    provider: str = "google"
    google: dict[str, str] = field(default_factory=dict)   # {"a": email, ...} — missing letters absent
    google_primary: str = "a"                 # which letter doubles as SCHEDULER_*/EXPECTED_TEST_ACCOUNT
    microsoft: dict[str, str] = field(default_factory=dict)  # {"a": email, ...} — missing letters absent
    microsoft_primary: str = "a"              # which letter (mirrors google_primary; a LETTER, not an email)
    microsoft_attendee: str = ""              # MS2_ATTENDEE_EMAIL — email only, never logs in
    # [microsoft].msa: an optional personal Microsoft account (MSA), signed
    # in as slot "microsoft:msa" from the MS_MSA_* env family. Not a letter
    # (A/B/C are the business-tenant cast); delegation-smoke's M.MSA needs it.
    microsoft_msa: str = ""
    # [microsoft].b_upn: B's UPN for delegation-smoke's M.UPN, where it differs
    # from B's mailbox. Blank = the runner sets DELEGATION_SMOKE_SKIP_UPN=1.
    microsoft_b_upn: str = ""
    # [google]/[microsoft].delegation_client: the OAuth client the a-dlg slot
    # is minted under (delegation-smoke's A; the client AGENT_CONFIRM_CLIENT_IDS
    # gates). Every other slot always uses smoke-cli (slot_client_id).
    google_delegation_client: str = DEFAULT_DELEGATION_CLIENT
    microsoft_delegation_client: str = DEFAULT_DELEGATION_CLIENT
    poll_invitee_a_set: str = ""              # "" = operator set nothing under [poll].invitee_a
    poll_invitee_b_set: str = ""              # "" = operator set nothing under [poll].invitee_b
    # [defaults].local_parallel: the --parallel the smoke runner hands
    # bin/local-smoke.py for a batch of consecutive local runs (one stack per
    # harness, this many at once). A whole number >= 1; written only when it
    # isn't the default.
    local_parallel: int = DEFAULT_LOCAL_PARALLEL

    @property
    def poll_invitee_a(self) -> str:
        """THE contract attribute (see class docstring): the configured
        value if the operator set one, else derived from google.b. Derivation
        happens HERE (read time), never baked into the saved file — see
        save_config, which writes poll_invitee_a_set, not this property."""
        return self.poll_invitee_a_set or self.google.get("b", "")

    @property
    def poll_invitee_b(self) -> str:
        return self.poll_invitee_b_set or self.google.get("c", "")


def _local_parallel(value: object, p: Path) -> int:
    """[defaults].local_parallel: absent is the default; anything but a whole
    number >= 1 (a string, a bool, a float, 0) is a ValueError naming the
    path, like every other malformed value."""
    if value is None:
        return DEFAULT_LOCAL_PARALLEL
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"malformed config in {p}: defaults.local_parallel must be a whole number "
                         f"of at least 1, got {value!r}")
    return value


def default_config() -> RunnerConfig:
    return RunnerConfig()


def _toml_str(value: str) -> str:
    """TOML basic-string literal (escape backslash and double-quote; emails
    never need more than this, but it's cheap to do properly)."""
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _as_str(value: object, field: str, p: Path) -> str:
    """MINOR M4 (Opus review): hand-editing config.toml is a first-class
    flow, so a wrong-typed value (`a = 5` instead of `a = "5"`) must fail
    the same way malformed TOML does — a ValueError naming the path — rather
    than surfacing later as an obscure AttributeError deep inside
    seed_identities/classify. Absent (None) is not a type error; it just
    means "unset"."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"malformed config in {p}: {field} must be a string, got {value!r}")
    return value


def load_config(path: Path | None = None) -> RunnerConfig:
    """Missing file -> default_config(). Malformed TOML, or a value of the
    wrong type -> ValueError naming the path (tomllib.TOMLDecodeError is a
    ValueError subclass; we re-raise with the path attached since the
    original message doesn't carry it)."""
    p = path if path is not None else CONFIG_PATH
    if not p.exists():
        return default_config()
    try:
        data = tomllib.loads(p.read_text(encoding="utf-8"))
    except tomllib.TOMLDecodeError as e:
        raise ValueError(f"malformed TOML in {p}: {e}") from e

    defaults_sec = data.get("defaults") or {}
    google_sec = data.get("google") or {}
    microsoft_sec = data.get("microsoft") or {}
    poll_sec = data.get("poll") or {}

    google = {}
    for L in ("a", "b", "c"):
        v = _as_str(google_sec.get(L), f"google.{L}", p)
        if v:
            google[L] = v

    microsoft = {}
    for L in ("a", "b", "c"):
        v = _as_str(microsoft_sec.get(L), f"microsoft.{L}", p)
        if v:
            microsoft[L] = v

    # Legacy `[microsoft].primary = "<email>"` (pre-letter schema, an @
    # value) stays readable: it maps onto letter "a" — UNLESS [microsoft].a
    # is ALSO explicitly set to something else, in which case the explicit
    # letter wins (RULING: explicit [microsoft].a beats a legacy
    # email-shaped primary; the legacy value is then simply discarded).
    raw_primary = _as_str(microsoft_sec.get("primary"), "microsoft.primary", p) or "a"
    if "@" in raw_primary:
        if "a" not in microsoft:
            microsoft["a"] = raw_primary
        microsoft_primary = "a"
    else:
        microsoft_primary = raw_primary

    provider = _as_str(defaults_sec.get("provider"), "defaults.provider", p) or "google"
    if provider not in PROVIDERS:
        raise ValueError(
            f"defaults.provider in {p} must be one of {', '.join(PROVIDERS)}, got {provider!r}"
        )

    return RunnerConfig(
        target=_as_str(defaults_sec.get("target"), "defaults.target", p) or "dev",
        provider=provider,
        google=google,
        google_primary=_as_str(google_sec.get("primary"), "google.primary", p) or "a",
        microsoft=microsoft,
        microsoft_primary=microsoft_primary,
        microsoft_attendee=_as_str(microsoft_sec.get("attendee"), "microsoft.attendee", p) or "",
        microsoft_msa=_as_str(microsoft_sec.get("msa"), "microsoft.msa", p) or "",
        microsoft_b_upn=_as_str(microsoft_sec.get("b_upn"), "microsoft.b_upn", p) or "",
        google_delegation_client=_as_str(google_sec.get("delegation_client"), "google.delegation_client", p)
        or DEFAULT_DELEGATION_CLIENT,
        microsoft_delegation_client=_as_str(microsoft_sec.get("delegation_client"),
                                            "microsoft.delegation_client", p) or DEFAULT_DELEGATION_CLIENT,
        poll_invitee_a_set=_as_str(poll_sec.get("invitee_a"), "poll.invitee_a", p) or "",
        poll_invitee_b_set=_as_str(poll_sec.get("invitee_b"), "poll.invitee_b", p) or "",
        local_parallel=_local_parallel(defaults_sec.get("local_parallel"), p),
    )


def _normalize_microsoft_primary(cfg: RunnerConfig) -> tuple[str, dict[str, str]]:
    """SHOULD-FIX (Opus review): the letter invariant used to live only in
    load_config, so a hand-built RunnerConfig (constructed directly, never
    round-tripped through load_config) with an email-shaped
    microsoft_primary would make save_config write the legacy form the docs
    promise is never written. Mirrors load_config's own legacy-mapping rule
    exactly: a blank primary defaults to "a"; an email-shaped primary maps
    onto letter "a" (written into the returned microsoft dict) UNLESS "a" is
    already set to something, in which case the explicit "a" wins and the
    email is discarded; a letter-shaped primary passes through unchanged.
    Anything else (not blank, not a/b/c, not email-shaped) is junk — raises
    ValueError naming the field, the same posture as a malformed hand-edited
    config file (_as_str's ValueErrors)."""
    raw = (cfg.microsoft_primary or "").strip()
    microsoft = dict(cfg.microsoft)
    if not raw:
        return "a", microsoft
    if "@" in raw:
        if not microsoft.get("a"):
            microsoft["a"] = raw
        return "a", microsoft
    letter = raw.lower()
    if letter not in ("a", "b", "c"):
        raise ValueError(
            f"RunnerConfig.microsoft_primary must be a letter (a/b/c) or an email, got {raw!r}"
        )
    return letter, microsoft


def save_config(cfg: RunnerConfig, path: Path | None = None) -> None:
    """Hand-serialised writer for the exact schema `load_config` parses and
    the design doc's §Config file documents — stdlib has no TOML writer, and
    this is the only schema this file ever needs to speak.

    Only fields the operator actually SET are written: an unset poll invitee
    (poll_invitee_a_set/poll_invitee_b_set — NOT the derived .poll_invitee_a/b
    properties) is left out of the file entirely rather than written as its
    derived value, so a later edit to google.b/.c keeps flowing through on
    the next load instead of being frozen by a save that happened to occur
    first."""
    p = path if path is not None else CONFIG_PATH
    local_parallel = _local_parallel(cfg.local_parallel, p)
    p.parent.mkdir(parents=True, exist_ok=True)

    lines = ["[defaults]", f"target = {_toml_str(cfg.target)}",
             f"provider = {_toml_str(cfg.provider)}"]
    if local_parallel != DEFAULT_LOCAL_PARALLEL:
        lines.append(f"local_parallel = {local_parallel}")
    lines += ["", "[google]"]
    for L in ("a", "b", "c"):
        v = cfg.google.get(L, "")
        if v:
            lines.append(f"{L} = {_toml_str(v)}")
    lines.append(f"primary = {_toml_str(cfg.google_primary)}")
    if cfg.google_delegation_client and cfg.google_delegation_client != DEFAULT_DELEGATION_CLIENT:
        lines.append(f"delegation_client = {_toml_str(cfg.google_delegation_client)}")

    microsoft_primary, microsoft = _normalize_microsoft_primary(cfg)
    lines += ["", "[microsoft]"]
    for L in ("a", "b", "c"):
        v = microsoft.get(L, "")
        if v:
            lines.append(f"{L} = {_toml_str(v)}")
    lines.append(f"primary = {_toml_str(microsoft_primary)}")
    lines.append(f"attendee = {_toml_str(cfg.microsoft_attendee)}")
    if cfg.microsoft_msa:
        lines.append(f"msa = {_toml_str(cfg.microsoft_msa)}")
    if cfg.microsoft_b_upn:
        lines.append(f"b_upn = {_toml_str(cfg.microsoft_b_upn)}")
    if cfg.microsoft_delegation_client and cfg.microsoft_delegation_client != DEFAULT_DELEGATION_CLIENT:
        lines.append(f"delegation_client = {_toml_str(cfg.microsoft_delegation_client)}")

    if cfg.poll_invitee_a_set or cfg.poll_invitee_b_set:
        lines += ["", "[poll]"]
        if cfg.poll_invitee_a_set:
            lines.append(f"invitee_a = {_toml_str(cfg.poll_invitee_a_set)}")
        if cfg.poll_invitee_b_set:
            lines.append(f"invitee_b = {_toml_str(cfg.poll_invitee_b_set)}")

    p.write_text("\n".join(lines) + "\n", encoding="utf-8")


# =============================================================================
# Identity model
# =============================================================================


@dataclass(frozen=True)
class IdentityTokens:
    slot: str                  # "google:a" | "google:b" | "google:c" |
                                # "microsoft:a" | "microsoft:b" | "microsoft:c" |
                                # "microsoft:msa" (the [microsoft].msa personal
                                # account), "google:a-dlg" | "microsoft:a-dlg"
                                # (account A under the delegation client) —
                                # nine slots total; NEVER a sentinel like
                                # "microsoft:primary" (the registry resolves
                                # that sentinel to a concrete letter via
                                # cfg.microsoft_primary before it reaches here).
    bearer: str
    refresh: str
    email: str                 # the expected email (config cast wins; env
                                # <L>_EXPECTED_EMAIL fills a letter only when
                                # config leaves it empty — config anchors
                                # WRONG_ACCOUNT, never a stale env export)
    client_id: str = DEFAULT_CLIENT_ID
    minted_at: datetime | None = None


class IdentityState(enum.Enum):
    ABSENT = "ABSENT"
    FRESH = "FRESH"
    VALID = "VALID"
    BEARER_EXPIRED = "BEARER_EXPIRED"
    STALE = "STALE"
    WRONG_ACCOUNT = "WRONG_ACCOUNT"
    PROBE_ERROR = "PROBE_ERROR"


@dataclass(frozen=True)
class IdentityStatus:
    slot: str
    state: IdentityState
    detail: str
    login_hint: str | None = None


@dataclass(frozen=True)
class SeedReport:
    """seed_identities()'s return shape (the plan leaves this to us — see the
    WP2 implementer's report for why a single dataclass beats a bare tuple).

    identities  slot -> IdentityTokens, for every fully-occupied slot.
    partial     slot -> "missing X, Y" for a GOOGLE LETTER slot with a
                genuine half-finished ENV EXPORT attempt (at least one of
                <L>_BEARER/<L>_REFRESH/<L>_EXPECTED_EMAIL is present, but the
                slot isn't fully occupied) — a typo'd partial export reads as
                a diagnosable detail instead of plain ABSENT. A letter whose
                email is known only via config, with NO env var touched at
                all, is never partial (config knowing an email isn't an
                attempted export). A slot that a SCHEDULER_* triple later
                completes is removed from here even if the letter loop had
                flagged it — occupied always wins over partial.
    warnings    caller-displayable one-line notices that don't attach to any
                single slot: an EXPECTED_TEST_ACCOUNT that matches nothing in
                the config cast, or a SCHEDULER_* triple that lost a
                same-slot collision to a letter triple with a DIFFERENT
                bearer (same bearer = no real conflict, no warning)."""
    identities: dict[str, IdentityTokens]
    partial: dict[str, str]
    warnings: tuple[str, ...] = ()


def parse_minted_at(value: str | None) -> datetime | None:
    """ISO 8601, tolerant of a trailing 'Z'. Unparseable or absent -> None,
    never raises — an old shell without *_MINTED_AT, or a hand-typed export,
    must degrade to "expiry unknown", not crash the identity pane."""
    if not value:
        return None
    v = value.strip()
    if not v:
        return None
    if v.endswith("Z") or v.endswith("z"):
        v = v[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _classify_scheduler_slot(expected_account: str, cfg: RunnerConfig) -> str | None:
    """EXPECTED_TEST_ACCOUNT (casefolded) matched against the config cast: any
    google letter's email -> "google:<letter>"; any microsoft letter's email
    -> "microsoft:<letter>" (never the "microsoft:primary" sentinel —
    IdentityTokens.slot never holds one). No match -> None (caller surfaces a
    warning)."""
    target = expected_account.strip().casefold()
    if not target:
        return None
    for L in ("a", "b", "c"):
        email = cfg.google.get(L, "").strip()
        if email and email.casefold() == target:
            return f"google:{L}"
    for L in ("a", "b", "c"):
        email = cfg.microsoft.get(L, "").strip()
        if email and email.casefold() == target:
            return f"microsoft:{L}"
    return None


_MIGRATED_SUFFIXES = ("_BEARER", "_REFRESH", "_CLIENT_ID", "_MINTED_AT")
_SCHEDULER_TOKEN_KEYS = ("SCHEDULER_BEARER", "SCHEDULER_REFRESH_TOKEN", "SCHEDULER_CLIENT_ID",
                         "SCHEDULER_MINTED_AT")


def migrate_delegation_env(environ: Mapping[str, str]) -> tuple[dict[str, str], tuple[str, ...]]:
    """D1's seeding migration, applied to a COPY of `environ` (never the
    caller's mapping, never the shell): an A_* (or MS_A_*) export whose
    _CLIENT_ID is set and isn't smoke-cli was minted for delegation-smoke,
    so it becomes the a-dlg slot's A_DLG_* (MS_A_DLG_*) family and the plain
    A slot reads as not signed in. When the a-dlg family is already exported,
    that one wins and the stray A_* tokens are dropped. _EXPECTED_EMAIL stays
    (it is still account A's address). Returns (new environ, one note per
    migrated family) — notes name variables and the client, never a token.
    Idempotent: a migrated environ has no A_* token left to move.

    A SCHEDULER_* triple (mint-token.py's primary identity) holding the same
    bearer as a moved or dropped A_* family is dropped too: seeded, it would
    land the gated token back on <provider>:a as smoke-cli, probe FRESH and
    be skipped by `M` (review fix 1). EXPECTED_TEST_ACCOUNT stays."""
    out = dict(environ)
    notes: list[str] = []
    gated_bearers: set[str] = set()
    for prefix, provider in (("", "google"), ("MS_", "microsoft")):
        stem, dlg_stem = f"{prefix}A", f"{prefix}{DLG_ENV_LETTER}"
        client = (out.get(f"{stem}_CLIENT_ID") or "").strip()
        if not client or client == DEFAULT_CLIENT_ID:
            continue
        slot, dlg_slot = f"{provider}:a", f"{provider}:{DLG_LETTER}"
        if (out.get(f"{dlg_stem}_BEARER") or "").strip():
            notes.append(f"{stem}_* was minted under client {client!r}, not {DEFAULT_CLIENT_ID}: ignored, "
                         f"since {dlg_stem}_* already holds {dlg_slot}; {slot} needs a sign-in")
        else:
            for suffix in _MIGRATED_SUFFIXES:
                if f"{stem}{suffix}" in out:
                    out[f"{dlg_stem}{suffix}"] = out[f"{stem}{suffix}"]
            notes.append(f"{stem}_* was minted under client {client!r}, not {DEFAULT_CLIENT_ID}: it is "
                         f"now {dlg_slot}; {slot} needs a sign-in")
        gated_bearers.add((out.get(f"{stem}_BEARER") or "").strip())
        for suffix in _MIGRATED_SUFFIXES:
            out.pop(f"{stem}{suffix}", None)
    scheduler_bearer = (out.get("SCHEDULER_BEARER") or "").strip()
    if scheduler_bearer and scheduler_bearer in gated_bearers:
        for key in _SCHEDULER_TOKEN_KEYS:
            out.pop(key, None)
        notes.append("SCHEDULER_* held the same delegation-client token as A_*: ignored, so it can't "
                     "seed the smoke-cli A slot")
    return out, tuple(notes)


def seed_identities(environ: Mapping[str, str], cfg: RunnerConfig) -> SeedReport:
    """Build one in-memory IdentityTokens per occupied slot from the runner's
    own process environment. Two idioms, letter triples processed first so
    they win any same-slot collision (see SeedReport docstring):

      <L>_BEARER/<L>_REFRESH/<L>_EXPECTED_EMAIL (+_CLIENT_ID/_MINTED_AT)
        for L in A, B, C -> google:a / google:b / google:c. A slot is
        occupied iff BOTH bearer and refresh are non-empty AND an email is
        known (cfg.google[<l>] wins; env <L>_EXPECTED_EMAIL only fills a
        letter config leaves empty — config is the WRONG_ACCOUNT comparison
        anchor, so a stale env export must never silently re-anchor it).

      MS_<L>_BEARER/MS_<L>_REFRESH/MS_<L>_EXPECTED_EMAIL
        (+MS_<L>_CLIENT_ID/MS_<L>_MINTED_AT) for L in A, B, C -> microsoft:a /
        microsoft:b / microsoft:c (Decision 3, distinct env family so one
        shell can hold both casts at once). Identical occupancy/partial
        rules as the Google letters, against cfg.microsoft instead of
        cfg.google.

      A_DLG_BEARER/A_DLG_REFRESH(/_EXPECTED_EMAIL/_CLIENT_ID/_MINTED_AT) and
        MS_A_DLG_* -> google:a-dlg / microsoft:a-dlg, account A under the
        delegation client (email: cfg.<provider>["a"]). Before anything is
        read, migrate_delegation_env moves an A_*/MS_A_* export minted
        under a non-smoke-cli client onto these families (one warning each).

      MS_MSA_BEARER/MS_MSA_REFRESH/MS_MSA_EXPECTED_EMAIL
        (+MS_MSA_CLIENT_ID/MS_MSA_MINTED_AT) -> microsoft:msa, the personal
        Microsoft account ([microsoft].msa). Same occupancy/partial rules,
        against cfg.microsoft_msa.

      SCHEDULER_BEARER/SCHEDULER_REFRESH_TOKEN/EXPECTED_TEST_ACCOUNT
        (+SCHEDULER_CLIENT_ID/SCHEDULER_MINTED_AT) -> classified against the
        config cast (any google OR microsoft letter) by
        _classify_scheduler_slot. The stored `email` is the MATCHED config
        value (the thing it was classified against), not the raw
        EXPECTED_TEST_ACCOUNT string, so later WRONG_ACCOUNT comparisons
        compare against the canonical cast entry."""
    identities: dict[str, IdentityTokens] = {}
    partial: dict[str, str] = {}
    environ, migration_notes = migrate_delegation_env(environ)
    warnings: list[str] = list(migration_notes)

    # (env stem, config email, slot): the letters of both providers, then
    # each provider's delegation slot (account A's email, env family
    # A_DLG_* / MS_A_DLG_*), then the MSA slot ([microsoft].msa, MS_MSA_*).
    seeds = [(f"{env_prefix}{L}", cast.get(L.lower(), ""), f"{provider}:{L.lower()}")
             for env_prefix, cast, provider in (("", cfg.google, "google"), ("MS_", cfg.microsoft, "microsoft"))
             for L in _LETTERS]
    seeds += [(f"{env_prefix}{DLG_ENV_LETTER}", cast.get("a", ""), f"{provider}:{DLG_LETTER}")
              for env_prefix, cast, provider in (("", cfg.google, "google"), ("MS_", cfg.microsoft, "microsoft"))]
    seeds.append((MSA_ENV_STEM, cfg.microsoft_msa, MSA_SLOT))
    for stem, cfg_email, slot in seeds:
        bearer = (environ.get(f"{stem}_BEARER") or "").strip()
        refresh = (environ.get(f"{stem}_REFRESH") or "").strip()
        # RULING (arbitration): config is the WRONG_ACCOUNT comparison
        # anchor — env <L>_EXPECTED_EMAIL only fills a letter config
        # leaves empty. Config never loses to a stale env export.
        env_email = (environ.get(f"{stem}_EXPECTED_EMAIL") or "").strip()
        email = (cfg_email or "").strip() or env_email
        provider, letter = slot.split(":", 1)

        if bearer and refresh and email:
            client_id = (environ.get(f"{stem}_CLIENT_ID") or "").strip() or DEFAULT_CLIENT_ID
            minted_at = parse_minted_at(environ.get(f"{stem}_MINTED_AT"))
            identities[slot] = IdentityTokens(
                slot=slot, bearer=bearer, refresh=refresh, email=email,
                client_id=client_id, minted_at=minted_at,
            )
        # BLOCKING B2 (Opus review): gate on ENV presence only (bearer,
        # refresh, or the raw env_email) — NOT on the config-merged
        # `email`, which can be non-empty purely from config with zero
        # env vars touched at all. Using `email` here used to flag every
        # config-known letter as "partial" even when the operator
        # exported nothing for it.
        elif bearer or refresh or env_email:
            missing = []
            if not bearer:
                missing.append(f"{stem}_BEARER")
            if not refresh:
                missing.append(f"{stem}_REFRESH")
            if not email:
                missing.append(f"config {provider}.{letter} (or {stem}_EXPECTED_EMAIL)")
            partial[slot] = "missing " + ", ".join(missing)

    scheduler_bearer = (environ.get("SCHEDULER_BEARER") or "").strip()
    scheduler_refresh = (environ.get("SCHEDULER_REFRESH_TOKEN") or "").strip()
    expected_account = (environ.get("EXPECTED_TEST_ACCOUNT") or "").strip()

    if scheduler_bearer and scheduler_refresh and expected_account:
        matched_slot = _classify_scheduler_slot(expected_account, cfg)
        if matched_slot is None:
            warnings.append(
                f"SCHEDULER_* env present but {expected_account!r} is not in the "
                f"config cast — edit config"
            )
        else:
            matched_provider, matched_letter = matched_slot.split(":", 1)
            matched_cast = cfg.microsoft if matched_provider == "microsoft" else cfg.google
            matched_email = matched_cast.get(matched_letter, "")
            client_id = (environ.get("SCHEDULER_CLIENT_ID") or "").strip() or DEFAULT_CLIENT_ID
            minted_at = parse_minted_at(environ.get("SCHEDULER_MINTED_AT"))
            scheduler_tokens = IdentityTokens(
                slot=matched_slot, bearer=scheduler_bearer, refresh=scheduler_refresh,
                email=matched_email, client_id=client_id, minted_at=minted_at,
            )
            existing = identities.get(matched_slot)
            if existing is None:
                identities[matched_slot] = scheduler_tokens
            elif existing.bearer != scheduler_bearer:
                warnings.append(
                    f"{matched_slot}: SCHEDULER_* is also present with a different "
                    f"bearer for this slot — the letter identity wins"
                )

    # BLOCKING B2 (Opus review): a slot can start out partial from the
    # letter loop (e.g. B_BEARER alone, no refresh/email) and then get
    # completed by a SCHEDULER_* triple classified onto that same slot — the
    # slot is genuinely occupied at that point, so it must not also still
    # read as partial.
    for slot in list(partial):
        if slot in identities:
            del partial[slot]

    return SeedReport(identities=identities, partial=partial, warnings=tuple(warnings))


# =============================================================================
# classify() — probe truth wins over minted_at math
# =============================================================================


def _ttl_remaining(minted_at: datetime, now: datetime) -> tuple[float, float]:
    """(bearer_remaining_s, refresh_remaining_s) at `now`, from `minted_at`.
    Pure arithmetic — exposed so the 90-day refresh edge is directly
    testable without needing the bearer to also still be alive (it never is,
    at 90 days: the bearer TTL is 1 hour).

    MINOR M1 (Opus review): `minted_at` is always UTC-aware here (it only
    ever comes from parse_minted_at, which stamps a zone), but `now` is
    caller-supplied and classify()'s pinned signature can't enforce
    awareness — a naive `now - aware minted_at` raises TypeError. Normalise
    ANY naive operand to UTC rather than trust the caller; classify() must
    never raise regardless of what it's handed."""
    if minted_at.tzinfo is None:
        minted_at = minted_at.replace(tzinfo=timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    elapsed = (now - minted_at).total_seconds()
    return ACCESS_TTL_S - elapsed, REFRESH_TTL_DAYS * 86400 - elapsed


def _emails_match(got: str, expected: str) -> bool:
    """Case-insensitive, both sides required non-empty (Google echoes back
    the account's own casing; empty is never a match). Same mailbox only:
    classify() still flags a case-only difference as CASE_MISMATCH."""
    g = (got or "").strip().casefold()
    e = (expected or "").strip().casefold()
    return bool(g) and bool(e) and g == e


def slot_provider(slot: str) -> str:
    """The provider half of a "provider:letter" slot string, e.g.
    "microsoft" for "microsoft:a"."""
    return slot.split(":", 1)[0]


def classify(tokens: IdentityTokens | None, probe: ProbeResult | None, now: datetime) -> IdentityStatus:
    """tokens is None -> ABSENT (slot is unknown here; the caller — which
    already knows which slot it asked about — is expected to stamp the
    correct `.slot` onto the result via dataclasses.replace when needed).
    `login_hint` is always None here: computing a login command needs a
    RunnerConfig and a target URL, neither of which this function takes per
    the pinned signature — the caller attaches login_hint via
    login_command() for any state that warrants one."""
    if tokens is None:
        return IdentityStatus(slot="", state=IdentityState.ABSENT, detail="not seeded")

    slot = tokens.slot

    if probe is None or probe.status is None:
        detail = "not probed yet" if probe is None else "probe failed (network/timeout/non-JSON)"
        return IdentityStatus(slot=slot, state=IdentityState.PROBE_ERROR, detail=detail)

    if probe.status == 200:
        body = probe.body if isinstance(probe.body, dict) else {}
        got_email = body.get("email")

        # MINOR M2 (Opus review): no usable (non-empty string) email in the
        # body is not evidence of a WRONG account — it's an unreadable
        # probe (e.g. an HTML interstitial probe_whoami couldn't parse as
        # JSON, landing here as body={}). WRONG_ACCOUNT must mean "we read
        # an email and it didn't match", not "we couldn't read one at all".
        if not isinstance(got_email, str) or not got_email.strip():
            return IdentityStatus(
                slot=slot, state=IdentityState.PROBE_ERROR,
                detail="probe 200 but no usable email in the body (non-JSON/interstitial?)",
            )

        # NIT (Opus review): the provider check runs BEFORE the email match
        # check. WP0's additive `provider` field on GET /v1/whoami identifies
        # the ROOT CAUSE when a bearer is on the wrong slot entirely (e.g. a
        # Google bearer accidentally seeded onto a microsoft:* slot) — that
        # should be reported as a provider mismatch, not as an incidental
        # email mismatch (a different account happening to be configured for
        # that slot too). A body without the field (older worker) keeps
        # today's behaviour — never treated as a mismatch, falls through to
        # the ordinary email check below.
        got_provider = body.get("provider")
        expected_provider = slot_provider(slot)
        if isinstance(got_provider, str) and got_provider and got_provider != expected_provider:
            return IdentityStatus(
                slot=slot, state=IdentityState.WRONG_ACCOUNT,
                detail=f"probe reports provider {got_provider!r}, but slot {slot!r} expects "
                       f"{expected_provider!r}",
            )

        if not _emails_match(got_email, tokens.email):
            return IdentityStatus(
                slot=slot, state=IdentityState.WRONG_ACCOUNT,
                detail=f"probe authenticates as {got_email!r}, expected {tokens.email!r}",
            )
        # The same mailbox, but the harnesses compare whoami's email to the
        # expected email EXACTLY (it is a D1 subject key;
        # _smoke_lib.check_whoami_body), so every run's preflight would fail
        # on it. Not a usable identity, and not a different account either.
        if got_email.strip() != (tokens.email or "").strip():
            return IdentityStatus(
                slot=slot, state=IdentityState.WRONG_ACCOUNT,
                detail=f"CASE_MISMATCH: probe authenticates as {got_email!r}, expected {tokens.email!r} "
                       f"(the harnesses compare exactly: fix the expected email's case)",
            )

        if tokens.minted_at is not None:
            bearer_remaining, refresh_remaining = _ttl_remaining(tokens.minted_at, now)
            if bearer_remaining > 0:
                bearer_m = int(bearer_remaining // 60)
                refresh_d = int(refresh_remaining // 86400)
                return IdentityStatus(
                    slot=slot, state=IdentityState.FRESH,
                    detail=f"bearer {bearer_m}m · refresh {refresh_d}d",
                )
            return IdentityStatus(
                slot=slot, state=IdentityState.VALID,
                detail="probe ok — mint-time math says the bearer is expired, but "
                       "the server still accepts it",
            )

        return IdentityStatus(
            slot=slot, state=IdentityState.VALID,
            detail="probe ok — expiry unknown (no *_MINTED_AT)",
        )

    body = probe.body if isinstance(probe.body, dict) else {}
    error = body.get("error")

    # MINOR M3 (Opus review, supersedes the earlier ">= 500" arbitration
    # ruling): only the two named 401 forms and "any other 4xx" are TOKEN
    # verdicts. Anything else non-200 — below 400 (204, 302: not a success
    # this code understands, but also not a rejection) or >= 500 (a server
    # fault) — is not a token verdict either way and must never render
    # "re-mint needed".
    if probe.status < 400 or probe.status >= 500:
        return IdentityStatus(
            slot=slot, state=IdentityState.PROBE_ERROR,
            detail=f"probe {probe.status} — not a token verdict",
        )
    if probe.status == 401 and error == "expired_token":
        return IdentityStatus(
            slot=slot, state=IdentityState.BEARER_EXPIRED,
            detail="probe 401 expired_token — harness refresh will recover",
        )
    if probe.status == 401 and error in ("revoked_token", "invalid_token"):
        return IdentityStatus(
            slot=slot, state=IdentityState.STALE,
            detail=f"probe 401 {error} — re-mint needed",
        )
    # A 4xx WITHOUT the worker's {"error": "..."} body never came from the
    # bearer middleware — it's the edge answering (Cloudflare BIC/WAF 1010,
    # an Access page, an HTML interstitial): not a token verdict, and never
    # "re-mint needed" (a Cloudflare-fronted smoke host did exactly this to
    # the old urllib UA).
    if not isinstance(error, str) or not error:
        return IdentityStatus(
            slot=slot, state=IdentityState.PROBE_ERROR,
            detail=f"probe {probe.status} with no error body — an edge block (WAF/BIC/Access?), "
                   f"not a token verdict",
        )
    # Any other 4xx carrying a worker error (a 401 with an unrecognised
    # error, a 403 no_subject) — re-mint is a safe recovery even if the
    # actual cause was transient.
    return IdentityStatus(
        slot=slot, state=IdentityState.STALE,
        detail=f"probe {probe.status} {error!r} — re-mint needed",
    )


# =============================================================================
# probe_whoami — GET /v1/whoami, side-effect-free
# =============================================================================


@dataclass(frozen=True)
class ProbeResult:
    status: int | None   # None means the request itself never got a response
    body: dict


def probe_whoami(url: str, bearer: str, timeout: float = 10.0) -> ProbeResult:
    """GET {url}/v1/whoami with the given bearer. Mirrors mu-smoke-login's
    fetch_whoami posture: stdlib urllib only, a transport hiccup never
    raises — it degrades to ProbeResult(status=None, body={}) so a probe
    failure can only ever warn the identity pane, never crash it. The JSON
    body is read even on a 401 (urllib raises HTTPError there; its .read()
    still carries the {"error": "..."} the auth middleware sent)."""
    # Explicit User-Agent: a Cloudflare-fronted smoke host's zone answers
    # urllib's default "Python-urllib/3.x" with a Cloudflare 1010 block (HTTP
    # 403, text/plain "error code: 1010") before the worker sees the request
    # — which the pane used to render as STALE for a perfectly good token.
    # The harnesses (httpx) were never blocked.
    req = urllib.request.Request(
        f"{url.rstrip('/')}/v1/whoami",
        headers={
            "Authorization": f"Bearer {bearer}",
            "Accept": "application/json",
            "User-Agent": "optical-smoke-runner/1 (bin/smoke-runner.py identity probe)",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            raw = resp.read()
    except urllib.error.HTTPError as e:
        status = e.code
        raw = e.read()
    except (urllib.error.URLError, TimeoutError, OSError):
        return ProbeResult(status=None, body={})

    try:
        body = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        body = {}
    if not isinstance(body, dict):
        body = {}
    return ProbeResult(status=status, body=body)


# =============================================================================
# login_command — the exact copy-ready command per slot
# =============================================================================


def slot_env_stem(slot: str) -> str:
    """The env-var stem a login-capable slot's token family lives under:
    google:<l> -> "<L>", microsoft:<l> -> "MS_<L>", google:a-dlg ->
    "A_DLG", microsoft:a-dlg -> "MS_A_DLG", microsoft:msa -> "MS_MSA"
    (seed_identities reads the same families). Anything else (sentinels,
    "microsoft.attendee", an unknown letter) raises ValueError."""
    provider, sep, letter = slot.partition(":")
    if sep and provider in PROVIDERS:
        prefix = "MS_" if provider == "microsoft" else ""
        if letter in ("a", "b", "c"):
            return f"{prefix}{letter.upper()}"
        if letter == DLG_LETTER:
            return f"{prefix}{DLG_ENV_LETTER}"
    if slot == MSA_SLOT:
        return MSA_ENV_STEM
    raise ValueError(f"unknown identity slot {slot!r}")


def is_dlg_slot(slot: str) -> bool:
    return slot in (f"google:{DLG_LETTER}", f"microsoft:{DLG_LETTER}")


def slot_client_id(slot: str, cfg: RunnerConfig) -> str:
    """The OAuth client `slot` is always minted under (D1): the a-dlg slot's
    configured delegation client, smoke-cli for every other slot — whatever
    client the seeded env happens to carry."""
    if slot == f"google:{DLG_LETTER}":
        return (cfg.google_delegation_client or "").strip() or DEFAULT_DELEGATION_CLIENT
    if slot == f"microsoft:{DLG_LETTER}":
        return (cfg.microsoft_delegation_client or "").strip() or DEFAULT_DELEGATION_CLIENT
    return DEFAULT_CLIENT_ID


def slot_email(slot: str, cfg: RunnerConfig) -> str:
    """The config cast's email for a sign-in slot ("" when unset or not a
    sign-in slot): a letter's own, a-dlg's is account A's, the MSA's
    [microsoft].msa."""
    if slot == MSA_SLOT:
        return (cfg.microsoft_msa or "").strip()
    provider, sep, letter = slot.partition(":")
    if not sep or provider not in PROVIDERS:
        return ""
    cast = cfg.microsoft if provider == "microsoft" else cfg.google
    if letter == DLG_LETTER:
        letter = "a"
    if letter not in ("a", "b", "c"):
        return ""
    return (cast.get(letter) or "").strip()


def login_argv(slot: str, cfg: RunnerConfig, target_url: str,
               client_id: str | None = None) -> list[str]:
    """The mu-smoke-login.py argv (repo-root relative) that mints `slot`
    against `target_url`. `client_id` None = the slot's own client
    (slot_client_id). `--client-id` is added for a non-default client, and
    always for an a-dlg slot (`A_DLG`'s own default is the delegation
    client, so the command names whichever client it means).
    login_command is `eval "$(<this argv joined by spaces>)"`, so the
    copy-ready command and the runner's in-place re-mint can't drift.
    Sentinels ("google:primary", "microsoft:primary") are NOT accepted —
    the caller resolves a sentinel to a concrete letter first."""
    stem = slot_env_stem(slot)  # raises for a non-login slot
    if client_id is None:
        client_id = slot_client_id(slot, cfg)
    argv = ["bin/mu-smoke-login.py"]
    if slot == MSA_SLOT:
        argv += ["MSA", "--provider", "microsoft", "--url", target_url]
        msa = (cfg.microsoft_msa or "").strip()
        if msa:
            argv += ["--email-msa", msa]
    else:
        microsoft = stem.startswith("MS_")
        argv.append(DLG_ENV_LETTER if is_dlg_slot(slot) else stem[-1])
        if microsoft:
            argv += ["--provider", "microsoft"]
        argv += ["--url", target_url]
        cast = cfg.microsoft if microsoft else cfg.google
        for L in ("a", "b", "c"):
            v = cast.get(L, "")
            if v:
                argv += [f"--email-{L}", v]
    if client_id and (client_id != DEFAULT_CLIENT_ID or is_dlg_slot(slot)):
        argv += ["--client-id", client_id]
    if is_loopback_url(target_url):
        # A local worker: the sign-in is headless (the fake IdP), never a
        # browser on its /oauth/authorize (2026-11-18 incident).
        argv.append("--local")
    return argv


def login_command(slot: str, cfg: RunnerConfig, target_url: str,
                  client_id: str | None = None) -> str:
    """The exact copy-ready `eval "$(...)"` command for `slot` — login_argv
    joined by spaces. Sentinels ("google:primary", "microsoft:primary") are
    NOT accepted here — the caller (the registry) resolves a sentinel to a
    concrete letter via cfg.google_primary/cfg.microsoft_primary before
    asking for a command."""
    return 'eval "$(' + " ".join(login_argv(slot, cfg, target_url, client_id)) + ')"'


# =============================================================================
# parse_login_exports — mu-smoke-login.py's stdout block, read in memory
# =============================================================================

_ENV_KEY_RE = re.compile(r"[A-Z_][A-Z0-9_]*")


def parse_login_exports(stdout: str) -> dict[str, str | None]:
    """mu-smoke-login.py's stdout (`export K=V` / `unset K` lines, see its
    build_exports/merge_export_blocks) -> {K: V}, `unset` -> None. Blank
    lines are skipped. `V` goes through shlex.split and must be exactly one
    token (an unquoted value is unchanged; a future shlex.quote still
    parses). Any other line raises ValueError naming the line NUMBER only —
    never its content, which may hold a token."""
    import shlex

    out: dict[str, str | None] = {}
    for n, line in enumerate(stdout.splitlines(), start=1):
        if not line.strip():
            continue
        bad = ValueError(f"unparseable mu-smoke-login output at line {n}")
        if line.startswith("unset "):
            key = line[len("unset "):].strip()
            if not _ENV_KEY_RE.fullmatch(key):
                raise bad
            out[key] = None
            continue
        if not line.startswith("export ") or "=" not in line:
            raise bad
        key, raw = line[len("export "):].split("=", 1)
        if not _ENV_KEY_RE.fullmatch(key):
            raise bad
        try:
            parts = shlex.split(raw)
        except ValueError:
            raise bad from None
        if len(parts) != 1:
            raise bad
        out[key] = parts[0]
    return out


# =============================================================================
# scrub_secrets — belt-and-braces log-tee guard
# =============================================================================

# Tokens are exactly 43 chars of base64url (32 random bytes, no padding —
# worker/src/auth/tokens.ts:6-9). The lookarounds require a maximal run: a
# 42- or 44-char neighbour (or a longer base64 blob a harness happens to
# print) must NOT be mangled.
_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])")
# Raw provider tokens (GET /v1/calendar-access-token) have other shapes: a
# Google access token is "ya29." plus a run of [A-Za-z0-9._-]; Microsoft
# access tokens and id_tokens are JWTs, "eyJ…" header.payload[.signature]
# (the signature may be empty for an unsigned token). Masked first, so the
# 43-char rule never sees a fragment of one.
_PROVIDER_TOKEN_RE = re.compile(
    r"ya29\.[A-Za-z0-9._-]+"
    r"|(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*"
)


def scrub_secrets(text: str) -> str:
    text = _PROVIDER_TOKEN_RE.sub("[REDACTED-TOKEN]", text)
    return _TOKEN_RE.sub("[REDACTED-TOKEN]", text)
