import { describe, expect, it } from 'vitest';
import { bookHref, parseSlot, slotKey } from '@/lib/book';

const ID = '0b6a3c1e-5d2f-4c8a-9e7b-1a2b3c4d5e6f';

describe('quick book links', () => {
  it('round-trips a chosen gap', () => {
    const s = { chamberId: ID, day: '2026-12-11', start: 540, end: 660 };
    expect(parseSlot(slotKey(s))).toEqual(s);
  });

  it('refuses anything that is not a real gap', () => {
    expect(parseSlot(undefined)).toBeNull();
    expect(parseSlot(`${ID}_2026-12-11_660_540`)).toBeNull(); // ends before it starts
    expect(parseSlot(`${ID}_2026-12-11_540_1500`)).toBeNull(); // past midnight
    expect(parseSlot(`not-a-uuid_2026-12-11_540_660`)).toBeNull();
    expect(parseSlot(`${ID}_11-12-2026_540_660`)).toBeNull();
  });

  it('keeps only the parts that are set', () => {
    expect(bookHref({})).toBe('/book');
    expect(bookHref({ client: 'c1', slot: undefined, noted: true })).toBe('/book?client=c1&noted=1');
    expect(bookHref({ q: 'Jo Smith', from: '2026-12-14' })).toBe('/book?q=Jo+Smith&from=2026-12-14');
  });
});
