/**
 * Hooks for the AI phone assistant (Retell, not signed up yet). When it exists,
 * its webhook calls these two functions; nothing else about the phone side is
 * built. They mirror text-back:
 *
 * - wantsToBook: the caller wants to book. The assistant asks "Want me to text
 *   you our booking link?" and only on a yes (agreedToText) do we text it. The
 *   yes is recorded as a consent with the exact question asked (Spam Act).
 * - needsHuman: the caller asked something only the team can answer (health
 *   question, a person, booking change, complaint). A needs-a-reply to-do goes
 *   in the same list as text hand-overs, so the bell shows it.
 *
 * Contact details only: `summary` is a few words for the team, never a
 * transcript, and anything that reads as health details is replaced.
 */
import { audit } from '../audit';
import { findClinicalWording } from '../clinical';
import type { Db } from '../db';
import { findClient } from '../fresha/import';
import { raiseNeedsReply } from '../tasks';
import { deliver, insertOut, loadSettings, openConversation, smsOptedOut, type Deps } from '../textback/engine';
import { isAuMobile } from '../textback/guard';
import { NEW_CALLER_NAME } from '../textback/missed';

/** What the phone assistant asks before texting the link. Stored with the consent. */
export const PHONE_TEXT_LINK_QUESTION = 'Would you like me to text you our booking link so you can pick a time? (Asked by the AI phone assistant.)';

export type PhoneHookResult =
  | { done: 'texted_link'; clientId: string; messageId: string }
  | { done: 'needs_reply'; clientId: string | null; taskId: string }
  | { done: 'nothing'; reason: 'no_booking_link' | 'no_mobile' | 'not_agreed' | 'opted_out' };

function phoneLinkText(clinicName: string, url: string): string {
  return `Hi, it’s ${clinicName}, as promised on the phone. Book yourself in here: ${url} Reply STOP to opt out.`;
}

async function findOrAddCaller(db: Db, clinicId: string, e164: string): Promise<string> {
  const id = await findClient(db, { email: null, phoneE164: e164 });
  if (id) return id;
  const local = `0${e164.slice(3)}`;
  const c = await db.one<{ id: string }>(
    `INSERT INTO clients (clinic_id, first_name, phone, phone_e164, source) VALUES ($1, $2, $3, $4, 'Phone call') RETURNING id`,
    [clinicId, NEW_CALLER_NAME, local, e164],
  );
  await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'client.created', entity: 'client', entityId: c!.id, detail: { via: 'phone_ai' } });
  return c!.id;
}

/** The caller wants to book: text the clinic's booking link if they said yes to a text. */
export async function wantsToBook(clinicId: string, call: { callerE164: string | null; agreedToText: boolean; callId: string }, deps: Deps): Promise<PhoneHookResult> {
  const r = await deps.withDb(async (db): Promise<PhoneHookResult> => {
    const st = await loadSettings(db);
    if (!st?.booking_url) return { done: 'nothing', reason: 'no_booking_link' };
    if (!isAuMobile(call.callerE164)) return { done: 'nothing', reason: 'no_mobile' };
    if (!call.agreedToText) return { done: 'nothing', reason: 'not_agreed' };
    const clientId = await findOrAddCaller(db, clinicId, call.callerE164);
    if (await smsOptedOut(db, clientId)) return { done: 'nothing', reason: 'opted_out' };
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
       VALUES ($1, $2, 'sms', 'transactional', 'granted', $3, 'verbal', clock_timestamp())`,
      [clinicId, clientId, PHONE_TEXT_LINK_QUESTION],
    );
    const open = await openConversation(db, clientId);
    const convId = open?.id ?? (await db.one<{ id: string }>(
      `INSERT INTO conversations (clinic_id, client_id, trigger, status) VALUES ($1, $2, 'phone_ai', $3) RETURNING id`,
      [clinicId, clientId, st.enabled ? 'ai' : 'handoff'],
    ))!.id;
    const messageId = await insertOut(db, { clinicId, clientId, conversationId: convId, body: phoneLinkText(st.clinic_name, st.booking_url), author: 'ai' });
    await db.query(`UPDATE conversations SET booking_link_sent_at = now() WHERE id = $1`, [convId]);
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'phone_ai.booking_link', entity: 'client', entityId: clientId, detail: { callId: call.callId.slice(0, 80) } });
    return { done: 'texted_link', clientId, messageId };
  });
  if (r.done === 'texted_link') await deliver(r.messageId, deps);
  return r;
}

/** The caller needs a person: a needs-a-reply to-do (call them back). */
export async function needsHuman(clinicId: string, call: { callerE164: string | null; summary: string; callId: string }, deps: Deps): Promise<PhoneHookResult> {
  return deps.withDb(async (db): Promise<PhoneHookResult> => {
    const raw = call.summary.replace(/\s+/g, ' ').trim().slice(0, 120) || 'asked for the team';
    const summary = findClinicalWording(raw).length ? 'a health question (details not kept)' : raw;
    const clientId = call.callerE164 && /^\+61\d{9}$/.test(call.callerE164) ? await findOrAddCaller(db, clinicId, call.callerE164) : null;
    const name = clientId
      ? (await db.one<{ first_name: string }>(`SELECT first_name FROM clients WHERE id = $1`, [clientId]))!.first_name
      : 'a private number';
    const who = name === NEW_CALLER_NAME && call.callerE164 ? `0${call.callerE164.slice(3)}` : name;
    const taskId = await raiseNeedsReply(db, { clinicId, clientId, title: `Call back ${who} (phone assistant): ${summary}`, channel: 'phone_ai' });
    await audit(db, { clinicId, userId: null, actorKind: 'system', action: 'phone_ai.needs_reply', entity: 'task', entityId: taskId, detail: { callId: call.callId.slice(0, 80) } });
    return { done: 'needs_reply', clientId, taskId };
  });
}
