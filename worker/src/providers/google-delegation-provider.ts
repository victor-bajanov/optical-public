// Delegated access, Google (plan internal design notes
// §4.5 and §4.7 step 3; decision 26: needs calendar.calendarlist, requested
// under DELEGATION_ENABLED). Every read runs with the account's own token.
//  - targeted verify: calendarList.get -> accessRole. When asked (`insert`)
//    and the calendar is not yet in the delegate's list,
//    calendarList.insert({id}) first; a calendar inserted that way and then
//    found not writable is removed again (code-review #10), so a refused
//    request leaves the delegate's list as it was. 404 = no access,
//    indistinguishable from "no such calendar".
//  - listing: calendarList.list(minAccessRole=writer). Never inserts.
//  - own identity: the identity provider's fetchIdentity (userinfo).
//  - send-as probe: users.settings.sendAs.list (gmail.settings.basic). The
//    target with verificationStatus "accepted" -> 'principal'; missing or
//    pending -> 'delegate' (Gmail would rewrite a From: P to D, spike S2); a
//    403 (the grant lacks the scope) -> 'delegate' with missingScope. No mail
//    is ever sent.
//  - private access (decision 37): the delegate's own accessRole already says
//    it (writer/owner vs writerWithoutPrivateAccess), so the principal-side
//    read answers "unknown" and makes no call.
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
import { googleErrorReasons, GOOGLE_RATE_LIMIT_REASONS } from "./google-calendar-provider";
import { gmailSendAsStatus } from "./gmail-notification-provider";

const GOOGLE_CALENDAR_LIST = "https://www.googleapis.com/calendar/v3/users/me/calendarList";
const ENTRY_FIELDS = "id,accessRole,timeZone,primary";

interface GoogleEntry { id?: string; accessRole?: string; timeZone?: string; primary?: boolean }

type Classified = "ok" | "not_found" | "conflict";

export interface GoogleDelegationProviderOptions {
  getAccessToken: TokenFetcher;
  /** The identity provider's fetchIdentity (userinfo). */
  fetchIdentity: (accessToken: string) => Promise<{ email: string; providerSubject: string }>;
  fetch?: typeof fetch;
}

export class GoogleDelegationProvider implements DelegationProvider {
  private readonly fetchFn: typeof fetch;
  private readonly call: (url: string, init?: RequestInit) => Promise<Response>;

  constructor(private readonly opts: GoogleDelegationProviderOptions) {
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
    this.call = delegateCaller(opts.getAccessToken, this.fetchFn);
  }

  /** Maps a response to ok / not_found / conflict, throwing for a missing
   *  scope (re-consent) and for anything that says nothing about access. */
  private async classify(res: Response): Promise<Classified> {
    if (res.ok) return "ok";
    if (res.status === 404) return "not_found";
    if (res.status === 409) return "conflict";
    if (res.status === 403) {
      const reasons = googleErrorReasons(await res.text());
      if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("insufficientPermissions")) {
        throw new DelegationScopeMissingError();
      }
      if (reasons.some((r) => GOOGLE_RATE_LIMIT_REASONS.has(r))) throw new DelegationVerifyError(403);
      return "not_found";
    }
    throw new DelegationVerifyError(res.status);
  }

  async verify(address: string, { insert }: { insert: boolean; expectAnchor?: string | null }): Promise<VerifyOutcome> {
    const call = this.call;
    const entryUrl = `${GOOGLE_CALENDAR_LIST}/${encodeURIComponent(address)}`;
    const get = () => call(`${entryUrl}?fields=${encodeURIComponent(ENTRY_FIELDS)}`);
    let res = await get();
    let c = await this.classify(res);
    // Inserted by THIS verify: a calendar the delegate already had in their
    // list is never added, and so never removed.
    let inserted = false;
    if (c === "not_found" && insert) {
      const ins = await call(GOOGLE_CALENDAR_LIST, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: address }),
      });
      const added = await this.classify(ins);
      if (added === "not_found") return { kind: "not_found" };
      // 409: already in the list after all (a race): not ours to remove.
      inserted = added === "ok";
      res = await get();
      c = await this.classify(res);
    }
    if (c === "not_found") return { kind: "not_found" };
    if (c === "conflict") throw new DelegationVerifyError(409);
    const entry = (await res.json()) as GoogleEntry;
    // The delegate's own primary calendar is never someone else's.
    if (entry.primary === true) return { kind: "not_found" };
    const role = entry.accessRole ?? "";
    if (!isWritableRole(role)) {
      // A refused request leaves the delegate's list as it found it
      // (code-review #10). Best-effort: a failed removal changes nothing
      // about the answer.
      if (inserted) {
        try {
          await call(entryUrl, { method: "DELETE" });
        } catch {
          // DelegationVerifyError("network"): the entry stays, as before the fix.
        }
      }
      return { kind: "not_writable", accessRole: role };
    }
    return { kind: "writable", accessRole: role, calendarTarget: entry.id ?? address, timeZone: entry.timeZone ?? null };
  }

  async list(): Promise<ListedCalendar[]> {
    const out: ListedCalendar[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const u = new URL(GOOGLE_CALENDAR_LIST);
      u.searchParams.set("minAccessRole", "writer");
      u.searchParams.set("showHidden", "true");
      u.searchParams.set("maxResults", "250");
      u.searchParams.set("fields", `nextPageToken,items(${ENTRY_FIELDS})`);
      if (pageToken) u.searchParams.set("pageToken", pageToken);
      const res = await this.call(u.toString());
      if ((await this.classify(res)) !== "ok") throw new DelegationVerifyError(res.status);
      const body = (await res.json()) as { items?: GoogleEntry[]; nextPageToken?: string };
      for (const e of body.items ?? []) {
        if (!e.id) continue;
        out.push({ calendarTarget: e.id, accessRole: e.accessRole ?? "", primary: e.primary === true });
      }
      pageToken = body.nextPageToken;
      if (!pageToken) return out;
    }
    return out;
  }

  /** One token fetch, handed to userinfo; no 401 retry. */
  async readOwnIdentity(): Promise<PrincipalIdentity | null> {
    return await this.opts.fetchIdentity(await this.opts.getAccessToken());
  }

  /** Never sends mail: `_mail` is not called. */
  async probeSendAs(target: string, _mail: () => Promise<ProbeMail>): Promise<SendAsProbe> {
    const status = await gmailSendAsStatus({ getAccessToken: this.opts.getAccessToken, fetch: this.fetchFn }, target);
    return {
      route: status === "accepted" ? "principal" : "delegate",
      reason: status,
      ...(status === "scope_missing" ? { missingScope: "gmail.settings.basic" } : {}),
    };
  }

  /** Never a call: Google's delegate-side accessRole is the whole answer. */
  async readDelegatePrivateAccess(_delegateAddresses: readonly string[]): Promise<PrivateAccessVerdict> {
    return "unknown";
  }
}
