import { IDLE_TIMEOUT_HOURS, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { ROLE_LABELS, type Role } from '@/lib/permissions';
import { ActionForm } from '@/components/ActionForm';
import { revokeSessionAction, saveLocationAction } from './actions';
import { clearSuppressionAction, saveEmailSettingsAction, sendTestEmailAction } from './email-actions';
import { emailConfig } from '@/lib/email/sender';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const s = await requireClinicUser();
  const isOwner = s.permissions.has('staff.manage');
  const tz = s.clinic.timezone;

  const mail = emailConfig();
  const { staff, sessions, locations, email, suppressions } = await tenantDb(s, async (db) => {
    const staff = await db.query<{ user_id: string; name: string; email: string; role: Role; mfa_enabled: boolean; status: string }>(
      `SELECT u.id AS user_id, u.name, u.email, m.role, u.mfa_enabled, m.status
       FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.clinic_id = $1 ORDER BY m.role, u.name`,
      [s.clinic.id],
    );
    const userIds = isOwner ? staff.map((x) => x.user_id) : [s.user.id];
    const sessions = await db.query<{ id: string; user_id: string; name: string; ip: string | null; user_agent: string | null; created_at: Date; last_seen_at: Date }>(
      `SELECT se.id, se.user_id, u.name, se.ip, se.user_agent, se.created_at, se.last_seen_at
       FROM sessions se JOIN users u ON u.id = se.user_id
       WHERE se.user_id = ANY($1::uuid[]) AND se.revoked_at IS NULL
         AND se.last_seen_at > now() - make_interval(hours => $2)
       ORDER BY se.last_seen_at DESC`,
      [userIds, IDLE_TIMEOUT_HOURS],
    );
    const locations = await db.query<{ id: string; name: string; address: string | null; parking: string | null; booking_app_url: string | null }>(
      `SELECT id, name, address, parking, booking_app_url FROM locations ORDER BY created_at`,
    );
    const email = await db.one<{ from_name: string | null; reply_to: string | null; contact_line: string | null }>(
      `SELECT from_name, reply_to, contact_line FROM email_settings`,
    );
    const suppressions = s.permissions.has('settings.manage')
      ? await db.query<{ id: string; email: string; reason: string; created_at: Date }>(
          `SELECT id, email, reason, created_at FROM email_suppressions WHERE cleared_at IS NULL ORDER BY created_at DESC LIMIT 50`,
        )
      : [];
    return { staff, sessions, locations, email, suppressions };
  });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted small">{s.clinic.name} · timezone {tz}</p>
        </div>
        <div className="row">
          {s.permissions.has('settings.manage') && <a className="btn secondary" href="/settings/plan">Plan and clinic</a>}
          {isOwner && <a className="btn secondary" href="/settings/staff">Staff and invites</a>}
          {s.permissions.has('settings.manage') && <a className="btn secondary" href="/settings/website">Website form</a>}
          {s.permissions.has('settings.manage') && <a className="btn secondary" href="/settings/support">Support access</a>}
          {s.permissions.has('audit.view') && <a className="btn secondary" href="/settings/audit">Audit log</a>}
          {s.permissions.has('export.all') && <a className="btn secondary" href="/settings/data">Your data</a>}
        </div>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h3>Your sign-in</h3>
          <p>{s.user.name} · {s.user.email}</p>
          <p>
            Two-factor:{' '}
            {s.user.mfa_enabled ? <span className="badge">On</span> : <><span className="badge warn">Off</span> <a href="/setup-2fa">Turn on</a></>}
          </p>
          <p className="small muted">Sessions end after {IDLE_TIMEOUT_HOURS} hours without activity. Two-factor is required for owners and managers.</p>
        </div>

        {s.permissions.has('settings.manage') && locations.map((l) => (
          <div className="card" key={l.id} id="parking">
            <h3>{locations.length > 1 ? l.name : 'Address, parking and booking link'}</h3>
            <ActionForm action={saveLocationAction} submitLabel="Save" pendingLabel="Saving…">
              <input type="hidden" name="id" value={l.id} />
              <div className="field"><label>Address</label><input name="address" defaultValue={l.address ?? ''} maxLength={200} /></div>
              <div className="field">
                <label>Parking directions</label>
                <textarea name="parking" defaultValue={l.parking ?? ''} maxLength={200} rows={3}
                          placeholder="e.g. Two free customer bays behind the building, entry from the side lane. Street parking is 2-hour metered." />
                <div className="small muted">Added to booking confirmations and reminders, and shown on the “what to expect” page. Up to 200 characters.</div>
              </div>
              <div className="field">
                <label>Booking system link</label>
                <input name="booking_app_url" type="url" defaultValue={l.booking_app_url ?? ''} maxLength={300} placeholder="https://partners.fresha.com/calendar" />
                <div className="small muted">The Book button opens this after you pick the caller and a free room or chamber, so you make the booking in your own booking system.</div>
              </div>
            </ActionForm>
          </div>
        ))}

        {s.permissions.has('settings.manage') && (
          <div className="card" id="email">
            <h3>Emails to clients</h3>
            <p className="small">
              {mail.live ? <span className="badge">Live</span> : <span className="badge warn">Test mode</span>}{' '}
              Emails come from <strong>{email?.from_name || s.clinic.name}</strong> &lt;{mail.fromAddress}&gt;
              {email?.reply_to ? <> and replies go to <strong>{email.reply_to}</strong>.</> : <>. Add a reply-to address so replies reach you.</>}
            </p>
            {!mail.live && <p className="small muted">Nothing leaves the CRM until the Amazon SES key is added. Emails are still recorded on the Messages page, marked as test.</p>}
            <ActionForm action={saveEmailSettingsAction} submitLabel="Save" pendingLabel="Saving…">
              <div className="field"><label>Name clients see</label><input name="from_name" defaultValue={email?.from_name ?? ''} maxLength={80} placeholder={s.clinic.name} /></div>
              <div className="field">
                <label>Replies go to</label>
                <input name="reply_to" type="email" defaultValue={email?.reply_to ?? ''} maxLength={200} placeholder="you@yourclinic.com.au" />
              </div>
              <div className="field">
                <label>Contact line at the bottom of every email</label>
                <input name="contact_line" defaultValue={email?.contact_line ?? ''} maxLength={200} placeholder="(07) 3000 0000 · 12 Example St, Bowen Hills" />
                <div className="small muted">The law says every email must show who sent it and how to reach you. Leave empty to use your address.</div>
              </div>
            </ActionForm>
            <div style={{ marginTop: 10 }}>
              <ActionForm action={sendTestEmailAction} submitLabel="Send a test email" pendingLabel="Sending…">
                <div className="field"><label>Send a test to</label><input name="to" type="email" maxLength={200} placeholder={s.user.email} /></div>
              </ActionForm>
            </div>
            {suppressions.length > 0 && (
              <>
                <h4 style={{ marginTop: 16 }}>Not emailing these addresses</h4>
                <p className="small muted">Emails to them bounced, or the person marked one as spam. Allow again only once the address is fixed or they ask.</p>
                <table>
                  <tbody>
                    {suppressions.map((x) => (
                      <tr key={x.id}>
                        <td>{x.email}<div className="small muted">{x.reason === 'bounce' ? 'Bounced' : 'Marked as spam'} · {dateTime(x.created_at, tz)}</div></td>
                        <td>
                          <form action={clearSuppressionAction}>
                            <input type="hidden" name="id" value={x.id} />
                            <button className="small secondary" type="submit">Allow again</button>
                          </form>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </div>
        )}

        <div className="card table-wrap">
          <h3>Staff</h3>
          <table>
            <thead><tr><th>Name</th><th>Role</th><th>2FA</th></tr></thead>
            <tbody>
              {staff.map((m) => (
                <tr key={m.user_id}>
                  <td>{m.name}<div className="small muted">{m.email}</div></td>
                  <td>{ROLE_LABELS[m.role]}{m.status !== 'active' && <span className="badge grey"> {m.status}</span>}</td>
                  <td>{m.mfa_enabled ? <span className="badge">On</span> : <span className="badge warn">Off</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {isOwner && <p className="small" style={{ marginTop: 8 }}><a href="/settings/staff">Invite staff or change access</a></p>}
        </div>

        <div className="card table-wrap" style={{ gridColumn: '1 / -1' }}>
          <h3>{isOwner ? 'Active sessions (all staff)' : 'Your active sessions'}</h3>
          <table>
            <thead><tr><th>Who</th><th>Device</th><th>IP</th><th>Signed in</th><th>Last active</th><th /></tr></thead>
            <tbody>
              {sessions.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}{x.id === s.sessionId && <span className="badge" style={{ marginLeft: 6 }}>this device</span>}</td>
                  <td className="small muted" style={{ maxWidth: 260 }}>{x.user_agent?.slice(0, 80) ?? '—'}</td>
                  <td className="small">{x.ip ?? '—'}</td>
                  <td>{dateTime(x.created_at, tz)}</td>
                  <td>{dateTime(x.last_seen_at, tz)}</td>
                  <td>
                    {x.id !== s.sessionId && (
                      <form action={revokeSessionAction}>
                        <input type="hidden" name="session_id" value={x.id} />
                        <button className="small secondary" type="submit">Sign out</button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
