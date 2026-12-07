/**
 * AI text-back, phase 2: missed calls.
 *
 * A call forwarded to the clinic's Tendwise number counts as missed. We decide
 * what to do while Twilio waits for the greeting (decideMissedCall), answer
 * Twilio, then send the text (deliver). Voicemail details arrive later.
 *
 * Who gets what:
 * - New caller (or an enquirer who hasn't booked): the AI text. Their replies
 *   go to the same AI conversation as website enquiries.
 * - Existing client (has a booking): a plain "we'll call you back" text, and a
 *   to-do. The AI doesn't answer them; booking changes belong to the team.
 * - On the clinic's no-auto-text list, texted in the last 24 hours, opted out,
 *   private number, landline, or missed-call texts off: no text, a to-do.
 */
import { audit } from '../audit';
import { findClinicalWording } from '../clinical';
import type { Db } from '../db';
import { findClient } from '../fresha/import';
import { deliver, insertIn, insertOut, loadSettings, openConversation, smsOptedOut, type Deps } from './engine';
import { isAuMobile, knownCallerText, missedCallText } from './guard';
import { callerE164, isWithheld } from './voice';

export const NEW_CALLER_NAME = 'New caller';
/** No second automatic text to the same number within this many hours. */
export const REPEAT_HOURS = 24;

export type MissedOutcome = 'texted' | 'known' | 'no_text' | 'opted_out' | 'private' | 'landline' | 'off';

export const OUTCOME_LABELS: Record<MissedOutcome, string> = {
  texted: 'Texted by AI',
  known: 'Client: texted “we’ll call back”',
  no_text: 'No text (no-text list or texted today)',
  opted_out: 'No text (opted out)',
  private: 'Private number',
  landline: 'Landline, can’t text',
  off: 'Missed-call texts off',
};

export type MissedCall = { callSid: string; from: string | null; at?: Date };
export type MissedDecision = { outcome: MissedOutcome; messageId: string | null; clientId: string | null; duplicate: boolean };

/** +61491570156 → 0491 570 156; +61755501234 → 07 5550 1234. */
export const fmtNumber = (e164: string) => (/^\+614/.test(e164)
  ? e164.replace(/^\+61(4\d{2})(\d{3})(\d{3})$/, '0$1 $2 $3')
  : e164.replace(/^\+61(\d)(\d{4})(\d{4})$/, '0$1 $2 $3'));

