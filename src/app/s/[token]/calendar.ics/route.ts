import { withTenant } from '@/lib/db';
import { bookingIcs } from '@/lib/session-pages/content';
import { findVisit } from '@/lib/session-pages/lookup';
import { sessionUrl } from '@/lib/session-pages/store';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await findVisit(token);
  if (!v) return new Response('Not found', { status: 404 });
  const b = await withTenant({ clinicId: v.clinic_id, userId: null }, (db) =>
    db.one<{ id: string; starts_at: Date; ends_at: Date; service: string | null; clinic: string; address: string | null }>(
      `SELECT b.id, b.starts_at, b.ends_at, s.name AS service, c.name AS clinic,
              (SELECT address FROM locations ORDER BY created_at LIMIT 1) AS address
       FROM session_page_visits sv JOIN bookings b ON b.id = sv.booking_id JOIN clinics c ON c.id = b.clinic_id
       LEFT JOIN services s ON s.id = b.service_id WHERE sv.id = $1 AND b.status = 'booked'`,
      [v.visit_id],
    ));
  if (!b) return new Response('Not found', { status: 404 });
  const ics = bookingIcs({
    uid: b.id, title: `${b.service ?? 'Session'} at ${b.clinic}`, start: new Date(b.starts_at), end: new Date(b.ends_at),
    location: b.address, url: sessionUrl(token),
  });
  return new Response(ics, {
    headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'attachment; filename="session.ics"', 'Cache-Control': 'no-store' },
  });
}
