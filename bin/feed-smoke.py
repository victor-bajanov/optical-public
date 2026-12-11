#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27"]
# ///
"""Live smoke for multi-endpoint busy feeds (either provider).

Exercises the /v1/calendar-feeds CRUD surface, the two-step /cal-reveal/:token
single-use secret reveal, and the per-endpoint title-reveal-regex behaviour of
/cal/:secret/busy.ics
(internal design notes).

F1  create two endpoints (one with a reveal regex, one without); the list
    shows both with a pending reveal; reveal both secrets over the HTTP
    two-step (GET never consumes — link-preview bots/curl are safe; POST
    reveals once; second POST 410 Link expired); the list then shows no
    pending reveal on either.
F2  create a calendar hold titled "FeedSmoke hold - <stamp>" and a second
    hold whose title carries a phone number; poll both feeds and parse
    their VEVENTs: exactly one VEVENT at the hold's start in each feed,
    SUMMARY the (escaped) title on the regex endpoint and Busy on the plain
    one, TRANSP:OPAQUE on both, the same UID on both, no other title on
    either; the phone hold matches the regex too but the content screen
    keeps it Busy.
F3  PATCH the regex off: the response and the list show [], and the hold is
    still in the regex feed, as Busy.
F4  regenerate: the old feed URL 404s (unknown/revoked token — same opaque
    404 as any other invalid secret), the newly revealed URL serves the
    hold's VEVENT (same UID), and the list keeps the id with no pending
    reveal.
F5  revoke both endpoints: DELETE answers 200 {revoked: true}, both live
    URLs 404, the list no longer has either id, and a second DELETE is
    404 not_found.
Cleanup (always, in finally): delete both holds and re-read the calendar to
prove they are gone; DELETE any endpoint F5 didn't revoke (its status is
recorded). Anything not cleaned is listed and the run exits 1.

Provider (2026-09-17): `--provider {google,microsoft}` (default `$SMOKE_PROVIDER`
or google) names the provider A_BEARER was minted for. The busy feed itself
is provider-agnostic on the worker side (feed-route.ts reads the owner's
calendar through `defaultCalendarProvider`), so the only provider-specific
parts here are the F2 hold — created through `_smoke_lib.make_calendar_client`
(Google Calendar API vs Graph) — and the preflight GET /v1/whoami guard
(`_smoke_lib.check_whoami_body`): a Google bearer under `--provider microsoft`
fails in the first second, not as a confusing Graph 401 mid-run. Under the
runner, the registry appends `--provider` from the mode and projects the
matching cast (MS_A_* -> A_*) — nothing here reads the MS_ names.

Requires:
  SCHEDULER_URL, A_BEARER, A_REFRESH, A_EXPECTED_EMAIL  (SMOKE_PROVIDER optional)

Usage:
  op run --env-file=.env -- uv run bin/feed-smoke.py > /tmp/feed-smoke.out 2>&1
  A_BEARER=$MS_A_BEARER A_REFRESH=$MS_A_REFRESH A_EXPECTED_EMAIL=$MS_A_EXPECTED_EMAIL \\
    uv run bin/feed-smoke.py --provider microsoft
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

_spec = importlib.util.spec_from_file_location(
    "_smoke_lib", str(Path(__file__).resolve().parent / "_smoke_lib.py")
)
_smoke_lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _smoke_lib
_spec.loader.exec_module(_smoke_lib)
Identity = _smoke_lib.Identity
SchedulerClient = _smoke_lib.SchedulerClient
# Provider-dispatching client factory (Google CalendarClient / Graph
# GraphCalendarClient — same create_event/delete_event/close verbs) and the
# shared whoami preflight — bound from _smoke_lib, never local copies
# (bin/test_feed_smoke_guard.py pins both bindings).
make_calendar_client = _smoke_lib.make_calendar_client
preflight_whoami = _smoke_lib.preflight_whoami

# Shared with every other harness — every create/delete this harness issues
# goes through the bearer API to SCHEDULER_URL, so a wrong host must fail
# closed. Was previously a local copy (drift: fail-open on prod's own
# workers.dev subdomain) — see bin/test_smoke_lib_guards.py's
# D1/m1 for the bug class _smoke_lib.assert_dev_url's own docstring guards
# against.
assert_dev_url = _smoke_lib.assert_dev_url
req = _smoke_lib.req


def reveal_secret(reveal_url: str) -> str:
    """Drive the two-step /cal-reveal/:token reveal like a browser would;
    assert single-use.

    GET never touches the DB (link-preview bots/curl on the URL can't burn
    the reveal), so it stays 200 no matter how many times it's fetched. POST
    atomically consumes the token: the first succeeds and renders the feed
    URL; the second (and any POST of an unknown/expired token) gets the
    opaque "Link expired" page at 410."""
    get1 = httpx.get(reveal_url, timeout=30.0)
    assert get1.status_code == 200 and "Reveal secret" in get1.text, (
        f"GET should show the reveal button page, got {get1.status_code}: "
        f"{get1.text[:300]!r}"
    )
    get2 = httpx.get(reveal_url, timeout=30.0)  # GET twice: must not consume
    assert get2.status_code == 200, "second GET must still be 200 (no consume)"
    post = httpx.post(reveal_url, timeout=30.0)
    assert post.status_code == 200, f"POST reveal failed: {post.status_code}: {post.text[:300]!r}"
    feed_url = feed_url_in(post.text)
    assert feed_url, f"feed URL not found in reveal page: {post.text[:500]!r}"
    again = httpx.post(reveal_url, timeout=30.0)
    assert again.status_code == 410, f"second POST must be 410 (Link expired), got {again.status_code}"
    return feed_url


# The feed URL a reveal page renders (shared with regression --feed-check).
feed_url_in = _smoke_lib.feed_url_in


def poll_ics(feed_url: str) -> str:
    r = httpx.get(feed_url, timeout=30.0)
    assert r.status_code == 200, f"feed poll failed: {r.status_code}"
    return r.text


# The second hold (F2): matches the reveal regex, but the output guard's
# content screen reads its digits as a phone number, so it must stay Busy.
PHONE_HOLD_TITLE = "FeedSmoke hold - call 0412 345 678"
REVEAL_REGEX = r"FeedSmoke hold .*"


def feed_dead(status: int, text: str) -> bool:
    """A revoked or rotated-away feed URL: the opaque 404, no calendar."""
    return status == 404 and "BEGIN:VCALENDAR" not in (text or "")


def ics_escape(text: str) -> str:
    """RFC 5545 TEXT escaping, as calendar-feed/ics-lines.ts escapeText."""
    return (text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
            .replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n"))


def ics_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def parse_vevents(ics: str) -> list[dict[str, str]]:
    """Every VEVENT as {PROPERTY: value}, folded lines joined first; the key
    drops any ;PARAMS (DTSTART;VALUE=DATE -> DTSTART)."""
    lines: list[str] = []
    for raw in ics.replace("\r\n", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
        elif raw:
            lines.append(raw)
    out: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for line in lines:
        if line == "BEGIN:VEVENT":
            current = {}
        elif line == "END:VEVENT":
            if current is not None:
                out.append(current)
            current = None
        elif current is not None and ":" in line:
            head, value = line.split(":", 1)
            current[head.split(";", 1)[0].upper()] = value
    return out


def find_vevent(vevents: list[dict[str, str]], dtstart: str) -> list[dict[str, str]]:
    return [v for v in vevents if v.get("DTSTART") == dtstart]


def check_hold_feeds(regex_ics: str, plain_ics: str, *, title: str, hold_start: str, phone_start: str) -> list[str]:
    """F2: what each feed must say about the two holds, and nothing else."""
    problems: list[str] = []
    escaped = ics_escape(title)
    regex_evs, plain_evs = parse_vevents(regex_ics), parse_vevents(plain_ics)
    uids: dict[str, str | None] = {}
    for name, evs, want in (("regex", regex_evs, escaped), ("plain", plain_evs, "Busy")):
        at = find_vevent(evs, hold_start)
        if len(at) != 1:
            problems.append(f"{name} feed has {len(at)} VEVENT(s) at the hold's start {hold_start}, expected 1")
            continue
        ev = at[0]
        uids[name] = ev.get("UID")
        if ev.get("SUMMARY") != want:
            problems.append(f"{name} feed SUMMARY {ev.get('SUMMARY')!r} at {hold_start}, expected {want!r}")
        if ev.get("TRANSP") != "OPAQUE":
            problems.append(f"{name} feed TRANSP {ev.get('TRANSP')!r} at {hold_start}, expected 'OPAQUE'")
    if len(uids) == 2 and uids["regex"] != uids["plain"]:
        problems.append(f"the hold's UID differs across endpoints: {uids['regex']!r} vs {uids['plain']!r}")
    regex_summaries = {v.get("SUMMARY") for v in regex_evs}
    plain_summaries = {v.get("SUMMARY") for v in plain_evs}
    if not regex_summaries <= {"Busy", escaped}:
        problems.append(f"regex feed reveals other titles: {sorted(regex_summaries - {'Busy', escaped})!r} "
                        f"(a leftover FeedSmoke hold from an earlier run?)")
    if plain_summaries != {"Busy"}:
        problems.append(f"plain feed summaries {sorted(s or '' for s in plain_summaries)!r}, expected only 'Busy'")
    phone = find_vevent(regex_evs, phone_start)
    if len(phone) != 1 or phone[0].get("SUMMARY") != "Busy":
        problems.append(f"the phone-number hold at {phone_start} is not exactly one Busy VEVENT in the regex "
                        f"feed: {[(v.get('SUMMARY')) for v in phone]!r}")
    return problems


def check_masked_hold(ics: str, hold_start: str, uid: str | None = None) -> list[str]:
    """F3/F4: the hold is still in the feed, exactly once, as Busy (and with
    the UID it had before, when given)."""
    at = find_vevent(parse_vevents(ics), hold_start)
    if len(at) != 1:
        return [f"{len(at)} VEVENT(s) at the hold's start {hold_start}, expected 1"]
    problems: list[str] = []
    if at[0].get("SUMMARY") != "Busy":
        problems.append(f"SUMMARY {at[0].get('SUMMARY')!r} at {hold_start}, expected 'Busy'")
    if uid is not None and at[0].get("UID") != uid:
        problems.append(f"UID {at[0].get('UID')!r} at {hold_start}, expected {uid!r}")
    return problems


def pending_reveals(list_body: dict) -> dict[str, dict | None]:
    """GET /v1/calendar-feeds -> {id: pending_reveal}."""
    return {f["id"]: f.get("pending_reveal") for f in list_body.get("feeds") or []}


def revoke_problems(status: int, body: dict) -> list[str]:
    if status == 200 and body.get("revoked") is True:
        return []
    return [f"DELETE answered {status} {body!r}, expected 200 {{'revoked': True}}"]


def second_revoke_problems(status: int, body: dict) -> list[str]:
    if status == 404 and body.get("error") == "not_found":
        return []
    return [f"second DELETE answered {status} {body!r}, expected 404 not_found"]


def hold_residue(events: list[dict], hold_ids: set[str]) -> list[str]:
    return [e["id"] for e in events
            if e.get("id") in hold_ids and (e.get("status") or "").lower() != "cancelled"]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Live smoke for multi-endpoint busy feeds.")
    p.add_argument("--provider", choices=list(_smoke_lib.PROVIDERS),
                   # `or "google"`, not a default= of the env value: SMOKE_PROVIDER=""
                   # (a common shell artifact) would otherwise become argparse's
                   # literal default and bypass `choices` (poll-smoke WP2 finding 6).
                   default=os.environ.get("SMOKE_PROVIDER") or "google",
                   help="Calendar provider A_BEARER was minted for (default: $SMOKE_PROVIDER "
                        "or google). Picks the client the F2 hold is created through and is "
                        "checked against GET /v1/whoami in preflight.")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    provider = args.provider
    url = req("SCHEDULER_URL").rstrip("/")
    assert_dev_url(url)
    ident = Identity(
        scheduler_url=url,
        bearer=req("A_BEARER"),
        refresh_token=req("A_REFRESH"),
        expected_email=req("A_EXPECTED_EMAIL"),
        client_id=os.environ.get("A_CLIENT_ID", "smoke-cli"),
    )
    sched = SchedulerClient(ident)
    # Preflight: the bearer is who (and which provider) we think it is —
    # before the first feed call, so a wrong cast fails here, not as a
    # Graph/Google 401 deep inside F2's propagation wait.
    preflight_whoami(sched, ident.expected_email, provider, "A")
    cal = make_calendar_client(sched, provider)
    now = datetime.now(timezone.utc)
    # Labels never go through the output guard's content screen, so a compact
    # digit run is fine there. The event TITLE does go through that screen —
    # a bare 14-digit run reads as a phone number and gets masked to Busy, so
    # the title uses the date/time shape the guard carves out for dates/times
    # instead. Seconds precision keeps titles unique across runs.
    stamp = now.strftime("%Y%m%d%H%M%S")
    title = f"FeedSmoke hold - {now.strftime('%Y-%m-%d %H:%M:%S')}"
    hold_start = (now + timedelta(days=1)).replace(minute=0, second=0, microsecond=0)
    phone_start = hold_start + timedelta(hours=2)
    created_ids: list[str] = []
    hold_ids: list[str] = []
    cleaned: list[str] = []
    not_cleaned: list[str] = []
    try:
        # F1 — create endpoints + reveal
        r = sched.request("POST", "/v1/calendar-feeds", json={
            "label": f"smoke-regex-{stamp}", "reveal_regexes": [REVEAL_REGEX]})
        assert r.status_code == 200, f"create regex endpoint: {r.status_code} {r.text}"
        regex_ep = r.json(); created_ids.append(regex_ep["id"])
        r = sched.request("POST", "/v1/calendar-feeds", json={"label": f"smoke-plain-{stamp}"})
        assert r.status_code == 200, f"create plain endpoint: {r.status_code} {r.text}"
        plain_ep = r.json(); created_ids.append(plain_ep["id"])
        pending = list_pending(sched)
        for fid in created_ids:
            assert fid in pending and (pending[fid] or {}).get("expires_at"), (
                f"F1: endpoint {fid} not listed with a pending reveal after create: {pending!r}"
            )
        regex_url = reveal_secret(regex_ep["reveal_url"])
        plain_url = reveal_secret(plain_ep["reveal_url"])
        pending = list_pending(sched)
        for fid in created_ids:
            assert fid in pending and pending[fid] is None, (
                f"F1: endpoint {fid} still shows a pending reveal after the reveal: {pending!r}"
            )
        print("F1 PASS — endpoints created and listed pending, two-step reveal single-use verified, "
              "pending cleared")

        # F2 — the hold is in both feeds: titled on the regex endpoint only;
        # a title the regex matches but the content screen flags stays Busy.
        hold_ids.append(cal.create_event(title, hold_start.isoformat(), (hold_start + timedelta(hours=1)).isoformat()))
        hold_ids.append(cal.create_event(
            PHONE_HOLD_TITLE, phone_start.isoformat(), (phone_start + timedelta(hours=1)).isoformat()))
        deadline = time.time() + 120
        while True:  # feed reads live from the provider; retry for propagation
            ics_regex, ics_plain = poll_ics(regex_url), poll_ics(plain_url)
            problems = check_hold_feeds(
                ics_regex, ics_plain, title=title, hold_start=ics_utc(hold_start), phone_start=ics_utc(phone_start),
            )
            if not problems:
                break
            if time.time() > deadline:
                sys.exit(f"F2 FAIL — {problems}\n{ics_regex[:2000]}")
            time.sleep(10)
        hold_uid = find_vevent(parse_vevents(ics_regex), ics_utc(hold_start))[0]["UID"]
        print("F2 PASS — one VEVENT per feed at the hold's start: title on the regex endpoint, Busy on the "
              "plain one, OPAQUE, same UID; the phone-number hold stays Busy")

        # F3 — clearing the regex re-masks
        r = sched.request("PATCH", f"/v1/calendar-feeds/{regex_ep['id']}", json={"reveal_regexes": []})
        assert r.status_code == 200, f"patch: {r.status_code} {r.text}"
        assert r.json().get("reveal_regexes") == [], f"F3: PATCH echoed {r.json().get('reveal_regexes')!r}"
        listed = [f for f in list_feeds(sched) if f["id"] == regex_ep["id"]]
        assert listed and listed[0].get("reveal_regexes") == [], f"F3: list shows {listed!r}"
        problems = check_masked_hold(poll_ics(regex_url), ics_utc(hold_start), uid=hold_uid)
        assert not problems, f"F3: cleared regex must re-mask the hold, not drop it: {problems}"
        print("F3 PASS — cleared regexes (PATCH and list show []) re-mask: the hold is Busy")

        # F4 — regenerate kills the old URL
        r = sched.request("POST", f"/v1/calendar-feeds/{regex_ep['id']}/regenerate")
        assert r.status_code == 200, f"regenerate: {r.status_code} {r.text}"
        new_url = reveal_secret(r.json()["reveal_url"])
        old = httpx.get(regex_url, timeout=30.0)
        assert feed_dead(old.status_code, old.text), \
            f"old feed URL must 404 after regenerate (opaque unknown/revoked-token response): {old.status_code}"
        problems = check_masked_hold(poll_ics(new_url), ics_utc(hold_start), uid=hold_uid)
        assert not problems, f"F4: new feed URL must serve the hold: {problems}"
        pending = list_pending(sched)
        assert regex_ep["id"] in pending and pending[regex_ep["id"]] is None, (
            f"F4: rotated endpoint not listed, or still pending after the reveal: {pending!r}"
        )
        print("F4 PASS — rotation: old URL dead, new URL serves the hold (same UID), endpoint still listed")

        # F5 — revoke both: the URLs die and the endpoints leave the list.
        for fid in list(created_ids):
            r = sched.request("DELETE", f"/v1/calendar-feeds/{fid}")
            problems = revoke_problems(r.status_code, safe_body(r))
            assert not problems, f"F5: revoke {fid}: {problems}"
            created_ids.remove(fid)
        for label, feed_url in (("plain", plain_url), ("rotated regex", new_url)):
            dead = httpx.get(feed_url, timeout=30.0)
            assert feed_dead(dead.status_code, dead.text), (
                f"F5: {label} feed URL still answers {dead.status_code} after revoke"
            )
        listed_ids = set(list_pending(sched))
        assert not ({regex_ep["id"], plain_ep["id"]} & listed_ids), f"F5: revoked ids still listed: {listed_ids!r}"
        r = sched.request("DELETE", f"/v1/calendar-feeds/{plain_ep['id']}")
        problems = second_revoke_problems(r.status_code, safe_body(r))
        assert not problems, f"F5: {problems}"
        print("F5 PASS — both endpoints revoked (200 revoked:true), URLs 404, gone from the list, "
              "second DELETE 404 not_found")
        print("ALL PASS")
    finally:
        for hid in hold_ids:
            try:
                cal.delete_event(hid)
                cleaned.append(f"hold {hid} deleted")
            except Exception as e:
                not_cleaned.append(f"hold {hid} NOT deleted: {e}")
        if hold_ids:
            try:
                left = hold_residue(
                    cal.list_events((hold_start - timedelta(hours=1)).isoformat(),
                                    (phone_start + timedelta(hours=2)).isoformat()),
                    set(hold_ids),
                )
                if left:
                    not_cleaned.append(f"hold(s) {', '.join(left)} still on the calendar after delete")
                else:
                    cleaned.append("re-read the calendar: no hold left")
            except Exception as e:
                not_cleaned.append(f"could not re-read the calendar for leftover holds: {e}")
        # Fallback only: F5 revokes (and removes) every endpoint it gets to.
        for fid in created_ids:
            try:
                r = sched.request("DELETE", f"/v1/calendar-feeds/{fid}")
                if r.status_code == 200:
                    cleaned.append(f"endpoint {fid} revoked in cleanup (200)")
                else:
                    not_cleaned.append(f"endpoint {fid} cleanup DELETE answered {r.status_code} {r.text[:200]!r}")
            except Exception as e:
                not_cleaned.append(f"endpoint {fid} cleanup DELETE failed: {e}")
        print("CLEANUP — cleaned:")
        for c in cleaned:
            print(f"  - {c}")
        if not_cleaned:
            print("CLEANUP — NOT cleaned:")
            for n in not_cleaned:
                print(f"  - {n}")
        sched.close()
        cal.close()
    if not_cleaned:
        print(f"CLEANUP INCOMPLETE — {len(not_cleaned)} item(s) not cleaned; exit 1")
        return 1
    return 0


def list_feeds(sched) -> list[dict]:
    r = sched.request("GET", "/v1/calendar-feeds")
    assert r.status_code == 200, f"GET /v1/calendar-feeds: {r.status_code} {r.text[:300]!r}"
    return r.json().get("feeds") or []


def list_pending(sched) -> dict[str, dict | None]:
    return pending_reveals({"feeds": list_feeds(sched)})


def safe_body(r) -> dict:
    try:
        body = r.json()
    except ValueError:
        return {"_raw": (r.text or "")[:300]}
    return body if isinstance(body, dict) else {"_raw": body}


if __name__ == "__main__":
    sys.exit(main())
