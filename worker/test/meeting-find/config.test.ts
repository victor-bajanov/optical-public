// Meeting find deployment settings (plan internal design notes,
// "Privacy and abuse"). The two rolling-hour call limits parse like
// OUTBOUND_MAIL_DAILY_CAP: unset, blank or unparseable -> the default; "0" is
// a kill switch (attendee always limited, requester always refused), never
// "unlimited"; a negative value clamps up to 0; a fraction floors.
import { describe, expect, it, vi } from "vitest";
import {
  attendeeHourlyCalls,
  requesterHourlyCalls,
  DEFAULT_ATTENDEE_HOURLY_CALLS,
  DEFAULT_REQUESTER_HOURLY_CALLS,
} from "../../src/meeting-find/config";

describe("MEETING_FIND_ATTENDEE_HOURLY_CALLS", () => {
  it("defaults to 120", () => {
    expect(DEFAULT_ATTENDEE_HOURLY_CALLS).toBe(120);
    expect(attendeeHourlyCalls({})).toBe(120);
  });
  it.each([["", 120], ["  ", 120], ["abc", 120], ["NaN", 120], ["Infinity", 120]])(
    "%j -> the default", (raw, want) => {
      expect(attendeeHourlyCalls({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: raw })).toBe(want);
    },
  );
  it("\"0\" is 0 (every attendee limited), not unlimited", () => {
    expect(attendeeHourlyCalls({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "0" })).toBe(0);
  });
  it("a positive integer is taken as is; a fraction floors; a negative clamps to 0", () => {
    expect(attendeeHourlyCalls({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "7" })).toBe(7);
    expect(attendeeHourlyCalls({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "7.9" })).toBe(7);
    expect(attendeeHourlyCalls({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "-3" })).toBe(0);
  });
});

describe("MEETING_FIND_REQUESTER_HOURLY_CALLS", () => {
  it("defaults to 500", () => {
    expect(DEFAULT_REQUESTER_HOURLY_CALLS).toBe(500);
    expect(requesterHourlyCalls({})).toBe(500);
  });
  it.each([["", 500], ["x12", 500], ["Infinity", 500]])("%j -> the default", (raw, want) => {
    expect(requesterHourlyCalls({ MEETING_FIND_REQUESTER_HOURLY_CALLS: raw })).toBe(want);
  });
  it("\"0\" is 0 (a kill switch), not unlimited", () => {
    expect(requesterHourlyCalls({ MEETING_FIND_REQUESTER_HOURLY_CALLS: "0" })).toBe(0);
  });
  it("a positive integer is taken as is; a negative clamps to 0", () => {
    expect(requesterHourlyCalls({ MEETING_FIND_REQUESTER_HOURLY_CALLS: "42" })).toBe(42);
    expect(requesterHourlyCalls({ MEETING_FIND_REQUESTER_HOURLY_CALLS: "-1" })).toBe(0);
  });
  it("the two vars are independent", () => {
    const env = { MEETING_FIND_ATTENDEE_HOURLY_CALLS: "3", MEETING_FIND_REQUESTER_HOURLY_CALLS: "9" };
    expect(attendeeHourlyCalls(env)).toBe(3);
    expect(requesterHourlyCalls(env)).toBe(9);
  });
});

// Card M9: every Flag-section var except MEETING_FIND_FANOUT (M14) is read
// here, once, into the numbers the handler passes into PlacementRequest.
// Each parses like OUTBOUND_MAIL_DAILY_CAP: unset/blank/unparseable -> the
// default; a value below the floor clamps up to it.
import { env as testEnv } from "cloudflare:test";
import {
  readMeetingFindConfig,
  leafRunnerFor,
  leafLimitsFor,
  placementBudget,
  meetingFindFanout,
  MEETING_FIND_NODES_PER_PASS,
  MEETING_FIND_MAX_WINDOW_DAYS,
  MEETING_FIND_MAX_ATTENDEES,
  MEETING_FIND_DEFAULT_OPTIONS,
  MEETING_FIND_MAX_OPTIONS,
  MEETING_FIND_TOKEN_TTL_SECONDS as CONFIG_TTL,
} from "../../src/meeting-find/config";
import { MEETING_FIND_TOKEN_TTL_SECONDS } from "../../src/auth/capability";
import { normalisedSum } from "../../src/meeting-placement/policy";
import { inProcessLeafRunner, type PersonLeafRequest, type PersonPricing } from "../../src/meeting-placement/leaf-runner";
import { ZERO_COMPONENTS } from "../../src/meeting-placement/price";
import { preparedOf, problem, at } from "../meeting-placement/placement-fixtures";
import type { Env } from "../../src/env";

const cfg = (vars: Partial<Env>) => readMeetingFindConfig(vars as Env);

