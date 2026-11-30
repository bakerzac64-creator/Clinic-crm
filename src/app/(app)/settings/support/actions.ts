'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';

const DURATIONS_HOURS = [1, 4, 24, 72, 168];

export async function grantSupportAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const supportUserId = String(form.get('support_user_id') ?? '');
  const scope = String(form.get('scope') ?? '');
  const hours = Number(form.get('hours'));
  const reason = String(form.get('reason') ?? '').trim();
  if (!['read', 'read_write'].includes(scope)) return { error: 'Choose what support can do.' };
  if (!DURATIONS_HOURS.includes(hours)) return { error: 'Choose how long access lasts.' };
  if (reason.length < 5) return { error: 'Say briefly what support should look at.' };
  const { ip } = await requestMeta();
  const res = await tenantDb(s, async (db) => {
    const staff = await db.one<{ name: string }>('SELECT name FROM users WHERE id = $1 AND is_platform_admin', [supportUserId]);
    if (!staff) return null;
    const g = await db.one<{ id: string }>(
      `INSERT INTO support_grants (clinic_id, granted_by, support_user_id, scope, reason, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING id`,
      [s.clinic.id, s.user.id, supportUserId, scope, reason.slice(0, 500), hours],
    );
    await audit(db, {
      clinicId: s.clinic.id, userId: s.user.id, action: 'support.granted', entity: 'support_grant', entityId: g!.id,
      detail: { support_user: staff.name, scope, hours }, ip,
    });
    return staff.name;
  });
  if (!res) return { error: 'Choose a support person from the list.' };
  revalidatePath('/settings/support');
  return { ok: `${res} can now open your clinic until access ends. You can end it here at any time.` };
}

export async function revokeSupportAction(form: FormData) {
  const s = await requireClinicUser('settings.manage');
  const id = String(form.get('grant_id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const r = await db.one('UPDATE support_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL AND expires_at > now() RETURNING id', [id]);
    if (r) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'support.revoked', entity: 'support_grant', entityId: id, ip });
  });
  revalidatePath('/settings/support');
}
