'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { withTenant } from '@/lib/db';
import { aiClient } from '@/lib/textback/ai';
import { handleInbound, recordSmsOptOut, setAiPaused, staffReply, type Deps } from '@/lib/textback/engine';
import { loadSmsCredentials } from '@/lib/textback/sms';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const isId = (v: string) => /^[0-9a-f-]{36}$/i.test(v);

function deps(clinicId: string, userId: string): Deps {
  return { withDb: (fn) => withTenant({ clinicId, userId }, fn), ai: aiClient() };
}

export async function staffTextAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const conv = str(form, 'conversation_id');
  if (!isId(conv)) return { error: 'Conversation not found.' };
  const res = await staffReply(s.clinic.id, s.user.id, conv, str(form, 'text'), deps(s.clinic.id, s.user.id));
  revalidatePath(`/clients/${str(form, 'client_id')}`);
  return res.ok ? { ok: 'Sent. The AI stays quiet on this conversation for 24 hours.' } : { error: res.error };
}

export async function setAiPausedAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const conv = str(form, 'conversation_id');
  if (!isId(conv)) return { error: 'Conversation not found.' };
  const paused = str(form, 'paused') === '1';
  await tenantDb(s, (db) => setAiPaused(db, { clinicId: s.clinic.id, userId: s.user.id, conversationId: conv, paused }));
  revalidatePath(`/clients/${str(form, 'client_id')}`);
  return { ok: paused ? 'AI paused. Your team answers this one.' : 'The AI will answer their next text.' };
}

export async function stopTextsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const clientId = str(form, 'client_id');
  if (!isId(clientId)) return { error: 'Client not found.' };
  await tenantDb(s, (db) => recordSmsOptOut(db, { clinicId: s.clinic.id, clientId, via: 'staff', wording: 'Recorded by staff: asked not to be texted' }));
  revalidatePath(`/clients/${clientId}`);
  return { ok: 'Recorded. They won’t get any more texts.' };
}

/** Test mode only: type a text as if the client sent it, to see what the AI does. */
export async function simulateClientTextAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const clientId = str(form, 'client_id');
  const text = str(form, 'text').slice(0, 600);
  if (!isId(clientId) || !text) return { error: 'Type what the client would text.' };
  const ready = await tenantDb(s, async (db) => ({
    live: !!(await loadSmsCredentials(db)),
    phone: (await db.one<{ phone_e164: string | null }>(`SELECT phone_e164 FROM clients WHERE id = $1`, [clientId]))?.phone_e164 ?? null,
  }));
  if (ready.live) return { error: 'Your SMS account is connected, so test replies are turned off. Text the clinic number from a phone instead.' };
  if (!ready.phone) return { error: 'Add a mobile number to this client first.' };
  const r = await handleInbound(s.clinic.id, {
    kind: 'inbound', from: ready.phone, to: 'test', text, receivedAt: new Date(), dedupeKey: `sim:${Date.now()}:${Math.random().toString(36).slice(2)}`,
  }, deps(s.clinic.id, s.user.id));
  revalidatePath(`/clients/${clientId}`);
  const said: Record<string, string> = {
    sent: 'The AI answered (test only, nothing was sent).', handoff: 'Handed to your team (test only).', held: 'The AI’s draft was held back and handed to your team.',
    skipped: 'The AI stayed quiet (paused, or a person is handling it).', stored: 'Saved. A person is handling this conversation.', opted_out: 'Recorded as an opt-out.',
  };
  return { ok: said[r] ?? 'Saved.' };
}
