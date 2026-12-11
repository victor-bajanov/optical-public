# bin/

Everything operational in this repo that is not the worker itself: the live
smoke harnesses, the local end-to-end stack that runs the same harnesses with
no credentials, the unified smoke runner, the operator and deploy scripts,
the cost-analysis scripts, and the guard tests that keep all of it honest.

Harnesses and guard tests are first-class deliverables, equal to the vitest
suite. A change is not done while a harness or its guard test still describes
the old behaviour (see "Definition of done" in `../CLAUDE.md`).

Contents: [Which do I run?](#which-do-i-run) |
[Conventions](#conventions) |
[Live smoke harnesses](#live-smoke-harnesses) |
[Smoke runner and shared libraries](#smoke-runner-and-shared-libraries) |
[Local e2e stack](#local-e2e-stack) |
[Admin, ops and deploy scripts](#admin-ops-and-deploy-scripts) |
[Guard tests and CI](#guard-tests-and-ci) |
[Index of every entry](#index-of-every-entry)

Runbook sections referenced below are in [`../docs/runbook.md`](../docs/runbook.md).

## Which do I run?

| I want to... | Run |
|---|---|
| Prove my branch end to end with no secrets | `uv run bin/local-smoke.py --suite affected --base main --provider both --parallel 4` |
| Run one harness locally | `uv run bin/local-smoke.py --provider both "booking-smoke.py --provider {provider}"` |
| Run CI's floor locally | `uv run bin/local-smoke.py --suite core --provider both --parallel 4` |
| Check that the local fake notices provider misbehaviour | `uv run bin/local-smoke.py --mutate --provider both --parallel 4` |
| See which tier CI would pick for a list of paths | `uv run bin/local-smoke.py --print-tier changed-paths.txt` |
| Run the unit tests for a harness or script | `uv run bin/test_<name>.py -q` |
| Run every unit test as CI does | `for f in bin/test_*.py; do uv run "$f" -q; done` |
| Run a live smoke against the smoke deployment | `smoke-runner.py` (TUI) or `op run --env-file=.env -- uv run bin/<harness>.py > /tmp/out.log 2>&1` |
| Queue several live runs and get re-mint prompts | `uv run bin/smoke-runner.py` |
| Sign in a smoke account and get its token env | `bin/mint-token.py` (one identity) or `bin/mu-smoke-login.py A B C` (several) |
| Reset the sandbox calendar before a ladder | `bin/reset-smoke-env.py` |
| Deploy a worker | `bin/deploy.sh --env dev` (prod: no flag) |
| Offboard, rebind or list users | `bin/optical-admin.py` |
| Pull solver cost and usage numbers | `bin/container-usage.py`, `bin/solver-usage-backfill.py`, `bin/container-cost.py`, `bin/container-backtest.py` |

Which live harness covers which feature:

| If you changed | Run |
|---|---|
| Planning, resolve, commit, webhooks, done-marking, chunks | `regression-smoke.py` (plus `--webhook-check`, `--feed-check`) |
| Per-user isolation, offboarding, channel renewal | `multiuser-smoke.py` |
| Owned movable meetings, attendee free/busy | `meeting-smoke.py` |
| Internal meeting find, group-cost moves | `meeting-find-smoke.py` (and `meeting-smoke.py`) |
| Meeting polls | `poll-smoke.py` |
| Public booking page, decline auto-cancel, paging | `booking-smoke.py` |
| Busy `.ics` feeds | `feed-smoke.py` |
| Cost curves and weights | `config-smoke.py` |
| User timezone | `timezone-smoke.py` |
| Bespoke solver engine (`SOLVER_ENGINE`) | `engine-smoke.py` |
| Admin identity rebind, sign-in identity anchor | `identity-smoke.py` |
| Delegated access (act-as) | `delegation-smoke.py` |
| The Microsoft 365 provider itself | `ms-smoke.py`, then the ladders with `--provider microsoft` |
| Request limits, quotas, account lifecycle, clock-driven behaviour | the local scenarios (no live twin) |

`local-suites.toml` encodes the same mapping from changed paths to harness
groups, so `--suite affected` picks for you.

## Conventions

**Running.** Every Python script is a PEP 723 script: run it with
`uv run bin/<script>.py`, never a bare `python`. (`uv run` also dislikes
heredocs; write the script to a file.) Shell scripts run directly.

**Live smoke is run by a human.** The live harnesses need persistent smoke
credentials that exist only in the operator's shell, so an agent or CI session
prepares the deploy, the reset and the expected checks and hands the run over.
Secrets are injected from outside (`op run --env-file=.env -- ...`); no script
here calls a secret manager itself. Smoke bearer tokens live only in the shell
environment, never on disk.

**Redirect output to a file.** `op run --env-file=.env -- uv run bin/X.py > /tmp/x.log 2>&1`.
A resolve that fails dumps an `unsat_core` that can overflow a terminal or pipe
buffer and wedge the run.

**Credentials a harness reads.** Most harnesses read `SCHEDULER_URL` plus, per
identity letter, `A_BEARER`, `A_REFRESH` and `A_EXPECTED_EMAIL` (also `B_*`,
`C_*`). The older single-identity harnesses (`regression-smoke.py`,
`reset-smoke-env.py`, `ms-smoke.py`) read `SCHEDULER_BEARER`,
`SCHEDULER_REFRESH_TOKEN` and `EXPECTED_TEST_ACCOUNT`. Direct D1 reads need
`D1_DATABASE_ID` and `CLOUDFLARE_API_TOKEN`. `SMOKE_PROVIDER` and
`SMOKE_WRANGLER_ENV` pick the provider and wrangler env. Under the smoke
runner you never set these by hand: it composes the environment per run.

**Safety guards.** Every live smoke harness binds the shared guards in
`_smoke_lib.py` and refuses prod before any call (URL, D1 id and wrangler env
must all name the same smoke deployment; a leftover `SMOKE_WRANGLER_ENV` that
disagrees with `D1_DATABASE_ID` is refused at startup). The target
deployment must have `CALENDAR_RAW_TOKEN_ENABLED="true"`, or harnesses that
read the calendar stop with `RawTokenRouteDisabled`.

**Exit codes.** Two conventions, named in the registry as `pass01` and
`pass012`:

| Convention | 0 | 1 | 2 |
|---|---|---|---|
| `pass01` | everything passed | any failure | usage error or preflight gap |
| `pass012` | passed (skips aside) | any failure | nothing was exercised (all skipped): never a pass |

**The smoke deployments.** Live harnesses run against the smoke deployments,
never prod.
In this tree that is dev; the Microsoft modes run there too, provided dev has
`MS_PROVIDER_ENABLED="true"` and the Microsoft vars set.

## Live smoke harnesses

All run against a deployed smoke deployment with real provider accounts. Each
seeds its own fixtures, tags them, and removes them in a `finally`; leftover
residue is printed and fails the run. Where a harness does something to an
account that outlives the run, the "Destroys / changes" column says so.

| Harness | Covers | Modes and flags | Providers | Destroys / changes |
|---|---|---|---|---|
| `regression-smoke.py` | The planning ladder: L1-L4 synthetic weeks of rising density, L5.1 overload (drops exactly 8 tasks), L5.2 must-include UNSAT (422, no pending plan), L6 done-marking and placement floor, L7 per-chunk completion, L8 manual-move write-back and churn anchor; `owned-meetings` is selectable but off by default | `--levels 1,2,3,4,5.1,5.2,6,7,8`, `--webhook-check`, `--feed-check`, `--provider`, `--dry-run`, `--verbose`, `--keep-artifacts`, `--starting-monday`, `--allow-no-d1`, `--allow-unstamped`, `--self-test` | google, microsoft | Commits chunk events on the account (L6-L8) and removes them. Reset the calendar first |
| `multiuser-smoke.py` | Two real identities: owner isolation, resolve scoping, per-user config and `home_tz`, fail-closed subject, per-user webhook routing (M6), offboarding and audit (M7), push-channel renewal (M8) | `--levels 1,2,3,4,5,6,8,7` (M7 last), `--provider`, `--dry-run`, `--self-test`, `--baseline-record`, `--baseline-check` | google, microsoft (both letters the same provider) | M7 offboards B and revokes B's tokens: re-mint B afterwards |
| `meeting-smoke.py` | Owned movable meetings and attendee free/busy. Two-account scenarios 2A-2F (placement, degrade-to-immovable, attendee enforcement, cascade stability); three-account M1-M3 (commit path, unknown-attendee warning, mixed visibility) | `--accounts 2\|3`, `--levels`, `--provider`, `--dry-run`, `--self-test` | google, microsoft (Microsoft needs a work tenant: a personal account cannot run any scenario) | Sets calendar sharing through the provider and revokes it at cleanup. 2F and M1 commit a move, which sends a real invite update to the attendee |
| `meeting-find-smoke.py` | Internal meeting find (`findMeetingTime`, `bookMeetingTime`): S1 find with an Optical attendee and a calendar-only one, S2 option shape, S3 book, S4 B's webhook replan proposes the seeded chunk off the slot, S5 unreadable attendee, S6 cross-provider attendee, S7 fan-out, S8 A's next resolve keeps the found meeting (`group_placed`), and S9-S14 group-cost moves (only where `GROUP_COST_MOVES_ENABLED` and `OWNED_MEETINGS_ENABLED` are on) | `--provider`, `--fanout`, `--no-tail`, `--skip-to S3`, `--wrangler-env`, `--self-test` | google, microsoft | S1 offboards C (A must be an admin): re-mint C afterwards. A 202 on book is a clean stop: confirm the emailed link, then re-run with `--skip-to S3` |
| `poll-smoke.py` | Meeting polls end to end: create, invite, paint, status page, auto-book, pinned import, nudge, unhappy path, hidden invitee, guest-link wait, `bookBest`, `updateMeetingPoll` | `--provider` | google, microsoft (organiser's provider; invitee mailboxes stay Gmail) | None to tokens. Reads the organiser's Sent folder to relay invitee links when the mail-read scope flag is on, else it needs a terminal |
| `booking-smoke.py` | The public booking page: B1-B10b (configure, page loads, slots, rejections, claim, double-book refusal, owner notice, paging); `--mode decline` for decline-triggered auto-cancel | `--mode base\|decline`, `--provider`, `--wrangler-env` | google, microsoft | Swaps the env's Turnstile secret for Cloudflare's test secret for the run and restores it first thing in cleanup, proving the restore; restores the owner's booking-page row |
| `feed-smoke.py` | Busy `.ics` feeds: F1 create, reveal and single-use secret, F2 holds and VEVENT contents, F3 regex off, F4 regenerate, F5 revoke | `--provider` | google, microsoft | None |
| `config-smoke.py` | Per-user cost curves and weights: contexts and weights GET/PATCH/DELETE, C1-C9, negative probes N1-N7 | none | google, microsoft | Resets every context and the weights at start and end |
| `timezone-smoke.py` | `GET/PATCH/DELETE /v1/timezone`: validation, alias canonicalisation, behaviour of two resolves across a far zone, plan supersede | none | google, microsoft | Leaves the account on the instance-default zone |
| `engine-smoke.py` | Bespoke solver engine: reads the deployed `SOLVER_ENGINE` off the Workers settings API and asserts the matching phase (container, shadow, fallback, worker); `fanout` is explicit | `--phase`, `--no-tail`, `--tail-log`, `--settle-seconds`, `--monday`, `--wrangler-env`, `--account-id` | google, microsoft (the bearer picks the calendar) | Seeds `[enginesmoke]` tasks and removes them. It never redeploys: the deployed posture must already match |
| `identity-smoke.py` | Admin identity rebind (`POST /admin/identity-rebind`), steps I1-I8, checked in D1: A (admin) rebinds B; B then signs in again in a browser | `--provider`, `--dry-run` (read-only preflight I1), `--levels`, `--summary-file` | google, microsoft | Revokes every B token, including connected MCP clients: B needs a re-mint. Interactive (needs the real terminal) |
| `delegation-smoke.py` | Delegated access: ladder D1-D8 (share, enrol, act-as, private events, mail, lifecycle, lost pair) with a preflight that lists every gap before any step | `--provider`, `--dry-run`, `--stop-channels` (one-off cleanup), `--resource-id`, `--summary-file`; env `DELEGATION_SMOKE_SOB`, `DELEGATION_SMOKE_SKIP_UPN` | google (dev only), microsoft | Offboards B up front and A at D8, re-mints B in a browser mid-run: re-mint both A (delegation client and plain) and B afterwards. Needs `DELEGATION_ENABLED` and a non-empty `MEMBERSHIP_ALLOWLIST` |
| `ms-smoke.py` | The Microsoft 365 provider: 1 gate probe, 2 chunks, 3 extended-property gate (hard gate: later steps skip if it fails), 4 webhook replan, 5 done category, 6 meeting free/busy degrade | `--levels 1,2,3,4,5,6`, `--dry-run`, `--self-test`, `--url`, `--client-id` | microsoft only | Step 5 sets `users.done_color_id` and restores the prior value (NULL included). Step 6 needs `MS2_ATTENDEE_EMAIL` (a mailbox in another tenant) |
| `reset-smoke-env.py` | Not a check: wipes the sandbox calendar and reseeds a five-week operator pattern, and sweeps harness-owned tasks and templates from D1 | `--provider`, `--starting-monday`, `--clear-all`, `--l6-current-week`, `--purge-deactivated-user`, `--dry-run` | google, microsoft | Deletes every event in the window and every delegated-access pair of the cast. Refuses unless the account matches `EXPECTED_TEST_ACCOUNT`. Never prod |
| `mu-smoke-login.py` | Not a check: mints one or more identities and prints the full env block, eval-able | letters `A B C MSA A_DLG`, `--provider`, `--email-a/-b/-c/-msa`, `--url`, `--no-verify`, `--local` | google, microsoft | Each mint is a new session; checks the minted bearer against `GET /v1/whoami` |

Per-harness notes:

- **Run days.** `poll-smoke.py` is registered `mon-thu`: the runner blocks it
  on other days (override with `o`; run by hand it needs
  `POLL_SMOKE_ALLOW_ANY_DAY=true`). `regression-smoke.py` L6 and L7 run the
  current week and can drop baseline tasks on a weekend or late Friday (no
  capacity left): run them Monday to Thursday. Locally the virtual clock
  starts on a Tuesday, so the local twins do not care.
- **Run order.** `multiuser-smoke.py` runs M7 last by design. The runner
  defers every token-destructive level (multiuser M7, identity, delegation,
  meeting-find S1) behind other queued work; see
  [the runner](#smoke-runner-and-shared-libraries).
- **Shared D1 backlog.** Real tasks on the smoke account compete for capacity
  and can fail L4 spuriously. Run `reset-smoke-env.py` before the regression
  and multiuser ladders.
- **Microsoft caveats.** Graph has no `sendUpdates=none`: attendee events send
  real invitations. Free/busy sharing is organisation-wide, not per grantee.
  Exchange applies sharing changes slowly, so the shared wait budget is 600 s
  on Microsoft against 120 s on Google.
- **Gmail mail-read.** Harnesses that read the organiser's Sent folder
  (`poll-smoke.py` link relay, `booking-smoke.py` B8b and decline mode,
  `meeting-find-smoke.py` S14) need the provider's mail-read scope flag on the
  target (`GOOGLE_GMAIL_READ_SCOPE_ENABLED`, `MICROSOFT_MAIL_READ_SCOPE_ENABLED`)
  and the account re-minted after it went on.
- **Calendar-only C.** `google-direct-login.py` (below) gives
  `meeting-find-smoke.py` a Google token for C's own calendar, so the harness
  can share it with A itself.
- **Recording.** Set `SMOKE_RECORD_DIR` to a fresh directory outside every git
  checkout to record the provider traffic of a live run for the local fake's
  shape tests. The harness refuses a directory inside a work tree, and a
  local run refuses the variable. Runbook §D, "Recording a live campaign".

Runbook sections: §D regression smoke, "Multi-user smoke", §J meetings (and
"Multi-account meeting smoke"), §K booking, §L polls, §M decline auto-cancel,
§N cost curves, §O Microsoft ("Running `ms-smoke`"), §P engine, §Q timezone,
§S identity, §T delegation, §U meeting find.

## Smoke runner and shared libraries

### `smoke-runner.py`

A Textual TUI over the registry, plus a headless mode. It composes each run's
environment from the registry and your identities, spawns the harness as a
subprocess (it never imports harness code), tees and scrubs the log, parses
the result into PASS, FAIL, PARTIAL (exit 0 but steps skipped or not everything ran),
ALL_SKIPPED, SUSPECT or DRY_RUN (output cross-checked against the exit code), and appends a record to `runs.jsonl`.

```bash
uv run bin/smoke-runner.py                                   # TUI
uv run bin/smoke-runner.py --target local --run config-smoke --provider both
uv run bin/smoke-runner.py --target local --run multiuser-smoke:default --local-port-base 20800
```

Headless: `--run HARNESS[:MODE]` (repeatable; no mode means the harness's mode
for each `--provider`), `--target`, `--provider`, `--local-port-base`. Exit 0
only when every run is PASS, 1 otherwise (a blocked run included), 2 for bad
usage. No identity probes are made headless.

TUI keys: `r` run the queue, `a` select all runnable modes, `enter` open a
harness's mode and level drawer, `c` run with args (debug presets from the
registry), `R` reset-env, `K` kill the run, `t` cycle target, `P` change
provider, `l` login, `m` re-mint the focused identity, `M` sign in all, `p`
probe identities, `e` rescan the environment, `s` settings, `h` history, `f`
failures only, `[` and `]` reorder the queue.

What it does for you:

- **Targets.** The smoke deployments plus `local` (below). A mode runs only on
  targets named in the registry, and a target must host the mode's provider.
- **Identities.** Env-seeded and in memory only: tokens are never written to
  disk and never refreshed by the runner (a proactive refresh rotates the pair
  server-side and strands the shell's copy). Only email addresses live in
  `~/.config/optical-smoke/config.toml`. Letters are `A B C` per provider
  (`microsoft:a` and so on, seeded from the `MS_<L>_*` env family), plus
  `a-dlg` (account A minted under the delegation client) and `msa`.
- **Local twins first.** Before a live batch the runner reads
  `worker/.local-e2e/results.json` and lists, in one modal, every run whose
  local twin is not a fresh pass on this tree: `l` runs live anyway, `t` queues
  the local twins first, `n` cancels. It never refuses.
- **Token-destructive queueing.** A harness level that destroys an identity's
  tokens (multiuser M7, identity-smoke, delegation-smoke, meeting-find-smoke)
  is moved behind every other queued run, splitting the harness invocation
  if needed. After the run the runner marks the slot dead and offers its
  sign-in (re-mint through `mu-smoke-login.py`) when the queue drains; `m` on
  an identity row does it by hand.
- **Interactive harnesses.** `identity-smoke.py` and `delegation-smoke.py`
  get the real terminal; they write a summary to `SMOKE_SUMMARY_PATH`, which
  the runner classifies like a captured log.
- **Gates.** `needs` (D1, Turnstile secret), the run-day gate and a missing identity
  make a run blocked: it never spawns. Per-mode advisories are shown in the
  harness drawer.
- **History.** `runs.jsonl` and logs under `$XDG_STATE_HOME/optical-smoke`
  (default `~/.local/state/optical-smoke`). Local runs go to
  `worker/.local-e2e/smoke-runner/` instead, so the history lists live runs
  only.

Runbook: §D, "The smoke runner's `local` target and the local-first prompt".

### Shared libraries (import-only)

| File | What it is |
|---|---|
| `_smoke_registry.py` | Declarative registry: targets, every harness, its modes (provider, identity slots, targets), levels, presets, result-grammar and exit convention; `compose_env` builds a run's argv and environment and raises `Blocked`; `parse_results` and `classify_run` read the output. Pure functions, no subprocess or network |
| `_smoke_lib.py` | The shared harness toolkit: the bearer HTTP client with refresh, Google and Graph calendar clients behind one interface, Gmail and Graph mail readers, the prod-safety guards (`assert_dev_url`, `assert_dev_db`, `smoke_wrangler_env`), the D1 helper, the sharing-propagation wait, the local-target seam (vars, cron, clock, token source) and the provider-traffic recorder. No level or assertion logic |
| `_smoke_identity.py` | Env-seeded identity model for the runner: config load and save, slot naming, whoami probing, parsing of login exports. Stdlib only |
| `_env_hosts.py` | One pure table of per-env worker hosts and wrangler env names, for operator tooling (`optical-admin.py`). It is not the smoke registry: an env here is not necessarily a smoke target |
| `_d1_cmd.py` | The one `wrangler d1 execute` command builder (remote with `--env`, or `--local --persist-to`) shared by `optical-admin.py` and `_smoke_lib.py` |
| `conftest.py` | pytest guards applied to every `bin/test_*.py`: no real browser opens, and no test writes the real smoke-runner history (each test gets a temp `XDG_STATE_HOME` and home) |

## Local e2e stack

The real worker runs under workerd on loopback with every provider replaced by
a fake (calendar-mocks). It needs no secrets and touches nothing off loopback:
no `op run`. The unchanged live harnesses run against it, so a local run is the
"local twin" of a live one. Run the twin first; a live campaign is for what only
live can show (real propagation delay, tenant policy, consent screens).

### `local-smoke.py`

```bash
uv run bin/local-smoke.py                                   # the proof: start, mint, whoami
uv run bin/local-smoke.py --provider both "regression-smoke.py --provider {provider}"
uv run bin/local-smoke.py --suite core --provider both --parallel 4
uv run bin/local-smoke.py --suite affected --base main --provider both --parallel 4
uv run bin/local-smoke.py --suite full --provider google --parallel 4
uv run bin/local-smoke.py --mutate --provider both --parallel 4
```

Per harness (and per provider under `--provider both`) it starts a stack on its
own ports and state dir under `worker/.local-e2e/<run>/`, restores the
fixture's snapshot (building it on a cache miss), takes or mints the cast
headlessly, runs the harness with the stack's virtual clock and `SMOKE_TARGET=local`,
leak-checks, and tears the stack down. `{provider}` in a harness's args is
replaced by the run's provider. Tokens live only in the child's environment;
the child's environment is an allow-list, so a stale live token in your shell
cannot leak in.

| Option | Meaning |
|---|---|
| `--provider google\|microsoft\|both` | Which provider's stack. A tree without a Microsoft env block has Google alone |
| `--fixture NAME` | `bin/fixtures/local/<name>.toml` each harness starts from (default `empty`) |
| `--suite NAME` | Run a suite from `local-suites.toml`: `core`, `affected` (needs `--base`), `full`, `full-extra` (Full minus Core) |
| `--base SHA` | For `affected`: changes since this commit's merge base, plus uncommitted and untracked files |
| `--print-tier FILE` and `--labels-json` | Print the CI tier (`skip`, `core`, `affected`, `full`) for a file of changed paths and exit; only the `local-e2e:full` label selects `full` (an "everything" path is `core`) |
| `--parallel N` | Up to N harnesses at once, each on its own stack (ports from `--port-base`, default 18800, `+2*slot` and `+1`) |
| `--profile NAME` | The worker's posture: `default` runs the fixture's env block; another name runs that block with the allow-list narrowed to `bin/fixtures/local/<NAME>.toml`'s cast |
| `--quirk NAME\|JSON`, `--quirk-profile` | Turn the fake's provider misbehaviour on while each harness runs (`realistic`, `hostile` profiles). Not `--profile`. A quirked run is keyed apart in `results.json`, never a twin |
| `--mutate [ROW\|QUIRK]` | Run the (quirk, harness, step) table: each row's harness with its quirk on, expecting a named step to go red (`expect = "fail"`) or the run to pass (`"pass"`). Verdicts `ok` or `gap` pass; `undetected`, `wrong_step`, `not_tolerated`, `not_fired`, `gap_closed` fail. |
| `--flag NAME=value` | Feature var on top of the env block (repeatable) |
| `--tail-delay-ms MS` | Hold each worker log line back MS ms before the local tail sink has it, as live `wrangler tail` delivery lags (default 0). Exercises a harness's tail wait (meeting-find's `await_tail`) |
| `--state keep-on-failure\|...`, `--keep`, `--run-dir`, `--results`, `--ready-timeout`, `--no-leak-check` | Stack lifecycle and debugging |

**Leak check and cleanup diff.** After a passing harness it checks that no
outbound call was refused, the fake's journal holds no fault (a 501 for
something unmodelled, a crash), nothing went off loopback, and that D1 and the
fake's records match the read taken just before the harness. Anything left
behind fails the run as `leak`. A harness that legitimately destroys tokens
declares a module-level `LOCAL_SMOKE_DESTROYS` literal (or a
`local_smoke_destroys(provider, argv)` function), reported as
`expected_destroyed`.

**Outputs** (git-ignored): `worker/.local-e2e/<run>/summary.json` and each
harness's log (plus the fake's journal and state for a run that did not pass),
and `worker/.local-e2e/results.json`, the last local result per harness and
provider keyed by HEAD and a hash of the uncommitted diff, which the smoke
runner reads before a live run. Snapshots are in `worker/.local-e2e/snapshots/`
(delete to force a rebuild).

**Statuses and exit codes.** A run is `pass`, `fail`, `skip` (the harness
exited 2: nothing ran), `partial` (exit 0 with steps SKIPPED, unless the suite
entry's `expect_partial` names exactly those steps for that provider) or
`leak`. Exit 0 all passed, 1 a harness failed, skipped, was partial or leaked,
2 bad usage, 3 the stack, fixture or mint failed (infrastructure, not a
verdict), 130 interrupted.

Runbook: "Local smoke (run it first)", "Local target (`SMOKE_TARGET=local`, in progress)",
"`bin/local-smoke.py` (the local campaign)".

### `local-suites.toml`

The only file the CI local-e2e jobs read. Sections:

| Section | Holds |
|---|---|
| `[suites]` | `core`: config, timezone, feed, regression (default and `--webhook-check`), multiuser M1-M6, booking base, poll, delegation |
| `[skip]` | Path globs: a PR whose every changed path matches runs no local e2e (`docs/**`, `*.md`, `marketing/**`, `analysis/**`, `bench/**`) |
| `[groups.<x>]` | What each group runs. Every `bin/<x>-smoke.py` has a group `<x>`, and a change to it adds that group. Groups: config, timezone, feed, regression, multiuser, booking (base and decline), meeting (2 and 3 accounts), `ms` (the Microsoft-provider ladder, Microsoft only), poll, identity, delegation, meeting-find (and `--fanout`, with `MEETING_FIND_FANOUT=true`), engine, many-accounts, limits, credential-loss, lifecycle, provider-weather, time-driven |
| `[[affected]]` | The path map: changed paths to groups added on top of Core. Worker directories map to their feature (for example `worker/src/polls/**` adds poll; `worker/src/auth/**` adds identity, delegation, lifecycle and credential-loss). A path whose rule adds `everything` makes a local `--suite affected` run Full (in CI it is the Core tier; only the `local-e2e:full` label buys Full): providers, webhooks, planning, migrations, `wrangler.toml`, the smoke lib, registry and runner, `local-smoke.py`, this file, the fixtures, `worker/local/**`, and the worker's `package.json` or lockfile. `adds = []` maps a directory to Core alone, on purpose |
| `[full.hooks]` | Parts of the Full tier not built yet; each is printed on a Full run and removed when its card lands |
| `[[mutate]]` | The quirk table `--mutate` runs |

A run is written exactly as on the command line. A table entry adds fields:
`providers = [...]` for one provider only, `flags = { NAME = "v" }` for a
feature var, `fixture = "<name>"` for seeded state, `profile = "<name>"` for a
posture, and `expect_partial = { provider = ["A3", "A4"] }` for steps that skip
by design on one provider (a declared partial that goes fully green fails as a
stale declaration).

`bin/test_local_smoke.py` fails when a `bin/*-smoke.py` has no group, a
`worker/src/` directory matches no rule (map a new one, `adds = []` if Core
covers it), or a group stays `pending` after its scenario is registered.

**Quirks worth knowing.** A fake that models Exchange removes a declined copy
from the attendee's calendar, so booking decline's A3 and A4 are a recorded
SKIP on Microsoft. `regression-smoke.py --levels owned-meetings` is in no
suite: its fixture event has no attendee, so locally it can only SKIP.
`engine-smoke.py` phases `container`, `shadow` and `fallback` need the solver
container, which the stack does not run: no local twin. The `reset-smoke-env`
hook is a fixture mint, not a recorded run. `meeting-find-smoke.py --fanout`
needs `MEETING_FIND_FANOUT` on, which no env block sets.

### Local-only scenarios (`local-scenarios/`)

No live twin: each needs something a live environment cannot give (a refused
grant on cue, weeks of clock, more accounts than exist, quotas to exhaust). Each
refuses any target but `SMOKE_TARGET=local` at startup, and runs under
`local-smoke.py` as `uv run bin/local-smoke.py --provider both "<script> --provider {provider}"`.
All print one PASS, FAIL or SKIP line per step, exit `pass01`, and are
registered in `_smoke_registry.py`.

| Scenario | Fixture | Steps | What it simulates |
|---|---|---|---|
| `credential-loss.py` | `empty` or `baseline` | CL1-CL7 | The identity provider refusing a stored grant: a refresh rejected between resolve and commit (commit refused, nothing written), the wipe and `409 identity_credential_missing`, `interaction_required` on refresh, a grant revoked while a webhook replan is in flight, a delegate's pair flipped to `access_lost` after 48 h (clock jump), and the Microsoft kill switch thrown mid-run. Signs wiped accounts in again itself |
| `lifecycle.py` | any | LC1-LC8 | Account lifecycle on clock jumps: delisting (refresh refused, feed, booking page and poll sweep skipped), the retention warning at `max(R-14, 1)` days idle, activity clearing the warning, deletion 14 days after the warning, self-serve delete, the purge window. Sets its own vars through a runtime vars change (a restart of its stack). B and C end deleted (declared in `LOCAL_SMOKE_DESTROYS`) |
| `limits.py` | `near-quota` | PRECHECK, BODY-413, QUOTAS, MAIL-CAP, PENDING-20, FIND-REQUESTER, FIND-ATTENDEE, FIND-HOURLY, READ-IP, READ-TARGET, WRITE-601 | Request limits at the worker's real numbers: the 65,536-byte body cap, per-owner create quotas, the outbound mail cap, the pending-action cap, meeting-find hourly limits, both public-read limiters, and the 600/60 s write budget. Bursts start early in a virtual minute and fail loudly if a window boundary is crossed |
| `many-accounts.py` | `crowd` | CROWD, ISOLATION, FIND-8, FIND-9, POLL-12, ACT-FOR-5, THREE-DELEGATES, TRANSPORT, BOOK-RACE | More accounts than any live env has: seven Optical crowd members sign in headlessly; pairwise isolation across ten users (90 ordered pairs); meeting find at the attendee cap and one past it; a twelve-invitee poll; one delegate for five principals and three delegates for one; a booking race of eight bookers |
| `provider-weather.py` | `baseline` | SETUP, WH-BASE, WH-DROP, WH-DUP, WH-REORDER, SYNC-GONE, THROTTLE-WH, THROTTLE-SLOTS, THROTTLE-RESOLVE, POLL-CAPPED, POLL-REJECTED, RENEW, EXPIRY, PUSH-REFUSED | The provider misbehaving on cue through the fake's quirks, scoped to the worker's own calls: dropped, repeated and reordered pushes, a forgotten sync token, throttles, refused writes in a poll's booking walk, a refused subscription, a lapsed channel. Refuses a campaign that already has a quirk on |
| `time-driven.py` | `empty` | SETUP, LEASE-HELD, LEASE-LAPSED, DECLINE-STAMP, DECLINE-GRACE, DECLINE-SWEEP, CONFIRM-DEFER, POLL-CREATE, NUDGE-AGE, NUDGE, NUDGE-ONCE, CONFIRM-LIVE, CONFIRM-EXPIRED, GUEST-WAIT, DEADLINE, MONDAY-TZ, ACCEPT-LIVE, ACCEPT-EXPIRED | Everything that waits on the clock, in minutes: the 120 s commit lease, booking decline grace and sweep, poll nudges and deadline, confirm and accept link expiry, the Monday cron in a user's timezone. Jumps the stack's clock and fires crons through the trigger route |


### Fixtures (`fixtures/`)

| Path | What it is |
|---|---|
| `fixtures/local/empty.toml` | Migrated D1, the CLI PKCE clients registered, a seeded fake, no users; the cast is minted after each restore (sign-in and first-run scenarios start here) |
| `fixtures/local/baseline.toml` | The Google cast (A admin, B, C, `A_DLG`) signed in and A's calendar reset to `reset-smoke-env.py`'s five-week pattern; most mirrored ladders start here |
| `fixtures/local/baseline-ms.toml` | `baseline` on Microsoft: also the personal account (MSA) and a second tenant's never-signed-in attendee |
| `fixtures/local/crowd.toml` | The cast plus 19 crowd accounts per provider (7 signed in, 12 calendar-only) with the sharing `many-accounts.py` acts through; seeded by `local-crowd-seed.py` |
| `fixtures/local/near-quota.toml` | A and B signed in, A one row short of every per-owner quota; seeded by `near-quota-seed.py` |
| `fixtures/seed.json` | Sample tasks and templates that `seed.sh` posts to a live scheduler |
| `fixtures/smoke_runner/*.txt` | Combined-stream output excerpts, one per result-grammar family and outcome, that `test_smoke_runner_results.py` parses (see its `README.md`). Generated from each harness's own formatter where one exists; none is a live capture |


A fixture names its `[cast]` (`mint = "build"` bakes the cast tokens into the
snapshot, `"run"` mints per run) and its `[[seed]]` steps, which run like a
harness. Snapshots are keyed by the fixture's inputs, so a changed migration,
fixture, seed script or fake rebuilds on its own.

### Local helpers

| File | What it is |
|---|---|
| `_local_clock.py` | The harness side of the stack's virtual clock. `child_env()` puts `local_clock_site/` on `PYTHONPATH` so an unchanged harness (and every Python it starts) runs at the stack's instant (default Tuesday 10:00 in the scheduler tz, still ticking); `jump()` moves the fake, the worker and this process between steps. `--install` installs the compiled `time-machine` per interpreter. Stdlib only |
| `local_clock_site/sitecustomize.py` | The hook that starts `time-machine` at the offset. It exits 70 rather than run on the wall clock if `time-machine` cannot load, or if an offset is set while `SMOKE_TARGET` is not `local` (a stale offset must not shift a live run) |
| `_headless_signin.py` | Follows the authorize redirect chain with httpx against the fake IdP (it auto-approves the `login_hint` account) in place of a browser. Used by `mint-token.py --local`, `mu-smoke-login.py --local`, `google-direct-login.py --local`. Stays on loopback |
| `_local_crowd.py` | The `crowd` roster, the fake seed built from it and a headless sign-in for its members. Shared by `local-crowd-seed.py` and `many-accounts.py` |
| `local-crowd-seed.py` | The `crowd` fixture's seed step: adds the crowd to the fake's directory, then signs in the Optical members. Run by `local-smoke.py` when it builds the snapshot |
| `near-quota-seed.py` | The `near-quota` fixture's seed step: writes inert rows (ids `nq-...`) directly into the stack's D1 to put A one row short of each quota. Run by `local-smoke.py`, never by hand |
| `regression-baselines/` | Placeholder directory (`.gitkeep`) for regression baselines. `--baseline-record` and `--baseline-check` on `regression-smoke.py` are not implemented and exit with an error |


## Admin, ops and deploy scripts

| Script | What it does |
|---|---|
| `deploy.sh` | Applies D1 migrations, then deploys the worker. `bin/deploy.sh` is prod (top-level config); `--env <name>` adds `--env` to every wrangler call and uses the binding form (`d1 migrations apply DB --env <name>`). There is no `--env prod`. Does not deploy the solver container |
| `bootstrap-secrets.sh` | Idempotently pushes worker secrets before the first deploy. Prod generates `TOKEN_HASH_PEPPER` and the webhook channel token if unset and prompts for the Google client secret; `--env <name>` pushes only from env vars (inject with `op run`), never generates or prompts, and fails before any `secret put` on a missing var |
| `optical-admin.py` | Operator CLI over the admin routes: `offboard <email> --yes` (hard delete), `rebind <email> --yes [--force]` (clears the identity anchor and ends the account's sessions; only where `REFUSE_PROVIDER_REBIND` is on), `run-cron monday-resolve --subject`, `list-users` (read-only D1 select; flags `overdue_unwarned`). `--env` picks the env; irreversible commands refuse without `--yes` before any HTTP |
| `mint-token.py` | Browser-interactive PKCE sign-in against a deployment: prints `SCHEDULER_BEARER` and `SCHEDULER_REFRESH_TOKEN`. Takes the URL and expected account from `~/.config/optical-smoke/config.toml` when present. `--provider`, `--client-id`, `--scope`, `--port` (8976), `--no-config`, `--no-verify`, `--local` (headless, local stack only). Needs a registered client with the localhost redirect |
| `register-pkce-client.sh` | Idempotently registers or refreshes a PKCE OAuth client's redirect URI in `oauth_clients`: `<client_id> <redirect_uri> [--remote\|--local] [--env <name>]`. Prod by default; `--scopes` sets the client's allowed scopes (default `scheduler:read scheduler:write`); `--env trial` refuses any scopes containing `calendar:raw-token` |
| `google-direct-login.py` | Signs a smoke account in to Google directly (scope `calendar.acls` only) and prints its refresh token as an eval-able export, for `meeting-find-smoke.py`'s calendar-only C. Needs `GOOGLE_DIRECT_CLIENT_ID` and `GOOGLE_DIRECT_CLIENT_SECRET`; token to stdout only |
| `create-turnstile-widget.py` | Issues a Cloudflare Turnstile widget for a hostname and pipes its secret straight into `wrangler secret put` on stdin (never printed, never in argv); prints only the sitekey. `--hostname`, `--name`, `--wrangler-env`, `--force`. Needs a token with Turnstile Sites read and write |
| `seed.sh` | Posts `fixtures/seed.json` to a live scheduler (`SCHEDULER_URL`, `SCHEDULER_BEARER`) |
| `backfill-occurrence-date.py` | One-time recurrence backfill and dedup of `occurrence_date`; dry-run by default, `--apply` writes, `--db` and `--env` target a non-prod D1. Run after migration 0021, before the 0022 unique index |
| `build-client-js.sh` | Regenerates the embedded booking-page client module (`booking-client-source.generated.ts`) from `booking.client.js`, with a content hash in the served filename |
| `build-poll-client-js.sh` | The same for the poll invitee page (`poll-client-source.generated.ts`) |


Apply migrations before deploying, in every env: several columns are read on
every request (see "Deploy" in `../CLAUDE.md` for the load-bearing ones).

### Solver cost and capture scripts

The solver container is shared by every deployment and billed on memory times
uptime. These read Cloudflare's APIs (inject a token with `op run`) and write
under `analysis/`. Runbook §G.

| Script | What it does |
|---|---|
| `solver-usage-backfill.py` | Snapshots every solver call from Workers Logs into `analysis/solver-calls.csv`, pairing each `solver_fetch` line with its `solver_diagnostics` line. Logs keep 7 days, so run it at least weekly. `--days`, `--out`. Merge is idempotent by call id |
| `container-usage.py` | Pulls the container's billed usage (GraphQL, per day per instance) into `analysis/container-usage.csv`; the API keeps about 32 days. `--days`, `--out`. Needs Account Analytics read |
| `container-cost.py` | The Containers price sheet as code, reconciled to invoices: `reconcile <fixture.json>` against a usage pull and `quote --memory-gib N --hours-per-day H` for what-if monthly cost |
| `container-backtest.py` | Replays recorded solver arrivals through a one-instance container model to grid (memory, sleepAfter) configurations by monthly cost, cold percentage and latency; refuses to trust the grid unless the current config reproduces measured usage within 10 percent |
| `solver-capture-pull.py` | Pulls captured solver `Problem` JSON from R2 (when `SOLVER_CAPTURE_PROBLEMS` is on) for one env into `analysis/corpus/<env>/` and merges `analysis/corpus/manifest.csv` by (env, id). `--env`, `--since`, `--until`, `--out` |

## Guard tests and CI

Every `bin/test_*.py` is a PEP 723 pytest file with mocked transports: no
network, no Node, no secrets. Run one with `uv run bin/test_<name>.py -q`. Each
needs a `__main__` guard that calls `pytest.main`, or `uv run` silently runs
nothing (`test_ci_local_e2e.py` checks this). `conftest.py` stops any test
opening a real browser or writing the real runner history.

CI runs once per PR, before merge. A push to a PR runs only the `scrub` leak
guard. Adding the `merge` label dispatches `.github/workflows/ci.yml` on the
PR's head branch (`merge-label.yml`; by hand: `gh workflow run ci.yml --ref
<head branch> -f pr=<n>`). CI tests the PR's merge commit, and its last job
merges the PR with a merge commit pinned to the tested head, or removes the
label and comments with what failed (or "head moved": relabel). Add the
`local-e2e:full` label before `merge` for the Full tier. Nothing runs after
the merge. Runbook: "CI (`local-e2e` and `harness-tests`...)".

- **`harness-tests`** runs every `bin/test_*.py` one by one
  (`uv run "$f" -q`) in every CI run, and fails at the end listing each
  file that failed.
- **`local-e2e-tier`** picks the tier from the PR's diff and labels with
  `--print-tier`; on `skip` nothing else runs.
- **`local-e2e`** (tier not `skip`) runs `local-smoke.py --suite affected --base HEAD^1`
  on an Affected tier, else `--suite core`, on both providers the tree has, after the
  fake-dump redaction test and the runtime conformance test.
- **`local-e2e-full`** (tier `full`: the `local-e2e:full` label, nothing
  else) runs `--suite full-extra` and then `--mutate`, one job per provider.
- On failure each uploads the run's `summary.json`, logs, the fake's journal and
  state and the worker log sink as an artifact. The leak check stays strict in CI.

The local e2e jobs are advisory (not required checks), but a red one stops
the `merge` job. Runbook: "CI (`local-e2e` and `harness-tests`...)" under the smoke runner's
local target.

### What each test pins

Grouped by what it guards.

**Shared libraries and the runner**

| Test | Pins |
|---|---|
| `test_smoke_lib_guards.py` | `_smoke_lib` prod-safety primitives (`assert_dev_url`, `assert_dev_db`), and `ms-smoke.py`'s env derivation and gate-probe classification |
| `test_smoke_env_retarget.py` | A leftover `SMOKE_WRANGLER_ENV` cannot send smoke SQL to another env's D1 |
| `test_smoke_target.py` | The harness `Target` seam: the `local` target and its guards |
| `test_smoke_local_backends.py` | Local-target backends: deployed vars from the launcher, tail, cron and Turnstile |
| `test_smoke_token_source.py` | Where a harness's own provider calls get their token (raw-token route live, the fake's control plane locally) |
| `test_smoke_sharing_wait.py` | The shared sharing-propagation wait: per-provider budget, progress lines |
| `test_smoke_gap_check.py` | `gap_check`: a known worker gap pinned at today's answer, printed as `KNOWN GAP` |
| `test_smoke_recorder.py` | The provider-traffic recorder (`SMOKE_RECORD_DIR`): raw capture format, redaction, refusals |
| `test_smoke_graph_client.py` | The provider-agnostic calendar surface: Graph events normalised to Google's wire shape |
| `test_smoke_graph_mail_client.py` | `GraphMailClient`, the Graph analogue of the Gmail reader |
| `test_smoke_harness_predicate.py` | The harness task-ownership predicate (lineage-robust matching of harness tasks) |
| `test_smoke_cleanup_window.py` | Cleanup sweeps cover the user's local week, not the UTC one |
| `test_smoke_deployment_stamp.py` | Regression L7's `optical_deployment` stamp check on committed chunk events |
| `test_smoke_churn_anchor.py` | Regression L8's churn-anchor predicate |
| `test_render_snapshot_redaction.py` | The webhook check's redacted `render_snapshot` expectations |
| `test_smoke_runner_registry.py` | `_smoke_registry`: targets, harnesses, `compose_env` and `Blocked`, `is_smoke_var` scrub scope, `project_identity` |
| `test_smoke_runner_results.py` | `parse_results` and `classify_run` against the `fixtures/smoke_runner/` excerpts |
| `test_smoke_runner_identity.py` | `_smoke_identity`: config round-trips, slots, whoami probing |
| `test_smoke_runner_remint.py` | The in-place re-mint: `mu-smoke-login.py` export contract, `RunnerCore.remint` |
| `test_smoke_runner_tui.py` | `smoke-runner.py`: `RunnerCore` queueing, log tee and scrub, history, and the Textual app under pilot |
| `test_smoke_runner_local.py` | The runner's `local` target and the local-first prompt |
| `test_mu_smoke_login.py` | Which email each letter expects, the whoami identity match, the exact printed env block |
| `test_mint_token_config.py` | `mint-token.py` config resolution (target URL, expected account) |
| `test_mint_token_exports.py` | The exact three-line export block every eval consumer depends on |
| `test_mint_token_local.py` | `mint-token.py --local` headless sign-in |
| `test_google_direct_login.py` | `google-direct-login.py` and the client that spends its token |
| `test_reset_smoke_env.py` | `reset-smoke-env.py`'s D1 sweep across harness families and delegation-pair cleanup |

**One harness each**

| Test | Guards |
|---|---|
| `test_booking_smoke_guard.py`, `test_booking_smoke_turnstile.py`, `test_booking_smoke_page_restore.py`, `test_booking_smoke_meeting_import.py` | `booking-smoke.py`: shared guards, the Turnstile secret swap and restore, restoring the owner's page row, removing imported meeting rows |
| `test_feed_smoke_guard.py` | `feed-smoke.py` binds the shared guards |
| `test_config_smoke.py` | `config-smoke.py` pure logic (blank-week pick, snapshot merge, baseline comparisons) |
| `test_timezone_smoke.py` | `timezone-smoke.py` pure logic (leftover predicate, far-zone pick, vacuity guard, band invariants) |
| `test_engine_smoke_parse.py`, `test_engine_smoke_local.py` | `engine-smoke.py` log parsing; its posture detection under the local target |
| `test_multiuser_smoke_guard.py`, `test_multiuser_smoke_window.py` | `multiuser-smoke.py` env guards; task and window admissibility |
| `test_meeting_smoke_guard.py` | `meeting-smoke.py` provider axis and shared preflight |
| `test_meeting_find_smoke_guard.py` | `meeting-find-smoke.py` guards, parsing and response-shape predicates |
| `test_poll_smoke_guard.py`, `test_poll_smoke_predicate.py` | `poll-smoke.py` guards; ownership, grid and mail-relay decision logic |
| `test_identity_smoke.py` | `identity-smoke.py` guards, predicates, re-mint argv and export parsing |
| `test_delegation_smoke.py` | `delegation-smoke.py` ladder and the `_smoke_lib` pieces it added |
| `test_ms_smoke.py`, `test_ms_smoke_step5_restore.py` | `ms-smoke.py` step predicates; step 5 restores `done_color_id` rather than clearing it |
| `test_regression_smoke_local.py` | `regression-smoke.py` under the local target (loopback feed URLs) |

**Local e2e**

| Test | Pins |
|---|---|
| `test_local_smoke.py` | `local-smoke.py`: orchestration, suites and the path map, tier selection, leak check, redacted fake dump |
| `test_local_clock.py` | `_local_clock.py` and the `sitecustomize` hook |
| `test_local_d1_busy.py` | The local D1 CLI retries a busy database |
| `test_headless_signin.py` | `_headless_signin.py` stays on loopback and follows the chain |
| `test_credential_loss.py`, `test_local_lifecycle.py`, `test_local_limits.py`, `test_many_accounts.py`, `test_provider_weather.py`, `test_time_driven.py` | The matching scenario: registry entry (local only), startup refusal of other targets, pure step predicates (limits are pinned to the worker's real numbers) |
| `test_ci_local_e2e.py` | The CI workflow's local e2e jobs and that every `bin/test_*.py` has a `__main__` guard |
| `test_ci_merge_flow.py` | The merge-label flow: scrub-only pushes, the `merge` label's dispatch, the resolve and merge jobs (their scripts run against a stub `gh`) |

**Admin, deploy and cost scripts**

| Test | Guards |
|---|---|
| `test_deploy_scripts.py` | `deploy.sh` and `bootstrap-secrets.sh`, driven against stub `npx` and `wrangler` that log argv |
| `test_register_pkce_client.py` | `register-pkce-client.sh` against a stub `npx` |
| `test_optical_admin.py` | `optical-admin.py` and `_env_hosts.py` with HTTP and subprocess mocked |
| `test_create_turnstile_widget.py` | The Turnstile secret never reaches a terminal, argv or disk |
| `test_create_api_token.py` | `infra/create-api-token.sh` token policies (zone scoping) |
| `test_backfill_occurrence_date.py` | `backfill-occurrence-date.py` |
| `test_container_cost.py`, `test_container_usage.py`, `test_container_backtest.py` | The price model reproduces invoice lines to the cent; usage CSV shaping and unit conversions; backtest warm and cold verdicts and calibration |
| `test_solver_usage_backfill.py`, `test_solver_capture_pull.py` | Backfill slicing and pairing; capture-pull key and manifest mapping |


## Index of every entry

Everything directly in `bin/`, with where it is described above.

| Entry | Section |
|---|---|
| `README.md` | this file |
| `_d1_cmd.py`, `_env_hosts.py`, `_smoke_identity.py`, `_smoke_lib.py`, `_smoke_registry.py`, `conftest.py` | Shared libraries |
| `_headless_signin.py`, `_local_clock.py`, `_local_crowd.py`, `local_clock_site/`, `local-crowd-seed.py`, `near-quota-seed.py`, `regression-baselines/` | Local helpers |
| `booking-smoke.py`, `config-smoke.py`, `delegation-smoke.py`, `engine-smoke.py`, `feed-smoke.py`, `identity-smoke.py`, `meeting-find-smoke.py`, `meeting-smoke.py`, `ms-smoke.py`, `multiuser-smoke.py`, `poll-smoke.py`, `regression-smoke.py`, `timezone-smoke.py` | Live smoke harnesses |
| `mu-smoke-login.py`, `reset-smoke-env.py` | Live smoke harnesses (support) |
| `smoke-runner.py` | Smoke runner |
| `local-smoke.py`, `local-suites.toml` | `local-smoke.py` and `local-suites.toml` |
| `local-scenarios/` (`credential-loss.py`, `lifecycle.py`, `limits.py`, `many-accounts.py`, `provider-weather.py`, `time-driven.py`) | Local-only scenarios |
| `fixtures/` (`local/`, `smoke_runner/`, `seed.json`) | Fixtures |
| `deploy.sh`, `bootstrap-secrets.sh`, `optical-admin.py`, `mint-token.py`, `register-pkce-client.sh`, `google-direct-login.py`, `create-turnstile-widget.py`, `seed.sh`, `backfill-occurrence-date.py`, `build-client-js.sh`, `build-poll-client-js.sh` | Admin, ops and deploy scripts |
| `container-cost.py`, `container-usage.py`, `container-backtest.py`, `solver-usage-backfill.py`, `solver-capture-pull.py` | Solver cost and capture scripts |
| `test_*.py` | Guard tests |

