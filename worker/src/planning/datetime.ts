import type { LocalNaive } from "./solver-contract";

function formatInZone(utcMillis: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).formatToParts(new Date(utcMillis));
  const get = (t: string) => {
    const p = parts.find((p) => p.type === t);
    if (!p) throw new Error(`missing part ${t}`);
    return p.value;
  };
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

function getOffsetMinutes(utcMillis: number, tz: string): number {
  const localStr = formatInZone(utcMillis, tz);
  const localUtcMillis = Date.parse(localStr + "Z");
  return Math.round((localUtcMillis - utcMillis) / 60_000);
}

/** Wall-clock time of instant `utcMillis` in `tz`, as milliseconds of the
 *  equivalent naive UTC datetime (so plain arithmetic on the result is naive
 *  local arithmetic). Unlike toLocalNaive it accepts any minute. */
export function localNaiveMs(utcMillis: number, tz: string): number {
  return Date.parse(formatInZone(utcMillis, tz) + "Z");
}

export function toLocalNaive(iso: string, tz: string): LocalNaive {
  const instant = Date.parse(iso);
  if (Number.isNaN(instant)) {
    throw new Error(`invalid ISO datetime: ${iso}`);
  }
  const local = formatInZone(instant, tz);
  const [, , mm, ss] = local.match(/T(\d\d):(\d\d):(\d\d)$/) ?? [];
  if (mm === undefined || ss === undefined) {
    throw new Error(`unparseable local datetime: ${local}`);
  }
  if (parseInt(mm) % 15 !== 0 || parseInt(ss) !== 0) {
    throw new Error(
      `datetime ${iso} (${local} in ${tz}) is not aligned to a 15-minute boundary`,
    );
  }
  return local as LocalNaive;
}

/**
 * The [Monday 00:00, next Monday 00:00) window, expressed in `tz`, that
 * CONTAINS `iso`. "This Monday" semantics: a mid-week instant maps back to the
 * Monday on or before it — NOT the next Monday. Both boundaries are real instants
 * anchored to local midnight (Mon 00:00 in `tz`), so the window aligns with how
 * weeks are committed and stays correct across DST. Used to re-resolve the
 * calendar week an edited event falls in, and as the week-identity bucket
 * everywhere (supersede, baselines, accept). The Monday cron uses
 * upcomingLocalWeekWindow instead. Anchoring locally matters: a 09:00 Monday-AEST chunk is
 * 23:00Z the prior Sunday, so a UTC-Monday window would wrongly exclude it.
 */
export function localWeekWindow(iso: string, tz: string): { start: string; end: string } {
  const instant = Date.parse(iso);
  if (Number.isNaN(instant)) {
    throw new Error(`invalid ISO datetime: ${iso}`);
  }
  // Local calendar date (YYYY-MM-DD) of the instant in `tz`.
  const localDate = formatInZone(instant, tz).slice(0, 10);
  const y = parseInt(localDate.slice(0, 4), 10);
  const m = parseInt(localDate.slice(5, 7), 10);
  const d = parseInt(localDate.slice(8, 10), 10);
  // Weekday of that bare calendar date. Date.UTC on Y-M-D is a pure calendar
  // computation (no zone involved), so getUTCDay gives the correct weekday.
  const dayMs = Date.UTC(y, m - 1, d);
  const daysSinceMonday = (new Date(dayMs).getUTCDay() + 6) % 7; // Mon=0 … Sun=6
  const mondayMs = dayMs - daysSinceMonday * 86_400_000;
  const naiveMidnight = (ms: number): LocalNaive => {
    const dt = new Date(ms);
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    return `${dt.getUTCFullYear()}-${mm}-${dd}T00:00:00` as LocalNaive;
  };
  return {
    start: fromLocalNaiveCompatible(naiveMidnight(mondayMs), tz),
    end: fromLocalNaiveCompatible(naiveMidnight(mondayMs + 7 * 86_400_000), tz),
  };
}

/**
 * The week starting on the local Monday NEAREST to `iso`, in `tz`: that is,
 * localWeekWindow(iso + 3.5 days, tz). Used by the Monday cron, which fires at
 * one instance-wide instant (Sun 15:00 UTC). Anywhere from UTC−12 to UTC+14
 * that instant is between Sun 03:00 and Mon 05:00 local, so +3.5 days always
 * lands inside the week starting on the Monday just begun (east) or about to
 * begin (west). localWeekWindow(now) would instead re-resolve the ENDING week
 * for anyone still on Sunday (e.g. London at Sun 16:00). For Sydney it gives
 * the same week as localWeekWindow(now).
 */
