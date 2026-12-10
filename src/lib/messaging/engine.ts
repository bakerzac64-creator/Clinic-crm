/**
 * Automation engine: finds what each switched-on recipe should send, applies
 * the rules, and drafts the messages. Nothing leaves the CRM from here:
 * messaging/dispatch.ts sends approved ones when they're due.
 *
 * - One AutomationRun per client per trigger event (unique trigger_key), so a
 *   second pass never drafts the same message twice.
 * - Only triggers that came due in the last LOOKBACK_HOURS are picked up, so
 *   switching a recipe on doesn't message everyone from the past.
 * - Approval mode (the default) and any compliance flag leave the message as
 *   pending_approval for the owner.
 * - Booking-based recipes are held while the booking sync looks unhealthy.
 *
 * Runs inside a tenant transaction, so RLS confines it to one clinic.
 */
import type { Db } from '../db';
import {
  checkSend, complianceFlags, outsideQuietHours, renderTemplate, withMarketingFooter, SKIP_LABELS,
  type ConsentState, type MergeData,
} from './rules';
import { sessionTokenForBooking, sessionUrl } from '../session-pages/store';
import { effectiveRecipe, recipeByKey, type AutomationSettings, type RecipeKey } from './recipes';

export const LOOKBACK_HOURS = 72;
/** Booking recipes pause when no booking data has arrived for this long. */
export const SYNC_STALE_DAYS = 8;

interface Candidate {
  client_id: string;
  booking_id: string | null;
  trigger_key: string;
  due_at: Date;
  service: string | null;
  starts_at: Date | null;
  pack_credits: number | null;
  pack_expiry: Date | null;
  last_step: boolean;
}

const H = (h: number) => `make_interval(hours => ${Math.round(h)})`;

