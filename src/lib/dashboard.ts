import type { Db } from './db';
import { utcToZonedParts, zonedTimeToUtc } from './fresha/parse-utils';
import { LAPSED_AFTER_DAYS } from './lifecycle';
import { sourceLabel } from './sources';

/** Utilisation target from the Venture A gate: 75% for 8 weeks. */
export const UTILISATION_GATE = 0.75;

type OpenHours = Record<string, [string, string][]>;
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export interface WeekWindow { label: string; start: Date; end: Date }

/** Monday 00:00 of the week `weeksAgo` weeks back, in the clinic's timezone. */
export function weekWindow(tz: string, weeksAgo: number, now = new Date()): WeekWindow {
  const p = utcToZonedParts(now, tz);
  const daysSinceMonday = (p.dow + 6) % 7;
  const mondayUtcMidnight = Date.UTC(p.y, p.m - 1, p.d - daysSinceMonday - weeksAgo * 7);
  const md = new Date(mondayUtcMidnight);
  const start = zonedTimeToUtc(md.getUTCFullYear(), md.getUTCMonth() + 1, md.getUTCDate(), 0, 0, tz);
  const nd = new Date(mondayUtcMidnight + 7 * 86_400_000);
  const end = zonedTimeToUtc(nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), 0, 0, tz);
  const label = weeksAgo === 0 ? 'This week' : weeksAgo === 1 ? 'Last week' : `${weeksAgo} weeks ago`;
  return { label, start, end };
}

/** Open hours per week across all locations × bookable chambers/rooms. */
export function availableHoursPerWeek(openHours: OpenHours[], resourcesPerLocation: number[]): number {
  let total = 0;
  openHours.forEach((oh, i) => {
    let hours = 0;
    for (const d of DOW) {
      for (const [from, to] of oh[d] ?? []) {
        const [fh, fm] = from.split(':').map(Number);
        const [th, tm] = to.split(':').map(Number);
        hours += Math.max(0, th + tm / 60 - (fh + fm / 60));
      }
    }
    total += hours * (resourcesPerLocation[i] ?? 0);
  });
  return total;
}

export interface WeekMetrics {
  window: WeekWindow;
  bookedHours: number;
  availableHours: number;
  utilisation: number | null;
  sessions: number;
  newLeads: number;
  newClients: number;
  wonBack: number;
  revenueCents: number;
  packsSold: number;
}

async function weekMetrics(db: Db, w: WeekWindow, availableHours: number): Promise<WeekMetrics> {
  const r = await db.one<{
    booked_hours: number; sessions: number; new_leads: number; new_clients: number; won_back: number;
    booking_revenue: number; pack_revenue: number; packs_sold: number;
  }>(
    `SELECT
       coalesce((SELECT sum(extract(epoch FROM (b.ends_at - b.starts_at)) / 3600)
                 FROM bookings b JOIN resources r ON r.id = b.resource_id
                 WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status IN ('booked','completed','no_show')
                   AND r.kind IN ('chamber','room')), 0)::float AS booked_hours,
       (SELECT count(*) FROM bookings b WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status IN ('booked','completed')) AS sessions,
       (SELECT count(*) FROM leads l WHERE l.created_at >= $1 AND l.created_at < $2) AS new_leads,
       (SELECT count(*) FROM clients c WHERE c.created_at >= $1 AND c.created_at < $2 AND c.deleted_at IS NULL) AS new_clients,
       (SELECT count(DISTINCT b.client_id) FROM bookings b
         WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status = 'completed'
           AND EXISTS (SELECT 1 FROM bookings p WHERE p.client_id = b.client_id AND p.status = 'completed' AND p.starts_at < b.starts_at)
           AND NOT EXISTS (SELECT 1 FROM bookings p WHERE p.client_id = b.client_id AND p.status = 'completed'
                             AND p.starts_at < b.starts_at AND p.starts_at >= b.starts_at - make_interval(days => $3))) AS won_back,
       coalesce((SELECT sum(price_cents) FROM bookings b WHERE b.starts_at >= $1 AND b.starts_at < $2
                   AND b.status = 'completed' AND b.pack_purchase_id IS NULL), 0) AS booking_revenue,
       coalesce((SELECT sum(price_cents) FROM pack_purchases p WHERE p.purchased_at >= $1 AND p.purchased_at < $2), 0) AS pack_revenue,
       (SELECT count(*) FROM pack_purchases p WHERE p.purchased_at >= $1 AND p.purchased_at < $2) AS packs_sold`,
    [w.start, w.end, LAPSED_AFTER_DAYS],
  );
  return {
    window: w,
    bookedHours: r!.booked_hours,
    availableHours,
    utilisation: availableHours > 0 ? r!.booked_hours / availableHours : null,
    sessions: r!.sessions,
    newLeads: r!.new_leads,
    newClients: r!.new_clients,
    wonBack: r!.won_back,
    revenueCents: r!.booking_revenue + r!.pack_revenue,
    packsSold: r!.packs_sold,
  };
}

