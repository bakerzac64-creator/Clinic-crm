import { logoutAction } from '../(auth)/actions';
import { requirePlatformAdmin } from '@/lib/auth/session';
import { withPlatform } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * Super-admin console. Runs every query as the crm_platform DB role, which has
 * no access to client tables at all: only the platform_* functions, which
 * return clinic metadata and counts. No client names, phones, emails or messages.
 */
export default async function AdminPage() {
  const s = await requirePlatformAdmin();
  const { clinics, feedback } = await withPlatform(async (db) => ({
    clinics: await db.query<{
      clinic_id: string; name: string; plan: string; status: string; created_at: Date; staff_count: number;
      client_count: number; bookings_30d: number; leads_30d: number; last_import_at: Date | null;
      last_inbound_email_at: Date | null; inbound_email_failures_7d: number;
    }>('SELECT * FROM platform_clinic_overview()'),
    feedback: await db.query<{ id: string; clinic_name: string | null; page: string | null; message: string; status: string; created_at: Date }>(
      'SELECT * FROM platform_feedback_inbox()',
    ),
  }));
  const fmt = (d: Date | null) =>
    d ? new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(d)) : '—';

  return (
    <div className="main" style={{ margin: '0 auto' }}>
      <div className="page-head">
        <div>
          <h1>Super-admin console</h1>
          <p className="muted small">Signed in as {s.user.name}. Counts and health only: this console cannot read client records.</p>
        </div>
        <div className="row">
          <a href="/select-clinic" className="btn secondary">My clinics</a>
          <form action={logoutAction}><button className="secondary" type="submit">Sign out</button></form>
        </div>
      </div>

      <div className="card table-wrap" style={{ marginBottom: 14 }}>
        <h3>Clinics</h3>
        <table>
          <thead>
            <tr>
              <th>Clinic</th><th>Plan</th><th>Status</th><th className="num">Staff</th><th className="num">Clients</th>
              <th className="num">Bookings 30d</th><th className="num">Leads 30d</th><th>Last CSV import</th><th>Last booking email</th><th className="num">Email failures 7d</th>
            </tr>
          </thead>
          <tbody>
            {clinics.map((c) => (
              <tr key={c.clinic_id}>
                <td>{c.name}</td>
                <td>{c.plan}</td>
                <td><span className={`badge ${c.status === 'active' ? '' : 'grey'}`}>{c.status}</span></td>
                <td className="num">{c.staff_count}</td>
                <td className="num">{c.client_count}</td>
                <td className="num">{c.bookings_30d}</td>
                <td className="num">{c.leads_30d}</td>
                <td>{fmt(c.last_import_at)}</td>
                <td>{fmt(c.last_inbound_email_at)}</td>
                <td className="num">{c.inbound_email_failures_7d > 0 ? <span className="badge danger">{c.inbound_email_failures_7d}</span> : 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card table-wrap">
        <h3>Feedback inbox</h3>
        {feedback.length === 0 ? <p className="muted small">No feedback yet.</p> : (
          <table>
            <thead><tr><th>When</th><th>Clinic</th><th>Page</th><th>Message</th></tr></thead>
            <tbody>
              {feedback.map((f) => (
                <tr key={f.id}>
                  <td className="small">{fmt(f.created_at)}</td>
                  <td>{f.clinic_name ?? '—'}</td>
                  <td className="small"><code>{f.page}</code></td>
                  <td style={{ whiteSpace: 'pre-wrap' }}>{f.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <p className="small muted" style={{ marginTop: 12 }}>
        Support access to a clinic’s data is only possible when the owner grants it (time-limited, logged). That flow arrives in a later slice; there is no standing access.
      </p>
    </div>
  );
}
