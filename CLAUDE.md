# Engineering practices

**Always use TDD.** For any behaviour change or bug fix: write a failing test
that captures the desired behaviour FIRST, watch it fail (red), then make it pass
with the smallest change (green), then refactor. Never write the fix before the
test. A bug fix without a regression test that fails on the old code is incomplete.

**Running tests.** Use the repo-pinned vitest, not `npx` (which can pull an
incompatible major and break `cloudflare:test` resolution):

```bash
cd worker && npm ci                       # deps must be installed first
./node_modules/.bin/vitest run <file>     # single file (worker-pool tests need this binary)
npm run test:ci                           # full suite, batched (scripts/ci-test.sh)
npm run typecheck                         # tsc --noEmit
```

The `@cloudflare/vitest-pool-workers` pool can't collect the whole suite in one
process, so the full run is batched per `test/` subdir — run `test:ci`, not a
bare `vitest run`. A batch uses about one core, so `test:ci` runs the batches
concurrently in lanes (`CI_TEST_LANES`, default 1 below 4 usable cores, else
the core count capped at 4; `1` = serial, in place). GitHub's 2-vCPU runner
therefore stays serial: two lanes there starved the pool's keepalive. CI's
heavy jobs (worker, local e2e) run on the runner the repo variable
`HEAVY_RUNNER` names (Ubicloud), else GitHub's (runbook "CI", "Heavy-job
runner"; `bin/test_ci_runners.py`). Each lane is its own copy of `worker/` under
`worker/.ci-lanes/`, which is how it keeps the one-vitest-per-tree rule below;
`test/tz-matrix/` is split across the lanes and runs first
(`CI_TEST_SPLIT_DIRS`). Pinned by `bin/test_ci_test_lanes.py`.

