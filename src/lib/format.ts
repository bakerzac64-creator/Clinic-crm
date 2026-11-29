export function money(cents: number | null | undefined) {
  if (cents == null) return '—';
  return new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);
}

export function pct(v: number | null | undefined, digits = 0) {
  if (v == null || !isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

export function dateTime(d: Date | string | null | undefined, tz: string) {
  if (!d) return '—';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(d));
}

export function dateOnly(d: Date | string | null | undefined, tz: string) {
  if (!d) return '—';
  return new Intl.DateTimeFormat('en-AU', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(d));
}

export function fullName(c: { first_name: string; last_name?: string | null }) {
  return [c.first_name, c.last_name].filter(Boolean).join(' ');
}

/** Masks contact details for roles that may not see them (e.g. Marketing). */
export function mask(v: string | null | undefined) {
  if (!v) return '—';
  return v.length <= 4 ? '••••' : `${v.slice(0, 2)}••••${v.slice(-2)}`;
}
