// The runtime conformance tests' ports (worker/local/conformance/ports.mjs).
// Fixed ports collide when two worktrees run `npm run test:local-conformance`
// at once, so one variable, LOCAL_E2E_CONFORMANCE_PORT_BASE, moves all three
// tests into a 32-port block; unset keeps the historical ports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { conformancePorts, CONFORMANCE_PORT_BASE_ENV, SNAPSHOT_PORT_ENV } from "../conformance/ports.mjs";

test("the knobs are named variables", () => {
  assert.equal(CONFORMANCE_PORT_BASE_ENV, "LOCAL_E2E_CONFORMANCE_PORT_BASE");
  assert.equal(SNAPSHOT_PORT_ENV, "LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT");
});

test("unset keeps today's ports", () => {
  for (const env of [{}, { LOCAL_E2E_CONFORMANCE_PORT_BASE: "" }]) {
    assert.deepEqual(conformancePorts(env), {
      w1: { port: 18900, fakePort: 18901, cliPort: 18910, cliFakePort: 18911 },
      clock: { port: 19000, fakePort: 19001 },
      snapshot: { port: 20090, fakePort: 20091 },
    });
  }
});

test("a base moves every test into one 32-port block", () => {
  const p = conformancePorts({ LOCAL_E2E_CONFORMANCE_PORT_BASE: "23150" });
  assert.deepEqual(p, {
    w1: { port: 23150, fakePort: 23151, cliPort: 23160, cliFakePort: 23161 },
    clock: { port: 23170, fakePort: 23171 },
    snapshot: { port: 23180, fakePort: 23181 },
  });
  const all = [p.w1, p.clock, p.snapshot].flatMap((o) => Object.values(o));
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.every((n) => n >= 23150 && n < 23150 + 32), String(all));
});

test("the snapshot test's own variable still wins", () => {
  assert.deepEqual(conformancePorts({ LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT: "20500" }).snapshot, { port: 20500, fakePort: 20501 });
  assert.deepEqual(
    conformancePorts({ LOCAL_E2E_CONFORMANCE_PORT_BASE: "23150", LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT: "20500" }).snapshot,
    { port: 20500, fakePort: 20501 },
  );
});

test("a base that isn't a usable port block is refused, never guessed", () => {
  for (const bad of ["abc", "80", "1023", "65510", "23150.5", "-1", " 23150x"]) {
    assert.throws(() => conformancePorts({ LOCAL_E2E_CONFORMANCE_PORT_BASE: bad }), /LOCAL_E2E_CONFORMANCE_PORT_BASE/, bad);
  }
  assert.throws(() => conformancePorts({ LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT: "nope" }), /LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT/);
});
