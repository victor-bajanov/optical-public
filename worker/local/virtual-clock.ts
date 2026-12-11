// The virtual clock, worker side (card K1; plan
// internal design notes, decision L10 and "S1 findings").
// Runtime-neutral pieces that worker/local/entry.ts installs inside workerd;
// unit-tested in Node (local/test/virtual-clock.test.mjs). Never imported by
// worker/src/ (decision L14), so none of this is bundled or deployed.
//
// What shifts: `new Date()`, `Date()` and `Date.now()` in every handler of the
// worker (fetch, waitUntil continuations, scheduled, the Durable Object and
// the EngineRpc entrypoint all share the isolate's one module global). What
// doesn't (S1, measured): performance.now(), timers, Intl format() with no
// argument, SQL now, KV TTLs, DO alarm scheduling, rate-limit windows, the
// Cache API's max-age. The DO alarm is translated here; the KV access-token
// cache is purged on a jump; nothing in worker/src/ reads the rest (S1 audit).

type DateCtor = DateConstructor;

export interface VirtualClock {
  /** The offset `Date` (a Proxy over the real constructor). */
  readonly Date: DateCtor;
  offsetMs(): number;
  /** Sets the offset; returns the previous one. */
  setOffsetMs(ms: number): number;
  realNow(): number;
  virtualNow(): number;
}

function toOffset(v: unknown): number {
  if (v === undefined || v === null || v === "") return 0;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`invalid clock offset ${JSON.stringify(v)}: must be finite ms`);
  return Math.trunc(n);
}

export function createVirtualClock({ RealDate, initialOffsetMs }: { RealDate: DateCtor; initialOffsetMs: unknown }): VirtualClock {
  let offset = toOffset(initialOffsetMs);
  const realNow = () => RealDate.now();
  const virtualNow = () => RealDate.now() + offset;
  // A Proxy keeps Date.prototype, Date.UTC, Date.parse, `instanceof Date` and
  // subclassing intact; only the three "now" entry points move.
  const VirtualDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [virtualNow()] : args, newTarget);
    },
    apply() {
      return new RealDate(virtualNow()).toString();
    },
    get(target, prop, receiver) {
      if (prop === "now") return virtualNow;
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    Date: VirtualDate,
    offsetMs: () => offset,
    setOffsetMs(ms: number) {
      if (typeof ms !== "number") throw new Error(`invalid clock offset ${JSON.stringify(ms)}: must be a number`);
      const next = toOffset(ms);
      const previous = offset;
      offset = next;
      return previous;
    },
    realNow,
    virtualNow,
  };
}

/** What the DO storage prototype needs; workerd's DurableObjectStorage has it. */
interface AlarmStorage {
  setAlarm(t: number | Date, opts?: unknown): Promise<void>;
  getAlarm(opts?: unknown): Promise<number | null>;
  deleteAlarm(opts?: unknown): Promise<void>;
}

export interface AlarmTranslation {
  /** Names a storage instance (its DO id), so a jump can find its alarm. */
  track(storage: object, key: string): void;
  /** The keys of storages with an alarm set and not yet fired or deleted,
   *  or whose alarm handler is still running (run): a snapshot settles only
   *  when this is empty (snapshot.mjs settle). */
  pending(): string[];
  /** The keys with an alarm set and not yet fired or deleted: a clock jump
   *  past its due time fires it. */
  armed(): string[];
  /** The keys whose alarm handler is still running: only real time ends it. */
  running(): string[];
  /** The alarm handler ran for `key`. */
  fired(key: string): void;
  /** Runs `key`'s alarm handler: the alarm is no longer armed (fired) but
   *  the key stays pending until `fn` settles. Only the running mark is
   *  cleared at the end, so a re-arm inside the handler stays pending. */
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Re-arms `storage`'s alarm after a jump of `deltaMs` so its VIRTUAL due
   *  time stays put (forward past it: due now). False when none is set. */
  shift(storage: object, deltaMs: number): Promise<boolean>;
}

const INSTALLED = Symbol.for("optical.localE2e.alarmTranslation");

/**
 * Patches the DO storage PROTOTYPE once (a proxied ctx is refused by workerd:
 * "constructor parameter 1 is not of type 'DurableObjectState'"): setAlarm
 * takes a virtual instant and schedules the real one, getAlarm answers
 * virtual. Without it, a past virtual clock fires a 10 s debounce in 1 ms and
 * a future one never fires (S1, measured).
 */
