/**
 * Text campaigns: preview who a campaign reaches, queue it, and send what's due.
 *
 * - preview() runs every recipient through the same consent, opt-out and
 *   weekly-cap rules as marketing automations, and prices the send.
 * - queueCampaign() claims a draft (so a double click can't send twice), checks
 *   everyone again and writes one queued `messages` row per person. Wording
 *   with outcome claims or clinical words is refused (AHPRA).
 * - sendDue() hands queued texts to the clinic's own Mobile Message account
 *   (or test mode) once their time comes, never between 8 pm and 8 am. Mobile
 *   Message also dedupes on the message id (Idempotency-Key).
 * - A STOP reply rejects any of that person's texts still queued (textback engine).
 */
import { withTenant, type Db } from '../db';
import { complianceFlags, outsideQuietHours, QUIET_END_HOUR, QUIET_START_HOUR } from '../messaging/rules';
import { utcToZonedParts } from '../fresha/parse-utils';
import { deliver, type Deps } from '../textback/engine';
import { loadSmsCredentials } from '../textback/sms';
import {
  audienceSql, CAMPAIGN_SKIP_LABELS, checkRecipient, estimate, parseAudience, personalise, unknownMergeFields,
  type Audience, type CampaignSkip,
} from './audience';

export interface Campaign {
  id: string;
  name: string;
  body: string;
  audience: Audience;
  status: 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled';
  send_at: Date | null;
  recipient_count: number | null;
  credit_count: number | null;
  skipped: Record<string, number>;
  queued_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
}

export async function loadCampaign(db: Db, id: string): Promise<Campaign | null> {
  const c = await db.one<Campaign>(
    `SELECT id, name, body, audience, status, send_at, recipient_count, credit_count, skipped, queued_at, finished_at, created_at
     FROM campaigns WHERE id = $1`, [id],
  );
  return c ? { ...c, audience: parseAudience(c.audience) } : null;
}

interface ClinicInfo { name: string; timezone: string; booking_url: string | null }

async function clinicInfo(db: Db): Promise<ClinicInfo> {
  const c = await db.one<ClinicInfo>(
    `SELECT name, timezone, nullif(brand->>'booking_url', '') AS booking_url FROM clinics WHERE id = app_clinic_id()`,
  );
  if (!c) throw new Error('clinic not visible');
  return c;
}

export interface Recipient { clientId: string; firstName: string; text: string }

export interface Preview {
  matched: number;
  recipients: Recipient[];
  skipped: Partial<Record<CampaignSkip, number>>;
  credits: number;
  cents: number;
  /** Wording problems that stop the campaign being sent. */
  problems: string[];
  /** The text as the first recipient (or a sample person) gets it. */
  sample: string;
  testMode: boolean;
}

/** Everyone the audience matches, with what they'd receive and why others are left out. */
export async function preview(db: Db, c: Pick<Campaign, 'body' | 'audience'>, now = new Date()): Promise<Preview> {
  const clinic = await clinicInfo(db);
  const q = audienceSql(c.audience);
  const rows = await db.query<{
    id: string; first_name: string; phone_e164: string | null;
    marketing: 'granted' | 'withdrawn' | null; other: 'granted' | 'withdrawn' | null; last_marketing: Date | null;
  }>(
    `WITH aud AS (${q.sql})
     SELECT c.id, c.first_name, c.phone_e164,
            (SELECT status FROM consents k WHERE k.client_id = c.id AND k.channel = 'sms' AND k.purpose = 'marketing'
              ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS marketing,
            (SELECT status FROM consents k WHERE k.client_id = c.id AND k.channel = 'sms' AND k.purpose IN ('enquiry_sms','transactional')
              ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS other,
            (SELECT max(coalesce(m.sent_at, m.scheduled_for, m.created_at)) FROM messages m
              WHERE m.client_id = c.id AND m.purpose = 'marketing' AND m.direction = 'out' AND m.status <> 'rejected') AS last_marketing
     FROM clients c JOIN aud ON aud.id = c.id
     ORDER BY c.first_name, c.id`,
    [now, ...q.params],
  );
  const recipients: Recipient[] = [];
  const skipped: Partial<Record<CampaignSkip, number>> = {};
  for (const r of rows) {
    const check = checkRecipient({
      phoneE164: r.phone_e164, marketingConsent: { status: r.marketing }, otherSmsConsent: { status: r.other },
      lastMarketingAt: r.last_marketing ? new Date(r.last_marketing) : null,
    }, now);
    if (!check.ok) {
      skipped[check.reason] = (skipped[check.reason] ?? 0) + 1;
      continue;
    }
    recipients.push({ clientId: r.id, firstName: r.first_name, text: personalise(c.body, { firstName: r.first_name, clinicName: clinic.name, bookingUrl: clinic.booking_url }) });
  }
  const sample = recipients[0]?.text ?? personalise(c.body, { firstName: 'Sam', clinicName: clinic.name, bookingUrl: clinic.booking_url });
  const { credits, cents } = estimate(recipients.map((r) => r.text));
  return {
    matched: rows.length, recipients, skipped, credits, cents,
    problems: wordingProblems(c.body, sample, !!clinic.booking_url),
    sample, testMode: !(await loadSmsCredentials(db)),
  };
}

