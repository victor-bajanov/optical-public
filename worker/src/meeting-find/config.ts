import type { Env } from "../env";
import { parseEnvNumberWithFloor } from "../util/env-parse";
import { policyFor, type GroupCostPolicy } from "../meeting-placement/policy";
import { inProcessLeafRunner, type LeafRunner, type PlacementBudget } from "../meeting-placement/leaf-runner";
import { meetingFindFanout, rpcLeafRunner, type LeafLimits } from "../meeting-placement/leaf-rpc";

export { meetingFindFanout };

// Meeting find deployment settings (plan internal design notes,
// "Privacy and abuse"). Each parses like OUTBOUND_MAIL_DAILY_CAP
// (mail/outbound-cap.ts): unset, blank or unparseable -> the default; a
// value that parses clamps up to 0 and floors to a whole number. "0" is a
// kill switch, never "unlimited". The placement core reads no env: the
// handler parses these here and passes the numbers in.

/** Provider calls one attendee's credential may serve per rolling hour,
 *  across every requester, before the attendee is marked `limited` (their
 *  owned meetings are priced frozen); "0" = every attendee always limited.
 *  It marks a person `limited` but doesn't cap reads on their credential. */
export const DEFAULT_ATTENDEE_HOURLY_CALLS = 120;

/** Attendee provider calls one requester's finds may cause per rolling hour.
 *  Over it the find answers 429 rate_limited; "0" = no finds at all. */
export const DEFAULT_REQUESTER_HOURLY_CALLS = 500;

export function attendeeHourlyCalls(env: Pick<Env, "MEETING_FIND_ATTENDEE_HOURLY_CALLS">): number {
  return parseEnvNumberWithFloor(env.MEETING_FIND_ATTENDEE_HOURLY_CALLS, DEFAULT_ATTENDEE_HOURLY_CALLS, 0, true);
}

export function requesterHourlyCalls(env: Pick<Env, "MEETING_FIND_REQUESTER_HOURLY_CALLS">): number {
  return parseEnvNumberWithFloor(env.MEETING_FIND_REQUESTER_HOURLY_CALLS, DEFAULT_REQUESTER_HOURLY_CALLS, 0, true);
}

// ── Card M9: the whole find configuration ────────────────────────────────
// Every Flag-section var is read here and passed into the core
// (PlacementRequest, classifyParticipants): the core reads no env of its own.
// MEETING_FIND_FANOUT (card M14) picks the leaf runner (leafRunnerFor).

/** Finds one requester (the actor: the delegate under act-as) may run per
 *  rolling hour, counted over `meeting_find` audit rows. "0" = no finds. */
export const DEFAULT_HOURLY_LIMIT = 20;
/** Earliest start offered, minutes from now. */
export const DEFAULT_MIN_NOTICE_MINUTES = 60;
/** K, the slots priced exactly. Floor 5, the maxOptions max. */
export const DEFAULT_SHORTLIST = 8;
export const SHORTLIST_FLOOR = 5;
/** The whole find's wall budget, seconds (provider reads included). */
export const DEFAULT_WALL_BUDGET_S = 20;
/** Wall guard on every engine pass, ms. */
export const DEFAULT_PASS_TIME_LIMIT_MS = 300;

// Code constants (plan "Flag"): they are in the Zod schemas, the error
// descriptions and the published spec, so they never vary per deployment.
/** Node cap on every engine pass (a backstop). */
export const MEETING_FIND_NODES_PER_PASS = 2000;
export const MEETING_FIND_MAX_WINDOW_DAYS = 14;
export const MEETING_FIND_MAX_ATTENDEES = 8;
export const MEETING_FIND_DEFAULT_OPTIONS = 3;
export const MEETING_FIND_MAX_OPTIONS = 5;
export { MEETING_FIND_TOKEN_TTL_SECONDS } from "../auth/capability";

