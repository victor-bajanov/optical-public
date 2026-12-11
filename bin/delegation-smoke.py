#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for delegated access (internal design notes,
card T9; runbook §T), smoke envs only: never prod, never the trial.

A is the delegate (the assistant; an admin, like identity-smoke's A), B the
principal (the executive). The provider's sharing IS the delegation: there is
nothing to grant in Optical, only a calendar to share.

Before any step a preflight checks every credential and deployment setting
the run needs and, if anything is missing, exits 2 with ONE list of every gap
and how to supply it (env var, mint command): A's and B's tokens (whoami),
C's and B's UPN on Microsoft, D1_DATABASE_ID, CLOUDFLARE_API_TOKEN (and a
terminal only when DELEGATION_SMOKE_SOB=1 asks for M.SOB's prompt); off the
Workers settings API,
DELEGATION_ENABLED, CALENDAR_RAW_TOKEN_ENABLED, AGENT_CONFIRM_CLIENT_IDS
naming A's client, the mail-read scope flag and (Google)
GOOGLE_ACL_SCOPE_ENABLED; A an active admin whose grant carries the
delegation scopes; A's and B's mailboxes readable. A missing credential or
setting therefore never surfaces mid-run as a skipped step: the only SKIPs
left are the operator's choices (M.UPN under DELEGATION_SMOKE_SKIP_UPN=1;
M.SOB unless DELEGATION_SMOKE_SOB=1, or declined at its prompt). Read-only.
--dry-run prints the checklist.

Both ladders run unattended, apart from D5's browser sign-in. On Microsoft
every delegate change is ENSURED through Graph with B's own token
(ensure_graph_delegate: read B's calendarPermissions, then create, patch or
delete A's entry only where it differs, and record what changed), so a rerun
after an aborted run converges instead of failing. Only the owner may manage
these entries (Calendars.ReadWrite on B's grant). Where an ensure CREATED A's
entry, Exchange may mail A a sharing invitation; nobody accepts it (a
delegate in B's organisation reaches /users/{B} without accepting), and an
obs line records whether one reached A's inbox and whether it was expected.

  P0   DELEGATION_ENABLED on (A's listActAs answers 200), no leftover
       delegations row for the cast. Read-only.
  P1   setup: B (its shell token, once) shares its calendar with A (Google:
       an ACL "writer" rule through the ACL API, which needs
       GOOGLE_ACL_SCOPE_ENABLED; Microsoft: ensures A is B's delegate with
       private items, Graph role delegateWithPrivateEventAccess: created,
       patched or unchanged; a plain share of A's is replaced; if Graph
       refuses the delegate role on create (400) it creates "write" and
       patches it), waits until A's token can list B's calendar, and keeps
       B's raw provider token for P37. Then
       A offboards B and the harness deletes B's deactivated users row, so B
       is a never-signed-in principal (decision 29 refuses an offboarded one):
       no users, identity_tokens or calendar_sync row of B is left. Google's
       share is acl.update/insert with the role in the answer checked.
  D1   A's listActAs does not list B (sharing alone enrols nobody, decision
       31); with the delegation scopes stripped from A's stored grant the
       header answers 403 reconsent_required (scopes restored); A's first
       request naming B bootstraps the pair: 200 + Optical-Acting-For, B
       listed active, users(B) present and active (Google: home_tz from the
       calendar; Microsoft: NULL, its verify reports no zone),
       access_role "writer" (Microsoft "write"), one act_as_discovered
       audit row, the "An assistant can now act for you" notice to B in A's
       Sent mail with the footer, calendar_sync(B).credential_subject = A and
       a live push channel to this deployment's webhook (channel_id,
       channel_expires_at ahead, channel_callback_url); Microsoft without a
       channel is the named poll_fallback outcome (credential_subject may
       still be NULL or the row missing until a */5 tick). A's restored scopes are
       re-read. Microsoft: principal_anchor set, users(B).done_color_id
       "Optical Done".
  M.UPN  (Microsoft) naming B by UPN (DELEGATION_SMOKE_B_UPN, a principal
       whose mailbox differs from the UPN) reaches the same owner.
  D2   A acts as B: task, resolve, commit; the chunk lands on B's calendar
       with this deployment's stamp (read with A's raw token on B's
       calendar; Google: created by A, organised by B);
       proposed_plans.subject = B; acted_for audit rows by A since D2 began
       exactly {createTask, resolve, commit, acceptPlan}, one each.
       Under agent-confirm (A's client in AGENT_CONFIRM_CLIENT_IDS, required)
       the commit answers 202 and the harness accepts through the emailed link.
  D2.MAIL  the confirm mail went to A and names B; the accept page names B.
  D3   a conflicting event on B's calendar (A's raw token) makes the DO
       replan B's week (Google push via A's channel; a replan that arrives
       only after the harness's nudge is an obs line; Microsoft push, or the
       poll-mode tick, DELEGATION_POLL_MINUTES, named in an obs line).
  D3.MAIL  the replan mail to B (subject: the conflict's title and the D3
       plan's hash) left through A's credential: From B on the
       'principal' mail route (Google: a verified send-as alias of A's
       Gmail), else From A, with the "Sent by Optical for B via A" footer.
       Reads A's Sent mail (Google: GOOGLE_GMAIL_READ_SCOPE_ENABLED;
       Microsoft: MICROSOFT_MAIL_READ_SCOPE_ENABLED).
  P37  decision 37 (private events), still on the delegated transport: B's
       kept provider token (about an hour's life) adds a private event to
       B's calendar. Google: with private access ("writer") the act-as plan
       render shows its title at the event's own start and the replan mail
       in A's Sent carries it; without it (writerWithoutPrivateAccess,
       answered 200 and awaited in A's listing) the render has "Busy" at that
       start and the mail lacks the title; restored to "writer" (200, then
       awaited). Microsoft: B is a never-signed-in
       principal here, and write_private comes only from the principal's own
       calendarPermissions read, so with B's sharing ensured private
       (delegateWithPrivateEventAccess, through Graph with B's kept token)
       A's listing must read 'write' and the render and the replan mail
       "Busy" (fail closed); the visible half runs at D5.
  CH.REL  B unshares with P1's kept token while A's credential carries B's
       transport; an act-as resolve hits the calendar denial (409
       delegation_access_lost, or a 403 access_lost another calendar path
       recorded): the pair access_lost with lost_at, one act_as_access_lost
       audit row, calendar_sync(B) channel_id, credential_subject and
       next_sync_token NULL, and A's old channel unknown to the provider (the
       harness's own stop finds nothing; Microsoft poll_fallback has none to
       stop). Shared again: reactivated (lost_at NULL, verified_at since the
       reshare, one act_as_reactivated row); then an act-as subscribeWebhook
       re-arms B's channel through A (subscribed, live, credential_subject
       A), so D5's handover has an A-armed channel to stop.
  M.SOB  (Microsoft, opt-in: DELEGATION_SMOKE_SOB=1, else SKIP) Send on
       Behalf is an Exchange mailbox permission with no Graph API, so the
       operator removes A's at a prompt; the next mail stamps mail_route
       'delegate', or Graph accepts the send-as and bounces it later: the
       outcome is recorded. Under SMOKE_TARGET=local it always runs, with no
       prompt: the fake's control plane removes and restores the grant.
  D4   A without the header: 400 owner_required listing A and B; A naming
       itself works on its own data, with no Optical-Acting-For; A's tasks
       and B's are disjoint.
  D5   (browser) B signs in: no second user (Microsoft: the anchor binds),
       credential_subject NULL, a new channel to this deployment's webhook
       (an A-armed one from before is unknown to the provider), the pair
       still active, and B's own mailbox holds the "Who can act for you in
       Optical" sign-in notice From B listing exactly A (read with B's
       re-minted token). Microsoft: B's
       sign-in reads B's own calendarPermissions, so A's listing reaches
       write_private (300 s), and the P37 plan, re-read as A acting for B,
       now shows the private title (redaction is applied on read); with no
       P37 plan an obs line records that the render half didn't run. A
       role stuck at 'write' most likely means B's entry lists A under an
       address other than A's subject or sign-in address (v1 limitation).
  M.MSA  (Microsoft) a personal Microsoft account (MSA) minted with the
       flag on signed in (decision 35); MS_MSA_* required (the smoke
       runner's microsoft:msa slot). Its listActAs is empty, and naming B
       answers 403 reconsent_required without the delegation scopes on its
       stored grant, 403 not_authorised_for_owner with them.
  D6   B stops sharing, with B's token from D5 (Google: removes the ACL
       rule; Microsoft: ensures A's delegate entry absent): A's next act-as
       is 403 act_as_unavailable {access_lost} (after a listActAs refresh;
       up to 4 min on Google, 15 on Microsoft, where the revocation lag
       is unmeasured; the lag is recorded as an obs line);
       the pair access_lost (lost_at, one act_as_access_lost row), A's Sent
       holds "You can no longer act for someone" and B's "An assistant can
       no longer act for you"; shared again (Microsoft: ensures the private
       delegate, so a created entry, with the invitation observation), A's
       next act-as reactivates (lost_at NULL, verified_at, one
       act_as_reactivated row).
  D6.LINK  an act-as accept link minted before the unshare is dead while
       the access is lost (400 with the invalid-link copy, its plan still
       pending) and works again after the reshare.
  D7   (Google) A removes B's calendar from its calendar list: listActAs
       shows access_lost, with D6's rows and notices; the header re-inserts
       it and reactivates.
  D8   A offboards itself: no delegations row left, B's tasks and B's own
       D5 channel intact, B's Sent holds "An assistant no longer uses
       Optical".

