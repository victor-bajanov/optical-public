import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  GROUP_PLACEMENT_KEY,
  parseGroupPlacementMemo,
  memoNamesMove,
  memoIsUnresolvedClash,
  memoDecidedOtherwise,
  stampGroupPlacementStmt,
  clearGroupPlacementStmt,
  markGroupPlacementCommittedStmt,
  parseGroupPlacementFacts,
  sameJsonValue,
  participantTag,
  participantTagger,
  type GroupPlacementMemo,
} from "../../src/group-moves/memo";
import { PARTICIPANT_TAG_HEX_CHARS } from "../../src/group-moves/config";

const MEMO: GroupPlacementMemo = {
  at: "2026-11-20T01:00:00.000Z",
  kind: "fit",
  from: "2026-11-24T23:00:00.000Z",
  to: "2026-11-25T00:00:00.000Z",
  fingerprint: "abc123",
  certified: true,
  attendees: 3,
  optical: 2,
};

describe("parseGroupPlacementMemo", () => {
  it("accepts a well-formed memo, with or without committed_at", () => {
    expect(parseGroupPlacementMemo(MEMO)).toEqual(MEMO);
    const committed = { ...MEMO, committed_at: "2026-11-20T02:00:00.000Z" };
    expect(parseGroupPlacementMemo(committed)).toEqual(committed);
  });

  it("keeps a well-formed recheck snapshot and warned_fingerprint", () => {
    const m = {
      ...MEMO,
      warned_fingerprint: "w1",
      recheck: [
        { p: "tag-a", busy: [["2026-11-25T00:00:00.000Z", "2026-11-25T00:30:00.000Z"]] },
        { p: "tag-b", busy: [] },
      ],
    };
    expect(parseGroupPlacementMemo(m)).toEqual(m);
  });

  it.each([
    ["not an array", { p: "x" }],
    ["an entry without p", [{ busy: [] }]],
    ["a busy that is not a pair", [{ p: "t", busy: [["2026-11-25T00:00:00Z"]] }]],
    ["an unparseable busy instant", [{ p: "t", busy: [["soon", "2026-11-25T00:00:00Z"]] }]],
    ["a busy that is not an array", [{ p: "t", busy: "all day" }]],
  ])("drops a malformed recheck (%s) and keeps the memo", (_label, recheck) => {
    const parsed = parseGroupPlacementMemo({ ...MEMO, recheck });
    expect(parsed).toEqual(MEMO);
    expect(parsed).not.toHaveProperty("recheck");
  });

  it("keeps the displaced kind and an unknown extra key does not reject it", () => {
    const m = { ...MEMO, kind: "displaced", warned_fingerprint: "zzz" };
    expect(parseGroupPlacementMemo(m)?.kind).toBe("displaced");
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["a string", "memo"],
    ["an array", [MEMO]],
    ["an unknown kind", { ...MEMO, kind: "hold" }],
    ["an unparseable to", { ...MEMO, to: "next tuesday" }],
    ["a missing from", { ...MEMO, from: undefined }],
    ["an unparseable at", { ...MEMO, at: 7 }],
    ["a non-string fingerprint", { ...MEMO, fingerprint: 5 }],
    ["a non-boolean certified", { ...MEMO, certified: "yes" }],
    ["a non-finite attendees", { ...MEMO, attendees: "5" }],
    ["a non-finite optical", { ...MEMO, optical: null }],
    ["an unparseable committed_at", { ...MEMO, committed_at: "soon" }],
    ["a non-string warned_fingerprint", { ...MEMO, warned_fingerprint: 3 }],
  ])("rejects %s", (_label, value) => {
    expect(parseGroupPlacementMemo(value)).toBeNull();
  });
});

describe("parseGroupPlacementFacts", () => {
  it("reads the facts off a full memo or a facts-only one", () => {
    expect(parseGroupPlacementFacts({ ...MEMO, committed_at: "2026-11-21T00:00:00.000Z", warned_fingerprint: "w" }))
      .toEqual({ committed_at: "2026-11-21T00:00:00.000Z", warned_fingerprint: "w" });
    expect(parseGroupPlacementFacts({ committed_at: "2026-11-21T00:00:00.000Z" })).toEqual({ committed_at: "2026-11-21T00:00:00.000Z" });
  });

  it("ignores malformed facts and non-objects", () => {
    expect(parseGroupPlacementFacts({ committed_at: "soon", warned_fingerprint: 1 })).toEqual({});
    expect(parseGroupPlacementFacts(undefined)).toEqual({});
    expect(parseGroupPlacementFacts("x")).toEqual({});
  });
});

