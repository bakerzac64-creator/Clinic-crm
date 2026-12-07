import { HEARD_FROM } from '@/lib/sources';
import type { Metadata } from 'next';
import { ActionForm } from '@/components/ActionForm';
import { withTenant } from '@/lib/db';
import { CALL_CONSENT_WORDING } from '@/lib/calls';
import { CONSENT_WORDING, formToken } from '@/lib/website/intake';
import { SMS_CONSENT_WORDING } from '@/lib/textback/consent';
import { findWidget } from '@/lib/website/widget';
import { sendEnquiryAction } from './actions';
import { ReportHeight } from './Height';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Enquiry', robots: { index: false, follow: false } };

/** What the clinic's website shows inside the iframe: booking button, enquiry form, testimonials. */
export default async function WidgetPage({ params, searchParams }: {
  params: Promise<{ key: string }>; searchParams: Promise<{ page?: string; ref?: string }>;
}) {
  const { key } = await params;
  const sp = await searchParams;
  const w = await findWidget(key);
  if (!w) return <div className="widget"><p className="muted small">This form isn’t active.</p><ReportHeight /></div>;

  const { services, reviews, textback } = await withTenant({ clinicId: w.clinic_id, userId: null }, async (db) => ({
    textback: !!(await db.one<{ enabled: boolean }>(`SELECT enabled FROM textback_settings WHERE enabled`)),
    services: await db.query<{ name: string }>(`SELECT DISTINCT name FROM services WHERE active ORDER BY name LIMIT 20`),
    reviews: w.settings.show_reviews === false ? [] : await db.query<{ id: string; author_name: string; text: string; rating: number | null }>(
      `SELECT id, author_name, text, rating FROM reviews WHERE publish_on_site ORDER BY reviewed_at DESC NULLS LAST LIMIT 6`,
    ),
  }));

  return (
    <div className="widget">
      <h2>{w.settings.heading || `Enquire with ${w.clinic_name}`}</h2>
      {w.settings.intro && <p className="small muted">{w.settings.intro}</p>}

      {w.booking_url && (
        <p><a className="btn" href={w.booking_url} target="_top" rel="noopener">Book online</a></p>
      )}

      <ActionForm action={sendEnquiryAction} submitLabel="Send enquiry" pendingLabel="Sending…">
        <input type="hidden" name="key" value={key} />
        <input type="hidden" name="t" value={formToken(w.widget_id)} />
        <input type="hidden" name="page" value={sp.page ?? ''} />
        <input type="hidden" name="ref" value={sp.ref ?? ''} />
        <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
          <label>Website <input name="website" tabIndex={-1} autoComplete="off" /></label>
        </div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="first_name">First name</label>
            <input id="first_name" name="first_name" required autoComplete="given-name" />
          </div>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="last_name">Last name</label>
            <input id="last_name" name="last_name" autoComplete="family-name" />
          </div>
        </div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="phone">Mobile</label>
            <input id="phone" name="phone" type="tel" autoComplete="tel" />
          </div>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="email" />
          </div>
        </div>
        {services.length > 0 && (
          <div className="field">
            <label htmlFor="interest">Interested in</label>
            <select id="interest" name="interest" defaultValue="">
              <option value="">Not sure yet</option>
              {services.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor="heard_from">How did you hear about us? (optional)</label>
          <select id="heard_from" name="heard_from" defaultValue="">
            <option value="">Choose one</option>
            {HEARD_FROM.map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="message">Question or best time to call (optional)</label>
          <textarea id="message" name="message" rows={3} maxLength={500} />
          <div className="small muted">Please don’t include health details here. We’ll talk about those with you directly.</div>
        </div>
        {textback && (
          <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
            <input type="checkbox" name="sms_reply" />
            <span>{SMS_CONSENT_WORDING(w.clinic_name)} (optional)</span>
          </label>
        )}
        <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
          <input type="checkbox" name="ai_call" />
          <span>{CALL_CONSENT_WORDING(w.clinic_name)} (optional)</span>
        </label>
        <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 12 }}>
          <input type="checkbox" name="marketing" />
          <span>{CONSENT_WORDING(w.clinic_name)}</span>
        </label>
      </ActionForm>
      <p className="small muted" style={{ marginTop: 10 }}>We use your details to reply to this enquiry and manage your bookings.</p>

      {reviews.length > 0 && (
        <div className="stack" style={{ marginTop: 18 }}>
          <h3>What clients say</h3>
          {reviews.map((r) => (
            <figure key={r.id} className="quote">
              <blockquote>“{r.text}”</blockquote>
              <figcaption className="small muted">{r.author_name}{r.rating ? ` · ${'★'.repeat(r.rating)}` : ''}</figcaption>
            </figure>
          ))}
        </div>
      )}
      <ReportHeight />
    </div>
  );
}
