// Installs the virtual clock's `Date` before any module of worker/src/
// evaluates (card K1). worker/local/entry.ts imports this FIRST: ES module
// evaluation is depth-first in import order and esbuild keeps that order, so
// even a top-level `Date` call in src/ is shifted (S1, measured).
//
// The boot offset is a binding the launcher sets (LOCAL_E2E_CLOCK_OFFSET_MS),
// read at module evaluation through `cloudflare:workers`. After that the
// offset lives in this module and moves only by the launcher's
// `POST /__local/clock` (entry.ts), with no restart: every handler, the DO and
// the RPC entrypoint share this isolate, hence this one global.
import { env } from "cloudflare:workers";
import { createVirtualClock } from "./virtual-clock";

const boot = (env as { LOCAL_E2E_CLOCK_OFFSET_MS?: string }).LOCAL_E2E_CLOCK_OFFSET_MS;

export const clock = createVirtualClock({ RealDate: Date, initialOffsetMs: boot });

(globalThis as { Date: DateConstructor }).Date = clock.Date;