export interface Dashboard {
  weeks: [WeekMetrics, WeekMetrics, WeekMetrics]; // this, last, 8 weeks ago
  trend: { label: string; utilisation: number | null }[]; // last 9 weeks, oldest first
  leadsBySource: { source: string; count: number }[];
  leadToFirstBooking: { leads: number; converted: number };
  firstBookingToPack: { firstTimers: number; boughtPack: number };
  lifecycle: { stage: string; count: number }[];
  packs: { creditsOutstanding: number; expiringIn30: number; activePacks: number };
  referrals: { partner: string; type: string; clients: number; last8Weeks: number }[];
  /** New clients in the last 8 weeks by how they heard about the clinic, and how many came in / bought a pack. */
  newClientSources: { source: string; clients: number; visited: number; boughtPack: number }[];
  /** The latest monthly summary from the booking system, and this month so far from bookings. */
  monthly: { latest: MonthlySummaryRow | null; thisMonth: ThisMonth };
}

export type ThisMonth = { label: string; done: number; ahead: number; dayOfMonth: number; daysInMonth: number };
export type MonthlySummaryRow = {
  month: Date; sales_cents: number | null; appointments: number | null; avg_sale_cents: number | null; occupancy: number | null;
  clients: number | null; new_clients: number | null; returning_clients: number | null;
  sales_by_channel: Record<string, number>; changes: Partial<Record<'sales' | 'appointments' | 'avgSale' | 'occupancy' | 'clients', number>>;
};

