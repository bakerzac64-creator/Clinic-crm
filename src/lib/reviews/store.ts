/**
 * Review requests and testimonials: database steps shared by the public
 * review page, the Reviews screen and the tests. Every function runs inside a
 * tenant transaction, so RLS confines it to one clinic.
 */
import { audit } from '../audit';
import type { Db } from '../db';
import { displayName, isExcerptOf, testimonialFlags } from './testimonials';

export const MAX_FEEDBACK = 2000;
/** Private ratings at or below this make a call-back task for the owner. */
export const FOLLOW_UP_AT_OR_BELOW = 3;

export type FeedbackInput = { rating: number | null; text: string; consent: boolean };

/**
 * Saves what someone wrote on their review page. Once only per link. With
 * their permission and some words, it also becomes a testimonial to check.
 */
export async function saveFeedback(
  db: Db, clinicId: string, requestId: string, input: FeedbackInput, ip: string | null = null,
): Promise<'saved' | 'already'> {
  const text = input.text.trim().slice(0, MAX_FEEDBACK);
  const rating = input.rating && input.rating >= 1 && input.rating <= 5 ? Math.round(input.rating) : null;
  const req = await db.one<{ client_id: string; first_name: string; last_name: string | null }>(
    `UPDATE review_requests r SET rating = $2, private_feedback = nullif($3, ''), feedback_at = now()
     FROM clients c WHERE r.id = $1 AND r.feedback_at IS NULL AND c.id = r.client_id
     RETURNING r.client_id, c.first_name, c.last_name`,
    [requestId, rating, text],
  );
  if (!req) return 'already';

  if (text && input.consent) {
    const flags = testimonialFlags(text);
    await db.query(
      `INSERT INTO reviews (clinic_id, review_request_id, client_id, source, author_name, text, rating,
                            ahpra_status, flag_reasons, public_consent)
       VALUES ($1, $2, $3, 'feedback', $4, $5, $6, $7, $8, true)`,
      [clinicId, requestId, req.client_id, displayName(req.first_name, req.last_name), text, rating,
       flags.length ? 'flagged' : 'pass', flags],
    );
  }
  if (rating !== null && rating <= FOLLOW_UP_AT_OR_BELOW) {
    await db.query(
      `INSERT INTO tasks (clinic_id, title, client_id, origin, due_at) VALUES ($1, $2, $3, 'automation', now() + interval '1 day')`,
      [clinicId, `Call ${req.first_name} about their feedback (${rating} out of 5)`, req.client_id],
    );
  }
  await audit(db, {
    clinicId, userId: null, actorKind: 'system', action: 'review.feedback_received', entity: 'review_request',
    entityId: requestId, detail: { rating, wrote: !!text, consent: input.consent }, ip,
  });
  return 'saved';
}

export type ReviewRow = {
  id: string; source: string; author_name: string; text: string; original_text: string | null; rating: number | null;
  ahpra_status: 'pass' | 'flagged' | 'edited'; flag_reasons: string[]; public_consent: boolean;
  publish_on_site: boolean; client_id: string | null; created_at: Date; reviewed_at: Date | null;
};

/** A review copied in by staff, for example from Google. */
export async function addReview(
  db: Db, clinicId: string, userId: string,
  r: { source: 'google' | 'facebook' | 'other'; authorName: string; text: string; rating: number | null; consent: boolean },
): Promise<string> {
  const flags = testimonialFlags(r.text);
  const row = await db.one<{ id: string }>(
    `INSERT INTO reviews (clinic_id, source, author_name, text, rating, ahpra_status, flag_reasons, public_consent, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [clinicId, r.source, r.authorName, r.text, r.rating, flags.length ? 'flagged' : 'pass', flags, r.consent, userId],
  );
  return row!.id;
}

export type ExcerptResult = { ok: true; status: 'pass' | 'edited' } | { ok: false; error: string };

/**
 * Shows only part of a review. It must be the reviewer's own sentences, word
 * for word, and pass the wording check. An empty excerpt goes back to the full text.
 */
export async function saveExcerpt(db: Db, reviewId: string, userId: string, excerpt: string): Promise<ExcerptResult> {
  const r = await db.one<{ text: string; original_text: string | null }>(
    `SELECT text, original_text FROM reviews WHERE id = $1 FOR UPDATE`, [reviewId],
  );
  if (!r) return { ok: false, error: 'That review no longer exists.' };
  const original = r.original_text ?? r.text;
  const wanted = excerpt.trim();
  if (!wanted || wanted === original.trim()) {
    const flags = testimonialFlags(original);
    await db.query(
      `UPDATE reviews SET text = $2, original_text = NULL, ahpra_status = $3, flag_reasons = $4,
              publish_on_site = publish_on_site AND $5, reviewed_by = $6, reviewed_at = now() WHERE id = $1`,
      [reviewId, original, flags.length ? 'flagged' : 'pass', flags, flags.length === 0, userId],
    );
    return flags.length ? { ok: false, error: `The full review ${flags.join(', ')}, so it can’t go on your website.` } : { ok: true, status: 'pass' };
  }
  if (!isExcerptOf(wanted, original)) {
    return { ok: false, error: 'Use whole sentences from the review, word for word. Testimonials can be shortened but not reworded.' };
  }
  const flags = testimonialFlags(wanted);
  if (flags.length) return { ok: false, error: `This part still ${flags.join(', ')}. Leave those sentences out.` };
  await db.query(
    `UPDATE reviews SET text = $2, original_text = $3, ahpra_status = 'edited', flag_reasons = '{}',
            reviewed_by = $4, reviewed_at = now() WHERE id = $1`,
    [reviewId, wanted, original, userId],
  );
  return { ok: true, status: 'edited' };
}

/** Shows or hides a testimonial on the website. The database also refuses flagged or unconsented ones. */
export async function setPublished(db: Db, reviewId: string, userId: string, publish: boolean): Promise<'ok' | 'flagged' | 'no_consent' | 'gone'> {
  const r = await db.one<{ ahpra_status: string; public_consent: boolean }>(
    `SELECT ahpra_status, public_consent FROM reviews WHERE id = $1 FOR UPDATE`, [reviewId],
  );
  if (!r) return 'gone';
  if (publish && r.ahpra_status === 'flagged') return 'flagged';
  if (publish && !r.public_consent) return 'no_consent';
  await db.query(`UPDATE reviews SET publish_on_site = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`, [reviewId, publish, userId]);
  return 'ok';
}
