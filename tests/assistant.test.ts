/**
 * The per-section assistant: no-key behaviour, the tool loop against a fake
 * Claude client, safe rendering, and (against the seeded demo DB) that lookups
 * never hand contact details or revenue to the model.
 */
import Anthropic from '@anthropic-ai/sdk';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { permissionsFor, type Permission } from '@/lib/permissions';
import { askAssistant, assistantConfigured, cleanHistory, DEFAULT_MODEL, MAX_TOOL_ROUNDS, type AssistantClient } from '@/lib/assistant/run';
import { sectionFromPath } from '@/lib/assistant/sections';
import { runTool, shortName, toolsFor } from '@/lib/assistant/tools';
import { parseAnswer, parseInline } from '@/lib/assistant/markdown';
import { questionsLastHour } from '@/lib/assistant/usage';
import { audit } from '@/lib/audit';

const emptyDb: Db = { query: async () => [], one: async () => null };
const owner = permissionsFor('owner');

function base(over: Partial<Parameters<typeof askAssistant>[0]> = {}) {
  return {
    question: 'Who is in today?', section: 'calendar' as const, clinicName: 'Demo Clinic', timezone: 'Australia/Brisbane',
    userFirstName: 'Zac', permissions: owner, withDb: <T,>(fn: (db: Db) => Promise<T>) => fn(emptyDb),
    now: new Date('2026-12-01T22:00:00Z'), ...over,
  };
}

/** A fake client that plays back canned replies and records each request. */
function fake(replies: unknown[]) {
  const calls: Record<string, unknown>[] = [];
  const client: AssistantClient = {
    beta: {
      messages: {
        create: (async (params: Record<string, unknown>) => {
          calls.push(structuredClone(params));
          const r = replies.shift();
          if (r instanceof Error) throw r;
          return r;
        }) as never,
      },
    },
  };
  return { client, calls };
}

const text = (t: string, stop = 'end_turn') => ({ content: [{ type: 'text', text: t }], stop_reason: stop, model: DEFAULT_MODEL });

describe('assistant basics', () => {
  it('is off without a key and never calls the API', async () => {
    expect(assistantConfigured({})).toBe(false);
    expect(assistantConfigured({ ANTHROPIC_API_KEY: '  ' })).toBe(false);
    expect(assistantConfigured({ ANTHROPIC_API_KEY: 'sk-ant-test' })).toBe(true);
    const r = await askAssistant(base(), undefined, {});
    expect(r).toMatchObject({ ok: false, code: 'not_configured' });
  });

  it('knows which screen it is on', () => {
    expect(sectionFromPath('/dashboard')).toBe('dashboard');
    expect(sectionFromPath('/clients/abc?x=1')).toBe('clients');
    expect(sectionFromPath('/session-pages/1')).toBe('session-pages');
    expect(sectionFromPath('/nowhere')).toBe('general');
    expect(sectionFromPath(null)).toBe('general');
  });

  it('shortens names to first name and last initial', () => {
    expect(shortName('Samantha', 'kelly')).toBe('Samantha K.');
    expect(shortName('Mary Jane', null)).toBe('Mary');
    expect(shortName('', '')).toBe('Client');
  });

  it('keeps only clean, alternating history that ends on an answer', () => {
    expect(cleanHistory('junk')).toEqual([]);
    expect(cleanHistory([
      { role: 'assistant', text: 'hi' }, { role: 'user', text: 'a' }, { role: 'user', text: 'dup' }, { role: 'system', text: 'x' },
      { role: 'assistant', text: 'b' }, { role: 'user', text: '  ' }, { role: 'user', text: 'c' },
    ])).toEqual([{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }]);
  });

  it('only turns links inside the CRM into links', () => {
    expect(parseInline('See [Sam K.](/clients/123) and **today**')).toEqual([
      { t: 'text', text: 'See ' }, { t: 'link', text: 'Sam K.', href: '/clients/123' }, { t: 'text', text: ' and ' }, { t: 'bold', text: 'today' },
    ]);
    for (const href of ['https://evil.example', '//evil.example', 'javascript:alert(1)', '/x"onclick']) {
      expect(parseInline(`[x](${href})`).some((p) => p.t === 'link')).toBe(false);
    }
    expect(parseAnswer('One\ntwo\n\n- a\n- b\n1. c')).toEqual([
      { type: 'p', lines: [[{ t: 'text', text: 'One' }], [{ t: 'text', text: 'two' }]] },
      { type: 'ul', items: [[{ t: 'text', text: 'a' }], [{ t: 'text', text: 'b' }]] },
      { type: 'ol', items: [[{ t: 'text', text: 'c' }]] },
    ]);
  });

  it('offers only the lookups the person is allowed', () => {
    const names = (p: Set<Permission>) => toolsFor(p).map((t) => t.name);
    expect(names(owner)).toEqual(['appointments', 'follow_up', 'clinic_numbers', 'find_clients', 'pipeline', 'messages_overview']);
    expect(names(permissionsFor('practitioner'))).toEqual(['appointments', 'follow_up', 'find_clients']);
  });

  it('refuses a lookup the person is not allowed, even if the model asks', async () => {
    const r = await runTool('clinic_numbers', {}, { db: emptyDb, tz: 'Australia/Brisbane', permissions: permissionsFor('practitioner') });
    expect(r.isError).toBe(true);
    expect((await runTool('drop_tables', {}, { db: emptyDb, tz: 'UTC', permissions: owner })).isError).toBe(true);
  });
});

