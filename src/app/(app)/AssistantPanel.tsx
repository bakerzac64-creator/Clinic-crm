'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react';
import { askAssistantAction } from './assistant-action';
import { parseAnswer, type Inline } from '@/lib/assistant/markdown';
import { sectionFromPath, SECTION_LABELS, SUGGESTIONS } from '@/lib/assistant/sections';
import { forgetOthers, parseSaved, serialise, unansweredQuestion, type SavedTurn as Turn } from '@/lib/assistant/saved-chat';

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

/**
 * "Ask" button and panel on every clinic screen. Knows which screen it's on.
 * Once opened it stays open, with its conversation, as staff move around the
 * CRM (saved in this browser tab), until they click Close. Minimise tucks it
 * away without losing the conversation.
 */
export function AssistantPanel({ configured, notSetUp, storageKey }: { configured: boolean; notSetUp: string; storageKey: string }) {
  const page = usePathname();
  const section = sectionFromPath(page);
  const [open, setOpen] = useState(false);
  const [minimised, setMinimised] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [q, setQ] = useState('');
  const [pending, start] = useTransition();
  const [loaded, setLoaded] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [turns, pending, open, minimised]);

  // Bring back the conversation from the last page, before the first paint.
  useLayoutEffect(() => {
    let saved = parseSaved(null);
    try {
      forgetOthers(window.sessionStorage, storageKey);
      saved = parseSaved(window.sessionStorage.getItem(storageKey));
    } catch { /* storage blocked: the chat just won't carry over */ }
    setOpen(saved.open);
    setMinimised(saved.minimised);
    const waiting = configured ? unansweredQuestion(saved.turns) : null;
    if (waiting) ask(waiting, saved.turns.slice(0, -1)); // the page changed before the answer came back
    else setTurns(saved.turns);
    setLoaded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  useEffect(() => {
    if (!loaded) return;
    try {
      if (!open && turns.length === 0) window.sessionStorage.removeItem(storageKey);
      else window.sessionStorage.setItem(storageKey, serialise({ open, minimised, turns }));
    } catch { /* storage full or blocked */ }
  }, [loaded, open, minimised, turns, storageKey]);

  function ask(question: string, before: Turn[] = turns) {
    const text = question.trim();
    if (!text || pending) return;
    const history = before.filter((t) => !t.error).map(({ role, text }) => ({ role, text }));
    setTurns([...before, { role: 'user', text }]);
    setQ('');
    start(async () => {
      try {
        const r = await askAssistantAction({ question: text, page: window.location.pathname, history });
        setTurns((t) => [...t, r.ok ? { role: 'assistant', text: r.answer } : { role: 'assistant', text: r.error, error: true }]);
      } catch {
        setTurns((t) => [...t, { role: 'assistant', text: 'Something went wrong. Try again.', error: true }]);
      }
    });
  }

  function close() {
    setOpen(false);
    setMinimised(false);
    setTurns([]);
    setQ('');
  }

  if (!open || minimised) {
    const ongoing = open && turns.length > 0;
    return (
      <button
        type="button"
        className={`ai-fab${ongoing ? ' ongoing' : ''}`}
        onClick={() => { setOpen(true); setMinimised(false); }}
        aria-label={ongoing ? 'Show the assistant chat' : 'Ask the assistant'}
      >
        {ongoing ? (pending ? 'Ask · answering…' : 'Ask · chat open') : 'Ask'}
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
          {turns.length > 0 && !pending && <button type="button" className="link small" onClick={() => setTurns([])}>New chat</button>}
          <button type="button" className="link small" onClick={() => setMinimised(true)} aria-label="Minimise, keeps the chat">Minimise</button>
          <button type="button" className="link small" onClick={close} aria-label="Close and end the chat">Close</button>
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
