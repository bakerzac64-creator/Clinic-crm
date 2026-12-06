/**
 * AI text-back: guard rails, Mobile Message webhooks and sending (pure), the AI
 * draft/review calls against a fake Claude client, and the whole flow against
 * the seeded demo DB (text-back is on there, in test mode).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { pool, withTenant, type Db } from '@/lib/db';
import { draftReply, reviewDraft, toMessages, type TextbackClient } from '@/lib/textback/ai';
import { approvalProblem, hasPlaceholder } from '@/lib/textback/faq';
import { checkDraft, classifyInbound, introText, isAuMobile, MAX_AI_CHARS, withBookingLink } from '@/lib/textback/guard';
import {
  fromProviderNumber, mobileMessageSender, parseWebhook, verifySignature, type SendResult, type SmsSender,
} from '@/lib/textback/sms';
import { handleInbound, runTurn, staffReply, startEnquiryTextBack, type Deps } from '@/lib/textback/engine';
import { saveEnquiry, type Enquiry } from '@/lib/website/intake';

const BOOK = 'https://example.com/book/x';

describe('incoming texts are sorted before the AI sees them', () => {
  it('spots opt-outs, emergencies, requests for a person, health questions and complaints', () => {
    expect(classifyInbound('STOP')).toBe('stop');
    expect(classifyInbound(' stop. ')).toBe('stop');
    expect(classifyInbound('Unsubscribe')).toBe('stop');
    expect(classifyInbound('please stop by on friday?')).toBeNull();
    expect(classifyInbound('I have chest pain right now')).toBe('emergency');
    expect(classifyInbound('Can I talk to a real person')).toBe('human');
    expect(classifyInbound('can you call me tomorrow')).toBe('human');
    expect(classifyInbound('Is it safe with asthma?')).toBe('clinical');
    expect(classifyInbound('Will it help my injury')).toBe('clinical');
    expect(classifyInbound('I want a refund')).toBe('complaint');
    expect(classifyInbound('How much is a session?')).toBeNull();
    expect(classifyInbound('Is there parking?')).toBeNull();
  });
});

describe('AI drafts are checked before sending', () => {
  it('holds outcome claims, clinical words, stray links and phone numbers', () => {
    expect(checkDraft('A session is $55. Book here: https://example.com/book/x', BOOK)).toEqual({ ok: true, text: 'A session is $55. Book here: https://example.com/book/x' });
    const claim = checkDraft('Hyperbaric oxygen heals injuries fast!', BOOK);
    expect(claim.ok).toBe(false);
    expect(checkDraft('We can help with your arthritis', BOOK).ok).toBe(false);
    expect(checkDraft('See https://evil.example/x for details', BOOK)).toMatchObject({ ok: false, reasons: [expect.stringMatching(/link/)] });
    expect(checkDraft('Call us on 0412 345 678', BOOK)).toMatchObject({ ok: false });
    expect(checkDraft('   ', BOOK).ok).toBe(false);
  });

  it('cuts long replies at a sentence, and adds the booking link when asked', () => {
    const long = `${'Our sessions run all week. '.repeat(30)}End.`;
    const r = checkDraft(long, BOOK);
    expect(r.ok && r.text.length <= MAX_AI_CHARS && r.text.endsWith('.')).toBe(true);
    expect(withBookingLink('Happy to help.', BOOK, true)).toBe(`Happy to help. Book here: ${BOOK}`);
    expect(withBookingLink(`Book: ${BOOK}`, BOOK, true)).toBe(`Book: ${BOOK}`);
    expect(withBookingLink('Hi', BOOK, false)).toBe('Hi');
    expect(withBookingLink('Hi', null, true)).toBe('Hi');
  });

  it('the intro names the clinic, says it is automated and offers STOP', () => {
    const t = introText({ firstName: 'Sam', clinicName: 'Calm Float', interest: 'Float', bookingUrl: BOOK });
    expect(t).toContain('Sam');
    expect(t).toContain('Calm Float');
    expect(t).toContain('automated assistant');
    expect(t).toContain(BOOK);
    expect(t).toMatch(/Reply STOP to opt out\.$/);
    expect(introText({ firstName: 'Sam', clinicName: 'Calm Float', hasQuestion: true })).toContain('Answering your question');
    expect(isAuMobile('+61491570006')).toBe(true);
    expect(isAuMobile('+61730001234')).toBe(false);
  });

  it('FAQ answers with blanks or claims cannot be approved', () => {
    expect(hasPlaceholder('[Your prices]')).toBe(true);
    expect(approvalProblem('[Your prices]')).toMatch(/brackets/);
    expect(approvalProblem('Guaranteed to cure pain')).toMatch(/reword/);
    expect(approvalProblem('A session is $55.')).toBeNull();
  });
});

describe('Mobile Message', () => {
  it('verifies webhook signatures (their published test vector)', () => {
    const base = { secret: 'abc123', timestamp: '1754640000', rawBody: '{"test":1}', now: 1754640000 * 1000 };
    const sig = '52344b9592722e0241d82036e0920f4286bc0d47ba4624c5a1588193490a1efb';
    expect(verifySignature({ ...base, signature: sig })).toBe(true);
    expect(verifySignature({ ...base, signature: sig.replace('5', '6') })).toBe(false);
    expect(verifySignature({ ...base, rawBody: '{"test":2}', signature: sig })).toBe(false);
    expect(verifySignature({ ...base, signature: sig, now: (1754640000 + 400) * 1000 })).toBe(false);
    expect(verifySignature({ ...base, signature: null })).toBe(false);
  });

  it('reads inbound, unsubscribe and status webhooks', () => {
    const inbound = parseWebhook({ to: '61400000010', sender: '61491570006', message: 'Hi there', received_at: '2026-03-08 14:35:00', type: 'inbound', original_message_id: '' });
    expect(inbound).toMatchObject({ kind: 'inbound', from: '+61491570006', text: 'Hi there' });
    expect(inbound && 'receivedAt' in inbound && inbound.receivedAt.toISOString()).toBe('2026-03-08T14:35:00.000Z');
    expect(parseWebhook({ sender: '0491570006', message: 'STOP', type: 'unsubscribe', received_at: '2026-03-08 14:35:00' })).toMatchObject({ kind: 'unsubscribe', from: '+61491570006' });
    expect(parseWebhook({ status: 'delivered', message_id: 'm1', custom_ref: 'r1', received_at: '2026-03-08 14:35:00' })).toMatchObject({ kind: 'status', providerId: 'm1', status: 'delivered' });
    expect(parseWebhook({ status: 'weird', message_id: 'm1' })).toBeNull();
    expect(parseWebhook({ type: 'inbound', sender: 'nope' })).toBeNull();
    expect(parseWebhook('junk')).toBeNull();
    expect(fromProviderNumber('61491570006')).toBe('+61491570006');
    expect(fromProviderNumber('0491570006')).toBe('+61491570006');
    expect(fromProviderNumber('61730001234')).toBeNull();
    // The same webhook delivered twice gets the same dedupe key.
    const again = parseWebhook({ to: '61400000010', sender: '61491570006', message: 'Hi there', received_at: '2026-03-08 14:35:00', type: 'inbound' });
    expect(again && 'dedupeKey' in again && inbound && 'dedupeKey' in inbound && again.dedupeKey === inbound.dedupeKey).toBe(true);
  });

  it('sends through the API and reads the result', async () => {
    const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
    const reply = (status: number, body: unknown) => async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
      calls.push({ url, init });
      return { status, json: async () => body };
    };
    const creds = { username: 'u', password: 'p', number: '61400000010' };
    const ok = await mobileMessageSender(creds, reply(200, { status: 'complete', results: [{ status: 'success', message_id: 'abc' }] })).send({ to: '+61491570006', message: 'Hi', customRef: 'm-1' });
    expect(ok).toEqual({ ok: true, providerId: 'abc', test: false });
    expect(calls[0].url).toBe('https://api.mobilemessage.com.au/v1/messages');
    expect(calls[0].init.headers.Authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(calls[0].init.headers['Idempotency-Key']).toBe('m-1');
    expect(JSON.parse(calls[0].init.body).messages[0]).toEqual({ to: '61491570006', message: 'Hi', sender: '61400000010', custom_ref: 'm-1' });
    expect(await mobileMessageSender(creds, reply(200, { results: [{ status: 'blocked' }] })).send({ to: '+61491570006', message: 'Hi', customRef: 'm-2' })).toMatchObject({ ok: false, blocked: true });
    expect(await mobileMessageSender(creds, reply(401, {})).send({ to: '+61491570006', message: 'Hi', customRef: 'm-3' })).toMatchObject({ ok: false, error: expect.stringMatching(/username or password/) });
  });
});

/** A fake Claude client: plays back tool calls in order and records each request. */
function fakeAi(replies: (Record<string, unknown> | Error)[]) {
  const calls: Record<string, unknown>[] = [];
  const client: TextbackClient = {
    messages: {
      create: (async (params: Record<string, unknown>) => {
        calls.push(structuredClone(params));
        const r = replies.shift();
        if (!r) throw new Error('no more fake replies');
        if (r instanceof Error) throw r;
        const name = (params.tool_choice as { name: string }).name;
        return { content: [{ type: 'tool_use', id: 't1', name, input: r }], stop_reason: 'tool_use' };
      }) as never,
    },
  };
  return { client, calls };
}

