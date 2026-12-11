// Delegated access, card T5 test 6 and the runner's delegated path (plan
// §4.6, decision 7, carry-forwards 3 and 5):
//  - a poll-source notifyChange is gated on the DO's lastPollRunAt: within
//    the interval it is a no-op, after it the debounced alarm is scheduled; a
//    webhook-source call is never gated; the alarm stamps lastPollRunAt.
//  - defaultRunner under DELEGATION_ENABLED resolves the principal's route
//    first: no route (e.g. the only delegate delisted) is a skip with no
//    provider built; a channel-less row's sync token is re-keyed to the
//    route's credential before the replan reads it; a CalendarAccessDenied
//    from a delegated replan is re-verified, never flipped on the error alone.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import {
  __setReplanRunnerForTests,
  __setWebhookReplanForTests,
  defaultRunner,
} from "../../src/durable-objects/resolve-coordinator";
import { cacheAccessToken, storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertDiscovered, getDelegation } from "../../src/db/delegations";
import { upsertUser } from "../../src/db/users";
import { getCalendarSync } from "../../src/db/calendar-sync";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import { CalendarAccessDeniedError } from "../../src/providers/calendar-provider";
import { __setDiscoveryDepsForTests } from "../../src/delegations/discover";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

describe("ResolveCoordinator poll-source gate", () => {
  let calls: string[];
  let touched: ReturnType<typeof env.RESOLVE_COORDINATOR.get>[];
  function coordinatorFor(name: string) {
    const stub = env.RESOLVE_COORDINATOR.get(env.RESOLVE_COORDINATOR.idFromName(name));
    touched.push(stub);
    return stub;
  }
  const hasAlarm = (stub: ReturnType<typeof coordinatorFor>) =>
    runInDurableObject(stub, async (_i, state) => (await state.storage.getAlarm()) !== null);
  const setLastPoll = (stub: ReturnType<typeof coordinatorFor>, at: number) =>
    runInDurableObject(stub, (_i, state) => state.storage.put("lastPollRunAt", at));

  beforeEach(() => {
    calls = [];
    touched = [];
    __setReplanRunnerForTests(async (_env, account) => { calls.push(account); });
  });
  afterEach(async () => {
    __setReplanRunnerForTests(null);
    for (const stub of touched) {
      await runInDurableObject(stub, async (_inst, state) => {
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
      });
    }
  });

  it("a first poll (no lastPollRunAt) schedules the alarm", async () => {
    const stub = coordinatorFor("poll-a@example.com");
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-a@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await hasAlarm(stub)).toBe(true);
  });

  it("a poll well within the interval of the last poll-run (10 of 15 min) is a no-op", async () => {
    const stub = coordinatorFor("poll-b@example.com");
    await setLastPoll(stub, Date.now() - 10 * 60_000);
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-b@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await hasAlarm(stub)).toBe(false);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.get("dirty"))).toBeUndefined();
  });

  // Fix list item 2: the */5 trigger fires at a fixed phase, so a run
  // stamped a few seconds after a tick would otherwise make the next due
  // tick miss by seconds and add a whole trigger period. The gate keeps a
  // POLL_PHASE_SLACK_MS margin.
  it("a poll just short of the interval (15 min - 10 s) still schedules: trigger-phase slack", async () => {
    const stub = coordinatorFor("poll-f@example.com");
    await setLastPoll(stub, Date.now() - (15 * 60_000 - 10_000));
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-f@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await hasAlarm(stub)).toBe(true);
  });

  it("a poll after the interval schedules the alarm", async () => {
    const stub = coordinatorFor("poll-c@example.com");
    await setLastPoll(stub, Date.now() - 16 * 60_000);
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-c@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await hasAlarm(stub)).toBe(true);
  });

  it("a webhook-source call is never gated, even right after a poll-run", async () => {
    const stub = coordinatorFor("poll-d@example.com");
    await setLastPoll(stub, Date.now());
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-d@example.com"));
    expect(await hasAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_i, s) => { await s.storage.deleteAlarm(); });
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-d@example.com", { source: "webhook" }));
    expect(await hasAlarm(stub)).toBe(true);
  });

  it("the alarm stamps lastPollRunAt, so the next poll inside the interval is a no-op", async () => {
    const stub = coordinatorFor("poll-e@example.com");
    const before = Date.now();
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-e@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(calls).toEqual(["poll-e@example.com"]);
    const stamped = await runInDurableObject(stub, (_i, s) => s.storage.get<number>("lastPollRunAt"));
    expect(stamped).toBeGreaterThanOrEqual(before);
    await runInDurableObject(stub, (inst) => inst.notifyChange("poll-e@example.com", { source: "poll", minIntervalMinutes: 15 }));
    expect(await hasAlarm(stub)).toBe(false);
  });
});

