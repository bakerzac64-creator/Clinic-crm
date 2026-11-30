import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { SessionBlocks } from '@/components/SessionView';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { checkPage } from '@/lib/session-pages/content';
import { pageUrl } from '@/lib/session-pages/store';
import { deletePageAction, savePageAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function EditSessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireClinicUser('automations.edit');
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { page, services } = await tenantDb(s, async (db) => ({
    page: await db.one<{ id: string; title: string; text: string; published: boolean; is_default: boolean; public_key: string }>(
      `SELECT id, title, content->>'text' AS text, published, is_default, public_key FROM session_pages WHERE id = $1`, [id],
    ),
    services: await db.query<{ id: string; name: string; session_page_id: string | null; other: string | null }>(
      `SELECT s.id, s.name, s.session_page_id, p.title AS other FROM services s LEFT JOIN session_pages p ON p.id = s.session_page_id
       WHERE s.active ORDER BY s.name`,
    ),
  }));
  if (!page) notFound();
  const check = checkPage(page.title, page.text ?? '');

  return (
    <>
      <div className="page-head">
        <div>
          <p className="small"><a href="/session-pages">← Session pages</a></p>
          <h1>{page.title}</h1>
        </div>
        {page.published && <a className="btn secondary" href={pageUrl(page.public_key)} target="_blank" rel="noopener">Open live page</a>}
      </div>

      <div className="grid grid-2">
        <div className="card">
          <ActionForm action={savePageAction} submitLabel="Save" pendingLabel="Saving…">
            <input type="hidden" name="id" value={page.id} />
            <div className="field">
              <label htmlFor="title">Title</label>
              <input id="title" name="title" defaultValue={page.title} />
            </div>
            <div className="field">
              <label htmlFor="text">Page text</label>
              <textarea id="text" name="text" rows={16} defaultValue={page.text ?? ''} />
              <div className="small muted">“## ” starts a heading, “- ” a list item, and a blank line a new paragraph. Keep it to the visit: no promises about results.</div>
            </div>
            <fieldset className="field" style={{ border: 0, padding: 0 }}>
              <legend className="small">Used for these services</legend>
              {services.length === 0 && <p className="small muted">No services yet. They arrive with your Fresha import.</p>}
              {services.map((sv) => (
                <label key={sv.id} className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" name="service_id" value={sv.id} defaultChecked={sv.session_page_id === page.id} />
                  {sv.name}{sv.session_page_id && sv.session_page_id !== page.id && <span className="muted"> (now: {sv.other})</span>}
                </label>
              ))}
            </fieldset>
            <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
              <input type="checkbox" name="is_default" defaultChecked={page.is_default} /> Use for any service without its own page
            </label>
            <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 12 }}>
              <input type="checkbox" name="published" defaultChecked={page.published} /> Live (clients can open it)
            </label>
          </ActionForm>
          <form action={deletePageAction} style={{ marginTop: 12 }}>
            <input type="hidden" name="id" value={page.id} />
            <button className="link small" type="submit">Delete this page</button>
          </form>
        </div>
        <div className="card">
          <h3>Preview</h3>
          {check.claims.length > 0 && <div className="notice warn small">It {check.claims.join(', ')}, so it can’t go live yet.</div>}
          <h1 style={{ fontSize: 20 }}>{page.title}</h1>
          <SessionBlocks text={page.text ?? ''} />
          {page.published && (
            <p className="small muted" style={{ marginTop: 16 }}>
              Shareable link for Fresha’s confirmation text: <br /><a href={pageUrl(page.public_key)}>{pageUrl(page.public_key)}</a>
            </p>
          )}
        </div>
      </div>
    </>
  );
}
