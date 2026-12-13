import { logoutAction } from '../(auth)/actions';
import { requirePlatformAdmin } from '@/lib/auth/session';
import { daysLeft, dollars, monthlyValueCents, planName, STATUS_LABELS } from '@/lib/billing/plans';
import { withPlatform } from '@/lib/db';
import { autoTodos, health, isPaying, metrics, SETUP_STEPS, setupDone, type FounderClinic } from '@/lib/founder';
import { loadFounderClinics, loadFounderTasks } from '@/lib/founder-data';
import { pct } from '@/lib/format';
import { bookingSystemLabel, clinicTypeLabel } from '@/lib/terms';
import { startSupportSessionAction } from './actions';
import { addTaskAction, completeTaskAction, markContactedAction, reopenClinicAction } from './founder-actions';

export const dynamic = 'force-dynamic';

const VIEWS = [
  { key: 'all', label: 'All live' },
  { key: 'trial', label: 'On free trial' },
  { key: 'paying', label: 'Paying' },
  { key: 'risk', label: 'Needs attention' },
  { key: 'cancelled', label: 'Cancelled' },
] as const;

function inView(c: FounderClinic, view: string, now: Date) {
  switch (view) {
    case 'trial': return c.sub_status === 'trialing';
    case 'paying': return isPaying(c);
    case 'risk': return c.sub_status !== 'cancelled' && health(c, now).level !== 'green';
    case 'cancelled': return c.sub_status === 'cancelled';
    default: return c.sub_status !== 'cancelled';
  }
}

/**
 * Founder console: every clinic on Tendwise, what they pay, how set-up is
 * going, and what to do next. Runs as the crm_platform DB role, which has no
 * access to client tables: only the platform_* functions (clinic metadata,
 * the owner's contact details and counts) and the founder's own notes/to-dos.
 */
