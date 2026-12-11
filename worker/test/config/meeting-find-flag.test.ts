/// <reference types="vite/client" />
// Internal meeting find (plan internal design notes,
// "Flag", card M9 test 8): MEETING_FIND_ENABLED and MEETING_FIND_COST_POLICY
// are stated in EVERY vars block (named envs inherit no vars, so absence would
// be correct but invisible). The flag is on in the smoke deployments and off
// in prod and the hosted trial; every other meeting-find var is left
// unset (code defaults, meeting-find/config.ts). Reads the real wrangler.toml.
import { describe, it, expect } from "vitest";
import type { Env } from "../../src/env";
import { readMeetingFindConfig } from "../../src/meeting-find/config";
import { DEFAULT_POLICY_NAME } from "../../src/meeting-placement/policy";

const files = import.meta.glob("../../wrangler.toml", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function wranglerToml(): string {
  const entry = Object.values(files)[0];
  if (entry === undefined) throw new Error("wrangler.toml not found via import.meta.glob");
  return entry;
}

// Same section parser as delegation-flag.test.ts.
type Section = { header: string; vars: Map<string, string> };
function sections(toml: string): Section[] {
  const out: Section[] = [{ header: "", vars: new Map() }];
  for (const line of toml.split("\n")) {
    const h = line.match(/^\s*(\[\[?[^\]]+\]\]?)\s*(#.*)?$/);
    if (h) {
      out.push({ header: h[1]!, vars: new Map() });
      continue;
    }
    const kv = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"/);
    if (kv) out[out.length - 1]!.vars.set(kv[1]!, kv[2]!);
  }
  return out;
}
const varsBlocks = (toml: string) => sections(toml).filter((s) => /^\[(env\.[a-z0-9_-]+\.)?vars\]$/.test(s.header));
function varsOf(header: string, toml: string): Map<string, string> {
  const s = sections(toml).find((x) => x.header === header);
  if (!s) throw new Error(`section ${header} not found in wrangler.toml`);
  return s.vars;
}

// Compile-time pin: every var exists on Env, optional, string-typed.
const _vars: Required<Pick<Env,
  | "MEETING_FIND_ENABLED" | "MEETING_FIND_COST_POLICY" | "MEETING_FIND_HOURLY_LIMIT"
  | "MEETING_FIND_MIN_NOTICE_MINUTES" | "MEETING_FIND_SHORTLIST" | "MEETING_FIND_WALL_BUDGET_S"
  | "MEETING_FIND_PASS_TIME_LIMIT_MS" | "MEETING_FIND_ATTENDEE_HOURLY_CALLS" | "MEETING_FIND_REQUESTER_HOURLY_CALLS">> = {
  MEETING_FIND_ENABLED: "", MEETING_FIND_COST_POLICY: "", MEETING_FIND_HOURLY_LIMIT: "",
  MEETING_FIND_MIN_NOTICE_MINUTES: "", MEETING_FIND_SHORTLIST: "", MEETING_FIND_WALL_BUDGET_S: "",
  MEETING_FIND_PASS_TIME_LIMIT_MS: "", MEETING_FIND_ATTENDEE_HOURLY_CALLS: "", MEETING_FIND_REQUESTER_HOURLY_CALLS: "",
};
const _optional: Pick<Env, "MEETING_FIND_ENABLED" | "MEETING_FIND_COST_POLICY" | "MEETING_FIND_FANOUT"> = {};
const _fanout: Required<Pick<Env, "MEETING_FIND_FANOUT">> = { MEETING_FIND_FANOUT: "" };
void _fanout;
void _vars;
void _optional;

const FLAG = "MEETING_FIND_ENABLED";
const POLICY = "MEETING_FIND_COST_POLICY";
// Expected flag per vars block. The public tree has prod + dev only.
const EXPECTED: Record<string, string> = {
  "[vars]": "false",
  "[env.dev.vars]": "true",
};

describe("MEETING_FIND_ENABLED per deployment", () => {
  const toml = wranglerToml();

  for (const [header, value] of Object.entries(EXPECTED)) {
    it(`${header} sets ${FLAG} = "${value}"`, () => {
      expect(varsOf(header, toml).get(FLAG)).toBe(value);
      expect(readMeetingFindConfig(Object.fromEntries(varsOf(header, toml)) as unknown as Env).enabled).toBe(value === "true");
    });
  }

  it("every vars block states the flag and the policy explicitly", () => {
    const blocks = varsBlocks(toml);
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((s) => !s.vars.has(FLAG)).map((s) => s.header)).toEqual([]);
    expect(blocks.filter((s) => !s.vars.has(POLICY)).map((s) => s.header)).toEqual([]);
  });

  it(`every vars block names the default policy, ${DEFAULT_POLICY_NAME}`, () => {
    for (const s of varsBlocks(toml)) {
      expect({ header: s.header, policy: s.vars.get(POLICY) }).toEqual({ header: s.header, policy: DEFAULT_POLICY_NAME });
    }
  });

  it("the tunables are left to the code defaults (unset) in every block", () => {
    const tunables = [
      "MEETING_FIND_HOURLY_LIMIT", "MEETING_FIND_MIN_NOTICE_MINUTES", "MEETING_FIND_SHORTLIST",
      "MEETING_FIND_WALL_BUDGET_S", "MEETING_FIND_PASS_TIME_LIMIT_MS",
      "MEETING_FIND_ATTENDEE_HOURLY_CALLS", "MEETING_FIND_REQUESTER_HOURLY_CALLS",
    ];
    const set = varsBlocks(toml).flatMap((s) => tunables.filter((k) => s.vars.has(k)).map((k) => `${s.header} ${k}`));
    expect(set).toEqual([]);
  });

  it("no [env.trial*] block turns it on", () => {
    const on = sections(toml)
      .filter((s) => /^\[\[?env\.trial\b/.test(s.header))
      .filter((s) => s.vars.get(FLAG) === "true")
      .map((s) => s.header);
    expect(on).toEqual([]);
  });
});

// Card M14: the per-person fan-out ships dark. Stated "false" in EVERY vars
// block, so a deploy changes nothing
// until a block is flipped on purpose.
describe("MEETING_FIND_FANOUT per deployment", () => {
  const toml = wranglerToml();

  it('every vars block states MEETING_FIND_FANOUT = "false"', () => {
    const blocks = varsBlocks(toml);
    expect(blocks.length).toBeGreaterThanOrEqual(Object.keys(EXPECTED).length);
    expect(blocks.map((s) => [s.header, s.vars.get("MEETING_FIND_FANOUT")])).toEqual(blocks.map((s) => [s.header, "false"]));
  });
});
