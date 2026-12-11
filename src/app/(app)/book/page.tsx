import { ActionForm } from '@/components/ActionForm';
import { ChamberDot } from '@/components/CalendarViews';
import { CopyButton } from '@/components/CopyButton';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { terms as termsFor } from '@/lib/terms';
import { bookHref, loadFreeWeek, parseSlot, slotKey } from '@/lib/book';
import { clock, colourClass, duration, freeMinutes } from '@/lib/chambers';
import { zonedTimeToUtc } from '@/lib/fresha/parse-utils';
import { dateOnly, fullName } from '@/lib/format';
import { normalizeAuPhone } from '@/lib/phone';
import { HEARD_FROM } from '@/lib/sources';
import { addCheckTaskAction, quickAddClientAction } from './actions';

export const dynamic = 'force-dynamic';

type Params = { q?: string; client?: string; slot?: string; from?: string; noted?: string; add?: string };

type Caller = {
  id: string; first_name: string; last_name: string | null; phone: string | null; email: string | null;
  visits: number; last_at: Date | null; next_at: Date | null; credits_left: number;
};

/**
 * Quick book, for when the phone rings mid-task: who's calling, which chamber
 * is free, then book it in the booking system (Fresha). Opens in its own tab
 * from the Book button on every screen, so whatever you were doing stays put.
 */
