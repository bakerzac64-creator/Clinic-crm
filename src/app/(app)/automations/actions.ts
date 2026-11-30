'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { runAutomations } from '@/lib/messaging/engine';
import { recipeByKey, type AutomationSettings } from '@/lib/messaging/recipes';
import { complianceFlags } from '@/lib/messaging/rules';

/** Switch on/off, approval mode, wording and timing for one recipe. */
export async function saveAutomationAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const key = String(form.get('recipe_key') ?? '');
  const recipe = recipeByKey(key);
  if (!recipe) return { error: 'Unknown automation.' };
  const enabled = form.get('enabled') === 'on';
  const approval = form.get('approval_mode') === 'on';
  const body = String(form.get('body') ?? '').trim();
  const subject = String(form.get('subject') ?? '').trim();
  const before = recipe.defaultDelaysHours.every((d) => d < 0);
  const delays = String(form.get('timing') ?? '')
    .split(/[,\s]+/).filter(Boolean).map(Number);
  if (!body) return { error: 'The message can’t be empty.' };
  if (body.length > 612) return { error: 'Keep the message under 612 characters (4 SMS).' };
  if (!delays.length || delays.some((d) => !Number.isFinite(d) || d < 0 || d > 24 * 120)) {
    return { error: 'Timing should be hours, for example 24 or 24, 72.' };
  }
  const settings: AutomationSettings = {
    body: body === recipe.defaultBody ? undefined : body,
    subject: subject === recipe.defaultSubject ? undefined : subject || undefined,
    delaysHours: delays.map((d) => (before ? -d : d)).sort((a, b) => a - b),
  };
  if (JSON.stringify(settings.delaysHours) === JSON.stringify(recipe.defaultDelaysHours)) delete settings.delaysHours;
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(
      `INSERT INTO automations (clinic_id, recipe_key, enabled, approval_mode, settings) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (clinic_id, recipe_key) DO UPDATE SET enabled = $3, approval_mode = $4, settings = $5`,
      [s.clinic.id, key, enabled, approval, settings],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'automation.changed', entity: 'automation', detail: { recipe: key, enabled, approval_mode: approval }, ip });
  });
  revalidatePath('/automations');
  const flags = complianceFlags(body);
  if (flags.length) return { warning: `Saved, but this wording ${flags.join(', ')}. Messages using it will wait for your approval.` };
  return { ok: enabled ? (approval ? 'Saved. Messages will wait for your approval.' : 'Saved. Messages will be queued without approval.') : 'Saved. This automation is off.' };
}

export async function saveBookingLinkAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const url = String(form.get('booking_url') ?? '').trim();
  if (url && !/^https:\/\/[^\s]+$/.test(url)) return { error: 'Use a full https:// link.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(
      `UPDATE clinics SET brand = jsonb_set(brand, '{booking_url}', to_jsonb($2::text)) WHERE id = $1`,
      [s.clinic.id, url],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.settings_changed', detail: { booking_url: url }, ip });
  });
  revalidatePath('/automations');
  return { ok: 'Booking link saved.' };
}

/** Runs the automations for this clinic now (normally every few minutes on a schedule). */
export async function runNowAction(_prev: ActionResult): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const { ip } = await requestMeta();
  const r = await tenantDb(s, async (db) => {
    const r = await runAutomations(db, s.clinic.id);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'automation.run', detail: { drafted: r.drafted, queued: r.queued, skipped: r.skipped }, ip });
    return r;
  });
  revalidatePath('/automations');
  revalidatePath('/messages');
  const parts = [
    `${r.drafted} waiting for your approval`,
    r.queued ? `${r.queued} queued` : null,
    `${r.skipped} skipped (no consent, no contact details or the weekly limit)`,
  ].filter(Boolean);
  const held = r.held.length ? `\nHeld because no booking data has arrived for a week: ${r.held.join(', ')}.` : '';
  return { ok: `Checked. ${parts.join(', ')}.${held}`, link: undefined };
}
