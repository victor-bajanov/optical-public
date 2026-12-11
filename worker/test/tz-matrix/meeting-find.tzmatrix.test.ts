// tz-matrix case for the meeting find's candidate grid (card M10; plan
// internal design notes, "Search" step 3 and the
// "Definition of done" tz bullet). Two Optical participants in different
// zones, each with their own business hours read in their own tz, and a
// 4-day window that crosses one zone's 2026 DST start. The candidate starts
// candidateGrid returns must equal, as a full list, a brute-force Intl walk:
// every 15-minute UTC instant t (every matrix offset is a quarter multiple, so
// the requester's local 15-minute grid is the UTC quarter grid) is a start iff
// [t, t+30) sits inside each participant's local hours on a listed day (each
// quarter of the slot checked by its local wall clock), overlaps none of their
// busy blocks, lies inside the window and starts no earlier than now + notice.
//
// Every ordered pair of distinct zones of the matrix (plus the midnight-gap
// zones), as poll-regrid.tzmatrix.test.ts pairs them. The window crosses the
// first zone's DST start, or the partner's when the first zone has none (a
// pair where neither has one is not generated).
import { describe, it, expect } from "vitest";
import { candidateGrid, type BusyBlock, type GridParticipant } from "../../src/meeting-placement/grid";
import type { BusinessHours, Weekday } from "../../src/planning/solver-contract";
import { MATRIX_ZONES, MIDNIGHT_GAP_ZONES, local, transitions, wall } from "./zones";

const ALL_ZONES = [...new Set([...MATRIX_ZONES, ...MIDNIGHT_GAP_ZONES])];

const Q = 15 * 60_000;
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const DURATION = 30;
const NOTICE = 60;
const WD: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ALL_DAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];
const iso = (ms: number) => new Date(ms).toISOString();
const ceilQ = (ms: number) => Math.ceil(ms / Q) * Q;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const minutesOf = (time: string) => +time.slice(0, 2) * 60 + +time.slice(3, 5);

const springCache = new Map<string, number | null>();
/** The instant of the zone's first 2026 spring-forward, or null. */
function springForward(tz: string): number | null {
  if (!springCache.has(tz)) {
    springCache.set(tz, transitions(tz, 2026).find((t) => t.after > t.before)?.atMs ?? null);
  }
  return springCache.get(tz)!;
}

interface Person {
  key: string;
  tz: string;
  hours: BusinessHours;
  busy: { s: number; e: number }[];
}

interface Case {
  windowStart: number;
  windowEnd: number;
  now: number;
}

/** Is the quarter starting at q inside p's hours, by its local wall clock? */
function inHours(p: Person, q: number): boolean {
  const l = local(q, p.tz);
  return p.hours.days.includes(WD[l.weekday]!) && l.time >= p.hours.start && l.time < p.hours.end;
}

/** Oracle: the brute-force Intl walk described in the header. */
function oracle(c: Case, people: Person[]): string[] {
  const out: string[] = [];
  for (let t = ceilQ(c.windowStart); t + DURATION * MIN <= c.windowEnd; t += Q) {
    if (t < c.now + NOTICE * MIN) continue;
    const ok = people.every((p) => {
      for (let q = t; q < t + DURATION * MIN; q += Q) if (!inHours(p, q)) return false;
      return p.busy.every((b) => !(b.s < t + DURATION * MIN && b.e > t));
    });
    if (ok) out.push(iso(t));
  }
  return out;
}

function grid(c: Case, people: Person[]): string[] {
  const participants: GridParticipant[] = people.map((p) => ({
    key: p.key,
    kind: "optical",
    tz: p.tz,
    hours: p.hours,
    busy: p.busy.map((b): BusyBlock => ({ start: iso(b.s), end: iso(b.e) })),
    ownedMovable: [],
  }));
  return candidateGrid({
    subject: { kind: "new" },
    window: { start: iso(c.windowStart), end: iso(c.windowEnd) },
    durationMinutes: DURATION,
    nowMs: c.now,
    minNoticeMinutes: NOTICE,
    // The requester is the first participant: the grid is on their local
    // quarter grid, and their hours are not the second participant's.
    requester: { tz: people[0]!.tz, hours: people[0]!.hours },
    participants,
  });
}

/** Hours for the "one day ends while the other starts" pairing: the other
 *  participant's day overlaps the DST participant's (09:00–17:00) by one hour
 *  at its end (or, when that would wrap midnight, at its start), measured on
 *  the window's first day. */
function bandHours(dstTz: string, otherTz: string, date: string): BusinessHours {
  const endInOther = minutesOf(local(wall(date, "17:00", dstTz), otherTz).time);
  if (endInOther - 60 >= 0 && endInOther + 180 <= 23 * 60 + 45) {
    return { days: ALL_DAYS, start: hhmm(endInOther - 60), end: hhmm(endInOther + 180) };
  }
  const startInOther = minutesOf(local(wall(date, "09:00", dstTz), otherTz).time);
  return { days: ALL_DAYS, start: hhmm(startInOther - 180), end: hhmm(startInOther + 60) };
}

