// Delegated access, Microsoft (plan internal design notes
// card T12 and §4.7 step 3; Calendars.ReadWrite.Shared and
// User.ReadBasic.All, requested under DELEGATION_ENABLED). Every read runs
// with the account's own token.
//  - targeted verify: GET /users/{address}?$select=id,mail,userPrincipalName
//    (falling back to a `mail eq` filter for a mailbox address that is not the
//    UPN) gives the principal's directory object; its anchor is
//    "<delegate's tid>:<id>" (decision 19: a delegate reaches a calendar in
//    their own tenant only), the same shape as a Microsoft provider_subject.
//    Then GET /users/{id}/calendar -> canEdit (required: "write");
//    owner.address is the mailbox the delegation's calendar_target records.
//    canViewPrivateItems is not read: it does not track the role the
//    principal gives (a live probe on a work tenant, 2026-11-04), so the
//    delegate-side reading never says write_private. 403/404 = not
//    found, except a directory 403 Authorization_RequestDenied (the grant
//    lacks User.ReadBasic.All), which is a re-consent. Graph has no
//    "insert": a delegate's list shows a shared calendar only once they
//    accept the invitation (spike S3), and the targeted read works without
//    it.
//  - listing: GET /me/calendars (owner.address, canEdit). Never writes. A
//    shared entry is a saved link in the account's mailbox whose canEdit
//    outlives the owner's removal of the permission (live, 2026-11-05), so
//    each writable non-default entry is confirmed with GET
//    /users/{owner}/calendar; a 403/404 leaves it out of the list.
//  - own identity: GET /me/calendar's owner.address, the mailbox the
//    account's own token reaches. Optical requests no User.Read and a refresh
//    returns no id_token, so the token cannot report tid:oid itself;
//    discovery checks the stored provider subject against the anchor the
//    delegate's directory read gave (same tenant). A 403/404 is "cannot
//    confirm".
//  - send-as probe: POST /me/sendMail with message.from = the target, To the
//    target's own mailbox, not saved to the account's Sent Items. 2xx ->
//    'principal'; 403 ErrorSendAsDenied or 404 ErrorItemNotFound ->
//    'delegate' (no mail route, decision 28). Built here, never through the
//    capped notification factory: it is self-addressed and exempt.
//  - private access (decision 37), built for the PRINCIPAL: GET
//    /me/calendar/calendarPermissions with their own token (one 401 refresh,
//    @odata.nextLink for at most 10 pages). "granted" when an entry whose
//    emailAddress.address (normalised) is one of the delegate's addresses
//    has role delegateWithPrivateEventAccess; "denied" otherwise (any other
//    role, not listed, past the page cap). Core turns that into the stored
//    role (delegations/access-role.ts, providerTraits privateAccess).
import {
  delegateCaller,
  DelegationScopeMissingError,
  DelegationVerifyError,
  isWritableRole,
  type DelegationProvider,
  type ListedCalendar,
  type PrincipalIdentity,
  type PrivateAccessVerdict,
  type ProbeMail,
  type SendAsProbe,
  type TokenFetcher,
  type VerifyOutcome,
} from "./delegation-provider";
import { MicrosoftGraphNotificationProvider, SendAsDeniedError } from "./microsoft-graph-notification-provider";
import { normaliseAddress } from "../util/address";

const GRAPH = "https://graph.microsoft.com/v1.0";
const GRAPH_USER_FIELDS = "id,mail,userPrincipalName";

interface GraphUser { id?: string; mail?: string | null; userPrincipalName?: string | null }
interface GraphCalendar {
  canEdit?: boolean; isDefaultCalendar?: boolean;
  owner?: { name?: string; address?: string | null } | null;
}
interface GraphCalendarPermission { role?: string; emailAddress?: { address?: string | null } | null }

/** The calendarPermission role that shows a delegate the principal's
 *  private events. */
const PRIVATE_DELEGATE_ROLE = "delegateWithPrivateEventAccess";
/** Pages of calendarPermissions read before answering "denied". */
const PERMISSION_PAGES = 10;

function lower(a: string | null | undefined): string | null {
  return normaliseAddress(a ?? "") || null;
}

function graphRole(c: GraphCalendar): string {
  return c.canEdit === true ? "write" : "read";
}

