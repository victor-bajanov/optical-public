// Ports for the runtime conformance tests (W1 conformance.test.mjs, K1
// clock-conformance.test.mjs, N1 snapshot-conformance.test.mjs). Unset, they
// keep their historical ports (18900-18911, 19000-19001, 20090-20091), which
// collide when two worktrees run `npm run test:local-conformance` at once.
// LOCAL_E2E_CONFORMANCE_PORT_BASE=<B> moves all three into B..B+31:
// W1 B, B+1, B+10, B+11; K1 B+20, B+21; N1 B+30, B+31.
// LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT (N1's own, older knob) still wins for N1.

export const CONFORMANCE_PORT_BASE_ENV = "LOCAL_E2E_CONFORMANCE_PORT_BASE";
export const SNAPSHOT_PORT_ENV = "LOCAL_E2E_SNAPSHOT_CONFORMANCE_PORT";
const BLOCK = 32;

function parsePort(name, raw, span) {
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name}=${JSON.stringify(raw)} is not a port number`);
  const n = Number(raw);
  if (n < 1024 || n + span - 1 > 65535) throw new Error(`${name}=${raw}: needs ${span} ports in 1024-65535`);
  return n;
}

/** The three tests' ports from `env` (process.env by default). Throws on a bad value. */
export function conformancePorts(env = process.env) {
  const rawBase = env[CONFORMANCE_PORT_BASE_ENV] ?? "";
  let ports;
  if (rawBase === "") {
    ports = {
      w1: { port: 18900, fakePort: 18901, cliPort: 18910, cliFakePort: 18911 },
      clock: { port: 19000, fakePort: 19001 },
      snapshot: { port: 20090, fakePort: 20091 },
    };
  } else {
    const b = parsePort(CONFORMANCE_PORT_BASE_ENV, rawBase, BLOCK);
    ports = {
      w1: { port: b, fakePort: b + 1, cliPort: b + 10, cliFakePort: b + 11 },
      clock: { port: b + 20, fakePort: b + 21 },
      snapshot: { port: b + 30, fakePort: b + 31 },
    };
  }
  const rawSnap = env[SNAPSHOT_PORT_ENV] ?? "";
  if (rawSnap !== "") {
    const s = parsePort(SNAPSHOT_PORT_ENV, rawSnap, 2);
    ports.snapshot = { port: s, fakePort: s + 1 };
  }
  return ports;
}
