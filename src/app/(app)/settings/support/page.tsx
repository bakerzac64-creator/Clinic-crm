import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { grantSupportAction, revokeSupportAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function SupportAccessPage() {
  const s = await requireClinicUser('settings.manage');
  const tz = s.clinic.timezone;
  const { people, grants } = await tenantDb(s, async (db) => ({
    people: await db.query<{ id: string; name: string }>('SELECT id, name FROM users WHERE is_platform_admin ORDER BY name'),
    grants: await db.query<{
      id: string; support_name: string; granted_by_name: string; scope: string; reason: string;
      created_at: Date; expires_at: Date; revoked_at: Date | null; active: boolean;
    }>(
      `SELECT g.id, su.name AS support_name, gb.name AS granted_by_name, g.scope, g.reason, g.created_at, g.expires_at, g.revoked_at,
              (g.revoked_at IS NULL AND g.expires_at > now()) AS active
       FROM support_grants g JOIN users su ON su.id = g.support_user_id JOIN users gb ON gb.id = g.granted_by
       ORDER BY active DESC, g.created_at DESC LIMIT 50`,
    ),
  }));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Support access</h1>
          <p className="muted small">Clinic CRM support can’t see anything in your clinic unless you let them in here.</p>
        </div>
        <a className="btn secondary" href="/settings">Back to settings</a>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Let support in</h3>
          <ActionForm action={grantSupportAction} submitLabel="Give access" pendingLabel="Saving…">
            <div className="field">
              <label htmlFor="support_user_id">Support person</label>
              <select id="support_user_id" name="support_user_id" required>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="scope">What they can do</label>
              <select id="scope" name="scope" defaultValue="read">
                <option value="read">Look only</option>
                <option value="read_write">Look and fix (clients, leads, imports)</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="hours">For how long</label>
              <select id="hours" name="hours" defaultValue="24">
                <option value="1">1 hour</option>
                <option value="4">4 hours</option>
                <option value="24">24 hours</option>
                <option value="72">3 days</option>
                <option value="168">7 days</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="reason">What should they look at?</label>
              <textarea id="reason" name="reason" rows={2} required placeholder="e.g. Last week’s Fresha import is missing bookings" />
            </div>
          </ActionForm>
        </div>
        <div className="card">
          <h3>How it works</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Access ends by itself at the time you choose. You can end it sooner below.</li>
            <li>Support never sees client phone numbers, emails or revenue, and can’t change staff, settings or export data.</li>
            <li>“Look only” is enforced by the database: nothing can be changed, even by mistake.</li>
            <li>Every time support opens or leaves your clinic, and anything they change, shows in the audit log.</li>
          </ul>
        </div>
      </div>

      <div className="card table-wrap">
        <h3>Access given</h3>
        {grants.length === 0 ? <p className="muted small">Support has never had access to this clinic.</p> : (
          <table>
            <thead><tr><th>Support person</th><th>Can</th><th>Reason</th><th>Given by</th><th>From</th><th>Until</th><th /></tr></thead>
            <tbody>
              {grants.map((g) => (
                <tr key={g.id}>
                  <td>{g.support_name}</td>
                  <td>{g.scope === 'read' ? 'Look only' : 'Look and fix'}</td>
                  <td className="small">{g.reason}</td>
                  <td>{g.granted_by_name}</td>
                  <td className="small">{dateTime(g.created_at, tz)}</td>
                  <td className="small">
                    {g.revoked_at ? <>Ended {dateTime(g.revoked_at, tz)}</> : dateTime(g.expires_at, tz)}
                    {g.active ? <span className="badge" style={{ marginLeft: 6 }}>active</span> : !g.revoked_at && <span className="badge grey" style={{ marginLeft: 6 }}>expired</span>}
                  </td>
                  <td>
                    {g.active && (
                      <form action={revokeSupportAction}>
                        <input type="hidden" name="grant_id" value={g.id} />
                        <button className="small secondary" type="submit">End now</button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