export interface MeetingFindConfig {
  /** MEETING_FIND_ENABLED, exactly "true". */
  enabled: boolean;
  /** MEETING_FIND_COST_POLICY; unset or unknown -> normalised_sum (logged). */
  policy: GroupCostPolicy;
  hourlyLimit: number;
  attendeeHourlyCalls: number;
  requesterHourlyCalls: number;
  minNoticeMinutes: number;
  shortlist: number;
  budget: PlacementBudget;
}

export function readMeetingFindConfig(env: Env): MeetingFindConfig {
  return {
    enabled: env.MEETING_FIND_ENABLED === "true",
    policy: policyFor(env.MEETING_FIND_COST_POLICY),
    hourlyLimit: parseEnvNumberWithFloor(env.MEETING_FIND_HOURLY_LIMIT, DEFAULT_HOURLY_LIMIT, 0, true),
    attendeeHourlyCalls: attendeeHourlyCalls(env),
    requesterHourlyCalls: requesterHourlyCalls(env),
    minNoticeMinutes: parseEnvNumberWithFloor(env.MEETING_FIND_MIN_NOTICE_MINUTES, DEFAULT_MIN_NOTICE_MINUTES, 0, true),
    shortlist: findShortlist(env),
    budget: placementBudget(env),
  };
}

/** K, the find's effective shortlist (MEETING_FIND_SHORTLIST, floor 5).
 *  Group moves inherit it when GROUP_MOVE_SHORTLIST is unset. */
export function findShortlist(env: Pick<Env, "MEETING_FIND_SHORTLIST">): number {
  return parseEnvNumberWithFloor(env.MEETING_FIND_SHORTLIST, DEFAULT_SHORTLIST, SHORTLIST_FLOOR, true);
}

/** The find's engine budget from MEETING_FIND_WALL_BUDGET_S and
 *  MEETING_FIND_PASS_TIME_LIMIT_MS (the node cap is a code constant). */
export function placementBudget(env: Pick<Env, "MEETING_FIND_WALL_BUDGET_S" | "MEETING_FIND_PASS_TIME_LIMIT_MS">): PlacementBudget {
  return {
    // Seconds may be fractional ("0.5" = 500 ms); "0" leaves no time for an
    // exact solve, so every person comes back uncertified (smoke only).
    wallMs: Math.round(parseEnvNumberWithFloor(env.MEETING_FIND_WALL_BUDGET_S, DEFAULT_WALL_BUDGET_S, 0) * 1000),
    nodesPerPass: MEETING_FIND_NODES_PER_PASS,
    perPassWallMs: parseEnvNumberWithFloor(env.MEETING_FIND_PASS_TIME_LIMIT_MS, DEFAULT_PASS_TIME_LIMIT_MS, 0, true),
  };
}

/** This deployment's limits on an RPC leaf it serves (security F1): the
 *  wire budget is clamped to the find's own budget, and a window longer than
 *  MEETING_FIND_MAX_WINDOW_DAYS is refused. Reads no policy, so a leaf never
 *  logs meeting_find_policy_unknown. */
export function leafLimitsFor(env: Pick<Env, "MEETING_FIND_WALL_BUDGET_S" | "MEETING_FIND_PASS_TIME_LIMIT_MS">): LeafLimits {
  return { budget: placementBudget(env), maxWindowMs: MEETING_FIND_MAX_WINDOW_DAYS * 86_400_000 };
}

/** How a find's leaves run (plan "Per-person leaves and fan-out"). Over
 *  ENGINE_RPC, one leaf per person, only when the flag is exactly "true", the
 *  binding is bound and there are at least 2 Optical participants (at n = 1
 *  the RPC overhead buys nothing). Otherwise in-process, one after another. */
export function leafRunnerFor(env: Env, nOptical: number): LeafRunner {
  const binding = env.ENGINE_RPC;
  if (!meetingFindFanout(env) || binding === undefined || nOptical < 2) return inProcessLeafRunner(env);
  return rpcLeafRunner(env, binding);
}
