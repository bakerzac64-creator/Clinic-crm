/**
 * The two ways of showing appointments, shared by the Calendar page and the
 * dashboard's "today" card: a list grouped by day, and a time grid (hour rows,
 * day columns, appointments as blocks at their times, a line for now).
 */
import { gridHours, layoutDay, minuteOfDay, type Day } from '@/lib/calendar';
import type { Appt } from '@/lib/calendar-data';
import { fullName } from '@/lib/format';
import { NowLine } from './NowLine';

export type CalView = 'list' | 'grid';
export type CalSpan = 'day' | 'week';

export const NOTE_PREVIEW = 90;

const fmt = (tz: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, ...o });
const timeOf = (tz: string, d: Date) => fmt(tz, { hour: 'numeric', minute: '2-digit' }).format(new Date(d));

export function parseView(v: string | undefined, fallback: CalView): CalView {
  return v === 'list' || v === 'grid' ? v : fallback;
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
      <div className="seg" role="group" aria-label="List or grid">
        <a href={href('list', span)} aria-current={view === 'list' ? 'true' : undefined}>List</a>
        <a href={href('grid', span)} aria-current={view === 'grid' ? 'true' : undefined}>Grid</a>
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

function ApptDetails({ a, tz }: { a: Appt; tz: string }) {
  return (
    <div className={`cal-appt${a.status === 'completed' ? ' done' : ''}`}>
      <div className="cal-time">{timeOf(tz, a.starts_at)}–{timeOf(tz, a.ends_at)}</div>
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
  );
}

/** Appointments grouped by day, with contact details and notes. */
export function CalList({ days, byDay, tz, todayKey, single }: { days: Day[]; byDay: Map<string, Appt[]>; tz: string; todayKey: string; single?: boolean }) {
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
              {items.map((a) => <ApptDetails key={a.id} a={a} tz={tz} />)}
            </section>
          );
        })}
      </div>
    </>
  );
}

/** Outlook-style time grid. */
export function CalGrid({ days, byDay, tz, todayKey, hourPx = 48, now = new Date() }: {
  days: Day[]; byDay: Map<string, Appt[]>; tz: string; todayKey: string; hourPx?: number; now?: Date;
}) {
  const mins = (a: Appt) => {
    const start = minuteOfDay(new Date(a.starts_at), tz);
    const len = Math.max(0, (new Date(a.ends_at).getTime() - new Date(a.starts_at).getTime()) / 60000);
    return { start, end: Math.min(24 * 60, start + len) };
  };
  const all = [...byDay.values()].flat();
  const { from, to } = gridHours(all.map(mins));
  const hours = Array.from({ length: to - from }, (_, i) => from + i);
  const hourLabel = (h: number) => (h === 0 || h === 24 ? '12 am' : h < 12 ? `${h} am` : h === 12 ? '12 pm' : `${h - 12} pm`);
  const px = (m: number) => ((m - from * 60) / 60) * hourPx;

  return (
    <div className="cg-scroll">
      <div className="cg" style={{ gridTemplateColumns: `52px repeat(${days.length}, minmax(${days.length > 1 ? 118 : 200}px, 1fr))` }}>
        <div className="cg-corner" />
        {days.map((d) => (
          <div key={d.key} className={`cg-dayhead${d.key === todayKey ? ' today' : ''}`}>
            <span className="small muted">{fmt(tz, { weekday: 'short' }).format(d.start)}</span>{' '}
            <strong>{fmt(tz, { day: 'numeric' }).format(d.start)}</strong>{' '}
            <span className="small muted">({byDay.get(d.key)?.length ?? 0})</span>
          </div>
        ))}
        <div className="cg-axis" style={{ height: hours.length * hourPx }}>
          {hours.map((h, i) => <div key={h} className="cg-hour small muted" style={{ top: i * hourPx }}>{hourLabel(h)}</div>)}
        </div>
        {days.map((d) => (
          <div key={d.key} className={`cg-col${d.key === todayKey ? ' today' : ''}`}
               style={{ height: hours.length * hourPx, backgroundSize: `100% ${hourPx}px` }}>
            {layoutDay(byDay.get(d.key) ?? [], (a) => mins(a).start, (a) => mins(a).end).map(({ item: a, top, height, lane, lanes }) => (
              <a key={a.id} href={`/clients/${a.client_id}`}
                 className={`cg-appt${a.status === 'completed' ? ' done' : ''}${a.visit_no === 1 ? ' first' : ''}`}
                 style={{ top: px(top), height: Math.max(18, (height / 60) * hourPx - 2), left: `calc(${(lane / lanes) * 100}% + 2px)`, width: `calc(${100 / lanes}% - 4px)` }}
                 title={[`${timeOf(tz, a.starts_at)}–${timeOf(tz, a.ends_at)}`, fullName(a), a.service ?? 'Session', a.resource, a.visit_no === 1 ? 'First visit' : null, a.interest ? `Asked about ${a.interest}` : null].filter(Boolean).join(' · ')}>
                {days.length > 1 ? (
                  // Week columns are narrow: short name, then time and chamber.
                  <>
                    <strong className="cg-line">{a.first_name}{a.last_name ? ` ${a.last_name[0]}.` : ''}</strong>
                    <span className="cg-s">{timeOf(tz, a.starts_at)}{a.resource ? ` · ${a.resource}` : ''}</span>
                  </>
                ) : (
                  // Name first, like a calendar subject line; the block's position already shows the time.
                  <>
                    <strong className="cg-line">{fullName(a)}{a.visit_no === 1 ? ' · First visit' : ''}</strong>
                    <span className="cg-s">{timeOf(tz, a.starts_at)} · {a.service ?? 'Session'}{a.resource ? ` · ${a.resource}` : ''}</span>
                  </>
                )}
              </a>
            ))}
            {d.key === todayKey && <NowLine tz={tz} fromHour={from} toHour={to} hourPx={hourPx} initial={minuteOfDay(now, tz)} />}
          </div>
        ))}
      </div>
    </div>
  );
}
