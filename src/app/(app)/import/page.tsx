import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { importAppointmentsAction, importClientsAction, testEmailAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function ImportPage() {
  const s = await requireClinicUser('import.run');
  const { jobs, emails, token } = await tenantDb(s, async (db) => ({
    jobs: await db.query<{ id: string; kind: string; filename: string | null; stats: Record<string, number>; created_at: Date; user_name: string | null }>(
      `SELECT j.id, j.kind, j.filename, j.stats, j.created_at, u.name AS user_name
       FROM import_jobs j LEFT JOIN users u ON u.id = j.user_id ORDER BY j.created_at DESC LIMIT 10`,
    ),
    emails: await db.query<{ id: string; subject: string | null; status: string; error: string | null; received_at: Date }>(
      `SELECT id, subject, status, error, received_at FROM inbound_emails ORDER BY received_at DESC LIMIT 10`,
    ),
    token: (await db.one<{ inbound_email_token: string }>('SELECT inbound_email_token FROM clinics WHERE id = $1', [s.clinic.id]))!.inbound_email_token,
  }));
  const domain = process.env.INBOUND_EMAIL_DOMAIN ?? 'inbound.example.com.au';
  const base = process.env.APP_BASE_URL ?? '';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Fresha import</h1>
          <p className="muted small">Fresha has no API for small clinics, so bookings come in two free ways: CSV exports and Fresha’s online-booking notification emails.</p>
        </div>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h2>1. Client list</h2>
          <p className="small muted">In Fresha: Clients → Client list → Options → Export → CSV. Do this once to seed the CRM; re-importing is safe and won’t create duplicates.</p>
          <ActionForm action={importClientsAction} submitLabel="Import clients" pendingLabel="Importing…" encType="multipart/form-data">
            <div className="field"><input type="file" name="file" accept=".csv,text/csv" required /></div>
          </ActionForm>
          <p className="small muted" style={{ marginTop: 10 }}>Only names, contact details, date of birth, source and marketing opt-ins are kept. Notes and other columns are dropped because they can hold clinical information.</p>
        </div>

        <div className="card">
          <h2>2. Appointments</h2>
          <p className="small muted">In Fresha: Reports → Appointments → Appointments list → pick a date range → Export → CSV. Upload weekly (or more often). Bookings are matched on Fresha’s ref, so overlapping ranges are fine.</p>
          <ActionForm action={importAppointmentsAction} submitLabel="Import appointments" pendingLabel="Importing…" encType="multipart/form-data">
            <div className="field"><input type="file" name="file" accept=".csv,text/csv" required /></div>
          </ActionForm>
        </div>

        <div className="card">
          <h2>3. Online-booking emails</h2>
          <p className="small muted">
            In Fresha: Settings → Scheduling → Booking options → Email notifications, and add this address. Online bookings, reschedules and
            cancellations then show up here within a minute. Bookings made at the desk still come from the appointments CSV.
          </p>
          <p><code style={{ wordBreak: 'break-all' }}>bookings+{token}@{domain}</code></p>
          <p className="small muted">
            Webhook for the mail receiver: <code style={{ wordBreak: 'break-all' }}>POST {base}/api/inbound/fresha/{token}</code>. Keep this address private.
          </p>
        </div>

        <div className="card">
          <h2>Test the email reader</h2>
          <p className="small muted">Forward yourself a Fresha notification and paste it here (subject plus body, or the raw email source) to check what the CRM reads. Fresha’s “Monthly summary” email works here too: it becomes the last-month baseline on your dashboard.</p>
          <ActionForm action={testEmailAction} submitLabel="Read email" pendingLabel="Reading…">
            <div className="field"><label>Subject (optional if pasting raw source)</label><input name="subject" /></div>
            <div className="field"><label>Email body or raw source</label><textarea name="raw" style={{ minHeight: 140 }} required /></div>
            <div className="field small"><label><input type="checkbox" name="apply" /> Apply it (otherwise just show what was read)</label></div>
          </ActionForm>
        </div>
      </div>

      <div className="grid grid-2" style={{ marginTop: 14 }}>
        <div className="card table-wrap">
          <h3>Recent imports</h3>
          {jobs.length === 0 ? <p className="muted small">None yet.</p> : (
            <table>
              <thead><tr><th>When</th><th>Type</th><th>File</th><th className="num">Rows</th><th className="num">New</th></tr></thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td>{dateTime(j.created_at, s.clinic.timezone)}<div className="small muted">{j.user_name}</div></td>
                    <td>{j.kind === 'fresha_clients' ? 'Clients' : 'Appointments'}</td>
                    <td className="small">{j.filename}</td>
                    <td className="num">{j.stats.rows}</td>
                    <td className="num">{j.stats.created}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="card table-wrap">
          <h3>Recent booking emails</h3>
          {emails.length === 0 ? <p className="muted small">None received yet.</p> : (
            <table>
              <thead><tr><th>When</th><th>Subject</th><th>Result</th></tr></thead>
              <tbody>
                {emails.map((e) => (
                  <tr key={e.id}>
                    <td>{dateTime(e.received_at, s.clinic.timezone)}</td>
                    <td className="small">{e.subject}</td>
                    <td><span className={`badge ${e.status === 'applied' ? '' : e.status === 'failed' ? 'danger' : 'grey'}`}>{e.status}</span>{e.error && <div className="small muted">{e.error}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
