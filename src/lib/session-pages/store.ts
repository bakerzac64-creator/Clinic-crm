/**
 * Session pages in the database. Runs inside a tenant transaction.
 */
import type { Db } from '../db';

/** The page for a booking: its service's page, else the clinic's default. Published pages only. */
export async function pageForBooking(db: Db, bookingId: string): Promise<{ id: string } | null> {
  return db.one<{ id: string }>(
    `SELECT p.id FROM bookings b
     LEFT JOIN services s ON s.id = b.service_id
     JOIN session_pages p ON p.published AND (p.id = s.session_page_id OR (s.session_page_id IS NULL AND p.is_default))
     WHERE b.id = $1
     ORDER BY (p.id = s.session_page_id) DESC NULLS LAST LIMIT 1`,
    [bookingId],
  );
}

/** The personal link token for a booking, made once. Null when no page applies. */
export async function sessionTokenForBooking(db: Db, clinicId: string, bookingId: string): Promise<string | null> {
  const page = await pageForBooking(db, bookingId);
  if (!page) return null;
  const row = await db.one<{ token: string }>(
    `INSERT INTO session_page_visits (clinic_id, session_page_id, booking_id, client_id)
     SELECT $1, $2, b.id, b.client_id FROM bookings b WHERE b.id = $3
     ON CONFLICT (booking_id) WHERE booking_id IS NOT NULL DO UPDATE SET session_page_id = EXCLUDED.session_page_id
     RETURNING token`,
    [clinicId, page.id, bookingId],
  );
  return row?.token ?? null;
}

export function sessionUrl(token: string): string {
  return `${(process.env.APP_BASE_URL ?? '').replace(/\/$/, '')}/s/${token}`;
}

export function pageUrl(key: string): string {
  return `${(process.env.APP_BASE_URL ?? '').replace(/\/$/, '')}/p/${key}`;
}
