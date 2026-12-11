# Operator Runbook — First Test Run

Top-to-bottom path from a fresh Cloudflare account to a working scheduler.
Assumes you have a Cloudflare zone on the same account you'll deploy to.

## Auth model

**`/v1/*` routes** are bearer-authenticated. Callers supply an OAuth bearer token
minted via the PKCE flow (`bin/mint-token.py`).

**`/admin/*` routes** are admin-bearer — gated by `requireBearer` +
`requireAdminSubject` + `requireScope("admin")` — **except `/admin/dev-ui`**,
which remains Cloudflare Access-gated (the only human-facing, browser-only
route). All other `/admin/*` routes accept the bearer alone; a CF_Authorization
cookie is not required and not checked.

**Privileged OAuth scopes:**
- `calendar:raw-token` — mint a raw upstream access token (Google or
  Microsoft, whichever provider the subject signed in with) via
  `GET /v1/calendar-access-token`. Restricted to clients whose
  `oauth_clients.allowed_scopes` lists this scope; it is not role-gated, so
  every user who signs in through such a client can mint one. The route
  exists only where `CALENDAR_RAW_TOKEN_ENABLED` is exactly `"true"` (the
  smoke deployments; prod and trial set `"false"`). Anywhere else it answers
  `404 {"error":"not_found"}` before any auth check, so no IdP fetch happens.
- `admin` — reach cross-user `/admin/*` operations. Requires the subject to
  carry `role='admin'` in the `users` table; the `/auth/callback` handler
  narrows the granted scopes to `admin` only for subjects with that role.

**Scope enforcement** (SR-01, security review 2026-11-10). Every non-GET
`/v1` operation needs `scheduler:write`; `GET`/`HEAD`/`OPTIONS` need only a
valid bearer (`scheduler:read`). The one exemption is `findMeetingTime`
(`POST /v1/meeting-find`, a read), listed in `READ_MUTATIONS`
(`middleware/owner-gate.ts`); adding another is a deliberate edit of that
set, whose exact contents the registry walk in
`test/auth/write-scope-enforcement.test.ts` pins. The check
(`requireWriteScope`) runs inside `requireOwner`, after the bearer (401
first) and before act-as resolution, so a refused write never resolves a
principal, bumps `last_seen` or writes an `acted_for` row. The answer is
`403 {"error":"insufficient_scope","required":"scheduler:write"}`. The
tasks, templates and projects sub-apps go through the same gate
(`mountOwnerGate` in `v1.ts`); `acceptPlan`'s bearer branch calls
`requireWriteScope` itself (its capability-link branch has no bearer and no
scope). `resolve` and `commit` run the gate inside the handler, so a
malformed body there is a 400 before the scope is checked. Untouched: the
webhooks (channel auth), the public booking, poll, feed and confirm pages,
and `/admin/*` (its own `admin` scope). Every client in use requests both
scopes (`bin/mint-token.py` defaults to both), so only a token minted with
`scheduler:read` alone sees the 403.

A per-client `oauth_clients.allowed_scopes` column bounds what each client may
be granted. To grant admin access to `smoke-cli`, re-register it with the
`admin` scope (see §B.5 below).

**Smoke harnesses** authenticate with the bearer alone. They no longer need a
Cloudflare Access JWT (`CF_Authorization` cookie / header). `bin/mu-smoke-login.py`
only mints and prints per-account bearer env vars now — it does not harvest a CF
cookie.

**Minting identities (`bin/mu-smoke-login.py`).** Pass every letter you need
in one invocation and get back a single combined eval-able env block — each
letter is still its own interactive Google OAuth dance, run sequentially
(switch Google accounts when prompted between identities). Pass all three
account emails every time — they become the `*_EXPECTED_EMAIL` vars, and the
script checks each freshly minted bearer against the matching one via
`GET /v1/whoami` before moving to the next letter, so a wrong-account login
fails at mint time instead of mid-run (`--no-verify` skips the check). The
check is the harnesses' own preflight (`check_whoami_body`): the email must
match exactly, case included, and the provider must match `--provider`. A
whoami that answers with an error (e.g. `401 invalid_token`) or without an
email fails the mint; only a whoami that can't be reached at all is skipped
with a NOTE:

```bash
DEV=https://scheduler-dev.example.com
EM="--email-a a@example.com --email-b b@example.com --email-c c@example.com"
eval "$(bin/mu-smoke-login.py A B C --url $DEV $EM)"
```

A wrong-account login on one letter (e.g. B) still prints the exports for
every letter that minted before it (A here) — you get a non-zero exit and a
stderr note naming which letter(s) didn't mint, but not silence; re-run just
the missing letter(s) once you've switched accounts. Each letter can also be
minted on its own, one invocation per account, if you'd rather interleave
minting with other setup:

```bash
eval "$(bin/mu-smoke-login.py A --url $DEV $EM)"
eval "$(bin/mu-smoke-login.py B --url $DEV $EM)"   # switch Google account!
eval "$(bin/mu-smoke-login.py C --url $DEV $EM)"   # meeting-smoke / poll-smoke
```

Each run exports `SCHEDULER_URL`, `D1_DATABASE_ID` (chosen by `--url`'s host:
`scheduler-dev` for the dev host, explicitly
`unset D1_DATABASE_ID` for any other host — never prod, and never a stale
value left over from a previous run's export), the minted letter's
`_BEARER`/`_REFRESH`/`_EXPECTED_EMAIL`, the other letters' `_EXPECTED_EMAIL`,
and poll-smoke's `INVITEE_A_EMAIL` / `INVITEE_B_EMAIL` (mailboxes, not
identity letters: they are accounts **B** and **C**, since poll-smoke's
organiser is identity A). That covers every env var `multiuser-smoke.py`,
`meeting-smoke.py` and `poll-smoke.py` require except `CLOUDFLARE_API_TOKEN`
(injected by `op run`) and poll-smoke's hand-relayed `*_TOKEN` invitee links.

**Microsoft letters (`--provider microsoft`, 2026-09-02).** The same script
mints Microsoft identities: `eval "$(bin/mu-smoke-login.py A --provider
microsoft --url $DEV --email-a <ms-account>@outlook.com)"` (dev must
have the Microsoft provider enabled first — see §O "Microsoft smoke on
dev"). Prompts say "Microsoft account" and suggest an
InPrivate window (not the Google chooser); the exported block uses a
**distinct env family**, `MS_<L>_BEARER`/`MS_<L>_REFRESH`/
`MS_<L>_EXPECTED_EMAIL`/`MS_<L>_MINTED_AT` (and `MS_<L>_CLIENT_ID` when
non-default, else an `unset` of it) instead of plain `<L>_*`, so one shell can hold a Google cast
and a Microsoft cast at once — `smoke-runner.py`'s `compose_env` projects
`MS_<L>_*` onto plain `<L>_*` automatically when a run's identity is a
Microsoft letter, but a **direct** (non-runner) invocation of
`multiuser-smoke.py`/`meeting-smoke.py` against a Microsoft identity has to
map the family by hand first, e.g.:

```bash
A_BEARER=$MS_A_BEARER A_REFRESH=$MS_A_REFRESH \
  A_EXPECTED_EMAIL=$MS_A_EXPECTED_EMAIL \
  bin/multiuser-smoke.py --provider microsoft --dry-run
```

`--email-<l>` may be omitted for either provider: `mu-smoke-login.py` then
tries the smoke-runner config first (`[google].<l>` or `[microsoft].<l>`,
per `--provider`) before prompting; `--no-config` skips that lookup.
`INVITEE_A/B_EMAIL` are never emitted under `--provider microsoft` — poll
invitees stay the Gmail smoke mailboxes from `[poll]`, never Microsoft
letters.
`MSA` (`--provider microsoft` only) mints a personal Microsoft account as
`MS_MSA_*` (email from `--email-msa`, `MS_MSA_EXPECTED_EMAIL` or the
config's `[microsoft].msa`): the smoke runner's `microsoft:msa` slot,
delegation-smoke's M.MSA (§T "The MSA slot").

**Smoke runner verdicts (`bin/smoke-runner.py`).** Each run's row and its
`runs.jsonl` record (which carries the run's `extra_args`) get one status:
`PASS`, `FAIL`, `ALL_SKIPPED` (exit 2 *and* the harness's own all-skipped
line, e.g. `ALL SCENARIOS SKIPPED`, `ALL STEPS SKIPPED`, `nothing genuinely
exercised`, `feed-check SKIP:`; exit 2 without one is `FAIL`), `PARTIAL`
(exit 0 but not everything ran: any level skipped, in every harness, even
when it then prints `ALL PASS`, as booking does after `B8b SKIP`; also
engine-smoke `--no-tail`), `DRY_RUN` (reset-smoke-env
`--dry-run`, never recorded as a reset; also a custom run, key `c`, whose
args carry `--dry-run` or `--self-test` and that exits 0 with no FAIL line;
exit 1 stays `FAIL`) or `SUSPECT`. `SUSPECT` means exit
0 disagrees with the output: a FAIL line, no terminal line (reset needs
`seeded N events across …`, plus `cleared entire primary calendar …` under
`--clear-all`), every level skipped, the parsed levels not equal to the
levels selected, a `TOTAL` that doesn't add up (`TOTAL 0/0` never passes),
an unknown poll step label, or residue (`  - ` items under `CLEANUP — NOT
cleaned:`, or a `CRITICAL:` line). A run with any skipped level is
`PARTIAL`, never `PASS`, and the skipped level shows as a SKIP chip on that
row; a run with every level skipped is still `SUSPECT`. The queue planner
orders a batch: `reset-smoke-env` first; then every run that destroys no
tokens, and the safe halves of split runs, in the order selected; then the
token-destructive parts (multiuser M7, identity-smoke, delegation-smoke,
meeting-find-smoke's offboard of C), each judged by the levels it will
actually run (the selection, or the harness's default when the selection is
empty). Those go in greedy order: next is the part whose destroyed slots
the fewest other remaining parts need, ties in selection order, so a part
that kills a slot another part still needs runs after it. A lone run isn't
split. The interactive harnesses (identity-smoke, delegation-smoke)
run on the real terminal, so the runner sets `SMOKE_SUMMARY_PATH` to a file
under its `logs/`; the harness writes its step lines and `TOTAL` there
(`--summary-file`), and that file is classified and kept as the run's log.
No file means `SUSPECT`, never a pass.

**Account A's delegation slot.** delegation-smoke needs A on a client the
env gates with agent-confirm (`AGENT_CONFIRM_CLIENT_IDS`), and every other
ladder needs A ungated. So account A has two slots per provider:
`<provider>:a` (always `smoke-cli`) and `<provider>:a-dlg` (always the
`delegation_client` under `[google]` / `[microsoft]` in config.toml,
default `smoke-cli-delegation`; settings: "google delegation client",
"microsoft delegation client"). The runner seeds `a-dlg` from `A_DLG_*` /
`MS_A_DLG_*` (`bin/mu-smoke-login.py A_DLG` prints them) and projects it as
delegation-smoke's `A_*` and `A_CLIENT_ID`; no other harness gets it. Every
other slot is minted under `smoke-cli` whatever client the shell's export
names. An `A_*` (or `MS_A_*`) export whose `_CLIENT_ID` isn't `smoke-cli`
seeds `a-dlg` instead of `a`, with a one-line notice; `a` then shows ABSENT
until signed in. The two clients' refresh chains are independent; an
offboard of A ends both.

**Unattended runs.** `a` selects every mode of the campaign provider that
the current target can run (anything not blocked by config: a missing
sign-in or the day gate doesn't count), and `r` queues the lot in the order
above. The queue never stops for a question between runs. A finished
token-destructive run marks the slots it destroyed dead in memory (STALE,
"offboarded by <harness>"), even when it failed, since the runner can't tell
whether the offboard happened. A later run that needs a dead or missing slot
completes `BLOCKED` ("needs re-mint: google:b") and the queue moves on.
When the queue drains, one screen lists the slots to sign in and the runs
blocked on them (`y`/enter signs them all in, one browser sign-in per slot
in one terminal hand-off, then re-queues those runs in the same order;
`n`/escape leaves them `BLOCKED`). Each slot signs in against the target of
the run that needed or destroyed it, even if you have pressed `t` since
(Microsoft slots always use the Microsoft host). A failed sign-in changes
nothing for that slot, and the next slot is still tried; a slot declined or
failed isn't offered again in the same drain. If another screen is open
when the queue drains (history, the log viewer, settings, a drawer), the
offer waits and says so once. Ctrl-C at a sign-in aborts that login only.
The completed row keeps its `[re-mint X after it runs]` note, which
describes the run; the identity pane shows the slot's current state. The
pane lists the campaign provider's slots first (Microsoft rows on top under
`provider: microsoft`, Google rows otherwise) and re-orders when `P`
switches provider. A blocked run's reason doesn't start with the mode's
advisories; the harness drawer shows those.

**Signing in from inside the runner.** You don't have to quit, re-mint in
the shell and relaunch. Before a campaign, press `M`: it signs in, one after
another in one terminal hand-off, every slot of the campaign provider that
the selected harnesses (or, with none selected, any harness) project and
that has an email in config.toml (a/b/c, `a-dlg`, and `msa` on Microsoft).
Its confirm lists exactly what it will sign in; FRESH slots are skipped
unless you press `a` there ("all, including fresh"). One failed sign-in
doesn't stop the rest, and a notice sums up each slot's outcome. Any time
the queue is idle, focus an identity row and press `m` to sign that one slot
in the same way, against the current target (`microsoft.attendee` has no
login). The focused row is highlighted. The new tokens live only in the
runner's memory: nothing is written to `runs.jsonl`, the logs or any file.
Your shell still holds the old, revoked tokens, so on exit the runner prints
to stderr each slot it re-minted with the `eval "$(…)"` command that
refreshes it in the shell (no token is printed). Signing in from the shell
and relaunching still works as before.

**Running a harness with custom args.** Highlight a harness row and press
`c` ("run with args"). The field starts with the exact args the runner would
pass that row for the campaign (e.g. `--provider microsoft --levels 3,4`);
edit it or pick a debug preset under it (regression-smoke
`--keep-artifacts`, `--levels`, `--starting-monday`, and the like), then
enter to queue it, escape to cancel. The script is fixed by the row and the
args go to it as argv (`shlex`, no shell). It runs like any other run (same
tokens, log, re-mint offer), with its levels read from the `--levels` you
passed, so `--levels 7` on multiuser still marks B dead (not with
`--dry-run`). Args that point the run at another env or provider
(`--provider`, `--wrangler-env`, `--url`) are refused in the modal and
nothing is queued; change the target (`t`) or provider (`P`) instead. So
are args that switch the row to another mode (booking `--mode`, meeting
`--accounts`, engine `--phase`, meeting-find `--fanout`, regression
`--webhook-check`/`--feed-check`, changed, added or dropped): pick that mode
in the drawer (enter). The
row and the history screen show `[custom: <args>]`, and the `runs.jsonl`
record carries `custom: true` and `custom_args`.

**Stopping a run (kill switch).** `K` drops every queued run (their rows
read "cancelled (kill switch)") and sends SIGINT to the running harness's
process group (each harness runs in its own session), so its own cleanup
still runs: calendar events, tasks, settings and sharing it set up are
removed as on a normal failure. Press `K` again to SIGKILL it at once (no
cleanup; run reset-env afterwards). The run's row and `runs.jsonl` record
read FAIL "killed by operator". An interactive harness (identity,
delegation) owns the terminal; stop it with Ctrl-C.

**Smoke runner environment.** `compose_env` builds each run's environment
from the runner's own, minus every smoke variable the shell carries
(`SMOKE_*`, `SCHEDULER_*`, the `<L>_*` and `MS_<L>_*` token families, the
poll token vars), so a stale export from an earlier campaign can't retarget
or re-identify a run; it then sets the target (`SCHEDULER_URL`,
`D1_DATABASE_ID`, `SMOKE_WRANGLER_ENV`) and projects the run's identities.
One `SMOKE_*` variable passes through because it is machine config, not
campaign state: `SMOKE_WRANGLER_DEV_PORT`, a pinned port for a forced-cron
`wrangler dev` (booking-smoke decline's D7). It's optional: unset, the
harness takes a free loopback port from the OS.

### Request limits (SR-02)

Three limits on `/v1`, security review 2026-11-10 (plan
internal design notes §2, §3). No migration, no flag, no
upgrade script: the caps and quotas are code constants, and the one new
binding is created by `wrangler deploy` from `wrangler.toml`.

**Body cap.** A `/v1` request body over 65,536 bytes is
`413 {"error":"body_too_large","max_bytes":65536}`
(`worker/src/middleware/body-limit.ts`, mounted first on `v1`). The bytes
are counted: a `content-length` over the cap is refused without reading,
but the header never lets a body through, so a chunked or understated body
is read only up to the cap. It runs before auth (an oversized request gets
the 413 whoever sends it, and nothing is read for a 401). `GET` and `HEAD`
are not capped (no body). Exempt, matched exactly: `/webhook/google-calendar`
and `/webhook/microsoft-calendar` (the Graph webhook takes batched
notifications); `/webhook/subscribe` is a bearer op and is capped.

**Write budget.** Every non-GET bearer call spends one unit of its bearer
subject's budget on the `V1_WRITE_LIMITER` Workers Rate Limiting binding:
600 writes / 60 s per subject, counted per Cloudflare location
(`worker/src/middleware/write-limit.ts`). Under act-as the key is the
**actor** (the delegate), never the owner. Order in `requireOwner`: 401
bearer → 403 `insufficient_scope` → 429 budget → act-as, so a refused write
never resolves a principal or writes an `acted_for` row; `acceptPlan`'s
bearer branch spends after its own `requireWriteScope`. `findMeetingTime` (a
POST read) spends too. Over it: `429 {"error":"rate_limited"}` +
`Retry-After: 60`, nothing done. Log lines: `v1_write_rate_limited {op}`
(operationId only); an unbound or throwing binding fails open, warned once
per isolate as `v1_write_limiter_unbound` / `v1_write_limiter_error`.
The binding is a third `[[ratelimits]]` entry in every env block
(`namespace_id` prod 1003, dev 2003; tune `simple = { limit, period }`
there, then `worker/test/public-read/wiring.test.ts`, which pins all three
limiters per block). It is **deliberately not mirrored** in
`worker/vitest.workspace.ts`: the suite writes far faster than any client
as the same fixture subjects; the limiter's tests inject a fake.

**Field caps.** In the Zod schemas, so every route and the OpenAPI document
carry them; over a cap is `400 validation_failed`.

| Field | Cap |
|---|---|
| task `title` | 500 chars (unchanged) |
| task `location` | 500 chars |
| task `chunks` | 100 |
| task `preferred_windows` / its `days` | 50 / 7 |
| task `dependencies` | 50 |
| `before_event.ref`, `source.external_id` | 1,024 chars (Google event ids reach 1,024) |
| `movable_verdict.reason` | 200 chars |
| template `rrule` | 512 chars |
| template `task_body` | a strict partial task: the task caps above, an unknown key is a 400 (see "Recurring tasks") |
| booking page `days` / `durations_minutes` / `location.modes` | 7 / 12 / 4 |

**Row quotas.** Counted inside the INSERT, so a burst at the boundary
admits exactly one row. Past one: `409 {"error":"quota_exceeded",
"resource","limit"}`, nothing written.

| Resource | Quota per owner |
|---|---|
| tasks | 20,000 rows in total, every status (imported meetings count; the meeting sync is never refused; the recurrence sweep is not refused at 20,000 but stops at 40,000 rows from any source, see "Recurring tasks") |
| templates | 500 held at once |
| projects | 500 per rolling 365 days |
| busy feeds | 1,000 per rolling 365 days, revoked included (the 10-active cap is separate, `409 feed_limit`) |
| meeting polls | 2,000 per rolling 365 days, every status |

**Before deploying (operator, read-only).** Rows stored before the caps
keep their bodies: an over-cap task row fails every later `PATCH` with 400
(the merged body is re-parsed), and an over-cap template is skipped at
materialisation. Run this against each env before its first deploy of the
caps (prod: drop `--env`), and expect empty results; anything listed needs
its owner told (or the row trimmed) before the deploy:

```bash
cd worker && op run --env-file=../.env -- npx wrangler d1 execute DB --env dev --remote --command "
SELECT owner_subject, COUNT(*) AS over_cap_tasks FROM tasks
WHERE length(json_extract(body, '\$.location')) > 500
   OR json_array_length(body, '\$.chunks') > 100
   OR json_array_length(body, '\$.preferred_windows') > 50
   OR json_array_length(body, '\$.dependencies') > 50
   OR length(json_extract(body, '\$.source.external_id')) > 1024
   OR length(json_extract(body, '\$.movable_verdict.reason')) > 200
   OR EXISTS (SELECT 1 FROM json_each(body, '\$.preferred_windows') w
              WHERE json_array_length(w.value, '\$.days') > 7)
   OR EXISTS (SELECT 1 FROM json_each(body, '\$.dependencies') d
              WHERE length(json_extract(d.value, '\$.ref')) > 1024)
GROUP BY owner_subject;
SELECT owner_subject, COUNT(*) AS over_cap_templates FROM task_templates
WHERE length(json_extract(body, '\$.rrule')) > 512
   OR length(json_extract(body, '\$.task_body.location')) > 500
   OR json_array_length(body, '\$.task_body.chunks') > 100
   OR json_array_length(body, '\$.task_body.preferred_windows') > 50
   OR json_array_length(body, '\$.task_body.dependencies') > 50
   OR EXISTS (SELECT 1 FROM json_each(body, '\$.task_body.preferred_windows') w
              WHERE json_array_length(w.value, '\$.days') > 7)
   OR EXISTS (SELECT 1 FROM json_each(body, '\$.task_body.dependencies') d
              WHERE length(json_extract(d.value, '\$.ref')) > 1024)
GROUP BY owner_subject;
SELECT 'tasks' AS t, owner_subject, COUNT(*) AS n FROM tasks GROUP BY owner_subject HAVING COUNT(*) >= 15000
UNION ALL
SELECT 'templates', owner_subject, COUNT(*) FROM task_templates GROUP BY owner_subject HAVING COUNT(*) >= 400;"
```

The last query lists owners near the tasks or templates quota (a create
past it is refused; nothing existing is touched).

## A. Google Cloud setup (one-time, ~15 min)

1. **Create a project** in the [Google Cloud Console](https://console.cloud.google.com/).
2. **Enable APIs:** Calendar API + Gmail API.
3. **Configure OAuth consent screen:**
   - User type: External
   - App name: "Scheduler" (or your choice)
   - User support email + developer contact: your operator email
   - Scopes: Calendar (`.../auth/calendar.events`) + Gmail send (`.../auth/gmail.send`)
   - Test users: add the sandbox Google account you'll authenticate as
4. **Create OAuth client:**
   - Application type: Web application
   - Authorized redirect URI: `https://<subdomain>.<zone>/auth/callback` (run `cd infra && tofu output google_oauth_redirect_uri` after Step B.1 to get the exact value)
5. **Capture credentials:** client ID and client secret. Hold these aside for Step B.3.

> **Note on Testing mode:** while the OAuth consent screen is in "Testing" state,
> refresh tokens issued to your sandbox user expire after 7 days. Acceptable for
> a sandbox run; publish (with verification) before promoting to daily use.

> **Your OAuth client, your terms with Google.** Optical reads Google user data
> through this client, so that data is governed by whatever terms exist between
> your organisation and Google, which may or may not allow data from Google APIs
> to be used to train AI models. Optical runs no model itself, but the AI
> assistant you connect to it receives users' scheduling data. Check those terms,
> and the assistant provider's training settings, before connecting one.

## B. First-time bootstrap (one-time, ~10 min)

1. **Provision Cloudflare resources:**
   ```bash
   cd infra
   cp terraform.tfvars.example terraform.tfvars
   $EDITOR terraform.tfvars     # fill in account_id, zone_id, zone_name, operator_email
   export CLOUDFLARE_API_TOKEN=...  # scope: Account/D1+KV+Workers+Access:Edit, Zone/DNS:Edit
   tofu init
   tofu apply
   ```
   Capture `tofu output -json` for the next step.

2. **Update `worker/wrangler.toml`:**
   - `[[d1_databases]].database_id` ← `d1_database_id` output
   - `[[kv_namespaces]].id` ← `kv_namespace_id` output
   - `[vars].ACCESS_POLICY_AUD` ← `access_application_aud` output
   - `[vars].OAUTH_ISSUER` ← `oauth_issuer` output
   - `[vars].GOOGLE_OAUTH_REDIRECT_URI` ← `google_oauth_redirect_uri` output
   - `[vars].ACCESS_TEAM_DOMAIN` ← copy from Cloudflare Zero Trust dashboard (e.g. `https://<team>.cloudflareaccess.com`); not derivable from TF outputs
   - `[vars].GOOGLE_OAUTH_CLIENT_ID` ← the client ID from Step A.5
   - `[vars].PROVIDER` ← `"google"`
   - `[vars].OPERATOR_EMAIL` ← comma-separated allowlist of Google identities permitted to complete federated login (e.g. `"you@op.example,sandbox@gmail.com"`). The account you log in as in Step B.6 becomes the connected Calendar/Gmail account.

3. **Push secrets:**
   ```bash
   GOOGLE_OAUTH_CLIENT_SECRET=<from-step-A.5> ./bin/bootstrap-secrets.sh
   ```
   (Generates `TOKEN_HASH_PEPPER` and `WEBHOOK_CHANNEL_TOKEN`, pushes Google client secret. Idempotent.)

   **Non-prod env (`--env <name>`):** run
   `op run --env-file=<f> -- ./bin/bootstrap-secrets.sh --env <name>`. In this
   mode every secret comes from an env var of the same name: nothing is
   generated and nothing is prompted for, and a missing or empty var fails the
   run before any `secret put`. Already-set secrets are skipped. Each env has a
   fixed secret set in the script, and an env without one is refused. The run
   fails closed if `wrangler secret list --env <name>` fails, so if the Worker
   doesn't exist yet, deploy it first (step 4) and re-run. There is no
   `--env prod`: prod is the top-level config, reached by omitting the flag.

4. **Deploy:**
   ```bash
   ./bin/deploy.sh                 # prod (top-level config)
   ./bin/deploy.sh --env <name>    # an [env.<name>] block
   ```
   Applies D1 migrations, then deploys the Worker. With `--env`, every wrangler
   call carries `--env <name>` and the migration uses the binding form
   (`d1 migrations apply DB --env <name>`), because a non-prod D1 only exists
   under its `[env.<name>]` block. `--env prod` is refused.

   **Solver deployment is out of scope of this runbook.** See
   `worker/docs/plan-d-deploy.md` for the existing notes; the Worker assumes
   a Worker named `weekly-scheduling-solver` exists (per `[[services]]`
   binding in `worker/wrangler.toml`). Deploy that separately before
   exercising `/v1/resolve`.

5. **Register a PKCE client for programmatic callers:**
   Auth federates to Google now; programmatic callers use the authorization-code
   + PKCE flow (the device-code flow was removed). Register each client's
   redirect URI in the `oauth_clients` table via the helper:
   ```bash
   # CLI/smoke client used by bin/mint-token.py (localhost redirect).
   # Include all scopes the client may be granted — admin grants cross-user
   # /admin/* access; calendar:raw-token grants /v1/calendar-access-token.
   ./bin/register-pkce-client.sh smoke-cli http://localhost:8976/callback \
     --scopes "scheduler:read scheduler:write calendar:raw-token admin"
   # codemode / other programmatic callers: register their real redirect_uri.
   ```
   (Clients are `type='pkce'`; there is no `'device'` client type anymore.)

   **Re-registering an existing client** to add new scopes (e.g. after the
   bearer-auth consolidation) re-runs the same command above — it is
   idempotent. Then re-mint each account's token (§B.6) so the new scopes are
   included in the granted set.

6. **Connect the operator's Google account + mint a token (federated PKCE):**
   ```bash
   ./bin/mint-token.py --url https://<subdomain>.<zone> --client-id smoke-cli
   ```
   - Opens the browser and federates to Google. **Log in as an account listed in
     `OPERATOR_EMAIL`** — for a sandbox run, the Test User you added in Step A.3.
   - A refused sign-in (not on `MEMBERSHIP_ALLOWLIST` / `OPERATOR_EMAIL`) shows an
     "Invitation only" page in the browser and never redirects back, so the script's
     localhost listener gives up after `--callback-timeout` seconds (default 300) and
     prints a hint naming that page (Diagnostics).
   - On success the worker persists *that account's* Google refresh token in the
     `identity_tokens` table (encrypted with `TOKEN_HASH_PEPPER`) — this is what
     connects Calendar + Gmail — and the script prints `export` lines for
     `SCHEDULER_BEARER` and `SCHEDULER_REFRESH_TOKEN`. Save them (1Password/.env).
   - The federated `/auth/callback` does double duty here: Google consent **and**
     optical token issuance. There is no separate `/auth/google/start` step.
   - The connected account (whoever you logged in as) becomes the active subject;
     `/admin/active-account` reflects it.
   - The scopes granted are bounded by the client's `allowed_scopes` (set in §B.5)
     and the subject's role. For an admin subject with `smoke-cli` registered as
     above, the bearer will carry `scheduler:read scheduler:write calendar:raw-token
     admin`.

7. **Subscribe to Google push notifications** (optional: Step B.6 already did it).
   Every successful sign-in ensures a push channel for that user in the
   background (`webhooks/sign-in-subscribe.ts`, after the redirect), and the daily
   renewal sweep creates one for any active grant holder still without one (see
   "Automatic channel renewal"). Check for a `sign_in_subscribe
   {provider, subscribed}` log line, or a `calendar_sync` row with a `channel_id`.
   To subscribe by hand (idempotent; a fresh channel is left alone),
   `/v1/webhook/subscribe` is bearer-gated — supply the bearer from Step B.6:
   ```bash
   curl -X POST https://<subdomain>.<zone>/v1/webhook/subscribe \
     -H "authorization: Bearer $SCHEDULER_BEARER"
   ```
   Expect `{"ok":true,"subscribed":true}` both the first time and once a fresh
   channel exists: `subscribed` reports whether a live channel for this
   deployment's callback is stored after the call, not whether the call made one.
   `true` also needs nothing this call did to have found the user's grant
   unusable (a fresh channel needs no provider call, so the grant isn't
   re-checked then); a provider error while renewing a still-unexpired channel
   still answers `true`.
   `"subscribed":false` means there is no working push channel (the grant was
   refused, revoked or wiped, the provider is switched off, or no unexpired
   channel for this deployment is stored): retry later, or have the user sign
   in again. Each provider error logs `subscribe_webhook_failed {provider,
   reason, error}`, with `reason` `grant_unusable` or `error`. A
   `calendar_sync` row with a `channel_id` is written.

## C. Smoke test (~5 min, proves the path works)

1. **Seed fixtures:**
   ```bash
   SCHEDULER_URL=https://<subdomain>.<zone> \
   SCHEDULER_BEARER=<from-step-B.6> \
   ./bin/seed.sh
   ```
   Expect 5 tasks + 2 templates POSTed with 201 responses.

2. **Resolve and commit:**
   ```bash
   curl -X POST https://<subdomain>.<zone>/v1/resolve \
     -H "authorization: Bearer $SCHEDULER_BEARER" \
     -H "content-type: application/json" \
     -d '{"window_start":"2026-06-01T00:00","window_end":"2026-06-08T00:00"}'
   ```
   Expect HTTP 200 with `plan_hash` and `schedule[]`. Over-subscription no longer 422s: contended tasks (a blocked hard window, a stale pin, a cap conflict) are dropped and surface in `dropped[]` instead, so a 200 with unexpected `dropped[]` entries — not a 422 — is the signal that fixtures clash with seeded caps; adjust the fixture dates to the current planning window. A 422 with `unsat_core` now means only genuinely contradictory immovable calendar events (e.g. two overlapping external meetings).

   **`must_include` (mandatory tasks).** A task may set `must_include: true` to declare it cannot be dropped, orthogonally to timing-hardness (pin / hard deadline / hard window). Over-subscribing mutually-feasible must-include tasks returns HTTP 422 with `task_present` entries in `unsat_core`. A must-include task that cannot be placed even in isolation (e.g. pinned onto an immovable event) is demoted and reported `dropped` with reason `must_include_unplaceable_in_isolation` rather than failing the plan. The regression-smoke ladder exercises both: **5.1** (droppable over-subscription → 200 + drops) and **5.2** (must-include over-subscription → 422).

3. **Accept the plan.** There's no Access-gated preview page anymore. Either:
   - **From the replan email** (Steps C.5 / cron): click the "Accept this plan"
     link. It opens a confirm page carrying a capability token; click **Accept**
     and the plan commits (`{"ok":true}`). No login required — the capability
     token in the link is the auth.
   - **Programmatically** with your bearer:
     ```bash
     curl -X POST https://<subdomain>.<zone>/v1/plans/<plan_hash>/accept \
       -H "authorization: Bearer $SCHEDULER_BEARER"
     ```
     Expect HTTP 200 `{"ok":true}`.

4. **Verify calendar:** open the sandbox Google Calendar. Yellow events with the new schedule should be present, each carrying `extendedProperties.private.scheduler_chunk_id`.

5. **Simulate an external invite:**
   - In the sandbox Google Calendar, create a new event titled "Lunch with X" overlapping a scheduler-owned event.
   - Within ~10 seconds, expect an email at the operator's address: subject "Scheduler: replan needed for new invite 'Lunch with X'", body with moves/adds/drops, and an "Accept this plan" link (a capability link — no login needed).
   - Click the link → confirm page → Accept, verify Google Calendar updates.

6. **Force the Monday cron without waiting for Sunday 15:00 UTC:**
   ```bash
   curl -X POST "https://<subdomain>.<zone>/admin/run-cron?subject=<email>" \
     -H "authorization: Bearer $SCHEDULER_BEARER"
   ```
   Expect HTTP 200 with `{kind:"ok", planHash:"..."}`. The Monday-morning email is sent only when the new plan differs from the currently-committed plan — if you've just committed in Step C.3 with no other changes, you may see a no-op result. The route resolves the subject's **upcoming** local week (`upcomingLocalWeekWindow`, §Q), the week containing now + 3.5 days in their effective tz, exactly as the Sunday fire does. Triggered from about Thursday midday onwards, it therefore plans *next* week, not the current one. Use `POST /v1/replan-now?force=true` for the current week.

- `POST /admin/run-cron?subject=<email>` — runs the Monday resolve for **one
  named subject**. The `subject` query param is **required**; a request without
  it returns `400`. (The scheduled Monday cron fans out over all active subjects
  on its own; this route is the single-subject manual trigger.) Bearer auth required
  (`admin` scope).
- `POST /admin/replan-now` — replans the **calling admin's own** calendar (scoped
  to the verified bearer subject). Bearer auth required (`admin` scope).

## D. Regression smoke harness

`bin/regression-smoke.py` runs an ordered ladder of 5 synthetic weeks against the
live deploy (sandbox). See
internal design notes for the
full design. It has no meetings, so group-cost moves leave it unchanged;
their live checks are `bin/meeting-find-smoke.py` S9–S14 (§U "Smoke") and
the re-read `bin/meeting-smoke.py` expectations (§J "Multi-account meeting
smoke").

### Quick start

```bash
export SCHEDULER_URL=https://scheduler.example.com
export SCHEDULER_BEARER=...        # ./bin/mint-token.py (federated PKCE), §B.6
export SCHEDULER_REFRESH_TOKEN=... # same — printed alongside the bearer
export D1_DATABASE_ID=REPLACE_WITH_YOUR_PROD_D1_DATABASE_ID
export EXPECTED_TEST_ACCOUNT=operator.alt@example.com   # the OPERATOR_EMAIL account you minted as
# The target env must deploy CALENDAR_RAW_TOKEN_ENABLED="true": the harness reads the
# calendar through /v1/calendar-access-token, and a 404 there ends the run with
# RawTokenRouteDisabled (a SystemExit naming the flag).

# Dry run (no mutations):
bin/regression-smoke.py --dry-run --levels=2

# Single level:
bin/regression-smoke.py --levels=1

# Full ladder:
bin/regression-smoke.py
```

**Outcome.** The summary table shows each level as PASS, FAIL or SKIP; the
last line is `TOTAL <passed>/<run>  wall=<s>s  skipped=<n>` (a SKIP counts in
`<run>`, never in `<passed>`). Exit 0 = every level run passed (skips aside),
1 = any FAIL, 2 = every level run skipped (nothing exercised, never a pass).
`--feed-check` exits 2 when `CALENDAR_FEED_ENABLED` is off.
`--baseline-record`/`--baseline-check` are not implemented and exit with an
error.

**What each level asserts beyond its HTTP status.** L1–L5.1: every harness
task is either scheduled (with its fixture's chunk count, hard-deadline chunks
ending by the deadline) or dropped, never silently shed; the resolve carries no
`warnings`; each template materialised exactly the occurrences whose pin falls
in the resolve window (standup 5, NYC sync 1, pilates 1), each `pinned_at` and
scheduled at `pinned_time` in its zone on its own date. The harness sends a
naive `Mon T00:00` window and the worker reads it as UTC, so on a Sydney
account the standups run Tue–Fri plus the next Monday; hard deadlines are read
as UTC the same way. L5.1 drops exactly 8 harness tasks, and at most one of
the four Wed 14:00 pins is placed. L5.2 (422) leaves no pending plan for its
week. Every commit (L6, L7, L8) must answer `committed` = the plan's distinct
tasks (never `already_committed`). A commit `404 not_found` means a webhook
replan of the same week, fired by the harness's own earlier calendar edits,
replaced the plan between resolve and commit (the provider's notification
arrives seconds late): the harness prints a `note:` line, re-resolves and
commits the new plan, up to 3 attempts in all, and checks the resolve whose
plan it committed; any other commit error fails at once. Each commit is
re-read: each harness chunk has one
event at the planned start/end, titled with its task, in the create colour,
stamped with the target's `optical_deployment`; each task reads `committed`,
and D1 `scheduled_for` is its earliest chunk start (D1 reads retry 6 × 2 s
before failing). L6's done-by-colour leg
checks the painted task leaves the solve and reads `done`, then `pending` after
the un-paint; L7's revive leg checks the D1 `chunk_completions` row
(`source='color'`, `color_confirmed_at` set) appears and is deleted again. L8's
anchor sub-leg checks the re-resolve's stored objective churn is 0, week A's
plan is still committed and the dragged tasks still `committed`; L8 and
`--webhook-check` require `POST /v1/webhook/subscribe` to answer
`subscribed: true`.

**D1 reads.** Those checks read D1 with `wrangler d1 execute` under the
op-run Cloudflare credentials. If wrangler can't read it, the level FAILs;
`--allow-no-d1` downgrades that to a notice (the HTTP checks still run).

**Local target.** `uv run bin/local-smoke.py --provider both --parallel 4
"regression-smoke.py --provider {provider}" "regression-smoke.py --provider
{provider} --webhook-check" "regression-smoke.py --provider {provider}
--feed-check"` runs every mode the local suites hold against the local stack,
about a minute per stack. Pushes come from the fake's channels (Google) and subscriptions
(Microsoft) to the worker's `/v1/webhook/*-calendar` routes, so L8 and
`--webhook-check` are webhook-driven as live; D1 reads use `--local`. The
feed URL on the reveal page is the local worker's own `http://` loopback
origin, which `--feed-check` (and feed-smoke, both through `_smoke_lib.feed_url_in`) accepts only under `SMOKE_TARGET=local` (live
stays https-only). `--levels owned-meetings` is in no local suite: its
fixture event has no attendee, so it can only SKIP (exit 2, which
`local-smoke.py` records as `skip`, never a pass). Run by hand it reads the
flag from `/__local/vars` and reaches the same honest SKIP as live; live runs
keep it. L6 and L7 run the current week, which the virtual clock's
`pinned` default makes a Tuesday (2026-11-10 10:00), so they no longer depend
on the day you run them; under `--clock real` they can still drop baseline
tasks on a weekend or late Friday, as live.

### Microsoft-provider run (`--provider microsoft`)

The same ladder runs against a Microsoft-provider account (outlook.com or
M365), on dev once the provider is enabled there — see §O for the provider
itself and "Microsoft smoke on dev" for the `[env.dev]` settings.
The harness talks to Graph through `_smoke_lib.GraphCalendarClient`, which
normalises every event into Google wire shape, so no level differs; the only
observable change is done-marking, which switches from colorId `"11"`/`"5"`
to the `"Optical Done"` Outlook category / clear (`SMOKE_DONE_COLOR_ID`
still overrides). Direct-D1 reads (`_d1_read_task`, `DevD1`) target
`wrangler d1 execute DB --env <env>`, the env that owns `D1_DATABASE_ID`.
An explicit `SMOKE_WRANGLER_ENV` must be `dev` and own that id; a foreign or
disagreeing value is refused at startup (`REFUSING TO RUN:
SMOKE_WRANGLER_ENV=…`, INF-02), so set it to the env whose DB you
allow-listed, or leave it unset:

```bash
export SCHEDULER_URL=https://scheduler-dev.example.com
export SCHEDULER_BEARER=... SCHEDULER_REFRESH_TOKEN=...   # mint-token.py --provider microsoft --url $SCHEDULER_URL
export D1_DATABASE_ID=REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID # scheduler-dev
export EXPECTED_TEST_ACCOUNT=<the outlook.com account>
export SMOKE_WRANGLER_ENV=dev   # the default; or just unset it (a stale foreign value is refused)
op run --env-file=.env -- bin/regression-smoke.py --provider microsoft >/tmp/microsoft-regsmoke.log 2>&1
```

Every commit checks the chunks it wrote carry the target's deployment stamp
(its `OAUTH_ISSUER` origin). A missing stamp fails (`--allow-unstamped` lets
it through, for a deployment still on the pre-stamp code; a foreign stamp
always fails). A custom-domain `SCHEDULER_URL` is the issuer itself; for a
`*.workers.dev` URL the harness looks the issuer host up in
`bin/_env_hosts.py` by `SMOKE_WRANGLER_ENV`, so set that to the env you
target: an env not listed there fails the check.

The owned-meetings level reports SKIP on every provider (its fixture event has
no attendee; see §J "Regression smoke (`--levels owned-meetings`)").

### Local smoke (run it first)

Every smoke harness mirrored by the local e2e stack runs on a laptop with no
credentials, no `op run` and nothing off loopback (the mechanics are "Local
target" below). Run the local twin first; a live campaign is for what only
live can show (the plan's "Stays live-only" column).

```bash
uv run bin/local-smoke.py --provider both "booking-smoke.py --provider {provider}"   # one harness
uv run bin/local-smoke.py --suite core --provider both --parallel 4                  # CI's floor
uv run bin/local-smoke.py --suite affected --base main --provider both --parallel 4  # what CI runs for your branch
uv run bin/local-smoke.py --suite full --provider google --parallel 4                # one Full leg
uv run bin/local-smoke.py --mutate --provider both --parallel 4                      # the quirk table (Full legs too)
```

`bin/local-suites.toml` holds every list. **Core** is config, timezone, feed,
regression (default ladder and `--webhook-check`), multiuser M1–M6, booking
base, poll (P1–P7 and the rest of poll-smoke) and delegation (D1–D8). **Affected** adds the groups the path map
names for the changes since `--base` (merge base to working tree, plus
untracked files): `worker/src/booking/**` adds booking decline, a changed
`bin/<x>-smoke.py` adds that harness's group, and so on. A path marked
"everything" (providers, webhooks, planning, migrations, `wrangler.toml`, the
smoke lib, registry and runner, `bin/local-smoke.py`, `bin/local-suites.toml`,
`worker/local/**`, the worker's `package.json` or lockfile) makes a local
`--suite affected` run **Full**: core plus every group, each run on the providers it has (`ms-smoke` is
Microsoft only) with any feature vars it needs (`meeting-find-smoke.py
--fanout` gets `MEETING_FIND_FANOUT=true` on its own stacks). `--provider
both` is every provider the tree has a stack for: the public tree has no
Microsoft env block, so there it is Google alone. A group or hook whose card
hasn't landed is listed on stderr and not run: a group with `pending`
(`local-smoke: <group>: not run yet (card <id>)`; none today, every ladder
and local-only scenario has landed) and each `[full.hooks]` line (Core under
`--quirk-profile realistic`, a second virtual instant, `reset-smoke-env` on
a dirtied env: `<hook>: not built yet (...)`); its card removes the line.
`bin/test_local_smoke.py` fails when a `bin/*-smoke.py` has no group a
change to it would run, a `worker/src/` directory matches no rule (map a new
directory, with `adds = []` if Core covers it), or a group stays `pending`
although its `bin/local-scenarios/` script is registered in
`_smoke_registry.HARNESSES`.

**Before a live campaign**, the touched harnesses are green locally (`pass`;
`partial`, `skip` and `leak` are not). When a live step fails and its local
twin passes, it is one of three, and the triage ends in a commit, not a
shrug:

1. **A new quirk.** The provider behaves in a way the fake doesn't model
   (lag, a refusal, a different shape). Capture it (`SMOKE_RECORD_DIR`,
   "Recording a live campaign" below), add a quirk mode in calendar-mocks with
   a test that the default is wrong for this incident, and add the
   (quirk, harness, step) row to the `--mutate` table (card Q3) so the step
   must notice.
2. **A fake bug.** The fake disagrees with a recording or the provider's
   docs. Fix it in calendar-mocks with a shape or contract test, bump the pin
   in `worker/package.json`, and re-run the local twin: it should now fail
   the way live did, then pass once the worker or harness is fixed.
3. **Live-only.** Nothing local can reproduce it (real propagation delay,
   tenant policy, consent screens). Add a line to the plan's "Stays
   live-only" column (or the runbook section of that harness) so the next
   person doesn't triage it again.

A step that fails locally and passes live is a fake gap or a local seam bug:
fix it the same way, never by loosening the assertion.

### Local target (`SMOKE_TARGET=local`, in progress)

The local e2e stack (internal design notes) runs the same
harnesses against the real worker on loopback with every provider replaced by
a fake. A harness treats a run as local **only** under an explicit
`SMOKE_TARGET=local` (`bin/local-smoke.py` sets it; nothing infers it).
`SMOKE_TARGET` unset, or naming the smoke env the D1 resolves to, is a live
run exactly as above; any other value is refused at startup. Under `local`
(`_smoke_lib.Target`):

- `SCHEDULER_URL` must be loopback and `D1_DATABASE_ID` must be `local`; a
  smoke or prod D1 id, or any `SMOKE_WRANGLER_ENV`, is `REFUSING TO RUN`.
  Without `SMOKE_TARGET=local` a loopback URL and the `local` id are refused.
- D1 reads and writes run `wrangler d1 execute DB --local --persist-to
  $SMOKE_LOCAL_STATE --env $SMOKE_LOCAL_WRANGLER_ENV` (default `dev`, the env
  block the launcher runs). `DevD1` refuses to build a `--remote` command
  under `local`, whatever env a harness passes. Local wrangler reports no
  `meta.changes`, so `execute_changes` appends `SELECT changes()` to the
  same run and returns that count (poll-smoke's mail-cap reset).
  The CLI opens the sqlite file the running worker holds, so under load it
  can fail with `SQLITE_BUSY`; `DevD1` retries that locally only, for about
  5 s (`LOCAL_D1_BUSY_BACKOFF_S`). A write is retried only when the BUSY
  came from inside the query transaction (wrangler's JSON error names it:
  the batch rolled back); a BUSY reported as workerd's "internal error" was
  raised after the transaction and may follow a commit, so only a
  SELECT-only run retries on it. A deployed D1 is never retried.
- Every harness HTTP client (`SchedulerClient`, `provider_http_client`,
  `_smoke_lib.http_client`) drops idle keep-alive connections after
  `LOCAL_KEEPALIVE_EXPIRY_S` (2 s). The local worker and fake close idle
  connections at 5 s, httpx's own default, and a request sent right at 5 s
  can race the close ("Server disconnected without sending a response").
  Live clients keep httpx's default.
- Provider calls (Google Calendar, Gmail, Graph, the Google token endpoint)
  go to `$SMOKE_LOCAL_UPSTREAM/<upstream host><path>`, e.g.
  `http://127.0.0.1:18788/graph.microsoft.com/v1.0/me/events`. The origin must
  be bare http loopback, or the harness refuses to start rather than call a
  real provider. On a live target the `SMOKE_LOCAL_*` variables are ignored.

Every `wrangler d1 execute` a harness or `bin/optical-admin.py` builds comes
from one builder, `bin/_d1_cmd.py` (live: `--remote [--env E] --json
--command …`).

The other Cloudflare-side calls have local backends too (card H2):

- Deployed vars (`fetch_deployed_vars`, `fetch_local_vars`): `GET
  <SCHEDULER_URL origin>/__local/vars`, which the launcher answers in the
  Workers settings API's shape (`{success, errors, result: {bindings:
  [{type: "plain_text", name, text}]}}`), parsed by the same code. No
  `CLOUDFLARE_API_TOKEN`, no Cloudflare API; `script_name_for("local")` is a
  refusal. regression-smoke's owned-meetings level and ms-smoke's steps 1/4/6
  read it; engine, delegation, identity and timezone smoke still gate on the
  token (their ladder cards drop that gate).
- Tail: engine and meeting-find read the launcher's JSONL sink
  `$SMOKE_LOCAL_STATE/worker-log.jsonl` (one `wrangler tail --format json`
  record per line) from the offset where the step started
  (`_smoke_lib.LocalLogTail`), instead of spawning `wrangler tail`.
  The sink is written at once; live `wrangler tail` delivers seconds late
  (a Durable Object's lines most of all). `bin/local-smoke.py
  --tail-delay-ms MS` (launcher `--tail-delay-ms`) holds each sink batch
  back MS ms, so a harness's tail wait meets that lag locally, e.g.
  `--tail-delay-ms 8000 "meeting-find-smoke.py --provider {provider}"`.
- Cron (`force_scheduled_cron`): `GET <worker origin>/cdn-cgi/handler/
  scheduled?cron=<expr>` on the running local worker (Miniflare's trigger
  route; it has no `/__scheduled`), then the sink lines that run wrote. No
  `wrangler dev`, no port check, `SMOKE_WRANGLER_DEV_PORT` ignored.
  `parse_sweep_summary` also reads a sink record whose message is
  `["<event>", {…}]`.
- Turnstile: booking-smoke's `TURNSTILE_SECRET` swap and restore are a
  recorded SKIP (the local worker always holds the test secret); no
  `wrangler secret put` runs, and no `TURNSTILE_SECRET_<ENV>` is read.
- booking-smoke under `local`: `--wrangler-env` is `local` (its only choice
  there; `dev`/`ms` are refused, and `local` is refused live), so the
  direct-D1 cleanup is pinned to `D1_DATABASE_ID=local`. No `*/5` cron fires
  on its own locally, so decline mode's A2 doesn't wait to dodge a tick: it
  forces the sweep once the abort decline is stamped (inside the grace; A3
  then proves the sweep left the row alone). On Microsoft A3/A4 are a
  recorded SKIP locally (`no failures; 2 step(s) SKIPPED`; the suite entry's
  `expect_partial = { microsoft = ["A3", "A4"] }` makes exactly that a pass
  in local-smoke, still `partial` in `results.json`; A2's in-grace sweep is still asserted to cancel
  nothing and leave the row confirmed and stamped): the fake, like
  Exchange, takes a declined copy off the attendee's calendar, so there is
  no copy to re-accept. A live `ms` run still tries them (never run live
  yet; whether Exchange can re-accept a declined copy needs a recording).

Sign-in is headless there (card H3): `mint-token.py --local --login-hint
<email>`, `mu-smoke-login.py <letters> --local` (each letter's email is its
hint) and `google-direct-login.py C --local` follow the redirect chain with
httpx (`bin/_headless_signin.py`: worker `/oauth/authorize`, the chooser if
shown, the IdP URL the worker emits, which the local worker has already put
on the fake (below), with `login_hint` added, the worker callback) and stop
at the CLI redirect, so no
browser or listener runs. The worker's `__Host-login_nonce` cookie is
`Secure`, so it is carried by hand over http loopback. Every hop stays on
loopback. `--local` reads no smoke config, needs a loopback URL, prints the
same export lines (mu-smoke-login adds `D1_DATABASE_ID=local`), and is
refused without `SMOKE_TARGET=local`. google-direct-login's Google URLs go
through `provider_url`, and under `--local` it needs no op-injected client.

**A local run never opens a browser or reaches a real IdP** (2026-11-18: a
delegation D5 re-mint ran `mu-smoke-login.py B --url http://127.0.0.1:…`
without `--local`, mint-token opened the developer's real browser on the
local worker, and the worker's 302 landed it on Google's real "Error 401:
invalid_client" page for `local-e2e.apps.googleusercontent.test`). Two
layers now stop that:

- The three login scripts refuse their browser path (exit non-zero, never
  a fallback; the message says to pass `--local`) whenever the local stack
  shows: `SMOKE_TARGET=local`, `SMOKE_LOCAL_UPSTREAM` set, a loopback
  `--url` or `$SCHEDULER_URL` (`localhost` with or without a trailing dot,
  `127.0.0.0/8` in any spelling a browser parses such as `127.1`, `[::1]`,
  `::ffff:127.x`, and `0.0.0.0`/`::`; `_smoke_identity.is_loopback_host`,
  which `_smoke_lib.is_loopback_host` is), or (for
  google-direct-login) a `local-e2e` client id
  (`_smoke_identity.local_browser_refusal`). Every login command built for a
  loopback target carries `--local`: the smoke runner's `login_argv` /
  `login_command` (and the registry's copy) and `_smoke_lib.remint_argv`
  (delegation D5, identity I6). Under `SMOKE_TARGET=local` the re-mint
  hints a run prints are the `--local` form (`refresh_rejected_message`,
  and the direct Google client's `google-direct-login.py C --local`) or
  are left out (delegation-smoke's end-of-run notes and rotation warnings,
  also for a loopback URL without `SMOKE_TARGET`, and identity-smoke's
  reminder: each local run mints its own cast).
  `SMOKE_NO_BROWSER=1` makes mint-token.py, google-direct-login.py and the
  S3 spike (`bin/spikes/s3_graph_delegated.py`, which also takes the local
  refusal) refuse their browser path, and mu-smoke-login through
  mint-token; it is not a general switch for anything else that might open
  a browser. `bin/conftest.py` sets it and stubs `webbrowser.open` for
  every test under `bin/` (the spikes' included), so a harness unit test
  can't open one in-process or through those scripts.
- The local worker moves every redirect to a real provider onto the fake
  (`worker/local/idp-redirect.ts`, wired by `entry.ts` through the
  `LOCAL_E2E_UPSTREAM_REWRITE` binding the launcher sets; nothing under
  `worker/src/` changes). Its `/oauth/authorize` 302 is
  `http://<fake>/accounts.google.com/o/oauth2/v2/auth?…` (or
  `/login.microsoftonline.com/…`), so even a browser that gets there stays
  on loopback. Only the `Location` header is rewritten: no worker page links
  a browser to a provider host, and scope strings in the query are
  identifiers. The headless follower takes such an already-local hop as is
  (still adding `login_hint`), and ms-smoke step 1 reads it back as the
  live Entra endpoint (`_smoke_lib.provider_live_url`). The conformance row
  "no real provider host reaches a browser" fails if any `UPSTREAM_HOSTS`
  host appears as a URL in `/oauth/authorize`'s headers or body for either
  provider, or in the chooser page.

The launcher (card W1, `worker/local/launch.mjs`) starts the stack, from
`worker/`:

```bash
npm run local:launch -- --env dev --port 18787 --fake-port 18788 [--clock pinned|real|<zoned ISO instant>]
```

It runs under `tsx` (`calendar-mocks` ships TypeScript source). It bundles
what a deploy ships, wrapped in the virtual-clock entry
(`wrangler deploy worker/local/entry.ts --config wrangler.toml --dry-run`;
`src/index.ts` is unchanged and never imports it), applies every D1
migration into the state dir (default `worker/.local-e2e/<pid>/`, gitignored)
and starts the real worker under Miniflare with the env block's bindings plus
the one reviewed override list, `worker/local/overrides.mjs`
(`OAUTH_ISSUER` = the worker's loopback origin, fake client ids, the
`*@example.test` cast, `SOLVER_ENGINE="worker"`, throwaway secrets derived
from `--seed`; restart on the same state dir with the same seed or every
bearer 401s). Nothing else reaches the worker's vars: a developer's
`worker/.dev.vars[.<env>]` or `.env*` file is ignored (the launcher logs
`local_e2e_dev_vars_ignored {files, keys}`), so `/__local/vars` is exactly
what runs. `SOLVER` is bound to a refusing fetcher. When it is up it prints
one JSON line, `{"event":"local_e2e_ready","origin",...,"upstream_origin",
"state_dir","clock":{"offset_ms","now"}}`, and it stops on SIGINT/SIGTERM.

- Every worker in the Miniflare config sends every `fetch` to the fail-closed
  router (`calendar-mocks`' `createOutboundRouter`): the provider hosts in
  `worker/local/upstream.mjs` go to the fake, anything else (an unknown host,
  an IP literal, plain http) is `599 local_e2e_outbound_refused`, logged on
  stderr and in `<state>/outbound.jsonl` with every routed call.
- `<state>/worker-log.jsonl` is the tail sink; `/__local/vars` and
  `/__local/health` are on the worker origin; the fake is on the fake port
  (`/<upstream host><path>`, control plane `/__fake/*`).
- It refuses to start on another wrangler than `4.92.0` or a nested
  miniflare other than `4.20260515.0` (`worker/local/versions.mjs` names the
  upgrade check), on an env block outside `ALLOWED_ENVS`
  (`worker/local/safety.mjs`; never the top-level prod block), a non-loopback
  bind or issuer, wrangler dev's ports 8787/8788, a state dir outside
  `worker/.local-e2e/`, or a remote binding.
- `npm run test:local` runs the launcher's unit tests (fast, no workerd).
  `npm run test:local-conformance` is the runtime conformance test: the S0
  table (every fetch origin: request handler, `waitUntil`, webhook → DO
  alarm, `EngineRpc`, the four crons, redirects, identity, Turnstile,
  SMTP2GO, unknown hosts) against a stub fake, from cold, under the macOS
  no-egress sandbox (`sandbox-exec`). Elsewhere there is no sandbox, so it
  refuses (exit 2) unless `LOCAL_E2E_EGRESS_SANDBOX=none` is set explicitly;
  `none` also skips the sandbox on macOS (the choice is
  `worker/local/conformance/sandbox.mjs`). The Linux CI job sets it: there
  the launcher's router and outbound log are the only guard against an
  off-loopback call, and the test still fails if a `cf.json` cache appears.
  It uses ports 18900–18911, 19000–19001 and 20090–20091;
  `LOCAL_E2E_CONFORMANCE_PORT_BASE=<B>` moves all three tests into B..B+31
  (`worker/local/conformance/ports.mjs`), so two worktrees can run it at
  once. Run it on every wrangler bump.
- The provider contract tests (cards PG and PM, `worker/test/local-fake/`)
  run optical's real provider classes in-process against `calendar-mocks`:
  the calendar providers (one round trip written once for Google and
  Microsoft: create, window read, incremental sync, move, free/busy, watch,
  renew, delete, stop; and the delegated route on a principal's calendar),
  a recurring external meeting on both providers (`recurring.test.ts`: one
  busy event per occurrence in the window read and free/busy, a deleted
  or moved occurrence synced as that occurrence alone; calendar-mocks
  models daily and weekly series only, anything else is its 501), and
  the identity, notification and delegation providers. The calendar,
  notification and delegation providers take the fake as their `fetch`; the
  identity providers call the global `fetch`, so the test stubs it. They are
  the `local-fake` Node project in `vitest.workspace.ts` (the workers pool
  excludes the directory) and run in `npm run test:ci` as their own batch.
  `tsc` sees the fake through the typed slice in
  `test/local-fake/calendar-mocks.d.ts`, mapped by that directory's own
  `tsconfig.json` (a second project `npm run typecheck` checks; not the
  root one, whose `paths` tsx would also apply to the launcher): the
  package's source is written for Node's globals, which the worker's
  compiler (on `@cloudflare/workers-types`) can't hold. A test failing here
  after a `calendar-mocks` pin bump is a disagreement between a fake and a
  provider class: decide which side is wrong before changing either.
- `calendar-mocks` is a devDependency pinned to a full commit SHA of the
  private repo (`test/config/local-e2e-pins.test.ts` refuses anything else).
  `npm ci` needs read access to it: CI loads the `CALENDAR_MOCKS_DEPLOY_KEY`
  deploy key into an ssh-agent for `npm ci` only and kills the agent right
  after. Worktrees cloned with `cp -Rc
  node_modules` need no access.

The launcher mounts `worker/local/fake-config.mjs`: `calendar-mocks` with
every module the pinned commit ships (its `ALL_MODULES`, in its order:
Google OAuth, Calendar, push channels, Gmail, sharing and attendee
free/busy; Entra, Graph calendar, Graph mail, Graph subscriptions, directory
and attendee free/busy; then SMTP2GO and Turnstile), each on its default
options, seeded
with the worker's own OAuth client and Entra app (the override list's client
ids, the run's derived secrets, redirect `<origin>/auth/callback`), the cast
in `worker/local/cast.json` (Google `ga`/`gb`/`gc` plus two invitees;
Microsoft `ma`/`mb`/`mc` in one Entra tenant plus two invitees, and the MSA
`mmsa`, all `@example.test`; `ga` and `ma` are `OPERATOR_EMAIL`; plus
`mx@other.example.test` in a second, unrelated Entra tenant, ms-smoke step
6's cross-tenant attendee), SMTP2GO
accepting the derived `SYSTEM_MAIL_API_KEY`, and Turnstile passing
Cloudflare's always-pass test secret. The fake's own outbound calls (webhook
deliveries) may reach the local worker's origin only. A call to anything the
pinned fake doesn't model answers `501 fake_unimplemented`, and the leak
check below reports it.

**Virtual clock** (card K1, decision L10). The worker, the fake and the
harness process share one offset (virtual minus real time), so a run happens
at a chosen instant and still ticks in real time. `--clock` picks the start:
`pinned` (the default) is Tuesday 2026-11-10 10:00 in the env block's
`SCHEDULER_TZ`, `real` is offset 0, or a zoned ISO instant (`Z` or `±hh:mm`;
a zone-less one is refused).

- `GET /__local/clock` on the worker origin: `{offset_ms, now, now_ms,
  start, worker_offset_ms, fake_offset_ms, agree}`, read live from the worker
  and the fake. `GET /__local/clock/probe` reads every clock the worker has
  in one request (handler, timer, `ResolveCoordinator`, `EngineRpc`, and a
  `waitUntil` sink line `local_e2e_clock_probe`).
- A jump, between steps and never during a request: `POST /__local/clock`
  with the fake's own body, `{"advanceMs": n}` (forward) or `{"instant":
  "<zoned ISO>"}` (either way); `POST /__fake/clock` on the fake port is the
  same jump. The launcher moves the fake, then the worker, then its own
  offset; a bad body is `400 invalid_clock` and moves nothing. A jump must be
  `content-type: application/json` (else `415 unsupported_media_type`, as
  the fake answers), and on the worker origin its `Host` must be loopback
  with the worker's port (else `403 local_e2e_clock_forbidden`), so a web
  page can't move the clock. A jump is all or nothing: if the worker can't
  finish it (the purge or a re-arm fails), the worker, its alarms and the
  fake go back to the previous offset and the launcher answers
  `500 local_e2e_clock_failed`; `GET /__local/clock` then reads `agree: true`
  again.
- On a jump the worker (`worker/local/entry.ts`) deletes the IdP access-token
  cache (`idp_at:*` in `GOOGLE_TOKEN_CACHE`: KV TTLs run on real time, so a
  cached token would outlive the jump and reach the fake already expired),
  then re-arms every pending `ResolveCoordinator` alarm at its virtual due
  time, so a forward jump past the 10 s debounce fires it at once. DO alarms
  are translated both ways (a past virtual clock would otherwise fire the
  debounce in 1 ms, a future one never).
- `scheduled` sees a virtual `scheduledTime` and logs
  `local_e2e_clock_scheduled {cron, scheduled_time_ms, now_ms, offset_ms}`.
  The sink adds to `eventTimestamp` and each log line's `timestamp` the
  offset in effect when that line ran (a jump takes effect as the worker is
  told), so an alarm a jump fires is stamped on the new clock; the
  `outbound.jsonl` stamps are real.
- Not shifted (S1, measured): `performance.now()`, timers, SQL `now`, KV
  TTLs, rate-limit windows, the Cache API's `max-age` (the public read cache
  checks `fetchedAtMs` against virtual now), `Intl` `format()` with no
  argument. Nothing in `worker/src/` depends on those.
- The harness side is `bin/_local_clock.py` (stdlib only): `child_env(offset)`
  puts `bin/local_clock_site/` on `PYTHONPATH` and sets
  `LOCAL_E2E_CLOCK_OFFSET_MS` and `LOCAL_E2E_CLOCK_TM_ROOT`, and
  `uv_run_args(script, …)` is a plain `uv run`, so an unchanged harness's
  `datetime.now()` is virtual while `time.monotonic` stays real. The
  variables reach every descendant, so a harness's own plain `uv run`
  children (`mu-smoke-login.py` running `mint-token.py`) are virtual too.
  time-machine (3.6.0) is a compiled extension, so it is installed once
  per interpreter ABI under `worker/.local-e2e/time-machine/<cache_tag>-<platform>`
  (gitignored; `local-smoke.py` does it before a campaign's first Python
  child, or by hand `uv run bin/_local_clock.py --install [--python P]`),
  and the site hook adds the dir matching the interpreter it runs in. A
  Python process that has the offset but can't load time-machine exits 70
  at start-up, naming the interpreter and the install command, instead of
  running on the wall clock (Python would print and swallow the import
  error). The clock is the local stack's only: a Python process that has
  the offset but not `SMOKE_TARGET=local` exits 70 too, before time-machine
  loads, so an offset left in a shell from a kept-running stack can't shift
  a live run (unset `LOCAL_E2E_CLOCK_OFFSET_MS` and `LOCAL_E2E_CLOCK_TM_ROOT`
  and drop the site dir from `PYTHONPATH`). `child_env` sets
  `SMOKE_TARGET=local`. time-machine's ticking clock starts at a process's first time
  read, not when it starts travelling, so the hook reads the time once
  right after starting it: otherwise the process would lag the stack by its
  import time (tens of ms, more under load) for its whole life, and a
  `since` it takes could fall before mail the fake had already stamped
  (LS6 NUDGE-ONCE's old flake). `jump(origin,
  advance_ms=… | instant=…)` moves the stack, then the calling process.
  Tests: `uv run bin/test_local_clock.py -q`; in workerd,
  `worker/local/conformance/clock-conformance.test.mjs` (run by
  `npm run test:local-conformance`).

#### `bin/local-smoke.py` (the local campaign)

One command per campaign; no secrets, no `op run`, nothing off loopback:

```bash
uv run bin/local-smoke.py --provider both                 # proof: sign in A per provider, /v1/whoami
uv run bin/local-smoke.py config-smoke.py "timezone-smoke.py --x"
uv run bin/local-smoke.py --provider both --parallel 2 "regression-smoke.py --provider {provider}"
uv run bin/local-smoke.py --suite core --provider both    # what CI runs (bin/local-suites.toml)
uv run bin/local-smoke.py --flag MEETING_FIND_FANOUT=true "meeting-find-smoke.py --fanout"
uv run bin/local-smoke.py --provider both --fixture baseline "regression-smoke.py --provider {provider}"
```

`--flag NAME=VALUE` (repeatable) sets a feature var on top of the env block
for every stack of the campaign (`launch.mjs --flag`; a name the override
list or a secret owns is refused) and is recorded as `flags` in
`summary.json`. `MEMBERSHIP_ALLOWLIST` is the one override a flag may
replace, and only narrowed inside the cast's domain (`example.test`
addresses or `*@` a domain under it, at least one entry), so a delisting
scenario can drop a cast member but no flag admits a real address or turns
the allow-list off.

A running stack's vars can change mid-run: `POST /__fake/local-vars
{"set": {NAME: "value" | null}}` on the **fake's** port (the worker can't
answer a request that restarts it) restarts the worker through Miniflare
`setOptions` on the launch flags with those changes (`null` drops one back
to the env block), under the same `--flag` rules, with the same seed, state
dir, fake and clock offset, so tokens and D1 rows survive and only isolate
memory is lost. It answers `200 {ok, flags}` once the worker is back
(`400 invalid_flags`, `403 local_e2e_vars_forbidden` off loopback or another
port, `415`, `500 local_e2e_restart_failed`); `GET /__local/vars` then shows
the new values. Harness side: `_smoke_lib.set_local_flags(changes)`
(`SMOKE_TARGET=local` only; it checks the restarted worker runs them).

**Local-only scenarios** (`bin/local-scenarios/`, decision L16) have no live
twin and refuse any target but `local`. They are registered in
`_smoke_registry.HARNESSES` like every harness, with every mode's
`targets=("local",)`: `mode_runs_on` blocks them on each deployed target, and
`compose_env`'s local branch hands them to `bin/local-smoke.py`. They set
their own vars at the start and drop them at cleanup:

```bash
uv run bin/local-smoke.py --provider both "lifecycle.py --provider {provider}"
```

`lifecycle.py` (LS4, colon grammar LC1–LC8, about 25 s per provider): the
self-serve delete 404 with the flag off; then `RETENTION_DAYS=20`,
`DELETED_ACCOUNT_RETENTION_DAYS=30`, `SELF_SERVE_DELETE_ENABLED` and system
mail (the fake SMTP2GO's outbox) on. B's feed and booking page answer 200,
then B is delisted (allow-list narrowed to A and C): B's refresh is
`400 invalid_grant` (logged `oauth_refresh_refused` `not_member`), both pages
404 with `delisted_skip` `calendar_feed`/`booking_page`, and the forced
hourly cron logs `delisted_skip poll_sweep`. Clock jumps an hour either side
of each boundary, each followed by A's whoami and a forced daily cron: the
warning at `max(R−14, 1)` = 6 days idle for B and for C (C's own call first
moves its mark to 22:00 UTC, so B's warning lands late in a UTC day; B and C
stamped and mailed, A never); C's next call clears C's stamp; an hour before
the UTC day 14 days after B's warning B is already R days idle and kept, an
hour into it (under 14 × 24 h after the warning) B is deleted
(`sweep_offboard`, the notice mailed), C kept; C's own `DELETE /v1/account`
(a wrong address is `400 confirmation_mismatch`); then 30 days after the
deactivations every such users row is purged and each subject's audit rows
carry one `deleted:<64 hex>` pseudonym. It needs only the minted cast, so it
runs from any fixture; the `lifecycle` group runs it on Full and on an
Affected change to `worker/src/{auth,lifecycle,admin,confirm}/**`, the
account handler, the lifecycle mail or the scenario itself.

`time-driven.py` (LS6, colon grammar, 18 steps, about 30 s per provider;
`uv run bin/local-smoke.py --provider both "time-driven.py --provider
{provider}"`, the `time-driven` group): everything that waits on the clock,
on one virtual timeline from the stack's Tuesday 10:00, every jump forward
(`_local_clock.jump`) and every cron forced through Miniflare's trigger
route. SETUP sets `WEEKLY_CRON_ENABLED=true` (and `AGENT_CONFIRM_CLIENT_IDS`,
the poll and booking flags, where the block lacks them) with
`set_local_flags`. LEASE-HELD/LAPSED: another commit's claim written into
A's plan row, commit `409 commit_in_progress` at 0 s and 110 s, `200` at
125 s (the 120 s lease). DECLINE-STAMP/GRACE/SWEEP: C books A's page and
declines; the `*/5` sweep inside the grace cancels nothing, and after a jump
past `BOOKING_DECLINE_GRACE_MINUTES` it cancels the row and deletes the
event. CONFIRM-DEFER/LIVE/EXPIRED: A_DLG (`smoke-cli-delegation`) creates a
poll, `202`, and the mailed `/confirm` link opens at 23 h 50 m and is refused
(GET and POST, 400/410) at 24 h 5 m, the poll never made. POLL-CREATE,
NUDGE-AGE/NUDGE/NUDGE-ONCE, GUEST-WAIT, DEADLINE: three polls with a 30 h
deadline, plus AGE (26 h) and LEAD (40 h) with one silent invitee each, so
each final-nudge condition is probed alone; at 3 h no reminder (AGE's
deadline − 24 h window is open, the 6 h age floor holds it); at 6 h 10 m one
`Reminder:` to each non-responder of AUTO, ESC and AGE only (LEAD's window
opens at 16 h), carrying the invite's own link (an unchanged deadline
re-mints the same token), and none on a second sweep; 10 min before the
deadline all three stay open (the guest-link poll although every named
invitee is in); 5 min after, the one-responder poll and the guest-link poll
are booked inside their painted cells and the disjoint poll is
`needs_attention` with the `Action needed:` mail. MONDAY-TZ: A in
`America/Los_Angeles`, B in `Asia/Kolkata`, a task each; at the next Sun
15:00 UTC the forced Monday cron mails each a plan whose window is their own
`upcomingLocalWeekWindow` (local Monday 00:00 to the next, `window_tz` their
zone). ACCEPT-LIVE/EXPIRED: A's accept link opens at 71 h 50 m and is 400
at 72 h 5 m (POST refused, the plan uncommitted). Mail is read from the
fake's outbox (`GET /__fake/outbox?source=mail`). Cleanup deletes the run's
events, tasks, polls, bookings, pending action and booking-page row, resets
both zones and drops the vars, so the cleanup diff is empty (no
`LOCAL_SMOKE_DESTROYS`). It starts from `empty` with the minted cast.

`credential-loss.py` (LS3, colon grammar CL1–CL7, under a minute per provider;
`uv run bin/local-smoke.py --provider both "credential-loss.py --provider
{provider}"`, the `credential-loss` group, Full tier; it runs from `empty`,
local-smoke's default fixture, with the minted cast, and from `baseline`
too): the identity provider refusing a stored grant on cue. The
scenario drives the fake's control plane itself: `PUT /__fake/quirks` with
`refresh_invalid_grant` or `refresh_interaction_required` scoped to one
account, the worker's calls (caller `app`) and the provider's token route
(`google.oauth/token`, `entra/token`), and the grant revoke (`POST
/__fake/google/oauth/revoke-grants`, `POST /__fake/entra/revoke`). A 61 min
clock jump (past the fake's 3599 s access tokens; a jump also purges the
worker's token cache) forces the next call to refresh. Its own calendar and
sharing calls take a token from the fake (`local_fake_provider_token`),
never the worker's grant. CL2: B resolves a week with a task in it, the
refresh is refused, and B's commit is refused with no calendar write, the
plan uncommitted (claim released), the task still pending, and B's stored
grant wiped (`provider_subject` kept, `identity_grant_rejected
{invalid_grant, wiped: true}`). CL3: B's resolve, `replanNow` and raw-token
read are each `409 identity_credential_missing`, whoami still answers, and
nothing refreshes the dead grant; B signs in again (headless) and resolves.
CL4: the same for C under `interaction_required` (Google's reauth error is
`invalid_grant` with `invalid_rapt`, Entra's `interaction_required`; the log
names the provider's code). CL5: an event lands on B's calendar, the push is
answered 200 and arms B's replan, B's grant is revoked before the replan
runs; the replan's refresh is refused, the grant wiped, no plan made; a
second push is skipped (`credential_missing_skip webhook_replan`) with no
refresh. CL6: B shares its calendar with C, C's first act-as call names B
(the pair active, verified now), C's grant is revoked; the daily cron 47 h
after the verification keeps the pair (`delegation_maintenance_skip
credential_unverifiable`, C's grant wiped), the one at 49 h flips it
`access_lost` (`credential_unverifiable`, audited `act_as_access_lost`, no
notice mailed). CL7 throws `MS_PROVIDER_ENABLED` with `set_local_flags`
(a worker restart): on Microsoft, off makes A's resolve fail closed with no
call to Entra or Graph, sign-in stops offering Microsoft, and A's grant is
kept; back on, A resolves. On Google (where the block has it off) it goes on
(sign-in offers Microsoft) and off again, and Google's A still refreshes and
resolves. Each step signs its wiped account in again, and cleanup clears the
quirks, drops the var, removes the pair, the sharing and C's calendar-list
entry, and deletes the run's events and tasks, so the cleanup diff is empty
(no `LOCAL_SMOKE_DESTROYS`). Three known worker gaps (the internal backlog) are pinned
at today's 500, each printing a `KNOWN GAP:` line: the call that meets a
refused refresh (the commit a bare `Internal Server Error`, resolve
`internal_error` with the IdP's error body in `detail`), a commit after the
wipe (rather than `409 identity_credential_missing`), and a resolve under
the Microsoft kill switch. Any other status fails the step; the fix's 409
fails it with "gap closed, update the expectation".

`limits.py` (LS2, colon grammar, 11 steps, about 70 s per provider; the
`limits` group; `uv run bin/local-smoke.py --provider both --fixture
near-quota "limits.py --provider {provider}"`): the request limits at the
worker's own numbers, from the `near-quota` fixture (PRECHECK refuses any
other start). The `[[ratelimits]]` bindings are real locally: the launcher
hands wrangler's `ratelimits` to Miniflare, whose simulation runs in the
worker's isolate and counts fixed 60 s windows on its `Date`, which is the
**virtual** clock (`worker/local/clock-boot.ts`). A burst's buckets start
empty because nothing spent those keys before it and the `set_local_flags`
restarts (READ-TARGET's TTL change, WRITE-601 after it, PENDING-20 before
READ-IP) drop every bucket with the isolate, not because a window is fresh.
The windows only matter as boundaries: each burst starts early in a virtual
minute (`burst_start_delay`), and a burst that crosses one fails loudly
(`window_crossed`), since its budget would refill mid-burst. BODY-413: 65,537 bytes
is `413 body_too_large {max_bytes: 65536}` with A's bearer, with none
(before auth) and chunked with no content-length; 65,536 reaches validation
(400). QUOTAS: per resource one create takes the last slot, the next is
`409 quota_exceeded {resource, limit}` and writes nothing (a feed's API
delete only revokes, and revoked rows count, so created rows go from D1).
MAIL-CAP: A's `outbound_mail_counts` set to 49 of 50, a two-invitee poll is
`429 mail_cap_exceeded` with no poll, invitee, mail or count change; at 48
it is created and the count lands on 50. PENDING-20:
`AGENT_CONFIRM_CLIENT_IDS` names A's client; 20 booking-page publishes are
`202`, the first again is its own action, the 21st `429
too_many_pending_actions`. FIND-REQUESTER/ATTENDEE/HOURLY: tagged
`audit_log` rows seeded on the run's clock put A's finds at 499 then 500
attendee calls (`429 rate_limited`), B at 119 then 120 calls on its
credential (`limited`), and A at 19 finds, so the 20th runs and the 21st is
`429` with no audit row (B's free/busy is shared with A first when the fake
doesn't already show it). READ-IP: 30 reads of A's booking page from one
`CF-Connecting-IP`, the 31st `429` + `Retry-After: 60`, another address
served, two addresses in one IPv6 /64 sharing a budget. READ-TARGET: with
`PUBLIC_READ_CACHE_TTL_SECONDS=0` 120 reads from 120 addresses, the 121st
`429` (the per-page budget). WRITE-601: B's 600 empty task POSTs (400, a
unit each) then the 601st `429 rate_limited` + `Retry-After: 60`
(`v1_write_rate_limited {op: createTask}`), A's write and B's GET still
served. Cleanup drops the vars and removes the booking page, pending
actions, created rows and seeded audit rows, and restores A's count, so
the diff is empty.
`provider-weather.py` (LS5, colon grammar, 14 steps, about 3 min per
provider; `uv run bin/local-smoke.py --provider both --fixture baseline
"provider-weather.py --provider {provider}"`, the `provider-weather` group;
it needs only A and B signed in, so any fixture works): the provider
misbehaving on cue. Each step turns one fake quirk on itself (`PUT
/__fake/quirks`, the activations `--quirk` takes) and clears it after; a
provider-call quirk is scoped to the worker's calls (`callers: ["app"]`) on
one account, so the harness's own reads stay well-behaved. It watches the
worker's log sink (`resolve_coordinator_fired`, `dbg_webhook_fetch`), the
fake's webhook record (`GET /__fake/webhooks`) and quirk counts. Each `PUT
/__fake/quirks` replaces the fake's whole set, so SETUP refuses to run when
any quirk is already on (a campaign's `--quirk` or `--quirk-profile`), and
cleanup clears only quirks the run turned on. SETUP: four
tasks in A's next week and a baseline resolve; every webhook step puts an
event exactly over one of the latest plan's chunks, so a replan must move
it. WH-BASE: one delivery, one coordinator run, the new plan clear of it.
WH-DROP (`webhook_drop`): the delivery is recorded dropped, the worker
schedules nothing and the plan still sits on the event; the next delivered
change replans clear of both (the incremental sync recovers the lost one).
WH-DUP (`webhook_duplicate`): two deliveries, both accepted, one run, one
replan mail. WH-REORDER: on Microsoft A's create is held (`webhook_delay`
4 s) and its move sent ahead (`webhook_reorder`), so the update lands
first and A's plan ends clear of the event's final slot. Google coalesces
a channel's pending notifications, so there A's first notification is held
4 s and A's second change merges into it: exactly one late delivery, one
webhook read (`dbg_webhook_fetch`) that fetches both events, and one
replan clear of both. SYNC-GONE
(`sync_token_gone`): the webhook's fetch path is `full_resync` and it still
replans; the next change is `incremental` again. THROTTLE-WH (`throttle`,
429, one call): the run fails (`resolve_coordinator_alarm_failed`), no plan;
the next change replans clear of both. THROTTLE-SLOTS: a two-call burst on
A's booking page read answers two `502 calendar_unavailable`, then slots
(the fake counts every matched read, so three). THROTTLE-RESOLVE: one 429
on a resolve's read is today a `500 internal_error` (no retry), a known
worker gap pinned as LS3 pins its gaps (`_smoke_lib.gap_check`): the step
passes and prints a `KNOWN GAP:` line, so the step, the TOTAL and the
campaign all say PASS; the fix's 200 or `502`/`503 calendar_unavailable`
fails it with "gap closed, update the expectation". POLL-CAPPED (`throttle` 503 on event creates): an all-in
one-invitee poll's walk makes exactly `MAX_WRITE_FAILURES_PER_WALK` (3)
creates, logs `poll_booking_walk_capped`, goes `needs_attention` with the
`Action needed` mail. POLL-REJECTED (`calendar_write_rejected`): one
create, `poll_booking_write_rejected`, escalated. RENEW: the clock jumps to
47 h before A's channel expires; the forced daily cron's
`subscription_renewal` moves the expiry out and the renewed channel
delivers. EXPIRY: past the renewed expiry a change reaches nobody (no
delivery, no run); the daily cron re-subscribes and the next change is
delivered. PUSH-REFUSED: a cast invitee that never signed in shares its
calendar with A (its token from the fake by address,
`_smoke_lib.local_fake_token_for`) and A's first act-as call enrols it with
the push refused (`graph_subscription_refused` on Microsoft;
`push_https_only` on Google, checked against the watching token's account,
no caller scope): `delegation_bootstrap_subscribe` `poll_fallback`, no
channel; the forced `*/5` cron's `delegated_poll_pass` polls it once and
its coordinator runs. Cleanup removes the delegation, the principal's users
and calendar_sync rows and its share first (while A delegates, A's own calls
must name an owner), then the run's events (by id or the `[ls5]` prefix),
tasks, polls and their claims and the booking page, and clears the quirks.

`many-accounts.py` (LS1, colon grammar, 9 steps, about 40 s per provider;
`uv run bin/local-smoke.py --provider both --fixture crowd "many-accounts.py
--provider {provider}"`, the `many-accounts` group, whose run names `fixture =
"crowd"`; the smoke runner's local mode passes `--fixture crowd` too): what needs
more accounts than a live environment has. The `crowd` fixture extends the
cast for itself only (`worker/local/cast.json` is unchanged): its seed step
`bin/local-crowd-seed.py` posts the provider's `[crowd.<provider>]` roster to
the fake's `/__fake/seed` (Google: a domain `freeBusyReader` rule on every
crowd calendar and B's and C's, a `writer` ACL rule plus calendar-list entry
per share; Microsoft: the crowd in the cast's tenant, a `write` calendar
permission plus saved link per share) and signs the seven Optical members in
headlessly (`bin/_local_crowd.py`), so the snapshot holds their rows. CROWD:
the seven sign in again (their tokens never leave the run) and the twelve
calendar-only addresses have no users row. ISOLATION: ten users (A, B, C and
the seven), one task each; for all 90 ordered pairs the other's task is 404
to GET, PATCH and DELETE, each list holds only its own, naming the other
in `Optical-On-Behalf-Of` is `403 not_authorised_for_owner` to a list and to a
PATCH of their task alike, and the ten task rows in D1 are unchanged after. FIND-8: A finds
with B, C, two crowd users (`optical`) and four calendar-only addresses
(`calendar_only`, `not_member`), the cap; FIND-9: a ninth is `400
too_many_attendees` with no `meeting_find` or attendee-read audit row.
POLL-12: twelve invitees (two answer hidden) and the guest link: twelve
distinct links mailed, a guest joins (`202`) and gets a thirteenth; with all
in, the poll stays `open` (the guest link waits); B's grid names no hidden
invitee, and (the positive control) does name every visible invitee and the
guest among its respondents; `bookBest` books a painted cell with every visible invitee and the
guest on the event and neither hidden one, who are mailed privately.
ACT-FOR-5: one delegate's first request for each of five never-signed-in
principals bootstraps the pair (`Optical-Acting-For`); `listActAs` lists all
five active on the `delegated` transport; no header is `400 owner_required`
naming them; a task made for one principal is theirs alone, audited
`acted_for`. THREE-DELEGATES: E2, E3 then E1 enrol for one principal, whose
channel is armed with E2. TRANSPORT: E2's share is withdrawn at the provider
with the principal's own token from the fake
(`_smoke_lib.local_fake_token_for`); the forced daily cron flips E2's pair to
`access_lost`, releases its channel and re-arms it through the oldest usable
pair, E3 (not E1, first by name). BOOK-RACE: eight bookers claim one slot of
B's page at once: one `201`, seven `409 slot_unavailable`, one live row, one
event. Each booker sends its own `CF-Connecting-IP` (TEST-NET-1), so the
five-a-day per-IP cap never decides it, and the claims go out by last-byte
sync (headers and all but the body's last byte first, then every last byte at
once). For the race the fake holds B's calendar reads on the routes the
claim's availability check uses (Google `events.list`, Graph
`calendarView`) until nine are waiting (calendar-mocks `hold_until_n`, at
most 5 s; the campaign's own quirks are kept and put back after), then
answers them together. Only those nine are held (`times` 9: each claim reads
once, on both providers), so a loser's courtesy slot recompute passes
straight through, and the step fails unless the hold fired nine times and
the claims answered in under half of the 5 s (released by filling, not by
its timeout). The first read it held still reaches the worker a
step ahead of the rest, and that claim alone reads the bookings and INSERTs
before the others read them, so the ninth claim is a decoy on another day,
released 200 ms first (`DECOY_LEAD_S`) to take that place: the eight pass the
availability check on a free slot together and the INSERT's overlap guard
alone decides. Deleting the overlap `NOT EXISTS` in `claimSlot` (the
availability check kept) turns the step red with all eight winning, on both
providers; with the hold and no decoy it stayed green (one winner), as it
did with neither. Cleanup re-seeds the withdrawn share, deletes the run's events with
their attendees' copies, and removes its tasks, poll, bookings, booking-page
row and the enrolled principals' delegations, `calendar_sync` and `users`
rows in D1, so the cleanup diff is empty (no `LOCAL_SMOKE_DESTROYS`).

A suite run may also name its own fixture (`{ run = "...", fixture = "NAME"
}` in `bin/local-suites.toml`): it starts from that fixture whatever the
campaign's `--fixture`, and `results.json` records it.

**Profiles** (`--profile NAME`, default `default`). `default` runs each
provider's own env block. Any other profile runs its own env block for every
provider's stack and narrows `MEMBERSHIP_ALLOWLIST` to exactly the `invited`
addresses of `bin/fixtures/local/<profile>.toml` (both providers' together,
passed as a launcher `--flag`, so a `--flag MEMBERSHIP_ALLOWLIST=...` on top
is exit 2). Each run in `summary.json` carries `profile`, and a non-default
profile's `results.json` key gains `|<profile>`. A suite run may name one
(`{ run = "...", profile = "NAME" }` in `bin/local-suites.toml`); a profile
this tree doesn't have is listed on stderr (`<harness>: profile NAME is not
in this tree, not run`) and not run.

A run that names its own profile (a suite entry's `profile`) starts from
that profile's fixture (`trial` for the trial profile), never the campaign's
`--fixture`, so `--suite full --fixture baseline` runs the default ladders on
`baseline` (`baseline-ms` on Microsoft) and the trial group on `trial`. A suite run may instead name its own
fixture (`{ run = "...", fixture = "NAME" }`; a profile or a fixture, not
both): it starts from that fixture whatever the campaign's `--fixture`, as
the `limits` group does from `near-quota`, and the smoke runner passes a
harness's registered `local_fixture` the same way. One
rule then picks a stack's env block: a non-default profile's own block, else
the fixture's (its `profile`, else the provider's). A fixture that doesn't fit
the run's profile is exit 2, checked before any stack starts (for every run,
the no-run proof included): under a non-default profile, anything but a
fixture naming its block or a provider-neutral one with none such as `empty`
(`--profile trial --fixture baseline` is refused); under the default, a
fixture naming a profile's block, which would run without that profile's
allow-list. The narrowed allow-list rides the run's `flags`, so the launcher
and the snapshot key both see it.

Where the profile's env block turns the raw-token route off
(`CALENDAR_RAW_TOKEN_ENABLED` not "true", read from `GET /__local/vars`),
`_smoke_lib.fetch_raw_provider_token` (harness change 13) takes the caller's
provider token from the fake's control plane instead of the 404ing route,
for the account `whoami` names: Google through the cast's installed client
(`POST /__fake/google/oauth/grants`), Microsoft through a PKCE authorize and
token exchange against the fake Entra with the cast's public client
(`microsoft.direct_client` in `worker/local/cast.json`; `local-smoke.py`
exports `SMOKE_LOCAL_GOOGLE_TOKEN_CLIENT_ID`,
`SMOKE_LOCAL_MICROSOFT_TOKEN_CLIENT_ID` and `_REDIRECT_URI`). Never the
worker's own client or grant, and only under `SMOKE_TARGET=local`: every
live target, and a local stack with the route on, still calls the route (a
404 there is `RawTokenRouteDisabled`, as before). A failure is
`LocalTokenSourceError`.

**Fake quirks** (`--quirk NAME|JSON`, repeatable, and `--quirk-profile
NAME`; card Q3). A quirk is calendar-mocks' named, opt-in provider
misbehaviour (a dropped or duplicated webhook, a throttle, a refused write, a
stale sync token, a stuck free/busy); a quirk profile is a named set of them
(`realistic`, `hostile`). They are the **fake's**, set through its control
plane (`PUT /__fake/quirks`), and have nothing to do with `--profile`, which
picks the **worker's** env block (`--profile realistic` is refused and points
here). The default run turns none on, and neither does any `--suite`.

```bash
uv run bin/local-smoke.py --quirk webhook_drop "multiuser-smoke.py --provider {provider} --levels 1,6"
uv run bin/local-smoke.py --quirk '{"name": "throttle", "params": {"status": 503}, "scope": {"callers": ["app"]}}' \
  "regression-smoke.py --provider {provider} --levels 1"
uv run bin/local-smoke.py --quirk-profile realistic --suite core --provider both --parallel 4
```

A JSON activation is `{name, params?, scope?, times?}`; `scope.callers:
["app"]` limits it to the worker's own calls (a harness's direct provider
calls are caller `tester`), so the harness's setup and read-back stay
honest. The fake validates names and params: an unknown one is the stack's
error (exit 3) before the harness starts. A quirk is on only while the
harness runs: the fixture build, the mints and the cleanup diff's before and
after reads all see a well-behaved fake. `summary.json` records each run's
`quirks` (`config`, and `active` with how often each `fired`), and
`results.json` keys a quirked run `<harness>|<provider>|quirks=<names>`, so
the smoke runner never takes it for the harness's local twin.

**The mutation table** (`--mutate [ROW|QUIRK]`; plan "Fidelity strategy" 5).
A step that passes while the provider misbehaves is a loose assertion. Each
`[[mutate]]` row in `bin/local-suites.toml` names a harness run, the quirk(s)
to turn on, the step, and what must happen: `expect = "fail"` (the step goes
red: the harness notices) or `expect = "pass"` (the harness rides the quirk
out: tolerated). `--mutate` runs every row (or those with that id or quirk)
on `--provider`'s providers, each on its own stack, and passes on the rows'
verdicts, not the harnesses': `ok`; `undetected` (the harness passed, or the
step did); `wrong_step` (it failed somewhere else: the row's step must print
a FAIL line, or, when it printed none, the harness's last exception line must
name it, as `webhook-check FAILED:` or `B6: claim slot` do, so a crash in the
harness's own setup never counts); `not_tolerated`;
`not_fired` (the quirk never fired, so the row proves nothing: fix the row);
`gap` and `gap_closed` for a row with a `gap` note (a known harness or worker
gap: reported, not failed, while it holds and only when the named step is
where the run went red; a failure once it closes, so the note is dropped).
`results.json` keys a row's run `<harness>|<provider>|mutate=<row id>`. The
quirk is cleared even when the harness or the read-back of the quirk fails,
so a `--keep` stack is never left misbehaving. Exit 0 when every row is `ok` or `gap`, 1 otherwise, 3 for
a stack error. A row's state dir is kept only when its verdict is bad.

```bash
uv run bin/local-smoke.py --mutate --provider both --parallel 4   # the whole table (CI's Full legs)
uv run bin/local-smoke.py --mutate webhook_drop --provider google # the rows using one quirk
```

The table runs on CI's Full legs as its own step after the Full suite (it
runs even when the suite failed; never in Core: a quirk in the PR gate would
make it non-deterministic, plan L9). When a live failure is triaged into a
new quirk (step 1 above), its row goes here.

The table today (both providers unless named; the full row text, with the
quirks the table leaves out and why, is in `bin/local-suites.toml`):

| Row | Quirk | Harness | Step | Expect |
|---|---|---|---|---|
| `webhook-drop-multiuser` | `webhook_drop` | multiuser `--levels 1,6` | M6 | fail |
| `webhook-drop-webhook-check` | `webhook_drop` | regression `--webhook-check` | webhook-check | fail |
| `webhook-duplicate-webhook-check` | `webhook_duplicate` | regression `--webhook-check` | webhook-check | pass |
| `webhook-delay-multiuser` | `webhook_delay` 3 s | multiuser `--levels 1,6` | M6 | pass |
| `webhook-burst-multiuser` | `webhook_burst` 3 | multiuser `--levels 1,6` | M6 | pass |
| `sync-token-gone-webhook-check` | `sync_token_gone` | regression `--webhook-check` | webhook-check | pass |
| `throttle-resolve` | `throttle` 503, every worker call | regression `--levels 1` | L1 | fail |
| `throttle-once-resolve` | `throttle` one 429 | regression `--levels 1` | L1 | pass, **gap** |
| `write-rejected-commit` | `calendar_write_rejected` | regression `--levels 7` | L7 | fail |
| `write-rejected-poll` | `calendar_write_rejected` | poll | P5 | fail |
| `write-rejected-booking` | `calendar_write_rejected` | booking | B6 | fail |
| `freebusy-stuck-meeting-find` (Microsoft) | `exchange_freebusy_stuck` | meeting-find | S1 | fail |
| `revocation-lag-meeting-find` (Google) | `revocation_lag` 1000 reads | meeting-find | S9 | fail |
| `sharing-delay-meeting` (Google) | `sharing_propagation_delay` 2 reads | meeting | 2A | pass |
| `rsvp-kept-meeting` (Google) | `rsvp_kept_on_time_change` | meeting | 2F | fail |
| `partial-scope-resignin-google` (Google) | `partial_scope_grant` | identity | I6 | pass |
| `unverified-email-identity` (Microsoft) | `unverified_email_claim` | identity | I6 | fail |
| `realistic-multiuser` | profile `realistic` | multiuser `--levels 1,6` | M6 | pass |
| `hostile-throttles-resolve` | the `hostile` profile's two throttles, worker only | regression `--levels 1` | L1 | pass, **gap** |

The `hostile` profile has no row of its own: its throttles are unscoped, so
they throttle the harness's own blank-week read and crash it before L1;
`hostile-throttles-resolve` runs them on the worker's calls alone.

Known gap (a worker bug, recorded, not fixed by the table): a single 429 on
the resolve's event read (Google `events.list`, Graph delta) is a `500
internal_error`; the worker neither retries after `Retry-After` nor answers
`503 calendar_unavailable`. The same throttle every time, and a refused
chunk create on commit (a bare `500 Internal Server Error`), are detected
(their steps go red) but are answered as unhandled errors too.


Some harnesses get an extra mint: `meeting-find-smoke.py` on
Google signs C in to the fake Google directly (`google-direct-login.py C
--local`, `C_GOOGLE_REFRESH`), as the live operator does by hand.

For each harness (per provider under `--provider both`) it starts its own
stack (env block `dev` for Google; ports `--port-base +
2·slot` and `+1`, default base 18800; state under
`worker/.local-e2e/run-<utc>-<pid>/<NN>-<provider>-<harness>/state`), waits
for `/__local/health` with the fixture's snapshot restored (below), reads
the stack's clock (`GET /__local/clock`; clocks that disagree are a stack
error), takes the cast from the snapshot or mints it headlessly
(`mint-token.py --local` as A for `SCHEDULER_BEARER`/`EXPECTED_TEST_ACCOUNT`;
`mu-smoke-login.py A B C A_DLG [MSA] --local` with every `--email-*`), runs
`uv run bin/<harness> [args]`
(`{provider}` in the args becomes the run's provider) and tears the stack
down. The harness's environment is built from an allow-list of yours
(`PATH`, `HOME`, `LANG`, `LC_*`, `UV_*`, ...) plus `SMOKE_TARGET=local`,
`SCHEDULER_URL`, `SMOKE_LOCAL_STATE`/`_UPSTREAM`/`_WRANGLER_ENV`,
`D1_DATABASE_ID=local`, the launcher's no-egress wrangler variables
(`CLOUDFLARE_API_TOKEN` empty), the virtual clock (`LOCAL_E2E_CLOCK_OFFSET_MS`
`LOCAL_E2E_CLOCK_TM_ROOT` and the time-machine site hook on `PYTHONPATH`, so
the mints, the harness and every Python process they start read the stack's
time, or exit 70; a failed time-machine install is a stack error, exit 3,
before any Python child runs), the cast addresses no mint exports (`C_EMAIL`,
the provider's C; poll-smoke's `INVITEE_A_EMAIL`/`INVITEE_B_EMAIL`, the
provider's own cast invitees; Microsoft: `MS2_ATTENDEE_EMAIL` and `CROSS_PROVIDER_EMAIL`,
the Google A; Google: `GOOGLE_DIRECT_CLIENT_ID`/`_SECRET`, the cast's
installed client the fake registers) and the minted tokens (a mint may restate
`SCHEDULER_URL` as the stack's own origin, never move it), so a stale live token or
`SMOKE_WRANGLER_ENV` in your shell can't leak in. Tokens are never written to
disk outside a snapshot (the mint's stderr goes to `mint.log`, its export
block stays in memory unless the fixture keeps it in the snapshot's
`cast.env`).

- **Fixtures and snapshots** (card N1; plan "Snapshots and instant reset").
  `--fixture NAME` (default `empty`) names `bin/fixtures/local/NAME.toml`:
  the cast (`[cast] mint = "build"` keeps it in the snapshot, `"run"` mints
  it after every restore; `letters`), the profile (env block) and the
  `[[seed]]` steps (bin scripts run like a harness, `{provider}` expanded).
  A fixture for one provider names its `counterparts`, so `--fixture
  baseline --provider both` runs `baseline` on Google and `baseline-ms` on
  Microsoft.

  | Fixture | Content |
  |---|---|
  | `empty` | migrated D1, the CLI clients registered, no users; the cast is minted after each restore |
  | `baseline` | Google: A (admin), B, C, A_DLG signed in; A's calendar reset by `reset-smoke-env.py` (five seeded weeks) |
  | `baseline-ms` | the same on Microsoft plus the MSA; the fake also holds a second tenant (`mx@other.example.test`, never signed in) |
  | `near-quota` | either provider: A (admin) and B signed in; A one row short of every SR-02 quota (`bin/near-quota-seed.py` writes 19,999 done tasks, 499 templates active from 2099, and 499 projects, 1,999 cancelled polls and 999 revoked feeds created a day ago, every id `nq-…`). `limits.py` starts here |
  | `crowd` | either provider: the cast plus the stack provider's 19 crowd accounts (`[crowd.<provider>]` in the TOML), added to the fake by `local-crowd-seed.py` with their sharing; 7 signed in, 12 calendar-only. `many-accounts.py` only |

  The launcher (`--fixture <toml>`) keys a snapshot by the migration set,
  the fixture file and every bin script its seed steps run (the TOML
  parsed), the cast tools, every bin helper those scripts load
  (`_smoke_lib.py`, `_smoke_identity.py`, ..., transitively), the installed
  calendar-mocks and its pin, the override list (`overrides.mjs`,
  `fake-config.mjs`, `cast.json`, and `cli-clients.json`, the CLI clients
  the build registers), the runtime pins, the env block, its resolved vars
  (so a `--flag` or a suite run's `flags` builds its own snapshot: scope
  and feature flags change what sign-in stores), its binding ids and the
  stack's port (the origin is written into D1 and the fake). `worker/src`
  is deliberately not in the key: a snapshot is data (the keyed migrations
  plus rows the seed steps wrote through the API), and a code change that
  needs other stored data comes with a migration. The time-machine hook
  every mint and seed step runs under (`_local_clock.py`) is keyed too.
  A cached snapshot (`worker/.local-e2e/snapshots/<fixture>-<env>-
  <port>-<key>/`: `d1/`, `state/`, `fake.json`, `cast.env`, `manifest.json`)
  is restored at boot on its own seed and virtual instant (the fake's store
  and every clock are in place before the worker starts), with no
  migrations (about 0.3 s; the whole job's stack is up in about 2 s). On a
  miss the job builds it on its own stack: registers the CLI clients, mints
  (`mint = "build"`), runs the seed steps, then `POST
  /__fake/local-e2e/snapshot {cast_env}` on the fake port makes the launcher
  settle (webhook deliveries drained, logs quiet, and no Durable Object
  alarm armed or with its handler still running: a 30 s clock jump fires an
  armed debounce alarm, repeated
  while the coordinator re-arms, a running handler is waited for in real
  time without a jump, and the take refuses after 30 s naming the armed
  and running alarms apart), stop the
  worker, write the snapshot and restore it in place; `POST
  /__fake/local-e2e/restore` restores it again. The take refuses (`409
  flags_changed`) while a `POST /__fake/local-vars` change is in force: the
  cache key covers the launch flags. A restore puts the launch flags back
  in force, and moves the clock
  and the seed, while the worker is down and always starts it again, even
  when a step failed (the route then answers 500). Neither route ever
  answers the seed.
  Snapshots are git-ignored and never committed: `cast.env` (tokens) and
  `manifest.json` (the seed every secret derives from) are mode 0600 and
  only valid against a loopback worker started from that snapshot. Delete
  `worker/.local-e2e/snapshots/` to force a rebuild. `--parallel` stacks
  listen on different ports, so each slot builds its own snapshot once;
  keep `--port-base` stable to reuse them. Each job's `summary.json` entry
  has `fixture`, `fixture_restored`, `snapshot_built`, `restore_ms` and
  `snapshot_dir`.

A Microsoft run also gets the `MS_A_*`/`MS_B_*`/`MS_C_*` letters under the
plain `A_*`/`B_*`/`C_*` names every harness reads, as the smoke runner
projects `microsoft:a` (the `MS_` names stay; `MS_A_DLG_*` and `MS_MSA_*`
are those slots' own names).

- **Leak check** after each harness (`--no-leak-check` skips it and the
  cleanup diff): any call
  the launcher's router refused (`<state>/outbound.jsonl`), any fault in the
  fake's journal (`/__fake/journal?fault=true`: a 501 for something
  unmodelled, a handler crash, a failed fake-side call), and any fake-side
  call off loopback. A finding turns a passing harness into `LEAK`.
- **Cleanup diff** (card N1): D1's rows (read-only from the stack's sqlite)
  and the fake's records (`GET /__fake/snapshot`: accounts, tenants,
  calendars, events, ACL rules, meetings, send-as, Graph events, sharing,
  links and mail grants) just before the harness, against the same after
  it. Both reads wait for the stack to settle first (`POST
  /__fake/local-e2e/settle`, the take's settle without the take), so a
  webhook delivery, a `waitUntil` or the coordinator's debounced replan the
  harness started lands before the after read; a stack that won't settle
  before the harness is a stack error (exit 3), after it a finding
  (`cleanup diff unreadable`). Anything left behind is a `left behind:` line, `cleanup` in
  `summary.json`, and turns a passing harness into `LEAK`. Finding keys are
  `d1:<table>:<added|removed|changed>:<primary key>`,
  `fake:<kind>:<added|removed|changed>:<owner address>/<id>` and
  `bearer:whoami:<removed|changed>:<address>/<VAR>`. Not compared: logs and
  counters (`audit_log`, `solver_calls`, `outbound_mail_counts`,
  `poll_join_attempts`), OAuth codes, `proposed_plans`, `users.last_seen`,
  sync tokens and channels, revision counters and etags, mail, an event
  deleted again (Google keeps it cancelled), an Outlook meeting its
  organiser cancelled (each attendee keeps a "Canceled: ..." copy with
  `isCancelled` until they remove it), and a row soft-deleted the only
  way the API allows (a feed token with `revoked_at`, a reveal or pending
  action with `consumed_at`), which counts as gone. A record the fake
  materialises at its default on first touch (a Google calendar list that
  is empty, a Graph calendar's sharing at organisation free/busy with no
  users, a Google primary calendar with no id or summary in UTC, which
  every Google account has and the fake creates on first use) is the same
  as none. Credentials are compared
  by presence, never by value: `identity_tokens.refresh_token_encrypted`
  present vs wiped (NULL or `X''`: a `changed` finding), and each account's
  Optical session in `oauth_tokens` (per subject, client and kind, access
  or refresh) live vs revoked or deleted
  (`d1:oauth_tokens:removed:<subject>/<client>/<kind>`; a refresh's
  rotation and a new session are not findings). Every cast bearer
  (`*_BEARER`) that answered `GET /v1/whoami` before the harness is probed
  again after it: a 401 is `bearer:whoami:removed:…`, any other refusal
  `…:changed:…`. A 401 is expiry, not a finding, when the virtual clock has
  passed the `expires_at` of every unrevoked access row its subject had
  before the harness and each of those sessions is still live after (a
  clock jump past the 3600 s access lifetime; a revocation is the
  `d1:oauth_tokens:removed:…` finding, and the bearer stays `removed`).
  One residual goes unreported: a harness that revokes a session and then
  re-mints the same subject and client after such a jump leaves a live
  session of that pair, so the old bearer's 401 reads as expiry and the
  session diff finds nothing removed (telling them apart needs the
  bearer's own row, whose hash needs the worker's key).
  The harness's clock offset is read after the pre-harness settle, which
  can jump the clock. A token-destructive harness declares what it is expected
  to destroy with a module-level literal (read with `ast`, never imported):

  ```python
  LOCAL_SMOKE_DESTROYS = ("d1:identity_tokens:changed:{B}", "bearer:whoami:removed:{B}/*")
  ```

  fnmatch patterns over the finding keys, `{A}` `{B}` `{C}` `{MSA}` being
  the run's cast addresses. The source (`d1`, `fake`, `bearer`) and the
  table or kind are literal and the op is `removed` or `changed`; only the
  id may glob (`*`, a table glob or anything that could match `added` is
  refused, and the run reports it as a leak). A match is reported as
  `destroyed (declared):` (`expected_destroyed` in `summary.json`), not a
  leak.
  A harness whose destruction depends on the run scopes it per run with
  a module-level `def local_smoke_destroys(provider, argv)` returning that
  run's exact list (multiuser: M7's offboard only when `--levels` has 7,
  B's `users` change only on Microsoft; delegation: A's `users` change and
  each A_DLG bearer only on its provider). local-smoke evaluates the
  function alone, never importing the harness: builtins only, with the
  literal in scope, which stays the fallback for a harness without one.
- **Teardown**: `--state keep-on-failure` (default) deletes a passing run's
  state dir and keeps a failing one's; `delete` and `keep` do what they say.
  `--keep` leaves every stack running (each on its own ports) and prints its
  `SCHEDULER_URL`/`SMOKE_LOCAL_*`, its `LOCAL_E2E_CLOCK_OFFSET_MS` (run a
  harness by hand under it with `bin/_local_clock.py`) and the launcher's pid, which is its own
  process group (also `launcher_pid`/`launcher_pgid` in `summary.json`);
  stop it with the printed `kill -TERM -- -<pgid>`.
- **Cancel**: SIGTERM (a CI cancel) or Ctrl-C ends every running harness and
  mint, stops every launcher (`--keep` included), writes `summary.json` with
  `"interrupted": true` and exits 130. A second SIGTERM during that teardown
  is ignored.
- **`--suite NAME`** runs a suite from `bin/local-suites.toml` instead of
  explicit runs (the two are exclusive; an unknown name is exit 2): `core`,
  `affected` (needs `--base SHA`; `--base` with any other suite, or a base git
  can't resolve, is exit 2), `full`, `full-extra` (Full minus Core: CI's Full
  legs, since `local-e2e` already ran Core), or another `[suites]` list. Each
  entry is one run as on the command line, or a table: `providers = [...]` (a
  non-empty list of `google`/`microsoft`; anything else is refused) for a run
  that exists on one provider only, `flags = { NAME = "value" }` for feature
  vars on that run's stacks (on top of `--flag`; recorded per run as `flags`
  in `summary.json`), `profile = "NAME"` for the posture its stacks take
  (Profiles, above), `expect_partial = { microsoft = ["A3", "A4"] }` for the
  exact steps one provider's run skips by design. A declared partial is
  pinned: an exit-0 run whose terminal is `no failures; N step(s) SKIPPED`
  and whose `<step> SKIP` lines (booking-smoke's `SETUP` Turnstile line
  aside) name exactly the declared steps, N agreeing, is `pass` in
  `summary.json` (with `expected_partial` and `skipped_steps`; the line reads
  `partial (expected: A3,A4)`) but `partial` in `results.json`, since those
  steps never ran. Any other skip set, or a partial on a provider with no
  declaration, stays `partial` (a failure; the line names what was skipped
  and what was expected); a declared run that skips nothing is `fail`
  (`stale expect_partial`: drop the declaration). Two entries for one run
  that disagree on it are refused. Booking `--mode decline` declares
  Microsoft's A3/A4 (Booking under `local`, below).
- **A command-line run that is a suite run takes its setup.** A run spec
  given on the command line (the smoke runner's local runs are) whose script
  and args are exactly a `bin/local-suites.toml` entry's, `{provider}`
  filled in, takes that entry's `flags`, `expect_partial`, and its `profile`
  and `fixture` unless `--profile`/`--fixture` names another, so it runs as
  CI runs it (`meeting-find-smoke.py --provider google --fanout` gets
  `MEETING_FIND_FANOUT=true`). stderr says so: `local-smoke: <run> is a
  bin/local-suites.toml run: takes its flags …`. Entries for one run that
  disagree (bare `config-smoke.py` is a core run and a trial-profile run)
  give it nothing. What each tier holds and how the
  path map works: "Local smoke" above. A ladder joins Core by adding its run
  to `core`, and joins Affected and Full by deleting its group's `pending`;
  nothing else lists CI's harnesses. An empty suite runs the whoami proof.
- **`--print-tier FILE [--labels-json JSON]`** prints the CI tier for a file
  of changed paths, one per line, and exits 0 without starting anything:
  `full` when the labels (a JSON list, as GitHub's `toJSON` gives it) hold
  `local-e2e:full`, and only then; else `skip` when every path matches a
  `[skip] paths` glob (`docs/**`, `*.md`, `marketing/**`, `analysis/**`,
  `bench/**`); else `core` when a path is marked "everything" (CI then runs
  `--suite core`, since `--suite affected` would expand it to Full); else
  `affected` when the path map adds a group; else `core`. An empty list is
  `core`. Labels that aren't a JSON list of
  strings are exit 2.
- **`--parallel N`** runs up to N harnesses at once, each on its own stack and
  state copy; order doesn't matter, since every harness starts from the
  fixture's snapshot (token-destructive harnesses need no queueing).
- **Outputs**: `<run dir>/summary.json` (per run: harness, args, provider,
  status `pass`/`fail`/`skip`/`partial`/`leak`/`error` (`skip` = the harness exited
  2: no step ran (skip, usage or preflight); `partial` = it exited 0 after a
  partial terminal such as `no failures; N step(s) SKIPPED`, the smoke
  runner's PARTIAL (`_smoke_registry.reports_partial`); neither is a pass,
  except a suite entry's declared `expect_partial`, above), harness exit,
  leaks, error, duration,
  the run's HEAD and diff hash), each run's `launcher.log`, `mint.log` and
  `harness.log` next to it, for a run that didn't pass (and whose stack came
  up) the fake's whole journal and state (`fake-journal.json`,
  `fake-state.json`, fetched before teardown), and
  `worker/.local-e2e/results.json` (the last
  result per `harness|provider`, plus `|mode=<value>` for a `--mode` other
  than `base`, so booking-smoke's decline run keeps its own; keyed by HEAD and a hash of the uncommitted
  diff, for the smoke runner's local-first prompt).
- **Exit**: 0 all passed (a declared `expect_partial` included); 1 a harness
  failed, skipped, ran partially (undeclared) or leaked; 2 bad usage (an unknown fixture included); 3 the stack, fixture
  build (a seed step, the take), client registration, mint or whoami
  failed; 130 interrupted.

#### The smoke runner's `local` target and the local-first prompt

`bin/smoke-runner.py` has a third target, `local` (last in the `t` cycle),
hosting both providers. Every harness mode runs there, whatever its live
`targets`. A local run is handed whole to `bin/local-smoke.py --provider
<mode's provider> --port-base <SMOKE_LOCAL_PORT_BASE, default 18800>
--run-dir worker/.local-e2e/runner-<log name> "<harness.py> <args>"`, which
starts the stack, mints the fake cast and builds the harness env itself. So a
local run never needs a sign-in, a secret (`CLOUDFLARE_API_TOKEN`,
Turnstile), a config line (attendee, invitees, C) or the Mon–Thu gate. It
also never marks a shell token dead and never probes or re-mints a slot
against the local stack. The interactive harnesses run captured there too.
The row's verdict classifies the harness's own log and exit code, read back
from local-smoke's `summary.json`. A stack, fixture or mint failure, a
missing summary, or a leak is `FAIL`. The runner's log carries local-smoke's
lines, then the harness log. `compose_env` sets `SMOKE_TARGET` to the target
name for a live run. A local run's own environment carries none: local-smoke
sets `SMOKE_TARGET=local` on the harness.

**Local runs go in parallel batches.** Consecutive local runs in the queue
that need the same local-smoke invocation (the same `--provider`,
`--profile` and `--fixture`) go to **one** `bin/local-smoke.py --run-dir …
--parallel N … "<harness.py> <args>" "<harness.py> <args>" …`, each harness
on its own stack (ports `--port-base` + 2×slot and +1). `N` is
`local_parallel` under `[defaults]` in `~/.config/optical-smoke/config.toml`
(a whole number ≥ 1, default 6; the settings modal keeps it as set):

```toml
[defaults]
local_parallel = 4
```

A batch of one is the plain single run (no `--parallel`). When a batch is
queued, the runner groups its local runs by invocation, in the order each
first appears, so they line up. A run that needs another invocation can't
share one (local-smoke takes each of those options once per run; the
runner never reads `bin/local-suites.toml`, local-smoke gives each run spec
its suite entry's setup): the other provider's twins under
`--provider both`, `limits` (fixture `near-quota`), `many-accounts`
(`crowd`) and `trial-posture` (profile `trial`) each run as their own batch,
one batch after another. A custom run (`c`) shares the batch: its args live
inside its own run spec. local-smoke runs `N` harnesses at once and queues
the rest, so when a batch starts its rows read `local · <harness> — queued
in batch`; each flips to running only when local-smoke starts that harness
(it prints `local-smoke:start {"index": i, "harness": "<script>",
"provider": "<p>"}` on stdout as each job takes a slot, `i` its position in
`summary.json`), and all complete at the batch's end, each with its own verdict from its
own `summary.json` record (records pair with runs by position, so a record
naming another harness fails its row, and a summary with a different number
of records fails every row), its own log (local-smoke's lines, then its own
harness log) and its own `runs.jsonl` record; `results.json` and the
local-first check work as before. A live run queued after a batch starts
only once the whole batch is over, and live runs keep their own order and
token-destructive rules, one at a time. `K` stops the whole batch (one
process group): a harness that had already finished keeps its verdict, one
that had started ends "killed by operator", a row still queued in the batch
ends cancelled (nothing recorded), and the queued runs after it are
cancelled. A local-smoke that prints no start lines still works: each row
flips to running just before it completes.
A `K` that lands after a run or batch left the queue but before its child
exists still stops it: nothing spawns and its rows end cancelled (or, if the
child is just starting, it gets the SIGINT as it registers).

**Run history.** A live (`dev`/`ms`) run's log and `runs.jsonl` record go to
the real state dir, `$XDG_STATE_HOME/optical-smoke` (default
`~/.local/state/optical-smoke`), as before. A local run's (the `local`
target, or any run while the runner's own environment has
`SMOKE_TARGET=local`) never do: unless `XDG_STATE_HOME` is set explicitly,
they go to `worker/.local-e2e/smoke-runner/` (git-ignored, pruned like the
real one), so the history screen (`h`) lists live runs only. Every
`bin/test_*.py` gets its own temp `XDG_STATE_HOME` and `~` from
`bin/conftest.py`, so no test writes the real history either.

**Local-first prompt.** When a batch with live (`dev`/`ms`) runs is queued
(`r`), the runner looks up each run's local twin in
`worker/.local-e2e/results.json` (key `<script>|<mode's provider>`, plus
`|mode=decline` for booking-smoke's decline modes and `|accounts=3` for
meeting-smoke's 3-account modes). It
lists every twin whose last local result isn't `pass`, that never ran, or
that ran on another tree (HEAD or uncommitted diff) in **one** modal:
`l` runs live anyway, `t` queues the local twins first (the same
selections on `local`, then the live runs), `n`/`escape` cancels. It never
refuses. engine-smoke pinned to `--phase container|shadow|fallback` has no
twin and isn't listed, nor is reset-smoke-env (a reset, not a check: locally
the fixture's mint runs it). On the `local` target the `op-secrets` badge
reads `- (local)`: a local run needs no op-injected secret.

**Headless** (no TUI, no TTY needed):

```bash
uv run bin/smoke-runner.py --target local --run config-smoke --provider both
uv run bin/smoke-runner.py --target local --run multiuser-smoke:default --local-port-base 20800
```

`--run HARNESS[:MODE]` (repeatable; without a mode, the harness's mode for
each `--provider`, default config.toml's), `--target` (default
config.toml's), `--local-port-base` (sets `SMOKE_LOCAL_PORT_BASE`). Exit 0
only when every run is `PASS`, 1 otherwise (a BLOCKED run included), 2 bad
usage. A live headless run prints the local-first list as a warning on
stderr and proceeds. No identity probes are made.

#### CI (`local-e2e` and `harness-tests` in `.github/workflows/ci.yml`)

CI runs once per PR, just before merge, not on every push (runner minutes
are billed: one full run is about 85 Linux minutes, plus about an hour per
provider for the Full tier).

- **A push to a PR** runs only `scrub` (`.github/workflows/scrub-check.yml`,
  the leak guard, about a minute). A newer push cancels the run in flight.
- **Adding the `merge` label** runs CI: `merge-label.yml` dispatches
  `ci.yml` on the PR's head branch (`workflow_dispatch`, input `pr`). By
  hand: `gh workflow run ci.yml --ref <head branch> -f pr=<n>`. It must be
  the head branch: the run's checks attach to the dispatched commit, and the
  first job (`resolve PR`) refuses any other. It is a dispatch, not a
  label-filtered `pull_request` trigger, because every other label would
  then leave skipped jobs, and a skipped job counts as a passing required
  check on untested code.
- **What runs**: `resolve PR` pins the PR's head and GitHub's test merge
  commit of that head into `main` (it waits for GitHub to compute it, and
  fails on a conflict); every other job checks out that merge commit. Then
  the required checks (`worker typecheck + tests`, `solver contract
  (TS↔Pydantic)`, `solver unit tests`; `scrub` comes from scrub-check), the
  harness unit tests and the local e2e tiers below.
- **Worker test lanes**: `npm run test:ci` (`worker/scripts/ci-test.sh`)
  runs its batches concurrently, one lane per core (`CI_TEST_LANES`,
  default 1 below 4 usable cores, else the core count capped at 4; `1` =
  serial, in place). A workers-pool batch uses about one core
  (`singleWorker`): locally, 4 lanes on 4 cores took the batches from
  16.7 to 5.4 min. GitHub's 2-vCPU runner stays serial by default. Two
  lanes there (run #528) saved only ~18% (19.4 → 15.9 min; its vCPUs
  behave like about one physical core) and starved vitest-pool-workers'
  keepalive, failing a random test with "Network connection lost". A
  4+ core runner gets lanes without any change.
  Each lane is a copy of `worker/` under `worker/.ci-lanes/` (git-ignored,
  removed afterwards; `CI_TEST_KEEP_LANES=1` keeps it), with
  `node_modules` hardlinked or cloned and the repo's other top-level
  entries linked beside it. `test/tz-matrix/` (6 min serial) is split into
  one chunk per lane and runs first (`CI_TEST_SPLIT_DIRS`, "" = off). A
  batch's log is printed whole, as one `::group::`, when it finishes, with
  its lane and seconds; the run ends with the failed batches, as before.
  Pinned by `bin/test_ci_test_lanes.py`.
- **Heavy-job runner**:
  - **Which jobs:** `worker typecheck + tests`, `local e2e` and the `local e2e full` legs run on `runs-on: ${{ vars.HEAVY_RUNNER || 'ubuntu-latest' }}`. Every other job always runs on GitHub's `ubuntu-latest`. Pinned by `bin/test_ci_runners.py`.
  - **The repo variable** (Settings → Secrets and variables → Actions → Variables) names a third-party runner label: today Ubicloud's `ubicloud-standard-8-ubuntu-2604` (its GitHub App is installed on the repo). Unset, the heavy jobs run on GitHub as before. That covers the public tree, and it is the fallback during an outage at the provider: delete the variable and relabel.
  - **Why standard-8:** Ubicloud's x64 vCPUs are hyperthreads (2 vCPU = 1 physical core). `standard-8` is 4 physical cores, where `test:ci`'s `auto` picks 4 lanes. On `standard-4` (2 cores), set the repo variable `CI_TEST_LANES` to `2`; the worker step reads it, `${{ vars.CI_TEST_LANES || 'auto' }}`. More lanes than physical cores starves vitest-pool-workers' keepalive (run #528).
  - **Billing:** Ubicloud bills per minute. Set a spending cutoff on its Billing page: it rejects new runner requests for the rest of the month once exceeded, so CI then waits. Clear `HEAVY_RUNNER` to fall back to GitHub.
- **The `merge` job** runs last, unless the run was cancelled. When every
  job passed or was skipped by its tier, and the PR's head is still the
  tested one, it first posts a `success` commit status on the tested head
  for each of the three required CI checks (`statuses: write`, linked to
  the run), then merges with a merge commit, `gh pr merge <n> --merge
  --match-head-commit <tested head>` (one retry after 10 s). The statuses
  are what satisfy the `main` ruleset: a dispatched run's check runs aren't
  linked to the PR, so GitHub never counts them as its required checks and
  the PR reads "blocked", even for an admin (#182's first run). Otherwise
  it removes the `merge` label and comments on the PR with the failed jobs,
  "head moved" (a push landed during the run: relabel), or GitHub's
  refusal. The advisory local e2e jobs
  block it too: a red one needs a look, and merging past it is a manual
  merge. It runs no repo code; it alone holds a write token.
- **The Full tier** (`local-e2e-full`) runs only when the PR also carries
  the `local-e2e:full` label when CI starts. Add it before `merge`.
- **Nothing runs on `main`** after a merge (a GITHUB_TOKEN merge starts no
  workflow anyway). Relabelling, or a second dispatch, cancels the PR's run in
  flight; that run's `merge` job doesn't run.

- **`harness-tests`** runs every `bin/test_*.py` with `uv run` (no Node, no
  network) in every CI run, and fails at the end listing each
  file that failed. A `bin/test_*.py` needs a `__main__` guard that calls
  `pytest.main` (`bin/test_ci_local_e2e.py` checks it), or `uv run` runs
  nothing.
- **Local e2e** is three jobs, all advisory: not required checks (card Q5
  makes the core tier required once it has 30 clean runs over 14 days), and
  no `continue-on-error`, so a red result shows on the PR and stops the
  `merge` job. A red local e2e job gets a one-line explanation in the PR
  before a manual merge.
  - **`local-e2e-tier`** picks the tier from the PR's own diff (`git diff
    --name-only --no-renames HEAD^1 HEAD` on the merge commit, so a move out
    of `worker/src` lists its old path too) and its labels (`PR_LABELS`, the
    label names `resolve PR` read, passed through the environment), with
    `--print-tier`. It installs nothing; on `skip` nothing else runs.
  - **`local-e2e`** (tier not `skip`): Node 22, the calendar-mocks deploy key
    for `npm ci` only, the fake-dump redaction test against the real
    calendar-mocks (`LOCAL_E2E_REQUIRE_FAKE=1`), the runtime conformance test
    with `LOCAL_E2E_EGRESS_SANDBOX=none`, then `bin/local-smoke.py --suite
    affected --base HEAD^1 --provider both --parallel 4 --run-dir
    worker/.local-e2e/ci` (Core plus Affected) when the tier is `affected`,
    else `--suite core` (tiers `core` and `full`).
  - **`local-e2e-full`** (tier `full`: the `local-e2e:full` label, nothing
    else): the same setup, then `--suite full-extra --provider
    <google|microsoft>` (Full minus the Core runs `local-e2e` already did),
    one job per provider in parallel (`fail-fast: false`; the public tree's
    matrix is Google alone).

  On failure each uploads `summary.json`, every job's `*.log` (launcher,
  mint, harness), `fake-journal.json`, `fake-state.json`,
  `state/worker-log.jsonl` (the worker log sink) and `state/outbound.jsonl`
  as the `local-e2e-<run id>-<attempt>` (Full: `local-e2e-full-<provider>-…`)
  artifact (14 days).
- **Leak check stays strict in CI**: a fake `501 fake_unimplemented` (an
  unmodelled call) fails the run. With the pin bump to a `calendar-mocks`
  that has push channels (G4/M4) the whoami proof and the core suite exit 0
  on both providers.
- **The fake dump is redacted**: `fake-journal.json` and `fake-state.json`
  replace every credential with `<redacted>`, including the fake's
  credential-keyed maps (`codes`, `accessTokens`, `refreshTokens`, `apiKeys`),
  Graph's `clientState` and form or JSON pairs inside request bodies and
  URLs. `bin/test_local_smoke.py` checks it against a real in-process dump
  (`worker/local/test/fake-dump-after-signin.mjs`, needs `npm ci`). Without
  `worker/node_modules` it skips (as in `harness-tests`), unless
  `LOCAL_E2E_REQUIRE_FAKE=1`, which makes it fail. The `local-e2e` job runs
  it after `npm ci` with that set (`uv run bin/test_local_smoke.py -q -k
  real_fake_dump`), so in CI it always runs.

### Recording a live campaign (`SMOKE_RECORD_DIR`)

The local fake's shape tests compare it against scrubbed recordings of real
provider traffic (plan "Fidelity strategy", card R2). To record, set
`SMOKE_RECORD_DIR` to a fresh directory **outside every git checkout** and run
the campaign as usual:

```bash
export SMOKE_RECORD_DIR=~/optical-captures/$(date +%Y%m%d)-google
uv run bin/regression-smoke.py … > /tmp/regsmoke.log 2>&1
unset SMOKE_RECORD_DIR
```

- Each completed exchange the harness's provider clients make (Google
  Calendar, Gmail, Graph calendar and mail, the direct Google token endpoint;
  `_smoke_lib.provider_http_client`) is written raw, one
  `calendar-mocks/exchange/v1` JSON file per exchange, named so path order is
  capture order. The harness's calls to the worker's own `/v1` API are never
  recorded, and neither is the worker's own upstream traffic.
- What a capture leaves out: an exchange that failed without a response
  (timeout, connection or other transport error) isn't recorded. The response
  body is recorded decoded, so its `content-encoding` and `content-length`
  headers are dropped. Bodies are UTF-8 text; capture v1 has no binary form,
  so bytes that aren't valid UTF-8 are replaced (U+FFFD), lossily. A
  form-encoded request body keeps every key, but its `refresh_token` and
  `client_secret` are recorded as `REDACTED` (the request sent upstream is
  unchanged), so the direct Google token exchange never writes C's refresh
  token or the Desktop client secret to disk.
- Raw captures hold live tokens, addresses and titles. The harness refuses a
  directory inside a git work tree (it walks up for `.git` from the resolved
  path, so a symlink into a repo is refused too), creates it 0700,
  refuses an existing one other users can read (`chmod 700` it), and writes
  every file 0600. Unset or empty, nothing changes.
- Live targets only: with `SMOKE_TARGET=local` a set `SMOKE_RECORD_DIR` is
  refused when the first provider client is built (a recording of the fake
  would feed the fake's shape tests its own output).
- `bin/smoke-runner.py` passes `SMOKE_RECORD_DIR` through to a live
  target's harness (it scrubs every other leftover `SMOKE_*` var) and drops
  it for the local target.
- Then scrub with calendar-mocks' scrubber (its `src/scrub/README.md`), passing
  optical's own vocabulary (extended-property names, run tags) as `--terms`:
  `npm run scrub -- --in ~/optical-captures/<set> --out recordings/<set>
  --terms <file>`. Review the scrubbed diff before committing it there, and
  delete the raw directory afterwards. Raw captures never leave this machine.

### Reset the sandbox calendar first

The ladder expects a known calendar baseline. `bin/reset-smoke-env.py` wipes the
sandbox calendar and reseeds a synthetic 5-week operator pattern. It refuses to
run unless the active account matches `EXPECTED_TEST_ACCOUNT`. Alongside the
calendar wipe it also sweeps D1 for harness-owned tasks/templates left by any
of the three smoke harness families — regression-smoke's `[regsmoke`-titled
"must_include" tasks + templates, plus its generic tasks (realistic titles,
matched via a `regsmoke-`-tagged `source.external_id` instead); meeting-smoke's
`[mtg-smoke]`-titled rows (both its filler tasks and its imported-meeting
tasks); and multiuser-smoke's `[mu-smoke]`-titled templates plus its
`mu-smoke-`-tagged tasks (their titles are generic, so they're matched by
`source.external_id` instead) — a title/external_id-based catch-all for
anything a crashed or Ctrl-C'd run left behind. This sweep runs as ONE
identity (`/v1/tasks`/`/v1/templates` are owner-scoped): it only clears rows
owned by whichever account `SCHEDULER_BEARER`/`SCHEDULER_REFRESH_TOKEN`/
`EXPECTED_TEST_ACCOUNT` authenticate as, so a multi-account harness
(multiuser-smoke's A, meeting-smoke's A/B/C) needs the script re-run once per
letter, with that letter's tokens, to clear all of its residue. The same
sweep covers `[tzsmoke]`, `[id-smoke]`, `[dlg-smoke]`, `[enginesmoke]` and
`[cfgsmoke]` rows.

Every wipe re-reads what it deleted: the D1 task/template sweep re-lists both
and expects no harness row, the poll and delegations wipes re-count 0 rows,
and each calendar wipe (windowed, `--clear-all`, `--l6-current-week`)
re-lists its window and expects it empty (three reads, 2 s apart). The seed
writes 16 events a week for 5 weeks (80 in all) and re-reads each week:
the events it created must all be there, at the pattern's first and last
start. Any residue or mismatch prints `RESET FAIL — <what>: …` and exits 1.
A clean live run ends with `seeded 80 events across <Mon> → <Mon+28d>`;
`--dry-run` only prints `would …` lines.

It also runs against the local stack (`SMOKE_TARGET=local`,
`D1_DATABASE_ID=local`): that is how `bin/local-smoke.py` builds the
`baseline` and `baseline-ms` fixtures, so every local campaign exercises the
real reset path once per snapshot. Its direct-D1 sweeps (delegations,
deactivated users, polls) take the local sentinel there and nothing else; a
deployed D1 id under the local target, or the sentinel on a live target, is
refused.

```bash
# Same SCHEDULER_URL / SCHEDULER_BEARER / EXPECTED_TEST_ACCOUNT as above.

# Preview without mutating:
bin/reset-smoke-env.py --dry-run

# Default: delete every event in [today, today + 1yr), then reseed:
bin/reset-smoke-env.py

# Seed week 1 on a specific Monday:
bin/reset-smoke-env.py --starting-monday 2026-06-01
```

By default it only clears the next year (one `DELETE` per event). Pass
`--clear-all` to instead wipe the **entire** primary calendar before reseeding:
an all-time (`2000`–`2100`) list + per-event `DELETE`. It deletes **all** events
for all time (past, and beyond the 1-year window), and works on the primary
calendar only. (It can't use the one-shot `calendars.clear` API — the scheduler's
Google token carries only the `calendar.events` scope, and `calendars.clear`
requires the broader `calendar` scope, so a wide list+delete achieves the same
intent.) Use it when you want a guaranteed-clean slate and don't care about
history on the sandbox account.

```bash
bin/reset-smoke-env.py --clear-all
```

### Templates support `pinned_tz`

`POST /v1/templates` accepts an optional `pinned_tz` field (IANA zone, e.g.
`"America/New_York"`). If absent, `pinned_time` is interpreted in the
owner's effective tz (`home_tz`, else `SCHEDULER_TZ`; §Q), so it follows the
user when they change zone. Per-template zone is what the
harness uses to verify a "weekly NYC team sync at 09:00 ET" template lands at
the right wall-clock time on both sides of DST.

## E. Webhook async resolve & channel hygiene

### How the Durable Object path works

When Google delivers a calendar push notification to `/webhook`, the worker hands
off to the `ResolveCoordinator` Durable Object (DO) for the affected account.
The DO debounces rapid edits with a **fixed 10-second alarm window**: on the
first delivery it arms an alarm ~10 seconds out, and subsequent deliveries during
that window are coalesced — they do NOT push the alarm back (worst-case latency
stays bounded). While the alarm is pending, the webhook handler returns
`200 {"queued":true}` fast — the resolve itself runs in the DO alarm handler,
entirely off the request path. This means a burst of calendar edits results in a
single resolve pass, not one per event. (If an edit arrives while a resolve is
running, the DO arms a fresh alarm afterward so that change is not lost.)

**Which week gets resolved.** The resolve does NOT re-plan a fixed forward
window. Each changed (human, non-scheduler-owned) event is bucketed into the
**local calendar week it falls in** — Monday 00:00 to the next Monday 00:00 in
the subject's effective tz (see `localWeekWindow`, §Q). The replan re-resolves exactly that week
(or each distinct week, if a debounced burst spans more than one), so an edit
weeks ahead re-plans the week it touches — not an empty near-term window. The
Monday cron uses the same local-Monday anchoring for the week it fires in. A
deleted event carries no time and so does not trigger a replan (unchanged
behaviour). If a changed week's plan is identical to what's already on the
calendar, that week is a no-op (no email) — `resolve_coordinator_fired` still logs.

**How far a full resync looks.** Normally the replan reads only the changes
since the stored sync token, wherever they fall. When the provider has
invalidated that token (`dbg_webhook_fetch path: "full_resync"`), or there is
none yet (`"full_notoken"`), it instead reads a window from now to the later of
now + 7 days and the latest window end among the subject's **live** plans: pending
and unexpired, or committed (accepted), with a window that hasn't ended. The end is
capped at now + 56 days and logged as `detectEnd`. So a change in any week Optical
holds a plan for is still seen, and that week replanned, after the token is lost
(delegation-smoke P37, dev 2026-11-03: a delegate's access-role change invalidated
the token, and a week-2 move went unseen under the old fixed 7-day window). A full
fetch can't tell what changed, so it reports every event in its range. It therefore
replans each week those events fall in that starts before now + 7 days (as before),
plus any later week a live plan covers. A later week with no live plan is skipped
even when the fetch read it (`dbg_webhook_unplanned_weeks_skipped`), so a gap week
between two planned weeks never gets a proposal nobody asked for. That week, and
anything past the cap, is planned fresh when the Monday cron reaches it. If every
change falls in skipped weeks, the result is `no_changes` and the new token is
still stored.

> Note: anchoring to the *local* Monday matters. A 09:00 Monday-AEST chunk is
> 23:00Z the prior Sunday; a UTC-Monday window would wrongly exclude it. Weeks
> are committed at local Monday boundaries, so the resolve window must match.

Two key log events mark the lifecycle:

- `resolve_coordinator_scheduled` — emitted when the DO first sets its alarm
  (i.e. the debounce timer starts).
- `resolve_coordinator_fired` — emitted when the alarm fires and the resolve
  actually runs.

These event names use underscores deliberately (not dots) to avoid Cloudflare
log-forwarding mangling, matching the same convention as `resolve_window_shed`.
Filter for them in Workers Observability or `wrangler tail`. The
`--webhook-check` smoke (below) asserts the resolved plan's **window covers the
triggering event**, which is what catches a resolve firing against the wrong week.

### Daily cleanup: plans and pending actions

The `0 4 * * *` UTC branch (`CLEANUP_CRON`) also cleans two tables, in every env:

- **Proposed plans** (`worker/src/cron/cleanup-proposed-plans.ts`). It deletes expired,
  never-committed plans (`expires_at` is 72 h after the resolve). Accepting a plan
  already scrubs it: the commit-mark UPDATE (`worker/src/planning/proposed-plans.ts`) sets
  `render_snapshot` to NULL and removes `body.warnings`. Both hold other people's text
  (event titles, invite titles, `"<event.summary>: <code>"` warnings) and nothing reads
  them once a plan is committed. The daily run is the backfill: it scrubs the same two
  fields from any committed row that still has them (rows committed before that build,
  and a snapshot the webhook or Monday-cron `attachRenderSnapshot` re-attached to a
  committed row). `body.schedule`, `body.dropped` and `window` stay, since they are the
  churn and drop baselines. The run is idempotent and logs
  `plans_cleanup {deleted, scrubbed}`.
- **Pending actions** (`pruneExpiredPendingActions`, `worker/src/db/pending-actions.ts`).
  It blanks the payload and summary of every expired agent-confirm row and deletes rows 7
  days past expiry, so an idle deployment doesn't keep request payloads. It runs under
  `waitUntil`, is not membership-gated (like the retention sweep), and logs
  `pending_actions_pruned {deleted, blanked}`; a failure logs `pending-actions sweep failed`.

`GET /v1/schedule` and `GET /v1/plans/{hash}` also strip `body.warnings` on read, for
pending and committed rows alike. The field was never in the response schema; it only
leaked through the body spread. Warnings are still returned by `POST /v1/resolve`.

### Automatic channel renewal

Google push channels expire after **~7 days, silently** — no error is delivered,
pushes just stop, and webhook replans go dark (this is exactly what happened on
2026-06-10/11 in dev and prod). The daily cleanup cron (`0 4 * * *` UTC) now runs
a renewal sweep (`cron/renew-subscriptions.ts`): for every `calendar_sync` row
that has a `channel_id`, it calls `ensureSubscription`, which re-subscribes when
`channel_expires_at` is within **48 hours** (and is a cheap no-op otherwise). The
48h threshold against a 24h cadence means two consecutive cron failures are
needed before a channel can lapse.

**First channels.** A user gets their first channel at sign-in: once
`/auth/callback` has stored the grant, narrowed the client's scopes and written
the authorization code (the sign-in has succeeded), it runs `ensureSubscription`
for that subject on their provider, in `waitUntil` so the redirect never waits
on it. It is best-effort and logs one line, `sign_in_subscribe {provider,
subscribed}` or `sign_in_subscribe_failed {provider, error}` (no subject in
either; `error` is redacted and capped as described below). A refused sign-in
(not invited, partial grant, account bound, `invalid_scope`, `server_error`)
never subscribes. A client asking for a scope outside its `allowed_scopes` is
refused with `invalid_scope` before the IdP exchange, so nothing is stored for
it either (no grant, no `users` row) and the create pass below has nothing to
subscribe. A repeat sign-in with a fresh channel is a single D1 read. The same sweep is the backstop:
after renewing, it **creates** a channel for every active user (`users.is_active
= 1`) who holds a stored grant (`identity_tokens`) but has no channel — no
`calendar_sync` row, or one with a NULL `channel_id` (sync-token only, or nulled
by a provider switch). So a failed sign-in subscribe self-heals within a day.
Delisted users are skipped in both passes (`delisted_skip
{path:"subscription_renewal"}`), and a grant whose provider is switched off (the
Microsoft kill switch) is skipped in the create pass rather than counted as a
failure. `subscribeWebhook` (`POST /v1/webhook/subscribe`) still works, and
is idempotent.

Each sweep logs a `subscription_renewal` summary (`{checked, renewed, created,
create_failed, failed}`; `checked` counts both passes, `failed` is renew failures
only, `create_failed` create failures) plus a `subscription-renewal failed` or
`subscription-create failed` line per failing owner; filter for these in Workers
Observability to confirm the sweep is running. A grant holder who revoked
Optical's access at Google but was never offboarded shows up as a daily
`subscription-create failed` (and `create_failed` ≥ 1): offboard them.

The per-owner lines are `{subject, error}`, but `subject` is never the address:
it is a keyed pseudonym, `subj:` + hex HMAC-SHA256 of `log-pseudonym:<subject>`
under the deployment's hashing key (`HASHING_KEY`, or `TOKEN_HASH_PEPPER` when
that is unset; `worker/src/util/log-redact.ts`). It is stable, so one owner's
lines group together, and distinct from the `deleted:` audit pseudonym (a
different label). `error` is the error text with every occurrence of the
subject (any case) replaced by the same pseudonym and every whitespace run
collapsed to one space (so a pretty-printed provider JSON body keeps its
reason), capped at 200 characters; `sign_in_subscribe_failed`'s `error` is
redacted the same way. To find a known user's lines, recompute it for the subject exactly
as stored in `users.subject`, with the key from your secret store. Read the key
with `read -rs` and pass it through the environment, never on a command line:

```bash
read -rs KEY; export KEY
python3 -c 'import hashlib, hmac, os, sys; print("subj:" + hmac.new(os.environ["KEY"].encode(), ("log-pseudonym:" + sys.argv[1]).encode(), hashlib.sha256).hexdigest())' 'user@example.com'
unset KEY
```

A deployment with no hashing key logs `subj:unavailable`.

**Before deploying the create pass to an existing deployment.** The first daily
sweep after the deploy creates a push channel for **every** active grant holder
who has none, not only new sign-ins. A channel on a calendar that is also
connected to another deployment makes this one replan on that calendar's
changes (§I, "Still: connect one calendar to one deployment"). So before
deploying, list that deployment's active grant holders with no channel (the
same query as `listGrantHoldersWithoutChannel` in
`worker/src/db/calendar-sync.ts`):

```bash
op run --env-file=../.env -- npx wrangler d1 execute DB --env <env> --remote --command \
  "SELECT it.account_email, it.provider FROM identity_tokens it
   JOIN users u ON u.subject = it.account_email AND u.is_active = 1
   LEFT JOIN calendar_sync cs ON cs.owner_subject = it.account_email AND cs.calendar_id = 'primary'
   WHERE cs.channel_id IS NULL ORDER BY it.account_email"
```

Pass the same `--env` as that deployment's other wrangler commands (none for
the top-level deployment). Offboard (`bin/optical-admin.py offboard`) any
listed account whose calendar is connected to another deployment, then deploy.

Two writers can race to create or rotate the same owner's channel (a sign-in
against the sweep, two quick sign-ins). `ensureSubscription` writes the new
channel compare-and-set on the `channel_id` it read, so only the first write
lands; the loser stops the channel it just made and logs `ensureSubscription:
lost a concurrent write, stopping own channel {channelId}`. Seeing it
occasionally is expected. A write for a subject with no stored grant (no
`identity_tokens` row) is refused the same way and logs the same line. That
covers an account offboarded while a sign-in subscribe or a sweep pass was in
flight (any deployment with `RETENTION_DAYS` set runs the retention offboard
in the same daily cron as renewal), so no
`calendar_sync` row comes back for a gone subject. The sync-token saves after
a replan or resolve are guarded the same way: with no row, no stored grant and
no active delegation of an active account they write nothing and log
`sync_token_save_skipped {owner, path}` (Plan 4 cutover §4). A Microsoft
in-place renew that finds its channel no longer stored (offboarded, or replaced by a
concurrent rotation) writes nothing and logs `ensureSubscription: renewed
channel no longer stored, stopping it {channelId}`. Either way the orphaned
channel is stopped best-effort. If the stop fails, the channel simply expires.
Until then, its pushes get `404 unknown_channel` on Google, while the
Microsoft webhook answers `202` and drops them. One gap remains: a channel
write that lands after an offboard stopped the old channel, but before its
batch delete, leaves the new channel live until it expires (the row itself is
still deleted).

Dev runs the same daily cleanup/renewal cron (its only cron — Monday resolves
stay manual there). For an immediate out-of-band renewal in either env, use the
bearer-gated fan-out endpoint:

```bash
curl -X POST https://<subdomain>.<zone>/admin/renew-subscriptions \
  -H "authorization: Bearer $SCHEDULER_BEARER"
```

Expect `200 {"ok":true,"checked":N,"renewed":M,"created":C,"create_failed":0,"failed":0}`
(HTTP 500 with the same shape if any renewal failed). Create failures alone stay
`200` with `ok:true` and show only in `create_failed`, so one dead grant never
fails the sweep (or `bin/multiuser-smoke.py` M8). Unlike `/v1/webhook/subscribe`
this is not caller-scoped — one call renews every subscribed owner and creates
every missing channel.

**Cookie-free alternative** (no Access JWT needed — only the wrangler API
token): a remote preview session runs the real cron dispatch against the real
remote bindings (live D1 + deployed secrets), so the sweep executes for real:

```bash
cd worker
op run --env-file=../.env -- npx wrangler dev --env dev --remote --test-scheduled
# in another shell (drop --env dev and use the prod worker for prod):
curl "http://localhost:8787/__scheduled?cron=0+4+*+*+*"
```

This fires the whole `0 4 * * *` branch (plan cleanup and scrub, pending-action prune,
retention sweep, renewal),
all idempotent. A `stopChannel failed … stopChannelCallerNotOwner` warning is
expected best-effort noise when rotating a channel created by a different
session; the renewal itself still succeeds. Confirm via the
`subscription_renewal` summary line and a ~7-days-out `channel_expires_at`.
Google sends an initial `resourceState=sync` push to the new channel — seeing
that `POST /v1/webhook/google-calendar` return 200 in Workers Observability
proves end-to-end delivery. That needs invocation logs, which only the smoke
deployments keep. On prod and trial, edit an event on the account's calendar instead and
look for the `resolve_coordinator_scheduled` console line that the push
triggers.

### Clearing a stale push channel

A push channel becomes stale if the Google subscription lapsed and
`/v1/webhook/subscribe` was called again without stopping the old one first.
To clear a stale channel immediately without waiting for Google's 7-day expiry:

```bash
curl -X POST "https://<subdomain>.<zone>/admin/stop-channel?channel_id=<channel_id>" \
  -H "authorization: Bearer $SCHEDULER_BEARER"
```

Only `channel_id` is required; it is stored in the `calendar_sync` row —
retrieve it via the Cloudflare D1 console or `wrangler d1 execute`. When
`resource_id` is omitted the route falls back to the row's stored
`channel_resource_id`, which is correct for both providers: Google rows store
the real resource id, and Microsoft rows store `""` because Graph
subscriptions have no resourceId concept (the Microsoft provider ignores the
argument). Pass `resource_id=<...>` explicitly only to override the stored
value (e.g. a Google channel whose row was already deleted-and-recreated).
This endpoint requires a bearer token with the `admin` scope.

After stopping the stale channel, re-subscribe:

```bash
curl -X POST https://<subdomain>.<zone>/v1/webhook/subscribe \
  -H "authorization: Bearer $SCHEDULER_BEARER"
```

### Accept-exact-hash behaviour

The "Accept this plan" capability link commits **exactly the plan hash in the
path** (owner-scoped) — it never silently substitutes a different plan for the
same week, even a newer one. See "Pending plans are per-week (week-scoped
supersede)" below for what happens when a second replan supersedes that hash
before the user clicks Accept.

**One commit at a time per plan (commit claim, migration 0047).** Every commit
of a plan, through `POST /v1/commit` or `POST /v1/plans/{hash}/accept`
(capability or bearer), first claims it: `commitPlan`
(`worker/src/planning/commit.ts`) writes a random claim id and the time into
`proposed_plans.commit_claim` / `commit_claimed_at`, only on an uncommitted plan
with no live claim, and does so before its first calendar read. Of two
concurrent commits (a double-click on the accept page, or an agent's `commit`
racing the user's emailed link), only the claimer reads and writes the
calendar. The other answers **409 `commit_in_progress`** having written
nothing: JSON for bearer calls and `Accept: application/json`, and a 409
"Already being applied" notice page for the browser form. The exception is a
commit that outlived its own claim (below) or whose plan was replaced
mid-commit: it may already have written calendar events and task updates
before answering 409, and a retry reconciles them. The commit-mark requires the
caller's own claim (`committed_at IS NULL AND commit_claim = ?`) and clears
both columns in the same batch as the task updates. A commit that throws (a
calendar API error mid-reconcile) or marks nothing releases its claim, so an
immediate retry converges as before (X3). Once the first commit lands, a retry
gets the usual idempotent 200.

The claim is a lease, `COMMIT_CLAIM_LEASE_MS` = 120 s
(`worker/src/planning/proposed-plans.ts`). A worker killed mid-commit (CPU
limit, eviction) can't release, so its plan answers 409 to re-clicks for up to
120 s, after which the next commit takes the claim over. A commit slower than
the lease can overlap the one that took it over. Both may then write events,
but only the current holder can mark the plan, and the superseded one answers
409 having marked nothing. The lease is far above the observed commit time.

Both routes hand the commit to `waitUntil` (`keepCommitAlive`), so a client
that disconnects mid-commit (a closed tab, a dropped agent connection)
doesn't cancel it: it runs on for up to 30 s after the disconnect and then
releases or marks as usual. Past that it is cancelled like a killed worker
and holds the claim for up to the 120 s lease.

To see a stuck claim:

```sql
SELECT plan_hash, commit_claim, commit_claimed_at FROM proposed_plans
 WHERE commit_claim IS NOT NULL AND committed_at IS NULL;
```

0047 is load-bearing: commit reads and writes both columns, so deploying
ahead of it fails every commit.

### Async webhook smoke check

To verify the full async path **including the diff/email render** (Google push →
webhook → DO debounce → resolve → diff → `render_snapshot` + email), run:

```bash
op run -- uv run bin/regression-smoke.py --webhook-check > /tmp/webhook-check.log 2>&1
```

The check is **self-contained**: it picks a blank week, seeds its own pending
tasks there, resolves once to establish a baseline plan (no `render_snapshot` —
`/v1/resolve` does not render), then creates a **conflicting calendar event** so
Google delivers a webhook. The debounced replan re-resolves that week, schedules
the tasks (a non-empty diff vs the empty-calendar baseline), persists
`render_snapshot`, and sends the email. It polls
`GET /admin/latest-plan?covers=<event-instant>` — which deterministically returns
the plan for the **week containing the event**, immune to unrelated background
resolves becoming "latest" — until that plan carries a `render_snapshot`, then
validates the model. A non-null snapshot is the proof the diff/email path ran; an
**empty** week would yield a `no_diff` plan with no snapshot and **no email**, so
the snapshot is the test. Allow up to ~120 s (Google delivery + ~10 s debounce +
resolve). Success prints `webhook-check OK: replanned plan <hash> … with a
render_snapshot`. It fails when `POST /v1/webhook/subscribe` answers
`subscribed: false`, when the snapshot is missing or has no `days`, and when
no diff entry is one of its seeded tasks.

It cleans up **only its own** artifacts via targeted deletes (the seeded tasks
by id, the event, and the baseline + replanned plan hashes via
`DELETE /v1/plans/<hash>`) — no blanket table clears. Each delete must answer
2xx or 404, and the teardown then re-lists `/v1/tasks` for any
`[regsmoke-webhook]` task left behind; a miss prints
`webhook-check cleanup: could not …` naming what was left and the mode exits 1,
even when the check itself passed.

As with all harness runs: redirect output to a file (unsat_core dumps overflow
terminal buffers), and inject secrets via `op run --` rather than hardcoding
them. The same env vars as the full ladder are required
(`SCHEDULER_URL`, `SCHEDULER_BEARER`, `SCHEDULER_REFRESH_TOKEN`,
`D1_DATABASE_ID`, `EXPECTED_TEST_ACCOUNT`).

### Replan email visual and accept confirm page

**Before → after calendar visual (facts only).** Replan emails contain a
before→after agenda view rendered by `worker/src/diff/render-diff-calendar.ts`
(`renderDiffCalendarHtml` / `renderDiffPlaintext`). The visual is built from a
pure `ReplanEmailModel` (`worker/src/diff/email-model.ts`,
`buildReplanEmailModel`) that contains **facts only** — the diff, prior
scheduler events, the proposed schedule, external calendar events, and dropped
tasks — grouped by local calendar day. It carries no inferred solver reasoning.
Entry roles: `moved-from`, `moved-to`, `added`, `removed`, `existing`,
`new-clash`. On the webhook path, the triggering invite is classified
`new-clash` (via `triggerEventIds`). The same rendering fragment is reused by
both the email and the web accept page.

**Provider → `DiffEmailRenderer` seam.** `NotificationProvider` now takes the
pure model plus `{acceptUrl, planHash}`:

```ts
sendReplanNotification(to: string, model: ReplanEmailModel, opts: RenderOpts): Promise<void>
```

`GmailNotificationProvider` owns a `DiffEmailRenderer` (defaults to
`GmailDiffRenderer`, `worker/src/diff/gmail-diff-renderer.ts`) that wraps the
shared fragment in an email-doc shell, adds the Accept CTA, and computes the
subject line. The `DiffEmailRenderer` interface (`worker/src/diff/diff-email-renderer.ts`)
is the extension point for a future Outlook renderer: swap in a different
implementation without touching the email model or notification provider.

**`render_snapshot` stored outside `body`.** Migration
`worker/migrations/0012_proposed_plan_render_snapshot.sql` adds a
`render_snapshot TEXT` column to `proposed_plans`. After building the model,
both the webhook path and the Monday-cron path call `attachRenderSnapshot` to
persist the `ReplanEmailModel` JSON in this column. Because it is separate from
`body`, the `computePlanHash(body)` function — the plan identity — is
**unaffected**: presentation changes never alter the plan hash. The snapshot lives only
while the plan is pending: accepting the plan sets it to NULL, and the daily cleanup
scrubs any that survive ("Daily cleanup: plans and pending actions" above).

**Styled accept confirm page.** `GET /v1/plans/:plan_hash/accept?t=<cap>`
renders a styled HTML confirm page (`worker/src/web/accept-page.ts`,
`renderConfirmPage`) with a per-week selector (`weekTabs`) across every pending
plan for the subject. It preselects the week the token identifies: `?ws=`/`&we=`
query params → the capability token's `window` claim → the emailed hash's own
window → newest (only when the request expresses no window at all). If the
plan for the selected week differs from the plan that was current when the
token was minted (`plan.plan_hash !== claims.planHash`), a **staleness banner**
is shown: "Your calendar changed after that email was sent — this is the
up-to-date plan for this week." If the emailed week has nothing pending, the
page says so explicitly — "Plan already accepted" (the row's `committed_at` is
set) or "That week is up to date" (superseded by a later no-diff resolve) —
rather than silently switching to a different week. The form POSTs `t` (and the
selected week's `plan_hash` in the path) to that week's accept URL.

**Accept-superseded pending plans are filtered out (2026-08-12).** A pending
plan is dropped from the week tabs, the confirm page, and the "other weeks"
list whenever its `created_at` predates that same local calendar week's latest
`committed_at` — its diff was computed against pre-accept state (a resolve
racing an accept on another surface, e.g. MCP or another browser tab), so
offering it back would invite re-applying an outdated proposal. The affected
week instead renders the "Plan already accepted" notice. A pending plan created
*after* the week's last accept is a fresh re-resolve and still shows normally.
See `withoutAcceptSuperseded` / `latestAcceptByWeek` in
`worker/src/planning/accept.ts`.

**Content negotiation on `POST /v1/plans/:plan_hash/accept`.** A browser form
submit (capability token in form body, `Content-Type:
application/x-www-form-urlencoded`) returns a styled HTML result page
(accepted / superseded / caught-up / error). Bearer-token callers and callers
that send `Accept: application/json` always receive the JSON contract:
`{"ok":true}` (200, idempotent on an already-committed hash), `{"error":
"plan_superseded", "latest_plan_hash"?: string}` (409 — the path hash was
superseded by a newer resolve for that week; `latest_plan_hash` is present only
when the week is identifiable via `ws`/`we` or the token's window claim and
still has a pending plan), `{"error":"invalid_token"}` (401), or `{"error":
"plan_expired"}` (410). The HTML flow degrades a 409 with no identifiable
replacement to a friendly 200 "you're all caught up" page rather than a bare
error — the JSON caller still gets the 409. The admin `POST /admin/replan-now`
response includes the structured `model` (the `ReplanEmailModel`) for any
`replanned` result — whether dry-run or actually sent — so an admin can inspect
what was, or would be, sent.

**Pending plans are per-week (week-scoped supersede).** `proposed_plans`
carries `window_start`/`window_end` (migration 0027). Plan identity for
supersede, accept-page grouping, tab labels, and link-window matching is the
**local calendar week** — the [Mon 00:00, next Mon) week in the subject's
effective tz (§Q) containing `window_start` (`localWeekWindow`) — NOT the exact (start,end) pair.
A mid-week replan legitimately narrows `window_start` to "now" (the solver must
not place into the past), so the same week can carry differently-anchored
windows; exact-pair identity left the Monday-anchored sibling pending and the
accept page showed the same week twice ("Week of Mon 27 July" and "Week of Wed
29 July", 2026-07-30 incident). Every resolve, right after inserting its plan,
hard-deletes all OTHER pending plans for the same (subject, week) — so at most
one pending plan exists per week. A window spanning several weeks buckets by
its start week only. Committed rows are never touched. A no-diff resolve still
supersedes first, then deletes its own row: an empty diff means the calendar
already matches baseline, so the week ends with zero pending plans (intended).

The accept page (`GET /v1/plans/{hash}/accept?t=…`) lists ALL pending weeks as
selector tabs — one per calendar week, labelled "Week of <Monday>", newest plan
winning within a week — and preselects the week the email was about:
`?ws=`/`&we=` params → the capability token's `window` claim → the emailed
hash's window → newest. The `ws` value is matched by its calendar week, so a
Monday-anchored link still finds a mid-week-anchored replacement plan. If the
emailed week has nothing pending it says so ("already accepted" vs "no longer
needed") rather than silently showing another week. The accepted page's "you
also have proposed changes" list likewise excludes any leftover sibling window
of the week just accepted.

`POST /v1/plans/{plan_hash}/accept` commits EXACTLY the hash in the path
(owner-scoped). If that hash was superseded meanwhile, nothing is committed:
JSON gets 409 `plan_superseded` (+ `latest_plan_hash` when the week is
identifiable and has a current plan); the HTML form flow re-renders the new
plan with a banner for re-confirmation. This replaced the old "path is
informational, commit latest for subject" behaviour — API clients must accept
the hash they fetched.

**Smoke asserts the model, not the confirm-page HTML.** The `--webhook-check`
smoke asserts the rendering pipeline ran by reading `render_snapshot` from
`GET /admin/latest-plan` and checking the persisted `ReplanEmailModel` is
well-formed: `days` present, entries carry resolved titles, `trigger.kind ==
"webhook"`, and at least one diff role present. It does **not** fetch or render
the confirm-page HTML — it cannot forge a capability token — so the assertion
is model-level only, via the admin endpoint.

**Empty diff — no email sent.** When a resolve produces an empty diff (the proposed plan matches what's already on the calendar), both the webhook path and the Monday-cron path short-circuit and send **no** email — there is currently no "weekly plan unchanged" notification. Note that the renderer does support an empty/"No changes this week" visual (and the `GmailDiffRenderer` produces an "unchanged" subject) as a latent capability if that path is enabled in future.

**Dropped tasks don't, on their own, defeat the no-op gate (2026-07-07 fix).** The diff's emptiness (`computePlanDiff.isEmpty`) counts moves/adds/removes plus only **newly** dropped tasks — a task dropped now but *not* dropped in the **last accepted plan for that calendar week**. A persistently-unfittable task (e.g. a recurring "Lunch" that never fits, `drop_was_cheaper_than_alternatives`) that was already dropped in the last accepted plan and is still dropped is **not** a change, so an unrelated calendar edit no longer re-emails an identical BEFORE/AFTER plan. A drop that genuinely matters — a previously *scheduled* task now dropped — still fires the email because it surfaces as a `removed` calendar event through the normal path. The drop baseline comes from `getCommittedDroppedForWeek` (the newest committed plan whose window falls in the same local calendar week — week identity, not the exact window pair, for the same reason as week-scoped supersede: a mid-week replan narrows `window_start` to "now" and would otherwise miss the Mon-anchored committed baseline and re-email the week's old drops); when the user has never accepted a plan for that week, every drop is treated as new (it emails). The full dropped list is still shown in the email's "Couldn't fit this week" section when the email *does* fire.

## F. Window-relative task shedding

A `/v1/resolve` only considers tasks that *belong* to the window it resolves.
A task is **shed** (excluded from the solver input for that resolve) when:

- its **positional anchor** falls outside the window — the anchor is the first
  of `pinned_at`, then the system-owned `scheduled_for` stamp (set at commit to
  the earliest committed chunk start), then, **only for recurring occurrences**
  (`template_id` set), `earliest_start`; or
- it has **no** positional anchor but a `deadline.at` strictly before the
  window start (overdue, soft or hard); or
- it has **no** positional anchor, **no** `deadline.at` at all, and the window
  has not started yet (`windowStart > now`) — pure backlog does not
  automatically populate a future week. It is kept only if its `earliest_start`
  floor is at/after the window start, an explicit claim on that week (a
  deadline at/after the window start also keeps it — work-ahead — since that
  case fails the "no deadline at all" test above). Added 2026-08-12 after a
  webhook replan of a week four weeks out (triggered by a new invite landing
  there) captured the unanchored backlog task "Gym"; accepting that plan
  stamped `scheduled_for` into the future week, which then excluded the task
  from every current-week resolve (silently exported to mid-September — an
  older task had been ratcheted to October the same way). See
  `taskBelongsInWindow` in `worker/src/planning/task-window.ts`.

Shedding is stateless and read-time: it never changes a task's status and never
deletes anything. Shed tasks still appear in `GET /v1/tasks`. To pull a slipped
task into a current or future week, **PATCH any timing field** (e.g. set
`earliest_start` to the target week) — that clears the placement stamp so the
task re-enters the backlog. Each resolve emits exactly one `console.info`
entry — message `resolve_window_shed` with a structured payload
`{ window_start, excluded_past, excluded_future, excluded_unclaimed, kept }` —
visible via `wrangler tail` or Workers observability. The four counts sum to the
tasks considered (`taskWindowVerdict` in `worker/src/planning/task-window.ts`):

- `excluded_past`: the task's anchor is before the window, or it has no anchor
  and a deadline before the window (overdue).
- `excluded_future`: an `earliest_start` floor at or after the window end, or an
  anchor at or after it.
- `excluded_unclaimed`: live backlog (no anchor, no deadline) that a
  not-yet-started week doesn't capture (the 2026-08-12 rule above). It is
  neither past nor future; it belongs to the running week.
- `kept`: the tasks that passed the window filter in the logged load (with
  owned meetings on, the reload after the meeting sync, so newly imported
  meeting rows are included). It isn't the exact solved-task count: a meeting
  row the sync cancels and tasks revived by chunk reconciliation aren't
  reflected.

A multi-week webhook replan resolves each affected week, so it emits one line
per week, told apart by `window_start` (ISO). Before 2026-10-16 `excluded_past`
counted all three exclusion reasons (so a future-week resolve reported nearly
the whole backlog as "past"), the line had no `window_start`, and a resolve with
owned meetings on emitted two lines (one per task load).
Grep for the `resolve_window_shed` message (non-dotted so Cloudflare logfwd does not
mangle the fingerprint); the counts live in the payload, not concatenated into the
message string.

`scheduled_for` is system-owned: it is never accepted on create/patch and never
echoed in the task schema. It has exactly four writers: commit stamps it for
every task in the committed schedule, commit clears it (status → 'pending') for
every task in the plan's dropped list, a PATCH touching any timing field
(pinned_at, earliest_start, preferred_windows, deadline) clears it, and the
webhook's manual-move write-back re-stamps it (with `updated_at`) to the
hand-dragged position.

When you drag a scheduler block to a new time, the assistant treats the new
position as authoritative and keeps it there:

- The committed plan the chunk belongs to is updated so the next replan does
  not try to move it back — this works even if you have already committed a
  later week.
- If you drag a block earlier than its "don't start before" time, that floor is
  lowered to the new position (it is not discarded — the task simply won't drift
  earlier than where you put it).
- If the block was pinned, the pin moves with it.

Dragging a block whose task you have already marked done leaves the task done;
only the plan record catches up to the calendar.

## G. Solver configuration

### Soft preferred-window weights

`config_weights` carries two weights controlling how soft `preferred_windows`
bias placement:

- `preferred_day_miss` (default 40) — penalty per day-of-week a chunk lands
  off the nearest preferred day.
- `preferred_time_miss_per_15min` (default 5) — penalty per 15 minutes the
  chunk falls outside the window's `[start, end)`.

These two, and the other four global soft weights, plus every context's fit
curve and caps/penalties, are now per-user customisable — see §N for the
read/write API, precedence rules, and snapshot semantics. The defaults named
here are the instance `'__default__'` values a user tracks until they
customise.

Business hours is a **hard** placement floor: a task with only soft windows is
confined to business hours (it lands in-hours or drops — never out of hours).
Only a pin or a **hard** preferred window opts a task out of business hours.
A soft-window miss never causes a drop (it is a pass-2 placement bias only).

### Solver call resilience and container logs

The solver runs as a Cloudflare **container Durable Object** (`weekly-scheduling-solver`,
`SolverContainer`, port 8080). `solver/cf-worker.ts` routes every `/solve` to a
single container via `getContainer(env.SOLVER_CONTAINER)` (no name = one shared
instance, so `max_instances` does not fan out), and the container idle-stops after
`sleepAfter`. The solver has **no public route** (`workers_dev = false` in
`solver/wrangler.toml`): `cf-worker.ts` forwards every request to the container
with no auth, so the default `*.workers.dev` URL would let anyone occupy the
solver. The scheduling worker reaches it via the `SOLVER` service binding, which
needs no route. For ad-hoc `/solve` testing run the solver locally
(`uv run uvicorn solver.server:app`) or go through the dev worker. A cold/restarting container can be briefly unready (~30s boot), and a
request landing in that window would otherwise hang until the caller's read timeout.

The worker therefore bounds each solve: `runResolve` wraps `env.SOLVER.fetch` with a
per-attempt `AbortController` timeout (`SOLVER_TIMEOUT_MS`, default 45s, overridable
via the `SOLVER_TIMEOUT_MS` var) and retries once (`SOLVER_MAX_ATTEMPTS`). `/solve`
is a pure function, so retries are safe. A **2xx/4xx** response
(including 422 unsat) is definitive and returned immediately; a **5xx** means
the container is unready (cold boot / restart) or crashed mid-request, so the
worker retries it (up to `SOLVER_MAX_ATTEMPTS`) and only surfaces the final 5xx.
If a 5xx persists across all attempts, `runResolve` returns `solver_error` with
that status → the route answers **502**. If every attempt instead *times out*
(no HTTP response at all), `runResolve` returns `solver_error` **504**. Either
way the client gets a clean, retriable failure instead of a hang. The smoke
harness `read` timeout (120s) is set above the worker's worst-case 2-attempt
budget so a 502/504 surfaces rather than a client-side `ReadTimeout`.

**Solver timing observability.** Three permanent log events (JSON embedded in
the message text — the log pipeline drops structured `console.*` arguments, see
`worker/src/log.ts`) cover the full solve path:

- `solver_fetch` (worker, one line **per attempt**): `{attempt, ms, status |
  error, solver_uptime_ms}`. `ms` is that attempt's wall time; `error` appears
  instead of `status` when the attempt aborted (timeout) or failed transport.
  `solver_uptime_ms` echoes the container's `X-Solver-Uptime-Ms` response header
  (process age at request receipt): a **small value means the request paid a
  cold start**, so cold vs warm latency separates without container-side hooks.
- `solver_diagnostics` (worker, on each successful solve):
  `{pass1_wall_seconds, pass2_wall_seconds, status, round_trip_ms, trigger,
  attempts, solver_uptime_ms, engine, n_tasks, n_chunks, n_external,
  n_dropped}`. `engine` is `"container"` or `"worker"` — which solver
  produced the **served** answer (§P). On an engine-served line `attempts`
  and `solver_uptime_ms` are `null` (there was no HTTP call), `round_trip_ms`
  is the engine's own wall, and two extra fields may appear — `bound_gap` and
  `nodes`; the container emits neither.
  `round_trip_ms` is worker-side wall time across all attempts up to response
  headers; `trigger` is who initiated the solve (`api` = `/v1/resolve`,
  `webhook` = calendar-change replan, `cron` = Monday resolve), `attempts`
  how many `solver_fetch` attempts it took, and the `n_*` fields the size of
  the problem actually sent (tasks/chunks after completed chunks and frozen
  meetings are stripped, busy blocks, and tasks the solver dropped); the pass fields are the solver's own two-pass split — pass 1 finds
  the candidate schedule, pass 2 proves optimality. `status: "OPTIMAL"` means
  the proof completed; `"FEASIBLE"` means pass 2 was **abandoned** by the
  stall/time limit (`SOLVER_STALL_LIMIT_S`, default 5s of no improvement, or
  the 20s hard cap); `"PASS1_FALLBACK"` means pass 2 failed and the pass-1
  candidate was returned.
- `solve_timing` (container, one line per `/solve`): `{outcome: "ok"|"unsat",
  total_ms, pass1_wall_seconds?, pass2_wall_seconds?, status?}` — the
  server-side total (JSON parse + validation + solve), so `round_trip_ms −
  total_ms` ≈ transport + container-boot overhead. The unsat path carries only
  `outcome` + `total_ms` (no pass diagnostics exist for it).

Filter any of these names in Workers Observability or `wrangler tail` (worker
events on `weekly-scheduling-assistant`, `solve_timing` on
`weekly-scheduling-solver`).

**`solver_calls` table (migration 0038).** Logs expire after 7 days, so
`runResolve` also persists one row per solve it gets an HTTP answer for —
success *and* 422 (`status='UNSAT'`, pass/`n_dropped` fields NULL) — into
D1 `solver_calls` (`id, at, owner, trigger, window_start, attempts,
http_status, round_trip_ms, solver_uptime_ms, pass1_ms, pass2_ms, status,
n_tasks, n_chunks, n_external, n_dropped, source, engine`), the same fields
as the extended `solver_diagnostics` line plus the owner and window.
`engine` (migration 0039) names who produced the **served** answer —
`'container'` or `'worker'`, NULL on pre-0039 and backfilled rows, read NULL
as `'container'`. See §P. No row is
written when every attempt timed out or failed transport (there is no
status to record; the `solver_fetch` error lines are the only trace). The
insert is best-effort: a failure logs `solver_calls insert failed: …` at
error level and the resolve continues. One resolve normally writes one row.
With `GROUP_COST_MOVES_ENABLED` on (§J "Group-cost moves") it solves each
problem under its own id, so it writes 1 row, 2 when it re-solves for a
group move, and up to 4 (a remembered decision it can't honour, the
unconstrained re-solve, a failed solve 2, the hold problem); in `container`
or `fallback` mode each is its own engine or container round trip, and the
cost scripts count them as calls. The problem capture below happens at solve
time, so only the problems actually solved are captured. `source` is `'live'` for these rows;
`'logs'` is reserved for rows loaded from `bin/solver-usage-backfill.py`
output. Each env's worker writes to its own D1 (prod `scheduler`, dev
`scheduler-dev`, and so on for any other env), so the cross-env demand view
that the cost model needs (§G, "Container usage and cost model") is still
the union of them all — the backfill CSV remains the all-env snapshot until the snapshot
scripts read `solver_calls` from each D1.

**Problem capture (`SOLVER_CAPTURE_PROBLEMS`).** Gated by
`SOLVER_CAPTURE_PROBLEMS` (default unset/"false"); when not "true", zero R2
calls. When on, `runResolve` generates `callId` up front and — **before**
calling the solver, so 422s and solver errors are captured too — puts the
`Problem` JSON to the shared, account-level bucket `optical-solver-capture`
at the flat key `problems/<callId>.json`, then reuses that same `callId` as
the `solver_calls.id` row above, so every capture joins to its recorded
outcome. The stored object is an envelope `{env, call_id, captured_at,
problem}`: `env` comes from a new `DEPLOY_ENV` var set explicitly per env
block (the worker has no other way to know which deployment it is) — a
missing `DEPLOY_ENV` stamps `env: "unknown"` rather than skipping the
capture, and `"unknown"` turning up in a pull is itself the config-drift
alarm. The put is best-effort, same stance as the `solver_calls` insert: a
failure logs `solver_capture put failed: …` and never blocks the resolve.
A deployment whose users haven't opted in to collection gets **no**
`SOLVER_CAPTURE` binding and pins `SOLVER_CAPTURE_PROBLEMS = "false"`
explicitly; the write path needs the flag AND the binding (and tolerates
the binding being absent), so there's no accidental way to turn capture on
there. Orphan case: four ways
a solve can leave no `solver_calls` row to join against — every attempt
timed out or failed transport (no HTTP answer at all), a persistent 5xx
that survives all retries, a non-422 4xx (the `solver_error` branch), or a
2xx whose body fails to parse (throws after the capture, before the
insert) — and each still leaves the capture sitting in the bucket, reachable via
bucket list if ever needed, but out of scope for the puller below.


Pull a corpus with `bin/solver-capture-pull.py --env dev|prod` (date range
args; only envs that capture): reads `solver_calls` from that env's D1
over the range, downloads each `problems/<id>.json` via `npx wrangler r2
object get`, asserts the payload's `env` agrees with the D1 source (a
mismatch aborts that pull before the manifest merge — drift is an alarm
state, not something to paper over), and writes
`analysis/corpus/<env>/<at>-<id>.json` (filename uses the D1 `at`
timestamp, not the envelope's own `captured_at`, which differs by one
solver round-trip — `id` is the join key either way) plus
`analysis/corpus/manifest.csv` (id, at, env, trigger, status, n_tasks,
n_chunks, round_trip_ms). Only the per-env payload subdirectories are
gitignored (problem payloads carry event titles); the manifest itself is
committed — no titles, no owner column — and is the shareable index.

**Container logs** are forwarded to Workers Logs (dashboard log stream + `wrangler
tail`) purely because `solver/wrangler.toml` has `[observability] enabled = true` —
this is *not* a Dockerfile setting (the Dockerfile only needs `PYTHONUNBUFFERED=1`,
already set). The app logs a `solver server ready` line on boot and `shutting down`
on a graceful stop: a stop with **no** shutdown line indicates a hard VM kill
(OOM/segfault/platform), which by nature leaves no application log — the dashboard's
container metrics and the `VMStopped` event are the only signal for that class. If the
container is wedged (repeated `VMStopped`, `Error checking 8080: not listening`),
redeploy the solver (`cd solver && wrangler deploy`) to get a fresh VM.

### Container usage and cost model

The solver container is **one service shared by every env's worker**
(`[[services]] service = "weekly-scheduling-solver"` in every env), so its
uptime — and its bill — is driven by all of them. Cost is memory
allocation × uptime (12 GiB today); vCPU is billed on CPU time actually used,
disk on allocation.
Prices and allowances are encoded in `bin/container-cost.py`.

Scripts (all read-only; need `Workers Observability: Read` and `Account
Analytics: Read` on the deploy token — `infra/create-api-token.sh` has them):

```bash
op run --env-file=.env -- bin/solver-usage-backfill.py   # solver calls -> analysis/solver-calls.csv
op run --env-file=.env -- bin/container-usage.py         # billed usage  -> analysis/container-usage.csv
bin/container-cost.py reconcile analysis/fixtures/reconcile-YYYY-MM.json
bin/container-backtest.py                                # (memory, sleepAfter) grid -> analysis/backtest.csv
bin/container-cost.py quote --memory-gib 1 --hours-per-day 10
```

Run the first two at least weekly: Workers Logs keep 7 days and the
analytics dataset keeps 4w4d, and both scripts merge into the CSVs (which
are committed — they are the all-env durable dataset; the `solver_calls` D1
table (migration 0038, one row per solve, per env's own D1) now accumulates
the same fields live, but `bin/solver-usage-backfill.py` still reads Workers
Logs and the cost/backtest scripts still read the CSVs — see
internal design notes). Each new
invoice gets an `analysis/fixtures/reconcile-YYYY-MM.json` (quantities from
the PDF's Container lines) and `bin/test_container_cost.py` asserts the
usage pull reconciles to it within 5 %.

Gotchas: the telemetry `events` view silently truncates multi-day windows
(pull in ≤ 6 h slices — the script does); a webhook alarm runs several
solves under one requestId; fetch and diagnostics lines share a millisecond.

**Engine-served solves cost the container nothing.** Once `SOLVER_ENGINE` is
`"fallback"` or `"worker"` somewhere (§P), `solver_calls.engine = 'worker'`
is exactly the set of solves with no request, no uptime and no vCPU behind
them. Two tooling gaps to close before that shows up honestly in the cost
model: `bin/solver-usage-backfill.py` counts `solver_fetch` log lines, which
an engine-served solve never emits, so those solves are silently omitted from
`analysis/solver-calls.csv`; and `bin/solver-capture-pull.py`'s `D1_COLUMNS`
lacks `engine`, so a capture manifest can't split engine-served from
container-served problems.



## H. Plan 1 cutover: owner_subject backfill (prod)

Legacy rows have `owner_subject = NULL` and are invisible to the scoped repository once Plan 1 is deployed. Before enabling Plan 1 in prod, assign all existing rows to the single real owner. **Downtime is acceptable.** Ownership must be **verified, not assumed** — confirm the owner identity before any `UPDATE`.

> **Deployment gate reminder:** even after this backfill, do **not** authorise a 2nd org user in prod. A 2nd user is safe only once Plans 2–4 (resolve/cron scoping, webhook routing, identity/membership/offboarding/audit) are merged — see spec §8.4. Plan 1 in prod with a single user is a no-op behaviourally (all rows owned by `<OWNER>`), which is the point: it lands the schema + scoped paths safely ahead of the rest.

### Step 1: Inspect prod ownership (read-only) before any write

`owner_subject` does **not exist** until migration 0013 (Step 2) adds it, so a
pre-apply `WHERE owner_subject IS NULL` query errors (`no such column`). Before
apply you can only confirm the operator identity and the *total* row counts; the
NULL-owner counts are taken **after** apply, in Step 2.

```bash
# Authorised read-only prod query (creds via op).
# Confirm the operator identity — prod may have more than one connected account
# (e.g. a sandbox gmail alongside the real OPERATOR_EMAIL), so do not assume one:
op run --env-file=.env -- npx wrangler d1 execute scheduler --remote --json \
  --command "SELECT account_email owner, COUNT(*) n FROM identity_tokens GROUP BY account_email"
# Total rows that will need an owner (owner_subject column not present yet):
op run --env-file=.env -- npx wrangler d1 execute scheduler --remote --json \
  --command "SELECT (SELECT COUNT(*) FROM tasks) tasks, (SELECT COUNT(*) FROM task_templates) task_templates, (SELECT COUNT(*) FROM projects) projects"
```

Expected: confirm which `account_email` is the intended owner. If more than one is
connected, decide explicitly which `<OWNER>` the legacy rows belong to — **verify,
do not assume the first**. Record `<OWNER>` and the total counts; every existing
row becomes NULL-owner the instant 0013 adds the column, so these totals are what
Step 3 backfills.

### Step 2: Apply pending migrations to prod

`wrangler d1 migrations apply` applies **every** pending migration in order, not
just 0013 — there is no "apply up to N". If prod is at 0012, this single command
applies the whole 0013–0019 range (owner_subject, calendar_sync per-user, users,
audit_log, per-user config, home_tz, done_color_id) at once — i.e. the full
Plans 1–4 + done-color schema cutover, not an isolated Plan-1 step. List the
pending set first so there are no surprises:

```bash
cd worker && op run --env-file=../.env -- npx wrangler d1 migrations list scheduler --remote
cd worker && op run --env-file=../.env -- npx wrangler d1 migrations apply scheduler --remote
```

Expected: every migration in the pending list reports ✅.

Now that `owner_subject` exists, record the NULL-owner counts Step 3 will backfill
(they equal the totals from Step 1):

```bash
cd worker && op run --env-file=../.env -- npx wrangler d1 execute scheduler --remote --json \
  --command "SELECT (SELECT COUNT(*) FROM tasks WHERE owner_subject IS NULL) tasks_null, (SELECT COUNT(*) FROM task_templates WHERE owner_subject IS NULL) task_templates_null, (SELECT COUNT(*) FROM projects WHERE owner_subject IS NULL) projects_null"
```

### Step 3: Backfill the verified owner (downtime window)

```bash
cd worker && op run --env-file=../.env -- npx wrangler d1 execute scheduler --remote \
  --command "UPDATE tasks SET owner_subject='<OWNER>' WHERE owner_subject IS NULL"
cd worker && op run --env-file=../.env -- npx wrangler d1 execute scheduler --remote \
  --command "UPDATE task_templates SET owner_subject='<OWNER>' WHERE owner_subject IS NULL"
cd worker && op run --env-file=../.env -- npx wrangler d1 execute scheduler --remote \
  --command "UPDATE projects SET owner_subject='<OWNER>' WHERE owner_subject IS NULL"
```

Expected: each command's reported rows-changed matches the pre-count recorded in Step 1 for that table. Re-run the Step-1 NULL counts for all three tables → 0.

## Plan 3 cutover: calendar_sync re-key + per-user re-subscribe

Migration `0014_calendar_sync_per_user.sql` re-keys `calendar_sync` on
`(owner_subject, calendar_id)` and adds a UNIQUE index on `channel_id`. It does
**not** carry the legacy single `'primary'` row over — in pure SQL we cannot
know which owner it belonged to. The row is re-created by a verified per-user
re-subscribe below. A brief window with no live push channel between apply and
re-subscribe is acceptable (the Monday cron is a backstop; stale Google channels
self-expire in ~7 days).

> Replace `<OWNER>` with the verified operator email. **Verify before assuming**
> which owner is connected — run the read-only check first.

1. Confirm the connected identity (read-only):

   ```sh
   op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
     --command "SELECT account_email FROM identity_tokens ORDER BY updated_at DESC;"
   ```

   Note the operator email; use it as `<OWNER>` below. `account_email` in
   `identity_tokens` (set at OAuth connect) and `owner_subject` in `calendar_sync`
   hold the same email string for a given user, but `owner_subject` is now written
   from the **authenticated caller** — the bearer subject resolved by
   `requireCaller` — not from a global "active subject". So the re-subscribe in
   step 4 binds the new row to **whoever's bearer you present**: authenticate
   as the owner whose calendar you are recreating. If several identities are
   connected (prod currently has more than one), run step 4 once per owner,
   minting a separate bearer for each account first.

2. Apply migration 0014 (downtime OK — the old `'primary'` row is dropped):

   ```sh
   cd worker && op run --env-file=../.env -- npx wrangler d1 migrations apply scheduler --remote
   ```

3. Confirm the table re-keyed (composite PK, empty after rebuild):

   ```sh
   op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
     --command "SELECT owner_subject, calendar_id, channel_id FROM calendar_sync;"
   ```

   Expect zero rows immediately after apply.

4. Re-subscribe the operator's primary calendar (recreates the per-user channel
   row). `POST /v1/webhook/subscribe` is **caller-scoped**: it subscribes the
   primary calendar of the **authenticated caller** (the bearer subject, via
   `requireCaller`) and builds the Google watch with that owner's token. Supply
   the bearer for `<OWNER>` — the new `calendar_sync` row is keyed to exactly
   that caller:

   ```sh
   curl -X POST https://<your-worker-host>/v1/webhook/subscribe \
     -H "authorization: Bearer $SCHEDULER_BEARER"
   ```

   Expect `{ "ok": true, "subscribed": true }`.

5. Confirm a per-user row now exists with a fresh channel:

   ```sh
   op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
     --command "SELECT owner_subject, channel_id, channel_expires_at FROM calendar_sync WHERE owner_subject = '<OWNER>';"
   ```

   Expect one row owned by `<OWNER>` with a non-null `channel_id`.

6. (Optional) Stop any stale pre-cutover Google channel still delivering. If you
   captured the old `channel_id`/`resource_id` before apply, use the one-shot:

   ```sh
   curl -X POST "https://<your-worker-host>/admin/stop-channel?channel_id=<OLD_CHANNEL_ID>&resource_id=<OLD_RESOURCE_ID>" \
     -H "authorization: Bearer $SCHEDULER_BEARER"
   ```

   If you did not capture them, no action is needed — Google expires stale push
   channels in ~7 days, and pushes on a channel with no matching `calendar_sync`
   row now return 401 (`channel_token_mismatch`) and are ignored.

**Plan 4 note:** automatic per-user fan-out (subscribe-on-onboard for every
connected identity) is deferred to Plan 4. Plan 3 only makes the subscribe
primitive per-user-correct (caller-scoped). Until fan-out lands, restore routing
by running step 4 manually once per connected owner — authenticate as each in
turn. In a single-operator deployment that is a single call.

## Recurring tasks (templates & occurrence sweep)

Recurring tasks are authored as templates (`POST /v1/templates`) and materialised
into concrete task rows by the recurrence sweep, which runs as part of each
`/v1/resolve`. The sweep is occurrence-keyed: each materialised task carries the
date of the occurrence it represents, and a UNIQUE index guarantees one row per
(template, occurrence-date). Re-running the sweep is therefore idempotent — it
never re-creates an occurrence that already exists.

The sweep stops at **40,000 task rows per owner** from any source, every
status (`RECURRENCE_ROW_CEILING` in `db/d1.ts`, twice the 20,000 create
quota, counted inside each INSERT so concurrent resolves can't overshoot):
past it the occurrences beyond the room left are skipped, in materialise
order, the resolve still succeeds, and the worker logs
`recurrence_sweep_capped {wanted, room, ceiling}` (no subject). Deleting and
recreating templates doesn't reset it, since generated rows stay.

A template's `task_body` is validated on write as a **strict partial task**
(SR-02): every key must be a task field and carries that field's rules and
caps, so an unknown key is `400 validation_failed`. The four keys the
materialiser owns (`template_id`, `earliest_start`, `pinned_at`, `source`)
are accepted as any JSON, because existing clients send them
(`bin/regression-smoke.py` sends `source: {kind: "template", …}`), and are
stripped before the template is stored. Cross-field rules
(`duration_minutes` XOR `chunks`) are still checked per occurrence at
materialisation, where a failure skips that occurrence with a warning; a
template stored before the caps that breaks one is skipped the same way
(pre-deploy check: "Auth model", "Request limits (SR-02)").

### Occurrence dates are the user's local dates

The sweep expands a template's RRULE on calendar dates, not instants
(`recurrence/materialise.ts` `localDateRange`, `recurrence/rrule.ts`):

- **Unpinned templates** expand on the window's local dates in the user's
  effective tz, from the date of the window start to the date of its last
  instant, so a partial last day counts. The resolve window (the user's local
  `[Mon 00:00, next Mon 00:00)`) always yields its own Mon..Sun in every zone.
  An instance's `earliest_start` is local midnight of its date.
- **Pinned templates** expand on dates in `pinned_tz` (else the user's tz),
  and each occurrence belongs to the window that holds its pin: `pinned_at`
  (`pinned_time` on that date in `pinned_tz`) must fall inside
  `[window start, window end)`. A Sydney-pinned Monday 09:00 is a Sunday
  evening in Los Angeles, so for a Los Angeles user it is materialised by
  the week holding that Sunday, never by a week that would shed it as past.

Before this, the window's UTC instants were compared against UTC-midnight
dates, so west of UTC a week ran Tue..next Mon: this week's Monday was missing
whenever the previous week hadn't been swept, and next Monday was created a
week early. Rows already created that way are keyed by the same local date
(`occurrence_date`), so the fix creates neither duplicates nor gaps: an early
next-Monday row is simply found as existing when its own week is swept.

**DST gaps.** A pinned time that doesn't exist on its date (a 02:30 pin on
Sydney's spring-forward Sunday) shifts forward by the gap (to 03:30), as does
a local midnight that doesn't exist (Santiago, Beirut and Cairo spring forward
at 00:00, so that day's unpinned instance starts at 01:00). Neither fails the
sweep any more.

### Deleting a recurring instance permanently skips that occurrence

`DELETE /v1/tasks/:id` on a materialised recurring instance (a task created from a
template) is treated as a permanent skip of that occurrence, modelled as an
RFC-5545 `EXDATE` exclusion on the parent template. The task row is removed and
the sweep will **not** re-create that occurrence on any future resolve. This is
deliberate: without the EXDATE record, the next sweep would happily re-materialise
the occurrence the operator (or user) just deleted.

There is currently **no API to un-skip an occurrence**. To restore a deleted
occurrence, recreate the task manually (e.g. `POST /v1/tasks` with the desired
fields, or re-create it via the template if appropriate for the whole series).
The EXDATE exclusion on the template persists, so simply re-running the sweep will
not bring the occurrence back.

### One-time occurrence-date backfill (migration 0022)

Existing materialised tasks predate the occurrence-date column and its UNIQUE
index. The backfill stamps each pre-existing recurring task with its occurrence
date and then authors/applies migration 0022 (the occurrence UNIQUE index).

Ordering matters: the backfill must run **after** deploying migration 0021 (which
adds the occurrence-date column) **and** the new sweep/delete code. Running it
before either is in place will either fail (no column) or stamp dates the new code
does not yet read.

Run the dry-run first, inspect the planned changes, then apply:

```bash
# Dry-run — reports what it would stamp, makes no writes:
op run --env-file=.env -- uv run bin/backfill-occurrence-date.py

# Apply — stamps occurrence dates, then authors & applies migration 0022
# (the occurrence UNIQUE index):
op run --env-file=.env -- uv run bin/backfill-occurrence-date.py --apply
```

The backfill is one-time. Once migration 0022's UNIQUE index is in place, the
sweep's idempotency is enforced at the database level and the backfill should not
need to be re-run.

## I. Task done-marking & replan placement floor

### Marking a task done via API

Send a PATCH request to `/v1/tasks/:id` with `{"status":"done"}`:

```bash
curl -X PATCH https://<subdomain>.<zone>/v1/tasks/<task-id> \
  -H "authorization: Bearer $SCHEDULER_BEARER" \
  -H "content-type: application/json" \
  -d '{"status":"done"}'
```

Once a task's status is `done`, it is excluded from every subsequent resolve: the load query selects only `status IN ('pending', 'scheduled', 'committed')`. The task is never fed to the solver and never re-committed. Its scheduler-owned calendar events (those carrying the `scheduler_chunk_id` private extended property) are orphan-deleted by `commit.ts` on the very next replan that covers the same week. The task row remains visible in `GET /v1/tasks`; only its calendar presence disappears.

On a `pending → done` transition, the PATCH handler also best-effort recolors the task's scheduler calendar chunks to the done color (via `worker/src/planning/recolor-done.ts`), scanning **28 days back and forward** of the current week — the backward reach matters because tasks are often done-marked after their chunk's week has elapsed. This ensures the task looks identical to a color-done task, so the un-done-by-color revive scan cannot silently re-open it. The resulting Google Calendar push notification (a done-colored chunk update) is dropped by the webhook as a known echo — it does not trigger a re-resolve. If the recolor Calendar call fails, it is logged but the task is still marked done in D1 (best-effort). Previously this recolor was not performed, causing api-done tasks to be revived by the revive scan (resolved 2026-06-04).

Color confirmation is **per chunk and truthful**: a chunk's completion record is stamped `color_confirmed_at` (plus the confirming `event_id`) only when the recolor actually saw that chunk's event in its scan. A chunk whose event lies beyond the scan, or has no event at all, is recorded done but *unconfirmed* — and an unconfirmed record is never revivable by color. Previously the whole task was stamped confirmed whenever the recolor call merely didn't throw, so a done task whose event sat in an unscanned past week was silently revivable by any later resolve of that week (incident 2026-07-06).

Done is terminal for planning purposes. `status='done'` is never reset by any automated path except the color-revive below, which now requires repainting the exact event whose done-coloring was verified — otherwise only an explicit `PATCH {status:"pending"}` can reverse it.

### Marking a task done via calendar color

Recolor any one of a task's scheduler-owned calendar events to the configured done color. That color change is an event update, which triggers a Google push notification → `/webhook` → `ResolveCoordinator` debounced alarm (~10 s) → resolve. During the resolve:

1. The scheduler fetches all events in the week window via `fetchEventsInWindow`.
2. Color-done detection inspects every scheduler-owned event (those carrying `scheduler_chunk_id`). Any event whose `colorId` matches the user's effective done color triggers a task-level done mark: `UPDATE tasks SET status = 'done' WHERE id = <taskId>`.
3. The task is dropped from the in-memory solver input. Any one chunk match is sufficient — coloring a single event out of a multi-chunk task marks the whole task done.
4. The now-orphaned events (including the colored one) are deleted by `commit.ts` as part of the same replan commit.

The colored event therefore disappears from the calendar on that same replan, replaced by nothing (the task is done). External events (not carrying `scheduler_chunk_id`) are never inspected for done-color detection — their color is the user's own and unrelated to the scheduler.

### Un-done via calendar color (revive)

The done-via-color round-trip is reversible from the calendar, as long as the done-colored event still exists. Repaint a done task's still-existing scheduler-owned event **off** the done color — back to any non-done color, e.g. Banana (`"5"`). That color change is an event update → Google push → `/webhook` → debounced resolve, just like the forward leg.

The webhook normally drops scheduler-owned events to prevent a feedback storm, but it passes this one through a narrow second pinhole: pinhole (b), a scheduler-owned event that is *not* done-colored **and** whose task is currently `status='done'` in D1. (Pinhole (a) is the forward done signal: a scheduler-owned event painted the done color.) Everything else scheduler-owned is still dropped.

During the triggered resolve, the revive-scan is the mirror of the done-scan: it flips the task `done → pending` (`UPDATE tasks SET status='pending'`) and re-adds it to the **current** solve. The task reschedules normally — the churn weight anchors it to its existing event slot, so it usually stays put but may move — producing a non-empty diff and a replan email. On accept, the existing banana event is reconciled in place rather than recreated.

**Best-effort caveat.** This works **only while the done-colored event still exists**. Once a committed resolve has orphan-deleted it (see "Marking a task done via calendar color" above), there is no in-window event to detect, so the revive-scan finds nothing and is a no-op. After the event is gone, un-done must go through the API instead: `PATCH {status:"pending"}` (see "Marking a task done via API").

**Same-event gate.** A completion record remembers *which* event's done-coloring confirmed it (`chunk_completions.event_id`, migration 0028). The revive fires only when **that exact event** is present in the resolved window and off the done color. A stray second event that happens to carry the same `scheduler_chunk_id` — e.g. one minted by an earlier cross-week commit — can neither revive the chunk by its color nor mask the real event's color (records with no `event_id`, i.e. pre-0028 legacy rows, fall back to reviving only when *every* in-window event with the chunk id is off the done color). Relatedly, commit no longer mints such duplicates at all: a chunk with no event inside the plan window is first looked up across a wide horizon (±~3 months back / +1 year forward of the window) and any stray event is **moved** into the planned slot (repainted the create color) rather than a second event being created; extras are deleted (`commit_stray_chunk_relocated` log line). This closes the 2026-07-06 revived-done-task incident chain end to end.

**No-loop note.** After the revive the task is `pending`, so its event no longer fits either pinhole — pinhole (a) needs the done color, pinhole (b) needs a `done` task. Future repaints of that event are therefore dropped by the webhook filter; the revive is one-shot.

**Where the churn anchor comes from.** The baseline a resolve hands the solver (`tasks[].previous_placement`) is sourced in this order. First, the **committed plan for the week being resolved**: week identity is the Mon-anchored local week in the subject's effective tz (and only plans produced in that tz, `window_tz`), resolved by a single `getCommittedPlanForWeek` lookup that the drop baseline also uses, so the two baselines always agree on which plan is the reference. The lookup is a SQL range over `window_start` rather than a filter over the newest N commits, so a week's plan is found however deep in the history it sits. Its entries are then filtered to those starting inside `[window.start, window.end)`, and reduced to at most one per `chunk_id` (earliest start wins) since two calendar events can carry the same `scheduler_chunk_id`. Second, if that yields nothing in-window, the **live scheduler-owned events** already fetched for the window. Otherwise the baseline is empty.

All week-identity logic buckets in the subject's **effective tz** (`users.home_tz`, else the instance `SCHEDULER_TZ`): window derivation (webhook, Monday cron), the churn and drop baselines, pending-plan supersede, and the accept page's week grouping. They must agree. A bucket has to use the tz that produced the window, because a Sydney week straddles two UTC weeks, so bucketing a window in any other tz splits it and a mid-week resolve lands in a different week from its own Mon-anchored plan. That's why all the sites moved together when `home_tz` gained its write path (§Q). A user with `home_tz` NULL or equal to `SCHEDULER_TZ` sees no change. For what happens around a tz change, see §Q "Transition".

Source selection is all-or-nothing after the filter: a partially surviving plan (a Mon-anchored plan against a Wed-narrowed window) is used with exactly its surviving entries, never topped up per chunk from the calendar, since the manual-move write-back is what keeps that plan in sync with hand-drags. Before selection was week-scoped, a plan committed for *another* week won on recency and the filter emptied it, so a future week resolved with `churn = 0` (an internal issue, prod 2026-08-25). Meetings are the exception throughout: `build-problem` overrides their anchor with the live calendar slot. Live guard: L8's **anchor sub-leg** (`bin/regression-smoke.py`) re-resolves the drag-patched, non-latest week A and asserts every dragged chunk is proposed at its dragged slot.

Be precise about what the calendar fallback does and does not cover. Only a commit writes `scheduler_chunk_id`, so the events it reads are the residue of *previously accepted* plans — a subject who has never accepted anything has neither a plan nor scheduler-owned events, and still resolves with an empty baseline. Now that plan selection no longer ages out, the fallback's real coverage is narrow: chunk events dragged into a week whose plan does not contain them, and a week whose committed entries have all elapsed under a mid-week narrowing. (A committed plan disappearing out from under its week is not reachable through the app — every shipped delete path is `committed_at IS NULL`-guarded, and offboarding removes the whole account — so it needs operator SQL to happen at all.)

Two related asymmetries worth knowing when reading a replan email against a churn number. The email's "before" schedule is `result.priorEvents`, i.e. the live calendar, while churn is priced against the committed plan when one exists — so if the plan and the calendar disagree about where a chunk sits, the email narrates a different move distance than the solver charged for. And a committed plan that spans more than one week is only findable through its **start** week: for the drop baseline that matches the long-standing supersede precedent, and for churn the calendar fallback covers the later weeks except for chunks whose events have been deleted. Neither is changed here.

### Configuring the done color

The done color is identified by Google Calendar's `colorId` string (the same values accepted and returned by the Calendar API: `"1"` through `"11"`).

**Instance default (env var):** set `DONE_COLOR_ID` in `worker/wrangler.toml` `[vars]` (or as a Secret):

```toml
[vars]
DONE_COLOR_ID = "3"   # "3" = Grape; any value other than "5" is valid
```

**Per-user override (SQL):** there is no write endpoint yet (unlike `home_tz`, §Q); set it directly in D1:

```bash
op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
  --command "UPDATE users SET done_color_id = '3' WHERE subject = '<email>'"
```

The accessor (`getDoneColorId` in `worker/src/db/users.ts`) returns `users.done_color_id` if set, else falls back to `env.DONE_COLOR_ID`. The effective value is resolved per-user at the start of each resolve.

**Constraint — must not be `"5"`:** the scheduler creates new events with `colorId = "5"` (Banana). If the done color were also `"5"`, newly placed events would immediately be detected as done on the next replan and deleted, causing a loop. `getDoneColorId` throws an error (`getDoneColorId: resolved color "5" conflicts with the scheduler create color`) if either the env var or the user override resolves to `"5"`, so the misconfiguration surfaces immediately rather than silently corrupting data.

To check the current effective done color for a user:

```bash
op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
  --command "SELECT subject, done_color_id FROM users WHERE subject = '<email>'"
```

A `NULL` `done_color_id` means the user inherits the instance `DONE_COLOR_ID`. If `DONE_COLOR_ID` is also unset, the effective value resolves to the empty string `""`. This does **not** throw (only the value `"5"` throws); instead, color-done detection silently never matches — no calendar event will ever carry `colorId = ""`, so recoloring events has no effect. Ensure at least the env default is set to a valid non-`"5"` color string before the done-via-color feature is used.

### Placement floor: mid-week replans place nothing in the past

Every resolve separates **selection/fetch** from **placement**:

- **Selection and fetch** use the full local week window `[Mon 00:00, next Mon 00:00)` in the user's effective tz (`home_tz`, else `SCHEDULER_TZ`; §Q). An undone task anchored to Monday is still selected and planned on Wednesday; past-day calendar events (including any done-colored ones) are still fetched for detection and diff.

- **Placement floor** = `max(weekStart, ceilToQuarter(now))`. This is the earliest instant the solver may place any chunk into. For a mid-week resolve, `ceilToQuarter(now)` exceeds `weekStart`, so the floor advances to the next 15-minute slot from now. For a future week (`now < weekStart`) the floor collapses to `weekStart` — no behavior change for advance planning.

The effect: a task that was pinned or placed on Monday is still selected and solved on Wednesday, but it lands at or after the placement floor (Wednesday/now), not on Monday. Nothing is ever scheduled onto an already-elapsed slot.

**Past hard-pin release.** A `pinned_at` strictly before the placement floor is silently released: the pin is dropped and the chunk becomes freely movable so the solver reschedules it forward. A pin at or after the floor stays hard. This prevents a stale past pin from making the task infeasible (which would cause it to be dropped from the schedule entirely).

**Fully-past-week guard.** If `windowEnd <= now` (the entire week has elapsed), the resolve is skipped before any DB load or solver call. The callers — webhook replan and Monday cron — can reach a past week via a late-delivered push notification or a cron firing near midnight. Without the guard, `ceilToQuarter(now)` would exceed `windowEnd` and every task would be mass-dropped. The guard returns an empty plan that produces an empty diff, so callers naturally no-op without emitting an email or writing to `proposed_plans`. Current and future weeks (`windowEnd > now`) are unaffected.

The observability log event `resolve_window_shed` (emitted once per resolve, visible via `wrangler tail`) reports the tasks shed from the window by the window-relative shedding filter (not by the placement floor), split by reason — `excluded_past`, `excluded_future`, `excluded_unclaimed` — plus `kept` and the window's `window_start` (§F). The placement floor itself is not separately logged but is derivable from `ceilToQuarter(now)` at resolve time.

### Which deployment owns an event (`optical_deployment`)

Each Optical deployment (prod, dev, and any other env) is a separate worker with its own D1, but nothing stops one Google or Outlook calendar from being connected to two of them. Chunk identity (`scheduler_chunk_id`) carries no deployment, so before this stamp every deployment treated every chunk on the calendar as its own, and one deployment's commit could delete another's work blocks.

Every event a deployment creates (task chunks, booking-page bookings, poll bookings) now also carries the private extended property `optical_deployment` = the **origin of that deployment's `OAUTH_ISSUER`** (e.g. `https://scheduler.example.com`; trailing slash, path and host case don't matter). No new var: the derivation is `deploymentIdFromEnv` in `worker/src/providers/deployment-scope.ts`. Outlook stores it as a `singleValueExtendedProperty` in the same GUID namespace as the chunk id, and every Graph read expands it.

The rule lives at the provider boundary, so every path sees the same thing. On every read (window fetch, incremental sync, single-event get, both providers), an event stamped by a **different** deployment loses its `scheduler_chunk_id` and `optical_booking` tags. It then reads as ordinary busy time like any other external event: commit never moves, deletes or relocates it as a stray, the done-by-colour scans and the webhook pinhole never count it, recolour never touches it, the offboard sweep leaves it, and the solver avoids its slot. A change to it is an external change, so it triggers a replan in the other deployment like any calendar edit. `optical_poll_id` is **not** stripped: its only reader keeps a poll-booked meeting out of owned-meeting import, which must hold for every deployment. `optical_find` (meeting find's booked-meeting marker, §U) is, like `optical_poll_id`, not stripped from an event another deployment stamped, so every deployment freezes a found meeting. `optical_meeting_task_id` is not scoped either, since it marks the user's own meeting and import is keyed on the D1 row.

**Legacy events.** An event with the chunk tag and no stamp (everything created before this change) needs proof before a deployment treats it as its own: its task id must be a `tasks` row of this deployment's D1 for that subject (task UUIDs never collide across deployments). A **proven** legacy chunk (the normal case for a deployment's own pre-stamp chunks) behaves exactly as before, so existing plans don't orphan. An **unproven** one (another deployment's pre-stamp block, or the leftover of a task deleted mid-week, since `DELETE /v1/tasks/{id}` only clears chunks from now on) is ordinary busy time: resolve drops its chunk tag on read (`externaliseUnprovenChunks`), so the solver avoids its slot and it never enters the diff baseline, the churn fallback or the done scans, and commit's delete loop and the offboard sweep leave it (`deletableChunks`; both in `worker/src/planning/scheduler-chunks.ts`). The webhook applies the same rule to every changed event before its scheduler-owned filter, so dragging an unproven chunk is an ordinary external change that replans its week; dragging a proven one is still a manual move, written back with no replan. Deleting either, like deleting any event, triggers no replan. A stamped chunk of this deployment needs no proof and is deleted as before, task row or not. The cost: an unproven leftover is never cleaned up automatically, so remove it by hand if it matters (a past-day one doesn't). Commit also stamps a legacy chunk the first time it reconciles it **as part of its own plan** (the task is in its plan, so the chunk is provably its own). The PATCH sends the event's whole private map plus the stamp, and rides along with a move when there is one. Proven legacy chunks that no commit reconciles again (past weeks, abandoned tasks) stay unstamped.

**Changing `OAUTH_ISSUER`.** Its origin is a durable identity, not only a URL. Move a deployment to a new domain and every event it stamped under the old origin reads as another deployment's: the next commit mints duplicates beside the old chunks (which it can no longer move or delete), the done scans stop seeing them, and booking decline auto-cancel stops recognising its bookings. Before changing it, either keep stamping the old origin (serve the new domain as well, but leave `OAUTH_ISSUER` on the old one until the old chunks have aged out), or re-stamp: rewrite `extendedProperties.private.optical_deployment` (Outlook: the `optical_deployment` named property in the Optical GUID namespace) on the account's future chunk and booking events to the new origin, then deploy. Every `OAUTH_ISSUER` line in `worker/wrangler.toml` carries this warning.

**Still: connect one calendar to one deployment.** The stamp stops one deployment destroying another's work blocks, but two deployments on one calendar still each see the other's blocks as busy time, both replan on every change, and both email plans. An owned meeting can be imported and moved by both. Use a separate test account per deployment.

## Diagnostics

| Symptom | Likely cause | First check |
|---|---|---|
| 401 on `/v1/...` | Bearer missing/expired | The smoke harness auto-refreshes from `SCHEDULER_REFRESH_TOKEN` (sends `client_id`, default `smoke-cli`, overridable via `SCHEDULER_CLIENT_ID`, and adopts the rotated refresh token). If refresh also fails, re-mint via `./bin/mint-token.py` (Step B.6) |
| 400 from `/oauth/token` during smoke | Refresh rejected: missing/mismatched `client_id`, or the refresh token was already rotated/revoked (provider rotates on every refresh) or expired (90-day TTL) | Ensure `SCHEDULER_CLIENT_ID` matches the mint client; if the stored refresh token was consumed by an earlier run, re-mint via `./bin/mint-token.py` and update `SCHEDULER_BEARER`/`SCHEDULER_REFRESH_TOKEN`. Workers logs carry `oauth_refresh_refused {reason, client_id}` for every refused refresh. See §S "Single-use refresh rotation" for the reasons |
| Browser shows "Invitation only" (403) after the IdP consent; `mint-token.py` ends with "No callback received within 300s" | The membership gate refused the account you logged in as: it matches neither `MEMBERSHIP_ALLOWLIST` nor `OPERATOR_EMAIL` (with an allow-list set, an existing active `users` row no longer admits; see Plan 4 cutover §1). The worker revokes the upstream grant it was just handed (only when `UPSTREAM_REVOKE_ENABLED="true"`), stores nothing and does not redirect back to the client | Add it (comma-separated) to `[vars].MEMBERSHIP_ALLOWLIST` (or `OPERATOR_EMAIL` for an admin) and redeploy |
| `400 invalid_grant` `"not a member"` from `/oauth/token` on a refresh (log `oauth_refresh_refused`) | An allow-list is set and the token's subject is no longer on it (nor in `OPERATOR_EMAIL`); the presented refresh and its paired access token are revoked | Re-add the subject to `MEMBERSHIP_ALLOWLIST` and redeploy, then re-mint; or offboard them (Plan 4 cutover §4) if the removal was intended |
| An MCP connector or other client starts failing with `400 invalid_grant` `"revoked"` right after a burst of parallel requests (log `oauth_refresh_refused` `reason:"lost_race"`) | The client sent the same refresh token more than once at the same time. Rotation is single-use, so only one request won | Fix the client to single-flight its refreshes, then re-mint its tokens |
| `404 {"error":"not_found"}` from `GET /v1/calendar-access-token`; a smoke run ends with `RawTokenRouteDisabled` | The deployment doesn't set `CALENDAR_RAW_TOKEN_ENABLED="true"`, so the raw-token route is off (it answers 404 before auth). Prod and trial keep it off by design | Run the smoke against a deployment that sets the flag. Don't turn it on in prod or trial to make a harness work |
| 401 on `/admin/...` (non-dev-ui) | Bearer missing/expired, `admin` scope absent, or subject not `role='admin'` | Re-mint with `./bin/mint-token.py` after ensuring `smoke-cli` is registered with the `admin` scope (§B.5); confirm the subject's role in D1 |
| 401/403 on `/admin/dev-ui` from browser | Access cookie expired or `ACCESS_TEAM_DOMAIN`/`ACCESS_POLICY_AUD` mismatch | Compare `wrangler.toml [vars]` to Cloudflare Zero Trust dashboard; this is the only `/admin` route still gated by CF Access |
| Google webhook returns 401 to Google (`channel_token_mismatch`) | The notification's `X-Goog-Channel-Token` doesn't match `calendar_sync.channel_token`, the random per-channel token `ensureSubscription` generated (a stale channel after a rotation, or a spoof). The `WEBHOOK_CHANNEL_TOKEN` secret plays no part | Re-subscribe via `/v1/webhook/subscribe` (Step B.7) |
| Browser shows "Permissions needed" (403) after the IdP consent | The user unticked a permission on Google's consent screen (or the token response lacked a required Microsoft scope); the callback refuses partial grants (log `auth_callback_missing_scopes {provider, missing}`), stores nothing ("Nothing from this sign-in was stored.") and, with `UPSTREAM_REVOKE_ENABLED="true"`, revokes the partial grant UNLESS the identity already holds a stored grant for that provider and the same provider subject (or a legacy NULL one): then `auth_callback_revoke_skipped {provider, reason:"existing_grant"}` is logged and nothing is revoked, so an existing member's working grant survives a botched re-consent, while a partial grant from a *different* account at the same IdP is still revoked | Have them press "Try again" and leave every box ticked; the check runs in every deployment. If a consent that ticked every box is still refused, see §S "Scope check valve" |
| Browser shows "Account already linked" (403) after the IdP consent | Only with `REFUSE_PROVIDER_REBIND="true"`: the email already belongs to an account bound to a different IdP identity (another Google/Microsoft account with that address, a recreated Entra user, or the same email at the other provider). Log `auth_callback_rebind_refused {provider, mismatch:"provider"\|"subject"}`. Nothing was stored, and with `UPSTREAM_REVOKE_ENABLED="true"` the fresh grant was revoked best-effort (a successful revoke logs nothing; a failure logs `auth_callback_revoke_failed` with `reason:"account_bound"`) | Have them sign in with the account they used first. To move the account to the new identity, keeping its data, confirm the person is the owner and run the admin rebind (§S "Admin rebind"). Offboard (Plan 4 cutover §4) only when they want a fresh, empty account. See §S "Provider rebind refusal" |
| `409 identity_credential_missing` from `/v1/resolve` or `/v1/replan-now`; `credential_missing_skip {path}` lines | An admin rebind wiped the account's refresh credential and nobody has signed in as it since (§S "Admin rebind"). Crons, webhook replans and the poll sweep skip the account | The account's owner signs in again (re-mint, or re-authorise the connector). Nothing else restores it |
| A calendar or mail call fails with `identity_changed_during_refresh` | The account's stored identity changed while an upstream token refresh was in flight: an admin rebind, then a sign-in by a different identity at the same address and provider. The refreshed access token belongs to the previous holder, so it was neither cached nor returned, and a rotated refresh token was not written back | Nothing to fix. The next call reads the new credential. It can also fire once, with no `identity_rebind` audit row, when a legacy NULL-anchor row's first sign-in anchors it, or when a same-provider rebind happens with `REFUSE_PROVIDER_REBIND` off (a recreated Entra user signing in). Repeated failures mean the identity keeps changing: check `audit_log` for `identity_rebind` rows |
| An agent's call answers `202 {"status":"awaiting_confirmation"}` and nothing happened | The calling OAuth client is listed in `AGENT_CONFIRM_CLIENT_IDS`, so the user was emailed a confirm link (§S "Agent-confirm") | The user confirms in their browser within 24 h. A retry of the same request returns the same 202 and sends no second email |
| `429 {"error":"too_many_pending_actions"}` from a gated op | The user already has 20 agent actions waiting for confirmation (§S "Agent-confirm", decision K) | The user confirms or ignores the emailed links; slots free as they're confirmed or expire (24 h). A plan's accept email frees its slot as soon as the plan is accepted or superseded, else after 72 h |
| `429 {"error":"mail_cap_exceeded"}` from a poll op | The subject has used today's `OUTBOUND_MAIL_DAILY_CAP` third-party recipients (§S "Outbound mail cap") | Retry after 00:00 UTC, or raise the cap and redeploy |
| `/v1/resolve` returns 502/solver_error | Solver Worker not deployed/unreachable, **or** the container returned a 5xx on every attempt (cold/restarting and not ready within `SOLVER_MAX_ATTEMPTS`). A single cold-boot 5xx is now retried, so a 502 means the unready window outlasted the retry budget. | `wrangler tail --name weekly-scheduling-solver`; look for `not listening on 8080` / `VMStopped`. If the container idle-stopped, simply re-running the resolve once it is warm succeeds; if wedged, redeploy: `cd solver && wrangler deploy` |
| `/v1/resolve` returns 502 with a solver 400 / a task duration not a multiple of 15 | Durations are reserved as quarter-hour blocks: the worker rounds each chunk **up** to the next 15 before sending to the solver, while the calendar event / diff email render the **real** requested duration. A genuinely invalid problem now returns a clean serialisable 400 (no longer a masked 500). If you still see this, the worker round-up is not being applied. | Confirm the worker is sending rounded durations — check `worker/src/planning/build-problem.ts`; the solver returns `{"error":"validation","details":[...]}` for any still-invalid problem. |
| `/v1/resolve` returns 500 `{"error":"internal_error"}` | An unexpected exception inside `runResolve` (e.g. a malformed solver response failing Zod parse, a bad stored config row, or a template that fails materialisation) — distinct from a solver 502. | Grep Workers Logs for the `resolve_failed` message; the structured payload carries `error` + `stack`. Fix the offending data/code; this is a real bug, not a transient. |
| `/v1/resolve` (or smoke) hangs ~90s then `ReadTimeout` | Solver container wedged/restarting; a solve landed during a down window | Check container metrics + `VMStopped` in the dashboard; redeploy the solver to get a fresh VM, then re-run |
| 7-day re-consent prompts | Google OAuth app stuck in "Testing" mode | Publish the consent screen (requires verification) |
| Work blocks vanish from the calendar, or a deployment replans/emails with tasks the user never added there | The calendar is connected to two Optical deployments. A block stamped `optical_deployment` by another deployment is left alone; an unstamped legacy block counts as a deployment's own only when its task is a row of that deployment's D1, so neither deletes the other's blocks; each still reads the other's as busy time, replans on its changes and emails plans | Check `extendedProperties.private.optical_deployment` on the events. Offboard the account from the deployment it doesn't belong to: the offboard sweep deletes only that deployment's stamped blocks and legacy blocks whose task is in its own D1, so the other deployment's blocks survive (§I, "Which deployment owns an event") |
| A past-week task is missing from a new plan | Window-relative shedding (expected): its anchor or deadline is before the window | Confirm via the `resolve_window_shed` log line (`excluded_past` for that window's `window_start`); PATCH a timing field (e.g. `earliest_start`) to clear the stamp and bring it forward |
| A pure-backlog task (no anchor, no deadline) is absent from a far-future week's resolve | Window-relative shedding (expected, since 2026-08-12): a not-yet-started window only admits backlog via an in-window `earliest_start` floor or a deadline at/after the window start — see §F | Give the task an `earliest_start` inside the target week, or a deadline at/after that week, to include it. A backlog task appearing in / being captured by a far-future week's plan without either is now expected to be impossible — if you see it, that's a regression |

## Plan 4 cutover — close the deployment gate

This is the final multi-user gate. After it merges, a 2nd org user may be authorised.

### 1. Set the membership allow-list

Membership now governs login (the `OPERATOR_EMAIL` var only seeds the initial admin).
Set `MEMBERSHIP_ALLOWLIST` in `[vars]` of `worker/wrangler.toml` — CSV of exact emails
and/or domain wildcards:

```toml
MEMBERSHIP_ALLOWLIST = "<ALLOWLIST>"   # e.g. "*@example.com,contractor@gmail.com"
```

With `MEMBERSHIP_ALLOWLIST` set, only an allow-list match or an `OPERATOR_EMAIL` identity
may complete `/oauth/authorize`. The allow-list is authoritative: removing an entry locks
that user out at their next sign-in, even though their `users` row stays active (the gate
runs before the callback upserts the row). With an allow-list set, the gate also runs on
every `refresh_token` grant: a delisted subject's refresh is refused with `400 invalid_grant`
(`"not a member"`, log `oauth_refresh_refused`) and that refresh chain (the presented refresh
and its paired access token) is revoked. Other access tokens already issued live out their
TTL (1 hour, `ACCESS_TOKEN_TTL_SECONDS` in `worker/src/auth/oauth-provider.ts`); to cut
access at once, offboard them (§4), which deletes their `oauth_tokens`. With no allow-list
set, refresh is not membership-gated. Entries match the user's
stable subject, which is their first-sign-in email, so a renamed user keeps matching their
ORIGINAL address's entry. With no allow-list set (prod today), an existing active `users`
row also admits. Everyone else sees a 403 "Invitation only" page
(`worker/src/web/sign-in-refused-page.ts`) after the IdP consent, asking them to contact
`INVITE_CONTACT` (the sentence is omitted when that var is unset; the page never names the
operator). The client is not redirected to, so `bin/mint-token.py` waits out its
`--callback-timeout` (default 300 s) and prints a hint naming the "Invitation only" page.
When `UPSTREAM_REVOKE_ENABLED="true"` the just-granted upstream grant is revoked
(best-effort, log prefix `auth_callback_revoke`); nothing is stored either way.
`worker/test/auth/membership.test.ts`
pins this against each env's real `wrangler.toml` values.

**Delisted users get nothing done for them.** With an allow-list set, every background
or public path that acts *for* a user checks membership first (`isActiveMember`,
`worker/src/auth/membership.ts`). A subject that fails it is skipped, and the skip logs
`delisted_skip {path}` with no PII:

- `monday_resolve`: no resolve, no audit row.
- `webhook_replan`: both providers, at the resolve coordinator, so a delisting inside the
  debounce window is caught too.
- `poll_sweep`: no nudges, deadline booking or escalation. The polls stay `open` and resume
  on re-listing.
- `booking_decline_sweep`: the rows stay stamped.
- `subscription_renewal` and `ms_lifecycle_reensure`: the push channel lapses, and a
  delisted user with no channel never gets one from the sweep's create pass. It
  self-heals: after re-listing, the next daily renewal sees the kept `channel_id`
  expired and re-subscribes, or creates the missing channel.
- `booking_page`: `/book/{slug}`, its slots and claims are the opaque 404.
- `poll_page`: the invitee page, grid and save, and the organiser's `/poll/:id/status?t=`
  link, all read as a dead link.
- `poll_guest_join`: the opaque 404 or expired form.
- `calendar_feed`: `/cal/{token}/busy.ics` is a 404, with the token kept.
- `accept_link`: the emailed plan-accept link reads as invalid (POST `401 invalid_token`)
  before any commit or `last_seen` bump.
- `confirm_action`: an agent-confirm link (§S) reads as invalid and nothing runs.
- `meeting_find_leaf`: `EngineRpc.pricePerson` refuses before any read; the master re-runs the leaf in-process.

These are not gated: the retention sweep and the deleted-account purge (they must still
reach a delisted user), the D1 cleanup cron, `/admin/run-cron` (an explicit operator
action), the bearer branch of `/poll/:id/status`, and `/cal-reveal`. With no allow-list
set, nothing changes (prod parity: no active-row fallback). Delisting still keeps the
data until offboard (§4).

### 2. Seed the admin user

The first time `<OWNER>` (an `OPERATOR_EMAIL` identity) logs in, the callback seeds them
as `role='admin'` automatically. To confirm:

```sql
SELECT subject, role, is_active FROM users WHERE subject = '<OWNER>';
-- expect: role='admin', is_active=1
```

**Demoting an admin.** Remove the subject from `OPERATOR_EMAIL` (keep or add them in
`MEMBERSHIP_ALLOWLIST` if they should stay a member) and redeploy, then
`UPDATE users SET role='member' WHERE subject='<email>'` in D1. Every `/admin` route reads
the live role (`requireAdminSubject`), so it takes effect on the subject's next request; a
later `refresh_token` grant also drops `admin` from the reissued scopes (refresh re-narrows
to the current role and can never widen). Do the redeploy first: an `OPERATOR_EMAIL`
identity is re-seeded as admin on sign-in.

(Read-only prod queries are pre-authorised; run via
`op run --env-file=.env -- npx wrangler d1 execute scheduler --remote --command "<sql>"`.)

### 3. Split secrets (optional but recommended)

The crypto keys are purpose-split. Each defaults to `TOKEN_HASH_PEPPER`, so doing nothing
keeps existing tokens/ciphertexts valid. To rotate to distinct values, set Secrets:

- `HASHING_KEY`   — keys `hashToken` (bearer/code lookups, and the KV name of each
  user's cached provider access token). Rotating it invalidates ALL issued bearer/refresh
  tokens and pending auth codes → every user must re-auth. Cached provider access tokens
  become misses (their KV names change), and the next call does a normal refresh. It
  also keys the identity-anchor tag in accept and poll-status links (`identityAnchorTag`),
  so every live emailed accept link and organiser `statusUrl` dies too (accept: the
  invalid-link page or 401; status page: 404). Organisers use `getMeetingPoll` or the
  bearer path.
- `ENCRYPTION_KEY` — keys AES-GCM of `identity_tokens.refresh_token_encrypted` and of the
  cached provider access tokens (purpose `identity-access`). Rotating it makes ALL stored
  refresh tokens undecryptable → every user must re-connect their calendar. Cached access
  tokens stop decrypting at once and read as misses, and the refresh that follows fails
  too, so no call reaches Google or Graph from the moment the new key is live.
- `HMAC_KEY`      — keys capability tokens AND the OAuth login-nonce cookie. Rotating it
  breaks only in-flight accept links / login flows (short TTL).

With neither a split key nor `TOKEN_HASH_PEPPER` set, the worker throws
`crypto_key_missing: set <KEY> or TOKEN_HASH_PEPPER` (naming the variable, never a value)
on first use rather than keying with an empty value, so a missing secret is a loud 500,
not forgeable links.

Downtime for a key rotation is acceptable (re-auth is the recovery). Push via the existing
`bin/bootstrap-secrets.sh` pattern (`op run … -- npx wrangler secret put HASHING_KEY`).

### 4. Offboarding

To remove a user (hard-delete current assets + stop their Google webhook, keep sent email
history), use the operator CLI:

```bash
read -rs OPTICAL_ADMIN_TOKEN && export OPTICAL_ADMIN_TOKEN   # paste; not echoed, not in history
uv run bin/optical-admin.py offboard <email> --env <env> --yes
unset OPTICAL_ADMIN_TOKEN
```

Never put the token on the command line (it lands in shell history). `op run` with an env
file that maps `OPTICAL_ADMIN_TOKEN` works too.

It wraps `POST /admin/offboard` with `{ "subject": "<email>" }`, which needs an
admin-scoped bearer (`bin/mint-token.py`, `admin` scope) from a `role='admin'` subject.
The CLI echoes the subject, env and host, and refuses before any HTTP without `--yes`.
`--env` resolves through `bin/_env_hosts.py`, so it can only reach that env's host. The
token comes only from `OPTICAL_ADMIN_TOKEN` in the environment (inject it from outside;
it is never written to disk or printed). Offboard is idempotent and audited (`audit_log`,
`source='admin'`). It deletes every owner-scoped row listed `delete` in
`worker/src/lifecycle/owner-scoped-tables.ts`, including the subject's `oauth_tokens`
(so their bearer and refresh tokens die at once) and their solver telemetry (the
`solver_calls` rows keyed on `owner`). Known gap: R2 problem captures
(`problems/<solver_calls.id>.json`, written only when `SOLVER_CAPTURE_PROBLEMS="true"`)
are not swept and survive the offboard. The same `offboardUser` also runs from the
retention sweep (actor `cron-sweep`) and from self-serve deletion (`DELETE /v1/account`,
`source='api'`, actor = the subject); see "Account lifecycle". For a delegated-access
delegate it first stops every push channel their credential armed on a principal's
calendar, while their grant still exists, and deletes both sides' `delegations` rows,
the pending actions they asked for and the feeds they issued (§T "Lifecycle").
A replan or resolve still running when the offboard lands (a debounced webhook
alarm, or a commit's follow-up) can't re-create the `calendar_sync` row: its
sync-token save is refused once the subject has no row, no stored grant and no
active delegation of an active account, and logs `sync_token_save_skipped {owner, path}` (`path`
`webhook` or `resolve`). Other late writes from such a run (a proposed plan,
`solver_calls`, recurrence or meeting task rows) are not guarded yet.

**Which subject.** Pass the subject exactly as `optical-admin.py list-users` shows it.
Matching is case-insensitive (`COLLATE NOCASE` over `users.subject` and
`identity_tokens.account_email`, input trimmed), and the response echoes the STORED subject
that was offboarded. A renamed user's subject is their ORIGINAL (first-sign-in) address,
not the one they sign in with now. An unknown subject is `404 {"error":"unknown_subject"}`
with nothing deleted and no audit row; two stored subjects that differ only in case, with
input matching neither exactly, is `409 {"error":"ambiguous_subject"}` (pass the exact
stored form).

**What offboard removes on the calendar.** Only upcoming work blocks placed by this
deployment, or unstamped legacy ones (where the calendar is still reachable); blocks another
deployment stamped are left alone, and an unstamped legacy block goes only when its task is a
row of this deployment's D1 (§I, "Which deployment owns an event"). Past ones, and meetings booked or moved through Optical,
stay. The deactivated `users` row keeps the email address, role and timestamps (created,
last seen, retention warning, deactivated); `home_tz` and `done_color_id` are nulled.
Offboard stamps `users.deactivated_at` (migration 0043). How long the row and the
address in `audit_log` are kept is `DELETED_ACCOUNT_RETENTION_DAYS`; see "Account
lifecycle", "Purge window".

**Upstream grant revocation (`UPSTREAM_REVOKE_ENABLED`, default off).** With the flag
exactly `"true"`, offboard also revokes the user's grant at the IdP. It runs after the
channel stop and chunk sweep and before the D1 rows are deleted
(`worker/src/auth/upstream-revoke.ts`, log prefix `offboard_revoke`):

- **Google:** the stored refresh token is POSTed to `https://oauth2.googleapis.com/revoke`.
  A 200, or a 400 `invalid_token` (already revoked), counts as success. Any other failure
  logs `offboard_revoke_failed` (token redacted) and never blocks the deletion.
- **Microsoft:** a documented no-op. Entra has no per-app revoke for a delegated grant:
  Optical deletes its tokens, and the user removes the app themselves at
  https://myapps.microsoft.com (work/school) or https://account.live.com/consent/Manage
  (personal). With `MS_PROVIDER_ENABLED` off, a Microsoft subject logs
  `offboard_revoke_skipped`.

Turn it on only in a deployment with its own Google OAuth client. Google's revoke removes
the whole user-to-client grant, so where several deployments share one client, a revoke in
one (a smoke offboard, say) kills that Google account's credential in all of them. With the
flag off, offboard only deletes the stored tokens, as before. The same helper revokes the
just-granted grant when the membership gate refuses a sign-in (§1).

The same CLI also has:

```bash
# Read-only listing (subject, role, is_active, last_seen, retention_warned_at,
# deactivated_at, plus a computed overdue_unwarned) via
# `wrangler d1 execute DB --remote`; no HTTP, no admin token. Inject
# CLOUDFLARE_API_TOKEN from outside. R for overdue_unwarned comes from the env's
# wrangler.toml block (--retention-days N overrides it). Falls back to the
# pre-0043 and then the pre-0041 column set.
uv run bin/optical-admin.py list-users --env <env>
# POST /admin/run-cron?subject=<email>: runs the Monday resolve for ONE subject.
read -rs OPTICAL_ADMIN_TOKEN && export OPTICAL_ADMIN_TOKEN   # paste; not echoed, not in history
uv run bin/optical-admin.py run-cron monday-resolve --subject <email> --env <env>
unset OPTICAL_ADMIN_TOKEN
```

### 5. GO / NO-GO checklist (before authorising a 2nd user)

- [ ] Plans 1–4 merged to the deploy branch.
- [ ] `npx vitest run` green, including `test/merge-gate/multi-user-gate.test.ts`.
- [ ] Owner-isolation suites green: `db-owner-scope`, `handlers-owner-isolation`,
      `resolve-owner-isolation`, `webhook-owner-isolation`.
- [ ] `MEMBERSHIP_ALLOWLIST` set and deployed; `<OWNER>` confirmed `role='admin'`.
- [ ] (If split) `HASHING_KEY` / `ENCRYPTION_KEY` / `HMAC_KEY` Secrets pushed, or the
      `TOKEN_HASH_PEPPER` default consciously accepted.
- [ ] `bin/switch-account.py` is gone (retired); operators use `/admin/offboard` + a fresh
      login per user instead of switching one shared account.

## Account lifecycle: retention, deletion and system mail

### Data retention

How long the short-lived, sensitive data lasts while an account is active:

- **Provider access-token cache** (KV `GOOGLE_TOKEN_CACHE`, both providers): at most 1 h
  per entry. The value is AES-GCM under its own derived key (purpose `identity-access`),
  and the KV key is a keyed hash of the subject, never the email (§O "Provider switch").
- **Unaccepted plans:** 72 h from the resolve, then deleted by the next daily cleanup, so
  at most about 72 h + 24 h.
- **Accepted plans:** the third-party text (`render_snapshot` and `body.warnings`) is
  removed when the plan is accepted; the daily cleanup backfills any row that still has it,
  within 24 h. `body.schedule` and `body.dropped` are kept as the churn and drop baselines.
- **Pending agent actions** (`pending_actions`): payload and summary are blanked within a
  day of expiry (by the first link visit or deferral that sees it, else the daily prune),
  and the row is deleted 7 days after expiry.

Calendar reads ask the provider only for the fields the mappers use (§O "Fields read").
Event descriptions, bodies and locations are never stored, logged or returned. A Graph
delta read does deliver the body and location (delta can't `$select`); the mapper drops
them in memory.

### Retention (`RETENTION_DAYS`)

When `RETENTION_DAYS` (R) is a positive integer, the daily cleanup cron (`0 4 * * *`)
warns, then offboards, active users whose `last_seen` is old
(`worker/src/lifecycle/sweep-inactive.ts`; see "Warning before deletion" below). Unset,
empty, `"0"`, negative or non-integer values make the sweep a strict no-op. A NULL
`last_seen` is never swept. Activity that stamps `last_seen` (and clears any pending
warning, `users.retention_warned_at`):

- OAuth sign-in. This creates or reactivates the row.
- Any request with a valid bearer whose subject has an **active** `users` row, at most once
  per 20 h (`LAST_SEEN_BUMP_THROTTLE_MS`, throttled in the UPDATE's own WHERE so concurrent
  requests are race-safe).
- Submitting an emailed plan-accept form (the POST, whatever the commit outcome).

Viewing the emailed confirm page (GET) does not count, because mail link scanners prefetch
it. The activity bump never creates a row and never reactivates an offboarded user. A
failed bump logs `last_seen_bump_failed` (with `via`: `bearer` or `accept_link`) and the
request still succeeds.

**Warning before deletion (migration 0041, `users.retention_warned_at`).** Each run has two
phases over active users with a non-NULL `last_seen`:

1. **Warn.** Once `last_seen` is older than `max(R − 14, 1)` days and `retention_warned_at`
   is NULL, the sweep emails the user from the system sender (SMTP2GO, never the user's
   mailbox): "your Optical data will be deleted on <D>; sign in or use it to keep it", where
   D is the UTC date of the warning plus 14 days. A successful send stamps
   `retention_warned_at`. A failed send stamps nothing, and the next day's run retries.
   With `SYSTEM_MAIL_ENABLED` off, the sweep stamps without sending and logs
   `retention_warning_unsent` (no address). With mail on but misconfigured
   (`system_mail_misconfigured`), nothing is stamped, so no one is deleted until it is fixed.
   So a recipient whose send keeps failing is retried daily and never auto-deleted.
   The sweep logs `retention_unwarnable {count}` every run (warn level when the count is
   above 0, info at 0, never an address): active users idle longer than R with
   `retention_warned_at` NULL. `bin/optical-admin.py list-users --env <env>` marks those
   rows `overdue_unwarned: true`; it reads R from the env's `wrangler.toml` block, and
   `--retention-days N` overrides that. Look for `system_mail_failed` lines, then fix the
   mail or offboard them manually. If activity lands while the
   warning is being sent, the guarded stamp matches no row: the sweep logs
   `retention_warning_raced` (no subject or address) and writes neither the stamp nor the
   `retention_warned` audit row. The send happens before the stamp on purpose: claiming
   first risks an unwarned deletion if the release write fails.
2. **Delete.** The sweep offboards when `last_seen` is older than R days AND the warning's
   UTC date is at least 14 days before today, so D is the day of deletion. A best-effort
   "your data has been deleted" email follows. Just before each offboard the sweep re-checks
   that user's row; if activity landed in between, it logs `retention_delete_raced` (warn, no
   subject or address) and skips the user.

Date arithmetic:

- R > 14: warning at about R − 14 days idle, deletion at about R days idle (the first sweep
  on D).
- R ≤ 14: warning after 1 full idle day, deletion at about 15 days idle.
- If R is raised after a warning, the deletion waits until `last_seen` is R days old. No new
  warning is sent.

Activity cancels the deletion: a sign-in, any authenticated `/v1` call, or an accept-link
accept clears `retention_warned_at`. While a stamp is set, the bearer bump ignores its 20 h
throttle. Audit actions: `retention_warned` and `sweep_offboard` (actor `cron-sweep`,
`source='cron'`), on top of `offboardUser`'s own `offboard` row.

**Deploy:** apply 0041 BEFORE deploying. `requireBearer` reads `retention_warned_at`, so on
an unmigrated D1 every bearer call fails:
`op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env <env> --remote`.

### Purge window (`DELETED_ACCOUNT_RETENTION_DAYS`, migration 0043)

Every offboard (operator, self-delete, retention) stamps `users.deactivated_at`; a repeat
offboard keeps the first stamp, and any reactivation (sign-in, `touchLastSeen`) clears it.
When `DELETED_ACCOUNT_RETENTION_DAYS` (N) is a positive integer, the daily `0 4 * * *`
sweep (`worker/src/lifecycle/purge-deleted.ts`, called from `sweepInactiveUsers` whatever
`RETENTION_DAYS` is) deletes `users` rows that are still inactive and were deactivated more
than N days ago. In the same D1 batch it replaces that subject in `audit_log.subject` and
`audit_log.actor` with `deleted:` + HMAC-SHA256(hashing key, `audit-pseudonym:` + subject).
The batch re-checks the delete and touches the audit rows only once the `users` row is gone,
so a sign-in landing mid-purge is safe. The pseudonym is stable per subject (its rows still
group together) and can't be reversed without the key. Audit rows are otherwise unchanged,
and the purge itself is audited as `account_purged` under the pseudonym. Logs:
`deleted_accounts_purged {count}`, `deleted_account_purge_raced`,
`deleted_account_purge_failed`; with no hashing key nothing is purged
(`deleted_account_purge_skipped`).

- Unset, empty, `"0"`, negative or non-integer: keep the row and the audit address
  indefinitely.
- Rows deactivated before 0043 have no stamp. The first run with N set stamps them, so they
  are purged N days after that run; a config change never mass-deletes.
- Signing in again after a purge creates a fresh, empty row.
- Both deletion mails and the `deleteAccount` description say what is kept and that the
  deployment's N decides for how long.

**Deploy:** apply 0043 BEFORE deploying. `touchLastSeen` clears `deactivated_at`, so on an
unmigrated D1 every sign-in fails.

### System mail (`SYSTEM_MAIL_ENABLED`)

`SYSTEM_MAIL_ENABLED` (default `"false"`) gates Optical's first-party sender
(`worker/src/mail/system-mailer.ts`): one SMTP2GO HTTP API call
(`POST https://api.smtp2go.com/v3/email/send`) for mail Optical sends as itself. Its
callers are the retention sweep (the warning and the deletion notice) and self-serve
deletion (the confirmation); templates in `worker/src/mail/lifecycle-templates.ts`, plain
text with no URLs. Product mail (replan emails, poll and
booking notices) still goes from the user's own mailbox. It needs the var
`SYSTEM_MAIL_FROM` and the secret `SYSTEM_MAIL_API_KEY`
(`op run … -- npx wrangler secret put SYSTEM_MAIL_API_KEY --env <env>`).

- Flag off (anything but exactly `"true"`): sends are silent no-ops, with no fetch and no log line.
- Flag on but the key or sender missing or a `<set …>` placeholder: an error line
  `system_mail_misconfigured {api_key, from}` (each `set` or `missing`), and the mail is skipped.
- Send failure: `system_mail_failed {status}`, where `status` is the HTTP code, `network`,
  `rejected` (SMTP2GO answered 200 but `data.succeeded < 1` or `data.failed > 0`, or the
  body didn't parse) or `invalid_input` (CR/LF/control characters in the subject or recipient).

Log lines never contain the key, body, subject or recipient. `send` never throws and
returns `{ok}`, so a caller (a sweep, a deletion) proceeds on a failed send.

### Self-serve deletion (`SELF_SERVE_DELETE_ENABLED`)

`SELF_SERVE_DELETE_ENABLED` (default `"false"`) gates `DELETE /v1/account` (op
`deleteAccount`, `worker/src/handlers/account.ts`). The body is strict
`{ "confirm": "<the caller's email, as GET /v1/whoami returns it>" }`, matched
case-insensitively and otherwise exactly (no trimming). Checks, in this order:

- Flag not exactly `"true"`: `404 {"error":"not_found"}`, before auth and before the body is
  read. This is deliberate and differs from the `403 feature_disabled` that polls and the
  booking page return: a disabled deployment does not reveal that the route exists.
- `401`/`403` from the owner gate (missing bearer, no subject).
- `403 insufficient_scope` (`required: "scheduler:write"`) when the bearer lacks
  `scheduler:write`.
- `400 confirmation_mismatch` (or `validation_failed`) when `confirm` is not the caller's
  email. Nothing is deleted.

Only the bearer's own subject is ever deleted. It runs the full offboard (Plan 4 cutover
§4: audit action `offboard`, `source='api'`, actor = the subject; upstream revoke when
`UPSTREAM_REVOKE_ENABLED="true"`), so the caller's bearer and refresh tokens die and the
next call is a 401. Like an operator offboard it keeps the deactivated `users` row (email
address, role and timestamps; `home_tz` and `done_color_id` are nulled) and the
`audit_log` rows, for as long as `DELETED_ACCOUNT_RETENTION_DAYS` says ("Purge window"
above; "keep and disclose": a deployment's privacy policy must say so). An agent-confirm
client (`AGENT_CONFIRM_CLIENT_IDS`, §S) deletes nothing on the call: after these checks it
gets `202 awaiting_confirmation`, and the deletion runs only when the user confirms the
emailed link. A best-effort
confirmation email follows only when `SYSTEM_MAIL_ENABLED` is on. A concurrent double
submit can send two emails and write two audit rows; offboard is idempotent, so neither
call 5xxs.


## Multi-user smoke (scheduler-dev)

`bin/multiuser-smoke.py` exercises the multi-user surface (isolation, resolve
scoping, per-user config/home_tz, fail-closed auth, webhook routing,
offboarding) using two real identities against **scheduler-dev only** — it
hard-refuses any `D1_DATABASE_ID` other than the dev smoke database
(`assert_dev_db`'s `SMOKE_DB_IDS`; prod is denied unconditionally). The same
holds for a Microsoft-provider run — see "Microsoft accounts" below.

The dev deployment serves on `https://scheduler-dev.example.com`
(Workers Custom Domain; the workers.dev URL also still resolves). OAuth flows —
`bin/mint-token.py`, codemode authorize — must use the custom domain: the
federated login's `__Host-` nonce cookie and `OAUTH_ISSUER`-derived callback are
bound to that host, and server-side token exchanges from other Workers only
work across a custom domain (workers.dev worker→worker fetches fail with
Cloudflare error 1042).

Required env (inject via `op run --env-file=.env --`):
`SCHEDULER_URL` (dev host), `A_BEARER`/`A_REFRESH`/`A_EXPECTED_EMAIL`,
the same `B_*` set, and `D1_DATABASE_ID` (the dev db id), plus `CLOUDFLARE_API_TOKEN`
(for `wrangler d1 execute`). No CF_Authorization cookie is required — the harness
authenticates with the bearer alone.

Offline check (no network): `bin/multiuser-smoke.py --self-test`.

Live run: `op run --env-file=.env -- bin/multiuser-smoke.py` (default
`--levels 1,2,3,4,5,6,8,7`: M7 runs last because it kills B's tokens).
Every `/v1/webhook/subscribe` call (M6, M7, M8) must answer
`subscribed: true`; a 200 with `subscribed: false` fails the level. M6 proves
A was not replanned by B's push from the record, not the plan hash (an
identical replan keeps the content hash): A's baseline plan keeps its
`created_at`, `solver_calls` has no `trigger='webhook'` row for A since the
push and at least one for B, and B's replan puts none of its seeded tasks on
the conflict event.
M7 is destructive: it offboards identity B (hard-deletes B's data) and then
only reactivates B's `users` row (`is_active = 1`, `deactivated_at = NULL`).
B's tokens stay dead, so B needs a re-mint (below; the smoke runner offers
it when its queue drains) before any B-dependent level runs again. Before the offboard M7
gives B a row in every table it checks: two tasks, a `[mu-smoke]` template
(active from 2099, so it never generates an occurrence) and project, a feed
and its reveal, the three `config_*` rows, a `pending_actions` row, and one resolve of a blank week,
committed, so `proposed_plans`, `solver_calls` and B's calendar hold
something to purge. B's `calendar_sync` must hold a live channel, and
`oauth_tokens`/`identity_tokens` hold B's sign-in. After the offboard each of
those tables (plus `delegations`) must read 0 for B (re-read up to 5 × 2 s
for D1 lag); `users` shows `is_active = 0`, `deactivated_at` set and
`home_tz` NULL; exactly one `offboard` audit row (actor A, source `admin`)
dates from this run; B's old bearer gets `401 invalid_token` from
`/v1/whoami` and its refresh token `400 invalid_grant`; and the blank week,
read with B's calendar token saved before the offboard, has no
`scheduler_chunk_id` events left. If M7 fails before the offboard, its
teardown deletes the committed chunk events and the seeded rows. M8 backdates B's `calendar_sync.channel_expires_at` in the
target env's D1 and asserts `POST /admin/renew-subscriptions` renewed it the
way that provider does (see "Automatic channel renewal" in section E): on
Google the channel is rotated (new `channel_id`); on Microsoft the Graph
subscription is renewed in place (same `channel_id`, later expiry), except on
UTC Sunday when the sweep forces the rotate path so the webhook secret still
cycles weekly (`m8_renewal_verdict` in `bin/multiuser-smoke.py`). Record/compare baselines with
`--baseline-record` / `--baseline-check`.

Locally (no credentials): `uv run bin/local-smoke.py --provider both
"multiuser-smoke.py --provider {provider}"` runs M1–M8 against the fake
(about 75 s per provider, most of it the local D1 CLI). Each job gets its own
stack and a fresh headless mint, so M7's dead B needs no re-mint: the next
job's stack mints B again. M6 and M7 bound their D1 reads by a `t0` taken on
the harness's own clock under `SMOKE_TARGET=local`, which is the stack's
virtual clock; the local D1 CLI's SQLite `now` is wall time and would miss
every row. M6 is the step that proves the fake's push delivery: with the
fake's `webhook_drop` quirk on, M6 fails ("B's calendar push did not replan
B within 120s"); the mutation table's `webhook-drop-multiuser` row pins it
(`uv run bin/local-smoke.py --mutate webhook-drop-multiuser --provider both`).

### Microsoft accounts

`--provider microsoft` runs the same ladder with A and B both signed in as
Microsoft accounts (Outlook calendars, driven through Graph) — against dev,
which must have `MS_PROVIDER_ENABLED = "true"` and the Microsoft vars set
under `[env.dev]` first (§O "Microsoft smoke on dev"). Both letters must be
the same provider; there is no mixed-provider run.

Preflight checks each identity's `/v1/whoami` provider against `--provider`
and refuses to start on a mismatch. If the deployed worker predates the
`provider` field on whoami (pre WP0), that check can't run — preflight
prints one stderr line per identity (`identity A: whoami has no provider
field — provider guard skipped …`) and continues rather than blocking; in
that case a Google bearer accidentally run under `--provider microsoft`
won't be caught until it 401s against Graph partway through the ladder.

**Minting A and B.**

```bash
eval "$(bin/mu-smoke-login.py A B --provider microsoft --url https://scheduler-dev.example.com \
  --email-a "$MS_A_EXPECTED_EMAIL" --email-b "$MS_B_EXPECTED_EMAIL")"
```

mints both identities in one go, prompting for each Microsoft sign-in in
turn (InPrivate/incognito is recommended so the second account doesn't
inherit the first's session). On a first-ever mint neither
`$MS_A_EXPECTED_EMAIL` nor `$MS_B_EXPECTED_EMAIL` exists yet — substitute the
literal addresses instead; on a re-mint (e.g. after M7) those vars are
already sitting in the shell from the earlier mint, so reusing them avoids
retyping. Pass `--email-a`/`--email-b` explicitly either way: `resolve_emails`
(`bin/mu-smoke-login.py`) resolves each letter in this order — the explicit
`--email-<l>` flag, then the PROVIDER-SCOPED env var (`MS_<L>_EXPECTED_EMAIL`
under `--provider microsoft`, plain `<L>_EXPECTED_EMAIL` under google), then
the smoke-runner config's cast for that provider (`[microsoft].<l>` /
`[google].<l>`), then an empty string that leaves the caller to prompt. It
never falls back to the plain `<L>_EXPECTED_EMAIL` family under
`--provider microsoft`, so a shell that already holds a Google cast can't
leak a Google address into a Microsoft mint — but the explicit `--email-a`/
`--email-b` form above is still the clearest one to use when you're not
sure what's already resolving from env or config. This prints `MS_A_*` /
`MS_B_*` env vars, not plain `A_*` / `B_*` — the Microsoft letters export
under a distinct family so a single shell can hold a Google cast and a
Microsoft cast at the same time (see internal design notes,
Decision 3). Running the harness through `smoke-runner.py` projects
`MS_<L>_*` onto plain `<L>_*` automatically; a **direct** invocation
(bypassing the runner) must map the full target triple by hand before
running — `SCHEDULER_URL`, `D1_DATABASE_ID`, `SMOKE_WRANGLER_ENV`, and each
letter's bearer/refresh/email/client-id:

```bash
SCHEDULER_URL=https://scheduler-dev.example.com \
D1_DATABASE_ID=REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID \
SMOKE_WRANGLER_ENV=dev \
A_BEARER=$MS_A_BEARER A_REFRESH=$MS_A_REFRESH A_EXPECTED_EMAIL=$MS_A_EXPECTED_EMAIL A_CLIENT_ID=$MS_A_CLIENT_ID \
B_BEARER=$MS_B_BEARER B_REFRESH=$MS_B_REFRESH B_EXPECTED_EMAIL=$MS_B_EXPECTED_EMAIL B_CLIENT_ID=$MS_B_CLIENT_ID \
op run --env-file=.env -- bin/multiuser-smoke.py --provider microsoft --levels 1,2,3,4,5,6,8,7
```

Set every one of those explicitly rather than relying on values left in the
shell from an earlier (e.g. Google) campaign: `assert_env_consistent` only
checks that `SCHEDULER_URL` and `D1_DATABASE_ID` name the same env, not that
each letter's bearer belongs to the Microsoft cast (preflight's whoami check
catches that, one letter at a time).

**M6 gate.** M6 (per-user webhook routing) asserts that a push on B's
calendar replans only B, which on Microsoft rides a Graph change
notification reaching a consumer-mailbox (MSA) subscription — a path that
has never been confirmed live. Before running M6 under `--provider
microsoft`, `ms-smoke` step 4 (webhook replan on Graph) must be green on the
current dev build. There is no `SKIP` mechanism in the harness itself — an
unconfirmed M6 doesn't auto-skip, it just fails (or worse, hangs the full
120s wait for a replan that Graph never delivers) — so the gate is manual:
until `ms-smoke` step 4 is confirmed green, drop `6` from `--levels` by hand
(e.g. `--levels 1,2,3,4,5,8,7`) rather than running the full default ladder
and treating an M6 failure as a real regression. Outcome: **not yet run** —
record the result of the `ms-smoke` step 4 check and the first Microsoft M6
attempt once both happen.

**Re-minting B after M7.** M7 (offboard) revokes B's OAuth tokens under any
provider — under `--provider microsoft` the calendar-side cleanup in that
same path also runs, because `MS_PROVIDER_ENABLED` is on for dev. Re-mint B
before running any B-dependent level again:

```bash
eval "$(bin/mu-smoke-login.py B --provider microsoft --url https://scheduler-dev.example.com)"
```

Through the smoke runner, accept its sign-in offer when the queue drains,
or focus B's identity row and press `m`: it runs the same login without
leaving the runner ("Signing in from inside the runner", Auth model).

## Per-user busy `.ics` feed

A per-user iCalendar feed of *immovable* commitments (real meetings + pinned
tasks) as opaque `SUMMARY:Busy` blocks. Movable tasks are deliberately omitted —
that time is flexible and optical replans around bookings. Authed only by a
secret URL token (same trust model as a Google secret iCal address).

### Enable / disable (wholesale)
- **Rolled out 2026-07-24**: `CALENDAR_FEED_ENABLED` is `"true"` in both
  `scheduler-dev` and prod `wrangler.toml`. Set it to `"false"` / unset to
  disable in either environment.
- When OFF: `GET /cal/<token>/busy.ics` returns 404; the `/v1/calendar-feeds`
  endpoints return 403 `feature_disabled`.

### Endpoints (per user, Bearer auth)

Multiple named feed endpoints per user, each with its own secret URL and an
optional list of **title-reveal regexes** (full-match, case-sensitive,
compiled `^(?:p)$`). A matching event title is shown verbatim in that
endpoint's feed instead of `Busy` — unless the title contains an
email/URL/meeting-link/phone pattern, in which case it silently stays `Busy`
(the feed never 502s over a title). Other endpoints still show `Busy`.

- `POST /v1/calendar-feeds` `{label, reveal_regexes?}` → endpoint + `reveal_url`.
- `GET /v1/calendar-feeds` → active endpoints incl. `pending_reveal` status.
- `PATCH /v1/calendar-feeds/:id` → edit label/regexes (secret untouched).
- `POST /v1/calendar-feeds/:id/regenerate` → rotate secret (old URL dies NOW),
  fresh `reveal_url`.
- `DELETE /v1/calendar-feeds/:id` → revoke.

Caps: 10 active endpoints/user, 20 patterns/endpoint, 256 chars/pattern.

**Secret delivery — single-use reveal URL.** The API never returns the feed
URL. Create/regenerate stage the URL (AES-GCM-encrypted, purpose
`feed-reveal`) behind `GET /cal-reveal/<token>` — an HTML page whose
**Reveal secret** button POSTs and shows the feed URL exactly once. GET never
consumes (prefetch-safe). TTL 1 hour; consumed/expired reveals return 410 and
the ciphertext is nulled. Lost secret ⇒ regenerate; recovery is impossible by
design. An unopened reveal that expires leaves the endpoint's live secret
known to nobody — regenerate to get a working URL.

### Troubleshooting a dead feed
- 404 on the feed URL: endpoint revoked, secret rotated, or the flag is OFF.
  Re-issue via `POST /v1/calendar-feeds/:id/regenerate` (fresh reveal URL) or
  create a new endpoint via `POST /v1/calendar-feeds`. An admin rebind revokes
  every feed of the account (§S "Admin rebind"); create new endpoints after one.
- 502: the upstream Google fetch failed or the output leak-guard tripped (check
  Workers logs for `calendar feed output guard blocked response`).
- Empty `VCALENDAR` (no `VEVENT`): the user has no meetings and no *pinned*
  tasks in the next 8 weeks — expected; movable tasks never appear.
- Reveal link shows "Link expired": already opened, older than 1 h, or
  replaced by a newer regenerate. `POST /v1/calendar-feeds/:id/regenerate`
  for a fresh link.
- A title that should reveal shows as Busy: the regex must FULL-match the
  exact title (case-sensitive), and titles containing emails/URLs/meeting
  links/phone numbers are always masked. Check `GET /v1/calendar-feeds` for
  the endpoint's active patterns.

## J. Owned movable meetings

This feature imports meetings the signed-in user *organises* as `tasks` rows
(with `context:"meeting"` and `source.kind:"meeting"`) and allows the scheduler
to relocate them to slots where every *constraining* attendee is free. Which
attendees constrain placement is governed by the **attendee-enforcement policy**
(default `not_declined` — see "Attendee enforcement" below); it is no longer
hard-wired to accepted-only.

### Enabling the feature

**Gate flag (per-env, in `wrangler.toml`):**

```toml
# Under the target environment's [vars] block (e.g. [env.dev]):
OWNED_MEETINGS_ENABLED = "true"
```

Deploy after setting the flag; until deployed meetings import as immovable
(today's behaviour). There is no code-path difference for the operator — the
flag is read once per resolve.

**Tunables (both optional; defaults match the plan spec):**

| Var | Default | Meaning |
|---|---|---|
| `MEETING_MIN_NOTICE_MINUTES` | `1440` (24 h) | Moves are never proposed within this many minutes of the meeting's current start. |
| `MEETING_CHURN_MULTIPLIER_CAP` | `20` | Maximum churn-penalty multiplier for a meeting, relative to an equivalent-duration deep-work task. |
| `MEETING_COMMIT_STABILITY_MINUTES` | `60` | After Optical commits a meeting *move*, the meeting is held at its new slot for this many minutes (cascade stability — see "Cascade stability" below). |

### Re-consent requirement (`calendar.freebusy` scope)

Owned meetings need the `calendar.freebusy` OAuth scope to check whether
constraining attendees are free at candidate slots. Existing accounts connected
before the feature was deployed **do not** have this scope in their stored
refresh token. Until they re-consent, the free/busy query returns a 403 and
every owned meeting **degrades to immovable** for that resolve — it is dropped
from the movable set and stays frozen at its real slot (an `external_pinned`
busy block, reusing the imminent/stability freeze path), so it is never
relocated and never re-notified.

**Degrade-to-immovable is per-meeting and applies to *any* unreadable
free/busy**, not just the missing-scope case. If even one constraining attendee
(per the enforcement policy) reads back as an error — missing scope (403), a
private/`notFound` calendar, a transient upstream error (5xx), or a thrown query
that leaves the free/busy map empty — that meeting is frozen for the resolve
rather than moved blind. A per-meeting `<summary>: attendee_availability_unknown`
warning is surfaced in the resolve response / plan `warnings`; a later resolve
where free/busy reads cleanly will promote the meeting again.

**An EMPTY constraining set freezes the meeting too.** If *no* attendee's
`responseStatus` falls inside the effective enforcement policy — an
`accepted`/`accepted_or_tentative` policy where nobody has accepted yet, or an
attendee whose `responseStatus` Google omitted, which is outside every policy —
then no free/busy is queried at all. That reads as "nobody's availability is
known", not "nobody's availability matters": the meeting is frozen on the same
path, with the same `attendee_availability_unknown` warning and
`movable_verdict.reason = "no_constraining_attendees"`. Without this, the
availability mask degenerates to plain business hours and the solver relocates
the meeting anywhere in the week. Note the enforcement policy therefore only
ever *narrows* what can move: switching an account from `not_declined` to
`accepted` does not free up more meetings, it holds more of them. With
`GROUP_COST_MOVES_ENABLED` on, every readable Optical attendee constrains
whatever the policy, so a meeting with one is never empty this way
(§"Group-cost moves").

This warning is **normal operation, not a fault**: any meeting with external
attendees (whose calendars this account can never read) produces it on every
resolve. There is nothing to fix on our side — visibility is governed by the
attendees' calendar sharing — so a steady stream of these warnings is not an
incident, and no remediation should be suggested to the user. The meeting
simply stays where it is.

**The freeze is now also persisted.** Every resolve stamps
`body.movable_verdict = {at, ok, reason}` on each meeting task in its window —
`ok:false` for every freeze path (unreadable free/busy, no constraining
attendee at all, imminent notice, commit stability, an off-grid start, an
empty availability mask, a missing event, a found meeting), `ok:true` on a
genuine promotion. The warning above is per-resolve and transient; the verdict is
durable, and it is what the booking page reads before offering a meeting's time
(see "What is offered as bookable"). Nothing in planning consumes it — the
promotion decision is still made fresh each resolve — so a failed stamp is
logged (`dbg_movable_verdict_stamp_failed`) and never fails the resolve.

**Movable verdict reasons** (`MovableVerdictReason`,
`worker/src/meetings/movable-verdict.ts`):

| `reason` | Meaning |
|---|---|
| `event_missing` | The meeting's task row outlived its calendar event (deleted or cancelled). Only for a row whose start marker is outside the window: the sync cancels an in-window row whose event is gone before promotion (see "Meeting length is the calendar's"). |
| `not_owned_movable` | The row's event isn't an owned movable meeting (forged, or the event changed since import); logs `meeting_promotion_refused`. Only for a row without an in-window start marker, for the same reason. See "Known v1 limitations". |
| `imminent_notice` | Starts within `MEETING_MIN_NOTICE_MINUTES`. |
| `commit_stability` | Committed-moved within `MEETING_COMMIT_STABILITY_MINUTES` (§"Cascade stability"). |
| `off_grid_start` | Its live start is off the 15-minute grid (10:05, e.g. Outlook's "start meetings late"). The solver places on the grid, so it can't keep the meeting at 10:05, and a stay at 10:00 would commit as a move that notifies every attendee: held where it is, a busy block, as before owned meetings. Applies only to a meeting that would otherwise be promoted: every other freeze reason wins (it is checked last, after `no_availability_windows`, and its attendees are in the free/busy read as before). With the flag on or off, and in read-only prepares in the same order. An off-grid end alone (a 25-minute meeting) is still promoted. Before this, promoting such a meeting failed the whole week's resolve. |
| `attendee_availability_unknown` | A constraining attendee's free/busy was unreadable. |
| `no_availability_windows` | The availability mask came back empty. |
| `no_constraining_attendees` | No attendee constrains the meeting under the enforcement policy; held as if unreadable. With `GROUP_COST_MOVES_ENABLED` on, a readable Optical attendee always constrains, so this needs a meeting with none (§"Group-cost moves"). |
| `group_placed` | The meeting find booked it (`optical_find` private extended property). Never moved for fit and never offered by the booking page. With `GROUP_COST_MOVES_ENABLED` off it is frozen at its slot by every resolve; with it on it is frozen unless displaced, and then moves at group cost (§"Group-cost moves"), still with this verdict, even in a plan that moves it. §U "The found meeting is frozen unless displaced". |

`body.warnings` keeps these machine codes (smoke + tests assert them); the
accept page and replan email translate them to end-user copy at render time
(`humanizeWarning` in `worker/src/diff/render-diff-calendar.ts`).

> Regression note: an earlier build surfaced the warning but still treated the
> unknown attendee as constraint-free, so meetings with unreadable free/busy were
> relocated anywhere in the week (prod incident 2026-06-26, before the organiser
> re-consented). The freeze above is the fix; the
> `freezes the meeting when …` cases in
> `worker/test/planning/resolve-meetings.test.ts` guard it.

**How to trigger re-consent for an account:**

1. Open a browser and navigate to
   `https://<subdomain>.<zone>/oauth/authorize?client_id=<pkce-client-id>&...`
   using the same flow as the initial mint:
   ```bash
   ./bin/mint-token.py --url https://<subdomain>.<zone> --client-id smoke-cli
   ```
2. The Google consent screen will now show the additional
   "See free/busy information" permission. Accept it, and leave every other
   box ticked: the re-consent must grant every requested scope, because a
   partial grant is refused at sign-in in every deployment ("Permissions
   needed", see Diagnostics). The degrade-to-immovable above applies only to
   stored grants that predate `calendar.freebusy`.
3. The new refresh token (persisted in `identity_tokens`) includes the scope; on
   the next resolve, owned meetings that were previously immovable will become
   eligible for relocation.

The dev smoke `--levels owned-meetings` does not test re-consent: it reports
SKIP (see "Regression smoke (`--levels owned-meetings`)" below).

### Attendee enforcement (which attendees constrain placement)

When relocating an owned meeting, Optical subtracts the free/busy of a set of
attendees from the candidate availability mask: a slot is only offered if every
attendee in that set is free. **Which** attendees are in that set is the
*attendee-enforcement policy*:

| Value | Constrains |
|---|---|
| `accepted` | Only attendees who **accepted**. (Reproduces the original review-4C behaviour.) |
| `accepted_or_tentative` | Accepted **plus** tentative. |
| `not_declined` *(default)* | Everyone who has **not declined** — accepted, tentative, **and** not-yet-responded (`needsAction`). |

In every case, resource rooms, the organiser's own copy (`self`), and declined
attendees are **never** counted.

**Resolution order (per meeting):**

```
task.attendee_enforcement  ??  account default (config_meeting_policy)  ??  "not_declined"
```

- **Per-meeting override** — set `attendee_enforcement` on the meeting's task via
  `PATCH /v1/tasks/<task-id>` (`"accepted" | "accepted_or_tentative" |
  "not_declined" | null`). `null`/omitted falls back to the account default. The
  field is preserved across calendar syncs (sync only refreshes
  title/duration/start). Ignored on non-meeting tasks.
- **Account default** — stored in the `config_meeting_policy` table, keyed by
  `owner_subject`, with `'__default__'` as the instance-wide default (seeded
  `{"attendee_enforcement":"not_declined"}`). The loader resolves own-row-else-
  `__default__`-else-hardcoded-`not_declined`, mirroring `config_business_hours`.
  An operator sets a per-user default with a D1 upsert:
  ```bash
  op run --env-file=.env -- npx wrangler d1 execute DB --env dev --remote \
    --command "INSERT INTO config_meeting_policy (owner_subject, body) VALUES ('<subject>', '{\"attendee_enforcement\":\"accepted\"}') ON CONFLICT(owner_subject) DO UPDATE SET body=excluded.body"
  ```
- **Read the effective default** — `GET /v1/meeting-policy` (owner-scoped bearer)
  returns `{ "attendee_enforcement": "<value>" }`: the caller's own configured
  value, else the instance default.

This **overturns review 4C** as the default: a `needsAction` attendee who is
actually attending now constrains placement, so the meeting will not be moved
onto their busy block. The old accepted-only behaviour remains available
per-meeting via `attendee_enforcement: "accepted"`.

### Cascade stability (`MEETING_COMMIT_STABILITY_MINUTES`)

Accepting a plan that moves a meeting patches the Google event with
`sendUpdates=all`, which **resets every attendee's RSVP to `needsAction`**. The
commit also fires the organiser's calendar webhook, triggering a fresh resolve.
Under the `not_declined` default those just-reset attendees still constrain, but
under `accepted`/`accepted_or_tentative` their busy momentarily stops being
enforced — either way, re-resolving the meeting immediately after its own commit
risks proposing a *second* move before RSVPs settle (a cascade).

To prevent this, `commitPlan` stamps `last_committed_move_at` on a meeting's task
row **only when the calendar time actually changed** (never on a no-op commit).
`resolve` then excludes any meeting stamped within
`MEETING_COMMIT_STABILITY_MINUTES` (default 60) from the movable set: it stays an
`external_pinned` busy block at its committed slot, reusing the existing frozen-
meeting path. After the window elapses the meeting becomes movable again.
`last_committed_move_at` is a system column (like `scheduled_for`): never in the
task body, never PATCHable.

### Pinning a meeting (opt-out of relocation)

Owned meetings are imported as ordinary `tasks` rows. To prevent the scheduler
from ever moving a particular meeting, set a hard pin on it:

```bash
curl -X PATCH https://<subdomain>.<zone>/v1/tasks/<task-id> \
  -H "authorization: Bearer $SCHEDULER_BEARER" \
  -H "content-type: application/json" \
  -d '{"pinned_at":"<current-start-ISO>"}'
```

A hard pin locks the meeting to its current slot, exactly like pinning any
other task. The `OPTICAL_MEETING_TASK_ID_KEY` extended property on the Google
Calendar event (`optical_meeting_task_id`) links the event back to its task row
and is how the harness (and the worker) identifies scheduler-owned meeting
tasks.

### Accept and attendee notification

Moves are **proposed** by `/v1/resolve` — they appear in the plan diff email
with the `moved-to` role. The Google event is only **patched** (start moved,
live length kept, `sendUpdates=all`) after the user explicitly accepts the plan via
`POST /v1/plans/<plan_hash>/accept` or the Accept link in the email. Attendees
therefore receive a single calendar update from the organiser's account, not
from Google's scheduler, once the human confirms the move.

### Meeting length is the calendar's (SR-04)

A meeting row's identity and length come from its calendar event, so a client
can't stretch a real meeting (and notify every attendee) by editing the row.

- **Locked fields.** `PATCH /v1/tasks/{id}` on a meeting row that changes
  `title`, `context`, `duration_minutes`, `chunks`, `group_policy` or
  `earliest_start` is refused as a whole with
  `400 {"error":"invalid_meeting_patch","fields":[…]}`, naming every such
  field; nothing is written. Echoing a stored value back unchanged passes
  (GET-modify-PATCH). `source` keeps its own `400 invalid_source`.
  `priority`, `must_include`, `attendee_enforcement`, `pinned_at`,
  `deadline`, `preferred_windows`, `dependencies`, `location` and `status`
  stay writable. Change a meeting's time or length in the calendar.
- **Resolve reloads after the sync.** Every meeting row the resolve plans
  comes from the task reload after `syncOwnedMeetings` (refreshed title,
  length and start marker; a row the sync cancelled drops out), never the
  pre-sync load (`planning/prepare-problem.ts`).
- **The solver uses the live length.** A promoted meeting's chunk length and
  the plan entry's end come from the live event, whatever the row says
  (`planning/build-problem.ts`).
- **Commit moves only the start.** A moved meeting is patched to the plan's
  start plus its live length (`sendUpdates=all`); one whose start is
  unchanged is not touched, whatever the plan's end says. When the plan's
  length differs from the live one it logs `commit_meeting_length_kept
  {taskId, planned_minutes, live_minutes}`; when the live length can't be
  read the move is skipped (fails closed, `commit_meeting_length_unreadable
  {taskId}`).
- **Behaviour change.** Because resolve plans the post-sync rows, an
  in-window meeting row whose event is gone is cancelled by the sync before
  promotion; `event_missing`, `not_owned_movable` and
  `meeting_promotion_refused` now appear only for a row without an in-window
  start marker.
- **Smoke pin.** `bin/meeting-smoke.py` checks it in every scenario:
  `resolve_and_gate` PATCHes the meeting's `duration_minutes` + 15 and
  expects `400 invalid_meeting_patch` naming it, a GET still showing the old
  length and an echo PATCH answering 200; `verify_committed_move` asserts the
  moved event keeps `MEETING_DURATION_MIN`.

### Group-cost moves (`GROUP_COST_MOVES_ENABLED`)

Without this flag a meeting move is decided by what it costs the
**organiser**, among slots the constraining attendees have free. With it, a
move of a meeting that has an Optical attendee is decided by what it costs
**everyone**: each Optical attendee's own week is priced, as the meeting find
(§U) prices a new meeting, and the find's cost policy
(`MEETING_FIND_COST_POLICY`) chooses the slot. Plan:
internal design notes; code:
`worker/src/group-moves/`.

**Flag.** Exactly `"true"` enables, and only with
`OWNED_MEETINGS_ENABLED="true"` (`group-moves/config.ts`); independent of
`MEETING_FIND_ENABLED`. `"true"` in the smoke deployments, `"false"` in prod
and the trial, stated in every `wrangler.toml` vars block and pinned by
`test/config/group-moves-flag.test.ts`. No migration. Off is today's
behaviour byte for byte, including who constrains, commit, and the task
fields (`group_placement` and `meeting_attendees` are neither written nor
returned), with one exception that is a crash fix and rides with any flag:
an owned meeting with an off-grid start that would be promoted is frozen
`off_grid_start` instead of failing the week.

| Var | Default | Notes |
|---|---|---|
| `GROUP_MOVE_HOURLY_LIMIT` | 12 | placements (not memo reuses) per organiser per rolling hour, counted over `group_move` audit rows; "0" = none (every candidate takes its fallback) |
| `GROUP_MOVE_MAX_PER_RESOLVE` | 3 | placements in one resolve; the rest take their fallback (`per_resolve_cap`) |
| `GROUP_MOVE_WALL_BUDGET_S` | 15 | all placements of one resolve, reads included; may be fractional; "0" = always fall back |
| `GROUP_MOVE_REUSE_MINUTES` | 60 | memo lifetime; "0" = never reuse |
| `GROUP_MOVE_FIT_COOLDOWN_HOURS` | 24 | after a committed fit move, before that meeting may fit-move again; "0" = none |
| `FOUND_MEETING_MIN_NOTICE_MINUTES` | 1440 | a found meeting starting sooner is not moved (ordinary meetings keep `MEETING_MIN_NOTICE_MINUTES`) |
| `GROUP_MOVE_SHORTLIST` | unset → the find's `MEETING_FIND_SHORTLIST` | slots priced exactly; floor 2 |
| `GROUP_MOVE_PASS_TIME_LIMIT_MS` | unset → the find's `MEETING_FIND_PASS_TIME_LIMIT_MS` | per engine pass |
| `GROUP_MOVE_ATTENDEE_HOURLY_CALLS` | unset → the find's `MEETING_FIND_ATTENDEE_HOURLY_CALLS` | calls on one person's credential, find and group-move reads summed; over it the person is `limited` |

Unset or unparseable → the default, negative → 0. Only the flag is in
`wrangler.toml`; a change is an edit and a redeploy.

**Who is priced and who constrains (flag on).** The resolve's own prepare
looks up, in one D1 query, which non-declined attendees of its promoted and
found meetings are Optical users here (the find's test: the current sign-in
address of exactly one active member account). Every Optical attendee the
organiser's credential can read is **priced** and **constrains** the meeting
with their hard busy, whatever `attendee_enforcement` says. Every other
attendee constrains exactly as the policy names them, as today, and carries
no cost (calendar-only). An Optical attendee the organiser can't read is an
ordinary attendee. So under an `accepted` or `accepted_or_tentative`
policy a meeting nobody has accepted that has an Optical invitee is movable
with the flag on (`ok:true`, and the booking page may offer its time, §K),
and frozen as `no_constraining_attendees` with it off. A
failed lookup degrades to today's sets (`group_optical_lookup_failed
{meetings, error}`). A found meeting's attendees join the guests' free/busy
query only when it could be displaced this resolve (its slot overlaps the
organiser's hard busy, it is past `FOUND_MEETING_MIN_NOTICE_MINUTES` and
outside the commit-stability hold), so an undisplaced found meeting costs no
read. If that query throws, a displaced found meeting with attendees stays
frozen (`availability_read_failed`, warned `attendee_availability_unknown`)
and is not read a second time. Read-only prepares (a find pricing someone)
stay today's.

**Which meetings can be candidates.** A meeting is a candidate only if it
starts at or after the later of the window's placement floor and now
(rounded up to the quarter) plus its notice (`MEETING_MIN_NOTICE_MINUTES`,
or `FOUND_MEETING_MIN_NOTICE_MINUTES` for a found meeting). In a week that
hasn't started, the notice has usually run out, so Monday's meetings are
eligible.

| Meeting the user organises | Not displaced | Displaced (the organiser's hard busy overlaps it) |
|---|---|---|
| Ordinary, has an Optical attendee | moves only if the organiser's solve proposes it **and** the group ranks the new slot strictly ahead of staying | moves to the group's best slot |
| Ordinary, no Optical attendee | today | today |
| Found (`optical_find`) | frozen (`group_placed`), never moved for fit | moves to the group's best slot |

A pinned meeting is left to the solve: never a candidate, never held.

**Propose, then price.** `runResolve` hands its solve to
`group-moves/orchestrate.ts`:

1. **Memo pre-apply.** A fresh memo (below) whose fingerprint still matches,
   and whose slot is inside the window, past the notice and clear of the
   organiser's hard busy, constrains the meeting before solve 1 and is not
   priced again: no audit row, no attendee read, one `group_move
   {reused:true}` line.
2. **Solve 1**, exactly today's call when no memo applied.
3. **Candidates**: displaced found meetings, plus the group-eligible meetings
   solve 1 moved, tagged `displaced` (the live slot overlaps hard busy) or
   `fit`. None, the common case: solve 1 is the answer and nothing else
   happens.
4. **Placement**, up to `GROUP_MOVE_MAX_PER_RESOLVE`, displaced found first,
   then displaced ordinary, then fit by start. Each candidate goes through
   the find's placement core (`placeGroupMove`, in-process leaves only),
   priced against the organiser's week as solve 2 will see it so far
   (earlier winners in place, every other group-eligible meeting held). A
   fit candidate's current slot is always priced exactly and a move must
   rank strictly ahead of it (a tie holds); a displaced meeting's current
   slot is not a candidate. Outcome: `move`, `hold` (`stay_wins`,
   `cooldown`) or `fallback`.
5. **Solve 2**: winners constrained to one window, every other
   group-eligible meeting held at its slot, except a displaced ordinary one
   on fallback, which keeps its full mask (today's organiser-only move). A
   found winner is promoted with its own notice floor; its verdict stays
   `group_placed`. Skipped when solve 1 already satisfies those constraints.

**Fallbacks** (`group_move` `reason`): a fit candidate that can't be priced
is **held** at its slot for this resolve; a displaced ordinary meeting takes
**today's organiser-only move** inside its mask; a displaced found meeting
**stays frozen**. Reasons: `rate_limited`, `wall_budget`, `per_resolve_cap`,
`attendee_unreadable` (a participant the policy names, or any attendee of a
found meeting, can't be read), `availability_read_failed` (transiently),
`no_constraining_attendees` (attendees, but none left to constrain or price
it, so it never moves on the organiser's cost alone), `no_common_slot`
(every grid start in the window was priced and none works for everyone),
`shortlist_infeasible` (the `GROUP_MOVE_SHORTLIST` starts priced were all
infeasible, but other grid starts were never tried), `organiser_unpriced`
(no option the organiser was priced exactly for), `no_ical_uid`, `error`.
An Optical attendee whose own credential can't serve is priced
calendar-only and the placement continues. A displaced meeting with
`no_common_slot` warns `"<title>: unresolved_clash"` (§U "Unresolved
clash"); `shortlist_infeasible` takes the ordinary fallback with no warning,
memo or notice. A displaced found meeting held for an unreadable attendee,
or for a failed read, warns `attendee_availability_unknown`.

**Resolve-level fallback** (`group_move_resolve_fallback {stage, reason,
trigger}`), so no meeting moves unpriced while a safer answer exists:

| `stage` | When | Then |
|---|---|---|
| `memo` | solve 1 with remembered decisions is unsat, errors, throws, or leaves a constrained meeting off its slot | the applied memos are cleared and the resolve starts again from the unconstrained problem |
| `placement` | anything throws while pricing or building solve 2's problem | the **hold problem**: every group-eligible meeting at its live slot, a displaced ordinary one with its full mask, a displaced found one frozen; no winner moves, fit holds and clashes are still remembered |
| `solve2` | solve 2 is unsat, errors, throws, or leaves a constrained meeting off its slot | the hold problem, as above |
| `hold` | the hold problem fails too | solve 1's answer; only clashes are remembered |

So a resolve solves once normally, twice when it re-solves, and at most four
times (§G).

**The memo** (`tasks.body.group_placement`, server-written). `{at, kind:
"fit"|"displaced", from, to, fingerprint, certified, attendees, optical,
recheck}` plus two facts, `committed_at` (the last committed **fit** move,
which drives the cool-down) and `warned_fingerprint` (the last clash
mailed). `to == from` is a hold, or, for `kind:"displaced"`, an unresolved
clash (no slot decided). `recheck` is commit's snapshot (below): per
participant, keyed by an HMAC of the address (never the address), the busy
the resolve saw over the chosen slot. Fingerprint: an HMAC under the
deployment's hashing key of the occurrence, the current slot, the
participant set, the kind and the hard busy overlapping it, so a stored or
returned fingerprint can't be brute-forced for addresses. A hashing-key
rotation changes every fingerprint: each memo is priced once more and each
live clash is mailed once more. The memo's `optical` count is returned on
task reads, so it discloses how many of the meeting's attendees are Optical
members here. While a memo is younger than `GROUP_MOVE_REUSE_MINUTES` and its
fingerprint matches, the next resolve reuses it instead of pricing: during a
webhook burst the steady state is one solve and no attendee read. A
remembered clash is not priced again either: the meeting takes its fallback
and the warning repeats with the stored fingerprint (no audit row, so no
limit spend).

Memo writes are batched after the plan insert and the supersede, each gated
on that plan still being stored, so a decision is only remembered beside the
plan that carries it. A move with its snapshot, or a fit hold, is stamped
only when the served plan honours it; a stored decision the served plan
contradicts is cleared; a reused decision the plan serves is written back
unchanged (not re-dated, so the reuse window isn't extended). All of them
touch `$.group_placement` alone with `updated_at` untouched, never write
`committed_at`, and keep the stored facts. `PATCH /v1/tasks/{id}` and the
meeting sync rewrite the whole body, so they take the memo from the row at
write time, in SQL (`group-moves/memo-sql.ts`), never from their earlier
read. With the flag on, task responses (`getTask`, `listTasks`,
`updateTask`) return the memo without `recheck`; `updateTask` accepts an
echo of it (GET-modify-PATCH) and refuses any other value with `400
invalid_meeting_patch {fields:["group_placement"]}`. With the flag off the
memo is never returned and `updateTask` refuses the key, an echo included,
exactly as before group-cost moves: the request validator's 400 for an
unrecognized key (`{success:false, error:{issues, name:"ZodError"}}`). A
memo stored while the flag was on stays in the row, hidden and inert, and
shows again when the flag returns. `createTask` and a template's
`task_body` always refuse the key.

**Commit re-checks every group move** (flag on; commit reads the flag as
the resolve does). Before moving a meeting whose memo
names this move, commit reads the snapshot's participants (matched to the
live event by the same HMAC; declined entries skipped, attendees added since
not read) over the new slot on the commit's own credential, one free/busy
read, and refuses only busy that is **new** since the decision (not covered
by that participant's snapshot plus the meeting's own current slot). New
busy, an unreadable participant or a failed read skips that one move; the
rest of the plan commits, the memo is cleared and the next resolve decides
again. Log `commit_group_move_stale {taskId, reason: busy | unreadable |
read_failed | no_snapshot, participants, busy, unreadable}`. `no_snapshot`
covers a memo with no snapshot or an unmatchable entry (no read), and the
**commit guard**: a move of a meeting whose stored memo is about the meeting
where it is now and decided otherwise (another slot, or a hold) came from a
resolve that raced the one that stamped it, so nobody priced it; skipped
with no read, memo cleared. A landed fit move stamps `committed_at`. A move
with no memo, or a memo about an earlier slot or an unresolved clash,
commits as before. Both providers patch only start and end, so the attendees
and `optical_find` survive the move.

**Cool-down and oscillation.** A meeting fit-moved by a committed plan is
not fit-moved again for `GROUP_MOVE_FIT_COOLDOWN_HOURS` (`hold`,
`cooldown`); it can still be displaced. With the commit-stability hold, the
strict-improvement rule, every move needing its organiser's accept and the
hourly limit, oscillation between organisers is bounded, not excluded. A
group move moves one meeting: every other meeting the participants share is
frozen in the placement (busy at its live slot for its attendees, held in
its organiser's what-ifs), so a winner never lands on another shared
meeting's slot. In the organiser's what-ifs it is held where this resolve
holds it: a reused memo's slot or an earlier winner's, when that is not its
live slot. Held at the live slot instead, the winner could take the slot the
other meeting is moving to, and solve 2, with both there, was unsat
(`group_move_resolve_fallback {stage: "solve2", reason: "unsat"}`), so the
resolve fell back to holding everything.

**Audit and log lines.** `group_move`: one audit row per placement, after
the limit checks and before any attendee read (subject = organiser, actor =
the act-as actor or the organiser, `source` = the trigger: `api`, `webhook`
or `cron`). `group_move_attendee_read`: one row per provider call on an
attendee's credential. A reuse writes nothing. Group moves never spend the
find's requester budget (`MEETING_FIND_REQUESTER_HOURLY_CALLS`); the
attendee call limit counts both read actions. One `group_move {kind,
subject_kind, outcome, reason, attendees, optical, waves, certified,
reused, wall_ms, trigger}` line per candidate; the core's degrade lines
are `group_move_attendee_degraded`, `group_move_freebusy_unavailable`,
`group_move_person_unsat`, `group_move_whatif_error` (never
`group_move_shared_cycle`: a group move freezes every other shared
meeting); also `group_move_error`, `group_move_solve_error`,
`group_move_recheck_failed`, `group_move_memo_clear_failed`,
`group_move_memo_prepare_failed`, `group_move_memo_write_failed` (the gated
memo batch failed; the plan is stored without them),
`group_move_warning_failed`. Counts and reasons only, never a title or an
address.

**SR-51.** The organiser's side is the resolve's own injected calendar and
in-flight problem: no route is resolved for the organiser. Under act-as the
API resolve and `replanNow` read on the actor's pair, and the actor is the
audit actor. Webhook and cron resolves use the per-principal background
route (§T "Transport"), so a never-signed-in principal's meetings are priced
with that delegate's visibility. Attendees' weeks are read on each
attendee's own route, as in the find; as an attendee a never-signed-in
principal, or a delisted user, is calendar-only.

**Kill switch.** `GROUP_COST_MOVES_ENABLED="false"` and redeploy: resolves
and commit are today's again. A pending plan that carries a group move still
commits, without the re-check (no guard, no `commit_group_move_stale`, no
`committed_at`). Stored memos and attendee lists stay in the rows, inert and
hidden from task reads, until the flag returns.

### Cancelling a meeting (`cancelMeeting`)

`POST /v1/meetings/{task_id}/cancel` (`cancelMeeting`, `scheduler:write`,
`worker/src/handlers/meetings.ts`). Rides `OWNED_MEETINGS_ENABLED` alone (off:
`403 feature_disabled`, after auth). It is the cancel half of the
unresolved-clash remedy (§U), useful without group pricing. It reads the live
event, deletes it with the attendees notified (Google `sendUpdates=all`,
Graph always notifies), then marks the meeting row `cancelled` (a CAS on the
status; the next sync leaves it cancelled). `200 {task_id, status:
"cancelled", event_deleted}`.

| Status | Code | When |
|---|---|---|
| 404 | `meeting_not_found` | no meeting row of the caller's has that id (ordinary tasks included), or its live event isn't organised by the caller |
| 409 | `poll_booking` | booked by a meeting poll (`optical_poll_id`) |
| 409 | `use_cancel_booking` | a booking-page booking (`optical_booking`): use `cancelBooking`, which also releases the `bookings` row |
| 409 | `delegation_access_lost` | act-as: the delegate's access to the calendar is gone |
| 502 | `calendar_read_failed` / `calendar_write_failed` | the event could not be read or deleted; nothing changed, retry |

Idempotent: an event already gone or provider-cancelled answers 200 with
`event_deleted: false` and marks the row. Agent-confirm gated (§S): the
confirm page shows title, time and attendee count (the title "Busy" to a
delegate without private-event access when the meeting is private), and the
replay refuses when the event has moved since the request. Under act-as the
read and the delete use the actor's own credential (SR-51). Audited
`meeting_cancelled` (subject = owner, actor = caller); logs
`meeting_cancelled {taskId, eventDeleted, actedFor}`,
`meeting_cancel_read_failed {taskId, error}`, `meeting_cancel_delete_failed
{taskId, error}`.

### Attendee addresses on meeting rows (`meeting_attendees`)

The owned-meetings sync writes `body.meeting_attendees` on every meeting row:
each non-resource, non-self attendee address of the event, **declined and
optional ones included** (a rebook invites them again), in event order,
deduplicated case-insensitively. It needs `GROUP_COST_MOVES_ENABLED` (and
so `OWNED_MEETINGS_ENABLED`; unlike `cancelMeeting`, which rides
`OWNED_MEETINGS_ENABLED` alone). With that flag off the sync neither writes
nor refreshes it and meeting rows are untouched, as before group-cost moves;
task responses (get, list, PATCH) never return it, and `updateTask`
refuses the key, an echo included, with the request validator's 400 for an
unrecognized key, as before. A list stored while the flag was on stays in
the row, hidden, never the cause of a rewrite (a refresh made for another
reason keeps it), and shows again when the flag returns. With it on,
an attendee change refreshes the row, and the first meeting sync after the
flag is turned on backfills every existing meeting row once, so each row's
`updated_at` moves once. That also moves the public read cache's own-write
generation once (`ownerWriteGeneration`, `public-read/events-cache.ts`; §K
"Public read cache and limits"). This is harmless: the cache misses once.
Read-only: `createTask` and a template's `task_body` refuse the key (400);
with the flag on `updateTask` accepts an echo of the stored list (compared
as a set) and refuses anything else with `400 invalid_meeting_patch
{fields:["meeting_attendees"]}`. The task response tags it
`x-optical-untrusted`; under act-as it is left out wherever the title reads
"Busy" (a private meeting, for a delegate without private-event access; §T
"Private events").

### Known v1 limitations

- **Deletion reconciliation window.** A meeting that is deleted from Google
  Calendar is detected the next time the week containing the meeting's stored
  `earliest_start` is resolved. A deleted meeting whose week is never resolved
  leaves a dormant row in `tasks` (eligible for cancellation) until that week
  is triggered by a normal resolve or Monday cron. This is deliberate: full
  event-deletion tombstoning is deferred to a future iteration.

- **`guestsCanModify` out of scope.** You cannot move a meeting you can edit
  but do not organise. The feature is organiser-only in v1.

- **`source.kind:"meeting"` is server-owned.** Only the owned-meetings sync
  writes it. `createTask` refuses it, and `updateTask` refuses setting it on
  any task or changing a meeting row's source, both with `400 invalid_source`;
  an unchanged echo of the stored source is accepted (GET-modify-PATCH keeps
  working). As defence in depth, resolve plans meeting rows only as the sync
  left them: a row whose meeting time is in the window but whose event isn't
  in the fetched owned set (gone, or not an owned movable meeting) is
  cancelled by the sync before promotion. A meeting-kind row without an
  in-window start marker that reaches promotion and whose event fails
  `isOwnedMovableMeeting` is frozen (`movable_verdict.reason:
  "not_owned_movable"`) and logs `meeting_promotion_refused {task_id}`; query
  the logs for that line to find forged or stale rows. Not covered: a client
  can still write `movable_verdict` (each resolve re-stamps it, and only the
  owner is affected), and a plan proposed before this check shipped that
  contains a forged promotion can still be accepted.

- **A length change between resolve and commit shows the old length in the
  plan.** If the organiser lengthens or shortens a meeting after the resolve,
  the plan email and accept page still show the resolve-time length; commit
  moves the start and keeps the live length (`commit_meeting_length_kept`),
  and the next resolve plans the new length.

- **Attendee count not shown in email.** The replan diff email shows which
  meetings move (with `moved-to`/`moved-from` roles) but does not list the
  meeting's attendee count or names. This is future presentational work.

- **Churn count vs. placement set may differ.** The churn multiplier is
  proportional to total accepted-attendee count (including optional attendees who
  accepted). Placement gating, however, follows the **attendee-enforcement
  policy** (default `not_declined`; see "Attendee enforcement" above), so the set
  of attendees whose free/busy gates a slot is not necessarily the same as the
  set that drives the churn multiplier. The earlier accepted-only placement rule
  (review 4C) is now just the `attendee_enforcement: "accepted"` option.

- **Group-cost moves (flag on).** Only the organiser's side starts a move:
  a slot better for the attendees but not for the organiser is never tried.
  Found meetings never move for fit. The search is the resolve's week; another
  week is cancel and rebook (§U), which loses the original's description,
  conferencing link and RSVPs. A reused decision can be up to
  `GROUP_MOVE_REUSE_MINUTES` stale and a plan up to 72 h old; commit's
  re-check covers free/busy, not Optical cost, can't see new busy inside a
  block the decision already saw, and doesn't read attendees added since. A
  group move can land on an Optical attendee's task chunks before that
  attendee accepts a plan moving them. Calendar-only attendees are held to
  the organiser's hours; uncertified people's numbers are approximate.
  Oscillation between organisers is bounded, not excluded. In-process
  leaves only: a candidate past the cap or the budget waits for the next
  resolve. A resolve that can't honour a memo or a solve 2 makes up to four
  solves (§G). An ungated memo clear (the P1 fallback) landing after a
  concurrent resolve re-asserted the same memo leaves that plan's move
  without a stored memo, so commit moves it with no re-check, until the
  clearing resolve stores its own plan.
- **Group-cost moves: more known gaps.**
  - *Clashes need every start priced.* An unresolved clash is reported
    only when every grid start was priced (`no_common_slot`). When the
    shortlist was all infeasible and the unpriced starts would be too
    (`shortlist_infeasible`), a displaced found meeting stays frozen with no
    warning or notice and is priced again on every resolve, bounded by
    `GROUP_MOVE_HOURLY_LIMIT`.
  - *Unremembered fallbacks.* A fit candidate held for `rate_limited`,
    `per_resolve_cap` or `wall_budget` gets no memo, so a webhook burst
    repeats the second solve; `organiser_unpriced` and `error` fallbacks
    spend an hourly-limit unit on every resolve.
  - *Act-as commit loop.* A background plan built on the principal's route,
    committed under act-as by a delegate who can't read one of the
    meeting's attendees, has that move skipped (`unreadable`), and the next
    background resolve proposes it again, indefinitely. It fails closed
    (nothing moves unchecked). §T.
  - *Snapshot at rest.* The memo's `recheck` snapshot (participant HMACs and
    their busy) stays in the row after a successful commit.
  - *Self-made re-mails.* The clash fingerprint covers the organiser's hard
    busy over the meeting, so the organiser editing their own blocking
    events re-mails the clash notice.

### Regression smoke (`--levels owned-meetings`)

Run the owned-meetings scenario against the dev env (requires `op` + secrets):

```bash
op run --env-file=.env -- uv run bin/regression-smoke.py --levels owned-meetings \
  > /tmp/smoke-meetings.txt 2>&1; tail -40 /tmp/smoke-meetings.txt
```

**Outcome: SKIP.** The level reports a SKIP row (never PASS; exit 2 when it
is the only level run). Its fixture meeting event has **no attendee**, and the
worker imports only an owned movable meeting (you organise it *and* it has at
least one other attendee), so the import is never exercised. A real attendee
needs a second identity; `bin/meeting-smoke.py` is the owned-meeting import
test. The SKIP note says why: the flag is off, the flag couldn't be read, or
the fixture has no attendee.

**What it does check.** It reads `OWNED_MEETINGS_ENABLED` off the deployment
(Workers settings API, `CLOUDFLARE_API_TOKEN` from the op-run env; without
the token the note says so) and looks for a task imported from **its own**
fixture event (`source.external_id` = the event id; any other meeting row
doesn't count). An import with the flag off FAILs. If the fixture is ever
imported, the level asserts the meeting is scheduled off its blocked slot,
the resolve carries no `warnings`, the commit applies it, and the calendar
event then starts at the planned slot.

The scenario cleans up all artifacts (seeded tasks + calendar events + plan
hashes) in its `finally` block regardless of pass/fail.

### Multi-account meeting smoke (`bin/meeting-smoke.py`)

Exercises the free/busy *visibility* paths that the single-account harness
structurally cannot, using real Google accounts. Two modes, selected by
`--accounts` (default **2**):

| Acct | Email |
|------|-------|
| A | operator@example.com |
| B | operator.alt@example.com |
| C | tester1@example.com |

- **`--accounts 2`** (default): organiser **B**, attendee **C**; the only
  relationship is C grants B. Scenarios **2A/2B/2C/2D** (placement) plus **2E**
  (attendee enforcement: with C left `needsAction`, the `not_declined` default
  still constrains placement, so the meeting skips C's blocked Y1 and lands at
  Y2 — under the old accepted-only rule it would have taken Y1) and **2F**
  (cascade stability: the meeting is moved, the move is **committed**, and an
  immediate re-resolve finds it frozen — excluded from the movable set, so it
  produces no schedule chunk).
  The run order is **2B first**, then 2A, 2C–2F (the harness reorders any
  `--levels` subset the same way). 2B is the only scenario that needs an
  attendee B can't read; the others need C visible, grant only when B can't
  already read C, and leave it visible for the next one, and teardown writes
  C's sharing back only if the run changed it. On Google, 2B hides C (a
  per-grantee ACL, applied quickly). **On Microsoft the 2-account run never hides
  C:** Exchange applies a "My Organization" permission change after
  minutes to hours, with no documented bound (two runs on 2026-11-17 waited
  600 s per change, in both directions, without it taking effect), so 2B
  instead invites `MS2_ATTENDEE_EMAIL`, an address outside the tenant
  (`[microsoft].attendee`, the same one ms-smoke step 6 uses), which
  getSchedule can't read, and leaves it needsAction. C stays at the
  tenant default (free/busy readable); the startup sweep doesn't hide it,
  and a scenario writes C's sharing only if B can't read C at all. The
  3-account run does the same on Microsoft: M2's unreadable attendee and M3's
  unknown one are `MS2_ATTENDEE_EMAIL` (M3's readable one is B, at the
  tenant default), M1 needs only the tenant default and waits for B's new Y1
  block to reach free/busy, and no M scenario hides anyone.
  2A and 2E wait until B's free/busy shows C's new Y1 block before resolving
  (Exchange publishes a new event to free/busy with a delay, reported as
  10–20 minutes on some tenants).
- **`--accounts 3`**: A, B, C with the partial-visibility topology (C sees B,
  not A). Scenarios **M1** (commit path: move committed, attendee notified,
  event at Y2), **M2** (invisible attendee →
  `attendee_availability_unknown` warning, no chunk), **M3** (mixed visibility: A
  unreadable + B readable **freezes** the meeting at X — one unconfirmable
  attendee makes the whole party unconfirmable, per the degrade-to-immovable
  policy `8785336`; partial visibility never produces a move. Distinct case:
  an attendee whose free/busy IS readable but busy wall-to-wall is a
  *known*-availability problem — today their busy constrains placement via the
  mask; dropping such an attendee from the constraint set, like making either
  behaviour configurable, is deliberate future work, not v1).

**Corrected premise (why the scenarios are shaped this way):** a meeting *never*
relocates merely because an attendee is busy at its current slot — the worker's
C1 fallback always re-adds the current slot as feasible. A meeting moves only
under **resource competition**: each "moves" scenario seeds a **pinned
competitor** task on the organiser at slot **X**, which forces the meeting off X.
Free/busy honouring is then observable in *where* it lands — **Y1** (10:30,
nearest free) when the attendee is free, vs **Y2** (11:00) when the attendee
blocks Y1. That Y1↔Y2 contrast is attributable solely to the attendee's
free/busy, which the worker can read only when the ACL topology grants it.

**Under group-cost moves** (`GROUP_COST_MOVES_ENABLED`, on in the smoke
deployments): every attendee here is an Optical user, so each scenario with a
pinned competitor (2A, 2D, 2E, 2F, M1) is a displaced ordinary meeting placed
at group cost. Every expectation still holds and is kept (the harness
docstring gives the reasoning per scenario): the attendee's block at Y1 is
hard busy in their own week, so it constrains; the organiser's churn makes
any other day their worst slot; 2B, M2 and M3 freeze before any placement
(an Optical attendee the organiser can't read is an ordinary attendee); 2F's
commit re-check reads the attendee free; verdicts stay `ok:true`. One proof
is weaker with the flag on: 2E's Y2 then follows from C being a priced
Optical invitee, not from the `not_declined` policy alone, which a flag-off
deployment and `test/planning/group-constraining-set.test.ts` prove. Group
pricing itself is smoked by `bin/meeting-find-smoke.py` S9–S14 (§U).

**Why X/Y1/Y2 = 10:00/10:30/11:00 (not 09:00).** The three slots sit inside the
default `meeting` context fit-curve plateau (peak 10:00–11:00, migration 0005),
so X and Y1 score identical time-of-day fit. This is load-bearing: it keeps
placement driven purely by competition + attendee free/busy + churn. An earlier
09:00–10:30 window sat on the curve's rising edge, so the solver legitimately
drifted the meeting toward the 10:00 peak (2C 09:00→10:00, 2D 09:30→09:45) and
every scenario failed for a reason unrelated to free/busy. The harness also
waits for each attendee's RSVP to propagate to the *organiser's* event copy
before resolving (the copy the worker's accepted-attendee mask reads), mirroring
the ACL-visibility wait.

**Commit scenarios wait out the organiser's webhook replan (M1, 2F).** Creating
the meeting fires the organiser's calendar webhook, and its debounced replan
(10 s, plus the provider's notification delay) resolves the same week, which
supersedes (deletes) any pending plan of that week, so a commit made just after
the harness's own resolve could answer `404 not_found` (seen live on Microsoft, 2026-11-09).
M1 and 2F therefore poll `GET /v1/plans` for up to 60 s until a plan created
after setup covers the meeting slot, then resolve; a replan with nothing to
change stores no plan, so the wait ends with an `M1 note:` line, not a failure.
A commit `404` is still retried: re-resolve, re-run the scenario's checks on
the new plan, commit, up to 3 times. Any other commit error fails at once.

**Hermetic — no manual sharing setup.** The harness sets the free/busy topology
itself via the Calendar ACL API (`freeBusyReader` grants), isolates a blank week
across the active calendars, and seeds deterministic business hours
(10:00–11:30 Mon–Fri) + `home_tz` (Sydney) per account in D1, then tears it all
down. The **only** manual prerequisite is auth. After every grant and revoke it
polls free/busy from the grantee's side (`wait_for_visibility`) until the change
shows, for the provider's budget: 120 s on Google, 600 s on Microsoft
(`SHARING_PROPAGATION_TIMEOUT_S`, `bin/_smoke_lib.py`), printing a
`still waiting` line about once a minute.

**Prerequisites (the harness SKIPs, exit 2, if unmet):**
- `OWNED_MEETINGS_ENABLED=true` on the target dev worker.
- The **owner** accounts re-consented on dev with **both** `calendar.freebusy`
  and `calendar.acls` (via `bin/mint-token.py` against the dev host). Owners that
  grant sharing: two-account → **C**; three-account → **A, B, C**. The
  `calendar.acls` scope is dev-only (gated by `GOOGLE_ACL_SCOPE_ENABLED` under
  `[env.dev.vars]`); deploy dev first so the scope is advertised, then re-consent.
  If an owner lacks the scope, its ACL write returns 403 and the affected
  scenario SKIPs with a clear *"re-consent … with calendar.acls"* message.

**Safety:** refuses to run unless `SCHEDULER_URL` is the dev host or `*.workers.dev`
(prod host hard-denied), and `D1_DATABASE_ID` must be the dev D1 (prod id
hard-denied) since the harness writes business hours / `home_tz` to D1.
Deletions are scoped to harness-created artifacts (mtg-smoke tasks + meeting
tasks correlated by the event id the harness created) and the ACL grants the run
itself added (reversible `freeBusyReader` rules among {A,B,C}); real meeting
tasks and real sharing rules are never touched.

**Note:** most scenarios *resolve* (propose) only and assert on the proposed
plan, so no notifications are sent. **M1** (three-account) and **2F**
(two-account) are the exceptions: they **commit** the proposed move (sending
`sendUpdates=all` to the attendee), intentionally exercising the commit path end
to end. After the commit both re-read what it must have changed:
`tasks.last_committed_move_at` set in D1 (no earlier than the commit), the
organiser's event at the committed slot (M1: exactly Y2), the attendee's RSVP
back at `needsAction` on the organiser's copy (a time change resets it on
Google; under `--provider microsoft` this one check reports SKIP, never PASS,
since nothing proves Exchange resets responses), and the attendee's own copy
at the new slot (each polled up to 60 s). 2F then
re-resolves and asserts the meeting is frozen with verdict `commit_stability`.
Proving the attendee's *notification email* arrived would need the
attendee's mailbox scope; it isn't checked.

**The verdict is the real gate.** Every resolve stamps each meeting task's
`movable_verdict {at, ok, reason}` (§J), and every scenario asserts it on the
task from `GET /v1/tasks`, stamped during the scenario: `ok:true` on
2A/2C/2D/2E/2F (first resolve)/M1, and `reason:"attendee_availability_unknown"`
on 2B/M2/M3. The warning alone can't prove the reason:
`attendee_availability_unknown`, `no_constraining_attendees` and
`no_availability_windows` all emit the same warning string.

#### Named harness gap: no accepted-only policy scenario (**2G**, not written)

Every scenario above runs under the **`not_declined` default** — none sets
`attendee_enforcement`, so no scenario ever produces an *empty* constraining
set, and the `no_constraining_attendees` freeze (§J) is covered by vitest only,
never end to end. That is the freeze that holds a public booking under an
accepted-only policy, so the gap is worth closing deliberately rather than
leaving implicit.

The scenario to write, **2G** — essentially 2E inverted (with
`GROUP_COST_MOVES_ENABLED` on, C is a readable Optical invitee and
constrains whatever the policy, so 2G needs a flag-off deployment or a
calendar-only C):

1. `PUT /v1/meeting-policy {"attendee_enforcement":"accepted"}` for the
   organiser (**B**), recording the prior value.
2. Meeting B+C at **X** with C left `needsAction` — skip the accept and the
   RSVP-propagation wait, exactly as 2E does.
3. Seed the pinned competitor at X, then `/v1/resolve`.
4. Assert **no meeting chunk** in the plan (C does not constrain, so the set is
   empty and the meeting must be frozen at X, *not* moved to Y1), and that
   `movable_verdict.reason == "no_constraining_attendees"` on the meeting's task.
5. Restore the prior policy in the `finally` block alongside the existing
   teardown.

Step 4's second assertion is the real gate: without it the scenario passes
vacuously if the meeting is frozen for some unrelated reason. The harness
already has the check (`assert_verdict`, used by 2B/M2/M3/2F).

**Run:**
```bash
# two-account (default; needs only B and C authed + C re-consented to calendar.acls)
op run --env-file=.env -- uv run bin/meeting-smoke.py --accounts 2 \
  > /tmp/meeting-smoke.log 2>&1; tail -60 /tmp/meeting-smoke.log
# three-account
op run --env-file=.env -- uv run bin/meeting-smoke.py --accounts 3 \
  > /tmp/meeting-smoke.log 2>&1; tail -60 /tmp/meeting-smoke.log
```
Locally (no sign-in, no `op`; "Local target" above), both providers, both
modes, unchanged assertions. The fake models the ACL / calendarPermissions
sharing, free/busy and getSchedule, RSVP on the organiser copy and the
attendees' own copies; a Microsoft run gets `MS2_ATTENDEE_EMAIL` from the
cast's other tenant:
```bash
uv run bin/local-smoke.py --provider both "meeting-smoke.py --provider {provider}"
uv run bin/local-smoke.py --provider both "meeting-smoke.py --provider {provider} --accounts 3"
```
On Microsoft the 2F/M1 RSVP-reset sub-check stays a SKIP note locally, as
live (the Exchange response reset is unverified); the attendee copy moving
is the proof there, as live.
Exit codes: 0 = at least one scenario genuinely passed; 1 = a failure;
2 = everything skipped (the live path was never exercised — not a pass).
Once any scenario has imported its meeting, a later scenario whose meeting
isn't imported FAILs instead of skipping (only a missing `calendar.acls`
scope still SKIPs). Cleanup deletes events before tasks (a webhook replan
~10 s after a calendar change re-imports any meeting whose event still
exists) and is verified: each scenario's cleanup and the final teardown
re-list tasks and the isolated week's events after deleting them, re-reading
for up to 30 s until the state settles, and teardown re-reads the free/busy grants and visibility baseline;
anything left prints as `RESIDUE` and makes the run exit 1.

### Microsoft accounts (work tenant)

`--provider microsoft` (WP4, internal design notes) runs
the same scenarios with every active account signed in as Microsoft
(Outlook calendars, driven through Graph), against dev with the Microsoft
provider enabled (§O "Microsoft smoke on dev").
Unlike poll-smoke and multiuser-smoke, this harness needs **a work
tenant**, not a personal Microsoft account (MSA) — and unlike an earlier
draft of this note, **no scenario at all** is runnable on an MSA, 2C
included (review fix #7, 2026-09-03). It's tempting to think 2C ("stays
put, no competition") would be exempt since its own assertions never touch
free/busy, but every scenario — 2C too — calls `grant_and_wait`
in its setup (2B excepted on Microsoft), which reads `getSchedule` and writes the organisation-
default `calendarPermissions` entry and poll `getSchedule` via
`wait_for_visibility`; neither concept exists on an MSA. So 2C still fails,
just for a different reason than the freebusy-dependent scenarios (a
`VisibilityError` from the missing permissions entry, or a visibility poll
that never converges and times out) rather than an unexpected
`attendee_availability_unknown`. All three letters (`microsoft:a/b/c`) must
be mailboxes in the **same** tenant.

**Topology model — organisation-default permission, not per-grantee ACL.**
Google's ACL API grants free/busy visibility to one named grantee at a
time; Graph has no per-grantee equivalent. Instead, WP4 models a
scenario's grant/revoke via the tenant's **organisation-default calendar
permission** — the "My Organization" pseudo-entry in
`GET /me/calendar/calendarPermissions` — set to `freeBusyRead` (visible) or
`none` (invisible) via `PATCH .../calendarPermissions/{id}`
(`GraphCalendarClient.set_visibility`, `bin/_smoke_lib.py`). This means a
grant/revoke in this harness is **org-wide**: every tenant member's
visibility of the owner's calendar changes together, not just the one
grantee a scenario names for readability (e.g. 2A's "ACL on (C→B)" reads as
"B's calendar becomes visible to the whole tenant, not only C"). Running
2A/2B back to back therefore still works — each flips the SAME
organisation-default entry — but do not run a Microsoft meeting-smoke
scenario concurrently with anything else in the tenant that depends on a
DIFFERENT visibility state. Exchange applies the permission change to
`getSchedule` slowly: on 2026-11-16 a 2C grant still read error 5037 and the
2D/2E revokes still read visible after 120 s. So `wait_for_visibility` waits
600 s on Microsoft (10 s polls) against Google's 120 s
(`SHARING_PROPAGATION_TIMEOUT_S` / `sharing_propagation_timeout(provider)` in
`bin/_smoke_lib.py`, shared with meeting-find-smoke's S1). A timeout there
means the PATCH succeeded (a missing `Calendars.ReadWrite` consent fails as a
`VisibilityError` instead) but Exchange hadn't applied it: check the owner's
My Organization sharing in Outlook and that every letter is in the same
tenant, then re-run.

**Invitation and RSVP email cannot be suppressed.** Google's
`sendUpdates=none` suppresses invite/cancellation email while still
registering the event on each attendee's calendar (needed for free/busy to
reflect it); Graph has no equivalent — every `create_event(...)` call with
attendees sends them a real invitation email under this provider.
RSVP mail is unavoidable too: Graph's accept/decline/tentativelyAccept
action call IS the response message, unlike Google's PATCH-only RSVP —
`sendResponse: false` applies no response at all (the organiser's copy
would keep `status.response == "none"` forever and the worker's own
accepted-attendee mask would never see it), so `GraphCalendarClient.rsvp`
sends `sendResponse: true` and every scenario that calls `accept_invite`
also generates RSVP mail to the organiser under `--provider microsoft`.
Acceptable for the smoke mailboxes this runs against; each scenario's own
docstring notes the invitation-mail half of this.

**RSVP correlation.** Google reuses the SAME event `id` across the
organiser's and every attendee's calendar, so RSVP-ing on an attendee's
copy is a direct GET/PATCH by that id. Graph gives each attendee's copy a
DIFFERENT id — the harness instead resolves the event's `iCalUId`
(`GraphCalendarClient.get_event_icaluid`) once on the organiser's copy and
polls `GET /me/events?$filter=iCalUId eq '<uid>'` on the attendee's side to
find their copy, then RSVPs via `POST /me/events/{id}/accept` (or
`decline`) with `sendResponse: true`. `bin/_smoke_lib.rsvp_as_attendee`
isolates this branch so level code never sees the provider.

**Free/busy normalisation mirrors the worker exactly, not just loosely.**
`GraphCalendarClient.query_freebusy` matches `getSchedule` results to
requested emails by `scheduleId` (casefold-compared) — Graph does not
guarantee response order — and reuses the SAME per-item rules
`worker/src/providers/microsoft-calendar-provider.ts`'s `queryFreeBusyBatch`
does: `busy`/`tentative`/`oof` block, `free`/`workingElsewhere` don't; an
id absent from the response is `errors: ["missing_in_response"]`; a
present-but-empty `scheduleItems` with no `availabilityView` is genuinely
free (`busy: []`), not unreadable; a missing `scheduleItems` but a non-empty
`availabilityView` falls back to that coarser (30-min-granularity) view,
floored to a 30-min boundary from the UNIX epoch and clamped to the query
window's end, exactly like the worker's own fallback. A whole-request HTTP
failure degrades to `errors` for every requested email ONLY when the body
carries a recognisable personal-mailbox-shaped error code
(`_MSA_UNREADABLE_ERROR_CODES` — `ErrorAccessDenied`,
`MailboxNotEnabledForRESTAPI`, and two more; **not yet confirmed against a
real MSA response, WP4.3 must verify and this list may need updating**);
anything else raises, so a malformed harness request cannot make every
attendee look "invisible" and silently pass 2B/M2 for the wrong reason.

**Minting A, B, C.** Each letter mints the same way poll-smoke's Microsoft
organiser does (see §L's poll-smoke Microsoft subsection for the general
pattern) — `bin/mu-smoke-login.py <LETTER> --provider microsoft --url
https://scheduler-dev.example.com --email-<letter> "$MS_<LETTER>_EXPECTED_EMAIL"`
for each of A/B/C, exporting the `MS_<L>_*` family (Decision 3,
internal design notes). Running through `smoke-runner.py`
projects `MS_<L>_*` onto plain `<L>_*` automatically; a direct invocation
must map the full triple by hand, the same way the Multi-user smoke
section's Microsoft subsection shows for A/B.

**Run:**
```bash
SCHEDULER_URL=https://scheduler-dev.example.com \
D1_DATABASE_ID=REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID \
SMOKE_WRANGLER_ENV=dev \
B_BEARER=$MS_B_BEARER B_REFRESH=$MS_B_REFRESH B_EXPECTED_EMAIL=$MS_B_EXPECTED_EMAIL \
C_BEARER=$MS_C_BEARER C_REFRESH=$MS_C_REFRESH C_EXPECTED_EMAIL=$MS_C_EXPECTED_EMAIL \
op run --env-file=.env -- uv run bin/meeting-smoke.py --provider microsoft --accounts 2 \
  > /tmp/meeting-smoke-microsoft.log 2>&1; tail -60 /tmp/meeting-smoke-microsoft.log
```
(add `A_*` from `$MS_A_*` for `--accounts 3`.)

**Status (2026-09-03): design + unit tests only.** WP4.1/4.2 (this
subsection, `GraphCalendarClient.rsvp`/`query_freebusy`/`set_visibility`/
`get_event_icaluid`/`attendee_responses`, and meeting-smoke's `--provider`)
are built and unit-tested against Graph fixtures — no live tenant exists
yet, per the operator's 2026-09-02 decision to build ahead of the account
purchase. **Not yet done (WP4.3/4.4, blocking a live run):** (a) confirm
`getSchedule` between two tenant members actually returns `scheduleItems`
in the shape assumed above — **first suspect if this comes back a 400**:
`query_freebusy`'s request body sends `startTime`/`endTime` as
`{"dateTime": "…Z", "timeZone": "UTC"}` (a Z-suffixed instant plus an
explicit zone), matching the worker's own request shape
(`microsoft-calendar-provider.ts` ~378) but Graph's dateTimeTimeZone docs
describe a NAIVE local datetime with the zone carried separately, not a
Z-suffixed one — untested against a real endpoint either way, so if (a)
400s, try a naive (no-Z) `dateTime` first; (a2) confirm the real error
code(s) Graph returns for an unreadable/personal mailbox and reconcile
`_MSA_UNREADABLE_ERROR_CODES` against it; (b) measure how long the
organisation-default permission flip takes to propagate (over 120 s on
2026-11-16; the budget is now 600 s); (c) confirm a Graph `accept`
action with `sendResponse: true` shows up on the organiser's copy within
`wait_for_attendee_accept`'s budget; (d) the live 2A–2F / M1–M3 ladder
itself. Record each outcome here once run.

## K. Public booking page

A per-user public page at `/book/<slug>` — no sign-in, no bearer, no
`CF_Authorization` cookie — that lets anyone with the link claim a slot on the
owner's calendar. `GET /book/<slug>` serves the page, `GET
/book/<slug>/slots?duration=<minutes>` returns bookable start times as JSON, and
`POST /book/<slug>` claims one and creates the calendar event. Every failure
path — feature off, unknown slug, disabled page — returns the same byte-
identical 404, so the endpoint is not a slug oracle (`worker/src/booking/route.ts`).

**Trailing slash.** A `GET`/`HEAD` for a public HTML page with one trailing
slash answers `301` to the same path without it, query string kept verbatim
(`?t=`/`?g=` capability tokens survive): `/book/<slug>/`, `/poll/<id>/`,
`/poll/<id>/status/`, `/confirm/<id>/`, `/cal-reveal/<token>/` and the emailed
`/v1/plans/<hash>/accept/`. Nothing else is lenient — JSON endpoints
(`/book/<slug>/slots`, `/poll/<id>/grid`), the `.ics` feed, the rest of
`/v1/*`, `/oauth/*`, `/auth/*`, `/admin/*`, webhooks and every non-GET method
still match strictly, and an unknown path with a slash still 404s
(`worker/src/public-page-slash.ts`).

### Two layouts, and one fetch per page

The page draws one of two arrangements, chosen in JS from
`matchMedia("(max-width:720px)")`: wide is a week grid — a column per day of
the selected day's week, `.colh` headers, a hatched `.none` cell for a day with
nothing on offer — and narrow is the dot strip plus the one selected day. The
strip is present at **both** widths: it is the only day picker, so it is also
how the wide grid moves between weeks, and nothing caps it (every loaded day
stays reachable). While the server has a further page of dates, the strip ends
in a dashed **"Later →"** cell (`#more`, styled as a `.dcell`); pressing it
fetches exactly one more page and appends it — see "Paging" below.

The strip is grouped by calendar month (`stripMonths` in the client, one
`.mgroup` per month with a `.mlabel` heading, a hairline divider between
groups). With `max_horizon_days` a strip can run for months, and a scrolled row
of bare day numbers ("29 30 1 2 5 6") does not say which month "1" is in. The
label is `position:sticky; left:` so it stays pinned to the strip's left edge
while any of its month's days are in view and is pushed off by the next
month's label — the month is readable wherever the strip is scrolled. It reads
"Sep" until the year differs from the first month's, then "Jan 2027"
(`monthLabel`), formatted in the booker's browser locale like every other
label on the page.

**The breakpoint is written twice** — the media query in
`worker/src/booking/page.ts` and the `matchMedia` call in
`worker/src/booking/booking.client.js`. They select different *markup*, not
different styling for the same markup, so CSS alone cannot do it. Change one
and you must change the other.

**So is the Turnstile onload callback name** (`opticalTurnstileReady`): a
constant in `page.ts`, baked into the `api.js` URL as
`?onload=opticalTurnstileReady&render=explicit`, and `TURNSTILE_READY_CALLBACK`
in `booking.client.js`, set as a property on `window`. Neither file can derive
it from the other; `worker/test/booking/page.test.ts` asserts they agree. The
callback exists because `api.js` may execute *after* the module: without it a
booker on a slow connection who selects a slot during the wait gets no widget at
all, and then a bare `403 challenge_failed` for a challenge they were never
shown. Either load order works — if `window.turnstile` is already there the
client renders straight away.

**Both script tags live in the `<head>`, module first, and the challenge tag is
`defer` and NOT `async`.** `type="module"` and `defer` share one deferred queue
which the browser runs in document order, so the module is guaranteed to have
registered the callback before api.js looks for it. With `async` the browser
usually won that race: the page still worked (the already-loaded check catches
it) but every load logged two `[Cloudflare Turnstile] Unable to find onload
callback` warnings before it gave up. `page.test.ts` pins the order.

**The confirm form is not rebuilt on every render.** `render()` also runs on an
overlay load, a timezone switch and every crossing of the breakpoint, none of
which change *which* slot is selected — rebuilding on those wiped the
name/email/note the booker had typed and forced the challenge to be solved
again. `confirmNeedsRebuild` gates the rebuild on the selected slot alone; the
summary line (`#bookwhen`) is the only part that depends on anything else, and
is rewritten in place. When a rebuild is genuinely due the old widget is
`turnstile.remove()`d before its container goes.

**The uploaded-.ics overlay is parsed over a window derived from the offered
slots** (`overlayWindow`), not a constant. It was a hardcoded 90 days, which
under-reported for any owner whose `horizon_days` exceeds that: slots on days
91-120 clashed with nothing and always drew a full set of dots. Under-reporting
busy time is the one direction that file must never take — it tells a booker
they are free when they are not.

**Paging.** `GET /book/<slug>/slots?duration=N&page=k` returns ONE page —
`horizon_days` of availability — and costs at most one calendar read (shared
for 60 s, see "Public read cache and limits" below) plus one `bookings` read,
both sized to that page's window, never to the whole reach.
Page k is `[now + k·horizon_days, now + (k+1)·horizon_days)` in
**milliseconds off the server's `now`**, not local midnight: page 0 is
byte-for-byte the single window the page served before paging existed, and a
local day that straddles a boundary is split across two pages (never
duplicated, never dropped — the client sorts the union before bucketing by
date). The owner's `max_horizon_days` is how far a booker may page; the last
page is clamped to it, `null` (the default, and every page configured before
this existed) means one page. The response carries `page`, `has_more` and
`window: {start, end}` (ISO instants); `page` absent is page 0, anything that
is not a non-negative integer is `400 invalid_page`, and a page past the reach
is `400 page_out_of_range` — refused **before** any read, so an
unauthenticated caller cannot spend a calendar read on a page that cannot
exist (`computeAvailability` throws `PageOutOfRangeError` first thing).
Nothing prefetches: each page is a calendar read (or a cache hit), so a
booker who wants day 300 pays for the page holding it, and only when they
press "Later →".

The claim path (`POST /book/<slug>`) re-verifies the requested start against a
fresh recompute of **the page holding it** (`pageForStart`) — one calendar
read whatever the distance, rather than every page from now to there. A start
past the reach has no page and is `409 slot_unavailable` **without** a `slots`
list, before the calendar is touched. A 409 that does carry a list also
carries `page` and `window`, so the client can splice.

The client caches per duration: an entry is the sorted union of pages
`0..pages-1` plus `hasMore`, and only the NEXT page is ever accepted into it
(`appendSlotPage` — a duplicate or out-of-order response is dropped, not
doubled). Each page is fetched once: toggling 30 → 60 → 30 is two round-trips,
not three, and switching duration starts that duration at page 0 with its own
"Later →". **If you are watching for a `/slots` call that never comes, this is
why.** On a 409 the page the response names is spliced out by its `window` and
the fresh list put in its place — the other pages, and the reach, are kept, so
a booker paged out to week six is not thrown back to week one by someone
else's booking. That window was computed at claim time, not fetch time, so it
is shifted from the cached page by however long the booker sat on the page;
the sliver of stale page it leaves is harmless (every claim is re-verified
server-side). The whole cache is dropped after a successful booking — a
booking blocks more than its own start. A 409 that carries **no** `slots` key
at all (the post-claim recompute could not read the calendar) drops the cached
entry instead, so the next selection refetches from page 0.

**The overlay parser's over-reporting bias does not extend to properties that
state availability outright.** `parseIcsBusy` used to read only
`DTSTART`/`DTEND`/`RRULE`, on the reasoning above — everything else ignored or
collapsed, safe because over-reporting only costs a dot. That reasoning does
not cover a property that says outright an event is not busy time. Google
exports working-location markers ("Home"), birthdays and due-date reminders as
all-day events with `TRANSP:TRANSPARENT`; one real booker's export had seven of
these merge into a single 107-hour busy block that greyed out their entire
week (71.4% of the window reported busy — 10.9% after the fix, longest block
4.0h). `parseIcsBusy` now honours, checked **before** any date or recurrence
work runs (so an unsupported `RRULE FREQ` on a transparent event never even
warns):

- `TRANSP:TRANSPARENT` — RFC 5545 for "does not consume time". A missing
  `TRANSP` still defaults to OPAQUE (busy), per the same spec.
- `STATUS:CANCELLED` — the event is not happening.
- `EXDATE` — excluded occurrences are dropped, matched on the **resolved UTC
  instant** rather than the literal property text, so an `EXDATE` written as a
  bare `Z` literal still cancels a `TZID`-bound occurrence. Handles multiple
  comma-separated dates in one property and multiple `EXDATE` properties on one
  `VEVENT`.

Known gaps that remain, left as over-reporting on purpose:

- `RECURRENCE-ID` is not linked back to its parent series, so a moved
  occurrence is counted twice — busy at both the vacated original time and the
  new one.
- `FREQ=MONTHLY` and `FREQ=YEARLY` are not expanded; each still collapses to
  its first occurrence with a warning. (Most `YEARLY` events in practice are
  birthdays, which are `TRANSPARENT` and are now skipped entirely regardless.)
- `RDATE` is still ignored.

`worker/test/booking/fixtures/` (17 `.ics` files plus a README table) is where
parser semantics are pinned property-by-property, driven by
`worker/test/booking/ics-fixtures.test.ts`. The known gaps above are asserted
there as *current* behaviour, so closing one fails a test on purpose instead of
silently changing what a booker sees. And regardless of any of the above: the
overlay is only the booker's convenience view — the owner's real availability
is enforced server-side at claim time, so an overlay that reads slightly free
can never actually double-book anyone.

### Response headers on the public page

`GET /book/<slug>` carries a `Content-Security-Policy` (`BOOKING_PAGE_CSP`,
exported from `worker/src/booking/page.ts` and applied in `route.ts`) plus
`X-Frame-Options: DENY`. Defence in depth — every interpolation in the shell is
already escaped for its context — but this is an unauthenticated public form
whose success sends a calendar invitation from the owner's account, so being
frameable by any origin was a real clickjacking surface.

```
default-src 'none'; script-src 'self' https://challenges.cloudflare.com;
style-src 'unsafe-inline'; connect-src 'self' https://challenges.cloudflare.com;
frame-src https://challenges.cloudflare.com; img-src 'self' data:;
form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

Every source is load-bearing, and **a policy that breaks the flow is worse than
none** — if you tighten this, check each of:

- `script-src 'self'` — the page's own module, `/book/_static/booking.<hash>.js`.
- `challenges.cloudflare.com` in `script-src`/`frame-src`/`connect-src` — the
  Turnstile script and the iframe it injects.
- `style-src 'unsafe-inline'` — **two** things: the `<style>` block in the shell
  *and* the `style=""` grid-placement attributes `booking.client.js` writes on
  every slot cell. **Do not "improve" this with a nonce:** under CSP3 a nonce
  makes `'unsafe-inline'` be ignored, which kills the attributes and collapses
  the week grid.
- `connect-src 'self'` — `GET /book/<slug>/slots` and `POST /book/<slug>`.

`worker/test/booking/page.test.ts` checks each directive against the markup it
protects, and `bin/booking-smoke.py` step B2 asserts both headers survive the
edge on a live deployment.

### The static client asset is generated, not the source

The client asset is **not** served via a wrangler Text rule — Task 14 hit a
module-resolution failure with that approach in the vitest workers pool, so the
fallback is a generated TS module instead.
`worker/src/booking/booking.client.js` stays the single source of truth for the
client logic; `./bin/build-client-js.sh` wraps its exact bytes as a
`JSON.stringify`-escaped string constant in
`worker/src/booking/booking-client-source.generated.ts` (`BOOKING_CLIENT_JS`),
which `worker/src/booking/route.ts` serves directly (`text/javascript`).

**The served filename carries a content hash**:
`/book/_static/booking.<hash>.js`, where the hash is the first 16 hex
characters of the SHA-256 of the client source, emitted by the same generator as
`BOOKING_CLIENT_HASH` and used both to register the route and to build the
`<script>` tag in `page.ts`. Only the current hash is routed — a stale URL 404s
rather than serving today's bytes under yesterday's name.

That naming is what makes `cache-control: public, max-age=31536000, immutable`
safe, and it is not cosmetic. The asset was previously served at a **fixed** URL
with `max-age=3600` and neither an `ETag` nor a `Last-Modified`, so a browser
had nothing to revalidate against and simply reused its copy for an hour. A
deploy fixing the `.ics` overlay parser therefore did not reach anyone who had
opened the page recently, and `curl` (which has no cache) disagreed with the
browser for an hour — which is exactly how long it took to work out why the fix
"had not deployed". The page shell that names the asset is sent
`cache-control: no-cache` for the same reason: cache the shell and it keeps
asking for the old hash, defeating the whole mechanism.

**Editing `booking.client.js` without re-running the generator ships a stale
asset** — the generated file does not update itself. `npm run typecheck`
will not catch this (both files are valid TS/JS on their own).
`worker/test/booking/static.test.ts` does catch it: it compares
`BOOKING_CLIENT_JS` byte-for-byte against the real `booking.client.js` source
and fails on any drift — but only if that test actually runs before deploy.
After any change to `booking.client.js`, run `./bin/build-client-js.sh` from
the repo root and commit the regenerated `.generated.ts` alongside it.

### Enabling the feature

**Gate flag (per-env, in `worker/wrangler.toml`):**

```toml
BOOKING_PAGE_ENABLED = "true"
```

Default is `"false"`. Also required, whenever the flag is on:

- `TURNSTILE_SITE_KEY` — a var, embedded in the served page for the client-side
  widget.
- `TURNSTILE_SECRET` — a **secret** (`wrangler secret put TURNSTILE_SECRET --env
  <env>`), checked server-side on every claim via Cloudflare's siteverify API. A
  missing secret or a failed/empty token fails the claim closed (`403
  challenge_failed`) — there is deliberately no way to accept a booking without
  a passing challenge. The siteverify **`hostname`** must also match the host of
  the incoming request (the widget is served from the same origin), so a token
  minted for this sitekey on somebody else's page cannot be replayed against
  the claim endpoint; a success with a mismatched or absent hostname is denied.

**Minting a real pair.** A Turnstile pair is *issued* by Cloudflare against a
hostname, not generated locally — there is no `openssl rand` equivalent, which
is why `bin/bootstrap-secrets.sh` does not cover `TURNSTILE_SECRET`. Use
`bin/create-turnstile-widget.py`, which creates the widget, prints only the
public sitekey on stdout, and pipes the secret straight into `wrangler secret
put` without it ever being displayed or written to disk:

```bash
SITEKEY=$(op run --env-file=.env -- bin/create-turnstile-widget.py \
            --hostname scheduler.example.com \
            --name 'Optical booking page (prod)' \
            --wrangler-env prod)
```

Then set `TURNSTILE_SITE_KEY = "$SITEKEY"` in the matching `wrangler.toml` vars
block and deploy. `--wrangler-env prod` omits `--env` (top-level config); `dev`
passes `--env dev`. The script refuses to mint a second widget for a hostname
that already has one — that would strand the deployed sitekey against a rotated
secret and fail every claim closed — unless you pass `--force`.


It needs `Turnstile Sites Read`+`Write` on `CLOUDFLARE_API_TOKEN`; without them
the API answers `10000 Authentication error`. Those permissions are in
`infra/create-api-token.sh`'s `WANTED` list — re-running that script updates the
existing `optical-deploy` token **in place, value unchanged**, so the 1Password
item and `.env` keep working. Cloudflare retains the secret, so it stays
readable and rotatable from the Turnstile dashboard afterwards.

Offline unit tests: `uv run bin/test_create_turnstile_widget.py` (fake API and
fake runner; asserts the secret reaches neither stdout nor stderr).

**Dev test-key pair.** Cloudflare publishes an always-passes Turnstile pair for
non-production use — never use it outside dev:

```toml
TURNSTILE_SITE_KEY = "1x00000000000000000000AA"
```
```bash
echo "1x0000000000000000000000000000000AA" | npx wrangler secret put TURNSTILE_SECRET --env dev
```

With the test secret installed, any non-empty token (the smoke harness sends
the literal string `"XXXX.DUMMY.TOKEN.XXXX"`) verifies successfully — dev and
the smoke harness need no real widget render.

`bin/booking-smoke.py` automates this swap for its own runs: it installs the
test secret before B1, runs B1–B10b, then restores the real secret first thing
in `finally` and probes the edge until the dummy token is refused again
(`403 challenge_failed`; a timeout is a `CRITICAL` line and exit 1) — `TURNSTILE_SECRET_DEV` in `.env` (from the
1Password item `Turnstile Secret - Dev`). That restore covers any
exception, an assertion failure, or Ctrl-C — but not a `SIGKILL`/`SIGTERM` or
a closed terminal, since the harness installs no signal handler and Python's
`finally` does not run for those. Where the harness can detect the failure
itself it prints a `CRITICAL` line with the exact command to restore the
secret by hand; an abrupt kill prints nothing at all, so after one, check
dev's `TURNSTILE_SECRET` yourself and restore it before trusting the
environment again. The warning below about leaving the test secret installed
"unattended" is about installing it by hand outside of a smoke run, not about
the bracketed run itself.

> **⚠️ The test secret means dev has NO effective challenge. Do not leave
> `BOOKING_PAGE_ENABLED = "true"` on in dev unattended.**
>
> `scheduler-dev.example.com` is publicly reachable, and dev's
> Google account is the operator's real one. With the always-passes secret installed,
> `verifyTurnstile` returns true for *any* non-empty token — no browser, no
> widget, no challenge. Anyone who finds or guesses a dev slug can then claim
> slots straight from `curl`, and each successful claim writes an event to that
> real calendar and makes Google send an invitation, DKIM-signed, from that real
> account, to whatever address the caller supplies (booker addresses are never
> verified). The only remaining brakes are the rate limits — 5 claims per IP and
> 20 per page per 24h — and an IP cap is trivially sidestepped.
>
> The hostname check in `verifyTurnstile` does **not** help here: the testing
> secret answers `hostname: "example.com"` for every caller and flags itself
> with `metadata.result_with_testing_key`, which the function honours precisely
> so the dev pair keeps working. Against a real secret the hostname is always
> enforced.
>
> Turn the flag on in dev only for the length of a smoke run, and turn it off
> again after — or install a real Turnstile secret for the dev hostname instead
> of the test pair. Never use the test pair in prod.

### Configuring a page

`GET /v1/booking-page` / `PUT /v1/booking-page` (owner-scoped bearer, same
`requireOwner` gate as every other `/v1` route: 401 missing/invalid bearer, 403
token carries no subject). They sit behind `BOOKING_PAGE_ENABLED` as well: with
the flag off they return `403 feature_disabled`, checked *after* auth so an
anonymous caller still gets a 401 and learns nothing about which features this
deployment runs. `PUT` patches only the fields supplied; everything
else is left as-is (`worker/src/handlers/booking-page.ts`,
`worker/src/db/booking-page.ts`). Fields:

| Field | Meaning |
|---|---|
| `slug` | Public URL segment. `null` until set — the page 404s with no slug regardless of `enabled`. |
| `enabled` | When `false` the page 404s even with a slug set. |
| `durations_minutes` | Meeting lengths offered. Must be multiples of 15, minimum 15 (Optical's placement grid) — a non-multiple is rejected with `400 invalid_duration`. Offering a 15-minute duration puts slot starts on a 15-minute grid; otherwise they land on the half hour. The grid is the owner's local wall clock (10:00, 10:30 … in their timezone), not the UTC epoch's, so an owner in a zone off the half hour (Kathmandu +5:45, Eucla +8:45, Chatham +12:45) is offered :00/:30 local starts, not :15/:45. The claim recomputes the same slots, so it re-verifies on the same grid. |
| `hours` | Booking-specific hours (`days`/`start`/`end` in the owner's timezone), or `null` to fall back to the owner's business hours (`config_business_hours`). If that row is missing too, the page falls back to Mon–Fri 09:00–17:00 rather than to no limit at all — offering the whole horizon round the clock is the dangerous direction. **Validated for range, not just shape:** `start`/`end` must be real clock times (`00:00`–`23:59`, `400 validation_failed` otherwise), `days` must be non-empty, and `start` must be strictly before `end` (`400 invalid_hours`). Each used to be a `200` followed by a broken live page, with nothing pointing back at the config: an out-of-range time throws `invalid local datetime` inside `computeAvailability`, so **every `/book/<slug>/slots` call answered `502 calendar_unavailable`** — blaming the calendar for a config the owner had just saved; an empty window merely offered nothing. If you meet a booking page 502ing on every slots call, check `hours` first. |
| `buffer_minutes.before` / `.after` | Padding reserved around each booking, enforced against *other bookings too* (both sides of the overlap guard are buffer-expanded, so the gap between two bookings is `before + after`; offered slots keep that same sum-gap from ALL busy time — a slot ending exactly at a busy start is no longer offered — see §L "frontier cells"). |
| `min_notice_minutes` | No slot is offered sooner than this many minutes from now. |
| `horizon_days` | Days of availability per **page** of the public page (1–120), and all a booker sees until they press "Later →". Each page is one calendar read. |
| `max_horizon_days` | How far a booker may page, in days from now (1–365), or `null` for one page only (the default — the reach equals `horizon_days`, the behaviour before paging existed). Must be ≥ `horizon_days`, checked on the **merged** config so a two-step edit cannot store what a one-step edit is refused for (`400 invalid_horizon`). The last page is clamped to it. Raising it costs nothing until a booker actually pages; see "Paging" above. |
| `bookable_over_movable_meetings` | See "What is offered as bookable" below. |
| `location.modes` | Meeting types offered to the booker, in the order shown; array of `{kind, detail?}`. At least one, at most four (`ALL_KINDS.length`), no duplicate kinds. See "Location kinds and the offered set" below. |
| `event_title` | Calendar event title; `{booker_name}` is replaced with the booker's name. |

**Agent-confirm (O9.4).** For an OAuth client listed in `AGENT_CONFIRM_CLIENT_IDS` (§S), a
`PUT` that would publish answers `202 awaiting_confirmation` and is applied only after the
user confirms the emailed link. "Would publish" means turning the page on (`enabled`
false→true), or changing `slug`, `event_title` or `location` while it stays on. Location
is compared in canonical form, so re-sending identical values isn't gated. An edit that
mixes gated and other fields defers as a whole. Disabling the page, or editing it while
it's off, applies at once. The body is validated first, so 400s and `409 slug_taken` come
back immediately. The confirm page shows, in order: a preview of the public page as a
booker will see it after the change (the real `renderBookingPage` in preview mode, with
sample times and no scripts, in a `sandbox=""` srcdoc iframe; no calendar is read; omitted
while no slug is set), then the public URL, the event title as an example with the
booker's name filled in ("Alex Example"), the location and the list of changes (other
fields by plain-English label, from `BOOKING_PAGE_FIELD_LABELS`), then Confirm. The Done
page links to the live page. Confirming re-checks that `BOOKING_PAGE_ENABLED` is still on, that the page's
public state (enabled, slug, title, location) hasn't changed since the request, the
cross-field rules against the live config, and that the slug is still free. Run
`bin/booking-smoke.py` only against envs where the smoke client isn't gated: B1/D1 get a
202 there and fail visibly with the body.

### Location kinds and the offered set

The booker chooses how the meeting happens from a set the owner constrains,
not a single fixed mode. Four kinds (`worker/src/booking/location.ts`):

| Kind | `detail` supplied by | What lands on the calendar event |
|---|---|---|
| `meet` | nobody | asks the calendar provider for a Google Meet link (`addMeet: true`) |
| `phone` | booker, at claim time | `Phone: <booker's number>` |
| `in_person` | booker, at claim time | the booker's free-text place — there is no default, and "TBC" is a normal answer |
| `custom` | owner, at config time | the owner's fixed text, verbatim, which the booker cannot change |

**`phone` collects the BOOKER's number, and never publishes the owner's.**
The old single-mode shape put the owner's `location.detail` on the calendar
event for every non-Meet mode — and that event goes out with
`notifyAttendees: true`, so it mailed the owner's own phone number to every
booker. `locationForEvent` (`worker/src/booking/location.ts`) closes this: for
`phone`/`in_person` it only ever reads the detail passed in at claim time,
never anything stored on the offered mode itself — a legacy `phone` entry's
stored `detail` (the owner's own number) is deliberately never consulted here.

**`custom` text is world-readable.** It renders on `GET /book/<slug>` before
Turnstile, to anyone holding the slug — an owner must not put anything
sensitive there.

**Validation.** `PUT /v1/booking-page` rejects a bad `location.modes` array
with `400 invalid_location` (`validateLocationModes`): at least one mode, at
most `ALL_KINDS.length` (4), no duplicate kinds, `custom` must carry a
non-empty `detail`, every other kind must carry none, and any `detail` is
capped at `MAX_LOCATION_LENGTH` — 200 characters, between the 120-char name
cap and the 2000-char note cap: long enough for a street address, short
enough that one calendar location line stays readable. `POST /book/<slug>`
re-validates independently at claim time: a `location_kind` outside
`ALL_KINDS`, or one carrying a `detail` it shouldn't (or missing one it
needs), is `400 invalid_body`; a kind that is well-formed but not in *this*
page's offered set is `400 location_unavailable` — checked before a slot is
reserved, so a rejected claim never has to release one.

**A legacy `{mode, detail}` row is normalised at read time, falling back to
`meet`.** `loadBookingPage` merges the `__default__` row and the owner's row
SHALLOWLY, so migration 0031 could only rewrite the shared default row — a
per-user row written before this feature still holds the old shape, and the
shallow merge would let it clobber the new `modes` field with `undefined`.
`normaliseLocation` (`worker/src/db/booking-page.ts`) maps that legacy shape
onto the new one on every read, and strips a stored `detail` from any kind
that does not own it — so a legacy `phone` row's owner-supplied number does
not survive onto the new shape either. The same function also drops any
offered `custom` mode left with an empty `detail`, so a mode that would
render as a blank option never reaches the picker.

Operational note: migration 0031 and `normaliseLocation` shipped in the same
release and must stay paired. If 0031 were applied to a D1 while the worker
still lacked the normaliser, any owner row holding the legacy shape would read
back with `modes` undefined. Not a live hazard here, but relevant to anyone
reading the history or contemplating a partial rollback.

**Seeded instance defaults** (migration `0030_booking_page.sql` seeds the row,
`0031_booking_location.sql` rewrites its `location` field to the offered-set
shape; row `owner_subject = '__default__'`, used whenever a user has no row of
their own):

```json
{"enabled":false,"durations_minutes":[30,60],"hours":null,
 "buffer_minutes":{"before":0,"after":10},"min_notice_minutes":240,
 "horizon_days":21,"bookable_over_movable_meetings":false,
 "location":{"modes":[{"kind":"meet"},{"kind":"phone"},{"kind":"in_person"}]},
 "event_title":"Meeting with {booker_name}"}
```

**Slug rules.** `^[a-z0-9][a-z0-9-]{1,30}$` — lowercase alphanumeric or hyphen,
2–31 characters total, may not *start* with a hyphen. Reserved words, rejected
outright (`worker/src/db/booking-page.ts`):

```
cal, book, v1, auth, admin, _static, oauth
```

A slug must also be globally unique — `PUT` returns `409 slug_taken` for a
collision, `400 invalid_slug` for anything the regex or reserved list rejects.
Stored slugs are always lowercase, but the public route lowercases the
incoming path segment before lookup, so a booker who mistypes the case in a
retyped URL still resolves.

`GET /v1/bookings?from=<iso>&to=<iso>` (same bearer gate) lists live bookings
(`reserving` or `confirmed`) overlapping the window, ascending by start. Both
bounds must be ISO 8601 datetimes, with either `Z` or a numeric offset; anything
else is `400 validation_failed` from the schema rather than a 500 out of the
date parsing.

### What is offered as bookable

- **Movable task chunks — yes.** Optical's own busy derivation
  (`deriveBusyBlocks`) drops every Optical-owned calendar chunk, movable or
  pinned; that time is not busy from the booking page's point of view, so it is
  offered. This is deliberate — a movable task will simply be replanned around
  the booking on the next resolve.
- **Pinned task chunks — no.** The booking page adds these back as busy
  (`pinnedChunkBlocks` in `worker/src/booking/availability.ts`), because a
  pinned task has no "replan around it" fallback: its committed time must stay
  blocked.
- **External meetings (not Optical-owned) — no.** Ordinary busy time from
  `deriveBusyBlocks`, never excludable.
- **Owned unpinned meetings, only with `bookable_over_movable_meetings: true`
  AND `OWNED_MEETINGS_ENABLED=true`.**
  `worker/src/booking/availability.ts` gates `resolveBookableOverIds` on
  BOTH the per-user `bookable_over_movable_meetings` flag AND the ops
  kill-switch `OWNED_MEETINGS_ENABLED` (`readMeetingConfig(env).enabled`) —
  when the env flag is off, resolves stop re-stamping/clearing
  `movable_verdict` rows entirely, so a lingering fresh `ok:true` verdict must
  not be trusted either. `worker/src/booking/bookable-over.ts` itself then
  requires all of:
  1. `isOwnedMovableMeeting` — the owner organises it and at least one
     non-resource, non-self attendee exists.
  2. Its `tasks` row carries a **fresh, positive `movable_verdict`** — the last
     resolve actually promoted this meeting to the solver as movable. Every
     resolve stamps `body.movable_verdict = {at, ok, reason}` on every meeting
     task in its window (`worker/src/meetings/movable-verdict.ts`): `ok:false`
     with a `reason` for each freeze path (`attendee_availability_unknown`,
     `no_constraining_attendees`, `imminent_notice`, `commit_stability`,
     `off_grid_start`, `no_availability_windows`, `event_missing`,
     `not_owned_movable`, `group_placed`), `ok:true` on a genuine
     promotion. With `GROUP_COST_MOVES_ENABLED` on, a meeting nobody has
     accepted that has an Optical invitee is promoted (`ok:true`) even under
     an accepted-only policy, so its time is bookable; with it off it is
     `no_constraining_attendees` there. An
     ordinary meeting held at its slot by group pricing stays `ok:true`
     (a booking over it displaces it, and displacement always ends in a
     move or today's behaviour); a found meeting is `group_placed` even in
     a plan that moves it. A verdict that is
     **absent** (never resolved, or row predates the field), **stale**
     (older than `MOVABLE_VERDICT_MAX_AGE_MS`, 7 days — one full resolve cycle)
     or **negative** all mean *not bookable*. This fails closed by design:
     degrade-to-immovable (§J) is an in-memory decision of one resolve, so
     before the verdict existed a permanently-frozen meeting was indistinguishable
     in D1 from a movable one and its time was offered anyway.
  3. That row is **unpinned** (`pinned_at IS NULL`) and **not terminal**
     (`status NOT IN ('done','cancelled')`, read from the authoritative column,
     not the body's copy) — both checked live and independently of the verdict,
     because both are newer information than the last resolve. A hand-set pin
     means `build-problem` holds the task in place; a done or cancelled row has
     dropped out of the resolve's solver set, so it stops being re-stamped and
     its last `ok:true` verdict would otherwise linger until it aged out.
  4. Its start clears the meeting notice window WITH headroom:
     `now + (MEETING_MIN_NOTICE_MINUTES + RESOLVE_HEADROOM_MINUTES) * 60_000`.
     `RESOLVE_HEADROOM_MINUTES` (60) exists because the resolve that freezes an
     owned meeting as `imminent_notice` uses the exact same
     `MEETING_MIN_NOTICE_MINUTES` boundary — without headroom, a meeting
     starting at precisely `now + notice` could be offered and claimed, then be
     inside the notice window (and frozen) by the time the webhook-triggered
     follow-up resolve runs, permanently double-booking it.
  5. It has no **confirmed** booking of its own already — otherwise a second
     booker could take a slot the first booker already holds.

  Operator note: to see why a meeting is not being offered, read the verdict
  directly — `SELECT json_extract(body,'$.movable_verdict') FROM tasks WHERE
  json_extract(body,'$.source.external_id') = '<google event id>'`.

Existing bookings (`reserving` or `confirmed`) are always subtracted from
availability too, on top of all of the above — regardless of the flag, no
booker can double-book a slot another booker already claimed.

### Public read cache and limits

`GET /book/<slug>/slots` is anonymous and unchallenged by design (the page has
to show times before a booker meets Turnstile), and `GET /poll/<id>/grid` and
`PUT /poll/<id>/response` can be driven by anyone holding an invitee link.
All three recompute availability from the owner's calendar, so all three sit
behind a short-TTL calendar cache and two rate limiters
(`worker/src/public-read/`). Nothing else does.

**Order of checks.** Feature flag, slug/token, page enabled and membership
(`delisted_skip`) first, exactly as before: a disabled, unknown or delisted
page is the same 404 (or 401 for a bad poll link) and never touches the
limiter or the cache, so a warm entry can't outlive a delisting or a flag
flip. Then the per-IP limit, on every request. Then the cache lookup; only a
miss spends the page's per-slug/per-poll budget, right before it reads the
calendar. Everything read
from D1 — bookings, pinned tasks, movable verdicts, business hours, the page
config and the owner's tz — is read fresh on every request.

**Cache.** The owner's calendar read is kept in the Cache API
(`caches.default`) for `PUBLIC_READ_CACHE_TTL_SECONDS` (default **60**;
`"0"` turns the cache off; capped at 300). The key is a SHA-256 of
(entry version, deployment = `OAUTH_ISSUER` origin, provider, owner subject,
own-write generation, window), under the request's origin at
`/__optical/public-read-cache/v1/<hash>`, so the URL carries no subject and
dev and prod (two hosts in one zone) never share an entry. The window is
widened to whole UTC hours before keying: page windows start at the server's
`now`, so an exact key would be new on every request, and the wider read only
adds busy time at the edges. Durations share an entry (the calendar does not
depend on the duration); each page is its own entry. Requests that miss at
the same instant are not collapsed (the Cache API doesn't, and a promise
can't safely be shared across Workers requests), so a simultaneous burst can
cost a few reads before the first entry lands; the per-page limiter bounds
it. What is
stored is a projection of each
event — id, start, end, status, `isAllDay`, `eventType`, the
`scheduler_chunk_id` and `optical_poll_id` tags, and the `self`/`resource`
flags of the organiser and attendees — with **no titles, no addresses, no
response statuses** and no other extended properties. A miss returns the same
projection, so a hit and a miss compute identical slots. A cache error falls
back to the live read (`public_read_cache_error {op}`); a provider error is
never cached.

Why the Cache API and not KV: the cache is free to write and evicts itself,
where KV bills every write, has a 60 s minimum TTL and global eventual
consistency, and would persist calendar-derived data in a global store. The
trade-off is that the Cache API is per data centre, so a burst spread across
colos costs one read per colo.

**Where the cache actually works.** Cloudflare's Cache API page says cache
operations are functional for Workers on custom domains, and "not currently
available" for Workers fronted by Cloudflare Access; `*.workers.dev` is not
listed as functional. So:
- a deployment on a custom domain (prod, dev) should cache;
- a deployment reachable only on `*.workers.dev` reads live on every request;
- our Access applications cover only `/admin/dev-ui` (`infra/main.tf`, the
  `scheduler` and `scheduler_dev` applications), and the docs don't say
  whether a path-scoped Access app turns the cache off for the rest of the
  host. Treat it as unverified.

Wherever the cache doesn't work, every request is a miss, so both limiters
count every request (30/min per IP, 120 calendar reads/min per page).
**Live check** (do this once per env after the first deploy): set
`DEBUG_LOG = "true"`, load a booking page twice within a minute while
`npx wrangler tail --env dev --format json | grep dbg_public_read_cache`
runs; the second load must log `{"hit":true}`. `{"hit":false}` on both means
the cache is a no-op there.

**Own writes show at once.** Optical's own calendar writes never wait out the
TTL. A booking-page claim and a poll booking each leave a `bookings` row, read
fresh on every request, which blocks the same time as the event. Commit (a
pinned task's chunk, a moved owned meeting) is covered by the key's
**own-write generation**: the owner's task-row count plus their newest
`tasks.updated_at` (`ownerWriteGeneration`, no migration). It costs one D1
query per request on the `tasks_owner` index that reads all the owner's task
rows, done ones included, so it grows with the owner's task history. Commit writes the calendar first and stamps the plan's task
rows after, so the generation only moves once the new times are on the
calendar, and the next public read misses and reads live. Writes that only
free time (a deleted chunk, a decline-cancelled booking's event) can still
read busy for up to the TTL, which never over-offers. Any task-row edit also
moves the generation, so an owner busy editing tasks gets fewer cache hits;
the per-page limiter still bounds the reads.

**Staleness.** A calendar change made outside Optical can take up to the TTL
to show on the public page: a freed slot appears up to 60 s late, and a slot
the owner has just taken stays on offer for up to 60 s. Nothing can be
double-booked by this, because **the booking claim re-verifies against the
live calendar**, never the cache: a claim on a stale slot gets
`409 slot_unavailable` with a fresh list. A booking made through the page is
in D1, so it blocks its slot on the very next request. On a poll, a save can
be validated against a region up to 60 s old; the poll booking engine
(`worker/src/polls/booking.ts`) reads live before it books. Never cached: the
claim's re-verification and post-claim refresh, poll booking (auto-book,
deadline, `bookBest`, explicit `book`), the organiser status page, the poll
API, resolve, commit, the `.ics` feed and every authenticated read.
`worker/test/public-read/wiring.test.ts` pins the call sites.

**Rate limits.** Two Workers Rate Limiting bindings, declared in every env
block of `worker/wrangler.toml` (bindings don't inherit, so each env has its
own `namespace_id`s: prod 1001/1002, dev 2001/2002):

| Binding | Key | Counts | Default |
|---|---|---|---|
| `PUBLIC_READ_IP_LIMITER` | `ip:<CF-Connecting-IP>`; an IPv6 address is keyed on its /64 (`ip:2001:db8:0:1::/64`). Shared by the booking and poll reads | every request | 30 / 60 s |
| `PUBLIC_READ_TARGET_LIMITER` | `book:<slug>` or `poll:<id>` | cache misses only (each one is a calendar read) | 120 / 60 s |

The per-IP check runs first, on every request; a request with no
`CF-Connecting-IP` (not through Cloudflare's edge) skips it. The per-page
budget bounds calendar reads, not page views: a cache hit costs no calendar
read, so it spends nothing, and a burst of visitors on a warm page can't lock
anyone out of it. IPv6 is keyed on the /64 because one subscriber is
routinely handed a whole /64. Over either limit:
**`429 {"error":"rate_limited"}` with `Retry-After: 60`**, and no calendar
read. A poll save turned away per-IP is refused before its body is read; one
refused on its miss is refused before any write. Either way nothing is
saved.
The booking page shows "Too many requests right now. Please wait a minute and
try again." on the availability line; the poll page shows the same on its
status line and keeps the invitee's painted selection. The binding counts per
Cloudflare location and is eventually consistent, so these are abuse
ceilings, not exact quotas. A missing or failing binding fails open with a
`public_read_limiter_unbound` / `public_read_limiter_error` warning (the cache
still bounds provider reads).

**Tuning.** The limits are not vars: change `simple = { limit, period }` on
the env block's `[[ratelimits]]` entry (period is 10 or 60) and redeploy,
then update `worker/test/public-read/wiring.test.ts`, which pins every block
at the defaults. A change to the top-level (prod) values must also go into
the `ratelimits` option in `worker/vitest.workspace.ts`: the vitest pool's
bundled wrangler 3 doesn't read `[[ratelimits]]`, so the suite declares the
two limiters itself, and the wiring test fails if the copies drift. The same
blocks also declare a third binding, `V1_WRITE_LIMITER` (the `/v1` write
budget; "Auth model", "Request limits (SR-02)"), which is deliberately **not**
mirrored there: the wiring test pins that the mirror holds only these two. The TTL
is the `PUBLIC_READ_CACHE_TTL_SECONDS` var (unset in every env = 60). The vitest suite pins it to `"0"` (vitest.workspace.ts) because the
Cache API outlives a test; the cache's own tests set it explicitly.

**Deploying.** Nothing to create first: a rate-limit `namespace_id` is just a
number, and the Cache API needs no binding. The `[[ratelimits]]` key needs
the repo-pinned wrangler 4 (`wrangler deploy --dry-run` lists both as
`Rate Limit` bindings). Smoke steps B3/B9/B10/B10b make a handful of reads,
far under the limits.

### What happens on a booking

`POST /book/<slug>` runs, in order: a request-body size cap
(`MAX_CLAIM_BODY_BYTES`, 16 KB, checked against `content-length` *before* the
body is buffered or parsed — a real claim is under 3 KB, and this is the one
thing that has to precede the challenge, since verifying it means reading the
token out of the body); Turnstile verification (no DB read, no calendar fetch,
no field validation and no row until the challenge passes); body
validation (the booker's address must pass `parsePublicAddress`,
`worker/src/util/public-address.ts`, the same rule as poll guest join
(SR-32): printable ASCII only, exactly one `@`, a dot-atom local part
without `<>"',;`, a hostname domain of at least two labels with an
alphabetic TLD, 6–254 characters after trimming; anything else, including
non-ASCII letters, quoted local parts, IP-literal or single-label domains
and numeric TLDs, is `400 invalid_body`); a **client-IP check** — a request with no `cf-connecting-ip` is
refused `400 client_ip_required` rather than counted, because hashing the empty
string files every such caller into one constant bucket and turns the per-IP cap
into a global cap of 5 shared by unrelated bookers. Behind Cloudflare the edge
always sets the header and a client cannot forge it; the header is absent only
when the worker is *not* fronted by Cloudflare, which in practice means
`wrangler dev` — **a local `curl` claim now 400s, and that is deliberate**; a
rate-limit check — max **5 claims per IP per 24h** and max **20
claims per page (owner) per 24h** (`MAX_CLAIMS_PER_IP_24H` /
`MAX_CLAIMS_PER_PAGE_24H`, `worker/src/booking/turnstile.ts`; the IP is never
stored raw, only `hashToken(ip, hashingKey(env))`) — returning `429
rate_limited` past either. That check is only the cheap early refusal, before
the calendar read; the caps are **enforced inside the claim INSERT** (SR-30,
below), since claims in flight together all read the counts before any has
inserted. Then a fresh, re-computed slot check
against the *server's* availability, never the client's cached list; an atomic
D1 claim (`INSERT ... WHERE NOT EXISTS`, buffer-aware — no Durable Object
needed, a single SQLite statement is the whole mutual-exclusion primitive),
whose `WHERE` also counts the same rows as the early check (this IP hash's
and this owner's claims created in the last 24 h, any status but `failed`)
against the two caps, so counts and insert are one atomic step. A claim the
INSERT refuses is told apart by re-reading the counts: at a cap it answers
`429 rate_limited` with **no** courtesy recompute (a claim that both overlaps
and is at the cap answers 429, where it used to answer 409); otherwise it is
the overlap guard's `409` as before;
then a Google Calendar `createEvent` with the booker as the sole attendee
(`sendUpdates`/notify on) and a location built by `locationForEvent` from the
booker's `location_kind` against the page's offered set (see "Location kinds
and the offered set" above) — a Meet link for `meet`, otherwise text on the
event's `location` field for `phone`/`in_person`/`custom`.

Once the event exists, the **owner is emailed** a booking notice from and to
their own mailbox (Gmail or Graph, the same `NotificationProvider.sendPollEmail`
path as the poll organiser's "You booked" mail and the decline-cancel notices;
`renderBookingOwnerNotifiedEmail`, `worker/src/booking/emails.ts`). Google's
invitation goes to the booker only and never tells you about an event on your
own calendar, so without this the owner heard nothing. Subject `New booking:
<name>, <when>`; body: booker name and address, the start in the owner's
effective tz (`getHomeTz`, fallback `SCHEDULER_TZ`) with the zone named, the
duration, how it happens (video call — the join link is *on the event*, since
neither provider's `createEvent` returns it; the phone number or place the
booker gave; the owner's fixed `custom` text), and the booker's note, escaped
and labelled as their own words, not checked by Optical. It is self-addressed,
so `OUTBOUND_MAIL_DAILY_CAP` never counts or refuses it. Best-effort and off
the response path (`waitUntil`): a provider-construction or send failure never
fails the booking or changes the `201`. It is sent even when the confirm write
then fails (the event exists either way), never when the calendar write fails.
One log line per booking, booking id only: `booking_owner_notified {ok: true,
bookingId}` (info) or `{ok: false, bookingId, error}` (error). A delisted
owner's page is already a 404, so no notice is ever sent for one.

- **The claim loses a race** (the D1 guard matches an existing row, so
  `claimSlot` returns null) → `409 slot_unavailable`, with a freshly recomputed
  `slots` list so the client can repaint. If *that* recompute cannot read the
  calendar the answer is still `409`, just with the `slots` key omitted — the
  claim has already lost and the guard needed no calendar to know it, so a 502
  would blame the wrong thing and send the client down its generic error path
  instead of the one that clears the selection.
- **Calendar write fails** → the reservation is released (`bookings.status =
  'failed'`) and the slot re-opens; the booker gets `502
  calendar_write_failed`.
- **Calendar write succeeds but the confirm write fails** → the row is left
  `reserving` (**not** released) — the event and invite already exist, so the
  calendar is the truth, and re-offering that time would be worse than one row
  needing a manual look. Booker gets `502 booking_unconfirmed`. Operator
  action: find the `bookings` row by timestamp, confirm the Google event
  exists, and manually set `status='confirmed'` + `google_event_id` to match
  (or delete the row if the event was never actually created).

**The webhook path is identical to any other calendar change**: creating the
event fires the owner's existing calendar webhook, which triggers a resolve.
Because the new event is organiser-self with one attendee, it is picked up as
an ordinary owned meeting on the next import (`isOwnedMovableMeeting` has no
special case for booking-created events) and competes for slots like any other
task.

**A displaced movable meeting or task is never moved automatically. The
calendar genuinely double-books until the owner opens the resulting
proposed-plan email and accepts it** (`POST /v1/plans/<plan_hash>/accept`).
Between the booking landing and that accept, the booker's slot and whatever it
collided with both sit on the calendar at the same time. Say this plainly to
anyone reporting a "double-booked" complaint — it is expected until the next
accept, not a fault.

That reassurance holds only because the displaced thing is one Optical can
actually move: a movable task chunk, or a meeting whose `movable_verdict` was
`ok:true` when the slot was offered. It does **not** cover a meeting the planner
has frozen — there the double-book is permanent, since no future resolve will
propose relocating it. That is precisely why condition 2 above gates on the
persisted verdict rather than on `pinned_at`. If a complaint involves a
collision that never clears after an accept, check the meeting's verdict first:
an `ok:false` verdict on a meeting whose time was nonetheless offered is a bug,
not expected behaviour.

### A booking is never silently relocated

Once a booking becomes an owned-meeting task (above), whether it can itself be
relocated on a later resolve is decided by exactly the same machinery as any
other owned meeting (§J) — there is no booking-specific case anywhere in the
code. What holds a booker's chosen slot in place is **two** rules, and which one
does the work depends on the account's `attendee_enforcement` policy. A fresh
booking's attendee is always `needsAction` (the booker is invited, not asked to
accept, when the event is created):

- **Under the `not_declined` default** — a `needsAction` booker *is* a
  constraining attendee, so their free/busy is queried. For an external booker
  (any address Google can't return free/busy for from this account) it is
  unreadable, so the meeting degrades to immovable, frozen at its slot with an
  `attendee_availability_unknown` warning
  (`movable_verdict.reason = "attendee_availability_unknown"`).
- **Under `accepted` or `accepted_or_tentative`** — a `needsAction` booker is
  *not* constraining, so no free/busy is queried at all and the unreadability
  above never comes into play. The constraining set is **empty**, and an empty
  set is itself a freeze: `movable_verdict.reason =
  "no_constraining_attendees"`. An empty set means nobody's availability is
  known, never that nobody's availability matters.

So a booking is never relocated while its booker has not accepted, whatever the
policy. Once the booker accepts *and* their free/busy is readable (a same-domain
/ shareable address), the booking becomes an ordinary owned movable meeting and
a later resolve may propose relocating it — subject to the usual accept gate, so
the owner sees and approves the move before the booker is notified.

> Regression note: the second rule was added after review found that under an
> accepted-only policy the first one does not apply. The booking was promoted as
> freely movable with a positive verdict, and the planner could email the booker a
> reschedule of the slot they had just picked off a public page. `freezes a
> meeting whose only attendee has not responded, under an accepted-only policy`
> in `worker/test/planning/resolve-meetings.test.ts` guards it.

### Cancelling a booking (`POST /v1/bookings/{id}/cancel`)

`cancelBooking` (SR-31, `worker/src/handlers/booking-page.ts`, behind
`BOOKING_PAGE_ENABLED` and `scheduler:write`) lets the owner cancel one of
their bookings. It deletes the calendar event with `notifyAttendees: true`,
so the booker gets the calendar's own cancellation (Optical sends no mail of
its own), then CAS-marks the row `'cancelled'` (`markCancelled`), so the slot
is offered again at once. The public page's slot cache may still show it busy
for up to `PUBLIC_READ_CACHE_TTL_SECONDS` (60 s); a claim in that window
re-verifies live and succeeds.

| Row state | Answer |
|---|---|
| No row, another owner's, or `failed` | `404 booking_not_found` |
| `reserving` (claim between INSERT and event write) | `409 booking_in_progress` |
| Made by a meeting poll (`poll_id` set) | `409 poll_booking` (cancel the meeting in the calendar) |
| Already `cancelled` | `200 {status:"cancelled", event_deleted:false}` (a retry never fails) |
| `confirmed` | delete, then CAS → `200 {event_deleted:true}` |
| Calendar delete fails | `502 calendar_write_failed`, row untouched, retry |
| Act-as, the actor's access is really gone | `409 delegation_access_lost` |

- **Delete before the CAS**, as the decline sweep does: a crash in between
  leaves a confirmed row whose event is gone, which the webhook's delete
  signal then releases (§M); the reverse order could leave a live event for a
  cancelled row. A lost CAS (a concurrent cancel, or the sweep, closed the
  row first) answers `event_deleted:false` and writes no audit row.
- **Act-as.** The delete runs on the actor's own credential (SR-51), never
  another delegate's; a delegated denial is re-verified before it answers
  `409 delegation_access_lost`.
- **Agent-confirm.** For an `AGENT_CONFIRM_CLIENT_IDS` client the call runs
  its refusals above, then defers (`202 awaiting_confirmation`); the user is
  emailed a confirm link (the actor, under act-as) showing booker, time,
  length and how. Confirming re-checks `BOOKING_PAGE_ENABLED` and that the
  row is still `confirmed` with the same event id and start, else "This
  wasn't done" (`stale`).
- **Trace.** Audit row `booking_cancelled` (subject = owner, actor = caller),
  log `booking_cancelled {bookingId, eventDeleted, actedFor}`; a delete
  failure logs `booking_cancel_delete_failed` (booking id and error name
  only).

### Known limitations

- **The ICS feed and the booking page disagree on tentative events.** The ICS
  builder (`worker/src/calendar-feed/build-busy-ics.ts`) treats every
  non-cancelled event as busy, tentative included, with no flag to change that.
  The booking page's availability computation (`deriveBusyBlocks`, shared with
  the planner) respects `TENTATIVE_IS_BUSY` (default `"false"` in both `[vars]`
  and `[env.dev.vars]`), so a tentative event reads as *free* there. Net effect
  at the default: a slot the ICS feed shows as busy can still be offered and
  booked on the booking page.
- **The calendar overlay parser still has known recurrence gaps.** `EXDATE` is
  honoured (see the overlay-parsing note earlier in §K), but `RDATE`, linking a
  `RECURRENCE-ID` override back to its parent series (a moved occurrence
  double-counts), and `FREQ=MONTHLY`/`FREQ=YEARLY` expansion are not. All three
  over-report rather than under-report.
- **Deleting a booking's calendar event by hand releases the slot after the
  grace, not at once** (SR-31). The row is the source of truth for slot
  availability (it is subtracted in `computeAvailability` regardless of
  calendar state). The webhook's delete signal stamps the row
  (`stampGoneEvents`, §M "Mechanism"), and the decline sweep re-verifies
  after `BOOKING_DECLINE_GRACE_MINUTES` plus up to one 5-minute tick: still
  gone → the row is closed quietly (`'cancelled'`, no mail) and the slot
  re-opens; restored (Google's undo keeps the id) → the stamp is cleared.
  To release one at once, the owner calls `cancelBooking` ("Cancelling a
  booking" below) instead of deleting the event. **Two gaps keep the manual
  fallback below:** an owner with no armed webhook channel gets no delete
  signal, and a **delegated Microsoft principal** never reports deletions
  (delegated sync reads a plain `calendarView` with no delta tombstones,
  `microsoft-calendar-provider.ts`, "Delegated sync never uses delta"), so a
  hand-deleted event there is never released automatically — the owner
  uses `cancelBooking`, or you delete the row. Confirm you have the right row
  first (binding `DB`, not the database name
  `scheduler-dev` — the dev database is only defined under `[env.dev]`, so the
  bare name doesn't resolve):

  ```bash
  op run --env-file=.env -- npx wrangler d1 execute DB --env dev --remote \
    --command "SELECT * FROM bookings WHERE google_event_id = '<event-id>'"
  ```

  then

  ```bash
  op run --env-file=.env -- npx wrangler d1 execute DB --env dev --remote \
    --command "DELETE FROM bookings WHERE google_event_id = '<event-id>'"
  ```

- **`GET /book/<slug>/slots` is still unauthenticated and unchallenged**
  (the page has to show slots before a booker meets Turnstile). It is now
  throttled per IP (every request) and per slug (calendar reads only), and
  its calendar read is cached for 60 s ("Public read cache and limits"
  above), so a script costs at most one provider read per owner, page window
  and colo per TTL, and at most 120 calendar reads a minute per slug per
  colo. Both are per data centre, so a client spread
  across many colos still gets more than one colo's worth.

- **A confirm-path failure can strand a `bookings` row in `reserving`
  indefinitely.** As described above, when the calendar write succeeds but
  `confirmBooking` then fails, the row is deliberately left `reserving` (it
  matches the calendar state and keeps the slot blocked) and the route logs
  the booking id and event id and returns `502 booking_unconfirmed`. Nothing
  reaps these rows automatically. Find candidates with (binding `DB`, not the
  database name — see the note above):

  ```bash
  op run --env-file=.env -- npx wrangler d1 execute DB --env dev --remote \
    --command "SELECT id, owner_subject, slug, start_utc, created_at FROM bookings WHERE status = 'reserving' AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-5 minutes')"
  ```

  `google_event_id` is **always `NULL`** on a `reserving` row — only
  `confirmBooking` ever sets it, together with `status='confirmed'`, so the
  column gives no signal here. **Check the calendar first, not the column:**
  `confirmBooking` only ever fails *after* `cal.createEvent` already succeeded,
  so the code's own invariant is that the event almost certainly exists — find
  it on the owner's calendar around `start_utc` (search by the booker's email,
  or by the `optical_booking` extended property matching the row's `id`), then
  set `status='confirmed'` and `google_event_id` to match by hand. Only delete
  the row if a real search of the calendar around that time turns up nothing.

- **The 404s are opaque, but the timing is not.** Feature-off, unknown-slug
  and disabled-page all return the same byte-identical 404 body, but
  `resolvePage` (`worker/src/booking/route.ts`) does 0, 1 and 3 D1 queries to
  reach each of those three outcomes respectively (0: the env flag check short
  circuits before any query; 1: `findOwnerBySlug` misses; 3: `findOwnerBySlug`
  hits plus the two parallel reads inside `loadBookingPage`). Slug existence is
  therefore in principle observable by response timing. Accepted, not
  mitigated.

- **Booker `name` and `note` are stored raw and sanitised only on the way to
  Google.** They are length-capped at 120 and 2000 characters
  (`MAX_NAME_LENGTH`/`MAX_NOTE_LENGTH`), and the copy that reaches the calendar
  event title/description goes through `sanitiseForCalendar`
  (`worker/src/booking/route.ts`): angle brackets and control characters are
  stripped, and the title additionally collapses newlines and runs of
  whitespace to a single line. That is deliberately narrow — Google renders a
  limited HTML subset in event descriptions, so an unstripped `<a>` in a note
  becomes a live link in an invitation sent from the owner's account. **The
  `bookings` row keeps the text exactly as submitted**, so the owner sees what
  the booker really typed. Consequence: anything added later that renders the
  stored values anywhere else (an admin UI, a digest email, a log viewer) must
  escape them itself — the D1 copy is raw and nothing upstream escapes it.

- **The booker's email address is never verified.** The claimant chooses who
  receives the invitation, and Google sends it from the owner's own account,
  DKIM-signed. Sanitising bounds what that message can *say*; it does not stop
  it being addressed to a stranger. `event_title` still defaults to `"Meeting
  with {booker_name}"` — keeping booker-authored text in the subject line is a
  deliberate product call, and the sanitising above is what makes it safe. The
  real fix is emailing a confirmation link to the address before writing the
  event; it is deferred, not done.

### Smoke

```bash
op run --env-file=.env -- uv run bin/booking-smoke.py > /tmp/booking-smoke.out 2>&1
# Microsoft, against dev (with the Microsoft provider enabled there):
op run --env-file=.env -- uv run bin/booking-smoke.py --provider microsoft > /tmp/booking-smoke-microsoft.out 2>&1
```

Required env: `SCHEDULER_URL`, `A_BEARER`, `A_REFRESH`, `A_EXPECTED_EMAIL`,
`TURNSTILE_SECRET_DEV` (`A_CLIENT_ID` optional, defaults to `smoke-cli`).
`--provider` (`google`/`microsoft`, default `$SMOKE_PROVIDER` or `google`)
picks the calendar client the F2-equivalent public-page flow runs through and
is checked against `GET /v1/whoami` in preflight, before the Turnstile secret
is ever swapped. `--wrangler-env` (only `dev`, the default) picks the
deployment: it selects `TURNSTILE_SECRET_DEV` to restore after the harness's
test-secret swap (see "Dev test-key pair" above) and pins the direct-D1
cleanup to dev's own database (`assert_smoke_db`). Redirect to a file as
shown — smoke output in this repo is verbose enough to overflow terminal
buffers.

The claim step sends a `location_kind` — `POST /book/<slug>` now requires one
— so the harness exercises the offered location kinds as part of claiming a
slot.

What each step proves (smoke-assertion audit, 2026-11-07):

- **Preflight** refuses a `*.workers.dev` `SCHEDULER_URL`: B8's
  `optical_deployment` and D10a's rebook link are the `OAUTH_ISSUER` origin,
  so run against the custom domain.
- **B2** also finds a Turnstile `data-sitekey` of the `0x…` shape on the page.
- **B6** claims with a note carrying markup (`Smoke note <b>unchecked</b>`).
- **B7**: the `409`'s page-0 list no longer offers the taken start, and with
  `D1_DATABASE_ID` exactly one `reserving`/`confirmed` row holds it.
- **B8** reads the live event back: `optical_booking` = the booking id,
  `optical_deployment` = the target's origin, the booker an attendee in
  `needsAction`, the title template substituted, the booker's address in the
  description, no conference (Graph: `isOnlineMeeting` false), `confirmed`.
- **B8b** reads the owner's "New booking" notice from A's own Sent folder
  (Gmail, or Graph Sent Items): exact subject with the slot in the owner's
  tz (`GET /v1/timezone`), the booker's address, `(30 minutes)`, the booker's
  number, the untrusted-note label and the note with its angle brackets
  stripped, and never the legacy owner number. It needs the owner's mailbox
  readable (`GOOGLE_GMAIL_READ_SCOPE_ENABLED` / `MICROSOFT_MAIL_READ_SCOPE_ENABLED`
  with A re-consented); otherwise it prints `B8b SKIP`, never a pass.
- **B10** fetches pages 0 and 1 back to back: both windows exactly 7 days,
  page 1 starting where page 0 ends and page 0 starting now (±5 s), every
  slot inside its own window, the owner's tz and 30 minutes on both.
- **B10b** claims page 1's first start (`201`, then gone from page 1) and a
  start 15 days out, past the reach (`409 slot_unavailable` with no `slots`
  key). A base run therefore creates two bookings, both cleaned up.
- **Cleanup**, in order: restore the secret and verify it at the edge, delete
  every event of the run (also one found only by its `optical_booking` stamp),
  delete the rows, disable the page and check `/book/smoke-book` answers 404,
  put the owner's `config_booking_page` row back as the run found it (deleted
  when they had none, their own config written back when they had one; direct
  D1, read before B1, so it needs `D1_DATABASE_ID` and otherwise the page is
  left disabled), then re-read the calendar (and D1) for residue. Decline mode
  restores the row the same way. Anything in
  `CLEANUP — NOT cleaned` makes the run exit 1 (`CLEANUP INCOMPLETE`), even
  after `ALL PASS`.

Optional: `D1_DATABASE_ID` (dev's own db, `scheduler-dev`) plus
`CLOUDFLARE_API_TOKEN`
enable the harness to delete the `bookings` rows it creates directly via
`wrangler d1 execute` in its cleanup step. **Without `D1_DATABASE_ID` the
harness cannot delete that row itself** — it prints the manual `wrangler d1
execute ... DELETE FROM bookings WHERE id = '<id>'` command for each of its two
rows instead, reports them as NOT cleaned up in its `CLEANUP` summary and exits
1. An operator who skips that
manual step leaves a `reserving`-turned-`confirmed` row behind that permanently
blocks the `smoke-book` slot it claimed (same failure mode as the stuck-row
limitation above) — always check the `CLEANUP — NOT cleaned` list at the end
of the run and act on it.

Needs the credential env vars that only exist in the operator's shell — do not
attempt this from an agent session; hand the command to him instead.

## L. Meeting polls

An organiser proposes a duration + candidate date range for a meeting; invitees
paint their availability (free / if-needed) on a public grid page, no sign-in
required; the poll auto-books the best slot once everyone has responded, or at
its deadline against whoever has. Booked events are ordinary calendar meetings
— not `tasks` rows, and not movable by the owned-meetings feature regardless
of `OWNED_MEETINGS_ENABLED` (see "Immovability mechanism" below).

### Enabling the feature

**Gate flag (per-env, in `wrangler.toml`):**

```toml
# Under the target environment's [vars] block (e.g. [env.dev]):
MEETING_POLL_ENABLED = "true"
```

Default OFF (unset). Prod stays off; dev is on. The two route families gate
differently while the flag is off:

- **`/poll/*`** (the invitee-facing page, grid, join, and organiser status
  page — a mix of unauthenticated and bearer-authenticated handlers, see
  "Organiser status page" below) — every handler returns a plain **404**
  (`worker/src/polls/route.ts:129` `flagOn`, checked at each handler, e.g.
  `:379`, `:571`, `:794`). This is deliberate: a disabled feature must look
  identical to a poll id that never existed, not leak its own existence via a
  different status code.
- **`/v1/polls*`** (the organiser API — note the path is `/v1/polls`, not
  `/v1/meeting-polls`; `POST /polls`, `GET /polls/{id}`, `POST
  /polls/{id}/nudge`, etc., mounted under `/v1`) — returns **403**
  `{error:"feature_disabled"}` (`worker/src/handlers/polls.ts`, the
  `feature_disabled` guard in the poll route handlers).

The flag also gates the hourly cron sweep
(`worker/src/cron/scheduled-entry.ts:93` — the sweep is a no-op tick when off,
not an error).

**Enablement steps (dev):**

```bash
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
```

**Agent-confirm and the mail cap.** For an OAuth client listed in
`AGENT_CONFIRM_CLIENT_IDS`, the poll ops that email or book wait for the user's emailed
confirmation (§S "Poll ops"). Every poll email to an invitee is sent from the organiser's
mailbox and counts against `OUTBOUND_MAIL_DAILY_CAP` (§S "Outbound mail cap"):
`createMeetingPoll`, `nudgeMeetingPoll` and `updateMeetingPoll` answer
`429 mail_cap_exceeded` before any write; the cron sweep, guest joins and the
deadline-extended re-link skip capped invitees without rotating their links; cancellation
always succeeds and logs the capped sends. `bin/poll-smoke.py` stops with a clear message
when it gets a 202, so it can't run against a gated env.

**Invitee reads are cached and rate limited.** `GET /poll/<id>/grid` and
`PUT /poll/<id>/response` recompute the organiser's paintable region from
their calendar, so after the invitee token check they go through the same
per-IP limit (`ip:<addr>`, IPv6 by /64, 30/min, every request, shared with
the booking page), the same 60 s calendar cache, and a per-poll budget
(`poll:<id>`, 120/min) spent only when a cache miss reads the calendar; see
§K "Public read cache and limits". Over a limit is
`429 {"error":"rate_limited"}` with `Retry-After: 60` and no calendar read. A
save turned away per-IP is refused before its body is read, and one refused on
its miss before any write, so nothing is saved; the page keeps the painted
selection and says to wait a minute. A save is
validated against a region up to 60 s old; booking (auto-book, deadline,
`book`, `bookBest`) and the organiser status page read the calendar live.

Migrations 0033 and 0034 (guest-join rate limiting; see "Guest joins" below)
must land before deploy, same as any other migration — they auto-apply in
sequence via `d1 migrations apply`. No new OAuth scope is required — meeting polls
use the notification/calendar providers already wired up for booking pages,
so existing accounts need no re-consent.

### Cron sweep behaviour (`worker/src/cron/poll-sweep.ts`)

The hourly sweep has its **own dedicated cron trigger** — `"0 * * * *"` is a
separate entry in both `[triggers]` (prod, `worker/wrangler.toml:106`) and
`[env.dev.triggers]` (dev, `worker/wrangler.toml:241`), alongside (not
sharing) the `"0 4 * * *"` daily-cleanup entry. `scheduled-entry.ts` dispatches
on `event.cron === POLL_CRON` as its own branch (`worker/src/cron/scheduled-
entry.ts:25,90`), distinct from `CLEANUP_CRON`. **If you ever need to change
the poll-sweep cadence, edit the `"0 * * * *"` line, not the `"0 4 * * *"`
one.** The sweep walks every subject's `open` polls whose deadline has passed
or whose nudge cadence is due:

- **Deadline fallback.** Once `now >= deadlineUtc`, the poll is booked against
  whoever responded (dropped invitees and non-responders excluded from the
  candidate ranking) — see "Booking semantics" below. A poll with zero
  responders at its deadline escalates instead of booking nobody's slot.
- **Nudges.** Two cadences, both idempotent per poll episode (re-armed by an
  `updateMeetingPoll{deadlineUtc}` deadline extension — see below):
  - **deadline − 24h**, for every poll **except one created inside that
    window** — i.e. whose `createdAt` is already at or after
    `deadlineUtc − 24h`. That poll's invite already carries the urgency, and
    the invite link was just minted; firing a nudge on the next hourly tick
    would re-mint-and-store the invitee's token (`mintAndStoreInviteeUrl`),
    killing the link that email just sent (a real dev-run failure — see
    the internal backlog's "poll created inside the 24h nudge window" card). The
    guard compares `createdAt` against `deadlineUtc − 24h` on every sweep —
    it is computed, not stamped, so it can't re-arm on its own, but it still
    composes with an `updateMeetingPoll{deadlineUtc}` extension: if the
    extension pushes `deadlineUtc − 24h` past `createdAt`, the poll becomes
    eligible for a real final nudge at the new deadline.
  - **lifetime midpoint**, only for polls whose lifetime (`createdAt` to
    `deadlineUtc`) exceeds 7 days.
  Neither cadence fires until the poll is at least `MIN_NUDGE_AGE_MS` (6h)
  old, regardless of the window/lifetime math — an ordinary poll (e.g. a
  24h05m lifetime) is born just *outside* the deadline−24h window above, so
  the born-inside-window guard alone doesn't catch it, and without this floor
  it would still final-nudge minutes after its invite email went out. Vacuous for the midpoint cadence in practice
  (its earliest possible firing is `createdAt + 3.5d`, always past 6h) — kept
  anyway as cheap, self-documenting defence-in-depth. Same computed-not-
  stamped, deadline-PATCH-composing shape as the window guard.
  A poll first swept late enough for both cadences to be due at once (e.g.
  after downtime) gets ONE combined nudge email per non-responder, not two.
- **Failure isolation.** Each poll is swept in its own try/catch; one poll's
  failure (a throwing booking attempt, a bounced notification) is logged and
  counted, never aborts the sweep for the rest of that tick.

### Booking semantics

- **All-in auto-book.** The moment every non-dropped invitee has responded at
  least once, `maybeBookOnAllIn` ranks candidate slots and books the best one
  immediately — it does not wait for the deadline or the cron tick.
  **Exception — guest-link polls wait for the deadline regardless.** If the
  poll's `guestTokenHash` is set (i.e. `createMeetingPoll` was called with
  `guestLink: true`) and the poll is still `open`, `maybeBookOnAllIn` returns
  without booking OR escalating (`worker/src/polls/booking.ts:643`) — even
  once every named invitee has responded. Escalating would flip status away
  from `open`, which would foreclose guest joins just as early as booking
  would; only the deadline (`bookAtDeadline`) is allowed to close out a
  guest-link poll while it's `open`. This applies to both trigger paths that
  call `maybeBookOnAllIn` — `PUT /poll/:id/response`'s all-in check AND
  `updateMeetingPoll`'s invitee-removal re-attempt (`removeInviteeIds`) — so
  removing the blocking invitee on a guest-link poll does not force an early
  book either. The guard is scoped to `status === "open"` only: once a
  guest-link poll is already `needs_attention`, joins are already impossible
  (guests can only join an `open` poll), so the removal rescue path proceeds
  normally there. **Practical effect: the organiser only learns whether a guest-link
  poll's responses intersect at the deadline** — there is no early
  escalation email to warn of a disjoint set while there's still time to act.
  An organiser who wants to book earlier than the deadline must do so
  explicitly via `resolveMeetingPoll {action:"book", slotStartUtc:...}` or
  `{action:"bookBest"}` (see below) — both bypass this guard entirely
  (different code paths, neither gated by `guestTokenHash`). The wait has no
  revocation switch once the guest
  link is minted — even after `MAX_GUESTS_PER_POLL` (20, see "Guest joins"
  below) makes further joins impossible in practice, `guestTokenHash` stays
  set on the poll row and the guard keeps applying until the deadline.
- **Deadline fallback books best-among-responders, and now re-validates its
  own due-ness.** At the deadline, only invitees who actually responded (and
  aren't dropped) constrain the ranking; non-responders are excluded from
  time-choosing but are still invited to the booked event (see "Attendee
  list" below). `bookAtDeadline` re-checks `now >= deadlineUtc` against a
  freshly-fetched poll row (`worker/src/polls/booking.ts:687`), rather than
  trusting the cron sweep's due-ness snapshot — the sweep snapshots its
  `open`-and-due poll list once before looping, and earlier polls in that
  same tick can take multi-second calendar round-trips, so by the time a
  later poll's `bookAtDeadline` call runs, an intervening
  `updateMeetingPoll{deadlineUtc}` call could have pushed its
  deadline out. Without the re-check, that poll would book anyway against
  the stale snapshot — silently overriding the organiser's extension, and,
  for a guest-link poll, foreclosing exactly the joins the guard above exists
  to protect.
- **Empty intersection escalates, never books a bad slot.** If no candidate
  slot satisfies every required invitee (or, at the deadline, there are zero
  responders), the poll flips to `needs_attention` and the organiser gets an
  escalation email with near-miss slots (each: "works if you drop X"). The
  poll is never auto-booked into a slot that doesn't actually satisfy the
  ranking.
- **The grid never offers a slot the claim would then reject (W1, fixed
  2026-08-17, corrected 2026-08-17 after an adversarial review refuted the
  first fix).** `candidateStarts` used to widen an existing busy block (or
  bookings row) by `before` minutes on its leading edge and `after` minutes
  on its trailing edge — swapped from the minimal correct rule for raw busy
  time, and worse, ignoring how `claimSlot`'s own overlap guard actually
  behaves against a bookings row: both callers pass a guard already padded by
  the candidate's own before/after, and `claimSlot` then re-pads THAT guard
  by before/after again — the two paddings compose, so the real clearance a
  bookings row requires on *either* side of a candidate is `before + after`,
  not `before` or `after` alone, and (a first fix here got this wrong too)
  not `max(before, after)` either, since `max() < before + after` whenever
  both are non-zero. Live-D1-verified: `{before:15, after:10}`, an existing
  row 01:45-02:15Z — a candidate ending 01:00Z (15-min gap, exactly
  `max(before,after)`) is offered by a max()-based grid but `claimSlot`
  still returns null; only a 25-min gap (`before+after`) actually clears.
  Before either fix, the grid offered a start the claim always rejected,
  silently, as `slot_taken`; for a poll this meant a real (if unlucky)
  candidate got walked into the ranked list, failed its claim, and could
  exhaust the walk into a spurious `needs_attention` escalation with no
  genuinely bookable candidate ever tried (live: HIDDEN poll `p_930ec249`,
  `before:0`/`after:10`, two frontier candidates both died this way — that
  specific case happens to survive both the max() and sum() fixes, since one
  buffer was 0). The fix expands EVERY busy block (raw calendar busy and
  bookings rows alike — the grid has no way to tell them apart by the time it
  sees a flat `busy` list) by `before + after` on both sides, so a start the
  grid offers is never one `claimSlot` then refuses; it deliberately
  over-suppresses busy-adjacent (non-booking) slots by `min(before, after)`
  per edge — zero under the shipped default `{before:0, after:10}` — as a
  simplicity trade-off rather than tracking which busy source needs which
  rule. A slot ending exactly at a busy start (or starting exactly at a busy
  end) is no longer offered once `before != after`.
- **`needs_attention` is not terminal.** The organiser can `book` a specific
  slot or `bookBest` (book whoever's in, no slot picking — see below) via
  `resolveMeetingPoll`, or edit the poll via `updateMeetingPoll`: removing an
  invitee (`removeInviteeIds`) re-attempts auto-book, and extending the
  deadline (`deadlineUtc`) reopens the poll to `open` and starts a new
  response episode — see "`updateMeetingPoll`" below.
- **`resolveMeetingPoll {action:"bookBest"}` — book the best slot for
  whoever has responded, right now, without picking a slot yourself.** Ranks
  candidates against exactly `bookAtDeadline`'s required-set rule (non-dropped
  invitees with at least one response — factored into one shared helper in
  `worker/src/polls/booking.ts` so the two can't silently diverge) and books
  the top workable slot via the same `bookPollSlotInternal` walk every other
  booking path uses, so the booked event's attendee list, hidden-invitee
  notice, and organiser notification are all identical to any other booking
  path — non-responders are ranked out but still invited. Fires on `open`
  *and* `needs_attention` (a rescue, same posture as `book`), ignores the
  guest-link wait (an organiser override, not an automatic trigger), and
  ignores the deadline entirely — that's the point. **On failure it never
  escalates.** Unlike the all-in and deadline paths, a `bookBest` that finds
  no qualifying slot (`no_qualifying_slot`), loses a race to a concurrent
  booking (`poll_already_claimed`), or finds the poll itself went terminal
  mid-walk (booked/cancelled by something else while `bookBest` was still
  working — `poll_not_actionable`) leaves the poll's status exactly as found
  — `open` stays `open`, `needs_attention` stays `needs_attention` — and
  sends no escalation email; the failure is reported in-band via the HTTP
  response (400 `no_responders`, 409 `book_failed` or `invalid_status`, or
  502 `calendar_unavailable`) instead. Escalating on a synchronous,
  exploratory "try booking now" would be a surprising side effect: it would
  freeze future auto-book (a save on an escalated poll never auto-books) and
  kill a live guest-join link (joins need status `open`), neither of which
  the organiser asked for by trying `bookBest`. Zero responders is a 400
  `no_responders` — unlike `bookAtDeadline`, which escalates on zero
  responders, `bookBest` never escalates at all (same reasoning).
  **A calendar-write failure aborts immediately, unlike a candidate-read
  failure or the all-in/deadline paths.** `resolveMeetingPoll{action:"book"}`'s
  502 is always a *read* failure (candidate re-check before the single slot
  the caller specified). `bookAtDeadline`/`maybeBookOnAllIn` keep walking
  ranked candidates past a transient calendar-*write* failure — a later
  candidate succeeding is exactly what those automatic paths want — up to
  the walk cap below. `bookBest` is the one path that aborts on the FIRST such
  write failure (502 `calendar_unavailable`) instead: without this, a
  provider write outage made `bookBest` claim → create → fail on EVERY
  ranked candidate in a single HTTP request (confirmed PoC: 80 `createEvent`
  calls, ~161 provider round-trips for one request), reporting the
  misleading `no_qualifying_slot` instead of the real outage, and risking the
  Workers subrequest budget on a long poll range.
- **A provider rejection of the event stops the walk at once (SR-32).** When
  `createEvent` answers 400/422 the provider throws
  `CalendarWriteRejectedError` (Google's error reason or Graph's
  `error.code`, never the body, which can echo addresses): the event itself
  was refused, typically an invitee address the provider won't take or a
  meeting option the account can't create (Graph's `addMeet` on a Teams-less
  MSA mailbox, a Google `conferenceData` request), so every other slot would be refused the same way. The claim is failed, log
  `poll_booking_write_rejected {pollId, status, reason}`, and the walk stops:
  the all-in and deadline paths escalate (`needs_attention`, organiser mail),
  `bookBest` answers `502 calendar_unavailable`, and an explicit
  `resolveMeetingPoll {action:"book"}` answers `409 book_failed` with detail
  `calendar_write_rejected` (the confirm page reads "your calendar refused
  the event (an attendee address, or a meeting option it doesn't support,
  such as a video link)"). The remedy is to drop or correct the invitee, or
  change the poll's location (both `updateMeetingPoll`), then book.
- **At most 3 failed writes per walk (SR-32).** The all-in and deadline walks
  give up after `MAX_WRITE_FAILURES_PER_WALK` (3) plain write failures
  (401/429/5xx, transient) and escalate like `no_slot`; log
  `poll_booking_walk_capped {pollId, failures}`. A one- or two-write fluke
  still lets a later candidate book; a provider outage costs at most three
  claims, reads and writes per trigger instead of the whole ranked list, and
  now escalates where it used to walk everything. A `bookBest` after the
  outage books.
- **`needs_attention` unlocks invitee edits — it does not freeze the poll.**
  Both `GET /poll/:id/grid` and `PUT /poll/:id/response`
  (`worker/src/polls/route.ts:520`, `:548`) treat `needs_attention` the same
  as `open`: an invitee's existing link keeps working, and they can keep
  revising their painted availability, for as long as that link is valid
  (the same deadline+7-day-grace token lifetime as any other invitee link —
  once past that, the link is unreachable regardless of poll status, which
  is the existing posture, not something this changes). What's different
  from `open` is what a save does next: `PUT /response` only fires
  `maybeBookOnAllIn` when the poll is (freshly re-read as) `open`
  (`worker/src/polls/route.ts:669`) — a save on an escalated poll is
  persisted but never triggers an auto-book. The poll still doesn't need a
  human in the loop for every resolution, though: besides the organiser's
  manual `resolveMeetingPoll` call, `updateMeetingPoll` can also resolve it —
  a removal that actually drops a row, or disabling the guest link, fires
  the same best-effort booking re-attempt as the old `dropInvitee` did (see
  "`updateMeetingPoll`" below), and a deadline extension reopens the poll to
  `open` outright, starting a new response episode. A save by itself is
  simply never enough. The handler re-reads status immediately before firing that check rather
  than trusting the snapshot `resolveInvitee` captured at the top of the
  request, because a sibling invitee's save can escalate the same poll in
  the window between them (review finding B-R1) — this narrows the race to
  the much smaller gap between that re-read and `maybeBookOnAllIn`'s own
  internal re-read, it does not close it; a poll could in principle still
  escalate in that residual window and get one further all-in attempt
  against it. Accepted, not fixed further — same class of micro-window as
  the other timing gaps in this section. Separately, the deadline-passed 409
  in `PUT /response` (`worker/src/polls/route.ts:556`) is gated to
  `status === "open"` only: it exists solely to stop an `open` poll's
  invitee from racing the cron's `bookAtDeadline` in the up-to-~59-minute
  window between a passed deadline and the next hourly sweep, and a
  `needs_attention` poll has no pending `bookAtDeadline` to race, so there is
  nothing for that 409 to protect there.
- **Manual nudge stays closed on `needs_attention`, by design — the unlock
  above doesn't extend to it.** `POST /v1/polls/{id}/nudge` still 409s
  unless `status === "open"` (`worker/src/handlers/polls.ts:709`). Reasons
  this remains a gate even though the grid/response paths unlocked: nudge
  only emails *non*-responders, and an escalated poll typically has none
  left to chase; it rotates each non-responder's capability token, which
  would kill the very links the escalation email just told the organiser
  still work; and the sanctioned way to re-open or re-deliver links on an
  escalated poll is `updateMeetingPoll{deadlineUtc}` (a deadline extension),
  not nudge.

### `updateMeetingPoll` (`PATCH /v1/polls/{id}`)

The organiser-facing edit endpoint: change the title, location, or deadline,
add/remove invitees, or toggle the guest-join link. For an agent-confirm client
(`AGENT_CONFIRM_CLIENT_IDS`, §S) any real change, title and location included,
answers `202 awaiting_confirmation` and applies only once the user confirms. `extendDeadline` and
`dropInvitee` used to live under `resolveMeetingPoll` — they moved here
outright (see internal design notes), since they're edits to the
poll, not booking-resolution actions; `resolveMeetingPoll` now only takes
`book`/`bookBest`. There are no aliases — a caller still sending
`resolveMeetingPoll{action:"extendDeadline"}` or `{action:"dropInvitee"}`
gets a 400 (the actions are gone from `ResolveBody`'s discriminated union).

**Request body** — every field optional, at least one required (400
`no_changes` on an empty body):

```jsonc
{
  "title": "…",                                  // 1..200 chars, same rule as create
  "location": { "kind": "…", "detail": "…" },     // validatePollLocation, whole-object replace
  "deadlineUtc": "…",                             // strictly after the current deadline; validateDeadline (1h floor, ≤ 23:59 rangeEnd)
  "addInvitees": [{ "email": "…", "name": "…" }], // restore-if-dropped; 400 duplicate_invitee against an existing non-dropped email or an in-batch duplicate
  "removeInviteeIds": ["pi_…"],                   // by invitee id (same addressing as the old dropInvitee); unknown id -> 404 invitee_not_found; already-dropped id -> 200 no-op
  "guestLink": true | false                       // toggle; true-when-enabled or false-when-disabled is a no-op
}
```

**Status gate**: editable while `open` or `needs_attention`; 409
`invalid_status` on `booked`/`cancelled` (checked up front, and again via
`casSetPollStatus` on the deadline arm, so a booking landing concurrently
wins over the extension). Only a deadline change flips `needs_attention`
back to `open` (+ clears the per-episode nudge/escalation stamps) — every
other edit leaves status alone. An invitee added to an escalated poll can
paint (the grid stays unlocked for `needs_attention`, see "Booking
semantics" above) but a save there still never auto-books; the organiser
resolves manually or extends the deadline, same as today.

**Validation is all-or-nothing**: every supplied field is validated before
any write; any single failure 400s the whole request with nothing written.
The post-patch non-dropped invitee count (existing − removals + additions +
restores) must stay ≤ 20 (the same cap `createMeetingPoll` enforces), else
400 `too_many_invitees`. That count includes guest-joined rows, not just
named invitees — a poll whose guest link has already attracted a full house
of joiners can hit the cap on an `addInvitees` PATCH with room seemingly
left on the roster. This is deliberate, not an oversight: the cap bounds
*required attendees*, and a guest who joined is a required attendee exactly
like any named invitee (see "Attendee list on the booked event" below).
Re-adding a previously removed/dropped email
**restores** that row (same invitee id, painted cells intact) rather than
hitting the `UNIQUE(poll_id, email)` constraint — an id removed and
re-added by email in the *same* call nets out as a deliberate re-invite
(fresh token, one invite email).

**Apply order**: removals → additions/restores → title/location/guestLink →
deadline last, so an added invitee's invite email already renders the final
(possibly just-extended) deadline. All DB writes commit before any email
sends; sends are per-recipient, non-fatal, logged by invitee id never
address (the established R1-F6 posture).

**Booking re-attempt**: if any removal actually dropped a row, or the guest
link was disabled (lifting the "Booking semantics" wait-for-deadline guard
above), the handler fires ONE best-effort `maybeBookOnAllIn` at the end
(failure swallowed, same as the old `dropInvitee` behaviour), then re-reads
the poll so the response reflects a booking that just landed.

**The least-email principle governs every arm** — people with existing links
are never disturbed and their links keep working, except where token
mechanics force otherwise (the deadline arm):

| Change | Who gets emailed |
|---|---|
| Add invitee | The new invitee only (normal invite email, personal tokenised link) |
| Restore a dropped invitee | The restored invitee only (invite email, fresh link) |
| Remove invitee | The removed invitee only (a new, polite removal notice — no poll link, since theirs is now dead) |
| Change location | Nobody. Location surfaces only at booking time (the booked event + booking-notice emails; the invitee grid page and invite/nudge emails never show it), so anyone reaching a booking sees the new value automatically |
| Change title | Nobody. Invitees see it on next page load |
| Enable/disable guest link | Nobody |
| Extend deadline | Every non-dropped invitee (deadline-extended email + re-issued link) — **except** invitees added in the same PATCH call, whose invite email already carries the new deadline |

The organiser is never emailed by this endpoint — they made the call; the
API response is the confirmation.

**Response** (200): the poll's post-patch, re-read state — `id`, `status`,
`title`, `deadlineUtc`, `location`, `bookedSlotUtc`, `gcalEventId`, and
`invitees` (same `InviteeSummary` shape as `getMeetingPoll`), plus
`guestUrl` — present **only** when this call newly *enabled* the guest link
(see the carried-forward edge below).

**Known edges carried forward from before this endpoint existed:**
- The organiser's status-page token is **not** re-minted on a deadline
  extension — see "Link rotation and re-issue" below. A saved `statusUrl`
  link still expires at the *original* deadline + 7 days regardless of how
  many times the poll is later extended; the bearer/MCP path on the same
  route (`GET /poll/:id/status` with no `?t=`) is unaffected.
- **Enabling an already-enabled guest link cannot return the URL; a
  disable-then-enable rotates it.** Guest-link creation stores only the
  token's *hash*, never the raw token, so there is nothing to hand back on
  a no-op re-enable (`guestLink:true` when already enabled is a no-op, no
  `guestUrl` in the response, hash unchanged). `guestLink` is a single
  boolean, so one PATCH cannot both disable and re-enable it — getting a
  fresh, retrievable guest URL is a two-PATCH operation: one call to disable
  it (`guestLink:false`, which NULLs the hash), then a later call to enable
  it again (`guestLink:true`, which mints a new one and returns it).
- **A removed invitee's painted cells persist, excluded from aggregates; a
  restore revives them.** Removal only flips `dropped`; nothing in
  `poll_responses` is deleted. The dropped-filter that already excludes
  dropped invitees from ranking/aggregates (`db/polls.ts`'s `dropped = 0`
  filters, the required-set computation in `handlers/polls.ts`) is what
  makes the removal take effect — restoring the same email later brings the
  same invitee id, same painted cells, straight back into consideration.

### Organiser status page (`GET /poll/:id/status`)

An HTML page showing everything about a poll: every invitee's roster entry
(display name, hidden-invitee pseudonym, responded/dropped state), the
per-cell aggregate (who painted what, real names — organisers never see
pseudonyms), and — while `open` — the current live-ranked candidate slots
(`worker/src/polls/route.ts:793-830`).

**Aggregate rendering: icons under a two-tier header, not per-cell text**
(`worker/src/web/poll-status-page.ts`'s `aggregateTable`). Each invitee's row
shows a checkmark (`✓`, free) or a half-circle (`◐`, if-needed) per cell
instead of the word; a `<p class="legend">` below the table spells both out
once. The column header is two rows — a colspanned UTC date row above a row
of time-only labels per cell — rather than the old single row that repeated
the full `YYYY-MM-DD HH:MM UTC` string in every column: that repetition
pinned each column's width to its longest label regardless of how narrow an
icon cell actually needs to be, which is what made the table wider than it
needed to be. Two variants of each icon exist for accessibility: the table
cells use the labelled variant (`role="img"` + `aria-label`, since a bare
`<span>` has no implicit ARIA role for the label to attach to), while the
legend uses a separate `aria-hidden` decorative variant with no
`aria-label` — otherwise the legend's own icons would double-announce
right next to their spelled-out "free"/"if needed" text.

The page accepts **either of two independent auth paths** (`worker/src/polls/
route.ts:861-895`):

- **A `?t=<token>` capability token** — the `statusUrl` `createMeetingPoll`
  returns is `${OAUTH_ISSUER}/poll/${pollId}/status?t=${token}`
  (`mintStatusToken`/`statusUrlFor`, `worker/src/handlers/polls.ts:113-123`).
  The token carries `purpose:"poll-status"`, is bound to `pollId` + the
  organiser's `subject`, and its TTL is the same deadline+7-day-grace formula
  as invitee tokens. It is **not stored or rotatable** like invitee tokens —
  the status page is read-only, so there is nothing to invalidate on reuse
  (`worker/src/handlers/polls.ts:108-111`). `resolveStatusToken`
  (`worker/src/polls/route.ts:175-185`) verifies the signature + expiry, the
  purpose/pollId binding, AND re-checks ownership against the DB
  (`getPollForSubject`) rather than trusting the token's claimed subject
  alone. This is what makes `statusUrl` directly clickable in a browser (a
  plain navigation can't carry an `Authorization` header) — the query param
  takes priority when present. The token also carries the organiser's identity-anchor
  tag (`identityAnchorTag`, `worker/src/auth/identity-rebind.ts`, a keyed hash of provider,
  provider subject and whether a credential is stored), and `resolveStatusToken` refuses it (404, as for an unknown poll)
  while the account is anchored to a different identity than the one that minted it: after
  an admin rebind (§S) or a provider switch (§O). A same-identity sign-in keeps it alive.
  A token with no tag (minted before this build) is refused outright, because a status
  link lives until the poll deadline + 7 days and a deadline has no upper bound. **So at
  deploy every existing poll's `statusUrl` stops opening in a browser, in every
  deployment, prod and trial included.** Organisers use `getMeetingPoll` (MCP) or the
  bearer path below; polls created after the deploy get working links. A pre-0037 account
  (NULL `provider_subject`) gets its anchor at its first sign-in after the deploy, which
  changes the tag, so that user's own open status and accept links die once.
- **`requireOwner`** (bearer + subject, no `?t=` present) — the same gate
  `/v1/polls*` uses, for the MCP/curl path.

Both paths resolve through the same ownership check, so a poll id that exists
but belongs to a different subject 404s either way — never a 403 that would
confirm the id's existence to the wrong caller.

**`guestUrl`** (also returned by `createMeetingPoll`, only when the request
set `guestLink: true`) is different: it's `${OAUTH_ISSUER}/poll/${poll.id}?
g=<guestToken>` and *is* meant to be shared/clicked — no auth header needed.
Opening it renders the join form (`renderPollJoinFormPage`,
`worker/src/polls/route.ts:403-411`), which POSTs to the Turnstile-gated,
per-IP-rate-limited `/poll/:id/join` (see "Guest joins" below) to get the
visitor their own personal per-invitee link by email.

### Attendee list on the booked event

Per the operator's binding wave-3 decision: **all non-dropped invitees are required
attendees** on the booked calendar event, including guests and deadline
non-responders (`worker/src/polls/booking.ts` — the attendee objects carry no
`optional` field, so they default to required). The deadline fallback only
excludes non-responders from *choosing* the time; it does not exclude them
from the invite.

**Exception — hidden invitees.** An invitee who checked "hide my name from
other people voting on this poll" is *excluded* from the event's attendee
list entirely (their email would otherwise leak on the calendar invite to
every other attendee, defeating the point of hiding). Instead, once the event
is confirmed, they get a private booking-notice email with a minimal
`METHOD:PUBLISH` `.ics` attachment (BCC-equivalent — Google Calendar has no
real BCC for event invites). Trade-off, accepted for v1: no RSVP tracking for
that invitee, and no automatic update if the event is later changed. This is
acceptable because poll-booked meetings are never relocated (next section) —
there is nothing for them to miss an update about. An all-hidden poll books
with zero attendees on the calendar event; that is correct, not a bug.

**Related, accepted v1 limitation: Google Meet knock-to-enter.** When the
poll's location kind is `meet` (`worker/src/booking/location.ts` —
`addMeet: true` on the created event), being off the attendee list can also
mean a hidden invitee is not auto-admitted to the Meet call: Google Meet's
knock-to-enter gating gives automatic entry to attendees on the invite, so a
hidden invitee may have to knock and wait to be let in — or be missed
entirely if no one is watching the waiting room — despite having voted for
the meeting. They still get the booking-notice email with the `.ics`
attachment, which carries the meeting's details, but not automatic Meet
admission. Accepted alongside the BCC trade-off above for the same reason:
fixing it would mean putting their real email back on the attendee list.

### Organiser notifications

The organiser gets emailed at two points beyond the escalation email covered
in "Booking semantics" above:

- **On a successful booking** (`renderPollBookedEmail`,
  `worker/src/polls/emails.ts`) — sent from `bookPollSlotInternal`
  (`worker/src/polls/booking.ts`), strictly after `confirmBooking`, the same
  placement as the hidden-invitee booking-notice email; the content build AND
  the send both happen inside one try/catch, so nothing after `confirmBooking`
  can throw out of `bookPollSlotInternal` uncaught (a booking that actually
  succeeded must never surface as a 500, with a retry then hitting a 409
  because the poll is already booked). One call site covers every booking
  path (all-in, deadline fallback, manual `resolveMeetingPoll` book), since
  they all route through this function. States the slot (in the organiser's
  own timezone, reusing the `availability.tz` already resolved for the live
  feasibility re-check — no extra DB read), duration, and location — for a
  Google Meet booking this reads "Google Meet (link is on the calendar
  event)" rather than a URL, since Meet's own join link is minted
  asynchronously by Google and isn't known at this point. Lists who's on the
  calendar invite versus who was notified privately (hidden invitees — the
  organiser always sees their real name here, never their pseudonym) — and,
  since this email is the organiser's only signal those people were reached
  at all, the "notified privately" list reflects booking-notice sends that
  actually SUCCEEDED, with a separate "could not notify" line naming anyone
  whose booking-notice send failed. Never sent when the booking itself fails
  (calendar-write failure, a lost claim/CAS) — this is the successful-booking
  counterpart to the escalation email, not an unconditional "we tried"
  notice. Send failures are logged by poll id only and never undo or fail the
  booking.
- **On an invitee response save** (`renderPollResponseSavedEmail`,
  `worker/src/polls/emails.ts`) — sent from `PUT /poll/:id/response`
  (`worker/src/polls/route.ts`), fire-and-forget via `c.executionCtx.waitUntil`
  (same idiom as the existing `fireMaybeBookOnAllIn` all-in-booking hook), so
  it never fails the response save it fired from. States the respondent's
  real name (never the pseudonym), whether this is their first response or a
  revision, and how many of the poll's non-dropped invitees have now
  responded. **A stateless 15-minute per-invitee quiet-period debounce**
  gates repeat saves (`RESPONSE_NOTIFY_COOLDOWN_MS` in
  `worker/src/polls/route.ts`): a first response always notifies; a later save from an
  already-responded invitee notifies again only once a ≥15-minute gap has
  passed since their PREVIOUS SAVE. This needs no migration — it reads the
  pre-save `respondedAt` already on the invitee row — but that column is the
  invitee's last save time, not their last-notified time: `markResponded`
  stamps it on every save unconditionally, including saves this gate
  suppresses. So the window slides on every save, not just notified ones: an
  invitee who keeps revising at shorter intervals generates no further
  emails until they actually stop for 15 minutes. A continuous burst of
  saves produces exactly ONE email total (the first response), never a
  resend partway through the burst. The save itself is never gated, only the
  notification. See "Known v1 limitations" below for the residual bound.
  Ordering across the two `waitUntil` promises is not guaranteed: the final
  all-in save queues the booking and this notification independently, so the
  organiser may receive "responded (n of n)" AFTER "You booked" — both are
  individually accurate.

### Cancellation (`POST /v1/polls/{id}/cancel`)

The organiser can cancel an `open` or `needs_attention` poll
(`worker/src/handlers/polls.ts`, the cancel route). No data is deleted; the
poll row's status flips to `cancelled`.

- **CAS-guarded, not a blind write.** The status flip is
  `casSetPollStatus(db, poll.id, "cancelled", ["open", "needs_attention"],
  ...)` — a compare-and-swap against the poll's status at write time, not a
  read-then-write built from the `getPollForSubject` snapshot taken earlier
  in the handler. A booking (via the all-in path or the cron's
  `bookAtDeadline`) can land in the gap between that read and this write; a
  blind `UPDATE` would have clobbered a just-booked poll back to
  `cancelled` while leaving its calendar event live (booking.ts's own
  compensation logic only fires when a *booking* attempt loses a race, not
  when a later cancel overwrites one that already won) — and every invitee
  would then get a false "no meeting will be booked" cancellation email
  about a meeting that, in fact, exists. The CAS closes that: if the swap
  doesn't land (poll was already `booked` or `cancelled` by the time this
  call's write executes), the handler returns `409 {error:"invalid_status"}`
  and sends no emails. A poll already `booked` or `cancelled` at the initial
  read is rejected the same way, before the CAS is even attempted.
- **On success, every non-dropped invitee is emailed a cancellation
  notice** — invited and guest kinds alike, hidden invitees included. Each
  send is a private, per-recipient email (`renderPollCancelledEmail`,
  `worker/src/polls/emails.ts`) stating the poll is cancelled, no meeting
  will be booked, and any link the recipient is holding can be disregarded
  — there's no CTA or link in the email itself, since there's nothing left
  for the recipient to do. A *dropped* invitee gets nothing here; they were
  already told, implicitly, that they're out of the required set when they
  lost access. Each send happens in its own try/catch; a failure is logged
  by invitee id only (never the address — the established R1-F6 posture)
  and does not fail the cancel or block the remaining sends — the poll is
  already durably cancelled by that point regardless of how many
  notification sends succeed.
- **A guest join racing a cancel can miss the notice.** `POST
  /poll/:id/join` and the cancel handler are not mutually exclusive: a
  guest whose join lands after the invitee list is read for the
  cancellation loop (or after the loop has already finished) becomes an
  invitee on an already-cancelled poll without ever receiving a
  cancellation email. Accepted v1 window, same class as the other
  read-then-act races in this section — the guest-join handler's own status
  check still stops them from doing anything useful with the new link
  (joining is gated to `open` polls in the first place, so most instances of
  this race are actually foreclosed by that gate; the residual case is the
  narrower window inside the cancel handler itself, between the CAS landing
  and the notification loop completing).

### Immovability mechanism (poll meetings are excluded, not pinned)

Poll-booked events are tagged `extendedProperties.private.optical_poll_id` at
creation. `worker/src/meetings/identify.ts`'s `isOwnedMovableMeeting` rejects
any event carrying that tag **before any other check**, regardless of whether
`OWNED_MEETINGS_ENABLED` is on. The event therefore never becomes a `tasks`
row at all — it is ordinary calendar busy time to the scheduler, the same as
any external meeting. **There is no pinned task row to look for**; do not
confuse this with the owned-meetings `pinned_at` mechanism (§J) — a poll
meeting has no task row to pin.

**Known latent coupling:** `updateEvent` on the calendar provider replaces
`extendedProperties` wholesale rather than merging
(`worker/src/providers/google-calendar-provider.ts:343`) — a future caller
that patches a poll-booked event's `extendedProperties` without preserving
`optical_poll_id` would silently un-tag it and make the event movable. Nothing
in the current codebase does this (the identify-filter shields the poll tag
today), but it is worth knowing about before adding a new `updateEvent` call
site that touches a poll event.

**Deletion outside the resolved window.** Same class of limitation as the
owned-meetings §J: if a poll-booked event is deleted from Google Calendar,
Optical only notices when the week containing it is next resolved (irrelevant
here in one sense, since poll meetings hold no task row to reconcile — but the
underlying `bookings` row can go stale until then).

### Guest joins

`POST /poll/:id/join` is Turnstile-gated and per-IP rate-limited. The per-IP
limit counts *attempts*, recorded in the dedicated
`poll_join_attempts` table (migration `0034_poll_join_attempts.sql`:
`(poll_id, ip_hash, created_at)` plus an index). Every join attempt is
recorded before the handler branches on whether the address is a new guest,
an already-invited invitee, or a dropped one — so all of those paths consume
the same per-IP budget, not only the ones that insert an invitee row.
(The earlier `0033_poll_guest_rate_limit.sql` added `ip_hash`/`created_at` to
`poll_invitees` for an insert-counting scheme; that column-based count was
replaced by the `poll_join_attempts` table because it left the
already-invited and dropped paths unthrottled — the 0033 columns remain but
the live rate limit no longer reads them.) On top of the per-IP limit sits
the `MAX_GUESTS_PER_POLL = 20` poll-scoped circuit breaker
(`worker/src/polls/route.ts`) — defence in depth, not a replacement.

Both caps are **counted inside the INSERT** (SR-30): `recordJoinAttempt`
inserts the attempt only while this poll and IP hash hold fewer than 5
attempts in the last 24 h (a capped attempt is not recorded, `429
rate_limited`), and `insertGuestInvitee` inserts the guest only while the
poll holds fewer than 20 live (non-dropped) guests — the same silent `202`
as the pre-check's at-cap arm when a concurrent join took the last place.
A separate count read first let joins in flight together all pass it; the
route's guest-count read is now only a cheap pre-check.

**Address rule.** The joining address must pass `parsePublicAddress`
(`worker/src/util/public-address.ts`, SR-32), the booking-page claim's rule
(§K "What happens on a booking"): printable ASCII, one `@`, dot-atom local
part, hostname domain with an alphabetic TLD; anything else is `400
invalid_body`. The accepted address is lower-cased as before.

**Anti-oracle.** The join response is identical (`202 {sent:true}`, no URL in
the body) whether the submitted email is a brand-new guest or an address
already on the poll — the personal link is only ever emailed to the address
supplied, never returned in the API response. This stops a guest-link holder
from probing which addresses are already invitees (which would otherwise
defeat "hide my name" more thoroughly than the poll's own respondent list
ever could).

### Link rotation and re-issue

- **A `updateMeetingPoll{deadlineUtc}` deadline extension re-issues every
  non-dropped invitee's capability token** (including invitees who already
  responded) and emails them the new link; the old link stops resolving. This
  also reopens a `needs_attention` poll to `open` (via `casSetPollStatus`,
  409ing `invalid_status` if a booking lands concurrently — see the endpoint
  contract above) and clears the per-episode nudge/escalation stamps, so a
  new deadline starts a genuinely new response window. Each re-issue email
  send is best-effort and non-fatal: if the provider fails to send to one
  invitee, the PATCH still succeeds and that invitee's token has already
  rotated (their old link is dead) — leaving them without a working link. A
  manual nudge only re-emails *non-responders*, so an invitee who had
  **already responded** before the extension cannot be recovered by nudge;
  the remedy for them is a second `updateMeetingPoll{deadlineUtc}` call
  (which re-emails all non-dropped invitees). A v1 edge worth knowing when a
  send provider is flaky mid-extend. Exception: an invitee added in the
  *same* PATCH call (`addInvitees`) is not double-emailed — their invite
  email already carries the new deadline.
- **A deadline extension does NOT re-mint the organiser's status-page
  token.** Only invitee tokens are re-issued by `updateMeetingPoll`'s
  deadline arm (`worker/src/handlers/polls.ts`) — there is no corresponding
  `mintStatusToken` call there. The `statusUrl` token's TTL was fixed at
  creation time to the *original* deadline + 7 days
  (`worker/src/handlers/polls.ts:113-115`), so a saved `statusUrl` link stops
  resolving at that original expiry even if the poll has since been extended
  to run longer. The bearer/MCP auth path on the same route is unaffected —
  the organiser can always fall back to `getMeetingPoll` (or their own bearer
  client hitting `GET /poll/:id/status` with no `?t=`) for current state. A
  v1 edge, not fixed: worth knowing if a long-running poll gets extended more
  than once.
- **A nudge re-sends the invitee's existing link; a deadline change replaces
  it.** Only a hash of each invitee's token is stored, so every email that
  carries a link (invite, nudge, deadline extension, restore, guest join)
  re-mints the token and re-stores its hash. The token's expiry is absolute,
  `deadline + 7 days` (`worker/src/polls/invitee-token.ts`), so re-minting
  for an unchanged deadline signs identical claims: both nudge paths (cron
  and manual) re-send the very link the invite carried, and every older
  email keeps working. A deadline extension changes the expiry, so it issues
  a new link and the older emails' links land on the "link expired" page.
  Once the deadline has passed, a re-issued link gets `now + 7 days` instead,
  so it is new each time. (Before this, the expiry was `now + ttl` rounded
  to the second, so a nudge re-issued a different link about half the time
  and killed the older emails' links at random.)
- **Manual nudge (`POST /v1/polls/{id}/nudge`, organiser API — not a
  `/poll/*` public path) is guarded to `status === "open"` only**
  (`worker/src/handlers/polls.ts:666`) — nudging a `needs_attention` or
  terminal poll would email a "please respond" that opens a closed page
  (and, past the deadline, re-issue every link).
- **Mid-loop nudge failure is a known gap.** If a nudge fails partway through
  emailing non-responders, some invitees go un-nudged until the next nudge.
  Before the deadline their links are unchanged (a nudge re-mints the same
  token); past it, an invitee can be left holding a re-issued link they were
  never sent. The manual path is organiser-retriable (just nudge again); the
  cron path self-heals on its next tick.

### Known v1 limitations

- **Hidden invitees' emails are visible to other attendees anyway, just not
  labelled.** "Hide my name" only controls the peer-visible respondent list on
  the poll page itself. Hidden invitees are excluded from the calendar event's
  attendee list (see "Attendee list" above) specifically because the calendar
  provider has no `guestsCanSeeOtherGuests`-style control to hide the guest
  list from other attendees — there was no way to keep them on the invite
  without exposing their address to everyone else on it.
- **Poll slot grid can be coarser than the booking page for 15-minute
  owners.** The grid derives its step from the poll's single duration
  (`slotStepForDurations([poll.durationMin])`,
  `worker/src/polls/grid.ts:115`), not the owner's full configured duration
  set the way the booking page does — so a poll can offer a subset of the
  starts the booking page would for the same owner. Under-offering, never
  over-offering; accepted for v1.
- **Saved cells across a grid move are read by overlap.** Candidates and
  paintable cells sit on the organiser's local half-hour grid
  (`ceilToLocalGrid`/`floorToLocalGrid`, `planning/datetime.ts`), and a
  saved cell is keyed by its exact UTC start on the grid at save time. Every
  whole- and half-hour zone's grid is the UTC :00/:30 lattice; Kathmandu
  (+5:45), Chatham (+12:45) and Eucla (+8:45) sit on :15/:45. Responses saved
  before the local-grid deploy by such an organiser, and responses saved
  before an organiser's mid-poll tz change between the two groups, are on
  the other grid, so `alignCellsToGrid` (`polls/scoring.ts`) reads them on
  the current one: a current cell keeps a state only if the saved cells
  overlapping it cover it with no gap, if_needed if any of them is, else
  free. A partly covered cell rounds down to unpainted, so a painted run
  loses its two half-covered edge cells. Paint already on the current grid
  reads exactly as saved. `rankCandidates` aligns every response once, so
  auto-book, the deadline, `bookBest`, near misses and the organiser's
  ranking all use it; the invitee grid payload and the organiser status page
  build their cells and counts from the aligned cells too.
  - **Invitee notice:** the grid payload's `you.realigned` is true when the
    viewer's own cells were realigned, and the page shows "The organiser's
    timezone changed, so the grid has moved. Please check your availability
    and save again." (`#regrid`).
  - **Organiser note:** the status page names the invitees affected ("Your
    timezone changed after … responded, so the grid moved. Their saved times
    carry over only where they fully cover a new slot. Nudge them to
    check."). No email or API schema changes.
  - The next save stores current-grid keys, which clears both. A verbatim
    resubmit of the realigned `you.cells` is accepted even where a realigned
    cell has since left the paintable region (it's dropped like any other
    stale saved cell).
- **The escalation mail does not say why a walk stopped.** An all-in or
  deadline walk that stops on a provider rejection (`poll_booking_write_rejected`)
  or at the write cap (`poll_booking_walk_capped`) sends the ordinary
  `needs_attention` escalation with near misses; it does not name what the
  provider refused (an invitee address, or a meeting option such as a video
  link). Read the log line's `reason`, then drop or fix that invitee, or
  change the poll's location.
- **`fitScoreForChunk` ignores a DST shift inside a chunk**
  (`worker/src/polls/scoring.ts:134`) — this mirrors the Python solver's
  caller-obligation contract exactly, trading the edge case for guaranteed
  scoring parity between the two implementations. Accepted, not fixed.
- **Deletion of a poll-booked meeting outside the currently-resolved window**
  — see "Immovability mechanism" above; same class as the owned-meetings §J
  limitation.
- **The response-saved organiser notification is a quiet-period debounce,
  not a fixed-rate cap.** A first response always emails immediately.
  `RESPONSE_NOTIFY_COOLDOWN_MS` then gates repeat saves from that SAME
  invitee: an invitee is notified again only after a ≥15-minute quiet period
  following their LAST SAVE (not their last email — see that constant's own
  comment in `worker/src/polls/route.ts` for why those two differ, since
  `markResponded` stamps `respondedAt` on every save, notified or not). An
  invitee who keeps revising at shorter intervals generates no further
  emails until they actually stop for 15 minutes — a continuous burst of
  saves produces exactly ONE email total, not periodic resends through the
  burst. ≤4 emails/hour/invitee is a hard ceiling (only reached if every
  save happens to land just past the gate), not a typical rate. Not fixed
  further for v1.
- **Guest-link polls only reveal a disjoint intersection at the deadline.**
  See "Booking semantics" above — while a guest-join link is enabled and the
  poll is `open`, neither the all-in path nor `updateMeetingPoll`'s
  invitee-removal re-attempt will book or escalate early, so there is no
  early warning email if the
  responses in hand don't actually intersect. The organiser can still force
  an earlier resolution via `resolveMeetingPoll {action:"book"}` or
  `{action:"bookBest"}` (both bypass the guard) once they're willing to stop
  waiting for guests. The
  wait itself has no off switch once a guest link is minted — it persists
  for the life of the poll even after `MAX_GUESTS_PER_POLL` makes further
  joins impossible.
- **A "hide my name" save can race a manual book and still show up on the
  invite.** The booked event's attendee list is built from `hideName` as
  read live off the invitee rows at book time (`worker/src/polls/
  booking.ts:489-490`) — not a value pinned when the booking decision was
  made. An invitee who submits `hideName: true` in the same narrow window
  the organiser's `resolveMeetingPoll {action:"book"}` call is reading that
  table can still land on the calendar invite with their real email
  visible, if their save's write commits before the attendee-list read.
  The inverse (a save toggling `hideName` back to `false` right before a
  book) is equally possible and equally accepted — this is a v1 ordering
  gap, not validated further.
- **A save racing a book can leave a stale-looking editable grid.** `PUT
  /poll/:id/response` gates on the poll's status at the top of the request
  (`worker/src/polls/route.ts:548`); if a book completes between that gate
  and the save actually persisting, the save can still succeed against a
  poll that's now `booked` from the invitee's point of view, and the
  invitee's browser keeps showing an editable grid until they reload and
  get the fresh (closed) state. The save itself is not lost or corrupted —
  it just doesn't reflect the meeting no longer being open to negotiate.
- **The response-saved debounce (`RESPONSE_NOTIFY_COOLDOWN_MS`, see
  "Organiser notifications" above) is status-blind.** It gates purely on
  elapsed time since the invitee's previous save, with no awareness of
  whether the poll has since escalated to `needs_attention`. A revision
  within 15 minutes of that invitee's prior save on a now-escalated poll
  sends no email at all — same as it would on an `open` poll — and even
  when a notification email is sent, its body doesn't distinguish an
  escalated poll from an open one. The status page (`GET /poll/:id/status`)
  is the organiser's authoritative source for current poll state; the
  response-saved email is a save-activity signal, not a status feed. Not
  fixed further for v1.
- **Guest-link enable-when-enabled cannot return the URL; disable-then-enable
  rotates it.** See `updateMeetingPoll`'s "Known edges carried forward"
  above — guest-link creation stores only the token's hash, so a redundant
  `guestLink:true` PATCH is a no-op with no `guestUrl` to hand back. Getting
  a fresh, retrievable guest URL after the first one is lost requires two
  PATCH calls (disable, then enable). Not fixed further for v1.

### Live smoke (`bin/poll-smoke.py`)

```bash
op run --env-file=.env -- uv run bin/poll-smoke.py > /tmp/poll-smoke.out 2>&1; tail -60 /tmp/poll-smoke.out
```

Env: `SCHEDULER_URL`, the organiser identity `A_BEARER`/`A_REFRESH`/
`A_EXPECTED_EMAIL`, and the two invitee mailboxes `INVITEE_A_EMAIL` /
`INVITEE_B_EMAIL` (optionally `D1_DATABASE_ID` for automatic row cleanup) — all
of which `eval "$(bin/mu-smoke-login.py A --url $DEV --email-a … --email-b …
--email-c …)"` exports in one go (see §B's "Minting identities").

Exercises the full lifecycle against deployed dev: create → invite → paint →
auto-book → immovability, plus the manual-nudge contract and the unhappy
(disjoint-paint → `needs_attention`) path. Extended for the 2026-08-16
bug-fix pass (see "Booking semantics" and "Known v1 limitations" above) to
also exercise: the `needs_attention` grid unlock end to end (an escalated
poll's GET/PUT return the full payload, an invitee's overlapping revise does
NOT auto-book, manual nudge still 409s, and the organiser rescues it via
`resolveMeetingPoll{action:"book"}`); a `guestLink:true` poll holding `open`
through an all-in overlapping paint instead of auto-booking/escalating early
(guest self-join itself is out of scope — a third mailbox would be needed);
the cancel CAS in both directions (409 on an already-booked poll, 200 →
`cancelled` on an open one); and the status page's icon aggregate markup
(`av-free`/legend/two-tier header) once a response has been painted. The
guest-link poll is then released with `PATCH {guestLink:false}`, which must
book it at once (the held poll first proves the wait was the only thing in
the way: `intersection.allIn`, both painted cells among `getMeetingPoll`'s
and the status page's candidates). A
further BOOKBEST mode covers `resolveMeetingPoll{action:"bookBest"}`: only
one invitee responds (so their single painted cell is the only qualifying
candidate), `bookBest` books it pre-deadline, and the non-responding invitee
still lands on the event's attendee list; a second, zero-response poll
asserts the failure shape (400 `no_responders`, poll left open — `bookBest`
never escalates on failure, unlike `bookAtDeadline`). A further EDIT mode
covers `updateMeetingPoll` (Card D, internal design notes): one
PATCH that adds a third invitee, removes an existing one, and changes the
location in a single call — asserting the removed invitee's link goes dead,
an untouched invitee's ORIGINAL link (captured before the PATCH, same URL)
keeps working, the new invitee's roster row appears via `getMeetingPoll`,
and the PATCH response itself already carries the new location; the two
remaining invitees then paint an overlap to auto-book, and the booked
event is checked for the PATCHed location and the removed invitee's
exclusion from attendees. A second poll covers the deadline arm in
isolation, deriving the PATCH target from the poll's ACTUAL created
deadline rather than an assumed value (it rotates EVERY non-dropped
invitee's token, unlike every other PATCH field), and the resolve-slimming
guard: `resolveMeetingPoll{action:"extendDeadline"}` and
`{action:"dropInvitee"}` both now 400 `validation_failed`, even sent with a
body shaped exactly as the OLD (pre-slimming) schema required — proof the
action literal itself is gone from the union, not just that some other
field was missing. EDIT's third invitee reuses invitee A's mailbox via a
`+` subaddress tag (poll-smoke only has two real invitee mailboxes — see
the `INVITEE_A_EMAIL`/`INVITEE_B_EMAIL` note above), overridable with
`EDIT_C_EMAIL` (also the escape hatch if Google Calendar collapses the
tagged address onto A's own attendee entry on a live run).

**Token relay is automated when the organiser's token can read Gmail (T3).**
Every per-invitee capability token (the invite link, and each nudge's freshly
re-issued link) is minted only into an email body — but every one of those
emails goes out via the organiser's own `gmail.send`, so they all land in
identity A's **Sent** folder. `resolve_token` checks THREE sources in order:

1. **A pre-supplied `*_TOKEN` env var wins unconditionally.** It's the
   operator's explicit intent, so it is consulted first and short-circuits
   both of the paths below it — not merely "reached after a mailbox timeout".
2. **The mailbox**, when A's OAuth token carries `gmail.readonly`: it polls
   the Sent folder itself (up to ~90s, since sending is async) and returns
   each invitee's CURRENT link with no operator involved — including after a
   deadline change re-issues it, since a match is only accepted if it was sent at/after a
   `not_before` watermark specific to that call (the nudge step's watermark
   is the moment just before its own POST) — a stale, already-landed
   pre-rotation match is correctly treated as "nothing yet", not as a
   valid-but-old token, which is what makes the freshness guarantee real
   rather than just "whichever email happens to match first".
3. **The interactive prompt** (pre-T3 behaviour) as the last resort: run the
   harness attached to a terminal — it prints a "waiting for `<label>`"
   prompt and expects the token (or the whole link) pasted in once the email
   arrives.

The mailbox path never crashes a run: a 403 (scope missing) or persistent
Gmail/transport error disables it for the rest of the run and falls back to
the prompt; a full ~90s poll that never finds a match ALSO disables it after
its first occurrence, rather than repeating the same wait on every one of the
~11 resolve_token call sites (a real cost — that would be roughly 16 minutes
of dead time in the worst case). "Disabled" only affects paths 2 and 3 above;
a pre-supplied env var for a later call site still wins immediately.

Enabling it in dev: set `GOOGLE_GMAIL_READ_SCOPE_ENABLED = "true"` under
`worker/wrangler.toml`'s `[env.dev.vars]` (mirrors `GOOGLE_ACL_SCOPE_ENABLED`
above — **never** set under the top-level/prod vars) and deploy dev, then
re-consent A to pick up the new scope — same drill as `calendar.freebusy` /
`calendar.acls`:

```bash
./bin/mint-token.py --url https://scheduler-dev.example.com --client-id smoke-cli
```

Before committing a real run to it, verify the scope actually took with one
live `users.messages.list` call using the harness's exact query shape
(`gmail_query`'s `in:sent to:<email> subject:[pollsmoke] after:<epoch>`) —
zero results are indistinguishable from "the scope isn't live yet" and from
"nothing has been sent yet", so a quick manual check saves discovering the
gap 90 seconds into a real poll-smoke run instead.

Set the matching `INVITEE_A_TOKEN` / `INVITEE_B_TOKEN` / `NUDGE_OLD_TOKEN` /
`NUDGE_TOKEN` / `UNHAPPY_A_TOKEN` / `UNHAPPY_B_TOKEN` / `HIDDEN_A_TOKEN` /
`HIDDEN_B_TOKEN` / `GUESTWAIT_A_TOKEN` / `GUESTWAIT_B_TOKEN` /
`BOOKBEST_A_TOKEN` / `EDIT_A_TOKEN` / `EDIT_B_TOKEN` / `EDIT_C_TOKEN` /
`EDIT_D_TOKEN` / `EDIT_D2_TOKEN` env vars to skip both the mailbox and the
prompt for a given call site, regardless of which path is otherwise active.

**What the steps prove (smoke-assertion audit, 2026-11-07).** The worker
swallows every poll mail failure into `console.error`, so the same Sent-folder
read also asserts mail content. Each mail check is its own `<STEP>-mail` line
and counts messages to the exact To address with the exact subject since a
watermark taken just before the triggering call:

- `P3-mail`/`P4-mail`: one "`<name>` responded: `<title>`" per first save,
  reading "1 of 2" then "2 of 2" invitees. `UNHAPPY2b-mail`: 45 s after a
  revise inside the 15-minute quiet period there is still exactly one notice
  (no "updated their response") and still one escalation.
- `UNHAPPY-mail`: one "Action needed" with both near-miss lines ("works if
  you drop Unhappy A/B"); `UNHAPPY-escalated` reads `polls.escalated_at`
  (needs `D1_DATABASE_ID`, else SKIP).
- `HIDDEN-notice-mail`: one "Booked: `<title>`" to the hidden invitee, with
  the "not listed by name" sentence and an ICS whose UID is
  `poll-<id>@optical` and DTSTART/DTEND/SUMMARY are the booked slot.
  `HIDDEN-organiser-mail` (and `P5-mail`, `BOOKBEST-mail`): one "You booked"
  naming exactly the invite's attendees and, for HIDDEN, "Notified
  privately (…): Hidden B", never "Could not notify privately". `HIDDEN-peer`:
  every payload a peer sees names B only by pseudonym.
- Cancels (`NUDGE-cancel`, `BOOKBEST-zero-cancel`, `EDIT-deadline-cancel`)
  re-read the poll (cancelled, no slot or event, no `bookings` row) and
  count one "Cancelled" per non-dropped invitee; a dropped invitee gets none.
- `EDIT-mail`: the roster PATCH mails exactly one "Removed" to B and one
  invite to C, and nothing for that poll to the untouched A.
  `EDIT-deadline-mail`: one "Deadline extended" showing the new deadline;
  the re-issued link (`EDIT_D2_TOKEN`) opens the grid.
- `NUDGE-same-link`/`NUDGE-renudge`: the nudge mails the invite's own link
  (same token, the deadline is unchanged), and that link still opens after
  each nudge (grid 200, the page bootstraps it). `STATUS`: roster A responded / B waiting,
  aggregate columns exactly A's cells, no candidates while B is out.
  `STATUS-link`: `statusUrl` opens without a bearer; a tampered token is 404.
- `P5`, `UNHAPPY2d`, `HIDDEN`, `GUESTWAIT-lift`, `BOOKBEST-book`, `EDIT-book`:
  the booked slot is a painted cell, and the event starts there, ends 30 min
  later, carries the title, "Booked via Optical meeting poll.",
  `optical_poll_id` and no optional attendee (EDIT's in-person booking has no
  online meeting); P5's `bookings` row carries the same slot and event.
  `P6` resolves the booked days and fails on any imported task row or a
  moved event. That resolve stores a proposed plan (and supersedes A's other
  pending plans for those days); cleanup deletes it (`DELETE
  /v1/plans/{hash}` → 204, re-read → 404) or lists it under `NOT cleaned`.
- Every check on a link captured earlier (NUDGE, EDIT's removed B,
  EDIT-deadline's old link) first shows the same link live, so a stale `*_TOKEN` from the
  shell fails instead of passing.

With no mailbox reader (scope not granted, or the relay disabled mid-run)
every mail check reports SKIP, never PASS, and the run does not print
`ALL PASS`. Exit codes: 1 on any FAIL, and 1 when the steps passed but the
`CLEANUP — NOT cleaned:` block lists anything (always the case without
`D1_DATABASE_ID`, whose manual SQL is listed there); 2 when nothing ran or
every step skipped; else 0. With `D1_DATABASE_ID` the wipe is re-read (no
`[pollsmoke]` polls and none of the run's `poll_invitees`/`bookings` rows
left).

Like the other live harnesses, run Mon–Thu (weekend business-hours capacity
gaps produce spurious failures — see the L6 weekend-artifact note elsewhere in
this runbook) and always redirect output to a file; this harness's output can
overflow terminal buffers.

Needs the credential env vars that only exist in the operator's shell — do not
attempt this from an agent session; hand the command to him instead.

#### Microsoft organiser (`--provider microsoft`)

WP2 of internal design notes: runs the organiser identity
(A) against a Microsoft account instead of Google. Invitee mailboxes
(`INVITEE_A_EMAIL`/`INVITEE_B_EMAIL`) are **always Gmail** — this flag only
changes which provider the organiser's calendar and mail relay use.

```bash
op run --env-file=.env -- uv run bin/poll-smoke.py --provider microsoft \
  > /tmp/poll-smoke-microsoft.out 2>&1; tail -60 /tmp/poll-smoke-microsoft.out
```

(or `SMOKE_PROVIDER=microsoft`, same convention as `regression-smoke.py`).
The target env must host the Microsoft provider: set
`MS_PROVIDER_ENABLED = "true"` and the Microsoft vars under `[env.dev]` (see
§O "Microsoft smoke on dev") and run against dev.

- **Preflight.** `main()` now runs a `GET /v1/whoami` check before creating
  anything: `A_EXPECTED_EMAIL` must match, and (once the worker's whoami
  route carries the additive `provider` field — WP0 of the same plan) that
  field must equal `--provider`. A Google `A_BEARER` run under `--provider
  microsoft` fails here, in the first second, instead of twenty minutes in
  against a confusing Graph 401. Against a pre-WP0 worker (no `provider`
  field in the response) that half of the check is skipped, not failed —
  and a one-line stderr warning says so, since the operator should still
  know a mismatched `--provider` will only surface later as a Graph 401.
  **This preflight hard-fails on an email mismatch**, so `MS_A_EXPECTED_EMAIL`
  (or whichever env var seeds `A_EXPECTED_EMAIL` for the run) must be the
  account's actual whoami identity — the same address it signed in with —
  never the `outlook_<hex>@outlook.com` proxy alias outbound mail leaves
  from (see the proxy-alias note below): the whoami route never returns
  that alias, so a run seeded with it fails preflight immediately.
- **Mail-read scope.** The organiser-Sent-mail relay (see "Token relay is
  automated" above) needs `MICROSOFT_MAIL_READ_SCOPE_ENABLED = "true"` under
  the target env's `[env.<name>.vars]` — the Microsoft analogue of
  `GOOGLE_GMAIL_READ_SCOPE_ENABLED`, appending `Mail.Read` to the delegated
  scopes (`microsoft-identity-provider.ts`). Re-consent identity A after
  flipping it:
  ```bash
  ./bin/mint-token.py --provider microsoft --url https://<target-host> --client-id smoke-cli
  ```
  Without the scope, the mailbox path 403s once (`MailScopeError` —
  `GmailScopeError`'s provider-neutral name since WP2, same class) and falls
  back to the interactive-prompt relay for the rest of the run, identical
  degradation to the Google path.
- **EDIT mode's location.** Poll-1's create location kind is `phone` (with a
  detail) on Microsoft, not `meet` — Graph's `addMeet` path 400s on a
  personal Microsoft account (an MSA) without a Teams license (Decision 7 of
  the coverage plan; `edit_create_location` in `bin/poll-smoke.py`). The
  PATCH-to-`in_person` half of Poll-1 is unaffected — it never depended on
  the initial kind.
- **Proxy-alias cosmetic note.** Organiser-side poll mail on an MSA leaves
  from its `outlook_<hex>@outlook.com` proxy alias rather than the account's
  real address (see §O's open item on this). Invitee mailboxes still receive
  the mail correctly, and the harness reads the organiser's own Sent Items
  (not the invitee's Inbox) for the relay, so this never affects what the
  harness asserts — it is purely cosmetic in a live inbox.
- **Live run recorded:** not yet run — WP2.5 in the coverage plan; needs
  the operator's shell (see the note above) and is a separate step from this
  implementation pass.

## M. Booking-page decline auto-cancel

Rides `BOOKING_PAGE_ENABLED` — no separate flag
(internal design notes, decision 4). When the sole attendee
of a booking-page-owned calendar event declines the invite and the event
hasn't started, Optical waits out a grace period (misclick protection) and
then auto-cancels: deletes the calendar event (with Google's own
cancellation notices), marks the `bookings` row `'cancelled'`, and emails
the booker (please re-book) and the owner (heads-up). Non-booking-page
events — including 1:1s where the only attendee declines — are never
touched.

### Mechanism

Two halves joined by a nullable `bookings.cancel_pending_at` column:

- **Detection** (webhook path, `worker/src/booking/decline-cancel.ts`,
  hooked into `runWebhookReplan`, `worker/src/webhooks/google-calendar.ts`).
  On every webhook-driven replan, changed events tagged `optical_booking`
  (the tag IS `bookings.id` — set at claim time, `booking/route.ts`) are
  scanned: if every counted attendee (excluding `self`/`resource`) has
  declined and the event's start is still in the future, `markCancelPending`
  CAS-stamps `cancel_pending_at = now` on the matching `'confirmed'` row —
  only if the stamp is currently NULL, so a repeat webhook delivery of the
  same decline never resets the clock. If a tagged event's attendee is back
  to any non-declined state, `clearCancelPending` clears the stamp (fast
  un-decline abort). **An all-declined event whose start has already
  passed is skipped entirely — no stamp, but also no clear.** This is
  different from the un-decline case: if a stamp is already running (set
  while the event was still future) and the event's start then passes
  while it stays all-declined, detection leaves that stamp exactly as it
  found it; the sweep's own future-start check (below) is what eventually
  aborts it, not a detection-side clear. An unparseable `start` fails
  closed the same way (treated as "already passed", never stamped). An
  `optical_poll_id`-tagged event or an untagged event is skipped outright —
  poll bookings are out of scope.

- **Delete signal** (SR-31, same hook). The webhook passes the ids of events
  the provider reports gone — incremental `delete` changes (which carry no
  event body) plus any item in the `status:"cancelled"` shape — to
  `stampGoneEvents` (`worker/src/db/booking-release.ts`), keyed by event id
  because a deleted item may carry no tag. It CAS-stamps
  `cancel_pending_at` on the owner's `'confirmed'` rows with that
  `google_event_id`, `poll_id IS NULL` and no clock already running (one
  UPDATE per 50 ids). The sweep below then closes the row quietly if the
  event is still gone, or clears the stamp if it came back (Google's undo
  keeps the id). A cancelled event never clears a stamp. Detection runs
  **before** `runWebhookReplan`'s zero-changes early return, since a
  delete-only delivery has an empty changed list. Both providers' webhooks
  feed it; a delegated Microsoft principal's sync has no tombstones, so it
  never reports a deletion (see Known v1 limitations).

- **Sweep** (`*/5 * * * *`, `worker/src/cron/booking-decline-sweep.ts`,
  dispatched from `scheduled-entry.ts`'s `BOOKING_DECLINE_CRON` branch, gated
  on `BOOKING_PAGE_ENABLED === "true"`, same as every other cron master
  switch). Finds every `'confirmed'` booking whose `cancel_pending_at` is at
  least `BOOKING_DECLINE_GRACE_MINUTES` old (`listCancelPendingDue`), grouped
  by owner (one calendar/notification provider pair per owner, same fan-out
  shape as `runPollSweep`). For each due row it **re-fetches the live event
  from Google** (`getEvent`) — this re-fetch, not the stamp, is the real
  misclick protection, since the stamp alone only proves what was true at
  detection time — and:
  - event gone (404/410) or Google's own `status:"cancelled"` → the owner
    deleted it themselves; `markCancelled` closes the row out quietly, no
    emails (there's nothing to notify anyone about);
  - the re-fetched event's `optical_booking` property doesn't match this
    row's id (defense-in-depth against event-id reuse after an out-of-band
    delete) → `clearCancelPending`, event left alone;
  - the event's start has now passed → `clearCancelPending`, event left
    alone;
  - the attendee is no longer all-declined (un-decline, or Optical itself
    relocated the meeting mid-grace and Google reset the RSVP — see
    "Relocation race" below) → `clearCancelPending`, event left alone;
  - still all-declined and still future → **fire**: `deleteEvent(id,
    {notifyAttendees: true})` (Google sends `sendUpdates=all`), THEN
    `markCancelled` CAS to `'cancelled'` (delete-before-CAS is deliberate — a
    crash between the two self-heals on the next tick via the "event gone"
    branch above; only the emails would be lost, never a live event left
    standing while the row reads `'cancelled'`), then the booker email
    (please re-book, CTA to `${OAUTH_ISSUER}/book/<slug>`) and the owner
    email (heads-up), in that order. If the `markCancelled` CAS loses
    (something else — a concurrent sweep tick, the owner — closed the row
    out in between), no emails are sent; this is logged as `aborted` in the
    sweep's summary, since it's the one path that deletes a live event with
    no other observable trace.

  A throwing row (e.g. a Google 500 on delete) is caught, logged (booking id
  only, never an address — logging rule R1-F6), and does not stop the rest
  of the batch; the stamp survives so the next tick retries.

### `BOOKING_DECLINE_GRACE_MINUTES`

Stringly-typed Worker var, parsed in `graceMinutes()`
(`worker/src/cron/booking-decline-sweep.ts`). Two distinct failure shapes:

| Value | Effective grace |
|---|---|
| Unset, empty, or non-numeric | Falls back to the default, **10 minutes** |
| Parses but `< 1` (`"0"`, a negative number) | Clamps UP to a **1-minute floor** — does NOT fall back to the 10-minute default |
| Parses and `>= 1` | Used as given (fractional values floored) |

Because the timer is a 5-minute cron, not a Durable Object alarm, the
*effective* wait is "at least the configured grace, at most ~grace + 5
minutes". Dev sets `BOOKING_DECLINE_GRACE_MINUTES = "1"` under
`[env.dev] vars` (`worker/wrangler.toml`) so `bin/booking-smoke.py`'s decline
mode doesn't have to wait out a realistic window; prod stays on the default
(unset).

### Known v1 limitations

- **Fallback-window gap.** Detection only sees events the webhook path
  actually delivers. When the sync token is invalidated, the fallback full
  fetch covers now + 7 days, or to the end of the furthest live plan's week
  when that is later (capped at 56 days; §E "How far a full resync looks") —
  a decline on a booking beyond that is missed until that event next changes
  for some other reason. Same class of gap as §J's deletion-reconciliation
  window.
- **A deletion is seen only through the webhook's delete signal.** Since
  SR-31 the incremental `delete` changes reach `stampGoneEvents` (see
  "Delete signal" above), before the no-changes return, for both
  providers. Where no signal arrives the row stays `'confirmed'` and keeps
  its slot blocked until the owner calls `cancelBooking` or you remove the
  row (§K "Known limitations"): an owner with no armed webhook channel, a
  delete beyond the fallback window above after a token invalidation, and
  every hand-deleted event of a **delegated Microsoft principal** (its sync
  reads a plain `calendarView` with no delta tombstones, so deletions are
  never reported; a cancelled item still is).
- **A booked poll's deleted event is not released.** `stampGoneEvents`
  excludes rows with `poll_id` set, and `cancelBooking` refuses them
  (`409 poll_booking`): a poll's booking row keeps its slot blocked after
  the meeting is deleted. Same class as the poll deletion limitation in §L.
- **A decline inside the grace window before the event starts is left
  alone.** If the grace period would only elapse after the event's start,
  the sweep's future-start check aborts the cancellation
  (`clearCancelPending`) and the event stays on the calendar, declined
  attendee and all.
- **Owner-deleted-during-grace closes quietly, with no emails.** If the
  owner deletes the event themselves while a decline's grace clock is
  running, the sweep's next tick sees `getEvent` return null/cancelled and
  just marks the row `'cancelled'` — no booker or owner email, since there's
  nothing new to tell either of them. Two *overlapping sweep ticks* (Cloudflare
  doesn't serialize scheduled invocations) can produce the same quiet close on
  a genuine decline-fired cancellation: tick 1 deletes, tick 2 sees the event
  gone and wins the `markCancelled` CAS, tick 1's CAS then loses (`aborted`) —
  event and row end in the right states but both emails are swallowed and the
  log reads as owner-deleted. Rare (needs a tick slower than 5 minutes);
  accepted.
- **Relocation race.** The same `runWebhookReplan` invocation that detects an
  all-declined booking event may also go on to *relocate* it — a fully
  declined attendee set can make an owned-meeting-eligible event maximally
  movable under `constrainingAttendeeEmails`. If Optical moves it, Google
  resets the attendee's RSVP to `needsAction`, the next webhook clears the
  stamp, and the sweep's re-verify would abort anyway even if the stamp
  somehow survived. Net effect: safe, no special-cased code, but a booking
  can appear to "recover" from a pending cancellation because it moved, not
  because the booker actually un-declined.
- **The slot stays blocked for the whole grace window.** `cancel_pending_at`
  is a column, not a status — the row is still `'confirmed'`, so the normal
  overlap guard (`claimSlot`) keeps blocking that slot until the sweep
  either cancels or clears it. A booker who declines and immediately tries
  to re-claim the *same* slot has to wait out the grace period first.
- **After the cancel, the public page can take up to a minute to re-offer
  the slot.** The row flips to `'cancelled'` at once (D1 is read fresh), but
  the deleted event may still sit in the public read cache for up to
  `PUBLIC_READ_CACHE_TTL_SECONDS` (60 s; §K "Public read cache and limits"),
since only writes that add busy time move the cache generation.
  A claim on it in that window re-verifies live and succeeds.
- **Cancelled rows still count toward the IP/day rate limits**
  (`countRecentByIp`/`countTodayByOwner` count every row with
  `status != 'failed'`). Accepted as anti-abuse behaviour, unchanged from the
  pre-existing rate-limit design.
- **Whether Google emails the declining attendee is Google's call, not
  ours.** `deleteEvent(id, {notifyAttendees: true})` requests
  `sendUpdates=all`, but Google's own delivery to a declined attendee on a
  cancellation is not guaranteed by this feature. The booker's courtesy
  email (`renderBookingDeclineCancelledEmail`) is the one channel this
  feature actually guarantees.
- **A self-booking never triggers this flow.** If the booker's email is the
  owner's own account (an owner books their own page), Google marks that
  attendee entry `self: true`; the counted-attendee set (which excludes
  `self`) is then empty, and `isAllDeclined` requires at least one counted
  attendee, so a decline in this shape is never detected. Harmless — by
  design, not a bug.
- **An email failure after the cancel CAS is not retried.** If
  `sendPollEmail` throws for either the booker or owner email after
  `markCancelled` has already won its CAS, the row stays `'cancelled'` and
  the event stays deleted — the notification is simply lost. One log line
  and the sweep's `failed` counter are the only trace; this trade-off is
  pinned by a test, not an oversight.
- **A lost CAS after delete is tracked separately, as `aborted`.** See
  "Sweep" above — the event is already gone either way, so this is not a
  data-integrity problem, just a summary-counter distinction from `failed`
  (nothing threw) worth knowing when reading sweep logs.
- **Defense-in-depth event-identity check.** Before deleting, the sweep
  re-verifies the re-fetched live event's `optical_booking` extended
  property still equals the row's own id — an event id can, in principle, be
  reused for an unrelated event after the original was deleted out-of-band,
  and everything past that point (start/attendee checks, delete) would be
  meaningless or dangerous applied to someone else's event.
- **Turning `BOOKING_PAGE_ENABLED` off does not stop detection.** Only the
  sweep dispatch is flag-gated; `detectBookingDeclines` runs on every webhook
  regardless, so with the flag off, outstanding stamps sit unswept
  indefinitely and new declines on existing bookings keep stamping.
  Re-enabling the flag fires all accumulated stamps on the next tick —
  safely, since the fire-time re-verify re-checks the live event (passed
  starts and un-declines clear instead of firing).

### Vendor follow-up

`GET /v1/bookings`'s OpenAPI description changed (the `status` enum and the
route description both now mention `cancelled`/auto-cancel). codemode-mcp
vendors the optical spec — the vendor refresh PR for this change is done
(2026-08-18), so the `listBookings` tool description is current.

SR-31 (November 2026 security fixes, wave 2) adds a new op, `cancelBooking`
(`POST /v1/bookings/{id}/cancel`), and changes the `listBookings` and
`resolveMeetingPoll` descriptions. The codemode-mcp `spec.json` re-vendor
already due after wave 1 (CLAUDE.md "Delegated access") therefore now
carries an op change (+1); `cancelBooking`'s surface-review entry should
default to `allow` (Claude.ai has no elicitation).

### Live smoke (`bin/booking-smoke.py --mode decline`)

```bash
op run --env-file=.env -- uv run bin/booking-smoke.py --mode decline > /tmp/booking-smoke-decline.out 2>&1
# Microsoft, against dev (with the Microsoft provider enabled there):
op run --env-file=.env -- uv run bin/booking-smoke.py --mode decline --provider microsoft > /tmp/booking-smoke-decline-microsoft.out 2>&1
```

Books via the public page using a second, real account (the "harness
attendee") so its RSVP is real, declines on the attendee's own event copy,
waits for the webhook to stamp `cancel_pending_at`, force-fires the `*/5 * *
* *` sweep via the cookie-free cron trigger (§E's "Cookie-free alternative"
— `wrangler dev --env <env> --remote --test-scheduled` + `curl
".../__scheduled?cron=*/5+*+*+*+*"`), and asserts the event is deleted,
`bookings.status = 'cancelled'` (direct D1), and both notification emails
are present. Cleanup also deletes the owner's owned-meeting `tasks` rows the
booking events imported (with `OWNED_MEETINGS_ENABLED` on, the RSVP's webhook
replan imports each one), by this run's event ids only. The harness runs `wrangler dev` on a free loopback port the OS
picks, and refuses to start when something already listens there (a stale
`wrangler dev`); `SMOKE_WRANGLER_DEV_PORT=<port>` pins the port instead, and
a value that isn't an integer in 1–65535 is a `ValueError` before anything
is spawned. Both land in the **owner's own Sent folder/Sent Items**, not
the attendee's mailbox — `booking-decline-sweep.ts` builds its
`NotificationProvider` off the owner subject for both the booker and owner
recipients (same infra `bin/poll-smoke.py`'s mailbox-first relay reads),
so no mail-read scope is needed on the attendee account at all. Also
exercises the abort path: decline, then re-accept before the (grace-
shortened) grace elapses — the event survives and the stamp clears.

What the steps prove beyond that (smoke-assertion audit, 2026-11-07):

- **D7** reads the forced run's own `booking_decline_sweep` summary from the
  `wrangler dev` log (`_smoke_lib.force_scheduled_cron` keeps it). Under
  `--remote`, `/__scheduled` answers before the sweep has run and its lines
  stream in afterwards, so the harness keeps `wrangler dev` up until the
  summary block has closed in the log (`await_event`, up to 120 s):
  `checked >= 1`, `cancelled >= 1`, `aborted`, `failed` and `skippedOwners`
  0, and no `booking-decline-sweep: booking failed` line. `wrangler dev`
  prints the summary as a V8 object preview that stops after about five keys,
  so `failed` and `skippedOwners` are usually cut off; the harness then
  checks the keys it can see and prints a `NOTE:` naming the rest. If the
  real `*/5` cron swept the row first (the forced run saw `checked: 0` and
  the row is already `cancelled`), D7 prints `D7 SKIP`, never a pass.
  Before forcing it, D7 lets the stamp age past the 1-minute grace (the
  sweep applies the grace itself): live that is a real wait of about 70 s;
  under `SMOKE_TARGET=local` it jumps the stack's virtual clock instead
  (`wait_out_grace`, `bin/_local_clock.jump`), so no wall time is spent.
- **D9**: the attendee's own copy is gone or cancelled too (Google: same id;
  Graph: same `iCalUId`).
- **D10** pins both subjects exactly — `Cancelled: your <when> booking` and
  `Booking cancelled: Booking Decline Smoke Attendee declined`, `<when>` the
  slot in the owner's tz — plus the rebook link
  (`<SCHEDULER_URL>/book/smoke-book-decline`) and `<when>` in the bodies.
- **Abort path**: the decline is timed 5–20 s past a real `*/5` tick, leaving
  about four minutes before the next one, so a row the real cron cancels is
  now a FAIL (it used to be skipped as a race).
- **Cleanup** is the base mode's: secret restore verified at the edge, the
  page 404 after disable, a residue re-read, exit 1 on anything left.

The **google** decline mode reads the owner's Sent folder over Gmail (dev's
`GOOGLE_GMAIL_READ_SCOPE_ENABLED`). The **microsoft** decline mode
(`--provider microsoft`) reads the owner's Sent Items over Graph instead
(`_smoke_lib.GraphMailClient.list_sent_since` + `graph_sent_matches`).

Env, beyond §K's base-mode set (`SCHEDULER_URL`, `A_BEARER`/`A_REFRESH`/
`A_EXPECTED_EMAIL`, `TURNSTILE_SECRET_<ENV>`):

- `C_BEARER`/`C_REFRESH`/`C_EXPECTED_EMAIL` — the harness attendee account
  (`C_CLIENT_ID` optional, defaults to `smoke-cli`), same convention as
  `bin/meeting-smoke.py`'s two-account mode.
- `D1_DATABASE_ID` + `CLOUDFLARE_API_TOKEN` — **mandatory** in this mode
  (optional in base mode): the D1 assertions and the `wrangler dev
  --test-scheduled` subprocess both need them. `D1_DATABASE_ID` must be
  dev's own db (`scheduler-dev`) — `assert_smoke_db` refuses anything else.
- On Microsoft: dev's `MICROSOFT_MAIL_READ_SCOPE_ENABLED` live, with the
  **owner** (`A`, `microsoft:a`) account re-consented to pick it up (re-mint
  via `bin/mu-smoke-login.py A --provider microsoft --url
  https://scheduler-dev.example.com`) — the exact Microsoft counterpart of
  the Gmail scope-flip-then-re-consent drill in §L "Enabling it in dev".
- On Google: dev's `GOOGLE_GMAIL_READ_SCOPE_ENABLED` live, with the
  **owner** (`A`) account re-consented to pick it up — see §L "Enabling it
  in dev" for the scope-flip-then-re-consent drill; same scope, same steps,
  just read from the owner's Sent folder here instead of inferred from it.
- The target env must actually be **deployed from a branch carrying
  `BOOKING_DECLINE_GRACE_MINUTES = "1"`** (`worker/wrangler.toml`'s
  `[env.dev]` vars, or whichever env block this runs against) for the
  grace-shortening to be live — a deploy from before that var landed leaves the env on the
  10-minute default, and this mode will look "stuck" waiting on
  `cancel_pending_at` to become due rather than failing outright.

Do not run `--mode base` and `--mode decline` concurrently against the same
owner: `config_booking_page` is one row per `owner_subject`, so the second
mode's `PUT /v1/booking-page` replaces the first mode's config wholesale —
whichever mode's public calls land after that see a 404 (unknown slug) or a
config not shaped the way that mode expects.

Needs the credential env vars that only exist in the operator's shell — do not
attempt this from an agent session; hand the command to him instead.

## N. Per-user cost curves & weights

No feature flag — this rides the always-on `config_contexts` /
`config_weights` tables (internal design notes). Any
signed-in user can customise the solver's cost model for their own week: the
per-context time-of-day fit curve, daily/streak caps, and over-cap penalties
for each of the 5 contexts (`deep`, `admin`, `physical`, `family`,
`meeting`), and the 6 global soft weights that shape every resolve. No
migration shipped with this feature — both tables already existed,
per-user-keyed, since `0017_per_user_config.sql`.

### Mechanism

`config_contexts` holds one row per `(owner_subject, context)`;
`config_weights` holds one row per `owner_subject`. The sentinel owner
`'__default__'` holds the instance defaults, seeded and only ever changed by
migration (`0002_seed_config.sql` → `0005_fix_config_contexts.sql` →
`0007_update_fit_curves.sql` for contexts; `0002` → `0011_preferred_window_weights.sql`
for weights) — there is no admin API for the `'__default__'` rows. See §G for
the current seeded values of the two soft preferred-window weights and
business-hours interaction.

**Migration-author warning:** since `0017_per_user_config.sql` re-keyed both
tables by `owner_subject`, a default-tuning migration written in the older,
pre-`0017` style — e.g. `0007`'s `UPDATE config_contexts SET body = ... WHERE
context = 'deep'`, with no `owner_subject` filter — would now match and
clobber every user's custom `deep` row along with the `'__default__'` one.
Any future migration touching `config_contexts` or `config_weights` must add
`AND owner_subject = '__default__'`.

**Effective config = per-context merge**, computed by
`worker/src/db/context-config.ts`'s `loadEffectiveContexts(db, owner)`: for
each of the 5 known contexts independently, the owner's own row if they have
one, else the `'__default__'` row for that context. A user can therefore
customise `deep` alone and keep tracking the instance default on the other
four. This single module is now the only place that logic lives — the
resolve pipeline (`resolve-internal.ts`), `GET /v1/contexts`
(`handlers/contexts.ts`), and the meeting-poll booking engine's fit-curve
lookup (`worker/src/polls/booking.ts`'s `loadMeetingFitCurve`, which delegates
to `loadEffectiveContexts` and reads the `meeting` entry) all call it, so a
poll organiser who has customised e.g. only `deep` still ranks poll slots
against the *default* meeting curve, not a stale reimplementation. If the
`'__default__'` row for a context is somehow missing, `loadEffectiveContexts`
throws (a config invariant, not a runtime possibility under normal
migrations); `loadMeetingFitCurve` catches that (and a missing `meeting`
entry) and returns `null` rather than failing the booking path over broken
instance config. Callers use the wrapping `resolveMeetingFitCurve`, which is
never `null`: it applies the flat all-day fallback
(`{peak_start:"00:00", peak_end:"23:59", falloff_end:"23:59"}`) when
`loadMeetingFitCurve` returns `null`, and every caller that ranks poll
candidates must go through `resolveMeetingFitCurve` rather than
`loadMeetingFitCurve` directly, so the ranking shown to the organiser and the
ranking the booking engine actually books against can never diverge.

**Effective weights** (`loadEffectiveWeights`) follow the same idea at
row granularity: the owner's row if present, else `'__default__'`. A
pre-`0011` weights row missing `preferred_day_miss` /
`preferred_time_miss_per_15min` is back-filled with `40` / `5` at read time
so the solver never receives `undefined` for those fields. Precedence for
what actually reaches the solver on a given resolve:

```
'__default__' row  <  owner's custom row (if any)  <  per-resolve weights_override
```

`weights_override` (`worker/src/planning/resolve.ts`, `z.record(z.number())`)
is unchanged by this feature and still wins for that one resolve only — it
does not touch the stored row.

**Writes are complete snapshots, not field-level deltas.** `PATCH
/v1/contexts/{context}` and `PATCH /v1/weights` merge the supplied partial
body over the *effective* config (own row if any, else default) and store
the full result. Consequence: once a context or the weights row is
customised, it stops tracking future instance-default changes — on every
field, not just the ones the PATCH touched — until reset via `DELETE`. This
is deliberate (`worker/src/db/context-config.ts:7-10`): stored rows must stay
self-contained, exactly what resolve ships to the solver, with no runtime
merge-with-current-default step.

### Deploy-time behaviour change

`getContexts` (`GET /v1/contexts`) is **not new** — it pre-dates this
feature — but its semantics and response shape both changed on this deploy,
and because the resolve pipeline's context loader changed identically, so
did what actually reaches the solver:

- **Old semantics (pre-deploy): wholesale, no merge.** The pre-Card-A
  `loadContexts` (`resolve-internal.ts`) and the old `handlers/contexts.ts`
  each independently queried "the owner's own rows if the owner has ANY,
  else the full `'__default__'` set" — no per-context merge. A user who had
  written even one custom context row got back *only* their own row(s), not
  padded out to 5, and resolve shipped the solver only those rows too. The
  old response shape was `{context, body}` (no `source` field), ordered
  alphabetically by context, with a count equal to however many rows the
  owner actually owned.
- **New semantics (this deploy): per-context merge, always 5.**
  `getContexts` and the resolve pipeline now both call the same
  `loadEffectiveContexts` (see Mechanism above): every one of the 5 known
  contexts independently, own row else default. The response is always
  exactly 5 entries, in `KNOWN_CONTEXTS` order (deep, admin, physical,
  family, meeting — not alphabetical), each carrying the new `source` field.
- **Who this affects:** only a user who, before this deploy, held a
  *partial* custom `config_contexts` set (some but not all 5 contexts
  customised) — no such write path existed before this feature, so this was
  only reachable via direct DB access. For that user, the contexts they
  hadn't customised go from "whatever the wholesale fallback happened to
  omit" to "tracking the instance default" — strictly more correct, but a
  real, silent change to their next resolve's solver payload.
- **Operational requirement before prod deploy:** re-run the prod row-count
  check from the plan (internal design notes, "Current
  behaviour findings"). As of 2026-08-18 it found prod `config_contexts` at
  exactly 5 rows, all `'__default__'`, and `config_weights` at 1 row — no
  user has any custom rows, so this deploy is behaviour-neutral for live
  data today. If a user has acquired custom rows by the time prod is
  actually deployed, confirm out loud that the wholesale→merge change is
  acceptable for them before proceeding — it is strictly more
  default-tracking, never less correct, but that should be a stated
  decision, not an assumption.

### Endpoints (`worker/src/handlers/contexts.ts`, `worker/src/handlers/weights.ts`, mounted in `v1.ts`)

Of the six operations below, only `getContexts` pre-dates this feature (see
"Deploy-time behaviour change" above for what changed about it); the other
five — `updateContext`, `resetContext`, `getWeights`, `updateWeights`,
`resetWeights` — are new.

All bearer-scoped via `requireOwner` (401 missing/invalid bearer; 403 token
carries no subject — same house pattern as booking-page, checked before
Zod's own request validation so a malformed body from an unauthenticated
caller still gets 401/403, not 400).

| operationId | Method/path | Notes |
|---|---|---|
| `getContexts` | `GET /v1/contexts` | Always returns exactly 5 entries `{context, body, source}`; `source` is `"custom"` or `"default"` per context. |
| `updateContext` | `PATCH /v1/contexts/{context}` | Partial `ContextConfig` body (`fit_curve`, `max_minutes_per_day`, `max_contiguous_minutes`, `over_daily_cap_penalty_per_15min`, `over_streak_cap_penalty_per_15min`); 200 → the context's new effective entry. |
| `resetContext` | `DELETE /v1/contexts/{context}` | Deletes the caller's row for that context, if any. Idempotent — a context already on default still 200s. |
| `getWeights` | `GET /v1/weights` | `{weights: {...6 fields}, source}`. |
| `updateWeights` | `PATCH /v1/weights` | Partial 6-field body; 200 → new effective weights. |
| `resetWeights` | `DELETE /v1/weights` | Deletes the caller's weights row, if any. Idempotent. |

**Validation** (worker-side, so a bad snapshot can never reach the solver
and poison a later resolve):

- `{context}` path param is one of `deep`/`admin`/`physical`/`family`/`meeting`
  (Zod enum; unknown value → 400).
- `fit_curve`, when supplied, must carry the complete
  `{peak_start, peak_end, falloff_end}` triple — never a partial curve merged
  bound-by-bound. Each bound matches `^([01]\d|2[0-3]):[0-5]\d$` (zero-padded
  local `HH:MM`, chosen so lexicographic string compare is chronological).
  Ordering `peak_start <= peak_end <= falloff_end` is checked imperatively in
  the handler (`validateFitCurveOrdering`), mirroring the solver's own
  Pydantic validator so the worker rejects everything the solver would.
- `max_minutes_per_day` / `max_contiguous_minutes`: positive integer or
  `null` (`null` = uncapped).
- `over_daily_cap_penalty_per_15min` / `over_streak_cap_penalty_per_15min`
  and all 6 weights fields: **non-negative integer**, `z.number().int().min(0)`
  — not just "`>= 0`". The solver's Pydantic model types every weight and
  penalty `int = Field(ge=0)`, so a fractional value (`12.5`) would pass a
  looser check here but 422 the solver on the next resolve, and `Infinity`
  JSON-stringifies to `null` in the stored snapshot; `.int()` rejects both
  fractional values and `Infinity`/`NaN` outright.
- Both PATCH bodies are `.strict()` — an unknown field is rejected (400),
  never silently dropped.
- An empty PATCH body (no fields at all) → 400 `empty_update`.
- Error codes: `validation_failed` (Zod-level: malformed HH:MM, incomplete
  `fit_curve` triple, unknown context, non-integer/negative penalty or
  weight, non-positive cap, unknown field); `invalid_fit_curve` (the triple
  parses but is out of order — `peak_start > peak_end` or
  `peak_end > falloff_end`); `empty_update` (no fields supplied).
- Error response bodies differ by source, not just by code: a
  `validation_failed` raised by @hono/zod-openapi's own request-schema
  validation (the shared `defaultHook` in `worker/src/v1.ts`) carries
  `{error: "validation_failed", issues: [...]}` — raw Zod issues, not
  human-authored text. `invalid_fit_curve` and `empty_update`, both raised
  by the handler itself, carry `{error, detail?}` instead — `detail` is
  human-readable prose, not machine-parseable. Clients should key off
  `error` alone and not assume a fixed body shape across codes.

### No feature flag, no migration — deploy order

Both tables predate this feature (`0017_per_user_config.sql`); there is no
migration to apply. Deploy is worker-only, and follows the usual dev → smoke
→ prod order (re-run the prod row-count check from "Deploy-time behaviour
change" above before the prod step):

```bash
# dev
(cd worker && op run --env-file=../.env -- npx wrangler deploy --env dev)

# smoke — the operator's shell only, see "Smoke" below
op run --env-file=.env -- uv run bin/config-smoke.py > /tmp/config-smoke.out 2>&1

# prod
bin/deploy.sh
```

### Smoke

`bin/config-smoke.py` (PEP 723, `uv run`, credentials injected via `op run`,
runs in the operator's shell like the other harnesses — not from an agent
session; offline tests `uv run bin/test_config_smoke.py`). It checks:

- **Startup** resets every context and the weights (asserted) and deletes
  leftover `[cfgsmoke]` tasks.
- **C1/C2** record the baseline: 5 contexts and the weights, all
  `source:"default"`; the bodies are kept.
- **R0** seeds one `[cfgsmoke]` deep 60-min task in a local week 3+ weeks
  out and resolves it (200, placed); `GET /v1/plans/{hash}` `body.weights`
  equals the baseline.
- **C3/C3b** PATCH `deep` with an extreme curve + caps, and `admin` with
  only `max_minutes_per_day: 300`; each response is the baseline body with
  the patch overlaid (a full snapshot), `source:"custom"`. **C4** PATCHes
  the churn weight.
- **C5/C6** GET both: `deep` and `admin` custom with their full snapshots
  (one dict compare), the other three default with their baseline bodies;
  the weights are the baseline with churn changed.
- **C7** resolves again: 200 only (a 422 fails), plan `body.weights` carries
  churn 777, and the deep hour moves to an earlier local time (or, when it
  cannot, `body.objective.components.fit` changes). **C7b** adds
  `weights_override {churn: 5}`: the plan carries 5. **C7c** DELETEs the
  weights (echo is the baseline, `source:"default"`) and the next plan
  carries the baseline. **C7d** PATCHes `deep` with its default values: it
  stays `source:"custom"`.
- **N1–N7** are each a 400 with an exact code: fractional weight
  (`validation_failed`), out-of-order curve (`invalid_fit_curve`), empty
  PATCH on each route (`empty_update`), unknown key on each route and a
  zero cap (`validation_failed`).
- **C8** (finally) deletes the task and plans (verified: task 404, none
  listed by `GET /v1/plans`) and DELETEs every context and the weights;
  each DELETE must echo `source:"default"` with the baseline. **C9** GETs
  both: every context and the weights back at the baseline.

`bin/reset-smoke-env.py` sweeps `[cfgsmoke]` tasks too.

### Known v1 limitations

- **Snapshot granularity, not field granularity.** Customising a context
  snapshots ALL its fields; it stops tracking future instance-default
  changes on the whole row until reset via `DELETE`. Same for weights.
- **`source` is per-context / per-weights-row, not per-field** — a context
  or weights row reads `"custom"` in full even if only one field was ever
  touched, because a PATCH always stores a complete snapshot.
- **No sensibleness validation of curves.** A curve like a 1-minute peak at
  03:00 is accepted — the worker and solver only enforce ordering, not
  whether a curve is a reasonable schedule preference. MCP clients visualise
  it; the user judges.
- **Instance defaults still change only via migration.** There is no admin
  API for editing the `'__default__'` rows.
- **`weights_override` is still unvalidated.** It remains
  `z.record(z.number())` on `resolve` (`worker/src/planning/resolve.ts`) and
  can send values the new `PATCH /v1/weights` surface would reject (e.g.
  fractional). Tightening it to the same Zod shape is a follow-up, not part
  of this change.
- **Concurrent PATCHes are last-write-wins.** `saveContextConfig` /
  `saveWeights` are read-merge-write with no CAS or version column (adding
  one would need a migration, which this feature deliberately avoids): two
  racing PATCHes for the same owner both read the same base snapshot, and
  the second write silently discards the first's fields — both callers get
  200. Acceptable v1 semantics for a user's own single-row config; a
  version-column CAS (the `db/bookings.ts` pattern) is the follow-up if it
  ever matters.
- **A zero cap is deliberately rejected.** `max_minutes_per_day` /
  `max_contiguous_minutes` are positive-or-null even though the solver's
  contract would accept `0` — suppressing a context entirely should be done
  by not scheduling tasks in it, not via a cap that silently drops
  everything. The API descriptions state this.

### Vendor follow-up

codemode-mcp vendors the optical OpenAPI spec. This feature adds 5 new
operationIds (`updateContext`, `resetContext`, `getWeights`, `updateWeights`,
`resetWeights`) and changes an existing one's response shape (`getContexts`
gains `source` and the always-5-entries guarantee — see "Deploy-time
behaviour change" above). The vendor refresh PR for this change has not been
cut yet — do it alongside the optical deploy, same as every other spec
change (see §M's "Vendor follow-up" for the pattern). The MCP spec reads
stale once immediately after a deploy — call it twice to pick up the fresh
version.

## O. Microsoft 365 (Outlook) provider

Adds Microsoft 365/Outlook as a second `CalendarProvider`/`IdentityProvider`/
`NotificationProvider` implementation, selected per-user (`identity_tokens.
provider`, default `'google'`) rather than per-deployment. Design doc:
internal design notes.

### Gate flag (`MS_PROVIDER_ENABLED`)

```toml
# Under the target environment's vars block (e.g. [env.dev.vars]):
MS_PROVIDER_ENABLED = "true"
```

Default `"false"` in both envs until an Entra app registration exists and dev
smoke has passed. When `"false"`, `/authorize` behaves exactly as before
(straight to Google, no provider chooser), unless `PRIVACY_URL` is set.

**Consent disclosure (`PRIVACY_URL`).** A non-blank `PRIVACY_URL` makes the
chooser render even with one provider (`worker/src/web/provider-chooser-page.ts`).
It then shows the offered provider buttons plus a disclosure: Optical reads and
writes calendar events, reads free/busy and sends email as you; data reaches
your AI client only when you ask; it is never used to train models; Google's
Limited Use sentence verbatim ("Optical's use and transfer to any other app of
information received from Google APIs will adhere to Google API Services User
Data Policy, including the Limited Use requirements.", the policy name linked);
"Privacy policy" / "Terms of service" links from `PRIVACY_URL` / `TERMS_URL`
(absolute http(s) URLs only; anything else is dropped, not linked); and an
escaped `DEPLOYMENT_LABEL` badge. Without `PRIVACY_URL` there is no disclosure
or badge: a two-provider chooser is unchanged, and a Google-only deployment
still 302s straight to Google.

**This flag is a kill switch, not just a new-signup gate.** Provider
resolution reads it on every request that needs a Microsoft token or Graph
call — refresh, event sync, webhook processing, sendMail — not only at
sign-in. Flipping it back to `"false"` after Microsoft users already exist
therefore does not just hide the sign-in option: it also blocks token refresh
and all Graph API access for *every already-provisioned* Microsoft user,
immediately, on the next request that needs one. Their rows in
`identity_tokens` are untouched (no data loss, no re-consent needed to
recover), but until the flag is re-enabled those accounts get no calendar
sync, no chunk placement, and no replan emails — effectively frozen, the same
way owned meetings degrade to immovable when their gate is off. This is a
deliberate wave B review decision (fail closed across the whole provider, not
just at the front door): treat disabling the flag with an already-onboarded
Microsoft user base as equivalent to a maintenance window for those accounts,
not a no-op.

One operation is deliberately exempt from failing closed: **offboarding**.
`offboardUser` treats calendar-provider construction as best-effort — with
the flag off it logs `ms_provider_disabled`, skips the calendar-side cleanup
(Graph subscription stop + chunk-event sweep; the subscription self-expires
in ~3 days), and still performs the full D1 removal, KV cache purge, DO
reset, and deactivation. A disabled provider must never make its users
un-removable.

The mechanism is a typed error, not a string match: `index-providers.ts`
exports `ProviderDisabledError`, thrown by `defaultIdentityProvider` when
`MS_PROVIDER_ENABLED` is off (message `ms_provider_disabled` unchanged).
`defaultProviders(env, subject)` — the shared bundle factory used by the
cron entry point, the resolve coordinator, `run-cron-route`, and
`replan-now` — resolves the subject's stored provider *unconditionally*
(never short-circuits on the flag) so the resolved name still reaches
`defaultIdentityProvider` and throws there; the flag is a runtime kill
switch over already-provisioned rows, not a signup gate, so skipping the
D1 lookup would risk serving a provisioned Microsoft subject a Google
provider over the subject-keyed token cache. `offboardUser` is the one
caller that catches this specific error (`instanceof ProviderDisabledError`)
to degrade — any *other* provider-construction error (a transient D1
failure, for example) is rethrown and aborts the offboard before any row is
deleted, so a flaky dependency can no longer silently skip calendar cleanup
and delete the user anyway. `/oauth/authorize`'s provider chooser
(`enabledProviders(env)`) offers Microsoft only when the flag is `"true"`
**and** `MICROSOFT_OAUTH_CLIENT_ID` is a real, non-empty value — a
placeholder client ID (the pre-registration default) means no chooser is
shown and the flow goes straight to Google, exactly as before Microsoft
existed as an option.

### Identity: verified claims only, never Graph `/me.mail`

`MicrosoftIdentityProvider.fetchIdentity` (`worker/src/auth/
microsoft-identity-provider.ts`) derives identity from the **id_token**
returned by the token endpoint (fetched directly over TLS with the client
secret, so the payload is trusted without a signature check — but `aud`,
`exp`, and the `tid`/`oid` subject claims are still validated), never from
Graph `/me.mail`. `/me.mail` is free text any tenant admin can set to
someone else's address; under the multi-tenant `common` endpoint that is an
account-takeover primitive (the "nOAuth" class) against any allow-listed
email, including `OPERATOR_EMAIL`. Resolution order:
1. the `email` claim, only when `xms_edov` is `true` (Entra attests the
   domain owner);
2. else `preferred_username` (the UPN) — its domain suffix is always
   tenant-verified, including the consumer tenant
   (`9188040d-6c67-4c5b-b112-36a304b66dad`), where it's the MSA address;
3. reject with `unverified_identity` when the UPN contains `#EXT#` (a guest
   account), when neither claim resolves, or when the id_token is missing
   entirely.
The email is lower-cased exactly once, immediately after `fetchIdentity`
returns (`oauth-provider.ts`'s callback) — every downstream key
(`identity_tokens`, `users`, `oauth_codes.subject`, `calendar_sync` owner)
compares the raw string with no `COLLATE NOCASE`, and Entra echoes a UPN in
whatever casing it was set with.

Both identity providers now fail closed on an unverified identity, not just
Microsoft: `GoogleIdentityProvider.fetchIdentity` rejects with
`unverified_email` unless userinfo returns `verified_email: true` (Google's
own guidance — a legacy Google-account-on-a-non-Google-address flow can
otherwise carry an unverified `email`). This isn't the nOAuth class above
(Google's `email` is Google-verified, not editable by a third-party tenant
admin), but the same fail-closed posture as Microsoft's `unverified_identity`
reject.

**Rollout note:** an existing Microsoft user whose UPN differs from their
primary SMTP address is now identified by UPN, not by mail — they'll need
to re-login (and may need a fresh allow-list entry keyed by the UPN rather
than the mailbox address). Before deploying to an env with existing
Microsoft users, check `identity_tokens.account_email` there against what
the UPN will resolve to. Never allow-list `*@*.onmicrosoft.com`: it's a
self-service, unverified suffix any consumer tenant can claim.

**DEPLOY GATE — required before this identity rule reaches an env with
existing Microsoft users** (an env with no Microsoft rows yet needs only
step 3):
1. Read `identity_tokens.account_email` on the target env and confirm no
   existing Microsoft row is keyed by an address the new resolution order
   would no longer produce.
2. Confirm the Entra app registration emits `xms_edov` and `email` as
   optional claims on the id_token — without them, branch 1 above is dead
   and every work account is keyed by UPN unconditionally.
3. Do one live Microsoft sign-in on the target env and confirm in logs
   which branch fired, and that `tid`/`oid` are present on the test
   account's token. (The code does not log the branch; read it off the
   row instead — `identity_tokens.provider_subject` is `tid:oid`, so its
   presence proves both claims, and an MSA `tid`
   `9188040d-6c67-4c5b-b112-36a304b66dad` with an unchanged address can
   only be the UPN branch.)


**Superseded by the identity anchor below, but only partially:** migration
`0037` (Card G) means the re-key risk in gate item 1 is now bounded to rows
that pre-date `0037` **and are still `identity_tokens.provider_subject IS
NULL`** — i.e. haven't logged in since that migration shipped. Any row that
already carries a `provider_subject` self-heals on the next login regardless
of what the token's email/UPN says (drift is logged, never a lost account).
Gate item 1 therefore only needs to inspect the NULL subset before deploying
to an env with existing Microsoft users; a non-NULL row is safe as-is.

### Identity anchor: provider subject

Every user key in D1 (`identity_tokens.account_email`, `users.subject`,
`tasks`/`calendar_sync`/`oauth_tokens` owner columns) is the email the IdP
handed us at sign-in — and that email is mutable (Entra UPN/mail renames,
domain consolidation; see the rollout note above). Migration `0037`
(`identity_tokens.provider_subject TEXT`, partial unique index on
`(provider, provider_subject) WHERE provider_subject IS NOT NULL`) anchors
identity on each provider's **immutable** subject instead:
- Microsoft: `` `${tid}:${oid}` `` (`microsoft-identity-provider.ts`) — both
  claims are already required by the existing subject-claim check.
- Google: userinfo's `id` field (`google-identity-provider.ts`), rejected
  with `no_subject_in_userinfo` when absent — same fail-closed posture as
  `unverified_email`.

`IdentityProvider.fetchIdentity` now returns `{ email, providerSubject }`.
`/auth/callback` (`oauth-provider.ts`) resolves the login's internal
`subject` via `resolveSubject(env, provider, providerSubject, email)`
(`identity-store.ts`) immediately after the once-only email
lower-casing and before the membership gate:
- **Subject match** — a row already keyed by `(provider, provider_subject)`
  exists: `subject` is that row's `account_email`, for life, even if the
  token's email has since changed. **No rename is performed.** A mismatch
  only logs `console.warn("identity_email_drift provider=…
  provider_subject=… stored=… token=…")` for operator visibility (the field
  is `provider_subject=`, not `subject=` — everywhere else `subject` means
  the internal email key). Membership, the credential
  store, the `users` touch/upsert (including the `OPERATOR_EMAIL` seed-admin
  check), the Microsoft done-colour seed, and the minted `oauth_codes.subject`
  all key off this resolved `subject` — so a renamed-but-already-active user
  completes login even if their *new* address isn't allow-listed, while a
  genuinely brand-new user is still gated by allow-list on their email,
  unchanged.
- **No subject match** — first-ever sign-in, or a legacy pre-`0037` row
  that has never had a `provider_subject` written to it: `subject` is the
  token's email. `storeIdentityTokens` (now taking a trailing
  `providerSubject` param) always writes it on every store via an upsert
  (`INSERT … ON CONFLICT(account_email) DO UPDATE`) keyed on `account_email`
  — this is also how a legacy row gets backfilled, with no special-cased
  migration step. (Deliberately not `INSERT OR REPLACE`: that resolves a
  conflict on *any* unique constraint — including the `(provider,
  provider_subject)` index — by deleting the conflicting row first, which
  would silently destroy a different account's credential on a genuine
  subject collision instead of failing loud.)
- **Conflict (rule 6)** — the subject row says account A, but the token's
  *new* email is already B's own row under the same provider: the subject
  match wins (A keeps the credential; A's `subject` is used downstream) and
  B's row is left completely untouched — `resolveSubject` never writes
  anything itself, so there's nothing for it to touch. **Known v1
  limitation:** no merge tooling exists for this case; it's expected to be
  rare (two independent identities colliding on the same new email) and is
  surfaced only via the drift log line.
- **Same-provider rebind** — the IdP-side identity is re-created under the
  *same* mailbox (an Entra object deleted and recreated: same UPN, new
  `oid`): the stored `provider_subject` is overwritten with no gate (it's
  the same mailbox, so this is correct), but logged —
  `console.warn("identity_subject_rebound provider=… email=… old=… new=…")`
  — since it's otherwise silent. Does not fire on the legacy-row backfill
  (`NULL` → a value) or across a provider switch (comparing subjects
  between two different IdPs is meaningless; that case already resets
  `calendar_sync`/`done_color_id` below).
  With `REFUSE_PROVIDER_REBIND="true"` this is refused instead ("Account
  already linked", §S "Provider rebind refusal"); the stored identity keeps
  the account.

**`login_email` (migration 0046).** Every successful sign-in stores its
verified, lower-cased email as `identity_tokens.login_email`, for both
providers (the same address the callback already derives: Google needs
`verified_email`, Microsoft uses `email` only with `xms_edov`, else the UPN).
It rides the same guarded upsert as the credential, so a refused sign-in
writes nothing, and a store without one keeps the old value. It is the
owner's current address: `ownerNotificationEmail` (`db/owner-email.ts`)
returns it, or the subject when it is NULL or empty. Owner-addressed mail
(replan and accept emails, poll organiser notices, booking owner notices,
confirm links and their system-mail fallback, retention and account-deleted
mail), the Gmail `From` and the organiser name in invitee poll mail all use
it. The outbound mail cap treats both the subject and `login_email` as self.
The subject stays the key everywhere else: membership, `OPERATOR_EMAIL`,
`pending_actions`, audit and the cap's counters. So a renamed user still
passes the allow-list on their original address. `optical-admin.py
list-users` shows `login_email` so an operator can see who signs in under
which address.

**`OPERATOR_EMAIL` stays keyed on the resolved `subject`, not the token's
current email** — it must therefore list the operator's *original*
sign-in address. After an IdP-side rename the seed-admin check
(`csv(OPERATOR_EMAIL).includes(subject)`) is evaluated against that
original email by design, so a drifted token email can never itself claim
admin; the already-admin user keeps their role regardless via
`touchLastSeen`, which never changes role.

Google's `fetchIdentity` reads `id` from the same `/oauth2/v2/userinfo`
call already used for `email`/`verified_email` — no new scope, no OIDC
id_token parsing (the userinfo `id` is the same value the id_token's `sub`
claim would carry).

### Provider switch (same email, different IdP)

Signing in with the *other* provider under the same email address is not a
no-op: `storeIdentityTokens` (`auth/identity-store.ts`) detects the stored
`provider` changing and, in the same D1 batch as the new credential (one
transaction, resets first), resets that subject's `calendar_sync` row (`next_sync_token` and all
channel fields) and `users.done_color_id` — both are provider-shaped (a
Google sync token thrown at Graph raises `Invalid URL`, never a clean 410,
and would otherwise wedge webhook-triggered replan forever). The next
resolve re-seeds `done_color_id` for the new provider. Each reset is
guarded in SQL on the stored row being under another provider (and, with
`REFUSE_PROVIDER_REBIND` on, unanchored), so a refused or raced switch
resets nothing, a failing reset rolls the credential flip back, and a
concurrent switch that this sign-in flips back is reset too. The same
sign-in then creates a push channel on the new provider (§"Automatic channel
renewal", "First channels"), so webhook replans resume without a manual
re-subscribe. The same batch deletes the subject's delegated-access pairs on the
old provider (both sides) and clears channels it armed on others; this runs with
`DELEGATION_ENABLED` on or off, which is why migration 0048 is load-bearing for every
sign-in (§T "Lifecycle").

The sign-in that anchors an unanchored row (NULL `provider_subject`) under
the **same** provider also resets the `calendar_sync` sync token and channel
columns, in the same batch, but keeps `done_color_id` (a same-provider colour
id stays valid). That covers a legacy pre-0037 row and the first sign-in
after an admin rebind, where the new identity's calendar isn't the one the
old token describes. A legacy row therefore does one full resync on its
first anchoring sign-in. A re-sign-in by the identity already anchored
resets nothing.

`getAccessToken` guards the refresh against an identity change:
- The rotated refresh-token write is guarded on `provider`, `provider_subject`
  and the old ciphertext, so a refresh in flight on the old identity can't
  clobber the new credential, and one racing a rebind can't write a wiped
  credential back. When the write matches no row but the identity is unchanged
  (a concurrent refresh or sign-in by the same identity rotated it first;
  Microsoft keeps the old token valid), it keeps the newer credential, skips
  the write-back and returns the access token. A wipe mid-refresh fails with
  `identity_credential_missing`.
- When the provider is unchanged but `provider_subject` changed mid-refresh
  (an admin rebind, then a new holder's sign-in), it fails with
  `identity_changed_during_refresh` and caches nothing: the token is the
  previous holder's.
- After writing the access-token cache it re-reads the row once more. If the
  row is gone or the provider changed, it deletes the cache key and returns
  the token. If `provider_subject` changed, it deletes the key and throws
  `identity_changed_during_refresh`.

**The access-token cache** (`GOOGLE_TOKEN_CACHE`, both providers despite the name) is
owned by four helpers in `auth/identity-store.ts`; nothing else touches its key names:
- The KV key is `idp_at:` plus a keyed hash (`hashingKey(env)`) of the subject, so no email
  appears in a key name. The value is AES-GCM under its own derived key (purpose
  `identity-access`, independent of the refresh-token key). No plaintext token is stored.
- An entry lives `expires_in − 60` s, clamped to [60, 3600] s, so never more than 1 h
  (a Graph token can last about 90 min).
- A value that doesn't decrypt (a key rotation, a corrupt or old plaintext value) is a
  miss: `getAccessToken` refreshes and overwrites it, and logs nothing.
- Offboard and the admin rebind drop the cache (the new key and the legacy plaintext
  `idp_access_token:<subject>` key from older builds, which nothing reads and which
  expires within 2 h of deploy). Offboard deletes the stored refresh credential and the
  rebind wipes it (§S "Admin rebind"), so after either nothing can refresh; if the KV
  delete fails, the cached token itself can still be used for up to 1 h.

**Links die on a switch.** Emailed plan-accept links and the organiser's poll `statusUrl`
carry a tag of the identity anchor they were minted under: a keyed hash (`hashingKey`) of
provider, provider subject and whether a credential is stored, so no IdP subject appears
in an emailed URL.
A provider switch changes the anchor, so links minted before it are refused (accept: the
invalid-link page or `401 invalid_token`; status page: 404). A re-sign-in by the same
identity keeps them working.

What a switch does **not** clean up, by design (v1): the old provider's
push channel/subscription is **abandoned, not stopped** — Graph and Google
both keep sending change notifications to a channel `calendar_sync` no
longer references, which 404 harmlessly against a route that can't find a
matching row, and can no longer be stopped via `/admin/stop-channel`
afterwards (there's no row left to look it up by) — it just runs out its
own lifetime. Chunk events already committed to the old calendar are
stranded there; there is no switch-time ghost sweep in v1, so a user who
switches provider needs to manually clean up any chunk events left on
their old calendar.

With `REFUSE_PROVIDER_REBIND="true"` the switch is refused instead ("Account
already linked", §S "Provider rebind refusal"), and nothing is reset.

### Webhooks & subscriptions

- **Lifecycle events force a re-ensure.** `reauthorizationRequired`,
  `subscriptionRemoved`, and `missed` notifications call `ensureSubscription`
  with `force: true`, bypassing the normal 48h freshness gate — Graph is
  telling us the stored expiry can't be trusted, so waiting for the gate to
  open would leave the subscription dead for up to ~46h. `missed` also
  enqueues an immediate replan (`RESOLVE_COORDINATOR.notifyChange`) on top
  of the re-ensure: unlike the other two lifecycle events (which are about
  the subscription itself), `missed` means Graph couldn't guarantee delivery
  of some change notifications during an outage, so a real change could
  otherwise sit unnoticed until the next unrelated trigger.
- **Weekly forced rotation.** `ensureSubscription` normally renews
  in-place (PATCH, same `channel_id`/`clientState` forever) whenever the
  channel and callback URL are unchanged. Once a week — `now.getUTCDay() ===
  0` (UTC Sunday) — it forces the full rotate path (new subscription, new
  token, stop the old one) instead, so the webhook secret (`clientState`)
  actually rotates rather than living forever. This is date-derived, not
  state-tracked (no `rotated_at` column — a follow-up), and depends on two
  things staying true together: the 4200-minute Graph subscription lifetime
  keeps the 48h freshness gate open on every day of the week including
  Sunday, and the daily 04:00 cron actually runs that day. If either changes,
  the weekly rotate can silently stop firing.
- The rotate path's stop-the-old-channel gate uses **truthiness** on the
  channel id (`priorChannelId &&`, not `!= null`) — a stored `channel_id ===
  ""` (never a real value) no longer attempts a doomed stop call. The
  resource-id side of the same gate keeps `!= null`, since `""` is a valid
  Microsoft resourceId.
- A newly created Graph subscription's id is logged
  (`ensureSubscription: new subscription created`) **before** the D1 upsert
  that persists it — if that write throws, the log line is the only trail
  back to an otherwise-orphaned Graph subscription (recoverable via
  `/admin/stop-channel`).
- The webhook route (`webhooks/microsoft-calendar.ts`) 202s on a JSON `null`
  body or a non-array `value` instead of 500ing; distinct `subscriptionId`s
  are looked up once each (`Promise.all`, not once per notification), capped
  at 100 distinct ids per batch (unauthenticated route — an oversized or
  adversarial batch must not fan out unboundedly many D1 lookups); and the
  owner `notifyChange` fan-out and the lifecycle re-ensure both run in the
  same deferred `waitUntil` block, off the request path, each iteration
  wrapped in its own try/catch so one owner's rejecting DO call or failed
  re-ensure doesn't skip the rest.
- `booking-decline-sweep.ts` constructs each owner's calendar provider
  inside a per-owner try/catch — one Microsoft owner hitting the kill switch
  (`ms_provider_disabled`) or a transient D1 error no longer aborts the
  sweep for every other owner. Those rows are counted separately
  (`skippedOwners`/`skippedRows` in the summary), distinct from `failed`
  (a row that was actually attempted and failed).

### Calendar semantics

- **All-day events are floating dates.** Both providers hand an all-day
  event over as UTC midnight of its date (Google `${date}T00:00:00Z`; Graph's
  floating midnight read under `Prefer: outlook.timezone="UTC"`).
  `busy-blocks.ts` reads the date back off that string (`allDayFloatingDate`)
  and blocks the user's local day(s): local midnight of the start date to
  local midnight of the exclusive end date, in the user's effective tz.
  Taking the UTC-midnight instant's local date instead blocked the day
  before everywhere west of UTC (planner, booking page, poll busy checks).
  Webhook replans bucket an all-day event into the week of its date
  (`eventBucketInstant`, local noon of the date). An all-day start/end that
  is NOT UTC midnight (a provider that sent a converted instant) falls back
  to the local day containing that instant. The Graph shape was never checked
  live: create an all-day Outlook event with a Microsoft test account and read it via
  `/me/calendarView` with that Prefer header; a `T00:00:00.0000000` start
  confirms the floating shape.
- **`createEvent` maps attendees and Teams.** `event.attendees` becomes
  Graph `attendees[{emailAddress:{address}, type: "required"|"optional"}]`;
  `opts.addMeet` becomes `isOnlineMeeting: true, onlineMeetingProvider:
  "teamsForBusiness"`. `notifyAttendees` is implicit on Graph (no
  send-updates knob to set). This 400s if the organiser is a personal MSA
  mailbox without a Teams license and `addMeet` is requested — a booking
  create on such an account fails hard rather than degrading. Neither
  provider currently surfaces a join URL on `CalendarEvent` (Graph returns
  `onlineMeeting.joinUrl` on the create response but there's no field to put
  it in) — follow-up.
- **`updateEvent` read-merges categories.** A done-marker PATCH first `GET`s
  `?$select=categories`, then sends the merged array (add or remove only
  the Optical Done marker) instead of overwriting the whole array — the
  naive whole-array PATCH used to wipe every other Outlook category the
  user had on that event. The GET→PATCH pair is not atomic: a category edit
  the user makes in Outlook during that window can be lost.
- **Done-marker default is provider-shaped (Card H,
  internal design notes).** `CalendarProvider` carries a
  `defaultDoneColorId` — `getDoneColorId` (`worker/src/db/users.ts`)
  resolves it ahead of the env default at all three call sites
  (`resolve-internal.ts`'s `reconcileChunkCompletions`, the webhook replan's
  done-color pinhole, and the PATCH-to-done recolor handler). Precedence:
  `users.done_color_id` > provider `defaultDoneColorId` (Microsoft:
  `"Optical Done"`; Google omits it, so the env default stays authoritative
  there) > `env.DONE_COLOR_ID`. Before this, a `NULL` `users.done_color_id`
  row on a Microsoft-provider subject silently fell through straight to
  `env.DONE_COLOR_ID` — a Google colorId ("11") that Outlook's category
  comparison can never match — so done-marking stopped working until the
  next sign-in re-seeded the column via `seedDoneColorIdIfUnset`. A `NULL`
  row no longer silences MS done-marking.
  **Gotcha (2026-08-21, Microsoft smoke env):** `regression-smoke.py --provider
  microsoft` failed L6 ("done tasks still scheduled", all 3 — the two
  API-done tasks and the category-painted one) and L7 (chunk #0's event
  still on the calendar). `wrangler tail` showed every resolve's
  `dbg_resolve_chunk_reconcile` carrying `"doneColorId":"11"`. Root cause
  was **not** the worker: `bin/ms-smoke.py` step 5's `finally` ran
  `set_done_color_id(d1, subject, None)` unconditionally after every
  attempt, wiping out whatever the real login callback had just seeded.
  Fixed in the same card: step 5 now reads the prior value with the new
  `get_done_color_id` (`bin/_smoke_lib.py`) before seeding
  `"Optical Done"`, and its `finally` restores exactly that value (`NULL`
  included, e.g. for a Google-provider subject on dev) instead of always
  clearing it. Post-restore rerun on the pre-fix deploy: L7 PASS, L6
  baseline-drop only (Friday-capacity artifact — run L6 Mon–Thu). Full
  ladder still to be re-run after this card deploys.
- **Freebusy**: `queryFreeBusy` prefers `scheduleItems` when Graph returns
  them; when they're absent (or present but empty) it falls back to the
  coarser `availabilityView` (30-minute characters, floored/clamped to the
  requested window: `0` free, `4` (workingElsewhere) free, `1`/`2`/`3`
  busy); when neither is present it returns `{ error: "no_schedule_detail"
  }`, which freezes the meeting under the existing unknown-freebusy policy
  (see section J) rather than silently reporting no conflicts. `getSchedule`
  batches now issue concurrently (`Promise.all`), not sequentially.
- **`workingElsewhere` is free** on both the `scheduleItems` and
  `availabilityView` decode paths, matching `isBusyGraphEvent`'s treatment
  of calendar events (the older code kept it busy on one path and free on
  the other).
- **Tentative and out-of-office mapping.** `showAs: tentative` maps to
  `CalendarEvent.status: "tentative"`, making `TENTATIVE_IS_BUSY` actually
  do something for Microsoft users (previously inert). `showAs: oof` is
  deliberately **not** mapped to `eventType: "outOfOffice"`: Graph's `oof`
  is a per-appointment flag on any event, not Google's deliberate
  whole-day event kind, and `busy-blocks` expands any `outOfOffice` event
  to the whole local day — mapping it would turn a two-hour Outlook OOF
  appointment into a day-long block. A timed Outlook OOF blocks only its
  own span; an all-day one already expands correctly via `isAllDay`.
  Set `TENTATIVE_IS_BUSY` to `"true"` on every env that hosts Microsoft
  users (the Google default is `"false"`): Outlook marks every un-RSVP'd invite
  `showAs: tentative`, so the Google default would silently let the solver,
  booking page, and polls place on top of pending invites. Flip per-env
  deliberately if parity with Google's default is wanted elsewhere.
- **Token-less reads use a plain calendar view, not the delta.**
  `fetchEventsInWindow(start, end, { syncToken: false })` issues a bounded
  `/me/calendarView` read and returns `nextSyncToken: ""` instead of
  opening/continuing a delta chain — used at every call site that discards
  the returned sync token anyway (booking availability, poll booking/route,
  the calendar feed, scheduler chunk lookups, offboard, and both
  `commit.ts` call sites). Sites that actually consume the token (resolve,
  the webhook full refetch) are unchanged. An empty `@odata.deltaLink` from
  the full-fetch path now throws (`graph_delta_no_deltalink`) instead of
  silently returning an unpersisted empty token; the incremental path
  returns `syncTokenInvalidated: true` in the same situation, forcing a
  full resync on the next cycle instead of staling quietly. Each
  `createEvent` attempt gets a fresh `crypto.randomUUID()` `transactionId`
  (was a stable chunk-derived id, which a deleted-then-recreated chunk
  would replay).
- `fetchEventsInWindow` (delta and plain paths) skips Graph-cancelled events
  (`isCancelled`) on the initial fetch path too, matching the incremental
  path; both paths share one `isDeletedGraphEvent` tombstone predicate.

### Harness

- `bin/_smoke_lib.py` has exactly one `assert_dev_url` (an old duplicate
  definition silently shadowed the first). Its allow-list is the dev custom
  domain and `*.workers.dev`; prod's own custom domain **and** prod's
  workers.dev label are both refused. `regression-smoke.py` uses the same
  guard.
- `assert_env_consistent(url, db_id)` cross-checks the target host against
  the D1 id so a mismatched `--url`/`D1_DATABASE_ID` pair fails fast instead
  of quietly reading or wiping the wrong database.
- `d1_for_db_id(db_id, repo_root)` derives the `DevD1` `env_name` from the
  target db id (`"dev"`). An explicit `SMOKE_WRANGLER_ENV` must be a smoke
  env that owns the id, else `SystemExit` (INF-02).
  Both `reset-smoke-env.py` and `ms-smoke.py` use it.
- `ms-smoke.py step1_gate_probe` classifies every outcome instead of only
  recognising `unknown_provider`: the expected gate error passes, a success
  where the gate should be closed fails, and any other error fails with the
  error shown (the gate runs *after* client/redirect validation, so a
  precondition failure elsewhere used to be misread as never having reached
  the gate).
- `ms-smoke.py`'s `--url`/`--client-id` CLI flags are now threaded into
  `MsEnv.from_environ` (CLI wins over the environment variable) — previously
  parsed and silently ignored.
- `GraphCalendarClient` sends `Prefer: IdType="ImmutableId", …` on every
  verb, not just some — without it, Graph ids the harness records can drift
  when an event moves folders, unlike the worker's own reads.
- `DoneMarking.for_provider` ignores (with a stderr warning) a
  `SMOKE_DONE_COLOR_ID` override on `--provider microsoft` unless it names
  the Optical Done category — a stale Google colorId value used to break an
  MS run with a misleading error instead of being ignored.
- `GET /v1/whoami` returns an additive `provider: "google" | "microsoft"`
  field (WP0 of internal design notes), resolved via
  `getSubjectProvider` (`handlers/whoami.ts`) and defaulting to `"google"`
  for a subject with no `identity_tokens` row. (`calendar-access-token.ts`
  now resolves the caller's credential route instead, and serves only an
  `own` route; §T.) This
  is the seam the smoke runner's identity work (WP1) uses to assert a
  minted bearer's actual provider matches `--provider` before handing it to
  a harness, instead of trusting only the config-email match.

### Entra app registration (manual, one-time per environment)

1. Azure Portal -> **Entra ID** -> **App registrations** -> **New
   registration**.
2. **Supported account types:** "Accounts in any organizational directory
   (Any Microsoft Entra ID tenant - Multitenant) and personal Microsoft
   accounts" — this is what `MICROSOFT_TENANT = "common"` expects.
3. **Redirect URI** (platform: Web):
   - Dev: `https://scheduler-dev.example.com/auth/callback`
   - Prod: `https://scheduler.example.com/auth/callback`
   Register both if using one app across environments, or one URI per
   per-environment app — either works; keep the client ID/secret pair
   consistent with whichever app the target env's vars point at.
4. **API permissions** (Microsoft Graph, delegated):
   - `openid`, `profile`, `email`, `offline_access`
   - `Calendars.ReadWrite`
   - `Mail.Send`
   - `Calendars.ReadWrite.Shared` and `User.ReadBasic.All` — delegated
     access (§T), requested only where `DELEGATION_ENABLED="true"` and never
     required at sign-in (decision 35). Delegated, no admin consent. Don't
     add `Mail.Send.Shared`: mail as the principal goes through the
     delegate's own `/me/sendMail` under `Mail.Send`.
   - `Mail.Read` — flag-gated by `MICROSOFT_MAIL_READ_SCOPE_ENABLED`
     (default unset/"false", non-prod only, never prod). Only requested when
     the flag is on; needed so `bin/poll-smoke.py --provider microsoft` can
     read the organiser's Sent Items to relay invitee capability links,
     mirroring `GOOGLE_GMAIL_READ_SCOPE_ENABLED` / `gmail.readonly` on the
     Google side (WP0 of internal design notes). Flipping
     the flag on for an already-provisioned account requires re-consent —
     re-mint (`./bin/mint-token.py --provider microsoft …`) to pick it up.
   Remove the default `User.Read`: identity comes from the id_token, never
   Graph `/me`, so the worker doesn't request it.
   Grant admin consent only if testing under a managed tenant that requires
   it; the `common` multitenant + personal-account registration otherwise
   relies on per-user consent at sign-in.
5. **Token configuration** -> **Add optional claim** -> token type **ID** ->
   `email` and `xms_edov`. Without them the attested-email branch of the
   identity rule never fires and every work account is keyed by UPN (deploy
   gate item 2 below). The portal's "Entra ID only" warning on `xms_edov` is
   expected: personal accounts fall through to the UPN branch.
6. **Certificates & secrets** -> **New client secret**. Client secrets expire
   at most 24 months out — set a calendar reminder well before expiry (the
   secret cannot be recovered after creation, only rotated: create a new one,
   push it via `op run -- npx wrangler secret put MICROSOFT_OAUTH_CLIENT_SECRET
   --env <env>`, then delete the old one from the Entra app once the new
   secret is confirmed live).
7. Copy the **Application (client) ID** into `MICROSOFT_OAUTH_CLIENT_ID` under
   the target env's vars in `worker/wrangler.toml` (replacing the
   `<set after Entra app registration>` placeholder), then deploy.
8. **Unverified-publisher warning:** until the app goes through Microsoft's
   publisher verification, personal/consumer accounts and accounts in "strict"
   managed tenants see an "unverified publisher" interstitial during consent.
   This is expected in v1; publisher verification is deferred.

### M365 dev-tenant setup

Live smoke coverage needs a real Microsoft 365 tenant with at least **two**
mailboxes (one organiser, one attendee — mirrors the Google
`bin/meeting-smoke.py` two-account topology) so owned-meeting freebusy can be
exercised end to end.

1. Enroll in the **Microsoft 365 Developer Program**
   (`developer.microsoft.com/microsoft-365/dev-program`) for a renewable
   sandbox tenant with Exchange/Outlook licensing included, or provision a
   time-limited **trial tenant** if a Developer Program tenant isn't
   available.
2. Create at least 2 user mailboxes in the tenant (e.g. an "organiser" and an
   "attendee" account) — needed for the `ms-smoke` harness's owned-meeting
   freebusy scenario (Task 15).
3. Sign in as each via `./bin/mint-token.py --provider microsoft --url
   https://scheduler-dev.example.com --client-id smoke-cli` to
   provision `identity_tokens` rows with `provider = 'microsoft'`.

### Known v1 limitations

- **Cross-provider freebusy.** An organiser's `queryFreeBusy` runs through
  *their own* provider only. If a Microsoft-organised meeting has a Google
  attendee (or vice versa), that attendee's calendar cannot be read through
  the organiser's Graph/Google API and surfaces as a per-schedule error —
  triggering the same degrade-to-immovable path as any other unreadable
  free/busy (see section J). This is the same limitation class as the
  existing Google-only behaviour, not a new gap introduced by Microsoft
  support.
- **Done-marking is exact-category-name coupled.** For Microsoft users,
  `done_color_id` stores an Outlook **category name** — `"Optical Done"` by
  default (the provider's `defaultDoneColorId` floor, per-user overridable
  via `users.done_color_id`; see the "Done-marker default is provider-shaped"
  bullet under Calendar semantics above) — and the provider maps
  `categories` <-> `colorId` by that exact string in both directions. If a
  user renames or deletes the category in Outlook, done-marking silently
  stops round-tripping for that user — there is no reconciliation or
  rename-detection in v1. Un-marking done writes an explicit empty
  `categories` list (the provider's `undoneColorId` is `""`),
  which also clears any categories the user added to that chunk event by
  hand — acceptable because chunk events are scheduler-owned.
- **Unverified-publisher consent warning.** See Entra registration step 8
  above — cosmetic but can alarm first-time signers-in; publisher
  verification is deferred, not planned for v1.
- **`guestsCanModify` out of scope**, same as the existing Google limitation:
  a Microsoft user cannot move a meeting they can edit but do not organise.
- **No rich Graph webhook payloads.** Change notifications carry no resource
  data (Microsoft's "rich notifications" preview is not used); every ping
  triggers a delta refetch, same pattern as the Google webhook.
- **No PKCE on the Microsoft OAuth flow in v1.** The Microsoft flow is a
  confidential client with a client secret; Microsoft recommends but does not
  require PKCE for confidential clients, so it is deferred.
- **No switch-time ghost sweep.** A provider switch (see above) resets sync
  state cleanly but leaves chunk events already committed to the old
  calendar in place, and abandons (rather than stops) the old push channel.
  Both are manual cleanup in v1.
- **No join URL surfaced by either provider.** Graph's create response and
  Google's Meet link both exist upstream, but `CalendarEvent` has no field
  for either — a booked Teams/Meet meeting's join link isn't visible through
  Optical.
- **Categories read-merge is not atomic.** `updateEvent`'s done-marker PATCH
  is a GET-then-PATCH; a concurrent category edit by the user in Outlook
  during that window can be lost.
- **`addMeet` 400s on a personal MSA mailbox without Teams.** There's no
  fallback — the booking create fails hard rather than degrading to no
  online-meeting link. On a poll the 400 is a `CalendarWriteRejectedError`,
  so it stops the walk (escalation on the all-in/deadline paths) and an
  explicit `book` answers `409 book_failed` `calendar_write_rejected` (§L).
- **Weekly channel-secret rotation is date-derived, not state-tracked.** It
  depends on the 4200-minute subscription lifetime and the daily 04:00 cron
  both continuing to hold; there's no `rotated_at` column to verify it
  actually fired (follow-up).
- **A 202 from `sendMail` is not delivery.** Graph accepts the send and saves
  it to Sent Items, but a personal (outlook.com) mailbox can still drop it
  later in its own outbound path, with no bounce and nothing in Optical's
  logs. Seen live on 2026-10-21: both invites of a new poll vanished
  (Sent Items had them; the receiving Google and Cloudflare MX logs never
  did) while the same account's self-addressed plan/confirm mail and a
  hand-sent test to the same recipient arrived; a manual nudge the next day
  delivered both. Most likely a throttle on a burst of sends (five in about
  three minutes) from a newly consented app. Remedy for a user: the poll's
  manual nudge.
- **Personal accounts signed in with a non-Microsoft address lose meeting
  RSVPs.** Such an account (sign-in `you@gmail.com` or `you@own-domain`) has a
  hidden mailbox `outlook_…@outlook.com` that accepts no external mail.
  Exchange makes that hidden address the **organiser** of every event Graph
  creates, so an outside attendee's accept/decline (an iMIP reply to the
  organiser) bounces with "Address not found" (seen live 2026-10-22, a
  declined poll booking). The organiser's copy never learns the response:
  poll meetings show no RSVPs, booking-page decline auto-cancel never fires,
  and owned-meeting masks never see an attendee as accepted. Graph can't set
  the organiser address, so the only fix is on the account: make a real
  Outlook address (`@outlook.*`/`@hotmail.*`) the primary alias
  (account.microsoft.com → Your info → Manage how you sign in). Verified
  live 2026-10-22: after the switch, new invites carry the Outlook alias as
  organiser and declines reach the Outlook inbox. (The page may report
  "unable to make … your primary alias" even when the change went through;
  Microsoft's SMS confirmation is the reliable signal.) The id_token's
  `preferred_username` follows the new primary alias, so allow-list it
  first. The account itself carries over on its provider subject, but keeps
  its original email as its key: `resolveSubject` logs
  `identity_email_drift` and never renames. Optical's mail to the user
  follows the new address after their next sign-in (`login_email`, §O
  "Identity anchor"). Work accounts and native
  Outlook accounts are unaffected. Mail from such an account also goes out
  "on behalf of" the sign-in address (`From` = sign-in address, `Sender` =
  the hidden mailbox), so DMARC fails alignment at every receiver and that
  domain's own policy decides junk vs delivery (`p=none` delivered).
  Forwarding through Cloudflare Email Routing re-signs the mail, so the final
  inbox shows `dmarc=pass` and hides this.

### Extended-properties spike — validate before building on it

The Graph analogue of Google's `extendedProperties.private` metadata
(`scheduler_chunk_id`, `optical_meeting_task_id`) is
`singleValueExtendedProperties`, addressed by a fixed GUID property-set
namespace generated once and committed as a constant. **Before relying on
this for chunk/meeting identification, confirm it survives the read paths
Optical actually uses**: a `$expand=singleValueExtendedProperties($filter=...)`
query must round-trip through both `calendarView` (initial fetch) and
`delta` (incremental sync) — not just a plain `GET /events/{id}`. This is
the first thing to validate when implementing the Microsoft calendar
provider, and it is re-verified live by the `ms-smoke` harness (Task 15,
step 3): it fetches a created event raw via Graph and asserts
`scheduler_chunk_id` comes back through `fetchEventsInWindow`. If the
round-trip does not hold, the documented fallback is Graph **open
extensions** instead of `singleValueExtendedProperties`, isolated behind the
same `graphPropId`/mapping boundary so no other code needs to change.

**Gaps found by static review while building the `ms-smoke` harness (Task 15,
2026-07-02) — both fixed pre-merge, commit `5f734c3`:**
- `worker/src/handlers/calendar-access-token.ts` called
  `defaultIdentityProvider(c.env)` with no `provider` argument, so it always
  resolved the **Google** `IdentityProvider` regardless of the caller's own
  `identity_tokens.provider`. Every Graph call the harness makes (it mints its
  token the same way `bin/meeting-smoke.py`'s `CalendarClient` does, via
  `GET /v1/calendar-access-token`) would have failed or misbehaved for a
  Microsoft-provider subject. Fixed: the route now resolves the provider first
  (`getSubjectProvider(env, owner)` → `defaultIdentityProvider(env, provider)`,
  matching `defaultCalendarProvider`/`defaultNotificationProvider` in
  `worker/src/index-providers.ts`).
- `MicrosoftCalendarProvider.fetchEventsInWindow`
  (`worker/src/providers/microsoft-calendar-provider.ts`) requested only
  `startDateTime`/`endDateTime` on `/me/calendarView/delta` — no
  `$expand=singleValueExtendedProperties(...)`. Fixed: the initial delta
  request now sends `$expand=singleValueExtendedProperties($filter=...)` for
  both `scheduler_chunk_id` and `optical_meeting_task_id`.

Every Graph read now also expands `optical_deployment`, the deployment stamp (§I,
"Which deployment owns an event"); without it every foreign chunk would read as legacy.

**Every private property Optical writes must be in that `$expand` list**
(`expandOpticalProperties`): Graph returns only the named properties a read asks
for. Until 2026-10-16 the list missed `optical_poll_id` and `optical_booking`, so on
Outlook a poll-booked meeting was imported as an owned movable meeting (and could be
relocated on accept), and booking-page decline auto-cancel never recognised its own
booking events. Both are expanded now; `worker/test/providers/microsoft-expand-properties.test.ts`
pins the full list, and `bin/_smoke_lib.py` `_GRAPH_PRIVATE_PROPS` mirrors it. A new
private key needs adding in both places. A stored Graph delta link keeps the
`$expand` it was opened with, so a Microsoft subject whose delta link was stored
before a list change keeps the old `$expand` until its next full sync. Re-minting or
resetting the Microsoft smoke accounts clears it.

Both fixes are unit-tested (`worker/test/v1-calendar-access-token.test.ts`,
`worker/test/providers/microsoft-calendar-provider.test.ts`), but neither has
been exercised against live Graph yet — the round-trip validation described
above (the `ms-smoke` step 3 ext-prop gate) is still a required LIVE step
before this feature ships, not a settled fact.

### Fields read

Calendar reads ask only for the fields the read mappers use, and event descriptions,
bodies and locations are never read into Optical:

- **Google:** `events.list` (window and incremental) sends
  `fields=nextPageToken,nextSyncToken,items(<GOOGLE_EVENT_ITEM_FIELDS>)`, and `events.get`
  sends `fields=<GOOGLE_EVENT_ITEM_FIELDS>` (`google-calendar-provider.ts`). The page and
  sync tokens are named explicitly; without them Google would strip them and paging and
  sync would stop after one page.
- **Graph:** the plain `calendarView` read and `GET /me/events/{id}` send
  `$select=<GRAPH_EVENT_SELECT>` next to the existing `$expand` (`graph-event-mapping.ts`).
  `calendarView/delta` can't: Microsoft Learn (event: delta, v1.0) documents `$select` as
  unsupported there. So the body and location do arrive on a delta read, but the mapper
  drops them in memory. They are never mapped, stored, logged or returned.

`CalendarEventSchema` keeps `location` and `description` as write-only fields (booking and
poll events Optical creates). The sufficiency tests map full fixtures and the same
fixtures projected through the field lists, and require identical results, so a field a
mapper starts reading must be added to the list.

### Graph delta is window-bound (why the provider opens a wide horizon)

Google's sync token spans the whole calendar; a Graph `calendarView/delta`
deltaLink only reports changes inside the `startDateTime`/`endDateTime` it
was created with. Resolve stores the deltaLink from its one-week fetch as
`calendar_sync.next_sync_token`, so a naive port meant webhook change
detection only saw the **last resolved week** (live L8 on the Microsoft
smoke env, 2026-08-20: a chunk dragged in week A was never reported once week B had
been resolved — `dbg_webhook_fetch raw=1` listed only week B). The
provider therefore always opens the delta over `[now-28d, now+365d] ∪
requested window` (28d back = the done-scan's reach) and filters the
returned events to the requested window; each resolve re-opens a fresh
horizon, so it rolls forward weekly under the Monday cron. Known
limitation: an account whose last resolve was more than ~11 months ago has a
horizon that no longer covers "next week" — the next resolve heals it.
A delegated provider (`/users/{oid}`) opens no delta at all: Graph won't let
a delegate resume one, so it syncs by `lastModifiedDateTime` instead (§T,
"Microsoft delegated sync reads modified since").

The same log line confirmed live that `scheduler_chunk_id` survives the
`calendarView/delta` round-trip (`sched_owned=true`) — the extended-
properties spike below is validated; the open-extensions fallback is not
needed.

### Microsoft smoke on dev

The public config has no separate Microsoft smoke deployment: every
`--provider microsoft` harness (`regression-smoke.py`, `multiuser-smoke.py`,
`meeting-smoke.py`, `poll-smoke.py`, `booking-smoke.py`, `ms-smoke.py`)
targets dev. `--wrangler-env` only offers `dev`, and `SMOKE_WRANGLER_ENV`
defaults to `dev`. To enable it, set these under `[env.dev.vars]` in
`worker/wrangler.toml`:

```toml
MS_PROVIDER_ENABLED = "true"
MICROSOFT_OAUTH_CLIENT_ID = "<from the Entra app registration above>"
MICROSOFT_TENANT = "common"
# poll-smoke / decline-smoke read the organiser's Sent Items (never in prod):
MICROSOFT_MAIL_READ_SCOPE_ENABLED = "true"
# Outlook marks un-RSVP'd invites tentative (see "Tentative and
# out-of-office mapping" above):
TENTATIVE_IS_BUSY = "true"
```

Admit the smoke accounts in `MEMBERSHIP_ALLOWLIST` (wildcard the consumer
domains such as `*@outlook.com` for personal accounts; list work-tenant
mailboxes **by name**, never `*@<tenant>.onmicrosoft.com`, which would admit
every mailbox ever provisioned in that tenant). The multiuser ladder's A
letter must also be in `OPERATOR_EMAIL`, or M7 (`/admin/offboard`) and M8
(`/admin/renew-subscriptions`) fail with 403 `forbidden_not_admin`. Then push
the client secret, apply migrations and deploy:

```bash
cd worker
op run --env-file=../.env -- npx wrangler secret put MICROSOFT_OAUTH_CLIENT_SECRET --env dev
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
cd .. && ./bin/mint-token.py --provider microsoft --url https://scheduler-dev.example.com --client-id smoke-cli
```

The Entra app's Web redirect URI must be exactly
`https://scheduler-dev.example.com/auth/callback` (step 3 above).


**Personal (outlook.com) accounts:** Graph `getSchedule` is unsupported for
consumer mailboxes, so attendee free/busy resolves as unknown and owned
meetings degrade to immovable — expected, not a failure. Everything else
(calendarView/delta, extended properties, categories, subscriptions,
sendMail) is available to personal accounts.

### Running `ms-smoke`

```bash
# Prerequisite (interactive, once): mint a Microsoft-provider bearer/refresh
# token — mirrors the meeting-smoke re-consent prerequisite, not automated by
# the harness itself.
./bin/mint-token.py --provider microsoft \
  --url https://scheduler-dev.example.com --client-id smoke-cli
export SCHEDULER_URL=https://scheduler-dev.example.com
export SCHEDULER_BEARER=...        # from mint-token's output
export SCHEDULER_REFRESH_TOKEN=... # from mint-token's output
export EXPECTED_TEST_ACCOUNT=...   # the Microsoft account's email
# Steps 4 and 5 need D1 access (step 4 reads calendar_sync; step 5 seeds
# done_color_id, which has no API write path, and reads chunk_completions):
export D1_DATABASE_ID=REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID
# Steps 1, 4 and 6 read the deployed Worker's vars (Workers settings API):
# CLOUDFLARE_API_TOKEN comes from `op run`; SMOKE_WRANGLER_ENV (else the env
# owning D1_DATABASE_ID, else dev) names the script.
# Step 6 (freebusy degrade) needs a mailbox in a DIFFERENT M365 tenant — no
# scheduler login required for it, only used as an attendee address:
export MS2_ATTENDEE_EMAIL=someone@a-different-tenant.onmicrosoft.com

op run --env-file=.env -- uv run bin/ms-smoke.py \
  >/tmp/ms-smoke.log 2>&1; tail -60 /tmp/ms-smoke.log
```

Runs steps 1–6 in order (`--levels` restricts the set but never reorders; step
3, the extended-properties round-trip gate, halts anything else requested in
the same invocation if it fails). `--dry-run` prints the selected steps
without any network calls; `--self-test` runs the pure-function checks with no
network and no live tenant (`uv run bin/test_ms_smoke.py` holds every step
predicate). Exit codes match `meeting-smoke.py`: 0 = at least one genuine pass
and no failures, 1 = a failure or cleanup residue, 2 = everything skipped (not
a pass).

What each step asserts:

1. **Gate probe**: `/oauth/authorize?provider=microsoft` answers 302 to
   `login.microsoftonline.com/<MICROSOFT_TENANT>/oauth2/v2.0/authorize` with
   `client_id` = the deployed `MICROSOFT_OAUTH_CLIENT_ID` and a scope list
   that has `Calendars.ReadWrite`, plus `Mail.Read` exactly when
   `MICROSOFT_MAIL_READ_SCOPE_ENABLED="true"` and
   `Calendars.ReadWrite.Shared` + `User.ReadBasic.All` exactly when
   delegation is on (flag plus allow-list). The chooser page or any other
   status is a FAIL; `400 unknown_provider` means the gate is closed.
2. **Chunks**: the seeded task's Outlook chunk events match its schedule
   entries one for one (chunk id, start, end), and the commit's `committed`
   count equals the number of scheduled tasks.
3. **Ext-prop gate**: as before, and the re-resolve keeps the *same* event id
   at the same start/end (a delete-and-recreate fails). The commit response
   carries no created/moved counts, so the id is the evidence.
4. **Webhook replan**: subscribe answers `subscribed: true`; `calendar_sync`
   has one row with a channel id, an unexpired `channel_expires_at` and a
   callback on `/v1/webhook/microsoft-calendar`; after the conflict,
   `next_sync_token` advances (push-driven, not a cron), the replanned plan
   places no chunk over the conflict slot, and, when the deployment requests
   `Mail.Read`, Sent Items holds `Scheduler: replan for invite "…"
   (<hash7>)`. With the mail flag off the step prints an explicit
   `4 mail SKIP:` line naming the flag; the step's verdict rests on the
   other checks.
5. **Done category**: two tasks, in a week inside the API recolour scan
   (current week ±28 days): the first blank one, else the least-busy one,
   with a `5 note:` line naming the events already there (the step finds
   its chunks by task id and its sweep deletes only `[ms-smoke]` events, so
   a busy calendar is not a setup step). 5a runs with `users.done_color_id` NULL
   (the provider's "Optical Done" floor): tagging A's chunk flips A to done,
   writes a `chunk_completions` row (`source='color'`, `event_id` = the
   tagged event, `color_confirmed_at` set) and drops A from the resolve's
   schedule. 5b seeds "Optical Done", gives B's chunk the category
   `ms-smoke keep`, and checks `PATCH status:"done"` leaves both categories
   and `PATCH status:"pending"` leaves only `ms-smoke keep`. The prior
   `done_color_id` is restored afterwards.
6. **Freebusy degrade**: the meeting task's `movable_verdict` is
   `{ok:false, reason:"attendee_availability_unknown"}`, it is out of the
   schedule, and after a commit the Outlook event is unmoved. A missing
   meeting task is a SKIP only when the deployed `OWNED_MEETINGS_ENABLED` is
   not `"true"`; with it on, a FAIL.

Every sweep re-lists afterwards; any `[ms-smoke]` event or `ms-smoke-*` task
left behind prints `CLEANUP RESIDUE` and fails the run. The runner
(`bin/smoke-runner.py`) blocks the run on a missing `CLOUDFLARE_API_TOKEN`
whenever level 1, 4, 5 or 6 is selected (1, 4 and 6 read the deployed vars,
4 and 5 read D1), so launch it under `op run`.

## P. Bespoke solver engine (`SOLVER_ENGINE`)

An in-process TypeScript exact-search engine (`worker/src/engine/`) that
solves the same `Problem` the container solves, with the same
`Solution`/`UnsatResponse` shapes, inside the Worker isolate — no HTTP hop,
no container. It shipped **dark** (`SOLVER_ENGINE = "container"`); every
env block ran `SOLVER_ENGINE = "shadow"` (the soak) from 2026-08-24 until
2026-08-27, when — after the search-strengthening merge (an internal PR) and a 9/9
dev regression ladder on the strengthened engine — every env block was
promoted to **`SOLVER_ENGINE = "fallback"` with `SOLVER_ENGINE_FANOUT =
"true"`** (an internal PR; dev keeps its `MIN_CHUNKS = "1"` override, every other
env uses the default 24). The engine now serves the resolves it certifies
(`OPTIMAL`); everything else re-solves via the container, which remains
the authority on user-visible errors, and the `solver_fallback` rate is
the number that gates further promotion. Note the shadow soak was
deliberately cut short (3 days, on the pre-strengthening engine) in
favour of promoting the strengthened engine — the fallback mode's
served-only-when-certified design is the safety argument. Plan:
internal design notes; design:
internal design notes.

### Architecture

Four layers, all pure dependency-free TypeScript over typed arrays (no
Cloudflare imports, no Node imports — the same module runs under the Workers
runtime, under Node for the bench runner, and under vitest):

- **substrate** (`substrate.ts`) — `bakeProblem(problem)`: per-chunk sorted
  `allowed_starts` + 672-bit masks, per-chunk cost vectors (fit + churn ×
  multiplier + soft-window min-over-windows), external occupancy mask,
  per-task metadata (drop weight, group policy, deadline slots, dependency
  edges, `must_include`). A port of `placements.py`/`objective.py`
  semantics, pinned against Python by committed `dump-domains.py` fixtures.
  It also runs the externals overlap sweep, the one unconditional-UNSAT
  path, before any search.
- **pass 1** (`pass1.ts`) — `selectTasks`: selection B&B minimising drop
  cost, keep-first in descending drop weight, capacity cuts over
  envelope-based bands, exact partition. `packFeasible(baked, taskIndices)`
  is the feasibility primitive the MUS layer reuses.
- **pass 2** (`pass2.ts`) — `place`: placement B&B over the frozen
  partition, fail-first variable order, ascending-cost values, admissible
  separable bound plus incremental daily/streak/lateness terms, warm-started
  from `previous_placement`, root shortcut when the greedy incumbent meets
  the bound.
- **MUS** (`mus.ts`) — `resolveInfeasibility`: deletion-based minimal cores
  over the same `ASSUMPTION_*` vocabulary `model.py` uses, isolation checks,
  and the guarded-demotion loop that turns an unplaceable-in-isolation
  `must_include` into a drop with reason
  `must_include_unplaceable_in_isolation` instead of a 422.

`engine.ts` composes them: `solveProblem(problem, budgets = DEFAULT_BUDGETS)`
→ `{kind: "solution" | "unsat"}`. Budgets are three independent wall/node
allowances — `pass1` and `pass2` 20 s / 5,000,000 nodes each, `mus` 20 s /
100,000 deletion tests. Every search path is bounded by one of them; there is
no unbudgeted call left in the engine (the pass-1 **witness** is captured
during selection rather than re-derived with an unbudgeted `packFeasible`,
which is what made two heavy acceptance problems run 366 s and past 600 s
before the fix).

### Proof states and `bound_gap`

| `diagnostics.status` | meaning | `bound_gap` |
|---|---|---|
| `OPTIMAL` | both passes proved (or root-closed) — the certificate case | `0` |
| `FEASIBLE` | a budget was hit; incumbent returned | pass 2's gap **when pass 1 itself certified**, otherwise the field is **omitted** |
| `PASS1_FALLBACK` | pass 2 completed no descent at all; the pass-1 witness is served | omitted (`pass2_wall_seconds` reports `0`, matching the container) |

Read an **omitted** `bound_gap` as *unknown*, never as zero: when pass 1 is
uncertified the true gap cannot be stated, and emitting pass 2's (possibly 0)
gap would read as "certified after all". `0` means certified; a positive
value is pass 2's residual gap over a certified partition.

The status vocabulary is deliberately the container's, so nothing downstream
can tell the two apart: 422 + `unsat_core` for a genuine conflict, and the
same drop reasons and `contributing_constraints`.

### Search strengthening (D1–D4 + fan-out, 2026-08-25)

Second round of solver development
(internal design notes, plan + card-by-card outcome
records in internal design notes). Same contract, same
status vocabulary, same budgets surface; what changed is the search:

- **D1 — Lagrangian contention bound** (`lagrangian.ts` + `pass2.ts`): the
  time-indexed relaxation's slot-capacity rows priced by a budgeted
  subgradient at the root (scaled-integer λ, deterministic schedule sized to
  the instance), fused into `scan()` as a λ-augmented cost table. Prices the
  no-overlap contention the separable bound cannot see: a saturated week
  that never closed in 18.7 M nodes certifies at the root in 0 nodes. Runs
  only when the greedy incumbent misses the root bound — the prod root
  shortcut never pays for it. Known honest limit: the relaxation has a
  measured **integrality gap** on `combo_chunked_workflow-medium` (dual 427
  vs optimum 550) and `combo_kitchen_sink-medium` (11 155 vs 11 750), which
  is exactly why those two stay allowlisted.
- **D2 — interval Hall cuts** (`hall.ts`, wired in `pass1.ts`): sound
  (independently fuzz-verified) and near-free, but **zero measured effect
  on the whole corpus** — lever-isolation runs showed every heavy-tier win
  attributed to it actually comes from the pass-1 **branching order**
  change that rode the same card: keep-first by drop weight *per occupied
  slot* (the fractional-knapsack ratio `buildBands` already used) instead
  of drop weight alone. That ordering is what took
  `availability_windows-heavy` and `preferred_window_hard-heavy` out of
  `PASS1_FALLBACK` (drops 26 → 18 and 51 → 40, vs CP-SAT's 16/36) and
  certified `business_hours-heavy` at the reference objective in 0.86 s.
  The cut stays for fragmented-envelope structures the corpus's heavies
  don't have.
- **D3 + D4 — improvement phase and controller** (`improve.ts`,
  `engine.ts`): the pass-2 pipeline is **improve-first, prove-once** —
  root evaluation (pass-1 witness descent + Lagrangian, zero search nodes)
  → deterministic round-batched LNS from the witness (five ranked
  neighbourhood families incl. relocation-priced *displacement*; strict
  improvements; node-budgeted, no RNG, no clock) → ONE seeded proof search
  with every node the LNS did not spend. `splitPass2Budget` divides the
  budget gap-proportionally (closed gap ⇒ all proof — the certificate path
  is untouched). Witness seeding also means a pass 2 that cannot finish a
  descent still serves real placements as `FEASIBLE` (the old
  `PASS1_FALLBACK` cliff); the fallback status remains for a dead-clock or
  broken-witness run. Wall stays a safety valve; the phase's stopping
  rules are node/iteration-based (deterministic across machines) — the
  hard ceiling is the fixed iteration cap, not the wall.
- **Diagnostics** (log line + `solver_diagnostics` only, NOT the HTTP
  schema): `root_bound`, `root_incumbent`, `bound_lift` (Lagrangian minus
  separable at root), `improve_iterations`, `improve_accepted`,
  `fanout_subsolves`. Present per the card A rules (root fields whenever a
  root scan completed; counters hard-zero wherever the phase did not run —
  every certified solve included; all absent on unsat).

### Fan-out escape hatch (`SOLVER_ENGINE_FANOUT`)

Ships **dark**: `SOLVER_ENGINE_FANOUT = "false"` explicit in every env
block. When `"true"` AND the `ENGINE_RPC` service binding is bound AND the
instance has ≥ `SOLVER_ENGINE_FANOUT_MIN_CHUNKS` chunks (default 24 in
code; parse-with-floor, so dev smoke sets `"1"` to trigger on small
problems), a `worker`/`fallback`-mode resolve runs the improvement phase's
sub-solves as batched RPC to `EngineRpc` (this same worker's exported
entrypoint, bound per-env so dev can never fan into prod). Shadow mode
deliberately stays sequential — its comparison line measures the
sequential engine wall.

- **The flag may change wall clock, never the answer**: both drivers run
  the identical round schedule (`improveRounds`), and results are combined
  in fixed request order — bit-identity is tested through the real RPC
  boundary. Sub-solves are node-capped with `wallMs: Infinity` (the
  determinism invariant documented at `SubsolveRequest.wallMs`).
  **Caveat (bench-fanout card B): the claim is exact under node budgets
  only.** When pass 2's *wall* binds, the proof search that follows the
  phase takes wall-remaining budget, so a fan-out phase that spent
  different wall hands the proof search a different tree — two
  *sequential* runs of a wall-bound problem already differ in nodes
  (measured), and objective equality there is likely but not guaranteed.
  Prod budgets are wall-bound, so treat fan-out answers as
  equal-in-practice, bit-equal-in-principle-only-at-node-budgets; a
  node-denominated proof budget is the recorded engine follow-up
  (internal design notes).
- **Degrade, never fail**: any RPC failure recomputes the WHOLE call
  sequentially (a mixture would depend on which leaf failed), latches for
  the rest of the resolve, and logs one
  `engine_fanout_degraded {reason, subsolves, batches, error?}` line
  (`reason`: `rpc_error` | `subsolve_cap`; `batches ≥ 1` distinguishes
  "engaged and fell over" from "never engaged", which logs no
  degraded/summary line — the flag-gated `engine_fanout_gate` line below
  still records the gate decision either way).
- One `engine_fanout {subsolves, batches, wall_ms}` info line per resolve
  that actually fanned out (`wall_ms` measures fan-out only, not any
  sequential recompute). Grep with the trailing space — `"engine_fanout "`
  — or the degraded and gate lines match too.
- One `engine_fanout_gate {call_id?, eligible, chunk_count, min_chunks,
  binding_bound}` info line per resolve whenever `SOLVER_ENGINE_FANOUT`
  is `"true"` — the gate DECISION, logged whether or not fan-out then
  engages, so soak threshold-tuning can tell eligible-but-idle (line says
  `eligible:true`, no `engine_fanout ` summary follows) from ineligible
  (the line names which leg closed the gate). `call_id` joins the line to
  its `solver_calls` row. **Worker and fallback modes ONLY**: shadow
  calls the engine directly and container never reaches the gate, so
  neither emits it — flipping the fan-out flag during a shadow soak
  yields zero gate lines BY DESIGN, not a rejecting gate (per-resolve
  chunk counts live in `solver_calls.n_chunks` in every mode). Flag
  off/unset: byte-silent.
- Caps: ≤ 24 sub-solves per resolve (the platform limit is 32 invocations
  of the same Worker per request — miniflare does not enforce it, so the
  dev smoke is what validates the true ceiling), batches of 8.
- **Verified on dev 2026-08-26** (`bin/engine-smoke.py --phase fanout`,
  card H — ALL PASS, FN1–FN4): the self-referential `[[services]]` binding
  is accepted at deploy time, the gate opened (36 chunks ≥ min 1), and a
  crowded seeded week ran 8 sub-solves in 5 batches with no
  `engine_fanout_degraded`. Isolate separation is REAL, not co-located:
  each leaf lands in Workers Observability as its own billed `jsrpc`
  invocation with its own CPU accounting.
- **Fan-out is wall-neutral at current leaf granularity** (same dev
  session, platform-measured via Observability `wallTimeMs`/`cpuTimeMs` —
  the per-invocation numbers the platform records, NOT the in-worker log
  lines): on a seeded heavy week (24 tasks / 36 chunks, ~39 h demand,
  5.0 M root nodes) the root resolve measured 46–51 s wall / 38–41 s CPU
  with fan-out ON across five runs and 46.2 s wall / 37.9 s CPU with it
  OFF — indistinguishable. The 8 leaf sub-solves totalled < 0.2 s CPU
  against ~39 s of root CPU, so there is nothing to parallelise until
  leaves carry a much larger share of the search: the same
  overhead-bound conclusion the bench thread-pool measured, now confirmed
  on real workerd RPC.
- **In-worker wall lines under-report — accepted, no follow-up planned.**
  workerd freezes `Date.now()`/`performance.now()` during synchronous
  execution (Spectre mitigation) and advances the clock only at real I/O,
  so `engine_fanout wall_ms`, worker-mode `round_trip_ms`, and the shadow
  soak's `engine_wall_ms` can read anywhere from ~0 (warm, no I/O) to a
  small fraction of true wall (fan-out runs advance at each RPC await) —
  the same ~39 s solve read 0 ms, 1 876 ms, and 4 755 ms on consecutive
  runs. `container_wall_ms` and container-mode `round_trip_ms` stay
  honest (the awaited HTTP hop advances the clock). Read true engine
  wall/CPU from Workers Observability per-invocation fields, on a smoke deployment:
  prod and trial turn invocation logs off (capability URLs), so those
  fields aren't recorded there. Consequence,
  also accepted: the fallback `SOLVER_ENGINE_WALL_GUARD_MS` serving guard
  reads this same frozen clock, so a slow synchronous solve largely
  escapes it.
- **Container reference on the same seeded heavy week**: solve
  11.3–12.3 s (pass1 + pass2, container-side clock), round trip
  12.6–15.5 s — 3–4× faster than the engine's 46–51 s, and one fewer
  drop (11 vs 12; both `FEASIBLE`). Consistent with the known-limitations
  bullet: heavy contention is CP-SAT's class; the engine's case is the
  typical light resolve it certifies in milliseconds with no hop.
- **Bench now exercises the fan-out code at corpus scale**
  (internal design notes): `bench/runners/bespoke-fanout.mjs`
  drives `solveProblemFanout` through a real `makeFanoutSession` whose
  binding is a Node worker_threads pool (structured clone — the same
  serialization boundary class as workerd RPC), at production session
  settings. The corpus gained a `fanout_*` family (77 problems total):
  `fanout_wide` pins maximum round width (all five neighbourhood families
  emitting), `fanout_converge` an engineered under-cap completion (no
  degrade), `fanout_cap` the deterministic `subsolve_cap` degrade.
  `optical_bench.identity` gates a fan-out run byte-equal to the
  sequential run (nodes included) under node budgets, with
  `--expect-engaged` failing loudly on a silent sequential no-op —
  acceptance internal bench results: identity PASS
  76/76 compared (one problem budget-unverifiable on both sides, skipped
  loudly), parity vs CP-SAT PASS at corpus scope. What bench measured of
  wall: Node thread-pool fan-out is overhead-bound at ≤1000-node leaf
  granularity (fan wall ≈ sequential wall) — and the 2026-08-26 dev smoke
  answered the workerd half the same way (see the verified-on-dev bullets
  above: binding accepted, isolate separation real, wall neutral).

### Modes (`SOLVER_ENGINE`)

Set per env in `worker/wrangler.toml` `[vars]`. Unset or unrecognised ⇒
`"container"` (fail-safe), with one `solver_engine_unknown` warn per distinct
bad value per isolate — a typo can never silently promote the engine.

| mode | who serves | container called? | notes |
|---|---|---|---|
| `container` | container | always | today's behaviour, byte-identical |
| `shadow` | container | always | engine also runs; one `solver_shadow` line; never changes the response, **does** add its wall to latency |
| `fallback` | engine when it certifies, else container | only on the tail | the intended first live mode |
| `worker` | engine | never | no second opinion; an engine crash is a `solver_error` (500) |

**Fallback decision table** — first match wins
(`solveWithFallback`, `resolve-internal.ts`):

| engine outcome | served | `solver_fallback.reason` |
|---|---|---|
| threw | container | `engine_error` (line also carries `engine_error`) |
| wall > guard | container | `engine_timeout` |
| UNSAT | container | `engine_unsat_confirm` |
| `FEASIBLE` / `PASS1_FALLBACK` | container | `engine_uncertified` |
| `OPTIMAL` | **engine** | — (no line, no fetch) |

**The container is the authority on user-visible errors.** A 422 is rare and
cheap to confirm, so fallback mode never serves the engine's 422 — it
re-solves and serves the container's answer either way. If the two contradict
each other (engine 422 + container plan, or engine plan + container 422) that
falsifies the parity claim the whole promotion path rests on, so it logs
`solver_engine_disagreement` at **error** level, in both directions, and the
container's answer is served.

**Shadow costs latency, synchronously.** `runResolve` has no
`ExecutionContext`, so there is no `waitUntil` to defer onto, and the engine
is synchronous: every shadowed resolve pays the full engine wall *on top of*
the container round trip before responding. That is the accepted price of the
soak (shadow is never a steady state) — but it is why shadow is a soak mode,
not something to leave on.

### Engine budgets, wall guard and CPU limits

The engine's three wall budgets are env-tunable in SECONDS, mirroring the
container's knobs so a soak compares like for like via a var flip:
`SOLVER_ENGINE_PASS1_TIME_LIMIT_S`, `SOLVER_ENGINE_PASS2_TIME_LIMIT_S`,
`SOLVER_ENGINE_MUS_TIME_LIMIT_S` (unset ⇒ 20 s each, the engine's
`DEFAULT_BUDGETS`; fractions allowed; ≤ 0 clamps up to 1 ms; node caps are
backstops, not knobs). The bench runner honours the container-named
`SOLVER_PASS*_TIME_LIMIT_S` variants for the same purpose off-worker.

`SOLVER_ENGINE_WALL_GUARD_MS` (fallback mode only; default = twice the sum
of the **env-tuned** wall budgets — 120,000 ms at the defaults — so
retuning the budgets moves the guard with them). The engine is synchronous, so this **cannot preempt** a running
solve — the CPU is already spent by the time we look. It is a *serving*
guard: an answer that took grossly longer than the engine's own budgets has
broken budget accounting, so its `OPTIMAL` is suspect and the container
re-solves. Unset or unparseable falls back to the default; a parseable value
below 1 clamps **up** to a 1 ms floor rather than disabling the guard (same
posture as `BOOKING_DECLINE_GRACE_MINUTES`).

`[limits] cpu_ms = 300000` is set in **every** env block (limits do not
inherit). The Workers default of 30 s would kill the isolate before the
120 s guard could ever refuse a slow answer — and in shadow mode a CPU kill
would take down the *container-served* response the caller was already owed,
breaking "shadow never affects the response". Billing is per CPU-ms actually
consumed, so the raised ceiling costs nothing unless it is used.

### Log lines

All JSON embedded in the message text (the log pipeline drops structured
`console.*` arguments — `worker/src/log.ts`). Filter these names in Workers
Observability or `wrangler tail` on `weekly-scheduling-assistant`.

- **`solver_shadow`** (info, shadow mode, one per resolve):
  `{engine_status, engine_objective_total, container_status,
  container_objective_total, container_wall_ms, engine_wall_ms, status_agree,
  sat_agree, objective_agree}`. `status_agree` is **exact** status equality
  (`OPTIMAL` vs `FEASIBLE` is a real difference the soak wants to see);
  `sat_agree` asks only the load-bearing question — plan or 422?
  `objective_agree` is `null` when either side has no objective total (a 422).
  **Crash variant:** an engine exception replaces the engine half of the line
  with `engine_error` — `{container_status, container_objective_total,
  container_wall_ms, engine_wall_ms, engine_error}`, and **none** of
  `engine_status` / `status_agree` / `sat_agree` / `objective_agree` is
  present. "Zero swallowed exceptions" (a soak exit criterion) therefore
  means exactly: **zero `solver_shadow` lines carrying an `engine_error`
  field.**
- **`solver_fallback`** (warn, fallback mode, one per fallen-back solve):
  `{reason, engine_status, container_status, engine_wall_ms,
  container_wall_ms}` plus `engine_error` when the reason was a crash.
  `engine_status` is the engine's own status, or `"UNSAT"`, or `"ERROR"`.
  `container_status` is the container's status, or `"UNSAT"`, or
  `"transport_error"` / `"http_<code>"` when the container itself failed.
- **`solver_engine_disagreement`** (error, fallback mode): `{owner,
  window_start, call_id, engine_status, container_status}` plus whichever
  core exists — `engine_unsat_core` (engine said 422, container planned) or
  `container_unsat_core` (engine planned, container said 422). Both
  directions log; the container's answer is served in both.
- **`solver_engine_unknown`** (warn): `{value, using: "container"}`, once per
  distinct bad value per isolate.
- **`solver_engine_error`** (error, **worker mode only**): `{error, wall_ms}`.
  The resolve then returns `solver_error` 500 — worker mode has no fallback,
  exactly as an unreachable container has none.
- **`solver_diagnostics`** gains **`engine: "container" | "worker"`** — who
  produced the **served** answer. On an engine-served row the fields that
  describe an HTTP call are `null` by construction: `attempts: null`,
  `solver_uptime_ms: null`, and `round_trip_ms` is the engine's own wall.
  `bound_gap` and `nodes` appear when the engine defines them (see the proof
  table above); the container never emits either.

One gap worth knowing when grepping: a **worker-mode UNSAT** writes its
`solver_calls` row (status `UNSAT`, pass fields NULL) but logs **no**
`solver_diagnostics` line — there are no pass diagnostics for a 422, the same
shape the container's 422 path has.

### `solver_calls.engine` (migration 0039)

`ALTER TABLE solver_calls ADD COLUMN engine TEXT` — `'container'` or
`'worker'`, naming **who was served, not who was tried**: a fallback that
fell back records `'container'`. NULL on rows written before the migration
and on backfilled `source='logs'` rows; **read NULL as `'container'`**.

`engine='worker'` is exactly the set of solves that cost the container
nothing — see the cost note in §G.

### Deploy order

**Apply migration 0039 BEFORE deploying the worker**, in every env, even
though the flag ships as `"container"`:

```bash
cd worker
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env dev --remote
op run --env-file=../.env -- npx wrangler deploy --env dev
```

Failure mode if you don't: the insert in `recordSolverCall` names the
`engine` column, so on an unmigrated D1 **every** resolve logs
`solver_calls insert failed: …` at error level. It is observability-only —
the insert is best-effort and the resolve still succeeds and still serves a
plan — but the demand dataset silently stops accumulating until the migration
lands.

### Shadow soak and promotion

Promotion path is **`shadow` → `fallback` → `worker`**, and the rollback at
every stage is a flag flip back to `"container"` plus a redeploy. Nothing
else has to be undone: no data shape changes, no migration to reverse.

1. **Dev first.** Set `SOLVER_ENGINE = "shadow"` under `[env.dev] vars` in
   `worker/wrangler.toml`, apply 0039, redeploy dev. Run
   `bin/engine-smoke.py --phase shadow` (below) and watch a resolve produce
   a `solver_shadow` line with `sat_agree: true` and no `engine_error`.
2. **Then prod**, same flag under the top-level `[vars]`. Leave it for
   **≥ 2 weeks** of real traffic.
3. **Grep the soak.** `solver_shadow` for the comparison rows,
   `solver_engine_unknown` for config drift, and `solver_calls` (which now
   outlives the 7-day log retention) for the status distribution. Exit
   criteria for promoting to `fallback`:
   - 100 % `sat_agree` on prod traffic (a single false is a hard stop);
   - objective equality wherever both sides say `OPTIMAL`;
   - engine wall ≤ container CP-SAT time + margin;
   - **zero swallowed exceptions** — zero `solver_shadow` lines with an
     `engine_error` field.
4. **`fallback`** is the first live mode: the engine serves only certified
   answers and the container catches the tail. Watch `solver_fallback` rates
   by `reason`, and treat any `solver_engine_disagreement` as a stop-and-
   investigate.
5. **`worker`** — and the container-retirement economics — goes back to
   internal design notes once the prod
   `solver_fallback` rate is ~zero over a further soak window. The prod R2
   capture corpus acceptance gate (§G, "Problem capture") applies before any
   live-mode promotion beyond shadow; the synthetic bench corpus below is
   the build-time acceptance set, not that gate.

### Bench acceptance (2026-08-25 — search strengthening)

Reference unchanged (internal bench results). Candidate:
internal bench results — **70/70, zero errors,
`compare` PASS** with the four-problem allowlist below, zero unused
allowances. Side-by-side: internal bench results.

- **The allowlist shrank 6 → 4.** `business_hours-heavy` (0.84 s) and
  `deadline_soft-heavy` (2.8 s, objective 0) now **certify**;
  `context_caps-medium` and `context_caps-heavy` certify where the
  reference itself is only FEASIBLE (certificate gains over CP-SAT).
- Remaining allowlist: `combo_chunked_workflow-medium` and
  `combo_kitchen_sink-medium` (the D1 dual's integrality gap — for
  kitchen_sink the incumbent IS the reference optimum, so the dual is
  provably the sole blocker), plus `availability_windows-heavy` and
  `preferred_window_hard-heavy` (class B by design: FEASIBLE with real
  placements, drops gated ≤ ⌈1.10 × ref⌉ and landing exactly on 18/40 —
  heavy certificates stay a formal non-goal).
- **Class C**: signed mean incumbent gap **−8.6 %** over the 12
  FEASIBLE-both problems (gate ≤ 0); medium slice +4.7 % reported
  (per-problem medium ceiling +6.5 %, re-pinned from +5 % on measured
  LNS-convergence evidence — see the plan's card F/G records).
  `churn-heavy` +73.2 % → **+1.4 %**; `combo_deadline_window-heavy`
  +8.5 % at CP-SAT drop parity (the witness-seeding cliff unlock);
  engine wins up to −85.5 % retained.
- **Memory: 24.4 MB net worst case** against the 30 MB gate (up from 17.4
  — the phase's sub-solves cost footprint; still nowhere near the limit).
- No light-tier wall regressions; the compare command now also enforces
  the class-B drop gate and class-C ceilings/aggregate in code
  (`compare.py`, TDD'd in `bench/tests/test_compare.py`; the class-B gate
  also runs standalone: `uv run --extra dev pytest -m class_b`).

```bash
cd bench && uv run python -m optical_bench.compare \
  results/20260824-125520-reference results/<candidate> \
  --allow-regression combo_chunked_workflow-medium \
  --allow-regression combo_kitchen_sink-medium \
  --allow-regression availability_windows-heavy \
  --allow-regression preferred_window_hard-heavy \
  --markdown results/<date>-acceptance.md
```

**Soak note:** the ~15 % uncertified-at-equal-objective rate in the shadow
soak is the live signature of the (now largely closed) class-A bound gap —
it is expected to DROP once this branch deploys to a shadow env; record the
observed change here when it does.

### Bench acceptance (2026-08-24 — superseded by the 2026-08-25 run above; kept for history)

Reference: the committed CP-SAT run internal bench results
over the 70-problem corpus (26 light / 22 medium / 22 heavy), engine at the
same 20 s per-pass budgets — like for like. See `bench/README.md` for the
runner and comparison contract.

Candidate: internal bench results — **70/70 problems
completed, zero errors, `compare` PASS (exit 0)** with the six-problem
allowlist below and **zero unused allowances**. The full per-problem
side-by-side (status, objective, drops, memory and wall clock for both
solvers, one row per corpus problem, plus every finding) is committed as
internal bench results, generated by the command below with
`--markdown` — regenerate it the same way after any new candidate run.

- **Memory: 17.4 MB net worst case against a 30 MB gate** (max per tier:
  light 3.0 / medium 10.4 / heavy 17.4), versus CP-SAT running to hundreds of
  MB — GB on the soft-cost problems. Memory was never the reason to leave the
  isolate.
- **Wall: 369 s for the whole corpus**, worst problem 36.85 s (a heavy
  `FEASIBLE` spending its full budgets).
- **Certified parity on all 26 light problems and 20 of 22 mediums** —
  statuses, drop sets, oracle-validated placements, and **exact objective
  equality on every problem where both runs say `OPTIMAL`**.
- **Six problems are allowlisted** as recorded v1 limitations
  (`--allow-regression`, which excuses that problem's *status* gate only —
  memory, invariants, drop equality and SAT/UNSAT disagreement still gate on
  the same problem, and an allowance that stops firing reports as
  `unused_allowance`):

  | problem(s) | diagnosis |
  |---|---|
  | `combo_chunked_workflow-medium`, `combo_kitchen_sink-medium` | the no-overlap contention gap: crowding excess is invisible to the separable bound, so the bound never lifts off zero on a crowded plateau and pass 2 exhausts its 20 s. Follow-up: an assignment relaxation over chunks × slots (plan doc). |
  | `business_hours-heavy`, `deadline_soft-heavy` | structural certificate losses: a `PACK_NODE_CAP`-abandoned proof that needs ≥ 35 s of tree, and a pass-2 20 s exhaustion. Raising the cap trades this against the runaway class; measured, and the cap kept. |
  | `availability_windows-heavy`, `preferred_window_hard-heavy` | `PASS1_FALLBACK` at ~10 s, serving the drop-only objective: availability crowding is only refutable by DFS, which is what spends the pass-1 budget. Both heavy-tier, where certificates are an explicit non-goal (CP-SAT also returns `FEASIBLE` there at 20 s). |

  ```bash
  cd bench && uv run python -m optical_bench.compare \
    results/20260824-125520-reference results/<candidate> \
    --allow-regression combo_chunked_workflow-medium \
    --allow-regression combo_kitchen_sink-medium \
    --allow-regression business_hours-heavy \
    --allow-regression deadline_soft-heavy \
    --allow-regression availability_windows-heavy \
    --allow-regression preferred_window_hard-heavy \
    --markdown results/20260824-acceptance.md
  ```

Three combo mediums that lost their certificate in the first acceptance run
(`combo_deadline_window`, `combo_meeting`, `combo_replan`) certify here, with
exact objective equality — the pass-2 speedups carried them under budget.
They are **not** on the allowlist; an allowance kept for them would report as
`unused_allowance`. Treat them as the regression canaries for that speedup:
they certify with no allowance today, so if one of them ever flags
`status_regression` again, the pass-2 work regressed rather than the corpus
getting harder.

Heavy-tier incumbents cut both ways, and both directions are reported rather
than gated (the tier returns `FEASIBLE` on both sides): the engine beats
CP-SAT at equal budgets on `combo_kitchen_sink-heavy` (−85.5 %) and
`combo_replan-heavy` (−23.1 %), and loses to it on `churn-heavy` (+73.2 %).

None of the six is in the prod instance class (1–2 tasks against ~20
externals, 5–50 ms, 100 % `OPTIMAL`). They are the honest edge of the
certificate claim, not a prod risk — and in `fallback` mode every one of them
would simply be served by the container.

### Cost model (see also §G)

`engine='worker'` rows in `solver_calls` are solves that **cost the container
nothing** — no request, no uptime, no vCPU. The column exists so the cost
tooling *can* separate them once the engine serves live traffic; nothing
reads it yet. Two known tooling gaps to close before the fallback/worker cost
claim can be reconciled to an invoice:

- `bin/solver-usage-backfill.py` reads Workers Logs for `solver_fetch` lines,
  which an engine-served solve never emits — so engine-served solves are
  **silently omitted** from `analysis/solver-calls.csv`. Arguably correct
  (that CSV models *container* demand), but it means the CSV stops being a
  count of all solves the moment the engine serves anything.
- `bin/solver-capture-pull.py`'s `D1_COLUMNS` does not include `engine`, so
  the capture manifest cannot split an engine-served problem from a
  container-served one.

### Live smoke (`bin/engine-smoke.py`)

Runs in the operator's shell against **dev only** (it refuses a non-dev URL), one
phase per invocation, because each phase asserts the consequences of one
deployed `SOLVER_ENGINE` value — and changing that means a `wrangler.toml`
edit and a redeploy. The script does not orchestrate deploys. Since
2026-09-02 it **detects the deployed posture itself**: with no `--phase` it
reads the script's plain-text vars off the Workers settings API
(`GET /accounts/{id}/workers/scripts/weekly-scheduling-assistant-<env>/settings`
— `SOLVER_ENGINE`, `SOLVER_ENGINE_FANOUT`, `…_MIN_CHUNKS` all come back as
`plain_text` bindings), prints a `P0` line naming what it found, and runs the
matching phase (`container`/`shadow`/`fallback`/`worker`). This is what the
smoke runner's `auto` mode does. `--phase <p>` still pins a phase, but the
posture is read anyway and must match (P0): a plain phase needs
`SOLVER_ENGINE` equal to it; `fanout` needs `worker` or `fallback`,
`SOLVER_ENGINE_FANOUT = "true"` and a `…_MIN_CHUNKS` no higher than the
seeded chunk count. `fanout` is never inferred (it seeds the crowded week),
so it stays an explicit `--phase`.

```bash
# Whatever dev is deployed with — container/shadow/fallback/worker:
op run --env-file=.env -- uv run bin/engine-smoke.py \
  > /tmp/engine-smoke.out 2>&1
# Pin a phase explicitly (must match the deployed flag):
op run --env-file=.env -- uv run bin/engine-smoke.py --phase shadow \
  > /tmp/engine-smoke-shadow.out 2>&1
# Fan-out (dev only) — SOLVER_ENGINE = "worker" (or a certifying "fallback")
# AND SOLVER_ENGINE_FANOUT = "true" + SOLVER_ENGINE_FANOUT_MIN_CHUNKS = "1"
# deployed (the harness seeds the crowded week itself), then:
op run --env-file=.env -- uv run bin/engine-smoke.py --phase fanout \
  > /tmp/engine-smoke-fanout.out 2>&1
```

Locally ("Local target" in §D; no `op`, no Cloudflare token: the posture
comes from the launcher's `/__local/vars`, the log lines from its sink, the
row from the local D1). The launcher pins `SOLVER_ENGINE="worker"`, so the
unpinned run asserts the `worker` phase; `--phase container|shadow|fallback`
is live-only there (no solver container locally) and exits 2 with a `P0
SKIP` line naming why:
```bash
uv run bin/local-smoke.py --provider both engine-smoke.py
uv run bin/local-smoke.py --provider both "engine-smoke.py --phase fanout"
```
Locally `--phase fanout` seeds a smaller crowded week (24 × 75-min singles,
24 chunks / 30 h, not the live 36 chunks / 39 h): the local calendar is
empty, so the live week leaves the LNS phase 70 sub-solves, past the
24-per-resolve cap, and FN2 would see `engine_fanout_degraded {reason:
"subsolve_cap"}`. The local week measured 15 sub-solves in 7 batches and
still opens the gate on both env blocks (24 chunks ≥ the ms block's default
24). FN1–FN4 are unchanged.

Requires `SCHEDULER_URL`, `A_BEARER`, `A_REFRESH`, `A_EXPECTED_EMAIL`, and
`D1_DATABASE_ID` (the `solver_calls` assertions are direct D1 reads — there
is no API for them); posture detection additionally needs
`CLOUDFLARE_API_TOKEN` (the same token `wrangler tail`/`d1` use; Workers
Scripts read) and the account id (`CLOUDFLARE_ACCOUNT_ID`, default: the
optical account).

Every phase **seeds its own demand** into the target week (the first Monday
21+ days out, or whatever `--monday` names): `POST /v1/tasks` fixtures titled
`[enginesmoke] task <i>` with `source.external_id` `enginesmoke-<run>-<i>`
and `earliest_start` at the week's start. container/shadow/fallback/worker
seed 6 tasks / 8 chunks (two 2×60-min chunked deep tasks); fanout seeds the
crowded week of the 2026-08-26 pass, 24 tasks / 36 chunks / 39 h (twelve
2×60-min chunked deep tasks plus twelve 75-min singles). A blank week would
hand the engine a trivial problem it certifies at the root, which proves
nothing. A startup sweep deletes `[enginesmoke]` leftovers of a crashed run;
cleanup deletes the fixtures and the resolve's proposed plan, then verifies
(a re-list shows no tagged task and the plan reads 404) and fails the run
(`CLEANUP FAIL`) if anything is left. `bin/reset-smoke-env.py` sweeps the
same title prefix. Each phase then triggers one `POST /v1/resolve` and
asserts, mechanically: R1, every seeded task is in the 200 body's
`schedule` or `dropped`; R2, the `solver_calls` row (pinned by
`window_start`, `at`, `owner` = the caller and `trigger = 'api'`) has
`n_tasks` ≥ the seeded count; then:

- **container** — `solver_calls.engine = 'container'` with an HTTP call
  behind it, **no** engine log line at all, and the served
  `solver_diagnostics` line joining the row says `engine: "container"`.

- **shadow** — the `solver_shadow` line for that resolve has
  `sat_agree: true`, **no** `engine_error` field, `engine_status` OPTIMAL or
  FEASIBLE, and, where both sides are OPTIMAL, equal objective totals
  (`objective_agree: true`); `solver_calls.engine` is `'container'` (shadow
  never changes who serves).
- **fallback** — the happy path: `solver_calls.engine = 'worker'` with
  `status = 'OPTIMAL'` and no HTTP call (that row is the proof the engine
  served: a fallback re-solve writes its own `engine = 'container'` row), and
  **no** `solver_engine_disagreement` line with this row's `call_id`.
  `solver_fallback` lines in the tail window belong to other resolves and
  are printed as NOTEs.
- **worker** — the plan lands (200) and `solver_calls.engine = 'worker'`
  with `attempts`/`http_status` NULL.
- **fanout** — engine-served row, no `engine_fanout_degraded` /
  `solver_engine_error`; the served `solver_diagnostics` line has
  `fanout_subsolves` ≥ 1 equal to an `engine_fanout {subsolves, batches,
  wall_ms}` summary's `subsolves` (≤ 24, and ⌈subsolves/8⌉ ≤ batches ≤
  subsolves) (FN3); and an `eligible:true` `engine_fanout_gate` line with
  this row's `call_id` (FN4). FN3 fails if the seeded week still certifies
  at the root (nothing fans out); `--monday` a week that already carries
  load then.

Log assertions need the log stream: by default the script spawns its own
`npx wrangler tail --env dev --format json` around the resolve; `--tail-log
<path>` reads a tail capture you started yourself instead, and `--no-tail`
skips the log assertions and says so (a skip is printed as SKIP, never
folded into a pass, and the run ends `PARTIAL PASS (log checks skipped)`
instead of `ALL PASS`, which the smoke runner does not count as a full
pass). Attach detection is active, not banner-based: with
`--format json` wrangler prints *nothing* until an event arrives (both
banners are pretty-mode-only in wrangler 4.92), so the script probes the
worker's health route (GET /) until the first event record lands in the
capture — proving the tail is attached and delivering before the resolve
fires. A 45 s attach timeout therefore means events genuinely aren't
flowing (token, env, or tail-session limits), not a silent-but-healthy
tail. D1 assertions are unconditional and exact. Log lines are joined to the
row, not attributed by time: `solver_shadow` by
`container_wall_ms == solver_calls.round_trip_ms` (one variable in the
worker), `solver_engine_disagreement` and `engine_fanout_gate` by
`call_id == solver_calls.id`, `solver_diagnostics` by `round_trip_ms` and
`engine`, and `engine_fanout` (no `call_id`) through the served line's
`fanout_subsolves`. Lines from dev's own cron/webhook replans in the same
tail window are printed as NOTEs and never asserted over. `bin/test_engine_smoke_parse.py` covers the parsing
and the phase predicates offline (`uv run bin/test_engine_smoke_parse.py`).

### Known v1 limitations

- **Certificates only for the instance class search closes within budget.**
  Synthetic heavy classes return `FEASIBLE` + `bound_gap` by design, as
  CP-SAT does at its own limits. The six allowlisted bench problems above
  are the measured edge.
- **Minimal cores may differ from CP-SAT's sufficient cores** on problems
  with several minimal conflicts — parity is "covers the same conflict", not
  set equality. `unsat_core` item shapes are unchanged.
- **Plateau landscapes are the known B&B risk.** The two allowlisted combo
  mediums are exactly that: no-overlap contention excess invisible to the
  separable bound. Bounded by budget, never by hanging.
- **`PACK_NODE_CAP` certificate losses** on `business_hours-heavy` and
  `deadline_soft-heavy`: an abandoned proof that would need ≥ 35 s of tree,
  and a pass-2 exhaustion. The cap was kept deliberately — raising it
  re-opens the long-running class.
- **`packFeasible` is unbudgeted inside a single MUS deletion test.** The MUS
  layer's budget bounds the *number* of deletion tests, not the wall of any
  one of them; a pathological single test can overrun the mus wall. Follow-up
  in the plan doc: a budgeted three-valued `packFeasible`.
- **Shadow doubles solve compute per resolve** and adds the engine wall to
  response latency, synchronously, for the soak duration. Fallback doubles it
  only on non-`OPTIMAL` engine outcomes — including every 422, which is
  confirm-by-container by design.
- **The webhook replan path compounds engine CPU per invocation.**
  `webhooks/google-calendar.ts` buckets changed events into distinct local
  weeks and calls `runResolve` once per week, so a change touching N weeks
  runs the engine N times inside one invocation. That is what `cpu_ms =
  300000` leaves headroom for; a pathological fan-out is still bounded by the
  isolate's CPU limit, not by the engine's own budgets.
- **Fallback keeps the container deployed and warm-path-relevant** — it
  defers, not delivers, the container retirement. Only `worker` mode removes
  the dependency.
- **No warm-start persistence across resolves** beyond `previous_placement`
  (CP-SAT has none either — parity, noted for symmetry).
- **Nothing in `worker/src` consumes `UnsatItem` fields** — the core is an
  opaque passthrough. Latent traps for a future consumer, unchanged by this
  work: `external_pinned` puts an *event* id in `task_id`, `value` is
  local-naive rather than ISO-Z, and `replan-now.ts` double-nests
  `unsat_core` (pre-existing, untested, out of scope here).

## Q. User timezone

**No flag.** It rides `users.home_tz` (migration 0018), plus migration 0040
(`proposed_plans.window_tz`, see "Transition"), which must be applied
before deploying. A NULL
`home_tz` inherits the instance `SCHEDULER_TZ`, as it always has. Plan:
internal design notes.

### Endpoints (`worker/src/handlers/timezone.ts`, bearer auth)

| Op | Route | Effect |
|---|---|---|
| `getTimezone` | `GET /v1/timezone` | `{tz, source, superseded_plans: 0}`. `source` is `"user"` when `home_tz` is set, else `"default"`. |
| `setTimezone` | `PATCH /v1/timezone` `{tz}` | Validates an IANA zone (`400` otherwise, including a UTC offset like `"+10:00"`, which current Intl accepts but has no DST rules, and a bare legacy name like `"EST"`, which tzdata maps to fixed-offset `America/Panama`; UTC aliases such as `"GMT"` are fine) and stores its canonical spelling (`"europe/london"` → `"Europe/London"`). That is the IANA primary id: workerd's ICU answers CLDR's legacy ids for a handful of zones (`"Asia/Kolkata"` → `"Asia/Calcutta"`, `"Asia/Kathmandu"` → `"Asia/Katmandu"`, `"Europe/Kyiv"` → `"Europe/Kiev"`), which `canonicalZoneName` maps back (`ICU_LEGACY_ZONES`, `schema/common.ts`). The same applies to task window `tz` and template `pinned_tz`. |
| `resetTimezone` | `DELETE /v1/timezone` | Sets `home_tz` NULL, so the user inherits `SCHEDULER_TZ` again. |

A subject with no `users` row gets `404 no_user_row` from PATCH and DELETE,
which never create one: a config write must not admit a subject or add it to
the cron fan-out. The tz write and the pending-plan delete run in one
`db.batch`, so a failed delete also leaves the tz unchanged.

`GET /v1/whoami` still reports the effective tz as `home_tz`. There's one tz
per user, with no "home" vs "current" split: a traveller just sets it.

### What a change does

- **Pending plans are discarded.** When the *effective* tz actually changes
  (a PATCH to the same zone, or a DELETE that lands on the value already in
  force, is a no-op), every uncommitted proposed plan for the user is deleted
  and counted in `superseded_plans`. Re-saving the same zone under a new
  spelling is a **rename**: rows stored before canonicalisation was fixed
  keep their legacy id (`Asia/Calcutta`; Intl and Python's ZoneInfo both load
  it, and nothing rewrites it unprompted). A PATCH of `Asia/Kolkata` over it
  stores the new spelling and, in the same batch, re-spells every one of the
  user's plans' `window_tz` from the old spelling to the new one
  (`renamePlansWindowTzStmt`; a NULL `window_tz` that read as a legacy
  `SCHEDULER_TZ` spelling becomes explicit). Nothing is discarded
  (`superseded_plans: 0`), no window is stamped, the churn and drop baselines
  carry over, and there is no "Transition" churn. They were solved against the old business
  hours, so an old email's Accept link now hits the vanished-hash path (409 or the
  HTML equivalent) rather than committing old-tz placements. Committed plans are untouched.
- **Nothing is replanned by the change itself.** The next resolve from any
  trigger applies the new tz. Call `POST /v1/replan-now?force=true` to replan
  the current week at once.
- **What moves on that replan.** Business hours (`config_business_hours` is
  local wall-clock) are read in the new tz, so free-floating chunks now outside
  hours move. Chunks still inside the new hours may stay, held by churn.
  Hard pins (`pinned_at`), deadlines and templates with `pinned_tz` are
  instants or carry their own tz, so they stay put. Task `preferred_windows`
  are wall-clock, so they're frozen instead (below).
  Recurrence instances already materialised keep their instants. Future
  materialisations of templates without `pinned_tz` use the new tz.
- **Week windows follow the user.** The resolve window is the user's local
  `[Mon 00:00, next Mon 00:00)`, and every week-identity site buckets in the same
  tz (§I "Where the churn anchor comes from"). Booking pages (§K) and poll grids
  (§L) already used the owner's `home_tz`, so their hours follow the change too.

### Task windows keep their real-world times

A task's `preferred_windows` entry is wall-clock (`days` plus `start`/`end`
HH:MM), and it may carry an IANA `tz`. With no `tz`, it is read in the user's
effective tz at solve time. So that windows set before a move keep their
real-world times, a tz change (PATCH/DELETE `/v1/timezone`) stamps the **old**
zone onto every untimezoned window of the user's tasks, done ones included,
since a done task can be revived. This
runs in the same `db.batch` as the tz write and logs
`timezone_windows_stamped`.

- **Templates** (`task_templates`) are never stamped, because untimezoned
  templates follow the user by design. Instances of a `pinned_tz` template
  carry that zone on their windows. That's a behaviour change for existing
  `pinned_tz` templates whose zone differs from the user's: their new
  instances' windows are now read in `pinned_tz`, matching `pinned_time`,
  where before they were read in the user's zone.
- **Later edits:** PATCHing a task's windows without a `tz` makes them
  follow the user again.
- **Solving:** at solve time (`planning/window-projection.ts`), a
  foreign-tz window is converted to the planning tz. Soft windows split at
  local midnight. A hard window that can't stay one equivalent window becomes
  an exact `availability_windows` mask, because the solver and engine
  intersect hard windows. Untimezoned windows pass through unchanged.
- **Known limits:** such a hard window shows up as `availability_window` in
  unsat cores. A soft window split at midnight penalises chunks that cross
  it.

### Monday cron across timezones

The cron still fires once for everyone at Sun 15:00 UTC (Mon 01:00/02:00
Sydney). Each user's window is `upcomingLocalWeekWindow(now, tz)`: the local
week containing now + 3.5 days. Every zone from UTC−12 to UTC+14 is between
Sun 03:00 and Mon 05:00 local at fire time, so that is always the week
starting on the nearest Monday. It's unchanged for Sydney. Users west of Sydney get their
"Monday" email on their Sunday.

For users west of about UTC+9, that week hasn't started when the cron fires.
The cron passes `upcomingWeek` to the resolve, so window membership is judged
as if now were the window start, and undated backlog is kept rather than
shed. Explicit future-week resolves (`POST /v1/resolve`, webhook replans of
later weeks) still shed it as §F describes.

### Transition

Every proposed plan records the tz its window was bucketed in
(`proposed_plans.window_tz`, migration 0040; NULL means a legacy row, read as
`SCHEDULER_TZ`, which produced every pre-0040 row). The week lookups behind
the churn and drop baselines and pending-plan supersede only match plans from
the **same** tz. Without that, a westward change could bucket an old-tz plan
into the wrong new-tz week, because a Sydney Monday-morning chunk is a Los
Angeles Sunday. The all-or-nothing churn baseline would then take that plan's
few surviving chunks and discard the live-calendar fallback.

So after a change:

- **Churn:** the first resolve finds no same-tz committed plan for the week.
  Churn anchors on the live scheduler-owned calendar events instead, which
  are the committed placements, so nothing is lost.
- **Drops:** the drop baseline is empty for that week. A task already
  dropped can be listed as dropped once more in the first email.
- **Stale accepts:** accept refuses a plan whose tz is no longer the
  subject's effective tz, answering as for a vanished plan. That covers the accept link, the accept page and `POST /v1/commit` (404 `not_found`). `GET /v1/plans` and `GET /v1/plans/latest` also omit old-tz pending plans. This closes the
  race where a PATCH lands while a resolve is in flight, after it read the
  old tz but before it stored its plan.

**Recurrence after a move.** Instances are unique per local date
(`occurrence_date`), and the sweep expands the local dates of the window it
resolves ("Recurring tasks"). Instances already materialised keep their
instants; a date not yet materialised is created in the new tz when its week
is next resolved. Run `replan-now?force=true` after a change, as the
`setTimezone` description advises.

**Client-supplied windows** (`POST /v1/resolve`) are bucketed by their start
in the caller's effective tz. Send the local Mon 00:00 of that tz (see
`whoami.home_tz`). A UTC-midnight Monday is a Sunday in the Americas and
lands in the previous week. The dev UI builds its windows this way.

### Smoke

`bin/timezone-smoke.py` (smoke-runner `timezone-smoke`, `default`/`microsoft`;
A_* bearer env, no D1) checks the user-timezone API end to end.

- **Startup:** DELETEs `/v1/timezone` (asserting source `"default"`) and
  removes leftover `[tzsmoke]` tasks.
- **Z1** records the default baseline and checks it against whoami.
  **Z1.tz** checks it is the deployed `SCHEDULER_TZ` (Workers settings API,
  needs `CLOUDFLARE_API_TOKEN`; without it the line is SKIP, not PASS). The
  script read is `<name>-<SMOKE_WRANGLER_ENV>`, and a `SCHEDULER_URL` host
  that belongs to another env refuses to run.
- **Z2** checks an unknown zone, a UTC offset (`+10:00`) and a bare legacy
  name (`EST`) each get 400 `validation_failed` and nothing changes.
  **Z2b** PATCHes the alias `Asia/Calcutta`, expects it stored as
  `Asia/Kolkata`, then DELETEs back to the default.
- **Z3** resolves about 14 h of free-floating tasks over the user's local
  week; every task must be placed and none dropped. The placed chunks' local
  time-of-day range becomes the band, which must be at least 4 h wide.
  `GET /v1/plans` lists the Z3 plan. One fixture has a soft preferred
  window with no tz (kept out of the band).
- **Z4** PATCHes the zone furthest round the clock, in lower case, and checks
  the canonical tz, source `"user"`, `superseded_plans ≥ 1` and
  `whoami.home_tz`; the Z3 plan is now 404 and unlisted; the windowed
  fixture's window carries the old zone as its `tz`, and the other fixtures'
  `preferred_windows` are still `[]`.
- **Z5** fails as "inconclusive" if that gap is narrower than the band.
  Otherwise it re-resolves over the new zone's local week and checks every
  chunk falls inside the band in local time while the UTC instants change.
  `GET /v1/plans` lists the Z5 plan (it is stored under the new zone).
- **Z6** DELETEs back to the default: `superseded_plans ≥ 1` and the Z5
  plan is 404.
- **Teardown** always deletes the run's tasks and plans and DELETEs the zone.
  **Z7** checks the reset took, `GET /v1/plans` lists none of the run's
  plans and `GET /v1/plans/{hash}` is 404 for each (that route ignores the
  zone), so the account always ends on the instance default.

Windows are passed explicitly, so week-identity derivation (webhook, cron,
accept) is covered by vitest rather than this smoke.
`bin/reset-smoke-env.py` also sweeps `[tzsmoke]` tasks.

### Prod deploy check

Before the first prod deploy of this feature, list the users with a
SQL-set zone:

```bash
op run --env-file=.env -- npx wrangler d1 execute scheduler --remote \
  --command "SELECT subject, home_tz FROM users WHERE home_tz IS NOT NULL"
```

Their weeks move to that zone immediately. Their legacy (NULL `window_tz`)
plans, read as `SCHEDULER_TZ`, stop matching unless the zone *is*
`SCHEDULER_TZ`, so they get the one-off transition in "Transition". Clear
any stray values (`UPDATE users SET home_tz = NULL …`) first, or accept that.

### Known v1 limitations

- One instance-wide cron time (above). There are no per-user fire times.
- The tz isn't detected automatically from the calendar or device. The user
  sets it.
- The dev UI shows the tz (from whoami) but has no setter.
- The window stamp is a whole-body task update. A task PATCH or webhook
  manual move that reads the row before the tz-change batch and writes after
  it drops the stamp, and those windows then follow the new zone.
- **A local time inside a DST gap moves forward by the gap, everywhere**
  (`fromLocalNaiveCompatible`, `planning/datetime.ts`): all-day and
  out-of-office day bounds, recurrence pins and midnights, business-hours
  bounds, booking and poll ranges, and solver placements. Zones that spring
  forward at 00:00 (Santiago, Beirut, Cairo) used to fail the whole resolve,
  booking page or poll on that week. A chunk the solver places in a gap's
  naive slots (possible only when business hours don't mask the gap) lands
  one gap later, on the same instant as a chunk placed at that later naive
  slot (Santiago 2026-09-06: naive 00:30 and 01:30 both start at 04:30Z), so
  the two can overlap, not just touch.
- **The second instance of a fall-back hour is unplaceable.** The solver's
  slots are naive wall clock, and a repeated-hour slot lands on the EARLIER
  instant. A foreign-tz window projected across that hour
  (`window-projection.ts` `firstNaiveAtOrAfter`) allows a repeated-hour slot
  exactly when that slot's earlier instant is inside it; the real instants of
  the second instance can't be reached by any slot.


## S. Agentic safety and account hardening

Five vars, all off or at their safe default unless a deployment sets them
(`worker/src/env.ts`):

| Var | Unset means | Effect |
|---|---|---|
| `AGENT_CONFIRM_CLIENT_IDS` | no client gated | Comma-separated OAuth client ids, or `"*"` for every OAuth client, whose consequential ops wait for the user's emailed confirmation ("Agent-confirm") |
| `OUTBOUND_MAIL_DAILY_CAP` | 50 | Third-party recipients per subject per UTC day from the user's own mailbox ("Outbound mail cap") |
| `REFUSE_PROVIDER_REBIND` | off | Exactly `"true"`: an account bound to one IdP identity is never handed to another ("Provider rebind refusal") |
| `REQUIRE_EXACT_PROVIDER_SCOPES` | require | Require exact provider scopes. Only exactly `"false"` relaxes it ("Scope check valve") |
| `DELETED_ACCOUNT_RETENTION_DAYS` | keep indefinitely | Positive integer N: purge the deactivated `users` row and pseudonymise its `audit_log` address N days after offboard ("Account lifecycle", "Purge window") |

The membership allow-list now also stops background and public activity for a delisted
user (Plan 4 cutover §1, "Delisted users get nothing done for them").

### Deploy order: migrations 0042 to 0052

Apply all of them BEFORE deploying the code that uses them:

- **0042** `pending_actions` (agent-confirm).
- **0043** `users.deactivated_at` (purge window). Load-bearing: `touchLastSeen` writes the
  column, so on an unmigrated D1 **every sign-in fails**.
- **0044** `outbound_mail_counts` (mail cap).
- **0045** `pending_actions.mail_channel` (decision K: the system-mailer fallback limit).
  Without it, a gated deferral whose own-mailbox send fails errors (500) at the fallback
  instead of sending through SMTP2GO.
- **0046** `identity_tokens.login_email` (identity port of #105). Load-bearing in every
  env: the sign-in store upsert writes it, so **every sign-in fails** without it, and
  `ownerNotificationEmail` reads it, so every owner email fails too.
- **0047** `proposed_plans.commit_claim`/`commit_claimed_at` (§E "Accept-exact-hash
  behaviour"). Load-bearing: every commit and accept claims the plan first.
- **0048–0052** delegated access (§T "Flags, migrations and deploy order"), load-bearing
  in every env **flag on or off**: every sign-in's provider-switch step deletes from
  `delegations` (0048), and with `DELEGATION_ENABLED` on `requireBearer` reads it;
  every `getCalendarSync` caller reads `calendar_sync.credential_subject` (0049); the
  deferral, `/confirm` and the pending-action caps read `pending_actions.actor_subject`
  (0050); every feed create, regenerate and fetch reads
  `calendar_feed_tokens.actor_subject` (0051); and every offboard (admin,
  `deleteAccount`, retention) and admin rebind delete from `delegations` and by
  `actor_subject`, so an unmigrated D1 half-offboards an account. 0052 adds indexes
  only (no code needs it to run).

0042 and 0045 also back `replanNow` (decision L dedupe) for every client in **every** env,
trial or not: on an unmigrated D1, any `replanNow` that sends mail returns 500.

```bash
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env <env> --remote
op run --env-file=../.env -- npx wrangler deploy --env <env>
```

`bin/deploy.sh` applies migrations before deploying, so prod is safe by construction.
multiuser-smoke M7 seeds a `pending_actions` row and asserts offboard purges it, so it
needs 0042.

### Deploy notes: OAuth verification hardening (no migration)

This build needs no migration. What changes at deploy:

- **Raw-token route.** Each env's `wrangler.toml` block states `CALENDAR_RAW_TOKEN_ENABLED`
  (`"true"` only on the smoke deployments). Before deploying prod, check that no prod
  client relies on the route with the read-only query
  `SELECT id, allowed_scopes FROM oauth_clients WHERE allowed_scopes LIKE '%raw-token%'`
  (run from `worker/` through `op run … npx wrangler d1 execute DB --remote`).
- **Access-token cache.** Each user's first provider call after deploy is a cache miss and
  one refresh (the key name changed). Old plaintext entries are never read and expire
  within 2 h.
- **Poll status links.** Every `statusUrl` minted before the deploy carries no anchor tag
  and stops opening in a browser at once, in every deployment, prod and trial included
  (§L "Organiser status page"). Organisers use `getMeetingPoll` (MCP) or the bearer path;
  tell anyone with a live poll. A pre-0037 account (NULL `provider_subject`) also loses its
  own open accept and status links once, at its first sign-in after the deploy.
- **Accept links.** Links minted before the deploy carry no anchor tag and still work until
  they expire (72 h after deploy at most), so **don't run an admin rebind within 72 h of
  deploying this build**: a claim-less link survives a rebind and could reach a plan the
  next holder's resolves make (the plans pending at the rebind are deleted either way).
- **Rebind wipes the credential.** After a rebind the account is idle until the next
  sign-in, and `/v1/resolve` and `/v1/replan-now` can answer `409
  identity_credential_missing` (new in the spec; §S "Admin rebind").
- **Prod and trial logs.** The top-level `[observability.logs]` (prod) and
  `[env.trial.observability.logs]` keep console logs (Optical's own structured lines) and set
  `invocation_logs = false`, because invocation logs record every request URL and the
  accept, confirm, poll and feed links carry secrets there. The smoke deployments restate their own
  `[env.*.observability]` so they keep invocation logs (the internal backlog). On prod the
  per-invocation wall/CPU fields (§P) and request-status checks are gone: read them on a
  smoke deployment, and use Optical's own console lines on prod.

### Agent-confirm (`AGENT_CONFIRM_CLIENT_IDS`, migration 0042)

For an OAuth client the var lists, the gated ops below answer
`202 {"status":"awaiting_confirmation", action_id, expires_at, message}` instead of
acting. Capability links, public pages and crons carry no OAuth client, so even `"*"` never
gates them. Ungated clients get exactly the responses they always did.

1. **Deferral** (`worker/src/confirm/defer.ts`). The op's payload and a summary are
   validated and stored in `pending_actions` (owner-scoped, 24 h). The user is emailed from
   their own mailbox, or by system mail (SMTP2GO) if that fails, with the op's label and a
   single-use link to `GET /confirm/{id}?t=…` (capability purpose `confirm-action`). If
   neither sends, the op answers `503 confirmation_unavailable` and stores nothing.
   Flooding limits (decision K), all per owner and atomic in one D1 statement:
   - **Dedupe.** The same op with the same payload (canonical JSON) while an earlier one is
     still live (unconsumed, unexpired) returns that action's 202 again, with no new row
     and no second email. For `commit`/acceptPlan the key is the `plan_hash`, across both
     ops. A consumed or expired action no longer dedupes.
   - **`replanNow` (decision L).** Its accept email uses the same `plan_hash` marker,
     for every client (gated or not): a repeat call that lands on the same plan sends no
     second email (`email_skipped:"duplicate"`), and the email counts toward the live cap
     (`"too_many_pending_actions"`) and the fallback limit (`"undeliverable"`). The plan
     is still produced and stored, and the response is still 200. Its marker also
     dedupes a later gated `commit` of that plan, and vice versa. Webhook and Monday-cron
     replans don't use markers: they mail on every real calendar change. A week whose
     only news is an unresolved-clash notice (group-cost moves, §U "Unresolved clash")
     answers `reason:"no_diff"` with `email_sent` and, when it didn't go,
     `email_skipped` (`"too_many_pending_actions"` or `"undeliverable"`); the notice's
     marker has its own payload key and is consumed once sent, so it never dedupes the
     plan's accept email.
   - **Live cap.** At most 20 live pending actions, plan-commit emails included. Past
     that, a new one is `429 too_many_pending_actions` (a duplicate still gets its 202).
     A plan-commit marker frees its slot once its plan is accepted (committed), expired
     or superseded (its pending row gone): each deferral first marks such markers consumed.
     Otherwise it lives until its link expires (up to 72 h).
   - **System-mailer fallback.** At most 3 confirmation emails per rolling 24 h go
     through SMTP2GO (`pending_actions.mail_channel='system'`, migration 0045; consumed
     rows count, undelivered ones don't). Past that the op answers 503 and stores
     nothing. SMTP2GO is shared with every user's retention and deletion mail, so one
     looping agent can't drain it; a user whose own mailbox send keeps failing has a
     broken grant and should re-sign in. Mail from the user's own mailbox to themselves
     stays exempt from the O9.8 cap; the live cap bounds it instead.
2. **Review.** The GET page shows the details (recipients, exact email text, slot, public
   URL, as the op defines; an op may lead with an inert preview, see `updateBookingPage`)
   and a Confirm button. The expiry is shown in the owner's effective timezone
   (`users.home_tz`, else `SCHEDULER_TZ`), with the zone named. It is safe to prefetch.
   Both `/confirm` routes sit outside the spec and send `no-store`, `X-Frame-Options: DENY`,
   `noindex`, `no-referrer` and a CSP (`default-src 'none'`; a preview's srcdoc iframe
   inherits it, so it runs no script). Long text wraps (`overflow-wrap:anywhere`).
3. **Confirm.** The owner must still have an active account (`users.is_active = 1`):
   a deactivated or deleted account's link reads as invalid, so a deferral that raced a
   self-delete can't recreate rows. The browser POST consumes the row once with a CAS that also blanks its
   payload and summary, re-checks state, and replays the op. The row stays consumed
   whatever the outcome; a failed or stale replay is not retried, so ask the agent again.
   A replay's links (a poll's status page and guest link, a live booking page) come back
   as structured `links` and render as buttons, the guest link also in a read-only field
   to copy; only `http(s)` URLs are linked, and a replay message never embeds a URL.

Refused, so an agent can't click for the user:

- A confirm POST carrying `Authorization`, or whose `Sec-Fetch-Site` is present and not
  `same-origin`: 403. (Origin isn't used: with `no-referrer` a genuine form POST sends
  `Origin: null`.)
- An acceptPlan capability POST with `Authorization`: `403 authorization_not_allowed`; with
  a foreign `Sec-Fetch-Site`: `403 cross_site_not_allowed`.
- A delisted owner (allow-list set, subject not on it): the confirm link and the accept
  link read as invalid and nothing runs (`delisted_skip`, paths `confirm_action` /
  `accept_link`).
- A confirm-action token presented to acceptPlan, the poll grid or the poll status page.

Expired rows lose their payload and summary when a link reaches them, at the next
deferral (by anyone) or at the daily `0 4 * * *` prune, whichever comes first, and are
deleted 7 days after expiry. The daily prune means an idle deployment cleans up too
(`pending_actions_pruned {deleted, blanked}`, §E "Daily cleanup"). Offboard deletes
`pending_actions`, so an old link can't act on a re-created account.

Logs, carrying the op and action id only: `confirm_action_deferred`,
`confirm_action_replayed`, `confirm_action_replay_failed`, `confirm_action_undeliverable`,
`confirm_action_unknown_op`, `confirm_action_bad_payload`, `confirm_action_bad_summary`,
`confirm_mail_provider_failed`, `confirm_action_deduped`, `confirm_action_capped`,
`confirm_system_fallback_capped`.

**Gated ops:**

- **`commit` and the bearer branch of `acceptPlan` (O9.2).** These never commit for a gated
  client. Their only `pending_actions` row is a `plan.commit-mail` marker for the dedupe,
  live cap and fallback limit above; it is never replayed through `/confirm`. After the usual checks (404, 410, the idempotent
  200, acceptPlan's `409 plan_superseded`, a plan from a stale timezone), the user is
  emailed that plan's own accept email, subject "Scheduler: an AI agent asked to apply a
  plan (…)", with a fresh accept link. The op answers 202, whose `action_id` is the
  `plan_hash`. Only the user's Accept on that page (the capability branch, with its CAS,
  supersede, timezone, `Authorization`, `Sec-Fetch-Site` and delisted guards) commits. A
  gated `/v1/resolve` stores the review snapshot; a plan with no reviewable changes (an
  empty diff, or resolved by an ungated client so no snapshot) is
  `409 plan_not_reviewable`. If no mail can be sent: 503. Logs: `plan_commit_deferred`, `plan_mail_deduped` (also `replanNow`),
  `confirm_mail_provider_failed` and `confirm_action_undeliverable` (with `op`
  `commit`/`acceptPlan`), `resolve_review_snapshot_failed`.
- **Poll ops (O9.3).** `createMeetingPoll` always; `nudgeMeetingPoll` when at least one
  invitee hasn't responded; `cancelMeetingPoll` while the poll is `open` or
  `needs_attention`; `resolveMeetingPoll` (`book` and `bookBest`) after its status and slot
  checks; `updateMeetingPoll` when it adds or restores an invitee, drops one, changes the
  deadline, toggles the guest link, or changes the title or location (decision J: both
  reach every invitee's page, later poll mail and the booked invite). The whole body is
  then deferred. Only an edit whose every field is a no-op (the current title or location
  re-sent, the guest link already in that state, an already-dropped removal, an empty
  `addInvitees`) runs at once.
  Confirming re-runs every check, including `MEETING_POLL_ENABLED` and the mail cap, and
  refuses when: the poll was booked or cancelled meanwhile; its title, location or deadline
  changed since the request (`content_changed`); anyone it would email wasn't shown on the
  confirm page (`recipients_changed`; cancel exempt); or, for an edit that can book, the
  calendar invite would reach someone not shown. The confirm result page links the status
  page ("Open your poll status page") and the guest link ("Guest link to share", copyable).
- **`updateBookingPage` (O9.4).** Publishing edits; see §K "Configuring a page".
- **`bookMeetingTime`.** After the token and option-index checks (a bad or expired
  token is refused at once, not mailed), the whole body defers; the confirm page shows
  the title, attendees, slot and when the find's options expire. Confirming re-checks
  `MEETING_FIND_ENABLED`, the token (its 15-minute expiry included, so a late confirm
  books nothing) and the slot. See §U "The API".
- **`deleteAccount` (decision B).** After the flag, auth, scope, body and confirm-field
  checks, the call defers (summary: the account email). The confirm page reads
  "Permanently delete the Optical account <email>" and says it can't be undone. Confirming
  re-checks `SELF_SERVE_DELETE_ENABLED` and that the account is still active (else "This
  wasn't done"), then runs the offboard and sends the deletion mail.

**codemode-mcp vendored-spec drift.** Re-vendor codemode-mcp's `spec.json` after these
land, and teach its surface/docs that `202 awaiting_confirmation` means "not done, tell
the user to check their email":

- `commit` gains 202, `409 plan_not_reviewable` and 503.
- `acceptPlan` gains 202, 503 and the two 403s, and its 409 also covers
  `plan_not_reviewable`.
- The poll ops, `updateBookingPage` and `deleteAccount` gain 202 and 503.
- The render-snapshot `trigger` gains `"api"`; `replanNow`'s response is a typed object.
- The poll create, nudge and update ops gain `429 mail_cap_exceeded`.
- `replanNow`'s response gains optional `email_skipped` (`"duplicate"`,
  `"too_many_pending_actions"`, `"undeliverable"`; decision L). Teach the surface that
  `"duplicate"` means "nothing new was sent; check the earlier email for this plan".

### Untrusted fields and snapshot redaction (O9.6)

Response fields that can carry third-party text are tagged `x-optical-untrusted: true` in
`schema/openapi.json` (helper `worker/src/schema/untrusted.ts`; meaning in the spec's
`info.description`): booker name, email, note and location detail; poll invitee names and
emails, and `nudgeMeetingPoll`'s `nudged`; task titles and locations; dropped titles and
resolve warnings; render-snapshot titles, `trigger.inviteTitle` and warnings. Gateways
should fence them as data (codemode-mcp C9.1, not yet shipped).

`getLatestProposedPlan.render_snapshot` and `replanNow.model` replace the titles of
calendar events the user doesn't organise (and a foreign webhook trigger's
`inviteTitle`) with "Busy". Provenance is recorded at build time
(`ExternalEvent.organizedBySelf`, `TimelineEntry.origin`,
`trigger.inviteOrganizedBySelf`) and a missing value fails closed. The stored snapshot,
the user's email and the accept page keep the real titles. Snapshots persisted before
this change show every non-task, non-own title as "Busy" until they expire (72 h). Events
the user organises but others can retitle (booking events named `{booker_name}`,
`guestsCanModify`) keep their titles, marked untrusted rather than redacted.
`bin/regression-smoke.py`'s webhook leg asserts the redaction shape.

### Outbound mail cap (`OUTBOUND_MAIL_DAILY_CAP`, migration 0044)

Every production notification provider (Gmail / Graph, built in
`worker/src/index-providers.ts`) is wrapped by `withOutboundMailCap`
(`worker/src/mail/outbound-cap.ts`). The unit is third-party recipients per subject per UTC
day. Mail to the user's own address (replan emails, organiser notices, confirm emails) is
never counted.

- Unset or unparseable: 50. `"0"`: no third-party mail from user mailboxes at all (a kill
  switch, not "unlimited"). Negative values clamp to 0. Express "unlimited" as a large
  number.
- The slot is reserved atomically before the send and never refunded, so the cap can't be
  overshot. Each reservation prunes the subject's older days. `outbound_mail_counts` is
  owner-scoped; offboard deletes it.
- `createMeetingPoll`, `nudgeMeetingPoll` and `updateMeetingPoll` check the budget before
  any write and answer `429 mail_cap_exceeded`. A nudge racing a concurrent request can
  stop part-way.
- Every poll-link rotation reserves its budget first, all or nothing. A capped invitee
  keeps their old, working link: the cron nudge leaves the poll unstamped, the
  deadline-extended loop skips them, and a guest join doesn't create a link-less guest.
- Cancellation, booking notices and the booking-decline sweep send what they can and log
  the rest; a capped booker email in the decline sweep still lets the owner's heads-up go.
- Over the cap: `outbound_mail_capped {count, cap}`.
- `bin/poll-smoke.py` sends about 30 third-party mails a run, so with `D1_DATABASE_ID` set it
  deletes the organiser's `outbound_mail_counts` rows before it starts (smoke D1s only).
  Without it, a second run in one UTC day can fail EDIT-deadline with `429 mail_cap_exceeded`.
- Not capped: calendar-invite mail the provider sends (`sendUpdates`), and system mail
  (SMTP2GO).

Known gap: a guest-link holder rotating IPs can spend the organiser's daily budget through
guest joins, after which the organiser's own create and nudge get 429 until 00:00 UTC (no
link is killed).

### Provider rebind refusal (`REFUSE_PROVIDER_REBIND`)

With the var exactly `"true"`, `storeIdentityTokens` throws `ProviderRebindRefusedError`
before any write when the email's account has a stored `provider_subject` and the sign-in
carries a different subject, or comes from the other provider. A guarded
`ON CONFLICT … DO UPDATE … WHERE` serialises two racing first binds. The callback order
is: scope check, identity, membership, rebind check, store. So a non-member sees
"Invitation only" and learns nothing about whether an account exists.

On refusal the callback logs `auth_callback_rebind_refused {provider, mismatch}`, revokes
the fresh grant best-effort (`revokeUpstreamGrant`, `reason:"account_bound"`; it belongs to
the other upstream account, so the stored grant survives) and returns a 403 "Account
already linked" page. The page tells the person to use the account they signed in with
first, or to ask `INVITE_CONTACT`, and never names the provider. Nothing is written; sync
state and done colour are untouched. To release the account, an operator runs the admin
rebind below. Offboard is for someone who wants a new, empty account instead.

- Rows from before migration 0037 (NULL `provider_subject`) still bind on their next
  sign-in, even across providers.
- With the var off, nothing changes: the provider switch and same-provider rebind in §O
  still apply.
- Unconditional, flag or not: the "existing grant" revoke skip now requires the stored
  `provider_subject` to match (or be NULL), so a partial grant from a different account at
  the same IdP is revoked rather than skipped.

### Admin rebind

`POST /admin/identity-rebind {subject, force?}` (admin bearer with the `admin` scope, like
`/admin/offboard`; not in the v1 OpenAPI document). It isn't flag-gated, but use it only
where `REFUSE_PROVIDER_REBIND` is on. With the flag off nothing is refused, so there is
nothing to release, and a rebind still clears the anchor: the next sign-in by whoever holds
the address binds the account, which can hand it to a new holder of a reassigned address
and orphan a renamed owner. CLI:

```bash
read -rs OPTICAL_ADMIN_TOKEN; export OPTICAL_ADMIN_TOKEN
uv run bin/optical-admin.py rebind <email> --env <env> --yes [--force]
```

It clears the account's anchor (`identity_tokens.provider_subject` → NULL), so the next
sign-in as that address binds whichever IdP identity carries it and keeps all the
account's data. **Whoever signs in next as that address gets the account, so confirm who
that is first.** In the same D1 batch it resets the account's `calendar_sync` sync token
and push-channel columns, because the new identity's calendar isn't the one they describe,
and it ends the account's sessions the way offboard does: it revokes every `oauth_tokens`
row (bearer and refresh), deletes outstanding `oauth_codes` and deletes its
`pending_actions`. So every connected client (codemode-mcp connectors, `mint-token.py`
tokens) must re-authorise, and any outstanding confirm link (`/confirm/{id}`) is dead.
The batch also deletes the account's delegated-access pairs on both sides (`delegations`),
the pending actions it asked for under act-as (`pending_actions.actor_subject`) and its
`calendar_sync.credential_subject`; the next act-as rediscovers from the provider if the
sharing still stands (§T "Lifecycle").

The same batch also cuts these capabilities the previous holder was emailed or handed,
since they would otherwise act on or show the next holder's calendar:
- It deletes the account's **pending (uncommitted) plans**. Committed plans are history and
  stay.
- It **revokes the account's live calendar feed tokens** (`calendar_feed_tokens.revoked_at`),
  so every feed URL stops serving. The user must create their feeds again.
- **Emailed accept links and the organiser's poll `statusUrl` links die** by the identity
  anchor. Each carries a tag of the anchor it was minted under (`identityAnchorTag`: a
  keyed hash, `hashingKey`, of provider, provider subject and whether a credential is
  stored, so no IdP subject appears in an emailed URL), and a link is refused while the
  account is anchored to a different identity. The rebind clears the anchor and wipes the
  credential, which changes the tag even on a legacy row whose `provider_subject` was
  already NULL, and the next sign-in binds a new one. A dead
  accept link shows the invalid-link page or gets `401 invalid_token`; a dead status link
  gets 404. A provider switch kills them the same way (§O). This also covers plans resolved
  later, which an old accept link could otherwise reach through the superseded-plan flow.
  Caveat: accept links minted before this build carry no tag and keep working until they
  expire (72 h after deploy at most), so don't rebind within 72 h of deploying it ("Deploy
  notes" above). Every rebind kills accept and poll-status links, a pre-0037 account's
  (NULL `provider_subject`) included.

Polls and their invitees' response links survive (the links belong to the invitees), and so
does the **published booking page: the next holder inherits it** (a known limitation, a
product decision). The next sign-in also resets sync once more (§O, the anchoring sign-in).
**It wipes the stored refresh credential** (`identity_tokens.refresh_token_encrypted`
becomes zero-length, in the same CAS-guarded batch, so a 409 changes nothing). The account
is idle until the next sign-in: no Monday resolve, webhook replan, poll nudge or deadline
booking (polls stay open), booking-page slots and the poll invitee grid and save answer
`502 calendar_unavailable` (once a warm public read cache entry has expired: for up to
`PUBLIC_READ_CACHE_TTL_SECONDS`, 60 s, a warm entry can still serve the previous
calendar's slot times, §K "Public read cache and limits"; the claim's live re-check
still refuses), and
`/v1/resolve` and `/v1/replan-now` answer `409 identity_credential_missing`. Each skipped
job logs one `credential_missing_skip {path, reason}` line, never an address. An offboard
of an idle account still completes, skipping its calendar cleanup and upstream revoke. A
refresh racing the rebind can't write the credential back: the rotated write-back CASes on
the old ciphertext. The rebind also drops the cached provider access token; if that KV
delete fails, calendar calls can run on the cached token for up to 1 h. With
`UPSTREAM_REVOKE_ENABLED="true"` (trial only) it also revokes the grant at the IdP, after
the clear and the audit row: best-effort, a no-op for Microsoft, and a 409 revokes nothing.
`done_color_id` stays: a
cross-provider binder gets the usual switch reset (§O), and same-provider colour ids stay
valid. The subject resolves like offboard (trimmed, case-insensitive, an exact match wins).

| Response | Meaning |
|---|---|
| `200 {ok, subject, previous_provider, previous_provider_subject, login_email, forced}` | Anchor cleared. `previous_provider_subject` is null when the row was already unanchored (a repeat call clears nothing new but still resets sync and ends sessions again) |
| `400 validation_failed` | Missing, blank or non-string subject, or a non-JSON body |
| `401` / `403 forbidden_not_admin` / `403 insufficient_scope` | No live bearer; the bearer's subject isn't an active admin; the bearer lacks the `admin` scope. Nothing is resolved or written |
| `404 unknown_subject` | No such account, or it has no `identity_tokens` row |
| `409 ambiguous_subject` | Case-variant subjects; name the exact one |
| `409 subject_drifted {subject, login_email}` | The owner now signs in as `login_email` (it differs from the subject, ignoring case). Whoever is refused at the subject address is probably a new holder of a reassigned address, and a rebind would hand them the account. Nothing is written. Re-run with `--force` only once you've confirmed the person at the subject address is the owner. The CLI prints this hint |
| `409 concurrent_update` | A sign-in or offboard changed the row (provider, provider_subject or login_email) between the read and the clear. Nothing is written. Re-run to re-evaluate |

`forced` is true only when the row had drifted and `force` overrode the refusal. `force`
on a row that hasn't drifted is an ordinary rebind.

**A NULL `login_email` has no drift guard.** A row whose owner hasn't signed in since
migration 0046 has no recorded current address, so `list-users` shows `login_email` null
and the rebind can't tell a renamed owner from a new holder. Confirm the owner out of band
(not by email to the subject address, which a new holder may control) before rebinding.

- Audit: one `audit_log` row, action `identity_rebind` (or `identity_rebind_forced` for a
  forced drift clear), table `identity_tokens`, source `admin`, actor = the admin's
  subject. A refusal writes none.
- Log lines, PII-free (no subject, email or provider_subject):
  `identity_rebind_cleared {provider, had_anchor, forced}` (warn) on success,
  `identity_rebind_drift_refused {provider}` (warn) on a drift refusal, and
  `identity_rebind_cache_drop_failed {provider}` (warn) when the KV delete of the cached
  access token fails. The rebind still answers 200 (the drop runs after the anchor clear
  and the audit row), and the cached token expires on its own within 1 h.
- Upstream revoke (flag on): `identity_rebind_revoke_failed {provider}` /
  `identity_rebind_revoke_skipped {provider}` (no token, subject or email; the rebind still
  answers 200). `identity_rebind_revoke_raced {provider}` (Google only) is logged after a
  revoke that went through when the account holds a credential again: a sign-in stored one
  between the wipe and the revoke, and Google's revoke ends the whole user-to-client
  grant, so that sign-in's next refresh will fail. Ask the user to sign in again.
  `identity_rebind_revoke_race_check_failed {provider}` means that post-revoke check's D1
  read failed; the rebind still answers 200 and the cache is still dropped.
- `credential_missing_skip {path, reason, polls?|pollId?}` (warn), one per skipped job
  while the account is idle. Paths: `monday_resolve`, `webhook_replan`, `poll_sweep`
  (`polls` for the per-subject pre-check, `pollId` for a rebind mid-sweep), `resolve`,
  `replan_now`, `offboard`.
- A token refresh in flight across the rebind caches nothing and writes nothing back. It
  fails with `identity_credential_missing` while the credential is wiped, or with
  `identity_changed_during_refresh` (Diagnostics) if the next holder has signed in by then.

#### Smoke (`bin/identity-smoke.py`)

`bin/identity-smoke.py` (smoke-runner `identity-smoke`, `default`/`microsoft`,
interactive) runs the rebind on a smoke env with two accounts. A is the admin: its
`A_*` bearer carries the `admin` scope, as for multiuser-smoke M7. B is a non-admin test
account (one of the gmail test accounts), which gets rebound. Never use your own account or
the admin as B. The harness refuses B = A, and the rebind revokes every token B holds,
dev MCP connectors included. Each step is checked in D1:

- **I1** (read-only; `--dry-run` stops here): both whoamis. A is an active admin and B
  isn't. B's row has a `provider_subject`, a stored refresh credential (an earlier rebind
  that wasn't followed by a re-mint fails here) and a `login_email` equal to its subject (a
  renamed account would get 409). It reads the deployment's vars (`CLOUDFLARE_API_TOKEN`;
  under `SMOKE_TARGET=local` the launcher's `/__local/vars`, no token):
  `CALENDAR_RAW_TOKEN_ENABLED` must be on. The provider's mail-read flag
  (`GOOGLE_GMAIL_READ_SCOPE_ENABLED` / `MICROSOFT_MAIL_READ_SCOPE_ENABLED`) decides whether
  the accept-link checks run, and `BOOKING_PAGE_ENABLED` whether the booking-page checks
  run. With either off the rest of the ladder still runs (a Google run where
  `GOOGLE_GMAIL_READ_SCOPE_ENABLED` is off has no Gmail read).
- **I2** seeds B with a done marker task, a push channel, a `pending_actions` row, an
  `oauth_codes` row, a pending `proposed_plans` row (a long-past week) and a live
  `calendar_feed_tokens` row (a token hash with no preimage). It also seeds a `delegations`
  row with B as the principal of a fake `id-smoke-del-…@example.invalid` delegate, and a
  `pending_actions` row and a feed owned by A with B as the actor (the 0050/0051 actor
  columns). With mail read on, as B it adds a pending `[id-smoke] accept-link probe` task, calls
  `replan-now?force=true` (it must answer `email_sent: true`), reads the plan's accept
  link from B's own Sent mail and opens it (200). It never submits the link. With
  `BOOKING_PAGE_ENABLED` on it publishes B's booking page under a run-unique
  `id-smoke-<hex>` slug, keeping B's own page row to put back at cleanup. The probe task
  needs room in B's current week, so run it Mon–Thu, as for regression-smoke L6/L7.
- **I3** checks the refusals. A missing or blank subject and a non-JSON body get 400, an
  unknown subject gets 404, and B's own bearer gets 403 `forbidden_not_admin` (aimed at an
  unknown subject). With `login_email` set to another address in D1, the rebind gets 409
  `subject_drifted` and writes nothing. `login_email` is then restored, guarded on the
  drift value.
- **I4** rebinds B, sending the subject padded and upper-cased, and checks the 200 body
  names the stored subject and the old anchor.
- **I5** checks the anchor is cleared, the refresh credential is wiped (length 0; the row
  stays) and the six `calendar_sync` sync and channel columns and `credential_subject` are
  NULL (the row stays). Every pre-rebind B token is revoked, and no other subject's
  token carries the same `revoked_at`. B's codes, pending actions and pending plans are
  gone and B has no live feed left (the feed rows stay, revoked). Every `delegations` row
  naming B is gone, and so are the pending action and live feed naming B as actor, while
  A's other pending actions and live feeds are unchanged. There is exactly one new
  `identity_rebind` audit row with actor A, and B's data is kept (users row, templates,
  config, booking page row, marker). B's old bearer gets `401 revoked_token` and its
  refresh token `400 invalid_grant` "revoked". A still works. With mail read on, the emailed accept
  link is dead: its page answers 400 and its form POST (no `Authorization`, same-origin)
  `401 invalid_token`. With `BOOKING_PAGE_ENABLED` on, `GET /book/<slug>` still answers
  200 (the page stays published) and one `GET /book/<slug>/slots` answers
  `502 calendar_unavailable`: the account is idle until the next sign-in.
- **I6** sets B's `login_email` to NULL (guarded on the I1 value), then runs
  `bin/mu-smoke-login.py B` for you: sign in as B in the browser that opens
  (under `SMOKE_TARGET=local` it runs `--local`: the fake IdP signs B in headlessly).
  It then checks `provider_subject` is back to the pre-rebind value (the same IdP identity)
  and has the provider's shape (Google digits, Microsoft `tid:oid` GUIDs), a refresh
  credential is stored again (length > 0), the provider is unchanged, the sign-in wrote
  `login_email` back as B's address, exactly one push channel is re-armed with a
  `channel_callback_url`, the data is kept and B can read its marker task.
- **I7** reads the booking page's slots once more: 200 with a slots list. With
  `BOOKING_PAGE_ENABLED` off, I7 reports SKIP, never PASS.
- **I8** reports the accept-link checks: PASS when I2 and I5 ran them, SKIP naming the
  mail-read flag when it's off (`TOTAL pass=7 skipped=1 of 8`), never PASS.

Same-identity caveat: the accept link isn't re-checked after I6. Its anchor tag is the
provider, `provider_subject` and whether a credential is stored, so the same IdP identity
signing in again makes the old tag hold again (by design: only another identity or a
provider switch kills a link for good). The rebind deleted the plan the link named, so
the link can't commit anything that existed before the rebind.

Cleanup always runs. It restores `login_email` if the drift step or I6 left it changed,
deletes the seeded rows, the replan's plan if the rebind never ran, and the marker and
probe tasks, puts B's booking-page row back as it was (or deletes it), and re-subscribes
B's push channel with the new bearer (`subscribed` must be true). One D1 read then must
find none of the seeds left. Any cleanup problem is printed and makes the exit code 1.
The seeded rows expire an hour after they're written, so a
killed run doesn't hold one of B's pending-action slots for ever, and
`bin/reset-smoke-env.py` run with B's tokens sweeps a leftover `[id-smoke]` marker. The
old Google channel or Graph subscription isn't stopped; it
expires on its own (§O). The B tokens in your shell are revoked by the run, so re-mint B
afterwards. The tokens B gets in its mid-run browser sign-in stay inside the harness and never
reach the smoke runner, so the runner marks B dead and offers its sign-in when the queue
drains (or press `m` on B's identity row; Auth model, "Signing in from inside the runner").
The smoke runner queues identity-smoke after every other run that uses B, and classifies the summary it writes
to `--summary-file` (the runner sets `SMOKE_SUMMARY_PATH`). It doesn't need
`REFUSE_PROVIDER_REBIND`: every step holds with the flag off, as on dev. The "Account
already linked" refusal itself needs a second IdP identity at the same address, so it
isn't covered.

```bash
eval "$(bin/mu-smoke-login.py A B --url <dev url> --email-a <admin> --email-b <test account>)"
op run --env-file=.env -- uv run bin/identity-smoke.py --dry-run
op run --env-file=.env -- uv run bin/identity-smoke.py 2>&1 | tee /tmp/identity-smoke.out
```

Don't redirect the live run to a file alone: I6 prints the sign-in prompt and waits for
the browser. `--provider microsoft` runs the same steps with a Microsoft cast.

Locally (no sign-in, no `op`, no `CLOUDFLARE_API_TOKEN`; "Local target" in the smoke
section), both providers, unchanged assertions, all eight steps (the smoke env
blocks turn the mail-read flag and the booking page on, so I7 and I8 run rather than
SKIP). Each local job mints its own A and B and I6 re-mints B headlessly, so there is
nothing to re-mint afterwards. It doesn't need `REFUSE_PROVIDER_REBIND` locally either:

```bash
uv run bin/local-smoke.py --provider both "identity-smoke.py --provider {provider}"
```

### Scope check valve (`REQUIRE_EXACT_PROVIDER_SCOPES`)

The partial-consent check (`worker/src/auth/scope-check.ts`) runs in every env. If a real
consent that ticked every box is still refused, the IdP's echo differs from what the check
expects.

1. Set `DEBUG_LOG="true"` in that env and retry. The callback logs
   `dbg_auth_callback_granted_scopes {provider, scope}` with the raw scope string the IdP
   returned. It never logs tokens or emails.
2. To unblock sign-in until the fix ships, set `REQUIRE_EXACT_PROVIDER_SCOPES="false"` and
   redeploy. Partial grants are then stored. Each one logs
   `auth_callback_scopes_relaxed {provider, missing}`, and nothing is revoked. Calls that
   need a missing scope then fail at the provider.
3. Remove the override once fixed.

**Before deploying the scope check to prod, verify it on dev and on the Microsoft env.**
Apply migrations and deploy both, then run `bin/mint-token.py` once per provider (Google
on dev, `--provider microsoft` on the Microsoft env). Both must mint a token and neither
may show "Permissions needed". Only then deploy prod.

### Single-use refresh rotation (`oauth_refresh_refused`)

A `refresh_token` grant on `POST /oauth/token` rotates the pair: the presented refresh
token and its paired access token are revoked and a new pair is issued. Rotation is
single-use. After the checks (unknown, revoked, client, expiry, membership, role
re-narrowing), one conditional write is the serialization point:

```sql
UPDATE oauth_tokens SET revoked_at = ? WHERE hashed_token = ? AND revoked_at IS NULL
```

Only the request that changes that row mints a new pair. When a client sends the same
refresh token several times at once, exactly one request gets `200`. Every other one gets
`400 {"error":"invalid_grant","error_description":"revoked"}`, the same body a sequential
reuse gets, and writes nothing. The authorization-code grant already uses the same idiom
on `oauth_codes.used_at`. Before this conditional write was added, every request that read
the row before the first rotation landed minted its own 90-day chain, so a 13-wide burst
could leave several live chains, most of them orphaned.

Every `400` of the refresh grant logs one line, `oauth_refresh_refused {reason, client_id}`:

| `reason` | When | Response body |
|---|---|---|
| `missing_params` | No `refresh_token` or no `client_id` in the form | `{"error":"invalid_request"}` |
| `unknown_token` | No `oauth_tokens` row for the presented token | `{"error":"invalid_grant"}` |
| `not_refresh_token` | An access token was presented | `{"error":"invalid_grant","error_description":"not a refresh token"}` |
| `revoked` | The token was already rotated or revoked | `{"error":"invalid_grant","error_description":"revoked"}` |
| `client_mismatch` | The token belongs to a different client | `{"error":"invalid_grant"}` |
| `expired` | Past the 90-day refresh TTL | `{"error":"invalid_grant","error_description":"expired"}` |
| `not_member` | Allow-list set and the subject is delisted; the presented chain is revoked (Plan 4 cutover §1) | `{"error":"invalid_grant","error_description":"not a member"}` |
| `lost_race` | The token was rotated or revoked between this request's read and its rotation (a concurrent refresh, `/oauth/revoke`, `not_member` refusal or account delete) | `{"error":"invalid_grant","error_description":"revoked"}` |

The payload is exactly `{reason, client_id}`. It never carries the token, its hash, the
subject or an email. `client_id` is the value the caller **presented** (for
`client_mismatch`, not the token's owner), truncated to 64 characters, and the empty string
when absent. It isn't validated on `missing_params` or `unknown_token`, but a public client
id is not a secret, and it is what tells a client's own burst apart from a stranger
probing. A non-form request and the authorization-code grant's `400`s are not refresh
refusals and are not logged.

A burst of `lost_race` lines with one `client_id` is a client that refreshes without
single-flight: several in-flight requests each noticed the access token was stale. Fix the
client, then re-mint its tokens (Diagnostics).

Two things are deliberately absent:

- **No reuse grace window.** Accepting a just-rotated token for a few seconds would reopen
  this race (each presenter in the window forks a chain) and is a theft window. Handing a
  late presenter the same new pair is impossible: `oauth_tokens` stores only hashes.
- **No family revocation on reuse.** OAuth 2.1 reuse detection would treat a client's
  legitimate burst as theft and revoke the winner's fresh chain too, logging the user out
  over a client bug. It would also need a migration (`oauth_tokens` has no family id;
  `refresh_of` points only at the paired access token).

The winner revokes the paired access token in the same D1 batch (one transaction) as the
new pair's inserts. If issuance fails after the conditional write has won, the presented
refresh is spent and nothing was issued, but the old access token stays live until its
1-hour TTL; the client must re-mint. The old unconditional rotation spent the refresh the
same way.

**Deploy-order gate.** Before deploying this to any env, confirm the codemode-mcp
single-flight refresh fix is live on every codemode-mcp deployment that talks to that
env. Before this change, a connector that bursts refreshes kept working because several
of its parallel requests won. With it, exactly one wins and the rest get
`invalid_grant`; a connector that keeps the old token, or treats any `invalid_grant` as a
dead grant, ends up without a working refresh token and stops working until it is
re-authorised. Merging is not gated; `wrangler deploy` is.
The `bin/` harnesses refresh sequentially on one client and are unaffected.

## T. Delegated access

An assistant (the **delegate**, API word *actor*) signs in to Optical with
their own Google or Microsoft account and runs the week of one or more
executives (each a **principal**, API word *owner*) whose calendars they can
already edit through the provider's own sharing: Google "Make changes to
events" or "Make changes and see event details"; Outlook delegate access
with editor rights. The assistant also uses Optical for themselves. Design,
decisions 1–38 and spike results: internal design notes.

**The provider's sharing is the delegation** (decision 1). Optical has no
create, approve, revoke or withdraw operation. A pair exists while the
provider says the assistant may write the executive's calendar. To end it,
the executive stops sharing the calendar in Google Calendar or Outlook, or
the assistant removes it from their own calendar list. Optical notices, stops
acting and tells both sides by mail. There is no Optical-side override in
either direction, so the two systems can never disagree about who may edit
the calendar.

### Flags, migrations and deploy order

| Var | Default | Effect |
|---|---|---|
| `DELEGATION_ENABLED` | off | Exactly `"true"` turns the feature on, **and only with a non-empty `MEMBERSHIP_ALLOWLIST`**: without one the feature is off whatever the flag says (below). Off is the kill switch (below). `"true"` in the delegation smoke's deployments (listed below the table), `"false"` in every other env block; the trial is pinned off for good by `test/config/delegation-flag.test.ts` (decision 17). |
| `DELEGATION_POLL_MINUTES` | `"15"` | Poll-mode cadence for a principal whose push subscription the provider refused. Unset or not a whole number → 15; `1`–`4` clamp up to 5 (the `*/5` trigger period); `"0"` turns poll mode off (a kill switch, not "poll continuously"). Read only with the flag on. A var in every env block. |

The delegation smoke runs on dev.

Microsoft delegates also need `MS_PROVIDER_ENABLED="true"`; without it a
Microsoft pair answers `409 provider_unsupported`, on the fast path too.

**Delegation needs an allow-list.** `delegationEnabled` is true only when
`DELEGATION_ENABLED="true"` **and** `MEMBERSHIP_ALLOWLIST` has at least one
entry; otherwise the whole feature is off, exactly as with the flag off (the
kill switch below: act-as is `403 feature_disabled`, no delegation scopes are
requested). The reason: bootstrapping a pair creates an active `users` row for
the principal, and with no allow-list an active `users` row *is* membership,
so delegation would let any member mint a new member by naming an address
they can write. `test/config/delegation-flag.test.ts` pins that every env
block with the flag `"true"` sets a non-empty allow-list. Dev and trial
have one. Prod has none today (Cloudflare Access gates prod's connections;
accepted for now, to be tightened later), so prod cannot enable delegation
until an allow-list is added.

Five migrations. 0048–0051 are **load-bearing in every env, flag on or
off**; 0052 adds indexes only. Apply them before deploying (`bin/deploy.sh`
does this for prod):

- **0048** `delegations` (the pair table). With the flag on, `requireBearer`
  folds a read of it into its per-request `users` query, so an unmigrated D1
  fails every bearer call. Flag on or off, every sign-in's provider-switch
  step deletes the other provider's rows from it, so **every sign-in fails**
  without it. Every offboard (admin, `deleteAccount`, retention) and the
  admin rebind delete from it too.
- **0049** `calendar_sync.credential_subject` (who armed the channel and
  owns the sync token; NULL = the owner). Every `getCalendarSync` caller
  selects it: every Google push and Graph notification lookup, resolve's and
  the webhook replan's sync-token read, offboard, renewal, sign-in subscribe,
  `subscribeWebhook` and `/admin/stop-channel`.
- **0050** `pending_actions.actor_subject` (who asked for a gated op; NULL =
  the owner). The deferral, `/confirm` and the pending-action caps read it,
  and offboard deletes by it.
- **0051** `calendar_feed_tokens.actor_subject` (the delegate who issued a
  feed's secret; NULL = the owner). Feed create, regenerate and every feed
  fetch read or write it; offboard deletes by it.
- **0052** indexes: `pending_actions(actor_subject, expires_at)` for the
  pending-action caps and offboard, and `identity_tokens(lower(trim(login_email)))`
  for act-as's address match. Nothing fails without it; those reads scan.

```bash
op run --env-file=../.env -- npx wrangler d1 migrations apply DB --env <env> --remote
op run --env-file=../.env -- npx wrangler deploy --env <env>
```

Ship order: migrations everywhere, then deploy everywhere with the flag
**off** (prod and trial stay off), then flip a smoke deployment on and run
the smoke ladder (§"Smoke"). Turning it on for prod is the operator's call. Don't
rebind anyone within 72 h of the deploy (accept-link anchor rule, §S "Admin
rebind").

With the flag on, sign-in requests extra provider scopes (§"Scopes"), so
existing users re-consent once (re-mint, or sign in again) before they can
act for anyone; until then act-as answers `403 reconsent_required` and the
listing says `reconsent_required: true`.

### The API contract

**Request header** `Optical-On-Behalf-Of: <owner address>` on every `/v1`
operation (an ordinary OpenAPI `in: header` parameter; codemode-mcp passes
it as `ctx.headers`). The owner is matched case-insensitively and trimmed.

- An account that can act for nobody (no `delegations` row as delegate):
  the header is optional. Absent, or naming the caller's own subject or
  current sign-in address, means the caller's own calendar, in every
  deployment, flag on or off.
- **A delegate must name the owner on every call** (decision 25), their own
  address included. Once the caller has any row as delegate (any status), a
  call without the header is `400 owner_required` with
  `can_act_for: [<own address>, <each active owner's current address>…]`
  (own address first, then sorted). There is no silent default for anyone
  with two calendars to choose from. The rule flips at the caller's first
  bootstrap, and is never applied with the flag off.
- Naming anyone else: the flag off → `403 feature_disabled` before any
  delegations read. Flag on → the pair is looked up and, if needed,
  discovered live (§"Discovery").

**Response header.** Every act-as response carries
`Optical-Acting-For: <owner>` (the header value, normalised), so a
transcript shows whose calendar each call touched. A self call carries none.

**What the owner gets.** The handler runs exactly as if the owner had made
the call (`ownerSubject` = the principal; `actorSubject` = the caller). Every
non-GET act-as request writes `audit_log(subject = principal, actor =
delegate, action = 'acted_for', table_name = <operationId>, source = 'api')`
before the handler runs. Reads aren't audited (decision 15). Acting bumps
the principal's `users.last_seen` too (throttled like the actor's), so
retention never sweeps a principal whose assistant runs their week.

**Ops that refuse act-as** (decision 21). `whoami` and `listActAs` describe
the caller: a header naming anyone else is `400 invalid_header`.
`deleteAccount` and `getCalendarAccessToken` act on the caller's own account
or credential only: `403 act_as_not_allowed`. All four answer the same with
the flag on or off, are exempt from `owner_required`, and treat an absent
or own-address header as self. Everything else accepts the header: tasks,
templates, projects, resolve, commit, `acceptPlan`'s bearer branch,
`replanNow`, plans, schedule, polls, the booking page (publishing included),
calendar feeds, timezone, contexts, weights, business hours, meeting policy
and `subscribeWebhook`.

**`whoami`** gains `act_as: {can_act_for: [{owner, status}], acting_for_me:
[{actor, status}]}`, present only with the flag on (no provider call).

**`listActAs`** (`GET /v1/act-as`, the only delegation op; self only; flag
off → `403 feature_disabled`):

```json
{"can_act_for": [{"owner": "exec@example.com", "status": "active", "provider": "google",
   "access_role": "writer", "mail_route": "owner", "verified_at": "…",
   "transport": "own|delegated|none", "reconsent_required": false}],
 "acting_for_me": [{"actor": "assistant@example.com", "status": "active", "since": "…"}]}
```

`owner` and `actor` are the counterpart's current address
(`ownerNotificationEmail`), tagged `x-optical-untrusted`. `mail_route` is
`owner` (mail goes out as the owner), `actor` (from the caller's own
mailbox) or `null` (not yet probed). D1 and the log lines keep the internal
names: `delegations.mail_route` stores `'principal'` / `'delegate'`, mapped
to `owner` / `actor` in the response only (decision 24). It is a GET with
side effects, deliberately: it first refreshes the caller's existing rows
from their own calendar list (best effort; `act_as_listing_refresh_failed
{error}` on failure) and re-probes the Google mail route of each active row
(§"Mail"). It never creates a row, a user or a notice (decision 31). A
header naming the caller is accepted; anyone else is `400 invalid_header`.
Errors: 401, `403 no_subject`, `403 feature_disabled`, `400 invalid_header`.

### Statuses and error codes

A row is `active` or `access_lost`; nothing else. `access_lost` is inert (no
act-as, no transport, no channel) and kept so the listing can say why.

| Answer | When |
|---|---|
| `400 owner_required {can_act_for}` | Flag on, the caller has a row as delegate, no header. |
| `400 invalid_header` | `whoami` / `listActAs` with a header naming anyone else (flag on or off). |
| `403 act_as_not_allowed` | `deleteAccount` / `getCalendarAccessToken` with a header naming anyone else (flag on or off). |
| `403 feature_disabled` | Flag off: a header naming anyone else, or `listActAs`. |
| `403 not_authorised_for_owner` | No sharing (not found, or not writable); a renamed principal's old address (decision 32, even on an active row); an ambiguous or unconfirmed address, an identity mismatch, the caller's own calendar named in another form, a resource or group calendar id. The log line `verify_access_failed {reason}` says which, with no address. |
| `403 act_as_unavailable {status: "access_lost"}` | The pair is `access_lost` and one live re-verify still fails. Also an `active` row last verified more than 26 h ago whose live re-verify now fails (SR-50: the row flips to `access_lost` on that request). |
| `403 act_as_unavailable {status: "member_inactive"}` | Either party is deactivated, or (allow-list set) not a member. Checked live on every request. |
| `403 owner_not_member` | Bootstrap refused: allow-list set and the principal isn't on it, or the principal's `users` row is deactivated (decision 29: an offboarded principal is never re-enrolled by discovery). |
| `403 reconsent_required` | The caller's stored grant lacks the delegation scopes. Re-mint or sign in again. |
| `403 private_access_required` | `updateCalendarFeed` with `reveal_regexes` in the body (any value, `[]` included) by a delegate without private-event access. Nothing in the body is applied; a label-only edit is allowed. |
| `409 provider_mismatch` | The principal holds a grant on the other provider (one account, one provider). |
| `409 provider_unsupported` | A Microsoft pair while `MS_PROVIDER_ENABLED` is off. |
| `409 identity_credential_missing` | The caller holds no credential of their own (e.g. after an admin rebind), or the provider rejected their stored grant (`invalid_grant`; Microsoft also `interaction_required`): it was wiped, sign in again (SR-50). Under act-as also when the caller's own pair can't carry the work (no longer `active`, or the caller's credential unusable): another delegate's credential is never used instead (SR-51). On `getCalendarAccessToken`: the caller's calendar is reached only through an assistant (a delegate's token is never handed out). |
| `403 insufficient_scope {required: "scheduler:write"}` | Any non-GET op but `findMeetingTime` with a `scheduler:read`-only bearer, checked before act-as resolution (§"Auth model", "Scope enforcement"). |
| `503 act_as_verify_failed` | The live provider check failed (5xx, network), or the caller's token refresh failed for a reason other than a rejected grant (the IdP's 5xx; logged `delegation_verify_token_failed {error}`, the error name only: a steady stream of it means a permanent fault, e.g. `invalid_client` after a secret rotation). Nothing is flipped or wiped. The throttle was released: retry. |
| `409 delegation_access_lost` | A calendar call under a delegated route got a provider 403/404, and the delegate's live re-verify confirmed the access is gone (the row is now `access_lost`, and the channel that delegate armed on the owner's calendar is released). Still writable or unverifiable → the original response is returned unchanged. |
| `429 too_many_pending_actions` | Agent-confirm: 20 live pending actions, counted on the **actor** across all principals. |

Not yet mapped: a poll booking (`resolveMeetingPoll`, deadline auto-book)
that hits an access denial answers `502 calendar_unavailable` with no
re-verify (§"Known v1 limitations").

### Discovery and verification

All provider reads use the **delegate's own** credential. The provider
reads live in `providers/google-delegation-provider.ts` and
`providers/microsoft-delegation-provider.ts`, built by the factory
(`delegationProviderFor`), and provider-dependent policy (anchored
principals, the done-category seed, whether a mail-route probe sends real
mail) is read from `providers/provider-traits.ts`;
`test/providers/provider-boundary.test.ts` fails if core code calls a
provider API, imports a concrete provider or branches on a provider's name.

- **Explicit enrolment only** (decision 31). A pair is created only by a
  request whose header names an address with no row for this caller
  (`discoverPair`). The calendar list is never a source of new pairs: a
  calendar shared with an assistant for some other reason enrols nobody
  and mails nobody.
- **Targeted verify.** Google: `calendarList.get` on the address (reads
  first; `calendarList.insert` only if it is missing from the delegate's
  list, removed again if it then proves not writable) → `accessRole` in
  `writer`, `owner` or `writerWithoutPrivateAccess` (decision 16).
  Microsoft: `GET /users/{address}?$select=id,mail,userPrincipalName`
  (fallback `mail eq` filter; two matches, a guest `#EXT#` or the caller
  themself are refused), then `GET /users/{oid}/calendar` → `canEdit`
  required and gives `write`; the stored role is then settled from the
  principal's side (§"Private events"), so `canViewPrivateItems` is no
  longer read. The principal's primary calendar only; the caller's own calendar and resource
  and group calendar ids are refused. Throttled to one
  live verify per pair per 60 s (KV `act_as_verify:*`), so a flapping agent
  can't turn the header into a provider-request amplifier.
- **Freshness** (SR-50; `delegations/verified-recently.ts`). The act-as fast
  path and `discoverPair`'s "existing" shortcut answer from an `active` row
  with no provider call only while its `verified_at` is within 26 h
  (`VERIFIED_MAX_AGE_MS`). The daily pass re-stamps every row, so a healthy
  pair never leaves the fast path while the cron runs; one missed pass costs
  each active pair one live verify per 26 h. An older row goes to the live
  verify above, with the actor's own token: writable → the row is
  refreshed and served; not found or not writable → the row flips
  `access_lost` on that request (both notices) and the answer is `403
  act_as_unavailable {access_lost}`; writable for another calendar
  (`target_mismatch`) → flips with no notices. Only a stale row named by its
  own address flips; anything else keeps the plain refusal. A stale row
  inside the 60 s throttle is served from the row (`verify_access_throttled
  {served: true}`), so a burst gets no spurious refusal while one verify is
  in flight; once that verify has ended in a refusal, the throttle stamp is
  marked `refused:` and the row is no longer served for the rest of the
  window. If the live verify finds the actor's grant rejected (and just
  wiped, below) the answer is `409 identity_credential_missing`.
- **A rejected grant is wiped at once** (SR-50; `auth/identity-store.ts`
  `getAccessToken`). When the identity provider refuses a refresh token for
  good (`RefreshGrantRejectedError`: Google `invalid_grant`; Microsoft
  `invalid_grant` or `interaction_required`), the stored refresh token is
  replaced with a zero-length blob, exactly as an admin rebind does, but
  `provider_subject` is kept so the same person's next sign-in binds
  normally. The update is guarded by the ciphertext just read, so a sign-in
  or Microsoft rotation that replaced the token meanwhile is never wiped
  (`wiped: false`). The KV access-token cache is dropped and
  `identity_grant_rejected {provider, code, wiped}` is logged. From then on
  the account is in the known "wiped credential" state: act-as and their own
  resolve answer `409 identity_credential_missing`, crons log
  `credential_missing_skip`, and the background transport skips them as a
  delegate. A plain refresh failure (5xx, network) wipes nothing.
- **Bootstrap** (one D1 batch): `upsertUser(principal)` for a principal who
  never signed in (member, active, `last_seen` NULL; Google seeds `home_tz`
  from the calendar's `timeZone` on a new row only; Microsoft seeds
  `done_color_id = "Optical Done"` and leaves `home_tz` NULL), the row
  `active`, audit `act_as_discovered`. Then the discovery notice to the
  principal, then the post-bootstrap hook arms a push channel on the
  principal's calendar with the delegate's credential (§"Push channels").
  An existing `users` row is never changed or reactivated. The principal
  gets **no** `identity_tokens` row (it would be bindable by anyone
  presenting the address).
- **Which account an address names** (decision 30). A subject → that
  account. Otherwise the one account whose current `login_email` is that
  address (a renamed principal): the row is `(owner_subject = S,
  calendar_target = X)`. Two claimants, an address that is both a subject
  and another account's sign-in address, or this caller already holding a
  row for X under another subject → `ambiguous_account`. A stale claimant
  (no provider subject or no live credential, e.g. after a rebind) →
  `unconfirmed_account`, before any provider call. A principal on the
  pre-0037 path with a grant but a NULL `provider_subject` is refused (fail
  closed). For a principal holding a grant, their own provider must confirm
  the address and stored provider subject before anything is written
  (`identity_mismatch` otherwise).
- **Old address** (decision 32, Google; decision 36, Microsoft). A header
  naming a renamed principal's old address (a subject whose stored
  `login_email` is set and differs) is refused in every row state, with no
  provider call, nothing written and no audit: use the current address
  `listActAs` shows. On Microsoft the anchor decides: mailbox and UPN of one
  anchored person are one identity, and an address is old only when the
  directory says it no longer names the anchored `tid:oid`. Delegated Graph
  calls go to `/users/{oid}`, so a stale address only ever reaches the same
  person. A real mailbox rename is caught at the next daily re-verify (a
  silent flip to `access_lost`, ≤ 24 h).
- **Re-adding someone after offboard** (decision 34) is how the system works,
  not a gap: once the deactivated `users` row is purged
  (`DELETED_ACCOUNT_RETENTION_DAYS`), the address names nobody Optical knows,
  and the explicit flow bootstraps them again with a fresh notice.
- **Listing refresh** (`listActAs`, and once per delegate sign-in under
  `waitUntil`, never on a refused sign-in) **updates existing rows only**:
  Google `calendarList.list(minAccessRole=writer, showHidden)`, Microsoft
  `GET /me/calendars` with `canEdit`. A listed row is refreshed (role,
  `verified_at`; an `access_lost` row is reactivated and audited
  `act_as_reactivated`, a Microsoft one only when a verify reads the same
  calendar target); an active row missing
  from the list is re-verified individually (no insert) before it flips. A
  row naming the caller's own address is never touched. A caller with no
  rows costs no provider call. Rows on a renamed principal's old address
  are skipped (`delegation_listing_skip {reason: renamed_account}`) and
  never reactivated; an access-lost row whose re-verify reads a different
  calendar target stays lost.
- **Operational signal.** A provider 403/404 under a delegated route
  (`CalendarAccessDeniedError`) never flips a row on its own: it can be
  event-level (a private item, a meeting someone else organises). The
  provider factory stamps the error with the pair it was built for, and
  every path (the `/v1` middleware and resolve, the Monday cron, the resolve
  coordinator, the booking-decline sweep, the push-channel path) hands it to
  one handler (`handleDelegatedDenial`, `delegations/access-denied.ts`). It
  re-verifies exactly that pair, even if the route has moved since, once,
  live, without inserting the calendar back. Only a reading that says the
  access is gone marks the row `access_lost`, and then the push channel that
  delegate armed on the principal's calendar is stopped with the delegate's
  credential and forgotten. A writable reading for a *different* calendar
  target is `target_mismatch`: lost, but no notices. An error with no stamp
  (an own route), or the flag off, changes nothing.
- **Daily maintenance** (inside the 04:00 fan-out, flag on only): every row
  is re-verified with the delegate's own token (no insert, Microsoft against
  its anchor); old-address rows go `access_lost {renamed_account}` with no
  provider call; a lost pair's channel is released; each active row's mail
  route is re-probed (§"Mail"). A delegate who can't prove access is handled
  under §"Lifecycle" (`credential_unverifiable`). Nothing is ever deleted and
  nobody is offboarded (decision 12).

**Notices** (plain text, no links, `delegations/notices.ts`):

| Kind | To | When |
|---|---|---|
| `discovered` | principal | Bootstrap (once per pair): who can now act, what it covers, and that un-sharing the calendar ends it. |
| `access_lost` | principal and delegate | The row flips `active → access_lost` on a confirmed loss. Not for `renamed_account`, `target_mismatch` or `credential_unverifiable` flips (silent). |
| `delegate_offboarded` | each principal | The delegate is offboarded (flag on). |
| `provider_mismatch` | delegate | The principal signs in with the other provider and the pair is deleted. |

Sender order: the recipient's own mailbox when they hold a grant (self-mail,
uncapped); else the system mailer (`SYSTEM_MAIL_ENABLED`); else, for
principal notices only, the delegate's credential To the principal with the
footer (uncapped: the principal's addresses are self on that route); else
undelivered. A notice never fails the discovery that caused it. A
never-signed-in Microsoft principal's mail (notices, Monday mail, accept
links) goes to the mailbox address of their anchored row, since their
`subject` may be the UPN.

**Sign-in notice** (invariant 9, decision 1; `delegations/sign-in-refresh.ts`).
With the flag on, every successful sign-in of a principal with at least one
`active` pair sends them one plain-text mail, "Who can act for you in
Optical", listing each active delegate's current address (oldest pair
first), what they can do, and that un-sharing the calendar ends it. No link.
It goes To the principal's own current address from their own mailbox
(their own grant only, never the credential route, so never through a
delegate; self-addressed, so `OUTBOUND_MAIL_DAILY_CAP` never counts it, even
at "0"), else by system mail, else nowhere. Nothing for a principal with no
`active` pair or a delegate-only account. It runs after the listing refresh,
off the redirect's critical path, and never fails the sign-in. Every sign-in
sends it (cadence decided 2026-11-02): a principal who signs in often gets
it often.

### Transport: whose credential reaches the calendar

Two questions, two routes (SR-51, security review 2026-11-10; this replaces
decision 5's "per principal, not per request" for request-time work).

**Request-time work under act-as runs on the actor's own credential.**
`resolveCredentialRoute(env, principal, { actor })` with `actor !==
principal` returns `resolveActorRoute`: the actor's own pair, read by
`(principal, actor)`, so no other delegate's row is even read. The pair must
be `active` and its delegate usable (a credential of the pair's provider
with the delegation scopes, an active member); otherwise, and always with
the flag off, `IdentityCredentialMissingError`. Neither the principal's own
grant nor another delegate's credential is ever consulted: this is the one
place that enforces "never another delegate's credential". The actor comes
from `c.var.actorSubject` on live requests and `ReplayDeps.actorSubject` in
agent-confirm replays; it reaches `resolve`, `commit`, bearer `acceptPlan`,
`replanNow`, task done/undone recolour and delete, every poll op (create,
nudge, cancel, resolve `book`/`bookBest` and update's booking re-attempt
(the live re-check, the event write and the booking mail: `polls/booking.ts`
takes `{actor}`), and `getMeetingPoll`'s ranking read)
and both meeting-find ops. A capability-link `acceptPlan` uses the actor the
link was minted for (its `actor` claim, re-checked live); a link with none
is the owner's own. When the actor's pair can't carry the request, the
providers still build but every token fetch throws
`IdentityCredentialMissingError` (no credential is fetched at all), so each
caller's existing skip/409 path answers.

**Background work** (crons, webhooks, the DO, the public pages, channel
arming, access-lost notices) has no actor and keeps the per-principal route
`resolveCredentialRoute(env, principal)`:

1. The principal's own `identity_tokens` row with a credential → `own`.
2. Flag on, an `active` pair whose delegate holds a credential **with the
   delegation scopes**, on the pair's provider, and is an active member →
   `delegated`: the holder of `calendar_sync.credential_subject` first,
   then the **oldest** pair (`created_at`, never rewritten; then delegate
   subject). Deterministic, no flapping between delegates. A delegate whose
   grant was rejected (and wiped, §"Discovery and verification") no longer
   qualifies, so the next healthy pair takes over.
3. Otherwise `IdentityCredentialMissingError`, today's skip/409.

`listActAs`'s `transport` field reports this background route; the
caller's own act-as calls use their own credential whatever it says.

**Where the principal's own credential is still needed** (the only cases):

| Provider | What | Why the actor's credential can't | Routing |
|---|---|---|---|
| Google | Product mail from the principal's mailbox (`gmail/v1/users/me/messages/send`) | Gmail has no act-as; another mailbox needs that mailbox's grant | Under act-as: the principal's own grant when they hold one; else the actor's own pair (§"Mail") |
| Graph | Product mail as the principal (`/me/sendMail` with `from`) | Exchange decides send-as per mailbox permission, not per calendar share | Same as Google |
| Graph | The principal's own `calendarPermissions` (`write` vs `write_private`, decision 37) | Graph shows a mailbox's permission list to its own token only | Not request-time transport: read by `settleAccessRole` (discovery, sign-in, daily pass), unchanged |

**Meeting find under act-as** (§U): the requester's free/busy read of the
attendees and the requester's own weeks (an `ENGINE_RPC` leaf too: the
requester's `PersonRef` carries `actor`, re-checked through
`resolveActorRoute` on the serving side) use the actor's credential. Each
other Optical attendee's weeks stay on that attendee's own route.

Behaviour this changes: a delegate's calendar work for a signed-in
principal now goes through the delegate's own access (Google events they
create read "created by <delegate>, organised by <principal>", as they
already did for a principal with no grant); Microsoft reads go to
`/users/{oid}` even when the principal signed in, and since a delegated
Graph read stores a `modified-since` marker while the principal's own `/me`
read stores a deltaLink, a switch between the two costs one full window
read (§"Push channels", "Microsoft delegated sync"); with
`writerWithoutPrivateAccess` the actor sees busy placeholders for private
events.

Google reaches the principal at `calendarId = <principal address>`;
Graph at `/users/{oid}`. The KV access-token cache stays keyed on the
credential subject, so a delegate's token is cached under the delegate's
key only and never copied, re-encrypted or cached under another subject.
`calendarProviderViaCredential` (pin a specific credential regardless of the
route) is used only to stop a channel that credential armed and in the
delegate-offboard pre-step; a test lists its call sites.

Free/busy for owned meetings runs as the credential holder, so attendees
who share only with the principal read as unknown and freeze the meeting
(existing safe behaviour).

### Push channels, handover and poll mode

- Every `calendar_sync` row records `credential_subject` (NULL = owner). A
  channel is stopped only with the credential that armed it. When the
  resolved route's credential differs, `ensureSubscription` rotates: stop
  with the prior credential (best effort; a gone grant leaves the channel to
  die at expiry, its pushes answering `404 unknown_channel`), subscribe with
  the new, CAS-write the channel, `credential_subject` and a NULL
  `next_sync_token` (log `subscription_credential_changed`;
  `channel_stop_skipped` when the prior credential is gone). The CAS refuses
  a credential without a grant, or a delegate without an active pair.
- **Handover** (scenario B): when the principal signs in, sign-in subscribe
  passes the principal's own route, the mismatch rule rotates the
  delegate-armed channel to the principal's own, and the pair stays
  `active`. This runs with the flag on or off.
- When the route moves while a channel is stored, the stored sync token is
  dropped at once (the credential and channel stay so the stop can use
  them): until renewal hands the channel over, webhook replans do full
  fetches instead of incremental ones.
- Renewal: the RENEW pass resolves each row's route; the CREATE pass also
  arms principals with an active pair and no channel. Both check membership
  of the owner and, on a delegated route, the delegate
  (`delisted_skip {path: "delegated_transport"}`). With the flag off,
  renewal skips a delegate-armed row.
- Bootstrap arms the first channel inline (`delegation_bootstrap_subscribe`).
- **Microsoft: push first, poll as fallback** (decision 27). A delegated
  Microsoft route subscribes on `/users/{oid}/events` with the delegate's
  token. Only when Graph refuses (400/403 on create, or a refused re-create
  after a failed renewal) does the principal fall into poll mode
  (`delegation_poll_fallback {provider, reason}`); the next renewal retries
  push. Poll mode: the existing `*/5` trigger runs a pass
  (`cron/delegated-poll-pass.ts`) that calls the principal's resolve
  coordinator with `{source: "poll"}`, five principals at a time; the DO keeps `lastPollRunAt` and
  ignores a tick younger than `DELEGATION_POLL_MINUTES` minus 2.5 min of
  phase slack, then runs today's webhook replan (cheap `no_changes` when
  nothing moved). Freshness ≤ interval + up to 5 min + the 10 s debounce.
  No new cron trigger.
- **A Microsoft listing confirms shared calendars live.** A delegate's
  `/me/calendars` entry for a shared calendar is a saved link in their own
  mailbox, and its `canEdit` outlives the owner removing the permission:
  on the Microsoft smoke env the list still said `canEdit: true` while
  `GET /users/{owner}/calendar`, reads and writes all answered `403
  ErrorAccessDenied`, so an unshare was never noticed (D6 failed twice).
  The Microsoft delegation provider now confirms each writable non-default
  entry with `GET /users/{owner}/calendar`; a 403/404 leaves it out of the
  list, so the listing re-verifies the pair and marks it `access_lost`.
  Cost: one extra Graph read per writable shared calendar per listing.
- **Microsoft delegated sync reads "modified since", not a delta.** Graph
  lets a delegate *start* `/users/{oid}/calendarView/delta` on the
  principal's calendar but answers `403 ErrorAccessDenied` when the delegate
  *resumes* the `@odata.deltaLink` it got back (live probe on the Microsoft
  smoke env, 2026-11-03; the delegate's own `/me` delta resumes fine). The
  delta's own paging fails the same way: page 2 of the initial round (its
  `$skiptoken` link) is also `403` for the delegate. Plain `calendarView`
  paging works: the same probe followed the delegate's `@odata.nextLink`
  through 3 pages (26 events) and through 11 `$top=1` links. Microsoft
  documents none of this; Q&A threads report it from 2021 on (e.g.
  learn.microsoft.com/answers/questions/1398214, /587998). A stored
  deltaLink therefore failed every webhook replan and poll pass with
  `delegation_access_denied {reason: ErrorAccessDenied, verdict:
  still_writable}`. A delegated Graph provider never opens a delta: its
  `next_sync_token` is `modified-since:<ISO instant the read started>`. A
  window read is a plain `calendarView` of the window. An incremental read
  is a plain `calendarView` over the delta's horizon (`[now-28d,
  now+365d]`, `$select` plus `lastModifiedDateTime`) that keeps events
  modified at or after the marker less 2 minutes of clock skew, and returns
  a new marker. A deltaLink stored before this change (or any token that
  isn't a marker) answers "invalidated", so the replan re-baselines once
  with a full fetch. Own-calendar Microsoft (`/me`) and Google are
  unchanged; a `/me` provider handed a marker also re-baselines.

### Mail

One routing rule for product mail about a principal (replan/accept email,
poll organiser and invitee mail, booking owner notice, decline mail):

| Principal | Sent through | From | Footer | Cap charged to |
|---|---|---|---|---|
| Holds a grant | Their own mailbox (as today) | Principal | none | Principal |
| No grant, Microsoft delegate | Delegate's `POST /me/sendMail` with `message.from` = principal (decision 28) | Principal ("<delegate> on behalf of <principal>" with Send on Behalf; just the principal with Send As), unless `mail_route = 'delegate'` | yes | Delegate |
| No grant, Google delegate | Delegate's `messages.send(userId=me)` | Principal only when `mail_route = 'principal'` (a verified "Send mail as" alias on the delegate's Gmail); else the delegate | yes | Delegate |
| No route at all | nothing (today's `IdentityCredentialMissingError` skip) | | | |

**Which delegate** (SR-51). Under act-as, "the delegate" in the table is
**the actor**, per request: the principal's own grant when they hold one,
else the actor's own pair (`resolveActorMailRoute`), never another
delegate's mailbox, `mail_route` or cap. The outbound-cap pre-flight
(`hasOutboundMailBudget(…, actor)`) reads the same route, so it checks the
count the send will charge. When the actor's pair can't carry it, the send
throws `IdentityCredentialMissingError` before any cap is charged (the
refused provider is registered as capped on the actor, never on the
principal or a background-route delegate). Background mail (crons, the
public booking and poll pages, the sweep, Monday mail) has no actor and
uses the background route: the transport delegate of §"Transport".

- **Footer**, text and HTML, on every message sent through a delegate's
  credential: "Sent by Optical for <principal> via <delegate>" (both current
  addresses), right whichever `From` the provider shows.
- **Cap** (`OUTBOUND_MAIL_DAILY_CAP`): charged to the sending credential
  (the delegate: under act-as the actor), because that is whose quota the provider spends. Exempt:
  the principal's addresses, the principal's calendar target, and the
  delegate's addresses. A delegate who mails for three principals spends one
  cap (decision 23: raise the var if needed).
- **Mail route probe** (decision 18; `delegations/mail-route-probe.ts`).
  Google: `users.settings.sendAs.list` under `gmail.settings.basic`; the
  principal's address with `verificationStatus = "accepted"` →
  `'principal'`, else `'delegate'` (a 403 there logs
  `delegation_scope_missing {scope: "gmail.settings.basic", where:
  "mail_route_probe"}`). Re-probed daily and at each `listActAs`. Microsoft:
  no separate probe at first; the first real send tries
  `message.from` = principal. `403 ErrorSendAsDenied` or `404
  ErrorItemNotFound` stamps `'delegate'` and re-sends from the delegate's
  mailbox; success stamps `'principal'`. The daily pass re-probes a
  Microsoft row (a self-addressed test mail into the principal's mailbox,
  uncapped) **only while its route is unset or `'delegate'`**, so a
  Send-on-Behalf grant added later takes effect within a day and a working
  route costs no daily mail. The probe skips inactive or delisted pairs and
  principals who hold their own grant. A probe 5xx leaves the stored route
  alone (`mail_route_probe_failed {provider, error}`).
- **Recipients.** Owner-addressed mail goes To the principal only, no Cc to
  delegates (decision 13): an assistant with delegate access already reads
  the executive's inbox.
- **Agent-confirm under act-as** (decision 20: same per-client gating as
  self). The `pending_actions` row is `owner_subject = principal`,
  `actor_subject = actor`; the confirmation mail goes To the **actor**,
  from the actor's own mailbox (system-mail fallback as today), and names
  the owner. The capability carries `{subject: actor, principal}`. At click
  time `/confirm` re-checks that the bearer is that actor, that the pair is
  still `active` (else 403 "You can no longer act for this account",
  `confirm_action_refused {reason: "delegation_inactive"}`) and both
  parties' membership; the replay runs as `(principal, actor)` and audits
  `acted_for`. The 20-live and 3-system-mails/24 h caps key on the actor.
  Dedupe is per confirmer: an identical request already waiting for *this*
  actor returns the same 202 with no new mail (429 wording "identical to one
  you made that is still waiting"); the principal's own pending row doesn't
  swallow the delegate's.
- **Accept links.** A gated `commit` / bearer `acceptPlan` under act-as
  mails the plan's accept link To the actor, from the actor's mailbox; the
  link is bound to the principal's plan and to the pair, dies when the pair
  stops being active, and the commit it triggers is audited `acted_for`
  (`table_name = acceptPlan`). Mail and pages addressed to the actor name the
  owner ("This plan is for the calendar of <owner>"). Plan-mail dedupe
  markers are per recipient (`to:<subject>`). `replanNow` under act-as still
  mails the owner, as for self; its once-per-plan marker and the
  pending-action caps count against the actor. Links minted while
  the principal had no credential die at the principal's first sign-in
  (decision 14; the anchor tag changes from `no-credential`); the plan
  itself survives and the next resolve re-mails.

### Private events (decision 37, migration 0051)

Under act-as, the principal's private events are shown to the actor only
when the principal's own sharing gives that delegate private-event access,
whichever credential carried the request (the principal's own grant
included). Otherwise they read as "Busy", like others' events in a render
snapshot.

| Provider | Role (`access_role`) | Sees private titles |
|---|---|---|
| Google | `owner`, `writer` ("Make changes and see event details") | yes |
| Google | `writerWithoutPrivateAccess` ("Make changes to events") | no |
| Microsoft | `write_private` (the principal's own `calendarPermissions` lists the delegate as `delegateWithPrivateEventAccess`, read with the principal's own grant) | yes |
| Microsoft | `write` | no |
| any | NULL or unknown | no (fail closed) |

- An event is private when Google `visibility` is `private` or
  `confidential`, or Graph `sensitivity` is `private` or `confidential`
  (confidential counted as private: may over-redact). Snapshots and imported
  meeting rows record the flag server-side (`source.private`; a client that
  sets it gets `400 invalid_source`).
- Applied to: `getLatestProposedPlan`, `replanNow`, `resolve` (titles and
  warnings, an `unresolved_clash` one included), `getPlan`, `getSchedule`,
  task reads (imported private meetings read "Busy" and leave out
  `meeting_attendees`, which only `GROUP_COST_MOVES_ENABLED` writes, §J),
  the `cancelMeeting` confirm page (§J), the
  accept mail and page sent to a delegate, owner links
  received through a delegate's mailbox, and replan mail sent through a
  delegate's mailbox (its Sent Items keep a copy, so while any delegate of
  the owner, any status, lacks private access, it is redacted). Snapshots
  without the marker are redacted fail-closed. The owner's own reads are
  unchanged. The act-as gate decides once per request, from the role it read
  with the pair (`c.var.hidePrivate`); a sharing change is seen by the next
  request. `test/middleware/privacy-lens.test.ts` walks every `/v1` op whose
  reply can carry a title, so a new one must apply the lens or be listed as
  exempt (template, project and poll titles are the user's own text).
- **Busy feeds** (`calendar_feed_tokens.actor_subject`, 0051). A feed the
  owner created or last regenerated reveals as before. A feed a delegate
  created or regenerated under act-as never reveals a private event's title
  unless that delegate's pair is `active` with private-event access, checked
  at every fetch. The owner regenerating it makes it theirs again.
  The lens keys on who issued the secret, not who wrote the reveal rules,
  so a delegate without private-event access may not edit any feed's
  `reveal_regexes` (`403 private_access_required`, nothing applied; a
  label-only edit is allowed). Otherwise they could make a feed the owner
  issued reveal private titles to everyone holding its URL.
  Offboarding the delegate deletes the feeds they issued; a rebind revokes
  them.
- **How Microsoft's role is settled** (`delegations/access-role.ts`,
  `settleAccessRole`). Writability comes only from the delegate's own read
  (`canEdit` → `write`). Private access comes only from the principal's
  side: the pair stores `write_private` only when the principal holds their
  own Microsoft grant **and** their own `GET /me/calendar/calendarPermissions`
  (read with that grant, `@odata.nextLink` followed for up to 10 pages)
  lists the delegate, matched case-insensitively on the delegate's subject
  or sign-in address, with role `delegateWithPrivateEventAccess`. Every
  other case stores `write`, so private events read "Busy" (fail closed): a
  principal who never signed in, a grant of the other provider, any read
  failure (provider disabled, credential missing, 401 after the refresh
  retry, 403, 5xx, network), a delegate not listed or listed under another
  address, and any other role. One path writes every role: bootstrap and
  targeted discovery, the listing refresh (`listActAs` and the delegate's
  sign-in), the daily re-verify, and the principal's own sign-in
  (`refreshPrincipalAccessRoles`, inside `refreshListingOnSignIn`, which
  re-settles only the principal's active, writable Microsoft rows and
  writes only a changed role). A principal's first sign-in therefore moves
  their pairs to `write_private` at once when their sharing grants it.
  Graph returns private events' subjects to any delegate whatever the
  role (a live probe on a Microsoft 365 work tenant, 2026-11-04: a
  delegate with role `delegateWithoutPrivateEventAccess` still got the
  real subjects), so this decides what Optical shows, not what the
  delegate's token can read. That probe covers one tenant's event reads;
  whether such a delegate can read the calendar in every case is the
  separate open question S3b (Known v1 limitations). Google is unchanged: the delegate's `calendarList` role is the
  role, with no principal-side read.
- A sharing change shows at the next listing refresh, daily re-verify
  (≤ 24 h) or, on Microsoft, the principal's next sign-in; `listActAs`
  forces it. A `write_private` stored before this rule settles to `write`
  at the next listing or daily pass when the principal never signed in (no
  migration).
- Not redacted: `unsat_core` bodies (resolve 422, `replanNow`).

### Scopes and Entra registration

Requested only with `DELEGATION_ENABLED="true"` (decision 18):

- **Google**: `calendar.calendarlist` (discovery and verify, decision 26)
  and `gmail.settings.basic` (send-as aliases). Required at sign-in under
  the flag, like the other Google scopes. No verification work: the flag-on
  deployments run on internal OAuth clients and the one verified app, the
  trial, keeps the flag off (decision 33).
- **Microsoft**: `Calendars.ReadWrite.Shared` and `User.ReadBasic.All`
  (delegated, no admin consent; no `Mail.Send.Shared`, decision 28).
  **Requested, not required** at sign-in (decision 35): the exact-scope
  check leaves them out, so an MSA or a tenant that blocks user consent can
  still sign in; `grantHasDelegationScopes` gates every delegated use, so a
  grant without them answers act-as with `403 reconsent_required`.
  Restricted-consent tenants need admin consent for these two.
- No new Optical OAuth scope (decision 4) and no client `allowed_scopes`
  change.

Entra app registration (§O "Entra app registration", step 4): add the
delegated Graph permissions `Calendars.ReadWrite.Shared` and
`User.ReadBasic.All`; no admin consent; don't add `Mail.Send.Shared`. Every
Microsoft user on a flag-on deployment re-mints to pick them up.


### Lifecycle

- **Offboard a delegate.** A pre-step runs while their grant still exists:
  every channel with `credential_subject = delegate` is stopped with their
  credential and its channel columns and `credential_subject` nulled; each
  principal gets a `delegate_offboarded` notice (flag on). Then today's
  steps, which delete both sides' `delegations` rows, their pending actions
  (`actor_subject` too) and the feeds they issued. Principals re-route at
  the next renewal or poll tick. `UPSTREAM_REVOKE_ENABLED` revokes only the
  offboarded account's own grant, never a delegate's.
- **Offboard a principal.** Today's steps through a route-aware provider, so
  the chunk sweep and channel stop work for a credential-less principal
  through a delegate's grant. Their rows are deleted.
- **Admin rebind** of either party, in its CAS batch: deletes their
  `delegations` rows on both sides, pending actions they asked for
  (`actor_subject`), and nulls the channel columns and `credential_subject`.
  The next act-as rediscovers from the provider if the sharing still
  stands. Channels the account armed on others are left to expire.
- **Provider switch** (scenario H, not flag-gated). The switching sign-in
  deletes rows with `provider` ≠ the new provider in the switch batch
  (both sides), also at a principal's first sign-in, and clears channels the
  switching account armed on others; with the flag on each affected
  delegate gets a `provider_mismatch` notice.
- **Anchor binding** (Microsoft only, flag on only; decision 19/38). A
  Microsoft sign-in with no `identity_tokens` row for its `(provider,
  provider_subject)` looks up `delegations.principal_anchor = "<tid>:<oid>"`;
  the single matching `owner_subject` with no credential row becomes the
  subject (`identity_bound_by_delegation_anchor {provider, email_differs}`),
  so a principal whose sign-in email differs from the mailbox keeps the
  state built for them. The subject predicted at bootstrap is the directory
  `mail` only when its domain equals the UPN's domain, else the UPN
  (decision 38: a tenant admin may set `mail` to an address the tenant
  doesn't own, nOAuth class; `subject_predicted_from {field}`). Bootstrap
  refuses a predicted subject that is anchored elsewhere, that holds a
  Google grant, or that has two holders. A Microsoft sign-in deletes the
  owner's rows anchored on another `tid:oid`
  (`delegation_anchor_mismatch {deleted}`, no notice).
- **A delegate whose grant died** (SR-50). The first token use that the
  provider rejects wipes the grant (§"Discovery and verification"): act-as
  for that delegate answers `409 identity_credential_missing` from then on,
  and the background transport moves to the next usable pair. The daily
  pass (`cron/delegation-maintenance.ts`) treats a delegate as
  *credential-unverifiable* when their stored grant is missing (none, or
  wiped) or lacks the delegation scopes, or when this pass's verify throws
  `RefreshGrantRejectedError` / `IdentityCredentialMissingError`. Not the
  Microsoft kill switch (a deployment state) and not membership or an
  inactive `users` row (those stay `skipped`). Such an `active` row is
  `skipped` (`delegation_maintenance_skip {reason:
  "credential_unverifiable"}`) until its `verified_at` is older than 48 h
  (`UNVERIFIED_GRACE_MS`; NULL counts as never), then flipped `access_lost`
  with reason `credential_unverifiable`: audit row `act_as_access_lost`,
  `delegation_status` line, any channel that delegate armed released, but
  **no notices** (the access-lost text says someone stopped sharing, which
  isn't what happened). 48 h is two daily passes after the first failure,
  so one bad day never flips a pair. A verify failure that says nothing
  about access (a provider 5xx, a network error, or a token refresh that
  fails for any reason but a rejected grant: `DelegationVerifyError`) is
  `skipped` (`delegation_maintenance_skip {reason: "DelegationVerifyError"}`)
  and leaves the row alone. Expect `no_route`
  principals in `optical-admin list-users` where every delegate went this
  way.
- **Delisting** stops act-as on the next request (live membership check)
  and delegated background work at the next tick.
- **Retention** (trial only, where the feature is off): a never-signed-in
  principal (`last_seen` NULL) is never swept; act-as keeps a live one fresh.
- **No automatic offboarding** (decision 12). A never-signed-in principal
  whose assistants have all lost access keeps their `users` row and tasks
  until an operator offboards them. `optical-admin.py list-users` adds
  `no_route` to every row and prints `no-route: N` to stderr: a
  never-signed-in principal (a `delegations` row or an `act_as_discovered`
  audit row) with no active pair.

### Kill switch

`DELEGATION_ENABLED="false"` (or an empty `MEMBERSHIP_ALLOWLIST`, which
turns delegation off the same way) and redeploy:

- Act-as stops at once: a header naming anyone else is `403
  feature_disabled`, `owner_required` is never applied, `listActAs` is `403
  feature_disabled`, `whoami.act_as` disappears.
- The credential route returns `own` or throws, so no new work uses a
  delegate's credential (anything already holding a token finishes within
  the 1 h access-token TTL); renewal skips delegate-armed rows; daily
  maintenance, the poll pass and the mail probe do nothing; feeds a delegate
  issued stop revealing private titles.
- The delegation scopes are no longer requested. Nothing is deleted: rows,
  channels' `credential_subject` and pending actions stay, and turning the
  flag back on resumes.
- Scenario B's handover (a principal signing in takes their channel back)
  and the provider-switch delete still run with the flag off.

### Log lines

No line carries an address.

| Line | Fields | Where |
|---|---|---|
| `delegation_discovered` | | bootstrap |
| `delegation_status` | `from`, `to`, `reason` or `source` | every flip (`reason` includes `credential_unverifiable` from the daily pass, and `not_found`/`not_writable`/`target_mismatch` from a stale row's live verify) |
| `verify_access_failed` | `reason`: `self`, `refused_id`, `not_found`, `not_writable`, `renamed_account`, `target_mismatch`, `ambiguous_account`, `unconfirmed_account`, `identity_mismatch` | discovery refusals |
| `verify_access_throttled` | `has_row`, `served` (a stale active row answered from the row inside the window) | 60 s throttle hit |
| `subject_predicted_from` | `field` | Microsoft bootstrap |
| `delegation_listing` | `refreshed`, `reactivated`, `lost` | listing refresh |
| `delegation_listing_skip` / `_skipped` | `reason` | listing |
| `delegation_reverify_skipped` | | access-lost re-verify not run |
| `delegation_notice` / `_failed` | `kind`, `to` (`principal`/`delegate`), `channel` | notices |
| `delegation_signin_notice` | `channel` (`own_mailbox`/`system`/`undelivered`), `delegates` (count) | sign-in notice sent or not |
| `delegation_signin_notice_failed` | `channel` (`own_mailbox`/`system`/`lookup`), `error` | one sign-in notice attempt failed |
| `delegation_bootstrap_hook_failed`, `delegation_bootstrap_subscribe` | | post-bootstrap channel |
| `delegation_target_moved_hook_failed` | | calendar target moved |
| `sign_in_delegation_refresh_failed`, `act_as_listing_refresh_failed`, `act_as_listing_mail_probe_failed` | `error` | best-effort refreshes |
| `delegation_private_access` | `provider`, `verdict` (`granted`/`denied`/`no_grant`/`unread`), `error` (on `unread`) | Microsoft role settled from the principal's `calendarPermissions` |
| `sign_in_private_access_refresh_failed` | `error` | the principal's sign-in role refresh threw |
| `delegation_access_denied` | `reason`, `verdict` (`still_writable`/`unverified`) | operational 403/404 |
| `delegation_access_lost` | `reason`, `verified` | operational 403/404 confirmed |
| `subscription_credential_changed`, `channel_stop_skipped` | | channel rotation |
| `delegation_poll_fallback` | `provider`, `reason` | Microsoft subscription refused |
| `delegated_poll_pass` | `polled`, `failed`, `noRoute` | `*/5` poll pass (only when non-zero) |
| `delegated_poll_failed` | pseudonymous subject, `error` | poll pass |
| `credential_missing_skip` | `path` | a principal with no route |
| `delisted_skip` | `path: "delegated_transport"` | delisted delegate |
| `delegation_mail_route` | `route`, `reason`, `status` | Microsoft send stamps |
| `delegation_scope_missing` | `scope`, `where` | Google probe 403 |
| `mail_route_probe_failed` | `provider`, `error` | probe 5xx |
| `delegation_mail_route_probe_failed` | `error` | maintenance probe threw |
| `delegation_maintenance` | `checked`, `refreshed`, `reactivated`, `lost`, `skipped`, `failed`, `released` | daily pass |
| `delegation_maintenance_skip`, `delegation_maintenance_failed` | `reason` (incl. `credential_unverifiable`: inside the 48 h grace) / `error` | daily pass |
| `identity_grant_rejected` | `provider`, `code` (`invalid_grant`, `interaction_required`), `wiped` (false when a newer token had replaced it) | `getAccessToken`: the IdP rejected a stored refresh token (`console.warn`, not the JSON logger; any account, not only delegates) |
| `delegation_channels_released`, `delegation_channel_release_failed`, `delegation_channel_stop_failed` | | lost pair or offboarded delegate |
| `delegation_provider_mismatch`, `delegation_provider_mismatch_notice_failed` | | provider switch |
| `delegation_anchor_mismatch` | `deleted` | Microsoft sign-in |
| `identity_bound_by_delegation_anchor` | `provider`, `email_differs` | Microsoft first sign-in |
| `confirm_action_refused` | `reason: "delegation_inactive"` | `/confirm` click |
| `confirm_action_deferred` | adds `act_as` | gated op under act-as |
| `booking_decline_sweep` | adds `deferred` | under a delegated route, a booking whose event reads as missing is closed only after the pair re-verifies still writable; otherwise the row is deferred to the next run (an event-level denial while still writable counts as `failed`) |

Audit actions (`subject` = principal, `actor` = delegate): `acted_for`
(`table_name` = operationId), `act_as_discovered`, `act_as_reactivated`,
`act_as_access_lost` (`table_name = delegations`).

### Known v1 limitations

- **Group-cost moves under act-as can loop (fails closed).** A background
  resolve prices a meeting on the principal's route; a delegate who commits
  that plan under act-as re-checks it on their own credential (SR-51). If
  the delegate can't read one of the meeting's attendees, the move is
  skipped (`commit_group_move_stale {reason:"unreadable"}`) and the next
  background resolve proposes it again, indefinitely. Nothing moves
  unchecked; the fix needs a design against SR-51 (§J "Group-cost moves",
  the internal backlog).
- **Tenant-only Microsoft.** MSA↔MSA delegation is out of scope; Graph
  `getSchedule` on `/users/{oid}` and the `mail eq` fallback are unverified
  live. The Microsoft listing can't tell which calendar is the default.
  A Microsoft principal gets no `home_tz` seed. The "Optical Done" category
  must exist on the principal's mailbox, which needs the delegate to have
  "manage categories" (S3).
- **Private events.** Done-by-colour can't see a private event's colour
  without private access, so a private chunk the exec marks done is noticed
  only once the exec signs in (decision 16). Google
  `writerWithoutPrivateAccess` can't modify private events, so a private
  owned meeting may not move. A delegate without private access may get
  events with no visibility flag, so the next sync clears the private
  marker (the provider hides the title anyway: no leak). Graph
  `confidential` is redacted as private (may over-redact). Imported meetings
  stamped before the flag read "Busy" until their week is next resolved;
  plans pending from a flag-off period are fully redacted (up to 72 h). An
  owner-addressed link that went through a delegate's mailbox shows private
  titles if the owner signs in within its 72 h. Whether a Microsoft delegate
  without "view private items" can read the calendar at all is unverified
  (spike S3b; the smoke no longer observes it).
- **Microsoft private access needs the principal.** A Microsoft principal
  who never signed in always reads "Busy" to their delegates, whatever
  their sharing: only the principal's own `calendarPermissions` read can
  give `write_private`. Matching uses only the delegate's subject and
  sign-in address, so a delegate the principal's entry lists under a third
  address (for example a primary SMTP address when the subject is a UPN)
  reads `write`. The calendar's `canViewPrivateItems` doesn't track the
  delegate role (a live probe on a Microsoft 365 work tenant, 2026-11-04),
  which is why it is no longer read.
- **Old-address windows.** A real Microsoft mailbox rename, and any sharing
  change, shows only at the next listing or daily re-verify (≤ 24 h).
- **Mail route.** Discovery doesn't probe the mail route at bootstrap, so a
  new Google pair mails From the delegate until the first `listActAs` or
  daily pass. Graph can accept a send-as and bounce it later.
- **Channels.** A lost delegate's channel is released by the daily pass or
  when an operational 403/404 flips the row, on whichever path saw it; an orphan whose credential is already gone dies at
  provider expiry (`404 unknown_channel`). Bootstrap arms the channel inline
  in the request. Until renewal hands a channel over after a route change,
  webhook replans do full fetches.
- **A dead delegate grant, before the wipe** (SR-50). The wipe happens on
  the first token use the provider rejects, so one send or calendar call
  for a principal can still fail on a dead background-route delegate; the
  next picks the healthy pair. Until then, and while the row was verified
  within 26 h, a delegate whose grant died can still edit the principal's
  non-calendar data (tasks, settings) through the act-as fast path, which
  makes no provider call: bounded by the 26 h freshness window and the next
  daily pass.
- **Meeting find under act-as reads with the actor's visibility** (SR-51).
  Attendees who share free/busy with the executive but not with the
  assistant answer `422 attendee_availability_unknown` (§U).
- **Microsoft delegated sync.** With no delta there are no tombstones: a
  deleted event is never reported to the webhook replan (it ignores deletes
  anyway, they carry no time to bucket); a cancelled one still is. Each
  incremental read pages the principal's whole `[now-28d, now+365d]`
  horizon, and the 2-minute skew overlap can report one change on two
  consecutive replans (the second is a `no_diff`).
- **Meeting polls.** The poll sweep skips an organiser with no route (a
  credential-less principal whose delegates are all lost); a poll booking
  that hits an access denial answers `502 calendar_unavailable` without
  re-verifying the pair.
- **Feeds.** `listCalendarFeeds` doesn't show who issued a feed, and a feed
  an `access_lost` ex-delegate issued keeps serving busy-only data.
- One delegate role (no read-only role; `scheduler:read` is enforced now, SR-01, so one could be built on it); primary
  calendars only; one provider per principal; no in-app UI.
- An unreachable never-signed-in principal stays until an operator
  offboards them (`list-users` `no_route`).
- Discovery is "first use", with no confirm step: the first request naming
  an executive creates their account in Optical and mails them once.

### Smoke (`bin/delegation-smoke.py`)

Smoke deployments only, **never prod, never the trial** (the harness guards
refuse their hosts). A is the delegate (an admin, like identity-smoke's A),
B the principal. Steps (`--dry-run` prints the ladder and the preflight
checklist, each env var marked set or missing; `--provider google` default,
or `microsoft`).

**Preflight.** Before any step runs, the harness checks every credential
and deployment setting the run needs (read-only) and, if anything is
missing, exits 2 with **one** list of every gap and how to supply it; no
step runs. It checks:

- the env vars below (each listed with its mint command);
- off the Workers settings API (`CLOUDFLARE_API_TOKEN`, Workers Scripts
  read): `DELEGATION_ENABLED`, a non-empty `MEMBERSHIP_ALLOWLIST`,
  `CALENDAR_RAW_TOKEN_ENABLED`, the mail-read
  scope flag (`GOOGLE_GMAIL_READ_SCOPE_ENABLED` /
  `MICROSOFT_MAIL_READ_SCOPE_ENABLED`), Google's `GOOGLE_ACL_SCOPE_ENABLED`,
  and `AGENT_CONFIRM_CLIENT_IDS` naming A's client (`A_CLIENT_ID`, default
  `smoke-cli`) or `*`;
- whoami for A and B (and C on Microsoft), a dead refresh token reported
  with its re-mint command;
- A an active admin whose stored grant carries the delegation scopes (D1);
- A's and B's mailboxes readable with their own tokens (A's for the confirm
  and replan mail and the D1/D6/D7 notices, B's for the D5 sign-in notice
  and the D6/D7/D8 notices);
- Microsoft: `DELEGATION_SMOKE_B_UPN` set and different from B's mailbox,
  and, only with `DELEGATION_SMOKE_SOB=1`, a terminal on stdin for M.SOB's
  prompt.

A missing credential or setting is therefore never a mid-run SKIP. The only
SKIPs left are the operator's choices, shown in the summary: M.UPN under
`DELEGATION_SMOKE_SKIP_UPN=1`, and M.SOB, which runs only when the operator
opts in (`DELEGATION_SMOKE_SOB=1`) and can still be declined there by
typing `s`.

**Unattended delegate changes (Microsoft).** Apart from D5's browser
sign-in, both ladders run without an operator. Every change to A's delegate
access on B's calendar is *ensured* through Graph with B's own token
(`ensure_graph_delegate`): the harness reads
`GET /me/calendar/calendarPermissions`, then creates
(`POST .../calendarPermissions`), re-roles (`PATCH .../{id}`) or removes
(`DELETE .../{id}`) A's entry only where it differs from what the step
needs, and records what it did (`created`, `patched`, `deleted` or
`unchanged`) as an `obs:` line. A rerun after an aborted run therefore
converges instead of failing. Only the calendar owner may manage these
entries (`Calendars.ReadWrite` on B's grant). An entry for A that offers no
delegate roles (a plain share) is deleted and recreated as a delegate. If
Graph refuses the delegate role on create with a 400, the harness creates a
plain `write` entry and PATCHes it to the delegate role; any other refusal
fails the step, naming the call, the status and Graph's error code.

Nobody accepts a sharing invitation: a delegate in B's organisation reaches
`/users/<B>` without accepting it (P1's wait for the share proves this), and
Optical's targeted re-verify reads `/users/{id}/calendar`, so an un-accepted
calendar missing from A's own calendar list is never marked lost on that
account. Exchange may still mail A an invitation when the harness *creates*
the entry (the prior state was absent), and not when it was unchanged or
only patched. Graph doesn't document this, so it is an observation, not a
gate: after P1's and D6's ensure, an `obs:` line says whether an invitation
was expected and lists any invitation-like messages in A's inbox.

- **P0** (read-only) the flag on (A's `listActAs` 200), no leftover pair for
  the cast.
- **P1** setup: B shares its calendar with A (Google: an ACL `writer` rule
  through the ACL API, needs `GOOGLE_ACL_SCOPE_ENABLED`; Microsoft: ensures
  A is B's delegate with private items, Graph role
  `delegateWithPrivateEventAccess`, with B's token). Google's share is an
  `acl.update` (or `acl.insert` where no rule exists) whose answer must carry
  role `writer`. The harness waits until
  A's token can list B's calendar and keeps B's raw provider token for P37.
  Then A offboards B and the harness deletes B's deactivated `users` row,
  so B is a never-signed-in principal (no `users`, `identity_tokens` or
  `calendar_sync` row of B left).
- **D1** A's listing doesn't show B; with the scopes stripped from A's
  stored grant the header is `403 reconsent_required` (A's scopes are
  re-read after the restore); A's first request naming B bootstraps (200 +
  `Optical-Acting-For`, B listed `active`, `users(B)` active (Google: a
  `home_tz` from the calendar; Microsoft: NULL, its verify reports no zone),
  `access_role` `writer` (Microsoft `write`), one
  `act_as_discovered` audit row, the "An assistant can now act for you in
  Optical" notice to B in A's Sent mail with the footer,
  `calendar_sync(B).credential_subject = A` and a live push channel:
  `channel_id` set, `channel_expires_at` ahead, `channel_callback_url` this
  deployment's `/v1/webhook/<provider>-calendar`; Microsoft:
  `principal_anchor`, `done_color_id`). On Microsoft a missing channel is the
  named `poll_fallback` outcome (an `obs:` line), not a failure, and
  `credential_subject` may still be NULL (or the row missing) until a */5
  tick writes it; on Google it fails. **M.UPN** (Microsoft) naming B by UPN reaches the same owner.
- **D2** task, resolve, commit as B: the chunk lands on B's calendar with
  this deployment's stamp (Google: `creator` A, `organizer` B),
  `proposed_plans.subject = B`, and the `acted_for` audit rows by A since
  D2 began are exactly `createTask`, `resolve`, `commit` and `acceptPlan`,
  one each; the commit answers 202 (agent-confirm) and the harness accepts
  through the emailed link. **D2.MAIL** the confirm mail went to A and names
  B; the accept page names B.
- **D3** a conflicting event on B's calendar makes the DO replan B's week.
  Google: through A's push channel; a replan that arrives only after the
  harness's 60 s nudge is an `obs:` line (a slow push; a dead channel fails
  at the 240 s timeout).
  Microsoft: push or the poll tick, named in an `obs:` line. **D3.MAIL** the
  replan mail (subject `Scheduler: replan for invite "<conflict title>"
  (<plan hash, 7>)`) left through A's credential with the footer.
- **P37** decision 37, slot-matched: the render entry at the private
  event's own start. Google: with private access (`writer`) that entry
  carries the title and the replan mail in A's Sent carries it; the ACL is
  then set to `writerWithoutPrivateAccess` (200 with that role, else FAIL)
  and A's listing awaited at it, after which the entry reads "Busy" and the
  mail lacks the title; then `writer` is restored (200, then awaited).
  Microsoft: B is a never-signed-in principal here (offboarded in P1). The
  harness ensures `delegateWithPrivateEventAccess` with B's kept token,
  adds the private event, waits for A's listing to read `write`, and
  requires the act-as render and the replan mail to show "Busy": a
  never-signed-in Microsoft principal reads Busy whatever their sharing (an
  `obs:` line says so). The visible half runs at D5.
- **CH.REL** scenario E on the delegated transport, while A's credential
  carries B's channel and P1's kept token still works: B unshares (Google:
  the rule deleted and re-read as 404; Microsoft: A's entry ensured
  absent), then the harness polls an act-as resolve (not the listing,
  whose own flip doesn't release the channel) until it answers
  `409 delegation_access_lost` (or `403 act_as_unavailable {access_lost}`
  when another calendar path flipped it first). Asserted: the pair
  `access_lost` with `lost_at`, one `act_as_access_lost` row, and
  `calendar_sync(B)` `channel_id`, `credential_subject` and
  `next_sync_token` NULL; the harness then stops A's old channel with A's
  token and the provider must no longer know it (a live one fails the step,
  and is stopped). Microsoft in `poll_fallback` has no channel to stop (an
  `obs:` line). Shared again: reactivated, `lost_at` NULL, `verified_at`
  since the reshare, one `act_as_reactivated` row. Reactivation arms
  nothing, so the step ends with an act-as `subscribeWebhook` that re-arms
  B's channel through A (`subscribed: true`, a live channel to this
  deployment, `credential_subject` A; Microsoft `poll_fallback`: an `obs:`
  line), leaving D5's handover an A-armed channel whose stop it verifies.
  **M.SOB** (Microsoft, opt-in) Send on Behalf is
  an Exchange mailbox permission with no Microsoft Graph API, so without
  `DELEGATION_SMOKE_SOB=1` the step reports SKIP. With it, the operator
  removes A's Send on Behalf at a prompt, and the step records whether the
  next mail stamps `'delegate'` or bounces. A local run needs neither: the
  fake makes the change (**Local** below).
- **D4** no header → `400 owner_required` listing A and B; A naming itself
  works on its own, disjoint data. **D5** (browser) B signs in: no second
  user, `credential_subject` NULL, a new channel to this deployment's
  webhook (an A-armed channel from before must be unknown to the provider),
  pair still active, and B's own mailbox (read with B's re-minted token)
  holds the "Who can act for you in Optical" sign-in notice From B listing
  exactly A. On Microsoft, B's sign-in
  reads B's own `calendarPermissions`, so the harness then waits up to
  5 minutes for A's listing to read `write_private` and re-reads the P37
  plan as A acting for B, which must now show the private title
  (redaction is applied on read). Without a P37 plan an `obs:` line says
  the render half didn't run. A role stuck at `write` most likely means
  B's entry lists A under an address other than A's subject or sign-in
  address (the v1 limitation above). **M.MSA** (Microsoft,
  `MS_MSA_*`) an MSA signs in with the flag on; its `listActAs` is empty,
  and naming B answers `403 reconsent_required` when its stored grant lacks
  the delegation scopes, `403 not_authorised_for_owner` when it has them.
- **D6** B stops sharing, with B's token from D5 (Google: the ACL rule
  removed and re-read as 404; Microsoft: A's delegate entry ensured
  absent) → A's next act-as
  `403 act_as_unavailable {access_lost}`, waited for up to 4 minutes on
  Google and 15 on Microsoft (Exchange's revocation lag is unmeasured),
  recorded as an `obs:` lag line; the pair has `lost_at` and one
  `act_as_access_lost` row, A's Sent holds "You can no longer act for
  someone in Optical" and B's "An assistant can no longer act for you in
  Optical"; shared again (Google `writer`, checked; Microsoft: the
  private delegate ensured, normally `created`, with the invitation
  observation) → reactivated (`lost_at` NULL, `verified_at` since the
  reshare, one `act_as_reactivated` row). **D6.LINK** an act-as accept link
  minted before the unshare is dead while the access is lost (400 with the
  invalid-link copy, its plan still pending) and works again after the
  reshare.
- **D7** (Google) A removes B from its calendar list → `access_lost`, with
  D6's rows and notices; the header re-inserts and reactivates. **D8** A
  offboards itself: no pair left, B's tasks and B's own D5 channel intact,
  and B's Sent holds "An assistant no longer uses Optical".

Teardown always runs: harness events and tasks, the ACL rule (Google) or
A's delegate entry on B's calendar (Microsoft: ensured absent through Graph
with B's D5 token, else P1's kept one; a printed instruction only when
neither works), B's `calendar_sync` row A's credential carried (cleared
only once the channel stop answered; a failed stop keeps the row and the
residue names the `--stop-channels` arguments to finish it by hand), every
pair
of the cast (other ladders
call without the header and would answer `400 owner_required`), A
reactivated after D8. It then re-reads all of it: no `delegations` row of
the cast, A absent from B's sharing (Google `acl.get` 404; Microsoft
`calendarPermissions` without A), no `calendar_sync` row of B with
`credential_subject` A, `users(A).is_active = 1`, no `[dlg-smoke]` task of A
or B. Any residue prints `teardown incomplete: …` and the run exits 1, even
when every step passed. `bin/reset-smoke-env.py` with `D1_DATABASE_ID` also
wipes every `delegations` row with a cast member on either side, and
`--purge-deactivated-user EMAIL` deletes an offboarded account's deactivated
`users` row. multiuser-smoke M7 counts `delegations` (needs 0048).

**Token-destroying:** B's shell tokens die in P1 (offboard) and A's in D8.
**Re-mint A and B afterwards**, before any other ladder: both of A's slots
(`<p>:a-dlg` and `<p>:a`) and B. The smoke runner marks all three dead,
queues the run after every other run that needs them, and offers their
sign-in when the queue drains (B's mid-run tokens never reach it), or press
`m` on each identity row (Auth model, "Signing in from inside the runner").

Env (tokens only ever from the shell; the harness never calls `op` and
writes no token anywhere):

| Var | Provider | From |
|---|---|---|
| `SCHEDULER_URL`, `D1_DATABASE_ID` | both | the commands below |
| `CLOUDFLARE_API_TOKEN` | both | `op run --env-file=.env --` (wrangler d1 and the settings API) |
| `A_BEARER`, `A_REFRESH`, `A_EXPECTED_EMAIL`, `A_CLIENT_ID` | both | account A under its delegation client: the smoke runner's `<p>:a-dlg` slot, or `eval "$(bin/mu-smoke-login.py A_DLG --provider <p> --url "$SCHEDULER_URL")"` (prints `A_DLG_*`, `MS_A_DLG_*` on Microsoft; map them for a direct run, below), minted after `DELEGATION_ENABLED` and the mail-read flag went on |
| `B_BEARER`, `B_REFRESH`, `B_EXPECTED_EMAIL` | both | the same with `B`, minted after the mail-read flag went on |
| `DELEGATION_SMOKE_B_UPN` | microsoft | B's UPN, where it differs from B's mailbox. A tenant with no such principal sets `DELEGATION_SMOKE_SKIP_UPN=1` instead: M.UPN then reports SKIP (not exercised). The smoke runner sets one of them from `b_upn` under `[microsoft]` in its config.toml (settings: "microsoft b upn"): the UPN when set, else the skip; a value in the runner's shell still wins |
| `MS_MSA_BEARER`, `MS_MSA_REFRESH`, `MS_MSA_EXPECTED_EMAIL` | microsoft | the smoke runner's `microsoft:msa` slot, or `eval "$(bin/mu-smoke-login.py MSA --provider microsoft --url "$SCHEDULER_URL")"` as a personal Microsoft account (MSA), flag on |

Optional: `B_CLIENT_ID`/`MS_MSA_CLIENT_ID` (default `smoke-cli`;
`A_CLIENT_ID` defaults to `smoke-cli` too, but the gate below needs A on
its own client), `DELEGATION_SMOKE_B_MAILBOX` (the address A names, default B's
email), `DELEGATION_POLL_MINUTES` (default 15), `CLOUDFLARE_ACCOUNT_ID`,
`DELEGATION_SMOKE_SOB=1` (Microsoft: run M.SOB's Send-on-Behalf prompt).
Under `--provider microsoft`, mu-smoke-login prints `MS_<L>_*`: export A and
B as `<L>_*` for a direct run. The MSA is read as `MS_MSA_*` as printed, by
the harness and the runner alike.

**The MSA slot.** The A/B/C Microsoft letters are one business tenant, so
none of them is an MSA. The smoke runner has a separate optional slot for
one, `microsoft:msa`, configured by a line under `[microsoft]` in
`~/.config/optical-smoke/config.toml` (or the settings screen's "microsoft
msa" field):

```toml
[microsoft]
msa = "<you>@outlook.com"   # personal Microsoft account, for delegation-smoke M.MSA
```

It is signed in, minted and re-minted like the letters: the identity pane
shows its row and the `l` key its login command, `eval "$(bin/mu-smoke-login.py
MSA --provider microsoft --url <ms host>)"` (email from `--email-msa`,
`MS_MSA_EXPECTED_EMAIL` or the config line); `m` on its row runs that login
from inside the runner. The runner seeds it from
`MS_MSA_*`, scrubs that family, and projects it into delegation-smoke's
`microsoft` mode (A → `microsoft:a`, B → `microsoft:b`, the MSA →
`microsoft:msa`). Without the config line that mode is blocked with a
message naming the line to add; it is never skipped. The ladder doesn't
destroy the MSA's tokens.

Deployment settings: `DELEGATION_ENABLED="true"`, a non-empty
`MEMBERSHIP_ALLOWLIST` admitting A and B, `CALENDAR_RAW_TOKEN_ENABLED="true"`, the mail-read flag `"true"`
(`GOOGLE_GMAIL_READ_SCOPE_ENABLED` for Google, `MICROSOFT_MAIL_READ_SCOPE_ENABLED`
for Microsoft), `GOOGLE_ACL_SCOPE_ENABLED="true"` (Google), and
`AGENT_CONFIRM_CLIENT_IDS` naming A's client. Dev sets
`AGENT_CONFIRM_CLIENT_IDS = "smoke-cli-delegation"` (A_CLIENT_ID).
Listing `smoke-cli` would gate every other
ladder's commits on that env, so A gets a client of its own: register it
like `smoke-cli` (`./bin/register-pkce-client.sh <id> http://localhost:8976/callback
--scopes "scheduler:read scheduler:write calendar:raw-token admin"`, §B)
and list only that id. That second token for account A is the smoke
runner's `<provider>:a-dlg` slot (`A_DLG_*` / `MS_A_DLG_*`), minted under
`delegation_client` from `[google]` / `[microsoft]` in the runner's
config.toml (default `smoke-cli-delegation`; settings: "google delegation client" /
"microsoft delegation client"). The runner projects it as delegation-smoke's
`A_*` and `A_CLIENT_ID`; every other ladder gets the plain `<provider>:a`
slot under `smoke-cli`, so they stay ungated. The two clients' refresh
chains are independent. By hand: `eval "$(bin/mu-smoke-login.py A_DLG
--provider <p> --url "$SCHEDULER_URL")"` (`--client-id <id>` for another
client), then map the family onto the command for a direct run (Google;
on Microsoft read `MS_A_DLG_*` instead):

```bash
A_BEARER=$A_DLG_BEARER A_REFRESH=$A_DLG_REFRESH \
  A_EXPECTED_EMAIL=$A_DLG_EXPECTED_EMAIL A_CLIENT_ID=$A_DLG_CLIENT_ID \
  uv run bin/delegation-smoke.py --provider google --dry-run
```

Don't `export` them as `A_*`: every other ladder would inherit the gated
client. A default-client `mu-smoke-login.py A` prints `unset A_CLIENT_ID`,
so a shell that once held the delegation client goes back to `smoke-cli`.
The run's offboard of A ends both of A's tokens, and B's. For a `From: B` replan mail on Google, A's Gmail needs B as a verified
"Send mail as" alias first (spike S2).

Dev (Google): deploy with those settings after the migrations, re-mint A
and B, check the checklist with a dry run, then run (D5 opens a browser):

```bash
export SCHEDULER_URL=https://scheduler-dev.example.com \
  D1_DATABASE_ID=REPLACE_WITH_YOUR_DEV_D1_DATABASE_ID
uv run bin/delegation-smoke.py --provider google --dry-run
op run --env-file=.env -- uv run bin/delegation-smoke.py --provider google > /tmp/dlg.log 2>&1
```

Teardown stops the push channel (Google) or deletes the Graph subscription
(Microsoft) A armed on B's calendar before it wipes the pair. Runs before
that fix left those channels live, which starves later runs of pushes
(D3/P37 time out). To stop Google leftovers, take the channel ids and the
resourceId from the `x-goog-channel-id` / `x-goog-resource-id` headers on
the webhook requests, then:

```bash
op run --env-file=.env -- uv run bin/delegation-smoke.py --stop-channels <id>,<id> --resource-id <resourceId>
```

For Microsoft, pass the subscription ids (the `subscriptionId` in the
notification body, or `calendar_sync.channel_id`) with no `--resource-id`;
a 404 or 410 means the subscription is already gone:

```bash
op run --env-file=.env -- uv run bin/delegation-smoke.py --provider microsoft --stop-channels <id>,<id>
```

**Local** (`uv run bin/local-smoke.py --provider both "delegation-smoke.py
--provider {provider}"`, group `delegation`; no token, no browser). As the
smoke runner does, local-smoke projects the mode's identities from
`bin/_smoke_registry.py`: the harness's A is the `<provider>:a-dlg` slot
(`A_DLG_*`/`MS_A_DLG_*`, account A on `smoke-cli-delegation`). D5's re-mint
of B is headless (`mu-smoke-login --local`). Under `SMOKE_TARGET=local` the
preflight asks for no `CLOUDFLARE_API_TOKEN` (the settings come from
`/__local/vars`), the D1 purge and wipe take the `local` D1, and the accept
link is the local worker's plain-http loopback origin. On Microsoft:
- The fake's seed makes A an Exchange delegate of B's mailbox with Send on
  Behalf, as in a live tenant (`worker/local/fake-config.mjs`, `graphMail`),
  so delegated mail leaves From B (`mail_route 'principal'`).
- **M.SOB** runs without an operator or `DELEGATION_SMOKE_SOB`: the fake's
  control plane (`POST /__fake/seed` with that grant) is Exchange's admin
  centre for the removal and the restore, and the step records the
  `'delegate'` route the next mail stamps.
- **M.UPN** runs: the cast's B signs in as a UPN apart from its mailbox
  (`worker/local/cast.json` `b_upn`; the fake seeds the mailbox as B's
  primary SMTP address and an alias, so B's mail, events and every
  harness's `B_EXPECTED_EMAIL` stay the mailbox), and local-smoke's
  `cast_env` passes it as `DELEGATION_SMOKE_B_UPN`. The ms tenant's B has
  no such UPN, so there the runner still skips M.UPN.


Then run `multiuser-smoke`, `regression-smoke` L1–L4 and `identity-smoke`
for regressions, and re-vendor codemode-mcp (`listActAs`, the header, the
changed descriptions).

## U. Internal meeting find

A signed-in user's client asks for a meeting time with up to 8 colleagues
("half an hour with Fred and Jim this week"). Optical ranks the slots by the
**total cost to everyone**, then books the one the user picks as an ordinary
calendar invite on the requester's calendar. Each attendee's own Optical week
then moves through the usual invite → webhook replan → accept path. The find
only *predicts* that cost so it can choose. Design, decisions D1–D12 and the
Q4 spike: internal design notes.

Two ops: `POST /v1/meeting-find` (`findMeetingTime`, `scheduler:read`) and
`POST /v1/meeting-find/book` (`bookMeetingTime`, `scheduler:write`,
agent-confirm gated). Handler: `worker/src/handlers/meeting-find.ts`; settings:
`worker/src/meeting-find/config.ts`; the provider-neutral placement core:
`worker/src/meeting-placement/`.

Attendees come in two kinds:

- **Optical** (`kind: "optical"`): the address is the current sign-in address
  of exactly one active, non-deactivated account on *this* deployment (a
  member, when an allow-list is set). Their own week is priced: their free
  task chunks and movable meetings count as movable at a cost, not as busy.
- **Calendar-only** (`kind: "calendar_only"`): everyone else, including a
  never-signed-in delegation principal, a delisted or offboarded user and a
  user of another Optical deployment. Only the requester's free/busy read of
  them is used, and their busy time is a hard constraint.

### Flag and settings

| Var | Default | Effect |
|---|---|---|
| `MEETING_FIND_ENABLED` | off | Exactly `"true"` enables both ops; anything else is `403 feature_disabled` for both, after auth and before the body is read (not a hidden 404). `"true"` in the smoke deployments (listed below the table), `"false"` in prod and the trial. |
| `MEETING_FIND_COST_POLICY` | `normalised_sum` | The group cost policy (§"Ranking"). Unset or empty → the default; an unregistered name logs `meeting_find_policy_unknown {name, fallback}` and uses the default. Set in every env block. |
| `MEETING_FIND_HOURLY_LIMIT` | `20` | Finds per caller (the actor: the delegate under act-as) per rolling hour, counted over `meeting_find` audit rows. Past it `429 rate_limited`. `"0"` refuses every find: a kill switch, not unlimited. |
| `MEETING_FIND_ATTENDEE_HOURLY_CALLS` | `120` | Provider calls one Optical participant's credential serves per rolling hour, across every requester (`meeting_find_attendee_read` and group moves' `group_move_attendee_read` rows with that subject, §J "Group-cost moves"). At the limit the person is `limited` (§"Participants"). `"0"` = everyone always limited. Not a cap on their credential: a `limited` person's window reads still run. |
| `MEETING_FIND_REQUESTER_HOURLY_CALLS` | `500` | Attendee provider calls one caller's finds may cause per rolling hour (`meeting_find_attendee_read` rows whose actor is the caller; group moves' reads never count). At the limit `429 rate_limited` before any provider call. `"0"` = a kill switch. |
| `MEETING_FIND_MIN_NOTICE_MINUTES` | `60` | No candidate starts sooner than this from now. Separate from owned-meeting displacement's `MEETING_MIN_NOTICE_MINUTES` (1440) and a found meeting's `FOUND_MEETING_MIN_NOTICE_MINUTES` (1440, §J "Group-cost moves"), so "this afternoon" works. |
| `MEETING_FIND_SHORTLIST` | `8` | K, the slots priced exactly. Floor 5 (the `maxOptions` maximum). |
| `MEETING_FIND_WALL_BUDGET_S` | `20` | The whole find's wall budget in seconds, provider reads included (§"Budget"). May be fractional (`"0.5"`). `"0"` leaves no time for an exact solve, so every person comes back uncertified (smoke use only). |
| `MEETING_FIND_PASS_TIME_LIMIT_MS` | `300` | Wall guard on every engine pass of a what-if solve. |
| `MEETING_FIND_FANOUT` | `"false"` | Exactly `"true"` prices each Optical participant over `ENGINE_RPC` (§"Fan-out"). `"false"` in every env block. |

The smoke deployment is dev.

**Parse rule** (all the numeric vars, `parseEnvNumberWithFloor`): unset,
blank or unparseable → the default; a number is floored to a whole number
(except `MEETING_FIND_WALL_BUDGET_S`, which may be fractional) and clamped up
to its floor (0, or 5 for the shortlist), so a negative value is 0. Only
`MEETING_FIND_ENABLED`, `MEETING_FIND_COST_POLICY` and `MEETING_FIND_FANOUT`
are in `worker/wrangler.toml`; the rest run on the code defaults until an env
needs another value. Every var is parsed through `parseEnvNumberWithFloor`
(pinned by the bare-`Number(env.X)` scan in `test/env-var-parse-sites.test.ts`;
per-var cases in `test/meeting-find/config.test.ts`).

**Code constants** (they are in the Zod schemas, the error descriptions and
the published spec, so they never vary per deployment): 2 000 engine nodes
per pass; the 15-minute grid; the token TTL, 15 minutes; a window of at most
14 days; 1–8 attendees; a duration of 15–480 minutes in steps of 15;
`maxOptions` 1–5, default 3.

**No migration and no new binding.** The token is stateless and fan-out
reuses `ENGINE_RPC` (bound in every env block). The find needs the
requester's grant to include `calendar.freebusy`: without it every attendee
reads as unreadable, which is the `422` below. Attendees' own meetings are
priced as movable only where `OWNED_MEETINGS_ENABLED` is on, as in their own
resolves; with it off they are ordinary busy time.

**Enabling in dev:**

```bash
# In worker/wrangler.toml under [env.dev] vars:
MEETING_FIND_ENABLED = "true"
# No migration. Redeploy:
op run --env-file=../.env -- npx wrangler deploy --env dev
```

Ship order: deploy everywhere with prod and trial **off**, run the smoke
(§"Smoke") on dev with `OWNED_MEETINGS_ENABLED` on, then `regression-smoke`
L1–L4, `meeting-smoke`, `booking-smoke` (the free-time primitive moved
underneath the booking page, poll grid and displacement mask) and
`poll-smoke`. Then redeploy dev with `MEETING_FIND_FANOUT="true"` and run
`meeting-find-smoke --fanout`; leave fan-out on only if its find times
beat the default run's. With two Optical people (A and B) the smoke proves
fan-out works but says little about speed, which grows with the number of
Optical attendees (up to 9). The Microsoft run uses
`--provider microsoft`, then the Microsoft ladder. Prod flips when Victor
says; the trial stays off until agent-confirm narrowing and the trial copy
are reviewed. codemode-mcp is re-vendored alongside (+`findMeetingTime`,
+`bookMeetingTime`; PR pending): deploy it with the worker.

### Participants: the D2 gate, degrade and limits

`worker/src/meeting-placement/participants.ts`. **Permission is provider
free/busy visibility, nothing else** (D2). The find makes one free/busy read
of every attendee through the requester's standard credential route
(`resolveCredentialRoute`, the route every other read takes). Under act-as
that is the **actor's** own pair (SR-51, §T "Transport"): the read sees what
the assistant's access sees, not the executive's. If that read can see an attendee, the find may use that
attendee's Optical data too; Optical keeps no opt-in or ACL. Optical holding
an attendee's grant never stands in for the requester's visibility, across
providers too. The requester's own address is dropped from `attendees` (the
requester is always a participant).

| Situation | Result |
|---|---|
| The requester's credential can't read an attendee's free/busy (a per-calendar error, or the attendee missing from the answer) | `422 attendee_availability_unknown`, naming every unreadable address in `unreadable` (retry without them) |
| The requester's free/busy read fails temporarily (throttled, a provider error, or a network error: the read throws something other than a credential error) | `503 availability_read_failed` + `Retry-After: 60`; try again later. Log `meeting_find_freebusy_unavailable {attendees, error}` |
| Attendee unknown here, never signed in (a delegation principal included), delisted, deactivated or offboarded, or the address is ambiguous (two accounts) or renamed away (an account's old subject address once it signs in under another) | calendar-only, `reason: "not_member"` (one reason for all of these, so the response never says which), the requester's free/busy is their hard busy |
| An Optical attendee's own credential is missing or wiped (`IdentityCredentialMissingError`), its refresh is rejected as a dead grant (the identity providers throw a typed `RefreshGrantRejectedError`: Google `invalid_grant`; Microsoft `invalid_grant` or `interaction_required`, i.e. Entra MFA or Conditional Access; no message matching), the provider denies access (`CalendarAccessDeniedError`), or the Microsoft kill switch is on (`ProviderDisabledError`) | calendar-only, `reason: "credential_unavailable"`, also listed in `degraded`. Log `meeting_find_attendee_degraded {reason, cause}`, no address. Checked once at classification and again on any of these errors while pricing |
| Any other error from an attendee's credential | the find fails (500) |
| `MEETING_FIND_ATTENDEE_HOURLY_CALLS`: an Optical participant's credential (the requester's included) already served that many attendee calls in the rolling hour (`meeting_find_attendee_read` plus `group_move_attendee_read`), for any requester | `limited: true` on them and their address in the top-level `limited`: the free/busy query on their meetings' guests is skipped, so their own meetings price frozen (slightly over-pricing slots over them). The window read still runs |
| `MEETING_FIND_REQUESTER_HOURLY_CALLS`: rows whose actor is the caller (the delegate under act-as) | `429 rate_limited` + `Retry-After: 60`, before any provider call |
| A limit unset or unparseable | the default; a negative value is 0 |

Also:

- Both hourly limits (and the find limit) count rows **before** this find's
  rows are written, so a burst of concurrent finds can overshoot a limit by
  the size of the burst.
- **The attendee limit is not a cap.** `limited` skips only the guest free/busy query. Every find naming the person still reads their window (one call per local week, twice under fan-out). Calls on one person's credential are bounded only by the sum, over every member who can read their free/busy, of that member's `MEETING_FIND_REQUESTER_HOURLY_CALLS`, plus, with group-cost moves on, the reads of every organiser's placements (at most `GROUP_MOVE_HOURLY_LIMIT` placements per organiser per hour, each reading an attendee about twice per week; they never spend the requester limit). One member can make a readable colleague `limited` for every requester for the rest of the hour: about 20 finds over 14 days at the defaults, 10 under fan-out. That prices the colleague's meetings frozen for everyone; it refuses nothing and discloses nothing.
- An attendee reached through a delegation pair (a principal whose calendar
  only a delegate's credential reaches) is read and priced on the same
  credential their own resolve uses: the standard credential route. Its `meeting_find_attendee_read` rows, and so the attendee limit, count against the principal, not the delegate whose credential served them.
- A renamed requester's old address (their subject, once they sign in under
  another address) is treated as an ordinary attendee, since it may now be
  someone else's.

### A find writes nothing

A find prepares each Optical participant's week with
`prepareResolveProblem(…, {readOnly:true})`
(`worker/src/planning/prepare-problem.ts`), one problem per local week the
window touches. Apart from credential refreshes (below), it writes no D1 row and no calendar event: the recurrence
sweep, owned-meeting sync and completion reconcile run as compute-only twins
whose results are overlaid in memory. Meeting events are not tagged. The sync
token, movable verdicts and the R2 problem capture are not stored. A person
needs no `calendar_sync` row, and the window is read plainly
(`{syncToken:false}`, no Microsoft delta). A fully-past week returns "no
problem" before any provider read.

Provider calls per person per week: one window read, plus one free/busy query
on their movable meetings' guests (skipped for a `limited` participant, whose
meetings then price as frozen). Log lines from the prepare carry
`trigger:"find"`; its debug lines are `dbg_prepare_*`, never `dbg_resolve_*`.

The only writes a find makes are its audit rows (§"Audit rows") and what any use of a grant writes: the access-token cache of each credential it reads with (the delegate's on a delegated route), and on Microsoft the rotated refresh token. The rotation runs under the same CAS as every refresh, so a find racing a rebind or sign-in never restores or overwrites a replaced credential. It makes no
proposed plan, no `solver_calls` row, no mail and no calendar write; the
what-ifs call the engine's pure entry point (`solveProblem`), which records
nothing.

Caveat: the overlay assumes the tasks read returns rows in rowid order (local
D1 uses the `tasks_owner` index). If prod D1 picks another index, only the
task order in the problem can differ, never the task set.

### Search and pricing

1. **Window.** The client resolves "this week" into explicit `window.start`
   and `window.end` (ISO with an offset) plus `durationMinutes`; Optical never
   parses language. A start already past is searched from now.
2. **Candidates.** 15-minute starts inside the window, inside every Optical
   participant's business hours in their own effective tz (calendar-only
   attendees use the requester's hours), at least
   `MEETING_FIND_MIN_NOTICE_MINUTES` from now, and clear of everyone's hard
   busy: calendar-only attendees' free/busy, and for an Optical participant
   their pinned tasks and frozen events (their movable chunks and meetings are
   *not* busy). The free-time computation is the one the booking page, the
   poll grid and owned-meeting displacement share
   (`worker/src/planning/free-time.ts`).
3. **Estimate and shortlist.** Each candidate gets a cheap estimate per
   Optical person, in objective units: the meeting's own fit
   (`meetingFitAt`, the engine's fit definition × their
   `time_of_day_fit_per_15min`), plus the slots of their movable chunks and
   meetings under the candidate × `churn_per_15min_moved` × the chunk's churn
   multiplier, plus the meeting minutes that local day over the `meeting`
   context's `max_minutes_per_day` × `over_daily_cap_penalty_per_15min`.
   Calendar-only attendees add 0. The best K (`MEETING_FIND_SHORTLIST`) are
   kept; ties spread round-robin across days instead of filling the earliest
   morning.
4. **Exact what-ifs, one leaf per person.** A find prices each Optical
   participant in one leaf, `pricePerson`, which takes that person and all K
   shortlisted slots. It runs one baseline per local week, then one in-worker
   engine solve per slot (`solveProblem`, whatever `SOLVER_ENGINE` says;
   nothing recorded), with the meeting as a pinned, must-include `meeting`
   task, best estimate first.
5. **Leaves and shared meetings.** Leaves run in-process one after another
   (or over RPC, §"Fan-out"). A meeting one participant organises and another
   attends is matched by iCalUID plus the occurrence's start (Google shares
   one iCalUID across a series) and priced organiser-first, in two waves: the
   attendee's leaf gets, per candidate, where the organiser's solve put that
   meeting as a pin. A cycle freezes one meeting, chosen by subject order, and
   logs `meeting_find_shared_cycle {count}`. If the organiser's slot wasn't
   solved exactly, the attendee stays on their estimate for that slot
   (`certified: false`). A shared meeting the organiser's leaf finds frozen is
   still pinned for its attendees at its current slot.

What each what-if can come back as:

| Outcome | The person's number for that slot |
|---|---|
| `OPTIMAL` | exact, certified |
| `FEASIBLE` (node cap or pass guard) | exact, person `certified: false` |
| `PASS1_FALLBACK` | the estimate (the pass-1 objective is noise), `certified: false` |
| The meeting is demoted (MUS couldn't place the pin), or the week plus the meeting is unsat while the week alone is SAT | **infeasible**: the slot is removed for everyone; its drop penalty is never priced as a cost |
| `solveProblem` throws | the estimate, `certified: false`, log `meeting_find_whatif_error {person}` |
| The baseline is unsat, throws or is only `PASS1_FALLBACK` | every slot of that week on estimates, `certified: false`, log `meeting_find_person_unsat {person, cause: unsat\|error\|pass1_fallback}`; the find still answers |
| Not reached before the leaf's wall ran out | the estimate, `certified: false` |

`person` in these lines is a sorted-subject index; no `meeting_find*` log
line carries a title or an address.

### Budget and `certified`

- `MEETING_FIND_WALL_BUDGET_S` (default 20) covers the whole find, the
  provider reads included. The master prepares everyone first (the candidate
  grid needs every busy set): every person at once (each person's weeks one
  after another), then handles the results in request order. Each leaf then
  gets what remains / number of Optical participants, so the alphabetically
  last attendee isn't the one always priced from estimates. If the
  requester's own prepare fails, the attendees' calendars have still been
  read, and those reads are audited (they count toward the hourly limits).
- `MEETING_FIND_PASS_TIME_LIMIT_MS` (default 300) guards every engine pass
  (pass 1, pass 2 and the demotion layer), and each pass is capped at 2 000
  nodes (a code constant). Slots a leaf doesn't reach keep their estimate.
- `certified` is per person: every number came from an OPTIMAL solve (the
  baseline's included). It is false after an estimate fallback or a FEASIBLE
  solve. The top-level `certified` is the AND, so prefer options where
  everyone is certified.
- Under the 2 000-node cap the demotion layer can misjudge a slot (remove a
  slot that was placeable, or keep one that wasn't); this is accepted v1
  noise.
- With the pass guard live, two identical finds on a medium or heavy week can
  differ, and so can fan-out on vs off (CPU contention). Only node-budgeted
  runs are bit-reproducible (the vitest determinism tests set an unbounded
  wall).

### Ranking (`normalised_sum`)

`MEETING_FIND_COST_POLICY` (default `normalised_sum`) names the group cost
policy (`worker/src/meeting-placement/policy.ts`). An unregistered value logs
`meeting_find_policy_unknown` and falls back to `normalised_sum`. For each
Optical person p and candidate slot s, from the component deltas against
p's baseline week:

```
d_p(s)  = (Δdrop_p(s) − min_s Δdrop_p(s)) / base_drop_penalty_p
          (priority_unit_p when the base is 0; 1 when both are 0)
r_p(s)  = Δlateness + Δfit + Δchurn + Δdaily_cap + Δstreak_cap + Δpreferred_window
n_p(s)  = clamp((r_p(s) − min_s r_p(s)) / width_p, 0, 1), and 0 when width_p = 0
width_p = (worst − best meeting-curve fit over the window's in-hours starts)
            × time_of_day_fit_per_15min
          + durationMinutes/15 × churn_per_15min_moved

drops(s) = Σ_p d_p(s)    first key, smaller wins
total(s) = Σ_p n_p(s)    second key
```

Options are ranked by `drops` first (fewer base drops wins), then by
`total`. A slot that drops a task always ranks behind every slot that drops
nothing, as the engine itself never trades a drop for a move. Both terms are
anchored at the person's best *observed* slot, so a noisy baseline's
constant offset never changes the ranking, and a negative Δ needs no special
case. `width_p` is what one meeting can cost that person in fit and
displacement, from their own context config and weights; a cascade costing
more clamps to 1, so one extreme weight can't veto every slot. Calendar-only
attendees add nothing. An estimate (a slot not solved exactly for that
person) ties the person's best exact drop on the drops key and never beats
it; the response still shows the estimate's own numbers.

### Fan-out (`MEETING_FIND_FANOUT`)

Fan-out: `MEETING_FIND_FANOUT` (default "false" in every env; exactly "true"
enables) prices each Optical participant's leaf over `ENGINE_RPC`
(`EngineRpc.pricePerson`), one call per person carrying all K slots. It
engages only with at least 2 Optical participants and a bound `ENGINE_RPC`;
the entrypoint refuses unless `MEETING_FIND_ENABLED` and
`MEETING_FIND_FANOUT` are both "true". The leaf reads that person's calendar
itself (audited as attendee reads); a leaf with no slots left runs
in-process. Waves still run in order. A leaf that fails, is refused, times
out (its budget + 2 s) or answers wrongly is re-run in-process within what
remains of its wave's budget; the find still answers. One line per find:
`meeting_find_fanout {leaves, rpc_failed, wall_ms}`. Under node-only budgets,
and if nobody's calendar changes during the find, the flag changes wall
time, never the answer. Each RPC leaf re-reads its person's calendar, guest
free/busy and Optical rows seconds after the master, on its own clock, so a
change in between can change that person's numbers. A shared meeting the
organiser's leaf finds frozen is still pinned for its attendees at its
current slot.

**Kill switch.** `EngineRpc.pricePerson` refuses
(`meeting_find_fanout_disabled`) when either `MEETING_FIND_ENABLED` or
`MEETING_FIND_FANOUT` is not "true"; the master re-runs that leaf
in-process, so turning either off stops RPC pricing at the next call with no
failed finds. Before any read, the entrypoint also refuses (`meeting_find_leaf_refused`) a person who isn't an active party (an active users row, and a member under the allow-list, else `delisted_skip {path: "meeting_find_leaf"}`), and a window that is empty or longer than 14 days. It clamps the wire budget to this deployment's. The master re-runs a refused leaf in-process. The leaf writes no audit row: the master records the calls it reports. Nothing a leaf returns carries a title: the wire request
carries no prepared problem (those hold titles), and `PersonPricing` is
numbers, counts, slot instants and `certified`.

The smoke's `--fanout` step compares two fan-out runs with each other, not
fan-out with in-process: that the flag never changes the answer rests on
the vitest determinism test (`test/meeting-placement/leaf-rpc.test.ts`,
"fan-out on and off give byte-identical results").

### The API

**`findMeetingTime`** (`POST /v1/meeting-find`, `scheduler:read`):

```jsonc
// request
{ "attendees": ["fred@example.com", "jim@example.com"],  // 1–8 addresses
  "durationMinutes": 30,                                 // 15–480, multiple of 15
  "window": { "start": "…+10:00", "end": "…+10:00" },   // ≤ 14 days, not wholly past
  "maxOptions": 3 }                                      // 1–5, default 3
// 200
{ "token": "<opaque, 15 minutes>", "certified": true, "policy": "normalised_sum",
  "options": [ { "start": "…Z", "end": "…Z", "drops": 0, "total": 1.42,
    "attendees": [
      { "email": "me@example.com", "kind": "optical", "role": "requester", "certified": true,
        "limited": false, "source": "exact", "fit": 150, "churn": 450, "drop": 0,
        "moved": 2, "dropped": 0, "normalised": 0.61, "drops": 0 },
      { "email": "jim@example.com", "kind": "calendar_only", "reason": "not_member" } ] } ],
  "limited": [], "degraded": [] }
```

Options are sorted by `drops`, then `total`. Per Optical person: `fit`,
`churn` and `drop` are the raw component deltas against their baseline week
in their own objective units; `moved` and `dropped` count their items that
move or drop; `normalised` is n_p and `drops` is d_p; `source` is `exact` or
`estimate`. The requester is listed too (`role: "requester"`). `degraded`
lists `{email, reason: "credential_unavailable"}`; `limited` lists the
addresses priced with their meetings frozen.

**`bookMeetingTime`** (`POST /v1/meeting-find/book`, `scheduler:write`):
`{token, optionIndex, title, location?, addMeet?}` → `{eventId}`. It re-reads
the slot's free/busy for every attendee through the requester's calendar
access and refuses only busy that is **new** since the find: the token
records, per option and attendee, the busy intervals the find saw (merged),
such as an Optical attendee's movable chunk priced as churn, and book
answers `409 slot_unavailable` when any part of an attendee's re-read busy
within the slot isn't covered by them. A malformed or old-shape token entry
counts as nothing known (any busy refuses, free books). It doesn't re-score
cost. It then
creates **one** event on the requester's calendar, the requester as
organiser, every attendee invited (`sendUpdates=all`, the provider mails the
invitations), optional video link (`addMeet`), stamped `optical_deployment`
as usual plus the private `optical_find` = the find id. No `bookings` row, no
`claimSlot`, nothing written to any attendee's Optical state (D1). Calendar
invites aren't counted by the outbound mail cap.

**The token chain.** The find's token is a `purpose: "meeting-find"`
capability (`worker/src/auth/capability.ts`), HMAC-signed, never stored. It
carries the requester's subject, the sorted attendee list, the window, the
duration, the offered options' slots, the find id, the requester's identity
anchor and, per option and attendee, the busy intervals the find saw
(merged); it expires 15
minutes after the find. Book checks, in order: signature and expiry
(`401 invalid_token`), that the token was minted for this requester (`403
invalid_token`), that the identity anchor still holds (a rebind since: `401
invalid_token`), the index (`400 invalid_option`), whether this find was
already booked, that the slot hasn't started, then the free/busy re-read.

**Idempotent per find.** Before the re-read, book reads the requester's
calendar over the find's window for an event carrying this find's
`optical_find`. The same option again (a retry) answers 200 with that
event's id and creates nothing (no new audit row); another option of an
already-booked find is `409 already_booked`.

**Agent-confirm.** `bookMeetingTime` is a gated op (§S "Agent-confirm"):
for a client listed in `AGENT_CONFIRM_CLIENT_IDS`, book first checks the
token and the index (the same 401/403/400), then answers `202
awaiting_confirmation` and emails a single-use link; nothing is read or
created until the user confirms. The confirm page shows the title, location,
video call, the attendees, the slot in the owner's tz with the duration, and
when the find's options expire. Confirming re-checks `MEETING_FIND_ENABLED`
and runs the same book core. **A confirm clicked after the token's 15
minutes books nothing**: the replay answers "this meeting-find result has
expired … find a time again" (the pending action itself lives 24 h, the
token doesn't). The find op is a read and is never gated.

**Act-as** (§T). Under `Optical-On-Behalf-Of` the owner is the requester:
the D2 read, the requester's own weeks and the booked event use the owner's
calendar through the **actor's** own credential (SR-51: never the owner's
own grant or another assistant's; an `ENGINE_RPC` leaf for the requester
carries the actor and re-checks the pair through `resolveActorRoute`), and
the token is minted for the owner (a token from a find for another owner is
`403 invalid_token`). So attendees who share free/busy with the owner but
not with the assistant read as unreadable: `422
attendee_availability_unknown` (retry without them, or have the owner run
the find). If the actor's pair can't carry the read (no longer active, or
the actor's credential unusable) the answer is `409
identity_credential_missing`. The limits key on the
actor: the hourly find limit and `MEETING_FIND_REQUESTER_HOURLY_CALLS` count
the delegate's rows. Audit rows carry subject = owner (attendee for the read
rows), actor = delegate, and both ops (POST) also write `acted_for`.
Agent-confirm mails the actor, as for every gated op.

| Status | Code | Op | When |
|---|---|---|---|
| 400 | `invalid_window` | find | end ≤ start, longer than 14 days, or end not after now |
| 400 | `too_many_attendees` | find | more than 8 |
| 400 | `invalid_option` | book | `optionIndex` isn't one of the token's options |
| 400 | `validation_failed` | both | a malformed body |
| 401 | `invalid_token` | book | malformed, expired (15 minutes), or the requester's identity rebound since the find |
| 403 | `invalid_token` | book | the token was minted for another requester (under act-as, not this owner) |
| 403 | `feature_disabled` / `insufficient_scope` | both | flag off / scope missing |
| 409 | `slot_unavailable` | book | the slot has started; an attendee became busy there since the find; or an attendee's free/busy can't be read now (`unreadable` lists them). Nothing created |
| 409 | `already_booked` | book | this find was already booked at a different one of its options (the same option again returns that event's id, 200, and creates nothing) |
| 409 | `identity_credential_missing` | both | the requester's calendar credential is gone (e.g. after an admin rebind); sign in again. Log `credential_missing_skip {path: meeting_find \| meeting_find_book}` |
| 422 | `attendee_availability_unknown` | find | `{unreadable}`: the requester can't read those attendees' free/busy |
| 422 | `no_common_slot` | find | no slot in the window suits everyone |
| 429 | `rate_limited` | find | `MEETING_FIND_HOURLY_LIMIT` finds per actor, or `MEETING_FIND_REQUESTER_HOURLY_CALLS`; `Retry-After: 60`. Nothing was read |
| 503 | `availability_read_failed` | both | the free/busy read failed temporarily (throttled, a provider error, or a network error); `Retry-After: 60`. Nothing created |
| 202 / 503 / 429 | `awaiting_confirmation` / `confirmation_unavailable` / `too_many_pending_actions` | book | agent-confirm (§S) |

### Audit rows

All in `audit_log`, `source = 'api'`, counts as rows (no detail column, no
migration):

- **`meeting_find`**: one per find that passes validation and the hourly
  find limit, written **before** any provider call (subject = owner, actor =
  caller). A find later refused (422, 429 on the call limit, 503) or with no
  common slot still has its row, and it counts toward
  `MEETING_FIND_HOURLY_LIMIT`.
- **`meeting_find_attendee_read`**: one row **per provider call** made on an
  Optical attendee's credential (subject = the attendee, actor = the caller):
  each week's window read and guest free/busy query, from the master's
  prepare and, under fan-out, again from that person's RPC leaf. Both call
  limits are `COUNT(*)` over these rows in the rolling hour (the attendee
  limit adds `group_move_attendee_read`, below). The requester's
  own reads, and the D2 read (on the requester's credential), aren't
  counted. A failed insert is logged (`recordAttendeeRead failed {calls,
  error}`) and swallowed. Group moves write the same rows under their own
  action, `group_move_attendee_read` (§J "Group-cost moves"). The attendee
  call limit counts both actions; the requester limit counts only
  `meeting_find_attendee_read`.
- **`meeting_find_book`**: one per event created (subject = owner, actor =
  caller). An idempotent re-book writes none.
- **`acted_for`**: under act-as, for both ops, by the middleware (§T).

The rolling-hour counts scan by the `created_at` index; there's no composite
index on `(actor, action, created_at)` or `(subject, action, created_at)`
yet.

### Log lines

The `meeting_find*` lines carry counts, ids and indexes, never an address or
a title.

| Line | Fields | When |
|---|---|---|
| `meeting_find` | `findId`, `attendees` (participants other than the requester), `optical` (Optical participants, the requester included), `options`, `certified`, `waves` (leaf waves run: 2+ when an Optical organiser's shared meeting is priced before its Optical attendees, D12; 0 when nothing was priced), `shared` (shared meetings in the wave order) | every find that reached pricing, also with 0 options (then `422 no_common_slot`) |
| `meeting_find_booked` | `findId`, `eventId`, `attendees` | an event created |
| `meeting_find_attendee_degraded` | `reason: "credential_unavailable"`, `cause` (`identity_credential_missing`, `calendar_access_denied`, `provider_disabled`, `refresh_invalid_grant`, which is any `RefreshGrantRejectedError`, so `interaction_required` too) | an attendee degraded to calendar-only |
| `meeting_find_freebusy_unavailable` | `attendees` (the count of retryable results; every attendee queried when the read threw), `error` (the thrown error's name, never its message; only on a throw) | the `503 availability_read_failed` path of find and of book (book logs it on a throw and on a throttled result) |
| `meeting_find_person_unsat` | `person`, `cause` (`unsat`, `error`, `pass1_fallback`) | a baseline that can't anchor Δs |
| `meeting_find_whatif_error` | `person` | a what-if threw |
| `meeting_find_shared_cycle` | `count` | shared meetings frozen to break a cycle |
| `meeting_find_policy_unknown` | `name`, `fallback` | an unregistered `MEETING_FIND_COST_POLICY` |
| `meeting_find_fanout` | `leaves` (leaves sent over RPC), `rpc_failed`, `wall_ms` | once per find that used the RPC runner |
| `credential_missing_skip` | `path: meeting_find` / `meeting_find_book` | `409 identity_credential_missing` |
| prepare lines (`meeting_promotion_refused`, `resolve_window_shed`, `dbg_freebusy_failed`, …) | add `trigger: "find"` | a find's read-only prepare |
| `dbg_prepare_fully_past`, `dbg_prepare_read_only` (`tasks`, `external`, `promotedMeetings`, `providerCalls`) | add `trigger: "find"` | `DEBUG_LOG="true"` only; like every `dbg_resolve_*` line they carry the person's subject |

### What the numbers disclose (D8)

The response gives, per option and per Optical attendee, fit, churn and drop
cost, how many items move and drop, and the normalised contribution; never a
task or event title, and never the times of the moved items. Attendees'
tasks, titles and weights are used in-process only (a string scan of the
result in the tests pins this, on the RPC payload too).

**Accepted leak (D8).** The numbers reveal more than free/busy. Anyone who can read a colleague's free/busy can learn the following slot by slot (a window can hold one slot; 20 finds an hour each):

1. whether a busy block is movable Optical work (a chunk, or a movable meeting they organise: the slot is offered with `churn > 0` or `moved ≥ 1`) or hard (not offered, `422 no_common_slot`);
2. how full their week is (`moved`, `dropped`, `drop`);
3. their meeting fit curve and `time_of_day_fit_per_15min` (`fit` across slots);
4. roughly how many guests a movable meeting under the slot has (`churn` scales with the non-declined guest count, capped by `MEETING_CHURN_MULTIPLIER_CAP`);
5. that a busy block is a meeting another Optical participant of the find organises (D12);
6. from `kind`/`reason`, whether the address is an active member here and whether their grant works now (`not_member` never says which case).

It never yields a title, the time of a moved item, or anything about someone whose free/busy the requester can't read. That is the explicit D8 choice, a known property.

**Uncertified people (client guidance).** About 30% of what-ifs are
uncertified at any budget, nearly all-or-nothing per person's week, so with
2–3 Optical attendees most finds have at least one uncertified person whose
numbers carry noise of the order of the signal. Clients should prefer
options where every attendee is `certified`, and read an uncertified
person's `normalised` as approximate. The op descriptions say the same.

### The found meeting is frozen unless displaced

A found meeting is imported as an owned meeting, but every resolve holds it
in place with movable verdict `group_placed`, so the organiser's own replans
never move it for fit. With `GROUP_COST_MOVES_ENABLED` off an overlapping
later invite merges with it into one busy block and it never moves. With the
flag on it is **frozen unless displaced**: when the organiser's hard busy
comes to overlap it (past `FOUND_MEETING_MIN_NOTICE_MINUTES`, outside the
commit-stability hold), the resolve re-places it at group cost in the same
week and the plan moves it, still with verdict `group_placed`; with no common
slot it stays and the organiser gets an unresolved-clash notice (below);
with an attendee it can't read it stays and warns
`attendee_availability_unknown`. §J "Group-cost moves".

Mechanism: the promotion filter in `prepare-problem.ts` holds any event with
`optical_find` in its private extended properties out of the movable set
before the free/busy query, in both prepare modes (§J "Movable verdict
reasons"). Without the freeze every RSVP would change the organiser's copy,
replan the organiser's week, and re-place the meeting at organiser-only cost.
A frozen found meeting is never offered by the booking page (its verdict is
negative). `optical_find` is not stripped for another deployment's stamp
(§I), so every deployment freezes it. Without `OWNED_MEETINGS_ENABLED` the
meeting isn't imported at all and is ordinary busy time.

### Unresolved clash

With `GROUP_COST_MOVES_ENABLED` on, a displaced meeting (a found meeting, or
an ordinary one with an Optical attendee) for which no time in the
resolve's week works for everyone (every grid start was priced:
`no_common_slot`; an all-infeasible shortlist with starts left untried is
`shortlist_infeasible`, which takes the fallback silently, §J) does what it
did before (a found meeting
stays frozen; an ordinary one takes the organiser-only move if its mask
allows, else stays) and the plan warns `"<title>: unresolved_clash"` in
`body.warnings`. Every user-facing surface calls it an **unresolved clash**:
the `POST /v1/resolve` response, the replan email and the accept page, which
name the meeting, say no time this week works for everyone, and give the
remedy (below).

**The notice is mailed even on an empty diff, once per clash.** The webhook
replan (Google push, Microsoft push and poll, `replanNow`) and the Monday
cron mail a clash even when the plan has nothing else to accept: a notice
with no accept link and no Accept button, subject `Scheduler: unresolved
clash for "<title>"`. Only a clash whose fingerprint differs from the
meeting memo's `warned_fingerprint` is mailed. Each send first claims its new
clashes (a compare-and-set on the value read, on `$.group_placement` only,
`updated_at` untouched), and releases them when the mail didn't go out, so
two concurrent replans can't mail one clash twice and a failed send is
retried by the next replan. A failed notice logs `clash_notice_failed
{error}` (by name only) and leaves the week a quiet `no_diff`, so the other
weeks and the sync-token save still run. A plan with other changes is mailed
as before and claims its clashes too. An ordinary empty diff still sends
nothing, and the API resolve sends nothing. While the clash is remembered
(the memo, `GROUP_MOVE_REUSE_MINUTES`) every resolve repeats the warning
with the stored fingerprint without pricing again, so the notice isn't sent
twice; a clash with different blocks is a new clash and mails again (so
does one whose blocks the organiser edited, and every live clash after a
hashing-key rotation, since the fingerprint is keyed). The notice is mail
to the user, so the outbound cap doesn't apply. Push and poll replans and the
Monday cron send it through the notification provider only (the user's own
mailbox, or under delegated access §T's background mail route), with no
system-mail fallback (one sender, `group-moves/clash-mail.ts`).

**`replanNow`** sends the notice through the plan-mail path: it counts
toward the 20 pending actions and uses the system-mail fallback when the
user's mailbox send fails (static copy with the remedy, naming the meetings'
local start times, never a title). Its notice marker has its own payload key
and is consumed once sent, so it never dedupes a later accept email of the
same plan. On a week with only a notice the response is `{replanned: false,
reason: "no_diff", email_sent, email_skipped?}` (`email_skipped`:
`too_many_pending_actions` or `undeliverable`; the next replan tries again);
`email_sent` is absent on a `no_diff` with no notice due.

**The remedy: cancel and rebook.** There is no search of other weeks and no
reschedule mode. The organiser, or their assistant, books the meeting again
in another week with the same people and cancels this one:

1. Read the attendees off the meeting's task row: `meeting_attendees` (§J,
   written with `GROUP_COST_MOVES_ENABLED` on, which an unresolved clash
   implies; declined and optional ones included; hidden from a delegate
   without private-event access on a private meeting).
2. `findMeetingTime` over a later week, then `bookMeetingTime` (where
   `MEETING_FIND_ENABLED` is on). The new meeting is a found meeting.
3. `cancelMeeting` on the original (§J "Cancelling a meeting").

With `MEETING_FIND_ENABLED` off (prod and the trial today) the notice says
only "book it again in another week and cancel this one". The rebook doesn't
carry over the original's description, attachments, conferencing link
(`bookMeetingTime` takes a title and optionally a location and `addMeet`) or
the attendees' RSVPs.

### Smoke (`bin/meeting-find-smoke.py`)

`bin/meeting-find-smoke.py` (smoke envs only; refuses prod and trial). Needs
`MEETING_FIND_ENABLED` and `OWNED_MEETINGS_ENABLED` on and A and B tokens in the
shell. C is the calendar-only attendee: `[google].c` in the smoke config
(`C_EMAIL` overrides). It must have **no Optical account on the target**, and
other ladders sign C in, so S1 offboards it (A must be an admin on the
target), in every mode. That destroys C's tokens: re-mint `<provider>:c`
afterwards. The smoke runner marks the slot dead, runs the ladder after
every other run that needs C, and offers C's sign-in when the queue drains. The run sets up the free/busy sharing itself. When A can't read
B's or C's free/busy, it grants A `freeBusyReader` on that calendar and
revokes it at cleanup. A share that already existed stays. The sentinel reads
`regsmoke-mf-g<b|c|bc>-<ts>` when the run made grants, so a `--skip-to`
resume still revokes them. S1 waits for
a grant to show in A's free/busy read for 120 s on Google and 600 s on
Microsoft, where Exchange applies the org-default `calendarPermissions` change
slowly (`SHARING_PROPAGATION_TIMEOUT_S`, `bin/_smoke_lib.py`). A Microsoft
timeout names the My Organization setting and the same-tenant rule, not a
Google re-consent. B's grant uses B's own token. C has no Optical
account, so C's grant uses a token from a direct Google sign-in:

```bash
eval "$(op run --env-file=.env -- uv run bin/google-direct-login.py C)"   # exports C_GOOGLE_REFRESH
```

That needs a Google **Desktop app** OAuth client (any loopback port, no
redirect URI to register) in the Optical Google project, with `calendar.acls`
on its consent screen and C as a test user while the app is in Testing
(Google then expires the refresh token after 7 days: sign in again). Map its
ID and secret in `.env` as `GOOGLE_DIRECT_CLIENT_ID` and
`GOOGLE_DIRECT_CLIENT_SECRET`; the harness spends `C_GOOGLE_REFRESH` with
them. Without `C_GOOGLE_REFRESH` the run still works when A can already read
C, and otherwise S1 fails naming the sign-in. With `--provider microsoft`
C is `[microsoft].c` instead (the runner ignores `C_EMAIL` and
`C_GOOGLE_REFRESH` there): A reads C through Graph `getSchedule`, which
can't read a Gmail calendar, so C must be a mailbox in A's tenant whose
calendar's My Organization sharing is free/busy or more (the tenant
default); S1 fails naming that setting otherwise. `[microsoft].c` is also
meeting-smoke's and booking-smoke's signed-in C, so the Microsoft mode's S1
offboards it with A's admin token first (a deactivated account is not an
Optical party; 404 `unknown_subject` means it had none). That makes the run
token-destructive: the runner queues it last and offers the `microsoft:c`
re-mint afterwards. It seeds one 60-minute
task for B, titled `regsmoke-mf-<ts>`, in a blank week and commits it. It then finds over that chunk, checks the
no-titles scan and the 422s, books, waits for B's webhook replan, and checks
that A's replan keeps the meeting (`group_placed`). `--fanout` (dev,
`MEETING_FIND_FANOUT="true"`) repeats the find and tails for
`meeting_find_fanout`; `--no-tail` skips the tail. `--provider microsoft`
adds the cross-provider 422 (`CROSS_PROVIDER_EMAIL`). Both flags together
(the runner's `microsoft-fanout` mode) check fan-out with Graph leaves on the
Microsoft env; every toml block pins the flag `"false"`, so deploy that env
for the run with `--var MEETING_FIND_FANOUT:true` added to its deploy command,
and redeploy without it afterwards. A 202 on book stops
cleanly: confirm the email within 15 minutes, then run `--skip-to S3`. S1
first checks that A can read B's and C's free/busy (and that C is free), and
S3 checks the booked event carries the private `optical_find` stamp. On every
exit except the 202 stop (which keeps the seeded task for `--skip-to S3`), it
deletes the booked event, B's `regsmoke-mf-` tasks and chunk events, A's
found-meeting row, and every pending plan of A's and B's made since the run
started whose week holds the slot (the webhook replans included), and prints
anything it couldn't remove.

Steps, in run order (every find before the book, so a 202 resumes cleanly):

- **S1** seed B, check A's free/busy view of B and C, then seed a 30-minute
  meeting A organises with B a day off B's chunk (same local week in A's
  tz), which B accepts: A owns it as a movable meeting and B holds the same
  occurrence, a D12 shared meeting. A then finds with `[B, C]` over B's
  chunk: 200, B's sentinel title (which the shared meeting's title carries
  too) never appears in the raw response, and `wrangler tail` holds exactly
  one `meeting_find` line with `shared: 1` and `waves: 2` (A's leaf first,
  B's priced against A's landings). Every mode tails, so the runner needs
  `CLOUDFLARE_API_TOKEN`; under `--no-tail` the waves run but go unchecked,
  and the run says so. Cleanup deletes the shared meeting and A's imported
  row for it.
- **S2** option 0: B `kind: "optical"` with `churn > 0` (or `moved ≥ 1`),
  C `kind: "calendar_only"`, a token present.
- **S7** (`--fanout` only) the S1 find again returns the same option *set*
  (sorted starts, not byte-identity), and `wrangler tail` holds exactly one
  `meeting_find_fanout` line with `leaves == 2` (A and B; calendar-only C
  has no leaf) and `rpc_failed == 0`, and its `meeting_find` line shows the
  same 2 waves, now over RPC. A failed or refused leaf is re-priced
  in-process with the same answer, so the option set alone passes with
  fan-out broken: only these counts prove it ran. Under `--no-tail` the tail
  half is skipped and the run says fan-out is unproven. This compares two
  fan-out runs; it doesn't prove fan-out matches in-process (§"Fan-out").
  Every run prints the S1 find's client-side time (S7 adds its own and the
  server's `wall_ms`): compare a default run on a fan-out-off deploy with a
  `--fanout` run.
- **S5** an address A can't read (`UNREADABLE_EMAIL`, default
  `optical-smoke-unreadable@example.com`) → `422
  attendee_availability_unknown` listing it.
- **S6** (`--provider microsoft` only) a cross-provider attendee
  (`CROSS_PROVIDER_EMAIL`, a Google address) → the same 422.
- **S3** book option 0 → 200 `{eventId}`; the event is on A's calendar at
  that slot with B and C invited, stamped `optical_find`.
- **S4** within 240 s, B's latest plan moves the chunk off the meeting slot.
- **S8** B accepts the invite; a direct resolve of A's week (not
  `replan-now`, so no email) shows the found meeting's row with
  `movable_verdict.reason == "group_placed"`, still on its slot.

**Group-cost moves, S9–S14** (§J "Group-cost moves"). They run only where
the deployment has `GROUP_COST_MOVES_ENABLED` and `OWNED_MEETINGS_ENABLED`
both `"true"`, read off the Workers settings API as `engine-smoke` does;
otherwise each is a SKIP naming the flag, and a settings read that fails
fails them. One `wrangler tail` serves them all (each step reads its own
window of `group_move` lines; `--no-tail` skips the log halves and says so).
Live tail delivery lags the invocation, so every tail check (S1, S7, S9–S14)
re-reads the tail until the step's lines are in, up to 45 s in all (the
first read after a 5 s flush; `await_tail`), then judges what it holds; S13's "no
`commit_group_move_stale`" waits the whole 45 s. A line with no `reason`
key (a copy that drops nulls, as Workers Observability does) reads as
`reason` null.
Each seeds its own blank week, except S9, S10 and S13, which reuse S3's found
meeting. The webhook replan that settles a calendar change may decide and
stamp the memo before the step's own API resolve, so S10–S12 accept a fresh
decision from any trigger in the step's window and the API resolve's line
fresh or reused (a reused hold logs `reason` null).

- **S9** (Google only; the harness doesn't toggle Exchange sharing) A's
  blocker over the found meeting and B's share with A revoked (only a share
  the run made): A's resolve leaves it frozen; tail `group_move {displaced,
  found, fallback, attendee_unreadable}`. B's share is restored before S10.
- **S10** B readable again: A's resolve moves the found meeting off the
  blocker; the row's `group_placement` is `{kind: "displaced", from, to}`;
  tail `move`; D1 has `group_move` audit rows. A second resolve puts it at
  the same slot with a `reused: true` line and no new audit row.
- **S11** B's committed chunk K in a new week, an A–B meeting a day off it,
  and A blocked everywhere but K: the displaced meeting moves onto K, a slot
  today's mask excludes.
- **S12** A's must-fit task on the meeting's slot and blockers everywhere
  but that slot and the next half hour, where B has a must-fit task: A's
  solve proposes the move, the group refuses it (B would drop a priority-100
  task); memo `kind: "fit"` with `to == from`, tail `{fit, ordinary, hold,
  stay_wins}`.
- **S13** commits S10's and S11's moves: the events land with their
  attendees and the `optical_find` stamp, no `commit_group_move_stale`; B's
  webhook replan moves K off S11's meeting; a further resolve moves neither.
- **S14** a found meeting (B, C) in a new week with A's whole week blocked:
  the resolve warns `"<title>: unresolved_clash"` and keeps it; exactly one
  notice in A's sent mail (a webhook replan of the same clash sends none,
  and a tail line proves it ran); then the remedy: `meeting_attendees` off
  the row, a find and book in a later week, `cancelMeeting` on the original;
  the original is gone and the new event invites the same people.

S14 reads A's sent mail, so A's token needs `gmail.readonly`
(`GOOGLE_GMAIL_READ_SCOPE_ENABLED`) or, on Microsoft, `Mail.Read`
(`MICROSOFT_MAIL_READ_SCOPE_ENABLED`): enable it on the target and re-mint
A. S13's commit and S14's book and cancel need an ungated client (a 202
skips the step; nothing is resumed). The tails, the flag read and S10's D1
audit check need `CLOUDFLARE_API_TOKEN`; `--wrangler-env` defaults to the
env that owns `D1_DATABASE_ID` (INF-02). Cleanup also removes every event a
group step created, A's rows for the run's meetings and S12's task, and the
pending plans of every week the run used. A `--skip-to` resume now takes
only the S1 sentinel and the S3 booking.

Env (tokens only from the shell): `SCHEDULER_URL`, `D1_DATABASE_ID`,
`A_BEARER`/`A_REFRESH`/`A_EXPECTED_EMAIL`, the same for `B_`, `C_EMAIL`
(the runner defaults it to `[google].c`, or `[microsoft].c` in the Microsoft mode), optional `C_GOOGLE_REFRESH` with
`GOOGLE_DIRECT_CLIENT_ID`/`GOOGLE_DIRECT_CLIENT_SECRET`, optional `UNREADABLE_EMAIL`, `CROSS_PROVIDER_EMAIL` (Microsoft; the runner
defaults it to its Google A address), and `CLOUDFLARE_API_TOKEN` +
`SMOKE_WRANGLER_ENV` for the `--fanout` tail. The smoke runner lists it as
`meeting-find-smoke`. Offline checks: `uv run bin/meeting-find-smoke.py
--self-test` and `uv run bin/test_meeting_find_smoke_guard.py -q`.

Locally (§D "Local target"; no sign-in, no `op`, no Cloudflare token: the
S1/S7 and group-step log checks read the launcher's sink, the group posture
is the launcher's `/__local/vars` and S10's audit check reads the stack's
D1), S1–S14 on both providers (the smoke deployments' env blocks have
`GROUP_COST_MOVES_ENABLED` and `OWNED_MEETINGS_ENABLED` on; S9 skips on
Microsoft), with
the cast's C as the calendar-only attendee (S1 offboards it on the stack),
C's direct Google token minted headlessly by the campaign, and the Google A
as the Microsoft run's cross-provider attendee. `--fanout` needs
`MEETING_FIND_FANOUT` on, which no env block sets:
```bash
uv run bin/local-smoke.py --provider both "meeting-find-smoke.py --provider {provider}"
uv run bin/local-smoke.py --provider both --flag MEETING_FIND_FANOUT=true \
  "meeting-find-smoke.py --provider {provider} --fanout"
```

```bash
op run --env-file=.env -- uv run bin/meeting-find-smoke.py > /tmp/mf.log 2>&1
op run --env-file=.env -- uv run bin/meeting-find-smoke.py --fanout > /tmp/mf-fanout.log 2>&1
op run --env-file=.env -- uv run bin/meeting-find-smoke.py --provider microsoft > /tmp/mf-ms.log 2>&1
op run --env-file=.env -- uv run bin/meeting-find-smoke.py --provider microsoft --fanout > /tmp/mf-ms-fanout.log 2>&1
```

Group-cost runs (S1–S14 with the flag on): dev with the default command
above, and `--provider microsoft` against a Microsoft deployment (S9 skips
there).

### Known v1 limitations

- **Addresses only.** There's no directory or name lookup yet; the client
  passes addresses (the directory search ships later behind its own flag).
- **Calendar-only attendees' hours.** They are held to the requester's
  business hours; their own working hours (Graph `workingHours`) aren't read.
- **The found meeting moves only when displaced.** It never moves for fit.
  With `GROUP_COST_MOVES_ENABLED` off, a found meeting whose slot later
  overlaps new hard busy stays put and the conflict shows as one merged busy
  block (no UNSAT); with it on it moves at group cost within the resolve's
  week, or stays with an unresolved-clash notice (§"Unresolved clash").
- **Out of scope:** attendees on another Optical deployment contributing
  their Optical cost (they are calendar-only); optional attendees, recurring
  meetings, flexible duration; falling back to a meeting poll on
  `no_common_slot`; choosing the policy per request.
- **The demotion layer under the node cap.** With 2 000 nodes per pass the
  MUS layer can misjudge whether the meeting is placeable in someone's week,
  removing a slot that was fine or keeping one that wasn't (accepted noise).
- **Row order.** The read-only overlay assumes the tasks read returns rows
  in rowid order (§"A find writes nothing"); another index can change only
  the task order in the problem.
- **Limits overshoot.** All three hourly limits count before this find's
  rows are written, so a concurrent burst can overshoot by its size.
- **The attendee call limit marks a person `limited` but doesn't cap reads
  on their credential** (§"Participants", "The attendee limit is not a cap").
- **The estimate's displacement is a lower bound.** It counts only the
  movable slots directly under the candidate, not the cascade a solve would
  find; shortlisting can therefore miss a slot whose exact cost is lower.
- **Fit in the estimate.** It uses `meetingFitAt` (the engine's definition,
  end-point included), not the poll grid's `fitScoreForChunk`, so estimates
  sit in the same units as exact Δs.
- **Fan-out doubles attendee reads and audit rows.** Each RPC leaf re-reads
  its person, so with fan-out on an attendee becomes `limited`, and a caller
  reaches `MEETING_FIND_REQUESTER_HOURLY_CALLS`, after about half as many
  finds.
- **Fan-out under wall pressure.** An RPC leaf spends its wall share on its
  own reads too, so when the budget binds, fan-out can come back less
  certified than in-process.
- **Unaudited reads.** Provider calls made by an RPC leaf that then failed
  aren't audited (the in-process re-run's are), nor are the partial reads of
  a prepare that throws. The master's prepare is always audited, and finds
  are capped per actor.
- **Off-quarter shared meetings.** A shared meeting whose times aren't on the
  quarter hour is pinned for its attendees at its quarter-rounded span, up
  to 15 minutes short of its real length.
- **Book's re-check.** Book compares free/busy, which can't tell a hard
  meeting from a movable chunk: a new hard meeting that lies entirely inside
  busy the find already saw for that attendee (a 30-minute meeting inside a
  60-minute movable chunk, or one on a moved chunk's exact span) is covered
  and books. Book doesn't re-check the requester's own calendar: it is read
  only for the idempotency marker.
- **Concurrent books.** Book's idempotency is a read, not a claim: two books of one token in flight at once can both create the event, and every attendee gets two invitations. A retry after the first call answered is caught. Don't retry a book until the first call answers.
- **Two log lines without `trigger:"find"`.** Two warnings logged by helpers
  shared with resolve don't carry it, and `resolve_window_shed` keeps its
  name under a find (with `trigger:"find"` added).
