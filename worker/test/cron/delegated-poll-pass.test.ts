// Delegated access, card T5 tests 5 and 7 (plan §4.6, §4.8, decisions 7 and
// 27): the poll-mode pass rides the existing */5 trigger. It enumerates
// active principals with an active delegation, no own grant and no live
// channel, and pokes each one's ResolveCoordinator once with
// {source: "poll", minIntervalMinutes}; the DO enforces the cadence.
// DELEGATION_POLL_MINUTES: unset/unparseable -> 15, 1-4 clamp up to 5 (the
// trigger period), "0" turns poll mode off (a kill switch, not "poll
// continuously"). The pass runs only under DELEGATION_ENABLED, and
// independently of BOOKING_PAGE_ENABLED, which gates the booking sweep on
// the same trigger.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { delegationPollMinutes, runDelegatedPollPass } from "../../src/cron/delegated-poll-pass";
import { dispatchScheduled, __setHandlersForTests, BOOKING_DECLINE_CRON } from "../../src/cron/scheduled-entry";
import { upsertDiscovered, setStatus } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { Env } from "../../src/env";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const NOW = new Date("2026-11-02T00:00:00.000Z");

function fakeCoordinator() {
  const calls: Array<{ owner: string; opts: unknown }> = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      notifyChange: vi.fn(async (owner: string, opts: unknown) => {
        expect(owner).toBe(id);
        calls.push({ owner, opts });
      }),
    }),
  } as unknown as Env["RESOLVE_COORDINATOR"];
  return { namespace, calls };
}

async function principal(p: string, opts: { own?: boolean; channel?: string; expires?: string; status?: "access_lost"; delegates?: string[] } = {}) {
  await env.DB.prepare("INSERT INTO users (subject, role, is_active, created_at) VALUES (?, 'member', 1, ?)").bind(p, NOW.toISOString()).run();
  if (opts.own) {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
    ).bind(p, new Uint8Array([1]).buffer, "s", NOW.toISOString(), "google", `sub-${p}`).run();
  }
  for (const d of opts.delegates ?? ["asst@org"]) {
    await usableDelegate(d);
    await upsertDiscovered(env.DB, { owner: p, delegate: d, provider: "microsoft", calendarTarget: p, accessRole: "write" });
    if (opts.status) await setStatus(env.DB, p, d, "active", "access_lost");
  }
  if (opts.channel) {
    await env.DB.prepare("INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_expires_at) VALUES (?, 'primary', ?, ?)")
      .bind(p, opts.channel, opts.expires ?? null).run();
  }
}

/** A delegate the credential route can use: an active member holding a
 *  Microsoft grant with the delegation scopes (card T8: the pass skips a
 *  principal no delegate can reach). */
async function usableDelegate(d: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO users (subject, role, is_active, created_at) VALUES (?, 'member', 1, ?)").bind(d, NOW.toISOString()).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
  ).bind(d, new Uint8Array([1]).buffer, ["Calendars.ReadWrite", ...DELEGATION_SCOPES.microsoft].join(" "), NOW.toISOString(), "microsoft", `tid:${d}`).run();
}

describe("delegationPollMinutes", () => {
  it.each([
    [undefined, 15], ["", 15], ["abc", 15], ["-3", 15], ["7.5", 15],
    ["1", 5], ["2", 5], ["4", 5], ["5", 5], ["15", 15], ["60", 60],
    ["0", null],
  ] as const)("%j -> %j", (raw, expected) => {
    expect(delegationPollMinutes({ DELEGATION_POLL_MINUTES: raw })).toBe(expected);
  });
});