Teardown always runs: harness events and tasks, the ACL rule (Google) or
A's delegate entry on B's calendar (Microsoft, through Graph with B's D5
token, else P1's kept one; a printed instruction only when neither works),
the push channel (Google) or Graph
subscription (Microsoft) A armed on B's calendar, B's calendar_sync row A's
credential carried (cleared only after that stop answered; otherwise kept and
reported with the --stop-channels arguments), every delegations row of the cast (the other ladders call
without the header and would answer 400 owner_required), A reactivated after
D8. Then it re-reads all of it (no pair, A not on B's sharing, no sync row
carried by A, A active, no harness task) and on any residue prints
"teardown incomplete: ..." and exits 1. B's shell tokens die in P1 and A's in
D8: re-mint both afterwards. Tokens come only from the environment and are
never written anywhere.

Env: SCHEDULER_URL, D1_DATABASE_ID, CLOUDFLARE_API_TOKEN (wrangler and the
settings API), A_* and B_* (BEARER, REFRESH, EXPECTED_EMAIL, optional
CLIENT_ID); Microsoft also DELEGATION_SMOKE_B_UPN and MS_MSA_* (the MSA,
as mu-smoke-login.py MSA --provider microsoft prints it); optional
DELEGATION_SMOKE_B_MAILBOX (the address A names, default B's email),
DELEGATION_POLL_MINUTES (default 15), CLOUDFLARE_ACCOUNT_ID,
DELEGATION_SMOKE_SOB=1 (Microsoft: run M.SOB's Send-on-Behalf prompt).
Secrets are passed in from outside (op run ... --); the harness never calls
op.
"""
from __future__ import annotations

import argparse
import base64
import html
import importlib.util
import os
import re
import signal
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable
from urllib.parse import quote, urlsplit
from zoneinfo import ZoneInfo

import httpx

_BIN = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("_smoke_lib", str(_BIN / "_smoke_lib.py"))
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
CalendarClient = _smoke_lib.CalendarClient
GraphCalendarClient = _smoke_lib.GraphCalendarClient
assert_dev_db = _smoke_lib.assert_dev_db
assert_dev_url = _smoke_lib.assert_dev_url
assert_env_consistent = _smoke_lib.assert_env_consistent
d1_for_db_id = _smoke_lib.d1_for_db_id
sql_str = _smoke_lib.sql_str
safe_json_body = _smoke_lib.safe_json_body
default_remint = _smoke_lib.default_remint
Skip = _smoke_lib.Skip
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
run_steps = _smoke_lib.run_steps
format_summary = _smoke_lib.format_summary
_next_monday = _smoke_lib.next_monday
ACTING_FOR_HEADER = _smoke_lib.ACTING_FOR_HEADER

# What a green run destroys (bin/local-smoke.py's cleanup diff): P1 offboards
# and purges B before D1 re-bootstraps it (a new users row), D8 offboards A
# (its row reactivated: on Microsoft the done colour is back to the default),
# so A's sessions, credential and channel row go, and every A and B bearer is
# dead (re-mint both, as the docstring says). Exact, no glob.
LOCAL_SMOKE_DESTROYS = (
    "d1:users:changed:{A}",
    "d1:users:changed:{B}",
    "d1:identity_tokens:removed:{A}",
    "d1:calendar_sync:removed:{A}/primary",
    "d1:oauth_tokens:removed:{A}/smoke-cli/access",
    "d1:oauth_tokens:removed:{A}/smoke-cli/refresh",
    "d1:oauth_tokens:removed:{A}/smoke-cli-delegation/access",
    "d1:oauth_tokens:removed:{A}/smoke-cli-delegation/refresh",
    "bearer:whoami:removed:{A}/A_BEARER",
    "bearer:whoami:removed:{A}/A_DLG_BEARER",
    "bearer:whoami:removed:{A}/MS_A_DLG_BEARER",
    "bearer:whoami:removed:{A}/SCHEDULER_BEARER",
    "bearer:whoami:removed:{B}/B_BEARER",
)


def local_smoke_destroys(provider, argv):
    """This run's share of LOCAL_SMOKE_DESTROYS (read by bin/local-smoke.py
    without importing this file: self-contained, builtins only): A's users
    row changes (its done colour) and MS_A_DLG_BEARER exists only on
    Microsoft; A_DLG_BEARER only on Google."""
    only = {"d1:users:changed:{A}": "microsoft",
            "bearer:whoami:removed:{A}/MS_A_DLG_BEARER": "microsoft",
            "bearer:whoami:removed:{A}/A_DLG_BEARER": "google"}
    return [p for p in LOCAL_SMOKE_DESTROYS if only.get(p, provider) == provider]

TASK_PREFIX = "dlg-smoke"
TITLE_PREFIX = "[dlg-smoke]"
LEVELS = ("ladder",)
ATTEMPTS = 6
DELAY_S = 2.0

# worker/src/auth/delegation-scopes.ts DELEGATION_SCOPES.
DELEGATION_SCOPES = {
    "google": ("https://www.googleapis.com/auth/calendar.calendarlist",
               "https://www.googleapis.com/auth/gmail.settings.basic"),
    "microsoft": ("https://graph.microsoft.com/Calendars.ReadWrite.Shared",
                  "https://graph.microsoft.com/User.ReadBasic.All"),
}
_GRAPH_PREFIX = "https://graph.microsoft.com/"
FOOTER_TEMPLATE = "Sent by Optical for {principal} via {delegate}"
ACCEPT_PAGE_OWNER = "This plan is for the calendar of <strong>{owner}</strong>"
OPTICAL_DONE_CATEGORY = _smoke_lib.OPTICAL_DONE_CATEGORY


# =============================================================================
# Env
# =============================================================================


@dataclass(frozen=True)
class SmokeEnv:
    url: str
    a: Identity
    b: Identity
    db_id: str
    repo_root: Path
    provider: str = "google"
    b_address: str = ""        # what A names in Optical-On-Behalf-Of (B's mailbox)
    b_upn: str | None = None   # Microsoft: B's UPN when it differs from the mailbox
    poll_minutes: int = 15

    @classmethod
    def from_environ(cls, provider: str = "google") -> "SmokeEnv":
        url = _smoke_lib.req("SCHEDULER_URL").rstrip("/")
        assert_dev_url(url)
        db_id = _smoke_lib.req("D1_DATABASE_ID")
        assert_dev_db(db_id)
        assert_env_consistent(url, db_id)

        def identity(pfx: str) -> Identity:
            return Identity(
                scheduler_url=url,
                bearer=_smoke_lib.req(f"{pfx}_BEARER"),
                refresh_token=_smoke_lib.req(f"{pfx}_REFRESH"),
                expected_email=_smoke_lib.req(f"{pfx}_EXPECTED_EMAIL"),
                client_id=os.environ.get(f"{pfx}_CLIENT_ID", "smoke-cli"),
            )

        a, b = identity("A"), identity("B")
        if a.expected_email.strip().casefold() == b.expected_email.strip().casefold():
            raise SystemExit(
                "REFUSING TO RUN: A and B are the same account. A is the delegate and B the "
                "principal, so they must be two separate test accounts."
            )
        mailbox = (os.environ.get("DELEGATION_SMOKE_B_MAILBOX") or b.expected_email).strip().lower()
        upn = (os.environ.get("DELEGATION_SMOKE_B_UPN") or "").strip().lower() or None
        try:
            poll = int(os.environ.get("DELEGATION_POLL_MINUTES") or "15")
        except ValueError:
            poll = 15
        return cls(url=url, a=a, b=b, db_id=db_id, repo_root=_BIN.parent, provider=provider,
                   b_address=mailbox, b_upn=upn, poll_minutes=max(poll, 5))


# =============================================================================
# Preflight: every credential and deployment setting the run needs, checked
# before any step, and every gap reported at once
# =============================================================================


ALL_STEPS = "*"
PROVIDERS_BOTH = ("google", "microsoft")
MAIL_READ_FLAG = {"google": "GOOGLE_GMAIL_READ_SCOPE_ENABLED", "microsoft": "MICROSOFT_MAIL_READ_SCOPE_ENABLED"}
SIGN_IN_NOTICE_SUBJECT = "Who can act for you in Optical"   # lifecycle-templates.ts delegationSignInNoticeEmail


@dataclass(frozen=True)
class Need:
    """One thing the run needs: an env var (credential) or a deployed var
    (setting), how to supply it, and the steps that need it."""
    name: str
    how: str
    steps: tuple[str, ...] = (ALL_STEPS,)
    providers: tuple[str, ...] = PROVIDERS_BOTH
    want: str = "true"   # settings: the value the deployment must carry


# The MSA's env stem: MS_MSA_BEARER/_REFRESH/_EXPECTED_EMAIL(/_CLIENT_ID), the
# family `mu-smoke-login.py MSA --provider microsoft` prints and the smoke
# runner projects from its microsoft:msa slot ([microsoft].msa in config.toml).
MSA = "MS_MSA"


# Account A under its own (agent-confirm gated) client: the smoke runner's
# <provider>:a-dlg slot, printed by mu-smoke-login.py as A_DLG_* (MS_A_DLG_*).
# A smoke-cli mint of A is what every other ladder shares, so A is never
# minted that way for this harness.
A_DLG = "A_DLG"


def _dlg_stem(provider: str) -> str:
    return "MS_A_DLG" if provider == "microsoft" else "A_DLG"


def _mint_cmd(letter: str, provider: str) -> str:
    if letter == A_DLG:
        stem = _dlg_stem(provider)
        return (f"the smoke runner's {provider}:a-dlg slot, or eval \"$(bin/mu-smoke-login.py A_DLG --provider "
                f"{provider} --url \"$SCHEDULER_URL\")\" (it prints {stem}_*: map them onto this command, "
                f"A_BEARER=${stem}_BEARER A_REFRESH=${stem}_REFRESH A_EXPECTED_EMAIL=${stem}_EXPECTED_EMAIL "
                f"A_CLIENT_ID=${stem}_CLIENT_ID, rather than exporting them as A_*)")
    if letter == MSA:
        return ('the smoke runner\'s microsoft:msa slot (add msa = "<you>@outlook.com" under [microsoft] '
                'in ~/.config/optical-smoke/config.toml), or eval "$(bin/mu-smoke-login.py MSA --provider '
                'microsoft --url "$SCHEDULER_URL")" (it prints MS_MSA_*, read as-is)')
    cmd = f'eval "$(bin/mu-smoke-login.py {letter} --provider {provider} --url "$SCHEDULER_URL")"'
    if provider == "microsoft":
        cmd += f" (it prints MS_{letter}_*: export them as {letter}_*, or run through bin/smoke-runner.py)"
    return cmd


def _mint_how(letter: str, provider: str, what: str) -> str:
    return f"{what}: mint it with {_mint_cmd(letter, provider)}"


SCHEDULER_URL_HOW = "the smoke deployment's URL (dev; never prod or the trial): runbook §T"


def credential_needs(provider: str, environ: dict | None = None) -> list[Need]:
    """The env vars a run under `provider` needs, filtered to its ladder.
    SMOKE_TARGET=local needs no CLOUDFLARE_API_TOKEN: its D1 is the
    launcher's sqlite and its vars come from /__local/vars."""
    a_how = _mint_how(A_DLG, provider, "A, the delegate (an admin) on its own client, minted with "
                      "DELEGATION_ENABLED and the mail-read scope flag on")
    b_how = _mint_how("B", provider, "B, the principal, minted with the mail-read scope flag on")
    msa_how = _mint_how(MSA, provider, "the MSA, a personal Microsoft account, minted with DELEGATION_ENABLED on")
    needs = [
        Need("SCHEDULER_URL", SCHEDULER_URL_HOW),
        Need("D1_DATABASE_ID", "that deployment's D1 id: runbook §T"),
        Need("CLOUDFLARE_API_TOKEN", "pass it in from outside with op run --env-file=.env -- …: wrangler d1 "
             "and the Workers settings API (the preflight's setting probes) read it"),
        *(Need(f"A_{k}", a_how) for k in ("BEARER", "REFRESH", "EXPECTED_EMAIL")),
        *(Need(f"B_{k}", b_how) for k in ("BEARER", "REFRESH", "EXPECTED_EMAIL")),
        Need("DELEGATION_SMOKE_B_UPN", "B's UPN, for a principal whose mailbox (DELEGATION_SMOKE_B_MAILBOX, "
             "default B_EXPECTED_EMAIL) differs from it", steps=("M.UPN",)),
        *(Need(f"{MSA}_{k}", msa_how, steps=("M.MSA",), providers=("microsoft",))
          for k in ("BEARER", "REFRESH", "EXPECTED_EMAIL")),
    ]
    if _smoke_lib.is_local_target(environ or {}):
        needs = [n for n in needs if n.name != "CLOUDFLARE_API_TOKEN"]
    labels = {s.label for s in ladder(provider)}
    return [n for n in needs if provider in n.providers and (ALL_STEPS in n.steps or labels & set(n.steps))]


def setting_needs(provider: str) -> list[Need]:
    """The deployed vars a run under `provider` needs (read off the Workers
    settings API). AGENT_CONFIRM_CLIENT_IDS is checked separately: it must
    name A's client or "*"."""
    flag = MAIL_READ_FLAG[provider]
    needs = [
        Need("DELEGATION_ENABLED", "set it in [env.<env>.vars] and redeploy (migrations first)"),
        Need("CALENDAR_RAW_TOKEN_ENABLED", "the harness reads and writes calendars and mail with the raw "
             "provider token; set it in [env.<env>.vars] and redeploy"),
        Need(flag, f"the harness reads A's Sent mail (confirm and replan mail) and B's (the D5 sign-in "
             f"notice); set it in [env.<env>.vars], redeploy, then re-mint A and B",
             steps=("D1", "D2", "D2.MAIL", "D3.MAIL", "P37", "D5", "D6", "D7", "D8")),
        Need("GOOGLE_ACL_SCOPE_ENABLED", "B shares (and unshares) its calendar through the ACL API; set it in "
             "[env.<env>.vars], redeploy, then re-mint B", steps=("P1", "P37", "CH.REL", "D6"),
             providers=("google",)),
    ]
    return [n for n in needs if provider in n.providers]


def _line(name: str, how: str, steps: tuple[str, ...]) -> str:
    where = "every step" if ALL_STEPS in steps else ", ".join(steps)
    return f"{name}: {how} [needed by {where}]"


def skip_upn_requested(environ: dict) -> bool:
    """DELEGATION_SMOKE_SKIP_UPN=1: the tenant has no principal whose mailbox
    differs from its UPN, so M.UPN is reported SKIP instead of blocking the
    preflight."""
    return (environ.get("DELEGATION_SMOKE_SKIP_UPN") or "").strip() == "1"


def sob_requested(environ: dict) -> bool:
    """DELEGATION_SMOKE_SOB=1: run M.SOB, whose Send-on-Behalf change has no
    Microsoft Graph API and so needs an operator prompt (in Outlook or the
    Exchange admin centre). Unset, M.SOB reports SKIP and the Microsoft
    ladder runs unattended."""
    return (environ.get("DELEGATION_SMOKE_SOB") or "").strip() == "1"


def env_problems(provider: str, environ: dict, isatty: bool) -> list[str]:
    """Missing env vars, a UPN that isn't a different name for B, and (M.SOB's
    Send-on-Behalf prompt, only when DELEGATION_SMOKE_SOB=1) no terminal on
    stdin."""
    missing: dict[tuple[str, tuple[str, ...]], list[str]] = {}   # one line per (how, steps): a letter's trio
    skip_upn = skip_upn_requested(environ)
    for n in credential_needs(provider, environ):
        if skip_upn and n.name == "DELEGATION_SMOKE_B_UPN":
            continue
        if not (environ.get(n.name) or "").strip():
            missing.setdefault((n.how, n.steps), []).append(n.name)
    out = [_line(", ".join(names), how, steps) for (how, steps), names in missing.items()]
    upn = _norm(environ.get("DELEGATION_SMOKE_B_UPN"))
    mailbox = _norm(environ.get("DELEGATION_SMOKE_B_MAILBOX") or environ.get("B_EXPECTED_EMAIL"))
    if provider == "microsoft" and not skip_upn and upn and upn == mailbox:
        out.append(_line("DELEGATION_SMOKE_B_UPN", f"is B's mailbox ({upn}); it must be B's UPN where that "
                         f"differs from the mailbox", ("M.UPN",)))
    if provider == "microsoft" and sob_requested(environ) and not isatty and not _smoke_lib.is_local_target(environ):
        out.append(_line("an interactive terminal on stdin", "DELEGATION_SMOKE_SOB=1 makes M.SOB prompt the "
                         "operator to change A's Send on Behalf (no Graph API); run it from a terminal, or "
                         "unset DELEGATION_SMOKE_SOB", ("M.SOB",)))
    return out


def agent_confirm_names(value: str | None, client_id: str) -> bool:
    """worker/src/confirm/gate.ts isAgentConfirmClient: comma-separated ids or "*"."""
    ids = [s.strip() for s in (value or "").split(",") if s.strip()]
    return "*" in ids or client_id in ids


ALLOWLIST_HOW = ("delegation is off without a non-empty allow-list (credential-route delegationEnabled, "
                 "security fix 1); list A, B and the principals in [env.<env>.vars] and redeploy")


def allow_list_configured(value: str | None) -> bool:
    """worker/src/auth/membership.ts allowListConfigured: at least one entry."""
    return any(s.strip() for s in (value or "").split(","))


def settings_problems(provider: str, deployed: dict, a_client_id: str) -> list[str]:
    out = [_line(n.name, f"is {deployed.get(n.name)!r}, needs {n.want!r}: {n.how}", n.steps)
           for n in setting_needs(provider) if deployed.get(n.name) != n.want]
    if not allow_list_configured(deployed.get("MEMBERSHIP_ALLOWLIST")):
        out.append(_line("MEMBERSHIP_ALLOWLIST", f"is {deployed.get('MEMBERSHIP_ALLOWLIST')!r}, must be non-empty: "
                         f"{ALLOWLIST_HOW}", (ALL_STEPS,)))
    if not agent_confirm_names(deployed.get("AGENT_CONFIRM_CLIENT_IDS"), a_client_id):
        out.append(_line("AGENT_CONFIRM_CLIENT_IDS",
                         f"is {deployed.get('AGENT_CONFIRM_CLIENT_IDS')!r}, must name A's client "
                         f"{a_client_id!r} (or \"*\"): the commits answer 202 and the harness accepts through "
                         f"the emailed link. Use a client of A's own (A_CLIENT_ID: the smoke runner's "
                         f"{provider}:a-dlg slot, or bin/mu-smoke-login.py A_DLG) so other ladders on the env "
                         f"stay ungated", ("D2", "D2.MAIL", "D6", "D6.LINK")))
    return out


def _letters(provider: str) -> tuple[str, ...]:
    return ("A", "B", MSA) if provider == "microsoft" else ("A", "B")


def preflight(provider: str, environ: dict, isatty: bool, probes) -> list[str]:
    """Every gap, in one list (empty = ready). `probes` (None = offline) reads
    the deployment: deployed_vars(), whoami(letter, email) -> (status, body),
    account(email) -> users/identity_tokens row or None, read_mail(letter).
    A probe that can't run because its own env var is missing is skipped:
    that var is already on the list."""
    problems = env_problems(provider, environ, isatty)
    if probes is None:
        return problems
    local = _smoke_lib.is_local_target(environ)
    # The Cloudflare token is no gap under the local target (credential_needs).
    has = lambda *names: all((environ.get(n) or "").strip() or (local and n == "CLOUDFLARE_API_TOKEN")  # noqa: E731
                             for n in names)
    a_client = environ.get("A_CLIENT_ID") or "smoke-cli"
    if has("SCHEDULER_URL", "D1_DATABASE_ID", "CLOUDFLARE_API_TOKEN"):
        try:
            problems += settings_problems(provider, probes.deployed_vars(), a_client)
        except Exception as e:
            problems.append(_line("deployment settings", f"unreadable: {e}", (ALL_STEPS,)))
    readable: list[str] = []
    for letter in _letters(provider):
        if not has("SCHEDULER_URL", f"{letter}_BEARER", f"{letter}_REFRESH", f"{letter}_EXPECTED_EMAIL"):
            continue
        email = environ[f"{letter}_EXPECTED_EMAIL"]
        steps = ("M.MSA",) if letter == MSA else (ALL_STEPS,)
        try:
            status, body = probes.whoami(letter, email)
        except _smoke_lib.RefreshRejected as e:
            problems.append(_line(f"{letter}_BEARER/{letter}_REFRESH",
                                  _smoke_lib.refresh_rejected_message(e, "MSA" if letter == MSA else letter,
                                                                      provider), steps))
            continue
        except Exception as e:
            problems.append(_line(f"{letter}_BEARER", f"whoami failed: {type(e).__name__}: {e}", steps))
            continue
        err, _ = _smoke_lib.check_whoami_body(body or {}, email, provider, letter) if status == 200 else (
            f"whoami answered {status}", None)
        if err:
            problems.append(_line(f"{letter}_BEARER", f"{err}; re-mint {letter}: {_mint_cmd(letter, provider)}",
                                  steps))
        elif letter in ("A", "B"):
            readable.append(letter)
    if "A" in readable and has("D1_DATABASE_ID", "CLOUDFLARE_API_TOKEN"):
        try:
            row = probes.account(environ["A_EXPECTED_EMAIL"]) or {}
            if row.get("role") != "admin" or int(row.get("is_active") or 0) != 1:
                problems.append(_line("A_EXPECTED_EMAIL", f"A must be an active admin (P1 and D8 offboard "
                                      f"through it); D1 has {row or 'no users row'}", ("P1", "D8")))
            if not has_delegation_scopes(provider, row.get("scopes")):
                problems.append(_line("A_BEARER", "A's stored grant lacks the delegation scopes: re-mint A "
                                      "with DELEGATION_ENABLED on", (ALL_STEPS,)))
        except Exception as e:
            problems.append(_line("D1", f"A's account row unreadable: {type(e).__name__}: {e}", (ALL_STEPS,)))
    flag = MAIL_READ_FLAG[provider]
    for letter in readable:
        try:
            probes.read_mail(letter)
        except (_smoke_lib.MailScopeError, _smoke_lib.RawTokenRouteDisabled, _smoke_lib.RefreshRejected,
                httpx.HTTPError) as e:
            steps = (("D1", "D2", "D2.MAIL", "D3.MAIL", "P37", "D6", "D7") if letter == "A"
                     else ("D5", "D6", "D7", "D8"))
            problems.append(_line(f"{letter}'s mailbox", f"unreadable ({type(e).__name__}: {e}): turn {flag} "
                                  f"on and re-mint {letter}", steps))
    return problems


class LiveProbes:
    """preflight's probes against the deployment, with the run's own clients
    (a refresh rotates the refresh token, so the run must keep using them)."""

    def __init__(self, environ: dict, provider: str, clients: dict[str, SchedulerClient],
                 d1=None, account_id: str | None = None):
        self.environ, self.provider, self.clients, self.d1 = environ, provider, clients, d1
        self.account_id = account_id or environ.get("CLOUDFLARE_ACCOUNT_ID") or _smoke_lib.DEFAULT_ACCOUNT_ID

    def deployed_vars(self) -> dict:
        if _smoke_lib.is_local_target(self.environ):
            return _smoke_lib.fetch_local_vars(environ=self.environ)
        return _smoke_lib.fetch_deployed_vars(self.account_id, _smoke_lib.script_name_for(self.d1.env_name),
                                              self.environ["CLOUDFLARE_API_TOKEN"])

    def whoami(self, letter: str, email: str) -> tuple[int, dict]:
        r = self.clients[letter].request("GET", "/v1/whoami")
        return r.status_code, safe_json_body(r)

    def account(self, email: str) -> dict | None:
        rows = self.d1.query(
            f"SELECT u.role, u.is_active, t.scopes FROM users u LEFT JOIN identity_tokens t "
            f"ON t.account_email = u.subject WHERE u.subject = {sql_str(email)}")
        return rows[0] if rows else None

    def read_mail(self, letter: str) -> None:
        sent_mail_since(self.clients[letter], self.provider, int(time.time()))


def preflight_checklist(provider: str, environ: dict, isatty: bool) -> list[str]:
    """--dry-run's view of the preflight: each env var set or missing (never
    its value), and what the live run probes."""
    out = [f"preflight checklist ({provider}):"]
    for n in credential_needs(provider, environ):
        state = "set" if (environ.get(n.name) or "").strip() else "missing"
        out.append(f"  [{state:7}] {_line(n.name, n.how, n.steps)}")
    if provider == "microsoft" and sob_requested(environ):
        out.append(f"  [{'set' if isatty else 'missing':7}] an interactive terminal on stdin (M.SOB's "
                   f"Send-on-Behalf prompt, DELEGATION_SMOKE_SOB=1)")
    elif provider == "microsoft":
        out.append("  [skip   ] M.SOB: Send on Behalf has no Graph API; DELEGATION_SMOKE_SOB=1 runs it with an "
                   "operator prompt at a terminal. Every delegate change is made through Graph")
    for n in setting_needs(provider):
        out.append(f"  [probed ] {n.name} = {n.want!r} on the deployment: {n.how}")
    out.append(f"  [probed ] MEMBERSHIP_ALLOWLIST non-empty on the deployment: {ALLOWLIST_HOW}")
    out.append(f"  [probed ] AGENT_CONFIRM_CLIENT_IDS names A's client "
               f"({environ.get('A_CLIENT_ID') or 'smoke-cli'}) or \"*\"")
    out.append(f"  [probed ] whoami for {', '.join(_letters(provider))}; A an active admin whose grant carries "
               f"the delegation scopes (D1); A's and B's mailboxes readable with their own tokens")
    return out


# =============================================================================
# Pure predicates (each returns None when fine, else the failure message)
# =============================================================================


def _norm(addr: str | None) -> str:
    return (addr or "").strip().lower()


def acting_for_problem(headers: Iterable | dict, owner: str) -> str | None:
    """Every act-as response carries Optical-Acting-For: <owner> (the header
    value, trimmed and lowercased)."""
    got = None
    for k, v in (headers.items() if hasattr(headers, "items") else headers):
        if k.lower() == ACTING_FOR_HEADER.lower():
            got = v
    if got is None:
        return f"{ACTING_FOR_HEADER} missing (expected {_norm(owner)!r})"
    if _norm(got) != _norm(owner):
        return f"{ACTING_FOR_HEADER} is {got!r}, expected {_norm(owner)!r}"
    return None


def no_acting_for_problem(headers: dict) -> str | None:
    for k, v in headers.items():
        if k.lower() == ACTING_FOR_HEADER.lower():
            return f"own-calendar call carried {ACTING_FOR_HEADER}: {v!r}"
    return None


def error_problem(got_status: int, body: dict, want_status: int, want_error: str,
                  status: str | None = None) -> str | None:
    """A refusal: HTTP status, `error` code and (act_as_unavailable) the
    `status` field."""
    err = body.get("error") if isinstance(body, dict) else None
    if got_status != want_status or err != want_error:
        return f"expected {want_status} {want_error}, got {got_status} {err!r} {str(body)[:200]}"
    if status is not None and body.get("status") != status:
        return f"expected {want_error} status {status!r}, got {body.get('status')!r}"
    return None


def owner_required_problem(got_status: int, body: dict, must_list: list[str]) -> str | None:
    """A delegate without the header: 400 owner_required, can_act_for listing
    every address it may name (its own included)."""
    bad = error_problem(got_status, body, 400, "owner_required")
    if bad:
        return bad
    listed = {_norm(x) for x in body.get("can_act_for") or []}
    missing = [m for m in must_list if _norm(m) not in listed]
    if missing:
        return f"owner_required can_act_for {sorted(listed)} lacks {missing}"
    return None


def listing_entry(body: dict, owner: str) -> dict | None:
    for e in body.get("can_act_for") or []:
        if _norm(e.get("owner")) == _norm(owner):
            return e
    return None


def listing_problem(body: dict, owner: str, want_status: str | None) -> str | None:
    """listActAs: `owner` absent (want_status None) or listed with that status."""
    e = listing_entry(body, owner)
    if want_status is None:
        return None if e is None else f"{owner} listed in can_act_for ({e.get('status')}), expected absent"
    if e is None:
        return f"{owner} not listed in can_act_for {body.get('can_act_for')!r}"
    if e.get("status") != want_status:
        return f"{owner} is {e.get('status')!r} in can_act_for, expected {want_status!r}"
    return None


def _scope_key(provider: str, scope: str) -> str:
    if provider == "microsoft" and scope.startswith(_GRAPH_PREFIX):
        return scope[len(_GRAPH_PREFIX):].lower()
    return scope.lower() if provider == "microsoft" else scope


def strip_delegation_scopes(provider: str, raw: str | None) -> str:
    """The stored grant string without the delegation scopes (either Graph
    form), order kept: makes A's grant look like one from before the flag."""
    drop = {_scope_key(provider, s) for s in DELEGATION_SCOPES[provider]}
    return " ".join(s for s in (raw or "").split() if _scope_key(provider, s) not in drop)


def has_delegation_scopes(provider: str, raw: str | None) -> bool:
    have = {_scope_key(provider, s) for s in (raw or "").split()}
    return all(_scope_key(provider, s) in have for s in DELEGATION_SCOPES[provider])


def parse_iso(value) -> datetime | None:
    """An ISO 8601 instant (Z or an offset; Graph's 7-digit fractions
    trimmed to 6), UTC when naive; None when absent or unparseable."""
    if not value:
        return None
    s = str(value).strip().replace("Z", "+00:00")
    m = re.match(r"^(.*?\.\d{6})\d+(.*)$", s)
    if m:
        s = m.group(1) + m.group(2)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def iso_ms(epoch: float) -> str:
    """`epoch` in the worker's timestamp shape (Date.toISOString, ms), for a
    text comparison against audit_log.created_at and delegations.*_at: a
    seconds-only bound would sort after "…:03.456Z" in the same second."""
    return datetime.fromtimestamp(int(epoch), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _same_instant(a, b) -> bool:
    da, db = parse_iso(a), parse_iso(b)
    return da is not None and db is not None and da == db


def snapshot_title_problem(snapshot: dict | None, title: str, visible: bool, start: str) -> str | None:
    """Decision 37 on a plan's render_snapshot, slot-matched: the private
    event's title shown at its own `start` (visible), or nowhere, with a
    "Busy" entry at that start standing for it (a Busy anywhere else proves
    nothing about this event)."""
    entries: list[dict] = []
    for day in (snapshot or {}).get("days") or []:
        for side in ("before", "after"):
            entries += [e for e in day.get(side) or [] if isinstance(e, dict)]
    titles = [str(e.get("title")) for e in entries]
    trigger = (snapshot or {}).get("trigger")
    # A string trigger ("api", "monday-cron") carries no title.
    trig = trigger.get("inviteTitle") if isinstance(trigger, dict) else None
    if trig:
        titles.append(str(trig))
    at = [e for e in entries if _same_instant(e.get("start"), start)]
    there = [str(e.get("title")) for e in at]
    if visible:
        if any(e.get("title") == title for e in at):
            return None
        return f"private title {title!r} not shown at {start} in the render (there: {there}; all: {titles})"
    if title in titles:
        return f"private title {title!r} leaked into the render"
    if "Busy" not in there:
        return (f"no 'Busy' entry at {start} in the render (there: {there}; all: {titles}): can't tell the "
                f"private event was redacted")
    return None


def task_ids(body: dict) -> set[str]:
    """Ids from a GET /v1/tasks body ({"tasks": [...]})."""
    return {t["id"] for t in (body or {}).get("tasks") or [] if isinstance(t, dict) and "id" in t}


def expected_issuer_origin(scheduler_url: str, wrangler_env: str | None = None) -> str | None:
    """The origin the target stamps on its events (regression-smoke's
    _expected_issuer_origin): the URL's own origin, or None for a
    *.workers.dev URL (its issuer is a custom domain; check skipped)."""
    u = httpx.URL(scheduler_url)
    if u.host.endswith(".workers.dev"):
        return None
    return f"{u.scheme}://{u.host}" + (f":{u.port}" if u.port else "")


def _private_props(ev: dict) -> dict:
    return ((ev.get("extendedProperties") or {}).get("private")) or {}


def chunk_events_for_task(events: list[dict], task_id: str) -> list[dict]:
    out = []
    for ev in events:
        cid = _private_props(ev).get("scheduler_chunk_id")
        if isinstance(cid, str) and cid.split("#", 1)[0] == task_id:
            out.append(ev)
    return out


def stamp_problem(ev: dict, origin: str | None) -> str | None:
    stamp = _private_props(ev).get("optical_deployment")
    if origin is None:
        return None
    if stamp is None:
        return f"chunk event {ev.get('id')!r} has no optical_deployment stamp"
    if stamp != origin:
        return f"chunk event {ev.get('id')!r} optical_deployment {stamp!r}, expected {origin!r}"
    return None


def chunk_actor_problem(ev: dict, delegate: str, principal_names: Iterable[str]) -> str | None:
    """Google: a chunk the delegate's act-as commit wrote on the principal's
    calendar was created by the delegate and is organised by the calendar
    (the principal)."""
    creator = _norm((ev.get("creator") or {}).get("email"))
    organizer = _norm((ev.get("organizer") or {}).get("email"))
    if creator != _norm(delegate):
        return f"chunk event {ev.get('id')!r} creator is {creator!r}, expected the delegate {_norm(delegate)!r}"
    names = {_norm(n) for n in principal_names}
    if organizer not in names:
        return f"chunk event {ev.get('id')!r} organizer is {organizer!r}, expected B ({sorted(names)})"
    return None


# -- push channel (worker/src/webhooks/callback-url.ts) ------------------------


WEBHOOK_PATHS = {"google": "/v1/webhook/google-calendar", "microsoft": "/v1/webhook/microsoft-calendar"}
NUDGE_AFTER_S = 60.0


def expected_callback(scheduler_url: str, provider: str) -> tuple[str | None, str]:
    """(origin, path) of the webhook a channel on this deployment calls back:
    `${OAUTH_ISSUER}/v1/webhook/<provider>-calendar`. The origin is None on a
    *.workers.dev URL (its issuer is a custom domain): the path still holds."""
    return expected_issuer_origin(scheduler_url), WEBHOOK_PATHS[provider]


def channel_armed_problem(row: dict, expected: tuple[str | None, str], now: float,
                          provider: str = "google") -> str | None:
    """calendar_sync(B) carries a live push channel to this deployment:
    channel_id set, channel_expires_at in the future, channel_callback_url
    the provider's webhook here. Microsoft without a channel is poll mode
    (Graph refused the subscription, decision 27): not a failure, the caller
    names it (channel_outcome). Google never falls back to polling."""
    origin, path = expected
    if not row.get("b_channel_id"):
        if provider == "microsoft":
            return None
        return ("calendar_sync(B).channel_id is NULL: no push channel armed on B's calendar (Google never "
                "falls back to polling, so only the */5 pass would notice changes)")
    exp = parse_iso(row.get("b_channel_expires"))
    if exp is None:
        return f"calendar_sync(B).channel_expires_at is {row.get('b_channel_expires')!r}, expected a timestamp"
    if exp.timestamp() <= now:
        return f"calendar_sync(B) channel expired at {row.get('b_channel_expires')}"
    cb = row.get("b_callback") or ""
    want = (origin or "") + path
    if (origin is not None and cb != want) or (origin is None and not cb.endswith(path)):
        return f"calendar_sync(B).channel_callback_url is {cb!r}, expected {want!r}"
    return None


def channel_outcome(row: dict) -> str:
    """'push' (a channel is armed) or 'poll_fallback' (none: Microsoft's
    named outcome when Graph refuses the subscription)."""
    return "push" if row.get("b_channel_id") else "poll_fallback"


def push_nudge_note(provider: str, nudged: bool) -> str | None:
    """D3 on Google: an observation when the replan came only after the
    harness nudged the event. Not a failure: D1 asserted a live channel (so
    the */5 pass never covers B), a dead one fails at the timeout, and a
    healthy push plus the DO's debounce and a solve can outlast the
    nudge."""
    if provider == "google" and nudged:
        return (f"D3 replan arrived only after the {NUDGE_AFTER_S:.0f}s nudge: a slow push, or the nudge's own "
                f"(if this repeats, check calendar_sync(B) and leftover channels, --stop-channels)")
    return None


def released_problem(s: dict) -> str | None:
    """delegations/channel-release.ts: a delegate whose access is gone no
    longer carries the principal's transport: B's row has no channel, no
    credential_subject and no sync token."""
    if s.get("b_channel_id"):
        return f"calendar_sync(B).channel_id is still {s.get('b_channel_id')!r} after the access was lost"
    if s.get("b_sync_credential") is not None:
        return f"calendar_sync(B).credential_subject is still {s.get('b_sync_credential')!r}, expected NULL"
    if int(s.get("b_has_sync_token") or 0):
        return "calendar_sync(B).next_sync_token is still set, expected NULL"
    return None


def old_channel_problem(still_live: bool, channel_id: str) -> str | None:
    """The harness's own stop of a channel the worker should already have
    stopped: True = the provider still had it live."""
    if still_live:
        return (f"the old channel {channel_id!r} was still live at the provider: the worker forgot it without "
                f"stopping it (the harness's stop has now stopped it)")
    return None


# -- D1 rows: the pair's lifecycle and the audit trail -------------------------


BOOTSTRAP_ROLE = {"google": "writer", "microsoft": "write"}
# Whether bootstrap seeds users(B).home_tz: discovery stores the verify's
# timeZone (discover.ts safeZone), which Google reads off the calendar list
# entry and Microsoft's verify reports as null (pinned by the tests).
BOOTSTRAP_HOME_TZ = {"google": True, "microsoft": False}


def bootstrap_problem(s: dict, provider: str) -> str | None:
    """What a first act-as bootstrap writes beyond the pair: the role it
    verified (Google "writer" from the ACL rule; Microsoft "write", since a
    never-signed-in principal never reads write_private, decision 37), and
    the principal's users row active with home_tz seeded from the calendar."""
    want = BOOTSTRAP_ROLE[provider]
    if s.get("pair_role") != want:
        return f"delegations.access_role is {s.get('pair_role')!r}, expected {want!r}"
    if int(s.get("b_active") or 0) != 1:
        return f"users(B).is_active is {s.get('b_active')!r}, expected 1"
    if BOOTSTRAP_HOME_TZ[provider] and not s.get("b_home_tz"):
        return f"users(B).home_tz is {s.get('b_home_tz')!r}, expected the calendar's zone"
    if not BOOTSTRAP_HOME_TZ[provider] and s.get("b_home_tz") is not None:
        return (f"users(B).home_tz is {s.get('b_home_tz')!r}, expected NULL (Microsoft's verify reports no zone: "
                f"if the worker now seeds one, update BOOTSTRAP_HOME_TZ)")
    return None


def lost_state_problem(s: dict) -> str | None:
    if s.get("pair_status") != "access_lost":
        return f"delegations.status is {s.get('pair_status')!r}, expected 'access_lost'"
    if not s.get("pair_lost_at"):
        return "delegations.lost_at is NULL on an access_lost pair"
    return None


def reactivated_state_problem(s: dict, since_iso: str) -> str | None:
    if s.get("pair_status") != "active":
        return f"delegations.status is {s.get('pair_status')!r}, expected 'active' after the reshare"
    if s.get("pair_lost_at"):
        return f"delegations.lost_at is still {s.get('pair_lost_at')!r} after the reactivation"
    verified, since = parse_iso(s.get("pair_verified_at")), parse_iso(since_iso)
    if verified is None or since is None or verified < since:
        return f"delegations.verified_at is {s.get('pair_verified_at')!r}, expected at or after {since_iso}"
    return None


def audit_rows_sql(owner: str, actor: str, action: str, since_iso: str, after: str | None = None) -> str:
    """audit_log rows (subject = owner, actor, action) since `since_iso`,
    counted per table_name. Read-only. With `after`, the window starts no
    earlier than the pair's latest `after` row: a reactivation is counted
    only after the loss it ends, a loss only after the reactivation before
    it. A step backdates `since` a few seconds for clock skew, which reaches
    over the previous step's transition when the steps run seconds apart."""
    who = f"subject = {sql_str(owner)} AND actor = {sql_str(actor)}"
    since = sql_str(since_iso)
    if after is not None:
        since = (f"MAX({since}, COALESCE((SELECT MAX(created_at) FROM audit_log WHERE {who} "
                 f"AND action = {sql_str(after)}), ''))")
    return (f"SELECT table_name, COUNT(*) AS n FROM audit_log WHERE {who} "
            f"AND action = {sql_str(action)} AND created_at >= {since} "
            f"GROUP BY table_name")


def audit_problem(rows: list[dict], want: dict[str, int], what: str) -> str | None:
    got = {r.get("table_name"): int(r.get("n") or 0) for r in rows}
    return None if got == want else f"{what} audit rows are {got}, expected {want}"


# The act-as writes D2 makes, by operationId: the task, the resolve, the
# commit (202 under agent-confirm, audited by the gate) and the emailed
# link's accept (audited by accept.ts's capability branch).
EXPECTED_ACTED_FOR = {"createTask": 1, "resolve": 1, "commit": 1, "acceptPlan": 1}


def acted_for_problem(rows: list[dict]) -> str | None:
    return audit_problem(rows, EXPECTED_ACTED_FOR, "acted_for (subject B, actor A) since D2 began")


def d2_db_problem(plan_rows: list[dict], b_subject: str | None, acted_rows: list[dict]) -> str | None:
    if not plan_rows or plan_rows[0].get("subject") != b_subject or not plan_rows[0].get("committed_at"):
        return f"proposed_plans row: {plan_rows}, expected subject B and committed"
    return acted_for_problem(acted_rows)


def purge_problem(row: dict) -> str | None:
    """P1: offboarding B and purging its deactivated row leaves no trace a
    first act-as could mistake for a signed-in principal."""
    for col, what in (("users", "users"), ("tokens", "identity_tokens"), ("sync", "calendar_sync")):
        if int(row.get(col) or 0):
            return f"B's {what} row is still there after the offboard and purge: B is not a never-signed-in principal"
    return None


def teardown_residue(pairs: int, sharing: str | None, sync_rows: int, a_active, tasks: int) -> list[str]:
    """What teardown left behind, re-read after it ran (empty = clean)."""
    out = []
    if pairs:
        out.append(f"{pairs} delegations row(s) of the cast")
    if sharing:
        out.append(sharing)
    if sync_rows:
        out.append(f"{sync_rows} calendar_sync row(s) of B still carried by A's credential")
    if a_active is None or int(a_active) != 1:
        out.append(f"users(A).is_active is {a_active!r}, expected 1")
    if tasks:
        out.append(f"{tasks} harness tasks of A or B")
    return out


def msa_expectation(scopes: str | None) -> tuple[int, str]:
    """M.MSA: what an act-as naming B answers for the MSA. Without the
    delegation scopes on its stored grant, discovery refuses before any
    provider call (403 reconsent_required); with them, the live verify finds
    no access to B's calendar (403 not_authorised_for_owner)."""
    if has_delegation_scopes("microsoft", scopes):
        return 403, "not_authorised_for_owner"
    return 403, "reconsent_required"


# -- mail ---------------------------------------------------------------------


def _addr_of(value: str) -> str:
    m = re.search(r"<([^>]+)>", value or "")
    return _norm(m.group(1) if m else value)


def _b64url(data: str) -> str:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode("utf-8", errors="replace")


def gmail_fields(msg: dict) -> dict:
    """A Gmail users.messages.get (format=full) as {id, from, to, subject, text}."""
    payload = msg.get("payload") or {}
    hdrs = {h.get("name", "").lower(): h.get("value", "") for h in payload.get("headers") or []}
    texts: list[str] = []

    def walk(part: dict) -> None:
        data = (part.get("body") or {}).get("data")
        if data and str(part.get("mimeType", "")).startswith("text/"):
            texts.append(_b64url(data))
        for p in part.get("parts") or []:
            walk(p)

    walk(payload)
    return {
        "id": msg.get("id"), "from": _addr_of(hdrs.get("from", "")),
        "to": [_addr_of(x) for x in hdrs.get("to", "").split(",") if x.strip()],
        "subject": hdrs.get("subject", ""), "text": "\n".join(texts),
    }


def graph_fields(msg: dict) -> dict:
    """A Graph message resource as {id, from, to, subject, text}."""
    return {
        "id": msg.get("id"),
        "from": _norm(((msg.get("from") or {}).get("emailAddress") or {}).get("address")),
        "to": [_norm((r.get("emailAddress") or {}).get("address")) for r in msg.get("toRecipients") or []],
        "subject": msg.get("subject") or "", "text": (msg.get("body") or {}).get("content") or "",
    }


def delegated_mail_problem(msg: dict, principal: str | list[str], delegate: str, mail_route: str | None,
                           provider: str = "google", principal_mailbox: str | None = None) -> str | None:
    """Mail for the principal through the delegate's credential (§4.7): From
    the principal's mailbox (the pair's calendar target) on the 'principal'
    route (Google only once probed so; Microsoft unless 'delegate'), else
    From the delegate; always the footer naming both (their notification
    addresses). `principal` may be every name B goes by: the footer names
    their notification address, which for a never-signed-in Microsoft
    principal keyed on the UPN is the anchored mailbox, not the subject."""
    names = [principal] if isinstance(principal, str) else list(principal)
    text = html.unescape(msg.get("text") or "").lower()
    footers = [FOOTER_TEMPLATE.format(principal=_norm(n), delegate=_norm(delegate)) for n in names]
    if not any(f.lower() in text for f in footers):
        return f"footer {' or '.join(repr(f) for f in footers)} missing from the mail"
    as_principal = mail_route == "principal" or (provider == "microsoft" and mail_route != "delegate")
    want = (principal_mailbox or names[0]) if as_principal else delegate
    if _norm(msg.get("from")) != _norm(want):
        return f"From is {msg.get('from')!r}, expected {_norm(want)!r} (mail_route {mail_route!r})"
    return None


def notice_delegates(text: str) -> list[str]:
    """The "- address" list lines of a notice, from its text or HTML part
    (lifecycleMailHtml joins them with <br> in one paragraph), in order,
    each once."""
    body = re.sub(r"(?i)<br\s*/?>|</?p[^>]*>", "\n", html.unescape(text or ""))
    found = re.findall(r"(?m)^\s*-\s+([^\s<>]+@[^\s<>]+)\s*$", body)
    return list(dict.fromkeys(_norm(x) for x in found))


def sign_in_notice_problem(msgs: list[dict], principal: list[str], delegate: str) -> str | None:
    """D5: B's sign-in mailed B, from B's own mailbox, the "who can act for
    you" notice listing exactly the delegate (lifecycle-templates.ts
    delegationSignInNoticeEmail). `msgs` are B's sent mail (gmail_fields /
    graph_fields shape); `principal` every address B goes by."""
    names = {_norm(n) for n in principal}
    notices = [m for m in msgs if (m.get("subject") or "").strip() == SIGN_IN_NOTICE_SUBJECT]
    if not notices:
        return f"no {SIGN_IN_NOTICE_SUBJECT!r} mail in B's mailbox"
    to_b = [m for m in notices if names & {_norm(t) for t in m.get("to") or []}]
    if not to_b:
        return f"the {SIGN_IN_NOTICE_SUBJECT!r} mail went to {notices[0].get('to')}, not B ({sorted(names)})"
    from_b = [m for m in to_b if _norm(m.get("from")) in names]
    if not from_b:
        return f"the {SIGN_IN_NOTICE_SUBJECT!r} mail is From {to_b[0].get('from')!r}, not B's own mailbox"
    lists = [notice_delegates(m.get("text") or "") for m in from_b]
    if [_norm(delegate)] not in lists:
        return f"the {SIGN_IN_NOTICE_SUBJECT!r} mail lists {lists[0]}, expected exactly [{_norm(delegate)!r}]"
    return None


# lifecycle-templates.ts subjects (pinned by bin/test_delegation_smoke.py).
DISCOVERED_NOTICE_SUBJECT = "An assistant can now act for you in Optical"
LOST_TO_PRINCIPAL_SUBJECT = "An assistant can no longer act for you in Optical"
LOST_TO_DELEGATE_SUBJECT = "You can no longer act for someone in Optical"
DELEGATE_OFFBOARDED_SUBJECT = "An assistant no longer uses Optical"


def notices_to(msgs: list[dict], subject: str, to_names: Iterable[str]) -> list[dict]:
    names = {_norm(n) for n in to_names}
    return [m for m in msgs
            if (m.get("subject") or "").strip() == subject and names & {_norm(t) for t in m.get("to") or []}]


def notice_problem(msgs: list[dict], subject: str, to_names: Iterable[str],
                   from_names: Iterable[str] | None = None) -> str | None:
    """A `subject` notice To one of `to_names` (and, given `from_names`, From
    one of them) among `msgs` (gmail_fields / graph_fields shape)."""
    to_names = list(to_names)
    found = notices_to(msgs, subject, to_names)
    if not found:
        return f"no {subject!r} mail to {sorted({_norm(n) for n in to_names})}"
    if from_names is not None:
        froms = {_norm(n) for n in from_names}
        if not any(_norm(m.get("from")) in froms for m in found):
            return f"the {subject!r} mail is From {found[0].get('from')!r}, expected one of {sorted(froms)}"
    return None


def discovered_notice_route(provider: str, route_now: str | None) -> str | None:
    """The mail route the discovered notice went out on. Google: the pair is
    created by the very request that sends it, so the route was unprobed
    (From the delegate) whatever a later listing probe stored. Microsoft:
    the first send probes it, so the stored route is that send's."""
    return None if provider == "google" else route_now


def replan_subject_for(title: str, plan_hash: str) -> str:
    """worker/src/diff/gmail-diff-renderer.ts subjectFor, webhook trigger."""
    return f'Scheduler: replan for invite "{title}" ({plan_hash[:7]})'


def mail_title_problem(msg: dict, title: str, visible: bool) -> str | None:
    """Decision 37 in a replan mail sent through the delegate's credential:
    the private event's title in it (private access) or not, a "Busy"
    standing for it."""
    text = html.unescape(msg.get("text") or "")
    if visible:
        return None if title in text else f"private title {title!r} missing from the replan mail"
    if title in text:
        return f"private title {title!r} leaked into the replan mail"
    if "Busy" not in text:
        return "no 'Busy' in the replan mail: can't tell the private event was redacted"
    return None


INVALID_LINK_COPY = "This link is invalid or has expired. Use the button in your most recent email."


def dead_link_problem(status: int, page: str) -> str | None:
    """accept.ts's GET page for an act-as link whose pair is not active:
    400 with the invalid-link copy."""
    if status != 400:
        return f"act-as accept link still answers {status} with the access lost, expected 400"
    if INVALID_LINK_COPY not in html.unescape(page or ""):
        return "act-as accept link answered 400 without the invalid-link copy"
    return None


_ACCEPT_URL_RE = r"https?://[^\s\"'<>]+/v1/plans/{hash}/accept\?t=[^\s\"'<>]+"


def find_accept_url(text: str, plan_hash: str, environ: dict | None = None) -> str | None:
    """The plan's accept link in a mail: https on a live target; under
    SMOKE_TARGET=local also the local worker's plain-http loopback origin
    (its OAUTH_ISSUER). Plain http off loopback is never a link."""
    local = _smoke_lib.is_local_target(environ)
    for m in re.finditer(_ACCEPT_URL_RE.format(hash=re.escape(plan_hash)), html.unescape(text or "")):
        url = m.group(0)
        if url.startswith("https://") or (local and _smoke_lib.is_loopback_host(urlsplit(url).hostname)):
            return url
    return None


def accept_page_problem(status: int, page: str, owner: str | list[str]) -> str | None:
    """The act-as accept page names the owner (any of their addresses)."""
    owners = [owner] if isinstance(owner, str) else list(owner)
    if status != 200:
        return f"accept page answered {status}"
    if not any(ACCEPT_PAGE_OWNER.format(owner=html.escape(_norm(o))).lower() in page.lower() for o in owners):
        return f"accept page never names the owner {owners!r}"
    return None


# =============================================================================
# D1 state
# =============================================================================


STATE_KEYS = (
    "pair_rows", "pair_status", "pair_role", "pair_anchor", "pair_mail_route", "actor_rows",
    "b_users", "b_active", "b_done_color", "b_sync_credential", "b_channel_id", "b_callback",
    "b_plans", "b_provider_subject",
    "b_channel_expires", "b_resource_id", "b_has_sync_token", "pair_lost_at", "pair_verified_at", "b_home_tz",
)


def state_sql(a: str, b: str) -> str:
    """One row of scalars about the pair (owner b, delegate a). Read-only."""
    sa, sb = sql_str(a), sql_str(b)
    pair = f"FROM delegations WHERE owner_subject = {sb} AND delegate_subject = {sa}"
    sync = f"FROM calendar_sync WHERE owner_subject = {sb}"
    cols = [
        f"(SELECT COUNT(*) {pair}) AS pair_rows",
        f"(SELECT status {pair}) AS pair_status",
        f"(SELECT access_role {pair}) AS pair_role",
        f"(SELECT principal_anchor {pair}) AS pair_anchor",
        f"(SELECT mail_route {pair}) AS pair_mail_route",
        f"(SELECT COUNT(*) FROM delegations WHERE delegate_subject = {sa} OR owner_subject = {sa}) AS actor_rows",
        f"(SELECT COUNT(*) FROM users WHERE subject = {sb}) AS b_users",
        f"(SELECT is_active FROM users WHERE subject = {sb}) AS b_active",
        f"(SELECT done_color_id FROM users WHERE subject = {sb}) AS b_done_color",
        f"(SELECT credential_subject {sync}) AS b_sync_credential",
        f"(SELECT channel_id {sync}) AS b_channel_id",
        f"(SELECT channel_callback_url {sync}) AS b_callback",
        f"(SELECT COUNT(*) FROM proposed_plans WHERE subject = {sb}) AS b_plans",
        f"(SELECT provider_subject FROM identity_tokens WHERE account_email = {sb}) AS b_provider_subject",
        f"(SELECT channel_expires_at {sync}) AS b_channel_expires",
        f"(SELECT channel_resource_id {sync}) AS b_resource_id",
        # Only whether the sync cursor is set: never its value in a log.
        f"(SELECT next_sync_token IS NOT NULL {sync}) AS b_has_sync_token",
        f"(SELECT lost_at {pair}) AS pair_lost_at",
        f"(SELECT verified_at {pair}) AS pair_verified_at",
        f"(SELECT home_tz FROM users WHERE subject = {sb}) AS b_home_tz",
    ]
    return "SELECT " + ",\n       ".join(cols)


# =============================================================================
# Provider helpers the shared clients don't have
# =============================================================================


class GoogleCalendarList(_smoke_lib.TokenAuthedClient):
    """A's own calendar list (calendar.calendarlist) and ACL role updates on a
    calendar (calendar.acls), with a raw token from the scheduler."""

    # The shared client's base, so SMOKE_TARGET=local points it at the fake.
    BASE = _smoke_lib.CalendarClient.BASE

    def __init__(self, scheduler: SchedulerClient):
        self._scheduler = scheduler
        self._token = None
        self._client = _smoke_lib.provider_http_client()

    def remove(self, calendar_id: str) -> int:
        return self._authed("DELETE", f"{self.BASE}/users/me/calendarList/{calendar_id}").status_code

    def present(self, calendar_id: str) -> bool:
        return self._authed("GET", f"{self.BASE}/users/me/calendarList/{calendar_id}").status_code == 200

    def set_acl_role(self, calendar_id: str, grantee: str, role: str) -> httpx.Response:
        """acl.update (not insert: an insert over an existing rule answers 409,
        which insert_acl reads as success without changing the role)."""
        return self._authed("PUT", f"{self.BASE}/calendars/{calendar_id}/acl/user:{grantee}",
                            json={"role": role, "scope": {"type": "user", "value": grantee}})

    def grant_role(self, calendar_id: str, grantee: str, role: str) -> httpx.Response:
        """Give `grantee` exactly `role`: acl.update, or acl.insert where no
        rule exists yet (update answers 404). Never insert_acl's "409 of any
        role is success": the caller checks the role in the answer."""
        r = self.set_acl_role(calendar_id, grantee, role)
        if r.status_code != 404:
            return r
        return self._authed("POST", f"{self.BASE}/calendars/{calendar_id}/acl",
                            json={"role": role, "scope": {"type": "user", "value": grantee}})

    def acl_rule(self, calendar_id: str, grantee: str) -> httpx.Response:
        """acl.get for `grantee`'s rule (404 when there is none)."""
        return self._authed("GET", f"{self.BASE}/calendars/{calendar_id}/acl/user:{grantee}")

    def remove_rule(self, calendar_id: str, grantee: str) -> httpx.Response:
        return self._authed("DELETE", f"{self.BASE}/calendars/{calendar_id}/acl/user:{grantee}")

    def close(self) -> None:
        self._client.close()


class GraphInbox(_smoke_lib.TokenAuthedClient):
    """Messages in the token holder's Graph inbox since a time (Mail.Read),
    for a bounce. Sent Items go through _smoke_lib.GraphMailClient."""

    def __init__(self, scheduler: SchedulerClient):
        self._scheduler = scheduler
        self._token = None
        self._client = _smoke_lib.provider_http_client()

    def since(self, epoch: int) -> list[dict]:
        iso = datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        r = self._authed("GET", f"{_smoke_lib.GRAPH_BASE}/me/mailFolders/inbox/messages", params={
            "$filter": f"receivedDateTime ge {iso}", "$orderby": "receivedDateTime desc",
            "$select": "id,subject,from,toRecipients,body", "$top": "50"})
        if r.status_code == 403:
            raise _smoke_lib.MailScopeError(f"Mail.Read missing: {r.text[:200]!r}")
        r.raise_for_status()
        return r.json().get("value") or []

    def close(self) -> None:
        self._client.close()


def sent_mail_since(sched: SchedulerClient, provider: str, epoch: int) -> list[dict]:
    """The token holder's sent mail since `epoch`, normalised (gmail_fields /
    graph_fields). Raises MailScopeError when the read scope is missing."""
    if provider == "microsoft":
        g = _smoke_lib.GraphMailClient(sched)
        try:
            return [graph_fields(m) for m in g.list_sent_since(epoch)]
        finally:
            g.close()
    gm = _smoke_lib.GmailClient(sched)
    try:
        stubs = gm.list_messages(f"in:sent after:{epoch}")[:25]
        return [gmail_fields(gm.get_message(s["id"])) for s in stubs]
    finally:
        gm.close()


# =============================================================================
# The ladder
# =============================================================================


# (label, one-line description, method, providers)
_LADDER: tuple[tuple[str, str, str, tuple[str, ...]], ...] = (
    ("P0", "flag on (A's listActAs 200), no leftover pair", "p0", ("google", "microsoft")),
    ("P1", "B shares its calendar with A; offboard B; purge B's deactivated users row", "p1", ("google", "microsoft")),
    ("D1", "not listed before; reconsent_required without scopes; first header bootstraps", "d1_step", ("google", "microsoft")),
    ("M.UPN", "naming B by UPN reaches the same owner", "m_upn", ("microsoft",)),
    ("D2", "act as B: task, resolve, commit; chunk on B's calendar, stamped; audit acted_for", "d2", ("google", "microsoft")),
    ("D2.MAIL", "agent-confirm: confirm mail to A names B; accept page names B", "d2_mail_step", ("google", "microsoft")),
    ("D3", "conflict on B's calendar -> DO replans B's week", "d3", ("google", "microsoft")),
    ("D3.MAIL", "replan mail to B through A: From per mail_route + footer", "d3_mail", ("google", "microsoft")),
    ("P37", "decision 37: Google title shown with private access, Busy without; Microsoft never-signed-in "
            "principal reads Busy", "p37", ("google", "microsoft")),
    ("CH.REL", "B unshares while A carries B's transport: access_lost through the calendar denial, A's channel "
               "stopped and forgotten; reshare reactivates", "ch_rel", ("google", "microsoft")),
    ("M.SOB", "Send-on-Behalf removed: next mail stamps mail_route 'delegate' (or bounces); "
              "opt-in DELEGATION_SMOKE_SOB=1", "m_sob", ("microsoft",)),
    ("D4", "no header -> 400 owner_required; own address works; A/B data disjoint", "d4", ("google", "microsoft")),
    ("D5", "B signs in: no second user, credential_subject NULL, new channel, pair active, notice mailed; "
           "Microsoft: write_private and the P37 title visible", "d5", ("google", "microsoft")),
    ("M.MSA", "an MSA (MS_MSA_*) signed in with the flag on (decision 35)", "m_msa", ("microsoft",)),
    ("D6", "unshare -> act_as_unavailable{access_lost}; reshare -> reactivates", "d6", ("google", "microsoft")),
    ("D6.LINK", "agent-confirm: act-as accept link dead while access is lost", "d6_link_step", ("google", "microsoft")),
    ("D7", "A drops B's calendar from its list -> access_lost; header re-inserts", "d7", ("google",)),
    ("D8", "offboard A: no delegations row left; B's tasks intact", "d8", ("google", "microsoft")),
)


def ladder(provider: str, smoke: "DelegationSmoke | None" = None) -> list[Step]:
    out = []
    for label, desc, method, providers in _LADDER:
        if provider not in providers:
            continue
        fn = getattr(smoke, method) if smoke is not None else (lambda: None)
        out.append(Step(label, desc, fn))
    return out


def install_termination_handler() -> None:
    """SIGTERM raises KeyboardInterrupt, so main's finally: (teardown) runs.
    Ctrl-C under `op run` reaches the script as SIGTERM, and Python's default
    SIGTERM exits without running finally: blocks: an interrupted Microsoft
    run left its pair, B's task and B's sync row behind (2026-11-03)."""
    def _interrupt(signum, frame):
        raise KeyboardInterrupt(f"signal {signum}")
    signal.signal(signal.SIGTERM, _interrupt)


def stop_google_channel(cal, channel_id: str, resource_id: str) -> bool:
    """Google channels.stop with the client's token (the token that armed the
    channel). True when stopped, False when Google no longer knows it (404);
    anything else raises."""
    r = cal._authed("POST", f"{CalendarClient.BASE}/channels/stop",
                    json={"id": channel_id, "resourceId": resource_id})
    if r.status_code == 404:
        return False
    r.raise_for_status()
    return True


def stop_graph_subscription(cal, subscription_id: str) -> bool:
    """Graph DELETE /subscriptions/{id} with the client's token (the token that
    created the subscription). True when deleted, False when Graph no longer
    knows it (404/410); anything else raises. Microsoft keeps the subscription
    id in calendar_sync.channel_id and leaves the resource id empty."""
    r = cal._authed("DELETE", f"{_smoke_lib.GRAPH_BASE}/subscriptions/{quote(subscription_id, safe='')}")
    if r.status_code in (404, 410):
        return False
    r.raise_for_status()
    return True


GRAPH_PERMISSIONS = f"{_smoke_lib.GRAPH_BASE}/me/calendar/calendarPermissions"
# The delegate states the harness ensures: "private" ticks Outlook's
# "Delegate can see my private items", "no_private" leaves it unticked.
GRAPH_DELEGATE_ROLES = {"private": "delegateWithPrivateEventAccess", "no_private": "delegateWithoutPrivateEventAccess"}
DELEGATE_STATES = (*GRAPH_DELEGATE_ROLES, "absent")


def _graph_refusal(what: str, r: httpx.Response) -> str:
    """`what` answered <status> <Graph error code>: <message>."""
    err = safe_json_body(r).get("error")
    err = err if isinstance(err, dict) else {}
    return (f"{what} answered {r.status_code} {err.get('code') or '(no error code)'}: "
            f"{str(err.get('message') or r.text)[:200]}")


def _graph_call(cal, what: str, method: str, url: str, ok: tuple[int, ...] = (200, 201, 204),
                **kw) -> httpx.Response:
    r = cal._authed(method, url, **kw)
    if r.status_code not in ok:
        raise AssertionError(_graph_refusal(f"{method} {what}", r))
    return r


def _create_graph_delegate(cal, delegate: str, role: str) -> None:
    """POST a calendarPermission for `delegate` with the delegate `role`. If
    Graph refuses the delegate role on create (400; its docs don't say a
    create may carry one), create a plain "write" entry and PATCH it to the
    delegate role."""
    def body(r: str) -> dict:
        return {"emailAddress": {"address": delegate, "name": delegate}, "isInsideOrganization": True,
                "isRemovable": True, "role": r}

    r = cal._authed("POST", GRAPH_PERMISSIONS, json=body(role))
    if r.status_code in (200, 201):
        return
    first = _graph_refusal(f"POST calendarPermissions (role {role})", r)
    if r.status_code != 400:
        raise AssertionError(first)
    r = cal._authed("POST", GRAPH_PERMISSIONS, json=body("write"))
    if r.status_code not in (200, 201):
        raise AssertionError(f"{first}; the fallback {_graph_refusal('POST calendarPermissions (role write)', r)}")
    created = safe_json_body(r)
    allowed = created.get("allowedRoles")
    if allowed is not None and role not in allowed:
        raise AssertionError(f"{first}; the fallback 'write' entry for {delegate} offers no delegate role "
                             f"(allowed {allowed!r}), so Graph can't make A a delegate here")
    pid = created.get("id")
    if not pid:
        raise AssertionError(f"{first}; the fallback 'write' entry for {delegate} came back with no id, "
                             f"so it can't be made a delegate (teardown removes it)")
    _graph_call(cal, "calendarPermissions (fallback write -> delegate)", "PATCH",
                f"{GRAPH_PERMISSIONS}/{quote(pid, safe='')}", json={"role": role})


def ensure_graph_delegate(cal, delegate: str, state: str) -> str:
    """Make `delegate`'s entry in the token holder's own calendar permissions
    match `state` ("private", "no_private" or "absent"), changing only what
    differs; returns what it did: "unchanged", "created", "patched" or
    "deleted". Only the owner may manage these (Graph calendarPermission,
    Calendars.ReadWrite), so `cal` is B's own client, rooted at /me. An entry
    for `delegate` that offers no delegate roles (a plain share) is deleted
    and recreated as a delegate. Replaces the Outlook delegate dialog, which
    proved unreliable (ms, 2026-11-04). Any refusal raises AssertionError
    naming the call, the HTTP status and Graph's error code."""
    if state not in DELEGATE_STATES:
        raise ValueError(f"unknown delegate state {state!r}; expected one of {DELEGATE_STATES}")
    r = _graph_call(cal, "calendarPermissions", "GET", GRAPH_PERMISSIONS, ok=(200,))
    perm = next((p for p in safe_json_body(r).get("value") or []
                 if _norm((p.get("emailAddress") or {}).get("address")) == _norm(delegate)), None)

    def url(p: dict) -> str:
        return f"{GRAPH_PERMISSIONS}/{quote(p['id'], safe='')}"

    if state == "absent":
        if perm is None:
            return "unchanged"
        _graph_call(cal, "calendarPermissions", "DELETE", url(perm), ok=(200, 204, 404))
        return "deleted"
    role = GRAPH_DELEGATE_ROLES[state]
    if perm is not None and role not in (perm.get("allowedRoles") or []):
        _graph_call(cal, "calendarPermissions (a plain share, replaced by a delegate)", "DELETE", url(perm),
                    ok=(200, 204, 404))
        perm = None
    if perm is None:
        _create_graph_delegate(cal, delegate, role)
        return "created"
    if perm.get("role") == role:
        return "unchanged"
    _graph_call(cal, "calendarPermissions", "PATCH", url(perm), json={"role": role})
    return "patched"


# Words in the subject of a provider's sharing or delegate invitation.
_INVITE_WORDS = ("shar", "delegate", "invit")


def sharing_invites(msgs: list[dict], owner_names: Iterable[str]) -> list[str]:
    """Subjects of the Graph inbox messages that look like the calendar
    owner's sharing or delegate invitation: from one of the owner's
    addresses, or a subject about sharing, delegates or an invitation.
    Optical's own mail (a subject naming Optical, or a "Confirm:" link) never
    counts, even when it went out from the owner's mailbox."""
    names = {_norm(n) for n in owner_names if n}
    out = []
    for m in msgs:
        subject = m.get("subject") or ""
        low = subject.lower()
        if "optical" in low or low.startswith("confirm:"):
            continue
        sender = _norm(((m.get("from") or {}).get("emailAddress") or {}).get("address"))
        if sender in names or any(w in low for w in _INVITE_WORDS):
            out.append(subject)
    return out


def local_slot(day: date, hour: int, tz: str) -> tuple[str, str]:
    """[hour:00, hour+1:00) of `day` wall-clock in `tz`, as UTC ISO strings."""
    start = datetime.combine(day, datetime.min.time(), tzinfo=ZoneInfo(tz)).replace(hour=hour)
    start = start.astimezone(timezone.utc)
    return start.isoformat(), (start + timedelta(hours=1)).isoformat()


def _task_body(ext: str, title: str, earliest: date, deadline: date | None = None) -> dict:
    """A 60-minute deep task from `earliest` (planning-tz wall clock); with
    `deadline`, a hard deadline at 23:00 that day, which pins it to the day."""
    return {
        "title": title, "context": "deep", "priority": 75,
        "earliest_start": f"{earliest.isoformat()}T00:00",
        "deadline": None if deadline is None else {"at": f"{deadline.isoformat()}T23:00", "hard": True},
        "preferred_windows": [], "dependencies": [],
        "pinned_at": None, "duration_minutes": 60,
        "source": {"kind": "mcp", "external_id": ext}, "status": "pending",
    }


def acl_role_problem(status: int, body: dict, want: str) -> str | None:
    """A Google ACL change answered 200 with the rule at `want`."""
    if status != 200:
        return f"Google answered {status} to setting A's ACL role {want!r}: {str(body)[:200]}"
    if (body or {}).get("role") != want:
        return f"Google kept A's ACL role at {(body or {}).get('role')!r}, expected {want!r}"
    return None


def _require(problem: str | None) -> None:
    if problem:
        raise AssertionError(problem)


def fake_send_on_behalf(mailbox: str, delegate: str, present: bool, environ: dict | None = None,
                        post=httpx.post) -> None:
    """SMOKE_TARGET=local only: M.SOB's operator change, made on the fake the
    way Exchange's admin centre makes it live (Send on Behalf has no Graph
    API): its mailbox-permission seed, which replaces the (mailbox, delegate)
    grant. Anywhere else this is a refusal: a live run never reaches a fake."""
    if not _smoke_lib.is_local_target(environ):
        raise SystemExit("REFUSING: the fake's control plane exists only under SMOKE_TARGET=local")
    url = f"{_smoke_lib.local_upstream_origin(environ)}/__fake/seed"
    r = post(url, json={"graphMail": {"permissions": [
        {"mailbox": mailbox, "delegate": delegate, "sendOnBehalf": present}]}}, timeout=30.0)
    if r.status_code != 200:
        raise AssertionError(f"the fake refused the Send-on-Behalf change: {r.status_code} {r.text[:200]}")


def _prompt(text: str) -> bool:
    """Operator step: only M.SOB's Send-on-Behalf change (no Graph API),
    under DELEGATION_SMOKE_SOB=1. True when done, False when the operator
    skips it (types 's')."""
    if not sys.stdin.isatty():
        raise AssertionError(f"needs an operator at a terminal (the preflight checks for one): {text}")
    print(f"\n>>> {text}\n    Press Enter when done, or type s then Enter to skip.", file=sys.stderr, flush=True)
    return input().strip().lower() != "s"


class DelegationSmoke:
    def __init__(self, env: SmokeEnv, d1, sa: SchedulerClient, sb: SchedulerClient,
                 http: httpx.Client, remint=default_remint, sleep=time.sleep,
                 sc: SchedulerClient | None = None):
        self.env, self.d1, self.sa, self.sb, self.http = env, d1, sa, sb, http
        self.sc = sc   # Microsoft: the MSA (MS_MSA_*) (the preflight's client, kept: a refresh rotates its token)
        self.remint, self.sleep = remint, sleep
        self.a = env.a.expected_email
        self.b_addr = env.b_address
        self.b_subject: str | None = None   # what bootstrap stored (D1)
        self.run_id = uuid.uuid4().hex[:8]
        self.w1 = _next_monday(date.today())
        self.w2 = self.w1 + timedelta(days=7)
        self.private_title = f"{TITLE_PREFIX} private {self.run_id}"
        self.private_event_id: str | None = None
        self.p37_covers: str | None = None   # Microsoft: the P37 plan D5 re-reads after B signs in
        self.b_cal_cached = None             # B's own calendar client from before the offboard
        self.sb2: SchedulerClient | None = None  # B after D5
        self.b_task_ids: list[str] = []
        self.events_on_b: list[str] = []
        self.d2_mail: str | None = "D2 recorded no confirm-mail check"   # None = ok
        self.d6_link: str | None = "D6 minted no act-as accept link"
        self.a_offboarded = False
        self.b_offboarded = False
        self.scopes_to_restore: str | None = None
        self.notes: list[str] = []
        self.d2_task: str | None = None
        self.d2_plan: str | None = None
        self.d2_chunk: tuple[str, str] | None = None  # (start, end) of the committed chunk
        self.d3_plan: str | None = None
        self.d3_conflict: str | None = None     # the D3 conflict event's id
        self.d3_t0 = 0
        self.conflict_titles: dict[str, str] = {}   # event id -> title, for the replan mail subject
        self.nudged = False                      # whether the last wait_for_plan nudged
        self.channel_mode: str | None = None     # D1: "push" or (Microsoft) "poll_fallback"
        self.d5_channel: str | None = None       # B's own channel after D5's handover
        self.p37_private_start: str | None = None
        self.stranded_channel: tuple[str, str | None] | None = None   # teardown: a stop that never answered

    # -- plumbing -------------------------------------------------------------

    def obs(self, text: str) -> None:
        self.notes.append(text)
        print(f"obs: {text}", file=sys.stderr, flush=True)

    def b_names(self) -> list[str]:
        """Every address B goes by in this run (lowercased)."""
        names = [self.b_subject, self.env.b.expected_email, self.b_addr, self.env.b_upn]
        return [n for n in dict.fromkeys(_norm(x) for x in names if x)]

    def as_b(self, method: str, path: str, owner: str | None = None, **kw) -> httpx.Response:
        return self.sa.request(method, path, on_behalf_of=owner or self.b_addr, **kw)

    def state(self) -> dict:
        rows = self.d1.query(state_sql(self.a, self.b_subject or self.b_addr))
        return rows[0] if rows else {}

    def eventually(self, check: Callable[[], str | None], attempts: int = ATTEMPTS,
                   delay: float = DELAY_S) -> None:
        problem = None
        for i in range(attempts):
            problem = check()
            if problem is None:
                return
            if i < attempts - 1:
                self.sleep(delay)
        raise AssertionError(problem)

    def a_cal_on_b(self):
        """A's raw token pointed at B's calendar."""
        if self.env.provider == "microsoft":
            return GraphCalendarClient(self.sa, user=self.b_addr)
        return CalendarClient(self.sa, calendar_id=self.b_addr)

    SHARE_WAIT_ATTEMPTS = 30
    SHARE_WAIT_INTERVAL = 3.0

    def wait_for_share(self) -> None:
        """Until A's raw token can list events on B's calendar. A fresh share
        takes seconds to reach the provider's events backend: on dev an act-as
        resolve right after P1 got Google 404 notFound while calendarList
        already said writer. 403/404 mean "not yet"; anything else raises."""
        now = datetime.now(timezone.utc)
        tmin, tmax = now.isoformat(), (now + timedelta(days=1)).isoformat()
        for attempt in range(self.SHARE_WAIT_ATTEMPTS):
            cal = self.a_cal_on_b()
            try:
                cal.list_events(tmin, tmax)
                return
            except httpx.HTTPStatusError as e:
                if e.response.status_code not in (403, 404):
                    raise
            finally:
                cal.close()
            if attempt + 1 < self.SHARE_WAIT_ATTEMPTS:
                self.sleep(self.SHARE_WAIT_INTERVAL)
        raise AssertionError(f"A's token still can't list B's calendar ({self.b_addr}) "
                             f"{self.SHARE_WAIT_ATTEMPTS * self.SHARE_WAIT_INTERVAL:.0f}s after the share")

    def listing(self, client: SchedulerClient | None = None) -> dict:
        r = (client or self.sa).request("GET", "/v1/act-as")
        if r.status_code != 200:
            raise AssertionError(f"listActAs answered {r.status_code} {r.text[:200]}")
        return r.json()

    def await_access_role(self, want: str, timeout_s: float = 300.0, cause: str | None = None) -> str:
        """Poll A's listing until B's entry shows access_role `want` (the
        listing re-reads the provider live). `cause` is the likely reason the
        role never changes at this step, put in the failure: P37 (Microsoft)
        changes no sharing, so a stuck role there means the deployed worker
        predates the principal-side rule; D5 wraps its own call."""
        role = None
        for i in range(max(1, int(timeout_s / self.POLL_INTERVAL))):
            role = (listing_entry(self.listing(), self.b_addr) or {}).get("access_role")
            if role == want:
                return role
            self.sleep(self.POLL_INTERVAL)
        raise AssertionError(f"B's access_role is still {role!r} after {timeout_s:.0f}s, expected {want!r}"
                             + (f": {cause}" if cause else ""))

    def ensure_delegate(self, cal, state: str, step: str) -> str:
        """ensure_graph_delegate for A on B's calendar (`cal`: B's own Graph
        client), with what it did as an obs line."""
        outcome = ensure_graph_delegate(cal, self.a, state)
        self.obs(f"{step} A's delegate entry on B's calendar ({state}): {outcome}")
        return outcome

    INVITE_POLLS = 4
    INVITE_POLL_S = 10.0

    def observe_invite(self, step: str, outcome: str, t0: int) -> None:
        """Observation, never a gate (Graph doesn't document it): whether a
        sharing or delegate invitation reached A's inbox since `t0`. One is
        expected only when the ensure CREATED A's entry (prior state absent);
        none after an unchanged or patched one. Nobody accepts it: a delegate
        in B's organisation reaches /users/{B} without accepting, which
        wait_for_share proves."""
        expected = outcome == "created"
        seen: list[str] = []
        try:
            inbox = GraphInbox(self.sa)
            try:
                for i in range(self.INVITE_POLLS if expected else 1):
                    seen = sharing_invites(inbox.since(t0), self.b_names())
                    if seen or not expected or i == self.INVITE_POLLS - 1:
                        break
                    self.sleep(self.INVITE_POLL_S)
            finally:
                inbox.close()
        except Exception as e:  # observation only
            self.obs(f"{step} A's inbox unreadable for the sharing invitation: {type(e).__name__}")
            return
        listed = f": {'; '.join(s[:80] for s in seen[:3])}" if seen else ""
        self.obs(f"{step} delegate entry {outcome}, so an invitation to A was "
                 f"{'expected' if expected else 'not expected'}; {len(seen)} invitation-like message(s) "
                 f"in A's inbox{listed}")

    def a_scopes(self) -> str | None:
        rows = self.d1.query(f"SELECT scopes FROM identity_tokens WHERE account_email = {sql_str(self.a)}")
        return rows[0].get("scopes") if rows else None

    POLL_INTERVAL = 5.0
    NUDGE_AFTER = NUDGE_AFTER_S

    def wait_for_plan(self, covers: str, not_hash: str | None, timeout_s: float,
                      nudge: Callable[[], None] | None = None, since: str | None = None) -> dict:
        """Poll for the replan. Google sometimes holds a push for minutes (dev,
        2026-11-03, one clean channel), so with `nudge` (a harmless edit on B's
        calendar) the harness gives it one fresh change to report after
        NUDGE_AFTER; the step still fails at `timeout_s`. Counted in polls, not
        wall time, so a stubbed sleep stays deterministic. With `since`, a plan
        hashing the same as `not_hash` also counts once its row was rewritten
        after `since`: a change that moves no chunk replans to the same hash."""
        since_dt = datetime.fromisoformat(since.replace("Z", "+00:00")) if since else None

        def fresh(plan: dict) -> bool:
            if plan.get("plan_hash") != not_hash:
                return True
            created = plan.get("created_at")
            return bool(since_dt and created
                        and datetime.fromisoformat(created.replace("Z", "+00:00")) > since_dt)

        polls = max(1, int(timeout_s / self.POLL_INTERVAL))
        nudge_at = int(self.NUDGE_AFTER / self.POLL_INTERVAL)
        self.nudged = False
        for i in range(polls):
            r = self.as_b("GET", "/v1/plans/latest", params={"covers": covers})
            if r.status_code == 200:
                plan = (r.json() or {}).get("plan")
                if plan and fresh(plan) and plan.get("render_snapshot") is not None:
                    return plan
            if nudge is not None and i == nudge_at:
                nudge()
                self.nudged = True
                self.obs(f"nudged B's calendar after {self.NUDGE_AFTER:.0f}s without a replan covering {covers}")
            self.sleep(self.POLL_INTERVAL)
        raise AssertionError(f"no replanned plan with a render_snapshot covering {covers} "
                             f"within {timeout_s:.0f}s (baseline {not_hash!r})")

    def replan_timeout(self) -> float:
        # Google push usually lands in seconds (wait_for_plan nudges once if it
        # does not); Microsoft may be on the poll-mode tick.
        return 240.0 if self.env.provider == "google" else self.env.poll_minutes * 60 + 180.0

    def seed_tasks(self, n: int, earliest: date, tag: str, deadline: date | None = None) -> list[str]:
        ids = []
        for i in range(n):
            r = self.as_b("POST", "/v1/tasks", json=_task_body(
                f"{TASK_PREFIX}-{tag}-{self.run_id}-{i}", f"{TITLE_PREFIX} {tag} {i}", earliest, deadline))
            if r.status_code not in (200, 201):
                raise AssertionError(f"act-as task create answered {r.status_code} {r.text[:200]}")
            ids.append(r.json()["id"])
        self.b_task_ids += ids
        return ids

    def resolve(self, monday: date) -> dict:
        r = self.as_b("POST", "/v1/resolve", json={
            "window_start": f"{monday.isoformat()}T00:00",
            "window_end": f"{(monday + timedelta(days=7)).isoformat()}T00:00"})
        if r.status_code != 200:
            raise AssertionError(f"act-as resolve answered {r.status_code} {r.text[:300]}")
        _require(acting_for_problem(r.headers, self.b_addr))
        return r.json()

    def commit_or_confirm(self, plan_hash: str) -> tuple[int, str | None]:
        """Commit as A-for-B under agent-confirm (the preflight requires A's
        client in AGENT_CONFIRM_CLIENT_IDS): 202, then the act-as accept link
        read from A's own mail. Returns (202, accept_url)."""
        t0 = int(time.time()) - 5
        r = self.as_b("POST", "/v1/commit", json={"plan_hash": plan_hash})
        if r.status_code == 200:
            raise AssertionError("act-as commit answered 200, not 202: A's client is not in "
                                 "AGENT_CONFIRM_CLIENT_IDS on this deployment")
        if r.status_code != 202:
            raise AssertionError(f"act-as commit answered {r.status_code} {r.text[:300]}")
        deadline = time.monotonic() + 120.0
        while time.monotonic() < deadline:
            for m in sent_mail_since(self.sa, self.env.provider, t0):
                url = find_accept_url(m["text"], plan_hash)
                if url:
                    if _norm(self.a) not in m["to"]:
                        raise AssertionError(f"confirm mail went to {m['to']}, expected A")
                    text = html.unescape(m["text"]).lower()
                    if not any(n in text for n in self.b_names()):
                        raise AssertionError("confirm mail to A never names B")
                    return 202, url
            self.sleep(5.0)
        raise AssertionError(f"no confirm mail with the accept link for {plan_hash} in A's Sent mail")

    def accept_via_link(self, url: str) -> None:
        page = self.http.get(url)
        _require(accept_page_problem(page.status_code, page.text, self.b_names()))
        u = httpx.URL(url)
        r = self.http.post(str(u.copy_with(query=None)), data={"t": u.params["t"]},
                           headers={"Sec-Fetch-Site": "same-origin"})
        if r.status_code != 200:
            raise AssertionError(f"accept POST answered {r.status_code} {r.text[:200]}")

    # -- sharing, audit, notices and channels (shared by several steps) --------

    def _b_acl(self, cal) -> GoogleCalendarList:
        """B's Google ACL client on `cal`'s token (B's own CalendarClient: P1's
        kept one, or a fresh one on B's D5 token)."""
        gl = GoogleCalendarList(cal._scheduler)
        gl._token = getattr(cal, "_token", None)
        return gl

    def _share_google(self, cal, role: str) -> None:
        """B gives A exactly `role` on B's calendar (acl.update, else insert),
        and Google's answer must say so."""
        gl = self._b_acl(cal)
        try:
            r = gl.grant_role("primary", self.a, role)
        finally:
            gl.close()
        _require(acl_role_problem(r.status_code, safe_json_body(r), role))

    def _unshare(self, cal, step: str) -> None:
        """B stops sharing with A: Google removes the ACL rule and re-reads it
        (404 = gone); Microsoft ensures A's delegate entry absent (a read,
        then the delete)."""
        if self.env.provider == "microsoft":
            self.ensure_delegate(cal, "absent", step)
            return
        gl = self._b_acl(cal)
        try:
            r = gl.remove_rule("primary", self.a)
            if r.status_code not in (200, 204, 404, 410):
                raise AssertionError(f"{step}: removing A's ACL rule on B's calendar answered {r.status_code} "
                                     f"{r.text[:200]}")
            g = gl.acl_rule("primary", self.a)
            if g.status_code != 404:
                raise AssertionError(f"{step}: A's ACL rule on B's calendar still reads {g.status_code} "
                                     f"{safe_json_body(g).get('role')!r} after the removal")
        finally:
            gl.close()

    def _reshare(self, cal, step: str) -> str | None:
        """B shares with A again: Google "writer" (checked), Microsoft the
        private delegate (returns what the ensure did)."""
        if self.env.provider == "microsoft":
            return self.ensure_delegate(cal, "private", step)
        self._share_google(cal, "writer")
        return None

    def _old_channel_live(self, channel_id: str, resource_id: str | None) -> bool:
        """Stop a channel A armed with A's own token: True when the provider
        still had it (it should already be stopped), False when it no longer
        knows it."""
        microsoft = self.env.provider == "microsoft"
        cal = GraphCalendarClient(self.sa) if microsoft else CalendarClient(self.sa)
        try:
            if microsoft:
                return stop_graph_subscription(cal, channel_id)
            return stop_google_channel(cal, channel_id, resource_id or "")
        except httpx.HTTPStatusError as e:
            raise AssertionError(f"stopping the old channel {channel_id!r} with A's token answered "
                                 f"{e.response.status_code}: can't tell whether the worker stopped it") from None
        finally:
            cal.close()

    def audit_rows(self, action: str, since_iso: str, after: str | None = None) -> list[dict]:
        return self.d1.query(audit_rows_sql(self.b_subject or self.b_addr, self.a, action, since_iso, after))

    MAIL_POLLS = 12
    MAIL_POLL_S = 10.0

    def _await_mail(self, sched, since: int, check: Callable[[list[dict]], str | None], who: str) -> None:
        """Poll `who`'s sent mail since `since` until `check` passes."""
        problem = None
        for i in range(self.MAIL_POLLS):
            try:
                msgs = sent_mail_since(sched, self.env.provider, since)
            except _smoke_lib.MailScopeError as e:
                raise AssertionError(f"{who}'s mail can't be read ({e}): turn {MAIL_READ_FLAG[self.env.provider]} "
                                     f"on and re-mint {who}") from None
            problem = check(msgs)
            if problem is None:
                return
            if i < self.MAIL_POLLS - 1:
                self.sleep(self.MAIL_POLL_S)
        raise AssertionError(f"{problem} (in {who}'s Sent mail)")

    def _assert_lost(self, since: int, step: str, notices: bool = True) -> None:
        """The pair went access_lost: status and lost_at, one
        act_as_access_lost audit row since `since`, and (with `notices`, B
        signed in) both notices from their own mailboxes: A's "you can no
        longer act" in A's Sent, B's "an assistant can no longer act" in B's."""
        since_iso = iso_ms(since)
        self.eventually(lambda: lost_state_problem(self.state()))
        self.eventually(lambda: audit_problem(self.audit_rows("act_as_access_lost", since_iso, "act_as_reactivated"),
                                              {"delegations": 1},
                                              f"{step} act_as_access_lost (subject B, actor A)"))
        if not notices:
            return
        self._await_mail(self.sa, since, lambda m: notice_problem(m, LOST_TO_DELEGATE_SUBJECT, [self.a],
                                                                  from_names=[self.a]), "A")
        self._await_mail(self.sb2, since, lambda m: notice_problem(m, LOST_TO_PRINCIPAL_SUBJECT, self.b_names(),
                                                                   from_names=self.b_names()), "B")

    def _assert_reactivated(self, since: int, step: str) -> None:
        """The pair came back: active, lost_at cleared, verified_at stamped
        since the reshare, one act_as_reactivated audit row."""
        since_iso = iso_ms(since)
        self.eventually(lambda: reactivated_state_problem(self.state(), since_iso))
        self.eventually(lambda: audit_problem(self.audit_rows("act_as_reactivated", since_iso, "act_as_access_lost"),
                                              {"delegations": 1},
                                              f"{step} act_as_reactivated (subject B, actor A)"))

    # -- P0 -------------------------------------------------------------------

    def p0(self) -> None:
        # The credentials, A's admin role and scopes and the deployment's
        # settings were checked by the preflight; this is the live state.
        r = self.sa.request("GET", "/v1/act-as")
        if r.status_code == 403 and safe_json_body(r).get("error") == "feature_disabled":
            raise AssertionError("delegation is off on this deployment (DELEGATION_ENABLED not \"true\", "
                                 "or MEMBERSHIP_ALLOWLIST empty)")
        if r.status_code != 200:
            raise AssertionError(f"A's listActAs answered {r.status_code} {r.text[:200]}")
        left = self.d1.query("SELECT COUNT(*) AS n FROM delegations WHERE " + " OR ".join(
            f"owner_subject = {sql_str(s)} OR delegate_subject = {sql_str(s)}"
            for s in {self.a, self.env.b.expected_email, self.b_addr}))
        if left and int(left[0]["n"]):
            raise AssertionError(f"{left[0]['n']} leftover delegations row(s) for the cast: run "
                                 f"bin/reset-smoke-env.py (or this harness's teardown) first")

    # -- P1 -------------------------------------------------------------------

    def p1(self) -> None:
        cal_b = _smoke_lib.make_calendar_client(self.sb, self.env.provider)
        # B's raw provider token, fetched while B still has a grant: P37 uses
        # it (until it expires, about an hour) to add B's private event and,
        # on Google, to change A's ACL role. B's Optical tokens die below.
        cal_b._get_token()
        self.b_cal_cached = cal_b
        if self.env.provider == "google":
            # acl.update/insert with the role checked: insert_acl would take
            # a 409 over a leftover rule of any role as success.
            self._share_google(cal_b, "writer")
            self.wait_for_share()
        else:
            # A as B's delegate with private items, through Graph with B's
            # own token: created, patched or already so (a rerun after an
            # aborted one converges). No acceptance: wait_for_share proves A
            # reaches B's calendar without one.
            t0 = int(time.time()) - 5
            outcome = self.ensure_delegate(cal_b, "private", "P1")
            self.wait_for_share()
            self.observe_invite("P1", outcome, t0)
        r = self.sa.request("POST", "/admin/offboard", json={"subject": self.env.b.expected_email})
        if r.status_code != 200:
            raise AssertionError(f"offboard B answered {r.status_code} {r.text[:200]}")
        self.b_offboarded = True
        stored = safe_json_body(r).get("subject") or self.env.b.expected_email
        rse = _load_reset()
        if not rse.purge_deactivated_user(self.env.db_id, self.env.repo_root, stored, dry_run=False):
            raise AssertionError("could not purge B's deactivated users row")
        ss = sql_str(stored)
        rows = self.d1.query(
            f"SELECT (SELECT COUNT(*) FROM users WHERE subject = {ss}) AS users, "
            f"(SELECT COUNT(*) FROM identity_tokens WHERE account_email = {ss}) AS tokens, "
            f"(SELECT COUNT(*) FROM calendar_sync WHERE owner_subject = {ss}) AS sync")
        _require(purge_problem(rows[0] if rows else {}))

    # -- D1 -------------------------------------------------------------------

    def d1_step(self) -> None:  # "d1" is the D1 database handle
        _require(listing_problem(self.listing(), self.b_addr, None))
        t0 = int(time.time()) - 5
        # reconsent_required: A's grant made to look like one from before the flag.
        original = self.a_scopes()
        self.scopes_to_restore = original
        self.d1.execute(f"UPDATE identity_tokens SET scopes = {sql_str(strip_delegation_scopes(self.env.provider, original))} "
                        f"WHERE account_email = {sql_str(self.a)}")
        try:
            r = self.as_b("GET", "/v1/tasks")
            _require(error_problem(r.status_code, safe_json_body(r), 403, "reconsent_required"))
        finally:
            self.d1.execute(f"UPDATE identity_tokens SET scopes = "
                            f"{'NULL' if original is None else sql_str(original)} "
                            f"WHERE account_email = {sql_str(self.a)}")
        restored = self.a_scopes()
        if restored != original:
            raise AssertionError(f"A's stored scopes read {restored!r} after the restore, expected the original "
                                 f"{original!r}: teardown restores them")
        self.scopes_to_restore = None
        # The first request naming B bootstraps the pair.
        r = self.as_b("GET", "/v1/tasks")
        if r.status_code != 200:
            raise AssertionError(f"first act-as answered {r.status_code} {r.text[:300]}")
        _require(acting_for_problem(r.headers, self.b_addr))
        _require(listing_problem(self.listing(), self.b_addr, "active"))
        rows = self.d1.query(f"SELECT owner_subject FROM delegations WHERE delegate_subject = {sql_str(self.a)}")
        if len(rows) != 1:
            raise AssertionError(f"expected one delegations row for A, got {rows}")
        self.b_subject = rows[0]["owner_subject"]
        print(f"B bootstrapped as subject {self.b_subject}", file=sys.stderr)
        expected = expected_callback(self.env.url, self.env.provider)

        def check() -> str | None:
            s = self.state()
            if int(s.get("pair_rows") or 0) != 1 or s.get("pair_status") != "active":
                return f"pair not active: {s}"
            if int(s.get("b_users") or 0) != 1:
                return f"users(B) missing: {s}"
            poll_fallback = self.env.provider == "microsoft" and not s.get("b_channel_id")
            # Graph refused the subscription: no calendar_sync row (or no
            # credential on it) until a */5 poll-mode tick writes one.
            if not poll_fallback and _norm(s.get("b_sync_credential")) != _norm(self.a):
                return f"calendar_sync(B).credential_subject is {s.get('b_sync_credential')!r}, expected A"
            if self.env.provider == "microsoft":
                if not re.fullmatch(r"[^:\s]+:[^:\s]+", str(s.get("pair_anchor") or "")):
                    return f"principal_anchor is {s.get('pair_anchor')!r}, expected tid:oid"
                if s.get("b_done_color") != OPTICAL_DONE_CATEGORY:
                    return f"users(B).done_color_id is {s.get('b_done_color')!r}, expected {OPTICAL_DONE_CATEGORY!r}"
            return (bootstrap_problem(s, self.env.provider)
                    or channel_armed_problem(s, expected, time.time(), self.env.provider))

        self.eventually(check)
        s = self.state()
        self.channel_mode = channel_outcome(s)
        self.obs(f"D1 channel outcome: {self.channel_mode} (calendar_sync(B) armed by A's credential"
                 + (", callback this deployment's webhook)" if self.channel_mode == "push"
                    else f"; Graph refused the subscription, the */5 poll-mode pass covers B; credential_subject "
                         f"{s.get('b_sync_credential')!r} so far)"))
        since = iso_ms(t0)
        self.eventually(lambda: audit_problem(self.audit_rows("act_as_discovered", since), {"delegations": 1},
                                              "act_as_discovered (subject B, actor A)"))
        # The discovered notice: B has no grant and system mail is off on the
        # smoke envs, so it goes To B through A's credential (A's Sent mail),
        # with the footer.
        route = discovered_notice_route(self.env.provider, s.get("pair_mail_route"))

        def notice(msgs: list[dict]) -> str | None:
            found = notices_to(msgs, DISCOVERED_NOTICE_SUBJECT, self.b_names())
            if not found:
                return f"no {DISCOVERED_NOTICE_SUBJECT!r} mail to B"
            problems = [delegated_mail_problem(m, self.b_names(), self.a, route, self.env.provider,
                                               principal_mailbox=self.b_addr) for m in found]
            return None if None in problems else f"the {DISCOVERED_NOTICE_SUBJECT!r} mail: {problems[0]}"

        self._await_mail(self.sa, t0, notice, "A")

    # -- M.UPN ----------------------------------------------------------------

    def m_upn(self) -> None:
        if skip_upn_requested(dict(os.environ)):
            raise Skip("M.UPN skipped by the operator (DELEGATION_SMOKE_SKIP_UPN=1): no principal "
                       "whose mailbox differs from its UPN, so naming B by UPN was not exercised")
        upn = self.env.b_upn
        if not upn or upn == self.b_addr:
            raise AssertionError("DELEGATION_SMOKE_B_UPN must be B's UPN, for a principal whose mailbox "
                                 "differs from it (the preflight checks this)")
        r = self.as_b("GET", "/v1/tasks", owner=upn)
        if r.status_code != 200:
            raise AssertionError(f"act-as by UPN answered {r.status_code} {r.text[:300]}")
        _require(acting_for_problem(r.headers, upn))
        rows = self.d1.query(f"SELECT owner_subject FROM delegations WHERE delegate_subject = {sql_str(self.a)}")
        if [x["owner_subject"] for x in rows] != [self.b_subject]:
            raise AssertionError(f"naming B by UPN changed the pairs: {rows}")

    # -- D2 -------------------------------------------------------------------

    def d2(self) -> None:
        since = iso_ms(int(time.time()) - 5)
        task_id = self.seed_tasks(1, self.w1, "d2")[0]
        plan = self.resolve(self.w1)
        if not [c for c in plan.get("schedule") or [] if c.get("task_id") == task_id]:
            raise AssertionError(f"the act-as task was not scheduled: {plan.get('schedule')}")
        _, url = self.commit_or_confirm(plan["plan_hash"])
        try:
            self.accept_via_link(url)
        except AssertionError as e:
            self.d2_mail = str(e)
            raise
        self.d2_mail = None
        self.obs("D2 agent-confirm: confirm mail to A names B; accept page names B; accepted")
        cal = self.a_cal_on_b()
        try:
            tmin = f"{self.w1.isoformat()}T00:00:00Z"
            tmax = f"{(self.w1 + timedelta(days=7)).isoformat()}T00:00:00Z"
            origin = expected_issuer_origin(self.env.url)

            def check() -> str | None:
                chunks = chunk_events_for_task(cal.list_events(tmin, tmax), task_id)
                if not chunks:
                    return f"no chunk event for task {task_id} on B's calendar"
                self.d2_chunk = (chunks[0]["start"]["dateTime"], chunks[0]["end"]["dateTime"])
                bad = stamp_problem(chunks[0], origin)
                if bad is None and self.env.provider == "google":
                    # Graph's normalised events carry no creator.
                    bad = chunk_actor_problem(chunks[0], self.a, self.b_names())
                return bad

            self.eventually(check)
        finally:
            cal.close()
        plan_hash = plan["plan_hash"]

        def db_check() -> str | None:
            rows = self.d1.query(f"SELECT subject, committed_at FROM proposed_plans WHERE plan_hash = {sql_str(plan_hash)}")
            return d2_db_problem(rows, self.b_subject, self.audit_rows("acted_for", since))

        self.eventually(db_check)
        self.d2_task, self.d2_plan = task_id, plan_hash

    def d2_mail_step(self) -> None:
        _require(self.d2_mail)

    # -- D3 -------------------------------------------------------------------

    def _conflict_on_b(self, start: str, end: str, tag: str) -> str:
        """An ordinary event on B's calendar through A's raw token: a calendar
        change, so B's channel (or the poll tick) makes the DO replan."""
        title = f"{TITLE_PREFIX} {tag} {self.run_id}"
        cal = self.a_cal_on_b()
        try:
            ev = cal.create_event(title, start, end)
        finally:
            cal.close()
        self.events_on_b.append(ev)
        self.conflict_titles[ev] = title
        return ev

    def touch_event_on_b(self, event_id: str) -> None:
        """A harmless edit (description only) to an event on B's calendar with
        A's raw token: a fresh change for the provider to push."""
        cal = self.a_cal_on_b()
        try:
            note = f"{TITLE_PREFIX} nudge {int(time.time())}"
            if self.env.provider == "microsoft":
                url = f"{cal.BASE}{cal._root}/events/{event_id}"
                body = {"body": {"contentType": "text", "content": note}}
            else:
                url = f"{cal.BASE}/calendars/{cal._calendar_id}/events/{event_id}"
                body = {"description": note}
            cal._authed("PATCH", url, json=body).raise_for_status()
        finally:
            cal.close()

    def tz_of_b(self) -> str:
        r = self.as_b("GET", "/v1/timezone")
        if r.status_code != 200:
            raise AssertionError(f"act-as getTimezone answered {r.status_code} {r.text[:200]}")
        return r.json()["tz"]

    def d3(self) -> None:
        # Over the committed chunk, so the replan must move it: a real diff,
        # hence a render snapshot and a replan mail.
        self.d3_t0 = int(time.time()) - 5
        if self.d2_chunk is None:
            raise AssertionError("D2 recorded no committed chunk")
        start, end = self.d2_chunk
        # Baseline before the conflict: a fast push can land the replan first.
        before = int(self.state().get("b_plans") or 0)
        ev = self._conflict_on_b(start, end, "conflict")
        self.d3_conflict = ev
        covers = start
        plan = self.wait_for_plan(covers, self.d2_plan, self.replan_timeout(),
                                  nudge=lambda: self.touch_event_on_b(ev))
        if int(self.state().get("b_plans") or 0) <= before:
            raise AssertionError("no new proposed_plans row for B")
        self.d3_plan = plan["plan_hash"]
        note = push_nudge_note(self.env.provider, self.nudged)
        if note:
            self.obs(note)
        if self.env.provider == "microsoft":
            self.obs(f"D3 replan reached B on the {self.channel_mode or 'unknown'} transport "
                     f"({'after' if self.nudged else 'without'} a nudge)")

    def d3_mail(self) -> None:
        route = self.state().get("pair_mail_route")
        title = self.conflict_titles.get(self.d3_conflict or "")
        if not title or not self.d3_plan:
            raise AssertionError("D3 recorded no conflict and replanned plan to find the replan mail for")
        subject = replan_subject_for(title, self.d3_plan)
        deadline = time.monotonic() + 180.0
        last = f"no {subject!r} mail to B in A's Sent mail"
        while time.monotonic() < deadline:
            try:
                msgs = sent_mail_since(self.sa, self.env.provider, self.d3_t0)
            except _smoke_lib.MailScopeError as e:
                raise AssertionError(f"A's mail can't be read ({e}): turn {MAIL_READ_FLAG[self.env.provider]} "
                                     f"on and re-mint A") from None
            for m in msgs:
                if set(self.b_names()) & set(m["to"]) and (m.get("subject") or "").strip() == subject:
                    route = self.state().get("pair_mail_route")
                    last = delegated_mail_problem(m, self.b_names(), self.a, route,
                                                  self.env.provider, principal_mailbox=self.b_addr)
                    if last is None:
                        self.obs(f"D3 replan mail From {m['from']} (mail_route {route!r})")
                        return
            self.sleep(10.0)
        raise AssertionError(last)

    # -- P37 ------------------------------------------------------------------

    def p37(self) -> None:
        # Everything on the Tuesday of W2 in B's planning tz: two tasks pinned
        # to it by a hard deadline, B's private event at 09:00 and a conflict
        # at 10:00, so the replan's day render lists the private event.
        tz = self.tz_of_b()
        day = self.w2 + timedelta(days=1)
        self.seed_tasks(2, day, "p37", deadline=day)
        baseline = self.resolve(self.w2)["plan_hash"]
        p_start, p_end = local_slot(day, 9, tz)
        self.p37_private_start = p_start
        try:
            if self.env.provider == "microsoft":
                # Private sharing on, whatever an earlier aborted run left: the
                # Busy below must hold even so.
                self.ensure_delegate(self.b_cal_cached, "private", "P37")
            self.private_event_id = self.b_cal_cached.create_event(self.private_title, p_start, p_end, private=True)
        except (_smoke_lib.RefreshRejected, httpx.HTTPStatusError) as e:
            raise AssertionError(f"B's pre-offboard provider token no longer works ({type(e).__name__}): "
                                 f"it lives about an hour from P1, so P37 ran too late") from None
        if self.env.provider == "microsoft":
            self._p37_microsoft(day, tz, baseline)
            return
        c_start, c_end = local_slot(day, 10, tz)
        t0 = int(time.time()) - 5
        ev = self._conflict_on_b(c_start, c_end, "p37 conflict")
        covers = c_start
        plan = self.wait_for_plan(covers, baseline, self.replan_timeout(),
                                  nudge=lambda: self.touch_event_on_b(ev))
        _require(snapshot_title_problem(plan.get("render_snapshot"), self.private_title, True, p_start))
        seen = self._p37_mail(t0, ev, plan["plan_hash"], True)
        # Take private access away, and wait until Optical has read it: a Busy
        # checked while the pair still says "writer" would prove nothing.
        self._set_b_acl_role("writerWithoutPrivateAccess", "the Busy half could not run")
        self.await_access_role("writerWithoutPrivateAccess")
        moved_at = datetime.now(timezone.utc).isoformat()
        moved = int(time.time()) - 2
        cal = self.a_cal_on_b()
        try:
            start = datetime.fromisoformat(covers) + timedelta(minutes=30)
            cal.move_event(ev, start.isoformat(), (start + timedelta(hours=1)).isoformat())
        finally:
            cal.close()
        # The move need not shift a chunk, so the replan may hash the same:
        # accept the same plan rewritten after the move.
        plan2 = self.wait_for_plan(start.isoformat(), plan["plan_hash"], self.replan_timeout(),
                                   nudge=lambda: self.touch_event_on_b(ev), since=moved_at)
        _require(snapshot_title_problem(plan2.get("render_snapshot"), self.private_title, False, p_start))
        self._p37_mail(moved, ev, plan2["plan_hash"], False, exclude=(seen,))
        self._restore_private_access()

    def _set_b_acl_role(self, role: str, what: str) -> None:
        """Google: A's ACL role on B's calendar set to `role` with B's
        pre-offboard token (B has no grant now); 200 with that role, or the
        step fails."""
        gl = GoogleCalendarList(self.sb)
        gl._token = self.b_cal_cached._token  # B's pre-offboard token (B has no grant now)
        try:
            r = gl.set_acl_role("primary", self.a, role)
        except _smoke_lib.RefreshRejected:
            raise AssertionError(f"B's pre-offboard provider token expired before the ACL change to {role!r}: "
                                 f"{what}") from None
        finally:
            gl.close()
        _require(acl_role_problem(r.status_code, safe_json_body(r), role))

    def _p37_mail(self, since: int, event_id: str, plan_hash: str, visible: bool,
                  exclude: Iterable[str] = ()) -> str:
        """The P37 replan mail to B through A's credential (A's Sent): the
        replan subject for this plan, triggered by the conflict or (they land
        in one sync) the private event, whose title only private access shows
        ("Busy" without); the private title in the mail with private access
        and nowhere in it, subject included, without. Returns the mail's id."""
        triggers = [self.conflict_titles.get(event_id, ""), self.private_title if visible else "Busy"]
        subjects = [replan_subject_for(t, plan_hash) for t in triggers]
        skip = set(exclude)
        found: dict[str, str] = {}

        def check(msgs: list[dict]) -> str | None:
            mine = [m for subj in subjects for m in notices_to(msgs, subj, self.b_names())
                    if m.get("id") not in skip]
            if not mine:
                return f"no mail to B with a subject in {subjects}"
            problems = [(m.get("id"), mail_title_problem({"text": f"{m.get('subject')}\n{m.get('text') or ''}"},
                                                         self.private_title, visible)) for m in mine]
            ok = [mid for mid, p in problems if p is None]
            if not ok:
                return f"P37 replan mail: {problems[0][1]}"
            found["id"] = ok[0]
            return None

        self._await_mail(self.sa, since, check, "A")
        return found["id"]

    def _p37_microsoft(self, day: date, tz: str, baseline: str) -> None:
        """Decision 37 on Microsoft: write_private comes only from the
        principal's own calendarPermissions read, and B (offboarded in P1)
        has never signed in, so A's listing reads write and the render shows
        Busy although B's sharing gives A private items. D5 checks the
        visible half once B signs in."""
        self.await_access_role("write", cause=(
            "B never signed in, so only a worker that predates the principal-side rule (decision 37: "
            "write_private needs the principal's own calendarPermissions read) still stores write_private; "
            "deploy the current worker"))
        self.obs("P37 a never-signed-in Microsoft principal reads Busy whatever their sharing: only the "
                 "principal's own calendarPermissions read can give write_private (decision 37, fail closed)")
        c_start, c_end = local_slot(day, 10, tz)
        t0 = int(time.time()) - 5
        ev = self._conflict_on_b(c_start, c_end, "p37 conflict")
        plan = self.wait_for_plan(c_start, baseline, self.replan_timeout(),
                                  nudge=lambda: self.touch_event_on_b(ev))
        _require(snapshot_title_problem(plan.get("render_snapshot"), self.private_title, False,
                                        self.p37_private_start))
        self.p37_covers = c_start
        self._p37_mail(t0, ev, plan["plan_hash"], False)

    def _restore_private_access(self) -> None:
        """Google only: P37's Busy half lowered A's ACL role; restore "writer"
        (200 with that role) and wait until Optical reads it again, so the
        later steps run with private access. Microsoft's P37 never changes
        the delegate entry."""
        self._set_b_acl_role("writer", "A stays at writerWithoutPrivateAccess (CH.REL and teardown re-share)")
        self.await_access_role("writer")

    # -- CH.REL ---------------------------------------------------------------

    def ch_rel(self) -> None:
        """Scenario E on the delegated transport (B has no grant; A's
        credential armed B's channel at D1): B unshares with P1's kept token,
        an act-as resolve hits the calendar denial, whose live re-verify
        marks the pair access_lost and stops and forgets A's channel
        (delegations/access-denied.ts, channel-release.ts). The listing is
        not called here: its own flip doesn't release the channel. Then B
        shares again and A's next act-as reactivates the pair; reactivation
        arms nothing, so D5 still sees B's own channel appear."""
        before = self.state()
        old_ch, old_res = before.get("b_channel_id"), before.get("b_resource_id")
        t0 = int(time.time()) - 5
        try:
            self._unshare(self.b_cal_cached, "CH.REL")
        except (_smoke_lib.RefreshRejected, httpx.HTTPStatusError) as e:
            raise AssertionError(f"B's pre-offboard provider token no longer works ({type(e).__name__}): it "
                                 f"lives about an hour from P1, so CH.REL ran too late") from None
        self.await_lost_via_calendar(self.d6_lost_timeout())
        self._assert_lost(t0, "CH.REL", notices=False)
        self.eventually(lambda: released_problem(self.state()))
        if old_ch:
            _require(old_channel_problem(self._old_channel_live(old_ch, old_res), old_ch))
        else:
            self.obs("CH.REL no channel on B before the unshare (Microsoft poll_fallback): nothing for the "
                     "provider to stop; credential_subject released")
        t1 = int(time.time()) - 5
        try:
            self._reshare(self.b_cal_cached, "CH.REL")
        except (_smoke_lib.RefreshRejected, httpx.HTTPStatusError) as e:
            raise AssertionError(f"B's pre-offboard provider token died before the reshare "
                                 f"({type(e).__name__}): teardown removes the sharing") from None
        self._wait_reactivated(240.0)
        self._assert_reactivated(t1, "CH.REL")
        self._rearm_via_a()

    def _rearm_via_a(self) -> None:
        """Reactivation arms nothing, so arm B's channel through A again
        (act-as subscribeWebhook: the route is A's credential), leaving D5's
        handover an A-armed channel whose stop it can verify."""
        r = self.as_b("POST", "/v1/webhook/subscribe")
        body = safe_json_body(r)
        if r.status_code != 200:
            raise AssertionError(f"CH.REL act-as subscribeWebhook answered {r.status_code} {str(body)[:200]}")
        if self.env.provider == "microsoft" and self.channel_mode == "poll_fallback" and not body.get("subscribed"):
            self.obs("CH.REL re-arm: Graph still refuses the subscription (poll_fallback): D5 has no A-armed "
                     "channel to verify")
            return
        if body.get("subscribed") is not True:
            raise AssertionError(f"CH.REL act-as subscribeWebhook answered subscribed={body.get('subscribed')!r}, "
                                 f"expected True")
        expected = expected_callback(self.env.url, self.env.provider)

        def check() -> str | None:
            s = self.state()
            bad = channel_armed_problem(s, expected, time.time(), self.env.provider)
            if bad is None and not s.get("b_channel_id"):
                bad = "calendar_sync(B).channel_id is NULL after subscribeWebhook answered subscribed"
            if bad is None and _norm(s.get("b_sync_credential")) != _norm(self.a):
                bad = f"calendar_sync(B).credential_subject is {s.get('b_sync_credential')!r}, expected A"
            return bad

        self.eventually(check)

    def await_lost_via_calendar(self, timeout_s: float) -> str:
        """Poll an act-as resolve of W1 (it reads B's calendar through A's
        credential) until it answers 409 delegation_access_lost (this
        request's denial flipped the pair and released A's channel), or 403
        act_as_unavailable {access_lost} (another calendar path, e.g. the
        push-triggered replan, flipped it first). Returns which."""
        last = None
        polls = max(1, int(timeout_s / self.LOST_POLL))
        for i in range(polls):
            r = self.as_b("POST", "/v1/resolve", json={
                "window_start": f"{self.w1.isoformat()}T00:00",
                "window_end": f"{(self.w1 + timedelta(days=7)).isoformat()}T00:00"})
            body = safe_json_body(r)
            if r.status_code == 409 and body.get("error") == "delegation_access_lost":
                self.obs(f"CH.REL access lost after ~{i * self.LOST_POLL:.0f} s: the act-as resolve's calendar "
                         f"denial (409 delegation_access_lost)")
                return "resolve"
            if error_problem(r.status_code, body, 403, "act_as_unavailable", status="access_lost") is None:
                self.obs("CH.REL access already lost when the act-as resolve ran (another calendar path flipped it)")
                return "elsewhere"
            last = f"act-as resolve answered {r.status_code} {str(body)[:200]}"
            self.sleep(self.LOST_POLL)
        raise AssertionError(f"CH.REL: {last} (access not lost {timeout_s:.0f} s after the unshare)")

    # -- M.SOB ----------------------------------------------------------------

    def m_sob(self) -> None:
        # Under SMOKE_TARGET=local the fake is Exchange's admin centre: its
        # control plane makes the operator's two changes, so there is nothing
        # to opt into and nobody to prompt.
        local = _smoke_lib.is_local_target()
        if not (local or sob_requested(dict(os.environ))):
            raise Skip("M.SOB not opted in by the operator: Send on Behalf has no Microsoft Graph API, so "
                       "it needs an operator in Outlook; set DELEGATION_SMOKE_SOB=1 (at a terminal) to run it")

        def operator(text: str, present: bool) -> bool:
            if local:
                fake_send_on_behalf(self.b_addr, self.a, present)
                return True
            return _prompt(text)

        if not operator(f"Remove A's ({self.a}) Send on Behalf permission on B's mailbox "
                        f"({self.b_addr}) (Outlook delegate settings or Exchange admin).", False):
            raise Skip("Send-on-Behalf removal skipped by the operator")
        t0 = int(time.time()) - 5
        tz = self.tz_of_b()
        day = self.w1 + timedelta(days=2)
        self.seed_tasks(1, day, "sob", deadline=day)
        baseline = self.resolve(self.w1)["plan_hash"]
        c_start, c_end = local_slot(day, 10, tz)
        self._conflict_on_b(c_start, c_end, "sob conflict")
        self.wait_for_plan(c_start, baseline, self.replan_timeout())
        deadline = time.monotonic() + 300.0
        route = None
        while time.monotonic() < deadline:
            route = self.state().get("pair_mail_route")
            if route == "delegate":
                break
            self.sleep(15.0)
        bounced = False
        try:
            g = GraphInbox(self.sa)
            try:
                bounced = any("undeliverable" in (m.get("subject") or "").lower() for m in g.since(t0))
            finally:
                g.close()
        except Exception as e:  # observation only
            self.obs(f"M.SOB inbox unreadable: {type(e).__name__}")
        self.obs(f"M.SOB mail_route after removal: {route!r}; bounce in A's inbox: {bounced}")
        operator(f"Give A ({self.a}) Send on Behalf on B's mailbox again.", True)

    # -- D4 -------------------------------------------------------------------

    def d4(self) -> None:
        r = self.sa.request("GET", "/v1/tasks")
        _require(owner_required_problem(r.status_code, safe_json_body(r), [self.a, self.b_subject]))
        own = self.sa.request("POST", "/v1/tasks", on_behalf_of=self.a,
                              json=_task_body(f"{TASK_PREFIX}-own-{self.run_id}", f"{TITLE_PREFIX} own", self.w1))
        if own.status_code not in (200, 201):
            raise AssertionError(f"A naming itself answered {own.status_code} {own.text[:200]}")
        _require(no_acting_for_problem(dict(own.headers)))
        own_id = own.json()["id"]
        try:
            mine = task_ids(safe_json_body(self.sa.request("GET", "/v1/tasks", on_behalf_of=self.a)))
            theirs = task_ids(safe_json_body(self.as_b("GET", "/v1/tasks")))
            if own_id not in mine or own_id in theirs:
                raise AssertionError("A's own task leaked into B's list (or is missing from A's)")
            if self.d2_task not in theirs or self.d2_task in mine:
                raise AssertionError("B's task leaked into A's list (or is missing from B's)")
        finally:
            self.sa.request("DELETE", f"/v1/tasks/{own_id}", on_behalf_of=self.a)

    # -- D5 -------------------------------------------------------------------

    def d5(self) -> None:
        before = self.state()
        t0 = int(time.time()) - 5
        print(f"\n>>> Sign in as B ({self.env.b.expected_email}) in the browser window that opens "
              f"(switch accounts or use a private window).", file=sys.stderr, flush=True)
        bearer, refresh = self.remint(self.env.url, self.env.provider, self.a,
                                      self.env.b.expected_email, self.env.b.client_id)
        self.sb2 = SchedulerClient(Identity(self.env.url, bearer, refresh, self.env.b.expected_email,
                                            self.env.b.client_id))
        r = self.sb2.request("GET", "/v1/whoami")
        if r.status_code != 200:
            raise AssertionError(f"re-minted B whoami answered {r.status_code}")
        if _norm(r.json().get("email")) != _norm(self.b_subject):
            raise AssertionError(f"B signed in as {r.json().get('email')!r}, not the bootstrapped subject "
                                 f"{self.b_subject!r}: a second user")
        names = {self.b_subject, self.env.b.expected_email, self.b_addr, self.env.b_upn} - {None}
        in_list = ", ".join(sql_str(n) for n in names)
        expected = expected_callback(self.env.url, self.env.provider)

        def check() -> str | None:
            s = self.state()
            if s.get("b_sync_credential") is not None:
                return f"credential_subject still {s.get('b_sync_credential')!r}"
            if not s.get("b_channel_id") or s.get("b_channel_id") == before.get("b_channel_id"):
                return f"channel not handed over (before {before.get('b_channel_id')!r}, now {s.get('b_channel_id')!r})"
            if s.get("pair_status") != "active":
                return f"pair is {s.get('pair_status')!r} after B's sign-in"
            n = self.d1.query(f"SELECT COUNT(*) AS n FROM users WHERE subject IN ({in_list})")
            if int(n[0]["n"]) != 1:
                return f"{n[0]['n']} users rows for B's names, expected 1"
            if self.env.provider == "microsoft" and s.get("b_provider_subject") != before.get("pair_anchor"):
                return (f"B's provider_subject {s.get('b_provider_subject')!r} != anchor "
                        f"{before.get('pair_anchor')!r}")
            # B's own channel (sign-in subscribe): Google always pushes;
            # Microsoft on B's own grant, too.
            return channel_armed_problem(s, expected, time.time())

        self.eventually(check, attempts=15, delay=4.0)
        self.d5_channel = self.state().get("b_channel_id")
        # The handover stopped the channel A's credential armed (if one was
        # armed again after CH.REL): the provider must no longer know it.
        old = before.get("b_channel_id")
        if old:
            _require(old_channel_problem(self._old_channel_live(old, before.get("b_resource_id")), old))
        else:
            self.obs("D5 no channel on B before the sign-in (CH.REL released A's and nothing re-armed it): "
                     "no old channel to check")
        self._wait_sign_in_notice(t0)
        if self.env.provider == "microsoft":
            self._d5_private_access()

    def _d5_private_access(self) -> None:
        """Microsoft: B's sign-in re-reads B's own calendarPermissions, which
        list A with private items (P1/P37 ensured it), so the pair moves to
        write_private, and the P37 plan (redacted on read) now shows the
        private title to A acting for B."""
        try:
            self.await_access_role("write_private", 300.0)
        except AssertionError as e:
            raise AssertionError(f"{e}. Likely cause: B's calendarPermissions list A under another address "
                                 f"than A's subject or sign-in address (a v1 limitation: matching uses only "
                                 f"those two), or B's sign-in refresh failed "
                                 f"(sign_in_private_access_refresh_failed)") from None
        if self.p37_covers is None:
            self.obs("D5 no P37 plan to re-read (P37 failed or was skipped): the visible-title half didn't run")
            return
        r = self.as_b("GET", "/v1/plans/latest", params={"covers": self.p37_covers})
        if r.status_code != 200:
            raise AssertionError(f"re-reading the P37 plan answered {r.status_code} {r.text[:200]}")
        plan = (safe_json_body(r) or {}).get("plan") or {}
        _require(snapshot_title_problem(plan.get("render_snapshot"), self.private_title, True,
                                        self.p37_private_start))

    def _wait_sign_in_notice(self, t0: int, timeout_s: float = 120.0) -> None:
        """The sign-in notice B's sign-in sent from B's own mailbox, read with
        B's re-minted token."""
        deadline = time.monotonic() + timeout_s
        last = None
        while True:
            try:
                msgs = sent_mail_since(self.sb2, self.env.provider, t0)
            except _smoke_lib.MailScopeError as e:
                raise AssertionError(f"B's mail can't be read ({e}): turn {MAIL_READ_FLAG[self.env.provider]} "
                                     f"on and re-mint B") from None
            last = sign_in_notice_problem(msgs, self.b_names(), self.a)
            if last is None:
                return
            if time.monotonic() >= deadline:
                raise AssertionError(last)
            self.sleep(10.0)

    # -- M.MSA ----------------------------------------------------------------

    def m_msa(self) -> None:
        if not all(os.environ.get(f"{MSA}_{k}") for k in ("BEARER", "REFRESH", "EXPECTED_EMAIL")):
            raise AssertionError(f"{MSA}_BEARER/{MSA}_REFRESH/{MSA}_EXPECTED_EMAIL missing: "
                                 + _mint_how(MSA, "microsoft", "a personal Microsoft account (MSA)"))
        if self.sc is None:
            self.sc = SchedulerClient(Identity(self.env.url, os.environ[f"{MSA}_BEARER"],
                                               os.environ[f"{MSA}_REFRESH"], os.environ[f"{MSA}_EXPECTED_EMAIL"],
                                               os.environ.get(f"{MSA}_CLIENT_ID", "smoke-cli")))
        r = self.sc.request("GET", "/v1/whoami")
        if r.status_code != 200 or safe_json_body(r).get("provider") != "microsoft":
            raise AssertionError(f"MSA whoami answered {r.status_code} {r.text[:200]}")
        rows = self.d1.query(f"SELECT scopes FROM identity_tokens WHERE account_email = "
                             f"{sql_str(os.environ[f'{MSA}_EXPECTED_EMAIL'])}")
        scopes = rows[0].get("scopes") if rows else None
        granted = has_delegation_scopes("microsoft", scopes)
        # Decision 35: requested, not required, so either grant is a valid
        # sign-in; what the MSA may then do follows from which it got.
        listed = self.listing(self.sc).get("can_act_for")
        if listed != []:
            raise AssertionError(f"the MSA's listActAs can_act_for is {listed!r}, expected [] (it was never shared "
                                 f"a calendar)")
        want_status, want_error = msa_expectation(scopes)
        r = self.sc.request("GET", "/v1/tasks", on_behalf_of=self.b_addr)
        _require(error_problem(r.status_code, safe_json_body(r), want_status, want_error))
        self.obs(f"M.MSA signed in; delegation scopes granted: {granted}; naming B answered "
                 f"{want_status} {want_error}")

    # -- D6 -------------------------------------------------------------------

    def d6(self) -> None:
        tid = self.seed_tasks(1, self.w1, "d6")[0]
        plan = self.resolve(self.w1)
        if not [c for c in plan.get("schedule") or [] if c.get("task_id") == tid]:
            raise AssertionError(f"the D6 task was not scheduled, so no act-as accept link: {plan.get('schedule')}")
        _, link = self.commit_or_confirm(plan["plan_hash"])
        if link is not None:
            page = self.http.get(link)
            before = accept_page_problem(page.status_code, page.text, self.b_names())
            if before:
                self.d6_link = f"act-as accept link already dead before the unshare: {before}"
                link = None
        # Unshare, with B's token from D5 (B signed in again; P1's kept
        # token has expired by now).
        t0 = int(time.time()) - 5
        cal_b = _smoke_lib.make_calendar_client(self.sb2, self.env.provider)
        try:
            self._unshare(cal_b, "D6")
        finally:
            cal_b.close()
        self.await_access_lost(self.d6_lost_timeout())
        self._assert_lost(t0, "D6")
        link_problem = None
        if link is not None:
            page = self.http.get(link)
            link_problem = dead_link_problem(page.status_code, page.text)
            if link_problem is None:
                rows = self.d1.query(f"SELECT committed_at FROM proposed_plans WHERE plan_hash = "
                                     f"{sql_str(plan['plan_hash'])}")
                if not rows or rows[0].get("committed_at"):
                    link_problem = f"the D6 plan is not pending with the access lost: {rows}"
        # Share again.
        t1 = int(time.time()) - 5
        cal_b = _smoke_lib.make_calendar_client(self.sb2, self.env.provider)
        try:
            outcome = self._reshare(cal_b, "D6")
        finally:
            cal_b.close()
        self._wait_reactivated(240.0)
        self._assert_reactivated(t1, "D6")
        if link is not None and link_problem is None:
            page = self.http.get(link)
            again = accept_page_problem(page.status_code, page.text, self.b_names())
            link_problem = None if again is None else f"act-as accept link still dead after the reshare: {again}"
        if link is not None:
            self.d6_link = link_problem
        if outcome is not None:
            self.observe_invite("D6", outcome, t1)

    LOST_POLL = 10.0

    def d6_lost_timeout(self) -> float:
        """How long D6 waits for the unshare to show as access_lost. Two
        Microsoft runs failed at 4 and 15 minutes (ms, 2026-11-05); the cause
        was Optical trusting A's saved calendar-list link, whose canEdit
        outlived the removal, not Exchange (Graph refused A's live reads).
        How long Exchange itself takes is unmeasured, so Microsoft keeps a
        generous ceiling; the wait ends as soon as the loss shows and the
        obs line records the real lag."""
        return 900.0 if self.env.provider == "microsoft" else 240.0

    def await_access_lost(self, timeout_s: float) -> float:
        """Poll act-as until it answers 403 act_as_unavailable{access_lost},
        refreshing A's listing between polls (the listing's re-verify notices
        the loss). Returns the seconds waited and records them, so the
        provider's revocation lag is on file. Counted in polls, not wall
        time, so a stubbed sleep stays deterministic."""
        last = None
        polls = max(1, int(timeout_s / self.LOST_POLL))
        for i in range(polls):
            r = self.as_b("GET", "/v1/tasks")
            last = error_problem(r.status_code, safe_json_body(r), 403, "act_as_unavailable", status="access_lost")
            if last is None:
                waited = i * self.LOST_POLL
                self.obs(f"D6 access lost after ~{waited:.0f} s ({self.env.provider} revocation lag)")
                return waited
            self.listing()  # the listing refresh notices the lost access
            self.sleep(self.LOST_POLL)
        raise AssertionError(f"{last} (still not lost {timeout_s:.0f} s after the unshare)")

    def _wait_reactivated(self, timeout_s: float) -> None:
        deadline = time.monotonic() + timeout_s
        last = "never reactivated"
        while time.monotonic() < deadline:
            r = self.as_b("GET", "/v1/tasks")
            if r.status_code == 200:
                _require(listing_problem(self.listing(), self.b_addr, "active"))
                return
            last = f"act-as answered {r.status_code} {r.text[:200]}"
            self.sleep(15.0)  # the live re-verify runs at most once a minute per pair
        raise AssertionError(last)

    def d6_link_step(self) -> None:
        _require(self.d6_link)

    # -- D7 -------------------------------------------------------------------

    def d7(self) -> None:
        gl = GoogleCalendarList(self.sa)
        try:
            t0 = int(time.time()) - 5
            status = gl.remove(self.b_addr)
            if status not in (200, 204):
                raise AssertionError(f"calendarList.delete answered {status}")
            self.eventually(lambda: listing_problem(self.listing(), self.b_addr, "access_lost"),
                            attempts=10, delay=6.0)
            self._assert_lost(t0, "D7")
            t1 = int(time.time()) - 5
            self._wait_reactivated(240.0)
            self._assert_reactivated(t1, "D7")
            if not gl.present(self.b_addr):
                raise AssertionError("B's calendar is not back in A's calendar list")
        finally:
            gl.close()

    # -- D8 -------------------------------------------------------------------

    def d8(self) -> None:
        t0 = int(time.time()) - 5
        r = self.sa.request("POST", "/admin/offboard", json={"subject": self.a})
        if r.status_code != 200:
            raise AssertionError(f"offboard A answered {r.status_code} {r.text[:200]}")
        self.a_offboarded = True

        def check() -> str | None:
            s = self.state()
            if int(s.get("actor_rows") or 0):
                return f"{s.get('actor_rows')} delegations row(s) of A left after its offboard"
            if s.get("b_channel_id") != self.d5_channel:
                return (f"calendar_sync(B).channel_id is {s.get('b_channel_id')!r} after A's offboard, expected B's "
                        f"own channel from D5 ({self.d5_channel!r}) untouched")
            n = self.d1.query(f"SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = {sql_str(self.b_subject)} "
                              f"AND id = {sql_str(self.d2_task)}")
            if not n or int(n[0]["n"]) != 1:
                return "B's task did not survive A's offboard"
            return None

        self.eventually(check)
        # B, signed in since D5, is told from its own mailbox (offboard.ts).
        self._await_mail(self.sb2, t0, lambda m: notice_problem(m, DELEGATE_OFFBOARDED_SUBJECT, self.b_names(),
                                                                from_names=self.b_names()), "B")

    # -- teardown -------------------------------------------------------------

    def teardown(self) -> list[str]:
        """Undo everything, then re-read it: returns the residue (empty =
        clean), which fails the run."""
        steps: list[tuple[str, Callable[[], None]]] = []
        if self.scopes_to_restore is not None:
            steps.append(("A scopes", lambda: self.d1.execute(
                f"UPDATE identity_tokens SET scopes = {sql_str(self.scopes_to_restore)} "
                f"WHERE account_email = {sql_str(self.a)}")))
        steps.append(("calendar events", self._teardown_events))
        if self.b_subject:
            steps.append(("B's harness tasks", lambda: self.d1.execute(
                f"DELETE FROM tasks WHERE owner_subject = {sql_str(self.b_subject)} "
                f"AND json_extract(body, '$.title') LIKE {sql_str(TITLE_PREFIX + '%')}")))
        steps.append(("A's harness tasks", lambda: self.d1.execute(
            f"DELETE FROM tasks WHERE owner_subject = {sql_str(self.a)} "
            f"AND json_extract(body, '$.title') LIKE {sql_str(TITLE_PREFIX + '%')}")))
        steps.append(("A's channel on B", self._teardown_channel))
        steps.append(("B's sync row A carried", self._teardown_sync_row))
        steps.append(("sharing", self._teardown_sharing))
        steps.append(("delegations", self._teardown_pairs))
        if self.a_offboarded:
            steps.append(("reactivate A", lambda: self.d1.execute(
                f"UPDATE users SET is_active = 1, deactivated_at = NULL WHERE subject = {sql_str(self.a)}")))
        for what, fn in steps:
            try:
                fn()
            except Exception as e:
                print(f"teardown: {what} failed: {type(e).__name__}: {e}", file=sys.stderr)
        try:
            return self.verify_teardown()
        except Exception as e:
            return [f"teardown could not be re-read: {type(e).__name__}: {e}"]

    def _cast(self) -> list[str]:
        return [s for s in dict.fromkeys([self.a, self.b_subject, self.env.b.expected_email, self.b_addr]) if s]

    def _b_owner_names(self) -> list[str]:
        return [s for s in dict.fromkeys([self.b_subject, self.env.b.expected_email, self.b_addr]) if s]

    def _teardown_sync_row(self) -> None:
        """A wiped pair leaves B's calendar_sync row naming A's credential
        (channel-release's columns): forget it as the product would, but only
        once _teardown_channel's stop answered (stopped or already gone).
        Cast owners only."""
        if self.stranded_channel is not None:
            raise AssertionError("A's channel on B was not stopped: keeping B's sync row (see the residue)")
        owners = ", ".join(sql_str(s) for s in self._b_owner_names())
        self.d1.execute(
            "UPDATE calendar_sync SET channel_id = NULL, channel_token = NULL, channel_expires_at = NULL, "
            "channel_resource_id = NULL, channel_callback_url = NULL, next_sync_token = NULL, "
            f"credential_subject = NULL WHERE credential_subject = {sql_str(self.a)} AND owner_subject IN ({owners})")

    def verify_teardown(self) -> list[str]:
        """Re-read what teardown undid: no pair of the cast, A not sharing
        B's calendar, no B sync row carried by A, A active, no harness task."""
        cast = ", ".join(sql_str(s) for s in self._cast())
        owners = ", ".join(sql_str(s) for s in self._b_owner_names())
        pairs = self.d1.query(f"SELECT COUNT(*) AS n FROM delegations WHERE owner_subject IN ({cast}) "
                              f"OR delegate_subject IN ({cast})")
        sync = self.d1.query(f"SELECT COUNT(*) AS residue_sync FROM calendar_sync WHERE credential_subject = "
                             f"{sql_str(self.a)} AND owner_subject IN ({owners})")
        active = self.d1.query(f"SELECT is_active FROM users WHERE subject = {sql_str(self.a)}")
        task_owners = ", ".join(sql_str(s) for s in [self.a, *self._b_owner_names()])
        tasks = self.d1.query(f"SELECT COUNT(*) AS residue_tasks FROM tasks WHERE owner_subject IN ({task_owners}) "
                              f"AND json_extract(body, '$.title') LIKE {sql_str(TITLE_PREFIX + '%')}")
        residue = teardown_residue(
            pairs=int((pairs[0] if pairs else {}).get("n") or 0),
            sharing=self._sharing_residue(),
            sync_rows=int((sync[0] if sync else {}).get("residue_sync") or 0),
            a_active=(active[0] if active else {}).get("is_active"),
            tasks=int((tasks[0] if tasks else {}).get("residue_tasks") or 0),
        )
        if self.stranded_channel is not None:
            ch, res = self.stranded_channel
            args = f"--stop-channels {ch}" + (f" --resource-id {res}" if res else "")
            provider = " --provider microsoft" if self.env.provider == "microsoft" else ""
            residue.append(f"A's channel {ch} on B may still be live: stop it with bin/delegation-smoke.py{provider} "
                           f"{args} (A's token), then clear B's calendar_sync row")
        return residue

    def _sharing_residue(self) -> str | None:
        """A's access to B's calendar re-read with B's own token (D5's, else
        P1's kept one): None when gone or when the harness never shared."""
        if self.b_cal_cached is None and self.sb2 is None:
            return None
        try:
            if self.env.provider == "microsoft":
                cal = (_smoke_lib.make_calendar_client(self.sb2, "microsoft") if self.sb2 is not None
                       else self.b_cal_cached)
                r = _graph_call(cal, "calendarPermissions", "GET", GRAPH_PERMISSIONS, ok=(200,))
                left = [p for p in safe_json_body(r).get("value") or []
                        if _norm((p.get("emailAddress") or {}).get("address")) == _norm(self.a)]
                return f"{self.a} still in B's calendarPermissions ({left[0].get('role')})" if left else None
            cal = _smoke_lib.make_calendar_client(self.sb2, "google") if self.sb2 is not None else self.b_cal_cached
            gl = self._b_acl(cal)
            try:
                r = gl.acl_rule("primary", self.a)
            finally:
                gl.close()
        except Exception as e:
            return f"B's sharing with A unverified ({type(e).__name__}): check it by hand"
        if r.status_code == 404:
            return None
        if r.status_code == 200:
            return f"A still has ACL role {safe_json_body(r).get('role')!r} on B's calendar"
        return f"B's sharing with A unverified (acl.get answered {r.status_code}): check it by hand"

    def _teardown_channel(self) -> None:
        """Stop the push channel (Google) or delete the subscription
        (Microsoft) A armed on B's calendar before the pair is wiped. The
        product stops it through the pair's credential route; once the
        harness deletes the pair straight from D1 nothing can, and the channel
        kept delivering until the provider expired it (dev, 2026-11-03: seven
        live channels on B's calendar)."""
        if not self.b_subject:
            return
        rows = self.d1.query(
            "SELECT channel_id, channel_resource_id, credential_subject FROM calendar_sync "
            f"WHERE owner_subject = {sql_str(self.b_subject)}")
        row = rows[0] if rows else {}
        if row.get("credential_subject") != self.a or not row.get("channel_id"):
            return
        ch, res = row["channel_id"], row.get("channel_resource_id")
        microsoft = self.env.provider == "microsoft"
        # Until a stop answers, the channel may still be live: the sync row
        # keeps its ids (no _teardown_sync_row) and the residue names them.
        self.stranded_channel = (ch, None if microsoft else res)
        if not microsoft and not res:
            raise AssertionError(f"A's channel {ch!r} on B has no resource id: it can't be stopped from here")
        cal = GraphCalendarClient(self.sa) if microsoft else CalendarClient(self.sa)
        try:
            if microsoft:
                stop_graph_subscription(cal, ch)
            else:
                stop_google_channel(cal, ch, res)
        finally:
            cal.close()
        self.stranded_channel = None

    def _b_calendar_client(self):
        if self.sb2 is not None:
            return _smoke_lib.make_calendar_client(self.sb2, self.env.provider)
        if not self.a_offboarded and self.b_subject:
            return self.a_cal_on_b()
        return self.b_cal_cached

    def _teardown_events(self) -> None:
        cal = self._b_calendar_client()
        if cal is None:
            return
        ids = list(self.events_on_b)
        if self.private_event_id:
            # B's own private event, with B's token: after P37 lowers A to
            # writerWithoutPrivateAccess A can't delete it, and a failed P37
            # never restores the role, so these piled up across runs.
            owner_cal = self.b_cal_cached if self.b_cal_cached is not None else cal
            try:
                owner_cal.delete_event(self.private_event_id)
            except Exception as e:
                print(f"teardown: private event {self.private_event_id} not deleted: {type(e).__name__}",
                      file=sys.stderr)
        # B's own local weeks (the tasks are B's); unreadable tz -> every-zone span.
        try:
            b_tz: str | None = self.tz_of_b()
        except Exception:
            b_tz = None
        tmin = _smoke_lib.local_week_span(self.w1, b_tz)[0]
        tmax = _smoke_lib.local_week_span(self.w2, b_tz)[1]
        try:
            for ev in cal.list_events(tmin, tmax):
                cid = _private_props(ev).get("scheduler_chunk_id")
                if isinstance(cid, str) and cid.split("#", 1)[0] in self.b_task_ids:
                    ids.append(ev["id"])
        except Exception as e:
            print(f"teardown: chunk listing failed: {type(e).__name__}", file=sys.stderr)
        for ev_id in dict.fromkeys(ids):
            try:
                cal.delete_event(ev_id)
            except Exception as e:
                print(f"teardown: event {ev_id} not deleted: {type(e).__name__}", file=sys.stderr)

    def _teardown_sharing(self) -> None:
        if self.env.provider == "microsoft":
            self._teardown_graph_delegate()
            return
        cal = None
        if self.sb2 is not None:
            cal = _smoke_lib.make_calendar_client(self.sb2, "google")
        elif self.b_cal_cached is not None:
            cal = self.b_cal_cached
        if cal is None:
            return
        try:
            cal.delete_acl(self.a)
        except Exception:
            print(f"teardown: remove A ({self.a}) from B's calendar sharing in Google Calendar by hand "
                  f"(B's token is gone).", file=sys.stderr)
            raise

    def _teardown_graph_delegate(self) -> None:
        """Remove A as B's delegate through Graph: with B's token from D5 if
        B signed in again, else P1's kept token (about an hour's life). With
        neither (P1 never ran) the harness shared nothing. The printed
        instruction is the last resort, when no token of B's works."""
        tries = []
        if self.sb2 is not None:
            tries.append((lambda: _smoke_lib.make_calendar_client(self.sb2, "microsoft"), True))
        if self.b_cal_cached is not None:
            tries.append((lambda: self.b_cal_cached, False))
        last: Exception | None = None
        for make, owned in tries:
            cal = make()
            try:
                outcome = ensure_graph_delegate(cal, self.a, "absent")
                print(f"teardown: A's delegate entry on B's calendar: {outcome}", file=sys.stderr)
                return
            except Exception as e:
                last = e
            finally:
                if owned:
                    cal.close()
        if last is not None:
            print(f"teardown: in Outlook as B, remove A ({self.a}) as a delegate by hand (no token of B's "
                  f"could: {type(last).__name__}).", file=sys.stderr)
            raise last

    def _teardown_pairs(self) -> None:
        cast = [s for s in dict.fromkeys([self.a, self.b_subject, self.env.b.expected_email, self.b_addr]) if s]
        _load_reset().wipe_delegations(self.env.db_id, self.env.repo_root, cast, dry_run=False)

    def steps(self) -> list[Step]:
        return ladder(self.env.provider, self)


def _load_reset():
    spec = importlib.util.spec_from_file_location("reset_smoke_env_for_delegation", str(_BIN / "reset-smoke-env.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Delegated-access smoke (smoke envs only, never prod or trial).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS),
                   default=os.environ.get("SMOKE_PROVIDER") or "google",
                   help="Provider BOTH identities are signed in under (default: $SMOKE_PROVIDER or google).")
    p.add_argument("--levels", choices=list(LEVELS), default=LEVELS[0],
                   help="The one level, for the smoke runner; the steps aren't separately selectable.")
    p.add_argument("--dry-run", action="store_true",
                   help="print the ladder and exit: no network, no D1, no tokens needed")
    p.add_argument("--stop-channels", default=None, metavar="ID[,ID...]",
                   help="one-off clean-up: with A's token, stop these Google push channels (needs "
                        "--resource-id) or delete these Graph subscription ids (--provider microsoft), "
                        "then exit. For channels earlier runs left live on B's calendar.")
    p.add_argument("--resource-id", default=None,
                   help="the Google resourceId the --stop-channels channels watch (Google only)")
    p.add_argument("--summary-file", default=os.environ.get("SMOKE_SUMMARY_PATH") or None, metavar="PATH",
                   help="also write the summary lines here (default: $SMOKE_SUMMARY_PATH; the smoke runner "
                        "sets it, since it can't capture an interactive run)")
    args = p.parse_args(argv)
    if args.stop_channels and args.provider == "microsoft" and args.resource_id:
        p.error("--resource-id is Google only; Microsoft --stop-channels takes subscription ids")
    if args.stop_channels and args.provider != "microsoft" and not args.resource_id:
        p.error("--stop-channels needs --resource-id")
    return args


def emit_summary(lines: list[str], path: str | None) -> None:
    """Print the summary and, for the smoke runner (which hands this
    interactive harness the real TTY and so captures nothing), write the same
    lines to `path` (--summary-file / SMOKE_SUMMARY_PATH). The file lands on
    disk, so every line is token-scrubbed before it is written."""
    for line in lines:
        print(line)
    if path:
        scrub = sys.modules.get("_smoke_identity_scrub")
        if scrub is None:
            spec = importlib.util.spec_from_file_location(
                "_smoke_identity_scrub", str(Path(__file__).resolve().parent / "_smoke_identity.py"))
            scrub = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = scrub  # its dataclasses resolve through sys.modules
            spec.loader.exec_module(scrub)
        Path(path).write_text("".join(f"{scrub.scrub_secrets(line)}\n" for line in lines), encoding="utf-8")


def _local_stack(environ, url: str) -> bool:
    return _smoke_lib.is_local_target(environ) or _smoke_lib.is_loopback_host(urlsplit(url or "").hostname)


def remint_hint(letter: str, why: str, provider: str, url: str, environ) -> str | None:
    """The end-of-run note telling the operator to re-mint `letter`'s shell
    tokens. None under SMOKE_TARGET=local or for a loopback URL (the local
    stack either way, as _smoke_lib.remint_argv reads it): each local run
    mints its own cast, and a pasted live re-mint against a local worker is
    refused (no browser), as identity-smoke's remint_reminder."""
    if _local_stack(environ, url):
        return None
    return (f"{why}: re-mint {letter} "
            f'(eval "$(bin/mu-smoke-login.py {letter} --provider {provider} --url {url})").')


def rotation_warnings(clients: dict, environ: dict, provider: str, url: str) -> list[str]:
    """One line per identity whose refresh token the run rotated. Refresh is
    single-use, so the shell's copy is now dead and the next run's preflight
    would fail with invalid_grant. Never prints a token. Nothing under
    SMOKE_TARGET=local or for a loopback URL (each local run mints its own
    cast; see remint_hint)."""
    out = []
    if _local_stack(environ, url):
        return out
    for letter, client in clients.items():
        if client is None or not environ.get(f"{letter}_REFRESH"):
            continue
        if getattr(client, "refresh_token", None) != environ.get(f"{letter}_REFRESH"):
            cid = environ.get(f"{letter}_CLIENT_ID")
            flag = f" --client-id {cid}" if cid else ""
            # A is the a-dlg slot: re-mint it as A_DLG, never as a plain A
            # (which every other ladder shares) under the gated client.
            login_letter = A_DLG if letter == "A" else letter
            where = f" ({_dlg_stem(provider)}_*, the smoke runner's {provider}:a-dlg slot)" if letter == "A" else ""
            out.append(f"{letter}'s refresh token rotated during this run, so the shell's copy is dead: re-mint "
                       f'{letter}{where} (eval "$(bin/mu-smoke-login.py {login_letter} --provider {provider} '
                       f'--url {url}{flag})").')
    return out


def stop_channels_mode(provider: str, environ: dict, ids: list[str], resource_id: str) -> int:
    clients, _ = _preflight_clients(provider, environ)
    if "A" not in clients:
        print("--stop-channels needs A's tokens (A_BEARER, A_REFRESH, A_EXPECTED_EMAIL)")
        return 2
    microsoft = provider == "microsoft"
    cal = GraphCalendarClient(clients["A"]) if microsoft else CalendarClient(clients["A"])
    failed = 0
    try:
        for ch in ids:
            try:
                ok = stop_graph_subscription(cal, ch) if microsoft else stop_google_channel(cal, ch, resource_id)
                print(f"{ch}: {'stopped' if ok else 'already gone'}")
            except httpx.HTTPStatusError as e:
                failed += 1
                print(f"{ch}: stop failed {e.response.status_code} {e.response.text[:200]}")
    finally:
        cal.close()
        for line in rotation_warnings(clients, environ, provider, environ.get("SCHEDULER_URL", "")):
            print(line, file=sys.stderr)
    return 1 if failed else 0


def _preflight_clients(provider: str, environ: dict) -> tuple[dict[str, SchedulerClient], object]:
    """The clients and D1 handle the preflight probes with and the run then
    keeps, for whatever the environment supplies. An unsafe target (prod, the
    trial, a mismatched env pair) is refused here, before anything is
    contacted."""
    url = (environ.get("SCHEDULER_URL") or "").rstrip("/")
    db_id = environ.get("D1_DATABASE_ID") or ""
    if url:
        assert_dev_url(url)
    if db_id:
        assert_dev_db(db_id)
    if url and db_id:
        assert_env_consistent(url, db_id)
    clients: dict[str, SchedulerClient] = {}
    for letter in _letters(provider):
        vals = [environ.get(f"{letter}_{k}") for k in ("BEARER", "REFRESH", "EXPECTED_EMAIL")]
        if url and all(vals):
            clients[letter] = SchedulerClient(Identity(url, *vals, environ.get(f"{letter}_CLIENT_ID", "smoke-cli")))
    return clients, (d1_for_db_id(db_id, _BIN.parent) if db_id else None)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    environ = dict(os.environ)
    isatty = sys.stdin.isatty()
    if args.dry_run:
        print(f"delegation-smoke ladder ({args.provider}); A = delegate, B = principal:")
        for step in ladder(args.provider):
            print(f"  {step.label:8} {step.desc}")
        for line in preflight_checklist(args.provider, environ, isatty):
            print(line)
        print("dry run: nothing contacted")
        return 0
    if args.stop_channels:
        ids = [x.strip() for x in args.stop_channels.split(",") if x.strip()]
        return stop_channels_mode(args.provider, environ, ids, args.resource_id)
    clients, d1 = _preflight_clients(args.provider, environ)
    problems = preflight(args.provider, environ, isatty, LiveProbes(environ, args.provider, clients, d1))
    if problems:
        for c in clients.values():
            c.close()
        print(f"PREFLIGHT FAILED ({args.provider}): {len(problems)} item(s) to fix; no step ran.")
        for line in problems:
            print(f"  - {line}")
        return 2
    env = SmokeEnv.from_environ(args.provider)
    sa, sb = clients["A"], clients["B"]
    http = httpx.Client(timeout=30.0, headers={"User-Agent": "optical-delegation-smoke/1"})
    smoke = DelegationSmoke(env, d1=d1, sa=sa, sb=sb, http=http, sc=clients.get(MSA))
    print(f"A={env.a.expected_email} (delegate)  B={env.b.expected_email} (principal, named as "
          f"{env.b_address})  provider={env.provider}  url={env.url}", file=sys.stderr)
    steps = smoke.steps()
    install_termination_handler()
    residue: list[str] = []
    try:
        results = run_steps(steps)
    except KeyboardInterrupt:
        print("interrupted: tearing down (don't interrupt again)", file=sys.stderr, flush=True)
        raise
    finally:
        residue = smoke.teardown() or []
        for c in (sa, sb, smoke.sb2, smoke.sc):
            if c is not None:
                c.close()
        http.close()
    out = format_summary(results, [s.label for s in steps], skip_aware=True)
    if residue:
        out.append(f"teardown incomplete: {'; '.join(residue)}")
    emit_summary(out, args.summary_file)
    for note in smoke.notes:
        print(f"obs: {note}")
    if smoke.b_offboarded and (hint := remint_hint(
            "B", "B's shell tokens were revoked by the P1 offboard", env.provider, env.url, environ)):
        print(hint, file=sys.stderr)
    if not smoke.a_offboarded:
        for line in rotation_warnings({"A": sa}, environ, env.provider, env.url):
            print(line, file=sys.stderr)
    if smoke.a_offboarded and (hint := remint_hint(
            "A", "A was offboarded at D8 (its row reactivated)", env.provider, env.url, environ)):
        print(hint, file=sys.stderr)
    if residue:
        return 1
    return 0 if len(results) == len(steps) and all(r.passed for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
