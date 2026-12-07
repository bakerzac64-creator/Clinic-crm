/**
 * Missed-call text-back: Twilio signatures and TwiML (pure), then who gets
 * what text, against the seeded demo DB (missed-call texts are on there).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { pool, withTenant, type Db } from '@/lib/db';
import type { Deps } from '@/lib/textback/engine';
import { knownCallerText, missedCallText } from '@/lib/textback/guard';
import { decideMissedCall, fmtNumber, handleMissedCall, NEW_CALLER_NAME, saveVoicemail } from '@/lib/textback/missed';
import type { SendResult, SmsSender } from '@/lib/textback/sms';
import {
  callerE164, forwardingCodes, greetingTwiml, isWithheld, twilioConfigured, twilioSignature, verifyTwilioSignature, voiceUrls,
} from '@/lib/textback/voice';
import { verifyVoiceWebhook } from '@/lib/textback/voice-webhook';

describe('Twilio voice webhooks', () => {
  it('signs requests the way Twilio documents (their worked example)', () => {
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
    const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
    expect(twilioSignature('12345', url, params)).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
    expect(verifyTwilioSignature({ authToken: '12345', url, params, signature: '0/KCTR6DLpKmkAf8muzZqo1nDgQ=' })).toBe(true);
    expect(verifyTwilioSignature({ authToken: '12345', url, params: { ...params, Digits: '9' }, signature: '0/KCTR6DLpKmkAf8muzZqo1nDgQ=' })).toBe(false);
    expect(verifyTwilioSignature({ authToken: '12345', url, params, signature: null })).toBe(false);
  });

  it('refuses webhooks with a bad token, no Twilio set-up, or a bad signature', async () => {
    const token = 'a'.repeat(32);
    expect(await verifyVoiceWebhook({ token: 'nope', url: 'x', rawBody: '', signature: null }, {})).toEqual({ ok: false, status: 404 });
    expect(await verifyVoiceWebhook({ token, url: 'x', rawBody: '', signature: null }, {})).toEqual({ ok: false, status: 503 });
    const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret' };
    expect(twilioConfigured(env)).toBe(true);
    expect(await verifyVoiceWebhook({ token, url: 'https://x/api/voice/t', rawBody: 'CallSid=CA1', signature: 'bad' }, env)).toEqual({ ok: false, status: 401 });
  });

  it('reads caller numbers, including withheld ones', () => {
    expect(callerE164('+61491570006')).toBe('+61491570006');
    expect(callerE164('0491570006')).toBe('+61491570006');
    expect(callerE164('+12025550123')).toBeNull();
    expect(fmtNumber('+61491570156')).toBe('0491 570 156');
    expect(fmtNumber('+61755501234')).toBe('07 5550 1234');
    expect(isWithheld('anonymous')).toBe(true);
    expect(isWithheld('+266696687')).toBe(true);
    expect(isWithheld('+61491570006')).toBe(false);
  });

  it('greets the caller with escaped clinic names, and gives forwarding codes', () => {
    const t = greetingTwiml({ clinicName: 'Float & <Rest>', texting: true, recordAction: 'https://x/a?b=1&c=2', transcribeCallback: 'https://x/t' });
    expect(t).toContain('Float &amp; &lt;Rest&gt;');
    expect(t).toContain('action="https://x/a?b=1&amp;c=2"');
    expect(t).toContain('text you right now');
    expect(greetingTwiml({ clinicName: 'X', texting: false, recordAction: 'a', transcribeCallback: 'b' })).toContain('call you back');
    expect(voiceUrls('tok', 'https://app.example/')).toEqual({
      incoming: 'https://app.example/api/voice/tok', recorded: 'https://app.example/api/voice/tok/recorded', transcription: 'https://app.example/api/voice/tok/transcription',
    });
    expect(forwardingCodes('+61755501234').map((c) => c.code)).toEqual(['**61*0755501234#', '**67*0755501234#', '**62*0755501234#', '##002#']);
  });

  it('the texts name the clinic, say it is automated, and offer STOP', () => {
    const t = missedCallText({ clinicName: 'Calm Float', signOff: null, bookingUrl: 'https://example.com/book' });
    expect(t).toContain('Calm Float');
    expect(t).toContain('automated assistant');
    expect(t).toContain('https://example.com/book');
    expect(t).toMatch(/Reply STOP to opt out\.$/);
    expect(knownCallerText({ firstName: 'Sam', clinicName: 'Calm Float' })).toMatch(/^Hi Sam, .*call you back.*STOP/);
  });
});

// ── Against the seeded demo DB ──

loadEnv();
const d = process.env.DATABASE_URL ? describe : describe.skip;
let hbot: string;

const asClinic = <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn);
const mobile = () => `+614995${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`;
const sid = () => `CAtest${Date.now()}${Math.floor(Math.random() * 1e6)}`;

function recorder() {
  const sent: { to: string; message: string }[] = [];
  const sender: SmsSender = {
    test: false,
    async send({ to, message, customRef }): Promise<SendResult> {
      sent.push({ to, message });
      return { ok: true, providerId: `rec:${customRef}`, test: false };
    },
  };
  return { sent, deps: { withDb: asClinic, ai: null, sender, env: {} } as Deps };
}
async function addClient(phone: string, over: { bookings?: number; noAutoText?: boolean } = {}) {
  return asClinic(async (db) => {
    const c = (await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, phone, phone_e164, no_auto_text) VALUES ($1, 'Callie', $2, $2, $3) RETURNING id`,
      [hbot, phone, over.noAutoText ?? false],
    ))!;
    for (let i = 0; i < (over.bookings ?? 0); i++) {
      await db.query(`INSERT INTO bookings (clinic_id, client_id, starts_at, ends_at, status) VALUES ($1, $2, now() - interval '10 days', now() - interval '10 days' + interval '1 hour', 'completed')`, [hbot, c.id]);
    }
    return c.id;
  });
}
const tasksFor = (clientId: string) => asClinic((db) => db.query<{ title: string }>(`SELECT title FROM tasks WHERE client_id = $1`, [clientId]));

d('missed calls (demo DB, crm_app role)', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    await admin.end();
  });
  afterAll(async () => pool().end());

  it('texts a new caller, adds them as a lead, and opens an AI conversation', async () => {
    const { sent, deps } = recorder();
    const from = mobile();
    const r = await handleMissedCall(hbot, { callSid: sid(), from }, deps);
    expect(r).toMatchObject({ outcome: 'texted', duplicate: false });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(from);
    expect(sent[0].message).toContain('Sorry we missed your call');
    const row = await asClinic((db) => db.one<{ first_name: string; source: string; lead_source: string; trigger: string; status: string }>(
      `SELECT c.first_name, c.source, l.source AS lead_source, cv.trigger, cv.status
       FROM clients c JOIN leads l ON l.client_id = c.id JOIN conversations cv ON cv.client_id = c.id WHERE c.id = $1`, [r.clientId]));
    expect(row).toEqual({ first_name: NEW_CALLER_NAME, source: 'Phone call', lead_source: 'Missed call', trigger: 'missed_call', status: 'ai' });
  });

  it('ignores Twilio retries of the same call, and doesn’t text the same number twice in a day', async () => {
    const { sent, deps } = recorder();
    const from = mobile();
    const callSid = sid();
    await handleMissedCall(hbot, { callSid, from }, deps);
    expect(await handleMissedCall(hbot, { callSid, from }, deps)).toMatchObject({ outcome: 'texted', duplicate: true });
    const again = await handleMissedCall(hbot, { callSid: sid(), from }, deps);
    expect(again.outcome).toBe('no_text');
    expect(sent).toHaveLength(1);
    expect((await tasksFor(again.clientId!)).map((t) => t.title)).toEqual([expect.stringMatching(/^Call back 04\d\d \d{3} \d{3}: missed call$/)]);
  });

  it('existing clients get a plain “we’ll call you back” text, and a person follows up', async () => {
    const { sent, deps } = recorder();
    const from = mobile();
    const clientId = await addClient(from, { bookings: 2 });
    const r = await handleMissedCall(hbot, { callSid: sid(), from }, deps);
    expect(r).toMatchObject({ outcome: 'known', clientId });
    expect(sent[0].message).toBe(knownCallerText({ firstName: 'Callie', clinicName: 'Hyperbaric O2 Health (Demo)' }));
    const conv = await asClinic((db) => db.one<{ status: string; handoff_reason: string }>(`SELECT status, handoff_reason FROM conversations WHERE client_id = $1`, [clientId]));
    expect(conv).toEqual({ status: 'handoff', handoff_reason: 'Missed call from a client' });
    expect((await tasksFor(clientId)).map((t) => t.title)).toEqual(['Call back Callie: missed call']);
  });

  it('no text for the no-text list, opted-out people, private numbers or landlines', async () => {
    const { sent, deps } = recorder();
    const listed = mobile();
    await addClient(listed, { noAutoText: true });
    expect((await handleMissedCall(hbot, { callSid: sid(), from: listed }, deps)).outcome).toBe('no_text');

    const stopped = mobile();
    const stoppedId = await addClient(stopped);
    await asClinic((db) => db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at) VALUES ($1, $2, 'sms', 'enquiry_sms', 'withdrawn', 'STOP', 'sms_reply', now())`,
      [hbot, stoppedId]));
    expect((await handleMissedCall(hbot, { callSid: sid(), from: stopped }, deps)).outcome).toBe('opted_out');

    expect((await handleMissedCall(hbot, { callSid: sid(), from: 'anonymous' }, deps)).outcome).toBe('private');
    expect((await handleMissedCall(hbot, { callSid: sid(), from: '+61755509876' }, deps)).outcome).toBe('landline');
    expect(sent).toHaveLength(0);
  });

  it('keeps voicemail transcripts, except ones that sound like health details', async () => {
    const { deps } = recorder();
    const callSid = sid();
    const r = await handleMissedCall(hbot, { callSid, from: mobile() }, deps);
    expect(await asClinic((db) => saveVoicemail(db, hbot, { callSid, recordingSid: 'RE1', seconds: 12 }))).toBe(true);
    expect(await asClinic((db) => saveVoicemail(db, hbot, { callSid, transcript: 'Hi it’s Jo, do you have anything Saturday?' }))).toBe(true);
    const mc = await asClinic((db) => db.one<{ recording_sid: string; recording_seconds: number; voicemail_text: string }>(
      `SELECT recording_sid, recording_seconds, voicemail_text FROM missed_calls WHERE call_sid = $1`, [callSid]));
    expect(mc).toEqual({ recording_sid: 'RE1', recording_seconds: 12, voicemail_text: 'Hi it’s Jo, do you have anything Saturday?' });
    const conv = await asClinic((db) => db.one<{ status: string; handoff_reason: string }>(`SELECT status, handoff_reason FROM conversations WHERE client_id = $1`, [r.clientId]));
    expect(conv).toEqual({ status: 'handoff', handoff_reason: 'Left a voicemail' });

    const sid2 = sid();
    await handleMissedCall(hbot, { callSid: sid2, from: mobile() }, deps);
    await asClinic((db) => saveVoicemail(db, hbot, { callSid: sid2, transcript: 'I have arthritis in my knee and my doctor said to try it' }));
    const kept = await asClinic((db) => db.one<{ voicemail_text: string }>(`SELECT voicemail_text FROM missed_calls WHERE call_sid = $1`, [sid2]));
    expect(kept!.voicemail_text).toMatch(/transcript wasn’t saved/);
    expect(await asClinic((db) => saveVoicemail(db, hbot, { callSid: 'CAunknown', transcript: 'x' }))).toBe(false);
  });

  it('only makes a to-do when missed-call texts are off', async () => {
    const { sent, deps } = recorder();
    await asClinic((db) => db.query(`UPDATE textback_settings SET missed_calls_enabled = false`));
    try {
      expect((await asClinic((db) => decideMissedCall(db, hbot, { callSid: sid(), from: mobile() }))).outcome).toBe('off');
    } finally {
      await asClinic((db) => db.query(`UPDATE textback_settings SET missed_calls_enabled = true`));
    }
    expect(sent).toHaveLength(0);
    void deps;
  });
});
