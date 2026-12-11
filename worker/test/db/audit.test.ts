import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { countAuditSince, writeAudit } from "../../src/db/audit";

beforeEach(async () => { await env.DB.prepare("DELETE FROM audit_log").run(); });

describe("writeAudit", () => {
  it("inserts a row with a generated id and created_at", async () => {
    const now = "2026-01-02T03:04:05.000Z";
    await writeAudit(env.DB, { subject: "u@org", actor: "admin@org", action: "offboard", source: "admin" }, now);
    const row = await env.DB.prepare(
      "SELECT id, subject, actor, action, table_name, source, created_at FROM audit_log",
    ).first<Record<string, unknown>>();
    expect(row?.subject).toBe("u@org");
    expect(row?.actor).toBe("admin@org");
    expect(row?.action).toBe("offboard");
    expect(row?.source).toBe("admin");
    expect(row?.table_name).toBeNull();
    expect(typeof row?.id).toBe("string");
    expect((row?.id as string).length).toBeGreaterThan(0);
    expect(row?.created_at).toBe(now);
  });

  it("inserts a row with a non-null table_name and reads it back", async () => {
    const now = "2026-03-04T05:06:07.000Z";
    await writeAudit(
      env.DB,
      { subject: "s@org", actor: null, action: "deactivate", table_name: "users", source: "admin" },
      now,
    );
    const row = await env.DB.prepare(
      "SELECT table_name, created_at FROM audit_log",
    ).first<Record<string, unknown>>();
    expect(row?.table_name).toBe("users");
    expect(row?.created_at).toBe(now);
  });

  it("never throws even if the insert fails (audit must not break the caller)", async () => {
    const brokenDb = { prepare: () => { throw new Error("db down"); } } as unknown as D1Database;
    await expect(
      writeAudit(brokenDb, { action: "x", source: "cron" }),
    ).resolves.toBeUndefined();
  });
});

describe("countAuditSince", () => {
  const T0 = Date.parse("2026-11-07T10:00:00.000Z");
  const at = (ms: number) => new Date(ms).toISOString();

  async function row(subject: string | null, actor: string | null, action: string, ms: number) {
    await writeAudit(env.DB, { subject, actor, action, source: "api" }, at(ms));
  }

  it("counts rows for one subject and action at or after sinceMs (rolling window)", async () => {
    await row("fred@org", "req@org", "meeting_find_attendee_read", T0 - 3_600_001); // just outside
    await row("fred@org", "req@org", "meeting_find_attendee_read", T0 - 3_600_000); // boundary: in
    await row("fred@org", "other@org", "meeting_find_attendee_read", T0 - 10);
    await row("fred@org", "req@org", "meeting_find", T0 - 10); // other action
    await row("jane@org", "req@org", "meeting_find_attendee_read", T0 - 10); // other subject
    expect(await countAuditSince(env.DB, {
      subject: "fred@org", action: "meeting_find_attendee_read", sinceMs: T0 - 3_600_000,
    })).toBe(2);
  });

  it("counts rows for one actor across subjects", async () => {
    await row("fred@org", "req@org", "meeting_find_attendee_read", T0 - 10);
    await row("jane@org", "req@org", "meeting_find_attendee_read", T0 - 20);
    await row("jane@org", "someone@org", "meeting_find_attendee_read", T0 - 20);
    await row("req@org", "x@org", "meeting_find_attendee_read", T0 - 20); // req as subject, not actor
    await row("jane@org", "req@org", "meeting_find_attendee_read", T0 - 7_200_000); // too old
    expect(await countAuditSince(env.DB, {
      actor: "req@org", action: "meeting_find_attendee_read", sinceMs: T0 - 3_600_000,
    })).toBe(2);
  });

  it("is 0 when nothing matches", async () => {
    expect(await countAuditSince(env.DB, { subject: "nobody@org", action: "x", sinceMs: 0 })).toBe(0);
  });

  it("refuses a filter naming both or neither of subject and actor", async () => {
    await expect(countAuditSince(env.DB, { action: "x", sinceMs: 0 } as never)).rejects.toThrow();
    await expect(countAuditSince(env.DB, { subject: "a", actor: "b", action: "x", sinceMs: 0 } as never)).rejects.toThrow();
  });

  it("propagates a D1 failure (a limit must never read as zero on an outage)", async () => {
    const brokenDb = { prepare: () => { throw new Error("db down"); } } as unknown as D1Database;
    await expect(countAuditSince(brokenDb, { subject: "a", action: "x", sinceMs: 0 })).rejects.toThrow("db down");
  });
});
