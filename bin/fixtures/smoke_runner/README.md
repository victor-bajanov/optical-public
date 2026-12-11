# smoke_runner result-parsing fixtures

Combined-stream (stdout+stderr merged, as the runner's
`subprocess.run(..., stderr=subprocess.STDOUT)` tee produces) excerpts, one
per grammar family x outcome, built from the exact format strings verified
against harness source during the WP1 audit (see
internal design notes). Each file's expected exit code
is noted below (WP1's tests pass `exit_code` alongside the fixture text —
the fixture itself carries no exit code).

Fixtures with a real producer are generated from it (2026-11-07, smoke
assertion audit), not typed: the `regression_*.txt` tables come from
`regression-smoke.py`'s own `render_summary()` through `rich` at width 200
(see MINOR-1), `colon_identity_summary_*.txt` from `identity-smoke.py`'s
`summary_lines()`, and `colon_delegation_summary_pass.txt` from
`_smoke_lib.format_summary()` over `delegation-smoke.py`'s real Google
`ladder()`. The `dash_poll_*.txt` files are generated in poll-smoke's own
shapes (`RunState.ok/skip/fail`, the CLEANUP block whose header always
prints, `=== SUMMARY ===`, `run_verdict`'s terminal) over its 55 green-run
labels. Everything else is hand-typed from the harness's real format strings
and print order, re-checked against the source in the same audit.

None of these is a capture of a live run. `classify_run`'s exit-code
cross-check is deliberately the guard for that gap — re-validate this set
against a real captured log during the first live campaign against the
smoke envs, and update any fixture whose real output has drifted.

## MINOR-1 — COLUMNS=200 and the regenerated regression fixtures

`compose_env` now sets `COLUMNS=200` in every composed child environment.
Without it, `rich`'s `Console` falls back to 80 columns when piped (no tty,
no `COLUMNS` env var) — confirmed by actually rendering
`regression-smoke.py`'s `render_summary()` at both widths: at 80, the
`owned-meetings` row's label truncates to `Lowned-meeti…` (an ellipsis,
U+2026, which isn't in `_REGRESSION_ROW_RE`'s label character class), so the
row silently fails to parse; long `Notes` cells also word-wrap onto
continuation rows. At `COLUMNS=200` neither happens — confirmed against the
real `render_summary()` output, not assumed. `regression_pass.txt` and
`regression_fail.txt` below are that width-200 output verbatim (plus the
`active account: ...` line `main()` prints before the table), captured via a
scratch script that loads `regression-smoke.py` with the repo's own
`importlib.util.spec_from_file_location` pattern, builds `LevelResult`
rows, and renders them through `rich.console.Console(file=StringIO(),
width=200, no_color=True)`. Re-run that same approach if `render_summary`'s
column set or spacing ever changes, rather than hand-editing these two
files.

