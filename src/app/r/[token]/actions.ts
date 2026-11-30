'use server';

import type { ActionResult } from '@/components/ActionForm';
import { requestMeta } from '@/lib/auth/session';
import { withTenant } from '@/lib/db';
import { findReviewLink } from '@/lib/reviews/requests';
import { MAX_FEEDBACK, saveFeedback } from '@/lib/reviews/store';

/** Someone's private note from their review page. No sign-in; the link is the key. */
export async function sendFeedbackAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const link = await findReviewLink(String(form.get('token') ?? ''));
  if (!link) return { error: 'This link has expired. Thanks anyway!' };
  const rating = Number(form.get('rating') ?? 0) || null;
  const text = String(form.get('feedback') ?? '');
  if (!rating && !text.trim()) return { error: 'Pick a rating or write a note first.' };
  if (text.length > MAX_FEEDBACK) return { error: `Keep it under ${MAX_FEEDBACK} characters, please.` };
  const { ip } = await requestMeta();
  const res = await withTenant({ clinicId: link.clinic_id, userId: null }, (db) =>
    saveFeedback(db, link.clinic_id, link.request_id, { rating, text, consent: form.get('consent') === 'on' }, ip),
  );
  if (res === 'already') return { ok: 'We already have your feedback. Thank you!' };
  return { ok: `Thank you, ${link.first_name}. ${link.clinic_name} will read this personally.` };
}
