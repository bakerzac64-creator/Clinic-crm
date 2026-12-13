import { Fragment } from 'react';
import { terms as termsFor } from '@/lib/terms';
import { loadSetupSteps } from '@/lib/setup';
import { CalFree, CalGrid, CalList, CalToggles, groupByDay, parseSpan, parseView } from '@/components/CalendarViews';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dayKeyOf, dayOf, weekOf } from '@/lib/calendar';
import { loadAppointments, loadChambers } from '@/lib/calendar-data';
import { loadFollowUp } from '@/lib/followup';
import { dateOnly, fullName } from '@/lib/format';
import { loadDashboard, UTILISATION_GATE, type WeekMetrics } from '@/lib/dashboard';
import { money, pct } from '@/lib/format';
import type { MonthlySummaryRow, ThisMonth } from '@/lib/dashboard';
import { STAGE_LABELS, type LifecycleStage } from '@/lib/lifecycle';
import { normaliseLayout } from '@/lib/dashboard-layout';
import { loadTakings } from '@/lib/payments/record';
import { DashboardBoard } from '@/components/DashboardBoard';
import { BookingsWonCard } from './BookingsWonCard';
import { loadBookingsWon, summarise } from '@/lib/bookings-won';
import { resetDashboardLayoutAction, saveDashboardLayoutAction } from './actions';

export const dynamic = 'force-dynamic';

function Delta({ now, prev, label, format }: { now: number | null; prev: number | null; label: string; format: (n: number) => string }) {
  if (now == null || prev == null) return <div className="delta">{label}: —</div>;
  const d = now - prev;
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : '';
  return (
    <div className="delta">
      {label}: <span className={cls}>{d > 0 ? '+' : d < 0 ? '−' : '±'}{format(Math.abs(d))}</span>
    </div>
  );
}

function Kpi({ title, pick, weeks, format }: { title: string; pick: (w: WeekMetrics) => number | null; weeks: WeekMetrics[]; format: (n: number) => string }) {
  const [now, last, eight] = weeks.map(pick);
  return (
    <div className="card kpi">
      <div className="label">{title}</div>
      <div className="value">{now == null ? '—' : format(now)}</div>
      <Delta now={now} prev={last} label="vs last week" format={format} />
      <Delta now={now} prev={eight} label="vs 8 weeks ago" format={format} />
    </div>
  );
}

function Contact({ phone, first }: { phone: string | null; first: string }) {
  if (!phone) return null;
  const n = phone.replace(/\s+/g, '');
  return (
    <span className="fu-contact small">
      <a href={`tel:${n}`} aria-label={`Call ${first}`}>Call</a>
      <a href={`sms:${n}`} aria-label={`Text ${first}`}>Text</a>
    </span>
  );
}

function Change({ v, prevLabel }: { v: number | undefined; prevLabel: string }) {
  if (v === undefined) return null;
  const cls = v > 0 ? 'up' : v < 0 ? 'down' : '';
  return <div className="delta"><span className={cls}>{v > 0 ? '▲' : v < 0 ? '▼' : '±'} {(Math.abs(v) * 100).toFixed(1)}%</span> on {prevLabel}</div>;
}

