// The local e2e worker's entry (card K1, decision L10): the REAL worker
// (worker/src/index.ts, unchanged) on a virtual clock. The launcher bundles
// this file instead of src/index.ts (`wrangler deploy local/entry.ts --config
// wrangler.toml --dry-run`); nothing under worker/src/ imports it, so it is
// never deployed. Plan internal design notes, "S1 findings".
//
// - `./clock-boot` MUST stay the first import: it swaps in the offset `Date`
//   before src/ evaluates.
// - The default handler, `ResolveCoordinator` and `EngineRpc` are re-exported
//   under the toml's names, so the DO binding and the ENGINE_RPC self-binding
//   resolve to these classes.
// - DO alarms are translated (virtual on set/get, real in workerd), and a jump
//   re-arms every pending alarm at its virtual due time, so a forward jump
//   past it fires it now (coordinator decision, "S0 findings").
// - A jump empties the IdP access-token cache (KV TTLs are real), so the
//   first provider call after it refreshes instead of presenting a token the
//   fake, on the virtual clock, has expired. Purged BEFORE alarms re-arm.
// - `scheduled` hands src a virtual scheduledTime under either host.
// - A response redirecting to a real provider host (the IdP authorize 302)
//   is moved onto the fake's port (idp-redirect.ts), so a browser at a local
//   worker never reaches a real IdP (2026-11-18 incident).
//
// `/__local/clock` here is reachable only through the launcher's own handle on
// this worker (Miniflare routes the public `/__local/*` to the control worker)
// and only with the run's key: `LOCAL_E2E_CLOCK_KEY` in the header below.
import { clock } from "./clock-boot";
import worker, { EngineRpc as RealEngineRpc, ResolveCoordinator as RealResolveCoordinator } from "../src/index";
import type { Env } from "../src/env";
import { ACCESS_TOKEN_CACHE, applyOffset, installAlarmTranslation, purgeKvPrefix, virtualScheduledTime, type AlarmTranslation } from "./virtual-clock";
import { parseUpstreamRewrite, rewriteProviderRedirect, UPSTREAM_REWRITE_BINDING, type UpstreamRewrite } from "./idp-redirect";

// Not exported: workerd takes every named export of the entry as a handler.
const CLOCK_KEY_HEADER = "x-local-e2e-clock-key";

type LocalEnv = Env & { LOCAL_E2E_CLOCK_KEY?: string; [UPSTREAM_REWRITE_BINDING]?: string };

// Parsed once per isolate; a missing or bad binding refuses every request
// rather than letting a real-provider redirect through (idp-redirect.ts).
let upstreamRewrite: UpstreamRewrite | null = null;
function providerRewrite(env: LocalEnv): UpstreamRewrite {
  upstreamRewrite ??= parseUpstreamRewrite(env[UPSTREAM_REWRITE_BINDING]);
  return upstreamRewrite;
}

interface ClockedCoordinator {
  localClockShift(deltaMs: number): Promise<boolean>;
  localClockProbe(): Promise<{ now_ms: number; offset_ms: number; alarm_ms: number | null }>;
}

let alarms: AlarmTranslation | null = null;

export class ResolveCoordinator extends RealResolveCoordinator implements ClockedCoordinator {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    alarms = installAlarmTranslation(Object.getPrototypeOf(ctx.storage) as object, clock);
    alarms.track(ctx.storage, ctx.id.toString());
  }

  // Pending while it runs (the registry's run), so a snapshot never caches a
  // half-applied replan; a re-arm inside it stays pending after.
  override async alarm(): Promise<void> {
    const run = () => super.alarm();
    return alarms ? alarms.run(this.ctx.id.toString(), run) : run();
  }

  async localClockShift(deltaMs: number): Promise<boolean> {
    return alarms ? alarms.shift(this.ctx.storage, deltaMs) : false;
  }

  async localClockProbe(): Promise<{ now_ms: number; offset_ms: number; alarm_ms: number | null }> {
    return { now_ms: Date.now(), offset_ms: clock.offsetMs(), alarm_ms: await this.ctx.storage.getAlarm() };
  }
}

