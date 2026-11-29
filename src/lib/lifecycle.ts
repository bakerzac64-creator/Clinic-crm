import type { Db } from './db';

export type LifecycleStage = 'lead' | 'first_booking' | 'active' | 'lapsed' | 'lost';

export const STAGE_LABELS: Record<LifecycleStage, string> = {
  lead: 'Lead',
  first_booking: 'First booking',
  active: 'Active',
  lapsed: 'Lapsed',
  lost: 'Lost',
};

/** Days without a visit before an active client counts as lapsed (matches the win-back recipe). */
export const LAPSED_AFTER_DAYS = 45;
/** Days without a visit before a lapsed client counts as lost. */
export const LOST_AFTER_DAYS = 180;

export interface BookingStats {
  completed: number;
  upcoming: number;
  lastVisitAt: Date | null;
}

/**
 * Lead → First booking → Active → Lapsed → Lost, moved automatically from booking data.
 *  - nothing completed: lead, or first_booking if something is booked ahead
 *  - one completed visit and nothing ahead: still first_booking until it goes stale
 *  - two or more visits, or a visit plus a booking ahead: active
 *  - no visit for 45 days and nothing ahead: lapsed; 180 days: lost
 */
export function computeLifecycle(s: BookingStats, now = new Date()): LifecycleStage {
  if (s.completed === 0) return s.upcoming > 0 ? 'first_booking' : 'lead';
  if (s.upcoming > 0) return 'active';
  const days = s.lastVisitAt ? (now.getTime() - s.lastVisitAt.getTime()) / 86_400_000 : Infinity;
  if (days > LOST_AFTER_DAYS) return 'lost';
  if (days > LAPSED_AFTER_DAYS) return 'lapsed';
  return s.completed === 1 ? 'first_booking' : 'active';
}

/** Recomputes lifecycle_stage and last_visit_at for the given clients (or all, if omitted). */
export async function recomputeLifecycle(db: Db, clientIds?: string[]) {
  const rows = await db.query<{ id: string; completed: number; upcoming: number; last_visit_at: Date | null; lifecycle_stage: LifecycleStage }>(
    `SELECT c.id, c.lifecycle_stage,
            count(b.*) FILTER (WHERE b.status = 'completed')::int AS completed,
            count(b.*) FILTER (WHERE b.status = 'booked' AND b.starts_at > now())::int AS upcoming,
            max(b.starts_at) FILTER (WHERE b.status = 'completed') AS last_visit_at
     FROM clients c LEFT JOIN bookings b ON b.client_id = c.id
     WHERE c.deleted_at IS NULL AND ($1::uuid[] IS NULL OR c.id = ANY($1::uuid[]))
     GROUP BY c.id`,
    [clientIds ?? null],
  );
  const ids: string[] = [];
  const stages: string[] = [];
  const visits: (Date | null)[] = [];
  for (const r of rows) {
    const stage = computeLifecycle({ completed: r.completed, upcoming: r.upcoming, lastVisitAt: r.last_visit_at });
    ids.push(r.id);
    stages.push(stage);
    visits.push(r.last_visit_at);
  }
  if (ids.length === 0) return;
  await db.query(
    `UPDATE clients c SET lifecycle_stage = v.stage, last_visit_at = v.last_visit
     FROM unnest($1::uuid[], $2::text[], $3::timestamptz[]) AS v(id, stage, last_visit)
     WHERE c.id = v.id AND (c.lifecycle_stage IS DISTINCT FROM v.stage OR c.last_visit_at IS DISTINCT FROM v.last_visit)`,
    [ids, stages, visits],
  );
}
