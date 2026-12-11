'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { isCycle, isPlanKey, planName } from '@/lib/billing/plans';
import { BOOKING_SYSTEMS, isClinicType, isSpaceWord } from '@/lib/terms';

/** Owner picks the plan and monthly/yearly. The price comes from the database, never the form. */
export async function choosePlanAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('staff.manage');
  const tier = String(form.get('plan') ?? '');
  const cycle = String(form.get('cycle') ?? '');
  if (!isPlanKey(tier) || !isCycle(cycle)) return { error: 'Choose a plan.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query('SELECT clinic_choose_plan($1, $2)', [tier, cycle]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.plan_changed', detail: { tier, cycle }, ip });
  });
  revalidatePath('/settings/plan');
  return { ok: `Saved: ${planName(tier)}, ${cycle === 'annual' ? 'paid yearly' : 'paid monthly'}.` };
}

/** What kind of clinic, what clients book into, and the booking system in use. */
export async function saveClinicProfileAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const type = String(form.get('clinic_type') ?? '');
  const word = String(form.get('space_word') ?? '');
  const booking = String(form.get('booking_system') ?? '');
  if (!isClinicType(type) || !isSpaceWord(word) || !BOOKING_SYSTEMS.some((b) => b.key === booking)) return { error: 'Choose an option in each list.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query('UPDATE clinics SET clinic_type = $2, space_word = $3, booking_system = $4 WHERE id = $1', [s.clinic.id, type, word, booking]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.settings_changed', detail: { clinic_type: type, space_word: word, booking_system: booking }, ip });
  });
  revalidatePath('/', 'layout');
  return { ok: 'Saved. The calendar and Book screens use your new wording.' };
}
