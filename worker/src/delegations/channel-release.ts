import type { Env } from "../env";
import { calendarProviderViaCredential } from "../index-providers";
import { requireOwner } from "../db/d1";
import { PRIMARY_CALENDAR_ID } from "../db/calendar-sync";

// Delegated access (plan internal design notes §4.2
// scenarios E and F, §4.9, invariant 6): a push channel a delegate's
// credential armed on a principal's calendar (calendar_sync.credential_subject
// = the delegate) is stopped with THAT credential, and only then forgotten,
// when the delegate stops being a route: their delegation went access_lost
// (delegations/access-denied.ts handleDelegatedDenial on every caller path,
// and the daily maintenance), or they are being offboarded (before their
// grant is deleted). The row's channel columns, sync token and
// credential_subject are nulled, so the next renewal pass (or the */5
// poll-mode pass meanwhile) arms the principal afresh through whatever route
// is left. A stop the provider refuses (an
// access_lost credential can no longer see the calendar, so it may 404) is
// best effort: the channel then dies at its expiry, and its pushes find no
// row (404 unknown_channel). Log lines carry no address.

export interface ChannelStopper {
  stopChannel(channelId: string, resourceId: string): Promise<void>;
}

/** The principal's calendar through one named credential: in production
 *  calendarProviderViaCredential (the one place outside T5 allowed to pin a
 *  credential, test/index-providers.test.ts). */
export type ReleaseViaCredential = (env: Env, owner: string, credentialSubject: string) => Promise<ChannelStopper>;

export interface ReleaseResult {
  /** Rows whose channel columns and credential were cleared. */
  released: number;
  /** Stops the provider refused or that could not be attempted. */
  stopFailed: number;
}

/** Stop one channel through the credential that armed it. Throws whatever
 *  the provider (or the credential lookup) throws; callers are best-effort. */
export async function stopChannelArmedBy(
  env: Env, owner: string, credentialSubject: string, channelId: string, resourceId: string,
  via: ReleaseViaCredential = calendarProviderViaCredential,
): Promise<void> {
  await (await via(env, owner, credentialSubject)).stopChannel(channelId, resourceId);
}

interface ArmedRow {
  owner_subject: string;
  channel_id: string | null;
  channel_resource_id: string | null;
}

/**
 * Stop and forget every channel `delegate`'s credential armed on a
 * principal's calendar (optionally only `opts.owner`'s). The delegate's own
 * calendar_sync row is never touched (that is their own channel). The clear
 * is a compare-and-set on the channel read here: a channel a concurrent
 * rotation armed meanwhile is left alone. Throws only on a D1 failure.
 */
export async function releaseChannelsArmedBy(
  env: Env,
  delegate: string,
  opts: { owner?: string; viaCredential?: ReleaseViaCredential } = {},
): Promise<ReleaseResult> {
  const d = requireOwner(delegate);
  const rows = await env.DB
    .prepare(
      `SELECT owner_subject, channel_id, channel_resource_id FROM calendar_sync
        WHERE credential_subject = ? AND owner_subject <> credential_subject AND calendar_id = ?
          AND (? IS NULL OR owner_subject = ?)
        ORDER BY owner_subject`,
    )
    .bind(d, PRIMARY_CALENDAR_ID, opts.owner ?? null, opts.owner ?? null)
    .all<ArmedRow>();
  const out: ReleaseResult = { released: 0, stopFailed: 0 };
  for (const row of rows.results) {
    // Microsoft subscriptions store channel_resource_id = "" (no resourceId):
    // presence is != null, not truthiness.
    if (row.channel_id != null && row.channel_resource_id != null) {
      try {
        await stopChannelArmedBy(env, row.owner_subject, d, row.channel_id, row.channel_resource_id, opts.viaCredential);
      } catch (e) {
        out.stopFailed += 1;
        console.warn("delegation_channel_stop_failed", { error: e instanceof Error ? e.name : "unknown" });
      }
    }
    const res = await env.DB
      .prepare(
        `UPDATE calendar_sync SET channel_id = NULL, channel_token = NULL, channel_expires_at = NULL,
           channel_resource_id = NULL, channel_callback_url = NULL, next_sync_token = NULL, credential_subject = NULL
         WHERE owner_subject = ? AND calendar_id = ? AND credential_subject = ? AND channel_id IS ?`,
      )
      .bind(row.owner_subject, PRIMARY_CALENDAR_ID, d, row.channel_id)
      .run();
    if ((res.meta?.changes ?? 0) > 0) out.released += 1;
  }
  if (rows.results.length > 0) console.info("delegation_channels_released", out);
  return out;
}