**No network in tests.** Every vitest project installs an outbound fetch guard
(`worker/test/fetch-guard.ts`, via `test/fetch-guard-setup.ts` in each
project's `setupFiles`): an unstubbed global `fetch`, from a test or from
worker code it drives, rejects with `unstubbed fetch in test: <METHOD> <URL>`
and fails the test even if the code under test swallows the error. Stub with
`vi.spyOn(globalThis, "fetch")`, `vi.stubGlobal("fetch", …)` or an injected
`fetch`; never exempt a URL. Service bindings, `SELF.fetch` and the
calendar-mocks fake don't use the global and need nothing.

Smoke harnesses run locally against the fake providers, no credentials (repo
root; `bin/local-suites.toml` holds the suites and the path map; runbook
"Local smoke"):

```bash
uv run bin/test_<name>.py -q                        # a harness's unit tests
uv run bin/local-smoke.py --provider both "<harness.py> --provider {provider}"
uv run bin/local-smoke.py --suite affected --base main --provider both --parallel 4
```

**Timezones.** Tz-sensitive code is covered by the permanent 30-zone matrix in
`worker/test/tz-matrix/` (every whole-hour offset, the off-grid ones, and the
zones whose DST starts at local midnight; expectations come from a brute-force
Intl oracle in `zones.ts`). It stays in `npm run test:ci` for good, and a new
tz behaviour adds its matrix case.

**Provider abstraction.** Core code talks to Google and Microsoft only through
provider interfaces (`CalendarProvider` and the notification and identity
providers), which `worker/src/providers/` implements and `index-providers.ts`
builds. Outside those files there are no provider API URLs, no imports of a
concrete provider, and no `provider === "google"/"microsoft"` branches. A
provider difference becomes an interface method or a capability the provider
reports, and the provider's own implementation does the provider-specific
work. Scope-string tables are the exception. A new feature that needs a new
provider call adds it to the interface first, and reviewers reject a raw
provider call in core code.


# Deploy

## Dev (`weekly-scheduling-assistant-dev`)

Run from `worker/`, with secrets injected via `op run`:

```bash
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
```

**`--env dev` is required** on every wrangler command — without it, wrangler
resolves against the top-level (prod) config. For `d1 migrations apply`, pass the
binding `DB` (not the db name `scheduler-dev`): the `scheduler-dev` D1 only exists
under `[env.dev]`, so `wrangler d1 migrations apply scheduler-dev` fails with
"Couldn't find a D1 DB". `wrangler d1 migrations apply DB --env dev` resolves the
dev binding correctly.

Always apply migrations BEFORE the deploy, in every env. Migration **0041**
(`users.retention_warned_at`) is load-bearing: `requireBearer` reads the
column, so deploying ahead of it fails every bearer call. Migration **0046**
(`identity_tokens.login_email`) is load-bearing too: every sign-in writes it
and every owner email reads it. So is migration **0047**
(`proposed_plans.commit_claim`/`commit_claimed_at`): every commit and accept
claims the plan before touching the calendar, so deploying first fails every
commit. A second concurrent commit of the same plan answers
`409 commit_in_progress`, normally having written nothing (120 s lease; the
commit runs under `waitUntil`; runbook §E "Accept-exact-hash behaviour").
Migrations **0048–0052** (delegated access) are load-bearing in every env,
**with `DELEGATION_ENABLED` on or off**: every sign-in's provider-switch step
deletes from `delegations` (0048), and with the flag on `requireBearer` reads
it on every call; every `getCalendarSync` caller (push and notification
lookups, resolve, webhook replans, renewal, sign-in subscribe, offboard)
reads `calendar_sync.credential_subject` (0049); the deferral, `/confirm` and
the pending-action caps read `pending_actions.actor_subject` (0050); every
feed create, regenerate and fetch reads `calendar_feed_tokens.actor_subject`
(0051); and every offboard (admin, `deleteAccount`, retention) and admin
rebind delete from `delegations` and by `actor_subject`. 0052 only adds
indexes (the pending-action caps and act-as's address match); apply it with
the rest. Runbook §T.

Dev is fully isolated from prod: own D1 (`scheduler-dev`), KV, Durable Objects,
and the `scheduler-dev.example.com` custom domain.

## Prod

`bin/deploy.sh` applies migrations to `scheduler` and runs `npx wrangler deploy`
(no `--env`).

## Solver container cost

The solver container is shared by every deployment and billed on memory × uptime.
`bin/solver-usage-backfill.py` and `bin/container-usage.py` snapshot calls and
billed usage into `analysis/*.csv` (run weekly — the APIs keep 7 d / 32 d);
`bin/container-cost.py` reconciles to invoices and `bin/container-backtest.py`
grids (memory, sleepAfter) against recorded demand. Runbook §G.
`SOLVER_CAPTURE_PROBLEMS` (default "false") captures live solver problems to
R2 for the Stage 3 parity corpus; see runbook §G, "Problem capture".

## Owned movable meetings

Gated by `OWNED_MEETINGS_ENABLED` (default "false"). When "true", meetings the
signed-in user organises are imported as `tasks` rows (`context:"meeting"`,
`source.kind:"meeting"`) and may be relocated to slots where every *accepted*
attendee is free. Tunables: `MEETING_MIN_NOTICE_MINUTES` (default 1440),
`MEETING_CHURN_MULTIPLIER_CAP` (default 20). Requires the
`calendar.freebusy` OAuth scope — existing accounts must re-consent, and the
re-consent must grant every requested scope (a partial grant is refused at
sign-in in every deployment; runbook Diagnostics, "Permissions needed"). Stored grants that predate
`calendar.freebusy` degrade meetings to immovable (today's behaviour). Moves notify attendees
(`sendUpdates=all`) only after the user accepts the proposed plan.
A meeting's length always comes from the calendar (SR-04): a PATCH that
changes a meeting row's `title`, `context`, `duration_minutes`, `chunks`,
`group_policy` or `earliest_start` is `400 invalid_meeting_patch {fields}`
(echoes pass), resolve plans meeting rows as reloaded after the sync, the
solver takes the live event's length, and commit moves only the start
(`commit_meeting_length_kept`; an unreadable live length skips the move,
`commit_meeting_length_unreadable`). Runbook §J "Meeting length is the
calendar's". An owned meeting whose start is off the quarter grid and that
would otherwise be promoted is frozen (`movable_verdict.reason:
"off_grid_start"`, every other freeze reason wins), whatever
`GROUP_COST_MOVES_ENABLED` says; before, promoting it failed the week.

Riding `OWNED_MEETINGS_ENABLED` alone: `cancelMeeting` (`POST
/v1/meetings/{task_id}/cancel`, `scheduler:write`, agent-confirm gated;
deletes the event the caller organises, attendees notified, then marks the
row cancelled; `409 poll_booking`/`use_cancel_booking`, audited
`meeting_cancelled`; under act-as on the actor's credential). Needing
`GROUP_COST_MOVES_ENABLED` (so also `OWNED_MEETINGS_ENABLED`):
`meeting_attendees` on meeting rows (server-written by the sync, declined
included, read-only, hidden under act-as wherever the title reads "Busy").
With the flag off meeting rows are untouched, as on main, task responses
leave out both `meeting_attendees` and `group_placement`, and `updateTask`
refuses either key with main's unrecognized-key 400 (stored values stay in
the row, hidden, until the flag returns); the first sync
after the flag is turned on rewrites every existing meeting row once, so
each row's `updated_at` (and the public read cache generation) moves once,
which is harmless. Runbook §J.

**Group-cost moves.** `GROUP_COST_MOVES_ENABLED` (exactly "true"; only with
`OWNED_MEETINGS_ENABLED="true"`; "true" in the smoke deployments, "false" in
prod and trial; no migration; tunables `GROUP_MOVE_*` and
`FOUND_MEETING_MIN_NOTICE_MINUTES` in `group-moves/config.ts`, left to the
defaults). A move of a meeting with an Optical attendee is priced over
everyone's weeks (the find's placement core): propose (solve 1), price each
candidate (`placeGroupMove`, max 3 per resolve), constrain the winner and
hold every other group-eligible meeting, solve 2; a fit move must beat
staying; every readable Optical attendee is priced and constrains whatever
`attendee_enforcement` says. Fallbacks: fit held, displaced ordinary today's
move, displaced found frozen (`group_move`, `group_move_resolve_fallback
{stage}`); a failed solve 2 solves the hold problem, so up to 4
`solver_calls` rows. Decisions are memoed in `body.group_placement` (reused
for `GROUP_MOVE_REUSE_MINUTES`, written only beside the plan that serves
them; responses drop `recheck`); commit re-checks a group move's free/busy
(`commit_group_move_stale`). No common slot: `unresolved_clash` warning and
one notice mail per clash, even on an empty diff (`replanNow` reports
`email_sent`/`email_skipped` on `no_diff`); the remedy is find, book and
`cancelMeeting`. A displaced meeting whose priced shortlist is all
infeasible with starts left untried falls back silently
(`shortlist_infeasible`), not as a clash. The fingerprint is keyed
(HMAC under the hashing key). Kill switch: "false": resolve and commit are
main's again (a pending group move commits without the re-check; memos stay
inert). Runbook §J "Group-cost moves", §U "Unresolved clash".

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
OWNED_MEETINGS_ENABLED = "true"
# Then redeploy:
op run --env-file=../.env -- npx wrangler deploy --env dev
# Existing users must re-consent to gain the calendar.freebusy scope:
./bin/mint-token.py --url https://scheduler-dev.example.com --client-id smoke-cli
```

**Known v1 limitations (see runbook §J for full list):**
- Deletion of a meeting outside the current resolved window is reconciled only when
  that meeting's week is next resolved.
- `guestsCanModify` (editing meetings you don't organise) is out of scope.
- Attendee count is not shown in the replan email.

## Microsoft 365 (Outlook) provider

Gated by `MS_PROVIDER_ENABLED` (default "false"). When "true", `/authorize`
offers Microsoft as a second sign-in provider alongside Google; the chosen
provider is stored per-user (`identity_tokens.provider`), so this is a
per-user selection, not a per-deployment switch. Needs an Entra app
registration (client ID in `MICROSOFT_OAUTH_CLIENT_ID`, secret pushed as
`MICROSOFT_OAUTH_CLIENT_SECRET` via `op run`) — see runbook §O for the
registration steps and dev-tenant setup.

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
MS_PROVIDER_ENABLED = "true"
MICROSOFT_OAUTH_CLIENT_ID = "<from Entra app registration>"
MICROSOFT_TENANT = "common"
# Apply migration 0037 (identity_tokens.provider_subject), then redeploy:
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
# Sign in as a Microsoft account to provision an identity_tokens row with
# provider='microsoft':
./bin/mint-token.py --provider microsoft --url https://scheduler-dev.example.com --client-id smoke-cli
```

With the flag on in dev, `bin/regression-smoke.py --provider microsoft` runs
the standard ladder against dev (runbook §D, §O).


`MS_PROVIDER_ENABLED` is a kill switch, not just a new-signup gate: flipping
it back to "false" also blocks token refresh and Graph API access for
already-provisioned Microsoft users, not only new sign-ins (deliberate,
wave B review — see runbook §O). Mechanically this is a typed
`ProviderDisabledError` thrown by `defaultIdentityProvider`, fails closed
everywhere including the shared `defaultProviders` bundle factory (the
D1 provider lookup is unconditional — the flag disables the identity
provider, not the lookup, so a provisioned Microsoft subject is never
silently handed a Google provider). Offboarding is the one caller that
degrades on this specific error (calendar-side cleanup skipped, D1 removal
still completes); any other provider-construction error is rethrown and
aborts the offboard before any row is deleted. `/oauth/authorize`'s
provider chooser offers Microsoft only when the flag is "true" **and**
`MICROSOFT_OAUTH_CLIENT_ID` is a real (non-placeholder) value. With
`PRIVACY_URL` set, the chooser renders even when Microsoft is off, carrying
the consent disclosure (Limited Use sentence, privacy/terms links); see
runbook §O "Consent disclosure".

Identity is derived from the id_token's verified claims (`email` only when
Entra-attested via `xms_edov`, else the UPN), never Graph `/me.mail` — see
runbook §O for the full nOAuth rationale and the deploy gate that must be
cleared before this reaches an env with existing Microsoft users. Signing
in with the other provider under the same email resets that subject's
calendar sync state and done marker (provider switch is now safe, not
destructive-but-silent), and kills the account's emailed accept links and
poll status links, which are bound to the identity anchor that minted them
— see runbook §O for what a switch does and does
not clean up. With `REFUSE_PROVIDER_REBIND="true"` the switch (and a
same-provider rebind) is refused instead with an "Account already linked"
page; see runbook §S.

