import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";

// Delegated access, decision 37 (card T13): 0051 adds
// calendar_feed_tokens.actor_subject, the delegate who issued the feed's
// current secret under act-as. NULL = the owner (every row before 0051).
describe("0051 calendar_feed_tokens.actor_subject migration", () => {
  it("adds a nullable TEXT column with no default", async () => {
    const cols = await env.DB.prepare("PRAGMA table_info(calendar_feed_tokens)")
      .all<{ name: string; type: string; notnull: number; dflt_value: unknown }>();
    expect(cols.results.find((c) => c.name === "actor_subject")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
  });

  it("existing-style inserts leave it NULL", async () => {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    await env.DB.prepare(
      "INSERT INTO calendar_feed_tokens (id, owner_subject, token_hash, label, reveal_rules, created_at) VALUES ('f1','o','h','l','[]','2026-01-01T00:00:00Z')",
    ).run();
    const r = await env.DB.prepare("SELECT actor_subject FROM calendar_feed_tokens WHERE id = 'f1'").first<{ actor_subject: string | null }>();
    expect(r).toEqual({ actor_subject: null });
  });
});
