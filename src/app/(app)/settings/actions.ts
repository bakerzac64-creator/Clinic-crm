'use server';

import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';

/** Revoke one of your own sessions, or (owners) any session of a staff member in this clinic. */
export async function revokeSessionAction(form: FormData) {
  const s = await requireClinicUser();
  const sessionId = String(form.get('session_id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const target = await db.one<{ user_id: string }>('SELECT user_id FROM sessions WHERE id = $1', [sessionId]);
    if (!target) return;
    const isOwn = target.user_id === s.user.id;
    if (!isOwn) {
      if (!s.permissions.has('staff.manage')) return;
      // Owner may only revoke sessions of people who are members of this clinic.
      const member = await db.one('SELECT 1 FROM memberships WHERE user_id = $1 AND clinic_id = $2', [target.user_id, s.clinic.id]);
      if (!member) return;
    }
    await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'session.revoked', entity: 'session', entityId: sessionId, detail: { target_user: target.user_id }, ip });
  });
  revalidatePath('/settings');
}
