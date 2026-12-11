import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import calendarSyncCredentialSql from "../migrations/0049_calendar_sync_credential_subject.sql?raw";
import pendingActionsActorSql from "../migrations/0050_pending_actions_actor_subject.sql?raw";
import delegationIndexesSql from "../migrations/0052_delegation_indexes.sql?raw";

// Delegated access (plan 2026-11-01 §4.1, §4.11): 0048 adds the delegations
// mirror of the provider's calendar sharing; 0049 records who armed a push
// channel (calendar_sync.credential_subject, NULL = the owner); 0050 records
// who asked for a gated op (pending_actions.actor_subject, NULL = the owner).

type Col = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

async function columns(table: string): Promise<Col[]> {
  const rs = await env.DB.prepare(`PRAGMA table_info(${table})`).all<Col>();
  return rs.results;
}

async function indexColumns(index: string): Promise<string[]> {
  const rs = await env.DB.prepare(`PRAGMA index_info(${index})`).all<{ seqno: number; name: string }>();
  return rs.results.sort((a, b) => a.seqno - b.seqno).map((r) => r.name);
}

// Re-applies a single-statement ADD COLUMN migration over a table holding a row
// written before it (the column is dropped first, so the row is pre-migration),
// and reads that row's new column back.
async function legacyRowAfterMigration(
  table: string, column: string, insertSql: string, migrationSql: string, selectSql: string,
): Promise<unknown> {
  await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run();
  expect((await columns(table)).map((c) => c.name)).not.toContain(column);
  await env.DB.prepare(insertSql).run();
  await env.DB.prepare(migrationSql).run();
  return env.DB.prepare(selectSql).first();
}

describe("0048 delegations", () => {
  it("creates the table with the plan's columns, NOT NULL set and composite primary key", async () => {
    const cols = await columns("delegations");
    const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
    expect(cols.map((c) => c.name)).toEqual([
      "owner_subject", "delegate_subject", "provider", "calendar_target", "status",
      "access_role", "mail_route", "principal_anchor", "verified_at", "created_at", "lost_at",
    ]);
    for (const c of cols) expect(c.type, c.name).toBe("TEXT");
    for (const n of ["owner_subject", "delegate_subject", "provider", "calendar_target", "status", "created_at"]) {
      expect(byName[n]!.notnull, n).toBe(1);
    }
    for (const n of ["access_role", "mail_route", "principal_anchor", "verified_at", "lost_at"]) {
      expect(byName[n]!.notnull, n).toBe(0);
      expect(byName[n]!.dflt_value, n).toBeNull();
    }
    expect(byName.owner_subject!.pk).toBe(1);
    expect(byName.delegate_subject!.pk).toBe(2);
  });

  it("indexes delegate lookups and per-owner status lookups", async () => {
    expect(await indexColumns("delegations_delegate")).toEqual(["delegate_subject", "status"]);
    expect(await indexColumns("delegations_owner_status")).toEqual(["owner_subject", "status"]);
  });

  it("refuses a second row for the same (owner, delegate) pair", async () => {
    await env.DB.prepare("DELETE FROM delegations").run();
    const ins = "INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, created_at) VALUES ('p@org','d@org','google','p@org','active','2026-11-01T00:00:00Z')";
    await env.DB.prepare(ins).run();
    await expect(env.DB.prepare(ins).run()).rejects.toThrow(/UNIQUE|PRIMARY KEY/);
  });
});

describe("0049 calendar_sync.credential_subject", () => {
  it("adds a nullable TEXT column with no default", async () => {
    expect((await columns("calendar_sync")).find((c) => c.name === "credential_subject"))
      .toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
  });

  it("an existing row reads back NULL (the owner armed it)", async () => {
    const row = await legacyRowAfterMigration(
      "calendar_sync",
      "credential_subject",
      "INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token) VALUES ('o@org','primary','ch-legacy','tok')",
      calendarSyncCredentialSql,
      "SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = 'o@org'",
    );
    expect(row).toEqual({ channel_id: "ch-legacy", credential_subject: null });
  });
});

describe("0050 pending_actions.actor_subject", () => {
  it("adds a nullable TEXT column with no default", async () => {
    expect((await columns("pending_actions")).find((c) => c.name === "actor_subject"))
      .toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
  });

  it("an existing row reads back NULL (the owner asked)", async () => {
    // 0052 indexes the column; the pre-0050 table had no such index.
    await env.DB.prepare("DROP INDEX IF EXISTS pending_actions_actor_expires").run();
    const row = await legacyRowAfterMigration(
      "pending_actions",
      "actor_subject",
      "INSERT INTO pending_actions (id, owner_subject, op, payload, summary, created_at, expires_at, consumed_at) VALUES ('legacy','o@org','op','{}','{}','2026-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z',NULL)",
      pendingActionsActorSql,
      "SELECT id, actor_subject FROM pending_actions WHERE id = 'legacy'",
    );
    expect(row).toEqual({ id: "legacy", actor_subject: null });
    for (const stmt of delegationIndexesSql.replace(/--.*$/gm, "").split(";").map((q) => q.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  });
});
