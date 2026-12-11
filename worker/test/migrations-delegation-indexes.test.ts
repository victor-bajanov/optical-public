import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";

// Delegated access, simplify W2 item 4: 0052 indexes the two delegation reads
// that scanned their table. pending_actions caps and the offboard key on the
// actor (pending-actions.ts keyedOn); act-as matches a typed address against
// every grant's normalised login_email (delegations/act-as.ts FAST_SQL).

async function plan(sql: string, ...binds: unknown[]): Promise<string> {
  const rs = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return rs.results.map((r) => r.detail).join("\n");
}

async function indexColumns(index: string): Promise<string[]> {
  const rs = await env.DB.prepare(`PRAGMA index_xinfo(${index})`).all<{ seqno: number; name: string | null; key: number }>();
  return rs.results.filter((r) => r.key === 1).sort((a, b) => a.seqno - b.seqno).map((r) => r.name ?? "<expr>");
}

describe("0052 delegation indexes", () => {
  it("indexes pending_actions on (actor_subject, expires_at)", async () => {
    expect(await indexColumns("pending_actions_actor_expires")).toEqual(["actor_subject", "expires_at"]);
    expect(await plan("SELECT COUNT(*) FROM pending_actions WHERE actor_subject = ? AND expires_at > ?", "d@org", "2026-01-01"))
      .toContain("pending_actions_actor_expires");
  });

  it("indexes identity_tokens on lower(trim(login_email)), and act-as's match uses it", async () => {
    expect(await indexColumns("identity_tokens_login_email_norm")).toEqual(["<expr>"]);
    expect(await plan("SELECT COUNT(*) FROM identity_tokens c WHERE lower(trim(c.login_email)) = ?", "p@org"))
      .toContain("identity_tokens_login_email_norm");
  });
});
