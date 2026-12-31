/* public/js/ycAiInbox.js — "From your AI": the list of what a person's
 * connected AI apps filed for them and is still waiting, and the one-time
 * notice that something new arrived (ref/MCP_OAUTH_DESIGN.md §16; the routes
 * are routes/api.aiInbox.js).
 *
 *   window.ycAiInbox.open()     opens the list (the launcher's `aiInbox` item
 *                               through window.openAiInbox, and the notice's
 *                               Open button); no arguments
 *   window.ycAiInbox.close()    closes it
 *   window.ycAiInbox.isOpen()   → boolean
 *   window.ycAiInbox.start()    the shell, after sign-in: begins the notice
 *                               for the person the session is now; no arguments
 *   window.ycAiInbox.stop()     the shell, at sign-out and when the page is
 *                               handed to someone else: the poll ends, the
 *                               notice and the list go, nothing is kept
 *
 * THE RULES
 *   1. A LIST, NOT A VIEW. An item is opened by its own link, the one way in
 *      its own view has (/?snippet=<digits> for filed code, /?draft=<digits>
 *      for a message draft): Open is a plain link to that address, in a new
 *      tab, so nothing on this page is lost. No function of either view
 *      takes an id and none is added here. This file names neither view's
 *      module and not the Code window's, even in a comment: their tests
 *      list every file in public/ that does. Nothing here fills the Code
 *      window or touches it.
 *   2. EVERYTHING FROM THE SERVER IS TEXT. A title and the name an app gives
 *      itself are the filing AI's own words: they are put on the page with
 *      textContent, never as markup, with hidden and direction-changing
 *      characters shown (public/js/ycHiddenText.js, when it is on the page).
 *      The app's name stands alone after this page's own label, which says it
 *      is not verified. An address is built only from a kind this file knows
 *      and an id that is a whole number above zero.
 *   3. DISMISS AND FLAG ARE THE PERSON'S OWN ACTS. Dismiss is the item's own
 *      discard route, asked first, offered only where the list says
 *      may_discard. Flag asks for one of three reasons and says what it does
 *      before anything is sent. What the server answered is then said in
 *      plain words on the item's own row.
 *   4. TOLD ONCE. start() asks GET /api/ai-inbox/new once, then every POLL_MS
 *      while the tab is visible. Items never shown before become ONE notice
 *      in the corner (the stack of public/js/versionGuard.js); only when it
 *      is on the page is POST /api/ai-inbox/noticed sent, with exactly those
 *      items. An item is never announced twice in a page's life, whatever
 *      that POST answered. A poll that fails says nothing. The list tells
 *      too: the items it shows as new are sent as noticed once it is drawn.
 *   5. ONE PERSON. Every answer is used only while the session is still the
 *      one it was asked under (window.ycSessionWho, public/index.html — the
 *      token's sub, never the token) and stop() was not called since.
 *      Nothing is asked while there is no live session (apiSend would open
 *      the sign-in box) or under View-as (the routes answer 404 there).
 *
 * Draws in the shell document, z-index 1051: under the Code window (1052),
 * the two views (1053) and SweetAlert2 (1060) — the Dismiss question appears
 * on top of it. Keys typed inside stop at its root; Tab cycles inside; Esc
 * closes the flag dialog, then the list.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var LIST_URL = '/api/ai-inbox';
  var NEW_URL = '/api/ai-inbox/new';
  var NOTICED_URL = '/api/ai-inbox/noticed';
  var FLAG_URL = '/api/ai-inbox/flag';
  var DISCARD = { snippet: ['/api/code-box/snippets/', '/withdraw'], draft: ['/api/mcp-drafts/', '/discard'] };
  var PARAM = { snippet: 'snippet', draft: 'draft' };
  var POLL_MS = 10 * 60 * 1000;      // routes/api.aiInbox.js: `new` costs several statements a call — minutes, not seconds
  var NOTICED_MAX = 50;              // items one "noticed" call names (services/aiInbox.js)
  var REASONS = [['not_asked', 'I did not ask for this'], ['wrong', 'It is wrong or misleading'], ['other', 'Other']];

  var T = Object.freeze({
    heading: 'From your AI',
    intro: 'What your connected AI apps filed for you and is still waiting. Open shows an item in a new tab. Nothing runs and nothing is sent until you do it there yourself.',
    loading: 'Loading…',
    empty: 'Nothing from your AI apps is waiting for you.',
    more: 'Only the newest items are shown. There are more.',
    notYours: 'This list is your own, on your own sign-in. It is not available in this session.',
    slow: 'Too many requests. Wait a minute, then press Refresh.',
    down: 'The list is not available on this server right now. Try again later.',
    loadFailed: 'The list could not be loaded. Press Refresh to try again.',
    kindSnippet: 'Code',
    kindEmail: 'Email draft',
    kindText: 'Text message draft',
    kindDraft: 'Message draft',
    isNew: 'New',
    noTitle: '(no title)',
    appLabel: 'The name the app gave itself (not verified): ',
    appNone: 'The app gave no name.',
    filed: 'Filed ',
    rvOk: 'Casey did not notice a problem',
    rvCaution: 'Casey is unsure about parts of it',
    rvDanger: 'Casey thinks it may be harmful or misleading',
    notRunnable: 'Its connection is no longer active.',
    wasFlagged: 'You flagged this item. It is still open to its owner.',
    open: 'Open',
    dismiss: 'Dismiss',
    flag: 'Flag',
    flagAgain: 'Flag again',
    refresh: 'Refresh',
    close: 'Close',
    working: 'Working…',
    dismissSnippetTitle: 'Discard this snippet?',
    dismissSnippetText: 'It will no longer be offered to run. This cannot be undone.',
    dismissDraftTitle: 'Discard this draft?',
    dismissDraftText: 'It can no longer be sent from its link. Discarding does not take back a message that already went out. This cannot be undone.',
    dismissed: 'Dismissed. It is no longer waiting for you.',
    dismissedMaybe: 'Dismissed. A send was started from this draft before, so it may or may not have gone out. Look in the mailbox or the conversation.',
    dismissSent: 'This draft was already sent, so it was not dismissed.',
    dismissFailed: 'The item could not be dismissed. Try again.',
    gone: 'This item is no longer waiting for you: it was sent, discarded or flagged already. Press Refresh to read the list again.',
    actSlow: 'Too many requests. Nothing was changed. Wait a minute and try again.',
    flagTitle: 'Flag this item',
    flagWhy: 'Why are you flagging it?',
    flagSaysRemove: 'Flagging tells IT about this item and removes it from your list: it can no longer be used from its link.',
    flagSaysKeep: 'Flagging tells IT about this item. You cannot remove this one: it stays open to its owner.',
    flagCancel: 'Cancel',
    flagged: 'Flagged. IT was told.',
    flaggedNotTold: 'Flagged, but IT could not be told just now. Press Flag again to try once more.',
    removedSnippet: 'It was removed: it can no longer be run.',
    removedDraft: 'It was removed: it can no longer be sent from its link.',
    stillOpen: 'It is still open to its owner.',
    sendStarted: 'A send was started from this draft before you flagged it, so it may or may not have gone out. Look in the mailbox or the conversation.',
    flagNotSetUp: 'Flagging is not set up on this server yet. Nothing was flagged, removed or reported. Tell IT yourself.',
    flagLimit: 'You have flagged too many items in the last hour. Nothing was flagged. Try again later, or tell IT yourself.',
    flagGone: 'This item is no longer waiting for you: it was sent, discarded or flagged already. Nothing was flagged now. Press Refresh to read the list again.',
    retryGone: 'The server has nothing left to retry for this flag. IT was most likely told by now. If it matters, tell IT yourself.',
    flagFailed: 'The flag could not be recorded. Try again.',
    toastOpen: 'Open',
    toastDismiss: 'Dismiss',
  });
  var REVIEW_TEXT = { ok: T.rvOk, caution: T.rvCaution, danger: T.rvDanger };

  // ── the session (rule 5) ─────────────────────────────────────────────
  var gen = 0;                     // raised by stop(): an answer asked for before it is dropped
  var holder = null;               // { sub } the person the notice was started for
  var timer = null;                // the poll
  var asking = false;              // one GET …/new at a time
  var lastAt = 0;                  // when …/new was last asked
  var told = {};                   // 'kind:id' → true: announced or listed in this page's life: never a second card (rule 4)
  var sent = {};                   // 'kind:id' → true: the server was told it was noticed
  var toast = null;                // { el, words, items, more } the notice on screen

  /** Who the session is now → { sub, viewAs } | null (no live session, or no shell to ask). */
  function who() {
    try {
      var f = window.ycSessionWho;
      var w = typeof f === 'function' ? f() : null;
      return w && typeof w.sub === 'string' && w.sub ? { sub: w.sub, viewAs: w.viewAs === true } : null;
    } catch (_) { return null; }
  }
  /** A session to check answers against: { gen, sub } | null (nobody, or View-as). */
  function session() {
    var w = who();
    return w && !w.viewAs ? { gen: gen, sub: w.sub } : null;
  }
  /** Is the session still the one `s` was taken under, with no stop() since? */
  function live(s) {
    if (!s || s.gen !== gen) return false;
    var w = who();
    return !!w && !w.viewAs && w.sub === s.sub;
  }
  function visibleTab() {
    try { return document.visibilityState === 'visible'; } catch (_) { return false; }
  }
  function send(url, method, body) {
    return Promise.resolve().then(function () {
      if (typeof window.apiSend !== 'function') throw new Error('apiSend is not available');
      return body === undefined ? window.apiSend(url, method) : window.apiSend(url, method, body);
    });
  }

  // ── text (rule 2) ────────────────────────────────────────────────────
  function shown(v) {
    var t = v == null ? '' : String(v);
    try {
      if (window.ycHiddenText && typeof window.ycHiddenText.scan === 'function') return String(window.ycHiddenText.scan(t).text);
    } catch (_) { /* as stored */ }
    return t;
  }
  function whenText(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return '';
    try { return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (_) { return d.toISOString(); }
  }
  /** An item this file can name: a kind it knows and an id that is a whole number above zero. */
  function okItem(x) {
    return !!x && typeof x === 'object' && Object.prototype.hasOwnProperty.call(PARAM, x.kind)
      && typeof x.id === 'number' && Number.isSafeInteger(x.id) && x.id > 0;
  }
  function keyOf(x) { return x.kind + ':' + x.id; }
  function linkOf(x) { return '/?' + PARAM[x.kind] + '=' + String(x.id); }
  function kindText(x) {
    if (x.kind === 'snippet') return T.kindSnippet;
    return x.channel === 'email' ? T.kindEmail : x.channel === 'sms' ? T.kindText : T.kindDraft;
  }
  function countText(n, more) {
    if (more) return 'Your AI filed more than ' + n + ' items for you';
    return n === 1 ? 'Your AI filed 1 item for you' : 'Your AI filed ' + n + ' items for you';
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, text, act) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.setAttribute('data-yai', act);
    return b;
  }

  var CSS = [
    '#ycAiInbox { position: fixed; inset: 0; z-index: 1051; display: flex; align-items: flex-start; justify-content: center;',
    '  padding: 6vh 16px 16px; box-sizing: border-box; }',
    '#ycAiInbox[hidden] { display: none; }',
    '#ycAiInbox .yai-back { position: absolute; inset: 0; background: var(--backdrop); }',
    '#ycAiInbox .yai-box { position: relative; display: flex; flex-direction: column; width: 640px; max-width: 100%;',
    '  max-height: 88vh; min-height: 0; box-sizing: border-box; overflow: hidden; text-align: left;',
    '  font-family: var(--ui); background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius); box-shadow: var(--shadow-drawer); outline: none; }',
    '#ycAiInbox .yai-head { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0;',
    '  padding: 6px 6px 6px 16px; border-bottom: 1px solid var(--border); }',
    '#ycAiInbox .yai-head h2 { flex: 1 1 auto; min-width: 0; margin: 0; font-size: var(--fs-lg); font-weight: 600; color: var(--text);',
    '  overflow-wrap: anywhere; }',
    '#ycAiInbox .yai-x { flex: 0 0 auto; width: var(--ctl-h); height: var(--ctl-h); min-width: 0; margin: 0; padding: 0;',
    '  cursor: pointer; font-size: var(--fs); background: transparent; color: var(--text-muted); border: 0;',
    '  border-radius: var(--radius-sm); }',
    // one scrolling column of plain blocks: none of them is a flex child, so none is squashed
    '#ycAiInbox .yai-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; padding: 10px 16px; }',
    '#ycAiInbox .yai-body > * { margin: 0 0 10px; max-width: 100%; box-sizing: border-box; }',
    '#ycAiInbox .yai-body > *:last-child { margin-bottom: 0; }',
    '#ycAiInbox .yai-body > [hidden] { display: none; }',
    '#ycAiInbox .yai-intro, #ycAiInbox .yai-more { display: block; overflow-wrap: anywhere; }',
    '#ycAiInbox .yai-msg { font-size: var(--fs); color: var(--text); overflow-wrap: anywhere; }',
    '#ycAiInbox .yai-item { padding: 8px 10px; min-width: 0; border: 1px solid var(--border-strong); border-radius: var(--radius-sm);',
    '  background: var(--surface); }',
    '#ycAiInbox .yai-item + .yai-item { margin-top: 8px; }',
    '#ycAiInbox .yai-item > * { margin: 0 0 4px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }',
    '#ycAiInbox .yai-item > *:last-child { margin-bottom: 0; }',
    '#ycAiInbox .yai-item > [hidden] { display: none; }',
    '#ycAiInbox .yai-top { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: var(--fs-sm); color: var(--text-muted); }',
    '#ycAiInbox .yai-kind i { margin-right: 6px; }',
    '#ycAiInbox .yai-new { padding: 0 6px; font-size: 12px; font-weight: 600; color: var(--accent-text); background: var(--accent);',
    '  border-radius: var(--radius-sm); }',
    '#ycAiInbox .yai-new[hidden] { display: none; }',
    '#ycAiInbox .yai-title { font-size: var(--fs); font-weight: 600; color: var(--text); }',
    '#ycAiInbox .yai-app, #ycAiInbox .yai-facts { font-size: var(--fs-sm); color: var(--text-muted); }',
    '#ycAiInbox .yai-app-name { color: var(--text); }',
    '#ycAiInbox .yai-note { padding: 6px 10px; font-size: var(--fs-sm); line-height: 1.4; color: var(--text);',
    '  background: var(--surface-sunken); border: 1px solid var(--border-strong); border-left: 3px solid var(--warn-fill);',
    '  border-radius: var(--radius-sm); }',
    '#ycAiInbox .yai-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 6px; }',
    '#ycAiInbox .yai-acts:empty { display: none; }',
    '#ycAiInbox .yai-rowmsg { font-size: var(--fs-sm); line-height: 1.4; color: var(--text); }',
    '#ycAiInbox .yai-rowmsg:empty { display: none; }',
    '#ycAiInbox .yai-foot, #ycAiInbox .yai-flag-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }',
    '#ycAiInbox .yai-foot { padding: 8px 16px; border-top: 1px solid var(--border); }',
    '#ycAiInbox .yai-btn { display: inline-flex; align-items: center; justify-content: center; height: var(--ctl-h); width: auto; min-width: 0;',
    '  margin: 0; padding: 0 14px; box-sizing: border-box; cursor: pointer; font-family: inherit; font-size: var(--fs-sm); font-weight: 400;',
    '  text-decoration: none; white-space: nowrap; background: var(--surface); color: var(--text);',
    '  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycAiInbox .yai-btn[hidden] { display: none; }',
    '#ycAiInbox .yai-btn:disabled { opacity: .55; cursor: default; }',
    '#ycAiInbox .yai-go { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 600; }',
    '#ycAiInbox .yai-x:hover, #ycAiInbox .yai-btn:not(.yai-go):not(:disabled):hover { background: var(--hover); color: var(--text); }',
    '#ycAiInbox .yai-x:focus-visible, #ycAiInbox .yai-btn:focus-visible, #ycAiInbox .yai-reason input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    // the flag dialog: a small box of its own over the list
    '#ycAiInbox .yai-flag { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box;',
    '  background: var(--backdrop); }',             // the list behind it is dimmed: the dialog is the one thing to read
    '#ycAiInbox .yai-flag[hidden] { display: none; }',
    '#ycAiInbox .yai-flag-box { position: relative; width: 420px; max-width: 100%; max-height: 100%; overflow-y: auto; box-sizing: border-box; padding: 14px 16px;',
    '  text-align: left; font-family: var(--ui); background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius); box-shadow: var(--shadow-drawer); outline: none; }',
    '#ycAiInbox .yai-flag-box > * { margin: 0 0 10px; max-width: 100%; overflow-wrap: anywhere; }',
    '#ycAiInbox .yai-flag-box > *:last-child { margin-bottom: 0; }',
    '#ycAiInbox .yai-flag-box h3 { font-size: var(--fs-lg); font-weight: 600; color: var(--text); }',
    '#ycAiInbox .yai-flag-what { font-size: var(--fs-sm); color: var(--text-muted); }',
    '#ycAiInbox .yai-flag-why, #ycAiInbox .yai-flag-says { display: block; }',
    '#ycAiInbox .yai-reason { display: flex; align-items: flex-start; gap: 8px; min-width: 0; margin: 0 0 6px; padding: 0; font-size: var(--fs-sm);',
    '  font-weight: 400; line-height: 1.4; color: var(--text); cursor: pointer; }',
    '#ycAiInbox .yai-reason input { flex: 0 0 auto; width: auto; min-width: 0; height: auto; margin: 2px 0 0; padding: 0; }',
    '#ycAiInbox .yai-reason span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }',
    // the notice: the look of versionGuard.js's card, in its stack
    '#ycAiToastHost { position: fixed; right: 14px; bottom: 14px; z-index: 999; display: flex; flex-direction: column; gap: 8px; align-items: flex-end; pointer-events: none; }',
    '#ycAiToast { pointer-events: auto; display: flex; align-items: center; gap: 10px; max-width: 300px; box-sizing: border-box; padding: 9px 12px;',
    '  font: 13px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; text-align: left; background: var(--surface); color: var(--text);',
    '  border: 1px solid var(--border); border-left: 4px solid var(--accent); border-radius: 8px; box-shadow: 0 4px 18px rgba(0,0,0,.18); }',
    '#ycAiToast .yai-toast-text { flex: 1 1 auto; min-width: 0; font-weight: 700; overflow-wrap: anywhere; }',
    '#ycAiToast .yai-toast-text i { margin-right: 6px; color: var(--accent-2); }',
    '#ycAiToast button { flex: 0 0 auto; width: auto; min-width: 0; height: auto; margin: 0; font: inherit; cursor: pointer; border: 0; border-radius: 5px; }',
    '#ycAiToast .yai-toast-open { padding: 6px 12px; font-weight: 600; white-space: nowrap; background: var(--accent); color: var(--accent-text); }',
    '#ycAiToast .yai-toast-x { padding: 6px 8px; background: transparent; color: var(--text-muted); }',
    '#ycAiToast .yai-toast-x:hover { background: var(--hover); color: var(--text); }',
    '#ycAiToast button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    '@media (max-width: 768px) {',
    '  #ycAiInbox { padding: 0; }',
    '  #ycAiInbox .yai-box { width: 100%; height: 100%; max-width: none; max-height: none; border: 0; border-radius: 0;',
    '    padding-bottom: env(safe-area-inset-bottom); }',
    '  #ycAiInbox .yai-body, #ycAiInbox .yai-foot { padding-left: 12px; padding-right: 12px; }',
    '}',
  ].join('\n');

  function ensureCss() {
    if (document.getElementById('ycAiInboxCss')) return;
    var st = el('style');
    st.id = 'ycAiInboxCss';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  // ── the notice (rule 4) ──────────────────────────────────────────────
  function toastHost() {
    try {
      var vg = window.VersionGuard;
      var h = vg && typeof vg.stackHost === 'function' ? vg.stackHost() : null;
      if (h && h.nodeType === 1) return h;
    } catch (_) { /* our own corner */ }
    if (!document.body) return null;
    var own = document.getElementById('ycAiToastHost');
    if (!own) {
      own = el('div');
      own.id = 'ycAiToastHost';
      document.body.appendChild(own);
    }
    return own;
  }
  function removeToast() {
    var t = toast;
    toast = null;
    if (t && t.el.parentNode) t.el.parentNode.removeChild(t.el);
  }
  /** Is the notice where a person can see it: in the page, and neither it nor anything around it hidden. */
  function onScreen(n) {
    if (!n || !n.isConnected) return false;
    for (var p = n; p && p.nodeType === 1; p = p.parentNode) if (p.hidden) return false;
    return true;
  }
  /** Show `items` (never announced before) as the one notice → was it put on the screen. */
  function announce(items, more) {
    ensureCss();
    var host = toastHost();
    if (!host) return false;
    if (!toast || !toast.el.isConnected) {
      removeToast();
      var card = el('div');
      card.id = 'ycAiToast';
      card.setAttribute('role', 'status');
      var text = el('div', 'yai-toast-text');
      text.appendChild(el('i', 'fa-solid fa-inbox'));
      var words = el('span');
      text.appendChild(words);
      var openBtn = el('button', 'yai-toast-open', T.toastOpen);
      openBtn.type = 'button';
      var x = el('button', 'yai-toast-x');
      x.type = 'button';
      x.setAttribute('aria-label', T.toastDismiss);
      x.appendChild(el('i', 'fa-solid fa-xmark'));
      card.appendChild(text);
      card.appendChild(openBtn);
      card.appendChild(x);
      // rule 4: the person acted on the card — only now is the server told, and for exactly what this card named
      openBtn.addEventListener('click', function () { acted(); open(); });
      x.addEventListener('click', function () { acted(); removeToast(); });
      toast = { el: card, words: words, items: [], more: false };
      host.appendChild(card);
    }
    if (!onScreen(toast.el)) {                     // nobody can see it: nothing was told, and nothing is counted
      if (!toast.items.length) removeToast();
      return false;
    }
    toast.items = toast.items.concat(items);
    toast.more = toast.more || more === true;
    toast.words.textContent = countText(toast.items.length, toast.more);
    return true;
  }
  /** The card's Open or x was pressed: what it named has been noticed. */
  function acted() {
    if (!toast) return;
    var its = toast.items;
    var s = session();
    if (!s || !holder || holder.sub !== s.sub) return;       // rule 5: not the person the card was drawn for
    noticed(its);
  }
  /** Tell the server these were noticed. Its answer changes nothing here; `sent` keeps the list from saying it again. */
  function noticed(items) {
    items.forEach(function (x) { sent[keyOf(x)] = true; });
    for (var i = 0; i < items.length; i += NOTICED_MAX) {
      var part = items.slice(i, i + NOTICED_MAX).map(function (x) { return { kind: x.kind, id: x.id }; });
      send(NOTICED_URL, 'POST', { items: part }).then(function () { }, function () { /* silent */ });
    }
  }
  function check(s) {
    if (asking || !live(s) || !holder || holder.sub !== s.sub || !visibleTab()) return;
    asking = true;
    lastAt = Date.now();
    send(NEW_URL, 'GET').then(function (r) {
      asking = false;
      if (!live(s) || !r || r.status !== 'success' || !Array.isArray(r.items)) return;
      if (!visibleTab()) return;                             // the tab was hidden meanwhile: nothing shown, nothing kept; the next tick asks again
      var fresh = r.items.filter(function (x) { return okItem(x) && told[keyOf(x)] !== true; });
      // one of each, however the answer repeats it
      var seen = {};
      fresh = fresh.filter(function (x) { var k = keyOf(x); if (seen[k]) return false; seen[k] = true; return true; });
      if (!fresh.length || isOpen()) {
        // the list is on screen: it shows them itself, and says so to the server when it is drawn
        return;
      }
      if (!announce(fresh, r.more === true)) return;         // not on the screen: nobody was told
      // told in this page: never a second card. The SERVER is told when the person presses the card's Open or
      // its x, or sees the item in the list — a card nobody acted on is offered again after a reload.
      fresh.forEach(function (x) { told[keyOf(x)] = true; });
    }, function () { asking = false; /* a failed poll is silent */ });
  }
  function onVisible() {
    if (!holder || !visibleTab()) return;
    if (Date.now() - lastAt < POLL_MS) return;
    var s = session();
    if (s) check(s);
  }
  var listening = false;
  function start() {
    var w = who();
    if (!w || w.viewAs) { stop(); return false; }
    if (holder && holder.sub !== w.sub) stop();        // someone else: nothing of the last person is kept
    else endPoll();                                    // the same person again: one poll, not two
    holder = { sub: w.sub };
    var s = { gen: gen, sub: w.sub };
    timer = window.setInterval(function () { check(s); }, POLL_MS);
    if (!listening) { listening = true; document.addEventListener('visibilitychange', onVisible); }
    check(s);
    return true;
  }
  function endPoll() {
    asking = false;
    if (timer !== null) { window.clearInterval(timer); timer = null; }
  }
  /** Everything of the person who was here: the notice, what was announced, the list. */
  function forget() {
    holder = null;
    lastAt = 0;
    told = {};
    sent = {};
    removeToast();
    close();
    if (D) { D.list.textContent = ''; D.msg.textContent = ''; }
  }
  function stop() {
    gen++;                                             // rule 5: every answer still on its way is dropped
    endPoll();
    forget();
  }

  // ── the list ─────────────────────────────────────────────────────────
  var D = null;                    // the DOM, built on first open
  var L = null;                    // the open list: { s, rows, from, flag }  (flag: the row the flag dialog is for)

  function ensureDom() {
    if (D && D.root.isConnected) return D;
    ensureCss();
    var root = el('div');
    root.id = 'ycAiInbox';
    root.hidden = true;
    var back = el('div', 'yai-back');
    var box = el('div', 'yai-box');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'yaiTitle');
    box.tabIndex = -1;
    var head = el('div', 'yai-head');
    var h = el('h2', null, T.heading);
    h.id = 'yaiTitle';
    var x = button('yai-x', null, 'close');
    x.setAttribute('aria-label', T.close);
    x.appendChild(el('i', 'fa-solid fa-xmark'));
    head.appendChild(h);
    head.appendChild(x);
    var body = el('div', 'yai-body');
    var intro = el('span', 'yc-hint yai-intro', T.intro);
    var msg = el('div', 'yai-msg');
    msg.setAttribute('aria-live', 'polite');
    var list = el('div', 'yai-list');
    list.setAttribute('role', 'list');
    var more = el('span', 'yc-hint yai-more', T.more);
    more.hidden = true;
    [intro, msg, list, more].forEach(function (n) { body.appendChild(n); });
    var foot = el('div', 'yai-foot');
    var refresh = button('yai-btn yai-refresh', T.refresh, 'refresh');
    var closeBtn = button('yai-btn yai-close', T.close, 'close');
    foot.appendChild(refresh);
    foot.appendChild(closeBtn);
    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(foot);

    // the flag dialog
    var flag = el('div', 'yai-flag');
    flag.hidden = true;
    var fbox = el('div', 'yai-flag-box');
    fbox.setAttribute('role', 'dialog');
    fbox.setAttribute('aria-modal', 'true');
    fbox.setAttribute('aria-labelledby', 'yaiFlagTitle');
    fbox.tabIndex = -1;
    var fh = el('h3', null, T.flagTitle);
    fh.id = 'yaiFlagTitle';
    var fwhat = el('div', 'yai-flag-what');
    var fwhy = el('span', 'yc-flabel yai-flag-why', T.flagWhy);
    fwhy.id = 'yaiFlagWhy';
    var group = el('div', 'yai-reasons');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', 'yaiFlagWhy');
    var radios = REASONS.map(function (r) {
      var lab = el('label', 'yai-reason');
      var input = el('input');
      input.type = 'radio';
      input.name = 'yaiReason';
      input.value = r[0];
      lab.appendChild(input);
      lab.appendChild(el('span', null, r[1]));
      group.appendChild(lab);
      return input;
    });
    var fsays = el('span', 'yc-hint yai-flag-says');
    var ffoot = el('div', 'yai-flag-foot');
    var fcancel = button('yai-btn yai-flag-cancel', T.flagCancel, 'flag-cancel');
    var fgo = button('yai-btn yai-go yai-flag-go', T.flag, 'flag-go');
    fgo.disabled = true;
    ffoot.appendChild(fcancel);
    ffoot.appendChild(fgo);
    [fh, fwhat, fwhy, group, fsays, ffoot].forEach(function (n) { fbox.appendChild(n); });
    flag.appendChild(fbox);

    root.appendChild(back);
    root.appendChild(box);
    root.appendChild(flag);
    document.body.appendChild(root);

    root.addEventListener('keydown', onKey);
    root.addEventListener('click', onClick);
    group.addEventListener('change', function () { fgo.disabled = !reasonChosen(); });
    back.addEventListener('mousedown', function (e) { e.preventDefault(); });
    D = { root: root, box: box, x: x, msg: msg, list: list, more: more, refresh: refresh,
      flag: flag, fbox: fbox, fwhat: fwhat, fsays: fsays, radios: radios, fgo: fgo };
    return D;
  }
  function reasonChosen() {
    for (var i = 0; i < D.radios.length; i++) if (D.radios[i].checked) return D.radios[i].value;
    return null;
  }

  function isOpen() { return !!L; }

  function open() {
    var s = session();
    var w = who();
    if (!s && !(w && w.viewAs)) return false;      // nobody is signed in: nothing to show, and apiSend would ask them to
    ensureDom();
    removeToast();                                 // the list is the notice now
    var from = L ? L.from : document.activeElement;
    closeFlag();
    L = { s: s, rows: [], from: from, flag: null };
    D.root.hidden = false;
    document.addEventListener('keydown', onGuardKey, true);
    D.box.focus();
    load(L);
    return true;
  }

  function load(mine) {
    mine.rows = [];
    closeFlag();
    D.list.textContent = '';
    D.more.hidden = true;
    D.refresh.disabled = true;
    if (!mine.s) {                                 // View-as: the routes answer 404 there; nothing is asked
      D.msg.textContent = T.notYours;
      D.refresh.disabled = false;
      return;
    }
    D.msg.textContent = T.loading;
    send(LIST_URL, 'GET').then(function (r) {
      if (L !== mine) return;
      if (!live(mine.s)) { close(); return; }      // rule 5: not this person's answer any more
      D.refresh.disabled = false;
      if (!r || r.status !== 'success' || !Array.isArray(r.items)) { D.msg.textContent = T.loadFailed; return; }
      var items = r.items.filter(okItem);
      D.msg.textContent = items.length ? '' : T.empty;
      items.forEach(function (it) { var row = makeRow(it); mine.rows.push(row); D.list.appendChild(row.el); });
      D.more.hidden = r.more !== true;
      // rule 4: what the list shows as new has been shown — once it is on the page
      var fresh = items.filter(function (it) { return it.noticed !== true && sent[keyOf(it)] !== true; });
      if (fresh.length && onScreen(D.list)) {
        fresh.forEach(function (it) { told[keyOf(it)] = true; });
        noticed(fresh);
      }
    }, function (e) {
      if (L !== mine) return;
      if (!live(mine.s)) { close(); return; }
      D.refresh.disabled = false;
      var st = e && e.status;
      D.msg.textContent = st === 404 ? T.notYours : st === 429 ? T.slow : st === 503 ? T.down : T.loadFailed;
    });
  }

  function makeRow(it) {
    var row = { it: it, busy: false, reason: null, el: el('div', 'yai-item') };
    row.el.setAttribute('role', 'listitem');
    row.el.setAttribute('data-kind', it.kind);
    row.el.setAttribute('data-id', String(it.id));
    var top = el('div', 'yai-top');
    var kind = el('span', 'yai-kind');
    kind.appendChild(el('i', it.kind === 'snippet' ? 'fa-solid fa-code' : it.channel === 'email' ? 'fa-solid fa-envelope' : 'fa-solid fa-comment'));
    kind.appendChild(document.createTextNode(kindText(it)));
    top.appendChild(kind);
    var isNew = el('span', 'yai-new', T.isNew);
    isNew.hidden = it.noticed === true;
    top.appendChild(isNew);
    var title = shown(it.title).trim();
    var titleEl = el('div', 'yai-title', title || T.noTitle);
    var app = el('div', 'yai-app');
    var name = it.app == null ? '' : shown(it.app).trim();
    if (name) {
      app.appendChild(document.createTextNode(T.appLabel));
      app.appendChild(el('span', 'yai-app-name', name));   // alone in its own element: it cannot pass for this page's words
    } else {
      app.textContent = T.appNone;
    }
    var facts = [];
    var when = whenText(it.filed_at);
    if (when) facts.push(T.filed + when);
    if (it.kind === 'snippet' && typeof it.review_status === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_TEXT, it.review_status)) facts.push(REVIEW_TEXT[it.review_status]);
    var factsEl = el('div', 'yai-facts', facts.join(' · '));
    factsEl.hidden = !facts.length;
    var notes = [];
    if (it.kind === 'snippet' && it.runnable === false) notes.push(T.notRunnable);
    if (it.flagged === true) notes.push(T.wasFlagged);
    var note = el('div', 'yai-note', notes.join(' '));
    note.setAttribute('role', 'note');
    note.hidden = !notes.length;
    var acts = el('div', 'yai-acts');
    var openA = el('a', 'yai-btn yai-open', T.open);
    openA.href = linkOf(it);                       // rule 1: the item's own link, the one way in
    openA.target = '_blank';
    openA.rel = 'noopener';
    acts.appendChild(openA);
    var dismiss = null, flag = null;
    if (it.may_discard === true) { dismiss = button('yai-btn yai-dismiss', T.dismiss, 'dismiss'); acts.appendChild(dismiss); }
    if (it.flagged !== true) { flag = button('yai-btn yai-flagbtn', T.flag, 'flag'); acts.appendChild(flag); }
    var msg = el('div', 'yai-rowmsg');
    msg.setAttribute('aria-live', 'polite');
    [top, titleEl, app, factsEl, note, acts, msg].forEach(function (n) { row.el.appendChild(n); });
    row.open = openA; row.dismiss = dismiss; row.flag = flag; row.msg = msg; row.title = title || T.noTitle;
    return row;
  }
  function rowOf(node) {
    if (!L) return null;
    var item = node.closest ? node.closest('.yai-item') : null;
    for (var i = 0; item && i < L.rows.length; i++) if (L.rows[i].el === item) return L.rows[i];
    return null;
  }
  function setBusy(row, on) {
    row.busy = on;
    [row.dismiss, row.flag].forEach(function (b) { if (b) b.disabled = on; });
    // no Refresh while an answer is on its way: it would redraw the row the answer belongs to
    if (L && D) D.refresh.disabled = L.rows.some(function (r) { return r.busy; });
  }
  function drop(node) { if (node && node.parentNode) node.parentNode.removeChild(node); }
  /** The item no longer opens from here: Open and Dismiss go. */
  function endRow(row) {
    drop(row.open); row.open = null;
    drop(row.dismiss); row.dismiss = null;
  }

  /**
   * Rule 5, BEFORE anything is sent: is the session still the one the list was opened under? If not the list
   * closes and nothing is asked — a request would go out under whoever is signed in now, or open the sign-in box.
   */
  function stillMine() {
    if (!L) return false;
    if (L.s && live(L.s)) return true;
    close();
    return false;
  }

  // ── Dismiss (rule 3) ─────────────────────────────────────────────────
  function confirmDismiss(kind, name) {
    var title = kind === 'snippet' ? T.dismissSnippetTitle : T.dismissDraftTitle;
    // the item is named, as text: its title, or "(no title)"
    var text = name + ' — ' + (kind === 'snippet' ? T.dismissSnippetText : T.dismissDraftText);
    var Sw = window.Swal;
    if (Sw && typeof Sw.fire === 'function') {
      return Promise.resolve(Sw.fire({
        icon: 'warning', titleText: title, text: text,
        showCancelButton: true, confirmButtonText: 'Discard', cancelButtonText: 'Keep', focusCancel: true,
      })).then(function (r) { return !!(r && r.isConfirmed); }, function () { return false; });
    }
    try { return Promise.resolve(window.confirm(title + ' ' + text) === true); } catch (_) { return Promise.resolve(false); }
  }
  function dismiss(row) {
    if (!stillMine() || row.busy || !row.dismiss || row.it.may_discard !== true) return;
    var mine = L, it = row.it;
    setBusy(row, true);
    confirmDismiss(it.kind, row.title).then(function (yes) {
      if (L !== mine) return null;
      if (!live(mine.s)) { close(); return null; }
      if (!yes) { setBusy(row, false); return null; }
      row.msg.textContent = T.working;
      return send(DISCARD[it.kind][0] + it.id + DISCARD[it.kind][1], 'POST', {}).then(function (r) {
        if (L !== mine || !live(mine.s)) return;
        setBusy(row, false);
        if (!r || r.status !== 'success') { row.msg.textContent = T.dismissFailed; return; }
        endRow(row);
        drop(row.flag); row.flag = null;
        row.msg.textContent = it.kind === 'draft' && typeof r.send_starts === 'number' && r.send_starts > 0 ? T.dismissedMaybe : T.dismissed;
      }, function (e) {
        if (L !== mine || !live(mine.s)) return;
        setBusy(row, false);
        var st = e && e.status;
        if (st === 404) { endRow(row); drop(row.flag); row.flag = null; row.msg.textContent = T.gone; return; }
        if (st === 409 && e.body && e.body.code === 'draft_sent') { endRow(row); drop(row.flag); row.flag = null; row.msg.textContent = T.dismissSent; return; }
        row.msg.textContent = st === 429 ? T.actSlow : T.dismissFailed;
      });
    });
  }

  // ── Flag (rule 3) ────────────────────────────────────────────────────
  function closeFlag() {
    if (!D) return;
    D.flag.hidden = true;
    D.radios.forEach(function (r) { r.checked = false; });
    D.fgo.disabled = true;
    D.fwhat.textContent = '';
    if (L) L.flag = null;
  }
  function askFlag(row) {
    if (!stillMine() || row.busy || !row.flag) return;
    if (row.reason) { sendFlag(row, row.reason); return; }   // IT was not told the first time: the same flag again
    closeFlag();
    L.flag = row;
    D.fwhat.textContent = row.title;
    D.fsays.textContent = row.it.may_discard === true ? T.flagSaysRemove : T.flagSaysKeep;
    D.flag.hidden = false;
    D.fbox.focus();
  }
  function sendFlag(row, reason) {
    if (!stillMine() || row.busy) return;
    var mine = L, it = row.it, again = !!row.reason;
    setBusy(row, true);
    row.msg.textContent = T.working;
    send(FLAG_URL, 'POST', { kind: it.kind, id: it.id, reason: reason }).then(function (r) {
      if (L !== mine || !live(mine.s)) return;
      setBusy(row, false);
      if (!r || r.status !== 'success' || r.flagged !== true || r.kind !== it.kind || r.id !== it.id) { row.msg.textContent = T.flagFailed; return; }
      // `repeated` (a second press, or the retry) is the same success
      var alerted = r.alerted === true;
      var parts = [alerted ? T.flagged : T.flaggedNotTold];
      if (r.dismissed === true) parts.push(it.kind === 'snippet' ? T.removedSnippet : T.removedDraft);
      else if (r.dismissed === false) parts.push(T.stillOpen);
      if (it.kind === 'draft' && typeof r.send_starts === 'number' && r.send_starts > 0) parts.push(T.sendStarted);
      if (r.dismissed !== false) endRow(row);              // removed, or no longer open to this person
      row.reason = alerted ? null : reason;
      if (alerted) { drop(row.flag); row.flag = null; }
      else row.flag.textContent = T.flagAgain;             // left on the row: pressing it again retries
      row.msg.textContent = parts.join(' ');
    }, function (e) {
      if (L !== mine || !live(mine.s)) return;
      setBusy(row, false);
      var st = e && e.status, code = e && e.body && e.body.code;
      if (st === 404) {
        endRow(row); drop(row.flag); row.flag = null; row.reason = null;
        row.msg.textContent = again ? T.retryGone : T.flagGone;
        return;
      }
      row.msg.textContent = st === 503 ? T.flagNotSetUp : st === 429 ? (code === 'flag_limit' ? T.flagLimit : T.actSlow) : T.flagFailed;
    });
  }

  function close() {
    if (!L) return;
    var was = L;
    L = null;
    document.removeEventListener('keydown', onGuardKey, true);
    if (D) {
      D.flag.hidden = true;
      D.radios.forEach(function (r) { r.checked = false; });
      D.fgo.disabled = true;
      D.fwhat.textContent = '';
      D.list.textContent = '';
      D.msg.textContent = '';
      D.root.hidden = true;
    }
    try {
      if (was.from && was.from.isConnected && typeof was.from.focus === 'function') was.from.focus();
    } catch (_) { /* gone */ }
  }

  // ── events ───────────────────────────────────────────────────────────
  function layer() { return D.flag.hidden ? D.box : D.fbox; }
  function focusables() {
    var all = layer().querySelectorAll('a[href], button, input');
    return Array.prototype.filter.call(all, function (n) {
      if (n.disabled || n.hidden) return false;
      for (var p = n.parentNode; p && p !== D.root; p = p.parentNode) if (p.hidden) return false;
      return true;
    });
  }
  function onGuardKey(e) {
    var t = e.target;
    if (D.root.contains(t)) return;
    if (t && t.closest && t.closest('.swal2-container')) return;   // the Dismiss question
    e.stopPropagation();
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); onEscape(); return; }
    if (e.key === 'Tab') e.preventDefault();
    layer().focus();
  }
  function onEscape() { if (!D.flag.hidden) closeFlag(); else close(); }
  function onKey(e) {
    e.stopPropagation();                           // nothing behind the list hears a key typed in it
    if (!L) return;
    if (e.key === 'Escape') {
      if (e.isComposing) return;
      e.preventDefault(); onEscape(); return;
    }
    if (e.key === 'Tab') {
      var f = focusables(), at = f.indexOf(document.activeElement);
      e.preventDefault();
      if (f.length) f[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    }
  }
  function onClick(e) {
    if (!L) return;
    var t = e.target.closest ? e.target.closest('button') : null;
    if (!t || !D.root.contains(t)) return;         // Open is a link: the browser follows it, nothing here does
    var act = t.getAttribute('data-yai');
    if (act === 'close') { close(); return; }
    if (act === 'refresh') {
      if (t.disabled) return;
      if (L.s && !stillMine()) return;                  // rule 5; a View-as list (no session of its own) asks nothing anyway
      load(L);
      return;
    }
    if (act === 'flag-cancel') { closeFlag(); return; }
    if (act === 'flag-go') {
      var row = L.flag, reason = reasonChosen();
      if (!row || !reason || t.disabled) return;
      closeFlag();
      sendFlag(row, reason);
      return;
    }
    var r = rowOf(t);
    if (!r || t.disabled) return;
    if (act === 'dismiss') dismiss(r);
    else if (act === 'flag') askFlag(r);
  }

  window.ycAiInbox = Object.freeze({
    // No parameters, on purpose: no caller names an item, a person or a session.
    open: function () { return open(); },
    close: function () { close(); },
    isOpen: function () { return isOpen(); },
    start: function () { return start(); },
    stop: function () { stop(); },
    POLL_MS: POLL_MS,
  });
  // The page call the launcher's `aiInbox` item makes (public/index.html NO_ELEMENT).
  window.openAiInbox = function openAiInbox() { open(); };
})();
