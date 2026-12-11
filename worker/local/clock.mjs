// The virtual clock, launcher side (card K1; plan
// internal design notes, decision L10 and "S1 findings").
//
// One offset (virtual minus real time, ms) is shared by the worker, the fake
// and the harness process. A run starts at a chosen instant (default: a pinned
// Tuesday 10:00 in the env block's SCHEDULER_TZ) and still ticks in real time.
// Jumps are explicit and happen between steps, never during a request.
//
// The launcher holds the offset and is the source of truth. A jump
// (`POST /__local/clock` on the worker origin, or `POST /__fake/clock` on the
// fake's port, which is routed here too) moves the fake first, through its own
// control plane, then the worker (worker/local/entry.ts: its Date, its DO
// alarms, and the IdP access-token cache), then the launcher's own offset,
// which the log sink and `GET /__local/clock` read. A fake with no clock
// control plane (the conformance stub) is skipped.
import { isLoopbackHost } from "calendar-mocks";

/** The pinned default: Tuesday 2026-11-10, 10:00 local. A fixed date, so a
 *  snapshot made at the pinned instant stays valid in any week. */
export const PINNED_LOCAL_DATE = "2026-11-10";
export const PINNED_LOCAL_TIME = "10:00";

const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

function zoneOffsetMs(instantMs, tz) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(instantMs));
  } catch (err) {
    throw new Error(`unknown time zone ${JSON.stringify(tz)}: ${err.message}`);
  }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/** The instant of wall time `date` ("YYYY-MM-DD") `time` ("HH:MM") in `tz`. */
export function wallTimeToEpochMs(date, time, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wall - zoneOffsetMs(wall, tz);
  // Once more at the guess, for a wall time on the other side of a DST change.
  guess = wall - zoneOffsetMs(guess, tz);
  return guess;
}

export function pinnedInstantMs(tz) {
  return wallTimeToEpochMs(PINNED_LOCAL_DATE, PINNED_LOCAL_TIME, tz);
}

/**
 * `--clock`: absent or "pinned" → the pinned Tuesday in `tz`; "real" → offset
 * 0; otherwise an ISO instant WITH a zone (Z or ±hh:mm).
 */
export function parseClockOption(value, { tz, realNow = Date.now }) {
  if (value === undefined || value === "pinned") {
    // Intl would silently take the launcher machine's own zone.
    if (typeof tz !== "string" || tz === "") throw new Error("--clock pinned needs the env block's SCHEDULER_TZ, and it is unset");
    return { mode: "pinned", offsetMs: pinnedInstantMs(tz) - realNow() };
  }
  if (value === "real") return { mode: "real", offsetMs: 0 };
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && !ZONED_ISO.test(value)) {
    throw new Error(`--clock ${JSON.stringify(value)} has no zone: give Z or ±hh:mm`);
  }
  const ms = typeof value === "string" && ZONED_ISO.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`--clock takes "pinned", "real" or a zoned ISO instant, got ${JSON.stringify(value)}`);
  return { mode: "instant", offsetMs: ms - realNow() };
}

function invalid(message) {
  const err = new Error(`invalid_clock: ${message}`);
  err.code = "invalid_clock";
  return err;
}

/**
 * The offset a jump body asks for. The body is the fake's own
 * (`POST /__fake/clock`): exactly one of `instant` (zoned ISO or epoch ms,
 * earlier or later) or `advanceMs` (forward, ≥ 0).
 */
