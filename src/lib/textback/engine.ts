/**
 * AI text-back, phase 1: texts a new website enquirer within seconds, answers
 * their questions from the clinic's approved FAQ and invites them to book.
 *
 * Flow
 * 1. The enquiry form saves the enquiry (website/intake.ts). If the person
 *    ticked “text me a reply” and the clinic has text-back on, we send the
 *    intro text, and if they asked a question, an AI answer straight after.
 * 2. Their replies arrive by webhook (api/inbound/sms). STOP opts them out of
 *    every text at once. Everything else goes to runTurn().
 * 3. runTurn() hands over to staff for anything the AI mustn't answer
 *    (guard.ts), otherwise drafts a reply, checks it twice, and sends it.
 *
 * No database transaction is held while the AI thinks or the SMS provider
 * answers: each step opens its own short one through deps.withDb.
 */
import { audit } from '../audit';
import { withTenant, type Db } from '../db';
import { aiClient, draftReply, reviewDraft, type ChatLine, type TextbackClient } from './ai';
import {
  checkDraft, classifyInbound, handoffText, HANDOFF_LABELS, introText, isAuMobile, MAX_AI_MESSAGES, STAFF_PAUSE_HOURS,
  withBookingLink, wantsToBook, bookingLinkText, BOOKING_LINK_REPEAT_MINUTES, type InboundKind,
} from './guard';
import { senderFor, type InboundEvent, type SmsSender } from './sms';
import { closeNeedsReply, raiseNeedsReply } from '../tasks';

export { SMS_CONSENT_WORDING } from './consent';

export interface Deps {
  /** Opens a short tenant transaction for this clinic. */
  withDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>;
  /** Claude client, or null when AI replies aren't switched on. */
  ai: TextbackClient | null;
  /** Override the clinic's sender (tests). */
  sender?: SmsSender;
  env?: Record<string, string | undefined>;
}

/** Deps for background work: system actor, the clinic's own SMS account, the real AI. */
export function systemDeps(clinicId: string): Deps {
  return { withDb: (fn) => withTenant({ clinicId, userId: null }, fn), ai: aiClient() };
}

interface Settings {
  enabled: boolean;
  clinic_name: string;
  sign_off: string | null;
  hours_text: string | null;
  booking_url: string | null;
}

export async function loadSettings(db: Db): Promise<Settings | null> {
  return db.one<Settings>(
    `SELECT coalesce(t.enabled, false) AS enabled, c.name AS clinic_name, t.sign_off, t.hours_text,
            nullif(c.brand->>'booking_url', '') AS booking_url
     FROM clinics c LEFT JOIN textback_settings t ON t.clinic_id = c.id WHERE c.id = app_clinic_id()`,
  );
}

async function latestConsent(db: Db, clientId: string, purpose: string): Promise<string | null> {
  const r = await db.one<{ status: string }>(
    `SELECT status FROM consents WHERE client_id = $1 AND channel = 'sms' AND purpose = $2
     ORDER BY captured_at DESC, created_at DESC LIMIT 1`, [clientId, purpose],
  );
  return r?.status ?? null;
}

/** Has this person said no to texts (STOP, or recorded by staff)? */
export async function smsOptedOut(db: Db, clientId: string): Promise<boolean> {
  // The newest SMS yes/no wins, so ticking the box on a new enquiry after an old STOP counts as a fresh yes.
  const r = await db.one<{ status: string }>(
    `SELECT status FROM consents WHERE client_id = $1 AND channel = 'sms' AND purpose IN ('enquiry_sms','transactional')
     ORDER BY captured_at DESC, created_at DESC LIMIT 1`, [clientId],
  );
  return r?.status === 'withdrawn';
}

export async function openConversation(db: Db, clientId: string) {
  return db.one<{ id: string; status: 'ai' | 'handoff'; ai_paused_until: Date | null }>(
    `SELECT id, status, ai_paused_until FROM conversations WHERE client_id = $1 AND status <> 'closed'`, [clientId],
  );
}

export async function insertOut(db: Db, a: { clinicId: string; clientId: string; conversationId: string; body: string; author: 'ai' | 'staff'; userId?: string | null }) {
  const m = await db.one<{ id: string }>(
    `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, author_user_id, scheduled_for, created_at)
     VALUES ($1, $2, 'sms', 'out', $3, 'transactional', 'queued', $4, $5, $6, now(), clock_timestamp()) RETURNING id`,
    [a.clinicId, a.clientId, a.body, a.conversationId, a.author, a.userId ?? null],
  );
  return m!.id;
}

