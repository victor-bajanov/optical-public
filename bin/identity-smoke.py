#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for the admin identity rebind (`POST /admin/identity-rebind`,
runbook §S "Admin rebind"), smoke envs only, never prod.

Account A is the admin (its bearer carries the `admin` scope, as for
multiuser-smoke M7's offboard); account B is a test account that gets rebound
and then signs in again. A is never rebound: a rebind revokes every token of
the account it names, so rebinding A would kill the bearer driving the run.

Steps, each checked in D1 (columns per worker/src/auth/identity-rebind.ts):

  I1  preflight: A and B whoami; A an active admin, B not; B's
      identity_tokens row anchored (provider_subject) with an undrifted
      login_email; the deployment's raw-token flag on; whether the mail-read
      flag is (I8 SKIPs when it isn't) and BOOKING_PAGE_ENABLED is (I7
      SKIPs when it isn't). Read-only
      (this is all --dry-run does).
  I2  seed B: a done marker task, a push channel, a pending_actions row, an
      oauth_codes row, a pending (uncommitted) proposed_plans row, a live
      calendar_feed_tokens row, a delegations row (B the principal of a fake
      delegate), and a pending_actions row and a feed of A's with B as the
      actor; a pending probe task, replan-now as B and the emailed accept
      link read from B's own mailbox (it opens: 200); B's booking page
      published. So the session purge, the accept-link and feed kill, the
      delegation and actor-row deletes, and the data keep are observable.
  I3  refusals: missing/blank subject and a non-JSON body (400
      validation_failed), an unknown subject (404 unknown_subject), B's
      non-admin bearer (403 forbidden_not_admin), and a drifted login_email
      (409 subject_drifted, nothing written; login_email restored).
  I4  rebind B as A: the 200 body.
  I5  after the rebind: anchor cleared, refresh credential wiped (zero
      length; the account is idle until the next sign-in), sync token and
      channel reset, every B token revoked (and nobody else's), codes and
      pending actions gone,
      B's pending plans gone and no live feed left, B's delegations and the
      rows naming B as actor gone (A's other rows untouched), one
      identity_rebind audit row with actor A, B's data kept; B's old bearer
      401s, its old refresh token is refused, A still works. The emailed
      accept link is dead (page 400, form POST 401 invalid_token); B's
      booking page is still up but its one slots read answers 502
      calendar_unavailable (idle until the next sign-in).
  I6  re-mint B (interactive browser sign-in via bin/mu-smoke-login.py; headless
      --local under SMOKE_TARGET=local), with
      login_email NULLed first so the sign-in must write it: the same IdP
      identity re-anchors (provider_subject as before, of the provider's
      shape), a refresh credential stored again, login_email recorded, one
      push channel re-armed with a callback URL, data kept, B sees its
      marker task.
  I7  B's booking page slots answer 200 again (a loud SKIP, never a PASS,
      when BOOKING_PAGE_ENABLED is off).
  I8  the accept-link verdict: PASS when I2 and I5 ran those checks, a loud
      SKIP when the provider's mail-read flag is off (no probe task, no
      replan-now, no mail read then; the rest of the ladder runs).

Cleanup always runs: login_email restored if the drift step or I6 couldn't
confirm it, seeded rows, the marker and probe tasks removed, B's booking-page
row put back as it was, B's push channel re-subscribed with the new bearer
(subscribed must be true), then one D1 read must find no seed left; any
cleanup problem makes the exit code 1. The shell's B tokens are revoked by the run, so re-mint
B afterwards; so are any calendar feeds B had, so re-create those too. `--provider microsoft` runs the same steps with A and B as
Microsoft accounts.
"""
from __future__ import annotations

import argparse
import base64
import html
import importlib.util
import os
import re
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

import httpx

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
assert_dev_db = _smoke_lib.assert_dev_db
assert_dev_url = _smoke_lib.assert_dev_url
assert_env_consistent = _smoke_lib.assert_env_consistent
d1_for_db_id = _smoke_lib.d1_for_db_id
sql_str = _smoke_lib.sql_str
safe_json_body = _smoke_lib.safe_json_body
default_remint = _smoke_lib.default_remint
Step = _smoke_lib.Step
StepResult = _smoke_lib.StepResult
run_steps = _smoke_lib.run_steps
format_summary = _smoke_lib.format_summary
Skip = _smoke_lib.Skip


# What a green run destroys (bin/local-smoke.py's cleanup diff): I4's rebind
# revokes B's sessions and I6 signs B in again, so B's credential and a
# session are back, but the cast's B bearer, the pre-rebind one, is dead
# (re-mint B). Exact, no glob.
LOCAL_SMOKE_DESTROYS = (
    "bearer:whoami:removed:{B}/B_BEARER",
)

REBIND_PATH = "/admin/identity-rebind"
TASK_PREFIX = "id-smoke"
STEPS = ("I1", "I2", "I3", "I4", "I5", "I6", "I7", "I8")
# The registry's single selectable level (bin/_smoke_registry.py); the steps
# depend on each other, so they aren't separately selectable.
LEVELS = ("rebind",)
# D1 read-after-write through `wrangler d1 execute` can lag the worker's own
# write (multiuser M7 hit it), so post-write SQL checks retry.
ATTEMPTS = 6
DELAY_S = 2.0
SEED_TTL = timedelta(hours=1)
# B's replan email lands in B's Sent mail within seconds; poll for 2 minutes.
MAIL_ATTEMPTS = 24
MAIL_DELAY_S = 5.0
# The sign-in arms the push channel too (a Graph subscription validates
# against the worker first), so I6's D1 check waits longer.
REMINT_ATTEMPTS = 15
# The mailbox read I2 needs (B's own raw provider token), per provider.
MAIL_READ_FLAG = {"google": "GOOGLE_GMAIL_READ_SCOPE_ENABLED", "microsoft": "MICROSOFT_MAIL_READ_SCOPE_ENABLED"}
# identity_tokens.provider_subject per provider: Google's userinfo id is
# digits; Microsoft's is "tid:oid", two GUIDs (migration 0037).
ANCHOR_SHAPES = {
    "google": re.compile(r"\d+"),
    "microsoft": re.compile(r"[0-9a-f-]{36}:[0-9a-f-]{36}"),
}
_ACCEPT_URL_RE = r"https?://[^\s\"'<>]+/v1/plans/{hash}/accept\?t=[^\s\"'<>]+"

REBIND_KEYS = {"ok", "subject", "previous_provider", "previous_provider_subject", "login_email", "forced"}
# B's data the rebind and the re-sign-in must keep. tasks isn't counted (the
# recurrence sweep may add occurrences mid-run); the marker task stands in.
# calendar_feed_tokens counts every row, revoked or not: the rebind revokes
# B's feeds (revoked_at) but keeps the rows; b_live_feeds checks the revoke.
FINGERPRINT_COUNT_TABLES = (
    "task_templates", "config_business_hours", "config_weights", "config_contexts",
    "calendar_feed_tokens", "config_booking_page",
)
FINGERPRINT_KEYS = (
    "b_role", "b_active", "b_created_at", "b_home_tz", "b_done_color_id",
    *(f"fp_{t}" for t in FINGERPRINT_COUNT_TABLES),
    "marker_present",
)
_SYNC_COLUMNS = (
    "next_sync_token", "channel_id", "channel_token", "channel_expires_at",
    "channel_resource_id", "channel_callback_url",
)
# The rebind NULLs these six and credential_subject (identity-rebind.ts).
_DIRTY_COLUMNS = (*_SYNC_COLUMNS, "credential_subject")
# What cleanup must leave at zero (read_state aliases).
CLEANUP_KEYS = (
    "marker_present", "probe_task_present", "replan_plan_present", "seeded_pending_present",
    "seeded_code_present", "seeded_plan_present", "seeded_feed_rows", "seeded_delegation_present",
    "seeded_actor_pending_present", "seeded_actor_feed_rows", "seeded_booking_page",
)


@dataclass(frozen=True)
class SmokeEnv:
    url: str
    a: Identity
    b: Identity
    db_id: str
    repo_root: Path
    provider: str = "google"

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
                "REFUSING TO RUN: A and B are the same account. The rebind revokes every "
                "token of B, so B must be a separate test account, never the admin."
            )
        return cls(url=url, a=a, b=b, db_id=db_id,
                   repo_root=Path(__file__).resolve().parent.parent, provider=provider)


# =============================================================================
# State SQL — one row of scalars per read, so each check is one wrangler call
# =============================================================================


def _present(sql_from_where: str | None, alias: str) -> str:
    if sql_from_where is None:
        return f"0 AS {alias}"
    return f"(SELECT COUNT(*) {sql_from_where}) AS {alias}"


def state_sql(a: str, b: str, marker_id: str | None = None, pending_id: str | None = None,
              code_hash: str | None = None, plan_hash: str | None = None,
              feed_id: str | None = None, *, delegate: str | None = None,
              actor_pending_id: str | None = None, actor_feed_id: str | None = None,
              booking_slug: str | None = None, probe_task_id: str | None = None,
              replan_hash: str | None = None) -> str:
    sa, sb = sql_str(a), sql_str(b)
    ident = f"FROM identity_tokens WHERE account_email = {sb}"
    dirty = " OR ".join(f"{c} IS NOT NULL" for c in _DIRTY_COLUMNS)
    not_seeded_pa = "" if actor_pending_id is None else f" AND id != {sql_str(actor_pending_id)}"
    not_seeded_feed = "" if actor_feed_id is None else f" AND id != {sql_str(actor_feed_id)}"
    cols = [
        f"(SELECT role FROM users WHERE subject = {sa}) AS a_role",
        f"(SELECT is_active FROM users WHERE subject = {sa}) AS a_active",
        f"(SELECT role FROM users WHERE subject = {sb}) AS b_role",
        f"(SELECT is_active FROM users WHERE subject = {sb}) AS b_active",
        f"(SELECT created_at FROM users WHERE subject = {sb}) AS b_created_at",
        f"(SELECT home_tz FROM users WHERE subject = {sb}) AS b_home_tz",
        f"(SELECT done_color_id FROM users WHERE subject = {sb}) AS b_done_color_id",
        f"(SELECT COUNT(*) {ident}) AS b_ident_rows",
        f"(SELECT provider {ident}) AS b_provider",
        f"(SELECT provider_subject {ident}) AS b_provider_subject",
        f"(SELECT login_email {ident}) AS b_login_email",
        # The credential's size only, never its bytes: 0 once the rebind
        # wiped it (X''), positive while a grant is stored.
        f"(SELECT length(refresh_token_encrypted) {ident}) AS b_cred_bytes",
        f"(SELECT COUNT(*) FROM oauth_tokens WHERE subject = {sb} AND revoked_at IS NULL) AS b_live_tokens",
        f"(SELECT COUNT(*) FROM oauth_codes WHERE subject = {sb}) AS b_codes",
        f"(SELECT COUNT(*) FROM pending_actions WHERE owner_subject = {sb}) AS b_pending",
        f"(SELECT COUNT(*) FROM proposed_plans WHERE subject = {sb} AND committed_at IS NULL) AS b_pending_plans",
        f"(SELECT COUNT(*) FROM calendar_feed_tokens WHERE owner_subject = {sb} AND revoked_at IS NULL) AS b_live_feeds",
        f"(SELECT COUNT(*) FROM calendar_sync WHERE owner_subject = {sb}) AS b_sync_rows",
        f"(SELECT COUNT(*) FROM calendar_sync WHERE owner_subject = {sb} AND ({dirty})) AS b_sync_dirty",
        f"(SELECT COUNT(*) FROM calendar_sync WHERE owner_subject = {sb} AND channel_id IS NOT NULL) AS b_channels",
        f"(SELECT COUNT(*) FROM calendar_sync WHERE owner_subject = {sb} AND channel_callback_url IS NOT NULL) "
        f"AS b_callback_urls",
        f"(SELECT COUNT(*) FROM delegations WHERE (owner_subject = {sb} OR delegate_subject = {sb})) AS b_delegations",
        f"(SELECT COUNT(*) FROM pending_actions WHERE actor_subject = {sb}) AS b_actor_pending",
        f"(SELECT COUNT(*) FROM calendar_feed_tokens WHERE actor_subject = {sb} AND revoked_at IS NULL) "
        f"AS b_actor_live_feeds",
        # A's own rows outside the seeds: rebinding B must leave them be.
        f"(SELECT COUNT(*) FROM pending_actions WHERE owner_subject = {sa}{not_seeded_pa}) AS a_pending_other",
        f"(SELECT COUNT(*) FROM calendar_feed_tokens WHERE owner_subject = {sa} AND revoked_at IS NULL"
        f"{not_seeded_feed}) AS a_live_feeds_other",
        f"(SELECT COUNT(*) FROM audit_log WHERE subject = {sb} "
        f"AND action IN ('identity_rebind', 'identity_rebind_forced')) AS b_rebind_audits",
        *(f"(SELECT COUNT(*) FROM {t} WHERE owner_subject = {sb}) AS fp_{t}" for t in FINGERPRINT_COUNT_TABLES),
        _present(None if marker_id is None
                 else f"FROM tasks WHERE id = {sql_str(marker_id)} AND owner_subject = {sb}", "marker_present"),
        _present(None if pending_id is None
                 else f"FROM pending_actions WHERE id = {sql_str(pending_id)}", "seeded_pending_present"),
        _present(None if code_hash is None
                 else f"FROM oauth_codes WHERE code_hash = {sql_str(code_hash)}", "seeded_code_present"),
        _present(None if plan_hash is None
                 else f"FROM proposed_plans WHERE plan_hash = {sql_str(plan_hash)}", "seeded_plan_present"),
        _present(None if feed_id is None
                 else f"FROM calendar_feed_tokens WHERE id = {sql_str(feed_id)} AND revoked_at IS NULL",
                 "seeded_feed_live"),
        _present(None if feed_id is None
                 else f"FROM calendar_feed_tokens WHERE id = {sql_str(feed_id)}", "seeded_feed_rows"),
        _present(None if delegate is None
                 else f"FROM delegations WHERE owner_subject = {sb} AND delegate_subject = {sql_str(delegate)}",
                 "seeded_delegation_present"),
        _present(None if actor_pending_id is None
                 else f"FROM pending_actions WHERE id = {sql_str(actor_pending_id)}", "seeded_actor_pending_present"),
        _present(None if actor_feed_id is None
                 else f"FROM calendar_feed_tokens WHERE id = {sql_str(actor_feed_id)} AND revoked_at IS NULL",
                 "seeded_actor_feed_live"),
        _present(None if actor_feed_id is None
                 else f"FROM calendar_feed_tokens WHERE id = {sql_str(actor_feed_id)}", "seeded_actor_feed_rows"),
        _present(None if booking_slug is None
                 else f"FROM config_booking_page WHERE owner_subject = {sb} AND slug = {sql_str(booking_slug)}",
                 "seeded_booking_page"),
        _present(None if probe_task_id is None
                 else f"FROM tasks WHERE id = {sql_str(probe_task_id)} AND owner_subject = {sb}", "probe_task_present"),
        _present(None if replan_hash is None
                 else f"FROM proposed_plans WHERE plan_hash = {sql_str(replan_hash)} AND subject = {sb}",
                 "replan_plan_present"),
    ]
    return "SELECT " + ", ".join(cols)


# =============================================================================
# Pure predicates — each returns the failures (empty = pass)
# =============================================================================


def _provider(value) -> str:
    # NULL reads as google everywhere (identity-store.ts, readRebindTarget).
    return value or "google"


def _has_credential(state: dict) -> bool:
    n = state.get("b_cred_bytes")
    return isinstance(n, int) and n > 0


def _same(email_a, email_b) -> bool:
    return isinstance(email_a, str) and isinstance(email_b, str) and email_a.casefold() == email_b.casefold()


def check_preflight(state: dict, b_email: str, provider: str) -> list[str]:
    errs: list[str] = []
    if state.get("a_role") != "admin" or state.get("a_active") != 1:
        errs.append(f"A is not an active admin (role={state.get('a_role')!r}, "
                    f"is_active={state.get('a_active')!r}); the rebind needs an admin bearer")
    if state.get("b_role") == "admin":
        errs.append("B is an admin: use a non-admin test account (the non-admin refusal "
                    "case runs on B's bearer)")
    if state.get("b_active") != 1:
        errs.append(f"B is not active (is_active={state.get('b_active')!r})")
    if state.get("b_ident_rows") != 1:
        errs.append("B has no identity_tokens row: mint B first")
        return errs
    if _provider(state.get("b_provider")) != provider:
        errs.append(f"B's identity_tokens provider is {_provider(state.get('b_provider'))!r}, "
                    f"not {provider!r}")
    if state.get("b_provider_subject") is None:
        errs.append("B's provider_subject is NULL (a pre-0037 row or an earlier rebind): "
                    "re-mint B so the anchor is set before rebinding it")
    if state.get("b_login_email") is None:
        errs.append("B's login_email is NULL (no sign-in since migration 0046): re-mint B first")
    elif not _same(state.get("b_login_email"), b_email):
        errs.append(f"B's login_email {state.get('b_login_email')!r} differs from its subject "
                    f"{b_email!r} (a renamed account): the plain rebind would answer "
                    f"409 subject_drifted; use an account that was never renamed")
    if not state.get("b_live_tokens"):
        errs.append("B has no live oauth_tokens row")
    if not _has_credential(state):
        errs.append("B has no stored refresh credential (an earlier rebind wiped it): re-mint B first")
    return errs


def check_error_response(status: int, body: dict, want_status: int, want_error: str,
                         what: str) -> str | None:
    if status == want_status and body.get("error") == want_error:
        return None
    return f"{what}: expected {want_status} {want_error}, got {status} {body}"


def check_drift_response(status: int, body: dict, subject: str, drift_email: str) -> str | None:
    want = {"error": "subject_drifted", "subject": subject, "login_email": drift_email}
    if status == 409 and all(body.get(k) == v for k, v in want.items()):
        return None
    return f"drifted login_email: expected 409 {want}, got {status} {body}"


def check_drift_untouched(before: dict, after: dict, drift_email: str) -> list[str]:
    """A 409 subject_drifted refusal writes nothing."""
    errs: list[str] = []
    if after.get("b_provider_subject") != before.get("b_provider_subject"):
        errs.append("drift refusal changed provider_subject")
    if after.get("b_login_email") != drift_email:
        errs.append(f"drift refusal changed login_email (now {after.get('b_login_email')!r})")
    if after.get("b_rebind_audits") != before.get("b_rebind_audits"):
        errs.append("drift refusal wrote an identity_rebind audit row")
    for key, table in (("b_live_tokens", "oauth_tokens"), ("b_pending", "pending_actions"),
                       ("b_codes", "oauth_codes"), ("b_sync_dirty", "calendar_sync"),
                       ("b_pending_plans", "proposed_plans"), ("b_live_feeds", "calendar_feed_tokens"),
                       ("b_delegations", "delegations"), ("b_actor_pending", "pending_actions (actor B)"),
                       ("b_actor_live_feeds", "calendar_feed_tokens (actor B)"),
                       ("a_pending_other", "A's pending_actions"),
                       ("a_live_feeds_other", "A's calendar_feed_tokens")):
        if after.get(key) != before.get(key):
            errs.append(f"drift refusal changed {table} ({before.get(key)!r} -> {after.get(key)!r})")
    return errs


def check_rebind_body(body: dict, subject: str, before: dict) -> list[str]:
    errs: list[str] = []
    if set(body) != REBIND_KEYS:
        errs.append(f"response keys {sorted(body)} != {sorted(REBIND_KEYS)}")
    want = {
        "ok": True,
        "subject": subject,
        "previous_provider": _provider(before.get("b_provider")),
        "previous_provider_subject": before.get("b_provider_subject"),
        "login_email": before.get("b_login_email"),
        "forced": False,
    }
    for key, value in want.items():
        if key in body and body[key] != value:
            errs.append(f"response {key} = {body[key]!r}, expected {value!r}")
    return errs


def _fingerprint_errors(before: dict, after: dict, when: str) -> list[str]:
    return [f"{when}: B's {k} changed ({before.get(k)!r} -> {after.get(k)!r})"
            for k in FINGERPRINT_KEYS if before.get(k) != after.get(k)]


def check_after_rebind(before: dict, after: dict) -> list[str]:
    errs: list[str] = []
    if after.get("b_ident_rows") != 1:
        errs.append("B's identity_tokens row is gone (the row stays, only its credential is wiped)")
    if after.get("b_cred_bytes") != 0:
        errs.append(f"B's refresh credential not wiped (length {after.get('b_cred_bytes')!r}, expected 0): "
                    f"crons would keep refreshing with the previous holder's grant")
    if after.get("b_provider_subject") is not None:
        errs.append("provider_subject not cleared")
    if after.get("b_provider") != before.get("b_provider"):
        errs.append("provider changed")
    if after.get("b_login_email") != before.get("b_login_email"):
        errs.append("login_email changed")
    if after.get("b_sync_rows") != before.get("b_sync_rows"):
        errs.append("calendar_sync rows were added or deleted (only the columns reset)")
    if after.get("b_sync_dirty"):
        errs.append("calendar_sync sync token / push-channel columns not reset")
    if after.get("b_live_tokens"):
        errs.append(f"{after.get('b_live_tokens')} oauth_tokens row(s) of B still live")
    if after.get("b_codes") or after.get("seeded_code_present"):
        errs.append("oauth_codes of B not deleted")
    if after.get("b_pending") or after.get("seeded_pending_present"):
        errs.append("pending_actions of B not deleted")
    # The accept links the previous holder was emailed name these plans.
    if after.get("b_pending_plans") or after.get("seeded_plan_present"):
        errs.append("pending (uncommitted) proposed_plans of B not deleted")
    if after.get("b_live_feeds") or after.get("seeded_feed_live"):
        errs.append(f"{after.get('b_live_feeds')} calendar_feed_tokens row(s) of B still live (not revoked)")
    if after.get("b_delegations") or after.get("seeded_delegation_present"):
        errs.append(f"{after.get('b_delegations')} delegations row(s) naming B (owner or delegate) not deleted")
    if after.get("b_actor_pending") or after.get("seeded_actor_pending_present"):
        errs.append(f"{after.get('b_actor_pending')} pending_actions row(s) with B as actor not deleted")
    if after.get("b_actor_live_feeds") or after.get("seeded_actor_feed_live"):
        errs.append(f"{after.get('b_actor_live_feeds')} calendar_feed_tokens row(s) with B as actor still live")
    for key, what in (("a_pending_other", "A's pending_actions"), ("a_live_feeds_other", "A's calendar_feed_tokens")):
        if after.get(key) != before.get(key):
            errs.append(f"{what} changed ({before.get(key)!r} -> {after.get(key)!r}): the rebind touched A's rows")
    if after.get("b_rebind_audits") != (before.get("b_rebind_audits") or 0) + 1:
        errs.append(f"expected exactly one new identity_rebind audit row "
                    f"({before.get('b_rebind_audits')!r} -> {after.get('b_rebind_audits')!r})")
    if after.get("a_role") != before.get("a_role") or after.get("a_active") != before.get("a_active"):
        errs.append("A's users row changed")
    errs += _fingerprint_errors(before, after, "after rebind")
    return errs


def check_audit_row(row: dict | None, a_subject: str) -> list[str]:
    if row is None:
        return ["no identity_rebind audit row"]
    want = {"action": "identity_rebind", "table_name": "identity_tokens", "source": "admin",
            "actor": a_subject}
    return [f"audit {k} = {row.get(k)!r}, expected {v!r}" for k, v in want.items() if row.get(k) != v]


def check_old_bearer_refusal(status: int, body: dict) -> str | None:
    """requireBearer: revoked_token for a revoked row (expired_token would mean
    it lapsed, which proves nothing about the rebind)."""
    if status == 401 and body.get("error") == "revoked_token":
        return None
    return f"B's old bearer: expected 401 revoked_token on /v1/whoami, got {status} {body.get('error')!r}"


def check_old_refresh_refusal(status: int, body: dict) -> str | None:
    """/oauth/token refuses a revoked refresh token with invalid_grant
    "revoked". Only the error fields are echoed: a 200 body carries tokens."""
    if status == 400 and body.get("error") == "invalid_grant" and body.get("error_description") == "revoked":
        return None
    return (f"B's old refresh token: expected 400 invalid_grant (revoked), got {status} "
            f"{body.get('error')!r} {body.get('error_description')!r}")


def check_after_remint(before: dict, after: dict, b_email: str, provider: str) -> list[str]:
    """`before` is B's state just before the rebind."""
    errs: list[str] = []
    anchor = after.get("b_provider_subject")
    if after.get("b_provider_subject") != before.get("b_provider_subject"):
        errs.append(f"provider_subject {after.get('b_provider_subject')!r} is not the "
                    f"pre-rebind anchor {before.get('b_provider_subject')!r}")
    shape = ANCHOR_SHAPES.get(provider)
    if isinstance(anchor, str) and shape is not None and not shape.fullmatch(anchor):
        errs.append(f"provider_subject {anchor!r} is not the {provider} anchor shape ({shape.pattern})")
    if after.get("b_channels") != 1:
        errs.append(f"expected exactly one push channel re-armed by the sign-in, found {after.get('b_channels')!r}")
    if not after.get("b_callback_urls"):
        errs.append("calendar_sync.channel_callback_url is NULL after the sign-in re-armed the channel")
    if after.get("b_provider") != before.get("b_provider"):
        errs.append(f"provider changed ({before.get('b_provider')!r} -> {after.get('b_provider')!r})")
    if not _same(after.get("b_login_email"), b_email):
        errs.append(f"login_email {after.get('b_login_email')!r} is not B's email {b_email!r}")
    if not after.get("b_live_tokens"):
        errs.append("no live oauth_tokens row for B after the re-mint")
    if not _has_credential(after):
        errs.append(f"no refresh credential stored for B after the re-mint "
                    f"(length {after.get('b_cred_bytes')!r})")
    errs += _fingerprint_errors(before, after, "after re-mint")
    return errs


def deployment_problems(deployed: dict, provider: str) -> list[str]:
    """Hard requirements on the deployment. The mail-read flag is soft
    (mail_read_enabled): without it only the accept-link checks SKIP."""
    errs: list[str] = []
    if deployed.get("CALENDAR_RAW_TOKEN_ENABLED") != "true":
        errs.append('CALENDAR_RAW_TOKEN_ENABLED is not "true" on this deployment: I2 reads B\'s mailbox '
                    "through GET /v1/calendar-access-token")
    return errs


def mail_read_enabled(deployed: dict, provider: str) -> bool:
    """Whether I2 can read the emailed accept link from B's own mailbox (a
    Google run where GOOGLE_GMAIL_READ_SCOPE_ENABLED is off can't)."""
    return deployed.get(MAIL_READ_FLAG[provider]) == "true"


def booking_page_enabled(deployed: dict) -> bool:
    return deployed.get("BOOKING_PAGE_ENABLED") == "true"


def check_replan_sent(status: int, body: dict) -> tuple[str | None, str | None]:
    """replan-now as B produced a plan and emailed its accept link.
    Returns (error, plan_hash). The body's render model is never echoed."""
    if status != 200:
        return f"replan-now as B: expected 200, got {status} {body.get('error')!r}", None
    if body.get("replanned") is not True:
        why = {k: body.get(k) for k in ("reason", "unsat", "solver_error") if k in body}
        return (f"replan-now as B produced no plan ({why}): the probe task must change B's current week "
                f"(run Mon-Thu, when the week has room)"), None
    plan_hash = body.get("plan_hash")
    if not isinstance(plan_hash, str) or not plan_hash:
        return "replan-now as B: replanned but no plan_hash in the body", None
    if body.get("email_sent") is not True:
        return f"replan-now as B sent no email (email_skipped={body.get('email_skipped')!r})", None
    return None, plan_hash


def find_accept_url(text: str | None, plan_hash: str) -> str | None:
    m = re.search(_ACCEPT_URL_RE.format(hash=re.escape(plan_hash)), html.unescape(text or ""))
    return m.group(0) if m else None


def _addr(value: str | None) -> str:
    m = re.search(r"<([^>]+)>", value or "")
    return (m.group(1) if m else (value or "")).strip().casefold()


def gmail_fields(msg: dict) -> dict:
    """A Gmail users.messages.get (format=full) as {to, subject, text}."""
    payload = msg.get("payload") or {}
    hdrs = {h.get("name", "").lower(): h.get("value", "") for h in payload.get("headers") or []}
    texts: list[str] = []

    def walk(part: dict) -> None:
        data = (part.get("body") or {}).get("data")
        if data and str(part.get("mimeType", "")).startswith("text/"):
            texts.append(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode("utf-8", errors="replace"))
        for sub in part.get("parts") or []:
            walk(sub)

    walk(payload)
    return {"to": [_addr(x) for x in hdrs.get("to", "").split(",") if x.strip()],
            "subject": hdrs.get("subject", ""), "text": "\n".join(texts)}


def graph_fields(msg: dict) -> dict:
    """A Graph message resource as {to, subject, text}."""
    return {"to": [_addr((r.get("emailAddress") or {}).get("address")) for r in msg.get("toRecipients") or []],
            "subject": msg.get("subject") or "", "text": (msg.get("body") or {}).get("content") or ""}


def sent_mail_since(sched, provider: str, epoch: int) -> list[dict]:
    """The bearer holder's sent mail since `epoch`, as {to, subject, text}.
    The replan email goes from B's mailbox to B, so it is in B's Sent mail."""
    if provider == "microsoft":
        g = _smoke_lib.GraphMailClient(sched)
        try:
            return [graph_fields(m) for m in g.list_sent_since(epoch)]
        finally:
            g.close()
    gm = _smoke_lib.GmailClient(sched)
    try:
        return [gmail_fields(gm.get_message(m["id"])) for m in gm.list_messages(f"in:sent after:{epoch}")[:25]]
    finally:
        gm.close()


def check_accept_page_dead(status: int) -> str | None:
    """The GET confirm page renders an error page (400) once the link's
    identity anchor no longer holds (planning/accept.ts)."""
    if status == 400:
        return None
    return f"the emailed accept link's page: expected 400 (link no longer valid) after the rebind, got {status}"


def check_accept_link_dead(status: int, body: dict) -> str | None:
    """The emailed form's POST: refused 401 invalid_token before any commit."""
    if status == 401 and body.get("error") == "invalid_token":
        return None
    return f"the emailed accept link's POST: expected 401 invalid_token after the rebind, got {status} {body.get('error')!r}"


def check_slots_idle(status: int, body: dict) -> str | None:
    """While B's credential is wiped the page's calendar read fails."""
    if status == 502 and body.get("error") == "calendar_unavailable":
        return None
    return f"booking page slots while B is idle: expected 502 calendar_unavailable, got {status} {body.get('error')!r}"


def check_slots_live(status: int, body: dict) -> str | None:
    if status == 200 and isinstance(body.get("slots"), list):
        return None
    return f"booking page slots after B's sign-in: expected 200 with a slots list, got {status} {body.get('error')!r}"


def check_cleanup(state: dict) -> list[str]:
    return [f"cleanup left {k}={state.get(k)!r} (expected 0)" for k in CLEANUP_KEYS if state.get(k) != 0]


def booking_restore_sql(b: str, slug: str, prior: dict | None) -> str:
    """Undo I2's publish, guarded on the slug I2 set: delete the row when B
    had none, else put B's own slug and body back."""
    where = f"WHERE owner_subject = {sql_str(b)} AND slug = {sql_str(slug)}"
    if prior is None:
        return f"DELETE FROM config_booking_page {where}"
    old_slug = "NULL" if prior.get("slug") is None else sql_str(prior["slug"])
    return f"UPDATE config_booking_page SET slug = {old_slug}, body = {sql_str(prior.get('body') or '{}')} {where}"


def exit_code(results: list[StepResult], labels: list[str], cleanup_errors: list[str]) -> int:
    ok = len(results) == len(labels) and all(r.passed for r in results)
    return 0 if ok and not cleanup_errors else 1


def summary_lines(results: list[StepResult], labels: list[str] | tuple[str, ...] = STEPS) -> list[str]:
    """Skip-aware: I7's SKIP is counted as a skip, never a pass."""
    return format_summary(results, list(labels), skip_aware=True)


def eventually(check: Callable[[], list[str]], attempts: int = ATTEMPTS, delay: float = DELAY_S,
               sleep: Callable[[float], None] = time.sleep) -> list[str]:
    errs = check()
    for _ in range(attempts - 1):
        if not errs:
            break
        sleep(delay)
        errs = check()
    return errs


# =============================================================================
# Steps
# =============================================================================


def _iso_ms(when: datetime) -> str:
    """The worker's own timestamp shape (Date.toISOString), so text compares hold."""
    return when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{when.microsecond // 1000:03d}Z"


def _drift_email() -> str:
    return f"{TASK_PREFIX}-drift-{uuid.uuid4().hex[:12]}@example.invalid"


def _unknown_subject() -> str:
    return f"{TASK_PREFIX}-unknown-{uuid.uuid4().hex[:12]}@example.invalid"


def signin_prompt(b_email: str, environ=os.environ) -> str:
    """I6's line before the re-mint: a browser sign-in live, headless (the
    fake IdP) under SMOKE_TARGET=local."""
    if _smoke_lib.is_local_target(environ):
        return f"\n>>> Signing B ({b_email}) in again headlessly (local fake IdP)."
    return (f"\n>>> Sign in as B ({b_email}) in the browser window that opens "
            f"(switch accounts or use a private window so you don't reuse A's session).")


def _require(errs: list[str]) -> None:
    if errs:
        raise AssertionError("; ".join(errs))


class IdentitySmoke:
    def __init__(self, env: SmokeEnv, d1, sa, sb, http, remint, sleep=time.sleep,
                 deployed_vars: Callable[[], dict] | None = None,
                 read_sent_mail: Callable[[int], list[dict]] | None = None):
        self.env = env
        self.d1 = d1
        self.sa = sa
        self.sb = sb
        self.http = http
        self.remint = remint
        self.sleep = sleep
        self.before: dict = {}
        self.marker_id: str | None = None
        self.pending_id: str | None = None
        self.code_hash: str | None = None
        self.plan_hash: str | None = None
        self.feed_id: str | None = None
        # I2's other seeds: a delegations row naming B as the principal of a
        # fake delegate, A's pending action and feed with B as the actor, the
        # probe task, its replan's plan and accept link, B's booking page.
        self.delegate: str | None = None
        self.actor_pending_id: str | None = None
        self.actor_feed_id: str | None = None
        self.probe_task_id: str | None = None
        self.replan_hash: str | None = None
        self.accept_url: str | None = None
        self.booking_slug: str | None = None
        self.booking_prior: dict | None = None
        self.booking_duration: int | None = None
        self.booking_enabled: bool | None = None
        # Set in I1; off = the accept-link checks don't run and I8 SKIPs.
        self.mail_read_enabled: bool | None = None
        self.accept_link_dead_checked = False
        self.deployed_vars = deployed_vars
        self.read_sent_mail = read_sent_mail
        # (subject, drift value) while a drift UPDATE may still be in D1.
        self.login_email_to_restore: tuple[str, str] | None = None
        # True from I6's NULL until the sign-in is seen writing it back.
        self.login_email_nulled = False
        self.original_login_email: str | None = None
        self.rebind_attempted = False
        self.old_b_tokens: tuple[str, str] | None = None
        self.old_b_hashes: list[str] = []
        self.sb2 = None
        self.make_client: Callable[[Identity], object] = SchedulerClient

    @property
    def a_email(self) -> str:
        return self.env.a.expected_email

    @property
    def b_email(self) -> str:
        return self.env.b.expected_email

    def read_state(self) -> dict:
        rows = self.d1.query(state_sql(
            self.a_email, self.b_email, self.marker_id, self.pending_id, self.code_hash, self.plan_hash,
            self.feed_id, delegate=self.delegate, actor_pending_id=self.actor_pending_id,
            actor_feed_id=self.actor_feed_id, booking_slug=self.booking_slug, probe_task_id=self.probe_task_id,
            replan_hash=self.replan_hash))
        return rows[0] if rows else {}

    def _eventually(self, check: Callable[[], list[str]], attempts: int = ATTEMPTS) -> list[str]:
        return eventually(check, attempts=attempts, sleep=self.sleep)

    def _rebind(self, sched, **kw):
        r = sched.request("POST", REBIND_PATH, **kw)
        return r.status_code, safe_json_body(r)

    # -- I1 -------------------------------------------------------------------

    def preflight(self) -> None:
        for who, sched, ident in (("A", self.sa, self.env.a), ("B", self.sb, self.env.b)):
            try:
                r = sched.request("GET", "/v1/whoami")
            except _smoke_lib.RefreshRejected as e:
                raise AssertionError(_smoke_lib.refresh_rejected_message(e, who, self.env.provider)) from None
            if r.status_code != 200:
                raise AssertionError(f"{who} whoami: {r.status_code} {r.text[:200]}")
            err, warning = _smoke_lib.check_whoami_body(safe_json_body(r), ident.expected_email,
                                                        self.env.provider, who)
            if err:
                raise AssertionError(f"{who}: {err}")
            if warning:
                print(f"identity {who}: {warning}", file=sys.stderr)
        self.before = self.read_state()
        _require(check_preflight(self.before, self.b_email, self.env.provider))
        self.original_login_email = self.before["b_login_email"]
        if self.deployed_vars is None:
            raise AssertionError("no reader for the deployment's vars")
        deployed = self.deployed_vars()
        _require(deployment_problems(deployed, self.env.provider))
        self.booking_enabled = booking_page_enabled(deployed)
        self.mail_read_enabled = mail_read_enabled(deployed, self.env.provider)
        if not self.mail_read_enabled:
            print(f'identity: {MAIL_READ_FLAG[self.env.provider]} is not "true" here: the accept-link checks '
                  "will not run and I8 reports SKIP", file=sys.stderr)
        if not self.booking_enabled:
            print('identity: BOOKING_PAGE_ENABLED is not "true" here: the booking-page checks will not run '
                  "and I7 reports SKIP", file=sys.stderr)

    # -- I2 -------------------------------------------------------------------

    def seed(self) -> None:
        tag = uuid.uuid4().hex[:12]
        r = self.sb.request("POST", "/v1/tasks", json={
            "title": f"[{TASK_PREFIX}] rebind marker", "context": "deep", "priority": 10,
            "earliest_start": f"{date.today().isoformat()}T00:00", "deadline": None,
            "preferred_windows": [], "dependencies": [], "pinned_at": None, "duration_minutes": 15,
            "source": {"kind": "mcp", "external_id": f"{TASK_PREFIX}-{tag}"},
            # done: nothing ever schedules it, so it can't land on B's calendar.
            "status": "done",
        })
        if r.status_code not in (200, 201):
            raise AssertionError(f"marker task: {r.status_code} {r.text[:200]}")
        self.marker_id = r.json()["id"]
        # `subscribed` is true when a live channel is stored after the call,
        # including one B's sign-in already made; false means B has no working
        # push channel. The D1 read in seeded() below checks the row as well.
        r = self.sb.request("POST", "/v1/webhook/subscribe")
        if r.status_code != 200 or r.json().get("subscribed") is not True:
            raise AssertionError(f"push subscribe: {r.status_code} {r.text[:200]}")
        # A confirm link and an unredeemed authorization code, as a connected
        # client would leave them. The code hash has no preimage, so it can't
        # be redeemed.
        # Both expire an hour out (the run takes minutes): a run killed before
        # the rebind leaves rows the sweeps remove, rather than one holding a
        # slot of B's pending-action cap for ever.
        now = datetime.now(timezone.utc)
        created, expires = _iso_ms(now), _iso_ms(now + SEED_TTL)
        self.pending_id = f"{TASK_PREFIX}-pa-{tag}"
        self.d1.execute(
            "INSERT INTO pending_actions (id, owner_subject, op, payload, summary, created_at, expires_at, consumed_at) "
            f"VALUES ({sql_str(self.pending_id)}, {sql_str(self.b_email)}, 'identity-smoke.noop', '{{}}', '{{}}', "
            f"{sql_str(created)}, {sql_str(expires)}, NULL)"
        )
        self.code_hash = f"{TASK_PREFIX}-code-{tag}"
        self.d1.execute(
            "INSERT INTO oauth_codes (code_hash, client_id, kind, scopes, expires_at, subject) "
            f"VALUES ({sql_str(self.code_hash)}, {sql_str(self.env.b.client_id)}, 'auth', 'scheduler:read', "
            f"{sql_str(expires)}, {sql_str(self.b_email)})"
        )
        # A pending plan an emailed accept link would name, for a long-past
        # week so no accept page or resolve treats it as a live week, and a
        # live feed whose token hash has no preimage (it can't be fetched).
        self.plan_hash = f"{TASK_PREFIX}-plan-{tag}"
        ws, we = "2000-01-03T00:00:00Z", "2000-01-10T00:00:00Z"
        body = f'{{"schedule":[],"dropped":[],"window":{{"start":"{ws}","end":"{we}"}}}}'
        self.d1.execute(
            "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, "
            f"window_start, window_end) VALUES ({sql_str(self.plan_hash)}, {sql_str(body)}, {sql_str(created)}, "
            f"{sql_str(expires)}, NULL, {sql_str(self.b_email)}, {sql_str(ws)}, {sql_str(we)})"
        )
        self.feed_id = f"{TASK_PREFIX}-feed-{tag}"
        self.d1.execute(
            "INSERT INTO calendar_feed_tokens (id, owner_subject, token_hash, label, reveal_rules, created_at) "
            f"VALUES ({sql_str(self.feed_id)}, {sql_str(self.b_email)}, {sql_str(f'{TASK_PREFIX}-feed-hash-{tag}')}, "
            f"{sql_str(f'{TASK_PREFIX}-{tag}')}, '[]', {sql_str(created)})"
        )
        # B as the principal of a delegate that doesn't exist (.invalid): the
        # rebind deletes every pair naming B, either way round.
        self.delegate = f"{TASK_PREFIX}-del-{tag}@example.invalid"
        self.d1.execute(
            "INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, created_at) "
            f"VALUES ({sql_str(self.b_email)}, {sql_str(self.delegate)}, {sql_str(self.env.provider)}, "
            f"{sql_str(self.b_email)}, 'active', {sql_str(created)})"
        )
        # The actor branches (0050/0051): a confirm link and a feed of A's
        # that B issued acting for A. The rebind deletes and revokes them;
        # A's own rows stay (a_pending_other / a_live_feeds_other).
        self.actor_pending_id = f"{TASK_PREFIX}-apa-{tag}"
        self.d1.execute(
            "INSERT INTO pending_actions (id, owner_subject, actor_subject, op, payload, summary, created_at, "
            f"expires_at, consumed_at) VALUES ({sql_str(self.actor_pending_id)}, {sql_str(self.a_email)}, "
            f"{sql_str(self.b_email)}, 'identity-smoke.noop', '{{}}', '{{}}', {sql_str(created)}, "
            f"{sql_str(expires)}, NULL)"
        )
        self.actor_feed_id = f"{TASK_PREFIX}-afeed-{tag}"
        self.d1.execute(
            "INSERT INTO calendar_feed_tokens (id, owner_subject, actor_subject, token_hash, label, reveal_rules, "
            f"created_at) VALUES ({sql_str(self.actor_feed_id)}, {sql_str(self.a_email)}, {sql_str(self.b_email)}, "
            f"{sql_str(f'{TASK_PREFIX}-afeed-hash-{tag}')}, {sql_str(f'{TASK_PREFIX}-{tag}')}, '[]', "
            f"{sql_str(created)})"
        )
        if self.mail_read_enabled:
            self._seed_accept_link(tag)
        if self.booking_enabled:
            self._publish_booking_page(tag)

        def seeded() -> list[str]:
            self.before = self.read_state()
            s = self.before
            errs = []
            if not s.get("marker_present"):
                errs.append("marker task not in D1")
            if not s.get("b_channels"):
                errs.append("no push channel in calendar_sync")
            if not s.get("seeded_pending_present"):
                errs.append("seeded pending_actions row missing")
            if not s.get("seeded_code_present"):
                errs.append("seeded oauth_codes row missing")
            if not s.get("seeded_plan_present"):
                errs.append("seeded proposed_plans row missing")
            if not s.get("seeded_feed_live"):
                errs.append("seeded calendar_feed_tokens row missing or not live")
            if not s.get("seeded_delegation_present"):
                errs.append("seeded delegations row missing")
            if not s.get("seeded_actor_pending_present"):
                errs.append("seeded pending_actions row (actor B) missing")
            if not s.get("seeded_actor_feed_live"):
                errs.append("seeded calendar_feed_tokens row (actor B) missing or not live")
            if self.probe_task_id and not s.get("probe_task_present"):
                errs.append("probe task not in D1")
            if self.replan_hash and not s.get("replan_plan_present"):
                errs.append("the replan's pending plan not in D1")
            if self.booking_slug and not s.get("seeded_booking_page"):
                errs.append("B's booking page row (the seeded slug) missing")
            return errs

        _require(self._eventually(seeded))

    def _seed_accept_link(self, tag: str) -> None:
        """A pending probe task, replan-now as B, and the accept link the
        replan email carries, read from B's own mailbox. It opens now; I5
        checks the rebind killed it."""
        r = self.sb.request("POST", "/v1/tasks", json={
            "title": f"[{TASK_PREFIX}] accept-link probe", "context": "deep", "priority": 10,
            "earliest_start": f"{date.today().isoformat()}T00:00", "deadline": None,
            "preferred_windows": [], "dependencies": [], "pinned_at": None, "duration_minutes": 15,
            "source": {"kind": "mcp", "external_id": f"{TASK_PREFIX}-acc-{tag}"},
        })
        if r.status_code not in (200, 201):
            raise AssertionError(f"probe task: {r.status_code} {r.text[:200]}")
        self.probe_task_id = r.json()["id"]
        since = int(time.time()) - 5
        r = self.sb.request("POST", "/v1/replan-now", params={"force": "true"})
        err, plan_hash = check_replan_sent(r.status_code, safe_json_body(r))
        if err:
            raise AssertionError(err)
        self.replan_hash = plan_hash
        self.accept_url = self._await_accept_url(plan_hash, since)
        r = self.http.get(self.accept_url)
        if r.status_code != 200:
            raise AssertionError(f"the emailed accept link answered {r.status_code} before the rebind (expected 200)")

    def _await_accept_url(self, plan_hash: str, since: int) -> str:
        if self.read_sent_mail is None:
            raise AssertionError("no reader for B's mailbox")
        for attempt in range(MAIL_ATTEMPTS):
            for m in self.read_sent_mail(since):
                url = find_accept_url(m.get("text"), plan_hash)
                if url:
                    if self.b_email.casefold() not in [t.casefold() for t in m.get("to") or []]:
                        raise AssertionError(f"the accept link for plan {plan_hash} was mailed to "
                                             f"{m.get('to')}, not B ({self.b_email})")
                    return url
            if attempt < MAIL_ATTEMPTS - 1:
                self.sleep(MAIL_DELAY_S)
        raise AssertionError(f"no mail in B's Sent mail carries the accept link for plan {plan_hash} "
                             f"({MAIL_ATTEMPTS * MAIL_DELAY_S:.0f}s)")

    def _publish_booking_page(self, tag: str) -> None:
        """Publish B's booking page under a run-unique slug, remembering B's
        own row (if any) so cleanup puts it back."""
        rows = self.d1.query(f"SELECT slug, body FROM config_booking_page WHERE owner_subject = {sql_str(self.b_email)}")
        self.booking_prior = rows[0] if rows else None
        self.booking_slug = f"{TASK_PREFIX}-{tag}"
        r = self.sb.request("PUT", "/v1/booking-page", json={"enabled": True, "slug": self.booking_slug})
        if r.status_code == 202:
            raise AssertionError("publishing B's booking page waits for an emailed confirmation: B's client is "
                                 "listed in AGENT_CONFIRM_CLIENT_IDS on this deployment")
        body = safe_json_body(r)
        if r.status_code != 200:
            raise AssertionError(f"publish B's booking page: {r.status_code} {body.get('error')!r}")
        durations = body.get("durations_minutes")
        if not isinstance(durations, list) or not durations:
            raise AssertionError(f"B's booking page offers no durations ({durations!r})")
        self.booking_duration = durations[0]

    # -- I3 -------------------------------------------------------------------

    def check_refusals(self) -> None:
        unknown = _unknown_subject()
        cases = (
            ("missing subject", dict(json={}), 400, "validation_failed"),
            ("blank subject", dict(json={"subject": "   "}), 400, "validation_failed"),
            ("non-JSON body", dict(content=b"not json"), 400, "validation_failed"),
            ("unknown subject", dict(json={"subject": unknown}), 404, "unknown_subject"),
        )
        for what, kw, want_status, want_error in cases:
            status, body = self._rebind(self.sa, **kw)
            if status == 200:
                self.rebind_attempted = True
            err = check_error_response(status, body, want_status, want_error, what)
            if err:
                raise AssertionError(err)
        # Aimed at a subject that doesn't exist, so a broken admin gate
        # answers 404 rather than rebinding anything.
        status, body = self._rebind(self.sb, json={"subject": unknown})
        err = check_error_response(status, body, 403, "forbidden_not_admin", "non-admin bearer")
        if err:
            raise AssertionError(err)

    def check_drift(self) -> None:
        drift = _drift_email()
        subject = self.b_email
        self.login_email_to_restore = (subject, drift)
        self.d1.execute(f"UPDATE identity_tokens SET login_email = {sql_str(drift)} "
                        f"WHERE account_email = {sql_str(subject)}")
        try:
            status, body = self._rebind(self.sa, json={"subject": subject})
            if status == 200:
                self.rebind_attempted = True
            err = check_drift_response(status, body, subject, drift)
            if err:
                raise AssertionError(err)
            _require(self._eventually(lambda: check_drift_untouched(self.before, self.read_state(), drift)))
        finally:
            self._restore_login_email()
        if self.login_email_to_restore is not None:
            raise AssertionError("could not confirm login_email was restored after the drift case")

    def _restore_login_email(self) -> None:
        if self.login_email_to_restore is not None:
            subject, drift = self.login_email_to_restore
            # CAS on the drift value: a sign-in that landed meanwhile wrote the
            # real address, which must not be clobbered.
            self.d1.execute(f"UPDATE identity_tokens SET login_email = {sql_str(self.original_login_email or subject)} "
                            f"WHERE account_email = {sql_str(subject)} AND login_email = {sql_str(drift)}")

            def restored() -> list[str]:
                got = self.read_state().get("b_login_email")
                return [] if got != drift else ["login_email still the drift value"]

            if not self._eventually(restored):
                self.login_email_to_restore = None
        if self.login_email_nulled:
            # CAS on NULL: a sign-in that landed wrote the verified address.
            self.d1.execute(f"UPDATE identity_tokens SET login_email = "
                            f"{sql_str(self.original_login_email or self.b_email)} WHERE account_email = "
                            f"{sql_str(self.b_email)} AND login_email IS NULL")

            def back() -> list[str]:
                return [] if self.read_state().get("b_login_email") is not None else ["login_email still NULL"]

            if not self._eventually(back):
                self.login_email_nulled = False

    def refusals(self) -> None:
        self.check_refusals()
        self.check_drift()

    # -- I4 -------------------------------------------------------------------

    def rebind_b(self) -> None:
        if _same(self.b_email, self.a_email):
            raise AssertionError("refusing to rebind A")
        self.before = self.read_state()
        self.old_b_tokens = (self.sb.bearer, self.sb.refresh_token)
        rows = self.d1.query(f"SELECT hashed_token FROM oauth_tokens WHERE subject = {sql_str(self.b_email)} "
                             "AND revoked_at IS NULL")
        self.old_b_hashes = [r["hashed_token"] for r in rows]
        self.rebind_attempted = True
        # Trimmed and case-folded on the way in; the response names the stored subject.
        status, body = self._rebind(self.sa, json={"subject": f" {self.b_email.upper()} "})
        if status != 200:
            raise AssertionError(f"rebind: expected 200, got {status} {body}")
        _require(check_rebind_body(body, self.b_email, self.before))

    # -- I5 -------------------------------------------------------------------

    def after_rebind(self) -> None:
        _require(self._eventually(lambda: check_after_rebind(self.before, self.read_state())))
        row = self.d1.query(
            f"SELECT action, table_name, source, actor FROM audit_log WHERE subject = {sql_str(self.b_email)} "
            "AND action IN ('identity_rebind', 'identity_rebind_forced') ORDER BY created_at DESC LIMIT 1"
        )
        _require(check_audit_row(row[0] if row else None, self.a_email))
        # Only B's sessions end: no other subject's token carries the batch's
        # revoked_at stamp.
        if self.old_b_hashes:
            hashes = ", ".join(sql_str(h) for h in self.old_b_hashes)
            stamps = [r["revoked_at"] for r in self.d1.query(
                f"SELECT DISTINCT revoked_at FROM oauth_tokens WHERE hashed_token IN ({hashes})")]
            if None in stamps:
                raise AssertionError("a pre-rebind B token is still live")
            stamp_list = ", ".join(sql_str(s) for s in stamps)
            n = self.d1.query(f"SELECT COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IN ({stamp_list}) "
                              f"AND (subject IS NULL OR subject != {sql_str(self.b_email)})")
            if n and n[0]["n"]:
                raise AssertionError(f"the rebind revoked {n[0]['n']} token(s) of other subjects")
        bearer, refresh = self.old_b_tokens
        r = self.http.get(f"{self.env.url}/v1/whoami", headers={"Authorization": f"Bearer {bearer}"})
        err = check_old_bearer_refusal(r.status_code, safe_json_body(r))
        if err:
            raise AssertionError(err)
        r = self.http.post(f"{self.env.url}/oauth/token", data={
            "grant_type": "refresh_token", "refresh_token": refresh, "client_id": self.env.b.client_id})
        err = check_old_refresh_refusal(r.status_code, safe_json_body(r))
        if err:
            raise AssertionError(err)
        r = self.sa.request("GET", "/v1/whoami")
        err, _warning = _smoke_lib.check_whoami_body(safe_json_body(r), self.a_email, self.env.provider, "A")
        if r.status_code != 200 or err:
            raise AssertionError(f"A after the rebind: {r.status_code} {err}")
        if self.mail_read_enabled:
            self._check_accept_link_dead()
        if self.booking_enabled:
            self._check_booking_idle()

    def _check_accept_link_dead(self) -> None:
        """The link emailed in I2: its page is an error page and its form
        POST (as the browser sends it: no Authorization, same-origin) is
        refused before any commit. Never POSTed before the rebind."""
        if not self.accept_url:
            raise AssertionError("no accept link recorded in I2: nothing to prove dead")
        r = self.http.get(self.accept_url)
        err = check_accept_page_dead(r.status_code)
        if err:
            raise AssertionError(err)
        token = httpx.URL(self.accept_url).params.get("t")
        r = self.http.post(self.accept_url.split("?", 1)[0], data={"t": token},
                           headers={"Sec-Fetch-Site": "same-origin", "Accept": "application/json"})
        body = safe_json_body(r)
        err = check_accept_link_dead(r.status_code, body if isinstance(body, dict) else {})
        if err:
            raise AssertionError(err)
        self.accept_link_dead_checked = True

    def _check_booking_idle(self) -> None:
        """The page stays published for the next holder, but with B's
        credential wiped its one calendar read fails. One slots read only:
        a second could be answered by the public read cache."""
        if not self.booking_slug:
            raise AssertionError("BOOKING_PAGE_ENABLED is on but I2 published no booking page")
        r = self.http.get(f"{self.env.url}/book/{self.booking_slug}")
        if r.status_code != 200:
            raise AssertionError(f"B's booking page /book/{self.booking_slug}: expected 200 (it stays "
                                 f"published), got {r.status_code}")
        r = self.http.get(f"{self.env.url}/book/{self.booking_slug}/slots", params={"duration": self.booking_duration})
        body = safe_json_body(r)
        err = check_slots_idle(r.status_code, body if isinstance(body, dict) else {})
        if err:
            raise AssertionError(err)

    # -- I6 -------------------------------------------------------------------

    def _null_login_email(self) -> None:
        """NULL B's login_email (CAS on the value I1 read), so I6 proves the
        sign-in writes it: the rebind itself keeps the column."""
        original = self.original_login_email or self.b_email
        self.login_email_nulled = True
        self.d1.execute(f"UPDATE identity_tokens SET login_email = NULL WHERE account_email = "
                        f"{sql_str(self.b_email)} AND login_email = {sql_str(original)}")

        def nulled() -> list[str]:
            got = self.read_state().get("b_login_email")
            return [] if got is None else [f"login_email still {got!r} after NULLing it before the sign-in"]

        _require(self._eventually(nulled))

    def remint_b(self) -> None:
        self._null_login_email()
        print(signin_prompt(self.b_email), file=sys.stderr, flush=True)
        bearer, refresh = self.remint(self.env.url, self.env.provider, self.a_email, self.b_email,
                                      self.env.b.client_id)
        client = self.make_client(Identity(self.env.url, bearer, refresh, self.b_email, self.env.b.client_id))
        r = client.request("GET", "/v1/whoami")
        err, _warning = _smoke_lib.check_whoami_body(safe_json_body(r), self.b_email, self.env.provider, "B")
        if r.status_code != 200 or err:
            raise AssertionError(f"re-minted B whoami: {r.status_code} {err}")
        # Only a verified B: cleanup deletes the marker and re-subscribes through it.
        self.sb2 = client
        _require(self._eventually(
            lambda: check_after_remint(self.before, self.read_state(), self.b_email, self.env.provider),
            attempts=REMINT_ATTEMPTS))
        self.login_email_nulled = False
        r = self.sb2.request("GET", f"/v1/tasks/{self.marker_id}")
        if r.status_code != 200:
            raise AssertionError(f"re-minted B can't read its marker task: {r.status_code}")

    # -- I7 -------------------------------------------------------------------

    def booking_after_signin(self) -> None:
        if not self.booking_enabled:
            raise Skip('BOOKING_PAGE_ENABLED is not "true" on this deployment: B\'s booking page was not '
                       "published, so neither the idle check in I5 nor this one ran")
        if not self.booking_slug:
            raise AssertionError("BOOKING_PAGE_ENABLED is on but I2 published no booking page")
        r = self.http.get(f"{self.env.url}/book/{self.booking_slug}/slots", params={"duration": self.booking_duration})
        body = safe_json_body(r)
        err = check_slots_live(r.status_code, body if isinstance(body, dict) else {})
        if err:
            raise AssertionError(err)

    # -- I8 -------------------------------------------------------------------

    def accept_link_verdict(self) -> None:
        """The accept-link checks run inside I2 and I5; this step reports
        whether they did, so a deployment that can't read B's mail shows a
        SKIP rather than a silent pass."""
        flag = MAIL_READ_FLAG[self.env.provider]
        if not self.mail_read_enabled:
            raise Skip(f'{flag} is not "true" on this deployment: B\'s mailbox can\'t be read, so the '
                       "accept-link checks (I2: the emailed link opens; I5: it is dead) did not run")
        if not (self.accept_url and self.accept_link_dead_checked):
            raise AssertionError("the accept-link checks did not run although B's mail is readable")

    # -- cleanup ----------------------------------------------------------------

    def _seeded_anything(self) -> bool:
        return any(v is not None for v in (
            self.marker_id, self.pending_id, self.code_hash, self.plan_hash, self.feed_id, self.delegate,
            self.actor_pending_id, self.actor_feed_id, self.probe_task_id, self.replan_hash, self.booking_slug))

    def cleanup(self) -> list[str]:
        """Undo every seed, then verify in one D1 read that none is left.
        Returns the problems (empty = clean); each is printed as it's found."""
        problems: list[str] = []

        def problem(msg: str) -> None:
            print(msg, file=sys.stderr)
            problems.append(msg)

        steps: list[tuple[str, Callable[[], None]]] = [("login_email", self._restore_login_email)]
        if self.pending_id:
            steps.append(("pending_actions", lambda: self.d1.execute(
                f"DELETE FROM pending_actions WHERE id = {sql_str(self.pending_id)}")))
        if self.code_hash:
            steps.append(("oauth_codes", lambda: self.d1.execute(
                f"DELETE FROM oauth_codes WHERE code_hash = {sql_str(self.code_hash)}")))
        if self.plan_hash:
            steps.append(("proposed_plans", lambda: self.d1.execute(
                f"DELETE FROM proposed_plans WHERE plan_hash = {sql_str(self.plan_hash)} "
                f"AND subject = {sql_str(self.b_email)}")))
        if self.feed_id:
            steps.append(("calendar_feed_tokens", lambda: self.d1.execute(
                f"DELETE FROM calendar_feed_tokens WHERE id = {sql_str(self.feed_id)} "
                f"AND owner_subject = {sql_str(self.b_email)}")))
        if self.delegate:
            steps.append(("delegations", lambda: self.d1.execute(
                f"DELETE FROM delegations WHERE owner_subject = {sql_str(self.b_email)} "
                f"AND delegate_subject = {sql_str(self.delegate)}")))
        if self.actor_pending_id:
            steps.append(("pending_actions (actor B)", lambda: self.d1.execute(
                f"DELETE FROM pending_actions WHERE id = {sql_str(self.actor_pending_id)}")))
        if self.actor_feed_id:
            steps.append(("calendar_feed_tokens (actor B)", lambda: self.d1.execute(
                f"DELETE FROM calendar_feed_tokens WHERE id = {sql_str(self.actor_feed_id)} "
                f"AND owner_subject = {sql_str(self.a_email)}")))
        if self.replan_hash:
            # Gone already when the rebind ran; a run stopped before it
            # leaves the replan's plan pending (its emailed link still live).
            steps.append(("the replan's pending plan", lambda: self.d1.execute(
                f"DELETE FROM proposed_plans WHERE plan_hash = {sql_str(self.replan_hash)} "
                f"AND subject = {sql_str(self.b_email)} AND committed_at IS NULL")))
        if self.booking_slug:
            steps.append(("booking page", lambda: self.d1.execute(
                booking_restore_sql(self.b_email, self.booking_slug, self.booking_prior))))
        if self.marker_id:
            steps.append(("marker task", lambda: self._delete_task(self.marker_id)))
        if self.probe_task_id:
            steps.append(("probe task", lambda: self._delete_task(self.probe_task_id)))
        if self.sb2 is not None:
            steps.append(("push channel", self._resubscribe))
        for what, fn in steps:
            try:
                fn()
            except Exception as e:
                problem(f"cleanup: {what} failed: {type(e).__name__}: {e}")
        if self.login_email_to_restore is not None:
            subject, drift = self.login_email_to_restore
            problem(f"cleanup: login_email may still be {drift!r}; run: UPDATE identity_tokens SET "
                    f"login_email = {sql_str(self.original_login_email or subject)} WHERE account_email = "
                    f"{sql_str(subject)} AND login_email = {sql_str(drift)}")
        if self.login_email_nulled:
            problem(f"cleanup: login_email may still be NULL; run: UPDATE identity_tokens SET login_email = "
                    f"{sql_str(self.original_login_email or self.b_email)} WHERE account_email = "
                    f"{sql_str(self.b_email)} AND login_email IS NULL")
        if self._seeded_anything():
            try:
                for err in self._eventually(lambda: check_cleanup(self.read_state())):
                    problem(f"cleanup: {err}")
            except Exception as e:
                problem(f"cleanup: verification read failed: {type(e).__name__}: {e}")
        return problems

    def _delete_task(self, task_id: str) -> None:
        if self.sb2 is not None:
            r = self.sb2.request("DELETE", f"/v1/tasks/{task_id}")
            if r.status_code in (200, 204):
                return
        self.d1.execute(f"DELETE FROM tasks WHERE id = {sql_str(task_id)} "
                        f"AND owner_subject = {sql_str(self.b_email)}")

    def _resubscribe(self) -> None:
        r = self.sb2.request("POST", "/v1/webhook/subscribe")
        body = safe_json_body(r)
        if r.status_code != 200 or not isinstance(body, dict) or body.get("subscribed") is not True:
            raise AssertionError(f"re-subscribe answered {r.status_code} {body}: B has no working push channel")

    def steps(self) -> list[Step]:
        return [Step(label, "", fn) for label, fn in zip(STEPS, (
            self.preflight, self.seed, self.refusals, self.rebind_b, self.after_rebind, self.remint_b,
            self.booking_after_signin, self.accept_link_verdict))]


# =============================================================================
# Sequencing and output (the smoke runner's colon grammar)
# =============================================================================


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Admin identity-rebind smoke (smoke envs only, never prod).")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS),
                   default=os.environ.get("SMOKE_PROVIDER") or "google",
                   help="Provider BOTH identities are signed in under (default: $SMOKE_PROVIDER or google).")
    p.add_argument("--levels", choices=list(LEVELS), default=LEVELS[0],
                   help="The one level, for the smoke runner; the steps aren't separately selectable.")
    p.add_argument("--dry-run", action="store_true",
                   help="run the read-only preflight (I1) only; no writes, no rebind")
    p.add_argument("--summary-file", default=os.environ.get("SMOKE_SUMMARY_PATH") or None, metavar="PATH",
                   help="also write the summary lines here (default: $SMOKE_SUMMARY_PATH; the smoke runner "
                        "sets it, since it can't capture an interactive run)")
    return p.parse_args(argv)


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


def read_deployed_vars(wrangler_env: str, environ=os.environ, fetch=None, fetch_local=None) -> dict:
    """The deployment's plain-text vars I1 checks. Live: the Workers settings
    API, which needs CLOUDFLARE_API_TOKEN. SMOKE_TARGET=local: the launcher's
    /__local/vars (no token, no account)."""
    if _smoke_lib.is_local_target(environ):
        return (fetch_local or _smoke_lib.fetch_local_vars)(environ=environ)
    token = environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        raise AssertionError("CLOUDFLARE_API_TOKEN is not set (pass it in with op run): I1 reads the "
                             "deployment's flags")
    account = environ.get("CLOUDFLARE_ACCOUNT_ID") or _smoke_lib.DEFAULT_ACCOUNT_ID
    return (fetch or _smoke_lib.fetch_deployed_vars)(account, _smoke_lib.script_name_for(wrangler_env), token)


def remint_reminder(url: str, provider: str, environ=os.environ) -> str | None:
    """After a rebind the shell's B tokens are dead. Under SMOKE_TARGET=local
    each job mints its own, so there is nothing to re-mint."""
    if _smoke_lib.is_local_target(environ):
        return None
    return (f"B's tokens from before the run are revoked: re-mint B in your shell "
            f'(eval "$(bin/mu-smoke-login.py B --provider {provider} --url {url})").')


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    env = SmokeEnv.from_environ(args.provider)
    d1 = d1_for_db_id(env.db_id, env.repo_root)
    sa, sb = SchedulerClient(env.a), SchedulerClient(env.b)
    http = httpx.Client(timeout=30.0)

    smoke = IdentitySmoke(env, d1=d1, sa=sa, sb=sb, http=http, remint=default_remint,
                          deployed_vars=lambda: read_deployed_vars(d1.env_name, os.environ),
                          read_sent_mail=lambda epoch: sent_mail_since(sb, env.provider, epoch))
    print(f"A={env.a.expected_email} (admin)  B={env.b.expected_email} (rebound)  "
          f"provider={env.provider}  url={env.url}", file=sys.stderr)
    steps = smoke.steps()[:1] if args.dry_run else smoke.steps()
    labels = [s.label for s in steps]
    cleanup_errors: list[str] = []
    try:
        results = run_steps(steps)
    finally:
        if not args.dry_run:
            cleanup_errors = smoke.cleanup()
        for c in (sa, sb, smoke.sb2):
            if c is not None:
                c.close()
        http.close()
    out = summary_lines(results, labels)
    if cleanup_errors:
        out += [f"  - {problem}" for problem in cleanup_errors]
        out.append(f"cleanup: FAIL ({len(cleanup_errors)} problem(s) above)")
    emit_summary(out, args.summary_file)
    reminder = remint_reminder(env.url, env.provider, os.environ) if smoke.rebind_attempted else None
    if reminder:
        print(reminder, file=sys.stderr)
    return exit_code(results, labels, cleanup_errors)


if __name__ == "__main__":
    sys.exit(main())
