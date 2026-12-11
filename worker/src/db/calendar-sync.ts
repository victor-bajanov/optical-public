import { requireOwner } from "./d1";
import { isProviderName, type ProviderName } from "../providers/provider-name";

// v1 supports the PRIMARY Google calendar only. The calendar id is always the
// Google magic string "primary"; shared/secondary calendars are out of scope,
// which keeps channel_id → single-owner routing valid. Use PRIMARY_CALENDAR_ID
// at call sites instead of a bare string literal. Never accept a client-supplied
// calendar id.
export const PRIMARY_CALENDAR_ID = "primary";

export interface CalendarSyncRow {
  owner_subject: string;
  calendar_id: string;
  next_sync_token: string | null;
  channel_id: string | null;
  channel_token: string | null;
  channel_expires_at: string | null;
  channel_resource_id: string | null;
  channel_callback_url: string | null;
  /** Who armed the channel and owns the sync token (migration 0049). NULL ≡
   *  the owner (every row before 0049, and every own-credential write). Set
   *  only by casCalendarSyncChannel and alignSyncCredential; the generic
   *  upsert below never writes it. */
  credential_subject?: string | null;
}

const ROW_COLUMNS =
  "owner_subject, calendar_id, next_sync_token, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject";

export async function getCalendarSync(
  db: D1Database,
  ownerSubject: string,
  calendarId: string,
): Promise<CalendarSyncRow | null> {
  const owner = requireOwner(ownerSubject);
  const row = await db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM calendar_sync WHERE owner_subject = ? AND calendar_id = ?`,
    )
    .bind(owner, calendarId)
    .first<CalendarSyncRow>();
  return row ?? null;
}

// Owner-AGNOSTIC: how the webhook discovers the owner from an inbound push's
// x-goog-channel-id. channel_id is UNIQUE (migration 0014), so this maps to at
// most one owner.
export async function getCalendarSyncByChannelId(
  db: D1Database,
  channelId: string,
): Promise<CalendarSyncRow | null> {
  const row = await db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM calendar_sync WHERE channel_id = ?`,
    )
    .bind(channelId)
    .first<CalendarSyncRow>();
  return row ?? null;
}

