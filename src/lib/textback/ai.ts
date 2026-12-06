/**
 * The AI half of text-back: drafts one SMS reply from the clinic's approved
 * FAQ cards, then a second, independent check reads the draft for health
 * claims, medical advice or facts that aren't in the FAQ.
 *
 * The model sees the person's first name and the conversation, never their
 * phone number, surname or anything else on file. Uses ANTHROPIC_API_KEY;
 * TEXTBACK_MODEL overrides the model (a small, fast one by default: these are
 * short texts and cost matters per clinic).
 */
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_TEXTBACK_MODEL = 'claude-haiku-5-5';
/** Earlier texts the model sees. */
export const MAX_HISTORY = 16;

export type ChatLine = { from: 'client' | 'clinic'; text: string };
export type Faq = { question: string; answer: string };

export interface DraftContext {
  clinicName: string;
  firstName: string;
  faqs: Faq[];
  bookingUrl: string | null;
  hoursText: string | null;
  history: ChatLine[];
}

export type Draft =
  | { action: 'reply'; message: string; includeBookingLink: boolean }
  | { action: 'handoff'; reason: string };

/** The slice of the SDK we use, so tests can pass a fake. */
export type TextbackClient = { messages: { create: (params: never) => Promise<unknown> } };

export function textbackAiConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

export function aiClient(env: Record<string, string | undefined> = process.env): TextbackClient | null {
  if (!textbackAiConfigured(env)) return null;
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 30_000 }) as unknown as TextbackClient;
}

function model(env: Record<string, string | undefined>) {
  return env.TEXTBACK_MODEL?.trim() || DEFAULT_TEXTBACK_MODEL;
}

export function draftSystemPrompt(c: Omit<DraftContext, 'history' | 'firstName'>): string {
  const faq = c.faqs.length
    ? c.faqs.map((f, i) => `${i + 1}. Q: ${f.question}\n   A: ${f.answer}`).join('\n')
    : '(none yet)';
  return `You reply by SMS for ${c.clinicName}, a small Australian wellness clinic, to people who enquired on its website. You are an automated assistant, and the person was told so in the first text.

Your goal: answer their question from the approved answers below, then help them book.

Approved answers (the ONLY facts you may state about the clinic, its prices, services or policies):
${faq}
${c.hoursText ? `\nOpening hours: ${c.hoursText}\n` : ''}Booking link: ${c.bookingUrl ?? '(none: suggest they reply with a good day and time and the team will confirm)'}

Rules you must keep:
- Use only the approved answers. If the answer isn't there, hand off. Never guess prices, times, availability or policies.
- Never give health or medical advice, and never say whether the service is safe, suitable or helpful for anyone or any condition. Hand off any question about health, conditions, medicines, pregnancy or results.
- Never claim or imply health outcomes or benefits (no "heal", "cure", "recover", "relief", "boost", "proven", "guaranteed", "treats"). No testimonials.
- Hand off complaints, refunds, price negotiation, booking changes for existing appointments, anything upsetting, and any request for a person.
- Plain, warm Australian English. One short SMS: under 300 characters, no emoji, no markdown, no links except the booking link, no phone numbers.
- Once their question is answered, invite them to book (set include_booking_link when a link helps). Don't push more than once per reply.
- Don't ask for health details, date of birth or anything sensitive.

Always answer by calling the send_reply tool.`;
}

const REPLY_TOOL = {
  name: 'send_reply',
  description: 'Send one SMS reply to the person, or hand the conversation to the clinic team.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['reply', 'handoff'], description: 'reply = answer from the approved answers; handoff = a person on the team must answer.' },
      message: { type: 'string', description: 'The SMS text (action reply). Under 300 characters.' },
      include_booking_link: { type: 'boolean', description: 'Add the booking link after the message.' },
      handoff_reason: { type: 'string', description: 'Why a person must answer (action handoff), in a few words for the team.' },
    },
    required: ['action'],
  },
} as const;

