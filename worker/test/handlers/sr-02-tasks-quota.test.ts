// SR-02 (security review, November 2026): POST /v1/tasks had no row count
// limit, so one member could fill the shared D1. A generous per-owner quota
// (TASKS_ROW_QUOTA, plan §3: ≈ 6 years of the heaviest plausible use) is
// checked inside the INSERT itself, so a burst at the boundary admits exactly
// one row. The recurrence sweep is not held to that quota (a user at the quota
// still gets their recurring tasks) but to RECURRENCE_ROW_CEILING (2 × the
// quota, task rows from any source), checked inside its INSERT too: resolve
// accepts a window of up to 366 days, so 500 templates would otherwise add
// ≈ 180,000 rows per resolve, repeatably.
import { SELF, env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { seedUsers, type SeededUser } from "../fixtures/owners";
import { atomicTask } from "../fixtures/tasks";
import { RECURRENCE_ROW_CEILING, TASKS_ROW_QUOTA } from "../../src/db/d1";
import { runRecurrenceSweep } from "../../src/recurrence/sweep";

let a: SeededUser;
let b: SeededUser;

/** `n` done task rows for `owner`, in one recursive-CTE INSERT. */
async function seedRows(owner: string, n: number): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at)
     SELECT 'seed-' || ? || '-' || i, ?, '{"title":"old","context":"admin","priority":1,"duration_minutes":15}', 'done',
            '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM n`,
  ).bind(n, owner, owner).run();
}

const countOf = async (owner: string): Promise<number> =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_subject = ?").bind(owner).first<{ n: number }>())!.n;

const post = (u: SeededUser) =>
  SELF.fetch("https://x/v1/tasks", { method: "POST", headers: u.headers, body: JSON.stringify(atomicTask) });

describe("SR-02: the tasks row quota", () => {
  beforeEach(async () => {
    [a, b] = (await seedUsers(2)) as [SeededUser, SeededUser];
    await env.DB.prepare("DELETE FROM template_exclusions").run();
  });

  it("is 20,000 rows per owner", () => {
    expect(TASKS_ROW_QUOTA).toBe(20_000);
  });

  it("admits the last row and refuses the next with 409 quota_exceeded, writing nothing", async () => {
    await seedRows(a.subject, TASKS_ROW_QUOTA - 1);
    const ok = await post(a);
    expect(ok.status).toBe(201);
    expect(await countOf(a.subject)).toBe(TASKS_ROW_QUOTA);

    const refused = await post(a);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "quota_exceeded", resource: "tasks", limit: TASKS_ROW_QUOTA });
    expect(await countOf(a.subject)).toBe(TASKS_ROW_QUOTA);

    // Another owner is unaffected.
    expect((await post(b)).status).toBe(201);
    expect(await countOf(b.subject)).toBe(1);
  });

  it("a parallel burst at quota − 1 admits exactly one row", async () => {
    await seedRows(a.subject, TASKS_ROW_QUOTA - 1);
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => post(a)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    expect(await countOf(a.subject)).toBe(TASKS_ROW_QUOTA);
  });

  it("counts every status, not just live rows", async () => {
    await seedRows(a.subject, TASKS_ROW_QUOTA);
    await env.DB.prepare("UPDATE tasks SET status = 'cancelled' WHERE owner_subject = ?").bind(a.subject).run();
    expect((await post(a)).status).toBe(409);
  });

  it("the recurrence sweep still materialises for an owner at the quota", async () => {
    await seedRows(a.subject, TASKS_ROW_QUOTA);
    await env.DB.prepare("INSERT INTO task_templates (id, owner_subject, body, active_from, active_until) VALUES (?, ?, ?, ?, NULL)")
      .bind("tpl-gym", a.subject, JSON.stringify({
        title: "Gym", context: "physical", rrule: "FREQ=WEEKLY;BYDAY=FR", pinned_time: "19:00",
        duration_minutes: 60, active_from: "2026-01-01",
      }), "2026-01-01").run();
    const r = await runRecurrenceSweep(env.DB, a.subject, "2026-05-18T00:00:00Z", "2026-05-25T00:00:00Z", "UTC");
    expect(r.created).toBe(1);
    expect(await countOf(a.subject)).toBe(TASKS_ROW_QUOTA + 1);
  });
});

