/**
 * Session page content: plain text the owner types, shown as headings,
 * paragraphs and lists. No HTML is ever stored or rendered from it.
 *
 *   ## Heading
 *   A paragraph, which can run
 *   over several lines.
 *
 *   - a list item
 */
import { findClinicalWording } from '../clinical';
import { outcomeClaims } from '../messaging/rules';

export type Block = { kind: 'h'; text: string } | { kind: 'p'; text: string } | { kind: 'ul'; items: string[] };

export const MAX_PAGE_TEXT = 6000;

/** Text a new page starts with. */
export const STARTER = `## Before you arrive
Please arrive 10 minutes early so we can get you settled.
- Wear comfortable clothing
- Bring a water bottle
- Leave jewellery and valuables at home or in the locker

## On the day
Let us know before your session if anything has changed since your last visit.

## Getting here
Add parking or public transport details here.`;

export function parseBlocks(text: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'p', text: para.join(' ') });
    if (list.length) out.push({ kind: 'ul', items: list });
    para = [];
    list = [];
  };
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const h = line.match(/^#{1,3}\s+(.+)$/);
    const li = line.match(/^[-*•]\s+(.+)$/);
    if (h) { flush(); out.push({ kind: 'h', text: h[1] }); }
    else if (li) { if (para.length) { out.push({ kind: 'p', text: para.join(' ') }); para = []; } list.push(li[1]); }
    else { if (list.length) { out.push({ kind: 'ul', items: list }); list = []; } para.push(line); }
  }
  flush();
  return out;
}

export type PageCheck = {
  /** Outcome claims: the page can't be published until they're gone. */
  claims: string[];
  /** Clinical words: fine for safety notes ("let us know if you're pregnant"), shown as a reminder. */
  clinical: string[];
};

export function checkPage(title: string, text: string): PageCheck {
  const all = `${title}\n${text}`;
  return { claims: outcomeClaims(all), clinical: findClinicalWording(all) };
}

const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
const icsDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** A calendar file for one booking, so the client can add it to their phone. */
export function bookingIcs(b: { uid: string; title: string; start: Date; end: Date; location: string | null; url: string; now?: Date }): string {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Clinic CRM//Session//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${b.uid}@clinic-crm`,
    `DTSTAMP:${icsDate(b.now ?? new Date())}`,
    `DTSTART:${icsDate(b.start)}`,
    `DTEND:${icsDate(b.end)}`,
    `SUMMARY:${icsText(b.title)}`,
    ...(b.location ? [`LOCATION:${icsText(b.location)}`] : []),
    `DESCRIPTION:${icsText(`What to expect: ${b.url}`)}`,
    `URL:${b.url}`,
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.join('\r\n') + '\r\n';
}