export async function insertIn(db: Db, a: { clinicId: string; clientId: string; conversationId: string | null; body: string; providerId?: string | null; flags?: string[]; at?: Date }) {
  await db.query(
    `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, provider_id, flags, created_at, sent_at)
     VALUES ($1, $2, 'sms', 'in', $3, 'transactional', 'received', $4, 'client', $5, $6, coalesce($7, clock_timestamp()), coalesce($7, clock_timestamp()))`,
    [a.clinicId, a.clientId, a.body, a.conversationId, a.providerId ?? null, a.flags ?? [], a.at ?? null],
  );
  if (a.conversationId) await db.query(`UPDATE conversations SET last_inbound_at = now() WHERE id = $1`, [a.conversationId]);
}

/** Sends a queued message through the clinic's SMS account (or test mode) and records the outcome. */
export async function deliver(messageId: string, deps: Deps): Promise<boolean> {
  const loaded = await deps.withDb(async (db) => {
    const m = await db.one<{ body: string; phone_e164: string | null }>(
      `SELECT m.body, c.phone_e164 FROM messages m JOIN clients c ON c.id = m.client_id
       WHERE m.id = $1 AND m.status = 'queued' FOR UPDATE OF m SKIP LOCKED`, [messageId],
    );
    if (!m) return null;
    // Claim it before calling the SMS provider, so a second runner (an overlapping
    // scheduler run, a retry) finds nothing to send and the client gets one text.
    await db.query(`UPDATE messages SET status = 'sent' WHERE id = $1`, [messageId]);
    return { m, sender: deps.sender ?? (await senderFor(db)) };
  });
  if (!loaded) return false;
  const { m, sender } = loaded;
  const res = isAuMobile(m.phone_e164)
    ? await sender.send({ to: m.phone_e164, message: m.body, customRef: messageId })
    : ({ ok: false, error: 'No Australian mobile number on file.' } as const);
  await deps.withDb(async (db) => {
    if (res.ok) {
      await db.query(
        `UPDATE messages SET status = 'sent', sent_at = now(), provider_id = $2, error = NULL,
                flags = CASE WHEN $3 THEN array_append(flags, 'test_mode') ELSE flags END WHERE id = $1`,
        [messageId, res.providerId, res.test],
      );
    } else {
      await db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [messageId, res.error.slice(0, 300)]);
    }
  });
  return res.ok;
}

