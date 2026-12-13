/**
 * The three ways of showing the diary, shared by the Calendar page and the
 * dashboard's "today" card: a list grouped by day, a time grid (hour rows,
 * appointments as blocks at their times, a line for now; one column per
 * chamber on a single day, one per day across a week) and a free-slots list
 * for staff ringing clients to fill gaps. Each chamber has its own colour.
 */
import { gridHours, layoutDay, minuteOfDay, type Day } from '@/lib/calendar';
import {
  clock, closedRanges, colourClass, duration, freeFrom, freeMinutes, isSpace, planDay, type Chamber, type Span,
} from '@/lib/chambers';
import { terms as termsFor, type Terms } from '@/lib/terms';
import type { Appt } from '@/lib/calendar-data';
import { fullName } from '@/lib/format';
import { NowLine } from './NowLine';

export type CalView = 'list' | 'grid' | 'free';
export type CalSpan = 'day' | 'week';

export const NOTE_PREVIEW = 90;

const fmt = (tz: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, ...o });
const timeOf = (tz: string, d: Date) => fmt(tz, { hour: 'numeric', minute: '2-digit' }).format(new Date(d));

export function parseView(v: string | undefined, fallback: CalView): CalView {
  return v === 'list' || v === 'grid' || v === 'free' ? v : fallback;
}
export function parseSpan(v: string | undefined, fallback: CalSpan): CalSpan {
  return v === 'day' || v === 'week' ? v : fallback;
}

/** Day/Week and List/Grid switches. `href` builds the link for a combination. */
export function CalToggles({ view, span, href }: { view: CalView; span: CalSpan; href: (v: CalView, s: CalSpan) => string }) {
  return (
    <div className="row cal-toggles">
      <div className="seg" role="group" aria-label="Day or week">
        <a href={href(view, 'day')} aria-current={span === 'day' ? 'true' : undefined}>Day</a>
        <a href={href(view, 'week')} aria-current={span === 'week' ? 'true' : undefined}>Week</a>
      </div>
      <div className="seg" role="group" aria-label="List, grid or free slots">
        <a href={href('list', span)} aria-current={view === 'list' ? 'true' : undefined}>List</a>
        <a href={href('grid', span)} aria-current={view === 'grid' ? 'true' : undefined}>Grid</a>
        <a href={href('free', span)} aria-current={view === 'free' ? 'true' : undefined}>Free slots</a>
      </div>
    </div>
  );
}

export function groupByDay(days: Day[], appts: Appt[]): Map<string, Appt[]> {
  const byDay = new Map<string, Appt[]>(days.map((d) => [d.key, []]));
  for (const a of appts) {
    const z = new Date(a.starts_at);
    const key = days.find((d) => z >= d.start && z < d.end)?.key;
    if (key) byDay.get(key)!.push(a);
  }
  return byDay;
}

const chamberOf = (chambers: Chamber[], a: Appt) => chambers.find((c) => c.id === a.resource_id);

/** A small coloured dot for a chamber. */
export function ChamberDot({ c }: { c: Chamber | undefined }) {
  return <span className={`ch-dot ${colourClass(c)}`} aria-hidden="true" />;
}

/** Which colour is which chamber. */
export function ChamberKey({ chambers, terms = termsFor('room') }: { chambers: Chamber[]; terms?: Terms }) {
  if (!chambers.length) return null;
  return (
    <div className="ch-key small muted" aria-label={`${terms.Space} colours`}>
      {chambers.map((c) => <span key={c.id}><ChamberDot c={c} /> {c.name}</span>)}
      {chambers.some(isSpace) && <span><span className="ch-free-swatch" aria-hidden="true" /> Free</span>}
    </div>
  );
}

function ApptDetails({ a, tz, chamber }: { a: Appt; tz: string; chamber?: Chamber }) {
  return (
    <div className={`cal-appt ${colourClass(chamber)}${a.status === 'completed' ? ' done' : ''}`}>
      <div className="cal-time">{timeOf(tz, a.starts_at)}–{timeOf(tz, a.ends_at)}</div>
      <div>
        <div>
          <a href={`/clients/${a.client_id}`}><strong>{fullName(a)}</strong></a>{' '}
          {a.visit_no === 1 && <span className="badge">First visit</span>}{' '}
          {a.status === 'completed' && <span className="badge grey">Done</span>}
        </div>
        <div className="small muted">
          {a.resource && <><ChamberDot c={chamber} /> {a.resource} · </>}{a.service ?? 'Session'}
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
  );
}

