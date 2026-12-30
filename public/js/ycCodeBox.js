/* public/js/ycCodeBox.js — the Code dialog: run JavaScript in the shell, as if
 * it were typed into the browser console.
 *
 *   window.ycCodeBox.open()    opens/resumes the local draft (no arguments)
 *   window.ycCodeBox.close()   closes it (a running snippet keeps running)
 *   window.ycCodeBox.forget()  the shell's sign-out: drops the draft, the output and a run's rows, stops a sealed run
 *   window.ycCodeBox.isOpen()  → boolean
 *   window.openCodeBox()       the page call the launcher's `code` item makes
 *                              (featureRegistry.js; index.html NO_ELEMENT)
 *
 * WHY it is open to all staff: the code runs as the signed-in user, in the
 * shell, with the shell's apiSend — exactly what the browser console already
 * gives anyone who opens it. It grants no access the user lacks; the server
 * judges every request. It is hidden (in no default layout: Ctrl-K → "code",
 * or a user's own shortcut / placement) because it is advanced, not because
 * it is privileged.
 *
 * Three rules that keep it no worse than the console:
 *   1. A fresh draft is EMPTY. Nothing fills it — no URL parameter, no launcher or
 *      firm action, no other page or frame. Code arrives only by the user
 *      typing or pasting it. Close preserves that draft in memory; only Clear
 *      or a page reload discards it. A remotely pre-filled box is one click from a link, i.e.
 *      a cross-user attack; the console has no such door, and neither may this.
 *      Code that an AI connection FILED for its person is shown by another module,
 *      public/js/ycSnippetView.js — the one, separate door for filed code: read-only,
 *      sealed only, its owner only. It never fills this window.
 *   2. Run is the user's own act: the Run button or Ctrl/⌘+Enter, never on
 *      paste or on open.
 *   3. Audited first: the code is posted to /api/code-box/runs
 *      (routes/api.codeBox.js → admin_audit_log, tool 'code_box') BEFORE it
 *      runs, and nothing runs unless that answers success. The requests a
 *      snippet makes are logged anyway (jwt_api_audit_log); this records the
 *      snippet itself, and is the only trace of one that reads the session
 *      token and sends it elsewhere.
 *
 * How it runs: compiled as an async function in the page's global scope, so
 * `await apiSend(...)` works and every page function is in reach. A single
 * expression shows its value (like the console: `1 + 1` → 2); anything else
 * runs as statements and shows what it `return`s. Variables do not survive
 * between runs (use window.x to keep one). The value is shown as JSON where
 * it can be (cycles, Maps, Sets, Errors and elements made readable), capped
 * at OUT_MAX characters on screen; Copy output copies all of it. A snippet
 * cannot be stopped once it runs — the same as the console. Close only hides
 * the dialog; reopening resumes the same draft, output and running state.
 * Each run gets a local console wrapper: log/info/warn/error/debug,
 * dir/dirxml/table/trace and assert appear live here and in DevTools;
 * console.clear clears captured messages. window.console is never replaced.
 * Console text is capped at OUT_MAX; Copy includes all retained text plus
 * the result. The server row is finished with browser-reported success/error
 * and duration (never output); a failed finish leaves the original run row.
 *
 * SEALED MODE (snippet box S1; a superuser sees the Sealed switch, off on
 * every fresh draft — the server, not this switch, decides who may open a
 * sealed run). With it on, rules 1–3 hold unchanged and the same text runs
 * NOT as page code but in a locked frame + worker (public/js/ycSealedBox.js):
 * it has apiSend(path, method, body), ask(question) and console, and nothing of
 * the page — not the page's apiSend, no window, no session token, no network of its own.
 * Each call is sent for it by the shell's apiSend, tagged with the run id,
 * and judged by the server before the route runs (lib/codeRunGate.js). The
 * run is posted with mode 'sealed' and runs only when the answer says
 * 'sealed' back. A sealed run CAN be stopped (the Stop button, or its time
 * limit); a request already sent is not unsent. A single expression shows its
 * value as in page mode; a syntax error is reported by the box with the line
 * of the code. Console lines appear here only (not in DevTools).
 * What a sealed run asks for through apiSend is done as the user, sends included.
 * A request of a sealed run that needed the person's OK is recorded on the
 * page by the box, not by the code: its block (ycSealedBox.confirmRecord)
 * stands above the output, the status line says "Paused: …" while one waits
 * and ends with their count. The output block holds only what the code
 * printed and returned.
 * A draft ticked Sealed is never run as page code: when the switch is
 * withdrawn under it (View-as began), Run refuses until Clear.
 * Page mode — the switch off, and everyone who is not shown it — is exactly
 * what it was.
 *
 * Draws in the shell document. z-index 1052: above the palette (1050), the
 * layout editor (1045) and the tool dialog (1040); below the icon picker
 * (1055) and SweetAlert2 (1060) — a snippet's own dialogs and toasts appear
 * on top of it. Keys typed inside it stop at its root (no launcher shortcut
 * or Ctrl-K fires from the editor) and Tab cycles inside it. While it is open
 * a capture-phase guard on the document stops any key aimed BEHIND it (focus
 * fallen to <body> or the shell: Esc closes, anything else puts focus back in
 * the editor) — except keys aimed at a SweetAlert (.swal2-container), which a
 * snippet's own dialog must still get.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var CODE_MAX = 65536;            // characters; routes/api.codeBox.js CODE_MAX
  var OUT_MAX = 200000;            // characters drawn; Copy output takes them all
  var AUDIT_URL = '/api/code-box/runs';
  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  var MAC = /Mac|iPhone|iPad/.test((navigator && navigator.platform) || '');
  var PLACEHOLDER_PAGE = "await apiSend('/api/…')";
  var PLACEHOLDER_SEALED = "return await apiSend('/api/…')";

  var D = null;                    // the DOM, built on first open
  var S = null;                    // draft/run retained until Clear, forget() (sign-out) or page reload

  // ── evaluation (pure) ────────────────────────────────────────────────
  /** Compile code as an async function: one expression returns its value;
   *  otherwise the code is the body. Throws the body's SyntaxError. */
  function compile(code) {
    var expr = String(code), end = expr.length;
    while (end > 0 && /[\s;]/.test(expr.charAt(end - 1))) end--;   // a loop: the regex form is quadratic on long runs
    expr = expr.slice(0, end);
    try {
      return { fn: new AsyncFunction('console', 'return (async function(){ return (' + expr + '\n); }).call(this);'), expr: true, text: expr };
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
    return { fn: new AsyncFunction('console', 'return (async function(){\n' + code + '\n}).call(this);'), expr: false };
  }

  // Duck-typed, not instanceof: a value made in a pane's frame is another
  // realm's Map / Error / element.
  function tagOf(x) { return Object.prototype.toString.call(x); }
  function isNode(x) { return !!x && typeof x === 'object' && typeof x.nodeType === 'number' && typeof x.nodeName === 'string'; }
  function nodeLabel(x) { return '<' + String(x.nodeName).toLowerCase() + (x.id ? '#' + x.id : '') + '>'; }

  /** A value as readable text: strings as they are, everything else as JSON
   *  where possible. */
  function format(v) {
    if (v === undefined) return 'undefined';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' && !isFinite(v)) return String(v);
    if (typeof v === 'function') return 'function ' + (v.name || '(anonymous)') + '()';
    if (typeof v === 'bigint') return String(v) + 'n';
    if (typeof v === 'symbol') return String(v);
    if (isNode(v)) return nodeLabel(v);
    var stack = [];                          // the ancestors of the value being written: a repeat is not a cycle
    try {
      var s = JSON.stringify(v, function (k, x) {
        while (stack.length && stack[stack.length - 1] !== this) stack.pop();
        if (typeof x === 'bigint') return String(x) + 'n';
        if (typeof x === 'number' && !isFinite(x)) return String(x);
        if (typeof x === 'function') return 'function ' + (x.name || '(anonymous)') + '()';
        if (!x || typeof x !== 'object') return x;
        if (isNode(x)) return nodeLabel(x);
        var tag = tagOf(x);
        if (tag === '[object Error]') return { name: x.name, message: x.message };
        if (tag === '[object Map]') x = { Map: Array.from(x.entries()) };
        else if (tag === '[object Set]') x = { Set: Array.from(x.values()) };
        else if (stack.indexOf(x) >= 0) return '[Circular]';
        stack.push(x);
        return x;
      }, 2);
      return s === undefined ? String(v) : s;
    } catch (_) {
      try { return String(v); } catch (__) { return '[unprintable value]'; }
    }
  }

  /** An error as readable text; an apiSend ApiError also shows its HTTP
   *  status and response body. Duck-typed, not instanceof: an error made in a
   *  pane's frame is another realm's Error. */
  function formatError(e) {
    if (!e || typeof e !== 'object' || typeof e.message !== 'string') return 'Thrown: ' + format(e);
    var out = e.stack && e.stack.indexOf(e.message) >= 0 ? String(e.stack) : e.name + ': ' + e.message;
    if (e.name === 'ApiError') {
      out = 'ApiError: ' + e.message + '\n' + (e.method || '') + ' ' + (e.url || '') + ' → HTTP ' + e.status;
      if (e.body) out += '\n' + format(e.body);
    }
    return out;
  }

  // ── DOM ──────────────────────────────────────────────────────────────
  var CSS = [
    '#ycCodeBox { position: fixed; inset: 0; z-index: 1052; display: flex; align-items: flex-start; justify-content: center;',
    '  padding: 6vh 16px 16px; box-sizing: border-box; }',
    '#ycCodeBox[hidden] { display: none; }',
    '#ycCodeBox .ycb-back { position: absolute; inset: 0; background: var(--backdrop); }',
    '#ycCodeBox .ycb-box { position: relative; display: flex; flex-direction: column; width: 760px; max-width: 100%;',
    '  max-height: 88vh; min-height: 0; box-sizing: border-box; overflow: hidden; text-align: left;',
    '  font-family: var(--ui); background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius); box-shadow: var(--shadow-drawer); outline: none; }',
    '#ycCodeBox .ycb-head { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0;',
    '  padding: 6px 6px 6px 16px; border-bottom: 1px solid var(--border); }',
    '#ycCodeBox .ycb-head h2 { flex: 1 1 auto; min-width: 0; margin: 0; font-size: var(--fs-lg); font-weight: 600; color: var(--text); }',
    '#ycCodeBox .ycb-x { flex: 0 0 auto; width: var(--ctl-h); height: var(--ctl-h); min-width: 0; margin: 0; padding: 0;',
    '  cursor: pointer; font-size: var(--fs); background: transparent; color: var(--text-muted); border: 0;',
    '  border-radius: var(--radius-sm); }',
    '#ycCodeBox .ycb-warn { flex: 0 0 auto; display: flex; gap: 8px; align-items: flex-start; margin: 10px 16px 0; padding: 8px 10px;',
    '  font-size: var(--fs-sm); line-height: 1.4; color: var(--text); background: var(--warn-soft);',
    '  border: 1px solid var(--border-strong); border-left: 3px solid var(--warn-fill); border-radius: var(--radius-sm);',
    '  overflow-wrap: anywhere; }',
    '#ycCodeBox .ycb-warn i { flex: 0 0 auto; margin-top: 2px; color: var(--warn); }',
    // The body scrolls when its parts cannot all fit (a short screen, a sealed run's record of confirmations above
    // the output): the output gives way first, down to one line, and nothing is drawn under the foot.
    '#ycCodeBox .ycb-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 8px; min-height: 0; min-width: 0; padding: 10px 16px;',
    '  overflow-x: hidden; overflow-y: auto; }',
    '#ycCodeBox textarea.ycb-code { flex: 0 0 auto; display: block; width: 100%; height: 220px; min-height: 120px; margin: 0;',
    '  padding: 8px 10px; box-sizing: border-box; resize: vertical; font-family: var(--mono);',
    '  font-size: 13px; line-height: 1.45; tab-size: 2; white-space: pre; overflow: auto; background: var(--surface); color: var(--text);',
    '  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycCodeBox textarea.ycb-code:focus { border-color: var(--accent); outline: 2px solid var(--accent-soft); }',
    '#ycCodeBox .ycb-status { flex: 0 0 auto; font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycCodeBox .ycb-status:empty { display: none; }',
    '#ycCodeBox .ycb-out { flex: 1 1 auto; min-height: 36px; max-height: 40vh; margin: 0; padding: 8px 10px; overflow: auto;',
    '  box-sizing: border-box; font-family: var(--mono); font-size: 12px; line-height: 1.45;',
    '  white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface-sunken); color: var(--text);',
    '  border: 1px solid var(--border); border-radius: var(--radius-sm); }',
    '#ycCodeBox .ycb-out[hidden] { display: none; }',
    '#ycCodeBox .ycb-out.is-error { color: var(--danger); border-color: var(--danger); }',
    '#ycCodeBox .ycb-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;',
    '  padding: 8px 16px; border-top: 1px solid var(--border); }',
    '#ycCodeBox .ycb-hint { flex: 1 1 160px; min-width: 0; font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycCodeBox .ycb-btn { height: var(--ctl-h); min-width: 0; margin: 0; padding: 0 14px; cursor: pointer; font-size: var(--fs-sm);',
    '  background: var(--surface); color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycCodeBox .ycb-btn[hidden] { display: none; }',
    '#ycCodeBox .ycb-btn:disabled { opacity: .55; cursor: default; }',
    '#ycCodeBox .ycb-mode { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-width: 0; }',
    '#ycCodeBox .ycb-mode[hidden] { display: none; }',
    '#ycCodeBox .ycb-mode label { display: inline-flex; align-items: center; gap: 6px; margin: 0; cursor: pointer;',
    '  font-size: var(--fs-sm); font-weight: 600; color: var(--text); }',
    '#ycCodeBox .ycb-mode input.ycb-sealed { width: auto; margin: 0; }',
    '#ycCodeBox .ycb-mode-note { flex: 1 1 200px; min-width: 0; font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycCodeBox .ycb-mode-note[hidden] { display: none; }',
    '#ycCodeBox .ycb-run { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 600; }',
    '#ycCodeBox .ycb-x:hover, #ycCodeBox .ycb-btn:not(.ycb-run):not(:disabled):hover { background: var(--hover); color: var(--text); }',
    '#ycCodeBox .ycb-x:focus-visible, #ycCodeBox .ycb-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    '@media (max-width: 768px) {',
    '  #ycCodeBox { padding: 0; }',
    '  #ycCodeBox .ycb-box { width: 100%; height: 100%; max-width: none; max-height: none; border: 0; border-radius: 0;',
    '    padding-bottom: env(safe-area-inset-bottom); }',
    '  #ycCodeBox .ycb-warn { margin: 8px 12px 0; }',
    '  #ycCodeBox .ycb-body, #ycCodeBox .ycb-foot { padding-left: 12px; padding-right: 12px; }',
    '  #ycCodeBox textarea.ycb-code { height: 160px; }',
    '}',
  ].join('\n');

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, text, act) {
    var b = el('button', cls, text);
    b.type = 'button';
    if (act) b.setAttribute('data-ycb', act);
    return b;
  }

  function ensureDom() {
    if (D && D.root.isConnected) return D;
    if (!document.getElementById('ycCodeBoxCss')) {
      var st = el('style');
      st.id = 'ycCodeBoxCss';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    var root = el('div');
    root.id = 'ycCodeBox';
    root.hidden = true;
    var back = el('div', 'ycb-back');
    var box = el('div', 'ycb-box');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'ycbTitle');
    box.tabIndex = -1;
    var head = el('div', 'ycb-head');
    var h = el('h2', null, 'Code');
    h.id = 'ycbTitle';
    var x = button('ycb-x', null, 'close');
    x.setAttribute('aria-label', 'Close');
    x.appendChild(el('i', 'fa-solid fa-xmark'));
    head.appendChild(h);
    head.appendChild(x);
    var warn = el('div', 'ycb-warn');
    warn.setAttribute('role', 'note');
    warn.appendChild(el('i', 'fa-solid fa-triangle-exclamation'));
    warn.appendChild(el('span', null,
      'Code here runs as you, with everything your login can do — like the browser console. '
      + 'Only run code from someone you trust at the firm. Never paste code sent in an email or text, '
      + 'found on a website, or read to you by a caller: anyone asking you to do that is attempting a scam. '
      + 'Code your own connected AI app wrote for something you asked it: read it first, and run it only if it does that one thing — if you cannot tell, ask IT. '
      + 'Every run is recorded.'));
    var body = el('div', 'ycb-body');
    var ta = el('textarea', 'ycb-code');
    ta.setAttribute('aria-label', 'Code to run');
    ta.setAttribute('spellcheck', 'false');
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('wrap', 'off');
    ta.placeholder = PLACEHOLDER_PAGE;
    // Sealed mode: shown to a superuser only (open() decides), off on a fresh draft.
    var mode = el('div', 'ycb-mode');
    mode.hidden = true;
    var modeLabel = el('label');
    var sealed = el('input', 'ycb-sealed');
    sealed.type = 'checkbox';
    modeLabel.appendChild(sealed);
    modeLabel.appendChild(el('span', null, 'Sealed'));
    var modeNote = el('span', 'ycb-mode-note',
      'Runs in a locked box, not as page code. It has apiSend(path, method, body), ask(question) and console — nothing else.');
    modeNote.hidden = true;
    mode.appendChild(modeLabel);
    mode.appendChild(modeNote);
    sealed.addEventListener('change', syncMode);
    var status = el('div', 'ycb-status');
    status.setAttribute('aria-live', 'polite');
    var out = el('pre', 'ycb-out');
    out.hidden = true;
    out.tabIndex = 0;
    out.setAttribute('aria-label', 'Result');
    body.appendChild(mode);
    body.appendChild(ta);
    body.appendChild(status);
    body.appendChild(out);
    var foot = el('div', 'ycb-foot');
    var hint = el('span', 'ycb-hint', (MAC ? '⌘' : 'Ctrl') + '+Enter runs. More than one statement? End with return x to see x.');
    var copy = button('ycb-btn ycb-copy', 'Copy output', 'copy');
    copy.hidden = true;
    var clear = button('ycb-btn ycb-clear', 'Clear', 'clear');
    var close = button('ycb-btn ycb-close', 'Close', 'close');
    var run = button('ycb-btn ycb-run', 'Run', 'run');
    var stop = button('ycb-btn ycb-stop', 'Stop', 'stop');
    stop.hidden = true;
    foot.appendChild(hint);
    foot.appendChild(copy);
    foot.appendChild(clear);
    foot.appendChild(close);
    foot.appendChild(stop);
    foot.appendChild(run);
    box.appendChild(head);
    box.appendChild(warn);
    box.appendChild(body);
    box.appendChild(foot);
    root.appendChild(back);
    root.appendChild(box);
    document.body.appendChild(root);

    root.addEventListener('keydown', onKey);
    root.addEventListener('click', onClick);
    // a press on the backdrop never blurs the editor, and never closes the
    // dialog: a stray click must not throw away pasted code
    back.addEventListener('mousedown', function (e) { e.preventDefault(); });
    D = { root: root, box: box, ta: ta, status: status, out: out, copy: copy, clear: clear, run: run,
      stop: stop, mode: mode, sealed: sealed, modeNote: modeNote };
    return D;
  }

  // ── sealed mode ──────────────────────────────────────────────────────
  /** Is the Sealed switch offered? A superuser's own session, with the box
   *  loaded. Only what the dialog shows: the server refuses anyone else. */
  function sealedOffered() {
    try {
      var u = window.firmData && window.firmData.currentUser;
      if (!u || !window.ycSealedBox) return false;
      if (document.body.classList.contains('view-as-active')) return false;
      return String(u.roles || '').split(',').map(function (r) { return r.trim(); }).indexOf('su') >= 0;
    } catch (_) { return false; }
  }
  function sealedOn() { return !!D && !D.mode.hidden && D.sealed.checked; }
  function syncMode() {
    var on = sealedOn();
    D.modeNote.hidden = !on;
    D.ta.placeholder = on ? PLACEHOLDER_SEALED : PLACEHOLDER_PAGE;
  }
  var SEALED_GONE = 'Sealed is no longer available here. Clear the draft to run it as page code.';
  var STOP_TEXT = {
    'stopped': 'Stopped.',
    'time limit': 'Stopped: the time limit was reached.',
    'call cap': 'Stopped: too many api calls in one run.',
    'ask cap': 'Stopped: too many questions in one run.',
    'confirm cap': 'Stopped: too many requests in one run that needed your confirmation.',
    'message cap': 'Stopped: too much output in one run.',
    'no frame': 'Not run: the sealed box did not start.',
  };

  // ── the session ──────────────────────────────────────────────────────
  // No parameters, on purpose (rule 1 above): whatever a caller passes is
  // ignored. Only the current local draft may be resumed.
  function open() {
    ensureDom();
    if (S) {
      if (D.root.hidden) S.from = document.activeElement;
      // The switch may be withdrawn (View-as began); its tick is KEPT, so run() can
      // refuse a draft written for the box instead of running it as page code.
      if (!S.running) { D.mode.hidden = !sealedOffered(); syncMode(); }
      D.root.hidden = false;
      document.addEventListener('keydown', onGuardKey, true);
      D.ta.focus();
      return;
    }
    S = { running: false, text: '', from: document.activeElement };
    D.ta.value = '';
    D.status.textContent = '';
    D.out.textContent = '';
    D.out.hidden = true;
    D.out.classList.remove('is-error');
    mountRecord(null);
    D.copy.hidden = true;
    D.run.disabled = false;
    D.clear.disabled = false;
    D.stop.hidden = true;
    D.sealed.checked = false;
    D.sealed.disabled = false;
    D.mode.hidden = !sealedOffered();
    syncMode();
    D.root.hidden = false;
    document.addEventListener('keydown', onGuardKey, true);
    D.ta.focus();
  }

  function close() {
    if (!S || D.root.hidden) return;
    var s = S;
    document.removeEventListener('keydown', onGuardKey, true);
    D.root.hidden = true;
    try {
      if (s.from && s.from.isConnected && typeof s.from.focus === 'function') s.from.focus();
    } catch (_) { /* gone */ }
  }

  // The shell's sign-out, and a sign-in as someone else: the draft, the output and the rows of a run are the
  // person's who just left, never the next sign-in's. A sealed run is stopped; page code that is still running
  // cannot be (it is the page's own), but nothing it prints or returns is drawn (S is no longer its session).
  function forget() {
    var s = S;
    if (s && s.stop) { try { s.stop('stopped'); } catch (_) { /* gone */ } }
    S = null;
    if (!D) return;
    document.removeEventListener('keydown', onGuardKey, true);
    D.root.hidden = true;
    D.ta.value = '';
    D.status.textContent = '';
    D.out.textContent = '';
    D.out.hidden = true;
    D.out.classList.remove('is-error');
    mountRecord(null);
    D.copy.hidden = true;
    D.stop.hidden = true;
    D.sealed.checked = false;
  }

  function clear() {
    if (!S || S.running) return;
    var from = S.from;
    S = null;
    open();
    S.from = from;
  }

  function setStatus(t) { D.status.textContent = t; }

  // Each snippet receives its own console. Never replace window.console:
  // unrelated app logs must not appear here or be attributed to this run.
  // Snapshots are bounded; callbacks from a previous run cannot change a new
  // run's output. Messages still go to the browser's original console too.
  function runEmitter(mine, run) {
    return function emit(level, args) {
      if (S !== mine || mine.run !== run || run.truncated) return;
      var line = '[' + level + '] ' + Array.from(args).map(format).join(' ') + '\n';
      var notice = '\n… console output limit reached; further messages are omitted.\n';
      var room = OUT_MAX - notice.length - run.logs.length;
      run.logs += line.slice(0, room);
      if (line.length > room) {
        run.logs += notice;
        run.truncated = true;
      }
      renderRun(run);
    };
  }

  function runConsole(mine, run) {
    var native = window.console;
    var local = Object.create(native);
    var emit = runEmitter(mine, run);
    ['log', 'info', 'warn', 'error', 'debug', 'dir', 'dirxml', 'table', 'trace'].forEach(function (name) {
      local[name] = function () {
        if (typeof native[name] === 'function') native[name].apply(native, arguments);
        emit(name, arguments);
      };
    });
    local.assert = function (condition) {
      if (typeof native.assert === 'function') native.assert.apply(native, arguments);
      if (!condition) emit('assert', arguments.length > 1 ? Array.from(arguments).slice(1) : ['Assertion failed']);
    };
    local.clear = function () {
      if (S !== mine || mine.run !== run) return;
      run.logs = '';
      run.truncated = false;
      renderRun(run);
    };
    return local;
  }

  // A sealed run's requests that needed the person's OK: the box's own record of them (public/js/ycSealedBox.js
  // confirmRecord), a block of its own ABOVE the output — never text in the output, which is the code's.
  function mountRecord(el) {
    if (D.record && D.record.parentNode) D.record.parentNode.removeChild(D.record);
    D.record = el || null;
    if (el) D.out.parentNode.insertBefore(el, D.out);
  }
  function confirmHook(mine, run, rec) {
    return function (event) {
      rec.onConfirm(event);
      if (S === mine && mine.run === run && mine.running) setStatus(rec.waiting() ? rec.statusText() : 'Running…');
    };
  }

  function renderRun(run) {
    show(run.logs + (run.result === null ? '' : (run.logs ? '\n' : '') + run.result), run.error);
  }

  function show(text, isError) {
    S.text = text;
    D.out.textContent = text.length > OUT_MAX
      ? text.slice(0, OUT_MAX) + '\n… ' + (text.length - OUT_MAX) + ' more characters (Copy output takes them all)'
      : text;
    D.out.classList.toggle('is-error', !!isError);
    D.out.hidden = false;
    D.copy.hidden = false;
  }

  async function run() {
    if (!S || S.running) return;
    var mine = S;
    var code = D.ta.value;
    if (!code.trim()) { setStatus('Type or paste some code first.'); return; }
    if (code.length > CODE_MAX) { setStatus('Too long: ' + code.length + ' characters (the limit is ' + CODE_MAX + ').'); return; }
    mine.run = null;                       // retire prior callbacks, even on a syntax error
    // A draft marked Sealed never runs as page code: once the switch is gone, only Clear unmarks it.
    if (D.sealed.checked && (D.mode.hidden || !sealedOffered())) { setStatus(SEALED_GONE); return; }
    var sealed = sealedOn();
    if (sealed && !window.ycSealedBox) { setStatus('Not run: sealed mode is not available.'); return; }
    var compiled = null;
    try {
      compiled = compile(code);            // compiled only; in sealed mode it is never called
    } catch (e) {
      // Sealed: the box compiles it for itself and reports the error with its line.
      if (!sealed) {
        setStatus(e && e.name === 'SyntaxError' ? 'Not run: the code has a syntax error.' : 'Not run: the code could not be compiled.');
        mountRecord(null);                 // the output is replaced: the rows of the run before go with it
        show(formatError(e), true);
        return;
      }
    }
    mine.running = true;
    var run = mine.run = { logs: '', result: null, error: false, truncated: false };
    D.out.hidden = true;
    D.copy.hidden = true;
    mountRecord(null);
    mine.text = '';
    D.run.disabled = true;
    D.clear.disabled = true;
    D.sealed.disabled = true;
    setStatus('Recording the run…');
    var r;
    try {
      r = await window.apiSend(AUDIT_URL, 'POST', sealed ? { code: code, mode: 'sealed' } : { code: code });
      if (!r || r.status !== 'success') throw new Error('unexpected answer from ' + AUDIT_URL);
      // A server that did not open a SEALED run does not judge the run's calls: run nothing.
      if (sealed && (r.mode !== 'sealed' || !Number.isSafeInteger(r.run_id) || r.run_id < 1)) {
        throw new Error('the server did not open a sealed run');
      }
    } catch (e) {
      if (S === mine) {
        mine.running = false;
        D.run.disabled = false;
        D.clear.disabled = false;
        D.sealed.disabled = false;
        setStatus('Not run: the run could not be recorded.');
        show(formatError(e), true);
      }
      return;
    }
    if (S !== mine) return;
    setStatus('Running…');
    var t0 = Date.now();
    var ok = true, value, message;
    if (sealed) {
      var outcome, record = null;
      try {
        var boxOpts = { runId: r.run_id, onLog: runEmitter(mine, run) };
        if (typeof window.ycSealedBox.confirmRecord === 'function') {
          record = window.ycSealedBox.confirmRecord();
          mountRecord(record.el);
          boxOpts.onConfirm = confirmHook(mine, run, record);
        }
        // one expression shows its value, as in page mode
        var handle = window.ycSealedBox.run(compiled && compiled.expr ? 'return (' + compiled.text + '\n);' : code, boxOpts);
        mine.stop = handle.stop;
        D.stop.hidden = false;
        outcome = await handle.done;
      } catch (e) {
        outcome = { ok: false, error: formatError(e), killed: null, line: null };
      }
      mine.stop = null;
      if (S === mine) D.stop.hidden = true;   // after forget() the Stop button is another session's, or already hidden
      ok = outcome.ok === true;
      var took = Math.min(2147483647, Math.max(0, Date.now() - t0));
      if (ok) {
        run.result = format(outcome.value);
        message = 'Done in ' + took + ' ms.';
      } else if (outcome.killed && outcome.killed !== 'error') {
        run.result = STOP_TEXT[outcome.killed] || 'Stopped.';
        message = run.result + ' (' + took + ' ms)';
      } else {
        run.result = String(outcome.error || 'Error')
          + (outcome.line ? '\n(line ' + outcome.line + ' of the code' + (compiled && compiled.expr ? ', run as one expression' : '') + ')' : '');
        message = 'Threw an error in ' + took + ' ms.';
      }
      if (record) message += record.summary();   // nothing when no request of the run needed an OK
      run.error = !ok;
    } else {
      try {
        value = await compiled.fn.call(window, runConsole(mine, run));
      } catch (e) {
        ok = false;
        value = e;
      }
    }
    var duration = Math.min(2147483647, Math.max(0, Date.now() - t0));
    if (!sealed) {
      run.error = !ok;
      run.result = ok ? format(value) : formatError(value);
      message = (ok ? 'Done' : 'Threw an error') + ' in ' + duration + ' ms.';
    }
    // forget() (a sign-out) ended this session while the code ran: its output is nobody's on this page now.
    // Nothing of it is drawn. The finish call below is still made, but after a sign-in as someone else the
    // server does not take it (the run is not that person's), so such a run's row normally keeps no outcome.
    if (S === mine) {
      renderRun(run);
      mine.running = false;
      D.run.disabled = false;
      D.clear.disabled = false;
      D.sealed.disabled = false;
      setStatus(message + ' Recording outcome…');
    }
    // Outcome is best-effort AFTER execution: failure must never run the
    // snippet again or hide its result. Old servers have no run_id yet.
    try {
      if (!Number.isSafeInteger(r.run_id) || r.run_id < 1) throw new Error('Missing run id');
      var finished = await window.apiSend(AUDIT_URL + '/' + r.run_id + '/finish', 'POST', {
        status: ok ? 'success' : 'error', duration_ms: duration,
      });
      if (!finished || finished.status !== 'success') throw new Error('Outcome not recorded');
    } catch (_) {
      message += ' Completion could not be recorded.';
    }
    if (S === mine && mine.run === run) setStatus(message);
  }

  function copyOutput() {
    if (!S) return;
    var mine = S, text = S.text;
    // the clipboard answers later (a permission prompt): by then forget() may have ended this session
    var say = function (t) { if (S === mine) setStatus(t); };
    var done = function () { say('Output copied.'); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { say('Copy failed — select the output and copy it.'); });
        return;
      }
    } catch (_) { /* fall through */ }
    setStatus('Copy is not available here — select the output and copy it.');
  }

  // ── events ───────────────────────────────────────────────────────────
  function focusables() {
    var list = [D.root.querySelector('.ycb-x')];
    if (!D.mode.hidden && !D.sealed.disabled) list.push(D.sealed);
    list.push(D.ta);
    if (D.record && !D.record.hidden) list.push(D.record);
    if (!D.out.hidden) list.push(D.out);
    if (!D.copy.hidden) list.push(D.copy);
    if (!D.clear.disabled) list.push(D.clear);
    list.push(D.root.querySelector('.ycb-close'));
    if (!D.stop.hidden) list.push(D.stop);
    if (!D.run.disabled) list.push(D.run);
    return list;
  }

  /** The document's capture-phase guard, present only while open: a key
   *  aimed BEHIND the dialog never reaches the page (Ctrl-K, a user's
   *  shortcut) — Esc closes, anything else puts focus back in the editor.
   *  Keys inside the dialog go on to onKey; keys aimed at a SweetAlert a
   *  snippet opened go on to it. */
  function onGuardKey(e) {
    var t = e.target;
    if (D.root.contains(t)) return;
    if (t && t.closest && t.closest('.swal2-container, .yc-sealed-confirm')) return;   // a shell prompt, or the sealed run's confirmation (public/js/ycSealedBox.js)
    e.stopPropagation();
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') e.preventDefault();
    D.ta.focus();
  }

  function onKey(e) {
    // nothing behind the dialog hears a key typed in it (Ctrl-K, shortcuts)
    e.stopPropagation();
    if (!S) return;
    if (e.key === 'Escape') {
      if (e.isComposing) return;               // an IME is composing: its Esc, not ours
      e.preventDefault(); close(); return;
    }
    if (e.key === 'Tab') {                     // modal: Tab cycles inside the dialog
      var f = focusables(), at = f.indexOf(document.activeElement);
      e.preventDefault();
      f[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      run();
    }
  }

  function onClick(e) {
    if (!S) return;
    var t = e.target.closest ? e.target.closest('button') : null;
    if (!t || !D.root.contains(t)) return;
    var act = t.getAttribute('data-ycb');
    if (act === 'close') close();
    else if (act === 'run') run();
    else if (act === 'copy') copyOutput();
    else if (act === 'clear') clear();
    else if (act === 'stop' && S.stop) S.stop('stopped');
  }

  window.ycCodeBox = Object.freeze({
    open: open,
    close: close,
    forget: forget,
    isOpen: function () { return !!S && !D.root.hidden; },
    hasSession: function () { return !!S; },
    _compile: compile,
    _format: format,
    _formatError: formatError,          // these two: public/js/ycSnippetView.js shows a sealed run the same way
    _stopText: Object.freeze(STOP_TEXT),
    CODE_MAX: CODE_MAX,
  });
  window.openCodeBox = function openCodeBox() { open(); };
})();
