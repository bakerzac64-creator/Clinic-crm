'use server';

import { requireClinicUser, requestMeta, tenantDb } from '@/lib/auth/session';
import { clinicTypeLabel } from '@/lib/terms';
import { audit } from '@/lib/audit';
import { askAssistant, assistantConfigured, cleanHistory, NOT_SET_UP } from '@/lib/assistant/run';
import { sectionFromPath } from '@/lib/assistant/sections';
import { HOURLY_LIMIT, questionsLastHour } from '@/lib/assistant/usage';

export type AssistantReply = { ok: true; answer: string } | { ok: false; error: string };

export async function askAssistantAction(input: { question: string; page: string; history: unknown }): Promise<AssistantReply> {
  const s = await requireClinicUser();
  if (!assistantConfigured()) return { ok: false, error: NOT_SET_UP };

  const readOnly = s.support?.scope === 'read';
  const recent = await tenantDb(s, (db) => questionsLastHour(db, s.user.id));
  if (recent >= HOURLY_LIMIT) {
    return { ok: false, error: `That’s ${HOURLY_LIMIT} questions this hour, the most allowed. Try again a bit later.` };
  }

  const section = sectionFromPath(input.page);
  const res = await askAssistant({
    question: String(input.question ?? ''),
    section,
    history: cleanHistory(input.history),
    clinicName: s.clinic.name,
    clinicKind: s.clinic.clinicType === 'other' ? 'wellness clinic' : clinicTypeLabel(s.clinic.clinicType),
    spaceWord: s.clinic.spaceWord,
    timezone: s.clinic.timezone,
    userFirstName: s.user.name.split(/\s+/)[0] || 'staff',
    permissions: s.permissions,
    withDb: (fn) => tenantDb(s, fn),
  });

  // Logged without the question or answer text, which may name clients.
  if (!readOnly && (res.ok || res.code !== 'bad_question')) {
    const meta = await requestMeta();
    await tenantDb(s, (db) =>
      audit(db, {
        clinicId: s.clinic.id, userId: s.user.id, actorKind: s.support ? 'support' : 'user', action: 'assistant.asked',
        detail: { section, ok: res.ok, ...(res.ok ? { tools: res.toolsUsed, model: res.model } : { code: res.code }) },
        ip: meta.ip,
      }),
    );
  }
  return res.ok ? { ok: true, answer: res.answer } : { ok: false, error: res.error };
}
