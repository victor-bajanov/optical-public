// Delegated access, card T8 (plan §4.7, §4.9, scenario H): the two lifecycle
// notices, sent through the same channel ladder as the discovery and
// access-lost notices. A principal is told their assistant was offboarded;
// a delegate is told their principal moved to the other provider.
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sendDelegationNotice } from "../../src/delegations/notices";
import { storeIdentityTokens } from "../../src/auth/identity-store";
import { upsertUser } from "../../src/db/users";
import type { NotificationProvider, PollEmail } from "../../src/providers/notification-provider";
import type { SystemMail } from "../../src/mail/system-mailer";
import type { Env } from "../../src/env";

const P = "exec@org.test";
const D = "asst@org.test";

function recordingMailbox() {
  const sent: Array<{ from: string; mail: PollEmail }> = [];
  const mailbox = vi.fn(async (_e: Env, subject: string): Promise<NotificationProvider> => ({
    sendReplanNotification: async () => { throw new Error("unused"); },
    sendPollEmail: async (mail: PollEmail) => { sent.push({ from: subject, mail }); },
  }));
  return { sent, mailbox };
}

beforeEach(async () => {
  for (const t of ["users", "identity_tokens", "delegations"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe("lifecycle delegation notices", () => {
  it("delegate_offboarded goes to the principal and names the delegate", async () => {
    const sent: SystemMail[] = [];
    const channel = await sendDelegationNotice(
      env as Env,
      { kind: "delegate_offboarded", to: "principal", principal: P, delegate: D },
      { mailbox: recordingMailbox().mailbox, system: () => ({ send: async (m: SystemMail) => { sent.push(m); return { ok: true }; } }) },
    );
    expect(channel).toBe("system");
    expect(sent).toEqual([expect.objectContaining({ to: P, subject: "An assistant no longer uses Optical" })]);
    expect(sent[0]!.text).toContain(`${D} no longer uses Optical`);
  });

  it("provider_mismatch goes to the delegate from their own mailbox and names the principal", async () => {
    await upsertUser(env.DB, D);
    await storeIdentityTokens(env, D, { refreshToken: "r", accessToken: "a", expiresIn: 3600, scope: "s" }, "google", "sub-d", D);
    const mb = recordingMailbox();
    const channel = await sendDelegationNotice(
      env as Env,
      { kind: "provider_mismatch", to: "delegate", principal: P, delegate: D },
      { mailbox: mb.mailbox, system: () => ({ send: async () => ({ ok: false }) }) },
    );
    expect(channel).toBe("own_mailbox");
    expect(mb.sent).toHaveLength(1);
    expect(mb.sent[0]!.from).toBe(D);
    expect(mb.sent[0]!.mail.to).toBe(D);
    expect(mb.sent[0]!.mail.text).toContain(`You can no longer act for ${P} in Optical`);
    expect(mb.sent[0]!.mail.text).toMatch(/different calendar provider/);
  });

  it("a never-signed-in Microsoft principal keyed on the UPN gets system mail at the anchored mailbox (code-review #4)", async () => {
    const U = "bob.smith@org.test";
    const M = "bob@org.test";
    await upsertUser(env.DB, U);
    await env.DB.prepare(
      `INSERT INTO delegations (owner_subject, delegate_subject, provider, calendar_target, status, access_role, principal_anchor, verified_at, created_at)
       VALUES (?, ?, 'microsoft', ?, 'active', 'write', 'tid:oid-bob', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    ).bind(U, D, M).run();
    const sent: SystemMail[] = [];
    const channel = await sendDelegationNotice(
      env as Env,
      { kind: "delegate_offboarded", to: "principal", principal: U, delegate: D },
      { mailbox: recordingMailbox().mailbox, system: () => ({ send: async (m: SystemMail) => { sent.push(m); return { ok: true }; } }) },
    );
    expect(channel).toBe("system");
    expect(sent).toEqual([expect.objectContaining({ to: M })]);
  });
});