// Owners that have (or had) a live push channel: the sweep's RENEW pass. Rows
// without a channel_id are excluded here; first-time channels come from
// listGrantHoldersWithoutChannel below (the sweep's create pass) and from
// sign-in (webhooks/sign-in-subscribe.ts). `provider` is the owner's stored
// one, coalesced to "google" (no row, NULL or unknown) exactly as
// getSubjectProvider reads it, so the sweep reads no provider per owner. It
// is only ever used under the owner's OWN route
// (ensurePrincipalSubscription's provider option): a principal holding no
// grant reads "google" here, and with DELEGATION_ENABLED its delegated route
// carries the delegation's provider instead.
export async function listCalendarSyncChannelOwnersWithProvider(
  db: D1Database,
): Promise<CalendarSyncChannelOwnerWithProvider[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT cs.owner_subject AS owner_subject, it.provider AS provider
       FROM calendar_sync cs
       LEFT JOIN identity_tokens it ON it.account_email = cs.owner_subject
       WHERE cs.channel_id IS NOT NULL
       ORDER BY cs.owner_subject`,
    )
    .all<{ owner_subject: string; provider: string | null }>();
  return rows.results.map((r) => ({
    owner_subject: r.owner_subject,
    provider: r.provider != null && isProviderName(r.provider) ? r.provider : "google",
  }));
}

const UPSERT_COLUMNS = [
  "next_sync_token",
  "channel_id",
  "channel_token",
  "channel_expires_at",
  "channel_resource_id",
  "channel_callback_url",
] as const;

/** TEST FIXTURE HELPER: no production code calls it (a source scan in
 *  test/db/calendar-sync.test.ts keeps it that way). Sets the given columns
 *  (a null or absent value means "leave it"), inserting the row if missing,
 *  UNGUARDED: it would re-create a row an offboard just deleted. Production
 *  writes go through saveSyncToken (the sync token) or the channel CAS
 *  (casCalendarSyncChannel, casCalendarSyncChannelExpiry). One statement, no
 *  read; never touches credential_subject. */
export async function upsertCalendarSync(
  db: D1Database,
  ownerSubject: string,
  calendarId: string,
  fields: Partial<Omit<CalendarSyncRow, "owner_subject" | "calendar_id" | "credential_subject">>,
): Promise<void> {
  const owner = requireOwner(ownerSubject);
  const cols = UPSERT_COLUMNS.filter((c) => fields[c] != null);
  const values = cols.map((c) => fields[c] as string);
  const insertCols = ["owner_subject", "calendar_id", ...cols].join(", ");
  const placeholders = ["?", "?", ...cols.map(() => "?")].join(", ");
  const conflict = cols.length > 0
    ? `DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(", ")}`
    : "DO NOTHING";
  await db
    .prepare(
      `INSERT INTO calendar_sync (${insertCols}) VALUES (${placeholders})
       ON CONFLICT(owner_subject, calendar_id) ${conflict}`,
    )
    .bind(owner, calendarId, ...values)
    .run();
}

/** Store a sync token after a read (the webhook replan, a resolve). One
 *  statement, no read: it writes only next_sync_token, so it can't clobber a
 *  channel or credential_subject a concurrent rotation's CAS stored.
 *
 *  Guarded against the offboard race: a replan or resolve still running when
 *  offboard's delete batch lands (a debounced webhook alarm, a commit's
 *  follow-up) must not re-create the row the batch deleted, keyed by email so
 *  it would outlive the offboard. The save writes only while ONE of these
 *  holds, and offboard deletes what each needs in the same atomic batch
 *  (owner-scoped-tables.ts), so a save before the batch is deleted by it and
 *  one after it writes nothing:
 *  - the row exists (an existing row keeps taking its token, grant or not:
 *    a rebind-wiped account's kept row, a fixture's seed);
 *  - the subject holds a stored grant (an identity_tokens row a rebind has
 *    not wiped), as casCalendarSyncChannel checks;
 *  - the subject is the owner of an ACTIVE delegation AND an active account
 *    (users.is_active = 1): a never-signed-in principal, whose first resolve
 *    under act-as creates the row. The users check also covers an offboard
 *    that has already deactivated the account.
 *  Returns false when nothing was written; the caller logs
 *  sync_token_save_skipped {owner, path} and carries on. */
export async function saveSyncToken(
  db: D1Database,
  ownerSubject: string,
  calendarId: string,
  token: string,
): Promise<boolean> {
  const owner = requireOwner(ownerSubject);
  const res = await db
    .prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, next_sync_token)
       SELECT ?1, ?2, ?3
       WHERE EXISTS (SELECT 1 FROM calendar_sync WHERE owner_subject = ?1 AND calendar_id = ?2)
          OR EXISTS (SELECT 1 FROM identity_tokens WHERE account_email = ?1 AND length(refresh_token_encrypted) > 0)
          OR (EXISTS (SELECT 1 FROM delegations WHERE owner_subject = ?1 AND status = 'active')
              AND EXISTS (SELECT 1 FROM users WHERE subject = ?1 AND is_active = 1))
       ON CONFLICT(owner_subject, calendar_id) DO UPDATE SET next_sync_token = excluded.next_sync_token`,
    )
    .bind(owner, calendarId, token)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export interface CalendarSyncChannelOwnerWithProvider {
  owner_subject: string;
  provider: ProviderName;
}

// The renewal sweep's CREATE pass: active users who hold a stored grant
// (identity_tokens) but have no push channel on their primary calendar — no
// calendar_sync row at all, or a row whose channel_id is NULL (sync-token
// only, or nulled by a provider switch). Disjoint from the renew pass's set
// at read time. Provider coalesces to "google" exactly as above. The users
// join keeps a deactivated row out even if a grant row survived it, and a row
// whose credential an admin rebind wiped holds no grant (it is idle until the
// next sign-in, whose own subscribe then runs).
export async function listGrantHoldersWithoutChannel(
  db: D1Database,
): Promise<CalendarSyncChannelOwnerWithProvider[]> {
  const rows = await db
    .prepare(
      `SELECT it.account_email AS owner_subject, it.provider AS provider
       FROM identity_tokens it
       JOIN users u ON u.subject = it.account_email AND u.is_active = 1
       LEFT JOIN calendar_sync cs ON cs.owner_subject = it.account_email AND cs.calendar_id = ?
       WHERE cs.channel_id IS NULL AND length(it.refresh_token_encrypted) > 0
       ORDER BY it.account_email`,
    )
    .bind(PRIMARY_CALENDAR_ID)
    .all<{ owner_subject: string; provider: string | null }>();
  return rows.results.map((r) => ({
    owner_subject: r.owner_subject,
    provider: r.provider != null && isProviderName(r.provider) ? r.provider : "google",
  }));
}

