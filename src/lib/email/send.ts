/**
 * Sends one queued client email: re-checks the address and the person's
 * choices right before it goes, renders it with the clinic's name, Reply-To
 * and Spam Act footer, and records what happened on the message.
 */
import type { Db } from '../db';
import { buildRawEmail, isPlainAddress } from './mime';
import { renderEmail } from './render';
import { emailSender, isRetryable, type EmailSender } from './sender';
import { oneClickUrl, preferencesUrl, unsubscribeToken } from './unsubscribe';

export interface EmailDeps {
  withDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>;
  sender?: EmailSender;
}

export interface ClinicEmailIdentity {
  clinicName: string;
  fromName: string;
  replyTo: string | null;
  contactLine: string | null;
}

/** The clinic's from-name, Reply-To and footer contact line (defaults when not set). */
export async function clinicEmailIdentity(db: Db): Promise<ClinicEmailIdentity> {
  const r = await db.one<{ name: string; from_name: string | null; reply_to: string | null; contact_line: string | null; address: string | null }>(
    `SELECT c.name, e.from_name, e.reply_to, e.contact_line,
            (SELECT l.address FROM locations l ORDER BY l.created_at LIMIT 1) AS address
     FROM clinics c LEFT JOIN email_settings e ON e.clinic_id = c.id WHERE c.id = app_clinic_id()`,
  );
  if (!r) throw new Error('clinic not visible');
  return {
    clinicName: r.name,
    fromName: r.from_name?.trim() || r.name,
    replyTo: r.reply_to?.trim() || null,
    contactLine: r.contact_line?.trim() || r.address?.trim() || null,
  };
}

/** Why this address can't be emailed right now, or null when it can. */
export async function emailBlock(db: Db, a: { clientId: string; email: string | null; purpose: string }): Promise<string | null> {
  const email = a.email?.trim().toLowerCase() ?? '';
  if (!email || !isPlainAddress(email)) return 'No usable email address on file.';
  const r = await db.one<{ invalid: string | null; suppressed: string | null; marketing: string | null; transactional: string | null }>(
    `SELECT (SELECT coalesce(email_invalid_reason, 'invalid') FROM clients WHERE id = $1 AND email_invalid_at IS NOT NULL) AS invalid,
            (SELECT reason FROM email_suppressions WHERE email = $2 AND cleared_at IS NULL LIMIT 1) AS suppressed,
            (SELECT status FROM consents WHERE client_id = $1 AND channel = 'email' AND purpose = 'marketing' ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS marketing,
            (SELECT status FROM consents WHERE client_id = $1 AND channel = 'email' AND purpose = 'transactional' ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS transactional`,
    [a.clientId, email],
  );
  if (r?.suppressed === 'complaint') return 'They marked an earlier email as spam.';
  if (r?.suppressed === 'bounce' || r?.invalid) return 'Their email address bounced. Check it with them.';
  if (r?.transactional === 'withdrawn') return 'They unsubscribed from all emails.';
  if (a.purpose === 'marketing' && r?.marketing === 'withdrawn') return 'They unsubscribed from offers and news.';
  return null;
}

export type DeliverOutcome = 'sent' | 'failed' | 'blocked' | 'retry' | 'gone';

export async function deliverEmail(messageId: string, deps: EmailDeps): Promise<DeliverOutcome> {
  const sender = deps.sender ?? emailSender();
  const prep = await deps.withDb(async (db) => {
    const m = await db.one<{ id: string; clinic_id: string; client_id: string; body: string; subject: string | null; purpose: 'transactional' | 'marketing'; email: string | null }>(
      `SELECT m.id, m.clinic_id, m.client_id, m.body, m.subject, m.purpose, c.email
       FROM messages m JOIN clients c ON c.id = m.client_id
       WHERE m.id = $1 AND m.status = 'queued' AND m.channel = 'email' AND m.direction = 'out' AND c.deleted_at IS NULL
       FOR UPDATE OF m SKIP LOCKED`,
      [messageId],
    );
    if (!m) return null;
    const block = await emailBlock(db, { clientId: m.client_id, email: m.email, purpose: m.purpose });
    if (block) {
      await db.query(`UPDATE messages SET status = 'rejected', error = $2 WHERE id = $1`, [m.id, block]);
      return { blocked: true as const };
    }
    const who = await clinicEmailIdentity(db);
    const token = unsubscribeToken(m.clinic_id, m.client_id);
    const { text, html } = renderEmail(m.body, { clinicName: who.clinicName, contactLine: who.contactLine, preferencesUrl: preferencesUrl(token), purpose: m.purpose });
    const to = m.email!.trim();
    const raw = buildRawEmail({
      from: { name: who.fromName, email: sender.fromAddress }, to, replyTo: who.replyTo,
      subject: m.subject?.trim() || `A message from ${who.clinicName}`, text, html,
      // One-click unsubscribe (Gmail/Yahoo bulk-sender rules) on offers; service emails link to the choices page.
      headers: m.purpose === 'marketing'
        ? { 'List-Unsubscribe': `<${oneClickUrl(token)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : { 'List-Unsubscribe': `<${preferencesUrl(token)}>` },
    });
    // Claim it so a second runner can't send it too while SES answers.
    await db.query(`UPDATE messages SET status = 'sent', to_address = $2 WHERE id = $1`, [m.id, to.toLowerCase()]);
    return { blocked: false as const, m, raw, to };
  });
  if (!prep) return 'gone';
  if (prep.blocked) return 'blocked';

  const res = await sender.send({ to: prep.to, raw: prep.raw, tags: { clinic: prep.m.clinic_id, message: prep.m.id, kind: prep.m.purpose } });
  return deps.withDb(async (db) => {
    if (res.ok) {
      await db.query(
        `UPDATE messages SET sent_at = now(), provider_id = $2, error = NULL,
                flags = CASE WHEN $3 THEN array_append(flags, 'test_mode') ELSE flags END WHERE id = $1`,
        [prep.m.id, res.providerId, res.test],
      );
      return 'sent';
    }
    const retry = isRetryable(res.error);
    await db.query(`UPDATE messages SET status = $2, error = $3 WHERE id = $1`, [prep.m.id, retry ? 'queued' : 'failed', res.error.slice(0, 300)]);
    return retry ? 'retry' : 'failed';
  });
}
