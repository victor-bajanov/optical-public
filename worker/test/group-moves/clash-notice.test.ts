// Card G13 (G-D18): the unresolved-clash notice is mailed once per clash. The
// memo's `warned_fingerprint` fact records the clash last mailed; a sender
// claims a clash (compare-and-set on the value it read) before mailing it and
// releases the claim when the mail didn't go, so a concurrent resolve can't
// mail the same clash twice and a failed send is retried by the next one.
// Every write touches `$.group_placement.warned_fingerprint` alone and leaves
// `updated_at` alone.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { claimClashWarningStmt, releaseClashWarningStmt, type GroupPlacementMemo } from "../../src/group-moves/memo";
import { claimClashNotices, releaseClashNotices, sendHoldingClaims } from "../../src/group-moves/clash-notice";

const OWNER = "owner@example.com";
const UPDATED = "2026-11-01T00:00:00.000Z";
const MEMO: GroupPlacementMemo = {
  at: "2026-11-20T01:00:00.000Z",
  kind: "displaced",
  from: "2026-11-24T23:00:00.000Z",
  to: "2026-11-24T23:00:00.000Z",
  fingerprint: "decision-fp",
  certified: true,
  attendees: 3,
  optical: 2,
  committed_at: "2026-11-19T00:00:00.000Z",
};

async function seed(id: string, groupPlacement?: unknown, owner = OWNER): Promise<void> {
  const body = { id, title: `Meeting ${id}`, source: { kind: "meeting", external_id: `evt-${id}` }, ...(groupPlacement !== undefined ? { group_placement: groupPlacement } : {}) };
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
    .bind(id, owner, JSON.stringify(body), UPDATED, UPDATED).run();
}

async function row(id: string, owner = OWNER): Promise<{ body: Record<string, unknown>; updated_at: string }> {
  const r = await env.DB.prepare("SELECT body, updated_at FROM tasks WHERE id = ? AND owner_subject = ?").bind(id, owner)
    .first<{ body: string; updated_at: string }>();
  return { body: JSON.parse(r!.body), updated_at: r!.updated_at };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM tasks").run();
});