A user's internal identity is anchored on the provider's immutable subject
(Microsoft `tid:oid`, Google userinfo `id` — migration 0037), not the
mutable email/UPN a login carries; email is display/admission only, so a
renamed Entra UPN or Google address no longer strands the account under a
new empty user — see runbook §O ("Identity anchor: provider subject") for
the resolution rules and the drift log line. Each sign-in also stores its
verified email as `identity_tokens.login_email` (migration 0046). Owner mail,
the Gmail `From` and the poll organiser name use it (falling back to the
subject when it is NULL), so a renamed user's mail follows the new address
after their next sign-in. Membership and every key stay on the subject.

`MICROSOFT_MAIL_READ_SCOPE_ENABLED` (default unset/"false") appends
`https://graph.microsoft.com/Mail.Read` to the Microsoft OAuth scope list —
the exact counterpart of the Google `gmail.readonly` scope flag (see runbook
§L), so poll-smoke can read a Microsoft organiser's Sent Items to relay
invitee links. Non-prod only, **never** set under the top-level (prod) vars;
re-consent by re-minting (`./bin/mint-token.py --provider microsoft …`) to
pick up the new scope on an already-provisioned account.

**Known v1 limitations (see runbook §O for full list):** cross-provider
freebusy (same limitation class as Google-only owned meetings), done-marking
coupled to an exact Outlook category name (provider default; per-user
override via `users.done_color_id`), unverified-publisher consent
warning until publisher verification, `guestsCanModify` out of scope, no
switch-time ghost sweep for stranded chunk events/old push channels, no
join URL surfaced by either provider, categories read-merge is not atomic,
`addMeet` 400s on a personal MSA mailbox without Teams.

## Meeting polls

