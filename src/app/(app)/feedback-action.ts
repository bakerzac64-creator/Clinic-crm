'use server';

import { requireClinicUser, tenantDb } from '@/lib/auth/session';

export async function sendFeedbackAction(_prev: { ok?: boolean; error?: string } | undefined, form: FormData) {
  const s = await requireClinicUser();
  const message = String(form.get('message') ?? '').trim().slice(0, 4000);
  const page = String(form.get('page') ?? '').slice(0, 200);
  if (!message) return { error: 'Write a message first.' };
  await tenantDb(s, (db) =>
    db.query('INSERT INTO feedback (clinic_id, user_id, page, message) VALUES ($1, $2, $3, $4)', [s.clinic.id, s.user.id, page, message]),
  );
  return { ok: true };
}
