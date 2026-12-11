import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { offboardUser } from "../../src/lifecycle/offboard";
import { runWebhookReplan } from "../../src/webhooks/google-calendar";
import { prepareResolveProblem } from "../../src/planning/prepare-problem";
import { upsertUser } from "../../src/db/users";
import { getCalendarSync, PRIMARY_CALENDAR_ID } from "../../src/db/calendar-sync";
import { MockCalendarProvider } from "../../src/providers/mock-calendar-provider";
import { MockNotificationProvider } from "../../src/providers/mock-notification-provider";
import { seedMissingDefaultContexts } from "../fixtures/seed-contexts";

// multiuser-smoke M7 (ms, 2026-11-16): a debounced webhook replan for B was
// still running when the admin offboard for B landed. Its sync-token save ran
// after offboard's delete batch and re-created B's calendar_sync row, keyed by
// email, so it outlived the offboard. The same holds for the resolve's own
// token save (prepareResolveProblem). Both paths are provider-neutral.
// internal design notes.

const B = "leaver@org";

/** A promise the test resolves by hand, plus a second one that settles when
 *  the code under test reaches the gate. */
function gate() {
  let release!: () => void;
  let reached!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const atGate = new Promise<void>((r) => { reached = r; });
  return { release, reached, released, atGate };
}

/** The offboard's own calendar: no channel stop or chunk sweep matters here. */
const offboardCalendar = () => ({
  stopChannel: async () => {},
  fetchEventsInWindow: async () => ({ events: [] }),
  deleteEvent: async () => {},
});

async function syncRows(): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM calendar_sync WHERE owner_subject = ?").bind(B).first<{ n: number }>();
  return r?.n ?? 0;
}

async function seedSubject(opts: { syncRow: boolean }) {
  await upsertUser(env.DB, B);
  await env.DB.prepare(
    "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject) VALUES (?,?,?,?,?,?)",
  ).bind(B, new Uint8Array([1, 2, 3]).buffer, "s", "2026-01-01T00:00:00Z", "google", "sub-b").run();
  if (opts.syncRow) {
    await env.DB.prepare(
      "INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url) VALUES (?,?,?,?,?,?,?,?)",
    ).bind(B, "primary", "tok-old", "chan-1", "secret", "2099-01-01T00:00:00Z", "res-1", "https://cb").run();
  }
}

let info: ReturnType<typeof vi.spyOn>;
const skipped = (path: "webhook" | "resolve") => ["sync_token_save_skipped", { owner: B, path }];
afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  info = vi.spyOn(console, "info");
  for (const t of ["users", "tasks", "task_templates", "proposed_plans", "identity_tokens", "calendar_sync", "delegations", "audit_log", "config_weights", "config_contexts", "chunk_completions", "solver_calls"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare("INSERT INTO config_weights (owner_subject, body) VALUES ('__default__', ?)")
    .bind(JSON.stringify({ time_of_day_fit_per_15min: 5, churn_per_15min_moved: 10, priority_unit: 1, base_drop_penalty: 200 }))
    .run();
  await seedMissingDefaultContexts();
});

describe("offboard vs an in-flight webhook replan (the M7 path)", () => {
  it("the no_changes sync-token save after the offboard batch does not re-create calendar_sync", async () => {
    await seedSubject({ syncRow: true });
    const g = gate();
    const cal = new MockCalendarProvider({ events: [] });
    cal.fetchIncrementalChanges = async () => {
      g.reached();
      await g.released;
      return { changes: [], nextSyncToken: "tok-new", syncTokenInvalidated: false };
    };

    const replan = runWebhookReplan({
      env: { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notify: new MockNotificationProvider(),
      accountEmail: B,
      oauthIssuer: "https://scheduler.example.com",
    });
    await g.atGate;
    await offboardUser(env, B, "admin@org", { calendarFor: offboardCalendar });
    expect(await syncRows()).toBe(0);

    g.release();
    const result = await replan;
    expect(result.kind).toBe("no_changes");
    expect(await syncRows()).toBe(0);
    expect(info).toHaveBeenCalledWith(...skipped("webhook"));
  });

  it("without an offboard, the same replan still stores the new token", async () => {
    await seedSubject({ syncRow: true });
    const cal = new MockCalendarProvider({ events: [] });
    cal.fetchIncrementalChanges = async () => ({ changes: [], nextSyncToken: "tok-new", syncTokenInvalidated: false });
    const result = await runWebhookReplan({
      env: { ...env, OAUTH_ISSUER: "https://scheduler.example.com" },
      calendar: cal,
      notify: new MockNotificationProvider(),
      accountEmail: B,
      oauthIssuer: "https://scheduler.example.com",
    });
    expect(result.kind).toBe("no_changes");
    expect((await getCalendarSync(env.DB, B, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-new");
    expect(info).not.toHaveBeenCalledWith(...skipped("webhook"));
  });
});

describe("offboard vs an in-flight resolve", () => {
  // A window that is never fully past, whatever the wall clock says.
  const day = 24 * 3600 * 1000;
  const windowArgs = () => ({
    windowStart: new Date(Date.now() + day).toISOString(),
    windowEnd: new Date(Date.now() + 8 * day).toISOString(),
  });

  function gatedCalendar(g?: ReturnType<typeof gate>) {
    const cal = new MockCalendarProvider({ events: [] });
    cal.fetchEventsInWindow = async () => {
      if (g) {
        g.reached();
        await g.released;
      }
      return { events: [], nextSyncToken: "tok-r" };
    };
    return cal;
  }

  it("the resolve's first sync-token save after the offboard batch does not create calendar_sync", async () => {
    await seedSubject({ syncRow: false });
    const g = gate();
    const prepared = prepareResolveProblem(
      { env, calendar: gatedCalendar(g), accountEmail: B, ...windowArgs() },
      { readOnly: false },
    ).catch((e: unknown) => e); // it may fail later on rows the offboard removed
    await g.atGate;
    await offboardUser(env, B, "admin@org", { calendarFor: offboardCalendar });

    g.release();
    await prepared;
    expect(await syncRows()).toBe(0);
    // The save ran and was refused (not a throw before it).
    expect(info).toHaveBeenCalledWith(...skipped("resolve"));
  });

  it("a live subject's first resolve still creates the row with its token", async () => {
    await seedSubject({ syncRow: false });
    const r = await prepareResolveProblem(
      { env, calendar: gatedCalendar(), accountEmail: B, ...windowArgs() },
      { readOnly: false },
    );
    expect(r.kind).toBe("prepared");
    expect((await getCalendarSync(env.DB, B, PRIMARY_CALENDAR_ID))?.next_sync_token).toBe("tok-r");
    expect(info).not.toHaveBeenCalledWith(...skipped("resolve"));
  });
});