export function upcomingLocalWeekWindow(iso: string, tz: string): { start: string; end: string } {
  const instant = Date.parse(iso);
  if (Number.isNaN(instant)) {
    throw new Error(`invalid ISO datetime: ${iso}`);
  }
  return localWeekWindow(new Date(instant + 3.5 * 86_400_000).toISOString(), tz);
}

/** The zone's offset at `ms`, in ms (local wall clock minus UTC). */
function offsetMsAt(ms: number, tz: string): number {
  // localNaiveMs works at whole-second precision; compare like with like.
  const wholeSecond = ms - (((ms % 1000) + 1000) % 1000);
  return localNaiveMs(wholeSecond, tz) - wholeSecond;
}

const mod = (x: number, m: number): number => ((x % m) + m) % m;

/** The first instant at or after `ms` whose wall clock in `tz` is on the
 *  `stepMinutes` grid counted from local midnight (10:00, 10:30, … for 30).
 *  Booking slots and poll cells use this rather than the UTC epoch grid,
 *  which in a zone off the half-hour (Kathmandu +5:45) only ever offers :15
 *  and :45 local. A whole-hour or half-hour zone gets the same answer as
 *  the epoch grid. */
export function ceilToLocalGrid(ms: number, stepMinutes: number, tz: string): number {
  const stepMs = stepMinutes * 60_000;
  let t = ms;
  // Re-check after a move: an offset change between ms and t (DST) can move
  // the wall clock off the grid. Offsets change at most once per step.
  for (let i = 0; i < 3; i++) {
    const r = mod(t + offsetMsAt(t, tz), stepMs);
    if (r === 0) return t;
    t += stepMs - r;
  }
  return t;
}

/** The last instant at or before `ms` on the local `stepMinutes` grid in
 *  `tz`; the floor twin of {@link ceilToLocalGrid}. */
export function floorToLocalGrid(ms: number, stepMinutes: number, tz: string): number {
  return ms - mod(ms + offsetMsAt(ms, tz), stepMinutes * 60_000);
}

const QUARTER_MS = 15 * 60_000;

/** Round an ISO-Z instant UP to the next 15-minute boundary, returned as ISO-Z.
 *  This is the instant-domain quarter rounding the placement floor needs: the
 *  current moment is snapped FORWARD to the next slot the solver can place into
 *  (an already-aligned instant is left unchanged). Also used for window.end and
 *  external-event end so the solver's cutoff/event-block fully covers the real
 *  range (no truncation). */
export function ceilToQuarter(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`invalid ISO datetime: ${iso}`);
  const rounded = Math.ceil(ms / QUARTER_MS) * QUARTER_MS;
  return new Date(rounded).toISOString();
}

/** True when an ISO instant sits on a 15-minute boundary (the solver's grid in
 *  every zone, whose offsets are all whole quarters). Unparseable is false. */
export function isOnQuarter(iso: string): boolean {
  return Date.parse(iso) % QUARTER_MS === 0;
}

/** Round an ISO-Z instant DOWN to the nearest 15-minute boundary, returned as
 *  ISO-Z. The floor twin of {@link ceilToQuarter}: used for window.start and
 *  external-event start so the solver sees a slot that fully CONTAINS the real
 *  start. */
export function floorToQuarter(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`invalid ISO datetime: ${iso}`);
  const rounded = Math.floor(ms / QUARTER_MS) * QUARTER_MS;
  return new Date(rounded).toISOString();
}

/** The placement floor for a resolve: the earliest instant the solver may place
 *  a chunk into. It is `max(weekStart, ceilToQuarter(now))` — i.e. the start of
 *  the week's window, but never earlier than the next quarter-hour slot from now.
 *
 *  SELECTION/FETCH stay week-wide; only PLACEMENT is floored. This keeps an
 *  undone Monday task selected on Wednesday while preventing it (or anything
 *  else) from being scheduled onto an already-elapsed day or slot.
 *
 *  - mid-week:      now > weekStart → floor = ceilToQuarter(now).
 *  - start-of-week: now <= weekStart → floor = weekStart (no narrowing).
 *  - future week:   now < weekStart → floor = weekStart (no behavior change).
 *
 *  Returned as ISO-Z. `windowStartISO` is assumed already quarter-aligned (it is
 *  a local-Monday-midnight boundary); we compare instants, so the larger wins. */
export function computePlacementFloor(windowStartISO: string, nowISO: string): string {
  const weekStartMs = Date.parse(windowStartISO);
  if (Number.isNaN(weekStartMs)) throw new Error(`invalid ISO datetime: ${windowStartISO}`);
  const ceilNow = ceilToQuarter(nowISO);
  const ceilNowMs = Date.parse(ceilNow);
  return ceilNowMs > weekStartMs ? ceilNow : new Date(weekStartMs).toISOString();
}