export class EngineRpc extends RealEngineRpc {
  async localClockProbe(): Promise<{ now_ms: number; offset_ms: number }> {
    return { now_ms: Date.now(), offset_ms: clock.offsetMs() };
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function coordinator(env: Env, id: DurableObjectId): ClockedCoordinator {
  return env.RESOLVE_COORDINATOR.get(id) as unknown as ClockedCoordinator;
}

async function setOffset(req: Request, env: LocalEnv): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { offset_ms?: unknown } | null;
  if (typeof body?.offset_ms !== "number" || !Number.isFinite(body.offset_ms)) {
    return json({ error: "invalid_clock", message: "body must be {offset_ms: number}" }, 400);
  }
  // All or nothing (applyOffset): a failed purge or re-arm leaves the worker
  // on its previous offset with its alarms where they were, and answers 500.
  try {
    const r = await applyOffset(clock, body.offset_ms, {
      purge: () => purgeKvPrefix(env[ACCESS_TOKEN_CACHE.binding], ACCESS_TOKEN_CACHE.prefix),
      pending: () => alarms?.pending() ?? [],
      shift: (key, delta) => coordinator(env, env.RESOLVE_COORDINATOR.idFromString(key)).localClockShift(delta),
    });
    return json({ offset_ms: clock.offsetMs(), now_ms: Date.now(), ...r });
  } catch (err) {
    return json({ error: "local_e2e_clock_failed", message: String(err), offset_ms: clock.offsetMs() }, 500);
  }
}

/** Every clock the worker has, read in one request: the handler, a timer,
 *  a waitUntil continuation (as a log line), the DO and the RPC entrypoint. */
async function probe(url: URL, env: LocalEnv, ctx: ExecutionContext): Promise<Response> {
  const main = Date.now();
  const timer = await new Promise<number>((r) => setTimeout(() => r(Date.now()), 20));
  const owner = url.searchParams.get("owner") ?? "local-e2e-clock-probe";
  const doProbe = await coordinator(env, env.RESOLVE_COORDINATOR.idFromName(owner)).localClockProbe();
  const rpc = env.ENGINE_RPC
    ? await (env.ENGINE_RPC as unknown as { localClockProbe(): Promise<{ now_ms: number; offset_ms: number }> }).localClockProbe()
    : null;
  const tag = url.searchParams.get("tag") ?? "";
  ctx.waitUntil(
    new Promise((r) => setTimeout(r, 30)).then(() =>
      console.info("local_e2e_clock_probe", { where: "waitUntil", tag, now_ms: Date.now(), offset_ms: clock.offsetMs() }),
    ),
  );
  return json({ offset_ms: clock.offsetMs(), real_now_ms: clock.realNow(), main_ms: main, timer_ms: timer, do: doProbe, rpc });
}

export default {
  async fetch(req: Request, env: LocalEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__local/clock" || url.pathname === "/__local/clock/probe") {
      if (!env.LOCAL_E2E_CLOCK_KEY || req.headers.get(CLOCK_KEY_HEADER) !== env.LOCAL_E2E_CLOCK_KEY) {
        return json({ error: "forbidden" }, 403);
      }
      if (url.pathname === "/__local/clock/probe") return probe(url, env, ctx);
      if (req.method === "POST") return setOffset(req, env);
      // pending_alarms: the coordinators with an alarm armed or a handler
      // running (the translation registry), and the two apart: a jump fires
      // an armed one, only real time ends a running one. A snapshot is taken
      // only when none is pending (snapshot.mjs settle).
      return json({
        offset_ms: clock.offsetMs(), now_ms: Date.now(), real_now_ms: clock.realNow(), pending_alarms: alarms?.pending() ?? [],
        armed_alarms: alarms?.armed() ?? [], running_alarms: alarms?.running() ?? [],
      });
    }
    const rw = providerRewrite(env);
    return rewriteProviderRedirect(await worker.fetch(req, env, ctx), rw);
  },
  async scheduled(controller: ScheduledController, env: LocalEnv, ctx: ExecutionContext): Promise<void> {
    const scheduledTime = virtualScheduledTime(controller.scheduledTime, clock);
    console.info("local_e2e_clock_scheduled", { cron: controller.cron, scheduled_time_ms: scheduledTime, now_ms: Date.now(), offset_ms: clock.offsetMs() });
    return worker.scheduled({ cron: controller.cron, scheduledTime, noRetry: () => controller.noRetry() }, env, ctx);
  },
} satisfies ExportedHandler<LocalEnv>;