/** Records an SMS opt-out on every SMS purpose, closes the conversation. */
export async function recordSmsOptOut(db: Db, a: { clinicId: string; clientId: string; via: 'sms_reply' | 'staff'; wording: string }) {
  for (const purpose of ['enquiry_sms', 'transactional', 'marketing']) {
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at, withdrawn_at)
       VALUES ($1, $2, 'sms', $3, 'withdrawn', $4, $5, clock_timestamp(), clock_timestamp())`,
      [a.clinicId, a.clientId, purpose, a.wording, a.via],
    );
  }
  await db.query(`UPDATE conversations SET status = 'closed' WHERE client_id = $1 AND status <> 'closed'`, [a.clientId]);
  // Drafts waiting for approval would now break the opt-out.
  await db.query(`UPDATE messages SET status = 'rejected' WHERE client_id = $1 AND channel = 'sms' AND status IN ('pending_approval','queued')`, [a.clientId]);
  await audit(db, { clinicId: a.clinicId, userId: null, actorKind: a.via === 'staff' ? 'user' : 'system', action: 'textback.opted_out', entity: 'client', entityId: a.clientId });
}

export type StartResult =
  | { started: true; conversationId: string }
  | { started: false; reason: 'off' | 'no_mobile' | 'no_consent' | 'opted_out' | 'already_open' | 'not_found' };

/**
 * After a website enquiry: send the intro text, then answer their question.
 * Safe to call more than once for the same enquiry.
 */
export async function startEnquiryTextBack(clinicId: string, clientId: string, deps: Deps): Promise<StartResult> {
  const prep = await deps.withDb(async (db) => {
    const st = await loadSettings(db);
    if (!st?.enabled) return { result: { started: false, reason: 'off' } as StartResult };
    const c = await db.one<{ first_name: string; phone_e164: string | null }>(
      `SELECT first_name, phone_e164 FROM clients WHERE id = $1 AND deleted_at IS NULL`, [clientId],
    );
    if (!c) return { result: { started: false, reason: 'not_found' } as StartResult };
    if (!isAuMobile(c.phone_e164)) return { result: { started: false, reason: 'no_mobile' } as StartResult };
    if (await smsOptedOut(db, clientId)) return { result: { started: false, reason: 'opted_out' } as StartResult };
    if ((await latestConsent(db, clientId, 'enquiry_sms')) !== 'granted') return { result: { started: false, reason: 'no_consent' } as StartResult };

    const sub = await db.one<{ id: string; interest: string | null; message: string | null; removed: boolean }>(
      `SELECT id, payload->>'interest' AS interest, payload->>'message' AS message,
              coalesce((payload->>'message_removed')::boolean, false) AS removed
       FROM form_submissions WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`, [clientId],
    );
    // Don't answer the same enquiry twice (e.g. the form was submitted twice).
    if (sub && await db.one(`SELECT 1 FROM messages WHERE client_id = $1 AND $2 = ANY(flags)`, [clientId, `form:${sub.id}`])) {
      return { result: { started: false, reason: 'already_open' } as StartResult };
    }
    const question = sub?.message?.trim() || null;

    const open = await openConversation(db, clientId);
    if (open) {
      // Already texting: their new question joins the same conversation.
      if (question) await insertIn(db, { clinicId, clientId, conversationId: open.id, body: question, flags: ['from_web_form', `form:${sub!.id}`] });
      return { result: { started: false, reason: 'already_open' } as StartResult, conversationId: open.id, runTurn: !!question && open.status === 'ai' };
    }

    const lead = await db.one<{ id: string }>(
      `SELECT l.id FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
       WHERE l.client_id = $1 AND NOT ps.is_won AND NOT ps.is_lost ORDER BY l.created_at DESC LIMIT 1`, [clientId],
    );
    const conv = await db.one<{ id: string }>(
      `INSERT INTO conversations (clinic_id, client_id, lead_id, trigger, status) VALUES ($1, $2, $3, 'enquiry', 'ai') RETURNING id`,
      [clinicId, clientId, lead?.id ?? null],
    );
    const intro = introText({
      firstName: c.first_name, clinicName: st.clinic_name, signOff: st.sign_off, interest: sub?.interest,
      bookingUrl: st.booking_url, hasQuestion: !!question || !!sub?.removed,
    });
    const introId = await insertOut(db, { clinicId, clientId, conversationId: conv!.id, body: intro, author: 'ai' });
    if (sub) await db.query(`UPDATE messages SET flags = array_append(flags, $2) WHERE id = $1`, [introId, `form:${sub.id}`]);
    if (!question && st.booking_url) await db.query(`UPDATE conversations SET booking_link_sent_at = now() WHERE id = $1`, [conv!.id]);
    if (question) await insertIn(db, { clinicId, clientId, conversationId: conv!.id, body: question, flags: ['from_web_form'] });
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'textback.started', entity: 'conversation', entityId: conv!.id, detail: { trigger: 'enquiry' } });
    return { result: { started: true, conversationId: conv!.id } as StartResult, conversationId: conv!.id, introId, runTurn: !!question, clinicalRemoved: !!sub?.removed && !question };
  });

  if ('introId' in prep && prep.introId) await deliver(prep.introId, deps);
  if ('clinicalRemoved' in prep && prep.clinicalRemoved && prep.conversationId) {
    await handoff(clinicId, prep.conversationId, 'clinical', HANDOFF_LABELS.clinical, deps);
  } else if ('runTurn' in prep && prep.runTurn && prep.conversationId) {
    await runTurn(clinicId, prep.conversationId, deps);
  }
  return prep.result;
}

/** Hands the conversation to staff: tells the person, adds a to-do, stops the AI. */
export async function handoff(clinicId: string, conversationId: string, kind: Exclude<InboundKind, 'stop'> | 'other', reason: string, deps: Deps): Promise<void> {
  const msgId = await deps.withDb(async (db) => {
    const conv = await db.one<{ client_id: string; lead_id: string | null; first_name: string }>(
      `UPDATE conversations cv SET status = 'handoff', handoff_reason = $2 FROM clients c
       WHERE cv.id = $1 AND c.id = cv.client_id AND cv.status = 'ai' RETURNING cv.client_id, cv.lead_id, c.first_name`,
      [conversationId, reason.slice(0, 200)],
    );
    if (!conv) return null;
    await raiseNeedsReply(db, { clinicId, clientId: conv.client_id, leadId: conv.lead_id, title: `Text back ${conv.first_name}: ${reason}`, channel: 'sms' });
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'textback.handoff', entity: 'conversation', entityId: conversationId, detail: { kind, reason } });
    return insertOut(db, { clinicId, clientId: conv.client_id, conversationId, body: handoffText(kind), author: 'ai' });
  });
  if (msgId) await deliver(msgId, deps);
}

export type TurnResult = 'sent' | 'handoff' | 'skipped' | 'held';

/** Answers the latest text in a conversation, if the AI is allowed to. */
export async function runTurn(clinicId: string, conversationId: string, deps: Deps): Promise<TurnResult> {
  const ctx = await deps.withDb(async (db) => {
    const st = await loadSettings(db);
    const conv = await db.one<{ client_id: string; status: string; ai_paused_until: Date | null; first_name: string }>(
      `SELECT cv.client_id, cv.status, cv.ai_paused_until, c.first_name FROM conversations cv JOIN clients c ON c.id = cv.client_id WHERE cv.id = $1`,
      [conversationId],
    );
    if (!st || !conv) return null;
    const msgs = await db.query<{ direction: 'in' | 'out'; body: string; author: string | null; status: string }>(
      `SELECT direction, body, author, status FROM messages WHERE conversation_id = $1 AND status <> 'rejected' ORDER BY created_at, id`, [conversationId],
    );
    const faqs = await db.query<{ question: string; answer: string }>(
      `SELECT question, answer FROM faq_cards WHERE approved_at IS NOT NULL ORDER BY position, created_at`,
    );
    return { st, conv, msgs, faqs };
  });
  if (!ctx) return 'skipped';
  const { st, conv, msgs, faqs } = ctx;
  if (!st.enabled || conv.status !== 'ai') return 'skipped';
  if (conv.ai_paused_until && new Date(conv.ai_paused_until) > new Date()) return 'skipped';
  const last = msgs[msgs.length - 1];
  if (!last || last.direction !== 'in') return 'skipped';

  const kind = classifyInbound(last.body);
  if (kind === 'stop') return 'skipped'; // handled when it arrived
  if (kind) {
    await handoff(clinicId, conversationId, kind, HANDOFF_LABELS[kind], deps);
    return 'handoff';
  }
  // They want to book: the booking link goes out even when the AI can't answer.
  const bookingIntent = !!st.booking_url && wantsToBook(last.body);
  const aiSent = msgs.filter((m) => m.direction === 'out' && m.author === 'ai').length;
  if (bookingIntent && (!deps.ai || !faqs.length)) return sendBookingLink(clinicId, conversationId, conv.first_name, deps);
  const stop = !deps.ai ? 'AI replies aren’t switched on yet'
    : !faqs.length ? 'No approved FAQ answers yet'
    : aiSent >= MAX_AI_MESSAGES ? 'Long conversation, over to the team'
    : null;
  if (stop) {
    await handoff(clinicId, conversationId, 'other', stop, deps);
    return 'handoff';
  }

  const history: ChatLine[] = msgs.map((m) => ({ from: m.direction === 'in' ? 'client' : 'clinic', text: m.body }));
  let draft;
  try {
    draft = await draftReply({ clinicName: st.clinic_name, firstName: conv.first_name, faqs, bookingUrl: st.booking_url, hoursText: st.hours_text, history }, deps.ai!, deps.env);
  } catch {
    if (bookingIntent) return sendBookingLink(clinicId, conversationId, conv.first_name, deps);
    await handoff(clinicId, conversationId, 'other', 'AI was unavailable', deps);
    return 'handoff';
  }
  if (draft.action === 'handoff') {
    await handoff(clinicId, conversationId, 'other', draft.reason, deps);
    return 'handoff';
  }
  const check = checkDraft(draft.message, st.booking_url);
  let problem = check.ok ? null : check.reasons.join(', ');
  if (check.ok) {
    try {
      const review = await reviewDraft({ draft: check.text, faqs, clinicName: st.clinic_name }, deps.ai!, deps.env);
      if (!review.ok) problem = review.problem;
    } catch {
      problem = 'second check was unavailable';
    }
  }
  if (problem || !check.ok) {
    // Keep the held draft (not sent) so the owner can see what the AI wanted to say.
    await deps.withDb((db) => db.query(
      `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, flags, error, created_at)
       VALUES ($1, $2, 'sms', 'out', $3, 'transactional', 'rejected', $4, 'ai', $5, $6, clock_timestamp())`,
      [clinicId, conv.client_id, draft.message.slice(0, 1000), conversationId, ['held_by_guard'], `Held: ${problem}`.slice(0, 300)],
    ));
    await handoff(clinicId, conversationId, 'other', `AI draft held (${problem})`, deps);
    return 'held';
  }

  const text = withBookingLink(check.text, st.booking_url, draft.includeBookingLink || bookingIntent);
  const msgId = await deps.withDb(async (db) => {
    // A person may have stepped in while the AI was thinking.
    const still = await db.one<{ ok: boolean }>(
      `SELECT (status = 'ai' AND (ai_paused_until IS NULL OR ai_paused_until <= now())) AS ok FROM conversations WHERE id = $1`, [conversationId],
    );
    if (!still?.ok) return null;
    if (st.booking_url && text.includes(st.booking_url)) await db.query(`UPDATE conversations SET booking_link_sent_at = now() WHERE id = $1`, [conversationId]);
    return insertOut(db, { clinicId, clientId: conv.client_id, conversationId, body: text, author: 'ai' });
  });
  if (!msgId) return 'skipped';
  await deliver(msgId, deps);
  return 'sent';
}

/**
 * They said they want to book: text the clinic's booking link (no AI needed).
 * If the link went out only minutes ago and they still want to book, they're
 * probably stuck, so a person takes over instead of sending it again.
 */
export async function sendBookingLink(clinicId: string, conversationId: string, firstName: string, deps: Deps): Promise<TurnResult> {
  const r = await deps.withDb(async (db) => {
    const st = await loadSettings(db);
    const conv = await db.one<{ client_id: string; recent: boolean; ok: boolean }>(
      `SELECT client_id,
              coalesce(booking_link_sent_at > now() - make_interval(mins => $2), false) AS recent,
              (status = 'ai' AND (ai_paused_until IS NULL OR ai_paused_until <= now())) AS ok
       FROM conversations WHERE id = $1`, [conversationId, BOOKING_LINK_REPEAT_MINUTES],
    );
    if (!st?.booking_url || !conv?.ok) return { r: 'skipped' as const };
    if (conv.recent) return { r: 'handoff' as const };
    await db.query(`UPDATE conversations SET booking_link_sent_at = now() WHERE id = $1`, [conversationId]);
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'textback.booking_link', entity: 'conversation', entityId: conversationId });
    return { r: 'sent' as const, id: await insertOut(db, { clinicId, clientId: conv.client_id, conversationId, body: bookingLinkText(firstName, st.booking_url), author: 'ai' }) };
  });
  if (r.r === 'handoff') {
    await handoff(clinicId, conversationId, 'other', 'Wants to book, link already sent', deps);
    return 'handoff';
  }
  if (r.r === 'sent') await deliver(r.id, deps);
  return r.r;
}

export type InboundResult = 'duplicate' | 'unknown_sender' | 'opted_out' | 'stored' | TurnResult;

/** A text from someone, via the SMS webhook (or typed as the client in test mode): stored, then answered. */
export async function handleInbound(clinicId: string, ev: InboundEvent, deps: Deps): Promise<InboundResult> {
  const step = await storeInbound(clinicId, ev, deps);
  if (step.r !== 'turn') return step.r;
  return runTurn(clinicId, step.convId, deps);
}

/** Stores an incoming text. r = 'turn' means the AI should answer conversation convId. */
export async function storeInbound(clinicId: string, ev: InboundEvent, deps: Deps): Promise<
  { r: 'duplicate' | 'unknown_sender' | 'opted_out' | 'stored' } | { r: 'turn'; convId: string }
> {
  return deps.withDb(async (db) => {
    if (await db.one(`SELECT 1 FROM messages WHERE provider_id = $1`, [ev.dedupeKey])) return { r: 'duplicate' as const };
    const client = await db.one<{ id: string; first_name: string }>(
      `SELECT id, first_name FROM clients WHERE phone_e164 = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [ev.from],
    );
    if (!client) {
      await raiseNeedsReply(db, { clinicId, clientId: null, title: `Text from a number not in the CRM (ending ${ev.from.slice(-3)}): “${ev.text.slice(0, 80)}”`, channel: 'sms' });
      return { r: 'unknown_sender' as const };
    }
    const open = await openConversation(db, client.id);
    if (ev.kind === 'unsubscribe' || classifyInbound(ev.text) === 'stop') {
      await insertIn(db, { clinicId, clientId: client.id, conversationId: open?.id ?? null, body: ev.text || 'STOP', providerId: ev.dedupeKey, at: ev.receivedAt });
      await recordSmsOptOut(db, { clinicId, clientId: client.id, via: 'sms_reply', wording: `Replied “${(ev.text || 'STOP').slice(0, 40)}” by SMS` });
      return { r: 'opted_out' as const };
    }
    const st = await loadSettings(db);
    let convId = open?.id ?? null;
    let status = open?.status ?? null;
    if (!convId) {
      status = st?.enabled ? 'ai' : 'handoff';
      const c = await db.one<{ id: string }>(
        `INSERT INTO conversations (clinic_id, client_id, trigger, status, handoff_reason) VALUES ($1, $2, 'inbound', $3, $4) RETURNING id`,
        [clinicId, client.id, status, status === 'handoff' ? 'Text-back is off' : null],
      );
      convId = c!.id;
    }
    await insertIn(db, { clinicId, clientId: client.id, conversationId: convId, body: ev.text, providerId: ev.dedupeKey, at: ev.receivedAt });
    if (status !== 'ai') {
      // A person is handling it: make sure their needs-a-reply item is open (one per person).
      const open = await db.one(`SELECT 1 FROM tasks WHERE client_id = $1 AND kind = 'needs_reply' AND done_at IS NULL`, [client.id]);
      if (!open) await raiseNeedsReply(db, { clinicId, clientId: client.id, title: `Text back ${client.first_name}: new text`, channel: 'sms' });
      return { r: 'stored' as const };
    }
    return { r: 'turn' as const, convId: convId! };
  });
}

