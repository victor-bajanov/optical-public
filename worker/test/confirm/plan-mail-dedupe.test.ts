// Fix list 3 (card T7): dedupe is per confirmer. A generic pending action
// dedupes per (owner, op, payload, actor); a plan's accept-email marker mailed
// to someone other than the owner carries `to` in its payload, so the owner's
// own copy and the delegate's are separate, while a delegate's replanNow
// (mailed to the owner) still dedupes onto the owner's.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { sendPlanAcceptEmailOnce } from "../../src/confirm/plan-mail";
import { reservePendingAction, PLAN_COMMIT_MAIL_OP } from "../../src/db/pending-actions";
import type { Env } from "../../src/env";

const P = "exec@org.test";
const D = "asst@org.test";
const HASH = "h-dedupe";

beforeEach(async () => {
  for (const t of ["pending_actions", "identity_tokens", "proposed_plans"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare(
    "INSERT INTO proposed_plans (plan_hash, body, created_at, expires_at, committed_at, subject, window_start, window_end) VALUES (?,?,?,?,NULL,?,?,?)",
  ).bind(HASH, "{}", "2026-05-18T00:00:00Z", "2099-01-01T00:00:00Z", P, "2026-05-18T00:00:00Z", "2026-05-25T00:00:00Z").run();
});

function send(args: { actor?: string; mailTo?: "owner" | "actor" }, sent: string[]) {
  return sendPlanAcceptEmailOnce(env as Env, {
    owner: P, ...args, planHash: HASH, expiresAt: "2099-01-01T00:00:00.000Z", logOp: "test",
    viaProvider: async (to) => { sent.push(to); },
    viaSystem: { subject: "s", text: "t" },
  });
}

describe("plan accept-email markers", () => {
  it("D's gated commit (mailed to D) then P's replanNow: both mailed, two markers, D's names its recipient", async () => {
    const sent: string[] = [];
    expect((await send({ actor: D, mailTo: "actor" }, sent)).kind).toBe("sent");
    expect((await send({}, sent)).kind).toBe("sent");
    expect(sent).toEqual([D, P]);
    const rows = await env.DB.prepare("SELECT payload, actor_subject FROM pending_actions WHERE op = ? ORDER BY actor_subject")
      .bind(PLAN_COMMIT_MAIL_OP).all<{ payload: string; actor_subject: string | null }>();
    expect(rows.results.map((r) => [JSON.parse(r.payload), r.actor_subject])).toEqual([
      [{ plan_hash: HASH }, null],
      [{ plan_hash: HASH, to: D }, D],
    ]);
  });

  it("P's replanNow then D's replanNow (mailed to P): deduped", async () => {
    const sent: string[] = [];
    expect((await send({}, sent)).kind).toBe("sent");
    expect((await send({ actor: D }, sent)).kind).toBe("duplicate");
    expect(sent).toEqual([P]);
  });

  it("a repeat of D's gated commit is deduped onto D's own marker", async () => {
    const sent: string[] = [];
    await send({ actor: D, mailTo: "actor" }, sent);
    expect((await send({ actor: D, mailTo: "actor" }, sent)).kind).toBe("duplicate");
    expect(sent).toEqual([D]);
  });
});

describe("generic pending actions dedupe per confirmer", () => {
  const row = (id: string, actor: string | null) => ({
    id, owner_subject: P, op: "test.op", payload: '{"n":1}', summary: "{}",
    created_at: new Date().toISOString(), expires_at: "2099-01-01T00:00:00.000Z", actor_subject: actor,
  });

  it("P's own and D's act-as request for the same op and payload are separate rows; each repeats onto its own", async () => {
    const now = new Date();
    expect((await reservePendingAction(env.DB, row("a", null), now)).kind).toBe("created");
    expect((await reservePendingAction(env.DB, row("b", D), now)).kind).toBe("created");
    const again = await reservePendingAction(env.DB, row("c", D), now);
    expect(again).toMatchObject({ kind: "existing", row: { id: "b" } });
    const self = await reservePendingAction(env.DB, row("d", null), now);
    expect(self).toMatchObject({ kind: "existing", row: { id: "a" } });
  });
});
