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

const FORWARD_MARK = /^[ \t>]*(?:begin forwarded message:?|-{2,}\s*(?:forwarded message|original message)\s*-{2,})[ \t]*$/im;
const FWD_HEADER = /^(from|sent|date|to|cc|reply-to|subject)\s*:\s*(.*)$/i;

/**
 * A notification someone forwarded by hand (e.g. the clinic owner forwarding
 * Fresha's email from their phone) has their own note and a block of
 * From/Subject/Date/To lines on top. Keep only the original message, and take
 * its subject when the outer one is empty or "Fwd: ...".
 */
export function unwrapForwarded(email: InboundEmail): InboundEmail {
  const at = email.text.search(FORWARD_MARK);
  if (at < 0) return email;
  const lines = email.text.slice(at).split(/\r?\n/).slice(1);
  let innerSubject: string | null = null;
  let innerFrom: string | null = null;
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i].replace(/^[ \t>]+/, '').trim();
    if (!l) continue;
    const m = l.match(FWD_HEADER);
    if (!m) break;
    let value = m[2].trim();
    if (!value) {
      // Outlook can put the bold label and its value on separate lines.
      const j = lines.findIndex((x, k) => k > i && x.trim() !== '');
      if (j > 0 && !FWD_HEADER.test(lines[j].trim())) { value = lines[j].trim(); i = j; }
    }
    const key = m[1].toLowerCase();
    if (key === 'subject') innerSubject = value;
    if (key === 'from') innerFrom = value;
  }
  const outer = email.subject.trim().replace(/^(?:(?:fwd?|fw)\s*:\s*)+/i, '');
  return {
    subject: innerSubject ?? outer,
    from: innerFrom ?? email.from,
    text: lines.slice(i).join('\n').trim(),
    html: email.html,
  };
}

/** Accepts a raw RFC 822 message, or already-split subject/text/html (e.g. from SES via Lambda). Forwarded copies are unwrapped. */
export function readInboundEmail(input: string | { subject?: string; from?: string; text?: string; html?: string }): InboundEmail {
  return unwrapForwarded(readInboundEmailRaw(input));
}

