'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { addReview, saveExcerpt, setPublished } from '@/lib/reviews/store';
import { testimonialFlags } from '@/lib/reviews/testimonials';

const SOURCES = ['google', 'facebook', 'other'] as const;

export async function saveGoogleLinkAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('reviews.manage');
  const url = String(form.get('google_review_url') ?? '').trim();
  if (url && !/^https:\/\/[^\s]+$/.test(url)) return { error: 'Use the full https:// link from your Google Business Profile.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(`UPDATE clinics SET brand = jsonb_set(brand, '{google_review_url}', to_jsonb($2::text)) WHERE id = $1`, [s.clinic.id, url]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'clinic.settings_changed', detail: { google_review_url: url }, ip });
  });
  revalidatePath('/reviews');
  return { ok: url ? 'Google review link saved.' : 'Google review link removed. Review pages will only offer a private note.' };
}

export async function addReviewAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('reviews.manage');
  const source = String(form.get('source') ?? '') as (typeof SOURCES)[number];
  const authorName = String(form.get('author_name') ?? '').trim();
  const text = String(form.get('text') ?? '').trim();
  const rating = Number(form.get('rating') ?? 0) || null;
  if (!SOURCES.includes(source)) return { error: 'Choose where the review came from.' };
  if (!authorName) return { error: 'Add the reviewer’s name as it appears on the review.' };
  if (!text) return { error: 'Paste the review text.' };
  if (text.length > 2000) return { error: 'That review is too long to show as a testimonial.' };
  if (rating !== null && (rating < 1 || rating > 5)) return { error: 'Rating should be 1 to 5.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const id = await addReview(db, s.clinic.id, s.user.id, { source, authorName, text, rating, consent: form.get('consent') === 'on' });
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'review.added', entity: 'review', entityId: id, detail: { source }, ip });
  });
  revalidatePath('/reviews');
  const flags = testimonialFlags(text);
  return flags.length
    ? { warning: `Added. As written it ${flags.join(', ')}, so it can’t go on your website. You can show an excerpt of the sentences that pass.` }
    : { ok: 'Added. It passes the wording check.' };
}

export async function publishReviewAction(form: FormData) {
  const s = await requireClinicUser('reviews.manage');
  const id = String(form.get('review_id') ?? '');
  const publish = form.get('publish') === 'yes';
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const res = await setPublished(db, id, s.user.id, publish);
    if (res === 'ok') {
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: publish ? 'review.published' : 'review.unpublished', entity: 'review', entityId: id, ip });
    }
  });
  revalidatePath('/reviews');
}

export async function saveExcerptAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('reviews.manage');
  const id = String(form.get('review_id') ?? '');
  const excerpt = String(form.get('excerpt') ?? '');
  const { ip } = await requestMeta();
  const res = await tenantDb(s, async (db) => {
    const r = await saveExcerpt(db, id, s.user.id, excerpt);
    if (r.ok) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'review.updated', entity: 'review', entityId: id, detail: { status: r.status }, ip });
    return r;
  });
  revalidatePath('/reviews');
  if (!res.ok) return { error: res.error };
  return { ok: res.status === 'edited' ? 'Excerpt saved. It passes the wording check.' : 'Back to the full review. It passes the wording check.' };
}

export async function deleteReviewAction(form: FormData) {
  const s = await requireClinicUser('reviews.manage');
  const id = String(form.get('review_id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const gone = await db.one(`DELETE FROM reviews WHERE id = $1 RETURNING id`, [id]);
    if (gone) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'review.deleted', entity: 'review', entityId: id, ip });
  });
  revalidatePath('/reviews');
}
