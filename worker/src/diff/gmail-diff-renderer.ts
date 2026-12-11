import type { DiffEmailRenderer, RenderedEmail, RenderOpts } from "./diff-email-renderer";
import { unresolvedClashTitle, type ReplanEmailModel } from "./email-model";
import { renderDiffCalendarHtml, renderDiffPlaintext } from "./render-diff-calendar";
import { escAttr as esc } from "../util/html-escape";
import { flattenControl } from "../util/control-chars";
const shortHash = (h: string) => h.slice(0, 7);

/** The empty-diff unresolved-clash notice (G-D18) names the clash and the
 *  meetings: it has no plan to accept, so no hash. Titles come from the
 *  (possibly redacted) model's warnings, so a delegate's copy says "Busy". */
function clashNoticeSubject(model: ReplanEmailModel): string | null {
  if (!model.isEmpty) return null;
  const titles = (model.warnings ?? []).map(unresolvedClashTitle).filter((t): t is string => t !== null);
  if (titles.length === 0) return null;
  return `Scheduler: unresolved clash for ${titles.map((t) => `"${t}"`).join(", ")}`;
}

function subjectFor(model: ReplanEmailModel, planHash: string): string {
  const notice = clashNoticeSubject(model);
  if (notice !== null) return notice;
  if (typeof model.trigger === "object" && model.trigger.kind === "webhook") {
    return `Scheduler: replan for invite "${model.trigger.inviteTitle}" (${shortHash(planHash)})`;
  }
  if (model.trigger === "api") return `Scheduler: an AI agent asked to apply a plan (${shortHash(planHash)})`;
  return model.isEmpty
    ? `Scheduler: weekly plan unchanged (${shortHash(planHash)})`
    : `Scheduler: weekly replan ready (${shortHash(planHash)})`;
}

// O9.2: a plan an agent-confirm client asked to commit. Static copy only.
const AGENT_INTRO = "An AI agent connected to your Optical account asked to apply this plan to your calendar. Nothing changes until you accept it.";
// Delegated access: the same, mailed to a delegate acting for the owner.
const ownerIntro = (owner: string) =>
  `An AI agent connected to your Optical account asked to apply this plan to the calendar of ${flattenControl(owner).trim()}, which you manage. Nothing changes until you accept it.`;

const ctaButton = (url: string) =>
  `<div style="margin-top:18px"><a href="${esc(url)}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 24px;border-radius:6px">Accept this plan</a></div>`;

export class GmailDiffRenderer implements DiffEmailRenderer {
  render(model: ReplanEmailModel, opts: RenderOpts): RenderedEmail {
    // No Accept button on a plan with nothing to accept (G-D18's notice).
    const acceptUrl = opts.acceptUrl !== undefined && !model.isEmpty ? opts.acceptUrl : null;
    const introText = opts.forOwner ? ownerIntro(opts.forOwner) : model.trigger === "api" ? AGENT_INTRO : null;
    const body = (introText ? `<p style="font-size:14px;color:#202124;margin:0 0 12px">${esc(introText)}</p>` : "") +
      renderDiffCalendarHtml(model);
    const html =
      `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f8fc">` +
      `<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:8px;padding:24px">` +
      body + (acceptUrl !== null ? ctaButton(acceptUrl) : "") +
      `</div></body></html>`;
    const plaintext = `${introText ? `${introText}\n\n` : ""}${renderDiffPlaintext(model)}` +
      (acceptUrl !== null ? `\nAccept this plan: ${acceptUrl}` : "");
    return { subject: subjectFor(model, opts.planHash), plaintext, html };
  }
}