describe("defaultRunner — delegated route (card T5)", () => {
  const P = "exec@org";
  const D = "asst@org";
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

  beforeEach(async () => {
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await upsertUser(env.DB, P);
    await upsertUser(env.DB, D);
    await storeIdentityTokens(env, D, {
      refreshToken: "r-D", accessToken: "a", expiresIn: 3600,
      scope: ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" "),
    });
    await cacheAccessToken(env, D, "tok-D", 3600);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: P, accessRole: "writer" });
  });
  afterEach(() => {
    __setWebhookReplanForTests(null);
    __setDiscoveryDepsForTests(null);
    vi.restoreAllMocks();
  });

  it("the only delegate delisted: no route, skipped before any provider is built (delisted_skip delegated_transport)", async () => {
    const replan = vi.fn(async () => ({ kind: "no_diff" as const }));
    __setWebhookReplanForTests(replan);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await defaultRunner({ ...ON, MEMBERSHIP_ALLOWLIST: P } as Env, P);
    expect(replan).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("delisted_skip", { path: "delegated_transport" });
  });

  it("re-keys a channel-less row's sync token to the route's credential before the replan reads it", async () => {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token) VALUES (?, 'primary', 'owner-era-token')",
    ).bind(P).run();
    let seen: { token: string | null; credential: string | null | undefined } | null = null;
    __setWebhookReplanForTests(async () => {
      const row = await getCalendarSync(env.DB, P, "primary");
      seen = { token: row?.next_sync_token ?? null, credential: row?.credential_subject };
      return { kind: "no_diff" };
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    await defaultRunner(ON, P);
    expect(seen).toEqual({ token: null, credential: D });
  });

  // Simplify W3: the replan's calendar is the real factory-built provider, so
  // the 404 it raises carries the pair it was built for; a lost share also
  // stops the channel D armed on P (the DO path released nothing before).
  it("an access denial from a delegated replan is re-verified; a lost share marks the row access_lost, stops D's channel, and the alarm doesn't throw", async () => {
    await env.DB.prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       VALUES (?, 'primary', 'chan', 'tok', '2099-01-01T00:00:00Z', 'res', 'https://cb', ?)`,
    ).bind(P, D).run();
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "not_found" }), list: async () => [] }),
      notify: async () => {},
    });
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.endsWith("/channels/stop")) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ error: { code: 404, errors: [{ reason: "notFound" }] } }), { status: 404 });
    });
    __setWebhookReplanForTests(async ({ calendar }) => {
      await calendar.fetchEventsInWindow("2026-11-09T00:00:00Z", "2026-11-16T00:00:00Z");
      return { kind: "no_diff" };
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await expect(defaultRunner(ON, P)).resolves.toBeUndefined();
    expect((await getDelegation(env.DB, P, D))?.status).toBe("access_lost");
    expect(urls.filter((u) => u.endsWith("/channels/stop"))).toHaveLength(1);
    expect(await env.DB.prepare("SELECT channel_id, credential_subject FROM calendar_sync WHERE owner_subject = ?").bind(P).first())
      .toEqual({ channel_id: null, credential_subject: null });
  });

  it("an unstamped denial (not raised by a delegated route's provider) is rethrown, nothing verified", async () => {
    let verified = 0;
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => { verified++; return { kind: "not_found" }; }, list: async () => [] }),
      notify: async () => {},
    });
    __setWebhookReplanForTests(async () => { throw new CalendarAccessDeniedError(404, "notFound"); });
    await expect(defaultRunner(ON, P)).rejects.toBeInstanceOf(CalendarAccessDeniedError);
    expect(verified).toBe(0);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  // Simplify W2 item 2: the runner resolves the route once and builds both
  // providers for it (defaultProviders' route argument), instead of a second
  // resolve inside the factory.
  it("resolves the credential route once per replan", async () => {
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => { sql.push(q); return target.prepare(q); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    __setWebhookReplanForTests(async () => ({ kind: "no_diff" }));
    vi.spyOn(console, "info").mockImplementation(() => {});
    await defaultRunner({ ...ON, DB: db } as Env, P);
    // resolveCredentialRoute's candidate read: the principal's active
    // delegations, oldest first.
    const routeReads = sql.filter((q) => /^\s*SELECT[\s\S]*FROM delegations[\s\S]*ORDER BY (d\.)?created_at, (d\.)?delegate_subject/.test(q));
    expect(routeReads).toHaveLength(1);
  });

  it("DELEGATION_ENABLED turned off mid-replan: a stamped denial returns quietly (no rethrow, so no alarm_failed), nothing verified", async () => {
    let verified = 0;
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => { verified++; return { kind: "not_found" }; }, list: async () => [] }),
      notify: async () => {},
    });
    const flipped = { ...ON } as Env;
    __setWebhookReplanForTests(async () => {
      flipped.DELEGATION_ENABLED = "false";
      throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D });
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    await expect(defaultRunner(flipped, P)).resolves.toBeUndefined();
    expect(verified).toBe(0);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });

  it("an event-level denial (re-verify still writable) leaves the delegation active", async () => {
    __setDiscoveryDepsForTests({
      verifierFor: () => ({ provider: "google", verify: async () => ({ kind: "writable", accessRole: "writer", calendarTarget: P, timeZone: null }), list: async () => [] }),
      notify: async () => {},
    });
    __setWebhookReplanForTests(async () => { throw new CalendarAccessDeniedError(403, "forbidden", { principal: P, delegate: D }); });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await defaultRunner(ON, P);
    expect((await getDelegation(env.DB, P, D))?.status).toBe("active");
  });
});
