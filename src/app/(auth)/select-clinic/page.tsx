import { redirect } from 'next/navigation';
import { requireSignedIn } from '@/lib/auth/session';
import { withAuthDb } from '@/lib/db';
import { ROLE_LABELS, type Role } from '@/lib/permissions';
import { logoutAction, selectClinicAction } from '../actions';

export default async function SelectClinicPage() {
  const s = await requireSignedIn();
  const clinics = await withAuthDb(s.user.id, (db) =>
    db.query<{ id: string; name: string; role: Role }>(
      `SELECT c.id, c.name, m.role FROM memberships m JOIN clinics c ON c.id = m.clinic_id
       WHERE m.user_id = $1 AND m.status = 'active' AND c.status <> 'closed' ORDER BY c.name`,
      [s.user.id],
    ),
  );
  if (clinics.length === 0 && s.user.is_platform_admin) redirect('/admin');

  return (
    <div className="auth">
      <div className="card">
        <h1>Choose a clinic</h1>
        {clinics.length === 0 && <p className="muted">You aren’t a member of any clinic yet. Ask the clinic owner to invite you.</p>}
        <div className="stack" style={{ marginTop: 12 }}>
          {clinics.map((c) => (
            <form key={c.id} action={selectClinicAction}>
              <input type="hidden" name="clinic_id" value={c.id} />
              <button type="submit" className="secondary" style={{ width: '100%', textAlign: 'left' }}>
                {c.name} <span className="muted small">· {ROLE_LABELS[c.role]}</span>
              </button>
            </form>
          ))}
        </div>
        {s.user.is_platform_admin && <p className="small" style={{ marginTop: 12 }}><a href="/admin">Super-admin console</a></p>}
        <form action={logoutAction} style={{ marginTop: 12 }}>
          <button className="link small" type="submit">Sign out</button>
        </form>
      </div>
    </div>
  );
}
