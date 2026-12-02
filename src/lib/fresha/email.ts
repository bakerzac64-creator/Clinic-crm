/**
 * Parser for Fresha online-booking notification emails.
 *
 * Fresha can email chosen addresses when a client books, reschedules or
 * cancels ONLINE (Settings > Scheduling > Booking options > Email
 * notifications). Adding the clinic's CRM inbound address there gives near
 * real-time booking events without the paid Data Connector.
 *
 * Fresha's exact template is not documented and changes, so this parser is
 * deliberately tolerant: it reads "Label: value" pairs (or label and value on
 * consecutive lines, as HTML tables become), then falls back to sentence
 * patterns in the subject. Tune the fixtures in tests/fresha-email.test.ts
 * against real notifications from the pilot clinic.
 *
 * Desk-made bookings do NOT trigger these emails; the appointments CSV covers those.
 */
import { normalizeAuPhone, normalizeEmail } from '../phone';
import { parseDurationMinutes, parseLocalDateTime, parseMoneyCents, parseDatePart } from './parse-utils';

export type BookingEmailKind = 'created' | 'rescheduled' | 'cancelled' | 'unknown';

export interface ParsedBookingEmail {
  kind: BookingEmailKind;
  ref: string | null;
  clientName: string | null;
  clientEmail: string | null;
  clientPhoneE164: string | null;
  service: string | null;
  teamMember: string | null;
  resource: string | null;
  startsAt: Date | null;
  durationMin: number | null;
  priceCents: number | null;
  /** Fields we could not read, to show on the failed-email list. */
  missing: string[];
}

export interface InboundEmail {
  subject: string;
  from: string | null;
  text: string;
  /** The HTML part, when there was one (the monthly summary reads its layout). */
  html?: string;
}

// ───────────────────────── Raw email → text ─────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeQuotedPrintable(s: string): string {
  const bytes = s
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function decodeHeader(v: string): string {
  return v.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, _cs, enc: string, data: string) =>
    enc.toLowerCase() === 'b'
      ? Buffer.from(data, 'base64').toString('utf8')
      : decodeQuotedPrintable(data.replace(/_/g, ' ')),
  );
}

function splitHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

function decodeBody(body: string, encoding: string | undefined): string {
  const enc = (encoding ?? '').toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/\s/g, ''), 'base64').toString('utf8');
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

/** Finds the best text part in a (possibly multipart) MIME entity. */
function extractPart(headers: Record<string, string>, body: string): { text?: string; html?: string } {
  const ctype = headers['content-type'] ?? 'text/plain';
  const boundary = ctype.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/multipart\//i.test(ctype) && boundary) {
    const out: { text?: string; html?: string } = {};
    for (const part of body.split('--' + boundary).slice(1)) {
      if (part.startsWith('--')) break;
      const sep = part.search(/\r?\n\r?\n/);
      if (sep < 0) continue;
      const sub = extractPart(splitHeaders(part.slice(0, sep)), part.slice(sep).replace(/^\r?\n\r?\n/, ''));
      out.text ??= sub.text;
      out.html ??= sub.html;
    }
    return out;
  }
  const decoded = decodeBody(body, headers['content-transfer-encoding']);
  return /text\/html/i.test(ctype) ? { html: decoded } : { text: decoded };
}

/** Accepts a raw RFC 822 message, or already-split subject/text/html (e.g. from SES via Lambda). */
export function readInboundEmail(input: string | { subject?: string; from?: string; text?: string; html?: string }): InboundEmail {
  if (typeof input !== 'string') {
    return {
      subject: input.subject ?? '',
      from: input.from ?? null,
      text: input.text?.trim() ? input.text : htmlToText(input.html ?? ''),
      html: input.html || undefined,
    };
  }
  const sep = input.search(/\r?\n\r?\n/);
  const looksLikeMime = sep > 0 && /^(?:[\w-]+:.*\r?\n)+/.test(input.slice(0, sep + 1)) && /^(subject|from|content-type|mime-version|received|to):/im.test(input.slice(0, sep));
  if (!looksLikeMime) return { subject: '', from: null, text: input };
  const headers = splitHeaders(input.slice(0, sep));
  const part = extractPart(headers, input.slice(sep).replace(/^\r?\n\r?\n/, ''));
  return {
    subject: decodeHeader(headers['subject'] ?? ''),
    from: headers['from'] ? decodeHeader(headers['from']) : null,
    text: part.text?.trim() ? part.text : htmlToText(part.html ?? ''),
    html: part.html || undefined,
  };
}

