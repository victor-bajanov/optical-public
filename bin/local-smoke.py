#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Run smoke harnesses against the local e2e stack: the real worker under
workerd on loopback, every provider replaced by the fake (calendar-mocks).
Plan: internal design notes ("Harness changes" 11 and 12,
"Snapshots and instant reset", card H4). Runbook: "Local smoke".

  uv run bin/local-smoke.py [options] ["<harness.py> [args]" ...]

For each harness (and each provider under --provider both) it:

  1. starts a stack (worker/local/launch.mjs) on its own ports and its own
     state dir under worker/.local-e2e/<run>/, mirroring the provider's env
     block (ENV_BLOCKS), and waits for it to be healthy;
  2. restores the fixture's snapshot (card N1; --fixture, default `empty`):
     the launcher is started with the fixture definition
     (bin/fixtures/local/<name>.toml, resolved per provider: `baseline` on
     Microsoft is `baseline-ms`) and restores the cached snapshot at boot
     (worker/.local-e2e/snapshots/, keyed by the fixture's inputs and the
     stack's port). On a cache miss the job BUILDS it on its own stack:
     registers the CLI PKCE clients (smoke-cli, smoke-cli-delegation), mints
     the cast if the fixture keeps it (mint = "build"), runs the fixture's
     [[seed]] steps (bin scripts, run like a harness), then asks the
     launcher to take the snapshot and restore it in place
     (POST /__fake/local-e2e/snapshot on the fake port);
  3. reads the stack's virtual clock (GET /__local/clock, card K1);
  4. takes the cast from the snapshot's cast.env (mint = "build"), or mints
     it headlessly on the clock (mint = "run", e.g. `empty`): mint-token.py
     --local for the single identity, mu-smoke-login.py --local for the
     fixture's letters (A, B, C, A_DLG and, on Microsoft, MSA); every email
     passed, so nothing prompts;
  5. runs `uv run bin/<harness.py> [args]` with the harness env
     (SMOKE_TARGET=local, SCHEDULER_URL, SMOKE_LOCAL_*, D1_DATABASE_ID=local,
     the clock's offset, time-machine root and site hook from
     bin/_local_clock.py, installed once per campaign, and the tokens), so
     the harness's datetime.now(), and every Python it starts, is the
     stack's. Tokens live only in the child's environment, never on
     disk; the child env is an allow-list of the parent's plus those, so a
     stale live token or CLOUDFLARE_API_TOKEN in the shell can't leak in;
  6. leak-checks: no outbound call the launcher's router refused, no fault
     in the fake's journal (a 501 for something unmodelled, a handler
     crash, a failed fake-side call), and no fake-side call off loopback;
     then the cleanup diff (card N1): D1's rows and the fake's records
     (events, ACL rules, sharing, send-as, directory) after the harness
     against the same read taken just before it, which on a snapshot
     fixture is the snapshot itself; each read waits for the stack to
     settle (the launcher's settle route: no delivery pending, logs quiet,
     no DO alarm armed or running). Anything left behind fails a passing
     harness ("leak"). Churn no harness can undo is not compared (logs,
     OAuth codes, plans, last-seen stamps, sync tokens, revision counters,
     mail, rows soft-deleted by revoke or consume). Credentials are compared
     by presence, not value: identity_tokens.refresh_token_encrypted present
     vs wiped, and each account's Optical session (oauth_tokens, per client,
     access and refresh) live vs revoked; and every cast bearer that
     answered GET /v1/whoami before the harness must still answer after
     (a 401 after a clock jump past the access token's lifetime, with its
     session still live, is expiry, not destruction). A
     token-destructive harness declares what it is expected to destroy with
     a module-level literal, e.g.
       LOCAL_SMOKE_DESTROYS = ("d1:identity_tokens:changed:{B}",
                               "bearer:whoami:removed:{B}/*")
     (fnmatch patterns over finding keys `d1:<table>:<op>:<primary key>`,
     `fake:<record kind>:<op>:<owner>/<id>` and
     `bearer:whoami:<op>:<address>/<VAR>`; the source and table are
     literal, the op is `removed` or `changed`, only the id may glob; {A}
     {B} {C} {MSA} are the run's cast addresses); a match is reported as
     expected_destroyed, not a leak. A harness whose destruction depends on
     the run defines local_smoke_destroys(provider, argv) returning that
     run's exact list (evaluated alone, builtins only, the literal in scope;
     the literal is the fallback), e.g. multiuser's M7 only when --levels
     has 7;
  7. tears down (stops the stack; deletes, keeps or keeps-on-failure the
     state dir per --state; --keep leaves the stack running).

With no harness it runs the proof: start, mint and `GET /v1/whoami` per
provider (`--provider both` proves Google and Microsoft sign-in).

--suite NAME runs a suite from bin/local-suites.toml instead of explicit
runs (card C1, Q4): `core` (CI's floor; empty, it is the proof), `affected`
(core plus the groups the path map adds for the changes since --base SHA:
the branch diff from the merge base, plus uncommitted and untracked files;
an "everything" path makes it `full`) or `full` (core plus every group, on
each provider; groups and hooks whose card hasn't landed are listed on
stderr, not run) or `full-extra` (full minus core: CI's Full legs).
--print-tier FILE prints the CI tier (`skip`, `core`,
`affected` or `full`) for a file of changed paths and exits; --labels-json
adds the PR's labels (`local-e2e:full` selects `full`, and only it: an
"everything" path is `core` in CI).

--profile NAME (card T12) sets the worker posture: `default` runs the
fixture's env block (its `profile`, else the provider's own); any other runs
its own env block for every provider, with MEMBERSHIP_ALLOWLIST narrowed to
the invited cast of bin/fixtures/local/<NAME>.toml. A fixture that doesn't
fit the run's profile is exit 2 (run_env_block). A suite run may name a
profile ({run, profile}): it then starts from that profile's fixture, not
--fixture; a profile this tree lacks is listed, not run.

--quirk NAME|JSON (repeatable) and --quirk-profile NAME (card Q3) turn the
FAKE's quirks on (calendar-mocks: PUT /__fake/quirks): named, opt-in provider
misbehaviour such as a dropped webhook, a throttle or a refused write, or a
named set of them (realistic, hostile). Not --profile, which is the WORKER's
posture. A quirk is on only while each harness runs: the fixture, the mints
and the cleanup diff's reads see a well-behaved fake; summary.json records
each run's quirks and how often each fired, and results.json keys a quirked
run apart (`|quirks=<names>`), so it is never a harness's local twin. The
default run, and every --suite, turns no quirk on (plan L9).

--mutate [ROW|QUIRK] runs the (quirk, harness, step) table, [[mutate]] in
bin/local-suites.toml (all rows, or those with that id or quirk): each row's
harness with its quirk on, expecting the named step to go red (`expect =
"fail"`: the harness notices the provider misbehaving) or the harness to
pass (`expect = "pass"`: tolerated). A row passes on its verdict, not its
harness: ok, or gap (a known gap the row records); undetected, wrong_step,
not_tolerated, not_fired (the quirk never fired: the row proves nothing) and
gap_closed fail it. Exit 0 every row ok or gap, 1 otherwise, 3 a stack error.
CI's Full legs run it as a step of its own.

`{provider}` in a harness's args is replaced by the run's provider:
  uv run bin/local-smoke.py --provider both "regression-smoke.py --provider {provider}"

--parallel N runs up to N harnesses at once, each on its own stack (ports
--port-base + 2*slot and +1, its own state copy). Every harness starts from
the fixture, so order doesn't matter.

Outputs (git-ignored): worker/.local-e2e/<run>/summary.json (this run, for
CI), each harness's log next to it (plus, for a run that didn't pass, the
fake's journal and state, fetched before teardown), and
worker/.local-e2e/results.json (the
last local result per harness and provider, keyed by HEAD and a hash of the
uncommitted diff; the smoke runner reads it before a live run).

Exit: 0 all passed; 1 a harness failed, skipped (its exit 2 = no step ran:
skip, usage or preflight; status `skip`), exited 0 with steps SKIPPED
(status `partial`, unless the suite entry's `expect_partial` names exactly
those steps for its provider: then a pass) or leaked; 2 bad usage; 3 the
stack, the fixture or the mint failed (infrastructure, not a harness
verdict); 130 interrupted (SIGTERM or Ctrl-C: every child and launcher is
stopped first, --keep included).
--keep prints each launcher's pid, which is its process group, and records
it in summary.json: `kill -TERM -- -<pgid>` stops it.

Snapshots (git-ignored, never committed) hold the fixture's cast tokens in
cast.env and the per-snapshot seed in manifest.json: fake-only keys, valid
only against a loopback worker started from that snapshot. Delete
worker/.local-e2e/snapshots/ to force a rebuild; a changed input (a
migration, the fixture, a seed script, calendar-mocks, the override list)
rebuilds on its own.

Needs no secrets and touches nothing off loopback: no `op run`.
"""
from __future__ import annotations

import argparse
import ast
import fnmatch
import functools
import hashlib
import importlib.util
import json
import os
import queue
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Mapping

BIN = Path(__file__).resolve().parent
REPO = BIN.parent
WORKER = REPO / "worker"
LOCAL_ROOT = WORKER / ".local-e2e"
CAST_FILE = WORKER / "local" / "cast.json"
SUITES_FILE = BIN / "local-suites.toml"
TSX = WORKER / "node_modules" / ".bin" / "tsx"
LAUNCH = "local/launch.mjs"

_d1_spec = importlib.util.spec_from_file_location("_d1_cmd", BIN / "_d1_cmd.py")
assert _d1_spec and _d1_spec.loader
_d1_cmd = importlib.util.module_from_spec(_d1_spec)
_d1_spec.loader.exec_module(_d1_cmd)

_clock_spec = importlib.util.spec_from_file_location("_local_clock", BIN / "_local_clock.py")
assert _clock_spec and _clock_spec.loader
_local_clock = importlib.util.module_from_spec(_clock_spec)
_clock_spec.loader.exec_module(_local_clock)

_registry_spec = importlib.util.spec_from_file_location("_smoke_registry", BIN / "_smoke_registry.py")
assert _registry_spec and _registry_spec.loader
_smoke_registry = importlib.util.module_from_spec(_registry_spec)
sys.modules.setdefault("_smoke_registry", _smoke_registry)  # its dataclasses resolve their module
_registry_spec.loader.exec_module(_smoke_registry)

# The wrangler.toml env block a provider's stack mirrors.
ENV_BLOCKS = {"google": "dev"}
PROVIDERS = tuple(ENV_BLOCKS)
# Every provider a harness knows (_smoke_lib.PROVIDERS). A suite run may name
# any of these; a campaign runs only the ones this tree has a stack for
# (PROVIDERS: the public tree has no Microsoft env block, so `both` there is
# Google alone).
KNOWN_PROVIDERS = ("google", "microsoft")
FIXTURES_DIR = BIN / "fixtures" / "local"

# --profile: the env block every provider's stack mirrors (None: ENV_BLOCKS,
# each provider's own) and the fixture definition whose invited cast becomes
# the exact MEMBERSHIP_ALLOWLIST (None: the launcher's cast-wide wildcard).
_PROFILE_BLOCKS: dict[str, str | None] = {"default": None}
_PROFILE_FIXTURES: dict[str, str | None] = {"default": None}
PROFILES = tuple(_PROFILE_BLOCKS)
# Every profile a suite run may name; one this tree lacks (the public tree has
# no [env.trial]) is left out of a suite with a note, never an error.
KNOWN_PROFILES = ("default", "trial")
RESERVED_PORTS = (8787, 8788)
DEFAULT_PORT_BASE = 18800
LOCAL_DB_ID = "local"

# The CLI clients the mint scripts use, registered in the local D1 the way
# bin/register-pkce-client.sh registers them live. mint-token --local never
# listens on the redirect (it stops at it), so the port is nominal. They live
# in worker/local/cli-clients.json because the rows they become are in every
# snapshot: snapshot.mjs hashes that file into the cache key.
_CLI = json.loads((WORKER / "local" / "cli-clients.json").read_text())
CLI_REDIRECT_URI: str = _CLI["redirect_uri"]
CLI_CLIENT_ROWS: tuple[Mapping[str, str], ...] = tuple(_CLI["clients"])   # id, name, type
CLI_CLIENTS: tuple[str, ...] = tuple(c["id"] for c in CLI_CLIENT_ROWS)
CLI_SCOPES: str = _CLI["scopes"]

# Mirrors worker/local/launch.mjs NO_EGRESS_ENV (pinned by the test): every
# child gets it too, so a harness's own wrangler CLI (local D1) can't fetch
# cf.json, send metrics, check for updates or authenticate to Cloudflare.
NO_EGRESS_ENV = {
    "CLOUDFLARE_CF_FETCH_ENABLED": "false",
    "WRANGLER_SEND_METRICS": "false",
    "WRANGLER_SEND_ERROR_REPORTS": "false",
    "WRANGLER_HIDE_BANNER": "true",
    "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV": "false",
    "CLOUDFLARE_INCLUDE_PROCESS_ENV": "false",
    "CLOUDFLARE_API_TOKEN": "",
    "CLOUDFLARE_ACCOUNT_ID": "",
    "NO_COLOR": "1",
}

# The parent's variables a child may inherit. Everything else (live tokens,
# SMOKE_* retargeting, D1 ids, Cloudflare and 1Password credentials) is
# dropped: the child's harness env is built here, from nothing.
_INHERIT = frozenset({"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TMPDIR", "TZ"})
_INHERIT_PREFIXES = ("LC_", "UV_", "XDG_")
# Names the orchestrator owns; a mint's export block may not override them.
_OWNED = frozenset({"SMOKE_TARGET", "SCHEDULER_URL", "SMOKE_LOCAL_STATE", "SMOKE_LOCAL_UPSTREAM",
                    "SMOKE_LOCAL_WRANGLER_ENV"})

_HARNESS_RE = re.compile(r"[a-z0-9][a-z0-9_-]*\.py\Z")
_NOT_HARNESSES = frozenset({"local-smoke.py", "smoke-runner.py", "mint-token.py", "mu-smoke-login.py",
                            "google-direct-login.py"})


# =============================================================================
# Pure pieces
# =============================================================================


def providers_for(choice: str) -> list[str]:
    if choice == "both":
        return list(PROVIDERS)
    if choice in PROVIDERS:
        return [choice]
    raise ValueError(f"unknown provider {choice!r}")


def load_suites(path: Path = SUITES_FILE) -> dict:
    """bin/local-suites.toml: the named suites (`--suite`) and the Skip tier's
    paths. The one place CI's harness set lives."""
    return tomllib.loads(path.read_text())


FULL_LABEL = "local-e2e:full"
EVERYTHING = "everything"
_OWN_HARNESS_RE = re.compile(r"bin/([a-z0-9][a-z0-9_-]*)-smoke\.py\Z")


def path_groups(path: str, suites: dict | None = None) -> set[str]:
    """The groups bin/local-suites.toml's path map adds for one changed path
    ({"everything"} for a Full path; empty: Core alone)."""
    suites = suites if suites is not None else load_suites()
    out: set[str] = set()
    for rule in suites.get("affected", []):
        if any(fnmatch.fnmatchcase(path, g) for g in rule["paths"]):
            out.update(rule["adds"])
    m = _OWN_HARNESS_RE.match(path)
    if m and m.group(1) in suites.get("groups", {}):
        out.add(m.group(1))   # "any other bin/<x>-smoke.py": that harness
    return {EVERYTHING} if EVERYTHING in out else out


def affected_groups(changed: list[str], suites: dict | None = None) -> set[str]:
    suites = suites if suites is not None else load_suites()
    out: set[str] = set()
    for c in changed:
        out |= path_groups(c, suites)
    return {EVERYTHING} if EVERYTHING in out else out


def _is_mapped(path: str, suites: dict) -> bool:
    return any(fnmatch.fnmatchcase(path, g) for rule in suites.get("affected", []) for g in rule["paths"])


def unreachable_harnesses(suites: dict, bin_dir: Path = BIN) -> list[str]:
    """bin/*-smoke.py harnesses no change to their own file would run: no group
    named after them, or one whose runs don't use them."""
    out = []
    for p in sorted(bin_dir.glob("*-smoke.py")):
        if p.name in _NOT_HARNESSES:
            continue
        groups = suites.get("groups", {})
        runs = [RunSpec.from_entry(e).name for g in path_groups(f"bin/{p.name}", suites) & set(groups)
                for e in groups[g].get("runs", [])]
        if p.name not in runs:
            out.append(p.name)
    return out


def unmapped_src_dirs(suites: dict, src_dir: Path = WORKER / "src") -> list[str]:
    """worker/src/ directories no rule covers whole (a file added there later
    would select nothing on purpose or by accident: make it a decision)."""
    return [d.name for d in sorted(src_dir.iterdir())
            if d.is_dir() and not _is_mapped(f"worker/src/{d.name}/__any__.ts", suites)]


def _key(s: "RunSpec") -> tuple:
    return (s.name, s.args, s.flags, s.profile, s.quirks, s.quirk_profile, s.fixture)


