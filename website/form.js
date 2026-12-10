// Demo request form. If data-endpoint is set on the form, the request is sent
// there as JSON; otherwise the visitor's email app opens with it filled in.
(function () {
  var form = document.getElementById('demo-form');
  if (!form) return;
  var status = document.getElementById('form-status');
  var shownAt = Date.now();

  function show(msg, ok) {
    status.textContent = msg;
    status.className = 'form-status ' + (ok ? 'ok' : 'err');
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var d = Object.fromEntries(new FormData(form).entries());
    if (d.website) return; // honeypot: bots fill it, people can't see it
    if (!d.name || !d.clinic) return show('Please add your name and clinic name.', false);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email || '')) return show('Please check your email address.', false);

    var endpoint = form.getAttribute('data-endpoint');
    if (endpoint) {
      d.elapsedMs = Date.now() - shownAt;
      d.page = location.href;
      var btn = form.querySelector('button');
      btn.disabled = true;
      fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })
        .then(function (r) {
          if (!r.ok) throw new Error(r.status);
          form.reset();
          show('Thanks, ' + d.name.split(' ')[0] + '. We\'ll be in touch within one business day.', true);
        })
        .catch(function () {
          show('Sorry, that didn\'t send. Please email zb@tendwise.com.au instead.', false);
        })
        .finally(function () { btn.disabled = false; });
      return;
    }

    var body = [
      'Name: ' + d.name, 'Clinic: ' + d.clinic, 'Email: ' + d.email, 'Mobile: ' + (d.phone || '-'),
      'Type of clinic: ' + (d.type || '-'), 'Booking system: ' + (d.booking || '-'),
      'Product news by email: ' + (d.news ? 'yes' : 'no'), '', d.message || ''
    ].join('\n');
    location.href = 'mailto:zb@tendwise.com.au?subject=' + encodeURIComponent('Demo request: ' + d.clinic) +
      '&body=' + encodeURIComponent(body);
    show('Your email app should open with your request filled in. Just press send.', true);
  });
})();
