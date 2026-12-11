// The what-if problem edits behind pricePerson (plan internal design notes
// internal-meeting-find.md, "Search" step 5, "What `existing` changes" and
// D12). Pure: no env, no clock, no provider.
//
// A person's prepared week is edited, never re-prepared:
//  - remove: meetings matched by iCalUID leave the week entirely (the
//    `existing` subject from everyone's week; a shared meeting's attendee
//    copy, which the organiser's landing replaces as a pin);
//  - freeze: an owned meeting this person organises is held out of the
//    movable set and stays busy at its current slot (a D12 cycle back-edge);
//  - pins: extra busy blocks for one candidate (wave-1 landings).
// external_pinned is rebuilt from the prepare's per-event busy blocks and
// re-merged as build-problem merges them: the engine reads two overlapping
// externals as UNSAT, so a pin is never appended unmerged. Rebuilt blocks
// carry no title (the engine never reads it).
import type { PreparedProblem } from "../planning/prepare-problem";
import type { ExternalPinned, LocalNaive, Problem, WireTask } from "../planning/solver-contract";
import { floorToQuarter, fromLocalNaiveCompatible, toLocalNaive } from "../planning/datetime";

/** The synthetic meeting task's id (the Q1/Q4 spike's `meetingAt`). */
export const SYNTHETIC_TASK_ID = "meeting-find";
export const SYNTHETIC_CHUNK_ID = `${SYNTHETIC_TASK_ID}#0`;

const MINUTE_MS = 60_000;

export interface SharedPin {
  iCalUID: string;
  start: string;
  end: string;
}

export interface BusyEvent {
  id: string;
  start: string;
  end: string;
  iCalUID?: string;
}

/** The candidate meeting as a task in one person's week: context `meeting`,
 *  `pinned_at` the slot, `must_include`. The `existing` subject's organiser
 *  passes `previous` (the meeting's current slot and churn multiplier), so a
 *  move costs them churn and staying put costs 0. */
export function syntheticMeetingTask(input: {
  problem: Problem;
  startIso: string;
  durationMinutes: number;
  previous?: { startIso: string; churnMultiplier: number };
}): WireTask {
  const tz = input.problem.window.tz;
  const minutes = Math.max(15, Math.ceil(input.durationMinutes / 15) * 15);
  return {
    id: SYNTHETIC_TASK_ID,
    title: SYNTHETIC_TASK_ID,
    context: "meeting",
    priority: 50,
    chunks: [{ chunk_id: SYNTHETIC_CHUNK_ID, duration_minutes: minutes }],
    group_policy: { same_day: false, ordered: false },
    earliest_start: input.problem.window.start,
    preferred_windows: [],
    dependencies: [],
    pinned_at: toLocalNaive(input.startIso, tz),
    previous_placement: input.previous
      ? [{ chunk_id: SYNTHETIC_CHUNK_ID, start: toLocalNaive(floorToQuarter(input.previous.startIso), tz) }]
      : [],
    must_include: true,
    availability_windows: [],
    churn_multiplier: input.previous ? input.previous.churnMultiplier : 1,
  };
}

/** external_pinned from per-event busy blocks: sorted by start (stable), an
 *  overlapping block extends the previous one (deriveBusyBlocks' merge), each
 *  projected to the week's local wall clock. The merged block keeps its first
 *  event's id. */
export function externalPinnedFrom(blocks: readonly BusyEvent[], tz: string): ExternalPinned[] {
  const sorted = blocks
    .map((b) => ({ id: b.id, s: Date.parse(b.start), e: Date.parse(b.end) }))
    .sort((a, b) => a.s - b.s);
  const merged: { id: string; s: number; e: number }[] = [];
  for (const b of sorted) {
    const last = merged[merged.length - 1];
    if (last && b.s < last.e) {
      if (b.e > last.e) last.e = b.e;
    } else {
      merged.push({ ...b });
    }
  }
  return merged.map((m) => ({
    id: m.id,
    title: "",
    start: toLocalNaive(new Date(m.s).toISOString(), tz),
    duration_minutes: Math.round((m.e - m.s) / MINUTE_MS),
    context: "meeting" as const,
  }));
}

