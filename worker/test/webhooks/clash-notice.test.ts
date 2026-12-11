// Card G13 (plan G-D18): a webhook replan (Google push, Microsoft push and
// poll all run runWebhookReplan through the ResolveCoordinator) mails an
// unresolved clash even when the plan has nothing else to accept, once per
// clash: only a clash whose fingerprint differs from the meeting row's
// group_placement.warned_fingerprint is mailed, and the send stamps it. An
// ordinary empty diff still mails nothing. replanNow (dedupeMail) keeps its
// once-per-live-link rule and caps. The clash itself comes from the resolve
// (G8's ResolveResult.unresolvedClashes); here a seam splices one onto a real
// resolve's answer.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runWebhookReplan, type ReplanArgs } from "../../src/webhooks/google-calendar";
import { runResolve, type ResolveArgs } from "../../src/planning/resolve-internal";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { GmailDiffRenderer } from "../../src/diff/gmail-diff-renderer";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";
import { PENDING_ACTION_LIVE_CAP } from "../../src/db/pending-actions";
import * as ownerEmail from "../../src/db/owner-email";
import { SCHEDULER_CHUNK_ID_KEY } from "../../src/providers/types";
import { formatLocalDate, formatLocalTime } from "../../src/diff/format-local";

const CLASH = "Quarterly review: unresolved_clash";
const UPDATED = "2026-05-17T00:00:00Z";
const OBJECTIVE = { total: 0, components: { lateness: 0, fit: 0, churn: 0, daily_cap: 0, streak_cap: 0, drop: 0 } };
const DIAG = { pass1_wall_seconds: 0, pass2_wall_seconds: 0, status: "OPTIMAL" };

const solver = (schedule: unknown[]) => ({
  fetch: async () =>
    new Response(JSON.stringify({ schedule, dropped: [], objective: OBJECTIVE, diagnostics: DIAG }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
}) as unknown as Fetcher;
const EMPTY = solver([]);
const PLACES_T1 = solver([{ task_id: "t1", chunk_id: "t1#0", start: "2026-05-19T09:00:00", duration_minutes: 90, context: "deep" }]);

async function seedDb(): Promise<void> {
  for (const t of ["calendar_sync", "users", "tasks", "chunk_completions", "proposed_plans", "config_weights", "config_contexts", "pending_actions"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 })).run();
  await seedMissingDefaultContexts();
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)")
    .bind("t1", "primary", JSON.stringify({ id: "t1", title: "Deep work", context: "deep", priority: 80, duration_minutes: 90 }), UPDATED, UPDATED).run();
  // The displaced meeting's row (cancelled, so this test's resolve doesn't
  // plan it: the clash is spliced on by the seam).
  await env.DB.prepare("INSERT INTO tasks (id, owner_subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'cancelled', ?, ?)")
    .bind("m1", "primary", JSON.stringify({ id: "m1", title: "Quarterly review", source: { kind: "meeting", external_id: "evt-m1" } }), UPDATED, UPDATED).run();
}

/** A real resolve, with an unresolved clash on m1 spliced in (fp null: none). */
const withClash = (fp: string | null) => async (args: ResolveArgs) => {
  const r = await runResolve(args);
  if (r.kind !== "ok" || fp === null) return r;
  return { ...r, body: { ...r.body, warnings: [...(r.body.warnings ?? []), CLASH] }, unresolvedClashes: [{ taskId: "m1", fingerprint: fp }] };
};

