// tz-matrix case for weeksTouched (planning/prepare-problem.ts, meeting find
// card M3b): the local weeks a find window touches, each the same
// [Mon first instant, next Mon first instant) bucket every resolve uses. A
// 14-day window around each of the zone's 2026 DST changes, plus one in May.
import { describe, it, expect } from "vitest";
import { weeksTouched } from "../../src/planning/prepare-problem";
import { MATRIX_ZONES, MIDNIGHT_GAP_ZONES, addDays, dayStartIso, localMonday, transitions } from "./zones";

const ALL_ZONES = [...new Set([...MATRIX_ZONES, ...MIDNIGHT_GAP_ZONES])];
const H = 3_600_000;
const D = 24 * H;

/** Oracle: the local Monday of every hour in [start, end) and of its last
 *  instant, each mapped to its week. */
function oracle(startMs: number, endMs: number, tz: string): { start: string; end: string }[] {
  const mondays: string[] = [];
  const add = (ms: number) => {
    const m = localMonday(ms, tz);
    if (!mondays.includes(m)) mondays.push(m);
  };
  for (let t = startMs; t < endMs; t += H) add(t);
  if (endMs > startMs) add(endMs - 1);
  return mondays.map((m) => ({ start: dayStartIso(m, tz), end: dayStartIso(addDays(m, 7), tz) }));
}

describe.each(ALL_ZONES)("weeksTouched in %s", (tz) => {
  const anchors = [Date.parse("2026-05-20T12:00:00Z"), ...transitions(tz, 2026).map((t) => t.atMs)];

  it("a 14-day window touches exactly the oracle's weeks, across DST", () => {
    for (const at of anchors) {
      const start = at - 7 * D + 5 * H;
      const end = start + 14 * D;
      expect(weeksTouched({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }, tz), new Date(at).toISOString()).toEqual(
        oracle(start, end, tz),
      );
    }
  });

  it("a window that is exactly one local week touches only that week", () => {
    for (const at of anchors) {
      const wk = oracle(at, at + 1, tz)[0]!;
      expect(weeksTouched(wk, tz)).toEqual([wk]);
    }
  });
});
