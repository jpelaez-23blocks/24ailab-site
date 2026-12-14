/* Wavamp waiting list (PREVIEW build).
 *
 * The form is fully wired on the page: validation, a honeypot, a consent checkbox, and busy / success / error states.
 * The one place that would send data anywhere is submitWaitlist(data) below. TODAY IT STORES NOTHING and sends nothing:
 * it waits a moment and reports success. The storage backend has not been chosen yet.
 *
 * To go live: replace the body of submitWaitlist() with the real call (it must return a Promise that resolves on
 * success and rejects on failure), then set PREVIEW to false. Nothing else on the page needs to change.
 */
(function () {
  'use strict';

  var PREVIEW = true; // true: success message adds "Preview: nothing was saved." and ?simulate=error is honoured

  /**
   * data = { email: string, firstName: string, product: 'wavamp', consent: true, source: string }
   * Resolve = saved. Reject = show the error state.
   * PLACEHOLDER: does not store or transmit anything.
   */
  function submitWaitlist(data) {
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        if (PREVIEW && /[?&]simulate=error(&|$)/.test(location.search)) reject(new Error('simulated error'));
        else resolve({ ok: true });
      }, 700);
    });
  }
  window.submitWaitlist = submitWaitlist;

  var form = document.getElementById('waitlist-form');
  if (!form) return;
  var emailEl = form.elements.email, nameEl = form.elements.firstName, consentEl = form.elements.consent, hp = form.elements.website;
  var emailErr = document.getElementById('wl-email-err'), consentErr = document.getElementById('wl-consent-err');
  var statusEl = document.getElementById('wl-status'), btn = form.querySelector('button[type=submit]');
  var box = document.getElementById('waitlist'), busy = false;

  function setErr(el, input, msg) { el.textContent = msg || ''; if (input) { if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); } }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 254; }
  function validate() {
    var ok = true, v = emailEl.value.trim();
    setErr(emailErr, emailEl, !v ? 'Please enter your email.' : (!validEmail(v) ? 'That email doesn\u2019t look right. Please check it.' : ''));
    if (!v || !validEmail(v)) ok = false;
    if (!consentEl.checked) { setErr(consentErr, null, 'Please tick the box so we can email you about the launch.'); ok = false; } else setErr(consentErr, null, '');
    return ok;
  }
  emailEl.addEventListener('input', function () { if (emailEl.getAttribute('aria-invalid')) validate(); });
  consentEl.addEventListener('change', function () { if (consentEl.checked) setErr(consentErr, null, ''); });

  function showDone() {
    var note = PREVIEW ? '<p class="prevnote">Preview: nothing was saved.</p>' : '';
    box.querySelector('.wl-inner').innerHTML = '<div class="done" role="status"><div class="tick" aria-hidden="true">\u2713</div><h3>You\u2019re on the list.</h3><p>Thank you. We\u2019ll send you one email when Wavamp reaches the App Store.</p>' + note + '</div>';
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (busy) return;
    statusEl.className = 'status'; statusEl.textContent = '';
    if (hp && hp.value) { showDone(); return; } // honeypot filled: a bot. Pretend success, do nothing.
    if (!validate()) { (emailEl.getAttribute('aria-invalid') ? emailEl : consentEl).focus(); return; }
    busy = true; btn.disabled = true; btn.textContent = 'Joining\u2026';
    var data = { email: emailEl.value.trim(), firstName: nameEl.value.trim(), product: 'wavamp', consent: true, source: location.pathname };
    submitWaitlist(data).then(function () {
      window.dataLayer = window.dataLayer || [];
      dataLayer.push({ event: 'waitlist_signup', product: 'wavamp' }); // no personal data in the event
      showDone();
    }).catch(function () {
      busy = false; btn.disabled = false; btn.textContent = 'Join the waiting list';
      statusEl.className = 'status bad'; statusEl.textContent = 'Sorry, something went wrong and we couldn\u2019t add you. Please try again in a moment.';
    });
  });
})();
