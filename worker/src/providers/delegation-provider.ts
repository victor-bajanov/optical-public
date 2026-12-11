// Delegated access, the provider-side view of calendar sharing (plan
// internal design notes §4.5; the interface from plan
// internal design notes "Chosen shape").
// What the provider says one ACCOUNT may do with other people's calendars,
// and who that account is, always read through that account's OWN stored
// credential (never a credential route: §4.12 invariant 1). Optical keeps no
// authority of its own; a delegation row is only ever written from one of
// these readings. Implemented per provider in
// providers/{google,microsoft}-delegation-provider.ts and built by the
// factory (index-providers.ts delegationProviderFor); core code sees only
// this file.
import type { DelegationAccessRole, DelegationMailRoute } from "../db/delegations";
import type { ProviderName } from "./provider-name";
import { RefreshGrantRejectedError } from "../auth/identity-provider";
import { IdentityCredentialMissingError } from "../auth/identity-store";
// Used only inside accountToken's catch, so the import cycle through the
// factory (index-providers builds the delegation providers) is never read
// at module evaluation.
import { ProviderDisabledError } from "../index-providers";

export type TokenFetcher = (opts?: { forceRefresh?: boolean }) => Promise<string>;

/** Who an address names in a provider directory (Microsoft today), as the
 *  delegate's directory read reports it now. Every address is normalised
 *  (trimmed, lower-case). */
export interface DirectoryPrincipal {
  /** "<tid>:<oid>": the immutable anchor, same shape as identity_tokens
   *  .provider_subject for a Microsoft sign-in (decision 19). */
  anchor: string;
  mail: string | null;
  /** Every address naming this object: mail, UPN, the calendar's
   *  owner.address. Mail and UPN of one anchor are one identity. */
  addresses: string[];
  /** The subject a never-signed-in principal is keyed on: mail when it is on
   *  the UPN's (tenant-verified) domain, else the UPN (decision 19). */
  predictedSubject: string;
}

export type VerifyOutcome =
  | {
    kind: "writable"; accessRole: DelegationAccessRole; calendarTarget: string; timeZone: string | null;
    /** Directory-anchored providers (Microsoft) only: the directory object
     *  the address resolved to. */
    principal?: DirectoryPrincipal;
  }
  | { kind: "not_writable"; accessRole: string }
  | { kind: "not_found" };

/** One entry of the delegate's own calendar list, unfiltered. */
export interface ListedCalendar {
  calendarTarget: string;
  accessRole: string;
  /** The delegate's own primary calendar. */
  primary: boolean;
}

/** `providerSubject` null: this read cannot report it (Microsoft); the stored
 *  provider subject is then checked against the directory anchor. */
export interface PrincipalIdentity { email: string; providerSubject: string | null }

/** The message a send-as probe sends, when the provider's probe is a real
 *  send (Microsoft). */
export interface ProbeMail { subject: string; text: string; html: string }

/** A send-as probe's answer: the route to store and the reason (logged as
 *  `probe_${reason}`). `missingScope` is set when the grant lacks the scope
 *  the probe needs (Google: "gmail.settings.basic"). */
export interface SendAsProbe { route: DelegationMailRoute; reason: string; missingScope?: string }

export interface DelegationVerifier {
  /** Can the delegate write `address`'s primary calendar? `insert` first adds
   *  it to the delegate's calendar list (a request naming that principal);
   *  a re-check of a row must not, or it would undo the delegate removing
   *  the calendar (plan §4.2 scenario F). `expectAnchor` (a re-check of a
   *  Microsoft row: its principal_anchor) answers not_found when the address
   *  now names another directory object; Google ignores it. */
  verify(address: string, opts: { insert: boolean; expectAnchor?: string | null }): Promise<VerifyOutcome>;
  /** The delegate's calendar list, writer-or-better entries. Never inserts. */
  list(): Promise<ListedCalendar[]>;
}

/** Does a principal's own sharing give a delegate private-event access
 *  (decision 37)? "unknown": this provider never answers it this way (Google:
 *  the delegate's own accessRole already says it). */
export type PrivateAccessVerdict = "granted" | "denied" | "unknown";

/** One account's provider-side view of calendar sharing, always through that
 *  account's OWN stored credential (never a credential route). */
