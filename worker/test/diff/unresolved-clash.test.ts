// Card G13 (plan internal design notes G-D18,
// "Remedy for an unresolved clash"): the "<title>: unresolved_clash" warning
// a resolve puts in body.warnings reads, on every user-facing surface (the
// replan email and the accept page's render snapshot), as an "unresolved
// clash": it names the meeting, says no time this week works for everyone
// and gives the remedy. With MEETING_FIND_ENABLED off the remedy is only
// "book it again in another week and cancel this one". A plan with nothing
// else to accept is mailed as a notice with no Accept button.
import { describe, it, expect } from "vitest";
import { buildReplanEmailModel, unresolvedClashTitle, type ReplanEmailModel } from "../../src/diff/email-model";
import { UNRESOLVED_CLASH_CODE } from "../../src/group-moves/orchestrate";
import { humanizeWarning, renderDiffCalendarHtml, renderDiffPlaintext } from "../../src/diff/render-diff-calendar";
import { GmailDiffRenderer } from "../../src/diff/gmail-diff-renderer";
import { redactPrivate, redactRenderSnapshot } from "../../src/diff/redact-snapshot";
import type { PlanDiff } from "../../src/diff/compute-diff";

const TZ = "Australia/Sydney";
const WINDOW = { start: "2026-06-14T14:00:00Z", end: "2026-06-21T14:00:00Z" };
const CLASH = "Quarterly review: unresolved_clash";
const EMPTY_DIFF: PlanDiff = { moved: [], added: [], removed: [], dropped: [], isEmpty: true };

const WITH_FIND =
  "“Quarterly review” is an unresolved clash: no time this week works for everyone. " +
  "Book it again in another week with the same people and cancel this one, or ask your assistant to.";
const WITHOUT_FIND =
  "“Quarterly review” is an unresolved clash: no time this week works for everyone. " +
  "Book it again in another week and cancel this one.";

function model(warnings: string[], meetingFindEnabled?: boolean, diff: PlanDiff = EMPTY_DIFF): ReplanEmailModel {
  return buildReplanEmailModel({
    diff, titles: {}, priorEvents: [], proposedSchedule: [], externalEvents: [],
    window: WINDOW, tz: TZ, trigger: { kind: "webhook", inviteTitle: "manual replan", inviteOrganizedBySelf: true },
    warnings,
    ...(meetingFindEnabled !== undefined ? { meetingFindEnabled } : {}),
  });
}

describe("humanizeWarning: unresolved_clash (G-D18)", () => {
  it("names the meeting, says no time this week works for everyone, and gives the full remedy when the meeting find is on", () => {
    expect(humanizeWarning(CLASH, { meetingFind: true })).toBe(WITH_FIND);
  });

  it("MEETING_FIND_ENABLED off: only 'book it again in another week and cancel this one'", () => {
    expect(humanizeWarning(CLASH, { meetingFind: false })).toBe(WITHOUT_FIND);
    expect(humanizeWarning(CLASH)).toBe(WITHOUT_FIND);
  });

  it("matches the code the resolve writes (group-moves/orchestrate.ts)", () => {
    expect(unresolvedClashTitle(`Retro: ${UNRESOLVED_CLASH_CODE}`)).toBe("Retro");
    expect(unresolvedClashTitle("Retro: attendee_availability_unknown")).toBeNull();
    expect(unresolvedClashTitle(`: ${UNRESOLVED_CLASH_CODE}`)).toBeNull();
  });

  it("keeps a title that holds a colon", () => {
    expect(humanizeWarning("Sync: weekly: unresolved_clash", { meetingFind: false })).toContain("“Sync: weekly” is an unresolved clash");
  });

  it("a redacted private meeting reads as Busy", () => {
    expect(humanizeWarning("Busy: unresolved_clash")).toContain("“Busy” is an unresolved clash");
  });
});

describe("buildReplanEmailModel: the remedy follows MEETING_FIND_ENABLED", () => {
  it("flag on with a clash: the model says the find remedy applies", () => {
    expect(model([CLASH], true).meetingFindRemedy).toBe(true);
  });

  it("flag off, or no clash: the model carries nothing (today's model, byte for byte)", () => {
    expect(model([CLASH], false)).not.toHaveProperty("meetingFindRemedy");
    expect(model([CLASH])).not.toHaveProperty("meetingFindRemedy");
    expect(model(["Standup: attendee_availability_unknown"], true)).not.toHaveProperty("meetingFindRemedy");
    expect(model([], true)).not.toHaveProperty("meetingFindRemedy");
  });
});

