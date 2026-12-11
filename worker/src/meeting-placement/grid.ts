// The candidate grid (plan internal design notes,
// "Search" step 3, "Shared placement core" and D12).
//
// Each participant's free time comes from the shared primitive (freeTime) in
// THEIR OWN tz and hours; the frees are intersected and projected to 15-minute
// starts on the requester's local grid (the planner's invariant). The
// per-participant hours filter is load-bearing: the what-if adds the meeting
// as a `pinned_at` task, and `pinned_at` exempts a task from the engine's
// business-hours floor (engine/substrate.ts, useBh), so nothing downstream
// would reject an out-of-hours slot.
//
// Pure: no env, no clock, no provider. The caller (M8) adapts the classified
// participants and their prepared problems into GridParticipant.
import type { BusinessHours } from "../planning/solver-contract";
import { freeTime, slotStarts } from "../planning/free-time";
import { intersect, type Interval } from "../planning/intervals";

/** What is being placed: a new meeting (find) or an existing one being moved
 *  (group-cost displacement). Callers of placeMeeting name an existing one by
 *  its raw iCalUID; inside the core (grid, leaves) `iCalUID` holds the
 *  occurrence key (planning/prepare-problem.ts occurrenceKey: iCalUID + start,
 *  since one Google series shares an iCalUID across occurrences). */
export type PlacementSubject =
  | { kind: "new" }
  | {
      kind: "existing";
      iCalUID: string;
      currentStart: string;
      currentEnd: string;
      /** The meeting's churn multiplier, for the organiser's stand-in task
       *  (price.ts). Given, it is used whether the organiser's copy is a
       *  promoted task or a frozen busy block (a found meeting, which no task
       *  carries); absent, the removed task's own, else 1. Finite and >= 0,
       *  or it is ignored. */
      churnMultiplier?: number;
      /** Whether the meeting may stay where it is. Default true: the current
       *  start is always a candidate (the stay-put rule). false (a displaced
       *  meeting, group-cost plan G-D5): the current start is never a
       *  candidate, so no option sits on it. */
      stayPut?: boolean;
    };

/** One hard-busy block, ISO instants. `iCalUID` (an occurrence key: iCalUID
 *  + start) when the source knows it (an Optical participant's
 *  external_pinned event); free/busy has none. */
export interface BusyBlock {
  start: string;
  end: string;
  iCalUID?: string;
}

export interface OpticalGridParticipant {
  /** Subject (or address): unique among the participants. */
  key: string;
  kind: "optical";
  /** The person's effective tz: their hours are read in it. */
  tz: string;
  /** The person's business hours (problem.business_hours); null = no floor. */
  hours: BusinessHours | null;
  /** Hard busy: problem.external_pinned plus tasks with pinned_at. Promoted
   *  movable meetings are NOT busy (they go in ownedMovable). */
  busy: BusyBlock[];
  /** Owned movable meetings this person organises, by occurrence key. Not
   *  busy for them; used to match shared meetings (D12). */
  ownedMovable: BusyBlock[];
}

export interface CalendarOnlyGridParticipant {
  key: string;
  kind: "calendar_only";
  /** The requester's free/busy read of this person. Their hours and tz are
   *  the requester's. */
  busy: BusyBlock[];
}

export type GridParticipant = OpticalGridParticipant | CalendarOnlyGridParticipant;

export interface GridRequest {
  subject: PlacementSubject;
  window: { start: string; end: string };
  durationMinutes: number;
  nowMs: number;
  minNoticeMinutes: number;
  /** The requester's tz (the 15-minute grid) and hours (used for every
   *  calendar-only participant). */
  requester: { tz: string; hours: BusinessHours | null };
  participants: GridParticipant[];
  /** Shared meetings (occurrence keys) that stay busy for their attendees: a
   *  D12 cycle's back-edge, or a meeting whose organiser is `limited` (priced
   *  frozen). */
  frozenShared?: ReadonlySet<string>;
}

export interface SharedMeeting {
  /** The occurrence key (iCalUID + start), not the bare series iCalUID. */
  iCalUID: string;
  /** The Optical participant who organises it (owns it as a movable task). */
  organiser: string;
  /** Optical participants holding it as an external block, sorted. */
  attendees: string[];
}

const GRID_STEP_MINUTES = 15;