Gated by `MEETING_POLL_ENABLED` (default off/unset). When "true", an
organiser can propose a meeting poll (duration + candidate date range);
invitees paint availability on a public grid page (no sign-in), and the poll
auto-books the best slot once everyone has responded, or at its deadline
against whoever has — **except** when the organiser also enabled a guest-join
link: while that link is live and the poll is `open`, it never auto-books or
escalates early, even once every named invitee is in, since a guest could
still join; it waits for the deadline, and the organiser can still force an
early book via `resolveMeetingPoll {action:"book"}` (an explicit slot) or
`{action:"bookBest"}` (books the best slot for whoever has responded so far,
without picking a slot) — both ignore the guest-link wait, since it protects
automatic triggers only. Booked events are
ordinary calendar meetings, never `tasks` rows — `meetings/identify.ts`
excludes any event tagged `optical_poll_id` from import before any other
check, regardless of `OWNED_MEETINGS_ENABLED`. No new OAuth scope required.

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
MEETING_POLL_ENABLED = "true"
# Apply the new migrations (0032 + guest-join 0033/0034), then redeploy:
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
```

The organiser is emailed on a successful booking (slot/duration/location, plus
who's on the calendar invite vs notified privately — reflecting actual send
outcomes, not intent) and on an invitee response save (respondent name,
first-response-vs-update, running response count) — the latter is gated by a
15-minute quiet-period debounce measured from the invitee's last SAVE (not
their last email), so a continuously-revising invitee generates exactly one
email total until they actually stop for 15 minutes; a first response always
notifies regardless. Cancelling a poll (CAS-guarded, so a booking landing
concurrently wins over the cancel) emails every non-dropped invitee —
invited and guest kinds, hidden included — a private per-recipient
cancellation notice.

An escalated (`needs_attention`) poll is not read-only: invitees can keep
revising availability on their existing links, but a save on an escalated
poll never auto-books — the organiser resolves it manually via
`resolveMeetingPoll` (`book` or `bookBest`); editing the poll itself (title,
location, invitees, guest link, deadline) goes through `updateMeetingPoll`
(`PATCH /v1/polls/{id}`) instead — see runbook §L.
`bookBest` never escalates on failure (no qualifying slot yet, or a
concurrent booking already claimed the poll) — the poll's status is left
exactly as found, `open` or `needs_attention` alike, since it's a synchronous,
organiser-initiated "try booking now" and escalating as a side effect would
freeze future auto-book and kill a live guest-join link.

**Known v1 limitations (see runbook §L for full list):** hidden ("hide my
name") invitees are dropped from the booked event's attendee list and instead
get a private booking-notice email with an ICS attachment (no RSVP tracking,
no auto-updates — acceptable since poll meetings are never relocated); all
other non-dropped invitees, including guests and deadline non-responders, are
required attendees; a deadline extension re-issues every invitee's link, so
an older email's link goes dead (a nudge re-sends the same link, so it
doesn't); deletion outside the resolved window is the
same class of gap as owned meetings §J; the response-saved organiser
notification is a quiet-period debounce against the invitee's last save, not
a fixed-rate cap — a continuous burst of saves yields exactly one email
total, not periodic resends (≤4 emails/hour/invitee is a hard ceiling, not a
typical rate); a guest-link poll's organiser only finds out about a disjoint
intersection at the deadline, by design; an all-in or deadline walk stops
after `MAX_WRITE_FAILURES_PER_WALK` (3) failed calendar writes, and at the
first write the provider rejects outright (`CalendarWriteRejectedError`,
400/422 on create, e.g. an invitee address it refuses, or `addMeet` on a
Teams-less Microsoft mailbox), and escalates — the escalation mail does not
name the cause (logs
`poll_booking_walk_capped`, `poll_booking_write_rejected`); an explicit
`book` refused that way is `409 book_failed` `calendar_write_rejected`,
`bookBest` a `502 calendar_unavailable`. Guest join takes the same strict
public address rule as the booking-page claim (`util/public-address.ts`).

## Booking-page paging

Rides `BOOKING_PAGE_ENABLED` — no separate flag, and no migration. The public
`GET /book/{slug}/slots` takes a `page` index (absent = 0): page k covers days
`[k·horizon_days, (k+1)·horizon_days)` off the server's `now`, each page one
calendar read sized to its own window. `horizon_days` is therefore the page
size (and all a booker sees at first); the new `max_horizon_days`
(1–365, `null` default = one page, i.e. today's behaviour; must be ≥
`horizon_days`, `400 invalid_horizon` checked on the merged config) is how
far they may press the strip's "Later →" cell. Pages past the reach are
`400 page_out_of_range`, refused before any read. The claim path re-verifies
against the page holding the requested start only (`pageForStart`), so a
far-out booking costs one read, not a year of calendar. See runbook §M
"Paging"; smoke step B10 in `bin/booking-smoke.py`.

## Public read cache and limits

**No flag, no migration.** The three availability reads anyone with a link
can drive (`GET /book/{slug}/slots`, `GET /poll/{id}/grid`,
`PUT /poll/{id}/response`), after the flag/slug/token/membership checks,
pass a per-IP limit on every request (`PUBLIC_READ_IP_LIMITER`, 30/min per
`CF-Connecting-IP`, IPv6 keyed on its /64), then read the owner's calendar
through a per-colo Cache API copy (`PUBLIC_READ_CACHE_TTL_SECONDS`, default
60, "0" = off; titles and addresses are never stored). Only a cache miss
spends the per-page budget (`PUBLIC_READ_TARGET_LIMITER`, 120 calendar
reads/min per slug or poll). Over either limit is `429 rate_limited` +
`Retry-After: 60`, with no calendar read. Both limiters are `[[ratelimits]]`
bindings in every env block, mirrored in `vitest.workspace.ts`; the third
binding there, `V1_WRITE_LIMITER` (the `/v1` write budget, "Request limits"
below), is deliberately not mirrored. D1 inputs
stay fresh, so a new booking blocks at once, and the key carries an own-write
generation (task count + newest `tasks.updated_at`), so a commit shows at
once; a calendar change made outside Optical can take up to the TTL to show.
The booking claim, poll booking, the status page and every authenticated path
read live (`worker/src/public-read/`, pinned by
`test/public-read/wiring.test.ts`). The cache is not available on
`*.workers.dev` or behind Access; check it per env with `DEBUG_LOG`
(`dbg_public_read_cache {hit}`). The suite pins the TTL to "0". See runbook
§K "Public read cache and limits".

## Booking-page owner notice

Rides `BOOKING_PAGE_ENABLED` — no flag, no migration. After a claim's
calendar event is created, the owner gets a best-effort "New booking" email
from and to their own mailbox (booker, time in the owner's tz, duration, how,
and the booker's note labelled as untrusted); self-addressed, so the outbound
cap never counts it. Log line `booking_owner_notified {ok,bookingId}`. See
runbook §K "What happens on a booking".

## Booking-page decline auto-cancel

Rides `BOOKING_PAGE_ENABLED` — no separate flag. When the sole attendee of a
booking-page-owned calendar event (identified by the event's own
`optical_booking` extended property, `worker/src/booking/decline-cancel.ts`)
declines and the event hasn't started, the webhook path stamps
`bookings.cancel_pending_at`; a new
`*/5 * * * *` sweep (`worker/src/cron/booking-decline-sweep.ts`) re-verifies
each stamped row against the live calendar event once it's at least
`BOOKING_DECLINE_GRACE_MINUTES` old (default `"10"`; unset or unparseable
falls back to that default, and a value that parses but is `< 1` clamps UP to
a 1-minute floor rather than falling back — see the constant's comment in
`env.ts`), then deletes the event (`sendUpdates=all`), marks the row
`'cancelled'`, and emails the booker (please re-book) and the owner
(heads-up). An un-decline before the sweep fires aborts the clock. `GET
/v1/bookings` uses a new `listBookingsForOwner` (includes `'cancelled'` rows,
management-view only) — the original `listBookings` used for slot-blocking
availability is unchanged and still excludes them, since a cancelled slot
should re-open immediately. A booking whose event the owner deletes by hand
is released too (SR-31): the webhook's delete signal (`stampGoneEvents`,
before the no-changes return) starts the same grace clock and the sweep
closes the row quietly if the event is still gone; a delegated Microsoft
principal reports no deletions, so there use `cancelBooking`. The owner can
also cancel one directly with `cancelBooking` (`POST
/v1/bookings/{id}/cancel`: event delete, then a CAS to `'cancelled'`;
agent-confirm gated; under act-as the delete runs on the actor's own
credential; poll bookings are refused). See runbook §M for the full
mechanism and known v1 limitations.

## User timezone

**No flag.** It rides `users.home_tz` (0018) plus migration 0040. Any signed-in
user can set their own timezone with `GET/PATCH/DELETE /v1/timezone`
(`getTimezone`/`setTimezone`/`resetTimezone`,
`worker/src/handlers/timezone.ts`). An IANA zone is stored canonicalised;
DELETE falls back to `SCHEDULER_TZ`. There's one tz per user, with no
home/current split. A change of *effective* tz discards the user's pending
plans (they were solved under the old hours) and replans nothing by itself.
The next resolve applies business hours in the new tz, so free-floating
chunks move, while pins, deadlines and `pinned_tz` templates stay put. Task
`preferred_windows` are wall-clock, so a change stamps the *old* tz onto the
untimezoned windows of all its tasks (never templates).
`planning/window-projection.ts` then projects them into the planning tz,
with a hard window that doesn't stay single becoming an exact
`availability_windows` mask. `replan-now?force=true` replans at once.

Every week-identity site (webhook and cron window derivation, churn/drop
baselines, supersede, accept grouping) buckets in the subject's **effective
tz** (`getHomeTz`), never `env.SCHEDULER_TZ` directly. They must move
together, because a bucket must use the tz that produced the window. The
Monday cron still fires once at Sun 15:00 UTC and takes each user's
`upcomingLocalWeekWindow` (the local week containing now + 3.5 d). See
runbook §Q, including the transition caveats. Proposed plans record their
bucketing tz (`proposed_plans.window_tz`, migration **0040**, NULL =
`SCHEDULER_TZ`), and week lookups match same-tz rows only. Apply 0040 before
deploying:

```bash
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
```

Smoke: `bin/timezone-smoke.py`.

## Per-user cost curves & weights

**No flag — rides the always-on `config_contexts`/`config_weights` tables.**
Any signed-in user can customise the solver's cost model for their own week:
the per-context fit curve + caps/penalties for each of the 5 contexts
(`deep`, `admin`, `physical`, `family`, `meeting`), and the 6 global soft
weights. `weights_override` (per-resolve, `z.record(z.number())`) can already
override any of the 6 weight keys for a single resolve — `churn_per_15min_moved`
is just the motivating example, since before this feature its *persistent*
default was settable only via migration, with no other per-user knob at all.
Six ops: `GET/PATCH/DELETE /v1/contexts` (`{context}` on PATCH/DELETE) and
`GET/PATCH/DELETE /v1/weights` (`worker/src/handlers/contexts.ts`,
`worker/src/handlers/weights.ts`).
Effective config is a per-context merge — the caller's own row if present,
else the `'__default__'` instance-default row — computed once in
`worker/src/db/context-config.ts` and shared by resolve, `GET /v1/contexts`,
and the meeting-poll booking engine's fit-curve lookup.

PATCH stores a **complete snapshot** (partial body merged over the effective
config), so a customised context or weights row stops tracking future
instance-default changes, on every field, until reset via `DELETE
/v1/contexts/{context}` or `DELETE /v1/weights` — writing values equal to
today's defaults is not the same as resetting, since it would freeze if
defaults later change. Precedence for weights:
`'__default__'` < caller's custom row < per-resolve `weights_override`
(unchanged, still wins for that one resolve only). No migration — both
tables already existed, per-user-keyed, since `0017_per_user_config.sql`.

See runbook §N for the endpoint contract, validation rules, and known v1
limitations. Smoke: `bin/config-smoke.py`.

## Bespoke solver engine

Gated by `SOLVER_ENGINE` (default `"container"` — the engine ships **dark**,
so a deploy changes nothing until the flag is flipped). An in-process
TypeScript exact-search engine (`worker/src/engine/`, four layers: substrate,
pass-1 selection B&B, pass-2 placement B&B, deletion-based MUS + demotion)
that solves the same `Problem` the container solves and returns the same
`Solution`/`UnsatResponse` shapes — same statuses, same 422 + `unsat_core`
vocabulary, same drop reasons. Modes:

- `container` — today's HTTP hop to the solver container (default).
- `shadow` — container serves; the engine runs alongside for one
  `solver_shadow` comparison line. Never changes the response, but its wall
  is paid *synchronously* on top of the container round trip.
- `fallback` — the engine goes first and is served **only when it certifies**
  (`OPTIMAL`); a crash, the wall guard, an uncertified status, or a 422 all
  re-solve via the container (`solver_fallback` line with the reason). The
  container stays the authority on user-visible errors.
- `worker` — the engine is the only solver; no HTTP hop and no second
  opinion (a crash is a 500, as an unreachable container is).

Promotion path is `shadow → fallback → worker`; rollback at every stage is a
flag flip back to `"container"`. `solver_diagnostics` and `solver_calls`
(migration 0039) both gain `engine`, naming who produced the *served* answer.
`SOLVER_ENGINE_WALL_GUARD_MS` (default 120000) is a fallback-mode **serving**
guard, not a timeout — the engine is synchronous and cannot be preempted.
`[limits] cpu_ms = 300000` is set in every env block for the same reason.

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
SOLVER_ENGINE = "shadow"
# Apply migration 0039 BEFORE deploying (an unmigrated D1 makes every resolve
# log `solver_calls insert failed`), then redeploy:
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
# Watch the comparison lines:
npx wrangler tail --env dev --format json | grep solver_shadow
```

