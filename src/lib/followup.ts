/**
 * The dashboard's "Follow up" card: who to call back, which pack sessions are
 * sitting unused, and where next week's empty slots are. Runs inside a tenant
 * transaction; phone numbers only come back when the user may see them.
 */
import type { Db } from './db';
import { utcToZonedParts, zonedTimeToUtc } from './fresha/parse-utils';

type OpenHours = Record<string, [string, string][]>;
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY = 86_400_000;

/** Someone is due back once they're half again past their usual gap (or 3 weeks with only one visit). */
export const DEFAULT_GAP_DAYS = 21;
export const OVERDUE_FACTOR = 1.5;
/** After a year we stop suggesting a call. */
export const MAX_DAYS_AWAY = 365;

export type DueBack = {
  id: string; first_name: string; last_name: string | null; phone: string | null;
  visits: number; last_at: Date; usual_gap: number; days_since: number; credits_left: number;
};
export type UnusedPack = {
  client_id: string; first_name: string; last_name: string | null; phone: string | null;
  credits_left: number; expires_at: Date | null; last_at: Date | null; value_cents: number;
};
export type FreeDay = { key: string; start: Date; freeHours: number; slots: { at: Date; free: number }[] };

export interface FollowUp {
  dueBack: DueBack[]; dueBackTotal: number;
  packs: UnusedPack[]; packsTotal: { clients: number; credits: number; valueCents: number };
  freeDays: FreeDay[];
}

/**
 * Free chamber-hours per day, on the hour. A chamber is free for an hour when
 * no booking overlaps it; hours already past are left out.
 */
export function freeSlots(
  tz: string, openHours: OpenHours, chamberIds: string[], booked: { resource_id: string | null; starts_at: Date; ends_at: Date }[],
  days: number, now = new Date(),
): FreeDay[] {
  const out: FreeDay[] = [];
  const today = utcToZonedParts(now, tz);
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    const [y, m, dd] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    const day: FreeDay = { key: `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`, start: zonedTimeToUtc(y, m, dd, 0, 0, tz), freeHours: 0, slots: [] };
    for (const [from, to] of openHours[DOW[d.getUTCDay()]] ?? []) {
      const [fh] = from.split(':').map(Number);
      const [th, tm] = to.split(':').map(Number);
      for (let h = fh; h + 1 <= th + tm / 60; h++) {
        const a = zonedTimeToUtc(y, m, dd, h, 0, tz);
        const b = new Date(a.getTime() + 3600e3);
        if (a < now) continue;
        const busy = new Set(booked.filter((x) => new Date(x.starts_at) < b && new Date(x.ends_at) > a).map((x) => x.resource_id));
        const free = chamberIds.filter((c) => !busy.has(c)).length;
        if (free > 0) { day.slots.push({ at: a, free }); day.freeHours += free; }
      }
    }
    out.push(day);
  }
  return out;
}

export async function loadFollowUp(db: Db, tz: string, canSeeContact: boolean, now = new Date()): Promise<FollowUp> {
  const dueAll = await db.query<DueBack>(
    `WITH v AS (
       SELECT client_id, starts_at, lag(starts_at) OVER (PARTITION BY client_id ORDER BY starts_at) AS prev
       FROM bookings WHERE status = 'completed' AND starts_at < $1
     ), g AS (
       SELECT client_id, count(*)::int AS visits, max(starts_at) AS last_at,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM starts_at - prev) / 86400) FILTER (WHERE prev IS NOT NULL) AS gap
       FROM v GROUP BY client_id
     )
     SELECT c.id, c.first_name, c.last_name, CASE WHEN $2 THEN c.phone END AS phone, g.visits, g.last_at,
            greatest(1, round(coalesce(g.gap, $3)))::int AS usual_gap,
            floor(extract(epoch FROM $1 - g.last_at) / 86400)::int AS days_since,
            coalesce((SELECT sum(p.credits_total - p.credits_used) FROM pack_purchases p
                      WHERE p.client_id = c.id AND (p.expires_at IS NULL OR p.expires_at > $1)), 0)::int AS credits_left
     FROM g JOIN clients c ON c.id = g.client_id AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
     WHERE NOT EXISTS (SELECT 1 FROM bookings n WHERE n.client_id = c.id AND n.status = 'booked' AND n.starts_at > $1)
       AND extract(epoch FROM $1 - g.last_at) / 86400 > greatest(coalesce(g.gap, $3) * $4, 10)
       AND g.last_at > $1 - make_interval(days => $5)
     ORDER BY (coalesce((SELECT sum(p.credits_total - p.credits_used) FROM pack_purchases p
                         WHERE p.client_id = c.id AND (p.expires_at IS NULL OR p.expires_at > $1)), 0) > 0) DESC,
              g.last_at DESC`,
    [now, canSeeContact, DEFAULT_GAP_DAYS, OVERDUE_FACTOR, MAX_DAYS_AWAY],
  );

  const packAll = await db.query<UnusedPack>(
    `SELECT c.id AS client_id, c.first_name, c.last_name, CASE WHEN $2 THEN c.phone END AS phone,
            sum(p.credits_total - p.credits_used)::int AS credits_left, min(p.expires_at) AS expires_at,
            (SELECT max(b.starts_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS last_at,
            sum((p.credits_total - p.credits_used) * p.price_cents / nullif(p.credits_total, 0))::int AS value_cents
     FROM pack_purchases p JOIN clients c ON c.id = p.client_id AND c.deleted_at IS NULL
     WHERE p.credits_used < p.credits_total AND (p.expires_at IS NULL OR p.expires_at > $1)
       AND NOT EXISTS (SELECT 1 FROM bookings n WHERE n.client_id = c.id AND n.status = 'booked' AND n.starts_at > $1)
     GROUP BY c.id
     ORDER BY min(p.expires_at) NULLS LAST`,
    [now, canSeeContact],
  );

  const locs = await db.query<{ id: string; open_hours: OpenHours }>(`SELECT id, open_hours FROM locations ORDER BY created_at`);
  let freeDays: FreeDay[] = [];
  for (const l of locs) {
    const chambers = (await db.query<{ id: string }>(`SELECT id FROM resources WHERE location_id = $1 AND kind IN ('chamber','room')`, [l.id])).map((r) => r.id);
    const booked = await db.query<{ resource_id: string | null; starts_at: Date; ends_at: Date }>(
      `SELECT resource_id, starts_at, ends_at FROM bookings WHERE status = 'booked' AND starts_at < $2 AND ends_at > $1 AND resource_id = ANY($3::uuid[])`,
      [now, new Date(now.getTime() + 8 * DAY), chambers],
    );
    const days = freeSlots(tz, l.open_hours, chambers, booked, 7, now);
    freeDays = freeDays.length
      ? freeDays.map((d, i) => ({ ...d, freeHours: d.freeHours + days[i].freeHours, slots: [...d.slots, ...days[i].slots].sort((a, b) => a.at.getTime() - b.at.getTime()) }))
      : days;
  }

  return {
    dueBack: dueAll.slice(0, 8), dueBackTotal: dueAll.length,
    packs: packAll.slice(0, 8),
    packsTotal: {
      clients: packAll.length,
      credits: packAll.reduce((a, p) => a + p.credits_left, 0),
      valueCents: packAll.reduce((a, p) => a + (p.value_cents ?? 0), 0),
    },
    freeDays,
  };
}
