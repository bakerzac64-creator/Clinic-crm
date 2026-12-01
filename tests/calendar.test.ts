import { describe, expect, it } from 'vitest';
import { freeSlots } from '@/lib/followup';
import { dayKeyOf, dayOf, gridHours, layoutDay, minuteOfDay, weekOf } from '@/lib/calendar';

describe('calendar weeks', () => {
  it('runs Monday to Sunday in the clinic’s timezone', () => {
    // Tue 1 Dec 2026, 8 am Brisbane
    const w = weekOf('Australia/Brisbane', null, new Date('2026-11-30T22:00:00Z'));
    expect(w.key).toBe('2026-11-30');
    expect(w.days.map((d) => d.key)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
    expect(w.start.toISOString()).toBe('2026-11-29T14:00:00.000Z'); // midnight Monday, UTC+10
    expect(w.end.toISOString()).toBe('2026-12-06T14:00:00.000Z');
    expect([w.prev, w.next, w.thisWeek]).toEqual(['2026-11-23', '2026-12-07', '2026-11-30']);
  });

  it('a Sunday belongs to the week before, and any date picks its week', () => {
    expect(weekOf('Australia/Brisbane', null, new Date('2026-12-06T05:00:00Z')).key).toBe('2026-11-30');
    expect(weekOf('Australia/Brisbane', '2026-12-10').key).toBe('2026-12-07');
    expect(weekOf('Australia/Brisbane', 'junk', new Date('2026-11-30T22:00:00Z')).key).toBe('2026-11-30');
  });

  it('handles daylight saving (Sydney starts it on 4 Oct 2026)', () => {
    const w = weekOf('Australia/Sydney', '2026-10-01');
    expect(w.days[0].start.toISOString()).toBe('2026-09-27T14:00:00.000Z'); // Mon 28 Sep, UTC+10
    expect(w.end.toISOString()).toBe('2026-10-04T13:00:00.000Z'); // Mon 5 Oct, UTC+11
    expect(dayKeyOf(new Date('2026-10-04T13:30:00Z'), 'Australia/Sydney')).toBe('2026-10-05');
  });
});

describe('calendar days and the time grid', () => {
  it('picks a day with the days either side, across a month end', () => {
    const v = dayOf('Australia/Brisbane', '2026-11-30', new Date('2026-11-30T22:00:00Z'));
    expect([v.prev, v.day.key, v.next, v.today]).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-01']);
    expect(v.day.start.toISOString()).toBe('2026-11-29T14:00:00.000Z');
    expect(dayOf('Australia/Brisbane', 'junk', new Date('2026-11-30T22:00:00Z')).day.key).toBe('2026-12-01');
  });

  it('uses wall-clock minutes, so a daylight-saving day still lines up', () => {
    expect(minuteOfDay(new Date('2026-10-04T23:30:00Z'), 'Australia/Sydney')).toBe(10 * 60 + 30); // 10:30 am AEDT
    expect(minuteOfDay(new Date('2026-12-01T00:15:00Z'), 'Australia/Brisbane')).toBe(10 * 60 + 15);
  });

  it('puts overlapping appointments side by side and the rest full width', () => {
    const appts = [
      { id: 'a', s: 540, e: 600 }, // 9–10, chamber 1
      { id: 'b', s: 540, e: 600 }, // 9–10, chamber 2
      { id: 'c', s: 570, e: 630 }, // 9:30–10:30, chamber 3
      { id: 'd', s: 600, e: 660 }, // 10–11: chamber 1 is free again
      { id: 'e', s: 720, e: 780 }, // 12–1, on its own
    ];
    const placed = Object.fromEntries(layoutDay(appts, (a) => a.s, (a) => a.e).map((p) => [p.item.id, p]));
    expect([placed.a.lane, placed.b.lane, placed.c.lane, placed.d.lane]).toEqual([0, 1, 2, 0]);
    expect(placed.a.lanes).toBe(3);
    expect(placed.d.lanes).toBe(3);
    expect(placed.e).toMatchObject({ lane: 0, lanes: 1, top: 720, height: 60 });
  });

  it('shows 7 am to 7 pm, stretched for earlier or later bookings', () => {
    expect(gridHours([])).toEqual({ from: 7, to: 19 });
    expect(gridHours([{ start: 6 * 60 + 30, end: 7 * 60 + 30 }, { start: 19 * 60, end: 20 * 60 + 15 }])).toEqual({ from: 6, to: 21 });
  });
});

describe('empty slots for the follow-up card', () => {
  const OPEN = { tue: [['08:00', '12:00']] as [string, string][], wed: [['08:00', '10:00']] as [string, string][] };
  it('counts free chamber-hours from now on, on the hour', () => {
    const now = new Date('2026-11-30T23:30:00Z'); // Tue 1 Dec, 9:30 am Brisbane
    const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h - 10));
    const days = freeSlots('Australia/Brisbane', OPEN, ['c1', 'c2'], [
      { resource_id: 'c1', starts_at: at(10), ends_at: new Date(at(10).getTime() + 50 * 60e3) }, // 10–10:50 in chamber 1
      { resource_id: 'c2', starts_at: at(11), ends_at: at(12) },
      { resource_id: 'c1', starts_at: at(11), ends_at: at(12) },
    ], 2, now);
    expect(days.map((d) => d.key)).toEqual(['2026-12-01', '2026-12-02']);
    // 8 and 9 am have passed; 10 am has one chamber free; 11 am is full.
    expect(days[0].slots.map((s) => [s.at.toISOString(), s.free])).toEqual([['2026-12-01T00:00:00.000Z', 1]]);
    expect(days[0].freeHours).toBe(1);
    expect(days[1].freeHours).toBe(4); // Wed 8–10, both chambers
  });
});