/** Reasons the wording can't go out as it is. */
export function wordingProblems(body: string, sample: string, hasBookingLink: boolean): string[] {
  const out: string[] = [];
  if (!body.trim()) out.push('Write the message first.');
  for (const f of complianceFlags(sample)) out.push(`The wording ${f}. Health services can’t advertise that, so reword it.`);
  for (const f of unknownMergeFields(body)) out.push(`{${f}} isn’t something we can fill in. Use {first_name}, {clinic_name} or {booking_link}.`);
  if (body.includes('{booking_link}') && !hasBookingLink) out.push('Add your booking link on the Automations page, or take {booking_link} out.');
  if (sample.length > 612) out.push('The message is too long (more than 4 texts each).');
  return out;
}

export type QueueResult =
  | { ok: true; queued: number; sendAt: Date; delayed: boolean }
  | { ok: false; error: string };

/**
 * Queues every eligible person's text. `expected` is the count the person saw
 * on screen; if it has changed since, nothing is queued and they check again.
 */
export async function queueCampaign(
  db: Db, a: { clinicId: string; campaignId: string; userId: string; sendAt: Date; expected: number; now?: Date },
): Promise<QueueResult> {
  const now = a.now ?? new Date();
  const claimed = await db.one<{ id: string }>(
    `UPDATE campaigns SET status = 'scheduled' WHERE id = $1 AND status = 'draft' RETURNING id`, [a.campaignId],
  );
  if (!claimed) return { ok: false, error: 'This campaign has already been sent or cancelled.' };
  const c = (await loadCampaign(db, a.campaignId))!;
  const p = await preview(db, c, now);
  const undo = async (error: string): Promise<QueueResult> => {
    await db.query(`UPDATE campaigns SET status = 'draft' WHERE id = $1`, [a.campaignId]);
    return { ok: false, error };
  };
  if (p.problems.length) return undo(p.problems[0]);
  if (!p.recipients.length) return undo('Nobody in this group can be texted yet. See who’s left out and why below.');
  if (p.recipients.length !== a.expected) {
    return undo(`The number of people changed (now ${p.recipients.length}, was ${a.expected}). Check the list again, then send.`);
  }
  const clinic = await clinicInfo(db);
  const requested = a.sendAt.getTime() < now.getTime() ? now : a.sendAt;
  const sendAt = outsideQuietHours(requested, clinic.timezone);

  for (const r of p.recipients) {
    await db.query(
      `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, scheduled_for, flags, author, author_user_id, campaign_id, decided_by, decided_at)
       VALUES ($1, $2, 'sms', 'out', $3, 'marketing', 'queued', $4, '{campaign}', 'staff', $5, $6, $5, now())`,
      [a.clinicId, r.clientId, r.text, sendAt, a.userId, a.campaignId],
    );
  }
  const skipped = Object.fromEntries(Object.entries(p.skipped).map(([k, n]) => [CAMPAIGN_SKIP_LABELS[k as CampaignSkip], n]));
  await db.query(
    `UPDATE campaigns SET send_at = $2, recipient_count = $3, credit_count = $4, skipped = $5, sent_by = $6, queued_at = now() WHERE id = $1`,
    [a.campaignId, sendAt, p.recipients.length, p.credits, JSON.stringify(skipped), a.userId],
  );
  return { ok: true, queued: p.recipients.length, sendAt, delayed: sendAt.getTime() > requested.getTime() + 1000 };
}

