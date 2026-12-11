/// <reference types="vite/client" />
// Group-cost meeting moves (plan internal design notes,
// "Flag and tunables", G-D12, G-D21, G-D23). Every number group moves use is a
// deployment var read once in group-moves/config.ts: unset, blank or
// unparseable -> the default; negative -> 0; "0" turns that thing off.
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import {
  readGroupMoveConfig,
  DEFAULT_HOURLY_LIMIT,
  DEFAULT_MAX_PER_RESOLVE,
  DEFAULT_WALL_BUDGET_S,
  DEFAULT_REUSE_MINUTES,
  DEFAULT_FIT_COOLDOWN_HOURS,
  DEFAULT_FOUND_MEETING_MIN_NOTICE_MINUTES,
  SHORTLIST_FLOOR,
} from "../../src/group-moves/config";
import {
  DEFAULT_SHORTLIST as FIND_DEFAULT_SHORTLIST,
  DEFAULT_PASS_TIME_LIMIT_MS as FIND_DEFAULT_PASS_MS,
  DEFAULT_ATTENDEE_HOURLY_CALLS as FIND_DEFAULT_ATTENDEE_CALLS,
  MEETING_FIND_NODES_PER_PASS,
} from "../../src/meeting-find/config";
import { findStrayNumericLiterals } from "./literal-scan";

const ON = { GROUP_COST_MOVES_ENABLED: "true", OWNED_MEETINGS_ENABLED: "true" };
const cfg = (vars: Partial<Record<keyof Env, string>>) => readGroupMoveConfig(vars as unknown as Env);

describe("readGroupMoveConfig: the flag", () => {
  it("is on only with both flags exactly \"true\"", () => {
    expect(cfg(ON).enabled).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "True", "1", " true"]) {
      expect(cfg({ ...ON, GROUP_COST_MOVES_ENABLED: v }).enabled).toBe(false);
    }
  });
  it("needs OWNED_MEETINGS_ENABLED (G-D23)", () => {
    for (const v of [undefined, "", "false", "TRUE"]) {
      expect(cfg({ ...ON, OWNED_MEETINGS_ENABLED: v }).enabled).toBe(false);
    }
  });
  it("is independent of MEETING_FIND_ENABLED", () => {
    expect(cfg({ ...ON, MEETING_FIND_ENABLED: "false" }).enabled).toBe(true);
    expect(cfg({ OWNED_MEETINGS_ENABLED: "true", MEETING_FIND_ENABLED: "true" }).enabled).toBe(false);
  });
});

describe("readGroupMoveConfig: defaults (plan table)", () => {
  it("names each default as an exported constant with the plan's value", () => {
    expect(DEFAULT_HOURLY_LIMIT).toBe(12);
    expect(DEFAULT_MAX_PER_RESOLVE).toBe(3);
    expect(DEFAULT_WALL_BUDGET_S).toBe(15);
    expect(DEFAULT_REUSE_MINUTES).toBe(60);
    expect(DEFAULT_FIT_COOLDOWN_HOURS).toBe(24);
    expect(DEFAULT_FOUND_MEETING_MIN_NOTICE_MINUTES).toBe(1440);
    expect(SHORTLIST_FLOOR).toBe(2);
  });

  it("an empty env gives every default, inheriting the find's effective values", () => {
    expect(cfg({})).toEqual({
      enabled: false,
      hourlyLimit: 12,
      maxPerResolve: 3,
      reuseMs: 60 * 60_000,
      fitCooldownMs: 24 * 3_600_000,
      foundMeetingMinNoticeMinutes: 1440,
      foundMeetingMinNoticeMs: 1440 * 60_000,
      shortlist: FIND_DEFAULT_SHORTLIST,
      attendeeHourlyCalls: FIND_DEFAULT_ATTENDEE_CALLS,
      budget: { wallMs: 15_000, nodesPerPass: MEETING_FIND_NODES_PER_PASS, perPassWallMs: FIND_DEFAULT_PASS_MS },
    });
  });
});

