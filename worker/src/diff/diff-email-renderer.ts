import type { ReplanEmailModel } from "./email-model";

export interface RenderedEmail { subject: string; plaintext: string; html: string }
export interface RenderOpts {
  /** The plan's capability accept link. Absent for the empty-diff
   *  unresolved-clash notice (G-D18), which has nothing to accept: the email
   *  then has no Accept button. */
  acceptUrl?: string;
  planHash: string;
  /** Delegated access: the owner whose plan this is, when the email goes to
   *  someone acting for them (a delegate's gated commit). */
  forOwner?: string;
}

export interface DiffEmailRenderer {
  render(model: ReplanEmailModel, opts: RenderOpts): RenderedEmail;
}