describe("sameJsonValue", () => {
  it("is deep equality of JSON values, ignoring object key order", () => {
    expect(sameJsonValue({ a: 1, b: [1, { c: "x" }] }, { b: [1, { c: "x" }], a: 1 })).toBe(true);
    expect(sameJsonValue(MEMO, { ...MEMO })).toBe(true);
  });

  it.each([
    [{ a: 1 }, { a: 1, b: undefined as unknown }],
    [{ a: 1 }, { a: 1, b: null }],
    [[1, 0], [0, 1]],
    [{ a: [1] }, { a: { 0: 1 } }],
    [null, {}],
    ["1", 1],
    [MEMO, { ...MEMO, to: MEMO.from }],
  ])("tells %j from %j", (a, b) => {
    expect(sameJsonValue(a, b)).toBe(false);
  });
});

describe("participantTag", () => {
  it("is a keyed hex tag of the normalised address, never the address", async () => {
    const t = await participantTag(env, "Alice@X.com ");
    expect(t).toMatch(new RegExp(`^[0-9a-f]{${PARTICIPANT_TAG_HEX_CHARS}}$`));
    expect(t).toBe(await participantTag(env, "alice@x.com"));
    expect(t).not.toBe(await participantTag(env, "bob@x.com"));
    expect(t).not.toContain("alice");
  });

  it("participantTagger binds the env", async () => {
    expect(await participantTagger(env)("alice@x.com")).toBe(await participantTag(env, "alice@x.com"));
  });
});

describe("memoNamesMove", () => {
  it("names the move to its `to`, compared as an instant", () => {
    expect(memoNamesMove(MEMO, "2026-11-25T00:00:00Z")).toBe(true);
  });

  it("does not name a move to another slot", () => {
    expect(memoNamesMove(MEMO, "2026-11-25T01:00:00.000Z")).toBe(false);
  });

  it("decides on `to` alone: a meeting moved since the decision still counts", () => {
    // The live start no longer equals `from`; the move to `to` is still the
    // group decision and is re-checked.
    expect(memoNamesMove(MEMO, MEMO.to)).toBe(true);
  });

  it("a hold (to == from) never names a move", () => {
    const hold = { ...MEMO, to: MEMO.from };
    expect(memoNamesMove(hold, MEMO.from)).toBe(false);
  });
});

describe("memoIsUnresolvedClash", () => {
  const clash: GroupPlacementMemo = { ...MEMO, kind: "displaced", to: MEMO.from };

  it("is a displaced decision with no slot (to == from)", () => {
    expect(memoIsUnresolvedClash(clash)).toBe(true);
    expect(memoIsUnresolvedClash({ ...clash, to: "2026-11-24T23:00:00Z" })).toBe(true);
  });

  it("is not a fit hold, nor a displaced move", () => {
    expect(memoIsUnresolvedClash({ ...MEMO, to: MEMO.from })).toBe(false);
    expect(memoIsUnresolvedClash({ ...MEMO, kind: "displaced" })).toBe(false);
  });

  it("never names a move", () => {
    expect(memoNamesMove(clash, clash.from)).toBe(false);
  });
});

describe("memoDecidedOtherwise", () => {
  const ELSEWHERE = "2026-11-25T05:00:00.000Z";

  it("a memo about the live slot that chose another slot says so", () => {
    expect(memoDecidedOtherwise(MEMO, MEMO.from, ELSEWHERE)).toBe(true);
  });

  it("a hold at the live slot says so of any move", () => {
    expect(memoDecidedOtherwise({ ...MEMO, to: MEMO.from }, MEMO.from, ELSEWHERE)).toBe(true);
  });

  it("the move the memo names is not otherwise", () => {
    expect(memoDecidedOtherwise(MEMO, MEMO.from, "2026-11-25T00:00:00Z")).toBe(false);
  });

  it("a memo about an earlier slot decides nothing about this one", () => {
    expect(memoDecidedOtherwise(MEMO, "2026-11-23T23:00:00.000Z", ELSEWHERE)).toBe(false);
  });

  it("an unresolved clash decides no slot", () => {
    expect(memoDecidedOtherwise({ ...MEMO, kind: "displaced", to: MEMO.from }, MEMO.from, ELSEWHERE)).toBe(false);
  });
});

