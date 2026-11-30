import type { Metadata } from 'next';
import { ActionForm } from '@/components/ActionForm';
import { withTenant } from '@/lib/db';
import { findReviewLink } from '@/lib/reviews/requests';
import { sendFeedbackAction } from './actions';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'How was your visit?', robots: { index: false, follow: false } };

/**
 * The page a review request links to. Everyone sees the same thing: the
 * Google button and an optional private note. Nobody is steered away from
 * Google because of a low rating.
 */
export default async function ReviewPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const link = await findReviewLink(token);
  if (!link) {
    return (
      <div className="auth">
        <div className="card">
          <h1>This link has expired</h1>
          <p>Thanks for thinking of us all the same.</p>
        </div>
      </div>
    );
  }
  await withTenant({ clinicId: link.clinic_id, userId: null }, (db) =>
    db.query(`UPDATE review_requests SET opened_at = coalesce(opened_at, now()) WHERE id = $1`, [link.request_id]),
  );

  return (
    <div className="auth">
      <div className="card" style={{ maxWidth: 460 }}>
        <h1>Thanks for visiting, {link.first_name}</h1>
        <p className="muted">How was your time at {link.clinic_name}?</p>

        {link.google_review_url && (
          <div style={{ margin: '16px 0' }}>
            <p className="small">A short Google review helps other people find us.</p>
            <a className="btn" href={`/r/${token}/google`} rel="noopener">Leave a Google review</a>
          </div>
        )}

        <h2 style={{ marginTop: 20 }}>{link.google_review_url ? 'Or tell us directly' : 'Tell us how it went'}</h2>
        {link.feedback_at ? (
          <div className="notice ok">We already have your feedback. Thank you!</div>
        ) : (
          <ActionForm action={sendFeedbackAction} submitLabel="Send" pendingLabel="Sending…">
            <input type="hidden" name="token" value={token} />
            <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 12px' }}>
              <legend className="small">Your rating (optional)</legend>
              <div className="row">
                {[1, 2, 3, 4, 5].map((n) => (
                  <label key={n} className="small" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <input type="radio" name="rating" value={n} /> {n}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="field">
              <label htmlFor="feedback">Anything you’d like us to know?</label>
              <textarea id="feedback" name="feedback" rows={4} maxLength={2000} />
            </div>
            <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 12 }}>
              <input type="checkbox" name="consent" />
              <span>{link.clinic_name} may show my comment on their website with my first name and last initial.</span>
            </label>
            <p className="small muted">This goes to the clinic only. Please don’t include health details.</p>
          </ActionForm>
        )}
      </div>
    </div>
  );
}
