import { env, applyD1Migrations } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { OWNER_SCOPED_TABLES, OWNER_SCOPING_COLUMNS } from "../../src/lifecycle/owner-scoped-tables";
import { offboardUser } from "../../src/lifecycle/offboard";
import { upsertUser } from "../../src/db/users";
// Vite ?raw import resolves to the file's string contents at build time, same
// pattern as test/setup.ts for every other migration. Applied locally here
// (rather than in the shared setup file, which is outside this correction's
// file fence) so this guard scans the polls tables migration 0032 adds.
import meetingPollSql from "../../migrations/0032_meeting_poll.sql?raw";

beforeAll(async () => {
  await applyD1Migrations(env.DB, [{ name: "0032_meeting_poll.sql", queries: [meetingPollSql] }]);
});

// Internal/system tables that are never user-scoped even if a column name collides.
const SYSTEM_TABLE_PREFIXES = ["sqlite_", "_cf_", "d1_"];

async function userTablesInSchema(): Promise<string[]> {
  const rs = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
  return (rs.results ?? [])
    .map((r) => r.name)
    .filter((n) => !SYSTEM_TABLE_PREFIXES.some((p) => n.startsWith(p)));
}

async function columnsOf(table: string): Promise<string[]> {
  const rs = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return (rs.results ?? []).map((r) => r.name);
}

describe("owner-scoped table registry guard", () => {
  it("registers every table in the live schema that has an owner-scoping column", async () => {
    const registered = new Set(OWNER_SCOPED_TABLES.map((t) => t.table));
    const missing: string[] = [];

    for (const table of await userTablesInSchema()) {
      const cols = await columnsOf(table);
      const isOwnerScoped = OWNER_SCOPING_COLUMNS.some((c) => cols.includes(c));
      if (isOwnerScoped && !registered.has(table)) missing.push(table);
    }

    expect(missing, `owner-scoped tables missing from OWNER_SCOPED_TABLES: ${missing.join(", ")}`).toEqual([]);
  });

  it("treats `owner` as an owner-scoping column, so future owner columns are caught", () => {
    expect(OWNER_SCOPING_COLUMNS).toContain("owner");
  });

  it("registers solver_calls.owner for deletion on offboard (O3)", () => {
    const entry = OWNER_SCOPED_TABLES.find((t) => t.table === "solver_calls");
    expect(entry).toMatchObject({ table: "solver_calls", column: "owner", policy: "delete" });
  });

  it("keep reasons for users and audit_log state the purge window (decision F), not 'kept forever'", () => {
    const reason = (t: string) => {
      const e = OWNER_SCOPED_TABLES.find((x) => x.table === t);
      return e && e.policy === "keep" ? e.reason : "";
    };
    expect(reason("users")).toMatch(/DELETED_ACCOUNT_RETENTION_DAYS/);
    expect(reason("audit_log")).toMatch(/DELETED_ACCOUNT_RETENTION_DAYS/);
    expect(reason("audit_log")).toMatch(/pseudonymis/);
  });

  it("every registered table exists and carries its declared scoping column", async () => {
    for (const t of OWNER_SCOPED_TABLES) {
      const cols = await columnsOf(t.table);
      expect(cols.length, `table ${t.table} does not exist in schema`).toBeGreaterThan(0);
      expect(cols, `table ${t.table} missing declared column ${t.column}`).toContain(t.column);
    }
  });
});