const REVIEW_TOOL = {
  name: 'verdict',
  description: 'Say whether the SMS draft is safe to send.',
  input_schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      problem: { type: 'string', description: 'If not ok: the problem in a few words.' },
    },
    required: ['ok'],
  },
} as const;

type Block = { type: string; name?: string; input?: Record<string, unknown> };

function toolInput(reply: unknown, name: string): Record<string, unknown> | null {
  const content = (reply as { content?: Block[] })?.content ?? [];
  return content.find((b) => b.type === 'tool_use' && b.name === name)?.input ?? null;
}

/** Turns history into alternating user/assistant turns that start and end with the client. */
export function toMessages(history: ChatLine[], firstName: string): { role: 'user' | 'assistant'; content: string }[] {
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const h of history.slice(-MAX_HISTORY)) {
    const role = h.from === 'client' ? 'user' : 'assistant';
    const text = h.text.trim();
    if (!text) continue;
    const last = out[out.length - 1];
    if (last?.role === role) last.content += `\n${text}`;
    else out.push({ role, content: text });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (out.length) out[0].content = `[${firstName}]: ${out[0].content}`;
  return out;
}

/** Drafts the next reply. Throws when the API fails; the caller hands off. */
export async function draftReply(ctx: DraftContext, client: TextbackClient, env: Record<string, string | undefined> = process.env): Promise<Draft> {
  const messages = toMessages(ctx.history, ctx.firstName);
  if (!messages.length || messages[messages.length - 1].role !== 'user') return { action: 'handoff', reason: 'Nothing to answer' };
  const reply = await client.messages.create({
    model: model(env),
    max_tokens: 400,
    system: draftSystemPrompt(ctx),
    messages,
    tools: [REPLY_TOOL],
    tool_choice: { type: 'tool', name: REPLY_TOOL.name },
  } as never);
  const input = toolInput(reply, REPLY_TOOL.name);
  if (!input) return { action: 'handoff', reason: 'AI gave no usable reply' };
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (input.action === 'reply' && message) return { action: 'reply', message, includeBookingLink: input.include_booking_link === true };
  const reason = typeof input.handoff_reason === 'string' && input.handoff_reason.trim() ? input.handoff_reason.trim().slice(0, 120) : 'AI couldn’t answer from the FAQ';
  return { action: 'handoff', reason };
}

/** Second opinion on a draft, from a separate call that sees only the FAQ and the draft. */
export async function reviewDraft(a: { draft: string; faqs: Faq[]; clinicName: string }, client: TextbackClient, env: Record<string, string | undefined> = process.env): Promise<{ ok: true } | { ok: false; problem: string }> {
  const reply = await client.messages.create({
    model: model(env),
    max_tokens: 150,
    system: `You check SMS replies an automated assistant wants to send for ${a.clinicName}, an Australian wellness clinic, before they go out. Australian health advertising law applies.

Reject the draft (ok = false) if it does ANY of these:
- claims or implies a health outcome or benefit, or that the service treats, helps or suits a condition;
- gives medical or health advice, or says something is safe for someone;
- states a price, time, policy or other fact about the clinic that is not in the approved answers below;
- includes a testimonial, pressure tactics, or anything rude or odd.
Otherwise ok = true. Asking someone to book is fine.

Approved answers:
${a.faqs.map((f) => `- ${f.question}: ${f.answer}`).join('\n') || '(none)'}

Answer by calling the verdict tool.`,
    messages: [{ role: 'user', content: `Draft SMS:\n"""${a.draft}"""` }],
    tools: [REVIEW_TOOL],
    tool_choice: { type: 'tool', name: REVIEW_TOOL.name },
  } as never);
  const input = toolInput(reply, REVIEW_TOOL.name);
  if (input?.ok === true) return { ok: true };
  return { ok: false, problem: typeof input?.problem === 'string' && input.problem ? input.problem.slice(0, 120) : 'second check didn’t pass it' };
}
