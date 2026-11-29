'use server';

import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';

export async function moveLeadAction(form: FormData) {
  const s = await requireClinicUser('leads.write');
  const leadId = String(form.get('lead_id') ?? '');
  const stageId = String(form.get('stage_id') ?? '');
  const lostReason = String(form.get('lost_reason') ?? '').trim() || null;
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const before = await db.one<{ from_stage: string }>(
      `SELECT ps.name AS from_stage FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id WHERE l.id = $1`,
      [leadId],
    );
    const to = await db.one<{ name: string; is_lost: boolean }>('SELECT name, is_lost FROM pipeline_stages WHERE id = $1', [stageId]);
    if (!before || !to) return;
    await db.query(
      `UPDATE leads SET pipeline_stage_id = $2, stage_changed_at = now(), lost_reason = CASE WHEN $3 THEN coalesce($4, lost_reason) ELSE NULL END
       WHERE id = $1`,
      [leadId, stageId, to.is_lost, lostReason],
    );
    await audit(db, {
      clinicId: s.clinic.id, userId: s.user.id, action: 'lead.stage_changed', entity: 'lead', entityId: leadId,
      detail: { from: before.from_stage, to: to.name }, ip,
    });
  });
  revalidatePath('/pipeline');
}
