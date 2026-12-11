// The per-person fan-out runner (card M14; plan internal design notes
// internal-meeting-find.md, "Per-person leaves and fan-out"). One leaf per
// Optical person runs over the EngineRpc service binding (`ENGINE_RPC`,
// worker/src/index.ts `pricePerson`), each in its own invocation with its own
// CPU budget, so a wave costs roughly its slowest leaf instead of the sum.
//
//  - One call per person, carrying all K candidates (never per slot).
//  - The wire form carries no prepared problems: they hold titles, and the
//    leaf does its own read-only prepare on the person's credential.
//    Everything that crosses is plain data (structured-clone safe), and a
//    PersonPricing is numbers, counts, slot instants and `certified`.
//  - A wave's leaves run concurrently and are ALL collected before the runner
//    returns, in request order; placeMeeting combines them in sorted-subject
//    order, so arrival order never touches the answer. The core calls the
//    runner once per wave, so wave 2 starts only after wave 1 is complete.
//  - Degrade, never fail: a leaf whose call throws, rejects, times out or
//    answers for the wrong person or candidates re-runs in-process (on the
//    weeks the master already holds) within what remains of the wave's
//    budget. The wave's budget is the sum of its leaves' (what the
//    in-process runner would spend on them); each re-run gets
//    min(its own budget, wave start + that sum - now), recomputed from the
//    clock before each one, never below 0. A leaf already at 0, or with no
//    candidates, runs in-process at once on the master's weeks and costs no
//    RPC and no calendar read.
//  - Timeout: the leaf's own wall budget plus LEAF_RPC_GRACE_MS (its last
//    engine pass may overrun the leaf's deadline, and the round trip is not
//    free). An unbounded budget arms no timer.
//  - One log line per find (finish): `meeting_find_fanout {leaves,
//    rpc_failed, wall_ms}`, counts only.
//  - The serving side (servePersonLeaf) trusts nothing the master checked:
//    it refuses unless MEETING_FIND_ENABLED and MEETING_FIND_FANOUT are both
//    "true", and, before any read, refuses a window that is empty or longer
//    than the find's maximum and a person who isn't an active party; it
//    prices on the wire budget clamped to this deployment's. A refused leaf
//    degrades here (re-run in-process).
import { isActiveParty } from "../auth/membership";
import type { Env } from "../env";
import { log } from "../util/json-log";
import type { LeafRunner, PersonLeafRequest, PersonPricing, PlacementBudget } from "./leaf-runner";
import { pricePerson, type PriceDeps } from "./price";

/** Structural view of the EngineRpc entrypoint's leaf method (env.ts types
 *  ENGINE_RPC as the engine's binding plus this). */
export interface MeetingLeafBinding {
  pricePerson(leaf: PersonLeafRequest): Promise<PersonPricing>;
}

/** Added to a leaf's wall budget to give its RPC timeout. */
export const LEAF_RPC_GRACE_MS = 2_000;

export interface RpcLeafRunnerDeps {
  /** The clock for the wave budget, the re-run budgets and wall_ms. */
  now?: () => number;
  /** Timeout grace (tests shrink it). */
  graceMs?: number;
  /** The in-process leaf, for a failed, budget-less or candidate-less leaf. Default
   *  pricePerson(env, leaf, price). */
  inProcessLeaf?: (leaf: PersonLeafRequest) => Promise<PersonPricing>;
  /** Deps for the default in-process leaf. */
  price?: PriceDeps;
}

/** MEETING_FIND_FANOUT: exactly "true" enables the per-person fan-out (the
 *  same rule as SOLVER_ENGINE_FANOUT). Default off, and "false" in every
 *  wrangler.toml vars block. Lives here (meeting-find/config.ts re-exports
 *  it) so the RPC entrypoint's guard needs no config import. */
export function meetingFindFanout(env: Pick<Env, "MEETING_FIND_FANOUT">): boolean {
  return env.MEETING_FIND_FANOUT === "true";
}

/** The serving deployment's own limits on an RPC leaf (meeting-find/config.ts
 *  leafLimitsFor builds them from its vars; passed in, so this module needs
 *  no config import). */
export interface LeafLimits {
  /** Caps on the wire budget, field by field. */
  budget: PlacementBudget;
  /** The longest find window a leaf may read, ms. */
  maxWindowMs: number;
}

/** The wire budget clamped to `cap`, per field: a finite value >= 0 becomes
 *  min(value, cap); anything else (NaN, negative, infinite, missing, not a
 *  number) becomes the cap. */
export function clampLeafBudget(wire: PlacementBudget, cap: PlacementBudget): PlacementBudget {
  const one = (v: unknown, c: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, c) : c);
  return {
    wallMs: one(wire?.wallMs, cap.wallMs),
    nodesPerPass: one(wire?.nodesPerPass, cap.nodesPerPass),
    perPassWallMs: one(wire?.perPassWallMs, cap.perPassWallMs),
  };
}