export async function loadDashboard(db: Db, tz: string, now = new Date()): Promise<Dashboard> {
  const locs = await db.query<{ open_hours: OpenHours; resources: number }>(
    `SELECT l.open_hours,
            (SELECT count(*) FROM resources r WHERE r.location_id = l.id AND r.kind IN ('chamber','room'))::int AS resources
     FROM locations l`,
  );
  const available = availableHoursPerWeek(locs.map((l) => l.open_hours), locs.map((l) => l.resources));

  const trendWindows = Array.from({ length: 9 }, (_, i) => weekWindow(tz, 8 - i, now));
  const trendMetrics = [];
  for (const w of trendWindows) trendMetrics.push(await weekMetrics(db, w, available));
  const thisWeek = trendMetrics[8];
  const lastWeek = trendMetrics[7];
  const eightAgo = trendMetrics[0];

  const since = new Date(now.getTime() - 56 * 86_400_000);
  const leadsBySource = await db.query<{ source: string; count: number }>(
    `SELECT coalesce(nullif(source, ''), 'Unknown') AS source, count(*) AS count
     FROM leads WHERE created_at >= $1 GROUP BY 1 ORDER BY 2 DESC`,
    [since],
  );
  const conv = await db.one<{ leads: number; converted: number }>(
    `SELECT count(*) AS leads,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM bookings b WHERE b.client_id = l.client_id AND b.status <> 'cancelled'
                AND b.starts_at >= l.created_at - interval '1 day')) AS converted
     FROM leads l WHERE l.created_at >= $1`,
    [since],
  );
  const packConv = await db.one<{ first_timers: number; bought_pack: number }>(
    `WITH firsts AS (
       SELECT client_id, min(starts_at) AS first_at FROM bookings WHERE status = 'completed' GROUP BY client_id
     )
     SELECT count(*) AS first_timers,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM pack_purchases p WHERE p.client_id = f.client_id
                                           AND p.purchased_at >= f.first_at - interval '1 day')) AS bought_pack
     FROM firsts f WHERE f.first_at >= $1`,
    [since],
  );
  const lifecycle = await db.query<{ stage: string; count: number }>(
    `SELECT lifecycle_stage AS stage, count(*) AS count FROM clients WHERE deleted_at IS NULL AND merged_into_id IS NULL GROUP BY 1`,
  );
  const packs = await db.one<{ credits: number; expiring: number; active: number }>(
    `SELECT coalesce(sum(credits_total - credits_used) FILTER (WHERE expires_at IS NULL OR expires_at > now()), 0) AS credits,
            count(*) FILTER (WHERE credits_used < credits_total AND expires_at > now() AND expires_at <= now() + interval '30 days') AS expiring,
            count(*) FILTER (WHERE credits_used < credits_total AND (expires_at IS NULL OR expires_at > now())) AS active
     FROM pack_purchases`,
  );
  const referrals = await db.query<{ partner: string; type: string; clients: number; last8weeks: number }>(
    `SELECT rp.name AS partner, rp.type, count(c.id) AS clients,
            count(c.id) FILTER (WHERE c.created_at >= $1) AS last8weeks
     FROM referral_partners rp LEFT JOIN clients c ON c.referral_partner_id = rp.id AND c.deleted_at IS NULL
     GROUP BY rp.id ORDER BY 3 DESC`,
    [since],
  );

  const srcRows = await db.query<{ source: string | null; clients: number; visited: number; bought_pack: number }>(
    `SELECT c.source, count(*)::int AS clients,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed'))::int AS visited,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM pack_purchases p WHERE p.client_id = c.id))::int AS bought_pack
     FROM clients c WHERE c.created_at >= $1 AND c.deleted_at IS NULL AND c.merged_into_id IS NULL GROUP BY 1`,
    [since],
  );
  const bySource = new Map<string, { source: string; clients: number; visited: number; boughtPack: number }>();
  for (const r of srcRows) {
    const k = sourceLabel(r.source);
    const e = bySource.get(k) ?? { source: k, clients: 0, visited: 0, boughtPack: 0 };
    e.clients += r.clients; e.visited += r.visited; e.boughtPack += r.bought_pack;
    bySource.set(k, e);
  }
  const newClientSources = [...bySource.values()].sort((a, b) => (a.source === 'Not asked yet' ? 1 : b.source === 'Not asked yet' ? -1 : b.clients - a.clients));

  const latest = await db.one<MonthlySummaryRow>(
    `SELECT month, sales_cents::int, appointments, avg_sale_cents, occupancy::float, clients, new_clients, returning_clients, sales_by_channel, changes
     FROM monthly_summaries ORDER BY month DESC LIMIT 1`,
  );
  const z = utcToZonedParts(now, tz);
  const monthStart = zonedTimeToUtc(z.y, z.m, 1, 0, 0, tz);
  const nextMonth = new Date(Date.UTC(z.y, z.m, 1));
  const monthEnd = zonedTimeToUtc(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth() + 1, 1, 0, 0, tz);
  const mtd = await db.one<{ done: number; ahead: number }>(
    `SELECT count(*) FILTER (WHERE starts_at <= $3)::int AS done, count(*) FILTER (WHERE starts_at > $3)::int AS ahead
     FROM bookings WHERE starts_at >= $1 AND starts_at < $2 AND status IN ('booked','completed')`,
    [monthStart, monthEnd, now],
  );
  const monthly = {
    latest,
    thisMonth: {
      label: new Intl.DateTimeFormat('en-AU', { month: 'long', timeZone: tz }).format(now),
      done: mtd?.done ?? 0, ahead: mtd?.ahead ?? 0, dayOfMonth: z.d, daysInMonth: new Date(Date.UTC(z.y, z.m, 0)).getUTCDate(),
    },
  };

  return {
    monthly, newClientSources,
    weeks: [thisWeek, lastWeek, eightAgo],
    trend: trendMetrics.map((m, i) => ({
      label: i === 8 ? 'This wk' : `${8 - i}w ago`,
      utilisation: m.utilisation,
    })),
    leadsBySource,
    leadToFirstBooking: conv ?? { leads: 0, converted: 0 },
    firstBookingToPack: { firstTimers: packConv?.first_timers ?? 0, boughtPack: packConv?.bought_pack ?? 0 },
    lifecycle,
    packs: { creditsOutstanding: packs?.credits ?? 0, expiringIn30: packs?.expiring ?? 0, activePacks: packs?.active ?? 0 },
    referrals: referrals.map((r) => ({ partner: r.partner, type: r.type, clients: r.clients, last8Weeks: r.last8weeks })),
  };
}
