/**
 * Guard rails for AI text-back. Pure functions, so they can be unit-tested.
 *
 * Incoming texts are sorted before any AI sees them: opt-outs, emergencies,
 * requests for a person, clinical questions and complaints never get an AI
 * answer. Outgoing AI drafts are checked for health-advertising problems
 * (outcome claims, clinical words), stray links and length before sending.
 */
import { findClinicalWording } from '../clinical';
import { complianceFlags } from '../messaging/rules';

/** Most AI texts a conversation gets before a person takes over. */
export const MAX_AI_MESSAGES = 12;
/** A staff reply silences the AI on that conversation for this long. */
export const STAFF_PAUSE_HOURS = 24;
/** Longest AI text we send (three SMS parts). */
export const MAX_AI_CHARS = 459;

export type InboundKind = 'stop' | 'emergency' | 'human' | 'clinical' | 'complaint';

export const HANDOFF_LABELS: Record<Exclude<InboundKind, 'stop'>, string> = {
  emergency: 'Possible emergency',
  human: 'Asked for a person',
  clinical: 'Health or clinical question',
  complaint: 'Complaint, refund or upset',
};

const STOP = /^\s*(stop|stop all|stopall|unsubscribe|opt[ -]?out|end|quit)\s*[.!]*\s*$/i;
const EMERGENCY = /\b(emergency|ambulance|triple zero|000|can'?t breathe|cannot breathe|chest pain|unconscious|overdose|suicid\w*|kill myself|self[- ]harm)\b/i;
const HUMAN = /\b(real person|a person|a human|human being|speak to (someone|somebody|staff|the owner)|talk to (someone|somebody|staff|the owner)|call me|ring me|phone me|are you (a )?(bot|robot|ai|real))\b/i;
const COMPLAINT = /\b(complain\w*|refund\w*|money back|chargeback|rip[- ]?off|scam|disgust\w*|furious|angry|unacceptable|terrible service|lawyer|ombudsman)\b/i;
// On top of the CRM's clinical-wording list: questions about whether it suits or helps them.
const HEALTH_QUESTION = /\b(is it safe|safe for me|will it help|does it help|does it work for|help with my|good for my|side effects?|contraindicat\w*|doctor|gp|medicine|pain|blood pressure|asthma|copd|lung|heart|ear(s)? (problem|issue|pain)|claustrophob\w*|pacemaker|implant)\b/i;

/** Sorts an incoming text. null = fine for the AI to answer from the FAQ. */
export function classifyInbound(text: string): InboundKind | null {
  const t = text.trim();
  if (STOP.test(t)) return 'stop';
  if (EMERGENCY.test(t)) return 'emergency';
  if (HUMAN.test(t)) return 'human';
  if (findClinicalWording(t).length || HEALTH_QUESTION.test(t)) return 'clinical';
  if (COMPLAINT.test(t)) return 'complaint';
  return null;
}

/** Don't send the booking link twice within this many minutes (they're stuck: a person helps). */
export const BOOKING_LINK_REPEAT_MINUTES = 30;

const BOOK = /\b(book(ing)?( me)?( in)?|make an? (appointment|booking|time)|appointments?|get (me )?in|come in|sign (me )?up|any (spots|times|openings)|availab\w*|free (spots?|times?|slots?)|next (available|opening|spot)|when can i (come|get))\b/i;
// Changing an existing booking belongs to the team, not the booking link.
const CHANGE = /\b(cancel\w*|reschedul\w*|change|move|swap|running late|can'?t make)\b/i;

/** Does this text say they want to book a session? (Not change one: that goes to staff.) */
export function wantsToBook(text: string): boolean {
  return BOOK.test(text) && !CHANGE.test(text);
}

/** The reply when someone wants to book: the clinic's own online booking link. */
export function bookingLinkText(firstName: string, bookingUrl: string): string {
  const name = firstName.trim() && firstName !== 'New caller' ? ` ${firstName.trim()}` : '';
  return `Great${name}! You can pick a time and book yourself in here: ${bookingUrl} If anything’s unclear, just reply and we’ll help.`;
}

/** What we text back when a person needs to take over. */
export function handoffText(kind: Exclude<InboundKind, 'stop'> | 'other'): string {
  if (kind === 'emergency') return 'If this is an emergency, please call 000 now. Our team has been told and will contact you as soon as they can.';
  if (kind === 'clinical') return 'Good question for our team, as they’ll want to talk it through with you properly. Someone will text or call you back soon.';
  if (kind === 'human') return 'No problem, I’ve asked one of the team to get back to you. They’ll text or call soon.';
  if (kind === 'complaint') return 'Sorry to hear that. I’ve passed this straight to the team and someone will be in touch soon.';
  return 'I’ll get one of the team to answer that one. Someone will text you back soon.';
}

/** The first text after a website enquiry. Names the clinic, says it's automated, offers STOP (Spam Act). */
export function introText(a: { firstName: string; clinicName: string; signOff?: string | null; interest?: string | null; bookingUrl?: string | null; hasQuestion?: boolean }): string {
  const who = a.signOff?.trim() || `the team at ${a.clinicName}`;
  const about = a.interest?.trim() ? ` about ${a.interest.trim()}` : '';
  const next = a.hasQuestion
    ? 'Answering your question in a sec.'
    : a.bookingUrl
      ? `Happy to answer any questions here, or you can book a time: ${a.bookingUrl}`
      : 'Happy to answer any questions here.';
  const clinic = who.toLowerCase().includes(a.clinicName.toLowerCase()) ? '' : ` (${a.clinicName})`;
  return `Hi ${a.firstName.trim()}, thanks for your enquiry${about}. It’s ${who}${clinic}, via our automated assistant. ${next} Reply STOP to opt out.`;
}

/** Links in a text, normalised for comparison. */
function links(text: string): string[] {
  return [...text.matchAll(/\bhttps?:\/\/[^\s)]+|\bwww\.[^\s)]+/gi)].map((m) => m[0].replace(/[.,!?]+$/, '').toLowerCase());
}

