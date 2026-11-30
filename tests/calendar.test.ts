import { describe, expect, it } from 'vitest';
import { dayKeyOf, weekOf } from '@/lib/calendar';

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