// ── Staff actions ──

/** A staff reply in the conversation. Silences the AI there for STAFF_PAUSE_HOURS. */
export async function staffReply(clinicId: string, userId: string, conversationId: string, text: string, deps: Deps): Promise<{ ok: true } | { ok: false; error: string }> {
  const body = text.trim();
  if (!body) return { ok: false, error: 'Type a message first.' };
  if (body.length > 600) return { ok: false, error: 'Keep texts under 600 characters.' };
  const msgId = await deps.withDb(async (db) => {
    const conv = await db.one<{ client_id: string }>(
      `UPDATE conversations SET ai_paused_until = greatest(coalesce(ai_paused_until, now()), now() + make_interval(hours => $2))
       WHERE id = $1 AND status <> 'closed' RETURNING client_id`,
      [conversationId, STAFF_PAUSE_HOURS],
    );
    if (!conv) return { error: 'This conversation is closed.' };
    if (await smsOptedOut(db, conv.client_id)) return { error: 'They’ve opted out of texts.' };
    await audit(db, { clinicId, userId, action: 'textback.staff_reply', entity: 'conversation', entityId: conversationId });
    // They've had a reply from a person, so it no longer needs one.
    await closeNeedsReply(db, conv.client_id);
    return { id: await insertOut(db, { clinicId, clientId: conv.client_id, conversationId, body, author: 'staff', userId }) };
  });
  if ('error' in msgId) return { ok: false, error: msgId.error! };
  const sent = await deliver(msgId.id, deps);
  return sent ? { ok: true } : { ok: false, error: 'Saved, but the text didn’t send. See the error on the message.' };
}

/** Pause = the AI stays quiet until resumed. Resume = the AI answers the next text again. */
export async function setAiPaused(db: Db, a: { clinicId: string; userId: string; conversationId: string; paused: boolean }) {
  if (a.paused) {
    await db.query(`UPDATE conversations SET ai_paused_until = '9999-12-31' WHERE id = $1 AND status <> 'closed'`, [a.conversationId]);
  } else {
    await db.query(`UPDATE conversations SET ai_paused_until = NULL, status = 'ai', handoff_reason = NULL WHERE id = $1 AND status <> 'closed'`, [a.conversationId]);
  }
  await audit(db, { clinicId: a.clinicId, userId: a.userId, action: a.paused ? 'textback.paused' : 'textback.resumed', entity: 'conversation', entityId: a.conversationId });
}
