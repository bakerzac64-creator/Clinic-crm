'use server';

import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import type { Db } from '@/lib/db';
import { stillNeeded } from '@/lib/messaging/engine';

async function decide(db: Db, s: { clinic: { id: string }; user: { id: string } }, id: string, approve: boolean, ip: string | null) {
  const m = await db.one<{ automation_run_id: string | null }>(
    `SELECT automation_run_id FROM messages WHERE id = $1 AND status = 'pending_approval' FOR UPDATE`,
    [id],
  );
  if (!m) return 'gone';
  // Re-check the trigger: booking still on, pack still not bought, not rebooked.
  const needed = approve ? await stillNeeded(db, id) : true;
  const status = approve && needed ? 'queued' : 'rejected';
  await db.query(`UPDATE messages SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [id, status, s.user.id]);
  if (m.automation_run_id) {
    await db.query(`UPDATE automation_runs SET status = $2, skipped_reason = $3 WHERE id = $1`, [
      m.automation_run_id,
      status === 'queued' ? 'scheduled' : 'skipped',
      status === 'queued' ? null : approve ? 'No longer needed when approved' : 'Rejected by staff',
    ]);
  }
  await audit(db, {
    clinicId: s.clinic.id, userId: s.user.id, action: status === 'queued' ? 'message.approved' : 'message.rejected',
    entity: 'message', entityId: id, detail: approve && !needed ? { reason: 'no longer needed' } : {}, ip,
  });
  return status;
}

export async function decideMessageAction(form: FormData) {
  const s = await requireClinicUser('automations.edit');
  const id = String(form.get('message_id') ?? '');
  const approve = form.get('decision') === 'approve';
  const { ip } = await requestMeta();
  await tenantDb(s, (db) => decide(db, s, id, approve, ip));
  revalidatePath('/messages');
}

export async function approveAllAction() {
  const s = await requireClinicUser('automations.edit');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    // Flagged wording always needs a look, so "approve all" leaves those.
    const ids = await db.query<{ id: string }>(
      `SELECT id FROM messages WHERE status = 'pending_approval' AND cardinality(flags) = 0 ORDER BY scheduled_for LIMIT 200`,
    );
    for (const { id } of ids) await decide(db, s, id, true, ip);
  });
  revalidatePath('/messages');
}
