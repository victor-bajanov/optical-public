// Group cost policy (plan D4/D5, "Cost model"). Pure: no I/O, no env reads.
// The caller (M9) reads MEETING_FIND_COST_POLICY and passes the name to
// `policyFor`.
//
// normalised_sum ranks lexicographically, as the engine does (pass 1
// minimises drop before anything else). Per person p and candidate s:
//
//   d_p(s) = (Δdrop_p(s) − min_s Δdrop_p(s)) / base_drop_penalty_p
//            (priority_unit_p when the base is 0; 1 when both are 0)
//   r_p(s) = Δlateness + Δfit + Δchurn + Δdaily_cap + Δstreak_cap + Δpreferred_window
//   n_p(s) = clamp((r_p(s) − min_s r_p(s)) / width_p, 0, 1)   (0 when width_p = 0)
//   drops(s) = Σ_p d_p(s)   first key, smaller wins
//   total(s) = Σ_p n_p(s)   second key
//
// Anchoring at the observed minimum (not the baseline) removes a noisy
// baseline's constant offset from the ranking entirely.
import type { ObjectiveComponents } from "../planning/solver-contract";
import { log } from "../util/json-log";

/** One person's raw terms over every candidate, in candidate order. Every
 *  person carries the same candidates (infeasible ones are removed first). */
export interface PersonTerms {
  /** Per candidate: the objective component deltas against the baseline week. */
  deltas: ObjectiveComponents[];
  /** The person's own `base_drop_penalty`: one base drop counts 1. */
  baseDropPenalty: number;
  /** The person's own `priority_unit`: the drop unit when the base is 0. */
  priorityUnit: number;
  /** width_p (bounds.ts `meetingWidth`). */
  width: number;
}

/** One candidate's score. `perPerson[i]` / `perPersonDrops[i]` are n_p and d_p
 *  for `terms[i]`. */
export interface SlotScore {
  drops: number;
  total: number;
  perPerson: number[];
  perPersonDrops: number[];
}

export interface GroupCostPolicy {
  name: string;
  /** Per-person terms over every candidate in, one score per candidate out
   *  (candidate order). Observed-min anchoring needs every candidate at once,
   *  so the policy scores the whole set rather than one slot. */
  score(terms: PersonTerms[]): SlotScore[];
}

const DROPS_EPSILON = 1e-9;

function nonDrop(c: ObjectiveComponents): number {
  return c.lateness + c.fit + c.churn + c.daily_cap + c.streak_cap + c.preferred_window;
}

export const normalisedSum: GroupCostPolicy = {
  name: "normalised_sum",
  score(terms) {
    const nSlots = terms[0]?.deltas.length ?? 0;
    for (const t of terms) {
      if (t.deltas.length !== nSlots) {
        throw new Error("normalised_sum: every person must carry the same candidate count");
      }
    }
    const scores: SlotScore[] = Array.from({ length: nSlots }, () => ({
      drops: 0,
      total: 0,
      perPerson: [],
      perPersonDrops: [],
    }));
    for (const t of terms) {
      // A base of 0 (allowed by the weights schema) would divide by zero.
      // A drop then costs only priority × priority_unit, so count it in
      // priority units; raw objective units only when both are 0.
      const unit = t.baseDropPenalty > 0 ? t.baseDropPenalty : t.priorityUnit > 0 ? t.priorityUnit : 1;
      const r = t.deltas.map(nonDrop);
      const minDrop = Math.min(...t.deltas.map((c) => c.drop));
      const minR = Math.min(...r);
      for (let s = 0; s < nSlots; s++) {
        const dp = (t.deltas[s]!.drop - minDrop) / unit;
        const np = t.width > 0 ? Math.min(1, Math.max(0, (r[s]! - minR) / t.width)) : 0;
        const out = scores[s]!;
        out.perPersonDrops.push(dp);
        out.perPerson.push(np);
        out.drops += dp;
        out.total += np;
      }
    }
    return scores;
  },
};

/** Orders candidates by (drops, total). Drops within 1e-9 tie, so float noise
 *  in a sum of fractions never outranks the second key. */
export function compareSlotScores(a: Pick<SlotScore, "drops" | "total">, b: Pick<SlotScore, "drops" | "total">): number {
  if (Math.abs(a.drops - b.drops) > DROPS_EPSILON) return a.drops - b.drops;
  return a.total - b.total;
}

/** Candidate indices, best first. Stable: ties keep input order (the
 *  caller's estimate order). */
export function rankSlots(scores: readonly Pick<SlotScore, "drops" | "total">[]): number[] {
  return scores
    .map((_, i) => i)
    .sort((i, j) => compareSlotScores(scores[i]!, scores[j]!) || i - j);
}

export const DEFAULT_POLICY_NAME = normalisedSum.name;

const REGISTRY: ReadonlyMap<string, GroupCostPolicy> = new Map([[normalisedSum.name, normalisedSum]]);

/** The registered policy named `name` (from MEETING_FIND_COST_POLICY). Unset
 *  or empty is the default; an unregistered name logs
 *  `meeting_find_policy_unknown` and falls back to the default. */
export function policyFor(name: string | undefined): GroupCostPolicy {
  if (name === undefined || name === "") return normalisedSum;
  const hit = REGISTRY.get(name);
  if (hit) return hit;
  log("meeting_find_policy_unknown", { name, fallback: DEFAULT_POLICY_NAME });
  return normalisedSum;
}
