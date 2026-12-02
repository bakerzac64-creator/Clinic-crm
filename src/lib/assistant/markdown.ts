/**
 * A tiny, safe subset of Markdown for assistant answers: paragraphs, bullet
 * and numbered lists, **bold** and links. Only links inside the CRM (paths
 * starting with a single "/") become links; anything else stays plain text,
 * so an answer can never send staff to an outside site. No HTML is produced
 * here; the component turns these parts into React elements.
 */

export type Inline = { t: 'text'; text: string } | { t: 'bold'; text: string } | { t: 'link'; text: string; href: string };
export type Block = { type: 'p'; lines: Inline[][] } | { type: 'ul' | 'ol'; items: Inline[][] };

export function isInternalHref(href: string): boolean {
  return /^\/(?!\/)[A-Za-z0-9\-._~/?=&%#]*$/.test(href) && !href.includes('\\');
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (p: Inline) => {
    const prev = out[out.length - 1];
    if (p.t === 'text' && prev?.t === 'text') prev.text += p.text;
    else if (p.t !== 'text' || p.text) out.push(p);
  };
  while ((m = re.exec(s))) {
    push({ t: 'text', text: s.slice(last, m.index) });
    if (m[1] != null) push({ t: 'bold', text: m[1] });
    else if (isInternalHref(m[3])) push({ t: 'link', text: m[2], href: m[3] });
    else push({ t: 'text', text: m[2] });
    last = m.index + m[0].length;
  }
  push({ t: 'text', text: s.slice(last) });
  return out;
}

export function parseAnswer(text: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const num = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const last = blocks[blocks.length - 1];
    if (bullet || num) {
      const type = bullet ? 'ul' : 'ol';
      const item = parseInline((bullet ?? num)![1].replace(/^#+\s*/, ''));
      if (last && last.type === type) last.items.push(item);
      else blocks.push({ type, items: [item] });
    } else if (!line.trim()) {
      blocks.push({ type: 'p', lines: [] });
    } else {
      // Headings become bold lines.
      const h = line.match(/^#{1,6}\s+(.*)$/);
      const inl = h ? [{ t: 'bold', text: h[1] } as Inline] : parseInline(line);
      // A blank line leaves an empty paragraph behind, so the next line starts a new one.
      if (last && last.type === 'p') last.lines.push(inl);
      else blocks.push({ type: 'p', lines: [inl] });
    }
  }
  return blocks.filter((b) => (b.type === 'p' ? b.lines.length > 0 : b.items.length > 0));
}
