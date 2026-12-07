/**
 * Missed calls arrive as Twilio voice webhooks: the clinic forwards unanswered,
 * busy or unreachable calls to its Tendwise number (a Twilio number Tendwise
 * owns, one per clinic). We answer with a short greeting and a voicemail
 * prompt, and text the caller straight away.
 *
 * Twilio credentials are Tendwise's own (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN),
 * not the clinic's. Every webhook is checked against X-Twilio-Signature.
 * Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export function twilioConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.TWILIO_ACCOUNT_SID?.trim() && env.TWILIO_AUTH_TOKEN?.trim());
}

/**
 * X-Twilio-Signature: base64 HMAC-SHA1, keyed with the auth token, of the full
 * URL followed by every POST parameter as name+value, sorted by name.
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(a: { authToken: string; url: string; params: Record<string, string>; signature: string | null }): boolean {
  if (!a.signature) return false;
  const want = Buffer.from(twilioSignature(a.authToken, a.url, a.params));
  const got = Buffer.from(a.signature);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Twilio sends these instead of a number when caller ID is withheld. */
const PRIVATE = new Set(['', 'anonymous', 'restricted', 'unknown', 'private', 'unavailable', '+266696687', '+7378742833', '+2562533', '+8656696']);

export function isWithheld(from: string | null | undefined): boolean {
  return PRIVATE.has(String(from ?? '').trim().toLowerCase());
}

/** Caller number as E.164, or null when it isn't an Australian number we can use. */
export function callerE164(from: string | null | undefined): string | null {
  const d = String(from ?? '').trim();
  if (/^\+61\d{9}$/.test(d)) return d;
  if (/^0\d{9}$/.test(d)) return `+61${d.slice(1)}`;
  return null;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** What the caller hears. `texting` = we're about to text them. */
export function greetingTwiml(a: { clinicName: string; texting: boolean; recordAction: string; transcribeCallback: string }): string {
  const said = a.texting
    ? `Sorry we missed your call at ${a.clinicName}. We'll text you right now, so you can reply there. Or leave a short message after the tone.`
    : `Sorry we missed your call at ${a.clinicName}. Please leave your name, number and a short message after the tone, and we'll call you back.`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Olivia-Neural" language="en-AU">${xml(said)}</Say>
  <Record maxLength="90" timeout="5" playBeep="true" action="${xml(a.recordAction)}" transcribe="true" transcribeCallback="${xml(a.transcribeCallback)}"/>
  <Say voice="Polly.Olivia-Neural" language="en-AU">Thanks, goodbye.</Say>
</Response>`;
}

/** Reply to Record's action callback: end the call politely. */
export const HANGUP_TWIML = `<?xml version="1.0" encoding="UTF-8"?>
<Response><Say voice="Polly.Olivia-Neural" language="en-AU">Thanks, we'll be in touch. Goodbye.</Say><Hangup/></Response>`;

export function voiceUrls(token: string, base = process.env.APP_BASE_URL ?? ''): { incoming: string; recorded: string; transcription: string } {
  const root = `${base.replace(/\/$/, '')}/api/voice/${token}`;
  return { incoming: root, recorded: `${root}/recorded`, transcription: `${root}/transcription` };
}

/**
 * Phone codes that forward a mobile's unanswered, busy and unreachable calls.
 * These are the standard GSM codes used by Telstra, Optus and Vodafone mobiles;
 * landlines and business phone systems set forwarding in their own settings.
 */
export function forwardingCodes(forwardTo: string): { label: string; code: string }[] {
  const n = forwardTo.replace(/^\+61/, '0');
  return [
    { label: 'No answer', code: `**61*${n}#` },
    { label: 'Busy', code: `**67*${n}#` },
    { label: 'Switched off or no signal', code: `**62*${n}#` },
    { label: 'Turn all forwarding off again', code: '##002#' },
  ];
}
