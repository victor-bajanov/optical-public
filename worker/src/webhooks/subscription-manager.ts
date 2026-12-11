import type { CalendarProvider } from "../providers/calendar-provider";
import { getCalendarSync, casCalendarSyncChannel, casCalendarSyncChannelExpiry, PRIMARY_CALENDAR_ID } from "../db/calendar-sync";
import { requireOwner } from "../db/d1";
import { IdentityCredentialMissingError } from "../auth/identity-store";

// 48h, not 24h: the renewal cron runs daily, so a 24h threshold gives exactly
// one shot at renewing before expiry — a single failed run goes dark. 48h means
// two consecutive runs must fail before pushes stop.
const RENEW_THRESHOLD_MS = 48 * 3600 * 1000;

export interface EnsureSubscriptionArgs {
  db: D1Database;
  ownerSubject: string;
  calendar: CalendarProvider;
  callbackUrl: string;
  now?: Date;
  // Bypasses the freshness gate ONLY — a lifecycle notification (Graph
  // reauthorizationRequired/subscriptionRemoved/missed) proves the stored
  // expiry is stale even when it looks far off, so the caller re-ensures
  // unconditionally. Does NOT change the renew-then-rotate order below:
  // in-place renewal is still attempted first (correct for
  // reauthorizationRequired — the subscription itself is still there, it
  // just needs re-authing), and only falls through to a full rotate on
  // renew failure (the path subscriptionRemoved takes, since renewing a
  // subscription Graph has already deleted 404s).
  force?: boolean;
  /** The subject whose credential `calendar` was built for (delegated access
   *  §4.6; default: the owner). A stored channel armed by another credential
   *  (calendar_sync.credential_subject, NULL ≡ owner) is rotated however
   *  fresh it is, and the CAS records this one. */
  credentialSubject?: string;
  /** The owner's calendar through ONE named earlier credential, to stop a
   *  channel that credential armed (only it can stop it). Absent, such a
   *  channel is left to expire (logged). In production the credential-
   *  pinning factory of index-providers (webhooks/principal-subscription.ts). */
  calendarForCredential?: (credentialSubject: string) => Promise<CalendarProvider>;
  /** Rotate even a fresh channel, never renewing in place, and null the sync
   *  token: the delegation's calendar_target moved, so the channel and the
   *  token belong to the old address. */
  rotate?: boolean;
}

export interface EnsureSubscriptionResult {
  subscribed: boolean;
}

function generateChannelToken(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += b.toString(16).padStart(2, "0");
  return s;
}

// Stop a channel no calendar_sync row references any more. Best-effort: a
// failed stop leaves the channel to expire. Meanwhile its pushes get 404
// unknown_channel on Google, and the Microsoft webhook answers 202 and drops
// them. The logged ids are what the /admin/stop-channel one-shot needs.
async function stopBestEffort(calendar: CalendarProvider, channelId: string, resourceId: string): Promise<void> {
  try {
    await calendar.stopChannel(channelId, resourceId);
  } catch (e) {
    console.warn("ensureSubscription: stopChannel failed (continuing)", {
      channelId,
      resourceId,
      error: String(e),
    });
  }
}

/** Stop the channel the row stored before this rotation, with the credential
 *  that armed it. Same credential: `calendar`. Another credential: through
 *  `calendarForCredential`; when that credential has no grant left (or no
 *  factory was given) the stop is skipped and logged with the ids, and the
 *  channel dies at expiry (its pushes then hit a row whose channel_id moved
 *  on: 404 unknown_channel / a dropped Graph notification). Never throws. */
async function stopPrior(
  args: EnsureSubscriptionArgs, priorCredential: string, credential: string, channelId: string, resourceId: string,
): Promise<void> {
  if (priorCredential === credential) {
    await stopBestEffort(args.calendar, channelId, resourceId);
    return;
  }
  if (!args.calendarForCredential) {
    console.warn("channel_stop_skipped", { reason: "no_prior_credential_provider", channelId, resourceId });
    return;
  }
  let prior: CalendarProvider;
  try {
    prior = await args.calendarForCredential(priorCredential);
  } catch (e) {
    console.warn("channel_stop_skipped", {
      reason: e instanceof IdentityCredentialMissingError ? "credential_missing" : "provider_unavailable", channelId, resourceId,
    });
    return;
  }
  await stopBestEffort(prior, channelId, resourceId);
}