export default async function AdminPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const { view = 'all' } = await searchParams;
  const s = await requirePlatformAdmin();
  const now = new Date();
  const { clinics, feedback, grants, tasks, closed } = await withPlatform(async (db) => ({
    closed: await db.query<{ id: string; name: string; closed_at: Date | null; delete_after: Date | null; close_reason: string | null }>(
      `SELECT id, name, closed_at, delete_after, close_reason FROM clinics WHERE status = 'closed' ORDER BY delete_after`,
    ),
    grants: await db.query<{ grant_id: string; clinic_id: string; clinic_name: string; scope: string; reason: string; granted_by_name: string; expires_at: Date }>(
      'SELECT * FROM my_support_grants()',
    ),
    clinics: await loadFounderClinics(db),
    tasks: await loadFounderTasks(db),
    feedback: await db.query<{ id: string; clinic_name: string | null; page: string | null; message: string; status: string; created_at: Date }>(
      'SELECT * FROM platform_feedback_inbox()',
    ),
  }), s.user.id);
  const fmt = (d: Date | null) =>
    d ? new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(d)) : '—';
  const fmtDay = (d: Date | string | null) =>
    d ? new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short' }).format(new Date(d)) : '—';
  const since = (d: Date | null) => {
    if (!d) return 'never';
    const days = Math.floor((now.getTime() - new Date(d).getTime()) / 86_400_000);
    return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`;
  };
  const m = metrics(clinics, now);
  const todos = autoTodos(clinics, now);
  const nameOf = new Map(clinics.map((c) => [c.clinic_id, c.name]));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Brisbane' }).format(now);
  const shown = clinics.filter((c) => inView(c, view, now));

  return (
    <div className="main" style={{ margin: '0 auto', maxWidth: 1280 }}>
      <div className="page-head">
        <div>
          <h1>Founder console</h1>
          <p className="muted small">Signed in as {s.user.name}. Every Tendwise clinic, its plan and set-up. Owner contact details and counts only: this console cannot read clinics’ client records.</p>
        </div>
        <div className="row">
          <a href="/select-clinic" className="btn secondary">My clinics</a>
          <form action={logoutAction}><button className="secondary" type="submit">Sign out</button></form>
        </div>
      </div>

      <div className="grid fc-kpis" style={{ marginBottom: 14 }}>
        <div className="card kpi"><div className="label">MRR</div><div className="value">{dollars(m.mrrCents)}</div><div className="delta">ARR {dollars(m.arrCents)}</div></div>
        <div className="card kpi"><div className="label">Paying clinics</div><div className="value">{m.paying}</div><div className="delta">{m.arpaCents !== null ? `avg ${dollars(m.arpaCents)}/mo` : 'none yet'}{m.comped ? ` · ${m.comped} free` : ''}</div></div>
        <div className="card kpi"><div className="label">On free trial</div><div className="value">{m.trials}</div><div className="delta">worth {dollars(m.trialMrrCents)}/mo if they stay · {m.trialsEndingSoon} end within 7 days</div></div>
        <div className="card kpi"><div className="label">Signups</div><div className="value">{m.signupsThisMonth}</div><div className="delta">this month · {m.signups30d} in 30 days</div></div>
        <div className="card kpi"><div className="label">Churn (30 days)</div><div className="value">{m.churnRate30d === null ? '—' : pct(m.churnRate30d, 1)}</div><div className="delta">{m.churned30d} cancelled</div></div>
        <a className="card kpi fc-kpi-link" href="/admin?view=risk#clinics"><div className="label">Needs attention</div><div className="value">{m.atRisk}</div><div className="delta">red health · see the list →</div></a>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14, alignItems: 'start' }}>
        <div className="card">
          <h3>My to-dos</h3>
          <p className="small muted" style={{ marginTop: -6 }}>Things you added yourself. Tick them off when done.</p>
          {tasks.length === 0 && <p className="muted small">Nothing on your list.</p>}
          <ul className="fc-todo">
            {tasks.map((t) => (
              <li key={t.id}>
                <span>
                  {t.due_on && <span className={`badge ${t.due_on < today ? 'danger' : t.due_on === today ? '' : 'grey'}`}>{t.due_on < today ? 'Overdue' : t.due_on === today ? 'Today' : fmtDay(t.due_on)}</span>}{' '}
                  {t.title}
                  {t.clinic_id && <> · <a href={`/admin/clinics/${t.clinic_id}`}>{nameOf.get(t.clinic_id) ?? 'clinic'}</a></>}
                </span>
                <form action={completeTaskAction}><input type="hidden" name="task_id" value={t.id} /><button className="small secondary" type="submit">Done</button></form>
              </li>
            ))}
          </ul>
          <form action={addTaskAction} className="row" style={{ marginTop: 10 }}>
            <input name="title" placeholder="Add a to-do (e.g. send Hyperbaric demo video)" required style={{ flex: 2, minWidth: 200 }} />
            <select name="clinic_id" defaultValue="" style={{ flex: 1, minWidth: 140 }}>
              <option value="">No clinic</option>
              {clinics.filter((c) => c.sub_status !== 'cancelled').map((c) => <option key={c.clinic_id} value={c.clinic_id}>{c.name}</option>)}
            </select>
            <input name="due_on" type="date" style={{ width: 150 }} />
            <button type="submit" className="small">Add</button>
          </form>
          <h3 style={{ marginTop: 22 }}>Suggested from clinic data</h3>
          <p className="small muted" style={{ marginTop: -6 }}>Worked out automatically from each clinic’s activity. They clear themselves once the problem is fixed.</p>
          {todos.length === 0 && <p className="muted small">Nothing to chase right now.</p>}
          <ul className="fc-todo">
            {todos.map((t, i) => (
              <li key={`${t.clinicId}-${i}`}>
                <span>
                  <span className={`badge ${t.priority === 1 ? 'danger' : t.priority === 2 ? '' : 'grey'}`}>{t.priority === 1 ? 'Now' : t.priority === 2 ? 'Soon' : 'Later'}</span>{' '}
                  <a href={`/admin/clinics/${t.clinicId}`}><strong>{t.clinic}</strong></a>: {t.text}
                </span>
                {t.text.startsWith('New signup') && (
                  <form action={markContactedAction}><input type="hidden" name="clinic_id" value={t.clinicId} /><button className="small secondary" type="submit">Called them</button></form>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className="card">
          <h3>Set-up still to do</h3>
          <p className="small muted" style={{ marginTop: -6 }}>Each step, with the live clinics that haven’t done it yet. Call them and walk them through it.</p>
          {(() => {
            const live = clinics.filter((c) => c.sub_status !== 'cancelled');
            return SETUP_STEPS.map((st, i) => {
              const todo = live.filter((c) => !setupDone(c)[i]);
              return (
                <div key={st.key} className="fc-step">
                  <div className="row small" style={{ justifyContent: 'space-between' }}>
                    <strong>{st.label}</strong>
                    <span className="muted">{todo.length === 0 ? 'all done ✓' : `${live.length - todo.length} of ${live.length} done`}</span>
                  </div>
                  {todo.length > 0 && (
                    <ul className="fc-step-list">
                      {todo.map((c) => (
                        <li key={c.clinic_id}>
                          <a href={`/admin/clinics/${c.clinic_id}`}>{c.name}</a>
                          <span className="small muted">
                            {c.owner_name ?? ''}{c.contact_phone && <> · <a href={`tel:${c.contact_phone.replace(/\s/g, '')}`}>{c.contact_phone}</a></>}
                            {st.key === 'booking_connected' && c.booking_system && <> · uses {bookingSystemLabel(c.booking_system)}</>}
                            {' · '}joined {since(c.created_at)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            });
          })()}
          <p className="small muted" style={{ marginTop: 10 }}>
            Signup link for the website and Instagram bio: <code>{(process.env.APP_BASE_URL ?? '').replace(/\/$/, '')}/signup?src=instagram</code>
          </p>
        </div>
      </div>

      <div className="card table-wrap" id="clinics" style={{ marginBottom: 14 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Clinics</h3>
          <div className="row fc-filters">
            {VIEWS.map((v) => <a key={v.key} href={`/admin?view=${v.key}#clinics`} className={view === v.key ? 'on' : ''}>{v.label} ({clinics.filter((c) => inView(c, v.key, now)).length})</a>)}
          </div>
        </div>
        <table style={{ marginTop: 10 }}>
          <thead>
            <tr>
              <th>Clinic</th><th>Owner</th><th>Plan</th><th>Status</th><th className="num">MRR</th><th>Set-up</th>
              <th className="num">Bookings 30d</th><th className="num">Leads 30d</th><th>Last sign-in</th><th>Health</th><th>Last contact</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && <tr><td colSpan={11} className="muted">No clinics here.</td></tr>}
            {shown.map((c) => {
              const h = health(c, now);
              const steps = setupDone(c);
              const d = daysLeft(c.trial_ends_at, now);
              return (
                <tr key={c.clinic_id}>
                  <td><a href={`/admin/clinics/${c.clinic_id}`}><strong>{c.name}</strong></a><div className="small muted">{clinicTypeLabel(c.clinic_type)} · joined {fmtDay(c.created_at)}</div></td>
                  <td className="small">{c.owner_name ?? '—'}{c.contact_phone && <div><a href={`tel:${c.contact_phone.replace(/\s/g, '')}`}>{c.contact_phone}</a></div>}</td>
                  <td>{planName(c.tier)}{c.billing_cycle === 'annual' && <span className="small muted"> · yearly</span>}</td>
                  <td>
                    <span className={`badge ${c.sub_status === 'active' ? '' : c.sub_status === 'past_due' || c.sub_status === 'cancelled' ? 'danger' : 'grey'}`}>{c.sub_status ? STATUS_LABELS[c.sub_status] : '—'}</span>
                    {c.sub_status === 'trialing' && d !== null && <div className="small muted">{d < 0 ? `ended ${-d}d ago` : `${d} day${d === 1 ? '' : 's'} left`}{c.card_on_file ? ' · card ✓' : ''}</div>}
                  </td>
                  <td className="num">{isPaying(c) ? dollars(monthlyValueCents({ price_cents: c.price_cents ?? 0, billing_cycle: c.billing_cycle ?? 'monthly' })) : '—'}</td>
                  <td title={SETUP_STEPS.map((st, i) => `${steps[i] ? '✓' : '✗'} ${st.label}`).join('\n')}>
                    <span className="fc-steps">{steps.map((on, i) => <i key={i} className={on ? 'on' : ''} />)}</span> <span className="small muted">{steps.filter(Boolean).length}/{steps.length}</span>
                  </td>
                  <td className="num">{c.bookings_30d}</td>
                  <td className="num">{c.leads_30d}</td>
                  <td className="small">{since(c.last_login_at)}</td>
                  <td className="small"><span className={`fc-health ${h.level}`} />{h.why}</td>
                  <td className="small">{c.last_contact_at ? since(c.last_contact_at) : <span className="badge danger">not yet</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card table-wrap" style={{ marginBottom: 14 }}>
        <h3>Clinics that have let you in</h3>
        {grants.length === 0 ? (
          <p className="muted small">No clinic has given you support access right now. An owner grants it under Settings → Support access.</p>
        ) : (
          <table>
            <thead><tr><th>Clinic</th><th>Can</th><th>Reason</th><th>Given by</th><th>Until</th><th /></tr></thead>
            <tbody>
              {grants.map((g) => (
                <tr key={g.grant_id}>
                  <td>{g.clinic_name}</td>
                  <td>{g.scope === 'read' ? 'Look only' : 'Look and fix'}</td>
                  <td className="small">{g.reason}</td>
                  <td>{g.granted_by_name}</td>
                  <td>{fmt(g.expires_at)}</td>
                  <td>
                    <form action={startSupportSessionAction}>
                      <input type="hidden" name="clinic_id" value={g.clinic_id} />
                      <button className="small" type="submit">Open clinic</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {closed.length > 0 && (
        <div className="card table-wrap" style={{ marginBottom: 14 }}>
          <h3>Closed clinics</h3>
          <p className="muted small">Their data is deleted for good on the date shown. Reopen only if the owner asks.</p>
          <table>
            <thead><tr><th>Clinic</th><th>Closed</th><th>Why</th><th>Data deleted</th><th /></tr></thead>
            <tbody>
              {closed.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>{fmtDay(c.closed_at)}</td>
                  <td className="small">{c.close_reason ?? '—'}</td>
                  <td>{fmtDay(c.delete_after)}</td>
                  <td>
                    <form action={reopenClinicAction}>
                      <input type="hidden" name="clinic_id" value={c.id} />
                      <button className="small secondary" type="submit">Reopen</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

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
        There is no standing access to clinic data. Support can only open a clinic while its owner’s time-limited grant is active, and every visit is in that clinic’s audit log.
      </p>
    </div>
  );
}
