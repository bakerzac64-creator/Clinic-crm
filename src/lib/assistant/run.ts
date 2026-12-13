/**
 * The per-section assistant: one question in, one answer out, with up to a few
 * read-only lookups in between. Uses the Claude API through the official SDK.
 * The key comes from ANTHROPIC_API_KEY; without it the assistant says it isn't
 * set up and nothing else breaks.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db';
import type { Permission } from '../permissions';
import { GUIDE, SECTION_LABELS, type SectionKey } from './sections';
import { runTool, toolsFor } from './tools';

export const DEFAULT_MODEL = 'claude-opus-5-5';
/** Lookups per question before the assistant must answer with what it has. */
export const MAX_TOOL_ROUNDS = 5;
export const MAX_QUESTION_CHARS = 1000;
/** Earlier turns kept from the same panel conversation. */
export const MAX_HISTORY_TURNS = 8;

export const NOT_SET_UP =
  'The assistant isn’t switched on for this clinic yet. The rest of the CRM works as normal. (For the admin: set ANTHROPIC_API_KEY on the server and restart.)';

export function assistantConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

export type Turn = { role: 'user' | 'assistant'; text: string };

/** Keeps only well-formed, short, alternating turns from what the browser sent back. */
export function cleanHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  const turns: Turn[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const role = (t as Turn).role;
    const text = String((t as Turn).text ?? '').trim().slice(0, 4000);
    if ((role !== 'user' && role !== 'assistant') || !text) continue;
    if (turns.length && turns[turns.length - 1].role === role) continue;
    turns.push({ role, text });
  }
  while (turns.length && turns[0].role !== 'user') turns.shift();
  const kept = turns.slice(-MAX_HISTORY_TURNS * 2);
  while (kept.length && kept[0].role !== 'user') kept.shift();
  // The new question is a user turn, so history must end on an assistant turn.
  if (kept.length && kept[kept.length - 1].role === 'user') kept.pop();
  return kept;
}

export function systemPrompt(clinicName: string, clinicKind = 'wellness clinic', spaceWord = 'room'): string {
  return `You are the built-in assistant in Tendwise, a CRM used by small Australian cash-pay wellness and allied-health clinics (physio, chiro, massage, aesthetics, recovery and similar). You are helping the staff of ${clinicName} (type of clinic: ${clinicKind.toLowerCase()}). Clients book into a ${spaceWord}: where the guide below says "room", it means this clinic's ${spaceWord}s.

How to help:
- Most questions are "how do I…" or "where is…". Answer those from the guide below, in plain steps that name the buttons and screens. Don't invent features; if the CRM can't do something, say so and suggest the nearest thing it can do.
- When a question needs the clinic's own numbers, appointments or clients, use the lookup tools. Never guess figures. If a tool says the person isn't allowed to see something, tell them it needs a different role.
- Clients are shown to you as first name and last initial with a link like /clients/<id>. When you mention a client, link them in Markdown, e.g. [Sam K.](/clients/…). Never ask for, or repeat, phone numbers, emails or health details.
- Keep answers short: a sentence or two, or a short list. Plain Australian English. Use Markdown only for short lists, bold and links.
- Today's date and times are in the clinic's timezone, which the tools already use.

Rules you must keep:
- No clinical or medical advice, and nothing about diagnoses, treatment plans or whether a therapy works for a condition. Point the person to a qualified health practitioner.
- Anything written for clients or ads must follow AHPRA advertising rules: no testimonials about clinical outcomes, no claims of cures or guaranteed results, no "miracle", "proven to heal" or similar wording.
- Marketing SMS and email need the client's consent and an opt-out (Spam Act 2003). Don't suggest messaging people who haven't agreed.
- You can only read. You can't change records, send messages or book appointments. Tell the person where to do it instead.

${GUIDE}`;
}

export interface AskContext {
  question: string;
  section: SectionKey;
  history?: Turn[];
  clinicName: string;
  /** e.g. "Physiotherapy" (clinicTypeLabel). */
  clinicKind?: string;
  spaceWord?: string;
  timezone: string;
  userFirstName: string;
  permissions: Set<Permission>;
  /** Opens a short tenant transaction per lookup, so no database connection is held while the model thinks. */
  withDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>;
  now?: Date;
}