describe("readMeetingFindConfig: defaults", () => {
  it("every var unset -> the plan's defaults", () => {
    expect(cfg({})).toEqual({
      enabled: false,
      policy: normalisedSum,
      hourlyLimit: 20,
      attendeeHourlyCalls: 120,
      requesterHourlyCalls: 500,
      minNoticeMinutes: 60,
      shortlist: 8,
      budget: { wallMs: 20_000, nodesPerPass: 2000, perPassWallMs: 300 },
    });
  });
  it("the code constants", () => {
    expect(MEETING_FIND_NODES_PER_PASS).toBe(2000);
    expect(MEETING_FIND_MAX_WINDOW_DAYS).toBe(14);
    expect(MEETING_FIND_MAX_ATTENDEES).toBe(8);
    expect(MEETING_FIND_DEFAULT_OPTIONS).toBe(3);
    expect(MEETING_FIND_MAX_OPTIONS).toBe(5);
    expect(CONFIG_TTL).toBe(MEETING_FIND_TOKEN_TTL_SECONDS);
    expect(CONFIG_TTL).toBe(900);
  });
});

describe("MEETING_FIND_ENABLED", () => {
  it('is on only for exactly "true"', () => {
    expect(cfg({ MEETING_FIND_ENABLED: "true" }).enabled).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "True", "1", " true"]) {
      expect(cfg({ MEETING_FIND_ENABLED: v }).enabled).toBe(false);
    }
  });
});

describe("MEETING_FIND_COST_POLICY", () => {
  it("normalised_sum, unset and unknown all give the default policy", () => {
    expect(cfg({ MEETING_FIND_COST_POLICY: "normalised_sum" }).policy).toBe(normalisedSum);
    expect(cfg({ MEETING_FIND_COST_POLICY: "" }).policy).toBe(normalisedSum);
    expect(cfg({ MEETING_FIND_COST_POLICY: "minimax" }).policy).toBe(normalisedSum);
  });
});

describe("MEETING_FIND_HOURLY_LIMIT", () => {
  it.each([[undefined, 20], ["", 20], ["abc", 20], ["Infinity", 20], ["0", 0], ["7", 7], ["7.9", 7], ["-2", 0]])(
    "%j -> %j", (raw, want) => {
      expect(cfg({ MEETING_FIND_HOURLY_LIMIT: raw as string | undefined }).hourlyLimit).toBe(want);
    },
  );
});

describe("MEETING_FIND_MIN_NOTICE_MINUTES", () => {
  it.each([[undefined, 60], ["", 60], ["soon", 60], ["0", 0], ["15", 15], ["-30", 0]])("%j -> %j", (raw, want) => {
    expect(cfg({ MEETING_FIND_MIN_NOTICE_MINUTES: raw as string | undefined }).minNoticeMinutes).toBe(want);
  });
});

describe("MEETING_FIND_SHORTLIST", () => {
  it.each([[undefined, 8], ["", 8], ["lots", 8], ["12", 12], ["5", 5], ["4", 5], ["0", 5], ["-1", 5], ["6.5", 6]])(
    "%j -> %j (floor 5, the maxOptions max)", (raw, want) => {
      expect(cfg({ MEETING_FIND_SHORTLIST: raw as string | undefined }).shortlist).toBe(want);
    },
  );
});

describe("MEETING_FIND_WALL_BUDGET_S", () => {
  it.each([[undefined, 20_000], ["", 20_000], ["x", 20_000], ["30", 30_000], ["0.5", 500], ["0", 0], ["-1", 0]])(
    "%j -> wallMs %j", (raw, want) => {
      expect(cfg({ MEETING_FIND_WALL_BUDGET_S: raw as string | undefined }).budget.wallMs).toBe(want);
    },
  );
});

describe("MEETING_FIND_PASS_TIME_LIMIT_MS", () => {
  it.each([[undefined, 300], ["", 300], ["fast", 300], ["1000", 1000], ["0", 0], ["-5", 0], ["250.7", 250]])(
    "%j -> perPassWallMs %j", (raw, want) => {
      const b = cfg({ MEETING_FIND_PASS_TIME_LIMIT_MS: raw as string | undefined }).budget;
      expect(b.perPassWallMs).toBe(want);
      expect(b.nodesPerPass).toBe(2000);
    },
  );
});

describe("the M6 limits ride along", () => {
  it("attendee and requester hourly calls come from the same parsers", () => {
    const c = cfg({ MEETING_FIND_ATTENDEE_HOURLY_CALLS: "3", MEETING_FIND_REQUESTER_HOURLY_CALLS: "0" });
    expect(c.attendeeHourlyCalls).toBe(3);
    expect(c.requesterHourlyCalls).toBe(0);
  });
});

