'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { clinicEmailIdentity } from '@/lib/email/send';
import { isPlainAddress } from '@/lib/email/mime';
import { allowedDomains, emailConfig, recipientAllowed } from '@/lib/email/sender';
import { sendStaffEmail } from '@/lib/email/system';

/** From-name, Reply-To and the contact line every email ends with. */
export async function saveEmailSettingsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const fromName = String(form.get('from_name') ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
  const replyTo = String(form.get('reply_to') ?? '').trim().toLowerCase() || null;
  const contact = String(form.get('contact_line') ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
  if (replyTo && !isPlainAddress(replyTo)) return { error: 'The reply-to address doesn’t look right.' };
  if (fromName && /[<>@"]/.test(fromName)) return { error: 'Leave email addresses and quote marks out of the name.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(
      `INSERT INTO email_settings (clinic_id, from_name, reply_to, contact_line) VALUES ($1, $2, $3, $4)
       ON CONFLICT (clinic_id) DO UPDATE SET from_name = $2, reply_to = $3, contact_line = $4`,
      [s.clinic.id, fromName, replyTo, contact],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'email.settings_changed', entity: 'clinic', entityId: s.clinic.id, detail: { from_name: fromName, reply_to: !!replyTo }, ip });
  });
  revalidatePath('/settings');
  return { ok: 'Saved. Emails now go out with these details.' };
}

/** Sends a short test email to the signed-in person. */
export async function sendTestEmailAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const cfg = emailConfig();
  const to = String(form.get('to') ?? '').trim().toLowerCase() || s.user.email;
  if (!isPlainAddress(to)) return { error: 'That email address doesn’t look right.' };
  const domains = allowedDomains();
  const res = await tenantDb(s, async (db) => {
    const who = await clinicEmailIdentity(db);
    return sendStaffEmail(db, {
      clinicId: s.clinic.id, to, fromName: who.fromName, replyTo: who.replyTo, kind: 'test',
      subject: `Test email from ${who.clinicName}`,
      body: `Hi ${s.user.name.split(' ')[0]},\n\nThis is a test from your CRM. Client emails will come from “${who.fromName}”${who.replyTo ? ` and replies will go to ${who.replyTo}` : ''}.\n\n${who.clinicName}${who.contactLine ? ` · ${who.contactLine}` : ''}`,
    });
  });
  if (!res.ok) return { error: res.error };
  if (!cfg.live) return { warning: 'Email is in test mode, so nothing was actually sent. It goes live once the Amazon SES key is added.' };
  if (!recipientAllowed(to, domains)) return { warning: `This server only really emails ${domains!.join(', ')} addresses, so nothing was sent to ${to}.` };
  return { ok: `Sent to ${to}. It can take a minute to arrive (check junk too).` };
}

/** Lets an address be emailed again (for example after the client fixed their mailbox). */
export async function clearSuppressionAction(form: FormData) {
  const s = await requireClinicUser('settings.manage');
  const id = String(form.get('id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const r = await db.one<{ email: string }>(
      `UPDATE email_suppressions SET cleared_at = now(), cleared_by = $2 WHERE id = $1 AND cleared_at IS NULL RETURNING email`, [id, s.user.id],
    );
    if (!r) return;
    await db.query(`UPDATE clients SET email_invalid_at = NULL, email_invalid_reason = NULL WHERE lower(email) = $1`, [r.email]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'email.suppression_cleared', entity: 'email_suppression', entityId: id, ip });
  });
  revalidatePath('/settings');
}
