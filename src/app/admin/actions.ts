'use server';

import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { getSession, requestMeta, requirePlatformAdmin } from '@/lib/auth/session';
import { withTenant } from '@/lib/db';

/** Support person opens a clinic that has granted them access. */
export async function startSupportSessionAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = String(form.get('clinic_id') ?? '');
  const { ip } = await requestMeta();
  const ok = await withTenant({ clinicId, userId: s.user.id }, async (db) => {
    const g = await db.one<{ id: string; scope: string }>(
      `SELECT id, scope FROM support_grants
       WHERE clinic_id = $1 AND support_user_id = $2 AND revoked_at IS NULL AND expires_at > now()
       ORDER BY expires_at DESC LIMIT 1`,
      [clinicId, s.user.id],
    );
    if (!g) return false;
    await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE id = $2', [clinicId, s.sessionId]);
    await audit(db, {
      clinicId, userId: s.user.id, action: 'support.session_started', actorKind: 'support',
      entity: 'support_grant', entityId: g.id, detail: { scope: g.scope }, ip,
    });
    return true;
  });
  redirect(ok ? '/dashboard' : '/admin');
}

/** Leaves the clinic and returns to the console. */
export async function endSupportSessionAction() {
  const s = await getSession();
  if (!s) redirect('/login');
  const { ip } = await requestMeta();
  if (s.support && s.clinic) {
    const clinicId = s.clinic.id;
    await withTenant({ clinicId, userId: s.user.id }, async (db) => {
      await db.query('UPDATE sessions SET active_clinic_id = NULL WHERE id = $1', [s.sessionId]);
      await audit(db, {
        clinicId, userId: s.user.id, action: 'support.session_ended', actorKind: 'support',
        entity: 'support_grant', entityId: s.support!.grantId, ip,
      });
    });
  }
  redirect(s.user.is_platform_admin ? '/admin' : '/');
}
