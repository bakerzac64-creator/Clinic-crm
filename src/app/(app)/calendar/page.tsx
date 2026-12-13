import { CalFree, CalGrid, CalList, CalToggles, groupByDay, parseSpan, parseView, type CalSpan, type CalView } from '@/components/CalendarViews';
import { terms as termsFor } from '@/lib/terms';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dayKeyOf, dayOf, weekOf } from '@/lib/calendar';
import { loadAppointments, loadChambers } from '@/lib/calendar-data';

export const dynamic = 'force-dynamic';

type Params = { week?: string; date?: string; view?: string; span?: string };

export default async function CalendarPage({ searchParams }: { searchParams: Promise<Params> }) {
  const s = await requireClinicUser('clients.read');
  const tz = s.clinic.timezone;
  const q = await searchParams;
  const view = parseView(q.view, 'list');
  const span = parseSpan(q.span, 'week');
  const date = q.date ?? q.week;
  const canSeeContact = s.permissions.has('clients.contact_details');
  const todayKey = dayKeyOf(new Date(), tz);

  const week = weekOf(tz, date);
  const one = dayOf(tz, date);
  const days = span === 'day' ? [one.day] : week.days;
  const start = days[0].start;
  const end = days[days.length - 1].end;
  const [appts, { chambers, minLen }] = await tenantDb(s, async (db) => [
    await loadAppointments(db, start, end, canSeeContact),
    await loadChambers(db),
  ] as const);
  const byDay = groupByDay(days, appts);
  const T = termsFor(s.clinic.spaceWord);

  // Switching between day and week keeps you on the same dates: today if it's in this week, else its Monday.
  const anchor = span === 'week' ? (week.days.some((d) => d.key === todayKey) ? todayKey : week.key) : one.day.key;
  const href = (v: CalView, sp: CalSpan, d = anchor) => `/calendar?view=${v}&span=${sp}&date=${d}`;
  const prev = span === 'day' ? one.prev : week.prev;
  const next = span === 'day' ? one.next : week.next;
  const onNow = span === 'day' ? one.day.key === todayKey : week.key === week.thisWeek;

  const f = (o: Intl.DateTimeFormatOptions, d: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, ...o }).format(d);
  const range = span === 'day'
    ? f({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, one.day.start)
    : `${f({ day: 'numeric', month: 'short' }, week.start)} – ${f({ day: 'numeric', month: 'short', year: 'numeric' }, new Date(week.end.getTime() - 1))}`;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Calendar</h1>
          <p className="muted small">{range} · {appts.length} appointment{appts.length === 1 ? '' : 's'} · from your booking system</p>
        </div>
        <div className="row">
          <CalToggles view={view} span={span} href={(v, sp) => href(v, sp)} />
          <div className="row">
            <a className="btn secondary" href={href(view, span, prev)} aria-label={`Previous ${span}`}>← Prev</a>
            {!onNow && <a className="btn secondary" href={href(view, span, todayKey)}>{span === 'day' ? 'Today' : 'This week'}</a>}
            <a className="btn secondary" href={href(view, span, next)} aria-label={`Next ${span}`}>Next →</a>
          </div>
        </div>
      </div>

      {view === 'grid'
        ? <CalGrid days={days} byDay={byDay} tz={tz} todayKey={todayKey} chambers={chambers} minLen={minLen} terms={T} />
        : view === 'free'
          ? <CalFree days={days} byDay={byDay} tz={tz} todayKey={todayKey} chambers={chambers} minLen={minLen} terms={T} />
          : <CalList days={days} byDay={byDay} tz={tz} todayKey={todayKey} single={span === 'day'} chambers={chambers} />}
    </>
  );
}