describe("runDelegatedPollPass", () => {
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  it("pokes each delegated principal without a live channel once, with the configured interval", async () => {
    await principal("a@org", { delegates: ["d1@org", "d2@org"] });
    await principal("dead@org", { channel: "ch-1", expires: "2026-11-01T00:00:00.000Z" });
    await principal("live@org", { channel: "ch-2", expires: "2026-11-05T00:00:00.000Z" });
    await principal("own@org", { own: true });
    await principal("lost@org", { status: "access_lost" });
    const { namespace, calls } = fakeCoordinator();
    const r = await runDelegatedPollPass({ ...ON, DELEGATION_POLL_MINUTES: "20", RESOLVE_COORDINATOR: namespace } as Env, NOW);
    // Poked in parallel batches: the order is not part of the contract.
    expect([...calls].sort((x, y) => x.owner.localeCompare(y.owner))).toEqual([
      { owner: "a@org", opts: { source: "poll", minIntervalMinutes: 20 } },
      { owner: "dead@org", opts: { source: "poll", minIntervalMinutes: 20 } },
    ]);
    expect(r).toEqual({ polled: 2, failed: 0, noRoute: 0 });
  });

  it('"0" enumerates nothing', async () => {
    await principal("a@org");
    const prepare = vi.spyOn(env.DB, "prepare");
    const { namespace, calls } = fakeCoordinator();
    const r = await runDelegatedPollPass({ ...ON, DELEGATION_POLL_MINUTES: "0", RESOLVE_COORDINATOR: namespace } as Env, NOW);
    expect(calls).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(r).toEqual({ polled: 0, failed: 0, noRoute: 0 });
    prepare.mockRestore();
  });

  it("flag off enumerates nothing", async () => {
    await principal("a@org");
    const { namespace, calls } = fakeCoordinator();
    await runDelegatedPollPass({ ...env, DELEGATION_ENABLED: "false", RESOLVE_COORDINATOR: namespace } as Env, NOW);
    expect(calls).toEqual([]);
  });

  // Card T8 carry-forward 5: a principal no delegate can carry (their only
  // delegate delisted, or holding no usable grant) is not poked every tick
  // for the DO to log credential_missing_skip; the pass counts it, quietly,
  // in its one summary line.
  it("a principal whose only delegate is delisted is not poked; one summary line, no per-principal skip lines", async () => {
    await principal("a@org", { delegates: ["d1@org"] });
    await principal("b@org", { delegates: ["delisted@org"] });
    const { namespace, calls } = fakeCoordinator();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await runDelegatedPollPass({
      ...ON, RESOLVE_COORDINATOR: namespace, MEMBERSHIP_ALLOWLIST: "a@org,b@org,d1@org",
    } as Env, NOW);
    expect(calls.map((c) => c.owner)).toEqual(["a@org"]);
    expect(r).toEqual({ polled: 1, failed: 0, noRoute: 1 });
    const lines = [...info.mock.calls, ...warn.mock.calls].map((c) => c[0]);
    expect(lines).not.toContain("delisted_skip");
    expect(lines).not.toContain("credential_missing_skip");
    expect(info).toHaveBeenCalledWith("delegated_poll_pass", { polled: 1, failed: 0, noRoute: 1 });
    info.mockRestore();
    warn.mockRestore();
  });

  it("one principal's failing DO call does not stop the others; the failure line carries no address", async () => {
    await principal("a@org");
    await principal("b@org");
    const calls: string[] = [];
    const namespace = {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        notifyChange: async () => { if (id === "a@org") throw new Error("do down a@org"); calls.push(id); },
      }),
    } as unknown as Env["RESOLVE_COORDINATOR"];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runDelegatedPollPass({ ...ON, RESOLVE_COORDINATOR: namespace } as Env, NOW);
    expect(calls).toEqual(["b@org"]);
    expect(r).toEqual({ polled: 1, failed: 1, noRoute: 0 });
    expect(JSON.stringify(err.mock.calls)).not.toContain("a@org");
    err.mockRestore();
  });
});

// Simplify W2 item 7: principals are poked in capped parallel batches
// (POLL_PASS_CONCURRENCY), each with its own error handling.
describe("runDelegatedPollPass concurrency", () => {
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST, MS_PROVIDER_ENABLED: "true" } as Env;
  beforeEach(async () => {
    for (const t of ["calendar_sync", "identity_tokens", "delegations", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  it("pokes seven principals at most five at a time, every one of them, and isolates a failure", async () => {
    const owners = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"].map((p) => `${p}@org`);
    for (const p of owners) await principal(p);
    let inflight = 0;
    let peak = 0;
    const done: string[] = [];
    const namespace = {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        notifyChange: async () => {
          inflight += 1;
          peak = Math.max(peak, inflight);
          await new Promise((r) => setTimeout(r, 5));
          inflight -= 1;
          if (id === "p3@org") throw new Error("do down");
          done.push(id);
        },
      }),
    } as unknown as Env["RESOLVE_COORDINATOR"];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const r = await runDelegatedPollPass({ ...ON, RESOLVE_COORDINATOR: namespace } as Env, NOW);
    expect(r).toEqual({ polled: 6, failed: 1, noRoute: 0 });
    expect(done.sort()).toEqual(owners.filter((o) => o !== "p3@org"));
    expect(peak).toBe(5);
    vi.restoreAllMocks();
  });
});

describe("dispatchScheduled — the */5 trigger carries the poll-mode pass", () => {
  afterEach(() => __setHandlersForTests(null));
  const ctx = (tasks: Promise<unknown>[]) =>
    ({ waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException: () => {} }) as unknown as ExecutionContext;

  it("runs the poll pass under DELEGATION_ENABLED even with the booking page off", async () => {
    const delegatedPoll = vi.fn(async () => ({ polled: 0, failed: 0 }));
    const bookingDeclineSweep = vi.fn(async () => ({}));
    __setHandlersForTests({ monday: vi.fn(), cleanup: vi.fn(), bookingDeclineSweep, delegatedPoll });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: BOOKING_DECLINE_CRON, scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, BOOKING_PAGE_ENABLED: undefined, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, ctx(tasks),
    );
    await Promise.all(tasks);
    expect(delegatedPoll).toHaveBeenCalledTimes(1);
    expect(bookingDeclineSweep).not.toHaveBeenCalled();
  });

  it("runs both when both flags are on, and neither the poll pass when DELEGATION_ENABLED is off", async () => {
    const delegatedPoll = vi.fn(async () => ({ polled: 0, failed: 0 }));
    const bookingDeclineSweep = vi.fn(async () => ({}));
    __setHandlersForTests({ monday: vi.fn(), cleanup: vi.fn(), bookingDeclineSweep, delegatedPoll });
    const tasks: Promise<unknown>[] = [];
    await dispatchScheduled(
      { cron: BOOKING_DECLINE_CRON, scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, BOOKING_PAGE_ENABLED: "true", DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env, ctx(tasks),
    );
    await dispatchScheduled(
      { cron: BOOKING_DECLINE_CRON, scheduledTime: Date.now() } as unknown as ScheduledEvent,
      { ...env, BOOKING_PAGE_ENABLED: "true", DELEGATION_ENABLED: "false" } as Env, ctx(tasks),
    );
    await Promise.all(tasks);
    expect(delegatedPoll).toHaveBeenCalledTimes(1);
    expect(bookingDeclineSweep).toHaveBeenCalledTimes(2);
  });
});
