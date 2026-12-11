// SR-31: releasing a booking whose calendar event is gone, and the owner's
// own cancel. Kept beside db/bookings.ts rather than in it so the slot-claim
// path (claimSlot and its caps) and the release path change independently.
import { canonicalIso, type BookingRow } from "./bookings";

/** D1 caps bound parameters per statement at 100; 50 ids leaves room for the
 *  fixed binds and stays well inside it. */
const IDS_PER_STATEMENT = 50;

/** Start the grace clock on every confirmed booking-page row of `ownerSubject`
 *  whose event the provider reports gone (a webhook delete, or a cancelled
 *  item). The decline sweep then re-verifies after the grace: still gone →
 *  the row is closed quietly and the slot re-opens; restored (an undo keeps
 *  the id) → the stamp is cleared. Same predicate as markCancelPending minus
 *  the booking id, which a deleted event no longer carries: poll bookings and
 *  rows with a clock already running are never touched. One UPDATE per 50
 *  ids. Returns the number of rows stamped. */
export async function stampGoneEvents(
  db: D1Database, ownerSubject: string, eventIds: string[], nowIso: string,
): Promise<number> {
  const unique = [...new Set(eventIds)];
  if (unique.length === 0) return 0;
  const iso = canonicalIso(nowIso);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < unique.length; i += IDS_PER_STATEMENT) {
    const chunk = unique.slice(i, i + IDS_PER_STATEMENT);
    stmts.push(
      db.prepare(
        `UPDATE bookings SET cancel_pending_at = ?, updated_at = ?
         WHERE owner_subject = ? AND google_event_id IN (${chunk.map(() => "?").join(",")})
           AND status = 'confirmed' AND poll_id IS NULL AND cancel_pending_at IS NULL`,
      ).bind(iso, iso, ownerSubject, ...chunk),
    );
  }
  const results = await db.batch(stmts);
  return results.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

/** One booking row, only if it belongs to `ownerSubject`. */
export async function getBookingForOwner(db: D1Database, ownerSubject: string, id: string): Promise<BookingRow | null> {
  return db
    .prepare("SELECT * FROM bookings WHERE id = ? AND owner_subject = ?")
    .bind(id, ownerSubject)
    .first<BookingRow>();
}
