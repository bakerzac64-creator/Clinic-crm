import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dayKeyOf, weekOf } from '@/lib/calendar';
import { fullName } from '@/lib/format';

export const dynamic = 'force-dynamic';

const NOTE_PREVIEW = 90;

type Appt = {
  id: string; starts_at: Date; ends_at: Date; status: string; service: string | null; resource: string | null;
  client_id: string; first_name: string; last_name: string | null; phone: string | null; email: string | null;
  visit_no: number; pack_left: number | null; note: string | null; interest: string | null;
};

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ week?: string }> }) {
  const s = await requireClinicUser('clients.read');
  const tz = s.clinic.timezone;
  const week = weekOf(tz, (await searchParams).week);
  const canSeeContact = s.permissions.has('clients.contact_details');

  const appts = await tenantDb(s, (db) =>
    db.query<Appt>(
      // Booked and completed only (cancelled and no-shows are left out). The note is the
      // client's latest website question, else their client notes.
      `SELECT b.id, b.starts_at, b.ends_at, b.status, sv.name AS service, r.name AS resource,
              c.id AS client_id, c.first_name, c.last_name,
              CASE WHEN $3 THEN c.phone END AS phone, CASE WHEN $3 THEN c.email END AS email,
              (SELECT count(*)::int FROM bookings e WHERE e.client_id = b.client_id AND e.status IN ('booked','completed') AND e.starts_at <= b.starts_at) AS visit_no,
              (SELECT sum(p.credits_total - p.credits_used)::int FROM pack_purchases p
                WHERE p.client_id = b.client_id AND (p.expires_at IS NULL OR p.expires_at > b.starts_at)) AS pack_left,
              coalesce(fs.payload->>'message', c.notes) AS note, fs.payload->>'interest' AS interest
       FROM bookings b
       JOIN clients c ON c.id = b.client_id AND c.deleted_at IS NULL
       LEFT JOIN services sv ON sv.id = b.service_id
       LEFT JOIN resources r ON r.id = b.resource_id
       LEFT JOIN LATERAL (SELECT payload FROM form_submissions f WHERE f.client_id = c.id ORDER BY f.created_at DESC LIMIT 1) fs ON true
       WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status IN ('booked','completed')
       ORDER BY b.starts_at`,
      [week.start, week.end, canSeeContact],
    ));

  const time = (d: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(d));
  const dayLabel = (d: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(d);
  const range = `${new Intl.DateTimeFormat('en-AU', { timeZone: tz, day: 'numeric', month: 'short' }).format(week.start)} – ${new Intl.DateTimeFormat('en-AU', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(week.end.getTime() - 1))}`;
  const todayKey = dayKeyOf(new Date(), tz);
  const byDay = new Map<string, Appt[]>(week.days.map((d) => [d.key, []]));
  for (const a of appts) byDay.get(dayKeyOf(new Date(a.starts_at), tz))?.push(a);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Calendar</h1>
          <p className="muted small">{range} · {appts.length} appointment{appts.length === 1 ? '' : 's'} · from your booking system</p>
        </div>
        <div className="row">
          <a className="btn secondary" href={`/calendar?week=${week.prev}`} aria-label="Previous week">← Prev</a>
          {week.key !== week.thisWeek && <a className="btn secondary" href="/calendar">This week</a>}
          <a className="btn secondary" href={`/calendar?week=${week.next}`} aria-label="Next week">Next →</a>
        </div>
      </div>

      <nav className="cal-jump small" aria-label="Jump to a day">
        {week.days.map((d) => (
          <a key={d.key} href={`#day-${d.key}`} className={d.key === todayKey ? 'today' : ''}>
            {new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric' }).format(d.start)} ({byDay.get(d.key)?.length ?? 0})
          </a>
        ))}
      </nav>

      <div className="cal-week">
        {week.days.map((d) => {
          const items = byDay.get(d.key) ?? [];
          return (
            <section key={d.key} id={`day-${d.key}`} className={`cal-day${d.key === todayKey ? ' today' : ''}`}>
              <h2>{dayLabel(d.start)} <span className="badge grey">{items.length}</span></h2>
              {items.length === 0 && <p className="small muted">No appointments.</p>}
              {items.map((a) => (
                <div key={a.id} className={`cal-appt${a.status === 'completed' ? ' done' : ''}`}>
                  <div className="cal-time">{time(a.starts_at)}–{time(a.ends_at)}</div>
                  <div>
                    <div>
                      <a href={`/clients/${a.client_id}`}><strong>{fullName(a)}</strong></a>{' '}
                      {a.visit_no === 1 && <span className="badge">First visit</span>}{' '}
                      {a.status === 'completed' && <span className="badge grey">Done</span>}
                    </div>
                    <div className="small muted">
                      {a.service ?? 'Session'}{a.resource ? ` · ${a.resource}` : ''}
                      {a.pack_left !== null && a.pack_left > 0 ? ` · ${a.pack_left} pack session${a.pack_left === 1 ? '' : 's'} left` : ''}
                    </div>
                    {(a.phone || a.email) && (
                      <div className="cal-contact small">
                        {a.phone && <a href={`tel:${a.phone.replace(/\s+/g, '')}`}>{a.phone}</a>}
                        {a.email && <a href={`mailto:${a.email}`}>{a.email}</a>}
                      </div>
                    )}
                    {a.interest && <div className="small">Asked about {a.interest}</div>}
                    {a.note && (a.note.length > NOTE_PREVIEW ? (
                      <details className="lead-note small">
                        <summary>
                          <span className="when-closed">“{a.note.slice(0, NOTE_PREVIEW).trimEnd()}…” <span className="muted">more</span></span>
                          <span className="when-open muted">Hide</span>
                        </summary>
                        <p>“{a.note}”</p>
                      </details>
                    ) : <div className="lead-note small">“{a.note}”</div>)}
                  </div>
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </>
  );
}
