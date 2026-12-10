import { describe, expect, it } from 'vitest';
import { dayOf } from '@/lib/calendar';
import { clock, closedRanges, duration, freeFrom, freeGaps, openRanges, orderChambers, planDay } from '@/lib/chambers';

const H = (h: number, m = 0) => h * 60 + m;
const HOURS = { mon: [['08:00', '18:00']], sat: [['08:00', '13:00']] } as Record<string, [string, string][]>;

describe('chamber colours and order', () => {
  it('puts chambers and rooms before practitioners, in natural name order, and colours them in that order', () => {
    const c = orderChambers([
      { id: 'm', name: 'Matt', kind: 'practitioner', open: {} },
      { id: '10', name: 'Chamber 10', kind: 'chamber', open: {} },
      { id: '2', name: 'Chamber 2', kind: 'chamber', open: {} },
      { id: 'r', name: 'Cryo room', kind: 'room', open: {} },
    ]);
    expect(c.map((x) => [x.id, x.colour])).toEqual([['2', 0], ['10', 1], ['r', 2], ['m', 3]]);
  });
});

describe('free chamber time', () => {
  it('reads the opening hours for the day of the week', () => {
    expect(openRanges(HOURS, { y: 2026, m: 12, d: 7 })).toEqual([{ start: H(8), end: H(18) }]); // Monday
    expect(openRanges(HOURS, { y: 2026, m: 12, d: 12 })).toEqual([{ start: H(8), end: H(13) }]); // Saturday
    expect(openRanges(HOURS, { y: 2026, m: 12, d: 13 })).toEqual([]); // Sunday, closed
    expect(openRanges(null, { y: 2026, m: 12, d: 7 })).toEqual([]);
  });

  it('finds the gaps between bookings inside opening hours, skipping ones too short to book', () => {
    const open = [{ start: H(8), end: H(18) }];
    const busy = [
      { start: H(9), end: H(9, 50) }, { start: H(10), end: H(10, 30) }, // 10 min gap: too short
      { start: H(13), end: H(14) }, { start: H(13, 30), end: H(14, 30) }, // overlapping
      { start: H(17, 45), end: H(18, 30) }, // runs past closing
    ];
    expect(freeGaps(open, busy, 30)).toEqual([
      { start: H(8), end: H(9) }, { start: H(10, 30), end: H(13) }, { start: H(14, 30), end: H(17, 45) },
    ]);
    expect(freeGaps(open, [], 30, H(16, 15))).toEqual([{ start: H(16, 15), end: H(18) }]);
    expect(freeGaps([], busy, 30)).toEqual([]);
  });

  it('shades what is closed and only offers future time', () => {
    expect(closedRanges([{ start: H(8), end: H(12) }, { start: H(13), end: H(18) }], H(7), H(19)))
      .toEqual([{ start: H(7), end: H(8) }, { start: H(12), end: H(13) }, { start: H(18), end: H(19) }]);
    expect(freeFrom('2026-12-09', '2026-12-10', H(9))).toBe(24 * 60);
    expect(freeFrom('2026-12-10', '2026-12-10', H(9, 5))).toBe(H(9, 15));
    expect(freeFrom('2026-12-11', '2026-12-10', H(9))).toBe(0);
  });

  it('splits a day by chamber, with free gaps for chambers but not practitioners', () => {
    const tz = 'Australia/Brisbane';
    const { day } = dayOf(tz, '2026-12-07'); // Monday
    const chambers = orderChambers([
      { id: 'c1', name: 'Chamber 1', kind: 'chamber', open: HOURS },
      { id: 'c2', name: 'Chamber 2', kind: 'chamber', open: HOURS },
      { id: 'm', name: 'Matt', kind: 'practitioner', open: HOURS },
    ]);
    const at = (h: number, len: number, resource_id: string | null) => {
      const s = new Date(Date.UTC(2026, 11, 7, h - 10)); // Brisbane is UTC+10
      return { resource_id, starts_at: s, ends_at: new Date(s.getTime() + len * 60000) };
    };
    const appts = [at(9, 60, 'c1'), at(12, 60, 'c1'), at(10, 30, 'm'), at(11, 60, null)];
    const { rows, other } = planDay(day, chambers, appts, tz, 0, 30);
    expect(rows.map((r) => [r.chamber.id, r.appts.length])).toEqual([['c1', 2], ['c2', 0], ['m', 1]]);
    expect(rows[0].free).toEqual([{ start: H(8), end: H(9) }, { start: H(10), end: H(12) }, { start: H(13), end: H(18) }]);
    expect(rows[1].free).toEqual([{ start: H(8), end: H(18) }]);
    expect(rows[2].free).toEqual([]);
    expect(other).toHaveLength(1);
  });

  it('formats times and lengths plainly', () => {
    expect([clock(H(9)), clock(H(9, 30)), clock(H(12)), clock(H(13, 5)), clock(0)]).toEqual(['9am', '9:30am', '12pm', '1:05pm', '12am']);
    expect([duration(45), duration(60), duration(90)]).toEqual(['45m', '1h', '1h 30m']);
  });
});