describe('assistant loop (fake Claude)', () => {
  it('answers how-to questions straight away, with the right request shape', async () => {
    const { client, calls } = fake([text('Use the **Grid** toggle at the top.')]);
    const r = await askAssistant(base({ question: 'How do I see the grid?' }), client, {});
    expect(r).toEqual({ ok: true, answer: 'Use the **Grid** toggle at the top.', toolsUsed: [], model: DEFAULT_MODEL });
    const p = calls[0];
    expect(p.model).toBe('claude-opus-5-5');
    expect(p.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(p.fallbacks).toBe('default');
    expect(p.output_config).toEqual({ effort: 'medium' });
    expect(p.cache_control).toEqual({ type: 'ephemeral' });
    expect(p.thinking).toBeUndefined();
    expect(p.tool_choice).toBeUndefined();
    expect(String(p.system)).toContain('Demo Clinic');
    expect(String(p.system)).toContain('AHPRA');
    const msgs = p.messages as { role: string; content: string }[];
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('[Screen: Calendar. Asked by Zac.');
    expect(msgs[0].content).toContain('How do I see the grid?');
  });

  it('runs lookups, sends every result back in one turn, then answers', async () => {
    const { client, calls } = fake([
      {
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 't1', name: 'appointments', input: { days: 1 } },
          { type: 'tool_use', id: 't2', name: 'follow_up', input: {} },
        ],
        stop_reason: 'tool_use',
      },
      text('Nobody is booked in today.'),
    ]);
    let dbOpened = 0;
    const r = await askAssistant(base({ withDb: (fn) => { dbOpened++; return fn(emptyDb); } }), client, {});
    expect(r).toMatchObject({ ok: true, answer: 'Nobody is booked in today.', toolsUsed: ['appointments', 'follow_up'] });
    expect(dbOpened).toBe(2);
    const second = calls[1].messages as { role: string; content: unknown }[];
    expect(second[1].role).toBe('assistant');
    const results = second[2].content as { type: string; tool_use_id: string; content: string; is_error?: boolean }[];
    expect(results.map((x) => [x.type, x.tool_use_id])).toEqual([['tool_result', 't1'], ['tool_result', 't2']]);
    expect(JSON.parse(results[0].content)).toMatchObject({ from: '2026-12-02', count: 0 });
  });

  it('stops looking things up after a few rounds and makes the model answer', async () => {
    const loop = { content: [{ type: 'tool_use', id: 'x', name: 'pipeline', input: {} }], stop_reason: 'tool_use' };
    const replies = Array.from({ length: MAX_TOOL_ROUNDS }, () => structuredClone(loop));
    const { client, calls } = fake([...replies, text('Here is what I found.')]);
    const r = await askAssistant(base(), client, {});
    expect(r).toMatchObject({ ok: true });
    expect(calls).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(calls[MAX_TOOL_ROUNDS].tool_choice).toEqual({ type: 'none' });
    expect(calls[MAX_TOOL_ROUNDS].tools).toEqual(calls[0].tools); // same tools, so the cached prefix holds
  });

  it('handles refusals, cut-off answers and API errors politely', async () => {
    expect(await askAssistant(base(), fake([{ content: [], stop_reason: 'refusal' }]).client, {})).toMatchObject({ ok: false, code: 'refused' });
    expect(await askAssistant(base(), fake([text('Partial', 'max_tokens')]).client, {})).toMatchObject({ ok: true, answer: 'Partial\n\n(Answer cut short.)' });
    const authErr = Object.create(Anthropic.AuthenticationError.prototype);
    expect(await askAssistant(base(), fake([authErr]).client, {})).toMatchObject({ ok: false, code: 'auth' });
    const rate = Object.create(Anthropic.RateLimitError.prototype);
    expect(await askAssistant(base(), fake([rate]).client, {})).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(await askAssistant(base(), fake([new Error('network')]).client, {})).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await askAssistant(base({ question: ' ' }), fake([]).client, {})).toMatchObject({ ok: false, code: 'bad_question' });
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;
let contacts: string[] = [];

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    const rows = (await admin.query(`SELECT phone, email, last_name FROM clients WHERE clinic_id = $1`, [hbot])).rows;
    contacts = rows.flatMap((r) => [r.phone, r.email, r.last_name]).filter((v): v is string => typeof v === 'string' && v.length > 3);
    await admin.end();
  });
  afterAll(async () => app?.end());
}

