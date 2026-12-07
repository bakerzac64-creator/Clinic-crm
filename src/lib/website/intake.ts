/**
 * Website enquiries: what the embedded form sends, checked and turned into a
 * client, a lead in the first pipeline stage, consent records and a task.
 * Runs inside a tenant transaction for the widget's clinic.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { audit } from '../audit';
import { CALL_CONSENT_WORDING, recordCallConsent } from '../calls';
import { findClinicalWording } from '../clinical';
import type { Db } from '../db';
import { findClient } from '../fresha/import';
import { normalizeAuPhone, normalizeEmail } from '../phone';
import { asHeardFrom, NOT_ASKED } from '../sources';
import { SMS_CONSENT_WORDING } from '../textback/consent';

/** Submissions from one address per clinic per hour before we stop accepting. */
export const MAX_PER_HOUR = 5;
/** A real person takes a few seconds to fill the form; bots don't. */
export const MIN_FILL_MS = 3000;
export const MAX_FORM_AGE_MS = 24 * 3600e3;
export const MAX_MESSAGE = 500;

export const CONSENT_WORDING = (clinic: string) =>
  `Yes, ${clinic} can send me news and offers by SMS and email. I can opt out at any time.`;

// ── Form tokens: when the form was shown, signed, so a bot can't skip the wait ──

function secret(): Buffer {
  return Buffer.from(process.env.APP_ENCRYPTION_KEY ?? 'dev-only-not-secret', 'utf8');
}

export function formToken(widgetId: string, at = Date.now()): string {
  const mac = createHmac('sha256', secret()).update(`${widgetId}.${at}`).digest('base64url');
  return `${at}.${mac}`;
}

export function checkFormToken(widgetId: string, token: string, now = Date.now()): 'ok' | 'too_fast' | 'expired' | 'bad' {
  const [atStr, mac] = token.split('.');
  const at = Number(atStr);
  if (!Number.isFinite(at) || !mac) return 'bad';
  const want = createHmac('sha256', secret()).update(`${widgetId}.${at}`).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return 'bad';
  if (now - at < MIN_FILL_MS) return 'too_fast';
  if (now - at > MAX_FORM_AGE_MS) return 'expired';
  return 'ok';
}

export function ipHash(ip: string | null): string | null {
  return ip ? createHmac('sha256', secret()).update(`ip:${ip}`).digest('hex').slice(0, 32) : null;
}

/** utm_* parameters from the page the form sat on. */
export function utmFrom(pageUrl: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!pageUrl) return out;
  try {
    for (const [k, v] of new URL(pageUrl).searchParams) if (/^utm_[a-z]+$/.test(k) && v) out[k] = v.slice(0, 100);
  } catch { /* not a URL */ }
  return out;
}

export type Enquiry = {
  firstName: string; lastName: string; phone: string; email: string; interest: string; message: string;
  /** "How did you hear about us?" One of HEARD_FROM, or blank. */
  heardFrom?: string;
  marketingConsent: boolean;
  /** Ticked “happy to be called about this enquiry (maybe by an AI assistant)”. Never pre-ticked. */
  callConsent?: boolean;
  /** Ticked “text me a reply about this enquiry” (AI text-back). Never pre-ticked. */
  smsConsent?: boolean;
  pageUrl: string | null; referrer: string | null; ip: string | null;
};

export type EnquiryResult =
  | { ok: true; clientId: string; leadId: string | null; existing: boolean }
  | { ok: false; error: string };

/** Checks the fields a person typed. Returns an error to show them, or null. */
export function validateEnquiry(e: Enquiry): string | null {
  if (!e.firstName.trim()) return 'Please add your first name.';
  if (e.firstName.length > 80 || e.lastName.length > 80) return 'That name is too long.';
  if (!e.phone.trim() && !e.email.trim()) return 'Please add a mobile number or email so we can reply.';
  if (e.phone.trim() && !normalizeAuPhone(e.phone)) return 'That phone number doesn’t look right.';
  if (e.email.trim() && !normalizeEmail(e.email)) return 'That email address doesn’t look right.';
  if (e.callConsent && !e.phone.trim()) return 'Please add a mobile number so we can call you, or untick the call box.';
  if (e.smsConsent && !e.phone.trim()) return 'Please add a mobile number so we can text you, or untick the text box.';
  if (e.message.length > MAX_MESSAGE) return `Please keep your message under ${MAX_MESSAGE} characters.`;
  return null;
}

