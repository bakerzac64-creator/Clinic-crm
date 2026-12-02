import type { Metadata } from 'next';
import { SessionBlocks } from '@/components/SessionView';
import { findPage } from '@/lib/session-pages/lookup';
import { loadSessionPage } from '@/lib/session-pages/public';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'What to expect', robots: { index: false, follow: false } };

/** The shareable version of a session page, e.g. pasted into Fresha's confirmation text. No booking details. */
export default async function PublicSessionPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const p = await findPage(key);
  const data = p ? await loadSessionPage(p.clinic_id, p.session_page_id, null) : null;
  if (!data?.page) {
    return <div className="auth"><div className="card"><h1>Page not found</h1><p>Please contact the clinic.</p></div></div>;
  }
  const { page } = data;
  return (
    <div className="public-page">
      <div className="card">
        <p className="small muted">{page.clinic_name}</p>
        <h1>{page.title}</h1>
        <SessionBlocks text={page.text ?? ''} />
        {page.booking_url && <p style={{ marginTop: 16 }}><a className="btn" href={page.booking_url} rel="noopener">Book online</a></p>}
        {page.parking && <><h2>Parking</h2><p>{page.parking}</p></>}
        {page.address && <p className="small muted" style={{ marginTop: 16 }}>{page.clinic_name} · {page.address}</p>}
      </div>
    </div>
  );
}