describe('AI draft and second check', () => {
  const ctx = { clinicName: 'Calm Float', firstName: 'Sam', faqs: [{ question: 'Price?', answer: '$55' }], bookingUrl: BOOK, hoursText: null };

  it('builds alternating turns that start with the client', () => {
    expect(toMessages([{ from: 'clinic', text: 'Hi Sam' }, { from: 'client', text: 'Price?' }, { from: 'client', text: 'And parking?' }], 'Sam'))
      .toEqual([{ role: 'user', content: '[Sam]: Price?\nAnd parking?' }]);
  });

  it('drafts from the FAQ with a forced tool call, and never sends the phone number', async () => {
    const { client, calls } = fakeAi([{ action: 'reply', message: 'A session is $55.', include_booking_link: true }]);
    const d = await draftReply({ ...ctx, history: [{ from: 'client', text: 'How much?' }] }, client, {});
    expect(d).toEqual({ action: 'reply', message: 'A session is $55.', includeBookingLink: true });
    expect(calls[0].tool_choice).toEqual({ type: 'tool', name: 'send_reply' });
    expect(calls[0].model).toBe('claude-haiku-5-5');
    expect(String(calls[0].system)).toContain('$55');
    expect(JSON.stringify(calls[0])).not.toMatch(/\+614/);
  });

  it('hands off when the AI says so, or gives nothing usable', async () => {
    expect(await draftReply({ ...ctx, history: [{ from: 'client', text: 'x' }] }, fakeAi([{ action: 'handoff', handoff_reason: 'Not in FAQ' }]).client, {}))
      .toEqual({ action: 'handoff', reason: 'Not in FAQ' });
    expect(await draftReply({ ...ctx, history: [{ from: 'client', text: 'x' }] }, fakeAi([{ action: 'reply' }]).client, {})).toMatchObject({ action: 'handoff' });
    expect(await draftReply({ ...ctx, history: [{ from: 'clinic', text: 'x' }] }, fakeAi([]).client, {})).toMatchObject({ action: 'handoff' });
  });

  it('second check passes or fails a draft', async () => {
    expect(await reviewDraft({ draft: 'A session is $55.', faqs: ctx.faqs, clinicName: 'Calm Float' }, fakeAi([{ ok: true }]).client, {})).toEqual({ ok: true });
    expect(await reviewDraft({ draft: 'Only $40 today!', faqs: ctx.faqs, clinicName: 'Calm Float' }, fakeAi([{ ok: false, problem: 'price not in FAQ' }]).client, {}))
      .toEqual({ ok: false, problem: 'price not in FAQ' });
  });
});

