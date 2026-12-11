import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { ownerNotificationEmail } from "../../src/db/owner-email";

async function seed(subject: string, loginEmail: string | null): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO identity_tokens (account_email, refresh_token_encrypted, scopes, updated_at, provider, provider_subject, login_email) VALUES (?,?,?,?,?,?,?)",
  ).bind(subject, "ct", "s", "2026-01-01T00:00:00.000Z", "google", `sub-${subject}`, loginEmail).run();
}

async function delegation(owner: string, opts: {
  delegate?: string; provider?: "google" | "microsoft"; target: string; anchor?: string | null;
  status?: "active" | "access_lost"; verifiedAt?: string | null;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, access_role, principal_anchor, verified_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(
    owner, opts.delegate ?? "asst@example.com", opts.provider ?? "microsoft", opts.target, opts.status ?? "active", "write",
    opts.anchor === undefined ? "tid:oid-bob" : opts.anchor, opts.verifiedAt === undefined ? "2026-11-01T00:00:00.000Z" : opts.verifiedAt,
    "2026-11-01T00:00:00.000Z",
  ).run();
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM identity_tokens").run();
  await env.DB.prepare("DELETE FROM delegations").run();
});

describe("ownerNotificationEmail", () => {
  it("returns the latest verified login email, not the (possibly reassigned) subject", async () => {
    await seed("alice@example.com", "alice.smith@example.org");
    expect(await ownerNotificationEmail(env.DB, "alice@example.com")).toBe("alice.smith@example.org");
  });

  it("falls back to the subject when login_email is NULL (not signed in since 0046)", async () => {
    await seed("legacy@example.com", null);
    expect(await ownerNotificationEmail(env.DB, "legacy@example.com")).toBe("legacy@example.com");
  });

  it("falls back to the subject when login_email is empty", async () => {
    await seed("blank@example.com", "");
    expect(await ownerNotificationEmail(env.DB, "blank@example.com")).toBe("blank@example.com");
  });

  it("falls back to the subject when there is no identity_tokens row", async () => {
    expect(await ownerNotificationEmail(env.DB, "ghost@example.com")).toBe("ghost@example.com");
  });

  it("reads only the subject's own row", async () => {
    await seed("bob@example.com", "bob.new@example.org");
    await seed("carol@example.com", "carol.new@example.org");
    expect(await ownerNotificationEmail(env.DB, "carol@example.com")).toBe("carol.new@example.org");
  });

  // Code-review #4: a Microsoft principal who never signed in and is keyed on
  // their UPN has no identity_tokens row; their mail goes to the mailbox an
  // anchored delegation verified (calendar_target), not to the UPN.
  describe("never-signed-in Microsoft principal (no identity_tokens row)", () => {
    const U = "bob.smith@example.com";
    const M = "bob@example.com";

    it("falls back to the anchored Microsoft delegation's mailbox", async () => {
      await delegation(U, { target: M });
      expect(await ownerNotificationEmail(env.DB, U)).toBe(M);
    });

    it("an identity_tokens row with login_email NULL still gives the subject (no delegation read)", async () => {
      await seed(U, null);
      await delegation(U, { target: M });
      expect(await ownerNotificationEmail(env.DB, U)).toBe(U);
    });

    it("an active row wins over a newer access_lost one", async () => {
      await delegation(U, { target: M, delegate: "a1@example.com", verifiedAt: "2026-10-01T00:00:00.000Z" });
      await delegation(U, { target: "stale@example.com", delegate: "a2@example.com", status: "access_lost", verifiedAt: "2026-11-01T00:00:00.000Z" });
      expect(await ownerNotificationEmail(env.DB, U)).toBe(M);
    });

    it("among rows of one status, the newest verified_at wins", async () => {
      await delegation(U, { target: "older@example.com", delegate: "a1@example.com", verifiedAt: "2026-10-01T00:00:00.000Z" });
      await delegation(U, { target: M, delegate: "a2@example.com", verifiedAt: "2026-11-01T00:00:00.000Z" });
      expect(await ownerNotificationEmail(env.DB, U)).toBe(M);
    });

    it("a Google delegation or an unanchored Microsoft one is not used: the subject", async () => {
      await delegation(U, { target: M, provider: "google", anchor: null, delegate: "a1@example.com" });
      await delegation(U, { target: M, anchor: null, delegate: "a2@example.com" });
      expect(await ownerNotificationEmail(env.DB, U)).toBe(U);
    });
  });
});
