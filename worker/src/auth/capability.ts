import type { Env } from "../env";
import { capabilityHmacKey } from "./crypto-keys";
import { identityAnchorTag } from "./identity-rebind";

export interface CapabilityWindow { start: string; end: string }

export interface AcceptCapabilityClaims {
  purpose: "accept";
  planHash: string;
  subject: string;
  exp: number;
  window?: CapabilityWindow;
  /** identityAnchorTag of the subject at mint time (auth/identity-rebind.ts).
   *  Absent only on links minted before it existed. */
  anchor?: string;
  /** Delegated access: the delegate whose gated commit mailed this link to
   *  themselves (planning/commit-confirm.ts). The link then works only while
   *  that delegation is active and the delegate an active member
   *  (planning/accept.ts acceptActorHolds). Absent on every other link. */
  actor?: string;
  // Absent on this variant, typed for property access without narrowing —
  // pre-existing accept-token call sites read `.pollId`-shaped fields never,
  // but this keeps the union ergonomic for callers that only check one field.
  pollId?: undefined;
  inviteeId?: undefined;
}
export interface PollCapabilityClaims {
  purpose: "poll-response";
  pollId: string;
  inviteeId: string;
  subject: string;
  exp: number;
  // Absent on this variant — see AcceptCapabilityClaims for why these are
  // declared (not just omitted): it lets un-narrowed reads of `.planHash` /
  // `.window` on a `CapabilityClaims` value type-check as `undefined` rather
  // than error, which is how existing accept-only call sites use this type.
  planHash?: undefined;
  window?: undefined;
}
// Organiser-scoped (not invitee-scoped, unlike PollCapabilityClaims): grants
// read-only access to one poll's status page for the subject it was minted
// for, via ?t= on GET /poll/:id/status (worker/src/polls/route.ts) as a
// browser-navigable alternative to that route's requireOwner bearer path.
export interface PollStatusCapabilityClaims {
  purpose: "poll-status";
  pollId: string;
  subject: string;
  exp: number;
  /** identityAnchorTag of the subject at mint time, as on accept links. */
  anchor?: string;
  inviteeId?: undefined;
  planHash?: undefined;
  window?: undefined;
}
// O9.1 agent-confirm: owner-scoped single-action grant. Lets the browser that
// holds the emailed link view (GET) and confirm (POST) exactly one
// pending_actions row, /confirm/{actionId} (worker/src/confirm/route.ts). The
// route also checks the row's owner_subject equals `subject`, and the row's
// CAS makes the grant single-use; the token itself is just the bearer of
// "this human may confirm this action until exp".
// Delegated access (plan §4.7): an act-as deferral's token names the ACTOR
// as `subject` (the human who confirms) and the owner whose row it is as
// `principal`; the route then checks the row's owner_subject = principal and
// actor_subject = subject. Absent on every self token.
export interface ConfirmActionCapabilityClaims {
  purpose: "confirm-action";
  actionId: string;
  subject: string;
  principal?: string;
  exp: number;
  planHash?: undefined;
  window?: undefined;
  pollId?: undefined;
  inviteeId?: undefined;
}
// Meeting find (plan internal design notes, D6, "API"): the
// opaque token findMeetingTime returns and bookMeetingTime redeems. It isn't
// stored, so it carries everything book needs to re-verify: the requester
// (`subject`), the sorted attendee addresses, the searched window, the
// duration and the option slots the find offered (book takes an index into
// `options`, so it can't be pointed at a slot the find didn't offer), plus
// `findId` (audit and the event's `optical_find` stamp) and `anchor`, the
// requester's identityAnchorTag at mint time, so an identity rebind kills it
// (meetingFindAnchorHolds; a claim-less token is refused).
export interface MeetingFindCapabilityClaims {
  purpose: "meeting-find";
  subject: string;
  attendees: string[];
  window: CapabilityWindow;
  durationMinutes: number;
  options: CapabilityWindow[];
  findId: string;
  anchor: string;
  /** Per option (same order as `options`), keyed by invitee address, the
   *  busy intervals `[start, end]` the find's free/busy read saw, clipped to
   *  that option: an Optical attendee's movable chunk or meeting, priced as
   *  churn, not a conflict. An absent key means free. Book refuses any busy
   *  over the slot these intervals don't cover. Untrusted shape on the way
   *  back in: book treats a malformed entry as "nothing known". */
  busyAtFind?: Array<Record<string, [string, string][]>>;
  exp: number;
  planHash?: undefined;
  pollId?: undefined;
  inviteeId?: undefined;
}
/** Lifetime of a meeting-find token: a code constant, like the plan's other
 *  meeting-find caps. Short, because book re-reads free/busy but not cost. */
export const MEETING_FIND_TOKEN_TTL_SECONDS = 900;

// Discriminated on `purpose` — callers must narrow before reading
// purpose-specific fields (see accept.ts for the established pattern).
export type CapabilityClaims =
  | AcceptCapabilityClaims
  | PollCapabilityClaims
  | PollStatusCapabilityClaims
  | ConfirmActionCapabilityClaims
  | MeetingFindCapabilityClaims;

// Signing inputs mirror the claims union minus `exp` (derived from ttlSeconds,
// or given absolutely as `expiresAt` for poll-response).
type AcceptCapabilityInput =
  { purpose: "accept"; planHash: string; subject: string; ttlSeconds: number; window?: CapabilityWindow; anchor?: string; actor?: string };
export type CapabilityInput =
  | AcceptCapabilityInput
  | PollResponseCapabilityInput
  | PollStatusCapabilityInput
  | { purpose: "confirm-action"; actionId: string; subject: string; principal?: string; ttlSeconds: number }
  | MeetingFindCapabilityInput;