/** SQL per recipe returning candidates due within the lookback window. $1 = now. */
function candidateSql(key: RecipeKey, delay: number, isLast: boolean): string {
  const win = (due: string) => `${due} <= $1 AND ${due} > $1 - make_interval(hours => ${LOOKBACK_HOURS})`;
  const base = `NULL::uuid AS booking_id, NULL::text AS service, NULL::timestamptz AS starts_at,
                NULL::int AS pack_credits, NULL::timestamptz AS pack_expiry, ${isLast} AS last_step`;
  const notBookedSince = (since: string) => `NOT EXISTS (SELECT 1 FROM bookings b2 WHERE b2.client_id = l.client_id
                              AND b2.status IN ('booked','completed') AND b2.created_at >= ${since})`;
  switch (key) {
    case 'new_enquiry_reply':
    case 'lead_follow_up': {
      const due = `l.created_at + ${H(delay)}`;
      return `SELECT l.client_id, 'lead:${key === 'lead_follow_up' ? 'fu' : 'reply'}:' || l.id || ':${delay}' AS trigger_key,
                     ${due} AS due_at, ${base}
              FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
              WHERE NOT ps.is_won AND NOT ps.is_lost AND ps.position <= 1
                AND ${notBookedSince('l.created_at')} AND ${win(due)}
                ${key === 'new_enquiry_reply' ? `AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.client_id = l.client_id) /* AI text-back already replied */` : ''}`;
    }
    case 'booking_confirmation':
    case 'reminder': {
      const due = key === 'reminder' ? `b.starts_at + ${H(delay)}` : `b.created_at + ${H(delay)}`;
      return `SELECT b.client_id, 'booking:${key}:' || b.id AS trigger_key, ${due} AS due_at,
                     b.id AS booking_id, s.name AS service, b.starts_at,
                     NULL::int AS pack_credits, NULL::timestamptz AS pack_expiry, ${isLast} AS last_step
              FROM bookings b LEFT JOIN services s ON s.id = b.service_id
              WHERE b.status = 'booked' AND b.starts_at > $1 AND ${win(due)}`;
    }
    case 'post_session':
    case 'review_request':
    case 'first_visit_to_pack': {
      const due = `b.ends_at + ${H(delay)}`;
      const extra =
        key === 'post_session'
          ? `AND NOT EXISTS (SELECT 1 FROM bookings n WHERE n.client_id = b.client_id AND n.starts_at > b.ends_at AND n.status IN ('booked','completed'))`
          : key === 'first_visit_to_pack'
            ? `AND b.visit_no = 1 AND NOT EXISTS (SELECT 1 FROM pack_purchases p WHERE p.client_id = b.client_id)`
            : `AND (b.visit_no = 1 OR b.visit_no % 5 = 0)
               AND NOT EXISTS (SELECT 1 FROM automation_runs r JOIN automations a ON a.id = r.automation_id
                               WHERE a.recipe_key = 'review_request' AND r.client_id = b.client_id
                                 AND r.status <> 'skipped' AND r.created_at > $1 - interval '90 days')`;
      return `SELECT b.client_id, 'booking:${key}:' || b.id AS trigger_key, ${due} AS due_at,
                     b.id AS booking_id, s.name AS service, b.starts_at,
                     NULL::int AS pack_credits, NULL::timestamptz AS pack_expiry, ${isLast} AS last_step
              FROM (SELECT b.*, row_number() OVER (PARTITION BY b.client_id ORDER BY b.starts_at) AS visit_no
                    FROM bookings b WHERE b.status = 'completed') b
              LEFT JOIN services s ON s.id = b.service_id
              WHERE ${win(due)} ${extra}`;
    }
    case 'pack_low':
    case 'pack_expiring': {
      const due = key === 'pack_low' ? `p.updated_at + ${H(delay)}` : `p.expires_at + ${H(delay)}`;
      const cond = key === 'pack_low'
        ? `p.credits_total - p.credits_used = 2 AND (p.expires_at IS NULL OR p.expires_at > $1)`
        : `p.credits_total - p.credits_used > 0 AND p.expires_at > $1`;
      return `SELECT p.client_id, 'pack:${key}:' || p.id || ':${delay}' AS trigger_key, ${due} AS due_at,
                     NULL::uuid AS booking_id, NULL::text AS service, NULL::timestamptz AS starts_at,
                     p.credits_total - p.credits_used AS pack_credits, p.expires_at AS pack_expiry, ${isLast} AS last_step
              FROM pack_purchases p WHERE ${cond} AND ${win(due)}`;
    }
    case 'win_back': {
      const due = `lv.last_end + ${H(delay)}`;
      return `SELECT lv.client_id, 'client:win_back:' || lv.last_id || ':${delay}' AS trigger_key, ${due} AS due_at, ${base}
              FROM (SELECT DISTINCT ON (b.client_id) b.client_id, b.id AS last_id, b.ends_at AS last_end
                    FROM bookings b WHERE b.status = 'completed' ORDER BY b.client_id, b.ends_at DESC) lv
              WHERE NOT EXISTS (SELECT 1 FROM bookings n WHERE n.client_id = lv.client_id AND n.status = 'booked' AND n.starts_at > $1)
                AND ${win(due)}`;
    }
  }
}

/** Public link for a review request. */
export function reviewUrl(token: string): string {
  return `${(process.env.APP_BASE_URL ?? '').replace(/\/$/, '')}/r/${token}`;
}

/** Recipes that add the session page link and parking directions (when there are some). */
const SESSION_LINK_RECIPES: RecipeKey[] = ['booking_confirmation', 'reminder'];

const BOOKING_RECIPES: RecipeKey[] = ['booking_confirmation', 'reminder', 'post_session', 'review_request', 'first_visit_to_pack', 'win_back'];

export interface RunSummary {
  drafted: number;
  queued: number;
  skipped: number;
  held: string[];
  byRecipe: Record<string, { drafted: number; skipped: number }>;
}

function fmtWhen(d: Date | null, tz: string) {
  if (!d) return null;
  return new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    .format(new Date(d)).replace(/\s?([ap]m)/i, (m) => m.trim().toLowerCase());
}

async function consent(db: Db, clientId: string, channel: string, purpose: string): Promise<ConsentState> {
  const r = await db.one<{ status: 'granted' | 'withdrawn' }>(
    `SELECT status FROM consents WHERE client_id = $1 AND channel = $2 AND purpose = $3 ORDER BY captured_at DESC LIMIT 1`,
    [clientId, channel, purpose],
  );
  return { status: r?.status ?? null };
}