function readInboundEmailRaw(input: string | { subject?: string; from?: string; text?: string; html?: string }): InboundEmail {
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
  if (isClientMessage(subject, text) || isDailySummary(subject, text)) return 'unknown';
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

// ───────────────────────── Fresha's real template (Dec 2026) ─────────────────────────
//
// From a real "New appointment" notification (10 Dec 2026). No labels and no booking ref:
//
//   Appointment confirmed
//   Hi <owner>,
//   The following appointment has been booked online
//   <service> with <team member>          (one line per service)
//   Thursday, 10 Dec 2026, 11:00am
//   At this location:
//   <business> / <address>
//   Customer details:
//   <client name>
//   <client email>
//   <client phone>
//   Powered by Fresha

interface BlockTemplate {
  service: string | null;
  when: string | null;
  clientName: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
}

const isEmailLine = (l: string) => /^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(l);
const isPhoneLine = (l: string) => /^[+\d(][\d\s()+-]{6,}$/.test(l) && normalizeAuPhone(l) !== null;

function blockTemplate(text: string): BlockTemplate | null {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\u00a0/g, ' ').trim()).filter(Boolean);
  const start = lines.findIndex((l) => /^the following appointments? (?:has|have|was|were) been (?:booked|cancell?ed|canceled|rescheduled|changed|moved|updated)/i.test(l)
    || /^the following appointments? (?:was|were) (?:booked|cancell?ed|canceled|rescheduled|changed|moved|updated)/i.test(l));
  const cust = lines.findIndex((l) => /^(customer|client) details:?$/i.test(l));
  if (start < 0 && cust < 0) return null;

  let service: string | null = null;
  let when: string | null = null;
  if (start >= 0) {
    const stop = lines.findIndex((l, i) => i > start && /^(at this location|customer details|client details|powered by)/i.test(l));
    const block = lines.slice(start + 1, stop > 0 ? stop : start + 6);
    // The last line that reads as a date is the (new) time; the line before it is the service.
    let wi = -1;
    block.forEach((l, i) => { if (/\d/.test(l) && !/ with /i.test(l) && parseDatePart(l)) wi = i; });
    if (wi >= 0) {
      when = block[wi];
      const svc = block.slice(0, wi).filter((l) => !(/\d/.test(l) && parseDatePart(l)));
      service = svc[svc.length - 1] ?? null;
    } else {
      service = block[0] ?? null;
    }
  }
  let clientName: string | null = null;
  let clientEmail: string | null = null;
  let clientPhone: string | null = null;
  if (cust >= 0) {
    for (const l of lines.slice(cust + 1, cust + 6)) {
      if (/^(powered by|need help|you're receiving|you are receiving)/i.test(l)) break;
      if (isEmailLine(l)) clientEmail ??= l;
      else if (isPhoneLine(l)) clientPhone ??= l;
      else if (!clientName) clientName = l;
    }
  }
  return { service, when, clientName, clientEmail, clientPhone };
}

// ───────────────────────── Client messages ─────────────────────────

export interface ClientMessage {
  clientName: string;
  message: string;
}

/** "New client messages in <business>": a client wrote to the clinic through Fresha. */
export function isClientMessage(subject: string, text: string): boolean {
  const s = `${subject}\n${text.slice(0, 600)}`.toLowerCase();
  return /new client messages?\b|has sent (?:a message|multiple messages|messages|\d+ messages) to|view and reply/.test(s);
}

/**
 * Reads each "<client name> / <message lines> / Reply" block. The intro only
 * has the first name ("Pat has sent multiple messages..."), so the full name
 * comes from the block heading.
 */
export function parseClientMessages(email: InboundEmail): ClientMessage[] {
  if (!isClientMessage(email.subject, email.text)) return [];
  const lines = email.text.split(/\r?\n/).map((l) => l.replace(/\u00a0/g, ' ').trim());
  let i = lines.findIndex((l) => /^client messages?$/i.test(l));
  if (i < 0) i = lines.findIndex((l) => /view and reply below|has sent (?:a message|multiple messages|messages)/i.test(l));
  if (i < 0) return [];
  const isEnd = (l: string) => /^(reply|view and reply|view message|the world's largest|fresha,|you're receiving|need help)/i.test(l);
  const out: ClientMessage[] = [];
  let cur: ClientMessage | null = null;
  for (const l of lines.slice(i + 1)) {
    if (!l) continue;
    if (isEnd(l)) {
      if (cur?.message) out.push(cur);
      cur = null;
      if (/^reply$/i.test(l)) continue;
      break;
    }
    if (!cur) cur = { clientName: l, message: '' };
    else cur.message = cur.message ? `${cur.message} ${l}` : l;
  }
  if (cur?.message) out.push(cur);
  return out.map((m) => ({ clientName: m.clientName.slice(0, 120), message: m.message.slice(0, 1000) }));
}

/** Fresha's "Daily summary for <business> - <date>": totals only, no list of appointments. */
export function isDailySummary(subject: string, text: string): boolean {
  return /daily summary for/i.test(subject) || /^daily summary for\b[\s\S]{0,300}total sales/im.test(text);
}

/** Any address in the text that isn't Fresha's own. */
function firstClientEmail(text: string): string | undefined {
  return [...text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)].map((m) => m[0]).find((e) => !/@(?:[\w-]+\.)*fresha\.com$/i.test(e));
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
  const block = blockTemplate(text);
  const fallback = sentenceFallback(email.subject.trim()) ?? sentenceFallback(text.split('\n').find((l) => /booked|cancel|reschedul/i.test(l))?.trim() ?? '');

  // For reschedules prefer the new time, and "from X to Y" picks Y.
  let whenDate = lv.get('newDate') ?? lv.get('date') ?? block?.when ?? null;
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
  let service = lv.get('service') ?? block?.service ?? fallback?.service ?? null;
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
    clientName: lv.get('clientName') ?? block?.clientName ?? fallback?.clientName ?? null,
    clientEmail: normalizeEmail(lv.get('clientEmail') ?? block?.clientEmail ?? firstClientEmail(text)),
    clientPhoneE164: normalizeAuPhone(lv.get('clientPhoneE164') ?? block?.clientPhone),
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
  // Fresha's real template carries no booking ref; such bookings are matched on client + time.
  if (!out.ref && !block) out.missing.push('booking ref');
  return out;
}
