import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { dispatchScheduled, __setHandlersForTests } from "../../src/cron/scheduled-entry";
import { upsertUser, touchLastSeen, getUser } from "../../src/db/users";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { MicrosoftCalendarProvider } from "../../src/providers/microsoft-calendar-provider";
import { MicrosoftGraphNotificationProvider } from "../../src/providers/microsoft-graph-notification-provider";
import * as mondayResolve from "../../src/cron/monday-resolve";
import * as pendingActions from "../../src/db/pending-actions";
import * as delegationMaintenance from "../../src/cron/delegation-maintenance";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { VerifyOutcome } from "../../src/delegations/verify-access";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

describe("dispatchScheduled", () => {
  beforeEach(() => __setHandlersForTests(null));
  afterEach(() => vi.restoreAllMocks());

  it("dispatches '0 15 * * SUN' to the Monday-resolve handler", async () => {
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at) VALUES (?,?,?,?)",
    )
      .bind("solo@org", new Uint8Array([1]).buffer, "scope", "2026-01-01T00:00:00Z")
      .run();
    await upsertUser(env.DB, "solo@org");

    const monday = vi.fn(async () => ({ kind: "ok", planHash: "h" }));
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    __setHandlersForTests({ monday, cleanup });

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, WEEKLY_CRON_ENABLED: "true" },
      {
        waitUntil: (p: Promise<unknown>) => {
          tasks.push(p);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect(monday).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("dispatches '0 4 * * *' to the cleanup handler", async () => {
    const monday = vi.fn(async () => ({ kind: "ok", planHash: "h" }));
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    __setHandlersForTests({ monday, cleanup });

    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(monday).not.toHaveBeenCalled();
  });

  it("fires the subscription-renewal sweep on '0 4 * * *'", async () => {
    const monday = vi.fn(async () => ({ kind: "ok", planHash: "h" }));
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    const renew = vi.fn(async () => ({ checked: 0, renewed: 0, failed: 0 }));
    __setHandlersForTests({ monday, cleanup, renew });

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      env,
      {
        waitUntil: (p: Promise<unknown>) => {
          tasks.push(p);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(monday).not.toHaveBeenCalled();
  });

  // Delegated access, card T8 (plan §4.8): the daily delegation maintenance
  // rides the 04:00 fan-out, DELEGATION_ENABLED only.
  it("fires the delegation maintenance on '0 4 * * *' only under DELEGATION_ENABLED (injected)", async () => {
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    const maintenance = vi.fn(async () => ({}));
    __setHandlersForTests({ monday: vi.fn(), cleanup, delegationMaintenance: maintenance });
    const run = async (e: typeof env) => {
      const tasks: Promise<unknown>[] = [];
      await dispatchScheduled(
        { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
        e,
        { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );
      await Promise.all(tasks);
    };
    await run(env);
    expect(maintenance).not.toHaveBeenCalled();
    await run({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST });
    expect(maintenance).toHaveBeenCalledTimes(1);
  });

  it("runs runDelegationMaintenance on '0 4 * * *' when injected=null and the flag is on (real wiring path)", async () => {
    __setHandlersForTests(null);
    const spy = vi.spyOn(delegationMaintenance, "runDelegationMaintenance")
      .mockResolvedValue({ checked: 0, refreshed: 0, reactivated: 0, lost: 0, skipped: 0, failed: 0, released: 0 });
    const run = async (e: typeof env) => {
      const tasks: Promise<unknown>[] = [];
      await dispatchScheduled(
        { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
        e,
        { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );
      await Promise.all(tasks);
    };
    await run(env);
    expect(spy).not.toHaveBeenCalled();
    await run({ ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("fires sweepInactiveUsers on '0 4 * * *' when injected=null (real wiring path)", async () => {
    // Ensure injected is null so the real sweep code path runs.
    __setHandlersForTests(null);
    await env.DB.prepare("DELETE FROM users").run();
    await upsertUser(env.DB, "stale@org");
    await touchLastSeen(env.DB, "stale@org", "2020-01-01T00:00:00Z");
    // O10b: deletion needs a retention warning at least 14 days old.
    await env.DB.prepare("UPDATE users SET retention_warned_at = ? WHERE subject = ?").bind("2020-01-20T00:00:00Z", "stale@org").run();

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, RETENTION_DAYS: "30" },
      {
        waitUntil: (p: Promise<unknown>) => { tasks.push(p); },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);

    // The sweep must have offboarded the stale user.
    expect((await getUser(env.DB, "stale@org"))?.is_active).toBe(0);
    const auditRow = await env.DB.prepare("SELECT action, source FROM audit_log WHERE action = 'sweep_offboard'").first<Record<string, unknown>>();
    expect(auditRow).toEqual({ action: "sweep_offboard", source: "cron" });
  });

  it("prunes expired pending_actions on '0 4 * * *' when injected=null (real wiring path)", async () => {
    __setHandlersForTests(null);
    await env.DB.prepare("DELETE FROM pending_actions").run();
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const DAY = 24 * 3600 * 1000;
    const seed = (id: string, expiresAt: string) =>
      env.DB.prepare(
        `INSERT INTO pending_actions (id, owner_subject, op, payload, summary, created_at, expires_at, consumed_at)
         VALUES (?, 'p@org', 'createMeetingPoll', ?, ?, ?, ?, NULL)`,
      ).bind(id, `{"id":"${id}"}`, `summary ${id}`, at(-10 * DAY), expiresAt).run();
    await seed("expired", at(-DAY));
    await seed("old", at(-8 * DAY));
    await seed("live", at(DAY));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: now } as unknown as ScheduledEvent,
      env,
      {
        waitUntil: (p: Promise<unknown>) => { tasks.push(p); },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);

    const get = (id: string) =>
      env.DB.prepare("SELECT payload, summary FROM pending_actions WHERE id = ?").bind(id).first<{ payload: string; summary: string }>();
    expect(await get("expired")).toEqual({ payload: "", summary: "" });
    expect(await get("old")).toBeNull();
    expect(await get("live")).toEqual({ payload: '{"id":"live"}', summary: "summary live" });
    expect(info).toHaveBeenCalledWith("pending_actions_pruned", { deleted: 1, blanked: 1 });
  });

  it("logs and swallows a pending_actions prune failure on '0 4 * * *'", async () => {
    __setHandlersForTests(null);
    const boom = new Error("boom");
    vi.spyOn(pendingActions, "pruneExpiredPendingActions").mockRejectedValue(boom);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      env,
      {
        waitUntil: (p: Promise<unknown>) => { tasks.push(p); },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect(pendingActions.pruneExpiredPendingActions).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith("pending-actions sweep failed", boom);
  });

  it("logs and ignores unknown cron expressions", async () => {
    const monday = vi.fn();
    const cleanup = vi.fn();
    __setHandlersForTests({ monday, cleanup });
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await dispatchScheduled(
      { cron: "0 0 1 1 *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(monday).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalled();
  });

  it("does nothing on Monday when WEEKLY_CRON_ENABLED is not 'true'", async () => {
    const monday = vi.fn(async () => ({ kind: "ok", planHash: "h" }));
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    __setHandlersForTests({ monday, cleanup });

    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, WEEKLY_CRON_ENABLED: "false" },
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(monday).not.toHaveBeenCalled();
  });

  it("fans Monday resolve out once per connected subject when enabled", async () => {
    // Two connected identities.
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at) VALUES (?,?,?,?)",
    )
      .bind("user0@org", new Uint8Array([1]).buffer, "scope", "2026-01-02T00:00:00Z")
      .run();
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at) VALUES (?,?,?,?)",
    )
      .bind("user1@org", new Uint8Array([1]).buffer, "scope", "2026-01-01T00:00:00Z")
      .run();
    // listSubjects now reads from users table (Plan 4); seed both active users.
    // last_seen DESC ordering: user0 more recent than user1 to match expected order.
    await touchLastSeen(env.DB, "user0@org", "2026-01-02T00:00:00Z");
    await touchLastSeen(env.DB, "user1@org", "2026-01-01T00:00:00Z");

    const seenSubjects: string[] = [];
    const monday = vi.fn(async (...args: unknown[]) => {
      const subject = args[0] as string | undefined;
      seenSubjects.push(subject ?? "(none)");
      return { kind: "ok", planHash: "h" };
    });
    const cleanup = vi.fn(async () => ({ deleted: 0 }));
    __setHandlersForTests({ monday, cleanup });

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, WEEKLY_CRON_ENABLED: "true" },
      {
        waitUntil: (p: Promise<unknown>) => {
          tasks.push(p);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);

    expect(monday).toHaveBeenCalledTimes(2);
    // listSubjects orders by updated_at DESC → user0@org first.
    expect(seenSubjects).toEqual(["user0@org", "user1@org"]);
  });

  it("resolves a microsoft subject to Microsoft providers on the real (non-injected) wiring path", async () => {
    const msEnv = { ...env, WEEKLY_CRON_ENABLED: "true", MS_PROVIDER_ENABLED: "true", MICROSOFT_OAUTH_CLIENT_ID: "x", MICROSOFT_OAUTH_CLIENT_SECRET: "y" };
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
    await storeIdentityTokens(
      msEnv,
      "ms-subject@org",
      { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" },
      "microsoft",
    );
    await upsertUser(env.DB, "ms-subject@org");

    const spy = vi
      .spyOn(mondayResolve, "runMondayResolve")
      .mockResolvedValue({ kind: "ok", planHash: "h" });

    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      msEnv,
      {
        waitUntil: (p: Promise<unknown>) => {
          tasks.push(p);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);

    expect(spy).toHaveBeenCalledOnce();
    const call = spy.mock.calls[0]![0];
    expect(call.calendar).toBeInstanceOf(MicrosoftCalendarProvider);
    expect(call.notification).toBeInstanceOf(MicrosoftGraphNotificationProvider);
  });
});

// Card C (decision C, O14b #3): a delisted-but-not-offboarded subject gets no
// Monday resolve (no calendar read, no solve, no replan email from their
// mailbox) while an allow-list is configured; listed subjects and allow-list-
// less deployments (prod) are unchanged. The retention sweep is the opposite:
// it must STILL reach a delisted user, since offboarding them is its job.
describe("dispatchScheduled — delisted subjects (card C)", () => {
  beforeEach(async () => {
    __setHandlersForTests(null);
    await env.DB.prepare("DELETE FROM identity_tokens").run();
    await env.DB.prepare("DELETE FROM users").run();
    await env.DB.prepare("DELETE FROM audit_log").run();
    await touchLastSeen(env.DB, "listed@org", "2026-01-02T00:00:00Z");
    await touchLastSeen(env.DB, "delisted@org", "2026-01-01T00:00:00Z");
  });
  afterEach(() => vi.restoreAllMocks());

  async function runMonday(extra: Record<string, unknown>): Promise<string[]> {
    const seen: string[] = [];
    const monday = vi.fn(async (...args: unknown[]) => {
      seen.push(args[0] as string);
      return { kind: "ok", planHash: "h" };
    });
    __setHandlersForTests({ monday, cleanup: vi.fn() });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, WEEKLY_CRON_ENABLED: "true", OPERATOR_EMAIL: "", ...extra },
      { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    return seen;
  }

  it("skips a delisted subject's Monday resolve (and its audit row) when an allow-list is set", async () => {
    const info = vi.spyOn(console, "info");
    expect(await runMonday({ MEMBERSHIP_ALLOWLIST: "listed@org" })).toEqual(["listed@org"]);
    expect(info).toHaveBeenCalledWith("delisted_skip", { path: "monday_resolve" });
    const audited = await env.DB.prepare("SELECT subject FROM audit_log WHERE action = 'monday_resolve'").all<{ subject: string }>();
    expect(audited.results.map((r) => r.subject)).toEqual(["listed@org"]);
  });

  it("resolves every active subject when no allow-list is set (prod parity)", async () => {
    expect(await runMonday({ MEMBERSHIP_ALLOWLIST: undefined })).toEqual(["listed@org", "delisted@org"]);
  });

  it("never reaches runMondayResolve (no providers built) for a delisted subject on the real wiring path", async () => {
    const spy = vi.spyOn(mondayResolve, "runMondayResolve").mockResolvedValue({ kind: "ok", planHash: "h" });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, WEEKLY_CRON_ENABLED: "true", OPERATOR_EMAIL: "", MEMBERSHIP_ALLOWLIST: "nobody@org" },
      { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the retention sweep still offboards a stale delisted user (cleanup cron, real wiring)", async () => {
    await env.DB.prepare("DELETE FROM users").run();
    await upsertUser(env.DB, "stale-delisted@org");
    await touchLastSeen(env.DB, "stale-delisted@org", "2020-01-01T00:00:00Z");
    await env.DB.prepare("UPDATE users SET retention_warned_at = ? WHERE subject = ?").bind("2020-01-20T00:00:00Z", "stale-delisted@org").run();
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 4 * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, RETENTION_DAYS: "30", OPERATOR_EMAIL: "", MEMBERSHIP_ALLOWLIST: "listed@org" },
      { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect((await getUser(env.DB, "stale-delisted@org"))?.is_active).toBe(0);
  });
});

// Delegated access, card T8 carry-forward 4 (plan §4.3, §4.12 invariant 4):
// a Monday resolve run through a delegate's credential that the provider
// refuses re-verifies the pair (never flips on the error alone) and, when the
// access is gone, the row goes access_lost and the channel that delegate
// armed is released (scenario E). An event-level denial leaves it active.
describe("dispatchScheduled: Monday resolve under a delegated route", () => {
  const P = "t8-exec@org.test";
  const D = "t8-asst@org.test";
  const ON = { ...env, WEEKLY_CRON_ENABLED: "true", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST };
  const G_SCOPES = ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" ");

  beforeEach(async () => {
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await upsertUser(env.DB, P);
    await upsertUser(env.DB, D);
    await storeIdentityTokens(env, D, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: G_SCOPES }, "google", "sub-d");
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
    await env.DB.prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       VALUES (?, 'primary', 'chan', 'tok', '2099-01-01T00:00:00Z', 'res', 'https://cb', ?)`,
    ).bind(P, D).run();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => __setDiscoveryDepsForTests(null));

  async function runWith(outcome: VerifyOutcome, beforeThrow: () => Promise<void> = async () => {}) {
    const verified: string[] = [];
    __setDiscoveryDepsForTests({
      verifierFor: () => ({
        provider: "google",
        async verify(address: string) { verified.push(address); return outcome; },
        async list() { return []; },
      }),
      notify: async () => {},
    });
    const stops: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      stops.push(String(input instanceof Request ? input.url : input));
      return new Response(null, { status: 204 });
    });
    // The error as the route-aware factory raises it for P's resolve:
    // stamped with the pair P's provider was built for (D's own resolve
    // succeeds).
    const monday = vi.fn(async (subject: unknown) => {
      if (subject !== P) return;
      await beforeThrow();
      throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D });
    });
    __setHandlersForTests({ monday, cleanup: vi.fn() });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      ON,
      { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    return { verified, stops, monday };
  }

  it("re-verified as gone: the pair is access_lost and D's channel on P is stopped and cleared", async () => {
    const { verified, stops } = await runWith({ kind: "not_found" });
    expect(verified).toEqual([P]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(stops.filter((u) => u.endsWith("/channels/stop"))).toHaveLength(1);
    const row = await env.DB.prepare("SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(P).first();
    expect(row).toEqual({ channel_id: null, credential_subject: null });
  });

  it("the route moved before the denial was handled (P signed in): the stamped delegate is re-verified and released", async () => {
    const { verified, stops } = await runWith({ kind: "not_found" }, async () => {
      await storeIdentityTokens(env, P, { refreshToken: "rp", accessToken: "ap", expiresIn: 3600, scope: G_SCOPES }, "google", "sub-p");
    });
    expect(verified).toEqual([P]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(stops.filter((u) => u.endsWith("/channels/stop"))).toHaveLength(1);
  });

  it("an unstamped denial (an own route) is today's logged failure: nothing verified", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "not_found" }), list: async () => [] }),
      notify: async () => {},
    });
    __setHandlersForTests({ monday: vi.fn(async () => { throw new CalendarAccessDeniedError(403, "forbidden"); }), cleanup: vi.fn() });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: "0 15 * * SUN", scheduledTime: Date.now() } as unknown as ScheduledEvent,
      ON,
      { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);
    expect(error.mock.calls.map((c) => c[0])).toContain("monday-resolve failed");
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it("still writable: the pair stays active and the channel stays", async () => {
    const { verified } = await runWith({ kind: "writable", calendarTarget: P, accessRole: "writer", timeZone: null });
    expect(verified).toEqual([P]);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
    expect((await env.DB.prepare("SELECT channel_id FROM calendar_sync WHERE owner_subject = ?").bind(P).first())?.channel_id).toBe("chan");
  });
});