def _dedupe(specs: list["RunSpec"]) -> list["RunSpec"]:
    seen: dict = {}
    out = []
    for s in specs:
        first = seen.get(_key(s))
        if first is None:
            seen[_key(s)] = s
            out.append(s)
        elif first.expect_partial != s.expect_partial:
            raise ValueError(f"{s.name} {' '.join(s.args)}: two entries disagree on its expect_partial "
                             f"({dict(first.expect_partial)} vs {dict(s.expect_partial)})")
    return out


def suite_specs(name: str, changed: list[str] | None = None,
                suites: dict | None = None) -> tuple[list["RunSpec"], list[str]]:
    """The runs of `core`, `affected` (needs `changed`) or `full`, or of any
    other named [suites] list, plus notes on what it leaves out for now."""
    suites = suites if suites is not None else load_suites()
    named = suites["suites"]
    core = [RunSpec.from_entry(e) for e in named.get("core", [])]
    groups = suites.get("groups", {})
    if name == "affected":
        if changed is None:
            raise ValueError("--suite affected needs --base SHA")
        picked = affected_groups(changed, suites)
        if EVERYTHING in picked:
            return suite_specs("full", suites=suites)
        selected = [g for g in groups if g in picked]   # file order
        hooks: dict = {}
    elif name in ("full", "full-extra"):
        if name == "full-extra":
            # Full minus core: CI's Full legs, when local-e2e already ran core.
            full, notes = suite_specs("full", suites=suites)
            done = {_key(s) for s in core}
            return [s for s in full if _key(s) not in done], notes
        selected = list(groups)
        hooks = suites.get("full", {}).get("hooks", {})
    elif name in named:
        return [RunSpec.from_entry(e) for e in named[name]], []
    else:
        raise ValueError(f"unknown suite {name!r} (bin/local-suites.toml has: "
                         f"{', '.join(sorted([*named, 'affected', 'full', 'full-extra']))})")
    specs, notes = list(core), []
    for g in selected:
        if groups[g].get("pending"):
            notes.append(f"{g}: not run yet (card {groups[g]['pending']})")
            continue
        specs += [RunSpec.from_entry(e) for e in groups[g].get("runs", [])]
    notes += [f"{h}: not built yet ({what})" for h, what in hooks.items()]
    absent = [s for s in specs if s.profile not in PROFILES]
    notes += [f"{s.name}: profile {s.profile} is not in this tree, not run" for s in absent]
    return _dedupe([s for s in specs if s.profile in PROFILES]), notes


def inherit_suite_setup(specs: list["RunSpec"], providers: "Sequence[str]", suites: dict | None = None, *,
                        cli_profile: str = "default",
                        cli_fixture: str | None = None) -> tuple[list["RunSpec"], list[str]]:
    """A command-line run spec (the smoke runner's local runs are bare
    specs) that is a bin/local-suites.toml run takes that entry's setup, so
    it runs as CI runs it: its flags, its expect_partial, and its profile
    and fixture unless the command line named another. It matches when the
    script is the entry's and its args are the entry's exactly, {provider}
    filled in with a provider of this campaign the entry runs on (or left
    as is). Entries with that run that disagree on the setup make it
    ambiguous (config-smoke.py is a core run and a trial-profile run): it
    takes nothing. The file stays the one source of truth: nothing in the
    runner or the registry repeats a flag. Returns the specs and a note per
    spec that took something."""
    suites = suites if suites is not None else load_suites()
    raw = [e for v in suites.get("suites", {}).values() if isinstance(v, list) for e in v]
    raw += [e for g in suites.get("groups", {}).values() if isinstance(g, dict) for e in g.get("runs", [])]
    entries = []
    for e in raw:
        try:
            entries.append(RunSpec.from_entry(e))
        except ValueError:
            continue   # the suite paths report it; a bare spec just doesn't match it
    out, notes = [], []
    for spec in specs:
        setups = set()
        for e in entries:
            if e.name != spec.name:
                continue
            provs = [p for p in providers if not e.providers or p in e.providers]
            if spec.args == e.args or any(spec.args == tuple(e.argv(p)) for p in provs):
                setups.add((e.flags, e.profile, e.fixture, e.expect_partial))
        if len(setups) != 1:
            out.append(spec)
            continue
        flags, profile, fixture, expect = setups.pop()
        took = []
        new = spec
        if flags and not spec.flags:
            new = replace(new, flags=flags)
            took.append("flags " + ", ".join(f"{k}={v}" for k, v in flags))
        if profile != "default" and spec.profile == "default" and cli_profile in ("default", profile):
            new = replace(new, profile=profile)
            took.append(f"profile {profile}")
        if fixture is not None and spec.fixture is None and cli_fixture in (None, fixture):
            new = replace(new, fixture=fixture)
            took.append(f"fixture {fixture}")
        if expect and not spec.expect_partial:
            new = replace(new, expect_partial=expect)
            took.append("expect_partial " + "; ".join(f"{p}: {', '.join(st)}" for p, st in expect))
        if took:
            notes.append(f"{shlex.join([spec.name, *spec.args])} is a bin/local-suites.toml run: "
                         f"takes its {'; '.join(took)}")
        out.append(new)
    return out, notes


def changed_since(base: str, git: Callable[[list[str]], str]) -> list[str]:
    """Paths changed since `base`: the branch diff from the merge base to the
    working tree (so uncommitted edits count; --no-renames lists a move's old
    path too) plus untracked files."""
    mb = git(["merge-base", base, "HEAD"]).strip()
    out: list[str] = []
    for text in (git(["diff", "--name-only", "--no-renames", mb]),
                 git(["ls-files", "--others", "--exclude-standard"])):
        for line in text.splitlines():
            if line.strip() and line.strip() not in out:
                out.append(line.strip())
    return out


def tier_for(changed: list[str], labels: list[str] | tuple[str, ...] = ()) -> str:
    """The CI tier for a PR's changed paths and labels: `full` for the
    `local-e2e:full` label (only the label: Full costs about an hour of
    runner time per provider); else `skip` when every path matches a Skip
    glob; else `core` for an "everything" path (CI runs `--suite core` then,
    since `--suite affected` would expand it to Full); else `affected` when
    the path map adds a group; else `core`. No paths (an empty diff) is
    `core`: never skip blind."""
    suites = load_suites()
    paths = [c.strip() for c in changed if c.strip()]
    if FULL_LABEL in labels:
        return "full"
    groups = affected_groups(paths, suites)
    globs = suites["skip"]["paths"]
    if paths and all(any(fnmatch.fnmatchcase(c, g) for g in globs) for c in paths):
        return "skip"
    return "affected" if groups and EVERYTHING not in groups else "core"


def stack_ports(slot: int, base: int) -> tuple[int, int]:
    """(worker, fake) ports of stack `slot`: base + 2*slot and the next one."""
    w = base + 2 * slot
    for p in (w, w + 1):
        if p < 1024 or p > 65535 or p in RESERVED_PORTS:
            raise ValueError(f"port {p} (from --port-base {base}) is privileged, out of range or wrangler dev's "
                             f"{'/'.join(map(str, RESERVED_PORTS))}")
    return w, w + 1


def parse_exports(stdout: str) -> dict[str, str]:
    """The `export K=V` / `unset K` block mint-token and mu-smoke-login print."""
    out: dict[str, str] = {}
    for line in stdout.splitlines():
        line = line.strip()
        if line.startswith("export ") and "=" in line:
            k, v = line[len("export "):].split("=", 1)
            out[k.strip()] = v
        elif line.startswith("unset "):
            for k in line[len("unset "):].split():
                out.pop(k, None)
    return out


@dataclass(frozen=True)
class Stack:
    slot: int
    provider: str
    env_block: str
    worker_port: int
    fake_port: int
    state_dir: Path
    log_path: Path
    # The launcher's virtual-clock offset (card K1), read once it is ready.
    clock_offset_ms: int | None = None

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.worker_port}"

    @property
    def upstream_origin(self) -> str:
        return f"http://127.0.0.1:{self.fake_port}"


def clock_env(stack: Stack) -> dict[str, str]:
    """Card K1: the variables that put a Python child, and every Python it
    starts in turn, on the stack's virtual clock (bin/_local_clock.py: the
    offset, the time-machine root, and the site hook first on PYTHONPATH). A
    Python that can't load time-machine refuses to start rather than run on
    the wall clock. Empty until the clock has been read."""
    if stack.clock_offset_ms is None:
        return {}
    return _local_clock.child_env(stack.clock_offset_ms, {})


def py_cmd(script: str | Path, *args: str) -> list[str]:
    """`uv run` for a Python child of the campaign. Plain, like the harness's
    own children: time-machine comes from clock_env, not `--with`."""
    return _local_clock.uv_run_args(str(script), *args)


def script_name(cmd: list[str]) -> str:
    """The script a py_cmd runs, for logs."""
    return next((Path(a).name for a in cmd if a.endswith(".py")), cmd[0])


def base_env(parent: Mapping[str, str]) -> dict[str, str]:
    """The parent's allow-listed variables plus NO_EGRESS_ENV: the launcher's
    whole environment, and the start of every child's."""
    env = {k: v for k, v in parent.items() if k in _INHERIT or k.startswith(_INHERIT_PREFIXES)}
    env.update(NO_EGRESS_ENV)
    return env


_MS_LETTER_RE = re.compile(r"MS_([ABC]_(?:BEARER|REFRESH|EXPECTED_EMAIL|CLIENT_ID|MINTED_AT))\Z")
# A slot's token family: <stem>_<suffix> (_smoke_registry project_identity's set).
_FAMILY_SUFFIXES = ("BEARER", "REFRESH", "EXPECTED_EMAIL", "CLIENT_ID", "MINTED_AT")