/** A Graph read that says nothing about access (rate limit, 5xx, an
 *  unexpected status) is DelegationVerifyError; 403/404 are "not found". */
function graphNotFound(res: Response): boolean {
  if (res.ok) return false;
  if (res.status === 403 || res.status === 404) return true;
  throw new DelegationVerifyError(res.status);
}

/** A directory read (GET /users/...) refused for a missing permission
 *  (403 Authorization_RequestDenied: User.ReadBasic.All not granted) is a
 *  re-consent, never "not found"; any other answer as graphNotFound. */
async function directoryNotFound(res: Response): Promise<boolean> {
  if (res.status === 403) {
    let code = "";
    try {
      code = ((await res.clone().json()) as { error?: { code?: string } }).error?.code ?? "";
    } catch {
      // not JSON: an ordinary 403
    }
    if (code === "Authorization_RequestDenied") throw new DelegationScopeMissingError();
  }
  return graphNotFound(res);
}

/** The domain of an address, lower-case ("" when there is none). */
function domainOf(a: string): string {
  return a.slice(a.lastIndexOf("@") + 1);
}

/** OData string literal: a single quote is doubled. */
function odataString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export interface MicrosoftDelegationProviderOptions {
  getAccessToken: TokenFetcher;
  /** The account's own stored provider_subject ("<tid>:<oid>"), for verify:
   *  its tenant qualifies the principal's object id, and its object is never
   *  a principal. Null (a grant from before migration 0037 that no sign-in
   *  has backfilled) cannot anchor anyone. */
  delegateAnchor: () => Promise<string | null>;
  fetch?: typeof fetch;
}

export class MicrosoftDelegationProvider implements DelegationProvider {
  private readonly fetchFn: typeof fetch;
  private readonly call: (url: string, init?: RequestInit) => Promise<Response>;

  constructor(private readonly opts: MicrosoftDelegationProviderOptions) {
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
    this.call = delegateCaller(opts.getAccessToken, this.fetchFn);
  }

  /** The directory object `address` names: by id-or-UPN, else the one user
   *  whose mail is the address (a mailbox address that is not the UPN). Two
   *  mail matches are never guessed between. */
  private async directoryUser(address: string): Promise<GraphUser | null> {
    const res = await this.call(`${GRAPH}/users/${encodeURIComponent(address)}?$select=${GRAPH_USER_FIELDS}`);
    if (!(await directoryNotFound(res))) return (await res.json()) as GraphUser;
    const u = new URL(`${GRAPH}/users`);
    u.searchParams.set("$filter", `mail eq ${odataString(address)}`);
    u.searchParams.set("$select", GRAPH_USER_FIELDS);
    u.searchParams.set("$top", "2");
    const q = await this.call(u.toString());
    if (await directoryNotFound(q)) return null;
    const found = ((await q.json()) as { value?: GraphUser[] }).value ?? [];
    return found.length === 1 ? found[0]! : null;
  }

  async verify(address: string, { expectAnchor }: { insert: boolean; expectAnchor?: string | null }): Promise<VerifyOutcome> {
    const own = await this.opts.delegateAnchor();
    const tid = own?.split(":")[0];
    if (!own || !tid) throw new DelegationVerifyError("identity");
    const user = await this.directoryUser(address);
    const upn = lower(user?.userPrincipalName);
    // A guest (#EXT# UPN) is someone else's account seen from this tenant:
    // never a principal (the identity provider refuses guests too).
    if (!user?.id || !upn || upn.includes("#ext#")) return { kind: "not_found" };
    const anchor = `${tid}:${user.id}`;
    if (anchor === own) return { kind: "not_found" };
    if (expectAnchor && anchor !== expectAnchor) return { kind: "not_found" };

    const res = await this.call(`${GRAPH}/users/${encodeURIComponent(user.id)}/calendar?$select=canEdit,owner`);
    if (graphNotFound(res)) return { kind: "not_found" };
    const cal = (await res.json()) as GraphCalendar;
    const role = graphRole(cal);
    if (!isWritableRole(role)) return { kind: "not_writable", accessRole: role };
    const mail = lower(user.mail);
    const mailbox = lower(cal.owner?.address) ?? mail ?? upn;
    const addresses = [...new Set([mail, upn, mailbox].filter((a): a is string => !!a))];
    return {
      kind: "writable", accessRole: role, calendarTarget: mailbox, timeZone: null,
      // Mail is admin-settable and, unlike the UPN, need not be on a domain
      // the tenant verified: it keys a new principal only when it is on the
      // UPN's domain (review fix 1), else the UPN does.
      principal: {
        anchor, mail, addresses,
        predictedSubject: mail && domainOf(mail) === domainOf(upn) ? mail : upn,
      },
    };
  }

