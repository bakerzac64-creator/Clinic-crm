import { notFound } from 'next/navigation';
import { requirePlatformAdmin } from '@/lib/auth/session';
import { daysLeft, dollars, monthlyValueCents, PLANS, planName, STATUS_LABELS } from '@/lib/billing/plans';
import { withPlatform } from '@/lib/db';
import { health, SETUP_STEPS, setupDone } from '@/lib/founder';
import { loadFounderClinics, loadFounderNotes, loadFounderTasks } from '@/lib/founder-data';
import { bookingSystemLabel, clinicTypeLabel, signupSourceLabel } from '@/lib/terms';
import { addNoteAction, addTaskAction, completeTaskAction, updateSubscriptionAction } from '../../founder-actions';

export const dynamic = 'force-dynamic';

const KIND_LABEL: Record<string, string> = { note: 'Note', call: 'Call', email: 'Email', meeting: 'Meeting' };

/** One clinic, founder's view: contact, plan, set-up, usage counts, notes and to-dos. No client data. */
export default async function FounderClinicPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const s = await requirePlatformAdmin();
  const now = new Date();
  const data = await withPlatform(async (db) => {
    const c = (await loadFounderClinics(db)).find((r) => r.clinic_id === id);
    if (!c) return null;
    return { c, notes: await loadFounderNotes(db, id), tasks: await loadFounderTasks(db, { clinicId: id, includeDone: true }) };
  }, s.user.id);
  if (!data) notFound();
  const { c, notes, tasks } = data;
  const fmt = (d: Date | string | null) =>
    d ? new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(d)) : '—';
  const fmtTime = (d: Date | string) =>
    new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(d));
  const h = health(c, now);
  const steps = setupDone(c);
  const d = daysLeft(c.trial_ends_at, now);
  const hidden = <input type="hidden" name="clinic_id" value={c.clinic_id} />;

  return (
    <div className="main" style={{ margin: '0 auto', maxWidth: 1100 }}>
      <p className="small"><a href="/admin">← Founder console</a></p>
      <div className="page-head">
        <div>
          <h1>{c.name}</h1>
          <p className="muted small">
            {clinicTypeLabel(c.clinic_type)} · uses {bookingSystemLabel(c.booking_system)} · joined {fmt(c.created_at)} via {signupSourceLabel(c.signup_source)}
          </p>
        </div>
        <div className="small"><span className={`fc-health ${h.level}`} />{h.why}</div>
      </div>

      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <div className="stack">
          <div className="card">
            <h3>Owner</h3>
            <p style={{ margin: 0 }}><strong>{c.owner_name ?? '—'}</strong></p>
            <p style={{ margin: '4px 0' }}>
              {c.contact_phone && <><a href={`tel:${c.contact_phone.replace(/\s/g, '')}`}>{c.contact_phone}</a> · </>}
              {c.owner_email && <a href={`mailto:${c.owner_email}`}>{c.owner_email}</a>}
            </p>
            <p className="small muted" style={{ margin: 0 }}>{c.staff_count} staff login{c.staff_count === 1 ? '' : 's'} · 2FA {c.owner_mfa ? 'on' : 'not set up yet'}</p>
          </div>

          <div className="card">
            <h3>Plan</h3>
            <p style={{ margin: '0 0 6px' }}>
              <span className={`badge ${c.sub_status === 'active' ? '' : c.sub_status === 'past_due' || c.sub_status === 'cancelled' ? 'danger' : 'grey'}`}>{c.sub_status ? STATUS_LABELS[c.sub_status] : 'No plan'}</span>{' '}
              <strong>{planName(c.tier)}</strong>, {c.billing_cycle === 'annual' ? `yearly ${dollars(c.price_cents ?? 0)}` : `${dollars(c.price_cents ?? 0)}/month`}
              {c.price_cents ? <span className="muted small"> ({dollars(monthlyValueCents({ price_cents: c.price_cents, billing_cycle: c.billing_cycle ?? 'monthly' }))}/mo MRR)</span> : null}
            </p>
            {c.sub_status === 'trialing' && <p className="small" style={{ margin: '0 0 6px' }}>Free month ends {fmt(c.trial_ends_at)}{d !== null && ` (${d < 0 ? `${-d} days ago` : `${d} days left`})`}. Card on file: {c.card_on_file ? 'yes' : 'no'}.</p>}
            {c.paid_since && <p className="small muted" style={{ margin: '0 0 6px' }}>Paying since {fmt(c.paid_since)}</p>}
            {c.sub_status === 'cancelled' && <p className="small" style={{ margin: '0 0 6px' }}>Cancelled {fmt(c.cancelled_at)}: {c.cancel_reason}</p>}

            <div className="row" style={{ marginTop: 8 }}>
              <form action={updateSubscriptionAction} className="row">{hidden}<input type="hidden" name="op" value="extend" />
                <select name="days" defaultValue="7" style={{ width: 90 }}><option value="7">7 days</option><option value="14">14 days</option><option value="30">30 days</option></select>
                <button className="small secondary" type="submit">Extend trial</button>
              </form>
              <form action={updateSubscriptionAction} className="row">{hidden}<input type="hidden" name="op" value="plan" />
                <select name="tier" defaultValue={c.tier ?? 'growth'} style={{ width: 110 }}>{PLANS.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}</select>
                <select name="cycle" defaultValue={c.billing_cycle ?? 'monthly'} style={{ width: 110 }}><option value="monthly">Monthly</option><option value="annual">Yearly</option></select>
                <button className="small secondary" type="submit">Set plan</button>
              </form>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <form action={updateSubscriptionAction}>{hidden}<input type="hidden" name="op" value="card" /><input type="hidden" name="on" value={c.card_on_file ? '0' : '1'} />
                <button className="small secondary" type="submit">{c.card_on_file ? 'Card removed' : 'Card on file'}</button></form>
              {c.sub_status !== 'active' && <form action={updateSubscriptionAction}>{hidden}<input type="hidden" name="op" value="active" /><button className="small secondary" type="submit">Mark paying</button></form>}
              {c.sub_status !== 'comped' && <form action={updateSubscriptionAction}>{hidden}<input type="hidden" name="op" value="comped" /><button className="small secondary" type="submit">Make free</button></form>}
            </div>
            {c.sub_status !== 'cancelled' && (
              <form action={updateSubscriptionAction} className="row" style={{ marginTop: 8 }}>{hidden}<input type="hidden" name="op" value="cancel" />
                <input name="reason" placeholder="Why they’re leaving" required style={{ flex: 1, minWidth: 160 }} />
                <button className="small secondary" type="submit">Cancel</button>
              </form>
            )}
            <p className="small muted" style={{ marginTop: 8, marginBottom: 0 }}>Card billing isn’t connected yet, so these are records only: no card is charged from here.</p>
          </div>

          <div className="card">
            <h3>Set-up</h3>
            <ul className="fc-todo">
              {SETUP_STEPS.map((st, i) => <li key={st.key}><span>{steps[i] ? '✅' : '⬜'} {st.label}</span></li>)}
            </ul>
            <p className="small muted" style={{ marginBottom: 0 }}>Last booking data: {c.last_booking_data_at ? fmtTime(c.last_booking_data_at) : 'none yet'} · Last sign-in: {c.last_login_at ? fmtTime(c.last_login_at) : 'never'}</p>
          </div>

          <div className="card">
            <h3>Usage (last 30 days)</h3>
            <div className="grid grid-4">
              <div className="kpi"><div className="label">Bookings</div><div className="value">{c.bookings_30d}</div></div>
              <div className="kpi"><div className="label">New leads</div><div className="value">{c.leads_30d}</div></div>
              <div className="kpi"><div className="label">Messages sent</div><div className="value">{c.messages_sent_30d}</div></div>
              <div className="kpi"><div className="label">Clients (total)</div><div className="value">{c.client_count}</div></div>
            </div>
            <p className="small muted" style={{ marginBottom: 0 }}>Counts only. To look inside, the owner gives you time-limited support access from their Settings.</p>
          </div>
        </div>

        <div className="stack">
          <div className="card">
            <h3>To-dos for this clinic</h3>
            <ul className="fc-todo">
              {tasks.length === 0 && <li className="muted small">None yet.</li>}
              {tasks.map((t) => (
                <li key={t.id}>
                  <span style={t.done_at ? { textDecoration: 'line-through', color: 'var(--muted)' } : undefined}>{t.due_on && <span className="badge grey">{fmt(t.due_on)}</span>} {t.title}</span>
                  <form action={completeTaskAction}><input type="hidden" name="task_id" value={t.id} />{t.done_at && <input type="hidden" name="undo" value="1" />}
                    <button className="small secondary" type="submit">{t.done_at ? 'Undo' : 'Done'}</button></form>
                </li>
              ))}
            </ul>
            <form action={addTaskAction} className="row" style={{ marginTop: 8 }}>{hidden}
              <input name="title" placeholder="e.g. Book set-up call, send Cliniko guide" required style={{ flex: 1, minWidth: 180 }} />
              <input name="due_on" type="date" style={{ width: 150 }} />
              <button className="small" type="submit">Add</button>
            </form>
          </div>

          <div className="card">
            <h3>Notes and contact log</h3>
            <form action={addNoteAction} className="stack" style={{ gap: 8 }}>{hidden}
              <textarea name="body" rows={3} placeholder="What happened? e.g. Called Sam, booked set-up for Tue 10am. Wants Cliniko." required />
              <div className="row">
                <select name="kind" defaultValue="call" style={{ width: 130 }}><option value="call">Call</option><option value="email">Email</option><option value="meeting">Meeting</option><option value="note">Note</option></select>
                <button className="small" type="submit">Save</button>
              </div>
            </form>
            <div style={{ marginTop: 8 }}>
              {notes.length === 0 && <p className="muted small">No notes yet. Logging a call, email or meeting clears the “not contacted” flag.</p>}
              {notes.map((n) => (
                <div key={n.id} className="fc-note">
                  <div className="small muted">{KIND_LABEL[n.kind] ?? n.kind} · {fmtTime(n.created_at)}</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{n.body}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
