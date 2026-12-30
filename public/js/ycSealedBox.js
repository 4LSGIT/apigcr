/* public/js/ycSealedBox.js — the host side of a SEALED code run (snippet box S1).
 *
 *   window.ycSealedBox.run(code, { runId, onLog?, onConfirm?, ask?, wallMs? })
 *       → { done: Promise<result>, stop(reason?) }
 *   window.ycSealedBox.confirmRecord()
 *       → { el, onConfirm(event), waiting(), statusText(), summary() }   (THE PAGE'S RECORD, below)
 *   result: { ok, value, error, killed, line, calls, asks }
 *       ok true       the code finished; `value` is what it returned
 *       ok false      `error` is text; `killed` names why when the host ended
 *                     it: 'stopped', 'time limit', 'call cap', 'ask cap',
 *                     'confirm cap', 'message cap', 'error' (an uncaught or syntax error;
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
 * for through apiSend is done as the user. JSON bodies only; no uploads.
 *
 * A REQUEST THAT NAMES WHERE IT SENDS (snippet box S2c). The server answers 428
 * `code_run_confirm_required` to a tagged call that itself sends to an
 * address, a number or a host which the request names — an email, a text,
 * an action link, a signature request, a calendar invitation, a scheduled
 * job — and, by the owner's ruling, a bulk send, the database console and
 * a stored login, mailbox or phone line re-pointed (the rules flagged `ask` in lib/codeRunRules.js) — with its own
 * plain-words label. No other call is asked about: cancelling an
 * appointment, starting an automation, making a public link or changing a
 * firm setting goes through as the user. Nothing was sent. This file then shows ITS
 * USER the request — the label, the method and address, the address
 * parameters decoded, the body and its size — in a dialog of this page built
 * with textContent only, hidden characters marked and letters outside A–Z
 * pointed out by window.ycHiddenText, focus on "Don't send". It shows the
 * REQUEST: what a record the request names by number holds is not shown.
 * A path with a percent-escape in it is also shown decoded, under the request
 * line. WHILE IT IS OPEN THE CODE WAITS: the run's clock stands still, and every
 * api call and ask() the box posts meanwhile is held, unsent (run(): `held`)
 * — so the stopped clock buys the code nothing. On "Don't send" what was held
 * goes on at once. On "Send it" it goes on only AFTER the confirmed request
 * has been answered (or has failed), and the next dialog or ask() waits for
 * that too: nothing of the code's overtakes the request its user agreed to.
 * "Send it" is dead for ARM_MS and until the request and its content have
 * been scrolled to their end (or fit), and is never pressed by Enter. It makes
 * this file ask the server for a single-use token bound to that method,
 * address and body (POST /api/code-box/runs/:id/confirm, sent WITHOUT the run
 * tag — a tagged request cannot reach it) and send the SAME text with it.
 * "Don't send" — or Escape, or the run ending — rejects the code's apiSend
 * with status 428 and the run goes on. One dialog at a time, in the order
 * asked, sharing the queue of ask(); LIMITS.confirms per run. The box never
 * sees the token, the header or the dialog, and no message it can post says
 * "confirmed": the only inputs are the server's 428 and the user's click.
 * ask() opens a prompt in the shell that shows the question as text and says
 * it comes from the running code. It never fires over an open popup (shellAsk).
 *
 * THE PAGE'S RECORD OF EACH CONFIRMATION. The code's own return value does not
 * say what became of a request its user was asked about, so this file tells
 * the page that started the run: opts.onConfirm(event), called by this file
 * only, with a frozen object of six plain values —
 *     index    1, 2, … in the order the run's requests needed an OK
 *     phase    'asked'    its turn has come: the dialog is up, or waits for a
 *                         popup of the shell's to close; nothing was sent
 *              'sending'  the person pressed "Send it"; it is being sent
 *              'ended'    how it ended: see outcome (said once per index)
 *     method   one of the five, as the dialog's request line showed it
 *     path     the address as the dialog's request line showed it (hidden
 *              characters marked), or null where the page could not show one
 *     outcome  null until 'ended', then one of
 *              'sent_ok'      sent, and the server answered without an error
 *              'answered_error' handed over for sending, and the answer was
 *                             the error `status` (the HTTP number, 100–599).
 *                             NOT called "sent": the shell's apiSend also ends
 *                             that way when nothing went out (the person said
 *                             no to "the office is closed — send anyway?" →
 *                             409, cancelled the password prompt → 401, the
 *                             gate refused the confirmation → 428), and this
 *                             file cannot tell those from a route's own error
 *                             except by a code in the answer, which it does
 *                             not trust
 *              'no_answer'    handed over for sending and no answer was seen
 *                             (it failed with no answer, or the run ended
 *                             first): whether it arrived is not known
 *              'declined'     not sent: "Don't send", or Escape
 *              'not_recorded' not sent: the confirmation could not be recorded
 *              'not_shown'    not sent: this page could not show the dialog
 *              'run_ended'    not sent: the run ended first
 *     status   the HTTP number for 'answered_error', else null (the shell's
 *              apiSend hands back no number for an answer without an error)
 * Once a confirmed request has been handed to apiSend it is never afterwards
 * called "not sent": if a new token is then needed and cannot be had, or the
 * run ends, the end is the error that sending was answered with, or
 * 'no_answer'. The code can make a row read 'run_ended' or 'no_answer' by
 * ending its run early (a downgrade), never make one read 'sent_ok'.
 * It carries NOTHING of an answer's content or headers and nothing the frame
 * said but the method and address of its own request, which were checked and
 * shown. NO MESSAGE FROM THE FRAME MAKES OR CHANGES AN EVENT: the one place
 * that makes them is confirmThenSend, which is reached only when the shell's
 * own apiSend was refused by the server with 428 `code_run_confirm_required`;
 * the index is this file's counter, the outcome is what this file saw of its
 * own dialog and of its own request, and handle() reads five message types,
 * none of which names a confirmation. A run that ends says 'ended' for every
 * request still open BEFORE `done` settles, so the page that awaits `done`
 * has them all. A hook that throws is ignored, as onLog is.
 * confirmRecord() is the page's side of it, kept here so that the Code window
 * and the snippet view say it in the same words: `el` is a block the page
 * puts ABOVE the code's output, with one row per request, written with
 * textContent; statusText() is the line for the page's status while a request
 * waits for its answer; summary() is the count added to the final status.
 * The block never scrolls inside itself and never shrinks (the page around it
 * scrolls): its rows cannot be squeezed out of sight above the code's output.
 * A row shows at most RECORD_PATH_MAX characters of the request line, runs of
 * spaces drawn as one, and says how many more the confirmation showed.
 * The rows stand in an element of their own, outside the block that holds
 * what the code printed and returned: a line the code prints, whatever its
 * wording, is text inside that block and never a row here. In a row the
 * page's words come FIRST and the address stands after them in a box of its
 * own, so an address spelled to read like an outcome cannot pass for one.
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
  var CONFIRM_HEADER = 'X-YC-Code-Confirm'; // lib/codeRunRules.js CONFIRM_HEADER
  var CONFIRM_CODE = 'code_run_confirm_required';
  var CONFIRM_SPENT = 'code_run_confirm_invalid';   // the token sent was not good (spent, late, or for another request)
  var REMINTS = 1;                         // lib/codeRunConfirm.js MAX_PER_RUN = LIMITS.confirms × (1 + REMINTS)
  var ARM_MS = 1500;                       // "Send it" cannot be pressed sooner: a click already on its way lands on nothing
  var METHODS = { GET: 1, POST: 1, PUT: 1, PATCH: 1, DELETE: 1 };
  var LEVELS = { log: 1, info: 1, warn: 1, error: 1, debug: 1 };
  var LIMITS = Object.freeze({
    calls: 200, asks: 5, messages: 3000,
    confirms: 20,                          // lib/codeRunConfirm.js MAX_PER_RUN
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

  // ── the shell's confirmation of a request that names where it sends ──
  // Everything on it is written with textContent: nothing from the code or the
  // server is ever markup. Resolves true ONLY from a click on "Send it" after
  // it is armed (Space on the focused button is that click); Enter never sends.
  var CONFIRM_CLASS = 'yc-sealed-confirm';
  var CONFIRM_ID = 'ycSealedConfirm';
  var T = Object.freeze({
    title: 'The code you are running needs your OK before it does this',
    what: 'It asks to {label}.',
    how: 'Nothing has been sent, and the code is waiting for your answer. Below is the request it will send if you agree. Read it before you choose.',
    request: 'Request',
    query: 'The address parameters, decoded',
    path: 'The address, decoded',
    rawParam: '   (could not be decoded: shown as sent)',
    content: 'Content',
    contentSize: 'Content: {chars} character(s) on {lines} line(s), as shown below',
    noContent: '(no content)',
    letters: 'This request contains letters that are not plain A\u2013Z. Letters from other alphabets can look exactly like English ones, so a name or an address that looks familiar may be a different one. Check names and addresses carefully.',
    scroll: 'Scroll to the end of the request and of its content to switch on \u201cSend it\u201d.',
    hidden: 'This request contains {n} hidden, direction-changing or unusual-space character(s). They are shown here as \u27e8U+\u2026\u27e9; treat a request that hides characters as suspect.',
    note: 'Asked by the running code, not by YisraCase. Confirmation {i} of at most {max} in this run.',
    no: 'Don\u2019t send',
    yes: 'Send it',
    declined: 'You chose not to send this request.',
    failed: 'The request was not sent: your confirmation could not be recorded.',
    unavailable: 'The request was not sent: this page cannot show a confirmation.',
    // the page's record of each confirmation (confirmRecord)
    recordHead: 'Requests in this run that needed your OK. Written by YisraCase, not by the code.',
    rowAsked: 'Request {i}: waiting for your answer. Not sent.',
    rowSending: 'Request {i}: you chose to send it. It is being sent.',
    row_sent_ok: 'Request {i}: sent. The server answered OK.',
    row_answered_error: 'Request {i}: the server answered with an error (HTTP {status}). See the result below.',
    row_no_answer: 'Request {i}: sent, but no answer came back. It is not known whether it was received.',
    row_declined: 'Request {i}: not sent. You chose not to send it.',
    row_not_recorded: 'Request {i}: not sent. Your confirmation could not be recorded.',
    row_not_shown: 'Request {i}: not sent. This page could not show the confirmation.',
    row_run_ended: 'Request {i}: not sent. The run had ended.',
    paused: 'Paused: waiting for your answer. The request that needs your OK has not been sent.',
    sumSent: 'sent with your OK',
    sumError: 'answered with an error',
    sumUnknown: 'sent with no answer seen',
    more: '\u2026 {n} more character(s); the confirmation showed it in full',
    sumNot: 'not sent',
  });
  var PHASES = { asked: 1, sending: 1, ended: 1 };
  var RECORD_PATH_MAX = 300;               // characters of a request line a row shows
  var OUTCOMES = { sent_ok: 'sent', answered_error: 'error', no_answer: 'unknown', declined: 'not', not_recorded: 'not', not_shown: 'not', run_ended: 'not' };
  var RECORD_CLASS = 'yc-sealed-record';
  // Not scoped to a page's id: the same block stands in the Code window and in the snippet view. No rule here
  // sets `display` on the block, so [hidden] hides it. It keeps its whole height in a flex column (flex: 0 0 auto)
  // and has NO overflow or max-height of its own: a block that could be squeezed or scrolled inside itself would
  // let the code's output, directly under it, stand where its rows should be. The page's body scrolls instead.
  var RECORD_CSS = [
    '.yc-sealed-record { flex: 0 0 auto; box-sizing: border-box; min-width: 0; padding: 8px 10px; text-align: left;',
    '  font-family: var(--ui, sans-serif); font-size: var(--fs-sm, 13px); line-height: 1.4; color: var(--text, #111);',
    '  background: var(--surface, #fff); border: 1px solid var(--border-strong, #888); border-left: 3px solid var(--accent, #06c);',
    '  border-radius: var(--radius-sm, 4px); }',
    '.yc-sealed-record:focus-visible { outline: 2px solid var(--accent, #06c); outline-offset: 1px; }',
    '.yc-sealed-record .ysr-head { font-weight: 600; color: var(--text-muted, #555); overflow-wrap: anywhere; }',
    '.yc-sealed-record .ysr-row { margin-top: 8px; min-width: 0; }',
    '.yc-sealed-record .ysr-what { font-weight: 600; color: var(--text, #111); overflow-wrap: anywhere; }',
    '.yc-sealed-record .ysr-req { margin-top: 2px; padding: 2px 6px; font-family: var(--mono, monospace); font-size: 12px; line-height: 1.45;',
    '  white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; color: var(--text-muted, #555);',
    '  background: var(--surface-sunken, #f4f4f4); border: 1px dashed var(--border-strong, #888); border-radius: var(--radius-sm, 4px); }',
    '.yc-sealed-record .ysr-req[hidden] { display: none; }',
  ].join('\n');
  var CONFIRM_CSS = [
    '#ycSealedConfirm { position: fixed; inset: 0; z-index: 1056; display: flex; align-items: flex-start; justify-content: center;',
    '  padding: 8vh 16px 16px; box-sizing: border-box; }',
    '#ycSealedConfirm .ysc-back { position: absolute; inset: 0; background: var(--backdrop, rgba(0,0,0,.45)); }',
    '#ycSealedConfirm .ysc-box { position: relative; display: flex; flex-direction: column; width: 620px; max-width: 100%;',
    '  max-height: 84vh; min-height: 0; box-sizing: border-box; overflow: hidden; text-align: left;',
    '  font-family: var(--ui, sans-serif); background: var(--surface, #fff); color: var(--text, #111); border: 1px solid var(--border-strong, #888);',
    '  border-radius: var(--radius, 8px); box-shadow: var(--shadow-drawer, 0 8px 30px rgba(0,0,0,.3)); outline: none; }',
    '#ycSealedConfirm h2 { flex: 0 0 auto; margin: 0; padding: 12px 16px; font-size: var(--fs-lg, 16px); font-weight: 600; color: var(--text, #111);',
    '  border-bottom: 1px solid var(--border, #ccc); overflow-wrap: anywhere; }',
    '#ycSealedConfirm .ysc-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; padding: 10px 16px; }',
    '#ycSealedConfirm .ysc-body > * { margin: 0 0 10px; max-width: 100%; box-sizing: border-box; }',
    '#ycSealedConfirm .ysc-body > *:last-child { margin-bottom: 0; }',
    '#ycSealedConfirm .ysc-body > [hidden] { display: none; }',
    '#ycSealedConfirm .ysc-what { font-size: var(--fs, 14px); font-weight: 600; color: var(--text, #111); overflow-wrap: anywhere; }',
    '#ycSealedConfirm .ysc-how, #ycSealedConfirm .ysc-note { font-size: var(--fs-sm, 13px); line-height: 1.4; color: var(--text-muted, #555); overflow-wrap: anywhere; }',
    '#ycSealedConfirm .ysc-label { font-size: var(--fs-sm, 13px); font-weight: 600; color: var(--text-muted, #555); margin-bottom: 4px; }',
    '#ycSealedConfirm .ysc-req, #ycSealedConfirm pre.ysc-content { display: block; padding: 8px 10px; font-family: var(--mono, monospace); font-size: 13px;',
    '  line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; color: var(--text, #111);',
    '  background: var(--surface-sunken, #f4f4f4); border: 1px solid var(--border-strong, #888); border-radius: var(--radius-sm, 4px); }',
    '#ycSealedConfirm pre.ysc-content { max-height: 34vh; min-height: 40px; overflow: auto; tab-size: 2; }',
    '#ycSealedConfirm pre.ysc-query, #ycSealedConfirm pre.ysc-path { display: block; margin: 0; padding: 8px 10px; font-family: var(--mono, monospace); font-size: 13px; line-height: 1.45;',
    '  white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; color: var(--text, #111); background: var(--surface, #fff);',
    '  border: 1px dashed var(--border-strong, #888); border-radius: var(--radius-sm, 4px); }',
    '#ycSealedConfirm .ysc-req + .ysc-label { margin-top: 8px; }',
    '#ycSealedConfirm pre.ysc-content:focus-visible, #ycSealedConfirm .ysc-body:focus-visible { outline: 2px solid var(--accent, #06c); outline-offset: -2px; }',
    '#ycSealedConfirm .ysc-scroll { flex: 1 1 200px; min-width: 0; margin: 0; font-size: var(--fs-sm, 13px); line-height: 1.3; color: var(--text-muted, #555); overflow-wrap: anywhere; }',
    '#ycSealedConfirm .ysc-scroll[hidden] { display: none; }',
    '#ycSealedConfirm .ysc-warn { padding: 8px 10px; font-size: var(--fs-sm, 13px); line-height: 1.4; color: var(--text, #111); overflow-wrap: anywhere;',
    '  background: var(--warn-soft, #fff4d6); border: 1px solid var(--border-strong, #888); border-left: 3px solid var(--warn-fill, #d90);',
    '  border-radius: var(--radius-sm, 4px); }',
    '#ycSealedConfirm .ysc-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px;',
    '  padding: 8px 16px; border-top: 1px solid var(--border, #ccc); }',
    '#ycSealedConfirm .ysc-btn { height: var(--ctl-h, 32px); min-width: 0; margin: 0; padding: 0 14px; cursor: pointer; font-size: var(--fs-sm, 13px);',
    '  background: var(--surface, #fff); color: var(--text, #111); border: 1px solid var(--border-strong, #888); border-radius: var(--radius-sm, 4px); }',
    '#ycSealedConfirm .ysc-btn:disabled { opacity: .55; cursor: default; }',
    '#ycSealedConfirm .ysc-no { font-weight: 600; }',
    '#ycSealedConfirm .ysc-btn:not(:disabled):hover { background: var(--hover, #eee); color: var(--text, #111); }',
    '#ycSealedConfirm .ysc-btn:focus-visible { outline: 2px solid var(--accent, #06c); outline-offset: 1px; }',
    '@media (max-width: 768px) {',
    '  #ycSealedConfirm { padding: 12px; }',
    '  #ycSealedConfirm .ysc-box { max-height: calc(100% - env(safe-area-inset-bottom)); }',
    '  #ycSealedConfirm .ysc-body, #ycSealedConfirm .ysc-foot, #ycSealedConfirm h2 { padding-left: 12px; padding-right: 12px; }',
    '}',
  ].join('\n');

  function node(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function fill(template, values) {
    return template.replace(/\{(\w+)\}/g, function (all, k) { return Object.prototype.hasOwnProperty.call(values, k) ? String(values[k]) : all; });
  }
  /**
   * The parameters of an address, decoded for reading: one `name = value` per line ('+' is a space, %XX decoded),
   * hidden characters shown. A pair with an escape that cannot be decoded is shown as it was sent, and says so.
   * → { text, n (hidden characters), plain (the decoded text, unmarked) } or null when the address has none.
   */
  function decodeQuery(path, HT) {
    var q = path.indexOf('?');
    if (q === -1) return null;
    var lines = [], n = 0, plain = '';
    path.slice(q + 1).split('&').forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf('=');
      var raw = [eq === -1 ? pair : pair.slice(0, eq), eq === -1 ? '' : pair.slice(eq + 1)];
      var bad = false;
      var out = raw.map(function (s) {
        try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (_) { bad = true; return s; }
      });
      if (bad) out = raw;
      var k = HT.scan(out[0]), v = HT.scan(out[1]);
      n += k.n + v.n;
      plain += out[0] + ' ' + out[1] + ' ';
      lines.push(k.text + ' = ' + v.text + (bad ? T.rawParam : ''));
    });
    return lines.length ? { text: lines.join('\n'), n: n, plain: plain } : null;
  }
  // The part of an address before its parameters, decoded for reading, when it holds a percent-escape: the server
  // reads the decoded spelling, so the person is shown it. Hidden characters are shown. An escape that cannot be
  // decoded: the part is shown as it was sent, and says so.
  // → { text, n (hidden characters) } or null when there is no escape in it.
  function decodePath(path, HT) {
    var q = path.indexOf('?'), p = q === -1 ? path : path.slice(0, q);
    if (p.indexOf('%') === -1) return null;
    var out = p, bad = false;
    try { out = decodeURIComponent(p); } catch (_) { bad = true; }
    var v = HT.scan(out);
    return { text: v.text + (bad ? T.rawParam : ''), n: v.n };
  }
  /** The part of an address before its parameters, decoded when it can be — for the letters check only, never shown. */
  function plainPath(path) {
    var q = path.indexOf('?'), p = q === -1 ? path : path.slice(0, q);
    try { return decodeURIComponent(p); } catch (_) { return p; }
  }
  /** Nothing of it lies below the fold: it fits, or it has been scrolled to its end. */
  function atEnd(el) { return el.scrollHeight - el.clientHeight - el.scrollTop <= 2; }
  /**
   * The text a confirmation binds for a body: none, and an empty object, are both the empty string — the server
   * reads the two alike (lib/codeRunConfirm.js boundBodyText, the one definition; tests/codeRunConfirm.test.js
   * holds this copy to it).
   */
  function boundText(json) { return json === null || json === '{}' ? '' : json; }
  var openConfirm = null;          // the dialog on screen: { end(answer) }
  /**
   * info: { label, method, path, pretty (the body as text, or null), index }. alive(): is the run still going.
   * → Promise<boolean>. false for every way out but the armed "Send it".
   */
  function shellConfirm(info, alive) {
    var HT = window.ycHiddenText;
    if (!HT || typeof HT.scan !== 'function' || !document.body) return Promise.resolve(null);   // cannot show it faithfully: not shown, not sent
    return new Promise(function (resolve) {
      (function wait() {
        if (!alive()) return void resolve(false);
        var S = window.Swal;
        if (openConfirm || (S && typeof S.fire === 'function' && popupOpen(S))) return void setTimeout(wait, ASK_POLL_MS);
        show(resolve);
      })();
    });

    function show(resolve) {
      if (!document.getElementById('ycSealedConfirmCss')) {
        var st = node('style');
        st.id = 'ycSealedConfirmCss';
        st.textContent = CONFIRM_CSS;
        document.head.appendChild(st);
      }
      var path = HT.scan(info.path), body = info.pretty === null ? null : HT.scan(info.pretty, '\n');
      var query = decodeQuery(info.path, HT);
      var decoded = decodePath(info.path, HT);
      // Counted once each: the address up to its parameters (decoded when it holds an escape: an encoded hidden
      // character is one too, and one written out is the same one in both spellings), the parameters as decoded,
      // and the content.
      var mark = info.path.indexOf('?');
      var partN = decoded ? decoded.n : HT.scan(mark === -1 ? info.path : info.path.slice(0, mark)).n;
      var hiddenN = partN + (query ? query.n : 0) + (body ? body.n : 0);
      var otherLetters = HT.hasOtherLetters(plainPath(info.path)) || (query !== null && HT.hasOtherLetters(query.plain))
        || (info.pretty !== null && HT.hasOtherLetters(info.pretty));
      var root = node('div', CONFIRM_CLASS);
      root.id = CONFIRM_ID;
      var back = node('div', 'ysc-back');
      var box = node('div', 'ysc-box');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'ycSealedConfirmTitle');
      box.setAttribute('aria-describedby', 'ycSealedConfirmWhat');
      box.tabIndex = -1;
      var h = node('h2', null, T.title);
      h.id = 'ycSealedConfirmTitle';
      var bodyEl = node('div', 'ysc-body');
      var what = node('p', 'ysc-what', fill(T.what, { label: HT.visible(clip(info.label, 200)) }));
      what.id = 'ycSealedConfirmWhat';
      var reqWrap = node('div');
      reqWrap.appendChild(node('div', 'ysc-label', T.request));
      reqWrap.appendChild(node('div', 'ysc-req', info.method + ' ' + path.text));
      if (decoded) {
        reqWrap.appendChild(node('div', 'ysc-label', T.path));
        reqWrap.appendChild(node('pre', 'ysc-path', decoded.text));
      }
      if (query) {
        reqWrap.appendChild(node('div', 'ysc-label', T.query));
        reqWrap.appendChild(node('pre', 'ysc-query', query.text));
      }
      var conWrap = node('div');
      conWrap.appendChild(node('div', 'ysc-label', body
        ? fill(T.contentSize, { chars: info.pretty.length, lines: info.pretty.split('\n').length }) : T.content));
      var content = node('pre', 'ysc-content', body ? body.text : T.noContent);
      content.tabIndex = 0;
      conWrap.appendChild(content);
      var warn = node('div', 'ysc-warn', hiddenN ? fill(T.hidden, { n: hiddenN }) : '');
      warn.hidden = !hiddenN;
      var lettersEl = node('div', 'ysc-warn ysc-letters', otherLetters ? T.letters : '');
      lettersEl.hidden = !otherLetters;
      // The two warnings stand ABOVE the request: a long request cannot push them out of sight.
      [what, node('p', 'ysc-how', T.how), warn, lettersEl, reqWrap, conWrap,
        node('p', 'ysc-note', fill(T.note, { i: info.index, max: LIMITS.confirms }))].forEach(function (n) { bodyEl.appendChild(n); });
      var foot = node('div', 'ysc-foot');
      var hint = node('p', 'ysc-scroll', T.scroll);
      hint.setAttribute('role', 'status');
      hint.hidden = true;
      foot.appendChild(hint);
      var no = node('button', 'ysc-btn ysc-no', T.no);
      no.type = 'button';
      var yes = node('button', 'ysc-btn ysc-yes', T.yes);
      yes.type = 'button';
      yes.disabled = true;
      foot.appendChild(no);
      foot.appendChild(yes);
      [h, bodyEl, foot].forEach(function (n) { box.appendChild(n); });
      root.appendChild(back);
      root.appendChild(box);

      var from = document.activeElement, armed = false, over = false, armTimer = null, aliveTimer = null;
      // "Send it" works only when BOTH hold: ARM_MS have passed, and nothing of the request is still below a fold —
      // the dialog's own body (the request line, its parameters, the warnings) and the content block have each
      // been scrolled to their end, or fit. Once seen is seen: scrolling back up does not switch it off.
      var timeUp = false, scrollers = [bodyEl, content], seen = [false, false];
      function look() {
        if (over) return;
        scrollers.forEach(function (el, i) { if (!seen[i] && atEnd(el)) seen[i] = true; });
        armed = timeUp && seen[0] && seen[1];
        yes.disabled = !armed;
        hint.hidden = seen[0] && seen[1];
      }
      function end(answer) {
        if (over) return;
        over = true;
        openConfirm = null;
        clearTimeout(armTimer); clearTimeout(aliveTimer);
        document.removeEventListener('keydown', guard, true);
        window.removeEventListener('resize', look);
        try { root.remove(); } catch (_) { /* gone */ }
        try { if (from && typeof from.focus === 'function' && document.contains(from)) from.focus(); } catch (_) { /* gone */ }
        resolve(answer === true);
      }
      // The body is a stop only when it scrolls: a keyboard user reaches it with Tab and scrolls it with the arrow keys.
      function stops() { return [bodyEl, content, no, yes].filter(function (n) { return !n.disabled && n.tabIndex === 0; }); }
      function onKey(e) {
        e.stopPropagation();                   // nothing behind the dialog hears a key typed in it
        if (e.key === 'Escape') { if (!e.isComposing) { e.preventDefault(); end(false); } return; }
        if (e.key === 'Tab') {
          var f = stops(), at = f.indexOf(document.activeElement);
          e.preventDefault();
          f[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
          return;
        }
        // Enter never sends: it is cancelled wherever it lands, so a held or queued Enter cannot press "Send it".
        if (e.key === 'Enter') { e.preventDefault(); if (e.target === no && !e.repeat) end(false); }
      }
      // A key aimed at something behind the dialog: brought back, and it does nothing there.
      function guard(e) {
        var t = e.target;
        if (root.contains(t)) return;
        if (t && t.closest && t.closest('.swal2-container')) return;
        e.stopPropagation();
        if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); end(false); return; }
        if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') e.preventDefault();
        no.focus();
      }
      root.addEventListener('keydown', onKey);
      root.addEventListener('keyup', function (e) { e.stopPropagation(); });
      back.addEventListener('mousedown', function (e) { e.preventDefault(); });   // a click beside the box neither answers nor moves the focus
      no.addEventListener('click', function () { end(false); });
      yes.addEventListener('click', function () { if (armed && !yes.disabled) end(true); });
      document.addEventListener('keydown', guard, true);
      bodyEl.addEventListener('scroll', look);
      content.addEventListener('scroll', look);
      window.addEventListener('resize', look);
      document.body.appendChild(root);
      openConfirm = { end: end };
      bodyEl.tabIndex = bodyEl.scrollHeight - bodyEl.clientHeight > 2 ? 0 : -1;
      no.focus();
      look();
      armTimer = setTimeout(function () { timeUp = true; look(); }, ARM_MS);
      (function watch() {                      // the run ended under the dialog: it answers no
        if (over) return;
        if (!alive()) return void end(false);
        look();                                // and the layout is read again: a late font or a page that draws no frames sends no scroll event
        aliveTimer = setTimeout(watch, ASK_POLL_MS);
      })();
    }
  }
  function closeShellConfirm() {
    try { if (openConfirm) openConfirm.end(false); } catch (_) { /* gone */ }
  }
  // ── the page's record of each confirmation ───────────────────────────
  /** One event of run()'s onConfirm, as this file makes them — or null for anything else. */
  function confirmEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;
    if (!Number.isSafeInteger(ev.index) || ev.index < 1 || ev.index > LIMITS.confirms) return null;
    if (PHASES[ev.phase] !== 1 || METHODS[ev.method] !== 1) return null;
    if (ev.path !== null && typeof ev.path !== 'string') return null;
    var ended = ev.phase === 'ended';
    if (ended ? typeof ev.outcome !== 'string' || !Object.prototype.hasOwnProperty.call(OUTCOMES, ev.outcome) : ev.outcome !== null) return null;
    var status = ev.status;
    if (ended && ev.outcome === 'answered_error' ? !(Number.isSafeInteger(status) && status >= 100 && status <= 599) : status !== null) return null;
    return ev;
  }
  /** A request line as a row shows it: runs of spaces as one (padding cannot lay out a line of its own), and cut. */
  function shortLine(line) {
    var t = line.replace(/ {2,}/g, ' ');
    return t.length > RECORD_PATH_MAX ? t.slice(0, RECORD_PATH_MAX) + ' ' + fill(T.more, { n: t.length - RECORD_PATH_MAX }) : t;
  }
  /**
   * What a page shows of one run's confirmations: give `onConfirm` to run() and put `el` above the code's output.
   * → { el, onConfirm(event), waiting(), statusText(), summary() }. One per run; nothing in it comes from the code
   * but the method and address the dialog showed.
   */
  function confirmRecord() {
    if (!document.getElementById('ycSealedRecordCss')) {
      var st = node('style');
      st.id = 'ycSealedRecordCss';
      st.textContent = RECORD_CSS;
      document.head.appendChild(st);
    }
    var el = node('div', RECORD_CLASS);
    el.hidden = true;
    el.tabIndex = 0;                       // a stop for the keyboard: focus brings it into view in a page that scrolls
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', T.recordHead);
    el.appendChild(node('div', 'ysr-head', T.recordHead));
    var rows = [];                         // by index - 1: { phase, outcome, what, row }
    function onConfirm(event) {
      var ev = confirmEvent(event);
      if (!ev) return;
      var r = rows[ev.index - 1];
      if (r && r.phase === 'ended') return;                  // how it ended is said once
      if (!r) {
        // Rows stand in the order of their numbers, whichever is heard of first.
        r = rows[ev.index - 1] = { phase: null, outcome: null, row: node('div', 'ysr-row'), what: node('div', 'ysr-what'), req: node('div', 'ysr-req') };
        r.row.appendChild(r.what);
        r.row.appendChild(r.req);
        var next = null;
        for (var i = ev.index; i < rows.length && !next; i++) if (rows[i]) next = rows[i].row;
        el.insertBefore(r.row, next);
      }
      r.phase = ev.phase;
      r.outcome = ev.outcome;
      r.row.setAttribute('data-phase', ev.phase);
      if (ev.outcome) r.row.setAttribute('data-outcome', ev.outcome);
      r.what.textContent = fill(ev.phase === 'asked' ? T.rowAsked : ev.phase === 'sending' ? T.rowSending : T['row_' + ev.outcome], { i: ev.index, status: ev.status });
      r.req.textContent = ev.path === null ? '' : shortLine(ev.method + ' ' + ev.path);
      r.req.hidden = ev.path === null;
      el.hidden = false;
    }
    function waiting() { return rows.some(function (r) { return !!r && r.phase === 'asked'; }); }
    function summary() {
      var n = { sent: 0, error: 0, unknown: 0, not: 0 };
      rows.forEach(function (r) { if (r && r.phase === 'ended') n[OUTCOMES[r.outcome]]++; });
      var parts = [[n.sent, T.sumSent], [n.error, T.sumError], [n.unknown, T.sumUnknown], [n.not, T.sumNot]].filter(function (p) { return p[0] > 0; });
      if (!parts.length) return '';
      return ' ' + parts.map(function (p, i) { return p[0] + (i ? ' ' : p[0] === 1 ? ' request ' : ' requests ') + p[1]; }).join(', ') + '.';
    }
    return Object.freeze({ el: el, onConfirm: onConfirm, waiting: waiting, statusText: function () { return T.paused; }, summary: summary });
  }

  /** SHA-256 of text, as lower-case hex — or a rejection where the page has no Web Crypto (then nothing is confirmed). */
  function sha256Hex(text) {
    var subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function' || typeof window.TextEncoder !== 'function') return Promise.reject(new Error('no digest'));
    return Promise.resolve(subtle.digest('SHA-256', new window.TextEncoder().encode(text))).then(function (buf) {
      var b = new Uint8Array(buf), out = '';
      for (var i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
      return out;
    });
  }

  // ── one run ──────────────────────────────────────────────────────────
  function run(code, opts) {
    opts = opts || {};
    var runId = opts.runId;
    if (typeof code !== 'string') throw new Error('ycSealedBox: code must be a string');
    if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('ycSealedBox: a run id is required');
    var onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
    var onConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : null;
    var ask = typeof opts.ask === 'function' ? opts.ask : shellAsk;
    var ownAsk = ask === shellAsk;
    var wallMs = Number.isFinite(opts.wallMs) && opts.wallMs > 0 ? Math.min(opts.wallMs, LIMITS.wallMs) : LIMITS.wallMs;

    var frame = null, port = null, ready = false, finished = false;
    var calls = 0, asks = 0, confirms = 0, messages = 0;
    var wallTimer = null, readyTimer = null, wallLeft = wallMs, wallAt = 0;
    var askChain = Promise.resolve();    // ask() prompts AND confirmations: one on screen at a time, in the order asked
    // A confirmation is up (or waiting for a prompt of the shell's to close): what the box posts is kept here, in
    // order, and nothing of it is sent or asked until the answer. Bounded by LIMITS.messages, counted on arrival.
    var waiting = false, held = [];
    var openConfirms = [];               // confirmThenSend: one closer per request whose end has not been said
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
      closeShellConfirm();
    }
    // The run's clock: it stands still while a confirmation is on screen. The user is reading and the code WAITS:
    // see `held` — a stopped clock with calls still going out would be time the code gets for nothing.
    function startClock() {
      if (finished || wallTimer !== null) return;
      wallAt = Date.now();
      wallTimer = setTimeout(function () { wallTimer = null; kill('time limit'); }, wallLeft);
    }
    function pauseClock() {
      if (wallTimer === null) return;
      clearTimeout(wallTimer); wallTimer = null;
      wallLeft = Math.max(0, wallLeft - Math.max(0, Date.now() - wallAt));
    }
    function end(result) {
      if (finished) return;
      finished = true;
      teardown();
      // Every request still open is ended HERE, before `done` settles: the page that awaits `done` has them all.
      openConfirms.slice().forEach(function (close) { close(); });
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
      if (waiting && (d.t === 'api' || d.t === 'ask')) return void held.push(d);
      handle(d);
    }
    // The confirmation is over — declined, or agreed to AND the confirmed request answered (or failed): what was
    // held goes on, in the order it came. The clock was started again when the dialog was answered (confirmThenSend).
    function resume() {
      waiting = false;
      startClock();
      var q = held;
      held = [];
      q.forEach(function (d) {
        if (finished) return;
        if (waiting) held.push(d); else handle(d);
      });
    }
    function handle(d) {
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
          }).then(null, function (err) {
            // The server's word that this request is asked about, and nothing else, opens the dialog.
            var b = err && err.status === 428 ? err.body : null;
            if (!b || b.code !== CONFIRM_CODE || typeof b.label !== 'string' || !b.label) throw err;
            return confirmThenSend(c, b.label);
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
        if (asks >= LIMITS.asks) return kill('ask cap');   // (a confirmation is counted in confirmThenSend)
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

    /** A refusal the code can catch: an ApiError-shaped 428 that names why. Carries nothing of the server's answer. */
    function declined(code, message) {
      var e = new Error(message);
      e.status = 428;
      e.body = { code: code, message: message };
      return e;
    }
    /**
     * The server said this request is asked about (428). Show the user exactly what would be sent; on "Send it" mint
     * the token for that text and send that text. → the route's answer, or a rejection the box is told about.
     */
    function confirmThenSend(c, label) {
      if (confirms >= LIMITS.confirms) { kill('confirm cap'); return Promise.reject(declined('code_run_confirm_cap', T.declined)); }
      var index = ++confirms;
      // What will be sent, fixed NOW as text: the dialog shows this text and the request carries this text.
      var sendPath = c.path, json = null;
      if (c.body !== null) {
        if (c.method === 'GET') sendPath = c.path + '?' + new URLSearchParams(c.body).toString();   // as the shell's apiSend writes a GET's payload
        else json = JSON.stringify(c.body);
      }
      var pretty = json === null ? null : JSON.stringify(JSON.parse(json), null, 2);
      var overAt = Infinity;             // sendConfirmed: when the token last minted is over
      // What the page that started the run is told (opts.onConfirm; the header, THE PAGE'S RECORD). Made HERE and
      // nowhere else, from this function's own values: no message of the frame's reaches tell(). The address is
      // the request line's own text. `handed` is true from the first moment the confirmed request is given to
      // apiSend and is never lowered: after that no end reads "not sent". `seen`: the HTTP number the last such
      // call was answered with (null while one is on its way, and when it failed with no answer), read where that
      // call fails — never from a refusal this file makes itself (those carry 428 too).
      var HT = window.ycHiddenText;
      var shownPath = HT && typeof HT.scan === 'function' ? HT.scan(sendPath).text : null;
      var handed = false, seen = null, over = false;
      function tell(phase, outcome, status) {
        if (over) return;
        if (phase === 'ended') {
          over = true;
          var at = openConfirms.indexOf(endOpen);
          if (at !== -1) openConfirms.splice(at, 1);
        }
        if (!onConfirm) return;
        try {
          onConfirm(Object.freeze({ index: index, phase: phase, method: c.method, path: shownPath,
            outcome: outcome === undefined ? null : outcome, status: status === undefined ? null : status }));
        } catch (_) { /* the page's own fault */ }
      }
      function endHanded() { if (seen !== null) tell('ended', 'answered_error', seen); else tell('ended', 'no_answer'); }
      function endOpen() { if (handed) endHanded(); else tell('ended', 'run_ended'); }   // the run ended with this one open
      openConfirms.push(endOpen);
      var answer = askChain.then(function () {
        if (finished) return false;
        pauseClock();
        waiting = true;
        tell('asked');
        return shellConfirm({ label: label, method: c.method, path: sendPath, pretty: pretty, index: index }, function () { return !finished; });
      });
      // The person has answered: the run's clock goes again (the sending is the code's time, not the reader's).
      var sent = answer.then(function (yes) {
        startClock();
        if (yes === null) { tell('ended', 'not_shown'); throw declined('code_run_confirm_unavailable', T.unavailable); }
        if (yes !== true || finished) { tell('ended', finished ? 'run_ended' : 'declined'); throw declined('code_run_declined', T.declined); }
        tell('sending');
        return sendConfirmed(REMINTS).then(function (v) {
          tell('ended', 'sent_ok');
          return v;
        }, function (err) {
          // Judged by where this file stood, never by what the refusal says of itself: a server's answer could
          // carry any code. An HTTP number is the shell's own reading of the answer (sendOnce: `seen`).
          if (!handed) tell('ended', 'not_recorded');
          else endHanded();
          throw err;
        });
      });
      // What the box posted meanwhile stays held, and the next dialog or ask() stays unopened, until `sent` is
      // settled: at once on "Don't send"; on "Send it" only when the confirmed request has been answered or has
      // failed. Nothing of the code's goes out ahead of the request its user agreed to.
      askChain = sent.then(resume, resume);
      return sent;

      function sendOnce() {
        return sha256Hex(boundText(json)).then(function (hash) {
          // No run tag on this one: the confirmation is the user's act, and a tagged request cannot reach the route.
          return window.apiSend('/api/code-box/runs/' + runId + '/confirm', 'POST', { method: c.method, path: sendPath, body_sha256: hash });
        }).then(function (r) {
          if (!r || typeof r.token !== 'string' || !r.token) throw new Error('no token');
          // When this token will surely be over, by this page's clock: counted from the ANSWER (the token was made
          // a moment earlier, so it is over no later than this). No usable life in the answer: never.
          var life = Number(r.expires_in_s);
          overAt = Number.isFinite(life) && life > 0 && life <= 3600 ? Date.now() + life * 1000 : Infinity;
          return r.token;
        }).then(null, function () {
          throw declined('code_run_confirm_failed', T.failed);
        }).then(function (token) {
          if (finished) throw declined('code_run_declined', T.declined);
          var h = {};
          h[HEADER] = String(runId);
          h[CONFIRM_HEADER] = token;
          handed = true; seen = null;
          return Promise.resolve(window.apiSend(sendPath, c.method, json === null ? null : JSON.parse(json), h)).then(null, function (err) {
            var n = err && err.status;
            seen = Number.isSafeInteger(n) && n >= 100 && n <= 599 ? n : null;
            throw err;
          });
        });
      }
      // A token is good for ONE sending that the route acts on. The shell's apiSend sends a request a second time
      // after its own prompts: a sign-in again (the first sending never reached the gate), the superuser password
      // and "the office is closed — send anyway?" (the route did nothing but ask, and the server makes the token
      // unused again: lib/codeRunGate.js unspendOnQuestion). So the second sending passes with the same token.
      // What is left: the person stood at one of those prompts for longer than the token lives. The yes was for
      // this very text, so it gets ONE new token and goes again — the same text, and only on that one answer.
      // ONLY THEN: "not good" for a token that is still inside its life means it was SPENT — some sending of this
      // request already reached its route, which may have acted — so it is never minted for again: the code is
      // told the gate's answer, and nothing is sent a second time on one yes.
      function sendConfirmed(left) {
        overAt = Infinity;
        return sendOnce().then(null, function (err) {
          var b = err && err.status === 428 ? err.body : null;
          if (left > 0 && !finished && b && b.code === CONFIRM_SPENT && Date.now() >= overAt) return sendConfirmed(left - 1);
          throw err;
        });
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
        startClock();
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
    confirmRecord: confirmRecord,
    FRAME_URL: FRAME_URL,
    HEADER: HEADER,
    LIMITS: LIMITS,
    ARM_MS: ARM_MS,
    REMINTS: REMINTS,
    _confirmText: T,
    _boundText: boundText,
    _decodeQuery: decodeQuery,
    _decodePath: decodePath,
    _validPath: validPath,
    _checkCall: checkCall,
  });
})();
