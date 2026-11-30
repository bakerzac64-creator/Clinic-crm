import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateOnly } from '@/lib/format';
import { FOLLOW_UP_AT_OR_BELOW, type ReviewRow } from '@/lib/reviews/store';
import { suggestExcerpt } from '@/lib/reviews/testimonials';
import {
  addReviewAction, deleteReviewAction, publishReviewAction, saveExcerptAction, saveGoogleLinkAction,
} from './actions';

export const dynamic = 'force-dynamic';

const SOURCE_LABEL: Record<string, string> = { feedback: 'Review page', google: 'Google', facebook: 'Facebook', other: 'Other' };

export default async function ReviewsPage() {
  const s = await requireClinicUser('reviews.manage');
  const tz = s.clinic.timezone;
  const { stats, notes, reviews, googleUrl } = await tenantDb(s, async (db) => ({
    stats: (await db.one<{ asked: number; opened: number; google: number; notes: number; avg: number | null }>(
      `SELECT count(*)::int AS asked, count(opened_at)::int AS opened, count(google_clicked_at)::int AS google,
              count(feedback_at)::int AS notes, round(avg(rating), 1)::float AS avg
       FROM review_requests WHERE created_at > now() - interval '90 days'`,
    ))!,
    notes: await db.query<{ id: string; client_id: string; first_name: string; rating: number | null; private_feedback: string | null; feedback_at: Date }>(
      `SELECT r.id, r.client_id, c.first_name, r.rating, r.private_feedback, r.feedback_at
       FROM review_requests r JOIN clients c ON c.id = r.client_id
       WHERE r.feedback_at IS NOT NULL ORDER BY r.feedback_at DESC LIMIT 30`,
    ),
    reviews: await db.query<ReviewRow>(
      `SELECT id, source, author_name, text, original_text, rating, ahpra_status, flag_reasons, public_consent,
              publish_on_site, client_id, created_at, reviewed_at
       FROM reviews ORDER BY publish_on_site DESC, created_at DESC LIMIT 100`,
    ),
    googleUrl: (await db.one<{ u: string | null }>(`SELECT brand->>'google_review_url' AS u FROM clinics WHERE id = $1`, [s.clinic.id]))?.u ?? '',
  }));
  const showing = reviews.filter((r) => r.publish_on_site).length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Reviews</h1>
          <p className="muted small">
            Review requests link to a page with your Google button and a private note. Everyone sees both, whatever
            their rating. Testimonials only go on your website once they pass the wording check and the person has agreed.
          </p>
        </div>
        <a className="btn secondary" href="/automations#review_request">Review request automation</a>
      </div>

      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <div className="card kpi"><div className="label">Asked (90 days)</div><div className="value">{stats.asked}</div></div>
        <div className="card kpi"><div className="label">Opened the page</div><div className="value">{stats.opened}</div></div>
        <div className="card kpi"><div className="label">Went to Google</div><div className="value">{stats.google}</div></div>
        <div className="card kpi">
          <div className="label">Private notes</div><div className="value">{stats.notes}</div>
          {stats.avg !== null && <div className="delta">Average rating {stats.avg} out of 5</div>}
        </div>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Your Google review link</h3>
          <ActionForm action={saveGoogleLinkAction} submitLabel="Save link" pendingLabel="Saving…">
            <div className="field">
              <label htmlFor="google_review_url">From Google Business Profile → Ask for reviews</label>
              <input id="google_review_url" name="google_review_url" type="url" defaultValue={googleUrl} placeholder="https://g.page/r/…/review" />
            </div>
          </ActionForm>
          {!googleUrl && <p className="small muted">Without it, review pages only offer the private note.</p>}
        </div>
        <div className="card">
          <h3>Add a review from elsewhere</h3>
          <details>
            <summary className="small">Paste a Google or Facebook review to use on your website</summary>
            <div style={{ marginTop: 10 }}>
              <ActionForm action={addReviewAction} submitLabel="Add and check" pendingLabel="Checking…">
                <div className="row">
                  <div className="field">
                    <label htmlFor="source">From</label>
                    <select id="source" name="source" defaultValue="google">
                      <option value="google">Google</option><option value="facebook">Facebook</option><option value="other">Other</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="author_name">Name shown</label>
                    <input id="author_name" name="author_name" placeholder="Sam T." />
                  </div>
                  <div className="field">
                    <label htmlFor="rating">Stars</label>
                    <select id="rating" name="rating" defaultValue="5">
                      <option value="">None</option>{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="text">Review text</label>
                  <textarea id="text" name="text" rows={3} />
                </div>
                <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 12 }}>
                  <input type="checkbox" name="consent" />
                  <span>They’ve agreed to it appearing on our website</span>
                </label>
              </ActionForm>
            </div>
          </details>
        </div>
      </div>

      <h3>Testimonials ({showing} on your website)</h3>
      {reviews.length === 0 ? <p className="muted small" style={{ marginBottom: 18 }}>None yet.</p> : (
        <div className="stack" style={{ marginBottom: 18 }}>
          {reviews.map((r) => {
            const suggestion = r.ahpra_status === 'flagged' ? suggestExcerpt(r.original_text ?? r.text) : null;
            return (
              <div className="card" key={r.id}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div className="small">
                    <strong>{r.client_id ? <a href={`/clients/${r.client_id}`}>{r.author_name}</a> : r.author_name}</strong>
                    {' '}· {SOURCE_LABEL[r.source] ?? r.source}{r.rating ? ` · ${r.rating} out of 5` : ''} · {dateOnly(r.created_at, tz)}{' '}
                    {r.publish_on_site && <span className="badge">On your website</span>}{' '}
                    {r.ahpra_status === 'flagged'
                      ? <span className="badge warn">Can’t show as written</span>
                      : r.ahpra_status === 'edited' ? <span className="badge grey">Excerpt passes</span> : <span className="badge grey">Passes</span>}{' '}
                    {!r.public_consent && <span className="badge grey">No permission yet</span>}
                  </div>
                  <div className="row">
                    {r.publish_on_site ? (
                      <form action={publishReviewAction}>
                        <input type="hidden" name="review_id" value={r.id} /><input type="hidden" name="publish" value="no" />
                        <button className="small secondary" type="submit">Take off website</button>
                      </form>
                    ) : r.ahpra_status !== 'flagged' && r.public_consent ? (
                      <form action={publishReviewAction}>
                        <input type="hidden" name="review_id" value={r.id} /><input type="hidden" name="publish" value="yes" />
                        <button className="small" type="submit">Show on website</button>
                      </form>
                    ) : null}
                    <form action={deleteReviewAction}>
                      <input type="hidden" name="review_id" value={r.id} />
                      <button className="small link" type="submit">Delete</button>
                    </form>
                  </div>
                </div>
                {r.ahpra_status === 'flagged' && (
                  <div className="notice warn small" style={{ margin: '8px 0 0' }}>
                    It {r.flag_reasons.join(', ')}. Health advertising rules don’t allow testimonials about symptoms, results or comparisons.
                  </div>
                )}
                <p style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap' }}>“{r.text}”</p>
                {r.original_text && <p className="small muted" style={{ margin: '6px 0 0' }}>Full review: “{r.original_text}”</p>}
                <details style={{ marginTop: 8 }}>
                  <summary className="small">{r.ahpra_status === 'flagged' ? 'Show part of it instead' : 'Shorten'}</summary>
                  <div style={{ marginTop: 8 }}>
                    <ActionForm action={saveExcerptAction} submitLabel="Check and save" pendingLabel="Checking…">
                      <input type="hidden" name="review_id" value={r.id} />
                      <div className="field">
                        <label htmlFor={`ex-${r.id}`}>Keep whole sentences, word for word. Leave it empty to go back to the full review.</label>
                        <textarea id={`ex-${r.id}`} name="excerpt" rows={2} defaultValue={suggestion ?? r.text} />
                      </div>
                    </ActionForm>
                  </div>
                </details>
              </div>
            );
          })}
        </div>
      )}

      <div className="card table-wrap">
        <h3>Private notes</h3>
        <p className="small muted">From review pages. A rating of {FOLLOW_UP_AT_OR_BELOW} or less adds a call-back task.</p>
        {notes.length === 0 ? <p className="muted small">None yet.</p> : (
          <table>
            <thead><tr><th>Who</th><th className="num">Rating</th><th>Note</th><th>When</th></tr></thead>
            <tbody>
              {notes.map((n) => (
                <tr key={n.id}>
                  <td><a href={`/clients/${n.client_id}`}>{n.first_name}</a></td>
                  <td className="num">{n.rating ?? '–'}</td>
                  <td className="small" style={{ whiteSpace: 'pre-wrap' }}>{n.private_feedback ?? <span className="muted">No note</span>}</td>
                  <td className="small">{dateOnly(n.feedback_at, tz)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
