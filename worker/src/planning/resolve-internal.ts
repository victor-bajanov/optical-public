import type { Env } from "../env";
import { parseEnvNumberWithFloor } from "../util/env-parse";
import type { CalendarProvider } from "../providers/calendar-provider";
import { debugLog } from "../log";
import type { SolverWeights } from "./build-problem";
import { parseSolution, parseUnsatCore } from "./parse-solution";
import type { ParsedSolution } from "./parse-solution";
import { DEFAULT_BUDGETS, solveProblem, solveProblemFanout } from "../engine/engine";
import { fanoutEligible, fanoutFlagOn, fanoutMinChunks, makeFanoutSession, runSubsolve } from "../engine/fanout";
import type { EngineBudgets, EngineResult } from "../engine/types";
import { computePlanHash } from "./plan-hash";
import { insertProposedPlan, supersedeOtherPendingPlansForWeek } from "./proposed-plans";
import { ACCEPT_TTL_SECONDS } from "./accept-ttl";
import type { ObjectiveComponents, Problem, Solution, UnsatResponse } from "./solver-contract";
import type { ScheduleEntry } from "../diff/compute-diff";
import { MEETING_SOURCE_KIND } from "../meetings/identify";
import { isPrivateTaskBody } from "../delegations/private-access";
import { mustIncludeDroppedWarning } from "../meetings/warnings";
import { prepareResolveProblem } from "./prepare-problem";
import type { Assembled } from "./prepare-problem";
import { resolveWithGroupMoves } from "../group-moves/orchestrate";
import type { SolveView, UnresolvedClash } from "../group-moves/orchestrate";
import type { GroupMoveDeps } from "../group-moves/place";
import { loadWeights } from "./resolve-loaders";

/** Per-attempt budget for a single /solve call. A healthy solve returns in a
 *  few seconds; this generous ceiling exists only to bound a *stuck* call so a
 *  cold or restarting solver container yields a retriable error instead of a
 *  hang that propagates all the way to the upstream client (and its read
 *  timeout). Overridable per-environment via env.SOLVER_TIMEOUT_MS. */
export const SOLVER_TIMEOUT_MS = 45_000;
/** /solve is a pure function of its input, so retrying is safe. One retry
 *  absorbs the window where the container is briefly unready (sleepAfter
 *  idle-stop + ~30s cold boot) without doubling load on a healthy solver. */
export const SOLVER_MAX_ATTEMPTS = 2;

/** POST the problem to the solver with a per-attempt timeout and a bounded
 *  number of attempts. A 2xx/4xx response (including 422 unsat) is a definitive
 *  answer and is returned immediately. A **5xx** means the container is unready
 *  (cold-boot / restart) or crashed mid-request; `/solve` is pure, so we retry
 *  it and only return the final 5xx for the caller to surface as solver_error.
 *  A thrown error (abort-on-timeout or transport failure) is also retried.
 *  Throws only if every attempt threw (no HTTP response at all), so the caller
 *  can surface a clean solver_error (504). */
/** What fetchSolver knows about the call that the solver_calls row (card 1.1)
 *  needs: how many attempts it took and the container's uptime at the
 *  attempt that produced the returned response. */
interface SolverFetchOutcome {
  res: Response;
  attempts: number;
  uptimeMs: number | null;
}

