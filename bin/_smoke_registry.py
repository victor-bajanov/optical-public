# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Declarative harness registry + env composition + result parsing for the
unified smoke runner (bin/smoke-runner.py, WP4). Pure functions, no
subprocess, no network, no Textual — fully unit-tested by
bin/test_smoke_runner_registry.py and bin/test_smoke_runner_results.py.

Import-only dependency on httpx: this module imports bin/_smoke_lib.py (for
the canonical smoke-env db ids/hosts and guard functions — never re-declare
them here), and _smoke_lib.py itself imports httpx at
module scope even though nothing in THIS module calls into httpx directly.

Layering (internal design notes, WP1 section): imports
_smoke_lib but NOT bin/_smoke_identity.py (WP2). The identity/config objects
compose_env takes are duck-typed against WP2's structural contract:
  IdentityTokens: .slot .bearer .refresh .email .client_id .minted_at
  RunnerConfig:   .target .google .google_primary .microsoft .microsoft_primary
                  .microsoft_attendee .microsoft_msa .poll_invitee_a .poll_invitee_b
                  .google_delegation_client .microsoft_delegation_client
Nothing here imports harness code, ever — harnesses are spawned as
subprocesses by WP4, never called into directly.

Provider axis (internal design notes, WP1.3): every `Mode`
declares `provider` — a concrete provider string on every registered mode
(since 2026-09-17: config-smoke/engine-smoke were `None` as "resolve-only",
but a resolve writes chunk events onto the signed-in calendar, so they
touch the provider too and now carry google + microsoft modes; `None`
remains a supported shape for a genuinely calendar-free harness).
`Target.providers` says which providers a deployment hosts; `compose_env`
blocks a mode's provider the target doesn't host, the same way it already
blocks a mode run against a target outside `Mode.targets`. Microsoft grew a
signed-in letter cast mirroring Google's (`microsoft:a/b/c`,
`microsoft:primary` a letter sentinel like `google:primary`); those letters'
tokens are seeded from a distinct `MS_<L>_*` env family so one shell can
hold both a Google and a Microsoft cast at once, but `project_identity`
still projects onto the plain `<L>_*` names every harness already reads —
no harness ever learns the `MS_` names, and project_identity itself needs
no provider awareness at all.