export function nextOffset(body, { offsetMs, realNow = Date.now }) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalid("body must be an object with instant or advanceMs");
  const keys = Object.keys(body);
  if (keys.length !== 1 || !["instant", "advanceMs"].includes(keys[0])) throw invalid("give exactly one of instant, advanceMs");
  if ("advanceMs" in body) {
    const a = body.advanceMs;
    if (typeof a !== "number" || !Number.isFinite(a) || a < 0) throw invalid(`advanceMs must be a finite number ≥ 0, got ${JSON.stringify(a)}`);
    return offsetMs + Math.trunc(a);
  }
  const i = body.instant;
  let ms = NaN;
  if (typeof i === "number") ms = i;
  else if (typeof i === "string" && ZONED_ISO.test(i)) ms = Date.parse(i);
  if (!Number.isFinite(ms)) throw invalid(`instant must be epoch ms or a zoned ISO-8601 string, got ${JSON.stringify(i)}`);
  return Math.trunc(ms) - realNow();
}

/** The fake's clock body that takes it from `fakeOffsetMs` to `targetOffsetMs`:
 *  forward by an exact advanceMs, back by an instant, or nothing. */
export function fakeSyncBody(fakeOffsetMs, targetOffsetMs, realNowMs) {
  const delta = targetOffsetMs - fakeOffsetMs;
  if (delta === 0) return null;
  return delta > 0 ? { advanceMs: delta } : { instant: realNowMs + targetOffsetMs };
}

const CONTROL = { caller: "local-e2e-launcher", allowControl: true };
const CLOCK_URL = "http://127.0.0.1/__fake/clock";

/** The fake's clock through its control plane (`/__fake/clock`), in process.
 *  `read()` is null only for an upstream with no `clock` at all (a
 *  calendar-mocks fake has one; the conformance stub doesn't), which is never
 *  sent a control call. A fake with a clock that can't be read is an error:
 *  skipping it would leave the fake on another time without a word. */
export function fakeClockAdapter(upstream) {
  return {
    async read() {
      if (!upstream.clock) return null;
      const res = await upstream.handle(new Request(CLOCK_URL), CONTROL);
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`the fake's clock answered ${res.status}: ${JSON.stringify(body)}`);
      if (typeof body?.offsetMs !== "number") throw new Error(`the fake's clock has no offsetMs: ${JSON.stringify(body)}`);
      return body.offsetMs;
    },
    async write(body) {
      const res = await upstream.handle(
        new Request(CLOCK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        CONTROL,
      );
      const out = await res.json().catch(() => null);
      if (!res.ok || typeof out?.offsetMs !== "number") throw new Error(`the fake refused its clock (${res.status}): ${JSON.stringify(out)}`);
      return out.offsetMs;
    },
  };
}

/**
 * The run's clock. `fake` is a fakeClockAdapter (or anything with
 * read/write); `worker` has `set(offsetMs)` → the worker's report. Jumps and
 * syncs run one at a time.
 */