/** A week whose window has fully elapsed: `windowEnd <= now`. Resolving such a
 *  week is pointless and harmful — placementFloor would exceed windowEnd and the
 *  solver would mass-drop every task. The week-iterating callers (webhook replan,
 *  Monday cron) skip these weeks. Current/future weeks return false. */
export function isWeekFullyPast(windowEndISO: string, nowISO: string): boolean {
  const endMs = Date.parse(windowEndISO);
  const nowMs = Date.parse(nowISO);
  if (Number.isNaN(endMs)) throw new Error(`invalid ISO datetime: ${windowEndISO}`);
  if (Number.isNaN(nowMs)) throw new Error(`invalid ISO datetime: ${nowISO}`);
  return endMs <= nowMs;
}

export function fromLocalNaive(local: LocalNaive, tz: string): string {
  const ms = resolveLocalNaive(local, tz);
  if (ms === null) {
    // Neither offset produced the requested local time → DST gap.
    throw new Error(
      `local time ${local} does not exist in ${tz} (DST gap)`,
    );
  }
  return new Date(ms).toISOString();
}

/** fromLocalNaive with Temporal's "compatible" disambiguation: a local time
 *  inside a spring-forward gap converts with the pre-transition offset, which
 *  lands it forward by the gap's length (Santiago's nonexistent 2026-09-06
 *  00:30 → 01:30 local; a nonexistent 00:00 → the day's first instant). An
 *  existing time is exact, and an overlap takes the earlier instant, as in
 *  fromLocalNaive. Used wherever a day bound, recurrence time or solver
 *  placement must not throw on a DST gap; fromLocalNaive stays strict. */
export function fromLocalNaiveCompatible(local: LocalNaive, tz: string): string {
  const ms = resolveLocalNaive(local, tz);
  if (ms !== null) return new Date(ms).toISOString();
  const pretendUtcMillis = Date.parse(local + "Z");
  // Every real offset is within ±14 h, so 15 h before the pretend-UTC instant
  // is before the transition: that instant's offset is the pre-gap one.
  const before = getOffsetMinutes(pretendUtcMillis - 15 * 3_600_000, tz);
  return new Date(pretendUtcMillis - before * 60_000).toISOString();
}

/** The UTC ms of `local` in `tz` (the earlier one in an overlap), or null when
 *  the local time falls in a DST gap. */
function resolveLocalNaive(local: LocalNaive, tz: string): number | null {
  // Strategy: treat local as if it were UTC to get a starting instant,
  // then use the zone's offset at that instant to find the UTC candidate.
  // Verify each candidate by re-formatting in the zone.
  //
  // DST edge cases:
  //   - Spring-forward gap: the local time doesn't exist; no candidate verifies.
  //   - Fall-back overlap: the local time exists at two offsets; pick earlier UTC.
  const pretendUtcMillis = Date.parse(local + "Z");
  if (Number.isNaN(pretendUtcMillis)) {
    throw new Error(`invalid local datetime: ${local}`);
  }

  // Build a set of candidate UTC instants to try by probing both sides of any
  // DST transition.  We try the offset at pretendUtcMillis and also at
  // pretendUtcMillis ± the DST step (typically 60 min).
  const offset1 = getOffsetMinutes(pretendUtcMillis, tz);
  const candidate1 = pretendUtcMillis - offset1 * 60_000;
  const verify1 = formatInZone(candidate1, tz);

  // Probe additional offsets by sampling around candidate1 (±DST step = 60 min).
  // This handles:
  //   - Spring-forward gap: candidate1 lands post-gap; candidate from probing
  //     the pre-gap region also won't verify → neither valid → DST gap.
  //   - Fall-back overlap: candidate1 lands post-transition; probing 60 min
  //     earlier finds the pre-transition candidate → both valid → pick earlier.
  const DST_STEP_MS = 60 * 60_000;
  const probeMillis = candidate1 - DST_STEP_MS;
  const offset2 = getOffsetMinutes(probeMillis, tz);
  const candidate2 = pretendUtcMillis - offset2 * 60_000;
  const verify2 = formatInZone(candidate2, tz);

  const valid: number[] = [];
  if (verify1 === local) valid.push(candidate1);
  if (verify2 === local && candidate2 !== candidate1) valid.push(candidate2);

  if (valid.length === 0) return null;

  // If two valid candidates, prefer the earlier UTC instant (pre-transition).
  return valid.reduce((a, b) => (a < b ? a : b));
}
