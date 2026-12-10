/**
 * Bounce, complaint and delivery events from Amazon SES.
 *
 * SES configuration set → event destination (SNS topic) → POST /api/inbound/ses-events.
 * Every email we send carries `clinic` and `message` tags, and SES copies them
 * into each event, so the event lands in the right clinic without any
 * cross-clinic lookup.
 */
import { audit } from '../audit';
import type { Db } from '../db';
import { recordEmailOptOut } from './unsubscribe';

export type SesEvent =
  | { kind: 'bounce'; permanent: boolean; recipients: { email: string; detail: string }[]; sesMessageId: string; clinicId: string | null; messageId: string | null; subType: string }
  | { kind: 'complaint'; recipients: string[]; sesMessageId: string; clinicId: string | null; messageId: string | null }
  | { kind: 'delivery'; sesMessageId: string; clinicId: string | null; messageId: string | null; at: Date }
  | { kind: 'failed'; reason: string; sesMessageId: string; clinicId: string | null; messageId: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tag = (tags: Record<string, unknown> | undefined, k: string): string | null => {
  const v = tags?.[k];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && UUID.test(s) ? s : null;
};
const addr = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1');

/** Reads an SES event (event publishing or classic notification format). null = nothing we act on. */
export function parseSesEvent(message: string): SesEvent | null {
  let n: Record<string, any>;
  try {
    n = JSON.parse(message);
  } catch {
    return null;
  }
  const type = String(n?.eventType ?? n?.notificationType ?? '');
  const mail = n?.mail ?? {};
  const base = { sesMessageId: String(mail.messageId ?? ''), clinicId: tag(mail.tags, 'clinic'), messageId: tag(mail.tags, 'message') };
  if (!base.sesMessageId) return null;
  switch (type) {
    case 'Bounce': {
      const b = n.bounce ?? {};
      return {
        kind: 'bounce', ...base, permanent: b.bounceType === 'Permanent', subType: String(b.bounceSubType ?? ''),
        recipients: (b.bouncedRecipients ?? []).map((r: any) => ({ email: addr(r.emailAddress), detail: String(r.diagnosticCode ?? b.bounceSubType ?? '').slice(0, 200) }))
          .filter((r: { email: string }) => r.email.includes('@')),
      };
    }
    case 'Complaint':
      return { kind: 'complaint', ...base, recipients: (n.complaint?.complainedRecipients ?? []).map((r: any) => addr(r.emailAddress)).filter((e: string) => e.includes('@')) };
    case 'Delivery':
      return { kind: 'delivery', ...base, at: new Date(n.delivery?.timestamp ?? Date.now()) };
    case 'Reject':
      return { kind: 'failed', ...base, reason: `Amazon SES rejected it: ${String(n.reject?.reason ?? 'unknown reason')}`.slice(0, 200) };
    case 'Rendering Failure':
      return { kind: 'failed', ...base, reason: 'Amazon SES could not build the email.' };
    default:
      return null;
  }
}

async function findMessage(db: Db, ev: SesEvent) {
  if (ev.messageId) {
    const m = await db.one<{ id: string; client_id: string }>(`SELECT id, client_id FROM messages WHERE id = $1`, [ev.messageId]);
    if (m) return m;
  }
  return db.one<{ id: string; client_id: string }>(`SELECT id, client_id FROM messages WHERE provider_id = $1 AND channel = 'email'`, [ev.sesMessageId]);
}

export interface ApplyResult { suppressed: number; clientsMarked: number; messageUpdated: boolean }

/** Applies one SES event inside the clinic's tenant transaction. Safe to repeat (SNS can deliver twice). */
export async function applySesEvent(db: Db, clinicId: string, ev: SesEvent): Promise<ApplyResult> {
  const out: ApplyResult = { suppressed: 0, clientsMarked: 0, messageUpdated: false };
  const msg = await findMessage(db, ev);

  if (ev.kind === 'delivery') {
    if (msg) {
      const r = await db.query(`UPDATE messages SET status = 'delivered', delivered_at = $2 WHERE id = $1 AND status = 'sent' RETURNING id`, [msg.id, ev.at]);
      out.messageUpdated = r.length > 0;
    }
    return out;
  }
  if (ev.kind === 'failed') {
    if (msg) {
      const r = await db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1 AND status IN ('sent','queued') RETURNING id`, [msg.id, ev.reason]);
      out.messageUpdated = r.length > 0;
    }
    return out;
  }
  if (ev.kind === 'bounce' && !ev.permanent) {
    // Mailbox full, temporarily unavailable…: SES already retried. Note it, don't block the address.
    if (msg) {
      await db.query(
        `UPDATE messages SET error = $2, flags = CASE WHEN 'soft_bounce' = ANY(flags) THEN flags ELSE array_append(flags, 'soft_bounce') END WHERE id = $1`,
        [msg.id, `Temporary delivery problem (${ev.subType || 'soft bounce'}).`],
      );
      out.messageUpdated = true;
    }
    return out;
  }

  const reason = ev.kind === 'bounce' ? 'bounce' : 'complaint';
  const recipients = ev.kind === 'bounce' ? ev.recipients : ev.recipients.map((email) => ({ email, detail: 'Marked as spam' }));
  if (msg) {
    await db.query(
      `UPDATE messages SET status = CASE WHEN $3 = 'bounce' THEN 'failed' ELSE status END, error = $2,
              flags = CASE WHEN $3 = ANY(flags) THEN flags ELSE array_append(flags, $3) END WHERE id = $1`,
      [msg.id, reason === 'bounce' ? 'Email bounced: the address doesn’t work.' : 'They marked this email as spam.', reason],
    );
    out.messageUpdated = true;
  }
  for (const r of recipients) {
    const ins = await db.one<{ id: string }>(
      `INSERT INTO email_suppressions (clinic_id, email, reason, detail, message_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (clinic_id, email) WHERE cleared_at IS NULL DO NOTHING RETURNING id`,
      [clinicId, r.email, reason, r.detail || null, msg?.id ?? null],
    );
    if (ins) out.suppressed++;
    const clients = await db.query<{ id: string; first_name: string }>(
      `SELECT id, first_name FROM clients WHERE lower(email) = $1 AND deleted_at IS NULL`, [r.email],
    );
    for (const c of clients) {
      if (reason === 'bounce') {
        const marked = await db.one<{ id: string }>(
          `UPDATE clients SET email_invalid_at = now(), email_invalid_reason = 'Emails to this address bounce'
           WHERE id = $1 AND email_invalid_at IS NULL RETURNING id`, [c.id],
        );
        if (!marked) continue;
        out.clientsMarked++;
        await db.query(`UPDATE messages SET status = 'rejected', error = 'Email address bounced' WHERE client_id = $1 AND channel = 'email' AND status IN ('pending_approval','queued')`, [c.id]);
        await db.query(
          `INSERT INTO tasks (clinic_id, title, client_id, origin, due_at) VALUES ($1, $2, $3, 'automation', now())`,
          [clinicId, `Check ${c.first_name}’s email address: emails to it bounce`, c.id],
        );
        await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'email.bounced', entity: 'client', entityId: c.id });
      } else if (ins) {
        await recordEmailOptOut(db, { clinicId, clientId: c.id, scope: 'all', via: 'email_complaint' });
        await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'email.complaint', entity: 'client', entityId: c.id });
      }
    }
  }
  return out;
}
