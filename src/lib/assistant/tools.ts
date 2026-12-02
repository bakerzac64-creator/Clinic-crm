/**
 * Read-only clinic data the assistant can look up. Every tool runs inside the
 * signed-in user's tenant transaction (row-level security applies) and checks
 * the user's permissions, so the assistant can never see more than the person
 * asking.
 *
 * Privacy: these results are sent to the model provider, so they carry the
 * least that answers the question. Clients appear as first name and last
 * initial with a link to their record. No phone numbers, emails, dates of
 * birth, notes, tags, message bodies or feedback text ever leave the database
 * through here.
 */
import type { Db } from '../db';
import type { Permission } from '../permissions';
import { dayOf } from '../calendar';
import { loadAppointments } from '../calendar-data';
import { loadFollowUp } from '../followup';
import { loadDashboard } from '../dashboard';
import { STAGE_LABELS, type LifecycleStage } from '../lifecycle';
import { sourceLabel } from '../sources';
import { dateOnly, dateTime, money } from '../format';

export interface ToolContext {
  db: Db;
  tz: string;
  permissions: Set<Permission>;
  now?: Date;
}

/** "Samantha Kelly" → "Samantha K." Only ever this much of a name goes to the model. */
export function shortName(first: string | null | undefined, last?: string | null): string {
  const f = String(first ?? '').trim().split(/\s+/)[0] || 'Client';
  const l = String(last ?? '').trim();
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}

const clientLink = (id: string) => `/clients/${id}`;

type ToolDef = {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  perm: Permission;
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
};

