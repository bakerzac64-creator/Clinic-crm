import { TRIGGER_LABELS, TRIGGER_PLURALS, WON_WITHIN_DAYS, timeToBook, type Win, type WonSummary } from '@/lib/bookings-won';
import { dateOnly, fullName, money, pct } from '@/lib/format';

/** Dashboard box: how many new clients the AI text-back booked in the last 30 days. */
export function BookingsWonCard({ summary: w, latest, tz, showRevenue, switchedOn }: {
  summary: WonSummary; latest: Win[]; tz: string; showRevenue: boolean; switchedOn: boolean;
}) {
  if (w.chats === 0) {
    return (
      <div className="card" id="bookings-won">
        <h3>Bookings won by AI text-back</h3>
        <p className="small muted" style={{ margin: 0 }}>
          {switchedOn
            ? 'No new people texted in the last 30 days yet. Each one who books within 14 days of their first text shows here.'
            : <>Switch on the instant reply to enquiries and missed-call texts on the <a href="/text-back">AI text-back</a> page. Every new person who books within {WON_WITHIN_DAYS} days of their first text shows here.</>}
        </p>
      </div>
    );
  }
  const split = (['enquiry', 'missed_call'] as const).filter((t) => w.byTrigger[t].chats > 0);
  return (
    <div className="card" id="bookings-won">
      <div className="page-head" style={{ marginBottom: 8 }}>
        <div>
          <h3 style={{ margin: 0 }}>Bookings won by AI text-back, last 30 days</h3>
          <p className="small muted" style={{ margin: 0 }}>
            New people who booked within {WON_WITHIN_DAYS} days of the instant text, matched by mobile or email.
          </p>
        </div>
        <a className="small" href="/dashboard/bookings-won">See every booking</a>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
        <div className="kpi">
          <div className="label">Bookings won</div>
          <div className="value">{w.won}</div>
          <div className="delta">of {w.chats} new {w.chats === 1 ? 'person' : 'people'} texted ({pct(w.rate)})</div>
        </div>
        {showRevenue && (
          <div className="kpi">
            <div className="label">Revenue from them so far</div>
            <div className="value">{money(w.revenueCents)}</div>
            <div className="delta">sessions and packs since their first text</div>
          </div>
        )}
        <div className="kpi">
          <div className="label">Typical time to book</div>
          <div className="value">{w.medianHoursToBook == null ? '—' : w.medianHoursToBook < 36 ? `${Math.round(w.medianHoursToBook)} h` : `${Math.round(w.medianHoursToBook / 24)} days`}</div>
          <div className="delta">from the first text</div>
        </div>
        <div className="kpi">
          <div className="label">Still deciding</div>
          <div className="value">{w.deciding}</div>
          <div className="delta">texted in the last {WON_WITHIN_DAYS} days, not booked yet</div>
        </div>
      </div>
      <p className="small muted" style={{ marginTop: 10 }}>
        {split.map((t) => `${TRIGGER_PLURALS[t]}: ${w.byTrigger[t].won} of ${w.byTrigger[t].chats} booked`).join(' · ')}
      </p>
      {latest.length > 0 && (
        <table>
          <tbody>
            {latest.map((x) => (
              <tr key={x.bookingId}>
                <td><a href={`/clients/${x.clientId}#texts`}>{fullName({ first_name: x.firstName, last_name: x.lastName })}</a></td>
                <td className="muted small">{TRIGGER_LABELS[x.trigger]}, booked {timeToBook(x.chatAt, x.bookedAt)} later</td>
                <td className="small">{x.status === 'completed' ? 'Came in' : 'Coming'} {dateOnly(x.startsAt, tz)}</td>
                {showRevenue && <td className="num">{x.revenueCents > 0 ? money(x.revenueCents) : '—'}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
