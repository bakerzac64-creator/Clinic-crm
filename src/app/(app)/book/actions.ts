'use server';

import { redirect } from 'next/navigation';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { findClient } from '@/lib/fresha/import';
import { normalizeAuPhone, normalizeEmail } from '@/lib/phone';
import { bookHref } from '@/lib/book';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

/**
 * A caller who isn't on file yet: just enough to book them (name, mobile,
 * email, how they heard). If the mobile or email is already on a record, we
 * use that record instead of making a duplicate.
 */
export async function quickAddClientAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const first = str(form, 'first_name');
  if (!first) return { error: 'First name is required.' };
  const phone = str(form, 'phone') || null;
  const emailRaw = str(form, 'email');
  const email = normalizeEmail(emailRaw);
  if (emailRaw && !email) return { error: 'That email address doesn’t look right.' };
  const phoneE164 = normalizeAuPhone(phone);
  if (phone && !phoneE164) return { error: 'That mobile number doesn’t look right.' };
  const { ip } = await requestMeta();
  const id = await tenantDb(s, async (db) => {
    const dup = await findClient(db, { email, phoneE164 });
    if (dup) return dup;
    const c = await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, last_name, phone, phone_e164, email, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [s.clinic.id, first, str(form, 'last_name') || null, phone, phoneE164, email, str(form, 'source') || 'Phone call'],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'client.created', entity: 'client', entityId: c!.id, detail: { via: 'quick book' }, ip });
    return c!.id;
  });
  redirect(bookHref({ client: id, slot: str(form, 'slot') || undefined, from: str(form, 'from') || undefined }));
}

/**
 * After booking in the booking system: a task, due at the booking time, to
 * check it came through. Nothing is booked here: the booking system is the
 * record of truth and its booking reaches the CRM by import or email.
 */
export async function addCheckTaskAction(form: FormData) {
  const s = await requireClinicUser('tasks.write');
  const client = str(form, 'client');
  const at = new Date(str(form, 'at'));
  const what = str(form, 'what').slice(0, 160);
  await tenantDb(s, async (db) => {
    const c = await db.one<{ first_name: string }>(`SELECT first_name FROM clients WHERE id = $1 AND deleted_at IS NULL`, [client]);
    if (!c) return;
    await db.query(
      `INSERT INTO tasks (clinic_id, title, client_id, assigned_user_id, origin, due_at) VALUES ($1, $2, $3, $4, 'manual', $5)`,
      [s.clinic.id, `Check ${c.first_name}'s booking is in the booking system: ${what}`, client, s.user.id, Number.isNaN(at.getTime()) ? new Date() : at],
    );
  });
  redirect(bookHref({ client, slot: str(form, 'slot') || undefined, from: str(form, 'from') || undefined, noted: true }));
}
