'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { withTenant } from '@/lib/db';
import { aiClient } from '@/lib/textback/ai';
import { addStarterFaqs, deleteFaq, saveFaq } from '@/lib/textback/faq';
import { handleMissedCall, OUTCOME_LABELS } from '@/lib/textback/missed';
import { disconnectSms, loadSmsCredentials, mobileMessageSender, saveSmsCredentials } from '@/lib/textback/sms';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

export async function saveTextbackSettingsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const enabled = form.get('enabled') === 'on';
  const signOff = str(form, 'sign_off').slice(0, 80) || null;
  const hours = str(form, 'hours_text').slice(0, 200) || null;
  const { ip } = await requestMeta();
  const approved = await tenantDb(s, async (db) => {
    const n = (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM faq_cards WHERE approved_at IS NOT NULL`))?.n ?? 0;
    await db.query(
      `INSERT INTO textback_settings (clinic_id, enabled, sign_off, hours_text, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (clinic_id) DO UPDATE SET enabled = $2, sign_off = $3, hours_text = $4, updated_by = $5`,
      [s.clinic.id, enabled, signOff, hours, s.user.id],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'textback.settings_changed', detail: { enabled }, ip });
    return n;
  });
  revalidatePath('/text-back');
  if (enabled && !approved) return { warning: 'Text-back is on. Approve at least one FAQ answer, otherwise every question goes straight to your team.' };
  return { ok: enabled ? 'Text-back is on. Your website form now offers “text me a reply”.' : 'Text-back is off. The website form no longer offers texts.' };
}

export async function connectSmsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const username = str(form, 'username');
  const password = str(form, 'password');
  const number = str(form, 'number').replace(/\D/g, '');
  const signingSecret = str(form, 'signing_secret') || null;
  if (!username || !password) return { error: 'Add the API username and password from Mobile Message (Settings > API).' };
  if (!/^(614\d{8}|04\d{8})$/.test(number)) return { error: 'Add your Mobile Message dedicated number, e.g. 0400 000 010.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await saveSmsCredentials(db, s.clinic.id, { username, password, number, signingSecret });
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'textback.sms_connected', detail: { signed: !!signingSecret }, ip });
  });
  revalidatePath('/text-back');
  return { ok: 'Saved. Now paste the two webhook links into Mobile Message (Settings > API > Webhook URLs), then send yourself a test.' };
}

export async function disconnectSmsAction(_prev: ActionResult): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await disconnectSms(db);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'textback.sms_connected', detail: { disconnected: true }, ip });
  });
  revalidatePath('/text-back');
  return { warning: 'Disconnected. Text-back is back in test mode: nothing is sent.' };
}

/** Sends one text to the owner's own mobile through the connected account. */
export async function sendTestSmsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const to = str(form, 'to').replace(/\D/g, '');
  if (!/^(614\d{8}|04\d{8})$/.test(to)) return { error: 'Add your own Australian mobile number.' };
  const creds = await tenantDb(s, async (db) => loadSmsCredentials(db));
  if (!creds) return { error: 'Connect Mobile Message first.' };
  const res = await mobileMessageSender(creds).send({
    to: to.startsWith('04') ? `+61${to.slice(1)}` : `+${to}`,
    message: `Test from ${s.clinic.name}: your text-back is connected. Reply to this text to check replies arrive in the CRM.`,
    customRef: `test-${Date.now()}`,
  });
  return res.ok ? { ok: 'Sent. Check your phone.' } : { error: res.error };
}

export async function saveFaqAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const res = await tenantDb(s, (db) => saveFaq(db, s.clinic.id, s.user.id, {
    id: str(form, 'id') || null, question: str(form, 'question'), answer: str(form, 'answer'), approve: form.get('approve') === 'on',
  }));
  revalidatePath('/text-back');
  if (!res.ok) return { error: res.error };
  return res.approved ? { ok: 'Saved and approved. The AI can use this answer now.' } : { warning: 'Saved, not approved yet. The AI won’t use it until you tick “Approved”.' };
}

export async function deleteFaqAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  await tenantDb(s, (db) => deleteFaq(db, s.clinic.id, s.user.id, str(form, 'id')));
  revalidatePath('/text-back');
  return { ok: 'Deleted.' };
}

export async function addStarterFaqsAction(_prev: ActionResult): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const n = await tenantDb(s, (db) => addStarterFaqs(db, s.clinic.id, s.user.id));
  revalidatePath('/text-back');
  return n ? { ok: `Added ${n} starter questions. Fill in each answer, then approve it.` } : { ok: 'You already have all the starter questions.' };
}

export async function saveMissedCallsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const enabled = form.get('missed_calls_enabled') === 'on';
  const raw = str(form, 'forward_number').replace(/\D/g, '');
  const forward = raw ? (/^0[2-478]\d{8}$/.test(raw) ? `+61${raw.slice(1)}` : /^61[2-478]\d{8}$/.test(raw) ? `+${raw}` : null) : null;
  if (raw && !forward) return { error: 'That Tendwise number doesn’t look like an Australian number.' };
  if (enabled && !forward) return { error: 'Add your Tendwise number first: it’s where your phone forwards missed calls.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(
      `INSERT INTO textback_settings (clinic_id, missed_calls_enabled, forward_number, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (clinic_id) DO UPDATE SET missed_calls_enabled = $2, forward_number = $3, updated_by = $4`,
      [s.clinic.id, enabled, forward, s.user.id],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'textback.settings_changed', detail: { missed_calls: enabled }, ip });
  });
  revalidatePath('/text-back');
  return { ok: enabled ? 'Missed-call texts are on. Now set up forwarding on your phone with the codes below.' : 'Saved. Missed-call texts are off.' };
}

/** Test mode only: pretend a call from this number was missed. */
export async function simulateMissedCallAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const raw = str(form, 'from').replace(/\D/g, '');
  const from = /^0\d{9}$/.test(raw) ? `+61${raw.slice(1)}` : /^61\d{9}$/.test(raw) ? `+${raw}` : raw === '' ? 'anonymous' : null;
  if (!from) return { error: 'Type an Australian number, or leave it blank for a private number.' };
  const live = await tenantDb(s, (db) => loadSmsCredentials(db));
  if (live) return { error: 'Your SMS account is connected, so test calls are off. Ring your own number from another phone and don’t answer.' };
  const d = await handleMissedCall(s.clinic.id, { callSid: `sim-${Date.now()}`, from }, {
    withDb: (fn) => withTenant({ clinicId: s.clinic.id, userId: s.user.id }, fn), ai: aiClient(),
  });
  revalidatePath('/text-back');
  return { ok: `Test call logged: ${OUTCOME_LABELS[d.outcome]}.${d.clientId ? ' Open the caller from the list below to reply as them.' : ''}` };
}