function run(notify: ReplanArgs["notify"], opts: { fp: string | null; solver?: Fetcher; dedupeMail?: boolean; dryRun?: boolean; env?: Record<string, unknown> }) {
  const cal = new MockCalendarProvider();
  cal.fetchIncrementalChanges = async () => ({ changes: [], nextSyncToken: "tok", syncTokenInvalidated: false });
  return runWebhookReplan({
    env: { ...env, SOLVER: opts.solver ?? EMPTY, OAUTH_ISSUER: "https://scheduler.example.com", ...(opts.env ?? {}) } as typeof env,
    calendar: cal,
    notify,
    accountEmail: "primary",
    oauthIssuer: "https://scheduler.example.com",
    forceResolve: true,
    dryRun: opts.dryRun ?? false,
    dedupeMail: opts.dedupeMail,
    resolve: withClash(opts.fp),
  });
}

async function memoRow(): Promise<{ warned: string | null; updated_at: string }> {
  const r = await env.DB.prepare("SELECT json_extract(body, '$.group_placement.warned_fingerprint') AS warned, updated_at FROM tasks WHERE id = 'm1'")
    .first<{ warned: string | null; updated_at: string }>();
  return r!;
}

async function pendingPlans(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM proposed_plans WHERE committed_at IS NULL").first<{ n: number }>())!.n;
}