`Mode.advisories` is informational, mode-level advisory text (distinct from
the harness-level `Harness.advisories` and from the run_days gate, which IS
a Blocked). compose_env prefixes a missing-identity Blocked reason with it
(see compose_env step 4) so an operator sees WHY the identity is probably
missing, not just a login-command hint; the TUI (WP1.5) additionally renders
`Mode.advisories` as its own info line in the harness drawer.
"""
from __future__ import annotations

import importlib.util
import re
import shlex
import sys
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Mapping, Sequence
from urllib.parse import urlsplit

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
assert _spec and _spec.loader, "could not load _smoke_lib module"
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)


# =============================================================================
# Targets
# =============================================================================


@dataclass(frozen=True)
class Target:
    name: str
    scheduler_url: str
    db_id: str
    wrangler_env: str
    # Which providers this deployment hosts sign-in for — compose_env blocks
    # a mode whose provider isn't in this tuple (see _smoke_registry docstring
    # "Provider axis").
    providers: tuple[str, ...] = ("google",)


# dev hosts both providers (MS_PROVIDER_ENABLED="true" there), so the
# Microsoft modes run on dev, side by side with the Google ones.
# _MICROSOFT_TARGETS is where every Microsoft mode runs; _SHARED_TARGETS is
# where a Google mode that also makes sense next to them runs.
_DEV_PROVIDERS: tuple[str, ...] = ("google", "microsoft")
_MICROSOFT_TARGETS: tuple[str, ...] = ("dev",)
_SHARED_TARGETS: tuple[str, ...] = ("dev",)

# booking-smoke microsoft-decline: the owner's Sent Items are read over Graph.
_MICROSOFT_MAIL_READ_ADVISORY = ("needs MICROSOFT_MAIL_READ_SCOPE_ENABLED live on dev with "
                                 "microsoft:a re-consented — the owner's Sent Items are read "
                                 "over Graph Mail.Read")

TARGETS: dict[str, Target] = {
    "dev": Target(
        name="dev",
        scheduler_url="https://scheduler-dev.example.com",
        db_id=_smoke_lib.DEV_DB_ID,
        wrangler_env="dev",
        providers=_DEV_PROVIDERS,
    ),
}

# The local e2e stack (internal design notes, "Harness
# changes" 10): the real worker on loopback with every provider faked, so it
# hosts both. A local run is delegated whole to bin/local-smoke.py, which
# starts the stack, mints the fake cast and sets the harness env itself
# (compose_env's local branch). Last in TARGETS, so "the first target hosting
# a provider" stays a live one. The URL is local-smoke's default stack;
# SMOKE_LOCAL_PORT_BASE moves it (bin/local-smoke.py --port-base).
LOCAL_TARGET = "local"
LOCAL_DEFAULT_PORT_BASE = 18800  # bin/local-smoke.py DEFAULT_PORT_BASE (pinned by a test)
LOCAL_PORT_BASE_VAR = "SMOKE_LOCAL_PORT_BASE"
LOCAL_SMOKE_SCRIPT = "bin/local-smoke.py"
TARGETS[LOCAL_TARGET] = Target(
    name=LOCAL_TARGET,
    scheduler_url=f"http://127.0.0.1:{LOCAL_DEFAULT_PORT_BASE}",
    db_id=_smoke_lib.LOCAL_DB_ID,
    wrangler_env=LOCAL_TARGET,
    providers=("google", "microsoft"),
)
# engine-smoke phases that need the solver container, which the local stack
# doesn't run: no local twin (bin/engine-smoke.py LIVE_ONLY_PHASES, pinned by
# a test).
LIVE_ONLY_ENGINE_PHASES = ("container", "shadow", "fallback")


def is_local(target: str) -> bool:
    return target == LOCAL_TARGET


def mode_runs_on(mode: "Mode", target: str) -> bool:
    """Whether `mode` may run on `target`: its own Mode.targets, and every
    mode on `local` (one stack mirrors whichever env block the provider
    needs)."""
    return is_local(target) or target in mode.targets


def has_local_twin(harness: "Harness", mode: str, args: Sequence[str] = ()) -> bool:
    """Whether a run of `harness`/`mode` with these args (a custom run's
    own, else the mode's) has a local equivalent: everything except
    engine-smoke pinned to a container phase, and reset-smoke-env (a reset,
    not a check: locally the fixture's mint runs it and a snapshot restores
    it, so no run of its own is ever recorded)."""
    if harness.name == "reset-smoke-env":
        return False
    if harness.name == "engine-smoke":
        all_args = (*_find_mode(harness, mode).args, *args)
        if any(v in LIVE_ONLY_ENGINE_PHASES for v in _flag_values(all_args, "--phase")):
            return False
    return True


def local_result_key(harness: "Harness", mode: str) -> str:
    """The run's key in worker/.local-e2e/results.json, as bin/local-smoke.py
    writes it: `<script file>|<provider>`, plus `|<profile>` for a harness
    that runs under a local-smoke profile, plus local_key_suffix of the
    mode's args (booking-smoke's decline mode, meeting-smoke's 3 accounts)."""
    found = _find_mode(harness, mode)
    key = f"{Path(harness.script).name}|{found.provider or 'google'}"
    if harness.local_profile:
        key += f"|{harness.local_profile}"
    return key + local_key_suffix(found.args)


# A mode-selecting flag with a non-default value picks a different check
# (booking-smoke's base vs decline, meeting-smoke's 2 vs 3 accounts), so it
# keeps its own results.json key. Each flag's default is the run without it:
# `--mode base` and `--accounts 2` are the same checks as no flag.
_LOCAL_KEY_DEFAULTS = (("--mode", "base"), ("--accounts", "2"))


def local_key_suffix(args: Sequence[str]) -> str:
    """`|<flag>=<value>` for each of _LOCAL_KEY_DEFAULTS' flags that `args`
    give a non-default value (the last one wins, as in argparse), in that
    order, else "": `|mode=decline`, `|accounts=3`. bin/local-smoke.py
    appends it to the results.json key it writes, and local_result_key to
    the one it looks up."""
    out = ""
    for flag, default in _LOCAL_KEY_DEFAULTS:
        values = [v for v in _flag_values(tuple(args), flag) if isinstance(v, str)]
        if values and values[-1] != default:
            out += f"|{flag.lstrip('-')}={values[-1]}"
    return out


def local_argv(harness: "Harness", mode: str, args: Sequence[str],
               base_env: Mapping[str, str]) -> tuple[str, ...]:
    """`uv run bin/local-smoke.py` running `harness` with `args` on the
    mode's provider. The port base comes from SMOKE_LOCAL_PORT_BASE (default
    local-smoke's own); the run spec is one shell-quoted argument, last."""
    raw = (base_env.get(LOCAL_PORT_BASE_VAR) or "").strip()
    if raw and not raw.isdigit():
        raise Blocked(f"{LOCAL_PORT_BASE_VAR}={raw!r} is not a port number")
    port_base = raw or str(LOCAL_DEFAULT_PORT_BASE)
    provider = _find_mode(harness, mode).provider or "google"
    spec = shlex.join([Path(harness.script).name, *args])
    profile = ("--profile", harness.local_profile) if harness.local_profile else ()
    fixture = ("--fixture", harness.local_fixture) if harness.local_fixture else ()
    return ("uv", "run", LOCAL_SMOKE_SCRIPT, "--provider", provider, "--port-base", port_base, *profile, *fixture,
            spec)


# =============================================================================
# Harness registry
# =============================================================================


# Sentinel used as a Mode.identities value for the single-identity harnesses
# (regression-smoke, reset-smoke-env) whose SCHEDULER_* projection must come
# from whichever google letter the operator has configured as primary
# (RunnerConfig.google_primary) rather than a fixed letter — resolved by
# _resolve_slot() at compose_env time. The microsoft mode of those same
# harnesses uses the mirror sentinel "microsoft:primary", resolved the same
# way off RunnerConfig.microsoft_primary (a letter, like google_primary) —
# Microsoft is no longer a single fixed identity; see the module docstring's
# "Provider axis" note.
_GOOGLE_PRIMARY_SENTINEL = "google:primary"
_MICROSOFT_PRIMARY_SENTINEL = "microsoft:primary"
# The personal-Microsoft-account slot ([microsoft].msa) and the env prefix it
# is projected under (MS_MSA_*). Mirrors _smoke_identity.MSA_SLOT/MSA_ENV_STEM
# (duplicated, not imported: the layering rule above).
_MSA_SLOT = "microsoft:msa"
_MSA_PREFIX = "MS_MSA"
# The delegation slot (internal design notes D1):
# account A minted under the delegation client, env family A_DLG_*/MS_A_DLG_*.
# Mirrors _smoke_identity's DLG_* constants (duplicated, the layering rule).
# Only delegation-smoke projects it, as its A.
_DLG_LETTER = "a-dlg"
_DLG_ENV_LETTER = "A_DLG"
_GOOGLE_DLG_SLOT = "google:a-dlg"
_MICROSOFT_DLG_SLOT = "microsoft:a-dlg"
_DEFAULT_DELEGATION_CLIENT = "smoke-cli-delegation"


@dataclass(frozen=True)
class Mode:
    name: str
    args: tuple[str, ...] = ()
    identities: dict[str, str] = field(default_factory=dict)  # env-var prefix -> slot (or a primary sentinel)
    targets: tuple[str, ...] = ()
    needs: tuple[str, ...] = ()
    levels: tuple[str, ...] | None = None  # per-mode override of Harness.levels/default_levels (meeting-smoke)
    # Which provider this mode exercises. None means the harness never
    # touches a calendar, so no target-hosts-provider gate applies and no
    # --provider is ever appended to argv — a supported shape no registered
    # harness uses since 2026-09-17 (Decision 8 amended: config-smoke and
    # engine-smoke resolve, and a resolve writes onto the provider's
    # calendar). Every registered mode names one explicitly.
    provider: str | None = None
    # Purely informational, mode-level advisory text (e.g. meeting-smoke's
    # Microsoft modes: "needs a work tenant ..."), shown alongside the
    # harness-level `Harness.advisories` but never raised as a Blocked —
    # distinct from the run_days advisory gate, which IS overridable/Blocked.
    advisories: tuple[str, ...] = ()
    # Per-mode result grammar (R7): a mode whose output isn't the harness's
    # usual grammar (regression-smoke's --webhook-check/--feed-check print
    # "<mode> OK:" lines, no level table) names its own parser, exit
    # convention and all-skipped markers. None = the harness's own.
    parser: str | None = None
    exit_convention: str | None = None
    all_skipped_markers: tuple[str, ...] | None = None


@dataclass(frozen=True)
class Preset:
    """One debug preset the runner's "Run with args…" modal offers for a
    harness row (internal design notes, "Run with args"). `flag` is a
    real argparse option of the harness script (pinned by
    test_every_preset_names_a_flag_its_harness_parses); `value` is None for
    a boolean flag, else the text placed after it, where "{next_monday}"
    expands to the Monday after today (YYYY-MM-DD). Applying a preset
    replaces every occurrence of `flag` already in the args (apply_preset)."""

    flag: str
    value: str | None = None
    help: str = ""


_NEXT_MONDAY = "{next_monday}"


@dataclass(frozen=True)
class Harness:
    name: str
    script: str
    modes: tuple[Mode, ...]
    levels: tuple[str, ...] = ()          # every selectable label (includes e.g. regression's "owned-meetings")
    default_levels: tuple[str, ...] | None = None  # the subset run when levels=None/omitted; falls back to `levels`
    levels_flag: str = "--levels"
    needs: tuple[str, ...] = ()
    run_days: str | None = None
    advisories: tuple[str, ...] = ()
    exit_convention: str = "pass01"
    parser: str = "dash"
    interactive: bool = False
    # Levels that destroy an identity's OAuth tokens server-side (multiuser's
    # M7 offboards B, revoking B's refresh token — any later run projecting
    # B_* then dies in preflight with a 400 on /oauth/token until B is
    # re-minted). The runner's queue planner (smoke-runner.plan_queue) defers
    # these behind every other queued run, splitting the harness invocation
    # in two when needed. Must be a subset of `levels`.
    token_destructive_levels: tuple[str, ...] = ()
    # Which identity PREFIXES (e.g. "B") a token_destructive_levels run
    # destroys — harness-level because the prefix is stable across modes,
    # even though the concrete slot behind it isn't (multiuser-smoke's
    # "default" mode maps "B" to google:b, its "microsoft" mode to
    # microsoft:b). token_destructive_slots() below resolves these through
    # a specific mode to the concrete slot(s) actually at risk; the TUI
    # (WP1.5) renders the post-run re-mint advisory from THAT, not from
    # hardcoded prose. Must be a subset of the mode's own identity prefixes.
    token_destructive_prefixes: tuple[str, ...] = ()
    # When set, compose_env appends [provider_flag, mode.provider] to argv
    # for a mode with a provider (see Mode.provider). regression-smoke and
    # reset-smoke-env already carry an explicit --provider in their Mode.args
    # and keep provider_flag=None so compose_env never adds a second one.
    provider_flag: str | None = None
    # R6: regexes (re.MULTILINE) one of which a pass012 harness's own stream
    # carries when it exits 2 because nothing was exercised. Exit 2 without
    # one is a FAIL (an argparse usage error exits 2 too).
    all_skipped_markers: tuple[str, ...] = ()
    # R3: how a selected level reads in the harness's output (multiuser-smoke
    # prints level "7" as "M7").
    level_label_prefix: str = ""
    # R3: True when the parsed labels are steps inside one level
    # (identity-smoke's I1..I8 under "rebind"), not the levels themselves —
    # no expected-level comparison, only the TOTAL arithmetic.
    labels_are_steps: bool = False
    # R3: every label a green run may print, when the harness has steps but
    # no level table (poll-smoke). A parsed label outside it is SUSPECT: the
    # grammar is reading something the registry doesn't know about.
    known_labels: tuple[str, ...] = ()
    # Debug presets for the runner's "Run with args…" modal (see Preset).
    presets: tuple[Preset, ...] = ()
    # The bin/local-smoke.py --profile a local run takes (card T12: the trial
    # posture scenario runs [env.trial]); None is local-smoke's default.
    local_profile: str | None = None
    # The bin/local-smoke.py --fixture a local run starts from (card LS2:
    # limits.py needs near-quota's seeded rows); None is local-smoke's default.
    local_fixture: str | None = None


# poll-smoke has steps but no level table: every label a run may print (the
# 55 of a green run, plus NUDGE, EDIT and EDIT-resolve-slim, which appear
# only as FAIL lines). Keep in step with bin/poll-smoke.py's RunState calls.
_POLL_LABELS: tuple[str, ...] = (
    "P1", "P2", "P3", "P3-mail", "P4", "P4-mail", "P5", "P5-mail", "P6", "P7", "STATUS", "STATUS-link",
    "NUDGE", "NUDGE-send", "NUDGE-same-link", "NUDGE-resolve", "NUDGE-renudge", "NUDGE-cancel",
    "NUDGE-cancel-mail",
    "UNHAPPY", "UNHAPPY-mail", "UNHAPPY-escalated", "UNHAPPY2a", "UNHAPPY2b", "UNHAPPY2b-mail",
    "UNHAPPY2c", "UNHAPPY2d", "UNHAPPY-cancel",
    "HIDDEN-peer", "HIDDEN", "HIDDEN-notice-mail", "HIDDEN-organiser-mail", "HIDDEN-cancel",
    "GUESTWAIT-create", "GUESTWAIT", "GUESTWAIT-lift", "GUESTWAIT-cancel",
    "BOOKBEST", "BOOKBEST-book", "BOOKBEST-mail", "BOOKBEST-zero", "BOOKBEST-zero-cancel",
    "BOOKBEST-zero-cancel-mail",
    "EDIT", "EDIT-create", "EDIT-patch", "EDIT-remove", "EDIT-roster", "EDIT-mail", "EDIT-book", "EDIT-cancel",
    "EDIT-deadline", "EDIT-deadline-mail", "EDIT-resolve-slim", "EDIT-resolve-slim-extend",
    "EDIT-resolve-slim-drop", "EDIT-deadline-cancel", "EDIT-deadline-cancel-mail",
)


HARNESSES: dict[str, Harness] = {
    "regression-smoke": Harness(
        name="regression-smoke",
        script="bin/regression-smoke.py",
        modes=(
            Mode(name="google", args=("--provider", "google"), provider="google",
                identities={"SCHEDULER": _GOOGLE_PRIMARY_SENTINEL}, targets=("dev",)),
            Mode(name="microsoft", args=("--provider", "microsoft"), provider="microsoft",
                identities={"SCHEDULER": _MICROSOFT_PRIMARY_SENTINEL}, targets=_MICROSOFT_TARGETS),
            # The two check modes run no level ladder (levels=()) and print
            # "<mode> OK:" lines, classified by their own parsers (R7).
            # --webhook-check exits 0 or 1; --feed-check exits 2 when
            # CALENDAR_FEED_ENABLED is off ("feed-check SKIP: ...").
            Mode(name="webhook-check", args=("--provider", "google", "--webhook-check"), provider="google",
                identities={"SCHEDULER": _GOOGLE_PRIMARY_SENTINEL}, targets=("dev",),
                levels=(), parser="webhook-check", exit_convention="pass01"),
            Mode(name="feed-check", args=("--provider", "google", "--feed-check"), provider="google",
                identities={"SCHEDULER": _GOOGLE_PRIMARY_SENTINEL}, targets=("dev",),
                levels=(), parser="feed-check", exit_convention="pass012",
                all_skipped_markers=(r"^feed-check SKIP:",)),
        ),
        # levels is every selectable label, including "owned-meetings"
        # (gate-checked, off by default); default_levels is the harness's
        # own argparse default (--levels default="1,2,3,4,5.1,5.2,6,7,8"),
        # which is what runs when the caller passes levels=None/omitted and
        # what the omit-flag-when-default comparison in compose_env uses.
        levels=("1", "2", "3", "4", "5.1", "5.2", "6", "7", "8", "owned-meetings"),
        default_levels=("1", "2", "3", "4", "5.1", "5.2", "6", "7", "8"),
        needs=("d1",),
        advisories=("reset recommended before running the L-ladder (shared-D1 backlog contention)",),
        # 0 = every level run passed (skips aside), 1 = any FAIL, 2 = every
        # level run skipped: its TOTAL line then reads "TOTAL 0/<n> ... skipped=<n>".
        exit_convention="pass012",
        all_skipped_markers=(r"^TOTAL 0/(\d+)\s+wall=\S+\s+skipped=\1$",),
        parser="regression",
        presets=(
            Preset("--keep-artifacts", help="L8: skip teardown, leave the dragged rows/events for inspection"),
            Preset("--levels", "1", help="run one level (edit the number)"),
            Preset("--starting-monday", _NEXT_MONDAY, help="L1 on this Monday instead of find_blank_monday()"),
            Preset("--verbose", help="verbose output"),
            Preset("--allow-no-d1", help="skip D1 sub-checks when wrangler can't read the D1"),
            Preset("--dry-run", help="generate + print fixtures; no mutations"),
        ),
    ),
    "reset-smoke-env": Harness(
        name="reset-smoke-env",
        script="bin/reset-smoke-env.py",
        modes=(
            Mode(name="google", args=("--provider", "google"), provider="google",
                identities={"SCHEDULER": _GOOGLE_PRIMARY_SENTINEL}, targets=("dev",)),
            Mode(name="microsoft", args=("--provider", "microsoft"), provider="microsoft",
                identities={"SCHEDULER": _MICROSOFT_PRIMARY_SENTINEL}, targets=_MICROSOFT_TARGETS),
        ),
        # D1 is not universally optional here — only the falsy-D1_DATABASE_ID
        # degradation path is graceful (wipe_harness_polls: "D1_DATABASE_ID
        # not set — poll rows NOT wiped automatically", then prints a manual
        # command and returns). The runner can never hit that path: compose_env's
        # target triple (step 2) always sets D1_DATABASE_ID. A missing
        # CLOUDFLARE_API_TOKEN does NOT degrade the same way — wipe_harness_polls
        # shells out `wrangler d1 execute` via _smoke_lib.d1_for_db_id, which
        # raises RuntimeError (uncaught by main()) on a nonzero wrangler exit,
        # crashing the run mid-teardown (after the D1 tasks wipe, before the
        # calendar wipe). needs stays () per the plan regardless — this comment
        # just states the real failure mode truthfully rather than implying
        # every D1 absence degrades cleanly. --clear-all/--l6-current-week/
        # --dry-run are WP4-level flag-picker choices (design doc: "bound to
        # the R action with a flag-picker modal, not a harness checkbox") —
        # out of this registry's Mode.args, which only carries the provider
        # split; see compose_env's extra_args parameter.
        needs=(),
        exit_convention="pass01",
        parser="none",
        presets=(
            Preset("--dry-run", help="print what would be seeded/cleared; change nothing"),
            Preset("--clear-all", help="clear the entire primary calendar window"),
            Preset("--l6-current-week", help="also clear the current week for L6"),
            Preset("--starting-monday", _NEXT_MONDAY, help="seed from this Monday"),
        ),
    ),
    "multiuser-smoke": Harness(
        name="multiuser-smoke",
        script="bin/multiuser-smoke.py",
        modes=(
            Mode(name="default", identities={"A": "google:a", "B": "google:b"},
                targets=_SHARED_TARGETS, provider="google"),
            # B here is microsoft:b, not google:b — token_destructive_slots()
            # below resolves the harness-level "B" prefix through WHICHEVER
            # mode actually ran to the concrete slot at risk, so neither this
            # registry nor the harness-level advisory string has to hardcode
            # a provider-specific slot name.
            Mode(name="microsoft", identities={"A": "microsoft:a", "B": "microsoft:b"},
                targets=_MICROSOFT_TARGETS, provider="microsoft",
                advisories=("M6 gated on ms-smoke step 4 being green — deselect "
                            "level 6 until confirmed (runbook, Multi-user smoke → "
                            "Microsoft accounts)",)),
        ),
        provider_flag="--provider",
        levels=("1", "2", "3", "4", "5", "6", "8", "7"),  # M7 destructive — harness's own default keeps it last
        token_destructive_levels=("7",),  # M7 offboard revokes B's tokens — B needs a re-mint afterwards
        token_destructive_prefixes=("B",),
        needs=("d1",),
        advisories=(
            "reset recommended before running the ladder (shared-D1 backlog contention)",
            "M7 offboard destroys the B identity's token and is queued last — "
            "the runner marks the slot named by token_destructive_slots dead and offers its "
            "sign-in when the queue drains (or press m on its identity row)",
        ),
        exit_convention="pass01",
        parser="colon",
        level_label_prefix="M",
        presets=(
            Preset("--levels", "1", help="run one level (edit the number)"),
            Preset("--dry-run", help="print the plan and exit; no mutations"),
        ),
    ),
    "meeting-smoke": Harness(
        name="meeting-smoke",
        script="bin/meeting-smoke.py",
        modes=(
            Mode(name="2-account", args=("--accounts", "2"), provider="google",
                identities={"B": "google:b", "C": "google:c"}, targets=_SHARED_TARGETS,
                levels=("2A", "2B", "2C", "2D", "2E", "2F")),
            Mode(name="3-account", args=("--accounts", "3"), provider="google",
                identities={"A": "google:a", "B": "google:b", "C": "google:c"}, targets=_SHARED_TARGETS,
                levels=("M1", "M2", "M3")),
            Mode(name="microsoft-2-account", args=("--accounts", "2"), provider="microsoft",
                identities={"B": "microsoft:b", "C": "microsoft:c"}, targets=_MICROSOFT_TARGETS,
                levels=("2A", "2B", "2C", "2D", "2E", "2F"),
                advisories=("needs a work tenant (all letters in one M365 tenant) — "
                            "MSAs cannot read attendee freebusy",)),
            Mode(name="microsoft-3-account", args=("--accounts", "3"), provider="microsoft",
                identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"}, targets=_MICROSOFT_TARGETS,
                levels=("M1", "M2", "M3"),
                advisories=("needs a work tenant (all letters in one M365 tenant) — "
                            "MSAs cannot read attendee freebusy",)),
        ),
        # WP4: bin/meeting-smoke.py now accepts --provider, so provider_flag
        # is set — every mode's own Mode.provider (google/microsoft) is
        # appended to argv, same as multiuser-smoke and poll-smoke below.
        provider_flag="--provider",
        needs=("d1",),
        exit_convention="pass012",
        all_skipped_markers=(r"^ALL SCENARIOS SKIPPED\b",),
        parser="colon",
        presets=(Preset("--dry-run", help="whoami preflight, then print the selected scenarios and exit"),),
    ),
    "booking-smoke": Harness(
        name="booking-smoke",
        script="bin/booking-smoke.py",
        # 2026-09-17: bin/booking-smoke.py takes --provider and --wrangler-env
        # (TURNSTILE_SECRET_<ENV>, env-pinned D1 cleanup, provider clients,
        # whoami preflight, Graph Sent Items for the decline mode's owner
        # notification checks on Microsoft). "decline" (google) stays
        # dev-only: it reads the owner's Sent folder over Gmail, which needs
        # GOOGLE_GMAIL_READ_SCOPE_ENABLED (on in dev).
        modes=(
            Mode(name="base", args=("--mode", "base"), provider="google",
                identities={"A": "google:a"}, targets=_SHARED_TARGETS),
            Mode(name="decline", args=("--mode", "decline"), provider="google",
                identities={"A": "google:a", "C": "google:c"}, targets=("dev",), needs=("d1",)),
            Mode(name="microsoft-base", args=("--mode", "base"), provider="microsoft",
                identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS),
            Mode(name="microsoft-decline", args=("--mode", "decline"), provider="microsoft",
                identities={"A": "microsoft:a", "C": "microsoft:c"}, targets=_MICROSOFT_TARGETS, needs=("d1",),
                advisories=(_MICROSOFT_MAIL_READ_ADVISORY,)),
        ),
        provider_flag="--provider",
        needs=("turnstile",),  # every mode
        exit_convention="pass01",
        parser="dash",
    ),
    "config-smoke": Harness(
        name="config-smoke",
        script="bin/config-smoke.py",
        # Pure API surface plus resolves; the bearer alone selects the
        # calendar the chunks land on, so no --provider (provider_flag stays
        # None) — the provider only picks the identity and gates the target
        # (Decision 8 amended 2026-09-17).
        modes=(
            Mode(name="default", identities={"A": "google:a"}, targets=_SHARED_TARGETS, provider="google"),
            Mode(name="microsoft", identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        exit_convention="pass01",
        parser="dash",
    ),
    "timezone-smoke": Harness(
        name="timezone-smoke",
        script="bin/timezone-smoke.py",
        # User-settable timezone (internal design notes, Card D). Same
        # shape as config-smoke: /v1/timezone + /v1/whoami + two resolves;
        # the bearer alone selects the calendar, so no --provider, and every
        # write is undone through the API (PATCH/DELETE), so no D1.
        modes=(
            Mode(name="default", identities={"A": "google:a"}, targets=_SHARED_TARGETS, provider="google"),
            Mode(name="microsoft", identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        exit_convention="pass01",
        parser="dash",
    ),
    "engine-smoke": Harness(
        name="engine-smoke",
        script="bin/engine-smoke.py",
        # No --provider here either (same reasoning as config-smoke): the
        # phase is read off the deployed worker (`<name>-<env>`, so any
        # target works as-is), and the resolve lands on whichever calendar
        # the bearer is.
        modes=(
            # `auto` passes no --phase: the harness reads the deployed
            # SOLVER_ENGINE posture off the Workers settings API and asserts
            # the matching phase (container/shadow/fallback/worker). A pinned
            # phase the deployment doesn't match just fails S1/F1 — the
            # 2026-09-02 "shadow" default did exactly that against a
            # fallback-deployed dev.
            Mode(name="auto", identities={"A": "google:a"}, targets=_SHARED_TARGETS, provider="google"),
            # fanout stays explicit: it needs a week crowded enough to leave
            # the root gap open (its engine_fanout summary line is required),
            # so it can't be inferred from the flags alone.
            # fanout stays dev-only: it expects SOLVER_ENGINE_FANOUT_MIN_CHUNKS="1",
            # which only dev overrides.
            Mode(name="fanout", args=("--phase", "fanout"), identities={"A": "google:a"}, targets=("dev",),
                 provider="google"),
            # auto-phase with the Microsoft cast (Decision 8 amended
            # 2026-09-17).
            Mode(name="microsoft", identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        needs=("d1",),  # also spawns `wrangler tail`; same CLOUDFLARE_API_TOKEN requirement covers both
        exit_convention="pass01",
        parser="dash",
        presets=(
            Preset("--no-tail", help="skip every log assertion (D1 assertions still run)"),
            Preset("--settle-seconds", "30", help="tail longer after the resolve"),
            Preset("--monday", _NEXT_MONDAY, help="resolve this week instead of 21+ days out"),
        ),
    ),
    "feed-smoke": Harness(
        name="feed-smoke",
        script="bin/feed-smoke.py",
        # 2026-09-17: bin/feed-smoke.py takes --provider (F2 hold through
        # the provider's client + whoami preflight); the worker's feed
        # route is provider-agnostic and CALENDAR_FEED_ENABLED is on
        # wherever Microsoft is, so the google mode runs there too.
        modes=(
            Mode(name="default", identities={"A": "google:a"}, targets=_SHARED_TARGETS, provider="google"),
            Mode(name="microsoft", identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        provider_flag="--provider",
        exit_convention="pass01",
        parser="dash",
    ),
    "poll-smoke": Harness(
        name="poll-smoke",
        script="bin/poll-smoke.py",
        modes=(
            Mode(name="default", identities={"A": "google:a"}, targets=_SHARED_TARGETS, provider="google"),
            Mode(name="microsoft", identities={"A": "microsoft:a"}, targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        provider_flag="--provider",
        # D1 is optional for this harness (its own cleanup degrades to a
        # printed manual command) — needs stays empty, same reasoning as
        # reset-smoke-env above.
        run_days="mon-thu",
        exit_convention="pass012",
        # Exit 2: the feature-off P1 NOTE ("... SKIPPING the whole run") or
        # run_verdict's "nothing genuinely exercised".
        all_skipped_markers=(r"SKIPPING the whole run$", r"^nothing genuinely exercised$"),
        known_labels=_POLL_LABELS,
        parser="dash",
        # Captured like every other harness (2026-09-02). The mailbox relay
        # resolves invitee links with no operator; the runner detaches the
        # child's stdin (smoke-runner.default_execute), so a relay miss hits
        # the harness's own "stdin is not a TTY" exit rather than a prompt
        # the TUI would swallow. The relay's mail-read scope is per-provider:
        # the google mode needs GOOGLE_GMAIL_READ_SCOPE_ENABLED, the
        # microsoft mode needs MICROSOFT_MAIL_READ_SCOPE_ENABLED — a target
        # without the matching flag hits the stdin-detached prompt exit above.
        interactive=False,
    ),
    "ms-smoke": Harness(
        name="ms-smoke",
        script="bin/ms-smoke.py",
        modes=(Mode(name="default", identities={"SCHEDULER": _MICROSOFT_PRIMARY_SENTINEL},
                    targets=_MICROSOFT_TARGETS, provider="microsoft"),),
        levels=("1", "2", "3", "4", "5", "6"),
        # CLOUDFLARE_API_TOKEN is required when level 1, 4, 5 or 6 is in the
        # effective level set (1, 4 and 6 read the deployed Worker's vars; 4
        # and 5 read D1 through wrangler), and MS2_ATTENDEE_EMAIL only when
        # level 6 is — both are level-gated, not a static harness-level
        # `needs`, so they are special-cased in compose_env's "harness
        # extras"/"requirement checks" steps rather than declared here.
        exit_convention="pass012",
        all_skipped_markers=(r"^ALL STEPS SKIPPED\b",),
        parser="colon",
        presets=(
            Preset("--levels", "1", help="run one step (edit the number)"),
            Preset("--dry-run", help="print the selected steps and exit; no network"),
        ),
    ),
    "identity-smoke": Harness(
        name="identity-smoke",
        script="bin/identity-smoke.py",
        # Admin rebind (runbook §S "Admin rebind"): A (the admin) rebinds B,
        # which revokes every token B holds, then B signs in again in a
        # browser mid-run, so the harness needs the real TTY. Its single
        # "rebind" level is token-destructive, so plan_queue runs it after
        # everything else that projects B. The re-mint inside the run is the
        # harness's own: the runner's B token is dead afterwards either way.
        # Nothing is captured on the real TTY, so the runner sets
        # SMOKE_SUMMARY_PATH and classifies the summary the harness writes
        # there (its --summary-file default) — same for delegation-smoke.
        modes=(
            Mode(name="default", identities={"A": "google:a", "B": "google:b"},
                 targets=_SHARED_TARGETS, provider="google"),
            Mode(name="microsoft", identities={"A": "microsoft:a", "B": "microsoft:b"},
                 targets=_MICROSOFT_TARGETS, provider="microsoft"),
        ),
        provider_flag="--provider",
        levels=("rebind",),
        labels_are_steps=True,
        token_destructive_levels=("rebind",),
        token_destructive_prefixes=("B",),
        needs=("d1",),
        advisories=(
            "rebinds B (revokes every B token, incl. dev MCP connectors) and re-mints it "
            "in a browser mid-run — those tokens never reach the runner, so it marks the "
            "slot named by token_destructive_slots dead and offers its sign-in when the "
            "queue drains",
        ),
        exit_convention="pass01",
        parser="colon",
        interactive=True,
        presets=(Preset("--dry-run", help="read-only preflight (I1) only; no writes, no rebind"),),
    ),
    "delegation-smoke": Harness(
        name="delegation-smoke",
        script="bin/delegation-smoke.py",
        # Delegated access (internal design notes, T9):
        # A is the delegate (assistant, an admin like identity-smoke's A),
        # B the principal (executive). The pre-step offboards B so it is a
        # never-signed-in principal, D5 re-mints B in a browser mid-run (the
        # Microsoft ladder makes every delegate change through Graph; only
        # the opt-in M.SOB prompts, DELEGATION_SMOKE_SOB=1), and D8
        # offboards A: interactive, and both letters' shell tokens are dead
        # afterwards. Google runs on dev only: the harness grants A "writer"
        # on B's calendar through the ACL API (GOOGLE_ACL_SCOPE_ENABLED).
        # Never a trial target.
        modes=(
            # A is the delegation slot (D1): account A minted under the
            # delegation client (the one AGENT_CONFIRM_CLIENT_IDS gates),
            # projected as A_* with A_CLIENT_ID, so no other ladder inherits it.
            Mode(name="default", identities={"A": _GOOGLE_DLG_SLOT, "B": "google:b"},
                 targets=("dev",), provider="google"),
            # The MSA (M.MSA) is the microsoft:msa slot ([microsoft].msa in
            # config.toml), projected as MS_MSA_*, the family mu-smoke-login
            # prints and the harness reads, so a direct run needs no mapping.
            Mode(name="microsoft", identities={"A": _MICROSOFT_DLG_SLOT, "B": "microsoft:b",
                                               _MSA_PREFIX: _MSA_SLOT},
                 targets=_MICROSOFT_TARGETS, provider="microsoft",
                 advisories=("needs A and B in one business tenant (the harness makes A B's "
                             "delegate through Graph with B's token), and DELEGATION_ENABLED on",
                             "B's UPN for M.UPN comes from [microsoft].b_upn in config.toml; "
                             "blank skips M.UPN (runbook §T)")),
        ),
        provider_flag="--provider",
        levels=("ladder",),
        labels_are_steps=True,
        token_destructive_levels=("ladder",),
        token_destructive_prefixes=("A", "B"),
        needs=("d1",),
        advisories=(
            "offboards B up front and A at D8 and re-mints B in a browser mid-run — "
            "B's new tokens never reach the runner, so it marks every slot named by "
            "token_destructive_slots dead (A's offboard kills both A slots, a-dlg and a) "
            "and offers their sign-in when the queue drains",
            "A is the a-dlg slot: account A minted under [<provider>].delegation_client "
            "(default smoke-cli-delegation), the client AGENT_CONFIRM_CLIENT_IDS gates; "
            "every other ladder's A stays on smoke-cli",
            "needs DELEGATION_ENABLED and a non-empty MEMBERSHIP_ALLOWLIST on the target, and A re-minted "
            "after the flag went on "
            "(the delegation scopes)",
            "a preflight checks every credential and setting first and exits 2 listing "
            "all gaps: A's client in AGENT_CONFIRM_CLIENT_IDS, the mail-read scope flag "
            "with A and B re-minted after it, CALENDAR_RAW_TOKEN_ENABLED (runbook §T)",
        ),
        exit_convention="pass01",
        parser="colon",
        interactive=True,
    ),
    "meeting-find-smoke": Harness(
        name="meeting-find-smoke",
        script="bin/meeting-find-smoke.py",
        # Internal meeting find (internal design notes,
        # card M11; runbook §U). A requests, B is the Optical attendee whose
        # chunk the find prices; C is calendar-only, so it is an ADDRESS
        # (C_EMAIL, compose_env step 5), never a signed-in letter. Needs
        # MEETING_FIND_ENABLED and OWNED_MEETINGS_ENABLED on the target.
        # S9-S14 (group-cost moves, internal design notes
        # displacement.md, card G14) also need GROUP_COST_MOVES_ENABLED, read
        # off the deployment by the harness itself; no new identity or mode.
        modes=(
            # Every mode tails the worker: S1 checks the find's meeting_find
            # line for the D12 second wave, so wrangler needs the token.
            # C ([google].c) is other harnesses' signed-in C: S1 offboards it
            # (D6, like the Microsoft mode), so it is projected so the runner
            # knows the slot is destroyed and queues the run after C's users.
            Mode(name="default", identities={"A": "google:a", "B": "google:b", "C": "google:c"},
                 targets=_SHARED_TARGETS, provider="google", needs=("d1",)),
            # Dev only, MEETING_FIND_FANOUT="true" deployed: S7 tails the
            # worker for meeting_find_fanout, so wrangler needs the token.
            Mode(name="fanout", args=("--fanout",),
                 identities={"A": "google:a", "B": "google:b", "C": "google:c"},
                 targets=("dev",), provider="google", needs=("d1",),
                 advisories=('needs MEETING_FIND_FANOUT="true" deployed on dev',)),
            # S6: a cross-provider attendee (CROSS_PROVIDER_EMAIL, default
            # the config's Google A address) must answer 422. C is
            # [microsoft].c, also meeting-smoke's and booking-smoke's signed-in
            # C, so S1 offboards it (a find needs a calendar-only C): the C
            # identity is projected only so the runner offers its re-mint.
            Mode(name="microsoft", identities={"A": "microsoft:a", "B": "microsoft:b",
                                               "C": "microsoft:c"},
                 targets=_MICROSOFT_TARGETS, provider="microsoft", needs=("d1",)),
            # The microsoft mode plus S7: fan-out leaves read Graph through
            # ENGINE_RPC. MEETING_FIND_FANOUT is "false" in every toml block,
            # so deploy the target with `--var MEETING_FIND_FANOUT:true` for the run.
            Mode(name="microsoft-fanout", args=("--fanout",),
                 identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"},
                 targets=_MICROSOFT_TARGETS, provider="microsoft", needs=("d1",),
                 advisories=('needs MEETING_FIND_FANOUT="true" deployed on the Microsoft target '
                             '(deploy it with --var MEETING_FIND_FANOUT:true for the run)',)),
        ),
        provider_flag="--provider",
        levels=("ladder",),
        labels_are_steps=True,
        token_destructive_levels=("ladder",),
        token_destructive_prefixes=("C",),
        advisories=(
            "C is [google].c (C_EMAIL overrides; [microsoft].c in the microsoft modes) and "
            "S1 offboards it so it has no Optical account on the target; the run shares B's "
            "and C's free/busy with A itself (Google C needs C_GOOGLE_REFRESH from "
            "bin/google-direct-login.py unless A can already read it; a Microsoft C relies on "
            "its tenant's My Organization sharing); a 202 on book is a clean stop (confirm the "
            "emailed link, then re-run with --skip-to S3)",
            "every mode offboards C at S1 (A must be an admin on the target), so the runner "
            "marks the slot named by token_destructive_slots dead, queues the run after "
            "every run that needs C, and offers C's sign-in when the queue drains",
            "S9-S14 (group-cost moves, runbook §J) run only where GROUP_COST_MOVES_ENABLED and "
            "OWNED_MEETINGS_ENABLED are \"true\" on the target (read off the Workers settings API "
            "with CLOUDFLARE_API_TOKEN; skipped with a note otherwise). They seed and remove their "
            "own blank weeks (S11, S12, S14 and its rebook week); S9 is Google only; S14 reads A's "
            "sent mail for the unresolved-clash notice, so A's token needs gmail.readonly (Google) "
            "or Mail.Read (Microsoft), and S13/S14 commit, book and cancel, so A's client must be "
            "ungated (a 202 skips the step)",
        ),
        exit_convention="pass012",
        parser="colon",
        presets=(
            Preset("--no-tail", help="skip the wrangler tail checks of S1 and S7"),
            Preset("--skip-to", "S3", help="resume after a 202 on book (S3, S4 or S8)"),
        ),
    ),
    # Local-only scenarios (internal design notes
    # "Local-only scenarios", decision L16): bin/local-scenarios/, no live
    # twin. Every mode targets LOCAL_TARGET alone, so mode_runs_on blocks it on
    # every deployed target, and the script refuses any other target at
    # startup.
    "lifecycle": Harness(
        name="lifecycle",
        script="bin/local-scenarios/lifecycle.py",
        # LS4: delisting, the retention warning and deletion, activity
        # clearing the warning, self-serve delete and the purge window, on
        # clock jumps. B is delisted and deleted and C deletes itself, but
        # only on the local stack, whose cast local-smoke mints per run: no
        # token in the operator's shell is touched, so no
        # token_destructive_prefixes.
        modes=(
            Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
                 identities={"A": "google:a", "B": "google:b", "C": "google:c"}),
            Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
                 identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"}),
        ),
        provider_flag="--provider",
        exit_convention="pass01",
        parser="colon",
        labels_are_steps=True,
        known_labels=("LC1", "LC2", "LC3", "LC4", "LC5", "LC6", "LC7", "LC8"),
    ),
}



# credential-loss.py (LS3): the identity provider refusing a stored grant on
# cue (the fake's refresh quirks and grant revoke), the wipe and its 409, a
# delegate's pair flipped access_lost after 48 h, and the Microsoft kill
# switch. Local only, like lifecycle: every mode targets LOCAL_TARGET alone.
# B's and C's grants are wiped and signed in again on the local stack, whose
# cast local-smoke mints per run, so no token_destructive_prefixes.
HARNESSES["credential-loss"] = Harness(
    name="credential-loss",
    script="bin/local-scenarios/credential-loss.py",
    modes=(
        Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
             identities={"A": "google:a", "B": "google:b", "C": "google:c"}),
        Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
             identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"}),
    ),
    provider_flag="--provider",
    exit_convention="pass01",
    parser="colon",
    labels_are_steps=True,
    known_labels=("CL1", "CL2", "CL3", "CL4", "CL5", "CL6", "CL7"),
)


# limits.py (LS2): the SR-02 write budget, body cap and quotas, both public
# read limiters, the outbound mail cap, the pending-action cap and the
# meeting-find hourly limits, from the near-quota fixture. Local only.
HARNESSES["limits"] = Harness(
    name="limits",
    script="bin/local-scenarios/limits.py",
    modes=(
        Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
             identities={"A": "google:a", "B": "google:b"}),
        Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
             identities={"A": "microsoft:a", "B": "microsoft:b"}),
    ),
    provider_flag="--provider",
    exit_convention="pass01",
    parser="colon",
    labels_are_steps=True,
    known_labels=("PRECHECK", "BODY-413", "QUOTAS", "MAIL-CAP", "PENDING-20", "FIND-REQUESTER", "FIND-ATTENDEE",
                  "FIND-HOURLY", "READ-IP", "READ-TARGET", "WRITE-601"),
    local_fixture="near-quota",
)


# time-driven.py (LS6): polls, booking decline, confirm and accept link
# expiry, the commit lease and the Monday cron, on the stack's virtual clock.
# Local only, like lifecycle: every mode targets LOCAL_TARGET alone.
HARNESSES["time-driven"] = Harness(
    name="time-driven",
    script="bin/local-scenarios/time-driven.py",
    modes=(
        Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
             identities={"A": "google:a", "B": "google:b", "C": "google:c"}),
        Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
             identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"}),
    ),
    provider_flag="--provider",
    exit_convention="pass01",
    parser="colon",
    labels_are_steps=True,
    known_labels=(
        "SETUP", "LEASE-HELD", "LEASE-LAPSED", "DECLINE-STAMP", "DECLINE-GRACE", "DECLINE-SWEEP",
        "CONFIRM-DEFER", "POLL-CREATE", "NUDGE-AGE", "NUDGE", "NUDGE-ONCE", "CONFIRM-LIVE",
        "CONFIRM-EXPIRED", "GUEST-WAIT", "DEADLINE", "MONDAY-TZ", "ACCEPT-LIVE", "ACCEPT-EXPIRED",
    ),
)


# provider-weather.py (LS5): the provider misbehaving on cue through the
# fake's quirks (throttles, lost/repeated/reordered pushes, a forgotten sync
# token, refused writes in a poll walk, a refused subscription, a lapsed
# channel). Local only, like lifecycle: every mode targets LOCAL_TARGET alone.
HARNESSES["provider-weather"] = Harness(
    name="provider-weather",
    script="bin/local-scenarios/provider-weather.py",
    modes=(
        Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
             identities={"A": "google:a", "B": "google:b"}),
        Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
             identities={"A": "microsoft:a", "B": "microsoft:b"}),
    ),
    provider_flag="--provider",
    exit_convention="pass01",
    parser="colon",
    labels_are_steps=True,
    known_labels=(
        "SETUP", "WH-BASE", "WH-DROP", "WH-DUP", "WH-REORDER", "SYNC-GONE", "THROTTLE-WH", "THROTTLE-SLOTS",
        "THROTTLE-RESOLVE", "POLL-CAPPED", "POLL-REJECTED", "RENEW", "EXPIRY", "PUSH-REFUSED",
    ),
)


# many-accounts.py (LS1): more accounts than any live environment has (the
# `crowd` fixture). Local only: every mode targets LOCAL_TARGET alone.
HARNESSES["many-accounts"] = Harness(
    name="many-accounts",
    script="bin/local-scenarios/many-accounts.py",
    modes=(
        Mode(name="google", provider="google", targets=(LOCAL_TARGET,),
             identities={"A": "google:a", "B": "google:b", "C": "google:c"}),
        Mode(name="microsoft", provider="microsoft", targets=(LOCAL_TARGET,),
             identities={"A": "microsoft:a", "B": "microsoft:b", "C": "microsoft:c"}),
    ),
    provider_flag="--provider",
    exit_convention="pass01",
    parser="colon",
    labels_are_steps=True,
    known_labels=("CROWD", "ISOLATION", "FIND-8", "FIND-9", "POLL-12", "ACT-FOR-5", "THREE-DELEGATES",
                  "TRANSPORT", "BOOK-RACE"),
    # The smoke runner starts it from its own fixture, as the suite does.
    local_fixture="crowd",
)


# =============================================================================
# is_smoke_var — the scrub scope for compose_env step 1.
# =============================================================================


# Whole suffix set for the A_/B_/C_ letter prefixes — closed, so an
# unrelated shell var like A_TEAM or A_CUSTOM_THING is never nuked.
_LETTER_SUFFIXES = ("_BEARER", "_REFRESH", "_EXPECTED_EMAIL", "_CLIENT_ID", "_MINTED_AT", "_HOME_TZ")

# Exact names that don't fit a wildcard prefix (NUDGE_INVITEE_EMAIL doesn't
# start with "NUDGE_INVITEE" the way the *_TOKEN vars share a common prefix
# with their own family; EDIT_C_EMAIL sits alongside the EDIT_*_TOKEN family
# but isn't itself a token). D1_DATABASE_ID/EXPECTED_TEST_ACCOUNT are named
# here rather than wildcarded since they don't share a "SCHEDULER_"/"SMOKE_"
# prefix with anything else.
_EXACT_SMOKE_VARS = frozenset({
    "EXPECTED_TEST_ACCOUNT", "D1_DATABASE_ID", "MS2_ATTENDEE_EMAIL",
    "POLL_SMOKE_ALLOW_ANY_DAY", "POLL_SMOKE_DEADLINE_HOURS",
    "NUDGE_INVITEE_EMAIL", "EDIT_C_EMAIL",
    "NUDGE_TOKEN",
    "UNHAPPY_A_TOKEN", "UNHAPPY_B_TOKEN",
    "HIDDEN_A_TOKEN", "HIDDEN_B_TOKEN",
    "GUESTWAIT_A_TOKEN", "GUESTWAIT_B_TOKEN",
    "BOOKBEST_A_TOKEN",
    "EDIT_A_TOKEN", "EDIT_B_TOKEN", "EDIT_C_TOKEN", "EDIT_D_TOKEN", "EDIT_D2_TOKEN",
    "NUDGE_OLD_TOKEN",
    # meeting-find-smoke's addresses (re-set from base_env in compose_env step 5)
    "C_EMAIL", "UNREADABLE_EMAIL", "CROSS_PROVIDER_EMAIL",
})

# Wildcard prefixes. SCHEDULER_*/SMOKE_* are unambiguous enough for a blanket
# scrub (unlike A_*/B_*/C_*, which collide with plausible unrelated shell
# vars); INVITEE_* covers both INVITEE_[AB]_EMAIL and INVITEE_[AB]_TOKEN.
_WILDCARD_PREFIXES = ("SCHEDULER_", "SMOKE_", "INVITEE_")


# SMOKE_* vars compose_env keeps from the runner's own environment despite
# the scrub: machine config, not campaign state. SMOKE_WRANGLER_DEV_PORT is
# a pinned forced-cron `wrangler dev` port (_smoke_lib.wrangler_dev_port);
# unset, the harness takes a free one (booking decline's D7).
# SMOKE_RECORD_DIR is the provider-traffic recorder's directory
# (_smoke_lib.provider_http_client); the local target drops it (step 3c).
_PASSTHROUGH_SMOKE_VARS = ("SMOKE_WRANGLER_DEV_PORT", "SMOKE_RECORD_DIR")


def is_smoke_var(name: str) -> bool:
    if name in _EXACT_SMOKE_VARS:
        return True
    if name.startswith(_WILDCARD_PREFIXES):
        return True
    if len(name) > 1 and name[0] in ("A", "B", "C") and name[1:] in _LETTER_SUFFIXES:
        return True
    # A_DLG_* — the google:a-dlg slot's family (D1), same closed suffix set.
    if name.startswith(f"{_DLG_ENV_LETTER}_") and name[len(_DLG_ENV_LETTER):] in _LETTER_SUFFIXES:
        return True
    # MS_<L>_* — the distinct env family Microsoft letters seed from
    # (internal design notes Decision 3). Same closed-suffix
    # discipline as the plain letter prefixes above: MS_TEAM and MSA_BEARER
    # (no underscore after MS) must NOT be caught.
    if name.startswith("MS_"):
        rest = name[len("MS_"):]
        if len(rest) > 1 and rest[0] in ("A", "B", "C") and rest[1:] in _LETTER_SUFFIXES:
            return True
        # MS_MSA_* — the microsoft:msa slot's family, same closed suffix set.
        if rest.startswith("MSA_") and rest[len("MSA"):] in _LETTER_SUFFIXES:
            return True
        # MS_A_DLG_* — the microsoft:a-dlg slot's family.
        if rest.startswith(f"{_DLG_ENV_LETTER}_") and rest[len(_DLG_ENV_LETTER):] in _LETTER_SUFFIXES:
            return True
    return False


# =============================================================================
# project_identity — env-var projection per prefix.
# =============================================================================


def project_identity(prefix: str, tokens) -> dict[str, str]:
    """`tokens` duck-types WP2's IdentityTokens (.bearer .refresh .email
    .client_id .minted_at). CLIENT_ID/MINTED_AT are included iff
    non-default/present — see the WP1 test list."""
    if prefix == "SCHEDULER":
        out = {
            "SCHEDULER_BEARER": tokens.bearer,
            "SCHEDULER_REFRESH_TOKEN": tokens.refresh,
            "EXPECTED_TEST_ACCOUNT": tokens.email,
        }
        if tokens.client_id != "smoke-cli":
            out["SCHEDULER_CLIENT_ID"] = tokens.client_id
        if tokens.minted_at is not None:
            out["SCHEDULER_MINTED_AT"] = tokens.minted_at.isoformat()
        return out
    if prefix in ("A", "B", "C", _MSA_PREFIX):
        out = {
            f"{prefix}_BEARER": tokens.bearer,
            f"{prefix}_REFRESH": tokens.refresh,
            f"{prefix}_EXPECTED_EMAIL": tokens.email,
        }
        if tokens.client_id != "smoke-cli":
            out[f"{prefix}_CLIENT_ID"] = tokens.client_id
        if tokens.minted_at is not None:
            out[f"{prefix}_MINTED_AT"] = tokens.minted_at.isoformat()
        return out
    raise ValueError(f"unknown identity prefix {prefix!r}; expected SCHEDULER, A, B, C or {_MSA_PREFIX}")


# =============================================================================
# compose_env
# =============================================================================


class Blocked(Exception):
    """Raised by compose_env when a run cannot be composed. `.reason` is the
    exact UI text WP4 shows in place of a run action. `.advisory` is True
    only for the overridable run-day gate (step 7) — every other Blocked is a
    hard precondition (missing identity/secret, wrong target, bad config).
    WP4 should branch on this typed flag, not on substrings of `.reason`,
    which is free-form UI text and not a stable API surface."""

    def __init__(self, reason: str, *, advisory: bool = False,
                 missing_slots: tuple[str, ...] = ()):
        super().__init__(reason)
        self.reason = reason
        self.advisory = advisory
        # Set only when the run is blocked on identities that aren't signed
        # in (step 4), every one of them in mode order, so the runner can
        # complete the run BLOCKED and offer their sign-in when the queue
        # drains (batch-login D4) instead of a shell command.
        self.missing_slots = missing_slots


@dataclass(frozen=True)
class ComposedRun:
    argv: tuple[str, ...]
    env: dict[str, str]


def _find_mode(harness: Harness, mode_name: str) -> Mode:
    for m in harness.modes:
        if m.name == mode_name:
            return m
    raise ValueError(f"{harness.name} has no mode {mode_name!r}")


def _default_levels(harness: Harness, mode: Mode) -> tuple[str, ...]:
    if mode.levels is not None:
        return mode.levels
    if harness.default_levels is not None:
        return harness.default_levels
    return harness.levels


def split_token_destructive(
    harness: Harness, mode_name: str, levels: Sequence[str] | None,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Partition a prospective run's EFFECTIVE level set — the caller's
    explicit subset, else the harness/mode default, the same resolution
    compose_env itself uses — into (safe, destructive), both order-
    preserving. `destructive` is the intersection with
    Harness.token_destructive_levels; either half may be empty. Pure
    metadata arithmetic: this function never decides queue order — that is
    smoke-runner.plan_queue's job."""
    # effective_levels: an empty selection runs the default set too (compose_env
    # drops an empty --levels), so it is just as token-destructive.
    effective = effective_levels(harness, mode_name, levels)
    flagged = frozenset(harness.token_destructive_levels)
    safe = tuple(lvl for lvl in effective if lvl not in flagged)
    destructive = tuple(lvl for lvl in effective if lvl in flagged)
    return safe, destructive


_LETTERS = ("a", "b", "c")


def _resolve_slot(slot_spec: str, cfg) -> str:
    if slot_spec == _GOOGLE_PRIMARY_SENTINEL:
        primary = (getattr(cfg, "google_primary", "a") or "a").strip().lower()
        if primary not in _LETTERS:
            raise Blocked(
                f"config.toml [google].primary={primary!r} is not one of "
                f"{'/'.join(_LETTERS)} — fix google_primary in config.toml"
            )
        return f"google:{primary}"
    if slot_spec == _MICROSOFT_PRIMARY_SENTINEL:
        primary = (getattr(cfg, "microsoft_primary", "a") or "a").strip().lower()
        if primary not in _LETTERS:
            raise Blocked(
                f"config.toml [microsoft].primary={primary!r} is not one of "
                f"{'/'.join(_LETTERS)} — fix microsoft_primary in config.toml"
            )
        return f"microsoft:{primary}"
    return slot_spec


def token_destructive_slots(harness: Harness, mode_name: str, cfg) -> tuple[str, ...]:
    """Which concrete identity slot(s) a run of `harness`/`mode_name` will
    destroy the tokens of, resolved through _resolve_slot() the same way
    compose_env projects an identity — e.g. multiuser-smoke's "default" mode
    resolves its "B" prefix (Harness.token_destructive_prefixes) to
    ("google:b",), its "microsoft" mode to ("microsoft:b",). This is what
    the TUI (WP1.5) renders the post-run re-mint advisory from, instead of
    a hardcoded letter/provider in the registry's advisory prose. A prefix
    not present in this particular mode's own `identities` is silently
    skipped (a harness-level prefix set is meant to be a superset across
    that harness's modes, not a per-mode guarantee).

    An account's two A slots die together (D1): a destroyed "<p>:a" also
    destroys "<p>:a-dlg" and vice versa — an offboard or rebind ends every
    client's refresh chain for that account. The resolved slot comes first,
    its sibling right after it."""
    mode_obj = _find_mode(harness, mode_name)
    out: list[str] = []
    for prefix in harness.token_destructive_prefixes:
        slot_spec = mode_obj.identities.get(prefix)
        if slot_spec is None:
            continue
        slot = _resolve_slot(slot_spec, cfg)
        for s in (slot, _a_sibling(slot)):
            if s is not None and s not in out:
                out.append(s)
    return tuple(out)


def _a_sibling(slot: str) -> str | None:
    """The other slot of account A on the same provider ("google:a" <->
    "google:a-dlg"), or None for any other slot."""
    provider, _, letter = slot.partition(":")
    if provider not in ("google", "microsoft"):
        return None
    if letter == "a":
        return f"{provider}:{_DLG_LETTER}"
    if letter == _DLG_LETTER:
        return f"{provider}:a"
    return None


def mode_slots(harness: Harness, mode_name: str, cfg) -> tuple[str, ...]:
    """Every concrete slot a run of `harness`/`mode_name` projects, in the
    mode's identity order, sentinels resolved like compose_env does — what
    the runner's queue planner calls a run's "needs" (D3) and what `M`
    signs in (D2). Raises Blocked for a junk primary letter, like
    compose_env."""
    mode_obj = _find_mode(harness, mode_name)
    return tuple(_resolve_slot(spec, cfg) for spec in mode_obj.identities.values())


def _today() -> date:
    """Wrapped so tests can monkeypatch a fixed date — compose_env's public
    signature (per the implementation plan) carries no clock parameter."""
    return date.today()


def _is_mon_thu(d: date) -> bool:
    return d.weekday() in (0, 1, 2, 3)


def _login_command_for_slot(slot: str, cfg, target_url: str) -> str:
    """A local equivalent of WP2's _smoke_identity.login_command — WP1 can't
    import _smoke_identity (layering rule), so the exact copy-ready command
    shapes from the implementation plan's WP2 section are duplicated here.
    Any drift between the two must be caught by inspection, not an import
    the layering forbids.

    Both providers now log in the same way (mu-smoke-login.py <LETTER>,
    optionally --provider microsoft) — the old microsoft:primary ->
    mint-token.py branch is gone, since "primary" is resolved to a concrete
    microsoft:<letter> slot by _resolve_slot() before this function ever
    sees it (internal design notes Decision 2).

    Both branches require the letter suffix to actually be a/b/c — an
    unresolved sentinel ("google:primary"/"microsoft:primary" reaching this
    function directly, bypassing _resolve_slot) falls through to the
    ValueError at the bottom, same as any other unrecognised slot. The
    runner relies on that ValueError (bin/smoke-runner.py's login-command
    call sites wrap this in `except ValueError`), and mirrors wp1a's
    _smoke_identity.login_command exactly."""
    # A loopback target is the local e2e stack: headless, never a browser on
    # the local worker's /oauth/authorize (2026-11-18 incident).
    local = " --local" if _smoke_lib.is_loopback_host(urlsplit(target_url).hostname) else ""
    if slot in (_GOOGLE_DLG_SLOT, _MICROSOFT_DLG_SLOT):
        microsoft = slot == _MICROSOFT_DLG_SLOT
        cast = (getattr(cfg, "microsoft" if microsoft else "google", None) or {})
        client = (getattr(cfg, "microsoft_delegation_client" if microsoft else "google_delegation_client", "")
                  or "").strip() or _DEFAULT_DELEGATION_CLIENT
        cmd = f"bin/mu-smoke-login.py {_DLG_ENV_LETTER}"
        if microsoft:
            cmd += " --provider microsoft"
        cmd += f" --url {target_url}"
        flag_parts = " ".join(f"--email-{l} {cast[l]}" for l in _LETTERS if cast.get(l))
        if flag_parts:
            cmd += f" {flag_parts}"
        return f'eval "$({cmd} --client-id {client}{local})"'
    if slot.startswith("google:") and slot.split(":", 1)[1] in _LETTERS:
        letter = slot.split(":", 1)[1].upper()
        google = getattr(cfg, "google", None) or {}
        flag_parts = " ".join(
            f"--email-{l.lower()} {google[l.lower()]}"
            for l in ("A", "B", "C") if google.get(l.lower())
        )
        cmd = f"bin/mu-smoke-login.py {letter} --url {target_url}"
        if flag_parts:
            cmd += f" {flag_parts}"
        return f'eval "$({cmd}{local})"'
    if slot.startswith("microsoft:") and slot.split(":", 1)[1] in _LETTERS:
        letter = slot.split(":", 1)[1].upper()
        microsoft = getattr(cfg, "microsoft", None) or {}
        flag_parts = " ".join(
            f"--email-{l.lower()} {microsoft[l.lower()]}"
            for l in ("A", "B", "C") if microsoft.get(l.lower())
        )
        cmd = f"bin/mu-smoke-login.py {letter} --provider microsoft --url {target_url}"
        if flag_parts:
            cmd += f" {flag_parts}"
        return f'eval "$({cmd}{local})"'
    if slot == _MSA_SLOT:
        msa = (getattr(cfg, "microsoft_msa", "") or "").strip()
        cmd = f"bin/mu-smoke-login.py MSA --provider microsoft --url {target_url}"
        if msa:
            cmd += f" --email-msa {msa}"
        return f'eval "$({cmd}{local})"'
    raise ValueError(f"unknown slot {slot!r}")


def _supports_levels(harness: Harness, mode: Mode) -> bool:
    return bool(_default_levels(harness, mode)) or bool(mode.levels)


def effective_levels(harness: Harness, mode: str, levels: Sequence[str] | None) -> tuple[str, ...]:
    """The levels a run actually executes: the caller's subset when compose_env
    would pass it as --levels, else the harness/mode default (an empty or
    unsupported selection is dropped from argv, so the harness runs its own
    default). What classify_run compares the parsed labels against."""
    mode_obj = _find_mode(harness, mode)
    if levels is not None and len(levels) > 0 and _supports_levels(harness, mode_obj):
        return tuple(levels)
    return _default_levels(harness, mode_obj)


# ms-smoke levels that need CLOUDFLARE_API_TOKEN: 1, 4 and 6 read the
# deployed Worker's vars (fetch_deployed_vars), 4 and 5 read D1 via wrangler.
_MS_TOKEN_LEVELS = frozenset({"1", "4", "5", "6"})


def compose_env(
    harness: Harness,
    mode: str,
    target: str,
    base_env: Mapping[str, str],
    identities: Mapping[str, object],
    cfg,
    levels: Sequence[str] | None = None,
    override_run_day: bool = False,
    extra_args: Sequence[str] = (),
) -> ComposedRun:
    mode_obj = _find_mode(harness, mode)
    tgt = TARGETS[target]

    # 1. Scrub every known smoke var from the inherited environment, then put
    # back the machine-config ones (_PASSTHROUGH_SMOKE_VARS): they describe
    # this machine, not a stale campaign.
    env: dict[str, str] = {k: v for k, v in base_env.items() if not is_smoke_var(k)}
    for name in _PASSTHROUGH_SMOKE_VARS:
        if base_env.get(name):
            env[name] = base_env[name]

    # 2. Target triple — always, for every harness, regardless of whether it
    # reads all three vars (a stale SMOKE_WRANGLER_ENV can no longer retarget
    # anything, and D1_DATABASE_ID is harmless for a harness that ignores it).
    # Also COLUMNS=200: rich truncates/wraps table cells at the piped default
    # of 80 columns, which can mangle a label (e.g. regression-smoke's
    # "owned-meetings" row renders as "Lowned-meeti…" at width 80 — the
    # ellipsis breaks _parse_regression's label match). 200 keeps every
    # fixture's real-world label intact without depending on the operator's
    # actual terminal width, which the subprocess wouldn't inherit anyway
    # once its stdout/stderr are piped into the log tee.
    env["SCHEDULER_URL"] = tgt.scheduler_url
    env["D1_DATABASE_ID"] = tgt.db_id
    env["SMOKE_WRANGLER_ENV"] = tgt.wrangler_env
    env["SMOKE_TARGET"] = tgt.name
    env["COLUMNS"] = "200"

    # 3. Target allowed for this mode — checked BEFORE identity projection,
    # so a wrong-target Blocked never computes (and shows) a login command
    # built against the wrong host (MINOR-4: a mode on a target it doesn't
    # support must not suggest a login command against that target's host).
    if not mode_runs_on(mode_obj, target):
        raise Blocked(
            f"{harness.name} mode {mode!r} does not support target {target!r} "
            f"(allowed: {', '.join(mode_obj.targets)})"
        )

    # 3b. Target hosts this mode's provider — also before identity
    # projection/login-command computation, for the same reason as 3. A
    # provider-agnostic mode (provider=None — a supported shape, unused by
    # any registered harness since 2026-09-17) never hits this gate.
    if mode_obj.provider is not None and mode_obj.provider not in tgt.providers:
        raise Blocked(
            f"target {target!r} does not host provider {mode_obj.provider!r} — "
            f"{harness.name} mode {mode!r} needs a target with {mode_obj.provider!r} enabled "
            f"(target hosts: {', '.join(tgt.providers)})"
        )

    # 3c. Local: bin/local-smoke.py starts the stack, mints the fake cast and
    # builds the harness env from nothing (its own allow-list), so no
    # sign-in, secret, config line or day gate applies (the stack's virtual
    # clock starts on a Tuesday), and nothing live is handed down. Nor is
    # SMOKE_TARGET: local-smoke sets it on the harness, and its own process
    # must not carry it (_smoke_lib would demand the fake's upstream at
    # import, before any stack exists). Nor SMOKE_RECORD_DIR: a recording of
    # the fake is refused.
    if is_local(target):
        env = {k: v for k, v in env.items()
               if k not in ("D1_DATABASE_ID", "SMOKE_WRANGLER_ENV", "SCHEDULER_URL", "SMOKE_TARGET",
                            "SMOKE_RECORD_DIR")}
        argv = local_argv(harness, mode, harness_args(harness, mode, levels, extra_args), base_env)
        return ComposedRun(argv=argv, env=env)

    # 4. Identity projection.
    missing: list[str] = []
    for prefix, slot_spec in mode_obj.identities.items():
        slot = _resolve_slot(slot_spec, cfg)
        if slot == _MSA_SLOT and not (getattr(cfg, "microsoft_msa", "") or "").strip():
            # Never a silent skip: the MSA has no default, so say exactly
            # which config line is missing.
            raise Blocked(
                f"{harness.name} mode {mode!r} needs a personal Microsoft account (MSA) for "
                f"{prefix}_*, and config.toml has none: add msa = \"<you>@outlook.com\" under "
                f"[microsoft] in ~/.config/optical-smoke/config.toml, then mint it "
                f"({_login_command_for_slot(slot, cfg, tgt.scheduler_url)})"
            )
        tokens = identities.get(slot)
        if tokens is None:
            missing.append(slot)
            continue
        env.update(project_identity(prefix, tokens))
    if missing:
        # The mode's advisories are NOT prefixed (they used to be): they read
        # as the reason ("needs A and B in one business tenant ...") when the
        # only problem is a slot that isn't signed in. The drawer shows them.
        cmds = "; ".join(_login_command_for_slot(s, cfg, tgt.scheduler_url) for s in missing)
        raise Blocked(
            f"{', '.join(missing)} not signed in (needed by {harness.name} mode {mode!r}): "
            f"the runner offers the sign-in when the queue drains, or press m on "
            f"{'its row' if len(missing) == 1 else 'their rows'}. From a shell: {cmds}",
            missing_slots=tuple(missing),
        )

    # Effective levels: the caller's explicit subset, else the harness/mode
    # default — needed both for the level-gated extras below and for the
    # argv --levels decision at the end.
    run_levels = effective_levels(harness, mode, levels)

    # 5. Harness extras.
    if harness.name == "ms-smoke" and "6" in run_levels:
        attendee = (getattr(cfg, "microsoft_attendee", "") or "").strip()
        if not attendee:
            raise Blocked(
                "MS2_ATTENDEE_EMAIL unresolvable — set [microsoft].attendee in config.toml "
                "(level 6 needs a mailbox in a different M365 tenant; it never logs in)"
            )
        env["MS2_ATTENDEE_EMAIL"] = attendee
    if (harness.name == "meeting-smoke" and _find_mode(harness, mode).provider == "microsoft"
            and {"2B", "M2", "M3"} & set(run_levels)):
        # 2B/M2/M3's unreadable attendee on Microsoft: an address outside the tenant,
        # not a hide of C's calendar (Exchange applies sharing changes late).
        attendee = (getattr(cfg, "microsoft_attendee", "") or "").strip()
        if not attendee:
            raise Blocked(
                "MS2_ATTENDEE_EMAIL unresolvable — set [microsoft].attendee in config.toml "
                "(meeting-smoke 2B/M2/M3 on Microsoft invite it as an unreadable attendee "
                "outside the tenant; it never logs in)"
            )
        env["MS2_ATTENDEE_EMAIL"] = attendee
    if harness.name == "poll-smoke":
        inv_a = (getattr(cfg, "poll_invitee_a", "") or "").strip()
        inv_b = (getattr(cfg, "poll_invitee_b", "") or "").strip()
        if not inv_a or not inv_b:
            raise Blocked(
                "INVITEE_A_EMAIL/INVITEE_B_EMAIL unresolvable — set [poll].invitee_a/invitee_b "
                "(or [google].b/.c, which they default from) in config.toml"
            )
        env["INVITEE_A_EMAIL"] = inv_a
        env["INVITEE_B_EMAIL"] = inv_b

    if harness.name == "meeting-find-smoke":
        # C must have no Optical account on the target. Google modes: the
        # config's [google].c (no export needed), C_EMAIL overrides. The
        # Microsoft mode: [microsoft].c, in A's tenant, since Graph getSchedule
        # can't read a Gmail calendar; the Google-mode C_EMAIL never applies.
        if mode_obj.provider == "microsoft":
            c_email = ((getattr(cfg, "microsoft", None) or {}).get("c") or "").strip()
            if not c_email:
                raise Blocked(
                    "C_EMAIL unresolvable — set [microsoft].c in config.toml: the calendar-only "
                    "attendee, in A's tenant, with no Optical account on this target"
                )
        else:
            c_email = (base_env.get("C_EMAIL") or "").strip() or \
                ((getattr(cfg, "google", None) or {}).get("c") or "").strip()
            if not c_email:
                raise Blocked(
                    "C_EMAIL unresolvable — set [google].c in config.toml (or export C_EMAIL): the "
                    "calendar-only attendee, with no Optical account on this target"
                )
        env["C_EMAIL"] = c_email
        # C's direct Google token (bin/google-direct-login.py) lets the run share
        # C's free/busy with A itself; it is spent with the Desktop client.
        # Google modes only: the Microsoft run never uses it.
        if mode_obj.provider != "microsoft" and (base_env.get("C_GOOGLE_REFRESH") or "").strip():
            missing = [v for v in ("GOOGLE_DIRECT_CLIENT_ID", "GOOGLE_DIRECT_CLIENT_SECRET")
                       if not (base_env.get(v) or "").strip()]
            if missing:
                raise Blocked(f"C_GOOGLE_REFRESH is set but {', '.join(missing)} is missing — "
                              f"launch under op run (map both in .env)")
        unreadable = (base_env.get("UNREADABLE_EMAIL") or "").strip()
        if unreadable:
            env["UNREADABLE_EMAIL"] = unreadable
        if mode_obj.provider == "microsoft":
            cross = (base_env.get("CROSS_PROVIDER_EMAIL") or "").strip() or \
                ((getattr(cfg, "google", None) or {}).get("a") or "").strip()
            if not cross:
                raise Blocked(
                    "CROSS_PROVIDER_EMAIL unresolvable — export a Google address, or set "
                    "[google].a in config.toml"
                )
            env["CROSS_PROVIDER_EMAIL"] = cross

    # 5b. delegation-smoke's M.UPN (Microsoft): B's UPN from config
    # ([microsoft].b_upn) unless the shell names one; with neither, the runner
    # skips M.UPN itself (a tenant whose B has UPN == mailbox has nothing to
    # test), rather than the preflight sending the operator to the shell.
    if harness.name == "delegation-smoke" and mode_obj.provider == "microsoft":
        if not ((base_env.get("DELEGATION_SMOKE_B_UPN") or "").strip()
                or (base_env.get("DELEGATION_SMOKE_SKIP_UPN") or "").strip()):
            upn = (getattr(cfg, "microsoft_b_upn", "") or "").strip()
            if upn:
                env["DELEGATION_SMOKE_B_UPN"] = upn
            else:
                env["DELEGATION_SMOKE_SKIP_UPN"] = "1"

    # 6. Requirement checks — against base_env (the UNSCRUBBED copy), since
    # CLOUDFLARE_API_TOKEN/TURNSTILE_SECRET_<ENV> are never smoke vars anyway.
    effective_needs: set[str] = set(harness.needs) | set(mode_obj.needs)
    if harness.name == "ms-smoke" and _MS_TOKEN_LEVELS & set(run_levels):
        effective_needs.add("d1")
    if "d1" in effective_needs and not base_env.get("CLOUDFLARE_API_TOKEN"):
        raise Blocked("missing CLOUDFLARE_API_TOKEN — launch under op run")
    if "turnstile" in effective_needs:
        var = f"TURNSTILE_SECRET_{tgt.wrangler_env.upper()}"
        if not base_env.get(var):
            raise Blocked(
                f"missing {var} — launch under op run (add {var} to .env: the "
                f"{target} Turnstile widget's secret)"
            )

    # 7. Advisory day gate (poll-smoke only, in the current registry).
    if harness.run_days == "mon-thu":
        if not _is_mon_thu(_today()) and not override_run_day:
            raise Blocked(
                f"{harness.name} needs Mon-Thu business-hours availability ahead in the week "
                f"(like L6's weekend caveat) — override to run anyway",
                advisory=True,
            )
        if override_run_day:
            env["POLL_SMOKE_ALLOW_ANY_DAY"] = "true"

    # 8. argv. The --levels flag is emitted only when (a) this harness/mode
    # actually supports level selection AND (b) the caller passed a non-empty
    # subset that differs from the default set — never for a harness with no
    # level concept (a caller-side bug, e.g. WP4 passing levels to
    # config-smoke) and never an empty selection (which would otherwise
    # serialise to a meaningless `--levels ""`). Both cases are silently
    # dropped rather than raised: WP4 may reasonably carry a stale level
    # selection across a harness switch, and crashing env composition over it
    # is more disruptive than just not passing the flag.
    argv = ("uv", "run", harness.script, *harness_args(harness, mode, levels, extra_args))
    return ComposedRun(argv=argv, env=env)


def harness_args(harness: Harness, mode: str, levels: Sequence[str] | None = None,
                 extra_args: Sequence[str] = ()) -> tuple[str, ...]:
    """The arguments compose_env passes after `uv run <script>` (its step 8,
    see the comment there): the mode's own args, the provider flag, the
    caller's extra args, then --levels for a non-default subset. The
    runner's "Run with args…" modal prefills exactly this."""
    mode_obj = _find_mode(harness, mode)
    args: list[str] = list(mode_obj.args)
    if harness.provider_flag is not None and mode_obj.provider is not None:
        args += [harness.provider_flag, mode_obj.provider]
    args += list(extra_args)
    if levels is not None and len(levels) > 0 and _supports_levels(harness, mode_obj):
        default = _default_levels(harness, mode_obj)
        if tuple(levels) != default:
            args += [harness.levels_flag, ",".join(levels)]
    return tuple(args)


def custom_argv(harness: Harness, args: Sequence[str]) -> tuple[str, ...]:
    """A custom run's argv: the row's fixed executable, then the operator's
    args verbatim (shlex tokens, never a shell)."""
    return ("uv", "run", harness.script, *args)


_MISSING = object()


def _flag_values(args: Sequence[str], flag: str) -> list:
    """Every value `args` gives `flag`, in order, the way argparse reads
    them: `--flag v`, `--flag=v`, and any unambiguous-looking abbreviation
    (`--prov v`; argparse's allow_abbrev). A flag with no value reads as
    _MISSING. Parsing stops at a bare `--`."""
    out: list = []
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--":
            break
        if tok.startswith("--") and len(tok) > 2:
            name, eq, val = tok.partition("=")
            if name == flag or (len(name) > 2 and flag.startswith(name)):
                if eq:
                    out.append(val)
                elif i + 1 < len(args) and not args[i + 1].startswith("-"):
                    out.append(args[i + 1])
                    i += 1
                else:
                    out.append(_MISSING)
        i += 1
    return out


def levels_from_args(harness: Harness, mode: str, args: Sequence[str]) -> tuple[str, ...] | None:
    """The level subset custom `args` select (the last levels flag wins, as
    in argparse), or None when they leave the harness default — what a
    custom run's QueuedRun.levels is set from, so queue planning, dead-slot
    marking and classification follow the args actually passed. Gated
    like compose_env's own --levels (meeting-smoke keeps levels on its
    modes, not the harness)."""
    if not _supports_levels(harness, _find_mode(harness, mode)):
        return None
    values = [v for v in _flag_values(args, harness.levels_flag) if v is not _MISSING]
    if not values:
        return None
    levels = tuple(part.strip() for part in values[-1].split(",") if part.strip())
    return levels or None


def flag_present(args: Sequence[str], flag: str) -> bool:
    """True when `args` carry `flag` (exact, `--flag=v`, or an abbreviation,
    matched like _flag_values). Parsing stops at a bare `--`."""
    for tok in args:
        if tok == "--":
            return False
        if tok.startswith("--") and len(tok) > 2:
            name = tok.partition("=")[0]
            if name == flag or (len(name) > 2 and flag.startswith(name)):
                return True
    return False


def _mode_flags(harness: Harness) -> dict[str, bool]:
    """The flags a harness's modes select it with, read off every Mode.args
    (--provider aside: custom_args_problem checks it on its own) -> True when
    the flag takes a value (booking --mode, meeting --accounts, engine
    --phase), False for a boolean (meeting-find --fanout, regression
    --webhook-check/--feed-check)."""
    out: dict[str, bool] = {}
    for m in harness.modes:
        for i, tok in enumerate(m.args):
            if tok.startswith("--") and tok != "--provider":
                valued = i + 1 < len(m.args) and not m.args[i + 1].startswith("-")
                out[tok] = out.get(tok, False) or valued
    return out


def _mode_switch_problem(harness: Harness, mode_obj: Mode, args: Sequence[str]) -> str | None:
    """Why `args` would run another mode than `mode_obj` (a mode-selecting
    flag with another value, added, or dropped), or None. The row's mode is
    what compose_env gated (targets, identities, needs) and what
    classification expects, so a custom run may not switch it."""
    own = list(mode_obj.args)
    for flag, valued in _mode_flags(harness).items():
        want = own[own.index(flag) + 1] if valued and flag in own else None
        if valued:
            values = _flag_values(args, flag)
            if any(v is _MISSING for v in values):
                return f"{flag} needs a value"
            if want is None and values:
                return (f"{flag} {values[-1]} switches {harness.name} away from mode {mode_obj.name!r} — "
                        f"pick that mode in the drawer (enter) instead")
            if want is not None and (not values or any(v != want for v in values)):
                return (f"mode {mode_obj.name!r} of {harness.name} runs with {flag} {want}; "
                        f"changing or dropping it switches mode — pick that mode in the drawer (enter) instead")
        else:
            if flag_present(args, flag) != (flag in own):
                verb = "dropping" if flag in own else "adding"
                return (f"{verb} {flag} switches {harness.name} away from mode {mode_obj.name!r} — "
                        f"pick that mode in the drawer (enter) instead")
    return None


def custom_args_problem(harness: Harness, mode: str, target: str, args: Sequence[str]) -> str | None:
    """Why custom `args` may not run as `harness`/`mode` on `target`, or
    None. Refuses the args that would retarget another env or provider than
    the campaign's, the same line the SMOKE_WRANGLER_ENV guard draws:
    --provider naming another provider (or dropping it off a Microsoft mode,
    which leaves the harness on its google default), --wrangler-env naming
    another wrangler env, --url another host. Also refuses a flag that would
    switch the harness to another of its modes (_mode_switch_problem)."""
    mode_obj = _find_mode(harness, mode)
    tgt = TARGETS[target]
    takes_provider = harness.provider_flag == "--provider" or any(
        "--provider" in m.args for m in harness.modes)
    checks = (
        ("--provider", mode_obj.provider, "provider"),
        ("--wrangler-env", tgt.wrangler_env, "wrangler env"),
        ("--url", tgt.scheduler_url, "host"),
    )
    for flag, want, what in checks:
        values = _flag_values(args, flag)
        if any(v is _MISSING for v in values):
            return f"{flag} needs a value"
        if want is None:
            continue
        for v in values:
            got = v.rstrip("/") if flag == "--url" else v
            if got != want.rstrip("/"):
                return (f"{flag} {v} retargets {harness.name} away from the campaign's {what} "
                        f"{want!r} (target {target}, mode {mode}) — change the target (t) or "
                        f"provider (P) instead")
    if takes_provider and mode_obj.provider is not None and not _flag_values(args, "--provider") \
            and mode_obj.provider != "google":
        return (f"--provider {mode_obj.provider} is required: without it {harness.name} runs its "
                f"google default, not the campaign's provider {mode_obj.provider!r}")
    return _mode_switch_problem(harness, mode_obj, args)


def _next_monday(today: date) -> date:
    return today + timedelta(days=7 - today.weekday())


def apply_preset(args: Sequence[str], preset: Preset, *, today: date | None = None) -> list[str]:
    """`args` with every occurrence of `preset.flag` (and its value) removed
    and the preset appended: a boolean flag is added once, a valued flag
    replaces whatever value was there."""
    out: list[str] = []
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == preset.flag:
            if preset.value is not None and i + 1 < len(args) and not args[i + 1].startswith("-"):
                i += 1
        elif not tok.startswith(preset.flag + "="):
            out.append(tok)
        i += 1
    out.append(preset.flag)
    if preset.value is not None:
        value = preset.value
        if _NEXT_MONDAY in value:
            value = value.replace(_NEXT_MONDAY, _next_monday(today or _today()).isoformat())
        out.append(value)
    return out


def blocked_reason(
    harness: Harness,
    mode: str,
    target: str,
    base_env: Mapping[str, str],
    identities: Mapping[str, object],
    cfg,
    levels: Sequence[str] | None = None,
    override_run_day: bool = False,
    extra_args: Sequence[str] = (),
) -> str | None:
    try:
        compose_env(harness, mode, target, base_env, identities, cfg,
                   levels=levels, override_run_day=override_run_day, extra_args=extra_args)
        return None
    except Blocked as e:
        return e.reason


# =============================================================================
# Result parsing
# =============================================================================


@dataclass(frozen=True)
class LevelResult:
    label: str
    status: str  # "PASS" | "FAIL" | "SKIP"
    notes: str = ""


@dataclass(frozen=True)
class RunOutcome:
    status: str  # "PASS" | "FAIL" | "ALL_SKIPPED" | "SUSPECT" | "PARTIAL" | "DRY_RUN"
    levels: tuple[LevelResult, ...]
    detail: str


# -- dash family (booking, config, engine, feed, poll) -----------------------

_DASH_TERMINALS = frozenset({"ALL PASS", "DECLINE PASS"})
# A terminal a harness prints when it exits 0 but did NOT run everything it
# names (E5, R8): engine-smoke --no-tail, poll-smoke with skipped steps. The
# run classifies PARTIAL, never PASS.
_DASH_PARTIAL_TERMINAL_RE = re.compile(
    r"^(?:PARTIAL PASS \(log checks skipped\)|no failures; \d+ step\(s\) SKIPPED)$"
)
_DASH_OTHER_TERMINAL_RE = re.compile(r"^\d+ step\(s\) FAILED$")

_DASH_RE = re.compile(
    r"^(?P<label>[A-Za-z][A-Za-z0-9./+-]*) (?P<tag>PASS|FAIL|SKIP|SKIPPED)\b"
    r"(?: \([^)]*\))?"          # optional parenthetical between tag and dash
    r"(?: — (?P<notes>.*))?$"
)


def _parse_dash(text: str) -> tuple[LevelResult, ...]:
    out: list[LevelResult] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line in _DASH_TERMINALS or line == "nothing genuinely exercised":
            continue
        if _DASH_OTHER_TERMINAL_RE.match(line) or _DASH_PARTIAL_TERMINAL_RE.match(line):
            continue
        m = _DASH_RE.match(line)
        if not m:
            continue
        tag = m.group("tag")
        status = "SKIP" if tag in ("SKIP", "SKIPPED") else tag
        out.append(LevelResult(label=m.group("label"), status=status, notes=m.group("notes") or ""))
    return tuple(out)


# -- colon family (multiuser, meeting, ms-smoke, identity, delegation) --------

_COLON_RE = re.compile(
    r"^\s*(?P<label>[A-Z0-9.-]+): (?P<tag>PASS|FAIL)\s+\((?P<secs>[0-9.]+)s\)\s*(?P<notes>.*)$"
)


def _parse_colon(text: str) -> tuple[LevelResult, ...]:
    out: list[LevelResult] = []
    for raw in text.splitlines():
        m = _COLON_RE.match(raw)
        if not m:
            continue
        tag = m.group("tag")
        notes = m.group("notes") or ""
        status = "SKIP" if tag == "PASS" and notes.startswith("SKIP:") else tag
        out.append(LevelResult(label=m.group("label"), status=status, notes=notes))
    return tuple(out)


# -- regression family ---------------------------------------------------------

# Rich table row: Level │ Status │ HTTP │ Scheduled │ Dropped │ Wall(s) │ Notes.
# The status cell is PASS|FAIL|SKIP; a SKIP row's Notes start "SKIP:" (an
# older render kept PASS in the status cell, so a "SKIP:" note is a SKIP too).
_REGRESSION_ROW_RE = re.compile(
    r"[│|]\s*L(?P<label>[\w.-]+)\s*[│|]\s*(?P<tag>PASS|FAIL|SKIP)\s*[│|](?P<rest>.*)$"
)
_REGRESSION_TOTAL_RE = re.compile(r"TOTAL \d+/\d+\s+wall=")
# "TOTAL <passed>/<run>  wall=<s>s  skipped=<n>" (skipped= absent before the
# SKIP-row change). A skipped level counts in <run>, never in <passed>.
_REGRESSION_TOTAL_PARTS_RE = re.compile(
    r"^TOTAL (?P<p>\d+)/(?P<n>\d+)\s+wall=\S+(?:\s+skipped=(?P<s>\d+))?\s*$", re.MULTILINE
)
_REGRESSION_NOTES_CELL = 4  # cells after the status cell: HTTP, Scheduled, Dropped, Wall(s), Notes

# -- colon family's own totals (multiuser vs meeting/ms-smoke differ in shape) --
_COLON_MULTIUSER_TOTAL_RE = re.compile(r"^TOTAL (?P<p>\d+)/(?P<n>\d+)$", re.MULTILINE)
_COLON_SKIP_AWARE_TOTAL_RE = re.compile(
    r"^TOTAL pass=(?P<p>\d+) skipped=(?P<s>\d+) of (?P<n>\d+)$", re.MULTILINE
)


def _parse_regression(text: str) -> tuple[LevelResult, ...]:
    out: list[LevelResult] = []
    for raw in text.splitlines():
        m = _REGRESSION_ROW_RE.search(raw)
        if not m:
            continue
        cells = re.split(r"[│|]", m.group("rest"))
        notes = cells[_REGRESSION_NOTES_CELL].strip() if len(cells) > _REGRESSION_NOTES_CELL else ""
        tag = m.group("tag")
        status = "SKIP" if tag == "SKIP" or notes.startswith("SKIP:") else tag
        out.append(LevelResult(label=m.group("label"), status=status, notes=notes))
    return tuple(out)


# -- regression-smoke's --webhook-check / --feed-check modes (R7) -------------

# "webhook-check OK: ...", "webhook-check model OK: ...", "feed-check OK: ...",
# "feed-check revoke OK: ...", "feed-check SKIP: ...". A FAILED assertion is
# raised, so it reaches the stream as "AssertionError: ..." and a nonzero exit.
_CHECK_RE = re.compile(
    r"^(?P<label>(?:webhook|feed)-check(?: (?:model|revoke))?) (?P<tag>OK|FAILED|SKIP):\s*(?P<notes>.*)$"
)
_CHECK_TAG = {"OK": "PASS", "FAILED": "FAIL", "SKIP": "SKIP"}
# What each check mode must print to have proved what it names.
_CHECK_REQUIRED: dict[str, tuple[str, ...]] = {
    "webhook-check": ("webhook-check", "webhook-check model"),
    "feed-check": ("feed-check", "feed-check revoke"),
}
# A teardown step that couldn't undo what the check created.
_CHECK_CLEANUP_RE = re.compile(r"^(?:webhook|feed)-check cleanup: could not .*$", re.MULTILINE)


def _parse_check(text: str) -> tuple[LevelResult, ...]:
    out: list[LevelResult] = []
    for raw in text.splitlines():
        m = _CHECK_RE.match(raw.strip())
        if m:
            out.append(LevelResult(label=m.group("label"), status=_CHECK_TAG[m.group("tag")],
                                   notes=m.group("notes")))
    return tuple(out)


# -- none family: reset-smoke-env (R5) ------------------------------------------

_RESET_SEEDED_RE = re.compile(r"^seeded \d+ events across ", re.MULTILINE)
_RESET_CLEARED_ALL_RE = re.compile(r"^cleared entire primary calendar ", re.MULTILINE)
_RESET_WOULD_SEED_RE = re.compile(r"^would seed \d+ events ", re.MULTILINE)


def _parser_for(harness: Harness, mode_obj: Mode | None) -> str:
    if mode_obj is not None and mode_obj.parser is not None:
        return mode_obj.parser
    return harness.parser


def _parse_with(parser: str, text: str) -> tuple[LevelResult, ...]:
    if parser == "dash":
        return _parse_dash(text)
    if parser == "colon":
        return _parse_colon(text)
    if parser == "regression":
        return _parse_regression(text)
    if parser in _CHECK_REQUIRED:
        return _parse_check(text)
    return ()  # "none" (reset-smoke-env): no level-line grammar at all


def parse_results(harness_name: str, text: str, mode: str | None = None) -> tuple[LevelResult, ...]:
    harness = HARNESSES[harness_name]
    mode_obj = _find_mode(harness, mode) if mode is not None else None
    return _parse_with(_parser_for(harness, mode_obj), text)


def _has_terminal_marker(harness: Harness, text: str, parser: str | None = None,
                         extra_args: Sequence[str] = ()) -> bool:
    parser = parser or harness.parser
    if parser == "dash":
        lines = {ln.strip() for ln in text.splitlines()}
        return bool(lines & _DASH_TERMINALS) or any(_DASH_PARTIAL_TERMINAL_RE.match(ln) for ln in lines)
    if parser == "regression":
        return _REGRESSION_TOTAL_RE.search(text) is not None
    if parser == "colon":
        # multiuser prints "TOTAL <p>/<n>"; meeting/ms/identity/delegation
        # print "TOTAL pass=<g> skipped=<s> of <n>" — either shape counts.
        # An empty/truncated stream matches neither, so a colon harness
        # reporting exit 0 with no TOTAL line at all is SUSPECT rather than a
        # silent PASS.
        return bool(_COLON_MULTIUSER_TOTAL_RE.search(text) or _COLON_SKIP_AWARE_TOTAL_RE.search(text))
    if parser in _CHECK_REQUIRED:
        passed = {lv.label for lv in _parse_check(text) if lv.status == "PASS"}
        return set(_CHECK_REQUIRED[parser]) <= passed
    # "none" (reset-smoke-env): the live run's last line, plus the
    # --clear-all line when that flag ran.
    if _RESET_SEEDED_RE.search(text) is None:
        return False
    return "--clear-all" not in extra_args or _RESET_CLEARED_ALL_RE.search(text) is not None


def _is_partial(parser: str, text: str) -> bool:
    return parser == "dash" and reports_partial(text)


def reports_partial(text: str) -> bool:
    """Whether a dash-family harness's output ends a run it didn't fully
    run (`no failures; N step(s) SKIPPED`, `PARTIAL PASS (…)`): an exit 0
    that is PARTIAL, never PASS. bin/local-smoke.py reads it too."""
    return any(_DASH_PARTIAL_TERMINAL_RE.match(ln.strip()) for ln in text.splitlines())


_DASH_SKIP_COUNT_RE = re.compile(r"^no failures; (\d+) step\(s\) SKIPPED$")


def skipped_steps(text: str) -> tuple[str, ...]:
    """The steps a dash-family run says it skipped (`<label> SKIP — …`), in
    order, once each. `SETUP` is the harness's setup report (booking-smoke's
    local Turnstile swap), not a step: its own `N step(s) SKIPPED` doesn't
    count it. bin/local-smoke.py matches these against a suite's
    `expect_partial`."""
    out: list[str] = []
    for lv in _parse_dash(text):
        if lv.status == "SKIP" and lv.label != "SETUP" and lv.label not in out:
            out.append(lv.label)
    return tuple(out)


def partial_skip_count(text: str) -> int | None:
    """N from a `no failures; N step(s) SKIPPED` terminal, else None."""
    for ln in text.splitlines():
        m = _DASH_SKIP_COUNT_RE.match(ln.strip())
        if m:
            return int(m.group(1))
    return None


def dirty_cleanup_lines(text: str) -> list[str]:
    """R4: what a run says it left behind — the `  - ` items under a
    `CLEANUP — NOT cleaned:` header (the header alone, which poll-smoke
    always prints, is clean) and any `CRITICAL:` line. Pure."""
    out: list[str] = []
    in_block = False
    for raw in text.splitlines():
        stripped = raw.strip()
        if stripped == "CLEANUP — NOT cleaned:":
            in_block = True
            continue
        item = raw.startswith("  - ")
        if in_block and item:
            out.append(raw[len("  - "):].strip())
            continue
        in_block = False
        bare = stripped[2:] if stripped.startswith("- ") else stripped
        if bare.startswith("CRITICAL:"):
            out.append(bare)
    return out


def _total_problem(parser: str, text: str, expected: tuple[str, ...] | None) -> str | None:
    """R3: the harness's own TOTAL line must agree with what ran. `expected`
    None = the parsed labels are steps (or the harness has no level table),
    so only the line's own arithmetic is checked. Returns a reason, or None."""
    if parser == "regression":
        m = _REGRESSION_TOTAL_PARTS_RE.search(text)
        if m is None:
            return None  # the missing-terminal check already reported it
        p, n, s = int(m.group("p")), int(m.group("n")), int(m.group("s") or 0)
    elif parser == "colon":
        m = _COLON_SKIP_AWARE_TOTAL_RE.search(text)
        if m is not None:
            p, n, s = int(m.group("p")), int(m.group("n")), int(m.group("s"))
        else:
            m = _COLON_MULTIUSER_TOTAL_RE.search(text)
            if m is None:
                return None
            p, n, s = int(m.group("p")), int(m.group("n")), 0
    else:
        return None
    line = m.group(0).strip()
    if n < 1 or p < 1:
        return f"{line!r} — nothing genuinely passed"
    if p + s != n:
        return f"{line!r} — not every level run passed or skipped"
    if expected is not None and n != len(expected):
        return f"{line!r} — {len(expected)} level(s) were selected"
    return None


def classify_run(
    harness_name: str,
    exit_code: int,
    text: str,
    output_unavailable: bool = False,
    *,
    mode: str | None = None,
    expected_levels: Sequence[str] | None | object = ...,
    extra_args: Sequence[str] = (),
) -> RunOutcome:
    """Exit code + captured stream -> PASS | FAIL | ALL_SKIPPED | SUSPECT |
    PARTIAL | DRY_RUN.

    `mode` selects a mode's own parser/exit convention/all-skipped markers
    (regression-smoke's check modes). `expected_levels` is the level set the
    run executed (registry.effective_levels); the default is the registry's
    own default tuple for the harness (and mode, when given). `extra_args`
    are the runner's flag-picker args (reset-smoke-env's --clear-all /
    --dry-run)."""
    harness = HARNESSES[harness_name]
    mode_obj = _find_mode(harness, mode) if mode is not None else None
    parser = _parser_for(harness, mode_obj)
    convention = (mode_obj.exit_convention if mode_obj is not None and mode_obj.exit_convention
                  else harness.exit_convention)
    markers = (mode_obj.all_skipped_markers if mode_obj is not None and mode_obj.all_skipped_markers is not None
               else harness.all_skipped_markers)

    if output_unavailable:
        # A caller with no captured stream at all: the exit code is the only
        # signal, so SUSPECT (a parse/exit-code disagreement) never applies.
        # The runner doesn't take this path: its interactive harnesses write
        # a summary file that is classified like any captured stream.
        detail = "interactive run — output not captured"
        if convention == "pass012" and exit_code == 2:
            return RunOutcome("ALL_SKIPPED", (), detail)
        if exit_code == 0:
            return RunOutcome("PASS", (), detail)
        return RunOutcome("FAIL", (), detail)

    levels = _parse_with(parser, text)

    if exit_code == 2 and convention == "pass012":
        if any(re.search(mk, text, re.MULTILINE) for mk in markers):
            return RunOutcome("ALL_SKIPPED", levels, "harness reported all-skipped (exit 2) — not a pass")
        return RunOutcome("FAIL", levels, "exit 2 without an all-skipped marker — see log")

    if exit_code != 0:
        detail = "no level line — see log" if not levels else f"exit code {exit_code} — see log"
        return RunOutcome("FAIL", levels, detail)

    # exit_code == 0 from here.
    outcome = _classify_exit_0(harness, mode_obj, parser, levels, text, expected_levels, extra_args)
    if outcome.status in ("PASS", "PARTIAL", "DRY_RUN"):
        # R4: residue after an otherwise green run is never a pass.
        dirty = dirty_cleanup_lines(text)
        if parser in _CHECK_REQUIRED:
            dirty += _CHECK_CLEANUP_RE.findall(text)
        if dirty:
            return RunOutcome("SUSPECT", levels,
                              "exit 0 but cleanup left something behind: " + "; ".join(dirty))
    return outcome


def _expected_labels(harness: Harness, mode_obj: Mode | None, parser: str,
                     expected_levels) -> tuple[str, ...] | None:
    """The label set a green run must print exactly, or None when the
    harness's labels are steps rather than levels."""
    if parser in _CHECK_REQUIRED:
        return _CHECK_REQUIRED[parser]
    if harness.labels_are_steps or parser in ("dash", "none"):
        return None
    if expected_levels is ...:
        if mode_obj is not None:
            expected_levels = _default_levels(harness, mode_obj)
        else:
            expected_levels = harness.default_levels if harness.default_levels is not None else harness.levels
    if not expected_levels and mode_obj is None and harness.levels == ():
        return None  # e.g. meeting-smoke with no mode: its levels are per mode
    return tuple(f"{harness.level_label_prefix}{lvl}" for lvl in expected_levels)


def _classify_exit_0(harness, mode_obj, parser, levels, text, expected_levels, extra_args) -> RunOutcome:
    fails = [lv for lv in levels if lv.status == "FAIL"]
    if fails:
        return RunOutcome(
            "SUSPECT", levels,
            "parsed output disagrees with exit code — a FAIL level is present despite exit 0",
        )

    if parser == "none" and _RESET_WOULD_SEED_RE.search(text) is not None:
        # R5: a dry run changed nothing — never recorded as a real reset.
        return RunOutcome("DRY_RUN", levels, "dry run — nothing was changed")

    if not _has_terminal_marker(harness, text, parser, extra_args):
        return RunOutcome(
            "SUSPECT", levels,
            "parsed output disagrees with exit code — no terminal marker found despite exit 0",
        )

    if levels and all(lv.status == "SKIP" for lv in levels):
        # R8: whatever the exit convention, a run that skipped everything
        # exercised nothing.
        return RunOutcome(
            "SUSPECT", levels,
            "every parsed level SKIPped but exit 0 — nothing was exercised",
        )

    expected = _expected_labels(harness, mode_obj, parser, expected_levels)
    if expected is not None:
        got = [lv.label for lv in levels]
        missing = [lbl for lbl in expected if lbl not in got]
        extra = [lbl for lbl in got if lbl not in expected]
        dupes = sorted({lbl for lbl in got if got.count(lbl) > 1})
        if missing or extra or dupes or not expected:
            parts = []
            if not expected:
                parts.append("no level was expected")
            if missing:
                parts.append(f"missing {', '.join(missing)}")
            if extra:
                parts.append(f"unexpected {', '.join(extra)}")
            if dupes:
                parts.append(f"repeated {', '.join(dupes)}")
            return RunOutcome("SUSPECT", levels,
                              "parsed levels disagree with the levels run — " + "; ".join(parts))

    if harness.known_labels:
        unknown = sorted({lv.label for lv in levels} - set(harness.known_labels))
        if unknown:
            return RunOutcome("SUSPECT", levels,
                              f"unknown step label(s) {', '.join(unknown)} — the registry's label table is stale")

    problem = _total_problem(parser, text, expected)
    if problem is not None:
        return RunOutcome("SUSPECT", levels, f"TOTAL line disagrees with exit 0: {problem}")

    if _is_partial(parser, text):
        return RunOutcome("PARTIAL", levels, "exit 0 but the harness says it did not run everything — not a full pass")

    skipped = [lv.label for lv in levels if lv.status == "SKIP"]
    if skipped:
        # Any skipped level, whatever the harness's own terminal says (booking
        # and timezone print ALL PASS after a SKIP line): not a full pass.
        return RunOutcome("PARTIAL", levels, f"exit 0 but SKIP: {', '.join(skipped)} — not a full pass")

    return RunOutcome("PASS", levels, "ok")
