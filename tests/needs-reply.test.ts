/**
 * Booking-link replies and the "needs a reply" to-dos: booking intent is spotted
 * without the AI, the link goes out (once), hand-overs land as one needs-a-reply
 * item per person, a staff reply ticks it off, and the phone-assistant hooks.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { pool, withTenant, type Db } from '@/lib/db';
import { bookingLinkText, wantsToBook } from '@/lib/textback/guard';
import { handleInbound, staffReply, startEnquiryTextBack, type Deps } from '@/lib/textback/engine';
import type { SendResult, SmsSender } from '@/lib/textback/sms';
import { saveEnquiry, type Enquiry } from '@/lib/website/intake';
import { handleMissedCall } from '@/lib/textback/missed';
import { countNeedsReply, loadOpenTasks, raiseNeedsReply } from '@/lib/tasks';
import { needsHuman, PHONE_TEXT_LINK_QUESTION, wantsToBook as phoneWantsToBook } from '@/lib/voicebot/hooks';

const LINK = 'https://example.com/book/hyperbaric-demo';

describe('booking intent', () => {
  it('spots people who want to book, but not booking changes', () => {
    for (const t of ['Can I book in for Tuesday?', 'I’d like to make an appointment', 'Any availability this week?', 'how do i book', 'Keen to come in Saturday', 'When can I come in?']) {
      expect(wantsToBook(t), t).toBe(true);
    }
    for (const t of ['I need to cancel my booking', 'Can I reschedule my appointment', 'Running late, sorry', 'How much is a session?', 'Is there parking?']) {
      expect(wantsToBook(t), t).toBe(false);
    }
  });

  it('the booking text carries the link and their name', () => {
    expect(bookingLinkText('Sam', LINK)).toBe(`Great Sam! You can pick a time and book yourself in here: ${LINK} If anything’s unclear, just reply and we’ll help.`);
    expect(bookingLinkText('New caller', LINK)).toMatch(/^Great! /);
  });
});

loadEnv();
const d = process.env.DATABASE_URL ? describe : describe.skip;
let hbot: string;
let widgetId: string;

function recorder() {
  const sent: { to: string; message: string }[] = [];
  const sender: SmsSender = {
    test: false,
    async send({ to, message, customRef }): Promise<SendResult> {
      sent.push({ to, message });
      return { ok: true, providerId: `rec:${customRef}`, test: false };
    },
  };
  return { sent, sender };
}
const deps = (sender: SmsSender): Deps => ({ withDb: (fn) => withTenant({ clinicId: hbot, userId: null }, fn), ai: null, sender, env: {} });
const asClinic = <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn);
const uniqueMobile = () => `0498 ${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
const e164 = (local: string) => `+61${local.replace(/\D/g, '').slice(1)}`;
const inbound = (from: string, text: string) => ({ kind: 'inbound' as const, from: e164(from), to: '61400000010', text, receivedAt: new Date(), dedupeKey: `nr:${Date.now()}:${Math.random()}` });

async function enquire(over: Partial<Enquiry> = {}) {
  const e: Enquiry = {
    firstName: 'Booker', lastName: 'Test', phone: uniqueMobile(), email: '', interest: '', message: '',
    marketingConsent: false, smsConsent: true, pageUrl: null, referrer: null, ip: null, ...over,
  };
  const r = await asClinic((db) => saveEnquiry(db, { clinicId: hbot, clinicName: 'Hyperbaric O2 Health (Demo)', widgetId }, e));
  if (!r.ok) throw new Error(r.error);
  return { clientId: r.clientId, phone: e.phone };
}
const needsReplyFor = (clientId: string) => asClinic((db) => db.query<{ title: string; channel: string; done_at: Date | null }>(
  `SELECT title, channel, done_at FROM tasks WHERE client_id = $1 AND kind = 'needs_reply' ORDER BY created_at`, [clientId]));
/** Pretend the intro's booking link went out an hour ago. */
const ageLink = (clientId: string) => asClinic((db) => db.query(
  `UPDATE conversations SET booking_link_sent_at = now() - interval '1 hour' WHERE client_id = $1`, [clientId]));