export type DraftCheck = { ok: true; text: string } | { ok: false; reasons: string[] };

/**
 * Checks an AI draft before it's sent. Anything flagged is held and handed to
 * staff instead: we never send a text with an outcome claim or clinical words,
 * or a link that isn't the clinic's booking link.
 */
export function checkDraft(draft: string, bookingUrl: string | null): DraftCheck {
  let text = draft.replace(/\s+/g, ' ').trim();
  const reasons: string[] = [];
  if (!text) reasons.push('empty reply');
  reasons.push(...complianceFlags(text));
  const allowed = bookingUrl?.toLowerCase().replace(/[.,!?]+$/, '') ?? null;
  if (links(text).some((l) => l !== allowed)) reasons.push('contains a link that isn’t the booking link');
  if (/\b(\+?61|0)[2-478](?:[ -]?\d){8}\b/.test(text)) reasons.push('contains a phone number');
  if (reasons.length) return { ok: false, reasons };
  if (text.length > MAX_AI_CHARS) {
    // Cut at the last full sentence that fits.
    const cut = text.slice(0, MAX_AI_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    text = end > 80 ? cut.slice(0, end + 1) : `${cut.slice(0, MAX_AI_CHARS - 1).trimEnd()}…`;
  }
  return { ok: true, text };
}

/** Adds the booking link when the AI asked for it and didn't write it in. */
export function withBookingLink(text: string, bookingUrl: string | null, wanted: boolean): string {
  if (!wanted || !bookingUrl || text.toLowerCase().includes(bookingUrl.toLowerCase())) return text;
  return `${text} Book here: ${bookingUrl}`;
}

/** Australian mobile in E.164 (+614…): the only numbers we text. */
export function isAuMobile(e164: string | null | undefined): e164 is string {
  return !!e164 && /^\+614\d{8}$/.test(e164);
}

/** Text to a new caller after a missed call: names the clinic, says it's automated, offers STOP. */
export function missedCallText(a: { clinicName: string; signOff?: string | null; bookingUrl?: string | null }): string {
  const who = a.signOff?.trim() || `the team at ${a.clinicName}`;
  const clinic = who.toLowerCase().includes(a.clinicName.toLowerCase()) ? '' : ` (${a.clinicName})`;
  const book = a.bookingUrl ? ` Ask away here, or book online: ${a.bookingUrl}` : ' Ask away here and we’ll help.';
  return `Hi, it’s ${who}${clinic}. Sorry we missed your call! I’m our automated assistant: how can we help?${book} Reply STOP to opt out.`;
}

/** Text to an existing client after a missed call: no AI, a person calls back. */
export function knownCallerText(a: { firstName: string; clinicName: string }): string {
  return `Hi ${a.firstName.trim()}, sorry we missed your call at ${a.clinicName}. We’ll call you back soon, or reply here if it’s easier. Reply STOP to opt out.`;
}
