/* public/js/mailboxPassword.js — "Change password" for a hosted mailbox
 * (ref/MAILBOX_SYSTEM_DESIGN.md S5). The one dialog and the one password rule.
 *
 * Browser: YCMailboxPassword.open({ id, address, api, opener }) on mailboxAdmin.html
 * (superusers) and settings.html (a mailbox's managers). `api` is the page's
 * own apiSend wrapper: (path, method, body) → parsed answer, or throws an
 * Error whose message is shown as it is. `opener` = the button pressed: focus
 * goes back to it on close.
 * Server: services/mailboxLoginService.js requires problem(), so the page and
 * the route cannot disagree about the rule.
 *
 * AUTOFILL (CLAUDE.md, tests/passwordAutofill.test.js): both fields sit in a
 * real <form> with a hidden username input holding the MAILBOX's address, and
 * carry autocomplete="new-password".
 * No maxlength on them: it would cut a pasted password without a word.
 * The password is never stored here; the dialog leaves the page when closed.
 * CSS is scoped by the dialog's id, so it wins where style.css is loaded too.
 */
(function (root) {
  'use strict';

  var MIN = 8;
  var ADVISED = 12;
  var MAX = 128;
  var RULE = 'The password must be ' + MIN + ' to ' + MAX + ' characters (' + ADVISED + ' or more is safer), with no space at the start or the end and no control characters.';

  /** RULE when `password` breaks it, or null. The value is never quoted. */
  function problem(password) {
    if (typeof password !== 'string') return RULE;
    if (password.length < MIN || password.length > MAX) return RULE;
    if (/^\s|\s$/.test(password)) return RULE;
    if (/[\u0000-\u001f\u007f-\u009f]/.test(password)) return RULE;
    return null;
  }

  var ID = 'yc-mbpw';
  var HTML =
    '<style>' +
    '#yc-mbpw { position: fixed; inset: 0; z-index: 300; background: var(--backdrop); display: flex; align-items: flex-start; justify-content: center; padding: 24px 12px; overflow: auto; }' +
    '#yc-mbpw [hidden] { display: none; }' +
    '#yc-mbpw .yc-mbpw-box { width: 100%; max-width: 420px; min-width: 0; outline: none; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 16px 18px; }' +
    '#yc-mbpw h3 { margin: 0 0 4px; font-size: 15px; font-weight: 600; }' +
    '#yc-mbpw .yc-mbpw-addr { overflow-wrap: anywhere; margin: 0 0 12px; }' +
    '#yc-mbpw .yc-mbpw-fld { margin: 0 0 12px; }' +
    '#yc-mbpw input[type="password"] { display: block; width: 100%; min-width: 0; margin: 0; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 7px 9px; font: inherit; }' +
    '#yc-mbpw input[type="password"]:focus { outline: none; border-color: var(--accent); }' +
    '#yc-mbpw .yc-mbpw-msg { margin: 0 0 12px; padding: 8px 10px; border: 1px solid var(--danger); border-radius: 4px; background: var(--danger-soft); color: var(--danger-on-soft); overflow-wrap: anywhere; }' +
    '#yc-mbpw .yc-mbpw-msg.ok { border-color: var(--ok); background: var(--ok-soft); color: var(--ok-on-soft); }' +
    '#yc-mbpw .yc-mbpw-acts { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }' +
    '</style>' +
    '<div class="yc-mbpw-box" role="dialog" tabindex="-1" aria-modal="true" aria-labelledby="yc-mbpw-title">' +
    '<h3 id="yc-mbpw-title">Change mailbox password</h3>' +
    '<div class="yc-mbpw-addr" id="yc-mbpw-addr"></div>' +
    '<div class="yc-mbpw-msg" id="yc-mbpw-msg" role="alert" hidden></div>' +
    '<form id="yc-mbpw-form" novalidate>' +
    '<input type="text" id="yc-mbpw-user" autocomplete="username" hidden>' +
    '<div class="yc-mbpw-fld"><label class="yc-flabel" for="yc-mbpw-new">New password</label>' +
    '<input type="password" id="yc-mbpw-new" autocomplete="new-password" spellcheck="false" aria-describedby="yc-mbpw-rule">' +
    '<span class="yc-hint" id="yc-mbpw-rule"></span></div>' +
    '<div class="yc-mbpw-fld"><label class="yc-flabel" for="yc-mbpw-again">New password again</label>' +
    '<input type="password" id="yc-mbpw-again" autocomplete="new-password" spellcheck="false" aria-describedby="yc-mbpw-state">' +
    '<span class="yc-hint" id="yc-mbpw-state" role="status"></span></div>' +
    '<span class="yc-hint">The person\'s mail apps will ask for the new password. YisraCase keeps reading and sending with its own login, and does not store this password.</span>' +
    '</form>' +
    '<div class="yc-mbpw-acts">' +
    '<button class="btn" type="button" id="yc-mbpw-close">Cancel</button>' +
    '<button class="btn primary" type="submit" form="yc-mbpw-form" id="yc-mbpw-go" disabled>Change password</button>' +
    '</div></div>';

  function open(o) {
    var doc = root.document;
    if (doc.getElementById(ID)) return;          // one at a time
    var wrap = doc.createElement('div');
    wrap.id = ID;
    wrap.innerHTML = HTML;                       // a constant: the address goes in as text
    doc.body.appendChild(wrap);
    var el = function (name) { return doc.getElementById(ID + '-' + name); };
    var busy = false;

    el('addr').textContent = o.address;
    el('user').value = o.address;
    el('rule').textContent = RULE;

    function say(text, ok) {
      el('msg').textContent = text || '';
      el('msg').className = 'yc-mbpw-msg' + (ok ? ' ok' : '');
      el('msg').hidden = !text;
    }
    function ready() { return !problem(el('new').value) && el('new').value === el('again').value; }
    function sync() {
      el('go').disabled = busy || !ready();
      el('close').disabled = busy;
      el('new').readOnly = el('again').readOnly = busy;
      el('state').textContent = busy ? 'Changing it and testing the new one. This can take a minute…'
        : (el('again').value && el('new').value !== el('again').value ? 'The two do not match.' : '');
    }
    function close() {
      if (busy) return;                          // the answer would have nowhere to go
      doc.removeEventListener('keydown', onKey, true);
      wrap.remove();
      if (o.opener) o.opener.focus();
    }
    // Tab goes round inside the dialog; from anywhere else it comes back in.
    function keepIn(e) {
      var all = [el('new'), el('again'), el('close'), el('go')].filter(function (x) { return !x.disabled && !x.closest('[hidden]'); });
      var next = all.indexOf(doc.activeElement) + (e.shiftKey ? -1 : 1);
      if (all.indexOf(doc.activeElement) >= 0 && all[next]) return;    // the browser's own step
      e.preventDefault();
      all[e.shiftKey ? all.length - 1 : 0].focus();
    }
    // Capture: the page's own Escape would close the form under the dialog.
    function onKey(e) {
      if (e.key === 'Tab') keepIn(e);
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    }

    async function send() {
      if (busy || !ready()) return;
      busy = true;
      wrap.querySelector('[role="dialog"]').focus();   // the button is about to be disabled: keep focus in here
      say('');
      sync();
      var said;
      var ok = false;
      try {
        var out = await o.api('/api/mailboxes/' + encodeURIComponent(o.id) + '/provider-password', 'POST', { password: el('new').value });
        said = out.message;
        ok = true;
      } catch (err) {
        said = (err && err.message) || 'The password could not be changed.';
      }
      busy = false;
      if (ok) {
        el('new').value = el('again').value = '';
        el('form').hidden = true;
        el('go').hidden = true;
        el('close').textContent = 'Close';
      }
      sync();
      say(said, ok);
      el(ok ? 'close' : 'new').focus();
    }

    el('new').addEventListener('input', sync);
    el('again').addEventListener('input', sync);
    el('form').addEventListener('submit', function (e) { e.preventDefault(); send(); });
    el('close').addEventListener('click', close);
    doc.addEventListener('keydown', onKey, true);
    sync();
    el('new').focus();
  }

  var api = { RULE: RULE, problem: problem, open: open };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YCMailboxPassword = api;
}(typeof window !== 'undefined' ? window : this));