export default async function BookPage({ searchParams }: { searchParams: Promise<Params> }) {
  const s = await requireClinicUser('clients.read');
  const T = termsFor(s.clinic.spaceWord);
  const tz = s.clinic.timezone;
  const p = await searchParams;
  const q = (p.q ?? '').trim().slice(0, 80);
  const canContact = s.permissions.has('clients.contact_details');
  const canAdd = s.permissions.has('clients.write');
  const slot = parseSlot(p.slot);
  // What they typed in the search box goes into the new-caller form.
  const qPhone = /^[\d\s+()-]+$/.test(q);
  const qName = !!q && !qPhone && !q.includes('@');

  const { week, caller, matches, links } = await tenantDb(s, async (db) => {
    const week = await loadFreeWeek(db, tz, p.from);
    const callerSql = `
      SELECT c.id, c.first_name, c.last_name, CASE WHEN $2 THEN c.phone END AS phone, CASE WHEN $2 THEN c.email END AS email,
             (SELECT count(*)::int FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS visits,
             (SELECT max(starts_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS last_at,
             (SELECT min(starts_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'booked' AND b.starts_at > now()) AS next_at,
             coalesce((SELECT sum(p.credits_total - p.credits_used) FROM pack_purchases p
                       WHERE p.client_id = c.id AND (p.expires_at IS NULL OR p.expires_at > now())), 0)::int AS credits_left
      FROM clients c WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL`;
    const caller = p.client && /^[0-9a-f-]{36}$/i.test(p.client)
      ? await db.one<Caller>(`${callerSql} AND c.id = $1`, [p.client, canContact])
      : null;
    let matches: Caller[] = [];
    if (!caller && q) {
      const phone = canContact ? normalizeAuPhone(q) : null;
      matches = await db.query<Caller>(
        `${callerSql} AND ((c.first_name || ' ' || coalesce(c.last_name, '')) ILIKE $1
              OR ($2 AND c.email ILIKE $1) OR ($2 AND c.phone_e164 = $3))
         ORDER BY c.last_visit_at DESC NULLS LAST, c.created_at DESC LIMIT 8`,
        [`%${q}%`, canContact, phone ?? '__none__'],
      );
    }
    const links = await db.query<{ id: string; url: string | null }>(
      `SELECT r.id, coalesce(l.booking_app_url, (SELECT booking_app_url FROM locations WHERE booking_app_url IS NOT NULL ORDER BY created_at LIMIT 1)) AS url
       FROM resources r LEFT JOIN locations l ON l.id = r.location_id`,
    );
    return { week, caller, matches, links };
  });

  const keep = { client: caller?.id, slot: p.slot, from: p.from };
  const chamber = slot ? week.chambers.find((c) => c.id === slot.chamberId) : undefined;
  const bookingUrl = slot ? links.find((l) => l.id === slot.chamberId)?.url : links.find((l) => l.url)?.url;
  const fmtDay = (key: string) => {
    const [y, m, d] = key.split('-').map(Number);
    return new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(zonedTimeToUtc(y, m, d, 12, 0, tz));
  };
  const slotAt = slot ? (() => { const [y, m, d] = slot.day.split('-').map(Number); return zonedTimeToUtc(y, m, d, Math.floor(slot.start / 60), slot.start % 60, tz); })() : null;
  const slotText = slot && chamber ? `${chamber.name}, ${fmtDay(slot.day)}, free ${clock(slot.start)}–${clock(slot.end)}` : null;
  const copyText = [
    caller && fullName(caller), caller?.phone, caller?.email, slotText,
  ].filter(Boolean).join('\n');

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Book a client</h1>
          <p className="muted small">Find the caller, pick a free {T.space}, then book it in your booking system. It shows on the calendar here once the booking comes through.</p>
        </div>
      </div>

      <div className="book-grid">
        <div className="book-side">
        {/* 1. Who's calling */}
        <section className="card">
          <h3>1. Who’s calling?</h3>
          {caller ? (
            <div className="book-caller">
              <div><a href={`/clients/${caller.id}`} target="_blank"><strong>{fullName(caller)}</strong></a></div>
              {(caller.phone || caller.email) && (
                <div className="small">
                  {caller.phone && <a href={`tel:${caller.phone.replace(/\s+/g, '')}`}>{caller.phone}</a>}
                  {caller.phone && caller.email && ' · '}
                  {caller.email}
                </div>
              )}
              <div className="small muted">
                {caller.visits ? `${caller.visits} visit${caller.visits === 1 ? '' : 's'}, last ${dateOnly(caller.last_at, tz)}` : 'New client, no visits yet'}
                {caller.credits_left > 0 && <> · <span className="badge">{caller.credits_left} pack session{caller.credits_left === 1 ? '' : 's'} left</span></>}
              </div>
              {caller.next_at && <div className="notice warn small">Already booked: {new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(caller.next_at))}</div>}
              <a className="small" href={bookHref({ slot: p.slot, from: p.from })}>Someone else</a>
            </div>
          ) : (
            <>
              <form method="get" action="/book" className="row">
                {p.slot && <input type="hidden" name="slot" value={p.slot} />}
                {p.from && <input type="hidden" name="from" value={p.from} />}
                <input name="q" defaultValue={q} placeholder={canContact ? 'Name, mobile or email' : 'Name'} autoFocus aria-label="Search clients" style={{ flex: 1 }} />
                <button type="submit">Find</button>
              </form>
              {q && (
                <div className="book-matches">
                  {matches.length === 0 && <p className="small muted">No one on file matches “{q}”.</p>}
                  {matches.map((m) => (
                    <a key={m.id} className="book-match" href={bookHref({ ...keep, client: m.id })}>
                      <strong>{fullName(m)}</strong>
                      <span className="small muted">{m.phone ?? ''}{m.visits ? ` · ${m.visits} visits` : ' · no visits yet'}{m.credits_left ? ` · ${m.credits_left} pack left` : ''}</span>
                    </a>
                  ))}
                </div>
              )}
              {canAdd && (
                <details className="book-new" open={!!q && matches.length === 0}>
                  <summary>New caller</summary>
                  <ActionForm action={quickAddClientAction} submitLabel="Add and continue" pendingLabel="Adding…">
                    {p.slot && <input type="hidden" name="slot" value={p.slot} />}
                    {p.from && <input type="hidden" name="from" value={p.from} />}
                    <div className="grid" style={{ gap: 10, gridTemplateColumns: '1fr 1fr' }}>
                      <div className="field"><label>First name</label><input name="first_name" required defaultValue={qName ? q.split(' ')[0] : ''} /></div>
                      <div className="field"><label>Last name</label><input name="last_name" defaultValue={qName ? q.split(' ').slice(1).join(' ') : ''} /></div>
                      <div className="field"><label>Mobile</label><input name="phone" type="tel" placeholder="04xx xxx xxx" defaultValue={qPhone ? q : ''} /></div>
                      <div className="field"><label>Email</label><input name="email" type="email" defaultValue={q.includes('@') ? q : ''} /></div>
                      <div className="field">
                        <label>How did they hear about us?</label>
                        <select name="source" defaultValue="">
                          <option value="">Not asked yet</option>
                          {HEARD_FROM.map((o) => <option key={o}>{o}</option>)}
                        </select>
                      </div>
                    </div>
                  </ActionForm>
                </details>
              )}
            </>
          )}
        </section>

          {/* 3. Book it */}
          <section className={`card book-go${caller && slot ? ' ready' : ''}`}>
            <h3>3. Book it in your booking system</h3>
            {!caller || !slot ? (
              <p className="muted small">{!caller && !slot ? `Choose the caller and a free ${T.space} above.` : !caller ? 'Now choose who’s calling.' : `Now pick a free ${T.space}.`}</p>
            ) : (
              <>
                <p>
                  <strong>{fullName(caller)}</strong> · <span className={colourClass(chamber)}><ChamberDot c={chamber} /></span> {slotText ?? `that ${T.space} is no longer listed`}
                </p>
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  {bookingUrl
                    ? <a className="btn" href={bookingUrl} target="_blank" rel="noopener noreferrer">Open {/fresha\.com/i.test(bookingUrl) ? 'Fresha' : 'booking system'} ↗</a>
                    : <span className="small muted">Add your booking system link in <a href="/settings#parking">Settings</a> to open it from here.</span>}
                  <CopyButton text={copyText} label="Copy details" />
                </div>
                <p className="small muted">Make the booking there: it stays your one diary, so online bookings can’t double up. It appears on this calendar when the booking email or your next import comes in.</p>
                {s.permissions.has('tasks.write') && (p.noted
                  ? <p className="notice ok small">Reminder added: we’ll prompt you to check it came through.</p>
                  : (
                    <form action={addCheckTaskAction}>
                      <input type="hidden" name="client" value={caller.id} />
                      <input type="hidden" name="slot" value={p.slot} />
                      {p.from && <input type="hidden" name="from" value={p.from} />}
                      <input type="hidden" name="at" value={slotAt?.toISOString() ?? ''} />
                      <input type="hidden" name="what" value={slotText ?? ''} />
                      <button type="submit" className="secondary small">Booked it: remind me to check it came through</button>
                    </form>
                  ))}
              </>
            )}
          </section>
        </div>

        {/* 2. Which chamber */}
        <section className="card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>2. Pick a free {T.space}</h3>
            <div className="row small">
              {week.prev && <a href={bookHref({ ...keep, from: week.prev === week.today ? undefined : week.prev })}>← Earlier</a>}
              <a href={bookHref({ ...keep, from: week.next })}>Later →</a>
            </div>
          </div>
          <p className="small muted">Gaps of {duration(week.minLen)} or more inside opening hours, from now on.</p>
          {week.chambers.length === 0 && <p className="muted">No {T.spaces} yet. They come in with your booking system import.</p>}
          {week.days.filter((d) => !d.past).map(({ day, rows }) => {
            const total = rows.reduce((a, r) => a + freeMinutes(r.free), 0);
            return (
              <div key={day.key} className="book-day">
                <div className="book-dayhead"><strong>{fmtDay(day.key)}</strong> <span className="small muted">{total ? `${duration(total)} free` : rows.every((r) => !r.open.length) ? 'closed' : 'full'}</span></div>
                {total > 0 && rows.filter((r) => r.free.length).map((r) => (
                  <div key={r.chamber.id} className={`free-row ${colourClass(r.chamber)}`}>
                    <div className="free-name"><ChamberDot c={r.chamber} /> {r.chamber.name}</div>
                    <div className="free-slots small">
                      {r.free.map((g) => {
                        const key = slotKey({ chamberId: r.chamber.id, day: day.key, start: g.start, end: g.end });
                        return (
                          <a key={g.start} href={bookHref({ ...keep, slot: key })} className={`free-chip${p.slot === key ? ' picked' : ''}`}
                             aria-current={p.slot === key ? 'true' : undefined}>
                            {clock(g.start)}–{clock(g.end)} <span className="muted">{duration(g.end - g.start)}</span>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </section>
      </div>

    </>
  );
}