// Delegated access (plan 2026-11-01 §4.9): a delegations row names two people,
// the principal (owner_subject, the registry column) and the delegate. Offboard
// of either one must delete it.
describe("delegations registry entry", () => {
  const PRINCIPAL = "exec@org";
  const DELEGATE = "assistant@org";
  const BYSTANDER = "other-exec@org";

  async function seedDelegation(owner: string, delegate: string): Promise<void> {
    await env.DB.prepare(
      "INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, created_at) VALUES (?,?,'google',?,'active','2026-11-01T00:00:00Z')",
    ).bind(owner, delegate, owner).run();
  }

  async function pairs(): Promise<string[]> {
    const rs = await env.DB.prepare("SELECT owner_subject || '>' || delegate_subject AS p FROM delegations ORDER BY p")
      .all<{ p: string }>();
    return rs.results.map((r) => r.p);
  }

  beforeEach(async () => {
    for (const t of ["users", "delegations", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    for (const s of [PRINCIPAL, DELEGATE, BYSTANDER, "assistant2@org"]) await upsertUser(env.DB, s);
    await seedDelegation(PRINCIPAL, DELEGATE);
    await seedDelegation(BYSTANDER, DELEGATE);
    await seedDelegation(BYSTANDER, "assistant2@org");
  });

  it("is registered for deletion on owner_subject, with an extra delete on delegate_subject", () => {
    expect(OWNER_SCOPED_TABLES.find((t) => t.table === "delegations")).toEqual({
      table: "delegations",
      column: "owner_subject",
      policy: "delete",
      extraDeletes: ["DELETE FROM delegations WHERE delegate_subject = ?"],
    });
  });

  it("offboarding a delegate deletes every row naming them as delegate", async () => {
    await offboardUser(env, DELEGATE, "admin@org");
    expect(await pairs()).toEqual([`${BYSTANDER}>assistant2@org`]);
  });

  // A gated op the delegate asked for under act-as is owned by the principal
  // (owner_subject) but names the delegate as actor_subject (0050). Its
  // confirm link goes to the delegate, so offboarding them must delete it too.
  async function seedAction(id: string, owner: string, actor: string | null): Promise<void> {
    await env.DB.prepare(
      "INSERT INTO pending_actions (id, owner_subject, actor_subject, op, payload, summary, created_at, expires_at) VALUES (?,?,?,'test.op','{}','{}','2026-11-01T00:00:00Z','2099-01-01T00:00:00Z')",
    ).bind(id, owner, actor).run();
  }

  async function actionIds(): Promise<string[]> {
    const rs = await env.DB.prepare("SELECT id FROM pending_actions ORDER BY id").all<{ id: string }>();
    return rs.results.map((r) => r.id);
  }

  it("registers pending_actions with an extra delete on actor_subject", () => {
    expect(OWNER_SCOPED_TABLES.find((t) => t.table === "pending_actions")).toEqual({
      table: "pending_actions",
      column: "owner_subject",
      policy: "delete",
      extraDeletes: ["DELETE FROM pending_actions WHERE actor_subject = ?"],
    });
  });

  it("offboarding a delegate deletes the pending actions they asked for on a principal's behalf, not the principal's own", async () => {
    await env.DB.prepare("DELETE FROM pending_actions").run();
    await seedAction("p-own", PRINCIPAL, null);
    await seedAction("p-by-delegate", PRINCIPAL, DELEGATE);
    await seedAction("p-by-other", PRINCIPAL, "assistant2@org");
    await offboardUser(env, DELEGATE, "admin@org");
    expect(await actionIds()).toEqual(["p-by-other", "p-own"]);
  });

  it("offboarding a principal still deletes every pending action they own, whoever asked", async () => {
    await env.DB.prepare("DELETE FROM pending_actions").run();
    await seedAction("p-own", PRINCIPAL, null);
    await seedAction("p-by-delegate", PRINCIPAL, DELEGATE);
    await seedAction("b-own", BYSTANDER, null);
    await offboardUser(env, PRINCIPAL, "admin@org");
    expect(await actionIds()).toEqual(["b-own"]);
  });

  // Decision 37 (card T13, 0051): a feed a delegate issued under act-as names
  // them as actor_subject; its URL went to that delegate, so offboarding them
  // deletes it.
  it("registers calendar_feed_tokens with an extra delete on actor_subject", () => {
    expect(OWNER_SCOPED_TABLES.find((t) => t.table === "calendar_feed_tokens")).toEqual({
      table: "calendar_feed_tokens",
      column: "owner_subject",
      policy: "delete",
      extraDeletes: ["DELETE FROM calendar_feed_tokens WHERE actor_subject = ?"],
    });
  });

  it("offboarding a delegate deletes the feeds they issued for a principal, not the principal's own", async () => {
    await env.DB.prepare("DELETE FROM calendar_feed_tokens").run();
    const seed = (id: string, actor: string | null) => env.DB.prepare(
      "INSERT INTO calendar_feed_tokens (id, owner_subject, token_hash, label, reveal_rules, created_at, actor_subject) VALUES (?,?,?,?,'[]','2026-11-01T00:00:00Z',?)",
    ).bind(id, PRINCIPAL, `h-${id}`, id, actor).run();
    await seed("f-own", null);
    await seed("f-by-delegate", DELEGATE);
    await offboardUser(env, DELEGATE, "admin@org");
    const rs = await env.DB.prepare("SELECT id FROM calendar_feed_tokens ORDER BY id").all<{ id: string }>();
    expect(rs.results.map((r) => r.id)).toEqual(["f-own"]);
  });

  it("offboarding a principal deletes the rows naming them as principal only", async () => {
    await offboardUser(env, PRINCIPAL, "admin@org");
    expect(await pairs()).toEqual([`${BYSTANDER}>assistant2@org`, `${BYSTANDER}>${DELEGATE}`]);
  });
});
