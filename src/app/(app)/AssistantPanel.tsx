'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { askAssistantAction } from './assistant-action';
import { parseAnswer, type Inline } from '@/lib/assistant/markdown';
import { sectionFromPath, SECTION_LABELS, SUGGESTIONS } from '@/lib/assistant/sections';

type Turn = { role: 'user' | 'assistant'; text: string; error?: boolean };

function Inlines({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.t === 'bold' ? <strong key={i}>{p.text}</strong> : p.t === 'link' ? <a key={i} href={p.href}>{p.text}</a> : <span key={i}>{p.text}</span>,
      )}
    </>
  );
}

function Answer({ text }: { text: string }) {
  return (
    <>
      {parseAnswer(text).map((b, i) =>
        b.type === 'p' ? (
          <p key={i}>{b.lines.map((l, j) => <span key={j}>{j > 0 && <br />}<Inlines parts={l} /></span>)}</p>
        ) : b.type === 'ul' ? (
          <ul key={i}>{b.items.map((it, j) => <li key={j}><Inlines parts={it} /></li>)}</ul>
        ) : (
          <ol key={i}>{b.items.map((it, j) => <li key={j}><Inlines parts={it} /></li>)}</ol>
        ),
      )}
    </>
  );
}

/** "Ask" button and panel on every clinic screen. Knows which screen it's on. */
export function AssistantPanel({ configured, notSetUp }: { configured: boolean; notSetUp: string }) {
  const page = usePathname();
  const section = sectionFromPath(page);
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [q, setQ] = useState('');
  const [pending, start] = useTransition();
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [turns, pending]);

  function ask(question: string) {
    const text = question.trim();
    if (!text || pending) return;
    const history = turns.filter((t) => !t.error).map(({ role, text }) => ({ role, text }));
    setTurns((t) => [...t, { role: 'user', text }]);
    setQ('');
    start(async () => {
      try {
        const r = await askAssistantAction({ question: text, page, history });
        setTurns((t) => [...t, r.ok ? { role: 'assistant', text: r.answer } : { role: 'assistant', text: r.error, error: true }]);
      } catch {
        setTurns((t) => [...t, { role: 'assistant', text: 'Something went wrong. Try again.', error: true }]);
      }
    });
  }

  if (!open) {
    return (
      <button type="button" className="ai-fab" onClick={() => setOpen(true)} aria-label="Ask the assistant">
        Ask
      </button>
    );
  }

  return (
    <section className="ai-panel" aria-label="Assistant">
      <header className="ai-head">
        <div>
          <strong>Assistant</strong>
          <div className="small muted">{SECTION_LABELS[section]}</div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {turns.length > 0 && <button type="button" className="link small" onClick={() => setTurns([])}>Clear</button>}
          <button type="button" className="link small" onClick={() => setOpen(false)} aria-label="Close">Close</button>
        </div>
      </header>
      <div className="ai-body">
        {!configured ? (
          <div className="notice warn">{notSetUp}</div>
        ) : turns.length === 0 ? (
          <div className="stack" style={{ gap: 6 }}>
            <p className="small muted" style={{ margin: 0 }}>
              Ask how to do something, or about your clinic’s numbers, bookings and follow-ups. It can look things up but can’t change anything.
            </p>
            {SUGGESTIONS[section].map((s) => (
              <button key={s} type="button" className="ai-suggest" onClick={() => ask(s)}>{s}</button>
            ))}
          </div>
        ) : (
          turns.map((t, i) => (
            <div key={i} className={`ai-turn ${t.role}${t.error ? ' error' : ''}`}>
              {t.role === 'assistant' && !t.error ? <Answer text={t.text} /> : t.text}
            </div>
          ))
        )}
        {pending && <div className="ai-turn assistant muted">Looking into it…</div>}
        <div ref={end} />
      </div>
      {configured && (
        <form className="ai-form" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
          <textarea
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(q); } }}
            placeholder="Ask a question"
            maxLength={1000}
            rows={2}
            aria-label="Your question"
          />
          <button type="submit" className="small" disabled={pending || !q.trim()}>Ask</button>
        </form>
      )}
      <div className="ai-foot small muted">Answers come from Claude and can be wrong. Not for clinical advice.</div>
    </section>
  );
}
