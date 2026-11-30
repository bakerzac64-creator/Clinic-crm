/**
 * The script a clinic pastes into its website. It puts the widget page in an
 * iframe where the script tag sits and keeps the iframe as tall as its content.
 */
const SCRIPT = `(function () {
  var s = document.currentScript;
  if (!s) return;
  var key = s.getAttribute('data-key');
  var base = new URL(s.src).origin;
  var q = '?page=' + encodeURIComponent(location.href) + '&ref=' + encodeURIComponent(document.referrer || '');
  var f = document.createElement('iframe');
  f.src = base + '/w/' + encodeURIComponent(key) + q;
  f.title = 'Enquiry form';
  f.loading = 'lazy';
  f.style.cssText = 'width:100%;max-width:560px;border:0;display:block;height:640px;background:transparent';
  s.parentNode.insertBefore(f, s);
  window.addEventListener('message', function (e) {
    if (e.origin === base && e.source === f.contentWindow && e.data && typeof e.data.clinicCrmHeight === 'number') {
      f.style.height = Math.ceil(e.data.clinicCrmHeight) + 'px';
    }
  });
})();
`;

export function GET() {
  return new Response(SCRIPT, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
