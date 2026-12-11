import type { ProviderName } from "../providers/provider-name";

/**
 * Delegated access (plan internal design notes §4.10):
 * the provider scopes a DELEGATE's grant must carry before the credential
 * route uses it to reach a principal's calendar. The one definition: each
 * identity provider appends its set to its request under DELEGATION_ENABLED,
 * scope-check.ts therefore requires it at the callback, and
 * grantHasDelegationScopes checks a stored grant against it. The request and
 * the stored-grant check read this same list, so a scope the provider never
 * requests can never be required of a grant (code-review F3).
 *
 * - google (decision 26): calendar.events already covers every calendar the
 *   user can write, but calendarList.get/insert (discovery, verification,
 *   re-adding a removed calendar) needs calendar.calendarlist (spike S1:
 *   403 ACCESS_TOKEN_SCOPE_INSUFFICIENT without it); gmail.settings.basic
 *   reads the delegate's send-as aliases for mail routing.
 * - microsoft (card T12; delegated permissions only, no admin consent):
 *   Calendars.ReadWrite.Shared reaches /users/{principal}/calendar and its
 *   events; User.ReadBasic.All reads GET /users/{principal} for the
 *   principal's immutable anchor (decision 19). No Mail.Send.Shared
 *   (decision 28): mail as the principal goes through the delegate's own
 *   POST /me/sendMail under Mail.Send, the only route spike S3 saw work.
 */
export const DELEGATION_SCOPES: Readonly<Record<ProviderName, readonly string[]>> = {
  google: [
    "https://www.googleapis.com/auth/calendar.calendarlist",
    "https://www.googleapis.com/auth/gmail.settings.basic",
  ],
  microsoft: [
    "https://graph.microsoft.com/Calendars.ReadWrite.Shared",
    "https://graph.microsoft.com/User.ReadBasic.All",
  ],
};