The engine's search was strengthened in a second round (Lagrangian
contention bound, pass-1 branching order + Hall cuts, deterministic LNS
improvement phase, gap-proportional budget controller — allowlist 6 → 4,
internal bench results). It also gained a **fan-out escape
hatch**: `SOLVER_ENGINE_FANOUT` (default `"false"` everywhere — ships dark)
runs the improvement phase's sub-solves as batched RPC to the worker's own
`EngineRpc` entrypoint when the flag is `"true"`, the `ENGINE_RPC` binding
is bound, and the problem has ≥ `SOLVER_ENGINE_FANOUT_MIN_CHUNKS` chunks
(default 24; dev smoke overrides to "1"). The flag may change wall clock,
never the answer (exact under node budgets; see the §P caveat for a
binding wall); any RPC failure degrades to sequential and never fails
the resolve. See runbook §P. The bench set exercises the fan-out code at
corpus scale: `bench/runners/bespoke-fanout.mjs` (worker_threads leaf
pool), the `fanout_*` corpus family, and the `optical_bench.identity`
gate (internal design notes;
internal bench results).

See runbook §P for the architecture, `bound_gap` interpretation, every log-line
shape, the soak procedure and exit criteria, the bench acceptance summary
(including the four allowlisted problems), and known v1 limitations. Smoke:
`bin/engine-smoke.py` (no flag: detects the deployed `SOLVER_ENGINE` off the
Workers settings API and asserts that phase — container/shadow/fallback/
worker; `--phase <p>` pins one; `--phase fanout` is explicit-only, dev-only,
and expects `SOLVER_ENGINE_FANOUT="true"` +
`SOLVER_ENGINE_FANOUT_MIN_CHUNKS="1"` deployed plus a crowded week).

## Membership and account lifecycle

A non-empty `MEMBERSHIP_ALLOWLIST` is authoritative: an existing active user
not on it (and not in `OPERATOR_EMAIL`) is refused at sign-in. The
existing-user branch applies only when no allow-list is configured.
`worker/test/auth/membership.test.ts` pins this against each env's real toml
values. A refused sign-in gets a 403 "Invitation only" page (asks the person
to contact `INVITE_CONTACT`; no redirect to the client), and with an
allow-list set a delisted subject's `refresh_token` grant is refused
(`400 invalid_grant`, chain revoked). Offboard (`bin/optical-admin.py
offboard`) and the `RETENTION_DAYS` sweep are in runbook "Plan 4 cutover" §4
and "Account lifecycle".

**Refresh rotation.** A `refresh_token` grant is single-use under a CAS
(`revoked_at IS NULL`): of a concurrent burst presenting one token, exactly
one mints a new pair and the rest get `400 invalid_grant` `"revoked"`. Every
refused refresh logs `oauth_refresh_refused {reason, client_id}`. Don't
deploy it to an env until the codemode-mcp single-flight refresh fix is live
on every codemode-mcp deployment that talks to that env (runbook §S,
"Single-use refresh rotation").

**Upstream revoke.** `UPSTREAM_REVOKE_ENABLED` (default "false") makes
offboard and a refused sign-in revoke the user's grant at the IdP (Google
revoke endpoint; Microsoft is a no-op). Set it only where the deployment has
its own Google OAuth client: Google's revoke removes the whole user-to-client
grant, so deployments sharing a client would revoke each other's users.
Runbook "Plan 4 cutover" §4.

**Raw-token route.** `CALENDAR_RAW_TOKEN_ENABLED` (default off; exactly
"true" enables) gates `GET /v1/calendar-access-token`; off is a 404 before
auth, like `SELF_SERVE_DELETE_ENABLED`. Only the smoke deployments set
"true" (the harnesses need it: `RawTokenRouteDisabled` otherwise); prod and
trial set "false". Runbook "Auth model".

**Scope enforcement** (SR-01). Every non-GET `/v1` op needs
`scheduler:write` (`403 insufficient_scope`), checked in `requireOwner`
after the bearer and before act-as (`requireWriteScope`,
`middleware/owner-gate.ts`); `findMeetingTime` is the one exemption
(`READ_MUTATIONS`, pinned by `test/auth/write-scope-enforcement.test.ts`).
A new non-GET op gets it for free through `requireOwner`; one with its own
bearer branch must call `requireWriteScope`. Runbook "Auth model".

**Request limits** (SR-02; no flag, no migration). A `/v1` body over
65,536 bytes (counted, not trusted from `content-length`) is `413
{error:"body_too_large", max_bytes}`, before auth (`middleware/body-limit.ts`;
`GET`/`HEAD` uncapped; only `/webhook/google-calendar` and
`/webhook/microsoft-calendar` exempt). Every non-GET bearer call spends one
unit of a write budget, 600 / 60 s per bearer subject (the actor under
act-as), per Cloudflare location, on the `V1_WRITE_LIMITER` `[[ratelimits]]`
binding (every env block, ids x003; created by `wrangler deploy`; not in
`vitest.workspace.ts`), checked 401 → 403 scope → 429 → act-as: `429
rate_limited` + `Retry-After: 60` (`v1_write_rate_limited {op}`; unbound or
failing fails open, warned once per isolate `v1_write_limiter_unbound` /
`v1_write_limiter_error`). Free-size task and template fields are capped in
the Zod schemas (template `task_body` is a strict partial task), and creates
have per-owner quotas: tasks 20,000 total (imported meetings count; the
meeting sync is never refused, and the recurrence sweep stops quietly at
40,000 rows from any source, `recurrence_sweep_capped`), templates 500, and per
rolling 365 days projects 500, feeds 1,000, polls 2,000; past one is `409
{error:"quota_exceeded", resource, limit}`. Tune the caps in
`schema/task.ts`/`template.ts`, the quotas in `db/d1.ts`/`db/quotas.ts`, the
budget in `wrangler.toml` (+ `test/public-read/wiring.test.ts`). Run the
runbook's read-only pre-deploy D1 check for stored over-cap rows first
(runbook "Auth model", "Request limits (SR-02)").

