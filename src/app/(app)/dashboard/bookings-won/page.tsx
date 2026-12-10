import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { loadBookingsWon, parsePeriod, summarise, timeToBook, TRIGGER_LABELS, TRIGGER_PLURALS, WON_WITHIN_DAYS } from '@/lib/bookings-won';
import { dateOnly, dateTime, fullName, money, pct } from '@/lib/format';

export const dynamic = 'force-dynamic';

const PERIODS: [string, string][] = [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months'], ['all', 'Since the start']];

export default async function BookingsWonPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const s = await requireClinicUser('dashboard.view');
  const tz = s.clinic.timezone;
  const q = await searchParams;
  const days = parsePeriod(q.days);
  const since = days == null ? null : new Date(Date.now() - days * 86_400_000);
  const { chats, wins } = await tenantDb(s, (db) => loadBookingsWon(db, since));
  const w = summarise(chats, wins);
  const showRevenue = s.permissions.has('revenue.view');
  const current = days == null ? 'all' : String(days);
  const periodLabel = PERIODS.find(([k]) => k === current)?.[1].toLowerCase() ?? '30 days';

  return (
    <>
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>Bookings won by AI text-back</h1>
          <p className="small muted" style={{ margin: 0 }}>
            <a href="/dashboard">Dashboard</a> · New people who booked within {WON_WITHIN_DAYS} days of the instant text, {days == null ? 'since the start' : `texted in the last ${periodLabel}`}.
          </p>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {PERIODS.map(([k, label]) => (
            <a key={k} className={k === current ? 'badge' : 'badge grey'} href={`/dashboard/bookings-won?days=${k}`}>{label}</a>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
          <div className="kpi"><div className="label">Bookings won</div><div className="value">{w.won}</div>
            <div className="delta">of {w.chats} new {w.chats === 1 ? 'person' : 'people'} texted ({pct(w.rate)})</div></div>
          {showRevenue && <div className="kpi"><div className="label">Revenue from them so far</div><div className="value">{money(w.revenueCents)}</div>
            <div className="delta">since their first text</div></div>}
          {(['enquiry', 'missed_call'] as const).map((t) => (
            <div className="kpi" key={t}><div className="label">{TRIGGER_PLURALS[t]}</div>
              <div className="value">{w.byTrigger[t].won} <span className="small muted">of {w.byTrigger[t].chats}</span></div>
              <div className="delta">booked ({pct(w.byTrigger[t].chats ? w.byTrigger[t].won / w.byTrigger[t].chats : null)})</div></div>
          ))}
          <div className="kpi"><div className="label">Still deciding</div><div className="value">{w.deciding}</div>
            <div className="delta">inside their {WON_WITHIN_DAYS} days</div></div>
        </div>
      </div>

      <div className="card">
        <h3>Every booking won</h3>
        {wins.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>None in this period yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Person</th><th>First text</th><th>Booked</th><th>First session</th>
                <th className="num">Visits since</th><th>Pack</th>{showRevenue && <th className="num">Revenue</th>}
              </tr>
            </thead>
            <tbody>
              {wins.map((x) => (
                <tr key={x.bookingId}>
                  <td><a href={`/clients/${x.clientId}#texts`}>{fullName({ first_name: x.firstName, last_name: x.lastName })}</a></td>
                  <td className="small">{TRIGGER_LABELS[x.trigger]}<div className="muted">{dateTime(x.chatAt, tz)}</div></td>
                  <td className="small">{timeToBook(x.chatAt, x.bookedAt)} later</td>
                  <td className="small">{dateOnly(x.startsAt, tz)}{x.service ? `, ${x.service}` : ''}
                    <div className="muted">{x.status === 'completed' ? 'came in' : 'coming up'}</div></td>
                  <td className="num">{x.visits}</td>
                  <td>{x.boughtPack ? <span className="badge">Bought a pack</span> : ''}</td>
                  {showRevenue && <td className="num">{x.revenueCents > 0 ? money(x.revenueCents) : '—'}
                    {x.revenueCents > 0 && <div className="small muted">{x.paidCents >= x.valueCents ? 'card payments' : 'at Fresha prices'}</div>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h3>How this is counted</h3>
        <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
          <li>A text-back chat is the instant text to a website enquiry or a missed call. Only people with no booking before that text count.</li>
          <li>It is won when their first booking was made within {WON_WITHIN_DAYS} days of the text. We match them by their client record, or any record with the same mobile or email, so a separate Fresha record still counts.</li>
          <li>“Booked” uses when the booking was made: the Fresha online-booking email, or the created date in the appointments export.</li>
          <li>Revenue is what they have spent since: card payments matched to them, or the price of completed sessions and packs where that is higher (cash, or payments not imported yet). Cancelled bookings don’t count.</li>
        </ul>
      </div>
    </>
  );
}