| file | family | harness | exit | notes |
|---|---|---|---|---|
| `dash_booking_base_pass.txt` | dash | booking-smoke (base) | 0 | B1-B10b with a `B8b SKIP` (owner's Sent folder unreadable), `ALL PASS`, a CLEANUP block with no `NOT cleaned` header (printed only when something is left) |
| `dash_booking_decline_pass.txt` | dash | booking-smoke (decline) | 0 | D1-D10b with the `D7 — waiting …` and `NOTE: D7 …` lines (not levels) and `D7 SKIP` (the real cron won), `DECLINE PASS` (a mid-run checkpoint, not the terminal), A1-A4 PASS, `ALL PASS` |
| `dash_booking_dirty_cleanup_exit0.txt` | dash | booking-smoke | 0 (synthetic) | `ALL PASS` then `CLEANUP — NOT cleaned:` with an item and a `CRITICAL:` item — R4: residue after a green run is SUSPECT (booking itself exits 1 on residue now) |
| `dash_config_pass.txt` | dash | config-smoke | 0 | every real step line (C1, C2, R0, C3, C3b, C4-C7, C7b-C7d, N1-N7, C8, C9); `STARTUP OK` and the unlabelled `NOTE — resolve 502` line are not levels |
| `dash_config_suspect_no_terminal.txt` | dash | config-smoke | 0 (synthetic) | `dash_config_pass.txt` without `ALL PASS` — the missing-terminal-marker SUSPECT rule |
| `dash_engine_partial.txt` | dash | engine-smoke (`--no-tail`, fallback) | 0 | P0/STARTUP/SEED/R1/R2/F1 PASS, E0/F2 SKIP, `CLEANUP PASS`, terminal `PARTIAL PASS (log checks skipped)` (engine-smoke's `terminal_line(None)`) → PARTIAL, never PASS |
| `dash_feed_fail.txt` | dash | feed-smoke | 1 | `F2 FAIL`: `sys.exit(f"F2 FAIL ...\n{ics_regex[:2000]}")` raises SystemExit, whose message (with the embedded ICS snippet) is printed by the interpreter's default handler only AFTER the `finally` block's own cleanup has run, so the merged stream is F1 PASS, then F2 FAIL + its embedded ICS snippet, with no terminal marker |
| `dash_poll_pass.txt` | dash | poll-smoke | 0 | all 55 green-run steps incl. the `<STEP>-mail` lines, an empty `CLEANUP — NOT cleaned:` header (clean), `=== SUMMARY ===` (two-space lines must NOT parse), `ALL PASS` |
| `dash_poll_pass_with_skips.txt` | dash | poll-smoke | 0 | as above with `P3-mail`/`P4-mail SKIP` (no mailbox reader), terminal `no failures; 2 step(s) SKIPPED` → PARTIAL |
| `dash_poll_fail.txt` | dash | poll-smoke | 1 | `P4 FAIL`, SUMMARY block, `1 step(s) FAILED` |
| `dash_poll_all_skipped.txt` | dash | poll-smoke | 2 | the feature-off path: `P1 NOTE — … SKIPPING the whole run` (the R6 marker), then the CLEANUP block |
| `dash_poll_unknown_label_exit0.txt` | dash | poll-smoke | 0 (synthetic) | the green run plus a `P8 PASS` line the registry's poll label table doesn't know → SUSPECT |
| `dash_timezone_pass_with_skip.txt` | dash | timezone-smoke | 0 | Z1-Z7 with `Z1.tz SKIP` (no token for the deployed vars) then `ALL PASS` → PARTIAL: a SKIP level is never a full pass whatever the terminal says |
| `dash_suspect_fail_line_exit0.txt` | dash | booking-smoke | 0 (synthetic) | a `FAIL` level line present despite exit 0 → SUSPECT |
| `colon_multiuser_pass.txt` | colon | multiuser-smoke | 0 | all 8 levels in the harness's own run order `1,2,3,4,5,6,8,7` (M7 destructive, last), `TOTAL 8/8` |
| `colon_multiuser_fail.txt` | colon | multiuser-smoke | 1 | one `FAIL`, `TOTAL 2/3` |
| `colon_meeting_pass_with_skip.txt` | colon | meeting-smoke (2-account) | 0 | genuine PASS and SKIP-via-notes (`tag==PASS`, `notes` starts `SKIP:`), the bare stdout `{label} SKIP: ...` line alongside (must NOT parse — no colon after the label), `TOTAL pass=4 skipped=2 of 6` |
| `colon_meeting_all_skipped.txt` | colon | meeting-smoke (2-account) | 2 | every level skipped, `TOTAL pass=0 skipped=6 of 6`, `ALL SCENARIOS SKIPPED` banner (the R6 marker). Reused with `exit_code=0` for the all-SKIP SUSPECT rule. |
| `colon_ms_pass.txt` | colon | ms-smoke | 0 | levels 1-6, `TOTAL pass=6 skipped=0 of 6` |
| `colon_ms_fail.txt` | colon | ms-smoke | 1 | level 3 FAIL gates level 4 into a SKIP, `TOTAL pass=2 skipped=1 of 4` |
| `colon_ms_all_skipped.txt` | colon | ms-smoke (`--levels 6`) | 2 | level 6 SKIP, `TOTAL pass=0 skipped=1 of 1`, `ALL STEPS SKIPPED` banner |
| `colon_identity_summary_pass.txt` | colon | identity-smoke summary file | 0 | generated: I1-I8 with `I7` SKIP, `TOTAL pass=7 skipped=1 of 8` |
| `colon_identity_summary_fail.txt` | colon | identity-smoke summary file | 1 | generated: I4 FAIL, `not run: I5, I6, I7, I8`, `TOTAL pass=3 skipped=0 of 8`, `cleanup: FAIL …`; with exit 0 → SUSPECT (the TOTAL doesn't add up) |
| `colon_delegation_summary_pass.txt` | colon | delegation-smoke summary file | 0 | generated over the Google ladder's 15 steps |
| `regression_pass.txt` | regression | regression-smoke | 0 | generated: `L1`..`L8` incl. `L5.1`/`L5.2`, `TOTAL 9/9  wall=55.6s  skipped=0` |
| `regression_fail.txt` | regression | regression-smoke | 1 | generated: `L6 FAIL` plus the `Lowned-meetings` quirk row (no space after `L`), `TOTAL 1/2  wall=11.0s  skipped=0` |
| `regression_skip_mixed.txt` | regression | regression-smoke | 0 | generated: L1 PASS and an `owned-meetings` `SKIP` row (status cell SKIP, Notes `SKIP: …`), `TOTAL 1/2 … skipped=1` → PARTIAL (any skipped level, every parser) |
| `regression_all_skipped.txt` | regression | regression-smoke | 2 | generated: only the SKIP row, `TOTAL 0/1 … skipped=1` (that line is the all-skipped marker) |
| `regression_webhook_check_pass.txt` | check | regression-smoke `--webhook-check` | 0 | `webhook-check OK: replanned plan …` and `webhook-check model OK: …` — both required |
| `regression_feed_check_pass.txt` | check | regression-smoke `--feed-check` | 0 | `feed-check OK: …` and `feed-check revoke OK: …` — both required |
| `regression_feed_check_skipped.txt` | check | regression-smoke `--feed-check` | 2 | `feed-check SKIP: CALENDAR_FEED_ENABLED is OFF …` → ALL_SKIPPED (SUSPECT with exit 0) |
| `none_reset_pass.txt` | none | reset-smoke-env | 0 | 16 events/week × 5 = 80, terminal `seeded 80 events across …` (required) |
| `none_reset_clear_all_pass.txt` | none | reset-smoke-env `--clear-all` | 0 | adds `cleared entire primary calendar …` (required under `--clear-all`) |
| `none_reset_dry_run.txt` | none | reset-smoke-env `--dry-run` | 0 | `would …` lines ending `would seed 80 events …` → DRY_RUN, never PASS |
| `none_reset_fail.txt` | none | reset-smoke-env | 1 | the harness's own `missing required env var(s): ...` message |

## Grammar notes carried in these fixtures

- **dash** (`^label PASS|FAIL|SKIP|SKIPPED` optionally followed by
  `(parenthetical)` then ` — notes`): requires exactly ONE space between the
  label and the tag, which is what naturally excludes poll-smoke's
  `=== SUMMARY ===` block (`PASS  label  notes`, two spaces) without a
  special-case rule — a second space where the tag should start can never
  match `PASS|FAIL|SKIP|SKIPPED`. `ALL PASS` / `DECLINE PASS` /
  `N step(s) FAILED` / `nothing genuinely exercised` and the not-full-pass
  terminals `PARTIAL PASS (log checks skipped)` / `no failures; N step(s)
  SKIPPED` (both classify PARTIAL) are excluded by exact
  string, not by the grammar, since `ALL PASS` and `DECLINE PASS` otherwise
  parse as valid (label=`ALL`|`DECLINE`, tag=`PASS`) level lines.
- **colon** (`^\s*LABEL: PASS|FAIL  (N.Ns)  notes`): the meeting-smoke
  harness ALSO prints a bare stdout `{label} SKIP: {notes}` line from
  `_skip()` right before its normal stderr status line — that bare line has
  no colon immediately after the label (`2B SKIP: ...`, not `2B: SKIP...`)
  so it never matches this grammar; only the `  2B: PASS  (0.1s)  SKIP:
  ...` status line does, and SKIP is recovered from `tag==PASS and
  notes.startswith("SKIP:")`. The format string is
  `f"  {label}: {tag}  ({secs:.1f}s)  {notes}"` — the two literal spaces
  before `{notes}` are unconditional, so a level with no notes still ends
  the line with a trailing `"  "` (two spaces); the colon fixtures preserve
  that trailing whitespace verbatim rather than trimming it, since
  `classify_run`'s colon terminal-marker check (MINOR-2, below) and
  `_parse_colon` both only care that `\s*` absorbs it, but a future stricter
  grammar could care about the literal bytes.
- **colon terminal markers** (MINOR-2): multiuser's `TOTAL <p>/<n>` and
  meeting/ms-smoke's `TOTAL pass=<g> skipped=<s> of <n>` are both checked by
  `_has_terminal_marker` for the colon family now (previously colon was
  exempt) — an empty or truncated colon-family stream reporting exit 0 is
  SUSPECT, not a silent PASS, matching the dash/regression families'
  existing behaviour.
- **regression**: row grammar keys off `│` (light vertical, U+2502) around
  `L<label>` and the tag cell; Rich's header/border rows use heavy box
  characters (`┃ ━ ┏ ┓ ┡ ┩ └ ┘` etc.) that never appear in this character
  class, so header and border lines are excluded structurally, not by an
  extra skip rule. The authoritative line is always `TOTAL p/n  wall=Ws`
  plus the exit code — the per-row parse is explicitly best-effort per the
  implementation plan.
  The status cell is `PASS|FAIL|SKIP`; the Notes cell (the 5th after the
  status) is captured, and a `SKIP:` note is a SKIP even under a PASS cell.
  With exit 0 the TOTAL must add up (`passed + skipped == run`, `run` equal
  to the levels selected, at least one pass).
- **check** (regression-smoke's `--webhook-check` / `--feed-check` modes,
  `Mode.parser`): `^<mode>[ model|revoke] OK|FAILED|SKIP: notes`. A run
  passes only when every required line for the mode is present; a
  `<mode> cleanup: could not …` line is residue (SUSPECT).
- **none** (reset-smoke-env): no level lines; a live run must end
  `seeded N events across …` (and print `cleared entire primary calendar …`
  under `--clear-all`); a `would seed …` line makes it DRY_RUN.
