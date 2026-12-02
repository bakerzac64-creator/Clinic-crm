import { CalGrid, CalList, CalToggles, groupByDay, parseSpan, parseView } from '@/components/CalendarViews';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dayKeyOf, dayOf, weekOf } from '@/lib/calendar';
import { loadAppointments } from '@/lib/calendar-data';
import { loadDashboard, UTILISATION_GATE, type WeekMetrics } from '@/lib/dashboard';
import { money, pct } from '@/lib/format';
import { STAGE_LABELS, type LifecycleStage } from '@/lib/lifecycle';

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

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ cal?: string; span?: string }> }) {
  const s = await requireClinicUser('dashboard.view');
  const tz = s.clinic.timezone;
  const q = await searchParams;
  const calView = parseView(q.cal, 'grid');
  const calSpan = parseSpan(q.span, 'day');
  const todayKey = dayKeyOf(new Date(), tz);
  const calDays = calSpan === 'day' ? [dayOf(tz).day] : weekOf(tz).days;
  const [d, appts] = await tenantDb(s, async (db) => [
    await loadDashboard(db, tz),
    await loadAppointments(db, calDays[0].start, calDays[calDays.length - 1].end, s.permissions.has('clients.contact_details')),
  ] as const);
  const byDay = groupByDay(calDays, appts);
  const showRevenue = s.permissions.has('revenue.view');
  const [thisWeek] = d.weeks;
  const util = thisWeek.utilisation ?? 0;
  const maxLeads = Math.max(1, ...d.leadsBySource.map((l) => l.count));
  const stageCount = (st: LifecycleStage) => d.lifecycle.find((l) => l.stage === st)?.count ?? 0;
  const pp = (n: number) => `${(n * 100).toFixed(0)} pts`;
  const int = (n: number) => String(Math.round(n));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p className="muted small">Calendar weeks Monday to Sunday, {s.clinic.timezone.replace('_', ' ')} time. Bookings ahead count toward this week.</p>
        </div>
      </div>

      <div className="card cal-snapshot" id="today" style={{ marginBottom: 14 }}>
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
          ? <CalGrid days={calDays} byDay={byDay} tz={tz} todayKey={todayKey} hourPx={40} />
          : <CalList days={calDays} byDay={byDay} tz={tz} todayKey={todayKey} single={calSpan === 'day'} />}
      </div>

      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <div className="card kpi">
          <div className="label">Utilisation this week</div>
          <div className="value">{pct(thisWeek.utilisation)}</div>
          <div className="meter" title={`Gate ${pct(UTILISATION_GATE)}`}>
            <span style={{ width: `${Math.min(100, util * 100)}%` }} />
            <i style={{ left: `${UTILISATION_GATE * 100}%` }} />
          </div>
          <div className="delta" style={{ marginTop: 6 }}>
            {thisWeek.bookedHours.toFixed(1)} of {thisWeek.availableHours.toFixed(0)} chamber-hours · gate {pct(UTILISATION_GATE)}
          </div>
          <Delta now={d.weeks[0].utilisation} prev={d.weeks[1].utilisation} label="vs last week" format={pp} />
          <Delta now={d.weeks[0].utilisation} prev={d.weeks[2].utilisation} label="vs 8 weeks ago" format={pp} />
        </div>
        <Kpi title="Sessions booked" pick={(w) => w.sessions} weeks={d.weeks} format={int} />
        <Kpi title="New leads" pick={(w) => w.newLeads} weeks={d.weeks} format={int} />
        {showRevenue ? (
          <Kpi title="Revenue (sessions + packs)" pick={(w) => w.revenueCents} weeks={d.weeks} format={(n) => money(n)} />
        ) : (
          <Kpi title="Won-back clients" pick={(w) => w.wonBack} weeks={d.weeks} format={int} />
        )}
      </div>

      <div className="grid grid-2">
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
          <h3 style={{ marginTop: 16 }}>New leads by source</h3>
          {d.leadsBySource.length === 0 && <p className="muted small">No leads in the last 8 weeks.</p>}
          {d.leadsBySource.map((l) => (
            <div className="bar-row" key={l.source}>
              <span>{l.source}</span>
              <div><div className="bar" style={{ width: `${(l.count / maxLeads) * 100}%` }} /></div>
              <span className="num">{l.count}</span>
            </div>
          ))}
        </div>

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
      </div>
    </>
  );
}