describe("the accept page and email body (render-diff-calendar)", () => {
  const nonEmpty = (find: boolean): ReplanEmailModel => ({
    ...model([CLASH], find),
    isEmpty: false,
    days: [{
      date: "2026-06-15",
      before: [{ title: "BAS prep", start: "2026-06-15T01:30:00.000Z", end: "2026-06-15T03:30:00.000Z", role: "moved-from", origin: "task" }],
      after: [{ title: "BAS prep", start: "2026-06-15T04:45:00.000Z", end: "2026-06-15T06:45:00.000Z", role: "moved-to", movedFrom: "2026-06-15T01:30:00.000Z", origin: "task" }],
    }],
  });

  for (const find of [true, false]) {
    it(`a plan with other changes shows the clash in its warnings block (MEETING_FIND_ENABLED ${find ? "on" : "off"})`, () => {
      const html = renderDiffCalendarHtml(nonEmpty(find));
      const txt = renderDiffPlaintext(nonEmpty(find));
      expect(html).toContain("is an unresolved clash: no time this week works for everyone.");
      expect(txt).toContain(find ? WITH_FIND : WITHOUT_FIND);
      expect(html).not.toContain("unresolved_clash");
      expect(txt).not.toContain("unresolved_clash");
      expect(html.includes("ask your assistant to")).toBe(find);
      expect(txt.includes("ask your assistant to")).toBe(find);
      expect(html).toContain("Before you accept");
    });
  }

  it("a notice with nothing to accept is not headed 'Before you accept'", () => {
    const empty = model([CLASH], true);
    const html = renderDiffCalendarHtml(empty);
    const txt = renderDiffPlaintext(empty);
    expect(html).not.toContain("Before you accept");
    expect(txt).not.toContain("Before you accept");
    expect(html).toContain("Needs your attention");
    expect(txt).toContain("Needs your attention:");
    expect(txt).toContain(WITH_FIND);
  });
});

describe("GmailDiffRenderer: the empty-diff clash notice", () => {
  const renderer = new GmailDiffRenderer();

  it("has no Accept button or accept line, and its subject names the clash and the meeting", () => {
    const out = renderer.render(model([CLASH], false), { planHash: "abc1234def567" });
    expect(out.subject).toBe('Scheduler: unresolved clash for "Quarterly review"');
    expect(out.html).not.toContain("Accept this plan");
    expect(out.plaintext).not.toContain("Accept this plan");
    expect(out.plaintext).toContain(WITHOUT_FIND);
    expect(out.html).toContain("“Quarterly review” is an unresolved clash");
  });

  it("an empty diff never gets an Accept button, even when a link is passed", () => {
    const out = renderer.render(model([CLASH], true), { acceptUrl: "https://s.example.com/v1/plans/x/accept?t=T", planHash: "abc1234def567" });
    expect(out.html).not.toContain("Accept this plan");
    expect(out.plaintext).not.toContain("https://s.example.com/v1/plans/x/accept");
  });

  it("several clashes are all named in the subject; other warnings are not", () => {
    const out = renderer.render(model([CLASH, "Standup: attendee_availability_unknown", "Retro: unresolved_clash"]), { planHash: "abc1234def567" });
    expect(out.subject).toBe('Scheduler: unresolved clash for "Quarterly review", "Retro"');
  });

  it("a delegate's redacted copy names no private meeting in the subject", () => {
    const tagged = buildReplanEmailModel({
      diff: EMPTY_DIFF, titles: {}, priorEvents: [], proposedSchedule: [], externalEvents: [],
      window: WINDOW, tz: TZ, trigger: "monday-cron", warnings: [CLASH],
      privateTaskIds: [], privateWarnings: [CLASH],
    });
    const out = renderer.render(redactPrivate(tagged) as ReplanEmailModel, { planHash: "abc1234def567" });
    expect(out.subject).toBe('Scheduler: unresolved clash for "Busy"');
    expect(out.html).not.toContain("Quarterly review");
    expect(out.plaintext).not.toContain("Quarterly review");
  });

  it("a plan with other changes keeps today's subject and its Accept button; the body carries the clash", () => {
    const m: ReplanEmailModel = { ...model([CLASH], true), isEmpty: false, days: [] };
    const out = renderer.render(m, { acceptUrl: "https://s.example.com/v1/plans/x/accept?t=T", planHash: "abc1234def567" });
    expect(out.subject).toBe('Scheduler: replan for invite "manual replan" (abc1234)');
    expect(out.html).toContain("Accept this plan");
    expect(out.plaintext).toContain(WITH_FIND);
  });
});

describe("the API copy of a snapshot", () => {
  it("drops the internal remedy marker; the warning code stays", () => {
    const red = redactRenderSnapshot(model([CLASH], true)) as Record<string, unknown>;
    expect(red).not.toHaveProperty("meetingFindRemedy");
    expect(red.warnings).toEqual([CLASH]);
  });

  it("a delegate's redacted render keeps it, so their copy reads the same remedy", () => {
    expect((redactPrivate(model([CLASH], true)) as ReplanEmailModel).meetingFindRemedy).toBe(true);
  });
});