interface Built {
  label: string;
  c: Case;
  people: Person[];
  freeBeforeBusy: number;
  /** A start the oracle must offer that touches the DST gap: the slot
   *  straddling the DST instant, or, when a day boundary sits exactly at that
   *  instant (a midnight gap, or the partner's midnight), the slot starting
   *  at it: per-day hours can never straddle a midnight. */
  gapSlot?: number | null;
}

/** The four hour pairings for one zone pair. `first` is the requester. */
function buildCases(first: string, second: string): Built[] {
  const dstTz = springForward(first) !== null ? first : second;
  const at = springForward(dstTz)!;
  const c: Case = { windowStart: at - 2 * D - 7 * MIN, windowEnd: at + 2 * D + 11 * MIN, now: 0 };
  c.now = c.windowStart + 5 * H + 3 * MIN;
  const otherTz = dstTz === first ? second : first;
  const firstDate = local(c.windowStart, dstTz).date;
  const pairings: { label: string; dst: BusinessHours; other: BusinessHours; acrossGap?: true }[] = [
    {
      label: "daytime DST side, wide weekday partner",
      dst: { days: ALL_DAYS, start: "07:00", end: "19:00" },
      other: { days: WEEKDAYS, start: "00:00", end: "23:45" },
    },
    {
      label: "wide DST side (spans the gap), daytime weekday partner",
      dst: { days: ALL_DAYS, start: "00:00", end: "23:45" },
      other: { days: WEEKDAYS, start: "08:00", end: "18:00" },
    },
    {
      label: "one day ends while the other starts",
      dst: { days: ALL_DAYS, start: "09:00", end: "17:00" },
      other: bandHours(dstTz, otherTz, firstDate),
    },
    {
      // A slot straddles the DST instant: a freeTime that split or mis-sized
      // the hours interval at the gap would lose it.
      label: "wide hours on both sides, a slot across the gap",
      dst: { days: ALL_DAYS, start: "00:00", end: "23:45" },
      other: { days: ALL_DAYS, start: "00:00", end: "23:45" },
      acrossGap: true,
    },
  ];
  return pairings.map(({ label, dst, other, acrossGap }) => {
    const dstPerson: Person = { key: "dst", tz: dstTz, hours: dst, busy: [] };
    const otherPerson: Person = { key: "other", tz: otherTz, hours: other, busy: [] };
    const people = dstTz === first ? [dstPerson, otherPerson] : [otherPerson, dstPerson];
    // Busy blocks with off-grid edges, placed where they bite: one on each
    // side at a candidate the hours alone allow, and one straddling the DST
    // instant itself (except in the across-the-gap pairing, whose blocks stay
    // an hour clear of it).
    const all = oracle(c, people).map((s) => Date.parse(s));
    const free = acrossGap ? all.filter((t) => Math.abs(t - at) > H) : all;
    if (free.length > 0) {
      const a = free[Math.floor(free.length / 3)]!;
      const b = free[Math.floor((2 * free.length) / 3)]!;
      dstPerson.busy.push({ s: a + 7 * MIN, e: a + 22 * MIN });
      otherPerson.busy.push({ s: b - 8 * MIN, e: b + 3 * MIN });
    }
    if (!acrossGap) {
      dstPerson.busy.push({ s: at - 37 * MIN, e: at + 41 * MIN });
      return { label, c, people, freeBeforeBusy: all.length };
    }
    const fits = (t: number) => people.every((p) => inHours(p, t) && inHours(p, t + Q));
    const gapSlot = [at - Q, at].find(fits) ?? null;
    return { label, c, people, freeBeforeBusy: all.length, gapSlot };
  });
}

describe.each(ALL_ZONES)("candidateGrid with a participant in %s", (first) => {
  const partners = ALL_ZONES.filter((p) => p !== first && (springForward(first) !== null || springForward(p) !== null));

  it.each(partners)("paired with %s: candidate starts equal the Intl oracle across a DST start", (second) => {
    for (const { label, c, people, freeBeforeBusy, gapSlot } of buildCases(first, second)) {
      const expected = oracle(c, people);
      expect(expected.length, `${label}: oracle is non-vacuous`).toBeGreaterThan(0);
      expect(expected.length, `${label}: the busy blocks bite`).toBeLessThan(freeBeforeBusy);
      if (gapSlot !== undefined) {
        expect(gapSlot, `${label}: some slot's hours touch the gap`).not.toBeNull();
        expect(expected, `${label}: a slot touches the gap`).toContain(iso(gapSlot!));
      }
      expect(grid(c, people), label).toEqual(expected);
    }
  });
});