d('booking link and needs-a-reply (demo DB, crm_app role)', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    widgetId = (await admin.query(`SELECT id FROM web_widgets WHERE clinic_id = $1 AND type = 'form'`, [hbot])).rows[0].id;
    await admin.end();
  });
  afterAll(async () => pool().end());

  it('texts the booking link when they want to book, even with the AI off', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, deps(sender));
    await ageLink(clientId);
    expect(await handleInbound(hbot, inbound(phone, 'Can I book in for Saturday?'), deps(sender))).toBe('sent');
    expect(sent[sent.length - 1].message).toBe(bookingLinkText('Booker', LINK));
    expect(await needsReplyFor(clientId)).toHaveLength(0);
  });

  it('asking again straight after the link goes to a person, as one needs-a-reply item', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, deps(sender));
    await ageLink(clientId);
    await handleInbound(hbot, inbound(phone, 'I want to book'), deps(sender));
    const before = sent.length;
    expect(await handleInbound(hbot, inbound(phone, 'how do I book, the link isn’t working'), deps(sender))).toBe('handoff');
    expect(sent.length).toBe(before + 1); // the "one of the team will help" text, not the link again
    expect(sent[sent.length - 1].message).not.toContain(LINK);
    // More texts while a person has it: still just one open item.
    await handleInbound(hbot, inbound(phone, 'hello?'), deps(sender));
    await handleInbound(hbot, inbound(phone, 'anyone there'), deps(sender));
    const items = await needsReplyFor(clientId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Text back Booker: Wants to book, link already sent', channel: 'sms', done_at: null });
  });

  it('a booking change is not sent the link, and a staff reply ticks the item off', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, deps(sender));
    await ageLink(clientId);
    expect(await handleInbound(hbot, inbound(phone, 'Need to reschedule my booking'), deps(sender))).toBe('handoff');
    expect(sent.some((s) => s.message.startsWith('Great'))).toBe(false);
    expect((await needsReplyFor(clientId))[0].done_at).toBeNull();
    const before = await asClinic(countNeedsReply);
    const owner = await asClinic((db) => db.one<{ user_id: string }>(`SELECT user_id FROM memberships WHERE role = 'owner' LIMIT 1`));
    const conv = await asClinic((db) => db.one<{ id: string }>(`SELECT id FROM conversations WHERE client_id = $1`, [clientId]));
    expect(await staffReply(hbot, owner!.user_id, conv!.id, 'Hi, no worries, what day suits?', deps(sender))).toEqual({ ok: true });
    expect((await needsReplyFor(clientId))[0].done_at).not.toBeNull();
    expect(await asClinic(countNeedsReply)).toBe(before - 1);
  });

  it('needs-a-reply items sort first in the to-do list', async () => {
    const { clientId } = await enquire();
    await asClinic((db) => raiseNeedsReply(db, { clinicId: hbot, clientId, title: 'Text back Booker: test', channel: 'sms' }));
    const list = await asClinic((db) => loadOpenTasks(db));
    const firstGeneral = list.findIndex((t) => t.kind === 'general');
    const lastNeeds = list.map((t) => t.kind).lastIndexOf('needs_reply');
    expect(lastNeeds).toBeGreaterThanOrEqual(0);
    if (firstGeneral >= 0) expect(lastNeeds).toBeLessThan(firstGeneral);
    expect((await asClinic((db) => loadOpenTasks(db, { needsReplyOnly: true }))).every((t) => t.kind === 'needs_reply')).toBe(true);
  });

  it('a missed call from a client becomes a needs-a-reply call-back', async () => {
    const { clientId, phone } = await enquire({ smsConsent: false });
    await asClinic((db) => db.query(`UPDATE textback_settings SET missed_calls_enabled = false`));
    try {
      const { sender } = recorder();
      await handleMissedCall(hbot, { callSid: `CA${Date.now()}nr`, from: e164(phone) }, deps(sender));
      expect(await needsReplyFor(clientId)).toMatchObject([{ channel: 'call', title: expect.stringMatching(/^Call back Booker/) }]);
    } finally {
      await asClinic((db) => db.query(`UPDATE textback_settings SET missed_calls_enabled = true`));
    }
  });

  describe('phone assistant hooks', () => {
    it('texts the booking link only when the caller said yes, and records that yes', async () => {
      const { sent, sender } = recorder();
      const caller = e164(uniqueMobile());
      expect(await phoneWantsToBook(hbot, { callerE164: caller, agreedToText: false, callId: 'call_1' }, deps(sender))).toEqual({ done: 'nothing', reason: 'not_agreed' });
      expect(await phoneWantsToBook(hbot, { callerE164: '+61730001234', agreedToText: true, callId: 'call_2' }, deps(sender))).toEqual({ done: 'nothing', reason: 'no_mobile' });
      expect(sent).toHaveLength(0);
      const r = await phoneWantsToBook(hbot, { callerE164: caller, agreedToText: true, callId: 'call_3' }, deps(sender));
      expect(r.done).toBe('texted_link');
      expect(sent).toEqual([{ to: caller, message: expect.stringMatching(new RegExp(`Hyperbaric.*${LINK.replace(/[./]/g, '\\$&')}.*Reply STOP to opt out\\.$`)) }]);
      const consent = await asClinic((db) => db.one<{ wording_shown: string; captured_via: string }>(
        `SELECT wording_shown, captured_via FROM consents WHERE client_id = $1 AND channel = 'sms'`, [(r as { clientId: string }).clientId]));
      expect(consent).toEqual({ wording_shown: PHONE_TEXT_LINK_QUESTION, captured_via: 'verbal' });
    });

    it('a question for the team becomes a needs-a-reply call-back, without health details', async () => {
      const { sender } = recorder();
      const caller = e164(uniqueMobile());
      const r = await needsHuman(hbot, { callerE164: caller, summary: 'Asked if it helps with arthritis', callId: 'call_4' }, deps(sender));
      expect(r.done).toBe('needs_reply');
      const items = await needsReplyFor((r as { clientId: string }).clientId);
      expect(items).toHaveLength(1);
      expect(items[0].channel).toBe('phone_ai');
      expect(items[0].title).toMatch(/health question \(details not kept\)/);
      expect(items[0].title).not.toMatch(/arthritis/);
    });
  });
});