describe("webhook replan: the unresolved-clash notice (G-D18)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-18T00:00:00.000Z"));
    await seedDb();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a new clash on an empty diff is mailed as a notice with nothing to accept, and the clash is stamped", async () => {
    const notify = new MockNotificationProvider();
    const r = await run(notify, { fp: "fp1" });
    expect(r).toEqual({ kind: "no_diff", notice: { sent: true } });
    expect(notify.sent).toHaveLength(1);
    const { model, opts } = notify.sent[0]!;
    expect(model.isEmpty).toBe(true);
    expect(model.warnings).toEqual([CLASH]);
    expect(opts.acceptUrl).toBeUndefined();
    const out = new GmailDiffRenderer().render(model, opts);
    expect(out.subject).toBe('Scheduler: unresolved clash for "Quarterly review"');
    expect(out.html).not.toContain("Accept this plan");
    // MEETING_FIND_ENABLED unset: the remedy without the assistant.
    expect(out.plaintext).toContain("Book it again in another week and cancel this one.");
    expect(out.plaintext).not.toContain("ask your assistant");
    // Nothing to accept: no pending plan is left behind.
    expect(await pendingPlans()).toBe(0);
    expect(await memoRow()).toEqual({ warned: "fp1", updated_at: UPDATED });
  });

  it("the same clash is not mailed again; a changed clash is", async () => {
    const notify = new MockNotificationProvider();
    await run(notify, { fp: "fp1" });
    expect(await run(notify, { fp: "fp1" })).toEqual({ kind: "no_diff" });
    expect(notify.sent).toHaveLength(1);
    expect(await run(notify, { fp: "fp2" })).toEqual({ kind: "no_diff", notice: { sent: true } });
    expect(notify.sent).toHaveLength(2);
    expect((await memoRow()).warned).toBe("fp2");
  });

  it("an ordinary empty diff still sends nothing", async () => {
    const notify = new MockNotificationProvider();
    expect(await run(notify, { fp: null })).toEqual({ kind: "no_diff" });
    expect(notify.sent).toHaveLength(0);
    expect((await memoRow()).warned).toBeNull();
  });

  it("MEETING_FIND_ENABLED on: the notice offers the assistant", async () => {
    const notify = new MockNotificationProvider();
    await run(notify, { fp: "fp1", env: { MEETING_FIND_ENABLED: "true" } });
    expect(notify.sent[0]!.model.meetingFindRemedy).toBe(true);
    const out = new GmailDiffRenderer().render(notify.sent[0]!.model, notify.sent[0]!.opts);
    expect(out.plaintext).toContain("Book it again in another week with the same people and cancel this one, or ask your assistant to.");
  });

  it("a plan with other changes is mailed as today, carries the clash, and stamps it, so it isn't mailed again on its own", async () => {
    const notify = new MockNotificationProvider();
    const a = await run(notify, { fp: "fp1", solver: PLACES_T1 });
    expect(a.kind).toBe("replanned");
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]!.opts.acceptUrl).toContain("/v1/plans/");
    expect(notify.sent[0]!.model.warnings).toContain(CLASH);
    expect((await memoRow()).warned).toBe("fp1");
    expect(await run(notify, { fp: "fp1" })).toEqual({ kind: "no_diff" });
    expect(notify.sent).toHaveLength(1);
  });

  it("a notice that fails leaves the clash unstamped and the week a quiet no_diff (logged by error name only); the next replan mails it", async () => {
    const failing = new MockNotificationProvider();
    failing.sendReplanNotification = async () => { throw new TypeError("gmail 500 for Quarterly review"); };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await run(failing, { fp: "fp1" })).toEqual({ kind: "no_diff" });
    expect(warn).toHaveBeenCalledWith("clash_notice_failed", { error: "TypeError" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Quarterly review");
    expect((await memoRow()).warned).toBeNull();
    const notify = new MockNotificationProvider();
    await run(notify, { fp: "fp1" });
    expect(notify.sent).toHaveLength(1);
  });

  it("a dry run mails and stamps nothing", async () => {
    const notify = new MockNotificationProvider();
    expect(await run(notify, { fp: "fp1", dryRun: true })).toEqual({ kind: "no_diff" });
    expect(notify.sent).toHaveLength(0);
    expect((await memoRow()).warned).toBeNull();
  });

  describe("replanNow (dedupeMail)", () => {
    async function markers(): Promise<number> {
      return (await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_actions WHERE owner_subject = 'primary' AND op = 'plan.commit-mail' AND consumed_at IS NULL")
        .first<{ n: number }>())!.n;
    }

    it("mails a new clash on an empty diff once, through the plan-mail path", async () => {
      const notify = new MockNotificationProvider();
      expect(await run(notify, { fp: "fp1", dedupeMail: true })).toEqual({ kind: "no_diff", notice: { sent: true } });
      expect(notify.sent).toHaveLength(1);
      expect(notify.sent[0]!.opts.acceptUrl).toBeUndefined();
      expect(await run(notify, { fp: "fp1", dedupeMail: true })).toEqual({ kind: "no_diff" });
      expect(notify.sent).toHaveLength(1);
    });

    it("at the live cap nothing is mailed and the clash stays unstamped", async () => {
      for (let i = 0; i < PENDING_ACTION_LIVE_CAP; i++) {
        await env.DB.prepare(
          "INSERT INTO pending_actions (id, owner_subject, op, payload, summary, created_at, expires_at, consumed_at) VALUES (?,?,?,?,?,?,?,NULL)",
        ).bind(`live-${i}`, "primary", "test.op", `{"i":${i}}`, "{}", new Date().toISOString(), "2099-01-01T00:00:00.000Z").run();
      }
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const notify = new MockNotificationProvider();
      expect(await run(notify, { fp: "fp1", dedupeMail: true })).toEqual({ kind: "no_diff", notice: { sent: false, mailSkipped: "too_many_pending_actions" } });
      expect(notify.sent).toHaveLength(0);
      expect((await memoRow()).warned).toBeNull();
    });

    it("a failed own-mailbox send falls back to system mail with static copy: the clash and its remedy, no title", async () => {
      const failing = new MockNotificationProvider();
      failing.sendReplanNotification = async () => { throw new Error("gmail 500"); };
      const sends: Array<{ subject: string; text_body: string }> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_i: RequestInfo | URL, init?: RequestInit) => {
        sends.push(JSON.parse(String(init!.body)));
        return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } }), { status: 200 });
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const r = await run(failing, {
        fp: "fp1", dedupeMail: true,
        env: { SYSTEM_MAIL_ENABLED: "true", SYSTEM_MAIL_FROM: "Optical <o@example.test>", SYSTEM_MAIL_API_KEY: "k", MEETING_FIND_ENABLED: "true" },
      });
      expect(r).toEqual({ kind: "no_diff", notice: { sent: true } });
      expect(sends).toHaveLength(1);
      expect(sends[0]!.subject).toContain("unresolved clash");
      expect(sends[0]!.text_body).toContain("or ask your assistant to.");
      expect(sends[0]!.text_body).not.toContain("Quarterly review");
      expect(sends[0]!.text_body).not.toContain("/accept");
      expect((await memoRow()).warned).toBe("fp1");
    });

    it("a plan with other changes keeps the once-per-live-link rule, clash or not", async () => {
      const notify = new MockNotificationProvider();
      const a = await run(notify, { fp: "fp1", solver: PLACES_T1, dedupeMail: true });
      const b = await run(notify, { fp: "fp1", solver: PLACES_T1, dedupeMail: true });
      if (a.kind !== "replanned" || b.kind !== "replanned") throw new Error("expected replanned");
      expect(a.sent).toBe(true);
      expect(b.mailSkipped).toBe("duplicate");
      expect(notify.sent).toHaveLength(1);
      expect(await markers()).toBe(1);
      expect((await memoRow()).warned).toBe("fp1");
    });
  });

  it("a plan with other changes: an owner-address read that fails leaves no claim held", async () => {
    vi.spyOn(ownerEmail, "ownerNotificationEmail").mockRejectedValue(new Error("d1 down"));
    await expect(run(new MockNotificationProvider(), { fp: "fp1", solver: PLACES_T1 })).rejects.toThrow("d1 down");
    expect((await memoRow()).warned).toBeNull();
  });

  describe("several weeks in one replan", () => {
    const W1 = { id: "ext-1", summary: "Standup", start: "2026-05-19T01:00:00Z", end: "2026-05-19T02:00:00Z", extendedProperties: {} };
    const W2 = { id: "ext-2", summary: "Standup", start: "2026-05-26T01:00:00Z", end: "2026-05-26T02:00:00Z", extendedProperties: {} };

    async function runWeeks(notify: ReplanArgs["notify"], clashIn: (windowStart: string) => boolean) {
      await env.DB.prepare(
        "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token) VALUES ('primary', 'primary', 'tok-old')",
      ).run();
      const cal = new MockCalendarProvider({ events: [W1, W2] });
      cal.fetchIncrementalChanges = async () => ({
        changes: [{ kind: "upsert", event: W1 }, { kind: "upsert", event: W2 }], nextSyncToken: "tok-new", syncTokenInvalidated: false,
      });
      const resolved: string[] = [];
      const r = await runWebhookReplan({
        env: { ...env, SOLVER: EMPTY, OAUTH_ISSUER: "https://scheduler.example.com" } as typeof env,
        calendar: cal, notify, accountEmail: "primary", oauthIssuer: "https://scheduler.example.com",
        resolve: async (args) => {
          resolved.push(args.windowStart);
          return withClash(clashIn(args.windowStart) ? "fp1" : null)(args);
        },
      });
      const token = await env.DB.prepare("SELECT next_sync_token FROM calendar_sync WHERE owner_subject = 'primary'").first<{ next_sync_token: string }>();
      return { r, resolved, token: token!.next_sync_token };
    }

    it("a later week's notice is the one reported, over an earlier bare no_diff", async () => {
      const notify = new MockNotificationProvider();
      let first: string | undefined;
      const { r, resolved } = await runWeeks(notify, (w) => { first ??= w; return w !== first; });
      expect(resolved).toHaveLength(2);
      expect(r).toEqual({ kind: "no_diff", notice: { sent: true } });
      expect(notify.sent).toHaveLength(1);
    });

    it("a failed notice doesn't stop the remaining weeks or the sync-token save", async () => {
      const failing = new MockNotificationProvider();
      failing.sendReplanNotification = async () => { throw new Error("gmail 500"); };
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let first: string | undefined;
      const { r, resolved, token } = await runWeeks(failing, (w) => { first ??= w; return w === first; });
      expect(resolved).toHaveLength(2);
      expect(r).toEqual({ kind: "no_diff" });
      expect(token).toBe("tok-new");
    });
  });

  describe("replanNow's notice marker (review fix 2)", () => {
    it("a later plan with the same hash but changes to accept is still mailed", async () => {
      const notify = new MockNotificationProvider();
      expect(await run(notify, { fp: "fp1", dedupeMail: true })).toEqual({ kind: "no_diff", notice: { sent: true } });
      // Same body (empty schedule, same warning), but the calendar now holds
      // a chunk the plan removes: a non-empty diff with the same plan_hash.
      const cal = new MockCalendarProvider({ events: [{
        id: "chunk-1", summary: "Deep work", start: "2026-05-19T09:00:00Z", end: "2026-05-19T10:30:00Z",
        extendedProperties: { private: { [SCHEDULER_CHUNK_ID_KEY]: "t1#0" } },
      }] });
      cal.fetchIncrementalChanges = async () => ({ changes: [], nextSyncToken: "tok", syncTokenInvalidated: false });
      const r = await runWebhookReplan({
        env: { ...env, SOLVER: EMPTY, OAUTH_ISSUER: "https://scheduler.example.com" } as typeof env,
        calendar: cal, notify, accountEmail: "primary", oauthIssuer: "https://scheduler.example.com",
        forceResolve: true, dedupeMail: true, resolve: withClash("fp1"),
      });
      if (r.kind !== "replanned") throw new Error(r.kind);
      expect(r.sent).toBe(true);
      expect(notify.sent).toHaveLength(2);
      expect(notify.sent[1]!.opts.acceptUrl).toContain(`/v1/plans/${r.planHash}/accept`);
    });

    it("the notice holds no live slot once sent", async () => {
      await run(new MockNotificationProvider(), { fp: "fp1", dedupeMail: true });
      const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_actions WHERE owner_subject = 'primary' AND consumed_at IS NULL").first<{ n: number }>();
      expect(live!.n).toBe(0);
    });

    it("the system-mail fallback names the meeting's local day and time, never its title", async () => {
      const failing = new MockNotificationProvider();
      failing.sendReplanNotification = async () => { throw new Error("gmail 500"); };
      const sends: Array<{ text_body: string }> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_i: RequestInfo | URL, init?: RequestInit) => {
        sends.push(JSON.parse(String(init!.body)));
        return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } }), { status: 200 });
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const START = "2026-05-20T03:00:00.000Z";
      const cal = new MockCalendarProvider();
      cal.fetchIncrementalChanges = async () => ({ changes: [], nextSyncToken: "tok", syncTokenInvalidated: false });
      await runWebhookReplan({
        env: { ...env, SOLVER: EMPTY, OAUTH_ISSUER: "https://scheduler.example.com", SYSTEM_MAIL_ENABLED: "true", SYSTEM_MAIL_FROM: "Optical <o@example.test>", SYSTEM_MAIL_API_KEY: "k" } as typeof env,
        calendar: cal, notify: failing, accountEmail: "primary", oauthIssuer: "https://scheduler.example.com",
        forceResolve: true, dedupeMail: true,
        resolve: async (args) => {
          const r = await withClash("fp1")(args);
          // A frozen found meeting is external busy time, matched by its event id.
          return r.kind === "ok" ? { ...r, externalEvents: [...r.externalEvents, { id: "evt-m1", title: "Quarterly review", start: START, end: "2026-05-20T04:00:00.000Z" }] } : r;
        },
      });
      expect(sends).toHaveLength(1);
      const tz = env.SCHEDULER_TZ;
      expect(sends[0]!.text_body).toContain(`${formatLocalDate(START, tz)} at ${formatLocalTime(START, tz)}`);
      expect(sends[0]!.text_body).not.toContain("Quarterly review");
    });
  });
});