def _load_bin_module(name: str):
    spec = importlib.util.spec_from_file_location(name, BIN / f"{name}.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules.setdefault(name, mod)
    spec.loader.exec_module(mod)
    return mod


@functools.cache
def _registry():
    """bin/_smoke_registry.py (it loads _smoke_lib, hence httpx), loaded on
    first use: only a harness run's projection needs it."""
    return _load_bin_module("_smoke_registry")


@functools.cache
def _identity():
    return _load_bin_module("_smoke_identity")


def mode_identities(harness: str | None, provider: str) -> dict[str, str]:
    """{env prefix: slot} for `harness` on `provider`, straight from the live
    runner's registry (Mode.identities), so the mapping lives in one place.
    Primary sentinels (the single identity, SCHEDULER_*) are left out: the
    mint-token export already carries them. A harness the registry doesn't
    know (bin/local-scenarios/) gets {}. Two modes of one provider naming
    different slots for one prefix is a registry change this projection
    can't follow, so it refuses rather than guess."""
    if not harness:
        return {}
    entry = _registry().HARNESSES.get(Path(harness).stem)
    if entry is None:
        return {}
    out: dict[str, str] = {}
    for mode in entry.modes:
        if mode.provider != provider:
            continue
        for prefix, slot in mode.identities.items():
            try:
                _identity().slot_env_stem(slot)
            except ValueError:
                continue
            if out.setdefault(prefix, slot) != slot:
                raise ValueError(f"{entry.name}'s {provider} modes map {prefix} to both {out[prefix]} and {slot}")
    return out


def project_cast(tokens: Mapping[str, str], provider: str, harness: str | None = None) -> dict[str, str]:
    """mu-smoke-login --provider microsoft prints MS_<L>_*; the live runner
    projects microsoft:a/b/c onto the plain <L>_* names every harness reads
    (_smoke_registry.project_identity). Same here, keeping the MS_ names;
    MS_A_DLG_* and MS_MSA_* are those slots' live names and stay as they are.

    With `harness`, each prefix its registry mode maps to a slot gets that
    slot's whole family (mode_identities): delegation-smoke's A is the
    <provider>:a-dlg slot (A_DLG_* / MS_A_DLG_*), account A on the delegation
    client. The prefix's old family goes first, so no field of another slot
    (a smoke-cli A_MINTED_AT) survives under it."""
    out = dict(tokens)
    if provider == "microsoft":
        for k, v in tokens.items():
            m = _MS_LETTER_RE.match(k)
            if m:
                out[m.group(1)] = v
    for prefix, slot in mode_identities(harness, provider).items():
        stem = _identity().slot_env_stem(slot)
        if stem == prefix:
            continue
        for suffix in _FAMILY_SUFFIXES:
            out.pop(f"{prefix}_{suffix}", None)
            if f"{stem}_{suffix}" in tokens:
                out[f"{prefix}_{suffix}"] = tokens[f"{stem}_{suffix}"]
    return out


def child_env(parent: Mapping[str, str], stack: Stack, tokens: Mapping[str, str]) -> dict[str, str]:
    """A harness's (or mint's) whole environment: the parent's allow-list,
    the minted exports, then the local target, which nothing overrides. A
    mint export may restate an owned name (mu-smoke-login always prints
    SCHEDULER_URL) but never move it."""
    target = {
        "SMOKE_TARGET": "local",
        "SCHEDULER_URL": stack.origin,
        "SMOKE_LOCAL_STATE": str(stack.state_dir),
        "SMOKE_LOCAL_UPSTREAM": stack.upstream_origin,
        "SMOKE_LOCAL_WRANGLER_ENV": stack.env_block,
        "D1_DATABASE_ID": LOCAL_DB_ID,
    }
    clash = sorted(k for k in set(tokens) & _OWNED if tokens[k] != target[k])
    if clash:
        raise ValueError(f"a mint export tried to set {', '.join(clash)}; the orchestrator owns those")
    env = base_env(parent)
    env.update(tokens)
    env.update(NO_EGRESS_ENV)
    env.update(target)
    env.update(clock_env(stack))
    return env


def launcher_cmd(env_block: str, port: int, fake_port: int, state_dir: Path,
                 flags: Mapping[str, str] | None = None, fixture: Path | None = None,
                 tail_delay_ms: int = 0) -> list[str]:
    """No --seed: the launcher draws one per run and keeps it in memory, so
    no derived secret is ever on a command line. With --fixture it restores
    the cached snapshot, whose seed it reads from the snapshot's manifest.
    `flags` are feature vars on top of the env block (launch.mjs --flag),
    sorted; the launcher refuses a protected name (worker/local/overrides.mjs).
    `tail_delay_ms` (--tail-delay-ms) holds the log sink back like live
    `wrangler tail` delivery lag; 0 (the default) passes nothing."""
    cmd = [str(TSX), LAUNCH, "--env", env_block, "--port", str(port), "--fake-port", str(fake_port),
           "--state", str(state_dir)]
    for name in sorted(flags or {}):
        cmd += ["--flag", f"{name}={flags[name]}"]
    if fixture is not None:
        cmd += ["--fixture", str(fixture)]
    if tail_delay_ms:
        cmd += ["--tail-delay-ms", str(tail_delay_ms)]
    return cmd


_FLAG_NAME_RE = re.compile(r"[A-Z][A-Z0-9_]*\Z")


def _tail_delay_ms(text: str) -> int:
    """--tail-delay-ms: a whole, non-negative number of milliseconds."""
    if not text.isdigit():
        raise argparse.ArgumentTypeError(f"--tail-delay-ms needs a whole number of ms, got {text!r}")
    return int(text)


def parse_flag(text: str) -> tuple[str, str]:
    """`NAME=VALUE` (--flag): an upper-case var name, as launch.mjs takes it."""
    name, eq, value = text.partition("=")
    if not eq or not _FLAG_NAME_RE.match(name):
        raise ValueError(f"--flag {text!r}: expected NAME=VALUE with an upper-case var name")
    return name, value


# --- card Q3: fake quirks (--quirk, --quirk-profile) --------------------------
# A calendar-mocks quirk is a named deviation from well-behaved provider
# behaviour (a throttle, a dropped webhook, a stale sync token); the fake's
# control plane turns them on (PUT /__fake/quirks {profile?, quirks}). Not to
# be confused with --profile, the WORKER posture (an env block, card T12).
# The fake validates names, params and profiles; this only checks the shape.

_QUIRK_NAME_RE = re.compile(r"[a-z][a-z0-9_]*\Z")
_QUIRK_PROFILE_RE = re.compile(r"[a-z][a-z0-9_-]*\Z")
_QUIRK_FIELDS = frozenset({"name", "params", "scope", "times"})
_QUIRK_SCOPE_KEYS = frozenset({"modules", "accounts", "routes", "callers"})


def check_activation(act) -> dict:
    """One quirk activation as the fake takes it: {name, params?, scope?,
    times?}; `scope` lists modules, accounts, routes or callers (the worker's
    calls are caller "app", a harness's direct ones "tester")."""
    if not isinstance(act, dict) or "name" not in act or set(act) - _QUIRK_FIELDS:
        raise ValueError(f"a quirk is a name or {{name, params?, scope?, times?}}: {act!r}")
    if not isinstance(act["name"], str) or not _QUIRK_NAME_RE.match(act["name"]):
        raise ValueError(f"quirk name {act['name']!r}: snake_case, as the fake defines it")
    times = act.get("times")
    if times is not None and (not isinstance(times, int) or isinstance(times, bool) or times < 1):
        raise ValueError(f"quirk {act['name']}: times must be a positive integer")
    scope = act.get("scope")
    if scope is not None and (not isinstance(scope, dict) or set(scope) - _QUIRK_SCOPE_KEYS or not all(
            isinstance(v, list) and v and all(isinstance(s, str) and s for s in v) for v in scope.values())):
        raise ValueError(f"quirk {act['name']}: scope is {{modules|accounts|routes|callers: [names]}}")
    return dict(act)


def parse_quirk(text: str) -> dict:
    """--quirk NAME, or a JSON activation: '{"name": "throttle", "params": {"status": 503}, "times": 3}'."""
    text = text.strip()
    if text.startswith("{"):
        try:
            act = json.loads(text)
        except ValueError as e:
            raise ValueError(f"--quirk {text!r}: not JSON ({e})") from None
        return check_activation(act)
    return check_activation({"name": text})


def quirk_body(profile: str | None, quirks) -> dict | None:
    """The PUT /__fake/quirks body, or None for a quirk-free run (no quirk
    and no profile, or the `default` profile): the default run never touches
    the fake's quirks (plan L9)."""
    quirks = [check_activation(q) for q in quirks]
    if profile is not None and not _QUIRK_PROFILE_RE.match(profile):
        raise ValueError(f"--quirk-profile {profile!r}: a fake quirk profile name (realistic, hostile, ...)")
    if profile in (None, "default"):
        return {"quirks": quirks} if quirks else None
    return {"profile": profile, "quirks": quirks}


def quirk_label(body: Mapping | None) -> str:
    """`realistic+webhook_drop`: what a quirked run is keyed by in results.json."""
    if not body:
        return ""
    return "+".join([*([body["profile"]] if body.get("profile") else []), *(q["name"] for q in body.get("quirks", []))])


def _canonical(act: Mapping) -> str:
    return json.dumps(act, sort_keys=True, separators=(",", ":"))


def register_clients_cmd(env_block: str, state_dir: Path) -> list[str]:
    rows = ", ".join(
        f"('{c['id']}', '{c['name']}', '{c['type']}', '[\"{CLI_REDIRECT_URI}\"]', '{CLI_SCOPES}', datetime('now'))"
        for c in CLI_CLIENT_ROWS)
    sql = ("INSERT INTO oauth_clients (id, name, type, redirect_uris, allowed_scopes, created_at) VALUES "
           f"{rows} ON CONFLICT(id) DO UPDATE SET redirect_uris=excluded.redirect_uris, "
           "allowed_scopes=excluded.allowed_scopes;")
    return _d1_cmd.d1_execute_cmd(sql, wrangler_env=env_block, persist_to=state_dir)


@dataclass(frozen=True)
class Cast:
    raw: dict

    @classmethod
    def load(cls, path: Path = CAST_FILE) -> "Cast":
        return cls(json.loads(path.read_text()))

    def of(self, provider: str) -> dict:
        return self.raw[provider]


def cast_addresses(cast: Cast, provider: str) -> set[str]:
    """Every address the fake can sign in for `provider` (fake-config.mjs seeds them)."""
    c = cast.of(provider)
    out = {c["a"], c["b"], c["c"], *c.get("invitees", [])}
    if "msa" in c:
        out.add(c["msa"])
    if "other_tenant" in c:
        out.add(c["other_tenant"]["attendee"])
    return out


_N1_CAST_KEYS = frozenset({"mint", "letters"})


def load_fixture_def(name: str, cast: Cast | None = None) -> dict:
    """bin/fixtures/local/<name>.toml, checked: a profile, and per provider an
    `invited` list and one `uninvited` address, every one a cast account of
    that provider, none uninvited and invited at once."""
    path = FIXTURES_DIR / f"{name}.toml"
    try:
        fx = tomllib.loads(path.read_text())
    except (OSError, tomllib.TOMLDecodeError) as e:
        raise ValueError(f"fixture definition {path}: {e}") from e
    cast = cast or Cast.load()
    if fx.get("profile") not in PROFILES:
        raise ValueError(f"fixture {name!r}: profile {fx.get('profile')!r} is not one of {', '.join(PROFILES)}")
    table = fx.get("cast")
    # [cast]'s own keys are N1's (mint, letters); its sub-tables are the providers'.
    parts = ({k: v for k, v in table.items() if k not in _N1_CAST_KEYS}
             if isinstance(table, dict) else None)
    if not parts:
        raise ValueError(f"fixture {name!r}: no [cast.<provider>] table")
    invited_all: set[str] = set()
    for provider, part in parts.items():
        if provider not in cast.raw or not isinstance(part, dict):
            raise ValueError(f"fixture {name!r}: [cast.{provider}] is not a cast provider")
        known = cast_addresses(cast, provider)
        invited, uninvited = part.get("invited"), part.get("uninvited")
        if not isinstance(invited, list) or not invited or not isinstance(uninvited, str):
            raise ValueError(f"fixture {name!r}: [cast.{provider}] needs an `invited` list and an `uninvited` address")
        for a in [*invited, uninvited]:
            if a not in known:
                raise ValueError(f"fixture {name!r}: {a} is not a {provider} cast account (worker/local/cast.json)")
        invited_all |= set(invited)
    clash = sorted(invited_all & {part["uninvited"] for part in parts.values()})
    if clash:
        raise ValueError(f"fixture {name!r}: {', '.join(clash)} both invited and uninvited")
    return fx


def profile_env_block(profile: str, provider: str) -> str:
    """The env block `provider`'s stack mirrors under `profile`."""
    if profile not in _PROFILE_BLOCKS:
        raise ValueError(f"unknown profile {profile!r} (have: {', '.join(PROFILES)})")
    return _PROFILE_BLOCKS[profile] or ENV_BLOCKS[provider]


def run_env_block(profile: str, fx: "Fixture", provider: str) -> str:
    """The one rule for a stack's env block: a non-default profile's own
    block, else the fixture's (its `profile`, else the provider's). A fixture
    whose `profile` disagrees with the run's is refused: under a non-default
    profile, anything but a fixture naming its block or a provider-neutral
    one with none (empty); under the default, another profile's block (that
    profile's narrowed allow-list would be lost). Which fixture a run gets is
    Campaign.job_fixture's."""
    block = profile_env_block(profile, provider)
    if profile != "default":
        # Only the profile's own state: a fixture naming its block, or a
        # provider-neutral one with no block (empty).
        if not (fx.profile == block or (fx.profile is None and fx.provider == "any")):
            raise ValueError(f"fixture {fx.name!r} ({fx.profile or 'no env block'}, provider {fx.provider}) "
                             f"is not profile {profile!r}'s state: use a fixture naming env block {block!r} "
                             "or a provider-neutral one such as empty")
        return block
    owned = {b: p for p, b in _PROFILE_BLOCKS.items() if b is not None}
    if fx.profile in owned:
        raise ValueError(f"fixture {fx.name!r} is profile {owned[fx.profile]!r}'s; "
                         f"run it with --profile {owned[fx.profile]}")
    return fx.env_block(provider)


def profile_members(profile: str, cast: Cast) -> list[str] | None:
    """The exact allow-list a profile's stacks run with (every provider's
    invited cast, one deployment-wide list, sorted), or None for the
    launcher's cast-wide wildcard."""
    profile_env_block(profile, PROVIDERS[0])
    fixture = _PROFILE_FIXTURES[profile]
    if fixture is None:
        return None
    fx = load_fixture_def(fixture, cast)
    return sorted({a for key, part in fx["cast"].items() if key not in _N1_CAST_KEYS for a in part["invited"]})


def cast_env(provider: str, cast: Cast) -> dict[str, str]:
    """Cast addresses a harness reads from its environment that no mint
    exports, as the live runner's compose_env resolves them from config:
    ms-smoke step 6's cross-tenant attendee (MS2_ATTENDEE_EMAIL),
    meeting-find-smoke's calendar-only C (C_EMAIL, the provider's C, which S1
    offboards) and, on Microsoft, its cross-provider attendee
    (CROSS_PROVIDER_EMAIL, the Google A). Google also gets the direct
    client C's own token (extra_mint_cmds) is minted and spent with. Every
    provider gets poll-smoke's two invitees (INVITEE_A/B_EMAIL, the
    provider's own cast invitees). On Microsoft the cast's B signs in as a
    UPN apart from its mailbox (cast.json `b_upn`; the fake seeds the
    mailbox as B's primary SMTP address), so delegation-smoke runs M.UPN
    (DELEGATION_SMOKE_B_UPN), as the live runner does from
    [microsoft].b_upn."""
    inv = cast.of(provider)["invitees"]
    env = {"C_EMAIL": cast.of(provider)["c"], "INVITEE_A_EMAIL": inv[0], "INVITEE_B_EMAIL": inv[1]}
    # Harness change 13 (card T12): the direct clients _smoke_lib signs in
    # through for its own provider calls where the raw-token route is off.
    env.update(token_source_env(cast))
    if provider == "microsoft":
        env["MS2_ATTENDEE_EMAIL"] = cast.of("microsoft")["other_tenant"]["attendee"]
        env["CROSS_PROVIDER_EMAIL"] = cast.of("google")["a"]
        env["DELEGATION_SMOKE_B_UPN"] = cast.of("microsoft")["b_upn"]
    else:
        # The cast's installed client (the fake registers it; google-direct-login
        # --local mints with it): the harness must refresh with the minting client.
        direct = cast.of("google")["direct_client"]
        env["GOOGLE_DIRECT_CLIENT_ID"], env["GOOGLE_DIRECT_CLIENT_SECRET"] = direct["id"], direct["secret"]
    return env


def token_source_env(cast: Cast) -> dict[str, str]:
    """The fake's direct clients (cast.json `direct_client`), for _smoke_lib's
    control-plane token source (plan "Harness changes" 13)."""
    env = {"SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID": cast.of("google")["direct_client"]["id"]}
    ms = cast.raw.get("microsoft", {}).get("direct_client")
    if ms:
        env["SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID"] = ms["id"]
        env["SMOKE_LOCAL_MICROSOFT_TOKEN_REDIRECT_URI"] = ms["redirect_uri"]
    return env


def extra_mint_cmds(harness: str, provider: str, cast: Cast) -> list[list[str]]:
    """Per-harness mints beyond the cast's: meeting-find-smoke on Google
    shares C's free/busy with A on C's own direct Google token, which the
    live operator mints with `google-direct-login.py C` (C_GOOGLE_REFRESH)."""
    if harness == "meeting-find-smoke.py" and provider == "google":
        return [py_cmd(BIN / "google-direct-login.py", "C", "--local", "--email", cast.of("google")["c"])]
    return []


def _read_log(path: Path) -> str:
    try:
        return path.read_text(errors="replace")
    except OSError:
        return ""


def default_letters(provider: str) -> tuple[str, ...]:
    return ("A", "B", "C", "A_DLG") + (("MSA",) if provider == "microsoft" else ())


def mint_cmds(provider: str, origin: str, cast: Cast,
              letters: tuple[str, ...] | None = None) -> tuple[list[str], list[str]]:
    """(single identity via mint-token, the lettered cast via mu-smoke-login)."""
    c = cast.of(provider)
    single = py_cmd(BIN / "mint-token.py", "--local", "--url", origin, "--provider", provider,
                    "--login-hint", c["a"])
    letters = list(letters if letters is not None else default_letters(provider))
    multi = py_cmd(BIN / "mu-smoke-login.py", *letters, "--local", "--url", origin,
                   "--provider", provider, "--email-a", c["a"], "--email-b", c["b"], "--email-c", c["c"])
    if "MSA" in letters:
        multi += ["--email-msa", c["msa"]]
    return single, multi


def cast_env_text(tokens: Mapping[str, str]) -> str:
    """The `export` block a snapshot keeps as cast.env (parse_exports reads it)."""
    return "".join(f"export {k}={tokens[k]}\n" for k in sorted(tokens))


def harness_path(name: str) -> Path:
    """`bin/<name>` (or bin/local-scenarios/<name>), a runnable harness."""
    if not _HARNESS_RE.match(name) or name in _NOT_HARNESSES:
        raise ValueError(f"{name!r} is not a harness script name (e.g. config-smoke.py)")
    for d in (BIN, BIN / "local-scenarios"):
        p = d / name
        if p.is_file():
            return p
    raise ValueError(f"no harness {name!r} in bin/ or bin/local-scenarios/")


@dataclass(frozen=True)
class RunSpec:
    name: str
    args: tuple[str, ...] = ()
    providers: tuple[str, ...] = ()   # empty: every provider the campaign runs
    flags: tuple[tuple[str, str], ...] = ()   # feature vars for this run's stacks (launch.mjs --flag)
    profile: str = "default"   # the worker posture this run's stacks take (--profile), card T12
    # Card Q3: fake quirks on for this run's harness (canonical JSON
    # activations) and a fake quirk profile; only a --mutate row sets them,
    # never a suite entry (from_entry refuses both).
    quirks: tuple[str, ...] = ()
    quirk_profile: str | None = None
    # The steps a provider's run skips by design (`expect_partial`, sorted
    # per provider): that exact partial counts as a pass, any other skip set
    # stays a failure, and a declared run that goes fully green fails stale.
    expect_partial: tuple[tuple[str, tuple[str, ...]], ...] = ()
    fixture: str | None = None   # the fixture this run starts from (default: the campaign's), card LS2

    @classmethod
    def parse(cls, text: str, providers: tuple[str, ...] = (),
              flags: tuple[tuple[str, str], ...] = (), profile: str = "default",
              fixture: str | None = None) -> "RunSpec":
        parts = shlex.split(text)
        if not parts:
            raise ValueError("an empty harness spec")
        if profile in PROFILES:
            # A profile this tree lacks may name a script it lacks too.
            harness_path(parts[0])
        return cls(parts[0], tuple(parts[1:]), tuple(providers), tuple(flags), profile, fixture=fixture)

    @classmethod
    def from_entry(cls, entry) -> "RunSpec":
        """A bin/local-suites.toml run: a string, or {run, providers, flags,
        profile, expect_partial, fixture}: `providers` a non-empty list of
        known providers, `flags` a table of NAME = "value" feature vars for
        this run's stacks, `profile` a known profile its stacks take (default:
        the campaign's), `expect_partial` a table of provider = [step, ...]:
        the exact steps that provider's run skips by design, `fixture` the
        bin/fixtures/local/ fixture it starts from whatever the campaign's
        --fixture (a scenario that needs seeded state, e.g. limits.py on
        near-quota). A run names a profile or a fixture, not both: a profile
        brings its own fixture."""
        if isinstance(entry, str):
            return cls.parse(entry)
        if (not isinstance(entry, dict)
                or set(entry) - {"run", "providers", "flags", "profile", "expect_partial", "fixture"}
                or "run" not in entry):
            raise ValueError(
                f"a run is a string or {{run, providers, flags, profile, expect_partial, fixture}}: {entry!r}")
        profile = entry.get("profile", "default")
        if profile not in KNOWN_PROFILES:
            raise ValueError(f"profile must be one of {', '.join(KNOWN_PROFILES)}: {entry!r}")
        fixture = entry.get("fixture")
        if fixture is not None:
            if profile != "default":
                raise ValueError(f"a run names a profile or a fixture, not both: {entry!r}")
            load_fixture(fixture)
        providers = entry.get("providers", None)
        if providers is not None and (not isinstance(providers, list) or not providers
                                      or not all(p in KNOWN_PROVIDERS for p in providers)):
            raise ValueError(f"providers must be a non-empty list of {', '.join(KNOWN_PROVIDERS)}: {entry!r}")
        flags = entry.get("flags", {})
        if not isinstance(flags, dict) or not all(isinstance(v, str) for v in flags.values()):
            raise ValueError(f"flags must be a table of NAME = \"value\": {entry!r}")
        parsed = tuple(sorted(parse_flag(f"{k}={v}") for k, v in flags.items()))
        expect = _expect_partial(entry.get("expect_partial", {}), providers, entry)
        return replace(cls.parse(entry["run"], tuple(providers or ()), parsed, profile, fixture),
                       expect_partial=expect)

    def argv(self, provider: str) -> list[str]:
        return [a.replace("{provider}", provider) for a in self.args]

    def expected_partial(self, provider: str) -> tuple[str, ...] | None:
        """The steps `provider`'s run skips by design, or None (none may skip)."""
        return dict(self.expect_partial).get(provider)


def _expect_partial(raw, providers: list[str] | None, entry) -> tuple[tuple[str, tuple[str, ...]], ...]:
    if not isinstance(raw, dict):
        raise ValueError(f"expect_partial must be a table of provider = [step, ...]: {entry!r}")
    out = []
    for prov, steps in raw.items():
        if prov not in KNOWN_PROVIDERS or (providers is not None and prov not in providers):
            raise ValueError(f"expect_partial names {prov!r}, which this run never runs on: {entry!r}")
        if (not isinstance(steps, list) or not steps or not all(isinstance(x, str) and x for x in steps)
                or len(set(steps)) != len(steps)):
            raise ValueError(f"expect_partial.{prov} must be a non-empty list of distinct step names: {entry!r}")
        out.append((prov, tuple(sorted(steps))))
    return tuple(sorted(out))


def partial_verdict(text: str, expected: tuple[str, ...] | None,
                    provider: str) -> tuple[str, list[str], str | None]:
    """An exit-0 run's (status, skipped steps, note) against its declared
    expected partial: `pass` for a full run with nothing declared or for
    exactly the declared skip set (the terminal's count agreeing), `partial`
    for any other partial, `fail` for a declared one that ran fully green
    (the declaration is stale)."""
    skipped = list(_smoke_registry.skipped_steps(text))
    if not _smoke_registry.reports_partial(text):
        if expected is None:
            return "pass", skipped, None
        return "fail", skipped, (f"stale expect_partial: {','.join(expected)} declared skipped, but the run "
                                 f"skipped none (drop the declaration from bin/local-suites.toml)")
    count = _smoke_registry.partial_skip_count(text)
    if expected is not None and tuple(sorted(skipped)) == expected and count == len(skipped):
        return "pass", skipped, f"partial (expected: {','.join(expected)})"
    want = f"expected: {','.join(expected)}" if expected is not None else f"none expected on {provider}"
    return "partial", skipped, f"skipped {','.join(skipped) or 'nothing named'} ({want})"


# =============================================================================
# Card Q3: the mutation table (plan "Fidelity strategy" 5): --mutate
# =============================================================================
#
# A harness step that passes against a fake whose relevant behaviour is broken
# is a loose assertion. Each [[mutate]] row of bin/local-suites.toml runs one
# harness with a fake quirk on and names the step that must go red (`expect =
# "fail"`), or says the harness must ride the quirk out (`expect = "pass"`,
# tolerated). A row whose ideal outcome isn't today's carries `gap` (a known
# harness or worker gap, reported and not fixed here): it is reported as
# `gap` while the gap holds and fails as `gap_closed` once it doesn't, so the
# table is updated. A row whose quirk never fired proves nothing: `not_fired`.

_MUTATION_ID_RE = re.compile(r"[a-z0-9][a-z0-9-]*\Z")
_MUTATION_FIELDS = frozenset({"id", "run", "providers", "flags", "fixture", "quirks", "quirk_profile", "step",
                              "expect", "why", "gap"})
# The verdicts a --mutate run passes on.
MUTATION_OK = frozenset({"ok", "gap"})


@dataclass(frozen=True)
class MutationRow:
    id: str
    spec: RunSpec          # the run, with its quirks
    step: str              # the step label as the harness prints it (M6, L1, B4, webhook-check, ...)
    expect: str            # "fail": the step must go red; "pass": the harness must tolerate the quirk
    why: str
    gap: str = ""          # a known gap: today's outcome is the other one


def registry_name(script: str) -> str:
    """The harness's key in bin/_smoke_registry.py HARNESSES (its result grammar)."""
    return Path(script).stem


def load_mutations(suites: dict | None = None, select: str | None = None) -> list[MutationRow]:
    """The [[mutate]] rows, checked; `select` (an id, a quirk name or a quirk
    profile; None or "*" = all) picks some."""
    suites = suites if suites is not None else load_suites()
    rows: list[MutationRow] = []
    seen_ids: set[str] = set()
    seen_specs: dict[RunSpec, str] = {}
    for raw in suites.get("mutate", []):
        if not isinstance(raw, dict) or set(raw) - _MUTATION_FIELDS:
            raise ValueError(f"a mutation row is {{{', '.join(sorted(_MUTATION_FIELDS))}}}: {raw!r}")
        rid = raw.get("id")
        if not isinstance(rid, str) or not _MUTATION_ID_RE.match(rid):
            raise ValueError(f"mutation row id {rid!r}: lower-case words and dashes")
        if rid in seen_ids:
            raise ValueError(f"mutation row id {rid!r} appears twice")
        for key in ("step", "why"):
            if not isinstance(raw.get(key), str) or not raw[key].strip():
                raise ValueError(f"mutation row {rid}: {key} is required")
        if raw.get("expect") not in ("fail", "pass"):
            raise ValueError(f"mutation row {rid}: expect is \"fail\" (the step goes red) or \"pass\" (tolerated)")
        gap = raw.get("gap", "")
        if not isinstance(gap, str):
            raise ValueError(f"mutation row {rid}: gap is a sentence")
        quirks = raw.get("quirks", [])
        if not isinstance(quirks, list):
            raise ValueError(f"mutation row {rid}: quirks is a list of activations")
        acts = tuple(_canonical(check_activation(q)) for q in quirks)
        body = quirk_body(raw.get("quirk_profile"), [json.loads(a) for a in acts])
        if body is None:
            raise ValueError(f"mutation row {rid}: no quirk and no quirk_profile mutates nothing")
        spec = RunSpec.from_entry({k: raw[k] for k in ("run", "providers", "flags", "fixture") if k in raw})
        if registry_name(spec.name) not in _registry().HARNESSES:
            raise ValueError(f"mutation row {rid}: {spec.name} has no result grammar in bin/_smoke_registry.py")
        spec = replace(spec, quirks=acts, quirk_profile=body.get("profile"))
        if spec in seen_specs:
            raise ValueError(f"mutation rows {seen_specs[spec]} and {rid} run the same thing twice: make it one row")
        seen_ids.add(rid)
        seen_specs[spec] = rid
        rows.append(MutationRow(rid, spec, raw["step"].strip(), raw["expect"], raw["why"].strip(), gap.strip()))
    if select in (None, "*"):
        return rows
    picked = [r for r in rows if select in (r.id, r.spec.quirk_profile)
              or any(json.loads(q)["name"] == select for q in r.spec.quirks)]
    if not picked:
        raise ValueError(f"--mutate {select!r}: no mutation row has that id or uses that quirk "
                         f"(rows: {', '.join(r.id for r in rows)})")
    return picked


def _result_mode(spec: RunSpec) -> str | None:
    """The registry mode with its own result grammar that `spec`'s args select
    (regression-smoke --webhook-check prints `webhook-check OK:` lines)."""
    harness = _registry().HARNESSES[registry_name(spec.name)]
    for m in harness.modes:
        switches = [a for a in m.args if a.startswith("--") and a != "--provider"]
        if m.parser and switches and all(a in spec.args for a in switches):
            return m.name
    return None


def _quirks_fired(result: Mapping) -> bool:
    """Every explicit activation fired at least once (a profile-only row: any
    of the profile's)."""
    active = ((result.get("quirks") or {}).get("active")) or []
    explicit = [q for q in active if not str(q.get("source", "explicit")).startswith("profile:")]
    fired = [isinstance(q.get("fired"), int) and q["fired"] > 0 for q in (explicit or active)]
    return bool(fired) and (all(fired) if explicit else any(fired))


# The last line of an uncaught exception: `AssertionError: B6: claim slot: 502`,
# `httpx.HTTPStatusError: Client error ...`, `SystemExit: ...`.
_EXCEPTION_LINE_RE = re.compile(r"^(?:[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt)|SystemExit)(?::\s*(?P<msg>.*))?$")


def _names_step(step: str, text: str) -> bool:
    """`step` as a whole label in `text` (B6, not B60; webhook-check)."""
    return re.search(rf"(?<![\w.-]){re.escape(step)}(?![\w.-])", text) is not None


def _failed_at_step(step: str, levels, log_text: str) -> tuple[bool, str]:
    """Whether the harness went red at `step`, and where it went red: the
    step's own FAIL line; or, when the harness printed no line for the step,
    an uncaught exception whose last line names the step (`webhook-check
    FAILED:`, `B6: claim slot`). Anything else (a crash in the harness's own
    setup, an exception naming no step, another step's FAIL) is not."""
    def mine(lv) -> bool:
        return step in (lv.label, f"L{lv.label}")
    statuses = [lv.status for lv in levels if mine(lv)]
    failed = [lv.label for lv in levels if lv.status == "FAIL"]
    if statuses:
        if statuses[-1] == "FAIL":
            return True, f"its step line is FAIL"
        return False, f"{step} {statuses[-1]}; failed: {', '.join(failed) or 'no step line'}"
    exc = [ln.strip() for ln in log_text.splitlines() if _EXCEPTION_LINE_RE.match(ln.strip())]
    if not exc:
        return False, f"no {step} line and no exception; failed: {', '.join(failed) or 'nothing'}"
    last = exc[-1]
    if failed:
        return False, f"no {step} line; failed: {', '.join(failed)}; last exception: {last[:160]}"
    if _names_step(step, last):
        return True, f"its exception: {last[:160]}"
    return False, f"no {step} line, and the last exception names another place: {last[:160]}"


def mutation_verdict(row: MutationRow, result: Mapping, log_text: str) -> dict:
    """{verdict, detail} for one row's job: ok, undetected, wrong_step,
    not_tolerated, not_fired, gap, gap_closed or error."""
    status = result.get("status")
    if status not in ("pass", "fail", "skip", "partial", "leak"):
        return {"verdict": "error", "detail": f"the job didn't run the harness to a verdict ({status}): "
                                              f"{result.get('error') or 'see its log'}"}
    if not _quirks_fired(result):
        return {"verdict": "not_fired", "detail": "the quirk never fired, so the run proves nothing: "
                                                  "the harness doesn't reach what it breaks (fix the row)"}
    levels = _registry().parse_results(registry_name(row.spec.name), log_text, _result_mode(row.spec))
    at_step, where = _failed_at_step(row.step, levels, log_text)
    if row.expect == "fail":
        if status != "fail":
            verdict, detail = "undetected", f"the harness ran {status} with the quirk on: {row.step} didn't notice"
        elif at_step:
            verdict, detail = "ok", f"{row.step} went red, as it must ({where})"
        else:
            verdict, detail = "wrong_step", f"the harness failed, but not at {row.step}: {where}"
        bad, good = "undetected", "ok"
    else:
        if status == "pass":
            verdict, detail = "ok", f"tolerated: the harness passed with the quirk on ({row.step} ran)"
        elif row.gap and status == "fail" and not at_step:
            # A known gap is the named step failing, nothing else: a harness
            # that died first proves nothing about it.
            verdict, detail = "wrong_step", f"the harness failed, but not at {row.step}: {where}"
        else:
            verdict, detail = "not_tolerated", f"the harness ran {status} with the quirk on (expected to ride it out): {where}"
        bad, good = "not_tolerated", "ok"
    if row.gap:
        if verdict == bad:
            return {"verdict": "gap", "detail": f"known gap at {row.step} ({where}): {row.gap}"}
        if verdict == good:
            return {"verdict": "gap_closed", "detail": f"{detail}; the known gap is closed, drop the row's gap note"}
    return {"verdict": verdict, "detail": detail}


# =============================================================================
# Fixtures (card N1): bin/fixtures/local/<name>.toml
# =============================================================================

_FIXTURE_NAME_RE = re.compile(r"[a-z][a-z0-9-]*\Z")


@dataclass(frozen=True)
class SeedStep:
    run: str
    args: tuple[str, ...] = ()

    def argv(self, provider: str) -> list[str]:
        return [a.replace("{provider}", provider) for a in self.args]


@dataclass(frozen=True)
class Fixture:
    """A fixture definition. `provider` is "google", "microsoft" or "any";
    `profile` the env block (absent: the provider's ENV_BLOCKS entry);
    `counterparts` the fixture to run for another provider; `mint` "build"
    (the cast is minted when the snapshot is built and kept in cast.env) or
    "run" (minted after every restore); `seed` the steps run on a build."""
    name: str
    path: Path
    description: str
    provider: str
    profile: str | None
    counterparts: Mapping[str, str]
    mint: str
    letters: tuple[str, ...]
    seed: tuple[SeedStep, ...]
    tenants: tuple[str, ...] = ()
    unsigned: tuple[str, ...] = ()

    def env_block(self, provider: str) -> str:
        return self.profile or ENV_BLOCKS[provider]

    def letters_for(self, provider: str) -> tuple[str, ...]:
        return self.letters or default_letters(provider)


def load_fixture(name: str) -> Fixture:
    if not isinstance(name, str) or not _FIXTURE_NAME_RE.match(name):
        raise ValueError(f"fixture name {name!r}: lower-case letters, digits and dashes")
    path = FIXTURES_DIR / f"{name}.toml"
    if not path.is_file():
        known = ", ".join(sorted(p.stem for p in FIXTURES_DIR.glob("*.toml")))
        raise ValueError(f"no fixture {name!r} in bin/fixtures/local/ (known: {known})")
    raw = tomllib.loads(path.read_text())
    provider = raw.get("provider", "any")
    if provider not in (*PROVIDERS, "any", "google", "microsoft"):
        raise ValueError(f"fixture {name}: unknown provider {provider!r}")
    cast = raw.get("cast", {})
    mint = cast.get("mint", "run")
    if mint not in ("build", "run"):
        raise ValueError(f"fixture {name}: cast.mint must be \"build\" or \"run\"")
    seed = tuple(SeedStep(step["run"], tuple(step.get("args", ()))) for step in raw.get("seed", ()))
    return Fixture(name=name, path=path, description=raw.get("description", ""), provider=provider,
                   profile=raw.get("profile"), counterparts=dict(raw.get("counterparts", {})), mint=mint,
                   letters=tuple(cast.get("letters", ())), seed=seed, tenants=tuple(raw.get("tenants", ())),
                   unsigned=tuple(raw.get("unsigned", ())))


def resolve_fixture(name: str, provider: str) -> Fixture:
    """The fixture `name` means on `provider`: itself, or its counterpart."""
    fx = load_fixture(name)
    if fx.provider in ("any", provider):
        return fx
    other = fx.counterparts.get(provider)
    if other is None:
        raise ValueError(f"fixture {name!r} is {fx.provider}-only and names no {provider} counterpart")
    twin = load_fixture(other)
    if twin.provider not in ("any", provider):
        raise ValueError(f"fixture {name!r}'s {provider} counterpart {other!r} is for {twin.provider}")
    return twin


def check_fixture(name: str, providers: list[str]) -> None:
    for prov in providers:
        fx = resolve_fixture(name, prov)
        for step in fx.seed:
            harness_path(step.run)


# =============================================================================
# Cleanup diff (card N1): what a harness left behind in D1 and in the fake
# =============================================================================

# Tables whose rows are churn no harness can or should undo: logs, OAuth
# codes, counters, plans (every resolve proposes one) and rate logs.
# oauth_tokens is compared as live sessions (OAUTH_SESSIONS_TABLE below).
D1_IGNORED_TABLES = frozenset({
    "_cf_METADATA", "d1_migrations", "sqlite_sequence", "audit_log", "solver_calls", "oauth_codes",
    "outbound_mail_counts", "proposed_plans", "poll_join_attempts",
})
# Columns that change on use: last-seen stamps, sync tokens and push
# channels (renewal), verification stamps.
D1_IGNORED_COLUMNS: Mapping[str, frozenset[str]] = {
    "users": frozenset({"last_seen"}),
    "identity_tokens": frozenset({"updated_at"}),
    "calendar_sync": frozenset({"next_sync_token", "channel_id", "channel_token", "channel_expires_at",
                                "channel_resource_id", "channel_callback_url"}),
    "calendar_feed_tokens": frozenset({"last_used_at"}),
    "delegations": frozenset({"verified_at"}),
    "tasks": frozenset({"updated_at"}),
}
# Credentials whose VALUE rotates on use (a refresh re-encrypts the stored
# IdP refresh token) but whose presence is state: compared as present or
# absent (NULL or empty: a wipe, e.g. identity_tokens' X'' on a rejected
# grant), never by value, and never shown.
D1_PRESENCE_COLUMNS: Mapping[str, frozenset[str]] = {
    "identity_tokens": frozenset({"refresh_token_encrypted"}),
}
# Optical's own sessions (oauth_tokens): every call can rotate rows, so the
# table is compared as which sessions are live, one per subject, client and
# kind (access, or refresh: refresh_of set), live = some row not revoked. A
# session that was live before and isn't after is "removed"; a new one (a
# sign-in, a refresh of a new client) is churn.
OAUTH_SESSIONS_TABLE = "oauth_tokens"


def _present(v) -> str:
    return "absent" if v is None or v == "" else "present"


def _live_sessions(table: Mapping | None) -> set[str]:
    out = set()
    for row in (table or {}).get("rows") or ():
        if row.get("revoked_at") is None:
            kind = "refresh" if row.get("refresh_of") is not None else "access"
            out.add(f"{row.get('subject')}/{row.get('client_id')}/{kind}")
    return out


# Soft deletes: a row with one of these columns set is the API's only way to
# remove it (a feed is revoked, a reveal or a pending action consumed), so
# the diff treats it as gone on both sides.
D1_TOMBSTONE_COLUMNS: Mapping[str, tuple[str, ...]] = {
    "calendar_feed_tokens": ("revoked_at",),
    "calendar_feed_reveals": ("consumed_at",),
    "pending_actions": ("consumed_at",),
}
# The fake's records a harness can leave behind, as (kind, slot, path): the
# slot None is the directory; a path step is a key, "*" (every key of a map,
# part of the record's id) or "[field]" (every item of a list, keyed by that
# field; "[]" keys an item by its content). Everything else in the store
# (tokens, change logs, push subscriptions, mail, id counters) is churn.
FAKE_RECORDS: tuple[tuple[str, str | None, tuple[str, ...]], ...] = (
    ("account", None, ("accounts", "[key]")),
    ("tenant", None, ("tenants", "[id]")),
    ("google calendar", "google.calendar.data.state", ("calendars", "*")),
    ("google event", "google.calendar.data.state", ("events", "*", "*")),
    ("google calendar list", "google.calendar.data.state", ("calendarList", "*")),
    ("google acl", "google.sharing.state", ("rules", "*", "*")),
    ("google meeting", "google.attendees.state", ("meetings", "*", "*")),
    ("gmail send-as", "google.gmail.state", ("sendAs", "*")),
    ("graph event", "graph-calendar-store.events", ("mailboxes", "*", "events", "[immutableId]")),
    ("graph calendar sharing", "graph-sharing.state", ("calendars", "*")),
    ("graph calendar link", "graph-sharing.state", ("links", "*", "[owner]")),
    ("graph mail grant", "graph-mail.state", ("grants", "[]")),
)
def _google_primary_at_default(rec) -> bool:
    """A Google account's primary calendar as the fake creates it on first
    use (calendar-mocks google/calendar/data.ts primaryCalendar): no id, no
    summary, UTC. Every Google account has one; the record is the fake's."""
    return (isinstance(rec, dict) and set(rec) == {"key", "ownerRef", "id", "timeZone", "summary"}
            and rec["id"] is None and rec["summary"] is None and rec["timeZone"] == "UTC" and rec["key"] == rec["ownerRef"])


# Records the fake materialises at a default on first touch (a Google
# calendar list on its first read, a Graph calendar's sharing on its first
# permissions read, a Google primary calendar on its first use): one at that
# default is the same as none. A value, or a predicate over the record.
FAKE_DEFAULT_RECORDS: dict[str, object] = {
    "google calendar list": [],
    "graph calendar sharing": {"organization": "freeBusyRead", "anonymous": "none", "users": []},
    "google calendar": _google_primary_at_default,
}


def _at_default(kind: str, rec) -> bool:
    if kind not in FAKE_DEFAULT_RECORDS:
        return False
    default = FAKE_DEFAULT_RECORDS[kind]
    return default(_comparable(rec)) if callable(default) else _comparable(rec) == default
# Record fields that move on every write (revision counters, etags, stamps).
FAKE_VOLATILE_FIELDS = frozenset({"rev", "sequence", "etag", "changeKey", "updatedMs", "modifiedMs", "pending"})


@dataclass(frozen=True)
class Finding:
    key: str
    detail: str = ""

    def __str__(self) -> str:
        return f"{self.key} ({self.detail})" if self.detail else self.key


@dataclass(frozen=True)
class StackState:
    """One read of a stack: D1 (read_d1) and the fake's export."""
    d1: Mapping
    fake: Mapping


def d1_file(state_dir: Path) -> Path:
    """The stack's D1 sqlite: the one non-metadata database Miniflare keeps."""
    d = Path(state_dir) / "v3" / "d1" / "miniflare-D1DatabaseObject"
    files = sorted(p for p in d.glob("*.sqlite") if p.name != "metadata.sqlite") if d.is_dir() else []
    if len(files) != 1:
        raise ValueError(f"expected one D1 database in {d}, found {[p.name for p in files]}")
    return files[0]


def _cell(v):
    return v.hex() if isinstance(v, (bytes, bytearray, memoryview)) else v


def read_d1(path: Path) -> dict:
    """{table: {"pk": [...], "cols": [...], "rows": [row dict]}}, read-only
    (the running worker keeps the file open)."""
    import sqlite3
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        out: dict = {}
        for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            info = db.execute(f'PRAGMA table_info("{table}")').fetchall()
            cols = [r[1] for r in info]
            pk = [r[1] for r in sorted((r for r in info if r[5]), key=lambda r: r[5])]
            rows = [dict(zip(cols, map(_cell, row))) for row in db.execute(f'SELECT * FROM "{table}"')]
            out[table] = {"pk": pk, "cols": cols, "rows": rows}
        return out
    finally:
        db.close()


def _short(v, n: int = 60) -> str:
    t = v if isinstance(v, str) else json.dumps(v, sort_keys=True, default=str)
    return t if len(t) <= n else t[:n - 1] + "…"


def _diff_d1(before: Mapping, after: Mapping) -> list[Finding]:
    out: list[Finding] = []
    for table in sorted(set(before) | set(after)):
        if table == OAUTH_SESSIONS_TABLE:
            gone = _live_sessions(before.get(table)) - _live_sessions(after.get(table))
            out.extend(Finding(f"d1:{table}:removed:{k}") for k in sorted(gone))
            continue
        if table in D1_IGNORED_TABLES:
            continue
        b, a = before.get(table) or {}, after.get(table) or {}
        cols = list(a.get("cols") or b.get("cols") or [])
        pk = list(a.get("pk") or b.get("pk") or [])
        ignored = D1_IGNORED_COLUMNS.get(table, frozenset())
        presence = D1_PRESENCE_COLUMNS.get(table, frozenset())
        kept = [c for c in cols if c not in ignored]
        ident = pk or [c for c in kept if c not in presence]

        tombstones = D1_TOMBSTONE_COLUMNS.get(table, ())

        def keyed(rows):
            out_rows = {}
            for row in rows or ():
                if any(row.get(c) is not None for c in tombstones):
                    continue
                out_rows["/".join(str(row.get(c)) for c in ident)] = {
                    c: (_present(row.get(c)) if c in presence else row.get(c)) for c in kept}
            return out_rows
        rb, ra = keyed(b.get("rows")), keyed(a.get("rows"))
        for k in sorted(set(rb) | set(ra)):
            if k not in rb:
                rest = {c: v for c, v in ra[k].items() if c not in ident and v is not None}
                out.append(Finding(f"d1:{table}:added:{k}", _short(rest, 120)))
            elif k not in ra:
                out.append(Finding(f"d1:{table}:removed:{k}"))
            elif rb[k] != ra[k]:
                changed = [c for c in kept if rb[k].get(c) != ra[k].get(c)]
                out.append(Finding(f"d1:{table}:changed:{k}",
                                   "; ".join(f"{c}: {_short(rb[k].get(c))} -> {_short(ra[k].get(c))}" for c in changed)))
    return out


def _walk(node, steps: tuple[str, ...], ids: tuple[str, ...] = ()):
    if not steps:
        yield ids, node
        return
    step, rest = steps[0], steps[1:]
    if step == "*":
        if isinstance(node, dict):
            for k in sorted(node):
                yield from _walk(node[k], rest, ids + (str(k),))
    elif step.startswith("[") and step.endswith("]"):
        field_name = step[1:-1]
        for item in node if isinstance(node, list) else ():
            if field_name and isinstance(item, dict):
                rid = str(item.get(field_name))
            else:
                rid = hashlib.sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()[:12]
            yield from _walk(item, rest, ids + (rid,))
    elif isinstance(node, dict) and step in node:
        yield from _walk(node[step], rest, ids)


def _gone(rec) -> bool:
    """A record the provider keeps after a delete (a cancelled Google event,
    an Outlook meeting cancelled by its organiser, which stays in each
    attendee's calendar as "Canceled: ..." until they remove it, an ACL rule
    deleted under revocation lag) is not there for the diff."""
    return isinstance(rec, dict) and (rec.get("status") == "cancelled" or rec.get("deleted") is True
                                      or rec.get("isCancelled") is True)


def _comparable(rec):
    return {k: v for k, v in rec.items() if k not in FAKE_VOLATILE_FIELDS} if isinstance(rec, dict) else rec


def _describe(rec) -> str:
    if not isinstance(rec, dict):
        return _short(rec)
    parts = [str(rec[k]) for k in ("summary", "subject", "address", "role") if isinstance(rec.get(k), str)]
    start = rec.get("start", rec.get("startMs"))
    if start is not None:
        parts.append(f"start {_short(start, 40)}")
    return ", ".join(parts)


def fake_records(snapshot: Mapping) -> dict[str, dict[str, object]]:
    store = (snapshot or {}).get("store") or {}
    accounts = ((store.get("directory") or {}).get("accounts")) or []
    refs = {f"{a.get('provider')}:{a.get('subject')}": a.get("address") for a in accounts if isinstance(a, dict)}
    out: dict[str, dict[str, object]] = {}
    for kind, slot, path in FAKE_RECORDS:
        root = store.get("directory") if slot is None else (store.get("slots") or {}).get(slot)
        recs: dict[str, object] = {}
        for ids, rec in _walk(root, path):
            if _gone(rec) or _at_default(kind, rec):
                continue
            recs["/".join(refs.get(i, i) for i in ids)] = rec
        out[kind] = recs
    return out


def _diff_fake(before: Mapping, after: Mapping) -> list[Finding]:
    out: list[Finding] = []
    rb_all, ra_all = fake_records(before), fake_records(after)
    for kind, _slot, _path in FAKE_RECORDS:
        rb, ra = rb_all.get(kind, {}), ra_all.get(kind, {})
        for k in sorted(set(rb) | set(ra)):
            if k not in rb:
                out.append(Finding(f"fake:{kind}:added:{k}", _describe(ra[k])))
            elif k not in ra:
                out.append(Finding(f"fake:{kind}:removed:{k}", _describe(rb[k])))
            elif _comparable(rb[k]) != _comparable(ra[k]):
                b, a = _comparable(rb[k]), _comparable(ra[k])
                fields = sorted(f for f in set(b) | set(a) if b.get(f) != a.get(f)) if isinstance(a, dict) and isinstance(b, dict) else []
                out.append(Finding(f"fake:{kind}:changed:{k}",
                                   "; ".join(filter(None, [_describe(ra[k]), "fields " + ", ".join(fields) if fields else ""]))))
    return out


def cast_bearers(tokens: Mapping[str, str]) -> dict[str, str]:
    """{bearer: the env var that names it}: every distinct `*_BEARER` the cast
    holds (an alias, e.g. Microsoft's A_BEARER = MS_A_BEARER, under its
    first name). Refresh tokens are never probed: using one rotates it."""
    out: dict[str, str] = {}
    for name in sorted(tokens):
        value = tokens[name]
        if name.endswith("_BEARER") and value and value not in out:
            out[value] = name
    return out


def _iso_ms(value) -> int | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def expired_bearers(alive: Mapping[str, tuple[str, str]], before_d1: Mapping, after_d1: Mapping,
                    now_ms: int | None) -> set[str]:
    """The `alive` bearers (bearer -> (var, email = the oauth_tokens subject))
    whose 401 after the harness is expiry, not destruction: a virtual clock
    jump past the access token's lifetime kills a bearer nobody revoked.
    Which row is a bearer's is unknown here (its hash needs the worker's
    key), so a bearer counts as expired only when EVERY unrevoked access row
    its subject had before has expired by `now_ms` (the virtual now at the
    after probe), and each such row's session (subject, client, access) is
    still live after: a refresh rotated it, nobody revoked it. A revocation
    is the session diff's finding, and the bearer's 401 stays "removed".

    Known residual: a harness that revokes a subject's session and then
    re-mints the same subject and client after a clock jump past the access
    lifetime leaves a live session of that (subject, client) behind. The
    old bearer's 401 then reads as expiry, and the session diff has nothing
    removed either, so that destruction goes unreported. Telling the two
    apart needs the bearer's own row, whose hash needs the worker's key."""
    if now_ms is None:
        return set()
    rows = ((before_d1 or {}).get(OAUTH_SESSIONS_TABLE) or {}).get("rows") or ()
    live_after = _live_sessions((after_d1 or {}).get(OAUTH_SESSIONS_TABLE))
    out = set()
    for bearer, (_var, subject) in alive.items():
        mine = [r for r in rows if r.get("subject") == subject and r.get("refresh_of") is None
                and r.get("revoked_at") is None]
        if not mine:
            continue
        expiries = [_iso_ms(r.get("expires_at")) for r in mine]
        if any(e is None or e > now_ms for e in expiries):
            continue
        if all(f"{subject}/{r.get('client_id')}/access" in live_after for r in mine):
            out.add(bearer)
    return out


def bearer_findings(alive: Mapping[str, tuple[str, str]], after: Mapping[str, int],
                    expired: frozenset[str] | set[str] = frozenset()) -> list[Finding]:
    """The cast bearers that answered /v1/whoami before the harness (`alive`:
    bearer -> (var, email)) and not after (`after`: bearer -> status). 401 is
    a dead credential ("removed"), unless the bearer is in `expired`
    (expired_bearers: its token's lifetime ran out on the virtual clock and
    its session is still live); any other refusal is "changed"."""
    out = []
    for bearer, (var, email) in sorted(alive.items(), key=lambda kv: kv[1]):
        status = after.get(bearer)
        if status == 200 or (status == 401 and bearer in expired):
            continue
        op = "removed" if status == 401 else "changed"
        out.append(Finding(f"bearer:whoami:{op}:{email}/{var}", f"HTTP {status}"))
    return out


def cleanup_diff(before: StackState, after: StackState) -> list[Finding]:
    """What the harness left behind: D1 findings, then the fake's."""
    return _diff_d1(before.d1, after.d1) + _diff_fake(before.fake, after.fake)


DESTROYS_NAME = "LOCAL_SMOKE_DESTROYS"
# What a declared destruction may name: `<source>:<table>:<op>:<id glob>`,
# source and table literal, op removed or changed (a leftover, "added", is
# never a destruction). Only the id part may hold glob characters.
DESTROYS_SOURCES = frozenset({"d1", "fake", "bearer"})
DESTROYS_OPS = frozenset({"removed", "changed"})
_GLOB_CHARS = frozenset("*?[]")


def check_destroys_pattern(pattern: str) -> None:
    parts = pattern.split(":", 3)
    if len(parts) != 4 or not parts[3]:
        raise ValueError(f"{DESTROYS_NAME} pattern {pattern!r}: expected <source>:<table>:<op>:<id>")
    source, table, op, _ = parts
    if source not in DESTROYS_SOURCES:
        raise ValueError(f"{DESTROYS_NAME} pattern {pattern!r}: source must be one of {sorted(DESTROYS_SOURCES)}")
    if not table or _GLOB_CHARS & set(table):
        raise ValueError(f"{DESTROYS_NAME} pattern {pattern!r}: the table (or record kind) must be literal")
    if op not in DESTROYS_OPS:
        raise ValueError(f"{DESTROYS_NAME} pattern {pattern!r}: the op must be literally removed or changed")


DESTROYS_FN = "local_smoke_destroys"
# What a scoped declaration may call: nothing that imports, reads or writes.
_DESTROYS_BUILTINS = {"list": list, "tuple": tuple, "dict": dict, "len": len, "any": any, "all": all, "set": set,
                      "enumerate": enumerate, "range": range, "zip": zip,
                      "sorted": sorted, "str": str}


def _checked_destroys(value, path: Path, what: str) -> tuple[str, ...]:
    if not isinstance(value, (tuple, list)) or not all(isinstance(v, str) for v in value):
        raise ValueError(f"{path.name}: {what} must be a tuple (or list) of strings")
    for v in value:
        try:
            check_destroys_pattern(v)
        except ValueError as e:
            raise ValueError(f"{path.name}: {what}: {e}") from None
    return tuple(value)


def harness_destroys(path: Path, provider: str | None = None, argv=None) -> tuple[str, ...]:
    """A harness's declared destruction for one run, read without importing
    the harness: its module-level `local_smoke_destroys(provider, argv)`
    function when it defines one and a run is named (the exact list for that
    provider and those args), else its `LOCAL_SMOKE_DESTROYS = (<str>, ...)`
    literal. The function is evaluated alone, with the literal in scope and no
    imports, I/O or other module names, so it stays a pure declaration."""
    tree = ast.parse(Path(path).read_text(), filename=str(path))
    static: tuple[str, ...] = ()
    fn = None
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == DESTROYS_FN:
            fn = node
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        if any(isinstance(t, ast.Name) and t.id == DESTROYS_NAME for t in targets):
            try:
                value = ast.literal_eval(node.value)
            except ValueError as e:
                raise ValueError(f"{path.name}: {DESTROYS_NAME} must be a literal tuple of strings") from e
            if not isinstance(value, (tuple, list)) or not all(isinstance(v, str) for v in value):
                raise ValueError(f"{path.name}: {DESTROYS_NAME} must be a literal tuple of strings")
            static = _checked_destroys(value, path, DESTROYS_NAME)
    if fn is None or provider is None:
        return static
    scope = {"__builtins__": _DESTROYS_BUILTINS, DESTROYS_NAME: static}
    try:
        exec(compile(ast.Module(body=[fn], type_ignores=[]), str(path), "exec"), scope)
        value = scope[DESTROYS_FN](provider, list(argv or ()))
    except Exception as e:
        raise ValueError(f"{path.name}: {DESTROYS_FN}({provider!r}, argv) failed: {e!r}") from None
    return _checked_destroys(value, path, DESTROYS_FN)


def split_expected(findings: list[Finding], patterns: tuple[str, ...], cast: "Cast",
                   provider: str) -> tuple[list[Finding], list[Finding]]:
    """(leaks, expected): findings matching a declared pattern are expected.
    {A} {B} {C} {MSA} in a pattern are the provider's cast addresses."""
    c = cast.of(provider)
    subs = {f"{{{k.upper()}}}": c[k] for k in ("a", "b", "c", "msa") if isinstance(c.get(k), str)}
    expanded = []
    for p in patterns:
        for k, v in subs.items():
            p = p.replace(k, v)
        expanded.append(p)
    leaks, expected = [], []
    for f in findings:
        (expected if any(fnmatch.fnmatchcase(f.key, p) for p in expanded) else leaks).append(f)
    return leaks, expected


def tree_key(git: Callable[[list[str]], str]) -> tuple[str, str]:
    """(HEAD, sha256 of the uncommitted diff plus untracked file names)."""
    head = git(["rev-parse", "HEAD"]).strip()
    h = hashlib.sha256()
    h.update(git(["diff", "HEAD", "--binary"]).encode())
    h.update(b"\0untracked\0")
    h.update(git(["ls-files", "--others", "--exclude-standard"]).encode())
    return head, h.hexdigest()


# A failed job's fake dump is a CI artifact: credentials in it are dead once
# the stack stops (derived from an in-memory seed), but never written anyway.
REDACTED = "<redacted>"
# The fake keeps live credentials as dict KEYS (`codes`, `accessTokens`,
# `refreshTokens`), so a matching key's whole value goes, not just strings.
_SECRET_KEY = re.compile(r"secret|password|tokens?$|codes?$|clientstate$|apikeys?$|authorization|cookie|"
                         r"code_verifier|assertion", re.I)
_SECRET_FORM = re.compile(r"(?<![\w])((?:[a-z_]*_)?(?:token|secret)|code|code_verifier|password|assertion)=[^&\s\"]*")
_SECRET_JSON = re.compile(r'("(?:[a-z_]*token|[a-z_]*secret|password|code|clientstate)"\s*:\s*")[^"]*(")', re.I)


def redact(value):
    """`value` with every credential-looking field and form or JSON pair
    replaced by REDACTED: keys (`clientSecret`, `refresh_token`, an
    `authorization` header, an OAuth `code`, Graph's `clientState`, and the
    fake's `codes`/`accessTokens`/`refreshTokens`/`apiKeys` maps whole),
    and `k=v` / `"k": "v"` pairs inside strings (request bodies, URLs, response bodies)."""
    if isinstance(value, dict):
        return {k: (REDACTED if isinstance(k, str) and _SECRET_KEY.search(k) and v not in (None, "")
                    else redact(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [redact(v) for v in value]
    if isinstance(value, str):
        return _SECRET_JSON.sub(rf"\g<1>{REDACTED}\g<2>", _SECRET_FORM.sub(rf"\g<1>={REDACTED}", value))
    return value


def leak_check(stack: Stack, http_get: Callable) -> list[str]:
    """Findings (empty = clean): refused outbound calls, fake faults, fake-side
    calls off loopback. An unreadable journal is a finding, never a pass."""
    findings: list[str] = []
    outbound = stack.state_dir / "outbound.jsonl"
    if outbound.exists():
        for line in outbound.read_text().splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                findings.append(f"outbound log line is not JSON: {line[:120]!r}")
                continue
            if e.get("outcome") != "fake":
                findings.append(f"router refused {e.get('method')} {e.get('host')} ({e.get('reason')})")
    for query, what in (("fault=true", "faults"), ("direction=outbound", "fake-side calls")):
        status, body = http_get(f"{stack.upstream_origin}/__fake/journal?{query}", {"Accept": "application/json"})
        if status != 200 or not isinstance(body, dict) or not isinstance(body.get("entries"), list):
            findings.append(f"fake journal ({what}) unreadable: HTTP {status}")
            continue
        for e in body["entries"]:
            line = f"{e.get('method')} {e.get('host')}{e.get('path') or ''} -> {e.get('status')}"
            if query == "fault=true":
                why = "unimplemented" if e.get("unimplemented") is not None else f"error {e.get('error')!r}"
                findings.append(f"fake fault: {line} ({why})")
            elif not _identity().is_loopback_host(urllib.parse.urlsplit(f"//{e.get('host') or ''}").hostname):
                findings.append(f"fake called off loopback: {line}")
    return findings


# =============================================================================
# The real platform (processes, HTTP, git)
# =============================================================================


class Platform:
    """Children (harnesses, mints, the D1 CLI) run in their own process
    groups and are tracked, so abort() can end them all on a SIGTERM/Ctrl-C."""

    def __init__(self) -> None:
        self._children: set[subprocess.Popen] = set()
        self._lock = threading.Lock()
        self._aborted = False

    def start_launcher(self, cmd: list[str], log_path: Path):
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(log_path, "wb") as log:
            # Own session: --keep leaves it running after we exit, and stop()
            # signals the whole group (tsx's node child included).
            return subprocess.Popen(cmd, cwd=WORKER, stdin=subprocess.DEVNULL, stdout=log,
                                    stderr=subprocess.STDOUT, start_new_session=True,
                                    env=base_env(os.environ))

    def alive(self, handle) -> bool:
        return handle.poll() is None

    def pid(self, handle) -> int:
        """The launcher's pid, which is also its process group (own session)."""
        return handle.pid

    @staticmethod
    def _killpg(proc: subprocess.Popen, sig: int) -> None:
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass

    def abort(self) -> None:
        """Ends every running child's process group; later run() calls refuse."""
        with self._lock:
            self._aborted = True
            children = list(self._children)
        for c in children:
            self._killpg(c, signal.SIGTERM)
        for c in children:
            try:
                c.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self._killpg(c, signal.SIGKILL)

    def stop(self, handle) -> None:
        if handle.poll() is not None:
            return
        try:
            os.killpg(handle.pid, signal.SIGTERM)
            handle.wait(timeout=20)
        except subprocess.TimeoutExpired:
            os.killpg(handle.pid, signal.SIGKILL)
            handle.wait(timeout=10)
        except ProcessLookupError:
            pass

    def run(self, cmd, *, env=None, log_path=None, cwd=None) -> tuple[int, str, str]:
        log = None
        if log_path is not None:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log = open(log_path, "wb")
        try:
            with self._lock:
                if self._aborted:
                    raise KeyboardInterrupt("local-smoke is shutting down")
                proc = subprocess.Popen(
                    cmd, cwd=cwd or REPO, env=env, stdin=subprocess.DEVNULL, start_new_session=True,
                    stdout=log if log else subprocess.PIPE, stderr=subprocess.STDOUT if log else subprocess.PIPE,
                    text=log is None)
                self._children.add(proc)
            try:
                out, err = proc.communicate()
            finally:
                with self._lock:
                    self._children.discard(proc)
            return proc.returncode, out or "", err or ""
        finally:
            if log:
                log.close()

    def http_get_json(self, url: str, headers: Mapping[str, str] | None = None) -> tuple[int, object]:
        if not _identity().is_loopback_host(urllib.parse.urlsplit(url).hostname):
            raise ValueError(f"refusing a non-loopback GET {url}")
        req = urllib.request.Request(url, headers={"user-agent": "optical-local-smoke/1", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
                status = r.status
        except urllib.error.HTTPError as e:
            raw, status = e.read(), e.code
        except (urllib.error.URLError, OSError):
            return 0, None
        try:
            return status, json.loads(raw)
        except ValueError:
            return status, None

    def http_post_json(self, url: str, body: object, method: str = "POST") -> tuple[int, object]:
        """A JSON POST (or PUT) to the stack (the launcher's snapshot route,
        the fake's quirks). Loopback only."""
        if not _identity().is_loopback_host(urllib.parse.urlsplit(url).hostname):
            raise ValueError(f"refusing a non-loopback {method} {url}")
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method=method,
                                     headers={"user-agent": "optical-local-smoke/1",
                                              "content-type": "application/json", "accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                raw, status = r.read(), r.status
        except urllib.error.HTTPError as e:
            raw, status = e.read(), e.code
        except (urllib.error.URLError, OSError):
            return 0, None
        try:
            return status, json.loads(raw)
        except ValueError:
            return status, None

    def http_put_json(self, url: str, body: object) -> tuple[int, object]:
        return self.http_post_json(url, body, method="PUT")

    def read_d1(self, state_dir: Path) -> dict:
        return read_d1(d1_file(state_dir))

    def git(self, args: list[str]) -> str:
        return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True, check=True).stdout


# =============================================================================
# The campaign
# =============================================================================


class StackError(RuntimeError):
    """The stack, fixture or mint failed: exit 3, not a harness verdict."""


# One line per job on stdout as it takes a slot and starts (its stack, mints
# and harness follow): the smoke runner shows that job's batch row running
# from here on, not from the batch's spawn (bin/smoke-runner.py
# _run_local_batch parses it). `index` is the job's position in summary.json's
# `runs`; the JSON keys only ever grow.
START_PREFIX = "local-smoke:start "


def start_line(index: int, harness: str, provider: str) -> str:
    return START_PREFIX + json.dumps({"index": index, "harness": harness, "provider": provider})


def parse_start_line(line: str) -> "tuple[int, str, str] | None":
    """(index, harness, provider) of a start line, else None."""
    if not line.startswith(START_PREFIX):
        return None
    try:
        d = json.loads(line[len(START_PREFIX):])
    except ValueError:
        return None
    if not isinstance(d, dict) or type(d.get("index")) is not int or not isinstance(d.get("harness"), str):
        return None
    return d["index"], d["harness"], str(d.get("provider", ""))


@dataclass
class Job:
    index: int
    spec: RunSpec | None   # None: the proof (whoami)
    provider: str
    result: dict = field(default_factory=dict)
    mutation: MutationRow | None = None   # a --mutate row (card Q3)

    @property
    def label(self) -> str:
        return self.spec.name if self.spec else "(whoami)"


def _tail(path: Path, n: int = 20) -> str:
    try:
        return "\n".join(path.read_text(errors="replace").splitlines()[-n:])
    except OSError:
        return ""


class Campaign:
    def __init__(self, *, platform, specs: list[RunSpec], parent_env: Mapping[str, str], provider: str = "google",
                 fixture: str = "empty", parallel: int = 1, port_base: int = DEFAULT_PORT_BASE, keep: bool = False,
                 state: str = "keep-on-failure", leak_check: bool = True, run_dir: Path, results_path: Path,
                 ready_timeout: float = 300.0, flags: Mapping[str, str] | None = None, out=sys.stderr,
                 events=None,
                 prepare_clock=None, profile: str = "default", quirks=(), quirk_profile: str | None = None,
                 mutations=(), tail_delay_ms: int = 0):
        self.p = platform
        self.tail_delay_ms = tail_delay_ms
        # Installs time-machine for the interpreter `uv run` picks, once per
        # campaign (bin/_local_clock.ensure_time_machine; idempotent across
        # campaigns), before any Python child starts.
        self.prepare_clock = prepare_clock or _local_clock.ensure_time_machine
        self._clock_lock = threading.Lock()
        self._clock_ready = False
        # Card Q3: --mutate runs the table's rows (each its own run and
        # quirks), never explicit runs as well.
        self.mutations = {r.spec: r for r in mutations}
        if self.mutations and specs:
            raise ValueError("--mutate runs the mutation table's own runs: no RUN or --suite with it")
        specs = [r.spec for r in mutations] if self.mutations else specs
        self.specs = specs
        # The fake quirks every harness of this campaign runs under (--quirk,
        # --quirk-profile); none by default (plan L9).
        self.quirks = tuple(check_activation(q) for q in quirks)
        self.quirk_profile = quirk_profile
        quirk_body(quirk_profile, self.quirks)
        self.parent_env = dict(parent_env)
        self.providers = providers_for(provider)
        self.provider = provider
        self.fixture = fixture
        self.parallel = parallel
        self.port_base = port_base
        self.keep = keep
        self.state = state
        self.do_leak_check = leak_check
        self.run_dir = Path(run_dir)
        self.results_path = Path(results_path)
        self.ready_timeout = ready_timeout
        self.flags = dict(flags or {})
        self.out = out
        # Start lines (start_line) go to stdout, apart from the human output.
        self.events = events if events is not None else sys.stdout
        self.cast = Cast.load()
        # Card N1: the fixture each provider runs (`baseline` on Microsoft is
        # `baseline-ms`).
        self.fixtures = {prov: resolve_fixture(fixture, prov) for prov in self.providers}
        self.profile = profile
        # Each run's profile: its own (a suite entry's `profile`), else the
        # campaign's; its flags and its env block (run_env_block) are checked
        # up front, the proof's too (no runs), so a bad mix is exit 2, not a
        # job error.
        for spec in specs or [None]:
            self.job_flags(spec)
            self.job_quirks(spec)
            for prov in self.providers:
                run_env_block(self.job_profile(spec), self.job_fixture(spec, prov), prov)
        self._print_lock = threading.Lock()
        self._live_lock = threading.Lock()
        self._live: list = []          # launcher handles not yet stopped
        self._interrupted = False
        self._cancel = threading.Event()   # set by a SIGTERM/SIGINT while the pool runs

    def job_profile(self, spec: "RunSpec | None") -> str:
        own = spec.profile if spec is not None else "default"
        if own != "default" and self.profile not in ("default", own):
            raise ValueError(f"{spec.name} runs under profile {own}, the campaign under {self.profile}")
        return own if own != "default" else self.profile

    def job_quirks(self, spec: "RunSpec | None") -> dict | None:
        """The PUT /__fake/quirks body for a job's harness: the campaign's
        quirks and quirk profile plus a --mutate row's own; None (the
        default) leaves the fake's quirks alone. The proof runs no harness,
        so no quirk."""
        if spec is None:
            return None
        own = spec.quirk_profile
        if own and self.quirk_profile not in (None, "default", own):
            raise ValueError(f"{spec.name} runs under quirk profile {own}, the campaign under {self.quirk_profile}")
        return quirk_body(own or self.quirk_profile, [*self.quirks, *(json.loads(q) for q in spec.quirks)])

    def job_fixture(self, spec: "RunSpec | None", provider: str) -> "Fixture":
        """The fixture a job starts from: a run that names its own profile (a
        suite entry's `profile`, e.g. the trial-posture group) takes that
        profile's fixture, never the campaign's (`--suite full --fixture
        baseline` must not put the trial runs on a baseline snapshot); every
        other run takes the campaign's --fixture, unless it names its own
        (a suite entry's `fixture`)."""
        own = spec.profile if spec is not None else "default"
        name = _PROFILE_FIXTURES.get(own) if own != "default" else None
        if name is None and spec is not None and spec.fixture is not None:
            name = spec.fixture
        return resolve_fixture(name, provider) if name else self.fixtures[provider]

    def job_flags(self, spec: "RunSpec | None") -> dict[str, str]:
        """A job's launcher flags: the campaign's, the profile's allow-list
        (the launcher's narrowing flag, overrides.mjs REPLACEABLE_OVERRIDES)
        and the run's own. The profile owns MEMBERSHIP_ALLOWLIST: a --flag or a
        run flag naming it too is refused, not silently overridden."""
        own = dict(spec.flags) if spec is not None else {}
        flags = {**self.flags, **own}
        members = profile_members(self.job_profile(spec), self.cast)
        if members is not None:
            if "MEMBERSHIP_ALLOWLIST" in flags:
                raise ValueError(f"profile {self.job_profile(spec)} sets MEMBERSHIP_ALLOWLIST (its fixture's "
                                 "invited cast); drop the flag")
            flags["MEMBERSHIP_ALLOWLIST"] = ",".join(members)
        return flags

    def _trap_signals(self) -> Callable[[], None]:
        """While the job pool runs, SIGTERM and SIGINT only set _cancel; the
        main loop acts on it at its own checkpoint. A KeyboardInterrupt
        raised from a handler can land anywhere in the main thread, including
        inside ThreadPoolExecutor.submit between starting a worker and
        registering it, which orphans a running job from shutdown() (its
        summary row then lands before the job ends). Returns the restorer;
        a no-op off the main thread, where handlers can't be set."""
        if threading.current_thread() is not threading.main_thread():
            return lambda: None
        old = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
        for sig in old:
            signal.signal(sig, lambda signum, frame: self._cancel.set())

        def restore() -> None:
            for sig, handler in old.items():
                signal.signal(sig, handler)
        return restore

    def _interrupt(self) -> None:
        """SIGTERM (a CI cancel) or Ctrl-C: end every child, stop every
        launcher (even under --keep); the jobs then unwind on their own."""
        if self._interrupted:
            return
        self._interrupted = True
        self.say("local-smoke: interrupted; stopping every stack")
        self.p.abort()
        self._stop_all_live()

    def _stop_all_live(self) -> None:
        with self._live_lock:
            live, self._live = self._live, []
        for h in live:
            self.p.stop(h)

    def say(self, msg: str) -> None:
        with self._print_lock:
            print(msg, file=self.out, flush=True)

    # --- one job --------------------------------------------------------------
    def _wait_ready(self, handle, stack: Stack) -> dict:
        """The launcher's ready line, once /__local/health answers."""
        deadline = time.monotonic() + self.ready_timeout
        while True:
            try:
                for line in stack.log_path.read_text(errors="replace").splitlines():
                    if line.startswith("{") and '"local_e2e_ready"' in line:
                        status, body = self.p.http_get_json(f"{stack.origin}/__local/health")
                        if status == 200 and isinstance(body, dict) and body.get("ok") is True:
                            try:
                                ready = json.loads(line)
                            except ValueError:
                                ready = {}
                            return ready if isinstance(ready, dict) else {}
                        raise StackError(f"launcher ready but /__local/health answered {status}")
            except OSError:
                pass
            if not self.p.alive(handle):
                raise StackError(f"launcher exited before it was ready:\n{_tail(stack.log_path)}")
            if time.monotonic() > deadline:
                raise StackError(f"launcher not ready within {self.ready_timeout:.0f}s:\n{_tail(stack.log_path)}")
            time.sleep(0.25)

    def _ensure_clock_site(self) -> None:
        with self._clock_lock:
            if self._clock_ready:
                return
            try:
                self.prepare_clock()
            except Exception as e:  # noqa: BLE001 - any failure here is the stack's, exit 3
                raise StackError(f"time-machine for the virtual clock: {e}") from e
            self._clock_ready = True

    def _clock_offset(self, stack: Stack) -> int:
        """The offset the stack's worker and fake run on (card K1), which the
        mints and the harness then run on too. Refuses clocks that disagree."""
        url = f"{stack.origin}{_local_clock.CLOCK_PATH}"
        status, body = self.p.http_get_json(url, {"Accept": "application/json"})
        if status != 200 or not isinstance(body, dict) or not isinstance(body.get("offset_ms"), int):
            raise StackError(f"the stack's clock answered {status}: {body!r}")
        if body.get("agree") is not True:
            raise StackError(f"the stack's clocks disagree: {body!r}")
        return body["offset_ms"]

    def _clock_now(self, stack: Stack) -> int | None:
        """The stack's virtual now (ms), or None when its clock doesn't say."""
        status, body = self.p.http_get_json(f"{stack.origin}{_local_clock.CLOCK_PATH}", {"Accept": "application/json"})
        now = body.get("now_ms") if status == 200 and isinstance(body, dict) else None
        return now if isinstance(now, int) and not isinstance(now, bool) else None

    def _register_clients(self, stack: Stack) -> None:
        base = child_env(self.parent_env, stack, {})
        rc, _, err = self.p.run(register_clients_cmd(stack.env_block, stack.state_dir), env=base, cwd=WORKER)
        if rc != 0:
            raise StackError(f"registering the CLI clients failed ({rc}): {err.strip()[-400:]}")

    def _mint(self, stack: Stack, job_dir: Path, fx: Fixture) -> dict[str, str]:
        base = child_env(self.parent_env, stack, {})
        tokens: dict[str, str] = {}
        log = []
        for cmd in mint_cmds(stack.provider, stack.origin, self.cast, fx.letters_for(stack.provider)):
            rc, out, err = self.p.run(cmd, env=base)
            log.append(f"$ {script_name(cmd)} ... (exit {rc})\n{err}")
            if rc != 0:
                (job_dir / "mint.log").write_text("\n".join(log))
                raise StackError(f"mint failed: {script_name(cmd)} exited {rc}: {err.strip()[-400:]}")
            tokens.update(parse_exports(out))
        tokens = project_cast(tokens, stack.provider)
        # stderr only: the export blocks (tokens) stay in memory.
        (job_dir / "mint.log").write_text("\n".join(log))
        return tokens

    def _extra_mint(self, stack: Stack, job_dir: Path, harness: str) -> dict[str, str]:
        """The harness's own mints beyond the fixture's cast (extra_mint_cmds),
        run after every restore: a snapshot never keeps them."""
        tokens: dict[str, str] = {}
        log = []
        env = child_env(self.parent_env, stack, cast_env(stack.provider, self.cast))
        for cmd in extra_mint_cmds(harness, stack.provider, self.cast):
            rc, out, err = self.p.run(cmd, env=env)
            log.append(f"$ {script_name(cmd)} ... (exit {rc})\n{err}")
            if rc != 0:
                (job_dir / "extra-mint.log").write_text("\n".join(log))
                raise StackError(f"mint failed: {script_name(cmd)} exited {rc}: {err.strip()[-400:]}")
            tokens.update(parse_exports(out))
        if log:
            (job_dir / "extra-mint.log").write_text("\n".join(log))
        return tokens

    def _build(self, stack: Stack, fx: Fixture, job_dir: Path) -> tuple[dict[str, str], dict]:
        """Builds the fixture's snapshot on this fresh stack (a cache miss):
        the CLI clients, the cast (mint = "build"), the seed steps, then the
        launcher's take, which also restores the snapshot in place. Returns
        (the cast's tokens, the take's answer)."""
        self._register_clients(stack)
        tokens = self._mint(stack, job_dir, fx) if fx.mint == "build" else {}
        env = child_env(self.parent_env, stack, {**cast_env(stack.provider, self.cast), **tokens})
        for i, step in enumerate(fx.seed, 1):
            log = job_dir / f"seed-{i}-{Path(step.run).stem}.log"
            rc, _, _ = self.p.run(py_cmd(harness_path(step.run), *step.argv(stack.provider)), env=env, log_path=log)
            if rc != 0:
                raise StackError(f"fixture {fx.name}: seed step {step.run} exited {rc}:\n{_tail(log)}")
        status, body = self.p.http_post_json(f"{stack.upstream_origin}/__fake/local-e2e/snapshot",
                                             {"cast_env": cast_env_text(tokens)})
        if status != 200 or not isinstance(body, dict):
            raise StackError(f"the launcher refused the {fx.name} snapshot ({status}): {body!r}")
        return tokens, body

    def _snapshot_cast(self, ready_fixture: Mapping, provider: str) -> dict[str, str]:
        """The cast a restored snapshot keeps (cast.env), projected as a fresh
        mint is (project_cast is idempotent)."""
        path = Path(str(ready_fixture.get("dir"))) / "cast.env"
        try:
            return project_cast(parse_exports(path.read_text()), provider)
        except OSError as e:
            raise StackError(f"the restored snapshot has no readable cast.env: {e}") from e

    def _probe(self, stack: Stack, bearer: str) -> tuple[int, Mapping | None]:
        status, body = self.p.http_get_json(f"{stack.origin}/v1/whoami",
                                            {"Authorization": f"Bearer {bearer}", "Accept": "application/json"})
        return status, body if isinstance(body, dict) else None

    def _live_bearers(self, stack: Stack, tokens: Mapping[str, str]) -> dict[str, tuple[str, str]]:
        """The cast's bearers /v1/whoami accepts now: bearer -> (var, email)."""
        live = {}
        for bearer, var in cast_bearers(tokens).items():
            status, body = self._probe(stack, bearer)
            if status == 200:
                live[bearer] = (var, str((body or {}).get("email") or var))
        return live

    def _settle(self, stack: Stack) -> None:
        """The launcher's settle route (snapshot.mjs settle): returns once no
        webhook delivery is pending, the logs are quiet and no Durable Object
        alarm is armed or running (an armed one is fired by a clock jump, a
        running handler is waited for in real time)."""
        status, body = self.p.http_post_json(f"{stack.upstream_origin}/__fake/local-e2e/settle", {})
        if status != 200:
            why = body.get("message") if isinstance(body, dict) else body
            raise ValueError(f"the stack did not settle ({status}): {why}")

    def _capture(self, stack: Stack) -> StackState:
        """One read of the stack for the cleanup diff."""
        d1 = self.p.read_d1(stack.state_dir)
        status, fake = self.p.http_get_json(f"{stack.upstream_origin}/__fake/snapshot", {"Accept": "application/json"})
        if status != 200 or not isinstance(fake, dict):
            raise ValueError(f"the fake's snapshot export answered {status}")
        return StackState(d1=d1, fake=fake)

    def _whoami(self, stack: Stack, tokens: Mapping[str, str]) -> str:
        expected = self.cast.of(stack.provider)["a"]
        status, body = self.p.http_get_json(f"{stack.origin}/v1/whoami",
                                            {"Authorization": f"Bearer {tokens.get('SCHEDULER_BEARER', '')}",
                                             "Accept": "application/json"})
        got = body.get("email") if isinstance(body, dict) else None
        if status != 200 or got != expected:
            raise StackError(f"whoami answered {status} {got!r}, expected {expected!r}")
        if isinstance(body, dict) and body.get("provider") not in (None, stack.provider):
            raise StackError(f"whoami provider {body.get('provider')!r}, expected {stack.provider!r}")
        return got

    def _put_quirks(self, stack: Stack, body: Mapping) -> None:
        """Sets the fake's quirks (PUT /__fake/quirks; `{}` clears them). A
        refusal (an unknown quirk or profile, bad params) is the stack's."""
        status, ans = self.p.http_put_json(f"{stack.upstream_origin}/__fake/quirks", dict(body))
        if status != 200:
            why = ans.get("message") if isinstance(ans, dict) else ans
            raise StackError(f"the fake refused the quirks {json.dumps(dict(body))} ({status}): {why}")

    def _read_quirks(self, stack: Stack) -> list:
        """The fake's active quirks, with how often each fired."""
        status, ans = self.p.http_get_json(f"{stack.upstream_origin}/__fake/quirks", {"Accept": "application/json"})
        if status != 200 or not isinstance(ans, dict) or not isinstance(ans.get("active"), list):
            raise StackError(f"the fake's quirks answered {status}")
        return ans["active"]

    def _dump_fake(self, stack: Stack, job_dir: Path) -> list[str]:
        """A failed job's fake journal and state, written before teardown (the
        stack is still up) for the CI artifact. Best effort: a dump that fails
        is noted in its file, never a second failure."""
        written = []
        for path, name in (("/__fake/journal", "fake-journal.json"), ("/__fake/state", "fake-state.json")):
            out = job_dir / name
            try:
                status, body = self.p.http_get_json(f"{stack.upstream_origin}{path}", {"Accept": "application/json"})
                doc = body if status == 200 else {"dump_error": f"HTTP {status}", "body": body}
            except Exception as e:  # noqa: BLE001 - diagnostics only
                doc = {"dump_error": f"{type(e).__name__}: {e}"}
            out.write_text(json.dumps(redact(doc), indent=2) + "\n")
            written.append(str(out))
        return written

    def _job(self, job: Job, slot: int) -> None:
        stem = Path(job.label).stem if job.spec else "whoami"
        job_dir = self.run_dir / f"{job.index:02d}-{job.provider}-{stem}"
        job_dir.mkdir(parents=True, exist_ok=True)
        w, f = stack_ports(slot, self.port_base)
        fx = self.job_fixture(job.spec, job.provider)
        profile = self.job_profile(job.spec)
        stack = Stack(slot=slot, provider=job.provider, env_block=run_env_block(profile, fx, job.provider), worker_port=w,
                      fake_port=f, state_dir=job_dir / "state", log_path=job_dir / "launcher.log")
        r = job.result
        r.update({"harness": job.label, "args": list(job.spec.argv(job.provider)) if job.spec else [],
                  "provider": job.provider, "env_block": stack.env_block, "profile": profile, "fixture": fx.name,
                  "fixture_restored": False, "snapshot_built": False, "restore_ms": None, "snapshot_dir": None,
                  "worker_origin": stack.origin, "dir": str(job_dir), "status": "error", "harness_exit": None,
                  "leaks": [], "cleanup": [], "expected_destroyed": [], "error": None, "launcher_pid": None,
                  "launcher_pgid": None, "flags": self.job_flags(job.spec), "quirks": None})
        quirks = self.job_quirks(job.spec)
        started = time.monotonic()
        handle = None
        ready = False
        try:
            handle = self.p.start_launcher(launcher_cmd(stack.env_block, w, f, stack.state_dir, r["flags"],
                                                        fixture=fx.path, tail_delay_ms=self.tail_delay_ms),
                                           stack.log_path)
            with self._live_lock:
                self._live.append(handle)
            if self.keep:
                # Own session, so its pid is its process group (runbook: kill the group).
                r["launcher_pid"] = r["launcher_pgid"] = self.p.pid(handle)
            if self._interrupted:
                raise KeyboardInterrupt
            ready_line = self._wait_ready(handle, stack)
            ready = True
            stack = replace(stack, clock_offset_ms=self._clock_offset(stack))
            self._ensure_clock_site()
            snap = ready_line.get("fixture") if isinstance(ready_line.get("fixture"), dict) else None
            if snap is None:
                raise StackError(f"the launcher's ready line names no fixture: {ready_line!r}")
            r["snapshot_dir"] = snap.get("dir")
            if snap.get("restored") is True:
                r["fixture_restored"] = True
                r["restore_ms"] = snap.get("restore_ms")
                tokens = self._snapshot_cast(snap, stack.provider) if fx.mint == "build" else {}
            else:
                tokens, took = self._build(stack, fx, job_dir)
                r["snapshot_built"] = True
                r["restore_ms"] = took.get("restore_ms")
                # The take restored the snapshot, which put the clock back on
                # the snapshot's instant: read it again.
                stack = replace(stack, clock_offset_ms=self._clock_offset(stack))
            if fx.mint == "run":
                tokens = self._mint(stack, job_dir, fx)
            if job.spec is not None:
                tokens.update(self._extra_mint(stack, job_dir, job.spec.name))
            before = None
            if job.spec is None:
                r["whoami"] = self._whoami(stack, tokens)
                verdict = "pass"
            else:
                path = harness_path(job.spec.name)
                if self.do_leak_check:
                    # Probes first, so their own writes (last-seen) are in the baseline.
                    alive = self._live_bearers(stack, tokens)
                    try:
                        self._settle(stack)
                    except ValueError as e:
                        raise StackError(f"before {job.label}: {e}") from None
                    # A settle can jump the clock (an armed alarm): the
                    # harness runs on the offset it left.
                    stack = replace(stack, clock_offset_ms=self._clock_offset(stack))
                    before = self._capture(stack)
                env = child_env(self.parent_env, stack,
                                {**cast_env(stack.provider, self.cast),
                                 **project_cast(tokens, stack.provider, harness=job.spec.name)})
                cmd = py_cmd(path, *job.spec.argv(job.provider))
                if quirks is not None:
                    # On only while the harness runs: the fixture, the mints
                    # and the before read saw a well-behaved fake.
                    self._put_quirks(stack, quirks)
                    r["quirks"] = {"config": quirks, "active": []}
                try:
                    rc, _, _ = self.p.run(cmd, env=env, log_path=job_dir / "harness.log")
                    if quirks is not None:
                        r["quirks"]["active"] = self._read_quirks(stack)
                except BaseException:
                    # Never leave a stack (a --keep one above all) with a
                    # quirk on: best effort, the original error wins.
                    if quirks is not None:
                        try:
                            self._put_quirks(stack, {})
                        except Exception:  # noqa: BLE001
                            pass
                    raise
                if quirks is not None:
                    # Off before the leak check and the after read: they read
                    # the stack, not the quirk.
                    self._put_quirks(stack, {})
                r["harness_exit"] = rc
                r["log"] = str(job_dir / "harness.log")
                # A harness's exit 2 = no step ran (skip, usage or preflight): never a pass.
                verdict = {0: "pass", 2: "skip"}.get(rc, "fail")
                # Exit 0 after a partial terminal (steps SKIPPED) is the runner's
                # PARTIAL: never a pass, unless the suite entry declares exactly
                # that skip set for this provider (expect_partial).
                if verdict == "pass":
                    expected = job.spec.expected_partial(job.provider)
                    verdict, skipped, note = partial_verdict(_read_log(job_dir / "harness.log"), expected,
                                                             job.provider)
                    if skipped:
                        r["skipped_steps"] = skipped
                    if verdict == "pass" and note is not None:
                        r["expected_partial"] = list(expected)
                    r["partial_note"] = note
                    if verdict == "fail":
                        r["error"] = note
            if self.do_leak_check:
                # What the harness set going (a webhook delivery, a waitUntil,
                # the coordinator's debounced replan) lands before anything is read.
                unsettled = None
                if before is not None:
                    try:
                        self._settle(stack)
                    except ValueError as e:
                        unsettled = e
                r["leaks"] = leak_check(stack, self.p.http_get_json)
                if before is not None:
                    try:
                        if unsettled is not None:
                            raise unsettled
                        after = self._capture(stack)
                        findings = cleanup_diff(before, after)
                        statuses = {b: self._probe(stack, b)[0] for b in alive}
                        expired = expired_bearers(alive, before.d1, after.d1, self._clock_now(stack))
                        findings += bearer_findings(alive, statuses, expired)
                        leaks, expected = split_expected(
                            findings, harness_destroys(path, job.provider, job.spec.argv(job.provider)),
                            self.cast, job.provider)
                    except (OSError, ValueError) as e:
                        leaks, expected = [Finding("cleanup diff unreadable", str(e))], []
                    r["cleanup"] = [str(x) for x in leaks]
                    r["expected_destroyed"] = [str(x) for x in expected]
                if (r["leaks"] or r["cleanup"]) and verdict in ("pass", "skip", "partial"):
                    verdict = "leak"
            r["status"] = verdict
        except StackError as e:
            r["error"] = str(e)
        except KeyboardInterrupt:
            r["status"] = "interrupted"
        except Exception as e:  # noqa: BLE001 - one job's crash must not lose the others' teardown
            r["error"] = f"{type(e).__name__}: {e}"
        finally:
            if self._interrupted and r["status"] != "interrupted":
                r["status"] = "interrupted"
            if job.mutation is not None:
                r["mutation"] = {"id": job.mutation.id, "step": job.mutation.step, "expect": job.mutation.expect,
                                 **mutation_verdict(job.mutation, r, _read_log(job_dir / "harness.log"))}
            if ready and r["status"] != "pass" and not self._interrupted:
                r["fake_dump"] = self._dump_fake(stack, job_dir)
            if handle is not None and (not self.keep or self._interrupted):
                self.p.stop(handle)
                with self._live_lock:
                    if handle in self._live:
                        self._live.remove(handle)
            # A --mutate row's harness is meant to fail: its state is kept when
            # the row's verdict is bad, not when the harness is.
            failed = (r["mutation"]["verdict"] not in MUTATION_OK) if job.mutation is not None else r["status"] != "pass"
            keep_state = self.keep or self.state == "keep" or (self.state == "keep-on-failure" and failed)
            if not keep_state:
                shutil.rmtree(stack.state_dir, ignore_errors=True)
            r["state_kept"] = keep_state
            r["stack_left_running"] = bool(self.keep and handle is not None and not self._interrupted)
            r["duration_s"] = round(time.monotonic() - started, 2)
        line = f"[{r['status'].upper():5}] {job.label} ({job.provider}, {stack.origin})"
        if r["quirks"]:
            fired = ", ".join(f"{q.get('name')} fired {q.get('fired')}" for q in r["quirks"]["active"])
            line += f"\n        quirks {quirk_label(r['quirks']['config'])}: {fired or 'read back nothing'}"
        if r.get("mutation"):
            m = r["mutation"]
            line += f"\n        mutation {m['id']} ({m['step']} expect {m['expect']}): {m['verdict'].upper()}: {m['detail']}"
        if r.get("partial_note") and r.get("partial_note") != r["error"]:
            line += f"\n        {r['partial_note']}"
        if r["error"]:
            line += f"\n        {r['error'].splitlines()[0]}"
        for leak in r["leaks"]:
            line += f"\n        leak: {leak}"
        for left in r["cleanup"]:
            line += f"\n        left behind: {left}"
        for gone in r["expected_destroyed"]:
            line += f"\n        destroyed (declared): {gone}"
        if r["fixture_restored"] or r["snapshot_built"]:
            how = "restored" if r["fixture_restored"] else "built"
            line += f"\n        fixture {r['fixture']}: {how}, restore {r['restore_ms']} ms"
        if r["stack_left_running"]:
            line += (f"\n        kept running: SCHEDULER_URL={stack.origin} SMOKE_LOCAL_UPSTREAM={stack.upstream_origin} "
                     f"SMOKE_LOCAL_STATE={stack.state_dir} "
                     f"LOCAL_E2E_CLOCK_OFFSET_MS={stack.clock_offset_ms} (run harnesses under it with "
                     f"bin/_local_clock.py: child_env + uv_run_args)"
                     f"\n        launcher pid {r['launcher_pid']} (its own process group); stop it with: "
                     f"kill -TERM -- -{r['launcher_pgid']}")
        self.say(line)

    # --- the whole run --------------------------------------------------------
    def jobs(self) -> list[Job]:
        out: list[Job] = []
        for spec in (self.specs or [None]):
            for prov in self.providers:
                if spec is not None and spec.providers and prov not in spec.providers:
                    continue
                out.append(Job(index=len(out), spec=spec, provider=prov,
                               mutation=self.mutations.get(spec) if spec is not None else None))
        return out

    def run(self) -> int:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        started_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        jobs = self.jobs()
        slots: queue.Queue[int] = queue.Queue()
        for s in range(min(self.parallel, len(jobs))):
            slots.put(s)

        def work(j: Job) -> None:
            if self._interrupted:
                j.result.update({"harness": j.label, "provider": j.provider, "status": "interrupted"})
                return
            s = slots.get()
            try:
                if self._interrupted:
                    # The cancel landed while this job waited for a slot.
                    j.result.update({"harness": j.label, "provider": j.provider, "status": "interrupted"})
                    return
                with self._print_lock:
                    print(start_line(j.index, j.label, j.provider), file=self.events, flush=True)
                # --keep leaves stacks up, so a kept stack's ports are never reused.
                self._job(j, j.index if self.keep else s)
            finally:
                slots.put(s)
        restore_signals: Callable[[], None] = lambda: None
        pool = None
        try:
            # Inside the try: a pool that can't be built still gets the
            # handlers put back.
            restore_signals = self._trap_signals()
            pool = ThreadPoolExecutor(max_workers=max(1, min(self.parallel, len(jobs))))
            pending = {pool.submit(work, j) for j in jobs}
            while pending:
                if self._cancel.is_set():
                    self._interrupt()
                # The poll interval only bounds how soon a cancel is acted on.
                _, pending = wait(pending, timeout=0.2)
            if self._cancel.is_set():
                self._interrupt()
        except KeyboardInterrupt:
            # Not from our signals (they only set _cancel while trapped), but
            # the teardown is the same.
            self._interrupt()
        finally:
            if pool is not None:
                pool.shutdown(wait=True)
            restore_signals()
            # A cancel that landed after the loop's last check (during the
            # shutdown, say) is still a cancel, not a swallowed signal.
            if self._cancel.is_set():
                self._interrupt()
            if self._interrupted:
                self._stop_all_live()
        for j in jobs:
            # A job the cancel kept from ever being submitted (the interrupt can
            # land mid-submission) still gets a row.
            if "status" not in j.result:
                j.result.update({"harness": j.label, "provider": j.provider,
                                 "status": "interrupted" if self._interrupted else "error"})
        statuses = [j.result["status"] for j in jobs]
        mutate = None
        if self._interrupted:
            code = 130
        elif self.mutations:
            # A --mutate run passes on its rows' verdicts, not its harnesses'.
            verdicts = [j.result.get("mutation", {}).get("verdict", "error") for j in jobs]
            mutate = {"rows": len(verdicts), "ok": verdicts.count("ok"), "gap": verdicts.count("gap"),
                      "failed": sum(v not in MUTATION_OK for v in verdicts)}
            code = 3 if "error" in verdicts else (1 if mutate["failed"] else 0)
        else:
            code = 3 if "error" in statuses else (1 if any(s != "pass" for s in statuses) else 0)
        try:
            head, tree = tree_key(self.p.git)
        except Exception:  # noqa: BLE001 - not a git checkout: the summary still lands
            head, tree = None, None
        summary = {
            "version": 1, "exit_code": code, "provider": self.provider, "profile": self.profile,
            "fixture": self.fixture,
            "flags": self.flags,
            "quirks": quirk_body(self.quirk_profile, self.quirks),
            **({"mutate": mutate} if mutate is not None else {}),
            "head": head, "tree": tree, "started_at": started_at, "interrupted": self._interrupted,
            "finished_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "runs": [j.result for j in jobs],
        }
        (self.run_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
        if head is not None:
            self._record_results(jobs, head, tree)
        if mutate is not None:
            self.say(f"local-smoke: mutate: {mutate['rows']} row(s), {mutate['ok']} ok, {mutate['gap']} known gap(s), "
                     f"{mutate['failed']} failed")
            for j in jobs:
                m = j.result.get("mutation") or {}
                if m.get("verdict") not in MUTATION_OK:
                    self.say(f"  {m.get('id', j.label)} ({j.provider}): {m.get('verdict', 'error')}: {m.get('detail', '')}")
        self.say(f"local-smoke: exit {code}; summary {self.run_dir / 'summary.json'}")
        return code

    def _record_results(self, jobs: list[Job], head: str, tree: str) -> None:
        """worker/.local-e2e/results.json: the last local result per harness
        and provider, keyed by the tree it ran on (plan "Harness changes" 10)."""
        try:
            doc = json.loads(self.results_path.read_text())
            if not isinstance(doc.get("results"), dict):
                raise ValueError
        except (OSError, ValueError):
            doc = {"version": 1, "results": {}}
        at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        for j in jobs:
            if j.spec is None:
                continue
            r = j.result
            # A non-default profile's run is no live twin: keyed apart, so the
            # runner's local-first lookup (`<harness>|<provider>`) never finds it.
            profile = r.get("profile") or self.job_profile(j.spec)
            key = f"{j.spec.name}|{j.provider}" + ("" if profile == "default" else f"|{profile}")
            # A non-default --mode or --accounts is another check (booking-smoke's
            # decline, meeting-smoke's 3 accounts):
            # its own key, the one the runner looks that live mode's twin up by.
            key += _registry().local_key_suffix(j.spec.args)
            # A run under fake quirks proves something else (card Q3): keyed
            # apart too.
            if j.mutation is not None:
                # One key per row: two rows may share a harness and a quirk name.
                key += f"|mutate={j.mutation.id}"
            elif r.get("quirks"):
                key += f"|quirks={quirk_label(r['quirks']['config'])}"
            doc["results"][key] = {
                # An expected partial passes the campaign, but its skipped
                # steps never ran: the smoke runner's word for it is PARTIAL.
                # A leak or a cancel after the verdict outranks it.
                "status": "partial" if r.get("expected_partial") and r.get("status") == "pass" else r.get("status"), "harness_exit": r.get("harness_exit"), "args": r.get("args"),
                "profile": profile, "fixture": j.spec.fixture or self.fixture, "head": head, "tree": tree, "at": at,
            }
        self.results_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.results_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n")
        os.replace(tmp, self.results_path)


# =============================================================================
# CLI
# =============================================================================


def install_sigterm_handler() -> None:
    """SIGTERM (a CI cancel) becomes KeyboardInterrupt in the main thread, so
    a cancel before or after the job pool still unwinds through the
    launchers' teardown (they run in their own sessions and would otherwise
    outlive us). While the pool runs, Campaign._trap_signals replaces it with
    a flag the campaign acts on itself. Only the first one raises; a repeat
    while the teardown runs is ignored rather than cutting it short."""
    fired = threading.Event()

    def handler(signum, frame):
        if fired.is_set():
            return
        fired.set()
        raise KeyboardInterrupt(f"signal {signum}")
    signal.signal(signal.SIGTERM, handler)


def _worker_profile(value: str) -> str:
    """--profile: a worker posture (an env block), never a fake quirk profile."""
    if value in PROFILES:
        return value
    raise argparse.ArgumentTypeError(
        f"{value!r} is not a worker profile ({', '.join(PROFILES)}); --profile is the worker's env block "
        "(card T12); a fake quirk profile (realistic, hostile) is --quirk-profile")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Run smoke harnesses against the local e2e stack.",
                                epilog="Each RUN is '<harness.py> [args]'; {provider} in args becomes the provider.")
    p.add_argument("runs", nargs="*", metavar="RUN", help="harness and its args (none: the whoami proof)")
    p.add_argument("--suite", default=None,
                   help="run a suite from bin/local-suites.toml instead of RUNs: core, affected (needs --base), "
                        "full, or another named list (an empty one: the proof)")
    p.add_argument("--base", default=None, metavar="SHA",
                   help="--suite affected: changes since this commit's merge base with HEAD, plus uncommitted")
    p.add_argument("--print-tier", type=Path, default=None, metavar="CHANGED_FILES",
                   help="print the CI tier (skip, core, affected or full) for a file of changed paths, "
                        "one per line, and exit")
    p.add_argument("--labels-json", default="[]", metavar="JSON",
                   help=f"--print-tier: the PR's labels as a JSON list ({FULL_LABEL} selects full)")
    p.add_argument("--provider", choices=[*PROVIDERS, "both"], default="google")
    p.add_argument("--fixture", default="empty",
                   help="bin/fixtures/local/<name>.toml each harness starts from, restored from its cached "
                        "snapshot (built on a miss); `baseline` on Microsoft is `baseline-ms` (default: empty)")
    p.add_argument("--profile", type=_worker_profile, default="default", metavar="{" + ",".join(PROFILES) + "}",
                   help="the WORKER posture: `default` runs each provider's own env block (or the fixture's); "
                        "any other runs its env block for every provider, the allow-list narrowed to the "
                        "invited cast of bin/fixtures/local/<profile>.toml. Not the fake's quirk profile "
                        "(--quirk-profile)")
    p.add_argument("--quirk", action="append", default=[], metavar="NAME|JSON",
                   help="turn a fake (calendar-mocks) quirk on while each harness runs (repeatable): a name, "
                        "or a JSON activation {name, params?, scope?, times?}, e.g. "
                        "'{\"name\": \"throttle\", \"params\": {\"status\": 503}, \"scope\": {\"callers\": [\"app\"]}}'")
    p.add_argument("--quirk-profile", default=None, metavar="NAME",
                   help="a fake quirk profile while each harness runs (realistic, hostile; default: none); "
                        "--quirk activations go on top")
    p.add_argument("--mutate", nargs="?", const="*", default=None, metavar="ROW|QUIRK",
                   help="run the (quirk, harness, step) table, [[mutate]] in bin/local-suites.toml (or the rows "
                        "with this id or quirk): each row's harness with its quirk on, passing when the named "
                        "step goes red (or the harness rides a tolerated quirk out)")
    p.add_argument("--parallel", type=int, default=1, help="harnesses at once, each on its own stack")
    p.add_argument("--port-base", type=int, default=DEFAULT_PORT_BASE,
                   help=f"stack N listens on base+2N (worker) and base+2N+1 (fake); default {DEFAULT_PORT_BASE}")
    p.add_argument("--state", choices=["delete", "keep", "keep-on-failure"], default="keep-on-failure",
                   help="what happens to a stack's state dir afterwards (default: keep-on-failure)")
    p.add_argument("--keep", action="store_true", help="leave each stack running (and its state) for debugging")
    p.add_argument("--no-leak-check", action="store_true",
                   help="skip the leak check and the cleanup diff (debugging only)")
    p.add_argument("--run-dir", type=Path, default=None, help="default: worker/.local-e2e/run-<utc>-<pid>/")
    p.add_argument("--results", type=Path, default=LOCAL_ROOT / "results.json")
    p.add_argument("--ready-timeout", type=float, default=300.0, help="seconds to wait for a stack (default 300)")
    p.add_argument("--flag", action="append", default=[], metavar="NAME=VALUE",
                   help="a feature var on top of the env block for every stack (repeatable), e.g. "
                        "MEETING_FIND_FANOUT=true for meeting-find-smoke.py --fanout")
    p.add_argument("--tail-delay-ms", type=_tail_delay_ms, default=0, metavar="MS",
                   help="hold each worker log line back MS ms before the local tail sees it, as live "
                        "`wrangler tail` delivery lags (default 0: at once); exercises a harness's tail wait")
    args = p.parse_args(argv)
    if args.print_tier is not None:
        try:
            labels = json.loads(args.labels_json)
            if not isinstance(labels, list) or not all(isinstance(x, str) for x in labels):
                raise ValueError
        except ValueError:
            print(f"error: --labels-json is not a JSON list of strings: {args.labels_json!r}", file=sys.stderr)
            return 2
        print(tier_for(args.print_tier.read_text().splitlines(), labels=labels))
        return 0
    mutations: list[MutationRow] = []
    try:
        if args.mutate is not None:
            if args.runs or args.suite or args.quirk or args.quirk_profile or args.profile != "default":
                raise ValueError("--mutate runs the mutation table's own runs and quirks: "
                                 "no RUN, --suite, --quirk, --quirk-profile or --profile with it")
            mutations = load_mutations(select=args.mutate)
        quirks = tuple(parse_quirk(q) for q in args.quirk)
        if quirk_body(args.quirk_profile, quirks) is not None and not (args.runs or args.suite):
            raise ValueError("--quirk/--quirk-profile act while a harness runs: name a RUN or a --suite")
        if args.base is not None and args.suite != "affected":
            raise ValueError("--base is for --suite affected only")
        if args.suite is not None:
            if args.runs:
                raise ValueError("--suite and explicit RUNs are exclusive")
            changed = None
            if args.suite == "affected":
                if args.base is None:
                    raise ValueError("--suite affected needs --base SHA")
                try:
                    changed = changed_since(args.base, Platform().git)
                except subprocess.CalledProcessError as e:
                    raise ValueError(f"--base {args.base}: git {' '.join(e.cmd[1:])} failed: "
                                     f"{(e.stderr or '').strip()}") from None
            specs, notes = suite_specs(args.suite, changed=changed)
            for n in notes:
                print(f"local-smoke: {n}", file=sys.stderr)
        elif mutations:
            specs = []
        else:
            specs, notes = inherit_suite_setup(
                [RunSpec.parse(r) for r in args.runs], providers_for(args.provider), cli_profile=args.profile,
                cli_fixture=args.fixture if args.fixture != "empty" else None)
            for n in notes:
                print(f"local-smoke: {n}", file=sys.stderr)
        if args.parallel < 1:
            raise ValueError("--parallel must be at least 1")
        check_fixture(args.fixture, providers_for(args.provider))
        profile_members(args.profile, Cast.load())
        flags = dict(parse_flag(f) for f in args.flag)
        stack_ports(max(args.parallel, 1) - 1, args.port_base)
        stack_ports(0, args.port_base)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    run_dir = (args.run_dir or LOCAL_ROOT / f"run-{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}-{os.getpid()}").resolve()
    try:
        camp = Campaign(platform=Platform(), specs=specs, parent_env=os.environ, provider=args.provider,
                        fixture=args.fixture, parallel=args.parallel, port_base=args.port_base, keep=args.keep,
                        state=args.state, leak_check=not args.no_leak_check, run_dir=run_dir,
                        results_path=args.results, ready_timeout=args.ready_timeout, flags=flags,
                        profile=args.profile, quirks=quirks, quirk_profile=args.quirk_profile,
                        mutations=mutations, tail_delay_ms=args.tail_delay_ms)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    install_sigterm_handler()
    return camp.run()


if __name__ == "__main__":
    sys.exit(main())
