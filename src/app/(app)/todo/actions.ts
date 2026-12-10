'use server';

import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';

export async function markTaskDoneAction(form: FormData): Promise<void> {
  const s = await requireClinicUser('tasks.write');
  const id = String(form.get('task_id') ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  await tenantDb(s, async (db) => {
    const r = await db.one<{ id: string }>(`UPDATE tasks SET done_at = now(), updated_at = now() WHERE id = $1 AND done_at IS NULL RETURNING id`, [id]);
    if (r) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'task.done', entity: 'task', entityId: id });
  });
  revalidatePath('/todo');
}
