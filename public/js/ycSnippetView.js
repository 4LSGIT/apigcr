/* public/js/ycSnippetView.js — the view of ONE code snippet that an AI
 * connection filed for the signed-in person (snippet box S2b;
 * ref/MCP_OAUTH_DESIGN.md §13.3). It is the one door for filed code, and it
 * is not the Code window (public/js/ycCodeBox.js), whose draft nothing fills.
 *
 *   window.ycSnippetView.openPending()   opens the snippet THIS PAGE'S OWN
 *                                        address named when it loaded
 *                                        (?snippet=<digits>), once; no arguments
 *   window.ycSnippetView.forget()        drops that id and closes the view
 *                                        (the shell's logout)
 *   window.ycSnippetView.close()         closes it (a running snippet is stopped)
 *   window.ycSnippetView.isOpen()        → boolean
 *
 * THE RULES
 *   1. ONE WAY IN. The id is read from this page's address ONCE, when this
 *      file loads, and kept here in a closure: digits only (one `snippet`
 *      parameter, a whole number above zero); anything else is ignored. The
 *      shell calls openPending() after sign-in (public/index.html
 *      loadUserContext); the id is then used up and the parameter is taken
 *      out of the address bar. Signing in happens on this same page, with no
 *      navigation, so the id needs no storage of any kind and is written to
 *      none. No function here takes an id: no launcher item, no message from
 *      a frame and no pane can name a snippet to open. The only other id this
 *      file ever opens is the `newer_id` the server gave for the snippet on
 *      screen, when the person presses that control.
 *   2. OWNER ONLY, DECIDED BY THE SERVER. GET /api/code-box/snippets/:id
 *      answers for the snippet's owner and with ONE 404 for everything else.
 *      This file shows that 404 as one sentence, whatever the cause.
 *   3. NOTHING RUNS ON OPEN. Opening fetches and shows. Run is the person's
 *      own act on the Run button, and ONE act starts ONE run: a click, or
 *      Enter / Space pressed while the button itself has the focus — which it
 *      gets only from the person's own Tab presses (it is last in the order)
 *      or their click, never from this file. The key is handled here and the
 *      browser's own button activation is cancelled: a key held down
 *      (`repeat`) starts nothing, and when a run starts the focus moves to the
 *      dialog, so no later or repeated key lands on Run. Everywhere else in
 *      the view Enter and Space do nothing, and there is no shortcut.
 *   4. EVERYTHING FROM THE SNIPPET IS TEXT. Title, purpose, the app's name
 *      and the code are put on the page with textContent, never as markup.
 *      Control characters, the characters that reorder or hide text
 *      (bidirectional overrides, zero-width, invisible fillers, variation
 *      selectors, tags) and spaces that are not the ordinary one are SHOWN,
 *      as ⟨U+202E⟩, in all four — for the code on screen only: what runs is
 *      the filed text. In code a line break is \n or \r\n; a carriage return
 *      on its own is shown too. A second line says when the code holds
 *      letters outside A–Z. The marking is an aid to the reader, not proof
 *      that code is harmless.
 *   5. SEALED ONLY, AND THE CODE COMES FROM THE SERVER'S ROW. Run posts
 *      { snippet_id, mode: 'sealed' } to /api/code-box/runs — no code — and
 *      runs what that answer carries, in the sealed box
 *      (public/js/ycSealedBox.js), only when the answer says 'sealed', names
 *      this snippet and carries exactly the text that is on screen. The
 *      server decides who may run (a superuser, for now); what this file
 *      knows of the person's roles only chooses which line to show.
 *   6. THE RESULT STAYS HERE. Output is drawn in this view and can be copied
 *      by the person. Nothing reports a run, or what it returned, to the
 *      connection that filed the code.
 *
 * Output, console lines, Stop and the time limit are the Code window's
 * sealed mode: the same box, the same text for each way a run ends
 * (ycCodeBox._format / _formatError / _stopText).
 *
 * Draws in the shell document, z-index 1053: above the Code window (1052),
 * below the icon picker (1055) and SweetAlert2 (1060) — the Discard question
 * and a running snippet's ask() appear on top of it. Keys typed inside stop
 * at its root; Tab cycles inside; a key aimed behind it is stopped (Esc
 * closes) unless it is aimed at a SweetAlert.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var PARAM = 'snippet';
  var ID_RE = /^[1-9]\d{0,15}$/;
  var OUT_MAX = 200000;            // characters drawn; Copy output takes them all
  var READ_URL = '/api/code-box/snippets/';
  var RUN_URL = '/api/code-box/runs';

  var T = Object.freeze({
    heading: 'Code filed by an AI connection',
    loading: 'Loading…',
    notFound: 'No snippet opens from this link for your account. A link opens only for the person whose AI connection filed it.',
    loadFailed: 'The snippet could not be loaded. Close this and open the link again.',
    filedNamed: 'Filed by an AI connection of yours.',
    filedUnnamed: 'Filed by an AI connection of yours. It gave no name.',
    nameLabel: 'The name it gave itself — its own word, not verified',
    claimLabel: 'What the AI says it does — its own claim, not checked',
    codeLabel: 'The code',
    warn: 'If you press Run, this code runs as you, in the sealed box: whatever it asks YisraCase for is done with your access, sends included. '
      + 'Read it first. Run it only if you asked your AI app for exactly this. If you cannot tell what it does, do not run it — ask IT. A run that starts is recorded with its code.',
    hidden: 'This code contains {n} hidden, direction-changing or unusual-space character(s). They are shown here as ⟨U+…⟩ so you can see them; treat code that hides characters as suspect.',
    letters: 'This code contains letters that are not plain A–Z. Letters from other alphabets can look exactly like English ones, so two names that look the same may be different names. Check names carefully.',
    newer: 'A newer version of this snippet has been filed.',
    openNewer: 'Open the newer version',
    suOnly: 'Running filed code is limited to superusers for now. You can read it here; it cannot be run from your account.',
    noBox: 'Running is not available on this page.',
    discardTitle: 'Discard this snippet?',
    discardText: 'It will no longer be offered to run. This cannot be undone.',
    discarded: 'Discarded. This snippet can no longer be run.',
    discardFailed: 'The snippet could not be discarded.',
    changed: 'Not run: the code the server holds is not the code shown here. Close this and open the link again.',
    notRecorded: 'Not run: the run could not be recorded.',
  });

  // ── the id this page's address named (rule 1) ────────────────────────
  function idFromAddress() {
    try {
      var all = new URL(window.location.href).searchParams.getAll(PARAM);
      if (all.length !== 1 || !ID_RE.test(all[0])) return null;
      var n = Number(all[0]);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch (_) { return null; }
  }
  /** Take the parameter out of the address bar, whatever it held. */
  function scrubAddress() {
    try {
      var u = new URL(window.location.href);
      if (!u.searchParams.has(PARAM)) return;
      u.searchParams.delete(PARAM);
      var qs = u.searchParams.toString();
      window.history.replaceState(window.history.state, '', u.pathname + (qs ? '?' + qs : '') + u.hash);
    } catch (_) { /* Safari throttles replaceState: a stale bar must not break the page */ }
  }
  var pending = idFromAddress();

  // ── text (pure) ──────────────────────────────────────────────────────
  // What is SHOWN rather than drawn (rule 4), by code point (the `u` flag: one match is one character, astral
  // ones included): C0 and C1 controls and DEL; no-break and other unusual spaces (U+00A0, U+1680, U+2000–200A,
  // U+202F, U+205F, U+3000); soft hyphen; the combining grapheme joiner; the bidirectional controls (U+061C,
  // U+200E/F, U+202A–202E, U+2066–2069); zero-width and invisible characters (U+200B–200D, U+2060–206F, U+FEFF);
  // line and paragraph separators; the Hangul and Khmer fillers; Mongolian and Unicode variation selectors;
  // interlinear annotation and musical controls; the tag characters; and a surrogate with no partner.
  var HIDDEN = /[\u0000-\u001f\u007f-\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ud800-\udfff\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
  // A letter that is not A–Z or a–z.
  var OTHER_LETTER = /[^\P{L}A-Za-z]/u;
  function mark(ch) { return '\u27e8U+' + ('0000' + ch.codePointAt(0).toString(16).toUpperCase()).slice(-6).replace(/^0{1,2}(?=[0-9A-F]{4})/, '') + '\u27e9'; }
  /**
   * → { text, n }: `v` with every hidden character shown, and how many there were. `keep` = the characters let
   * through as they are; a carriage return in `keep` is let through ONLY as the first half of \r\n.
   */
  function scan(v, keep) {
    var n = 0;
    var text = String(v == null ? '' : v).replace(HIDDEN, function (ch, at, all) {
      if (keep && keep.indexOf(ch) !== -1 && (ch !== '\r' || all.charAt(at + 1) === '\n')) return ch;
      n++;
      return mark(ch);
    });
    return { text: text, n: n };
  }
  function visible(v, keep) { return scan(v, keep).text; }
  function hiddenCount(v, keep) { return scan(v, keep).n; }
  function hasOtherLetters(v) { return OTHER_LETTER.test(String(v == null ? '' : v)); }
  /** Lines as an editor counts them: \r\n, \n, a lone \r, U+2028 and U+2029 each end one. */
  function lineCount(v) {
    var t = String(v == null ? '' : v);
    return t ? t.split(/\r\n|[\n\r\u2028\u2029]/).length : 0;
  }
  var CODE_KEEP = '\n\t\r';
  function whenText(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return '';
    try { return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (_) { return d.toISOString(); }
  }

  // The Code window's own formatting of a value, an error and a stopped run.
  function box() { return window.ycCodeBox || {}; }
  function format(v) {
    var f = box()._format;
    if (typeof f === 'function') return f(v);
    try { return typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch (_) { return String(v); }
  }
  function formatError(e) {
    var f = box()._formatError;
    if (typeof f === 'function') return f(e);
    return String(e && e.message || e);
  }
  function stopText(why) { var t = box()._stopText || {}; return t[why] || 'Stopped.'; }

  // ── DOM ──────────────────────────────────────────────────────────────
  var CSS = [
    '#ycSnippetView { position: fixed; inset: 0; z-index: 1053; display: flex; align-items: flex-start; justify-content: center;',
    '  padding: 6vh 16px 16px; box-sizing: border-box; }',
    '#ycSnippetView[hidden] { display: none; }',
    '#ycSnippetView .ysv-back { position: absolute; inset: 0; background: var(--backdrop); }',
    '#ycSnippetView .ysv-box { position: relative; display: flex; flex-direction: column; width: 760px; max-width: 100%;',
    '  max-height: 88vh; min-height: 0; box-sizing: border-box; overflow: hidden; text-align: left;',
    '  font-family: var(--ui); background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius); box-shadow: var(--shadow-drawer); outline: none; }',
    '#ycSnippetView .ysv-head { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0;',
    '  padding: 6px 6px 6px 16px; border-bottom: 1px solid var(--border); }',
    '#ycSnippetView .ysv-head h2 { flex: 1 1 auto; min-width: 0; margin: 0; font-size: var(--fs-lg); font-weight: 600; color: var(--text);',
    '  overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-x { flex: 0 0 auto; width: var(--ctl-h); height: var(--ctl-h); min-width: 0; margin: 0; padding: 0;',
    '  cursor: pointer; font-size: var(--fs); background: transparent; color: var(--text-muted); border: 0;',
    '  border-radius: var(--radius-sm); }',
    // one scrolling column: its children are plain blocks, so none of them is squashed
    '#ycSnippetView .ysv-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; padding: 10px 16px; }',
    '#ycSnippetView .ysv-body > * { margin: 0 0 10px; max-width: 100%; box-sizing: border-box; }',
    '#ycSnippetView .ysv-body > *:last-child { margin-bottom: 0; }',
    '#ycSnippetView .ysv-body > [hidden] { display: none; }',
    '#ycSnippetView .ysv-msg { font-size: var(--fs); color: var(--text); overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-from, #ycSnippetView .ysv-facts { font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-title { font-size: var(--fs); font-weight: 600; color: var(--text); overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-label { font-size: var(--fs-sm); font-weight: 600; color: var(--text-muted); margin-bottom: 4px; overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-name { padding: 6px 10px; font-size: var(--fs-sm); line-height: 1.45; overflow-wrap: anywhere;',
    '  color: var(--text); background: var(--surface-sunken); border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycSnippetView .ysv-claim { padding: 8px 10px; font-size: var(--fs-sm); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;',
    '  color: var(--text); background: var(--surface-sunken); border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycSnippetView .ysv-warn, #ycSnippetView .ysv-note { display: flex; gap: 8px; align-items: flex-start; padding: 8px 10px;',
    '  font-size: var(--fs-sm); line-height: 1.4; color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius-sm); overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-warn { background: var(--warn-soft); border-left: 3px solid var(--warn-fill); }',
    '#ycSnippetView .ysv-warn i { flex: 0 0 auto; margin-top: 2px; color: var(--warn); }',
    '#ycSnippetView .ysv-note { flex-wrap: wrap; align-items: center; background: var(--surface-sunken); }',
    '#ycSnippetView .ysv-note span { flex: 1 1 180px; min-width: 0; }',
    '#ycSnippetView pre.ysv-code { display: block; max-height: 40vh; min-height: 60px; padding: 8px 10px; overflow: auto;',
    '  font-family: var(--mono); font-size: 13px; line-height: 1.45; tab-size: 2; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface);',
    '  color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycSnippetView pre.ysv-code:focus-visible, #ycSnippetView pre.ysv-out:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    '#ycSnippetView .ysv-status { font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycSnippetView .ysv-status:empty { display: none; }',
    '#ycSnippetView pre.ysv-out { display: block; max-height: 40vh; padding: 8px 10px; overflow: auto;',
    '  font-family: var(--mono); font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;',
    '  background: var(--surface-sunken); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius-sm); }',
    '#ycSnippetView pre.ysv-out[hidden] { display: none; }',
    '#ycSnippetView pre.ysv-out.is-error { color: var(--danger); border-color: var(--danger); }',
    '#ycSnippetView .ysv-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px;',
    '  padding: 8px 16px; border-top: 1px solid var(--border); }',
    '#ycSnippetView .ysv-btn { height: var(--ctl-h); min-width: 0; margin: 0; padding: 0 14px; cursor: pointer; font-size: var(--fs-sm);',
    '  background: var(--surface); color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycSnippetView .ysv-btn[hidden] { display: none; }',
    '#ycSnippetView .ysv-btn:disabled { opacity: .55; cursor: default; }',
    '#ycSnippetView .ysv-run { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 600; }',
    '#ycSnippetView .ysv-x:hover, #ycSnippetView .ysv-btn:not(.ysv-run):not(:disabled):hover { background: var(--hover); color: var(--text); }',
    '#ycSnippetView .ysv-x:focus-visible, #ycSnippetView .ysv-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    '@media (max-width: 768px) {',
    '  #ycSnippetView { padding: 0; }',
    '  #ycSnippetView .ysv-box { width: 100%; height: 100%; max-width: none; max-height: none; border: 0; border-radius: 0;',
    '    padding-bottom: env(safe-area-inset-bottom); }',
    '  #ycSnippetView .ysv-body, #ycSnippetView .ysv-foot { padding-left: 12px; padding-right: 12px; }',
    '}',
  ].join('\n');

  var D = null;                    // the DOM, built on first open
  var S = null;                    // the open view: { id, snip, running, run, stop, text, from }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, text, act) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.setAttribute('data-ysv', act);
    return b;
  }

  function ensureDom() {
    if (D && D.root.isConnected) return D;
    if (!document.getElementById('ycSnippetViewCss')) {
      var st = el('style');
      st.id = 'ycSnippetViewCss';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    var root = el('div');
    root.id = 'ycSnippetView';
    root.hidden = true;
    var back = el('div', 'ysv-back');
    var boxEl = el('div', 'ysv-box');
    boxEl.setAttribute('role', 'dialog');
    boxEl.setAttribute('aria-modal', 'true');
    boxEl.setAttribute('aria-labelledby', 'ysvTitle');
    boxEl.tabIndex = -1;
    var head = el('div', 'ysv-head');
    var h = el('h2', null, T.heading);
    h.id = 'ysvTitle';
    var x = button('ysv-x', null, 'close');
    x.setAttribute('aria-label', 'Close');
    x.appendChild(el('i', 'fa-solid fa-xmark'));
    head.appendChild(h);
    head.appendChild(x);

    var body = el('div', 'ysv-body');
    var msg = el('div', 'ysv-msg');
    msg.setAttribute('aria-live', 'polite');
    var from = el('div', 'ysv-from');
    var nameWrap = el('div', 'ysv-namewrap');
    nameWrap.appendChild(el('div', 'ysv-label', T.nameLabel));
    var name = el('div', 'ysv-name');
    nameWrap.appendChild(name);
    var title = el('div', 'ysv-title');
    var facts = el('div', 'ysv-facts');
    var claimWrap = el('div', 'ysv-claimwrap');
    claimWrap.appendChild(el('div', 'ysv-label', T.claimLabel));
    var claim = el('div', 'ysv-claim');
    claimWrap.appendChild(claim);
    var warn = el('div', 'ysv-warn');
    warn.setAttribute('role', 'note');
    warn.appendChild(el('i', 'fa-solid fa-triangle-exclamation'));
    warn.appendChild(el('span', null, T.warn));
    var hid = el('div', 'ysv-warn ysv-hidden');
    hid.setAttribute('role', 'note');
    hid.appendChild(el('i', 'fa-solid fa-eye-slash'));
    var hidText = el('span');
    hid.appendChild(hidText);
    var letters = el('div', 'ysv-note ysv-letters');
    letters.setAttribute('role', 'note');
    letters.appendChild(el('span', null, T.letters));
    var newer = el('div', 'ysv-note ysv-newer');
    newer.appendChild(el('span', null, T.newer));
    var openNewer = button('ysv-btn ysv-open-newer', T.openNewer, 'newer');
    newer.appendChild(openNewer);
    var codeWrap = el('div', 'ysv-codewrap');
    codeWrap.appendChild(el('div', 'ysv-label', T.codeLabel));
    var code = el('pre', 'ysv-code');
    code.tabIndex = 0;
    code.setAttribute('aria-label', 'The filed code (read-only)');
    codeWrap.appendChild(code);
    var state = el('div', 'ysv-note ysv-state');
    state.setAttribute('role', 'note');
    var stateText = el('span');
    state.appendChild(stateText);
    var status = el('div', 'ysv-status');
    status.setAttribute('aria-live', 'polite');
    var out = el('pre', 'ysv-out');
    out.hidden = true;
    out.tabIndex = 0;
    out.setAttribute('aria-label', 'Result');
    [msg, from, nameWrap, title, facts, claimWrap, warn, hid, letters, newer, codeWrap, state, status, out].forEach(function (n) { body.appendChild(n); });

    var foot = el('div', 'ysv-foot');
    var copy = button('ysv-btn ysv-copy', 'Copy output', 'copy');
    var discard = button('ysv-btn ysv-discard', 'Discard', 'discard');
    var close = button('ysv-btn ysv-close', 'Close', 'close');
    var stop = button('ysv-btn ysv-stop', 'Stop', 'stop');
    var run = button('ysv-btn ysv-run', 'Run', 'run');
    [copy, discard, close, stop, run].forEach(function (n) { foot.appendChild(n); });

    boxEl.appendChild(head);
    boxEl.appendChild(body);
    boxEl.appendChild(foot);
    root.appendChild(back);
    root.appendChild(boxEl);
    document.body.appendChild(root);

    root.addEventListener('keydown', onKey);
    root.addEventListener('keyup', onKeyUp);
    root.addEventListener('click', onClick);
    back.addEventListener('mousedown', function (e) { e.preventDefault(); });
    D = { root: root, box: boxEl, x: x, msg: msg, from: from, nameWrap: nameWrap, name: name, letters: letters, title: title, facts: facts, claimWrap: claimWrap, claim: claim,
      warn: warn, hid: hid, hidText: hidText, newer: newer, openNewer: openNewer, codeWrap: codeWrap, code: code,
      state: state, stateText: stateText, status: status, out: out, copy: copy, discard: discard, close: close, stop: stop, run: run };
    return D;
  }

  /** Everything off the screen but the heading and Close: the start of every open, and of every close. */
  function blank() {
    [D.from, D.nameWrap, D.title, D.facts, D.claimWrap, D.warn, D.hid, D.letters, D.newer, D.codeWrap, D.state].forEach(function (n) { n.hidden = true; });
    [D.from, D.name, D.title, D.facts, D.claim, D.hidText, D.code, D.stateText, D.status, D.out, D.msg].forEach(function (n) { n.textContent = ''; });
    D.msg.hidden = false;
    D.out.hidden = true;
    D.out.classList.remove('is-error');
    [D.copy, D.discard, D.stop, D.run].forEach(function (n) { n.hidden = true; n.disabled = false; });
  }

  // ── who is shown Run (display only: the server decides) ──────────────
  function superuserHere() {
    try {
      var u = window.firmData && window.firmData.currentUser;
      if (!u || document.body.classList.contains('view-as-active')) return false;
      return String(u.roles || '').split(',').map(function (r) { return r.trim(); }).indexOf('su') >= 0;
    } catch (_) { return false; }
  }

  function setStatus(t) { D.status.textContent = t; }

  // ── opening (rule 3: fetch and show, nothing else) ───────────────────
  function open(id) {
    ensureDom();
    if (S && S.stop) S.stop('stopped');
    var from = S ? S.from : document.activeElement;
    var mine = S = { id: id, snip: null, running: false, run: null, stop: null, text: '', from: from };
    blank();
    D.msg.textContent = T.loading;
    D.root.hidden = false;
    document.addEventListener('keydown', onGuardKey, true);
    D.box.focus();                             // the dialog itself: never Run
    Promise.resolve().then(function () {
      if (typeof window.apiSend !== 'function') throw new Error('apiSend is not available');
      return window.apiSend(READ_URL + id, 'GET');
    }).then(function (r) {
      if (S !== mine) return;
      var s = r && r.status === 'success' ? r.snippet : null;
      if (!s || typeof s !== 'object' || s.id !== id || typeof s.code !== 'string') throw new Error('unexpected answer');
      mine.snip = s;
      render(mine);
    }).catch(function (e) {
      if (S !== mine) return;
      blank();
      D.msg.textContent = e && e.status === 404 ? T.notFound : T.loadFailed;
    });
  }

  function render(mine) {
    var s = mine.snip;
    blank();
    D.msg.hidden = true;
    var name = s.client_name == null ? '' : String(s.client_name).trim();
    D.from.textContent = name ? T.filedNamed : T.filedUnnamed;
    D.name.textContent = visible(name);          // alone on its own labelled line: it cannot pass for this page's words
    D.title.textContent = visible(s.title);
    var facts = [];
    var when = whenText(s.created_at);
    if (when) facts.push('Filed ' + when);
    if (Number.isInteger(s.version)) facts.push('version ' + s.version);
    var lines = lineCount(s.code);
    facts.push(lines === 1 ? '1 line' : lines + ' lines');
    if (Number.isInteger(s.bytes)) facts.push(s.bytes + ' bytes');
    D.facts.textContent = facts.join(' · ');
    D.claim.textContent = visible(s.purpose, '\n');
    D.code.textContent = visible(s.code, CODE_KEEP);   // the whole text, never cut
    var n = hiddenCount(s.code, CODE_KEEP);
    D.hidText.textContent = n ? T.hidden.replace('{n}', function () { return String(n); }) : '';
    [D.from, D.title, D.facts, D.claimWrap, D.codeWrap].forEach(function (x) { x.hidden = false; });
    D.nameWrap.hidden = !name;
    D.hid.hidden = !n;
    D.letters.hidden = !hasOtherLetters(s.code);
    var hasNewer = Number.isSafeInteger(s.newer_id) && s.newer_id > 0 && s.newer_id !== s.id;
    D.newer.hidden = !hasNewer;
    // Run is offered only for a snippet the server calls runnable, to someone the shell knows as a superuser.
    var why = '';
    if (s.runnable !== true) why = typeof s.reason === 'string' && s.reason ? s.reason : 'This snippet can no longer be run.';
    else if (!superuserHere()) why = T.suOnly;
    else if (!window.ycSealedBox) why = T.noBox;
    D.stateText.textContent = why;
    D.state.hidden = !why;
    D.warn.hidden = !!why;
    D.run.hidden = !!why;
    D.discard.hidden = s.withdrawn === true;   // already discarded: nothing left to discard
  }

  function close() {
    if (!S) return;
    var s = S;
    if (s.stop) s.stop('stopped');
    S = null;
    document.removeEventListener('keydown', onGuardKey, true);
    if (D) { blank(); D.root.hidden = true; }
    try {
      if (s.from && s.from.isConnected && typeof s.from.focus === 'function') s.from.focus();
    } catch (_) { /* gone */ }
  }

  // ── output (the Code window's sealed mode, drawn here) ───────────────
  function show(mine, text, isError) {
    mine.text = text;
    D.out.textContent = text.length > OUT_MAX
      ? text.slice(0, OUT_MAX) + '\n… ' + (text.length - OUT_MAX) + ' more characters (Copy output takes them all)'
      : text;
    D.out.classList.toggle('is-error', !!isError);
    D.out.hidden = false;
    D.copy.hidden = false;
  }
  function renderRun(mine, run) {
    show(mine, run.logs + (run.result === null ? '' : (run.logs ? '\n' : '') + run.result), run.error);
  }
  function emitter(mine, run) {
    return function emit(level, args) {
      if (S !== mine || mine.run !== run || run.truncated) return;
      var line = '[' + level + '] ' + Array.from(args).map(format).join(' ') + '\n';
      var notice = '\n… console output limit reached; further messages are omitted.\n';
      var room = OUT_MAX - notice.length - run.logs.length;
      run.logs += line.slice(0, room);
      if (line.length > room) { run.logs += notice; run.truncated = true; }
      renderRun(mine, run);
    };
  }
  function idle(mine) {
    mine.running = false;
    mine.stop = null;
    if (S !== mine) return;
    D.run.disabled = false;
    D.discard.disabled = false;
    D.openNewer.disabled = false;
    D.stop.hidden = true;
  }

  // ── Run (rule 5) ─────────────────────────────────────────────────────
  async function run() {
    if (!S || S.running || !S.snip || D.run.hidden || D.run.disabled) return;
    var mine = S, snip = mine.snip;
    if (!window.ycSealedBox || typeof window.ycSealedBox.run !== 'function') { setStatus(T.noBox); return; }
    mine.running = true;
    var rec = mine.run = { logs: '', result: null, error: false, truncated: false };
    mine.text = '';
    D.out.hidden = true;
    D.copy.hidden = true;
    D.run.disabled = true;
    D.discard.disabled = true;
    D.openNewer.disabled = true;
    D.box.focus();                             // rule 3: Run does not hold the focus across a run
    setStatus('Recording the run…');
    var r;
    try {
      r = await window.apiSend(RUN_URL, 'POST', { snippet_id: snip.id, mode: 'sealed' });
      if (!r || r.status !== 'success') { r = null; throw new Error('unexpected answer from ' + RUN_URL); }
      // A server that did not open a SEALED run of THIS snippet does not judge the run's calls: run nothing.
      if (r.mode !== 'sealed' || !Number.isSafeInteger(r.run_id) || r.run_id < 1 || r.snippet_id !== snip.id || typeof r.code !== 'string') {
        throw new Error('the server did not open a sealed run of this snippet');
      }
    } catch (e) {
      idle(mine);
      if (S === mine) {
        setStatus(T.notRecorded);
        show(mine, e && e.status === 409 && e.body && typeof e.body.message === 'string' ? e.body.message : formatError(e), true);
      }
      // The server opened a run and its answer failed the checks above: nothing ran, so close the run it opened.
      if (r && Number.isSafeInteger(r.run_id) && r.run_id > 0) {
        try { await window.apiSend(RUN_URL + '/' + r.run_id + '/finish', 'POST', { status: 'error', duration_ms: 0 }); } catch (_) { /* best effort */ }
      }
      return;
    }
    var t0 = Date.now(), ok = false, message;
    if (r.code !== snip.code) {
      // What the person read is what runs, or nothing does.
      rec.error = true;
      rec.result = T.changed;
      message = 'Not run.';
    } else if (S !== mine) {
      message = '';                            // closed while the run was being recorded: nothing starts
    } else {
      setStatus('Running…');
      var outcome;
      try {
        var handle = window.ycSealedBox.run(r.code, { runId: r.run_id, onLog: emitter(mine, rec) });
        mine.stop = handle.stop;
        D.stop.hidden = false;
        outcome = await handle.done;
      } catch (e) {
        outcome = { ok: false, error: formatError(e), killed: null, line: null };
      }
      ok = outcome.ok === true;
      var took = Math.min(2147483647, Math.max(0, Date.now() - t0));
      if (ok) {
        rec.result = format(outcome.value);
        message = 'Done in ' + took + ' ms.';
      } else if (outcome.killed && outcome.killed !== 'error') {
        rec.result = stopText(outcome.killed);
        message = rec.result + ' (' + took + ' ms)';
      } else {
        rec.result = String(outcome.error || 'Error') + (outcome.line ? '\n(line ' + outcome.line + ' of the code)' : '');
        message = 'Threw an error in ' + took + ' ms.';
      }
      rec.error = !ok;
    }
    var duration = Math.min(2147483647, Math.max(0, Date.now() - t0));
    idle(mine);
    if (S === mine && mine.run === rec && rec.result !== null) { renderRun(mine, rec); setStatus(message + ' Recording outcome…'); }
    // Best-effort, after the run: a failure here never runs the code again or hides its result.
    try {
      var finished = await window.apiSend(RUN_URL + '/' + r.run_id + '/finish', 'POST', { status: ok ? 'success' : 'error', duration_ms: duration });
      if (!finished || finished.status !== 'success') throw new Error('Outcome not recorded');
    } catch (_) {
      message += ' Completion could not be recorded.';
    }
    if (S === mine && mine.run === rec) setStatus(message);
  }

  // ── Discard ──────────────────────────────────────────────────────────
  function confirmDiscard() {
    var Sw = window.Swal;
    if (Sw && typeof Sw.fire === 'function') {
      return Promise.resolve(Sw.fire({
        icon: 'warning', titleText: T.discardTitle, text: T.discardText,
        showCancelButton: true, confirmButtonText: 'Discard', cancelButtonText: 'Keep', focusCancel: true,
      })).then(function (r) { return !!(r && r.isConfirmed); }, function () { return false; });
    }
    try { return Promise.resolve(window.confirm(T.discardTitle + ' ' + T.discardText) === true); } catch (_) { return Promise.resolve(false); }
  }
  async function discard() {
    if (!S || S.running || !S.snip || D.discard.hidden || D.discard.disabled) return;
    var mine = S;
    D.discard.disabled = true;
    var yes = await confirmDiscard();
    if (S !== mine) return;
    if (!yes) { D.discard.disabled = false; return; }
    try {
      var r = await window.apiSend(READ_URL + mine.snip.id + '/withdraw', 'POST', {});
      if (!r || r.status !== 'success') throw new Error('unexpected answer');
    } catch (e) {
      if (S === mine) { D.discard.disabled = false; setStatus(T.discardFailed); }
      return;
    }
    if (S !== mine) return;
    mine.snip = Object.assign({}, mine.snip, { runnable: false, withdrawn: true, reason: T.discarded });
    var text = mine.text, wasError = D.out.classList.contains('is-error'), had = !D.out.hidden;
    render(mine);
    if (had) show(mine, text, wasError);       // an earlier run's output stays readable
  }

  function copyOutput() {
    if (!S) return;
    var text = S.text;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { setStatus('Output copied.'); },
          function () { setStatus('Copy failed — select the output and copy it.'); });
        return;
      }
    } catch (_) { /* fall through */ }
    setStatus('Copy is not available here — select the output and copy it.');
  }

  // ── events ───────────────────────────────────────────────────────────
  function usable(n) { return !n.hidden && !n.disabled && !(n.parentNode && n.parentNode.hidden); }
  function focusables() {
    // Run is LAST: reaching it takes the person's own Tab presses.
    return [D.x, D.openNewer, D.code, D.out, D.copy, D.discard, D.close, D.stop, D.run].filter(usable);
  }
  function onGuardKey(e) {
    var t = e.target;
    if (D.root.contains(t)) return;
    if (t && t.closest && t.closest('.swal2-container')) return;
    e.stopPropagation();
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') e.preventDefault();
    D.box.focus();
  }
  function onKey(e) {
    e.stopPropagation();                       // nothing behind the view hears a key typed in it
    if (!S) return;
    if (e.key === 'Escape') {
      if (e.isComposing) return;
      e.preventDefault(); close(); return;
    }
    if (e.key === 'Tab') {
      var f = focusables(), at = f.indexOf(document.activeElement);
      e.preventDefault();
      if (f.length) f[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      return;
    }
    // Rule 3. Enter or Space ON the Run button, while it has the focus, is the person's act: handled here, once.
    // The browser's own activation is cancelled (here, and for Space on keyup), so one press is never two runs;
    // a held key (repeat) and a key with a modifier start nothing. Anywhere else these keys do nothing.
    if (isActivationKey(e) && e.target === D.run) {
      e.preventDefault();
      if (!e.repeat && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && document.activeElement === D.run) run();
    }
  }
  function isActivationKey(e) { return e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'; }
  function onKeyUp(e) {
    e.stopPropagation();
    if (isActivationKey(e) && D && e.target === D.run) e.preventDefault();   // Space activates a button on keyup
  }
  function onClick(e) {
    if (!S) return;
    var t = e.target.closest ? e.target.closest('button') : null;
    if (!t || !D.root.contains(t)) return;
    var act = t.getAttribute('data-ysv');
    if (act === 'close') close();
    else if (act === 'run') run();
    else if (act === 'copy') copyOutput();
    else if (act === 'discard') discard();
    else if (act === 'stop') { if (S.stop) S.stop('stopped'); }
    else if (act === 'newer') {
      var s = S.snip;
      if (!S.running && s && Number.isSafeInteger(s.newer_id) && s.newer_id > 0) open(s.newer_id);
    }
  }

  window.ycSnippetView = Object.freeze({
    // No parameters, on purpose (rule 1): whatever a caller passes is ignored.
    openPending: function openPending() {
      var id = pending;
      pending = null;
      scrubAddress();
      if (id === null) return false;
      open(id);
      return true;
    },
    forget: function forget() { pending = null; scrubAddress(); close(); },
    close: function () { close(); },
    isOpen: function () { return !!S; },
    _visible: visible,
    _scan: scan,
    _lineCount: lineCount,
  });
})();
