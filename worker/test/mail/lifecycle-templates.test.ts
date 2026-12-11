import { describe, it, expect } from "vitest";
import {
  retentionWarningEmail,
  retentionDeletedEmail,
  accountDeletedEmail,
  formatDeletionDate,
  delegationDiscoveredEmail,
  delegationAccessLostToPrincipalEmail,
  delegationAccessLostToDelegateEmail,
  delegationSentViaFooter,
  delegationDelegateOffboardedEmail,
  delegationProviderMismatchEmail,
  delegationSignInNoticeEmail,
  lifecycleMailHtml,
} from "../../src/mail/lifecycle-templates";

// Hosted-trial O10b: lifecycle mail sent through the first-party SystemMailer.
// Plain text, no links that track, no operator name (deployment-neutral).
describe("lifecycle templates", () => {
  const DELETION = new Date("2026-10-23T04:00:00.000Z");

  it("formats the deletion date as a UTC calendar date", () => {
    expect(formatDeletionDate(DELETION)).toBe("23 October 2026");
    // 23:30 UTC is still the 23rd in UTC whatever the runtime's local zone.
    expect(formatDeletionDate(new Date("2026-10-23T23:30:00.000Z"))).toBe("23 October 2026");
  });

  it("the warning names the concrete date and how to keep the data", () => {
    const m = retentionWarningEmail({ deletionDate: DELETION, retentionDays: 90 });
    expect(m.subject).toBe("Your Optical data will be deleted on 23 October 2026");
    expect(m.text).toContain("your Optical data will be deleted on 23 October 2026");
    expect(m.text).toContain("sign in or use it to keep it");
    expect(m.text).toContain("90 days");
    expect(m.subject).not.toMatch(/[\r\n]/);
  });

  it("the warning is plain text with no URLs (nothing to track)", () => {
    const m = retentionWarningEmail({ deletionDate: DELETION, retentionDays: 90 });
    expect(m.text).not.toMatch(/https?:\/\//i);
    expect(m.text).not.toMatch(/<[a-z]/i);
  });

  it("adds the deployment label when one is configured, and stays neutral without it", () => {
    const labelled = retentionWarningEmail({ deletionDate: DELETION, retentionDays: 90, deploymentLabel: "Optical trial" });
    expect(labelled.text).toContain("Optical trial");
    const plain = retentionWarningEmail({ deletionDate: DELETION, retentionDays: 90, deploymentLabel: "  " });
    expect(plain.text).not.toContain("()");
  });

  it("the deletion notice says the data is gone", () => {
    const m = retentionDeletedEmail({ retentionDays: 90 });
    expect(m.subject).toBe("Your Optical data has been deleted");
    expect(m.text).toContain("90 days");
    expect(m.text).not.toMatch(/https?:\/\//i);
  });

  it("the retention deletion notice discloses what is kept (O14 #9)", () => {
    const m = retentionDeletedEmail({ retentionDays: 90 });
    expect(m.text).toContain("deactivated record");
    expect(m.text).toContain("email address");
    expect(m.text).toContain("audit log entries");
  });

  it("the self-serve deletion confirmation says what went and what is kept", () => {
    const m = accountDeletedEmail({});
    expect(m.subject).toBe("Your Optical account has been deleted");
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text).toContain("has been deleted, as you asked");
    expect(m.text).toContain("tasks, plans and settings");
    // Keep-and-disclose (plan O2 open question): the deactivated users row and
    // the audit log keep the email address, and the mail says so.
    expect(m.text).toContain("email address");
    expect(m.text).toContain("audit log entries");
    // Only UPCOMING Optical work blocks are swept (offboard.ts isSchedulerOwned
    // + horizon); past ones and booked/moved meetings stay (O14 #9).
    expect(m.text).toContain("Upcoming work blocks");
    expect(m.text).toContain("past ones");
    expect(m.text).toContain("meetings booked or moved through Optical");
    expect(m.text).not.toContain("Events Optical had placed on your calendar were removed");
    // The upstream grant may outlive us (Microsoft has no per-app revoke).
    expect(m.text).toMatch(/Google or Microsoft account/);
    expect(m.text).not.toMatch(/https?:\/\//i);
    expect(m.text).not.toMatch(/<[a-z]/i);
  });

  // Decision F: name what the kept record holds (not "only the email") and
  // how long it lives: DELETED_ACCOUNT_RETENTION_DAYS when set, else no end date.
  describe.each([
    ["retention deletion notice", (n?: number | null) => retentionDeletedEmail({ retentionDays: 90, purgeAfterDays: n })],
    ["self-serve deletion confirmation", (n?: number | null) => accountDeletedEmail({ purgeAfterDays: n })],
  ])("%s: what is kept and for how long", (_name, mail) => {
    it("lists the kept record's contents: email address, role and dates", () => {
      const t = mail(30).text;
      expect(t).toContain("which holds your email address, your role and account dates (such as when it was created, last used and deleted)");
      expect(t).not.toMatch(/holds your email address[.,] and audit/);
    });

    it("with a purge window, says the record is deleted and the address pseudonymised after N days", () => {
      const t = mail(30).text;
      expect(t).toContain("Both are kept for 30 days after the deletion. Then the record is deleted and your email address in the audit log entries is replaced by an anonymous identifier.");
      expect(t).not.toContain("no set end date");
    });

    it("without one (null, 0 or omitted), says there is no set end date", () => {
      for (const n of [null, 0, undefined]) {
        const t = mail(n).text;
        expect(t, `purgeAfterDays=${n}`).toContain("Both are kept with no set end date.");
        expect(t).not.toContain("anonymous identifier");
      }
    });

    it("pluralises a one-day window correctly", () => {
      expect(mail(1).text).toContain("Both are kept for 1 day after the deletion.");
    });
  });

  it("the deletion confirmation names the deployment when labelled", () => {
    expect(accountDeletedEmail({ deploymentLabel: "trial" }).text).toContain("Optical (trial)");
    expect(accountDeletedEmail({ deploymentLabel: " " }).text).not.toContain("()");
  });
});

// Delegated access (plan internal design notes §4.7):
// the provider's sharing is the delegation (decision 1), so the notices say
// who can act, what that covers, and that ending it happens where the
// calendar was shared. Link-free plain text, like every lifecycle mail.
describe("delegation notices", () => {
  const DELEGATE = "asst@org.test";
  const PRINCIPAL = "exec@org.test";
  const all = () => [
    delegationDiscoveredEmail({ delegate: DELEGATE }),
    delegationAccessLostToPrincipalEmail({ delegate: DELEGATE }),
    delegationAccessLostToDelegateEmail({ principal: PRINCIPAL }),
    delegationDelegateOffboardedEmail({ delegate: DELEGATE }),
    delegationProviderMismatchEmail({ principal: PRINCIPAL }),
    delegationSignInNoticeEmail({ delegates: [DELEGATE, "second@org.test"] }),
  ];

  it("the discovery notice names the delegate, what they can do, and how to stop it", () => {
    const m = delegationDiscoveredEmail({ delegate: DELEGATE });
    expect(m.text).toContain(`${DELEGATE} can now run your week in Optical through the calendar you shared`);
    expect(m.text).toMatch(/remove them from the calendar's sharing to stop/i);
    // What it covers (decision 1's accepted trade-off): mail goes from the
    // principal's mailbox without a further click.
    expect(m.text).toMatch(/your calendar/);
    expect(m.text).toMatch(/mail/i);
    expect(m.text).toMatch(/Google Calendar or Outlook/);
  });

  it("the access-lost notices say who lost access and how to restore it", () => {
    const p = delegationAccessLostToPrincipalEmail({ delegate: DELEGATE });
    expect(p.text).toContain(`${DELEGATE} can no longer act for you in Optical`);
    const d = delegationAccessLostToDelegateEmail({ principal: PRINCIPAL });
    expect(d.text).toContain(`You can no longer act for ${PRINCIPAL} in Optical`);
    expect(d.text).toMatch(/share (it|the calendar) with you again/);
  });

  it("card T8: the delegate-offboarded notice tells the principal their assistant left and their sharing is unchanged", () => {
    const m = delegationDelegateOffboardedEmail({ delegate: DELEGATE });
    expect(m.text).toContain(`${DELEGATE} no longer uses Optical`);
    expect(m.text).toMatch(/sharing settings are exactly as you left them/);
    expect(m.text).toMatch(/Google Calendar or Outlook/);
  });

  it("card T8: the provider-mismatch notice tells the delegate the principal moved provider", () => {
    const m = delegationProviderMismatchEmail({ principal: PRINCIPAL });
    expect(m.text).toContain(`You can no longer act for ${PRINCIPAL} in Optical`);
    expect(m.text).toMatch(/different calendar provider/);
  });

  // Invariant 9 / decision 1: every sign-in of a principal with an active
  // pair reminds them who can act for them, and how to stop it.
  it("the sign-in notice lists every active delegate, what they can do, and how to stop it", () => {
    const m = delegationSignInNoticeEmail({ delegates: [DELEGATE, "second@org.test"] });
    expect(m.subject).toBe("Who can act for you in Optical");
    const lines = m.text.split("\n");
    expect(lines).toContain(`- ${DELEGATE}`);
    expect(lines).toContain("- second@org.test");
    expect(lines.indexOf(`- ${DELEGATE}`)).toBeLessThan(lines.indexOf("- second@org.test"));
    expect(m.text).toMatch(/can act for you in Optical/);
    expect(m.text).toMatch(/your calendar/);
    expect(m.text).toMatch(/mail/i);
    expect(m.text).toMatch(/remove them from your calendar's sharing in Google Calendar or Outlook/);
    expect(m.text).toMatch(/each time you sign in/);
  });

  it("the sign-in notice flattens control characters in each listed address", () => {
    const m = delegationSignInNoticeEmail({ delegates: ["evil@x.test\r\nBcc: victim@y.test"] });
    expect(m.text).not.toContain("\r");
    expect(m.text).not.toContain("evil@x.test\nBcc");
  });

  it("subjects carry no address and no line breaks; bodies have no links or markup", () => {
    for (const m of all()) {
      expect(m.subject).not.toContain("@");
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(m.text).not.toMatch(/https?:\/\//i);
      expect(m.text).not.toMatch(/<[a-z]/i);
    }
  });

  it("control characters in an address can't break the body's lines", () => {
    const m = delegationDiscoveredEmail({ delegate: "evil@x.test\r\nBcc: victim@y.test" });
    expect(m.text).not.toContain("\r");
    expect(m.text).not.toContain("evil@x.test\nBcc");
  });

  it("names the deployment when labelled", () => {
    expect(delegationDiscoveredEmail({ delegate: DELEGATE, deploymentLabel: "dev" }).text).toContain("Optical (dev)");
  });

  it("the footer for mail sent through a delegate's credential names both", () => {
    expect(delegationSentViaFooter({ principal: PRINCIPAL, delegate: DELEGATE }))
      .toBe(`Sent by Optical for ${PRINCIPAL} via ${DELEGATE}`);
  });

  it("lifecycleMailHtml escapes the text into paragraphs", () => {
    const html = lifecycleMailHtml({ subject: "s", text: "a <b>\n\nc & d" });
    expect(html).toBe("<p>a &lt;b&gt;</p><p>c &amp; d</p>");
  });

  it("lifecycleMailHtml uses the repo's one escaping policy (escText): ' and \" are escaped too", () => {
    expect(lifecycleMailHtml({ subject: "s", text: `O'Brien "x"` })).toBe("<p>O&#39;Brien &quot;x&quot;</p>");
  });
});