describe("claimClashWarningStmt / releaseClashWarningStmt (memo.ts)", () => {
  it("a claim on a row with no memo records the fact alone; updated_at and the rest of the body are untouched", async () => {
    await seed("m1");
    const r = await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", null).run();
    expect(r.meta.changes).toBe(1);
    const { body, updated_at } = await row("m1");
    expect(body.group_placement).toEqual({ warned_fingerprint: "fp1" });
    expect(body.title).toBe("Meeting m1");
    expect(updated_at).toBe(UPDATED);
  });

  it("a claim on a full memo keeps the decision and committed_at", async () => {
    await seed("m1", MEMO);
    await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", null).run();
    expect((await row("m1")).body.group_placement).toEqual({ ...MEMO, warned_fingerprint: "fp1" });
  });

  it("is compare-and-set on the value read: a stale claim changes nothing", async () => {
    await seed("m1", { ...MEMO, warned_fingerprint: "fp0" });
    expect((await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", "fp0").run()).meta.changes).toBe(1);
    // A concurrent sender that also read fp0 loses.
    expect((await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", "fp0").run()).meta.changes).toBe(0);
    expect((await claimClashWarningStmt(env.DB, OWNER, "m1", "fp2", null).run()).meta.changes).toBe(0);
    expect(((await row("m1")).body.group_placement as GroupPlacementMemo).warned_fingerprint).toBe("fp1");
  });

  it("is owner-scoped", async () => {
    await seed("m1", undefined, "other@example.com");
    expect((await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", null).run()).meta.changes).toBe(0);
    expect((await row("m1", "other@example.com")).body).not.toHaveProperty("group_placement");
  });

  it("a release restores the previous fingerprint, only while the claim is still the stored one", async () => {
    await seed("m1", { ...MEMO, warned_fingerprint: "fp0" });
    await claimClashWarningStmt(env.DB, OWNER, "m1", "fp1", "fp0").run();
    expect((await releaseClashWarningStmt(env.DB, OWNER, "m1", "fp1", "fp0").run()).meta.changes).toBe(1);
    expect((await row("m1")).body.group_placement).toEqual({ ...MEMO, warned_fingerprint: "fp0" });
    // A newer claim since: the release leaves it.
    await claimClashWarningStmt(env.DB, OWNER, "m1", "fp2", "fp0").run();
    expect((await releaseClashWarningStmt(env.DB, OWNER, "m1", "fp1", "fp0").run()).meta.changes).toBe(0);
    expect(((await row("m1")).body.group_placement as GroupPlacementMemo).warned_fingerprint).toBe("fp2");
  });

  it("a release with no previous fingerprint removes the fact, and the key when no other field is left", async () => {
    await seed("m1", MEMO);
    await seed("m2");
    for (const id of ["m1", "m2"]) {
      await claimClashWarningStmt(env.DB, OWNER, id, "fp1", null).run();
      await releaseClashWarningStmt(env.DB, OWNER, id, "fp1", null).run();
    }
    expect((await row("m1")).body.group_placement).toEqual(MEMO);
    const m2 = await row("m2");
    expect(m2.body).not.toHaveProperty("group_placement");
    expect(m2.updated_at).toBe(UPDATED);
  });
});

describe("clash-notice helpers", () => {
  it("claimClashNotices claims only the clashes whose fingerprint differs from the stored one, on rows that exist", async () => {
    await seed("m1", { ...MEMO, warned_fingerprint: "fp1" });
    await seed("m2", { ...MEMO, warned_fingerprint: "old" });
    await seed("m3");
    const clashes = [
      { taskId: "m1", fingerprint: "fp1" },
      { taskId: "m2", fingerprint: "fp2" },
      { taskId: "m3", fingerprint: "fp3" },
      { taskId: "gone", fingerprint: "fp4" },
    ];
    expect(await claimClashNotices(env.DB, OWNER, clashes)).toEqual([
      { taskId: "m2", fingerprint: "fp2", previous: "old" },
      { taskId: "m3", fingerprint: "fp3", previous: null },
    ]);
    expect(await claimClashNotices(env.DB, OWNER, [])).toEqual([]);
  });

  it("claim then release round-trips; a claimed clash can't be claimed again", async () => {
    await seed("m1", { ...MEMO, warned_fingerprint: "old" });
    const claimed = await claimClashNotices(env.DB, OWNER, [{ taskId: "m1", fingerprint: "fp1" }]);
    expect(claimed).toEqual([{ taskId: "m1", fingerprint: "fp1", previous: "old" }]);
    expect(await claimClashNotices(env.DB, OWNER, [{ taskId: "m1", fingerprint: "fp1" }])).toEqual([]);
    await releaseClashNotices(env.DB, OWNER, claimed);
    expect(((await row("m1")).body.group_placement as GroupPlacementMemo).warned_fingerprint).toBe("old");
  });

  describe("sendHoldingClaims", () => {
    const claim = (id: string) => claimClashNotices(env.DB, OWNER, [{ taskId: id, fingerprint: "fp1" }]);

    it("a delivered send keeps the claim and returns the send's result", async () => {
      await seed("m1");
      expect(await sendHoldingClaims(env.DB, OWNER, await claim("m1"), async () => "sent", (r) => r === "sent")).toBe("sent");
      expect(((await row("m1")).body.group_placement as GroupPlacementMemo).warned_fingerprint).toBe("fp1");
    });

    it("an undelivered send releases it, so the next resolve mails the clash", async () => {
      await seed("m1");
      expect(await sendHoldingClaims(env.DB, OWNER, await claim("m1"), async () => "capped", (r) => r === "sent")).toBe("capped");
      expect((await row("m1")).body).not.toHaveProperty("group_placement");
    });

    it("a send that throws releases it and rethrows", async () => {
      await seed("m1", { ...MEMO, warned_fingerprint: "old" });
      const claimed = await claim("m1");
      await expect(sendHoldingClaims(env.DB, OWNER, claimed, async () => { throw new Error("smtp down"); }, () => true)).rejects.toThrow("smtp down");
      expect(((await row("m1")).body.group_placement as GroupPlacementMemo).warned_fingerprint).toBe("old");
    });

    it("holding nothing (an ordinary plan's mail) just sends", async () => {
      let sends = 0;
      expect(await sendHoldingClaims(env.DB, OWNER, [], async () => { sends++; return "r"; }, () => false)).toBe("r");
      expect(sends).toBe(1);
    });
  });
});
