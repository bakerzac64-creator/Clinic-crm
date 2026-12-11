import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { withAuthDb } from '@/lib/db';
import { ROLE_LABELS, type Permission } from '@/lib/permissions';
import { logoutAction } from '../(auth)/actions';
import { endSupportSessionAction } from '../admin/actions';
import { dateTime } from '@/lib/format';
import { daysLeft } from '@/lib/billing/plans';
import { FeedbackButton } from './FeedbackButton';
import { AssistantPanel } from './AssistantPanel';
import { assistantConfigured, NOT_SET_UP } from '@/lib/assistant/run';
import { countNeedsReply, loadOpenTasks } from '@/lib/tasks';
import { NeedsReplyBell } from '@/components/NeedsReplyBell';
import { storageKey } from '@/lib/assistant/saved-chat';

const NAV: { href: string; label: string; perm?: Permission }[] = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard.view' },
  { href: '/todo', label: 'To-do', perm: 'clients.read' },
  { href: '/calendar', label: 'Calendar', perm: 'clients.read' },
  { href: '/clients', label: 'Clients', perm: 'clients.read' },
  { href: '/pipeline', label: 'Pipeline', perm: 'leads.read' },
  { href: '/text-back', label: 'AI text-back', perm: 'settings.manage' },
  { href: '/campaigns', label: 'Text campaigns', perm: 'automations.edit' },
  { href: '/messages', label: 'Messages', perm: 'automations.edit' },
  { href: '/automations', label: 'Automations', perm: 'automations.edit' },
  { href: '/reviews', label: 'Reviews', perm: 'reviews.manage' },
  { href: '/session-pages', label: 'Session pages', perm: 'automations.edit' },
  { href: '/payments', label: 'Payments', perm: 'revenue.view' },
  { href: '/import', label: 'Import bookings', perm: 'import.run' },
  { href: '/settings', label: 'Settings' },
];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const s = await requireClinicUser();
  const clinicCount = await withAuthDb(s.user.id, (db) =>
    db.one<{ n: number }>(`SELECT count(*) AS n FROM memberships WHERE user_id = $1 AND status = 'active'`, [s.user.id]),
  );
  // The bell: people waiting on a reply from a person (support sessions don't get it).
  // Free-month countdown / payment problem, for the people who manage the plan.
  const sub = !s.support && s.permissions.has('settings.manage')
    ? await tenantDb(s, (db) => db.one<{ status: string; trial_ends_at: Date | null }>('SELECT status, trial_ends_at FROM subscriptions'))
    : null;
  const trialLeft = sub?.status === 'trialing' ? daysLeft(sub.trial_ends_at) : null;
  const bell = !s.support && s.permissions.has('clients.read')
    ? await tenantDb(s, async (db) => ({ count: await countNeedsReply(db), items: await loadOpenTasks(db, { needsReplyOnly: true, limit: 6 }) }))
    : null;
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          {s.clinic.name}
          <small>Tendwise</small>
        </div>
        {s.permissions.has('clients.read') && (
          // Opens in its own tab so whatever you were in the middle of stays put when the phone rings.
          <a className="btn book-btn" href="/book" target="_blank" title="Book a caller in (opens a new tab)">+ Book a client</a>
        )}
        <nav className="nav">
          {NAV.filter((n) => !n.perm || s.permissions.has(n.perm)).map((n) => (
            <a key={n.href} href={n.href}>{n.label}</a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>
            {s.user.name}
            <br />
            <span className="badge grey">{s.role ? ROLE_LABELS[s.role] : 'Support'}</span>
          </div>
          {!s.support && (clinicCount?.n ?? 0) > 1 && <a href="/select-clinic">Switch clinic</a>}
          {s.user.is_platform_admin && <a href="/admin">Super-admin console</a>}
          <FeedbackButton />
          <form action={logoutAction}>
            <button className="link small" type="submit">Sign out</button>
          </form>
        </div>
      </aside>
      <main className="main">
        {bell && (
          <div className="topbar">
            <NeedsReplyBell count={bell.count} items={bell.items} tz={s.clinic.timezone} />
          </div>
        )}
        {trialLeft !== null && (
          <div className="trial-bar small">
            <span>{trialLeft > 0 ? <>Free month: <strong>{trialLeft} day{trialLeft === 1 ? '' : 's'} left</strong>.</> : <>Your free month has ended. We’ll be in touch about your plan.</>}</span>
            <a href="/settings/plan">Plan and billing</a>
          </div>
        )}
        {sub?.status === 'past_due' && (
          <div className="notice warn small">Your last Tendwise payment didn’t go through. <a href="/settings/plan">Check your plan</a> or reply to our email.</div>
        )}
        {s.support && (
          <div className="notice warn row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span>
              Support access to {s.clinic.name} ({s.support.scope === 'read' ? 'read only' : 'read and fix'}), granted by the owner.
              Ends {dateTime(s.support.expiresAt, s.clinic.timezone)}. Client phone numbers, emails and revenue stay hidden.
            </span>
            <form action={endSupportSessionAction}>
              <button className="small secondary" type="submit">End support session</button>
            </form>
          </div>
        )}
        {children}
      </main>
      <AssistantPanel configured={assistantConfigured()} notSetUp={NOT_SET_UP} storageKey={storageKey(s.clinic.id, s.user.id)} />
    </div>
  );
}