// ───────────────────────── Text → booking event ─────────────────────────

const LABELS: Record<keyof Omit<ParsedBookingEmail, 'kind' | 'missing' | 'startsAt'> | 'date' | 'time' | 'newDate' | 'newTime', RegExp> = {
  ref: /^(booking ref(erence)?|ref(erence)?( no| number)?|appointment (ref|id|no)|booking (id|no|number))\.?$/i,
  clientName: /^(client|client name|customer|customer name|name|guest)$/i,
  clientEmail: /^(client email|email|e-mail|email address)$/i,
  clientPhoneE164: /^(client (mobile|phone)|mobile( number)?|phone( number)?)$/i,
  service: /^(service|services|treatment|appointment|booked service)$/i,
  teamMember: /^(team member|staff( member)?|with|provider|practitioner)$/i,
  resource: /^(resource|room|chamber)$/i,
  durationMin: /^(duration|length)$/i,
  priceCents: /^(price|total|amount|cost)$/i,
  date: /^(date|when|date (and|&) time|appointment date|scheduled (for|date)|time and date)$/i,
  time: /^(time|start time|starts)$/i,
  newDate: /^(new (date|time|date (and|&) time)|rescheduled to|moved to)$/i,
  newTime: /^(new start time)$/i,
};

function labelledValues(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const lines = text.split(/\r?\n/).map((l) => l.replace(/ /g, ' ').trim());
  const keyFor = (label: string) => {
    const l = label.replace(/[:\s]+$/, '').trim();
    for (const [k, re] of Object.entries(LABELS)) if (re.test(l)) return k;
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // "Label: value" or "Label<TAB>value"
    const m = line.match(/^([A-Za-z][A-Za-z &/-]{1,40}?)\s*(?::|\t)\s*(.+)$/);
    if (m) {
      const k = keyFor(m[1]);
      if (k && !found.has(k)) {
        found.set(k, m[2].trim());
        continue;
      }
    }
    // Label alone on a line, value on the next non-empty line.
    const k = keyFor(line);
    if (k && !found.has(k)) {
      const next = lines.slice(i + 1).find((l) => l !== '');
      if (next && !keyFor(next)) found.set(k, next);
    }
  }
  return found;
}

function detectKind(subject: string, text: string): BookingEmailKind {
  const s = `${subject}\n${text.slice(0, 600)}`.toLowerCase();
  // Fresha's "new client message" emails quote the client's own words, which can
  // say "cancel" or "booked". They are never booking events.
  if (/new client message|has sent a message to|view and reply/.test(s)) return 'unknown';
  if (/cancel/.test(s)) return 'cancelled';
  if (/reschedul|has been moved|changed (their|the) (booking|appointment)|appointment (was )?changed/.test(s)) return 'rescheduled';
  if (/new (online )?(booking|appointment)|\bbooked\b|new reservation|booking confirmed/.test(s)) return 'created';
  return 'unknown';
}

