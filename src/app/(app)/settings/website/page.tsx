import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { embedSnippet, type WidgetSettings } from '@/lib/website/widget';
import { newWidgetKeyAction, saveWidgetAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function WebsiteSettingsPage() {
  const s = await requireClinicUser('settings.manage');
  const tz = s.clinic.timezone;
  const { widget, bookingUrl, published, recent } = await tenantDb(s, async (db) => {
    await db.query(`INSERT INTO web_widgets (clinic_id, type) VALUES ($1, 'form') ON CONFLICT (clinic_id, type) DO NOTHING`, [s.clinic.id]);
    return {
      widget: (await db.one<{ public_key: string; settings: WidgetSettings }>(`SELECT public_key, settings FROM web_widgets WHERE type = 'form'`))!,
      bookingUrl: (await db.one<{ u: string | null }>(`SELECT nullif(brand->>'booking_url', '') AS u FROM clinics WHERE id = $1`, [s.clinic.id]))?.u ?? null,
      published: (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM reviews WHERE publish_on_site`))?.n ?? 0,
      recent: await db.query<{ id: string; created_at: Date; client_id: string | null; first_name: string; interest: string | null; page_url: string | null; utm: Record<string, string> }>(
        `SELECT id, created_at, client_id, payload->>'first_name' AS first_name, payload->>'interest' AS interest, page_url, utm
         FROM form_submissions ORDER BY created_at DESC LIMIT 15`,
      ),
    };
  });
  const base = process.env.APP_BASE_URL ?? '';
  const snippet = embedSnippet(base, widget.public_key);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Website form</h1>
          <p className="muted small">
            One snippet on your website adds an enquiry form, your booking button and approved testimonials.
            Each enquiry becomes a lead in your pipeline with a task to reply.
          </p>
        </div>
        <div className="row">
          {process.env.DEMO_MODE === '1' && (
            <a className="btn secondary" href={`/demo-site?key=${widget.public_key}`} target="_blank" rel="noopener">See it on a sample website</a>
          )}
          <a className="btn secondary" href={`/w/${widget.public_key}`} target="_blank" rel="noopener">Preview</a>
        </div>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Your snippet</h3>
          <p className="small">Paste this where the form should appear. In Squarespace, Wix or WordPress, add a “Code” or “Custom HTML” block.</p>
          <pre className="snippet">{snippet}</pre>
          <ul className="small muted">
            <li>Booking button: {bookingUrl ? <a href={bookingUrl}>{bookingUrl}</a> : <>not set, <a href="/automations">add your booking link</a></>}</li>
            <li>Testimonials on your website: {published} (<a href="/reviews">choose in Reviews</a>)</li>
          </ul>
          <details>
            <summary className="small">Getting spam?</summary>
            <div style={{ marginTop: 8 }}>
              <ActionForm action={newWidgetKeyAction} submitLabel="Make a new snippet" pendingLabel="Making…">
                <p className="small muted">The old snippet stops working straight away, so you’ll need to paste the new one.</p>
              </ActionForm>
            </div>
          </details>
        </div>
        <div className="card">
          <h3>What it says</h3>
          <ActionForm action={saveWidgetAction} submitLabel="Save" pendingLabel="Saving…">
            <div className="field">
              <label htmlFor="heading">Heading</label>
              <input id="heading" name="heading" defaultValue={widget.settings.heading ?? ''} placeholder={`Enquire with ${s.clinic.name}`} />
            </div>
            <div className="field">
              <label htmlFor="intro">Short intro (optional)</label>
              <textarea id="intro" name="intro" rows={2} defaultValue={widget.settings.intro ?? ''} placeholder="Questions about your first session? We’ll call you back the same day." />
            </div>
            <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 12 }}>
              <input type="checkbox" name="show_reviews" defaultChecked={widget.settings.show_reviews !== false} /> Show approved testimonials under the form
            </label>
          </ActionForm>
        </div>
      </div>

      <div className="card table-wrap">
        <h3>Recent enquiries</h3>
        {recent.length === 0 ? <p className="muted small">None yet.</p> : (
          <table>
            <thead><tr><th>When</th><th>Who</th><th>Interested in</th><th>From</th></tr></thead>
            <tbody>
              {recent.map((r) => (
                <tr key={r.id}>
                  <td className="small">{dateTime(r.created_at, tz)}</td>
                  <td>{r.client_id ? <a href={`/clients/${r.client_id}`}>{r.first_name}</a> : r.first_name}</td>
                  <td className="small">{r.interest ?? '–'}</td>
                  <td className="small muted">{r.utm?.utm_source ?? (r.page_url ? safePath(r.page_url) : '–')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

function safePath(u: string) {
  try { return new URL(u).pathname; } catch { return '–'; }
}
