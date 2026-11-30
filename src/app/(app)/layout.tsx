import { requireClinicUser } from '@/lib/auth/session';
import { withAuthDb } from '@/lib/db';
import { ROLE_LABELS, type Permission } from '@/lib/permissions';
import { logoutAction } from '../(auth)/actions';
import { FeedbackButton } from './FeedbackButton';

const NAV: { href: string; label: string; perm?: Permission }[] = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard.view' },
  { href: '/clients', label: 'Clients', perm: 'clients.read' },
  { href: '/pipeline', label: 'Pipeline', perm: 'leads.read' },
  { href: '/import', label: 'Fresha import', perm: 'import.run' },
  { href: '/settings', label: 'Settings' },
];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const s = await requireClinicUser();
  const clinicCount = await withAuthDb(s.user.id, (db) =>
    db.one<{ n: number }>(`SELECT count(*) AS n FROM memberships WHERE user_id = $1 AND status = 'active'`, [s.user.id]),
  );
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          {s.clinic.name}
          <small>Clinic CRM</small>
        </div>
        <nav className="nav">
          {NAV.filter((n) => !n.perm || s.permissions.has(n.perm)).map((n) => (
            <a key={n.href} href={n.href}>{n.label}</a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>
            {s.user.name}
            <br />
            <span className="badge grey">{ROLE_LABELS[s.role]}</span>
          </div>
          {(clinicCount?.n ?? 0) > 1 && <a href="/select-clinic">Switch clinic</a>}
          {s.user.is_platform_admin && <a href="/admin">Super-admin console</a>}
          <FeedbackButton />
          <form action={logoutAction}>
            <button className="link small" type="submit">Sign out</button>
          </form>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