**Smoke D1 target** (INF-02). An explicit `SMOKE_WRANGLER_ENV` must name a
smoke env that owns `D1_DATABASE_ID`; a stale or disagreeing
value is refused at startup (`_smoke_lib.smoke_wrangler_env`, every harness
copy), and unset means the id's owner, else dev. Runbook §D.

**Retention warning.** The `RETENTION_DAYS` (R) sweep emails a warning at
`max(R−14, 1)` days idle and deletes only once the warning is ≥ 14 UTC days
old; any activity clears it. Migration **0041**
(`users.retention_warned_at`) must be applied BEFORE deploying:
`requireBearer` reads the column, so an unmigrated D1 fails every bearer
call. Runbook "Account lifecycle".

**Self-serve deletion.** `SELF_SERVE_DELETE_ENABLED` (default "false") gates
`DELETE /v1/account` (`deleteAccount`, body `{confirm:<own email>}`, needs
`scheduler:write`). Flag off is a 404 that deliberately runs before auth, so
a disabled deployment doesn't reveal the route (polls and the booking page
use 403 `feature_disabled` instead). It runs the full offboard on the
caller's own subject only; the deactivated `users` row (email, role,
timestamps) and `audit_log` are kept and disclosed, for as long as
`DELETED_ACCOUNT_RETENTION_DAYS` says. Runbook "Account lifecycle".

**System mail.** `SYSTEM_MAIL_ENABLED` (default "false") gates Optical's
first-party sender (`worker/src/mail/system-mailer.ts`, SMTP2GO HTTP API),
separate from product mail sent from the user's own mailbox. Needs var
`SYSTEM_MAIL_FROM` and secret `SYSTEM_MAIL_API_KEY`. Off is a silent no-op;
`send` never throws. Log lines and failure statuses: runbook "Account
lifecycle", "System mail".

**Purge window.** `DELETED_ACCOUNT_RETENTION_DAYS` (unset/"0" = keep
indefinitely) is N days after an offboard before the daily sweep deletes the
deactivated `users` row and replaces the subject in `audit_log.subject` and
`.actor` with a keyed `deleted:<hmac>` pseudonym. Prod and dev set "0".
Offboard stamps `users.deactivated_at` (migration **0043**); pre-0043 rows are
stamped on the first run, never mass-deleted. The sweep also logs
`retention_unwarnable {count}` for users it can't warn (never auto-deleted),
and `optical-admin list-users` flags them `overdue_unwarned`. Runbook
"Account lifecycle", "Purge window".

**Agentic safety (runbook §S).** Apply migrations **0042–0046**
BEFORE deploying: without 0043 every sign-in fails (`touchLastSeen` writes
`users.deactivated_at`); without 0045 (`pending_actions.mail_channel`) a
gated op whose own-mailbox confirm send fails 500s at the system-mail
fallback. 0042 and 0045 also back `replanNow` for every client in every env:
on an unmigrated D1 any `replanNow` that sends mail returns 500. Without
0046 (`identity_tokens.login_email`) every sign-in (the store upsert writes
it) and every owner email (`ownerNotificationEmail` reads it) fails.
- *Agent-confirm.* `AGENT_CONFIRM_CLIENT_IDS` (unset = nobody gated; "*" =
  every OAuth client) lists the clients whose consequential ops answer
  `202 awaiting_confirmation` and run only after the user confirms an
  emailed single-use link (`/confirm/{id}`, outside the spec; the POST
  refuses `Authorization` and a foreign `Sec-Fetch-Site`). Gated: `commit`
  and acceptPlan's bearer branch (they email the plan's own accept link),
  the poll ops that email or book, poll title/location edits on an open or
  escalated poll (decision J), booking-page publishing, `bookMeetingTime`
  and `deleteAccount`.
  An identical request while one waits returns the same 202 with no new
  email. At most 20 live pending actions per user
  (`429 too_many_pending_actions`), and at most 3 confirmations per user per
  rolling 24 h sent by the system-mail (SMTP2GO) fallback when the user's own
  mailbox send fails (0045; past that, 503). `replanNow` (every client)
  sends each plan's accept email at most once while its link is live and
  counts toward the same limits; when it skips the email it still answers
  200, with `email_sent: false` and `email_skipped`. Replays re-check state.
  Re-vendor codemode-mcp after any change to this surface.
- *Outbound mail cap.* `OUTBOUND_MAIL_DAILY_CAP` (default 50; "0" = no
  third-party mail (a kill switch, not unlimited)) caps third-party
  recipients per subject per UTC day from the user's own mailbox (migration
  0044). Poll create/nudge/update answer
  `429 mail_cap_exceeded` before any write; mail to the user, calendar
  invites and system mail aren't counted.
- *Untrusted fields.* Response fields carrying third-party text are tagged
  `x-optical-untrusted: true` in the spec, and render snapshots returned over
  the API show others' event titles as "Busy". A plan loses
  `render_snapshot` and `body.warnings` when it is accepted (the daily cleanup
  backfills, and also prunes expired `pending_actions`). `GET /v1/schedule` and `GET
  /v1/plans/{hash}` strip `body.warnings` on read.
- *Delisted users.* With `MEMBERSHIP_ALLOWLIST` set, every cron, webhook
  replan and public page (booking, poll, feed, accept and confirm links)
  does nothing for a subject not on it (`delisted_skip {path}`); retention
  and the purge still run.
- *Provider rebind refusal.* `REFUSE_PROVIDER_REBIND` (default off; exactly
  "true" enables) refuses a sign-in whose email belongs to an account bound
  to a different provider subject or provider. To release it, an operator
  runs the admin rebind (`bin/optical-admin.py rebind <email> --env E --yes`,
  `POST /admin/identity-rebind`). It clears the anchor so the next sign-in
  as that address binds whoever holds it, so confirm who that is first, and
  ends the account's sessions like offboard and wipes its stored refresh
  credential, so the account is idle until the next sign-in (connected
  clients re-authorise, confirm links die, resolve/replanNow answer `409
  identity_credential_missing`; with `UPSTREAM_REVOKE_ENABLED` the grant is
  revoked at the IdP too). It also deletes pending plans, revokes calendar feed
  URLs (recreate them), and kills emailed accept links and organiser poll
  status links (bound to the identity anchor). Accept links minted before that
  build carry no anchor and live up to 72 h, so don't rebind within 72 h of
  deploying it. The booking page stays published for the next holder. Use it
  only where the flag is on. It answers
  `409 subject_drifted` when the owner now signs in under another address
  (`--force` overrides, after confirming ownership) and
  `409 concurrent_update` when a sign-in raced it (re-run). Runbook §S
  "Admin rebind". Smoke: `bin/identity-smoke.py` (A, the admin, rebinds a
  test account B, which then signs in again in a browser; B needs a re-mint
  afterwards).
- *Scope valve.* `REQUIRE_EXACT_PROVIDER_SCOPES` (default: require exact
  provider scopes; only "false" relaxes it) lets a partial grant through
  instead of refusing it. With `DEBUG_LOG="true"` the callback logs the raw
  granted scope string (`dbg_auth_callback_granted_scopes`). Verify the scope
  check by minting on dev and the Microsoft env before deploying prod.

