import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:test";
import {
  defaultRunner,
  __setWebhookReplanForTests,
} from "../../src/durable-objects/resolve-coordinator";
import {
  cacheAccessToken,
  storeIdentityTokens,
  IdentityCredentialMissingError,
} from "../../src/auth/identity-store";
import { upsertDiscovered, setMailRoute } from "../../src/db/delegations";
import { DELEGATION_SCOPES } from "../../src/auth/delegation-scopes";
import type { Env } from "../../src/env";
import type { CalendarProvider } from "../../src/providers/calendar-provider";
import type { NotificationProvider } from "../../src/providers/notification-provider";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

// The webhook owner whose calendar edit triggered this replan.
const OWNER_B = "b@org";
// A DIFFERENT user who is the globally most-recently-active subject, so
// resolveActiveSubject(env) resolves to X. If defaultRunner builds the calendar
// and notification providers WITHOUT the owner's subject, they fall back to
// subjectFor(env) -> resolveActiveSubject(env) -> X and operate on X's Google
// calendar / Gmail credentials — the cross-tenant credential-confusion bug.
const ACTIVE_X = "x@org";

// Read a provider's bound subject without any network: the notification
// provider exposes the owner via its `getFrom` resolver, and the calendar
// provider's `getAccessToken` short-circuits on the per-subject KV cache we seed
// below, so the returned token reveals which subject it was built for.
type FromIntrospect = { getFrom: () => Promise<string> };
type TokenIntrospect = { getAccessToken: () => Promise<string> };

describe("defaultRunner binds providers to the webhook owner, not the active subject", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM users").run();
    // X has the later last_seen, so resolveActiveSubject() => X.
    await env.DB
      .prepare(
        "INSERT INTO users (subject, role, is_active, last_seen, created_at) VALUES (?, 'member', 1, ?, ?)",
      )
      .bind(ACTIVE_X, "2099-01-01T00:00:00Z", "2099-01-01T00:00:00Z")
      .run();
    await env.DB
      .prepare(
        "INSERT INTO users (subject, role, is_active, last_seen, created_at) VALUES (?, 'member', 1, ?, ?)",
      )
      .bind(OWNER_B, "2000-01-01T00:00:00Z", "2000-01-01T00:00:00Z")
      .run();
    // Distinct cached access tokens per subject so the bound subject is
    // observable via getAccessToken() with no upstream call.
    await cacheAccessToken(env, ACTIVE_X, "tok-X", 3600);
    await cacheAccessToken(env, OWNER_B, "tok-B", 3600);
  });

  afterEach(() => {
    __setWebhookReplanForTests(null);
  });

  it("uses owner B's credentials for both the calendar and notification providers", async () => {
    let captured:
      | { calendar: CalendarProvider; notify: NotificationProvider; accountEmail: string }
      | null = null;
    __setWebhookReplanForTests(async (args) => {
      captured = { calendar: args.calendar, notify: args.notify, accountEmail: args.accountEmail };
      return { kind: "no_diff" };
    });

    await defaultRunner(env, OWNER_B);

    expect(captured).not.toBeNull();
    expect(captured!.accountEmail).toBe(OWNER_B);

    const from = await (captured!.notify as unknown as FromIntrospect).getFrom();
    expect(from).toBe(OWNER_B);

    const token = await (captured!.calendar as unknown as TokenIntrospect).getAccessToken();
    expect(token).toBe("tok-B");
  });
});

// Delegated access §4.12 invariant 3 (plan internal design notes):
// a principal P who holds no grant of their own, with an active delegate D,
// replans through D's credential pointed at P's calendar, and P's mail goes
// through D's credential too (card T7, §4.7): From P's address when the probed
// mail route says D may send as P, else From D (P holding a grant is the
// first describe: From P, P's own token).
describe("defaultRunner under a delegated route", () => {
  const P = "exec@org";
  const D = "asst@org";
  const ON = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;

  beforeEach(async () => {
    for (const t of ["users", "identity_tokens", "delegations", "calendar_sync"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    for (const s of [P, D]) {
      await env.DB.prepare("INSERT INTO users (subject, role, is_active, created_at) VALUES (?, 'member', 1, ?)")
        .bind(s, "2026-01-01T00:00:00Z").run();
    }
    await storeIdentityTokens(env, D, {
      refreshToken: "r-D", accessToken: "a", expiresIn: 3600,
      scope: ["https://www.googleapis.com/auth/calendar.events", ...DELEGATION_SCOPES.google].join(" "),
    });
    await cacheAccessToken(env, D, "tok-D", 3600);
    await upsertDiscovered(env.DB, { owner: P, delegate: D, provider: "google", calendarTarget: "exec.cal@org", accessRole: "writer" });
  });

  afterEach(() => {
    __setWebhookReplanForTests(null);
  });

  it("fetches D's token, addresses P's calendar, keeps the replan on P; mail via D's token, From D (route not probed)", async () => {
    let captured:
      | { calendar: CalendarProvider; notify: NotificationProvider; accountEmail: string }
      | null = null;
    __setWebhookReplanForTests(async (args) => {
      captured = { calendar: args.calendar, notify: args.notify, accountEmail: args.accountEmail };
      return { kind: "no_diff" };
    });

    await defaultRunner(ON, P);

    expect(captured).not.toBeNull();
    expect(captured!.accountEmail).toBe(P);
    const calendar = captured!.calendar as unknown as TokenIntrospect & { calendarId: string; delegated: boolean };
    expect(await calendar.getAccessToken()).toBe("tok-D");
    expect(calendar.calendarId).toBe("exec.cal@org");
    expect(calendar.delegated).toBe(true);

    const notify = captured!.notify as unknown as FromIntrospect & TokenIntrospect;
    expect(await notify.getFrom()).toBe(D);
    expect(await notify.getAccessToken()).toBe("tok-D");
  });

  it("mail route 'principal': From is P's mailbox (the delegation's target), still D's token", async () => {
    await setMailRoute(env.DB, P, D, "principal");
    let captured: { notify: NotificationProvider } | null = null;
    __setWebhookReplanForTests(async (args) => {
      captured = { notify: args.notify };
      return { kind: "no_diff" };
    });
    await defaultRunner(ON, P);
    const notify = captured!.notify as unknown as FromIntrospect & TokenIntrospect;
    expect(await notify.getFrom()).toBe("exec.cal@org");
    expect(await notify.getAccessToken()).toBe("tok-D");
  });

  it("flag off: the same principal gets today's own provider, which has no credential", async () => {
    let captured: { calendar: CalendarProvider } | null = null;
    __setWebhookReplanForTests(async (args) => {
      captured = { calendar: args.calendar };
      return { kind: "no_diff" };
    });

    await defaultRunner({ ...env, DELEGATION_ENABLED: "false" } as Env, P);

    const calendar = captured!.calendar as unknown as TokenIntrospect & { calendarId: string };
    expect(calendar.calendarId).toBe("primary");
    await expect(calendar.getAccessToken()).rejects.toBeInstanceOf(IdentityCredentialMissingError);
  });
});
