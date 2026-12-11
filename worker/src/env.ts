export interface Env {
  // Bindings
  DB: D1Database;
  GOOGLE_TOKEN_CACHE: KVNamespace;
  SOLVER: Fetcher;
  RESOLVE_COORDINATOR: DurableObjectNamespace<import("./durable-objects/resolve-coordinator").ResolveCoordinator>;
  // Card 3.0: R2 bucket for captured live solver problems (Stage 3 parity
  // corpus). Deliberately OPTIONAL and absent on any deployment whose users
  // have not opted into collection, so the write path must tolerate this
  // being unbound (never enable capture there).
  SOLVER_CAPTURE?: R2Bucket;
  // Card E: service binding back to THIS worker's `EngineRpc` entrypoint, used
  // by the engine's improvement phase to fan neighbourhood sub-solves out into
  // their own isolates. Typed as the engine's structural binding interface
  // rather than a Cloudflare Service<> so engine/fanout.ts stays free of
  // platform types — the RPC stub satisfies it at runtime. OPTIONAL: a
  // deployment without the [[services]] block must degrade to the in-process
  // sequential path, never fail a resolve (see fanoutEligible()).
  // Card M14: the same binding also serves the meeting find's per-person leaf
  // (EngineRpc.pricePerson), typed by meeting-placement/leaf-rpc.ts so the
  // engine module stays free of placement types.
  ENGINE_RPC?: import("./engine/fanout").EngineRpcBinding & import("./meeting-placement/leaf-rpc").MeetingLeafBinding;
  // Workers Rate Limiting bindings for the public availability reads
  // (public-read/rate-limit.ts). Not vars: the limit and period are the
  // `simple = { limit, period }` of each env block's [[ratelimits]] entries
  // in wrangler.toml (bindings do not inherit; each env has its own
  // namespace_id; vitest.workspace.ts mirrors the top-level values). Tune
  // them there and redeploy. Defaults: IP 30 / 60 s per client IP (IPv6 by
  // /64), every request, shared by the booking and poll reads; TARGET
  // 120 / 60 s per booking slug or poll id, spent only when a cache miss reads
  // the calendar. Optional only so an off-platform run fails open with a
  // `public_read_limiter_unbound` warning; every env block declares both.
  // Runbook §K "Public read cache and limits".
  PUBLIC_READ_IP_LIMITER?: import("./public-read/rate-limit").RateLimitBinding;
  PUBLIC_READ_TARGET_LIMITER?: import("./public-read/rate-limit").RateLimitBinding;
  // SR-02: the per-subject /v1 write budget (middleware/write-limit.ts), the
  // third [[ratelimits]] entry of every env block (600 / 60 s per bearer
  // subject, the actor under act-as). Optional so an off-platform run fails
  // open with one `v1_write_limiter_unbound` warning; deliberately NOT
  // mirrored in vitest.workspace.ts (the suite's fixture subjects write far
  // faster than any client). test/public-read/wiring.test.ts pins both.
  V1_WRITE_LIMITER?: import("./public-read/rate-limit").RateLimitBinding;

  // Vars
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_POLICY_AUD: string;
  /** Public origin of this deployment (OAuth issuer, links in mail). Its
   *  origin is ALSO the durable owner identity stamped on every calendar event
   *  Optical creates (optical_deployment, providers/deployment-scope.ts):
   *  changing it makes this deployment's own chunks and bookings read as
   *  another deployment's. Runbook §I, "Changing OAUTH_ISSUER". */
  OAUTH_ISSUER: string;
  GOOGLE_OAUTH_REDIRECT_URI: string;
  SCHEDULER_TZ: string;
  MS_PROVIDER_ENABLED?: string;          // "true" enables Microsoft sign-in (dev first)
  MICROSOFT_OAUTH_CLIENT_ID?: string;
  MICROSOFT_OAUTH_CLIENT_SECRET?: string; // secret (op-injected); Entra secrets expire <=24 months
  MICROSOFT_TENANT?: string;             // default "common"
  OPERATOR_EMAIL: string;
  // Per-attempt budget (ms) for a single solver /solve call. Optional; defaults
  // to SOLVER_TIMEOUT_MS in resolve-internal. Stringly-typed like all Worker vars.
  SOLVER_TIMEOUT_MS?: string;
  // Which solver produces a resolve's answer (bespoke engine, card G):
  //   "container" — today's HTTP hop to the solver container (the DEFAULT, so
  //                 the engine deploys dark);
  //   "worker"    — the in-process bespoke engine, no HTTP hop at all;
  //   "shadow"    — container serves, engine runs alongside for a `solver_shadow`
  //                 comparison line (never affects the response);
  //   "fallback"  — engine first, served only when it certifies (OPTIMAL);
  //                 anything else re-solves via the container.
  // Unset or unrecognised ⇒ "container" (fail-safe), with one `solver_engine_unknown`
  // warn line per distinct bad value. See engineMode() in resolve-internal.ts.
  SOLVER_ENGINE?: string;
  // Fallback mode only: how long (ms) an in-process engine solve may take before
  // its answer is distrusted and the container re-solves (`solver_fallback`
  // reason `engine_timeout`). The engine is synchronous, so this is a SERVING
  // guard, not a timeout — it cannot preempt a running solve. Unset/unparseable
  // ⇒ ENGINE_WALL_GUARD_MS (twice the engine's own wall budgets); a parseable
  // value < 1 clamps UP to 1 ms rather than disabling the guard.
  SOLVER_ENGINE_WALL_GUARD_MS?: string;
  // In-process engine wall budgets in SECONDS (fractions allowed), mirroring
  // the container's SOLVER_PASS*_TIME_LIMIT_S posture so a soak can run both
  // solvers at like-for-like budgets via a var flip. Unset/unparseable ⇒ the
  // engine's DEFAULT_BUDGETS (20 s per layer); values ≤ 0 clamp UP to 1 ms.
  // See engineBudgets() in resolve-internal.ts, parsed via
  // util/env-parse.ts's parseEnvNumberWithFloor.
  SOLVER_ENGINE_PASS1_TIME_LIMIT_S?: string;
  SOLVER_ENGINE_PASS2_TIME_LIMIT_S?: string;
  SOLVER_ENGINE_MUS_TIME_LIMIT_S?: string;
  // Card E: fan-out escape hatch master switch. When exactly "true" AND
  // ENGINE_RPC is bound AND the engine's improvement phase is running AND the
  // instance is at/above SOLVER_ENGINE_FANOUT_MIN_CHUNKS chunks, neighbourhood
  // sub-solves are batched out over the RPC binding instead of running
  // in-process. Ships dark ("false" in every env block, ms included); any RPC
  // failure degrades to the sequential path for the rest of the solve
  // (`engine_fanout_degraded`) and never fails the resolve. See
  // fanoutEligible() in engine/fanout.ts and runbook §P.
  SOLVER_ENGINE_FANOUT?: string;
  // Card E: chunk-count threshold below which fan-out is not worth its RPC
  // overhead (the spec's "at n = 1 and small n, in-process beats fan-out").
  // Unset/unparseable ⇒ 24; a value that parses but is < 1 clamps UP to a
  // 1-chunk floor rather than falling back — the low override is exactly what
  // lets `bin/engine-smoke.py --phase fanout` trigger fan-out on a tiny dev
  // problem. See fanoutMinChunks() in engine/fanout.ts, parsed via
  // util/env-parse.ts's parseEnvNumberWithFloor.
  SOLVER_ENGINE_FANOUT_MIN_CHUNKS?: string;
  // System-wide weekly-cron on/off switch. Default OFF: the Monday cron does
  // nothing unless this is exactly "true". When "true", the Monday resolve fans
  // out over every connected subject (listSubjects). Stringly-typed Worker var.
  WEEKLY_CRON_ENABLED?: string;
  // Plan 4: comma-separated membership allow-list. Supports exact emails AND
  // domain wildcards like "*@example.com". Governs who may complete
  // federated login. Optional; when unset, only existing active users + the
  // OPERATOR_EMAIL seed admin may log in.
  MEMBERSHIP_ALLOWLIST?: string;
  // Plan 4: purpose-split crypto keys. Each DEFAULTS to TOKEN_HASH_PEPPER when
  // unset (backward-compat: existing hashes/ciphertexts stay valid). Set
  // distinct Secrets Store values in prod. Rotating HASHING_KEY invalidates all
  // bearer/code hashes (re-auth); rotating ENCRYPTION_KEY invalidates all
  // identity_tokens ciphertexts (re-auth). See docs/runbook.md.
  HASHING_KEY?: string;
  ENCRYPTION_KEY?: string;
  HMAC_KEY?: string;
  // Decision D (Plan 5): when exactly "true", events the user is TENTATIVE on
  // (Google status "tentative") block solver time. Default (unset / any other
  // value) → tentative events do NOT block. Stringly-typed Worker var; read in
  // runResolve and passed as a boolean into buildSolverProblem.
  TENTATIVE_IS_BUSY?: string;
  // Plan 6 brief C + hosted-trial O10b: inactive-user retention window R in
  // days. When this parses to a POSITIVE integer, the daily cleanup cron warns
  // active users idle max(R-14, 1) days (stamping users.retention_warned_at),
  // then offboards those idle R days whose warning is at least 14 UTC days old
  // (see sweep-inactive.ts). Unset / empty / "0" / negative / non-numeric →
  // strict NO-OP (the sweep never runs). Stringly-typed Worker var.
  RETENTION_DAYS?: string;
  // Task done-marking: Google Calendar colorId applied to events for tasks that
  // have been marked done. MUST differ from the scheduler create color "5".
  // getDoneColorId() enforces this constraint at runtime.
  DONE_COLOR_ID?: string;
  // The scheduler create color (Google colorId applied to freshly-created chunk
  // events). Used to repaint chunks back when an API done→pending undo clears
  // completion (DC1). Defaults to "5" (the documented create color) if unset.
  CREATE_COLOR_ID?: string;
  // Diagnostic logging master switch. When exactly "true", debugLog() emits
  // verbose `dbg_*` lines (webhook change detection, resolve window, done-scan)
  // to Workers Observability. Default OFF. See src/log.ts.
  DEBUG_LOG?: string;
  // Per-user busy .ics feed master switch. When exactly "true", the public
  // /cal/<token>/busy.ics feed and the /v1/calendar-feeds management
  // endpoints are live. Unset / "false" / anything else → feature OFF: the
  // public feed 404s and the management endpoints return 403 feature_disabled.
  // Default OFF — the feed serves calendar data authed only by a URL token.
  CALENDAR_FEED_ENABLED?: string;
  // Phase 3: Owned meetings feature flag. When exactly "true", the solver
  // incorporates owned meetings into its constraints. Default OFF. Stringly-typed.
  OWNED_MEETINGS_ENABLED?: string;
  // Phase 3: Minimum notice period in minutes before an owned meeting can be
  // scheduled. Default 1440 (24 hours). Stringly-typed.
  MEETING_MIN_NOTICE_MINUTES?: string;
  // Phase 3: Cap on the churn multiplier for owned meetings. Default 20.
  // Stringly-typed.
  MEETING_CHURN_MULTIPLIER_CAP?: string;
  // Minutes after Optical commits a meeting move during which that meeting is
  // held at its slot (cascade stability). Default 60. Stringly-typed.
  MEETING_COMMIT_STABILITY_MINUTES?: string;
  // Dev only: when exactly "true", the Google OAuth scope list appends
  // calendar.acls so the meeting-smoke harness can manage free/busy sharing
  // (freeBusyReader grants) with the raw token. Prod omits it → prod tokens can
  // never touch ACLs. Stringly-typed.
  GOOGLE_ACL_SCOPE_ENABLED?: string;
  // Dev only: when exactly "true", the Google OAuth scope list appends
  // gmail.readonly so poll-smoke can read the organiser's Sent mail with the
  // raw token instead of an operator pasting each invitee link. Prod omits it
  // → prod tokens can never read the mailbox. Stringly-typed.
  GOOGLE_GMAIL_READ_SCOPE_ENABLED?: string;
  // Non-prod only: when exactly "true", the Microsoft OAuth scope list appends
  // Mail.Read so poll-smoke can read the organiser's Sent Items with the
  // raw token instead of an operator pasting each invitee link. Prod omits
  // it → prod tokens can never read the mailbox. Stringly-typed.
  MICROSOFT_MAIL_READ_SCOPE_ENABLED?: string;
  // Delegated access (plan internal design notes §4.11):
  // exactly "true" lets an assistant operate an executive whose calendar the
  // provider shares with them, and requests the delegation scopes
  // (auth/delegation-scopes.ts). Anything else is off, and is the kill switch:
  // the credential route returns the principal's own grant or throws, so
  // delegated transport stops within the access-token cache TTL. Ships "false"
  // in every env block; never on the hosted trial. Stringly-typed.
  DELEGATION_ENABLED?: string;
  // Delegated access, poll mode (cron/delegated-poll-pass.ts): the cadence,
  // in minutes, at which a delegated principal with no live push channel is
  // replanned from the */5 trigger. Unset/unparseable -> 15; 1-4 clamp up to
  // 5 (the trigger period); "0" turns poll mode off (a kill switch). Only
  // read when DELEGATION_ENABLED is "true". Stringly-typed.
  DELEGATION_POLL_MINUTES?: string;
  // Public booking page master switch; anything other than "true" 404s every
  // /book route so a disabled deployment never advertises the feature.
  BOOKING_PAGE_ENABLED?: string;
  // Turnstile widget site key, embedded in the page HTML.
  TURNSTILE_SITE_KEY?: string;
  // Turnstile secret (a Worker secret, never a var).
  TURNSTILE_SECRET?: string;
  // Meeting-poll master switch; anything other than "true" 404s every /poll
  // route so a disabled deployment never advertises the feature. Default OFF.
  MEETING_POLL_ENABLED?: string;
  // Booking-page decline auto-cancel: grace period (minutes) between the
  // webhook first observing an all-declined booking-page event and the
  // */5 * * * * sweep (cron/booking-decline-sweep.ts) actually cancelling it
  // (misclick protection). Rides BOOKING_PAGE_ENABLED — no separate flag.
  // Stringly-typed. A value that fails to parse (unset, "", non-numeric)
  // falls back to a default of 10; a value that parses but is < 1 ("0", a
  // negative number) clamps UP to a 1-minute floor instead of falling back
  // to the default (see graceMinutes() in booking-decline-sweep.ts, parsed
  // via util/env-parse.ts's parseEnvNumberWithFloor).
  BOOKING_DECLINE_GRACE_MINUTES?: string;
  // Card 3.0: master switch for capturing every live solver `Problem` JSON to
  // R2 (SOLVER_CAPTURE) for the Stage 3 parity corpus. Default OFF; when not
  // exactly "true", zero R2 calls. Never set where SOLVER_CAPTURE is unbound
  // (see above).
  SOLVER_CAPTURE_PROBLEMS?: string;
  // Card 3.0: label stamped into each captured envelope's `env` field so
  // captures are separable by deployment without a D1 join (the worker has no
  // other way to know which deployment it is). Missing ⇒ "unknown" — a
  // mislabelled capture beats a lost one.
  DEPLOY_ENV?: string;
  // Hosted trial: public privacy-policy URL. When set, the /authorize chooser
  // always renders (even with one provider) with a disclosure linking it.
  // Trial-only; unset elsewhere.
  PRIVACY_URL?: string;
  // Hosted trial: public terms URL, linked beside PRIVACY_URL. Trial-only.
  TERMS_URL?: string;
  // Hosted trial: human-readable deployment name for user-facing pages (e.g.
  // the not-invited page). Not DEPLOY_ENV, which is a machine label.
  DEPLOYMENT_LABEL?: string;
  // Hosted trial: free text telling a non-member whom to ask for an invite,
  // shown on the not-invited page. Keeps operator names out of shipped code.
  INVITE_CONTACT?: string;
  // Hosted trial: when exactly "true", enables self-serve account deletion
  // (DELETE /v1/account). Default OFF. Stringly-typed.
  SELF_SERVE_DELETE_ENABLED?: string;
  // When exactly "true", GET /v1/calendar-access-token exists: it hands a
  // calendar:raw-token bearer the user's raw provider (Google/Microsoft)
  // access token. Default OFF; anything else answers 404 not_found before
  // auth, as SELF_SERVE_DELETE_ENABLED does. On only in the smoke deployments, for
  // bin/_smoke_lib.py; every other env pins "false". Stringly-typed.
  CALENDAR_RAW_TOKEN_ENABLED?: string;
  // Hosted trial: when exactly "true", operator mail (deletion confirmations,
  // retention warnings) is sent via the system mail API (SMTP2GO). Default
  // OFF: sends are silent no-ops (no fetch, no log line). Needs SYSTEM_MAIL_FROM and
  // SYSTEM_MAIL_API_KEY. Stringly-typed.
  SYSTEM_MAIL_ENABLED?: string;
  // Hosted trial: sender address for system mail (see SYSTEM_MAIL_ENABLED).
  SYSTEM_MAIL_FROM?: string;
  // Hosted trial: when exactly "true", offboard (and the OAuth callback's
  // refusal paths) revoke the user's grant at the IdP (Google's revoke
  // endpoint; Microsoft is a no-op). Default OFF, and it must stay off in
  // every env that shares its Google OAuth client with another (prod and dev
  // do): Google's revoke removes the whole user<->client grant, so a revoke in
  // any one env (e.g. a dev smoke offboard) would kill that Google account's
  // credential in all of them. The trial env has its own Google project (plan
  // D2), so the grant it revokes is its own. Stringly-typed.
  UPSTREAM_REVOKE_ENABLED?: string;
  // Agent-confirm gate: comma-separated OAuth client ids whose consequential
  // actions return 202 awaiting_confirmation and run only once the user
  // confirms by email; "*" = every client. Unset = no client gated.
  AGENT_CONFIRM_CLIENT_IDS?: string;
  // Per-subject outbound mail cap per UTC day (429 past it). Unset = code
  // default 50. Stringly-typed.
  OUTBOUND_MAIL_DAILY_CAP?: string;
  // Meeting find call limits per rolling hour (meeting-find/config.ts):
  // provider calls on one attendee's credential (default 120; over it the
  // attendee's meetings are priced frozen) and attendee calls one requester's
  // finds may cause (default 500; over it 429). "0" is a kill switch.
  MEETING_FIND_ATTENDEE_HOURLY_CALLS?: string;
  MEETING_FIND_REQUESTER_HOURLY_CALLS?: string;
  // Internal meeting find (handlers/meeting-find.ts, meeting-find/config.ts).
  // Master switch: exactly "true" enables findMeetingTime/bookMeetingTime;
  // anything else is 403 feature_disabled after auth. Default OFF.
  MEETING_FIND_ENABLED?: string;
  // Group cost policy name (meeting-placement/policy.ts policyFor); unset or
  // unknown -> normalised_sum (an unknown name is logged).
  MEETING_FIND_COST_POLICY?: string;
  // Finds per requester (actor) per rolling hour, over audit_log meeting_find
  // rows. Unset/unparseable -> 20; "0" = no finds (kill switch).
  MEETING_FIND_HOURLY_LIMIT?: string;
  // Earliest start offered, minutes from now. Unset/unparseable -> 60.
  MEETING_FIND_MIN_NOTICE_MINUTES?: string;
  // K, the shortlisted slots priced exactly. Unset/unparseable -> 8; below 5
  // clamps up to 5 (the maxOptions max).
  MEETING_FIND_SHORTLIST?: string;
  // The whole find's wall budget, seconds (provider reads included; may be
  // fractional). Unset/unparseable -> 20; negative clamps to 0. "0" leaves no
  // time for any exact solve: every option is priced from estimates and
  // every person comes back certified: false (smoke only).
  MEETING_FIND_WALL_BUDGET_S?: string;
  // Wall guard on every engine pass of a what-if, ms. Unset/unparseable ->
  // 300; negative clamps to 0. "0" stops every pass at once, so the find
  // answers from estimates (certified: false); smoke only.
  MEETING_FIND_PASS_TIME_LIMIT_MS?: string;
  // Per-person fan-out (card M14, meeting-find/config.ts leafRunnerFor):
  // exactly "true" prices each Optical participant's leaf over ENGINE_RPC
  // (EngineRpc.pricePerson) when ENGINE_RPC is bound and there are at least 2
  // Optical participants; otherwise leaves run in-process. A failed or
  // timed-out leaf re-runs in-process and the find still answers
  // (`meeting_find_fanout {leaves, rpc_failed, wall_ms}`). Ships dark:
  // "false" in every wrangler.toml vars block.
  MEETING_FIND_FANOUT?: string;
  // Group-cost meeting moves (group-moves/config.ts; plan
  // internal design notes "Flag and tunables").
  // Flag: exactly "true" enables, and only with OWNED_MEETINGS_ENABLED="true".
  // Default OFF; stated in every wrangler.toml vars block.
  GROUP_COST_MOVES_ENABLED?: string;
  // Tunables, left to the code defaults (not in wrangler.toml). Each:
  // unset/unparseable -> default, negative -> 0, "0" turns that thing off.
  // Placements (not reuses) per organiser per rolling hour. Default 12.
  GROUP_MOVE_HOURLY_LIMIT?: string;
  // Placements in one resolve. Default 3.
  GROUP_MOVE_MAX_PER_RESOLVE?: string;
  // Wall budget for all placements of one resolve, seconds. Default 15.
  GROUP_MOVE_WALL_BUDGET_S?: string;
  // Placement memo lifetime, minutes. Default 60.
  GROUP_MOVE_REUSE_MINUTES?: string;
  // Cool-down after a committed fit move, hours. Default 24.
  GROUP_MOVE_FIT_COOLDOWN_HOURS?: string;
  // A found meeting starting sooner than this (minutes) is not moved.
  // Default 1440. Ordinary owned meetings use MEETING_MIN_NOTICE_MINUTES.
  FOUND_MEETING_MIN_NOTICE_MINUTES?: string;
  // Slots priced exactly. Unset -> MEETING_FIND_SHORTLIST's effective value;
  // floor 2.
  GROUP_MOVE_SHORTLIST?: string;
  // Per engine pass wall guard, ms. Unset -> MEETING_FIND_PASS_TIME_LIMIT_MS's
  // effective value.
  GROUP_MOVE_PASS_TIME_LIMIT_MS?: string;
  // Calls on one person's credential per rolling hour (finds and group moves
  // summed). Unset -> MEETING_FIND_ATTENDEE_HOURLY_CALLS's effective value.
  GROUP_MOVE_ATTENDEE_HOURLY_CALLS?: string;
  // When exactly "true", a different provider subject signing in with an
  // existing account's email is refused instead of rebinding. Default OFF.
  REFUSE_PROVIDER_REBIND?: string;
  // Require exact provider scopes: a sign-in missing product scopes is
  // refused. Default "true" (absent = true); only exactly "false" lets it
  // through.
  REQUIRE_EXACT_PROVIDER_SCOPES?: string;
  // Days after offboard before the deactivated users row is deleted and the
  // audit_log subject pseudonymised. "0" (or unset) = keep indefinitely.
  DELETED_ACCOUNT_RETENTION_DAYS?: string;
  // Public availability reads (GET /book/{slug}/slots, GET /poll/{id}/grid,
  // PUT /poll/{id}/response): seconds one owner's calendar read may be reused
  // from the per-colo Cache API (public-read/events-cache.ts). Unset, empty,
  // unparseable or negative ⇒ 60; "0" turns the cache off (every read live);
  // capped at 300. The booking claim and the poll booking engine always read
  // live, whatever this says. Runbook §K "Public read cache and limits".
  PUBLIC_READ_CACHE_TTL_SECONDS?: string;

  // Secrets
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
  TOKEN_HASH_PEPPER: string;
  // Hosted trial: system mail API key (a Worker secret, never a var). Only
  // read when SYSTEM_MAIL_ENABLED is "true".
  SYSTEM_MAIL_API_KEY?: string;
}