export async function runAutomations(db: Db, clinicId: string, now = new Date()): Promise<RunSummary> {
  const clinic = await db.one<{ name: string; timezone: string; booking_url: string | null; last_booking_data: Date | null; uses_fresha: boolean; parking: string | null }>(
    `SELECT c.name, c.timezone, c.brand->>'booking_url' AS booking_url,
            (SELECT l.parking FROM locations l ORDER BY l.created_at LIMIT 1) AS parking,
            greatest((SELECT max(created_at) FROM bookings), (SELECT max(created_at) FROM import_jobs),
                     (SELECT max(received_at) FROM inbound_emails)) AS last_booking_data,
            EXISTS (SELECT 1 FROM integrations i WHERE i.type = 'fresha') AS uses_fresha
     FROM clinics c WHERE c.id = $1`,
    [clinicId],
  );
  if (!clinic) throw new Error('clinic not visible');
  const syncStale = clinic.uses_fresha && (!clinic.last_booking_data || now.getTime() - new Date(clinic.last_booking_data).getTime() > SYNC_STALE_DAYS * 86400e3);

  const automations = await db.query<{ id: string; recipe_key: RecipeKey; approval_mode: boolean; settings: AutomationSettings }>(
    `SELECT id, recipe_key, approval_mode, settings FROM automations WHERE enabled ORDER BY recipe_key`,
  );
  const summary: RunSummary = { drafted: 0, queued: 0, skipped: 0, held: [], byRecipe: {} };

  for (const a of automations) {
    const base = recipeByKey(a.recipe_key);
    if (!base) continue;
    if (syncStale && BOOKING_RECIPES.includes(a.recipe_key)) {
      summary.held.push(base.name);
      continue;
    }
    const r = effectiveRecipe(base, a.settings);
    const stats = (summary.byRecipe[r.key] ??= { drafted: 0, skipped: 0 });

    for (const [i, delay] of r.delaysHours.entries()) {
      const rows = await db.query<Candidate>(candidateSql(r.key, delay, i === r.delaysHours.length - 1), [now]);
      for (const c of rows) {
        const run = await db.one<{ id: string }>(
          `INSERT INTO automation_runs (clinic_id, automation_id, client_id, booking_id, trigger_key, scheduled_for)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (clinic_id, automation_id, client_id, trigger_key) DO NOTHING RETURNING id`,
          [clinicId, a.id, c.client_id, c.booking_id, c.trigger_key, c.due_at],
        );
        if (!run) continue; // already handled on an earlier pass

        const client = await db.one<{ first_name: string; phone_e164: string | null; email: string | null; email_unusable: boolean }>(
          `SELECT first_name, phone_e164, email,
                  (email_invalid_at IS NOT NULL OR EXISTS (SELECT 1 FROM email_suppressions s WHERE s.email = lower(clients.email) AND s.cleared_at IS NULL)) AS email_unusable
           FROM clients WHERE id = $1 AND deleted_at IS NULL`,
          [c.client_id],
        );
        const lastMarketing = await db.one<{ at: Date | null }>(
          `SELECT max(coalesce(sent_at, scheduled_for, created_at)) AS at FROM messages
           WHERE client_id = $1 AND purpose = 'marketing' AND direction = 'out' AND status <> 'rejected'`,
          [c.client_id],
        );
        // SMS first; email when there's no mobile and the recipe allows it.
        const channel = r.channel === 'sms' && !client?.phone_e164 && r.emailFallback && client?.email ? 'email' : r.channel;
        const check = client
          ? checkSend({
              channel, purpose: r.purpose, phoneE164: client.phone_e164, email: client.email,
              marketingConsent: await consent(db, c.client_id, channel, 'marketing'),
              transactionalConsent: await consent(db, c.client_id, channel, 'transactional'),
              lastMarketingAt: lastMarketing?.at ? new Date(lastMarketing.at) : null, now,
              emailUnusable: client.email_unusable,
            })
          : ({ ok: false, reason: 'opted_out' } as const);
        if (!check.ok) {
          await db.query(`UPDATE automation_runs SET status = 'skipped', skipped_reason = $2 WHERE id = $1`, [run.id, SKIP_LABELS[check.reason]]);
          summary.skipped++;
          stats.skipped++;
          continue;
        }

        // Review requests get their own link: a page with the Google button and a private note.
        let reviewLink: string | null = null;
        if (r.key === 'review_request') {
          const rr = await db.one<{ token: string }>(
            `INSERT INTO review_requests (clinic_id, client_id, booking_id) VALUES ($1, $2, $3) RETURNING token`,
            [clinicId, c.client_id, c.booking_id],
          );
          reviewLink = reviewUrl(rr!.token);
        }
        // Booking messages carry the personal "what to expect" link when the service has a page.
        let sessionLink: string | null = null;
        if (c.booking_id && SESSION_LINK_RECIPES.includes(r.key)) {
          const token = await sessionTokenForBooking(db, clinicId, c.booking_id);
          if (token) sessionLink = sessionUrl(token);
        }
        const data: MergeData = {
          first_name: client!.first_name, clinic_name: clinic.name, service: c.service,
          booking_time: fmtWhen(c.starts_at, clinic.timezone), pack_credits: c.pack_credits,
          pack_expiry: c.pack_expiry ? new Intl.DateTimeFormat('en-AU', { timeZone: clinic.timezone, day: 'numeric', month: 'short' }).format(new Date(c.pack_expiry)) : null,
          booking_link: clinic.booking_url, review_link: reviewLink, session_link: sessionLink,
          parking: SESSION_LINK_RECIPES.includes(r.key) ? clinic.parking : null,
        };
        let body = renderTemplate(r.body, data);
        if (data.parking && !r.body.includes('{parking}')) body += ` Parking: ${/[.!?]$/.test(data.parking) ? data.parking : `${data.parking}.`}`;
        if (sessionLink && !r.body.includes('{session_link}')) body += ` What to expect: ${sessionLink}`;
        if (r.purpose === 'marketing') body = withMarketingFooter(body, channel, clinic.name);
        const flags = complianceFlags(body);
        const needsApproval = a.approval_mode || flags.length > 0;
        const sendAt = outsideQuietHours(new Date(Math.max(new Date(c.due_at).getTime(), now.getTime())), clinic.timezone);

        await db.query(
          `INSERT INTO messages (clinic_id, client_id, channel, direction, automation_run_id, body, subject, purpose, status, scheduled_for, flags)
           VALUES ($1, $2, $3, 'out', $4, $5, $6, $7, $8, $9, $10)`,
          [clinicId, c.client_id, channel, run.id, body, channel === 'email' ? r.subject : null, r.purpose,
           needsApproval ? 'pending_approval' : 'queued', sendAt, flags],
        );
        await db.query(`UPDATE automation_runs SET status = $2, scheduled_for = $3 WHERE id = $1`, [
          run.id, needsApproval ? 'awaiting_approval' : 'scheduled', sendAt,
        ]);
        if (r.key === 'lead_follow_up' && c.last_step) {
          await db.query(
            `INSERT INTO tasks (clinic_id, title, client_id, origin, due_at) VALUES ($1, $2, $3, 'automation', $4)`,
            [clinicId, `Call ${client!.first_name}: enquiry hasn’t booked after follow-ups`, c.client_id, sendAt],
          );
        }
        if (needsApproval) summary.drafted++;
        else summary.queued++;
        stats.drafted++;
      }
    }
  }
  return summary;
}