async function inClinic<T>(clinicId: string, fn: (db: Db) => Promise<T>) {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
    return await fn({
      query: async (sql, params) => (await c.query(sql, params)).rows,
      one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
    });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

d('assistant lookups (database)', () => {
  it('never hands phone numbers, emails or surnames to the model', async () => {
    expect(contacts.length).toBeGreaterThan(50);
    const tz = 'Australia/Brisbane';
    const calls: [string, Record<string, unknown>][] = [
      ['appointments', { days: 7 }], ['follow_up', {}], ['clinic_numbers', {}], ['pipeline', {}], ['messages_overview', {}],
      ['find_clients', { name: 'a' }], ['find_clients', { name: 'an' }],
    ];
    await inClinic(hbot, async (db) => {
      let clientsSeen = 0;
      for (const [name, input] of calls) {
        const r = await runTool(name, input, { db, tz, permissions: owner });
        expect(r.isError, `${name}: ${r.content}`).toBe(false);
        for (const v of contacts) expect(r.content.includes(v), `${name} leaked a contact detail`).toBe(false);
        clientsSeen += (r.content.match(/\/clients\//g) ?? []).length;
      }
      expect(clientsSeen).toBeGreaterThan(5);
    });
  });

  it('leaves revenue out for people who can’t see it', async () => {
    await inClinic(hbot, async (db) => {
      const tz = 'Australia/Brisbane';
      const withRev = JSON.parse((await runTool('clinic_numbers', {}, { db, tz, permissions: owner })).content);
      expect(withRev.weeks[0]).toHaveProperty('revenue');
      const noRev = permissionsFor('owner', { 'revenue.view': false });
      const out = (await runTool('clinic_numbers', {}, { db, tz, permissions: noRev })).content;
      expect(out).not.toMatch(/revenue|"sales"|average_sale|\$/);
      expect((await runTool('follow_up', {}, { db, tz, permissions: noRev })).content).not.toMatch(/"value"/);
    });
  });

  it('counts each person’s questions in the last hour for the limit', async () => {
    await inClinic(hbot, async (db) => {
      const u = (await db.one<{ id: string }>(`SELECT user_id AS id FROM memberships LIMIT 1`))!.id;
      const before = await questionsLastHour(db, u);
      await audit(db, { clinicId: hbot, userId: u, action: 'assistant.asked', detail: { section: 'dashboard', ok: true } });
      await audit(db, { clinicId: hbot, userId: u, action: 'assistant.asked', detail: { section: 'calendar', ok: true } });
      expect(await questionsLastHour(db, u)).toBe(before + 2);
    });
  });
});