/** Compare-and-set the push-channel fields: writes only while the stored
 *  channel_id still IS `expectedChannelId` (NULL included; a missing row is
 *  inserted) AND the credential that armed the channel may hold it: the
 *  credential subject (default: the owner) holds a stored grant (an
 *  identity_tokens row whose credential an admin rebind has not wiped), and is
 *  the owner or the delegate of an ACTIVE delegation for the owner
 *  (delegated access §4.6, invariant 6). Returns false when another writer
 *  changed the channel since `expectedChannelId` was read, or when that check
 *  fails (offboarded while this caller was subscribing — the insert would
 *  otherwise recreate a row the offboard just deleted, keyed by email so it
 *  outlives the purge; rebound, whose previous holder's channel must not land
 *  on the idle account; a delegation lost mid-flight). Either way the
 *  caller's channel lost and must be stopped (subscription-manager.ts).
 *
 *  credential_subject is written NULL for the owner's own credential (NULL ≡
 *  owner). next_sync_token is kept unless the credential changes (a Google
 *  syncToken reflects the reader's visibility, a Graph deltaLink embeds the
 *  user path) or `resetSyncToken` is set (the delegation's calendar_target
 *  moved); then it is nulled in the same statement, so the next read is a
 *  full window fetch. */
export async function casCalendarSyncChannel(
  db: D1Database,
  ownerSubject: string,
  calendarId: string,
  expectedChannelId: string | null,
  fields: {
    channel_id: string;
    channel_token: string;
    channel_expires_at: string;
    channel_resource_id: string;
    channel_callback_url: string;
  },
  opts: { credentialSubject?: string; resetSyncToken?: boolean } = {},
): Promise<boolean> {
  const owner = requireOwner(ownerSubject);
  const credential = requireOwner(opts.credentialSubject ?? owner);
  const stored = credential === owner ? null : credential;
  const res = await db
    .prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, channel_id, channel_token, channel_expires_at, channel_resource_id, channel_callback_url, credential_subject)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
       WHERE EXISTS (SELECT 1 FROM identity_tokens WHERE account_email = ?9 AND length(refresh_token_encrypted) > 0)
         AND (?9 = ?1 OR EXISTS (SELECT 1 FROM delegations WHERE owner_subject = ?1 AND delegate_subject = ?9 AND status = 'active'))
       ON CONFLICT(owner_subject, calendar_id) DO UPDATE SET
         channel_id = excluded.channel_id,
         channel_token = excluded.channel_token,
         channel_expires_at = excluded.channel_expires_at,
         channel_resource_id = excluded.channel_resource_id,
         channel_callback_url = excluded.channel_callback_url,
         next_sync_token = CASE
           WHEN ?11 = 1 OR COALESCE(calendar_sync.credential_subject, calendar_sync.owner_subject) IS NOT ?9 THEN NULL
           ELSE calendar_sync.next_sync_token END,
         credential_subject = excluded.credential_subject
       WHERE calendar_sync.channel_id IS ?10`,
    )
    .bind(
      owner,
      calendarId,
      fields.channel_id,
      fields.channel_token,
      fields.channel_expires_at,
      fields.channel_resource_id,
      fields.channel_callback_url,
      stored,
      credential,
      expectedChannelId,
      opts.resetSyncToken ? 1 : 0,
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** Record which credential a row's sync token belongs to (card T5
 *  carry-forward 3): a principal with no channel (Microsoft poll mode, or a
 *  delegated principal whose subscribe failed) still keeps a sync token,
 *  read through whatever its route was then. Called with the route's
 *  credential before a replan reads: when the row's recorded credential
 *  (NULL ≡ owner) differs, the token is nulled and, on a channel-less row,
 *  the new credential stamped, exactly as the channel CAS does for a row
 *  with a channel. A row WITH a channel armed by another credential loses
 *  only its token (code-review #3: the route can't continue another
 *  credential's sync); its channel columns and credential_subject stay, since
 *  the channel CAS owns them and the channel's stop needs the credential
 *  that armed it. Until renewal hands the channel over, each such replan
 *  reads in full. A missing row is created only for a
 *  delegate holding an ACTIVE delegation (the CAS's guard: never resurrect a
 *  row for an offboarded pair); the owner's own credential with no row is
 *  today's state and needs nothing. */
export async function alignSyncCredential(
  db: D1Database,
  ownerSubject: string,
  credentialSubject: string,
): Promise<void> {
  const owner = requireOwner(ownerSubject);
  const credential = requireOwner(credentialSubject);
  const stored = credential === owner ? null : credential;
  await db
    .prepare(
      `INSERT INTO calendar_sync (owner_subject, calendar_id, credential_subject)
       SELECT ?1, ?2, ?3
       WHERE ?3 IS NOT NULL
         AND EXISTS (SELECT 1 FROM delegations WHERE owner_subject = ?1 AND delegate_subject = ?3 AND status = 'active')
       ON CONFLICT(owner_subject, calendar_id) DO UPDATE SET
         next_sync_token = NULL,
         credential_subject = CASE WHEN calendar_sync.channel_id IS NULL
           THEN excluded.credential_subject ELSE calendar_sync.credential_subject END
       WHERE COALESCE(calendar_sync.credential_subject, calendar_sync.owner_subject) IS NOT ?4`,
    )
    .bind(owner, PRIMARY_CALENDAR_ID, stored, credential)
    .run();
  // The INSERT above cannot run its conflict branch for the owner's own
  // credential (the SELECT yields no row), so a delegate-stamped row moving
  // back to the owner is a plain UPDATE (a channel row keeps its credential).
  if (stored === null) {
    await db
      .prepare(
        `UPDATE calendar_sync SET next_sync_token = NULL,
                credential_subject = CASE WHEN channel_id IS NULL THEN NULL ELSE credential_subject END
          WHERE owner_subject = ? AND calendar_id = ? AND credential_subject IS NOT NULL`,
      )
      .bind(owner, PRIMARY_CALENDAR_ID)
      .run();
  }
}

/** Null the sync token of a row whose recorded credential (credential_subject)
 *  is `credentialSubject`: the delegation's calendar_target moved, so a token
 *  that delegate read belongs to the old address. Leaves the channel and the
 *  recorded credential alone (the rotation that follows owns them). */
export async function resetSyncTokenFor(db: D1Database, ownerSubject: string, credentialSubject: string): Promise<void> {
  await db
    .prepare(
      `UPDATE calendar_sync SET next_sync_token = NULL
        WHERE owner_subject = ? AND calendar_id = ? AND credential_subject = ?`,
    )
    .bind(requireOwner(ownerSubject), PRIMARY_CALENDAR_ID, requireOwner(credentialSubject))
    .run();
}

/** The renewal sweep's CREATE pass for delegated transport (§4.6): active
 *  principals holding no grant of their own, with at least one ACTIVE
 *  delegation, and no push channel (no calendar_sync row, or channel_id NULL).
 *  Disjoint from listGrantHoldersWithoutChannel (no own grant) and from the
 *  RENEW pass (no channel_id). Each principal once; the caller resolves the
 *  route (credential-route.ts), which may still find no usable delegate. */
export async function listDelegatedPrincipalsWithoutChannel(db: D1Database): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT d.owner_subject AS owner_subject
         FROM delegations d
         JOIN users u ON u.subject = d.owner_subject AND u.is_active = 1
         LEFT JOIN identity_tokens it ON it.account_email = d.owner_subject AND length(it.refresh_token_encrypted) > 0
         LEFT JOIN calendar_sync cs ON cs.owner_subject = d.owner_subject AND cs.calendar_id = ?
        WHERE d.status = 'active' AND it.account_email IS NULL AND cs.channel_id IS NULL
        ORDER BY d.owner_subject`,
    )
    .bind(PRIMARY_CALENDAR_ID)
    .all<{ owner_subject: string }>();
  return rows.results.map((r) => r.owner_subject);
}

