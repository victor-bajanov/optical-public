import type { Env } from "../env";
import { parseEnvNumberWithFloor } from "../util/env-parse";
import type { PlacementBudget } from "../meeting-placement/leaf-runner";
import {
  attendeeHourlyCalls as findAttendeeHourlyCalls,
  findShortlist,
  placementBudget as findPlacementBudget,
  MEETING_FIND_NODES_PER_PASS,
} from "../meeting-find/config";

// Group-cost meeting moves deployment settings (plan
// internal design notes, "Flag and tunables",
// G-D12, G-D21, G-D23). Every number group-moves/ uses is a deployment var
// read here, once: unset, blank or unparseable -> the default; a negative
// value clamps to 0; "0" turns that thing off (never "unlimited"). Changing
// one is an operator edit and a redeploy. Only GROUP_COST_MOVES_ENABLED is in
// wrangler.toml. test/group-moves/config.test.ts greps group-moves/ for any
// other numeric literal: a new number gets a named constant here.

/** Placements (not memo reuses) per organiser per rolling hour; "0" = none. */
export const DEFAULT_HOURLY_LIMIT = 12;
/** Placements in one resolve; "0" = none (every candidate takes its fallback). */
export const DEFAULT_MAX_PER_RESOLVE = 3;
/** All placements of one resolve, reads included, seconds (may be
 *  fractional); "0" = always fall back. */
export const DEFAULT_WALL_BUDGET_S = 15;
/** Memo lifetime, minutes; "0" = never reuse. */
export const DEFAULT_REUSE_MINUTES = 60;
/** After a committed fit move, before that meeting may fit-move again,
 *  hours; "0" = no cool-down. */
export const DEFAULT_FIT_COOLDOWN_HOURS = 24;
/** A found meeting starting sooner than this is not moved (G-D12). Not the
 *  ordinary MEETING_MIN_NOTICE_MINUTES, nor the find's own notice. */
export const DEFAULT_FOUND_MEETING_MIN_NOTICE_MINUTES = 1440;
/** GROUP_MOVE_SHORTLIST floor (unset inherits the find's effective K). */
export const SHORTLIST_FLOOR = 2;
/** Hex characters kept of a memo participant tag (HMAC-SHA256 of the
 *  address; 128 bits), group-moves/memo.ts participantTag. Not a tunable. */
export const PARTICIPANT_TAG_HEX_CHARS = 32;

/** Unit conversions, so later modules take milliseconds from here. */
export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;

export interface GroupMoveConfig {
  /** GROUP_COST_MOVES_ENABLED and OWNED_MEETINGS_ENABLED, both exactly "true". */
  enabled: boolean;
  hourlyLimit: number;
  maxPerResolve: number;
  reuseMs: number;
  fitCooldownMs: number;
  foundMeetingMinNoticeMinutes: number;
  foundMeetingMinNoticeMs: number;
  /** Slots priced exactly per placement. */
  shortlist: number;
  /** Calls on one person's credential per rolling hour, finds and group
   *  moves summed; over it the person is `limited`. */
  attendeeHourlyCalls: number;
  /** wallMs covers every placement of one resolve. */
  budget: PlacementBudget;
}

/** An integer var: unset/blank/unparseable is `fallback` (a default, or the
 *  value an override var inherits); below `floor` clamps to it. */
function int(raw: string | undefined, fallback: number, floor = 0): number {
  return parseEnvNumberWithFloor(raw, fallback, floor, true);
}

export function readGroupMoveConfig(env: Env): GroupMoveConfig {
  const notice = int(env.FOUND_MEETING_MIN_NOTICE_MINUTES, DEFAULT_FOUND_MEETING_MIN_NOTICE_MINUTES);
  return {
    enabled: env.GROUP_COST_MOVES_ENABLED === "true" && env.OWNED_MEETINGS_ENABLED === "true",
    hourlyLimit: int(env.GROUP_MOVE_HOURLY_LIMIT, DEFAULT_HOURLY_LIMIT),
    maxPerResolve: int(env.GROUP_MOVE_MAX_PER_RESOLVE, DEFAULT_MAX_PER_RESOLVE),
    reuseMs: int(env.GROUP_MOVE_REUSE_MINUTES, DEFAULT_REUSE_MINUTES) * MS_PER_MINUTE,
    fitCooldownMs: int(env.GROUP_MOVE_FIT_COOLDOWN_HOURS, DEFAULT_FIT_COOLDOWN_HOURS) * MS_PER_HOUR,
    foundMeetingMinNoticeMinutes: notice,
    foundMeetingMinNoticeMs: notice * MS_PER_MINUTE,
    shortlist: int(env.GROUP_MOVE_SHORTLIST, findShortlist(env), SHORTLIST_FLOOR),
    attendeeHourlyCalls: int(env.GROUP_MOVE_ATTENDEE_HOURLY_CALLS, findAttendeeHourlyCalls(env)),
    budget: {
      wallMs: Math.round(parseEnvNumberWithFloor(env.GROUP_MOVE_WALL_BUDGET_S, DEFAULT_WALL_BUDGET_S, 0) * MS_PER_SECOND),
      nodesPerPass: MEETING_FIND_NODES_PER_PASS,
      perPassWallMs: int(env.GROUP_MOVE_PASS_TIME_LIMIT_MS, findPlacementBudget(env).perPassWallMs),
    },
  };
}

/** The solver's grid step in minutes, and the least length a promoted
 *  meeting's input may carry (prepare-problem.ts floors an ordinary meeting's
 *  at the same value). Not a tunable. */
export const SLOT_MINUTES = 15;
