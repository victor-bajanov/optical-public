#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Mint one or more smoke identities (A, B, C) and print the FULL env block,
eval-able to stdout.

Used by every live harness: mu-smoke (identities A/B), meeting-smoke (B/C, plus
A in three-account mode) and poll-smoke (A is the organiser; B and C are the two
invitee mailboxes). Letter C is meeting-smoke's attendee/sharing owner.

--provider {google,microsoft} (default google) mints against the given
federated identity provider (passed through to mint-token.py). Under
--provider microsoft the printed block uses a DISTINCT env family —
MS_<L>_BEARER/_REFRESH/_EXPECTED_EMAIL/_MINTED_AT(/_CLIENT_ID) — so one shell
can hold both a Google and a Microsoft cast at once (internal design notes
"Identity model", Decision 3 of internal design notes).
poll-smoke's INVITEE_A/B_EMAIL are never emitted under --provider microsoft:
poll invitees stay the Gmail smoke mailboxes from [poll], not Microsoft
letters.

`MSA` (--provider microsoft only) mints the personal Microsoft account,
exported as MS_MSA_* (email: --email-msa, MS_MSA_EXPECTED_EMAIL, or the smoke
config's [microsoft].msa). The smoke runner seeds it as slot microsoft:msa and
delegation-smoke's M.MSA step reads MS_MSA_* as-is:

  eval "$(bin/mu-smoke-login.py MSA --provider microsoft --url "$SCHEDULER_URL")"

`A_DLG` mints account A again under the delegation client (default: the smoke
config's [<provider>].delegation_client, else smoke-cli-delegation), exported
as A_DLG_* (MS_A_DLG_* under --provider microsoft). The smoke runner seeds it
as slot <provider>:a-dlg and projects it as delegation-smoke's A, so the gated
client never lands on the plain A_* every other ladder reads:

  eval "$(bin/mu-smoke-login.py A_DLG --url "$SCHEDULER_URL")"

Pass all three account emails on every invocation (`--email-a/-b/-c`) — they are
what the printed `*_EXPECTED_EMAIL` vars carry, and this script checks the
freshly minted bearer against the matching one via `GET /v1/whoami`, so logging
in as the wrong Google account fails HERE rather than 15 minutes into a smoke
run.

Beyond the minted identity's own three vars, the block sets everything the
harnesses `req()` so no separate export step is needed:

  SCHEDULER_URL          — the --url given here
  D1_DATABASE_ID         — the scheduler-dev D1 (required by mu-smoke and
                           meeting-smoke, used by poll-smoke for row cleanup)
  <L>_BEARER/_REFRESH/_EXPECTED_EMAIL   — the identity minted this run
  <L>_MINTED_AT          — UTC ISO timestamp of this mint (non-secret; lets a
                           consumer compute exact bearer/refresh expiry from
                           env alone — nothing in this script reads it back)
  <other>_EXPECTED_EMAIL — the other supplied accounts (so minting B later only
                           has to add B's bearer)
  INVITEE_A_EMAIL / INVITEE_B_EMAIL     — poll-smoke's two invitee MAILBOXES,
                           which are accounts B and C (poll-smoke's organiser is
                           identity A; its INVITEE_* names are mailboxes, not
                           identity letters)

Prompts/diagnostics go to STDERR; only the exports go to STDOUT, so it is safe
under command substitution:

  eval "$(bin/mu-smoke-login.py A --url https://<dev-host> \
            --email-a a@x --email-b b@x --email-c c@x)"
  op run --env-file=.env -- bin/multiuser-smoke.py --dry-run

Or mint several identities in one shot — pass all the letters you need as one
invocation and get back a single combined env block (each mint is still its
own interactive Google OAuth dance, run sequentially; switch accounts when
prompted between identities):

  eval "$(bin/mu-smoke-login.py A B C --url https://<dev-host> \
            --email-a a@x --email-b b@x --email-c c@x)"
  op run --env-file=.env -- bin/multiuser-smoke.py --dry-run

Local e2e stack (internal design notes, card H3): under
SMOKE_TARGET=local, `--local` mints every letter headlessly through
`mint-token.py --local --login-hint <letter's email>` (the fake IdP signs in
whoever the hint names: no browser, no account switching). The URL must be
the local worker's loopback origin, the smoke config is not read (its cast
is the live accounts), and the block exports D1_DATABASE_ID=local. --local
is refused without SMOKE_TARGET=local. Without --local the run is refused
(exit 2, before any mint, never a browser fallback) whenever the local stack
shows: SMOKE_TARGET=local, SMOKE_LOCAL_UPSTREAM set, or a loopback --url or
$SCHEDULER_URL (mint-token.py refuses the same way):

  eval "$(bin/mu-smoke-login.py A B C --local --url http://127.0.0.1:<port> \
            --email-a a@example.test --email-b b@example.test --email-c c@example.test)"

No secrets are read, so this does NOT use `op` (secret injection stays external —
the harness's own wrangler calls inject via `op run`).
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

MINT = Path(__file__).resolve().parent / "mint-token.py"

LETTERS = ("A", "B", "C")
# The personal-Microsoft-account pseudo-letter (2026-11-03): Microsoft only,
# exported as MS_MSA_* — the smoke runner's microsoft:msa slot
# ([microsoft].msa in config.toml) and delegation-smoke's M.MSA read that
# family as-is. Not one of LETTERS: it never joins the A/B/C cast's
# "other letters" exports.
MSA = "MSA"
# Account A under the delegation client (2026-11-12): exported as A_DLG_*
# (MS_A_DLG_*), the smoke runner's <provider>:a-dlg slot. Its email is A's.
A_DLG = "A_DLG"
DEFAULT_CLIENT_ID = "smoke-cli"
DEFAULT_DELEGATION_CLIENT_ID = "smoke-cli-delegation"

# Same constants the harnesses guard on (multiuser-smoke.py:46, meeting-smoke.py:88,
# poll-smoke.py:134). PROD_DB_ID is here only so this script can never print it.
DEV_DB_ID = "REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID"   # scheduler-dev
PROD_DB_ID = "REPLACE_WITH_YOUR_PROD_D1_DATABASE_ID"  # scheduler (prod) — NEVER
DEV_HOST = "scheduler-dev.example.com"
# _smoke_lib.LOCAL_DB_ID: the D1_DATABASE_ID every harness expects under
# SMOKE_TARGET=local (literal here: this script loads _smoke_lib lazily).
LOCAL_DB_ID = "local"

# Host -> D1 database id for every smoke deployment this script may mint
# against. A host missing here gets no D1_DATABASE_ID at all (d1_for_url).
_SMOKE_HOST_DBS: dict[str, str] = {DEV_HOST: DEV_DB_ID}


def eprint(*a: object) -> None:
    print(*a, file=sys.stderr, flush=True)


def prompt(label: str) -> str:
    """Prompt on stderr, read one line from the controlling terminal.

    Reading from /dev/tty (not stdin) keeps this working even when stdout is
    captured by `eval "$(...)"` and stdin is otherwise occupied."""
    eprint(label)
    try:
        with open("/dev/tty", "r") as tty:
            return tty.readline().strip()
    except OSError:
        # No tty (piped/non-interactive) — fall back to stdin.
        return sys.stdin.readline().strip()


# =============================================================================
# Pure logic (guarded by bin/test_mu_smoke_login.py)
# =============================================================================


def email_for_letter(letter: str, emails: dict[str, str]) -> str | None:
    """The account email supplied for `letter`, or None if it wasn't given (a
    blank/whitespace value counts as not given — an empty *_EXPECTED_EMAIL
    would make every harness's whoami preflight vacuous). A_DLG is account A,
    so it falls back to A's email."""
    value = (emails.get(letter) or "").strip()
    if not value and letter == A_DLG:
        value = (emails.get("A") or "").strip()
    return value or None


def d1_for_url(url: str) -> str | None:
    """The D1 database id for `url`'s host (DEV_DB_ID for the dev host), None
    for anything else (prod, an unrecognised host) — a mint against a host
    this script doesn't know should never silently claim dev's D1.
    Previously build_exports hardcoded DEV_DB_ID regardless of --url."""
    host = urllib.parse.urlparse(url).netloc
    return _SMOKE_HOST_DBS.get(host)


def build_exports(
    letter: str,
    url: str,
    bearer: str,
    refresh: str,
    minted_at: str,
    emails: dict[str, str],
    client_id: str,
    provider: str = "google",
    local: bool = False,
) -> list[str]:
    """The full `export K=V` block for this run. Raises ValueError if the minted
    letter has no email — there would be nothing to check whoami against.

    `provider="microsoft"` emits the MS_<L>_* family instead of plain <L>_*
    (Decision 3, internal design notes) and never emits
    poll-smoke's INVITEE_A/B_EMAIL — those stay the Gmail smoke mailboxes
    from [poll], not Microsoft letters."""
    if letter == MSA and provider != "microsoft":
        raise ValueError("identity MSA is a personal Microsoft account: mint it with --provider microsoft")
    mine = email_for_letter(letter, emails)
    if not mine:
        raise ValueError(
            f"identity {letter} has no email — pass --email-{letter.lower()} "
            f"(all three accounts are expected on every run)"
        )

    prefix = "MS_" if provider == "microsoft" else ""
    d1 = LOCAL_DB_ID if local else d1_for_url(url)

    lines = [f"export SCHEDULER_URL={url}"]
    # NIT (Opus review): an unrecognised host actively `unset`s
    # D1_DATABASE_ID rather than just omitting the export line — a stale
    # smoke-db id exported earlier in the same shell (a prior mint against a
    # known host) must not silently survive into an unknown-host run.
    lines.append(f"export D1_DATABASE_ID={d1}" if d1 else "unset D1_DATABASE_ID")
    lines += [
        f"export {prefix}{letter}_BEARER={bearer}",
        f"export {prefix}{letter}_REFRESH={refresh}",
        f"export {prefix}{letter}_EXPECTED_EMAIL={mine}",
        f"export {prefix}{letter}_MINTED_AT={minted_at}",
    ]
    # A_DLG always names its client: its own default is the delegation
    # client, so a smoke-cli A_DLG must say so.
    if client_id != DEFAULT_CLIENT_ID or letter == A_DLG:
        lines.append(f"export {prefix}{letter}_CLIENT_ID={client_id}")
    else:
        # A default-client mint clears a stale non-default client the shell
        # may still hold (e.g. A_CLIENT_ID=smoke-cli-delegation), which
        # would otherwise move this smoke-cli token onto the a-dlg slot.
        lines.append(f"unset {prefix}{letter}_CLIENT_ID")

    # The other accounts' expected emails, so a later mint of those letters only
    # has to add their bearer/refresh, and so a three-account harness preflight
    # has every expected email from the first run onwards.
    for other in LETTERS:
        if other == letter:
            continue
        other_email = email_for_letter(other, emails)
        if other_email:
            lines.append(f"export {prefix}{other}_EXPECTED_EMAIL={other_email}")

    if provider != "microsoft":
        # poll-smoke's invitee MAILBOXES (not identity letters): the
        # organiser is identity A, so its two invitees are accounts B and C.
        invitee_a = email_for_letter("B", emails)
        invitee_b = email_for_letter("C", emails)
        if invitee_a and invitee_b:
            lines.append(f"export INVITEE_A_EMAIL={invitee_a}")
            lines.append(f"export INVITEE_B_EMAIL={invitee_b}")

    return lines


def merge_export_blocks(blocks: list[list[str]]) -> list[str]:
    """Combine one `build_exports()` block per minted letter into a single
    eval-able block for a multi-letter invocation. Keys that repeat across
    blocks (SCHEDULER_URL, D1_DATABASE_ID, every *_EXPECTED_EMAIL,
    INVITEE_*_EMAIL) keep the value from the LATEST block that set them, but
    stay at the position where they were FIRST seen — so the combined block
    reads the same regardless of how many letters were minted, just with more
    *_BEARER/*_REFRESH pairs.

    A line may also be `unset K` (no `=`) — build_exports's unknown-host
    D1_DATABASE_ID guard — which merges by the same "latest value, first
    position" rule: an `unset` from a later block overrides an earlier
    `export` for that key (and vice versa), so a dev mint followed by an
    unknown-host mint in one shell ends with the id unset, not stale."""
    values: dict[str, str | None] = {}  # None means the key is `unset`, not exported
    order: list[str] = []
    for block in blocks:
        for line in block:
            if line.startswith("unset "):
                key, value = line[len("unset "):], None
            else:
                key, value = line[len("export "):].split("=", 1)
            if key not in values:
                order.append(key)
            values[key] = value
    return [
        f"unset {key}" if values[key] is None else f"export {key}={values[key]}"
        for key in order
    ]


# =============================================================================
# Live steps
# =============================================================================


class MintFailure(Exception):
    """Raised by run_mint/verify_identity in place of a direct sys.exit() when
    minting or verifying a letter fails. main()'s mint loop catches this so a
    failure on a LATER letter (e.g. `A B C` blowing up on C) doesn't discard
    the exports already earned by earlier, already-verified letters — it
    still exits with `returncode`, just after printing what it has."""

    def __init__(self, returncode: int):
        super().__init__(f"mint failed (exit {returncode})")
        self.returncode = returncode


def run_mint(url: str, client_id: str, port: int, provider: str = "google", *,
             login_hint: str | None = None, local: bool = False) -> tuple[str, str]:
    """Run mint-token.py; pass its stderr (browser prompts) straight through and
    capture its stdout (the `export SCHEDULER_*` lines — BEARER/REFRESH_TOKEN
    are the two it needs; MINTED_AT is ignored here). `local` adds
    `--local --login-hint <email>` (headless, SMOKE_TARGET=local only)."""
    # --no-config: this script owns the letter→email cast and does its own
    # whoami verification; mint-token must not check B/C mints against the
    # smoke config's primary account (or re-resolve the URL from it).
    cmd = [
        str(MINT), "--url", url, "--client-id", client_id, "--port", str(port),
        "--provider", provider, "--no-config",
    ]
    if local:
        cmd += ["--local", "--login-hint", login_hint or ""]
    eprint(f"# launching mint-token: {' '.join(cmd)}")
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        eprint("mint-token failed; aborting.")
        raise MintFailure(proc.returncode)
    bearer = refresh = ""
    for line in proc.stdout.splitlines():
        if line.startswith("export SCHEDULER_BEARER="):
            bearer = line.split("=", 1)[1]
        elif line.startswith("export SCHEDULER_REFRESH_TOKEN="):
            refresh = line.split("=", 1)[1]
    if not bearer or not refresh:
        # Name the missing key(s) only: stdout carries the tokens, and
        # stderr is the operator's terminal (and the smoke runner's).
        missing = [k for k, v in (("SCHEDULER_BEARER", bearer), ("SCHEDULER_REFRESH_TOKEN", refresh)) if not v]
        eprint(f"could not parse mint-token output: missing {', '.join(missing)}")
        raise MintFailure(1)
    return bearer, refresh


# =============================================================================
# Smoke-runner config — default per-letter emails when --email-<l> is omitted
# (bin/_smoke_identity.py owns the schema; loaded via importlib, like
# mint-token.py does)
# =============================================================================

_IDENTITY_MODULE = None


def _smoke_identity_module():
    """Lazily load bin/_smoke_identity.py by file path (spec_from_file_location,
    mirroring mint-token.py's own import of the same module) — cached after
    the first call. Never third-party: _smoke_identity is stdlib-only."""
    global _IDENTITY_MODULE
    if _IDENTITY_MODULE is None:
        spec = importlib.util.spec_from_file_location(
            "_smoke_identity", Path(__file__).resolve().parent / "_smoke_identity.py"
        )
        assert spec and spec.loader, "could not load _smoke_identity module"
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
        _IDENTITY_MODULE = mod
    return _IDENTITY_MODULE


def load_smoke_config(config_arg: str | None, no_config: bool, environ: dict[str, str] | None = None):
    """Best-effort load of the smoke-runner config (~/.config/optical-smoke/
    config.toml, or an XDG-relative/explicit path) for default per-letter
    emails. `environ` only steers WHERE that default path resolves to (via
    _smoke_identity.config_path's $XDG_CONFIG_HOME handling) — it never
    changes whether a load happens. Returns None in exactly two cases:
    disabled (--no-config), or the resolved file doesn't exist. Malformed
    TOML or a wrong-typed value still raises ValueError naming the path
    (same posture as _smoke_identity.load_config: a hand-edited config is a
    first-class flow, so a typo must fail loudly, not degrade into "why
    does it keep prompting me")."""
    if no_config:
        return None
    ident = _smoke_identity_module()
    path = Path(config_arg) if config_arg else ident.config_path(environ)
    if not path.exists():
        return None
    return ident.load_config(path)


def config_email_for_letter(cfg, provider: str, letter: str) -> str | None:
    """The smoke-runner config's email for `letter` under `provider`
    ("google" or "microsoft"), or None when `cfg` is None or that letter is
    unset. Mirrors cfg.google/cfg.microsoft's own letter-keyed shape."""
    if cfg is None:
        return None
    cast = cfg.microsoft if provider == "microsoft" else cfg.google
    v = (cast.get(letter.lower()) or "").strip()
    return v or None


def resolve_emails(args, environ: dict[str, str], cfg) -> dict[str, str]:
    """The three account emails for this run (A/B/C), in precedence order:

      explicit --email-<l> flag
      > the PROVIDER-SCOPED env var (<L>_EXPECTED_EMAIL for google,
        MS_<L>_EXPECTED_EMAIL for microsoft)
      > the smoke-runner config's cast for --provider
        ([google].<l> or [microsoft].<l>)
      > "" (main()'s caller then prompts)

    REVIEW FIX (Opus review of WP1a): the env step used to be baked into
    argparse's --email-a/-b/-c DEFAULTS, which always read the plain
    <L>_EXPECTED_EMAIL family regardless of --provider. Decision 3
    (internal design notes) lets one shell hold BOTH a
    Google and a Microsoft cast at once via the MS_<L>_* family precisely so
    a mixed campaign works — reading the wrong family here silently seeded
    a Microsoft mint with a Google address (loud under verify, silently
    wrong under --no-verify or for a letter not minted this run). Choosing
    the family from args.provider, resolved AFTER argparse, fixes that.

    The deprecated --email alias, if given, overrides the first positional
    letter's resolved value last (validated single-letter-only by the
    caller)."""
    prefix = "MS_" if args.provider == "microsoft" else ""
    flag_values = {"A": args.email_a, "B": args.email_b, "C": args.email_c}
    emails: dict[str, str] = {}
    for L in LETTERS:
        flag_value = (flag_values[L] or "").strip()
        env_value = (environ.get(f"{prefix}{L}_EXPECTED_EMAIL") or "").strip()
        cfg_value = config_email_for_letter(cfg, args.provider, L) or ""
        emails[L] = flag_value or env_value or cfg_value
    if args.provider == "microsoft":
        # The MSA: --email-msa > MS_MSA_EXPECTED_EMAIL > [microsoft].msa.
        emails[MSA] = ((getattr(args, "email_msa", None) or "").strip()
                       or (environ.get("MS_MSA_EXPECTED_EMAIL") or "").strip()
                       or ((getattr(cfg, "microsoft_msa", "") or "").strip() if cfg is not None else ""))
    if args.email:
        emails[args.letters[0]] = args.email
    return emails


def fetch_whoami(url: str, bearer: str, timeout: float = 15.0) -> dict | None:
    """`GET /v1/whoami`'s JSON body for `bearer`.

    None only when the call never got a response (DNS, connection, timeout):
    "could not check", so the caller notes it rather than aborting. A
    response that came back wrong (a non-2xx such as 401 invalid_token, a
    non-JSON body, or a body without a string `email`) is a MintFailure: the
    bearer is not a verified identity and must not be exported as one.
    Stdlib urllib on purpose: the request path needs no third-party code."""
    req = urllib.request.Request(
        f"{url}/v1/whoami",
        # A real UA: the ms host's Cloudflare answers urllib's default
        # (Python-urllib/x) with a 1010 block (403), which is a MintFailure here.
        headers={"Authorization": f"Bearer {bearer}", "Accept": "application/json",
                 "User-Agent": "optical-mu-smoke-login/1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        try:
            error = json.loads(e.read().decode("utf-8")).get("error")
        except Exception:
            error = None
        eprint(f"error: /v1/whoami answered {e.code} (error: {error!r}) for the minted bearer — "
               "it does not authenticate; nothing exported for this identity.")
        raise MintFailure(1) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        eprint(f"# NOTE: /v1/whoami check could not run ({e}) — skipping identity verification")
        return None
    try:
        body = json.loads(raw.decode("utf-8"))
    except ValueError:
        eprint(f"error: /v1/whoami answered a non-JSON body: {raw[:120]!r}")
        raise MintFailure(1) from None
    if not isinstance(body, dict) or not isinstance(body.get("email"), str):
        eprint(f"error: /v1/whoami body carries no email: {body!r}")
        raise MintFailure(1)
    return body


_SMOKE_LIB = None


def _smoke_lib_module():
    """bin/_smoke_lib.py, loaded on first use (it imports httpx)."""
    global _SMOKE_LIB
    if _SMOKE_LIB is None:
        mod = sys.modules.get("_smoke_lib")
        if mod is None:
            path = Path(__file__).resolve().parent / "_smoke_lib.py"
            spec = importlib.util.spec_from_file_location("_smoke_lib", str(path))
            mod = importlib.util.module_from_spec(spec)
            sys.modules["_smoke_lib"] = mod
            spec.loader.exec_module(mod)
        _SMOKE_LIB = mod
    return _SMOKE_LIB


def verify_identity(
    url: str, bearer: str, letter: str, expected: str, provider: str = "google"
) -> None:
    """Abort (MintFailure) unless the minted bearer's whoami is exactly the
    identity claimed for `letter` under `provider`: the same
    _smoke_lib.check_whoami_body every harness preflight runs (exact-case
    email, provider when the worker reports one), so the wrong-account
    mistake is caught here rather than in a harness."""
    body = fetch_whoami(url, bearer)
    if body is None:
        return
    err, warning = _smoke_lib_module().check_whoami_body(body, expected, provider, letter)
    if err:
        got = body["email"]
        if got.casefold() != expected.casefold():
            provider_name = "Microsoft" if provider == "microsoft" else "Google"
            switch_hint = (
                "an InPrivate window" if provider == "microsoft" else "the Google chooser or an incognito window"
            )
            eprint(
                f"error: identity {letter} minted as {got!r}, but "
                f"--email-{'a' if letter == A_DLG else letter.lower()} "
                f"says {expected!r}. You logged in as the wrong {provider_name} account — re-run and "
                f"switch accounts ({switch_hint})."
            )
        else:
            eprint(f"error: identity {letter}: {err}")
        raise MintFailure(1)
    if warning:
        eprint(f"# NOTE: identity {letter}: {warning}")
    eprint(f"# verified: identity {letter} authenticates as {body['email']}")


def next_hint(provider: str, letters: list[str], minted: list[str]) -> str:
    """The "what to do next" line printed after a successful mint.

    `letters` is the full set requested this run (drives the "Now mint
    X, Y, then:" vs "Next:" choice, same as before); `minted` is the subset
    that actually minted (used for the microsoft manual-mapping example —
    on the success path they're the same list, since `main` returns early
    on any MintFailure before reaching this call).

    Under google the closing command is unchanged: a direct
    `multiuser-smoke.py --dry-run` invocation reads plain `<L>_EXPECTED_EMAIL`
    etc., which is exactly what a google mint just exported.

    Under microsoft that same direct invocation is wrong: mu-smoke-login
    exports the `MS_<L>_*` family (not plain `<L>_*`, see the module
    docstring / Decision 3), so `multiuser-smoke.py --dry-run` run directly
    would read unset or stale plain vars. Point instead at
    `bin/smoke-runner.py`, which projects `MS_<L>_*` onto `<L>_*`
    automatically, and give the manual-mapping fallback for anyone who wants
    to run the harness directly anyway.
    """
    # Letters not touched by THIS run (as opposed to `missing` in main, which
    # is about which accounts have no known email at all) — drives the hint.
    not_run_this_time = [x for x in LETTERS if x not in letters]
    provider_reminder = " --provider microsoft" if provider == "microsoft" else ""
    if len(letters) == 1:
        lead = f"# identity {letters[0]} ready. "
    else:
        lead = f"# identities {'/'.join(letters)} ready. "
    lead += (
        f"Now mint {', '.join(not_run_this_time)}{provider_reminder}, then:"
        if not_run_this_time else "Next:"
    )
    if minted == [A_DLG]:
        stem = "MS_A_DLG" if provider == "microsoft" else "A_DLG"
        return (f"# identity A_DLG ready ({stem}_*, the smoke runner's {provider}:a-dlg slot: "
                f"delegation-smoke's A). Run delegation-smoke via bin/smoke-runner.py, or map by "
                f"hand: A_BEARER=${stem}_BEARER A_REFRESH=${stem}_REFRESH "
                f"A_EXPECTED_EMAIL=${stem}_EXPECTED_EMAIL A_CLIENT_ID=${stem}_CLIENT_ID")
    if provider == "microsoft" and minted == [MSA]:
        return ("# identity MSA ready (MS_MSA_*, the smoke runner's microsoft:msa slot). "
                "bin/delegation-smoke.py --provider microsoft reads MS_MSA_* as-is: run it via "
                "bin/smoke-runner.py, or directly.")
    if provider == "microsoft":
        mapping = " ".join(
            f"{L}_BEARER=$MS_{L}_BEARER {L}_REFRESH=$MS_{L}_REFRESH "
            f"{L}_EXPECTED_EMAIL=$MS_{L}_EXPECTED_EMAIL"
            for L in minted if L != MSA
        )
        return (
            f"{lead} run via bin/smoke-runner.py (it projects MS_<L>_* onto "
            f"<L>_* automatically), or map by hand: {mapping} "
            "… op run --env-file=.env -- bin/multiuser-smoke.py "
            "--provider microsoft --dry-run"
        )
    return (
        f"{lead} op run --env-file=.env -- bin/multiuser-smoke.py --dry-run"
        "  (or bin/meeting-smoke.py / bin/poll-smoke.py)"
    )


def main() -> int:
    p = argparse.ArgumentParser(
        description="Mint one or more smoke identities (A, B, C) and print the combined "
                     "harness env block."
    )
    p.add_argument("letters", nargs="+", choices=[*LETTERS, MSA, A_DLG],
                   help="Which identities to mint now, in order (e.g. `A` or `A B C`). "
                        "A/B for mu-smoke; B/C (and A) for meeting-smoke; A is poll-smoke's "
                        "organiser. MSA (--provider microsoft only) is a personal Microsoft "
                        "account, exported as MS_MSA_* (delegation-smoke's M.MSA). A_DLG is "
                        "account A under the delegation client, exported as A_DLG_* "
                        "(delegation-smoke's A in the smoke runner). Each "
                        "letter may appear at most once.")
    p.add_argument("--url", default=os.environ.get("SCHEDULER_URL"),
                   help="Scheduler base URL (default: $SCHEDULER_URL). Use the DEV host.")
    p.add_argument("--provider", choices=["google", "microsoft"], default="google",
                   help="Federated identity provider (default: google). Under microsoft, "
                        "emails default to the smoke config's [microsoft].<letter> and "
                        "exports use the MS_<L>_* family instead of plain <L>_*.")
    p.add_argument("--email-a", default=None,
                   help="Account A's email (organiser for poll-smoke). Default: the "
                        "provider-scoped *_EXPECTED_EMAIL env var (A_EXPECTED_EMAIL for "
                        "google, MS_A_EXPECTED_EMAIL for microsoft), else the smoke "
                        "config, else a prompt.")
    p.add_argument("--email-b", default=None,
                   help="Account B's email (poll-smoke's INVITEE_A_EMAIL). Same "
                        "provider-scoped env/config/prompt default as --email-a.")
    p.add_argument("--email-c", default=None,
                   help="Account C's email (poll-smoke's INVITEE_B_EMAIL). Same "
                        "provider-scoped env/config/prompt default as --email-a.")
    p.add_argument("--email-msa", default=None,
                   help="The personal Microsoft account's email (letter MSA). Default: "
                        "MS_MSA_EXPECTED_EMAIL, else the smoke config's [microsoft].msa, "
                        "else a prompt.")
    p.add_argument("--email", default=None,
                   help="Deprecated alias for the minted letter's own email "
                        "(--email-a/-b/-c is preferred; this sets only that one). Only "
                        "valid when minting a single letter.")
    p.add_argument("--client-id", default=None,
                   help=f"PKCE client_id for every letter minted (default: {DEFAULT_CLIENT_ID}; "
                        f"A_DLG: the smoke config's [<provider>].delegation_client, else "
                        f"{DEFAULT_DELEGATION_CLIENT_ID}).")
    p.add_argument("--port", type=int, default=8976,
                   help="Localhost callback port (default: 8976; reuse across letters, "
                        "they run sequentially).")
    p.add_argument("--no-verify", action="store_true",
                   help="Skip the /v1/whoami identity check after minting.")
    p.add_argument("--config", default=None,
                   help="Smoke-runner config file to default per-letter emails from "
                        "(default: ~/.config/optical-smoke/config.toml if it exists).")
    p.add_argument("--no-config", action="store_true",
                   help="Don't look up default emails from the smoke-runner config — "
                        "prompt instead when --email-<l> is omitted.")
    p.add_argument("--local", action="store_true",
                   help="SMOKE_TARGET=local only: mint headlessly against the local e2e "
                        "stack (mint-token.py --local), each letter as its own email; "
                        "implies --no-config.")
    args = p.parse_args()

    letters = args.letters
    if len(set(letters)) != len(letters):
        eprint(f"error: duplicate identity letters in {letters!r} — pass each letter once.")
        return 2

    if args.email and len(letters) > 1:
        eprint(
            "error: --email is only valid with a single letter (it's a deprecated alias "
            "for that letter's own email); use --email-a/-b/-c for multi-letter runs."
        )
        return 2

    if MSA in letters and args.provider != "microsoft":
        eprint("error: identity MSA is a personal Microsoft account — pass --provider microsoft.")
        return 2

    if not args.url:
        eprint("error: --url (or $SCHEDULER_URL) is required — point it at the DEV host.")
        return 2
    url = args.url.rstrip("/")
    if args.local:
        lib = _smoke_lib_module()
        if not lib.is_local_target():
            eprint("error: --local needs SMOKE_TARGET=local (the local e2e stack).")
            return 2
        url = lib.local_worker_origin({"SCHEDULER_URL": url})
    else:
        # Never the browser path against the local e2e stack: a D5 re-mint
        # without --local sent a real browser to a local worker, whose 302
        # named the real IdP (2026-11-18). Refuse before minting, no fallback.
        refusal = _smoke_identity_module().local_browser_refusal("mu-smoke-login.py", os.environ, urls=(url,))
        if refusal:
            eprint(refusal)
            return 2

    try:
        smoke_cfg = load_smoke_config(args.config, args.no_config or args.local, os.environ)
    except ValueError as e:
        eprint(f"error: {e}")
        return 2

    emails = resolve_emails(args, os.environ, smoke_cfg)

    def client_for(letter: str) -> str:
        if args.client_id:
            return args.client_id
        if letter == A_DLG:
            cfg_client = getattr(smoke_cfg, f"{args.provider}_delegation_client", "") if smoke_cfg else ""
            return (cfg_client or "").strip() or DEFAULT_DELEGATION_CLIENT_ID
        return DEFAULT_CLIENT_ID

    for L in letters:
        if not email_for_letter(L, emails):
            flag_letter = "a" if L == A_DLG else L.lower()
            emails["A" if L == A_DLG else L] = prompt(
                f"Expected email for identity {L} (pass --email-{flag_letter} to skip this prompt):"
            )
        if not email_for_letter(L, emails):
            eprint(f"error: identity {L}'s email is required.")
            return 1

    missing = [x for x in LETTERS if not email_for_letter(x, emails)]
    if missing:
        eprint(
            f"# NOTE: no email given for {', '.join(missing)} — their *_EXPECTED_EMAIL "
            f"(and poll-smoke's INVITEE_A/B_EMAIL) will NOT be exported. Pass all three "
            f"--email-a/--email-b/--email-c to get the complete block."
        )

    blocks: list[list[str]] = []
    minted: list[str] = []
    failure: MintFailure | None = None
    provider_name = "Microsoft" if args.provider == "microsoft" else "Google"
    switch_hint = (
        "use an InPrivate window" if args.provider == "microsoft"
        else "use the Google chooser or an incognito window"
    )
    for L in letters:  # `letters` is never empty (nargs="+"), so L is always bound below
        eprint(f"# === identity {L} ({email_for_letter(L, emails)}) against {url} ===")
        eprint(f"# Log in as identity {L}'s {provider_name} account. For B/C, switch accounts "
               f"({switch_hint}) so you don't reuse A's session.")

        try:
            if args.local:
                bearer, refresh = run_mint(url, client_for(L), args.port, args.provider,
                                           login_hint=email_for_letter(L, emails), local=True)
            else:
                bearer, refresh = run_mint(url, client_for(L), args.port, args.provider)
            # Stamped here, not parsed out of mint-token's stdout: decoupled
            # from that script's own export format, and correct within a
            # second regardless.
            minted_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
            if not args.no_verify:
                verify_identity(url, bearer, L, email_for_letter(L, emails), args.provider)
            blocks.append(
                build_exports(L, url, bearer, refresh, minted_at, emails, client_for(L), args.provider,
                              local=args.local)
            )
        except MintFailure as e:
            failure = e
            break
        except ValueError as e:
            eprint(f"error: {e}")
            failure = MintFailure(1)
            break
        else:
            minted.append(L)

    if failure is not None:
        # Partial output is strictly better than none: every line already
        # printed is a freshly whoami-verified export for a letter that DID
        # mint, and `eval "$(...)"` ignores this script's exit status anyway.
        if blocks:
            print("\n".join(merge_export_blocks(blocks)))
        if len(letters) > 1:
            unminted = [x for x in letters if x not in minted]
            eprint(
                f"error: minting stopped at identity {L} — {', '.join(unminted)} did NOT "
                "mint this run."
                + (f" Exports above are for {', '.join(minted)} only." if minted
                   else " No exports were produced.")
            )
        return failure.returncode

    print("\n".join(merge_export_blocks(blocks)))

    eprint(next_hint(args.provider, letters, minted))
    return 0


if __name__ == "__main__":
    sys.exit(main())
