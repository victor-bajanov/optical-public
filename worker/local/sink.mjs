// The local stand-in for `wrangler tail --format json`: the tail consumer
// worker (tail-worker.mjs) forwards each invocation's TraceItems to Node, and
// this writes one JSON object per line to <state>/worker-log.jsonl.
// Contract with the harnesses: bin/_smoke_lib.py, "The local stack's log sink"
// (a line is complete once its "\n" is written; scheduled records carry
// event.cron).
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * @param {string} file
 * @param {{ scriptName: string, clockOffsetMs?: (realMs: number) => number }} options
 *   `scriptName` fills the field workerd leaves null locally. `clockOffsetMs(realMs)`
 *   is the virtual-clock hook (card K1): runtime timestamps are real, so the
 *   offset in effect at each one is added to eventTimestamp and each log
 *   line's timestamp, to line them up with the harness's shifted clock.
 *   Default 0.
 *   `delayMs` (the launcher's --tail-delay-ms) holds each batch back that long
 *   before writing it, as live `wrangler tail` delivers seconds after the
 *   invocation; batches keep their order. Default 0: written at once.
 */
export function createJsonlSink(file, { scriptName, clockOffsetMs = () => 0, delayMs = 0 }) {
  mkdirSync(path.dirname(file), { recursive: true });
  // Each runtime timestamp (real) is shifted by the offset in effect when it
  // happened: a batch can arrive after a jump it predates, or straddle one.
  const shift = (t) => (typeof t === "number" ? t + clockOffsetMs(t) : t);
  return (items) => {
    let text = "";
    for (const it of items) {
      const rec = { ...it, scriptName: it.scriptName ?? scriptName };
      if (typeof rec.eventTimestamp === "number") rec.eventTimestamp = shift(rec.eventTimestamp);
      if (Array.isArray(rec.logs)) rec.logs = rec.logs.map((l) => (typeof l.timestamp === "number" ? { ...l, timestamp: shift(l.timestamp) } : l));
      text += JSON.stringify(rec) + "\n";
    }
    // One write per batch, each record newline-terminated.
    if (!text) return;
    if (delayMs > 0) setTimeout(() => appendFileSync(file, text), delayMs);
    else appendFileSync(file, text);
  };
}
