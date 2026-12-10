/**
 * Keeps the "Ask" conversation while staff move between CRM pages. The
 * sidebar uses plain links (full page loads), so the chat is saved in the
 * browser tab's sessionStorage: it survives page changes and refreshes, and
 * is gone when the tab closes or the person clicks Close. Saved per clinic
 * and per person; anyone else's saved chat in the same tab is wiped on load.
 */

export type SavedTurn = { role: 'user' | 'assistant'; text: string; error?: boolean };
export type SavedChat = { open: boolean; minimised: boolean; turns: SavedTurn[] };

export const PREFIX = 'crm-assistant:';
/** Keep the saved chat small; older turns drop off the top. */
export const MAX_SAVED_TURNS = 40;
const MAX_TEXT = 8000;

export const EMPTY_CHAT: SavedChat = { open: false, minimised: false, turns: [] };

export function storageKey(clinicId: string, userId: string): string {
  return `${PREFIX}${clinicId}:${userId}`;
}

/** Reads a saved chat, ignoring anything malformed. */
export function parseSaved(raw: string | null | undefined): SavedChat {
  if (!raw) return EMPTY_CHAT;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return EMPTY_CHAT; }
  if (!v || typeof v !== 'object') return EMPTY_CHAT;
  const o = v as Record<string, unknown>;
  const turns: SavedTurn[] = Array.isArray(o.turns)
    ? o.turns.flatMap((t): SavedTurn[] => {
        if (!t || typeof t !== 'object') return [];
        const { role, text, error } = t as Record<string, unknown>;
        if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') return [];
        return [{ role, text: text.slice(0, MAX_TEXT), ...(error === true ? { error: true } : {}) }];
      })
    : [];
  return { open: o.open === true, minimised: o.minimised === true, turns: turns.slice(-MAX_SAVED_TURNS) };
}

export function serialise(chat: SavedChat): string {
  return JSON.stringify({ ...chat, turns: chat.turns.slice(-MAX_SAVED_TURNS) });
}

/**
 * A question still waiting for its answer when the page changed: the last
 * turn is the person's own. Returns its text so the panel can ask it again.
 */
export function unansweredQuestion(turns: SavedTurn[]): string | null {
  const last = turns[turns.length - 1];
  return last?.role === 'user' ? last.text : null;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

/** Removes saved chats that belong to another person or clinic. */
export function forgetOthers(store: Store, keep: string): void {
  const stale: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && k.startsWith(PREFIX) && k !== keep) stale.push(k);
  }
  stale.forEach((k) => store.removeItem(k));
}
