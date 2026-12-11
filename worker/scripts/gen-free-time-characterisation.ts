// Writes test/planning/free-time-characterisation.fixture.json from the
// CURRENT computeBookableSlots / computeAvailabilityWindows. Run once, against
// the pre-extraction code, and commit the result; re-running it after a
// change would only re-pin whatever the code now does.
//
//   npx tsx scripts/gen-free-time-characterisation.ts
import { writeFileSync } from "node:fs";
import { cases, digest } from "../test/planning/free-time-characterisation.grid";

const all = cases();
const fixture = { count: all.length, digests: all.map((c) => digest(c.run())) };
writeFileSync(
  new URL("../test/planning/free-time-characterisation.fixture.json", import.meta.url),
  JSON.stringify({ count: fixture.count, digests: fixture.digests }) + "\n",
);
console.log(`wrote ${all.length} cases`);
