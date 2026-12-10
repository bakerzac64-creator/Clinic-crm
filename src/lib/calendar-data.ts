/**
 * Appointments for the calendar and the dashboard's "today" card. Runs inside
 * a tenant transaction. Booked and completed only (cancelled and no-shows are
 * left out). The note is the client's latest website question, else their
 * client notes. Phone and email come back only when the user may see them.
 */
import { orderChambers, type Chamber, type OpenHours, type ResourceKind } from './chambers';
import type { Db } from './db';

export type Appt = {
  id: string; starts_at: Date; ends_at: Date; status: string; service: string | null; resource: string | null; resource_id: string | null;
  client_id: string; first_name: string; last_name: string | null; phone: string | null; email: string | null;
  visit_no: number; pack_left: number | null; note: string | null; interest: string | null;
};

export async function loadAppointments(db: Db, start: Date, end: Date, canSeeContact: boolean): Promise<Appt[]> {
  return db.query<Appt>(
    `SELECT b.id, b.starts_at, b.ends_at, b.status, sv.name AS service, r.name AS resource, b.resource_id,
            c.id AS client_id, c.first_name, c.last_name,
            CASE WHEN $3 THEN c.phone END AS phone, CASE WHEN $3 THEN c.email END AS email,
            (SELECT count(*)::int FROM bookings e WHERE e.client_id = b.client_id AND e.status IN ('booked','completed') AND e.starts_at <= b.starts_at) AS visit_no,
            (SELECT sum(p.credits_total - p.credits_used)::int FROM pack_purchases p
              WHERE p.client_id = b.client_id AND (p.expires_at IS NULL OR p.expires_at > b.starts_at)) AS pack_left,
            coalesce(fs.payload->>'message', c.notes) AS note, fs.payload->>'interest' AS interest
     FROM bookings b
     JOIN clients c ON c.id = b.client_id AND c.deleted_at IS NULL
     LEFT JOIN services sv ON sv.id = b.service_id
     LEFT JOIN resources r ON r.id = b.resource_id
     LEFT JOIN LATERAL (SELECT payload FROM form_submissions f WHERE f.client_id = c.id ORDER BY f.created_at DESC LIMIT 1) fs ON true
     WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status IN ('booked','completed')
     ORDER BY b.starts_at`,
    [start, end, canSeeContact],
  );
}

/**
 * The clinic's bookable chambers, rooms and practitioners, each with its
 * colour and its location's opening hours (the first location's when it has
 * none), plus the shortest active service: gaps shorter than that aren't worth
 * offering anyone.
 */
export async function loadChambers(db: Db): Promise<{ chambers: Chamber[]; minLen: number }> {
  const rows = await db.query<{ id: string; name: string; kind: ResourceKind; open: OpenHours }>(
    `SELECT r.id, r.name, r.kind,
            coalesce(l.open_hours, (SELECT open_hours FROM locations ORDER BY created_at LIMIT 1), '{}'::jsonb) AS open
     FROM resources r LEFT JOIN locations l ON l.id = r.location_id`,
  );
  const svc = await db.one<{ min: number | null }>(`SELECT min(duration_min)::int AS min FROM services WHERE active`);
  return { chambers: orderChambers(rows), minLen: Math.max(15, svc?.min ?? 30) };
}