export async function ensureSubscription(args: EnsureSubscriptionArgs): Promise<EnsureSubscriptionResult> {
  const { db, calendar, callbackUrl } = args;
  const owner = requireOwner(args.ownerSubject);
  const credential = requireOwner(args.credentialSubject ?? owner);
  const now = args.now ?? new Date();
  const existing = await getCalendarSync(db, owner, PRIMARY_CALENDAR_ID);
  const priorCredential = existing?.credential_subject ?? owner;
  const credentialChanged = !!existing?.channel_id && priorCredential !== credential;

  const expiresAt = existing?.channel_expires_at ? Date.parse(existing.channel_expires_at) : 0;
  const needSubscribe =
    args.force === true ||
    args.rotate === true ||
    credentialChanged ||
    !existing ||
    !existing.channel_id ||
    !existing.channel_expires_at ||
    expiresAt - now.getTime() < RENEW_THRESHOLD_MS ||
    existing.channel_callback_url !== callbackUrl;

  if (!needSubscribe) return { subscribed: false };

  // In-place renewal (Microsoft): PATCH the existing subscription instead of
  // rotating. Only when the channel exists, the callback is unchanged, and the
  // provider supports it. Failure (expired server-side, 404) falls through to
  // the rotate path below, which always works.
  //
  // Also force the full rotate path once a week (UTC Sunday), even when
  // renewal would otherwise succeed: an in-place renew keeps the same
  // channel_token/clientState forever, so without this the webhook secret
  // would never rotate.
  //
  // Never across a credential change or a forced rotate: the subscription
  // belongs to the prior credential or watches the old calendar_target.
  const forceWeeklyRotate = now.getUTCDay() === 0;
  if (
    !forceWeeklyRotate &&
    !credentialChanged &&
    args.rotate !== true &&
    existing?.channel_id &&
    existing.channel_callback_url === callbackUrl &&
    typeof calendar.renewSubscription === "function"
  ) {
    try {
      const renewed = await calendar.renewSubscription(existing.channel_id);
      // Update-only CAS on the renewed channel id: an offboard that deleted
      // the row while the renew was in flight must not be undone by an
      // insert, and a channel a concurrent rotation stored keeps its own
      // expiry. Refused, the renewed channel is no longer referenced by any
      // row, so stop it (best-effort, like the rotate path's loser below).
      const stored = await casCalendarSyncChannelExpiry(
        db, owner, PRIMARY_CALENDAR_ID, existing.channel_id, renewed.expiresAt,
      );
      if (!stored) {
        console.warn("ensureSubscription: renewed channel no longer stored, stopping it", {
          channelId: existing.channel_id,
        });
        await stopBestEffort(calendar, existing.channel_id, existing.channel_resource_id ?? "");
        return { subscribed: false };
      }
      return { subscribed: true };
    } catch (e) {
      console.warn("ensureSubscription: renew failed, rotating", {
        channelId: existing.channel_id, error: String(e),
      });
    }
  }

  const priorChannelId = existing?.channel_id ?? null;
  const priorResourceId = existing?.channel_resource_id ?? null;
  if (credentialChanged) {
    console.info("subscription_credential_changed", {
      from: priorCredential === owner ? "own" : "delegate",
      to: credential === owner ? "own" : "delegate",
    });
  }

  const token = generateChannelToken();
  const sub = await calendar.subscribeToChanges(callbackUrl, token);
  // Log the new channelId immediately, before the D1 write below — if that
  // write throws, the just-created Graph subscription is otherwise orphaned
  // (no D1 row references it) with no trail to find it by; this log line is
  // what makes it recoverable via the /admin/stop-channel one-shot.
  console.info("ensureSubscription: new subscription created", { channelId: sub.channelId });
  // Compare-and-set on the channel_id read above. Two writers can race here
  // (a sign-in's waitUntil against the daily sweep, two quick sign-ins): both
  // saw the same channel and both created one. Only the first write lands;
  // the loser stops its own channel, or it would stay live until expiry with
  // no row referencing it, and leaves the prior channel to the winner. The
  // write is also refused when the subject no longer holds a stored grant
  // (offboarded while this subscribe was in flight, e.g. by the retention
  // sweep that the cron runs alongside renewal), or when a delegate
  // credential's delegation is no longer active: that is handled exactly like
  // a lost race, so no calendar_sync row is recreated for a gone subject and
  // no channel is recorded under a credential that may not hold it.
  const won = await casCalendarSyncChannel(db, owner, PRIMARY_CALENDAR_ID, priorChannelId, {
    channel_id: sub.channelId,
    channel_token: sub.channelToken,
    channel_expires_at: sub.expiresAt,
    channel_resource_id: sub.resourceId,
    channel_callback_url: callbackUrl,
  }, { credentialSubject: credential, resetSyncToken: args.rotate === true });
  if (!won) {
    console.warn("ensureSubscription: lost a concurrent write, stopping own channel", { channelId: sub.channelId });
    await stopBestEffort(calendar, sub.channelId, sub.resourceId);
    return { subscribed: false };
  }

  // Subscribe the new channel FIRST (never go dark), then best-effort stop the
  // old one so Google stops delivering on it. A stale channel that 404s is fine
  // — that is the very state we are cleaning up. Swallow errors so a failed stop
  // never blocks rotation.
  // Truthiness on the channel id (an empty string is not a real prior
  // channel to stop — stopping it would be a doomed call), but `!= null` on
  // the resource id, since Microsoft legitimately stores "" there (Graph has
  // no analogue of Google's resourceId) and that must still be passed through.
  if (priorChannelId && priorResourceId != null) {
    // Log the IDs on a failed stop so it leaves an actionable trail for the
    // /admin/stop-channel one-shot (Task 8), which needs both.
    await stopPrior(args, priorCredential, credential, priorChannelId, priorResourceId);
  }

  return { subscribed: true };
}