/** The poll-mode pass (§4.6, decision 27): the same delegated principals,
 *  but "no channel" means no LIVE channel: none, or one whose expiry is
 *  missing or not after `now` (a subscription Graph refused to renew or
 *  re-create keeps its dead channel_id until the next successful rotation). */
export async function listPollModePrincipals(db: D1Database, now: Date): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT d.owner_subject AS owner_subject
         FROM delegations d
         JOIN users u ON u.subject = d.owner_subject AND u.is_active = 1
         LEFT JOIN identity_tokens it ON it.account_email = d.owner_subject AND length(it.refresh_token_encrypted) > 0
         LEFT JOIN calendar_sync cs ON cs.owner_subject = d.owner_subject AND cs.calendar_id = ?
        WHERE d.status = 'active' AND it.account_email IS NULL
          AND (cs.channel_id IS NULL OR cs.channel_expires_at IS NULL OR julianday(cs.channel_expires_at) IS NULL
               OR julianday(cs.channel_expires_at) <= julianday(?))
        ORDER BY d.owner_subject`,
    )
    .bind(PRIMARY_CALENDAR_ID, now.toISOString())
    .all<{ owner_subject: string }>();
  return rows.results.map((r) => r.owner_subject);
}

/** Compare-and-set the expiry of an in-place renewed channel: an UPDATE only,
 *  applied while the stored channel_id still IS `channelId`. Never inserts, so
 *  an offboard that deleted the row while the renew was in flight is not
 *  undone, and a channel a concurrent rotation stored keeps its own expiry.
 *  Returns false when nothing was written (the renewed channel is no longer
 *  the stored one; the caller stops it best-effort). */
export async function casCalendarSyncChannelExpiry(
  db: D1Database,
  ownerSubject: string,
  calendarId: string,
  channelId: string,
  channelExpiresAt: string,
): Promise<boolean> {
  const owner = requireOwner(ownerSubject);
  const res = await db
    .prepare(
      `UPDATE calendar_sync SET channel_expires_at = ?
       WHERE owner_subject = ? AND calendar_id = ? AND channel_id IS ?`,
    )
    .bind(channelExpiresAt, owner, calendarId, channelId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}
