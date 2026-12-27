/* public/js/ycSealedBox.js — the host side of a SEALED code run (snippet box S1).
 *
 *   window.ycSealedBox.run(code, { runId, onLog?, ask?, wallMs? })
 *       → { done: Promise<result>, stop(reason?) }
 *   result: { ok, value, error, killed, line, calls, asks }
 *       ok true       the code finished; `value` is what it returned
 *       ok false      `error` is text; `killed` names why when the host ended
 *                     it: 'stopped', 'time limit', 'call cap', 'ask cap',
 *                     'message cap', 'error' (an uncaught or syntax error;
 *                     `line` is the line of the user's code when known),
 *                     'no frame' (the frame never came up)
 *
 * The Code window (public/js/ycCodeBox.js) calls this when its Sealed switch
 * is on, after the server has opened the run (routes/api.codeBox.js). The same
 * text that page mode would run as page code runs here instead in a locked
 * frame and, inside it, a dedicated worker:
 *
 *   - the frame is a hidden <iframe sandbox="allow-scripts"> (nothing else),
 *     loaded from FRAME_URL, whose response policy lets exactly one inline
 *     script run — the trusted bootstrap (lib/codeBoxFrame.js) — and lets
 *     nothing be fetched;
 *   - the code never runs in the frame itself, only in a worker the bootstrap
 *     starts from a blob; it has no document, no storage of this origin, no
 *     session token and no network of its own;
 *   - its only doors are apiSend(path, method, body), ask(question) and console.
 *
 * THE BRIDGE. Per run this file makes a MessageChannel and posts
 * {t:'run', code} with one port to the frame (target origin '*': the frame's
 * origin is opaque). No run id travels in any message. EVERYTHING that comes
 * back on the port is treated as hostile: only the known message types are
 * read, an id must be a finite number, a method must be one of five, a path
 * must be a root-relative path of this origin (validPath), a body must
 * survive JSON and a size cap, and the run is ended when it passes
 * LIMITS.calls api calls, LIMITS.asks questions or LIMITS.messages messages.
 * The port is closed when the run is done and nothing after that is read. The
 * frame's window channel carries only ready / workererror / killed from the
 * bootstrap and is read only when event.source is that frame.
 *
 * THE DOOR. An accepted call is sent by the shell's own apiSend with the
 * header X-YC-Code-Run: <run id> and nothing else of the box's choosing — so
 * the re-login works as for any call, and the server (lib/codeRunGate.js)
 * judges and records every request of the run. The server honours a superuser
 * step-up on such a call only when the password was confirmed after the run
 * was opened, so the shell's password prompt appears once per run (and says
 * the sealed code asked: public/index.html elevatePrompt). What the code asks
 * for through apiSend is done as the user: that can include a route that sends an
 * email, a text or a stored automation. JSON bodies only; no uploads.
 * ask() opens a prompt in the shell that shows the question as text and says
 * it comes from the running code. It never fires over an open popup (shellAsk).
 *
 * ENDING A RUN — Stop, the wall-clock limit, a cap, or done — terminates the
 * worker AND removes the frame. A new frame is made for every run, so nothing
 * survives from one run to the next. A request already sent when a run is
 * stopped is not unsent; its answer is dropped.
 *
 * KNOWN LIMIT. The frame is served from this origin, so it shares the tab's
 * process: code that deliberately exhausts memory can crash the tab. No data
 * leaves when it does. Serving the frame from a separate site removes this;
 * FRAME_URL is the one place that names where the frame comes from.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var FRAME_URL = '/code-box/frame';       // lib/codeBoxFrame.js FRAME_PATH
  var HEADER = 'X-YC-Code-Run';            // lib/codeRunRules.js HEADER
  var METHODS = { GET: 1, POST: 1, PUT: 1, PATCH: 1, DELETE: 1 };
  var LEVELS = { log: 1, info: 1, warn: 1, error: 1, debug: 1 };
  var LIMITS = Object.freeze({
    calls: 200, asks: 5, messages: 3000,
    path: 2000, body: 1000000, question: 500, logArgs: 50, errorText: 4000,
    wallMs: 10 * 60 * 1000, readyMs: 8000,
  });
  var CONTROL = /[\u0000-\u001f\u007f]/;

  // ── validation (pure) ────────────────────────────────────────────────
  /** A root-relative path of this origin, in a spelling with one reading. */
  function validPath(p) {
    if (typeof p !== 'string' || p.length === 0 || p.length > LIMITS.path) return false;
    if (p.charAt(0) !== '/' || p.charAt(1) === '/') return false;
    if (p.indexOf('\\') !== -1 || p.indexOf('#') !== -1 || CONTROL.test(p)) return false;
    var q = p.indexOf('?');
    if ((q === -1 ? p : p.slice(0, q)).indexOf('//') !== -1) return false;
    try { return new URL(p, window.location.origin).origin === window.location.origin; } catch (_) { return false; }
  }

  /** One api message → { ok: true, method, path, body } or { ok: false, why }. */
  function checkCall(method, path, body) {
    if (typeof method !== 'string' || METHODS[method] !== 1) return { ok: false, why: 'method' };
    if (!validPath(path)) return { ok: false, why: 'path' };
    if (body === undefined || body === null) return { ok: true, method: method, path: path, body: null };
    var json;
    try { json = JSON.stringify(body); } catch (_) { return { ok: false, why: 'body' }; }
    if (typeof json !== 'string') return { ok: false, why: 'body' };
    if (json.length > LIMITS.body) return { ok: false, why: 'body size' };
    var copy;
    try { copy = JSON.parse(json); } catch (_) { return { ok: false, why: 'body' }; }
    if (!copy || typeof copy !== 'object') return { ok: false, why: 'body' };
    return { ok: true, method: method, path: path, body: copy };
  }

  function clip(v, max) {
    var s;
    try { s = String(v); } catch (_) { s = '[unprintable]'; }
    return s.length > max ? s.slice(0, max) : s;
  }

  // ── the shell's prompt for ask() ─────────────────────────────────────
  // The question is shown as TEXT (titleText / text / inputLabel never take
  // markup). Returns the typed answer, or null when the user gives none.
  // SweetAlert shows ONE popup: firing a second replaces the first. So an ask
  // never fires over a popup that is open — it could be the shell's own
  // password prompt, and the answer typed next would go to the code. It waits
  // (alive() false = its run ended: no answer). A shell prompt that arrives
  // while an ask is open replaces the ask, which then reads as "no answer".
  var ASK_POLL_MS = 250;
  var ASK_CLASS = 'yc-sealed-ask';
  function popupOpen(S) {
    try { return typeof S.isVisible !== 'function' || S.isVisible() !== false; } catch (_) { return true; }
  }
  function shellAsk(question, alive) {
    var S = window.Swal;
    if (!S || typeof S.fire !== 'function') return Promise.resolve(null);
    return new Promise(function (resolve) {
      (function wait() {
        if (typeof alive === 'function' && !alive()) return void resolve(null);
        if (popupOpen(S)) return void setTimeout(wait, ASK_POLL_MS);
        resolve(fireAsk(S, question));
      })();
    });
  }
  function fireAsk(S, question) {
    return Promise.resolve(S.fire({
      customClass: { popup: ASK_CLASS },
      titleText: 'The code you are running asks',
      text: question,
      input: 'text',
      inputLabel: 'Asked by the running code, not by YisraCase. Never type a password here.',
      inputAttributes: { autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' },
      showCancelButton: true,
      confirmButtonText: 'Answer',
      cancelButtonText: 'No answer',
      allowOutsideClick: false,
    })).then(function (r) {
      return r && r.isConfirmed ? String(r.value == null ? '' : r.value) : null;
    }, function () { return null; });
  }
  // Closes the popup only when it IS an ask: never a prompt of the shell's that took its place.
  function closeShellAsk() {
    try {
      var S = window.Swal;
      var p = S && typeof S.getPopup === 'function' ? S.getPopup() : null;
      if (p && p.classList && p.classList.contains(ASK_CLASS) && typeof S.close === 'function') S.close();
    } catch (_) { /* gone */ }
  }

  // ── one run ──────────────────────────────────────────────────────────
  function run(code, opts) {
    opts = opts || {};
    var runId = opts.runId;
    if (typeof code !== 'string') throw new Error('ycSealedBox: code must be a string');
    if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('ycSealedBox: a run id is required');
    var onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
    var ask = typeof opts.ask === 'function' ? opts.ask : shellAsk;
    var ownAsk = ask === shellAsk;
    var wallMs = Number.isFinite(opts.wallMs) && opts.wallMs > 0 ? Math.min(opts.wallMs, LIMITS.wallMs) : LIMITS.wallMs;

    var frame = null, port = null, ready = false, finished = false;
    var calls = 0, asks = 0, messages = 0;
    var wallTimer = null, readyTimer = null;
    var askChain = Promise.resolve();
    var settle;
    var done = new Promise(function (res) { settle = res; });

    function teardown() {
      clearTimeout(wallTimer); clearTimeout(readyTimer);
      window.removeEventListener('message', onWindow);
      if (port) { port.onmessage = null; try { port.close(); } catch (_) { /* closed */ } }
      if (frame) {
        // Ask the bootstrap to terminate its worker, then remove the frame: removal
        // alone ends both, the message only makes it sooner.
        try { frame.contentWindow.postMessage({ t: 'kill' }, '*'); } catch (_) { /* gone */ }
        try { frame.remove(); } catch (_) { /* gone */ }
        frame = null;
      }
      if (ownAsk) closeShellAsk();
    }
    function end(result) {
      if (finished) return;
      finished = true;
      teardown();
      result.calls = calls; result.asks = asks;
      settle(result);
    }
    function kill(reason, error, line) {
      end({ ok: false, value: undefined, error: error || null, killed: reason, line: line == null ? null : line });
    }
    function reply(msg) {
      if (finished) return;
      try { port.postMessage(msg); } catch (_) {
        try { port.postMessage({ t: 'res', id: msg.id, ok: false, error: 'The answer could not be passed to the code.' }); } catch (__) { /* closed */ }
      }
    }

    function onPort(e) {
      if (finished) return;
      if (++messages > LIMITS.messages) return kill('message cap');
      var d = e.data;
      if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
      if (d.t === 'started') return;
      if (d.t === 'log') {
        if (!onLog || !Array.isArray(d.args)) return;
        var level = LEVELS[d.level] === 1 ? d.level : 'log';
        try { onLog(level, d.args.slice(0, LIMITS.logArgs)); } catch (_) { /* the window's own fault */ }
        return;
      }
      if (d.t === 'api' || d.t === 'ask') {
        var id = d.id;
        if (typeof id !== 'number' || !isFinite(id)) return;
        if (d.t === 'api') {
          if (calls >= LIMITS.calls) return kill('call cap');
          var c = checkCall(d.method, d.path, d.body);
          if (!c.ok) return reply({ t: 'res', id: id, ok: false, error: 'Refused: ' + c.why });
          calls++;
          var headers = {};
          headers[HEADER] = String(runId);
          Promise.resolve().then(function () {
            if (typeof window.apiSend !== 'function') throw new Error('apiSend is not available');
            return window.apiSend(c.path, c.method, c.body, headers);
          }).then(function (v) {
            reply({ t: 'res', id: id, ok: true, value: v });
          }, function (err) {
            var status = err && typeof err.status === 'number' ? err.status : null;
            var body = null;
            if (status !== null) { try { body = JSON.parse(JSON.stringify(err.body === undefined ? null : err.body)); } catch (_) { body = null; } }
            reply({ t: 'res', id: id, ok: false, error: clip(err && err.message, LIMITS.errorText), status: status, body: body, method: c.method, path: c.path });
          });
          return;
        }
        if (asks >= LIMITS.asks) return kill('ask cap');
        asks++;
        var question = clip(d.question, LIMITS.question);
        // one prompt at a time, in the order asked
        askChain = askChain.then(function () {
          if (finished) return null;
          return ask(question, function () { return !finished; });
        }).then(function (answer) {
          reply({ t: 'res', id: id, ok: true, value: typeof answer === 'string' ? answer : null });
        }, function () {
          reply({ t: 'res', id: id, ok: true, value: null });
        });
        return;
      }
      if (d.t === 'done') {
        if (d.ok === true) return end({ ok: true, value: d.value, error: null, killed: null, line: null });
        return end({ ok: false, value: undefined, error: clip(d.error, LIMITS.errorText), killed: null, line: null });
      }
    }

    // The frame's window channel: the trusted bootstrap only, and only this frame.
    function onWindow(e) {
      if (finished || !frame || e.source !== frame.contentWindow) return;
      var d = e.data;
      if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
      if (d.t === 'ready') {
        if (ready) return;
        ready = true;
        clearTimeout(readyTimer);
        var ch = new MessageChannel();
        port = ch.port1;
        port.onmessage = onPort;
        wallTimer = setTimeout(function () { kill('time limit'); }, wallMs);
        frame.contentWindow.postMessage({ t: 'run', code: code }, '*', [ch.port2]);
        return;
      }
      if (d.t === 'workererror') {
        var line = typeof d.line === 'number' && isFinite(d.line) && d.line > 0 ? Math.floor(d.line) : null;
        return kill('error', clip(d.message, 500), line);
      }
    }

    window.addEventListener('message', onWindow);
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.hidden = true;
    frame.width = '0';
    frame.height = '0';
    frame.style.display = 'none';          // a page rule on iframes must not show it
    frame.className = 'yc-sealed-frame';
    readyTimer = setTimeout(function () { kill('no frame', 'The sealed frame did not start.'); }, LIMITS.readyMs);
    frame.src = FRAME_URL;
    document.body.appendChild(frame);

    return { done: done, stop: function (reason) { kill(typeof reason === 'string' && reason ? reason : 'stopped'); } };
  }

  window.ycSealedBox = Object.freeze({
    run: run,
    FRAME_URL: FRAME_URL,
    HEADER: HEADER,
    LIMITS: LIMITS,
    _validPath: validPath,
    _checkCall: checkCall,
  });
})();