/** `anchor` is required on every meeting-find token, whichever signer mints it.
 *  No `ttlSeconds`: the lifetime is always MEETING_FIND_TOKEN_TTL_SECONDS, a
 *  security property of the token (plan "Security"), so no caller can mint a
 *  longer one. */
export type MeetingFindCapabilityInput =
  Omit<MeetingFindCapabilityClaims, "exp" | "planHash" | "pollId" | "inviteeId">;
/** A poll-response token takes an absolute `expiresAt` (epoch seconds) rather
 *  than a ttl, so re-minting for an unchanged deadline signs identical claims
 *  (polls/invitee-token.ts). */
type PollResponseCapabilityInput = { purpose: "poll-response"; pollId: string; inviteeId: string; subject: string; expiresAt: number };
type PollStatusCapabilityInput = { purpose: "poll-status"; pollId: string; subject: string; ttlSeconds: number; anchor?: string };

/** Encoded in slices: spreading a large payload (a big meeting-find token)
 *  into one String.fromCharCode call overflows the call stack. */
export function b64url(bytes: Uint8Array): string {
  const SLICE = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += SLICE) bin += String.fromCharCode(...bytes.subarray(i, i + SLICE));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromB64url(s: string): Uint8Array {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
}
async function hmacKey(pepper: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`capability:${pepper}`));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signCapability(p: CapabilityInput, pepper: string): Promise<string> {
  const exp = p.purpose === "poll-response"
    ? p.expiresAt
    : Math.floor(Date.now() / 1000) + (p.purpose === "meeting-find" ? MEETING_FIND_TOKEN_TTL_SECONDS : p.ttlSeconds);
  const claims: CapabilityClaims =
    p.purpose === "accept"
      ? {
          purpose: "accept", planHash: p.planHash, subject: p.subject, exp,
          ...(p.window ? { window: p.window } : {}), ...(p.anchor !== undefined ? { anchor: p.anchor } : {}),
          ...(p.actor !== undefined ? { actor: p.actor } : {}),
        }
      : p.purpose === "poll-response"
        ? { purpose: "poll-response", pollId: p.pollId, inviteeId: p.inviteeId, subject: p.subject, exp }
        : p.purpose === "poll-status"
          ? { purpose: "poll-status", pollId: p.pollId, subject: p.subject, exp, ...(p.anchor !== undefined ? { anchor: p.anchor } : {}) }
          : p.purpose === "meeting-find"
            ? {
                purpose: "meeting-find", subject: p.subject, attendees: [...p.attendees].sort(),
                window: { start: p.window.start, end: p.window.end }, durationMinutes: p.durationMinutes,
                options: p.options.map((o) => ({ start: o.start, end: o.end })),
                findId: p.findId, anchor: p.anchor,
                ...(p.busyAtFind !== undefined ? { busyAtFind: structuredClone(p.busyAtFind) } : {}), exp,
              }
            : {
                purpose: "confirm-action", actionId: p.actionId, subject: p.subject,
                ...(p.principal !== undefined ? { principal: p.principal } : {}), exp,
              };
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(pepper), new TextEncoder().encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyCapability(token: string, pepper: string): Promise<CapabilityClaims | null> {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", await hmacKey(pepper), fromB64url(sig), new TextEncoder().encode(payload));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as CapabilityClaims;
    if (claims.exp < Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch { return null; }
}

/** verifyCapability narrowed to one purpose: a valid token minted for any
 *  other purpose is refused (null), so one capability can't stand in for
 *  another. */
export async function verifyCapabilityForPurpose<P extends CapabilityClaims["purpose"]>(
  token: string, pepper: string, purpose: P,
): Promise<Extract<CapabilityClaims, { purpose: P }> | null> {
  const claims = await verifyCapability(token, pepper);
  if (!claims || claims.purpose !== purpose) return null;
  return claims as Extract<CapabilityClaims, { purpose: P }>;
}

// Env-aware wrappers used by all call sites (accept.ts, google-calendar.ts,
// monday-resolve.ts). They read the purpose-specific HMAC key (Plan 4 brief E)
// via capabilityHmacKey(env), which defaults to TOKEN_HASH_PEPPER when HMAC_KEY
// is unset, so existing in-flight capability tokens stay verifiable.
// Every accept and poll-status link the worker mints carries its subject's
// identity anchor (identityAnchorTag), so the env-aware signer requires it.
export type EnvCapabilityInput =
  | Exclude<CapabilityInput, { purpose: "accept" | "poll-status" }>
  | (AcceptCapabilityInput & { anchor: string })
  | (PollStatusCapabilityInput & { anchor: string });

export function signCapabilityWithEnv(p: EnvCapabilityInput, env: Env): Promise<string> {
  return signCapability(p, capabilityHmacKey(env));
}

export function verifyCapabilityWithEnv(token: string, env: Env): Promise<CapabilityClaims | null> {
  return verifyCapability(token, capabilityHmacKey(env));
}

export function verifyMeetingFindCapabilityWithEnv(token: string, env: Env): Promise<MeetingFindCapabilityClaims | null> {
  return verifyCapabilityForPurpose(token, capabilityHmacKey(env), "meeting-find");
}

/** Whether a meeting-find token still speaks for its requester: its anchor
 *  claim matches the requester's current identityAnchorTag. Like the
 *  poll-status link (pollStatusLinkAnchorHolds) there's no claim-less
 *  transition: every meeting-find token was minted with one, so a token
 *  without it is refused. */
export async function meetingFindAnchorHolds(
  env: Env, claims: { subject: string; anchor?: string },
): Promise<boolean> {
  return claims.anchor !== undefined && claims.anchor === (await identityAnchorTag(env, claims.subject));
}
