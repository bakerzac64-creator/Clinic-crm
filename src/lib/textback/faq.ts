/**
 * FAQ cards: the only facts the text-back AI may state. The owner writes or
 * edits each answer and approves it; editing an answer clears its approval.
 * Answers with outcome claims or clinical wording can't be approved.
 */
import { audit } from '../audit';
import type { Db } from '../db';
import { complianceFlags } from '../messaging/rules';

export const MAX_FAQ_CARDS = 40;

/** Starter questions for a recovery/wellness clinic. Answers are blanks for the owner to fill in. */
export const STARTER_FAQS: { question: string; answer: string }[] = [
  { question: 'How much is a session?', answer: '[Your session prices, e.g. 60 min $X, 90 min $Y]' },
  { question: 'Do you have packs or memberships?', answer: '[Your packs, what they cost, and how long they last]' },
  { question: 'How long does a first visit take?', answer: '[e.g. Allow 75 minutes: a short chat, then the session]' },
  { question: 'What should I wear or bring?', answer: '[e.g. Comfortable cotton clothes. We provide towels and water]' },
  { question: 'Where do I park?', answer: '[Parking directions]' },
  { question: 'What are your opening hours?', answer: '[Days and hours]' },
  { question: 'Can I book online?', answer: 'Yes, you can book any time using our online booking link.' },
  { question: 'What is your cancellation policy?', answer: '[e.g. Please give 24 hours notice to move or cancel]' },
  { question: 'Can I bring a friend or book together?', answer: '[Your answer]' },
  { question: 'Do you offer gift vouchers?', answer: '[Your answer]' },
];

/** A blank still has its [placeholder] in it. */
export function hasPlaceholder(answer: string): boolean {
  return /\[[^\]]+\]/.test(answer);
}

/** Why an answer can't be approved yet, or null. */
export function approvalProblem(answer: string): string | null {
  if (hasPlaceholder(answer)) return 'Fill in the part in [brackets] first.';
  const flags = complianceFlags(answer);
  if (flags.length) return `This answer ${flags.join(', ')}. The AI mustn’t say that by text, so reword it (or leave it for staff to answer).`;
  return null;
}

export type FaqCard = { id: string; question: string; answer: string; position: number; approved_at: Date | null };

export async function listFaqs(db: Db): Promise<FaqCard[]> {
  return db.query<FaqCard>(`SELECT id, question, answer, position, approved_at FROM faq_cards ORDER BY position, created_at`);
}

export async function addStarterFaqs(db: Db, clinicId: string, userId: string | null): Promise<number> {
  const have = new Set((await listFaqs(db)).map((f) => f.question.toLowerCase()));
  let pos = (await db.one<{ n: number }>(`SELECT coalesce(max(position), 0)::int AS n FROM faq_cards`))?.n ?? 0;
  let added = 0;
  for (const f of STARTER_FAQS) {
    if (have.has(f.question.toLowerCase())) continue;
    await db.query(`INSERT INTO faq_cards (clinic_id, question, answer, position) VALUES ($1, $2, $3, $4)`, [clinicId, f.question, f.answer, ++pos]);
    added++;
  }
  if (added) await audit(db, { clinicId, userId, action: 'textback.faq_changed', detail: { starter_added: added } });
  return added;
}

export type SaveFaq = { id?: string | null; question: string; answer: string; approve: boolean };

export async function saveFaq(db: Db, clinicId: string, userId: string, f: SaveFaq): Promise<{ ok: true; approved: boolean } | { ok: false; error: string }> {
  const question = f.question.trim();
  const answer = f.answer.trim();
  if (!question || !answer) return { ok: false, error: 'Add a question and an answer.' };
  if (question.length > 200) return { ok: false, error: 'Keep the question under 200 characters.' };
  if (answer.length > 600) return { ok: false, error: 'Keep the answer under 600 characters.' };
  const problem = f.approve ? approvalProblem(answer) : null;
  if (problem) return { ok: false, error: problem };

  if (f.id) {
    const old = await db.one<{ answer: string; question: string; approved_at: Date | null }>(`SELECT answer, question, approved_at FROM faq_cards WHERE id = $1`, [f.id]);
    if (!old) return { ok: false, error: 'That card no longer exists.' };
    const changed = old.answer !== answer || old.question !== question;
    // Approval sticks only while the words stay the same, unless they approve again now.
    const approve = f.approve || (!changed && !!old.approved_at);
    await db.query(
      `UPDATE faq_cards SET question = $2, answer = $3,
              approved_at = CASE WHEN $4 THEN coalesce(CASE WHEN $5 THEN NULL ELSE approved_at END, now()) ELSE NULL END,
              approved_by = CASE WHEN $4 THEN coalesce(CASE WHEN $5 THEN NULL ELSE approved_by END, $6::uuid) ELSE NULL END
       WHERE id = $1`,
      [f.id, question, answer, approve, changed, userId],
    );
    await audit(db, { clinicId, userId, action: approve && (changed || !old.approved_at) ? 'textback.faq_approved' : 'textback.faq_changed', entity: 'faq_card', entityId: f.id });
    return { ok: true, approved: approve };
  }
  const n = await db.one<{ n: number; max: number }>(`SELECT count(*)::int AS n, coalesce(max(position), 0)::int AS max FROM faq_cards`);
  if ((n?.n ?? 0) >= MAX_FAQ_CARDS) return { ok: false, error: `Up to ${MAX_FAQ_CARDS} cards.` };
  const row = await db.one<{ id: string }>(
    `INSERT INTO faq_cards (clinic_id, question, answer, position, approved_at, approved_by)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END, CASE WHEN $5 THEN $6::uuid END) RETURNING id`,
    [clinicId, question, answer, (n?.max ?? 0) + 1, f.approve, userId],
  );
  await audit(db, { clinicId, userId, action: f.approve ? 'textback.faq_approved' : 'textback.faq_changed', entity: 'faq_card', entityId: row!.id });
  return { ok: true, approved: f.approve };
}

export async function deleteFaq(db: Db, clinicId: string, userId: string, id: string): Promise<void> {
  await db.query(`DELETE FROM faq_cards WHERE id = $1`, [id]);
  await audit(db, { clinicId, userId, action: 'textback.faq_changed', entity: 'faq_card', entityId: id, detail: { deleted: true } });
}