/** Appointments grouped by day, with contact details and notes. */
export function CalList({ days, byDay, tz, todayKey, single, chambers = [] }: {
  days: Day[]; byDay: Map<string, Appt[]>; tz: string; todayKey: string; single?: boolean; chambers?: Chamber[];
}) {
  return (
    <>
      {!single && (
        <nav className="cal-jump small" aria-label="Jump to a day">
          {days.map((d) => (
            <a key={d.key} href={`#day-${d.key}`} className={d.key === todayKey ? 'today' : ''}>
              {fmt(tz, { weekday: 'short', day: 'numeric' }).format(d.start)} ({byDay.get(d.key)?.length ?? 0})
            </a>
          ))}
        </nav>
      )}
      <div className={`cal-week${single ? ' single' : ''}`}>
        {days.map((d) => {
          const items = byDay.get(d.key) ?? [];
          return (
            <section key={d.key} id={`day-${d.key}`} className={`cal-day${d.key === todayKey ? ' today' : ''}`}>
              <h2>{fmt(tz, { weekday: 'short', day: 'numeric', month: 'short' }).format(d.start)} <span className="badge grey">{items.length}</span></h2>
              {items.length === 0 && <p className="small muted">No appointments.</p>}
              {items.map((a) => <ApptDetails key={a.id} a={a} tz={tz} chamber={chamberOf(chambers, a)} />)}
            </section>
          );
        })}
      </div>
    </>
  );
}

type Col = {
  key: string; day: Day; items: Appt[]; chamber?: Chamber; label?: string;
  open: Span[] | null; free: Span[]; freeTotal: number; closed?: boolean;
};

/**
 * Outlook-style time grid. On a single day with chambers known, each chamber
 * gets its own column with its free gaps marked and closed hours shaded; across
 * a week, columns are days and each block takes its chamber's colour.
 */