export async function saveEnquiry(
  db: Db, w: { clinicId: string; clinicName: string; widgetId: string }, e: Enquiry,
): Promise<EnquiryResult> {
  const invalid = validateEnquiry(e);
  if (invalid) return { ok: false, error: invalid };
  const hash = ipHash(e.ip);
  if (hash) {
    const recent = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM form_submissions WHERE ip_hash = $1 AND created_at > now() - interval '1 hour'`, [hash],
    );
    if ((recent?.n ?? 0) >= MAX_PER_HOUR) return { ok: false, error: 'We’ve had a few enquiries from you already. Please call the clinic instead.' };
  }

  const phone = e.phone.trim() || null;
  const phoneE164 = normalizeAuPhone(phone);
  const email = normalizeEmail(e.email);
  // Contact and booking details only: a message that reads as health details isn't kept.
  const clinical = findClinicalWording(e.message);
  const message = clinical.length ? null : e.message.trim() || null;
  const wording = CONSENT_WORDING(w.clinicName);
  const heardFrom = asHeardFrom(e.heardFrom);
  const callWording = CALL_CONSENT_WORDING(w.clinicName);

  const sub = await db.one<{ id: string }>(
    `INSERT INTO form_submissions (clinic_id, widget_id, page_url, utm, referrer, payload, consent_snapshot, ip_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [w.clinicId, w.widgetId, e.pageUrl?.slice(0, 500) ?? null, utmFrom(e.pageUrl), e.referrer?.slice(0, 500) ?? null,
     { first_name: e.firstName.trim(), last_name: e.lastName.trim() || null, phone, email, interest: e.interest.trim() || null,
       heard_from: heardFrom, message, message_removed: clinical.length > 0 },
     { marketing: e.marketingConsent, wording: e.marketingConsent ? wording : null,
       call: !!e.callConsent, call_wording: e.callConsent ? callWording : null,
       sms: !!e.smsConsent, sms_wording: e.smsConsent ? SMS_CONSENT_WORDING(w.clinicName) : null }, hash],
  );

  let clientId = await findClient(db, { email, phoneE164 });
  const existing = !!clientId;
  if (!clientId) {
    const c = await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, last_name, phone, phone_e164, email, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [w.clinicId, e.firstName.trim(), e.lastName.trim() || null, phone, phoneE164, email, heardFrom ?? 'Website'],
    );
    clientId = c!.id;
    await audit(db, { clinicId: w.clinicId, userId: null, actorKind: 'system', action: 'client.created', entity: 'client', entityId: clientId, detail: { via: 'website' } });
  } else {
    // Fill gaps only; never overwrite details the clinic already has.
    await db.query(
      `UPDATE clients SET phone = coalesce(phone, $2), phone_e164 = coalesce(phone_e164, $3), email = coalesce(email, $4),
              source = CASE WHEN $5::text IS NOT NULL AND (source IS NULL OR source = ANY($6)) THEN $5 ELSE source END
       WHERE id = $1`,
      [clientId, phone, phoneE164, email, heardFrom, NOT_ASKED],
    );
  }
  await db.query(`UPDATE form_submissions SET client_id = $2 WHERE id = $1`, [sub!.id, clientId]);

  // One open lead per person: a second enquiry doesn't add a duplicate card.
  let leadId: string | null = null;
  const open = await db.one<{ id: string }>(
    `SELECT l.id FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
     WHERE l.client_id = $1 AND NOT ps.is_won AND NOT ps.is_lost LIMIT 1`, [clientId],
  );
  const stage = await db.one<{ id: string }>(`SELECT id FROM pipeline_stages WHERE NOT is_won AND NOT is_lost ORDER BY position LIMIT 1`);
  if (!open && stage) {
    const l = await db.one<{ id: string }>(
      `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, form_submission_id) VALUES ($1, $2, $3, 'Website form', $4) RETURNING id`,
      [w.clinicId, clientId, stage.id, sub!.id],
    );
    leadId = l!.id;
    await audit(db, { clinicId: w.clinicId, userId: null, actorKind: 'system', action: 'lead.created', entity: 'lead', entityId: leadId, detail: { via: 'website' } });
  }

  if (e.marketingConsent) {
    for (const [channel, has] of [['sms', !!phoneE164], ['email', !!email]] as const) {
      if (!has) continue;
      await db.query(
        `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via)
         VALUES ($1, $2, $3, 'marketing', 'granted', $4, 'form')`,
        [w.clinicId, clientId, channel, wording],
      );
    }
  }

  // Only a tick adds call consent. An unticked box doesn't undo an earlier “yes” or “don't call”.
  if (e.callConsent && phoneE164) {
    await recordCallConsent(db, { clinicId: w.clinicId, clientId, granted: true, wording: callWording, via: 'form' });
  }

  // “Text me a reply”: only about this enquiry, never marketing. A tick after an earlier STOP counts as a fresh yes.
  if (e.smsConsent && phoneE164) {
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
       VALUES ($1, $2, 'sms', 'enquiry_sms', 'granted', $3, 'form', clock_timestamp())`,
      [w.clinicId, clientId, SMS_CONSENT_WORDING(w.clinicName)],
    );
  }

  const about = e.interest.trim() ? ` about ${e.interest.trim()}` : '';
  await db.query(
    `INSERT INTO tasks (clinic_id, title, client_id, lead_id, origin, due_at) VALUES ($1, $2, $3, $4, 'automation', now() + interval '2 hours')`,
    [w.clinicId, `Reply to ${e.firstName.trim()}'s website enquiry${about}${message ? `: “${message.slice(0, 80)}”` : ''}`, clientId, leadId ?? open?.id ?? null],
  );
  return { ok: true, clientId, leadId, existing };
}