export type AskResult =
  | { ok: true; answer: string; toolsUsed: string[]; model: string }
  | { ok: false; error: string; code: 'not_configured' | 'bad_question' | 'refused' | 'rate_limited' | 'unavailable' | 'auth' };

/** The slice of the SDK the loop uses, so tests can pass a fake. */
export type AssistantClient = { beta: { messages: { create: (params: never) => Promise<unknown> } } };

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown };
type Reply = { content: Block[]; stop_reason: string | null; model?: string };

export async function askAssistant(ctx: AskContext, client?: AssistantClient, env: Record<string, string | undefined> = process.env): Promise<AskResult> {
  if (!client && !assistantConfigured(env)) return { ok: false, code: 'not_configured', error: NOT_SET_UP };
  const question = ctx.question.trim();
  if (!question) return { ok: false, code: 'bad_question', error: 'Type a question first.' };
  if (question.length > MAX_QUESTION_CHARS) return { ok: false, code: 'bad_question', error: `Keep questions under ${MAX_QUESTION_CHARS} characters.` };

  const api = (client ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 90_000 })) as unknown as Anthropic;
  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
  const tools = toolsFor(ctx.permissions);
  const now = ctx.now ?? new Date();
  const today = new Intl.DateTimeFormat('en-AU', { timeZone: ctx.timezone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(now);

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...cleanHistory(ctx.history).map((t) => ({ role: t.role, content: t.text })),
    {
      role: 'user',
      content: `[Screen: ${SECTION_LABELS[ctx.section]}. Asked by ${ctx.userFirstName}. Now: ${today}.]\n\n${question}`,
    },
  ];

  const toolsUsed: string[] = [];
  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const lastRound = round === MAX_TOOL_ROUNDS;
      const res = (await api.beta.messages.create({
        model,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        system: systemPrompt(ctx.clinicName, ctx.clinicKind, ctx.spaceWord),
        // On the last round the tools stay listed (so the cached prefix holds) but the model is told to answer.
        ...(tools.length && { tools: tools as Anthropic.Beta.BetaTool[] }),
        ...(lastRound && tools.length && { tool_choice: { type: 'none' } }),
        messages,
      } as Anthropic.Beta.MessageCreateParamsNonStreaming)) as unknown as Reply;

      const text = res.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();

      if (res.stop_reason === 'refusal') {
        return { ok: false, code: 'refused', error: 'The assistant can’t help with that one. Try asking another way.' };
      }
      if (res.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
        continue;
      }
      if (res.stop_reason === 'tool_use') {
        const calls = res.content.filter((b) => b.type === 'tool_use');
        messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const c of calls) {
          toolsUsed.push(c.name!);
          const r = await ctx.withDb((db) => runTool(c.name!, c.input, { db, tz: ctx.timezone, permissions: ctx.permissions, now }));
          results.push({ type: 'tool_result', tool_use_id: c.id!, content: r.content, ...(r.isError && { is_error: true }) });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      // end_turn, max_tokens, stop_sequence: answer with what came back.
      if (!text) return { ok: false, code: 'unavailable', error: 'The assistant didn’t come back with an answer. Try again.' };
      const cut = res.stop_reason === 'max_tokens' ? '\n\n(Answer cut short.)' : '';
      return { ok: true, answer: text + cut, toolsUsed, model: res.model ?? model };
    }
    return { ok: false, code: 'unavailable', error: 'That took too many lookups. Try a narrower question.' };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      console.error('assistant: API key rejected');
      return { ok: false, code: 'auth', error: 'The assistant’s API key was rejected. Ask the admin to check ANTHROPIC_API_KEY.' };
    }
    if (e instanceof Anthropic.RateLimitError) {
      return { ok: false, code: 'rate_limited', error: 'The assistant is busy. Try again in a minute.' };
    }
    console.error('assistant failed', e instanceof Anthropic.APIError ? `${e.status} ${e.message}` : e);
    return { ok: false, code: 'unavailable', error: 'The assistant isn’t available right now. Try again shortly.' };
  }
}