// ── Against the seeded demo DB ──

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let hbot: string;
let widgetId: string;

/** Records what would have been texted. */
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

function depsFor(ai: TextbackClient | null, sender: SmsSender): Deps {
  return { withDb: <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn), ai, sender, env: {} };
}
const asClinic = <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn);

/** A fresh mobile per test (test DB only: the recorder never texts anyone). */
function uniqueMobile() {
  return `0499 ${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
}
function enquiry(over: Partial<Enquiry> = {}): Enquiry {
  return {
    firstName: 'Textie', lastName: 'Test', phone: uniqueMobile(), email: '', interest: '50 min session', message: '',
    marketingConsent: false, smsConsent: true, pageUrl: null, referrer: null, ip: null, ...over,
  };
}
async function enquire(over: Partial<Enquiry> = {}) {
  const e = enquiry(over);
  const r = await asClinic((db) => saveEnquiry(db, { clinicId: hbot, clinicName: 'Hyperbaric O2 Health (Demo)', widgetId }, e));
  if (!r.ok) throw new Error(r.error);
  return { clientId: r.clientId, phone: e.phone };
}
async function textsFor(clientId: string) {
  return asClinic((db) => db.query<{ direction: string; body: string; status: string; author: string; flags: string[] }>(
    `SELECT direction, body, status, author, flags FROM messages WHERE client_id = $1 AND conversation_id IS NOT NULL ORDER BY created_at, id`, [clientId],
  ));
}
async function convFor(clientId: string) {
  return asClinic((db) => db.one<{ id: string; status: string; handoff_reason: string | null }>(
    `SELECT id, status, handoff_reason FROM conversations WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`, [clientId],
  ));
}
const e164 = (local: string) => `+61${local.replace(/\D/g, '').slice(1)}`;
const inbound = (from: string, text: string, kind: 'inbound' | 'unsubscribe' = 'inbound') => ({
  kind, from: e164(from), to: '61400000010', text, receivedAt: new Date(), dedupeKey: `t:${Date.now()}:${Math.random()}`,
});

d('text-back flow (demo DB, crm_app role)', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    widgetId = (await admin.query(`SELECT id FROM web_widgets WHERE clinic_id = $1 AND type = 'form'`, [hbot])).rows[0].id;
    await admin.end();
  });
  afterAll(async () => pool().end());

  it('texts a new enquirer and answers their question from the FAQ', async () => {
    const { clientId, phone } = await enquire({ message: 'How much is a session?' });
    const consent = await asClinic((db) => db.one<{ status: string; wording_shown: string }>(
      `SELECT status, wording_shown FROM consents WHERE client_id = $1 AND purpose = 'enquiry_sms' ORDER BY captured_at DESC LIMIT 1`, [clientId]));
    expect(consent).toMatchObject({ status: 'granted', wording_shown: expect.stringContaining('automated assistant') });

    const { sent, sender } = recorder();
    const ai = fakeAi([{ action: 'reply', message: 'A 30 minute session is $55 and 50 minutes is $105.', include_booking_link: true }, { ok: true }]);
    const r = await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender));
    expect(r.started).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0].to).toBe(e164(phone));
    expect(sent[0].message).toMatch(/Hi Textie.*automated assistant.*Reply STOP/);
    expect(sent[1].message).toBe('A 30 minute session is $55 and 50 minutes is $105. Book here: https://example.com/book/hyperbaric-demo');
    // The AI saw the form question, but not the phone number.
    expect(JSON.stringify(ai.calls[0].messages)).toContain('How much is a session?');
    expect(JSON.stringify(ai.calls)).not.toContain(e164(phone));
    const texts = await textsFor(clientId);
    expect(texts.map((t) => [t.direction, t.author, t.status])).toEqual([['out', 'ai', 'sent'], ['in', 'client', 'received'], ['out', 'ai', 'sent']]);
    expect((await convFor(clientId))?.status).toBe('ai');

    // Calling it again (e.g. a retried job) doesn't text twice.
    expect(await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender))).toMatchObject({ started: false });
    expect(sent).toHaveLength(2);
  });

  it('only texts people who ticked the box, with a mobile', async () => {
    const { sender, sent } = recorder();
    const a = await enquire({ smsConsent: false });
    expect(await startEnquiryTextBack(hbot, a.clientId, depsFor(null, sender))).toEqual({ started: false, reason: 'no_consent' });
    const b = await enquire({ phone: '', email: `t${Date.now()}@example.com`, smsConsent: false });
    expect(await startEnquiryTextBack(hbot, b.clientId, depsFor(null, sender))).toEqual({ started: false, reason: 'no_mobile' });
    expect(sent).toHaveLength(0);
  });

  it('STOP opts out of every text and closes the conversation', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, depsFor(null, sender));
    expect(sent).toHaveLength(1);
    expect(await handleInbound(hbot, inbound(phone, 'Stop'), depsFor(null, sender))).toBe('opted_out');
    expect((await convFor(clientId))?.status).toBe('closed');
    const withdrawn = await asClinic((db) => db.query<{ purpose: string }>(
      `SELECT DISTINCT purpose FROM consents WHERE client_id = $1 AND channel = 'sms' AND status = 'withdrawn' ORDER BY purpose`, [clientId]));
    expect(withdrawn.map((x) => x.purpose)).toEqual(['enquiry_sms', 'marketing', 'transactional']);
    expect(sent).toHaveLength(1); // no reply to STOP
  });

  it('hands health questions to staff without asking the AI', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    const ai = fakeAi([]);
    await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender));
    expect(await handleInbound(hbot, inbound(phone, 'Is it ok if I am pregnant?'), depsFor(ai.client, sender))).toBe('handoff');
    expect(ai.calls).toHaveLength(0);
    expect(await convFor(clientId)).toMatchObject({ status: 'handoff', handoff_reason: 'Health or clinical question' });
    expect(sent[sent.length - 1].message).toMatch(/Good question for our team/);
    const task = await asClinic((db) => db.one<{ title: string }>(`SELECT title FROM tasks WHERE client_id = $1 AND origin = 'ai'`, [clientId]));
    expect(task?.title).toMatch(/Text back Textie: Health or clinical question/);
    // While a person has it, more texts are stored but the AI stays quiet.
    expect(await handleInbound(hbot, inbound(phone, 'Hello?'), depsFor(ai.client, sender))).toBe('stored');
    expect(ai.calls).toHaveLength(0);
  });

  it('holds an AI draft with an outcome claim, and hands over instead', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    const ai = fakeAi([{ action: 'reply', message: 'Our sessions heal sports injuries fast!' }]);
    await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender));
    expect(await handleInbound(hbot, inbound(phone, 'What do you do there?'), depsFor(ai.client, sender))).toBe('held');
    expect(sent.some((s) => /heal/.test(s.message))).toBe(false);
    const held = (await textsFor(clientId)).find((t) => t.status === 'rejected');
    expect(held).toMatchObject({ author: 'ai', flags: ['held_by_guard'] });
    expect((await convFor(clientId))?.status).toBe('handoff');
  });

  it('a failed second check also holds the draft', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    const ai = fakeAi([{ action: 'reply', message: 'Sessions are $20 this week.' }, { ok: false, problem: 'price not in FAQ' }]);
    await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender));
    expect(await handleInbound(hbot, inbound(phone, 'Any specials?'), depsFor(ai.client, sender))).toBe('held');
    expect(sent.some((s) => s.message.includes('$20'))).toBe(false);
    expect((await convFor(clientId))?.handoff_reason).toMatch(/price not in FAQ/);
  });

  it('ignores a webhook delivered twice, and logs texts from unknown numbers as a to-do', async () => {
    const { clientId, phone } = await enquire();
    const { sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, depsFor(null, sender));
    const ev = inbound(phone, 'Thanks');
    await handleInbound(hbot, ev, depsFor(null, sender));
    expect(await handleInbound(hbot, ev, depsFor(null, sender))).toBe('duplicate');
    expect(await handleInbound(hbot, inbound('0491 579 999', 'Who is this?'), depsFor(null, sender))).toBe('unknown_sender');
  });

  it('a staff reply silences the AI for 24 hours', async () => {
    const { clientId, phone } = await enquire();
    const { sent, sender } = recorder();
    const ai = fakeAi([]);
    await startEnquiryTextBack(hbot, clientId, depsFor(ai.client, sender));
    const conv = (await convFor(clientId))!;
    const owner = await asClinic((db) => db.one<{ user_id: string }>(`SELECT user_id FROM memberships WHERE role = 'owner' LIMIT 1`));
    expect(await staffReply(hbot, owner!.user_id, conv.id, 'Hi, Matt here, happy to help', depsFor(ai.client, sender))).toEqual({ ok: true });
    expect(sent[sent.length - 1].message).toBe('Hi, Matt here, happy to help');
    expect(await handleInbound(hbot, inbound(phone, 'Great, what time?'), depsFor(ai.client, sender))).toBe('skipped');
    expect(ai.calls).toHaveLength(0);
    expect(await runTurn(hbot, conv.id, depsFor(ai.client, sender))).toBe('skipped');
  });

  it('without the AI switched on, replies go to staff', async () => {
    const { clientId, phone } = await enquire();
    const { sender } = recorder();
    await startEnquiryTextBack(hbot, clientId, depsFor(null, sender));
    expect(await handleInbound(hbot, inbound(phone, 'How much?'), depsFor(null, sender))).toBe('handoff');
    expect((await convFor(clientId))?.handoff_reason).toMatch(/AI replies aren’t switched on/);
  });

  it('conversations stay inside their clinic', async () => {
    const other = await withTenant({ clinicId: '00000000-0000-0000-0000-000000000000', userId: null }, (db) =>
      db.one<{ n: number }>(`SELECT count(*)::int AS n FROM conversations`));
    expect(other?.n).toBe(0);
  });
});
