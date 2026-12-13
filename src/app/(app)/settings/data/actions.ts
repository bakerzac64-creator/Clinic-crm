'use server';

import { redirect } from 'next/navigation';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { clearSessionCookie, requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { closeClinic } from '@/lib/privacy';

/** Owner closes the clinic's Tendwise account. Data is deleted after 60 days unless reopened. */
export async function closeClinicAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('export.all');
  if (s.role !== 'owner' || s.support) return { error: 'Only the clinic owner can close the account.' };
  const typed = String(form.get('confirm_name') ?? '').trim();
  if (typed.toLowerCase() !== s.clinic.name.trim().toLowerCase()) return { error: `Type the clinic’s name (${s.clinic.name}) to confirm.` };
  const reason = String(form.get('reason') ?? '').trim() || null;
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const r = await closeClinic(db, s.clinic.id, reason);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.closed', entity: 'clinic', entityId: s.clinic.id, detail: { deleteAfter: r.deleteAfter.toISOString() }, ip });
  });
  await clearSessionCookie();
  redirect('/login?closed=1');
}