async function addTemplate(owner: string, id: string, rrule: string): Promise<void> {
  await env.DB.prepare("INSERT INTO task_templates (id, owner_subject, body, active_from, active_until) VALUES (?, ?, ?, ?, NULL)")
    .bind(id, owner, JSON.stringify({
      title: id, context: "admin", rrule, duration_minutes: 15, active_from: "2026-01-01",
    }), "2026-01-01").run();
}

describe("SR-02: the recurrence sweep's row ceiling", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const cappedWarns = () => warn.mock.calls.filter((c: unknown[]) => c[0] === "recurrence_sweep_capped");

  beforeEach(async () => {
    [a, b] = (await seedUsers(2)) as [SeededUser, SeededUser];
    await env.DB.prepare("DELETE FROM template_exclusions").run();
    warn = vi.spyOn(console, "warn");
  });
  afterEach(() => warn.mockRestore());

  it("is 40,000 rows, twice the tasks quota", () => {
    expect(RECURRENCE_ROW_CEILING).toBe(40_000);
    expect(RECURRENCE_ROW_CEILING).toBe(2 * TASKS_ROW_QUOTA);
  });

  it("fills to the ceiling and no further, whatever the window, and spares another owner", async () => {
    await seedRows(a.subject, RECURRENCE_ROW_CEILING - 5);
    await addTemplate(a.subject, "tpl-daily", "FREQ=DAILY");

    const r = await runRecurrenceSweep(env.DB, a.subject, "2030-01-07T00:00:00Z", "2031-01-07T00:00:00Z", "UTC");
    expect(r.created).toBe(5);
    expect(r.capped).toBe(365 - 5);
    expect(await countOf(a.subject)).toBe(RECURRENCE_ROW_CEILING);
    expect(cappedWarns()).toHaveLength(1);
    expect(cappedWarns()[0]![1]).toEqual({ wanted: 365, room: 5, ceiling: RECURRENCE_ROW_CEILING });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(a.subject);

    const again = await runRecurrenceSweep(env.DB, a.subject, "2030-01-07T00:00:00Z", "2031-01-07T00:00:00Z", "UTC");
    expect(again.created).toBe(0);
    const later = await runRecurrenceSweep(env.DB, a.subject, "2031-01-07T00:00:00Z", "2032-01-07T00:00:00Z", "UTC");
    expect(later.created).toBe(0);
    expect(await countOf(a.subject)).toBe(RECURRENCE_ROW_CEILING);

    await addTemplate(b.subject, "tpl-daily-b", "FREQ=DAILY");
    const other = await runRecurrenceSweep(env.DB, b.subject, "2030-01-07T00:00:00Z", "2030-01-14T00:00:00Z", "UTC");
    expect(other.created).toBe(7);
    expect(other.capped).toBe(0);
  });

  it("re-checks the ceiling inside the INSERT, so a concurrent fill wins", async () => {
    const ceiling = 10;
    await addTemplate(a.subject, "tpl-daily", "FREQ=DAILY");
    // The pre-count sees 0 rows; between it and the batch another resolve fills
    // the owner to the ceiling. Only the in-INSERT count can refuse the rows.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            await seedRows(a.subject, ceiling - (await countOf(a.subject)));
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = await runRecurrenceSweep(db, a.subject, "2030-01-07T00:00:00Z", "2030-01-14T00:00:00Z", "UTC", { ceiling });
    expect(r.created).toBe(0);
    expect(await countOf(a.subject)).toBe(ceiling);
  });

  it("does not cap a heavy owner at the tasks quota in a one-week window", async () => {
    await seedRows(a.subject, TASKS_ROW_QUOTA);
    for (let i = 0; i < 5; i++) await addTemplate(a.subject, `tpl-d${i}`, "FREQ=DAILY");
    for (let i = 0; i < 25; i++) await addTemplate(a.subject, `tpl-w${i}`, "FREQ=WEEKLY;BYDAY=WE");
    const r = await runRecurrenceSweep(env.DB, a.subject, "2030-01-07T00:00:00Z", "2030-01-14T00:00:00Z", "UTC");
    expect(r.created).toBe(60);
    expect(r.capped).toBe(0);
    expect(cappedWarns()).toHaveLength(0);
    expect(await countOf(a.subject)).toBe(TASKS_ROW_QUOTA + 60);
  });
});
