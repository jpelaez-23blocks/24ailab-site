/* FM Signals waiting list: progressive enhancement for form[data-waitlist].
 * Without JavaScript the form POSTs to /api/waitlist and the server redirects to a thank-you page.
 * With JavaScript it submits in place and shows the result inline. The email is only ever sent in the request body:
 * it is never put in a URL, the dataLayer or analytics. */
(function () {
  'use strict';
  var MSG = {
    invalid: 'Please enter a valid email address.',
    network: 'We couldn\u2019t reach the server. Please check your connection and try again.',
    limited: 'Too many tries from this network. Please wait a few minutes and try again.',
    server: 'Something went wrong on our side. Please try again in a moment.'
  };
  var EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function setup(form) {
    var input = form.elements.email, btn = form.querySelector('button[type=submit]'), msg = form.querySelector('.wl-msg');
    var label = btn.textContent, busy = false;
    var product = form.elements.product.value, NAMES = { fm_signals: 'FM Signals', flap_signals: 'Signal Boards' }, name = NAMES[product] || 'this app';
    form.noValidate = true; // our own messages instead of the browser's bubbles
    function show(t) { msg.textContent = t || ''; if (t) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
    input.addEventListener('input', function () { if (msg.textContent) show(''); });

    function done() {
      var box = form.closest('.wl-box');
      box.innerHTML = '<div class="wl-done" role="status" tabindex="-1"><span class="tick" aria-hidden="true">\u2713</span><p><strong>You\u2019re on the list.</strong> We\u2019ll email you when ' + name + ' lands on the App Store.</p></div>';
      var d = box.firstChild; try { d.focus({ preventScroll: true }); } catch (e) {}
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push({ event: 'waitlist_signup', product: product }); // no email, ever
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (busy) return;
      var email = input.value.trim();
      if (!email || email.length > 254 || !EMAIL.test(email)) { show(MSG.invalid); input.focus(); return; }
      show(''); busy = true; btn.disabled = true; btn.textContent = 'Joining\u2026';
      var body = JSON.stringify({ email: email, product: form.elements.product.value, hp: form.elements.hp.value });
      var ctl = window.AbortController ? new AbortController() : null, t = setTimeout(function () { if (ctl) ctl.abort(); }, 15000);
      fetch(form.getAttribute('action'), { method: 'POST', headers: { 'content-type': 'application/json', 'accept': 'application/json' }, body: body, credentials: 'omit', signal: ctl ? ctl.signal : undefined })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, j: j }; }); })
        .then(function (r) {
          clearTimeout(t);
          if (r.status === 200 && r.j && r.j.ok) return done();
          busy = false; btn.disabled = false; btn.textContent = label;
          show(r.status === 429 ? MSG.limited : (r.status === 400 ? MSG.invalid : MSG.server));
        })
        .catch(function () { clearTimeout(t); busy = false; btn.disabled = false; btn.textContent = label; show(MSG.network); });
    });
  }
  document.querySelectorAll('form[data-waitlist]').forEach(setup);

  // Hero button: glide to the sign-up and put the cursor in the email field.
  function toForm(smooth) {
    var box = document.getElementById('waitlist'); if (!box) return;
    var inp = box.querySelector('input[type=email]'); if (!inp) return;
    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    box.scrollIntoView({ behavior: smooth && !reduce ? 'smooth' : 'auto', block: 'center' });
    setTimeout(function () { try { inp.focus({ preventScroll: true }); } catch (e) {} }, smooth && !reduce ? 500 : 0);
  }
  document.querySelectorAll('a[href="#waitlist"]').forEach(function (a) {
    a.addEventListener('click', function (e) { e.preventDefault(); history.replaceState(null, '', '#waitlist'); toForm(true); });
  });
  if (location.hash === '#waitlist') setTimeout(function () { toForm(false); }, 50);
})();