## Calendar event ownership across deployments

**No flag.** Every event a deployment creates (chunks, bookings, poll
bookings) carries the private extended property `optical_deployment` = the
origin of its `OAUTH_ISSUER` (`worker/src/providers/deployment-scope.ts`; no
new var). Both providers strip `scheduler_chunk_id` and `optical_booking` off
an event another deployment stamped, on every read, so commit, the stray
scan, done-by-colour, recolour and the offboard sweep never touch it and it
reads as ordinary busy time. `optical_poll_id` is not stripped (it keeps a
poll meeting out of every deployment's owned-meeting import). An unstamped
legacy chunk is the reader's own only when its task is a tasks row of this
D1; otherwise resolve treats it as external busy time and commit and the
offboard sweep never delete it (`worker/src/planning/scheduler-chunks.ts`).
Commit stamps a legacy chunk of its own plan when it next reconciles it. The
`OAUTH_ISSUER` origin is therefore a durable identity: changing it orphans
every stamped event. One calendar should still never be
connected to two deployments: they'd replan on each other's changes. See
runbook §I, "Which deployment owns an event".

## Delegated access

Gated by `DELEGATION_ENABLED` (default off; exactly "true" enables; on in
the smoke deployments' env blocks, "false" in every other, trial pinned off
for good).
The smoke deployment is dev.
It also needs a
non-empty `MEMBERSHIP_ALLOWLIST`: without one `delegationEnabled` is false
whatever the flag says, because bootstrap creates the principal's active
`users` row, which with no allow-list is membership. Prod has no allow-list
today (Access gates it; accepted for now), so prod can't enable delegation
until it gets one; `test/config/delegation-flag.test.ts` pins flag-on ⇒
allow-list per env block. An assistant (the
*delegate*, API word *actor*) acts for an executive (the *principal*, API
word *owner*) whose Google or Outlook calendar they can already edit. **The
provider's sharing is the delegation**: Optical has no create, approve or
revoke op; the executive un-shares the calendar to end it. Plan:
internal design notes; runbook §T.

- *Contract.* Request header `Optical-On-Behalf-Of: <owner address>` on every
  `/v1` op; act-as responses carry `Optical-Acting-For`. An account with any
  `delegations` row as delegate must name the owner on **every** call, its
  own address included (`400 owner_required {can_act_for}`). `whoami`,
  `listActAs` (header → `400 invalid_header`), `deleteAccount` and
  `getCalendarAccessToken` (`403 act_as_not_allowed`) never act for anyone.
  `GET /v1/act-as` (`listActAs`) lists both directions and refreshes
  existing pairs; `whoami.act_as` is the short form. Every non-GET act-as
  call is audited `acted_for` (subject = owner, actor = delegate).
- *Enrolment.* Explicit only: the first request naming an address the
  caller can write (verified live with the caller's own token, throttled per
  pair) bootstraps the pair, creates a never-signed-in principal's `users`
  row (no `identity_tokens` row) and mails the principal a notice. Every
  sign-in of a principal with an active pair mails them, from their own
  mailbox, the list of who can act for them (`delegation_signin_notice`). The
  calendar list only refreshes existing pairs. A renamed principal's old
  address is refused everywhere (Microsoft: unless the directory still names
  the anchored `tid:oid`). Errors: runbook §T table.
- *Transport* (SR-51). Request-time work under act-as runs on the
  **actor's own pair only** (`resolveCredentialRoute(…, {actor})` →
  `resolveActorRoute`): never the principal's grant, never another
  delegate's credential; an unusable pair fails closed
  (`IdentityCredentialMissingError` → the caller's 409/skip). Pass the actor
  (`c.var.actorSubject`, `ReplayDeps.actorSubject`) to every request-time
  provider factory (`defaultCalendarProvider` / `defaultNotificationProvider`
  / `defaultProviders` `opts.actor`, `hasOutboundMailBudget`). Background
  work (crons, webhooks, DO, public pages, channel arming) keeps the
  per-principal route: their own grant, else the delegate already on
  `calendar_sync.credential_subject`, else the oldest usable active pair
  (`created_at`); `listActAs.transport` reports that one. Meeting find under
  act-as reads attendee free/busy with the actor's visibility. Google at
  `calendarId = <address>`, Graph at `/users/{oid}`. Channels record the arming credential and are stopped with
  it; the principal's first sign-in hands the channel over. Microsoft pushes
  first and falls back to polling (`DELEGATION_POLL_MINUTES`, default "15",
  1–4 → 5, "0" = off) only when Graph refuses the subscription.
- *Mail.* From the principal's mailbox when they hold a grant (the one
  request-time use of their grant under act-as); else through the delegate's
  credential, sending as the principal where possible (Graph `/me/sendMail`
  with `from`, Gmail only with a verified send-as alias), else from the
  delegate's mailbox, always with a "Sent by Optical for P via D" footer,
  capped on the delegate. Under act-as "the delegate" is the actor
  (`resolveActorMailRoute`), also for the cap pre-flight. Agent-confirm under act-as mails the **actor** and re-checks the
  pair at click time; caps and dedupe key on the actor.
- *Private events* (decision 37): shown to a delegate only when the
  principal's sharing gives private-event access (Google `writer`/`owner`;
  Microsoft `write_private` only when the principal has signed in and their
  own calendar permissions give the delegate
  `delegateWithPrivateEventAccess`; a principal who never signed in reads
  Busy); otherwise "Busy" in every render, mail and
  feed the delegate issued (0051), and editing any feed's `reveal_regexes`
  is `403 private_access_required` (nothing applied).
- *Scopes.* Flag on: Google `calendar.calendarlist` + `gmail.settings.basic`
  (required at sign-in); Microsoft `Calendars.ReadWrite.Shared` +
  `User.ReadBasic.All` (requested, **not** required, decision 35; register
  both on the Entra app). Existing users re-consent once; until then
  `403 reconsent_required`.
- *Lifecycle.* Offboarding a delegate stops the channels they armed first;
  rebind and provider switch delete the account's pairs; a Microsoft first
  sign-in binds to the subject its anchor was discovered under. A refresh
  token the IdP rejects (`RefreshGrantRejectedError`) is wiped at once
  (CAS on the ciphertext, `provider_subject` kept; `identity_grant_rejected`),
  so act-as answers `409 identity_credential_missing`. The act-as fast path
  serves a row only while `verified_at` is within 26 h, else a live verify
  decides (a failing one flips the row). The daily pass flips a row whose
  delegate can't prove access (no usable credential or scopes) to
  `access_lost` (`credential_unverifiable`, no notices) once it is 48 h
  unverified (`delegations/verified-recently.ts`). No automatic
  offboarding: `optical-admin list-users` flags unreachable principals
  `no_route`.
- *Kill switch.* `DELEGATION_ENABLED="false"` (or an empty allow-list): act-as stops at once, no new
  work uses a delegate's credential, nothing is deleted.

