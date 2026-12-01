import type { Metadata } from 'next';
import { SessionBlocks } from '@/components/SessionView';
import { dateTime } from '@/lib/format';
import { findVisit } from '@/lib/session-pages/lookup';
import { loadSessionPage } from '@/lib/session-pages/public';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Your session', robots: { index: false, follow: false } };

/** Personal "what to expect" page for one booking. The link is the key; first name and booking time only. */
export default async function SessionPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await findVisit(token);
  const data = v ? await loadSessionPage(v.clinic_id, v.session_page_id, v.visit_id) : null;
  if (!data?.page) {
    return (
      <div className="auth"><div className="card"><h1>This link has expired</h1><p>Please contact the clinic if you need the details again.</p></div></div>
    );
  }
  const { page, booking } = data;
  return (
    <div className="public-page">
      <div className="card">
        <p className="small muted">{page.clinic_name}</p>
        <h1>{page.title}</h1>
        {booking && (
          <div className={`notice ${booking.status === 'cancelled' ? 'warn' : 'ok'}`} style={{ marginTop: 12 }}>
            {booking.status === 'cancelled'
              ? <>Hi {booking.first_name}, this booking was cancelled.</>
              : <>Hi {booking.first_name}, your {booking.service ?? 'session'} is on <strong>{dateTime(booking.starts_at, page.timezone)}</strong>.</>}
          </div>
        )}
        {booking && booking.status === 'booked' && (
          <div className="row" style={{ marginBottom: 12 }}>
            <a className="btn secondary" href={`/s/${token}/calendar.ics`}>Add to calendar</a>
            {page.booking_url && <a className="btn secondary" href={page.booking_url} rel="noopener">Change booking</a>}
          </div>
        )}
        <SessionBlocks text={page.text ?? ''} />
        {page.parking && <><h2>Parking</h2><p>{page.parking}</p></>}
        {page.address && <p className="small muted" style={{ marginTop: 16 }}>{page.clinic_name} · {page.address}</p>}
      </div>
    </div>
  );
}
