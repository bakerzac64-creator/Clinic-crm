/**
 * Dashboard layout: which boxes show, in what order, and how wide.
 * Pure helpers (no database) so the browser and the server share them.
 */

export type BoxSize = 'full' | 'half' | 'quarter';

export interface BoxDef {
  id: string;
  title: string;
  size: BoxSize;
  /** Sizes a person may switch this box between. The first is never narrower than the content allows. */
  sizes: BoxSize[];
}

export interface LayoutItem {
  id: string;
  size: BoxSize;
  hidden: boolean;
}

/** Every dashboard box, in the default order everyone starts with. */
export const DASHBOARD_BOXES: BoxDef[] = [
  { id: 'follow-up', title: 'Follow up', size: 'full', sizes: ['full'] },
  { id: 'today', title: 'Today / this week', size: 'full', sizes: ['full', 'half'] },
  { id: 'monthly', title: 'Month on month', size: 'full', sizes: ['full', 'half'] },
  { id: 'bookings-won', title: 'Bookings won by AI text-back', size: 'full', sizes: ['full', 'half'] },
  { id: 'kpi-utilisation', title: 'Utilisation this week', size: 'quarter', sizes: ['quarter', 'half', 'full'] },
  { id: 'kpi-sessions', title: 'Sessions booked', size: 'quarter', sizes: ['quarter', 'half', 'full'] },
  { id: 'kpi-leads', title: 'New leads', size: 'quarter', sizes: ['quarter', 'half', 'full'] },
  { id: 'kpi-revenue', title: 'Revenue (or won-back clients)', size: 'quarter', sizes: ['quarter', 'half', 'full'] },
  { id: 'kpi-takings', title: 'Card takings this week', size: 'quarter', sizes: ['quarter', 'half', 'full'] },
  { id: 'trend', title: 'Utilisation, last 9 weeks', size: 'half', sizes: ['half', 'full'] },
  { id: 'conversions', title: 'Conversions and lead sources', size: 'half', sizes: ['half', 'full'] },
  { id: 'clients', title: 'Clients', size: 'half', sizes: ['half', 'full'] },
  { id: 'packs', title: 'Packs', size: 'half', sizes: ['half', 'full'] },
  { id: 'referrals', title: 'Referrals per partner', size: 'half', sizes: ['half', 'full'] },
];

const BY_ID = new Map(DASHBOARD_BOXES.map((b) => [b.id, b]));

export function defaultLayout(): LayoutItem[] {
  return DASHBOARD_BOXES.map((b) => ({ id: b.id, size: b.size, hidden: false }));
}

/**
 * Turns whatever was saved (or sent from the browser) into a clean layout:
 * unknown boxes and duplicates are dropped, bad sizes fall back to the default,
 * and boxes added since the layout was saved appear at their default position.
 */
export function normaliseLayout(raw: unknown): LayoutItem[] {
  if (!Array.isArray(raw)) return defaultLayout();
  const seen = new Set<string>();
  const out: LayoutItem[] = [];
  for (const r of raw.slice(0, 50)) {
    if (!r || typeof r !== 'object') continue;
    const id = (r as { id?: unknown }).id;
    if (typeof id !== 'string' || seen.has(id)) continue;
    const def = BY_ID.get(id);
    if (!def) continue;
    seen.add(id);
    const size = (r as { size?: unknown }).size;
    out.push({
      id,
      size: def.sizes.includes(size as BoxSize) ? (size as BoxSize) : def.size,
      hidden: (r as { hidden?: unknown }).hidden === true,
    });
  }
  // Insert new boxes after the box that comes before them in the default order.
  DASHBOARD_BOXES.forEach((def, i) => {
    if (seen.has(def.id)) return;
    const prevId = i > 0 ? DASHBOARD_BOXES[i - 1].id : null;
    const at = prevId ? out.findIndex((x) => x.id === prevId) + 1 : 0;
    out.splice(at, 0, { id: def.id, size: def.size, hidden: false });
    seen.add(def.id);
  });
  return out;
}

export function isDefaultLayout(layout: LayoutItem[]): boolean {
  const d = defaultLayout();
  return layout.length === d.length && layout.every((x, i) => x.id === d[i].id && x.size === d[i].size && !x.hidden);
}

/** Moves the box at index `from` to index `to`. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const next = list.slice();
  const [it] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, it);
  return next;
}

export function nextSize(id: string, current: BoxSize): BoxSize {
  const def = BY_ID.get(id);
  if (!def || def.sizes.length < 2) return current;
  return def.sizes[(def.sizes.indexOf(current) + 1) % def.sizes.length];
}

export function boxTitle(id: string): string {
  return BY_ID.get(id)?.title ?? id;
}

export const SIZE_LABELS: Record<BoxSize, string> = { full: 'full', half: 'half', quarter: 'quarter' };