Smoke: `bin/delegation-smoke.py` (destroys A's and B's tokens: re-mint both
afterwards; never prod or trial). A codemode-mcp `spec.json` re-vendor is
due after the November 2026 security fixes: wave 1 changed descriptions
only (the `listActAs` `transport` text and `API_OVERVIEW`'s scope and act-as
sentences); wave 2 adds one op, `cancelBooking` (+1; its surface-review
entry should default to `allow`, Claude.ai has no elicitation), and changes
the `listBookings` and `resolveMeetingPoll` descriptions; wave 3 adds no op
but changes descriptions: `createTask`'s and every quota-checked create's
(`createTemplate`, `createProject`, `createMeetingPoll`,
`createCalendarFeed`) 409 `quota_exceeded`, `updateTask`'s 400
`invalid_meeting_patch`, the field caps, the 429s that now name
`rate_limited`, and `API_OVERVIEW`'s request-limits paragraph (413 and 429
on every write). Group-cost moves (an internal PR) add one op, `cancelMeeting`
(+1, surface-review default `allow`), `meeting_attendees` and
`group_placement` on task responses (both only where
`GROUP_COST_MOVES_ENABLED` is on, as their descriptions say), both keys on
the `updateTask` request,
`replanNow`'s `email_sent` on `no_diff`, and changed descriptions: `commit`,
`updateTask` (its description and its 400 response), `group_placement`,
`movable_verdict.reason`, `attendee_enforcement`, `getMeetingPolicy`,
resolve `warnings` and `replanNow`.

## Internal meeting find

Gated by `MEETING_FIND_ENABLED` (default off; exactly "true" enables; "true"
in the smoke deployments' env blocks, "false" in prod and trial; off is
`403 feature_disabled` after auth).
The smoke deployment is dev.
`POST /v1/meeting-find` (`findMeetingTime`, `scheduler:read`) ranks up to 5
slots for the caller plus up to 8 attendees by the total cost to everyone:
attendee free/busy is read through the caller's own access (any unreadable →
`422 attendee_availability_unknown`), and Optical attendees' own weeks are
priced in-worker (drops first, then a normalised sum of the other costs),
returning numbers, never titles, plus a 15-minute token.
`POST /v1/meeting-find/book` (`bookMeetingTime`, `scheduler:write`,
agent-confirm gated) re-reads the slot's free/busy, refuses busy that is new
since the find (`409 slot_unavailable`), and creates one event on the
requester's calendar stamped `optical_find`: no `bookings` row, nothing
written to any attendee. Book is idempotent per find (`409 already_booked`
for another option of a booked find). Plan:
internal design notes; runbook §U.

| Var | Default | Notes |
|---|---|---|
| `MEETING_FIND_COST_POLICY` | `normalised_sum` | unknown → default + `meeting_find_policy_unknown` |
| `MEETING_FIND_HOURLY_LIMIT` | 20 | finds per actor per rolling hour; "0" = no finds |
| `MEETING_FIND_ATTENDEE_HOURLY_CALLS` | 120 | calls on one person's credential; over it `limited` (meetings priced frozen); their window reads still run |
| `MEETING_FIND_REQUESTER_HOURLY_CALLS` | 500 | attendee calls one actor's finds may cause; "0" = no finds |
| `MEETING_FIND_MIN_NOTICE_MINUTES` | 60 | earliest start from now |
| `MEETING_FIND_SHORTLIST` | 8 | slots priced exactly; floor 5 |
| `MEETING_FIND_WALL_BUDGET_S` | 20 | whole find, reads included; "0" = estimates only |
| `MEETING_FIND_PASS_TIME_LIMIT_MS` | 300 | per engine pass |

Unset or unparseable → the default, negative → 0 (`meeting-find/config.ts`);
only the flag, the policy and the fan-out flag are in `wrangler.toml`.

- *Writes nothing.* A find prepares each Optical person's weeks read-only
  (`prepareResolveProblem(…, {readOnly:true})`): no D1 row, calendar event,
  tag, sync token, verdict, plan, `solver_calls` row or mail. Its only writes
  are audit rows, plus the token cache and the CAS-guarded Microsoft
  refresh-token rotation that any use of a grant makes.
- *Audit and limits.* `audit_log` rows, counted over a rolling hour: one
  `meeting_find` per find past the hourly limit check (written before any
  provider call), one `meeting_find_attendee_read` **per provider call** on
  an attendee's credential, one `meeting_find_book` per event. Under act-as
  the owner is the requester and the limits key on the actor; the
  requester's reads (attendee free/busy, their own weeks, an RPC leaf too)
  and the booked event use the actor's own credential (SR-51), so an
  attendee who shares only with the owner is `422
  attendee_availability_unknown`. Group moves' `group_move_attendee_read`
  rows count toward the attendee call limit, never the requester limit.
- *Degrade.* An attendee whose own credential can't serve (missing, a
  refresh rejected with the typed `RefreshGrantRejectedError`, access
  denied, the Microsoft kill switch) is priced calendar-only; a transient or
  thrown (non-credential) free/busy failure is `503 availability_read_failed`
  (`Retry-After: 60`).
- *Fan-out.* `MEETING_FIND_FANOUT` (default "false") fans per-person leaves
  out over `ENGINE_RPC`; failures degrade in-process (`meeting_find_fanout`).
  `EngineRpc.pricePerson` refuses unless both flags are "true", the person
  is an active party and the window is at most 14 days; the wire budget is
  clamped.
- *Frozen found meeting.* With `OWNED_MEETINGS_ENABLED` the booked event is
  imported as an owned meeting but held in place by every resolve
  (`movable_verdict.reason: "group_placed"`, never offered by the booking
  page): frozen unless displaced, and with `GROUP_COST_MOVES_ENABLED` a
  displaced one moves at group cost (see "Owned movable meetings").
  `optical_find` is not deployment-stripped.

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
MEETING_FIND_ENABLED = "true"
# No migration. Redeploy:
op run --env-file=../.env -- npx wrangler deploy --env dev
```

Smoke: `bin/meeting-find-smoke.py` (smoke envs only; needs
`OWNED_MEETINGS_ENABLED` on; C is `[google].c`, and S1 offboards C (A is an
admin) so the find sees a calendar-only attendee, under both providers: it
destroys C's tokens, so the smoke runner needs C signed in, queues the run
after every other run that needs C, and offers C's sign-in when the queue
drains; the run shares B's and C's free/busy with A itself, C via
`bin/google-direct-login.py C`'s token; it seeds an A-organised meeting B
accepts, and checks the `meeting_find` log line shows the D12 second wave
(`shared: 1, waves: 2`) through `wrangler tail`, so every mode needs
`CLOUDFLARE_API_TOKEN`; `--fanout`, `--provider microsoft`). codemode-mcp is re-vendored alongside (+2 ops).

**Known v1 limitations (see runbook §U for the full list):** addresses only
(directory lookup later); calendar-only attendees use the requester's hours;
a found meeting never moves for fit, only when displaced (group-cost moves on); uncertified
people's numbers are approximate (prefer all-certified options); the numbers
reveal more than free/busy (movable vs hard busy, how full the week is,
fit curve, guest counts, account status; runbook §U) (accepted, D8); fan-out
doubles attendee reads and audit rows; reads by a failed RPC leaf aren't
audited; the limits can overshoot by a concurrent burst; two concurrent
books of one find can both create the event; book doesn't re-check the
requester's own calendar; the attendee call limit marks a person `limited`
but doesn't cap reads on their credential.


