import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import {
  OVERRIDABLE, PERMISSION_LABELS, ROLES, ROLE_LABELS, permissionsFor, type Role,
} from '@/lib/permissions';
import { inviteStaffAction, revokeInviteAction, setMemberStatusAction, updateMemberAction } from './actions';

export const dynamic = 'force-dynamic';

const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including staff, settings, revenue and exports.',
  manager: 'Clients, leads, imports, dashboard and revenue. No staff or settings.',
  front_desk: 'Clients and leads, with phone and email. No dashboard or revenue.',
  marketing: 'Leads and the dashboard. Client phone and email hidden.',
  practitioner: 'Client list with contact details, and tasks.',
};

export default async function StaffPage() {
  const s = await requireClinicUser('staff.manage');
  const tz = s.clinic.timezone;
  const { staff, invites } = await tenantDb(s, async (db) => ({
    staff: await db.query<{
      user_id: string; name: string; email: string; role: Role; status: string;
      permission_overrides: Record<string, boolean>; mfa_enabled: boolean; joined: Date;
    }>(
      `SELECT u.id AS user_id, u.name, u.email, m.role, m.status, m.permission_overrides, u.mfa_enabled, m.created_at AS joined
       FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.clinic_id = $1 ORDER BY m.status, array_position(ARRAY['owner','manager','front_desk','marketing','practitioner'], m.role), u.name`,
      [s.clinic.id],
    ),
    invites: await db.query<{ id: string; email: string; role: Role; expires_at: Date; invited_by: string }>(
      `SELECT i.id, i.email, i.role, i.expires_at, u.name AS invited_by
       FROM invites i JOIN users u ON u.id = i.invited_by
       WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
       ORDER BY i.created_at DESC`,
    ),
  }));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Staff</h1>
          <p className="muted small">Everyone gets their own login. Owners and managers must use two-factor.</p>
        </div>
        <a className="btn secondary" href="/settings">Back to settings</a>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Invite someone</h3>
          <ActionForm action={inviteStaffAction} submitLabel="Create invite link" pendingLabel="Creating…">
            <div className="field">
              <label htmlFor="email">Their email</label>
              <input id="email" name="email" type="email" required />
            </div>
            <div className="field">
              <label htmlFor="role">Role</label>
              <select id="role" name="role" defaultValue="front_desk">
                {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
              </select>
            </div>
          </ActionForm>
          <p className="small muted" style={{ marginTop: 8 }}>
            You’ll get a link to send them yourself. The CRM doesn’t send email yet.
          </p>
        </div>

        <div className="card">
          <h3>What each role can do</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {ROLES.map((r) => <li key={r}><strong>{ROLE_LABELS[r]}:</strong> {ROLE_HELP[r]}</li>)}
          </ul>
        </div>
      </div>

      {invites.length > 0 && (
        <div className="card table-wrap" style={{ marginBottom: 14 }}>
          <h3>Waiting to accept</h3>
          <table>
            <thead><tr><th>Email</th><th>Role</th><th>Invited by</th><th>Link expires</th><th /></tr></thead>
            <tbody>
              {invites.map((i) => (
                <tr key={i.id}>
                  <td>{i.email}</td>
                  <td>{ROLE_LABELS[i.role]}</td>
                  <td>{i.invited_by}</td>
                  <td>{dateTime(i.expires_at, tz)}</td>
                  <td>
                    <form action={revokeInviteAction}>
                      <input type="hidden" name="invite_id" value={i.id} />
                      <button className="small secondary" type="submit">Cancel invite</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="stack">
        {staff.map((m) => {
          const me = m.user_id === s.user.id;
          const perms = permissionsFor(m.role, m.permission_overrides);
          return (
            <div className="card" key={m.user_id} id={`member-${m.user_id}`}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div>
                  <strong>{m.name}</strong>{me && <span className="badge grey" style={{ marginLeft: 6 }}>you</span>}
                  {m.status !== 'active' && <span className="badge warn" style={{ marginLeft: 6 }}>{m.status}</span>}
                  <div className="small muted">
                    {m.email} · 2FA {m.mfa_enabled ? 'on' : 'off'} · joined {dateTime(m.joined, tz)}
                  </div>
                </div>
                {!me && (
                  <div className="row">
                    <form action={setMemberStatusAction}>
                      <input type="hidden" name="user_id" value={m.user_id} />
                      <input type="hidden" name="op" value={m.status === 'active' ? 'disable' : 'enable'} />
                      <button className="small secondary" type="submit">{m.status === 'active' ? 'Disable login' : 'Re-enable'}</button>
                    </form>
                    <form action={setMemberStatusAction}>
                      <input type="hidden" name="user_id" value={m.user_id} />
                      <input type="hidden" name="op" value="remove" />
                      <button className="small secondary" type="submit">Remove from clinic</button>
                    </form>
                  </div>
                )}
              </div>
              {me ? (
                <p className="small muted" style={{ marginTop: 8 }}>{ROLE_LABELS[m.role]}. Another owner has to change your own access.</p>
              ) : (
                <div style={{ marginTop: 10 }}>
                  <ActionForm action={updateMemberAction} submitLabel="Save access" pendingLabel="Saving…">
                    <input type="hidden" name="user_id" value={m.user_id} />
                    <div className="field">
                      <label htmlFor={`role-${m.user_id}`}>Role</label>
                      <select id={`role-${m.user_id}`} name="role" defaultValue={m.role}>
                        {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                      </select>
                    </div>
                    <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 10px' }}>
                      <legend className="small muted" style={{ marginBottom: 4 }}>Extra switches (start from the role’s defaults)</legend>
                      <div className="row">
                        {OVERRIDABLE.map((p) => (
                          <label key={p} className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <input type="checkbox" name={`perm:${p}`} defaultChecked={perms.has(p)} />
                            {PERMISSION_LABELS[p]}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </ActionForm>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="small muted" style={{ marginTop: 12 }}>
        Disabling or removing someone signs them out of this clinic straight away. Everything here is recorded in the audit log.
      </p>
    </>
  );
}
