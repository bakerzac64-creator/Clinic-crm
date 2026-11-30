import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { pageUrl } from '@/lib/session-pages/store';
import { createPageAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function SessionPagesPage() {
  const s = await requireClinicUser('automations.edit');
  const pages = await tenantDb(s, (db) =>
    db.query<{ id: string; title: string; published: boolean; is_default: boolean; public_key: string; compliance_status: string; services: string[]; links: number; opened: number }>(
      `SELECT p.id, p.title, p.published, p.is_default, p.public_key, p.compliance_status,
              coalesce((SELECT array_agg(name ORDER BY name) FROM services WHERE session_page_id = p.id), '{}') AS services,
              (SELECT count(*)::int FROM session_page_visits v WHERE v.session_page_id = p.id AND v.created_at > now() - interval '30 days') AS links,
              (SELECT count(*)::int FROM session_page_visits v WHERE v.session_page_id = p.id AND v.first_opened_at > now() - interval '30 days') AS opened
       FROM session_pages p ORDER BY p.is_default DESC, p.title`,
    ));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Session pages</h1>
          <p className="muted small">
            A short “what to expect” page for each service. Booking confirmations and reminders from the CRM add a personal
            link with the client’s booking time. You can also paste a page’s link into Fresha’s confirmation message.
          </p>
        </div>
      </div>

      <div className="stack" style={{ marginBottom: 14 }}>
        {pages.length === 0 && <p className="muted small">No pages yet.</p>}
        {pages.map((p) => (
          <div className="card" key={p.id}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div>
                <a href={`/session-pages/${p.id}`}><strong>{p.title}</strong></a>{' '}
                {p.published ? <span className="badge">Live</span> : <span className="badge grey">Draft</span>}{' '}
                {p.compliance_status === 'flagged' && <span className="badge warn">Needs a wording fix</span>}{' '}
                {p.is_default && <span className="badge grey">Default for other services</span>}
                <div className="small muted">
                  {p.services.length ? `For ${p.services.join(', ')}` : p.is_default ? 'For every service without its own page' : 'Not linked to a service yet'}
                </div>
              </div>
              <div className="small muted">Last 30 days: {p.links} sent, {p.opened} opened</div>
            </div>
            {p.published && <div className="small" style={{ marginTop: 6 }}>Shareable link: <a href={pageUrl(p.public_key)}>{pageUrl(p.public_key)}</a></div>}
          </div>
        ))}
      </div>

      <div className="card" style={{ maxWidth: 520 }}>
        <h3>New page</h3>
        <ActionForm action={createPageAction} submitLabel="Create" pendingLabel="Creating…">
          <div className="field">
            <label htmlFor="title">Title</label>
            <input id="title" name="title" placeholder="Your first session" />
          </div>
        </ActionForm>
      </div>
    </>
  );
}
