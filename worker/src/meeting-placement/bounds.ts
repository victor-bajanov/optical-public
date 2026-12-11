// width_p for the group cost policy (plan "Cost model", "Why width_p is
// config-derived"): what ONE meeting can cost a person in fit and
// displacement, from their effective `meeting` context config and weights,
// with no solve. Drops are not in it; they are the policy's first key.
//
// Pure: no I/O, no env, no clock. The fit arithmetic is the engine's own
// (`rawChunkFit`, engine/substrate.ts) so a width and the engine's `fit`
// component are in the same objective units and cannot drift.
import { FitCurve, rawChunkFit } from "../engine/substrate";
import { ceilToLocalGrid, localNaiveMs } from "../planning/datetime";
import type { BusinessHours, ContextConfig, Weekday, Weights } from "../planning/solver-contract";

const QUARTER_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const QUARTERS_PER_DAY = 96;
// Date#getUTCDay order (0 = Sunday) on a local-naive instant.
const WEEKDAY_BY_UTC_DAY: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export type WidthWeights = Pick<Weights, "time_of_day_fit_per_15min" | "churn_per_15min_moved">;

export interface WidthInput {
  /** The person's effective `meeting` context config. */
  meeting: ContextConfig;
  weights: WidthWeights;
  /** The find window, ISO instants; a start qualifies when its meeting ends by `end`. */
  window: { start: string; end: string };
  durationMinutes: number;
  /** The person's effective tz: fit and hours are read in their local time. */
  tz: string;
  /** The person's business hours. The find only offers in-hours starts, so
   *  the fit range is taken over those (same rule as the engine's
   *  business-hours floor: a listed day, start ≥ hours.start, end ≤
   *  hours.end, no midnight crossing). null = every start in the window. */
  businessHours: BusinessHours | null;
}

function hhmm(s: string): number {
  const [h, m] = s.split(":");
  return Number(h) * 60 + Number(m);
}

function localMinuteOfDay(utcMs: number, tz: string): number {
  const local = localNaiveMs(utcMs, tz);
  return Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
}

function fitInObjectiveUnits(
  curve: FitCurve,
  fitWeight: number,
  startMs: number,
  durationMinutes: number,
  tz: string,
): number {
  if (!fitWeight) return 0;
  return fitWeight * rawChunkFit(curve, localMinuteOfDay(startMs, tz), durationMinutes);
}

/** The meeting's own fit cost at `startIso` on the person's meeting curve, in
 *  objective units (raw engine fit × `time_of_day_fit_per_15min`). */
export function meetingFitAt(
  meeting: ContextConfig,
  weights: WidthWeights,
  startIso: string,
  durationMinutes: number,
  tz: string,
): number {
  return fitInObjectiveUnits(
    new FitCurve(meeting.fit_curve),
    weights.time_of_day_fit_per_15min,
    Date.parse(startIso),
    durationMinutes,
    tz,
  );
}

/** width_p = (worst − best meeting-curve fit over the window's in-hours
 *  local 15-min starts) + churn of moving `durationMinutes` at the person's
 *  churn rate. */
export function meetingWidth(input: WidthInput): number {
  const { meeting, weights, window, durationMinutes, tz, businessHours } = input;
  const churn = (durationMinutes / 15) * weights.churn_per_15min_moved;

  let best = Infinity;
  let worst = -Infinity;
  if (weights.time_of_day_fit_per_15min) {
    const curve = new FitCurve(meeting.fit_curve);
    const endMs = Date.parse(window.end);
    const durMs = durationMinutes * 60_000;
    const hours = businessHours && {
      days: new Set(businessHours.days),
      start: hhmm(businessHours.start),
      end: hhmm(businessHours.end),
    };
    // Fit depends only on the local start minute, so once every qualifying
    // minute of the day has been seen the range is final (a week window
    // stops after about a day of Intl reads).
    const qualifying = hours
      ? Math.max(0, Math.floor((hours.end - durationMinutes - hours.start) / 15) + 1)
      : QUARTERS_PER_DAY;
    const seen = new Set<number>();
    for (
      let t = ceilToLocalGrid(Date.parse(window.start), 15, tz);
      t + durMs <= endMs && seen.size < qualifying;
      t += QUARTER_MS
    ) {
      const local = localNaiveMs(t, tz);
      const minute = Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
      if (hours) {
        const day = WEEKDAY_BY_UTC_DAY[new Date(local).getUTCDay()]!;
        if (
          !hours.days.has(day) ||
          minute < hours.start ||
          minute + durationMinutes > hours.end ||
          minute + durationMinutes > 24 * 60
        ) {
          continue;
        }
      }
      if (seen.has(minute)) continue;
      seen.add(minute);
      const f = weights.time_of_day_fit_per_15min * rawChunkFit(curve, minute, durationMinutes);
      if (f < best) best = f;
      if (f > worst) worst = f;
    }
  }
  const fitRange = worst >= best ? worst - best : 0;
  return fitRange + churn;
}
