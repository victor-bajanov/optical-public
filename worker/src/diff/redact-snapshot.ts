/** Prompt-injection redaction for render snapshots returned to API clients
 *  (agentic-action inventory §6, mitigation d; card O9.6).
 *
 *  A render snapshot (the ReplanEmailModel persisted on proposed_plans) shows
 *  the titles of every calendar event around a change, including invites other
 *  people organise — text an attacker can write by sending the user an invite.
 *  An LLM agent reading getLatestProposedPlan or replanNow must not see that
 *  text, so the API copy replaces it with "Busy". The user's own task titles
 *  and their own events keep their titles.
 *
 *  Applied ONLY at the API boundary. The stored snapshot and the user's own
 *  email/accept page keep the real titles — this function never mutates its
 *  input.
 *
 *  Fail closed: an entry without a known first-party origin (snapshots
 *  persisted before origins existed) and a webhook trigger without positive
 *  self-organised provenance are redacted.
 *
 *  Delegated access, decision 37: redactPrivate (below) additionally turns
 *  the principal's PRIVATE events, tasks imported from them and their
 *  warnings into "Busy" for a delegate without private-event access; the
 *  privacy markers the model carries for it never reach an API copy. */
import type { EntryOrigin } from "./email-model";
import { mustIncludeDroppedWarning, parseMustIncludeDroppedWarning } from "../meetings/warnings";

export const REDACTED_TITLE = "Busy";

const KEEP: ReadonlySet<EntryOrigin | undefined> = new Set<EntryOrigin | undefined>(["task", "own_event"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function redactEntry(e: unknown): unknown {
  if (!isObj(e)) return e;
  return KEEP.has(e.origin as EntryOrigin | undefined) ? e : { ...e, title: REDACTED_TITLE };
}

function redactTrigger(t: unknown): unknown {
  if (!isObj(t) || t.kind !== "webhook") return t;
  return t.inviteOrganizedBySelf === true ? t : { ...t, inviteTitle: REDACTED_TITLE };
}

/** Apply `entry` to every before/after entry and `trigger` to the trigger. */
function mapSnapshot(
  snapshot: Obj, entry: (e: unknown) => unknown, trigger: (t: unknown) => unknown,
): Obj {
  const out: Obj = { ...snapshot };
  if ("trigger" in snapshot) out.trigger = trigger(snapshot.trigger);
  if (Array.isArray(snapshot.days)) {
    out.days = snapshot.days.map((d) => {
      if (!isObj(d)) return d;
      return {
        ...d,
        ...(Array.isArray(d.before) ? { before: d.before.map(entry) } : {}),
        ...(Array.isArray(d.after) ? { after: d.after.map(entry) } : {}),
      };
    });
  }
  return out;
}

const TITLE_CODE = /^[\s\S]*: ([a-z][a-z0-9_]*)$/;

/** Shape-aware, fail closed: "<meeting title>: <snake_code>" -> "Busy:
 *  <code>"; the must_include warning keeps its prose with Task "Busy";
 *  anything else -> "Busy". */
function redactWarning(w: unknown): unknown {
  if (typeof w !== "string") return w;
  const mi = parseMustIncludeDroppedWarning(w);
  if (mi) return mustIncludeDroppedWarning(REDACTED_TITLE, mi.priority);
  const m = TITLE_CODE.exec(w);
  return m ? `${REDACTED_TITLE}: ${m[1]}` : REDACTED_TITLE;
}

/** Decision 37: `warnings` with each one listed in `privateWarnings` (it
 *  names a private meeting) as "Busy: <code>". */
export function redactPrivateWarnings(warnings: readonly string[], privateWarnings: readonly string[]): string[] {
  const priv = new Set(privateWarnings);
  return warnings.map((w) => (priv.has(w) ? (redactWarning(w) as string) : w));
}

/**
 * Delegated access, decision 37 (card T13): the render a delegate WITHOUT
 * private-event access may read (the API copy under act-as, the accept page
 * and mail addressed to the delegate, mail sent through the delegate's
 * mailbox). Every private calendar event, every task imported from one (a
 * private owned meeting), a private trigger and the warnings naming a
 * private meeting read "Busy", whoever organises them. Others' public events
 * keep their titles here (a human reader with calendar access sees them
 * anyway); redactRenderSnapshot adds the O9.6 redaction for API callers.
 *
 * Fail closed on a snapshot built before privacy tagging (no privacyTagged):
 * nothing says what is private, so own events, meeting tasks, every webhook
 * trigger, every dropped task and every warning are redacted.
 * Never mutates its input.
 */
export function redactPrivate(snapshot: unknown): unknown {
  if (!isObj(snapshot)) return snapshot;
  const tagged = snapshot.privacyTagged === true;
  const isPrivateEntry = (e: Obj): boolean =>
    tagged ? e.private === true : e.origin !== "task" || e.isMeeting === true;
  const out = mapSnapshot(
    snapshot,
    (e) => (isObj(e) && isPrivateEntry(e) ? { ...e, title: REDACTED_TITLE } : e),
    (t) => {
      if (!isObj(t) || t.kind !== "webhook") return t;
      // Untagged: nothing says whether the trigger is private, so redact it.
      const priv = tagged ? t.invitePrivate === true : true;
      return priv ? { ...t, inviteTitle: REDACTED_TITLE } : t;
    },
  );
  if (Array.isArray(snapshot.dropped)) {
    out.dropped = snapshot.dropped.map((d) =>
      isObj(d) && (!tagged || d.private === true) ? { ...d, title: REDACTED_TITLE } : d);
  }
  if (Array.isArray(snapshot.warnings)) {
    const priv = new Set(Array.isArray(snapshot.privateWarnings) ? snapshot.privateWarnings : []);
    out.warnings = snapshot.warnings.map((w) => (!tagged || priv.has(w) ? redactWarning(w) : w));
  }
  // The marker list repeats the private warnings verbatim: never in the copy.
  delete out.privateWarnings;
  return out;
}

/** Drop the internal markers from an API copy: decision 37's privacy markers,
 *  so a self caller's response is exactly today's, and the unresolved-clash
 *  remedy choice (G-D18, render-only; the warning code itself stays). */
function stripPrivacyMarkers(snapshot: Obj): Obj {
  const { privacyTagged: _t, privateWarnings: _w, meetingFindRemedy: _r, ...rest } = snapshot;
  const strip = (e: unknown): unknown => {
    if (!isObj(e) || !("private" in e)) return e;
    const { private: _p, ...r } = e;
    return r;
  };
  const out = mapSnapshot(rest, strip, (t) => {
    if (!isObj(t) || !("invitePrivate" in t)) return t;
    const { invitePrivate: _p, ...r } = t;
    return r;
  });
  if (Array.isArray(rest.dropped)) out.dropped = rest.dropped.map(strip);
  return out;
}

export interface RedactOptions {
  /** Decision 37: the reader is a delegate without private-event access
   *  (diff/redact-snapshot.ts redactPrivate is applied too). */
  hidePrivate?: boolean;
}

export function redactRenderSnapshot(snapshot: unknown, opts: RedactOptions = {}): unknown {
  if (!isObj(snapshot)) return snapshot;
  const base = opts.hidePrivate ? (redactPrivate(snapshot) as Obj) : snapshot;
  return stripPrivacyMarkers(mapSnapshot(base, redactEntry, redactTrigger));
}