export interface DelegationProvider extends DelegationVerifier {
  /** The account's own identity as its provider reports it now. null =
   *  "cannot confirm" (Microsoft 403/404). Token errors propagate unchanged. */
  readOwnIdentity(): Promise<PrincipalIdentity | null>;
  /** Can this account send as `target`? Google: settings.sendAs.list (no
   *  mail sent, `mail` never called); Microsoft: a real self-addressed
   *  sendMail as `target`, saveToSentItems false. Anything that says nothing
   *  about the route throws (the caller logs mail_route_probe_failed). */
  probeSendAs(target: string, mail: () => Promise<ProbeMail>): Promise<SendAsProbe>;
  /** Built for the PRINCIPAL (their own credential): does their own sharing
   *  give one of `delegateAddresses` private-event access? Addresses are
   *  compared normalised (trimmed, lower-case). Google: "unknown" with no
   *  call. Microsoft: "granted" or "denied", never "unknown"; a read that
   *  says nothing (non-2xx after the one 401 refresh, network) throws
   *  DelegationVerifyError, as does a token failure that says nothing about
   *  the grant (accountToken); a rejected, missing or disabled grant
   *  propagates unchanged. */
  readDelegatePrivateAccess(delegateAddresses: readonly string[]): Promise<PrivateAccessVerdict>;
}

/** The delegate's stored grant lacks the scope the read needs
 *  (calendar.calendarlist): they re-consent by signing in again. */
export class DelegationScopeMissingError extends Error {
  readonly code = "reconsent_required" as const;
  constructor() {
    super("delegation_scope_missing");
    this.name = "DelegationScopeMissingError";
  }
}

/** A failure that says nothing about access (rate limit, 5xx, network,
 *  unexpected status): the caller must not flip or refuse on it. */
export class DelegationVerifyError extends Error {
  constructor(readonly status: number | "network" | "identity" | "token", options?: { cause?: unknown }) {
    super(`delegation_verify_failed: ${status}`, options);
    this.name = "DelegationVerifyError";
  }
}

/** No verification branch for a provider: API callers answer 409
 *  provider_unsupported. Both providers have one since card T12; kept so a
 *  future provider fails closed. */
export class ProviderUnsupportedError extends Error {
  readonly code = "provider_unsupported" as const;
  constructor(readonly provider: ProviderName) {
    super("provider_unsupported");
    this.name = "ProviderUnsupportedError";
  }
}

const WRITABLE_ROLES: ReadonlySet<string> = new Set(["writer", "owner", "writerWithoutPrivateAccess", "write", "write_private"]);

/** Roles that let the delegate run the calendar: Google accessRole writer,
 *  owner, writerWithoutPrivateAccess (decision 16); Microsoft canEdit, read
 *  as write and stored as write or write_private (the private half settled
 *  from the principal's own sharing: delegations/access-role.ts). */
export function isWritableRole(role: string | null | undefined): role is DelegationAccessRole {
  return typeof role === "string" && WRITABLE_ROLES.has(role);
}

/** The account's token. A failure that says something about the grant (the
 *  IdP rejected it, it is missing, the provider is switched off) passes
 *  through for the caller to act on; any other (the IdP's 5xx, a network
 *  error, a KV/D1 hiccup) says nothing about access:
 *  DelegationVerifyError("token"), so act-as answers 503 act_as_verify_failed
 *  and the daily pass skips the row, rather than a 500. */
async function accountToken(getToken: TokenFetcher, forceRefresh: boolean): Promise<string> {
  try {
    return await getToken(forceRefresh ? { forceRefresh: true } : undefined);
  } catch (e) {
    if (e instanceof RefreshGrantRejectedError || e instanceof IdentityCredentialMissingError || e instanceof ProviderDisabledError) throw e;
    // Logged by error name only (a message can carry an address or the IdP's
    // body), so a permanent failure (invalid_client after a secret rotation,
    // a decrypt failure) behind an endless 503 is still visible.
    console.warn("delegation_verify_token_failed", { error: e instanceof Error ? e.name : "unknown" });
    throw new DelegationVerifyError("token", { cause: e });
  }
}

/** One authenticated call with the account's token, retried once with a
 *  force-refreshed token on a 401. A network failure, or a token failure that
 *  says nothing about the grant (accountToken), says nothing about access:
 *  DelegationVerifyError. */
export function delegateCaller(getToken: TokenFetcher, fetchFn: typeof fetch) {
  return async function call(url: string, init: RequestInit = {}): Promise<Response> {
    const once = async (forceRefresh: boolean) => {
      const token = await accountToken(getToken, forceRefresh);
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      try {
        return await fetchFn(url, { ...init, headers });
      } catch {
        throw new DelegationVerifyError("network");
      }
    };
    const res = await once(false);
    return res.status === 401 ? once(true) : res;
  };
}
