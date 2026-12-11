/// <reference types="vite/client" />
// Group-cost meeting moves (plan internal design notes,
// "Flag and tunables", G-D23): GROUP_COST_MOVES_ENABLED is stated in EVERY
// vars block (named envs inherit no vars, so absence would be correct but
// invisible). On in the smoke deployments, off in prod and the hosted trial.
// Only the flag goes in the toml: every tunable is left to the code defaults
// (group-moves/config.ts). Reads the real wrangler.toml.
import { describe, it, expect } from "vitest";
import type { Env } from "../../src/env";
import { readGroupMoveConfig } from "../../src/group-moves/config";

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

const TUNABLES = [
  "GROUP_MOVE_HOURLY_LIMIT", "GROUP_MOVE_MAX_PER_RESOLVE", "GROUP_MOVE_WALL_BUDGET_S",
  "GROUP_MOVE_REUSE_MINUTES", "GROUP_MOVE_FIT_COOLDOWN_HOURS", "FOUND_MEETING_MIN_NOTICE_MINUTES",
  "GROUP_MOVE_SHORTLIST", "GROUP_MOVE_PASS_TIME_LIMIT_MS", "GROUP_MOVE_ATTENDEE_HOURLY_CALLS",
] as const;

// Compile-time pin: every var exists on Env, optional, string-typed.
const _vars: Required<Pick<Env, "GROUP_COST_MOVES_ENABLED" | (typeof TUNABLES)[number]>> = {
  GROUP_COST_MOVES_ENABLED: "", GROUP_MOVE_HOURLY_LIMIT: "", GROUP_MOVE_MAX_PER_RESOLVE: "",
  GROUP_MOVE_WALL_BUDGET_S: "", GROUP_MOVE_REUSE_MINUTES: "", GROUP_MOVE_FIT_COOLDOWN_HOURS: "",
  FOUND_MEETING_MIN_NOTICE_MINUTES: "", GROUP_MOVE_SHORTLIST: "", GROUP_MOVE_PASS_TIME_LIMIT_MS: "",
  GROUP_MOVE_ATTENDEE_HOURLY_CALLS: "",
};
const _optional: Pick<Env, "GROUP_COST_MOVES_ENABLED" | (typeof TUNABLES)[number]> = {};
void _vars;
void _optional;

const FLAG = "GROUP_COST_MOVES_ENABLED";
// Expected flag per vars block. The public tree has prod + dev only.
const EXPECTED: Record<string, string> = {
  "[vars]": "false",
  "[env.dev.vars]": "true",
};

describe("GROUP_COST_MOVES_ENABLED per deployment", () => {
  const toml = wranglerToml();

  for (const [header, value] of Object.entries(EXPECTED)) {
    it(`${header} sets ${FLAG} = "${value}"`, () => {
      const vars = varsOf(header, toml);
      expect(vars.get(FLAG)).toBe(value);
      // Effective only alongside OWNED_MEETINGS_ENABLED; each block that turns
      // the flag on must also have owned meetings on, or the flag is a no-op.
      expect(readGroupMoveConfig(Object.fromEntries(vars) as unknown as Env).enabled).toBe(value === "true");
    });
  }

  it("every vars block states the flag explicitly", () => {
    const blocks = varsBlocks(toml);
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((s) => !s.vars.has(FLAG)).map((s) => s.header)).toEqual([]);
  });

  it("every vars block is pinned above", () => {
    expect(varsBlocks(toml).map((s) => s.header).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it("the tunables are left to the code defaults (unset) in every block", () => {
    for (const s of varsBlocks(toml)) {
      expect({ header: s.header, set: TUNABLES.filter((k) => s.vars.has(k)) }).toEqual({ header: s.header, set: [] });
    }
  });

  it("no [env.trial*] block turns it on", () => {
    const on = sections(toml)
      .filter((s) => /^\[\[?env\.trial\b/.test(s.header))
      .filter((s) => s.vars.get(FLAG) === "true")
      .map((s) => s.header);
    expect(on).toEqual([]);
  });
});