/** EngineRpc.pricePerson's body. Anything in the account that binds
 *  EngineRpc can call it, so it re-checks what the master already did.
 *  Fails closed (`meeting_find_fanout_disabled`) unless the find and the
 *  fan-out are both on (exactly "true"). Then, before any read, refuses
 *  (`meeting_find_leaf_refused`) a window that is empty or longer than
 *  `limits.maxWindowMs`, and a person who isn't an active party (an active
 *  users row, and a member under the allow-list, else `delisted_skip {path:
 *  "meeting_find_leaf"}`). Prices on the wire budget clamped to
 *  `limits.budget`. Never trusts prepared weeks off the wire: the leaf
 *  prepares its person's weeks itself. Writes no audit row: the wire names no
 *  actor, and the master records the calls the leaf reports. The master
 *  re-runs a refused leaf in-process on its own weeks. */
export async function servePersonLeaf(env: Env, leaf: PersonLeafRequest, limits: LeafLimits, deps: PriceDeps = {}): Promise<PersonPricing> {
  if (env.MEETING_FIND_ENABLED !== "true" || !meetingFindFanout(env)) throw new Error("meeting_find_fanout_disabled");
  const start = Date.parse(leaf.window?.start);
  const end = Date.parse(leaf.window?.end);
  if (!(end > start) || end - start > limits.maxWindowMs) throw new Error("meeting_find_leaf_refused");
  if (!(await isActiveParty(env, leaf.person.subject, "meeting_find_leaf"))) throw new Error("meeting_find_leaf_refused");
  return pricePerson(env, { ...rpcLeaf(leaf), budget: clampLeafBudget(leaf.budget, limits.budget) }, deps);
}

/** The leaf as it crosses the wire: no prepared problems. */
export function rpcLeaf(leaf: PersonLeafRequest): PersonLeafRequest {
  const { prepared: _prepared, ...wire } = leaf;
  return wire;
}

class LeafTimeoutError extends Error {
  constructor() {
    super("leaf_rpc_timeout");
  }
}

function withTimeout<T>(call: () => Promise<T>, ms: number): Promise<T> {
  const p = Promise.resolve().then(call);
  if (!Number.isFinite(ms)) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LeafTimeoutError()), Math.max(0, ms));
  });
  // race subscribes to p, so a late rejection after the timeout is handled.
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The answer is this leaf's: the same person and the same candidates, in
 *  order. Anything else is treated as a failed leaf. */
function answers(leaf: PersonLeafRequest, r: PersonPricing): boolean {
  if (r?.person?.subject !== leaf.person.subject || !Array.isArray(r.perCandidate)) return false;
  if (r.perCandidate.length !== leaf.candidates.length) return false;
  return leaf.candidates.every((c, i) => r.perCandidate[i]?.start === c.start);
}

export function rpcLeafRunner(env: Env, binding: MeetingLeafBinding, deps: RpcLeafRunnerDeps = {}): LeafRunner {
  const now = deps.now ?? Date.now;
  const grace = deps.graceMs ?? LEAF_RPC_GRACE_MS;
  const inProcessLeaf = deps.inProcessLeaf ?? ((leaf: PersonLeafRequest) => pricePerson(env, leaf, deps.price ?? {}));
  const stats = { waves: 0, leaves: 0, rpcFailed: 0, wallMs: 0, logged: false };

  const run = async (leaves: PersonLeafRequest[]): Promise<PersonPricing[]> => {
    const t0 = now();
    const waveDeadline = t0 + leaves.reduce((n, l) => n + l.budget.wallMs, 0);
    // A leaf with no budget or no candidates prices nothing remotely; over RPC
    // it would still re-read the person's calendar (audited attendee reads).
    const remote = leaves.map((l) => l.budget.wallMs > 0 && l.candidates.length > 0);
    const settled = await Promise.allSettled(
      leaves.map((l, i) =>
        remote[i] ? withTimeout(() => binding.pricePerson(rpcLeaf(l)), l.budget.wallMs + grace) : Promise.reject(new Error("in_process")),
      ),
    );
    const out: PersonPricing[] = [];
    for (let i = 0; i < leaves.length; i++) {
      const leaf = leaves[i]!;
      const s = settled[i]!;
      if (remote[i]) {
        stats.leaves++;
        if (s.status === "fulfilled" && answers(leaf, s.value)) {
          out.push(s.value);
          continue;
        }
        stats.rpcFailed++;
      }
      const wallMs = Math.max(0, Math.min(leaf.budget.wallMs, waveDeadline - now()));
      out.push(await inProcessLeaf({ ...leaf, budget: { ...leaf.budget, wallMs } }));
    }
    stats.waves++;
    stats.wallMs += now() - t0;
    return out;
  };

  return Object.assign(run, {
    finish: () => {
      if (stats.waves === 0 || stats.logged) return;
      stats.logged = true;
      log("meeting_find_fanout", { leaves: stats.leaves, rpc_failed: stats.rpcFailed, wall_ms: stats.wallMs });
    },
  });
}