async function fetchSolver(
  solver: Fetcher,
  problem: unknown,
  opts: { timeoutMs: number; attempts: number },
): Promise<SolverFetchOutcome> {
  const body = JSON.stringify(problem);
  let lastErr: unknown;
  let lastRetriableRes: SolverFetchOutcome | undefined;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
    const t0 = Date.now();
    try {
      const res = await solver.fetch("https://solver/solve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: ctrl.signal,
      });
      // Permanent per-attempt timing event (payload stringified into the
      // message — see log.ts for why). solver_uptime_ms comes from the
      // container's X-Solver-Uptime-Ms header: a small value means this
      // attempt paid a cold start, which is what separates container-boot
      // latency from actual solve time when read next to solver_diagnostics.
      const uptimeHeader = Number(res.headers.get("x-solver-uptime-ms"));
      console.info(
        `solver_fetch ${JSON.stringify({
          attempt,
          ms: Date.now() - t0,
          status: res.status,
          ...(Number.isFinite(uptimeHeader) ? { solver_uptime_ms: uptimeHeader } : {}),
        })}`,
      );
      const uptimeMs = Number.isFinite(uptimeHeader) ? uptimeHeader : null;
      if (res.status >= 500) {
        // Cold/restarting container: retry. Cancel the previously-kept 5xx body
        // (it is being discarded) and keep this one so a caller still gets the
        // real status/detail if we exhaust attempts without reaching a healthy
        // container. The finally-returned body is left intact for the call site.
        await lastRetriableRes?.res.body?.cancel();
        lastRetriableRes = { res, attempts: attempt, uptimeMs };
        continue;
      }
      return { res, attempts: attempt, uptimeMs };
    } catch (e) {
      lastErr = e;
      console.info(
        `solver_fetch ${JSON.stringify({ attempt, ms: Date.now() - t0, error: String(e) })}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastRetriableRes) return lastRetriableRes;
  throw new Error(`solver did not respond after ${opts.attempts} attempt(s): ${String(lastErr)}`);
}

/** Who initiated the solve — recorded per call in `solver_calls` so the
 *  container cost model can separate interactive (api) from background
 *  (webhook/cron) demand. Every caller must say which it is. */
export type ResolveTrigger = "api" | "webhook" | "cron";

/** Which solver answers a resolve (env.SOLVER_ENGINE, card G). See env.ts. */
export type SolverEngineMode = "container" | "worker" | "shadow" | "fallback";
const SOLVER_ENGINE_MODES: readonly SolverEngineMode[] = ["container", "worker", "shadow", "fallback"];

/** Distinct bad SOLVER_ENGINE values already warned about, so a misconfigured
 *  deployment logs once per isolate rather than once per resolve. */
const warnedEngineValues = new Set<string>();

/** Unset or unrecognised ⇒ "container": a typo must never silently promote the
 *  engine into the serving path, but it must not fail resolves either. */
export function engineMode(env: Env): SolverEngineMode {
  const raw = env.SOLVER_ENGINE;
  if (raw === undefined || raw.trim() === "") return "container";
  // Match on the trimmed value: "shadow " from a dashboard paste must start
  // the soak, not silently demote to container behind one warn line.
  const value = raw.trim();
  if ((SOLVER_ENGINE_MODES as readonly string[]).includes(value)) return value as SolverEngineMode;
  if (!warnedEngineValues.has(value)) {
    warnedEngineValues.add(value);
    console.warn(`solver_engine_unknown ${JSON.stringify({ value, using: "container" })}`);
  }
  return "container";
}

/** Which solver produced the answer that was SERVED (`solver_calls.engine`,
 *  `solver_diagnostics.engine`). A fallback that fell back reports "container". */
type ServingEngine = "container" | "worker";

/** Why a fallback-mode resolve abandoned the engine's answer and re-solved via
 *  the container. Contractual — `solver_fallback.reason` is read by the smoke
 *  and the soak analysis. */
type FallbackReason = "engine_error" | "engine_uncertified" | "engine_unsat_confirm" | "engine_timeout";

/** Per-environment engine budgets, mirroring the container's env-tunable
 *  SOLVER_PASS*_TIME_LIMIT_S posture (seconds; the bench runner honours the
 *  same knobs) so a soak can run both solvers at like-for-like budgets with a
 *  var flip instead of a code deploy. Unset ⇒ the engine's DEFAULT_BUDGETS
 *  (20 s per layer); node caps are not env-tunable (backstops, not knobs). */
export function engineBudgets(env: Env): EngineBudgets {
  const wall = (raw: string | undefined, fallback: number): number =>
    Math.max(1, Math.floor(parseEnvNumberWithFloor(raw, fallback / 1000, 0.001) * 1000));
  return {
    pass1: {
      ...DEFAULT_BUDGETS.pass1,
      wallMs: wall(env.SOLVER_ENGINE_PASS1_TIME_LIMIT_S, DEFAULT_BUDGETS.pass1.wallMs),
    },
    pass2: {
      ...DEFAULT_BUDGETS.pass2,
      wallMs: wall(env.SOLVER_ENGINE_PASS2_TIME_LIMIT_S, DEFAULT_BUDGETS.pass2.wallMs),
    },
    mus: {
      ...DEFAULT_BUDGETS.mus,
      wallMs: wall(env.SOLVER_ENGINE_MUS_TIME_LIMIT_S, DEFAULT_BUDGETS.mus.wallMs),
    },
  };
}

/** Wall-clock guard for the in-process engine in fallback mode. The engine is
 *  synchronous, so this CANNOT preempt it — the CPU is already spent by the time
 *  we look. It is a serving guard, not a timeout: an answer that took grossly
 *  longer than the engine's own budgets is treated as untrustworthy (its budget
 *  accounting is wrong, so its "OPTIMAL" is suspect) and the container re-solves.
 *  "Grossly" = twice the sum of the engine's wall budgets — the env-tuned ones,
 *  so retuning the budgets moves the guard with them. */
export const ENGINE_WALL_GUARD_MS =
  2 * (DEFAULT_BUDGETS.pass1.wallMs + DEFAULT_BUDGETS.pass2.wallMs + DEFAULT_BUDGETS.mus.wallMs);

/** Overridable per-environment (same posture as BOOKING_DECLINE_GRACE_MINUTES):
 *  unset/unparseable falls back to 2× the env-tuned budgets, a parseable value
 *  below 1 clamps UP to a 1 ms floor rather than disabling the guard. */
export function engineWallGuardMs(env: Env): number {
  const b = engineBudgets(env);
  const fallback = 2 * (b.pass1.wallMs + b.pass2.wallMs + b.mus.wallMs);
  return Math.floor(parseEnvNumberWithFloor(env.SOLVER_ENGINE_WALL_GUARD_MS, fallback, 1));
}

/** The engine call itself. Injectable so the mixed modes can be tested against
 *  exact statuses and crashes — the pool's module registry does not honour
 *  `vi.mock` for a module imported by the code under test, and the engine's own
 *  correctness is covered by test/engine/**. Production never passes one. */
export type EngineSolve = (
  problem: Problem,
  budgets: EngineBudgets,
) => EngineResult | Promise<EngineResult>;

/** Which in-process engine a resolve runs, picked per problem (card F).
 *
 *  Fan-out engages only when `fanoutEligible` says so — flag "true", the
 *  ENGINE_RPC binding bound, and the instance at/above the chunk threshold
 *  (the phase-active condition is enforced by construction: the batch is
 *  only ever invoked from the improvement phase, so an OPTIMAL solve makes
 *  zero RPC calls and `finish()` logs nothing). The fan-out answer is
 *  bit-identical to the sync path — the flag may change wall clock, never
 *  the answer (engine-fanout test suite) — and any RPC failure degrades to
 *  sequential inside the session, never failing the resolve. Shadow mode
 *  deliberately stays on the sync engine: its comparison line measures the
 *  sequential engine wall. */
export function defaultEngineSolve(
  env: Env,
  problem: Problem,
  callId?: string,
): { engine: EngineSolve; fanout: boolean; finish: () => void } {
  const binding = env.ENGINE_RPC;
  // The same count every log line and solver_calls row reports, so the
  // SOLVER_ENGINE_FANOUT_MIN_CHUNKS gate can be reasoned about from the
  // recorded data.
  const chunkCount = problemSizes(problem).nChunks;
  const minChunks = fanoutMinChunks(env.SOLVER_ENGINE_FANOUT_MIN_CHUNKS);
  const eligible = fanoutEligible({
    flag: env.SOLVER_ENGINE_FANOUT,
    binding,
    improvementPhaseActive: true,
    chunkCount,
    minChunks,
  });
  // The gate's decision, logged whether or not fan-out then engages: an
  // eligible resolve whose improvement phase stays idle emits no
  // engine_fanout summary, and threshold tuning has to be able to tell that
  // apart from a resolve the gate turned away. Only where the flag is on —
  // a dark deployment stays byte-silent.
  //
  // `call_id` joins the decision to its solver_calls row, the same reason
  // solver_engine_disagreement carries one: a multi-subject cron invocation
  // interleaves several resolves' lines in a single logs[] array.
  if (fanoutFlagOn(env.SOLVER_ENGINE_FANOUT)) {
    console.info(
      `engine_fanout_gate ${JSON.stringify({
        eligible,
        chunk_count: chunkCount,
        min_chunks: minChunks,
        binding_bound: binding !== undefined,
        call_id: callId,
      })}`,
    );
  }
  if (!eligible || binding === undefined) {
    return { engine: solveProblem, fanout: false, finish: () => {} };
  }
  const session = makeFanoutSession({ binding, sequential: runSubsolve });
  return {
    engine: (p, b) => solveProblemFanout(p, b, session.subsolve),
    fanout: true,
    finish: () => session.finish(),
  };
}

/** One in-process engine run, wall-timed, with exceptions captured rather than
 *  thrown: every mode that runs the engine treats a crash as data, not as a
 *  failed resolve (worker mode is the exception — it turns the captured error
 *  into a solver_error, since it has no fallback). */
type EngineRun =
  | { kind: "solution"; solution: Solution; status: string; wallMs: number }
  | { kind: "unsat"; response: UnsatResponse; wallMs: number }
  | { kind: "error"; error: string; wallMs: number };

async function runEngine(
  problem: Problem,
  budgets: EngineBudgets,
  engine: EngineSolve = solveProblem,
): Promise<EngineRun> {
  const t0 = Date.now();
  try {
    const result = await engine(problem, budgets);
    const wallMs = Date.now() - t0;
    if (result.kind === "unsat") return { kind: "unsat", response: result.response, wallMs };
    return {
      kind: "solution",
      solution: result.solution,
      status: result.solution.diagnostics.status,
      wallMs,
    };
  } catch (e) {
    return { kind: "error", error: String(e), wallMs: Date.now() - t0 };
  }
}

/** The one way a serving mode runs the in-process engine: pick (test seam,
 *  else `defaultEngineSolve`'s flag/binding/threshold gate), run, and close
 *  the fan-out session so its summary line is emitted exactly once. Shared
 *  by worker and fallback mode so the two can never diverge in fan-out
 *  behaviour. */
async function pickAndRunEngine(ctx: SolveContext): Promise<EngineRun> {
  const picked = ctx.engine
    ? { engine: ctx.engine, fanout: false, finish: () => {} }
    : defaultEngineSolve(ctx.env, ctx.problem, ctx.callId);
  const run = await runEngine(ctx.problem, engineBudgets(ctx.env), picked.engine);
  picked.finish();
  return run;
}

export interface ResolveArgs {
  env: Env;
  calendar: CalendarProvider;
  windowStart: string;
  windowEnd: string;
  accountEmail: string;
  trigger: ResolveTrigger;
  weightsOverride?: Partial<SolverWeights>;
  /** The window is the subject's UPCOMING week (the Monday cron), not an
   *  arbitrary future week. West of about UTC+9 the cron fires before the
   *  user's local Monday, so the window hasn't started yet; without this flag
   *  window-relative shedding would treat it like an explicit future-week
   *  resolve and shed all pure backlog (runbook §F). With it, window membership
   *  is judged as of max(now, windowStart) — the week counts as started, as it
   *  already does for Sydney, where the cron fires at Mon 01:00/02:00. */
  upcomingWeek?: boolean;
  /** Delegated access: the delegate this resolve runs for the owner under
   *  act-as (the API resolve and replanNow), whose own pair `calendar` then
   *  is. Absent for the owner's own resolve and for every background one
   *  (webhook, cron: the per-principal route). Group-cost moves record it as
   *  the audit actor of a placement and key the attendee-read rows on it;
   *  nothing resolves a credential from it (SR-51, G-D14). */
  actor?: string;
  /** Test seam only: placeGroupMove's seams (the placement core, attendee
   *  credential probes and week reads). Unset in production. */
  groupMoveDeps?: GroupMoveDeps;
}

/** One `solver_calls` row (migration 0038). Written after every solve that
 *  produced an HTTP response — success and 422 alike — so the demand dataset
 *  outlives the 7-day Workers Logs retention (container-retirement card 1.1).
 *  Never throws: observability must not fail a resolve.
 *
 *  `row.id` is the SAME `callId` used to key the captured problem in R2
 *  (card 3.0, `problems/<callId>.json`), so `solver_calls.id` joins directly
 *  to its captured request with no extra column. Known orphans — a captured
 *  problem with no matching row — arise four ways: (i) a transport failure
 *  on every fetchSolver attempt (no HTTP response at all, so this function is
 *  never called); (ii) a persistent 5xx that survives every retry;
 *  (iii) a non-422 4xx — (ii) and (iii) both return via the solver_error
 *  branch in runResolve, which likewise never calls recordSolverCall; and
 *  (iv) a 2xx whose body fails parseSolution, which throws after the capture
 *  but before the insert. All
 *  four captures still land in the bucket, reachable only via bucket list;
 *  out of scope for the puller. */
async function recordSolverCall(
  db: D1Database,
  row: {
    id: string;
    owner: string;
    trigger: ResolveTrigger;
    windowStart: string;
    /** null on an engine-served row: there was no HTTP call to attempt. */
    attempts: number | null;
    httpStatus: number | null;
    roundTripMs: number;
    solverUptimeMs: number | null;
    /** Which engine produced the SERVED answer (migration 0039). */
    engine: ServingEngine;
    pass1Ms: number | null;
    pass2Ms: number | null;
    status: string;
    nTasks: number;
    nChunks: number;
    nExternal: number;
    nDropped: number | null;
  },
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO solver_calls
           (id, at, owner, trigger, window_start, attempts, http_status, round_trip_ms,
            solver_uptime_ms, pass1_ms, pass2_ms, status, n_tasks, n_chunks, n_external, n_dropped,
            engine)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        new Date().toISOString(),
        row.owner,
        row.trigger,
        row.windowStart,
        row.attempts,
        row.httpStatus,
        row.roundTripMs,
        row.solverUptimeMs,
        row.pass1Ms,
        row.pass2Ms,
        row.status,
        row.nTasks,
        row.nChunks,
        row.nExternal,
        row.nDropped,
        row.engine,
      )
      .run();
  } catch (e) {
    console.error(`solver_calls insert failed: ${String(e)}`);
  }
}

/** Card 3.0: capture `problem` to R2 under `problems/<callId>.json` when
 *  SOLVER_CAPTURE_PROBLEMS is on, so the solver_calls row of that id joins to
 *  the problem it solved. runResolve's solve step calls it for every problem
 *  it is about to solve, and for no other: a problem the prepare built that
 *  is never solved (group-cost moves: a remembered decision replaced it) is
 *  not captured, so it is not an orphan. Best-effort, before the solve: a 422
 *  or transport failure is often the most valuable case for the Stage 3
 *  parity corpus, so the put must not wait on (or depend on) a successful
 *  solve. Never blocks/fails the resolve. */
async function captureSolverProblem(env: Env, callId: string, problem: Problem): Promise<void> {
  if (env.SOLVER_CAPTURE_PROBLEMS !== "true" || !env.SOLVER_CAPTURE) return;
  try {
    await env.SOLVER_CAPTURE.put(
      `problems/${callId}.json`,
      JSON.stringify({
        env: env.DEPLOY_ENV ?? "unknown",
        call_id: callId,
        captured_at: new Date().toISOString(),
        problem,
      }),
    );
  } catch (e) {
    console.error(`solver_capture put failed: ${String(e)}`);
  }
}

// ---------------------------------------------------------------------------
// The solve step: container HTTP hop, in-process engine, or one of the two
// mixed modes. Everything below produces the SAME three outcomes runResolve
// already handled inline, so the flag changes who answers — never what the
// caller sees.
// ---------------------------------------------------------------------------

/** Everything the solve needs, independent of which engine answers. */
export interface SolveContext {
  env: Env;
  db: D1Database;
  problem: Problem;
  /** Shared id: the `solver_calls` row AND the R2 problem-capture key. */
  callId: string;
  ownerSubject: string;
  windowStart: string;
  windowEnd: string;
  trigger: ResolveTrigger;
  homeTz: string;
  realDurationByChunkId: Map<string, number>;
  /** Test seam only — see EngineSolve. Unset ⇒ the real engine. */
  engine?: EngineSolve;
}

export type SolveOutcome =
  | { kind: "solution"; solution: ParsedSolution }
  | { kind: "unsat"; unsatCore: unknown }
  | { kind: "solver_error"; status: number; detail: string };

/** Threaded into the container solve when it is a fallback-mode re-solve: the
 *  single `solver_fallback` line carries BOTH walls, and only the container
 *  side knows its own. */
interface FallbackContext {
  reason: FallbackReason;
  engineWallMs: number;
  /** The engine's status, or "UNSAT" / "ERROR". */
  engineStatus: string;
  engineError?: string;
  /** Set when the engine said unsat — a container *plan* then contradicts it. */
  engineUnsat?: UnsatResponse;
  /** Set when the engine produced a plan (certified or not) — a container *422*
   *  then contradicts it. Parity can be falsified in either direction, so both
   *  flags exist and both raise the same error-level signal. */
  engineFoundPlan?: boolean;
}

function problemSizes(problem: Problem): { nTasks: number; nChunks: number; nExternal: number } {
  return {
    nTasks: problem.tasks.length,
    nChunks: problem.tasks.reduce((n, t) => n + t.chunks.length, 0),
    nExternal: problem.external_pinned.length,
  };
}

/** One `solver_fallback` line per fallen-back solve — reason + both walls. */
function logFallback(fb: FallbackContext | undefined, containerStatus: string, containerWallMs: number): void {
  if (!fb) return;
  console.warn(
    `solver_fallback ${JSON.stringify({
      reason: fb.reason,
      engine_status: fb.engineStatus,
      container_status: containerStatus,
      engine_wall_ms: fb.engineWallMs,
      container_wall_ms: containerWallMs,
      ...(fb.engineError !== undefined ? { engine_error: fb.engineError } : {}),
    })}`,
  );
}

/** The two solvers reached contradictory verdicts on the same problem — one
 *  planned the week the other called infeasible. Whichever direction it happens
 *  in, it falsifies the parity claim the whole promotion path rests on, so it is
 *  an ERROR, not a fallback note (the fallback line is logged too). The
 *  container's answer is the one served either way. */
function logDisagreement(
  ctx: SolveContext,
  fb: FallbackContext,
  containerStatus: string,
  cores: { engineUnsatCore?: unknown; containerUnsatCore?: unknown },
): void {
  console.error(
    `solver_engine_disagreement ${JSON.stringify({
      owner: ctx.ownerSubject,
      window_start: ctx.windowStart,
      call_id: ctx.callId,
      engine_status: fb.engineStatus,
      container_status: containerStatus,
      ...(cores.engineUnsatCore !== undefined ? { engine_unsat_core: cores.engineUnsatCore } : {}),
      ...(cores.containerUnsatCore !== undefined ? { container_unsat_core: cores.containerUnsatCore } : {}),
    })}`,
  );
}

/** Shadow mode: run the engine alongside the container's (already known) answer
 *  and log ONE comparison line. Never affects the CONTENT of the response; an
 *  engine crash becomes a field on that same line.
 *
 *  It DOES affect latency: runResolve has no ExecutionContext, so there is no
 *  waitUntil to defer this onto, and the engine is synchronous — every shadowed
 *  resolve pays the full engine wall on top of the container round trip before
 *  responding. That is the accepted price of the soak (shadow is never a
 *  steady state), and the reason the isolate's cpu_ms limit is raised in
 *  wrangler.toml: a CPU kill here would take down the container-served answer
 *  the caller was already owed. */
async function runAndLogShadow(
  ctx: SolveContext,
  containerStatus: string,
  containerObjectiveTotal: number | null,
  containerWallMs: number,
): Promise<void> {
  // Shadow always measures the SYNC engine: its line reports the sequential
  // engine wall, which is what the soak compares against the container.
  const run = await runEngine(ctx.problem, engineBudgets(ctx.env), ctx.engine);
  const common = {
    container_status: containerStatus,
    container_objective_total: containerObjectiveTotal,
    container_wall_ms: containerWallMs,
    engine_wall_ms: run.wallMs,
  };
  if (run.kind === "error") {
    console.info(`solver_shadow ${JSON.stringify({ ...common, engine_error: run.error })}`);
    return;
  }
  const engineStatus = run.kind === "unsat" ? "UNSAT" : run.status;
  const engineTotal = run.kind === "unsat" ? null : run.solution.objective.total;
  console.info(
    `solver_shadow ${JSON.stringify({
      engine_status: engineStatus,
      engine_objective_total: engineTotal,
      ...common,
      // Exact status equality — OPTIMAL vs FEASIBLE is a real (benign-looking)
      // difference the soak wants to see, so it is NOT folded into sat_agree,
      // which asks only the load-bearing question: plan or 422?
      status_agree: engineStatus === containerStatus,
      sat_agree: (engineStatus === "UNSAT") === (containerStatus === "UNSAT"),
      objective_agree: engineTotal !== null && containerObjectiveTotal !== null
        ? engineTotal === containerObjectiveTotal
        : null,
    })}`,
  );
}

/** Log + persist a served engine answer. Mirrors the container branch field for
 *  field so the two are comparable in one query; `attempts` and
 *  `solver_uptime_ms` are null because no HTTP call happened. */
async function serveEngineSolution(
  ctx: SolveContext,
  solution: Solution,
  wallMs: number,
): Promise<SolveOutcome> {
  const parsed = parseSolution(solution, ctx.homeTz, ctx.realDurationByChunkId);
  const d = solution.diagnostics;
  const sizes = problemSizes(ctx.problem);
  console.info(
    `solver_diagnostics ${JSON.stringify({
      pass1_wall_seconds: d.pass1_wall_seconds,
      pass2_wall_seconds: d.pass2_wall_seconds,
      status: d.status,
      ...(d.bound_gap !== undefined ? { bound_gap: d.bound_gap } : {}),
      ...(d.nodes !== undefined ? { nodes: d.nodes } : {}),
      // Search-strengthening instrumentation (additive, engine only —
      // internal design notes card A).
      ...(d.root_bound !== undefined ? { root_bound: d.root_bound } : {}),
      ...(d.root_incumbent !== undefined ? { root_incumbent: d.root_incumbent } : {}),
      ...(d.bound_lift !== undefined ? { bound_lift: d.bound_lift } : {}),
      ...(d.improve_iterations !== undefined
        ? { improve_iterations: d.improve_iterations }
        : {}),
      ...(d.improve_accepted !== undefined
        ? { improve_accepted: d.improve_accepted }
        : {}),
      ...(d.fanout_subsolves !== undefined
        ? { fanout_subsolves: d.fanout_subsolves }
        : {}),
      round_trip_ms: wallMs,
      trigger: ctx.trigger,
      attempts: null,
      solver_uptime_ms: null,
      engine: "worker",
      n_tasks: sizes.nTasks,
      n_chunks: sizes.nChunks,
      n_external: sizes.nExternal,
      n_dropped: parsed.dropped.length,
    })}`,
  );
  await recordSolverCall(ctx.db, {
    id: ctx.callId,
    owner: ctx.ownerSubject,
    trigger: ctx.trigger,
    windowStart: ctx.windowStart,
    attempts: null,
    httpStatus: null,
    roundTripMs: wallMs,
    solverUptimeMs: null,
    engine: "worker",
    pass1Ms: d.pass1_wall_seconds * 1000,
    pass2Ms: d.pass2_wall_seconds * 1000,
    status: d.status,
    nDropped: parsed.dropped.length,
    ...sizes,
  });
  return { kind: "solution", solution: parsed };
}

/** `SOLVER_ENGINE="worker"`: the engine is the only solver. No HTTP hop, and no
 *  second opinion — a crash is a solver_error, exactly as an unreachable
 *  container is. */
async function solveViaEngine(ctx: SolveContext): Promise<SolveOutcome> {
  const run = await pickAndRunEngine(ctx);
  if (run.kind === "error") {
    console.error(`solver_engine_error ${JSON.stringify({ error: run.error, wall_ms: run.wallMs })}`);
    return { kind: "solver_error", status: 500, detail: `solver engine failed: ${run.error}` };
  }
  if (run.kind === "unsat") {
    await recordSolverCall(ctx.db, {
      id: ctx.callId,
      owner: ctx.ownerSubject,
      trigger: ctx.trigger,
      windowStart: ctx.windowStart,
      attempts: null,
      httpStatus: null,
      roundTripMs: run.wallMs,
      solverUptimeMs: null,
      engine: "worker",
      pass1Ms: null,
      pass2Ms: null,
      status: "UNSAT",
      nDropped: null,
      ...problemSizes(ctx.problem),
    });
    // Same shape the container's 422 body takes, through the same parser, so
    // downstream (route → 422, email demotion) cannot tell the two apart.
    return { kind: "unsat", unsatCore: parseUnsatCore(run.response) };
  }
  return serveEngineSolution(ctx, run.solution, run.wallMs);
}

/** `SOLVER_ENGINE="fallback"`: serve the engine ONLY when it certifies its
 *  answer. First match wins:
 *    crash                → engine_error
 *    blew the wall guard  → engine_timeout
 *    unsat                → engine_unsat_confirm (container is the authority)
 *    FEASIBLE/PASS1_...   → engine_uncertified
 *    OPTIMAL              → served, container never called. */
async function solveWithFallback(ctx: SolveContext): Promise<SolveOutcome> {
  const run = await pickAndRunEngine(ctx);
  if (run.kind === "error") {
    return solveViaContainer(ctx, {
      fallback: { reason: "engine_error", engineWallMs: run.wallMs, engineStatus: "ERROR", engineError: run.error },
    });
  }
  // What the engine actually said, carried into EVERY fallback branch below —
  // the reason a fallback happened must not change whether a contradiction with
  // the container gets reported (a wall-guarded verdict is still a verdict).
  const verdict =
    run.kind === "unsat"
      ? { engineStatus: "UNSAT", engineUnsat: run.response }
      : { engineStatus: run.status, engineFoundPlan: true };

  if (run.wallMs > engineWallGuardMs(ctx.env)) {
    return solveViaContainer(ctx, {
      fallback: { reason: "engine_timeout", engineWallMs: run.wallMs, ...verdict },
    });
  }
  if (run.kind === "unsat") {
    return solveViaContainer(ctx, {
      fallback: { reason: "engine_unsat_confirm", engineWallMs: run.wallMs, ...verdict },
    });
  }
  if (run.status !== "OPTIMAL") {
    return solveViaContainer(ctx, {
      fallback: { reason: "engine_uncertified", engineWallMs: run.wallMs, ...verdict },
    });
  }
  return serveEngineSolution(ctx, run.solution, run.wallMs);
}

/** The container solve — today's path, unchanged except for the `engine` field
 *  and the two mixed-mode hooks (shadow comparison, fallback line). */
async function solveViaContainer(
  ctx: SolveContext,
  opts: { shadow?: boolean; fallback?: FallbackContext } = {},
): Promise<SolveOutcome> {
  const { env, db, problem } = ctx;
  let solverRes: Response;
  let solverFetch: SolverFetchOutcome;
  const solveStartedMs = Date.now();
  try {
    solverFetch = await fetchSolver(env.SOLVER, problem, {
      timeoutMs: parseEnvNumberWithFloor(env.SOLVER_TIMEOUT_MS, SOLVER_TIMEOUT_MS, 1),
      attempts: SOLVER_MAX_ATTEMPTS,
    });
    solverRes = solverFetch.res;
  } catch (e) {
    // Every attempt hit the per-attempt timeout (or a transport error): the
    // solver container is unready/restarting. Surface a clean gateway-timeout
    // (route maps solver_error → 502) instead of hanging the whole resolve.
    logFallback(opts.fallback, "transport_error", Date.now() - solveStartedMs);
    return { kind: "solver_error", status: 504, detail: `solver unavailable: ${String(e)}` };
  }

  // Problem sizes for the solver_calls row + diagnostics line. Counted from
  // the problem actually sent, not the D1 task set (completed chunks and
  // frozen meetings are already stripped by then).
  const sizes = problemSizes(problem);
  const solverCallBase = {
    id: ctx.callId,
    owner: ctx.ownerSubject,
    trigger: ctx.trigger,
    windowStart: ctx.windowStart,
    attempts: solverFetch.attempts,
    httpStatus: solverRes.status,
    solverUptimeMs: solverFetch.uptimeMs,
    engine: "container" as const,
    ...sizes,
  };

  if (solverRes.status === 422) {
    const containerWallMs = Date.now() - solveStartedMs;
    await recordSolverCall(db, {
      ...solverCallBase,
      roundTripMs: containerWallMs,
      pass1Ms: null,
      pass2Ms: null,
      status: "UNSAT",
      nDropped: null,
    });
    // The worker treats EVERY solver 422 as "unsat". That's correct for the
    // solver's infeasible signal (422 + unsat_core body) but would silently
    // mislabel a genuine FastAPI request-validation 422. Capture the raw body
    // (gated by DEBUG_LOG) so we can tell the two apart from the trace.
    const raw = await solverRes.json();
    debugLog(env, "dbg_solver_422", {
      owner: ctx.ownerSubject,
      windowStart: ctx.windowStart,
      windowEnd: ctx.windowEnd,
      body: raw,
    });
    const unsat = parseUnsatCore(raw);
    if (opts.shadow) await runAndLogShadow(ctx, "UNSAT", null, containerWallMs);
    logFallback(opts.fallback, "UNSAT", containerWallMs);
    if (opts.fallback?.engineFoundPlan) {
      // The engine planned this week and the container calls it infeasible —
      // the same falsification as the reverse case below, and the 422 is served.
      logDisagreement(ctx, opts.fallback, "UNSAT", { containerUnsatCore: unsat.unsat_core });
    }
    return { kind: "unsat", unsatCore: unsat };
  }
  if (!solverRes.ok) {
    const text = await solverRes.text();
    logFallback(opts.fallback, `http_${solverRes.status}`, Date.now() - solveStartedMs);
    return { kind: "solver_error", status: solverRes.status, detail: text };
  }

  const roundTripMs = Date.now() - solveStartedMs;
  const solution = parseSolution(
    await solverRes.json(),
    ctx.homeTz,
    ctx.realDurationByChunkId,
  );

  // Surface the solver's own two-pass timing next to the worker-side round
  // trip (all attempts + retries, up to response headers). pass1 = candidate
  // search, pass2 = optimality proof; status FEASIBLE means pass 2 was
  // abandoned (stall/time limit) before optimality was proven. Without this
  // line the diagnostics are parsed and then discarded — they appear in no
  // log and no stored plan.
  // The same fields go to D1 (solver_calls) so the dataset outlives the log
  // retention; the log line keeps live tailing useful.
  console.info(
    `solver_diagnostics ${JSON.stringify({
      pass1_wall_seconds: solution.diagnostics.pass1_wall_seconds,
      pass2_wall_seconds: solution.diagnostics.pass2_wall_seconds,
      status: solution.diagnostics.status,
      round_trip_ms: roundTripMs,
      trigger: ctx.trigger,
      attempts: solverFetch.attempts,
      solver_uptime_ms: solverFetch.uptimeMs,
      engine: "container",
      n_tasks: sizes.nTasks,
      n_chunks: sizes.nChunks,
      n_external: sizes.nExternal,
      n_dropped: solution.dropped.length,
    })}`,
  );
  await recordSolverCall(db, {
    ...solverCallBase,
    roundTripMs,
    pass1Ms: solution.diagnostics.pass1_wall_seconds * 1000,
    pass2Ms: solution.diagnostics.pass2_wall_seconds * 1000,
    status: solution.diagnostics.status,
    nDropped: solution.dropped.length,
  });

  if (opts.shadow) {
    await runAndLogShadow(ctx, solution.diagnostics.status, solution.objective.total, roundTripMs);
  }
  if (opts.fallback) {
    logFallback(opts.fallback, solution.diagnostics.status, roundTripMs);
    if (opts.fallback.engineUnsat) {
      // The engine called this week infeasible and the container planned it.
      // The container's plan is still served.
      logDisagreement(ctx, opts.fallback, solution.diagnostics.status, {
        engineUnsatCore: opts.fallback.engineUnsat.unsat_core,
      });
    }
  }
  return { kind: "solution", solution };
}

/** Route the solve to whichever engine `SOLVER_ENGINE` selects. */
export async function solveForResolve(ctx: SolveContext): Promise<SolveOutcome> {
  const mode = engineMode(ctx.env);
  if (mode === "worker") return solveViaEngine(ctx);
  if (mode === "fallback") return solveWithFallback(ctx);
  return solveViaContainer(ctx, { shadow: mode === "shadow" });
}

export interface ResolveBody {
  schedule: Array<{ task_id: string; chunk_id: string; start: string; end: string; context: string }>;
  dropped: Array<{ task_id: string; title: string; drop_cost: number; reason: string; contributing_constraints: string[] }>;
  window: { start: string; end: string };
  weights: SolverWeights;
  objective: { total: number; components: ObjectiveComponents };
  account_email: string;
  warnings?: string[];
}

// organizedBySelf: the provider says the signed-in user organises this event
// (Google organizer.self / Graph isOrganizer). Optional so hand-built test
// events still type-check; absent is treated as someone else's (O9.6).
// private: the provider marks the event private (decision 37); set only when true.
export interface ExternalEvent { id: string; title: string; start: string; end: string; organizedBySelf?: boolean; private?: boolean }

export type ResolveResult =
  // meetingTaskIds: task ids of the owned-meeting rows (source.kind ===
  // "meeting") promoted into this plan's schedule — the email model keys the
  // "Meeting" chip on these, never on entry.context (also a user task category).
  // privateWarnings (decision 37): the body.warnings that name a private
  // meeting (or a private dropped task), for the redaction of a delegate's copy.
  // unresolvedClashes (group-cost moves, G-D18): the displaced meetings with
  // no common slot (priced this resolve, or remembered from a recent one and
  // repeated with the stored fingerprint), each already named by an
  // "<title>: unresolved_clash" warning in body.warnings, with the clash's
  // memo fingerprint. Present only when there is one. It is the hook for the
  // once-per-clash notice: the sender compares the fingerprint with the row's
  // stored group_placement.warned_fingerprint and stamps it after mailing.
  | { kind: "ok"; planHash: string; body: ResolveBody; priorEvents: ScheduleEntry[]; externalEvents: ExternalEvent[]; meetingTaskIds: string[]; privateWarnings: string[]; unresolvedClashes?: UnresolvedClash[] }
  | { kind: "unsat"; unsatCore: unknown }
  | { kind: "solver_error"; status: number; detail: string };

// Moved to resolve-loaders.ts (card M3b); re-exported for existing callers.
export { loadWeights, loadContexts, loadPendingTasks, reconcileChunkCompletions } from "./resolve-loaders";

export async function runResolve(args: ResolveArgs): Promise<ResolveResult> {
  const { env, windowStart, windowEnd, trigger } = args;
  // The owner scope is the email = subject = owner. Server-initiated callers
  // (cron/admin/webhook) may omit it and fall back to the connected account;
  // the HTTP /resolve route always supplies the token subject, so the scope is
  // unspoofable there. `accountEmail` (the response field) is this same value.
  const ownerSubject = args.accountEmail;
  const accountEmail = ownerSubject;
  const db = env.DB;

  debugLog(env, "dbg_resolve_start", { owner: ownerSubject, windowStart, windowEnd });

  // Fully-past-week guard (spec item 4): prepareResolveProblem skips the week
  // (after the completion reconcile) and says so; we return an empty
  // diff-clean plan (no schedule, no prior events, NOT persisted) so callers'
  // existing "ok" path computes an empty diff and naturally no-ops.
  const prepared = await prepareResolveProblem(args, { readOnly: false });
  if (prepared.kind === "past") {
    const body: ResolveBody = {
      schedule: [],
      dropped: [],
      window: { start: windowStart, end: windowEnd },
      weights: await loadWeights(db, ownerSubject),
      objective: { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0, preferred_window: 0 } },
      account_email: accountEmail,
    };
    // Deterministic hash of the empty plan. NOT inserted into proposed_plans —
    // a skipped week has no plan to accept; callers short-circuit on the empty
    // diff before ever using this hash to sign an accept link.
    const planHash = await computePlanHash(body as unknown as Record<string, unknown>);
    return { kind: "ok", planHash, body, priorEvents: [], externalEvents: [], meetingTaskIds: [], privateWarnings: [] };
  }
  const { homeTz, meetingConfig, solverTasks, meetingWarnings, privateWarnings } = prepared;
  // Decision 37: the warnings that name a private event or task.
  const meetingWarning = (subject: { private?: boolean }, w: string): void => {
    meetingWarnings.push(w);
    if (subject.private === true) privateWarnings.push(w);
  };

  // Who solves — container HTTP hop, in-process engine, or a mixed mode — is
  // env.SOLVER_ENGINE's call (card G). Every mode returns the same three
  // outcomes, so nothing below this point knows which one answered.
  // Each problem is captured (card 3.0) right before it is solved, under the
  // id its solver_calls row will carry: a problem that is never solved is
  // never captured.
  const solve = async (view: SolveView): Promise<SolveOutcome> => {
    await captureSolverProblem(env, view.callId, view.problem);
    return solveForResolve({
      env,
      db,
      problem: view.problem,
      callId: view.callId,
      ownerSubject,
      windowStart,
      windowEnd,
      trigger,
      homeTz,
      realDurationByChunkId: view.realDurationByChunkId,
    });
  };
  // What the served solution answers. Without group-cost moves (the flag off:
  // the prepare carries no group context) it is the prepare's problem, solved
  // once, exactly as before. With them, the orchestration may constrain
  // meetings and solve again (group-moves/orchestrate.ts); it returns the
  // solution to serve, the assembled problem it answers, the warnings it
  // owes, and the memo writes to make once the plan is stored. Its own
  // failures never fail the resolve.
  let solution: ParsedSolution;
  let view: Assembled = prepared;
  let unresolvedClashes: UnresolvedClash[] = [];
  let groupMemoWrites: ((planHash: string) => D1PreparedStatement[]) | undefined;
  if (prepared.group === undefined) {
    const solveOutcome = await solve(prepared);
    if (solveOutcome.kind !== "solution") return solveOutcome;
    solution = solveOutcome.solution;
  } else {
    const grouped = await resolveWithGroupMoves({
      env,
      prepared,
      organiser: { subject: ownerSubject, ...(args.actor !== undefined ? { actor: args.actor } : {}) },
      trigger,
      calendar: args.calendar,
      solve,
      ...(args.groupMoveDeps !== undefined ? { deps: args.groupMoveDeps } : {}),
    });
    if (grouped.kind !== "solution") return grouped;
    solution = grouped.solution;
    view = grouped.view;
    unresolvedClashes = grouped.unresolvedClashes;
    groupMemoWrites = grouped.memoWrites;
    for (const w of grouped.warnings) meetingWarning({ private: w.private }, w.text);
  }
  const { problem, solverTasksForProblem, promotedMeetingTaskIds, priorEvents, externalEvents } = view;

  // Warn if a must_include meeting was kept while a higher-priority task dropped.
  // (Meetings are must_include but the user may set any priority via the API;
  // surfacing this lets them re-prioritise — review Q13.)
  // Gate on the feature flag AND at least one KEPT meeting (a promoted meeting
  // present in the solver problem). With no kept meeting — always when the flag
  // is OFF — there is nothing to warn about, so skip entirely rather than let a
  // keptMeetingMaxPriority of 0 fire on every dropped priority>0 task.
  const keptMeetingTasks = solverTasksForProblem.filter(
    (t) => t.source?.kind === MEETING_SOURCE_KIND,
  );
  if (meetingConfig.enabled && keptMeetingTasks.length > 0) {
    const droppedTaskPriorities = new Map(
      solverTasks.map((t) => [t.id, t.priority]),
    );
    const keptMeetingMaxPriority = Math.max(
      0,
      ...keptMeetingTasks.map((t) => t.priority),
    );
    for (const d of solution.dropped) {
      const pr = droppedTaskPriorities.get(d.task_id);
      if (pr !== undefined && pr > keptMeetingMaxPriority) {
        meetingWarning(
          { private: isPrivateTaskBody(solverTasks.find((t) => t.id === d.task_id)) },
          mustIncludeDroppedWarning(d.title, pr),
        );
        break; // one summary warning is enough
      }
    }
  }

  // Derive created_at and expires_at from a single clock read so the gap is
  // exactly ACCEPT_TTL_SECONDS by construction (no two-Date.now() skew).
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ACCEPT_TTL_SECONDS * 1000).toISOString();
  const body: ResolveBody = {
    schedule: solution.schedule,
    dropped: solution.dropped,
    window: { start: windowStart, end: windowEnd },
    weights: problem.weights,
    objective: solution.objective,
    account_email: accountEmail,
    ...(meetingWarnings.length > 0 ? { warnings: meetingWarnings } : {}),
  };
  const planHash = await computePlanHash(body as unknown as Record<string, unknown>);
  // window_tz = homeTz: the tz this window's week is bucketed in, so a later
  // lookup in a different tz (after a tz change) never mistakes it for its week.
  await insertProposedPlan(db, planHash, body as unknown as Record<string, unknown>, now, expiresAt, accountEmail, homeTz);

  // A fresh resolve makes every other pending plan for this week stale — even
  // one anchored to a different window_start (a mid-week replan narrows the
  // start to "now") — hard-delete them so the accept page's per-week view has
  // one plan per week. Runs even when the caller later no-diff-deletes THIS
  // plan: an empty diff means the calendar already matches baseline, so the
  // older pending plan was obsolete anyway (spec: no-diff interaction, intended).
  // Bucketed in homeTz, the same subject tz as the churn baseline above.
  await supersedeOtherPendingPlansForWeek(db, accountEmail, windowStart, homeTz, planHash, env.SCHEDULER_TZ);

  // Group-cost moves remember their decisions only now, beside the plan that
  // carries them: after the insert and the supersede, each write gated on
  // this plan still being stored. Stamped before, two concurrent resolves
  // could leave one's memo beside the other's surviving plan, and commit
  // would re-check (or wave through) a move against a decision that was
  // never made for it (G-D17). Best-effort: a move left without a memo
  // commits as an ordinary one. With nothing to remember (the common case)
  // there is no write at all.
  if (groupMemoWrites !== undefined) {
    try {
      const memoWrites = groupMemoWrites(planHash);
      if (memoWrites.length > 0) await db.batch(memoWrites);
    } catch (err) {
      console.warn(`group_move_memo_write_failed ${JSON.stringify({ error: err instanceof Error ? err.name : typeof err })}`);
    }
  }

  return {
    kind: "ok",
    planHash,
    body,
    priorEvents,
    externalEvents,
    meetingTaskIds: [...promotedMeetingTaskIds],
    privateWarnings,
    ...(unresolvedClashes.length > 0 ? { unresolvedClashes } : {}),
  };
}