function findRef(text: string, labelled?: string): string | null {
  const fromLabel = labelled?.match(/#?\s*([A-Z0-9][A-Z0-9-]{3,})/i)?.[1];
  if (fromLabel) return fromLabel.toUpperCase();
  const m = text.match(/\b(?:ref(?:erence)?|booking|appointment)\s*(?:no\.?|number|id)?\s*[:#]\s*#?([A-Z0-9][A-Z0-9-]{3,})/i)
    ?? text.match(/(?:^|\s)#([A-Z0-9]{4,})\b/i);
  return m ? m[1].toUpperCase() : null;
}

/** "Jane Citizen booked 50 min session on Sat, 30 Nov at 10:00am" style sentences. */
function sentenceFallback(s: string) {
  const m = s.match(
    /^(?:new (?:online )?booking[:\-–]\s*)?(.+?)\s+(?:has\s+)?(?:booked|cancelled|canceled|rescheduled)\s+(?:their\s+|an?\s+)?(?:appointment\s+(?:for\s+)?)?(.+?)\s+(?:for|on)\s+(.+?)\.?$/i,
  );
  if (m) return { clientName: m[1].trim(), service: m[2].trim(), when: m[3].trim() };
  const m2 = s.match(/^(?:new (?:online )?booking|booking cancelled|booking rescheduled)\s*[:\-–]\s*(.+?)\s+(?:on|for)\s+(.+?)$/i);
  if (m2) return { clientName: m2[1].trim(), service: null, when: m2[2].trim() };
  // "New booking: Jane Citizen" (name only)
  const m3 = s.match(/^(?:new (?:online )?booking|booking (?:cancelled|canceled|rescheduled)|appointment (?:cancelled|canceled|rescheduled))\s*[:\-–]\s*([^,]+?)\s*(?:,.*)?$/i);
  if (m3) return { clientName: m3[1].trim(), service: null, when: null };
  // "Jane Citizen has booked online."
  const m4 = s.match(/^(.+?)\s+has\s+(?:booked|cancelled|canceled|rescheduled)\b/i);
  if (m4) return { clientName: m4[1].trim(), service: null, when: null };
  return null;
}

export function parseFreshaBookingEmail(email: InboundEmail, tz: string, ref = new Date()): ParsedBookingEmail {
  const text = email.text;
  const lv = labelledValues(text);
  const kind = detectKind(email.subject, text);
  const fallback = sentenceFallback(email.subject.trim()) ?? sentenceFallback(text.split('\n').find((l) => /booked|cancel|reschedul/i.test(l))?.trim() ?? '');

  // For reschedules prefer the new time, and "from X to Y" picks Y.
  let whenDate = lv.get('newDate') ?? lv.get('date') ?? null;
  let whenTime = lv.get('newTime') ?? lv.get('time') ?? null;
  if (whenDate && kind === 'rescheduled') {
    const to = whenDate.match(/\bto\s+(.+)$/i);
    if (to && parseDatePart(to[1])) whenDate = to[1];
  }
  if (!whenDate && fallback?.when) {
    whenDate = fallback.when.replace(/\s+at\s+/i, ' ');
    whenTime = null;
  }
  let startsAt = whenDate ? parseLocalDateTime(whenDate.replace(/\s+at\s+/i, ' '), whenTime, tz, ref) : null;
  if (!startsAt) {
    const m = email.subject.match(/\b(?:on|for)\s+(.+)$/i);
    if (m) startsAt = parseLocalDateTime(m[1].replace(/\s+at\s+/i, ' '), null, tz, ref);
  }

  // Service line is often "50 min session with Matt" or "50 min session (Chamber 2)".
  let service = lv.get('service') ?? fallback?.service ?? null;
  let teamMember = lv.get('teamMember') ?? null;
  let resource = lv.get('resource') ?? null;
  if (service) {
    const withM = service.match(/^(.+?)\s+with\s+(.+)$/i);
    if (withM) {
      service = withM[1];
      teamMember ??= withM[2];
    }
    const paren = service.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (paren) {
      service = paren[1];
      if (/chamber|room/i.test(paren[2])) resource ??= paren[2];
    }
    service = service.replace(/\s*[·|•-]\s*\$[\d.,]+$/, '').trim();
  }

  const out: ParsedBookingEmail = {
    kind,
    ref: findRef(text + '\n' + email.subject, lv.get('ref')),
    clientName: lv.get('clientName') ?? fallback?.clientName ?? null,
    clientEmail: normalizeEmail(lv.get('clientEmail') ?? text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0]),
    clientPhoneE164: normalizeAuPhone(lv.get('clientPhoneE164')),
    service,
    teamMember,
    resource,
    startsAt,
    durationMin: parseDurationMinutes(lv.get('durationMin')) ?? parseDurationMinutes(service?.match(/(\d+\s*(?:min|mins|minutes|h|hr|hour)s?\b(?:\s*\d+\s*min)?)/i)?.[1]),
    priceCents: parseMoneyCents(lv.get('priceCents')),
    missing: [],
  };
  if (out.clientEmail && email.from && out.clientEmail === normalizeEmail(email.from.match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0])) {
    out.clientEmail = null; // that was the sender (Fresha), not the client
  }
  if (out.kind === 'unknown') out.missing.push('event type');
  if (!out.clientName) out.missing.push('client');
  if (!out.startsAt) out.missing.push('date/time');
  if (!out.ref) out.missing.push('booking ref');
  return out;
}