/** Stops a scheduled or sending campaign; texts already sent stay sent. */
export async function cancelCampaign(db: Db, campaignId: string): Promise<number> {
  const c = await db.one<{ id: string }>(
    `UPDATE campaigns SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status IN ('scheduled','sending','draft') RETURNING id`, [campaignId],
  );
  if (!c) return 0;
  const r = await db.query<{ id: string }>(
    `UPDATE messages SET status = 'rejected', error = 'Campaign cancelled' WHERE campaign_id = $1 AND status = 'queued' RETURNING id`, [campaignId],
  );
  return r.length;
}

/** True between 8 am and 8 pm clinic time. */
export function withinSendingHours(at: Date, tz: string): boolean {
  const h = utcToZonedParts(at, tz).h;
  return h >= QUIET_END_HOUR && h < QUIET_START_HOUR;
}

/** Background deps: the clinic's own SMS account, no AI. */
export function campaignDeps(clinicId: string): Deps {
  return { withDb: (fn) => withTenant({ clinicId, userId: null }, fn), ai: null };
}

/**
 * Sends this clinic's campaign texts that are due, up to `limit`, then marks
 * finished campaigns as sent. Returns how many went out and how many failed.
 */
export async function sendDue(clinicId: string, deps: Deps, opts: { limit?: number; campaignId?: string; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const due = await deps.withDb(async (db) => {
    const { timezone } = await clinicInfo(db);
    if (!withinSendingHours(now, timezone)) return [];
    const ids = await db.query<{ id: string; campaign_id: string }>(
      `SELECT m.id, m.campaign_id FROM messages m JOIN campaigns c ON c.id = m.campaign_id
       WHERE m.status = 'queued' AND m.scheduled_for <= $1 AND c.status IN ('scheduled','sending')
         AND ($2::uuid IS NULL OR m.campaign_id = $2)
       ORDER BY m.scheduled_for, m.created_at LIMIT $3`,
      [now, opts.campaignId ?? null, opts.limit ?? 500],
    );
    const campaigns = [...new Set(ids.map((r) => r.campaign_id))];
    if (campaigns.length) await db.query(`UPDATE campaigns SET status = 'sending' WHERE id = ANY($1) AND status = 'scheduled'`, [campaigns]);
    return ids;
  });
  let sent = 0;
  let failed = 0;
  for (const m of due) {
    if (await deliver(m.id, deps)) sent++;
    else failed++;
  }
  await deps.withDb((db) => db.query(
    `UPDATE campaigns c SET status = 'sent', finished_at = now()
     WHERE c.status = 'sending' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.campaign_id = c.id AND m.status = 'queued')`,
  ));
  return { sent, failed };
}

export interface CampaignResults { sent: number; delivered: number; failed: number; queued: number; stopped: number; replies: number; optedOut: number; testMode: number }

/** How a sent campaign went: delivery, replies and opt-outs since it went out. */
export async function results(db: Db, campaignId: string): Promise<CampaignResults> {
  const r = await db.one<CampaignResults>(
    `WITH out AS (SELECT * FROM messages WHERE campaign_id = $1),
          first AS (SELECT min(sent_at) AS at FROM out)
     SELECT count(*) FILTER (WHERE status IN ('sent','delivered'))::int AS sent,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status = 'queued')::int AS queued,
            count(*) FILTER (WHERE status = 'rejected')::int AS stopped,
            count(*) FILTER (WHERE 'test_mode' = ANY(flags))::int AS "testMode",
            (SELECT count(DISTINCT i.client_id)::int FROM messages i, first
              WHERE i.direction = 'in' AND i.channel = 'sms' AND i.created_at >= first.at
                AND i.client_id IN (SELECT client_id FROM out WHERE status IN ('sent','delivered'))) AS replies,
            (SELECT count(DISTINCT k.client_id)::int FROM consents k, first
              WHERE k.channel = 'sms' AND k.purpose = 'marketing' AND k.status = 'withdrawn' AND k.captured_at >= first.at
                AND k.client_id IN (SELECT client_id FROM out)) AS "optedOut"
     FROM out`,
    [campaignId],
  );
  return r!;
}