// Card M14: in-process unless MEETING_FIND_FANOUT is exactly "true", ENGINE_RPC
// is bound, and there are at least 2 Optical participants. Told apart by
// behaviour: the RPC runner calls the binding, the in-process one never does.
describe("leafRunnerFor (card M14)", () => {
  const leafFor = (subject: string, index: number) => ({
    person: { subject, index, limited: false },
    subject: { kind: "new" as const },
    window: { start: at("2026-05-20T13:00:00"), end: at("2026-05-20T15:00:00") },
    durationMinutes: 30,
    // One candidate: a leaf with none never goes over RPC.
    candidates: [{ start: at("2026-05-20T13:00:00"), estimate: 0, estimateDelta: { ...ZERO_COMPONENTS }, pins: [] }],
    sharedOwned: [],
    sharedAttended: [],
    frozenOwned: [],
    budget: { wallMs: 10_000, nodesPerPass: 2000, perPassWallMs: 10_000 },
    prepared: [preparedOf(problem())],
  });
  const leaves = [leafFor("fred@x.com", 0), leafFor("vera@x.com", 1)];
  const spyBinding = () => ({
    subsolve: vi.fn(),
    pricePerson: vi.fn(async (leaf: PersonLeafRequest): Promise<PersonPricing> => ({
      person: leaf.person,
      certified: true,
      limited: false,
      perCandidate: leaf.candidates.map((c) => ({ start: c.start, source: "estimate" as const, delta: c.estimateDelta, moved: 0, dropped: 0, landed: [] })),
      providerCalls: 0,
    })),
  });
  const envWith = (flag: string | undefined, binding: unknown) =>
    ({ ...testEnv, MEETING_FIND_FANOUT: flag, ENGINE_RPC: binding }) as unknown as Env;

  it("the flag off (unset, \"false\", anything but exactly \"true\"): in-process, the binding never called", async () => {
    for (const flag of [undefined, "", "false", "TRUE", " true", "1", "yes"]) {
      const b = spyBinding();
      const out = await leafRunnerFor(envWith(flag, b), 2)(leaves);
      expect(out.map((p) => p.person.subject), String(flag)).toEqual(["fred@x.com", "vera@x.com"]);
      expect(b.pricePerson, String(flag)).not.toHaveBeenCalled();
    }
  });

  it("ENGINE_RPC unbound: in-process", async () => {
    const out = await leafRunnerFor(envWith("true", undefined), 3)(leaves);
    expect(out).toEqual(await inProcessLeafRunner(testEnv as Env)(leaves));
  });

  it("one Optical participant: in-process", async () => {
    for (const n of [0, 1]) {
      const b = spyBinding();
      await leafRunnerFor(envWith("true", b), n)([leaves[0]!]);
      expect(b.pricePerson).not.toHaveBeenCalled();
    }
  });

  it("flag exactly \"true\", a binding and 2+ Optical participants: the RPC runner, one call per leaf", async () => {
    for (const n of [2, 9]) {
      const b = spyBinding();
      const out = await leafRunnerFor(envWith("true", b), n)(leaves);
      expect(b.pricePerson).toHaveBeenCalledTimes(2);
      expect(b.pricePerson.mock.calls.map((c) => c[0].person.subject)).toEqual(["fred@x.com", "vera@x.com"]);
      // No prepared problems on the wire.
      for (const c of b.pricePerson.mock.calls) expect("prepared" in c[0]).toBe(false);
      expect(out.map((p) => p.person.subject)).toEqual(["fred@x.com", "vera@x.com"]);
    }
  });

  it("meetingFindFanout parses exactly \"true\"", () => {
    expect(meetingFindFanout({ MEETING_FIND_FANOUT: "true" })).toBe(true);
    for (const v of [undefined, "", "false", "True", "true "]) expect(meetingFindFanout({ MEETING_FIND_FANOUT: v })).toBe(false);
  });
});

// Security F1: the RPC leaf's own limits, from this deployment's vars (never
// the wire): the find's budget, and the longest window a find may name.
describe("leafLimitsFor (security F1)", () => {
  const DAY_MS = 86_400_000;
  it("defaults: the find budget and a 14-day window", () => {
    expect(leafLimitsFor({} as Env)).toEqual({
      budget: { wallMs: 20_000, nodesPerPass: 2000, perPassWallMs: 300 },
      maxWindowMs: 14 * DAY_MS,
    });
    expect(leafLimitsFor({} as Env).maxWindowMs).toBe(MEETING_FIND_MAX_WINDOW_DAYS * DAY_MS);
  });
  it("overrides: the wall and per-pass vars carry through; the node cap is the code constant", () => {
    const vars = { MEETING_FIND_WALL_BUDGET_S: "5", MEETING_FIND_PASS_TIME_LIMIT_MS: "120" } as Partial<Env>;
    expect(leafLimitsFor(vars as Env).budget).toEqual({ wallMs: 5000, nodesPerPass: MEETING_FIND_NODES_PER_PASS, perPassWallMs: 120 });
    expect(leafLimitsFor(vars as Env).budget).toEqual(cfg(vars).budget);
    expect(placementBudget(vars as Env)).toEqual(cfg(vars).budget);
  });
  it("reads no policy: an unknown MEETING_FIND_COST_POLICY logs nothing on the leaf", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      leafLimitsFor({ MEETING_FIND_COST_POLICY: "minimax" } as Env);
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});
