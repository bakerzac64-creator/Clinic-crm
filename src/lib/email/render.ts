/**
 * Turns a message's plain wording into a simple, accessible email (text + HTML)
 * with the footer the Spam Act needs: who sent it, how to contact them, and a
 * working unsubscribe link.
 */

export interface EmailLook {
  clinicName: string;
  /** Phone, address or website, so the person knows who is writing and how to reach them. */
  contactLine?: string | null;
  /** Link to the person's email choices (one-click unsubscribe page). */
  preferencesUrl: string;
  purpose: 'transactional' | 'marketing';
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g;

/** Escapes text and turns links into anchors. */
function linkify(text: string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    out += escapeHtml(text.slice(last, m.index));
    const u = escapeHtml(m[0]);
    out += `<a href="${u}" style="color:#0b6e69">${u}</a>`;
    last = m.index! + m[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

export function footerText(look: EmailLook): string {
  const who = [look.clinicName, look.contactLine?.trim()].filter(Boolean).join(' · ');
  const action = look.purpose === 'marketing' ? 'Unsubscribe' : 'Stop these emails';
  return `Sent by ${who}.\n${action}: ${look.preferencesUrl}`;
}

/**
 * The automation wording may already carry "{unsubscribe_link}" (marketing
 * footer). That placeholder becomes the real link; otherwise the footer adds one.
 */
export function renderEmail(body: string, look: EmailLook): { text: string; html: string } {
  const main = body.replace(/\n*\s*Unsubscribe:\s*\{unsubscribe_link\}\s*$/i, '').replace(/\{unsubscribe_link\}/g, look.preferencesUrl).trim();
  const text = `${main}\n\n--\n${footerText(look)}\n`;
  const paras = main.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${linkify(p).replace(/\n/g, '<br>')}</p>`).join('\n');
  const who = [look.clinicName, look.contactLine?.trim()].filter(Boolean).map((s) => escapeHtml(s!)).join(' &middot; ');
  const action = look.purpose === 'marketing' ? 'Unsubscribe' : 'Stop these emails';
  const html = `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(look.clinicName)}</title></head>
<body style="margin:0;padding:0;background:#f5f7f7">
<div style="max-width:560px;margin:0 auto;padding:24px 20px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d2b2b">
${paras}
<hr style="border:none;border-top:1px solid #dde3e3;margin:24px 0 12px">
<p style="margin:0;font-size:13px;color:#5b6b6b">Sent by ${who}.<br><a href="${escapeHtml(look.preferencesUrl)}" style="color:#5b6b6b">${action}</a></p>
</div></body></html>`;
  return { text, html };
}
