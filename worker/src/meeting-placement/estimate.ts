// The cheap estimate (plan internal design notes,
// "Search" step 4). Per candidate slot and Optical participant, in objective
// units (the same units as an exact what-if Δ, so a slot that falls back to
// its estimate sits in the same per-person range):
//
//   e_p(s) = fit      the meeting's own fit on the person's meeting curve
//                     (bounds.ts meetingFitAt: the engine's rawChunkFit ×
//                     time_of_day_fit_per_15min; one definition of fit)
//          + displacement   Σ over movable chunks/meetings under s of
//                     overlapped 15-min slots × churn_per_15min_moved × the
//                     chunk's churn multiplier
//          + load     max(0, meeting minutes that local day + duration −
//                     max_minutes_per_day) / 15 × over_daily_cap_penalty_per_15min
//          + churn    the existing subject's organiser only (a group move):
//                     |s − current start| in 15-min slots × churn_per_15min_moved
//                     × the subject's churn multiplier, the term the exact
//                     what-if charges them (its synthetic task's previous
//                     placement). Without it a near slot a little down the
//                     curve ranks below every far plateau slot and the
//                     shortlist never prices it.
//
// Calendar-only participants contribute 0. The plan names polls/scoring.ts
// fitScoreForChunk for the fit; it omits the end point the engine charges
// (rawChunkFit adds scoreAt(start + duration)), so the Q1 fixture (150 raw →
// 750) only holds for the engine's definition, which meetingFitAt uses.
//
// Pure: no env, no clock, no provider.
import type { ContextConfig, Weights } from "../planning/solver-contract";
import { localNaiveMs } from "../planning/datetime";
import { meetingFitAt } from "./bounds";

const QUARTER_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

export interface EstimateInterval {
  start: string;
  end: string;
}

export type EstimatePersonInput =
  | {
    key: string;
    kind: "optical";
    /** The person's effective tz: fit and the meeting day are local to it. */
    tz: string;
    /** The person's effective `meeting` context config. */
    meeting: ContextConfig;
    weights: Pick<Weights, "time_of_day_fit_per_15min" | "churn_per_15min_moved">;
    /** Current placements of their movable chunks and promoted meetings
     *  (previous_placement), each with its task's churn_multiplier (1 when
     *  the task has none). */
    movable: (EstimateInterval & { churnMultiplier: number })[];
    /** Their existing meetings (for the day load), the subject excluded. */
    meetings: EstimateInterval[];
    /** The existing subject's organiser: where it is now (quarter-floored)
     *  and its churn multiplier. Absent for everyone else and for a new
     *  meeting. */
    subjectMove?: { start: string; churnMultiplier: number };
  }
  | { key: string; kind: "calendar_only" };

export interface PersonEstimate {
  fit: number;
  displacement: number;
  load: number;
  /** The organiser's churn for moving the existing subject (0 otherwise). */
  churn: number;
  total: number;
}

export interface CandidateEstimate {
  start: string;
  /** Σ_p e_p(start). */
  total: number;
  /** e_p(start) per participant key (calendar-only = 0). */
  perPerson: Record<string, number>;
}

function localDay(ms: number, tz: string): number {
  return Math.floor(localNaiveMs(ms, tz) / DAY_MS);
}

/** Per person (by input identity): each local day's meeting lengths in
 *  minutes, in `meetings` order. Built once, not once per candidate start:
 *  the day of each meeting is an Intl format. */
const dayMinutesCache = new WeakMap<EstimatePersonInput, Map<number, number[]>>();

function meetingMinutesByDay(person: Extract<EstimatePersonInput, { kind: "optical" }>): Map<number, number[]> {
  let byDay = dayMinutesCache.get(person);
  if (byDay === undefined) {
    byDay = new Map();
    for (const m of person.meetings) {
      const ms = Date.parse(m.start);
      const day = localDay(ms, person.tz);
      const list = byDay.get(day);
      const minutes = (Date.parse(m.end) - ms) / 60_000;
      if (list) list.push(minutes);
      else byDay.set(day, [minutes]);
    }
    dayMinutesCache.set(person, byDay);
  }
  return byDay;
}

export function estimatePerson(
  person: EstimatePersonInput,
  startIso: string,
  durationMinutes: number,
): PersonEstimate {
  if (person.kind === "calendar_only") return { fit: 0, displacement: 0, load: 0, churn: 0, total: 0 };
  const s = Date.parse(startIso);
  const e = s + durationMinutes * 60_000;

  const fit = meetingFitAt(person.meeting, person.weights, startIso, durationMinutes, person.tz);

  let displacement = 0;
  if (person.weights.churn_per_15min_moved) {
    for (const m of person.movable) {
      const overlap = Math.min(e, Date.parse(m.end)) - Math.max(s, Date.parse(m.start));
      if (overlap <= 0) continue;
      displacement += Math.ceil(overlap / QUARTER_MS) * person.weights.churn_per_15min_moved * m.churnMultiplier;
    }
  }

  let load = 0;
  const cap = person.meeting.max_minutes_per_day;
  const penalty = person.meeting.over_daily_cap_penalty_per_15min;
  if (cap !== null && penalty) {
    const day = localDay(s, person.tz);
    let minutes = durationMinutes;
    for (const m of meetingMinutesByDay(person).get(day) ?? []) minutes += m;
    load = (Math.max(0, minutes - cap) / 15) * penalty;
  }

  const churn = person.subjectMove
    ? (Math.abs(s - Date.parse(person.subjectMove.start)) / QUARTER_MS) * person.weights.churn_per_15min_moved *
      person.subjectMove.churnMultiplier
    : 0;

  return { fit, displacement, load, churn, total: fit + displacement + load + churn };
}

export function estimateCandidates(
  starts: string[],
  persons: EstimatePersonInput[],
  durationMinutes: number,
): CandidateEstimate[] {
  return starts.map((start) => {
    const perPerson: Record<string, number> = {};
    let total = 0;
    for (const p of persons) {
      const v = estimatePerson(p, start, durationMinutes).total;
      perPerson[p.key] = v;
      total += v;
    }
    return { start, total, perPerson };
  });
}

const TIE_EPSILON = 1e-9;

/** The top `k` candidates by total (lowest first). Within a run of equal
 *  totals the order is round-robin over local days of `tz` (each day's
 *  earliest, then each day's second, …), so a plateau of ties doesn't fill
 *  the shortlist with one morning. Deterministic whatever the input order. */
export function shortlist(estimates: CandidateEstimate[], k: number, tz: string): CandidateEstimate[] {
  const sorted = [...estimates].sort(
    (a, b) => a.total - b.total || Date.parse(a.start) - Date.parse(b.start),
  );
  const out: CandidateEstimate[] = [];
  let i = 0;
  while (i < sorted.length && out.length < k) {
    let j = i + 1;
    while (j < sorted.length && Math.abs(sorted[j]!.total - sorted[i]!.total) <= TIE_EPSILON) j++;
    // sorted[i, j) tie; already in start order.
    const byDay = new Map<number, CandidateEstimate[]>();
    for (const c of sorted.slice(i, j)) {
      const d = localDay(Date.parse(c.start), tz);
      let list = byDay.get(d);
      if (!list) byDay.set(d, (list = []));
      list.push(c);
    }
    const days = [...byDay.keys()].sort((a, b) => a - b).map((d) => byDay.get(d)!);
    for (let round = 0; out.length < k; round++) {
      let any = false;
      for (const list of days) {
        if (round < list.length) {
          any = true;
          out.push(list[round]!);
          if (out.length >= k) break;
        }
      }
      if (!any) break;
    }
    i = j;
  }
  return out;
}