export function installAlarmTranslation(proto: object, clock: VirtualClock): AlarmTranslation {
  const p = proto as AlarmStorage & { [INSTALLED]?: AlarmTranslation };
  if (p[INSTALLED]) return p[INSTALLED];
  const realSet = p.setAlarm;
  const realGet = p.getAlarm;
  const realDelete = p.deleteAlarm;
  const keys = new WeakMap<object, string>();
  const armed = new Set<string>();
  const running = new Set<string>();

  p.setAlarm = function (this: AlarmStorage, t: number | Date, opts?: unknown) {
    const key = keys.get(this);
    if (key !== undefined) armed.add(key);
    return realSet.call(this, Number(t) - clock.offsetMs(), opts);
  };
  p.getAlarm = async function (this: AlarmStorage, opts?: unknown) {
    const raw = await realGet.call(this, opts);
    return raw === null ? null : raw + clock.offsetMs();
  };
  p.deleteAlarm = function (this: AlarmStorage, opts?: unknown) {
    const key = keys.get(this);
    if (key !== undefined) armed.delete(key);
    return realDelete.call(this, opts);
  };

  const translation: AlarmTranslation = {
    track(storage, key) {
      keys.set(storage, key);
    },
    pending: () => [...new Set([...armed, ...running])],
    armed: () => [...armed],
    running: () => [...running],
    fired(key) {
      armed.delete(key);
    },
    async run(key, fn) {
      armed.delete(key);
      running.add(key);
      try {
        return await fn();
      } finally {
        running.delete(key);
      }
    },
    async shift(storage, deltaMs) {
      const raw = await realGet.call(storage as AlarmStorage);
      if (raw === null) return false;
      await realSet.call(storage as AlarmStorage, raw - deltaMs);
      return true;
    },
  };
  Object.defineProperty(p, INSTALLED, { value: translation });
  return translation;
}

/** A cron's scheduledTime, virtual. Miniflare's /cdn-cgi/handler/scheduled
 *  hands a real instant, wrangler's /__scheduled a virtual one (it calls
 *  Date.now() inside the isolate): whichever it is nearer is what it is. */
export function virtualScheduledTime(scheduledTime: number, clock: VirtualClock): number {
  const toReal = Math.abs(scheduledTime - clock.realNow());
  const toVirtual = Math.abs(scheduledTime - clock.virtualNow());
  return toReal < toVirtual ? scheduledTime + clock.offsetMs() : scheduledTime;
}

/** The worker's IdP access-token cache (worker/src/auth/identity-store.ts).
 *  KV TTLs run on real time, so a cached token (≤ 3540 s real) outlives a
 *  jump, and a fake that judges expiry on the virtual clock would then be
 *  shown expired tokens. A jump deletes the prefix; the next call refreshes. */
export const ACCESS_TOKEN_CACHE = { binding: "GOOGLE_TOKEN_CACHE", prefix: "idp_at:" } as const;

interface ListableKv {
  list(opts: { prefix: string; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
  delete(key: string): Promise<void>;
}

/** Deletes every key under `prefix`; returns how many. */
export async function purgeKvPrefix(kv: ListableKv, prefix: string): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list(cursor === undefined ? { prefix } : { prefix, cursor });
    for (const k of page.keys) {
      await kv.delete(k.name);
      n += 1;
    }
    if (page.list_complete || page.cursor === undefined) return n;
    cursor = page.cursor;
  }
}

export interface JumpSteps {
  /** Empties the IdP access-token cache; returns how many keys went. */
  purge(): Promise<number>;
  /** The DOs with a pending alarm (AlarmTranslation.pending). */
  pending(): string[];
  /** Re-arms one DO's alarm after a jump of `deltaMs`; false when none is set. */
  shift(key: string, deltaMs: number): Promise<boolean>;
}

/**
 * The worker's half of a jump, all or nothing: set the offset, purge the
 * token cache, then re-arm pending alarms (purge first, so an alarm the
 * re-arm fires never sees a stale token). If the purge or a re-arm throws,
 * the alarms already moved are moved back and the offset is restored before
 * the error goes on, so the worker is never left on a half-made jump.
 */
export async function applyOffset(
  clock: VirtualClock,
  offsetMs: number,
  steps: JumpSteps,
): Promise<{ previous_offset_ms: number; kv_purged: number; alarms_shifted: number }> {
  const previous = clock.setOffsetMs(offsetMs);
  const delta = clock.offsetMs() - previous;
  if (delta === 0) return { previous_offset_ms: previous, kv_purged: 0, alarms_shifted: 0 };
  const moved: string[] = [];
  try {
    const kvPurged = await steps.purge();
    for (const key of steps.pending()) {
      if (await steps.shift(key, delta)) moved.push(key);
    }
    return { previous_offset_ms: previous, kv_purged: kvPurged, alarms_shifted: moved.length };
  } catch (err) {
    for (const key of moved) await steps.shift(key, -delta).catch(() => false);
    clock.setOffsetMs(previous);
    throw err;
  }
}
