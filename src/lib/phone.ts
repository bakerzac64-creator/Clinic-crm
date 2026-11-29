/** Normalise Australian phone numbers to E.164 for duplicate detection. */
export function normalizeAuPhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let d = input.replace(/[^\d+]/g, '');
  if (!d) return null;
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('0011')) d = d.slice(4); // AU international dialling prefix
  else if (d.startsWith('0')) d = '61' + d.slice(1);
  else if (/^4\d{8}$/.test(d)) d = '61' + d; // mobile missing its leading 0
  if (d.startsWith('610')) d = '61' + d.slice(3);
  if (d.length < 8 || d.length > 15 || /\D/.test(d)) return null;
  return '+' + d;
}

export function normalizeEmail(input: string | null | undefined): string | null {
  const e = input?.trim().toLowerCase();
  return e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}