describe("memo statements", () => {
  const OWNER = "me@x.com";
  const BODY = { id: "t1", title: "Sync", source: { kind: "meeting", external_id: "e1" } };

  async function seed(body: Record<string, unknown>, owner = OWNER) {
    await env.DB.prepare(
      "INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    ).bind("t1", owner, JSON.stringify(body), "pending", "2026-05-18T00:00:00Z", "2026-05-18T00:00:00Z").run();
  }
  async function row() {
    const r = await env.DB.prepare("SELECT body, updated_at FROM tasks WHERE id = 't1'").first<{ body: string; updated_at: string }>();
    return { body: JSON.parse(r!.body) as Record<string, unknown>, updated_at: r!.updated_at };
  }

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM tasks").run();
  });

  it("stamp writes only $.group_placement and leaves updated_at alone", async () => {
    await seed(BODY);
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO).run();
    const r = await row();
    expect(r.body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
    expect(r.body.title).toBe("Sync");
    expect(r.updated_at).toBe("2026-05-18T00:00:00Z");
  });

  it("stamp keeps the stored facts the new memo doesn't set, with no null keys", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: { ...MEMO, committed_at: "2026-11-19T00:00:00.000Z", warned_fingerprint: "w0" } });
    const next = { ...MEMO, at: "2026-11-21T00:00:00.000Z", to: "2026-11-25T03:00:00.000Z" };
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", next).run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual({ ...next, committed_at: "2026-11-19T00:00:00.000Z", warned_fingerprint: "w0" });
  });

  it("stamp over a memo without facts adds no null keys", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: MEMO });
    const next = { ...MEMO, at: "2026-11-21T00:00:00.000Z" };
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", next).run();
    const stored = (await row()).body[GROUP_PLACEMENT_KEY] as Record<string, unknown>;
    expect(stored).toEqual(next);
    expect(Object.keys(stored)).not.toContain("committed_at");
    expect(Object.keys(stored)).not.toContain("warned_fingerprint");
  });

  // G13 review: only commit (committed_at) and the clash-notice claim/release
  // (warned_fingerprint) write facts; a stamp never does, so a restamp can't
  // reset the cool-down or re-arm a clash mail.
  it("stamp never writes a fact: the stored ones win over the new memo's", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: { ...MEMO, warned_fingerprint: "w0", committed_at: "2026-11-19T00:00:00.000Z" } });
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", { ...MEMO, warned_fingerprint: "w1", committed_at: "2026-11-22T00:00:00.000Z" }).run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual({ ...MEMO, warned_fingerprint: "w0", committed_at: "2026-11-19T00:00:00.000Z" });
  });

  it("stamp drops the new memo's facts when none are stored", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: MEMO });
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", { ...MEMO, warned_fingerprint: "w1", committed_at: "2026-11-22T00:00:00.000Z" }).run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
  });

  it("a hold stamped over a move doesn't inherit the move's recheck", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: { ...MEMO, recheck: [{ p: "t", busy: [] }] } });
    const hold = { ...MEMO, at: "2026-11-21T00:00:00.000Z", to: MEMO.from };
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", hold).run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(hold);
  });

  it("stamp is owner-scoped", async () => {
    await seed(BODY, "other@x.com");
    await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO).run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toBeUndefined();
  });

  it("clear keeps the facts and drops the decision", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: { ...MEMO, committed_at: "2026-11-19T00:00:00.000Z", warned_fingerprint: "w0", recheck: [] } });
    expect((await clearGroupPlacementStmt(env.DB, OWNER, "t1", MEMO).run()).meta.changes).toBe(1);
    const r = await row();
    expect(r.body[GROUP_PLACEMENT_KEY]).toEqual({ committed_at: "2026-11-19T00:00:00.000Z", warned_fingerprint: "w0" });
    expect(r.updated_at).toBe("2026-05-18T00:00:00Z");
  });

  it("clear with no facts removes the memo it was given, nothing else, updated_at untouched", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: MEMO });
    const res = await clearGroupPlacementStmt(env.DB, OWNER, "t1", MEMO).run();
    expect(res.meta.changes).toBe(1);
    const r = await row();
    expect(r.body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
    expect(r.body.title).toBe("Sync");
    expect(r.updated_at).toBe("2026-05-18T00:00:00Z");
  });

  it("clear leaves a memo a concurrent resolve restamped since (CAS on the memo read)", async () => {
    const fresh = { ...MEMO, at: "2026-11-20T03:00:00.000Z", to: "2026-11-25T02:00:00.000Z" };
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: fresh });
    const res = await clearGroupPlacementStmt(env.DB, OWNER, "t1", MEMO).run();
    expect(res.meta.changes).toBe(0);
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(fresh);
  });

  it("committed stamps committed_at on the stored memo, keeping the rest", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: { ...MEMO, warned_fingerprint: "w1" } });
    const res = await markGroupPlacementCommittedStmt(env.DB, OWNER, "t1", "2026-11-21T00:00:00.000Z").run();
    expect(res.meta.changes).toBe(1);
    const r = await row();
    expect(r.body[GROUP_PLACEMENT_KEY]).toEqual({ ...MEMO, warned_fingerprint: "w1", committed_at: "2026-11-21T00:00:00.000Z" });
    expect(r.updated_at).toBe("2026-05-18T00:00:00Z");
  });

  it("committed stamps a memo a concurrent resolve restamped since (the move did land)", async () => {
    const fresh = { ...MEMO, at: "2026-11-20T03:00:00.000Z", fingerprint: "def" };
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: fresh });
    expect((await markGroupPlacementCommittedStmt(env.DB, OWNER, "t1", "2026-11-21T00:00:00.000Z").run()).meta.changes).toBe(1);
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual({ ...fresh, committed_at: "2026-11-21T00:00:00.000Z" });
  });

  it("committed with no stored memo records the fact alone", async () => {
    await seed(BODY);
    await markGroupPlacementCommittedStmt(env.DB, OWNER, "t1", "2026-11-21T00:00:00.000Z").run();
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual({ committed_at: "2026-11-21T00:00:00.000Z" });
  });

  it("committed is owner-scoped", async () => {
    await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: MEMO }, "other@x.com");
    expect((await markGroupPlacementCommittedStmt(env.DB, OWNER, "t1", "2026-11-21T00:00:00.000Z").run()).meta.changes).toBe(0);
    expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
  });

  describe("gated on the plan the decision belongs to", () => {
    const PLAN = "plan-hash-1";
    async function plan(subject = OWNER, hash = PLAN) {
      await env.DB.prepare(
        "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, subject) VALUES (?,?,?,?,?)",
      ).bind(hash, "{}", "2026-05-18T00:00:00Z", "2026-05-21T00:00:00Z", subject).run();
    }

    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM proposed_plans").run();
    });

    it("a gated stamp lands while the owner's plan is stored", async () => {
      await seed(BODY);
      await plan();
      expect((await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(1);
      expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
    });

    it("a gated stamp writes nothing once the plan is gone (superseded), or is someone else's, or another plan", async () => {
      await seed(BODY);
      expect((await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(0);
      await plan("other@x.com");
      expect((await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(0);
      await plan(OWNER, "plan-hash-2");
      expect((await stampGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(0);
      expect((await row()).body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
    });

    it("a gated clear follows the same rule, and is still compare-and-set", async () => {
      await seed({ ...BODY, [GROUP_PLACEMENT_KEY]: MEMO });
      expect((await clearGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(0);
      await plan();
      const other = { ...MEMO, at: "2026-11-20T03:00:00.000Z" };
      expect((await clearGroupPlacementStmt(env.DB, OWNER, "t1", other, { planHash: PLAN }).run()).meta.changes).toBe(0);
      expect((await row()).body[GROUP_PLACEMENT_KEY]).toEqual(MEMO);
      expect((await clearGroupPlacementStmt(env.DB, OWNER, "t1", MEMO, { planHash: PLAN }).run()).meta.changes).toBe(1);
      expect((await row()).body).not.toHaveProperty(GROUP_PLACEMENT_KEY);
    });
  });
});
