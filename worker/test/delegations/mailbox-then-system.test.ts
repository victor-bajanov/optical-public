// The send ladder the delegation notices and the sign-in notice share: the
// recipient's own mailbox (when the caller has one to offer), then system
// mail. Each failed rung is reported to the caller's onFailure, which owns the
// log line (or rethrows); the helper itself logs nothing.
import { describe, it, expect, vi } from "vitest";
import { sendViaMailboxThenSystem } from "../../src/delegations/notices";
import type { NotificationProvider, PollEmail } from "../../src/providers/notification-provider";
import type { SystemMail, SystemMailer } from "../../src/mail/system-mailer";

const MAIL = { subject: "Subj", text: "Body line" };

function mailbox(fail?: Error) {
  const sent: PollEmail[] = [];
  const build = vi.fn(async (): Promise<NotificationProvider> => ({
    sendReplanNotification: async () => { throw new Error("unused"); },
    sendPollEmail: async (m: PollEmail) => {
      if (fail) throw fail;
      sent.push(m);
    },
  }));
  return { sent, build };
}

function system(result: { ok: boolean } | Error) {
  const sent: SystemMail[] = [];
  const factory = vi.fn((): SystemMailer => ({
    send: async (m: SystemMail) => {
      if (result instanceof Error) throw result;
      sent.push(m);
      return result as never;
    },
  }));
  return { sent, factory };
}

describe("sendViaMailboxThenSystem", () => {
  it("own mailbox first: To, subject, text and the html rendering; system untouched", async () => {
    const mb = mailbox();
    const sys = system({ ok: true });
    const onFailure = vi.fn();
    expect(await sendViaMailboxThenSystem({ to: "p@org.test", mail: MAIL, mailbox: mb.build, system: sys.factory, onFailure }))
      .toBe("own_mailbox");
    expect(mb.sent).toEqual([{ to: "p@org.test", subject: "Subj", text: "Body line", html: expect.stringContaining("Body line") }]);
    expect(sys.factory).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("no mailbox offered: system mail (To, subject, text only)", async () => {
    const sys = system({ ok: true });
    expect(await sendViaMailboxThenSystem({ to: "p@org.test", mail: MAIL, mailbox: null, system: sys.factory, onFailure: vi.fn() }))
      .toBe("system");
    expect(sys.sent).toEqual([{ to: "p@org.test", subject: "Subj", text: "Body line" }]);
  });

  it("a failed mailbox is reported as own_mailbox, then system mail is tried", async () => {
    const boom = new TypeError("x");
    const sys = system({ ok: true });
    const onFailure = vi.fn();
    expect(await sendViaMailboxThenSystem({ to: "p@org.test", mail: MAIL, mailbox: mailbox(boom).build, system: sys.factory, onFailure }))
      .toBe("system");
    expect(onFailure.mock.calls).toEqual([["own_mailbox", boom]]);
  });

  it("system not ok -> null with no failure reported; system throwing -> reported as system, null", async () => {
    const onFailure = vi.fn();
    expect(await sendViaMailboxThenSystem({ to: "p", mail: MAIL, mailbox: null, system: system({ ok: false }).factory, onFailure }))
      .toBeNull();
    expect(onFailure).not.toHaveBeenCalled();
    const boom = new Error("down");
    expect(await sendViaMailboxThenSystem({ to: "p", mail: MAIL, mailbox: null, system: system(boom).factory, onFailure }))
      .toBeNull();
    expect(onFailure.mock.calls).toEqual([["system", boom]]);
  });

  it("an onFailure that rethrows propagates", async () => {
    const boom = new Error("down");
    await expect(sendViaMailboxThenSystem({
      to: "p", mail: MAIL, mailbox: null, system: system(boom).factory, onFailure: (_c, e) => { throw e; },
    })).rejects.toBe(boom);
  });
});
