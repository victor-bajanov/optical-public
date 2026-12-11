// The input grid for the free-time characterisation test
// (free-time-characterisation.test.ts). Shared by that test and by the
// generator (scripts/gen-free-time-characterisation.ts) that wrote the
// committed fixture from the code as it stood BEFORE the free-time
// extraction, so the fixture pins the pre-extraction behaviour of both
// computeBookableSlots and computeAvailabilityWindows.
//
// Deterministic: no clock, no randomness. Every instant is a local wall time
// in the case's zone, computed by the tz-matrix oracle (zones.ts).

import { computeBookableSlots } from "../../src/booking/slots";
import { computeAvailabilityWindows } from "../../src/meetings/availability";
import type { BusinessHours } from "../../src/planning/solver-contract";
import { MATRIX_ZONES, transitions, wall } from "../tz-matrix/zones";

// Thu 2026-03-05 .. Mon 2026-03-09: crosses the US spring-forward (Mar 8),
// a weekend, and two business days either side.
const NOW = { date: "2026-03-05", time: "10:07" }; // off-grid now
const WINDOW_DAYS = 4;
const HOURS: BusinessHours = { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" };

/** Busy blocks in local wall time: off-grid edges, back-to-back blocks, a
 *  block straddling the hours' start and one straddling their end, and a tiny
 *  7-minute block. */
const BUSY_WALL: Array<[string, string, string]> = [
  ["2026-03-05", "11:10", "11:50"],
  ["2026-03-05", "13:00", "13:30"],
  ["2026-03-05", "13:30", "14:15"],
  ["2026-03-06", "08:40", "09:20"],
  ["2026-03-06", "12:00", "12:07"],
  ["2026-03-06", "15:05", "15:35"],
  ["2026-03-09", "16:55", "17:30"],
];

export const BUFFERS: Array<[number, number]> = [
  [0, 0],
  [10, 0],
  [0, 15],
  [15, 15],
];
export const NOTICES = [0, 60, 1440];
export const DURATIONS = [15, 25, 30, 50, 60];
export const STEPS = [15, 30];
/** Relocation's current slot, deliberately NOT free so only the stay-put
 *  union keeps it: on-grid on top of Thursday's back-to-back blocks (and
 *  inside the 1440-minute notice), and off-grid on top of Friday's 15:05. */
export const CURRENT = [
  { name: "on", date: "2026-03-05", time: "13:00" },
  { name: "off", date: "2026-03-06", time: "15:10" },
];
export const HOURS_VARIANTS: Array<{ name: string; hours: BusinessHours | null }> = [
  { name: "bh", hours: HOURS },
  { name: "nobh", hours: null },
];

interface ZoneInputs {
  nowMs: number;
  windowStartMs: number;
  windowEndMs: number;
  busy: Array<{ startUtc: string; endUtc: string }>;
  current: Record<string, number>;
}

function zoneInputs(tz: string): ZoneInputs {
  const nowMs = wall(NOW.date, NOW.time, tz);
  return {
    nowMs,
    windowStartMs: nowMs,
    windowEndMs: nowMs + WINDOW_DAYS * 86_400_000,
    current: Object.fromEntries(CURRENT.map((c) => [c.name, wall(c.date, c.time, tz)])),
    busy: BUSY_WALL.map(([d, s, e]) => ({
      startUtc: new Date(wall(d, s, tz)).toISOString(),
      endUtc: new Date(wall(d, e, tz)).toISOString(),
    })),
  };
}

export interface Case {
  key: string;
  run: () => unknown;
}

/** Every case of the grid, keyed so a failure names its inputs. */
export function cases(): Case[] {
  const out: Case[] = [];
  for (const tz of MATRIX_ZONES) {
    const z = zoneInputs(tz);
    for (const hv of HOURS_VARIANTS) {
      for (const notice of NOTICES) {
        for (const dur of DURATIONS) {
          // Hours-free slot grids are long and slow to walk, and add nothing
          // the hours case doesn't: slots run with booking hours only.
          for (const [before, after] of hv.hours ? BUFFERS : []) {
            for (const step of STEPS) {
              out.push({
                key: `slots|${tz}|${hv.name}|n${notice}|d${dur}|b${before}/${after}|s${step}`,
                run: () =>
                  computeBookableSlots({
                    tz,
                    hours: hv.hours,
                    nowMs: z.nowMs,
                    minNoticeMinutes: notice,
                    windowStartMs: z.windowStartMs,
                    windowEndMs: z.windowEndMs,
                    durationMinutes: dur,
                    slotStepMinutes: step,
                    bufferBeforeMinutes: before,
                    bufferAfterMinutes: after,
                    busy: z.busy,
                  }),
              });
            }
          }
          for (const cur of CURRENT) {
            const currentStartMs = z.current[cur.name]!;
            out.push({
              key: `avail|${tz}|${hv.name}|n${notice}|d${dur}|cur-${cur.name}`,
              run: () =>
                computeAvailabilityWindows({
                  tz,
                  businessHours: hv.hours,
                  windowStartMs: z.windowStartMs,
                  windowEndMs: z.windowEndMs,
                  nowMs: z.nowMs,
                  minNoticeMs: notice * 60_000,
                  currentStartMs,
                  currentEndMs: currentStartMs + dur * 60_000,
                  durationMinutes: dur,
                  acceptedBusy: z.busy.map((b) => ({ start: b.startUtc, end: b.endUtc })),
                  hasUnknownAttendees: notice === 60,
                }),
            });
          }
        }
      }
    }
  }
  out.push(...earlyWindowCases(), ...dstCases());
  return out;
}

/** The floor rule with the window opening a day BEFORE now: the floor must
 *  come from now + notice, not windowStart. */
function earlyWindowCases(): Case[] {
  const out: Case[] = [];
  for (const tz of MATRIX_ZONES) {
    const z = zoneInputs(tz);
    const windowStartMs = z.nowMs - 86_400_000;
    for (const notice of [0, 60]) {
      for (const dur of DURATIONS) {
        for (const [before, after] of [BUFFERS[0]!, BUFFERS[3]!]) {
          out.push({
            key: `slots-early|${tz}|n${notice}|d${dur}|b${before}/${after}|s30`,
            run: () =>
              computeBookableSlots({
                tz,
                hours: HOURS,
                nowMs: z.nowMs,
                minNoticeMinutes: notice,
                windowStartMs,
                windowEndMs: z.windowEndMs,
                durationMinutes: dur,
                slotStepMinutes: 30,
                bufferBeforeMinutes: before,
                bufferAfterMinutes: after,
                busy: z.busy,
              }),
          });
        }
        for (const hv of HOURS_VARIANTS) {
          for (const cur of CURRENT) {
            const currentStartMs = z.current[cur.name]!;
            out.push({
              key: `avail-early|${tz}|${hv.name}|n${notice}|d${dur}|cur-${cur.name}`,
              run: () =>
                computeAvailabilityWindows({
                  tz,
                  businessHours: hv.hours,
                  windowStartMs,
                  windowEndMs: z.windowEndMs,
                  nowMs: z.nowMs,
                  minNoticeMs: notice * 60_000,
                  currentStartMs,
                  currentEndMs: currentStartMs + dur * 60_000,
                  durationMinutes: dur,
                  acceptedBusy: z.busy.map((b) => ({ start: b.startUtc, end: b.endUtc })),
                }),
            });
          }
        }
      }
    }
  }
  return out;
}

/** Hours covering every day (00:00-23:45) so a DST transition falls inside
 *  them, whatever its weekday and local hour. */
const ALL_DAY_HOURS: BusinessHours = {
  days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
  start: "00:00",
  end: "23:45",
};

/** slotStarts across a DST transition: for every matrix zone with a 2026
 *  offset change, a 12-hour window centred on each transition, with an
 *  off-grid busy block after it. Zones with no transition add no cases. */
function dstCases(): Case[] {
  const out: Case[] = [];
  const H = 3_600_000;
  for (const tz of MATRIX_ZONES) {
    transitions(tz, 2026).forEach((tr, ti) => {
      const windowStartMs = tr.atMs - 6 * H;
      const windowEndMs = tr.atMs + 6 * H;
      const busy = [
        {
          startUtc: new Date(tr.atMs + 2 * H + 10 * 60_000).toISOString(),
          endUtc: new Date(tr.atMs + 2 * H + 40 * 60_000).toISOString(),
        },
      ];
      for (const dur of [25, 60]) {
        for (const step of STEPS) {
          for (const [before, after] of [BUFFERS[0]!, BUFFERS[3]!]) {
            out.push({
              key: `slots-dst|${tz}|t${ti}|d${dur}|b${before}/${after}|s${step}`,
              run: () =>
                computeBookableSlots({
                  tz,
                  hours: ALL_DAY_HOURS,
                  nowMs: windowStartMs - 86_400_000,
                  minNoticeMinutes: 0,
                  windowStartMs,
                  windowEndMs,
                  durationMinutes: dur,
                  slotStepMinutes: step,
                  bufferBeforeMinutes: before,
                  bufferAfterMinutes: after,
                  busy,
                }),
            });
          }
        }
      }
    });
  }
  return out;
}

/** 32-bit FNV-1a, hex. Pure JS so node (generator) and workerd (test) agree. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** What the fixture stores per case, in `cases()` order: the output's
 *  length and a digest of its full JSON (`n:hash`). The test names a failing
 *  case by its key, so a drift is readable without a megabyte fixture. */
export function digest(output: unknown): string {
  const list = Array.isArray(output) ? output : (output as { windows: unknown[] }).windows;
  return `${list.length}:${fnv1a(JSON.stringify(output))}`;
}
