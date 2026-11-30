import { parseBlocks } from '@/lib/session-pages/content';

/** Renders session page text as headings, paragraphs and lists (never as HTML). */
export function SessionBlocks({ text }: { text: string }) {
  return (
    <>
      {parseBlocks(text).map((b, i) =>
        b.kind === 'h' ? <h2 key={i} style={{ marginTop: 18 }}>{b.text}</h2>
          : b.kind === 'ul' ? <ul key={i}>{b.items.map((it, j) => <li key={j}>{it}</li>)}</ul>
            : <p key={i}>{b.text}</p>,
      )}
    </>
  );
}