/** The slot of an owned meeting task, as a busy block: `heldStart` (ISO) when
 *  the week holds it there (PreparedProblem.heldSlots: a group move's
 *  in-flight week, where a reused memo's slot or an earlier winner's need not
 *  be the live one), else its previous_placement, which build-problem sets to
 *  the live slot. A hold is only ever named, never read off the mask's
 *  shape, so a week without heldSlots (the find, flag off) is unchanged. */
export function meetingTaskSlot(t: WireTask, tz: string, heldStart?: string): { start: string; end: string } | null {
  const chunk = t.chunks[0];
  if (!chunk) return null;
  let start: string;
  if (heldStart !== undefined) {
    start = new Date(Date.parse(heldStart)).toISOString();
  } else {
    const prev = t.previous_placement[0];
    if (!prev) return null;
    start = fromLocalNaiveCompatible(prev.start as LocalNaive, tz);
  }
  return { start, end: new Date(Date.parse(start) + chunk.duration_minutes * MINUTE_MS).toISOString() };
}

/** The slot of meeting task `t` in `week`: where the week holds it
 *  (heldSlots), else its live slot. */
export function weekMeetingSlot(week: Pick<PreparedProblem, "problem" | "heldSlots">, t: WireTask): { start: string; end: string } | null {
  return meetingTaskSlot(t, week.problem.window.tz, week.heldSlots?.get(t.id));
}

/** The slot of the owned meeting occurrence `uid` (an occurrence key) when it
 *  is a task (promoted, movable) in `week`, else null: where the week holds
 *  it, else its current slot. */
export function ownedMeetingSlot(week: PreparedProblem, uid: string): { start: string; end: string } | null {
  const t = week.problem.tasks.find((x) => week.meetingICalUIDs.get(x.id) === uid);
  return t ? weekMeetingSlot(week, t) : null;
}

export interface WeekEdit {
  /** iCalUIDs that leave the week: busy blocks and meeting tasks alike. */
  remove: ReadonlySet<string>;
  /** iCalUIDs of owned meetings held at their current slot as busy time. */
  freeze: ReadonlySet<string>;
  /** Extra busy blocks for this solve only. */
  pins: readonly SharedPin[];
}

export interface EditedWeek {
  problem: Problem;
  /** The meeting task removed for the `remove` set (the `existing`
   *  subject's organiser copy), for its churn multiplier. */
  removedMeeting: WireTask | null;
}

/** The person's week with `edit` applied. With nothing to do the problem's
 *  own arrays are returned, so a plain baseline is the prepared problem. */
export function editWeek(week: PreparedProblem, edit: WeekEdit): EditedWeek {
  const { problem } = week;
  const tz = problem.window.tz;
  const uidOfTask = (t: WireTask): string | undefined => week.meetingICalUIDs.get(t.id);

  let removedMeeting: WireTask | null = null;
  const frozenBlocks: BusyEvent[] = [];
  let tasksChanged = false;
  const tasks = problem.tasks.filter((t) => {
    const uid = uidOfTask(t);
    if (uid === undefined) return true;
    if (edit.remove.has(uid)) {
      removedMeeting ??= t;
      tasksChanged = true;
      return false;
    }
    if (edit.freeze.has(uid)) {
      const slot = weekMeetingSlot(week, t);
      if (slot) frozenBlocks.push({ id: `frozen:${t.id}`, ...slot, iCalUID: uid });
      tasksChanged = true;
      return false;
    }
    return true;
  });

  const kept = week.busyEvents.filter((b) => b.iCalUID === undefined || !edit.remove.has(b.iCalUID));
  const externalsChanged = kept.length !== week.busyEvents.length || frozenBlocks.length > 0 || edit.pins.length > 0;
  const external_pinned = externalsChanged
    ? externalPinnedFrom(
        [
          ...kept,
          ...frozenBlocks,
          ...edit.pins.map((p) => ({ id: `pin:${p.iCalUID}`, start: p.start, end: p.end, iCalUID: p.iCalUID })),
        ],
        tz,
      )
    : problem.external_pinned;

  return {
    problem: {
      ...problem,
      tasks: tasksChanged ? tasks : problem.tasks,
      external_pinned,
    },
    removedMeeting,
  };
}
