/**
 * Demo only: a pretend clinic homepage with the website snippet pasted in, so
 * the widget can be seen the way a visitor would see it. Off unless DEMO_MODE=1.
 */
export function GET(req: Request) {
  if (process.env.DEMO_MODE !== '1') return new Response('Not found', { status: 404 });
  const key = new URL(req.url).searchParams.get('key') ?? '';
  if (!/^[a-f0-9]{24}$/.test(key)) return new Response('Add ?key=<snippet key>', { status: 400 });
  const html = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sample clinic website</title>
<style>body{margin:0;font-family:Georgia,serif;background:#f4efe6;color:#2b2622}header{padding:40px 24px;background:#2b4a5a;color:#fff}
main{max-width:960px;margin:0 auto;padding:24px;display:grid;gap:24px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.note{font:13px system-ui;background:#fff7d6;padding:8px 24px;margin:0}</style></head><body>
<p class="note">Sample website for the demo. The form on the right is the CRM snippet.</p>
<header><h1>Sample Recovery Clinic</h1><p>Hyperbaric sessions in a calm, private setting.</p></header>
<main><section><h2>Your first visit</h2><p>Arrive ten minutes early, wear comfortable cotton clothing and bring a water bottle.
Sessions run for about an hour and you can bring a book or music.</p><h2>Find us</h2><p>Free parking out the front.</p></section>
<section><script src="/embed.js" data-key="${key}" async></script></section></main></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
