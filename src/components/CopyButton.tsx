'use client';

import { useState } from 'react';

/** Copies `text` to the clipboard, for pasting into another system. */
export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="secondary" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2000); } catch { /* clipboard blocked: the text is on screen */ }
    }}>
      {done ? 'Copied' : label}
    </button>
  );
}
