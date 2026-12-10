/** The Ask chat carries over between pages via the tab's sessionStorage. */
import { describe, expect, it } from 'vitest';
import { EMPTY_CHAT, forgetOthers, MAX_SAVED_TURNS, parseSaved, serialise, storageKey, unansweredQuestion } from '@/lib/assistant/saved-chat';

function memStore(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    get length() { return m.size; },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
    keys: () => [...m.keys()],
  };
}

describe('saved Ask chat', () => {
  it('round-trips an open conversation', () => {
    const chat = { open: true, minimised: false, turns: [{ role: 'user' as const, text: 'How do I add a client?' }, { role: 'assistant' as const, text: 'Go to **Clients**.' }] };
    expect(parseSaved(serialise(chat))).toEqual(chat);
  });

  it('ignores junk and bad turns', () => {
    expect(parseSaved('not json')).toEqual(EMPTY_CHAT);
    expect(parseSaved(null)).toEqual(EMPTY_CHAT);
    expect(parseSaved(JSON.stringify({ open: 'yes', turns: [{ role: 'system', text: 'x' }, { role: 'user', text: 5 }, { role: 'assistant', text: 'ok', error: 1 }] })))
      .toEqual({ open: false, minimised: false, turns: [{ role: 'assistant', text: 'ok' }] });
  });

  it('keeps only the latest turns', () => {
    const turns = Array.from({ length: MAX_SAVED_TURNS + 10 }, (_, i) => ({ role: 'user' as const, text: String(i) }));
    const back = parseSaved(serialise({ open: true, minimised: true, turns }));
    expect(back.turns).toHaveLength(MAX_SAVED_TURNS);
    expect(back.turns[0].text).toBe('10');
    expect(back.minimised).toBe(true);
  });

  it('spots a question left without an answer', () => {
    expect(unansweredQuestion([{ role: 'user', text: 'a' }])).toBe('a');
    expect(unansweredQuestion([{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }])).toBeNull();
    expect(unansweredQuestion([])).toBeNull();
  });

  it("wipes other people's saved chats but keeps this person's and unrelated keys", () => {
    const mine = storageKey('clinic1', 'userA');
    const s = memStore({ [mine]: '{}', [storageKey('clinic1', 'userB')]: '{}', [storageKey('clinic2', 'userA')]: '{}', other: 'x' });
    forgetOthers(s, mine);
    expect(s.keys().sort()).toEqual([mine, 'other'].sort());
  });
});
