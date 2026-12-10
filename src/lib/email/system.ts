/**
 * Emails to staff (invites, test emails). Not marketing, so no unsubscribe
 * link; still checked against the clinic's bounce/complaint list.
 */
import type { Db } from '../db';
import { escapeHtml } from './render';
import { buildRawEmail, isPlainAddress } from './mime';
import { emailSender, type EmailSendResult, type EmailSender } from './sender';

export async function sendStaffEmail(
  db: Db,
  a: { clinicId: string; to: string; subject: string; body: string; fromName: string; replyTo?: string | null; kind: string; sender?: EmailSender },
): Promise<EmailSendResult> {
  const to = a.to.trim().toLowerCase();
  if (!isPlainAddress(to)) return { ok: false, error: 'That email address doesn’t look right.' };
  const sup = await db.one<{ reason: string }>(`SELECT reason FROM email_suppressions WHERE email = $1 AND cleared_at IS NULL`, [to]);
  if (sup) return { ok: false, error: sup.reason === 'bounce' ? 'Emails to this address bounced before.' : 'This address marked an earlier email as spam.' };
  const sender = a.sender ?? emailSender();
  const html = `<!doctype html><html lang="en-AU"><body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d2b2b;max-width:560px;margin:0 auto;padding:24px 20px">${
    a.body.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>')}</p>`).join('')
  }</body></html>`;
  const raw = buildRawEmail({ from: { name: a.fromName, email: sender.fromAddress }, to, replyTo: a.replyTo ?? null, subject: a.subject, text: a.body, html });
  return sender.send({ to, raw, tags: { clinic: a.clinicId, kind: a.kind } });
}
