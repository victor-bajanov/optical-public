// Commit's re-check of a group move (plan
// internal design notes, G-D17 and "Deviations
// recorded during the build"): before commit moves a meeting whose memo names
// the move, it reads the free/busy of the participants the decision recorded
// (the memo's `recheck` snapshot) over the slot the move will occupy, on the
// committing credential (the commit's own CalendarProvider: under act-as, the
// actor's pair). It refuses only busy that is NEW since the decision: a group
// move may deliberately land on an Optical attendee's movable chunk or
// meeting, which free/busy shows as busy, and refusing that would skip every
// such move and propose it again. Any participant unreadable, or a failed
// read, also makes the move stale.
//
// A busy block, clipped to the new slot, clashes only if some of it lies
// outside the union of what the decision saw for that participant and the
// meeting's own current interval. The latter because free/busy carries no
// event ids: an attendee's block that IS this meeting (the new slot
// overlapping the current one) would otherwise read as a clash. Blind spots:
// new busy inside a block the decision already saw, and another event
// double-booked inside the meeting's current slot.
//
// No D1, no env. Counts and reasons only; never an address in what it returns
// for logging.

import type { BusyInterval, CalendarProvider, FreeBusyResult } from "../providers/calendar-provider";
import type { CalendarEvent } from "../providers/types";
import { mergeIntervals, type Interval as MsInterval } from "../planning/intervals";
import type { RecheckEntry } from "./memo";

export interface Interval {
  start: string;
  end: string;
}

/** A participant to re-read: their live address (for the provider call only)
 *  and the busy the decision saw over the slot. */
export interface RecheckParticipant {
  address: string;
  seen: Interval[];
}

export type RecheckReason = "busy" | "unreadable" | "read_failed" | "no_snapshot";

export type RecheckVerdict =
  | { ok: true; participants: number }
  | { ok: false; reason: RecheckReason; participants: number; busy: number; unreadable: number };

export type MatchResult = { ok: true; participants: RecheckParticipant[] } | { ok: false; entries: number };

/** Match the snapshot to the live event by tag. Every non-resource, non-self
 *  attendee is tagged, declined ones too: an entry for someone who has since
 *  declined is skipped (they no longer constrain the meeting); an entry that
 *  matches nobody (removed from the meeting) can't be checked, so the whole
 *  move is unverifiable. A live attendee with no entry (added since the
 *  decision) is not read. */
export async function matchRecheck(
  event: CalendarEvent,
  recheck: RecheckEntry[],
  tag: (address: string) => Promise<string>,
): Promise<MatchResult> {
  const byTag = new Map<string, { email: string; declined: boolean }>();
  for (const a of event.attendees ?? []) {
    if (a.resource || a.self) continue;
    const t = await tag(a.email);
    if (!byTag.has(t)) byTag.set(t, { email: a.email, declined: a.responseStatus === "declined" });
  }
  const participants: RecheckParticipant[] = [];
  const done = new Set<string>();
  for (const entry of recheck) {
    if (done.has(entry.p)) continue;
    done.add(entry.p);
    const live = byTag.get(entry.p);
    if (!live) return { ok: false, entries: recheck.length };
    if (live.declined) continue;
    participants.push({ address: live.email, seen: entry.busy.map(([start, end]) => ({ start, end })) });
  }
  return { ok: true, participants };
}

function ms(iv: Interval): MsInterval {
  return { s: Date.parse(iv.start), e: Date.parse(iv.end) };
}

/** Is [s, e) wholly inside the union of `cover` (merged, sorted)? */
function covered(s: number, e: number, cover: MsInterval[]): boolean {
  let cursor = s;
  for (const c of cover) {
    if (c.s > cursor) break;
    if (c.e > cursor) cursor = c.e;
    if (cursor >= e) return true;
  }
  return cursor >= e;
}

/** Does busy block `b` clash with `slot`, outside what `cover` already
 *  accounts for? Unparseable bounds clash. */
function clashes(b: BusyInterval, slot: MsInterval, cover: MsInterval[]): boolean {
  const bs = Date.parse(b.start);
  const be = Date.parse(b.end);
  if (!Number.isFinite(bs) || !Number.isFinite(be)) return true;
  const is = Math.max(bs, slot.s);
  const ie = Math.min(be, slot.e);
  if (is >= ie) return false;
  return !covered(is, ie, cover);
}

/** One free/busy read over `slot` for `participants`. Never throws. */
export async function recheckGroupMove(
  cal: Pick<CalendarProvider, "queryFreeBusy">,
  input: { participants: RecheckParticipant[]; slot: Interval; own: Interval },
): Promise<RecheckVerdict> {
  const byAddress = new Map<string, RecheckParticipant>();
  for (const p of input.participants) if (!byAddress.has(p.address)) byAddress.set(p.address, p);
  const participants = [...byAddress.values()];
  const n = participants.length;
  if (n === 0) return { ok: true, participants: n };
  let fb: Map<string, FreeBusyResult>;
  try {
    fb = await cal.queryFreeBusy(participants.map((p) => p.address), { start: input.slot.start, end: input.slot.end });
  } catch {
    return { ok: false, reason: "read_failed", participants: n, busy: 0, unreadable: 0 };
  }
  const slot = ms(input.slot);
  const own = ms(input.own);
  let busy = 0;
  let unreadable = 0;
  let transient = false;
  for (const p of participants) {
    const r = fb.get(p.address);
    if (!r || "error" in r) {
      unreadable += 1;
      if (r && "retryable" in r && r.retryable) transient = true;
      continue;
    }
    const cover = mergeIntervals([own, ...p.seen.map(ms)]);
    if (r.busy.some((b) => clashes(b, slot, cover))) busy += 1;
  }
  if (transient) return { ok: false, reason: "read_failed", participants: n, busy, unreadable };
  if (unreadable > 0) return { ok: false, reason: "unreadable", participants: n, busy, unreadable };
  if (busy > 0) return { ok: false, reason: "busy", participants: n, busy, unreadable };
  return { ok: true, participants: n };
}