/** D12: meetings one Optical participant organises (ownedMovable) that another
 *  Optical participant holds as a busy block, matched by occurrence key. A
 *  calendar-only participant is never an attendee here: their copy stays busy.
 *  Sorted by iCalUID; deterministic. */
export function findSharedMeetings(participants: GridParticipant[]): SharedMeeting[] {
  const optical = participants
    .filter((p): p is OpticalGridParticipant => p.kind === "optical")
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const organiserOf = new Map<string, string>();
  for (const p of optical) {
    for (const m of p.ownedMovable) {
      if (m.iCalUID && !organiserOf.has(m.iCalUID)) organiserOf.set(m.iCalUID, p.key);
    }
  }
  const attendeesOf = new Map<string, Set<string>>();
  for (const p of optical) {
    for (const b of p.busy) {
      if (!b.iCalUID) continue;
      const organiser = organiserOf.get(b.iCalUID);
      if (organiser === undefined || organiser === p.key) continue;
      let set = attendeesOf.get(b.iCalUID);
      if (!set) attendeesOf.set(b.iCalUID, (set = new Set()));
      set.add(p.key);
    }
  }
  return [...attendeesOf.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([iCalUID, set]) => ({ iCalUID, organiser: organiserOf.get(iCalUID)!, attendees: [...set].sort() }));
}

function toIntervals(blocks: BusyBlock[]): Interval[] {
  return blocks.map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end) }));
}

/** Candidate meeting starts, ISO, ascending. */
export function candidateGrid(req: GridRequest): string[] {
  const windowStartMs = Date.parse(req.window.start);
  const windowEndMs = Date.parse(req.window.end);
  const frozen = req.frozenShared ?? new Set<string>();
  const subjectUid = req.subject.kind === "existing" ? req.subject.iCalUID : null;

  // Attendee-side copies of shared meetings leave the attendee's busy set.
  const sharedFree = new Map<string, Set<string>>();
  for (const m of findSharedMeetings(req.participants)) {
    if (frozen.has(m.iCalUID)) continue;
    for (const a of m.attendees) {
      let set = sharedFree.get(a);
      if (!set) sharedFree.set(a, (set = new Set()));
      set.add(m.iCalUID);
    }
  }

  let common: Interval[] = [{ s: windowStartMs, e: windowEndMs }];
  for (const p of req.participants) {
    const freed = sharedFree.get(p.key);
    const cur = req.subject.kind === "existing"
      ? { s: Date.parse(req.subject.currentStart), e: Date.parse(req.subject.currentEnd) }
      : null;
    const busy = toIntervals(
      p.busy.filter((b) => {
        if (b.iCalUID && (b.iCalUID === subjectUid || freed?.has(b.iCalUID))) return false;
        // Free/busy carries no identity: for a calendar-only participant only
        // a block exactly equal to the subject's current slot is the subject.
        // Any other block (a separate conflict, or the subject merged with a
        // neighbour by the provider) stays busy: conservative; the stay-put
        // start is still offered below.
        if (cur && p.kind === "calendar_only" && Date.parse(b.start) === cur.s && Date.parse(b.end) === cur.e) {
          return false;
        }
        return true;
      }),
    );
    const tz = p.kind === "optical" ? p.tz : req.requester.tz;
    const hours = p.kind === "optical" ? p.hours : req.requester.hours;
    const free = freeTime({
      tz,
      hours,
      nowMs: req.nowMs,
      minNoticeMinutes: req.minNoticeMinutes,
      windowStartMs,
      windowEndMs,
      busy,
    });
    common = intersect(common, free);
    if (common.length === 0) break;
  }

  const starts = new Set(slotStarts(common, req.durationMinutes, GRID_STEP_MINUTES, req.requester.tz));
  if (req.subject.kind === "existing") {
    const cs = Date.parse(req.subject.currentStart);
    if (req.subject.stayPut === false) {
      // A displaced meeting must move: its current start is no candidate,
      // even where the hard filter (which freed the meeting's own slot for
      // everyone) would offer it. Matched by instant.
      for (const s of starts) if (Date.parse(s) === cs) starts.delete(s);
    } else if (cs >= windowStartMs && cs + req.durationMinutes * 60_000 <= windowEndMs) {
      // The stay-put rule: the meeting may always stay where it is, whatever
      // the hard filter and min notice say (as computeAvailabilityWindows
      // does for live displacement). Only inside the window.
      starts.add(new Date(cs).toISOString());
    }
  }
  return [...starts].sort();
}
