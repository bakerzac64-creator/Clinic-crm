'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import type { WidgetSettings } from '@/lib/website/widget';

export async function saveWidgetAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const settings: WidgetSettings = {
    heading: String(form.get('heading') ?? '').trim().slice(0, 80) || undefined,
    intro: String(form.get('intro') ?? '').trim().slice(0, 300) || undefined,
    show_reviews: form.get('show_reviews') === 'on',
  };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(
      `INSERT INTO web_widgets (clinic_id, type, settings) VALUES ($1, 'form', $2)
       ON CONFLICT (clinic_id, type) DO UPDATE SET settings = $2`,
      [s.clinic.id, settings],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.settings_changed', detail: { website_widget: settings }, ip });
  });
  revalidatePath('/settings/website');
  return { ok: 'Saved. Your website shows the change straight away.' };
}

/** New key: the old snippet stops working (for example after spam). */
export async function newWidgetKeyAction(_prev: ActionResult): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(`UPDATE web_widgets SET public_key = encode(gen_random_bytes(12), 'hex') WHERE type = 'form'`);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.settings_changed', detail: { website_widget: 'new key' }, ip });
  });
  revalidatePath('/settings/website');
  return { warning: 'New snippet made. Replace the old one on your website, which has stopped working.' };
}