/**
 * Right before a draft is approved: is it still needed? (booking still on,
 * pack still not bought, not rebooked, lead not booked.)
 */
export async function stillNeeded(db: Db, messageId: string, now = new Date()): Promise<boolean> {
  const m = await db.one<{ recipe_key: RecipeKey; booking_id: string | null; client_id: string; run_created: Date }>(
    `SELECT a.recipe_key, r.booking_id, m.client_id, r.created_at AS run_created
     FROM messages m JOIN automation_runs r ON r.id = m.automation_run_id JOIN automations a ON a.id = r.automation_id
     WHERE m.id = $1`,
    [messageId],
  );
  if (!m) return true; // one-off message
  switch (m.recipe_key) {
    case 'booking_confirmation':
    case 'reminder':
      return !!(await db.one(`SELECT 1 FROM bookings WHERE id = $1 AND status = 'booked' AND starts_at > $2`, [m.booking_id, now]));
    case 'first_visit_to_pack':
      return !(await db.one(`SELECT 1 FROM pack_purchases WHERE client_id = $1`, [m.client_id]));
    case 'new_enquiry_reply':
    case 'lead_follow_up':
    case 'win_back':
      return !(await db.one(
        `SELECT 1 FROM bookings WHERE client_id = $1 AND status = 'booked' AND starts_at > now() AND created_at > $2`,
        [m.client_id, m.run_created],
      ));
    default:
      return true;
  }
}