export function CalGrid({ days, byDay, tz, todayKey, chambers = [], minLen = 30, hourPx = 48, now = new Date(), terms = termsFor('room') }: {
  days: Day[]; byDay: Map<string, Appt[]>; tz: string; todayKey: string; chambers?: Chamber[]; minLen?: number; hourPx?: number; now?: Date; terms?: Terms;
}) {
  const mins = (a: Appt) => {
    const start = minuteOfDay(new Date(a.starts_at), tz);
    const len = Math.max(0, (new Date(a.ends_at).getTime() - new Date(a.starts_at).getTime()) / 60000);
    return { start, end: Math.min(24 * 60, start + len) };
  };
  const nowMin = minuteOfDay(now, tz);
  const split = days.length === 1 && chambers.length > 0;

  let cols: Col[];
  if (split) {
    const day = days[0];
    const { rows, other } = planDay(day, chambers, byDay.get(day.key) ?? [], tz, freeFrom(day.key, todayKey, nowMin), minLen);
    cols = rows
      .filter((r) => isSpace(r.chamber) || r.appts.length > 0) // a practitioner column only when they have bookings
      .map((r) => ({ key: r.chamber.id, day, items: r.appts, chamber: r.chamber, open: isSpace(r.chamber) ? r.open : null, free: r.free, freeTotal: freeMinutes(r.free) }));
    if (other.length) cols.push({ key: 'other', day, items: other, label: `No ${terms.space}`, open: null, free: [], freeTotal: 0 });
  } else {
    cols = days.map((day) => {
      const rows = chambers.length ? planDay(day, chambers, byDay.get(day.key) ?? [], tz, freeFrom(day.key, todayKey, nowMin), minLen).rows : [];
      const closed = rows.length > 0 && rows.filter((r) => isSpace(r.chamber)).every((r) => !r.open.length);
      return { key: day.key, day, items: byDay.get(day.key) ?? [], open: null, free: [], freeTotal: freeMinutes(rows.flatMap((r) => r.free)), closed };
    });
  }

  const openSpans = split ? cols.flatMap((c) => c.open ?? []) : [];
  const { from, to } = gridHours([...[...byDay.values()].flat().map(mins), ...openSpans]);
  const hours = Array.from({ length: to - from }, (_, i) => from + i);
  const hourLabel = (h: number) => (h === 0 || h === 24 ? '12 am' : h < 12 ? `${h} am` : h === 12 ? '12 pm' : `${h - 12} pm`);
  const px = (m: number) => ((m - from * 60) / 60) * hourPx;
  const narrow = cols.length > 1 && !split;
  const hasSpaces = chambers.some(isSpace);
  // Free time only means something from now on, and not in a practitioner's column.
  const freeNote = (c: Col) => {
    if (!hasSpaces || (split && c.open === null) || freeFrom(c.day.key, todayKey, nowMin) >= 24 * 60) return null;
    return <span className={`cg-freenote${c.freeTotal ? '' : ' none'}`}>{c.freeTotal ? `${duration(c.freeTotal)} free` : c.closed ? 'closed' : 'no gaps'}</span>;
  };

  return (
    <>
      <ChamberKey terms={terms} chambers={split ? cols.flatMap((c) => (c.chamber ? [c.chamber] : [])) : chambers} />
      <div className="cg-scroll">
        <div className="cg" style={{ gridTemplateColumns: `52px repeat(${cols.length}, minmax(${narrow ? 118 : split ? 150 : 200}px, 1fr))` }}>
          <div className="cg-corner" />
          {cols.map((c) => (
            <div key={c.key} className={`cg-dayhead${!split && c.day.key === todayKey ? ' today' : ''}${c.chamber ? ` ${colourClass(c.chamber)} ch-head` : ''}`}>
              {split ? (
                <>
                  {c.chamber && <ChamberDot c={c.chamber} />} <strong>{c.chamber?.name ?? c.label}</strong>{' '}
                  <span className="small muted">{c.items.length} booked</span> {freeNote(c)}
                </>
              ) : (
                <>
                  <span className="small muted">{fmt(tz, { weekday: 'short' }).format(c.day.start)}</span>{' '}
                  <strong>{fmt(tz, { day: 'numeric' }).format(c.day.start)}</strong>{' '}
                  <span className="small muted">({c.items.length})</span>
                  {freeNote(c) && <div>{freeNote(c)}</div>}
                </>
              )}
            </div>
          ))}
          <div className="cg-axis" style={{ height: hours.length * hourPx }}>
            {hours.map((h, i) => <div key={h} className="cg-hour small muted" style={{ top: i * hourPx }}>{hourLabel(h)}</div>)}
          </div>
          {cols.map((c) => {
            const name = c.chamber?.name ?? c.label;
            return (
              <div key={c.key} className={`cg-col${!split && c.day.key === todayKey ? ' today' : ''}`}
                   style={{ height: hours.length * hourPx, backgroundSize: `100% ${hourPx}px` }}>
                {c.open && closedRanges(c.open, from * 60, to * 60).map((r) => (
                  <div key={`closed-${r.start}`} className="cg-closed" style={{ top: px(r.start), height: ((r.end - r.start) / 60) * hourPx }} aria-hidden="true" />
                ))}
                {c.free.map((g) => (
                  <div key={`free-${g.start}`} className={`cg-free ${colourClass(c.chamber)}`}
                       style={{ top: px(g.start) + 1, height: Math.max(16, ((g.end - g.start) / 60) * hourPx - 3) }}
                       title={`${name} free ${clock(g.start)}–${clock(g.end)} (${duration(g.end - g.start)})`}>
                    <strong>Free</strong> <span className="cg-s">{clock(g.start)}–{clock(g.end)}</span>
                  </div>
                ))}
                {layoutDay(c.items, (a) => mins(a).start, (a) => mins(a).end).map(({ item: a, top, height, lane, lanes }) => {
                  const ch = c.chamber ?? chamberOf(chambers, a);
                  return (
                    <a key={a.id} href={`/clients/${a.client_id}`}
                       className={`cg-appt ${colourClass(ch)}${a.status === 'completed' ? ' done' : ''}${a.visit_no === 1 ? ' first' : ''}`}
                       style={{ top: px(top), height: Math.max(18, (height / 60) * hourPx - 2), left: `calc(${(lane / lanes) * 100}% + 2px)`, width: `calc(${100 / lanes}% - 4px)` }}
                       title={[`${timeOf(tz, a.starts_at)}–${timeOf(tz, a.ends_at)}`, fullName(a), a.service ?? 'Session', a.resource, a.visit_no === 1 ? 'First visit' : null, a.interest ? `Asked about ${a.interest}` : null].filter(Boolean).join(' · ')}>
                      {narrow ? (
                        // Week columns are narrow: short name, then time and chamber.
                        <>
                          <strong className="cg-line">{a.first_name}{a.last_name ? ` ${a.last_name[0]}.` : ''}{a.visit_no === 1 ? ' ★' : ''}</strong>
                          <span className="cg-s">{timeOf(tz, a.starts_at)}{a.resource ? ` · ${a.resource}` : ''}</span>
                        </>
                      ) : (
                        // Name first, like a calendar subject line; the block's position already shows the time.
                        <>
                          <strong className="cg-line">{fullName(a)}{a.visit_no === 1 ? ' · First visit' : ''}</strong>
                          <span className="cg-s">{timeOf(tz, a.starts_at)} · {a.service ?? 'Session'}{a.resource && !split ? ` · ${a.resource}` : ''}</span>
                        </>
                      )}
                    </a>
                  );
                })}
                {c.day.key === todayKey && <NowLine tz={tz} fromHour={from} toHour={to} hourPx={hourPx} initial={nowMin} />}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

/**
 * Free slots, day by day and chamber by chamber: the gaps inside opening hours
 * long enough for the shortest session. For whoever is ringing clients to fill them.
 */
export function CalFree({ days, byDay, tz, todayKey, chambers, minLen = 30, now = new Date(), terms = termsFor('room') }: {
  days: Day[]; byDay: Map<string, Appt[]>; tz: string; todayKey: string; chambers: Chamber[]; minLen?: number; now?: Date; terms?: Terms;
}) {
  const spaces = chambers.filter(isSpace);
  if (!spaces.length) {
    return <p className="muted">No {terms.spaces} yet. They come in with your booking system import, and free slots show up here once they do.</p>;
  }
  const nowMin = minuteOfDay(now, tz);
  const all = days.map((day) => {
    const fromMin = freeFrom(day.key, todayKey, nowMin);
    const { rows } = planDay(day, spaces, byDay.get(day.key) ?? [], tz, fromMin, minLen);
    return { day, rows, past: fromMin >= 24 * 60, total: rows.reduce((a, r) => a + freeMinutes(r.free), 0) };
  });
  // Across a week, the days already gone are just noise.
  const plans = days.length > 1 && all.some((p) => !p.past) ? all.filter((p) => !p.past) : all;
  const skipped = all.length - plans.length;
  const total = plans.reduce((a, p) => a + p.total, 0);
  return (
    <>
      <p className="small muted">
        {total ? <><strong>{duration(total)}</strong> of free {terms.space} time {days.length > 1 ? 'this week' : 'on this day'}</> : `No free ${terms.space} time left`}
        {' '}(gaps of {duration(minLen)} or more, inside opening hours). Who to ring: <a href="/dashboard">Follow up on the dashboard</a> lists clients due back and unused packs.
        {skipped > 0 && <> Earlier days this week are past and left out.</>}
      </p>
      <div className={`cal-week${days.length === 1 ? ' single' : ''}`}>
        {plans.map(({ day, rows, past, total: dayTotal }) => (
          <section key={day.key} className={`cal-day${day.key === todayKey ? ' today' : ''}`}>
            <h2>
              {fmt(tz, { weekday: 'short', day: 'numeric', month: 'short' }).format(day.start)}
              <span className={`badge${dayTotal ? '' : ' grey'}`}>{dayTotal ? `${duration(dayTotal)} free` : past ? 'Past' : rows.every((r) => !r.open.length) ? 'Closed' : 'Full'}</span>
            </h2>
            {rows.map(({ chamber, open, free }) => (
              <div key={chamber.id} className={`free-row ${colourClass(chamber)}`}>
                <div className="free-name"><ChamberDot c={chamber} /> <strong>{chamber.name}</strong></div>
                <div className="free-slots small">
                  {!open.length ? <span className="muted">Closed</span>
                    : past ? <span className="muted">Past</span>
                      : free.length === 0 ? <span className="muted">Fully booked</span>
                        : free.map((g) => (
                          <a key={g.start} className="free-chip" href={`/calendar?view=grid&span=day&date=${day.key}`}
                             title={`${chamber.name} free ${clock(g.start)}–${clock(g.end)}: open the day`}>
                            {clock(g.start)}–{clock(g.end)} <span className="muted">{duration(g.end - g.start)}</span>
                          </a>
                        ))}
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </>
  );
}
