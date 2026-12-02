import 'server-only';
import { withTenant } from '../db';

export type PublicPage = {
  title: string; text: string; clinic_name: string; timezone: string; booking_url: string | null; address: string | null; parking: string | null;
};
export type PublicBooking = { first_name: string; service: string | null; starts_at: Date; ends_at: Date; status: string };

/** Loads a published page (and, for a personal link, the booking) and counts the open. */
export async function loadSessionPage(clinicId: string, pageId: string, visitId: string | null) {
  return withTenant({ clinicId, userId: null }, async (db) => {
    const page = await db.one<PublicPage>(
      `SELECT p.title, p.content->>'text' AS text, c.name AS clinic_name, c.timezone, nullif(c.brand->>'booking_url', '') AS booking_url,
              (SELECT address FROM locations ORDER BY created_at LIMIT 1) AS address,
              (SELECT parking FROM locations ORDER BY created_at LIMIT 1) AS parking
       FROM session_pages p JOIN clinics c ON c.id = p.clinic_id WHERE p.id = $1 AND p.published`,
      [pageId],
    );
    let booking: PublicBooking | null = null;
    if (visitId) {
      await db.query(`UPDATE session_page_visits SET opens = opens + 1, first_opened_at = coalesce(first_opened_at, now()) WHERE id = $1`, [visitId]);
      booking = await db.one<PublicBooking>(
        `SELECT cl.first_name, s.name AS service, b.starts_at, b.ends_at, b.status
         FROM session_page_visits v JOIN bookings b ON b.id = v.booking_id JOIN clients cl ON cl.id = b.client_id
         LEFT JOIN services s ON s.id = b.service_id WHERE v.id = $1`,
        [visitId],
      );
    }
    return { page, booking };
  });
}
