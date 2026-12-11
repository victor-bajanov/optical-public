// Delegated access, decision 37 (card T13): who may see the principal's
// private events. The principal's own sharing decides, never the credential
// that read the calendar.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import type { Env } from "../../src/env";
import { upsertDiscovered, setStatus, type DelegationAccessRole } from "../../src/db/delegations";
import {
  hasPrivateAccess, actorSeesPrivate, viewerSeesPrivate, everyDelegateSeesPrivate,
} from "../../src/delegations/private-access";
import { DELEGATION_TEST_ALLOWLIST } from "../fixtures/delegation-env";

const P = "exec@org";
const D = "assistant@org";
const D2 = "assistant2@org";
const T0 = new Date("2026-11-01T00:00:00.000Z");
const on = { ...env, DELEGATION_ENABLED: "true", MEMBERSHIP_ALLOWLIST: DELEGATION_TEST_ALLOWLIST } as Env;
const off = { ...env, DELEGATION_ENABLED: "false" } as Env;

async function seedRow(delegate: string, accessRole: DelegationAccessRole, provider: "google" | "microsoft" = "google") {
  await upsertDiscovered(env.DB, { owner: P, delegate, provider, calendarTarget: P, accessRole }, T0);
}

async function seedGrant(subject: string, credential = "enc") {
  await env.DB.prepare(
    "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider) VALUES (?,?,?,?,?)",
  ).bind(subject, credential, "s", T0.toISOString(), "google").run();
}

beforeEach(async () => {
  for (const t of ["delegations", "users", "identity_tokens"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe("hasPrivateAccess", () => {
  it.each([
    ["writer", true],
    ["owner", true],
    ["write_private", true],
    ["writerWithoutPrivateAccess", false],
    ["write", false],
    ["reader", false],
    ["freeBusyReader", false],
    ["", false],
    [null, false],
    [undefined, false],
  ])("%s -> %s (unknown and null fail closed)", (role, expected) => {
    expect(hasPrivateAccess(role as string | null | undefined)).toBe(expected);
  });
});

describe("actorSeesPrivate", () => {
  it("the owner always sees their own private events, with no read", async () => {
    expect(await actorSeesPrivate(env.DB, P, P)).toBe(true);
  });

  it.each([
    ["writer", "google", true],
    ["owner", "google", true],
    ["writerWithoutPrivateAccess", "google", false],
    ["write_private", "microsoft", true],
    ["write", "microsoft", false],
  ] as const)("a delegate whose stored role is %s (%s) -> %s", async (role, provider, expected) => {
    await seedRow(D, role, provider);
    expect(await actorSeesPrivate(env.DB, P, D)).toBe(expected);
  });

  it("no row (or a null role) fails closed", async () => {
    expect(await actorSeesPrivate(env.DB, P, D)).toBe(false);
    await seedRow(D, "writer");
    await env.DB.prepare("UPDATE delegations SET access_role = NULL").run();
    expect(await actorSeesPrivate(env.DB, P, D)).toBe(false);
  });
});

describe("viewerSeesPrivate (who may read a render about the owner)", () => {
  it("a named viewer other than the owner is the actor's own role", async () => {
    await seedRow(D, "writerWithoutPrivateAccess");
    await seedRow(D2, "writer");
    expect(await viewerSeesPrivate(on, P, D)).toBe(false);
    expect(await viewerSeesPrivate(on, P, D2)).toBe(true);
    expect(await viewerSeesPrivate(on, P, P)).toBe(true);
  });

  it("owner-addressed with the flag off: today's (true), no delegations read", async () => {
    await seedRow(D, "writerWithoutPrivateAccess");
    expect(await viewerSeesPrivate(off, P, undefined)).toBe(true);
  });

  it("owner-addressed while the owner holds a grant: their own mailbox, true", async () => {
    await seedGrant(P);
    await seedRow(D, "writerWithoutPrivateAccess");
    expect(await viewerSeesPrivate(on, P, undefined)).toBe(true);
  });

  it("owner-addressed with no grant: the mail went through a delegate, so every delegate must see private", async () => {
    await seedRow(D, "writer");
    expect(await viewerSeesPrivate(on, P, undefined)).toBe(true);
    await seedRow(D2, "writerWithoutPrivateAccess");
    expect(await viewerSeesPrivate(on, P, undefined)).toBe(false);
  });

  it("a wiped credential is no grant", async () => {
    await env.DB.prepare(
      "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider) VALUES (?,X'',?,?,?)",
    ).bind(P, "s", T0.toISOString(), "google").run();
    await seedRow(D, "write", "microsoft");
    expect(await viewerSeesPrivate(on, P, undefined)).toBe(false);
  });
});

describe("everyDelegateSeesPrivate", () => {
  it("flag off: true with no read", async () => {
    await seedRow(D, "writerWithoutPrivateAccess");
    expect(await everyDelegateSeesPrivate(off, P)).toBe(true);
  });

  it("no delegates, or all with private access: true", async () => {
    expect(await everyDelegateSeesPrivate(on, P)).toBe(true);
    await seedRow(D, "writer");
    await seedRow(D2, "write_private", "microsoft");
    expect(await everyDelegateSeesPrivate(on, P)).toBe(true);
  });

  it("any delegate without it, active or access_lost (they may still hold what they were given): false", async () => {
    await seedRow(D, "writer");
    await seedRow(D2, "writerWithoutPrivateAccess");
    await setStatus(env.DB, P, D2, "active", "access_lost", T0);
    expect(await everyDelegateSeesPrivate(on, P)).toBe(false);
  });
});
