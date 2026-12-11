import type { BusyInterval } from "../providers/calendar-provider";
import type { BusinessHours } from "../planning/solver-contract";
import { mergeIntervals } from "../planning/intervals";
import { ceilQ, floorQ, freeTime, placementWindows } from "../planning/free-time";

export interface AvailabilityWindowISO {
  start: string; // ISO-Z
  end: string; // ISO-Z
}

export interface ComputeAvailabilityParams {
  tz: string;
  businessHours: BusinessHours | null | undefined;
  windowStartMs: number; // resolve window (placement floor already applied upstream is fine too)
  windowEndMs: number;
  nowMs: number;
  minNoticeMs: number;
  currentStartMs: number; // the meeting's live calendar start
  currentEndMs: number;
  durationMinutes: number;
  acceptedBusy: BusyInterval[]; // union of accepted attendees' busy intervals
  /** True when one or more accepted attendees' free/busy was unreadable; the
   *  caller passes this through so the warning is surfaced in the diff. */
  hasUnknownAttendees?: boolean;
}

export interface ComputeAvailabilityResult {
  windows: AvailabilityWindowISO[];
  warnings: string[];
}

export function computeAvailabilityWindows(
  p: ComputeAvailabilityParams,
): ComputeAvailabilityResult {
  const warnings: string[] = [];
  if (p.hasUnknownAttendees) {
    warnings.push("attendee_availability_unknown");
  }

  // free = (business hours ∩ [max(windowStart, now + notice), windowEnd))
  //        − accepted attendees' busy, rounded to quarter-aligned windows that
  //        hold the reserved (quarter-rounded) chunk.
  const ivs = placementWindows(
    freeTime({
      tz: p.tz,
      hours: p.businessHours,
      nowMs: p.nowMs,
      minNoticeMinutes: p.minNoticeMs / 60_000,
      windowStartMs: p.windowStartMs,
      windowEndMs: p.windowEndMs,
      busy: p.acceptedBusy.map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end) })),
    }),
    p.durationMinutes,
  );
  const reservedMs = ceilQ(p.durationMinutes * 60_000);

  // ∪ current slot — the C1 always-feasible fallback. The meeting may ALWAYS
  // stay where it is, even if an attendee is "busy" then (that busy block IS this
  // meeting), even outside BH, even inside the min-notice horizon. The solver
  // places on a quarter grid and reserves the chunk rounded UP to a quarter, so
  // the stay-put window must be quarter-aligned and at least `reservedMs` long:
  // floor the start and add the reserved length — i.e. expand OUTWARD. Rounding
  // the raw slot INWARD (as the free windows above) collapses an off-grid or
  // non-15-multiple "speedy" (25/50-min) meeting below its duration and drops it,
  // leaving the mask EMPTY — which the solver reads as UNCONSTRAINED, freely
  // relocating the meeting onto attendee-busy time (bug 2026-06-27). The mask
  // must never be empty for a meeting; this guarantees it.
  const cs = floorQ(p.currentStartMs);
  const merged = mergeIntervals([...ivs, { s: cs, e: cs + reservedMs }]);

  const windows: AvailabilityWindowISO[] = merged.map((iv) => ({
    start: new Date(iv.s).toISOString().replace(".000Z", "Z"),
    end: new Date(iv.e).toISOString().replace(".000Z", "Z"),
  }));
  return { windows, warnings };
}