  async list(): Promise<ListedCalendar[]> {
    const out: ListedCalendar[] = [];
    let url: string | undefined =
      `${GRAPH}/me/calendars?$select=name,canEdit,owner,isDefaultCalendar&$top=100`;
    for (let page = 0; page < 50 && url; page++) {
      const res = await this.call(url);
      if (!res.ok) throw new DelegationVerifyError(res.status);
      const body = (await res.json()) as { value?: GraphCalendar[]; "@odata.nextLink"?: string };
      for (const c of body.value ?? []) {
        const target = lower(c.owner?.address);
        if (!target) continue;
        const primary = c.isDefaultCalendar === true;
        // A shared entry is a saved link in the account's own mailbox, and
        // its canEdit survives the owner removing the permission (live,
        // 2026-11-05): confirm a writable one against the owner's calendar.
        // Refused: left out, so the listing re-verifies the pair and marks
        // it lost.
        let role = graphRole(c);
        if (!primary && isWritableRole(role)) {
          const live = await this.liveRole(target);
          if (live === null) continue;
          role = live;
        }
        out.push({ calendarTarget: target, accessRole: role, primary });
      }
      url = body["@odata.nextLink"];
    }
    return out;
  }

  /** The account's role on `owner`'s calendar right now (GET
   *  /users/{owner}/calendar), null when Graph refuses it (403/404). */
  private async liveRole(owner: string): Promise<string | null> {
    const res = await this.call(`${GRAPH}/users/${encodeURIComponent(owner)}/calendar?$select=canEdit,owner`);
    if (graphNotFound(res)) return null;
    return graphRole((await res.json()) as GraphCalendar);
  }

  /** One token fetch, then GET /me/calendar?$select=owner; no 401 retry. */
  async readOwnIdentity(): Promise<PrincipalIdentity | null> {
    const token = await this.opts.getAccessToken();
    let res: Response;
    try {
      res = await this.fetchFn(`${GRAPH}/me/calendar?$select=owner`, { headers: { authorization: `Bearer ${token}` } });
    } catch {
      throw new DelegationVerifyError("network");
    }
    if (res.status === 403 || res.status === 404) return null;
    if (!res.ok) throw new DelegationVerifyError(res.status);
    const address = ((await res.json()) as { owner?: { address?: string | null } }).owner?.address;
    return address ? { email: address, providerSubject: null } : null;
  }

  async probeSendAs(target: string, mail: () => Promise<ProbeMail>): Promise<SendAsProbe> {
    try {
      await new MicrosoftGraphNotificationProvider({
        getAccessToken: this.opts.getAccessToken, fetch: this.fetchFn, from: async () => target, saveToSentItems: false,
      }).sendPollEmail({ to: target, ...(await mail()) });
      return { route: "principal", reason: "send_as_ok" };
    } catch (e) {
      if (!(e instanceof SendAsDeniedError)) throw e;
      return { route: "delegate", reason: "send_as_denied" };
    }
  }

  async readDelegatePrivateAccess(delegateAddresses: readonly string[]): Promise<PrivateAccessVerdict> {
    const wanted = new Set(delegateAddresses.map((a) => normaliseAddress(a)).filter((a) => a !== ""));
    let url: string | undefined = `${GRAPH}/me/calendar/calendarPermissions`;
    for (let page = 0; page < PERMISSION_PAGES && url; page++) {
      const res = await this.call(url);
      if (!res.ok) throw new DelegationVerifyError(res.status);
      const body = (await res.json()) as { value?: GraphCalendarPermission[]; "@odata.nextLink"?: string };
      for (const p of body.value ?? []) {
        const address = lower(p.emailAddress?.address);
        if (address && wanted.has(address) && p.role === PRIVATE_DELEGATE_ROLE) return "granted";
      }
      url = body["@odata.nextLink"];
    }
    return "denied";
  }
}
