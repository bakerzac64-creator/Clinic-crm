'use server';

import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { normaliseLayout, type LayoutItem } from '@/lib/dashboard-layout';

export type LayoutSaveResult = { ok: true; layout: LayoutItem[] } | { ok: false; error: string };

/** Saves the signed-in person's own dashboard layout. */
export async function saveDashboardLayoutAction(raw: unknown): Promise<LayoutSaveResult> {
  const s = await requireClinicUser('dashboard.view');
  if (s.support) return { ok: false, error: 'Support access can’t change a staff member’s dashboard.' };
  const layout = normaliseLayout(raw);
  await tenantDb(s, (db) =>
    db.query(
      `INSERT INTO dashboard_layouts (clinic_id, user_id, layout) VALUES ($1, $2, $3)
       ON CONFLICT (clinic_id, user_id) DO UPDATE SET layout = EXCLUDED.layout, updated_at = now()`,
      [s.clinic.id, s.user.id, JSON.stringify(layout)],
    ),
  );
  return { ok: true, layout };
}

/** Puts the signed-in person's dashboard back to the default layout. */
export async function resetDashboardLayoutAction(): Promise<LayoutSaveResult> {
  const s = await requireClinicUser('dashboard.view');
  if (s.support) return { ok: false, error: 'Support access can’t change a staff member’s dashboard.' };
  await tenantDb(s, (db) => db.query('DELETE FROM dashboard_layouts WHERE clinic_id = $1 AND user_id = $2', [s.clinic.id, s.user.id]));
  return { ok: true, layout: normaliseLayout(null) };
}