function Monthly({ m, thisMonth, showRevenue }: { m: MonthlySummaryRow | null; thisMonth: ThisMonth; showRevenue: boolean }) {
  if (!m) {
    return (
      <div className="card">
        <h3>Month on month</h3>
        <p className="small muted">Forward Fresha’s “Monthly summary” email to your CRM email address, or paste it on the <a href="/import">Fresha import</a> page. Its figures become the baseline here, with the change on the month before.</p>
      </div>
    );
  }
  const month = new Date(m.month);
  const label = new Intl.DateTimeFormat('en-AU', { month: 'long', timeZone: 'UTC' }).format(month);
  const prevLabel = new Intl.DateTimeFormat('en-AU', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1)));
  const channels = Object.entries(m.sales_by_channel ?? {}).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
  const totalCh = channels.reduce((a, [, c]) => a + c, 0);
  return (
    <div className="card">
      <div className="page-head" style={{ marginBottom: 8 }}>
        <div>
          <h3 style={{ margin: 0 }}>{label}, from Fresha’s monthly summary</h3>
          <p className="small muted" style={{ margin: 0 }}>Changes are on {prevLabel}, as Fresha reports them.</p>
        </div>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
        {showRevenue && <div className="kpi"><div className="label">Sales</div><div className="value" style={{ fontSize: 22 }}>{money(m.sales_cents)}</div><Change v={m.changes.sales} prevLabel={prevLabel} /></div>}
        <div className="kpi"><div className="label">Appointments</div><div className="value" style={{ fontSize: 22 }}>{m.appointments ?? '—'}</div><Change v={m.changes.appointments} prevLabel={prevLabel} /></div>
        {showRevenue && <div className="kpi"><div className="label">Average sale</div><div className="value" style={{ fontSize: 22 }}>{money(m.avg_sale_cents)}</div><Change v={m.changes.avgSale} prevLabel={prevLabel} /></div>}
        <div className="kpi"><div className="label">Occupancy</div><div className="value" style={{ fontSize: 22 }}>{pct(m.occupancy)}</div><Change v={m.changes.occupancy} prevLabel={prevLabel} /></div>
        <div className="kpi"><div className="label">Clients</div><div className="value" style={{ fontSize: 22 }}>{m.clients ?? '—'}</div>
          <div className="delta">{m.new_clients ?? '?'} new · {m.returning_clients ?? '?'} returning</div><Change v={m.changes.clients} prevLabel={prevLabel} /></div>
      </div>
      {showRevenue && channels.length > 0 && (
        <p className="small muted" style={{ marginTop: 10 }}>
          Sales by channel: {channels.map(([k, c]) => `${k} ${Math.round((c / totalCh) * 100)}%`).join(' · ')}
        </p>
      )}
      {m.appointments ? (
        <p className="small" style={{ marginTop: 6 }}>
          <strong>{thisMonth.label} so far</strong> (day {thisMonth.dayOfMonth} of {thisMonth.daysInMonth}): {thisMonth.done} appointments done and {thisMonth.ahead} booked ahead,
          against {m.appointments} in all of {label}. Doubling means {m.appointments * 2} a month.
        </p>
      ) : null}
    </div>
  );
}

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ cal?: string; span?: string }> }) {
  const s = await requireClinicUser('dashboard.view');
  const tz = s.clinic.timezone;
  const T = termsFor(s.clinic.spaceWord);
  const q = await searchParams;
  const calView = parseView(q.cal, 'grid');
  const calSpan = parseSpan(q.span, 'day');
  const todayKey = dayKeyOf(new Date(), tz);
  const calDays = calSpan === 'day' ? [dayOf(tz).day] : weekOf(tz).days;
  const canContact = s.permissions.has('clients.contact_details');
  const wonSince = new Date(Date.now() - 30 * 86_400_000);
  const [d, appts, fu, savedLayout, cal, takings, setup, won, textback] = await tenantDb(s, async (db) => [
    await loadDashboard(db, tz),
    await loadAppointments(db, calDays[0].start, calDays[calDays.length - 1].end, canContact),
    await loadFollowUp(db, tz, canContact),
    await db.one<{ layout: unknown }>('SELECT layout FROM dashboard_layouts WHERE clinic_id = $1 AND user_id = $2', [s.clinic.id, s.user.id]),
    await loadChambers(db),
    s.permissions.has('revenue.view') ? await loadTakings(db, tz) : null,
    s.permissions.has('settings.manage') && !s.support
      ? await loadSetupSteps(db, (await db.one<{ b: string | null }>('SELECT booking_system AS b FROM clinics WHERE id = $1', [s.clinic.id]))?.b ?? null)
      : [],
    await loadBookingsWon(db, wonSince),
    await db.one<{ on: boolean }>('SELECT (enabled OR missed_calls_enabled) AS on FROM textback_settings'),
  ] as const);
  const layout = normaliseLayout(savedLayout?.layout ?? null);
  const dayName = (at: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(at);
  const hour = (at: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, hour: 'numeric' }).format(at).replace(' ', '').toLowerCase();
  const freeTotal = fu.freeDays.reduce((a, x) => a + x.freeHours, 0);
  const byDay = groupByDay(calDays, appts);
  const showRevenue = s.permissions.has('revenue.view');
  const [thisWeek] = d.weeks;
  const util = thisWeek.utilisation ?? 0;
  const stageCount = (st: LifecycleStage) => d.lifecycle.find((l) => l.stage === st)?.count ?? 0;
  const pp = (n: number) => `${(n * 100).toFixed(0)} pts`;
  const int = (n: number) => String(Math.round(n));

  const boxes: Record<string, React.ReactNode> = {
    'follow-up': (
      <div className="card" id="follow-up">
        <h3>Follow up</h3>
        <div className="fu-grid">
          <section>
            <h4>Due back <span className="badge grey">{fu.dueBackTotal}</span></h4>
            <p className="small muted">Past their usual gap between visits, with nothing booked.</p>
            {fu.dueBack.length === 0 && <p className="small muted">Nobody right now.</p>}
            {fu.dueBack.map((c) => (
              <div className="fu-row" key={c.id}>
                <div>
                  <a href={`/clients/${c.id}`}><strong>{fullName(c)}</strong></a>{' '}
                  {c.credits_left > 0 && <span className="badge">{c.credits_left} pack left</span>}
                  <div className="small muted">
                    Last visit {c.days_since} days ago · {c.visits === 1 ? 'one visit' : `usually every ${c.usual_gap} days`}
                  </div>
                </div>
                <Contact phone={c.phone} first={c.first_name} />
              </div>
            ))}
            {fu.dueBackTotal > fu.dueBack.length && <p className="small muted">and {fu.dueBackTotal - fu.dueBack.length} more, most recent first</p>}
          </section>
          <section>
            <h4>Unused pack sessions <span className="badge grey">{fu.packsTotal.credits}</span></h4>
            <p className="small muted">
              {fu.packsTotal.clients} client{fu.packsTotal.clients === 1 ? '' : 's'} with sessions left and nothing booked
              {showRevenue && fu.packsTotal.valueCents > 0 ? ` (${money(fu.packsTotal.valueCents)} prepaid)` : ''}.
            </p>
            {fu.packs.length === 0 && <p className="small muted">None.</p>}
            {fu.packs.map((p) => (
              <div className="fu-row" key={p.client_id}>
                <div>
                  <a href={`/clients/${p.client_id}`}><strong>{fullName(p)}</strong></a>{' '}
                  <span className="badge">{p.credits_left} left</span>
                  <div className="small muted">
                    {p.expires_at ? `Expires ${dateOnly(p.expires_at, tz)}` : 'No expiry'}
                    {p.last_at ? ` · last visit ${dateOnly(p.last_at, tz)}` : ' · not used yet'}
                  </div>
                </div>
                <Contact phone={p.phone} first={p.first_name} />
              </div>
            ))}
          </section>
          <section>
            <h4>Empty slots, next 7 days <span className="badge grey">{freeTotal} h</span></h4>
            <p className="small muted">Free {T.space}-hours to fill from the lists on the left.</p>
            {fu.freeDays.filter((x) => x.freeHours > 0).map((x) => (
              <div className="fu-row" key={x.key}>
                <div>
                  <a href={`/calendar?view=grid&span=day&date=${x.key}`}><strong>{x.key === todayKey ? 'Today' : dayName(x.start)}</strong></a>{' '}
                  <span className="small muted">{x.freeHours} free</span>
                  <div className="small muted">{x.slots.slice(0, 6).map((sl) => `${hour(sl.at)}${sl.free > 1 ? ` ×${sl.free}` : ''}`).join(', ')}{x.slots.length > 6 ? ', …' : ''}</div>
                </div>
              </div>
            ))}
          </section>
        </div>
      </div>
    ),
    today: (
      <div className="card cal-snapshot" id="today">
        <div className="page-head" style={{ marginBottom: 10 }}>
          <div>
            <h3 style={{ margin: 0 }}>{calSpan === 'day' ? 'Today' : 'This week'}</h3>
            <p className="muted small" style={{ margin: 0 }}>
              {appts.length} appointment{appts.length === 1 ? '' : 's'} · <a href={`/calendar?view=${calView}&span=${calSpan}`}>Open calendar</a>
            </p>
          </div>
          <CalToggles view={calView} span={calSpan} href={(v, sp) => `/dashboard?cal=${v}&span=${sp}`} />
        </div>
        {calView === 'grid'
          ? <CalGrid days={calDays} byDay={byDay} tz={tz} todayKey={todayKey} hourPx={40} chambers={cal.chambers} minLen={cal.minLen} terms={T} />
          : calView === 'free'
            ? <CalFree days={calDays} byDay={byDay} tz={tz} todayKey={todayKey} chambers={cal.chambers} minLen={cal.minLen} terms={T} />
            : <CalList days={calDays} byDay={byDay} tz={tz} todayKey={todayKey} single={calSpan === 'day'} chambers={cal.chambers} />}
      </div>
    ),
    'bookings-won': (
      <BookingsWonCard summary={summarise(won.chats, won.wins)} latest={won.wins.slice(0, 4)} tz={tz} showRevenue={showRevenue} switchedOn={!!textback?.on} />
    ),
    monthly: <Monthly m={d.monthly.latest} thisMonth={d.monthly.thisMonth} showRevenue={showRevenue} />,
    'kpi-utilisation': (
        <div className="card kpi">
          <div className="label">Utilisation this week</div>
          <div className="value">{pct(thisWeek.utilisation)}</div>
          <div className="meter" title={`Gate ${pct(UTILISATION_GATE)}`}>
            <span style={{ width: `${Math.min(100, util * 100)}%` }} />
            <i style={{ left: `${UTILISATION_GATE * 100}%` }} />
          </div>
          <div className="delta" style={{ marginTop: 6 }}>
            {thisWeek.bookedHours.toFixed(1)} of {thisWeek.availableHours.toFixed(0)} {T.space}-hours · gate {pct(UTILISATION_GATE)}
          </div>
          <Delta now={d.weeks[0].utilisation} prev={d.weeks[1].utilisation} label="vs last week" format={pp} />
          <Delta now={d.weeks[0].utilisation} prev={d.weeks[2].utilisation} label="vs 8 weeks ago" format={pp} />
        </div>
    ),
    'kpi-sessions': <Kpi title="Sessions booked" pick={(w) => w.sessions} weeks={d.weeks} format={int} />,
    'kpi-leads': <Kpi title="New leads" pick={(w) => w.newLeads} weeks={d.weeks} format={int} />,
    'kpi-revenue': showRevenue
      ? <Kpi title="Revenue (sessions + packs)" pick={(w) => w.revenueCents} weeks={d.weeks} format={(n) => money(n)} />
      : <Kpi title="Won-back clients" pick={(w) => w.wonBack} weeks={d.weeks} format={int} />,
    'kpi-takings': takings ? (
      <div className="card kpi">
        <div className="label">Card takings this week</div>
        <div className="value">{takings.lastPaymentAt ? money(takings.weekCents) : '—'}</div>
        {takings.lastPaymentAt
          ? <Delta now={takings.weekCents} prev={takings.lastWeekCents} label="vs last week" format={(n) => money(n)} />
          : <div className="delta">Import your EFTPOS payments on the <a href="/payments">Payments</a> page.</div>}
        {takings.unmatched > 0 && <div className="delta"><a href="/payments">{takings.unmatched} to match</a></div>}
      </div>
    ) : (
      <div className="card kpi"><div className="label">Card takings</div><div className="delta">Only people who can see revenue see takings.</div></div>
    ),
    trend: (
        <div className="card">
          <h3>Utilisation, last 9 weeks</h3>
          {d.trend.map((t) => (
            <div className="bar-row" key={t.label}>
              <span className="muted">{t.label}</span>
              <div className="meter" style={{ marginTop: 0 }}>
                <span style={{ width: `${Math.min(100, (t.utilisation ?? 0) * 100)}%` }} />
                <i style={{ left: `${UTILISATION_GATE * 100}%` }} />
              </div>
              <span className="num">{pct(t.utilisation)}</span>
            </div>
          ))}
          <p className="small muted" style={{ marginTop: 8 }}>Line marks the {pct(UTILISATION_GATE)} gate.</p>
        </div>
    ),
    conversions: (
        <div className="card">
          <h3>Conversions, last 8 weeks</h3>
          <table>
            <tbody>
              <tr>
                <td>Lead → first booking</td>
                <td className="num">{d.leadToFirstBooking.converted} of {d.leadToFirstBooking.leads}</td>
                <td className="num"><strong>{pct(d.leadToFirstBooking.leads ? d.leadToFirstBooking.converted / d.leadToFirstBooking.leads : null)}</strong></td>
              </tr>
              <tr>
                <td>First visit → bought a pack</td>
                <td className="num">{d.firstBookingToPack.boughtPack} of {d.firstBookingToPack.firstTimers}</td>
                <td className="num"><strong>{pct(d.firstBookingToPack.firstTimers ? d.firstBookingToPack.boughtPack / d.firstBookingToPack.firstTimers : null)}</strong></td>
              </tr>
            </tbody>
          </table>
          <h3 style={{ marginTop: 16 }}>How new clients heard about you, last 8 weeks</h3>
          {d.newClientSources.length === 0 && <p className="muted small">No new clients in the last 8 weeks.</p>}
          {d.newClientSources.length > 0 && (
            <table>
              <thead><tr><th>Source</th><th className="num">New</th><th className="num">Came in</th><th className="num">Bought pack</th></tr></thead>
              <tbody>
                {d.newClientSources.map((r) => (
                  <tr key={r.source}><td>{r.source}</td><td className="num">{r.clients}</td><td className="num">{r.visited}</td><td className="num">{r.boughtPack}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="small muted" style={{ marginTop: 6 }}>From “How did you hear about us?” on the website form and client records. Ask phone and walk-in clients too.</p>
        </div>
    ),
    clients: (
        <div className="card">
          <h3>Clients</h3>
          <div className="grid grid-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))' }}>
            {(['active', 'first_booking', 'lapsed', 'lost', 'lead'] as LifecycleStage[]).map((st) => (
              <div key={st} className="kpi">
                <div className="label">{STAGE_LABELS[st]}</div>
                <div className="value" style={{ fontSize: 22 }}>{stageCount(st)}</div>
              </div>
            ))}
            <div className="kpi">
              <div className="label">Won back this week</div>
              <div className="value" style={{ fontSize: 22 }}>{thisWeek.wonBack}</div>
            </div>
          </div>
          <p className="small muted">Lapsed = no visit for 45+ days. Won back = a lapsed client who came in this week.</p>
        </div>
    ),
    packs: (
        <div className="card">
          <h3>Packs</h3>
          <table>
            <tbody>
              <tr><td>Packs sold this week</td><td className="num">{thisWeek.packsSold}</td></tr>
              <tr><td>Active packs</td><td className="num">{d.packs.activePacks}</td></tr>
              <tr><td>Credits outstanding</td><td className="num">{d.packs.creditsOutstanding}</td></tr>
              <tr><td>Packs expiring in 30 days with credits left</td><td className="num">{d.packs.expiringIn30}</td></tr>
            </tbody>
          </table>
        </div>
    ),
    referrals: (
        <div className="card">
          <h3>Referrals per partner</h3>
          {d.referrals.length === 0 ? (
            <p className="muted small">No referral partners yet.</p>
          ) : (
            <table>
              <thead><tr><th>Partner</th><th>Type</th><th className="num">Clients</th><th className="num">Last 8 wks</th></tr></thead>
              <tbody>
                {d.referrals.map((r) => (
                  <tr key={r.partner}><td>{r.partner}</td><td className="muted">{r.type}</td><td className="num">{r.clients}</td><td className="num">{r.last8Weeks}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
    ),
  };

  const setupLeft = setup.filter((x) => !x.done);
  const board = (
    <DashboardBoard
      initial={layout}
      // Keyed so React can tell the boxes apart when it reorders them.
      boxes={Object.fromEntries(Object.entries(boxes).map(([id, node]) => [id, <Fragment key={id}>{node}</Fragment>]))}
      canEdit={!s.support}
      save={saveDashboardLayoutAction}
      reset={resetDashboardLayoutAction}
      subtitle={`Calendar weeks Monday to Sunday, ${s.clinic.timezone.replace('_', ' ')} time. Bookings ahead count toward this week.`}
    />
  );
  if (!setupLeft.length) return board;
  return (
    <>
      <div className="card" id="getting-started" style={{ marginBottom: 14 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Getting started</h3>
          <span className="small muted">{setup.length - setupLeft.length} of {setup.length} done</span>
        </div>
        <div className="meter" style={{ marginBottom: 8 }}><span style={{ width: `${((setup.length - setupLeft.length) / setup.length) * 100}%` }} /></div>
        <ul className="fc-todo">
          {setup.map((x) => (
            <li key={x.key}>
              <span>{x.done ? '✅' : '⬜'} {x.done ? x.label : <a href={x.href}><strong>{x.label}</strong></a>}{!x.done && <span className="small muted"> · {x.hint}</span>}</span>
            </li>
          ))}
        </ul>
        <p className="small muted" style={{ marginBottom: 0 }}>Stuck on any of these? Reply to your welcome email and we’ll set it up with you.</p>
      </div>
      {board}
    </>
  );
}
