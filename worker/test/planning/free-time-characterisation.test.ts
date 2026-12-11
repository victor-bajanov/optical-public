// Characterisation of computeBookableSlots and computeAvailabilityWindows
// across the free-time extraction (plan 2026-11-06 "One free-time primitive
// for every slot path"). The fixture was generated from the code BEFORE the
// extraction (scripts/gen-free-time-characterisation.ts); this test only
// reads it. It must stay green unchanged: a red here is a behaviour change.
import { describe, expect, it } from "vitest";
import fixture from "./free-time-characterisation.fixture.json";
import { cases, digest } from "./free-time-characterisation.grid";
import { MATRIX_ZONES } from "../tz-matrix/zones";

const all = cases();

describe("free-time characterisation (pre-extraction outputs)", () => {
  it("the grid matches the fixture's shape", () => {
    expect(all.length).toBe(fixture.count);
    expect(fixture.digests.length).toBe(fixture.count);
  });

  for (const tz of MATRIX_ZONES) {
    it(`${tz}: every case reproduces its pinned output`, { timeout: 60_000 }, () => {
      const mismatches: string[] = [];
      all.forEach((c, i) => {
        if (c.key.split("|")[1] !== tz) return; // every family keys tz second
        const got = digest(c.run());
        const want = fixture.digests[i];
        if (got !== want) mismatches.push(`${c.key}: want ${want}, got ${got}`);
      });
      expect(mismatches).toEqual([]);
    });
  }
});