const TOOLS: ToolDef[] = [
  {
    name: 'appointments',
    description:
      'Booked and completed appointments for one or more days (cancelled and no-shows left out). Use for "who is coming in", "what does today/tomorrow/this week look like". Times are in the clinic timezone.',
    input_schema: {
      type: 'object',
      properties: {
        from_date: { type: 'string', description: 'First day, YYYY-MM-DD in the clinic timezone. Leave out for today.' },
        days: { type: 'integer', minimum: 1, maximum: 7, description: 'How many days, 1 to 7. Default 1.' },
      },
    },
    perm: 'clients.read',
    async run(input, { db, tz, now }) {
      const days = Math.min(7, Math.max(1, Math.floor(Number(input.days) || 1)));
      const first = dayOf(tz, typeof input.from_date === 'string' ? input.from_date : null, now);
      let last = first;
      for (let i = 1; i < days; i++) last = dayOf(tz, last.next, now);
      const appts = await loadAppointments(db, first.day.start, last.day.end, false);
      return {
        from: first.day.key, to: last.day.key, count: appts.length,
        appointments: appts.slice(0, 80).map((a) => ({
          at: dateTime(a.starts_at, tz), minutes: Math.round((+a.ends_at - +a.starts_at) / 60000),
          service: a.service, room: a.resource, status: a.status,
          client: shortName(a.first_name, a.last_name), link: clientLink(a.client_id),
          visit_number: a.visit_no, pack_sessions_left: a.pack_left,
        })),
        truncated: appts.length > 80,
      };
    },
  },
  {
    name: 'follow_up',
    description:
      'The follow-up list: clients overdue for their next visit with nothing booked (pack holders first), clients with unused pack sessions and nothing booked, and free chamber hours over the next 7 days.',
    input_schema: { type: 'object', properties: {} },
    perm: 'clients.read',
    async run(_input, { db, tz, now, permissions }) {
      const f = await loadFollowUp(db, tz, false, now);
      const revenue = permissions.has('revenue.view');
      return {
        due_back_total: f.dueBackTotal,
        due_back: f.dueBack.map((d) => ({
          client: shortName(d.first_name, d.last_name), link: clientLink(d.id), visits: d.visits,
          last_visit: dateOnly(d.last_at, tz), days_since: d.days_since, usual_gap_days: d.usual_gap, pack_sessions_left: d.credits_left,
        })),
        unused_packs_total: { clients: f.packsTotal.clients, sessions: f.packsTotal.credits, ...(revenue && { value: money(f.packsTotal.valueCents) }) },
        unused_packs: f.packs.map((p) => ({
          client: shortName(p.first_name, p.last_name), link: clientLink(p.client_id), sessions_left: p.credits_left,
          expires: p.expires_at ? dateOnly(p.expires_at, tz) : 'no expiry', last_visit: p.last_at ? dateOnly(p.last_at, tz) : null,
        })),
        free_chamber_hours_next_7_days: f.freeDays.map((d) => ({
          day: d.key, free_hours: d.freeHours,
          free_starts: d.slots.slice(0, 12).map((s) => ({ at: dateTime(s.at, tz), chambers_free: s.free })),
        })),
      };
    },
  },
  {
    name: 'clinic_numbers',
    description:
      'Dashboard numbers: this week, last week and 8 weeks ago (utilisation, sessions, new leads, new clients, won back, packs sold, revenue if allowed), the 9-week utilisation trend, clients per lifecycle stage, pack balances, how new clients heard about the clinic in the last 8 weeks, and the latest monthly summary from the booking system.',
    input_schema: { type: 'object', properties: {} },
    perm: 'dashboard.view',
    async run(_input, { db, tz, now, permissions }) {
      const d = await loadDashboard(db, tz, now);
      const revenue = permissions.has('revenue.view');
      const pc = (v: number | null) => (v == null ? null : Math.round(v * 1000) / 10);
      const m = d.monthly.latest;
      return {
        utilisation_target_percent: 75,
        weeks: d.weeks.map((w) => ({
          week: w.window.label, starts: dateOnly(w.window.start, tz), utilisation_percent: pc(w.utilisation),
          booked_hours: Math.round(w.bookedHours * 10) / 10, available_hours: w.availableHours, sessions: w.sessions,
          new_leads: w.newLeads, new_clients: w.newClients, won_back: w.wonBack, packs_sold: w.packsSold,
          ...(revenue && { revenue: money(w.revenueCents) }),
        })),
        utilisation_trend: d.trend.map((t) => ({ week: t.label, percent: pc(t.utilisation) })),
        lifecycle: d.lifecycle.map((l) => ({ stage: STAGE_LABELS[l.stage as LifecycleStage] ?? l.stage, clients: l.count })),
        packs: { active: d.packs.activePacks, sessions_outstanding: d.packs.creditsOutstanding, expiring_in_30_days: d.packs.expiringIn30 },
        new_clients_by_source_last_8_weeks: d.newClientSources,
        lead_to_first_booking: d.leadToFirstBooking,
        first_booking_to_pack: d.firstBookingToPack,
        this_month_so_far: d.monthly.thisMonth,
        latest_monthly_summary: m && {
          month: new Intl.DateTimeFormat('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(m.month)),
          appointments: m.appointments, occupancy_percent: pc(m.occupancy), clients: m.clients,
          new_clients: m.new_clients, returning_clients: m.returning_clients,
          ...(revenue && { sales: money(m.sales_cents), average_sale: money(m.avg_sale_cents) }),
          change_vs_previous_month: revenue
            ? m.changes
            : Object.fromEntries(Object.entries(m.changes ?? {}).filter(([k]) => k !== 'sales' && k !== 'avgSale')),
        },
      };
    },
  },
  {
    name: 'find_clients',
    description:
      'Look up clients by name (first, last or both). Returns up to 10 matches with stage, source, visit count, last and next visit and pack sessions left. Contact details are never returned.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'All or part of the client name.' } },
      required: ['name'],
    },
    perm: 'clients.read',
    async run(input, { db, tz, now }) {
      const name = String(input.name ?? '').trim().slice(0, 60);
      if (name.length < 2) return { error: 'Give at least two letters of the name.' };
      const like = `%${name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = await db.query<{
        id: string; first_name: string; last_name: string | null; lifecycle_stage: LifecycleStage; source: string | null;
        visits: number; last_at: Date | null; next_at: Date | null; credits_left: number;
      }>(
        `SELECT c.id, c.first_name, c.last_name, c.lifecycle_stage, c.source,
                (SELECT count(*)::int FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS visits,
                (SELECT max(starts_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS last_at,
                (SELECT min(starts_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'booked' AND b.starts_at > $2) AS next_at,
                coalesce((SELECT sum(p.credits_total - p.credits_used) FROM pack_purchases p
                          WHERE p.client_id = c.id AND (p.expires_at IS NULL OR p.expires_at > $2)), 0)::int AS credits_left
         FROM clients c
         WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL
           AND (c.first_name || ' ' || coalesce(c.last_name, '')) ILIKE $1
         ORDER BY c.last_visit_at DESC NULLS LAST, c.first_name
         LIMIT 10`,
        [like, now ?? new Date()],
      );
      return {
        matches: rows.map((r) => ({
          client: shortName(r.first_name, r.last_name), link: clientLink(r.id),
          stage: STAGE_LABELS[r.lifecycle_stage], source: sourceLabel(r.source), visits: r.visits,
          last_visit: r.last_at ? dateOnly(r.last_at, tz) : null, next_booking: r.next_at ? dateTime(r.next_at, tz) : null,
          pack_sessions_left: r.credits_left,
        })),
      };
    },
  },
  {
    name: 'pipeline',
    description: 'Open leads per pipeline stage, and the leads that have waited longest in their current stage.',
    input_schema: { type: 'object', properties: {} },
    perm: 'leads.read',
    async run(_input, { db, tz, now }) {
      const stages = await db.query<{ name: string; is_won: boolean; is_lost: boolean; leads: number }>(
        `SELECT s.name, s.is_won, s.is_lost, (SELECT count(*)::int FROM leads l WHERE l.pipeline_stage_id = s.id) AS leads
         FROM pipeline_stages s ORDER BY s.position`,
      );
      const waiting = await db.query<{ client_id: string; first_name: string; last_name: string | null; stage: string; source: string | null; stage_changed_at: Date }>(
        `SELECT c.id AS client_id, c.first_name, c.last_name, s.name AS stage, l.source, l.stage_changed_at
         FROM leads l JOIN pipeline_stages s ON s.id = l.pipeline_stage_id AND NOT s.is_won AND NOT s.is_lost
         JOIN clients c ON c.id = l.client_id AND c.deleted_at IS NULL
         ORDER BY l.stage_changed_at LIMIT 10`,
      );
      const t = (now ?? new Date()).getTime();
      return {
        stages: stages.map((s) => ({ stage: s.name, leads: s.leads, closed: s.is_won ? 'won' : s.is_lost ? 'lost' : undefined })),
        waiting_longest: waiting.map((w) => ({
          client: shortName(w.first_name, w.last_name), link: clientLink(w.client_id), stage: w.stage,
          source: sourceLabel(w.source), in_stage_since: dateOnly(w.stage_changed_at, tz),
          days_in_stage: Math.floor((t - +new Date(w.stage_changed_at)) / 86_400_000),
        })),
      };
    },
  },
  {
    name: 'messages_overview',
    description:
      'Automated messages: how many are waiting for approval and why some were flagged, what was sent in the last 7 days by status, and which automations are switched on. Message wording to clients is not included.',
    input_schema: { type: 'object', properties: {} },
    perm: 'automations.edit',
    async run(_input, { db }) {
      const pending = await db.query<{ recipe: string | null; n: number; flags: string[] }>(
        `SELECT a.recipe_key AS recipe, count(*)::int AS n,
                coalesce(array_agg(DISTINCT f) FILTER (WHERE f IS NOT NULL), '{}') AS flags
         FROM messages m
         LEFT JOIN automation_runs r ON r.id = m.automation_run_id
         LEFT JOIN automations a ON a.id = r.automation_id
         LEFT JOIN LATERAL unnest(m.flags) f ON true
         WHERE m.status = 'pending_approval'
         GROUP BY a.recipe_key`,
      );
      const recent = await db.query<{ status: string; channel: string; n: number }>(
        `SELECT status, channel, count(*)::int AS n FROM messages
         WHERE direction = 'out' AND created_at > now() - interval '7 days' GROUP BY status, channel ORDER BY status, channel`,
      );
      const autos = await db.query<{ recipe_key: string; enabled: boolean; approval_mode: boolean }>(
        `SELECT recipe_key, enabled, approval_mode FROM automations ORDER BY recipe_key`,
      );
      return {
        waiting_for_approval: pending.map((p) => ({ automation: p.recipe ?? 'manual', messages: p.n, flags: p.flags })),
        last_7_days: recent,
        automations: autos.map((a) => ({ automation: a.recipe_key, on: a.enabled, needs_approval: a.approval_mode })),
      };
    },
  },
];

/** The tools this user may use, in the shape the Messages API takes. Order is fixed so the prompt cache holds. */
export function toolsFor(perms: Set<Permission>) {
  return TOOLS.filter((t) => perms.has(t.perm)).map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}

/** Runs one tool call. Errors come back as text for the model, never thrown. */
export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { content: `Unknown tool ${name}.`, isError: true };
  if (!ctx.permissions.has(t.perm)) return { content: 'This person is not allowed to see that information.', isError: true };
  try {
    const out = await t.run(input && typeof input === 'object' ? (input as Record<string, unknown>) : {}, ctx);
    return { content: JSON.stringify(out), isError: false };
  } catch (e) {
    console.error('assistant tool failed', name, e);
    return { content: 'That lookup failed. Tell the person you could not get the data right now.', isError: true };
  }
}