type IntCase = [keyof Env, (c: ReturnType<typeof cfg>) => number, number /* default as read */, number /* unit */];
const INT_CASES: IntCase[] = [
  ["GROUP_MOVE_HOURLY_LIMIT", (c) => c.hourlyLimit, 12, 1],
  ["GROUP_MOVE_MAX_PER_RESOLVE", (c) => c.maxPerResolve, 3, 1],
  ["GROUP_MOVE_REUSE_MINUTES", (c) => c.reuseMs, 60, 60_000],
  ["GROUP_MOVE_FIT_COOLDOWN_HOURS", (c) => c.fitCooldownMs, 24, 3_600_000],
  ["FOUND_MEETING_MIN_NOTICE_MINUTES", (c) => c.foundMeetingMinNoticeMinutes, 1440, 1],
  ["FOUND_MEETING_MIN_NOTICE_MINUTES", (c) => c.foundMeetingMinNoticeMs, 1440, 60_000],
  ["GROUP_MOVE_PASS_TIME_LIMIT_MS", (c) => c.budget.perPassWallMs, 300, 1],
  ["GROUP_MOVE_ATTENDEE_HOURLY_CALLS", (c) => c.attendeeHourlyCalls, 120, 1],
];

describe.each(INT_CASES)("%s", (key, pick, def, unit) => {
  it.each(["", "  ", "abc", "NaN", "Infinity"])("%j -> the default", (raw) => {
    expect(pick(cfg({ [key]: raw }))).toBe(def * unit);
  });
  it("\"0\" is 0 (that thing off), not unlimited", () => {
    expect(pick(cfg({ [key]: "0" }))).toBe(0);
  });
  it("a positive integer is taken; a fraction floors; a negative clamps to 0", () => {
    expect(pick(cfg({ [key]: "7" }))).toBe(7 * unit);
    expect(pick(cfg({ [key]: "7.9" }))).toBe(7 * unit);
    expect(pick(cfg({ [key]: "-3" }))).toBe(0);
  });
});

describe("GROUP_MOVE_WALL_BUDGET_S", () => {
  it("is seconds, fractional allowed, into budget.wallMs", () => {
    expect(cfg({ GROUP_MOVE_WALL_BUDGET_S: "0.5" }).budget.wallMs).toBe(500);
    expect(cfg({ GROUP_MOVE_WALL_BUDGET_S: "4" }).budget.wallMs).toBe(4000);
  });
  it("unparseable -> 15 s; \"0\" -> 0 (always fall back); negative -> 0", () => {
    expect(cfg({ GROUP_MOVE_WALL_BUDGET_S: "x" }).budget.wallMs).toBe(15_000);
    expect(cfg({ GROUP_MOVE_WALL_BUDGET_S: "0" }).budget.wallMs).toBe(0);
    expect(cfg({ GROUP_MOVE_WALL_BUDGET_S: "-2" }).budget.wallMs).toBe(0);
  });
  it("is not the find's wall budget", () => {
    expect(cfg({ MEETING_FIND_WALL_BUDGET_S: "3" }).budget.wallMs).toBe(15_000);
  });
});