export async function decideMissedCall(db: Db, clinicId: string, call: MissedCall): Promise<MissedDecision> {
  const seen = await db.one<{ outcome: MissedOutcome; client_id: string | null }>(
    `SELECT outcome, client_id FROM missed_calls WHERE call_sid = $1`, [call.callSid],
  );
  if (seen) return { outcome: seen.outcome, messageId: null, clientId: seen.client_id, duplicate: true };

  const st = await loadSettings(db);
  const mc = await db.one<{ missed_calls_enabled: boolean }>(`SELECT missed_calls_enabled FROM textback_settings`);
  const e164 = isWithheld(call.from) ? null : callerE164(call.from);
  const shown = e164 ? fmtNumber(e164) : 'a private number';

  const record = async (outcome: MissedOutcome, extra: { clientId?: string | null; conversationId?: string | null; task?: string | null } = {}) => {
    await db.query(
      `INSERT INTO missed_calls (clinic_id, call_sid, from_e164, client_id, conversation_id, outcome, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, coalesce($7, now()))`,
      [clinicId, call.callSid, e164, extra.clientId ?? null, extra.conversationId ?? null, outcome, call.at ?? null],
    );
    if (extra.task) {
      await db.query(`INSERT INTO tasks (clinic_id, title, client_id, origin, due_at) VALUES ($1, $2, $3, 'ai', now())`,
        [clinicId, extra.task.slice(0, 200), extra.clientId ?? null]);
    }
  };

  if (!e164) {
    await record(isWithheld(call.from) ? 'private' : 'landline', { task: `Missed call from ${isWithheld(call.from) ? 'a private number' : String(call.from ?? 'unknown').slice(0, 20)}` });
    return { outcome: isWithheld(call.from) ? 'private' : 'landline', messageId: null, clientId: null, duplicate: false };
  }

  const existingId = await findClient(db, { email: null, phoneE164: e164 });
  const existing = existingId ? await db.one<{ id: string; first_name: string; no_auto_text: boolean; bookings: number }>(
    `SELECT c.id, c.first_name, c.no_auto_text,
            (SELECT count(*)::int FROM bookings b WHERE b.client_id = c.id AND b.status <> 'cancelled') AS bookings
     FROM clients c WHERE c.id = $1`, [existingId],
  ) : null;
  const who = existing ? (existing.first_name === NEW_CALLER_NAME ? shown : existing.first_name) : shown;
  const callBack = `Call back ${who}: missed call`;

  if (!st?.enabled || !mc?.missed_calls_enabled) {
    await record('off', { clientId: existing?.id, task: callBack });
    return { outcome: 'off', messageId: null, clientId: existing?.id ?? null, duplicate: false };
  }
  if (!isAuMobile(e164)) {
    await record('landline', { clientId: existing?.id, task: callBack });
    return { outcome: 'landline', messageId: null, clientId: existing?.id ?? null, duplicate: false };
  }
  if (existing && await smsOptedOut(db, existing.id)) {
    await record('opted_out', { clientId: existing.id, task: callBack });
    return { outcome: 'opted_out', messageId: null, clientId: existing.id, duplicate: false };
  }
  const textedRecently = existing && await db.one(
    `SELECT 1 FROM messages WHERE client_id = $1 AND direction = 'out' AND channel = 'sms' AND status NOT IN ('rejected','failed','pending_approval')
       AND created_at > now() - make_interval(hours => $2)`, [existing.id, REPEAT_HOURS],
  );
  if (existing && (existing.no_auto_text || textedRecently)) {
    await record('no_text', { clientId: existing.id, task: callBack });
    return { outcome: 'no_text', messageId: null, clientId: existing.id, duplicate: false };
  }

  // Existing client: a plain text, and a person calls back. The AI stays out of it.
  if (existing && existing.bookings > 0) {
    const open = await openConversation(db, existing.id);
    let convId = open?.id;
    if (!convId) {
      convId = (await db.one<{ id: string }>(
        `INSERT INTO conversations (clinic_id, client_id, trigger, status, handoff_reason) VALUES ($1, $2, 'missed_call', 'handoff', 'Missed call from a client') RETURNING id`,
        [clinicId, existing.id],
      ))!.id;
    } else {
      await db.query(`UPDATE conversations SET status = 'handoff', handoff_reason = 'Missed call from a client' WHERE id = $1`, [convId]);
    }
    const messageId = await insertOut(db, { clinicId, clientId: existing.id, conversationId: convId, body: knownCallerText({ firstName: existing.first_name, clinicName: st.clinic_name }), author: 'ai' });
    await record('known', { clientId: existing.id, conversationId: convId, task: callBack });
    return { outcome: 'known', messageId, clientId: existing.id, duplicate: false };
  }

  // New caller, or someone who enquired but hasn't booked: the AI text.
  let clientId = existing?.id ?? null;
  if (!clientId) {
    clientId = (await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, phone, phone_e164, source) VALUES ($1, $2, $3, $4, 'Phone call') RETURNING id`,
      [clinicId, NEW_CALLER_NAME, fmtNumber(e164), e164],
    ))!.id;
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'client.created', entity: 'client', entityId: clientId, detail: { via: 'missed_call' } });
  }
  let leadId = (await db.one<{ id: string }>(
    `SELECT l.id FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
     WHERE l.client_id = $1 AND NOT ps.is_won AND NOT ps.is_lost LIMIT 1`, [clientId],
  ))?.id ?? null;
  if (!leadId) {
    const stage = await db.one<{ id: string }>(`SELECT id FROM pipeline_stages WHERE NOT is_won AND NOT is_lost ORDER BY position LIMIT 1`);
    if (stage) {
      leadId = (await db.one<{ id: string }>(
        `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source) VALUES ($1, $2, $3, 'Missed call') RETURNING id`, [clinicId, clientId, stage.id],
      ))!.id;
      await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'lead.created', entity: 'lead', entityId: leadId, detail: { via: 'missed_call' } });
    }
  }
  const open = await openConversation(db, clientId);
  const convId = open?.id ?? (await db.one<{ id: string }>(
    `INSERT INTO conversations (clinic_id, client_id, lead_id, trigger, status) VALUES ($1, $2, $3, 'missed_call', 'ai') RETURNING id`,
    [clinicId, clientId, leadId],
  ))!.id;
  const body = missedCallText({ clinicName: st.clinic_name, signOff: st.sign_off, bookingUrl: st.booking_url });
  const messageId = await insertOut(db, { clinicId, clientId, conversationId: convId, body, author: 'ai' });
  if (st.booking_url) await db.query(`UPDATE conversations SET booking_link_sent_at = now() WHERE id = $1`, [convId]);
  await record('texted', { clientId, conversationId: convId });
  await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'textback.started', entity: 'conversation', entityId: convId, detail: { trigger: 'missed_call' } });
  return { outcome: 'texted', messageId, clientId, duplicate: false };
}

/** Decide, then send. For background use and the test-mode button. */
export async function handleMissedCall(clinicId: string, call: MissedCall, deps: Deps): Promise<MissedDecision> {
  const d = await deps.withDb((db) => decideMissedCall(db, clinicId, call));
  if (d.messageId) await deliver(d.messageId, deps);
  return d;
}

/** The caller left a voicemail: Twilio's recording details, then (later) its transcript. */
export async function saveVoicemail(db: Db, clinicId: string, v: { callSid: string; recordingSid?: string | null; seconds?: number | null; transcript?: string | null }): Promise<boolean> {
  // Contact and booking details only: a transcript that reads as health details isn't kept.
  const raw = v.transcript?.trim() || null;
  const transcript = raw && findClinicalWording(raw).length ? '(Sounds like health details, so the transcript wasn’t saved. Listen to the recording.)' : raw;
  const row = await db.one<{ id: string; client_id: string | null; conversation_id: string | null }>(
    `UPDATE missed_calls SET recording_sid = coalesce($2, recording_sid), recording_seconds = coalesce($3, recording_seconds),
            voicemail_text = coalesce($4, voicemail_text)
     WHERE call_sid = $1 RETURNING id, client_id, conversation_id`,
    [v.callSid, v.recordingSid ?? null, v.seconds ?? null, transcript?.slice(0, 2000) ?? null],
  );
  if (!row) return false;
  if (transcript && row.client_id) {
    // Shown in the conversation; a person follows up (voicemails often carry details the AI mustn't handle).
    await insertIn(db, { clinicId, clientId: row.client_id, conversationId: row.conversation_id, body: `Voicemail: ${transcript.slice(0, 1000)}`, flags: ['voicemail'] });
    if (row.conversation_id) {
      await db.query(`UPDATE conversations SET status = 'handoff', handoff_reason = 'Left a voicemail' WHERE id = $1 AND status = 'ai'`, [row.conversation_id]);
    }
    const name = (await db.one<{ first_name: string }>(`SELECT first_name FROM clients WHERE id = $1`, [row.client_id]))?.first_name ?? 'caller';
    await db.query(`INSERT INTO tasks (clinic_id, title, client_id, origin, due_at) VALUES ($1, $2, $3, 'ai', now())`,
      [clinicId, `Voicemail from ${name}: “${transcript.slice(0, 80)}”`, row.client_id]);
  }
  return true;
}
