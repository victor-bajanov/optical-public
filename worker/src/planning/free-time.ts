// One definition of "when is this person free for a meeting" for every slot
// path (plan 2026-11-06 "One free-time primitive for every slot path"):
//   - booking page and poll grid: slotStarts(freeTime(...)), with buffers
//     (computeBookableSlots)
//   - owned-meeting relocation: placementWindows(freeTime(...)) plus the
//     stay-put union, which stays in computeAvailabilityWindows
//   - meeting find: slotStarts(freeTime(...)), no buffers
import type { BusinessHours } from "./solver-contract";
import { subtract, intersect, mergeIntervals, type Interval } from "./intervals";
import { businessHoursIntervals } from "./business-hours-intervals";
import { ceilToLocalGrid } from "./datetime";

export interface FreeTimeParams {
  tz: string;
  hours: BusinessHours | null | undefined;
  /** The instant the min-notice floor is measured from. */
  nowMs: number;
  minNoticeMinutes: number;
  /** The half-open span to look in. Independent of `nowMs`. */
  windowStartMs: number;
  windowEndMs: number;
  /** Busy blocks as half-open ms intervals, in any order, overlaps allowed. */
  busy: Interval[];
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
}

/** Free time, as sorted disjoint intervals:
 *
 *  free = (hours ∩ [floor, ceiling)) − buffer-expanded busy
 *  where floor = max(windowStart, now + notice) and ceiling = windowEnd. */
export function freeTime(p: FreeTimeParams): Interval[] {
  const floor = Math.max(p.windowStartMs, p.nowMs, p.nowMs + p.minNoticeMinutes * 60_000);
  const ceiling = p.windowEndMs;
  if (ceiling <= floor) return [];

  const window: Interval[] = [{ s: floor, e: ceiling }];
  const domain = intersect(window, businessHoursIntervals(floor, ceiling, p.hours, p.tz));

  // W1 (round 2 — the round-1 fix below was refuted by adversarial review
  // against real D1 and is wrong; kept here as a record of what NOT to do):
  //
  //   (a) Against RAW busy (calendar events, pinned chunks — never claimed,
  //       never re-padded), the minimal correct expansion is asymmetric but
  //       SWAPPED from the original code: [s-after, e+before]. A candidate
  //       immediately before a busy block only needs ITS OWN `after`
  //       clearance past its own end; a candidate immediately after only
  //       needs ITS OWN `before` clearance before its own start. The
  //       original code applied `before` to the busy block's leading edge
  //       and `after` to its trailing edge — exactly backwards — which is
  //       the original defect.
  //   (b) Against a BOOKINGS row, claimSlot (worker/src/db/bookings.ts)
  //       computes its own guardStart/guardEnd from the candidate's
  //       before/after, then re-pads THAT by before/after again
  //       (probeEnd = guardEnd+before, probeStart = guardStart-after) —
  //       verified against real D1: {before:15,after:10}, an existing row
  //       01:45-02:15Z, candidate 01:00Z (15-min gap to the row, matching
  //       max(before,after)) is offered by (a)/max() but claimSlot still
  //       returns null. The two paddings COMPOSE, so the real required gap
  //       on EITHER side of a bookings row is before+after, not max(before,
  //       after) (max() < sum whenever both are >0 — round 1's max() fix
  //       still under-expanded and still offered claim-infeasible starts)
  //       and not just `before` or `after` alone. before+after is exactly
  //       tight: claimSlot's guard uses strict </> in SQL, so exact
  //       adjacency at the before+after boundary is accepted, no ±1ms hazard.
  //   (c) `busy` here mixes both raw busy AND bookings rows (see
  //       availability.ts / polls/grid.ts) with no way to tell them apart by
  //       the time this function sees them, so we apply the single
  //       before+after sum to ALL of them. That's sound for (b) (grid-
  //       offered is always claim-feasible) and over-suppresses (a) by
  //       min(before, after) per edge — a deliberate simplicity trade-off,
  //       zero under the shipped default {before:0, after:10}.
  //
  // Live evidence, 2026-08-17: HIDDEN poll p_930ec249 (before:0, after:10)
  // had two candidates — 23:00Z and 2026-08-18T01:30Z — each offered by the
  // (buggy) grid because they ended exactly `after` minutes short of an
  // adjacent same-owner booking row, then silently `slot_taken` at claim,
  // exhausting the walk into a spurious needs_attention escalation.
  const gapMs = ((p.bufferBeforeMinutes ?? 0) + (p.bufferAfterMinutes ?? 0)) * 60_000;
  const holes = mergeIntervals(
    p.busy.map((b) => ({
      s: b.s - gapMs,
      e: b.e + gapMs,
    })),
  );
  return subtract(domain, holes);
}

/** Meeting starts, as UTC ISO strings, on the LOCAL `stepMinutes` wall-clock
 *  grid of `tz`. A start is offered when [start, start + duration) fits inside
 *  one free interval — so the whole meeting is free, not merely its first
 *  minute. */
export function slotStarts(free: Interval[], durationMinutes: number, stepMinutes: number, tz: string): string[] {
  const stepMs = stepMinutes * 60_000;
  const durMs = durationMinutes * 60_000;
  const out: string[] = [];
  for (const iv of free) {
    // First grid point at or after the interval start, on the owner's LOCAL
    // wall-clock grid (10:00, 10:30 …), not the UTC epoch's.
    let t = ceilToLocalGrid(iv.s, stepMinutes, tz);
    while (t + durMs <= iv.e) {
      out.push(new Date(t).toISOString());
      t = ceilToLocalGrid(t + stepMs, stepMinutes, tz);
    }
  }
  return out;
}

const Q = 15 * 60_000;
export const ceilQ = (ms: number) => Math.ceil(ms / Q) * Q;
export const floorQ = (ms: number) => Math.floor(ms / Q) * Q;

/** Quarter-aligned placement windows for a meeting of `durationMinutes`.
 *
 *  Round each genuinely-free window so the chunk fits: start up, end down; drop
 *  any too short to hold the reserved (quarter-rounded) chunk. The solver
 *  reserves a chunk's length rounded UP to a quarter, so a window must clear
 *  `reservedMs`, not the raw duration, to be a real placement option. */
export function placementWindows(free: Interval[], durationMinutes: number): Interval[] {
  const reservedMs = ceilQ(durationMinutes * 60_000);
  const ivs: Interval[] = [];
  for (const iv of free) {
    const s = ceilQ(iv.s);
    const e = floorQ(iv.e);
    if (e - s >= reservedMs) ivs.push({ s, e });
  }
  return ivs;
}