describe("inherited tunables follow the find's effective value when unset", () => {
  it("GROUP_MOVE_SHORTLIST unset -> MEETING_FIND_SHORTLIST's effective value", () => {
    expect(cfg({ MEETING_FIND_SHORTLIST: "11" }).shortlist).toBe(11);
    // The find floors its own shortlist at 5; the inherited value is that effective one.
    expect(cfg({ MEETING_FIND_SHORTLIST: "1" }).shortlist).toBe(5);
    expect(cfg({ MEETING_FIND_SHORTLIST: "junk" }).shortlist).toBe(FIND_DEFAULT_SHORTLIST);
  });
  it("GROUP_MOVE_SHORTLIST set: taken, floors to an integer, clamps up to 2", () => {
    expect(cfg({ GROUP_MOVE_SHORTLIST: "4", MEETING_FIND_SHORTLIST: "11" }).shortlist).toBe(4);
    expect(cfg({ GROUP_MOVE_SHORTLIST: "3.7" }).shortlist).toBe(3);
    expect(cfg({ GROUP_MOVE_SHORTLIST: "0" }).shortlist).toBe(2);
    expect(cfg({ GROUP_MOVE_SHORTLIST: "-1" }).shortlist).toBe(2);
    expect(cfg({ GROUP_MOVE_SHORTLIST: "junk", MEETING_FIND_SHORTLIST: "9" }).shortlist).toBe(9);
  });
  it("GROUP_MOVE_PASS_TIME_LIMIT_MS unset -> the find's effective pass limit", () => {
    expect(cfg({ MEETING_FIND_PASS_TIME_LIMIT_MS: "450" }).budget.perPassWallMs).toBe(450);
    expect(cfg({ MEETING_FIND_PASS_TIME_LIMIT_MS: "-5" }).budget.perPassWallMs).toBe(0);
    expect(cfg({ GROUP_MOVE_PASS_TIME_LIMIT_MS: "90", MEETING_FIND_PASS_TIME_LIMIT_MS: "450" }).budget.perPassWallMs).toBe(90);
  });
  it("GROUP_MOVE_ATTENDEE_HOURLY_CALLS unset -> the find's effective attendee limit", () => {
    expect(cfg({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "33" }).attendeeHourlyCalls).toBe(33);
    expect(cfg({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "0" }).attendeeHourlyCalls).toBe(0);
    expect(cfg({ GROUP_MOVE_ATTENDEE_HOURLY_CALLS: "5", MEETING_FIND_ATTENDEE_HOURLY_CALLS: "33" }).attendeeHourlyCalls).toBe(5);
  });
  it("the existing MEETING_MIN_NOTICE_MINUTES does not set the found-meeting notice (G-D12)", () => {
    expect(cfg({ MEETING_MIN_NOTICE_MINUTES: "15" }).foundMeetingMinNoticeMinutes).toBe(1440);
  });
});

// G-D21: every number in group-moves/ is a deployment var read in config.ts.
// Outside config.ts a module may use only 0 and 1 as literals; inside it, a
// numeric literal may appear only as the value of an exported named constant.
const SOURCES = import.meta.glob("../../src/group-moves/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("no stray numeric literals in group-moves/", () => {
  it("the scanner finds the module sources, config.ts among them", () => {
    expect(Object.keys(SOURCES).some((p) => p.endsWith("/group-moves/config.ts"))).toBe(true);
  });

  it("the scanner flags literals in code but not in comments, strings or identifiers", () => {
    const src = [
      "// 42 in a comment",
      "/* 15 in a block */",
      "const s = \"30 in a string\" + '7' + `x${y}9`;",
      "const id = v2 + 0 + 1 + 0.5;",
      "const ms = n * 60_000;",
      "if (x > 3) return;",
    ].join("\n");
    expect(findStrayNumericLiterals(src, { configModule: false }).map((h) => h.literal)).toEqual(["0.5", "60_000", "3"]);
  });

  it("in config.ts, a literal is allowed only as an exported constant's value", () => {
    const ok = "export const DEFAULT_X = 12;\nexport const MS_PER_MINUTE = 60_000;";
    expect(findStrayNumericLiterals(ok, { configModule: true })).toEqual([]);
    const bad = "export const DEFAULT_X = 12;\nconst y = 5;\nfoo(env, 7);";
    expect(findStrayNumericLiterals(bad, { configModule: true }).map((h) => h.literal)).toEqual(["5", "7"]);
  });

  for (const [path, src] of Object.entries(SOURCES)) {
    it(`${path.replace(/^.*\/src\//, "src/")} has no stray numeric literal`, () => {
      const configModule = path.endsWith("/group-moves/config.ts");
      expect(findStrayNumericLiterals(src, { configModule })).toEqual([]);
    });
  }
});
