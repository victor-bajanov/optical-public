// The leaf boundary of the placement core (plan internal design notes
// internal-meeting-find.md, "Per-person leaves and fan-out"). A leaf prices
// ONE person over every shortlisted candidate in one call (pricePerson); the
// core hands each wave's leaves to a LeafRunner and combines the results in
// sorted-subject order, whatever order the runner returns them in.
//
// Everything here is plain data, so a leaf request and its result can cross
// an RPC boundary (card M14). A PersonPricing carries numbers, counts, slot
// instants and `certified`, never a task or event title.
import type { Env } from "../env";
import type { PreparedProblem } from "../planning/prepare-problem";
import type { ObjectiveComponents } from "../planning/solver-contract";
import type { PlacementSubject } from "./grid";
import type { SharedPin } from "./what-if";
import { pricePerson, type PriceDeps } from "./price";

export type { SharedPin } from "./what-if";

/** Who a leaf prices. `index` is the person's position in sorted-subject
 *  order: log lines name the person by it, never by address. */
export interface PersonRef {
  subject: string;
  index: number;
  /** Over the attendee hourly call limit: prepared with skipGuestFreeBusy,
   *  so their meetings price frozen. */
  limited: boolean;
  /** SR-51, the requester's leaf under act-as only: the actor whose own pair
   *  reads this person's weeks when the leaf prepares them itself (an RPC
   *  leaf ships no prepared weeks). Absent: the person's own route. The
   *  serving side re-checks it like any act-as route (resolveActorRoute: an
   *  active, usable pair with this person, else no read). */
  actor?: string;
}

/** The find's three budget settings (plan step 6). */
export interface PlacementBudget {
  /** The wall budget, ms. On the request it is the whole find's (from entry,
   *  the prepares included); the core hands each leaf what remains / nOptical. */
  wallMs: number;
  /** Node cap on every engine pass (pass1, pass2 and mus). */
  nodesPerPass: number;
  /** Wall guard on every engine pass, ms. */
  perPassWallMs: number;
}

export interface LeafCandidate {
  /** The slot start, ISO instant. */
  start: string;
  /** This person's step-4 estimate e_p(s), objective units: the solve order
   *  (best first) and the fallback when the slot isn't solved. */
  estimate: number;
  /** The same estimate as components (fit, churn = displacement, daily_cap =
   *  load), reported as the slot's delta when it falls back. */
  estimateDelta: ObjectiveComponents;
  /** D12 wave 2: where each shared meeting this person attends landed for
   *  this candidate (the organiser's leaf), as extra busy blocks. */
  pins: SharedPin[];
}

export interface PersonLeafRequest {
  person: PersonRef;
  subject: PlacementSubject;
  /** The find window: the leaf prepares every local week it touches. */
  window: { start: string; end: string };
  durationMinutes: number;
  candidates: LeafCandidate[];
  /** iCalUIDs of meetings this person organises that another participant
   *  attends: the leaf reports where each landed per candidate. */
  sharedOwned: string[];
  /** iCalUIDs of shared meetings this person attends (organised by an
   *  earlier wave's participant): their copy leaves the what-if week and the
   *  candidate's pins stand in for it. */
  sharedAttended: string[];
  /** iCalUIDs of meetings this person organises that are frozen (a D12
   *  cycle's back-edge): held out of the movable set, busy at their slot. */
  frozenOwned: string[];
  budget: PlacementBudget;
  /** The person's prepared weeks when the caller already holds them (the
   *  in-process runner); absent, the leaf prepares them itself. */
  prepared?: PreparedProblem[];
}

export type CandidateSource = "exact" | "estimate" | "infeasible";

export interface CandidatePricing {
  start: string;
  /** exact: a solved what-if. estimate: the step-4 estimate (unsolved, a
   *  PASS1_FALLBACK witness, an engine error, or an unsat baseline).
   *  infeasible: the meeting can't be placed in this person's week; the
   *  slot leaves the candidate set for everyone. */
  source: CandidateSource;
  /** Against the baseline week (exact), the estimate (estimate), zero
   *  (infeasible). */
  delta: ObjectiveComponents;
  /** Chunks of this person's own tasks the what-if moved. */
  moved: number;
  /** Tasks the what-if dropped that the baseline kept. */
  dropped: number;
  /** Where each sharedOwned meeting landed (exact slots only): its current
   *  slot when it stayed, absent when the solve dropped it. */
  landed: SharedPin[];
}

export interface PersonPricing {
  person: PersonRef;
  /** Every number came from an OPTIMAL solve: the baselines and every
   *  feasible candidate were certified, and every candidate was solved. */
  certified: boolean;
  limited: boolean;
  /** In request candidate order. */
  perCandidate: CandidatePricing[];
  /** Provider calls the leaf made on this person's credential (0 when it
   *  was handed prepared weeks). */
  providerCalls: number;
}

/** Runs one wave's leaves. A wave's leaves are independent. `finish`, when
 *  present, is called once after the find's last wave (or after a wave
 *  threw): the RPC runner logs its one summary line there. */
export type LeafRunner = ((leaves: PersonLeafRequest[]) => Promise<PersonPricing[]>) & { finish?: () => void };

/** The default runner: leaves one after another in this isolate. */
export function inProcessLeafRunner(env: Env, deps: PriceDeps = {}): LeafRunner {
  return async (leaves) => {
    const out: PersonPricing[] = [];
    for (const leaf of leaves) out.push(await pricePerson(env, leaf, deps));
    return out;
  };
}