export function createClockControl({ initialOffsetMs, realNow = Date.now, fake, worker }) {
  let offset = Math.trunc(initialOffsetMs);
  // The offset in effect from each real instant on, for stamping runtime
  // events (the log sink) by when they ran rather than when they arrive. A
  // target takes effect when the worker is told it, so a line the jump
  // itself causes (a re-armed alarm firing) carries the new offset.
  const history = [{ fromReal: -Infinity, offset }];
  const effective = (o) => history.push({ fromReal: realNow(), offset: o });
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  // Moves the fake from `from` to exactly `target`. An instant lands a few ms
  // short (the fake reads its real time after ours): top it up.
  async function setFake(from, target) {
    const body = fakeSyncBody(from, target, realNow());
    let after = body === null ? from : await fake.write(body);
    if (after < target) after = await fake.write({ advanceMs: target - after });
    return after;
  }

  // Moves the fake to `target`; returns [fake offset after, undo] (null: no clock).
  async function moveFake(target) {
    const before = await fake.read();
    if (before === null) return [null, async () => {}];
    const after = await setFake(before, target);
    return [after, () => setFake(after, before)];
  }

  async function moveTo(target) {
    const previous = offset;
    const [fakeOffset, undoFake] = await moveFake(target);
    let report;
    try {
      effective(target);
      report = await worker.set(target);
    } catch (err) {
      // The worker may have applied the target before failing (its own
      // rollback covers a purge or re-arm failure; this covers a lost reply).
      // Best effort: the original error is what the caller needs.
      effective(previous);
      await worker.set(previous).catch(() => {});
      await undoFake().catch(() => {});
      throw err;
    }
    offset = target;
    const nowMs = realNow() + offset;
    return { offset_ms: offset, previous_offset_ms: previous, now: new Date(nowMs).toISOString(), now_ms: nowMs, fake_offset_ms: fakeOffset, worker: report };
  }

  return {
    offsetMs: () => offset,
    /** The offset in effect at real instant `realMs` (default: now). */
    offsetAt(realMs = realNow()) {
      for (let i = history.length - 1; i >= 0; i -= 1) if (history[i].fromReal <= realMs) return history[i].offset;
      return history[0].offset;
    },
    nowMs: () => realNow() + offset,
    /** Pushes the current offset to the fake and the worker (after a start or restart). */
    sync: () => serial(() => moveTo(offset)),
    /** A jump: the fake's body shape (see nextOffset). */
    jump: (body) => serial(() => moveTo(nextOffset(body, { offsetMs: offset, realNow }))),
    /** A jump while the worker is stopped (a snapshot restore): the fake and
     *  the launcher's offset only. The worker boots on it (its offset
     *  binding) and the start's sync confirms it. */
    jumpStopped: (body) =>
      serial(async () => {
        const target = nextOffset(body, { offsetMs: offset, realNow });
        const previous = offset;
        const [fakeOffset] = await moveFake(target);
        effective(target);
        offset = target;
        const nowMs = realNow() + offset;
        return { offset_ms: offset, previous_offset_ms: previous, now: new Date(nowMs).toISOString(), now_ms: nowMs, fake_offset_ms: fakeOffset };
      }),
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The fake's rule for a mutating control call: the media type is exactly
 *  application/json (parameters allowed). A cross-site form or `text/plain`
 *  POST can't send it without a preflight. */
function isJsonContentType(value) {
  return value !== null && value.split(";")[0].trim().toLowerCase() === "application/json";
}

function unsupportedMediaType() {
  return json({ error: "unsupported_media_type", message: "a clock jump needs content-type: application/json" }, 415);
}

/**
 * Why a `POST /__local/clock` on the worker origin is refused, or null: not
 * JSON (415, as the fake answers), or a Host that isn't loopback with the
 * worker's own port (403), which keeps out a DNS-rebinding page.
 */
export function jumpRequestRefusal(request, { port }) {
  const url = new URL(request.url);
  if (!isLoopbackHost(url.hostname) || url.port !== String(port)) {
    return json({ error: "local_e2e_clock_forbidden", message: `a clock jump is taken on loopback port ${port} only` }, 403);
  }
  if (!isJsonContentType(request.headers.get("content-type"))) return unsupportedMediaType();
  return null;
}

/**
 * What the fake's port serves: the fake, except that a loopback
 * `POST /__fake/clock` is a launcher jump, so the worker and the launcher
 * follow a jump made at the fake. The reply is the fake's clock afterwards,
 * as the fake itself would answer.
 */
export function clockAwareServeTarget(upstream, control) {
  return {
    async handle(request, context) {
      const url = new URL(request.url);
      if (request.method.toUpperCase() !== "POST" || url.pathname !== "/__fake/clock" || !isLoopbackHost(url.hostname) || context?.allowControl !== true) {
        return upstream.handle(request, context);
      }
      if (!isJsonContentType(request.headers.get("content-type"))) return unsupportedMediaType();
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json", message: "the body is not JSON" }, 400);
      }
      try {
        await control.jump(body);
      } catch (err) {
        if (err.code === "invalid_clock") return json({ error: "invalid_clock", message: err.message }, 400);
        return json({ error: "local_e2e_clock_failed", message: err.message }, 500);
      }
      return upstream.handle(new Request(new URL("/__fake/clock", url)), context);
    },
  };
}
