/// <reference types="vite/client" />
// Delegated access (plan internal design notes §4.11):
// DELEGATION_ENABLED is the feature flag and kill switch. Every vars block
// states it explicitly (named envs inherit no vars, so absence would be
// correct but invisible); it ships "false" everywhere except the deployments
// the delegation smoke runs on (each has an allow-list). The hosted trial
// must never turn it on (decision 17: never on the trial).
import { describe, it, expect } from "vitest";
import type { Env } from "../../src/env";
import { delegationEnabled } from "../../src/auth/credential-route";
import { allowListConfigured } from "../../src/auth/membership";
import { delegationPollMinutes } from "../../src/cron/delegated-poll-pass";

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

// Same section parser as raw-token-flag.test.ts: splits on table headers and
// collects flat `KEY = "value"` lines under each.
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

function varsOf(header: string, toml: string): Map<string, string> {
  const s = sections(toml).find((x) => x.header === header);
  if (!s) throw new Error(`section ${header} not found in wrangler.toml`);
  return s.vars;
}

// Compile-time pin: the flag exists on Env, optional, string-typed.
const _optional: Pick<Env, "DELEGATION_ENABLED"> = {};
const _member: Required<Pick<Env, "DELEGATION_ENABLED">> = { DELEGATION_ENABLED: "" };
void _optional;
void _member;

const KEY = "DELEGATION_ENABLED";
// Expected value per vars block. The public tree has prod + dev only.
const EXPECTED: Record<string, string> = {
  "[vars]": "false",
  "[env.dev.vars]": "true",
};

describe("DELEGATION_ENABLED per deployment", () => {
  const toml = wranglerToml();

  for (const [header, value] of Object.entries(EXPECTED)) {
    it(`${header} sets ${KEY} = "${value}"`, () => {
      expect(varsOf(header, toml).get(KEY)).toBe(value);
    });
  }

  it("every vars block states the flag explicitly", () => {
    const missing = sections(toml)
      .filter((s) => /^\[(env\.[a-z0-9_-]+\.)?vars\]$/.test(s.header))
      .filter((s) => !s.vars.has(KEY))
      .map((s) => s.header);
    expect(missing).toEqual([]);
  });

  // Security fix 1: delegation bootstrap creates a principal's users row, and
  // with no allow-list an active users row IS membership. So the feature only
  // runs under a non-empty MEMBERSHIP_ALLOWLIST (delegationEnabled fails
  // closed otherwise); a block turning the flag on must also carry one.
  it('every block with DELEGATION_ENABLED = "true" also sets a non-empty MEMBERSHIP_ALLOWLIST', () => {
    const blocks = sections(toml).filter((s) => /^\[(env\.[a-z0-9_-]+\.)?vars\]$/.test(s.header));
    expect(blocks.length).toBeGreaterThan(0);
    const unguarded = blocks
      .filter((s) => s.vars.get(KEY) === "true")
      .filter((s) => !allowListConfigured({ MEMBERSHIP_ALLOWLIST: s.vars.get("MEMBERSHIP_ALLOWLIST") }))
      .map((s) => s.header);
    expect(unguarded).toEqual([]);
  });

  // delegation-smoke D2/D6 need A's client gated by agent-confirm. A mints on
  // its own Optical OAuth client so the other smoke ladders (smoke-cli) on
  // dev stay ungated.
  it("[env.dev.vars] gates only the delegation smoke's own client", () => {
    expect(varsOf("[env.dev.vars]", toml).get("AGENT_CONFIRM_CLIENT_IDS")).toBe("smoke-cli-delegation");
  });

  it("no [env.trial*] block ever turns it on", () => {
    const on = sections(toml)
      .filter((s) => /^\[\[?env\.trial\b/.test(s.header))
      .filter((s) => s.vars.get(KEY) === "true")
      .map((s) => s.header);
    expect(on).toEqual([]);
  });
});

describe("delegationEnabled", () => {
  const LIST = "a@example.com";
  it('is on only for exactly "true"', () => {
    expect(delegationEnabled({ DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: LIST })).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "True", "1", "yes", " true"]) {
      expect(delegationEnabled({ DELEGATION_ENABLED: v, MEMBERSHIP_ALLOWLIST: LIST })).toBe(false);
    }
  });

  // Security fix 1: without an allow-list, bootstrap would mint memberships
  // (a bootstrapped principal's active users row passes isMember), so the
  // whole feature fails closed.
  it("is off without a non-empty MEMBERSHIP_ALLOWLIST, even with the flag on", () => {
    for (const list of [undefined, "", " ", ",", " , "]) {
      expect(delegationEnabled({ DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: list })).toBe(false);
    }
    expect(delegationEnabled({ DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: "*@example.org" })).toBe(true);
  });
});

// Card T5 (plan §4.11): the poll-mode cadence is a wrangler var per vars
// block, so an env can be tuned without a cron edit. Every block states it
// and it parses to a real cadence (never "0", poll mode off, by default).
describe("DELEGATION_POLL_MINUTES per deployment", () => {
  const toml = wranglerToml();
  it("every vars block states it, as a cadence of at least the 5-minute trigger", () => {
    const blocks = sections(toml).filter((s) => /^\[(env\.[a-z0-9_-]+\.)?vars\]$/.test(s.header));
    expect(blocks.length).toBeGreaterThan(0);
    for (const s of blocks) {
      const raw = s.vars.get("DELEGATION_POLL_MINUTES");
      expect({ header: s.header, raw }).toEqual({ header: s.header, raw: expect.stringMatching(/^\d+$/) });
      expect(delegationPollMinutes({ DELEGATION_POLL_MINUTES: raw })).toBeGreaterThanOrEqual(5);
    }
  });
});
